import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import {
  CAMPAIGN_EVIDENCE_PROVIDER_DISCLOSURE_REVISION, CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE,
  CAMPAIGN_SESSION_ARTIFACT_DISCLOSURE_REVISION, isTerminal, runnerSupportsProtocol,
  type HistoricalEvidenceItem, type HistoricalEvidenceRequest, type HistoricalEvidenceRevision,
  type HistoricalEvidenceSummary, type HistoricalImageDelivery, type SessionView,
} from "@wollipog/protocol";
import { screenshotBytesMatchMime, SESSION_ARTIFACT_RETENTION_MS } from "./artifacts.js";
import { ArtifactContentMismatchError } from "./artifact-blob-store.js";
import { campaignBoundaryCurrent } from "./campaign-authority.js";
import { claudeStableAliasFamily } from "./claude-model-aliases.js";
import type { ControlPlaneDb } from "./db.js";
import { campaignEvidenceDisclosuresCurrent, type EvidenceAuthorityDisclosures } from "./evidence-authority.js";
import type { AgentPrincipal, HumanPrincipal } from "./identity.js";
import { evaluateUiEvidenceItems, evaluateUiEvidenceReviewClient, MAX_UI_EVIDENCE_REVIEW_BYTES } from "./ui-evidence-review.js";

export const historicalDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Revision = Omit<HistoricalEvidenceRevision, "evidence"> & {
  evidence: Omit<HistoricalEvidenceItem, "integrity">[];
};
type Candidate = {
  occurrence_id: string;
  session_id: string;
  controlling_session_id: string;
  attempt_id: string | null;
  ambiguous: number;
};

// No name, title, transcript, URI, resource key, live review receipt or other artifact is a link.
// A decision must fall within the recorded assignment, not merely share a child that was reused.
function candidates(db: ControlPlaneDb, { target }: HistoricalEvidenceRequest): Iterable<Candidate> {
  const sql = db.raw();
  const decisions = "d.category='ui_evidence_approval' AND d.status<>'pending'";
  if (target.kind === "session") {
    return sql.prepare(`SELECT occurrence_id,session_id,controlling_session_id,NULL AS attempt_id,0 AS ambiguous
      FROM workflow_decisions d WHERE d.session_id=? AND ${decisions}`).iterate(target.sessionId) as Iterable<Candidate>;
  }
  const issue = target.kind === "issue";
  const history = issue ? "campaign_work_item_issue_history" : "campaign_work_pr_history";
  const legacy = issue ? "campaign_work_legacy_items" : "campaign_work_pr_history_legacy";
  const match = issue ? "h.issue_repository=? AND h.issue_number=?" : "h.repository=? AND h.number=?";
  return sql.prepare(`SELECT d.occurrence_id,d.session_id,d.controlling_session_id,a.id AS attempt_id,
    (EXISTS (SELECT 1 FROM ${history} other WHERE other.work_item_id=h.work_item_id LIMIT 1 OFFSET 1)
      OR EXISTS (SELECT 1 FROM ${legacy} legacy WHERE legacy.work_item_id=h.work_item_id)
      OR EXISTS (SELECT 1 FROM campaign_work_attempts other WHERE other.session_id=a.session_id AND other.id<>a.id
        AND other.started_at<=d.created_at AND (other.ended_at IS NULL OR other.ended_at>=d.created_at))) AS ambiguous
    FROM ${history} h JOIN campaign_work_items w ON w.id=h.work_item_id
    JOIN campaign_work_attempts a ON a.work_item_id=w.id AND a.campaign_session_id=w.campaign_session_id
    JOIN workflow_decisions d ON d.session_id=a.session_id AND d.controlling_session_id=a.campaign_session_id
      AND d.created_at>=a.started_at AND (a.ended_at IS NULL OR d.created_at<=a.ended_at)
    WHERE ${match} AND ${decisions}`).iterate(target.repository, target.number) as Iterable<Candidate>;
}

