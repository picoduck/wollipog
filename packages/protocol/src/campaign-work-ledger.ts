/**
 * Campaign Work Ledger contract (#2417). `docs/campaign-work-ledger.md` is the normative
 * description; this module is its wire shape. Every ledger row is keyed by the ROOT campaign
 * session, which nested Orchestrators resolve to before any read or write.
 *
 * Recording work never grants authority. No type in this module publishes an issue, dispatches a
 * child, merges a pull request, or resolves a typed workflow decision; those remain gated by their
 * existing operations.
 *
 * Fields that later delivery slices fill in are optional and documented with the slice that owns
 * them. A peer that omits them is reporting "not collected here", never a zero.
 */
import type {
  AgentHarnessIdentity,
  SessionStatus,
  UsageCostSource,
} from "./index.js";

/* ------------------------------ Identities and bounds ------------------------------ */

export const CAMPAIGN_WORK_ITEM_ID_PREFIX = "cwi_";
export const CAMPAIGN_ATTEMPT_ID_PREFIX = "catt_";
export const CAMPAIGN_WORK_VERIFICATION_ID_PREFIX = "cwv_";
export const CAMPAIGN_WORK_DELIVERY_ID_PREFIX = "cwd_";
/** Recommendations keep the existing follow-up row identity (`followup_…`). */
export const CAMPAIGN_RECOMMENDATION_ID_PREFIX = "followup_";

/** Server-enforced bounds. Requests exceeding them are refused, never truncated. */
export const CAMPAIGN_WORK_LEDGER_LIMITS = {
  /** Items accepted by one `record_campaign_plan` call. */
  planItemsPerCall: 100,
  /** Work items one campaign may hold, including cancelled and removed ones. */
  workItemsPerCampaign: 2_000,
  keyLength: 256,
  titleLength: 240,
  /** Reasons, notes, blockers, and next actions. */
  textLength: 1_000,
  dependsOn: 64,
  pullRequestsPerStage: 16,
  originWorkItemIds: 32,
  pageSizeDefault: 50,
  pageSizeMax: 100,
} as const;

/** A repository (see `campaignRepositoryLocation`) plus issue number. The repository is compared
 * case-insensitively. */
export interface CampaignIssueRef {
  repository: string;
  number: number;
}

/** A pull request, or a GitLab merge request by its project-scoped IID. */
export interface CampaignPullRequestRef {
  repository: string;
  number: number;
}

/** Where a ref's `repository` lives (#3539): a github.com `owner/repo`, or a GitLab project named by
 * its host and full namespace path, `<gitlab-host>/group[/subgroup…]/project`. */
export type CampaignRepositoryLocation =
  | { forge: "github"; repository: string }
  | { forge: "gitlab"; host: string; project: string };

