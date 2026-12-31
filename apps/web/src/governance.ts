/**
 * Governance decisions as transcript context, and every decision in the session as Decision History.
 *
 * The control plane records an intentionally content-safe audit log: it carries actors, policy
 * ids, stages, and outcomes, but never tool input, question answers, or credentials. Everything
 * here reads only those safe fields, so both the transcript annotation and the side panel's
 * Decision History preserve that boundary.
 *
 * Two projections read the same audit. `governanceDecisions` is the transcript merge's input: the
 * policy and fail-closed outcomes that may lack a row of their own. `decisionHistory` adds what a
 * person decided (permissions, questions, workflow decisions, guardrail and sign-in cards), which
 * the transcript already shows in place, so only the panel lists those (#2213).
 *
 * Placement contract: `requestId` is the only join key between an audit entry and a transcript
 * row. Resolved permissions and questions already render their own outcome in place, so those
 * entries are left alone (annotating them again would duplicate the outcome). Policy-hook
 * decisions on current runners have native transcript events at their exact sequence; older
 * histories have only the audit record, so those are materialized as compact chronological rows
 * anchored to the last loaded event at or before the decision's timestamp.
 */
import type {
  ApprovalKind,
  GovernanceActor,
  GovernanceAuditEntry,
  GovernanceAuditOutcome,
  GovernanceAuditStage,
} from "@wollipog/protocol";
import { unavailableEvidenceSentence } from "@wollipog/protocol";
import type { DecisionActor, DecisionOutcome } from "./decision-record.js";
import { isCollapsibleWorkItem, type TimelineItem } from "./timeline.js";

export interface GovernanceOutcome {
  /** The past-tense outcome word, from the `requestDecision` vocabulary (#2204). */
  outcome: DecisionOutcome;
  /** Who decided. A member is named relative to the viewer when rendered (#2527) and a policy by
   * its display name; neither id is ever shown. */
  actor?: DecisionActor;
  detail: string;
}

/** A single user-visible governance outcome, reduced to content-safe display fields. */
export interface GovernanceDecision extends GovernanceOutcome {
  auditId: string;
  requestId: string;
  policyId?: string;
  timestamp: number;
  /** What the request was for, from the audit's content-safe scope. Native policy-hook events carry
   * no scope, so a transcript row from one has none of these. */
  toolName?: string;
  path?: string;
  branch?: string;
  /** An agent's question answered by a policy, rather than a tool request. */
  question?: true;
  /** What a person decided, when it was not a tool request: names the row in Decision History. */
  requestKind?: Exclude<ApprovalKind, "permission" | "policy_hook" | "question">;
}

/** Number of newest audit records fetched per page. Older pages are loaded to cover the visible
 * transcript window and can also be requested explicitly from Decision History. */
export const GOVERNANCE_AUDIT_LIMIT = 200;

function policyActor(actor: GovernanceActor, governancePolicyId: string | undefined): DecisionActor {
  const policyId = governancePolicyId ?? (actor.kind === "policy" ? actor.id : undefined);
  return policyId ? { kind: "policy", policyId } : { kind: "policy" };
}

/**
 * A policy hook's terminal outcome, shared by the audit snapshot and the native
 * `policy_hook_decision` event so the two can never word the same decision differently.
 *
 * The audit records a policy's denial twice (its `policy_decision` and its `resolution`), so only
 * the first is a row there. A native event is only ever the terminal record, so for one every
 * allow or deny is a row.
 */
export function policyHookOutcome(
  stage: GovernanceAuditStage,
  outcome: GovernanceAuditOutcome,
  actor: GovernanceActor,
  governancePolicyId: string | undefined,
  source: "audit" | "event",
): GovernanceOutcome | null {
  if (stage === "policy_decision" && outcome === "denied") {
    return {
      outcome: "blocked",
      actor: actor.kind === "system" ? { kind: "wollipog" } : policyActor(actor, governancePolicyId),
      detail: actor.kind === "system"
        ? "The tool was denied because its approval could not be completed safely."
        : "The matched policy denied this tool.",
    };
  }
  if (stage !== "resolution") return null;
  if (outcome === "timed_out") {
    return {
      outcome: "timed_out",
      ...(governancePolicyId ? { actor: { kind: "policy", policyId: governancePolicyId } } : {}),
      detail: "The policy deadline expired, so the tool was denied.",
    };
  }
  if (outcome === "aborted") {
    return { outcome: "ended_early", detail: "The approval ended before the tool could run." };
  }
  if (actor.kind === "system" && outcome === "denied") {
    return {
      outcome: "blocked",
      actor: { kind: "wollipog" },
      detail: "The tool was denied because its approval could not be completed safely.",
    };
  }
  if (actor.kind === "policy" && outcome === "allowed") {
    return { outcome: "allowed", actor: policyActor(actor, governancePolicyId), detail: "The matched policy allowed this tool." };
  }
  if (actor.kind === "policy" && outcome === "denied" && source === "event") {
    return { outcome: "blocked", actor: policyActor(actor, governancePolicyId), detail: "The matched policy denied this tool." };
  }
  if (actor.kind === "human" && (outcome === "allowed" || outcome === "denied")) {
    return {
      outcome: outcome === "allowed" ? "allowed" : "rejected",
      actor: { kind: "member", ...(actor.id ? { userId: actor.id } : {}) },
      detail: outcome === "allowed" ? "The suspended tool invocation resumed." : "The suspended tool invocation was blocked.",
    };
  }
  if (source === "audit") return null;
  if (outcome === "allowed") return { outcome: "allowed", detail: "The tool was allowed." };
  if (outcome === "denied") return { outcome: "blocked", detail: "The tool was denied." };
  return null;
}

