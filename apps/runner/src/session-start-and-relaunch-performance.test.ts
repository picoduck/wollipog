import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sessionCodexMcpCacheForTests } from "./agent-control.js";
import { resolveNative } from "./discovery/resolve.js";
import { claudeHookSessionProtectionsPath, seedManagedWorktreeGuardMemory } from "./hook-settings.js";
import {
  ManagedWorktreeGuardSockets,
  verifyManagedWorktreeGuardSocketDirect,
} from "./managed-worktree-guard-socket.js";
import { createRunnerProviderAuthRecovery } from "./provider-auth-recovery.js";
import { ProviderProcessOwnership } from "./provider-process-ownership.js";
import { republishReconnectState } from "./reconnect-republish.js";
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

test("provider auth cache binds to configured credential values, fences invalidation, and keeps unsupported Codex launchers unknown", {
  skip: process.platform === "win32" ? "POSIX shell fixture" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-auth-cache-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const callsFile = join(root, "calls.log");
  const modeFile = join(root, "mode.txt");
  const gateFile = join(root, "gate.txt");
  const startedFile = join(root, "started.txt");
  writeFileSync(modeFile, "ok");

  const fakeCodex = join(root, "fake-codex.sh");
  // Capture mode BEFORE waiting on the gate so a held probe that started while authenticated
  // still produces a positive exit/stdout when released after invalidation.
  writeFileSync(fakeCodex, `#!/bin/sh
echo "call" >> "${callsFile}"
mode=$(cat "${modeFile}")
if [ -f "${gateFile}" ] && [ "$mode" = "ok" ]; then
  echo "started" > "${startedFile}"
  while [ -f "${gateFile}" ]; do sleep 0.02; done
fi
if [ "$mode" = "fail" ]; then
  echo "Not logged in" >&2
  exit 1
fi
echo "Logged in using API key"
exit 0
`);
  chmodSync(fakeCodex, 0o755);

  const auth = createRunnerProviderAuthRecovery({ dataDir });
  const codexMeta = (apiKey: string, args: string[] = []): SessionMeta => ({
    sessionId: "s_codex_auth",
    agentId: "codex",
    workspaceId: "ws_1",
    command: fakeCodex,
    args,
    driver: "codex-app-server",
    context: { kind: "native" },
    env: { HOME: homeDir, CODEX_HOME: homeDir, OPENAI_API_KEY: apiKey },
    config: {},
    repoPath: root,
    worktreePath: null,
    agentSessionId: null,
    status: "starting",
    title: "codex",
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    seq: 0,
    createdAt: 1,
    updatedAt: 1,
  });

  const { existsSync, readFileSync } = await import("node:fs");
  // Finding #1: rotating configured credential value under the same env var name must miss cache
  // and return the new credential's identityId, while repeating the same credential hits cache.
  writeFileSync(callsFile, "");
  const obsA = await auth.revalidate(codexMeta("synthetic-cred-A"));
  assert.equal(obsA.status, "authenticated");
  assert.ok(obsA.identityId);
  const obsACached = await auth.revalidate(codexMeta("synthetic-cred-A"));
  assert.deepEqual(obsACached, obsA);
  assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).length, 1,
    "unchanged credential within TTL must hit positive auth cache");
  const obsB = await auth.revalidate(codexMeta("synthetic-cred-B"));
  assert.equal(obsB.status, "authenticated");
  assert.ok(obsB.identityId);
  assert.notEqual(obsB.identityId, obsA.identityId, "rotated credential value must not reuse cached identity A");

  // Overlapping positive checks for two independent configured API keys in the same home must
  // each return their own authenticated identity even when the second finishes first.
  rmSync(startedFile, { force: true });
  writeFileSync(modeFile, "ok");
  writeFileSync(gateFile, "hold");
  const overlap1 = auth.revalidate(codexMeta("synthetic-cred-overlap-1"));
  for (let i = 0; i < 100 && !existsSync(startedFile); i++) await delay(10);
  rmSync(gateFile, { force: true });
  const overlap2 = await auth.revalidate(codexMeta("synthetic-cred-overlap-2"));
  const overlap1Result = await overlap1;
  assert.equal(overlap1Result.status, "authenticated");
  assert.equal(overlap2.status, "authenticated");
  assert.ok(overlap1Result.identityId && overlap2.identityId);
  assert.notEqual(overlap1Result.identityId, overlap2.identityId);

  // Finding #3: unsupported Codex launcher args must resolve to unknown without throwing or running status.
  writeFileSync(callsFile, "");
  const unsupported = await auth.revalidate(codexMeta("synthetic-cred-B", ["--profile", "custom"]));
  assert.deepEqual(unsupported, { status: "unknown" });
  assert.equal(readFileSync(callsFile, "utf8").trim(), "", "unsupported launcher args must not spawn status CLI");

  // Finding #2: an in-flight positive probe started before invalidateScope / a newer non-authenticated
  // probe must NOT populate the positive auth cache after invalidation.
  const scope = auth.describe(codexMeta("synthetic-cred-C"))!;
  rmSync(startedFile, { force: true });
  writeFileSync(callsFile, "");
  writeFileSync(modeFile, "ok");
  writeFileSync(gateFile, "hold");
  const heldPositive = auth.revalidate(codexMeta("synthetic-cred-C"));
  for (let i = 0; i < 100 && !existsSync(startedFile); i++) await delay(10);
  auth.invalidateScope?.(scope.id);
  writeFileSync(modeFile, "fail");
  const newerUnauth = await auth.revalidate(codexMeta("synthetic-cred-C"), undefined, { fresh: true });
  assert.equal(newerUnauth.status, "unknown");
  rmSync(gateFile, { force: true });
  await heldPositive;
  // Next lookup must NOT retrieve any cached positive observation from the stale held probe.
  const afterHeld = await auth.revalidate(codexMeta("synthetic-cred-C"));
  assert.equal(afterHeld.status, "unknown");
});

