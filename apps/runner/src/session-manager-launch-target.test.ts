/** A launch's attested host target is checked against the workspace strategy the launch will actually
 * use, not the one its spec asked for (#1353). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import type { ExecutionTargetRef, RunnerToControlPlane, SessionLaunchSpec, SessionSnapshot } from "@wollipog/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  providers: Array<{ cwd: string; disposed: boolean; prompts: string[] }>;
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
  checkouts: () => string[];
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
    const provider = { cwd: launch.cwd, disposed: false, prompts: [] as string[] };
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
      checkouts: () => git(folder, "worktree", "list", "--porcelain").split("\n")
        .filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length))
        .filter((path) => !path.startsWith(join(root, "data", "worktree-pool"))),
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

function assertWorktreeKept(h: Harness, path: string): void {
  assert.equal(readFileSync(join(path, "draft"), "utf8"), "uncommitted");
  assert.deepEqual(h.checkouts(), [h.folder, path], "no worktree was made or removed");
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
    assertWorktreeKept(h, path);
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
    assert.deepEqual(h.checkouts(), [h.folder]);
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
    assertWorktreeKept(h, worktree.path);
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
    assertWorktreeKept(h, worktree.path);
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
    assertWorktreeKept(h, path);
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
    assertWorktreeKept(h, path);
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
              assert.equal(meta.worktreePath, null, "the restart has not settled its folder yet");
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

/** Run `body` with a Git that waits at the first command `when` (a shell condition) matches. */
async function withPausedGit(
  h: Harness, when: string, body: (git: { asked: () => boolean; answer: () => void }) => Promise<void>,
): Promise<void> {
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
    assertWorktreeKept(h, path);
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
          assertWorktreeKept(h, path);
          assert.equal(h.statuses.at(-1)!.worktreePath, path);
          git.answer();
          assert.equal(await replaced, false);
          assertWorktreeKept(h, path);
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
      assertWorktreeKept(h, path);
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