export function governanceAuditPresentation(entry: GovernanceAuditEntry): GovernanceOutcome | null {
  if (entry.approvalKind === "question" && entry.actor.kind === "policy" && entry.outcome === "answered") {
    return {
      outcome: "answered_by_policy",
      actor: policyActor(entry.actor, entry.governancePolicyId),
      detail: "A routine question policy answered this question.",
    };
  }
  if (entry.approvalKind !== "policy_hook") return null;
  return policyHookOutcome(entry.stage, entry.outcome, entry.actor, entry.governancePolicyId, "audit");
}

/** The guardrail cards (§13): a person continues or stops at each. */
const GUARDRAIL_KINDS: ReadonlySet<ApprovalKind> = new Set<ApprovalKind>([
  "cost_budget",
  "cost_checkpoint",
  "cost_unpriced",
  "daily_budget",
  "max_tool_calls",
]);

/** Every request a person settles, other than a policy-hook ask. */
const HUMAN_DECISION_KINDS: ReadonlySet<ApprovalKind> = new Set<ApprovalKind>([
  "permission",
  "question",
  "workflow_decision",
  "authentication",
  ...GUARDRAIL_KINDS,
]);

/** What a denial records about evidence that could not be opened then (#1329): a fact about that moment,
 * not why it was denied. Empty when all of it could be, or when an older server did not judge it. */
function unavailableEvidenceDetail({ workflowDecision }: GovernanceAuditEntry): string[] {
  const sentence = unavailableEvidenceSentence(workflowDecision?.evidenceUnavailable?.length ?? 0,
    workflowDecision?.evidenceReferences?.length ?? 0);
  return sentence ? [sentence] : [];
}

/**
 * What a person decided (#2213), in the `requestDecision` vocabulary: Allowed, Rejected, Answered
 * or Dismissed (a sign-in action they chose is Resolved, since nothing was allowed). Only the
 * terminal `resolution` a person recorded counts; a failed delivery, a consumed or revoked
 * workflow approval, and a parent session's answer are not a person's decision. A policy-hook ask a
 * person settled is already one of `governanceAuditPresentation`'s outcomes. A tool policy's own
 * resolution of a provider permission is presented here too, so Policies lists it.
 */
export function humanDecisionPresentation(entry: GovernanceAuditEntry): GovernanceOutcome | null {
  if (entry.stage !== "resolution" || !HUMAN_DECISION_KINDS.has(entry.approvalKind)) return null;
  // A control-plane tool policy settles a provider permission itself: its terminal record is a
  // `resolution` by the policy (its earlier `policy_decision` is the same decision, not a row).
  if (entry.actor.kind === "policy" && entry.approvalKind === "permission") {
    const policy = policyActor(entry.actor, entry.governancePolicyId);
    if (entry.outcome === "allowed") return { outcome: "allowed", actor: policy, detail: "The matched policy allowed this request." };
    if (entry.outcome === "denied") return { outcome: "blocked", actor: policy, detail: "The matched policy denied this request." };
    return null;
  }
  if (entry.actor.kind !== "human") return null;
  const actor: DecisionActor = { kind: "member", ...(entry.actor.id ? { userId: entry.actor.id } : {}) };
  const question = entry.approvalKind === "question";
  switch (entry.outcome) {
    case "allowed":
      if (question) return null;
      return entry.approvalKind === "authentication"
        ? { outcome: "resolved", actor, detail: "A sign-in action was chosen." }
        : { outcome: "allowed", actor, detail: "The request was allowed." };
    case "denied":
      return question ? null : { outcome: "rejected", actor,
        detail: ["The request was rejected.", ...unavailableEvidenceDetail(entry)].join(" ") };
    case "answered":
      return question ? { outcome: "answered", actor, detail: "The question was answered." } : null;
    case "dismissed":
      return { outcome: "dismissed", actor, detail: "The request was dismissed." };
    default:
      return null;
  }
}