test("restarting a legacy session whose reused worktree switched branches refuses launch and surfaces recovery", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-reused-wt-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await execGit(["init", "-q", "-b", "main", repo]);
  await execGit(["-C", repo, "config", "user.email", "test@example.invalid"]);
  await execGit(["-C", repo, "config", "user.name", "Test"]);
  writeFileSync(join(repo, "file.txt"), "hello\n");
  await execGit(["-C", repo, "add", "file.txt"]);
  await execGit(["-C", repo, "commit", "-qm", "init"]);

  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  const sessionId = "s_legacy_drift";
  // Create the worktree at its automatic path, then manually switch its branch to simulate drift.
  const wt = await createWorktree(repo, sessionId, { dataDir });
  await execGit(["-C", wt.path, "checkout", "-q", "-b", "drifted-branch"]);

  let driverCreated = false;
  const statuses: Array<{ status: string; detail?: string }> = [];
  const mgr = new SessionManager(
    (msg) => {
      if (msg.type === "session_status" && msg.sessionId === sessionId) {
        statuses.push({ status: msg.status, detail: msg.detail });
      }
    },
    () => {},
    store,
    "runner-test",
    undefined,
    (() => {
      driverCreated = true;
      throw new Error("driver must not be constructed for a drifted reused worktree");
    }) as never,
    dataDir,
  );
  t.after(() => mgr.shutdownAll());

  await mgr.start({
    sessionId,
    agentId: "claude-code",
    workspaceId: "ws_1",
    workspacePath: repo,
    command: "/bin/true",
    args: [],
    driver: "claude-code",
    context: { kind: "native" },
    env: {},
    useWorktree: true,
    config: { permissionMode: "default" },
  });

  assert.equal(driverCreated, false, "driver must never be constructed when a reused worktree changed branches");
  assert.ok(
    statuses.some((s) => s.status === "input_required"),
    `expected input_required worktree recovery status, got ${JSON.stringify(statuses)}`,
  );
  assert.ok(store.readMeta(sessionId)?.worktreeRecovery, "session must record worktreeRecovery");
});

test("ProviderProcessOwnership.recover bounds concurrent retirement helpers", {
  skip: process.platform !== "linux" ? "Linux ownership recovery" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-own-bound-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ownershipDir = join(root, "ownership");
  const ownership = new ProviderProcessOwnership(ownershipDir, "runner-bound");
  const priorGen = randomUUID();
  const bootId = randomUUID();
  for (let i = 0; i < 10; i++) {
    writeFileSync(join(ownershipDir, `${randomUUID()}.json`), JSON.stringify({
      version: 1,
      runnerId: "runner-bound",
      sessionId: `s_${i}`,
      generation: priorGen,
      bootId,
      uid: process.getuid!(),
      runnerPid: 999990 + i,
      runnerStartTime: "12345",
      pid: 888880 + i,
      startTime: "12346",
    }), { mode: 0o600 });
  }
  let active = 0;
  let peak = 0;
  let calls = 0;
  (ownership as unknown as { retire: () => Promise<"retired"> }).retire = async () => {
    calls++;
    active++;
    peak = Math.max(peak, active);
    await delay(15);
    active--;
    return "retired";
  };
  const res = await ownership.recover();
  assert.equal(calls, 10);
  assert.equal(res.retired, 10);
  assert.ok(peak <= 4, `expected peak concurrent retirement helpers <= 4, got ${peak}`);
  assert.ok(peak >= 2, `expected concurrent retirement helpers >= 2, got ${peak}`);
});

