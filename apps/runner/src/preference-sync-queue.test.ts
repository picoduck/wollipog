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

  // A live Settings save overwriting a queued replay entry near the back of the queue, as well as
  // an active/resumable priority session, must both drain ahead of the archived backlog on shutdown.
  let fakeNow2 = 0;
  const prioritizedApplied: Array<[string, SessionPreferenceUpdate]> = [];
  const prioritizedQueue = new SessionPreferenceSyncQueue(
    (sessionId, update) => {
      prioritizedApplied.push([sessionId, { ...update }]);
      fakeNow2 += 5;
    },
    {
      now: () => fakeNow2,
      isPrioritySession: (id) => id === "s_resumable",
    },
  );
  for (let i = 0; i < 20; i++) prioritizedQueue.enqueue(`archived_${i}`, { agentQuestions: "structured" });
  prioritizedQueue.enqueue("s_resumable", { agentQuestions: "text" });
  // Live save overwrites an entry that was already sitting near the back of the replay backlog.
  prioritizedQueue.enqueue("archived_19", { agentQuestions: "none" });
  prioritizedQueue.stop();
  // Only enough budget for 2 entries (10 ms at 5 ms each): both priority entries must win.
  prioritizedQueue.flushAll(10);
  assert.deepEqual(prioritizedApplied, [
    ["s_resumable", { agentQuestions: "text" }],
    ["archived_19", { agentQuestions: "none" }],
  ]);

  // Verify live-save priority survives the handoff from SessionPreferenceSyncQueue into SessionStore:
  // an older stopped replay already in SessionStore must not starve a coalesced live save.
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
    store.create(baseMeta("s_live_save"));
    // Older stopped replay enters the store first (without priority).
    store.patchMeta("s_older_replay", { agentQuestions: "structured" });

    const queue = new SessionPreferenceSyncQueue((sessionId, update, prioritized) => {
      if (update.agentQuestions !== undefined) {
        store.patchMeta(
          sessionId,
          { agentQuestions: update.agentQuestions },
          prioritized ? { priorityPreference: true } : undefined,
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
    assert.equal(reopened.readMeta("s_live_save")?.agentQuestions, "none", "promoted live save persisted ahead of older backlog");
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
