/** A launch's attested host target is checked against the workspace strategy the launch will actually
 * use, not the one its spec asked for (#1353). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import type { ExecutionTargetRef, RunnerToControlPlane, SessionLaunchSpec, SessionSnapshot } from "@wollipog/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { SessionManager, type DurableCommandLifecycle } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";

const RUNNER = "runner";
const SESSION = "s1";
const CONFLICT = /execution target conflicts with the launch/u;

/** The test's own Git never waits on the one a test pauses. */
const PATH = process.env.PATH;
const git = (cwd: string, ...args: string[]) => execFileSync("git", [
  "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
  "-C", cwd, ...args,
], { encoding: "utf8", env: { ...process.env, PATH } }).trim();

function hostTarget(strategy: "in_place" | "worktree"): ExecutionTargetRef {
  return {
    id: `runner:${RUNNER}:host:${strategy}`, runnerId: RUNNER, kind: "local", workspaceStrategy: strategy, adapter: "host",
    boundaries: {
      filesystem: strategy === "worktree" ? "worktree" : "host",
      network: "inherit", secrets: "runner_local", billing: "agent_account",
    },
  };
}

interface Harness {
  root: string;
  folder: string;
  store: SessionStore;
  manager: SessionManager;
  providers: Array<{ cwd: string; disposed: boolean; prompts: string[]; target?: ExecutionTargetRef }>;
  statuses: Array<Extract<RunnerToControlPlane, { type: "session_status" }>>;
  snapshots: SessionSnapshot[];
  holdPrompts: { until?: Promise<void> };
  holdStart: { until?: Promise<void> };
  /** Set before a start to give its agent a close that waits. */
  holdClose: { until?: Promise<void> };
  spec: (strategy: "in_place" | "worktree", useWorktree: boolean, sessionId?: string) => SessionLaunchSpec;
  errors: () => string[];
  /** Every checkout Git has registered for the folder, its own first. Leaves out the spare ones the runner
   * makes ready in the background, which belong to no session. */
  checkouts: () => Promise<string[]>;
}

async function withFolder(body: (h: Harness) => Promise<void>, options: { repository?: boolean; capacity?: number } = {}): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-launch-target-")));
  const folder = join(root, "app");
  mkdirSync(folder);
  if (options.repository !== false) {
    git(folder, "init", "--quiet", "--initial-branch=main");
    git(folder, "commit", "--quiet", "--allow-empty", "-m", "base");
  }
  const store = new SessionStore(join(root, "sessions"));
  const providers: Harness["providers"] = [];
  const statuses: Harness["statuses"] = [];
  const snapshots: Harness["snapshots"] = [];
  const holdPrompts: Harness["holdPrompts"] = {};
  const holdStart: Harness["holdStart"] = {};
  const holdClose: Harness["holdClose"] = {};
  const factory = (_driver: unknown, launch: { cwd: string }, cb: { onPromptAccepted?: () => void }) => {
    const provider = { cwd: launch.cwd, disposed: false, prompts: [] as string[], target: store.readMeta(SESSION)?.executionTarget };
    providers.push(provider);
    return {
      pid: providers.length, initialize: async () => { await holdStart.until; }, newSession: async () => "conversation",
      prompt: async (text: string) => {
        provider.prompts.push(text);
        cb.onPromptAccepted?.();
        await holdPrompts.until;
        return "end_turn" as const;
      },
      cancel: () => {}, dispose: () => { provider.disposed = true; }, setConfig: () => {}, resolvePermission: () => false,
      agentSessionId: () => "conversation",
      ...(holdClose.until ? { close: async () => { await holdClose.until; } } : {}),
    };
  };
  const manager = new SessionManager((message) => {
    if (message.type === "session_status") statuses.push(message);
    if (message.type === "session_runtime_updated") snapshots.push(message.snapshot);
  }, () => {}, store, RUNNER, undefined, factory as never, join(root, "data"), options.capacity ?? 4);
  try {
    await body({
      root, folder, store, manager, providers, statuses, snapshots, holdPrompts, holdStart, holdClose,
      spec: (strategy, useWorktree, sessionId = SESSION) => ({
        sessionId, workspaceId: "app", workspacePath: folder, agentId: "claude", command: "claude", args: [], env: {},
        useWorktree, executionTarget: hostTarget(strategy), driver: "claude-code", context: { kind: "native" },
      }),
      errors: () => store.readEvents(SESSION).flatMap((event) => event.payload.kind === "error" ? [event.payload.message] : []),
      checkouts: async () => {
        // Filtering pool paths happens after Git reads their admin files. Let registration finish
        // first: even an ignored slot can have an empty commondir while worktree add writes it.
        await manager.worktreePool.waitForIdle(folder);
        return git(folder, "worktree", "list", "--porcelain").split("\n")
          .filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length))
          .filter((path) => !path.startsWith(join(root, "data", "worktree-pool")));
      },
    });
  } finally {
    manager.shutdownAll();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    rmSync(root, { recursive: true, force: true });
  }
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 1500; attempt++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

function receipt(): { lifecycle: DurableCommandLifecycle; seen: string[] } {
  const seen: string[] = [];
  return { seen, lifecycle: {
    commandId: "launch", queued: () => { seen.push("queued"); }, started: () => { seen.push("started"); },
    completed: () => { seen.push("completed"); }, failed: (error: string, code?: string) => { seen.push(`failed:${code}:${error}`); },
    uncertain: () => { seen.push("uncertain"); },
  } as DurableCommandLifecycle };
}

/** A stopped session that ran in place, then selected a worktree holding uncommitted work. */
async function stoppedWithWorktree(h: Harness): Promise<string> {
  assert.equal(await h.manager.start(h.spec("in_place", false)), true, h.errors().join("; "));
  h.manager.stop(SESSION);
  await waitFor(() => !h.manager.liveSessionIds().includes(SESSION), "the session did not stop");
  const { worktree } = await h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/selected" });
  writeFileSync(join(worktree.path, "draft"), "uncommitted");
  h.providers.length = 0;
  h.statuses.length = 0;
  return worktree.path;
}

/** A stopped session whose worktree is recorded only as its path, as older runners stored it. */
async function stoppedWithLegacyWorktree(h: Harness): Promise<string> {
  assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
  const path = h.store.readMeta(SESSION)!.worktreePath!;
  h.manager.stop(SESSION);
  await waitFor(() => !h.manager.liveSessionIds().includes(SESSION), "the session did not stop");
  h.store.patchMeta(SESSION, { worktrees: [], worktreeBranch: undefined });
  writeFileSync(join(path, "draft"), "uncommitted");
  h.providers.length = 0;
  h.statuses.length = 0;
  return path;
}

async function assertWorktreeKept(h: Harness, path: string): Promise<void> {
  assert.equal(readFileSync(join(path, "draft"), "utf8"), "uncommitted");
  assert.deepEqual(await h.checkouts(), [h.folder, path], "no worktree was made or removed");
  const meta = h.store.readMeta(SESSION)!;
  assert.equal(meta.worktreePath, path, "the session still selects its worktree");
  assert.equal(meta.worktreePending ?? false, false);
  assert.equal(h.store.readWorktreeLease(SESSION), null, "the refused launch holds no worktree lease");
}

test("a launch attested in place is refused when it would reattach the session's worktree", async () => {
  await withFolder(async (h) => {
    const path = await stoppedWithWorktree(h);
    const { lifecycle, seen } = receipt();

    assert.equal(await h.manager.start(h.spec("in_place", false), undefined, undefined, lifecycle), false);

    assert.equal(h.providers.length, 0, "no agent was started");
    assert.match(h.errors().at(-1)!, CONFLICT);
    assert.match(h.errors().at(-1)!, /in place on the host filesystem, but this launch would run in a worktree/u);
    assert.match(h.errors().at(-1)!, /Restart the session/u);
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /^failed:INVALID_COMMAND:execution target conflicts/u);
    const status = h.statuses.at(-1)!;
    assert.equal(status.status, "failed");
    assert.equal(status.worktreePath, path, "the control plane is told which worktree the session has");
    await assertWorktreeKept(h, path);
    assert.deepEqual(h.store.readMeta(SESSION)!.executionTarget, hostTarget("in_place"), "a stale launch's target is never rewritten");

    assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
    assert.deepEqual(h.providers.map((provider) => provider.cwd), [path], "a matching launch then runs in that worktree");
  });
});