const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const HOST_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const GITLAB_HOST = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+(?::([0-9]{1,5}))?$`, "u");
const GITLAB_PATH_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
/** A top-level group, at most 20 nested subgroups, and the project. */
const GITLAB_MAX_PATH_SEGMENTS = 22;

/**
 * Classifies a ref's repository, or returns null for one the ledger does not accept. Two segments
 * are a GitHub slug, as before. A GitLab project must name its host: a bare `group/sub/project`
 * cannot be told apart from other paths, and `glab -R` would resolve it against gitlab.com.
 */
export function campaignRepositoryLocation(repository: unknown): CampaignRepositoryLocation | null {
  if (typeof repository !== "string" || repository.length > 256) return null;
  if (GITHUB_REPOSITORY.test(repository)) return { forge: "github", repository };
  const [host = "", ...path] = repository.split("/");
  const hostMatch = GITLAB_HOST.exec(host);
  if (!hostMatch || path.length < 2 || path.length > GITLAB_MAX_PATH_SEGMENTS) return null;
  if (hostMatch[1] !== undefined && (Number(hostMatch[1]) < 1 || Number(hostMatch[1]) > 65_535)) return null;
  // GitHub repositories are never host-qualified, so one ref has one spelling.
  if (/^(?:www\.)?github\.com(?::|$)/iu.test(host)) return null;
  if (!path.every((segment) => GITLAB_PATH_SEGMENT.test(segment) && !/\.(?:git|atom)$/iu.test(segment))) return null;
  return { forge: "gitlab", host, project: path.join("/") };
}

/* ------------------------------ Work items ------------------------------ */

/** `original`: part of the campaign's initial scope, whether or not it has an issue.
 * `follow_up`: created by accepting a recommendation; `generation` counts the hops. */
export type CampaignWorkItemOrigin = "original" | "follow_up";

/** The Orchestrator's record of an undispatched item. `planned`: known scope, not yet ready to
 * dispatch. `queued`: ready, waiting for execution capacity or for dependencies to finish. */
export type CampaignWorkItemDispatchState = "planned" | "queued";

/** Cancelled and removed items stay visible and are never counted as committed or delivered. */
export type CampaignWorkItemCommitmentState = "committed" | "cancelled" | "scope_removed";

export interface CampaignWorkItemCommitment {
  state: CampaignWorkItemCommitmentState;
  /** Required for `cancelled` and `scope_removed`. */
  reason: string | null;
  changedAt: number;
  /** Orchestrator session that recorded the change; null once that session is deleted. */
  changedBySessionId: string | null;
}

/** Exactly one per item, derived (never stored) by the rules in docs/campaign-work-ledger.md. */
export const CAMPAIGN_WORK_ITEM_PRIMARY_STATES = [
  "planned",
  "queued",
  "running",
  "waiting",
  "blocked",
  "delivered",
  "cancelled",
  "removed",
] as const;
export type CampaignWorkItemPrimaryState = typeof CAMPAIGN_WORK_ITEM_PRIMARY_STATES[number];

/** States that count as unfinished committed work. `delivered`, `cancelled`, and `removed` are
 * the only finished states. */
export const CAMPAIGN_WORK_ITEM_UNFINISHED_STATES = [
  "planned",
  "queued",
  "running",
  "waiting",
  "blocked",
] as const satisfies readonly CampaignWorkItemPrimaryState[];

/** Why a derived state is `blocked` (or `waiting`). Several may hold; the first listed in
 * docs/campaign-work-ledger.md wins for display. */
export type CampaignWorkItemStateCause =
  | "recorded_blocker"
  | "dependency_blocked"
  | "dependency_unfinished"
  | "attempt_session_held"
  | "attempt_session_failed"
  | "attempt_session_stopped"
  /** Archived without a delivered verification; an archived session takes no further turns. */
  | "attempt_session_archived"
  | "attempt_session_unavailable"
  | "attempt_session_input_required"
  | "attempt_session_pending_decision"
  | "attempt_awaiting_verification"
  /** #4120: the item's child is idle while a merge dependency (a prerequisite in another
   * repository) has a pull request not yet observed MERGED. Its merge is held until then. */
  | "dependency_unmerged";

/** #4120: whether a merge dependency is met. `merged`: every pull request the prerequisite names
 * reads MERGED. `failed`: one was closed without merging, or the prerequisite was cancelled or
 * removed, so the dependent's merge is never attempted. `unmerged`: anything else, including a
 * prerequisite that names no pull request yet and one whose pull requests can't be read. */
export type CampaignMergeDependencyStatus = "merged" | "unmerged" | "failed";

/** What a reader is shown: also `unknown` when the reader may not see the forge facts that decide
 * the status (#4119's per-runner visibility). */
export type CampaignMergeDependencyShownStatus = CampaignMergeDependencyStatus | "unknown";

/** #4120: one prerequisite in another repository, as a dependent item shows it. A dependency within
 * one repository is not a merge dependency and is not listed here. */
export interface CampaignMergeDependencyView {
  id: string;
  key: string;
  title: string | null;
  /** The prerequisite's repository, lower-cased; null when none is known yet (#4120 then holds the
   * dependent's merge in a campaign of several repositories). */
  repository: string | null;
  status: CampaignMergeDependencyShownStatus;
  /** The pull requests the prerequisite names, each with its last observed state (`unknown` when
   * none can be shown). */
  pullRequests: Array<{ ref: CampaignPullRequestRef; state: "open" | "closed" | "merged" | "unknown" }>;
}

/** #4120: why a merge is held. `outside`: the prerequisite names a pull request in no repository of
 * the campaign, which no Location can read. */
export type CampaignMergeHoldState = "open" | "closed" | "unobserved" | "none" | "cancelled" | "outside";

/** #4120: the way out of an armed merge held for good. An armed merge can't be withdrawn, and the CLI
 * form needs the shell its hold denies, so this names the MCP tool. */
const HELD_FOR_GOOD_EXIT = "If you already armed this merge, it stays held and your command tools stay blocked; " +
  "request a new pr_merge decision for the same pull request with the request_workflow_decision tool, which replaces the armed one.";

/** #4120: the fixed reason a merge is held on, naming the prerequisite and its pull request. The
 * approval stays valid; the requester consumes it again once the prerequisite merges. */
export function campaignMergeHoldReason(hold: {
  prerequisite: { key: string; repository: string | null };
  pullRequest: CampaignPullRequestRef | null;
  state: CampaignMergeHoldState;
}): string {
  const item = `${hold.prerequisite.key} in ${hold.prerequisite.repository ?? "an unknown repository"}`;
  const pr = hold.pullRequest ? `${hold.pullRequest.repository}#${hold.pullRequest.number}` : null;
  switch (hold.state) {
    case "outside":
      return `Merge held: prerequisite pull request ${pr} (${item}) is in a repository outside this campaign's ` +
        "repositories, so no Location of the campaign can observe it MERGED. The approval stays valid; report the hold " +
        `to your Orchestrator, who can ask the owner to add that repository. ${HELD_FOR_GOOD_EXIT}`;
    case "cancelled":
      return `Merge held: its prerequisite ${item} was cancelled or removed, so this merge is not attempted. ` +
        `The approval stays valid, but the work item is blocked; report it to your Orchestrator. ${HELD_FOR_GOOD_EXIT}`;
    case "closed":
      return `Merge held: prerequisite pull request ${pr} (${item}) was closed without merging, so this merge is not ` +
        `attempted. The approval stays valid, but the work item is blocked; report it to your Orchestrator. ${HELD_FOR_GOOD_EXIT}`;
    case "none":
      return `Merge held: prerequisite ${item} names no pull request yet, so it can't be observed MERGED. The approval ` +
        "stays valid; report the hold to your Orchestrator and consume it again once the prerequisite merges.";
    default:
      return `Merge held until prerequisite pull request ${pr} (${item}) is observed MERGED; it is ` +
        `${hold.state === "open" ? "not merged yet" : "not freshly observed"}. The approval stays valid. Wollipog wakes ` +
        "this session when it merges: end your turn now, then consume the same approval again.";
  }
}

