import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { buildCodexTurnParams } from "./drivers/codex-app-server.js";
import { buildBwrapArgs, bwrapPathWritable } from "./spawn.js";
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
    const directory = (await manager.prepareCodexRuntimeDirectory(first))!;
    assert.equal(directory, join(store.sessionPath("first"), "runtime"));
    assert.notEqual(directory, await manager.prepareCodexRuntimeDirectory(store.readMeta("second")!));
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
    const directory = (await manager.prepareCodexRuntimeDirectory(session))!;
    chmodSync(directory, 0o755);
    await assert.rejects(manager.prepareCodexRuntimeDirectory(session), /not private/);
    rmSync(directory, { recursive: true });
    symlinkSync(root, directory);
    await assert.rejects(manager.prepareCodexRuntimeDirectory(session), /not private/);
    for (const unchanged of [
      { ...session, config: { permissionMode: "danger-full-access" } },
      { ...session, driver: "claude-code" as const },
      { ...session, context: { kind: "wsl" as const, distro: "Ubuntu" } },
    ]) {
      assert.equal(await manager.prepareCodexRuntimeDirectory(unchanged), undefined);
      assert.equal(unchanged.env.XDG_RUNTIME_DIR, "/run/user/1000");
    }
  } finally { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});
