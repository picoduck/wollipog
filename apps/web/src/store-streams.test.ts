import assert from "node:assert/strict";
import { test } from "node:test";
import type { ControlPlaneToUi, SessionEvent, SessionHistoryHandoff, SessionReminderView, SessionView, SteeringAttemptView } from "@wollipog/protocol";
import { isPartialHistory, Store } from "./store.js";
import { shouldReadOpeningWindow } from "./history-recovery.js";
import { ACTIVITY_BUCKET_MS, activitySeries } from "./activity.js";

const session = (id: string, eventEpoch = 0): SessionView => ({ id, eventEpoch } as SessionView);
const event = (sessionId: string, seq: number): SessionEvent => ({
  id: seq,
  sessionId,
  seq,
  ts: seq,
  payload: { kind: "agent_message", text: `${sessionId}:${seq}` },
});
const userEvent = (sessionId: string, seq: number): SessionEvent => ({
  id: seq,
  sessionId,
  seq,
  ts: seq,
  payload: { kind: "user_message", text: `${sessionId}:${seq}`, images: [] },
});
/** A read of an old epoch's whole log, seqs 1..8. Without a window only a log read from its start
 * proves contiguity, so this is what gives the frozen cursor its nonzero old-epoch tail (#1728). */
const oldEpochHistory = (): SessionEvent[] => Array.from({ length: 8 }, (_, index) => event("s1", index + 1));

function message(store: Store, msg: ControlPlaneToUi, now?: number): void {
  store.dispatch({ type: "msg", msg, now });
}

test("live trims prefer a turn boundary, preserve in-flight scrollback and reject detached recovery prefixes", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  const rows = Array.from({ length: 2_100 }, (_, index) =>
    index === 900 ? userEvent("s1", 901) : event("s1", index + 1));
  store.loadEvents("s1", rows.slice(100, 200), 0, -1, true, store.getState().snapshotRevision, true);
  assert.ok(store.beginOlderEventsLoad("s1", 101));
  for (const row of rows.slice(200)) message(store, { type: "session_event", event: row });
  assert.equal(store.eventWindowBase("s1"), 101);
  store.loadOlderEvents("s1", rows.slice(0, 100), false, 101);
  assert.deepEqual(store.getState().events.get("s1"), rows);
  message(store, { type: "session_event", event: event("s1", 2_101) });
  assert.equal(store.eventWindowBase("s1"), 901);
  assert.equal(store.getState().eventWindows.get("s1")?.turnAligned, true);
  store.loadEvents("s1", rows.slice(200, 400), 0, -1);
  assert.equal(store.getState().events.get("s1")![0]?.seq, 901);
  assert.equal(store.getState().events.get("s1")!.at(-1)?.seq, 2_101);
});

function emptyOpeningRace(rows: SessionEvent[], complete = true) {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  for (const row of rows) message(store, { type: "session_event", event: row });
  assert.equal(store.loadTurnStartWindow("s1", { events: [], eventEpoch: 0, turnStartSeq: 0,
    nextAfter: 0, tailSeq: 0, hasMoreLater: false, hasMoreOlder: false, cacheComplete: complete }, -1), true);
  assert.deepEqual(store.getState().events.get("s1"), []);
  return { store, fence: store.getState().eventWindows.get("s1")!.laterGap!.fence };
}

test("a turn-start prefix keeps its unread remainder and live traffic outside the reader", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  const generation = store.getState().snapshotRevision;
  store.beginEventHistoryLoad("s1", 0, -1, generation);
  assert.equal(store.loadTurnStartWindow("s1", {
    events: [userEvent("s1", 501), event("s1", 502)], eventEpoch: 0, turnStartSeq: 501,
    tailSeq: 3_001, nextAfter: 502, hasMoreLater: true, hasMoreOlder: true, turnAligned: true, cacheComplete: true,
  }, -1, generation), true);
  const state = store.getState();
  assert.equal(state.eventHistory.get("s1")!.everComplete, false);
  assert.equal(state.eventHistory.get("s1")!.refreshing, false, "interactive with an explicit later range");
  assert.equal(state.eventWindows.get("s1")!.complete, false);
  assert.equal(isPartialHistory(state.eventWindows.get("s1")), true);
  message(store, { type: "session_event", event: event("s1", 3_002) });
  assert.deepEqual(store.getState().events.get("s1")!.map(row => row.seq), [501, 502]);
  const request = store.beginLaterEventsLoad("s1")!;
  assert.equal(request.after, 502);
  assert.equal(store.loadLaterEvents(request, { events: [event("s1", 503)], eventEpoch: 0,
    nextAfter: 503, hasMoreCached: true, cacheComplete: true }), true);
  assert.deepEqual(store.getState().events.get("s1")!.map(row => row.seq), [501, 502, 503]);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap!.afterSeq, 503);
  assert.equal(store.getState().eventHistory.get("s1")!.everComplete, false);
});

test("a turn-start remainder becomes complete only after its contiguous final page", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  assert.equal(store.loadTurnStartWindow("s1", { events: [userEvent("s1", 10), event("s1", 11)],
    eventEpoch: 0, turnStartSeq: 10, nextAfter: 11, tailSeq: 13, hasMoreLater: true,
    hasMoreOlder: true, cacheComplete: true }, -1), true);
  const request = store.beginLaterEventsLoad("s1")!;
  assert.equal(store.loadLaterEvents(request, { events: [event("s1", 12), event("s1", 13)],
    eventEpoch: 0, nextAfter: 13, hasMoreCached: false, cacheComplete: true }), true);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap, undefined);
  assert.equal(store.getState().eventWindows.get("s1")!.complete, true);
  assert.equal(store.getState().eventHistory.get("s1")!.everComplete, true);
  assert.equal(store.getState().eventWindows.get("s1")!.openingStartSeq, 10);
  assert.equal(store.getState().events.get("s1")![0]!.payload.kind, "user_message");
});

test("turn-start openings reject stale generations, sparse payloads and foreign sessions", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1", 2)] });
  const generation = store.getState().snapshotRevision;
  store.beginEventHistoryLoad("s1", 2, -1, generation);
  const page = { events: [userEvent("s1", 10), event("s1", 11)], eventEpoch: 2,
    turnStartSeq: 10, tailSeq: 20, nextAfter: 11, hasMoreLater: true, hasMoreOlder: true, cacheComplete: true };
  assert.equal(store.loadTurnStartWindow("s1", page, -1, generation - 1), false);
  assert.equal(store.loadTurnStartWindow("s1", { ...page, eventEpoch: 1 }, -1, generation), false);
  assert.equal(store.loadTurnStartWindow("s1", { ...page, events: [userEvent("s1", 10), event("s1", 12)] }, -1, generation), false);
  assert.equal(store.loadTurnStartWindow("s1", { ...page, events: [userEvent("other", 10)] }, -1, generation), false);
  assert.equal(store.getState().eventWindows.has("s1"), false);
});

test("jumping from a turn-start opening preserves live rows after the HTTP tail", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  store.loadTurnStartWindow("s1", { events: [userEvent("s1", 10)], eventEpoch: 0,
    turnStartSeq: 10, nextAfter: 10, tailSeq: 1_000, hasMoreLater: true, hasMoreOlder: true, cacheComplete: true }, -1);
  for (let seq = 1_001; seq <= 1_003; seq++) message(store, { type: "session_event", event: event("s1", seq) });
  const fence = store.getState().eventWindows.get("s1")!.laterGap!.fence;
  assert.equal(store.deferEventTail(fence, Array.from({ length: 200 }, (_, i) => event("s1", 802 + i)), true, true), true);
  assert.equal(store.promoteDeferredEventTail(fence), true);
  assert.deepEqual(store.getState().events.get("s1")!.slice(-3).map(row => row.seq), [1_001, 1_002, 1_003]);
});

