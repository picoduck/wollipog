import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEventsResponse, SessionView } from "@wollipog/protocol";
import type { ApiClient } from "./api.js";
import {
  PRIMED_OPENING_LIMIT, PRIMED_READ_TTL_MS, clearPrimedSessionOpens, primeSessionOpen, readSessionDetail, takePrimedSessionDetail,
  takePrimedSessionOpening, type SessionOpenPrimeContext,
} from "./session-open-prefetch.js";

// #5222: the Inbox starts a surface's first reads with its code and subscription; the surface
// adopts each one once, or reads normally when the primed read no longer fits.

const opening: SessionEventsResponse = { events: [], eventEpoch: 3, turnStartSeq: 0, nextAfter: 0, tailSeq: 0,
  hasMoreLater: false, hasMoreOlder: false, cacheComplete: true } as SessionEventsResponse;

function fakeApi() {
  const calls: string[] = [];
  const api = {
    session: async (id: string) => { calls.push(`session ${id}`); return { session: { id } as SessionView }; },
    getSessionTurnStartPage: async (id: string, epoch: number, limit: number) => {
      calls.push(`opening ${id} ${epoch} ${limit}`);
      return opening;
    },
  } as unknown as ApiClient;
  return { api, calls };
}

function context(api: ApiClient, overrides: Partial<SessionOpenPrimeContext["state"]> = {},
  extra: Partial<SessionOpenPrimeContext> = {}) {
  const fences: Array<{ current: boolean; cancelled: boolean }> = [];
  const value: SessionOpenPrimeContext = {
    api,
    state: {
      conn: "online",
      sessions: new Map([["s1", { id: "s1", eventEpoch: 3, projection: "summary" } as SessionView]]),
      snapshotRevision: 4,
      sessionSummarySnapshots: true,
      events: new Map(),
      currentTurnOpeningSupported: true,
      subscriptionCoverageSupported: true,
      ...overrides,
    },
    beginSessionDetailLoad: () => {
      const fence = { current: true, cancelled: false };
      fences.push(fence);
      return { isCurrent: () => fence.current, cancel: () => { fence.cancelled = true; }, apply: () => fence.current };
    },
    hasSavedReadingPosition: false,
    now: 1_000,
    ...extra,
  };
  return { value, fences };
}

test("a summary row primes its detail lookup and its bounded opening once", async () => {
  const { api, calls } = fakeApi();
  const { value } = context(api);
  primeSessionOpen("s1", value);
  primeSessionOpen("s1", value);
  assert.deepEqual(calls, ["session s1", `opening s1 3 ${PRIMED_OPENING_LIMIT}`], "selecting again does not read again");
  const detail = takePrimedSessionDetail(api, "s1", 1_001);
  assert.ok(detail);
  assert.equal((await detail.request).session.id, "s1");
  assert.equal(takePrimedSessionDetail(api, "s1", 1_001), undefined, "adopted at most once");
  assert.equal(await takePrimedSessionOpening(api, "s1", 3, 4, PRIMED_OPENING_LIMIT, 1_001), opening);
  assert.equal(takePrimedSessionOpening(api, "s1", 3, 4, PRIMED_OPENING_LIMIT, 1_001), undefined);
});

test("a primed opening is adopted only as the exact read the reader would make", () => {
  for (const [epoch, generation, limit] of [[2, 4, PRIMED_OPENING_LIMIT], [3, 5, PRIMED_OPENING_LIMIT], [3, 4, 50]] as const) {
    const { api } = fakeApi();
    primeSessionOpen("s1", context(api).value);
    assert.equal(takePrimedSessionOpening(api, "s1", epoch, generation, limit, 1_001), undefined);
    assert.equal(takePrimedSessionOpening(api, "s1", 3, 4, PRIMED_OPENING_LIMIT, 1_001), undefined,
      "a mismatched adoption still consumes it, so a retry never sees a stale read");
  }
});

test("a lookup the live stream overtook is not adopted", () => {
  const { api } = fakeApi();
  const { value, fences } = context(api);
  primeSessionOpen("s1", value);
  fences[0]!.current = false;
  assert.equal(takePrimedSessionDetail(api, "s1", 1_001), undefined);
  assert.equal(fences[0]!.cancelled, true);
});

test("primed reads expire and are never started where the reader would not use them", () => {
  const { api, calls } = fakeApi();
  primeSessionOpen("s1", context(api).value);
  assert.equal(takePrimedSessionDetail(api, "s1", 1_000 + PRIMED_READ_TTL_MS), undefined);
  const skipped: Array<[string, Partial<SessionOpenPrimeContext["state"]>, Partial<SessionOpenPrimeContext>?]> = [
    ["offline", { conn: "offline" }],
    ["no certificate", { subscriptionCoverageSupported: false, sessionSummarySnapshots: false, sessions: new Map([["s1", { id: "s1", eventEpoch: 3 } as SessionView]]) }],
    ["cached history", { events: new Map([["s1", []]]), sessionSummarySnapshots: false, sessions: new Map([["s1", { id: "s1", eventEpoch: 3 } as SessionView]]) }],
    ["saved position", { sessionSummarySnapshots: false, sessions: new Map([["s1", { id: "s1", eventEpoch: 3 } as SessionView]]) }, { hasSavedReadingPosition: true }],
    ["unknown session", { sessions: new Map() }],
  ];
  for (const [label, state, extra] of skipped) {
    const fresh = fakeApi();
    primeSessionOpen("s1", context(fresh.api, state, extra).value);
    assert.deepEqual(fresh.calls, [], label);
  }
  assert.equal(calls.length, 2);
});

test("a full row primes only its opening", () => {
  const { api, calls } = fakeApi();
  primeSessionOpen("s1", context(api, { sessionSummarySnapshots: false,
    sessions: new Map([["s1", { id: "s1", eventEpoch: 3 } as SessionView]]) }).value);
  assert.deepEqual(calls, [`opening s1 3 ${PRIMED_OPENING_LIMIT}`]);
});

test("a metadata reader joins a detail lookup already in flight", async () => {
  const { api, calls } = fakeApi();
  primeSessionOpen("s1", context(api).value);
  const joined = readSessionDetail(api, "s1");
  assert.equal(calls.filter((call) => call.startsWith("session")).length, 1);
  await joined;
  await readSessionDetail(api, "s1");
  assert.equal(calls.filter((call) => call.startsWith("session")).length, 2, "a settled lookup is not reused");
});

test("a dropped connection forgets every primed read and releases its fence", () => {
  const { api } = fakeApi();
  const { value, fences } = context(api);
  primeSessionOpen("s1", value);
  clearPrimedSessionOpens(api);
  assert.equal(fences[0]!.cancelled, true);
  assert.equal(takePrimedSessionDetail(api, "s1", 1_001), undefined);
  assert.equal(takePrimedSessionOpening(api, "s1", 3, 4, PRIMED_OPENING_LIMIT, 1_001), undefined);
});
