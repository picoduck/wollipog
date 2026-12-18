import assert from "node:assert/strict";
import { test } from "node:test";
import type { ControlPlaneToUi, SessionEvent, SessionView } from "@wollipog/protocol";
import { Store } from "./store.js";

// #5222: a subscription acknowledgement certifies, for each session it newly added, the latest
// persisted seq at the moment it was applied. Every later event arrives live, so a read that
// already reaches the certificate has nothing left to fetch.

const userEvent = (seq: number): SessionEvent => ({
  id: seq, sessionId: "s1", seq, ts: seq, payload: { kind: "user_message", text: String(seq), images: [] },
});
const event = (seq: number): SessionEvent => ({
  id: seq, sessionId: "s1", seq, ts: seq, payload: { kind: "agent_message", text: String(seq), final: true },
});

function message(store: Store, msg: ControlPlaneToUi): void {
  store.dispatch({ type: "msg", msg });
}

function onlineStore(capabilities: { subscriptionCoverage?: boolean } = { subscriptionCoverage: true }) {
  const store = new Store();
  store.dispatch({ type: "conn", conn: "online" });
  message(store, { type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true, currentTurnOpening: true, ...capabilities },
    runners: [], boxes: [], sessions: [{ id: "s1", eventEpoch: 2 } as SessionView, { id: "s2", eventEpoch: 0 } as SessionView] });
  store.navigate({ name: "session", id: "s1" });
  return { store, generation: store.getState().snapshotRevision };
}

function acknowledge(store: Store, revision: number, sessionIds: string[],
  coverage?: Extract<ControlPlaneToUi, { type: "session_subscriptions_applied" }>["coverage"]) {
  store.prepareSubscriptionRecovery(revision, sessionIds);
  message(store, { type: "session_subscriptions_applied", revision, sessionIds, ...(coverage ? { coverage } : {}) });
}

test("the snapshot capability and each acknowledgement's certificate are recorded per epoch", () => {
  const { store } = onlineStore();
  assert.equal(store.getState().subscriptionCoverageSupported, true);
  acknowledge(store, 1, ["s1"], [
    { sessionId: "s1", eventEpoch: 2, throughSeq: 40 },
    { sessionId: "not-accepted", eventEpoch: 0, throughSeq: 9 },
    { sessionId: "s1", eventEpoch: -1, throughSeq: 50 },
  ]);
  assert.equal(store.streamCoverageThrough("s1", 2), 40);
  assert.equal(store.streamCoverageThrough("s1", 1), undefined, "another epoch is not covered");
  assert.equal(store.getState().streamCoverage.has("not-accepted"), false);
  assert.equal(onlineStore({}).store.getState().subscriptionCoverageSupported, false);
});

test("a kept session keeps its certificate, a dropped one loses it, and an outage clears all", () => {
  const { store } = onlineStore();
  acknowledge(store, 1, ["s1"], [{ sessionId: "s1", eventEpoch: 2, throughSeq: 40 }]);
  // The control plane certifies only sessions it newly adds; s1's stream never paused.
  acknowledge(store, 2, ["s1", "s2"], [{ sessionId: "s2", eventEpoch: 0, throughSeq: 3 }]);
  assert.equal(store.streamCoverageThrough("s1", 2), 40);
  assert.equal(store.streamCoverageThrough("s2", 0), 3);
  acknowledge(store, 3, ["s2"]);
  assert.equal(store.streamCoverageThrough("s1", 2), undefined, "a dropped stream is no longer continuous");
  store.dispatch({ type: "conn", conn: "offline" });
  assert.equal(store.getState().streamCoverage.size, 0);
  store.dispatch({ type: "conn", conn: "online" });
  assert.equal(store.streamCoverageThrough("s2", 0), undefined, "a reconnect needs a new certificate");
});

test("an acknowledgement for a superseded revision does not certify anything", () => {
  const { store } = onlineStore();
  store.prepareSubscriptionRecovery(1, ["s1"]);
  store.prepareSubscriptionRecovery(2, ["s1"]);
  message(store, { type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
    coverage: [{ sessionId: "s1", eventEpoch: 2, throughSeq: 40 }] });
  assert.equal(store.streamCoverageThrough("s1", 2), undefined);
});

