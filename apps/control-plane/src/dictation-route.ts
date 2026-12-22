import {
  DEFAULT_DICTATION_SETTINGS,
  DICTATION_CLEANUP_MODELS,
  DICTATION_TRANSCRIPTION_MODELS,
  MAX_DICTATION_AUDIO_BYTES,
  MAX_DICTATION_TRANSCRIPT_CHARS,
  changeDictationSettings,
  type DictationErrorBody,
  type DictationErrorCode,
  type DictationKeySource,
  type DictationModel,
  type DictationModelsView,
  type DictationSettings,
  type DictationView,
} from "@wollipog/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ControlPlaneDb } from "./db.js";
import { DictationKeyInputError, type DictationKeyOwner, type DictationKeys } from "./dictation-keys.js";
import { canAdministerIdentity, type AuthPrincipal, type HumanPrincipal } from "./identity.js";
import { DictationProviderError, type DictationCatalog, type OpenRouterDictation } from "./openrouter-dictation.js";

const RATE_WINDOW_MS = 60_000;
/** Ten minutes of speech is about 50 chunks, and Try Again sends them all at once with two retries each. */
export const TRANSCRIPTIONS_PER_MINUTE = 150;
export const CLEANUPS_PER_MINUTE = 30;

const STATUS: Record<DictationErrorCode, number> = {
  dictation_no_key: 409,
  // Never 401: the app reads that as its own sign-in having ended.
  dictation_key_rejected: 502,
  dictation_no_credit: 502,
  dictation_rate_limited: 429,
  dictation_provider_busy: 503,
  dictation_provider_unreachable: 503,
  dictation_timeout: 504,
  dictation_model_unavailable: 502,
  dictation_provider_failed: 502,
  dictation_empty_result: 502,
  dictation_invalid_request: 400,
};

function sentence(code: DictationErrorCode, source: DictationKeySource | null): string {
  const key = source === "organization" ? "The organization's OpenRouter key" : "Your OpenRouter key";
  switch (code) {
    case "dictation_no_key": return "Voice dictation needs an OpenRouter API key.";
    case "dictation_key_rejected": return `${key} was rejected.`;
    case "dictation_no_credit": return `${key} is out of credit or over its limit.`;
    case "dictation_rate_limited": return "Too many dictation requests. Try again in a minute.";
    case "dictation_provider_busy": return "OpenRouter is busy.";
    case "dictation_provider_unreachable": return "Wollipog couldn't reach OpenRouter.";
    case "dictation_timeout": return "OpenRouter took too long to answer.";
    case "dictation_model_unavailable": return "OpenRouter no longer offers the chosen model. Choose another in Settings.";
    case "dictation_provider_failed": return "OpenRouter couldn't process the request.";
    case "dictation_empty_result": return "The cleanup model returned no usable text.";
    case "dictation_invalid_request": return "The dictation request is not valid.";
  }
}

export interface DictationLog {
  info(fields: Record<string, unknown>, message: string): void;
}

/**
 * Voice dictation for the signed-in person. The browser sends speech and text here and never sees a
 * key; the key follows from who is asking, so no request can name another. Neither audio nor text
 * is stored or logged.
 */
