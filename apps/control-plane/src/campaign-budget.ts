import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { CAMPAIGN_CEILING_INCREASES_LIMIT, CAMPAIGN_ROOT_REALLOCATIONS_LIMIT, CAMPAIGN_SLOT_RELEASES_LIMIT, RUNNER_CAPABILITY_MIN_PROTOCOL, SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET, SESSION_EVENT_WIRE_PROJECTION_VARIANTS, validCampaignBudgetAuthority,
  type CampaignBudgetAllocation, type CampaignBudgetAuthority, type CampaignBudgetView, type CampaignCeilingIncrease, type CampaignControl,
  type CampaignFollowUpSubject, type CampaignIssueRef, type CampaignRootReallocation, type IncreaseCampaignBudgetRequest, type SessionCampaignAllocation } from "@wollipog/protocol";

type Member = { session_id: string; root_id: string; cost: number; tools: number; cost_limit: number | null; tool_limit: number | null;
  user_cost_limit: number | null; user_tool_limit: number | null; active: number };

/** What suggested follow-ups cost the sessions in `sessions` since the last real usage of any of them (#5539).
 * The order of spending decides, not of hearing about it. An unread price that may include some counts as theirs
 * while its session rests, until another session's later usage. With `ofDay`, only what was spent since a bound time. */
export const heldSuggestionCostSql = (sessions: string, ofDay = false) => {
  const real = (except = "") => `COALESCE((SELECT MAX(u.placed_at) FROM usage_session_real u WHERE u.session_id IN (SELECT session_id FROM scope)${except}), 0)`;
  return `WITH scope(session_id) AS (${sessions})${ofDay ? ", day(start) AS (SELECT ?)" : ""} SELECT
    COALESCE((SELECT SUM(g.cost_picousd) / 1e12 FROM usage_session_suggestions g WHERE ${ofDay ? "+" : ""}g.session_id IN (SELECT session_id FROM scope)
      AND g.cost_pending=0 AND g.placed_at>=${real()}
      AND g.placed_at>COALESCE((SELECT o.placed_at FROM usage_session_real o WHERE o.session_id=g.session_id), 0)${ofDay ? " AND g.spent_at>=(SELECT start FROM day)" : ""}), 0)
    + COALESCE((SELECT SUM(b.cost_microusd) / 1e6 FROM usage_session_unread_bookings b WHERE b.session_id IN (SELECT session_id FROM scope)
      AND b.held_at>0 AND b.held_at>=${real(" AND u.session_id<>b.session_id")}${ofDay ? " AND b.bucket_ts>=(SELECT start FROM day)" : ""}), 0) AS held`;
};
const ALLOWANCE_REACHED = "Campaign allowance reached; unfinished work remains incomplete.";

/** A member session's open live estimate for a running Claude turn, on the terms cost guardrails
 * use (#3112): none while a checkpoint is accounting the window its recorded cost already holds. */
const LIVE_COST = "CASE WHEN s.live_settling=0 AND s.live_cost_usd>0 THEN s.live_cost_usd ELSE 0 END";

/** Whether member `m` (sessions joined as `s`) holds one of its campaign's concurrent slots. A slot
 * is not a reservation (#2940): `active` keeps a member's unspent allocation outstanding until its
 * final usage settles, which can wait on history, but its slot ends once its provider has retired.
 * A terminal status is not that proof: a runner reports `stopped` as soon as a Stop begins closing
 * the provider, which can still run until the close completes or stay unconfirmed if it fails. The
 * runner withholds its final checkpoint until retirement, so a checkpoint for the member's current
 * generation proves it, as does a reconnect that no longer holds the session alive, recorded for
 * that generation by `noteProviderAbsent` (a stop the runner already confirmed keeps that earlier
 * confirmation). Until then, and while a stop is pending or provisional, the session keeps its
 * slot. A member without a session row, a native review job or a deleted session whose runner may
 * not have removed it yet, holds one until its usage settles. Reviewer sessions never hold one.
 * A generation that a runner too old to prove retirement served (`unprovable_generation`, #3788)
 * keeps its slot whatever checkpoint or absence arrives: none of them is proof for it.
 * Every comparison is NULL-safe, and an indeterminate result still holds the slot. */
const OCCUPYING = `(m.active=1 AND NOT EXISTS (SELECT 1 FROM review_sessions WHERE review_session_id=m.session_id)
  AND NOT EXISTS (SELECT 1 FROM delegated_image_reviews WHERE reviewer_session_id=m.session_id) AND CASE
    WHEN s.id IS NULL THEN 1
    ELSE COALESCE(NOT (s.status IN ('completed','failed','stopped')
      AND NOT EXISTS (SELECT 1 FROM session_stop_intents WHERE session_id=m.session_id)
      AND m.unprovable_generation IS NOT m.generation
      AND (s.status IS NOT 'stopped' OR s.stop_confirmation IS NOT NULL)
      AND (s.stop_confirmation IS 'runner_absent' OR m.absent_generation IS m.generation
        OR EXISTS (SELECT 1 FROM campaign_budget_checkpoints c
          WHERE c.session_id=m.session_id AND json_extract(c.checkpoint,'$.generation') IS m.generation))), 1) END)`;

/** Why member `m`'s held slot no automatic proof can ever free (#4331), or NULL. */
const HELD_REASON = `(CASE WHEN m.unprovable_generation IS m.generation THEN 'older_runner'
  WHEN m.held_generation IS m.generation THEN m.held_reason END)`;
/** A worker whose slot only its campaign's owner can release (#4331): it holds one, its session
 * ended with any stop confirmed and none pending, and the slot is held for a reason above. A running
 * worker, a pending stop, or a proof a runner may still send keeps it out. */
const RELEASABLE = `(m.session_id IS NOT m.root_id AND s.id IS NOT NULL AND ${OCCUPYING}
  AND s.status IN ('completed','failed','stopped')
  AND NOT EXISTS (SELECT 1 FROM session_stop_intents WHERE session_id=m.session_id)
  AND (s.status IS NOT 'stopped' OR s.stop_confirmation IS NOT NULL) AND ${HELD_REASON} IS NOT NULL)`;

type SlotReleaseRow = { session_id: string; generation: string; root_id: string; released_by: string; released_at: number;
  reason: string; held_reason: import("@wollipog/protocol").CampaignHeldSlotReason; cost: number; tools: number;
  source: "checkpoint" | "recorded_usage"; title: string | null; display_name: string | null };

function slotReleaseView(row: SlotReleaseRow): import("@wollipog/protocol").CampaignSlotRelease {
  return { sessionId: row.session_id, title: row.title || null, generation: row.generation, releasedByUserId: row.released_by,
    releasedByName: row.display_name ?? null, releasedAt: row.released_at, reason: row.reason, heldReason: row.held_reason,
    settlement: { costUsd: row.cost, toolCalls: row.tools, source: row.source } };
}

type RootReallocationRow = { generation: string; revision: number; changed_by: string; changed_at: number; from_cost: number | null; from_tools: number | null;
  to_cost: number | null; to_tools: number | null; display_name: string | null };
type CeilingIncreaseRow = RootReallocationRow & { policy_revision: number; ceiling_revision: number; root_cost: number | null; root_tools: number | null };

/** A dollar amount for a person: cents, or every micro-USD digit where cents would misstate it. */
function usd(amount: number): string {
  const cents = amount.toFixed(2);
  return `$${Math.abs(Number(cents) - amount) < 1e-6 ? cents : String(roundUsdMicros(amount))}`;
}

const calls = (count: number) => `${count} tool call${count === 1 ? "" : "s"}`;

export type CampaignRootAllocationResult =
  | { ok: true; changed: boolean }
  | { ok: false; status: 409; error: string };

/** Why an owner's budget increase does not apply. Thrown, so everything written before it rolls back. */
export class CampaignIncreaseRefusal extends Error {
  constructor(message: string, readonly status: 403 | 409 = 409) { super(message); }
}

export type CampaignSlotReleaseResult =
  | { ok: true; release: import("@wollipog/protocol").CampaignSlotRelease; replayed: boolean }
  | { ok: false; status: 404 | 409; error: string };

/** Whether a runner's final checkpoint, in its local history coordinates, names the history the
 * control plane hydrated, which it stores in the wire coordinates that runner projected for it.
 * Comparing the two directly never matched, so no checkpoint settled (#2940). A runner no newer
 * than this control plane omits no events for it, so its sequence numbers are unchanged and its
 * epoch is the format offset plus the local epoch times the projection radix. Any other format
 * stays pending rather than being guessed. An epoch below the offset predates projection. */
function checkpointEpochMatches(localEpoch: number, hydratedEpoch: number | null): boolean {
  if (hydratedEpoch === null) return false;
  if (hydratedEpoch < SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET) return hydratedEpoch === localEpoch;
  return hydratedEpoch === SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET + localEpoch * SESSION_EVENT_WIRE_PROJECTION_VARIANTS;
}

/** A sum of float USD amounts at the ledger's micro-USD precision. */
function roundUsdMicros(usd: number): number {
  return Math.round(usd * 1_000_000) / 1_000_000;
}

/** A member's own cumulative usage, a running turn's open estimate included (#3196). */
function ownUsage(row: Member & { live_cost: number }): NonNullable<CampaignBudgetView["rootUsage"]> {
  return { costUsd: row.live_cost > 0 ? roundUsdMicros(row.cost + row.live_cost) : row.cost, toolCalls: row.tools,
    ...(row.live_cost > 0 ? { includesEstimate: true } : {}) };
}

/** The most a member's allocation could be, on the terms `admit` enforces: what it used, what it
 * still reserves and what no one reserves, within its own session limit. */
function allocationMaximum(row: Member & { live_cost: number }, remaining: CampaignBudgetView["remaining"]):
  NonNullable<CampaignBudgetView["rootAllocationMaximum"]> {
  const used = ownUsage(row);
  const most = (free: number | null, spent: number, limit: number | null, ceiling: number | null) => free === null ? null
    : Math.min(ceiling ?? Infinity, spent + free + (row.active ? Math.max(0, (limit ?? 0) - spent) : 0));
  return { costUsd: most(remaining.costUsd, used.costUsd, row.cost_limit, row.user_cost_limit),
    toolCalls: most(remaining.toolCalls, used.toolCalls, row.tool_limit, row.user_tool_limit) };
}

/** The resource key of the Human decision admitting one follow-up past the approval limit (#2940). */
export function campaignFollowUpAdmissionKey(rootId: string, subject: CampaignFollowUpSubject): string {
  return `campaign_follow_up_admission:${rootId}:${subject.kind === "recommendation" ? `recommendation:${subject.recommendationId}` : `work_item:${subject.key}`}`;
}

/** The title a follow-up admission shows the Human and binds (#2940): the recorded title on one
 * bounded line, or the subject's id when it has none. */
export function campaignFollowUpAdmissionTitle(title: string | null | undefined, subject: CampaignFollowUpSubject): string {
  return (title ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 200) ||
    (subject.kind === "recommendation" ? subject.recommendationId : subject.key).slice(0, 200);
}

/** What a follow-up admission binds (#2940): the work item's title and issue and, for a
 * recommendation, the title the campaign recorded for it. */
export interface CampaignFollowUpIdentityContent {
  title: string | null;
  issue: CampaignIssueRef | null;
  recommendationTitle: string | null;
}

/** The digest of a follow-up's complete identity (#2940): its recommendation or work item key, the
 * recommendation's full recorded title, the item's full title and the issue it tracks. An admission
 * binds this; its display titles are bounded apart. */
export function campaignFollowUpIdentity(subject: CampaignFollowUpSubject, content: CampaignFollowUpIdentityContent): string {
  return createHash("sha256").update(JSON.stringify([subject.kind, subject.kind === "recommendation" ? subject.recommendationId : subject.key,
    content.recommendationTitle, content.title, content.issue ? [content.issue.repository.toLowerCase(), content.issue.number] : null]))
    .digest("hex");
}

/** A follow-up past the campaign's approval threshold without the Human's approval (#2940). */
export class FollowUpApprovalRequired extends Error {
  constructor(readonly acceptedFollowUps: number, readonly limit: number) {
    super(`This campaign has accepted ${acceptedFollowUps} follow-up${acceptedFollowUps === 1 ? "" : "s"}; its limit without approval is ${limit}.`);
  }
}