test("a complete opening read before the certificate reports exactly the range it missed", () => {
  const { store, generation } = onlineStore();
  store.beginEventHistoryLoad("s1", 2, -1, generation);
  // The opening was served while the tail was 12; the subscription was applied at 15.
  assert.equal(store.loadTurnStartWindow("s1", { events: [userEvent(10), event(11), event(12)], eventEpoch: 2,
    turnStartSeq: 10, nextAfter: 12, tailSeq: 12, hasMoreLater: false, hasMoreOlder: true, turnAligned: true,
    cacheComplete: true }, -1, generation), true);
  acknowledge(store, 1, ["s1"], [{ sessionId: "s1", eventEpoch: 2, throughSeq: 15 }]);
  store.beginEventHistoryLoad("s1", 2, 1, generation);
  assert.equal(store.loadTurnStartWindow("s1", { events: [userEvent(10), event(11), event(12)], eventEpoch: 2,
    turnStartSeq: 10, nextAfter: 12, tailSeq: 12, hasMoreLater: false, hasMoreOlder: true, turnAligned: true,
    cacheComplete: true }, 1, generation), true);
  assert.equal(store.streamCoverageGapAfter("s1", 2), 12, "13 through 15 reached neither the read nor the stream");
  store.loadEvents("s1", [event(13), event(14), event(15)], 2, 1, true, generation);
  assert.equal(store.streamCoverageGapAfter("s1", 2), null);
  assert.deepEqual(store.getState().events.get("s1")!.map((row) => row.seq), [10, 11, 12, 13, 14, 15]);
});

test("a provisional opening that already reaches the certificate needs no acknowledged read", () => {
  const { store, generation } = onlineStore();
  store.beginEventHistoryLoad("s1", 2, -1, generation);
  assert.equal(store.loadTurnStartWindow("s1", { events: [userEvent(10), event(11), event(12)], eventEpoch: 2,
    turnStartSeq: 10, nextAfter: 12, tailSeq: 12, hasMoreLater: false, hasMoreOlder: true, turnAligned: true,
    cacheComplete: true }, -1, generation), true);
  acknowledge(store, 1, ["s1"], [{ sessionId: "s1", eventEpoch: 2, throughSeq: 12 }]);
  const after = store.recoveryReadAfter("s1", 2, generation);
  assert.equal(after, 12, "the provisional window's proven tail");
  assert.ok(after >= store.streamCoverageThrough("s1", 2)!, "and it reaches the certificate");
  // Settling with an empty forward page is what the skipped read would have returned.
  store.beginEventHistoryLoad("s1", 2, 1, generation);
  store.loadEvents("s1", [], 2, 1, true, generation);
  assert.equal(store.recoveryAfter("s1"), 12);
  assert.equal(store.getState().eventHistory.get("s1")!.refreshing, false);
  assert.equal(store.getState().eventWindows.get("s1")!.hasOlder, true, "Load Earlier Activity stays reachable");
  // A later live event continues from the certificate.
  message(store, { type: "session_event", event: event(13) });
  assert.deepEqual(store.getState().events.get("s1")!.map((row) => row.seq), [10, 11, 12, 13]);
});

test("without a certificate nothing is reported covered", () => {
  const { store, generation } = onlineStore({});
  store.beginEventHistoryLoad("s1", 2, -1, generation);
  store.loadTurnStartWindow("s1", { events: [userEvent(10)], eventEpoch: 2, turnStartSeq: 10, nextAfter: 10,
    tailSeq: 10, hasMoreLater: false, hasMoreOlder: false, turnAligned: true, cacheComplete: true }, -1, generation);
  acknowledge(store, 1, ["s1"]);
  assert.equal(store.streamCoverageThrough("s1", 2), undefined);
  assert.equal(store.streamCoverageGapAfter("s1", 2), null);
});
