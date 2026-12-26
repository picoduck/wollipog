import type { DictationErrorCode } from "@wollipog/protocol";
import { dictationCleanupPrompt } from "./dictation-instructions.js";

const API = "https://openrouter.ai/api/v1";
export const TRANSCRIPTION_TIMEOUT_MS = 10_000;
export const CLEANUP_TIMEOUT_MS = 15_000;
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_FRESH_MS = 60 * 60 * 1000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
/** The least reasoning first: cleanup needs none, and every step up only adds delay. */
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Optional transcription fields; not every model takes each. */
const OPTIONAL_FIELDS = ["keyterms", "prompt", "language"] as const;
type OptionalField = (typeof OPTIONAL_FIELDS)[number];
/** Rejected fields remembered for each model; past this the oldest is forgotten and may be tried again. */
const MAX_REJECTED_FIELDS = 100;

/** Names what went wrong, never what was said or which key was used. */
export class DictationProviderError extends Error {
  constructor(readonly code: DictationErrorCode, readonly retryable: boolean, readonly providerStatus?: number) {
    super(code);
  }
}

class RejectedRequest extends Error {
  constructor(readonly status: number, readonly reason: string) { super(`provider answered ${status}`); }
}

interface CatalogModel {
  id: string;
  name: string;
  reasoning: { mandatory: boolean; efforts: string[] } | null;
}

export interface DictationCatalog {
  transcription: ReadonlyMap<string, CatalogModel>;
  /** Models that answer in text. */
  text: ReadonlyMap<string, CatalogModel>;
}

export interface DictationProviderResult {
  text: string;
  costUsd: number | null;
}

/** Everything Wollipog asks OpenRouter for voice dictation. It keeps no audio, text or key. */
export class OpenRouterDictation {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  /**
   * Optional fields each model has rejected, with the value it rejected, so the same request is not
   * refused twice. The value matters: one person's odd vocabulary must not cost everyone theirs.
   */
  private readonly rejectedFields = new Map<string, Set<string>>();
  private cached: { at: number; value: DictationCatalog } | null = null;
  private loading: Promise<DictationCatalog> | null = null;

  constructor(options: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.fetch = options.fetch ?? ((...args) => fetch(...args));
    this.now = options.now ?? Date.now;
  }

  async transcribe(input: {
    key: string; model: string; wav: Buffer; vocabulary: readonly string[]; language: string | null;
  }): Promise<DictationProviderResult> {
    const optional: Record<OptionalField, unknown> = {
      keyterms: input.vocabulary.length ? input.vocabulary : undefined,
      prompt: input.vocabulary.length ? `Vocabulary: ${input.vocabulary.join(", ")}.` : undefined,
      language: input.language ?? undefined,
    };
    // One deadline for the whole request, however many fields have to be dropped.
    const signal = AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS);
    for (;;) {
      const fields = OPTIONAL_FIELDS.filter((field) => optional[field] !== undefined && !this.wasRejected(input.model, field, optional[field]));
      try {
        const json = await this.post(input.key, "/audio/transcriptions", {
          model: input.model,
          input_audio: { data: input.wav.toString("base64"), format: "wav" },
          ...Object.fromEntries(fields.map((field) => [field, optional[field]])),
        }, signal);
        if (typeof json.text !== "string") throw new DictationProviderError("dictation_provider_failed", false);
        return { text: json.text.trim(), costUsd: cost(json) };
      } catch (error) {
        const field = error instanceof RejectedRequest && error.status === 400
          ? fields.find((name) => new RegExp(`\\b${name}\\b`, "iu").test(error.reason))
          : undefined;
        if (!field) throw providerError(error);
        this.reject(input.model, field, optional[field]);
      }
    }
  }

  async cleanUp(input: {
    key: string; model: string; transcript: string; vocabulary: readonly string[];
  }): Promise<DictationProviderResult> {
    const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
    const effort = this.leastEffort(input.model);
    const request = {
      model: input.model,
      messages: [
        { role: "system", content: dictationCleanupPrompt(input.vocabulary) },
        { role: "user", content: `<transcript>\n${input.transcript}\n</transcript>` },
      ],
    };
    let json: Record<string, unknown>;
    try {
      try {
        json = await this.post(input.key, "/chat/completions", effort ? { ...request, reasoning: { effort } } : request, signal);
      } catch (error) {
        if (!effort || !(error instanceof RejectedRequest) || error.status !== 400 || !/reasoning/iu.test(error.reason)) throw error;
        this.reject(input.model, "reasoning", effort);
        json = await this.post(input.key, "/chat/completions", request, signal);
      }
    } catch (error) {
      throw providerError(error);
    }
    const choice = Array.isArray(json.choices) ? json.choices[0] as Record<string, unknown> | undefined : undefined;
    const text = messageText((choice?.message as Record<string, unknown> | undefined)?.content);
    // A reply that did not finish by itself has lost the end of what the person said.
    if (!text || choice?.error || (choice?.finish_reason ?? "stop") !== "stop") throw new DictationProviderError("dictation_empty_result", false);
    return { text, costUsd: cost(json) };
  }

  /** The public model catalog, at most an hour old. Rejects when OpenRouter cannot be read. */
  catalog(): Promise<DictationCatalog> {
    if (this.cached && this.now() - this.cached.at < CATALOG_FRESH_MS) return Promise.resolve(this.cached.value);
    this.loading ??= this.loadCatalog().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async loadCatalog(): Promise<DictationCatalog> {
    const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
    try {
      const [transcription, all] = await Promise.all([
        this.request("/models?output_modalities=transcription", { signal }, MAX_CATALOG_BYTES),
        this.request("/models", { signal }, MAX_CATALOG_BYTES),
      ]);
      const value = {
        transcription: catalogModels(transcription, "transcription"),
        text: catalogModels(all, "text"),
      };
      this.cached = { at: this.now(), value };
      return value;
    } catch (error) {
      throw providerError(error);
    }
  }

  private wasRejected(model: string, field: string, value: unknown): boolean {
    return this.rejectedFields.get(model)?.has(JSON.stringify([field, value])) === true;
  }

  private reject(model: string, field: string, value: unknown): void {
    const fields = this.rejectedFields.get(model) ?? new Set<string>();
    fields.add(JSON.stringify([field, value]));
    if (fields.size > MAX_REJECTED_FIELDS) fields.delete(fields.values().next().value!);
    this.rejectedFields.set(model, fields);
  }

  /** "none", or the lowest level a model that must reason allows; null to leave it to the model. */
  private leastEffort(model: string): string | null {
    const effort = this.catalogEffort(model);
    return effort !== null && this.wasRejected(model, "reasoning", effort) ? null : effort;
  }

  private catalogEffort(model: string): string | null {
    // Never worth waiting for: a level the model rejects is dropped and remembered.
    void this.catalog().catch(() => undefined);
    const known = this.cached?.value.text.get(model);
    if (!known) return "none";
    if (!known.reasoning) return null;
    const allowed = EFFORTS.filter((effort) => known.reasoning!.efforts.includes(effort) &&
      !(known.reasoning!.mandatory && effort === "none"));
    return allowed[0] ?? (known.reasoning.mandatory ? null : "none");
  }

  private post(key: string, path: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    return this.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }, MAX_RESPONSE_BYTES);
  }

  private async request(path: string, init: RequestInit, maxBytes: number): Promise<Record<string, unknown>> {
    const response = await this.fetch(`${API}${path}`, { ...init, redirect: "error" });
    const text = await boundedText(response, maxBytes);
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = null; }
    const failure = json && typeof json === "object" ? (json as { error?: unknown }).error : undefined;
    if (!response.ok || failure) {
      const detail = failure && typeof failure === "object" ? failure as { message?: unknown; code?: unknown } : {};
      // OpenRouter can report a provider's failure inside a 200.
      const code = typeof detail.code === "number" ? detail.code : 502;
      throw new RejectedRequest(response.ok ? code : response.status, String(detail.message ?? ""));
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new DictationProviderError("dictation_provider_failed", true);
    return json as Record<string, unknown>;
  }
}