export type CampaignResponsibleActor = "human" | "orchestrator" | "child" | "external";

/** An Orchestrator-recorded blocker. It describes; it does not resolve or own any request. */
export interface CampaignWorkItemBlocker {
  reason: string;
  responsibleActor: CampaignResponsibleActor;
  /** Optional link to the existing Request this blocker waits on. */
  requestOccurrenceId?: string;
  recordedAt: number;
  recordedBySessionId: string | null;
}

/** v275 (#4070): the Orchestrator's record that the agent work on an item is done and its next step
 * belongs to `responsibleActor`. Only a `human` or `external` handoff lets a campaign finish, as
 * `complete_needs_cleanup` listing it under `cleanup` (v297, #4146; `complete_with_handoffs` from
 * older control planes); one to `orchestrator` or `child` still blocks it. Assigning the item
 * again clears it. It describes; it never closes an issue, merges, or publishes. */
export interface CampaignWorkItemHandoff {
  responsibleActor: CampaignResponsibleActor;
  reason: string;
  nextAction: string;
  recordedAt: number;
  recordedBySessionId: string | null;
}

/** Stages the Orchestrator reports. They are claims with a source and time, not observations,
 * and none of them changes the primary state: `merged` does not mean `delivered`. */
export const CAMPAIGN_REPORTED_STAGES = [
  "implementing",
  "in_review",
  "awaiting_checks",
  "awaiting_approval",
  "merge_queued",
  "merged",
  "cleanup",
] as const;
export type CampaignReportedStageKind = typeof CAMPAIGN_REPORTED_STAGES[number];

export interface CampaignReportedStage {
  stage: CampaignReportedStageKind;
  note: string | null;
  pullRequests: CampaignPullRequestRef[];
  /** The reporting Orchestrator (root or nested); null once that session is deleted. */
  sourceSessionId: string | null;
  reportedAt: number;
}

/* ------------------------------ Observed facts ------------------------------ */

export type CampaignObservationUnavailableReason =
  /** This control plane does not collect the fact (feature or delivery slice absent). */
  | "not_collected"
  /** The session the fact belongs to was deleted; its snapshot remains on the attempt. */
  | "session_deleted"
  /** The reader may access the campaign but not the runner whose `gh` login read the fact. */
  | "not_authorized"
  /** Forge observation (slice 8): nothing has been read for this pull request yet. */
  | "not_observed"
  /** The runner hosting the campaign is disconnected, so nothing can be read now. */
  | "runner_disconnected"
  /** The runner hosting the campaign predates forge observation (`campaignForgeStatus`). */
  | "runner_unsupported"
  /** The runner has no `gh` executable. */
  | "forge_cli_missing"
  /** `gh` is not signed in to github.com, or GitHub refused its credentials. */
  | "forge_unauthenticated"
  /** GitHub could not be reached (offline, DNS, proxy, or timeout). */
  | "forge_unreachable"
  /** The repository is not a GitHub repository this runner can observe (GitHub only), or the
   * campaign's repository is not runner-local. */
  | "forge_unsupported"
  /** The repository or pull request does not exist, or the runner's `gh` login cannot see it. */
  | "forge_not_found"
  /** GitHub's API rate limit for the runner's `gh` login is exhausted. */
  | "forge_rate_limited"
  /** Any other failure; never surfaced as raw `gh` output. */
  | "forge_error";

/** A server-observed fact. `stale` keeps the last value with its age; `unavailable` never implies
 * a passing or otherwise favourable value. */
export type CampaignObservedFact<T> =
  | { availability: "fresh"; value: T; observedAt: number }
  | { availability: "stale"; value: T; observedAt: number }
  | {
    availability: "unavailable";
    reason: CampaignObservationUnavailableReason;
    /** Last value seen before the fact became unavailable, if any. Display only. */
    lastValue?: T;
    lastObservedAt?: number;
  };

export interface CampaignObservedSessionStatus {
  sessionId: string;
  status: SessionStatus;
  archived: boolean;
  /** The session is held from starting its next turn (existing #1650 holds). */
  held: boolean;
  /** Unresolved workflow decisions or provider requests on the session. */
  pendingRequests: number;
}

/** Worktree cleanup of an attempt's session, in the existing campaign cleanup vocabulary
 * (`OrchestratorCampaignProjection.cleanupWorktrees`), plus `retired` once nothing is held. */
export interface CampaignObservedCleanup {
  sessionId: string;
  worktrees: Array<{
    path: string;
    status: "pending" | "deferred" | "refused" | "retired";
    reason: string | null;
  }>;
}

/** A check rollup. `none`: no check reported (for required checks this is GitHub's ambiguous "no
 * required checks reported", which is never passing). `unknown`: GitHub returned more checks than
 * one bounded read covers and none of those seen failed, so the rollup cannot be proven. */
export interface CampaignForgeCheckRollup {
  state: "passing" | "failing" | "pending" | "none" | "unknown";
  passing: number;
  failing: number;
  pending: number;
}

