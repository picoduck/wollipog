import { randomUUID } from "node:crypto";
import {
  isTerminal, parseHistoricalPolicy, runnerSupportsProtocol, type AutomationSchedule,
  type HistoricalPolicy, type HistoricalSettings, type HistoricalSubject, type ResourceScope, type SessionView,
} from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import { historicalDigest, recipient, type Recipient } from "./historical-recipient.js";
import { canOperate, type HumanPrincipal } from "./identity.js";
import type { SessionsService } from "./sessions.js";

const ask = { mode: "ask" } as const;
const never = { mode: "never" } as const;
type Binding = {
  generation: string; root_id: string; owner_id: string; organization_id: string; kind: HistoricalSubject;
  subject: string; policy: string; automation_revision: number | null; recipient_digest: string;
};
type Previewer = Pick<SessionsService, "providerAccountSelectionPreview">;

function destination(to: Recipient, scope: ResourceScope, workspaceId: string | null,
  projectId?: string | null, locationId?: string | null) {
  const { driver, runnerId, agentId, model } = to;
  return {
    digest: historicalDigest([to, scope, workspaceId, projectId ?? null, locationId ?? null]),
    recipient: { driver, runnerId, agentId, model, audience: scope.owner.kind === "user" ? "Personal" :
      scope.owner.kind === "team" ? "Team " + scope.owner.teamId : "Organization " + scope.organizationId },
  };
}

function owns(db: ControlPlaneDb, owner: HumanPrincipal, id: string) {
  return db.sessionPersonalUser(id)?.userId === owner.userId && db.isSessionOwner(owner, id) &&
    db.canAccessSession(owner, id) && !db.isAssistantSession(id) && !db.delegatedImageReviews.isReviewer(id);
}

function sessionDestination(db: ControlPlaneDb, owner: HumanPrincipal, session: SessionView) {
  if (!owns(db, owner, session.id) || session.archived || session.kind === "review" ||
      (session.executionTarget && session.executionTarget.adapter !== "host") ||
      db.sessionStopIntent(session.id) || isTerminal(session.status) ||
      !runnerSupportsProtocol(db.getRunner(session.runnerId)?.protocolVersion, "historicalEvidenceStanding")) return null;
  const to = recipient(db, session);
  return to && destination(to, db.sessionScope(session.id)!, session.workspaceId, session.projectId, session.projectLocationId);
}

// Preview only the primary placement. A different runner, account, model resolution, project,
// audience or alternate selected at delivery cannot match this digest.
function scheduledDestination(db: ControlPlaneDb, owner: HumanPrincipal, schedule: AutomationSchedule, previewer: Previewer) {
  if (schedule.action.kind !== "create_session") return null;
  const request = schedule.action.request;
  const { runnerId, workspaceId, agentId, config } = request;
  const runner = db.getRunner(runnerId);
  const agent = runner?.agents.find(a => a.id === agentId);
  if (!agent?.driver || !runnerSupportsProtocol(runner?.protocolVersion, "historicalEvidenceStanding") ||
      !config?.model || (request.executionTargetId &&
        !runner?.executionTargets?.some(t => t.id === request.executionTargetId && t.adapter === "host"))) return null;
  const scope = request.campaign ? { organizationId: owner.organizationId, owner: { kind: "user" as const, userId: owner.userId } }
    : request.projectId ? db.projectScope(request.projectId) : db.effectiveSessionScope(runnerId, workspaceId);
  if (!scope || scope.organizationId !== owner.organizationId ||
      (scope.owner.kind === "user" && scope.owner.userId !== owner.userId)) return null;
  const location = request.projectId === undefined ? db.inferredSessionProjectLocation(runnerId, workspaceId, scope) : null;
  const account = request.providerAccountId ? undefined :
    previewer.providerAccountSelectionPreview(runnerId, { agentId, workspaceId, projectId: request.projectId, model: config.model, scope }).data;
  if (!request.providerAccountId && (!account || account.status === "choice_required" || account.enforcement !== "enforced")) return null;
  const to = recipient(db, { runnerId, agentId, driver: agent.driver, model: config.model,
    providerAccountId: request.providerAccountId ?? account?.accountId });
  return to && destination(to, scope, workspaceId, request.projectId ?? location?.projectId, request.projectLocationId ?? location?.id);
}

