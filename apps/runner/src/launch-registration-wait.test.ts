import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LAUNCH_REGISTRATION_TIMEOUT_MESSAGE,
  LAUNCH_REGISTRATION_WAIT_MS,
  prepareOnRegisteredConnection,
  prepareWithNegotiatedProtocol,
  releaseRelaysUnlessLive,
  waitForLaunchRegistration,
} from "./launch-registration-wait.js";

// A virtual clock: every sleep advances time and then runs the step scheduled for that moment, so
// each case is decided by the sequence of connection states, never by wall-clock timing.
function harness() {
  let time = 0;
  let connection: { protocol: number } | null = null;
  const events: string[] = [];
  const steps = new Map<number, () => void>();
  return {
    events,
    get connection() { return connection; },
    set connection(value: { protocol: number } | null) { connection = value; },
    at(ms: number, step: () => void) { steps.set(ms, step); },
    wait: {
      registeredConnection: () => connection,
      protocolVersion: () => connection?.protocol ?? null,
      onWaiting: () => events.push("waiting"),
      onTimeout: () => { events.push("timeout cleanup"); },
      assertCurrent: () => {},
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
        steps.get(time)?.();
      },
      pollMs: 100,
    },
  };
}

test("a launch with a registered connection prepares once without waiting", async () => {
  const h = harness();
  h.connection = { protocol: 500 };
  const result = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => { h.events.push("prepare"); return "relay"; },
  });
  assert.deepEqual(result, { prepared: "relay", protocolVersion: 500 });
  assert.deepEqual(h.events, ["prepare"]);
});

test("a launch during reconnect waits for registration and announces it once", async () => {
  const h = harness();
  h.at(300, () => { h.connection = { protocol: 500 }; });
  const result = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => { h.events.push("prepare"); return "relay"; },
  });
  assert.deepEqual(result, { prepared: "relay", protocolVersion: 500 });
  assert.deepEqual(h.events, ["waiting", "prepare"]);
});

test("a connection replaced while the relay is prepared is prepared again on its replacement", async () => {
  const h = harness();
  h.connection = { protocol: 400 };
  let calls = 0;
  const result = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => {
      calls++;
      h.events.push(`prepare ${calls}`);
      // The first socket drops mid-preparation; its replacement registers 200ms later.
      if (calls === 1) {
        h.connection = null;
        h.at(200, () => { h.connection = { protocol: 500 }; });
      }
      return `relay ${calls}`;
    },
  });
  assert.deepEqual(result, { prepared: "relay 2", protocolVersion: 500 },
    "a result prepared for a replaced peer is never used, and the protocol is the replacement's");
  assert.deepEqual(h.events, ["prepare 1", "waiting", "prepare 2"]);
});

test("a connection swapped for another registered one during preparation is prepared again", async () => {
  const h = harness();
  h.connection = { protocol: 400 };
  let calls = 0;
  const result = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => {
      calls++;
      if (calls === 1) h.connection = { protocol: 500 };
      return calls;
    },
  });
  assert.deepEqual(result, { prepared: 2, protocolVersion: 500 });
});

test("a launch that never sees registration releases its relays and fails at the deadline", async () => {
  const h = harness();
  let prepared = 0;
  await assert.rejects(prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => { prepared++; return "relay"; },
  }), { message: LAUNCH_REGISTRATION_TIMEOUT_MESSAGE });
  assert.equal(prepared, 0, "no relay is prepared against an unregistered peer");
  assert.equal(h.wait.now(), LAUNCH_REGISTRATION_WAIT_MS, "the default bound is two minutes");
  assert.deepEqual(h.events, ["waiting", "timeout cleanup"]);
});

test("a shared deadline bounds the manager-hook wait and the relay wait together", async () => {
  const h = harness();
  const deadline = 1_000;
  let protocol: number | null = null;
  h.at(600, () => { protocol = 500; });
  await waitForLaunchRegistration(() => protocol !== null, { ...h.wait, deadline });
  assert.equal(h.wait.now(), 600, "the first wait ends when the protocol is known");
  // The socket drops again before the relay is prepared; only the rest of the deadline remains.
  await assert.rejects(prepareOnRegisteredConnection({ ...h.wait, deadline, prepare: async () => "relay" }),
    { message: LAUNCH_REGISTRATION_TIMEOUT_MESSAGE });
  assert.equal(h.wait.now(), 1_000);
  assert.deepEqual(h.events, ["waiting", "timeout cleanup"]);
});

