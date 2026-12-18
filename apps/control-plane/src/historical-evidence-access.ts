import { randomUUID } from "node:crypto";
import {
  parseHistoricalEvidenceRequest, runnerSupportsProtocol,
  type HistoricalEvidenceAccess, type HistoricalEvidenceEntry, type HistoricalEvidencePreview,
  type HistoricalEvidenceRequest,
} from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { EvidenceAuthorityDisclosures } from "./evidence-authority.js";
import { historicalDigest, historicalPlanForRequester, historicalRequester } from "./historical-evidence.js";
import { canOperate, type AgentPrincipal, type HumanPrincipal } from "./identity.js";

const REQUEST_MS = 15 * 60_000;
const SESSION_MS = 24 * 60 * 60_000;

// The Inbox lists opaque ids only. Load one bounded plan on demand, never an entire
// gallery on a polling interval. Used and expired grants disappear automatically.
const live = `FROM historical_evidence_requests r LEFT JOIN historical_evidence_grants g ON g.id=r.id
  WHERE r.owner_id=? AND r.organization_id=? AND r.expires_at>?
    AND (r.state='pending' OR (r.state IN ('once','session') AND g.id IS NOT NULL
      AND g.revoked_at IS NULL AND g.consumed_at IS NULL AND g.expires_at>?))`;
const columns = "r.id,r.requester_id AS requesterId,r.state,r.expires_at AS expiresAt";

function requesterForAccess(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures, id: string, request: HistoricalEvidenceRequest) {
  const requester = historicalRequester(db, disclosures, id, request);
  return requester && requester.access?.policy.requests !== false &&
    runnerSupportsProtocol(db.getRunner(requester.session.runnerId)?.protocolVersion, "historicalEvidenceAccess")
    ? requester : null;
}

/** Only the originating runtime reaches this path. A retry is a lookup, never a
 * replacement request. Neither the plan nor its digest leaves via the agent API. */
export function requestHistoricalAccess(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures,
  principal: AgentPrincipal, request: HistoricalEvidenceRequest, access: HistoricalEvidenceAccess) {
  const id = principal.credentialSessionId;
  if (!id || !db.canAccessSession(principal, id)) return null;
  const requester = requesterForAccess(db, disclosures, id, request);
  if (!requester) return null;
  const sql = db.raw();
  const now = Date.now();
  const requestDigest = historicalDigest(request);
  const previous = sql.prepare(`SELECT id,state,expires_at,purpose,request_digest FROM historical_evidence_requests
    WHERE requester_id=? AND request_id=?`).get(id, access.requestId);
  if (previous) {
    if (previous.request_digest !== requestDigest || previous.purpose !== access.purpose || Number(previous.expires_at) <= now) return null;
    if (previous.state === "pending") return { pending: true } as const;
    return previous.state === "once" || previous.state === "session" ? { resume: String(previous.id) } as const : null;
  }
  // Denial follows the canonical selection for this session, even after rewording the
  // purpose or changing a request id. One outstanding decision per selection.
  if (sql.prepare(`SELECT 1 FROM historical_evidence_requests r LEFT JOIN historical_evidence_grants g ON g.id=r.id
      WHERE r.requester_id=? AND r.request_digest=? AND (r.state='denied' OR
        (r.expires_at>? AND r.state IN ('pending','once','session') AND g.consumed_at IS NULL AND g.revoked_at IS NULL))`)
    .get(id, requestDigest, now)) return null;
  const { userId, organizationId } = requester.owner;
  // Bound live owner work and individual session fanout. A full queue grants nothing.
  if (sql.prepare(`SELECT 1 ${live} LIMIT 1 OFFSET 63`).get(userId, organizationId, now, now) ||
      sql.prepare(`SELECT 1 ${live} AND r.requester_id=? AND r.state='pending' LIMIT 1 OFFSET 15`)
        .get(userId, organizationId, now, now, id)) return null;
  // Give the caller the same opaque pending result for unavailable and real selections.
  // A missing plan is permanently unapprovable even if the selection later appears.
  const plan = historicalPlanForRequester(db, disclosures, requester);
  sql.prepare(`INSERT INTO historical_evidence_requests
    (id,requester_id,owner_id,organization_id,request_id,purpose,request_json,request_digest,scope_digest,expires_at,session_expires_at,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`).run(randomUUID(), id, userId, organizationId, access.requestId,
      access.purpose, JSON.stringify(request), requestDigest, plan?.scopeDigest ?? "", now + REQUEST_MS, now + SESSION_MS);
  return { pending: true } as const;
}

function owns(db: ControlPlaneDb, human: HumanPrincipal, requester: string) {
  return canOperate(human.role) && db.sessionPersonalUser(requester)?.userId === human.userId &&
    db.isSessionOwner(human, requester) && db.canAccessSession(human, requester);
}

