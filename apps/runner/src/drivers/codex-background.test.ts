import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { CodexBackgroundActivity } from "./codex-background.js";

function observe(read: (method: string, params: unknown) => Promise<unknown>, busy = () => false) {
  const changes: boolean[] = [];
  const activity = new CodexBackgroundActivity({
    requestWithDeadline: <T>(method: string, params: unknown) => read(method, params) as Promise<T>,
  }, "root", value => changes.push(value), busy);
  return { activity, changes };
}

test("Codex rechecks live activity without notifications and stops on empty or failed evidence (#5291)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const last of [{ data: [] }, { data: [{ processId: 123 }] }, null]) {
    let count = 0;
    const { activity, changes } = observe(async () => {
      if (++count === 1) return { data: [{ processId: "1" }] };
      if (!last) throw new Error("transport closed");
      return last;
    });
    activity.refresh();
    await setImmediate();
    assert.deepEqual(changes, [true]);
    t.mock.timers.tick(5_000);
    await setImmediate();
    assert.deepEqual(changes, [true, false]);
    t.mock.timers.tick(10_000);
    assert.equal(count, 2);
    activity.close();
  }
});

test("a busy foreground cannot lose a newly bound child to an earlier sample (#5291)", async () => {
  let busy = false;
  const reads: unknown[] = [];
  const { activity, changes } = observe(async (method, params) => {
    if (method === "thread/backgroundTerminals/list") return { data: [] };
    reads.push(params);
    return { thread: { id: "child", status: { type: "active" } } };
  }, () => busy);
  activity.refresh();
  busy = true;
  activity.bind("foreign", "stranger");
  activity.bind("root", "child");
  await setImmediate();
  busy = false;
  activity.refresh();
  await setImmediate();
  assert.deepEqual(reads, [{ threadId: "child", includeTurns: false }]);
  assert.deepEqual(changes, [true]);
  activity.close();
  assert.deepEqual(changes, [true, false]);
});

test("Codex rejects mismatched reads and stale replies after teardown (#5291)", async () => {
  const { activity, changes } = observe(async method => method === "thread/read"
    ? { thread: { id: "foreign", status: { type: "active" } } } : { data: [] });
  activity.hint("root");
  await setImmediate();
  assert.deepEqual(changes, []);
  activity.close();
  const stale = observe(async () => ({ data: [{ processId: "old" }] }));
  stale.activity.refresh();
  stale.activity.close();
  await setImmediate();
  assert.deepEqual(stale.changes, []);
});

test("a deadline defers unsampled children without claiming liveness, then stops after a full pass (#5291)", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const reads: string[] = [];
  const terminals: string[] = [];
  let busy = true;
  let alive = true;
  const { activity, changes } = observe(async (method, params) => {
    const { threadId } = params as { threadId: string };
    if (method === "thread/read") {
      reads.push(threadId);
      if (threadId !== "oldest") {
        await setImmediate();
        t.mock.timers.tick(3_001);
      }
      return { thread: { id: threadId, status: { type: "idle" } } };
    }
    if (threadId !== "root") terminals.push(threadId);
    return { data: threadId === "last" && alive ? [{ processId: "1" }] : [] };
  }, () => busy);
  for (const id of ["oldest", "next", "last"]) activity.bind("root", id);
  busy = false;
  activity.refresh();
  await setImmediate();
  assert.deepEqual(changes, []);
  assert.equal(reads.length, 2);
  assert.deepEqual(terminals, []);
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.deepEqual(changes, [true]);
  assert.deepEqual(terminals.sort(), ["last", "next", "oldest"]);
  alive = false;
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.deepEqual(changes, [true, false]);
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.equal(reads.length, 4);
  assert.equal(terminals.length, 4);
  activity.close();
});

test("a child terminal lookup gets one fresh deadline after a timeout, without polling indefinitely (#5291)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const recovered of [true, false]) {
    let calls = 0;
    const { activity, changes } = observe(async (method, params) => {
      const { threadId } = params as { threadId: string };
      if (threadId === "root") return { data: [] };
      if (method === "thread/read") return { thread: { id: threadId, status: { type: "idle" } } };
      if (++calls === 2 && recovered) return { data: [{ processId: "1" }] };
      throw { requestTimeout: true };
    });
    activity.bind("root", "child");
    await setImmediate();
    assert.deepEqual(changes, []);
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(5_000);
      await setImmediate();
    }
    assert.deepEqual(changes, recovered ? [true, false] : []);
    assert.equal(calls, recovered ? 4 : 2);
    activity.close();
  }
});