/** No foreign keys: deletion, transcript replacement and retired attempts must not refund spend.
 * Usage is each session's own monotonic peak, never the recursively reserved child charge. */
export class CampaignBudgetLedger {
  get database(): DatabaseSync { return this.sql; }
  constructor(private readonly sql: DatabaseSync) {}

  /** Create or upgrade the ledger's tables and triggers. Only ControlPlaneDb.open installs them; a
   * connection attached beside a running control plane never rewrites its schema (#3789). */
  static install(sql: DatabaseSync): void {
    sql.exec(`CREATE TABLE IF NOT EXISTS campaign_budgets (
      root_id TEXT PRIMARY KEY, authority TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', reason TEXT,
      accepted_follow_ups INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS campaign_budget_members (
      session_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, cost REAL NOT NULL, tools INTEGER NOT NULL,
      cost_limit REAL, tool_limit INTEGER, user_cost_limit REAL, user_tool_limit INTEGER, active INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS campaign_budget_members_root ON campaign_budget_members(root_id);
    CREATE TABLE IF NOT EXISTS campaign_budget_tool_calls (
      session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, PRIMARY KEY(session_id,tool_call_id)
    );
    CREATE TABLE IF NOT EXISTS campaign_budget_follow_ups (
      root_id TEXT NOT NULL, recommendation_id TEXT NOT NULL, PRIMARY KEY(root_id,recommendation_id)
    );
    CREATE TABLE IF NOT EXISTS campaign_budget_follow_up_admissions (
      work_item_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, occurrence_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS campaign_budget_included_follow_up_admissions (
      occurrence_id TEXT PRIMARY KEY, root_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS campaign_budget_follow_up_publication_links (
      work_item_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, admission_id TEXT NOT NULL,
      publication_id TEXT NOT NULL, identity_digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS campaign_budget_checkpoints (
      session_id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS campaign_budget_settlements (
      session_id TEXT NOT NULL, checkpoint TEXT NOT NULL, cost REAL NOT NULL, tools INTEGER NOT NULL,
      PRIMARY KEY(session_id,checkpoint)
    );
    DROP TRIGGER IF EXISTS campaign_budget_session_usage;
    CREATE TRIGGER campaign_budget_session_usage AFTER UPDATE OF cost_usd, usage_peak_cost_usd, usage_peak_tool_calls, status ON sessions
    BEGIN
      UPDATE campaign_budget_members SET cost=MAX(cost, NEW.cost_usd, NEW.usage_peak_cost_usd),
        tools=MAX(tools, NEW.usage_peak_tool_calls)
      WHERE session_id=NEW.id;
    END;
    DROP TRIGGER IF EXISTS campaign_budget_tool_usage;
    CREATE TRIGGER campaign_budget_tool_usage AFTER INSERT ON session_events WHEN NEW.kind='tool_call'
    BEGIN
      INSERT OR IGNORE INTO campaign_budget_tool_calls(session_id,tool_call_id)
        SELECT NEW.session_id,json_extract(NEW.payload,'$.toolCallId') WHERE json_extract(NEW.payload,'$.toolCallId') IS NOT NULL
          AND EXISTS(SELECT 1 FROM campaign_budget_members WHERE session_id=NEW.session_id);
      UPDATE campaign_budget_members SET tools=MAX(tools,
        (SELECT COUNT(*) FROM campaign_budget_tool_calls WHERE session_id=NEW.session_id))
      WHERE session_id=NEW.session_id;
    END;
    DROP TRIGGER IF EXISTS campaign_budget_stop_settled;
    `);
    if (!(sql.prepare("PRAGMA table_info(campaign_budget_members)").all() as Array<{name:string}>).some((c) => c.name === "generation")) {
      sql.exec("ALTER TABLE campaign_budget_members ADD COLUMN generation TEXT NOT NULL DEFAULT ''");
    }
    for (const row of sql.prepare("SELECT session_id FROM campaign_budget_members WHERE generation=''").all() as Array<{session_id:string}>) {
      sql.prepare("UPDATE campaign_budget_members SET generation=? WHERE session_id=?").run(randomUUID(),row.session_id);
    }
    // The generation a reconnect proved no provider runs for (#2940). It frees only that
    // generation's slot; a relaunch's new generation needs its own proof.
    if (!(sql.prepare("PRAGMA table_info(campaign_budget_members)").all() as Array<{name:string}>).some((c) => c.name === "absent_generation")) {
      sql.exec("ALTER TABLE campaign_budget_members ADD COLUMN absent_generation TEXT");
    }
    // The generation a runner too old to prove provider retirement served (#3788). Its checkpoint
    // and reconnect absence are attestations, not proof, so they free neither its slot nor its
    // reservation. Members live when this column first appears were last served by the runner
    // version recorded for their session's runner, so an older or unknown one marks them now.
    if (!(sql.prepare("PRAGMA table_info(campaign_budget_members)").all() as Array<{name:string}>).some((c) => c.name === "unprovable_generation")) {
      sql.exec("ALTER TABLE campaign_budget_members ADD COLUMN unprovable_generation TEXT");
      sql.prepare(`UPDATE campaign_budget_members SET unprovable_generation=generation WHERE active=1 AND session_id IN
        (SELECT s.id FROM sessions s LEFT JOIN runners r ON r.runner_id=s.runner_id
          WHERE r.protocol_version IS NULL OR r.protocol_version < ?)`)
        .run(RUNNER_CAPABILITY_MIN_PROTOCOL.campaignProviderRetirementProof);
    }
    // The generation whose retirement fence its runner reported can never be lifted, and why (#4331).
    for (const column of ["held_generation", "held_reason"]) {
      if (!(sql.prepare("PRAGMA table_info(campaign_budget_members)").all() as Array<{name:string}>).some((c) => c.name === column)) {
        sql.exec(`ALTER TABLE campaign_budget_members ADD COLUMN ${column} TEXT`);
      }
    }
    // A person's release of one generation's held slot (#4331): who, when, why, and what it settled at.
    sql.exec(`CREATE TABLE IF NOT EXISTS campaign_slot_releases (
      session_id TEXT NOT NULL, generation TEXT NOT NULL, root_id TEXT NOT NULL, released_by TEXT NOT NULL,
      released_at INTEGER NOT NULL, reason TEXT NOT NULL, held_reason TEXT NOT NULL, cost REAL NOT NULL,
      tools INTEGER NOT NULL, source TEXT NOT NULL, PRIMARY KEY(session_id, generation)
    );
    CREATE INDEX IF NOT EXISTS campaign_slot_releases_root ON campaign_slot_releases(root_id, released_at)`);
    // Counts every change of a member's allocation, whoever makes it, so a choice made from one is
    // never mistaken for current because a later change returned to the same amounts.
    if (!(sql.prepare("PRAGMA table_info(campaign_budget_members)").all() as Array<{name:string}>).some((c) => c.name === "allocation_revision")) {
      sql.exec("ALTER TABLE campaign_budget_members ADD COLUMN allocation_revision INTEGER NOT NULL DEFAULT 0");
    }
    sql.exec(`CREATE TRIGGER IF NOT EXISTS campaign_budget_allocation_revision AFTER UPDATE OF cost_limit, tool_limit ON campaign_budget_members
      WHEN NEW.cost_limit IS NOT OLD.cost_limit OR NEW.tool_limit IS NOT OLD.tool_limit
      BEGIN UPDATE campaign_budget_members SET allocation_revision=OLD.allocation_revision+1 WHERE session_id=NEW.session_id; END`);
    // The owner's changes to the Orchestrator's own allocation: who, when, from which revision, and
    // from what to what.
    sql.exec(`CREATE TABLE IF NOT EXISTS campaign_root_reallocations (
      id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, generation TEXT NOT NULL, revision INTEGER NOT NULL, changed_by TEXT NOT NULL,
      changed_at INTEGER NOT NULL, from_cost REAL, from_tools INTEGER, to_cost REAL, to_tools INTEGER
    );
    CREATE INDEX IF NOT EXISTS campaign_root_reallocations_root ON campaign_root_reallocations(root_id, id)`);
    // Counts every change of the campaign's cost and tool-call ceilings, whoever makes it.
    if (!(sql.prepare("PRAGMA table_info(campaign_budgets)").all() as Array<{name:string}>).some((c) => c.name === "ceiling_revision")) {
      sql.exec("ALTER TABLE campaign_budgets ADD COLUMN ceiling_revision INTEGER NOT NULL DEFAULT 0");
    }
    sql.exec(`CREATE TRIGGER IF NOT EXISTS campaign_budget_ceiling_revision AFTER UPDATE OF authority ON campaign_budgets
      WHEN json_extract(NEW.authority,'$.costUsd') IS NOT json_extract(OLD.authority,'$.costUsd')
        OR json_extract(NEW.authority,'$.toolCalls') IS NOT json_extract(OLD.authority,'$.toolCalls')
      BEGIN UPDATE campaign_budgets SET ceiling_revision=OLD.ceiling_revision+1 WHERE root_id=NEW.root_id; END`);
    // The owner's new authorizations of higher campaign ceilings: who, when, the state each was
    // confirmed from, from what to what, and the Orchestrator's allocation confirmed with it.
    sql.exec(`CREATE TABLE IF NOT EXISTS campaign_ceiling_increases (
      id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, policy_revision INTEGER NOT NULL, ceiling_revision INTEGER NOT NULL,
      generation TEXT NOT NULL, revision INTEGER NOT NULL, changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL,
      from_cost REAL, from_tools INTEGER, to_cost REAL, to_tools INTEGER, root_cost REAL, root_tools INTEGER
    );
    CREATE INDEX IF NOT EXISTS campaign_ceiling_increases_root ON campaign_ceiling_increases(root_id, id)`);
    // Cost availability outlives the usage rows that showed it: deleting an unpriced member drops
    // its usage state, but its cost stays unknown. The marker is set once and never cleared (#2940).
    // It is written from code, on every read and before any session deletion, rather than by
    // triggers on usage tables, so migrations of those tables stay independent of this ledger.
    if (!(sql.prepare("PRAGMA table_info(campaign_budgets)").all() as Array<{name:string}>).some((c) => c.name === "cost_unpriced")) {
      sql.exec("ALTER TABLE campaign_budgets ADD COLUMN cost_unpriced INTEGER NOT NULL DEFAULT 0");
    }
    // Usage recorded before this marker existed.
    new CampaignBudgetLedger(sql).noteUnpriced();
  }

  private fullControl(rootId: string): boolean {
    const row = this.sql.prepare(`SELECT CASE WHEN json_valid(orchestrator_policy) THEN json_extract(orchestrator_policy,'$.control.mode') END AS mode
      FROM sessions WHERE id=?`).get(rootId) as { mode: string | null } | undefined;
    return row?.mode === "full_control";
  }

  /** Persist that a campaign (every campaign when omitted) has unpriced usage, from its members'
   * current rows. Callers deleting sessions call it first, while those rows still exist. */
  noteUnpriced(rootId?: string): void {
    this.sql.prepare(`UPDATE campaign_budgets SET cost_unpriced=1 WHERE cost_unpriced=0 AND (? IS NULL OR root_id=?) AND root_id IN (
        SELECT m.root_id FROM campaign_budget_members m JOIN usage_session_state u ON u.session_id=m.session_id WHERE u.unpriced_records>0
        UNION SELECT m.root_id FROM campaign_budget_members m JOIN sessions s ON s.id=m.session_id
          WHERE s.live_settling=0 AND s.live_unpriced_records>0)`).run(rootId ?? null, rootId ?? null);
  }

  /** An admitted worker has no verified monetary meter, even when it reports no token records. */
  markCostUnpriced(rootId: string): void {
    this.sql.prepare("UPDATE campaign_budgets SET cost_unpriced=1 WHERE root_id=?").run(rootId);
  }

  private atomic<T>(work: () => T): T {
    this.sql.exec("SAVEPOINT campaign_budget_write");
    try { const result = work(); this.sql.exec("RELEASE campaign_budget_write"); return result; }
    catch (error) { this.sql.exec("ROLLBACK TO campaign_budget_write; RELEASE campaign_budget_write"); throw error; }
  }