test("a prompt window keeps live rows staged, and a late acknowledgement reads on from its end (#8)", () => {
  const store = new Store({ name: "session", id: "s1" });
  store.dispatch({ type: "conn", conn: "online" });
  message(store, { type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")] });
  const generation = store.getState().snapshotRevision;
  const acknowledge = (revision: number) => message(store, {
    type: "session_subscriptions_applied", revision, sessionIds: ["s1"] });
  store.prepareSubscriptionRecovery(1, ["s1"]);
  acknowledge(1);
  store.beginEventHistoryLoad("s1", 0, 1, generation);
  store.loadEvents("s1", Array.from({ length: 200 }, (_, i) => event("s1", 801 + i)), 0, 1, true, generation, true);
  assert.equal(store.recoveryAfter("s1"), 1_000);

  const page = { events: Array.from({ length: 200 }, (_, i) => i ? event("s1", 101 + i) : userEvent("s1", 101)),
    eventEpoch: 0, turnStartSeq: 101, nextAfter: 300, tailSeq: 1_000, hasMoreLater: true, hasMoreOlder: true, cacheComplete: true };
  assert.equal(store.loadPromptWindow("s1", { ...page, events: [], turnStartSeq: 0, nextAfter: 0 }, 1, generation), false,
    "a window without its prompt is refused");
  assert.equal(store.loadPromptWindow("s1", page, 1, generation), true);
  let window = store.getState().eventWindows.get("s1")!;
  assert.deepEqual([window.promptWindow, window.complete, window.baseSeq], [true, false, 101]);
  assert.deepEqual([window.laterGap?.afterSeq, window.laterGap?.tailSeq], [300, 1_000]);
  assert.equal(store.recoveryAfter("s1"), 300, "a retry reads on from the window, not from the tail it replaced");

  message(store, { type: "session_event", event: event("s1", 1_001) });
  assert.equal(store.getState().events.get("s1")!.at(-1)!.seq, 300, "a live row never lands under a distant prompt");

  // The tail that was on screen is kept, so returning to it needs no read.
  assert.equal(store.promoteDeferredEventTail(window.laterGap!.fence), true);
  window = store.getState().eventWindows.get("s1")!;
  assert.deepEqual([window.baseSeq, window.complete, window.laterGap], [801, true, undefined]);
  assert.equal(store.getState().events.get("s1")!.at(-1)!.seq, 1_001);

  // A subscription requested while the tail was on screen, and acknowledged after the jump.
  store.prepareSubscriptionRecovery(2, ["s1"]);
  assert.equal(store.loadPromptWindow("s1", page, 1, generation), true);
  acknowledge(2);
  assert.equal(store.recoveryAfter("s1"), 300);
});

/** A targeted reader at the tail (801..1000), and pages for prompts above it. */
function promptWindowReader() {
  const store = new Store({ name: "session", id: "s1" });
  const connect = (revision: number) => {
    store.dispatch({ type: "conn", conn: "online" });
    message(store, { type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
      runners: [], boxes: [], sessions: [session("s1")] });
    store.prepareSubscriptionRecovery(revision, ["s1"]);
    message(store, { type: "session_subscriptions_applied", revision, sessionIds: ["s1"] });
  };
  const rows = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, i) => event("s1", first + i));
  const page = (first: number, last: number, tailSeq: number) => ({
    events: [userEvent("s1", first), ...rows(first + 1, last)], eventEpoch: 0, turnStartSeq: first, nextAfter: last,
    tailSeq, hasMoreLater: tailSeq > last, hasMoreOlder: first > 1, cacheComplete: true });
  connect(1);
  store.beginEventHistoryLoad("s1", 0, 1);
  store.loadEvents("s1", rows(801, 1_000), 0, 1, true, store.getState().snapshotRevision, true);
  return { store, connect, rows, page,
    live: (seq: number) => message(store, { type: "session_event", event: event("s1", seq) }),
    seqs: () => store.getState().events.get("s1")!.map((row) => row.seq),
    window: () => store.getState().eventWindows.get("s1")! };
}
const consecutive = (seqs: number[]) => seqs.every((seq, index) => index === 0 || seq === seqs[index - 1]! + 1);

