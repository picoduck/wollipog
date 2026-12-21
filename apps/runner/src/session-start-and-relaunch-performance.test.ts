import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import type { ProviderLoginSupervisor } from "./provider-login.js";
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

  // Finding #1: rotating configured credential value under the same env var name must miss cache
  // and return the new credential's identityId.
  const obsA = await auth.revalidate(codexMeta("synthetic-cred-A"));
  assert.equal(obsA.status, "authenticated");
  assert.ok(obsA.identityId);
  const obsB = await auth.revalidate(codexMeta("synthetic-cred-B"));
  assert.equal(obsB.status, "authenticated");
  assert.ok(obsB.identityId);
  assert.notEqual(obsB.identityId, obsA.identityId, "rotated credential value must not reuse cached identity A");

  // Finding #3: unsupported Codex launcher args must resolve to unknown without throwing or running status.
  const callsBeforeUnsupported = writeFileSync(callsFile, "") ?? 0;
  void callsBeforeUnsupported;
  const unsupported = await auth.revalidate(codexMeta("synthetic-cred-B", ["--profile", "custom"]));
  assert.deepEqual(unsupported, { status: "unknown" });

  // Finding #2 + Round 2 Finding #2: an in-flight positive probe started before invalidateScope /
  // a newer non-authenticated probe must NOT return stale authenticated evidence to either the
  // original caller or coalesced waiters, nor publish it into the cache.
  const scope = auth.describe(codexMeta("synthetic-cred-C"))!;
  writeFileSync(callsFile, "");
  writeFileSync(modeFile, "ok");
  writeFileSync(gateFile, "hold");
  const heldFirst = auth.revalidate(codexMeta("synthetic-cred-C"));
  // Wait until the held probe has captured "ok" and entered the gate.
  for (let i = 0; i < 100; i++) {
    try {
      const { existsSync } = await import("node:fs");
      if (existsSync(startedFile)) break;
    } catch {}
    await delay(10);
  }
  // Join the in-flight positive probe from a second concurrent launch.
  const heldSecond = auth.revalidate(codexMeta("synthetic-cred-C"));
  // Invalidate the scope and complete a fresh negative probe BEFORE releasing the old command.
  auth.invalidateScope?.(scope.id);
  writeFileSync(modeFile, "fail");
  const newerUnauth = await auth.revalidate(codexMeta("synthetic-cred-C"), undefined, { fresh: true });
  assert.equal(newerUnauth.status, "unknown");
  // Now release the old probe which still exits 0 with "Logged in using API key".
  rmSync(gateFile, { force: true });
  const [firstResult, secondResult] = await Promise.all([heldFirst, heldSecond]);
  assert.equal(firstResult.status, "unknown", "original waiting caller must not receive stale authenticated evidence");
  assert.equal(secondResult.status, "unknown", "coalesced waiting caller must not receive stale authenticated evidence");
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