function recipient(db: ControlPlaneDb, session: SessionView, image: boolean) {
  const runner = db.getRunner(session.runnerId);
  const installation = runner?.agents.find(a => a.id === session.agentId);
  const driver = session.driver;
  if (runner?.status !== "online" || !runnerSupportsProtocol(runner.protocolVersion, "historicalEvidence") ||
      !installation || installation.driver !== driver || (installation.context && installation.context.kind !== "native") ||
      (driver !== "codex-app-server" && driver !== "claude-code")) return null;
  const selected = installation.capabilities?.models.find(candidate => candidate.id === session.model);
  const model = session.resolvedModel || session.model;
  if (!model || model === "default" || (driver === "claude-code" && claudeStableAliasFamily(model))) return null;
  if (!selected || (selected.providerResolvedModelId && selected.providerResolvedModelId !== model)) return null;
  if (image && evaluateUiEvidenceReviewClient(db.uiEvidenceReviewClient(session, "orchestrator")).effectiveOwner !== "orchestrator") return null;
  return { runnerId: session.runnerId, agentId: session.agentId, driver, model, selectedModel: session.model,
    accountDigest: historicalDigest(session.providerAccountId ?? null),
    providerRevision: CAMPAIGN_EVIDENCE_PROVIDER_DISCLOSURE_REVISION,
    retention: CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE,
    destinationRevision: CAMPAIGN_SESSION_ARTIFACT_DISCLOSURE_REVISION };
}

type Recipient = NonNullable<ReturnType<typeof recipient>>;

function permitsDisclosure(root: SessionView, to: Recipient, organizationId: string, disclosures: EvidenceAuthorityDisclosures) {
  const control = root.orchestratorPolicy?.control;
  const envelope = control?.mode === "full_control" && control.boundary.evidenceAuthority;
  if (!envelope) return true;
  return campaignBoundaryCurrent(root) && envelope.campaignRootSessionId === root.id &&
    envelope.destination.organizationId === organizationId && campaignEvidenceDisclosuresCurrent(envelope, disclosures) &&
    envelope.providers.some(p => p.providerId === to.driver && p.reviewers.some(r => r.driver === to.driver && r.modelId === to.model));
}

/** Owner visibility is a ceiling. The whole receiving audience must also fit the source and
 * controller audiences, even for an organization admin or an organization-wide agent. */
function visible(db: ControlPlaneDb, owner: HumanPrincipal, requesterId: string, sourceId: string) {
  const audience = db.sessionScope(requesterId), source = db.sessionScope(sourceId);
  return audience && source && db.canAccessSession(owner, sourceId) && !db.isAssistantSession(sourceId) &&
    db.scopeAudienceContainedWithMembership(audience, source);
}

/** Internal only. The human permission flow can display and pin this plan. Never return it to a
 * requester before authorization. No bytes are read and no decision or grant is changed here. */
export function planHistoricalEvidence(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures,
  principal: AgentPrincipal, request: HistoricalEvidenceRequest) {
  const id = principal.credentialSessionId;
  if (!id || !db.canAccessSession(principal, id)) return null;
  const requester = historicalRequester(db, disclosures, id, request);
  return requester && historicalPlanForRequester(db, disclosures, requester);
}

/** Call only for an authenticated self read or a verified owner preview. */
export function historicalRequester(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures,
  id: string, request: HistoricalEvidenceRequest) {
  if (historicalEvidenceBlocked(db, id) || db.isAssistantSession(id)) return null;
  const session = db.getSession(id, { includeCampaignProjection: false });
  const personal = db.sessionPersonalUser(id);
  const owner = personal && db.operatingHumanPrincipal(personal.userId, personal.organizationId);
  if (!session || session.archived || isTerminal(session.status) || db.sessionStopIntent(id) ||
      session.kind === "review" || db.delegatedImageReviews.isReviewer(id) ||
      !owner || !db.isSessionOwner(owner, id) || !db.canAccessSession(owner, id)) return null;
  const to = recipient(db, session, Boolean(request.image));
  if (!to) return null;
  const root = session.campaignMembership ? db.getSession(session.campaignMembership.campaignSessionId,
    { includeCampaignProjection: false }) : session;
  if (!root || (request.image && !permitsDisclosure(root, to, owner.organizationId, disclosures))) return null;
  return { id, session, owner, root, to, request };
}

