import { DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH, parentControlRequestEligible, type AgentQuestion, type PendingApproval } from "@wollipog/protocol";
import type { QuestionResponseDraft } from "./question-response.js";

const STORAGE_PREFIX = "wollipog:question-drafts:v1:";
const LIMIT = 50;
const MAX_CHARS = 200_000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
interface Draft { values: Record<string, QuestionResponseDraft>; step: number }
interface Binding {
  scope: string;
  requestId: string;
  questions: readonly AgentQuestion[];
  durable: boolean;
}
interface RecordEntry extends Draft { sessionId: string; key: string; savedAt: number }
interface ScopeCache {
  storage: Storage | undefined;
  entries: RecordEntry[];
  sessionIds: Set<string>;
}
const bindings = new Map<string, Binding>();
const memory = new Map<string, Draft>();
const memoryBySession = new Map<string, Set<string>>();
const persistedCache = new Map<string, ScopeCache>();

function setMemoryDraft(sessionId: string, key: string, draft: Draft): void {
  const id = memoryKey(sessionId, key);
  memory.delete(id);
  memory.set(id, draft);
  let ids = memoryBySession.get(sessionId);
  if (!ids) {
    ids = new Set();
    memoryBySession.set(sessionId, ids);
  }
  ids.add(id);
  while (memory.size > LIMIT) {
    const oldest = memory.keys().next().value!;
    deleteMemoryDraft(oldest);
  }
}

function deleteMemoryDraft(id: string): void {
  if (!memory.delete(id)) return;
  try {
    const [sessionId] = JSON.parse(id) as [string, string];
    const ids = memoryBySession.get(sessionId);
    if (ids) {
      ids.delete(id);
      if (ids.size === 0) memoryBySession.delete(sessionId);
    }
  } catch { /* All memory keys are JSON pairs produced by memoryKey(). */ }
}

function buildSessionIds(entries: readonly RecordEntry[]): Set<string> {
  const sessionIds = new Set<string>();
  for (const entry of entries) sessionIds.add(entry.sessionId);
  return sessionIds;
}

function cacheScope(scope: string, store: Storage | undefined, entries: RecordEntry[]): ScopeCache {
  const cached: ScopeCache = { storage: store, entries, sessionIds: buildSessionIds(entries) };
  persistedCache.set(scope, cached);
  return cached;
}

// A schema discriminator, not a security digest. No question/context text is written as metadata.
function schemaDiscriminator(questions: readonly AgentQuestion[]): string {
  let hash = 0xcbf29ce484222325n;
  for (const character of JSON.stringify(questions)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0)!)) * 0x100000001b3n);
  }
  return hash.toString(16);
}

/** Provider ids can repeat. Only a server occurrence or occurrence time permits reload recovery;
 * legacy requests retain page-only drafts. The instance, epoch and schema fence every surface. */
export function questionDraftIdentity(
  requestId: string,
  questions: readonly AgentQuestion[],
  occurrenceId?: string,
  requestedAt?: number,
  scope = "local",
): string {
  const epoch = occurrenceId || (Number.isSafeInteger(requestedAt) && requestedAt! > 0 ? requestedAt : null);
  // Provider recovery changes delivery, not the server-owned pending occurrence.
  const key = JSON.stringify([scope, requestId, epoch, schemaDiscriminator(questions)]);
  bindings.delete(key);
  bindings.set(key, { scope, requestId, questions, durable: epoch !== null });
  while (bindings.size > LIMIT * 4) bindings.delete(bindings.keys().next().value!);
  return key;
}

function storage(): Storage | undefined {
  try { return typeof window === "undefined" ? undefined : window.sessionStorage; } catch { return undefined; }
}

function records(scope: string): RecordEntry[] {
  const store = storage();
  try {
    const raw = store?.getItem(STORAGE_PREFIX + scope);
    if (!raw) {
      cacheScope(scope, store, []);
      return [];
    }
    if (raw.length > MAX_CHARS) throw new Error("oversize draft storage");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > LIMIT) throw new Error("invalid draft storage");
    const now = Date.now();
    const valid = parsed.filter((entry): entry is RecordEntry => {
      if (!entry || typeof entry !== "object" || typeof entry.sessionId !== "string" || typeof entry.key !== "string" ||
          !Number.isSafeInteger(entry.step) || entry.step < 0 || !Number.isFinite(entry.savedAt) ||
          entry.savedAt > now || now - entry.savedAt > MAX_AGE_MS ||
          !entry.values || typeof entry.values !== "object" || Array.isArray(entry.values)) return false;
      return Object.values(entry.values).every((value: unknown) => {
        if (!value || typeof value !== "object") return false;
        const draft = value as QuestionResponseDraft;
        return draft.kind === "choice" ? Array.isArray(draft.labels) && draft.labels.length <= 100 &&
          draft.labels.every((label) => typeof label === "string" && label.length <= 4000)
          : (draft.kind === "entry" || draft.kind === "other") && typeof draft.value === "string" && draft.value.length <= MAX_CHARS;
      });
    });
    cacheScope(scope, store, valid);
    return valid;
  } catch {
    try { store?.removeItem(STORAGE_PREFIX + scope); } catch { /* Storage may be disabled. */ }
    cacheScope(scope, store, []);
    return [];
  }
}

