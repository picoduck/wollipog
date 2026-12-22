import type { DatabaseSync } from "node:sqlite";
import {
  REVIEW_ATTEMPTS_PER_ROUND, REVIEW_EQUIVALENCE_OUTPUT, REVIEW_ROUND_BUDGET, REVIEW_SESSION_OUTPUT_LIMIT_BYTES, sanitizedReviewSessionReason, validateReviewReport,
  REVIEW_SNAPSHOT_REFUSAL, sanitizedReviewSnapshotFailure,
  type ReviewAttemptRound, type ReviewAttemptVerdictView, type ReviewContinuationState, type ReviewFailureClass, type ReviewReport, type ReviewReportFinding,
  type ReviewRunHistory, type ReviewSessionAdmission, type ReviewSessionLink, type ReviewSessionState, type ReviewSessionUpdate, type ReviewSessionView,
  type ReviewRunsSummary, type ReviewSessionsPage, type SessionReviewHarness,
  type MergeReviewEvidence, type WorkflowDecisionResourceSnapshot,
} from "@wollipog/protocol";

type Recovery = Extract<WorkflowDecisionResourceSnapshot, { category: "review_attempt_recovery" }>;
type Row = {
  recovery_plan: string | null; recovery_occurrence: string | null;
  review_session_id: string; requester_session_id: string; runner_id: string; repository: string; pr_number: number;
  head_sha: string; reviewer: SessionReviewHarness; state: ReviewSessionState; output: string | null;
  output_truncated: number; reason: string | null; cancel_requested: number; created_at: number; updated_at: number;
  round_json: string | null; verdict_json: string | null; findings_json: string | null;
  admission_json: string | null;
  snapshot_failure_json: string | null;
  continuation_state: string | null;
};

const TERMINAL = new Set<string>(["completed", "failed", "cancelled"]);
const UPDATE_STATES = new Set<string>(["running", "completed", "failed", "cancelled"]);
const ACTIVE = "('requested','running')";
const PENDING = "('held','delivering')";
// The empty string records no result yet. NULL is a historical attempt without evidence.
// Compare revisions, since runner message times and receipt times use different clocks.
// A new attempt replaces a prior interruption for that PR only. Keep counting every
// owed continuation, even when the requester has already started its next round.
const CURRENT_INTERRUPTION = `r.interruption_revision = COALESCE(
  (SELECT result_revision FROM session_attention WHERE session_id=r.requester_session_id), '')
  AND NOT EXISTS (SELECT 1 FROM review_sessions newer
  WHERE newer.requester_session_id=r.requester_session_id AND newer.repository=r.repository COLLATE NOCASE
    AND newer.pr_number=r.pr_number AND newer.rowid>r.rowid)`;
const SUMMARY = `COUNT(*) AS count, SUM(state IN ${ACTIVE}) AS active,
  COUNT(*) FILTER (WHERE continuation_state IN ${PENDING}) AS pending,
  COUNT(*) FILTER (WHERE state='failed' AND continuation_state IN ${PENDING}) AS pending_failed,
  COUNT(*) FILTER (WHERE (continuation_state IN ('failed','uncertain') OR
    (state='failed' AND continuation_state IS NULL AND NOT cancel_requested)) AND ${CURRENT_INTERRUPTION}) AS blocked,
  COUNT(*) FILTER (WHERE (state='cancelled' OR
    (state='failed' AND continuation_state IS NULL AND cancel_requested)) AND ${CURRENT_INTERRUPTION}) AS canceled,
  MAX(MAX(updated_at, COALESCE(continuation_updated_at, 0))) AS updated_at`;

type SummaryRow = {
  count: number; active: number; pending: number; pending_failed: number;
  blocked: number; canceled: number; updated_at: number;
};

function summary(row: SummaryRow): ReviewRunsSummary {
  return {
    count: row.count, active: row.active, updatedAt: row.updated_at,
    ...(row.pending ? { pending: row.pending } : {}),
    ...(row.pending_failed ? { pendingFailed: row.pending_failed } : {}),
    ...(row.blocked || row.canceled ? { interrupted: row.blocked ? "blocked" : "canceled" } : {}),
  };
}

const SHA = /^[0-9a-f]{40}$/u;
const MODES = new Set<string>(["full", "delta", "rebase", "equivalent"]);
const VOTES = new Set<string>(["UPVOTE", "DOWNVOTE", "INVALID"]);
const FAILURE_CLASSES = new Set<string>([
  "runner_config", "snapshot", "sandbox", "transport", "timeout", "malformed_output", "tool_policy", "evidence_contract",
]);
const MAX_SCOPE_FILES = 5000;
const MAX_VALIDATION_ERRORS = 8;
const VALIDATION_ERROR_LIMIT = 300;

function parsedAdmission(value: unknown): ReviewSessionAdmission | null {
  if (!value || typeof value !== "object") return null;
  const { observedAt, unsandboxedSessions } = value as ReviewSessionAdmission;
  if (!Number.isSafeInteger(observedAt) || observedAt < 0 || !Array.isArray(unsandboxedSessions) ||
      !unsandboxedSessions.every((entry) => entry &&
        typeof entry.sessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(entry.sessionId) &&
        (entry.kind === "provider" || entry.kind === "agent_tui"))) return null;
  return { observedAt, unsandboxedSessions: unsandboxedSessions.map(({ sessionId, kind }) => ({ sessionId, kind })) };
}

const isCount = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max;
const isPath = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096;