export function historicalAccessInbox(db: ControlPlaneDb, human: HumanPrincipal) {
  const now = Date.now();
  return (db.raw().prepare(`SELECT ${columns} ${live} ORDER BY r.state='pending' DESC, r.expires_at, r.id LIMIT 64`)
    .all(human.userId, human.organizationId, now, now) as unknown as HistoricalEvidenceEntry[])
    .filter(entry => owns(db, human, entry.requesterId));
}

export function historicalAccessPreview(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures,
  human: HumanPrincipal, id: string): HistoricalEvidencePreview | null {
  const now = Date.now();
  const row = db.raw().prepare(`SELECT ${columns},r.purpose,r.session_expires_at AS sessionExpiresAt,
    r.request_json,r.request_digest,r.scope_digest ${live} AND r.id=?`).get(human.userId, human.organizationId, now, now, id) as
    (HistoricalEvidenceEntry & { purpose: string; sessionExpiresAt: number; request_json: string;
      request_digest: string; scope_digest: string }) | undefined;
  if (!row || !owns(db, human, row.requesterId)) return null;
  const { request_json, request_digest, scope_digest, ...entry } = row;
  const request = parseHistoricalEvidenceRequest(JSON.parse(request_json));
  if (!request || historicalDigest(request) !== request_digest) return null;
  const requester = requesterForAccess(db, disclosures, entry.requesterId, request);
  const plan = requester && historicalPlanForRequester(db, disclosures, requester);
  const image = request.image;
  const audience = plan?.audience?.owner;
  const scope = plan && plan.ownerId === human.userId && plan.scopeDigest === scope_digest ? {
    audience: audience?.kind === "team" ? "Team " + audience.teamId : audience?.kind === "organization" ? "Organization " + audience.organizationId : "Personal",
    campaignId: plan.membership?.campaignSessionId, driver: plan.recipient.driver,
    model: plan.recipient.model, runnerId: plan.recipient.runnerId, ambiguous: plan.ambiguous,
    records: plan.revisions.filter(r => !image || r.occurrenceId === image.occurrenceId)
      .map(({ sourceSessionId, archived, occurrenceId, evidence }) => ({ sourceSessionId, archived, occurrenceId,
        evidence: evidence.filter(e => !image || e.evidenceId === image.evidenceId) })),
  } : null;
  return { ...entry, request, scope, decisionDigest: historicalDigest([row, !!scope]) };
}

/** An authenticated human action, independent of workflow decisions, parent control,
 * policy rules and Assistant commands. Rebuild the exact preview inside the write lock. */
export function decideHistoricalAccess(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures,
  human: HumanPrincipal, id: string, input: unknown): boolean {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 2 ||
      !("choice" in input) || !("decisionDigest" in input)) return false;
  const { choice, decisionDigest } = input;
  const sql = db.raw();
  return db.historicalEvidenceTransaction(() => {
    const preview = historicalAccessPreview(db, disclosures, human, id);
    const now = Date.now();
    if (!preview || preview.decisionDigest !== decisionDigest || preview.expiresAt <= now) return false;
    const { requesterId, state } = preview;
    if (choice === "never" || choice === "revoke") {
      if (choice === "revoke" && state === "pending") return false;
      const only = choice === "never" ? null : id;
      sql.prepare(`UPDATE historical_evidence_grants SET revoked_at=? WHERE requester_id=?
        AND (? IS NULL OR id=?) AND revoked_at IS NULL AND consumed_at IS NULL`).run(now, requesterId, only, only);
      sql.prepare(`UPDATE historical_evidence_requests SET state='revoked' WHERE requester_id=?
        AND (? IS NULL OR id=?) AND state IN ('pending','once','session')`).run(requesterId, only, only);
      if (choice === "never") sql.prepare("UPDATE historical_evidence_requests SET state='never' WHERE id=?").run(id);
    } else if (state !== "pending") return false;
    else if (choice === "deny") {
      sql.prepare("UPDATE historical_evidence_requests SET state='denied' WHERE id=?").run(id);
    } else if (preview.scope && (choice === "once" || choice === "session")) {
      const expiry = choice === "once" ? preview.expiresAt : preview.sessionExpiresAt;
      sql.prepare("UPDATE historical_evidence_requests SET state=?,expires_at=? WHERE id=?").run(choice, expiry, id);
      sql.prepare(`INSERT INTO historical_evidence_grants(id,requester_id,owner_id,request_digest,scope_digest,expires_at,once_only)
        SELECT id,requester_id,owner_id,request_digest,scope_digest,expires_at,? FROM historical_evidence_requests WHERE id=?`)
        .run(Number(choice === "once"), id);
    } else return false;
    return true;
  });
}