/** GitHub's merge-queue entry states, lower-cased. `unknown` is a state this server does not know. */
export type CampaignForgeMergeQueueState =
  "queued" | "awaiting_checks" | "mergeable" | "unmergeable" | "locked" | "unknown";

/** Slice 8: GitHub pull-request observation read on a runner through its existing `gh` login.
 * Status data only: no token, account, or raw `gh` output crosses. */
export interface CampaignForgePullRequestObservation {
  /** Absent on a GitHub observation, which predates the GitLab variant (#3600). */
  forge?: undefined;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headSha: string;
  baseRef: string;
  reviewDecision: "approved" | "changes_requested" | "review_required" | "none";
  /** Every check on the head commit, from GitHub's own rollup state. */
  checks: CampaignForgeCheckRollup;
  /** Only the checks the base branch's rules require for this pull request. */
  requiredChecks: CampaignForgeCheckRollup;
  /** Whether the bounded check read included all reported contexts. Even a complete read can
   * miss required checks that have yet to report. Older runners omit this. */
  checkContextsComplete?: boolean;
  /** The pull request's merge-queue entry, or null when it is not queued. */
  mergeQueue: { state: CampaignForgeMergeQueueState; position: number | null } | null;
  mergeCommitSha: string | null;
  /** When the forge says it merged, in epoch milliseconds. Also bounds external merge settlement.
   * Absent while unmerged, from older runners, and from a fact stored before they reported it. */
  mergedAt?: number;
  /** v275: the repository's default branch. Absent from older runners, which cannot prove that a
   * merge landed on it. */
  defaultBranch?: string;
  /** v284 (#4067): the pull request's head branch and its current tip, `null` once the branch is
   * deleted. Reported only for a branch in the pull request's own repository whose name Git
   * accepts; absent from older runners and for a fork's branch. */
  headBranch?: { name: string; tipSha: string | null };
  /** v284 (#4067): whether the head branch lives in another repository (a fork), which merged-branch
   * cleanup does not track. Absent from older runners; a merged pull request that is not known to
   * be a fork and has no usable `headBranch` stays pending cleanup rather than being skipped. */
  crossRepository?: boolean;
}

/** A GitLab pipeline status, collapsed: `pending` covers created, waiting_for_resource, preparing,
 * pending, and scheduled; `unknown` is a status this server does not know. Only `success` passes. */
export type CampaignGitLabPipelineStatus =
  "success" | "failed" | "running" | "pending" | "canceled" | "skipped" | "manual" | "unknown";

/** A merge-train car's status as GitLab reports it; `unknown` is one this server does not know. */
export type CampaignGitLabMergeTrainStatus =
  "idle" | "stale" | "fresh" | "merging" | "merged" | "skip_merged" | "unknown";

/** #3600: a GitLab merge request read on a runner through its existing `glab` login, in GitLab's
 * own terms rather than GitHub's. Status data only: no token, account, or raw `glab` output. */
export interface CampaignForgeGitLabMergeRequestObservation {
  forge: "gitlab";
  /** GitLab's `locked` (a merge in progress) reads `open`. */
  state: "open" | "closed" | "merged";
  draft: boolean;
  headSha: string;
  /** The target branch. */
  baseRef: string;
  /** `approved`: the project's approval rules are satisfied (with `approvedBy` 0 when none are
   * required). `left` is null when GitLab does not report it. */
  approvals: { approved: boolean; approvedBy: number; left: number | null };
  /** The merge request's head pipeline (its merged-results pipeline where the project runs them),
   * or null when it has none. */
  pipeline: { id: number; status: CampaignGitLabPipelineStatus } | null;
  /** The merge request's merge-train car, or null when it is not on a train. `position` counts
   * from 1 and is null when the train could not be read far enough. */
  mergeTrain: { status: CampaignGitLabMergeTrainStatus; position: number | null } | null;
  /** The merge commit, or the squash commit of a squash merge without one. */
  mergeCommitSha: string | null;
  /** See `CampaignForgePullRequestObservation.mergedAt`. */
  mergedAt?: number;
  /** The merged request's address as GitLab states it, which is the same however the host was
   * written to reach it (#1450). Absent while unmerged and from older runners. */
  webUrl?: string;
}

/** A pull request or merge request observation. A GitHub one carries no `forge`, as before #3600. */
export type CampaignForgeChangeRequestObservation =
  CampaignForgePullRequestObservation | CampaignForgeGitLabMergeRequestObservation;

/** Slice 8 bounds and timings, documented in docs/campaign-work-ledger.md "Forge Status". */
export const CAMPAIGN_FORGE_OBSERVATION = {
  /** A fresh observation becomes `stale` once it is this old. */
  staleAfterMs: 10 * 60_000,
  /** An unfinished item's pull requests are re-read in the background at most this often. */
  backgroundIntervalMs: 5 * 60_000,
  /** How often the background pass looks for due pull requests. */
  backgroundTickMs: 60_000,
  /** Pull requests one background pass reads, across every campaign. */
  backgroundRefsPerTick: 32,
  /** One pull request is read at most once in this window, on demand or not; a repeat is coalesced. */
  minIntervalMs: 30_000,
  /** Pull requests one runner request reads (one GraphQL call). */
  refsPerRequest: 16,
  /** Runner requests in flight across the control plane. */
  concurrentRequests: 2,
  /** How long the control plane waits for one runner request. */
  requestTimeoutMs: 45_000,
} as const;