/** A runner's planned round, or null when it is malformed. */
function parsedRound(value: unknown): ReviewAttemptRound | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const round = value as Partial<ReviewAttemptRound>;
  if (!isCount(round.epoch, 10_000) || !isCount(round.round, 1000) || !isCount(round.attempt, 1000) ||
      typeof round.mode !== "string" || !MODES.has(round.mode) || typeof round.baseSha !== "string" || !SHA.test(round.baseSha) ||
      !Array.isArray(round.scopeFiles) || round.scopeFiles.length > MAX_SCOPE_FILES || !round.scopeFiles.every(isPath)) return null;
  const since = round.mode === "delta" ? round.since : undefined;
  if (round.mode === "delta" && (typeof since !== "string" || !SHA.test(since))) return null;
  const from = round.mode === "rebase" ? round.rebasedFrom : undefined;
  if (round.mode === "rebase" && !(from && typeof from === "object" && typeof from.baseSha === "string" && SHA.test(from.baseSha) &&
      typeof from.headSha === "string" && SHA.test(from.headSha))) return null;
  // v277 (#4075): only a delta round can be a base-merge round, and an equivalence always is one.
  const equivalentTo = round.mode === "equivalent" ? round.equivalentTo : undefined;
  if (round.mode === "equivalent" && (typeof equivalentTo !== "string" || !SHA.test(equivalentTo) || round.baseMerge !== true ||
      round.scopeFiles.length)) return null;
  if (round.baseMerge !== undefined && (round.baseMerge !== true || (round.mode !== "delta" && round.mode !== "equivalent"))) return null;
  return {
    epoch: round.epoch, round: round.round, attempt: round.attempt, mode: round.mode, baseSha: round.baseSha, scopeFiles: [...round.scopeFiles],
    ...(since ? { since } : {}),
    ...(from ? { rebasedFrom: { baseSha: from.baseSha, headSha: from.headSha } } : {}),
    ...(round.baseMerge ? { baseMerge: true as const } : {}),
    ...(equivalentTo ? { equivalentTo } : {}),
  };
}

/** A runner's verdict, or null when it is malformed. */
function parsedVerdict(value: unknown): ReviewAttemptVerdictView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const verdict = value as Partial<ReviewAttemptVerdictView>;
  if (typeof verdict.valid !== "boolean" || typeof verdict.consumed !== "boolean" ||
      !(verdict.effectiveVote === null || typeof verdict.effectiveVote === "string" && VOTES.has(verdict.effectiveVote)) ||
      !(verdict.failureClass === null || typeof verdict.failureClass === "string" && FAILURE_CLASSES.has(verdict.failureClass)) ||
      !Array.isArray(verdict.validationErrors) || !verdict.validationErrors.every((error) => typeof error === "string")) return null;
  return {
    valid: verdict.valid, consumed: verdict.consumed, effectiveVote: verdict.effectiveVote, failureClass: verdict.failureClass,
    validationErrors: boundedErrors(verdict.validationErrors),
  };
}

function boundedErrors(errors: string[]): string[] {
  return errors.slice(0, MAX_VALIDATION_ERRORS).map((error) => error.slice(0, VALIDATION_ERROR_LIMIT));
}

function invalidVerdict(failureClass: ReviewFailureClass, errors: string[]): ReviewAttemptVerdictView {
  return { valid: false, consumed: true, effectiveVote: "INVALID", failureClass, validationErrors: boundedErrors(errors) };
}

/**
 * The verdict the control plane records for a finished attempt. The runner judged the attempt with
 * evidence only it has (the checkout and its tree); a valid verdict is checked again here against
 * the stored head and planned scope, so only a report this control plane validated carries a vote
 * and findings. A valid verdict needs a completed state with the whole output.
 */
function settledVerdict(row: Row, state: ReviewSessionState, round: ReviewAttemptRound | null, verdict: ReviewAttemptVerdictView | null,
  output: { text: string; truncated: boolean } | null): { verdict: ReviewAttemptVerdictView | null; findings: ReviewReportFinding[] } {
  if (!verdict?.valid) return { verdict: verdict ? { ...verdict, valid: false } : null, findings: [] };
  if (state !== "completed" || !output || output.truncated || !round) {
    return { verdict: invalidVerdict("evidence_contract", ["the report could not be validated by the control plane"]), findings: [] };
  }
  let report: unknown;
  try { report = JSON.parse(output.text); } catch { report = null; }
  const errors = validateReviewReport(report, { headSha: row.head_sha, scopeFiles: round.scopeFiles });
  if (errors.length) return { verdict: invalidVerdict("evidence_contract", errors), findings: [] };
  const valid = report as ReviewReport;
  return {
    verdict: { valid: true, consumed: true, effectiveVote: valid.vote, failureClass: null, validationErrors: [] },
    findings: valid.findings,
  };
}

function json<T>(text: string | null): T | null {
  if (text === null) return null;
  try { return JSON.parse(text) as T; } catch { return null; }
}

/** The longest prefix of `text` within `limit` UTF-8 bytes. */
function boundedText(text: string, limit: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return { text, truncated: false };
  return { text: bytes.subarray(0, limit).toString("utf8").replace(/�+$/u, ""), truncated: true };
}

export interface NewReviewSession {
  recovery?: { occurrenceId: string; plan: NonNullable<ReviewRunHistory["recovery"]> };
  roundBudget?: number;
  reviewSessionId: string;
  requesterSessionId: string;
  runnerId: string;
  pullRequest: { repository: string; number: number };
  headSha: string;
  reviewer: SessionReviewHarness;
}

/**
 * Review sessions (#3368). A row exists exactly for a session the control plane created as a
 * review: that is what makes the session's kind "review", and it never changes. The row records
 * whom the review is for and its one outcome. Only the runner that owns the review session may
 * report it, and a terminal state is final. A requester has at most one active review per pull request.
 */
export class ReviewSessions {
  private readonly statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(private readonly sql: DatabaseSync) {}

