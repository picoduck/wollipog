import type { SessionReminderView, SessionView } from "@wollipog/protocol";
import { sessionAgentLabel } from "./components/agent-options.js";
import { sessionArchiveSearchDetail } from "./archive-browser.js";
import type { GlobalViewName } from "./navigation.js";
import { completeSessionId, sessionIdMatcher } from "./session-id-query.js";
import { sessionFollowUp, sessionsWithWorkingDescendants } from "./session-follow-up.js";
import { sessionsNeedingYou } from "./session-reminders.js";
import { sessionRowStatus } from "./session-row-status.js";
import { sessionStatusSummary, statusMeta, type StatusMeta } from "./status-meta.js";
import type { View } from "./store.js";

/**
 * The command palette's model (#1978; docs/design-system.md §4.1 Search). Pure, so the sections,
 * their order, Recent's cap and the transcript deduplication are unit-tested without a DOM.
 */

/** The palette actions. A toggle names the state it switches to, so its label changes with the state. */
export type PaletteActionId = "toggle-sessions-view" | "toggle-rail-labels" | "open-shortcut-reference" | "open-sessions";

interface PaletteRow {
  /** Stable within one render: the React key and the option id's seed. */
  key: string;
  label: string;
  /** The second line. */
  detail?: string;
  /** A transcript snippet with ⟪⟫ match marks: the third line of a session, the second of a hit. */
  snippet?: string;
  /** The last-activity time trailing line 1, as on the Sessions list's rows (§5.2): an empty query's
   * session rows only. */
  at?: number;
  /** What picking the row does, at its trailing edge: the session a whole ID names. */
  cue?: string;
  /** The keycap text, when the row has a binding. */
  keys?: string;
  /** Its place among an empty query's first six session rows, which the palette's chords open. */
  number?: number;
  /** A row kept in its place although its session is gone: it cannot be picked. */
  disabled?: boolean;
}

/** One selectable palette row. `view` is the navigation target. */
export type PaletteEntry =
  | PaletteRow & { kind: "session"; status: StatusMeta; view: View }
  | PaletteRow & { kind: "transcript"; view: View }
  | PaletteRow & { kind: "destination"; icon: GlobalViewName | "settings"; view: View }
  | PaletteRow & { kind: "action"; action: PaletteActionId; icon: "board" | "list" | "labels-on" | "labels-off" | "keyboard" };

export type PaletteSectionId = "needs-input" | "ready-for-review" | "recent" | "recent-archived" | "sessions" | "transcripts" | "go-to" | "actions";

/** Title Case section labels (§9.1). */
export const PALETTE_SECTION_LABELS: Readonly<Record<PaletteSectionId, string>> = {
  "needs-input": "Needs Your Input",
  "ready-for-review": "Ready for Review",
  recent: "Recent",
  "recent-archived": "Archived",
  sessions: "Sessions",
  transcripts: "In Transcripts",
  "go-to": "Go To",
  actions: "Actions",
};

export interface PaletteSection {
  id: PaletteSectionId;
  label: string;
  entries: PaletteEntry[];
}

/** One transcript hit as the search API returns it. */
export interface TranscriptHit {
  sessionId: string;
  snippet: string;
  title: string;
}

/** The transcript search API's minimum query length. The palette does not change it. */
export const TRANSCRIPT_QUERY_MIN = 3;

/** Title matches listed under Sessions. */
export const PALETTE_SESSION_LIMIT = 8;

/** Rows of an empty query's attention groups. With both groups full, Recent still starts on the first
 * screen of a laptop and of a phone; the rest are one row away, in Sessions. */
export const PALETTE_NEEDS_INPUT_LIMIT = 4;
export const PALETTE_READY_LIMIT = 3;

/** Session rows of an empty query that a chord opens directly. */
export const PALETTE_NUMBERED_SESSIONS = 6;