test("a target is refused when it conflicts with a new launch, and nothing is made for it", async () => {
  await withFolder(async (h) => {
    const refused = receipt();
    assert.equal(await h.manager.start(h.spec("worktree", false), "hello", undefined, refused.lifecycle), false);
    assert.equal(h.statuses.at(-1)!.status, "failed");
    assert.match(h.statuses.at(-1)!.detail!, /isolated worktree, but this launch would run in place/u);
    assert.match(refused.seen.join(), /^failed:INVALID_COMMAND:execution target conflicts[^,]*, but this launch would run in place/u);
    assert.equal(await h.manager.start(h.spec("in_place", true)), false);
    assert.match(h.statuses.at(-1)!.detail!, /in place on the host filesystem, but this launch would run in a worktree/u);
    assert.equal(h.store.has(SESSION), false);
    assert.deepEqual(h.providers, []);
    assert.deepEqual(await h.checkouts(), [h.folder]);
  });
});

test("launches whose target matches the strategy they use still start", async () => {
  await withFolder(async (h) => {
    assert.equal(await h.manager.start(h.spec("in_place", false, "in-place")), true);
    assert.equal(h.providers.at(-1)!.cwd, h.folder);
    assert.equal(await h.manager.start(h.spec("worktree", true, "new-worktree")), true);
    assert.equal(h.providers.at(-1)!.cwd, h.store.readMeta("new-worktree")!.worktreePath);
    assert.notEqual(h.providers.at(-1)!.cwd, h.folder);
    const { executionTarget: _target, ...untargeted } = h.spec("in_place", false, "untargeted");
    assert.equal(await h.manager.start(untargeted), true, "a control plane that sends no target is still served");

    const path = await stoppedWithWorktree(h);
    assert.equal(await h.manager.start(h.spec("worktree", false)), true, h.errors().join("; "));
    assert.equal(h.providers.at(-1)!.cwd, path, "the reattached worktree is what the target describes");
  });
});

test("a refused restart leaves the live agent running", async () => {
  await withFolder(async (h) => {
    assert.equal(await h.manager.start(h.spec("in_place", false)), true);
    assert.equal(await h.manager.start(h.spec("worktree", false)), false);
    assert.match(h.errors().at(-1)!, CONFLICT);
    assert.equal(h.providers.length, 1);
    assert.equal(h.providers[0]!.disposed, false);
    assert.deepEqual(h.manager.liveSessionIds(), [SESSION]);
    assert.equal(h.statuses.at(-1)!.status, "idle", "the session is not reported failed");
    assert.equal(h.store.readMeta(SESSION)!.status, "idle");
  });
});

test("a worktree selected before the launch row is written refuses the launch and stays selected", async () => {
  await withFolder(async (h) => {
    assert.equal(await h.manager.start(h.spec("in_place", false)), true);
    h.manager.stop(SESSION);
    await waitFor(() => h.manager.liveSessionIds().length === 0, "the session did not stop");
    h.providers.length = 0;
    // The request is ahead of the launch in the session's worktree queue, so the launch finds the
    // selection only when it reads the stored row again.
    const selecting = h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/selected" });
    assert.equal(h.store.readMeta(SESSION)!.worktreePath, null);
    assert.equal(await h.manager.start(h.spec("in_place", false)), false);
    const { worktree } = await selecting;
    writeFileSync(join(worktree.path, "draft"), "uncommitted");
    assert.deepEqual(h.providers, []);
    assert.match(h.errors().at(-1)!, CONFLICT);
    assert.deepEqual(h.store.readMeta(SESSION)!.executionTarget, hostTarget("in_place"), "a stale launch's target is never rewritten");
    await assertWorktreeKept(h, worktree.path);
  });
});

/** Select a worktree the moment the launch's row is written, before the launch settles its folder. */
function selectOnceAdmitted(h: Harness): () => ReturnType<SessionManager["requestWorktree"]> {
  let selecting: ReturnType<SessionManager["requestWorktree"]> | undefined;
  const create = h.store.create.bind(h.store);
  h.store.create = (meta: SessionMeta) => {
    create(meta);
    selecting ??= h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/selected" });
  };
  return () => selecting!;
}

test("a worktree selected while the launch settles its folder takes the target with it", async () => {
  await withFolder(async (h) => {
    const selecting = selectOnceAdmitted(h);
    assert.equal(await h.manager.start(h.spec("in_place", false)), true, h.errors().join("; "));
    const { worktree } = await selecting();
    assert.deepEqual(h.providers.map((provider) => provider.cwd), [worktree.path], "the agent starts once, in the selected worktree");
    assert.deepEqual(h.store.readMeta(SESSION)!.executionTarget, hostTarget("worktree"));
  });
});

test("a selection carries only the workspace strategy, so an invalid target is still refused", async () => {
  await withFolder(async (h) => {
    const selecting = selectOnceAdmitted(h);
    const select = h.store.create;
    h.store.create = (meta: SessionMeta) => {
      const { boundaries } = meta.executionTarget!;
      select.call(h.store, { ...meta, executionTarget: { ...meta.executionTarget!, boundaries: { ...boundaries, network: "deny" } } });
    };
    assert.equal(await h.manager.start(h.spec("in_place", false)), false);
    const { worktree } = await selecting();
    writeFileSync(join(worktree.path, "draft"), "uncommitted");
    assert.deepEqual(h.providers, []);
    assert.match(h.errors().at(-1)!, /network boundary is stale/u);
    await assertWorktreeKept(h, worktree.path);
  });
});

/** Queue a launch behind a busy session, and run `queued` before capacity frees. */
async function queuedLaunch(h: Harness, spec: SessionLaunchSpec, queued: () => Promise<void>): Promise<boolean> {
  let release!: () => void;
  h.holdPrompts.until = new Promise<void>((resolve) => { release = resolve; });
  assert.equal(await h.manager.start(h.spec("in_place", false, "busy"), "work"), true);
  h.providers.length = 0;
  const starting = h.manager.start(spec, "first message");
  await waitFor(() => h.statuses.some((status) => status.sessionId === SESSION && status.status === "queued"), "the launch was not queued");
  await queued();
  h.manager.stop("busy");
  release();
  return starting;
}