  private stmt(text: string): ReturnType<DatabaseSync["prepare"]> {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.sql.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  /** Only ControlPlaneDb.open installs this table; an attached connection never does (#3789). */
  static install(sql: DatabaseSync): void {
    sql.exec(`CREATE TABLE IF NOT EXISTS review_sessions (
      review_session_id TEXT PRIMARY KEY, requester_session_id TEXT NOT NULL, runner_id TEXT NOT NULL,
      repository TEXT NOT NULL, pr_number INTEGER NOT NULL, head_sha TEXT NOT NULL,
      reviewer TEXT NOT NULL CHECK (reviewer IN ('codex','claude-code')),
      state TEXT NOT NULL CHECK (state IN ('requested','running','completed','failed','cancelled')),
      output TEXT, output_truncated INTEGER NOT NULL DEFAULT 0, reason TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS review_sessions_requester ON review_sessions(requester_session_id);
    CREATE INDEX IF NOT EXISTS review_sessions_runner ON review_sessions(runner_id,state);
    DROP INDEX IF EXISTS review_sessions_one_active;
    CREATE UNIQUE INDEX IF NOT EXISTS review_sessions_one_active_pr ON review_sessions(requester_session_id,repository COLLATE NOCASE,pr_number)
      WHERE state IN ${ACTIVE};`);
    // v228 (#3369): each attempt's planned round, its contract verdict and a valid report's findings.
    const columns = new Set((sql.prepare("PRAGMA table_info(review_sessions)").all() as Array<{ name: string }>).map((c) => c.name));
    if (!columns.has("round_budget")) sql.exec("ALTER TABLE review_sessions ADD COLUMN round_budget INTEGER NOT NULL DEFAULT 4");
    // #3369: the one continuation each finished review owes its requester, and the durable prompt
    // command that carries it: held -> delivering -> delivered | uncertain | failed, or abandoned.
    for (const column of ["round_json", "verdict_json", "findings_json", "continuation_state", "continuation_command_id",
      "admission_json", "snapshot_failure_json", "interruption_revision", "recovery_occurrence", "recovery_plan"]) {
      if (!columns.has(column)) sql.exec(`ALTER TABLE review_sessions ADD COLUMN ${column} TEXT`);
    }
    sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS review_sessions_recovery ON review_sessions(recovery_occurrence)
      WHERE recovery_occurrence IS NOT NULL`);
    if (!columns.has("continuation_updated_at")) sql.exec("ALTER TABLE review_sessions ADD COLUMN continuation_updated_at INTEGER");
    sql.exec(`CREATE INDEX IF NOT EXISTS review_sessions_run ON review_sessions(requester_session_id,repository,pr_number);
      CREATE INDEX IF NOT EXISTS review_sessions_continuation_held ON review_sessions(requester_session_id)
        WHERE continuation_state='held';
      CREATE INDEX IF NOT EXISTS review_sessions_continuation_command ON review_sessions(continuation_command_id)
        WHERE continuation_state='delivering';`);
  }

  private row(reviewSessionId: string): Row | undefined {
    return this.stmt("SELECT * FROM review_sessions WHERE review_session_id=?").get(reviewSessionId) as Row | undefined;
  }

  private hasAny(): boolean {
    return this.stmt("SELECT 1 FROM review_sessions LIMIT 1").get() !== undefined;
  }

  private queryLinks(sessionIdsJson: string): Map<string, ReviewSessionLink> {
    const links = new Map<string, ReviewSessionLink>();
    const rows = this.stmt(
      `SELECT review_session_id, requester_session_id, repository, pr_number, head_sha, reviewer
        FROM review_sessions
        WHERE review_session_id IN (SELECT value FROM json_each(?))`,
    ).all(sessionIdsJson) as Array<Pick<Row,
      "review_session_id" | "requester_session_id" | "repository" | "pr_number" | "head_sha" | "reviewer"
    >>;
    for (const row of rows) {
      links.set(row.review_session_id, {
        requesterSessionId: row.requester_session_id,
        pullRequest: { repository: row.repository, number: row.pr_number },
        headSha: row.head_sha,
        reviewer: row.reviewer,
      });
    }
    return links;
  }

  /** Bulk review-session link lookup scoped to a JSON array of session IDs. */
  linksFor(sessionIdsJson: string | (() => string)): Map<string, ReviewSessionLink> {
    if (!this.hasAny()) return new Map();
    return this.queryLinks(typeof sessionIdsJson === "function" ? sessionIdsJson() : sessionIdsJson);
  }

  /** Bulk summary projection data scoped to the in-scope session IDs (omitting large payload columns
   * and unrelated requesters while retaining all historical attempts for every in-scope requester). */
  summaryProjectionData(sessionIdsJson: string | (() => string)): { links: Map<string, ReviewSessionLink>; summaries: Map<string, ReviewRunsSummary> } {
    const summaries = new Map<string, ReviewRunsSummary>();
    if (!this.hasAny()) return { links: new Map(), summaries };
    const idsJson = typeof sessionIdsJson === "function" ? sessionIdsJson() : sessionIdsJson;
    const links = this.queryLinks(idsJson);
    const rows = this.stmt(
      `SELECT requester_session_id, ${SUMMARY} FROM review_sessions r
        WHERE requester_session_id IN (SELECT value FROM json_each(?))
        GROUP BY requester_session_id`,
    ).all(idsJson) as Array<SummaryRow & { requester_session_id: string }>;
    for (const row of rows) {
      summaries.set(row.requester_session_id, summary(row));
    }
    return { links, summaries };
  }

  sessionIds(runnerId?: string, includeArchived = false): string[] {
    return (this.stmt(`SELECT r.review_session_id FROM review_sessions r JOIN sessions s ON s.id=r.review_session_id
      WHERE ${includeArchived ? "1" : "s.archived=0"} ${runnerId ? "AND r.runner_id=?" : ""}`)
      .all(...(runnerId ? [runnerId] : [])) as Array<{ review_session_id: string }>).map(row => row.review_session_id);
  }

  forRequester(requesterSessionId: string): string[] {
    return (this.stmt("SELECT review_session_id FROM review_sessions WHERE requester_session_id=?")
      .all(requesterSessionId) as Array<{ review_session_id: string }>).map(row => row.review_session_id);
  }

  /** The requester's active review session, if any. */
  activeFor(requesterSessionId: string, pullRequest?: { repository: string; number: number }): string | null {
    const row = this.stmt(`SELECT review_session_id FROM review_sessions WHERE requester_session_id=? AND state IN ${ACTIVE}
      ${pullRequest ? "AND repository=? COLLATE NOCASE AND pr_number=?" : ""}`)
      .get(requesterSessionId, ...(pullRequest ? [pullRequest.repository, pullRequest.number] : [])) as { review_session_id: string } | undefined;
    return row?.review_session_id ?? null;
  }

  recovered(occurrenceId: string): ReviewSessionView | null {
    const row = this.stmt("SELECT review_session_id FROM review_sessions WHERE recovery_occurrence=?")
      .get(occurrenceId) as Pick<Row, "review_session_id"> | undefined;
    return row ? this.view(row.review_session_id) : null;
  }

  /** A consumed grant remains spent even if preparation failed before a round was reported. */
  recoveryFailures(requester: string, target: Recovery): Recovery["failures"] {
    const pr = { repository: target.repository, number: target.pullRequest };
    const run = this.history(requester, pr);
    if (this.activeFor(requester, pr) || run.epoch !== target.epoch || run.lastAttempt?.round !== target.round ||
        run.lastAttempt.headSha !== target.headSha || run.lastAttempt.valid || run.lastAttempt.attempt >= 1000 ||
        run.consumedInLastRound !== REVIEW_ATTEMPTS_PER_ROUND || (run.lastValid?.round ?? 0) >= target.round) return;
    const rows = this.stmt(`SELECT review_session_id, repository, head_sha, round_json, verdict_json, recovery_plan
      FROM review_sessions WHERE requester_session_id=? AND repository=? COLLATE NOCASE AND pr_number=?
      ORDER BY rowid`).all(requester, target.repository, target.pullRequest) as Array<Pick<Row,
        "review_session_id" | "repository" | "head_sha" | "round_json" | "verdict_json" | "recovery_plan">>;
    const failures: NonNullable<Recovery["failures"]> = [];
    let latest;
    for (const row of rows) {
      const plan = json<ReviewRunHistory["recovery"]>(row.recovery_plan);
      if (plan?.epoch === target.epoch && plan.round === target.round) return;
      const round = json<ReviewAttemptRound>(row.round_json);
      if (!round) continue;
      latest = row;
      if (round.epoch !== target.epoch || round.round !== target.round) continue;
      const verdict = json<ReviewAttemptVerdictView>(row.verdict_json);
      if (!verdict?.consumed) continue;
      if (verdict.valid || !verdict.failureClass) return;
      failures.push({ reviewSessionId: row.review_session_id, attempt: round.attempt, headSha: row.head_sha,
        failureClass: verdict.failureClass });
    }
    if (latest?.review_session_id === target.lastReviewSessionId && latest.repository === target.repository &&
        failures.length === REVIEW_ATTEMPTS_PER_ROUND && failures.at(-1)?.reviewSessionId === target.lastReviewSessionId) return failures;
  }

  record(input: NewReviewSession, now: number): void {
    this.stmt(`INSERT INTO review_sessions(review_session_id,requester_session_id,runner_id,repository,pr_number,head_sha,
      reviewer,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'requested',?,?)`).run(
      input.reviewSessionId, input.requesterSessionId, input.runnerId, input.pullRequest.repository, input.pullRequest.number,
      input.headSha, input.reviewer, now, now,
    );
    if (input.recovery) {
      this.stmt("UPDATE review_sessions SET recovery_occurrence=?, recovery_plan=? WHERE review_session_id=?")
        .run(input.recovery.occurrenceId, JSON.stringify(input.recovery.plan), input.reviewSessionId);
    }
    this.stmt("UPDATE review_sessions SET round_budget=? WHERE review_session_id=?")
      .run(input.roundBudget ?? REVIEW_ROUND_BUDGET, input.reviewSessionId);
  }

  /** What every review session of a requester has cost so far, settled usage only. */
  spentFor(requesterSessionId: string): number {
    const row = this.stmt(`SELECT COALESCE(SUM(s.cost_usd), 0) AS spent FROM review_sessions r
      JOIN sessions s ON s.id = r.review_session_id WHERE r.requester_session_id=?`).get(requesterSessionId) as { spent: number };
    return row.spent;
  }

  /** Unspent portions of active reviews' ceilings remain reserved until terminal. */
  reservedFor(requesterSessionId: string): number {
    const row = this.stmt(`SELECT COALESCE(SUM(MAX(0, s.cost_budget_usd - COALESCE(s.cost_usd, 0))), 0) AS reserved
      FROM review_sessions r JOIN sessions s ON s.id=r.review_session_id
      WHERE r.requester_session_id=? AND r.state IN ${ACTIVE}`).get(requesterSessionId) as { reserved: number };
    return row.reserved;
  }

  /** The requester's reviews summarized for its own view, or null when it has none. */
  summaryFor(requesterSessionId: string): ReviewRunsSummary | null {
    const row = this.stmt(`SELECT ${SUMMARY} FROM review_sessions r WHERE requester_session_id=?`)
      .get(requesterSessionId) as SummaryRow;
    return row.count > 0 ? summary(row) : null;
  }

  isReviewSession(sessionId: string): boolean {
    return !!this.stmt("SELECT 1 FROM review_sessions WHERE review_session_id=?").get(sessionId);
  }

  /** Cleanup belongs to the recorded requester once the review result is final. */
  isTerminalForRequester(sessionId: string, requesterSessionId: string): boolean {
    const row = this.stmt("SELECT state FROM review_sessions WHERE review_session_id=? AND requester_session_id=?")
      .get(sessionId, requesterSessionId) as Pick<Row, "state"> | undefined;
    return row !== undefined && TERMINAL.has(row.state);
  }

  link(sessionId: string): ReviewSessionLink | null {
    const row = this.row(sessionId);
    return row ? {
      requesterSessionId: row.requester_session_id,
      pullRequest: { repository: row.repository, number: row.pr_number },
      headSha: row.head_sha,
      reviewer: row.reviewer,
    } : null;
  }

  view(reviewSessionId: string): ReviewSessionView | null {
    const row = this.row(reviewSessionId);
    if (!row) return null;
    const verdict = json<ReviewAttemptVerdictView>(row.verdict_json);
    const snapshotFailure = sanitizedReviewSnapshotFailure(json(row.snapshot_failure_json));
    // A review of a head the pull request has since moved past.
    const stale = !!this.stmt(`SELECT 1 FROM review_sessions WHERE requester_session_id=? AND repository=? AND pr_number=?
      AND rowid>(SELECT rowid FROM review_sessions WHERE review_session_id=?) AND head_sha<>? LIMIT 1`)
      .get(row.requester_session_id, row.repository, row.pr_number, row.review_session_id, row.head_sha);
    return {
      reviewSessionId: row.review_session_id,
      ...(row.recovery_occurrence ? { recoveryOccurrenceId: row.recovery_occurrence } : {}),
      ...(row.admission_json ? { admission: json<ReviewSessionAdmission>(row.admission_json)! } : {}),
      requesterSessionId: row.requester_session_id,
      pullRequest: { repository: row.repository, number: row.pr_number },
      headSha: row.head_sha,
      reviewer: row.reviewer,
      state: row.state,
      terminal: TERMINAL.has(row.state),
      round: json<ReviewAttemptRound>(row.round_json),
      validated: verdict !== null,
      verdict,
      findings: verdict?.valid ? json<ReviewReportFinding[]>(row.findings_json) ?? [] : [],
      stale,
      continuation: row.continuation_state === null ? null
        : row.continuation_state === "held" || row.continuation_state === "delivering" ? "pending"
        : row.continuation_state as ReviewContinuationState,
      output: row.output,
      outputTruncated: row.output_truncated === 1,
      reason: row.reason,
      ...(snapshotFailure ? { snapshotFailure } : {}),
      cancelRequested: row.cancel_requested === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Immutable attempt citation, verified from server-owned records. Only a newer valid vote
   * supersedes it: a failed or cancelled retry cannot erase an upvote. Row order survives
   * reconnects/restarts and does not trust runner clocks or caller-supplied verdicts. */
  mergeEvidence(requesterSessionId: string,
    snapshot: Extract<WorkflowDecisionResourceSnapshot, { category: "pr_merge" }>): MergeReviewEvidence | undefined {
    const reviewSessionId = snapshot.reviewSessionId;
    if (reviewSessionId === undefined) return undefined;
    const refused = (reason: string): MergeReviewEvidence => ({ status: "refused", reviewSessionId,
      reason: `${reason} Request a review session for the exact PR head and cite its valid upvote.` });
    const row = this.row(reviewSessionId);
    if (!row) return refused("The cited review session does not exist.");
    if (row.requester_session_id !== requesterSessionId) return refused("The cited review belongs to another requester, outside this requester's review run.");
    if (row.repository.toLowerCase() !== snapshot.repository.toLowerCase() || row.pr_number !== snapshot.pullRequest) {
      return refused("The cited review belongs to another pull request.");
    }
    if (row.head_sha !== snapshot.headSha) return refused(`The cited review is for head ${row.head_sha}, not decision head ${snapshot.headSha}.`);
    const view = this.view(reviewSessionId)!;
    if (view.state !== "completed" || !view.round || !view.verdict?.valid || view.verdict.effectiveVote !== "UPVOTE") {
      return refused(`The cited review is ${view.state} and has no valid UPVOTE.`);
    }
    const newer = this.stmt(`SELECT * FROM review_sessions WHERE requester_session_id=? AND repository=? COLLATE NOCASE
      AND pr_number=? AND rowid>(SELECT rowid FROM review_sessions WHERE review_session_id=?) ORDER BY rowid DESC`)
      .all(requesterSessionId, snapshot.repository, snapshot.pullRequest, reviewSessionId) as Row[];
    const superseding = newer.find((candidate) => {
      const verdict = json<ReviewAttemptVerdictView>(candidate.verdict_json);
      return candidate.state === "completed" && verdict?.valid &&
        (verdict.effectiveVote === "UPVOTE" || verdict.effectiveVote === "DOWNVOTE");
    });
    if (superseding) return refused(`The cited review was superseded by valid review ${superseding.review_session_id} at head ${superseding.head_sha}.`);
    return { status: "verified", reviewSessionId, requesterSessionId, repository: row.repository,
      pullRequest: row.pr_number, headSha: row.head_sha, vote: "UPVOTE", reviewer: row.reviewer,
      epoch: view.round.epoch, round: view.round.round, attempt: view.round.attempt, completedAt: row.updated_at };
  }

  /**
   * The current epoch of a requester's review run on one pull request, from its attempts that
   * reached the reviewer (those with a planned round). An attempt without a verdict (cancelled, or
   * lost with its runner) is neither valid nor consumed.
   */
  /**
   * The extra rounds granted to one epoch of a requester's run (#3369): every approved or consumed
   * review_round_extension decision for exactly that pull request and epoch. `approved` names the
   * ones not yet consumed, which a review request consumes, so a session restart cannot revoke a
   * grant the run already counts. With a requested head, an unused grant applies only to that exact
   * head. A newer occurrence for the canonical resource replaces even a consumed but unused grant.
   */
  extensions(requesterSessionId: string, pullRequest: { repository: string; number: number }, epoch: number, headSha?: string): {
    rounds: number; approved: string[]; postUpvoteExtension?: ReviewRunHistory["postUpvoteExtension"];
  } {
    let rows: Array<{ occurrence_id: string; status: string; resource_snapshot: string }>;
    try {
      rows = this.stmt(`SELECT d.occurrence_id, d.status, d.resource_snapshot FROM workflow_decisions d
        WHERE d.session_id=? AND d.category='review_round_extension' AND d.status IN ('approved','consumed')
          AND NOT EXISTS (SELECT 1 FROM workflow_decisions newer WHERE newer.session_id=d.session_id
            AND newer.category=d.category AND newer.resource_key=d.resource_key AND newer.rowid>d.rowid)
        ORDER BY d.rowid`)
        .all(requesterSessionId) as typeof rows;
    } catch {
      // A database without workflow decisions grants none.
      return { rounds: 0, approved: [] };
    }
    let rounds = 0;
    let postUpvoteExtension: ReviewRunHistory["postUpvoteExtension"];
    const run = this.history(requesterSessionId, pullRequest, undefined, false);
    const approved: string[] = [];
    for (const row of rows) {
      const snapshot = json<{ repository?: unknown; pullRequest?: unknown; epoch?: unknown; extraRounds?: unknown; headSha?: unknown; roundsUsed?: unknown; upvotedHeadSha?: unknown }>(row.resource_snapshot);
      if (!snapshot || typeof snapshot.repository !== "string" ||
          snapshot.repository.toLowerCase() !== pullRequest.repository.toLowerCase() ||
          snapshot.pullRequest !== pullRequest.number || snapshot.epoch !== epoch ||
          typeof snapshot.headSha !== "string" || !/^[0-9a-f]{40}$/u.test(snapshot.headSha) ||
          !Number.isSafeInteger(snapshot.roundsUsed) || (snapshot.roundsUsed as number) < 1 ||
          !Number.isSafeInteger(snapshot.extraRounds) || (snapshot.extraRounds as number) < 1 || (snapshot.extraRounds as number) > 4) continue;
      // A consumed decision may have been consumed explicitly before its review request. Until
      // its exact head has started a planned extra round, it grants no budget to any other head.
      // Afterwards its remaining rounds belong to the epoch, including subsequent fixed heads.
      // A base-merge round (#4075) uses no granted round, so it activates nothing.
      const activated = row.status === "consumed" && this.stmt(`SELECT 1 FROM review_sessions
        WHERE requester_session_id=? AND repository=? COLLATE NOCASE AND pr_number=? AND head_sha=?
          AND json_extract(round_json, '$.epoch')=? AND json_extract(round_json, '$.round')>?
          AND json_extract(round_json, '$.baseMerge') IS NULL LIMIT 1`)
        .get(requesterSessionId, pullRequest.repository, pullRequest.number, snapshot.headSha, epoch, snapshot.roundsUsed as number);
      if (!activated) {
        // An unused grant is valid only for the exact review state it described. This also fences
        // explicit consumption followed by a newer round/epoch before the approved head launches.
        if (run.epoch !== epoch || run.validRounds !== snapshot.roundsUsed || !run.lastValid ||
            (headSha !== undefined && snapshot.headSha !== headSha)) continue;
        if (snapshot.upvotedHeadSha !== undefined) {
          if (run.lastValid.vote !== "UPVOTE" || snapshot.upvotedHeadSha !== run.lastValid.headSha ||
              snapshot.headSha === snapshot.upvotedHeadSha) continue;
        } else if (run.lastValid.vote === "UPVOTE") continue;
      }
      // Keep retries of the first granted round scoped to the same post-upvote delta too.
      if (snapshot.upvotedHeadSha === run.lastValid?.headSha && run.lastValid?.vote === "UPVOTE" &&
          run.validRounds === snapshot.roundsUsed) {
        postUpvoteExtension = { headSha: snapshot.headSha, upvotedHeadSha: run.lastValid.headSha };
      }
      rounds += snapshot.extraRounds as number;
      if (row.status === "approved") approved.push(row.occurrence_id);
    }
    return { rounds, approved, ...(postUpvoteExtension ? { postUpvoteExtension } : {}) };
  }

  /** The round budget a run was configured with at its first review, or `initialBudget` before it
   * has one. A setting change never expands an ongoing run. Only typed extensions grant more rounds. */
  roundBudget(requesterSessionId: string, pullRequest: { repository: string; number: number }, initialBudget = REVIEW_ROUND_BUDGET): number {
    const saved = this.stmt(`SELECT round_budget FROM review_sessions WHERE requester_session_id=?
      AND repository=? COLLATE NOCASE AND pr_number=? ORDER BY rowid LIMIT 1`)
      .get(requesterSessionId, pullRequest.repository, pullRequest.number) as { round_budget: number } | undefined;
    return saved?.round_budget ?? initialBudget;
  }

  history(requesterSessionId: string, pullRequest: { repository: string; number: number }, headSha?: string, includeExtensions = true,
    initialBudget = REVIEW_ROUND_BUDGET): ReviewRunHistory {
    const rows = this.stmt(`SELECT head_sha, round_json, verdict_json, findings_json FROM review_sessions
      WHERE requester_session_id=? AND repository=? COLLATE NOCASE AND pr_number=? AND round_json IS NOT NULL ORDER BY rowid`)
      .all(requesterSessionId, pullRequest.repository, pullRequest.number) as Array<Pick<Row, "head_sha" | "round_json" | "verdict_json" | "findings_json">>;
    const attempts = rows.flatMap((row) => {
      const round = json<ReviewAttemptRound>(row.round_json);
      return round ? [{ headSha: row.head_sha, round, verdict: json<ReviewAttemptVerdictView>(row.verdict_json), findings: row.findings_json }] : [];
    });
    const history: ReviewRunHistory = {
      epoch: 0, lastValid: null, lastAttempt: null, validRounds: 0, consumedInLastRound: 0,
      roundBudget: this.roundBudget(requesterSessionId, pullRequest, initialBudget), attemptsPerRound: REVIEW_ATTEMPTS_PER_ROUND,
    };
    const epoch = Math.max(0, ...attempts.map((attempt) => attempt.round.epoch));
    if (!epoch) return history;
    const current = attempts.filter((attempt) => attempt.round.epoch === epoch);
    const last = current.at(-1)!;
    history.epoch = epoch;
    if (includeExtensions) {
      const extensions = this.extensions(requesterSessionId, pullRequest, epoch, headSha);
      history.roundBudget += extensions.rounds;
      if (extensions.postUpvoteExtension) history.postUpvoteExtension = extensions.postUpvoteExtension;
    }
    history.lastAttempt = { headSha: last.headSha, round: last.round.round, attempt: last.round.attempt, valid: !!last.verdict?.valid,
      ...(last.round.baseMerge ? { baseMerge: true as const } : {}) };
    const validVote = (attempt: typeof attempts[number]) => {
      const vote = attempt.verdict?.effectiveVote;
      return attempt.verdict?.valid && (vote === "UPVOTE" || vote === "DOWNVOTE") ? vote : null;
    };
    for (const attempt of current) {
      if (attempt.round.round === last.round.round && attempt.verdict?.consumed) history.consumedInLastRound += 1;
      const vote = validVote(attempt);
      if (!vote) continue;
      // A base-merge round or equivalence (#4075) becomes the reference but uses none of the budget.
      if (attempt.round.baseMerge !== true) history.validRounds += 1;
      history.lastValid = {
        headSha: attempt.headSha, baseSha: attempt.round.baseSha, round: attempt.round.round, vote,
        findings: json<ReviewReportFinding[]>(attempt.findings) ?? [],
      };
    }
    // Until the epoch has a valid round, the last valid review before it still stands.
    const earlier = history.lastValid ? undefined : attempts.filter((attempt) => attempt.round.epoch < epoch && validVote(attempt)).at(-1);
    if (earlier) {
      history.carried = {
        headSha: earlier.headSha, baseSha: earlier.round.baseSha, findings: json<ReviewReportFinding[]>(earlier.findings) ?? [],
      };
    }
    return history;
  }

  /** A requester's reviews, newest first. */
  page(requesterSessionId: string, afterReviewSessionId: string | undefined, limit: number): ReviewSessionsPage | null {
    let afterRowId: number | undefined;
    if (afterReviewSessionId !== undefined) {
      const after = this.stmt("SELECT rowid AS r FROM review_sessions WHERE review_session_id=? AND requester_session_id=?")
        .get(afterReviewSessionId, requesterSessionId) as { r: number } | undefined;
      if (!after) return null;
      afterRowId = after.r;
    }
    const rows = this.stmt(`SELECT review_session_id FROM review_sessions WHERE requester_session_id=?
      ${afterRowId === undefined ? "" : "AND rowid<?"} ORDER BY rowid DESC LIMIT ?`)
      .all(...(afterRowId === undefined ? [requesterSessionId, limit + 1] : [requesterSessionId, afterRowId, limit + 1])) as Array<{ review_session_id: string }>;
    const reviews = rows.slice(0, limit).map((row) => this.view(row.review_session_id)!);
    return { reviews, nextAfterReviewSessionId: rows.length > limit ? reviews.at(-1)!.reviewSessionId : null };
  }

  /** Mark the review running once its session launches; nothing else moves it out of `requested`. */
  markRunning(reviewSessionId: string, now: number): boolean {
    return this.stmt("UPDATE review_sessions SET state='running', updated_at=? WHERE review_session_id=? AND state='requested'")
      .run(now, reviewSessionId).changes > 0;
  }

  requestCancel(reviewSessionId: string, now: number): void {
    this.stmt(`UPDATE review_sessions SET cancel_requested=1, updated_at=? WHERE review_session_id=? AND state IN ${ACTIVE}`)
      .run(now, reviewSessionId);
  }

  /** Accept the owning runner's report. A terminal state is final; text is bounded and reasons are
   * fixed. Returns whether anything changed. */
  accept(runnerId: string, update: ReviewSessionUpdate, now: number): boolean {
    const row = this.row(update.sessionId);
    if (!row || row.runner_id !== runnerId || TERMINAL.has(row.state) || !UPDATE_STATES.has(update.state)) return false;
    // First exact admission wins. Terminal delivery repeats it to survive a lost running frame.
    const admission = row.reviewer === "codex" && row.admission_json === null ? parsedAdmission(update.admission) : null;
    const observed = admission !== null && this.stmt(
      "UPDATE review_sessions SET admission_json=?, updated_at=? WHERE review_session_id=? AND admission_json IS NULL",
    ).run(JSON.stringify(admission), now, row.review_session_id).changes > 0;
    // The round is planned once; a later report cannot move the attempt to another round.
    const reported = update.round === undefined ? null : parsedRound(update.round);
    const round = json<ReviewAttemptRound>(row.round_json) ?? this.checkedRound(row, reported);
    // An equivalence (#4075) is terminal and recorded only from the control plane's own check.
    if (reported?.mode === "equivalent" && row.round_json === null) {
      return update.state === "running" ? observed : this.acceptEquivalence(row, round, update.state, now);
    }
    if (update.state === "running") {
      const planned = row.round_json === null && round !== null && this.stmt(
        "UPDATE review_sessions SET round_json=?, updated_at=? WHERE review_session_id=? AND round_json IS NULL",
      ).run(JSON.stringify(round), now, row.review_session_id).changes > 0;
      return this.markRunning(row.review_session_id, now) || planned || observed;
    }
    const output = update.state === "completed" && typeof update.output === "string"
      ? boundedText(update.output, REVIEW_SESSION_OUTPUT_LIMIT_BYTES) : null;
    // A completed review always has its output; anything else is not a completion.
    const state = update.state === "completed" && !output?.text ? "failed" : update.state;
    const reason = state === "completed" ? null
      : sanitizedReviewSessionReason(update.state === "completed" ? "the review ended without a result" : update.reason);
    const truncated = state === "completed" && (output!.truncated || update.outputTruncated === true);
    const parsed = update.verdict === undefined ? null : parsedVerdict(update.verdict);
    // A verdict that does not parse still means the reviewer ran: its attempt is invalid.
    const judged = update.verdict !== undefined && !parsed
      ? invalidVerdict("evidence_contract", ["the runner's verdict was malformed"]) : parsed;
    const { verdict, findings } = settledVerdict(row, state, round,
      judged, state === "completed" ? { text: output!.text, truncated } : null);
    const snapshotFailure = state === "failed" && reason === REVIEW_SNAPSHOT_REFUSAL && !round && !verdict
      ? sanitizedReviewSnapshotFailure(update.snapshotFailure) : null;
    // The requester is owed one continuation, recorded with the outcome so a crash cannot lose it.
    // A cancellation is the requester's own, so it is owed nothing.
    this.stmt(`UPDATE review_sessions SET state=?, output=?, output_truncated=?, reason=?, round_json=?, verdict_json=?,
      findings_json=?, snapshot_failure_json=?, continuation_state=?, continuation_updated_at=?, updated_at=?,
      interruption_revision=CASE WHEN ?='cancelled' THEN COALESCE(
        (SELECT result_revision FROM session_attention WHERE session_id=requester_session_id), '') END
      WHERE review_session_id=?`).run(
      state, state === "completed" ? output!.text : null, truncated ? 1 : 0, reason,
      round ? JSON.stringify(round) : null, verdict ? JSON.stringify(verdict) : null, findings.length ? JSON.stringify(findings) : null,
      snapshotFailure ? JSON.stringify(snapshotFailure) : null,
      state === "cancelled" ? null : "held", now, now, state, row.review_session_id,
    );
    return true;
  }

  /**
   * A reported round, checked against the run before it is recorded (#4075). The runner proves a
   * base merge from its mirror; the control plane accepts the claim only for the run's current epoch
   * and directly on its last valid head (an equivalence: on an upvote). A delta round that fails the
   * check counts against the budget; an equivalence that fails it is not recorded at all.
   */
  private checkedRound(row: Row, round: ReviewAttemptRound | null): ReviewAttemptRound | null {
    if (row.recovery_plan) {
      const plan = json<ReviewRunHistory["recovery"]>(row.recovery_plan);
      if (!plan || !round || round.mode === "equivalent" || plan.headSha !== row.head_sha ||
          plan.round !== round.round || plan.epoch !== round.epoch || plan.attempt !== round.attempt) return null;
    }
    if (!round?.baseMerge) return round;
    const run = this.history(row.requester_session_id, { repository: row.repository, number: row.pr_number }, undefined, false);
    const reference = round.mode === "equivalent" ? round.equivalentTo : round.since;
    if (run.lastValid && round.epoch === run.epoch && reference === run.lastValid.headSha && row.head_sha !== reference &&
        (round.mode !== "equivalent" || run.lastValid.vote === "UPVOTE")) return round;
    if (round.mode === "equivalent") return null;
    const { baseMerge: _baseMerge, ...counted } = round;
    return counted;
  }

  /**
   * Record a reviewed-head equivalence (#4075): no reviewer ran, and the head carries the upvote of
   * the head it is equivalent to, with that upvote's findings. The control plane writes the verdict
   * and the output itself; a runner's own are ignored. Anything unproven fails without a round.
   */
  private acceptEquivalence(row: Row, round: ReviewAttemptRound | null, state: ReviewSessionUpdate["state"], now: number): boolean {
    const run = this.history(row.requester_session_id, { repository: row.repository, number: row.pr_number }, undefined, false);
    const proven = state === "completed" && round?.mode === "equivalent" && run.lastValid?.vote === "UPVOTE" ? run.lastValid : null;
    const verdict: ReviewAttemptVerdictView | null = proven
      ? { valid: true, consumed: false, effectiveVote: "UPVOTE", failureClass: null, validationErrors: [] } : null;
    this.stmt(`UPDATE review_sessions SET state=?, output=?, output_truncated=0, reason=?, round_json=?, verdict_json=?,
      findings_json=?, continuation_state='held', continuation_updated_at=?, updated_at=? WHERE review_session_id=?`).run(
      proven ? "completed" : "failed", proven ? REVIEW_EQUIVALENCE_OUTPUT : null,
      proven ? null : sanitizedReviewSessionReason("the recorded equivalence no longer matches the review run"),
      proven ? JSON.stringify(round) : null, verdict ? JSON.stringify(verdict) : null,
      proven?.findings.length ? JSON.stringify(proven.findings) : null, now, now, row.review_session_id,
    );
    return true;
  }

  /** Settle an unfinished review the runner can no longer report. Its requester is owed a
   * continuation unless the requester ended it (`owed` false). */
  abandon(reviewSessionId: string, reason: string, now: number, owed = true): boolean {
    return this.stmt(`UPDATE review_sessions SET state='failed', reason=?, continuation_state=?, continuation_updated_at=?,
      interruption_revision=CASE WHEN ?=0 THEN COALESCE(
        (SELECT result_revision FROM session_attention WHERE session_id=requester_session_id), '') END,
      updated_at=? WHERE review_session_id=? AND state IN ${ACTIVE}`)
      .run(sanitizedReviewSessionReason(reason), owed ? "held" : null, now, Number(owed), now, reviewSessionId).changes > 0;
  }

  /** The finished reviews still owed to this requester as a continuation, oldest first. */
  heldContinuations(requesterSessionId: string): ReviewSessionView[] {
    return (this.stmt(`SELECT review_session_id FROM review_sessions WHERE requester_session_id=? AND continuation_state='held'
      ORDER BY rowid`).all(requesterSessionId) as Array<{ review_session_id: string }>)
      .map((row) => this.view(row.review_session_id)!);
  }

  /** Unfinished reviews on a runner, oldest first. */
  unfinished(runnerId: string): string[] {
    return (this.stmt(`SELECT review_session_id FROM review_sessions WHERE runner_id=? AND state IN ${ACTIVE} ORDER BY rowid`)
      .all(runnerId) as Array<{ review_session_id: string }>).map((row) => row.review_session_id);
  }
}