export function registerDictationRoutes(app: FastifyInstance, deps: {
  db: Pick<ControlPlaneDb, "dictationSettings" | "setDictationSettings">;
  keys: DictationKeys;
  provider: Pick<OpenRouterDictation, "transcribe" | "cleanUp" | "catalog">;
  requestPrincipal: (request: FastifyRequest) => AuthPrincipal | null;
  log: DictationLog;
  now?: () => number;
}): void {
  const { db, keys, provider, log } = deps;
  const now = deps.now ?? Date.now;
  const transcriptionLimit = rateLimit(TRANSCRIPTIONS_PER_MINUTE, now);
  const cleanupLimit = rateLimit(CLEANUPS_PER_MINUTE, now);

  const human = (request: FastifyRequest, reply: FastifyReply): HumanPrincipal | null => {
    const principal = deps.requestPrincipal(request);
    void reply.header("cache-control", "private, no-store");
    if (principal?.kind === "human") return principal;
    void reply.code(403).send({ error: "voice dictation is available to signed-in people only" });
    return null;
  };
  const fail = (reply: FastifyReply, code: DictationErrorCode, options: {
    message?: string; retryable?: boolean; source?: DictationKeySource; status?: number;
  } = {}) => {
    const body: DictationErrorBody = {
      error: options.message ?? sentence(code, options.source ?? null),
      code,
      retryable: options.retryable ?? false,
      ...(options.source ? { keySource: options.source } : {}),
    };
    return reply.code(options.status ?? STATUS[code]).send(body);
  };
  const view = (principal: HumanPrincipal): DictationView => ({
    settings: db.dictationSettings(principal.userId),
    keys: {
      personal: keys.read({ kind: "personal", userId: principal.userId }) !== null,
      organization: keys.read({ kind: "organization", organizationId: principal.organizationId }) !== null,
      inUse: keys.resolve(principal)?.source ?? null,
    },
    canManageOrganizationKey: canAdministerIdentity(principal.role),
  });

  app.get("/api/dictation", async (request, reply) => {
    const principal = human(request, reply);
    return principal ? view(principal) : reply;
  });

  /** Changes only the settings named, so a page opened long ago cannot undo what another one saved. */
  app.patch("/api/dictation", async (request, reply) => {
    const principal = human(request, reply);
    if (!principal) return reply;
    const change = () => changeDictationSettings(db.dictationSettings(principal.userId), request.body);
    const next = change();
    if (!next) return fail(reply, "dictation_invalid_request", { message: "The dictation settings are not valid." });
    const unknown = await unlistedModel(next, db.dictationSettings(principal.userId), provider);
    if (unknown === "unchecked") {
      return fail(reply, "dictation_provider_unreachable", {
        message: "Wollipog couldn't check that model with OpenRouter. Try again.", retryable: true,
      });
    }
    if (unknown) return fail(reply, "dictation_invalid_request", { message: unknown });
    // Read again: another change may have been saved while the model was looked up.
    db.setDictationSettings(principal.userId, change() ?? next);
    return view(principal);
  });

  app.get("/api/dictation/models", async (request, reply) => {
    const principal = human(request, reply);
    if (!principal) return reply;
    const catalog = await provider.catalog().catch(() => null);
    const listed = (models: readonly { id: string; name: string }[], kind: keyof DictationCatalog): DictationModel[] =>
      models.map((model) => ({ ...model, available: catalog ? catalog[kind].has(model.id) : null }));
    const models: DictationModelsView = {
      transcription: listed(DICTATION_TRANSCRIPTION_MODELS, "transcription"),
      cleanup: listed(DICTATION_CLEANUP_MODELS, "text"),
    };
    return models;
  });

  for (const kind of ["personal", "organization"] as const) {
    const path = `/api/dictation/keys/${kind}`;
    const owner = (principal: HumanPrincipal): DictationKeyOwner => kind === "personal"
      ? { kind, userId: principal.userId }
      : { kind, organizationId: principal.organizationId };
    const manager = (request: FastifyRequest, reply: FastifyReply): HumanPrincipal | null => {
      const principal = human(request, reply);
      if (!principal || kind === "personal" || canAdministerIdentity(principal.role)) return principal;
      void reply.code(403).send({ error: "organization owner or admin permission is required" });
      return null;
    };
    app.put(path, async (request, reply) => {
      const principal = manager(request, reply);
      if (!principal) return reply;
      const body = exactBody(request.body, "apiKey");
      if (body === null) return fail(reply, "dictation_invalid_request", { message: "Enter a valid OpenRouter API key." });
      try {
        keys.write(owner(principal), body);
      } catch (error) {
        if (error instanceof DictationKeyInputError) return fail(reply, "dictation_invalid_request", { message: error.message });
        throw error;
      }
      return view(principal);
    });
    app.delete(path, async (request, reply) => {
      const principal = manager(request, reply);
      if (!principal) return reply;
      keys.delete(owner(principal));
      return view(principal);
    });
  }

  /** Runs one provider call with the caller's own settings and key, and records only its shape. */
  const call = async <T>(
    reply: FastifyReply,
    principal: HumanPrincipal,
    operation: "transcription" | "cleanup",
    model: string,
    size: number,
    run: (key: string) => Promise<{ text: string; costUsd: number | null }>,
    result: (text: string) => T,
  ): Promise<T | FastifyReply> => {
    const limit = operation === "transcription" ? transcriptionLimit : cleanupLimit;
    if (!limit(principal.userId)) return fail(reply, "dictation_rate_limited", { retryable: true });
    const key = keys.resolve(principal);
    if (!key) return fail(reply, "dictation_no_key");
    const startedAt = now();
    const record = (fields: Record<string, unknown>) => log.info({
      event: "dictation", operation, model, inputSize: size, keySource: key.source, durationMs: now() - startedAt, ...fields,
    }, "voice dictation request");
    try {
      const { text, costUsd } = await run(key.key);
      record({ outcome: "ok", outputSize: text.length, costUsd });
      return result(text);
    } catch (error) {
      if (!(error instanceof DictationProviderError)) throw error;
      record({ outcome: error.code, providerStatus: error.providerStatus ?? null });
      return fail(reply, error.code, { retryable: error.retryable, source: key.source });
    }
  };

  app.addContentTypeParser("audio/wav", { parseAs: "buffer", bodyLimit: MAX_DICTATION_AUDIO_BYTES }, (_request, body, done) => {
    done(null, body);
  });
  app.post("/api/dictation/transcriptions", { bodyLimit: MAX_DICTATION_AUDIO_BYTES }, async (request, reply) => {
    const principal = human(request, reply);
    if (!principal) return reply;
    const wav = request.body;
    if (!Buffer.isBuffer(wav) || wav.length <= 44 || wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 12) !== "WAVE") {
      return fail(reply, "dictation_invalid_request", { message: "A WAV recording is required.", status: 415 });
    }
    const { transcriptionModel: model, vocabulary, language } = db.dictationSettings(principal.userId);
    return call(reply, principal, "transcription", model, wav.length,
      (key) => provider.transcribe({ key, model, wav, vocabulary, language }), (text) => ({ text }));
  });

  app.post("/api/dictation/cleanups", { bodyLimit: MAX_DICTATION_TRANSCRIPT_CHARS * 6 }, async (request, reply) => {
    const principal = human(request, reply);
    if (!principal) return reply;
    const transcript = exactBody(request.body, "transcript");
    if (!transcript?.trim() || transcript.length > MAX_DICTATION_TRANSCRIPT_CHARS) return fail(reply, "dictation_invalid_request");
    const { cleanup, vocabulary } = db.dictationSettings(principal.userId);
    if (cleanup.kind === "off") return { text: transcript, cleaned: false };
    return call(reply, principal, "cleanup", cleanup.model, transcript.length,
      (key) => provider.cleanUp({ key, model: cleanup.model, transcript, vocabulary }), (text) => ({ text, cleaned: true }));
  });
}