test("sessionCodexMcpCache evicts expired entries and bounds total cache size", () => {
  sessionCodexMcpCacheForTests.clear();
  const t0 = 1_000_000;
  for (let i = 0; i < sessionCodexMcpCacheForTests.maxEntries + 25; i++) {
    sessionCodexMcpCacheForTests.set(`wt-${i}`, {
      mode: "direct",
      expiresAt: t0 + sessionCodexMcpCacheForTests.ttlMs,
    }, t0);
  }
  assert.ok(
    sessionCodexMcpCacheForTests.size() <= sessionCodexMcpCacheForTests.maxEntries,
    `cache size ${sessionCodexMcpCacheForTests.size()} must stay <= ${sessionCodexMcpCacheForTests.maxEntries}`,
  );
  // Advance past TTL and verify subsequent lookup evicts all expired entries.
  const hitAfterExpiry = sessionCodexMcpCacheForTests.get("wt-150", t0 + sessionCodexMcpCacheForTests.ttlMs + 1);
  assert.equal(hitAfterExpiry, undefined);
  assert.equal(sessionCodexMcpCacheForTests.size(), 0, "all expired entries must be evicted on lookup");
});

test("republishReconnectState and reportQueues reuse registration inventory without rescanning >512 sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-republish-preloaded-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(join(root, "sessions"));
  const total = 520;
  const expectedOrder: string[] = [];
  for (let i = 0; i < total; i++) {
    const id = `s_order_${i}`;
    expectedOrder.push(id);
    store.create({
      sessionId: id,
      agentId: "claude-code",
      workspaceId: "ws_1",
      repoPath: root,
      worktreePath: null,
      driver: "claude-code",
      command: "claude",
      args: [],
      env: {},
      context: { kind: "native" },
      agentSessionId: null,
      status: "completed",
      title: `S ${i}`,
      config: {},
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: 0,
      createdAt: 10_000 + i,
      updatedAt: 10_000 + i,
    });
  }
  const sentQueues: string[] = [];
  const mgr = new SessionManager(
    (msg) => {
      if (msg.type === "session_queue") sentQueues.push(msg.sessionId);
    },
    () => {},
    store,
    "runner-test",
    undefined,
    undefined,
    root,
  );
  t.after(() => mgr.shutdownAll());

  // Perform the single registration inventory scan (sorted by createdAt).
  const registeredSessions = store.listSessions();
  assert.deepEqual(registeredSessions.map((s) => s.sessionId), expectedOrder);

  // Instrument readMeta AFTER registration scan to prove neither republishReconnectState setup nor
  // reportQueues triggers another full-store scan; only the first paced batch reads live snapshots.
  let readMetaCalls = 0;
  const origReadMeta = store.readMeta.bind(store);
  store.readMeta = ((id: string) => {
    readMetaCalls++;
    return origReadMeta(id);
  }) as typeof store.readMeta;

  mgr.reportQueues(registeredSessions);
  assert.deepEqual(sentQueues, expectedOrder);
  assert.equal(readMetaCalls, 0, "reportQueues with preloaded inventory must not re-read meta.json");

  const publishedRuntimeIds: string[] = [];
  const win = republishReconnectState(
    mgr,
    (msg) => msg,
    (wire) => {
      const parsed = JSON.parse(wire) as { type: string; snapshot?: { id: string } };
      if (parsed.type === "session_runtime_updated" && parsed.snapshot) {
        publishedRuntimeIds.push(parsed.snapshot.id);
      }
    },
    () => { throw new Error("unexpected fail"); },
    () => {},
    undefined,
    registeredSessions.map((s) => s.sessionId),
  );
  t.after(() => win.close());
  // Construction itself must do zero readMeta calls (reusing preloadedSessionIds).
  assert.equal(readMetaCalls, 0, "republishReconnectState setup must not rescan meta.json");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(publishedRuntimeIds.length, 128, "first paced batch should publish 128 snapshots in createdAt order");
  assert.deepEqual(publishedRuntimeIds, expectedOrder.slice(0, 128));
  // Live snapshots are read only for the first batch (128 sessions), far fewer than a 520-session rescan.
  assert.ok(readMetaCalls > 0 && readMetaCalls < total, `expected batch-scoped readMeta calls (1..${total - 1}), got ${readMetaCalls}`);
});