export function historicalPlanForRequester(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures,
  { id, session, owner, root, to, request }: NonNullable<ReturnType<typeof historicalRequester>>) {
  if (request.target.kind === "session" && !visible(db, owner, id, request.target.sessionId)) return null;

  // Filter before bounding or deciding ambiguity. Hidden sources cannot displace visible ones.
  const rows: Candidate[] = [];
  const visibleSessions = new Map<string, SessionView | null>();
  const lookup = (sessionId: string) => {
    if (!visibleSessions.has(sessionId)) {
      if (!visible(db, owner, id, sessionId)) return null;
      visibleSessions.set(sessionId, db.getSession(sessionId, { includeCampaignProjection: false }));
    }
    return visibleSessions.get(sessionId);
  };
  for (const row of candidates(db, request)) {
    if (!lookup(row.session_id) || !lookup(row.controlling_session_id)) continue;
    rows.push(row);
    if (rows.length > 128) return null;
  }
  const revisions: Revision[] = [];
  const sources = [];
  let ambiguous = false;
  let items = 0;
  for (const row of rows.sort((a, b) => a.occurrence_id.localeCompare(b.occurrence_id))) {
    const controller = lookup(row.controlling_session_id);
    const source = lookup(row.session_id);
    if (!controller || !source || (request.image && !permitsDisclosure(controller, to, owner.organizationId, disclosures))) continue;
    if (row.ambiguous) { ambiguous = true; continue; }
    const d = db.workflowDecisionByOccurrence(row.occurrence_id);
    if (!d || d.resourceSnapshot.category !== "ui_evidence_approval" || historicalDigest(d.resourceSnapshot) !== d.resourceDigest) {
      ambiguous = true;
      continue;
    }
    const evidence = d.resourceSnapshot.evidence.map(({ evidenceId, sha256, mediaType, artifactId }) =>
      ({ evidenceId, sha256, mediaType, artifactId }));
    if (new Set(evidence.map(e => e.evidenceId)).size !== evidence.length) { ambiguous = true; continue; }
    items += evidence.length;
    if (items > 256) return null;
    sources.push({ sourceSessionId: source.id, projectId: source.projectId, controllerId: controller.id,
      attemptId: row.attempt_id, scope: db.sessionScope(source.id), controllerScope: db.sessionScope(controller.id),
      controllerArchived: controller.archived, boundaryDigest: historicalDigest(controller.orchestratorPolicy?.control ?? null) });
    revisions.push({ sourceSessionId: source.id, archived: source.archived, occurrenceId: d.occurrenceId,
      resourceDigest: d.resourceDigest, seriesDigest: historicalDigest([source.id, d.resourceKey]),
      policyRevision: d.policyRevision, createdAt: d.createdAt, decisionAuthority: d.authority,
      resolvedAt: d.resolvedAt, consumedAt: d.consumedAt, decisionStatus: d.status,
      priorApproval: d.status === "approved" || d.status === "consumed", evidence });
  }
  revisions.sort((a, b) => a.createdAt - b.createdAt);
  const image = request.image;
  if (image && !revisions.some(r => r.occurrenceId === image.occurrenceId && r.evidence.some(e =>
      e.evidenceId === image.evidenceId && e.artifactId === image.artifactId && e.sha256 === image.sha256))) return null;
  const scope = { request, requesterId: id, ownerId: owner.userId, organizationId: owner.organizationId, audience: db.sessionScope(id),
    projectId: session.projectId, locationId: session.projectLocationId, membership: session.campaignMembership,
    recipient: to, boundaryDigest: historicalDigest(root.orchestratorPolicy?.control ?? null), sources, ambiguous, revisions };
  return { ...scope, scopeDigest: historicalDigest(scope), requestDigest: historicalDigest(request) };
}

