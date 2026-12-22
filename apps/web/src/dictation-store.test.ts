import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ApiError } from "./api.js";
import type { DictationClient } from "./dictation-job.js";
import { DICTATION_LIMIT_MS, DictationStore, type DictationNotice, type StoreDictation } from "./dictation-store.js";

const VOICE = Float32Array.from({ length: 16_000 }, (_, index) => 0.3 * Math.sin(index / 5));
const flush = async () => { for (let turn = 0; turn < 60; turn++) await Promise.resolve(); };

/** A store with a fake microphone, a server that answers with what it is told, and no real waiting. */
function setup(options: { microphone?: () => Promise<void> } = {}) {
  let onSamples: (samples: Float32Array) => void = () => undefined;
  let onEnded: () => void = () => undefined;
  let open = 0;
  const signals: AbortSignal[] = [];
  const store = new DictationStore(async (samples, ended, signal) => {
    signals.push(signal);
    await options.microphone?.();
    onSamples = samples;
    onEnded = ended;
    open++;
    let live = true;
    return { stop: async () => { if (live) open--; live = false; } };
  });
  const server = { text: "hello", fail: null as Error | null };
  const client: DictationClient = {
    dictationTranscribe: async () => { if (server.fail) throw server.fail; return { text: server.text }; },
    dictationCleanUp: async (text) => ({ text: `${text}.`, cleaned: true }),
  };
  const notices: DictationNotice[] = [];
  store.onNotice((notice) => notices.push(notice));
  const stored: string[] = [];
  const saves = async (text: string) => { stored.push(text); return true; };
  const start = async (key = "a", save: StoreDictation = saves) => {
    store.start(key, client, save);
    await flush();
  };
  return {
    store, server, client, notices, stored, start, signals,
    speak: () => onSamples(VOICE), unplug: () => onEnded(), open: () => open,
    phase: (key = "a") => store.state(key).phase,
  };
}

const target = (store: DictationStore, key: string, answer: "inserted" | "wait" | "gone" = "inserted", message = false) => {
  const box = { texts: [] as string[], answer };
  const leave = store.registerTarget(key, { message, insert: (text) => { if (box.answer === "inserted") box.texts.push(text); return box.answer; } });
  return Object.assign(box, { leave });
};
const rejected = () => new ApiError("Your OpenRouter key was rejected.", 502, "dictation_key_rejected", { retryable: false });

test("speech goes into the draft it was started in, and the microphone closes", async () => {
  const { store, start, speak, open, phase, notices } = setup();
  const draft = target(store, "a");
  await start();
  assert.equal(phase(), "recording");
  assert.ok(store.state("a").startedAt !== null);
  speak();
  store.stop("a");
  assert.equal(phase(), "processing");
  await flush();
  assert.deepEqual(draft.texts, ["hello."]);
  assert.deepEqual([phase(), open(), notices.length], ["idle", 0, 0]);
});

test("a draft that left the screen gets its text in its stored copy, not the draft now showing", async () => {
  const { store, start, speak, stored } = setup();
  const first = target(store, "a");
  const second = target(store, "b");
  await start("a");
  speak();
  store.stop("a");
  first.leave();
  await flush();
  assert.deepEqual([stored, first.texts, second.texts], [["hello."], [], []]);
});

test("text for a draft that is gone is offered, never put elsewhere by itself", async () => {
  const { store, start, speak, notices } = setup();
  const other = target(store, "b", "inserted", true);
  await start("a", async () => false);
  speak();
  store.stop("a");
  await flush();
  assert.deepEqual(notices, [{ kind: "ready", text: "hello." }]);
  assert.deepEqual(other.texts, []);
  assert.equal(store.insertIntoMessage("hello."), true);
  assert.deepEqual(other.texts, ["hello."]);
  other.leave();
  assert.equal(store.insertIntoMessage("hello."), false);
});