test("stale launch denial across inconclusive inspection does not invalidate first Retry after terminal sign-in", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-terminal-retry-auth-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const pendingProbes: Array<(result: { stdout: string; stderr: string }) => void> = [];
  const controller = createRunnerProviderAuthRecovery(
    { dataDir },
    () => new Promise((resolve) => { pendingProbes.push(resolve); }),
    undefined,
    () => false,
  );
  const store = new SessionStore(join(dataDir, "sessions"));
  const driverFactory = () => {
    let alive = true;
    return {
      pid: 4243,
      initialize: async () => {},
      newSession: async () => {},
      resumeSession: async () => {},
      prompt: async () => ({ stopReason: "end_turn" as const }),
      cancel: () => {},
      dispose: () => { alive = false; },
      isAlive: () => alive,
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => "claude-thread-terminal",
    };
  };
  const mgr = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-test",
    undefined,
    driverFactory as never,
    dataDir,
    4,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    controller,
  );
  t.after(() => mgr.shutdownAll());

  const sharedEnv = { HOME: homeDir, CLAUDE_CONFIG_DIR: homeDir };
  const recoverSpec = {
    sessionId: "s_terminal_recover",
    workspaceId: "ws_1",
    workspacePath: root,
    agentId: "claude-code",
    command: "claude",
    args: [],
    env: sharedEnv,
    useWorktree: false,
    driver: "claude-code" as const,
    context: { kind: "native" as const },
  };
  // Establish baseline identity, then park s_terminal_recover on authentication required.
  const initialLaunch = mgr.start(recoverSpec);
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  assert.equal(await initialLaunch, true);
  mgr.stop("s_terminal_recover");
  mgr.prompt("s_terminal_recover", "park on sign-out");
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  for (let i = 0; i < 100 && !store.readMeta("s_terminal_recover")?.providerAuthBlock; i++) await delay(10);
  const parked = store.readMeta("s_terminal_recover")!;
  assert.ok(parked.providerAuthBlock);
  const retryRequestId = parked.pendingApproval!.requestId;

  // Start a second same-scope launch whose negative probe is delayed across an inconclusive inspection.
  const heldLaunch = mgr.start({
    sessionId: "s_launch_before_terminal_retry",
    workspaceId: "ws_1",
    workspacePath: root,
    agentId: "claude-code",
    command: "claude",
    args: [],
    env: sharedEnv,
    useWorktree: false,
    driver: "claude-code",
    context: { kind: "native" },
  });
  for (let i = 0; i < 100 && pendingProbes.length < 3; i++) await delay(10);
  assert.equal(pendingProbes.length, 3);

  const inspectBeforeRetry = controller.inspect!(parked);
  for (let i = 0; i < 100 && pendingProbes.length < 4; i++) await delay(10);
  pendingProbes[3]!({ stdout: "{}", stderr: "" });
  assert.equal((await inspectBeforeRetry).observation.status, "unknown");

  // User completes terminal sign-in (signInGeneration unchanged) and clicks Retry (auth:revalidate).
  mgr.resolvePermission("s_terminal_recover", retryRequestId, "auth:revalidate", undefined, { kind: "user", userId: "usr_1" });
  for (let i = 0; i < 100 && pendingProbes.length < 5; i++) await delay(10);
  assert.equal(pendingProbes.length, 5);

  // Release the held stale launch denial WHILE Retry's fresh probe is pending.
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  assert.equal(await heldLaunch, false);

  // Return loggedIn: true with expected identity to Retry; first Retry must clear the auth block.
  pendingProbes[4]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  let nextProbe = 5;
  for (let i = 0; i < 100; i++) {
    while (nextProbe < pendingProbes.length) {
      pendingProbes[nextProbe++]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
    }
    const afterRetry = store.readMeta("s_terminal_recover");
    if (afterRetry && !afterRetry.providerAuthBlock && afterRetry.status !== "input_required") break;
    await delay(10);
  }
  const afterRetry = store.readMeta("s_terminal_recover")!;
  assert.equal(afterRetry.providerAuthBlock, undefined, "first Retry after terminal sign-in must clear authentication block");
  assert.notEqual(afterRetry.status, "input_required");
});