function providerError(error: unknown): DictationProviderError {
  if (error instanceof DictationProviderError) return error;
  if (error instanceof RejectedRequest) {
    const { status } = error;
    if (status === 401) return new DictationProviderError("dictation_key_rejected", false, status);
    if (status === 402) return new DictationProviderError("dictation_no_credit", false, status);
    if (status === 403) {
      // Also how OpenRouter reports a key's own spending limit, and text its moderation refused.
      if (/limit/iu.test(error.reason)) return new DictationProviderError("dictation_no_credit", false, status);
      if (/moderat|flagged/iu.test(error.reason)) return new DictationProviderError("dictation_provider_failed", false, status);
      return new DictationProviderError("dictation_key_rejected", false, status);
    }
    if (status === 404) return new DictationProviderError("dictation_model_unavailable", false, status);
    if (status === 408) return new DictationProviderError("dictation_timeout", true, status);
    if (status === 429) return new DictationProviderError("dictation_provider_busy", true, status);
    return new DictationProviderError("dictation_provider_failed", status >= 500, status);
  }
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError" || name === "AbortError"
    ? new DictationProviderError("dictation_timeout", true)
    : new DictationProviderError("dictation_provider_unreachable", true);
}

async function boundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks).toString("utf8");
      total += value.byteLength;
      if (total > maxBytes) throw new DictationProviderError("dictation_provider_failed", false);
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function catalogModels(json: Record<string, unknown>, modality: "transcription" | "text"): Map<string, CatalogModel> {
  const models = new Map<string, CatalogModel>();
  if (!Array.isArray(json.data)) throw new DictationProviderError("dictation_provider_failed", false);
  for (const entry of json.data as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const { id, name, architecture, reasoning } = entry as {
      id?: unknown; name?: unknown; architecture?: { output_modalities?: unknown };
      reasoning?: { mandatory?: unknown; supported_efforts?: unknown } | null;
    };
    const outputs = architecture?.output_modalities;
    // A ":batch" variant answers hours later.
    if (typeof id !== "string" || id.endsWith(":batch") || !Array.isArray(outputs) || !outputs.includes(modality)) continue;
    models.set(id, {
      id,
      name: typeof name === "string" && name.trim() ? name.trim() : id,
      reasoning: reasoning && typeof reasoning === "object" ? {
        mandatory: reasoning.mandatory === true,
        efforts: Array.isArray(reasoning.supported_efforts)
          ? reasoning.supported_efforts.filter((effort): effort is string => typeof effort === "string") : [],
      } : null,
    });
  }
  return models;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.map((part) => part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
    ? (part as { text: string }).text : "").join("").trim();
}

function cost(json: Record<string, unknown>): number | null {
  const value = (json.usage as { cost?: unknown } | undefined)?.cost;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