function veto(db: ControlPlaneDb, id: string) {
  return !!db.raw().prepare("SELECT 1 FROM historical_evidence_requests WHERE requester_id=? AND state='never'").get(id);
}

export function historicalEvidenceBlocked(db: ControlPlaneDb, id: string) {
  return veto(db, id) || !!db.raw().prepare(`SELECT 1 FROM historical_policies p
    WHERE json_extract(p.policy,'$.mode')='never' AND (
      (p.kind='session' AND p.subject=?) OR (p.kind='automation' AND p.subject=(
        SELECT automation_id FROM automation_session_origins WHERE session_id=?)))`).get(id, id);
}

function projectAllowed(db: ControlPlaneDb, owner: HumanPrincipal, policy: HistoricalPolicy) {
  return policy.mode !== "allow" || policy.projectId === null || db.canAccessProject(owner, policy.projectId);
}

/** Resolve only a binding recorded by a human edit or at the original launch. A parent link,
 * session id prefix, run history or current schedule alone never confers permission. */
export function standingAccess(db: ControlPlaneDb, owner: HumanPrincipal, session: SessionView) {
  const row = db.raw().prepare(`SELECT p.*,b.root_id FROM historical_bindings b
    JOIN historical_policies p ON p.generation=b.generation
    JOIN historical_bindings root ON root.session_id=b.root_id AND root.generation=b.generation
    WHERE b.session_id=? AND b.retired=0 AND root.retired=0`).get(session.id) as Binding | undefined;
  if (!row || row.owner_id !== owner.userId || row.organization_id !== owner.organizationId ||
      historicalEvidenceBlocked(db, session.id) || !canOperate(owner.role)) return null;
  const policy = parseHistoricalPolicy(JSON.parse(row.policy));
  if (policy?.mode !== "allow" || !projectAllowed(db, owner, policy) ||
      sessionDestination(db, owner, session)?.digest !== row.recipient_digest) return null;
  if (row.root_id !== session.id) {
    if (!policy.children || row.root_id !== session.parentSessionId || historicalEvidenceBlocked(db, row.root_id)) return null;
    const parent = db.getSession(row.root_id, { includeCampaignProjection: false });
    if (!parent || sessionDestination(db, owner, parent)?.digest !== row.recipient_digest) return null;
  }
  if (row.kind === "automation") {
    const schedule = db.getAutomation(row.subject);
    if (!schedule?.enabled || schedule.revision !== row.automation_revision ||
        db.automationSoleHumanAuthor(row.subject, true) !== owner.userId ||
        !db.raw().prepare(`SELECT 1 FROM automation_session_origins o JOIN automation_executions e ON e.execution_id=o.execution_id
          WHERE o.session_id=? AND o.automation_id=? AND o.invocation_id IS NULL AND e.session_id=o.session_id
          AND e.automation_id=o.automation_id AND e.automation_revision=? AND e.trigger_delivery_json IS NULL
          AND e.action_kind='create_session' AND e.status IN ('dispatching','running')`)
          .get(row.root_id, row.subject, row.automation_revision)) return null;
  } else if (row.subject !== row.root_id) return null;
  return { generation: row.generation, policy };
}

