import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  SessionPreferenceSyncQueue,
  flushPreferenceSyncBarrier,
  type SessionPreferenceUpdate,
} from "./preference-sync-queue.js";
import { SessionStore } from "./session-store.js";
import type { ControlPlaneToRunner } from "@wollipog/protocol";

test("preference sync queue coalesces per-session frames into one apply with latest values winning", async () => {
  const applied: Array<[string, SessionPreferenceUpdate]> = [];
  const queue = new SessionPreferenceSyncQueue((sessionId, update) => {
    applied.push([sessionId, { ...update }]);
  });

  queue.enqueue("s_1", { artifactUploads: "manual" });
  queue.enqueue("s_1", { agentQuestions: "structured" });
  queue.enqueue("s_1", { projectMemory: { projectId: "p_1", sharing: "shared" } });
  queue.enqueue("s_1", { artifactUploads: "wollipog_automatic" });
  queue.enqueue("s_2", { agentQuestions: "none" });

  assert.equal(queue.size, 2);
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

  assert.equal(queue.size, 0);
  assert.deepEqual(applied, [
    ["s_1", {
      artifactUploads: "wollipog_automatic",
      agentQuestions: "structured",
      projectMemory: { projectId: "p_1", sharing: "shared" },
    }],
    ["s_2", { agentQuestions: "none" }],
  ]);
});