/** A query long enough to show, too short to search transcripts: the hint row's condition. */
export function transcriptQueryTooShort(query: string): boolean {
  const length = query.trim().length;
  return length > 0 && length < TRANSCRIPT_QUERY_MIN;
}

/**
 * What a session row's dot and second line say: a pending request outranks the lifecycle, as on every
 * surface. The request is named as the Sessions list names it, by its kind ("Approval Required"), so
 * three pending approvals read Approval Required rather than a generic Needs Your Input.
 */
export function paletteSessionStatus(session: SessionView): StatusMeta {
  const attention = session.pendingApproval
    ? sessionStatusSummary(session).conditions.find((condition) => condition.kind === "attention")
    : undefined;
  return attention ? attention.meta : statusMeta("session", session.status);
}

/** A session's second line. It names the status its dot shows, so a pending request reads as the
 * Sessions list says it ("Approval Required"), not as the lifecycle under it ("Awaiting Input"). */
function sessionDetail(session: SessionView, status = paletteSessionStatus(session)): string {
  return sessionArchiveSearchDetail(session, status.label);
}

/** When the session last did something, as the Sessions list's row time reads it. */
export function paletteSessionTime(session: SessionView): number | undefined {
  return session.attention?.meaningfulAt ?? (session.lastEventAt || session.updatedAt || session.createdAt || undefined);
}

function sessionEntry(session: SessionView, key: string, status = paletteSessionStatus(session)): PaletteEntry & { kind: "session" } {
  return {
    kind: "session",
    key,
    label: session.title || session.id,
    detail: sessionDetail(session, status),
    status,
    view: { name: "session", id: session.id },
  };
}

function queryTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Rank sessions for the palette: every whitespace-separated term must match somewhere in
 * title/workspace/agent (case-insensitive); title hits rank above workspace/agent-only hits,
 * then most-recently-updated wins. Empty query = most recent sessions. A session the query names by
 * ID (#4240) ranks above them all, and a whole ID offers to open it.
 */
export function matchSessions(sessions: SessionView[], q: string, limit: number): Array<PaletteEntry & { kind: "session" }> {
  const terms = queryTerms(q);
  const named = sessionIdMatcher(q);
  const completeId = completeSessionId(q);
  const scored: { score: number; s: SessionView }[] = [];
  for (const s of sessions) {
    if (named?.(s.id)) {
      scored.push({ score: terms.length + 1, s });
      continue;
    }
    const title = s.title.toLowerCase();
    const agentLabel = sessionAgentLabel(s.agentName, s.driver, s.agentId);
    const rest = `${s.projectName ?? ""} ${s.workspaceName ?? ""} ${agentLabel} ${s.agentName ?? ""} ${sessionArchiveSearchDetail(s)}`.toLowerCase();
    if (terms.length === 0) {
      scored.push({ score: 0, s });
      continue;
    }
    let titleHits = 0;
    let ok = true;
    for (const t of terms) {
      if (title.includes(t)) titleHits++;
      else if (!rest.includes(t)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    scored.push({ score: titleHits, s });
  }
  scored.sort((a, b) => b.score - a.score || b.s.updatedAt - a.s.updatedAt);
  return scored.slice(0, limit).map(({ s }) => ({
    ...sessionEntry(s, `session:${s.id}`),
    ...(s.id === completeId ? { cue: "Open Session" } : {}),
  }));
}

/** Whether every term of the query appears in the row's label or second line. */
function rowMatches(entry: PaletteEntry, terms: readonly string[]): boolean {
  const text = `${entry.label} ${entry.detail ?? ""}`.toLowerCase();
  return terms.every((term) => text.includes(term));
}

/**
 * A snippet that starts on a word boundary.
 *
 * The index cuts a snippet at a token, and its tokenizer splits words at apostrophes and
 * underscores, so a snippet taken from the middle of a text can open on the tail of a word
 * ("…t work", "…name is"). After the leading ellipsis the first word is dropped unless it holds the
 * match, along with any punctuation left in front of the next one. A snippet from the start of its
 * text has no ellipsis and is kept whole.
 */
export function snippetFromWordBoundary(snippet: string): string {
  const text = snippet.trimStart();
  if (!text.startsWith("…")) return text;
  const body = text.slice(1);
  const firstWord = /^\S*\s+/.exec(body);
  if (!firstWord || firstWord[0].includes("⟪")) return `…${body.trimStart()}`;
  const rest = body.slice(firstWord[0].length).replace(/^[^\p{L}\p{N}⟪]+/u, "");
  return rest ? `…${rest}` : `…${body.trimStart()}`;
}

/**
 * Which session is on which row while the query is empty (#5362): ids only, captured once per
 * palette. Rows read their status live, but a request that arrives, a session that is answered and
 * one that is removed never change which session a row, a pointer over it or its number stands for.
 * Sections are only ever added, after the rest, so numbers count on.
 */
export interface PaletteHome {
  sections: readonly PaletteHomeSection[];
  /** Recently opened, but not yet named by any list here: an archived one, until the catalog is read. */
  unnamed: readonly string[];
  /** Captured without the attention facts: the two groups are still to come. */
  attentionPending: boolean;
}

interface PaletteHomeSection {
  id: "needs-input" | "ready-for-review" | "recent" | "recent-archived";
  sessionIds: readonly string[];
  /** Sessions of this group past the rows it shows. */
  more: number;
  /** Named after the palette had already shown rows, so it follows them. */
  late: boolean;
}

/** What says who is waiting beyond the sessions themselves. Only the store's inventory brings the
 * reminders, and a snoozed session must not be called waiting before they are known. */
export interface PaletteAttention {
  reminders: ReadonlyMap<string, SessionReminderView>;
  pins: ReadonlySet<string>;
}

/** The two attention groups, without the sessions already on a row. */
function attentionSections(sessions: ReadonlyMap<string, SessionView>, { reminders, pins }: PaletteAttention,
  listed: ReadonlySet<string>, late: boolean): PaletteHomeSection[] {
  const { needsInput, readyForReview } = sessionsNeedingYou(sessions.values(), reminders, pins);
  const group = (id: PaletteHomeSection["id"], all: readonly SessionView[], limit: number): PaletteHomeSection => {
    const ids = all.map((session) => session.id).filter((sessionId) => !listed.has(sessionId));
    return { id, sessionIds: ids.slice(0, limit), more: Math.max(0, ids.length - limit), late };
  };
  return [
    group("needs-input", needsInput, PALETTE_NEEDS_INPUT_LIMIT),
    group("ready-for-review", readyForReview, PALETTE_READY_LIMIT),
  ].filter((section) => section.sessionIds.length > 0);
}

const listedIds = (sections: readonly PaletteHomeSection[]) => new Set(sections.flatMap((section) => section.sessionIds));

export function capturePaletteHome({ sessions, recent, attention, trailing }: {
  sessions: ReadonlyMap<string, SessionView>;
  /** Recently opened session ids, newest first. */
  recent: readonly string[];
  /** Null before the store has an inventory. */
  attention: PaletteAttention | null;
  /** The palette has already shown rows. */
  trailing: boolean;
}): PaletteHome {
  const groups = attention ? attentionSections(sessions, attention, new Set(), trailing) : [];
  const listed = listedIds(groups);
  const recentIds = recent.filter((id) => sessions.has(id) && !listed.has(id));
  return {
    sections: recentIds.length === 0 ? groups : [...groups, { id: "recent", sessionIds: recentIds, more: 0, late: trailing }],
    unnamed: recent.filter((id) => !sessions.has(id)),
    attentionPending: attention === null,
  };
}

/** The same rows, then what has become known since: the attention groups, then any archived recent
 * session. While the socket is down only the catalog answers, so the archived one can come first. */
export function extendPaletteHome(home: PaletteHome, sessions: ReadonlyMap<string, SessionView>,
  attention: PaletteAttention | null): PaletteHome {
  if (home.attentionPending && attention) {
    const sections = [...home.sections, ...attentionSections(sessions, attention, listedIds(home.sections), true)];
    const listed = listedIds(sections);
    return { sections, unnamed: home.unnamed.filter((id) => !listed.has(id)), attentionPending: false };
  }
  const named = home.unnamed.filter((id) => sessions.get(id)?.archived);
  const earlier = home.sections.find((section) => section.id === "recent-archived");
  // Rows added to a section that others follow would move those.
  if (named.length === 0 || (earlier && earlier !== home.sections.at(-1))) return home;
  return {
    ...home,
    sections: [...home.sections.filter((section) => section !== earlier),
      { id: "recent-archived", sessionIds: [...earlier?.sessionIds ?? [], ...named], more: 0, late: true }],
    unnamed: home.unnamed.filter((id) => !named.includes(id)),
  };
}

/** What an empty query's session rows need beyond the session to name its status. */
export interface PaletteStatusContext {
  reminders?: ReadonlyMap<string, SessionReminderView>;
  runnerOnline?: (runnerId: string) => boolean;
  /** A list that names sessions is still to be read, or read again, so a session no list names is
   * not known to be gone. */
  listsPending?: boolean;
  /** Known to be gone, whatever is still to be read. */
  isGone?: (sessionId: string) => boolean;
}

/** The status an empty query's row names: what the session needs from the person, as its Sessions
 * row's badge says it, or its own status once it needs nothing. */
function homeSessionStatus(session: SessionView, context: PaletteStatusContext, familyWorking: boolean): StatusMeta {
  const reminder = context.reminders?.get(session.id);
  if (session.archived || (reminder?.state !== "fired" && sessionFollowUp(session, { familyWorking }).priority < 2)) {
    return paletteSessionStatus(session);
  }
  const { badge, lifecycle } = sessionRowStatus(session, {
    runnerOnline: context.runnerOnline?.(session.runnerId), reminder, familyWorking });
  return (badge ?? lifecycle).meta;
}

/** Its status in words, and that its machine is offline when that status does not say so: a question
 * there still waits for the person, but cannot be answered until the machine is back. */
function homeStatusLabel(session: SessionView, status: StatusMeta, context: PaletteStatusContext): string {
  const offline = session.archived ? undefined : sessionStatusSummary(session, { runnerOnline: context.runnerOnline?.(session.runnerId) })
    .conditions.find((condition) => condition.kind === "disconnected")?.meta.label;
  return offline && offline !== status.label ? `${status.label} · ${offline}` : status.label;
}

function homeSections(home: PaletteHome, input: PaletteModelInput): (PaletteSection & { late: boolean })[] {
  const working = sessionsWithWorkingDescendants([...input.sessions.values()].filter((session) => !session.archived));
  let number = 0;
  const row = (sectionId: PaletteSectionId, id: string): PaletteEntry => {
    const session = input.sessions.get(id);
    number += 1;
    const place = number <= PALETTE_NUMBERED_SESSIONS ? { number } : {};
    const key = `${sectionId}:${id}`;
    // The row holds only an id, so it opens as the session's own page reads it.
    if (!session && input.context?.listsPending && !input.context.isGone?.(id)) {
      const label = "Session Details Not Loaded";
      return { kind: "session", key, ...place, label, detail: "You can still open it.",
        status: { label, tone: "neutral", pulse: false }, view: { name: "session", id } };
    }
    if (!session) {
      return {
        kind: "session", key, ...place, disabled: true,
        label: "Session Unavailable",
        detail: "It may have been deleted, or you may not have access.",
        status: { label: "Session Unavailable", tone: "neutral", pulse: false },
        view: { name: "session", id },
      };
    }
    const at = paletteSessionTime(session);
    const context = input.context ?? {};
    const status = homeSessionStatus(session, context, working.has(id));
    return {
      ...sessionEntry(session, key, status),
      detail: sessionArchiveSearchDetail(session, homeStatusLabel(session, status, context)),
      ...place,
      ...(at === undefined ? {} : { at }),
    };
  };
  return home.sections.map(({ id, sessionIds, more, late }) => ({
    id,
    late,
    label: PALETTE_SECTION_LABELS[id],
    entries: [
      ...sessionIds.map((sessionId) => row(id, sessionId)),
      ...(more > 0 ? [{ kind: "action" as const, key: `more:${id}`, action: "open-sessions" as const,
        label: `${more} More in Sessions`, icon: "list" as const }] : []),
    ],
  }));
}

export interface PaletteModelInput {
  query: string;
  /** Every session the palette can name, live and archived, by id. */
  sessions: ReadonlyMap<string, SessionView>;
  /** The empty query's session rows, or null before there is an inventory to take them from. */
  home: PaletteHome | null;
  context?: PaletteStatusContext;
  /** Transcript hits for the current query, in rank order. */
  hits: readonly TranscriptHit[];
  /** Go To rows, already limited to what this device shows. */
  destinations: readonly PaletteEntry[];
  actions: readonly PaletteEntry[];
}

/**
 * The palette's sections, in order, without the empty ones.
 *
 * An empty query shows who is waiting for the user (Needs Your Input, Ready for Review), where they
 * were (Recent), where they can go (Go To) and what they can do (Actions). A query shows title
 * matches (Sessions), transcript hits on other sessions (In Transcripts), then the destinations and
 * actions it matches. A hit on a session already listed is that row's third line rather than a
 * second row for the same session.
 */
export function paletteSections(input: PaletteModelInput): PaletteSection[] {
  const terms = queryTerms(input.query);
  const section = (id: PaletteSectionId, entries: PaletteEntry[]): PaletteSection =>
    ({ id, label: PALETTE_SECTION_LABELS[id], entries });
  if (terms.length === 0) {
    const sessions = input.home ? homeSections(input.home, input) : [];
    const placed = (late: boolean) => sessions.filter((entry) => entry.late === late).map(({ id, entries }) => section(id, entries));
    return [
      ...placed(false),
      section("go-to", [...input.destinations]),
      section("actions", [...input.actions]),
      // Rows named after the palette was already on screen follow the ones it showed.
      ...placed(true),
    ].filter((entry) => entry.entries.length > 0);
  }
  const sessions = matchSessions([...input.sessions.values()], input.query, PALETTE_SESSION_LIMIT);
  const listed = new Map(sessions.map((entry) => [(entry.view as { id: string }).id, entry]));
  const seen = new Set<string>();
  const transcripts: PaletteEntry[] = [];
  // The server returns a session's best hit first, so the first one per session wins.
  for (const hit of input.hits) {
    if (seen.has(hit.sessionId)) continue;
    seen.add(hit.sessionId);
    const snippet = snippetFromWordBoundary(hit.snippet);
    const row = listed.get(hit.sessionId);
    if (row) {
      row.snippet = snippet;
      continue;
    }
    const session = input.sessions.get(hit.sessionId);
    transcripts.push({
      kind: "transcript",
      key: `transcript:${hit.sessionId}`,
      label: hit.title || session?.title || hit.sessionId,
      detail: session ? sessionDetail(session) : "Session State Unavailable",
      snippet,
      view: { name: "session", id: hit.sessionId },
    });
  }
  return [
    section("sessions", sessions),
    section("transcripts", transcripts),
    section("go-to", input.destinations.filter((entry) => rowMatches(entry, terms))),
    section("actions", input.actions.filter((entry) => rowMatches(entry, terms))),
  ].filter((entry) => entry.entries.length > 0);
}