/** `POST /api/sessions/:id/campaign/work-items/:itemId/forge-refresh` (slice 8): reads the item's
 * pull requests now, subject to the rate limit, and returns their facts afterwards. */
export interface CampaignForgeRefreshResponse {
  revision: number;
  pullRequests: Array<{ ref: CampaignPullRequestRef; fact: CampaignObservedFact<CampaignForgeChangeRequestObservation> }>;
}

/* ------------------------------ Attempts and verification ------------------------------ */

/** `delivered`: closed by a delivered work-item verification. `reassigned`: the session was
 * assigned to a different item. `superseded`: the item was assigned to a different session.
 * `abandoned`/`failed`: closed explicitly by the Orchestrator, or `abandoned` when the item was
 * cancelled or removed from scope. */
export type CampaignAttemptEndReason = "delivered" | "reassigned" | "superseded" | "abandoned" | "failed";

/** Position in the session's event history when an attempt boundary was recorded. Usage and
 * status attribution (slice 6) compare against it; null components were unknown at the time. */
export interface CampaignAttemptBoundary {
  eventEpoch: number | null;
  runnerHistoryEpoch: number | null;
  seq: number | null;
}

/** Copied at assignment so history survives the child's archive or deletion. */
export interface CampaignAttemptSessionSnapshot {
  title: string | null;
  harness: AgentHarnessIdentity | null;
  agentName: string | null;
  model: string | null;
  effort: string | null;
}

/** One work item executed by one session. A session has at most one open attempt. */
export interface CampaignAttempt {
  id: string;
  workItemId: string;
  /** 1-based order of this attempt within its work item. */
  ordinal: number;
  /** Null after the child session is deleted; `session` keeps its snapshot. */
  sessionId: string | null;
  session: CampaignAttemptSessionSnapshot;
  assignedBySessionId: string | null;
  startedAt: number;
  start: CampaignAttemptBoundary;
  endedAt: number | null;
  end: CampaignAttemptBoundary | null;
  endReason: CampaignAttemptEndReason | null;
  endNote: string | null;
}

export type CampaignWorkItemVerificationOutcome = "delivered" | "incomplete";

/** Delivery proof for one work item and attempt. Unlike session-level child verification, a later
 * execution of the same child does not invalidate it. */
export interface CampaignWorkItemVerification {
  id: string;
  workItemId: string;
  attemptId: string;
  childSessionId: string | null;
  outcome: CampaignWorkItemVerificationOutcome;
  report: {
    seq: number;
    eventEpoch: number | null;
    digest: string | null;
    ts: number | null;
  };
  /** The verifying Orchestrator, which may be nested; null once it is deleted. */
  verifiedBySessionId: string | null;
  verifiedAt: number;
}

/** v275 (#4070): delivery the controlling Orchestrator recorded from evidence the control plane
 * checked itself: pull requests the forge reported merged into the repository's default branch, a
 * campaign child's exact completed report inside its attempt on the item, or both. A report also
 * adds an ordinary delivered verification of that attempt. It holds until the item is assigned
 * again. */
export interface CampaignWorkItemRecordedDelivery {
  id: string;
  workItemId: string;
  pullRequests: Array<CampaignPullRequestRef & { mergeCommitSha: string; baseRef: string }>;
  report: { childSessionId: string | null; attemptId: string; seq: number } | null;
  note: string | null;
  recordedBySessionId: string | null;
  recordedAt: number;
}

/* ------------------------------ Recommendations ------------------------------ */

export type CampaignRecommendationDisposition =
  | "awaiting_adjudication"
  | "accepted"
  | "rejected"
  | "deferred"
  | "duplicate";

/** A record of whether an issue still needs to be published. It is never a publication grant:
 * `follow_up_issue_publication` remains a separate typed decision. */
export type CampaignRecommendationPublication = "not_required" | "awaiting_publication" | "published";

/** Extends an existing follow-up row; `id` is that row's id. */
export interface CampaignRecommendation {
  id: string;
  repository: string;
  title: string;
  recommendationKey?: string;
  /** Null once the origin session is deleted (origin history is preserved). */
  originSessionId: string | null;
  originWorkItemIds: string[];
  /** Server deduplication target when the normalized repository/title already existed. */
  duplicateOfId: string | null;
  disposition: CampaignRecommendationDisposition;
  dispositionReason: string | null;
  adjudicatedAt: number | null;
  adjudicatedBySessionId: string | null;
  publication: CampaignRecommendationPublication;
  resultingIssue: CampaignIssueRef | null;
  resultingWorkItemId: string | null;
  createdAt: number;
}

/* ------------------------------ Time and cost ------------------------------ */

export type CampaignMetricGapReason =
  /** This control plane does not record the measurement (feature or delivery slice absent). */
  | "not_collected"
  /** The interval predates recording, or its history was lost. */
  | "history_unavailable"
  /** Nothing has happened to measure yet (for example, no attempt has started). */
  | "not_started"
  /** Some usage could not be priced; the value is a lower bound. */
  | "unpriced_usage"
  /** The requesting principal may not see cost under the existing session-cost rule. */
  | "not_authorized";

