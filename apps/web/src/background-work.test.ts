import assert from "node:assert/strict";
import { test } from "node:test";
import type { BackgroundDeliveryView, ManagedBackgroundJobView } from "@wollipog/protocol";
import { backgroundJobLabel, backgroundJobShortId, blockedDeliveryStopTarget } from "./background-job-stop.js";
import {
  backgroundJobFacts,
  backgroundJobGroupBadge,
  backgroundJobGroupCounts,
  backgroundJobGroupStatus,
  backgroundJobResultSentence,
  backgroundJobRowSentence,
  backgroundNotificationStage,
  backgroundTurnLabel,
  groupBackgroundHistory,
  inBackgroundTurn,
} from "./background-work.js";

const MINUTE = 60_000;
const NOW = 100 * MINUTE;
const job = (overrides: Partial<ManagedBackgroundJobView> = {}): ManagedBackgroundJobView => ({
  id: "job-shell-a1f3c9",
  parentTurnId: "turn-1",
  launchType: "shell",
  registeredAt: NOW - 10 * MINUTE,
  lastObservedAt: NOW - MINUTE,
  sourcePresent: true,
  ...overrides,
});
const finished = (overrides: Partial<ManagedBackgroundJobView> = {}) => job({
  terminalStatus: "completed", terminalObservedAt: NOW - 5 * MINUTE, continuationRequired: true, ...overrides,
});

test("a job's name is its kind and a six-character suffix of its id, wherever it is shown (#2858)", () => {
  assert.equal(backgroundJobLabel(job()), "Shell Job a1f3c9");
  assert.equal(backgroundJobLabel(job({ id: "x-7be210", launchType: "monitor" })), "Monitor Job 7be210");
  // A short id is hashed rather than shown cut or padded.
  assert.equal(backgroundJobLabel(job({ id: "abc", launchType: "unknown" })), "Background Job 47e90b");
  // The Session Status popover's Stop Job names the job the same way (#2275).
  const target = blockedDeliveryStopTarget({
    driver: "claude-code", backgroundWorkTracking: "managed", backgroundWorkState: "running",
    backgroundJobs: [finished({ id: "agent-04d2e1", launchType: "agent" }), job({ id: "monitor-7be210", launchType: "monitor" })],
  }, { parentTurnId: "turn-1", watchdogState: "continuation_blocked", unfinishedSiblingJobs: 1 }, 999, true);
  assert.deepEqual(target, { jobId: "monitor-7be210", jobLabel: "Monitor Job 7be210" });
});

test("a job's suffix never cuts a word: a readable id is hashed, a random-looking one is kept (#2858)", () => {
  const monitor = job({ id: "job-monitor", launchType: "monitor" });
  const shell = job({ id: "session-tools-job-2" });
  const random = job({ id: "job-shell-a1f3c9" });
  assert.match(backgroundJobShortId(monitor), /^[0-9a-f]{6}$/);
  assert.match(backgroundJobShortId(shell), /^[0-9a-f]{6}$/);
  assert.notEqual(backgroundJobLabel(monitor), "Monitor Job onitor");
  assert.notEqual(backgroundJobLabel(shell), "Shell Job -job-2");
  assert.equal(backgroundJobLabel(random), "Shell Job a1f3c9");
  // The same id always gets the same name.
  assert.equal(backgroundJobLabel(job({ id: "job-monitor", launchType: "monitor" })), backgroundJobLabel(monitor));
  // Six letters with no digit read as a word, so they are hashed too; digits alone stay.
  assert.match(backgroundJobShortId(job({ id: "x-monitor" })), /^[0-9a-f]{6}$/);
  assert.notEqual(backgroundJobShortId(job({ id: "x-monitor" })), "onitor");
  assert.equal(backgroundJobShortId(job({ id: "job-123456" })), "123456");
  // Different ids never share a name, including near neighbours a hash must still separate.
  const ids = ["job-monitor", "session-tools-job-2", "job-shell-a1f3c9", "session-tools-job-1",
    "session-tools-job-3", "job-1", "job-2", "monitor", "abc", "x-7be210"];
  const suffixes = ids.map((id) => backgroundJobShortId(job({ id })));
  assert.equal(new Set(suffixes).size, ids.length);
});

