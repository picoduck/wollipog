import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LAUNCH_REGISTRATION_TIMEOUT_MESSAGE,
  LAUNCH_REGISTRATION_WAIT_MS,
  prepareOnRegisteredConnection,
} from "./launch-registration-wait.js";

// A virtual clock: every sleep advances time and then runs the step scheduled for that moment, so
// each case is decided by the sequence of connection states, never by wall-clock timing.
function harness() {
  let time = 0;
  let connection: object | null = null;
  const events: string[] = [];
  const steps = new Map<number, () => void>();
  return {
    events,
    set connection(value: object | null) { connection = value; },
    at(ms: number, step: () => void) { steps.set(ms, step); },
    wait: {
      registeredConnection: () => connection,
      onWaiting: () => events.push("waiting"),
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
  const registered = {};
  h.connection = registered;
  const prepared = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => { h.events.push("prepare"); return "relay"; },
  });
  assert.equal(prepared, "relay");
  assert.deepEqual(h.events, ["prepare"]);
});

test("a launch during reconnect waits for registration and announces it once", async () => {
  const h = harness();
  h.at(300, () => { h.connection = {}; });
  const prepared = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => { h.events.push("prepare"); return "relay"; },
  });
  assert.equal(prepared, "relay");
  assert.deepEqual(h.events, ["waiting", "prepare"]);
});

test("a connection replaced while the relay is prepared is prepared again on its replacement", async () => {
  const h = harness();
  const first = {};
  const replacement = {};
  h.connection = first;
  let calls = 0;
  const prepared = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => {
      calls++;
      h.events.push(`prepare ${calls}`);
      // The first socket drops mid-preparation; its replacement registers 200ms later.
      if (calls === 1) {
        h.connection = null;
        h.at(200, () => { h.connection = replacement; });
      }
      return `relay ${calls}`;
    },
  });
  assert.equal(prepared, "relay 2", "a result prepared for a replaced peer is never used");
  assert.deepEqual(h.events, ["prepare 1", "waiting", "prepare 2"]);
});

test("a connection swapped for another registered one during preparation is prepared again", async () => {
  const h = harness();
  const first = {};
  h.connection = first;
  let calls = 0;
  const prepared = await prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => {
      calls++;
      if (calls === 1) h.connection = {};
      return calls;
    },
  });
  assert.equal(prepared, 2);
});

test("a launch that never sees registration fails with an explicit reconnect error at the deadline", async () => {
  const h = harness();
  let prepared = 0;
  await assert.rejects(prepareOnRegisteredConnection({
    ...h.wait,
    prepare: async () => { prepared++; return "relay"; },
  }), { message: LAUNCH_REGISTRATION_TIMEOUT_MESSAGE });
  assert.equal(prepared, 0, "no relay is prepared against an unregistered peer");
  assert.equal(h.wait.now(), LAUNCH_REGISTRATION_WAIT_MS, "the default bound is two minutes");
  assert.deepEqual(h.events, ["waiting"]);
});

test("a configured timeout bounds the wait", async () => {
  const h = harness();
  await assert.rejects(prepareOnRegisteredConnection({
    ...h.wait,
    timeoutMs: 1_000,
    prepare: async () => "relay",
  }), { message: LAUNCH_REGISTRATION_TIMEOUT_MESSAGE });
  assert.equal(h.wait.now(), 1_000);
});

test("cancellation while waiting ends the launch with the cancellation error", async () => {
  const h = harness();
  let cancelled = false;
  h.at(500, () => { cancelled = true; });
  await assert.rejects(prepareOnRegisteredConnection({
    ...h.wait,
    assertCurrent: () => { if (cancelled) throw new Error("provider launch preparation was cancelled"); },
    prepare: async () => "relay",
  }), { message: "provider launch preparation was cancelled" });
  assert.equal(h.wait.now(), 500, "the wait stops at the first boundary after cancellation");
});

test("cancellation during preparation is not overtaken by a successful return", async () => {
  const h = harness();
  h.connection = {};
  let cancelled = false;
  await assert.rejects(prepareOnRegisteredConnection({
    ...h.wait,
    assertCurrent: () => { if (cancelled) throw new Error("provider launch preparation was cancelled"); },
    prepare: async () => { cancelled = true; return "relay"; },
  }), { message: "provider launch preparation was cancelled" });
});

test("an abort signal wakes the real sleep at once instead of after the poll interval", async () => {
  const controller = new AbortController();
  const started = performance.now();
  const pending = prepareOnRegisteredConnection({
    registeredConnection: () => null,
    prepare: async () => "relay",
    assertCurrent: () => { if (controller.signal.aborted) throw new Error("provider launch preparation was cancelled"); },
    onWaiting: () => controller.abort(),
    signal: controller.signal,
    pollMs: 60_000,
  });
  await assert.rejects(pending, { message: "provider launch preparation was cancelled" });
  assert.ok(performance.now() - started < 30_000, "an aborted launch does not sleep out the poll interval");
});