test("identity mismatch on another same-scope session does not invalidate a valid Retry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-mismatch-retry-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const pendingProbes: Array<(result: { stdout: string; stderr: string }) => void> = [];
  const controller = createRunnerProviderAuthRecovery(
    { dataDir },
    () => new Promise((resolve) => { pendingProbes.push(resolve); }),
    undefined,
    () => false,
  );
  const store = new SessionStore(join(dataDir, "sessions"));
  const driverFactory = () => {
    let alive = true;
    return {
      pid: 4246,
      initialize: async () => {},
      newSession: async () => {},
      resumeSession: async () => {},
      prompt: async () => ({ stopReason: "end_turn" as const }),
      cancel: () => {},
      dispose: () => { alive = false; },
      isAlive: () => alive,
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => "claude-thread-mismatch",
    };
  };
  const mgr = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-test",
    undefined,
    driverFactory as never,
    dataDir,
    4,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    controller,
  );
  t.after(() => mgr.shutdownAll());

  const sharedEnv = { HOME: homeDir, CLAUDE_CONFIG_DIR: homeDir };
  const specA = {
    sessionId: "s_acct_a",
    workspaceId: "ws_1",
    workspacePath: root,
    agentId: "claude-code",
    command: "claude",
    args: [],
    env: sharedEnv,
    useWorktree: false,
    driver: "claude-code" as const,
    context: { kind: "native" as const },
  };
  const specB = { ...specA, sessionId: "s_acct_b" };

  // Record account A on Session A and account B on Session B.
  const startA = mgr.start(specA);
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  assert.equal(await startA, true);

  const startB = mgr.start(specB);
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-b@example.test" }), stderr: "" });
  assert.equal(await startB, true);

  // Stop both and park Session A on sign-out.
  mgr.stop("s_acct_a");
  mgr.stop("s_acct_b");
  mgr.prompt("s_acct_a", "park session A");
  for (let i = 0; i < 100 && pendingProbes.length < 3; i++) await delay(10);
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  for (let i = 0; i < 100 && !store.readMeta("s_acct_a")?.providerAuthBlock; i++) await delay(10);
  const parkedA = store.readMeta("s_acct_a")!;
  assert.ok(parkedA.providerAuthBlock);

  // User signs in as account A and clicks Retry on Session A.
  mgr.resolvePermission("s_acct_a", parkedA.pendingApproval!.requestId, "auth:revalidate", undefined, { kind: "user", userId: "usr_1" });
  for (let i = 0; i < 100 && pendingProbes.length < 4; i++) await delay(10);
  assert.equal(pendingProbes.length, 4, "Session A Retry probe must be pending");

  // While Session A's Retry is pending, Session B relaunches, observes account A, and parks for identity mismatch.
  mgr.prompt("s_acct_b", "relaunch session B");
  for (let i = 0; i < 100 && pendingProbes.length < 5; i++) await delay(10);
  pendingProbes[4]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  for (let i = 0; i < 100 && !store.readMeta("s_acct_b")?.providerAuthBlock?.identityMismatch; i++) await delay(10);
  assert.equal(store.readMeta("s_acct_b")?.providerAuthBlock?.identityMismatch, true);

  // Now resolve Session A's Retry with account A; Session A must clear its block while Session B stays blocked.
  pendingProbes[3]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  let nextProbe = 5;
  for (let i = 0; i < 100; i++) {
    while (nextProbe < pendingProbes.length) {
      pendingProbes[nextProbe++]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
    }
    const latestA = store.readMeta("s_acct_a");
    if (latestA && !latestA.providerAuthBlock && latestA.status !== "input_required") break;
    await delay(10);
  }
  assert.equal(store.readMeta("s_acct_a")?.providerAuthBlock, undefined, "Session A Retry must clear its block despite Session B's mismatch");
  assert.notEqual(store.readMeta("s_acct_a")?.status, "input_required");
  assert.equal(store.readMeta("s_acct_b")?.providerAuthBlock?.identityMismatch, true, "Session B must stay blocked for identity mismatch");
});