/** The one string field a body may hold, or null: an extra field is refused rather than ignored. */
function exactBody(body: unknown, field: string): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1) return null;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value : null;
}

/**
 * A sentence naming the first newly chosen model OpenRouter cannot use, null when there is none, or
 * "unchecked" when its catalog cannot be read. The recommended models, and the ones already saved,
 * need no check: a saved choice must never stop another setting from being saved.
 */
async function unlistedModel(
  next: DictationSettings,
  current: DictationSettings,
  provider: Pick<OpenRouterDictation, "catalog">,
): Promise<string | "unchecked" | null> {
  const known = new Set([
    ...DICTATION_TRANSCRIPTION_MODELS.map(({ id }) => `transcription ${id}`),
    ...DICTATION_CLEANUP_MODELS.map(({ id }) => `text ${id}`),
    ...[DEFAULT_DICTATION_SETTINGS, current].flatMap((settings) => [
      `transcription ${settings.transcriptionModel}`,
      ...(settings.cleanup.kind === "openrouter" ? [`text ${settings.cleanup.model}`] : []),
    ]),
  ]);
  const chosen = [
    { kind: "transcription" as const, id: next.transcriptionModel },
    ...(next.cleanup.kind === "openrouter" ? [{ kind: "text" as const, id: next.cleanup.model }] : []),
  ].filter(({ kind, id }) => !known.has(`${kind} ${id}`));
  if (chosen.length === 0) return null;
  let catalog: DictationCatalog;
  try { catalog = await provider.catalog(); } catch { return "unchecked"; }
  const missing = chosen.find(({ kind, id }) => !catalog[kind].has(id));
  if (!missing) return null;
  return missing.kind === "transcription"
    ? `OpenRouter has no transcription model called ${missing.id}.`
    : `OpenRouter has no text model called ${missing.id}.`;
}

/** Whether a person may make one more request, counting starts over the last minute. */
function rateLimit(perMinute: number, now: () => number): (userId: string) => boolean {
  const starts = new Map<string, number[]>();
  return (userId) => {
    const since = now() - RATE_WINDOW_MS;
    for (const [id, times] of starts) if (times.at(-1)! <= since) starts.delete(id);
    const recent = (starts.get(userId) ?? []).filter((at) => at > since);
    if (recent.length >= perMinute) return false;
    recent.push(now());
    starts.set(userId, recent);
    return true;
  };
}
