import assert from "node:assert/strict";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import fs, { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  RUNNER_COLD_SESSION_MAP_MAX_ENTRIES,
  RUNNER_RETAINED_RESUMABLE_CACHE_MAX_ENTRIES,
  RUNNER_VERIFIED_WORKTREE_ROOTS_MAX_ENTRIES,
  RUNNER_WORKTREE_SETUP_ENV_MAX_ENTRIES,
  SessionManager,
} from "./session-manager.js";
import {
  SESSION_META_CACHE_MAX_ENTRIES,
  SessionStore,
  type SessionMeta,
} from "./session-store.js";

function makeMeta(sessionId: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId,
    agentId: "codex-native",
    workspaceId: "repo",
    repoPath: "/repo",
    worktreePath: null,
    driver: "codex",
    command: "codex",
    args: [],
    env: {},
    context: { kind: "native" },
    agentSessionId: `thread_${sessionId}`,
    status: "stopped",
    title: `Session ${sessionId}`,
    config: { model: "default" },
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    seq: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

test("SessionStore enforces LRU upper bounds across all 8 caches while keeping locked and dirty sessions pinned", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-lru-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const limits = {
    meta: 3,
    checkpoint: 2,
    historyIndexInfo: 2,
    historyBoundary: 2,
    eventProjectionIndex: 2,
    verifiedHistorySegments: 2,
    historyLayout: 2,
    historyIndexFiles: 2,
  };
  const store = new SessionStore(
    root,
    undefined,
    {
      triggerActiveBytes: 512,
      retainActiveBytes: 128,
      retainActiveEvents: 2,
      maxSegmentBytes: 1_024,
      orphanGraceMs: 0,
    },
    false,
    limits,
  );

  // Create 6 sessions with enough history to compact into segments + manifests + index files.
  const ids = ["s0", "s1", "s2", "s3", "s4", "s5"];
  const bigText = "x".repeat(220);
  for (const id of ids) {
    store.create(makeMeta(id, { status: "stopped" }));
    assert.equal(store.acquireLock(id, "runner-1"), true);
    for (let i = 0; i < 6; i++) {
      store.appendEvent(id, { kind: "agent_message", text: `${id}-${i}-${bigText}`, final: true }, 1_000 + i);
    }
    store.flush(id);
    store.releaseLock(id, "runner-1");
  }

  // Run compaction on all 6 so every session has manifests, segments, and index files.
  const maintained = await store.maintainHistories("runner-1:history", ids.length);
  assert.equal(maintained.compacted, ids.length);

  // Touch every read-through cache across all 6 sessions (paging + older-peer projection).
  for (const id of ids) {
    store.readMeta(id);
    const page = store.readEventPage(id, { afterSeq: 0, limit: 100 });
    assert.equal(page.ok, true);
    assert.ok(page.events.length > 0);
    // Older protocol (v1) populates eventProjectionIndexes.
    const projected = store.readEventPageForProtocol(id, { afterSeq: 0, limit: 100 }, 1);
    assert.equal(projected.ok, true);
    assert.ok(projected.events.length > 0);
  }
  // Also populate checkpointCache and historyLayoutCache across all 6 sessions via unlocked append.
  for (const id of ids) {
    store.appendEvent(id, { kind: "agent_message", text: `extra-${id}`, final: true }, 1_500);
    store.flush(id);
  }

  const stats = store.cacheStats();
  assert.ok(stats.meta > 0 && stats.meta <= limits.meta, `meta=${stats.meta}, limit=${limits.meta}`);
  assert.ok(stats.checkpoint > 0 && stats.checkpoint <= limits.checkpoint, `checkpoint=${stats.checkpoint}, limit=${limits.checkpoint}`);
  assert.ok(stats.historyIndexInfo > 0 && stats.historyIndexInfo <= limits.historyIndexInfo, `historyIndexInfo=${stats.historyIndexInfo}, limit=${limits.historyIndexInfo}`);
  assert.ok(stats.historyBoundary > 0 && stats.historyBoundary <= limits.historyBoundary, `historyBoundary=${stats.historyBoundary}, limit=${limits.historyBoundary}`);
  assert.ok(stats.eventProjectionIndex > 0 && stats.eventProjectionIndex <= limits.eventProjectionIndex, `eventProjectionIndex=${stats.eventProjectionIndex}, limit=${limits.eventProjectionIndex}`);
  assert.ok(stats.verifiedHistorySegments > 0 && stats.verifiedHistorySegments <= limits.verifiedHistorySegments, `verifiedHistorySegments=${stats.verifiedHistorySegments}, limit=${limits.verifiedHistorySegments}`);
  assert.ok(stats.historyLayout > 0 && stats.historyLayout <= limits.historyLayout, `historyLayout=${stats.historyLayout}, limit=${limits.historyLayout}`);
  assert.ok(stats.historyIndexFiles > 0 && stats.historyIndexFiles <= limits.historyIndexFiles, `historyIndexFiles=${stats.historyIndexFiles}, limit=${limits.historyIndexFiles}`);
  assert.equal(stats.pinnedSessions, 0);

  // Verify pinning: lock s0 + make s1 dirty with pending lazy metadata, then sweep s2..s5.
  assert.equal(store.acquireLock("s0", "runner-1"), true);
  store.readMeta("s0");
  store.appendEvent("s0", { kind: "agent_message", text: "locked-append", final: true }, 2_000);
  store.patchMeta("s1", { preview: "pending-dirty-preview" });
  store.readMeta("s1");

  const privateStore = store as unknown as {
    cache: Map<string, unknown>;
    checkpointCache: Map<string, unknown>;
    historyLayoutCache: Map<string, unknown>;
  };

  for (const id of ["s2", "s3", "s4", "s5"]) {
    store.readMeta(id);
    store.readEventPage(id, { afterSeq: 0, limit: 100 });
  }

  assert.equal(privateStore.cache.has("s0"), true, "locked session stays pinned in meta cache");
  assert.equal(privateStore.cache.has("s1"), true, "pending-flush session stays pinned in meta cache");
  assert.equal(privateStore.checkpointCache.has("s0"), true, "locked session stays pinned in checkpoint cache");
  assert.equal(privateStore.historyLayoutCache.has("s0"), true, "locked session stays pinned in layout cache");
  assert.equal(store.cacheStats().pinnedSessions, 2);

  // Even if more sessions are pinned than the limit, none are evicted until they unpin.
  assert.equal(store.acquireLock("s2", "runner-1"), true);
  assert.equal(store.acquireLock("s3", "runner-1"), true);
  store.readMeta("s2");
  store.readMeta("s3");
  assert.equal(privateStore.cache.has("s0"), true);
  assert.equal(privateStore.cache.has("s1"), true);
  assert.equal(privateStore.cache.has("s2"), true);
  assert.equal(privateStore.cache.has("s3"), true);
  assert.equal(store.cacheStats().meta, 4, "all 4 pinned entries remain resident above cap=3");

  // Releasing locks and flushing unpins them and shrinks caches right back under limits.
  store.flush("s0");
  store.flush("s1");
  store.releaseLock("s0", "runner-1");
  store.releaseLock("s2", "runner-1");
  store.releaseLock("s3", "runner-1");
  assert.equal(store.cacheStats().pinnedSessions, 0);
  assert.ok(store.cacheStats().meta <= limits.meta, "cache trims back to limit once sessions unpin");
});