test("text waits for a draft that is still loading", async () => {
  const { store, start, speak, stored, phase } = setup();
  const draft = target(store, "a", "wait");
  await start();
  speak();
  store.stop("a");
  await flush();
  assert.deepEqual([draft.texts, phase()], [[], "processing"]);
  draft.answer = "inserted";
  store.targetReady("a");
  await flush();
  assert.deepEqual([draft.texts, stored, phase()], [["hello."], [], "idle"]);

  // Left before it loaded: its stored copy takes the text.
  draft.answer = "wait";
  await start();
  speak();
  store.stop("a");
  await flush();
  draft.leave();
  await flush();
  assert.deepEqual(stored, ["hello."]);
});

test("text that waits too long is offered instead", async (context: TestContext) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, start, speak, notices, phase } = setup();
  target(store, "a", "wait");
  await start();
  speak();
  store.stop("a");
  await flush();
  // Asking again, as every render does, does not start the wait over.
  context.mock.timers.tick(6_000);
  store.targetReady("a");
  await flush();
  context.mock.timers.tick(4_000);
  assert.deepEqual([notices, phase()], [[{ kind: "ready", text: "hello." }], "idle"]);
});

test("a replaced draft never receives the old one's words, even after Try Again", async () => {
  const { store, server, start, speak, notices, phase } = setup();
  const draft = target(store, "a");
  await start();
  speak();
  store.retireTarget("a");
  assert.equal(phase(), "idle", "the new draft can be dictated into at once");
  await flush();
  assert.deepEqual([draft.texts, notices.splice(0)], [[], [{ kind: "ready", text: "hello." }]]);

  server.fail = rejected();
  await start();
  speak();
  store.stop("a");
  await flush();
  store.retireTarget("a");
  server.fail = null;
  const [failed] = notices.splice(0);
  assert.ok(failed?.kind === "failed");
  await failed.retry();
  assert.deepEqual([draft.texts, notices], [[], [{ kind: "ready", text: "hello." }]]);
});

test("a recording nothing could transcribe is kept for Try Again", async () => {
  const { store, server, start, speak, notices, phase } = setup();
  const draft = target(store, "a");
  server.fail = rejected();
  await start();
  speak();
  store.stop("a");
  await flush();
  const [notice] = notices;
  assert.ok(notice?.kind === "failed");
  assert.equal(notice.reason, "Your OpenRouter key was rejected.");
  assert.equal(phase(), "idle");
  await assert.rejects(notice.retry(), { message: "Your OpenRouter key was rejected." });
  assert.equal(notices.length, 1, "a failed retry is reported by the notice that ran it");
  server.fail = null;
  const retried = notice.retry();
  assert.equal(phase(), "processing");
  await retried;
  assert.deepEqual([draft.texts, phase()], [["hello."], "idle"]);
});

test("a microphone granted after the person stopped is closed again", async () => {
  let grant: () => void = () => undefined;
  const { store, start, phase, open, notices } = setup({ microphone: () => new Promise((resolve) => { grant = resolve; }) });
  await start();
  assert.equal(phase(), "starting");
  store.stop("a");
  assert.equal(phase(), "idle");
  grant();
  await flush();
  assert.deepEqual([open(), phase(), notices.length], [0, "idle", 0]);
});