test("a prompt window at the end of an incomplete cache still leads to what follows (#8)", () => {
  const { store, live, page, seqs, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", { ...page(901, 1_000, 1_000), cacheComplete: false }, 1));
  live(1_001);
  assert.equal(seqs().at(-1), 1_000, "a row that may not continue the cache is not shown yet");
  let request = store.beginLaterEventsLoad("s1");
  assert.ok(request, "later activity can be read");
  assert.ok(store.loadLaterEvents(request, { events: [], eventEpoch: 0, nextAfter: 1_000, hasMoreCached: false, cacheComplete: false }));
  assert.deepEqual([seqs().at(-1), window().complete], [1_001, false], "the staged row continues the cache after all");
  request = store.beginLaterEventsLoad("s1")!;
  assert.ok(store.loadLaterEvents(request, { events: [], eventEpoch: 0, nextAfter: 1_001, hasMoreCached: false, cacheComplete: true }));
  assert.deepEqual([window().complete, window().laterGap], [true, undefined]);
  live(1_002);
  assert.equal(seqs().at(-1), 1_002);
});

test("a later page with more behind it never ends a prompt window, even past the tail it knew of (#8)", () => {
  const { store, rows, page, seqs, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", { ...page(901, 1_000, 1_000), cacheComplete: false }, 1));
  let request = store.beginLaterEventsLoad("s1")!;
  assert.ok(store.loadLaterEvents(request, { events: rows(1_001, 1_200), eventEpoch: 0, nextAfter: 1_200, hasMoreCached: true, cacheComplete: true }));
  assert.equal(window().complete, false);
  assert.ok(window().laterGap!.tailSeq > 1_200, "rows past this page are known to exist");
  request = store.beginLaterEventsLoad("s1")!;
  assert.equal(request.after, 1_200);
  assert.ok(store.loadLaterEvents(request, { events: rows(1_201, 1_250), eventEpoch: 0, nextAfter: 1_250, hasMoreCached: false, cacheComplete: true }));
  assert.deepEqual([seqs().at(-1), window().complete, window().laterGap], [1_250, true, undefined]);
});

test("a staged row past a full page does not prove that nothing is stored behind it (#8)", () => {
  const { store, rows, live, page, seqs, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", { ...page(901, 1_000, 1_000), cacheComplete: false }, 1));
  let request = store.beginLaterEventsLoad("s1")!;
  live(1_201);
  assert.ok(store.loadLaterEvents(request, { events: rows(1_001, 1_200), eventEpoch: 0, nextAfter: 1_200, tailSeq: 1_250, hasMoreCached: true, cacheComplete: true }));
  assert.deepEqual([seqs().at(-1), window().complete], [1_201, false]);
  live(1_251);
  assert.equal(seqs().at(-1), 1_201, "a live row never lands past the rows still to be read");
  request = store.beginLaterEventsLoad("s1")!;
  assert.equal(request.after, 1_201);
  assert.ok(store.loadLaterEvents(request, { events: rows(1_202, 1_250), eventEpoch: 0, nextAfter: 1_250, tailSeq: 1_251, hasMoreCached: true, cacheComplete: true }));
  assert.ok(consecutive(seqs()));
  assert.deepEqual([seqs().at(-1), window().complete, window().laterGap], [1_251, true, undefined]);
});

for (const tailSeq of [1_150, undefined]) {
  test(`a page of a complete cache with more behind it leaves the rest reachable (${tailSeq ? "a named" : "no"} tail, #8)`, () => {
    const { store, rows, page, seqs, window } = promptWindowReader();
    // Stored after the jump's own read, and not delivered live yet.
    assert.ok(store.loadPromptWindow("s1", page(701, 900, 1_000), 1));
    assert.ok(store.loadLaterEvents(store.beginLaterEventsLoad("s1")!, { events: rows(901, 1_100), eventEpoch: 0,
      nextAfter: 1_100, hasMoreCached: true, cacheComplete: true, tailSeq }));
    assert.deepEqual([seqs().at(-1), window().complete, window().laterGap?.tailSeq], [1_100, false, tailSeq ?? 1_101]);
    const request = store.beginLaterEventsLoad("s1")!;
    assert.equal(request.after, 1_100);
    assert.ok(store.loadLaterEvents(request, { events: rows(1_101, 1_150), eventEpoch: 0,
      nextAfter: 1_150, hasMoreCached: false, cacheComplete: true, tailSeq }));
    assert.deepEqual([seqs().at(-1), window().complete, window().laterGap], [1_150, true, undefined]);
  });
}

test("a staged row past a page of a complete cache ends the window only at the stored tail (#8)", () => {
  for (const [tailSeq, complete] of [[1_101, true], [1_150, false]] as const) {
    const { store, rows, live, page, seqs, window } = promptWindowReader();
    assert.ok(store.loadPromptWindow("s1", page(701, 900, 1_000), 1));
    const request = store.beginLaterEventsLoad("s1")!;
    live(1_101);
    assert.ok(store.loadLaterEvents(request, { events: rows(901, 1_100), eventEpoch: 0,
      nextAfter: 1_100, hasMoreCached: true, cacheComplete: true, tailSeq }));
    assert.deepEqual([seqs().at(-1), window().complete], [1_101, complete]);
  }
});

test("the staged tail of an incomplete cache ends the window where the session ends (#8)", () => {
  const { store, rows, page, seqs, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", { ...page(501, 700, 1_000), cacheComplete: false }, 1));
  assert.ok(store.loadLaterEvents(store.beginLaterEventsLoad("s1")!, { events: rows(701, 900), eventEpoch: 0,
    nextAfter: 900, tailSeq: 1_000, hasMoreCached: true, cacheComplete: true }));
  assert.deepEqual([seqs().at(-1), window().complete, window().laterGap], [1_000, true, undefined]);
});

test("a tail read before the subscription is read again on the way back to the latest message (#8)", () => {
  const { store, rows, live, page, seqs, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", page(101, 300, 1_000), 1));
  // 1,001 to 1,050 are stored before the new subscription, and so delivered to nobody.
  store.prepareSubscriptionRecovery(2, ["s1"]);
  message(store, { type: "session_subscriptions_applied", revision: 2, sessionIds: ["s1"] });
  const fence = store.beginEventHistoryLoad("s1", 0, 2)!;
  assert.equal(store.promoteDeferredEventTail(fence), false, "the staged rows may end before the subscription began");
  assert.ok(store.deferEventTail(fence, rows(851, 1_050), true, true));
  assert.ok(store.promoteDeferredEventTail(fence));
  live(1_051);
  assert.ok(consecutive(seqs()));
  assert.deepEqual([seqs().at(-1), window().complete], [1_051, true]);
});

test("a tail carried across a reconnect does not prove where the session ends (#8)", () => {
  const { store, rows, page, seqs, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", page(701, 900, 1_000), 1));
  // 300 more rows were stored before the new subscription, and its recovery has not answered yet.
  store.prepareSubscriptionRecovery(2, ["s1"]);
  message(store, { type: "session_subscriptions_applied", revision: 2, sessionIds: ["s1"] });
  store.beginEventHistoryLoad("s1", 0, 2);
  const request = store.beginLaterEventsLoad("s1")!;
  assert.ok(store.loadLaterEvents(request, { events: rows(901, 1_100), eventEpoch: 0, nextAfter: 1_100, hasMoreCached: true, cacheComplete: true }));
  assert.deepEqual([seqs().at(-1), window().complete], [1_100, false]);
  assert.ok(store.deferEventTail(window().laterGap!.fence, rows(1_101, 1_300), true, true), "the recovery still applies");
  assert.deepEqual([seqs().at(-1), window().complete], [1_300, true]);
  assert.ok(consecutive(seqs()));
});

test("live rows staged beside one prompt window are kept by the next (#8)", () => {
  const { store, live, page, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", page(101, 300, 1_000), 1));
  live(1_001);
  live(1_002);
  // Read before those two rows arrived, so its own tail does not mention them.
  assert.ok(store.loadPromptWindow("s1", page(900, 1_000, 1_000), 1));
  assert.deepEqual([window().complete, window().laterGap?.afterSeq, window().laterGap?.tailSeq], [false, 1_000, 1_002]);
  live(1_003);
  const request = store.beginLaterEventsLoad("s1")!;
  assert.ok(store.loadLaterEvents(request, { events: [event("s1", 1_001)], eventEpoch: 0, nextAfter: 1_001,
    hasMoreCached: false, cacheComplete: true }));
  assert.deepEqual(store.getState().events.get("s1")!.slice(-4).map((row) => row.seq), [1_000, 1_001, 1_002, 1_003]);
  assert.deepEqual([window().complete, window().laterGap], [true, undefined]);
});

test("a live row never lands under an unfinished prompt window, whoever owns its recovery (#8)", () => {
  const { store, connect, rows, live, page, seqs, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", page(1, 200, 5_000), 1));
  store.dispatch({ type: "conn", conn: "offline" });
  connect(2);
  live(5_001);
  assert.equal(seqs().at(-1), 200, "before the recovery begins");
  const generation = store.getState().snapshotRevision;
  store.beginEventHistoryLoad("s1", 0, 2, generation);
  let fence = store.beginEventGapRecovery("s1", 0, 2, generation, () => true)!;
  live(5_002);
  store.finishEventGapRecovery(fence);
  assert.equal(seqs().at(-1), 200, "a recovery that ends without the tail");
  assert.ok(store.getState().eventHistory.get("s1")!.error, "says that newer activity is missing");

  store.beginEventHistoryLoad("s1", 0, 2, generation);
  fence = store.beginEventGapRecovery("s1", 0, 2, generation, () => true)!;
  assert.equal(store.deferEventTail(fence, rows(4_803, 5_002), true, true), true);
  assert.deepEqual([window().laterGap?.afterSeq, window().laterGap?.tailSeq], [200, 5_002]);
  assert.ok(consecutive(seqs()));
});

test("replacing the subscription hands a prompt window's staged tail to the next recovery (#8)", () => {
  const { store, live, rows, page, window } = promptWindowReader();
  assert.ok(store.loadPromptWindow("s1", page(101, 300, 1_000), 1));
  const first = window().laterGap!.fence;
  store.cancelEventGapRecovery(first);
  assert.ok(window().laterGap, "still says that later activity is not loaded");
  live(1_001);
  store.prepareSubscriptionRecovery(2, ["s1"]);
  message(store, { type: "session_subscriptions_applied", revision: 2, sessionIds: ["s1"] });
  store.beginEventHistoryLoad("s1", 0, 2);
  const next = window().laterGap!;
  assert.notEqual(next.fence, first);
  assert.equal(next.tailSeq, 1_001);
  assert.ok(store.deferEventTail(next.fence, rows(802, 1_001), true, true));
  assert.ok(store.promoteDeferredEventTail(next.fence));
  assert.equal(store.getState().events.get("s1")!.at(-1)!.seq, 1_001);
});

test("an overlapping jump tail completes a short turn without a stale gap", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  store.loadTurnStartWindow("s1", { events: Array.from({ length: 200 }, (_, i) => event("s1", 10 + i)),
    eventEpoch: 0, turnStartSeq: 10, nextAfter: 209, tailSeq: 309, hasMoreLater: true,
    hasMoreOlder: true, cacheComplete: true }, -1);
  const fence = store.getState().eventWindows.get("s1")!.laterGap!.fence;
  assert.equal(store.deferEventTail(fence, Array.from({ length: 200 }, (_, i) => event("s1", 110 + i)), true, true), true);
  assert.equal(store.getState().events.get("s1")!.at(-1)!.seq, 309);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap, undefined);
  assert.equal(store.getState().eventWindows.get("s1")!.complete, true);
  assert.equal(store.getState().eventHistory.get("s1")!.error, null);
  assert.equal(store.isEventGapRecoveryCurrent(fence), false);
});

test("an incomplete turn-start cache needs an authoritative terminal page", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  store.loadTurnStartWindow("s1", { events: [userEvent("s1", 10)], eventEpoch: 0,
    turnStartSeq: 10, nextAfter: 10, tailSeq: 11, hasMoreLater: true, hasMoreOlder: true,
    cacheComplete: false }, -1);
  assert.equal(store.loadLaterEvents(store.beginLaterEventsLoad("s1")!, {
    events: [event("s1", 11)], eventEpoch: 0, nextAfter: 11, hasMoreCached: false, cacheComplete: false,
  }), true);
  assert.equal(store.getState().eventHistory.get("s1")!.everComplete, false);
  assert.ok(store.getState().eventWindows.get("s1")!.laterGap);
  assert.equal(store.loadLaterEvents(store.beginLaterEventsLoad("s1")!, {
    events: [], eventEpoch: 0, nextAfter: 11, hasMoreCached: false, cacheComplete: true,
  }), true);
  assert.equal(store.getState().eventHistory.get("s1")!.everComplete, true);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap, undefined);
});

test("an acknowledged opening preserves reader-driven pages and staged live frames", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  const opening = { events: [userEvent("s1", 10)], eventEpoch: 0, turnStartSeq: 10,
    nextAfter: 10, tailSeq: 12, hasMoreLater: true, hasMoreOlder: true, cacheComplete: true };
  store.loadTurnStartWindow("s1", opening, -1);
  store.loadLaterEvents(store.beginLaterEventsLoad("s1")!, { events: [event("s1", 11)],
    eventEpoch: 0, nextAfter: 11, hasMoreCached: true, cacheComplete: true });
  message(store, { type: "session_event", event: event("s1", 13) });
  store.beginEventHistoryLoad("s1", 0, 1);
  assert.equal(store.loadTurnStartWindow("s1", opening, 1), true);
  assert.deepEqual(store.getState().events.get("s1")!.map(row => row.seq), [10, 11]);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap!.tailSeq, 13);
  store.loadLaterEvents(store.beginLaterEventsLoad("s1")!, { events: [event("s1", 12)],
    eventEpoch: 0, nextAfter: 12, hasMoreCached: false, cacheComplete: true });
  assert.deepEqual(store.getState().events.get("s1")!.map(row => row.seq), [10, 11, 12, 13]);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap, undefined);
});

test("reusing an opening preserves explicitly loaded earlier rows and their boundary", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  const opening = { events: [userEvent("s1", 10)], eventEpoch: 0, turnStartSeq: 10,
    nextAfter: 10, tailSeq: 1_000, hasMoreLater: true, hasMoreOlder: true, cacheComplete: true };
  store.loadTurnStartWindow("s1", opening, -1);
  store.beginOlderEventsLoad("s1", 10);
  store.loadOlderEvents("s1", Array.from({ length: 9 }, (_, i) => event("s1", i + 1)), false, 10);
  store.beginEventHistoryLoad("s1", 0, 1);
  assert.equal(store.loadTurnStartWindow("s1", opening, 1), true);
  assert.deepEqual(store.getState().events.get("s1")!.map(row => row.seq), Array.from({ length: 10 }, (_, i) => i + 1));
  assert.equal(store.getState().eventWindows.get("s1")!.baseSeq, 1);
  assert.equal(store.getState().eventWindows.get("s1")!.hasOlder, false);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap!.afterSeq, 10);
  assert.equal(store.getState().eventWindows.get("s1")!.openingStartSeq, 10);
});

test("an empty opening keeps a racing distant live frame behind an explicit gap", () => {
  const store = new Store({ name: "session", id: "s1" });
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.beginEventHistoryLoad("s1", 0, -1);
  message(store, { type: "session_event", event: event("s1", 5) });
  assert.equal(store.loadTurnStartWindow("s1", { events: [], eventEpoch: 0, turnStartSeq: 0,
    nextAfter: 0, tailSeq: 0, hasMoreLater: false, hasMoreOlder: false, cacheComplete: true }, -1), true);
  assert.deepEqual(store.getState().events.get("s1"), []);
  assert.equal(store.getState().eventWindows.get("s1")!.complete, false);
  assert.equal(store.getState().eventWindows.get("s1")!.laterGap!.tailSeq, 5);
  assert.equal(store.beginLaterEventsLoad("s1")!.after, 0);
});

for (const recovery of ["live", "http", "later"] as const) {
  test(`an empty opening recovers a contiguous racing prompt through ${recovery}`, () => {
    const rows = [userEvent("s1", 1), event("s1", 2), event("s1", 3)];
    const { store, fence } = emptyOpeningRace(rows);
    if (recovery === "live") assert.equal(store.promoteDeferredEventTail(fence), true);
    else if (recovery === "http") assert.equal(store.deferEventTail(fence, rows, true, false), true);
    else {
      const request = store.beginLaterEventsLoad("s1")!;
      assert.equal(request.after, 0);
      assert.equal(store.loadLaterEvents(request, { events: rows, eventEpoch: 0, nextAfter: 3,
        hasMoreCached: false, cacheComplete: true }), true);
    }
    assert.deepEqual(store.getState().events.get("s1"), rows);
    assert.equal(store.getState().eventWindows.get("s1")!.laterGap, undefined);
    assert.equal(store.getState().eventWindows.get("s1")!.complete, true);
    assert.equal(store.getState().eventHistory.get("s1")!.everComplete, true);
    assert.equal(store.getState().eventWindows.get("s1")!.openingStartSeq, 0);
    const next = event("s1", 4);
    message(store, { type: "session_event", event: next });
    message(store, { type: "session_event", event: rows[1]! });
    assert.deepEqual(store.getState().events.get("s1"), [...rows, next],
      "following must resume after recovery without privately deferring subsequent live frames");
  });
}