test("an idle bound child can still own a terminal, but unrelated or excess receivers never authorize probes (#5291)", async () => {
  let alive = true;
  const checked = new Set<string>();
  const { activity, changes } = observe(async (method, params) => {
    const { threadId } = params as { threadId: string };
    checked.add(threadId);
    if (method === "thread/read") return { thread: { id: threadId, status: { type: "idle" } } };
    return { data: threadId === "child" && alive ? [{ processId: "2" }] : [] };
  });
  activity.bind("root", "child");
  activity.bind("unrelated", "other");
  for (let i = 1; i <= 64; i++) activity.bind("root", "child-" + i);
  await setImmediate();
  assert.equal(checked.size, 65, "root and 64 children");
  assert.ok(!checked.has("other") && !checked.has("child-64"));
  assert.deepEqual(changes, [true]);
  alive = false;
  activity.hint("child");
  await setImmediate();
  assert.deepEqual(changes, [true, false]);
  activity.close();
});

type Reply = "idle" | "working" | "timeout" | "failed" | "no list" | "no process id" | "active" | "read failed" | "read another" | "read no status" | "not loaded";
const RPC_ERROR = { code: -32600, message: "thread not found" };

/** A root and one child. `slow` answers with `replies` in turn, the last one from then on; the other thread does nothing. */
function replies(slow: string, ...answers: Reply[]) {
  let readings = 0, terminalLists = 0;
  const next = () => answers[Math.min(readings, answers.length) - 1]!;
  const observed = observe(async (method, params) => {
    const { threadId } = params as { threadId: string };
    if (threadId === slow && (method === "thread/read" || slow === "root")) readings++;
    if (method === "thread/read") {
      const reply = threadId === slow ? next() : "idle";
      if (reply === "read failed") throw RPC_ERROR;
      return { thread: { id: reply === "read another" ? "stranger" : threadId,
        ...(reply === "read no status" ? {} : { status: { type: reply === "active" ? "active" : reply === "not loaded" ? "notLoaded" : "idle" } }) } };
    }
    if (threadId !== slow) return { data: [] };
    terminalLists++;
    const reply = next();
    if (reply === "timeout") throw { requestTimeout: true };
    if (reply === "failed" || reply === "not loaded") throw RPC_ERROR;
    return reply === "no list" ? {} : { data: reply === "working" ? [{ processId: "1" }] : reply === "no process id" ? [{}] : [] };
  });
  return { ...observed, lists: () => terminalLists };
}
/** Every answer so far to the callers that wait. */
function waiter(activity: CodexBackgroundActivity) {
  const answers: boolean[] = [];
  return { answers, ask: async () => { void activity.settled().then((running) => answers.push(running)); await setImmediate(); } };
}

test("a lookup that ran out of time is no answer: the wait lasts until a later one tells (#5539)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const slow of ["root", "child"]) for (const [later, expected] of [["idle", false], ["working", true]] as const) {
    let calls = 0;
    const { activity } = observe(async (method, params) => {
      const { threadId } = params as { threadId: string };
      if (method === "thread/read") return { thread: { id: threadId, status: { type: "idle" } } };
      if (threadId !== slow) return { data: [] };
      if (++calls === 1) throw { requestTimeout: true };
      return { data: later === "working" ? [{ processId: "1" }] : [] };
    });
    activity.bind("root", "child");
    const { answers, ask } = waiter(activity);
    await ask(); await ask();
    assert.deepEqual(answers, [], `${slow}: neither during that reading nor after it`);
    t.mock.timers.tick(5_000);
    await setImmediate();
    assert.deepEqual([answers, calls], [[expected, expected], 2], `${slow}, then ${later}`);
    activity.close();
  }
});