test("ending dictation before the microphone is ready calls its opening off", async () => {
  const { store, start, phase, signals, notices } = setup({ microphone: () => new Promise(() => undefined) });
  await start();
  store.stop("a");
  await start();
  store.discard("a");
  assert.deepEqual([signals.map((signal) => signal.aborted), phase(), notices], [[true, true], "idle", []]);
  // Someone who held the mic was talking to it.
  await start();
  store.stop("a", { spoken: true });
  assert.match((notices[0] as { message: string }).message, /wasn't ready yet, so nothing was recorded/);
});

test("a draft reopened while its stored copy is being written takes the text itself", async () => {
  const { store, start, speak, notices } = setup();
  let read: () => void = () => undefined;
  const draft = target(store, "a");
  await start("a", async (_text, claim) => {
    await new Promise<void>((resolve) => { read = resolve; });
    return claim();
  });
  speak();
  store.stop("a");
  draft.leave();
  await flush();
  const again = target(store, "a");
  read();
  await flush();
  assert.deepEqual([draft.texts, again.texts, notices], [[], ["hello."], []]);
});

test("recordings that reach a stored draft together are both kept in it", async () => {
  const { store, server, start, speak, notices } = setup();
  let draft = "Draft:";
  const save: StoreDictation = async (text) => {
    const before = draft;
    await flush();
    draft = `${before} ${text}`;
    return true;
  };
  const retries: (() => Promise<void>)[] = [];
  server.fail = rejected();
  for (let count = 0; count < 2; count++) {
    await start("a", save);
    speak();
    store.stop("a");
    await flush();
    const [failed] = notices.splice(0);
    assert.ok(failed?.kind === "failed");
    retries.push(failed.retry);
  }
  server.fail = null;
  await Promise.all(retries.map((retry) => retry()));
  assert.equal(draft, "Draft: hello. hello.");
  assert.deepEqual(notices, []);
});

for (const saved of [true, false]) test(`words being written to a stored draft can no longer be discarded, and ${saved ? "are in it" : "are offered if the write fails"}`, async () => {
  const { store, start, speak, notices, phase } = setup();
  let finish: (saved: boolean) => void = () => {};
  await start("a", async (_text, claim) => claim() && new Promise<boolean>((resolve) => { finish = resolve; }));
  speak();
  store.stop("a");
  await flush();
  const back = target(store, "a");
  assert.equal(phase(), "idle", "nothing is left to discard");
  store.discard("a");
  finish(saved);
  await flush();
  assert.deepEqual(back.texts, []);
  assert.deepEqual(notices, saved ? [] : [{ kind: "ready", text: "hello." }]);
});

for (const [change, act] of [
  ["its draft is replaced", (store: DictationStore) => store.retireTarget("a")],
  ["its words are discarded", (store: DictationStore) => store.discard("a")],
] as const) test(`a stored write that waits its turn is dropped once ${change}`, async () => {
  const { store, start, speak, notices } = setup();
  let release = () => {};
  const written: string[] = [];
  const stop = async (save: StoreDictation) => {
    await start("a", save);
    speak();
    store.stop("a");
    await flush();
  };
  // Holds the key's turn, as another recording still being written does.
  const holding = new Promise<void>((resolve) => { release = resolve; });
  await stop(async () => { await holding; return true; });
  store.retireTarget("a");
  await stop(async (text) => { written.push(text); return true; });
  const back = target(store, "a");
  act(store);
  back.leave();
  release();
  await flush();
  assert.deepEqual([written, back.texts], [[], []]);
  assert.deepEqual(notices, change === "its draft is replaced" ? [{ kind: "ready", text: "hello." }] : []);
});

test("a refused microphone is reported and nothing records", async () => {
  const error = new DOMException("no", "NotAllowedError");
  const { start, phase, notices } = setup({ microphone: () => Promise.reject(error) });
  await start();
  assert.deepEqual([phase(), notices], ["idle", [{ kind: "microphone", error }]]);
});

test("an unplugged microphone and the 10-minute limit both keep what was said", async (context: TestContext) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, start, speak, unplug, notices } = setup();
  const draft = target(store, "a");
  await start();
  speak();
  unplug();
  await flush();
  assert.deepEqual(draft.texts, ["hello."]);
  await start();
  speak();
  context.mock.timers.tick(DICTATION_LIMIT_MS);
  await flush();
  assert.deepEqual(draft.texts, ["hello.", "hello."]);
  assert.match((notices[0] as { message: string }).message, /10-minute limit/);
});

test("discard drops the words, and starting elsewhere finishes the first recording", async () => {
  const { store, start, speak, open, phase, notices } = setup();
  const first = target(store, "a");
  const second = target(store, "b");
  await start("a");
  speak();
  store.discard("a");
  await flush();
  assert.deepEqual([first.texts, open(), phase("a"), notices.length], [[], 0, "idle", 0]);

  await start("a");
  speak();
  await start("b");
  assert.deepEqual([phase("b"), open()], ["recording", 1]);
  assert.deepEqual([first.texts, second.texts], [["hello."], []]);
  store.discard("b");
});

test("silence adds nothing and says so", async () => {
  const { store, start, notices } = setup();
  const draft = target(store, "a");
  await start();
  store.stop("a");
  await flush();
  assert.deepEqual([draft.texts, notices], [[], [{ kind: "info", message: "No speech was heard, so nothing was added." }]]);
});