test("pinned relaunch bypasses positive auth cache and parks on identity mismatch across overlapping account switches", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pinned-relaunch-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const pendingProbes: Array<(result: { stdout: string; stderr: string }) => void> = [];
  const controller = createRunnerProviderAuthRecovery(
    { dataDir },
    () => new Promise((resolve) => { pendingProbes.push(resolve); }),
    undefined,
    () => false,
  );
  const store = new SessionStore(join(dataDir, "sessions"));
  const deliveredPrompts: string[] = [];
  const driverFactory = () => {
    let alive = true;
    return {
      pid: 4320,
      initialize: async () => {},
      newSession: async () => {},
      resumeSession: async () => {},
      prompt: async (text: string) => {
        deliveredPrompts.push(text);
        return { stopReason: "end_turn" as const };
      },
      cancel: () => {},
      dispose: () => { alive = false; },
      isAlive: () => alive,
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => "claude-thread-pinned",
    };
  };
  const mgr = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-test",
    undefined,
    driverFactory as never,
    dataDir,
    4,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    controller,
  );
  t.after(() => mgr.shutdownAll());

  const sharedEnv = { HOME: homeDir, CLAUDE_CONFIG_DIR: homeDir };
  const baseSpec = {
    workspaceId: "ws_1",
    workspacePath: root,
    agentId: "claude-code",
    command: "claude",
    args: [],
    env: sharedEnv,
    useWorktree: false,
    driver: "claude-code" as const,
    context: { kind: "native" as const },
  };

  // Record account A on the pinned session, then stop it.
  const firstStart = mgr.start({ ...baseSpec, sessionId: "s_pinned_a" });
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  assert.equal(await firstStart, true);
  assert.ok(store.readMeta("s_pinned_a")?.providerCredentialIdentityId);
  mgr.stop("s_pinned_a");

  // Relaunch s_pinned_a with a queued prompt; hold its probe (will report account B).
  mgr.prompt("s_pinned_a", "must not run under mismatched account");
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  assert.equal(pendingProbes.length, 2, "pinned relaunch must run a live probe");

  // Before s_pinned_a's probe resolves, a newer same-home launch confirms account C.
  const newerStart = mgr.start({ ...baseSpec, sessionId: "s_newer_c" });
  for (let i = 0; i < 100 && pendingProbes.length < 3; i++) await delay(10);
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-c@example.test" }), stderr: "" });
  assert.equal(await newerStart, true);

  // Now release s_pinned_a's probe reporting account B; it must NOT be converted to unknown and
  // bypass the identity check — it must park s_pinned_a on mismatch and never deliver the prompt.
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-b@example.test" }), stderr: "" });
  for (let i = 0; i < 100 && !store.readMeta("s_pinned_a")?.providerAuthBlock?.identityMismatch; i++) await delay(10);
  const pinnedAfter = store.readMeta("s_pinned_a")!;
  assert.equal(pinnedAfter.providerAuthBlock?.identityMismatch, true, "pinned relaunch must park on mismatch");
  assert.equal(pinnedAfter.status, "input_required");
  assert.deepEqual(deliveredPrompts, [], "queued prompt must never reach the driver under a mismatched account");
});