test("SessionStore meta cache retains active/priority sessions ahead of cold stopped sessions during sweeps", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-soft-pin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new SessionStore(root, undefined, undefined, false, { meta: 3 });
  store.create(makeMeta("active_1", { status: "running" }));
  store.create(makeMeta("active_2", { status: "idle" }));
  for (let i = 0; i < 8; i++) {
    store.create(makeMeta(`cold_${i}`, { status: "stopped" }));
  }

  // Populate active sessions first, then sweep all sessions via listSessions().
  store.readMeta("active_1");
  store.readMeta("active_2");
  const all = store.listSessions();
  assert.equal(all.length, 10);

  const privateStore = store as unknown as { cache: Map<string, unknown> };
  assert.equal(privateStore.cache.size, 3);
  assert.equal(privateStore.cache.has("active_1"), true);
  assert.equal(privateStore.cache.has("active_2"), true);
});

test("SessionStore keeps a whole-store scan warm within the byte budget and shares equal catalogs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-meta-bytes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const catalog = Array.from({ length: 200 }, (_, i) => ({ name: `command-${i}`, description: `Runs command ${i}.` }));
  const seed = new SessionStore(root);
  for (let i = 0; i < 40; i++) {
    seed.create(makeMeta(`s_${i}`, { sessionSlashCommands: catalog } as Partial<SessionMeta>));
  }

  // A cold store with the default budget: one scan populates the cache and a second reads no file.
  const store = new SessionStore(root);
  const first = store.listSessions();
  const readFileSync = fs.readFileSync;
  let metaReads = 0;
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(path).endsWith("meta.json")) metaReads += 1;
    return (readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    assert.equal(store.listSessions().length, 40);
  } finally {
    fs.readFileSync = readFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(metaReads, 0, "a warm scan revalidates by stat and never re-reads meta.json");

  // Equal catalogs parse to one shared, frozen value, which is not charged to every entry.
  const commands = (meta: SessionMeta) => (meta as unknown as { sessionSlashCommands: unknown[] }).sessionSlashCommands;
  assert.equal(commands(first[0]!), commands(first[39]!));
  assert.equal(Object.isFrozen(commands(first[0]!)), true);
  assert.equal(Object.isFrozen(commands(first[0]!)[0]), true);
  const catalogBytes = JSON.stringify(catalog).length;
  const scannedBytes = store.cacheStats().metaBytes;
  assert.ok(scannedBytes < 40 * catalogBytes / 4, "shared catalog bytes are charged once");
  // Updating a session keeps its shared catalog, and dropping sessions releases exactly their bytes.
  store.patchMeta("s_0", { title: "Renamed" });
  assert.equal(commands(store.readMeta("s_0")!), commands(first[1]!));
  assert.ok(store.cacheStats().metaBytes < scannedBytes + 1_024, "an update does not charge the catalog again");
  for (let i = 0; i < 39; i++) store.evictColdSession(`s_${i}`);
  assert.equal(store.cacheStats().meta, 1);
  assert.ok(store.cacheStats().metaBytes > catalogBytes, "the last holder still pays for the shared catalog");
  store.evictColdSession("s_39");
  assert.equal(store.cacheStats().metaBytes, 0, "a catalog nobody holds is released");

  // A budget smaller than the store evicts down to the byte bound instead of growing.
  const bounded = new SessionStore(root, undefined, undefined, false, { metaBytes: catalogBytes * 2 });
  assert.equal(bounded.listSessions().length, 40);
  const stats = bounded.cacheStats();
  assert.ok(stats.metaBytes <= catalogBytes * 2, `expected <= ${catalogBytes * 2} bytes, got ${stats.metaBytes}`);
  assert.ok(stats.meta < 40);
});