test("an empty opening's live proof retains all later frames and deduplicates redelivery", () => {
  const rows = [userEvent("s1", 1), event("s1", 2), event("s1", 3), event("s1", 4)];
  const { store, fence } = emptyOpeningRace(rows.slice(0, 3));
  message(store, { type: "session_event", event: rows[1]! });
  message(store, { type: "session_event", event: rows[3]! });
  assert.equal(store.promoteDeferredEventTail(fence), true);
  assert.deepEqual(store.getState().events.get("s1"), rows);
  assert.equal(store.getState().eventWindows.get("s1")!.hasOlder, false);
});

for (const rows of [[userEvent("s1", 1), event("s1", 3)], [event("s1", 2), event("s1", 3)]]) {
  test(`an empty opening refuses sparse live proof ${rows.map(row => row.seq)}`, () => {
    const { store, fence } = emptyOpeningRace(rows);
    assert.equal(store.promoteDeferredEventTail(fence), false);
    assert.equal(store.deferEventTail(fence, [userEvent("s1", 1), event("s1", 3)], true, false), false);
    assert.deepEqual(store.getState().events.get("s1"), []);
    assert.equal(store.getState().eventWindows.get("s1")!.complete, false);
  });
}

test("an incomplete empty opening cannot certify its racing live tail", () => {
  const rows = [userEvent("s1", 1), event("s1", 2), event("s1", 3)];
  const { store, fence } = emptyOpeningRace(rows, false);
  assert.equal(store.promoteDeferredEventTail(fence), false);
  assert.equal(store.deferEventTail(fence, rows, false, false), false);
  assert.deepEqual(store.getState().events.get("s1"), []);
  assert.equal(store.getState().eventHistory.get("s1")!.everComplete, false);
});

for (const invalidation of ["epoch", "generation", "revision", "authorization"] as const) {
  test(`an empty opening refuses tail recovery after ${invalidation} changes`, () => {
    const rows = [userEvent("s1", 1), event("s1", 2), event("s1", 3)];
    const { store, fence } = emptyOpeningRace(rows);
    if (invalidation === "epoch") message(store, { type: "session_events_reset", sessionId: "s1", eventEpoch: 1, events: [] });
    else if (invalidation === "revision") store.beginEventHistoryLoad("s1", 0, 1);
    else message(store, { type: "snapshot", runners: [], boxes: [],
      sessions: invalidation === "authorization" ? [] : [session("s1")] });
    const state = store.getState();
    assert.equal(store.promoteDeferredEventTail(fence), false);
    assert.equal(store.deferEventTail(fence, rows, true, false), false);
    assert.equal(store.getState(), state, "refused recovery cannot publish rows or completion");
  });
}

test("a recreated reminder replaces a stale higher revision from the prior reminder id", () => {
  const store = new Store();
  const reminder = (reminderId: string, revision: number): SessionReminderView => ({
    reminderId, sessionId: "s1", scheduledFor: revision, timeZone: "UTC",
    originalExpression: "test", wakePolicy: "until_activity", state: "pending",
    revision, createdAt: 1, updatedAt: revision,
  });
  message(store, { type: "session_reminder_upsert", userId: "user", reminder: reminder("old", 3) });
  message(store, { type: "session_reminder_upsert", userId: "user", reminder: reminder("new", 1) });
  assert.equal(store.getState().reminders.get("s1")?.reminderId, "new");
  message(store, { type: "session_reminder_upsert", userId: "user", reminder: reminder("new", 1) });
  assert.equal(store.getState().reminders.get("s1")?.revision, 1);
});

test("session upserts retain and clear the projected interruption queue hold", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1")]
  });
  message(store, {
    type: "session_upsert",
    session: { ...session("s1"), queued: [{ id: "prompt-b", text: "B" }], queueHeld: true },
  });
  assert.equal(store.getState().sessions.get("s1")?.queueHeld, true);
  assert.deepEqual(store.getState().sessions.get("s1")?.queued, [{ id: "prompt-b", text: "B" }]);

  message(store, {
    type: "session_upsert",
    session: { ...session("s1"), queued: [{ id: "prompt-b", text: "B" }] },
  });
  assert.equal(store.getState().sessions.get("s1")?.queueHeld, undefined);
});

test("a session upsert without command permissions keeps the last ones this client received (#1843)", () => {
  const store = new Store();
  const refused = {
    stop: { allowed: false as const, reason: "Your Viewer role is read-only." },
    restart: { allowed: false as const, reason: "Your Viewer role is read-only." },
    stopBackgroundJob: { allowed: false as const, reason: "Your Viewer role is read-only." },
  };
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [{ ...session("s1"), commandPermissions: refused }]
  });
  // A mutation's response reaches the store as an upsert without the requester's permissions.
  message(store, { type: "session_upsert", session: { ...session("s1"), status: "stopped" } });
  assert.equal(store.getState().sessions.get("s1")?.status, "stopped");
  assert.deepEqual(store.getState().sessions.get("s1")?.commandPermissions, refused);

  const allowed = { stop: { allowed: true as const }, restart: { allowed: true as const }, stopBackgroundJob: { allowed: true as const } };
  message(store, { type: "session_upsert", session: { ...session("s1"), commandPermissions: allowed } });
  assert.deepEqual(store.getState().sessions.get("s1")?.commandPermissions, allowed, "a fresh verdict replaces the last one");

  message(store, { type: "session_upsert", session: session("s2") });
  assert.equal(store.getState().sessions.get("s2")?.commandPermissions, undefined,
    "a control plane that never sends permissions leaves them absent");
});

test("unscoped mutations preserve viewer acknowledgments and fresh scoped reads replace them", () => {
  const store = new Store();
  const facts = { version: 1 as const, humanActions: [], meaningfulAt: 1,
    result: { revision: "first", at: 1, owner: "human" as const }, acknowledgedRevision: "first" };
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [{ ...session("s1"), attention: facts }] });
  const { acknowledgedRevision: _, ...shared } = facts;
  message(store, { type: "session_upsert", session: { ...session("s1"), attention: shared } });
  assert.equal(store.getState().sessions.get("s1")?.attention?.acknowledgedRevision, "first");
  message(store, { type: "session_upsert", session: { ...session("s1"), attention: { ...shared,
    result: { revision: "second", at: 2, owner: "human" } } } });
  assert.equal(store.getState().sessions.get("s1")?.attention?.acknowledgedRevision, "first");
  message(store, { type: "session_upsert", session: { ...session("s1"), attention: { ...facts, acknowledgedRevision: null } } });
  assert.equal(store.getState().sessions.get("s1")?.attention?.acknowledgedRevision, null);
});

test("late result and acknowledgment responses cannot replace newer live follow-up facts", () => {
  const store = new Store();
  const facts = { version: 1 as const, revision: 1, humanActions: [], meaningfulAt: 1,
    result: { revision: "first", at: 1, owner: "human" as const }, acknowledgedRevision: "first", acknowledgmentRevision: 1 };
  store.loadSession({ ...session("s1"), attention: facts });
  store.loadSession({ ...session("s1"), attention: { ...facts, revision: 2,
    result: { revision: "second", at: 1, owner: "human" } } });
  store.loadSession({ ...session("s1"), attention: facts });
  assert.equal(store.getSession("s1")?.attention?.result?.revision, "second", "equal timestamps and event cursors do not defeat the fence");
  store.loadSession({ ...session("s1"), attention: { ...facts, revision: 2,
    result: { revision: "second", at: 1, owner: "human" }, acknowledgedRevision: "second", acknowledgmentRevision: 2 } });
  store.loadSession({ ...session("s1"), attention: { ...facts, revision: 3,
    result: { revision: "second", at: 1, owner: "human" }, acknowledgedRevision: null, acknowledgmentRevision: 0 } });
  assert.equal(store.getSession("s1")?.attention?.acknowledgedRevision, "second");
  assert.equal(store.getSession("s1")?.attention?.revision, 3);
});