test("a turn is named by the transcript's number, never its place in the list (#2858)", () => {
  assert.equal(backgroundTurnLabel("turn-4", { eventId: 40, turn: 4 }), "Turn 4");
  assert.equal(backgroundTurnLabel("turn-4", undefined), "Earlier Turn");
  assert.equal(backgroundTurnLabel("unknown", { eventId: 40, turn: 4 }), "Unknown Turn");
  assert.match(backgroundTurnLabel("turn-4", { eventId: 40, startedAt: NOW }), /^Turn at \d{1,2}:\d{2}/u);
});

test("a notice's title names the same turn after \"in\" (#2871)", () => {
  assert.equal(inBackgroundTurn("turn-4", { eventId: 40, turn: 4 }), "in Turn 4");
  assert.equal(inBackgroundTurn("turn-4", undefined), "in an Earlier Turn");
  assert.equal(inBackgroundTurn("unknown", { eventId: 40, turn: 4 }), "in an Unknown Turn");
  assert.match(inBackgroundTurn("turn-4", { eventId: 40, startedAt: NOW }), /^in the Turn at \d{1,2}:\d{2}/u);
  assert.equal(inBackgroundTurn("turn-4", { eventId: 40 }), "in an Earlier Turn");
});

test("a group's status: waiting, some finished, returning, returned, missing, unverified (#2858)", () => {
  const status = (jobs: ManagedBackgroundJobView[], deliveries: BackgroundDeliveryView[] = [], truncated = false) =>
    backgroundJobGroupBadge(backgroundJobGroupStatus(groupBackgroundHistory(jobs, deliveries)[0]!, truncated));
  const read = (meta: ReturnType<typeof status>) => [meta.label, meta.tone];
  assert.deepEqual(read(status([job()])), ["Waiting for 1 Job", "info"]);
  assert.deepEqual(read(status([job(), job({ id: "b" })])), ["Waiting for 2 Jobs", "info"]);
  assert.deepEqual(read(status([finished(), job({ id: "b" })])), ["1 of 2 Finished", "neutral"]);
  assert.deepEqual(read(status([finished()], [{ parentTurnId: "turn-1", jobCount: 1, terminalCount: 1, acceptedAt: NOW }])),
    ["Follow-Up Pending", "neutral"]);
  assert.deepEqual(read(status([finished({ assistantResultPersistedAt: NOW })])), ["Result Returned", "success"]);
  assert.deepEqual(read(status([finished()], [{ parentTurnId: "turn-1", jobCount: 1, terminalCount: 1, acceptedAt: NOW,
    missingResultAt: NOW }])), ["Result Missing", "warning"]);
  assert.deepEqual(read(status([finished()], [{ parentTurnId: "turn-1", jobCount: 1, terminalCount: 1, acceptedAt: NOW,
    missingResultAt: NOW, missingResultAcknowledgedAt: NOW }])), ["Missing Result Acknowledged", "neutral"]);
  assert.deepEqual(read(status([finished()], [], true)), ["Unverified", "neutral"], "a bounded list cannot prove the turn is done");
  assert.deepEqual(read(status([job({ parentTurnId: "unknown" })])), ["Unverified", "neutral"]);
  assert.equal(status([finished(), job({ id: "b" })]).pulse, false, "a group's inline status never pulses");
});

test("unknown turns stay separate groups, and groups list the most recent turn first (#2858)", () => {
  const groups = groupBackgroundHistory([
    job({ id: "a", parentTurnId: "unknown", registeredAt: 1 }),
    job({ id: "b", parentTurnId: "unknown", registeredAt: 2 }),
    job({ id: "c", parentTurnId: "turn-2", registeredAt: 3 }),
  ], []);
  assert.deepEqual(groups.map((group) => group.jobs.map((entry) => entry.id)), [["c"], ["b"], ["a"]]);
});