/** A measurement with explicit availability. A known zero is `{ availability: "known", value: 0 }`;
 * missing data is `unavailable`, never 0. `partial` values are lower bounds. */
export type CampaignMetric<T> =
  | { availability: "known"; value: T }
  | { availability: "partial"; value: T; reason: CampaignMetricGapReason }
  | { availability: "unavailable"; reason: CampaignMetricGapReason };

export interface CampaignCostValue {
  usd: number;
  /** Existing provenance: provider-reported, rate-table priced, or partially unpriced. The weakest
   * provenance among the summed records wins. */
  source: UsageCostSource;
  unpricedRecords: number;
  /** Usage records summed. `0` is a known zero (nothing was used), and `source` then carries no
   * provenance. Omitted by peers that predate the field. */
  records?: number;
}

/** Slice 6. Each usage record is counted once across the three buckets. */
export interface CampaignCostSummary {
  total: CampaignMetric<CampaignCostValue>;
  workItems: CampaignMetric<CampaignCostValue>;
  /** Root and nested Orchestrator usage outside any attempt. */
  coordination: CampaignMetric<CampaignCostValue>;
  /** Campaign usage recorded while no attempt was open on a non-coordinating session. */
  unattributed: CampaignMetric<CampaignCostValue>;
  /** Earliest time from which attribution was recorded; earlier usage is not split. */
  attributedSince: number | null;
  /** Claude turns in these buckets that billed their conversation's running total (#4069), so the
   * cost may be overstated. Absent when there are none, or from older planes. */
  runningTotalClaudeRecords?: number;
}

/** Wall-clock bounds. Elapsed is `(endedAt ?? now) - startedAt`, computed by the reader. */
export interface CampaignElapsed {
  startedAt: number | null;
  endedAt: number | null;
}

/** Slice 6. Durations in milliseconds over documented status intervals. */
export interface CampaignWorkItemTimes {
  /** First attempt start to delivery verification, including intervening waits. */
  elapsed: CampaignElapsed;
  queue: CampaignMetric<number>;
  waiting: CampaignMetric<number>;
  active: CampaignMetric<number>;
  /** Server time the open-ended intervals were measured to. */
  asOf: number;
}

/* ------------------------------ Read API ------------------------------ */

export type CampaignPlanState = "recorded" | "partial" | "not_recorded";

/** Lightweight campaign summary carried on `OrchestratorCampaignProjection.work` (slice 5). Every
 * ledger mutation increments `revision` once and re-sends the root session; reads never do. */
export interface CampaignWorkSummary {
  revision: number;
  planState: CampaignPlanState;
  coverage: {
    /** Campaign children with no attempt on any work item. */
    untrackedChildren: number;
    /** The campaign has history from before the ledger existed; earlier facts may be missing. */
    predatesLedger: boolean;
  };
  counts: {
    /** Items whose commitment is `committed`, delivered or not. */
    committed: number;
    delivered: number;
    /** Committed items by origin. */
    original: number;
    followUp: number;
    cancelled: number;
    removed: number;
    byState: Record<CampaignWorkItemPrimaryState, number>;
  };
  recommendations: Record<CampaignRecommendationDisposition, number>;
  obligations: {
    /** Open attempts whose session is idle or completed without a delivered verification. */
    verification: number;
    adjudication: number;
    publication: number;
    /** Existing campaign worktree cleanup still pending. */
    cleanup: number;
  };
  /** Root creation to verified campaign completion. Never a sum of item durations. */
  elapsed: CampaignElapsed;
  /** Slice 6. Omitted means not collected; see `CampaignCostSummary` for per-bucket gaps. */
  cost?: CampaignCostSummary;
}

/** `GET /api/sessions/:id/campaign/summary` (slice 5): the summary of the root campaign `:id`
 * resolves to, with cost hidden per the session-cost rule. */
export interface CampaignWorkSummaryResponse {
  campaignSessionId: string;
  summary: CampaignWorkSummary;
}

/** `SessionView.campaignMembership` for campaign descendants (slice 5). */
export interface CampaignMembershipView {
  /** The root campaign session. */
  campaignSessionId: string;
  currentWorkItemId: string | null;
  currentAttemptId: string | null;
}

export interface CampaignWorkItemSummary {
  id: string;
  key: string;
  title: string | null;
  issue: CampaignIssueRef | null;
  origin: CampaignWorkItemOrigin;
  /** 0 for original scope; one more than the highest origin item for an accepted follow-up, or 1
   * when its recommendation names no origin item. */
  generation: number;
  primaryState: CampaignWorkItemPrimaryState;
  stateCauses: CampaignWorkItemStateCause[];
  commitment: CampaignWorkItemCommitmentState;
  dispatchState: CampaignWorkItemDispatchState;
  queuePosition: number | null;
  currentAttempt: {
    id: string;
    sessionId: string | null;
    sessionTitle: string | null;
  } | null;
  attemptCount: number;
  stage: CampaignReportedStage | null;
  blocker: CampaignWorkItemBlocker | null;
  /** v275 (#4070). Omitted by older control planes. */
  handoff?: CampaignWorkItemHandoff | null;
  /** #4120: the repository the item works in, lower-cased: where its latest attempt's child is
   * placed, else the repository of the first pull request it names, else its issue's. Null when
   * none is known. Omitted by older control planes. */
  repository?: string | null;
  /** #4120: its prerequisites in other repositories, in dependency order. Omitted by older control
   * planes and when there are none. */
  mergeDependencies?: CampaignMergeDependencyView[];
  createdAt: number;
  updatedAt: number;
  /** Last ledger or observed-status change; drives the `activity` sort. */
  activityAt: number;
  elapsed: CampaignElapsed;
  /** Slice 6. Omitted means not collected. */
  cost?: CampaignMetric<CampaignCostValue>;
}

