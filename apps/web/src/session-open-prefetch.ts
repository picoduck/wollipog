import type { SessionEventsResponse, SessionView } from "@wollipog/protocol";
import type { ApiClient } from "./api.js";
import { shouldHydrateRoutedSession } from "./detail-placeholder.js";
import type { State } from "./store.js";

/** The bounded opening a reader asks for first; kept equal to `SESSION_EVENT_WINDOW_LIMIT` so a
 * primed read is exactly the request the reader would have made. */
export const PRIMED_OPENING_LIMIT = 200;
/** A primed read older than this is no longer adopted. It bounds how stale a reader's first paint
 * may be; whatever the reader adopts is still followed by its usual acknowledged recovery. */
export const PRIMED_READ_TTL_MS = 15_000;

/** The fence `beginSessionDetailLoad` returns: it rejects a lookup the live stream overtook. */
export interface SessionDetailLoad {
  isCurrent: () => boolean;
  cancel: () => void;
  apply: (detail: SessionView) => boolean;
}

export interface PrimedSessionDetail {
  readonly request: Promise<{ session: SessionView }>;
  readonly load: SessionDetailLoad;
}

interface PrimedOpening {
  readonly eventEpoch: number;
  readonly generation: number;
  readonly request: Promise<SessionEventsResponse>;
}

interface PrimedEntry {
  readonly startedAt: number;
  detail?: PrimedSessionDetail;
  opening?: PrimedOpening;
}

const primedByApi = new WeakMap<ApiClient, Map<string, PrimedEntry>>();

export interface SessionOpenPrimeContext {
  api: ApiClient;
  state: Pick<State, "conn" | "sessions" | "snapshotRevision" | "sessionSummarySnapshots" | "events" |
    "currentTurnOpeningSupported" | "subscriptionCoverageSupported">;
  beginSessionDetailLoad: (sessionId: string) => SessionDetailLoad;
  /** A saved reading position reopens where the reader left off, not at the current turn. */
  hasSavedReadingPosition: boolean;
  now?: number;
}

/**
 * Start the reads a session surface makes first, from the main bundle, in the same round trip as
 * its lazily loaded code and its stream subscription (#5222). The surface adopts each read once:
 * the detail lookup keeps the fence it was started under, so a live change that lands meanwhile
 * still wins, and the opening is the exact bounded request the reader would have issued. It is
 * primed only where the control plane certifies stream coverage, so a read that lands before the
 * subscription is applied is completed by a forward read instead of being trusted.
 */
export function primeSessionOpen(sessionId: string, context: SessionOpenPrimeContext): void {
  const { api, state } = context;
  const now = context.now ?? Date.now();
  const primed = primedFor(api, now);
  const existing = primed.get(sessionId);
  if (existing) return;
  const session = state.sessions.get(sessionId);
  if (state.conn !== "online" || !session) return;
  const entry: PrimedEntry = { startedAt: now };
  if (shouldHydrateRoutedSession(session, state.snapshotRevision, state.conn, state.sessionSummarySnapshots)) {
    const load = context.beginSessionDetailLoad(sessionId);
    const request = trackSessionDetailRead(api, sessionId, api.session(sessionId));
    // A read nobody adopts must not surface as an unhandled rejection; an adopter sees the error.
    request.catch(() => undefined);
    entry.detail = { request, load };
  }
  if (state.currentTurnOpeningSupported && state.subscriptionCoverageSupported && !session.archived &&
      !state.events.has(sessionId) && !context.hasSavedReadingPosition) {
    const eventEpoch = session.eventEpoch ?? 0;
    const request = api.getSessionTurnStartPage(sessionId, eventEpoch, PRIMED_OPENING_LIMIT);
    request.catch(() => undefined);
    entry.opening = { eventEpoch, generation: state.snapshotRevision, request };
  }
  if (entry.detail || entry.opening) primed.set(sessionId, entry);
}

/** Leave a detail read made elsewhere, with the fence it was started under, for the surface about to open (#4240). */
export function primeSessionDetail(api: ApiClient, sessionId: string, detail: PrimedSessionDetail, startedAt: number): void {
  const primed = primedFor(api, Date.now());
  if (!primed.has(sessionId)) primed.set(sessionId, { startedAt, detail });
}

/** Adopt the primed detail lookup for this session, at most once. */
export function takePrimedSessionDetail(api: ApiClient, sessionId: string, now = Date.now()): PrimedSessionDetail | undefined {
  const entry = primedFor(api, now).get(sessionId);
  const detail = entry?.detail;
  if (!entry || !detail) return undefined;
  entry.detail = undefined;
  if (!entry.opening) primedFor(api, now).delete(sessionId);
  if (!detail.load.isCurrent()) {
    detail.load.cancel();
    return undefined;
  }
  return detail;
}

/** Adopt the primed opening read when it is the exact request this reader would make. */
export function takePrimedSessionOpening(
  api: ApiClient, sessionId: string, eventEpoch: number, generation: number, limit: number, now = Date.now(),
): Promise<SessionEventsResponse> | undefined {
  const entry = primedFor(api, now).get(sessionId);
  const opening = entry?.opening;
  if (!entry || !opening) return undefined;
  entry.opening = undefined;
  if (!entry.detail) primedFor(api, now).delete(sessionId);
  return opening.eventEpoch === eventEpoch && opening.generation === generation && limit === PRIMED_OPENING_LIMIT
    ? opening.request : undefined;
}

const detailReadsByApi = new WeakMap<ApiClient, Map<string, Promise<{ session: SessionView }>>>();

/** Record a detail lookup in flight, so other readers of the same row can join it. */
export function trackSessionDetailRead<T extends Promise<{ session: SessionView }>>(api: ApiClient, sessionId: string, read: T): T {
  let reads = detailReadsByApi.get(api);
  if (!reads) {
    reads = new Map();
    detailReadsByApi.set(api, reads);
  }
  reads.set(sessionId, read);
  const settle = () => { if (reads.get(sessionId) === read) reads.delete(sessionId); };
  read.then(settle, settle);
  return read;
}

/**
 * A detail read for the reader's mount metadata refresh (#5222). It joins a lookup already in
 * flight for the same row instead of sending a second one. A caller whose result must be newer
 * than its own start (a fenced load, the Background Work inventory) reads directly instead.
 */
export function readSessionDetail(api: ApiClient, sessionId: string): Promise<{ session: SessionView }> {
  return detailReadsByApi.get(api)?.get(sessionId) ?? trackSessionDetailRead(api, sessionId, api.session(sessionId));
}

/** Forget every primed read for this client, as when the connection drops. */
export function clearPrimedSessionOpens(api: ApiClient): void {
  const primed = primedByApi.get(api);
  for (const entry of primed?.values() ?? []) entry.detail?.load.cancel();
  primed?.clear();
}

function primedFor(api: ApiClient, now: number): Map<string, PrimedEntry> {
  let primed = primedByApi.get(api);
  if (!primed) {
    primed = new Map();
    primedByApi.set(api, primed);
  }
  for (const [sessionId, entry] of primed) {
    if (now - entry.startedAt < PRIMED_READ_TTL_MS) continue;
    entry.detail?.load.cancel();
    primed.delete(sessionId);
  }
  return primed;
}
