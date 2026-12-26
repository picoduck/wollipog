/** Voice dictation: speech is transcribed, then cleaned up, through OpenRouter. */

/** What tidies the transcript. Off inserts the words as they were transcribed. */
export type DictationCleanup = { kind: "off" } | { kind: "openrouter"; model: string };

/** One person's own choices. */
export interface DictationSettings {
  transcriptionModel: string;
  cleanup: DictationCleanup;
  /** Terms to spell exactly, one per entry. */
  vocabulary: string[];
  /** ISO 639-1 code, or null to detect it. */
  language: string | null;
}

/** Whose OpenRouter key a request uses. A person's own key always comes first. */
export type DictationKeySource = "personal" | "organization";

export interface DictationView {
  settings: DictationSettings;
  /** Which keys are saved, never the keys themselves. */
  keys: { personal: boolean; organization: boolean; inUse: DictationKeySource | null };
  canManageOrganizationKey: boolean;
}

export interface DictationModel {
  id: string;
  name: string;
  /** False when OpenRouter no longer lists the model, null when its catalog could not be read. */
  available: boolean | null;
}

export interface DictationModelsView {
  transcription: DictationModel[];
  cleanup: DictationModel[];
}

export interface DictationTranscription {
  text: string;
}

export interface DictationCleanupResult {
  text: string;
  /** False when the person turned cleanup off, so `text` is the transcript as sent. */
  cleaned: boolean;
}

export type DictationErrorCode =
  /** Neither the person nor the organization has a key. */
  | "dictation_no_key"
  | "dictation_key_rejected"
  | "dictation_no_credit"
  /** Too many requests from this person to Wollipog. */
  | "dictation_rate_limited"
  /** OpenRouter or the model's provider asked for fewer requests. */
  | "dictation_provider_busy"
  | "dictation_provider_unreachable"
  | "dictation_timeout"
  | "dictation_model_unavailable"
  | "dictation_provider_failed"
  | "dictation_empty_result"
  | "dictation_invalid_request";

export interface DictationErrorBody {
  error: string;
  code: DictationErrorCode;
  /** Whether the same request may succeed if sent again at once. */
  retryable: boolean;
  keySource?: DictationKeySource;
}

/** The models that did best in testing; the first of each list is the default. */
export const DICTATION_TRANSCRIPTION_MODELS: readonly { id: string; name: string }[] = [
  { id: "elevenlabs/scribe-v3", name: "ElevenLabs Scribe v3" },
  { id: "openai/gpt-transcribe", name: "OpenAI GPT Transcribe" },
  { id: "mistralai/voxtral-mini-transcribe-3-0", name: "Mistral Voxtral Mini Transcribe 3" },
  { id: "deepgram/nova-3", name: "Deepgram Nova 3" },
];

export const DICTATION_CLEANUP_MODELS: readonly { id: string; name: string }[] = [
  { id: "openai/gpt-6-luna", name: "OpenAI GPT-6 Luna" },
  { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash" },
  { id: "google/gemma-4-26b-a4b-it", name: "Google Gemma 4 26B" },
  { id: "anthropic/claude-haiku-5.5", name: "Anthropic Claude Haiku 5.5" },
  { id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B" },
];

export const MAX_DICTATION_AUDIO_BYTES = 1024 * 1024;
export const MAX_DICTATION_TRANSCRIPT_CHARS = 60_000;
export const MAX_DICTATION_VOCABULARY_TERMS = 100;
export const MAX_DICTATION_VOCABULARY_CHARS = 2_000;
export const MAX_DICTATION_MODEL_LENGTH = 200;

export const DEFAULT_DICTATION_SETTINGS: DictationSettings = {
  transcriptionModel: DICTATION_TRANSCRIPTION_MODELS[0]!.id,
  cleanup: { kind: "openrouter", model: DICTATION_CLEANUP_MODELS[0]!.id },
  vocabulary: ["Wollipog", "Claude Code", "Codex", "Orchestrator", "worktree", "GitHub", "pull request", "OpenRouter"],
  language: null,
};

/** One term per line; blank lines and repeats are dropped. */
export function parseDictationVocabulary(text: string): string[] {
  return [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
}

/** Why a vocabulary cannot be saved, as a sentence, or null. */
export function dictationVocabularyError(terms: readonly string[]): string | null {
  if (terms.length > MAX_DICTATION_VOCABULARY_TERMS) {
    return `Use ${MAX_DICTATION_VOCABULARY_TERMS} terms or fewer. There are ${terms.length}.`;
  }
  const chars = terms.reduce((total, term) => total + term.length, 0);
  return chars > MAX_DICTATION_VOCABULARY_CHARS
    ? `Use ${MAX_DICTATION_VOCABULARY_CHARS.toLocaleString("en-US")} characters or fewer. There are ${chars.toLocaleString("en-US")}.`
    : null;
}

/** An OpenRouter model id: "provider/model", optionally with a variant after a colon. */
export function isDictationModelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_DICTATION_MODEL_LENGTH &&
    /^~?[a-z0-9][\w.-]*\/[\w.-]+(?::[\w.-]+)?$/iu.test(value);
}

function parseCleanup(value: unknown): DictationCleanup | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const fields = Object.keys(input).length;
  if (input.kind === "off" && fields === 1) return { kind: "off" };
  return input.kind === "openrouter" && fields === 2 && isDictationModelId(input.model)
    ? { kind: "openrouter", model: input.model }
    : null;
}

/** The settings with some of them changed, or null when the change is not valid. */
export function changeDictationSettings(current: DictationSettings, change: unknown): DictationSettings | null {
  if (!change || typeof change !== "object" || Array.isArray(change)) return null;
  return parseDictationSettings({ ...current, ...change });
}

/** The settings in their saved form, or null when any part of them is not valid. */
export function parseDictationSettings(value: unknown): DictationSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["transcriptionModel", "cleanup", "vocabulary", "language"].includes(key))) return null;
  const { transcriptionModel, vocabulary, language } = input;
  const cleanup = parseCleanup(input.cleanup);
  if (!isDictationModelId(transcriptionModel) || !cleanup) return null;
  if (!Array.isArray(vocabulary) || !vocabulary.every((term) =>
    typeof term === "string" && term !== "" && term.trim() === term && !/[\0-\x1f\x7f]/u.test(term))) return null;
  const terms = [...new Set(vocabulary as string[])];
  if (dictationVocabularyError(terms) !== null) return null;
  if (language !== null && !(typeof language === "string" && /^[a-z]{2}$/u.test(language))) return null;
  return { transcriptionModel, cleanup, vocabulary: terms, language };
}