function cachedRecords(scope: string): ScopeCache {
  const store = storage();
  const cached = persistedCache.get(scope);
  if (cached && cached.storage === store) return cached;
  records(scope);
  return persistedCache.get(scope) ?? cacheScope(scope, store, []);
}

/** Prime the in-memory draft index once per scope (e.g. on empty snapshots) so later upserts never touch sessionStorage. */
export function warmQuestionDraftCache(scope = "local"): void {
  cachedRecords(scope);
}

function save(scope: string, entries: RecordEntry[]): void {
  const store = storage();
  try {
    // A record that cannot fit alone stays in page memory without evicting unrelated drafts.
    // update() already removed its previous value, so an oversized replacement cannot restore it.
    entries = entries.filter((entry) => JSON.stringify([entry]).length <= MAX_CHARS);
    while (entries.length > LIMIT || JSON.stringify(entries).length > MAX_CHARS) entries.shift();
    if (entries.length) store?.setItem(STORAGE_PREFIX + scope, JSON.stringify(entries));
    else store?.removeItem(STORAGE_PREFIX + scope);
    cacheScope(scope, store, store ? entries : []);
  } catch {
    // Do not leave an earlier answer recoverable when its replacement could not be saved.
    try { store?.removeItem(STORAGE_PREFIX + scope); } catch { /* Storage may be disabled. */ }
    cacheScope(scope, store, []);
  }
}

function safeValues(binding: Binding, values: Record<string, QuestionResponseDraft>, durable = false): Record<string, QuestionResponseDraft> {
  const safe: Record<string, QuestionResponseDraft> = {};
  for (const question of binding.questions) {
    // Secret answers stay in their mounted surface. Other sensitive fields may be shared in this
    // page, but the conservative campaign classifier excludes them from browser persistence.
    if (question.secret || durable && !parentControlRequestEligible("questions", {
      requestId: "draft", title: "", options: [], kind: "question", questions: [question],
    }) ||
        !Object.hasOwn(values, question.id)) continue;
    const value = values[question.id]!;
    if (value.kind === "choice") {
      if (value.labels.some((label) => !question.options.some((option) => option.label === label)) ||
          new Set(value.labels).size !== value.labels.length || (!question.multiSelect && value.labels.length > 1)) continue;
    } else if (durable && value.value.length > (question.maxLength ?? DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH)) continue;
    Object.defineProperty(safe, question.id, { value: structuredClone(value), enumerable: true, configurable: true, writable: true });
  }
  return safe;
}

const memoryKey = (sessionId: string, key: string) => JSON.stringify([sessionId, key]);

function read(sessionId: string, key: string): Draft {
  const binding = bindings.get(key);
  const current = memory.get(memoryKey(sessionId, key));
  const persisted = !current && binding?.durable ? records(binding.scope).find((entry) => entry.sessionId === sessionId && entry.key === key) : undefined;
  const draft = current ?? persisted ?? { values: {}, step: 0 };
  return { values: binding ? safeValues(binding, draft.values, !!persisted) : structuredClone(draft.values),
    step: binding ? Math.min(draft.step, Math.max(0, binding.questions.length - 1)) : draft.step };
}

export function storedQuestionDrafts(sessionId: string, key: string): Record<string, QuestionResponseDraft> {
  return read(sessionId, key).values;
}
export function storedQuestionStep(sessionId: string, key: string): number { return read(sessionId, key).step; }

function update(sessionId: string, key: string, patch: Partial<Draft>): void {
  const binding = bindings.get(key);
  const draft = { ...read(sessionId, key), ...patch };
  if (binding) draft.values = safeValues(binding, draft.values);
  setMemoryDraft(sessionId, key, structuredClone(draft));
  if (binding?.durable) save(binding.scope, [
    ...records(binding.scope).filter((entry) => entry.sessionId !== sessionId || entry.key !== key),
    { ...draft, values: safeValues(binding, draft.values, true), sessionId, key, savedAt: Date.now() },
  ]);
}
export function storeQuestionDrafts(sessionId: string, key: string, values: Record<string, QuestionResponseDraft>): void {
  update(sessionId, key, { values });
}
const dictatedListeners = new Set<(sessionId: string, key: string) => void>();
const sendingAnswers = new Set<{ id: string; sent: boolean }>();
const shownAnswers = new Map<string, number>();

