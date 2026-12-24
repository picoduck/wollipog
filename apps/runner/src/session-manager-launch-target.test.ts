/** A launch's attested host target is checked against the workspace strategy the launch will actually
 * use, not the one its spec asked for (#1353). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import type { ExecutionTargetRef, RunnerToControlPlane, SessionLaunchSpec, SessionSnapshot } from "@wollipog/protocol";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type DurableCommandLifecycle } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";

const RUNNER = "runner";
const SESSION = "s1";
const CONFLICT = /execution target conflicts with the launch/u;

const git = (cwd: string, ...args: string[]) => execFileSync("git", [
  "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
  "-C", cwd, ...args,
], { encoding: "utf8" }).trim();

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
  providers: Array<{ sessionId: string; cwd: string; disposed: boolean; prompts: string[] }>;
  statuses: Array<Extract<RunnerToControlPlane, { type: "session_status" }>>;
  snapshots: SessionSnapshot[];
  holdPrompts: { until?: Promise<void> };
  spec: (strategy: "in_place" | "worktree", useWorktree: boolean, sessionId?: string) => SessionLaunchSpec;
  errors: () => string[];
  /** Every checkout Git has registered for the folder, its own first. */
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
  const factory = (_driver: unknown, launch: { cwd: string; env: Record<string, string> }, cb: { onPromptAccepted?: () => void }) => {
    const provider = { sessionId: launch.env.WOLLIPOG_SESSION_ID ?? "", cwd: launch.cwd, disposed: false, prompts: [] as string[] };
    providers.push(provider);
    return {
      pid: providers.length, initialize: async () => {}, newSession: async () => "conversation",
      prompt: async (text: string) => {
        provider.prompts.push(text);
        cb.onPromptAccepted?.();
        await holdPrompts.until;
        return "end_turn" as const;
      },
      cancel: () => {}, dispose: () => { provider.disposed = true; }, setConfig: () => {}, resolvePermission: () => false,
      agentSessionId: () => "conversation",
    };
  };
  const manager = new SessionManager((message) => {
    if (message.type === "session_status") statuses.push(message);
    if (message.type === "session_runtime_updated") snapshots.push(message.snapshot);
  }, () => {}, store, RUNNER, undefined, factory as never, join(root, "data"), options.capacity ?? 4);
  try {
    await body({
      root, folder, store, manager, providers, statuses, snapshots, holdPrompts,
      spec: (strategy, useWorktree, sessionId = SESSION) => ({
        sessionId, workspaceId: "app", workspacePath: folder, agentId: "claude", command: "claude", args: [], env: {},
        useWorktree, executionTarget: hostTarget(strategy), driver: "claude-code", context: { kind: "native" },
      }),
      errors: () => store.readEvents(SESSION).flatMap((event) => event.payload.kind === "error" ? [event.payload.message] : []),
      checkouts: () => git(folder, "worktree", "list", "--porcelain").split("\n")
        .filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length)),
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

test("a worktree launch runs in place only in a folder proven to hold no Git repository", async () => {
  await withFolder(async (h) => {
    assert.equal(await h.manager.start(h.spec("worktree", true)), true, h.errors().join("; "));
    assert.equal(h.providers.at(-1)!.cwd, h.folder);
    assert.ok(h.store.readEvents(SESSION).some((event) => event.payload.kind === "stderr" &&
      /not a git repo — running in place/u.test(event.payload.text)), "the exception is visible");
  }, { repository: false });
});

for (const [name, arrange] of [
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
