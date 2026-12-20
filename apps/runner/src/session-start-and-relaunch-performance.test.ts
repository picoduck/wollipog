import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveNative } from "./discovery/resolve.js";
import { claudeHookSessionProtectionsPath, seedManagedWorktreeGuardMemory } from "./hook-settings.js";
import {
  ManagedWorktreeGuardSockets,
  verifyManagedWorktreeGuardSocketDirect,
} from "./managed-worktree-guard-socket.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import {
  attachRequestedWorktree,
  captureCleanCheckoutRollbackSnapshot,
  captureRollbackSnapshot,
  createWorktree,
} from "./worktree.js";

const realExecFile = childProcess.execFile;

function execGit(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    realExecFile("git", args, { cwd, encoding: "utf8", timeout: 30_000 }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

function spyExecFile(t: TestContext): Array<{ file: string; args: string[] }> {
  const calls: Array<{ file: string; args: string[] }> = [];
  const wrapped = ((
    file: string,
    args?: readonly string[] | ExecFileOptions | ((...cbArgs: unknown[]) => void),
    options?: ExecFileOptions | ((...cbArgs: unknown[]) => void),
    callback?: (...cbArgs: unknown[]) => void,
  ) => {
    calls.push({ file, args: Array.isArray(args) ? [...args] : [] });
    if (Array.isArray(args)) {
      if (typeof options === "function") return realExecFile(file, args, options as never);
      return realExecFile(file, args, options as ExecFileOptions, callback as never);
    }
    if (typeof args === "function") return realExecFile(file, args as never);
    return realExecFile(file, args as ExecFileOptions, options as never);
  }) as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", wrapped);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return calls;
}

function makeMeta(sessionId: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId,
    agentId: "claude-code",
    workspaceId: "ws",
    repoPath: "/tmp/repo",
    worktreePath: null,
    driver: "claude-code",
    command: "claude",
    args: [],
    env: {},
    context: { kind: "native" },
    agentSessionId: null,
    status: "stopped",
    title: sessionId,
    config: {},
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    seq: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test("resolveNative fast-paths PATH hits without spawning a login shell", {
  skip: process.platform === "win32" ? "POSIX login shell check" : false,
}, async (t) => {
  const calls = spyExecFile(t);
  const found = await resolveNative("sh");
  assert.ok(found, "sh should resolve from PATH");
  const shellSpawns = calls.filter((call) => call.file === "/bin/sh");
  assert.equal(shellSpawns.length, 0, "resolveNative must not spawn /bin/sh -lc when PATH already matches");
});

test("SessionStore.registrationSnapshots reads each session once and listSessionIds skips meta.json reads", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-perf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  for (let i = 0; i < 15; i++) {
    store.create(makeMeta(`s_${i}`, { createdAt: 1000 + i }));
  }

  const readSpy = t.mock.method(store, "readMeta");
  const ids = store.listSessionIds();
  assert.equal(ids.length, 15);
  assert.equal(readSpy.mock.callCount(), 0, "listSessionIds must not read meta.json");

  const snaps = store.registrationSnapshots();
  assert.equal(snaps.length, 15);
  assert.equal(readSpy.mock.callCount(), 15, "registrationSnapshots must read each session once, not twice");
});

test("reconcileStore scans store once and managedWorktreeGuardProtections reuses its incremental index", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-sm-perf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(join(root, "sessions"));
  for (let i = 0; i < 12; i++) {
    store.create(makeMeta(`s_${i}`, {
      createdAt: 1000 + i,
      ...(i === 0 ? { orchestrator: { strictProjectIsolation: false } } : {}),
      ...(i === 1 ? {
        worktreePath: "/tmp/repo-wt/s_1",
        worktrees: [{ id: "wt1", path: "/tmp/repo-wt/s_1", branch: "agent/s_1", source: "created" }],
      } : {}),
    }));
  }
  const manager = new SessionManager(() => {}, () => {}, store, "r_perf", undefined, undefined, root);
  t.after(() => manager.shutdownAll());

  const listSpy = t.mock.method(store, "listSessions");
  manager.reconcileStore();
  assert.equal(listSpy.mock.callCount(), 1, "reconcileStore must share a single store.listSessions() pass");

  const orch = store.readMeta("s_0")!;
  const before = listSpy.mock.callCount();
  const protections = manager.managedWorktreeGuardProtections(orch);
  assert.deepEqual(protections.map((p) => p.worktreePath), ["/tmp/repo-wt/s_1"]);
  assert.equal(listSpy.mock.callCount(), before, "managedWorktreeGuardProtections must use the incremental index without rescanning");

  // Patching another session updates the index immediately.
  store.patchMeta("s_2", {
    worktrees: [{ id: "wt2", path: "/tmp/repo-wt/s_2", branch: "agent/s_2", source: "created" }],
  });
  const updated = manager.managedWorktreeGuardProtections(orch);
  assert.deepEqual(updated.map((p) => p.worktreePath).sort(), ["/tmp/repo-wt/s_1", "/tmp/repo-wt/s_2"]);
  assert.equal(listSpy.mock.callCount(), before, "patched sessions update the index without full scans");
});

test("attachRequestedWorktree lists worktrees once and clean-checkout rollback snapshot matches full snapshot", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wt-perf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await execGit(["init", "-q", "-b", "main", repo]);
  await execGit(["-C", repo, "config", "user.email", "test@example.invalid"]);
  await execGit(["-C", repo, "config", "user.name", "Test"]);
  writeFileSync(join(repo, "file.txt"), "hello\n");
  await execGit(["-C", repo, "add", "file.txt"]);
  await execGit(["-C", repo, "commit", "-qm", "init"]);

  const dataDir = join(root, "data");
  const wt = await createWorktree(repo, "s_wt", { dataDir });
  const fastSnap = await captureCleanCheckoutRollbackSnapshot(wt.path, { dataDir });
  const fullSnap = await captureRollbackSnapshot(wt.path, { dataDir });
  assert.ok(fastSnap, "fast clean-checkout snapshot should succeed");
  assert.equal(fastSnap, fullSnap, "clean-checkout snapshot must match full captureRollbackSnapshot byte-for-byte");

  const calls = spyExecFile(t);
  const attached = await attachRequestedWorktree(repo, "s_wt", wt.path, {
    dataDir,
    allowedProjectPaths: [wt.path],
  });
  assert.equal(attached.branch, "agent/s_wt");
  const worktreeListCalls = calls.filter((c) => c.file === "git" && c.args[0] === "worktree" && c.args[1] === "list");
  assert.equal(worktreeListCalls.length, 1, "attachRequestedWorktree must not call git worktree list twice");
});

test("verifyManagedWorktreeGuardSocketDirect proves a live socket over IPC and rejects missing sockets", {
  skip: process.platform === "win32" ? "POSIX Unix domain socket" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-gsock-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configDir = join(root, "hooks");
  mkdirSync(configDir, { recursive: true });
  const sockets = new ManagedWorktreeGuardSockets(configDir);
  t.after(async () => { await sockets.closeAll(); });

  const sessionId = "s_direct_probe";
  const protectionsFile = claudeHookSessionProtectionsPath(configDir, sessionId);
  const kind = process.platform === "linux" ? "abstract" : "path";
  const address = await sockets.ensure(sessionId, kind);
  if (kind === "abstract") {
    seedManagedWorktreeGuardMemory(sessionId, []);
  } else {
    writeFileSync(protectionsFile, JSON.stringify({ version: 1, protections: [] }));
  }

  const ok = await verifyManagedWorktreeGuardSocketDirect(address, protectionsFile, root);
  assert.deepEqual(ok, { ok: true });

  const missing = await verifyManagedWorktreeGuardSocketDirect(join(root, "missing.sock"), protectionsFile, root, 1_000);
  assert.equal(missing.ok, false);
});