export interface CampaignWorkItemDetail extends CampaignWorkItemSummary {
  dependsOn: Array<{ id: string; key: string; title: string | null; primaryState: CampaignWorkItemPrimaryState }>;
  dependents: string[];
  nextAction: string | null;
  commitmentRecord: CampaignWorkItemCommitment;
  attempts: CampaignAttempt[];
  verifications: CampaignWorkItemVerification[];
  /** v275 (#4070): recorded deliveries, oldest first. Omitted by older control planes. */
  deliveries?: CampaignWorkItemRecordedDelivery[];
  /** The recommendation this item was accepted from, if any. */
  sourceRecommendation: CampaignRecommendation | null;
  /** Recommendations naming this item as an origin. */
  recommendations: CampaignRecommendation[];
  observed: {
    session?: CampaignObservedFact<CampaignObservedSessionStatus>;
    /** Slice 5. Worktree cleanup of the latest attempt's session. Omitted means not collected. */
    cleanup?: CampaignObservedFact<CampaignObservedCleanup>;
    /** Slice 8. One entry per pull request the item's reported stage names, in that order (empty
     * when it names none). Omitted means not collected. */
    pullRequests?: Array<{
      ref: CampaignPullRequestRef;
      fact: CampaignObservedFact<CampaignForgeChangeRequestObservation>;
    }>;
  };
  /** Slice 6. Omitted means not collected. */
  times?: CampaignWorkItemTimes;
  /** Slice 6. Cost per attempt, in attempt order. Omitted means not collected. */
  attemptCosts?: Array<{ attemptId: string; cost: CampaignMetric<CampaignCostValue> }>;
}

export type CampaignWorkItemStateFilter = CampaignWorkItemPrimaryState | "unfinished" | "finished" | "all";
export type CampaignWorkItemSort = "queue" | "activity" | "elapsed" | "cost";

/** `GET /api/sessions/:id/campaign/work-items` query. The default state filter is `unfinished`
 * and the default sort is `queue`. */
export interface CampaignWorkItemsQuery {
  cursor?: string;
  limit?: number;
  origin?: CampaignWorkItemOrigin;
  state?: CampaignWorkItemStateFilter;
  sort?: CampaignWorkItemSort;
  /** #4120: only items whose `repository` is this one (compared case-insensitively). */
  repository?: string;
}

/** #4120: one repository's work-item counts, for Campaign Status's group headers. */
export interface CampaignWorkRepositoryCounts {
  /** Lower-cased, or null for items whose repository is unknown. */
  repository: string | null;
  /** Items recorded for it, by derived state, whatever the list's filters. */
  byState: Record<CampaignWorkItemPrimaryState, number>;
  total: number;
}

export interface CampaignWorkItemsPage {
  revision: number;
  items: CampaignWorkItemSummary[];
  /** Opaque, bound to the filter, sort, and revision. A stale cursor is refused with 409. */
  nextCursor: string | null;
  /** Items matching the filter at this revision. */
  total: number;
  /** #4120: every repository the campaign's items work in, in the order its first item was recorded,
   * with an unknown repository last. Omitted by older control planes. */
  repositories?: CampaignWorkRepositoryCounts[];
}

/** Error code returned with HTTP 409 when a cursor was minted at an older revision. */
export const CAMPAIGN_WORK_REVISION_CHANGED = "revision_changed" as const;

export interface CampaignWorkRevisionChangedError {
  error: string;
  code: typeof CAMPAIGN_WORK_REVISION_CHANGED;
  revision: number;
}

export type CampaignRecommendationDispositionFilter = CampaignRecommendationDisposition | "all";

/** Slice 5: `GET /api/sessions/:id/campaign/recommendations?cursor&limit&disposition`. The default
 * filter is `all`; order is awaiting adjudication first, then newest first. The cursor follows the
 * work-items page rules, including `revision_changed`. */
export interface CampaignRecommendationsQuery {
  cursor?: string;
  limit?: number;
  disposition?: CampaignRecommendationDispositionFilter;
}

export interface CampaignRecommendationsPage {
  revision: number;
  items: CampaignRecommendation[];
  nextCursor: string | null;
  total: number;
}

export interface CampaignWorkItemDetailResponse {
  revision: number;
  item: CampaignWorkItemDetail;
}

/* ------------------------------ Orchestrator operations ------------------------------ */

export interface CampaignPlanItemInput {
  /** Stable, Orchestrator-chosen identity for idempotent upsert, such as
   * `picoduck/wollipog#2417` or `plan:read-api`. */
  key: string;
  title?: string;
  issue?: CampaignIssueRef | null;
  /** Defaults to `original`. Follow-up items normally come from adjudication instead. */
  origin?: CampaignWorkItemOrigin;
  dispatchState?: CampaignWorkItemDispatchState;
  queuePosition?: number | null;
  /** Keys of items in this call or already in the ledger. */
  dependsOnKeys?: string[];
}