test("a row's sentence and the page's Result say where the job's result is, in the person's words (#2858)", () => {
  assert.equal(backgroundJobRowSentence(job(), "running", 0, NOW), "Started 10m ago");
  assert.equal(backgroundJobRowSentence(job(), "unverified", 0, NOW), "Last seen 1m ago");
  assert.equal(backgroundJobRowSentence(finished(), "completed", 1, NOW), "Result waits for the other job");
  assert.equal(backgroundJobRowSentence(finished(), "completed", 2, NOW), "Result waits for 2 other jobs");
  assert.equal(backgroundJobRowSentence(finished({ continuationQueuedAt: NOW }), "completed", 0, NOW), "Awaiting follow-up");
  assert.equal(backgroundJobRowSentence(finished({ assistantResultPersistedAt: NOW - 50 * MINUTE }), "completed", 0, NOW),
    "Result returned 50m ago");
  assert.equal(backgroundJobRowSentence(finished({ continuationMissingResultAt: NOW }), "completed", 0, NOW), "Result never arrived");
  assert.equal(backgroundJobRowSentence(finished({ continuationRequired: false }), "killed", 1, NOW), "Finished 5m ago");

  assert.equal(backgroundJobResultSentence(job(), "running", 0, NOW), "Returns to this conversation when the job finishes");
  assert.equal(backgroundJobResultSentence(job(), "lost", 0, NOW), "Can't return to this conversation, because the job was lost");
  assert.equal(backgroundJobResultSentence(finished(), "completed", 2, NOW),
    "Returns to this conversation when the other 2 jobs finish");
  assert.equal(backgroundJobResultSentence(finished({ assistantResultPersistedAt: NOW - MINUTE }), "completed", 0, NOW),
    "Returned to this conversation 1m ago");
  assert.equal(backgroundJobResultSentence(finished({ continuationMissingResultAt: NOW }), "completed", 0, NOW),
    "Never reached this conversation");
  for (const sentence of [
    backgroundJobRowSentence(finished({ continuationAcceptedAt: NOW }), "completed", 0, NOW),
    backgroundJobResultSentence(finished({ continuationSubmittedAt: NOW }), "completed", 0, NOW),
  ]) assert.doesNotMatch(sentence, /continuation|terminal|submitted|accepted|in flight/iu);
});

test("the notification fact reads how far the push got (#2858)", () => {
  const delivery = (notifications: BackgroundDeliveryView["notifications"], queued = true): BackgroundDeliveryView => ({
    parentTurnId: "turn-1", jobCount: 1, terminalCount: 1, ...(queued ? { notificationQueuedAt: NOW } : {}),
    ...(notifications ? { notifications } : {}),
  });
  assert.equal(backgroundNotificationStage([delivery(undefined, false)]), null);
  assert.equal(backgroundNotificationStage([delivery(undefined)]), "Queued");
  const receipt = { deliveryId: "d", endpointKey: "e", state: "service_accepted" as const, attemptCount: 1 };
  assert.equal(backgroundNotificationStage([delivery([{ ...receipt, serviceAcceptedAt: NOW }])]), "Sent");
  assert.equal(backgroundNotificationStage([delivery([{ ...receipt, shownAt: NOW }])]), "Shown");
  assert.equal(backgroundNotificationStage([delivery([{ ...receipt, clickedAt: NOW }])]), "Opened");
});

test("a blocked receipt's unfinished siblings hold the turn even when the bounded list leaves them out (#2858)", () => {
  const listed = Array.from({ length: 3 }, (_, index) => finished({ id: `listed-${index}` }));
  const blocked: BackgroundDeliveryView = {
    parentTurnId: "turn-1", jobCount: 3, terminalCount: 3, watchdogState: "continuation_blocked", unfinishedSiblingJobs: 1,
  };
  const group = groupBackgroundHistory(listed, [blocked])[0]!;
  const counts = backgroundJobGroupCounts(group, true);
  assert.deepEqual(counts, { total: 4, finished: 3, partial: true });
  assert.equal(backgroundJobGroupBadge(backgroundJobGroupStatus(group, true)).label, "3 of 4 Finished");
  const unfinishedSiblings = counts.total - counts.finished;
  assert.equal(backgroundJobRowSentence(listed[0]!, "completed", unfinishedSiblings, NOW), "Result waits for the other job");
  assert.equal(backgroundJobResultSentence(listed[0]!, "completed", unfinishedSiblings, NOW),
    "Returns to this conversation when the other job finishes");
});