test("a worktree selected during the capacity wait takes the target with it before the agent starts", async () => {
  await withFolder(async (h) => {
    let path = "";
    assert.equal(await queuedLaunch(h, h.spec("in_place", false), async () => {
      path = (await h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/selected" })).worktree.path;
      const meta = h.store.readMeta(SESSION)!;
      assert.deepEqual([meta.worktreePath, meta.executionTarget], [path, hostTarget("worktree")],
        "the selection and the target it moves are stored together");
      const snapshot = h.snapshots.filter((item) => item.id === SESSION).at(-1)!;
      assert.deepEqual([snapshot.worktreePath, snapshot.executionTarget], [path, hostTarget("worktree")],
        "and reach the control plane together");
    }), true, h.errors().join("; "));
    assert.deepEqual(h.providers.map((provider) => provider.cwd), [path], "the agent starts once, in the selected worktree");
    await waitFor(() => h.providers[0]!.prompts.includes("first message"), "the first message was lost");
  }, { capacity: 1 });
});

test("a target that no longer validates is not carried into a worktree selected during the capacity wait", async () => {
  await withFolder(async (h) => {
    let path = "";
    assert.equal(await queuedLaunch(h, h.spec("in_place", false), async () => {
      const target = hostTarget("in_place");
      h.store.patchMeta(SESSION, { executionTarget: { ...target, boundaries: { ...target.boundaries, network: "deny" } } });
      path = (await h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/selected" })).worktree.path;
      writeFileSync(join(path, "draft"), "uncommitted");
    }), false);
    assert.deepEqual(h.providers, [], "no agent was started");
    assert.match(h.errors().at(-1)!, /network boundary is stale/u);
    await assertWorktreeKept(h, path);
  }, { capacity: 1 });
});

test("a refused restart gives back the slot of the queued launch it replaced", async () => {
  await withFolder(async (h) => {
    let path = "";
    assert.equal(await queuedLaunch(h, h.spec("in_place", false), async () => {
      path = (await h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/selected" })).worktree.path;
      writeFileSync(join(path, "draft"), "uncommitted");
      assert.equal(await h.manager.start(h.spec("in_place", false)), false, "the restart was sent before the selection");
    }), false, "the replaced launch settles without an agent");
    assert.deepEqual(h.providers, []);
    assert.equal(h.store.readMeta(SESSION)!.status, "failed");
    await assertWorktreeKept(h, path);
    void h.manager.start(h.spec("in_place", false, "other"));
    await waitFor(() => h.manager.liveSessionIds().includes("other"), "the runner's only slot was never given back");
  }, { capacity: 1 });
});

test("a refused restart ends the start it replaced and gives back its slot", async () => {
  await withFolder(async (h) => {
    let release!: () => void;
    h.holdStart.until = new Promise<void>((resolve) => { release = resolve; });
    const starting = h.manager.start(h.spec("in_place", false), "first message");
    await waitFor(() => h.providers.length === 1, "the agent was not started");
    assert.equal(await h.manager.start(h.spec("worktree", false)), false);
    assert.equal(h.statuses.at(-1)!.status, "failed", "a session whose start was replaced is not left starting");
    assert.equal(h.providers[0]!.disposed, true);
    release();
    assert.equal(await starting, false);
    assert.deepEqual(h.manager.liveSessionIds(), []);
    assert.equal(h.store.readMeta(SESSION)!.status, "failed");
    void h.manager.start(h.spec("in_place", false, "other"));
    await waitFor(() => h.manager.liveSessionIds().includes("other"), "the runner's only slot was never given back");
  }, { capacity: 1 });
});

test("a refused restart leaves the slot with an agent that is still stopping", async () => {
  await withFolder(async (h) => {
    let closed!: () => void;
    h.holdClose.until = new Promise<void>((resolve) => { closed = resolve; });
    assert.equal(await h.manager.start(h.spec("in_place", false)), true);
    h.manager.stop(SESSION);
    const restarting = h.manager.start(h.spec("worktree", false));
    const other = h.manager.start(h.spec("in_place", false, "other"));
    await waitFor(() => h.statuses.some((status) => status.sessionId === "other" && status.status === "queued" ||
      h.manager.liveSessionIds().includes("other")), "the other session was not admitted or queued");
    assert.deepEqual(h.manager.liveSessionIds(), [], "the stopping agent still counts");
    closed();
    assert.equal(await restarting, false);
    assert.match(h.errors().at(-1)!, CONFLICT);
    assert.equal(await other, true);
  }, { capacity: 1 });
});

test("a stale restart that is itself replaced says nothing about the restart that replaced it", async () => {
  await withFolder(async (h) => {
    let closed!: () => void;
    h.holdClose.until = new Promise<void>((resolve) => { closed = resolve; });
    assert.equal(await h.manager.start(h.spec("in_place", false)), true);
    h.manager.stop(SESSION);
    h.statuses.length = 0;
    const { lifecycle, seen } = receipt();
    const stale = h.manager.start(h.spec("worktree", false), undefined, undefined, lifecycle);
    const matching = h.manager.start(h.spec("in_place", false));
    closed();
    assert.equal(await stale, false);
    assert.equal(await matching, true, h.errors().join("; "));
    assert.match(seen.at(-1)!, /^failed:COMMAND_CANCELLED:.*superseded/u);
    assert.deepEqual(h.statuses.filter((status) => ["stopped", "failed"].includes(status.status)), []);
    assert.deepEqual(h.errors(), []);
  });
});

test("a launch replaced while it moves to the selected worktree reports nothing for its replacement", async () => {
  await withFolder(async (h) => {
    let path = "";
    let restarting: Promise<boolean> | undefined;
    assert.equal(await queuedLaunch(h, h.spec("in_place", false), async () => {
      path = (await h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/selected" })).worktree.path;
      // The launch finds the selection, then settles its provider HOME before it starts over. The
      // matching restart takes over there, and has only written its row when the launch continues.
      const internals = h.manager as unknown as { launchPreparationProviderHome: () => { settle: () => Promise<void> } };
      const preparation = internals.launchPreparationProviderHome.bind(h.manager);
      let settles = 0;
      internals.launchPreparationProviderHome = () => {
        const home = preparation();
        const settle = home.settle.bind(home);
        home.settle = async () => {
          await settle();
          if (++settles !== 2) return;
          h.statuses.length = 0;
          await new Promise<void>((resolve) => {
            const create = h.store.create.bind(h.store);
            h.store.create = (meta: SessionMeta) => {
              create(meta);
              h.store.create = create;
              assert.equal(meta.worktreePending, true, "the restart has not settled its folder yet");
              resolve();
            };
            restarting = h.manager.start({ ...h.spec("worktree", true), controlPlaneLaunchId: "restart" });
          });
        };
        return home;
      };
    }), false);
    assert.equal(await restarting, true, h.errors().join("; "));
    assert.deepEqual(h.statuses.filter((status) => status.sessionId === SESSION && status.status === "failed"), []);
    assert.deepEqual(h.errors(), []);
    assert.deepEqual(h.providers.map((provider) => provider.cwd), [path], "only the restart's agent starts");
  }, { capacity: 1 });
});

test("a worktree launch runs in place only in a folder proven to hold no Git repository", async () => {
  await withFolder(async (h) => {
    assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
    assert.equal(h.providers.at(-1)!.cwd, h.folder);
    assert.ok(h.store.readEvents(SESSION).some((event) => event.payload.kind === "stderr" &&
      /not a git repo — running in place/u.test(event.payload.text)), "the exception is visible");
  }, { repository: false });
});

for (const becomesRepository of [false, true]) {
  test(`a plain-folder fallback records its in-place target before startup and restarts there (repository later: ${becomesRepository})`, async () => {
    await withFolder(async (h) => {
      assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
      assert.deepEqual(h.providers.at(-1)!.target, hostTarget("in_place"));
      assert.deepEqual(h.store.readMeta(SESSION)!.executionTarget, hostTarget("in_place"));
      const snapshot = h.manager.sessionSnapshots().find((item) => item.id === SESSION)!;
      assert.deepEqual(snapshot.executionTarget, hostTarget("in_place"));
      assert.equal(snapshot.useWorktree, false);
      h.manager.stop(SESSION);
      await waitFor(() => h.manager.liveSessionIds().length === 0, "the session did not stop");
      if (becomesRepository) {
        git(h.folder, "init", "--quiet", "--initial-branch=main");
        git(h.folder, "commit", "--quiet", "--allow-empty", "-m", "base");
      }
      assert.equal(await h.manager.start({
        ...h.spec("in_place", snapshot.useWorktree), executionTarget: snapshot.executionTarget,
      }), true, h.errors().join("; "));
      assert.equal(h.providers.at(-1)!.cwd, h.folder);
      assert.deepEqual(h.providers.at(-1)!.target, hostTarget("in_place"));
      assert.deepEqual(h.store.readMeta(SESSION)!.executionTarget, hostTarget("in_place"));
      assert.equal(h.store.readMeta(SESSION)!.worktreePath, null);
    }, { repository: false });
  });
}

/** Run `body` with a Git that waits at the first command `when` (a shell condition) matches. */
async function withPausedGit(
  h: Harness, when: string, body: (git: { asked: () => boolean; answer: () => void }) => Promise<void>,
): Promise<void> {
  // Do not let a background warm inherit the pause intended for the launch under test.
  // Checkout assertions may need to await that warm while the launch stays paused.
  await h.manager.worktreePool.waitForIdle(h.folder);
  const bin = join(h.root, "bin");
  const asked = join(h.root, "asked");
  const answered = join(h.root, "answered");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh
if ${when}; then
  : > '${asked}'
  while [ ! -e '${answered}' ]; do sleep 0.02; done
fi
exec '${realGit}' "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  const answer = () => writeFileSync(answered, "");
  try {
    await body({ asked: () => existsSync(asked), answer });
  } finally {
    answer();
    process.env.PATH = PATH;
  }
}

test("a launch stopped while Git is asked about the folder settles its receipt", { skip: process.platform === "win32" }, async () => {
  await withFolder(async (h) => {
    await withPausedGit(h, '[ "$*" = "rev-parse --git-dir" ]', async (git) => {
      const { lifecycle, seen } = receipt();
      const starting = h.manager.start(h.spec("worktree", true), "first message", undefined, lifecycle);
      await waitFor(git.asked, "the folder was not checked");
      h.manager.stop(SESSION);
      git.answer();
      assert.equal(await starting, false);
      assert.deepEqual(h.providers, []);
      assert.match(seen.at(-1)!, /^failed:COMMAND_CANCELLED:/u, "a redelivered command gets the final answer");
    });
  }, { repository: false });
});

test("a worktree recorded only as its path is still the session's worktree", async () => {
  await withFolder(async (h) => {
    const path = await stoppedWithLegacyWorktree(h);
    assert.equal(await h.manager.start(h.spec("in_place", false)), false);
    assert.equal(h.providers.length, 0, "no agent was started");
    assert.match(h.errors().at(-1)!, CONFLICT);
    await assertWorktreeKept(h, path);
    assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
    assert.deepEqual(h.providers.map((provider) => provider.cwd), [path]);
  });
});

test("a session whose recorded worktree is the project folder itself still launches in place", async () => {
  await withFolder(async (h) => {
    assert.equal(await h.manager.start(h.spec("in_place", false)), true, h.errors().join("; "));
    h.manager.stop(SESSION);
    await waitFor(() => !h.manager.liveSessionIds().includes(SESSION), "the session did not stop");
    h.store.patchMeta(SESSION, { worktreePath: h.folder, worktrees: [] });
    assert.equal(await h.manager.start(h.spec("in_place", false)), true, h.errors().join("; "));
    assert.deepEqual(h.providers.map((provider) => provider.cwd), [h.folder, h.folder]);
  });
});

for (const [recorded, stopped] of [["listed", stoppedWithWorktree], ["legacy", stoppedWithLegacyWorktree]] as const) for (const useWorktree of [false, true]) {
  test(`a stale restart keeps the ${recorded} worktree another restart is reattaching (useWorktree: ${useWorktree})`,
    { skip: process.platform === "win32" }, async () => {
      await withFolder(async (h) => {
        const path = await stopped(h);
        const armed = join(h.root, "armed");
        const create = h.store.create.bind(h.store);
        h.store.create = (meta: SessionMeta) => { create(meta); writeFileSync(armed, ""); };
        await withPausedGit(h, `[ -e '${armed}' ]`, async (git) => {
          const replaced = h.manager.start(h.spec("worktree", true));
          await waitFor(git.asked, "the restart did not begin reattaching the worktree");
          assert.equal(h.store.readMeta(SESSION)!.worktreePending, true);
          assert.equal(await h.manager.start(h.spec("in_place", useWorktree)), false);
          assert.match(h.errors().at(-1)!, CONFLICT);
          await assertWorktreeKept(h, path);
          assert.equal(h.statuses.at(-1)!.worktreePath, path);
          git.answer();
          assert.equal(await replaced, false);
          await assertWorktreeKept(h, path);
        });
        assert.equal(h.providers.length, 0, "no agent was started");
        assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
        assert.deepEqual(h.providers.map((provider) => provider.cwd), [path]);
      });
    });
}

for (const [recorded, stopped] of [["listed", stoppedWithWorktree], ["legacy", stoppedWithLegacyWorktree]] as const) for (const useWorktree of [false, true]) {
  test(`a stale restart keeps the ${recorded} worktree of a restart that then fails before its folder is settled (useWorktree: ${useWorktree})`, async () => {
    await withFolder(async (h) => {
      const path = await stopped(h);
      // The first restart leaves Pi, and its transcript cleanup refuses this folder.
      h.store.patchMeta(SESSION, { driver: "pi", adoptedProviderState: { driver: "pi", sessionDir: join(h.root, "unrecognized") } });
      const create = h.store.create.bind(h.store);
      let stale: Promise<boolean> | undefined;
      h.store.create = (meta: SessionMeta) => {
        create(meta);
        stale ??= h.manager.start(h.spec("in_place", useWorktree));
      };
      assert.equal(await h.manager.start(h.spec("worktree", true)), false);
      assert.ok(stale, "the first restart wrote its row");
      assert.equal(await stale, false);
      assert.equal(h.providers.length, 0, "no agent was started");
      assert.match(h.errors().at(-1)!, CONFLICT);
      assert.equal(h.statuses.at(-1)!.worktreePath, path, "the refusal names the worktree");
      assert.equal(h.store.readMeta(SESSION)!.worktreePath, path);
      await assertWorktreeKept(h, path);
    });
  });
}

for (const [name, arrange] of [
  ["a folder below a damaged .git directory", (folder: string) => { mkdirSync(join(folder, "..", ".git")); }],
  ["a damaged .git directory", (folder: string) => { mkdirSync(join(folder, ".git")); }],
  ["a .git file whose repository has gone", (folder: string) => { writeFileSync(join(folder, ".git"), `gitdir: ${join(folder, "gone")}\n`); }],
  ["a bare repository", (folder: string) => { git(folder, "init", "--quiet", "--bare"); }],
  ["an unreadable Git configuration", (folder: string) => {
    git(folder, "init", "--quiet");
    writeFileSync(join(folder, ".git", "config"), "[broken");
  }],
] as const) {
  test(`a worktree launch never falls back in place for ${name}`, async () => {
    await withFolder(async (h) => {
      arrange(h.folder);
      assert.equal(await h.manager.start(h.spec("worktree", true)), false);
      assert.deepEqual(h.providers, [], "no agent was started");
      assert.match(h.errors().at(-1)!, /worktree isolation failed/u);
      assert.equal(h.statuses.at(-1)!.status, "failed");
      assert.equal(existsSync(join(h.root, "data", "worktrees")), false, "no worktree was made");
    }, { repository: false });
  });
}

test("a worktree launch never falls back in place when the session has a worktree to go back to", async () => {
  await withFolder(async (h) => {
    const path = await stoppedWithWorktree(h);
    rmSync(join(h.folder, ".git"), { recursive: true });
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
    assert.deepEqual(h.providers, [], "no agent was started");
    assert.equal(h.store.readMeta(SESSION)!.worktreePath, path);
    assert.equal(readFileSync(join(path, "draft"), "utf8"), "uncommitted");
  });
});

/** Private launch machinery that a test stands in for. */
interface Internals {
  worktreePreparationLimit: number;
  worktreePreparationQueue: unknown[];
  worktreePreparations: Set<number>;
  releaseWorktreePreparation: (generation: number) => void;
  runnerOwnerHash?: string;
  prepareWorktreeSetup: (...args: unknown[]) => Promise<string>;
  journalLaunchRollback: (...args: unknown[]) => Promise<void>;
  worktreeSetupApprovals: Map<string, (decision: string) => void>;
  worktreePortAllocator: { allocate: (...args: unknown[]) => unknown };
  createSessionWorktree: (...args: unknown[]) => Promise<unknown>;
  assertHostIsolationContextSupported: (meta: unknown) => void;
  runnerOwnedWorktreeBlocksWorkspaceRemap: (...args: unknown[]) => boolean;
  forking: Set<string>;
  launch: () => Promise<boolean>;
  cleanupJournal: { list: () => unknown[] };
  removeRecordedWorktree: (...args: unknown[]) => Promise<unknown>;
  reapWorktree: (...args: unknown[]) => Promise<void>;
  store: SessionStore;
  resolveProviderAccount?: unknown;
  resolveAcpContext?: unknown;
}
const internals = (h: Harness) => h.manager as unknown as Internals;

/** Restart and run `during` while Git is reattaching the worktree. */
async function whileReattaching(
  h: Harness, during: (restarting: Promise<boolean>, answer: () => void) => Promise<void>,
): Promise<void> {
  const armed = join(h.root, "armed");
  const create = h.store.create.bind(h.store);
  h.store.create = (meta: SessionMeta) => { create(meta); writeFileSync(armed, ""); };
  try {
    await withPausedGit(h, `[ -e '${armed}' ]`, async (paused) => {
      const restarting = h.manager.start(h.spec("worktree", true));
      await waitFor(paused.asked, "the restart did not begin reattaching the worktree");
      assert.equal(h.store.readMeta(SESSION)!.worktreePending, true);
      await during(restarting, paused.answer);
    });
  } finally {
    h.store.create = create;
  }
}

/** Every way a restart can end before its worktree is ready. */
const INTERRUPTIONS: Array<[string, (h: Harness) => Promise<void>]> = [
  ["is stopped while its worktree is being reattached", (h) => whileReattaching(h, async (restarting, answer) => {
    h.manager.stop(SESSION);
    answer();
    assert.equal(await restarting, false);
  })],
  ["has its worktree setup cancelled", async (h) => {
    const setup = internals(h).prepareWorktreeSetup;
    internals(h).prepareWorktreeSetup = async () => { h.manager.stop(SESSION); return "cancelled"; };
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
    internals(h).prepareWorktreeSetup = setup;
  }],
  ["is stopped while it waits for a worktree preparation slot", async (h) => {
    const limit = internals(h).worktreePreparationLimit;
    internals(h).worktreePreparationLimit = 0;
    const restarting = h.manager.start(h.spec("worktree", true));
    await waitFor(() => internals(h).worktreePreparationQueue.length === 1, "the restart did not wait for a slot");
    h.manager.stop(SESSION);
    assert.equal(await restarting, false);
    internals(h).worktreePreparationLimit = limit;
  }],
  ["cannot remove an old Pi transcript", async (h) => {
    h.store.patchMeta(SESSION, { driver: "pi", adoptedProviderState: { driver: "pi", sessionDir: join(h.root, "unrecognized") } });
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
    h.store.patchMeta(SESSION, { adoptedProviderState: undefined });
  }],
  ["asks for the retired exec driver", async (h) => {
    assert.equal(await h.manager.start({ ...h.spec("worktree", true), driver: "codex", command: "codex" }), false);
    assert.equal(h.statuses.at(-1)!.status, "failed");
  }],
  ["is replaced by a restart the runner cannot isolate", (h) => whileReattaching(h, async (restarting, answer) => {
    const supported = internals(h).assertHostIsolationContextSupported;
    internals(h).assertHostIsolationContextSupported = () => { throw new Error("unsupported"); };
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
    internals(h).assertHostIsolationContextSupported = supported;
    answer();
    assert.equal(await restarting, false);
  })],
];

for (const [recorded, stopped] of [["listed", stoppedWithWorktree], ["legacy", stoppedWithLegacyWorktree]] as const) {
  for (const [ending, interrupt] of INTERRUPTIONS) {
    test(`a restart that ${ending} keeps the ${recorded} worktree for the next one`, { skip: process.platform === "win32" }, async () => {
      await withFolder(async (h) => {
        const path = await stopped(h);
        await interrupt(h);
        assert.equal(h.providers.length, 0, "no agent was started");
        await assertWorktreeKept(h, path);
        assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
        assert.deepEqual(h.providers.map((provider) => provider.cwd), [path], "the next restart runs in the worktree");
      });
    });
  }
}

/** Every way a restart can end after it has remade the session's missing worktree. Setup itself is the real
 * one, so what it records for the worktree is there when the launch ends. */
const ENDINGS_AFTER_REMAKING: Array<[string, (h: Harness) => Promise<void>]> = [
  ["is stopped before setup begins", async (h) => {
    const create = internals(h).createSessionWorktree;
    internals(h).createSessionWorktree = async (...args) => {
      const made = await create.apply(h.manager, args);
      h.manager.stop(SESSION);
      return made;
    };
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
    internals(h).createSessionWorktree = create;
  }],
  ["is stopped while setup waits for approval", async (h) => {
    const restarting = h.manager.start(h.spec("worktree", true));
    await waitFor(() => h.store.readMeta(SESSION)!.worktrees?.[0]?.setup?.status === "awaiting_trust", "setup did not ask for approval");
    h.manager.stop(SESSION);
    assert.equal(await restarting, false);
  }],
  ["is stopped as setup finishes", async (h) => {
    const setup = internals(h).prepareWorktreeSetup;
    internals(h).prepareWorktreeSetup = async (...args) => {
      const result = await withoutSetup(h, () => setup.apply(h.manager, args));
      h.manager.stop(SESSION);
      return result;
    };
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
    internals(h).prepareWorktreeSetup = setup;
  }],
  ["cannot start its agent", async (h) => {
    const launch = internals(h).launch;
    internals(h).launch = async () => false;
    assert.equal(await withoutSetup(h, () => h.manager.start(h.spec("worktree", true))), false);
    internals(h).launch = launch;
  }],
];

/** Let setup finish by declining it, as a person would. */
async function withoutSetup<T>(h: Harness, body: () => Promise<T>): Promise<T> {
  const running = body();
  let done = false;
  void running.finally(() => { done = true; }).catch(() => undefined);
  await waitFor(() => done || h.store.readMeta(SESSION)!.worktrees?.[0]?.setup?.status === "awaiting_trust", "setup did not ask for approval");
  for (const [key, resolve] of internals(h).worktreeSetupApprovals) {
    if (key.startsWith(`${SESSION}:`)) resolve("declined");
  }
  return running;
}

function commitSetup(h: Harness, config: string): void {
  writeFileSync(join(h.folder, ".wollipog.json"), config);
  git(h.folder, "add", ".wollipog.json");
  git(h.folder, "commit", "--quiet", "-m", "setup");
}

/** A stopped session whose worktree, recorded only as its path, has gone. Its branch holds `config`. */
async function stoppedWithMissingWorktree(h: Harness, config: string): Promise<string> {
  commitSetup(h, config);
  const setup = internals(h).prepareWorktreeSetup;
  internals(h).prepareWorktreeSetup = async () => "none";
  const path = await stoppedWithLegacyWorktree(h);
  internals(h).prepareWorktreeSetup = setup;
  git(h.folder, "worktree", "remove", "--force", path);
  return path;
}

const SETUP_CONFIG = JSON.stringify({ version: 1, setup: [{ name: "Prepare", command: ["true"], timeoutSeconds: 10 }] });

for (const [[ending, end], runnerRestarts] of ENDINGS_AFTER_REMAKING.flatMap((item) => [[item, false], [item, true]] as const)) {
  test(`a restart that remade a missing worktree and ${ending} leaves the next one the same worktree to make${runnerRestarts ? " after runner restarts" : ""}`,
    { skip: process.platform === "win32" }, async () => {
      await withFolder(async (h) => {
        const path = await stoppedWithMissingWorktree(h, SETUP_CONFIG);
        await end(h);
        assert.equal(h.providers.length, 0, "no agent was started");
        const meta = h.store.readMeta(SESSION)!;
        assert.equal(meta.worktreePath, path, "the session still selects its worktree");
        assert.equal(meta.worktreePending ?? false, false);
        assert.deepEqual(await h.checkouts(), [h.folder], "the half-prepared worktree is undone");
        assert.deepEqual(internals(h).cleanupJournal.list(), [], "nothing is left to remove it later");
        const restart = async (runner: Harness) => {
          assert.equal(await withoutSetup(runner, () => runner.manager.start(h.spec("worktree", true))), true, h.errors().join("; "));
          assert.equal(runner.store.readMeta(SESSION)!.worktrees![0]!.setup?.status, "declined", "setup was offered again");
          assert.deepEqual(h.providers.map((provider) => provider.cwd), [path], "the next restart runs in the worktree");
        };
        if (!runnerRestarts) return restart(h);
        await withNextRunner(h, async () => {});
        await withNextRunner(h, restart);
      });
    });
}

/** Answer Git's next removal of a worktree with a failure that passes. */
async function whileRemovalFails<T>(h: Harness, body: () => Promise<T>): Promise<T> {
  const remove = internals(h).removeRecordedWorktree;
  internals(h).removeRecordedWorktree = async () => ({ removed: false, reason: "unavailable" });
  try {
    return await body();
  } finally {
    internals(h).removeRecordedWorktree = remove;
  }
}

test("a remade worktree that could be neither prepared nor removed is not used unprepared by the next restart",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      const path = await stoppedWithMissingWorktree(h, "{ not json");
      const allocator = internals(h).worktreePortAllocator;
      const allocate = allocator.allocate;
      allocator.allocate = () => { throw new Error("no port block is free"); };
      assert.equal(await whileRemovalFails(h, () => h.manager.start(h.spec("worktree", true))), false);
      allocator.allocate = allocate;
      assert.deepEqual(await h.checkouts(), [h.folder, path], "the worktree is still there");

      for (const attempt of ["next", "one after"]) {
        assert.equal(await h.manager.start(h.spec("worktree", true)), false, attempt);
        assert.equal(h.providers.length, 0, "no agent runs where the setup configuration is invalid");
        assert.match(h.statuses.at(-1)!.detail!, /Invalid worktree setup configuration/u);
        assert.equal(h.store.readMeta(SESSION)!.worktreePath, path);
      }
    });
  });

for (const [launch, prepare] of [
  ["restart that is replaced as it remakes a missing worktree", stoppedWithMissingWorktree],
  ["first launch that is replaced as it makes its worktree", async (h: Harness, config: string) => { commitSetup(h, config); return null; }],
] as const) {
  test(`a ${launch} leaves its replacement the setup configuration to read`,
    { skip: process.platform === "win32" }, async () => {
      await withFolder(async (h) => {
        const path = await prepare(h, "{ not json");
        const create = internals(h).createSessionWorktree;
        let replacement: Promise<boolean> | undefined;
        internals(h).createSessionWorktree = async (...args) => {
          const made = await create.apply(h.manager, args);
          internals(h).createSessionWorktree = create;
          replacement = h.manager.start(h.spec("worktree", true));
          await Promise.race([replacement, new Promise<void>((resolve) => setTimeout(resolve, 300))]);
          return made;
        };
        assert.equal(await h.manager.start(h.spec("worktree", true)), false);
        assert.equal(await replacement, false);
        assert.equal(h.providers.length, 0, "no agent runs where the setup configuration is invalid");
        assert.match(h.statuses.at(-1)!.detail!, /Invalid worktree setup configuration/u);
        if (path) assert.equal(h.store.readMeta(SESSION)!.worktreePath, path);
      });
    });
}

/** Run `body` with a runner started later on what `h`'s has stored. */
async function withNextRunner(h: Harness, body: (next: Harness) => Promise<void>): Promise<void> {
  const manager = nextRunner(h);
  const next = { ...h, manager, store: internals({ ...h, manager }).store };
  try {
    await waitFor(() => internals(next).cleanupJournal.list().length === 0, "the next runner did not finish the rollback");
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    await body(next);
  } finally {
    manager.shutdownAll();
  }
}

const INTERRUPTED_ROLLBACKS: Array<[string, string, (h: Harness, during: () => Promise<void>) => Promise<void>]> = [
  ["a stopped launch", SETUP_CONFIG, async (h, during) => {
    const restarting = h.manager.start(h.spec("worktree", true));
    await waitFor(() => h.store.readMeta(SESSION)!.worktrees?.[0]?.setup?.status === "awaiting_trust", "setup did not ask for approval");
    await during();
    h.manager.stop(SESSION);
    assert.equal(await restarting, false);
  }],
  ["a launch with an invalid setup configuration", "{ not json", async (h, during) => {
    const setup = internals(h).prepareWorktreeSetup;
    internals(h).prepareWorktreeSetup = async (...args) => { await during(); return setup.apply(h.manager, args); };
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
  }],
];

for (const [ended, config, end] of INTERRUPTED_ROLLBACKS) {
  for (const discarded of [false, true]) {
    test(`a runner that stops before it undoes the worktree ${ended} remade${discarded ? ", which was discarded," : ""} leaves the rest to the next one`,
      { skip: process.platform === "win32" }, async () => {
        await withFolder(async (h) => {
          const path = await stoppedWithMissingWorktree(h, config);
          // The rollback is on record, and this runner gets no further with it.
          internals(h).reapWorktree = async () => {};
          await end(h, async () => { if (discarded) await h.manager.discardWorktree(SESSION, path); });
          assert.equal(internals(h).cleanupJournal.list().length, 1);
          assert.deepEqual(await h.checkouts(), [h.folder, path]);

          const assertUndone = async (next: Harness): Promise<void> => {
            assert.deepEqual(await h.checkouts(), [h.folder]);
            const meta = next.store.readMeta(SESSION)!;
            assert.equal(meta.worktreePath, discarded ? null : path);
            assert.equal(meta.worktreeRecovery, undefined);
            if (discarded) assert.deepEqual(meta.worktrees ?? [], []);
          };
          await withNextRunner(h, async (next) => assertUndone(next));
          // And once more, now that startup has seen the row without its worktree.
          await withNextRunner(h, async (next) => {
            await assertUndone(next);
            if (discarded) return;
            const started = await withoutSetup(next, () => next.manager.start(h.spec("worktree", true)));
            assert.equal(started, config === SETUP_CONFIG, h.errors().join("; "));
            if (started) {
              assert.equal(next.store.readMeta(SESSION)!.worktrees![0]!.setup?.status, "declined", "setup was offered again");
              assert.deepEqual(h.providers.map((provider) => provider.cwd), [path], "the next restart runs in the worktree");
            } else {
              assert.deepEqual(h.providers, [], "no agent runs where the setup configuration is invalid");
              assert.equal(next.store.readMeta(SESSION)!.worktreeRecovery, undefined);
            }
          });
        });
      });
  }
}

test("a worktree left unprepared in one Location is still unprepared after a launch in another",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      const other = join(h.root, "other");
      mkdirSync(other);
      git(other, "init", "--quiet", "--initial-branch=main");
      git(other, "commit", "--quiet", "--allow-empty", "-m", "base");
      commitSetup(h, "{ not json");
      const allocator = internals(h).worktreePortAllocator;
      const allocate = allocator.allocate;
      allocator.allocate = () => { throw new Error("no port block is free"); };
      assert.equal(await whileRemovalFails(h, () => h.manager.start(h.spec("worktree", true))), false);
      assert.equal(await h.manager.start({ ...h.spec("worktree", true), workspaceId: "other", workspacePath: other }), false);
      allocator.allocate = allocate;
      assert.equal((await h.checkouts()).length, 2, "the first Location's worktree is still there");

      assert.equal(await h.manager.start(h.spec("worktree", true)), false);
      assert.equal(h.providers.length, 0, "no agent runs where the setup configuration is invalid");
      assert.match(h.statuses.at(-1)!.detail!, /Invalid worktree setup configuration/u);
    });
  });

