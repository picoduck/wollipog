import assert from "node:assert/strict";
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

test("a lookup that ran out of time is no answer: the wait lasts until a later one tells (#5539)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const slow of ["root", "child"]) for (const [later, expected, lookups] of [["idle", false, 2], ["working", true, 2], ["timeout", false, 2]] as const) {
    let calls = 0;
    const { activity } = observe(async (method, params) => {
      const { threadId } = params as { threadId: string };
      if (method === "thread/read") return { thread: { id: threadId, status: { type: "idle" } } };
      if (threadId !== slow) return { data: [] };
      if (++calls === 1 || later === "timeout") throw { requestTimeout: true };
      return { data: later === "working" ? [{ processId: "1" }] : [] };
    });
    activity.bind("root", "child");
    const answers: boolean[] = [];
    void activity.settled().then((running) => answers.push(running));
    await setImmediate();
    void activity.settled().then((running) => answers.push(running));
    await setImmediate();
    assert.deepEqual(answers, [], `${slow}: neither during that reading nor after it`);
    t.mock.timers.tick(5_000);
    await setImmediate();
    assert.deepEqual([answers, calls], [[expected, expected], lookups], `${slow}, then ${later}`);
    activity.close();
  }
});

test("the reading a finished turn starts tells whether work remains (#5539)", async () => {
  let terminal = true;
  const { activity } = observe(async () => ({ data: terminal ? [{ processId: "1" }] : [] }));
  assert.equal(await activity.settled(), false, "nothing was ever seen");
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
  assert.equal(await closing, false);
  assert.equal(await activity.settled(), false);
});