test("authoritative snapshots replace durable steering receipts and queue reservation state without duplication", () => {
  const store = new Store();
  const pending: SteeringAttemptView = {
    submissionId: "submission-1",
    turnId: "turn-1",
    source: "queued",
    sourceQueueId: "queue-1",
    text: "Steer the active turn",
    state: "pending",
    createdAt: 1,
    updatedAt: 1,
  };
  message(store, {
    type: "snapshot",
    runners: [],
    boxes: [],
    sessions: [{
      ...session("s1"),
      queued: [{ id: "queue-1", text: pending.text, steerable: true, steeringState: "promoting" }],
      steeringAttempts: [pending],
    }],
  });

  const accepted: SteeringAttemptView = { ...pending, state: "accepted", reason: "accepted", updatedAt: 2 };
  message(store, {
    type: "session_upsert",
    session: { ...session("s1"), queued: [], steeringAttempts: [accepted] },
  });
  assert.deepEqual(store.getState().sessions.get("s1")?.steeringAttempts, [accepted]);
  message(store, {
    type: "snapshot",
    runners: [],
    boxes: [],
    sessions: [{ ...session("s1"), queued: [], steeringAttempts: [accepted] }],
  });
  assert.deepEqual(store.getState().sessions.get("s1")?.steeringAttempts, [accepted]);

  const uncertain: SteeringAttemptView = {
    ...pending,
    state: "uncertain",
    reason: "transport_uncertain",
    updatedAt: 3,
  };
  const replacement: SessionView = {
    ...session("s1"),
    queued: [{ id: "queue-1", text: pending.text, steerable: false, steeringState: "uncertain" }],
    steeringAttempts: [uncertain],
  };
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [replacement]
  });
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [replacement]
  });

  assert.deepEqual(store.getState().sessions.get("s1")?.steeringAttempts, [uncertain]);
  assert.deepEqual(store.getState().sessions.get("s1")?.queued, replacement.queued);

  const resolutionPending: SteeringAttemptView = {
    ...uncertain,
    resolution: { action: "queue_again", state: "pending" },
    updatedAt: 4,
  };
  message(store, {
    type: "snapshot",
    runners: [],
    boxes: [],
    sessions: [{ ...replacement, steeringAttempts: [resolutionPending] }],
  });
  assert.deepEqual(store.getState().sessions.get("s1")?.steeringAttempts, [resolutionPending]);

  const resolutionApplied: SteeringAttemptView = {
    ...resolutionPending,
    resolution: { action: "queue_again", state: "applied", queuedPromptId: "queue-1" },
    updatedAt: 5,
  };
  message(store, {
    type: "snapshot",
    runners: [],
    boxes: [],
    sessions: [{ ...replacement, steeringAttempts: [resolutionApplied] }],
  });
  assert.deepEqual(store.getState().sessions.get("s1")?.steeringAttempts, [resolutionApplied]);

  message(store, {
    type: "snapshot",
    runners: [],
    boxes: [],
    sessions: [{ ...session("s1"), queued: [] }],
  });
  assert.equal(store.getState().sessions.get("s1")?.steeringAttempts, undefined);
});

test("subscription capabilities and applied acknowledgement form a reconnect recovery epoch", () => {
  const store = new Store();
  store.dispatch({ type: "conn", conn: "connecting" });
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: []
  });
  assert.equal(store.getState().streamSubscriptions.mode, "targeted");
  assert.equal(store.getState().streamSubscriptions.appliedRevision, 0);

  store.prepareSubscriptionRecovery(2, ["s2", "s1"]);
  message(store, {
    type: "session_subscriptions_applied",
    revision: 2,
    sessionIds: ["s2", "s1"],
  });
  assert.deepEqual(store.getState().streamSubscriptions, {
    mode: "targeted", requestedRevision: 2, appliedRevision: 2,
    sessionIds: ["s2", "s1"],
  });
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["stale"],
  });
  assert.equal(store.getState().streamSubscriptions.appliedRevision, 2, "stale ack cannot regress selection");

  store.dispatch({ type: "conn", conn: "offline" });
  assert.deepEqual(store.getState().streamSubscriptions, {
    mode: "unknown", requestedRevision: 0, appliedRevision: 0, sessionIds: [],
  });

  const legacy = new Store();
  message(legacy, { type: "snapshot", runners: [], boxes: [], sessions: [] });
  assert.deepEqual(legacy.getState().streamSubscriptions, {
    mode: "legacy", requestedRevision: 0, appliedRevision: 0, sessionIds: [],
  }, "an old control plane without capability metadata keeps immediate legacy recovery");
});

test("targeted recovery keeps the pre-subscription cursor when a newer live event wins the ack race", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", Array.from({ length: 10 }, (_, i) => event("s1", i + 1)));

  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  store.beginEventHistoryLoad("s1", 0, 1);
  message(store, { type: "session_event", event: event("s1", 21) });

  assert.equal(store.eventHighWater("s1"), 21);
  assert.equal(store.recoveryAfter("s1"), 10, "live delivery cannot skip outage events 11-20");
  store.loadEvents("s1", Array.from({ length: 11 }, (_, i) => event("s1", i + 11)), 0, 1);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq),
    Array.from({ length: 21 }, (_, i) => i + 1));
  assert.equal(store.recoveryAfter("s1"), 21, "a completed recovery is consumed for later upserts");
});

test("bounded recovery consumes its frozen cursor only after the final contiguous page", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", Array.from({ length: 5 }, (_, i) => event("s1", i + 1)));
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  store.beginEventHistoryLoad("s1", 0, 1);
  message(store, { type: "session_event", event: event("s1", 9) });

  store.loadEvents("s1", [event("s1", 6), event("s1", 7)], 0, 1, false);
  assert.equal(store.recoveryAfter("s1"), 5, "an intermediate page cannot consume the frozen cursor");
  store.loadEvents("s1", [event("s1", 8)], 0, 1, true);
  assert.equal(store.recoveryAfter("s1"), 9, "the final page drains the now-contiguous live tail");
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq),
    Array.from({ length: 9 }, (_, i) => i + 1));
});

test("REST and WebSocket copies deduplicate by per-session sequence rather than SQLite id", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const live = { ...event("s1", 1), id: 100 };
  const retried = { ...event("s1", 1), id: 200 };
  message(store, { type: "session_event", event: live });
  store.loadEvents("s1", [retried]);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => [entry.seq, entry.id]), [[1, 200]]);
});

test("a legacy reconnect discards its bounded cache because older snapshots cannot signal resets", () => {
  const store = new Store();
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  store.navigate({ name: "session", id: "s1" });
  const oldGeneration = store.getState().snapshotRevision;
  store.loadEvents("s1", [event("s1", 100)], 0, 0, true, oldGeneration);

  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1")] });
  assert.equal(store.getState().streamSubscriptions.mode, "legacy");
  assert.equal(store.getState().events.has("s1"), false);
  assert.equal(store.getState().eventHistory.has("s1"), false,
    "discarding populated legacy cache also discards its authoritative-complete marker");
  store.loadEvents("s1", [event("s1", 101)], 0, 0, true, oldGeneration);
  assert.equal(store.getState().events.has("s1"), false,
    "a late page from the previous snapshot generation cannot repopulate discarded legacy cache");
  assert.equal(store.recoveryAfter("s1"), 0, "legacy recovery restarts at zero to cover a missed reset");
  store.loadEvents("s1", [event("s1", 1)], 0, 0);
  assert.equal(store.recoveryAfter("s1"), 1, "successful legacy recovery advances the next cursor");
});

test("a legacy reconnect can preserve a previously authoritative empty transcript while refreshing", () => {
  const store = new Store();
  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1", 2)] });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", [], 2, 0, true);

  message(store, { type: "snapshot", runners: [], boxes: [], sessions: [session("s1", 2)] });
  assert.equal(store.getState().events.has("s1"), false);
  assert.equal(store.getState().eventHistory.get("s1")?.everComplete, true);
  assert.equal(store.getState().eventHistory.get("s1")?.refreshing, true);
});

test("a reconnect snapshot invalidates cursors and stale history from an older event epoch", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", oldEpochHistory(), 0);

  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 1)]
  });
  assert.equal(store.getState().events.has("s1"), false, "old-generation timeline is dropped");
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  assert.equal(store.recoveryAfter("s1"), 0, "the replacement log is recovered from its beginning");

  store.loadEvents("s1", [event("s1", 9)], 0);
  assert.equal(store.getState().events.has("s1"), false, "late old-generation response is ignored");
  store.loadEvents("s1", [event("s1", 1)], 1);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [1]);
});

test("a mid-connection reset invalidates the frozen recovery cursor from the old epoch", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", oldEpochHistory(), 0);

  // Freeze a targeted recovery cursor above zero for the OLD epoch's sequence space.
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  assert.equal(store.recoveryAfter("s1"), 8, "the frozen cursor tracks the old epoch's tail");

  // A runner history-epoch change replaces the log wholesale under a new epoch.
  message(store, { type: "session_events_reset", sessionId: "s1", eventEpoch: 1, events: [] });
  assert.equal(store.recoveryAfter("s1"), 0,
    "the stale old-epoch cursor is dropped so recovery reads the opening tail window");
  assert.equal(
    shouldReadOpeningWindow({
      recoveryAfter: store.recoveryAfter("s1"),
      hasSavedReadingPosition: false,
    }),
    true,
    "SessionDetail takes the opening tail-window path rather than a forward gap-fill",
  );

  // The new epoch actually has events (seq 1..3). The opening tail-window read re-hydrates them
  // instead of collapsing to an authoritative Empty the way a forward page above stale seq 8 would.
  store.loadEvents("s1", [event("s1", 1), event("s1", 2), event("s1", 3)], 1, 1, true, undefined, false);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [1, 2, 3],
    "the replacement log re-hydrates from its opening window");
  assert.notEqual(store.getState().events.get("s1")?.length ?? 0, 0,
    "a session that should re-hydrate is never left as an authoritative empty transcript");
});

test("a reset re-epochs a non-relevant (off-view) session and still drops its frozen cursor", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", oldEpochHistory(), 0);
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  assert.equal(store.recoveryAfter("s1"), 8, "the frozen cursor tracks the old epoch's tail");

  // Navigate to the Board: s1 stops being relevant but stays subscribed, and pruneViewStreams does
  // not touch streamRecoveryCursors, so the frozen cursor survives off-view.
  store.navigate({ name: "board" });
  assert.equal(store.recoveryAfter("s1"), 8, "the frozen cursor survives navigating off-view");

  // A history-epoch reset arrives while s1 is non-relevant (the early-return branch).
  message(store, { type: "session_events_reset", sessionId: "s1", eventEpoch: 1, events: [] });
  assert.equal(store.getState().sessions.get("s1")?.eventEpoch, 1,
    "the non-relevant branch still adopts the new epoch");
  assert.equal(store.recoveryAfter("s1"), 0,
    "the stale old-epoch cursor is dropped even on the non-relevant reset path (issue #78)");

  // Reopening now reads the opening tail-window rather than paging above stale seq 8.
  store.navigate({ name: "session", id: "s1" });
  assert.equal(
    shouldReadOpeningWindow({
      recoveryAfter: store.recoveryAfter("s1"),
      hasSavedReadingPosition: false,
    }),
    true,
    "SessionDetail takes the opening tail-window path after reopening the re-epoched session",
  );
});