/** Run `body` with a `wsl.exe` that runs each command here, under one guest home for every distribution.
 * `enter` puts a distribution's own files at that home, so two of them have the same paths. */
async function withDistributions(h: Harness, body: (guest: string, enter: (distro: string) => void) => Promise<void>): Promise<void> {
  const bin = join(h.root, "bin");
  const guest = join(h.root, "guest");
  mkdirSync(bin);
  writeFileSync(join(bin, "wsl.exe"), `#!/bin/sh
while [ "$1" != --exec ]; do
  if [ "$1" = --cd ]; then cd "$2" || exit 1; fi
  shift
done
shift
HOME='${guest}' exec "$@"
`);
  chmodSync(join(bin, "wsl.exe"), 0o755);
  let current: string | null = null;
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  try {
    await body(guest, (distro) => {
      if (current) renameSync(guest, `${guest}-${current}`);
      if (existsSync(`${guest}-${distro}`)) renameSync(`${guest}-${distro}`, guest);
      else mkdirSync(guest);
      current = distro;
    });
  } finally {
    process.env.PATH = PATH;
  }
}

test("a worktree left unprepared in one WSL distribution is still unprepared after a launch at the same path in another",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      await withDistributions(h, async (guest, enter) => {
        internals(h).runnerOwnerHash = "a".repeat(64);
        const folder = join(guest, "app");
        const spec = (distro: string): SessionLaunchSpec => ({
          ...h.spec("worktree", true), workspaceId: distro, workspacePath: folder, context: { kind: "wsl", distro },
        });
        const repository = (config?: string): void => {
          mkdirSync(folder);
          git(folder, "init", "--quiet", "--initial-branch=main");
          git(folder, "commit", "--quiet", "--allow-empty", "-m", "base");
          if (config) commitSetup({ ...h, folder }, config);
        };
        const checkouts = () => git(folder, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));

        enter("first");
        repository("{ not json");
        assert.equal(await whileRemovalFails(h, () => h.manager.start(spec("first"))), false);
        assert.match(h.statuses.at(-1)!.detail!, /Invalid worktree setup configuration/u);
        const left = checkouts();
        assert.equal(left.length, 2, "the first distribution's worktree is still there");

        enter("second");
        repository();
        const { launch } = internals(h);
        let made: string[] = [];
        internals(h).launch = async () => { made = checkouts(); return false; };
        assert.equal(await h.manager.start(spec("second")), false);
        internals(h).launch = launch;
        assert.deepEqual(made, left, "the second distribution's worktree was made at the same path");
        assert.equal(checkouts().length, 1, "and is undone");

        enter("first");
        assert.deepEqual(checkouts(), left);
        assert.equal(await h.manager.start(spec("first")), false);
        assert.deepEqual(h.providers, [], "no agent runs where the setup configuration is invalid");
        assert.match(h.statuses.at(-1)!.detail!, /Invalid worktree setup configuration/u);
      });
    });
  });