test("overlapping positive probes, eviction, and inspections never leave stale account evidence in positiveAuthCache", {
  skip: process.platform === "win32" ? "POSIX shell fixture" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-auth-cache-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  const stateDir = join(root, "external-state");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const stateFile = join(stateDir, "account");
  const gateFile = join(stateDir, "gate");
  const preGateFile = join(stateDir, "pre-gate");
  const startedFile = join(stateDir, "started");
  const fakeClaude = join(root, "claude");
  writeFileSync(
    fakeClaude,
    `#!/bin/sh
if [ -f "${preGateFile}" ] && [ ! -f "${startedFile}" ]; then
  touch "${startedFile}"
  while [ -f "${preGateFile}" ]; do sleep 0.02; done
fi
account=$(cat "${stateFile}")
if [ "$account" = "a" ] && [ -f "${gateFile}" ]; then
  touch "${startedFile}"
  while [ -f "${gateFile}" ]; do sleep 0.02; done
fi
printf '{"loggedIn":true,"email":"%s@example.test"}\\n' "$account"
`,
    { mode: 0o700 },
  );

  const auth = createRunnerProviderAuthRecovery({ dataDir });
  const meta = {
    command: fakeClaude,
    args: [],
    driver: "claude-code" as const,
    context: { kind: "native" as const },
    env: { HOME: homeDir, CLAUDE_CONFIG_DIR: homeDir },
  } as unknown as SessionMeta;

  // Case 1: older probe captures A and stalls; newer ordinary cache miss caches B; 64 distinct
  // cache writes evict B; releasing A must NOT repopulate A in the cache.
  writeFileSync(stateFile, "a");
  writeFileSync(gateFile, "");
  const older1 = auth.revalidate(meta);
  for (let i = 0; i < 200 && !existsSync(startedFile); i++) await delay(10);
  assert.ok(existsSync(startedFile), "older probe must start");

  writeFileSync(stateFile, "b");
  const newer1 = await auth.revalidate(meta);
  assert.equal(newer1.status, "authenticated");
  assert.ok(newer1.identityId);

  // Fill all 64 cache slots with distinct scopes so B is evicted before A finishes.
  for (let batch = 0; batch < 8; batch++) {
    await Promise.all(Array.from({ length: 8 }, (_, offset) => {
      const idx = batch * 8 + offset;
      const evictHome = join(root, `evict-${idx}`);
      return auth.revalidate({
        ...meta,
        env: { HOME: homeDir, CLAUDE_CONFIG_DIR: evictHome },
      } as unknown as SessionMeta);
    }));
  }

  rmSync(gateFile);
  const olderResult1 = await older1;
  assert.equal(olderResult1.status, "authenticated");
  assert.notEqual(olderResult1.identityId, newer1.identityId);

  const afterEvict = await auth.revalidate(meta);
  assert.equal(afterEvict.identityId, newer1.identityId, "eviction must not let older stalled probe restore A");

  // Case 2: fresh probe starts first and stalls BEFORE reading credentials; a later ordinary probe
  // reads and caches A; account switches to B; fresh probe reads B and finishes -> next ordinary
  // lookup must return B, not stale cached A.
  rmSync(startedFile, { force: true });
  auth.invalidateScope?.(auth.describe(meta)!.id);
  writeFileSync(stateFile, "a");
  writeFileSync(preGateFile, "");
  const earlyFresh = auth.revalidate(meta, undefined, { fresh: true });
  for (let i = 0; i < 200 && !existsSync(startedFile); i++) await delay(10);
  assert.ok(existsSync(startedFile), "fresh probe must stall before credential read");

  const midOrdinary = await auth.revalidate(meta);
  assert.equal(midOrdinary.status, "authenticated");
  assert.ok(midOrdinary.identityId);

  writeFileSync(stateFile, "b");
  rmSync(preGateFile);
  const freshResult = await earlyFresh;
  assert.equal(freshResult.status, "authenticated");
  assert.notEqual(freshResult.identityId, midOrdinary.identityId);

  const afterPreReadStall = await auth.revalidate(meta);
  assert.equal(afterPreReadStall.identityId, freshResult.identityId, "overlapping fresh probe must evict stale A");

  // Case 3: live inspection sees C while an older stalled probe for A is in flight.
  rmSync(startedFile, { force: true });
  auth.invalidateScope?.(auth.describe(meta)!.id);
  writeFileSync(stateFile, "a");
  writeFileSync(gateFile, "");
  const older3 = auth.revalidate(meta);
  for (let i = 0; i < 200 && !existsSync(startedFile); i++) await delay(10);
  assert.ok(existsSync(startedFile), "third older probe must start");

  writeFileSync(stateFile, "c");
  const inspected = await auth.inspect!(meta);
  assert.equal(inspected.observation.status, "authenticated");
  assert.ok(inspected.observation.identityId);

  rmSync(gateFile);
  const olderResult3 = await older3;
  assert.notEqual(olderResult3.identityId, inspected.observation.identityId);

  const afterInspect = await auth.revalidate(meta);
  assert.equal(afterInspect.identityId, inspected.observation.identityId, "older probe must not populate cache after inspection");
});

test("pinned relaunch bypasses a warm real-process positiveAuthCache entry and detects account switch", {
  skip: process.platform === "win32" ? "POSIX shell fixture" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-auth-cache-bypass-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  const stateDir = join(root, "external-state");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const stateFile = join(stateDir, "account");
  const countFile = join(stateDir, "count");
  const fakeClaude = join(root, "claude");
  writeFileSync(stateFile, "a");
  writeFileSync(countFile, "");
  writeFileSync(
    fakeClaude,
    `#!/bin/sh
printf '1\\n' >> "${countFile}"
account=$(cat "${stateFile}")
printf '{"loggedIn":true,"email":"%s@example.test"}\\n' "$account"
`,
    { mode: 0o700 },
  );

  // Real-process controller (no injected run/spawn) so positiveAuthCache is genuinely active.
  const controller = createRunnerProviderAuthRecovery({ dataDir }, undefined, undefined, () => false);
  const store = new SessionStore(join(dataDir, "sessions"));
  const deliveredPrompts: string[] = [];
  const driverFactory = () => {
    let alive = true;
    return {
      pid: 4321,
      initialize: async () => {},
      newSession: async () => {},
      resumeSession: async () => {},
      prompt: async (text: string) => {
        deliveredPrompts.push(text);
        return { stopReason: "end_turn" as const };
      },
      cancel: () => {},
      dispose: () => { alive = false; },
      isAlive: () => alive,
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => "claude-thread-real-cache",
    };
  };
  const mgr = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-test",
    undefined,
    driverFactory as never,
    dataDir,
    4,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    controller,
  );
  t.after(() => mgr.shutdownAll());

  const baseSpec = {
    workspaceId: "ws_1",
    workspacePath: root,
    agentId: "claude-code",
    command: fakeClaude,
    args: [],
    env: { HOME: homeDir, CLAUDE_CONFIG_DIR: homeDir },
    useWorktree: false,
    driver: "claude-code" as const,
    context: { kind: "native" as const },
  };
  const probeCount = () => readFileSync(countFile, "utf8").split("\n").filter(Boolean).length;

  // 1. First unpinned launch probes once and seeds positiveAuthCache with account A.
  assert.equal(await mgr.start({ ...baseSpec, sessionId: "s_pinned_real" }), true);
  assert.equal(probeCount(), 1, "first launch should probe once");
  assert.ok(store.readMeta("s_pinned_real")?.providerCredentialIdentityId);

  // 2. Second unpinned brand-new launch hits the warm cache without spawning another probe.
  assert.equal(await mgr.start({ ...baseSpec, sessionId: "s_unpinned_warm" }), true);
  assert.equal(probeCount(), 1, "unpinned new launch should reuse warm positiveAuthCache");

  // 3. Switch external account state to B without modifying fingerprinted files, then relaunch
  //    the stopped pinned session: it must bypass positiveAuthCache, run a live probe, and park.
  mgr.stop("s_pinned_real");
  writeFileSync(stateFile, "b");
  mgr.prompt("s_pinned_real", "must not run under switched account");
  for (let i = 0; i < 150 && !store.readMeta("s_pinned_real")?.providerAuthBlock?.identityMismatch; i++) {
    await delay(20);
  }
  assert.equal(probeCount(), 2, "pinned relaunch must bypass warm positiveAuthCache and spawn a live probe");
  assert.equal(store.readMeta("s_pinned_real")?.providerAuthBlock?.identityMismatch, true);
  assert.equal(store.readMeta("s_pinned_real")?.status, "input_required");
  assert.deepEqual(deliveredPrompts, [], "queued prompt must not reach the driver after account switch");
});

