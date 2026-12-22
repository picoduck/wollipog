import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { DEFAULT_DICTATION_SETTINGS, type DictationSettings, type OrganizationRole } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { DictationKeys } from "./dictation-keys.js";
import { CLEANUPS_PER_MINUTE, registerDictationRoutes } from "./dictation-route.js";
import {
  humanGlobalResourceAuthorizationError,
  mutationAuthorizationError,
  type AuthPrincipal,
  type HumanPrincipal,
} from "./identity.js";
import { DictationProviderError, type DictationCatalog } from "./openrouter-dictation.js";

const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE"), Buffer.alloc(64)]);
const SPOKEN = "um the secret plan";

function catalogOf(transcription: string[], text: string[]): DictationCatalog {
  const models = (ids: string[]) => new Map(ids.map((id) => [id, { id, name: id, reasoning: null }]));
  return { transcription: models(transcription), text: models(text) };
}

async function withRoutes(run: (context: {
  app: ReturnType<typeof Fastify>;
  as: (role: OrganizationRole | null, userId?: string) => void;
  calls: Record<string, unknown>[];
  provider: { transcribe: (input: { key: string }) => Promise<{ text: string; costUsd: number | null }>;
    cleanUp: (input: { key: string }) => Promise<{ text: string; costUsd: number | null }>; catalog: () => Promise<DictationCatalog> };
  logs: Record<string, unknown>[];
  tick: (ms: number) => void;
  local: { userId: string };
}) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "dictation-route-"));
  const db = ControlPlaneDb.open(":memory:");
  const local = db.localIdentityContext();
  let principal: AuthPrincipal | null = null;
  let clock = 1_000_000;
  const calls: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  const provider = {
    transcribe: async (input: { key: string }) => { calls.push(input); return { text: SPOKEN, costUsd: 0.001 }; },
    cleanUp: async (input: { key: string }) => { calls.push(input); return { text: "The secret plan.", costUsd: null }; },
    catalog: async () => catalogOf(["elevenlabs/scribe-v3", "other/speech"], ["openai/gpt-6-luna", "other/text"]),
  };
  const app = Fastify();
  registerDictationRoutes(app, {
    db, keys: new DictationKeys(join(root, "keys")), provider, requestPrincipal: () => principal,
    log: { info: (fields) => { logs.push(fields); } }, now: () => clock,
  });
  const as = (role: OrganizationRole | null, userId = local.userId) => {
    principal = role && { kind: "human", actorId: userId, userId, userName: "Someone", organizationId: local.organizationId,
      organizationName: local.organizationName, role, deviceId: null, localBootstrap: false } satisfies HumanPrincipal;
  };
  as("owner");
  try {
    await run({ app, as, calls, provider, logs, tick: (ms) => { clock += ms; }, local });
  } finally {
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const speak = { method: "POST", url: "/api/dictation/transcriptions", headers: { "content-type": "audio/wav" }, payload: WAV } as const;
const tidy = { method: "POST", url: "/api/dictation/cleanups", payload: { transcript: SPOKEN } } as const;
const putKey = (kind: string, apiKey: string) => ({ method: "PUT", url: `/api/dictation/keys/${kind}`, payload: { apiKey } } as const);

test("the view says which key is in use and never holds one", () => withRoutes(async ({ app, as, calls }) => {
  const read = async () => (await app.inject({ method: "GET", url: "/api/dictation" })).json();
  assert.deepEqual(await read(), {
    settings: DEFAULT_DICTATION_SETTINGS,
    keys: { personal: false, organization: false, inUse: null },
    canManageOrganizationKey: true,
  });
  const shared = await app.inject(putKey("organization", "sk-or-shared"));
  assert.deepEqual(shared.json().keys, { personal: false, organization: true, inUse: "organization" });
  assert.match(shared.headers["cache-control"] as string, /private, no-store/);
  const own = await app.inject(putKey("personal", "sk-or-own"));
  assert.deepEqual(own.json().keys, { personal: true, organization: true, inUse: "personal" });
  assert.ok(!own.body.includes("sk-or"));
  await app.inject(speak);
  assert.equal(calls.at(-1)!.key, "sk-or-own");
  assert.deepEqual((await app.inject({ method: "DELETE", url: "/api/dictation/keys/personal" })).json().keys,
    { personal: false, organization: true, inUse: "organization" });
  await app.inject(speak);
  assert.equal(calls.at(-1)!.key, "sk-or-shared");

  as("operator");
  assert.equal((await read()).canManageOrganizationKey, false);
}));

test("only owners and admins change the organization's key", () => withRoutes(async ({ app, as }) => {
  for (const [role, status] of [["admin", 200], ["operator", 403], ["viewer", 403]] as const) {
    as(role);
    assert.equal((await app.inject(putKey("organization", "sk-or-shared"))).statusCode, status, role);
    assert.equal((await app.inject({ method: "DELETE", url: "/api/dictation/keys/organization" })).statusCode, status, role);
  }
}));

test("the API gates let members dictate, keep viewers read-only, and refuse agents", () => withRoutes(async ({ app, as }) => {
  as("operator");
  const person = (role: OrganizationRole) => ({ kind: "human", role, organizationId: "org_any" }) as HumanPrincipal;
  for (const path of ["/api/dictation", "/api/dictation/transcriptions", "/api/dictation/keys/personal"]) {
    assert.equal(humanGlobalResourceAuthorizationError("POST", path, person("operator")), null);
    assert.equal(mutationAuthorizationError("POST", path, person("operator")), null);
    assert.match(mutationAuthorizationError("POST", path, person("viewer"))!, /read-only/);
  }
  as(null);
  for (const request of [speak, tidy, putKey("personal", "sk-or-own"), { method: "GET", url: "/api/dictation" } as const]) {
    assert.equal((await app.inject(request)).statusCode, 403);
  }
}));

test("one person's key never serves another", () => withRoutes(async ({ app, as, calls }) => {
  await app.inject(putKey("personal", "sk-or-own"));
  as("operator", "user_other");
  const refused = await app.inject(speak);
  assert.equal(refused.statusCode, 409);
  assert.deepEqual(refused.json(), { error: "Voice dictation needs an OpenRouter API key.", code: "dictation_no_key", retryable: false });
  // Nothing in a request chooses a key.
  for (const payload of [{ transcript: "hi", userId: "x" }, { transcript: "hi", keySource: "personal" }, { transcript: 4 }, [], { transcript: " " }]) {
    assert.equal((await app.inject({ ...tidy, payload })).statusCode, 400);
  }
  assert.deepEqual(calls, []);
}));

test("a chunk must be a WAV recording of at most 1 MB", () => withRoutes(async ({ app, calls }) => {
  await app.inject(putKey("personal", "sk-or-own"));
  assert.deepEqual((await app.inject(speak)).json(), { text: SPOKEN });
  assert.deepEqual({ ...calls[0], wav: null }, {
    key: "sk-or-own", model: "elevenlabs/scribe-v3", wav: null,
    vocabulary: DEFAULT_DICTATION_SETTINGS.vocabulary, language: null,
  });
  assert.equal((await app.inject({ ...speak, payload: Buffer.from("not a recording at all, though it is long enough") })).statusCode, 415);
  assert.equal((await app.inject({ ...speak, headers: { "content-type": "application/json" }, payload: "{}" })).statusCode, 415);
  assert.equal((await app.inject({ ...speak, payload: Buffer.concat([WAV, Buffer.alloc(1024 * 1024)]) })).statusCode, 413);
  assert.equal(calls.length, 1);
}));

test("cleanup can be off, and then the transcript comes back untouched", () => withRoutes(async ({ app, calls }) => {
  await app.inject(putKey("personal", "sk-or-own"));
  assert.deepEqual((await app.inject(tidy)).json(), { text: "The secret plan.", cleaned: true });
  await app.inject({ method: "PATCH", url: "/api/dictation", payload: { cleanup: { kind: "off" } } });
  assert.deepEqual((await app.inject(tidy)).json(), { text: SPOKEN, cleaned: false });
  assert.equal(calls.length, 1);
}));

test("a newly chosen model is checked with OpenRouter, a saved one is not", () => withRoutes(async ({ app, provider }) => {
  const save = (change: Partial<DictationSettings>) =>
    app.inject({ method: "PATCH", url: "/api/dictation", payload: change });
  assert.equal((await save({ transcriptionModel: "other/speech" })).statusCode, 200);
  assert.equal((await save({ cleanup: { kind: "openrouter", model: "other/text" } })).statusCode, 200);
  // The right name of the wrong kind of model.
  const wrong = await save({ transcriptionModel: "other/text" });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error, "OpenRouter has no transcription model called other/text.");
  assert.equal((await save({ cleanup: { kind: "openrouter", model: "gone/model" } })).json().error,
    "OpenRouter has no text model called gone/model.");
  assert.equal((await save({ language: "english" })).statusCode, 400);

  provider.catalog = async () => { throw new DictationProviderError("dictation_provider_unreachable", true); };
  assert.equal((await save({ transcriptionModel: "deepgram/nova-3" })).statusCode, 200);
  assert.equal((await save({ cleanup: { kind: "openrouter", model: "other/text" } })).statusCode, 200, "saved before");
  assert.equal((await save({ cleanup: { kind: "openrouter", model: "new/text" } })).statusCode, 503);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/dictation/models" })).json().cleanup[0],
    { id: "openai/gpt-6-luna", name: "OpenAI GPT-6 Luna", available: null });
  provider.catalog = async () => catalogOf(["elevenlabs/scribe-v3"], []);
  const models = (await app.inject({ method: "GET", url: "/api/dictation/models" })).json();
  assert.deepEqual(models.transcription.map(({ available }: { available: boolean }) => available), [true, false, false, false]);
  // A page that still offers a recommended model OpenRouter has withdrawn cannot choose it.
  assert.equal((await save({ transcriptionModel: "openai/gpt-transcribe" })).json().error,
    "OpenRouter has no transcription model called openai/gpt-transcribe.");
  assert.equal((await save({ language: "de" })).statusCode, 200, "a withdrawn model saved before stops nothing else");
}));

