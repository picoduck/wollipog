import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { buildCodexTurnParams } from "./drivers/codex-app-server.js";
import { buildBwrapArgs, bwrapPathWritable } from "./spawn.js";
import { resolveExecutionIsolation } from "./execution-isolation.js";
import type { DriverOptions } from "./drivers/driver.js";

function row(sessionId: string, repoPath: string): SessionMeta {
  return { sessionId, agentId: "codex", workspaceId: "workspace", repoPath, worktreePath: null,
    driver: "codex-app-server", command: "codex", args: [], env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    agentSessionId: null, context: { kind: "native" }, status: "idle", title: "runtime", config: {},
    tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1 };
}

test("native sandboxed Codex gets private runtime storage, narrow mounts, and session cleanup", {
  skip: process.platform !== "linux",
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-runtime-"));
  const store = new SessionStore(root);
  const repository = join(root, "repo");
  mkdirSync(repository);
  const first = row("first", repository);
  store.create(first);
  store.create(row("second", repository));
  const captured: DriverOptions[] = [];
  const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, ((_kind, opts) => {
    captured.push(opts);
    return { pid: 1, initialize: async () => {}, newSession: async () => "thread",
      prompt: async () => "end_turn", dispose: () => {}, cancel: () => {}, setConfig: () => {},
      resolvePermission: () => false, agentSessionId: () => "thread" };
  }));
  try {
    const directory = (await manager.prepareRuntimeDirectory(first))!;
    assert.equal(directory, join(store.sessionPath("first"), "runtime"));
    assert.notEqual(directory, await manager.prepareRuntimeDirectory(store.readMeta("second")!));
    assert.equal(lstatSync(directory).mode & 0o777, 0o700);
    assert.equal(lstatSync(directory).uid, process.getuid!());
    for (const permissionMode of ["default", "orchestrator", "on-request"]) {
      const params = buildCodexTurnParams({ permissionMode }, "t", repository, [], undefined, [], null, false, [], [], null, directory);
      assert.deepEqual(params.sandboxPolicy.writableRoots, [repository, directory]);
      assert.ok(!params.sandboxPolicy.writableRoots.includes(store.sessionPath("first")));
    }
    const workspace = buildCodexTurnParams({ permissionMode: "auto-review" }, "t", repository, [], undefined, [], ":workspace", false, [], [], null, directory);
    assert.equal(workspace.sandboxPolicy, undefined, "the workspace deny profile stays active with its explicit runtime leaf grant");
    const readOnly = buildCodexTurnParams({ permissionMode: "read-only" }, "t", repository, [], undefined, [], ":read-only", false, [], [], null, directory);
    assert.equal(readOnly.sandboxPolicy, undefined, "the read-only deny profile stays active");
    assert.equal(await (manager as any).acquireAdmission("first"), true);
    assert.equal(await (manager as any).launch(store.readMeta("first")), true);
    assert.equal(captured[0]!.env.XDG_RUNTIME_DIR, directory);
    assert.equal(captured[0]!.env.TMPDIR, undefined, "runtime storage preserves the inherited temporary-directory behavior");
    assert.equal(captured[0]!.codexRuntimeDirectory, directory);
    let isolationState: any;
    const bwrapManager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, root, 1,
      undefined, undefined, { agentLimits: {}, agentWeights: {} }, { mode: "bwrap", network: "deny" },
      async (_policy, _context, _deps, state) => { isolationState = state; return undefined; });
    await (bwrapManager as any).resolveLaunchIsolation(first, repository, undefined, undefined, "provider", directory);
    assert.ok(isolationState.additionalWritableRoots.includes(directory));
    assert.ok(!isolationState.additionalWritableRoots.includes(store.sessionPath("first")));
    assert.ok(!isolationState.additionalWritableRoots.includes("/run/user/1000"));
    const options = buildBwrapArgs({ command: "codex", args: [], cwd: repository }, { backend: "bwrap", command: "bwrap", args: [], network: "deny",
      writableBinds: [{ source: directory, target: directory }] });
    assert.equal(bwrapPathWritable(options, directory), true);
    assert.equal(bwrapPathWritable(options, "/run/user/1000"), false);
    assert.equal(bwrapPathWritable(options, store.sessionPath("first")), false);
    bwrapManager.shutdownAll();
    store.patchMeta("second", { config: { permissionMode: "danger-full-access" } });
    assert.equal(await (manager as any).acquireAdmission("second"), true);
    assert.equal(await (manager as any).launch(store.readMeta("second")), true);
    assert.equal(captured[1]!.env.XDG_RUNTIME_DIR, undefined, "unsandboxed launch does not override the inherited environment");
    assert.equal(captured[1]!.codexRuntimeDirectory, undefined);
    manager.shutdownAll();
    store.remove("first");
    assert.equal(existsSync(directory), false);
    assert.equal(existsSync(join(store.sessionPath("second"), "runtime")), true);
  } finally { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

test("runtime preparation refuses unsafe leaves and preserves unsandboxed and other-context behavior", {
  skip: process.platform !== "linux",
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-runtime-refuse-"));
  const store = new SessionStore(root);
  const session = row("session", root);
  store.create(session);
  const manager = new SessionManager(() => {}, () => {}, store, "runner");
  try {
    const directory = (await manager.prepareRuntimeDirectory(session))!;
    chmodSync(directory, 0o755);
    assert.throws(() => manager.prepareRuntimeDirectory(session), /not private/);
    rmSync(directory, { recursive: true });
    symlinkSync(root, directory);
    assert.throws(() => manager.prepareRuntimeDirectory(session), /not private/);
    for (const unchanged of [
      { ...session, config: { permissionMode: "danger-full-access" } },
      { ...session, driver: "claude-code" as const },
      { ...session, context: { kind: "wsl" as const, distro: "Ubuntu" } },
    ]) {
      assert.equal(await manager.prepareRuntimeDirectory(unchanged), undefined);
      assert.equal(unchanged.env.XDG_RUNTIME_DIR, "/run/user/1000");
    }
  } finally { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});

// ACP includes Antigravity: compatibility changes its protocol, not its spawn boundary.
for (const driver of ["claude-code", "acp", "pi"] as const) {
  test(`${driver} bwrap launch receives only its private runtime leaf`, {
    skip: process.platform !== "linux",
  }, async () => {
    const inheritedRuntime = process.env.XDG_RUNTIME_DIR;
    const inheritedBus = process.env.DBUS_SESSION_BUS_ADDRESS;
    process.env.XDG_RUNTIME_DIR = "/run/user/runtime-fixture";
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    const root = mkdtempSync(join(tmpdir(), "native-runtime-"));
    const store = new SessionStore(root);
    const repository = join(root, "repo");
    mkdirSync(repository);
    const session = { ...row("session", repository), driver };
    store.create(session);
    let captured: DriverOptions | undefined;
    const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, ((_kind, opts) => {
      captured = opts;
      return { pid: 1, initialize: async () => {}, newSession: async () => "thread",
        prompt: async () => "end_turn", dispose: () => {}, cancel: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "thread" };
    }), root, 1, undefined, undefined, { agentLimits: {}, agentWeights: {} },
    { mode: "bwrap", network: "deny" }, async (policy, context, _deps, state) =>
      resolveExecutionIsolation(policy, context, {
        platform: "linux", uid: () => 1000, nativeHome: () => root,
        realpathNative: async (path) => path, existsNative: async () => true,
        mkdirNative: async () => {},
        resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path",
          launch: { command: "/usr/bin/bwrap", args: [] } }),
      }, state));
    try {
      assert.equal(await (manager as any).acquireAdmission("session"), true);
      assert.equal(await (manager as any).launch(store.readMeta("session")), true);
      assert.ok(captured);
      const directory = join(store.sessionPath("session"), "runtime");
      assert.equal(captured.env.XDG_RUNTIME_DIR, directory);
      assert.equal(captured.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/runtime-fixture/bus");
      assert.equal(captured.codexRuntimeDirectory, undefined);
      assert.equal(lstatSync(directory).mode & 0o7777, 0o700);
      assert.equal(lstatSync(directory).uid, process.getuid!());
      assert.equal(captured.isolation?.backend, "bwrap");
      if (captured.isolation?.backend !== "bwrap") throw new Error("missing bwrap");
      assert.ok(captured.isolation.writableBinds?.some((bind) => bind.source === directory && bind.target === directory));
      const args = buildBwrapArgs({ command: "true", args: [], cwd: repository }, captured.isolation);
      assert.equal(bwrapPathWritable(args, directory), true);
      assert.equal(bwrapPathWritable(args, store.sessionPath("session")), false);
      assert.equal(bwrapPathWritable(args, "/run/user/1000"), false);
      chmodSync(directory, 0o755);
      assert.throws(() => manager.prepareRuntimeDirectory(session), /not private/);
      rmSync(directory, { recursive: true });
      symlinkSync(repository, directory);
      assert.throws(() => manager.prepareRuntimeDirectory(session), /not private/);
      rmSync(directory);
      manager.shutdownAll();
      store.remove("session");
      assert.equal(existsSync(directory), false);
    } finally {
      manager.shutdownAll(); rmSync(root, { recursive: true, force: true });
      if (inheritedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = inheritedRuntime;
      if (inheritedBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
      else process.env.DBUS_SESSION_BUS_ADDRESS = inheritedBus;
    }
  });
}

test("runtime selection preserves excluded launches and covers forced managed-worktree bwrap", {
  skip: process.platform !== "linux",
}, () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-selection-"));
  const store = new SessionStore(root);
  const session = { ...row("s", root), driver: "claude-code" as const };
  store.create(session);
  const manager = new SessionManager(() => {}, () => {}, store, "runner");
  const bwrapManager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, root, 1,
    undefined, undefined, { agentLimits: {}, agentWeights: {} }, { mode: "bwrap", network: "deny" });
  const seatbeltManager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, root, 1,
    undefined, undefined, { agentLimits: {}, agentWeights: {} }, { mode: "seatbelt", network: "deny" });
  try {
    for (const driver of ["claude-code", "acp", "pi"] as const) {
      assert.equal(manager.prepareRuntimeDirectory({ ...session, driver }), undefined);
      assert.equal(seatbeltManager.prepareRuntimeDirectory({ ...session, driver }), undefined);
      assert.equal(manager.prepareRuntimeDirectory({ ...session, driver, config: { permissionMode: "danger-full-access" } }), undefined);
    }
    for (const excluded of [
      { ...session, context: { kind: "wsl", distro: "Ubuntu" } },
      { ...session, executionTarget: { adapter: "container" } },
      { ...session, executionTarget: { adapter: "cloud" } },
      { ...session, review: {} },
    ]) assert.equal(bwrapManager.prepareRuntimeDirectory(excluded as SessionMeta), undefined);
    assert.equal(existsSync(join(store.sessionPath("s"), "runtime")), false);
    // Exercise the selection with the same forced-boundary decision as resolveLaunchIsolation.
    (manager as any).requiresManagedWorktreeBwrap = () => true;
    const managed = { ...session, worktreePath: join(root, "worktree") };
    assert.equal(manager.prepareRuntimeDirectory(managed, root), undefined);
    assert.equal(manager.prepareRuntimeDirectory(managed, managed.worktreePath), join(store.sessionPath("s"), "runtime"));
  } finally { manager.shutdownAll(); bwrapManager.shutdownAll(); seatbeltManager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});