  root(sessionId: string): string | null {
    return (this.sql.prepare("SELECT root_id FROM campaign_budget_members WHERE session_id=?").get(sessionId) as { root_id: string } | undefined)?.root_id ?? null;
  }

  /** The allowance that governs a member's admission: its root's, unless that root's recorded control
   * no longer grants one. A campaign the Human revoked to Custom (or authorized again without an
   * allowance) runs under ordinary session rules, so a revoked allowance never stops, refuses or
   * deadlocks it; its members' spend is still recorded, and counts against any allowance the Human
   * authorizes again (#2940). Accounting reads use `root`. */
  governingRoot(sessionId: string): string | null {
    const rootId = this.root(sessionId);
    if (!rootId) return null;
    const row = this.sql.prepare("SELECT orchestrator_policy FROM sessions WHERE id=?").get(rootId) as { orchestrator_policy: string | null } | undefined;
    let control: { mode?: string; boundary?: { budgetAuthority?: unknown } } | undefined;
    try { control = (JSON.parse(row?.orchestrator_policy ?? "null") as { control?: typeof control } | null)?.control; } catch { return rootId; }
    // Only an explicit control without an allowance releases it: a missing root, policy or control
    // record keeps the allowance governing, never silently lifting it.
    if (!control) return rootId;
    return control.mode === "full_control" && control.boundary?.budgetAuthority !== undefined ? rootId : null;
  }

  view(rootId: string): CampaignBudgetView | undefined {
    // First, so the header read below includes any accounting stop a settlement makes.
    this.settleEnded(rootId);
    const header = this.sql.prepare("SELECT * FROM campaign_budgets WHERE root_id=?").get(rootId) as
      { authority: string; state: CampaignBudgetView["state"]; reason: string | null; accepted_follow_ups: number; cost_unpriced: number; ceiling_revision: number } | undefined;
    if (!header) return undefined;
    const authority = JSON.parse(header.authority) as CampaignBudgetAuthority;
    // An open live request without a rate is unpriced usage too, not free (#3196). The durable
    // marker keeps it unpriced after a member's usage rows are deleted.
    const observed = Boolean(this.sql.prepare(`SELECT 1 FROM usage_session_state u
      JOIN campaign_budget_members m ON m.session_id=u.session_id WHERE m.root_id=? AND u.unpriced_records>0 LIMIT 1`).get(rootId)) ||
      Boolean(this.sql.prepare(`SELECT 1 FROM sessions s JOIN campaign_budget_members m ON m.session_id=s.id
        WHERE m.root_id=? AND s.live_settling=0 AND s.live_unpriced_records>0 LIMIT 1`).get(rootId));
    if (observed && header.cost_unpriced !== 1) this.noteUnpriced(rootId);
    const unpriced = observed || header.cost_unpriced === 1;
    // Only a cost ceiling needs priced usage. Without one the campaign keeps running, counts tool
    // calls and reports its cost as unavailable (#2940).
    if (header.state === "active" && unpriced && authority.costUsd !== undefined) {
      this.stop(rootId, "accounting_unavailable", "Unpriced campaign usage detected; protected admission stopped without a continue prompt.");
      header.state = "accounting_unavailable"; header.reason = "Unpriced campaign usage detected; protected admission stopped without a continue prompt.";
    }
    const rows = this.sql.prepare(`SELECT m.*, ${LIVE_COST} AS live_cost, ${OCCUPYING} AS occupying FROM campaign_budget_members m
      LEFT JOIN sessions s ON s.id=m.session_id WHERE m.root_id=?`).all(rootId) as unknown as Array<Member & { live_cost: number; occupying: number }>;
    const actual: CampaignBudgetView["actual"] = { costUsd: 0, toolCalls: 0 }, outstanding = { costUsd: 0, toolCalls: 0 };
    let live = 0;
    for (const row of rows) {
      // A running Claude turn's open estimate is spend no settled total includes yet (#3196). It is
      // never written to the member's recorded peak, so settlement replaces it rather than adding.
      const cost = row.cost + row.live_cost;
      live += row.live_cost;
      actual.costUsd += cost; actual.toolCalls += row.tools;
      if (row.active) {
        outstanding.costUsd += Math.max(0, (row.cost_limit ?? cost) - cost);
        outstanding.toolCalls += Math.max(0, (row.tool_limit ?? row.tools) - row.tools);
      }
    }
    if (live > 0) {
      // Round the conserved total, then split it, so spend plus reservations stays what the
      // reservations sum to rather than gaining a rounding unit from each half.
      const total = roundUsdMicros(actual.costUsd + outstanding.costUsd);
      actual.costUsd = roundUsdMicros(actual.costUsd);
      outstanding.costUsd = roundUsdMicros(total - actual.costUsd);
      actual.includesEstimate = true;
    }
    // Suggested follow-ups alone never end an allowance (#5539).
    const exhausted = authority.costUsd !== undefined && actual.costUsd >= authority.costUsd &&
        this.withoutHeld(actual.costUsd, "campaign", rootId) >= authority.costUsd ||
      authority.toolCalls !== undefined && actual.toolCalls >= authority.toolCalls;
    if (exhausted && header.state === "active") {
      this.stop(rootId, "exhausted", ALLOWANCE_REACHED);
      header.state = "exhausted"; header.reason = ALLOWANCE_REACHED;
    }
    const remaining = { costUsd: authority.costUsd === undefined ? null : Math.max(0, authority.costUsd - actual.costUsd - outstanding.costUsd),
      toolCalls: authority.toolCalls === undefined ? null : Math.max(0, authority.toolCalls - actual.toolCalls - outstanding.toolCalls) };
    const own = rows.find((row) => row.session_id === rootId);
    return { authority, state: header.state, ...(header.reason ? { reason: header.reason } : {}), actual, outstanding, remaining,
      occupied: rows.filter((r) => r.occupying && r.session_id !== rootId).length,
      acceptedFollowUps: header.accepted_follow_ups,
      reachedCheckpointsUsd: authority.checkpointsUsd?.filter((v) => actual.costUsd >= v) ?? [],
      enforcement: "admission_and_best_effort_cancellation", externalWorkers: "unsupported",
      sessionLimits: this.userLimits(rootId), rootAllocation: this.allocation(rootId) ?? undefined,
      ...(own ? { rootUsage: ownUsage(own), rootAllocationMaximum: allocationMaximum(own, remaining) } : {}),
      ...((changes) => changes.length ? { rootReallocations: changes } : {})(this.rootReallocations(rootId)),
      ceilingRevision: header.ceiling_revision,
      ...((increases) => increases.length ? { ceilingIncreases: increases } : {})(this.ceilingIncreases(rootId)),
      costAccounting: unpriced || header.state==="accounting_unavailable" ? "unavailable" : "priced",
      ...((held) => held.length ? { heldSlots: held } : {})(this.heldSlots(rootId)),
      ...((released) => released.length ? { slotReleases: released } : {})(this.slotReleases(rootId)) };
  }

