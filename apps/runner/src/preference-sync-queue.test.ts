import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionPreferenceSyncQueue, type SessionPreferenceUpdate } from "./preference-sync-queue.js";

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

test("preference sync queue yields between bounded slices so timers stay responsive", async () => {
  const applied: string[] = [];
  let timerFiredWhileDraining = false;
  const queue = new SessionPreferenceSyncQueue(
    (sessionId) => { applied.push(sessionId); },
    { maxSessionsPerSlice: 4, maxSliceMs: 1_000 },
  );

  for (let i = 0; i < 20; i++) {
    queue.enqueue(`s_${i}`, { agentQuestions: "structured" });
  }

  setTimeout(() => {
    if (applied.length > 0 && applied.length < 20) timerFiredWhileDraining = true;
  }, 0);

  const deadline = Date.now() + 5_000;
  while (applied.length < 20 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }

  assert.equal(applied.length, 20);
  assert.equal(queue.size, 0);
  assert.equal(timerFiredWhileDraining, true, "event-loop timers run between preference-sync slices");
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