export type HistoricalEvidencePlan = NonNullable<ReturnType<typeof planHistoricalEvidence>>;

/** Never Allow is a session-wide veto, including existing grants. Check before any source lookup. */
export function historicalEvidenceBlocked(db: ControlPlaneDb, id: string) {
  return !!db.raw().prepare("SELECT 1 FROM historical_evidence_requests WHERE requester_id=? AND state='never'").get(id);
}

/** Only server-side owner grants can match. One-time use is a compare-and-set at disclosure,
 * never a reservation by the lookup. No client input is an authorization or a grant id. */
function grantFor(db: ControlPlaneDb, plan: HistoricalEvidencePlan, resume?: string) {
  const now = Date.now();
  const grant = db.raw().prepare(`SELECT g.id,g.once_only,r.state FROM historical_evidence_grants g
    LEFT JOIN historical_evidence_requests r ON r.id=g.id
    WHERE g.requester_id=? AND g.request_digest=? AND g.owner_id=? AND g.scope_digest=? AND g.expires_at>?
      AND g.revoked_at IS NULL AND g.consumed_at IS NULL
      AND (CASE WHEN ? IS NULL THEN r.id IS NULL OR r.state='session' ELSE g.id=? AND r.state IN ('once','session') END)
    ORDER BY g.once_only,g.id LIMIT 1`)
    .get(plan.requesterId, plan.requestDigest, plan.ownerId, plan.scopeDigest, now, resume ?? null, resume ?? null) as
      { id: string; once_only: number; state: string | null } | undefined;
  if (grant?.state && !runnerSupportsProtocol(db.getRunner(plan.recipient.runnerId)?.protocolVersion, "historicalEvidenceAccess")) return;
  return grant;
}

function authorizeDelivery(db: ControlPlaneDb, plan: HistoricalEvidencePlan, grantId: string, resume?: string) {
  const grant = grantFor(db, plan, resume);
  if (!grant || grant.id !== grantId) return false;
  if (!grant.once_only) return true;
  const now = Date.now();
  return db.raw().prepare(`UPDATE historical_evidence_grants SET consumed_at=?
    WHERE id=? AND scope_digest=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?`)
    .run(now, grant.id, plan.scopeDigest, now).changes === 1;
}

function verify(db: ControlPlaneDb, source: string, item: Revision["evidence"][number], to: Recipient):
    { integrity: HistoricalEvidenceItem["integrity"]; bytes?: Buffer } {
  if (!item.artifactId || !item.mediaType?.startsWith("image/")) return { integrity: "unsupported" };
  try {
    // Never probe an unrelated blob, prompt image, derived frame or another session's metadata.
    if (!db.raw().prepare(`SELECT 1 FROM artifacts WHERE id=? AND session_id=? AND kind='screenshot'
        AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.purpose') END='session_attachment'`)
      .get(item.artifactId, source)) {
      // Older attachments can match a decision without a purpose. They lack the retention
      // marker, so distinguish them without opening their bytes or exposing other purposes.
      const legacy = db.raw().prepare(`SELECT 1 FROM artifacts WHERE id=? AND session_id=? AND kind='screenshot'
          AND sha256=? AND mime_type=? AND (metadata IS NULL OR CASE WHEN json_valid(metadata)
            THEN json_type(metadata)='object' AND json_type(metadata,'$.purpose') IS NULL END)`)
        .get(item.artifactId, source, item.sha256, item.mediaType);
      return { integrity: legacy ? "unsupported" : "missing_record" };
    }
    const artifact = db.artifactExportPreflight(item.artifactId)?.artifact;
    if (!artifact || artifact.sessionId !== source) return { integrity: "missing_record" };
    if (artifact.kind !== "screenshot" || artifact.metadata?.purpose !== "session_attachment" ||
        artifact.encoding !== "base64" || artifact.mimeType !== item.mediaType ||
        artifact.sizeBytes > MAX_UI_EVIDENCE_REVIEW_BYTES) return { integrity: "unsupported" };
    if (Date.now() - artifact.createdAt >= SESSION_ARTIFACT_RETENTION_MS) return { integrity: "bytes_unavailable" };
    if (artifact.sha256 !== item.sha256) return { integrity: "digest_mismatch" };
    const bytes = db.readArtifactBytes(item.artifactId);
    if (!bytes) return { integrity: "bytes_unavailable" };
    if (bytes.length !== artifact.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== item.sha256) {
      return { integrity: "digest_mismatch" };
    }
    if (!screenshotBytesMatchMime(artifact.mimeType, bytes)) return { integrity: "unsupported" };
    return { integrity: "verified", bytes: evaluateUiEvidenceItems(to.driver, source, [item], () => artifact)
      .effectiveOwner === "orchestrator" ? bytes : undefined };
  } catch (error) {
    return { integrity: error instanceof ArtifactContentMismatchError ? "digest_mismatch" : "bytes_unavailable" };
  }
}