test("a first launch interrupted once its rollback for an invalid setup configuration is on record selects nothing",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      const other = join(h.root, "other");
      mkdirSync(other);
      git(other, "init", "--quiet", "--initial-branch=main");
      git(other, "commit", "--quiet", "--allow-empty", "-m", "base");
      commitSetup(h, "{ not json");
      const journal = internals(h).journalLaunchRollback;
      let journaled = false;
      internals(h).journalLaunchRollback = async (...args) => {
        await journal.apply(h.manager, args);
        journaled = true;
        // This runner gets no further.
        return new Promise<void>(() => {});
      };
      void h.manager.start(h.spec("worktree", true));
      await waitFor(() => journaled, "the rollback was not recorded");
      assert.equal((await h.checkouts()).length, 2);
      // The next runner takes back the preparation slot of a runner that is gone. This one still holds its own.
      for (const generation of internals(h).worktreePreparations) internals(h).releaseWorktreePreparation(generation);

      await withNextRunner(h, async (next) => {
        assert.deepEqual(await h.checkouts(), [h.folder], "the worktree is removed");
        const meta = next.store.readMeta(SESSION)!;
        assert.equal(meta.worktreePath, null);
        assert.equal(meta.worktreeBranch, undefined);
        assert.deepEqual(meta.worktrees ?? [], []);
        assert.equal(await next.manager.start({ ...h.spec("worktree", true), workspaceId: "other", workspacePath: other }), true, h.errors().join("; "));
        assert.deepEqual(h.providers.map((provider) => provider.cwd), [next.store.readMeta(SESSION)!.worktreePath]);
      });
    });
  });