function projectDecisions(
  entries: readonly GovernanceAuditEntry[],
  present: (entry: GovernanceAuditEntry) => GovernanceOutcome | null,
): GovernanceDecision[] {
  const seen = new Set<string>();
  const decisions: GovernanceDecision[] = [];
  for (const entry of entries) {
    const outcome = present(entry);
    if (!outcome || seen.has(entry.auditId)) continue;
    seen.add(entry.auditId);
    const { toolName, path, branch } = entry.scope;
    const kind = entry.approvalKind;
    decisions.push({
      ...outcome,
      ...(entry.auditId.startsWith("disconnected_") ? { detail: outcome.detail + " The runner decided while disconnected." } : {}),
      auditId: entry.auditId,
      requestId: entry.requestId,
      ...(entry.governancePolicyId ? { policyId: entry.governancePolicyId } : {}),
      timestamp: entry.timestamp,
      ...(toolName ? { toolName } : {}),
      ...(path ? { path } : {}),
      ...(branch ? { branch } : {}),
      ...(kind === "question" ? { question: true as const } : {}),
      ...(kind !== "permission" && kind !== "policy_hook" && kind !== "question" ? { requestKind: kind } : {}),
    });
  }
  return decisions.sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Project the audit snapshot into oldest-first display decisions: the transcript merge's input.
 *
 * Deduplicated on `auditId` and ordered by timestamp while preserving the endpoint's stable
 * `(created_at, row_id)` order for ties. Random audit ids must not scramble rows across pages.
 */
export function governanceDecisions(entries: readonly GovernanceAuditEntry[]): GovernanceDecision[] {
  return projectDecisions(entries, governanceAuditPresentation);
}

/**
 * Every decision in the session, oldest-first, for Decision History (#2213): the transcript's
 * governance decisions plus what a person decided. A guardrail card a person settles is recorded
 * twice, under its visible and its replay request id, at the same instant; it is one decision.
 */
export function decisionHistory(entries: readonly GovernanceAuditEntry[]): GovernanceDecision[] {
  const settled = new Set<string>();
  return projectDecisions(entries, (entry) => {
    const governance = governanceAuditPresentation(entry);
    if (governance) return governance;
    const human = humanDecisionPresentation(entry);
    if (!human || !GUARDRAIL_KINDS.has(entry.approvalKind)) return human;
    const key = `${entry.approvalKind}\u0000${entry.outcome}\u0000${entry.actor.id ?? ""}\u0000${entry.timestamp}`;
    if (settled.has(key)) return null;
    settled.add(key);
    return human;
  });
}

/** The loaded transcript rows a decision can be shown at: governance rows by audit id, and every
 * occurrence of each request id with when it was settled. */
export interface TranscriptDecisionIndex {
  byAuditId: Map<string, number>;
  byRequestId: Map<string, Array<{ itemId: number; settledAt?: number }>>;
}

export function indexTranscriptDecisionRows(items: readonly TimelineItem[]): TranscriptDecisionIndex {
  const index: TranscriptDecisionIndex = { byAuditId: new Map(), byRequestId: new Map() };
  const add = (requestId: string, itemId: number, settledAt: number | undefined) => {
    const rows = index.byRequestId.get(requestId) ?? [];
    rows.push({ itemId, ...(settledAt !== undefined ? { settledAt } : {}) });
    index.byRequestId.set(requestId, rows);
  };
  for (const item of items) {
    if (item.kind === "permission" || item.kind === "question") add(item.requestId, item.id, item.resolvedAt);
    else if (item.kind === "governance_decision") {
      index.byAuditId.set(item.decision.auditId, item.id);
      add(item.decision.requestId, item.id, item.decision.timestamp);
    }
  }
  return index;
}

/** How far the runner's settled time and the audit's may disagree for one occurrence (two clocks). */
const SETTLED_AT_TOLERANCE_MS = 5 * 60_000;

/**
 * The transcript row that shows this decision's request. A provider can reuse a request id, so the
 * decision goes to the loaded occurrence settled nearest its audit time, and to none when that is
 * further than the clocks can disagree (only another occurrence is loaded). A lone occurrence with no
 * settled time (an older runner) is the row; several, any without one, are ambiguous.
 */
export function transcriptRowForDecision(index: TranscriptDecisionIndex, decision: GovernanceDecision): number | undefined {
  const governanceRow = index.byAuditId.get(decision.auditId);
  if (governanceRow !== undefined) return governanceRow;
  const rows = index.byRequestId.get(decision.requestId);
  if (!rows?.length) return undefined;
  if (rows.some((row) => row.settledAt === undefined)) return rows.length === 1 ? rows[0]!.itemId : undefined;
  const distance = (row: { settledAt?: number }) => Math.abs(row.settledAt! - decision.timestamp);
  const nearest = rows.reduce((best, row) => distance(row) < distance(best) ? row : best);
  return distance(nearest) <= SETTLED_AT_TOLERANCE_MS ? nearest.itemId : undefined;
}

/** Audit ids are append-only records, so the id list identifies the snapshot's content. */
export function sameGovernanceSnapshot(
  a: readonly GovernanceAuditEntry[],
  b: readonly GovernanceAuditEntry[],
): boolean {
  return a.length === b.length && a.every((entry, index) => entry.auditId === b[index]!.auditId);
}

/**
 * Decisions that need their own transcript row: the ones whose request has no timeline row of
 * its own. A resolved permission or question row already states its outcome in place.
 */
export function transcriptGovernanceDecisions(
  decisions: readonly GovernanceDecision[],
  items: readonly TimelineItem[],
): GovernanceDecision[] {
  const represented = new Set<string>();
  const nativeRequests = new Set<string>();
  for (const item of items) {
    if (item.kind === "permission" || item.kind === "question") represented.add(item.requestId);
    if (item.kind === "governance_decision" && item.id > 0) {
      represented.add(item.decision.auditId);
      nativeRequests.add(item.decision.requestId);
    }
  }
  return decisions.filter((decision) =>
    !represented.has(decision.requestId) &&
    !represented.has(decision.auditId) &&
    (!nativeRequests.has(decision.requestId) || decision.actor?.kind === "wollipog"));
}

export interface GovernanceAnchorEvent {
  seq: number;
  ts: number;
}

/**
 * Suffix minimum of event timestamps, in sequence order.
 *
 * Events are ordered by sequence, and their timestamps are NOT required to be non-decreasing:
 * hydrated runner pages validate contiguous `seq` and a non-negative `ts` and nothing more, so a
 * recovered history can legitimately step backwards in time. Binary-searching raw timestamps
 * would then anchor a decision to whichever slots the probes happened to hit. The suffix minimum
 * is non-decreasing by construction, and the last index whose suffix minimum is at or before a
 * timestamp is exactly the last event at or before it: that event qualifies and every later one
 * is strictly newer. On a well-behaved history it equals the raw timestamps.
 */
function suffixMinTimestamps(events: readonly GovernanceAnchorEvent[]): number[] {
  const suffix: number[] = new Array(events.length);
  let min = Number.POSITIVE_INFINITY;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    min = Math.min(min, events[index]!.ts);
    suffix[index] = min;
  }
  return suffix;
}