test("a change leaves every other setting as it was saved last", () => withRoutes(async ({ app, provider }) => {
  const save = async (payload: object) => app.inject({ method: "PATCH", url: "/api/dictation", payload });
  await save({ vocabulary: ["Tailscale"] });
  assert.deepEqual((await save({ language: "de" })).json().settings,
    { ...DEFAULT_DICTATION_SETTINGS, vocabulary: ["Tailscale"], language: "de" });
  // Saved while another change waits for OpenRouter's catalog.
  const { catalog } = provider;
  provider.catalog = async () => { await save({ vocabulary: ["Kubernetes"] }); return catalog(); };
  assert.deepEqual((await save({ transcriptionModel: "other/speech" })).json().settings,
    { ...DEFAULT_DICTATION_SETTINGS, transcriptionModel: "other/speech", vocabulary: ["Kubernetes"], language: "de" });
  for (const bad of [[], { apiKey: "sk-or-x" }, { language: "German" }]) assert.equal((await save(bad)).statusCode, 400);
}));

test("a provider failure names the key in use, is never a 401, and never switches keys", () => withRoutes(async ({ app, provider, calls }) => {
  await app.inject(putKey("personal", "sk-or-own"));
  await app.inject(putKey("organization", "sk-or-shared"));
  provider.transcribe = async (input) => { calls.push(input); throw new DictationProviderError("dictation_key_rejected", false, 401); };
  const own = await app.inject(speak);
  assert.equal(own.statusCode, 502);
  assert.deepEqual(own.json(), {
    error: "Your OpenRouter key was rejected.", code: "dictation_key_rejected", retryable: false, keySource: "personal",
  });
  await app.inject({ method: "DELETE", url: "/api/dictation/keys/personal" });
  assert.equal((await app.inject(speak)).json().error, "The organization's OpenRouter key was rejected.");
  assert.deepEqual(calls.map(({ key }) => key), ["sk-or-own", "sk-or-shared"]);
  provider.transcribe = async () => { throw new DictationProviderError("dictation_timeout", true); };
  const slow = await app.inject(speak);
  assert.deepEqual([slow.statusCode, slow.json().retryable], [504, true]);
}));

