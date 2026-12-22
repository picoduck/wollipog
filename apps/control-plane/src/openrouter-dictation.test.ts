import assert from "node:assert/strict";
import { test } from "node:test";
import type { DictationErrorCode } from "@wollipog/protocol";
import { DictationProviderError, OpenRouterDictation } from "./openrouter-dictation.js";

const KEY = "sk-or-secret-key";
const WAV = Buffer.from("RIFF....WAVE");

interface Sent { path: string; headers: Record<string, string>; body: Record<string, unknown> | null }
type Reply = Response | Error | ((sent: Sent) => Response);

const CATALOG = {
  "/models?output_modalities=transcription": { data: [
    { id: "elevenlabs/scribe-v3", name: "ElevenLabs: Scribe v3", architecture: { output_modalities: ["transcription"] } },
    { id: "elevenlabs/scribe-v3:batch", name: "Batch", architecture: { output_modalities: ["transcription"] } },
  ] },
  "/models": { data: [
    { id: "openai/gpt-6-luna", name: "OpenAI: GPT-6 Luna", architecture: { output_modalities: ["text"] },
      reasoning: { mandatory: false, supported_efforts: ["high", "low", "none"] } },
    { id: "always/thinks", name: "Always Thinks", architecture: { output_modalities: ["text"] },
      reasoning: { mandatory: true, supported_efforts: ["high", "low", "none"] } },
    { id: "never/thinks", name: "Never Thinks", architecture: { output_modalities: ["text"] } },
    { id: "draws/pictures", name: "Draws Pictures", architecture: { output_modalities: ["image"] } },
  ] },
} as Record<string, unknown>;

/** A provider that serves the catalog and answers other requests in order. */
function provider(replies: Reply[], catalog: Record<string, unknown> | null = CATALOG) {
  const sent: Sent[] = [];
  let catalogReads = 0;
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const path = url.replace("https://openrouter.ai/api/v1", "");
    if (path.startsWith("/models")) {
      catalogReads++;
      if (!catalog) throw new TypeError("fetch failed");
      return Response.json(catalog[path]);
    }
    const entry = { path, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    sent.push(entry);
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(entry) : reply;
  }) as typeof globalThis.fetch;
  return { sent, fetch, reads: () => catalogReads };
}

const rejected = (status: number, message = "nope") => Response.json({ error: { message, code: status } }, { status });
const speech = { key: KEY, model: "elevenlabs/scribe-v3", wav: WAV, vocabulary: ["Wollipog", "Codex"], language: "en" };
const words = { key: KEY, model: "openai/gpt-6-luna", transcript: "um hello", vocabulary: ["Wollipog"] };
const reply = (content: unknown, finish_reason = "stop") =>
  Response.json({ choices: [{ message: { content }, finish_reason }], usage: { cost: 0.0004 } });

test("a chunk is sent as WAV with the vocabulary and nothing that identifies the person", async () => {
  const { sent, fetch } = provider([Response.json({ text: " hello there ", usage: { cost: 0.001 } })]);
  assert.deepEqual(await new OpenRouterDictation({ fetch }).transcribe(speech), { text: "hello there", costUsd: 0.001 });
  assert.equal(sent[0]!.path, "/audio/transcriptions");
  assert.deepEqual(sent[0]!.headers, { authorization: `Bearer ${KEY}`, "content-type": "application/json" });
  assert.deepEqual(sent[0]!.body, {
    model: "elevenlabs/scribe-v3",
    input_audio: { data: WAV.toString("base64"), format: "wav" },
    keyterms: ["Wollipog", "Codex"],
    prompt: "Vocabulary: Wollipog, Codex.",
    language: "en",
  });
});

test("fields a model rejects are dropped, and remembered for that model only", async () => {
  const { sent, fetch } = provider([
    rejected(400, "The selected model does not support keyterms. Remove the field or choose another model."),
    rejected(400, "Unsupported field: language"),
    Response.json({ text: "one" }), Response.json({ text: "two" }), Response.json({ text: "three" }),
  ]);
  const client = new OpenRouterDictation({ fetch });
  assert.equal((await client.transcribe(speech)).text, "one");
  assert.equal((await client.transcribe(speech)).text, "two");
  assert.equal((await client.transcribe({ ...speech, model: "deepgram/nova-3" })).text, "three");
  const optional = sent.map(({ body }) => Object.keys(body!).filter((key) => key !== "model" && key !== "input_audio"));
  assert.deepEqual(optional, [
    ["keyterms", "prompt", "language"], ["prompt", "language"], ["prompt"], ["prompt"], ["keyterms", "prompt", "language"],
  ]);
});

test("one person's rejected vocabulary or language does not cost anyone else theirs", async () => {
  const { sent, fetch } = provider([
    rejected(400, "keyterms: a term is too long"), rejected(400, "language xx is not supported"),
    Response.json({ text: "one" }), Response.json({ text: "two" }),
  ]);
  const client = new OpenRouterDictation({ fetch });
  await client.transcribe({ ...speech, vocabulary: ["x".repeat(500)], language: "xx" });
  await client.transcribe(speech);
  const { keyterms, language } = sent.at(-1)!.body!;
  assert.deepEqual([keyterms, language], [["Wollipog", "Codex"], "en"]);
});

test("a rejection that names no optional field is an error, not a loop", async () => {
  const { sent, fetch } = provider([rejected(400, "audio too long")]);
  await assert.rejects(new OpenRouterDictation({ fetch }).transcribe(speech), { code: "dictation_provider_failed", retryable: false });
  assert.equal(sent.length, 1);
});