function anchorSeqFrom(
  events: readonly GovernanceAnchorEvent[],
  suffixMin: readonly number[],
  timestamp: number,
): number {
  let low = 0;
  let high = events.length - 1;
  let anchor = Number.NEGATIVE_INFINITY;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (suffixMin[mid]! <= timestamp) {
      anchor = events[mid]!.seq;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return anchor;
}

/**
 * Synthetic ids for governance rows, kept negative so they can never collide with an event
 * sequence in the reveal index, and stable per audit id so a row keeps its virtual-list identity
 * (and its open disclosure) across refetches.
 */
const governanceItemIds = new Map<string, number>();
let nextGovernanceItemId = -1;
const MAX_TRACKED_GOVERNANCE_ITEM_IDS = 4096;

export function governanceItemId(auditId: string): number {
  const existing = governanceItemIds.get(auditId);
  if (existing !== undefined) return existing;
  if (governanceItemIds.size >= MAX_TRACKED_GOVERNANCE_ITEM_IDS) governanceItemIds.clear();
  const id = nextGovernanceItemId--;
  governanceItemIds.set(auditId, id);
  return id;
}

/**
 * One timeline item per decision object, reused across merges.
 *
 * The row projector's incremental paths compare item identity slot by slot. Allocating a fresh
 * wrapper on every merge would mark every governance slot dirty on every streamed chunk, which
 * pushes the projector off its append/settle fast paths and back to re-projecting the whole
 * transcript — so a session would lose incremental rendering permanently after its first
 * governance outcome. Decision objects are themselves stable while the audit snapshot is
 * unchanged, so keying on them keeps unchanged rows identical.
 */
const governanceItems = new WeakMap<GovernanceDecision, TimelineItem>();

function governanceItem(decision: GovernanceDecision): TimelineItem {
  const cached = governanceItems.get(decision);
  if (cached) return cached;
  const item: TimelineItem = {
    kind: "governance_decision",
    id: governanceItemId(decision.auditId),
    decision,
  };
  governanceItems.set(decision, item);
  return item;
}

/**
 * Anchor of every governance row in a merged timeline: the sequence of the row's predecessor
 * (or -Infinity at the window head). Callers freeze these for rows that have rendered.
 */
export function landedGovernanceAnchors(merged: readonly TimelineItem[]): Map<string, number> {
  const anchors = new Map<string, number>();
  let previousSeq = Number.NEGATIVE_INFINITY;
  for (const item of merged) {
    if (item.kind === "governance_decision") anchors.set(item.decision.auditId, previousSeq);
    else previousSeq = item.id;
  }
  return anchors;
}

/**
 * Splice governance rows into a derived timeline at their chronological positions.
 *
 * Returns the input array unchanged (same identity) when there is nothing to add, so sessions
 * without governance activity keep the incremental row projector's fast path.
 */
export interface MergeGovernanceOptions {
  /**
   * The transcript ends in a work run that is still growing (the turn is running). Decisions that
   * belong inside or after that run are held back until a standalone row closes it: emitting
   * them now would put the row at the tail, and every streamed work item would then be inserted
   * in front of it instead of appended, which throws the row projector off its append fast path
   * for the rest of the turn. Once the turn settles the held decisions flush in one projection.
   */
  holdTrailingRun?: boolean;
  /**
   * Anchors of decisions that have already rendered, by audit id. A landed row is never held and
   * never moves: the status flips to running before the next turn's first event arrives, so
   * holding it again would make it vanish until a standalone event came in; and a later event
   * carrying an earlier timestamp (a recovered history, clocks that disagree between the runner
   * and the control plane) would otherwise re-anchor the row to the tail, where every streamed
   * work item is an insertion in front of it. A row pinned to the window head (-Infinity) is the
   * exception: it stays live so paging older activity can move it into place.
   */
  landed?: ReadonlyMap<string, number>;
}

export function mergeGovernanceDecisions(
  items: TimelineItem[],
  decisions: readonly GovernanceDecision[],
  events: readonly GovernanceAnchorEvent[],
  { holdTrailingRun = false, landed }: MergeGovernanceOptions = {},
): TimelineItem[] {
  if (!decisions.length) return items;
  const suffixMin = suffixMinTimestamps(events);
  const anchorOf = (decision: GovernanceDecision): number => {
    const frozen = landed?.get(decision.auditId);
    if (frozen !== undefined && Number.isFinite(frozen)) return frozen;
    return anchorSeqFrom(events, suffixMin, decision.timestamp);
  };
  const anchored = decisions
    .map((decision) => ({ decision, anchorSeq: anchorOf(decision) }))
    .sort((a, b) =>
      a.anchorSeq - b.anchorSeq ||
      a.decision.timestamp - b.decision.timestamp);

  const merged: TimelineItem[] = [];
  let next = 0;
  const flushBefore = (id: number) => {
    while (next < anchored.length && anchored[next]!.anchorSeq < id) {
      merged.push(governanceItem(anchored[next++]!.decision));
    }
  };
  for (const item of items) {
    // Only ever land immediately before a standalone row. A governance row placed inside a run of
    // collapsible work items would split the "Worked" block in two, and only the first fragment
    // keeps the original disclosure key — so an open block would silently collapse its tail when
    // the audit fetch settled. Placed immediately before a run it would instead become that
    // block's boundary and change its key. Deferring to the next standalone row leaves every work
    // group's identity untouched, at the cost of resolving position to the enclosing block rather
    // than to an individual tool call.
    if (!isCollapsibleWorkItem(item)) flushBefore(item.id);
    merged.push(item);
  }
  const trailingRunOpen = holdTrailingRun && items.length > 0 && isCollapsibleWorkItem(items[items.length - 1]!);
  if (!trailingRunOpen) {
    flushBefore(Number.POSITIVE_INFINITY);
  } else if (landed) {
    for (; next < anchored.length; next += 1) {
      const { decision } = anchored[next]!;
      if (landed.has(decision.auditId)) merged.push(governanceItem(decision));
    }
  }
  // Nothing landed: hand back the same array so the caller's identity checks keep the fast path.
  return merged.length === items.length ? items : merged;
}