test("a pending pre-ack recovery cursor is cleared when a reset re-epochs the session", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", oldEpochHistory(), 0);

  // A subscription is requested but not yet acknowledged: the stale cursor lives in the pending set.
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, { type: "session_events_reset", sessionId: "s1", eventEpoch: 1, events: [] });
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  assert.equal(store.recoveryAfter("s1"), 0,
    "a stale cursor cannot be republished from the pending set after the ack lands");
});

test("a session_upsert epoch bump invalidates the frozen recovery cursor", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", oldEpochHistory(), 0);
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  assert.equal(store.recoveryAfter("s1"), 8);

  message(store, { type: "session_upsert", session: session("s1", 1) });
  assert.equal(store.recoveryAfter("s1"), 0,
    "adopting a new epoch via upsert drops the old epoch's frozen cursor");
});

test("a reset carries its epoch even when a coalesced session upsert is delivered later", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", oldEpochHistory(), 0);

  message(store, { type: "session_events_reset", sessionId: "s1", eventEpoch: 1, events: [event("s1", 1)] });
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [1]);
  assert.equal(store.getState().eventEpochs.get("s1"), 1);
  store.loadEvents("s1", [event("s1", 9)], 0);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [1],
    "an in-flight old-generation response is rejected before the metadata upsert arrives");
  message(store, { type: "session_upsert", session: session("s1", 1) });
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [1],
    "late metadata for the same generation must retain the replacement timeline");
});

test("removing the active session releases their retained streams", () => {
  const sessionStore = new Store();
  message(sessionStore, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1")]
  });
  sessionStore.navigate({ name: "session", id: "s1" });
  sessionStore.loadEvents("s1", [event("s1", 1)]);
  message(sessionStore, {
    type: "shell_output", sessionId: "s1", shellId: "shell-1", stream: "stdout", data: "tail",
  });
  message(sessionStore, { type: "session_removed", sessionId: "s1" });
  assert.equal(sessionStore.getState().events.size, 0);
  assert.equal(sessionStore.getState().shellOutput.size, 0);

});

test("unselected busy session events update heartbeat activity without retaining transcripts", () => {
  const store = new Store({ name: "inbox" });
  const busy = {
    ...session("busy"), status: "running", archived: false, updatedAt: 1, lastEventAt: null,
  } as SessionView;
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true },
    runners: [], boxes: [], sessions: [busy]
  });
  const pulse = { ...event("busy", 1), ts: 5 * ACTIVITY_BUCKET_MS };
  message(store, { type: "session_event", event: pulse });

  assert.equal(store.getState().events.has("busy"), false, "heartbeat-only subscriptions stay lightweight");
  assert.equal(activitySeries(store.getState().activity.get("busy"), pulse.ts).at(-1), 1);

  store.setInboxSelection("busy");
  message(store, { type: "session_event", event: { ...event("busy", 2), ts: pulse.ts + 1 } });
  assert.equal(store.getState().events.get("busy")?.length, 1, "the selected preview still retains its raw timeline");
  assert.equal(activitySeries(store.getState().activity.get("busy"), pulse.ts).at(-1), 2);
});

test("activity lifecycle survives same-epoch snapshots and resets or removes authoritatively", () => {
  const store = new Store({ name: "board" });
  const busy = {
    ...session("busy", 2), status: "running", archived: false,
    updatedAt: ACTIVITY_BUCKET_MS, lastEventAt: 12 * ACTIVITY_BUCKET_MS,
  } as SessionView;
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true },
    runners: [], boxes: [], sessions: [busy]
  });
  const seeded = store.getState().activity.get("busy");
  assert.equal(activitySeries(seeded, busy.lastEventAt!).at(-1), 1, "snapshot lastEventAt seeds one pulse");

  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true },
    runners: [], boxes: [], sessions: [busy]
  });
  assert.equal(activitySeries(store.getState().activity.get("busy"), busy.lastEventAt!).at(-1), 1,
    "reconnect metadata does not duplicate an already-observed timestamp");

  const replacement = { ...event("busy", 1), ts: 8 * ACTIVITY_BUCKET_MS };
  message(store, { type: "session_events_reset", sessionId: "busy", eventEpoch: 3, events: [replacement] });
  assert.equal(store.getState().events.has("busy"), false, "a nonvisible reset does not retain the replacement transcript");
  assert.equal(store.getState().sessions.get("busy")?.eventEpoch, 3);
  assert.equal(store.getState().activity.get("busy")?.eventEpoch, 3);
  assert.equal(activitySeries(store.getState().activity.get("busy"), replacement.ts).at(-1), 1);
  assert.equal(activitySeries(store.getState().activity.get("busy"), busy.lastEventAt!).reduce((sum, count) => sum + count, 0), 1,
    "reset activity contains only replacement-epoch timestamps, never stale metadata");

  message(store, { type: "session_removed", sessionId: "busy" });
  assert.equal(store.getState().activity.has("busy"), false);
  message(store, { type: "session_events_reset", sessionId: "busy", eventEpoch: 4, events: [replacement] });
  assert.equal(store.getState().activity.has("busy"), false, "a late reset cannot resurrect removed activity");
});

test("session-event hot path keeps the activity registry stable and updates only one entry", () => {
  const store = new Store({ name: "board" });
  store.tickActivity(0);
  const sessions = ["s1", "s2"].map((id) => ({
    ...session(id), status: "running", archived: false, updatedAt: 0, lastEventAt: null,
  } as SessionView));
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true },
    runners: [], boxes: [], sessions
  }, 0);
  const registry = store.getState().activity;
  const firstBefore = registry.get("s1");
  const secondBefore = registry.get("s2");
  message(store, { type: "session_event", event: { ...event("s1", 1), ts: 1 } }, 1);

  assert.equal(store.getState().activity, registry);
  assert.notEqual(registry.get("s1"), firstBefore);
  assert.equal(registry.get("s2"), secondBefore);
});

test("stale async history responses cannot repopulate caches after navigation", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  store.navigate({ name: "board" });

  store.loadEvents("s1", [event("s1", 1)]);
  assert.equal(store.getState().events.size, 0);
});

test("authoritative shell reconciliation and explicit close prune dead scrollback", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  for (const shellId of ["kept", "gone"]) {
    message(store, { type: "shell_output", sessionId: "s1", shellId, stream: "stdout", data: shellId });
  }
  store.reconcileShellOutputs("s1", ["kept"]);
  assert.deepEqual([...store.getState().shellOutput.keys()], ["kept"]);
  store.removeShellOutput("kept");
  assert.equal(store.getState().shellOutput.size, 0);
});

test("durable shell history prepends live output without duplicates and inventory triggers refresh", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  message(store, {
    type: "shell_output", sessionId: "s1", shellId: "shell-1", stream: "stdout", data: "two", seq: 2,
  });
  store.loadShellHistory("s1", "shell-1", [
    { seq: 1, stream: "stdout", data: "one" },
    { seq: 2, stream: "stdout", data: "two" },
  ], "running", null, false);
  assert.equal(store.getState().shellOutput.get("shell-1")?.text, "onetwo");
  assert.deepEqual(store.getState().shellOutput.get("shell-1")?.chunks.map((chunk) => chunk.seq), [1, 2]);
  message(store, {
    type: "shell_output", sessionId: "s1", shellId: "shell-1", stream: "stderr", data: "three", seq: 3,
  });
  message(store, {
    type: "shell_output", sessionId: "s1", shellId: "shell-1", stream: "stderr", data: "duplicate", seq: 3,
  });
  assert.equal(store.getState().shellOutput.get("shell-1")?.text, "onetwothree");

  message(store, { type: "shell_registry_reconciled", runnerId: "runner-1", sessionIds: ["s1"] });
  assert.equal(store.getState().shellRegistryRevision.get("s1"), 1);
});

test("late durable shell history cannot repopulate scrollback after navigation", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  store.navigate({ name: "board" });

  store.loadShellHistory("s1", "shell-1", [
    { seq: 1, stream: "stdout", data: "stale" },
  ], "running", null, false);

  assert.equal(store.getState().shellOutput.size, 0);
});

test("event-history state distinguishes incomplete, complete, refresh, and failure", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 2)]
  });
  store.navigate({ name: "session", id: "s1" });

  store.beginEventHistoryLoad("s1", 2);
  assert.deepEqual(store.getState().eventHistory.get("s1"), {
    eventEpoch: 2, recoveryGeneration: 1, recoveryRevision: -1,
    everComplete: false, refreshing: true, error: null,
  });
  store.loadEvents("s1", [], 2, undefined, false);
  assert.equal(store.getState().eventHistory.get("s1")?.everComplete, false);
  store.loadEvents("s1", [], 2, undefined, true);
  assert.deepEqual(store.getState().eventHistory.get("s1"), {
    eventEpoch: 2, recoveryGeneration: 1, recoveryRevision: -1,
    everComplete: true, refreshing: false, error: null,
  });

  store.beginEventHistoryLoad("s1", 2);
  assert.equal(store.getState().eventHistory.get("s1")?.everComplete, true, "refresh preserves authoritative empty/content");
  store.failEventHistoryLoad("s1", "network failed", 2);
  assert.deepEqual(store.getState().eventHistory.get("s1"), {
    eventEpoch: 2, recoveryGeneration: 1, recoveryRevision: -1,
    everComplete: true, refreshing: false, error: "network failed",
  });
});