test("SessionStore charges metadata by its UTF-8 size", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-meta-utf8-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  new SessionStore(root).create(makeMeta("s_wide", { preview: "\u6587".repeat(4_000) } as Partial<SessionMeta>));
  const raw = fs.readFileSync(join(root, "s_wide", "meta.json"), "utf8");
  const budget = Math.floor((raw.length + Buffer.byteLength(raw)) / 2);
  const store = new SessionStore(root, undefined, undefined, false, { metaBytes: budget });
  assert.ok(store.readMeta("s_wide"));
  assert.equal(store.cacheStats().meta, 0, "a file larger than the budget is not kept");
});

test("SessionManager bounds cold per-session maps, prunes stopped sessions past retention, and bounds retained-resumable cache", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-mgr-bounds-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new SessionStore(join(root, "sessions"));
  const manager = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-bounds",
    () => ({ command: "codex", args: [], env: {} }),
    () => { throw new Error("unexpected driver spawn"); },
    join(root, "state"),
  );
  t.after(() => manager.shutdownAll());

  const oldTs = 1_000;
  const recentTs = 10_000_000;
  store.create(makeMeta("s_cold_old", { status: "stopped", updatedAt: oldTs }));
  store.create(makeMeta("s_cold_recent", { status: "stopped", updatedAt: recentTs }));
  store.create(makeMeta("s_active", { status: "running", updatedAt: oldTs }));

  const internals = manager as unknown as {
    claimWorktreeSelectionIntent(id: string): number;
    beginLaunchGeneration(id: string): number;
    finishLaunchGeneration(id: string, gen: number): void;
    nextQueueOrdinal(id: string): number;
    setWorktreeSetupEnvironment(id: string, path: string, env: Record<string, string>): void;
    worktreeSelectionRevisions: Map<string, number>;
    worktreeSelectionIntentRevisions: Map<string, number>;
    latestLaunchGenerations: Map<string, number>;
    nextQueueOrdinalBySession: Map<string, number>;
    worktreeSetupEnvironments: Map<string, { worktreePath: string; environment: Record<string, string> }>;
    verifiedWorktreeRoots: Map<string, { identity: string; at: number }>;
    setBoundedSessionMap<V>(map: Map<string, V>, id: string, value: V, max: number): boolean;
  };

  // Flood beyond every map's LRU bound with cold sessions; keep s_active in-flight via launchGeneration.
  const activeGen = internals.beginLaunchGeneration("s_active");
  internals.claimWorktreeSelectionIntent("s_active");
  internals.nextQueueOrdinal("s_active");
  internals.setWorktreeSetupEnvironment("s_active", "/wt/active", { FOO: "bar" });
  internals.setBoundedSessionMap(
    internals.worktreeSelectionRevisions,
    "s_active",
    1,
    RUNNER_COLD_SESSION_MAP_MAX_ENTRIES,
  );
  internals.setBoundedSessionMap(
    internals.verifiedWorktreeRoots,
    "s_active",
    { identity: "/wt/active\u0000main", at: recentTs },
    RUNNER_VERIFIED_WORKTREE_ROOTS_MAX_ENTRIES,
  );

  for (let i = 0; i < RUNNER_COLD_SESSION_MAP_MAX_ENTRIES + 80; i++) {
    const id = `cold_flood_${i}`;
    internals.claimWorktreeSelectionIntent(id);
    const g = internals.beginLaunchGeneration(id);
    internals.finishLaunchGeneration(id, g);
    internals.nextQueueOrdinal(id);
    internals.setWorktreeSetupEnvironment(id, `/wt/${id}`, { KEY: id });
    internals.setBoundedSessionMap(
      internals.worktreeSelectionRevisions,
      id,
      1,
      RUNNER_COLD_SESSION_MAP_MAX_ENTRIES,
    );
    internals.setBoundedSessionMap(
      internals.verifiedWorktreeRoots,
      id,
      { identity: `/wt/${id}\u0000main`, at: oldTs },
      RUNNER_VERIFIED_WORKTREE_ROOTS_MAX_ENTRIES,
    );
  }

  // Also seed the explicit old & recent cold sessions.
  internals.claimWorktreeSelectionIntent("s_cold_old");
  internals.setWorktreeSetupEnvironment("s_cold_old", "/wt/old", { A: "1" });
  internals.claimWorktreeSelectionIntent("s_cold_recent");
  internals.setWorktreeSetupEnvironment("s_cold_recent", "/wt/recent", { B: "2" });

  const bounded = manager.coldCacheStats();
  assert.ok(bounded.worktreeSelectionRevisions <= RUNNER_COLD_SESSION_MAP_MAX_ENTRIES);
  assert.ok(bounded.worktreeSelectionIntentRevisions <= RUNNER_COLD_SESSION_MAP_MAX_ENTRIES);
  assert.ok(bounded.latestLaunchGenerations <= RUNNER_COLD_SESSION_MAP_MAX_ENTRIES);
  assert.ok(bounded.nextQueueOrdinalBySession <= RUNNER_COLD_SESSION_MAP_MAX_ENTRIES);
  assert.ok(bounded.worktreeSetupEnvironments <= RUNNER_WORKTREE_SETUP_ENV_MAX_ENTRIES);
  assert.ok(bounded.verifiedWorktreeRoots <= RUNNER_VERIFIED_WORKTREE_ROOTS_MAX_ENTRIES);
  assert.equal(internals.worktreeSetupEnvironments.has("s_active"), true, "in-flight session stayed pinned");
  assert.equal(internals.latestLaunchGenerations.get("s_active"), activeGen);

  // Prune cold sessions past retention: old cold session pruned, recent cold and active preserved.
  const pruned = manager.pruneColdSessionState(recentTs + 1_000, 60_000);
  assert.ok(pruned > 0);
  assert.equal(internals.worktreeSelectionIntentRevisions.has("s_cold_old"), false);
  assert.equal(internals.worktreeSetupEnvironments.has("s_cold_old"), false);
  assert.equal(internals.worktreeSelectionIntentRevisions.has("s_cold_recent"), true);
  assert.equal(internals.worktreeSetupEnvironments.has("s_cold_recent"), true);
  assert.equal(internals.worktreeSetupEnvironments.has("s_active"), true);

  internals.finishLaunchGeneration("s_active", activeGen);
});