export async function readHistoricalEvidence(db: ControlPlaneDb, disclosures: EvidenceAuthorityDisclosures,
  principal: AgentPrincipal, request: HistoricalEvidenceRequest, credentialCurrent: () => boolean, resume?: string):
    Promise<HistoricalEvidenceSummary | HistoricalImageDelivery | null> {
  // No grant: identical query and refusal for absent, private and visible targets, before lookup.
  if (!principal.credentialSessionId || historicalEvidenceBlocked(db, principal.credentialSessionId) ||
      !db.raw().prepare(`SELECT 1 FROM historical_evidence_grants
      WHERE requester_id=? AND request_digest=? AND expires_at>? AND revoked_at IS NULL AND consumed_at IS NULL LIMIT 1`)
    .get(principal.credentialSessionId, historicalDigest(request), Date.now())) return null;
  const plan = planHistoricalEvidence(db, disclosures, principal, request);
  if (!plan) return null;
  const grant = grantFor(db, plan, resume);
  if (!grant) return null;
  const revisions: HistoricalEvidenceRevision[] = [];
  const image = request.image;
  if (!image) {
    for (const revision of plan.revisions) {
      const evidence: HistoricalEvidenceItem[] = [];
      for (const item of revision.evidence) {
        // Yield between bounded blob reads. Never retain a gallery of bytes or deliver a partial result.
        await setImmediate();
        if (grantFor(db, plan, resume)?.id !== grant.id) return null;
        const { integrity } = verify(db, revision.sourceSessionId, item, plan.recipient);
        evidence.push({ ...item, integrity });
      }
      revisions.push({ ...revision, evidence });
    }
  }
  // Rebuild all bindings after any yields. The selected image is checked and released in the same
  // synchronous turn. No historical read ever writes live-review receipts or resolves a decision.
  if (!credentialCurrent()) return null;
  const current = planHistoricalEvidence(db, disclosures, principal, request);
  if (!current || plan.scopeDigest !== current.scopeDigest) return null;
  if (!image) {
    if (!authorizeDelivery(db, current, grant.id, resume)) return null;
    return { kind: "summary", linkage: plan.ambiguous ? "ambiguous" : revisions.length ? "recorded" : "missing_record",
      revisions, freshInspection: "not_performed" };
  }
  const revision = current.revisions.find(r => r.occurrenceId === image.occurrenceId)!;
  const item = revision.evidence.find(e => e.evidenceId === image.evidenceId)!;
  const { bytes } = verify(db, revision.sourceSessionId, item, current.recipient);
  if (!bytes || !item.mediaType || !authorizeDelivery(db, current, grant.id, resume)) return null;
  return { kind: "image", image, mimeType: item.mediaType, data: bytes.toString("base64"),
    sizeBytes: bytes.length, freshInspection: "not_performed" };
}