test("event-history state is fenced by epoch and pruned with its timeline", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", [], 0, undefined, true);

  message(store, { type: "session_upsert", session: session("s1", 1) });
  assert.equal(store.getState().eventHistory.has("s1"), false);
  store.failEventHistoryLoad("s1", "stale", 0);
  assert.equal(store.getState().eventHistory.has("s1"), false, "late old-generation failure is ignored");

  store.beginEventHistoryLoad("s1", 1);
  store.navigate({ name: "board" });
  assert.equal(store.getState().eventHistory.has("s1"), false);
});

test("a superseded recovery revision cannot merge pages or overwrite current loading state", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 0)]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.beginEventHistoryLoad("s1", 0, 1, generation);
  store.beginEventHistoryLoad("s1", 0, 2, generation);

  store.loadEvents("s1", [event("s1", 1)], 0, 1, true, generation);
  store.failEventHistoryLoad("s1", "obsolete", 0, 1, generation);
  assert.equal(store.getState().events.has("s1"), false);
  assert.deepEqual(store.getState().eventHistory.get("s1"), {
    eventEpoch: 0,
    recoveryGeneration: generation,
    recoveryRevision: 2,
    everComplete: false,
    refreshing: true,
    error: null,
  });
});

test("an opening window publishes a cursor contiguous within itself, not from the start of the log", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  store.beginEventHistoryLoad("s1", 0, 1);
  // The window starts at seq 4801: everything below it is deliberately absent.
  store.loadEvents("s1", [event("s1", 4_801), event("s1", 4_802)], 0, 1, true, generation, true);

  assert.equal(store.eventWindowBase("s1"), 4_801);
  assert.equal(store.getState().eventWindows.get("s1")?.hasOlder, true);
  assert.equal(
    store.recoveryAfter("s1"),
    4_802,
    "a later recovery resumes at the window's tail instead of restarting at the first event",
  );
  assert.equal(store.getState().eventHistory.get("s1")?.everComplete, true);
});

test("reader-driven older pages extend the window downward without touching recovery state", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.prepareSubscriptionRecovery(1, ["s1"]);
  message(store, {
    type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"],
  });
  store.beginEventHistoryLoad("s1", 0, 1);
  store.loadEvents("s1", [event("s1", 10), event("s1", 11)], 0, 1, true, generation, true);
  const cursorAfterOpen = store.recoveryAfter("s1");

  assert.equal(store.beginOlderEventsLoad("s1", 10, 1), false,
    "a stale rendered epoch does not claim that an older request started");
  assert.equal(store.beginOlderEventsLoad("s1", 10, 0), true);
  assert.equal(store.beginOlderEventsLoad("s1", 10, 0), false,
    "an already-loading window does not claim that another request started");
  assert.equal(store.getState().eventWindows.get("s1")?.loadingOlder, true);
  store.loadOlderEvents("s1", [event("s1", 8), event("s1", 9)], true, 10, 0);

  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [8, 9, 10, 11]);
  assert.equal(store.eventWindowBase("s1"), 8);
  assert.equal(store.getState().eventWindows.get("s1")?.loadingOlder, false);
  assert.equal(store.getState().eventWindows.get("s1")?.turnAligned, undefined,
    "legacy opening windows keep absent alignment metadata absent through reach-back");
  assert.equal(store.recoveryAfter("s1"), cursorAfterOpen, "a prepend is not recovery progress");

  store.loadOlderEvents("s1", [event("s1", 7)], false, 8, 0);
  assert.equal(store.getState().eventWindows.get("s1")?.hasOlder, false);
  // A later window re-read redefines the slice wholesale: stored rows below its base are dropped,
  // so the recorded base and the reach-back cursor must follow it — a stale lower base would send
  // the next older page below rows the store no longer holds and leave a gap between the two.
  store.loadEvents("s1", [event("s1", 10), event("s1", 11)], 0, 1, true, generation, true);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [10, 11]);
  assert.equal(store.eventWindowBase("s1"), 10);
  assert.equal(store.getState().eventWindows.get("s1")?.hasOlder, true,
    "the reach-back reopens because rows 7-9 are fetchable again");

  store.loadEvents("s1", [event("s1", 10), event("s1", 11)], 0, 1, true, generation, true, false);
  assert.equal(store.getState().eventWindows.get("s1")?.turnAligned, false);
  store.loadOlderEvents("s1", [event("s1", 8), event("s1", 9)], true, 10, 0);
  assert.equal(store.getState().eventWindows.get("s1")?.turnAligned, false,
    "an agent-only older page preserves the partial head while more history remains");
  store.loadOlderEvents("s1", [userEvent("s1", 7)], true, 8, 0);
  assert.equal(store.getState().eventWindows.get("s1")?.turnAligned, true,
    "finding a user-message boundary completes the partial head");

  store.loadEvents("s1", [event("s1", 10), event("s1", 11)], 0, 1, true, generation, true, false);
  store.loadOlderEvents(
    "s1",
    Array.from({ length: 9 }, (_, index) => event("s1", index + 1)),
    false,
    10,
    0,
  );
  assert.equal(store.getState().eventWindows.get("s1")?.turnAligned, true,
    "reaching the start of a transcript without a user-message anchor completes the partial head");

  store.loadEvents("s1", [event("s1", 10), event("s1", 11)], 0, 1, true, generation, true, true);
  store.loadOlderEvents("s1", [event("s1", 8), event("s1", 9)], true, 10, 0, false);
  assert.equal(store.getState().eventWindows.get("s1")?.turnAligned, false,
    "an explicitly aligned prepend publishes its own capped-boundary result");
});

test("a replaced event log drops the window that described the previous sequence space", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.loadEvents("s1", [event("s1", 40), event("s1", 41)], 0, undefined, true, generation, true);
  assert.equal(store.eventWindowBase("s1"), 40);

  message(store, { type: "session_events_reset", sessionId: "s1", events: [], eventEpoch: 1 });
  assert.equal(store.eventWindowBase("s1"), 0, "the replacement log is windowed from its own tail");
  assert.equal(store.getState().eventWindows.get("s1"), undefined);

  // Navigating away drops the window with the transcript it described.
  store.loadEvents("s1", [event("s1", 3)], 1, undefined, true, generation, false);
  assert.equal(store.eventWindowBase("s1"), 3);
  store.navigate({ name: "inbox" });
  assert.equal(store.getState().eventWindows.get("s1"), undefined);
});

test("forward gap recovery leaves the loaded window boundary untouched", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.loadEvents("s1", [event("s1", 20), event("s1", 21)], 0, undefined, true, generation, true);

  // A reconnect gap-fill carries no window meaning: it must not claim the transcript now starts
  // at the gap page's first event.
  store.loadEvents("s1", [event("s1", 22), event("s1", 23)], 0, undefined, true, generation);
  assert.equal(store.eventWindowBase("s1"), 20);
  assert.equal(store.getState().eventWindows.get("s1")?.hasOlder, true);
});

test("an older page that outlived its window is dropped instead of leaving an unreachable hole", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.loadEvents("s1", [event("s1", 801), event("s1", 802)], 0, undefined, true, generation, true);
  store.beginOlderEventsLoad("s1", 801, 0);

  // The reader leaves and comes back: the reopen re-reads a tail that has since advanced.
  store.navigate({ name: "inbox" });
  store.navigate({ name: "session", id: "s1" });
  store.loadEvents("s1", [event("s1", 851), event("s1", 852)], 0, undefined, true, generation, true);
  assert.equal(store.eventWindowBase("s1"), 851);

  // The page requested below 801 finally resolves. Prepending it would strand 803-850 between the
  // two, with no cursor able to ask for them.
  store.loadOlderEvents("s1", [event("s1", 799), event("s1", 800)], false, 801, 0);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [851, 852]);
  assert.equal(store.eventWindowBase("s1"), 851);
  assert.equal(store.getState().eventWindows.get("s1")?.hasOlder, true,
    "the stale page cannot declare the log exhausted for a window it never described");

  // A page requested below the CURRENT base still lands.
  store.loadOlderEvents("s1", [event("s1", 849), event("s1", 850)], true, 851, 0);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [849, 850, 851, 852]);
  assert.equal(store.eventWindowBase("s1"), 849);
});

test("a bounded window preserves activity buckets it cannot account for", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  // Live observation records a pulse from a turn far below the window that will be loaded.
  message(store, { type: "session_event", event: { ...event("s1", 10), ts: Date.now() - ACTIVITY_BUCKET_MS * 3 } });
  const observed = activitySeries(store.getState().activity.get("s1")!, Date.now())
    .reduce((total, count) => total + count, 0);
  assert.ok(observed > 0, "live observation recorded a pulse below the window");

  // Folding a ring from a window that starts at seq 900 would erase what was already observed.
  store.loadEvents("s1", [event("s1", 900), event("s1", 901)], 0, undefined, true, generation, true);
  const afterWindow = activitySeries(store.getState().activity.get("s1")!, Date.now())
    .reduce((total, count) => total + count, 0);
  assert.ok(afterWindow >= observed, "the heartbeat ring keeps pulses the window cannot explain");
});

test("an incomplete window stays partial even when it reports no older rows", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  // The poll budget expired over a short prefix: no older rows, but not the whole history either.
  store.loadEvents("s1", [event("s1", 1), event("s1", 2)], 0, undefined, false, generation, false);
  assert.equal(isPartialHistory(store.getState().eventWindows.get("s1")), true,
    "receipts and inventories must not read absence as evidence here");

  // A later read that reaches the tail settles it.
  store.loadEvents("s1", [event("s1", 1), event("s1", 2), event("s1", 3)], 0, undefined, true, generation, false);
  assert.equal(isPartialHistory(store.getState().eventWindows.get("s1")), false);
});