test("requests are limited per person", () => withRoutes(async ({ app, as, tick }) => {
  await app.inject(putKey("organization", "sk-or-shared"));
  for (let index = 0; index < CLEANUPS_PER_MINUTE; index++) assert.equal((await app.inject(tidy)).statusCode, 200);
  assert.equal((await app.inject(tidy)).json().code, "dictation_rate_limited");
  as("operator", "user_other");
  assert.equal((await app.inject(tidy)).statusCode, 200);
  as("owner");
  tick(60_001);
  assert.equal((await app.inject(tidy)).statusCode, 200);
}));

test("logs hold sizes and outcomes, never speech, text or keys", () => withRoutes(async ({ app, logs, provider }) => {
  await app.inject(putKey("personal", "sk-or-own"));
  await app.inject(speak);
  await app.inject(tidy);
  provider.cleanUp = async () => { throw new DictationProviderError("dictation_provider_busy", true, 429); };
  await app.inject(tidy);
  assert.deepEqual(logs, [
    { event: "dictation", operation: "transcription", model: "elevenlabs/scribe-v3", inputSize: WAV.length, keySource: "personal",
      durationMs: 0, outcome: "ok", outputSize: SPOKEN.length, costUsd: 0.001 },
    { event: "dictation", operation: "cleanup", model: "openai/gpt-6-luna", inputSize: SPOKEN.length, keySource: "personal",
      durationMs: 0, outcome: "ok", outputSize: 16, costUsd: null },
    { event: "dictation", operation: "cleanup", model: "openai/gpt-6-luna", inputSize: SPOKEN.length, keySource: "personal",
      durationMs: 0, outcome: "dictation_provider_busy", providerStatus: 429 },
  ]);
}));