test("5,000-session runner dataset keeps SessionStore and SessionManager caches strictly bounded", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-runner-5k-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // The metadata cache is bounded by bytes. A budget well below this dataset's size proves that a
  // full-store scan cannot grow it past the bound; the default budget fits far larger stores.
  const metaBytesBudget = 512 * 1024;
  const store = new SessionStore(join(root, "sessions"), undefined, undefined, false, { metaBytes: metaBytesBudget });
  const totalSessions = 5_000;
  // Seed 5,000 cold stopped resumable sessions directly on disk (fast, realistic cold history).
  for (let i = 0; i < totalSessions; i++) {
    const id = `s_${String(i).padStart(5, "0")}`;
    store.create(makeMeta(id, {
      status: "stopped",
      agentSessionId: `thread_${id}`,
      preview: `Completed summary for session ${id} `.repeat(4),
      createdAt: 1_000 + i,
      updatedAt: 1_000 + i,
    }));
  }

  let launches = 0;
  const stubFactory = () => {
    launches += 1;
    const providerId = `claude-provider-${launches}`;
    return {
      pid: launches,
      initialize: async () => {},
      newSession: async () => providerId,
      prompt: async () => "end_turn" as const,
      close: async () => true,
      cancel: () => {},
      dispose: () => {},
      setConfig: () => {},
      resolvePermission: () => false,
      agentSessionId: () => providerId,
    };
  };
  const manager = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-5k",
    undefined,
    stubFactory as never,
    join(root, "state"),
    4,
  );
  t.after(() => manager.shutdownAll());

  // Full store scan + capacity state (v135 dimensions) on 5,000 sessions.
  let visited = 0;
  store.forEachSessionMeta(() => { visited += 1; });
  assert.equal(visited, totalSessions);

  const capacity = manager.capacityState();
  assert.equal(capacity.dimensions?.retainedSessions.used, totalSessions);
  assert.equal(capacity.dimensions?.parkedSessions, totalSessions);

  const storeStats = store.cacheStats();
  const mgrStats = manager.coldCacheStats();
  assert.ok(
    storeStats.meta <= SESSION_META_CACHE_MAX_ENTRIES,
    `expected SessionStore meta cache <= ${SESSION_META_CACHE_MAX_ENTRIES}, got ${storeStats.meta}`,
  );
  assert.ok(
    storeStats.metaBytes <= metaBytesBudget,
    `expected SessionStore meta cache <= ${metaBytesBudget} bytes, got ${storeStats.metaBytes}`,
  );
  assert.ok(
    totalSessions / Math.max(1, storeStats.meta) >= 5,
    `expected >= 5x entry reduction in SessionStore meta cache (${totalSessions} -> ${storeStats.meta})`,
  );
  assert.ok(
    mgrStats.retainedResumableKnown <= RUNNER_RETAINED_RESUMABLE_CACHE_MAX_ENTRIES,
    `expected retainedResumableKnown <= ${RUNNER_RETAINED_RESUMABLE_CACHE_MAX_ENTRIES}, got ${mgrStats.retainedResumableKnown}`,
  );
  assert.ok(
    (totalSessions * 2) / Math.max(1, mgrStats.retainedResumableKnown) >= 5,
    `expected >= 5x entry reduction in retained/parked resumable sets (${totalSessions * 2} -> ${mgrStats.retainedResumableKnown})`,
  );

  // Removing a cold session outside the 1,024 hot set triggers accurate recount on next capacityState().
  store.remove("s_00000");
  const internals = manager as unknown as {
    forgetCapacityInventorySession(id: string): void;
  };
  internals.forgetCapacityInventorySession("s_00000");
  const afterRemove = manager.capacityState();
  assert.equal(afterRemove.dimensions?.retainedSessions.used, totalSessions - 1);
  assert.equal(afterRemove.dimensions?.parkedSessions, totalSessions - 1);

  // CR-1.5 & CR-2.5: consecutive brand-new launches through SessionManager.start() update exact
  // retained and parked counts without triggering additional full inventory scans.
  let listScans = 0;
  const originalListSessions = store.listSessions.bind(store);
  store.listSessions = () => {
    listScans += 1;
    return originalListSessions();
  };
  for (let i = 0; i < 2; i++) {
    const newId = `s_new_launch_${i}`;
    assert.equal(
      await manager.start({
        sessionId: newId,
        agentId: "claude-code",
        workspaceId: "repo",
        workspacePath: root,
        command: "claude",
        args: [],
        env: {},
        useWorktree: false,
        driver: "claude-code",
      }, "establish"),
      true,
    );
    for (let attempt = 0; attempt < 100 && store.readMeta(newId)?.status !== "idle"; attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    const cap = manager.capacityState();
    assert.equal(cap.dimensions?.retainedSessions.used, totalSessions + i);
    assert.equal(cap.dimensions?.parkedSessions, totalSessions - 1, "active resident launches are retained, not parked");
  }
  assert.equal(listScans, 0, "new SessionManager.start() launches never trigger full inventory rescans");
});