  authorize(rootId: string, authority: CampaignBudgetAuthority): void {
    if (!validCampaignBudgetAuthority(authority)) throw new Error("invalid campaign allowance");
    this.atomic(() => {
      const old = this.view(rootId);
      // A new human grant can enlarge ceilings, but cannot silently resume stopped accounting. Only the
      // Human's own revocation is resumed, by that Human's next explicit authorization (#2940); the
      // spend recorded before and since still counts against it.
      if (old && old.state !== "active" && old.state !== "revoked") throw new Error("a stopped campaign allowance cannot be reset; start an explicitly authorized new campaign");
      this.sql.prepare(`INSERT INTO campaign_budgets(root_id,authority) VALUES (?,?)
        ON CONFLICT(root_id) DO UPDATE SET authority=excluded.authority,state='active',reason=NULL`).run(rootId, JSON.stringify(authority));
      const existingFollowUps = this.sql.prepare("SELECT id FROM campaign_work_items WHERE campaign_session_id=? AND origin='follow_up'").all(rootId) as unknown as Array<{ id: string }>;
      for (const item of existingFollowUps) {
        const inserted = this.sql.prepare("INSERT OR IGNORE INTO campaign_budget_follow_ups VALUES (?,?)").run(rootId,item.id);
        if (Number(inserted.changes)) this.sql.prepare("UPDATE campaign_budgets SET accepted_follow_ups=accepted_follow_ups+1 WHERE root_id=?").run(rootId);
      }
      const members = this.sql.prepare(`WITH RECURSIVE members(id) AS (SELECT ? UNION SELECT s.id FROM sessions s JOIN members m ON s.parent_session_id=m.id)
        SELECT s.id, s.status, MAX(s.cost_usd,s.usage_peak_cost_usd) AS cost,
          MAX(s.usage_peak_tool_calls,COALESCE((SELECT tool_calls FROM session_tool_call_counts WHERE session_id=s.id),0)
            +s.history_pruned_tool_calls) AS tools, s.history_pruned_tool_calls AS pruned_tools,
          s.cost_budget_usd AS cost_limit, s.max_tool_calls AS tool_limit FROM sessions s JOIN members m ON s.id=m.id`).all(rootId) as unknown as
          Array<{ id: string; status: string; cost: number; tools: number; pruned_tools: number; cost_limit: number | null; tool_limit: number | null }>;
      for (const m of members) {
        // Tool calls whose events retention pruned are recorded, not missing history (#2777).
        const count = (this.sql.prepare("SELECT COUNT(DISTINCT json_extract(payload,'$.toolCallId')) AS n FROM session_events WHERE session_id=? AND kind='tool_call'").get(m.id) as { n: number }).n
          + m.pruned_tools;
        if (!old && authority.toolCalls !== undefined && m.tools > count) throw new Error("Campaign tool accounting is unavailable because preauthorization history is incomplete; protected admission is refused.");
        this.sql.prepare(`INSERT OR IGNORE INTO campaign_budget_members(session_id,root_id,cost,tools,cost_limit,tool_limit,user_cost_limit,user_tool_limit,active)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(m.id,rootId,m.cost,m.tools,m.cost_limit,m.tool_limit,m.cost_limit,m.tool_limit,["completed","failed","stopped"].includes(m.status)?0:1);
        if (old?.state === "revoked") this.reconcileResumedMember(m.id, m.status, { costBudgetUsd: m.cost_limit, maxToolCalls: m.tool_limit });
        this.sql.prepare(`INSERT OR IGNORE INTO campaign_budget_tool_calls(session_id,tool_call_id)
          SELECT session_id,json_extract(payload,'$.toolCallId') FROM session_events WHERE session_id=? AND kind='tool_call' AND json_extract(payload,'$.toolCallId') IS NOT NULL`).run(m.id);
        // Calls retention pruned are recorded by id, so they count once however their history returns.
        this.sql.prepare(`INSERT OR IGNORE INTO campaign_budget_tool_calls(session_id,tool_call_id)
          SELECT session_id,tool_call_id FROM session_pruned_tool_calls WHERE session_id=?`).run(m.id);
      }
      // All live members need finite reservations before authority is usable. Preserve tighter
      // existing session ceilings; otherwise divide free capacity, including a root share.
      const rows = this.sql.prepare(`SELECT m.*, ${LIVE_COST} AS live_cost FROM campaign_budget_members m
        LEFT JOIN sessions s ON s.id=m.session_id WHERE m.root_id=? AND m.active=1`).all(rootId) as unknown as Array<Member & { live_cost: number }>;
      const used = this.view(rootId)!;
      for (const r of rows) {
        if (old && (authority.costUsd === undefined || r.cost_limit !== null) && (authority.toolCalls === undefined || r.tool_limit !== null)) continue;
        // A turn running at authorization has spent its estimate already, as `used` counts it (#3196).
        const spent = r.live_cost > 0 ? roundUsdMicros(r.cost + r.live_cost) : r.cost;
        const cost = authority.costUsd === undefined ? r.cost_limit : Math.min(r.cost_limit ?? Infinity,
          spent + Math.max(0, authority.costUsd - used.actual.costUsd) / Math.max(1, rows.length + (authority.concurrency ?? 1)));
        const tools = authority.toolCalls === undefined ? r.tool_limit : Math.min(r.tool_limit ?? Infinity,
          r.tools + Math.floor(Math.max(0, authority.toolCalls - used.actual.toolCalls) / Math.max(1, rows.length + (authority.concurrency ?? 1))));
        this.sql.prepare("UPDATE campaign_budget_members SET cost_limit=?,tool_limit=? WHERE session_id=?").run(cost,tools,r.session_id);
      }
      const view = this.view(rootId)!;
      if (view.state !== "active" || (authority.costUsd !== undefined && view.actual.costUsd + view.outstanding.costUsd > authority.costUsd + 1e-9) ||
          (authority.toolCalls !== undefined && view.actual.toolCalls + view.outstanding.toolCalls > authority.toolCalls) ||
          (authority.concurrency !== undefined && view.occupied > authority.concurrency)) throw new Error("allowance is below existing spend or reservations");
    });
  }

  /** Resuming an allowance the Human revoked (#2940). A member that runs again since counts against
   * it, with a fresh dispatch generation, and a session limit the person lowered meanwhile becomes
   * its personal ceiling and caps its allocation. No spend is refunded and no member is released. */
  private reconcileResumedMember(sessionId: string, status: string, current: { costBudgetUsd: number | null; maxToolCalls: number | null }): void {
    const row = this.sql.prepare("SELECT * FROM campaign_budget_members WHERE session_id=?").get(sessionId) as Member | undefined;
    const personal = this.personalLimits(sessionId, current);
    if (!row || !personal) return;
    const cap = (allocated: number | null, ceiling: number | null) => ceiling === null ? allocated : Math.min(allocated ?? Infinity, ceiling);
    this.sql.prepare("UPDATE campaign_budget_members SET user_cost_limit=?,user_tool_limit=?,cost_limit=?,tool_limit=? WHERE session_id=?")
      .run(personal.costBudgetUsd, personal.maxToolCalls, cap(row.cost_limit, personal.costBudgetUsd), cap(row.tool_limit, personal.maxToolCalls), sessionId);
    if (!row.active && !["completed", "failed", "stopped"].includes(status)) {
      this.sql.prepare("UPDATE campaign_budget_members SET active=1,generation=? WHERE session_id=?").run(randomUUID(), sessionId);
      this.sql.prepare("DELETE FROM campaign_budget_checkpoints WHERE session_id=?").run(sessionId);
    }
  }

  /** A member's personal ceilings, tightened by a session limit the person set below its allocation
   * while the allowance did not govern it (#2940). A raised or cleared limit never widens them. */
  personalLimits(sessionId: string, current: { costBudgetUsd: number | null; maxToolCalls: number | null }):
    { costBudgetUsd: number | null; maxToolCalls: number | null } | undefined {
    const row = this.sql.prepare("SELECT * FROM campaign_budget_members WHERE session_id=?").get(sessionId) as Member | undefined;
    if (!row) return undefined;
    const lowered = (limit: number | null, allocated: number | null, ceiling: number | null) =>
      limit !== null && limit > 0 && (allocated === null || limit < allocated) ? Math.min(ceiling ?? Infinity, limit) : ceiling;
    return { costBudgetUsd: lowered(current.costBudgetUsd, row.cost_limit, row.user_cost_limit),
      maxToolCalls: lowered(current.maxToolCalls, row.tool_limit, row.user_tool_limit) };
  }

  /** The campaign whose cost ceiling governs a member, if one does. */
  costCeilingRoot(sessionId: string): string | null {
    const rootId = this.governingRoot(sessionId);
    return rootId && this.costCeiling(rootId) ? rootId : null;
  }

  /** Whether the Human authorized a cost ceiling, the only limit that needs priced usage. */
  costCeiling(rootId: string): boolean {
    const row = this.sql.prepare("SELECT authority FROM campaign_budgets WHERE root_id=?").get(rootId) as { authority: string } | undefined;
    return row !== undefined && (JSON.parse(row.authority) as CampaignBudgetAuthority).costUsd !== undefined;
  }

  /** The Human's new follow-up approval threshold (#2940), `undefined` for none. It changes nothing
   * already accepted: a limit below the count only makes the next follow-up need approval. Callers
   * re-mint the boundary that names it in the same transaction. */
  setFollowUpLimit(rootId: string, limit: number | undefined): void {
    const row = this.sql.prepare("SELECT authority FROM campaign_budgets WHERE root_id=?").get(rootId) as { authority: string } | undefined;
    if (!row) throw new Error("campaign allowance not found");
    const { acceptedFollowUps: _previous, ...rest } = JSON.parse(row.authority) as CampaignBudgetAuthority;
    const authority: CampaignBudgetAuthority = { ...rest, ...(limit === undefined ? {} : { acceptedFollowUps: limit }) };
    if (!validCampaignBudgetAuthority(authority)) throw new Error("invalid follow-up limit");
    this.sql.prepare("UPDATE campaign_budgets SET authority=? WHERE root_id=?").run(JSON.stringify(authority), rootId);
  }

  /** Records the Human approval that admitted a follow-up work item past the limit (#2940), or that
   * approved a later change to it. Its title and issue stay bound to that approval. An identity
   * approval consumed within a raised limit adds no issue slot: that boundary already funds it.
   * Keep that fact by occurrence even when a later identity approval replaces the item's binding. */
  noteFollowUpAdmission(rootId: string, workItemId: string, occurrenceId: string, includedInLimit = false): void {
    this.sql.prepare(`INSERT INTO campaign_budget_follow_up_admissions(work_item_id,root_id,occurrence_id) VALUES (?,?,?)
      ON CONFLICT(work_item_id) DO UPDATE SET occurrence_id=excluded.occurrence_id`).run(workItemId, rootId, occurrenceId);
    if (includedInLimit) this.sql.prepare("INSERT INTO campaign_budget_included_follow_up_admissions VALUES (?,?)").run(occurrenceId, rootId);
  }

  /** The approval a follow-up work item admitted past the limit is bound to, if it was. */
  followUpAdmission(workItemId: string): { rootId: string; occurrenceId: string } | null {
    const row = this.sql.prepare("SELECT root_id, occurrence_id FROM campaign_budget_follow_up_admissions WHERE work_item_id=?")
      .get(workItemId) as { root_id: string; occurrence_id: string } | undefined;
    return row ? { rootId: row.root_id, occurrenceId: row.occurrence_id } : null;
  }

  followUpPublicationIdentity(workItemId: string, admissionId: string): string | null {
    return (this.sql.prepare("SELECT identity_digest FROM campaign_budget_follow_up_publication_links WHERE work_item_id=? AND admission_id=?")
      .get(workItemId, admissionId) as { identity_digest: string } | undefined)?.identity_digest ?? null;
  }

  noteFollowUpPublicationLink(rootId: string, workItemId: string, admissionId: string, publicationId: string, identity: string): void {
    this.sql.prepare(`INSERT INTO campaign_budget_follow_up_publication_links VALUES (?,?,?,?,?)
      ON CONFLICT(work_item_id) DO UPDATE SET admission_id=excluded.admission_id, publication_id=excluded.publication_id,
        identity_digest=excluded.identity_digest`).run(workItemId, rootId, admissionId, publicationId, identity);
  }

  stop(rootId: string, state: Exclude<CampaignBudgetView["state"], "active">, reason: string): void {
    this.sql.prepare("UPDATE campaign_budgets SET state=?,reason=? WHERE root_id=? AND state='active'").run(state,reason,rootId);
  }

  allocation(sessionId: string): CampaignBudgetAllocation | null {
    const r = this.sql.prepare("SELECT * FROM campaign_budget_members WHERE session_id=?").get(sessionId) as Member | undefined;
    return r ? { sessionId, ...(r.cost_limit === null ? {} : { costUsd: r.cost_limit }), ...(r.tool_limit === null ? {} : { toolCalls: r.tool_limit }) } : null;
  }

  userLimits(sessionId: string): { costBudgetUsd: number | null; maxToolCalls: number | null } | undefined {
    const row = this.sql.prepare("SELECT * FROM campaign_budget_members WHERE session_id=?").get(sessionId) as Member | undefined;
    return row ? { costBudgetUsd: row.user_cost_limit, maxToolCalls: row.user_tool_limit } : undefined;
  }

  private memberWithLiveCost(sessionId: string): (Member & { live_cost: number; generation: string; allocation_revision: number }) | undefined {
    return this.sql.prepare(`SELECT m.*, ${LIVE_COST} AS live_cost FROM campaign_budget_members m
      LEFT JOIN sessions s ON s.id=m.session_id WHERE m.session_id=?`).get(sessionId) as
      (Member & { live_cost: number; generation: string; allocation_revision: number }) | undefined;
  }

  /** How the governing allowance bounds one session, for that session's own view. Unlike `view` it
   * settles and stops nothing, and it carries no campaign total. */
  sessionAllocation(sessionId: string): SessionCampaignAllocation | undefined {
    const row = this.memberWithLiveCost(sessionId);
    if (!row || this.governingRoot(sessionId) !== row.root_id) return undefined;
    const header = this.sql.prepare("SELECT authority FROM campaign_budgets WHERE root_id=?").get(row.root_id) as { authority: string } | undefined;
    if (!header) return undefined;
    const authority = JSON.parse(header.authority) as CampaignBudgetAuthority;
    const used = ownUsage(row);
    const source = (ceiling: number | undefined, limit: number | null) =>
      ceiling !== undefined ? "allocated" as const : limit !== null ? "fixed" as const : "independent" as const;
    // As `admissionError` reads it: a missing allocation under a ceiling admits nothing either.
    const exhausted: SessionCampaignAllocation["exhausted"] = [];
    if (authority.costUsd !== undefined && used.costUsd >= (row.cost_limit ?? 0)) exhausted.push("cost");
    if (authority.toolCalls !== undefined && used.toolCalls >= (row.tool_limit ?? 0)) exhausted.push("tool_calls");
    return { rootSessionId: row.root_id, generation: row.generation, revision: row.allocation_revision, reserved: row.active === 1, exhausted,
      cost: source(authority.costUsd, row.cost_limit), toolCalls: source(authority.toolCalls, row.tool_limit) };
  }

  /** The owner's changes to the root's allocation, newest first. */
  private rootReallocations(rootId: string): CampaignRootReallocation[] {
    return (this.sql.prepare(`SELECT r.*, u.display_name FROM campaign_root_reallocations r
      LEFT JOIN identity_users u ON u.user_id=r.changed_by WHERE r.root_id=? ORDER BY r.id DESC LIMIT ?`)
      .all(rootId, CAMPAIGN_ROOT_REALLOCATIONS_LIMIT) as unknown as RootReallocationRow[])
      .map((row) => ({ changedByUserId: row.changed_by, changedByName: row.display_name ?? null, changedAt: row.changed_at,
        from: { costUsd: row.from_cost, toolCalls: row.from_tools }, to: { costUsd: row.to_cost, toolCalls: row.to_tools } }));
  }

  /** The campaign owner's change to the Orchestrator's own allocation, running or not: an exhausted
   * root cannot call `allocate_campaign_budget` for itself. The caller has authenticated the owner;
   * no agent path may reach it. In one transaction it checks that the allocation is still the one the
   * owner saw, moves only capacity no one reserves (`admit`), records who changed it, and lets `write`
   * store the session's matching limits. It never raises the campaign's ceilings, lowers recorded
   * usage, or launches anything. Repeating a change already applied changes nothing. */
  reallocateRoot(rootId: string, requested: { costUsd?: number; toolCalls?: number },
    basis: { generation: string; revision: number }, changedBy: string, now: number,
    write: (allocation: CampaignBudgetAllocation) => void): CampaignRootAllocationResult {
    return this.atomic((): CampaignRootAllocationResult => {
      // First: it settles an ended root's reservation, which the row's `active` below must reflect.
      const view = this.view(rootId);
      const row = this.memberWithLiveCost(rootId);
      if (!view || !row) return { ok: false, status: 409, error: "This campaign has no allowance to allocate from." };
      if (view.state !== "active") {
        return { ok: false, status: 409, error: `${view.reason ?? "The campaign allowance is unavailable."} Changing the Orchestrator's allocation can't resume it.` };
      }
      const cost = requested.costUsd ?? row.cost_limit, tools = requested.toolCalls ?? row.tool_limit;
      const unchanged = cost === row.cost_limit && tools === row.tool_limit;
      if (row.generation !== basis.generation || row.allocation_revision !== basis.revision) {
        const last = this.sql.prepare("SELECT * FROM campaign_root_reallocations WHERE root_id=? ORDER BY id DESC LIMIT 1").get(rootId) as
          RootReallocationRow | undefined;
        // The same person's same change, sent again because its answer was lost, with none made since.
        if (unchanged && last && last.changed_by === changedBy && last.generation === basis.generation && row.generation === basis.generation &&
            last.revision === basis.revision && row.allocation_revision === basis.revision + 1) {
          return { ok: true, changed: false };
        }
        return { ok: false, status: 409, error: "The Orchestrator's allocation changed or it was restarted since these amounts were shown. Review the current amounts and try again." };
      }
      const error = this.rootAllocationError(view, row, cost, tools);
      if (error) return { ok: false, status: 409, error };
      if (unchanged) return { ok: true, changed: false };
      const allocation: CampaignBudgetAllocation = { sessionId: rootId,
        ...(cost === null ? {} : { costUsd: cost }), ...(tools === null ? {} : { toolCalls: tools }) };
      this.admit(rootId, allocation, {}, row.active === 1, false);
      write(allocation);
      this.sql.prepare(`INSERT INTO campaign_root_reallocations(root_id,generation,revision,changed_by,changed_at,from_cost,from_tools,to_cost,to_tools)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(rootId, row.generation, row.allocation_revision, changedBy, now, row.cost_limit, row.tool_limit, cost, tools);
      return { ok: true, changed: true };
    });
  }

  /** The owner's increases of the campaign's ceilings, newest first. */
  private ceilingIncreases(rootId: string): CampaignCeilingIncrease[] {
    return (this.sql.prepare(`SELECT i.*, u.display_name FROM campaign_ceiling_increases i
      LEFT JOIN identity_users u ON u.user_id=i.changed_by WHERE i.root_id=? ORDER BY i.id DESC LIMIT ?`)
      .all(rootId, CAMPAIGN_CEILING_INCREASES_LIMIT) as unknown as CeilingIncreaseRow[])
      .map((row) => ({ increasedByUserId: row.changed_by, increasedByName: row.display_name ?? null, increasedAt: row.changed_at,
        from: { costUsd: row.from_cost, toolCalls: row.from_tools }, to: { costUsd: row.to_cost, toolCalls: row.to_tools } }));
  }

  /** Whether the campaign's ceilings were increased under this policy revision, after which that
   * revision alone no longer says which ceilings a caller read. */
  ceilingsIncreasedAt(rootId: string, policyRevision: number): boolean {
    return Boolean(this.sql.prepare("SELECT 1 FROM campaign_ceiling_increases WHERE root_id=? AND policy_revision=? LIMIT 1").get(rootId, policyRevision));
  }

  /** `control` with the ceilings its policy revision first authorized. An increase changes the
   * ceilings and nothing else that revision authorizes, so whatever binds itself to the campaign's
   * authority compares this: a binding made before an increase still holds after it. */
  controlAsAuthorized<T extends CampaignControl | null | undefined>(rootId: string, control: T): T {
    if (control?.mode !== "full_control" || !control.boundary.budgetAuthority) return control;
    const first = this.sql.prepare("SELECT from_cost, from_tools FROM campaign_ceiling_increases WHERE root_id=? AND policy_revision=? ORDER BY id LIMIT 1")
      .get(rootId, control.boundary.revision) as Pick<CeilingIncreaseRow, "from_cost" | "from_tools"> | undefined;
    if (!first) return control;
    return { ...control, boundary: { ...control.boundary, budgetAuthority: { ...control.boundary.budgetAuthority,
      ...(first.from_cost === null ? {} : { costUsd: first.from_cost }), ...(first.from_tools === null ? {} : { toolCalls: first.from_tools }) } } };
  }

  /** The campaign owner's new authorization of higher ceilings. The caller has authenticated the
   * owner and writes the boundary copies in the same transaction; no agent path may reach it. Usage,
   * reservations and every other limit stay as they are, and nothing is launched. A campaign that
   * used up its allowance admits work again only when the new ceilings leave it room; one that is
   * revoked or can't be accounted for stays so. Returns whether anything changed: the same person's
   * same request, sent again because its answer was lost, changes nothing. */
  raiseCeilings(rootId: string, request: IncreaseCampaignBudgetRequest, increasedBy: string, now: number): boolean {
    return this.atomic(() => {
      // First: it settles ended members' reservations, which the amounts below must reflect.
      const view = this.view(rootId);
      const root = this.memberWithLiveCost(rootId);
      if (!view || !root) throw new CampaignIncreaseRefusal("This campaign has no allowance to increase.");
      const { basis } = request;
      const rootCost = request.rootAllocation?.costUsd ?? null, rootTools = request.rootAllocation?.toolCalls ?? null;
      if (view.ceilingRevision !== basis.ceilingRevision || root.generation !== basis.generation || root.allocation_revision !== basis.revision) {
        const last = this.sql.prepare("SELECT * FROM campaign_ceiling_increases WHERE root_id=? ORDER BY id DESC LIMIT 1").get(rootId) as CeilingIncreaseRow | undefined;
        const holds = (confirmed: number | null, limit: number | null) => confirmed === null || confirmed === limit;
        if (last && last.changed_by === increasedBy && last.policy_revision === basis.policyRevision && last.ceiling_revision === basis.ceilingRevision &&
            last.generation === basis.generation && last.revision === basis.revision && view.ceilingRevision === basis.ceilingRevision + 1 &&
            root.generation === basis.generation && holds(last.root_cost, root.cost_limit) && holds(last.root_tools, root.tool_limit) &&
            last.to_cost === (request.costUsd ?? last.from_cost) && last.to_tools === (request.toolCalls ?? last.from_tools) &&
            last.root_cost === rootCost && last.root_tools === rootTools) return false;
        throw new CampaignIncreaseRefusal("The campaign's limits or its Orchestrator's allocation changed, or it was restarted, since these amounts were shown. Review the current amounts and try again.");
      }
      if (view.state !== "active" && view.state !== "exhausted") {
        throw new CampaignIncreaseRefusal(`${view.reason ?? "The campaign allowance is unavailable."} Increasing the campaign's limits can't resume it.`);
      }
      const errors: string[] = [];
      for (const limit of [
        { name: "cost", current: view.authority.costUsd, target: request.costUsd, used: view.actual.costUsd, reserved: view.outstanding.costUsd, text: usd },
        { name: "tool-call", current: view.authority.toolCalls, target: request.toolCalls, used: view.actual.toolCalls, reserved: view.outstanding.toolCalls, text: calls },
      ]) {
        if (limit.current === undefined) {
          if (limit.target !== undefined) errors.push(`This campaign has no ${limit.name} limit to increase.`);
        } else if (limit.target === undefined) {
          if (limit.used >= limit.current) errors.push(`The campaign also reached its ${limit.name} limit of ${limit.text(limit.current)}. Increase that limit too.`);
          else if (limit.used + limit.reserved > limit.current + 1e-9) {
            errors.push(`The campaign's ${limit.name} limit of ${limit.text(limit.current)} no longer covers the ${limit.text(limit.used)} its sessions used and the ${limit.text(limit.reserved)} they still reserve. Increase that limit too.`);
          }
        } else if (limit.target <= limit.current) {
          errors.push(`The new campaign ${limit.name} limit must be above the current ${limit.text(limit.current)}.`);
        } else if (limit.target <= limit.used || limit.target < limit.used + limit.reserved - 1e-9) {
          errors.push(`The new campaign ${limit.name} limit must cover the ${limit.text(limit.used)} its sessions used and the ${limit.text(limit.reserved)} they still reserve.`);
        }
      }
      if (errors.length) throw new CampaignIncreaseRefusal(errors.join(" "));
      const authority: CampaignBudgetAuthority = { ...view.authority,
        ...(request.costUsd === undefined ? {} : { costUsd: request.costUsd }), ...(request.toolCalls === undefined ? {} : { toolCalls: request.toolCalls }) };
      if (!validCampaignBudgetAuthority(authority)) throw new CampaignIncreaseRefusal("These campaign limits aren't valid.");
      this.sql.prepare("UPDATE campaign_budgets SET authority=?,state='active',reason=NULL WHERE root_id=?").run(JSON.stringify(authority), rootId);
      // Read again as active: usage recorded meanwhile without a price stops a cost ceiling for good.
      const after = this.view(rootId)!;
      if (after.state !== "active") throw new CampaignIncreaseRefusal(`${after.reason ?? "The campaign allowance is unavailable."} Increasing the campaign's limits can't resume it.`);
      this.sql.prepare(`INSERT INTO campaign_ceiling_increases(root_id,policy_revision,ceiling_revision,generation,revision,changed_by,changed_at,
        from_cost,from_tools,to_cost,to_tools,root_cost,root_tools) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(rootId, basis.policyRevision, basis.ceilingRevision, basis.generation, basis.revision, increasedBy, now,
          view.authority.costUsd ?? null, view.authority.toolCalls ?? null, authority.costUsd ?? null, authority.toolCalls ?? null, rootCost, rootTools);
      return true;
    });
  }

  /** What keeps the root from this allocation, in words its owner can act on. `admit` enforces the
   * same bounds again; this only names the amounts. */
  private rootAllocationError(view: CampaignBudgetView, row: Member & { live_cost: number }, cost: number | null, tools: number | null): string | null {
    const used = ownUsage(row), maximum = allocationMaximum(row, view.remaining);
    const errors: string[] = [];
    for (const limit of [
      { name: "cost", ceiling: view.authority.costUsd, target: cost, current: row.cost_limit, used: used.costUsd,
        session: row.user_cost_limit, maximum: maximum.costUsd, free: view.remaining.costUsd, text: usd },
      { name: "tool-call", ceiling: view.authority.toolCalls, target: tools, current: row.tool_limit, used: used.toolCalls,
        session: row.user_tool_limit, maximum: maximum.toolCalls, free: view.remaining.toolCalls, text: calls },
    ]) {
      if (limit.ceiling === undefined) {
        if (limit.target !== limit.current) errors.push(`This campaign has no ${limit.name} ceiling, so there is no ${limit.name} allocation to change.`);
      } else if (limit.target === null || limit.target <= limit.used) {
        errors.push(limit.session !== null && limit.session <= limit.used
          ? `The Orchestrator reached its own session limit of ${limit.text(limit.session)}, which a campaign allocation can't exceed.`
          : limit.maximum! <= limit.used
            ? `The Orchestrator used ${limit.text(limit.used)}, and the campaign has no unreserved ${limit.name} allowance left. ` +
              "Capacity returns when a worker's unused reservation settles."
            : `Set the ${limit.name} allocation above the ${limit.text(limit.used)} the Orchestrator already used.`);
      } else if (limit.target > limit.maximum! + 1e-9) {
        errors.push(limit.session !== null && limit.target > limit.session
          ? `The ${limit.name} allocation can't exceed the Orchestrator's own session limit of ${limit.text(limit.session)}.`
          : `The ${limit.name} allocation can be at most ${limit.text(limit.maximum!)}: the campaign has ${limit.text(limit.free!)} that no session has reserved.`);
      } else if (row.active && limit.current !== null && limit.target < limit.current) {
        errors.push(`The ${limit.name} allocation can't go below ${limit.text(limit.current)} until the Orchestrator's reservation settles.`);
      }
    }
    return errors.length ? errors.join(" ") : null;
  }

  /** Whether a session reviews for a campaign member rather than working in one of its slots. Its
   * review record is written before its session row, so this holds from the start of admission. */
  private reviewer(sessionId: string): boolean {
    return Boolean(this.sql.prepare("SELECT 1 FROM review_sessions WHERE review_session_id=?").get(sessionId) ??
      this.sql.prepare("SELECT 1 FROM delegated_image_reviews WHERE reviewer_session_id=?").get(sessionId));
  }

  /** Default workers leave one review claimant per worker slot. Reviews share that pool with
   * reviews not yet running, including when every worker slot is occupied (#4545). Explicit
   * worker allocations are unchanged. These are sizing defaults, never authority: admit checks
   * every reservation again inside the insertion transaction. */
  prepare(rootId: string, sessionId: string, requested: { costUsd?: number; toolCalls?: number },
    reviewer = this.reviewer(sessionId)): CampaignBudgetAllocation {
    const view = this.view(rootId); if (!view || view.state !== "active") throw new Error(view?.reason ?? "campaign allowance unavailable");
    const free = Math.max(0, (view.authority.concurrency ?? 1) - view.occupied);
    const activeReviews = (this.sql.prepare(`SELECT COUNT(*) AS n FROM campaign_budget_members m
      WHERE m.root_id=? AND m.active=1 AND (
        EXISTS (SELECT 1 FROM review_sessions r WHERE r.review_session_id=m.session_id) OR
        EXISTS (SELECT 1 FROM delegated_image_reviews r WHERE r.reviewer_session_id=m.session_id))`)
      .get(rootId) as { n: number }).n;
    const reviews = Math.max(1, (view.authority.concurrency ?? 1) - activeReviews);
    // Even after one review per slot, preserve capacity for additional PR/image reviews (#3618).
    const slots = Math.max(reviewer ? 2 : 1, free + reviews);
    const prior = this.allocation(sessionId);
    const cost = (view.remaining.costUsd ?? 0) / slots;
    const remainingTools = view.remaining.toolCalls ?? 0;
    // An integer call cannot be shared. Admit one when it fits rather than rounding a usable
    // allowance to zero; admit still refuses when no whole call is available.
    const tools = remainingTools >= 1 ? Math.max(1, Math.floor(remainingTools / slots)) : 0;
    const bounded = (own: number | undefined, share: number) => reviewer && own !== undefined ? Math.min(own, share) : own;
    return { sessionId,
      ...(view.authority.costUsd === undefined ? requested.costUsd === undefined ? {} : { costUsd: requested.costUsd } :
        { costUsd: bounded(requested.costUsd, cost) ?? prior?.costUsd ?? cost }),
      ...(view.authority.toolCalls === undefined ? requested.toolCalls === undefined ? {} : { toolCalls: requested.toolCalls } :
        { toolCalls: bounded(requested.toolCalls, tools) ?? prior?.toolCalls ?? tools }) };
  }

  members(rootId: string): string[] {
    return (this.sql.prepare("SELECT session_id FROM campaign_budget_members WHERE root_id=?").all(rootId) as unknown as Member[]).map((r) => r.session_id);
  }

  active(sessionId: string): boolean {
    return Boolean((this.sql.prepare("SELECT active FROM campaign_budget_members WHERE session_id=?").get(sessionId) as Member | undefined)?.active);
  }

  /** Narrow server-only #1321 cancellation adapter, not generic reallocation or usage settlement.
   * Coordinator's cancellation claim and this reservation-only deactivation MUST share a transaction.
   * No cost/tool history, checkpoint, settlement, ceiling or generation is changed or synthesized. */
  deactivateNeverDispatchedMediaReservation(sessionId: string, expected: { rootSessionId: string; runnerId: string;
    generation: string; commandSha256: string; dispatchSha256: string | null }): boolean {
    if (!this.sql.isTransaction) return false;
    // Media tables are optional until the separately owned production integration lands.
    for (const name of ["prepared_media_sessions", "media_session_purposes", "media_never_dispatched_fences"]) {
      if (!this.sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)) return false;
    }
    const row = this.sql.prepare("SELECT payload,payload_sha256,state FROM prepared_media_sessions WHERE json_extract(payload,'$.sessionId')=?")
      .get(sessionId) as { payload: string; payload_sha256: string; state: string } | undefined;
    const purpose = this.sql.prepare("SELECT record,sha256 FROM media_session_purposes WHERE session_id=?")
      .get(sessionId) as { record: string; sha256: string } | undefined;
    if (!row || row.state !== "cancelling" || !purpose) return false;
    const r = JSON.parse(row.payload), p = JSON.parse(purpose.record);
    const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    if (sha(r) !== row.payload_sha256 || sha(p) !== purpose.sha256 || r.state !== row.state ||
      r.sessionId !== sessionId || r.rootSessionId !== expected.rootSessionId || r.runnerId !== expected.runnerId ||
      r.admission?.dispatch?.generation !== expected.generation || r.commandSha256 !== expected.commandSha256 ||
      r.command?.type !== "start_session" || r.command.spec?.sessionId !== sessionId ||
      r.command.spec.campaignBudgetDispatch?.rootSessionId !== expected.rootSessionId ||
      r.command.spec.campaignBudgetDispatch?.generation !== expected.generation ||
      sha(r.command) !== expected.commandSha256 || r.dispatchSha256 !== expected.dispatchSha256 ||
      p.sessionId !== sessionId || p.rootSessionId !== expected.rootSessionId || p.childSessionId !== r.childSessionId ||
      p.admissionId !== r.admissionId || p.generation !== expected.generation || sha(p.command) !== expected.commandSha256) return false;
    if (r.cancellation?.kind === "never_enqueued") {
      if (!["prepared", "bound"].includes(r.cancellation.from)) return false;
    } else if (r.cancellation?.kind === "terminal_fenced") {
      if (!["dispatching", "uncertain"].includes(r.cancellation.from) || !expected.dispatchSha256) return false;
      const fence = this.sql.prepare("SELECT * FROM media_never_dispatched_fences WHERE session_id=? AND generation=?")
        .get(sessionId, expected.generation) as { receipt: string; sha256: string; root_id: string; runner_id: string;
          command_sha256: string; dispatch_sha256: string } | undefined;
      if (!fence || fence.root_id !== expected.rootSessionId || fence.runner_id !== expected.runnerId ||
        fence.command_sha256 !== expected.commandSha256 || fence.dispatch_sha256 !== expected.dispatchSha256 ||
        sha(JSON.parse(fence.receipt)) !== fence.sha256) return false;
    } else return false;
    const actual = this.sql.prepare("SELECT 1 FROM campaign_budget_members m JOIN sessions s ON s.id=m.session_id " +
      "WHERE m.session_id=? AND m.root_id=? AND m.generation=? AND m.active=1 AND m.cost=0 AND m.tools=0 " +
      "AND s.parent_session_id=? AND s.runner_id=? AND s.status='queued' AND s.cost_usd=0 " +
      "AND s.usage_peak_cost_usd=0 AND s.usage_peak_tool_calls=0").get(sessionId, expected.rootSessionId,
        expected.generation, expected.rootSessionId, expected.runnerId);
    if (!actual || this.sql.prepare("SELECT 1 FROM campaign_budget_checkpoints WHERE session_id=?").get(sessionId) ||
      this.sql.prepare("SELECT 1 FROM campaign_budget_settlements WHERE session_id=?").get(sessionId) ||
      this.sql.prepare("SELECT 1 FROM campaign_budget_tool_calls WHERE session_id=?").get(sessionId) ||
      this.sql.prepare("SELECT 1 FROM usage_session_state WHERE session_id=?").get(sessionId) ||
      this.sql.prepare("SELECT 1 FROM session_events WHERE session_id=? AND kind IN ('token_usage','tool_call')").get(sessionId)) return false;
    return Number(this.sql.prepare("UPDATE campaign_budget_members SET active=0 WHERE session_id=? AND root_id=? " +
      "AND generation=? AND active=1 AND cost=0 AND tools=0").run(sessionId, expected.rootSessionId, expected.generation).changes) === 1;
  }

  /** #1321 dedicated media reviewer final usage. The reviewer reports no checkpoint stream, only
   * the owning runner's exact `media_review_finished`, so the caller must have authenticated that
   * channel and matched its generation, command and dispatch. Priced usage settles once, never
   * lowers recorded spend, and releases the unused reservation. Unpriced usage stops accounting
   * and retains the reservation, so historical provenance stays withheld. */
  settleMediaReview(sessionId: string, expected: { rootSessionId: string; generation: string },
    usage: { priced: true; costUsd: number; toolCalls: number } | { priced: false; toolCalls: number }): boolean {
    if (!Number.isSafeInteger(usage.toolCalls) || usage.toolCalls < 0 ||
      usage.priced && (!Number.isFinite(usage.costUsd) || usage.costUsd < 0)) return false;
    return this.atomic(() => {
      const member = this.sql.prepare("SELECT * FROM campaign_budget_members WHERE session_id=?").get(sessionId) as
        (Member & { generation: string }) | undefined;
      if (!member || member.root_id !== expected.rootSessionId || member.generation !== expected.generation) return false;
      if (!member.active) return Boolean(this.completedAttestation(sessionId)); // Replay settles nothing new.
      if (!usage.priced) {
        this.stop(expected.rootSessionId, "accounting_unavailable", "Final media review usage is unpriced; reservation retained.");
        return false;
      }
      const cost = Math.max(member.cost, usage.costUsd), tools = Math.max(member.tools, usage.toolCalls);
      const checkpoint: import("@wollipog/protocol").CampaignBudgetUsageCheckpoint = {
        generation: expected.generation, historyEpoch: 0, throughSeq: 0, costUsd: usage.costUsd };
      this.sql.prepare("INSERT OR IGNORE INTO campaign_budget_settlements VALUES (?,?,?,?)").run(sessionId, JSON.stringify(checkpoint), cost, tools);
      this.sql.prepare("UPDATE campaign_budget_members SET cost=?,tools=?,active=0 WHERE session_id=?").run(cost, tools, sessionId);
      this.sql.prepare("DELETE FROM campaign_budget_checkpoints WHERE session_id=?").run(sessionId);
      return true;
    });
  }

  /** Only for a child whose creation failed before its launch was sent (#3183): it never ran, so
   * its reservation is returned rather than retained like a deleted child's (#1496). */
  releaseUnlaunched(sessionId: string): void {
    for (const table of ["campaign_budget_members", "campaign_budget_tool_calls", "campaign_budget_checkpoints", "campaign_budget_settlements"]) {
      this.sql.prepare(`DELETE FROM ${table} WHERE session_id=?`).run(sessionId);
    }
  }

  membersForRunner(runnerId:string):string[] {
    return (this.sql.prepare(`SELECT m.session_id FROM campaign_budget_members m JOIN sessions s ON s.id=m.session_id
      WHERE s.runner_id=? AND m.active=1`).all(runnerId) as Array<{session_id:string}>).map((r)=>r.session_id);
  }

  dispatchState(sessionId:string):{active:boolean;generation:string;checkpoint:string|null;unprovableGeneration:string|null} {
    const checkpoint=this.sql.prepare("SELECT checkpoint FROM campaign_budget_checkpoints WHERE session_id=?").get(sessionId) as {checkpoint:string}|undefined;
    const generation=this.dispatch(sessionId)!.generation;
    const marker=this.sql.prepare("SELECT unprovable_generation AS g FROM campaign_budget_members WHERE session_id=?").get(sessionId) as {g:string|null}|undefined;
    return {active:this.active(sessionId),generation,checkpoint:checkpoint?.checkpoint??null,unprovableGeneration:marker?.g??null};
  }

  /** Only for a runner send that proved no command was enqueued; preserve old final evidence. */
  restoreUnsentDispatch(sessionId: string, state: ReturnType<CampaignBudgetLedger["dispatchState"]>): void {
    this.atomic(()=>{
      // The prior generation keeps the mark it had (#3788); the unsent one never reached a runner.
      this.sql.prepare("UPDATE campaign_budget_members SET active=?,generation=?,unprovable_generation=? WHERE session_id=?")
        .run(state.active?1:0,state.generation,state.unprovableGeneration,sessionId);
      this.sql.prepare("DELETE FROM campaign_budget_checkpoints WHERE session_id=?").run(sessionId);
      if(state.checkpoint) this.sql.prepare("INSERT INTO campaign_budget_checkpoints VALUES (?,?)").run(sessionId,state.checkpoint);
    });
  }

  /** Record that the owning runner reconnected without this session alive, so no provider of its
   * current generation runs. That proves retirement for the slot even when the stop was already
   * confirmed by an earlier terminal status, or the final checkpoint never arrives. It settles no
   * usage: the reservation stays until a checkpoint does. Only the reconnect reconciliation may
   * call it. */
  noteProviderAbsent(sessionId: string): void {
    const dispatch = this.dispatch(sessionId);
    if (!dispatch) return;
    this.sql.prepare("UPDATE campaign_budget_members SET absent_generation=? WHERE session_id=? AND generation=? AND active=1")
      .run(dispatch.generation, sessionId, dispatch.generation);
  }

  /** Record that `runnerId`, the session's owner, served the member's current generation. When
   * that runner is too old to prove provider retirement (#3788), or its protocol is unknown, the
   * generation's checkpoint and reconnect absence then free neither its slot nor its reservation,
   * even when a later runner relays them. Only a new generation, which needs its own proof, ends
   * the mark. Only an authenticated runner path may call it. */
  noteServingRunner(sessionId: string, runnerId: string): void {
    this.sql.prepare(`UPDATE campaign_budget_members SET unprovable_generation=generation
      WHERE session_id=? AND active=1 AND generation<>'' AND unprovable_generation IS NOT generation
        AND EXISTS (SELECT 1 FROM sessions s LEFT JOIN runners r ON r.runner_id=s.runner_id
          WHERE s.id=campaign_budget_members.session_id AND s.runner_id=?
            AND (r.protocol_version IS NULL OR r.protocol_version < ?))`)
      .run(sessionId, runnerId, RUNNER_CAPABILITY_MIN_PROTOCOL.campaignProviderRetirementProof);
  }

  /** The generation to send to the session's runner. Sending it to a runner too old to prove
   * retirement, or one whose protocol is unknown, marks it as `noteServingRunner` would, before the
   * command leaves: that runner may run it even if none of its reports ever arrives (#3788). */
  dispatchTo(sessionId: string): import("@wollipog/protocol").CampaignBudgetDispatch | undefined {
    const dispatch = this.dispatch(sessionId);
    if (dispatch) {
      this.sql.prepare(`UPDATE campaign_budget_members SET unprovable_generation=generation
        WHERE session_id=? AND active=1 AND unprovable_generation IS NOT generation
          AND EXISTS (SELECT 1 FROM sessions s LEFT JOIN runners r ON r.runner_id=s.runner_id
            WHERE s.id=campaign_budget_members.session_id AND (r.protocol_version IS NULL OR r.protocol_version < ?))`)
        .run(sessionId, RUNNER_CAPABILITY_MIN_PROTOCOL.campaignProviderRetirementProof);
    }
    return dispatch;
  }

  /** `noteServingRunner` for every live member a registering runner too old to prove retirement owns. */
  noteRunnerRetirementUnprovable(runnerId: string): void {
    this.sql.prepare(`UPDATE campaign_budget_members SET unprovable_generation=generation
      WHERE active=1 AND generation<>'' AND unprovable_generation IS NOT generation
        AND session_id IN (SELECT id FROM sessions WHERE runner_id=?)`).run(runnerId);
  }

  /** Whether the member's current generation was served by a runner that cannot prove retirement. */
  retirementUnprovable(sessionId: string): boolean {
    return this.sql.prepare("SELECT 1 FROM campaign_budget_members WHERE session_id=? AND active=1 AND unprovable_generation IS generation")
      .get(sessionId) !== undefined;
  }

  /** Record the owning runner's report that the member's current generation has a retirement fence
   * no runner process can lift (#4331). It changes no slot or reservation: it only lets the campaign's
   * owner release the slot. A report for another generation is ignored. Only the authenticated owning
   * runner's snapshot may supply it. */
  noteRetirementHold(sessionId: string, runnerId: string, hold: import("@wollipog/protocol").CampaignRetirementHold | undefined): void {
    if (!hold || typeof hold.generation !== "string" ||
        (hold.reason !== "fence_without_evidence" && hold.reason !== "unsupported_location")) return;
    this.sql.prepare(`UPDATE campaign_budget_members SET held_generation=?, held_reason=?
      WHERE session_id=? AND active=1 AND generation=? AND (held_generation IS NOT ? OR held_reason IS NOT ?)
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=campaign_budget_members.session_id AND s.runner_id=?)`)
      .run(hold.generation, hold.reason, sessionId, hold.generation, hold.generation, hold.reason, runnerId);
  }

  /** Ended workers whose slot only the campaign's owner can release (#4331), oldest first. */
  heldSlots(rootId: string): import("@wollipog/protocol").CampaignHeldSlot[] {
    return (this.sql.prepare(`SELECT m.session_id, m.generation, s.title, s.status, ${HELD_REASON} AS reason
      FROM campaign_budget_members m JOIN sessions s ON s.id=m.session_id
      WHERE m.root_id=? AND ${RELEASABLE} ORDER BY s.created_at, m.session_id`).all(rootId) as Array<{
        session_id: string; generation: string; title: string; status: "completed" | "failed" | "stopped";
        reason: import("@wollipog/protocol").CampaignHeldSlotReason }>)
      .map((row) => ({ sessionId: row.session_id, title: row.title || null, generation: row.generation,
        reason: row.reason, status: row.status }));
  }

  /** The campaign's recorded slot releases, newest first (#4331). */
  slotReleases(rootId: string, limit = CAMPAIGN_SLOT_RELEASES_LIMIT): import("@wollipog/protocol").CampaignSlotRelease[] {
    return (this.sql.prepare(`SELECT r.*, s.title, u.display_name FROM campaign_slot_releases r
      LEFT JOIN sessions s ON s.id=r.session_id LEFT JOIN identity_users u ON u.user_id=r.released_by
      WHERE r.root_id=? ORDER BY r.released_at DESC, r.session_id LIMIT ?`).all(rootId, limit) as Array<SlotReleaseRow>)
      .map(slotReleaseView);
  }

  /** A person's release of one ended worker's held slot (#4331). The caller has authenticated the
   * campaign's owner; no agent path may reach it. It names the generation, so it can't free a relaunch.
   * In one transaction it records the release and settles the reservation exactly once: from the
   * runner's final checkpoint for that generation where one arrived, otherwise at the recorded usage,
   * never below a recorded charge. A repeat of the same release returns the record and changes nothing. */
  releaseSlot(rootId: string, request: { sessionId: string; generation: string }, releasedBy: string, reason: string,
    now: number): CampaignSlotReleaseResult {
    return this.atomic((): CampaignSlotReleaseResult => {
      const existing = this.slotRelease(request.sessionId, request.generation);
      if (existing) {
        return existing.root_id === rootId ? { ok: true, release: slotReleaseView(existing), replayed: true }
          : { ok: false, status: 404, error: "That worker is not in this campaign." };
      }
      const member = this.sql.prepare(`SELECT m.*, ${RELEASABLE} AS releasable, ${HELD_REASON} AS held FROM campaign_budget_members m
        LEFT JOIN sessions s ON s.id=m.session_id WHERE m.session_id=? AND m.root_id=?`).get(request.sessionId, rootId) as
        (Member & { generation: string; releasable: number | null; held: import("@wollipog/protocol").CampaignHeldSlotReason | null }) | undefined;
      if (!member || member.session_id === rootId) return { ok: false, status: 404, error: "That worker is not in this campaign." };
      if (member.generation !== request.generation) {
        return { ok: false, status: 409, error: "The worker was relaunched since this slot was shown. Review the campaign again." };
      }
      if (!member.active) return { ok: false, status: 409, error: "This worker's slot is already free and its usage settled." };
      if (member.releasable !== 1) {
        return { ok: false, status: 409, error: "This slot can't be released by a person: the worker is still running or stopping, " +
          "its slot is already free, or its runner may still prove that its provider is gone." };
      }
      const record = this.sql.prepare("SELECT checkpoint FROM campaign_budget_checkpoints WHERE session_id=?").get(request.sessionId) as
        { checkpoint: string } | undefined;
      const checkpoint = record ? JSON.parse(record.checkpoint) as import("@wollipog/protocol").CampaignBudgetUsageCheckpoint : null;
      const final = checkpoint?.generation === member.generation ? checkpoint : null;
      // Runner cost can lag control-plane pricing; neither coordinate may lower the charge.
      const cost = Math.max(member.cost, final?.costUsd ?? 0);
      const settledFrom = final ? record!.checkpoint : JSON.stringify({ release: member.generation });
      this.sql.prepare("INSERT OR IGNORE INTO campaign_budget_settlements VALUES (?,?,?,?)").run(request.sessionId, settledFrom, cost, member.tools);
      this.sql.prepare("UPDATE campaign_budget_members SET cost=?,active=0 WHERE session_id=? AND generation=? AND active=1")
        .run(cost, request.sessionId, member.generation);
      this.sql.prepare("DELETE FROM campaign_budget_checkpoints WHERE session_id=?").run(request.sessionId);
      this.sql.prepare(`INSERT INTO campaign_slot_releases(session_id,generation,root_id,released_by,released_at,reason,held_reason,cost,tools,source)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(request.sessionId, member.generation, rootId, releasedBy, now, reason, member.held!, cost,
        member.tools, final ? "checkpoint" : "recorded_usage");
      return { ok: true, release: slotReleaseView(this.slotRelease(request.sessionId, member.generation)!), replayed: false };
    });
  }

  private slotRelease(sessionId: string, generation: string): SlotReleaseRow | undefined {
    return this.sql.prepare(`SELECT r.*, s.title, u.display_name FROM campaign_slot_releases r
      LEFT JOIN sessions s ON s.id=r.session_id LEFT JOIN identity_users u ON u.user_id=r.released_by
      WHERE r.session_id=? AND r.generation=?`).get(sessionId, generation) as SlotReleaseRow | undefined;
  }

  /** Only the authenticated owning runner may supply a checkpoint. Do not accept agent JSON. */
  recordCheckpoint(sessionId: string, checkpoint: import("@wollipog/protocol").CampaignBudgetUsageCheckpoint): void {
    if (!this.root(sessionId) || !checkpoint || !Number.isSafeInteger(checkpoint.historyEpoch) || checkpoint.historyEpoch < 0 ||
        !Number.isSafeInteger(checkpoint.throughSeq) || checkpoint.throughSeq < 0 || !Number.isFinite(checkpoint.costUsd) || checkpoint.costUsd < 0 ||
        checkpoint.generation !== this.dispatch(sessionId)?.generation) return;
    this.sql.prepare("INSERT INTO campaign_budget_checkpoints VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET checkpoint=excluded.checkpoint")
      .run(sessionId,JSON.stringify(checkpoint));
  }

  /** Persist priced final usage before releasing unused capacity. Replay cannot refund spend. */
  settleCheckpoint(sessionId: string, history: { historyEpoch: number | null; hydratedSeq: number }): boolean {
    return this.atomic(() => {
      const record = this.sql.prepare("SELECT checkpoint FROM campaign_budget_checkpoints WHERE session_id=?").get(sessionId) as { checkpoint: string } | undefined;
      if (!record || this.sql.prepare("SELECT 1 FROM session_stop_intents WHERE session_id=?").get(sessionId)) return false;
      // Settling ends the member and with it the slot; an unprovable retirement keeps both (#3788).
      if (this.retirementUnprovable(sessionId)) return false;
      // A person released this generation's slot and settled it then; a later proof settles nothing (#4331).
      if (this.sql.prepare(`SELECT 1 FROM campaign_slot_releases r JOIN campaign_budget_members m ON m.session_id=r.session_id
        AND m.generation=r.generation WHERE r.session_id=?`).get(sessionId)) return false;
      const checkpoint = JSON.parse(record.checkpoint) as import("@wollipog/protocol").CampaignBudgetUsageCheckpoint;
      if (checkpoint.generation !== this.dispatch(sessionId)?.generation) return false;
      const session = this.sql.prepare("SELECT status FROM sessions WHERE id=?").get(sessionId) as { status: string } | undefined;
      if (!session || !["completed","failed","stopped"].includes(session.status) || !checkpointEpochMatches(checkpoint.historyEpoch, history.historyEpoch) ||
          history.hydratedSeq < checkpoint.throughSeq) return false;
      // Unpriced final usage can settle only where no cost ceiling depends on it: the charge then keeps
      // the recorded cost, and the view reports cost accounting as unavailable.
      if (this.costCeiling(this.root(sessionId)!) &&
          this.sql.prepare("SELECT 1 FROM usage_session_state WHERE session_id=? AND unpriced_records>0").get(sessionId)) {
        this.stop(this.root(sessionId)!, "accounting_unavailable", "Final campaign usage is unpriced; reservation retained."); return false;
      }
      const member = this.sql.prepare("SELECT * FROM campaign_budget_members WHERE session_id=?").get(sessionId) as Member | undefined;
      if (!member) return false;
      // Runner cost can lag control-plane pricing; neither coordinate may lower the charge.
      const cost = Math.max(member.cost,checkpoint.costUsd);
      this.sql.prepare("INSERT OR IGNORE INTO campaign_budget_settlements VALUES (?,?,?,?)").run(sessionId,record.checkpoint,cost,member.tools);
      this.sql.prepare("UPDATE campaign_budget_members SET cost=?,active=0 WHERE session_id=?").run(cost,sessionId);
      this.sql.prepare("DELETE FROM campaign_budget_checkpoints WHERE session_id=?").run(sessionId);
      return true;
    });
  }

  /** Settle every ended member of a campaign whose final checkpoint its hydrated history already
   * covers. Hydration, reconnect and startup each try once, but a member's stop intent can outlive
   * all of them, and an archived member's history is never reloaded, so its reservation stayed
   * outstanding for good (#2940). Reads retry, so a campaign that leaked repairs on its next read.
   * Settlement is one-shot: a settled member leaves the set, and its charge never lowers. */
  private settleEnded(rootId: string): void {
    const ended = this.sql.prepare(`SELECT m.session_id, s.runner_history_epoch, s.hydrated_seq FROM campaign_budget_members m
      JOIN campaign_budget_checkpoints c ON c.session_id=m.session_id JOIN sessions s ON s.id=m.session_id
      WHERE m.root_id=? AND m.active=1 AND s.status IN ('completed','failed','stopped')
        AND NOT EXISTS (SELECT 1 FROM session_stop_intents WHERE session_id=m.session_id)`).all(rootId) as
      Array<{ session_id: string; runner_history_epoch: number | null; hydrated_seq: number }>;
    for (const row of ended) {
      this.settleCheckpoint(row.session_id, { historyEpoch: row.runner_history_epoch, hydratedSeq: row.hydrated_seq });
    }
  }

  dispatch(sessionId: string): import("@wollipog/protocol").CampaignBudgetDispatch | undefined {
    const row = this.sql.prepare("SELECT root_id,generation FROM campaign_budget_members WHERE session_id=?").get(sessionId) as {root_id:string;generation:string} | undefined;
    if (!row) return undefined;
    if (!row.generation) {
      row.generation = randomUUID();
      this.sql.prepare("UPDATE campaign_budget_members SET generation=? WHERE session_id=?").run(row.generation,sessionId);
    }
    return { rootSessionId: row.root_id, generation: row.generation };
  }
  /** Each replacement invalidates old terminal receipts before any runner dispatch, and is marked
   * before it leaves for a runner too old to prove its retirement (#3788). */
  /** Each replacement invalidates old terminal receipts before any runner dispatch. */
  replaceDispatch(sessionId: string): import("@wollipog/protocol").CampaignBudgetDispatch {
    this.sql.prepare("UPDATE campaign_budget_members SET generation=? WHERE session_id=?").run(randomUUID(),sessionId);
    this.sql.prepare("DELETE FROM campaign_budget_checkpoints WHERE session_id=?").run(sessionId);
    return this.dispatchTo(sessionId)!;
  }

  completedAttestation(sessionId:string):{rootSessionId:string;sessionId:string;checkpoint:import("@wollipog/protocol").CampaignBudgetUsageCheckpoint;
    actual:{costUsd:number;toolCalls:number};settlementDigest:string}|null {
    const member=this.sql.prepare("SELECT * FROM campaign_budget_members WHERE session_id=?").get(sessionId) as Member|undefined;
    if(!member || member.active) return null;
    const row=this.sql.prepare("SELECT * FROM campaign_budget_settlements WHERE session_id=? ORDER BY rowid DESC LIMIT 1").get(sessionId) as
      {checkpoint:string;cost:number;tools:number}|undefined;
    if(!row || member.cost>row.cost || member.tools>row.tools) return null;
    const checkpoint=JSON.parse(row.checkpoint) as import("@wollipog/protocol").CampaignBudgetUsageCheckpoint;
    if(checkpoint.generation!==this.dispatch(sessionId)?.generation) return null;
    const receipt={rootSessionId:member.root_id,sessionId,checkpoint,actual:{costUsd:row.cost,toolCalls:row.tools}};
    return {...receipt,settlementDigest:createHash("sha256").update(JSON.stringify(receipt)).digest("hex")};
  }

  /** A campaign's, or one member's, cost without the suggested follow-ups that no real usage followed (#5539). */
  private withoutHeld(costUsd: number, scope: "campaign" | "session", id: string): number {
    const { held } = this.sql.prepare(heldSuggestionCostSql(scope === "campaign" ? "SELECT session_id FROM campaign_budget_members WHERE root_id=?" : "SELECT ?"))
      .get(id) as { held: number };
    return held > 0 ? roundUsdMicros(costUsd - held) : costUsd;
  }

  /** Why a session may not start work. With `running`, why its work has to stop: suggested follow-ups that no
   * real usage followed count toward the first, and never cause the second (#5539). */
  admissionError(sessionId: string, running = false): string | null {
    const rootId = this.governingRoot(sessionId); if (!rootId) return null;
    const v = this.view(rootId)!;
    const reached = v.state === "exhausted" ||
      !running && v.state === "active" && v.authority.costUsd !== undefined && v.actual.costUsd >= v.authority.costUsd;
    if (v.state !== "active" || reached) {
      const reason = v.reason ?? (reached ? ALLOWANCE_REACHED : "campaign allowance unavailable");
      return reached && sessionId === rootId && this.fullControl(rootId)
        ? `${reason} The campaign's owner can increase its limits under Campaign Allocation, in Guardrails or Campaign Status.` : reason;
    }
    const row = this.sql.prepare(`SELECT m.*, ${LIVE_COST} AS live_cost FROM campaign_budget_members m
      LEFT JOIN sessions s ON s.id=m.session_id WHERE m.session_id=?`).get(sessionId) as Member & { live_cost: number };
    // An allocation reached by a running turn's estimate stops its worker, as a settled one does (#3196).
    const cost = row.live_cost > 0 ? roundUsdMicros(row.cost + row.live_cost) : row.cost;
    if (v.authority.costUsd !== undefined && (row.cost_limit === null ||
          cost >= row.cost_limit && (!running || this.withoutHeld(cost, "session", sessionId) >= row.cost_limit)) ||
        v.authority.toolCalls !== undefined && (row.tool_limit === null || row.tools >= row.tool_limit)) {
      // The root can't reallocate for itself once this stops it, so only its owner's action is named.
      return sessionId === rootId
        ? "The Orchestrator used its own campaign allocation. The campaign's owner can raise it from unreserved allowance under Campaign Allocation, in Guardrails or Campaign Status, and then restart it."
        : "session campaign allocation reached; reallocate within the existing envelope before dispatch";
    }
    return null;
  }

  /** Must run inside the session insertion transaction. A failed insert releases the reservation.
   * A launch needs a free slot unless the member still holds its own; changing a member's
   * allocation without launching it (`launch` false) needs none. */
  admit(rootId: string, allocation: CampaignBudgetAllocation, userLimits: { costUsd?: number; toolCalls?: number }, activate = true,
    launch = activate): void {
    this.atomic(() => {
      const v = this.view(rootId); if (!v || v.state !== "active") throw new Error(v?.reason ?? "campaign allowance unavailable");
      const old = this.sql.prepare(`SELECT m.*, ${LIVE_COST} AS live_cost, ${OCCUPYING} AS occupying FROM campaign_budget_members m
        LEFT JOIN sessions s ON s.id=m.session_id WHERE m.session_id=?`).get(allocation.sessionId) as Member & { live_cost: number; occupying: number } | undefined;
      // Spend includes a running turn's open estimate, as the view counts it (#3196).
      const spentCost = old ? old.live_cost > 0 ? roundUsdMicros(old.cost + old.live_cost) : old.cost : 0;
      if (old) allocation = { ...allocation, costUsd: allocation.costUsd ?? old.cost_limit ?? undefined, toolCalls: allocation.toolCalls ?? old.tool_limit ?? undefined };
      if (old && old.root_id !== rootId) throw new Error("session belongs to another allowance");
      if (!this.reviewer(allocation.sessionId) && launch && !old?.occupying && allocation.sessionId !== rootId && v.authority.concurrency !== undefined && v.occupied >= v.authority.concurrency) throw new Error("campaign concurrency allowance reached");
      for (const [requested, spent, ceiling, userCeiling, remaining, prior] of [
        [allocation.costUsd, spentCost, v.authority.costUsd, old ? old.user_cost_limit : userLimits.costUsd, v.remaining.costUsd, old?.active ? Math.max(0,(old.cost_limit ?? 0)-spentCost) : 0],
        [allocation.toolCalls, old?.tools ?? 0, v.authority.toolCalls, old ? old.user_tool_limit : userLimits.toolCalls, v.remaining.toolCalls, old?.active ? Math.max(0,(old.tool_limit ?? 0)-old.tools) : 0],
      ]) {
        if (requested != null && (!Number.isFinite(requested) || requested < spent! || (userCeiling != null && requested > userCeiling))) throw new Error("allocation exceeds a tighter session ceiling or is below spent usage");
        if (ceiling != null && (requested == null || requested <= spent! || requested - spent! > (remaining ?? 0) + prior! + 1e-9)) throw new Error("allocation exceeds unreserved campaign allowance");
      }
      if (allocation.toolCalls !== undefined && !Number.isSafeInteger(allocation.toolCalls)) throw new Error("tool allocation must be an integer");
      this.sql.prepare(`INSERT INTO campaign_budget_members(session_id,root_id,cost,tools,cost_limit,tool_limit,user_cost_limit,user_tool_limit,active)
        VALUES (?,?,0,0,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET cost_limit=excluded.cost_limit,tool_limit=excluded.tool_limit,active=excluded.active`)
        .run(allocation.sessionId,rootId,allocation.costUsd??null,allocation.toolCalls??null,userLimits.costUsd??null,userLimits.toolCalls??null,activate?1:0);
      // Only a launch supersedes the last generation's final evidence; a changed allocation keeps it.
      if (launch) this.sql.prepare("DELETE FROM campaign_budget_checkpoints WHERE session_id=?").run(allocation.sessionId);
      // A member that joins with unpriced usage already recorded makes the campaign's cost unknown.
      this.noteUnpriced(rootId);
    });
  }

  /** Counts a follow-up work item once. The allowance's `acceptedFollowUps` is an approval
   * threshold, not a cap (#2940): past it, a follow-up is accepted only when `admit` consumes the
   * Human's approval of exactly that follow-up; otherwise it throws `FollowUpApprovalRequired`. A
   * campaign whose allowance does not govern (revoked to Custom) records the follow-up unchecked. */
  acceptFollowUp<T>(rootId: string, workItemId: string, write: () => T, admit: () => boolean = () => false): T {
    return this.atomic(() => {
      const view = this.view(rootId);
      if (!view) return write();
      const duplicate = this.sql.prepare("SELECT 1 FROM campaign_budget_follow_ups WHERE root_id=? AND recommendation_id=?").get(rootId,workItemId);
      if (!duplicate && this.governingRoot(rootId) === rootId) {
        if (view.state !== "active") throw new Error(view.reason ?? "campaign allowance unavailable");
        const limit = view.authority.acceptedFollowUps;
        if (limit !== undefined && view.acceptedFollowUps >= limit && !admit()) throw new FollowUpApprovalRequired(view.acceptedFollowUps, limit);
      }
      const result = write();
      if (!duplicate) {
        this.sql.prepare("INSERT INTO campaign_budget_follow_ups VALUES (?,?)").run(rootId,workItemId);
        this.sql.prepare("UPDATE campaign_budgets SET accepted_follow_ups=accepted_follow_ups+1 WHERE root_id=?").run(rootId);
      }
      return result;
    });
  }
}