test("stale Claude launch-preflight negative reply neither parks launching session nor invalidates post-sign-in recheck", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stale-neg-preflight-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const pendingProbes: Array<(result: { stdout: string; stderr: string }) => void> = [];
  let finishLogin!: (status: "completed" | "cancelled" | "failed") => void;
  let markLoginStarted!: () => void;
  const loginStarted = new Promise<void>((resolve) => { markLoginStarted = resolve; });
  const supervisor = {
    startResolved(resolved: { accountId: string; label: string; provider: string }) {
      const completion = new Promise<"completed" | "cancelled" | "failed">((resolve) => { finishLogin = resolve; });
      markLoginStarted();
      return {
        view: {
          operationId: "login_op_1",
          accountId: resolved.accountId,
          label: resolved.label,
          provider: resolved.provider,
          status: "starting" as const,
          expectsCode: false,
          startedAt: Date.now(),
        },
        completion,
      };
    },
    cancelAccount() {
      finishLogin?.("cancelled");
      return true;
    },
  } as unknown as ProviderLoginSupervisor;

  const controller = createRunnerProviderAuthRecovery(
    { dataDir },
    () => new Promise((resolve) => { pendingProbes.push(resolve); }),
    supervisor,
    () => true,
  );

  const store = new SessionStore(join(dataDir, "sessions"));
  let driverLaunches = 0;
  const driverFactory = () => {
    let alive = true;
    driverLaunches++;
    return {
      pid: 4242,
      initialize: async () => {},
      newSession: async () => {},
      resumeSession: async () => {},
      prompt: async () => ({ stopReason: "end_turn" as const }),
      cancel: () => {},
      dispose: () => { alive = false; },
      isAlive: () => alive,
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => "claude-thread-1",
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

  // Establish Session 1's baseline account identity via an initial authenticated launch, then
  // stop and restart it while logged out so it parks on authentication recovery with that identity.
  const recoverSpec = {
    sessionId: "s_recover",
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
  const firstLaunch = mgr.start(recoverSpec);
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  assert.equal(await firstLaunch, true);
  assert.ok(store.readMeta("s_recover")?.providerCredentialIdentityId, "initial launch must record account identity");
  mgr.stop("s_recover");
  mgr.prompt("s_recover", "resume after sign-out");
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  assert.equal(pendingProbes.length, 2);
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  for (let i = 0; i < 100 && !store.readMeta("s_recover")?.providerAuthBlock; i++) await delay(10);
  const parked = store.readMeta("s_recover")!;
  assert.ok(parked.providerAuthBlock, "s_recover must be parked on authentication recovery");
  const requestId = parked.pendingApproval!.requestId;

  // Session 2 starts a Claude launch preflight on the same scope; hold its negative probe open.
  const launchPromise = mgr.start({
    sessionId: "s_launch",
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
  assert.equal(pendingProbes.length, 3, "launching session must have its preflight status probe in flight");

  // Session 1 completes managed sign-in and begins its fresh post-sign-in recheck.
  mgr.resolvePermission("s_recover", requestId, "auth:login", undefined, { kind: "user", userId: "usr_1" });
  await loginStarted;
  finishLogin("completed");
  for (let i = 0; i < 100 && pendingProbes.length < 4; i++) await delay(10);
  assert.equal(pendingProbes.length, 4, "recovery session must have its post-sign-in recheck in flight");

  // Release Session 2's stale negative probe BEFORE releasing Session 1's fresh positive recheck.
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  const launchedOk = await launchPromise;
  assert.equal(launchedOk, true, "stale negative preflight must not park the launching session");
  assert.equal(store.readMeta("s_launch")?.providerAuthBlock, undefined);

  // Release Session 1's fresh positive recheck (and any follow-up relaunch preflight); it must
  // accept the authenticated result instead of failing because of Session 2's stale probe.
  pendingProbes[3]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  let nextProbe = 4;
  for (let i = 0; i < 100; i++) {
    while (nextProbe < pendingProbes.length) {
      pendingProbes[nextProbe++]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
    }
    const recovered = store.readMeta("s_recover");
    if (recovered && !recovered.providerAuthBlock && recovered.status !== "input_required") break;
    await delay(10);
  }
  const recovered = store.readMeta("s_recover")!;
  assert.equal(recovered.providerAuthBlock, undefined, "post-sign-in recheck must accept the authenticated result");
  assert.notEqual(recovered.status, "input_required");
  const resolvedAuth = store.readEvents("s_recover")
    .map((event) => event.payload)
    .filter((payload) => payload.kind === "permission_resolved")
    .at(-1);
  assert.equal(resolvedAuth?.kind, "permission_resolved");
  assert.equal(resolvedAuth.optionId, "auth:login");
  assert.ok(driverLaunches >= 2, `expected s_recover and s_launch to launch drivers (>=2), got ${driverLaunches}`);

  // Contrast case (no sign-in): an inconclusive concurrent inspection returning "{}" must NOT
  // suppress a confirmed sign-out on a launching session.
  const launchWithInspection = mgr.start({
    sessionId: "s_launch_signout",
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
  for (let i = 0; i < 100 && pendingProbes.length <= nextProbe; i++) await delay(10);
  const launchProbeIndex = nextProbe++;
  const concurrentInspect = controller.inspect!(store.readMeta("s_recover")!);
  for (let i = 0; i < 100 && pendingProbes.length <= nextProbe; i++) await delay(10);
  const inspectProbeIndex = nextProbe++;

  // Inconclusive inspection completes first; confirmed sign-out completes second.
  pendingProbes[inspectProbeIndex]!({ stdout: "{}", stderr: "" });
  assert.equal((await concurrentInspect).observation.status, "unknown");
  pendingProbes[launchProbeIndex]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  assert.equal(await launchWithInspection, false, "confirmed sign-out must still park the launch after an inconclusive inspection");
  assert.ok(store.readMeta("s_launch_signout")?.providerAuthBlock, "s_launch_signout must record an authentication block");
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

test("older positive automatic recheck cannot clear active session recovery block after confirmed sign-out", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-silent-recheck-signout-"));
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
  let activeCallbacks: { onAuthenticationFailure?: () => void } | undefined;
  const driverFactory = (_driver: unknown, _options: unknown, callbacks: { onAuthenticationFailure?: () => void }) => {
    let alive = true;
    activeCallbacks = callbacks;
    return {
      pid: 4244,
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
      agentSessionId: () => "claude-thread-silent",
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
  const activeStart = mgr.start({
    sessionId: "s_active_silent",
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
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  assert.equal(await activeStart, true);

  // Trigger an auth failure on the active session so silent automatic revalidation starts and
  // holds probe #1 open; queue follow-up work while blocked.
  activeCallbacks?.onAuthenticationFailure?.();
  mgr.prompt("s_active_silent", "queued while signed out");
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  assert.equal(pendingProbes.length, 2, "silent automatic recheck must be in flight");

  // User signs out and a second same-scope launch confirms loggedIn: false BEFORE probe #1 arrives.
  const signOutLaunch = mgr.start({
    sessionId: "s_signout_confirm",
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
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  assert.equal(await signOutLaunch, false);

  // Now release the older matching positive probe from silent automatic recovery.
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  await delay(100);

  const stillBlocked = store.readMeta("s_active_silent")!;
  assert.ok(stillBlocked.providerAuthBlock, "active session must stay blocked after newer confirmed sign-out");
  assert.equal(stillBlocked.status, "input_required");
  assert.deepEqual(deliveredPrompts, [], "queued work must stay parked while the scope is signed out");
});

test("positive automatic recheck resolved while canceled turn settles cannot clear recovery after sign-out", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-settle-signout-"));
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
  let activeCallbacks: { onAuthenticationFailure?: () => void } | undefined;
  let releaseRunningTurn!: () => void;
  let markRunningTurnStarted!: () => void;
  const runningTurnStarted = new Promise<void>((resolve) => { markRunningTurnStarted = resolve; });
  const runningTurnGate = new Promise<void>((resolve) => { releaseRunningTurn = resolve; });
  const driverFactory = (_driver: unknown, _options: unknown, callbacks: { onAuthenticationFailure?: () => void }) => {
    let alive = true;
    activeCallbacks = callbacks;
    return {
      pid: 4245,
      initialize: async () => {},
      newSession: async () => {},
      resumeSession: async () => {},
      prompt: async (text: string) => {
        deliveredPrompts.push(text);
        if (text === "in-flight turn") {
          markRunningTurnStarted();
          await runningTurnGate;
        }
        return { stopReason: "end_turn" as const };
      },
      cancel: () => {},
      dispose: () => { alive = false; },
      isAlive: () => alive,
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => "claude-thread-settle",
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
  t.after(() => {
    releaseRunningTurn?.();
    mgr.shutdownAll();
  });

  const sharedEnv = { HOME: homeDir, CLAUDE_CONFIG_DIR: homeDir };
  const activeStart = mgr.start({
    sessionId: "s_active_settle",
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
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  assert.equal(await activeStart, true);

  // Start a running turn, hold it pending, trigger auth failure, and queue a follow-up prompt.
  mgr.prompt("s_active_settle", "in-flight turn");
  await runningTurnStarted;
  activeCallbacks?.onAuthenticationFailure?.();
  mgr.prompt("s_active_settle", "queued while turn settles");
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  assert.equal(pendingProbes.length, 2, "silent automatic recheck must be in flight");

  // Resolve the silent probe as authenticated WHILE the canceled turn is still pending.
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: true, email: "person@example.test" }), stderr: "" });
  await delay(30);

  // Before the turn settles, a second same-scope launch confirms sign-out.
  const signOutLaunch = mgr.start({
    sessionId: "s_signout_during_settle",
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
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  assert.equal(await signOutLaunch, false);

  // Now let the canceled turn settle.
  releaseRunningTurn();
  await delay(100);

  const stillBlocked = store.readMeta("s_active_settle")!;
  assert.ok(stillBlocked.providerAuthBlock, "recovery block must remain when sign-out arrived during turn settlement");
  assert.equal(stillBlocked.status, "input_required");
  assert.deepEqual(deliveredPrompts, ["in-flight turn"], "queued prompt must never reach the driver after sign-out");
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

test("skipping an unsettled older sibling during Retry does not bypass a sign-out check for the target", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-sibling-skip-signout-"));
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
  const targetPrompts: string[] = [];
  const callbacksByTurn = new Map<string, { onAuthenticationFailure?: () => void }>();
  let releaseOlderTurn!: () => void;
  let markOlderTurnStarted!: () => void;
  const olderTurnStarted = new Promise<void>((resolve) => { markOlderTurnStarted = resolve; });
  const olderTurnGate = new Promise<void>((resolve) => { releaseOlderTurn = resolve; });
  let driverSeq = 0;
  const driverFactory = (_driver: unknown, _options: unknown, callbacks: { onAuthenticationFailure?: () => void }) => {
    const id = ++driverSeq;
    const role = id === 1 ? "older" : "target";
    callbacksByTurn.set(role, callbacks);
    let alive = true;
    return {
      pid: 4300 + id,
      initialize: async () => {},
      newSession: async () => {},
      resumeSession: async () => {},
      prompt: async (text: string) => {
        if (role === "older" && text === "stuck older turn") {
          markOlderTurnStarted();
          await olderTurnGate;
        } else if (role === "target") {
          targetPrompts.push(text);
        }
        return { stopReason: "end_turn" as const };
      },
      cancel: () => {},
      dispose: () => { alive = false; },
      isAlive: () => alive,
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => `claude-thread-${role}`,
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
  t.after(() => {
    releaseOlderTurn?.();
    mgr.shutdownAll();
  });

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

  // Older sibling is created FIRST so SessionStore.listSessions visits it before the newer target.
  const startOlder = mgr.start({ ...baseSpec, sessionId: "s_older_sibling" });
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  assert.equal(await startOlder, true);
  await delay(5);

  const startTarget = mgr.start({ ...baseSpec, sessionId: "s_newer_target" });
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  assert.equal(await startTarget, true);

  // Park the newer target FIRST so it legitimately owns the surfaced input_required recovery card,
  // and queue follow-up work on it.
  callbacksByTurn.get("target")?.onAuthenticationFailure?.();
  mgr.prompt("s_newer_target", "queued target prompt after sign-out");
  for (let i = 0; i < 100 && pendingProbes.length < 3; i++) await delay(10);
  // Fail the silent recheck so the authentication card surfaces on s_newer_target.
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  for (let i = 0; i < 100 && !store.readMeta("s_newer_target")?.pendingApproval; i++) await delay(10);
  const targetMeta = store.readMeta("s_newer_target")!;
  assert.ok(targetMeta.providerAuthBlock, "s_newer_target must be parked");
  assert.equal(targetMeta.status, "input_required");
  const targetRequestId = targetMeta.pendingApproval!.requestId;

  // Now park the older sibling (which sorts earlier in listSessions) with a stuck unsettled turn.
  mgr.prompt("s_older_sibling", "stuck older turn");
  await olderTurnStarted;
  callbacksByTurn.get("older")?.onAuthenticationFailure?.();
  for (let i = 0; i < 100 && !store.readMeta("s_older_sibling")?.providerAuthBlock; i++) await delay(10);
  await delay(30);
  let nextProbe = 3;
  while (nextProbe < pendingProbes.length) {
    pendingProbes[nextProbe++]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  }
  await delay(30);

  // Trigger Retry on the newer target; resolve its probe positively so completeProviderAuthentication
  // visits s_older_sibling first and waits on its stuck turn settlement.
  mgr.resolvePermission("s_newer_target", targetRequestId, "auth:revalidate", undefined, { kind: "user", userId: "usr_1" });
  for (let i = 0; i < 100 && pendingProbes.length <= nextProbe; i++) await delay(10);
  pendingProbes[nextProbe++]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });

  // While completeProviderAuthentication is waiting on s_older_sibling's stuck turn, a third
  // same-scope launch confirms sign-out.
  await delay(50);
  const signOutLaunch = mgr.start({ ...baseSpec, sessionId: "s_third_signout" });
  for (let i = 0; i < 100 && pendingProbes.length <= nextProbe; i++) await delay(10);
  pendingProbes[nextProbe++]!({ stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  assert.equal(await signOutLaunch, false);

  // Wait past s_older_sibling's 2.5s settlement timeout so the loop skips s_older_sibling and
  // reaches s_newer_target; s_newer_target must NOT clear its block or drain its queued prompt.
  await delay(2_800);
  const targetAfter = store.readMeta("s_newer_target")!;
  assert.ok(targetAfter.providerAuthBlock, "target session must keep its recovery block after sign-out during skipped sibling wait");
  assert.equal(targetAfter.status, "input_required");
  assert.deepEqual(targetPrompts, [], "target queued prompt must never reach the driver after sign-out");
});

test("newer contradicting account mismatch fences older positive recovery proof", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-contradicting-mismatch-"));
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
  let activeCallbacks: { onAuthenticationFailure?: () => void } | undefined;
  const driverFactory = (_driver: unknown, _options: unknown, callbacks: { onAuthenticationFailure?: () => void }) => {
    let alive = true;
    if (!activeCallbacks) activeCallbacks = callbacks;
    return {
      pid: 4310,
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
      agentSessionId: () => "claude-thread-contradict",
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

  // Both sessions record account A as their expected baseline identity.
  const startActive = mgr.start({ ...baseSpec, sessionId: "s_active_expects_a" });
  for (let i = 0; i < 100 && pendingProbes.length < 1; i++) await delay(10);
  pendingProbes[0]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  assert.equal(await startActive, true);

  const startOther = mgr.start({ ...baseSpec, sessionId: "s_other_expects_a" });
  for (let i = 0; i < 100 && pendingProbes.length < 2; i++) await delay(10);
  pendingProbes[1]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  assert.equal(await startOther, true);
  mgr.stop("s_other_expects_a");

  // Active session hits auth failure and starts silent recheck (probe #2 held open with stale A).
  activeCallbacks?.onAuthenticationFailure?.();
  mgr.prompt("s_active_expects_a", "queued while account switched to B");
  for (let i = 0; i < 100 && pendingProbes.length < 3; i++) await delay(10);
  assert.equal(pendingProbes.length, 3);

  // Credential home switches to account B; s_other_expects_a relaunches, observes B, and parks on mismatch.
  mgr.prompt("s_other_expects_a", "relaunch on account B");
  for (let i = 0; i < 100 && pendingProbes.length < 4; i++) await delay(10);
  pendingProbes[3]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-b@example.test" }), stderr: "" });
  for (let i = 0; i < 100 && !store.readMeta("s_other_expects_a")?.providerAuthBlock?.identityMismatch; i++) await delay(10);
  assert.equal(store.readMeta("s_other_expects_a")?.providerAuthBlock?.identityMismatch, true);

  // Release the older account A result for s_active_expects_a; it must be fenced as stale/unknown.
  pendingProbes[2]!({ stdout: JSON.stringify({ loggedIn: true, email: "account-a@example.test" }), stderr: "" });
  await delay(100);

  const activeAfter = store.readMeta("s_active_expects_a")!;
  assert.ok(activeAfter.providerAuthBlock, "active session must stay blocked after newer probe verified account B");
  assert.equal(activeAfter.status, "input_required");
  assert.deepEqual(deliveredPrompts, [], "no queued work may reach the driver after newer contradicting account B");
});