test("a remade worktree discarded while it is prepared is not selected once its launch is stopped",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      const path = await stoppedWithMissingWorktree(h, SETUP_CONFIG);
      const restarting = h.manager.start(h.spec("worktree", true));
      await waitFor(() => h.store.readMeta(SESSION)!.worktrees?.[0]?.setup?.status === "awaiting_trust", "setup did not ask for approval");
      assert.equal((await h.manager.discardWorktree(SESSION, path)).retirement?.status, "deferred");
      h.manager.stop(SESSION);
      assert.equal(await restarting, false);
      assert.equal(h.store.readMeta(SESSION)!.worktreePath, null, "the discarded worktree is not selected");
      assert.deepEqual(h.store.readMeta(SESSION)!.worktrees ?? [], []);
      assert.deepEqual(await h.checkouts(), [h.folder]);
      assert.deepEqual(internals(h).cleanupJournal.list(), []);
    });
  });

test("a missing worktree that could not be prepared is not used unprepared by the next restart",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      const path = await stoppedWithMissingWorktree(h, "{ not json");
      const allocator = internals(h).worktreePortAllocator;
      const allocate = allocator.allocate;
      allocator.allocate = () => { throw new Error("no port block is free"); };
      assert.equal(await h.manager.start(h.spec("worktree", true)), false);
      allocator.allocate = allocate;
      assert.equal(h.store.readMeta(SESSION)!.worktreePath, path, "the session still selects its worktree");
      assert.deepEqual(await h.checkouts(), [h.folder]);

      assert.equal(await h.manager.start(h.spec("worktree", true)), false);
      assert.equal(h.providers.length, 0, "no agent runs where the setup configuration is invalid");
      assert.match(h.statuses.at(-1)!.detail!, /Invalid worktree setup configuration/u);
      assert.equal(h.store.readMeta(SESSION)!.worktreePath, path);
      assert.deepEqual(await h.checkouts(), [h.folder], "the unvalidated worktree is removed, as for a first launch");
    });
  });

