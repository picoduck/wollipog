import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("5,000-session runner dataset keeps SessionStore and SessionManager caches strictly bounded", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-runner-5k-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new SessionStore(join(root, "sessions"));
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

  const manager = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-5k",
    () => ({ command: "codex", args: [], env: {} }),
    () => { throw new Error("unexpected driver spawn"); },
    join(root, "state"),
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
  const internals = manager as unknown as { forgetCapacityInventorySession(id: string): void };
  internals.forgetCapacityInventorySession("s_00000");
  const afterRemove = manager.capacityState();
  assert.equal(afterRemove.dimensions?.retainedSessions.used, totalSessions - 1);
  assert.equal(afterRemove.dimensions?.parkedSessions, totalSessions - 1);
});
