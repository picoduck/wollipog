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
 */
export interface PaletteHome {
  groups: readonly { id: "needs-input" | "ready-for-review"; sessionIds: readonly string[]; more: number }[];
  recent: readonly string[];
  /** Recently opened, but not yet named by any list here: an archived one, until the catalog is read. */
  unnamed: readonly string[];
  /** Those the catalog has named since. */
  lateArchived: readonly string[];
  /** Captured after the palette had already shown rows, so its own follow them. */
  trailing: boolean;
}

export function capturePaletteHome({ sessions, recent, reminders, pins, trailing }: {
  sessions: ReadonlyMap<string, SessionView>;
  /** Recently opened session ids, newest first. */
  recent: readonly string[];
  reminders: ReadonlyMap<string, SessionReminderView>;
  pins: ReadonlySet<string>;
  trailing: boolean;
}): PaletteHome {
  const { needsInput, readyForReview } = sessionsNeedingYou(sessions.values(), reminders, pins);
  const group = (id: "needs-input" | "ready-for-review", all: readonly SessionView[], limit: number) =>
    ({ id, sessionIds: all.slice(0, limit).map((session) => session.id), more: Math.max(0, all.length - limit) });
  const groups = [
    group("needs-input", needsInput, PALETTE_NEEDS_INPUT_LIMIT),
    group("ready-for-review", readyForReview, PALETTE_READY_LIMIT),
  ].filter((entry) => entry.sessionIds.length > 0);
  const listed = new Set(groups.flatMap((entry) => entry.sessionIds));
  return {
    groups,
    recent: recent.filter((id) => sessions.has(id) && !listed.has(id)),
    unnamed: recent.filter((id) => !sessions.has(id)),
    lateArchived: [],
    trailing,
  };
}

/** The same rows, then any archived recent session named since they were captured. */
export function extendPaletteHome(home: PaletteHome, sessions: ReadonlyMap<string, SessionView>): PaletteHome {
  const named = home.unnamed.filter((id) => sessions.get(id)?.archived);
  return named.length === 0 ? home : {
    ...home,
    unnamed: home.unnamed.filter((id) => !named.includes(id)),
    lateArchived: [...home.lateArchived, ...named],
  };
}

/** What an empty query's session rows need beyond the session to name its status. */
export interface PaletteStatusContext {
  reminders?: ReadonlyMap<string, SessionReminderView>;
  runnerOnline?: (runnerId: string) => boolean;
  /** The list naming archived sessions is out of date and being read again, so a session no list
   * names is not known to be gone. */
  catalogPending?: boolean;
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

function homeSections(home: PaletteHome, input: PaletteModelInput): PaletteSection[] {
  const working = sessionsWithWorkingDescendants([...input.sessions.values()].filter((session) => !session.archived));
  let number = 0;
  const row = (sectionId: PaletteSectionId, id: string): PaletteEntry => {
    const session = input.sessions.get(id);
    number += 1;
    const place = number <= PALETTE_NUMBERED_SESSIONS ? { number } : {};
    const key = `${sectionId}:${id}`;
    if (!session) {
      return {
        kind: "session", key, ...place, disabled: true,
        label: "Session Unavailable",
        detail: input.context?.catalogPending
          ? "Its details aren't loaded right now." : "It may have been deleted, or you may not have access.",
        status: { label: "Session Unavailable", tone: "neutral", pulse: false },
        view: { name: "session", id },
      };
    }
    const at = paletteSessionTime(session);
    return {
      ...sessionEntry(session, key, homeSessionStatus(session, input.context ?? {}, working.has(id))),
      ...place,
      ...(at === undefined ? {} : { at }),
    };
  };
  const section = (id: PaletteSectionId, sessionIds: readonly string[], more = 0): PaletteSection => ({
    id,
    label: PALETTE_SECTION_LABELS[id],
    entries: [
      ...sessionIds.map((sessionId) => row(id, sessionId)),
      ...(more > 0 ? [{ kind: "action" as const, key: `more:${id}`, action: "open-sessions" as const,
        label: `${more} More in Sessions`, icon: "list" as const }] : []),
    ],
  });
  return [
    ...home.groups.map((group) => section(group.id, group.sessionIds, group.more)),
    section("recent", home.recent),
    section("recent-archived", home.lateArchived),
  ];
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
    // Rows named after the palette was already on screen follow the ones it showed.
    const late = (entry: PaletteSection) => entry.id === "recent-archived" || input.home?.trailing === true;
    return [
      ...sessions.filter((entry) => !late(entry)),
      section("go-to", [...input.destinations]),
      section("actions", [...input.actions]),
      ...sessions.filter(late),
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