test("an opening window defines its slice: hydration falls away, live events survive", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.beginEventHistoryLoad("s1", 0, -1, generation);

  // A cold cache hydrates FORWARD and republishes those rows exactly like live ones, so the
  // transcript fills from the start of the log while the window read is in flight.
  for (let seq = 1; seq <= 3; seq++) message(store, { type: "session_event", event: event("s1", seq) });
  // A genuinely live event lands too, after the point in time the window read captured.
  message(store, { type: "session_event", event: event("s1", 4_803) });

  store.loadEvents("s1", [event("s1", 4_801), event("s1", 4_802)], 0, undefined, true, generation, true);
  assert.deepEqual(
    store.getState().events.get("s1")?.map((entry) => entry.seq),
    [4_801, 4_802, 4_803],
    "the hydration prefix falls below the window; the live event above it is kept",
  );

  // Delivery continues normally afterwards, with no lifecycle to unwind.
  message(store, { type: "session_event", event: event("s1", 4_804) });
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq),
    [4_801, 4_802, 4_803, 4_804]);
});

test("a forward gap fill keeps everything it already had", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.loadEvents("s1", [event("s1", 1), event("s1", 2)], 0, undefined, true, generation);
  // A gap-fill page carries no window meaning, so it must never discard events below its first row.
  store.loadEvents("s1", [event("s1", 3)], 0, undefined, true, generation);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [1, 2, 3]);
});

test("an empty retry that reaches the tail settles a window left partial", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.loadEvents("s1", [], 0, undefined, false, generation, false);
  assert.equal(isPartialHistory(store.getState().eventWindows.get("s1")), true);
  store.loadEvents("s1", [], 0, undefined, true, generation, false);
  assert.equal(isPartialHistory(store.getState().eventWindows.get("s1")), false,
    "an authoritative empty answer is not permanently partial");
});

test("a hydration frame delayed past the window's apply cannot rebuild the prefix", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.loadEvents("s1", [event("s1", 4_801), event("s1", 4_802)], 0, undefined, true, generation, true);

  // HTTP and WebSocket delivery race: a hydration broadcast can land AFTER the tail response it
  // predates. Appending it would put the log's start above a silent gap the reader cannot see.
  message(store, { type: "session_event", event: event("s1", 1) });
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [4_801, 4_802]);

  // Genuinely live traffic sits at the tail and is untouched by the rule.
  message(store, { type: "session_event", event: event("s1", 4_803) });
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [4_801, 4_802, 4_803]);

  // Once the reader pages older, the base follows and previously below-base rows become loadable.
  store.loadOlderEvents("s1", [event("s1", 4_799), event("s1", 4_800)], true, 4_801, 0);
  message(store, { type: "session_event", event: event("s1", 4_799) });
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq),
    [4_799, 4_800, 4_801, 4_802, 4_803]);
});

test("a forward gap-fill over a partial window preserves the activity ring", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  message(store, { type: "session_event", event: { ...event("s1", 10), ts: Date.now() - ACTIVITY_BUCKET_MS * 3 } });
  const observed = activitySeries(store.getState().activity.get("s1")!, Date.now())
    .reduce((total, count) => total + count, 0);
  assert.ok(observed > 0);

  store.loadEvents("s1", [event("s1", 900), event("s1", 901)], 0, undefined, true, generation, true);
  // The gap-fill page carries no window meaning; the WINDOW is still partial, so the ring must not
  // be rebuilt from an array that omits the turns those buckets came from.
  store.loadEvents("s1", [event("s1", 902)], 0, undefined, true, generation);
  const after = activitySeries(store.getState().activity.get("s1")!, Date.now())
    .reduce((total, count) => total + count, 0);
  assert.ok(after >= observed, "buckets below the window base survive forward recovery");
});

test("a replacement window clears older-load state its fence is about to orphan", () => {
  const store = new Store();
  message(store, {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1")]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.loadEvents("s1", [event("s1", 10), event("s1", 11)], 0, undefined, false, generation, true);
  store.beginOlderEventsLoad("s1", 10, 0);
  assert.equal(store.getState().eventWindows.get("s1")?.loadingOlder, true);

  // Retry applies a newer tail with a different base while that older page is still in flight.
  store.loadEvents("s1", [event("s1", 20), event("s1", 21)], 0, undefined, true, generation, true);
  assert.equal(store.getState().eventWindows.get("s1")?.loadingOlder, false,
    "the fence will reject the in-flight page, so nothing else would ever clear the flag");

  // The orphaned page resolves and is rejected without re-disabling the control.
  store.loadOlderEvents("s1", [event("s1", 8), event("s1", 9)], true, 10, 0);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [20, 21]);
  assert.equal(store.getState().eventWindows.get("s1")?.loadingOlder, false);

  // Reach-back still works against the replacement window.
  store.beginOlderEventsLoad("s1", 20, 0);
  store.loadOlderEvents("s1", [event("s1", 18), event("s1", 19)], true, 20, 0);
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [18, 19, 20, 21]);
});


for (const frozen of [0, 200]) {
  test(`a complete provisional REST window supplies a local read cursor without advancing frozen ${frozen}`, () => {
    const store = new Store();
    message(store, {
      type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
      runners: [], boxes: [], sessions: [session("s1", 3)]
    });
    store.navigate({ name: "session", id: "s1" });
    const generation = store.getState().snapshotRevision;
    if (frozen > 0) {
      store.prepareSubscriptionRecovery(1, ["s1"]);
      message(store, { type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"] });
      store.beginEventHistoryLoad("s1", 3, 1, generation);
      store.loadEvents("s1", [event("s1", 199), event("s1", 200)], 3, 1, true, generation, true);
    }
    store.prepareSubscriptionRecovery(2, ["s1"]);
    store.beginEventHistoryLoad("s1", 3, -1, generation);
    store.loadEvents("s1", [event("s1", 1_000), event("s1", 1_001), event("s1", 1_002)],
      3, -1, true, generation, true);
    message(store, { type: "session_event", event: event("s1", 1_010) });
    message(store, { type: "session_subscriptions_applied", revision: 2, sessionIds: ["s1"] });
    assert.equal(store.recoveryAfter("s1"), frozen);
    assert.equal(store.recoveryReadAfter("s1", 3, generation), 1_002,
      "REST tail is authoritative; the gapped live high-water mark is not");
    assert.equal(store.recoveryAfter("s1"), frozen, "deriving a read cursor never publishes stream progress");
    assert.equal(store.recoveryReadAfter("s1", 3, generation - 1), frozen);
    assert.equal(store.recoveryReadAfter("s1", 4, generation), frozen);
    store.loadOlderEvents("s1", [event("s1", 998), event("s1", 999)], true, 1_000, 3);
    assert.equal(store.recoveryReadAfter("s1", 3, generation), 1_002,
      "older paging preserves the proven REST tail without promoting live delivery");
    store.beginEventHistoryLoad("s1", 3, -1, generation);
    assert.equal(store.recoveryReadAfter("s1", 3, generation), 1_002,
      "starting another read cannot erase the receipt for an unchanged visible window");
    store.failEventHistoryLoad("s1", "REST failed", 3, -1, generation);
    assert.equal(store.recoveryReadAfter("s1", 3, generation), 1_002,
      "a failed refresh leaves the earlier completed REST receipt valid");
    store.beginEventHistoryLoad("s1", 3, -1, generation);
    store.loadEvents("s1", [event("s1", 2_000), event("s1", 2_001)], 3, -1, false, generation, true);
    assert.equal(store.recoveryReadAfter("s1", 3, generation), frozen,
      "a partial replacement has no receipt and cannot promote from historical completeness");
    assert.equal(store.getState().eventWindows.get("s1")?.provisionalRestTail, undefined);
    message(store, { type: "session_events_reset", sessionId: "s1", eventEpoch: 4, events: [] });
    assert.equal(store.recoveryReadAfter("s1", 4, generation), 0,
      "an old window cannot seed the replacement epoch");
  });
}

test("a provisional REST window containing a seq gap cannot promote its read cursor", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 3)]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.prepareSubscriptionRecovery(1, ["s1"]);
  store.beginEventHistoryLoad("s1", 3, -1, generation);
  store.loadEvents("s1", [event("s1", 1_000), event("s1", 1_002)], 3, -1, true, generation, true);
  message(store, { type: "session_event", event: event("s1", 1_001) });
  message(store, { type: "session_subscriptions_applied", revision: 1, sessionIds: ["s1"] });
  assert.equal(store.recoveryReadAfter("s1", 3, generation), 0,
    "live delivery cannot substitute for the REST window's missing contiguity proof");
  assert.equal(store.recoveryAfter("s1"), 0);
});


test("restoring an inactive reader clears its provisional receipt attribution", () => {
  const store = new Store();
  message(store, {
    type: "snapshot", capabilities: { sessionSubscriptionsV2: true, boundedDelivery: true },
    runners: [], boxes: [], sessions: [session("s1", 3)]
  });
  store.navigate({ name: "session", id: "s1" });
  const generation = store.getState().snapshotRevision;
  store.prepareSubscriptionRecovery(1, ["s1"]);
  store.beginEventHistoryLoad("s1", 3, -1, generation);
  store.loadEvents("s1", [event("s1", 1_000), event("s1", 1_001)], 3, -1, true, generation, true);
  assert.equal(store.recoveryReadAfter("s1", 3, generation), 1_001);
  store.navigate({ name: "board" });
  store.navigate({ name: "session", id: "s1" });
  assert.deepEqual(store.getState().events.get("s1")?.map((entry) => entry.seq), [1_000, 1_001]);
  assert.equal(store.getState().eventWindows.get("s1")?.provisionalRestTail, undefined);
  assert.equal(store.recoveryReadAfter("s1", 3, generation), 0,
    "retained data is not a newly completed provisional HTTP response for this view");
});