/** Dictated words joined a stored answer that another surface may be showing, which reads it again. */
export function storeDictatedAnswer(sessionId: string, key: string, values: Record<string, QuestionResponseDraft>): void {
  storeQuestionDrafts(sessionId, key, values);
  for (const listener of [...dictatedListeners]) listener(sessionId, key);
}
export function subscribeDictatedAnswers(listener: (sessionId: string, key: string) => void): () => void {
  dictatedListeners.add(listener);
  return () => { dictatedListeners.delete(listener); };
}

/** The dictation target of one question's answer. */
export const dictatedAnswerKey = (sessionId: string, key: string, questionId: string) => `answer:${sessionId}:${key}:${questionId}`;

/** A surface shows these answers; returns how it says it no longer does. */
export function showDictatedAnswers(sessionId: string, key: string): () => void {
  const id = memoryKey(sessionId, key);
  shownAnswers.set(id, (shownAnswers.get(id) ?? 0) + 1);
  return () => {
    const left = shownAnswers.get(id)! - 1;
    if (left > 0) {
      shownAnswers.set(id, left);
      return;
    }
    shownAnswers.delete(id);
    for (const hold of [...sendingAnswers]) if (hold.id === id && hold.sent) sendingAnswers.delete(hold);
  };
}

/**
 * These answers are being sent, so words that arrive now would be lost with the draft. Returns how
 * the send says it ended: once sent, the hold lasts for as long as a surface still shows them.
 */
export function holdDictatedAnswers(sessionId: string, key: string): (sent: boolean) => void {
  const hold = { id: memoryKey(sessionId, key), sent: false };
  sendingAnswers.add(hold);
  return (sent) => {
    if (sent && shownAnswers.has(hold.id)) hold.sent = true;
    else sendingAnswers.delete(hold);
  };
}
export function dictatedAnswersHeld(sessionId: string, key: string): boolean {
  const id = memoryKey(sessionId, key);
  return [...sendingAnswers].some((hold) => hold.id === id);
}

export function storeQuestionStep(sessionId: string, key: string, step: number): void { update(sessionId, key, { step }); }

export function clearQuestionDrafts(sessionId: string, key: string): void {
  deleteMemoryDraft(memoryKey(sessionId, key));
  const binding = bindings.get(key);
  if (binding) save(binding.scope, records(binding.scope).filter((entry) => entry.sessionId !== sessionId || entry.key !== key));
  else {
    // A captured exact key remains clearable after its validator leaves the bounded registry.
    try {
      const parts: unknown = JSON.parse(key);
      if (Array.isArray(parts) && parts.length === 4 && typeof parts[0] === "string") {
        save(parts[0], records(parts[0]).filter((entry) => entry.sessionId !== sessionId || entry.key !== key));
        return;
      }
    } catch { /* A legacy provider id is not a JSON draft identity. */ }
    // Legacy lifecycle callers hold the provider id, rather than the bound draft identity.
    for (const [identity, candidate] of bindings) if (candidate.requestId === key || `${candidate.requestId}:${JSON.parse(identity)[2]}` === key) {
      clearQuestionDrafts(sessionId, identity);
    }
  }
}

/** Called for authoritative session updates, even when no question card is mounted. */
export function reconcileQuestionDrafts(sessionId: string, requests: readonly PendingApproval[], scope = "local"): void {
  const cached = cachedRecords(scope);
  const hasPersisted = cached.sessionIds.has(sessionId);
  const memoryIds = memoryBySession.get(sessionId);
  // Most sessions have no stored draft in page memory or browser storage; short-circuit in O(1)
  // without re-reading sessionStorage or scanning the cache.
  if (!hasPersisted && !memoryIds) return;
  const questions = requests.filter((request) => request.kind === "question");
  const live = (key: string) => {
    try {
      const [owner, requestId, epoch, schema] = JSON.parse(key);
      return owner === scope && questions.some((request) => request.requestId === requestId &&
        (request.occurrenceId || request.requestedAt || null) === epoch &&
        (request.questions === undefined || schemaDiscriminator(request.questions) === schema));
    } catch { return false; }
  };
  if (hasPersisted) {
    const now = Date.now();
    const persisted = cached.entries;
    const remaining = persisted.filter((entry) =>
      entry.savedAt <= now && now - entry.savedAt <= MAX_AGE_MS &&
      (entry.sessionId !== sessionId || live(entry.key)));
    // Most upserts have no draft lifecycle change. Do not rewrite the browser store for them.
    if (remaining.length !== persisted.length) save(scope, remaining);
  }
  if (memoryIds) {
    for (const id of [...memoryIds]) {
      const [owner, key] = JSON.parse(id) as [string, string];
      if (owner === sessionId && bindings.get(key)?.scope === scope && !live(key)) deleteMemoryDraft(id);
    }
  }
}