test("a manager-hook wait that never sees registration releases relays and fails at its deadline", async () => {
  const h = harness();
  await assert.rejects(waitForLaunchRegistration(() => false, { ...h.wait, deadline: 500 }),
    { message: LAUNCH_REGISTRATION_TIMEOUT_MESSAGE });
  assert.equal(h.wait.now(), 500);
  assert.deepEqual(h.events, ["timeout cleanup"]);
});

test("cancellation while waiting ends the launch with the cancellation error and keeps the relays", async () => {
  const h = harness();
  let cancelled = false;
  h.at(500, () => { cancelled = true; });
  await assert.rejects(prepareOnRegisteredConnection({
    ...h.wait,
    assertCurrent: () => { if (cancelled) throw new Error("provider launch preparation was cancelled"); },
    prepare: async () => "relay",
  }), { message: "provider launch preparation was cancelled" });
  assert.equal(h.wait.now(), 500, "the wait stops at the first boundary after cancellation");
  assert.deepEqual(h.events, ["waiting"], "a superseded launch never closes relays a newer launch may own");
});

test("a launch superseded exactly at the deadline is cancelled without releasing relays", async () => {
  const h = harness();
  let cancelled = false;
  // Superseded between the last poll and the deadline check, with no sleep in between.
  const ready = () => {
    if (h.wait.now() >= 1_000) cancelled = true;
    return false;
  };
  await assert.rejects(waitForLaunchRegistration(ready, {
    ...h.wait,
    deadline: 1_000,
    assertCurrent: () => { if (cancelled) throw new Error("provider launch preparation was cancelled"); },
  }), { message: "provider launch preparation was cancelled" });
  assert.deepEqual(h.events, []);
});

test("cancellation during preparation is not overtaken by a successful return", async () => {
  const h = harness();
  h.connection = { protocol: 500 };
  let cancelled = false;
  await assert.rejects(prepareOnRegisteredConnection({
    ...h.wait,
    assertCurrent: () => { if (cancelled) throw new Error("provider launch preparation was cancelled"); },
    prepare: async () => { cancelled = true; return "relay"; },
  }), { message: "provider launch preparation was cancelled" });
});

test("a launch that does not wait keeps the protocol negotiated when its preparation began", async () => {
  let protocol: number | null = 500;
  const result = await prepareWithNegotiatedProtocol(() => protocol, async () => {
    // The socket closes while the relay is created, which clears the negotiated protocol.
    protocol = null;
    return "relay";
  });
  assert.deepEqual(result, { prepared: "relay", protocolVersion: 500 },
    "an ordinary or preset launch provisions for the peer that dispatched it, as before #5076");
});

test("a timed-out preparation never closes relays a live provider of the session still owns", async () => {
  const closed: string[] = [];
  const close = async (sessionId: string) => { closed.push(sessionId); };
  // An identity check prepares against a provider that keeps running: its endpoints stay open.
  await releaseRelaysUnlessLive("orchestrator", () => ["orchestrator", "other"], close)();
  assert.deepEqual(closed, []);
  // A relaunch, or a worktree rebind whose old provider has retired, owns them and releases them.
  await releaseRelaysUnlessLive("orchestrator", () => ["other"], close)();
  assert.deepEqual(closed, ["orchestrator"]);
});

test("timeout cleanup reads provider liveness when the deadline passes, not when the wait began", async () => {
  const h = harness();
  const live = ["orchestrator"];
  const closed: string[] = [];
  h.at(300, () => { live.length = 0; });
  await assert.rejects(waitForLaunchRegistration(() => false, {
    ...h.wait,
    deadline: 500,
    onTimeout: releaseRelaysUnlessLive("orchestrator", () => live, async (sessionId) => { closed.push(sessionId); }),
  }), { message: LAUNCH_REGISTRATION_TIMEOUT_MESSAGE });
  assert.deepEqual(closed, ["orchestrator"]);
});

test("an abort signal wakes the real sleep at once instead of after the poll interval", async () => {
  const controller = new AbortController();
  const started = performance.now();
  const pending = prepareOnRegisteredConnection({
    registeredConnection: () => null,
    protocolVersion: () => null,
    prepare: async () => "relay",
    assertCurrent: () => { if (controller.signal.aborted) throw new Error("provider launch preparation was cancelled"); },
    onWaiting: () => controller.abort(),
    signal: controller.signal,
    pollMs: 60_000,
  });
  await assert.rejects(pending, { message: "provider launch preparation was cancelled" });
  assert.ok(performance.now() - started < 30_000, "an aborted launch does not sleep out the poll interval");
});
