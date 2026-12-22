import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { DICTATION_SAMPLE_RATE } from "./dictation-audio.js";
import { startDictationCapture } from "./dictation-capture.js";

const flush = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); };

/** The browser's audio interfaces, as far as the microphone needs them, with each step under control. */
async function withBrowser(
  options: { module?: Promise<void>; resume?: Promise<void>; rate?: number; close?: Promise<void> },
  run: (browser: {
    start: (signal?: AbortSignal) => Promise<{ stop(): Promise<void> }>;
    hear: (samples: Float32Array) => void;
    track: EventTarget;
    contexts: (EventTarget & { state: string; sampleRate: number })[];
    live: () => boolean;
    heard: number[];
    ended: () => number;
  }) => Promise<void>,
): Promise<void> {
  mock.timers.enable({ apis: ["setTimeout"] });
  let live = true;
  let ended = 0;
  const heard: number[] = [];
  const track = Object.assign(new EventTarget(), { stop: () => { live = false; } });
  const contexts: (EventTarget & { state: string; sampleRate: number })[] = [];
  const ports: { onmessage: ((event: { data: Float32Array }) => void) | null }[] = [];
  const node = { connect: (next: unknown) => next, gain: { value: 1 } };
  class Context extends EventTarget {
    state = options.resume ? "suspended" : "running";
    sampleRate: number;
    destination = node;
    audioWorklet = { addModule: () => options.module ?? Promise.resolve() };
    constructor({ sampleRate }: { sampleRate?: number } = {}) {
      super();
      this.sampleRate = sampleRate ?? options.rate!;
      contexts.push(this);
    }
    createMediaStreamSource() {
      if (options.rate && this.sampleRate !== options.rate) throw new DOMException("different sample-rate", "NotSupportedError");
      return node;
    }
    createGain() { return node; }
    async resume() { await options.resume; this.state = "running"; }
    close() { this.state = "closed"; return options.close ?? Promise.resolve(); }
  }
  class Worklet { port = ports[ports.push({ onmessage: null }) - 1]!; connect(next: unknown) { return next; } }
  const names = { AudioContext: Context, AudioWorkletNode: Worklet,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } } };
  const before = Object.keys(names).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(names)) Object.defineProperty(globalThis, name, { configurable: true, value });
  try {
    await run({
      start: (signal = new AbortController().signal) =>
        startDictationCapture((samples) => heard.push(samples.length), () => { ended++; }, signal),
      hear: (data) => ports.at(-1)?.onmessage?.({ data }),
      track, contexts, live: () => live, heard, ended: () => ended,
    });
  } finally {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    mock.timers.reset();
  }
}

test("sound arrives at 16 kHz until the person stops, and stopping is not the microphone ending", () =>
  withBrowser({}, async ({ start, hear, live, heard, ended, contexts, track }) => {
    const capture = await start();
    hear(new Float32Array(128));
    const stopped = capture.stop();
    hear(new Float32Array(64));
    assert.deepEqual([heard, live()], [[128, 64], true], "sound already on its way is kept");
    mock.timers.tick(150);
    await stopped;
    track.dispatchEvent(new Event("ended"));
    contexts[0]!.dispatchEvent(new Event("statechange"));
    assert.deepEqual([live(), contexts[0]!.state, ended()], [false, "closed", 0]);
  }));

test("a browser that keeps the microphone's own rate is resampled", () =>
  withBrowser({ rate: 48_000 }, async ({ start, hear, heard, contexts }) => {
    await start();
    assert.deepEqual(contexts.map(({ sampleRate, state }) => [sampleRate, state]),
      [[DICTATION_SAMPLE_RATE, "closed"], [48_000, "running"]]);
    hear(new Float32Array(480));
    assert.deepEqual(heard, [160]);
  }));

test("an unplugged microphone, or a call that takes it, is reported", async () => {
  await withBrowser({}, async ({ start, track, ended }) => {
    await start();
    track.dispatchEvent(new Event("ended"));
    assert.equal(ended(), 1);
  });
  await withBrowser({}, async ({ start, contexts, ended }) => {
    await start();
    contexts[0]!.dispatchEvent(new Event("statechange"));
    assert.equal(ended(), 0, "still running");
    contexts[0]!.state = "interrupted";
    contexts[0]!.dispatchEvent(new Event("statechange"));
    assert.equal(ended(), 1);
  });
});

test("ending dictation closes a microphone that is still starting at once", async () => {
  for (const stalled of [{ module: new Promise<void>(() => undefined) }, { resume: new Promise<void>(() => undefined) }]) {
    await withBrowser(stalled, async ({ start, live }) => {
      const cancel = new AbortController();
      const opening = start(cancel.signal);
      await flush();
      assert.equal(live(), true);
      cancel.abort();
      assert.equal(live(), false);
      await assert.rejects(opening, { name: "AbortError" });
    });
  }
  await withBrowser({}, async ({ start, live }) => {
    await assert.rejects(start(AbortSignal.abort()), { name: "AbortError" });
    assert.equal(live(), false, "granted after the person gave up");
  });
});

test("a microphone that never starts is closed after ten seconds", () =>
  withBrowser({ module: new Promise(() => undefined) }, async ({ start, live }) => {
    const opening = assert.rejects(start(), { name: "TimeoutError" });
    await flush();
    mock.timers.tick(10_000);
    await opening;
    assert.equal(live(), false);
  }));

test("a browser that never finishes closing its audio does not hold up the words", () =>
  withBrowser({ close: new Promise(() => undefined) }, async ({ start, live }) => {
    const stopped = (await start()).stop();
    mock.timers.tick(150);
    await stopped;
    assert.equal(live(), false);
  }));