test("a first launch that is stopped during setup still undoes the worktree it made", async () => {
  await withFolder(async (h) => {
    internals(h).prepareWorktreeSetup = async () => { h.manager.stop(SESSION); return "none"; };
    assert.equal(await h.manager.start(h.spec("worktree", true)), false);
    assert.equal(h.store.readMeta(SESSION)!.worktreePath, null);
    assert.deepEqual(await h.checkouts(), [h.folder]);
  });
});

test("a cancelled launch settles its receipt when making its worktree then fails", async () => {
  await withFolder(async (h) => {
    const { lifecycle, seen } = receipt();
    internals(h).createSessionWorktree = async () => { h.manager.stop(SESSION); throw new Error("interrupted"); };
    assert.equal(await h.manager.start(h.spec("worktree", true), undefined, undefined, lifecycle), false);
    assert.match(seen.at(-1)!, /^failed:COMMAND_CANCELLED:/u, seen.join());
  });
});

/** Refusals of a replacement launch for a reason other than its target. Each refuses only that launch. */
const REFUSALS: Array<[string, (h: Harness) => SessionLaunchSpec]> = [
  ["the runner cannot isolate it", (h) => {
    const supported = internals(h).assertHostIsolationContextSupported.bind(h.manager);
    internals(h).assertHostIsolationContextSupported = () => {
      internals(h).assertHostIsolationContextSupported = supported;
      throw new Error("unsupported");
    };
    return h.spec("in_place", false);
  }],
  ["its workspace changed", (h) => {
    // Allowed when the launch begins, and refused once it reads the stored row again.
    let reads = 0;
    internals(h).runnerOwnedWorktreeBlocksWorkspaceRemap = () => ++reads === 2;
    return h.spec("in_place", false);
  }],
  ["its conversation is being forked", (h) => {
    internals(h).forking.add(SESSION);
    return h.spec("in_place", false);
  }],
  ["its session context is rejected", (h) => {
    internals(h).resolveAcpContext = () => { throw new Error("not allowed"); };
    return { ...h.spec("in_place", false), driver: "acp" };
  }],
  ["it asks for the retired exec driver", (h) => ({ ...h.spec("in_place", false), driver: "codex", command: "codex" })],
];

function assertSettled(h: Harness): void {
  assert.ok(["failed", "idle"].includes(h.store.readMeta(SESSION)!.status), "the session is not left queued or starting");
}

for (const [reason, refuse] of REFUSALS) {
  test(`a restart refused because ${reason} gives back the slot of the queued launch it replaced`, async () => {
    await withFolder(async (h) => {
      assert.equal(await queuedLaunch(h, h.spec("in_place", false), async () => {
        assert.equal(await h.manager.start(refuse(h)), false);
      }), false, "the replaced launch settles without an agent");
      assert.deepEqual(h.providers, []);
      assertSettled(h);
      void h.manager.start(h.spec("in_place", false, "other"));
      await waitFor(() => h.manager.liveSessionIds().includes("other"), "the runner's only slot was never given back");
    }, { capacity: 1 });
  });

  test(`a restart refused because ${reason} ends the start it replaced and gives back its slot`, async () => {
    await withFolder(async (h) => {
      let release!: () => void;
      h.holdStart.until = new Promise<void>((resolve) => { release = resolve; });
      const starting = h.manager.start(h.spec("in_place", false), "first message");
      await waitFor(() => h.providers.length === 1, "the agent was not started");
      assert.equal(await h.manager.start(refuse(h)), false);
      release();
      assert.equal(await starting, false);
      assert.equal(h.providers[0]!.disposed, true);
      assert.deepEqual(h.manager.liveSessionIds(), []);
      assertSettled(h);
      void h.manager.start(h.spec("in_place", false, "other"));
      await waitFor(() => h.manager.liveSessionIds().includes("other"), "the runner's only slot was never given back");
    }, { capacity: 1 });
  });
}

test("a refusal that reports no status of its own still answers the restart it refused", async () => {
  await withFolder(async (h) => {
    assert.equal(await queuedLaunch(h, h.spec("in_place", false), async () => {
      assert.equal(await h.manager.start({ ...REFUSALS[0]![1](h), controlPlaneLaunchId: "restart" }), false);
    }), false);
    const status = h.statuses.filter((item) => item.sessionId === SESSION).at(-1)!;
    assert.deepEqual([status.status, status.controlPlaneLaunchId], ["failed", "restart"]);
  }, { capacity: 1 });
});

test("a refused restart leaves a running agent its slot and its status", async () => {
  await withFolder(async (h) => {
    assert.equal(await h.manager.start(h.spec("in_place", false)), true);
    assert.equal(await h.manager.start(REFUSALS[0]![1](h)), false);
    assert.equal(h.providers[0]!.disposed, false);
    assert.equal(h.store.readMeta(SESSION)!.status, "idle");
    void h.manager.start(h.spec("in_place", false, "other"));
    await waitFor(() => h.statuses.some((status) => status.sessionId === "other" && status.status === "queued") ||
      h.providers[0]!.disposed, "the other session was admitted beside the running one");
  }, { capacity: 1 });
});