test("SessionStore keeps a locked session pinned on guard contention and transient lock-read EIO (CR-1.4, CR-2.4)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-refresh-pin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new SessionStore(root, undefined, undefined, false, { meta: 2 });
  for (const id of ["s0", "s1", "s2", "s3"]) {
    store.create(makeMeta(id, { status: "stopped" }));
  }
  assert.equal(store.acquireLock("s0", "runner-1"), true);
  store.readMeta("s0");

  // Case 1 (CR-1.4): live guard contention times out refreshLock while lock file stays owned.
  const guardPath = join(root, "s0", "lock.guard");
  writeFileSync(guardPath, JSON.stringify({ pid: process.pid, start: "foreign", token: "live-guard" }));
  try {
    assert.equal(store.refreshLock("s0", "runner-1"), false, "guard contention causes refreshLock timeout");
    assert.equal(store.ownsLock("s0", "runner-1"), true, "writer still owns the lock on disk");

    // Apply cache pressure beyond meta limit=2: s0 must stay pinned.
    for (const id of ["s1", "s2", "s3"]) store.readMeta(id);
    const privateStore = store as unknown as { cache: Map<string, unknown> };
    assert.equal(privateStore.cache.has("s0"), true, "locked session stays pinned despite transient refresh timeout");
  } finally {
    rmSync(guardPath, { force: true });
  }

  // Case 2 (CR-2.4): transient EIO reading the lock file during refreshLock must also keep s0 pinned.
  const lockPath = join(root, "s0", "lock");
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (String(path) === lockPath) {
      const err = new Error("simulated lock EIO") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return originalReadFileSync(path, options as never);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    assert.equal(store.refreshLock("s0", "runner-1"), false, "EIO causes refreshLock to fail");
    for (const id of ["s1", "s2", "s3"]) store.readMeta(id);
    const privateStore = store as unknown as { cache: Map<string, unknown> };
    assert.equal(privateStore.cache.has("s0"), true, "locked session stays pinned across transient lock EIO");
  } finally {
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(store.ownsLock("s0", "runner-1"), true, "writer still owns the lock once reads recover");

  // Once released, the session unpins and caches stay bounded.
  store.releaseLock("s0", "runner-1");
  assert.equal(store.cacheStats().pinnedSessions, 0);
  assert.ok(store.cacheStats().meta <= 2);
});

test("SessionStore unpins cold sessions after transient releaseLock EIO once I/O recovers or another store takes over (CR-3.1)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-release-eio-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const storeA = new SessionStore(root, undefined, undefined, false, { meta: 2 });
  const storeB = new SessionStore(root, undefined, undefined, false, { meta: 2 });
  const ids = ["s0", "s1", "s2", "s3", "s4"];
  for (const id of ids) {
    storeA.create(makeMeta(id, { status: "stopped" }));
  }

  // Acquire locks on more sessions than limits.meta (3 > 2) and load their metas.
  for (const id of ["s0", "s1", "s2"]) {
    assert.equal(storeA.acquireLock(id, "runner-a"), true);
    storeA.readMeta(id);
  }
  assert.equal(storeA.cacheStats().pinnedSessions, 3);

  // Fail both lock reads during releaseLock with EIO across all 3 sessions.
  const failingLockPaths = new Set(["s0", "s1", "s2"].map((id) => join(root, id, "lock")));
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (failingLockPaths.has(String(path))) {
      const err = new Error("simulated release lock EIO") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return originalReadFileSync(path, options as never);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    for (const id of ["s0", "s1", "s2"]) {
      storeA.releaseLock(id, "runner-a");
    }
    // Fail-closed while I/O is still failing: all 3 stay pinned and cannot be evicted.
    assert.equal(storeA.cacheStats().pinnedSessions, 3);
    assert.equal(storeA.evictColdSession("s0"), false);
  } finally {
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }

  // I/O recovers: let storeB take over and release stale locks for s0 and s1 (while s2 stays untouched).
  const staleAt = new Date(Date.now() - 120_000);
  for (const id of ["s0", "s1"]) {
    const lockPath = join(root, id, "lock");
    utimesSync(lockPath, staleAt, staleAt);
    assert.equal(storeB.acquireLock(id, "runner-b"), true, `second store takes over stale lock for ${id}`);
    storeB.releaseLock(id, "runner-b");
  }

  // Exercise storeA's cold cleanup and cache pressure without restarting storeA.
  assert.equal(storeA.evictColdSession("s0"), true, "s0 unpins and evicts once taken over and released");
  storeA.readMeta("s3");
  storeA.readMeta("s4");
  // s1 (taken over + released by storeB) and s2 (abandoned lock still owned by runner-a) both reconcile and unpin.
  assert.equal(storeA.cacheStats().pinnedSessions, 0, "all failed-release sessions unpin once I/O recovers");
  assert.ok(storeA.cacheStats().meta <= 2, `meta cache returns within limit <= 2, got ${storeA.cacheStats().meta}`);
  assert.equal(storeB.acquireLock("s2", "runner-b"), true, "abandoned s2 lock was cleanly released on reconciliation");
  storeB.releaseLock("s2", "runner-b");
});