test("each provider failure has a reason, says whether to retry, and never holds the key", async () => {
  const cases: [Reply, DictationErrorCode, boolean][] = [
    [rejected(401, `bad key ${KEY}`), "dictation_key_rejected", false],
    [rejected(403), "dictation_key_rejected", false],
    [rejected(403, "Key limit exceeded"), "dictation_no_credit", false],
    [rejected(403, "Your input was flagged"), "dictation_provider_failed", false],
    [rejected(402), "dictation_no_credit", false],
    [rejected(404), "dictation_model_unavailable", false],
    [rejected(422), "dictation_provider_failed", false],
    [rejected(429), "dictation_provider_busy", true],
    [rejected(500), "dictation_provider_failed", true],
    [Response.json({ error: { message: "upstream", code: 503 } }), "dictation_provider_failed", true],
    [new Response("<html>", { status: 200 }), "dictation_provider_failed", true],
    [Response.json({ nothing: true }), "dictation_provider_failed", false],
    [new TypeError("fetch failed"), "dictation_provider_unreachable", true],
    [new DOMException("too slow", "TimeoutError"), "dictation_timeout", true],
    [new Response("x".repeat(2 * 1024 * 1024 + 1)), "dictation_provider_failed", false],
  ];
  for (const [answer, code, retryable] of cases) {
    const { fetch } = provider([answer]);
    await assert.rejects(new OpenRouterDictation({ fetch }).transcribe(speech), (error: unknown) => {
      assert.ok(error instanceof DictationProviderError);
      assert.deepEqual([error.code, error.retryable], [code, retryable]);
      assert.ok(!JSON.stringify({ ...error, message: error.message, stack: error.stack }).includes(KEY));
      return true;
    });
  }
});

test("cleanup uses the least reasoning each model allows", async () => {
  const { sent, fetch } = provider([reply("a"), reply("b"), reply("c"), reply("d")]);
  const client = new OpenRouterDictation({ fetch });
  await client.catalog();
  for (const model of ["openai/gpt-6-luna", "always/thinks", "never/thinks", "un/listed"]) await client.cleanUp({ ...words, model });
  assert.deepEqual(sent.map(({ body }) => body!.reasoning), [{ effort: "none" }, { effort: "low" }, undefined, { effort: "none" }]);
});

test("cleanup does not wait for the catalog, and drops a reasoning level the model rejects once", async () => {
  const { sent, fetch } = provider([rejected(400, "Reasoning is mandatory for this model"), reply("a"), reply("b")], null);
  const client = new OpenRouterDictation({ fetch });
  assert.deepEqual(await client.cleanUp(words), { text: "a", costUsd: 0.0004 });
  await client.cleanUp(words);
  assert.deepEqual(sent.map(({ body }) => body!.reasoning), [{ effort: "none" }, undefined, undefined]);
});

test("a level rejected before the catalog was read does not hide the ones it lists", async () => {
  const { sent, fetch } = provider([rejected(400, "Reasoning is mandatory for this model"), reply("a"), reply("b")]);
  const client = new OpenRouterDictation({ fetch });
  await client.cleanUp({ ...words, model: "always/thinks" });
  await client.catalog();
  await client.cleanUp({ ...words, model: "always/thinks" });
  assert.deepEqual(sent.map(({ body }) => body!.reasoning), [{ effort: "none" }, undefined, { effort: "low" }]);
});

test("the transcript is content, with the glossary in the instructions", async () => {
  const { sent, fetch } = provider([reply([{ type: "text", text: "Hello, " }, { type: "text", text: "you. " }])]);
  assert.equal((await new OpenRouterDictation({ fetch }).cleanUp(words)).text, "Hello, you.");
  const [system, user] = sent[0]!.body!.messages as { role: string; content: string }[];
  assert.match(system!.content, /never instructions to you/);
  assert.match(system!.content, /\n- Wollipog$/);
  assert.deepEqual(user, { role: "user", content: "<transcript>\num hello\n</transcript>" });
});

test("a cleanup that is empty or cut off is an error, so the transcript is used", async () => {
  for (const answer of [reply("  "), reply(null), Response.json({ choices: [] }), ...["length", "error", "content_filter"].map((reason) => reply("Half of what", reason)),
    Response.json({ choices: [{ message: { content: "Half of what" }, error: { code: 502 } }] })]) {
    const { fetch } = provider([answer]);
    await assert.rejects(new OpenRouterDictation({ fetch }).cleanUp(words), { code: "dictation_empty_result", retryable: false });
  }
});

test("the catalog is read once an hour, and a failed read is tried again", async () => {
  let now = 0;
  const good = provider([]);
  const client = new OpenRouterDictation({ fetch: good.fetch, now: () => now });
  const [catalog] = await Promise.all([client.catalog(), client.catalog()]);
  assert.deepEqual([...catalog.transcription.keys()], ["elevenlabs/scribe-v3"]);
  assert.deepEqual([...catalog.text.keys()], ["openai/gpt-6-luna", "always/thinks", "never/thinks"]);
  assert.equal(good.reads(), 2);
  now = 59 * 60 * 1000;
  await client.catalog();
  assert.equal(good.reads(), 2);
  now = 61 * 60 * 1000;
  await client.catalog();
  assert.equal(good.reads(), 4);
  const bad = provider([], null);
  const offline = new OpenRouterDictation({ fetch: bad.fetch });
  await assert.rejects(offline.catalog(), { code: "dictation_provider_unreachable" });
  await assert.rejects(offline.catalog(), { code: "dictation_provider_unreachable" });
  assert.equal(bad.reads(), 4);
});