/** `record_campaign_plan`. Upserts by key: supplied fields replace, omitted fields are unchanged.
 * It never changes commitment, attempts, or verification. */
export interface RecordCampaignPlanRequest {
  items: CampaignPlanItemInput[];
  /** Immutable closure relationships, recorded by the root before the first dispatch.
   * Keys must name items in this call or already in this campaign. */
  fixedBy?: Array<{ issue: CampaignIssueRef; workItemKeys: string[] }>;
  /** True when the ledger now lists the campaign's whole original scope. */
  planComplete: boolean;
}

export interface RecordCampaignPlanResponse {
  revision: number;
  planState: CampaignPlanState;
  items: Array<{ key: string; workItemId: string; created: boolean }>;
}

/** `update_campaign_work_item`. Omitted fields are unchanged; `null` clears. */
export interface UpdateCampaignWorkItemRequest {
  workItemId: string;
  title?: string | null;
  issue?: CampaignIssueRef | null;
  dispatchState?: CampaignWorkItemDispatchState;
  queuePosition?: number | null;
  dependsOn?: string[];
  commitment?: { state: CampaignWorkItemCommitmentState; reason?: string };
  stage?: { stage: CampaignReportedStageKind; note?: string; pullRequests?: CampaignPullRequestRef[] } | null;
  blocker?: { reason: string; responsibleActor: CampaignResponsibleActor; requestOccurrenceId?: string } | null;
  nextAction?: string | null;
  /** v275 (#4070): hand the item's next step to someone; `null` withdraws the handoff. */
  handoff?: { responsibleActor: CampaignResponsibleActor; reason: string; nextAction: string } | null;
  /** Closes the item's open attempt without delivery. */
  endAttempt?: { reason: "abandoned" | "failed"; note?: string };
}

/** v275 `record_campaign_work_item_delivery` (#4070), root or nested Orchestrator only. Needs
 * `pullRequests`, `report`, or both; every one given is checked:
 * - each pull request must be in the campaign's repository, named by the item's reported stage, and
 *   read from the forge now as merged into the repository's default branch;
 * - the report must be the exact completed top-level response of a campaign child, inside that
 *   child's attempt on this item, including one closed as `reassigned` or `superseded`.
 * It inspects no worktree, and never closes an issue, merges, or publishes. */
export interface RecordCampaignWorkItemDeliveryRequest {
  workItemId: string;
  pullRequests?: CampaignPullRequestRef[];
  report?: { childSessionId: string; reportEventSeq: number };
  note?: string;
}

export interface RecordCampaignWorkItemDeliveryResponse {
  revision: number;
  delivery: CampaignWorkItemRecordedDelivery;
  item: CampaignWorkItemDetail;
}

export interface CampaignWorkItemMutationResponse {
  revision: number;
  item: CampaignWorkItemDetail;
}

/** `assign_campaign_work_item`. The child must be a descendant of the campaign. Opens a new
 * attempt; the session's other open attempt closes as `reassigned` and the item's other open
 * attempt closes as `superseded`. Repeating an assignment that is already open is a no-op. */
export interface AssignCampaignWorkItemRequest {
  workItemId: string;
  childSessionId: string;
}

export interface AssignCampaignWorkItemResponse {
  revision: number;
  attempt: CampaignAttempt;
  closedAttempts: Array<{ id: string; workItemId: string; endReason: CampaignAttemptEndReason }>;
  /** False when the identical attempt was already open. */
  created: boolean;
}

/** Optional addition to `VerifyOrchestratorChildRequest`. Records a work-item verification
 * against the child's open attempt on that item; `delivered` closes the attempt. */
export interface VerifyCampaignWorkItemInput {
  id: string;
  outcome: CampaignWorkItemVerificationOutcome;
}

/** `adjudicate_campaign_recommendation`. Re-adjudication replaces the previous disposition. */
export interface AdjudicateCampaignRecommendationRequest {
  recommendationId: string;
  disposition: Exclude<CampaignRecommendationDisposition, "awaiting_adjudication">;
  reason: string;
  /** For `accepted`: the follow-up work item to create or link. For `duplicate`: an existing
   * item this recommendation duplicates. */
  resultingWorkItemKey?: string;
  resultingIssue?: CampaignIssueRef;
  /** Accepted work that needs no published issue. Defaults to `awaiting_publication` until an
   * issue is recorded. */
  publicationRequired?: boolean;
}

export interface AdjudicateCampaignRecommendationResponse {
  revision: number;
  recommendation: CampaignRecommendation;
  workItem: CampaignWorkItemSummary | null;
}

/** `get_campaign_work_items`: the Orchestrator's own paginated read. */
export interface GetCampaignWorkItemsRequest extends CampaignWorkItemsQuery {
  /** Return one item's detail instead of a page. */
  workItemId?: string;
  /** Include recommendations, awaiting adjudication first (bounded by `limit`). */
  includeRecommendations?: boolean;
}

export interface GetCampaignWorkItemsResponse {
  summary: CampaignWorkSummary;
  page?: CampaignWorkItemsPage;
  item?: CampaignWorkItemDetail;
  recommendations?: CampaignRecommendation[];
}