test("a restart keeps the provider account of the launch it replaces, so its account is never refused", async () => {
  await withFolder(async (h) => {
    let restarted: Promise<boolean> | undefined;
    assert.equal(await queuedLaunch(h, h.spec("in_place", false), async () => {
      internals(h).resolveProviderAccount = () => { throw new Error("unknown account"); };
      restarted = h.manager.start(h.spec("in_place", false));
    }), false);
    assert.equal(await restarted, true, h.errors().join("; "));
  }, { capacity: 1 });
});

/** A runner that starts again on what an earlier one stored. */
function nextRunner(h: Harness): SessionManager {
  const next = new SessionManager(() => {}, () => {}, new SessionStore(join(h.root, "sessions")), RUNNER, undefined,
    ((_driver: unknown, launch: { cwd: string }) => {
      h.providers.push({ cwd: launch.cwd, disposed: false, prompts: [] });
      return {
        pid: 1, initialize: async () => {}, newSession: async () => "conversation", prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => "conversation",
      };
    }) as never, join(h.root, "data"), 4);
  next.reconcileStore();
  return next;
}

for (const [recorded, stopped] of [["listed", stoppedWithWorktree], ["legacy", stoppedWithLegacyWorktree]] as const) {
  test(`a runner that shuts down during a restart leaves the ${recorded} worktree for the next runner`,
    { skip: process.platform === "win32" }, async () => {
      await withFolder(async (h) => {
        const path = await stopped(h);
        await whileReattaching(h, async (restarting, answer) => {
          h.manager.shutdownAll();
          answer();
          assert.equal(await restarting, false);
        });
        const next = nextRunner(h);
        try {
          const store = new SessionStore(join(h.root, "sessions"));
          assert.equal(store.readMeta(SESSION)!.worktreePending ?? false, false, "the worktree is not left marked as being prepared");
          assert.equal(store.readMeta(SESSION)!.worktreePath, path);
          assert.equal(await next.start(h.spec("worktree", true)), true);
          assert.deepEqual(h.providers.map((provider) => provider.cwd), [path]);
        } finally {
          next.shutdownAll();
        }
      });
    });
}

/** A runner process that restarts the session and never gets past reattaching its worktree. */
const RESTARTING_RUNNER = `
  import { join } from "node:path";
  import { writeFileSync } from "node:fs";
  const { root, spec, runnerId, manager, store } = JSON.parse(process.env.RESTART_FIXTURE);
  const { SessionManager } = await import(manager);
  const { SessionStore } = await import(store);
  const sessions = new SessionStore(join(root, "sessions"));
  const create = sessions.create.bind(sessions);
  sessions.create = (meta) => { create(meta); writeFileSync(join(root, "armed"), ""); };
  const runner = new SessionManager(() => {}, () => {}, sessions, runnerId, undefined,
    () => { throw new Error("no agent may start"); }, join(root, "data"), 4);
  await runner.start(spec);
`;

for (const [recorded, stopped] of [["listed", stoppedWithWorktree], ["legacy", stoppedWithLegacyWorktree]] as const) {
  test(`a runner process killed during a restart leaves the ${recorded} worktree for the next runner`,
    { skip: process.platform === "win32" }, async () => {
      await withFolder(async (h) => {
        const path = await stopped(h);
        h.manager.shutdownAll();
        await withPausedGit(h, `[ -e '${join(h.root, "armed")}' ]`, async (paused) => {
          const runner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", RESTARTING_RUNNER], {
            stdio: ["ignore", "ignore", "inherit"],
            env: { ...process.env, RESTART_FIXTURE: JSON.stringify({
              root: h.root, spec: h.spec("worktree", true), runnerId: RUNNER,
              manager: new URL("./session-manager.js", import.meta.url).href,
              store: new URL("./session-store.js", import.meta.url).href,
            }) },
          });
          const exited = once(runner, "exit");
          try {
            await waitFor(() => paused.asked() || runner.exitCode !== null, "the runner did not begin reattaching the worktree");
          } finally {
            runner.kill("SIGKILL");
          }
          assert.deepEqual(await exited, [null, "SIGKILL"], "the runner was killed, not finished");
        });
        const stored = new SessionStore(join(h.root, "sessions")).readMeta(SESSION)!;
        assert.deepEqual([stored.status, stored.worktreePending, stored.worktreePath], ["starting", true, path]);
        const next = nextRunner(h);
        try {
          const store = new SessionStore(join(h.root, "sessions"));
          assert.equal(store.readMeta(SESSION)!.worktreePending ?? false, false, "the worktree is not left marked as being prepared");
          assert.equal(store.readMeta(SESSION)!.worktreePath, path);
          assert.equal(await next.start(h.spec("worktree", true)), true);
          assert.deepEqual(h.providers.map((provider) => provider.cwd), [path]);
        } finally {
          next.shutdownAll();
        }
      });
    });
}

test("a worktree discarded during a restart that is then stopped is removed and not selected again",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      const path = await stoppedWithWorktree(h);
      rmSync(join(path, "draft"));
      git(h.root, "init", "--quiet", "--bare", "remote.git");
      git(h.folder, "remote", "add", "origin", join(h.root, "remote.git"));
      git(path, "push", "--quiet", "--set-upstream", "origin", "fix/selected");
      await whileReattaching(h, async (restarting, answer) => {
        const result = h.manager.discardWorktree(SESSION, path);
        h.manager.stop(SESSION);
        answer();
        await result;
        assert.equal(await restarting, false);
      });
      await waitFor(() => !existsSync(path), "the discarded worktree was kept");
      await waitFor(() => h.store.readMeta(SESSION)!.worktreePath === null, "the removed worktree is still selected");
      assert.deepEqual(h.store.readMeta(SESSION)!.worktrees, []);
      const next = nextRunner(h);
      next.shutdownAll();
      assert.equal(new SessionStore(join(h.root, "sessions")).readMeta(SESSION)!.worktreePath, null);
    });
  });

test("nothing uses the kept worktree as if it were ready while a restart reattaches it",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      const path = await stoppedWithWorktree(h);
      const spec = h.spec("worktree", true);
      await whileReattaching(h, async (restarting, answer) => {
        assert.equal(h.store.readMeta(SESSION)!.worktreePath, path);
        h.store.patchMeta(SESSION, { capabilities: { supportsConversationFork: true } as SessionMeta["capabilities"] });
        assert.match((await h.manager.rewind(SESSION, 1)).error!, /worktree is still being prepared/u);
        assert.match((await h.manager.forkConversation(SESSION, "fork", 1, "Fork")).error!, /worktree is still being prepared/u);
        await assert.rejects(h.manager.generateWorktreeSetupConfig(SESSION), /worktree is still being prepared/u);
        assert.equal(existsSync(join(path, ".wollipog.json")), false);
        const { retirement } = await h.manager.discardWorktree(SESSION, path);
        assert.equal(retirement.status, "deferred", "a worktree that a launch is reattaching is not removed under it");
        assert.ok(existsSync(join(path, "draft")));
        answer();
        assert.equal(await restarting, true, h.errors().join("; "));
      });
      assert.deepEqual(h.providers.map((provider) => provider.cwd), [path]);
      assert.equal(h.store.readMeta(SESSION)!.worktreePending, false);
      assert.equal(spec.sessionId, SESSION);
    });
  });

test("a worktree selected while a restart reattaches another is the one the session keeps",
  { skip: process.platform === "win32" }, async () => {
    await withFolder(async (h) => {
      await stoppedWithWorktree(h);
      const { worktree } = await h.manager.requestWorktree(SESSION, { baseRef: "main", branch: "fix/other" });
      const first = h.store.readMeta(SESSION)!.worktrees!.find((item) => item.path !== worktree.path)!.path;
      await whileReattaching(h, async (restarting, answer) => {
        const selecting = h.manager.selectWorktree(SESSION, first);
        answer();
        await selecting;
        assert.equal(await restarting, true, h.errors().join("; "));
      });
      assert.deepEqual(h.providers.map((provider) => provider.cwd), [first]);
      assert.equal(h.store.readMeta(SESSION)!.worktreePath, first);
    });
  });