test("a thread nothing is known about is never idle, however its lookups fail; a later reading that tells is (#5539)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const slow of ["root", "child"]) for (const unknown of ["timeout", "failed", "no list", "no process id",
    ...(slow === "child" ? ["read failed", "read another", "read no status"] as const : [])] as Reply[]) for (const [last, expected] of [["idle", false], ["working", true],
      ...(slow === "child" ? [["active", true], ["not loaded", false]] as const : [])] as Array<[Reply, boolean]>) {
    const label = `${slow}: ${unknown}, then ${last}`;
    const h = replies(slow, unknown, unknown, unknown, last);
    h.activity.bind("root", "child");
    const { answers, ask } = waiter(h.activity);
    await ask();
    for (let i = 0; i < 10; i++) { t.mock.timers.tick(5_000); await setImmediate(); }
    assert.deepEqual([answers, h.changes], [[], []], `${label}: unknown for as long as nothing asks again`);
    const lists = h.lists();
    assert.ok(lists <= 2, `${label}: ${lists} lookups, so it is not polled`);
    // Each later event reads again, as before; those that still can't tell change nothing.
    for (let i = 0; i < 4 && !answers.length; i++) { h.activity.refresh(); await setImmediate(); }
    assert.deepEqual([answers, h.changes], [[expected], expected ? [true] : []], label);
    h.activity.close();
  }
});

test("asking again after a lookup failed starts one reading, not a poll (#5539)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = replies("root", "failed");
  const { answers, ask } = waiter(h.activity);
  for (let i = 1; i <= 3; i++) {
    await ask();
    for (let j = 0; j < 10; j++) { t.mock.timers.tick(5_000); await setImmediate(); }
    assert.deepEqual([h.lists(), answers], [i, []]);
  }
  h.activity.close();
  await setImmediate();
  assert.deepEqual(answers, [true, true, true], "a closed reader never says idle");
});

test("a wait ends with its signal and leaves nothing behind; the reading and other waits go on (#5539)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const left = (activity: CodexBackgroundActivity, ...signals: AbortSignal[]) =>
    [(activity as unknown as { waiting: { size: number } }).waiting.size, signals.flatMap((signal) => getEventListeners(signal, "abort")).length];
  const early = replies("root", "idle");
  assert.equal(await early.activity.settled(AbortSignal.abort()), true, "withdrawn before it began: not idle");
  assert.deepEqual([early.lists(), left(early.activity)], [0, [0, 0]], "and it starts no reading");
  assert.equal(await early.activity.settled(), false);
  assert.equal(await early.activity.settled(AbortSignal.abort()), true, "even once everything is known to be idle");
  early.activity.close();

  for (const when of ["during the reading", "after it failed"]) {
    let recovered = false;
    const h = observe(async (method, params) => {
      if (method === "thread/read") return { thread: { id: (params as { threadId: string }).threadId, status: { type: "idle" } } };
      if (!recovered) throw RPC_ERROR;
      return { data: [] };
    });
    const [first, second] = [new AbortController(), new AbortController()];
    const answers: Array<[string, boolean]> = [];
    const wait = (name: string, signal?: AbortSignal) => void h.activity.settled(signal).then((running) => answers.push([name, running]));
    wait("first", first.signal);
    if (when !== "during the reading") await setImmediate();
    wait("second", second.signal);
    first.abort();
    await setImmediate();
    assert.deepEqual([answers, h.changes], [[["first", true]], []], `${when}: only its own wait ends, and no activity is reported`);
    wait("plain");
    await setImmediate();
    assert.equal(answers.length, 1, `${when}: still unknown`);
    recovered = true;
    h.activity.refresh();
    await setImmediate();
    assert.deepEqual(answers.slice(1).sort(), [["plain", false], ["second", false]], when);
    assert.deepEqual(left(h.activity, first.signal, second.signal), [0, 0], when);
    second.abort();
    await setImmediate();
    assert.equal(answers.length, 3, "a later abort changes nothing");
    h.activity.close();
  }

  const closing = replies("root", "failed");
  const { signal } = new AbortController();
  const answer = closing.activity.settled(signal);
  await setImmediate();
  closing.activity.close();
  assert.deepEqual([await answer, left(closing.activity, signal)], [true, [0, 0]]);
});

test("the reading a finished turn starts tells whether work remains (#5539)", async () => {
  let terminal = true;
  const { activity } = observe(async () => ({ data: terminal ? [{ processId: "1" }] : [] }));
  const unseen = observe(async () => ({ data: [] }));
  assert.equal(await unseen.activity.settled(), false, "nothing was read yet, so it reads once");
  unseen.activity.close();
  activity.refresh();
  const first = activity.settled();
  activity.refresh(); // a reading overtaken by a newer event does not answer
  assert.equal(await first, true);
  terminal = false;
  activity.refresh();
  assert.equal(await activity.settled(), false);
  activity.refresh();
  const closing = activity.settled();
  activity.close();
  assert.equal(await closing, true, "never idle once closed");
  assert.equal(await activity.settled(), true);
});