test("worktreeHolder prefers another session over self in a single store scan (#5371)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-holder-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(join(root, "sessions"));
  // Create self first so it precedes other in createdAt order.
  store.create(makeMeta("s_self", { createdAt: 1_000, worktreePath: "/tmp/shared-wt" }));
  store.create(makeMeta("s_other", { createdAt: 2_000, worktreePath: "/tmp/shared-wt" }));
  const manager = new SessionManager(() => {}, () => {}, store, "r_holder", undefined, undefined, root);
  t.after(() => manager.shutdownAll());

  const internal = manager as unknown as {
    worktreeHolder(
      sessionId: string,
      context: SessionMeta["context"],
      path: string,
      options?: { othersOnly?: boolean },
    ): { sessionId: string; self?: boolean } | undefined;
  };
  const listSpy = t.mock.method(store, "listSessions");
  const holder = internal.worktreeHolder("s_self", { kind: "native" }, "/tmp/shared-wt");
  assert.equal(holder?.sessionId, "s_other", "another session must take precedence over self");
  assert.equal(holder?.self, undefined);
  assert.equal(listSpy.mock.callCount(), 1, "worktreeHolder must scan the store once");

  store.remove("s_other");
  const selfOnly = internal.worktreeHolder("s_self", { kind: "native" }, "/tmp/shared-wt");
  assert.equal(selfOnly?.sessionId, "s_self");
  assert.equal(selfOnly?.self, true);
  assert.equal(listSpy.mock.callCount(), 2);
});

test("completeProviderAuthentication targetOnly reads only the target session without scanning the store (#5371)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-auth-target-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(join(root, "sessions"));
  store.create(makeMeta("s_target", { status: "idle" }));
  store.create(makeMeta("s_other", { status: "idle" }));
  const manager = new SessionManager(() => {}, () => {}, store, "r_auth", undefined, undefined, root);
  t.after(() => manager.shutdownAll());

  const listSpy = t.mock.method(store, "listSessions");
  const readSpy = t.mock.method(store, "readMeta");
  const internal = manager as unknown as {
    completeProviderAuthentication(
      targetSessionId: string,
      targetBlock: NonNullable<SessionMeta["providerAuthBlock"]>,
      observation: { state: "authenticated"; identityId?: string; identityEvidence?: string },
      targetOnly: boolean,
      targetResolutionOptionId: string,
    ): Promise<void>;
  };
  await internal.completeProviderAuthentication(
    "s_target",
    {
      version: 1,
      credentialScopeId: "scope-1",
      recoveryId: "rec-1",
      detectedAt: 1_000,
      phase: "launch",
      delivery: "not_delivered",
      canStartLogin: true,
      configuredCredential: true,
    },
    { state: "authenticated" },
    true,
    "auth:continue",
  );
  assert.equal(listSpy.mock.callCount(), 0, "targetOnly recovery must not call listSessions()");
  assert.ok(readSpy.mock.callCount() >= 1, "targetOnly recovery should read the target session directly");
});