test("exhausted delivery wording supersedes stale Awaiting follow-up until acceptance", () => {
  const item = finished({ continuationId: "continuation", continuationSubmittedAt: NOW });
  const delivery: BackgroundDeliveryView = { continuationId: "continuation", parentTurnId: item.parentTurnId,
    jobCount: 1, terminalCount: 1, retryExhaustedAt: NOW, watchdogState: "capacity_retry_exhausted" };
  assert.equal(backgroundJobRowSentence(item, "completed", 0, NOW, [delivery]), "Result return stopped");
  assert.equal(backgroundJobResultSentence(item, "completed", 0, NOW, [delivery]), "Automatic capacity retries ended before this result was accepted");
  assert.equal(backgroundJobRowSentence(item, "completed", 0, NOW, [{ ...delivery, retryExhaustionAcknowledgedAt: NOW }]), "Result return stopped");
  assert.equal(backgroundJobRowSentence(item, "completed", 0, NOW, [{ ...delivery, acceptedAt: NOW }]), "Awaiting follow-up");
  assert.equal(backgroundJobRowSentence(item, "completed", 0, NOW, [{ ...delivery, continuationId: "unrelated" }]), "Awaiting follow-up");
});

test("a job's duration ticks only while it runs, and otherwise ends at its finish or when it was last seen (#5151)", () => {
  const counts = { total: 1, finished: 0 };
  const read = (item: ManagedBackgroundJobView, state: Parameters<typeof backgroundJobFacts>[1], now = NOW) => {
    const { running, duration } = backgroundJobFacts(item, state, counts, now);
    return [running, duration];
  };
  assert.deepEqual(read(job(), "running"), [true, "10m 0s"]);
  assert.deepEqual(read(job(), "running", NOW + MINUTE), [true, "11m 0s"], "it follows the caller's clock");
  assert.deepEqual(read(finished(), "completed"), [false, "5m 0s"]);
  assert.deepEqual(read(finished(), "completed", NOW + MINUTE), [false, "5m 0s"], "a finished job's no longer moves");
  assert.deepEqual(read(finished({ terminalObservedAt: undefined }), "failed"), [false, "9m 0s"]);
  assert.deepEqual(read(job(), "lost"), [false, "9m 0s"]);
  assert.deepEqual(read(job(), "unverified"), [false, "9m 0s"]);
  assert.deepEqual(read(job({ terminalObservedAt: NOW - 5 * MINUTE }), "running"), [true, "5m 0s"],
    "a recorded finish ends the duration even before its status arrives");
  assert.deepEqual(read(finished({ registeredAt: NOW }), "completed"), [false, "0ms"], "never negative");
  assert.deepEqual(read(job({ lastObservedAt: Number.NaN }), "lost"), [false, ""], "blank where it can't be measured");
});

test("a job's unfinished siblings are its turn's unfinished jobs without itself (#5151)", () => {
  const siblings = (item: ManagedBackgroundJobView, total: number, done: number) =>
    backgroundJobFacts(item, item.terminalStatus ?? "running", { total, finished: done }, NOW).unfinishedSiblings;
  assert.equal(siblings(finished(), 3, 1), 2, "a finished job is not among the unfinished");
  assert.equal(siblings(job(), 3, 1), 1, "an unfinished job is, so it leaves itself out");
  assert.equal(siblings(job(), 1, 0), 0);
  assert.equal(siblings(finished(), 1, 1), 0);
  assert.equal(siblings(job(), 2, 2), 0, "never negative, even where receipts count every job finished");
});
