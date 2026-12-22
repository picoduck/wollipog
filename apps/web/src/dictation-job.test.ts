import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.js";
import type { DictationChunk } from "./dictation-audio.js";
import { DictationJob, type DictationClient } from "./dictation-job.js";

const speech = (): DictationChunk => ({ pcm: new Float32Array(1_600), silent: false });
const refusal = (code: string, retryable: boolean, message = "It broke.") =>
  new ApiError(message, 502, code, { error: message, code, retryable });
const noSleep = () => Promise.resolve();

/** Answers each chunk from its own list of replies, in the order the chunks were added. */
function setup(replies: (string | Error)[][], cleanUp: DictationClient["dictationCleanUp"] = async (text) => ({ text: `<${text}>`, cleaned: true })) {
  const seen = new Map<Uint8Array, number>();
  const attempts: number[] = [];
  const heard: string[] = [];
  const client: DictationClient = {
    dictationTranscribe: async (wav) => {
      if (!seen.has(wav)) seen.set(wav, seen.size);
      const index = seen.get(wav)!;
      attempts.push(index);
      const reply = replies[index]!.shift()!;
      if (reply instanceof Error) throw reply;
      return { text: reply };
    },
    dictationCleanUp: cleanUp,
  };
  const job = new DictationJob(client, (text) => heard.push(text), noSleep);
  for (const _ of replies) job.add(speech());
  return { job, attempts, heard };
}

test("chunks are joined in the order they were spoken, whichever answers first", async () => {
  const release: ((text: string) => void)[] = [];
  const heard: string[] = [];
  const job = new DictationJob({
    dictationTranscribe: () => new Promise((resolve) => release.push((text) => resolve({ text }))),
    dictationCleanUp: async (text) => ({ text, cleaned: false }),
  }, (text) => heard.push(text));
  job.add(speech());
  job.add({ pcm: new Float32Array(1_600), silent: true });
  job.add(speech());
  assert.equal(release.length, 2, "a silent chunk is never sent");
  const finished = job.finish();
  release[1]!("second ");
  await new Promise((resolve) => setTimeout(resolve));
  release[0]!(" first");
  assert.deepEqual(await finished, { kind: "text", text: "first second", notice: null });
  assert.deepEqual(heard, ["second", "first second"]);
});

test("a chunk is tried three times when it may work, and once when it cannot", async () => {
  const busy = () => refusal("dictation_provider_busy", true);
  const third = setup([[busy(), new TypeError("fetch failed"), "ok"]]);
  assert.deepEqual(await third.job.finish(), { kind: "text", text: "<ok>", notice: null });
  assert.equal(third.attempts.length, 3);

  for (const [error, tries] of [
    [busy, 3], [() => new ApiError("Bad Gateway", 502), 3], [() => new ApiError("Slow down", 429), 3],
    [() => refusal("dictation_no_credit", false), 1], [() => new ApiError("Payload Too Large", 413), 1],
    [() => new ApiError("Not Found", 404), 1],
  ] as const) {
    const { job, attempts } = setup([[error(), error(), error()]]);
    assert.equal((await job.finish()).kind, "failed");
    assert.equal(attempts.length, tries);
  }
});

test("missing chunks leave one mark and a notice, and the rest is kept", async () => {
  const lost = () => refusal("dictation_model_unavailable", false, "The model is gone.");
  const { job } = setup([["start"], [lost()], [lost()], ["end"]]);
  assert.deepEqual(await job.finish(), {
    kind: "text",
    text: "<start […] end>",
    notice: "Part of the recording couldn't be transcribed, so […] marks what is missing. The model is gone.",
  });
});

test("when nothing could be transcribed the recording is kept and can be tried again", async () => {
  const rejected = () => refusal("dictation_key_rejected", false, "Your OpenRouter key was rejected.");
  const { job } = setup([[rejected(), rejected(), "one"], [rejected(), rejected(), "two"]]);
  assert.deepEqual(await job.finish(), { kind: "failed", reason: "Your OpenRouter key was rejected." });
  assert.equal((await job.finish()).kind, "failed");
  assert.deepEqual(await job.finish(), { kind: "text", text: "<one two>", notice: null });
});

test("a quiet piece beside failed ones is not a transcript: the recording is kept", async () => {
  const lost = () => refusal("dictation_no_credit", false, "Your OpenRouter key is out of credit.");
  const { job } = setup([["", ""], [lost(), "one"], [lost(), "two"]]);
  assert.deepEqual(await job.finish(), { kind: "failed", reason: "Your OpenRouter key is out of credit." });
  assert.deepEqual(await job.finish(), { kind: "text", text: "<one two>", notice: null });
});

test("speech the model heard no words in is kept, and another try may hear it", async () => {
  const { job, attempts } = setup([["", "one"], [" ", "two"]]);
  assert.deepEqual(await job.finish(), { kind: "failed", reason: "The transcription model heard no words." });
  assert.deepEqual(await job.finish(), { kind: "text", text: "<one two>", notice: null });
  assert.deepEqual(attempts, [0, 1, 0, 1], "the same recording is sent again");
});

test("cleaned text that lost the mark of a missing part is not used", async () => {
  const lost = () => refusal("dictation_model_unavailable", false, "The model is gone.");
  const { job } = setup([["start"], [lost()], ["end"]], async () => ({ text: "Start, end.", cleaned: true }));
  const outcome = await job.finish();
  assert.equal(outcome.kind === "text" && outcome.text, "start […] end");
});

test("a failed or empty cleanup gives the words as transcribed", async () => {
  const failed = setup([["um hello"]], async () => { throw refusal("dictation_timeout", true, "OpenRouter took too long to answer."); });
  assert.deepEqual(await failed.job.finish(), {
    kind: "text", text: "um hello",
    notice: "Cleanup didn't work, so your words were added as they were transcribed. OpenRouter took too long to answer.",
  });
  const empty = setup([["um hello"]], async () => ({ text: "  ", cleaned: true }));
  assert.deepEqual(await empty.job.finish(), {
    kind: "text", text: "um hello", notice: "Cleanup didn't work, so your words were added as they were transcribed.",
  });
});

test("silence is empty and never cleaned up", async () => {
  const never = async () => { throw new Error("cleaned up nothing"); };
  assert.deepEqual(await setup([], never).job.finish(), { kind: "empty" });
});

test("a request that never answers is ended by its deadline", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const signals: AbortSignal[] = [];
  const job = new DictationJob({
    dictationTranscribe: (_wav, signal) => { signals.push(signal); return new Promise(() => undefined); },
    dictationCleanUp: async (text) => ({ text, cleaned: true }),
  }, () => undefined, noSleep);
  job.add(speech());
  const finished = job.finish();
  for (let attempt = 0; attempt < 3; attempt++) {
    context.mock.timers.tick(14_000);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  }
  assert.deepEqual(await finished, { kind: "failed", reason: "The server took too long to answer." });
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true, true]);
});

test("many chunks go out four at a time, and discarding stops them", async () => {
  let open = 0;
  let most = 0;
  let sent = 0;
  const job = new DictationJob({
    dictationTranscribe: (_wav, signal) => new Promise((_resolve, reject) => {
      most = Math.max(most, ++open);
      sent++;
      signal.addEventListener("abort", () => { open--; reject(new Error("aborted")); });
    }),
    dictationCleanUp: async (text) => ({ text, cleaned: true }),
  }, () => undefined, noSleep);
  for (let index = 0; index < 10; index++) job.add(speech());
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(most, 4);
  job.discard();
  await job.finish();
  assert.equal(open, 0);
  assert.equal(sent, 4);
});