function previewSettings(db: ControlPlaneDb, previewer: Previewer, owner: HumanPrincipal,
  kind: HistoricalSubject, id: string) {
  if (!canOperate(owner.role)) return null;
  const session = kind === "session" ? db.getSession(id, { includeCampaignProjection: false }) : null;
  const schedule = kind === "automation" ? db.getAutomation(id) : null;
  if (session ? !owns(db, owner, id) || session.kind === "review" :
      !schedule || schedule.action.kind !== "create_session" || db.localIdentityContext().organizationId !== owner.organizationId ||
        db.automationSoleHumanAuthor(id, true) !== owner.userId) return null;
  const row = db.raw().prepare("SELECT * FROM historical_policies WHERE kind=? AND subject=?").get(kind, id) as Binding | undefined;
  if (row && (row.owner_id !== owner.userId || row.organization_id !== owner.organizationId)) return null;
  const target = session ? sessionDestination(db, owner, session) : scheduledDestination(db, owner, schedule!, previewer);
  const run = session && db.raw().prepare(`SELECT r.policy,r.recipient FROM automation_session_origins o
    JOIN historical_run_policies r ON r.execution_id=o.execution_id
    WHERE o.session_id=? AND r.owner_id=? AND r.organization_id=?`).get(id, owner.userId, owner.organizationId);
  const bound = session && standingAccess(db, owner, session);
  const inherited = !!bound && bound.generation !== row?.generation;
  const policy = inherited ? bound.policy : row ? parseHistoricalPolicy(JSON.parse(row.policy)) ?? never : ask;
  const blocked = !!session && (veto(db, id) || (policy.mode !== "never" && historicalEvidenceBlocked(db, id)));
  const effective = blocked || policy.mode === "never" ? never : bound?.policy ??
    (schedule && policy.mode === "allow" && row?.automation_revision === schedule.revision &&
      target && target.digest === row.recipient_digest && projectAllowed(db, owner, policy) ? policy : ask);
  const settings: HistoricalSettings = { digest: historicalDigest([kind, id, owner.userId, owner.organizationId, row?.generation, bound?.generation,
      schedule?.revision, target?.digest, blocked, effective]),
    recipient: target?.recipient ?? null, policy, effective, inherited, blocked,
    ...(run ? { scheduled: parseHistoricalPolicy(JSON.parse(String(run.policy))) ?? never,
      scheduledRecipient: run.recipient ? JSON.parse(String(run.recipient)) : undefined } : {}) };
  return { settings, target, schedule };
}

export function historicalSettings(db: ControlPlaneDb, previewer: Previewer, owner: HumanPrincipal,
  kind: HistoricalSubject, id: string): HistoricalSettings | null {
  return previewSettings(db, previewer, owner, kind, id)?.settings ?? null;
}

/** Compare the owner preview under the same write lock as the replacement. Never accept
 * policy as a session config, an automation spec, an agent proposal or a runner snapshot. */
export function changeHistoricalSettings(db: ControlPlaneDb, previewer: Previewer, owner: HumanPrincipal,
  kind: HistoricalSubject, id: string, input: unknown) {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 2 ||
      !("digest" in input) || !("policy" in input)) return null;
  const policy = parseHistoricalPolicy(input.policy);
  if (!policy) return null;
  return db.historicalEvidenceTransaction(() => {
    const preview = previewSettings(db, previewer, owner, kind, id);
    if (!preview || preview.settings.digest !== input.digest || !projectAllowed(db, owner, policy)) return null;
    const { schedule, target, settings } = preview;
    if (policy.mode === "allow" && (!target || settings.blocked)) return null;
    const sql = db.raw();
    const generation = randomUUID();
    sql.prepare(`INSERT OR REPLACE INTO historical_policies
      (kind,subject,generation,owner_id,organization_id,policy,recipient_digest,recipient,automation_revision)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(kind, id, generation, owner.userId, owner.organizationId,
        JSON.stringify(policy), target?.digest ?? null, target && policy.mode === "allow" ? JSON.stringify(target.recipient) : null,
        schedule?.revision ?? null);
    if (policy.mode === "never") {
      const selection = kind === "session" ? "requester_id=?" :
        "requester_id IN (SELECT session_id FROM automation_session_origins WHERE automation_id=?)";
      sql.prepare(`UPDATE historical_evidence_grants SET revoked_at=? WHERE ${selection}
        AND revoked_at IS NULL AND consumed_at IS NULL`).run(Date.now(), id);
      sql.prepare(`UPDATE historical_evidence_requests SET state='revoked' WHERE ${selection}
        AND state IN ('pending','once','session')`).run(id);
    }
    if (kind === "session") {
      sql.prepare(`INSERT OR REPLACE INTO historical_bindings(session_id,generation,root_id) VALUES(?,?,?)`)
        .run(id, generation, id);
    }
    return historicalSettings(db, previewer, owner, kind, id);
  });
}