test("SessionStore bounds lock-guard retry work per eviction and maintenance pass when guards stay busy (CR-4.3)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-guard-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new SessionStore(root, undefined, undefined, false, { meta: 2 });
  const failedIds = ["s0", "s1", "s2", "s3", "s4"];
  for (const id of [...failedIds, "s5", "s6"]) {
    store.create(makeMeta(id, { status: "stopped" }));
  }
  for (const id of failedIds) {
    assert.equal(store.acquireLock(id, "runner-a"), true);
    store.readMeta(id);
  }

  // Install live foreign guards on all 5 failed-release sessions so releaseLock fails and guards stay busy.
  for (const id of failedIds) {
    writeFileSync(
      join(root, id, "lock.guard"),
      JSON.stringify({ pid: process.pid, start: "foreign", token: `live-${id}` }),
    );
    store.releaseLock(id, "runner-a");
  }
  assert.equal(store.cacheStats().pinnedSessions, 5);

  let guardAttempts = 0;
  let nonBlockingGuardAttempts = 0;
  const internals = store as unknown as {
    withLockGuard<T>(id: string, section: () => T, waitMs?: number): T | undefined;
  };
  const origWithLockGuard = internals.withLockGuard.bind(store);
  internals.withLockGuard = ((id: string, section: () => unknown, waitMs?: number) => {
    guardAttempts += 1;
    if (waitMs === 0) nonBlockingGuardAttempts += 1;
    return origWithLockGuard(id, section, waitMs);
  }) as typeof internals.withLockGuard;

  // One over-limit cold read must make at most 1 non-blocking guard attempt and return promptly.
  const t0 = performance.now();
  store.readMeta("s5");
  const elapsedMs = performance.now() - t0;
  assert.ok(guardAttempts <= 1, `expected <= 1 guard attempt on over-limit read, got ${guardAttempts}`);
  assert.equal(nonBlockingGuardAttempts, guardAttempts, "eviction retry uses non-blocking guard");
  assert.ok(elapsedMs < 20, `expected non-blocking guard check (< 20ms), took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(store.cacheStats().pinnedSessions, 5, "all busy-guard sessions remain pinned");

  // One maintenance pass with limit=2 must cap failed-release guard retries to <= 2 across the prepass + inventory scan.
  guardAttempts = 0;
  nonBlockingGuardAttempts = 0;
  await store.maintainHistories("runner-maint", 2);
  assert.ok(
    nonBlockingGuardAttempts <= 2,
    `expected <= 2 failed-release guard retries in maintainHistories(limit=2), got ${nonBlockingGuardAttempts}`,
  );
  assert.equal(store.cacheStats().pinnedSessions, 5, "affected entries remain pinned while guards are busy");

  // Case 2 (CR-7.2, CR-8.4, CR-8.5): separate sessions acquired before busy guards and placed into backoff;
  // both under-limit AND over-limit unrelated metadata flushes perform zero probes of backed-off lock files.
  const backoffRoot = mkdtempSync(join(tmpdir(), "wollipog-store-backoff-probes-"));
  t.after(() => rmSync(backoffRoot, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  const backoffIds = ["u0", "u1", "u2", "u3", "u4"];
  const backoffStore = new SessionStore(backoffRoot, undefined, undefined, false, { meta: 16 });
  for (const id of [...backoffIds, "u5", "u6"]) {
    backoffStore.create(makeMeta(id, { status: "stopped" }));
  }
  for (const id of backoffIds) {
    assert.equal(backoffStore.acquireLock(id, "runner-b"), true, `acquired fresh lock for ${id}`);
    backoffStore.readMeta(id);
    writeFileSync(
      join(backoffRoot, id, "lock.guard"),
      JSON.stringify({ pid: process.pid, start: "foreign", token: `busy-${id}` }),
    );
    backoffStore.releaseLock(id, "runner-b");
  }
  assert.equal(backoffStore.cacheStats().pinnedSessions, 5, "all 5 failed releases remain pinned");
  for (const id of backoffIds) {
    assert.equal(backoffStore.evictColdSession(id), false, `${id} enters retry backoff`);
  }

  // Queue a lazy metadata delta (preview is in LAZY_META_KEYS) BEFORE counting lock reads so flush() commits real pending deltas (CR-9.3).
  backoffStore.patchMeta("u5", { preview: "under-limit-lazy-preview" });
  const backoffLockPaths = new Set(backoffIds.map((id) => join(backoffRoot, id, "lock")));
  let underLimitLockReads = 0;
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (backoffLockPaths.has(String(path))) underLimitLockReads += 1;
    return originalReadFileSync(path, options as never);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    backoffStore.flush("u5");
  } finally {
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(underLimitLockReads, 0, "under-limit pending-delta flush performs zero probes of backed-off locks");
  assert.equal(new SessionStore(backoffRoot).readMeta("u5")?.preview, "under-limit-lazy-preview", "pending delta reached disk");

  // Now shrink meta limit to 5 (already holding o0..o4 pinned + o5) and force an over-limit eviction scan on o6:
  // backed-off entries must still incur zero lock-file probes during the pending-delta flush eviction scan (CR-8.4, CR-9.3).
  const overLimitStore = new SessionStore(backoffRoot, undefined, undefined, false, { meta: 5 });
  const overIds = ["o0", "o1", "o2", "o3", "o4"];
  for (const id of [...overIds, "o5", "o6"]) {
    overLimitStore.create(makeMeta(id, { status: "stopped" }));
  }
  for (const id of overIds) {
    assert.equal(overLimitStore.acquireLock(id, "runner-c"), true, `acquired fresh lock for ${id}`);
    overLimitStore.readMeta(id);
    writeFileSync(
      join(backoffRoot, id, "lock.guard"),
      JSON.stringify({ pid: process.pid, start: "foreign", token: `busy-${id}` }),
    );
    overLimitStore.releaseLock(id, "runner-c");
  }
  assert.equal(overLimitStore.cacheStats().pinnedSessions, 5);
  for (const id of overIds) assert.equal(overLimitStore.evictColdSession(id), false);
  overLimitStore.readMeta("o5");
  overLimitStore.patchMeta("o6", { preview: "over-limit-lazy-preview" });

  const overLockPaths = new Set(overIds.map((id) => join(backoffRoot, id, "lock")));
  let overLimitLockReads = 0;
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (overLockPaths.has(String(path))) overLimitLockReads += 1;
    return originalReadFileSync(path, options as never);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    overLimitStore.flush("o6");
  } finally {
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(overLimitLockReads, 0, "over-limit pending-delta flush eviction scan performs zero probes of backed-off locks");
  assert.equal(new SessionStore(backoffRoot).readMeta("o6")?.preview, "over-limit-lazy-preview", "pending delta reached disk");

  for (const id of failedIds) rmSync(join(root, id, "lock.guard"), { force: true });
});

test("SessionStore rotating round-robin release order prevents an older busy guard from starving a recovered release (CR-5.4, CR-6.4)", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const root = mkdtempSync(join(tmpdir(), "wollipog-store-guard-fairness-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const storeA = new SessionStore(root, undefined, undefined, false, { meta: 2 });
  const storeB = new SessionStore(root, undefined, undefined, false, { meta: 2 });
  for (const id of ["s0", "s1", "s2", "s3", "s4"]) {
    storeA.create(makeMeta(id, { status: "stopped" }));
  }
  for (const id of ["s0", "s1"]) {
    assert.equal(storeA.acquireLock(id, "runner-a"), true);
    storeA.readMeta(id);
    writeFileSync(
      join(root, id, "lock.guard"),
      JSON.stringify({ pid: process.pid, start: "foreign", token: `busy-${id}` }),
    );
    storeA.releaseLock(id, "runner-a");
  }
  assert.equal(storeA.cacheStats().pinnedSessions, 2);

  // Keep older s0's guard busy while clearing newer s1's guard.
  rmSync(join(root, "s1", "lock.guard"), { force: true });

  // Advance past s0's backoff intervals (1s, then 2s) so s0 is eligible again on every read:
  // rotating unverifiedLockReleases order must still allocate the next retry to s1 while locks are fresh.
  storeA.readMeta("s2"); // retries s0 (busy -> rotates s0 to tail)
  t.mock.timers.tick(1_000);
  storeA.readMeta("s3"); // head of unverifiedLockReleases is now s1 -> reconciles and releases s1!
  t.mock.timers.tick(2_000);
  storeA.readMeta("s4"); // s0 remains busy/pinned while s1 is already gone

  assert.equal(storeA.cacheStats().pinnedSessions, 1, "recovered s1 unpinned while chronically busy s0 stays pinned");
  assert.equal(storeB.acquireLock("s1", "runner-b"), true, "s1 abandoned lock was released while fresh without waiting for maintenance");
  storeB.releaseLock("s1", "runner-b");

  rmSync(join(root, "s0", "lock.guard"), { force: true });
});

test("5,000-session runner process-level forced-GC retained-byte reduction and sustained RSS envelope (CR-1.6, CR-2.6, CR-3.4)", (t) => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "wollipog-runner-gc-5k-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const seedStore = new SessionStore(join(root, "sessions"));
  for (let i = 0; i < 5_000; i++) {
    const id = `s_${String(i).padStart(5, "0")}`;
    seedStore.create(makeMeta(id, {
      status: "stopped",
      agentSessionId: `thread_${i}`,
      preview: `Summary for session ${i} `.repeat(8),
      createdAt: 1_000 + i,
      updatedAt: 1_000 + i,
    }));
  }

  const runSubprocess = (bounded: boolean) => {
    const script = `
      import { join } from "node:path";
      import { SessionStore } from ${JSON.stringify(join(dir, "session-store.ts"))};
      import { SessionManager } from ${JSON.stringify(join(dir, "session-manager.ts"))};
      const root = ${JSON.stringify(root)};
      const bounded = ${JSON.stringify(bounded)};
      const store = new SessionStore(
        join(root, "sessions"),
        undefined,
        undefined,
        false,
        // The metadata cache is byte-bounded and its default budget fits this whole dataset, so a
        // budget far below it proves the eviction bound under the same workload.
        bounded ? { metaBytes: 512 * 1024 } : { meta: 10000 },
      );
      const mgr = new SessionManager(
        () => {}, () => {}, store, "runner-gc",
        () => ({ command: "codex", args: [], env: {} }),
        () => { throw new Error("unexpected spawn"); },
        join(root, bounded ? "state-bounded" : "state-unbounded"),
      );
      if (!bounded) {
        // Model pre-#5224 unbounded SessionManager per-session lifecycle maps under the exact same workload.
        mgr.setBoundedSessionMap = (map, key, value) => {
          map.delete(key);
          map.set(key, value);
        };
        mgr.addBoundedSessionSet = (set, key) => {
          set.delete(key);
          set.add(key);
          return false;
        };
      }
      // Warm up one-time imports/JIT before measuring sustained 5,000-session cache growth.
      store.readMeta("s_00000");
      global.gc();
      const baselineRss = process.memoryUsage().rss;
      const h0 = process.memoryUsage().heapUsed;
      mgr.capacityState();
      const batchHeaps = [];
      for (let batch = 0; batch < 5; batch++) {
        for (let i = 0; i < 1000; i++) {
          const idx = batch * 1000 + i;
          const id = "s_" + String(idx).padStart(5, "0");
          store.readMeta(id);
          mgr.claimWorktreeSelectionIntent(id);
          const gen = mgr.beginLaunchGeneration(id);
          mgr.finishLaunchGeneration(id, gen);
          mgr.nextQueueOrdinal(id);
          mgr.setWorktreeSetupEnvironment(id, "/wt/" + id, { SESSION_ID: id, WORKTREE_TAG: "wt-" + idx });
        }
        if (bounded) mgr.pruneColdSessionState(Date.now(), 60_000);
        mgr.capacityState();
        global.gc();
        batchHeaps.push(process.memoryUsage().heapUsed);
      }
      const afterMem = process.memoryUsage();
      console.log(JSON.stringify({
        coldBytes: Math.max(1, afterMem.heapUsed - h0),
        batchPlateauDelta: Math.max(0, batchHeaps[4] - batchHeaps[2]),
        rssDeltaBytes: Math.max(0, afterMem.rss - baselineRss),
        storeStats: store.cacheStats(),
        mgrStats: mgr.coldCacheStats(),
      }));
      mgr.shutdownAll();
    `;
    const out = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", "-e", script], {
      encoding: "utf8",
      timeout: 60_000,
    });
    return JSON.parse(out.trim().split("\n").at(-1)!) as {
      coldBytes: number;
      batchPlateauDelta: number;
      rssDeltaBytes: number;
      storeStats: { meta: number };
      mgrStats: {
        worktreeSelectionIntentRevisions: number;
        latestLaunchGenerations: number;
        nextQueueOrdinalBySession: number;
        worktreeSetupEnvironments: number;
        retainedResumableKnown: number;
      };
    };
  };

  const unb = runSubprocess(false);
  const bnd = runSubprocess(true);
  // Confirm unbounded configuration actually populated every targeted cache across all 5,000 sessions.
  assert.equal(unb.storeStats.meta, 5_000);
  assert.equal(unb.mgrStats.worktreeSelectionIntentRevisions, 5_000);
  assert.equal(unb.mgrStats.latestLaunchGenerations, 5_000);
  assert.equal(unb.mgrStats.nextQueueOrdinalBySession, 5_000);
  assert.equal(unb.mgrStats.worktreeSetupEnvironments, 5_000);
  assert.equal(unb.mgrStats.retainedResumableKnown, 5_000);
  // Confirm bounded configuration enforced limits under the identical 5,000-session workload.
  assert.ok(bnd.storeStats.meta <= SESSION_META_CACHE_MAX_ENTRIES);
  assert.ok(bnd.mgrStats.worktreeSelectionIntentRevisions <= RUNNER_COLD_SESSION_MAP_MAX_ENTRIES);
  assert.ok(bnd.mgrStats.latestLaunchGenerations <= RUNNER_COLD_SESSION_MAP_MAX_ENTRIES);
  assert.ok(bnd.mgrStats.nextQueueOrdinalBySession <= RUNNER_COLD_SESSION_MAP_MAX_ENTRIES);
  assert.ok(bnd.mgrStats.worktreeSetupEnvironments <= RUNNER_WORKTREE_SETUP_ENV_MAX_ENTRIES);
  assert.ok(bnd.mgrStats.retainedResumableKnown <= RUNNER_RETAINED_RESUMABLE_CACHE_MAX_ENTRIES);

  const ratio = unb.coldBytes / bnd.coldBytes;
  assert.ok(
    ratio >= 5,
    `expected >= 5x retained-byte reduction on 5,000 sessions, got ${ratio.toFixed(2)}x (${unb.coldBytes} -> ${bnd.coldBytes})`,
  );
  assert.ok(
    bnd.coldBytes < 10 * 1024 * 1024,
    `expected bounded cold-cache heap < 10 MiB, got ${(bnd.coldBytes / 1048576).toFixed(2)} MiB`,
  );
  assert.ok(
    bnd.batchPlateauDelta < 2 * 1024 * 1024,
    `expected sustained heap plateau delta < 2 MiB across batches, got ${(bnd.batchPlateauDelta / 1048576).toFixed(2)} MiB`,
  );
  assert.ok(
    bnd.rssDeltaBytes < 100 * 1024 * 1024,
    `expected steady-state RSS delta < 100 MiB, got ${(bnd.rssDeltaBytes / 1048576).toFixed(2)} MiB`,
  );
});