test("preference sync queue yields between bounded slices so event-loop callbacks stay responsive", async () => {
  const applied: string[] = [];
  let interleavedTurnObserved = false;
  const queue = new SessionPreferenceSyncQueue(
    (sessionId) => { applied.push(sessionId); },
    { maxSessionsPerSlice: 4, maxSliceMs: 1_000 },
  );

  for (let i = 0; i < 20; i++) {
    queue.enqueue(`s_${i}`, { agentQuestions: "structured" });
  }

  // Enqueueing schedules the first slice via setImmediate; a second setImmediate queued afterward
  // runs right after slice 1 and must observe partial progress before the remaining slices run.
  setImmediate(() => {
    if (applied.length === 4 && queue.size === 16) interleavedTurnObserved = true;
  });

  const deadline = Date.now() + 5_000;
  while (applied.length < 20 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  assert.equal(applied.length, 20);
  assert.equal(queue.size, 0);
  assert.equal(interleavedTurnObserved, true, "event-loop turns run between preference-sync slices");
});

test("preference sync queue honors wall-clock slice budget for slow storage", async () => {
  const applied: string[] = [];
  let fakeNow = 0;
  const queue = new SessionPreferenceSyncQueue(
    (sessionId) => {
      applied.push(sessionId);
      fakeNow += 5; // Each read simulates 5 ms of slow storage.
    },
    { maxSessionsPerSlice: 32, maxSliceMs: 8, now: () => fakeNow },
  );

  for (let i = 0; i < 6; i++) queue.enqueue(`s_${i}`, { artifactUploads: "manual" });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(applied.length, 2, "first slice yields once elapsed time crosses maxSliceMs");
  assert.equal(queue.size, 4);

  while (queue.size > 0) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(applied.length, 6);
});

test("flushSession applies one session ahead of the backlog and dropSession discards deleted sessions", async () => {
  const applied: Array<[string, SessionPreferenceUpdate]> = [];
  const queue = new SessionPreferenceSyncQueue((sessionId, update) => {
    applied.push([sessionId, { ...update }]);
  });

  queue.enqueue("s_1", { agentQuestions: "text" });
  queue.enqueue("s_2", { agentQuestions: "none" });
  queue.enqueue("s_3", { agentQuestions: "structured" });

  queue.flushSession("s_3");
  queue.dropSession("s_2");

  assert.deepEqual(applied, [["s_3", { agentQuestions: "structured" }]]);
  assert.equal(queue.size, 1);

  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.deepEqual(applied, [
    ["s_3", { agentQuestions: "structured" }],
    ["s_1", { agentQuestions: "text" }],
  ]);
  assert.equal(queue.size, 0);
});

test("stop followed by flushAll applies all queued preference changes and honors an optional time budget (#5219)", () => {
  const applied: string[] = [];
  const queue = new SessionPreferenceSyncQueue((sessionId) => {
    applied.push(sessionId);
  });

  for (let i = 0; i < 80; i++) {
    queue.enqueue(`s_${i}`, { agentQuestions: "text" });
  }
  queue.stop();
  queue.flushAll();

  assert.equal(applied.length, 80, "unbounded flushAll drains every received preference change");
  assert.equal(queue.size, 0);

  let fakeNow = 0;
  const boundedApplied: string[] = [];
  const boundedQueue = new SessionPreferenceSyncQueue(
    (sessionId) => {
      boundedApplied.push(sessionId);
      fakeNow += 5;
    },
    { now: () => fakeNow },
  );
  for (let i = 0; i < 10; i++) boundedQueue.enqueue(`b_${i}`, { agentQuestions: "text" });
  boundedQueue.stop();
  boundedQueue.flushAll(12);
  assert.equal(boundedApplied.length, 3, "budgeted shutdown flush stops once the wall-clock cap is crossed");
  assert.equal(boundedQueue.size, 7);

  // Priority tiers must drain strictly in order: high (live saves and active/confirmed-recovery
  // sessions) -> medium (pending orphan discovery) -> normal (stopped/archived replay backlog).
  let fakeNow2 = 0;
  const prioritizedApplied: Array<[string, SessionPreferenceUpdate, string | undefined]> = [];
  const prioritizedQueue = new SessionPreferenceSyncQueue(
    (sessionId, update, priority) => {
      prioritizedApplied.push([sessionId, { ...update }, priority]);
      fakeNow2 += 5;
    },
    {
      now: () => fakeNow2,
      getSessionPriority: (id) =>
        id === "s_resumable" ? "high" : id === "s_wsl_discovery" ? "medium" : "normal",
    },
  );
  for (let i = 0; i < 20; i++) prioritizedQueue.enqueue(`archived_${i}`, { agentQuestions: "structured" });
  // Medium-tier discovery replay is enqueued BEFORE the high-tier resumable and live-save entries.
  prioritizedQueue.enqueue("s_wsl_discovery", { agentQuestions: "text" });
  prioritizedQueue.enqueue("s_resumable", { agentQuestions: "text" });
  // Live save overwrites an entry that was already sitting near the back of the replay backlog.
  prioritizedQueue.enqueue("archived_19", { agentQuestions: "none" });
  prioritizedQueue.stop();
  // Budget for 3 entries (15 ms at 5 ms each): high entries drain before medium, which drains before backlog.
  prioritizedQueue.flushAll(15);
  assert.deepEqual(prioritizedApplied, [
    ["s_resumable", { agentQuestions: "text" }, "high"],
    ["archived_19", { agentQuestions: "none" }, "high"],
    ["s_wsl_discovery", { agentQuestions: "text" }, "medium"],
  ]);

  // Verify 3-tier priority survives the handoff from SessionPreferenceSyncQueue into SessionStore:
  // even when a medium discovery replay and an older stopped replay enter SessionStore first, a
  // coalesced live save still flushes first under a 1-write shutdown budget.
  const root = mkdtempSync(join(tmpdir(), "wollipog-pref-queue-store-"));
  try {
    const store = new SessionStore(root);
    const baseMeta = (sessionId: string) => ({
      sessionId,
      repoPath: root,
      workspaceId: "ws",
      worktreePath: null,
      agentId: "claude-code",
      agentSessionId: null,
      driver: "claude-code" as const,
      command: "claude",
      args: [],
      env: {},
      context: { kind: "native" as const },
      status: "stopped" as const,
      title: sessionId,
      config: {},
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    store.create(baseMeta("s_older_replay"));
    store.create(baseMeta("s_medium_discovery"));
    store.create(baseMeta("s_live_save"));
    // Older stopped replay and earlier medium discovery replay enter the store before the live save.
    store.patchMeta("s_older_replay", { agentQuestions: "structured" });
    store.patchMeta("s_medium_discovery", { agentQuestions: "text" }, { preferencePriority: "medium" });

    const queue = new SessionPreferenceSyncQueue((sessionId, update, priority) => {
      if (update.agentQuestions !== undefined) {
        store.patchMeta(
          sessionId,
          { agentQuestions: update.agentQuestions },
          priority === "high" || priority === "medium" ? { preferencePriority: priority } : undefined,
        );
      }
    });
    queue.enqueue("s_live_save", { agentQuestions: "structured" });
    queue.enqueue("s_live_save", { agentQuestions: "none" });
    queue.stop();
    queue.flushAll();

    // Give flushAll enough budget for exactly one synchronous write (stop after first flush).
    let flushedCount = 0;
    const origFlush = store.flush.bind(store);
    store.flush = (id: string) => {
      flushedCount++;
      origFlush(id);
    };
    const origNow = performance.now.bind(performance);
    let nowCalls = 0;
    const origDesc = Object.getOwnPropertyDescriptor(performance, "now");
    Object.defineProperty(performance, "now", {
      configurable: true,
      value: () => (++nowCalls <= 2 ? 0 : 10_000),
    });
    try {
      store.flushAll({ preferenceBudgetMs: 1 });
    } finally {
      if (origDesc) Object.defineProperty(performance, "now", origDesc);
      else Object.defineProperty(performance, "now", { configurable: true, value: origNow });
    }
    assert.equal(flushedCount, 1);
    const reopened = new SessionStore(root);
    assert.equal(reopened.readMeta("s_live_save")?.agentQuestions, "none", "promoted live save persisted ahead of medium discovery and older backlog");
    assert.equal(reopened.readMeta("s_medium_discovery")?.agentQuestions, undefined, "medium discovery replay yielded to live save under 1-write budget");
    assert.equal(reopened.readMeta("s_older_replay")?.agentQuestions, undefined, "older stopped backlog yielded to budget");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("command ordering barrier flushes queued preferences for fork_session sourceSessionId and session commands (#5219)", () => {
  const applied: Array<[string, SessionPreferenceUpdate]> = [];
  const queue = new SessionPreferenceSyncQueue((sessionId, update) => {
    applied.push([sessionId, { ...update }]);
  });

  queue.enqueue("s_source", { artifactUploads: "wollipog_automatic", agentQuestions: "text" });
  queue.enqueue("s_other", { agentQuestions: "none" });
  queue.enqueue("s_prompt", { agentQuestions: "structured" });

  flushPreferenceSyncBarrier(queue, {
    type: "fork_session",
    requestId: "req_fork",
    sourceSessionId: "s_source",
    targetSessionId: "s_target",
    turn: 1,
  } as unknown as ControlPlaneToRunner);

  assert.deepEqual(applied, [["s_source", { artifactUploads: "wollipog_automatic", agentQuestions: "text" }]]);
  assert.equal(queue.size, 2, "unrelated sessions remain queued");

  flushPreferenceSyncBarrier(queue, {
    type: "prompt_session",
    sessionId: "s_prompt",
    text: "continue",
  } as unknown as ControlPlaneToRunner);
  assert.deepEqual(applied.map(([id]) => id), ["s_source", "s_prompt"]);
  queue.stop();
});

test("shutdown reclassifies post-enqueue promotions and promotes live saves overwriting pending SessionStore writes (#5219)", () => {
  // Finding 1: A queued medium-tier session promoted to high after enqueue (e.g. WSL discovery
  // confirming orphaned work) must drain ahead of older medium-tier entries on shutdown.
  let now1 = 0;
  let wslConfirmed = false;
  const applied1: Array<[string, string | undefined]> = [];
  const q1 = new SessionPreferenceSyncQueue(
    (id, _update, priority) => {
      applied1.push([id, priority]);
      now1++;
    },
    {
      now: () => now1,
      getSessionPriority: (id) => (id === "s_wsl_confirmed" && wslConfirmed ? "high" : "medium"),
    },
  );
  q1.enqueue("s_older_medium", { agentQuestions: "text" });
  q1.enqueue("s_wsl_confirmed", { agentQuestions: "none" });
  wslConfirmed = true;
  q1.stop();
  q1.flushAll(1);
  assert.deepEqual(applied1, [["s_wsl_confirmed", "high"]]);

  // Finding 2: A live save replacing a replay value already pending in SessionStore must classify
  // as high priority in the queue and reach SessionStore ahead of eligible WSL discovery replay
  // under a 1-entry queue shutdown budget.
  const root = mkdtempSync(join(tmpdir(), "wollipog-pref-store-overwrite-"));
  try {
    const store = new SessionStore(root);
    const base = {
      repoPath: root,
      workspaceId: "ws",
      worktreePath: null,
      agentId: "claude-code",
      driver: "claude-code" as const,
      command: "claude",
      args: [],
      env: {},
      title: "test",
      config: {},
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: 0,
      createdAt: 1,
      updatedAt: 1,
      agentQuestions: "structured" as const,
    };
    store.create({
      ...base,
      sessionId: "s_saved",
      status: "stopped" as const,
      agentSessionId: null,
      context: { kind: "native" as const },
    });
    store.create({
      ...base,
      sessionId: "s_wsl_eligible",
      status: "failed" as const,
      agentSessionId: "claude-wsl-session",
      context: { kind: "wsl" as const, distro: "Ubuntu" },
    });
    // Warm cache as startup reconcile does.
    store.readMeta("s_saved");
    store.readMeta("s_wsl_eligible");

    let now2 = 0;
    const applied2: Array<[string, string | undefined]> = [];
    const q2 = new SessionPreferenceSyncQueue(
      (id, update, priority) => {
        applied2.push([id, priority]);
        if (update.agentQuestions !== undefined) {
          store.patchMeta(
            id,
            { agentQuestions: update.agentQuestions },
            priority === "high" || priority === "medium" ? { preferencePriority: priority } : undefined,
          );
        }
        now2++;
      },
      {
        now: () => now2,
        getSessionPriority: (id, update) => {
          if (store.isPreferencePriorityCached(id) || (update && store.wouldOverwritePendingPreference(id, update))) {
            return "high";
          }
          if (store.isRecoverableClaudeCached(id)) return "medium";
          return "normal";
        },
      },
    );
    // First replay for s_saved leaves the queue and stays pending in SessionStore.
    q2.enqueue("s_saved", { agentQuestions: "text" });
    q2.flushSession("s_saved");
    applied2.length = 0;
    now2 = 0;

    // Live save replaces the pending store value, followed by eligible WSL discovery replay.
    q2.enqueue("s_saved", { agentQuestions: "none" });
    q2.enqueue("s_wsl_eligible", { agentQuestions: "text" });
    q2.stop();
    q2.flushAll(1);

    assert.deepEqual(
      applied2,
      [["s_saved", "high"]],
      "live save overwriting a pending store write drains ahead of WSL medium replay",
    );
    assert.equal(store.readMeta("s_saved")?.agentQuestions, "none");

    // Flush with a 1-write budget on SessionStore: s_saved must also persist on disk first.
    let flushedCount = 0;
    const origFlush = store.flush.bind(store);
    store.flush = (id: string) => {
      flushedCount++;
      origFlush(id);
    };
    const origNow = performance.now.bind(performance);
    const origDesc = Object.getOwnPropertyDescriptor(performance, "now");
    Object.defineProperty(performance, "now", {
      configurable: true,
      value: () => (flushedCount < 1 ? 0 : 10_000),
    });
    try {
      store.flushAll({ preferenceBudgetMs: 1 });
    } finally {
      if (origDesc) Object.defineProperty(performance, "now", origDesc);
      else Object.defineProperty(performance, "now", { configurable: true, value: origNow });
    }
    const reopened = new SessionStore(root);
    assert.equal(reopened.readMeta("s_saved")?.agentQuestions, "none");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("duplicate preference matching newest pending value does not inherit priority from older in-flight fsync (#5219)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pref-dup-inflight-"));
  const store = new SessionStore(root);
  const internals = store as unknown as {
    fsyncDirectoryAsync: (path: string) => Promise<void>;
    backgroundFlushes: Map<string, Promise<void>>;
  };
  let releaseDirFsync!: () => void;
  const dirFsyncGate = new Promise<void>((resolve) => { releaseDirFsync = resolve; });
  let dirFsyncEntered!: () => void;
  const dirFsyncReached = new Promise<void>((resolve) => { dirFsyncEntered = resolve; });
  try {
    const base = {
      repoPath: root,
      workspaceId: "ws",
      worktreePath: null,
      agentId: "claude-code",
      driver: "claude-code" as const,
      command: "claude",
      args: [],
      env: {},
      title: "test",
      config: {},
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: 0,
      createdAt: 1,
      updatedAt: 1,
      agentQuestions: "structured" as const,
    };
    store.create({
      ...base,
      sessionId: "s_saved",
      status: "stopped" as const,
      agentSessionId: null,
      context: { kind: "native" as const },
    });
    store.create({
      ...base,
      sessionId: "s_wsl",
      status: "failed" as const,
      agentSessionId: "claude-wsl",
      context: { kind: "wsl" as const, distro: "Ubuntu" },
    });
    const origDirAsync = internals.fsyncDirectoryAsync.bind(store);
    internals.fsyncDirectoryAsync = async (path: string) => {
      if (path === join(root, "s_saved")) {
        dirFsyncEntered();
        await dirFsyncGate;
      }
      return origDirAsync(path);
    };

    // Older replay writes "text" and pauses at directory fsync.
    store.patchMeta("s_saved", { agentQuestions: "text" });
    await dirFsyncReached;

    // Live save writes "none" into pending while the older "text" flush still awaits directory fsync.
    store.patchMeta("s_saved", { agentQuestions: "none" }, { preferencePriority: "high" });
    assert.equal(store.wouldOverwritePendingPreference("s_saved", { agentQuestions: "none" }), false);
    assert.equal(store.wouldOverwritePendingPreference("s_saved", { agentQuestions: "structured" }), true);

    let now = 0;
    const applied: Array<[string, string | undefined]> = [];
    const queue = new SessionPreferenceSyncQueue(
      (id, update, priority) => {
        applied.push([id, priority]);
        if (update.agentQuestions !== undefined) {
          store.patchMeta(
            id,
            { agentQuestions: update.agentQuestions },
            priority === "high" || priority === "medium" ? { preferencePriority: priority } : undefined,
          );
        }
        now++;
      },
      {
        now: () => now,
        getSessionPriority: (id, update) => {
          if (store.isPreferencePriorityCached(id) || (update && store.wouldOverwritePendingPreference(id, update))) {
            return "high";
          }
          if (store.isRecoverableClaudeCached(id)) return "medium";
          return "normal";
        },
      },
    );

    // Enqueue a duplicate "none" before WSL discovery confirms orphaned work.
    queue.enqueue("s_saved", { agentQuestions: "none" });
    queue.enqueue("s_wsl", { agentQuestions: "text" });
    store.patchMeta("s_wsl", {
      orphanedWork: { pendingTaskIds: ["task-1"], markedAt: 1, reason: "process_exit" },
    });
    queue.stop();
    queue.flushAll(1);
    store.flushAll();

    assert.deepEqual(
      applied,
      [["s_wsl", "high"]],
      "duplicate matching newest pending value must not displace confirmed WSL recovery",
    );
    assert.equal(new SessionStore(root).readMeta("s_wsl")?.agentQuestions, "text");
  } finally {
    store.flushAll();
    releaseDirFsync();
    await internals.backgroundFlushes.get("s_saved");
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Prompt Suggestions value coalesces like the other preferences, keeps false, and is its own barrier exception (#5536)", () => {
  const applied: Array<[string, SessionPreferenceUpdate, string | undefined]> = [];
  const queue = new SessionPreferenceSyncQueue((sessionId, update, priority) => { applied.push([sessionId, { ...update }, priority]); });
  queue.enqueue("s_1", { agentQuestions: "text" });
  queue.enqueue("s_1", { promptSuggestions: true });
  queue.enqueue("s_1", { promptSuggestions: false });
  queue.enqueue("s_2", { promptSuggestions: false });
  flushPreferenceSyncBarrier(queue, { type: "set_session_prompt_suggestions", sessionId: "s_1", enabled: false });
  assert.deepEqual(applied, [], "a preference frame never flushes the queue it is about to join");
  flushPreferenceSyncBarrier(queue, { type: "prompt_session", sessionId: "s_1", text: "continue" } as ControlPlaneToRunner);
  flushPreferenceSyncBarrier(queue, { type: "prompt_session", sessionId: "s_2", text: "continue" } as ControlPlaneToRunner);
  assert.deepEqual(applied, [["s_1", { agentQuestions: "text", promptSuggestions: false }, "high"], ["s_2", { promptSuggestions: false }, "normal"]]);
  queue.stop();
});
