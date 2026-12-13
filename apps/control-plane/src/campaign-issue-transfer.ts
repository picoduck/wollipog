import { campaignScopeHolds, type CampaignIssueRef, type SessionView } from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import { issueBoundary, issueEvidenceDigest, type CampaignScopeAdmissionFailure } from "./campaign-issue-authority.js";
import { campaignBoundaryCurrent } from "./campaign-authority.js";
import { scopeSnapshot } from "./campaign-issue-scope.js";
import { issueClosureActiveChildren } from "./github-issue-closure.js";

/**
 * Carrying one unfinished issue over from an earlier occurrence of the same automation (#5162).
 *
 * A recurring Full Control maintenance automation starts a new root campaign on every occurrence.
 * When an occurrence stops before delivering an issue it holds, the next occurrence that finds the
 * same need may take the issue over without the owner's scope approval, but only when the server
 * can prove, from its own records, that it is the same authority continuing the same work:
 *
 * - both roots were started by the same automation (`automation_session_origins`), and the named
 *   one started strictly earlier, so an earlier occurrence can never take work back from a later one;
 * - both hold a current Full Control issue boundary written by the same person for the same
 *   objective and repository, and the destination's boundary delegates `campaign_issue_scope`;
 * - the earlier root's current scope holds the issue;
 * - nothing of the earlier root works on it: the root is not queued, starting or running, no live
 *   child the ledger can't prove unrelated, no open attempt whose session could resume, and no
 *   outstanding request that removing the issue would affect;
 * - no third active campaign holds it.
 *
 * The facts are checked when the Orchestrator proposes the change and again inside the transaction
 * that applies it, where the earlier root loses the issue from its scope and its items tracking it
 * are marked `scope_removed`, and an audit row records the transfer. Anything else, including an
 * unrelated automation or a changed boundary, is refused with a fixed code; the Orchestrator can
 * still propose the issue without lineage, which is the owner's approval as before (#4267).
 */
export interface PriorOccurrenceTransfer {
  automationId: string;
  fromCampaignSessionId: string;
  issue: CampaignIssueRef;
  /** The earlier root's scope revision and boundary revision the check read. */
  fromScopeRevision: number;
  fromBoundaryRevision: number;
  /** The earlier root's committed items tracking the issue, which the transfer marks removed. */
  workItemIds: string[];
}

const ACTIVE_STATUSES = new Set(["queued", "starting", "running"]);

export function priorOccurrenceTransfer(db: ControlPlaneDb, root: SessionView, fromId: string, issue: CampaignIssueRef):
  { transfer: PriorOccurrenceTransfer } | { failure: CampaignScopeAdmissionFailure } {
  const wanted = { repository: issue.repository.toLowerCase(), number: issue.number };
  const origin = db.sessionAutomationOrigin(root.id);
  const prior = fromId === root.id ? null : db.getSession(fromId);
  const priorOrigin = prior ? db.sessionAutomationOrigin(prior.id) : null;
  // The same automation, an earlier occurrence, and a root campaign of its own.
  if (!origin || !prior || !priorOrigin || priorOrigin.automationId !== origin.automationId || priorOrigin.createdAt >= origin.createdAt ||
      prior.parentSessionId || db.campaignRootForMember(prior.id) !== prior.id || !prior.orchestratorPolicy) return { failure: "prior_occurrence_unrelated" };
  const boundary = issueBoundary(root);
  const priorControl = prior.orchestratorPolicy.control;
  const priorBoundary = priorControl?.mode === "full_control" && campaignBoundaryCurrent(prior) ? priorControl.boundary : null;
  if (!boundary || !boundary.operations.includes("campaign_issue_scope") || !priorBoundary?.issueAuthority ||
      priorBoundary.authorizedByUserId !== boundary.authorizedByUserId ||
      issueEvidenceDigest(priorBoundary.objective) !== issueEvidenceDigest(boundary.objective) ||
      priorBoundary.repository.toLowerCase() !== wanted.repository || boundary.repository.toLowerCase() !== wanted.repository) {
    return { failure: "prior_occurrence_not_authorized" };
  }
  const priorScope = prior.orchestratorPolicy.issueScope;
  if (!priorScope || !campaignScopeHolds(priorScope, wanted)) return { failure: "prior_occurrence_not_holding" };
  if (!prior.archived && ACTIVE_STATUSES.has(prior.status)) return { failure: "prior_occurrence_active" };
  const items = db.campaignWorkLedger.issueItems(prior.id, wanted.repository, wanted.number);
  if (items.some((item) => item.openAttempt?.live)) return { failure: "prior_occurrence_active" };
  if (issueClosureActiveChildren(db, prior.id, wanted).length) return { failure: "prior_occurrence_active" };
  // The decisions removing the issue would affect, by the rule every scope change uses (#3915). A
  // snapshot that can't be computed proves nothing, so it counts as activity.
  const removal = scopeSnapshot(db, prior, priorScope.repository, { requestId: "prior_occurrence_transfer", expectedRevision: priorScope.revision,
    additions: [], removals: [wanted], explanation: "Carried over to a later occurrence" });
  if (!removal || removal.affectedDecisions.length) return { failure: "prior_occurrence_active" };
  if (db.issueHeldByOtherCampaign(root.id, wanted.repository, wanted.number, prior.id)) return { failure: "other_campaign_scope" };
  return { transfer: { automationId: origin.automationId, fromCampaignSessionId: prior.id, issue: wanted, fromScopeRevision: priorScope.revision,
    fromBoundaryRevision: priorBoundary.revision, workItemIds: items.filter((item) => item.commitment === "committed").map((item) => item.id) } };
}

/** The issue labels the admission checked, in one order, so the evidence digest doesn't depend on
 * the order the forge reported them. */
export function priorOccurrenceLabels(labels: readonly string[]): string[] {
  return [...new Set(labels)].sort();
}

/** The admission evidence a transfer binds: applying the change re-derives the transfer and must
 * match, and the labels it was checked against are the ones resolution checks the rules against. */
export function priorOccurrenceEvidence(transfer: PriorOccurrenceTransfer, checkedLabels: readonly string[]):
  { kind: "prior_occurrence"; checkedLabels: string[] } & PriorOccurrenceTransfer {
  return { kind: "prior_occurrence", ...transfer, checkedLabels: priorOccurrenceLabels(checkedLabels) };
}
