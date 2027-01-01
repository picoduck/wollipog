export * from "./assistant-connections.js";
export * from "./assistant-threads.js";
export * from "./owner-resource-presentation.js";
export type {OrphanedSkillCopy, OrphanedSkillCopyRef} from "./orphaned-skill-copies.js";
export * from "./shared-predicates.js";
export * from "./provider-command-home-write-separation.js";
import type { ProviderCommandHomeWriteSeparation } from "./provider-command-home-write-separation.js";
export * from "./provider-account-selection.js";
export * from "./provider-readiness.js";
export * from "./managed-profile-directory-diagnostic.js";
import type { ManagedProfileDirectoryDiagnostic } from "./managed-profile-directory-diagnostic.js";
import { isProviderHomeRecoveryCause, PROVIDER_HOME_RECOVERY_CAUSE_CODES, type ProviderHomeRecoveryCause, type ProviderHomeBlockingProcess } from "./provider-home-recovery.js";
import { DEFAULT_ORCHESTRATOR_REVIEW_POLICY, type OrchestratorReviewPolicy } from "./orchestrator-review-policy.js";
export * from "./orchestrator-review-policy.js";
export * from "./orchestrator-child-selection.js";
export * from "./provider-home-recovery.js";
export * from "./worktree-dirty-paths.js";
export * from "./worktree-retirement.js";
import type { CampaignWorktreeRetirementState } from "./worktree-retirement.js";
export * from "./fuzzy-path-match.js";
export * from "./forge-merge-queue.js";
import type { ForgeMergeQueueFacts } from "./forge-merge-queue.js";
export * from "./forge-merge.js";
import type { GitMergeReadinessInfo, GitMergeResultInfo, PullRequestMergeMode } from "./forge-merge.js";
export * from "./review-settings.js";
export * from "./dictation.js";
import { PACED_VIDEO_REVIEW_MIN_PROTOCOL, type DelegatedVideoEvidenceReference } from "./paced-video-review.js";
/**
 * Shared protocol types for Wollipog.
 *
 * Boundaries (see project brief):
 *   UI  <-> Control Plane : HTTP (commands) + WebSocket (live stream)
 *   Control Plane <-> Runner : WebSocket (commands down, events up)
 *   Runner <-> Agent : provider transport (ACP v1 stdio, Claude CLI stream JSON,
 *                      Codex app-server/exec, or Pi RPC), translated inside the runner
 *
 * The runner owns every provider client and converts ACP `session/update`, Claude stream JSON,
 * and Codex app-server/exec events into the normalized `SessionEventPayload` union below, so the
 * control plane and UI never need to know provider wire shapes.
 */

// PROTOCOL_VERSION and its version history live in ./protocol-version.ts (#975). Claim a new
// version there, under its own slot anchor; this file only re-exports it.
export * from "./remote-administration.js";
export { PROTOCOL_VERSION } from "./protocol-version.js";

export * from "./campaign-authority.js";
export * from "./decision-questions.js";
export * from "./workflow-decision-owner-rule.js";
export * from "./owner-question.js";
export * from "./scope-proposal.js";
export * from "./closing-references.js";
export * from "./gitlab-closing-references.js";
export * from "./issue-closure-refusal.js";
import type { GithubIssueClosureRefusal, GithubIssueClosureRefusalReason } from "./issue-closure-refusal.js";
export * from "./issue-closure-delivery-gap.js";
export * from "./issue-closure-excluded-children.js";
import type { IssueClosureExcludedChild } from "./issue-closure-excluded-children.js";
import type { DeliveryVerificationFailure, IssueClosureDeliveryGap, IssueClosureEpicMembers } from "./issue-closure-delivery-gap.js";
export * from "./campaign-issue-publication.js";
export * from "./decision-text.js";
export * from "./signed-url.js";
export * from "./campaign-evidence-authority.js";
export * from "./delegated-image-review.js";
export * from "./campaign-budget.js";
export * from "./campaign-review-job.js";
export * from "./session-review-job.js";
export * from "./review-session.js";
export * from "./pull-request-watch.js";
export * from "./session-waits.js";
export * from "./workspace-removal.js";
export * from "./antigravity-setup.js";
export * from "./managed-worktree-agents.js";
export * from "./forge-decision-action.js";
export * from "./campaign-command.js";
export * from "./release-decision.js";
export * from "./merge-closure-watch.js";
export * from "./campaign-activity.js";
export * from "./review-retirement.js";
export * from "./video-review-settings.js";
export * from "./review-contract.js";
export * from "./review-run.js";
export * from "./rate-priced-usage.js";
export * from "./campaign-recovery.js";
import { CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL } from "./project-location-inspection.js";
export * from "./project-location-inspection.js";
import type { CampaignAuthorityOperation, CampaignControl, CampaignRequestSource, CampaignAuthorityEvaluation } from "./campaign-authority.js";
export { CAMPAIGN_LAUNCH_INSPECTION_ERRORS } from "./campaign-control-launch.js";
export type { CampaignLaunchInspectionFailure } from "./campaign-control-launch.js";
export type {
  CampaignLaunchProposal, FullControlLaunchRequest, FullControlLaunchOverrides, FullControlEnableRequest, PreparedCampaignLaunch,
  CampaignLaunchInspectionMessage, CampaignLaunchInspectionCancelMessage, CampaignLaunchInspectionResult,
  CampaignLaunchPreflight, CampaignLaunchCapability, CampaignLaunchCapabilityId, CampaignLaunchSummary, CampaignLaunchDisclosure,
} from "./campaign-control-launch.js";
export {
  CAMPAIGN_EVIDENCE_RETENTION_DISCLOSURE, CAMPAIGN_EVIDENCE_PROVIDER_DISCLOSURE_REVISION,
  CAMPAIGN_SESSION_ARTIFACT_DISCLOSURE_REVISION, campaignSessionArtifactDestinationId, FULL_CONTROL_FIRST_MESSAGE_OBJECTIVE,
  campaignLaunchDisclosure, validCampaignLaunchDisclosure,
} from "./campaign-control-launch.js";
export const SESSION_SUMMARY_UI_PROTOCOL = 212;
export const SESSION_UPSERT_BACKGROUND_REUSE_UI_PROTOCOL = 411;
export const SKILL_REPORT_REQUEST_LIFETIME_MS = 30_000;
export const MAX_SKILL_REPORT_REQUESTS = 64;
export { boundedIssueNumbers, campaignIssueForgeUrl, epicChecklistMembers, normalizeCampaignIssueScopeSnapshot, validIssueAdmission, validIssueLineage,
  CAMPAIGN_ISSUE_SCOPE_MAX, canonicalCampaignIssues, campaignScopeIssues, campaignScopeNumbers, campaignScopeHolds, campaignScopeWithIssues,
  campaignScopeForRepository, campaignScopeChangeGroups, campaignScopeChangeResult, campaignScopeChangeBefore } from "./campaign-issue-scope.js";
export const UNIVERSAL_QUESTION_TEXT_MIN_PROTOCOL = 202;

export type ArtifactUploadPreference = "manual" | "wollipog_automatic" | "external_hosting";
export interface ArtifactUploadSettingsView { preference: ArtifactUploadPreference }

/** Agent Questions (#5197): how Wollipog tells a session's agent to ask the user a question.
 * `structured` (the default) names the harness's structured question tool, `text` directs questions
 * to chat, and `none` adds no question guidance. */
export type AgentQuestionPreference = "structured" | "text" | "none";
export const AGENT_QUESTION_PREFERENCES: readonly AgentQuestionPreference[] = ["structured", "text", "none"];
export const DEFAULT_AGENT_QUESTION_PREFERENCE: AgentQuestionPreference = "structured";
export function isAgentQuestionPreference(value: unknown): value is AgentQuestionPreference {
  return typeof value === "string" && (AGENT_QUESTION_PREFERENCES as readonly string[]).includes(value);
}
export interface AgentQuestionSettingsView { preference: AgentQuestionPreference }

export const PROJECT_MEMORY_MIN_PROTOCOL = 195;
/** Only Claude versions whose directory override we have verified are advertised as supported.
 * Codex native memory combines projects in a database and cannot be shared project by project. */
export function supportsClaudeProjectMemory(version: string | undefined): boolean {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)(?:$|[ +])/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major! > 2 || major === 2 && (minor! > 1 || minor === 1 && patch! >= 284);
}

export type ProjectMemorySharing = "separate" | "shared";
export interface SessionProjectMemory {
  projectId: string | null;
  sharing: ProjectMemorySharing;
}

export const CODEX_COMPLETE_TURN_USAGE_MIN_PROTOCOL = 127;

/**
 * A requested worktree can spend minutes preparing remote and local Git state before it is ready.
 * Keep both budgets below Node fetch's transport deadline, and keep the runner wait below the
 * caller's HTTP deadline so a real runner failure is not masked by a client-side abort.
 */
export const SESSION_WORKTREE_CREATE_RUNNER_TIMEOUT_MS = 4 * 60_000;
export const SESSION_WORKTREE_CREATE_CLIENT_TIMEOUT_MS =
  SESSION_WORKTREE_CREATE_RUNNER_TIMEOUT_MS + 30_000;

/**
 * Session naming deadline chain, innermost first. Preparation (neutral directory, provider
 * authentication, process start) is budgeted separately from generation so its normal variance
 * cannot silently consume the provider's allowance, and every enclosing layer is strictly larger
 * than the layer it supervises so an outer transport can never expire first:
 *
 *   preparation (<= 3s) + generation (>= 12s) = runner budget 15s
 *     -> runner teardown allowance (<= 1s), inside the margin below rather than competing with it
 *       -> control-plane runner request 17s
 *         -> control-plane supervision abort 18s
 *           -> retitle budget 60s in the browser and desktop transports
 *
 * A custom endpoint may be configured up to 30s, so its supervision worst case is 33s — still
 * under the client retitle budget.
 *
 * The total stays bounded: the runner clamps any requested budget to the runner budget below.
 */
export const SESSION_NAMING_PREPARATION_BUDGET_MS = 3_000;
export const SESSION_NAMING_GENERATION_BUDGET_MS = 12_000;
export const SESSION_NAMING_RUNNER_BUDGET_MS =
  SESSION_NAMING_PREPARATION_BUDGET_MS + SESSION_NAMING_GENERATION_BUDGET_MS;
/** After the title is known the runner still tears down its neutral directory and isolation
 * boundary, and a `return` inside `try` does not settle until `finally` completes. A WSL `rm -rf`
 * alone is allowed five seconds, so awaiting teardown unbounded would let housekeeping push a
 * generated title past the control plane's round-trip deadline and report it as a timeout. The
 * runner therefore waits only this long for teardown and lets an overrun finish detached. */
export const SESSION_NAMING_CLEANUP_BUDGET_MS = 1_000;
/** Extra time the control plane waits on the runner round trip beyond the runner's own budget.
 * Must exceed the cleanup budget, or teardown can still outlast the deadline it sits inside. */
export const SESSION_NAMING_TRANSPORT_MARGIN_MS = SESSION_NAMING_CLEANUP_BUDGET_MS + 1_000;
/** Extra time the control plane's own abort timer allows beyond that runner request deadline. */
export const SESSION_NAMING_SUPERVISION_MARGIN_MS = SESSION_NAMING_TRANSPORT_MARGIN_MS + 1_000;
export { buildConversationHandoff, handoffDestinationError, inPlaceHandoffTurns } from "./conversation-handoff.js";
export * from "./automation-messages.js";
export * from "./location-switch.js";
export * from "./campaign-repository-addition.js";
export { PROMPT_TITLE_MAX, titleFromPrompt } from "./session-title.js";
export { plainTextPreview } from "./plain-text-preview.js";
export * from "./campaign-work-ledger.js";
export * from "./historical-evidence.js";
export * from "./prompt-suggestion.js";
export {
  SLASH_COMMAND_NAME_CHARACTERS,
  isSlashCommandName,
  isSlashCommandNameCharacter,
} from "./slash-command-name.js";
import type {
  CampaignForgeChangeRequestObservation,
  CampaignForgePullRequestObservation,
  CampaignMembershipView,
  CampaignObservationUnavailableReason,
  CampaignPullRequestRef,
  CampaignRecommendationDisposition,
  CampaignWorkItemVerification,
  CampaignWorkSummary,
  VerifyCampaignWorkItemInput,
} from "./campaign-work-ledger.js";
export type { ConversationHandoffDraft, InPlaceHandoffTurn } from "./conversation-handoff.js";
import { pendingRequests, prioritizedPendingRequests } from "./worker-attention.js";
import { isCampaignHandoffQuestion, isChildQuestionSnapshot, isOwnerQuestionCard, isOwnerQuestionRequest } from "./owner-question.js";
export {
  attentionRequestRank,
  pendingRequests,
  prioritizedPendingRequests,
  addPendingRequest,
  removePendingRequest,
} from "./worker-attention.js";
/** A durable hook approval is abandoned only after its sidecar has stopped heartbeating longer
 * than the runner's complete bounded transport-retry window. Human askTimeout remains separate. */
export const POLICY_HOOK_ABANDONMENT_MS = 30_000;
/** A pending child-creation approval is refreshed only by the agent repeating its identical create
 * call, so the gap it must survive is the agent's own turn-around (model latency, compaction,
 * provider backoff), not a sidecar's transport retry. It gets this longer fence while the parent's
 * turn is still live; once the parent settles, the ordinary POLICY_HOOK_ABANDONMENT_MS fence
 * applies, and stopping, archiving, or losing the parent's runner withdraws it at once. The
 * control plane publishes the value it enforces in `/api/compatibility` as
 * `spawnApprovalAbandonmentMs`; clients read it from there rather than from this constant. */
export const SPAWN_APPROVAL_ABANDONMENT_MS = 600_000;
/** Control-plane request ids for child-creation approvals; tool-call hook ids use `hook_`. */
export const SPAWN_APPROVAL_REQUEST_ID_PREFIX = "spawn_";
/** Maximum number of managed background jobs projected into one SessionView. */
export const MANAGED_BACKGROUND_JOB_VIEW_LIMIT = 128;

/** Version of the UI-facing control-plane HTTP/WebSocket contract. This is intentionally
 * independent of PROTOCOL_VERSION, which negotiates runner capabilities. Remote-instance
 * clients use this value to reject an incompatible control plane before switching context. */
export const CONTROL_PLANE_API_VERSION = 1;

/** Stable service markers accepted during the Wollipog wire-name migration. Current control
 * planes emit Wollipog after the compatibility release; clients still accept the legacy marker. */
export const LEGACY_CONTROL_PLANE_SERVICE = "misko-agent-manager-control-plane" as const;
export const WOLLIPOG_CONTROL_PLANE_SERVICE = "wollipog-control-plane" as const;
export const CONTROL_PLANE_SERVICE = WOLLIPOG_CONTROL_PLANE_SERVICE;
export type ControlPlaneService =
  | typeof LEGACY_CONTROL_PLANE_SERVICE
  | typeof WOLLIPOG_CONTROL_PLANE_SERVICE;

export function isControlPlaneService(value: unknown): value is ControlPlaneService {
  return value === LEGACY_CONTROL_PLANE_SERVICE || value === WOLLIPOG_CONTROL_PLANE_SERVICE;
}

/** HTTP wire identities retained during the Wollipog compatibility window. Current producers use
 * the Wollipog generation while consumers continue accepting both generations. */
export const LEGACY_TRANSCRIPT_SHARE_AUTH_SCHEME = "MAM-Share" as const;
export const WOLLIPOG_TRANSCRIPT_SHARE_AUTH_SCHEME = "Wollipog-Share" as const;
/** Exact session claim paired with a per-session agent-control credential. */
export const WOLLIPOG_AGENT_ACTOR_SESSION_HEADER = "x-wollipog-agent-session" as const;
export const LEGACY_POLICY_HOOK_SESSION_HEADER = "x-mam-hook-session" as const;
export const WOLLIPOG_POLICY_HOOK_SESSION_HEADER = "x-wollipog-hook-session" as const;
export const LEGACY_AUTOMATION_TRIGGER_MEDIA_TYPE = "application/vnd.mam.automation-trigger+json" as const;
export const WOLLIPOG_AUTOMATION_TRIGGER_MEDIA_TYPE = "application/vnd.wollipog.automation-trigger+json" as const;
export const WOLLIPOG_OUTBOUND_EVENT_MEDIA_TYPE = "application/vnd.wollipog.outbound-event+json" as const;
export const LEGACY_AUTOMATION_TRIGGER_HEADERS = {
  timestamp: "x-mam-timestamp",
  nonce: "x-mam-nonce",
  signature: "x-mam-signature",
} as const;
export const WOLLIPOG_AUTOMATION_TRIGGER_HEADERS = {
  timestamp: "x-wollipog-timestamp",
  nonce: "x-wollipog-nonce",
  signature: "x-wollipog-signature",
} as const;

export {
  SERVER_NAME_CONTROL_ERROR, SERVER_NAME_MAX_LENGTH, hasServerNameControlCharacters, normalizeServerName, serverNameError,
  type ServerNameView, type UpdateServerNameRequest,
} from "./server-name.js";

/** Capability identifiers returned by control planes that support saved remote-instance clients. */
export type { RemoteAccessSetup, RemoteAccessView } from "./remote-access.js";

export const CONTROL_PLANE_CAPABILITIES = ["remote-instance-v1"] as const;

/** Authenticated identity and compatibility contract for one control-plane installation. */
export interface ControlPlaneInstanceInfo {
  service: ControlPlaneService;
  instanceId: string;
  displayName: string;
  apiVersion: typeof CONTROL_PLANE_API_VERSION;
  appVersion: string;
  capabilities: Array<(typeof CONTROL_PLANE_CAPABILITIES)[number] | string>;
}

/** Minimal runner-authenticated identity returned before the runner opens any mutable local store. */
export interface RunnerControlPlaneAttestation {
  service: ControlPlaneService;
  instanceId: string;
  protocolVersion: number;
  /** Present only when the runner supplied a prior credential hash for safe v1 migration. */
  priorCredentialValid?: boolean;
}

/** Minimum runner protocol for UI/control-plane commands that old runners otherwise ignore.
 * Keep this table aligned with the version history in ./protocol-version.ts. Missing protocol metadata means the
 * runner predates v15, so support cannot be proven and callers must fail closed. */
export const RUNNER_CAPABILITY_MIN_PROTOCOL = {
  backgroundApprovalPolicies: 452,
  historicalEvidence: 432,
  historicalEvidenceAccess: 433,
  historicalEvidenceStanding: 434,
  /** v279 runner unregisters a configured Workspace and keeps it removed across restarts (#4123).
   * Workspaces added in Wollipog are removed by the control plane on any runner. */
  workspaceRemoval: 279,
  /** v284 Wollipog performs an approved branch deletion or armed enqueue itself (#4067), and GitHub
   * forge observations report the head branch that merged-branch cleanup tracks. Checked against
   * the child's runner, and against the control plane by the runner's tools. */
  forgeDecisionActions: 284,
  /** v399 adds exact, requester-executed GitHub Actions rerun decisions. */
  typedCiRerun: 399,
  /** v414 (#4915): runner accepts `ci_rerun` in a Full Control boundary's `operations` list;
   * older runners receive the boundary without it while the control plane enforces the full list. */
  fullControlCiRerun: 414,
  /** v401 adds exact GitHub release tag and draft publication decisions. */
  typedReleaseDecisions: 401,
  /** v275 campaign handoffs and recorded delivery (#4070). Gates the `complete_with_handoffs`
   * status for dashboards and the delivery and handoff ledger writes for runner tools. */
  campaignHandoffs: 275,
  /** v297 campaign activity status (#4146). Gates `complete_needs_cleanup` and `stuck` for
   * dashboards; older ones receive `complete_with_handoffs` (or `waiting_human`) and `blocked`. */
  campaignActivityStatus: 297,
  campaignPause: 368,
  scopeSettledDecisionDetails: 380,
  /** v272 runner watches a parked session's merge-queue entry and the control plane wakes it (#4071).
   * Checked against the runner by the control plane and against the control plane by the runner. */
  pullRequestWatch: 272,
  pullRequestWatchProgress: 376,
  /** v276 runner launches a delegated image evidence reviewer with only its two review tools and
   * serves those tools to it (#4074). Checked against the root Orchestrator's runner, which hosts
   * the reviewer; the runner checks the control plane's version before offering the path. */
  delegatedImageEvidenceReview: 276,
  /** v277 runner proves strict base-branch merges for review runs; the control plane then counts
   * them outside the round budget and records equivalences (#4075). */
  reviewBaseMergeRounds: 277,
  /** v277 requester and controller runners: a Full Control Orchestrator owns review_round_extension
   * within the server-enforced per-pull-request cap (#4075). Older peers keep it with the person. */
  fullControlReviewExtensions: 277,
  targetHarnessInstallations: 176,
  harnessUpdates: 438,
  verifiedHarnessReleases: 443,
  automaticHarnessUpdates: 449,
  harnessInstallations: 175,
  harnessSelectionBackgroundConsumers: 177,
  automaticAccountSwitchHarnessSelection: 178,
  automaticProviderAccountSwitch: 173,
  reviewerSecurityPolicy: 325,
  sessionProviderAccountSwitch: 171,
  /** v180 current-identity inspection and account selection from an Authentication Required card. */
  providerAuthenticationAccountRecovery: 180,
  providerAuthenticationBaselineTransition: 425,
  providerAccounts: 170,
  providerSetupReadiness: 357,
  /** v334 (#4353): a runner reports each account's billing and cooldown and rechecks a policy-chosen
   * account at launch, so the control plane may enforce a non-fixed account selection policy. */
  providerAccountSelectionPolicy: 334,
  /** v337 (#4353): a control plane reads an agent's account reference and lists the accounts it may name. */
  providerAccountAgentChoice: 337,
  /** v338 (#4353): a run names an account per member. An older control plane ignores it on a run. */
  // Capability floor 338 for per-run-member account choice is retired.
  providerLogin: 171,
  /** v403 (Refs #4780): Google Antigravity runtime and sign-in setup from Connections. */
  antigravitySetup: 403,
  /** Peers distinguish server-authored prompts from ordinary text matching the legacy prefix. */
  wollipogPromptOrigin: 405,
  /** v404 (Refs #4780): a managed Google Antigravity install and update from Connections. */
  antigravityManagedInstall: 404,
  providerAccountRemoval: 188,
  accountScopedAgentSkills: 172,
  piHarness: 155,
  piExternalSessions: 156,
  verifiedAgentAvailability: 154,
  externalSessions: 6,
  /** Correlated adoption results were introduced in v35. The result shape is provider-neutral;
   * current runners revalidate native Codex/Claude descriptors as well as ACP descriptors. */
  authoritativeExternalAdoption: 35,
  sessionReprocess: 8,
  runnerHistoryRetention: 231,
  directoryListing: 10,
  richDiff: 12,
  hunkStaging: 13,
  fineGrainedDiff: 50,
  githubReviewReconciliation: 51,
  forgeIntegration: 106,
  requestDiff: 345,
  /** v382 (#604): merge readiness facts and the gated enqueue/direct merge of a session's pull request. */
  pullRequestMerge: 382,
  /** v384 (#4663): the runner launches an `assistant`-role session (`SessionLaunchSpec.assistant`)
   * without the general agent-control server and CLI, reaching its thread's Assistant tools only
   * through a runner-side MCP proxy that holds the thread credential in memory, and refuses it on
   * an unsupported harness. v383 runners launched the role without the proxy. */
  assistantRole: 384,
  assistantThreadProviderAccount: 388,
  assistantEvidenceReview: 397,
  assistantThreadHarnessChange: 402,
  assistantThreadHealth: 409,
  assistantCampaignLaunch: 391,
  automationCommandReceipts: 53,
  runnerLocalAgentEnv: 54,
  indexedHistory: 55,
  /** CLI/MCP event reader keeps incomplete-cache reads paged. Older readers assume the unpaged
   * hydration fallback returns the whole log and can mislabel a bounded prefix as its newest tail. */
  boundedSessionEventReads: 222,
  /** v223 runner runs a session's own cross-model review outside its sandbox (#3306); the session
   * tools check the same floor against the connected control plane. */
  sessionReviewJob: 223,
  /** Runner peer for Full Control production evidence authority; the exact private media contract
   * is checked separately (supportsPacedVideoReviewPeer). */
  pacedVideoReview: PACED_VIDEO_REVIEW_MIN_PROTOCOL,
  /** v225 provider profile adoption and per-control-plane grants (#3239). */
  providerProfiles: 225,
  /** v270 runner paces regenerable reconnect snapshots with FIFO processing acknowledgements. */
  runnerProcessingBarriers: 270,
  /** Account-aware implicit launches; older peers receive conservative availability. */
  providerAccountReadiness: 283,
  /** v226 runner launches typed, read-only review sessions (#3368); the session tools check the
   * same floor against the connected control plane. */
  reviewSession: 226,
  /** v227 runner deletes an isolated session's own sequencer leftovers and recorded branches
   * (#3316); the session tools check the same floor against the connected control plane. */
  sessionWorktreeRefDeletion: 227,
  /** v228 runner plans review rounds and validates review attempts (#3369). */
  reviewRuns: 228,
  reviewAttemptRecovery: 446,
  /** Reviews of any owned worktree, with concurrent admission per pull request (#4329). */
  parallelWorktreeReviews: 335,
  contributorReviews: 363,
  /** v237 binds post-upvote extensions and enforces their delta scope (#3641). */
  postUpvoteReviewExtensions: 237,
  /** Review sessions preserve admitted campaign accounting through final usage settlement. */
  campaignReviewSessions: 232,
  /** v229 runner inspects a provider HOME's lease and recovers one exact stale lease on an Owner or
   * Admin's authorization (#3241). */
  providerHomeLeaseRecovery: 229,
  /** v233 runner reports the typed provider-HOME lease refusal that stopped a session's launch
   * (#3240). */
  providerHomeLaunchRefusals: 233,
  /** Specific recovery causes and authorized process diagnostics (#3585). */
  providerHomeRecoveryDetails: 235,
  /** v248 runner waits for a busy provider HOME when a launch asks it to, reporting the wait on
   * the session (#3240). */
  providerHomeWait: 248,
  /** v248 runner reports a refused fork's typed provider-HOME refusal in `fork_result` (#3240). */
  providerHomeForkRefusals: 248,
  /** v258 runner reports a refused Agent TUI open's typed provider-HOME refusal in
   * `shell_open_result` (#3338). */
  providerHomeAgentTuiRefusals: 258,
  /** v260 runner imports a Codex API-key sign-in into a new managed profile (#3719). The runner
   * must also report `runtime.providerCredentialImport`, which only supported hosts do. */
  providerCredentialImport: 260,
  /** Add Account accepts a control-plane-chosen new-account id. */
  providerLoginNewAccountId: 394,
  /** Session-scoped assertion that Restart retains an established provider conversation (#2515). */
  sessionRestartResume: 263,
  /** v255 runner continues a session's own mid-turn worktree switch after its relaunch (#3810). */
  worktreeSwitchContinuation: 255,
  /** v256 runner reports `worktreeSwitch` while it relaunches a session in another worktree (#3810). */
  worktreeSwitchStatus: 256,
  authoritativeHistoryWindow: 213,
  promptImageReferences: 56,
  durableSessionShells: 57,
  agentTuiMirror: 58,
  editorLocations: 59,
  executionTargets: 60,
  containerExecutionTargets: 61,
  cloudExecutionHandoffs: 62,
  codexAppServerExternalSessions: 63,
  policyHookAsk: 66,
  sessionStartFencedShells: 67,
  sessionFiles: 16,
  workspaceReferences: 106,
  sessionShells: 17,
  hostActions: 22,
  queuedPromptCancellation: 23,
  checkpointRewind: 25,
  conversationFork: 28,
  conversationHandoff: 110,
  /** Runner reports provider-history quarantine and accepts recovery forks/handoffs for it. */
  providerHistoryQuarantine: 128,
  runtimeDiagnostics: 32,
  acpLogout: 34,
  acpSessionContext: 38,
  acpRegistryApproval: 40,
  governanceRearm: 47,
  turnInterruption: 71,
  turnInterruptionAck: 72,
  conversationSteering: 73,
  nativeSteeringOverlay: 98,
  queuedPromptEditing: 99,
  sessionCommandInvocations: 75,
  gitVisibility: 76,
  durablePromptQueueIdentity: 78,
  providerAuthenticationReceipts: 79,
  subscriptionUsage: 80,
  /** A refresh reads Claude usage too, for a control plane whose deadline counts those sources. */
  claudeSubscriptionUsageRefresh: 342,
  /** v413 (Refs #4922): Google Antigravity subscription usage snapshots and source-targeted refresh. */
  antigravitySubscriptionUsage: 413,
  /** v418 (Refs #4984): Stale-only automatic subscription usage refresh with per-source backoff. */
  subscriptionUsageAutoRefresh: 418,
  /** The native Antigravity profile can arm a merge and prove its exact merged head. */
  antigravityMergeReconciliation: 416,
  managedBackgroundDelivery: 82,
  backgroundFollowUp: 240,
  managedBackgroundInventory: 82,
  backgroundMissingResultRecovery: 134,
  backgroundRetryExhaustion: 221,
  delegatedParentControl: 136,
  typedWorkflowDecisionDelegation: 139,
  mergeReviewEvidence: 243,
  reviewSessionOnly: 254,
  agentAutomationCreation: 236,
  fullControlAuthority: 215,
  /** Bounded Full Control issue lineage, publication admission and verified closure. */
  fullControlIssueAuthority: 217,
  /** Runner evidence attests that every resolved target lies inside the session's worktree (#2940). */
  campaignWorktreeContainment: 230,
  /** An accepted Dismiss Recovery is durable on the runner and waits for the provider turn instead
   * of being refused, so the control plane may fence its standing dismissal permanently (#2940). */
  durableAuthDismissal: 230,
  campaignBudgetAdmission: 218,
  antigravityCampaignToolAccounting: 415,
  antigravityFullControlChild: 417,
  campaignCommandBroker: 421,
  campaignPackageInstall: 422,
  campaignForgeBroker: 423,
  antigravityCampaignBrokerAdmission: 424,
  /** The runner attests a campaign worker's final checkpoint, and omits it from a reconnect
   * inventory, only once it has proven every provider process tree of that generation gone
   * (#3788, #4257, #4256). 307 is the first protocol on main that carries all three. An older
   * runner's checkpoint or absence never frees the generation's concurrency slot. */
  campaignProviderRetirementProof: 307,
  /** v331 (#4331): the runner reports an evidence-less retirement fence in its session snapshots. */
  campaignRetirementHold: 331,
  workflowDecisionActionAdmission: 151,
  workflowDecisionActionReconciliation: 153,
  /** v269 control plane withdraws a pending or approved, unconsumed workflow decision (#3917). */
  workflowDecisionWithdrawal: 269,
  workflowDecisionRetirement: 369,
  workflowDecisionExternalMergeReconciliation: 390,
  /** v281 owner decisions (#4064): a Full Control root's typed question for its campaign's owner,
   * and a one-way handoff of an Orchestrator-owned occurrence to that owner. Checked against the
   * root's runner by the control plane and against the control plane by the runner. */
  ownerDecisions: 281,
  /** v303 (#4270): Owner Questions, `kind: "question"` on request_owner_decision. Checked against
   * the control plane by the runner, because an older control plane would ignore the field and ask
   * the question as an approval, and against the root's runner by the control plane. */
  ownerQuestions: 303,
  /** v439: a new approval (an Owner Approval, or a child's implementation_question without kind)
   * names exactly one action. Checked against the control plane by the runner, because an older
   * control plane refuses a one-option approval. */
  oneActionApprovals: 439,
  ownerOperations: 440,
  runnerAdministration: 445,
  /** v412 (#4894): Standalone sessions and Custom campaign roots request human-owned structured
   * approvals (PR merge, merged-branch deletion, issue publication, UI evidence, issue closure),
   * generic Owner Approvals, and free-text Owner Questions. */
  standaloneOwnerDecisions: 412,
  issueClosureReconciliation: 355,
  /** v332 (#4359): explicit child clarifications, with free text and no consumable action grant. */
  childQuestions: 332,
  /** v308 (#4282): structured scope proposals, `proposal` on request_campaign_issue_scope_change.
   * Checked against the control plane by the runner, and against the root's runner by the control
   * plane, which sends an older runner's proposal to the owner. */
  campaignScopeProposals: 308,
  exactNamedRepositoryScope: 348,
  /** v296 (#4137): `ownerRule` on request_workflow_decision. Checked against the control plane by
   * the runner, because an older control plane ignores the field and would let the Orchestrator
   * decide a gate its owner kept. */
  workflowDecisionOwnerRule: 296,
  /** (#4138) A regular session's request_location_switch, checked against the requester's runner by
   * the control plane and against the control plane by the runner. */
  sessionLocationSwitch: 287,
  /** (#4138) A same-runner Location switch of the live session: `session_location_switch` moves it
   * at its next turn boundary and resumes the same conversation in the target repository. */
  sessionLocationSwitchLive: 289,
  /** The runner can check the live registration of an approved destination absent from its config. */
  registeredLocationSwitch: 395,
  /** v239 runner answers `gitlab_merge_preflight`, which a GitLab `pr_merge` consume requires (#3602). */
  gitlabMergeDecisions: 239,
  /** v242 runner answers `github_merge_preflight`, the closing-reference check of a GitHub merge (#3713). */
  githubMergeClosingReferences: 242,
  /** v295 runner answers `gitlab_merge_closures`, the closing-pattern check of a GitLab merge (#3762). */
  gitlabMergeClosingReferences: 295,
  /** v244 runner binds a review session to a GitLab merge request, read with a trusted glab (#3539). */
  gitlabReviewSessions: 244,
  /** v249 runner inspects, closes and scopes GitLab issues with `glab` (#3539). */
  gitlabCampaignIssues: 249,
  /** Control plane retains and delivers a resolver's child-facing workflow-decision message. */
  workflowDecisionChildMessage: 166,
  /** Read exact descendant decisions and enumerate pending/approved decisions. */
  descendantWorkflowDecisionInspection: 214,
  campaignContinuations: 149,
  orchestratorExecutionPolicy: 144,
  orchestratorChildHarnessPolicy: 157,
  orchestratorIssueScope: 158,
  campaignIssueScopeChanges: 208,
  orchestratorIssueClosure: 194,
  /** v278 issue-closure inspection reads an epic's sub-issues and member checklist with each member's
   * state (#4060). Without it an epic's completed closure has only the work-item proof. */
  epicClosureMembers: 278,
  closureCampaignPullRequests: 360,
  /** v426 runner applies and echoes `campaignPullRequests` on GitLab issue closures (#5100). */
  gitlabClosureCampaignPullRequests: 426,
  /** v427 (#5162): `lineage: {kind: "prior_occurrence"}` on request_campaign_issue_scope_change, which
   * carries one unfinished issue over from an earlier occurrence of the same automation. Checked
   * against the control plane by the runner, and against every scope participant's runner by the
   * control plane, because an older reader rejects the lineage in a stored snapshot. */
  priorOccurrenceScopeLineage: 427,
  closureApprovalSteering: 360,
  /** v282 runner delivers a Full Control standing dismissal or decline with text naming the policy
   * rather than a person (#4063). Older runners keep the fixed text and the separate notices. */
  fullControlResponseAttribution: 282,
  /** v196 control plane records the campaign work ledger. Checked by the runner's ledger MCP tools
   * and CLI commands against the connected control plane, not against a runner. */
  campaignWorkLedger: 196,
  campaignFixedBy: 268,
  /** v220 control plane records a child's work-item attempt at creation (#3106). Checked by the
   * runner's create_session tool and CLI against the connected control plane. */
  campaignWorkItemAtCreation: 220,
  /** v198 runner reads a campaign's GitHub pull-request status through its `gh` login. */
  campaignForgeStatus: 198,
  orchestratorAdditiveRole: 160,
  sessionRoleConversion: 203,
  orchestratorAdditiveCodex: 162,
  orchestratorAdditivePi: 163,
  /** Runner removes every ambient provider integration from an ADDITIVE Orchestrator launch while
   * leaving its permission mode, tool inventory, sandbox/approval behaviour, and project boundary
   * untouched. The coupled preset already launches without integrations on every runner, so this
   * gate gates only the additive shape. */
  orchestratorIntegrationIsolation: 164,
  /** Runner's session-management MCP server exposes review_descendant_ui_evidence and can return
   * MCP image content. Without it an Orchestrator cannot inspect evidence bytes, so the control
   * plane keeps UI Evidence Approval human-owned whatever the saved policy says. */
  orchestratorUiEvidenceReview: 167,
  /** Runner attests `AgentCapabilities.imageToolResults`. Before it, nothing states whether a
   * harness shows the model an image returned by a tool, so review cannot be delegated. */
  orchestratorImageToolResults: 179,
  uiEvidenceReceiptReuse: 356,
  orchestratorVideoFrameReview: 189,
  /** Pi driver never reports a provider-acknowledged steer as a definite `stale_turn` (#1433).
   * Gates Pi's admission to the automatic mid-turn steering lane; an older runner would re-queue
   * such a steer as an ordinary prompt and deliver the message twice. */
  piAcknowledgedSteerUncertain: 168,
  /** Control plane serves the session-scoped screenshot attach route. Checked by the runner's
   * attach_session_artifact tool against the connected control plane, not against a runner. */
  sessionArtifactFileAttach: 169,
  artifactSessionGuidance: 201,
  /** v428 carries the Agent Questions preference and adds its guidance block (#5197). Checked both
   * ways: the control plane sends it only to such a runner, and the runner adds the block only
   * when such a control plane sent it, so either older peer keeps today's prompts. */
  agentQuestionGuidance: 428,
  /** v447 carries Suggested Follow-Ups (#5536). Checked both ways: the control plane says which
   * sessions may have one only to such a runner, and the runner offers one only to such a control
   * plane, so either older peer behaves as before. */
  promptSuggestions: 447,
  /** v450 carries suggestions Wollipog asks a provider for (#5539). Checked both ways: a runner asks
   * the control plane before each request and reports its usage marked, so neither happens with an
   * older peer, which would count that usage as part of a turn. */
  promptSuggestionRequests: 450,
  backgroundSshLifecycle: 454,
  sshModeChange: 456,
  backgroundSessionCatchUp: 455,
  sessionVideoArtifactAttach: 186,
  worktreeSetup: 141,
  worktreeTeardownPorts: 145,
  worktreeSetupConfig: 146,
  workerAttention: 108,
  backgroundWorkTracking: 83,
  providerBackgroundActivity: 431,
  correlatedRestartEcho: 84,
  stopFailureRecovery: 85,
  stopAttemptCorrelation: 89,
  agentSkills: 90,
  skillRequestResumption: 209,
  machineSkillSnapshots: 111,
  nativeWindowsMachineSkillSnapshots: 119,
  nativeWindowsSkillDeployment: 119,
  nativeMacosMachineSkillSnapshots: 120,
  /** v121 runners publish a content-free, live-discovered Native TUI accounting boundary. */
  nativeTuiAccountingDiagnostics: 121,
  wslMachineSkills: 125,
  /** Per-model Codex service-tier catalogs and the selected session tier travel end to end. */
  codexServiceTiers: 126,
  machineSkillAdoption: 115,
  machineSkillAdoptionRecovery: 116,
  /** Native macOS adoption and recovery through the fixed no-follow helper. */
  nativeMacosMachineSkillAdoption: 181,
  /** Native Windows adoption and recovery through the fixed handle-based junction helper. */
  nativeWindowsMachineSkillAdoption: 182,
  /** Windows-hosted WSL adoption and recovery through the fixed in-distro helper. */
  wslMachineSkillAdoption: 184,
  chunkedAgentSkills: 96,
  /** v96 runners emit the additive `skills_state.removals` event projection. */
  skillLinkRemovalReporting: 96,
  /** v183 runners report hand-edited store copies in `skills_state.drift`, hold them, and accept
   * correlated `skill_drift` read and restore commands. */
  skillDrift: 183,
  /** v185 runners report edited copies kept aside in the store in `skills_state.keptAside` and
   * accept correlated `skill_kept_aside` read and discard commands. */
  skillKeptAsideCopies: 185,
  sessionAgentNaming: 93,
  sessionCustomModelNaming: 94,
  sessionNamingTargets: 95,
  sessionNamingDriftCodes: 97,
  /** v285 runners host tool-less, schema-constrained Decision calls (`run_decision`, #4101). */
  decisionModel: 285,
  /** v307 runners accept a typed-question Decision call's larger schema and output (#4283). */
  typedDecisionQuestions: 307,
  sessionAgentControl: 100,
  sessionAgentControlReasoningEffort: 138,
  sessionOrchestration: 109,
  orchestratorNativeTui: 112,
  /** Target-local Linux helper plus runner-side authenticated broker for Direct WSL only. */
  wslAgentControlBridge: 123,
  /** Fresh discovery attests the no-follow target-local launcher required for Direct WSL. */
  wslSafeLauncher: 124,
  /** Correlated runner-owned policy-hook decision events replace timestamp-based UI synthesis. */
  nativePolicyHookEvents: 130,
  /** v105 runners honour `rearm_governance.holdFor: "control_plane"` as a queue-only hold. */
  controlPlaneQueueHold: 105,
  /** v106 runners enforce the control-plane-priced cumulative cost during the active turn. */
  pricedSessionCost: 106,
  /** v216 control planes show provisional live Claude usage without accruing it. */
  claudeLiveUsage: 216,
  /** v219 control planes price a snapshot's `ratePricedUsage` residual per cache bucket. */
  ratePricedSnapshotUsage: 219,
  costReconciliationIdentity: 210,
  /** v129 runners report the exact threshold that cancelled a turn. */
  governanceTripReporting: 129,
  /** v107 runners durably resume non-secret structured-question answers after process loss. */
  resumableQuestionAnswers: 107,
  runnerRestartRecovery: 366,
  sessionWorktrees: 101,
  sessionWorktreeDiscard: 102,
  /** v159 reports durable deferred retirement instead of silently treating it as removal. */
  sessionWorktreeRetirement: 159,
  campaignWorktreeRecovery: 266,
  /** v193 enforces delivery proof on archive-triggered managed retirement and replay. */
  archiveWorktreeRetirement: 193,
  worktreePatchDelivery: 370,
  campaignWorktreeConfirmation: 372,
  campaignWorktreeRemovalReconciliation: 374,
  temporaryBranchReceipts: 377,
  progressAwareSessionWorktrees: 113,
  /** v161 carries durable worktree-recovery state and its exact not-delivered receipt. */
  worktreeRecovery: 161,
  worktreeBranchRecovery: 429,
  agentControlRecovery: 430,
  /** v187 reports a prompt held behind a handoff barrier as `queueHold`, with `queued` status. */
  queueHolds: 187,
  /** v190 stops one managed background job by id (`stop_background_job`, #1780). */
  backgroundJobStop: 190,
  /** v191 keeps queued prompts and accounts for background work across an explicit restart (#1779). */
  restartKeepsQueuedWork: 191,
  /** v192 projects who ended a managed background job, and why, as `endedBy` (#1849). */
  backgroundJobEndedBy: 192,
  /** v247 releases a worktree or account handoff hold at once (`release_queue_hold`, #3752). */
  queueHoldRelease: 247,
  sessionCapacityOverride: 457,
  /** `GET /api/admin/status` and `pairing.publicOrigin` on device creation (`wollipog admin`). */
  hostAdministration: 114,
  /** `GET /api/admin/doctor`: pass/warn/fail operational checks (`wollipog admin doctor`). */
  hostAdminDoctor: 117,
  /** Revisioned per-Machine capacity configuration, live resize, and usage/queue reporting. */
  machineRunnerCapacity: 132,
  /** Bounded blocker overflow plus opt-in active-turn and idle-process capacity dimensions. */
  runnerCapacityDimensions: 135,
  /** Exact transient cross-process capacity-mutation lock diagnostics. */
  capacityLockDiagnostics: 137,
  /** v288 validates a Full Control boundary's `repositories` list (#4117). */
  campaignRepositoryBoundary: 288,
  /** v315 reads a pull request's reported checks in the GitHub merge preflight (#4119). */
  githubMergeChecksBasis: 315,
  /** v291 reports issue facts (kind, state, labels, assignees) for selection scope (#4103). */
  campaignIssueFacts: 291,
  /** v302 (#4269): a `campaign_issue_scope` `grant_issue_numbers` operation hands the issue numbers a
   * Custom campaign's first-message reading granted to its live Orchestrator. Sent only to a v302
   * runner; an older one gets the numbers at the provider's next launch, as before. */
  campaignIssueNumberGrant: 302,
  /** v310 orders campaign control metadata by `controlRevision` (#3363). */
  campaignControlRevision: 310,
  /** v313 synchronizes its own repository's part of a multi-repository issue scope (#4118). */
  repositoryQualifiedIssueScope: 313,
  /** v323 inspects and closes an issue in a named Location's own path (#4119). */
  locationIssueClosure: 323,
  /** v326 reads forge facts about a repository's pull requests in a named Location (#4119). */
  locationForgeObservation: 326,
  /** v327 creates an approved follow-up issue in a named Location's repository (#4119). */
  locationIssuePublication: 327,
  githubPublicationIdentity: 441,
  gitlabPublicationIdentity: 444,
  /** v436 creates and verifies follow-up issues through the target GitLab login (#5320). */
  gitlabIssuePublication: 436,
  antigravitySkillReads: 437,
  campaignFailedRunEvidence: 351,
  campaignFailedRunRequiredCheck: 378,
  /** Issue-less lineage requires server-recorded campaign-root creation (#4538). */
  issueLessCampaignOrigins: 371,
  /** The highest floor of the three gates above: a Location on an older runner doesn't join a campaign (#4319). */
  campaignLocationGates: CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL,
  /** v330 reads a consumed merge's closures in any state and dequeues it (#4323). */
  mergeClosureWatch: 330,
  /** v317 asks for and carries out a campaign repository addition (#4117). */
  campaignRepositoryAddition: 317,
  /** v318 reads a Location's issue facts for a repository-qualified scope proposal (#4118). */
  repositoryQualifiedProposals: 318,
  /** v320 reads `proposal.repositoryNames` and narrows a campaign's boundary to them (#4117). */
  campaignRepositoryLimits: 320,
  /** v322 reads `issueAuthority.otherEpics` and resolves an epic's members through a Location (#4118). */
  repositoryQualifiedEpics: 322,
} as const;

/* ========================================================================== */
/* Execution targets                                                          */
/* ========================================================================== */

/** Where a runner is reached. This is deliberately independent of AgentDriverKind. */
export type ExecutionTargetKind = "local" | "ssh" | "container" | "cloud";
export type ExecutionWorkspaceStrategy = "in_place" | "worktree" | "snapshot";

/** Honest, operator-owned boundaries for one execution placement. `unknown` is preferable to an
 * inferred security or billing claim. Secret values are never part of this descriptor. */
export interface ExecutionTargetBoundaries {
  filesystem: "host" | "worktree" | "container" | "snapshot";
  network: "inherit" | "deny" | "policy";
  secrets: "runner_local" | "references" | "none";
  billing: "agent_account" | "target_metered" | "none" | "unknown";
}

/** Reproducible environment pinned into an execution-target reference. The image reference must
 * include its digest; setupCheckDigest binds the ordered, argv-native readiness checks. */
export interface ExecutionEnvironmentTemplateRef {
  id: string;
  revision: number;
  image: string;
  setupCheckDigest: string;
}

/** Operator-declared cloud billing ceiling. Values are policy inputs, not provider invoices. */
export interface ExecutionTargetCostPolicy {
  currency: "USD";
  estimatedHourlyRateUsd: number;
  minimumBudgetUsd: number;
  maximumBudgetUsd: number;
}

/** Cross-process concurrency policy for one runner-owned cloud target. */
export interface ExecutionTargetAdmissionPolicy {
  maxConcurrentSessions: number;
  queue: "fifo";
}

export interface ExecutionTargetPolicy {
  cost: ExecutionTargetCostPolicy;
  admission: ExecutionTargetAdmissionPolicy;
}

/** Stable selection advertised by the control plane for a runner placement. */
export interface ExecutionTargetDefinition {
  id: string;
  runnerId: string;
  name: string;
  kind: ExecutionTargetKind;
  workspaceStrategy: ExecutionWorkspaceStrategy;
  adapter: "host" | "container" | "cloud";
  boundaries: ExecutionTargetBoundaries;
  environment?: ExecutionEnvironmentTemplateRef;
  /** Required for cloud targets; absent for host/container placements. */
  policy?: ExecutionTargetPolicy;
  /** Exact runner agent ids whose in-image commands were checked/configured for this target. */
  compatibleAgentIds?: string[];
  /** Probe results from this placement. Absent means it cannot prove an exact harness launch. */
  harnessInstallations?: TargetHarnessInstallation[];
  available: boolean;
  unavailableReason?: string;
}

/** Immutable placement captured on a session launch/snapshot. */
export type ExecutionTargetRef = Pick<
  ExecutionTargetDefinition,
  "id" | "runnerId" | "kind" | "workspaceStrategy" | "adapter" | "boundaries" | "environment" | "policy"
> & { harnessInstallationId?: string };

/** One runner-probed launch in a container image or cloud adapter target. */
export interface TargetHarnessInstallation {
  agentId: string;
  id: string;
  /** Safe display location; never accepted as a launch command from a client. */
  path: string;
  version?: string;
  provenance: "container-image" | "cloud-adapter";
  authentication: "authenticated" | "unauthenticated" | "unknown";
  /** Read-only, target-local command whose parsed result supports a non-unknown auth claim. */
  authenticationEvidence?: "claude-auth-status" | "codex-login-status";
  capability: "verified" | "unknown";
  /** Read-only, target-local help contract supporting a verified capability claim. */
  capabilityEvidence?: "claude-help" | "codex-app-server-help";
  available: boolean;
}

/** Immutable artifact metadata carried into a cloud handoff. Artifact bytes remain in
 * the existing authorized artifact store; adapter access is an operator-owned integration. */
export interface ExecutionHandoffArtifactRef {
  artifactId: string;
  kind: ArtifactKind;
  sizeBytes: number;
  sha256: string;
}

/** Content-safe git provenance. Repository URLs, branch names, paths, and patch bytes are never
 * persisted or sent to the control plane; only exact object ids, counts, and digests cross. */
export interface ExecutionHandoffGitProvenance {
  headCommit: string;
  headTree: string;
  remoteUrlHash?: string;
  workingTreeDigest: string;
  dirty: boolean;
  untrackedFiles: number;
}

/** Runner-authored proof that a cloud adapter accepted one exact handoff manifest. The adapter's
 * private reconnect key is hashed here and remains plaintext only in runner-local session state. */
export interface ExecutionHandoffReceipt {
  targetId: string;
  sourceSessionId?: string;
  manifestDigest: string;
  adapterHandoffIdHash: string;
  git: ExecutionHandoffGitProvenance;
  artifacts: ExecutionHandoffArtifactRef[];
  budgetUsd: number;
  quotedCostUsd: number;
  acceptedAt: number;
}

/** Resolved handoff input sent CP -> runner. Artifact metadata is loaded from the authoritative
 * store before dispatch; the browser supplies ids only through CreateSessionRequest. */
export interface ExecutionHandoffRequest {
  sourceSessionId?: string;
  artifacts: ExecutionHandoffArtifactRef[];
}

export type RunnerProtocolCapability = keyof typeof RUNNER_CAPABILITY_MIN_PROTOCOL;

export function runnerSupportsProtocol(
  protocolVersion: number | null | undefined,
  capability: RunnerProtocolCapability,
): boolean {
  return Number.isInteger(protocolVersion) && protocolVersion! >= RUNNER_CAPABILITY_MIN_PROTOCOL[capability];
}

/** Preserve exact provider-authentication truth only when the receiving peer can validate the
 * additive error code. Older/unknown control planes still receive a terminal, understood code. */
export function providerAuthenticationReceiptCode(
  protocolVersion: number | null | undefined,
): "PROVIDER_AUTHENTICATION_REQUIRED" | "COMMAND_CANCELLED" {
  return runnerSupportsProtocol(protocolVersion, "providerAuthenticationReceipts")
    ? "PROVIDER_AUTHENTICATION_REQUIRED"
    : "COMMAND_CANCELLED";
}

/** Preserve worktree-recovery truth only for peers that understand its durable recovery surface. */
export function worktreeRecoveryReceiptCode(
  protocolVersion: number | null | undefined,
): "WORKTREE_RECOVERY_REQUIRED" | "COMMAND_CANCELLED" {
  return runnerSupportsProtocol(protocolVersion, "worktreeRecovery")
    ? "WORKTREE_RECOVERY_REQUIRED"
    : "COMMAND_CANCELLED";
}

/** Additive event kinds that have an explicit older-peer wire policy. Kinds absent from this
 * table are sent unchanged: an unreviewed event must fail closed at an older consumer rather than
 * being silently discarded. */
/**
 * Additive event kinds that older peers must not receive.
 *
 * Adding an entry changes the projected-history-epoch encoding (`localEpoch * VARIANTS + variant`).
 * Protocol v130 introduced offset 2 to fence the retired two-way encoding. Every later radix
 * change must advance the offset by the prior radix before adding the new variant; v171 therefore
 * uses 9 (= 5 + 4). For the same or any later local epoch, every new-format value then sorts above
 * every value the preceding format could publish, forcing a resync before a cached sequence number
 * can name a different event. `SESSION_EVENT_PAYLOAD_WIRE_POLICIES` adds variants the same way.
 *
 * Prefer carrying additive state on the session snapshot, which is version-gated per field and
 * needs no sequence space at all.
 */
const SESSION_EVENT_WIRE_POLICIES = {
  agent_response_completed: { minProtocol: 87, legacy: "omit" },
  policy_hook_decision: { minProtocol: 130, legacy: "omit" },
  workflow_action_admission_armed: { minProtocol: 151, legacy: "omit" },
  provider_account_switched: { minProtocol: 171, legacy: "omit" },
  context_compacted: { minProtocol: 204, legacy: "omit" },
} as const satisfies Partial<Record<SessionEventKind, {
  minProtocol: number;
  legacy: "omit";
}>>;

/**
 * Additive payloads of an existing kind that older peers must receive differently, in protocol
 * order after `SESSION_EVENT_WIRE_POLICIES`. Each counts as a projection variant exactly like a
 * kind policy, because omitting some of its events renumbers the peer's dense history.
 */
const SESSION_EVENT_PAYLOAD_WIRE_POLICIES = [
  // Live Claude usage (#3086): an older peer would accrue a display-only request and then the
  // record that accounts it, so it never sees provisional records or content-free markers.
  { minProtocol: 216, project: (payload: SessionEventPayload): SessionEventPayload | null => {
    if (payload.kind !== "token_usage" || payload.liveUsage === undefined) return payload;
    const { liveUsage, ...legacy } = payload;
    if (liveUsage === "provisional") return null;
    const content = legacy.inputTokens || legacy.outputTokens || legacy.cachedInputTokens || legacy.cacheCreationInputTokens ||
      legacy.costUsd !== undefined || legacy.accountingIncomplete || legacy.claudeUsageCheckpoint;
    return content ? legacy : null;
  } },
] as const;

/**
 * Which projection this peer receives, as a dense index. 0 is the exact local history; each higher
 * value omits one more event kind.
 *
 * Thresholds are an ordered chain — a peer below a lower threshold is below every higher one — so
 * counting unmet policies yields a contiguous index rather than a sparse bitmask.
 *
 * This must identify WHICH projection a peer gets, not merely that it gets one. Two peers omitting
 * different event sets number the same log differently, so they occupy different dense sequence
 * spaces; collapsing them to a single "projected" flag lets a reconnect at a different version
 * reuse cursors whose sequence numbers now name different events.
 */
export function sessionEventWireProjectionVariant(
  protocolVersion: number | null | undefined,
): number {
  return [...Object.values(SESSION_EVENT_WIRE_POLICIES), ...SESSION_EVENT_PAYLOAD_WIRE_POLICIES].filter(
    (policy) => !Number.isInteger(protocolVersion) || protocolVersion! < policy.minProtocol,
  ).length;
}

/** Total distinct projections, including the exact one. */
export const SESSION_EVENT_WIRE_PROJECTION_VARIANTS =
  Object.keys(SESSION_EVENT_WIRE_POLICIES).length + SESSION_EVENT_PAYLOAD_WIRE_POLICIES.length + 1;

/** Numeric fence advanced at each projection-radix change; v171 followed v148's offset 5 + radix 4,
 * v204 followed v171's offset 9 + radix 5, and v216 follows v204's offset 14 + radix 6. */
export const SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET = 20;

/** Whether this peer needs any explicit additive session-event compatibility projection.
 * Keeping policy inspection beside the policy table avoids callers probing it with a fabricated
 * payload and automatically covers future reviewed event policies. */
export function sessionEventWireProjectionRequiredForProtocol(
  protocolVersion: number | null | undefined,
): boolean {
  return sessionEventWireProjectionVariant(protocolVersion) > 0;
}

/** Project one exact runner-local event payload for the currently connected control plane.
 * `null` means that this explicitly reviewed event kind is safe to omit from the older peer's
 * dense wire history. Callers remain responsible for projecting its runner sequence. */
export function projectSessionEventPayloadForProtocol(
  payload: SessionEventPayload,
  protocolVersion: number | null | undefined,
): SessionEventPayload | null {
  const policy = SESSION_EVENT_WIRE_POLICIES[payload.kind as keyof typeof SESSION_EVENT_WIRE_POLICIES];
  if (policy && (!Number.isInteger(protocolVersion) || protocolVersion! < policy.minProtocol)) {
    if (policy.legacy === "omit") return null;
  }
  for (const payloadPolicy of SESSION_EVENT_PAYLOAD_WIRE_POLICIES) {
    if (Number.isInteger(protocolVersion) && protocolVersion! >= payloadPolicy.minProtocol) continue;
    const projected = payloadPolicy.project(payload);
    if (projected !== payload) return projected;
  }
  if (payload.kind === "provider_account_switched" && payload.automatic &&
      (!Number.isInteger(protocolVersion) || protocolVersion! < 173)) {
    const { automatic: _automatic, ...legacy } = payload;
    return legacy;
  }
  return payload;
}

/** Project additive receipt codes at the actual socket-send boundary. Keeping buffered messages
 * exact until then makes reconnecting to an older control plane safe. */
export function projectRunnerMessageForProtocol(
  message: RunnerToControlPlane,
  protocolVersion: number | null | undefined,
): RunnerToControlPlane {
  if (
    (message.type === "durable_session_command_result" ||
      message.type === "durable_session_command_update" ||
      message.type === "session_command_invocation_result" ||
      message.type === "session_command_invocation_update") &&
    message.code === "PROVIDER_AUTHENTICATION_REQUIRED"
  ) {
    return { ...message, code: providerAuthenticationReceiptCode(protocolVersion) };
  }
  if (
    (message.type === "durable_session_command_result" ||
      message.type === "durable_session_command_update") &&
    message.code === "WORKTREE_RECOVERY_REQUIRED"
  ) {
    return { ...message, code: worktreeRecoveryReceiptCode(protocolVersion) };
  }
  if (
    message.type === "subscription_usage_inventory" &&
    !runnerSupportsProtocol(protocolVersion, "antigravitySubscriptionUsage")
  ) {
    return {
      ...message,
      snapshots: message.snapshots.filter((snapshot) => snapshot.provider !== "antigravity"),
    };
  }
  if (
    message.type === "subscription_usage_refresh_result" &&
    message.snapshots &&
    !runnerSupportsProtocol(protocolVersion, "antigravitySubscriptionUsage")
  ) {
    return {
      ...message,
      snapshots: message.snapshots.filter((snapshot) => snapshot.provider !== "antigravity"),
    };
  }
  return message;
}

/** Project subscription-usage runner frames for the negotiated peer protocol. Drops frames the
 * peer predates (including queued Antigravity updates replayed after reconnecting to a v412 peer)
 * and strips Antigravity entries from inventory and refresh-result frames. */
export function projectSubscriptionUsageMessageForProtocol(
  message: RunnerToControlPlane,
  protocolVersion: number | null | undefined,
): RunnerToControlPlane | null {
  if (
    message.type !== "subscription_usage_updated" &&
    message.type !== "subscription_usage_inventory" &&
    message.type !== "subscription_usage_refresh_result"
  ) {
    return message;
  }
  if (!runnerSupportsProtocol(protocolVersion, "subscriptionUsage")) return null;
  if (runnerSupportsProtocol(protocolVersion, "antigravitySubscriptionUsage")) return message;
  if (message.type === "subscription_usage_updated") {
    return message.snapshot.provider === "antigravity" ? null : message;
  }
  if (message.type === "subscription_usage_inventory") {
    return {
      ...message,
      snapshots: message.snapshots.filter((snapshot) => snapshot.provider !== "antigravity"),
    };
  }
  return message.snapshots
    ? {
        ...message,
        snapshots: message.snapshots.filter((snapshot) => snapshot.provider !== "antigravity"),
      }
    : message;
}

export interface MachineSkillAdoptionRequirement {
  capability: RunnerProtocolCapability;
  label: string;
}

/** Adoption is gated per platform: a runner advertises only the platforms whose handle-anchored
 * transaction it implements, so older runners keep refusing. Null means no runner supports it. */
export function machineSkillAdoptionRequirement(
  os: OS | undefined,
  context?: MachineSkillCandidate["context"],
): MachineSkillAdoptionRequirement | null {
  if (context?.kind === "wsl") {
    return os === "windows" ? { capability: "wslMachineSkillAdoption", label: "WSL machine skill adoption" } : null;
  }
  if (os === "linux") return { capability: "machineSkillAdoption", label: "machine skill adoption" };
  if (os === "macos") return { capability: "nativeMacosMachineSkillAdoption", label: "macOS machine skill adoption" };
  if (os === "windows") {
    return { capability: "nativeWindowsMachineSkillAdoption", label: "Windows machine skill adoption" };
  }
  return null;
}

/** Recovery inspection and restore share the adoption platform gate; Linux added them separately. */
export function machineSkillAdoptionRecoveryRequirement(os: OS | undefined): MachineSkillAdoptionRequirement | null {
  if (os === "linux") {
    return { capability: "machineSkillAdoptionRecovery", label: "machine skill adoption recovery" };
  }
  if (os === "macos") {
    return { capability: "nativeMacosMachineSkillAdoption", label: "macOS machine skill adoption recovery" };
  }
  if (os === "windows") {
    return { capability: "nativeWindowsMachineSkillAdoption", label: "Windows machine skill adoption recovery" };
  }
  return null;
}

/** Shared actionable copy for HTTP errors and disabled UI affordances. `label` is a lowercase noun
 * phrase naming what is unavailable ("directory browsing", "GitHub review reconciliation"); only
 * proper nouns and acronyms keep their capitals. The sentence names no protocol numbers
 * (docs/design-system.md §17.2) and reads the same for a missing or malformed version; HTTP
 * responses carry the versions beside it through `runnerCapabilityRequirementError`. The version
 * and capability stay in the signature so every caller states the gate it is explaining. */
export function runnerCapabilityRequirement(
  _protocolVersion: number | null | undefined,
  _capability: RunnerProtocolCapability,
  label: string,
): string {
  return `This machine needs a newer runner for ${label}. Update and restart the runner.`;
}

/** Diagnostic versions returned beside `runnerCapabilityRequirement`'s sentence in HTTP 409s. */
export interface RunnerCapabilityRequirementDetails {
  /** Lowest runner protocol version that provides the capability. */
  requiredRunnerProtocolVersion: number;
  /** The version the runner reported, or null when it reported none or a malformed one. */
  runnerProtocolVersion: number | null;
}

export function runnerCapabilityRequirementDetails(
  protocolVersion: number | null | undefined,
  capability: RunnerProtocolCapability,
): RunnerCapabilityRequirementDetails {
  return {
    requiredRunnerProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL[capability],
    runnerProtocolVersion: Number.isInteger(protocolVersion) ? protocolVersion! : null,
  };
}

/** HTTP 409 body: the shared sentence as `error`, plus the versions as additive fields. */
export function runnerCapabilityRequirementError(
  protocolVersion: number | null | undefined,
  capability: RunnerProtocolCapability,
  label: string,
): { error: string } & RunnerCapabilityRequirementDetails {
  return {
    error: runnerCapabilityRequirement(protocolVersion, capability, label),
    ...runnerCapabilityRequirementDetails(protocolVersion, capability),
  };
}

/** A refusal the person can get past now by changing one setting: the shared sentence, then
 * `alternative`, a sentence naming that setting ("To start now, …"). */
export function runnerCapabilityRequirementWithAlternative(
  protocolVersion: number | null | undefined,
  capability: RunnerProtocolCapability,
  label: string,
  alternative: string,
): { error: string } & RunnerCapabilityRequirementDetails {
  const requirement = runnerCapabilityRequirementError(protocolVersion, capability, label);
  return { ...requirement, error: `${requirement.error} ${alternative}` };
}

/* Orchestrator settings that New Session checks before the control plane would refuse them. Both
 * build their sentence here, so the inline error and the 409 cannot drift apart (#3219). */

export function orchestratorChildHarnessRequirement(protocolVersion: number | null | undefined) {
  return runnerCapabilityRequirementWithAlternative(
    protocolVersion,
    "orchestratorChildHarnessPolicy",
    "a fixed child harness",
    "To start now, choose Automatic for Child Harness.",
  );
}

export function orchestratorExecutionPolicyRequirement(protocolVersion: number | null | undefined) {
  return runnerCapabilityRequirementWithAlternative(
    protocolVersion,
    "orchestratorExecutionPolicy",
    "an Orchestrator without strict project isolation",
    "To start now, turn on Strict Project Isolation.",
  );
}

export function orchestratorIntegrationIsolationRequirement(protocolVersion: number | null | undefined) {
  return runnerCapabilityRequirementWithAlternative(
    protocolVersion,
    "orchestratorIntegrationIsolation",
    "integration isolation",
    "To start now, turn off Integration Isolation.",
  );
}

/* Refusals the control plane returns and the web app shows unchanged (Campaign Status, Change
 * Role). The sentence is built only here, so the e2e fixtures and the server cannot drift (#3254). */

/** Changing a session's role, both before it starts and while finishing a started change. */
export function sessionRoleConversionRequirement(protocolVersion: number | null | undefined) {
  return runnerCapabilityRequirementError(protocolVersion, "sessionRoleConversion", "changing session roles");
}

/** Changing a campaign's authorized issue scope; every participating Orchestrator's runner needs it. */
export function campaignIssueScopeChangesRequirement(protocolVersion: number | null | undefined) {
  return runnerCapabilityRequirementError(protocolVersion, "campaignIssueScopeChanges", "campaign issue scope changes");
}

/** Issue closure and campaign issue scope for a GitLab repository (#3539). */
export function gitlabCampaignIssuesRequirement(protocolVersion: number | null | undefined) {
  return runnerCapabilityRequirementError(protocolVersion, "gitlabCampaignIssues", "GitLab campaign issues");
}

/** Full Control issue writes within a human-set issue limit. */
export function campaignIssueLimitsRequirement(protocolVersion: number | null | undefined) {
  return runnerCapabilityRequirementError(protocolVersion, "fullControlIssueAuthority", "campaign issue limits");
}

export type OS = "windows" | "linux" | "macos";

/* ========================================================================== */
/* Runners, workspaces, agents                                                */
/* ========================================================================== */

/** How the runner drives an agent: ACP over stdio, or a native CLI harness. */
export type AgentDriverKind = "acp" | "claude-code" | "codex" | "codex-app-server" | "pi";

/** Where the agent binary runs relative to the runner host. */
export type AgentContext = { kind: "native" } | { kind: "wsl"; distro: string };

/** Stable semantic key for Machine-scoped installation choices. JSON field order in a
 * configured context must never change which executable a saved choice authorizes. */
export function agentContextKey(context: AgentContext | undefined): string {
  return context?.kind === "wsl"
    ? JSON.stringify({ kind: "wsl", distro: context.distro })
    : JSON.stringify({ kind: "native" });
}

export interface AgentModel {
  id: string;
  displayName?: string;
  /** Exact launch ID reported by live provider discovery for this alias. */
  providerResolvedModelId?: string;
  default?: boolean;
  /** Hidden models remain addressable for persisted sessions but are omitted from pickers. */
  hidden?: boolean;
  description?: string;
  /** Input types advertised by the provider for this exact model. */
  inputModalities?: ("text" | "image")[];
  /** Reasoning-effort levels this specific model supports (codex is per-model). Absent/empty ⇒ use
   * the agent's `effortLevels`, or no effort knob at all. */
  efforts?: string[];
  /** The model's own default reasoning effort, if any. */
  defaultEffort?: string;
  /** Provider-advertised service tiers for this model. Identifiers are deliberately open strings. */
  serviceTiers?: AgentModelServiceTier[];
  /** The model catalog's default service-tier identifier, when advertised. */
  defaultServiceTier?: string;
  /** Total context window (tokens) for this model when the provider's own metadata states it —
   * powers the context-fill meter and the Context Window selector. Never inferred from a model
   * name or family; absent ⇒ unknown until the live session reports its effective window. */
  contextWindow?: number;
  /** Protocol v120: the provider's base model identity when this entry is one context-window
   * variant of it (Claude Code lists `opus` and `opus[1m]` as separate launchable ids). Entries
   * sharing a base with distinct known `contextWindow` values form a real Context Window choice.
   * Absent ⇒ the entry is its own base. */
  baseModelId?: string;
}

export interface AgentModelServiceTier {
  id: string;
  name: string;
  description?: string;
}

export interface AgentSlashCommand {
  name: string;
  /** `skill` is a provider skill invoked as a command, such as a Codex `$name` skill or a Claude
   * Code `/name` skill. `mcp` is a prompt an MCP server exposes as a command (Claude Code's
   * `/mcp__server__prompt`, #1224); a client that predates it shows the command as a harness
   * command. */
  source: "builtin" | "user" | "project" | "plugin" | "skill" | "mcp";
  description?: string;
  /** Provider-authored argument usage, such as "<goal>" or "[on|off]". */
  argumentHint?: string;
  /** Runner-minted, session-scoped authority. Omission means display-only. Never synthesize this
   * from a command name, path, persisted catalog, or pre-v75 capability row. */
  invocation?: {
    id: string;
    catalogRevision: string;
    executionMode: SessionCommandExecutionMode;
  };
}

export type SessionCommandExecutionMode = "passthrough" | "structured";

/** A command name the agent knows but Wollipog won't send, with the sentence that says why. */
export interface UnsupportedSlashCommand {
  name: string;
  reason: string;
}

/* --- Managed agent skills (control-plane-owned skill deployment, protocol v90) --- */

/** One file inside a managed skill, addressed by a validated POSIX-relative path. */
export interface SkillFile {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
}

/** Whether the deployed variant lets the model invoke the skill or reserves it for manual use. */
export type SkillInvocationPolicy = "agent" | "manual";

/** One exact runner agent that should receive a harness link for a skill. */
export interface SkillSyncTarget {
  agentId: string;
  invocation: SkillInvocationPolicy;
}

/** Complete desired deployment of one skill version on one machine. */
export interface SkillSyncEntry {
  /** Kebab-case directory name; must equal the SKILL.md frontmatter name. */
  name: string;
  /** sha256 hex of the canonical file manifest (see skillVersionDigest in skills-digest.ts). */
  versionDigest: string;
  files: SkillFile[];
  targets: SkillSyncTarget[];
  /** The native Antigravity agent's winning assignment permits agent invocation. No harness link. */
  antigravityAutoRead?: true;
}

export type SkillLinkStatus = "linked" | "conflict" | "unsupported" | "error";

/** Deployment outcome for one (skill, agent) harness link on the runner host. */
export interface SkillLinkState {
  agentId: string;
  status: SkillLinkStatus;
  /** Sanitized human-readable reason for a non-linked status. */
  detail?: string;
}

export interface DeployedSkillState {
  name: string;
  digest: string;
  /** Opaque runner account-home identity. Absent means the legacy process home. */
  providerAccountId?: string;
  links: SkillLinkState[];
  error?: string;
}

/** A skill found in a harness skill directory that the control plane does not manage. */
export interface UnmanagedSkillInfo {
  agentId: string;
  name: string;
  description?: string;
  /** Opaque runner account-home identity. Absent means the legacy process home. */
  providerAccountId?: string;
}

/** Ephemeral discovery identity, not a path accepted from a client. */
export interface MachineSkillCandidate {
  id: string;
  name: string;
  sourceDirectory: string;
  generation: string;
  /** Opaque runner account-home identity. Absent means the legacy process home. */
  providerAccountId?: string;
  /** Absent means the runner's native host. WSL candidates stay in their named distro. */
  context?: AgentContext;
}

export interface SkillSnapshotMessage {
  type: "skill_snapshot";
  runnerId: string;
  requestId: string;
  operation: "list" | "read";
  candidateId?: string;
}

export interface SkillSnapshotResultMessage {
  type: "skill_snapshot_result";
  runnerId: string;
  requestId: string;
  candidates?: MachineSkillCandidate[];
  snapshot?: { candidate: MachineSkillCandidate; files: SkillFile[]; digest: string; executablePaths?: string[] };
  error?: string;
}

/** One explicitly confirmed adoption of an opaque, unexpired runner discovery candidate.
 * The runner independently matches this against its current desired skill snapshot. */
export interface SkillAdoptionMessage {
  type: "skill_adoption";
  runnerId: string;
  requestId: string;
  candidate: MachineSkillCandidate;
  digest: string;
  confirmation: "explicit";
  acceptSharedImpact: boolean;
}

export interface SkillAdoptionResultMessage {
  type: "skill_adoption_result";
  runnerId: string;
  requestId: string;
  status: "adopted" | "rejected" | "recovery_required";
  operationId?: string;
  backupDirectory?: string;
  /** Echoes the adopted account-home scope. Absent means the legacy process home. */
  providerAccountId?: string;
  error?: string;
}

export interface SkillAdoptionRecoveryOperation {
  operationId: string;
  backupDirectory: string;
  sourceDirectory: string;
  name: string;
  digest: string;
  /** Opaque runner account-home identity. Absent means the legacy process home. */
  providerAccountId?: string;
  /** Present for a journal inside a Windows-hosted WSL distro; absent means the native host. */
  context?: { kind: "wsl"; distro: string };
  state: "intent_only" | "source_preserved" | "managed_linked" | "restored" | "blocked";
  detail: string;
}

export interface SkillAdoptionRecoveryMessage {
  type: "skill_adoption_recovery";
  runnerId: string;
  requestId: string;
  operation: "list" | "restore";
  operationId?: string;
  confirmation?: "explicit";
}

export interface SkillAdoptionRecoveryResultMessage {
  type: "skill_adoption_recovery_result";
  runnerId: string;
  requestId: string;
  status: "listed" | "restored" | "not_needed" | "blocked" | "recovery_required";
  operations?: SkillAdoptionRecoveryOperation[];
  operation?: SkillAdoptionRecoveryOperation;
  truncated?: boolean;
  error?: string;
}

/** A runner-owned store copy whose bytes no longer match the immutable version it was published
 * as (protocol v183), typically a hand edit made through a harness link. */
export interface SkillDriftState {
  name: string;
  /** Version digest the copy was published as. */
  digest: string;
  /** `manual` is the Manual Only copy whose SKILL.md carries the injected
   * `disable-model-invocation: true` frontmatter. */
  variant: SkillInvocationPolicy;
  /** Canonical manifest digest of the copy as it is now. Absent when the copy no longer fits the
   * skill file rules (a symlink, special file, invalid path, or oversized tree), so it cannot be
   * read back as skill content. */
  observedDigest?: string;
  /** True while the runner holds this skill's links on the edited copy instead of updating or
   * removing them. */
  held: boolean;
  /** Sanitized human-readable explanation. */
  detail?: string;
}

/** Correlated command for one drifted store copy (protocol v183). `read` returns its bounded files;
 * `restore` requires explicit confirmation and the reviewed observation, then replaces the copy
 * with verified library content (`files` for `digest`) or, when `files` is absent, discards it so
 * the machine converges to its current desired state. */
export interface SkillDriftMessage {
  type: "skill_drift";
  runnerId: string;
  requestId: string;
  operation: "read" | "restore";
  name: string;
  digest: string;
  variant: SkillInvocationPolicy;
  /** restore only: the observed digest that was reviewed; null means it was reviewed as unreadable. */
  observedDigest?: string | null;
  /** restore only: the library files of `digest`, untransformed. */
  files?: SkillFile[];
  confirmation?: "explicit";
}

export interface SkillDriftResultMessage {
  type: "skill_drift_result";
  runnerId: string;
  requestId: string;
  /** `not_needed` means the copy matches its version again. */
  status: "read" | "restored" | "not_needed" | "rejected";
  /** read only: the copy's files exactly as stored (Manual Only transform included). */
  files?: SkillFile[];
  observedDigest?: string;
  error?: string;
}

/** An edited store copy the runner moved aside instead of deleting (protocol v185): a restore
 * replaced a copy that could not be read, a writer changed the replaced copy after the swap, or the
 * swap could not be completed. It stays at `<dataDir>/skills/store/.drift-<id>`, served by no link,
 * until an owner or admin imports or discards it. */
export interface SkillKeptAsideCopy {
  /** Lowercase UUID of the store entry `.drift-<id>`. */
  id: string;
  /** Skill the copy belonged to. A copy kept aside before v185 has no record, so its name is read
   * from its SKILL.md frontmatter when the copy is readable, and is otherwise absent. */
  name?: string;
  /** Version digest and variant the copy was published as; absent for a copy kept aside before v185. */
  digest?: string;
  variant?: SkillInvocationPolicy;
  /** Epoch milliseconds when the runner kept the copy aside; absent before v185. */
  keptAsideAt?: number;
  /** Canonical manifest digest of the copy's skill files as they are now. Absent when it is not
   * readable skill content. Generated artifacts (`__pycache__`, `.DS_Store`) are not covered. */
  observedDigest?: string;
  /** A fingerprint of every entry in the copy, artifacts included: names, types, sizes, identities,
   * and modification and change times (never contents). A discard must name it, and the digest too
   * when the copy is readable. Absent when the tree exceeds the fingerprint bound or changed while
   * it was read; such a copy cannot be discarded remotely. */
  observedFingerprint?: string;
  /** Sanitized human-readable explanation, including why the copy cannot be read. */
  detail?: string;
}

/** Correlated command for one kept-aside copy (protocol v185). `read` returns its bounded files;
 * `discard` requires explicit confirmation and names the reviewed observation, and the runner
 * deletes the copy only while it still matches. */
export interface SkillKeptAsideMessage {
  type: "skill_kept_aside";
  runnerId: string;
  requestId: string;
  operation: "read" | "discard";
  id: string;
  /** discard only: the observation as the copy was reported and reviewed. The fingerprint is required;
   * the digest is present exactly when the copy was readable. */
  observedDigest?: string;
  observedFingerprint?: string;
  confirmation?: "explicit";
}

export interface SkillKeptAsideResultMessage {
  type: "skill_kept_aside_result";
  runnerId: string;
  requestId: string;
  /** `not_found` means the runner no longer has that copy. */
  status: "read" | "discarded" | "not_found" | "rejected";
  /** read only: the copy's files exactly as stored. */
  files?: SkillFile[];
  observedDigest?: string;
  /** read only: the fingerprint of every entry at the time of the read. */
  observedFingerprint?: string;
  error?: string;
}

/** One managed skill link removed during a runner reconciliation pass. */
export interface SkillLinkRemoval {
  /** Home-relative display path; never an absolute host path. */
  path: string;
  /** Sanitized human-readable explanation of why the runner removed the link. */
  reason: string;
  /** Opaque runner account-home identity. Absent means the legacy process home. */
  providerAccountId?: string;
}

export const SKILL_MAX_FILES = 64;
export const SKILL_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const SKILL_MAX_FILE_BYTES = 512 * 1024;
/** The Agent Skills maximum for a frontmatter description, also the library's stored limit. */
export const SKILL_DESCRIPTION_MAX_CHARS = 1024;

/** Bound display text to maxCharacters UTF-16 units (the `String.length` the library API checks)
 * without splitting a surrogate pair. Longer text is cut at the last word boundary that fits and
 * ends with "…", so a shortened value never ends mid-word without saying so. A single word longer
 * than the bound is cut inside the word, still with the ellipsis. */
export function shortenAtWordBoundary(value: string, maxCharacters: number): string {
  if (value.length <= maxCharacters) return value;
  const kept: string[] = [];
  let units = 0;
  for (const character of value) {
    if (units + character.length > maxCharacters - 1) break;
    kept.push(character);
    units += character.length;
  }
  const nextIsSpace = /\s/.test(value[units] ?? "");
  let end = kept.length;
  if (!nextIsSpace) {
    while (end > 0 && !/\s/.test(kept[end - 1]!)) end -= 1;
    if (end === 0) end = kept.length;
  }
  return `${kept.slice(0, end).join("").replace(/[\s,;:]+$/, "")}…`;
}

/** A skill name is also its on-disk directory name: the leading character class rejects ".",
 * "..", and every hidden-file spelling, and the class as a whole rejects path separators. */
export function validSkillName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name);
}

// Deliberately non-YAML, mirroring the runner's parseClaudeCommandMetadata stance: a bounded
// line-based `key: value` reader for exactly the two keys the library needs. Anything a YAML
// parser would accept beyond that is treated as opaque body text.
const SKILL_FRONTMATTER_MAX_BYTES = 16 * 1024;
const SKILL_FRONTMATTER_MAX_LINES = 128;

function decodedDoubleQuoted(value: string): string {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === "string") return parsed;
  } catch {
    // Not JSON: fall through to the quotes-stripped text.
  }
  return value.slice(1, -1);
}

/** The unbounded `name:` / `description:` values of a closed SKILL.md frontmatter block. */
export function readRawSkillFrontmatter(content: string): { name?: string; description?: string } {
  // A cut through a multi-byte character decodes to U+FFFD; the byte order mark is kept for the
  // replace below, so exactly one leading mark is dropped.
  const bounded = new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(new TextEncoder().encode(content).subarray(0, SKILL_FRONTMATTER_MAX_BYTES))
    .replace(/^﻿/, "");
  const lines = bounded.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const values: { name?: string; description?: string } = {};
  for (let index = 1; index < lines.length && index <= SKILL_FRONTMATTER_MAX_LINES; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "---" || line.trim() === "...") return values;
    const match = /^(name|description)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2]!.trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      // A double-quoted value is decoded as the JSON string it usually is (New Skill writes its
      // description that way, escaping quotes and line breaks), as the runner's reader does. One
      // that is not valid JSON keeps the old reading: its quotes stripped, its text as written.
      value = decodedDoubleQuoted(value).trim();
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).trim();
    }
    if (value) values[match[1] as "name" | "description"] = value;
  }
  // An unterminated frontmatter block is ordinary body text, not partially trusted metadata.
  return {};
}

/** Read `name:` / `description:` from a SKILL.md frontmatter block, bounded and best-effort, as the
 * control plane stores them (New Skill shows the same description, #2290). A description over the
 * Agent Skills limit is shortened at a word boundary with an ellipsis. */
export function readSkillFrontmatter(content: string): { name?: string; description?: string } {
  const raw = readRawSkillFrontmatter(content);
  return {
    ...(raw.name ? { name: raw.name.slice(0, SKILL_DESCRIPTION_MAX_CHARS) } : {}),
    ...(raw.description ? { description: shortenAtWordBoundary(raw.description, SKILL_DESCRIPTION_MAX_CHARS) } : {}),
  };
}

/** Plain scalars YAML would read as something other than a string (YAML 1.1 and 1.2 booleans and
 * nulls), which a valid skill name can spell. */
const YAML_PLAIN_NON_STRINGS = new Set(["y", "n", "yes", "no", "on", "off", "true", "false", "null"]);

/** A YAML double-quoted scalar that is also a JSON string, so YAML parsers and the runner's
 * JSON-based unquoting read the same text back. JSON leaves DEL, the C1 controls, the line and
 * paragraph separators, the byte order mark and the two noncharacters raw; YAML forbids or folds
 * them, so they are escaped too. A lone surrogate has no YAML spelling (its escape names no
 * character), so it becomes U+FFFD first. */
function yamlQuoted(value: string): string {
  const wellFormed = value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\ufffd");
  return JSON.stringify(wellFormed).replace(/[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Build a SKILL.md from a skill's name, description and instructions body. The frontmatter is
 * generated, never hand-edited: the description is always one double-quoted line, so line breaks,
 * colons and quotes survive both YAML parsers and the line-based readers in this repository, and
 * the name is quoted only where YAML would read it as a number, boolean or null. An empty
 * description is left out rather than written as "". */
export function skillMarkdownFromFields(input: { name: string; description: string; body: string }): string {
  const plainName = /^[a-z][a-z0-9._-]*$/.test(input.name) && !YAML_PLAIN_NON_STRINGS.has(input.name);
  const name = plainName ? input.name : yamlQuoted(input.name);
  const description = input.description ? `description: ${yamlQuoted(input.description)}\n` : "";
  const body = input.body.replace(/^\n+/, "");
  return `---\nname: ${name}\n${description}---\n\n${body}${body && !body.endsWith("\n") ? "\n" : ""}`;
}

/** Validate a relative POSIX path inside a skill directory without ever allowing an absolute,
 * parent-relative, backslashed, or drive-lettered target. Unlike normalizeSourcePath this never
 * rewrites: the exact wire path participates in the version digest and must already be canonical. */
export function validSkillFilePath(p: string): boolean {
  if (!p || p.length > 256 || /[\0-\x1f\x7f]/.test(p) || p.includes("\\")) return false;
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  const parts = p.split("/");
  if (parts.length > 8) return false;
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

/** Whether a skill file is script-like: executable in its source tree, named with an interpreter,
 * binary, or notebook extension, a command manifest (package.json scripts, Makefile, justfile,
 * Taskfile), or kept under a scripts/bin directory. Previews label these files, and Git automatic
 * updates hold any added or changed one for human review. */
export function isSkillScriptPath(path: string, executable = false): boolean {
  return executable ||
    /\.(sh|bash|zsh|fish|ksh|csh|tcsh|nu|command|py|pyw|pyc|pyz|ipynb|rb|pl|pm|php|js|mjs|cjs|jsx|ts|mts|cts|tsx|coffee|lua|tcl|r|jl|go|java|swift|groovy|kts|csx|exs|awk|mk|ps1|psm1|psd1|bat|cmd|com|vbs|wsf|hta|reg|scr|msi|applescript|scpt|exe|dll|so|dylib|jar|wasm)$/i.test(path) ||
    /(^|\/)(package\.json|makefile|gnumakefile|justfile|taskfile\.ya?ml)$/i.test(path) ||
    /(^|\/)(scripts|bin)\//i.test(path);
}

/** A skill file that is script-like by path or mode, or whose content is a shebang script or a
 * native executable (ELF, PE, Mach-O), whatever it is named. */
export function isSkillScriptFile(file: SkillFile, executable = false): boolean {
  if (isSkillScriptPath(file.path, executable)) return true;
  if (file.encoding === "utf8") return file.content.startsWith("#!");
  // Native executables are never valid UTF-8 text, so they arrive base64-encoded.
  let head: string;
  try { head = atob(file.content.slice(0, 8)); } catch { return false; }
  return head.startsWith("#!") || head.startsWith("\x7fELF") || head.startsWith("MZ") ||
    ["\xfe\xed\xfa\xce", "\xfe\xed\xfa\xcf", "\xce\xfa\xed\xfe", "\xcf\xfa\xed\xfe", "\xca\xfe\xba\xbe"].includes(head.slice(0, 4));
}

/** How an agent can deliver a permission decision for one permission mode. */
export type ElicitationTransport =
  | "stdio-control"
  | "hook"
  | "acp-permission"
  | "app-server"
  | "none";

/** What an agent can do — drives the model/effort/slash-command UI surfaces. */
export interface AgentCapabilities {
  models: AgentModel[];
  /** Where the current model metadata came from. Cached app-server fallback is labeled in the UI. */
  modelSource?: "live" | "cached";
  /** e.g. ["low","medium","high"]; empty when the agent has no effort knob. */
  effortLevels: string[];
  slashCommands: AgentSlashCommand[];
  /** Session-scoped only (see `SessionCapabilityOverlay`); a catalog row never carries it. */
  unsupportedSlashCommands?: UnsupportedSlashCommand[];
  /** Prompt-image transport: the user can attach an image to a prompt. Says nothing about images
   * returned by a tool; see `imageToolResults`. */
  supportsImages: boolean;
  supportsApprovals: boolean;
  /** Runner-attested (#5536): this installation can predict the person's next message, by itself or
   * when Wollipog asks it to (#5539). */
  supportsPromptSuggestions?: boolean;
  /**
   * Runner-attested (protocol v179): this installation's MCP client hands `image` content from a
   * tool result to the model as image input, for every catalog model that does not advertise its
   * own `inputModalities`. A model that advertises them without `image` is still excluded.
   *
   * Independent of `supportsImages`: Claude Code derives that from its stream-json prompt contract,
   * which describes sending an image, not receiving one from a tool. Absent means unknown, and
   * delegated UI evidence review treats unknown as unsupported. Catalog truth about the
   * installation, so a session snapshot never drops it.
   */
  imageToolResults?: boolean;
  /** Private compatibility identity for this exact installation, never a runtime attestation.
   * Only a runner that re-proved its Claude Code media-only reviewer emits it, alongside
   * `mediaReviewerAttestation`. Native admission/delivery/quality proof remains separate. */
  pacedVideoReviewContract?: import("./paced-video-review.js").PacedVideoReviewPeerContract;
  /** Installed Claude Code media-only reviewer this runner can launch (#1321). Present only with
   * the contract above and a provisioned dedicated reviewer key; never live validation. */
  mediaReviewerAttestation?: import("./paced-video-review-windows.js").ClaudeMediaReviewerAttestation;
  /** Provider exposes a receipted primitive that incorporates input into the active turn. */
  supportsSteering?: boolean;
  /** Provider can mint an independent conversation from its current/history checkpoint. */
  supportsConversationFork?: boolean;
  /** Resolved Claude CLI help attests how to rebuild instructions on the same conversation. */
  claudeMutableSystemPromptFlag?: "--system-prompt-recording" | "--system-prompt-snapshot";
  /** Approval presets (claude: default|acceptEdits|plan|…; codex: untrusted|on-request|never). */
  permissionModes?: string[];
  /** ACP only (#4779): the bounded name and description for each mode in the live session.
   * The runner identifies its own descriptions, such as Antigravity's worktree Auto fallback.
   * Mode ids otherwise belong to the agent. Additive; older peers ignore it. */
  agentPermissionModes?: Array<{ id: string; name: string; description?: string; source?: "runner" }>;
  /** How approvals reach the UI per permission mode. Absent = not probed (unknown, not false). */
  elicitation?: Partial<Record<string, ElicitationTransport[]>>;
  /**
   * Runner-attested: this installation can launch the Orchestrator ROLE additively, with the
   * ordinary provider permissions a normal session would use.
   *
   * Deliberately independent of the `"orchestrator"` entry in `permissionModes`, which advertises
   * something else — that the COUPLED PRESET is launchable here, including its Strict Project
   * Isolation filesystem-boundary requirements. The two genuinely diverge: a Pi installation with
   * the verified Agent Control bridge on a runner using the default `provider` execution isolation
   * can launch the additive role but not the preset, so reading the preset advertisement as the
   * role advertisement is a false negative (#1294).
   *
   * Additive field: older peers ignore it, and no new protocol version is needed beyond v163,
   * because only a v163+ runner publishes it and the per-harness gates in
   * `ORCHESTRATOR_ADDITIVE_CAPABILITY` already tell the control plane which runner protocol each
   * harness's additive shape requires. Catalog truth, not session truth: a session capability
   * snapshot never narrows it.
   */
  orchestratorAdditive?: boolean;
}

/** Native drivers publish only session-scoped truth. Their catalog capabilities remain live runner
 * truth and must not be frozen into a long-lived session snapshot. An explicitly empty command
 * list is authoritative for that session; an absent field continues to inherit the catalog. */
export interface SessionCapabilityOverlay {
  /** v263: this session's next explicit Restart retains an established conversation. Missing is
   * unknown and must be treated as false; a never-run or unsupported session reports false. */
  restartResumesConversation?: boolean;
  elicitation?: NonNullable<AgentCapabilities["elicitation"]>;
  slashCommands?: AgentSlashCommand[];
  /** Commands the agent lists that can't run inside Wollipog (a terminal-only command such as
   * Claude Code's `/doctor`, #1224). They never appear in a command menu, but a client that
   * resolves one typed in full shows `reason` instead of sending it. Additive: a client that
   * ignores the field sends such a token as text, as it did before. */
  unsupportedSlashCommands?: UnsupportedSlashCommand[];
  /** Runtime transport truth can be narrower than the discovered native agent catalog. */
  supportsSteering?: boolean;
}

export type SessionCapabilities = (AgentCapabilities & SessionCapabilityOverlay) | SessionCapabilityOverlay;

/** A catalog-only marker that advertises runner-owned orchestration without inventing provider
 * controls before an ACP session has negotiated them. Consumers must not treat its empty arrays
 * as authoritative ACP model/effort/command catalogs. */
export function isOrchestratorOnlyCapabilities(
  capabilities: AgentCapabilities | undefined,
): boolean {
  const modes = capabilities?.permissionModes;
  const transports = capabilities?.elicitation?.orchestrator;
  return capabilities !== undefined && capabilities.models.length === 0 &&
    capabilities.effortLevels.length === 0 && capabilities.slashCommands.length === 0 &&
    modes?.length === 1 && modes[0] === "orchestrator" &&
    transports?.length === 1 && transports[0] === "none";
}

/** Overlay session-scoped transport truth onto the current catalog. ACP snapshots carry a full
 * capability object and remain authoritative for their provider-native session controls. */
export function mergeSessionCapabilities(
  catalog: AgentCapabilities | undefined,
  session: SessionCapabilities | undefined,
): AgentCapabilities | undefined {
  if (!session) return isOrchestratorOnlyCapabilities(catalog) ? undefined : catalog;
  // A restart fact alone does not mean ACP has negotiated any provider controls.
  if (isOrchestratorOnlyCapabilities(catalog) && !("models" in session) &&
      Object.keys(session).every((field) => field === "restartResumesConversation")) return undefined;
  // `orchestratorAdditive` and `imageToolResults` are runner-attested catalog truth about the
  // installation, not something a session snapshot observes, so even a full provider-native
  // snapshot must not drop them.
  if ("models" in session) {
    const inheritAdditive = catalog?.orchestratorAdditive !== undefined && session.orchestratorAdditive === undefined;
    const inheritImageToolResults = catalog?.imageToolResults !== undefined && session.imageToolResults === undefined;
    return inheritAdditive || inheritImageToolResults
      ? {
          ...session,
          ...(inheritAdditive ? { orchestratorAdditive: catalog!.orchestratorAdditive } : {}),
          ...(inheritImageToolResults ? { imageToolResults: catalog!.imageToolResults } : {}),
        }
      : session;
  }
  if (!catalog) return undefined;
  return {
    ...catalog,
    ...(Object.hasOwn(session, "elicitation") ? { elicitation: session.elicitation } : {}),
    ...(Object.hasOwn(session, "slashCommands") ? { slashCommands: session.slashCommands } : {}),
    ...(Object.hasOwn(session, "unsupportedSlashCommands")
      ? { unsupportedSlashCommands: session.unsupportedSlashCommands }
      : {}),
    ...(Object.hasOwn(session, "supportsSteering") ? { supportsSteering: session.supportsSteering } : {}),
    ...(Object.hasOwn(session, "restartResumesConversation")
      ? { restartResumesConversation: session.restartResumesConversation } : {}),
  };
}

/** Rolling-upgrade-safe provider fork gate. Codex app-server shipped before the generic bit;
 * Claude and Pi must explicitly prove their native fork surfaces through discovery. */
export function providerSupportsConversationFork(
  driver: AgentDriverKind,
  capabilities?: AgentCapabilities,
): boolean {
  return driver === "codex-app-server" ||
    ((driver === "claude-code" || driver === "pi") && capabilities?.supportsConversationFork === true);
}

export type CodexAppServerFailureCode =
  | "codex_unavailable"
  | "version_unverified"
  | "probe_timeout"
  | "probe_failed"
  | "app_server_unavailable"
  | "contract_mismatch"
  /** v259 (#3843): Codex's own command sandbox cannot start on this host, for example because
   * the kernel does not let unprivileged processes create user namespaces. */
  | "codex_sandbox_unavailable";

export interface CodexAppServerFailure {
  code: CodexAppServerFailureCode;
  /** Safe, bounded operator-facing detail. Never includes environment values or credentials. */
  message: string;
  retryable?: boolean;
}

/** Discovery result for the resolved Codex CLI launch in one runner context. */
export interface CodexAppServerCapabilities {
  status: "supported" | "unsupported" | "unavailable";
  installedVersion?: string;
  appServerAvailable: boolean;
  transport?: "stdio";
  /** How discovery established support. `help-and-version` is not a generated-schema check. */
  verification?: "help-and-version" | "generated-schema";
  /** Stable identifier for the pinned required-method contract used to interpret this result. */
  contractFingerprint?: string;
  /** Hash/fingerprint of a schema actually generated from this installation, when performed. */
  schemaFingerprint?: string;
  /** This installation satisfies the separately verified ephemeral, no-tool session-naming contract. */
  sessionNaming?: boolean;
  /** This installation can run tool-less Decision calls with an enforced output schema (#4101). */
  decisionCalls?: boolean;
  /** This installation can enforce Guardian-backed automatic review for Orchestrator turns. */
  orchestratorApproval?: {
    status: "supported" | "unsupported";
    /** Actionable, secret-free upgrade guidance when the installed CLI is too old. */
    failure?: string;
  };
  failure?: CodexAppServerFailure;
  /** The latest check got no answer, so this row still shows what the same installation proved at
   * `verifiedAt`, for the runner's few automatic retries only. Display data that grants nothing.
   * Additive: an older peer ignores it and sees the supported row that this still is. */
  revalidation?: { failure: CodexAppServerFailure; verifiedAt: number };
}

export type ClaudeCodeFailureCode =
  | "claude_unavailable"
  | "version_unverified"
  | "probe_timeout"
  | "probe_failed"
  | "unauthenticated"
  | "unsupported_mode";

export interface ClaudeCodeFailure {
  code: ClaudeCodeFailureCode;
  /** Safe, bounded operator-facing detail. Never includes command output, paths, or credentials. */
  message: string;
  retryable?: boolean;
}

export interface ClaudeCodeAuth {
  status: "authenticated" | "unauthenticated" | "unknown";
  /** Safe auth mechanism classification. Raw auth-status JSON is never persisted. */
  method?: "claude.ai" | "console" | "api_key" | "oauth_token" | "gateway" | "unknown";
  provider?: "firstParty" | "bedrock" | "vertex" | "gateway" | "unknown";
  billingSource: "subscription" | "api" | "bedrock" | "vertex" | "gateway" | "unknown";
  /** Bounded, non-secret plan label reported by `claude auth status` (for example, "max"). */
  subscriptionType?: string;
}

/** Discovery result for one resolved Claude Code CLI launch. */
export interface ClaudeCodeCapabilities {
  status: "ready" | "unauthenticated" | "unsupported" | "unavailable";
  installedVersion?: string;
  verification?: "version-help-auth-status";
  launchSource?: "path" | "common-dir" | "version-manager" | "login-shell";
  effortLevels: string[];
  permissionModes: string[];
  streamJsonInput: boolean;
  streamJsonImages: boolean;
  controlProtocol: boolean;
  forkSession: boolean;
  replayUserMessages: boolean;
  /** The installed CLI advertises every fail-closed flag required by runner-hosted title generation. */
  sessionNaming?: boolean;
  /** The naming flags plus `--json-schema`: tool-less Decision calls with an enforced schema (#4101). */
  decisionCalls?: boolean;
  mutableSystemPromptFlag?: "--system-prompt-recording" | "--system-prompt-snapshot";
  /** The installed CLI lists `--prompt-suggestions` (#5538). */
  promptSuggestions?: boolean;
  auth: ClaudeCodeAuth;
  failure?: ClaudeCodeFailure;
}

/** Proof obligations a provider-owned Native TUI must meet before Wollipog may attribute usage.
 * These are deliberately fixed identifiers: discovery never forwards provider output, terminal
 * text, local paths, prompts, or history into runner metadata. */
export type NativeTuiAccountingRequirement =
  | "authoritative_usage_events"
  | "pre_first_turn_binding"
  | "stable_event_identity"
  | "replay_watermark"
  | "gap_detection";

/** Live-discovered boundary for provider-owned interactive terminals. This diagnostic is not an
 * accounting capability: an incomplete provider contract always remains unavailable, and no
 * caller may use it to relax Native TUI budget or usage guardrails. */
export interface NativeTuiAccountingBoundary {
  status: "unavailable";
  provider: "claude-code" | "codex";
  installedVersion?: string;
  verification: "live-cli-contract" | "provider-not-installed";
  /** Where the nearest structured usage signal exists; neither value is the launched Native TUI. */
  nearestStructuredSurface: "print-mode-only" | "separate-app-server" | "none";
  missingRequirements: NativeTuiAccountingRequirement[];
}

/** Compatible fallback and supported upper bound for a parent's concurrent live children. */
export const DEFAULT_LIVE_CHILD_LIMIT = 4;
export const MAX_LIVE_CHILD_LIMIT = 64;

/** Effective concurrent child admission state. Terminal and archived children release slots. */
export interface LiveChildCapacity {
  limit: number;
  occupied: number;
  remaining: number;
}

/** Resolved per-session knobs (model / reasoning effort / service tier / approval preset). */
export interface SessionConfig {
  /** Control-plane-owned concurrent live-child cap. Terminal or archived children do not occupy
   * a slot, but their already-reserved usage remains part of parent ceiling accounting. */
  maxChildSessions?: number;
  model?: string;
  effort?: string;
  /** Codex service-tier id. `default` means standard speed; identifiers remain provider-defined. */
  serviceTier?: string;
  permissionMode?: string;
  /** Absolute accumulated-cost threshold (USD). A v47 runner cancels at the first observable
   * crossing; the control plane parks and asks. Older runners retain between-turn enforcement. */
  costBudgetUsd?: number;
  /** Absolute distinct-tool-call threshold. A v47 runner cancels at the first observable crossing;
   * the control plane parks and asks. Absent ⇒ unlimited; ≤0 in setConfig clears the limit. */
  maxToolCalls?: number;
  /** Ascending cost amounts (USD) below the hard budget at which the control plane parks the
   * session once with a Continue/Stop card. Approving records the checkpoint; declining stops the
   * turn without recording it, so the next turn over the same amount asks again. Empty ⇒ none.
   * Control-plane owned; runners ignore it (v105+). */
  costCheckpointsUsd?: number[];
}

/** Whether a session coordinates child sessions. Independent of the
 * provider permission mode: an Orchestrator adds Wollipog's campaign tools, instructions, and
 * scoped credential on top of whatever the harness would otherwise receive. An `assistant`
 * session (v383, #4663) backs one Wollipog Assistant thread: only its thread creates it, it gets
 * no agent-control credential, and it is never converted to another role. */
export type SessionRole = "normal" | "orchestrator" | "assistant";

export interface SessionRoleConversionReceipt {
  conversionId: string;
  state: "prepared" | "applied";
}

export interface SessionRoleConversionView {
  targetRole: SessionRole;
  phase: "preparing" | "committing";
}

export interface SessionRoleConversionPreview {
  currentRole: SessionRole;
  targetRole: SessionRole;
  available: boolean;
  canRetry?: boolean;
  reason?: string;
  /** Present when an outdated runner causes `reason`; the sentence never names them. */
  requiredRunnerProtocolVersion?: number;
  runnerProtocolVersion?: number | null;
  permissionMode: string | null;
  orchestratorPolicy?: OrchestratorCampaignPolicy;
  orchestratorCapabilities?: OrchestratorSettingsCapabilities;
  /** A nested session inherits its controlling campaign; it cannot shadow that policy. */
  policyInherited?: boolean;
  /** Structural checks passed, but these editable settings need correction before confirmation. */
  policyError?: string;
}

export interface PrepareSessionRoleMessage {
  type: "prepare_session_role";
  requestId: string;
  sessionId: string;
  conversionId: string;
  expectedRole: SessionRole;
  targetRole: SessionRole;
  permissionMode: string | null;
  /** Discovery-owned baseline, with no prior runner-injected role arguments. */
  command: string;
  args: string[];
  claudeMutableSystemPromptFlag?: "--system-prompt-recording" | "--system-prompt-snapshot";
  orchestrator?: OrchestratorLaunchPolicy;
}

export interface CommitSessionRoleMessage {
  type: "commit_session_role";
  requestId: string;
  sessionId: string;
  conversionId: string;
}

export interface SessionRoleResultMessage {
  type: "session_role_result";
  requestId: string;
  sessionId: string;
  conversionId: string;
  ok: boolean;
  /** A provider retirement is not yet confirmed; keep the intent and retry reconciliation. */
  pending?: boolean;
  receipt?: SessionRoleConversionReceipt;
  error?: string;
}

/** The legacy coupled provider policy: `permissionMode` carries this literal when the harness
 * launches with the runner-owned Orchestrator preset (strict isolation, Codex, Pi, ACP, Native
 * TUI, and sessions created before the role became independent). A v160 native Claude Code
 * Orchestrator keeps an ordinary permission mode instead. */
export const ORCHESTRATOR_PRESET_PERMISSION_MODE = "orchestrator";

/** Effective role of a persisted session. Control planes predating v160 omit `role`, where the
 * coupled preset value in `permissionMode` was the only representation of the role. */
export function sessionRole(
  session: { role?: SessionRole | null; permissionMode?: string | null },
): SessionRole {
  if (session.role === "orchestrator" || session.role === "normal" || session.role === "assistant") return session.role;
  return session.permissionMode === ORCHESTRATOR_PRESET_PERMISSION_MODE ? "orchestrator" : "normal";
}

/** Whether a launch carries the Orchestrator role. A v144+ control plane always sends the launch
 * policy for an Orchestrator; older peers encoded the role only as the coupled preset. */
export function isOrchestratorLaunch(
  spec: { config?: { permissionMode?: string } | null; orchestrator?: unknown },
): boolean {
  return spec.orchestrator != null || spec.config?.permissionMode === ORCHESTRATOR_PRESET_PERMISSION_MODE;
}

/** Whether a launch uses the coupled Orchestrator preset rather than an ordinary provider mode. */
export function usesOrchestratorPresetPermissions(
  config: { permissionMode?: string | null } | null | undefined,
): boolean {
  return config?.permissionMode === ORCHESTRATOR_PRESET_PERMISSION_MODE;
}

/** Harnesses whose Orchestrator role can be additive, each with the capability gate that carries
 * its launch shape. Claude Code landed in v160; the Codex drivers in v162; Pi in v163. Every other
 * driver still requires the coupled preset, so it has no entry here — notably `acp`, whose
 * provider-mode permission contract was audited and found not sound (ADR 0010). */
export const ORCHESTRATOR_ADDITIVE_CAPABILITY = {
  "claude-code": "orchestratorAdditiveRole",
  codex: "orchestratorAdditiveCodex",
  "codex-app-server": "orchestratorAdditiveCodex",
  pi: "orchestratorAdditivePi",
} as const satisfies Partial<Record<string, keyof typeof RUNNER_CAPABILITY_MIN_PROTOCOL>>;

/** The runner capability a driver needs to launch the Orchestrator role additively, or `undefined`
 * when that harness only supports the coupled preset. */
export function orchestratorAdditiveCapability(
  driver: string | null | undefined,
): keyof typeof RUNNER_CAPABILITY_MIN_PROTOCOL | undefined {
  return (ORCHESTRATOR_ADDITIVE_CAPABILITY as Record<string, keyof typeof RUNNER_CAPABILITY_MIN_PROTOCOL>)[driver ?? ""];
}

/**
 * Whether an agent installation advertises that it can launch the Orchestrator role ADDITIVELY.
 * The single rule read by session creation, session restart, and the New Session dialog, so none of
 * them can drift from the others.
 *
 * A v163+ runner attests this directly with `orchestratorAdditive`. Older runners predate that flag,
 * so for Claude Code and the Codex drivers the coupled-preset advertisement stands in for it: those
 * harnesses' preset preconditions are a superset of their additive ones, so the substitution can
 * only be conservative.
 *
 * Pi is deliberately excluded from that fallback. Its preset advertisement additionally requires the
 * Strict Project Isolation filesystem boundary, which the additive role does not need — reading one
 * as the other is exactly the false negative #1294 fixes — and no pre-v163 runner has an additive Pi
 * launch shape at all, so there is nothing to be compatible with.
 */
export function advertisesOrchestratorAdditiveRole(
  driver: string | null | undefined,
  capabilities: Pick<AgentCapabilities, "permissionModes" | "orchestratorAdditive"> | undefined,
): boolean {
  if (!orchestratorAdditiveCapability(driver)) return false;
  if (capabilities?.orchestratorAdditive === true) return true;
  return driver !== "pi" && capabilities?.permissionModes?.includes(ORCHESTRATOR_PRESET_PERMISSION_MODE) === true;
}

/** Human-owned delegation level for an eligible supervising session. */
export type ParentControlMode = "off" | "questions" | "questions_and_approvals";

/** Workflow gates that can be delegated independently. Unknown categories always fail closed. */
export const WORKFLOW_DECISION_CATEGORIES = [
  "implementation_question",
  "pr_merge",
  "merged_branch_deletion",
  "follow_up_issue_publication",
  "ui_evidence_approval",
  /** #3369: more cross-model review rounds for a pull request whose epoch used its round budget
   * including after an upvote when the head changed. Human-owned unless a Parent Control grant
   * delegates it; Full Control never takes it on its own. */
  "review_round_extension",
] as const;
export type DelegatableWorkflowDecisionCategory = typeof WORKFLOW_DECISION_CATEGORIES[number];
/** Issue closure is permanently human-owned and never appears in delegation settings. */
/** `campaign_follow_up_admission` (#2940): one follow-up past the campaign's approval limit. The server
 * creates it when the Orchestrator accepts that follow-up; only the campaign's Human decides it. */
/** `owner_decision` (#4064): a Full Control root's question for its campaign's owner, created only
 * through request_owner_decision. Always the person's: no agent can answer, approve or resolve it. */
/** `location_switch` (#4138): a regular session's request to continue its task in another Project
 * Location of the repository it belongs to. Created only through request_location_switch; only the
 * session's owner decides it, and the requester executes the exact approved target. */
/** `campaign_repository_addition` (#4117): an Orchestrator's request to add one Project Location's
 * repository to its campaign. Created only through request_campaign_repository_addition after the
 * server inspects that Location; always the campaign owner's, in Full Control and Custom alike, and
 * the Orchestrator carries out only the exact approved Location. */
export type WorkflowDecisionCategory = DelegatableWorkflowDecisionCategory | "issue_closure" | "campaign_issue_scope" | "automation_creation" |
  "campaign_follow_up_admission" | "owner_decision" | "location_switch" | "campaign_repository_addition" | "campaign_recovery" | "review_attempt_recovery" |
  import("./forge-decision-action.js").RequesterForgeDecisionCategory;
export type WorkflowDecisionAuthority = "human" | "orchestrator";

export type ParentControlDecisionPolicy = Record<DelegatableWorkflowDecisionCategory, WorkflowDecisionAuthority>;

/** Revision is assigned by the control plane and changes whenever any category assignment does. */
export interface ParentControlPolicy {
  revision: number;
  decisions: ParentControlDecisionPolicy;
}

/** Categories added after policies were already stored and sent: a policy that predates one has no
 * key for it, and it reads as human-owned there. Any other missing or unknown key fails closed. */
export const LATER_WORKFLOW_DECISION_CATEGORIES: readonly DelegatableWorkflowDecisionCategory[] = ["review_round_extension"];

/** A complete per-category policy from `value`, or null when it is malformed (see
 * LATER_WORKFLOW_DECISION_CATEGORIES). `fill` is the value an older policy's missing category takes;
 * `valid` checks each present value. */
export function completeWorkflowDecisionRecord<T>(
  value: unknown, fill: T, valid: (entry: unknown) => entry is T,
): Record<DelegatableWorkflowDecisionCategory, T> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const known = WORKFLOW_DECISION_CATEGORIES as readonly string[];
  if (Object.keys(record).some((key) => !known.includes(key))) return null;
  const complete = {} as Record<DelegatableWorkflowDecisionCategory, T>;
  for (const category of WORKFLOW_DECISION_CATEGORIES) {
    const entry = record[category];
    if (entry === undefined && LATER_WORKFLOW_DECISION_CATEGORIES.includes(category)) {
      complete[category] = fill;
    } else if (valid(entry)) {
      complete[category] = entry;
    } else {
      return null;
    }
  }
  return complete;
}

/** A complete decision policy, an older one's later categories human-owned; null when malformed. */
export function completeParentControlDecisions(value: unknown): ParentControlDecisionPolicy | null {
  return completeWorkflowDecisionRecord<WorkflowDecisionAuthority>(value, "human",
    (entry): entry is WorkflowDecisionAuthority => entry === "human" || entry === "orchestrator");
}

export const HUMAN_ONLY_PARENT_CONTROL_POLICY: ParentControlDecisionPolicy = {
  implementation_question: "human",
  pr_merge: "human",
  merged_branch_deletion: "human",
  follow_up_issue_publication: "human",
  ui_evidence_approval: "human",
  review_round_extension: "human",
};

/** User-owned defaults for how a newly created Orchestrator campaign manages children. `null`
 * means capability-driven automatic selection within the preceding fixed level, if any. */
export interface OrchestratorBehaviorDefaults extends Partial<OrchestratorReviewPolicy> {
  childHarness: AgentHarnessIdentity | null;
  childModel: string | null;
  childEffort: string | null;
  maximumConcurrentChildren: number;
  followUps: "recommend_only" | "execute_approved";
  completion: "retain" | "stop_and_archive";
}

export interface OrchestratorDelegationDefaults {
  /** Existing descendant question/approval delegation remains a separate, explicit axis. */
  parentControl: ParentControlMode;
  decisions: ParentControlDecisionPolicy;
}

export interface OrchestratorExecutionDefaults {
  /** Enforce the legacy scratch-only project boundary with an attested OS/provider sandbox. */
  strictProjectIsolation: boolean;
  /**
   * Launch with only Wollipog's management tools as integrations: no user-configured MCP servers,
   * hooks, plugins, apps, extensions, skills, prompt templates, or ambient context files.
   *
   * Deliberately independent of both the role and the project boundary. The provider permission
   * mode, built-in tool inventory, sandbox/approval behaviour, and working directory are exactly
   * those of the equivalent additive launch. Strict Project Isolation and every coupled-preset
   * launch already remove integrations, so their effective value is always `true`.
   */
  integrationIsolation: boolean;
}

/** Runner launch policy for one Orchestrator session. Issue numbers are admitted only from the
 * authenticated human's explicit initial request or confirmed scope change; they are not user defaults and an
 * agent-created nested session may only inherit, never mint or broaden, the root scope. */
export interface OrchestratorLaunchPolicy extends OrchestratorExecutionDefaults {
  issueNumbers?: number[];
  issueScope?: CampaignIssueScope;
  /** Server-synchronized diagnostic boundary; never a provider permission grant. */
  control?: CampaignControl;
  /** v310 (#3363): the campaign root's policy revision `control` was read at, which orders it. */
  controlRevision?: number;
}

export interface OrchestratorDefaults {
  /** Future-campaign UI preference only. Omission means Custom; never a human authority grant. */
  controlMode?: import("./campaign-authority.js").CampaignControlMode;
  /** Saved Full Control campaign envelope the launch summary proposes. A default only: each launch
   * still needs its own Human authorization. On update, omission keeps the saved value; null clears it. */
  campaignBudget?: OrchestratorCampaignBudgetDefault | null;
  behavior: OrchestratorBehaviorDefaults;
  delegation: OrchestratorDelegationDefaults;
  execution: OrchestratorExecutionDefaults;
}

export interface OrchestratorCampaignBudgetDefault {
  costUsd: number;
  toolCalls: number;
}

export function validOrchestratorCampaignBudgetDefault(value: unknown): value is OrchestratorCampaignBudgetDefault {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const budget = value as Record<string, unknown>;
  return Object.keys(budget).every((key) => key === "costUsd" || key === "toolCalls") &&
    typeof budget.costUsd === "number" && Number.isFinite(budget.costUsd) && budget.costUsd > 0 && budget.costUsd <= 1_000_000 &&
    Number.isSafeInteger(budget.toolCalls) && (budget.toolCalls as number) > 0 && (budget.toolCalls as number) <= 10_000_000;
}

export const DEFAULT_ORCHESTRATOR_DEFAULTS: OrchestratorDefaults = {
  behavior: {
    ...DEFAULT_ORCHESTRATOR_REVIEW_POLICY,
    childHarness: null,
    childModel: null,
    childEffort: null,
    maximumConcurrentChildren: DEFAULT_LIVE_CHILD_LIMIT,
    followUps: "recommend_only",
    completion: "retain",
  },
  delegation: {
    parentControl: "questions_and_approvals",
    decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY },
  },
  execution: { strictProjectIsolation: false, integrationIsolation: false },
};

export type OrchestratorPolicySource =
  | "system_default"
  | "user_default"
  | "session_override"
  | "compatibility_fallback"
  | "legacy_session"
  | "active_campaign";

export interface OrchestratorPolicySources {
  behavior: { [K in keyof OrchestratorBehaviorDefaults]: OrchestratorPolicySource };
  delegation: {
    parentControl: OrchestratorPolicySource;
    decisions: Record<DelegatableWorkflowDecisionCategory, OrchestratorPolicySource>;
  };
  execution: Record<keyof OrchestratorExecutionDefaults, OrchestratorPolicySource>;
}

/** Immutable-at-creation campaign snapshot. Active human changes replace only the affected field
 * and source; editing user defaults never reaches an existing session. */
export interface OrchestratorCampaignPolicy extends OrchestratorDefaults {
  /** Capability-gated child review snapshots. Older policies omit it and retain legacy resolution. */
  reviewPolicySnapshotVersion?: 1;
  version: 1;
  /** `harness`: a fixed Child Harness admits any row of the same harness on every Machine (#3247).
   * Absent on campaigns created earlier, which keep enforcing the exact Machine-local agent id. */
  childHarnessMatch?: "harness";
  /** How many times a person changed the campaign behavior after launch (#3580), the compare-and-set
   * revision of that change. Separate from the Parent Control revision on purpose: a Full Control
   * boundary is pinned to that one, and none of these values is part of it. Absent means 0. */
  behaviorRevision?: number;
  /** Server-owned human authorization. Never accepted from child config or ordinary prompts. */
  control?: CampaignControl;
  /** Project Locations the launch inspection left out of the repository boundary (#4117), each with
   * its fixed reason. Server-owned and informational: it grants nothing. */
  excludedLocations?: import("./project-location-inspection.js").CampaignExcludedLocation[];
  /** Repositories refused for a Location's runner version (#4319), kept whatever later happens to
   * that Location's exclusion. Server-owned: it only ever refuses. */
  refusedRepositories?: import("./project-location-inspection.js").CampaignRefusedRepository[];
  /** Locations excluded on a runner below the gates' floor, or of no known version, whose repository
   * no read has named (#4319). While one is still in the Project, every repository without an entry is
   * refused. Server-owned: only a read that resolves it (names its repository, joins it, or reads it on
   * a current runner) ends it, so a failed read, an update before the read, a revoke or a
   * re-authorization never does. */
  unreadLocations?: Array<{ locationId: string; name: string }>;
  /** Which of `unreadLocations` count only by the owner's consent (#4319): someone else's Location the
   * owner saw excluded before Start, or brought in with Include in Campaign. A revoke withdraws that
   * consent, so the owner can always end a refusal resting on a runner or Location they don't control.
   * A separate list, so a control plane that doesn't know it keeps every unread record. */
  unreadByConsent?: string[];
  /** Set when a stored `excludedLocations` wasn't a list at all (#4319), so nothing showed what it
   * refused: each Location of the campaign's Project on a runner below the gates' floor counts as
   * unread, and startup writes those into `unreadLocations` and clears this. It only ever refuses. */
  exclusionsLost?: true;
  /** What the Full Control launch or enable that set `control` disclosed about capabilities and
   * evidence (#2940). Server-owned and informational: it grants nothing, a revoke to Custom drops
   * it, and a campaign authorized before it existed has none. */
  launchDisclosure?: import("./campaign-control-launch.js").CampaignLaunchDisclosure;
  /** Locations other people added mid-campaign, waiting for the owner's Include in Campaign (#4117). */
  pendingLocations?: import("./project-location-inspection.js").CampaignPendingLocation[];
  /** Locations of repositories the owner's first message left out (#4117): they don't join. */
  availableLocations?: import("./project-location-inspection.js").CampaignAvailableLocation[];
  /** The Locations that joined the boundary after launch, newest last, bounded (#4117). */
  locationJoins?: import("./project-location-inspection.js").CampaignLocationJoin[];
  /** A Custom campaign's repositories (#4117): its own Location's repository first, then those its
   * Project verified when it was created (#4118) and those its owner approved adding. Full Control
   * keeps them in its authority boundary instead. */
  repositories?: import("./campaign-authority.js").CampaignBoundaryRepository[];
  /** The epic a Custom campaign's first message names, once its seed (below) found one; a proposal
   * seed, never authority. */
  issueScopeProposalEpic?: number;
  /** A Custom campaign's epic seed, read from its first message by the Decision Model (#4104). */
  issueScopeSeed?: CampaignIssueScopeSeed;
  /** Finite GitHub issue-write scope admitted from the initial request or an exact human-approved scope change. */
  issueNumbers?: number[];
  issueScope?: CampaignIssueScope;
  /** Set only when `issueNumbers` came from the authenticated Human's own launch request at
   * creation. A restart backfill, a child or a transcript never sets it (#2940). */
  issueNumbersSource?: "human_launch_request";
  /** The verified launch repository that `issueNumbers` were granted in when no `issueScope` exists
   * (#5084). Server-owned and lower-cased; binds seed-granted numbers so a later checkout-origin
   * change cannot rebind them to another repository. */
  issueNumbersRepository?: string;
  /** A Full Control boundary whose objective and issue scope come from its owner's first message
   * (#2940). `pending` until that message arrives, `delivering` (durably fenced) while it is being
   * delivered, then `established`, keeping the digest of the exact message. Server-owned: never
   * accepted from a request, a child or an agent. */
  firstMessageScope?: FullControlFirstMessageScope;
  sources: OrchestratorPolicySources;
}

/** Which launch limits were derived defaults rather than explicit Human ceilings. Only a derived
 * limit grows to fit the first message's issues; an explicit ceiling never changes. */
export interface FullControlDerivedLimits { acceptedFollowUps: boolean; maxIssues: boolean }

/** `contextIssueNumbers` are the verified issues the first message referenced without asking the
 * campaign to act on them (#3920): background, negated, cited or unclear. They grant nothing; the
 * owner can promote one through the existing scope review. */
export type FullControlFirstMessageScope =
  | { state: "pending"; derivedLimits?: FullControlDerivedLimits }
  /** `deliveryId` is the durable prompt command the message is admitted as, chosen before
   * admission: only that exact command, carrying the digest, can settle this delivery. */
  | { state: "delivering"; messageDigest: string; deliveryId: string; derivedLimits?: FullControlDerivedLimits; contextIssueNumbers?: number[];
      grant?: FullControlScopeGrant }
  /** `derivedLimits` beside a grant (#4102) is the current authorization's: every later
   * authorization or revoke replaces it, so a limit a person has since set is never treated as derived. */
  | { state: "established"; messageDigest: string; establishedAt: number; contextIssueNumbers?: number[]; grant?: FullControlScopeGrant;
      derivedLimits?: FullControlDerivedLimits;
      /** The Orchestrator's admitted initial scope (#4282), once a grant of status `proposal` has one. */
      initialScope?: import("./scope-proposal.js").FullControlInitialScope };

/** A selection without a stated count gets this many issues, capped by an explicit Maximum Issues (#4102). */
export const SCOPE_GRANT_DEFAULT_SELECTION_COUNT = 3;

/** Why a number the Decision Model returned grants nothing (#4102): it is not written in the
 * message as a digit string, it belongs to a repository outside the campaign's boundary, the
 * runner did not read it as an issue of the campaign repository, it ends a range the message does
 * not write as one, it is in a range too wide to expand, or an explicit Maximum Issues left no room
 * for it. */
export type ScopeGrantDropReason = "not_in_message" | "other_repository" | "not_an_issue" | "range_not_in_message" | "range_too_wide" | "over_ceiling";

/** Issues the owner's first message asked the campaign to choose (#4102), as the Decision Model
 * read them. `count` is the ceiling selection admissions count against, never follow-up room;
 * `defaulted` when the message stated none (`SCOPE_GRANT_DEFAULT_SELECTION_COUNT`), `capped` when an
 * explicit Maximum Issues lowered it. `criteria` and `constraints` are the model's short paraphrase
 * of the owner's words and grant nothing by themselves. */
export interface ScopeGrantSelection {
  repository: string;
  count: number;
  defaulted: boolean;
  /** The count the message stated, when it stated one. */
  requestedCount?: number;
  capped?: true;
  /** The owner set `count` in Campaign Status (#4102), replacing the extracted or defaulted one. */
  setByOwner?: true;
  criteria: string;
  constraints: string[];
}

/** The typed scope grant the Decision Model extracted from the owner's exact first message
 * (#4102), after the server's deterministic floors. Bound to the message digest beside it and
 * stored with the boundary the message established; server-owned, never accepted from a request.
 *
 * `granted`: the verified named issues became the scope and its epics, and the ceilings below hold.
 * `uncertain` or `failed`: the model answered `uncertain`, or failed after its bounded retries or
 * non-transiently. The scope is empty, the ceilings are the launch's, and no text-parsed reference
 * is granted or shown; the Orchestrator's scope proposal goes to one typed, person-owned approval. */
export interface FullControlScopeGrant {
  version: 1;
  /** `proposal` (#4282): the server read nothing from the message. The scope starts empty and the
   * Orchestrator proposes it; `namedIssues` is empty and the ceilings are the launch's. */
  status: "granted" | "uncertain" | "failed" | "proposal";
  /** The audited Decision occurrence; absent only when no Decision Model runtime was available. */
  occurrenceId?: string;
  /** The model's verdict reason, for a granted or uncertain grant. */
  reason?: string;
  failureClass?: DecisionErrorClass;
  /** The Decision Model that answered, without credentials. */
  target?: DecisionModelResolvedTarget;
  /** Verified explicit issues the grant scoped, in the campaign repository. */
  namedIssues: number[];
  dropped?: Array<{ repository: string; number: number; reason: ScopeGrantDropReason }>;
  selection?: ScopeGrantSelection;
  /** The hard ceilings: a repository in the campaign's boundary, the issue limit (named issues,
   * the selection count and follow-up room), and the operations the message left. */
  ceilings: {
    repositories: string[];
    maxIssues: number;
    maxIssuesSource: "derived" | "explicit";
    operations: CampaignAuthorityOperation[];
    /** Present when the message narrowed the launch's operations. */
    removedOperations?: CampaignAuthorityOperation[];
  };
}

/** A campaign's status (#4146; see campaign-activity.ts for the precedence): `waiting_human`
 * (Waiting for You), `active` (Campaign Active: work is actually running), `complete_needs_cleanup`
 * (Complete, Needs Cleanup: delivered, idle, housekeeping owed), `verified_complete` (Campaign
 * Complete) and `stuck` (Campaign Stuck: idle, undelivered, nothing scheduled).
 *
 * `blocked` and `complete_with_handoffs` are what control planes older than v297 report: `blocked`
 * meant nothing progressed without intervention, and v275 `complete_with_handoffs` (#4070) was
 * terminal with every unfinished item handed to a person. A v297 control plane sends them only to
 * dashboards older than `campaignActivityStatus`, in place of `stuck` and `complete_needs_cleanup`. */
export type OrchestratorCampaignStatus =
  | "paused"
  | "waiting_human"
  | "active"
  | "complete_needs_cleanup"
  | "verified_complete"
  | "stuck"
  | "blocked"
  | "complete_with_handoffs";

/** Statuses after which the campaign takes no more automatic turns and Campaign Elapsed ends. */
export function campaignStatusTerminal(status: OrchestratorCampaignStatus | null | undefined): boolean {
  return status === "verified_complete" || status === "complete_needs_cleanup" || status === "complete_with_handoffs";
}

/** One unfinished work item the campaign handed to a person or an outside party (#4070). */
export interface OrchestratorCampaignHandoff {
  workItemId: string;
  key: string;
  title: string | null;
  issue: import("./campaign-work-ledger.js").CampaignIssueRef | null;
  primaryState: import("./campaign-work-ledger.js").CampaignWorkItemPrimaryState;
  handoff: import("./campaign-work-ledger.js").CampaignWorkItemHandoff;
}

/** Handed-off items the projection lists at most; `total` keeps the full count. */
export const CAMPAIGN_HANDOFFS_LIMIT = 50;

/** One pending decision the campaign's owner kept (#4064), as Campaign Status lists it. */
export interface CampaignOwnerDecision {
  /** v375: a typed question held for human classification, never an ordinary answer request. */
  credentialScreenReview?: { workItem?: { id: string; label: string } };
  /** Concrete resource label, independent of the requested action's summary. */
  resourceLabel?: string;
  /** The current campaign supports a human-only return of future requests. */
  returnableOwnerResource?: true;
  occurrenceId: string;
  /** Which informational presentation to use when the request asks for no approval. */
  kind?: "question" | "handoff";
  /** The session whose request it is: the root for an owner decision, else the requester. */
  sessionId: string;
  category: WorkflowDecisionCategory | "runner_recovery";
  /** The owner decision's question, or what a handed-off occurrence decides ("Merge team/repo#7"). A
   * scope request names its exact change and any Maximum Issues increase, and is never shortened (#4334). */
  summary: string;
  /** The root handed an Orchestrator-owned occurrence to the owner, rather than asking anew. */
  handedOff: boolean;
  /** v296 (#4137): the installed or user-authored rule that keeps it for the owner, when the
   * requester named one. */
  ownerRule?: import("./workflow-decision-owner-rule.js").WorkflowDecisionOwnerRule;
  createdAt: number;
}

/** Owner decisions the projection lists at most; `total` keeps the full count. */
export const CAMPAIGN_OWNER_DECISIONS_LIMIT = 20;

/** Why an Orchestrator assigned UI Evidence Approval cannot exercise it. Client-scoped codes
 * describe the campaign; evidence-scoped codes describe one exact decision. */
export type UiEvidenceReviewUnavailableCode =
  | "runner_unsupported"
  | "harness_unsupported"
  | "model_unsupported"
  | "provider_untrusted"
  | "media_video_unsupported"
  | "media_unsupported"
  | "artifact_unavailable"
  | "artifact_mismatch";

/** Server-recorded proof that one exact artifact was delivered to the reviewing Orchestrator. */
export interface UiEvidenceReviewReceipt {
  receiptId: string;
  occurrenceId: string;
  reviewerSessionId: string;
  childSessionId: string;
  policyRevision: number;
  evidenceId: string;
  artifactId: string;
  sha256: string;
  deliveredAt: number;
  /** Present for a delivery scoped to one Assistant grant and occurrence. */
  assistantBinding?: string;
  /** Server-assigned order for a video-frame delivery within this occurrence, including redeliveries. */
  deliveryOrder?: number;
  /** Present only for a trusted, complete source-video manifest frame. */
  videoFrame?: {
    sourceArtifactId: string;
    sourceSha256: string;
    manifestSha256: string;
    index: number;
    ptsMs: number;
  };
}

/** One digest-verified evidence item as delivered to the reviewing Orchestrator's runner. */
export interface UiEvidenceReviewDelivery {
  receipt: UiEvidenceReviewReceipt;
  mimeType: string;
  sizeBytes: number;
  /** Base64 of the exact verified bytes. Never logged, projected, or audited. */
  data: string;
}

/** Durable owner-controlled suspension. In-flight work retains its authority and lifecycle. */
export interface CampaignPauseView {
  pausedAt: number;
  pausedBy: string;
  resumeAt: number | null;
  resumeRequestedBy?: string;
  resumedAt?: number;
  resumedBy?: string;
  stoppedSessionIds: string[];
  inFlightSessionIds: string[];
  /** Read-time descriptions of actual protected work; omitted by older pause-capable peers. */
  inFlightWork?: Array<{ sessionId: string; description: string }>;
}

/** Credential-free, server-derived campaign state. The stored policy remains the source of truth;
 * this projection applies runtime compatibility fallbacks without mutating or broadening it. */
export interface OrchestratorCampaignProjection {
  pause?: CampaignPauseView;
  /** Current authorized root control, paired with policyRevision; child snapshots may be stale. */
  control?: CampaignControl;
  /** The repository boundary's Locations, exclusions and joins (#4117). Omitted for a campaign
   * whose boundary predates the repository list. */
  repositoryBoundary?: import("./project-location-inspection.js").CampaignRepositoryBoundaryView;
  budget?: import("./campaign-budget.js").CampaignBudgetView;
  status: OrchestratorCampaignStatus;
  /** Durable content-safe recovery state; control-plane-owned, never an execution grant. */
  recovery?: import("./campaign-recovery.js").CampaignRecoveryProjection;
  policyRevision: number;
  decisionOwners: ParentControlDecisionPolicy;
  /** v414 (#4915): live server-evaluated ownership of typed `ci_rerun` requests for this campaign. */
  ciRerunOwner?: "human" | "orchestrator";
  /** v277 (#4075): present when Full Control, not a Parent Control grant, makes review_round_extension
   * the Orchestrator's. It may grant each pull request at most its run's configured round budget of
   * extra rounds in total; past that a request is the person's. */
  reviewRoundExtensionCap?: { scope: "pull_request"; extraRounds: "configured_round_budget" };
  /** The root campaign's child behavior as the next child creation enforces it (#3580), with where
   * each value came from: `active_campaign` once a person changed it after launch. */
  behavior?: OrchestratorCampaignBehavior & {
    revision: number;
    sources: Record<OrchestratorCampaignBehaviorKey, OrchestratorPolicySource>;
  };
  limits: {
    maximumConcurrentChildren: number;
    occupied: number;
    remaining: number;
    /** The Orchestrator session's own cost budget. It never caps or describes the campaign as a
     * whole; campaign cost is `work.cost` and has no budget. */
    costBudgetUsd: number | null;
    maxToolCalls: number | null;
  };
  /** Delegated video evidence review for this Full Control campaign (#1321): `available` only while
   * its Orchestrator can hand video to a certified media-only reviewer, otherwise the first reason it
   * cannot. Absent from servers without video review and from Custom campaigns; each gate still
   * rechecks its own child, source and audience. */
  videoEvidenceReview?: { status: "available" | "unavailable"; reason: string };
  /** Full Control only: the request classes that still come to the Human for this campaign
   * (#2940), today at most `human_required_rules` while such a rule exists. */
  fullControlHumanRequired?: import("./campaign-authority.js").FullControlRequestClass[];
  /** Full Control only, with `control` (#2940): the capabilities and evidence handling its launch or
   * enable recorded. Absent when the authorization predates the record or the server doesn't keep
   * it; Campaign Status then reads it as not recorded. A snapshot, never a live capability check:
   * `uiEvidenceReview` and `videoEvidenceReview` are the live facts. */
  launchDisclosure?: import("./campaign-control-launch.js").CampaignLaunchDisclosure;
  /** Full Control only, with a first-message scope grant (#2940, #4102): whether the boundary's
   * Maximum Issues is still derived, so it moves with the grant's selection count, or explicit. */
  maxIssuesSource?: "derived" | "explicit";
  /** v275: unfinished committed work items handed to `human` or `external`, oldest handoff first
   * (#4070). The owner's to-do list; omitted when there are none. Bounded by
   * CAMPAIGN_HANDOFFS_LIMIT; `total` is the full count. */
  handoffs?: { total: number; items: OrchestratorCampaignHandoff[] };
  /** v281 (#4064): pending decisions the campaign's owner kept, oldest first: the root's owner
   * decisions and the occurrences it handed to the owner. Root view only; omitted when there are
   * none. Bounded by CAMPAIGN_OWNER_DECISIONS_LIMIT; `total` is the full count. */
  activeAdministration?: Array<{ occurrenceId: string; summary: string; expiresAt: number }>;
  ownerDecisions?: { total: number; items: CampaignOwnerDecision[] };
  /** Owner-authenticated returns affect future requests only. */
  ownerReturns?: { occurrenceId: string; sessionId: string; summary: string; byUserId: string; byName: string; at: number }[];
  uiEvidenceReview: {
    status: "available" | "unavailable";
    effectiveOwner: WorkflowDecisionAuthority;
    /** Present whenever the saved Orchestrator choice is not effective for this client. */
    reasonCode?: UiEvidenceReviewUnavailableCode;
    reason?: string;
  };
  children: {
    total: number;
    active: number;
    waitingHuman: number;
    /** Unverified children that failed, stopped, or are held (#1650); none of them is progressing. */
    blocked: number;
    verified: number;
    cleanupPending: number;
  };
  /** Worktrees still held by verified Stop and Archive children. Pending, deferred, and
   * safety-refused entries remain cleanup-pending until the inventory shows retirement. */
  cleanupWorktrees?: Array<{
    retry?: import("./campaign-activity.js").CampaignWorktreeRetry;
    sessionId: string;
    path: string;
    status: "pending" | "deferred" | "refused";
    reason: string;
  }>;
  /** v284 (#4067): the head branches of the campaign's merged pull requests (those its children
   * merged through approved `pr_merge` decisions) and whether each is deleted, retained with a
   * reason, or pending on the remote. A pending branch keeps the campaign from `verified_complete`.
   * Pending first, bounded by CAMPAIGN_MERGED_BRANCHES_LIMIT; the counts are complete. Omitted
   * when there are none. */
  mergedBranches?: {
    total: number;
    pending: number;
    retained: number;
    items: import("./forge-decision-action.js").CampaignMergedBranch[];
  };
  /** v297 (#4146): what is live (what keeps the campaign Active) and the server's automatic repair
   * of idle leftovers. Omitted by older control planes. */
  activity?: import("./campaign-activity.js").CampaignActivityView;
  /** v297 (#4146): the housekeeping a delivered campaign still owes, each item with its reason and
   * the exact action that settles it. Present whenever such items exist; the status is
   * `complete_needs_cleanup` once nothing is live. Bounded by CAMPAIGN_CLEANUP_ITEMS_LIMIT. */
  cleanup?: { total: number; items: import("./campaign-activity.js").CampaignCleanupItem[] };
  /** v297 (#4146): the undelivered work behind `stuck`, each with why nothing is moving where that
   * is known. Present only while the status is `stuck`. Bounded by CAMPAIGN_STUCK_ITEMS_LIMIT. */
  stuck?: { total: number; items: import("./campaign-activity.js").CampaignStuckItem[] };
  /** Unverified children held from starting their next turn, with how to clear each (#1650).
   * Bounded; `children.blocked` stays the full count. Omitted when there are none. */
  heldChildren?: Array<{ sessionId: string; holds: SessionHoldView[] }>;
  /** v272: children parked on a merge-queue watch, and watches that ended but whose wake has not
   * been delivered yet, newest first (#4071). Bounded; omitted when there are none. */
  parkedChildren?: import("./pull-request-watch.js").CampaignParkedChild[];
  pendingDecisions: { human: number; orchestrator: number };
  /** All unresolved descendant requests, including provider questions/approvals and typed gates. */
  pendingRequests?: {
    human: number;
    orchestrator: number;
    /** Content-free identities for detecting additions without treating removals as new work. */
    humanRequestTokens?: string[];
    /** Content-free identities let continuation scheduling detect replacement and resolution. */
    orchestratorRequestTokens?: string[];
  };
  followUps: { unique: number; duplicates: number };
  /** Present while the latest continuation is `failed` or `missing_result`, so a consumer sees the
   * stall without reading `continuation` (#1352). A failed turn may still have an automatic retry
   * scheduled; a missing result needs acknowledgement. A stalled continuation is not live work, so
   * with nothing else live an unfinished campaign reads `stuck` (v297; older control planes report
   * `blocked`). Projected, like `continuation`, only on the root campaign's own view. */
  stalled?: "continuation_failed" | "continuation_missing_result";
  /** Durable synthetic-turn state. Omitted only when the campaign has never needed a wake-up. */
  continuation?: {
    state: "pending" | "running" | "held" | "failed" | "missing_result";
    pendingEvents: number;
    continuationId?: string;
    commandId?: string;
    eventFromSeq?: number;
    eventThroughSeq?: number;
    attemptCount: number;
    updatedAt: number;
    error?: string;
    canAcknowledgeMissingResult?: boolean;
    canRetry?: boolean;
  };
  /** v196 campaign work ledger summary (#2417), filled by the Read API slice. Omitted by older
   * control planes, which clients present as unsupported rather than as an empty plan. */
  work?: CampaignWorkSummary;
  /** Present when the campaign fixes its Child Harness: the agent row each of the owner's online
   * Machines uses for it, or `null` where none can run it (#3247). Pass that `agentId` to
   * `create_session`; the policy's own `childHarness.agentId` is not a row on any Machine. */
  childHarnessAgents?: OrchestratorChildHarnessAgent[];
  /** Per-machine Full Control Antigravity dispatch advisory. Launch rechecks current discovery and settings. */
  antigravityChildPreflight?: Array<{ runnerId: string; ready: boolean; reason: string }>;
  /** Present when the campaign fixes its Child Model or Child Effort: whether each of the owner's
   * online Machines can run children with that combination (#3248). Do not start a child on a
   * Machine marked unsupported; creation would refuse it. */
  childModelMachines?: OrchestratorChildModelMachine[];
}

export interface OrchestratorChildModelMachine {
  runnerId: string;
  machineName: string;
  supported: boolean;
}

export interface OrchestratorChildHarnessAgent {
  runnerId: string;
  machineName: string;
  agentId: string | null;
}

/** True only when a campaign gains human work. Exact content-free identities distinguish a
 * same-count replacement from a partial clear; count comparison preserves mixed-version safety. */
export function campaignHumanAttentionAdded(
  previous: OrchestratorCampaignProjection["pendingRequests"] | undefined,
  next: OrchestratorCampaignProjection["pendingRequests"] | undefined,
): boolean {
  if ((next?.human ?? 0) <= 0) return false;
  if (previous?.humanRequestTokens && previous.humanRequestTokens.length === previous.human &&
      next?.humanRequestTokens && next.humanRequestTokens.length === next.human) {
    const existing = new Set(previous.humanRequestTokens);
    return next.humanRequestTokens.some((token) => !existing.has(token));
  }
  return (next?.human ?? 0) > (previous?.human ?? 0);
}

export function sessionCampaignRequests(session: Pick<SessionView,"campaignRequests" | "orchestratorCampaign">) {
  return session.campaignRequests ?? session.orchestratorCampaign?.pendingRequests;
}

export interface RecordOrchestratorFollowUpRequest {
  originSessionId: string;
  repository: string;
  title: string;
  /** Optional stable caller identity. Server-side normalized repository/title deduplication is
   * authoritative, so distinct callers cannot bypass it with different keys. */
  recommendationKey?: string;
  /** v196: work items this recommendation came from. Consolidated recommendations may name
   * several. Each must belong to the same root campaign. */
  originWorkItemIds?: string[];
}

export interface OrchestratorFollowUpRecord {
  id: string;
  campaignSessionId: string;
  originSessionId: string;
  repository: string;
  title: string;
  recommendationKey?: string;
  duplicate: boolean;
  executionDisposition: "recommend_only_stop" | "duplicate_stop" | "requires_typed_gates";
  createdAt: number;
  /** v196 ledger fields. Omitted by older control planes. */
  originWorkItemIds?: string[];
  disposition?: CampaignRecommendationDisposition;
}

export interface VerifyOrchestratorChildRequest {
  childSessionId: string;
  /** Exact completed top-level agent response used as the child report. */
  reportEventSeq: number;
  /** The Orchestrator attests that every reported follow-up was recorded and deduplicated. */
  followUpsAccounted: true;
  /** v196: also record work-item delivery verification against the child's open attempt on this
   * item. Without it no work item is marked delivered. */
  workItem?: VerifyCampaignWorkItemInput;
}

/** v196 `verify_campaign_child` addition, present when the request named a work item. */
export interface VerifyOrchestratorChildWorkItemResult {
  revision: number;
  verification: CampaignWorkItemVerification;
}

/** Omission inherits the latest authenticated-user default. Explicit `null` selects Automatic. */
export interface OrchestratorCampaignOverrides {
  behavior?: Partial<OrchestratorBehaviorDefaults>;
  delegation?: {
    parentControl?: ParentControlMode;
    decisions?: Partial<ParentControlDecisionPolicy>;
  };
  execution?: Partial<OrchestratorExecutionDefaults>;
}

export interface OrchestratorSettingsCapabilities {
  /** Only trusted native reviewers advertised by connected machines with configuration support. */
  reviewers?: import("./review-settings.js").ReviewSettingsView["reviewers"];
  /** Harness-scoped catalogs are authoritative. Identical model ids in separate harnesses remain
   * separate choices and never share effort metadata. */
  harnesses?: OrchestratorHarnessCapability[];
  /** Legacy aggregate fields remain additive for rolling web deployments. Current clients use
   * `harnesses` and never infer cross-harness compatibility from these summaries. */
  models: AgentModel[];
  effortLevels: string[];
  /** Content-free installation/model matrix used to validate an independent fixed pair without
   * implying that choices advertised by two different installations work together. */
  supportedPairs?: Array<{ modelId: string; effortLevels: string[] }>;
  installations: number;
  compatibleInstallations: number;
  status: "available" | "unavailable";
  reason?: string;
  /** Present while any of Child Harness, Model or Effort is fixed: how many connected Machines can
   * run children with the saved combination, and the names of those that can't (#3248). */
  machineSupport?: { supported: number; total: number; unsupportedMachines: string[] };
  /** Present when the saved Child Model resolves to different models on different Machines. */
  childModelDrift?: ModelResolutionDrift;
}

/** One model id that resolves to different models on different Machines, as an alias such as
 * `opus` does when the Machines run different harness versions (#3248). */
export interface ModelResolutionDrift {
  modelId: string;
  /** What the id resolves to on each Machine offering it, by the display name that Machine reports. */
  machines: Array<{ machineName: string; displayName: string }>;
  /** Other ids naming one of those resolutions exactly; saving one keeps every child on one model. */
  pinned: Array<{ modelId: string; displayName: string }>;
}

/**
 * Whether a model id means different models on different Machines. Machines report what an id
 * resolves to through its display name, so differing display names for the same id are the signal.
 */
export function modelResolutionDrift(
  installations: ReadonlyArray<{ machineName: string; models: readonly AgentModel[] }>,
  modelId: string,
): ModelResolutionDrift | null {
  const machines: ModelResolutionDrift["machines"] = [];
  for (const installation of installations) {
    const model = installation.models.find((candidate) => candidate.id === modelId);
    if (!model) continue;
    const displayName = model.displayName ?? model.id;
    if (!machines.some((entry) => entry.machineName === installation.machineName && entry.displayName === displayName)) {
      machines.push({ machineName: installation.machineName, displayName });
    }
  }
  const resolutions = new Set(machines.map((entry) => entry.displayName));
  if (resolutions.size < 2) return null;
  // A candidate is pinned only if it resolves to one model wherever it appears; another alias that
  // also drifts would leave children on different models.
  const candidates = new Map<string, Set<string>>();
  for (const installation of installations) {
    for (const model of installation.models) {
      if (model.id === modelId || model.hidden) continue;
      candidates.set(model.id, (candidates.get(model.id) ?? new Set()).add(model.displayName ?? model.id));
    }
  }
  const pinned = new Map<string, string>();
  for (const [id, names] of candidates) {
    const [displayName] = [...names];
    if (names.size === 1 && resolutions.has(displayName!)) pinned.set(id, displayName!);
  }
  const order = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  return {
    modelId,
    machines: machines.sort((left, right) => order(left.machineName, right.machineName) || order(left.displayName, right.displayName)),
    pinned: [...pinned].map(([id, displayName]) => ({ modelId: id, displayName }))
      .sort((left, right) => order(left.displayName, right.displayName) || order(left.modelId, right.modelId)),
  };
}

export interface OrchestratorHarnessCapability extends AgentHarnessIdentity {
  name: string;
  models: AgentModel[];
  effortLevels: string[];
  supportedPairs: Array<{ modelId: string; effortLevels: string[] }>;
  installations: number;
  /** Distinct online Machines providing this harness. Absent from older control planes. */
  machines?: number;
}

export interface OrchestratorSettingsView {
  /** Older control planes omit it; clients hide the new policy fields in that case. */
  reviewPolicySupported?: true;
  defaults: OrchestratorDefaults;
  source: "system_default" | "user_default";
  capabilities: OrchestratorSettingsCapabilities;
  /** Optional UI API feature, distinct from runner launch capability or readiness. */
  controlModeSupported?: boolean;
}

export interface UpdateOrchestratorSettingsRequest {
  defaults: OrchestratorDefaults;
}

/** The campaign behavior a person may change on a running Orchestrator (#3580). Each applies to
 * children created afterwards; none is part of a Full Control boundary. */
export const ORCHESTRATOR_CAMPAIGN_BEHAVIOR_KEYS = ["childHarness", "childModel", "childEffort", "followUps", "completion"] as const;
export type OrchestratorCampaignBehaviorKey = typeof ORCHESTRATOR_CAMPAIGN_BEHAVIOR_KEYS[number];
export type OrchestratorCampaignBehavior = Pick<OrchestratorBehaviorDefaults, OrchestratorCampaignBehaviorKey>;

/** The campaign's current editable behavior, for the Orchestrator Controls edit form (#3580). */
export interface OrchestratorCampaignBehaviorView {
  /** Compare-and-set revision of these values; 0 until a person first changes them. */
  revision: number;
  behavior: OrchestratorCampaignBehavior;
  sources: Record<OrchestratorCampaignBehaviorKey, OrchestratorPolicySource>;
  /** What the person's connected machines offer, evaluated against the campaign's current values. */
  capabilities: OrchestratorSettingsCapabilities;
  /** A campaign from before harness matching admits only the exact agent row of its fixed Child
   * Harness: that harness as this row alone offers it. While a change keeps that harness, it replaces
   * the harness's entry in `capabilities`; Automatic or another harness uses `capabilities` as is. */
  retainedRow?: OrchestratorHarnessCapability;
  /** The Orchestrator's own runner, which admits a fixed Child Harness only once it supports one. */
  runnerProtocolVersion: number | null;
}

/** A person's change to a running campaign's behavior (#3580): the complete set of editable values,
 * sent against the revision the person saw. Human-only; no agent may call it. */
export interface UpdateOrchestratorCampaignBehaviorRequest {
  expectedRevision: number;
  behavior: OrchestratorCampaignBehavior;
}

/** Native provider TUIs do not expose their turns through Wollipog's structured event stream.
 * A positive tracked guardrail therefore cannot coexist with a Native TUI without presenting a
 * limit that the provider process can silently bypass. Keep this check shared by API and UI. */
export function nativeTuiHasTrackedGuardrails(
  config: {
    costBudgetUsd?: number | null;
    maxToolCalls?: number | null;
    costCheckpointsUsd?: number[] | null;
  },
): boolean {
  return (typeof config.costBudgetUsd === "number" && Number.isFinite(config.costBudgetUsd) && config.costBudgetUsd > 0) ||
    (typeof config.maxToolCalls === "number" && Number.isFinite(config.maxToolCalls) && Math.floor(config.maxToolCalls) > 0) ||
    (Array.isArray(config.costCheckpointsUsd) && config.costCheckpointsUsd.some(
      (checkpoint) => Number.isFinite(checkpoint) && checkpoint > 0,
    ));
}

/** A runner-local environment lookup. The referenced value is resolved only on the runner and is
 * never persisted by the control plane or included in diagnostics. */
export interface AcpEnvironmentReference {
  fromEnv: string;
}

export interface AcpMcpStdioServer {
  type: "stdio";
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, AcpEnvironmentReference>;
  disabled?: boolean;
}

export interface AcpMcpRemoteServer {
  type: "http" | "sse";
  name: string;
  url: string;
  headers?: Record<string, AcpEnvironmentReference>;
  disabled?: boolean;
}

/** Stable ACP MCP transports only. MCP-over-ACP is intentionally excluded because it is draft and
 * would multiplex MCP traffic onto the agent control socket. */
export type AcpMcpServerConfig = AcpMcpStdioServer | AcpMcpRemoteServer;

export type AcpRegistryDistributionKind = "binary" | "npx" | "uvx";

/** Content-free metadata copied from the stabilized ACP Registry v1. Registry manifests do not
 * advertise runtime capabilities or auth state; those fields intentionally remain live-probed. */
export interface AcpRegistryMetadata {
  id: string;
  schemaVersion: string;
  adapterVersion: string;
  description: string;
  repository?: string;
  website?: string;
  authors?: string[];
  license?: string;
  icon?: string;
  transport: "stdio";
  distribution: AcpRegistryDistributionKind;
  /** Human-readable, shell-escaped preview only. Never executed without a separate approval. */
  installPreview: string;
  installStatus: "installed" | "approved" | "approval-required" | "manual-only" | "unsupported-platform";
  authentication: "required-live-verification";
}

/** Secret-free session context safe to persist. Later MCP entries replace earlier entries by name. */
export interface AcpSessionContextConfig {
  mcpServers?: AcpMcpServerConfig[];
  additionalDirectories?: string[];
}

/** A coding agent a runner can launch (advertised in runner metadata). */
export interface UpdateHarnessMessage {
  type: "update_harness";
  runnerId: string;
  requestId: string;
  agentId: string;
  installationId: string;
  offerId: string;
}

export interface HarnessUpdateResultMessage {
  type: "harness_update_result";
  requestId: string;
  outcome: "verified" | "busy" | "stale" | "failed" | "unverified";
}

export interface AutomaticUpdateTarget {
  id: string;
  name: string;
  source: string;
  policy: "notify" | "download" | "idle";
  supported: "download" | "idle" | null;
  hours: number;
}

export interface AutomaticUpdateActivity {
  name: string;
  from: string;
  to: string;
  at: number;
  outcome: "Deferred" | "Failed" | "Unverified" | "Installed" | "Downloaded" | "Current" | "Preparing";
  detail: string;
}

export interface MachineUpdates {
  runnerId: string;
  name: string;
  revision: string;
  excluded: boolean;
  targets: AutomaticUpdateTarget[];
  activity: AutomaticUpdateActivity[];
}

export type AutomaticUpdateChange = Pick<MachineUpdates, "runnerId" | "revision"> &
  ({ excluded: boolean } | Pick<AutomaticUpdateTarget, "id" | "policy" | "hours">);

export interface HarnessUpdateAssessment {
  /** Only the private, pre-staged release manager can advertise this capability. */
  operatorApproved?: true;
  status: "update_available" | "up_to_date" | "check_failed" | "version_unknown" | "preview_channel" | "managed_externally";
  installedVersion?: string;
  latestKnownCompatibleVersion?: string;
  latestPublishedVersion?: string;
  checkedAt: number;
  channel: "stable" | "preview" | "unknown";
  evidenceSource: string;
  managedExternally: boolean;
  releaseManager?: "claude_native" | "codex_npm";
  /** Opaque binding to the release and exact current launch. */
  offerId?: string;
  guidance: string;
}

export interface AgentDefinition {
  /** v361: runner-owned provider/command credential-home WRITE separation only. Omission is
   * unknown, not protected. Independent of any provider's nested command sandbox. */
  providerCommandHomeWriteSeparation?: ProviderCommandHomeWriteSeparation;
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Driver used to talk to this agent. Absent ⇒ "acp" (back-compat). */
  driver?: AgentDriverKind;
  /** Native vs WSL execution context. Absent ⇒ native. */
  context?: AgentContext;
  version?: string;
  update?: HarnessUpdateAssessment;
  available?: boolean;
  /** Content-free result of runner-local launch discovery. Never contains command output, paths,
   * environment names, environment values, or provider diagnostics. */
  unavailableReason?: string;
  authStatus?: "authenticated" | "unauthenticated" | "unknown";
  /** Protocol v357: timestamped setup observations, independent of launch readiness. */
  providerReadiness?: import("./provider-readiness.js").ProviderReadiness;
  /** Opaque runner-local account selected when a client omits an explicit account. */
  defaultProviderAccountId?: string;
  /** Secret-free observations; aggregate availability may offer a ready explicit account while
   * the unchanged implicit default is signed out. Never contains credential paths or values. */
  providerAccountReadiness?: {
    defaultAccountId?: string;
    defaultAuthStatus: "authenticated" | "unauthenticated" | "unknown";
    readyAccountIds: string[];
  };
  /** Secret-free Codex billing boundary derived locally from configured auth or CLI account state. */
  codexBillingSource?: "api" | "provider_account";
  /** Runtime-negotiated ACP capabilities safe for presentation; absent for native/legacy agents. */
  acp?: AcpRuntimeCapabilities;
  capabilities?: AgentCapabilities;
  source?: "config" | "discovered" | "registry";
  /** Stable, secret-free identity and location of one discovered harness installation. A runner
   * must launch this exact target when its agent id is selected. */
  installation?: {
    id: string;
    path: string;
    via: "path" | "common-dir" | "version-manager" | "login-shell";
    /** Canonical launch observed during discovery; the runner rechecks it before spawning. */
    targetIdentity?: string;
    /** Control-plane projection of a Machine selection; runners do not author this field. */
    selection?: "selected" | "other";
  };
  /** Control-plane projection: an explicit Machine choice excludes this configured agent. */
  harnessSelectionBlocked?: boolean;
  /** Stabilized Registry launch/install metadata. Does not imply trust to execute or capability. */
  registry?: AcpRegistryMetadata;
  /** ACP transport owned by this runner. Direct remote transports are intentionally unsupported. */
  acpTransport?: "stdio";
  /** Codex-only rich-client compatibility result. Absent on pre-v27 runners and non-Codex agents. */
  codexAppServer?: CodexAppServerCapabilities;
  /** Claude-only launch-readiness result. Absent on pre-v30 runners and non-Claude agents. */
  claudeCode?: ClaudeCodeCapabilities;
  /** Content-free Native TUI accounting boundary. Absent on pre-v121 runners and non-provider agents. */
  nativeTuiAccounting?: NativeTuiAccountingBoundary;
  /** The logical binary name discovery resolved ("claude", "codex"). Launch-target identity for
   * config↔discovery merging: a version-manager install launches as `node <entry.js>` whose
   * entry file may be generically named (cli.js/index.js), so neither command nor args identify
   * the agent — this does. Absent on config entries and pre-v18 runners. */
  bin?: string;
  /** Runner-local Pi extension compatibility, proven by loading a runner-owned extension during
   * live RPC discovery. It is stripped from control-plane projection; absence means Agent Control
   * tool injection and Orchestrator are disabled. */
  piAgentControl?: { protocolVersion: 1 };
  /** Discovery-verified target-local runtime for the narrow Direct WSL Agent Control helper.
   * Secret-free; absence means WSL orchestration must fail closed. */
  wslAgentControl?: {
    protocolVersion: 1;
    nodeRuntime: string;
    /** Present only after fresh target-local prerequisite attestation. A relay alone is not a
     * filesystem isolation boundary and must never enable Direct WSL orchestration. */
    safeLauncherProtocolVersion?: 1;
    bwrapRuntime?: string;
  };
}

/** Codex Non-Interactive (`driver: "codex"`, `codex exec`) is retired (#3259). Sessions that used it
 * stay readable, but nothing launches or offers it: not a configured agent, and not the row an
 * older runner's discovery still emits beside App Server. */
export function isRetiredCodexExec(agent: Pick<AgentDefinition, "driver">): boolean {
  return agent.driver === "codex";
}

/** Why a session on the retired Codex exec driver cannot be created, started, or restarted. */
export const CODEX_EXEC_RETIRED_REASON =
  "Codex Non-Interactive is no longer supported. Start a new session with Codex App Server to continue.";

/** Why a runner-configured `driver: "codex"` agent is unavailable, and how to fix the configuration. */
export const CODEX_EXEC_RETIRED_CONFIG_REASON =
  "Codex Non-Interactive is no longer supported. Change this agent's driver to codex-app-server in the runner configuration.";

/** Secret-free runner-local provider account safe for a principal-scoped Machine view. */
export interface ProviderAccountDefinition {
  id: string;
  label: string;
  provider: "claude" | "codex";
  authStatus: "authenticated" | "unauthenticated" | "unknown";
  providerReadiness?: import("./provider-readiness.js").ProviderReadiness;
  /** Protocol v225: the account HOME's stable provider profile identity and whether this control
   * plane may use it. Absent means a legacy, unadopted HOME. Older control planes never receive
   * it, nor any profile-bearing account they are not granted. */
  profile?: ProviderAccountProfileView;
  /** Protocol v334 (#4353): how this account's provider status check says it bills. Only
   * `subscription` qualifies for automatic selection; absent or `unknown` is unverified. */
  billing?: import("./provider-account-selection.js").ProviderAccountBilling;
  /** Protocol v334 (#4353): an automatic switch left this account at a usage limit, so automatic
   * selection passes over it until this time (epoch milliseconds). */
  selectionCooldownUntil?: number;
}

/** `pending`: the runner holds this control plane's grant but the control plane has not yet
 * recorded its completion; `not_granted`: the profile belongs to other control planes only. */
export interface ProviderAccountProfileView {
  id: string;
  access: "granted" | "not_granted" | "pending";
}

/** Protocol v225: one control-plane grant to a provider profile in a runner's scope. A pending
 * grant has no profile id until the runner reports the adopted identity. */
export interface ProviderProfileGrantView {
  profileId?: string;
  grantId: string;
  status: "active" | "pending";
}

/** Explicit, content-free failure from a requested account handoff. The old provider process is
 * already retired when this is set, so the session remains parked until another account is chosen. */
export interface ProviderAccountSwitchFailureView {
  providerAccountId: string;
  providerAccountLabel: string;
  reason: string;
  detectedAt: number;
}

/** Protocol v233 (#3240): why the runner's provider-HOME lease refused a session's launch.
 * - `busy`: another runner process holds the HOME now.
 * - `foreign_owner`: another runner or control plane left a stale lease it does not take over.
 * - `foreign_host`: a runner on another host holds the lease.
 * - `unavailable`: the runner's lease helper is unavailable.
 * - `unverifiable`: the lease records cannot be verified.
 * - `profile_not_granted`: the HOME's provider profile does not grant this control plane.
 * - `profile_changed`: the HOME no longer holds the profile the account or session recorded.
 * - `profile_unverifiable`: the HOME's profile marker is unreadable or uses a newer format. */
export type ProviderHomeLaunchRefusalCode =
  | "busy" | "foreign_owner" | "foreign_host" | "unavailable" | "unverifiable"
  | "profile_not_granted" | "profile_changed" | "profile_unverifiable";

export const PROVIDER_HOME_LAUNCH_REFUSAL_CODES: readonly ProviderHomeLaunchRefusalCode[] = [
  "busy", "foreign_owner", "foreign_host", "unavailable", "unverifiable",
  "profile_not_granted", "profile_changed", "profile_unverifiable",
];

/** Protocol v233 (#3240): the lease refusal that stopped a session's last launch. Content-free: it
 * names the account, never a path. Cleared when the session launches again. */
export interface ProviderHomeLaunchRefusalView {
  code: ProviderHomeLaunchRefusalCode;
  /** v235: more specific than the backwards-compatible v233 code. */
  cause?: ProviderHomeRecoveryCause;
  provider: "claude" | "codex";
  /** The session's bound account; absent when the refused HOME is the runner's own provider HOME. */
  providerAccountId?: string;
  providerAccountLabel?: string;
  detectedAt: number;
}

/** A peer's `providerHomeRefusal` when it is well formed and content-free, else null. */
export function validProviderHomeLaunchRefusal(value: unknown): ProviderHomeLaunchRefusalView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const allowed = new Set(["code", "provider", "providerAccountId", "providerAccountLabel", "detectedAt", "cause"]);
  if (Object.keys(candidate).some((key) => !allowed.has(key))) return null;
  const { code, provider, providerAccountId, providerAccountLabel, detectedAt, cause } = candidate;
  if (Object.hasOwn(candidate, "cause") && (!isProviderHomeRecoveryCause(cause) || PROVIDER_HOME_RECOVERY_CAUSE_CODES[cause] !== code)) return null;
  const details = isProviderHomeRecoveryCause(cause) ? { cause } : {};
  if (!PROVIDER_HOME_LAUNCH_REFUSAL_CODES.includes(code as ProviderHomeLaunchRefusalCode)) return null;
  if (provider !== "claude" && provider !== "codex") return null;
  if (typeof detectedAt !== "number" || !Number.isFinite(detectedAt) || detectedAt < 0) return null;
  if (providerAccountId === undefined) {
    if (providerAccountLabel !== undefined) return null;
    return { code: code as ProviderHomeLaunchRefusalCode, provider, ...details, detectedAt };
  }
  if (typeof providerAccountId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(providerAccountId)) return null;
  if (typeof providerAccountLabel !== "string" || !providerAccountLabel.trim() || providerAccountLabel.length > 200) return null;
  return { code: code as ProviderHomeLaunchRefusalCode, provider, ...details, providerAccountId, providerAccountLabel, detectedAt };
}

/** The recovery causes a busy HOME can report: each clears once the other holder finishes. */
export type ProviderHomeWaitCause = "holder_alive" | "boundary_survivor" | "process_survivor";
const PROVIDER_HOME_WAIT_CAUSES: readonly ProviderHomeWaitCause[] = ["holder_alive", "boundary_survivor", "process_survivor"];

/** Protocol v248 (#3240): a starting session whose launch is waiting for a busy provider HOME's
 * lease. Content-free like `ProviderHomeLaunchRefusalView`: it names the account, never a path. */
export interface ProviderHomeWaitView {
  provider: "claude" | "codex";
  cause?: ProviderHomeWaitCause;
  /** The session's bound account; absent when the busy HOME is the runner's own provider HOME. */
  providerAccountId?: string;
  providerAccountLabel?: string;
  /** When this launch first found the HOME busy. */
  waitingSince: number;
  /** When the runner stops waiting and fails the launch with the busy refusal. */
  waitUntil: number;
}

/** A peer's `providerHomeWait` when it is well formed and content-free, else null. */
export function validProviderHomeWait(value: unknown): ProviderHomeWaitView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const allowed = new Set(["provider", "cause", "providerAccountId", "providerAccountLabel", "waitingSince", "waitUntil"]);
  if (Object.keys(candidate).some((key) => !allowed.has(key))) return null;
  const { provider, cause, waitingSince, waitUntil } = candidate;
  if (provider !== "claude" && provider !== "codex") return null;
  if (Object.hasOwn(candidate, "cause") && !PROVIDER_HOME_WAIT_CAUSES.includes(cause as ProviderHomeWaitCause)) return null;
  if (typeof waitingSince !== "number" || !Number.isFinite(waitingSince) || waitingSince < 0) return null;
  if (typeof waitUntil !== "number" || !Number.isFinite(waitUntil) || waitUntil < waitingSince) return null;
  // The account fields follow the refusal's rules exactly.
  const account = validProviderHomeLaunchRefusal({
    code: "busy", provider, detectedAt: waitingSince,
    ...(Object.hasOwn(candidate, "providerAccountId") ? { providerAccountId: candidate.providerAccountId } : {}),
    ...(Object.hasOwn(candidate, "providerAccountLabel") ? { providerAccountLabel: candidate.providerAccountLabel } : {}),
  });
  if (!account) return null;
  return {
    provider,
    ...(cause ? { cause: cause as ProviderHomeWaitCause } : {}),
    ...(account.providerAccountId ? { providerAccountId: account.providerAccountId, providerAccountLabel: account.providerAccountLabel } : {}),
    waitingSince,
    waitUntil,
  };
}

export type ProviderLoginStatus =
  | "starting"
  | "awaiting_code"
  | "waiting_for_provider"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out";

/** Protocol v253 (#3519): why a provider sign-in failed, as a stable code beside its `error`
 * sentence, so clients decide what to offer without matching copy.
 * - `account_already_on_machine`: the new account's identity matches an account already on the
 *   Machine, so the runner discarded the sign-in.
 * - `unrecognized`: the runner sent a code outside this set (a newer runner). The control plane puts
 *   it in that code's place, so a code it does not know still reads as a plain failure rather than
 *   as no code, which a client would read from the `error` sentence instead.
 * A closed set that may grow: a client treats a code it does not know as a plain failure. */
export type ProviderLoginFailureCode = "account_already_on_machine" | "unrecognized";

export const PROVIDER_LOGIN_FAILURE_CODES: readonly ProviderLoginFailureCode[] = ["account_already_on_machine", "unrecognized"];

export function isProviderLoginFailureCode(value: unknown): value is ProviderLoginFailureCode {
  return PROVIDER_LOGIN_FAILURE_CODES.includes(value as ProviderLoginFailureCode);
}

/** Why a session's provider could not start, when the runner knows it as something a retry will
 * not fix (v259, #3843). `codex_sandbox_unavailable`: the provider's own command sandbox cannot
 * start where the session runs, and no runner boundary stands in for it. A closed set that may
 * grow: the control plane keeps only a code it knows and treats any other failure as untyped. */
export type SessionLaunchFailureCode = "codex_sandbox_unavailable";

export const SESSION_LAUNCH_FAILURE_CODES: readonly SessionLaunchFailureCode[] = ["codex_sandbox_unavailable"];

export function isSessionLaunchFailureCode(value: unknown): value is SessionLaunchFailureCode {
  return SESSION_LAUNCH_FAILURE_CODES.includes(value as SessionLaunchFailureCode);
}

/** Secret-minimized progress for one runner-owned provider login. Provider output, credential
 * paths, authorization responses, and tokens never enter this projection. */
export interface ProviderLoginView {
  operationId: string;
  accountId: string;
  label: string;
  provider: "claude" | "codex";
  status: ProviderLoginStatus;
  /** The provider's HTTPS verification page, including any provider-required query parameters. */
  verificationUrl?: string;
  /** Provider-displayed one-time code. Never written to runner/control-plane logs. */
  userCode?: string;
  /** Paste-back providers accept one transient authorization response through submit-code. */
  expectsCode?: boolean;
  /** Links a repair operation to its Authentication Required card without exposing session data. */
  sessionId?: string;
  /** Bounded operator-facing reason from Wollipog's closed failure vocabulary. */
  error?: string;
  /** Protocol v253 (#3519): a failed sign-in's stable reason, sent with `error`, which stays
   * unchanged for older clients. Absent from older runners and from endings stored before v253. */
  failureCode?: ProviderLoginFailureCode;
  startedAt: number;
}

/** Stable ACP capabilities observed from a live initialize handshake. Content-free and safe to
 * retain in runner/session metadata; never inferred from adapter identity. */
export interface AcpRuntimeCapabilities {
  logout: boolean;
  loadSession: boolean;
  sessionList: boolean;
  sessionDelete: boolean;
  sessionResume: boolean;
  sessionClose: boolean;
}

/** A repository/workspace a runner exposes. */
export interface WorkspaceInfo {
  id: string;
  name: string;
  path: string;
  /** Operator-approved choices. A session must still explicitly select each directory. */
  additionalDirectoryGrants?: string[];
  /** Principal-visible ownership for explicit Location access controls. Older control planes omit it. */
  scope?: ResourceScope;
  /** Principal-specific authority to manage this Location's access. Older control planes omit it. */
  canManage?: boolean;
  /** Where the Workspace came from (#4123). Older control planes omit it. */
  source?: import("./workspace-removal.js").WorkspaceSource;
}

/** How a durable Project Location entered the control-plane catalog. */
export type ProjectLocationSource = "reported" | "managed" | "legacy";
/** Where a Location's name comes from: its workspace, or a person who renamed it in its Project. */
export type ProjectLocationNameSource = "workspace" | "user";

/** Current launch availability for one exact Project Location. Cached metadata remains visible
 * when the backing runner or workspace is unavailable. */
export type ProjectLocationAvailability =
  | "available"
  | "runner_offline"
  | "workspace_missing"
  | "runner_removed";

/** One exact runner/workspace folder linked to a durable Project. Names and paths are display and
 * launch metadata only; the stable id, never a display name, is Location identity. */
export interface ProjectLocationView {
  id: string;
  projectId: string;
  runnerId: string;
  workspaceId: string;
  /** The Location's name in this Project: the workspace's, until someone renames it here. */
  name: string;
  /** `user` once renamed in this Project (#4151); runner discovery keeps that name. Older control
   * planes omit it. */
  nameSource?: ProjectLocationNameSource;
  path: string;
  source: ProjectLocationSource;
  availability: ProjectLocationAvailability;
  isDefault: boolean;
  /** Principal-visible ownership for the backing Location. Older control planes omit it. */
  scope?: ResourceScope;
  /** Principal-specific authority to manage the backing Location. Older control planes omit it. */
  canManage?: boolean;
  /** Principal-scoped session totals for this exact Location. Older control planes may omit them. */
  activeSessionCount?: number;
  unarchivedSessionCount?: number;
  totalSessionCount?: number;
  createdAt: number;
  updatedAt: number;
}

/** Fallback allowances for agent-created child sessions. */
export interface ChildSessionDefaults {
  costBudgetUsd: number;
  maxToolCalls: number;
}

/** Durable user-visible container for related sessions. A Project remains in this inventory when
 * it has no sessions or every Location is unavailable. */
export interface ProjectView {
  id: string;
  name: string;
  hidden: boolean;
  /** Finite fallback allowances for agent-created children of sessions in this Project. */
  childSessionDefaults?: ChildSessionDefaults | null;
  /** Omitted by older control planes: the client must show policy unavailable. */
  memorySharing?: ProjectMemorySharing;
  /** Ownership audience for user-facing sharing copy. Older control planes may omit it. */
  audience?: ResourceOwner["kind"];
  /** Exact ownership for explicit access controls. Older control planes may omit it. */
  scope?: ResourceScope;
  /** Principal-specific management authority. Older control planes may omit it. */
  canManage?: boolean;
  locations: ProjectLocationView[];
  activeSessionCount: number;
  unarchivedSessionCount: number;
  totalSessionCount: number;
  createdAt: number;
  updatedAt: number;
}

/** Everything a runner advertises about itself on registration. */
/** A local editor/IDE CLI discovered on the runner host (for "Open in …"). */
export interface EditorInfo {
  /** Stable id = the CLI binary name ("code", "cursor", "zed", …). */
  id: string;
  /** Display name ("VS Code", "Cursor", …). */
  name: string;
  /** Precise locations this CLI can open in each runner execution context. Absent on pre-v59
   * runners and for editors whose location syntax has not been verified. */
  locations?: EditorLocationCapabilities;
}

export type EditorLocationPrecision = "file" | "line" | "column";

export interface EditorLocationCapabilities {
  native?: EditorLocationPrecision;
  wsl?: EditorLocationPrecision;
}

export interface SourceLocation {
  /** Canonical root-relative path using `/` separators. */
  path: string;
  /** One-based source coordinates. A column is valid only when a line is present. */
  line?: number;
  column?: number;
  /** Optional exact symbol/text locator for dashboard deep links. Editor CLIs receive resolved
   * line/column coordinates instead; no supported CLI is assumed to understand symbols. */
  symbol?: string;
}

export type EditorSourceLocation = Omit<SourceLocation, "symbol">;

export const SOURCE_LOCATION_MAX_PATH_LENGTH = 4096;
export const SOURCE_LOCATION_MAX_SYMBOL_LENGTH = 256;
export const SOURCE_LOCATION_MAX_COORDINATE = 10_000_000;

/** Normalize a source path without ever allowing an absolute or parent-relative target. */
export function normalizeSourcePath(path: string): string | null {
  if (!path || path.length > SOURCE_LOCATION_MAX_PATH_LENGTH || /[\0-\x1f\x7f]/.test(path)) return null;
  const slashed = path.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return null;
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  const normalized = parts.join("/");
  return normalized.length <= SOURCE_LOCATION_MAX_PATH_LENGTH ? normalized : null;
}

/** Strict untrusted-boundary parser shared by the control plane, runner, and URL router. */
export function parseSourceLocation(value: unknown, allowSymbol = true): SourceLocation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const allowed = allowSymbol ? new Set(["path", "line", "column", "symbol"]) : new Set(["path", "line", "column"]);
  if (Object.keys(record).some((key) => !allowed.has(key))) return null;
  if (!Object.hasOwn(record, "path") || typeof record.path !== "string") return null;
  const path = normalizeSourcePath(record.path);
  if (!path) return null;
  const coordinate = (entry: unknown): number | undefined | null => {
    if (entry === undefined) return undefined;
    return Number.isSafeInteger(entry) && (entry as number) >= 1 && (entry as number) <= SOURCE_LOCATION_MAX_COORDINATE
      ? entry as number
      : null;
  };
  const line = coordinate(Object.hasOwn(record, "line") ? record.line : undefined);
  const column = coordinate(Object.hasOwn(record, "column") ? record.column : undefined);
  if (line === null || column === null || (column !== undefined && line === undefined)) return null;
  let symbol: string | undefined;
  if (allowSymbol && Object.hasOwn(record, "symbol")) {
    if (typeof record.symbol !== "string" || !record.symbol.trim() ||
        record.symbol.length > SOURCE_LOCATION_MAX_SYMBOL_LENGTH || /[\0-\x1f\x7f]/.test(record.symbol)) return null;
    symbol = record.symbol;
  }
  return {
    path,
    ...(line === undefined ? {} : { line }),
    ...(column === undefined ? {} : { column }),
    ...(symbol === undefined ? {} : { symbol }),
  };
}

export interface RunnerMetadata {
  runnerId: string;
  hostname: string;
  os: OS;
  version: string;
  agents: AgentDefinition[];
  /** Protocol v170 opaque account inventory. Credential homes never leave the runner. */
  providerAccounts?: ProviderAccountDefinition[];
  /** Protocol v171 active/recent runner-owned login operations. */
  providerLogins?: ProviderLoginView[];
  /** Protocol v403 Google Antigravity setup (Refs #4780). */
  antigravitySetup?: import("./antigravity-setup.js").AntigravitySetupView;
  workspaces: WorkspaceInfo[];
  /** Editors found on the host (discovery fills this; absent on pre-v22 runners). */
  editors?: EditorInfo[];
  runtime?: RunnerRuntimeInfo;
  /** Protocol v61+ runner-checked non-host targets. The control plane validates and persists only
   * exact runner-owned container/cloud definitions here; host targets remain topology-derived. */
  executionTargets?: ExecutionTargetDefinition[];
  /** Protocol v94+ secret-free restart reconciliation for the runner-local naming endpoint. */
  sessionNamingCustomModel?: {
    configured: boolean;
    apiKeyConfigured: boolean;
    /** SHA-256 of canonical endpoint/model/timeout configuration. Never includes the API key. */
    configDigest?: string;
  };
}

/** v260 (#3719): which providers' existing sign-ins the runner can import. Only `codex`. */
export interface ProviderCredentialImportCapability {
  version: 1;
  providers: Array<"codex">;
}

export function validProviderCredentialImportCapability(value: unknown): value is ProviderCredentialImportCapability {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && v.version === 1 && Array.isArray(v.providers) &&
    v.providers.length === 1 && v.providers[0] === "codex";
}

/** #3719: whether a runner can receive an import request: v260 and a reported capability. The
 * control plane gates the route and the command on it, and the web the offer. */
export function runnerSupportsProviderCredentialImport(runner: { protocolVersion?: number | null; runtime?: { providerCredentialImport?: unknown } | null }): boolean {
  return runnerSupportsProtocol(runner.protocolVersion, "providerCredentialImport") &&
    validProviderCredentialImportCapability(runner.runtime?.providerCredentialImport);
}

/** #3719: how an import confirmation names the runner user's own Codex HOME as its source. The
 * control plane requires exactly this text for a `default_home` source. */
export const PROVIDER_CREDENTIAL_IMPORT_DEFAULT_SOURCE_LABEL = "This Machine's Codex Sign-In";

export interface RunnerRuntimeInfo {
  antigravityCampaignBroker?: import("./campaign-command.js").AntigravityCampaignBrokerHost;
  /** Guarded capability, independent of numeric protocol support. Missing is unsupported. */
  campaignReview?: import("./campaign-review-job.js").ControlledReviewCapability;
  /** Exact read-only workspace inspection path only; never Full Control readiness. Version 2
   * accepts `campaign_launch_inspect_cancel` and repository-only (zero-issue) inspection.
   * Version 3 accepts authorized project location paths and returns closed failure codes.
   * Version 4 also inspects a follow-up `publication` in that Location's repository (#4119). */
  campaignLaunchInspection?: { version: 1 | 2 | 3 | 4 };
  /** Runner-mediated cross-model review for sessions (#3306). Missing is unsupported. */
  sessionReview?: import("./session-review-job.js").SessionReviewCapability;
  /** Review sessions (#3368): the reviewer harnesses this runner can launch. Missing is unsupported. */
  reviewSession?: import("./review-session.js").ReviewSessionCapability;
  /** v260 (#3719): this runner can import an existing sign-in into a managed profile, for these
   * providers. Reported only by a native Linux or macOS runner outside a container or WSL. Missing
   * is unsupported. */
  providerCredentialImport?: ProviderCredentialImportCapability;
  /** Native-host runner data root. WSL contexts use the same `.agent-manager` layout in-distro. */
  dataDir: string;
  worktreeRoot: string;
  maxConcurrentSessions: number;
  /** Protocol v145: runner-owned range used to allocate one stable block per managed worktree. */
  worktreePorts?: {
    start: number;
    end: number;
    blockSize: number;
    capacity: number;
  };
  /** Exact agent-id policy. Missing maps preserve the v32 behavior: no provider quota, weight 1. */
  admission?: {
    agentLimits: Record<string, number>;
    agentWeights: Record<string, number>;
    /** Optional cross-process foreground/background turn ceiling. Omission follows process capacity. */
    activeTurnLimit?: number;
    /** Opt-in pressure policy; retain preserves the historical resident-process behavior. */
    idleProcessPolicy?: "retain" | "park_when_needed";
  };
  executionIsolation?: {
    mode: "provider" | "bwrap" | "seatbelt" | "windows-job";
    network: "inherit" | "deny";
    providerStateRetentionDays?: number;
    providerStateMaxBytes?: number;
  };
}

export type RunnerCapacityBlockerKind =
  | "runner_capacity"
  | "agent_quota"
  | "target_quota"
  | "exclusive_group"
  | "request_weight"
  | "queue_order"
  | "capacity_lock"
  | "active_turn_capacity"
  | "diagnostic_overflow";

/** Content-free explanation of the exact admission boundary holding one or more sessions. */
export interface RunnerCapacityBlocker {
  kind: RunnerCapacityBlockerKind;
  /** Identifies one live, overridable session wait. Never sent on aggregate blockers. */
  waitId?: string;
  description: string;
  usedUnits: number;
  limitUnits: number;
  requiredUnits: number;
  agentId?: string;
  targetId?: string;
  waitingSessions?: number;
}

/** Durable control-plane configuration coordinate sent to the runner. */
export interface RunnerCapacityConfiguration {
  configuredUnits: number;
  revision: number;
}

/** Local-user permission policy for reviewer executables on one Machine. */
export type ReviewerSecurityPolicy = "strict" | "personal_machine";

/** Human-controlled local executable checks; session write boundaries always apply. */
export interface RunnerReviewerSecurityConfiguration {
  policy: ReviewerSecurityPolicy;
  revision: number;
}

/** Durable control-plane configuration for opt-in provider-account failover on one Machine. */
export interface RunnerAutomaticAccountSwitchConfiguration {
  enabled: boolean;
  revision: number;
}

/** Control-plane-owned account policy for new host sessions on one Machine and provider. It holds
 * account references and policy metadata only, never credentials. Every write advances `revision`,
 * which detects conflicting edits across all of its fields. */
export interface RunnerProviderAccountDefault {
  provider: ProviderAccountDefinition["provider"];
  /** The fixed default, as older clients read it: null under any other mode, so none of them shows a
   * default the Machine isn't using. Null also restores the existing agent/default-order behavior
   * without losing the revision. */
  accountId: string | null;
  revision: number;
  /** Absent from a control plane before #4353, meaning `fixed`. */
  mode?: import("./provider-account-selection.js").ProviderAccountStoredPolicyMode;
  schemaVersion?: number;
  /** The saved default, kept under any mode so returning to Default Account restores it. */
  fixedAccountId?: string | null;
  /** Rank order for Priority Order, kept under any mode. May name an account no longer on the
   * Machine, which stays visible until a person removes it. */
  priorityAccountIds?: string[];
}

export interface RunnerCapacityDimension {
  used: number;
  limit: number | null;
  available: number | null;
}

/** Protocol v135 resource dimensions. Resident capacity remains weighted; active turns include
 * authoritative background work; retained sessions count all safe resumable conversations; and
 * parked sessions are the retained subset without a resident process. A null retained limit
 * deliberately means unbounded durable retention. */
export interface RunnerCapacityDimensions {
  activeTurns: RunnerCapacityDimension;
  residentProcessUnits: RunnerCapacityDimension;
  retainedSessions: RunnerCapacityDimension;
  parkedSessions: number;
  idleProcessPolicy: "retain" | "park_when_needed";
}

/** Runner-authored live lease accounting projected into Machine settings. */
export interface RunnerCapacityState extends RunnerCapacityConfiguration {
  authority: "runner_local" | "control_plane";
  usedUnits?: number;
  availableUnits?: number;
  queuedSessions?: number;
  blockers?: RunnerCapacityBlocker[];
  dimensions?: RunnerCapacityDimensions;
  reportedAt?: number;
}

export type RunnerStatus = "online" | "offline";

/** Durable Machine choice. The saved snapshot remains visible when rediscovery loses the target. */
export interface HarnessInstallationSelection {
  family: "claude" | "codex" | "pi";
  context: AgentContext;
  installationId: string;
  path: string;
  version?: string;
  via: NonNullable<AgentDefinition["installation"]>["via"];
  /** Current matching row, or null when the selected installation is unavailable. */
  agentId: string | null;
}

/** A target-specific preference; retained when its installation or target disappears. */
export interface TargetHarnessInstallationSelection {
  targetId: string;
  targetName: string;
  agentId: string;
  installationId: string;
  path: string;
  version?: string;
  available: boolean;
}
/** The runner needs only the selected identity, never the control plane's display snapshot. */
export type HarnessInstallationChoice = Pick<HarnessInstallationSelection,
  "family" | "context" | "installationId">;

/** Denormalised runner record as the UI consumes it (REST + WS). */
export interface RunnerView {
  runnerId: string;
  /** Principal-visible Machine ownership used to constrain new Location access. */
  scope?: ResourceScope;
  /** User-owned Machine name. Falls back to hostname/runner id when absent. */
  displayName?: string;
  hostname: string;
  os: OS;
  version: string;
  status: RunnerStatus;
  agents: AgentDefinition[];
  harnessSelections?: HarnessInstallationSelection[];
  targetHarnessSelections?: TargetHarnessInstallationSelection[];
  providerAccounts?: ProviderAccountDefinition[];
  /** Saved choices remain visible if an account disappears, so the UI can explain the conflict. */
  providerAccountDefaults?: RunnerProviderAccountDefault[];
  providerLogins?: ProviderLoginView[];
  /** v403 Google Antigravity setup. Only principals who can manage the Machine receive it. */
  antigravitySetup?: import("./antigravity-setup.js").AntigravitySetupView;
  workspaces: WorkspaceInfo[];
  /** Editors found on the host (for "Open in …"); absent/empty hides the control. */
  editors?: EditorInfo[];
  runtime?: RunnerRuntimeInfo;
  /** v132 authoritative configuration plus latest runner-authored usage. */
  capacity?: RunnerCapacityState;
  /** v173 control-plane-authoritative opt-in; absent means disabled. */
  automaticAccountSwitching?: RunnerAutomaticAccountSwitchConfiguration;
  /** v325; omission preserves Strict. */
  reviewerSecurity?: RunnerReviewerSecurityConfiguration;
  /** Principal-specific mutation permission; absent on older control planes. */
  canManage?: boolean;
  /** Protocol v60 projection. Placement is separate from the agent definitions above. */
  executionTargets?: ExecutionTargetDefinition[];
  connectedAt: number | null;
  lastSeen: number | null;
  /** PROTOCOL_VERSION the runner registered with. null/absent ⇒ unknown (a pre-v15 runner, or a
   * dashboard row last written by an older control plane) — the UI shows nothing rather than guess. */
  protocolVersion?: number | null;
  /** True once the runner has pushed a discovery result (agents_updated) since its last register.
   * Distinguishes "no agent CLIs installed" from "discovery still probing" when `agents` is empty. */
  agentsRefreshed?: boolean;
}

/** Hash-only control-plane record for one runner registration credential. Plaintext is returned
 * exactly once by create/rotate responses and is never part of this reusable view. */
export interface RunnerCredentialView {
  credentialId: string;
  runnerId: string;
  organizationId: string;
  scope: ResourceScope;
  label: string;
  status: "pending" | "active" | "revoked";
  createdAt: number;
  expiresAt: number | null;
  activatedAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  legacy: boolean;
}

export interface RunnerCredentialSecret {
  credential: RunnerCredentialView;
  token: string;
}

/**
 * Everything the UI needs to walk a user through connecting a new runner — the
 * control plane's runner WebSocket URL and LAN IP candidates so a remote machine can
 * reach a control plane bound to a non-loopback address. Credentials are issued only
 * after the user chooses an exact runner id and are never carried by this DTO.
 */
export interface OnboardingInfo {
  /** ws URL a runner registers against, using the control plane's bound host. */
  runnerWsUrl: string;
  /** The control plane's bound host and port. */
  host: string;
  port: number;
  /** Non-internal IPv4 addresses of this machine, for remote/LAN onboarding. */
  lanIps: string[];
  /** Existing runner ids, so the UI can suggest a non-colliding one. */
  existingRunnerIds: string[];
}

/* ========================================================================== */
/* Boxes (remote machines reached over SSH)                                    */
/* ========================================================================== */

export type BoxStatus = "bootstrapping" | "deploying" | "online" | "offline" | "failed";

/**
 * A remote machine the dashboard reaches over SSH and bootstraps a runner on. A box is just
 * a normal runner plus a persisted SSH config: once its runner registers (through the reverse
 * tunnel) it appears in the runner list under `runnerId`, so the UI correlates the two by id.
 */
export interface BoxView {
  disconnectMode?: "service" | "until_reboot" | "supervised";
  disconnectReason?: string;
  modeChange?: "waiting" | "changing";
  background?: boolean;
  connectionNotice?: string;
  boxId: string;
  /** User-owned Machine name shared with the correlated runner. */
  displayName?: string;
  /** SSH target, e.g. `user@host`. */
  sshTarget: string;
  /** Runner id the orchestrator launches the box's runner with. */
  runnerId: string;
  status: BoxStatus;
  /** Protocol v357: replacement verification, independent of the connected SSH transport. */
  harnessReadiness?: import("./provider-readiness.js").SshHarnessReadiness;
  /** Last bootstrap/connection error, if any. */
  lastError: string | null;
  createdAt: number;
  /** Content hash (sha256[:16]) of the runner binary last deployed to this box; null before the
   * first deploy. Compared by CONTENT (not --version) — see box-orchestrator.binaryIsCurrent. */
  deployedVersion?: string | null;
  /** Target triple detected on first bootstrap (e.g. `aarch64-unknown-linux-gnu`); tells the user
   * WHICH runner binary to rebuild when the dashboard can't resolve a fresh one. */
  triple?: string | null;
  /** Server-managed runner state layout. Legacy roots require explicit adoption before upgrade. */
  runnerDataLayout?: "legacy" | "isolated-v1";
  /** Content-free projection of the latest explicit legacy-data adoption authorization. */
  legacyDataAdoption?: {
    status: "pending" | "completed";
    authorizedAt: number;
    completedAt?: number;
  } | null;
  /** Bounded account-level state shared by every legacy box with the same SSH target and port. */
  legacyDataAccountStatus?: "unclaimed" | "pending" | "adopted";
}

/* ========================================================================== */
/* Devices (revocable client credentials for the REST + /ui surface)         */
/* ========================================================================== */

/** A paired device: holds a bearer token for REST + /ui access. The token itself
 * is returned exactly once by the pairing endpoint and stored hashed server-side. */
export interface DeviceView {
  deviceId: string;
  /** User-chosen label, e.g. "Pixel 9" — pairing is per-device, revocation is per-device. */
  name: string;
  createdAt: number;
  /** Last authenticated request (minute-granular), or null if never used. */
  lastSeenAt: number | null;
  /** Human identity and organization this credential is scoped to. */
  userId: string;
  userName: string;
  organizationId: string;
  organizationName: string;
  role: OrganizationRole;
}

/** Read-only operational facts for `wollipog admin status` (protocol v114+). Never carries secrets. */
export interface HostAdminStatusView {
  service: ControlPlaneService;
  appVersion: string;
  protocolVersion: number;
  apiVersion: number;
  health: { ok: boolean; startedAt: number; uptimeMs: number };
  bind: {
    host: string;
    port: number;
    mode: "loopback" | "wildcard" | "address";
    tailnetOnly: boolean;
    boundBeyondLoopback: boolean;
  };
  /** Configured `CONTROL_PLANE_PUBLIC_ORIGIN`, or null when pairing links fall back to bind hosts. */
  publicOrigin: string | null;
  dashboard: { webServed: boolean; pairingHosts: string[] };
  database: { path: string; ready: boolean };
  artifactStore: { path: string; ready: boolean };
  /** Protected local bootstrap credential file audit; `issues` is empty when it is safe. */
  localCredential: { path: string; safe: boolean; issues: string[] };
  runners: { registered: number; online: number; items: Array<{
    runnerId: string; status: string; version: string; protocolVersion: number | null;
    /** Optional additive host-admin projection. No provider paths, accounts, or credentials. */
    harnessReadiness?: {
      connectedAt: number | null;
      refreshed: boolean;
      agents: Array<{ id: string; available: boolean; installationAvailable?: boolean; ownershipBlocked: boolean }>;
      accounts?: Array<{ id: string; authStatus: ProviderAccountDefinition["authStatus"] }>;
    };
  }> };
  devices: { paired: number };
  warnings: string[];
}

export type HostAdminCheckStatus = "pass" | "warn" | "fail";

/** One doctor check. `remedy` is an operator action, never a secret. */
export interface HostAdminCheck {
  id: string;
  status: HostAdminCheckStatus;
  summary: string;
  detail?: string;
  remedy?: string;
}

/** `GET /api/admin/doctor` (protocol v117+): server-side checks plus the status they were derived from. */
export interface HostAdminDoctorView {
  generatedAt: number;
  /** True when no check failed; warnings do not clear this. */
  ok: boolean;
  checks: HostAdminCheck[];
  status: HostAdminStatusView;
}

export type OrganizationRole = "owner" | "admin" | "operator" | "viewer";
/** The control plane's personal organization. Global resources (routes that are neither
 * member-scoped nor organization-admin routes, such as provider profile actions) belong to it, so
 * Owners and Admins of any other organization are refused them. */
export const PERSONAL_ORGANIZATION_ID = "org_personal";
export type UserStatus = "active" | "suspended";

export interface OrganizationView {
  organizationId: string;
  name: string;
  createdAt: number;
}

export interface OrganizationMembershipView {
  organizationId: string;
  organizationName: string;
  userId: string;
  userName: string;
  userStatus: UserStatus;
  role: OrganizationRole;
  createdAt: number;
}

export interface TeamView {
  teamId: string;
  organizationId: string;
  name: string;
  memberUserIds: string[];
  createdAt: number;
}

export interface IdentityContextView {
  userId: string;
  userName: string;
  organizationId: string;
  organizationName: string;
  role: OrganizationRole;
  deviceId: string | null;
  localBootstrap: boolean;
  /** True only in `GET /api/identity`, for the signed-in member whose name is still the default the
   * server gave the bootstrap owner, until their name is first saved (#3001). Absent otherwise and
   * from older control planes, which a client treats as a chosen name. */
  defaultName?: true;
}

export interface IdentityAdministrationView {
  context: IdentityContextView;
  organizations: OrganizationView[];
  memberships: OrganizationMembershipView[];
  teams: TeamView[];
}

export interface MutationAuditView {
  auditId: string;
  actorKind: "human" | "agent" | "anonymous";
  actorId?: string;
  userId?: string;
  deviceId?: string;
  organizationId?: string;
  method: string;
  route: string;
  targetId?: string;
  statusCode: number;
  createdAt: number;
}

export type ResourceOwner =
  | { kind: "organization"; organizationId: string }
  | { kind: "user"; userId: string }
  | { kind: "team"; teamId: string };

export interface ResourceScope {
  organizationId: string;
  owner: ResourceOwner;
}

/** Every principal who can see the narrower scope must also be able to see the wider scope.
 * Considers only the scope values, never team membership: the control plane widens this with a
 * membership lookup server-side, and the web client mirrors it for preflight presentation only. */
export function scopeAudienceContained(narrower: ResourceScope, wider: ResourceScope): boolean {
  if (narrower.organizationId !== wider.organizationId) return false;
  if (wider.owner.kind === "organization") return true;
  if (narrower.owner.kind !== wider.owner.kind) return false;
  if (narrower.owner.kind === "user" && wider.owner.kind === "user") {
    return narrower.owner.userId === wider.owner.userId;
  }
  return narrower.owner.kind === "team" && wider.owner.kind === "team" &&
    narrower.owner.teamId === wider.owner.teamId;
}

/* ========================================================================== */
/* Sessions                                                                   */
/* ========================================================================== */

/**
 * Session lifecycle. Drives the Kanban board columns and card chrome.
 *   queued        - created, runner has not started it yet
 *   starting      - process spawning + ACP initializing
 *   running       - a prompt turn is in progress (agent is working)
 *   input_required - blocked on the user (permission approval or follow-up)
 *   idle          - agent finished a turn, ready for the next prompt
 *   completed     - session ended normally
 *   failed        - process/ACP error or crash
 *   stopped       - user stopped it
 */
export type SessionStatus =
  | "queued"
  | "starting"
  | "running"
  | "input_required"
  | "idle"
  | "completed"
  | "failed"
  | "stopped";

/** Server-owned archive lifecycle. An active archive request stays visible until the runner
 * proves that its provider process is terminal or absent. Omitted means no archive operation is
 * pending (including older control planes). */
export type ArchiveStatus = "stop_pending" | "stop_failed";

export type ArchiveStopFailureCode = "timeout" | "retry_exhausted" | "runner_rejected";

/** Structured, server-owned Stop operation. Failure never proves that runtime capacity was
 * released, and the operation identity remains stable across idempotent retries. */
export interface StopOperationView {
  operationId: string;
  status: ArchiveStatus;
  requestedAt: number;
  /** Time of the latest distinct delivery-correlation boundary. Rewriting the same pending attempt
   * during reconnect does not advance it. A v89+ recovery boundary is logically ordered after its
   * timeout or retry-exhaustion failure, so after wall-clock rollback this value may be normalized
   * just beyond the failure timestamp rather than record the current wall time. */
  lastAttemptAt: number;
  /** Number of distinct delivery-correlation boundaries in the current explicit recovery window.
   * This includes v89+ automatic recovery replays made while a recoverable failure stays visible. */
  attemptCount: number;
  /** When the runner accepted the current delivery attempt. Acceptance starts a bounded
   * completion window but is not evidence that runtime capacity was released. */
  acceptedAt?: number;
  capacityReleased: false;
  failure?: {
    code: ArchiveStopFailureCode;
    message: string;
    failedAt: number;
  };
}

/** Compatibility name retained for clients that consume archive-specific Stop state. */
export type ArchiveOperationView = StopOperationView;

/** Archive must release runtime capacity for every non-terminal provider lifecycle. Idle is
 * intentionally included: it can retain a resident provider process and runner/target leases. */
export function archiveRequiresStop(status: SessionStatus): boolean {
  return !isTerminal(status);
}

/** Kanban board columns. A session's column is derived from status unless the
 * user has manually filed it (e.g. moved to "review" or archived). */
export type BoardColumn = "queued" | "running" | "input_required" | "review" | "done";

export const BOARD_COLUMNS: { id: BoardColumn; title: string }[] = [
  { id: "queued", title: "Queued" },
  { id: "running", title: "Running" },
  { id: "input_required", title: "Needs Input" },
  { id: "review", title: "Review" },
  { id: "done", title: "Done" },
];

/** Default column for a status (used when a session is not manually filed). */
export function columnForStatus(status: SessionStatus): BoardColumn {
  switch (status) {
    case "queued":
      return "queued";
    case "starting":
    case "running":
      return "running";
    case "input_required":
      return "input_required";
    case "idle":
      return "review";
    case "completed":
    case "failed":
    case "stopped":
      return "done";
  }
}

export interface PlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "low" | "medium" | "high";
}

export interface PermissionOption {
  optionId: string;
  name: string;
  /** Optional bounded explanation, used by authentication-method choices. */
  description?: string;
  /** ACP option kind, e.g. allow_once / allow_always / reject_once / reject_always */
  kind?: string;
}

/** Bounded lifecycle reason shared by question and permission history. The selected option and
 * answered flag retain provider-neutral decision detail; this field explains how the ask ended. */
export type StructuredRequestResolutionReason =
  | "submitted"
  | "dismissed"
  | "replaced"
  | "expired"
  | "provider_resolved";

/** Bounded rendering of WHAT is being approved (tool name + its input) — the trust surface:
 * an Allow button without the command/diff it authorizes defeats confirm-before-apply. */
export interface ApprovalContext {
  /** v425: display the runner's recovery-baseline consent/guidance instead of account facts.
   * Presentation only; this marker grants no action or baseline authority. */
  providerRecoveryBaseline?: true;
  /** v435: bounded runner guidance after account verification but failed provider resume.
   * Presentation only. Never a provider error, credential or authorization to resume. */
  providerResumeFailure?: string;
  /** Trusted bridge reports requested provider access expansion; never a delegatable code intent. */
  providerPermissionExpansion?: boolean;
  /** Concrete operation recovered by the provider bridge. Display reasons and tool input's
   * claimed intent never populate it. Missing/truncated operation stays unverified. */
  operation?: ({ kind: "command"; input: string; cwd?: string;
    /** Runner observation for diagnostics only. Authorization still requires filesystem evidence.
     * `acp_session`: agy's Cwd-less run_command runs in the folder its conversation was created in,
     * which the runner created or verified as this session's working directory. */
    cwdSource?: "acp_tool_update" | "acp_session" } | { kind: "file"; path: string } |
    { kind: "permission_grant"; lifetime: "session" }) & {
      /** Runner-derived physical targets. Provider-authored claims never populate this evidence. */
      filesystem?: { cwd?: string; targets: Array<{ path: string; resolvedPath: string;
        /** Runner-attested: the real path is inside a directory the runner knows holds credentials. */
        credentialStore?: true;
        /** v230: the runner-observed `dev:ino` (of the parent for a file to be created), so a recheck
         * rejects a swapped inode. Opaque to the control plane. */
        identity?: string }>;
        /** v230 (#2940): present only when the runner canonicalized the session's worktree root and
         * every target and the cwd resolved inside it. `sessionRoot` is the root as the session was
         * launched with it; `root` is its real path. Absence makes the effect unresolved. */
        containment?: { version: 1; root: string; sessionRoot: string } };
    };
  toolName?: string;
  /** Human-readable input rendering (command text, file path + content excerpt, JSON), bounded
   * by the emitter — never the raw multi-MB payload. */
  input?: string;
  /** Provider-structured command identity used only for exact action admission. Display text such
   * as an approval reason must never populate this field. App Server identities are bound to the
   * active root provider invocation so stale or subagent requests fail closed. */
  commandIdentity?: {
    transport: "codex-app-server";
    threadId: string;
    turnId: string;
    itemId: string;
    input: string;
  };
  /** Normalized, bounded resource selectors asserted by the authenticated runner. The control
   * plane parses path/network structure before matching; it does not independently inspect the
   * runner's filesystem or DNS. Auto-allow policies cannot depend on asserted escalation state. */
  path?: string;
  network?: string;
  branch?: string;
  /** Reviewer that escalated this action to a human. Absent for direct/manual approval modes. */
  escalatedBy?: GovernanceReviewer;
}

/** Content-minimized request emitted by the runner's per-session Claude hook sidecar. Raw tool
 * input and transcript paths never cross this boundary. */
export type ClaudeHookEventName = "PreToolUse" | "PostToolUse" | "UserPromptSubmit";
export interface PolicyHookEvaluationRequest {
  hookEventName: ClaudeHookEventName;
  providerSessionId: string;
  permissionMode?: string;
  toolUseId?: string;
  context?: Pick<ApprovalContext, "toolName" | "path" | "network" | "branch">;
  /** Present only on the first half-open request after a local circuit cooldown. */
  transportRecoveredFrom?: number;
  /** Returned by an earlier `ask`. The same hook invocation polls with this id until terminal. */
  approvalRequestId?: string;
}

/** Rolling-compatible HTTP proof that the exact launched hook can poll a durable ask. Kept out of
 * the JSON envelope because a v65 control plane rejects unknown body fields during rollback. */
export const LEGACY_POLICY_HOOK_POLL_CAPABILITY_HEADER = "x-mam-hook-poll-capability" as const;
export const WOLLIPOG_POLICY_HOOK_POLL_CAPABILITY_HEADER = "x-wollipog-hook-poll-capability" as const;
export const POLICY_HOOK_POLL_CAPABILITY_HEADER = WOLLIPOG_POLICY_HOOK_POLL_CAPABILITY_HEADER;
export const POLICY_HOOK_POLL_CAPABILITY = "same-invocation-v1";

/** A missing policy defers to Claude's native permission behavior; it is not an implicit allow. */
export type PolicyHookDecision = GovernancePolicyEffect | "defer" | "provider_ask";

/** Phase 4 `ask` responses park the same hook invocation on a durable CP-owned decision. */
export interface PolicyHookEvaluationResponse {
  decision: PolicyHookDecision;
  reason?: string;
  approvalRequestId?: string;
  retryAfterMs?: number;
  expiresAt?: number;
}

/** User attention is orthogonal to lifecycle: a paused turn may need an answer, authentication,
 * or approval, while an older runner may expose only the undifferentiated input_required state. */
export type SessionAttentionKind =
  | "approval_required"
  | "answer_required"
  | "recovery_required"
  | "authentication_required"
  | "review_requested"
  | "input_required";

export interface SessionAttentionStatus {
  kind: SessionAttentionKind;
  label: string;
  description: string;
}

/** How many `tool_call` observations of one agent tool-call id the control plane retains before
 * that id stops identifying exactly one child. `collapseAgentSpawnObservations` resolves no
 * identity at this many observations — Claude's partial stream plus its full assistant record are
 * the legitimate pair, and a third statement means the provider reused the id — and the projector
 * stops accumulating there, because nothing past the cap can change the classification.
 *
 * The web client's per-id re-statement count saturates at the same value (#1385), which is what
 * keeps the Agents panel's roster fingerprint bounded: it carries every classification the
 * registry can still reach while moving at most twice per child over a whole session, rather than
 * once per streamed event (#1289). Both sides read this constant, so the caps move together;
 * neither may restate it as a literal. */
export const AGENT_SPAWN_OBSERVATION_CAP = 3;

/** One exact child identity projected from the runner-owned session history. `toolCallId` is the
 * spawning agent tool; `parentToolUseId` is copied only from that structured spawn event. */
export interface ChildSessionRegistryEntry {
  toolCallId: string;
  parentToolUseId?: string;
  name: string;
  role?: string;
  status: string;
  lifecycle?: AuthoritativeSubagentLifecycle;
  sourceSeq: number;
  startedAt: number;
  lastActivityAt: number;
  completedAt?: number;
  toolCount: number;
  latestTool?: { title: string; active: boolean };
}

/** Pending ownership is returned separately and on every page so pagination can never hide or
 * silently retarget an unresolved request. A false `resolved` value remains session-actionable. */
export interface ChildSessionAttentionOwner {
  requestId: string;
  toolCallId: string;
  resolved: boolean;
  name?: string;
  role?: string;
}

export interface ChildSessionRegistryPage {
  children: ChildSessionRegistryEntry[];
  attentionOwners: ChildSessionAttentionOwner[];
  /** Exact agent ids that could not safely become rows because the provider reused an id. */
  unidentifiedChildren: number;
  eventEpoch: number;
  nextAfter: number | null;
  truncated: boolean;
}

/** Canonical, compatibility-safe projection of the concrete action a person must take. */
export function sessionAttentionStatus(
  session: Pick<SessionView, "status" | "pendingApproval" | "attentionOwners"> &
    Partial<Pick<SessionView, "orchestratorCampaign" | "campaignRequests" | "pendingRequestOwners">>,
): SessionAttentionStatus | null {
  const result = singleSessionAttentionStatus(session);
  if (!result || !session.pendingApproval?.ownerToolUseId || session.pendingApproval.additionalRequests?.length) return result;
  const owner = session.attentionOwners?.find((value) =>
    value.requestId === session.pendingApproval?.requestId && value.toolCallId === session.pendingApproval.ownerToolUseId);
  if (owner?.resolved) {
    const role = owner.role?.replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
    const identity = `${owner.name ?? "Subagent"}${role ? ` · ${role}` : ""}`;
    return { ...result, label: `${identity} · ${result.label}`,
      description: `${identity} owns this request. ${result.description} Open Agents to inspect the exact worker and request.` };
  }
  return { ...result, label: `Child ${result.label}`,
    description: `A child agent owns this request. ${result.description} Open Agents to inspect the owner and exact request.` };
}

/** One kind of attention a session needs, with every request of that kind behind it. */
export interface SessionAttentionGroup extends SessionAttentionStatus {
  /** How many requests carry this label. */
  count: number;
  /** In priority order, then arrival. */
  requests: PendingApproval[];
  /** Who owns each request, in the same order: the main agent, a resolved child, or an unresolvable child. */
  owners: string[];
}

function humanOwnsPendingRequest(
  ownership: SessionView["pendingRequestOwners"] | undefined,
  request: PendingApproval,
): boolean {
  if (!ownership) return true;
  const exact = ownership.requests?.find((candidate) =>
    candidate.requestId === request.requestId &&
    (!candidate.occurrenceId || !request.occurrenceId || candidate.occurrenceId === request.occurrenceId));
  if (exact) return exact.owner === "human";
  // Missing exact metadata is a compatibility gap, never evidence that a human request is safe
  // to hide. The zero-human aggregate is the only count-only projection that can suppress all.
  return ownership.human !== 0;
}

/**
 * The per-kind breakdown a list card shows instead of the rolled-up "N Actions Required": one group
 * per attention label, in priority order, each with its count. A session with one request yields
 * one group of one, so a surface can use this for every card and never special-case the rollup.
 */
export function sessionAttentionBreakdown(
  session: Pick<SessionView, "status" | "pendingApproval" | "attentionOwners"> &
    Partial<Pick<SessionView, "orchestratorCampaign" | "campaignRequests" | "pendingRequestOwners">>,
): SessionAttentionGroup[] {
  const requests = prioritizedPendingRequests(session.pendingApproval)
    .filter((request) => humanOwnsPendingRequest(session.pendingRequestOwners, request));
  if (requests.length === 0 && pendingRequests(session.pendingApproval).length > 0) {
    const fallback = singleSessionAttentionStatus({
      status: session.status,
      pendingApproval: null,
      orchestratorCampaign: session.orchestratorCampaign,
      campaignRequests: session.campaignRequests,
    });
    return fallback ? [{ ...fallback, count: 0, requests: [], owners: [] }] : [];
  }
  if (requests.length === 0) {
    const fallback = singleSessionAttentionStatus(session);
    return fallback ? [{ ...fallback, count: 0, requests: [], owners: [] }] : [];
  }
  const groups: SessionAttentionGroup[] = [];
  for (const request of requests) {
    const status = singleSessionAttentionStatus({ status: session.status, pendingApproval: request });
    if (!status) continue;
    const owner = session.attentionOwners?.find((value) =>
      value.requestId === request.requestId && value.toolCallId === request.ownerToolUseId);
    const role = owner?.role?.replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
    const ownerLabel = !request.ownerToolUseId
      ? "Main Agent"
      : owner?.resolved ? `${owner.name ?? "Subagent"}${role ? ` · ${role}` : ""}` : "Child Owner Unavailable";
    const group = groups.find((candidate) => candidate.label === status.label);
    if (group) {
      group.count += 1;
      group.requests.push(request);
      group.owners.push(ownerLabel);
    } else {
      groups.push({ ...status, count: 1, requests: [request], owners: [ownerLabel] });
    }
  }
  return groups;
}

function singleSessionAttentionStatus(
  session: Pick<SessionView, "status" | "pendingApproval"> &
    Partial<Pick<SessionView, "orchestratorCampaign" | "campaignRequests" | "pendingRequestOwners">>,
): SessionAttentionStatus | null {
  const humanCampaignRequests = sessionCampaignRequests(session)?.human ?? 0;
  const requests = pendingRequests(session.pendingApproval)
    .filter((request) => humanOwnsPendingRequest(session.pendingRequestOwners, request));
  if (requests.length === 0 && session.pendingApproval) {
    return humanCampaignRequests > 0 ? {
      kind: "input_required",
      label: "Needs Your Input",
      description: humanCampaignRequests === 1
        ? "1 human-owned campaign request needs your input."
        : `${humanCampaignRequests} human-owned campaign requests need your input.`,
    } : null;
  }
  const pending = requests[0] ?? session.pendingApproval;
  if (requests.length > 1) {
    const children = requests.filter((request) => request.ownerToolUseId).length;
    const handoffs = requests.filter((request) => isCampaignHandoffQuestion(request.workflowDecision)).length;
    const questions = requests.filter((request) => !isCampaignHandoffQuestion(request.workflowDecision) &&
      (request.kind === "question" || isOwnerQuestionRequest(request))).length;
    const authentication = requests.filter((request) => request.kind === "authentication").length;
    const approvals = requests.length - questions - authentication - handoffs;
    return {
      kind: "input_required",
      label: `${requests.length} Actions Required`,
      description: handoffs === 0
        ? `${requests.length} unresolved requests: ${approvals} approvals, ${questions} questions, ${authentication} authentication requests; ${children} belong to child agents. Open Agents to inspect each request.`
        : `${approvals} approvals, ${questions} questions, and ${authentication} authentication requests remain open. ${handoffs} handoff notice${handoffs === 1 ? " needs" : "s need"} acknowledgment. Of the ${requests.length} open requests, ${children} belong to child agents. Open Agents to inspect each request.`,
    };
  }
  if (isCampaignHandoffQuestion(pending?.workflowDecision)) {
    return {
      kind: "input_required",
      label: "Handoffs to Acknowledge",
      description: "Review and acknowledge the campaign handoffs. The work stays listed in Campaign Status.",
    };
  }
  if (isOwnerQuestionCard(pending)) {
    // An Owner Question (#4270), stored or as the session detail presents it, is the Orchestrator
    // asking the person, not an approval it waits on.
    return {
      kind: "input_required",
      label: "Needs Your Input",
      description: isChildQuestionSnapshot(pending?.workflowDecision?.resourceSnapshot)
        ? "This session asked you a question. Answer it to continue."
        : "The Orchestrator asked you a question and keeps working while it waits for your answer.",
    };
  }
  if (pending?.kind === "question" && pending.recoveryReason === "provider_restart") {
    return {
      kind: "recovery_required",
      label: "Recovery Required",
      description: pending.recoveryAction === "resume_answer"
        ? "The runner restarted while the agent was waiting. Submit the preserved answer to resume the conversation."
        : "The runner restarted while the agent was waiting for an answer. Resolve the preserved question before continuing.",
    };
  }
  if (pending?.kind === "question") {
    return {
      kind: "answer_required",
      label: "Answer Required",
      description: "The agent asked a question and is waiting for an answer.",
    };
  }
  if (pending?.kind === "authentication") {
    return {
      kind: "authentication_required",
      label: "Authentication Required",
      description: "The agent is waiting for authentication.",
    };
  }
  if (pending) {
    return {
      kind: "approval_required",
      label: "Approval Required",
      description: "The agent is waiting for an approval decision.",
    };
  }
  if (humanCampaignRequests > 0) {
    return {
      kind: "input_required",
      label: "Needs Your Input",
      description: humanCampaignRequests === 1
        ? "1 human-owned campaign request needs your input."
        : `${humanCampaignRequests} human-owned campaign requests need your input.`,
    };
  }
  if (session.status === "input_required") {
    return {
      kind: "input_required",
      label: "Input Required",
      description: "This session needs user input, but an older or incomplete update did not identify the action.",
    };
  }
  return null;
}

/** One option in a structured agent question. The normalized contract preserves provider-native
 * labels and descriptions without exposing provider-specific wire shapes to the UI. */
export interface QuestionOption {
  label: string;
  description?: string;
}

export interface AgentQuestion {
  /** Provider-supplied context for this question. */
  context?: string;
  /** Opaque answer key. For native Claude this is the question TEXT (the SDK looks answers up
   * by text) — the UI must treat it as opaque and key answers by it verbatim. */
  id: string;
  /** Short chip label, e.g. "Language". */
  header?: string;
  question: string;
  /** Offered multi-select answers are label arrays; an exclusive custom answer is a string.
   * Selection cardinality applies only to arrays, never to custom text. */
  multiSelect?: boolean;
  options: QuestionOption[];
  /** Legacy declaration for standalone free-text fields. Choice questions always offer text,
   * including when this flag is absent or false. */
  allowOther?: boolean;
  /** Optional provider form fields may be omitted. Absence keeps the legacy required behavior. */
  required?: boolean;
  /** A native typed form may be unable to deliver arbitrary text. Keep the request pending and
   * show this explicit provider limitation rather than converting text to a boolean or enum. */
  customAnswerError?: string;
  /** Render free-form input without echoing its value on screen. Answers remain transient. */
  secret?: boolean;
  /** Provider primitive expected for free-form input. Values cross the normalized boundary as
   * strings and the owning driver converts them back to its native wire type. */
  inputFormat?: "text" | "email" | "url" | "date" | "date-time" | "number" | "integer";
  minLength?: number;
  /** Absent means the provider declared no bound; validators fall back to
   * DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH rather than accepting an unbounded answer. */
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minSelections?: number;
  maxSelections?: number;
}

export function isSupportedAgentQuestion(question: AgentQuestion): boolean {
  return question.options.length > 0 || question.allowOther === true;
}

/** Upper bound applied to any provider free-text answer that declares no `maxLength`. Providers
 * are not obliged to bound their own fields, and an unbounded answer rides verbatim into the
 * provider response and the durable event log, so the shared validators impose this default. */
export const DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH = 4000;

/** Validate one provider-declared free-text value. Shared by the UI's submit gate and the
 * control plane's authoritative answer validation so both layers enforce the same constraints. */
export function validateQuestionFreeText(question: AgentQuestion, value: string): string | null {
  if (!value.trim().length) return "expects a non-empty response";
  if (question.customAnswerError) return question.customAnswerError;
  if (question.minLength != null && value.length < question.minLength) {
    return `expects at least ${question.minLength} character(s)`;
  }
  const maxLength = question.maxLength ?? DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH;
  if (value.length > maxLength) {
    return `expects at most ${maxLength} character(s)`;
  }
  if (question.inputFormat === "number" || question.inputFormat === "integer") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || (question.inputFormat === "integer" && !Number.isInteger(parsed))) {
      return `expects a valid ${question.inputFormat}`;
    }
    if (question.minimum != null && parsed < question.minimum) return "is below its minimum";
    if (question.maximum != null && parsed > question.maximum) return "is above its maximum";
  }
  if (question.inputFormat === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    return "expects a valid email address";
  }
  if (question.inputFormat === "url" && !/^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$/.test(value)) {
    return "expects a valid URI";
  }
  if (question.inputFormat === "date" && !isValidDate(value)) return "expects a valid date";
  if (
    question.inputFormat === "date-time" &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) || !isValidDate(value.slice(0, 10)) || Number.isNaN(Date.parse(value)))
  ) {
    return "expects a valid date and time";
  }
  return null;
}

function isValidDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

/**
 * Validate a submitted answer map against the questions it answers. Returns null when valid,
 * else a human-readable reason. An EMPTY map is valid: legacy callers use it for dismissal,
 * while an explicit submit action may accept an all-optional form. Guards the /answer route:
 * answers ride verbatim into the agent's updatedInput, so unknown keys, wrong shapes
 * (array for single-select), or labels that were never offered must be rejected server-side.
 */
export function validateQuestionAnswers(
  questions: AgentQuestion[],
  answers: Record<string, string | string[]>,
  action?: "submit" | "dismiss",
): string | null {
  const keys = Object.keys(answers);
  if (action === "dismiss" && keys.length > 0) return "a dismissal cannot include answers";
  if (keys.length === 0 && action !== "submit") return null; // legacy or explicit dismiss
  const byId = new Map(questions.map((q) => [q.id, q]));
  for (const key of keys) {
    const q = byId.get(key);
    if (!q) return `unknown question: ${key.slice(0, 80)}`;
    const value = answers[key];
    const offered = new Set(q.options.map((o) => o.label));
    if (q.multiSelect && typeof value === "string") {
      const freeTextError = validateQuestionFreeText(q, value);
      if (freeTextError) return `"${q.id.slice(0, 80)}" ${freeTextError}`;
    } else if (q.multiSelect) {
      if (!Array.isArray(value)) {
        return `"${q.id.slice(0, 80)}" expects an array of labels`;
      }
      if (value.some((v) => typeof v !== "string" || !offered.has(v))) {
        return `"${q.id.slice(0, 80)}" got a label that was not offered`;
      }
      if (new Set(value).size !== value.length) {
        return `"${q.id.slice(0, 80)}" got duplicate labels`;
      }
      const minimum = q.minSelections ?? (q.required === false ? 0 : 1);
      if (value.length < minimum) return `"${q.id.slice(0, 80)}" expects at least ${minimum} selection(s)`;
      if (q.maxSelections != null && value.length > q.maxSelections) {
        return `"${q.id.slice(0, 80)}" expects at most ${q.maxSelections} selection(s)`;
      }
    } else {
      if (typeof value !== "string") return `"${q.id.slice(0, 80)}" expects one offered label`;
      if (!offered.has(value) && !isSupportedAgentQuestion(q)) {
        return `"${q.id.slice(0, 80)}" expects one offered label`;
      }
      if (!offered.has(value)) {
        const freeTextError = validateQuestionFreeText(q, value);
        if (freeTextError) return `"${q.id.slice(0, 80)}" ${freeTextError}`;
      }
    }
  }
  for (const q of questions) {
    // Object.hasOwn, not `in`: question ids come from agent-controlled text, and an id like
    // "constructor" would satisfy an `in` check via the prototype chain — passing validation
    // with no actual answer for that question.
    if (q.required !== false && !Object.hasOwn(answers, q.id)) return `missing answer for: ${q.id.slice(0, 80)}`;
  }
  return null;
}

/** The most free text a stored answer summary keeps (#2188). */
export const QUESTION_ANSWER_SUMMARY_TEXT_MAX_LENGTH = 500;

/**
 * One question's answer as the session event log keeps it (#2188). Chosen option labels are kept:
 * they are the agent's own offered labels. Free text is kept only for a question that is neither
 * `secret` nor an `email` field, redacted like transcript text and bounded; otherwise `withheld`
 * records that an answer was given without its content. A `secret` question keeps nothing but that.
 */
export interface QuestionAnswerSummaryEntry {
  /** The answered `AgentQuestion.id`, verbatim. */
  questionId: string;
  /** The offered option labels chosen, in submitted order. */
  selected?: string[];
  /** Free text, redacted and bounded to `QUESTION_ANSWER_SUMMARY_TEXT_MAX_LENGTH` characters. */
  text?: string;
  /** The stored text was cut at the bound. */
  truncated?: true;
  /** An answer was given and deliberately not stored. */
  withheld?: true;
}

/**
 * Build the stored summary of a validated answer map, one entry per answered question in question
 * order. `redact` is the transcript redaction the control plane applies to free text before it is
 * bounded, so a credential that straddles the bound is still caught whole.
 */
export function summarizeQuestionAnswers(
  questions: readonly AgentQuestion[],
  answers: Readonly<Record<string, string | string[]>>,
  redact: (text: string) => string = (text) => text,
): QuestionAnswerSummaryEntry[] {
  const entries: QuestionAnswerSummaryEntry[] = [];
  for (const question of questions) {
    if (!Object.hasOwn(answers, question.id)) continue;
    const value = answers[question.id];
    const questionId = question.id;
    if (question.secret) {
      entries.push({ questionId, withheld: true });
      continue;
    }
    const offered = new Set(question.options.map((option) => option.label));
    if (Array.isArray(value)) {
      entries.push({ questionId, selected: value.filter((label) => typeof label === "string" && offered.has(label)) });
      continue;
    }
    if (typeof value !== "string") continue;
    if (!question.multiSelect && offered.has(value)) {
      entries.push({ questionId, selected: [value] });
      continue;
    }
    if (question.inputFormat === "email") {
      entries.push({ questionId, withheld: true });
      continue;
    }
    const characters = Array.from(redact(value));
    entries.push(characters.length > QUESTION_ANSWER_SUMMARY_TEXT_MAX_LENGTH
      ? { questionId, text: characters.slice(0, QUESTION_ANSWER_SUMMARY_TEXT_MAX_LENGTH).join(""), truncated: true }
      : { questionId, text: characters.join("") });
  }
  return entries;
}

export type ApprovalKind =
  /** Runner-owned, owner-resolved relaunch after loss of a native Orchestrator's runtime. */
  | "runner_recovery"
  | "permission"
  | "authentication"
  | "cost_budget"
  | "cost_checkpoint"
  | "cost_unpriced"
  | "daily_budget"
  | "max_tool_calls"
  | "policy_hook"
  | "workflow_decision"
  | "question"
  /** v382 (#604): a person enqueued or merged a session's pull request from Wollipog. */
  | "pull_request_merge";

export interface WorkflowDecisionOption {
  optionId: string;
  label: string;
  description?: string;
}

/** Authority is independent of ledger membership. Revision zero denotes a legacy initial scope. */
/**
 * A Custom campaign's epic seed (#4104). A first message that writes a digit string but names no
 * explicit issue list is read by the Decision Model's `scope_grant` kind after the session starts.
 * `pending` holds delegation until that reading settles. `seeded`: the reading named exactly one
 * issue that the runner verified has members, now `issueScopeProposalEpic`, and the person approves
 * the scope as before. `none`: it named no epic, so nothing is held. `owner`: the reading failed or
 * was uncertain, so the person approves the scope with no seed. Nothing is ever parsed from the
 * text instead, and no state grants anything.
 */
export interface CampaignIssueScopeSeed {
  state: "pending" | "seeded" | "none" | "owner";
  /** SHA-256 of the exact first message the seed reads. */
  messageDigest: string;
  occurrenceId?: string;
  /** #4282: a pending seed awaits the Custom Orchestrator's proposal (`proposal: true`), checked
   * against the person's own message; one without it was a server reading in flight before #4282. */
  proposal?: true;
  /** Who wrote the first message, which decides what an admitted proposal may grant (#4259): only
   * the owner's own launch request or message grants issue numbers. */
  author?: "launch_request" | "owner" | "other" | "unattributed";
}

export interface CampaignIssueScope {
  /** The launch Location's repository: the boundary's first entry. */
  repository: string;
  /** The numbers of `issues` in `repository`, kept for runners and clients that read one
   * repository (#4118). Always derived from `issues` when it is present. */
  issueNumbers: number[];
  /** Every authorized issue, repository-qualified (#4118), sorted by repository then number. A
   * scope stored before #4118 omits it and reads as `issueNumbers` in `repository`. A runner is
   * sent its own repository's part in the shape above, without this list. */
  issues?: CampaignIssueRef[];
  revision: number;
  authorizedByUserId: string;
  authorizedAt: number;
  /** Human provenance remains immutable across agent dispositions. */
  disposition?: { bySessionId: string; at: number; occurrenceId: string; boundaryRevision: number };
}

import type { CampaignIssueRef } from "./campaign-work-ledger.js";
export interface CampaignIssueScopeRequest {
  requestId: string;
  expectedRevision: number;
  additions: CampaignIssueRef[];
  removals: CampaignIssueRef[];
  explanation: string;
  /** `selection` fills the owner's selection from the first message's scope grant (#4103). Under a
   * healthy selection grant a proposal without lineage takes the same route. `prior_occurrence`
   * (#5162, v427) carries one unfinished issue over from `campaignSessionId`, an earlier root of the
   * automation that started this campaign; the server verifies everything else and transfers the
   * issue out of that campaign when the change is applied. */
  lineage?: { kind: "epic"; epic: number; /** The epic's repository, defaulting to the launch repository (#4118). */ repository?: string } |
    { kind: "follow_up"; publicationOccurrenceId: string } | { kind: "selection" } |
    { kind: "prior_occurrence"; campaignSessionId: string };
  /** The Orchestrator's structured proposal (#4282, protocol 308): each addition's origin and
   * rationale, the count, constraints and withheld operations it read from the owner's message. */
  proposal?: import("./scope-proposal.js").CampaignScopeProposalInput;
}

/** One repository's part of a scope change (#4118). */
export interface CampaignIssueScopeRepositoryChange {
  repository: string;
  before: number[];
  additions: number[];
  removals: number[];
}

export interface CampaignFailedRunEvidence {
  /** Repository/PR/head from the origin work item's server-proven ownership; IDs locate forge reads. */
  repository: string;
  pullRequest: number;
  headSha: string;
  runId: number;
  jobId: number;
  /** Read from the exact job's check_run_url and check run, never supplied by the requester. */
  checkRunId: number;
  checkName: string;
  /** v378: Failed required check from the same PR run; may be the cited check itself. */
  requiredCheck?: { checkRunId: number; checkName: string };
}

export interface CampaignIssueAdmission {
  /** Server-derived relatedness basis. */
  relatedness?: { basis: "decision_model" } | ({ basis: "failed_campaign_run" } & CampaignFailedRunEvidence);
  boundaryRevision: number;
  evidenceDigest: string;
  /** Original publication authority survives compatible reauthorization, never a new grant. */
  publicationAuthority?: { authorizedByUserId: string; objectiveDigest: string };
  /** A prior-occurrence carry-over's issue labels as its floors read them, sorted and bound by the
   * evidence digest (#5162). Resolution checks them against the Human Required rules then in force. */
  checkedLabels?: string[];
}

export interface CampaignIssueScopeSnapshot {
  category: "campaign_issue_scope";
  /** The launch Location's repository; `before`, `additions` and `removals` are its numbers. */
  repository: string;
  expectedRevision: number;
  before: number[];
  additions: number[];
  removals: number[];
  /** The same change in every other boundary repository the scope holds or the change touches
   * (#4118), sorted by repository. Omitted when the scope stays in the launch repository. */
  otherRepositories?: CampaignIssueScopeRepositoryChange[];
  explanation: string;
  /** `repository` is present only for an assignment outside the launch repository. */
  affectedAssignments: Array<{ sessionId: string; issue: number; repository?: string }>;
  affectedDecisions: string[];
  activeChildren: Array<{ sessionId: string; title: string; assignmentDigest: string }>;
  lineage?: CampaignIssueScopeRequest["lineage"];
  issueAdmission?: CampaignIssueAdmission;
  /** Server-inspected exact payloads, including settlements approved through the human route. */
  verifiedPublications?: Array<{ publicationOccurrenceId: string; issue: number }>;
  /** Present when the Orchestrator's own proposal is the owner's to approve because of the first
   * message's scope grant (#4102). Server-derived; it changes who decides, never what is granted. */
  grantReview?: CampaignScopeGrantReview;
  /** The Decision Model's `admit` of a selection proposal (#4103), which the server's
   * `issueAdmission` evidence binds: the review occurrence, the grant it read and its reason. */
  selectionReview?: CampaignSelectionReview;
  /** Present when a Full Control Orchestrator proposed additions that no lineage or selection grant
   * admits, so the proposal is the owner's one typed approval rather than a refusal (#4267).
   * Server-derived; it changes who decides, never what is granted. */
  ownerReview?: CampaignScopeOwnerReview;
  /** The Orchestrator's proposal under the propose-then-check flow (#4282), as the server recorded
   * it after the floors. Server-derived; it changes who decides, never what is granted. */
  scopeProposal?: import("./scope-proposal.js").CampaignScopeProposal;
}

/** Why an Orchestrator's scope proposal waits for the owner (#4267), and the Maximum Issues increase
 * its additions need. Approving applies the change and raises Maximum Issues by exactly `increase`;
 * denying applies neither. */
export interface CampaignScopeOwnerReview {
  /** Server-derived reason lineage requires the campaign owner. Older readers reject unknown causes. */
  cause: "lineage_missing" | "epic_not_authorized" | "follow_ups_not_authorized" | "publication_unapproved"
    | "publication_authority_changed" | "publication_approved_under_earlier_boundary" | "publication_approver_not_owner" | "selection_not_granted";
  /** Present when the scope plus publication reservations would exceed the campaign's issue limit:
   * the Maximum Issues the boundary held when it was requested, and how many more the additions need. */
  maxIssuesIncrease?: { from: number; increase: number };
}

/** Plain words for server-derived scope review causes, shared by request and status surfaces. */
export const CAMPAIGN_SCOPE_OWNER_REVIEW_REASONS: Record<CampaignScopeOwnerReview["cause"], string> = {
  lineage_missing: "No authorized epic, published follow-up or issue selection admits it, so it needs your approval.",
  epic_not_authorized: "The named epic is outside the authorized epics, so it needs your approval.",
  follow_ups_not_authorized: "Related follow-ups are not authorized, so it needs your approval.",
  publication_unapproved: "The publication has no recorded person approval, so it needs your approval.",
  publication_authority_changed: "The publication's authority differs from the current boundary, so it needs your approval.",
  publication_approved_under_earlier_boundary: "The publication was approved under an earlier objective, so it needs your approval.",
  publication_approver_not_owner: "The publication's approver is not a campaign owner, so it needs your approval.",
  selection_not_granted: "No issue selection is authorized, so it needs your approval.",
};

export interface CampaignSelectionReview {
  /** The `scope_review` Decision occurrence. One occurrence admits at most one scope change. */
  occurrenceId: string;
  /** SHA-256 of the stored scope grant the review read. */
  grantDigest: string;
  verdict: "admit";
  reason: string;
}

/** Why an Orchestrator's scope proposal is the owner's one typed approval (#4102), with what the
 * owner needs to decide it beside the proposed issues and the Orchestrator's rationale
 * (`explanation`): the owner's own message and why no grant admits the proposal.
 *
 * - `grant_failed` / `grant_uncertain`: the Decision Model failed or was uncertain on the first
 *   message, so there is no grant to review the proposal against.
 * - `selection_uncertain` / `selection_failed` (#4103): the proposal passed every deterministic
 *   floor of the grant's selection, but the Decision Model's review of it was uncertain or failed.
 * - `selection_unverified` (#4103): the runner could not report the issues' state and labels, so
 *   the open and Human Required floors are unverified and nothing reviewed it.
 * - `selection`: the interim before #4103, when the owner approved every selection proposal. Kept
 *   so requests created then still read; nothing creates it now. */
export interface CampaignScopeGrantReview {
  cause: "grant_failed" | "grant_uncertain" | "selection" | "selection_uncertain" | "selection_failed" | "selection_unverified";
  /** The owner's first message as the boundary records it: one line, at most 4000 characters. */
  ownerMessage: string;
  messageDigest: string;
  grantOccurrenceId?: string;
  /** The `scope_review` Decision occurrence that was uncertain or failed (#4103). */
  reviewOccurrenceId?: string;
  failureClass?: DecisionErrorClass;
  /** The model's uncertain reason, or for a selection its reason for the grant. */
  reason?: string;
  selection?: Pick<ScopeGrantSelection, "count" | "defaulted" | "criteria" | "constraints">;
}

/** One selection proposal the Decision Model reviewed (#4103), for Campaign Status. */
export interface CampaignSelectionProposal {
  issues: Array<{ repository: string; number: number; title: string }>;
  /** The Orchestrator's rationale, as it proposed it. */
  explanation: string;
  /** `reviewing` until the review settles; `admitted` once an Orchestrator-owned scope change
   * exists, `applied` once it is in scope; `refused` by the review; `waiting_for_owner` while the
   * owner's one request is pending, then `owner_approved` or `owner_declined`; `replaced` when a
   * later proposal superseded its scope change before it was applied. */
  outcome: "reviewing" | "admitted" | "applied" | "refused" | "waiting_for_owner" | "owner_approved" | "owner_declined" | "replaced";
  /** The scope change it led to, when there is one. */
  requestOccurrenceId?: string;
}

/** The follow-up a `campaign_follow_up_admission` decision admits (#2940): a recommendation the
 * Orchestrator accepts, or a follow-up work item it plans by key. */
export type CampaignFollowUpSubject =
  | { kind: "recommendation"; recommendationId: string }
  | { kind: "work_item"; key: string };

/** A follow-up past the campaign's approval limit (#2940). Server-created from the campaign's own
 * records; approving it admits exactly this follow-up, with this title and issue, once. A follow-up
 * admitted this way keeps that binding: changing its title or issue is a new decision (`revises`). */
export interface CampaignFollowUpAdmissionSnapshot {
  category: "campaign_follow_up_admission";
  subject: CampaignFollowUpSubject;
  /** The follow-up work item's title, bounded for display. */
  title: string;
  /** The issue the follow-up work item tracks, if any. */
  issue: CampaignIssueRef | null;
  /** For a recommendation, its server-recorded title, bounded for display. It can differ from the
   * work item's title, as when a recommendation is accepted into an existing follow-up. */
  recommendationTitle?: string;
  /** SHA-256 of the follow-up's complete identity: its subject, the recommendation's full recorded
   * title, the item's full title and its issue. The approval binds this, not the display titles. */
  identityDigest: string;
  /** Follow-ups the campaign had accepted when this was requested. */
  acceptedFollowUps: number;
  /** How many follow-ups need no approval; `null` when there is no limit, which only a change to an
   * admitted follow-up can meet. */
  limit: number | null;
  /** A change to a follow-up already admitted past the limit: the approval it replaces. */
  revises?: string;
  /** With `revises`: the change accepts this recommendation into the admitted follow-up in place of
   * what it was approved as, rather than changing its title or issue. */
  rebinds?: true;
}

/** A Human change to how many follow-ups a Full Control campaign accepts without approval (#2940).
 * `null` clears the limit. Compare-and-set on the campaign's policy revision. */
export interface SetCampaignFollowUpLimitRequest {
  acceptedFollowUps: number | null;
  expectedRevision: number;
}

/** One boundary repository in a campaign's scope view (#4118). */
export interface CampaignIssueScopeRepositoryView {
  repository: string;
  /** Its authorized issue numbers. */
  issueNumbers: number[];
  /** `verified`: the launch repository was verified through the campaign runner for this view;
   * another repository has a boundary-verified Location online to verify changes through.
   * `no_location_online`: none of its Locations is online, so changes in it are refused. `saved`:
   * the view shows the saved scope without verifying, as when the campaign runner is disconnected. */
  state: "verified" | "no_location_online" | "saved";
}

/** The owner's change to how many issues a Full Control scope grant's selection may admit (#4102).
 * Compare-and-set on the campaign's policy revision. A derived Maximum Issues moves with it; an
 * explicit Maximum Issues never grows, so the count stays within what it leaves after the named issues. */
export interface SetScopeGrantSelectionCountRequest {
  count: number;
  expectedRevision: number;
}

export interface CampaignIssueScopeView {
  campaignSessionId: string;
  /** The launch Location's repository; `issueNumbers` are its numbers. Kept for older clients. */
  repository: string;
  issueNumbers: number[];
  /** Every boundary repository with its scope, the launch repository first (#4118). A repository
   * appears when the boundary holds it, so an empty one can still be added to. */
  repositories?: CampaignIssueScopeRepositoryView[];
  revision: number;
  authorization?: CampaignIssueScope;
  supported: boolean;
  compatibilityMessage?: string;
  /** Present when an outdated runner causes `compatibilityMessage`; the sentence never names them. */
  requiredRunnerProtocolVersion?: number;
  runnerProtocolVersion?: number | null;
  canPropose: boolean;
  candidateMessage?: string;
  /** Issues a Full Control first message referenced only as context (#3920), less the current
   * scope. They carry no authority; adding one goes through scope review. */
  contextIssueNumbers?: number[];
  /** The scope grant the owner's first message established (#4102), for Campaign Status. Its
   * ceilings are the current authorization's: `maxIssuesSource` is `derived` only while that
   * authorization still derives Maximum Issues. */
  scopeGrant?: FullControlScopeGrant;
  /** The Orchestrator's scope proposals under the propose-then-check flow (#4282), newest first. */
  scopeProposals?: import("./scope-proposal.js").CampaignScopeProposalView[];
  /** With `scopeGrant`: the policy revision this view was read at. A selection count change is
   * compare-and-set against it, so a change made from a stale view is refused. */
  policyRevision?: number;
  /** True when the view is the saved scope because the campaign runner is disconnected (#2664).
   * Campaign Status polls while it is set, so a mounted panel recovers after reconnection. */
  runnerDisconnected?: boolean;
  /** Recorded work whose number is in the saved scope while the campaign repository is unknown
   * (`repository` is empty, #2664). It is neither verified in scope nor confirmed outside it. */
  unverifiedWork?: Array<{ workItemId: string; title: string; issue: CampaignIssueRef; sessionId: string | null }>;
  /** Recorded work confirmed outside the scope: another repository than a known `repository`, or a
   * number the saved scope does not hold. An unknown repository alone never places work here. */
  outsideScope: Array<{ workItemId: string; title: string; issue: CampaignIssueRef; sessionId: string | null }>;
  candidates?: Array<{ issue: CampaignIssueRef; title: string; source: "umbrella" | "sub_issue" | "member_checklist" }>;
}

export type CampaignIssueScopeMessage = {
  type: "campaign_issue_scope";
  requestId: string;
  sessionId: string;
} & ({ operation: "inspect"; epic?: number; issues?: number[]; publication?: { sanitizedTitle: string; sanitizedBody: string; labels: string[] };
       /** v291 (#4103): also report `issueFacts` for each of `issues`. */
       facts?: true } |
     { operation: "failed_run_inspect"; evidence: Omit<CampaignFailedRunEvidence, "checkRunId" | "checkName" | "requiredCheck"> } |
     { operation: "publication_inspect"; sanitizedTitle: string; sanitizedBody: string; labels: string[] } |
     { operation: "synchronize"; scope: CampaignIssueScope; control?: CampaignControl;
       /** v310 (#3363): the campaign root's policy revision `control` was read at. A runner never
        * replaces a control it holds at a newer revision. Sent only with `control`. */
       controlRevision?: number } |
     /** v302 (#4269): the issue numbers a Custom campaign's first-message reading granted, for its
      * live root Orchestrator `campaignSessionId` (always the addressed session). It may only set
      * numbers on a session holding none and no issue scope; it never widens, scopes or re-targets. */
     { operation: "grant_issue_numbers"; campaignSessionId: string; issueNumbers: number[] });

/** Bounded host-placement diagnostic; never carries configuration values or runner output. */
export type HostExecutionTargetRefusalReason =
  | "runner_mismatch"
  | "unsupported_adapter"
  | "workspace_mismatch"
  | "filesystem_mismatch"
  | "stale_network_policy"
  | "unsupported_host_boundaries";

/** Why a runner refused a `grant_issue_numbers` delivery (#4269). */
export type CampaignIssueNumberGrantRefusal =
  /** The message's issue numbers or campaign session are malformed. */
  | "invalid"
  /** The addressed session is not a runner-local Orchestrator. */
  | "not_orchestrator"
  /** The grant names another campaign than the addressed session. */
  | "other_campaign"
  /** The session has no live provider (stopped, finished, or not launched). */
  | "not_live"
  /** The session already holds other issue numbers. */
  | "issue_numbers_held"
  /** The session already holds an authorized issue scope, or runs under Full Control, whose issue
   * numbers come only from its scope. */
  | "issue_scope_held";

/** Bounded diagnostics only; never surface raw forge output. */
export type PublishedIssueFailure = "title" | "body" | "labels" | "read_failed";
export function publishedIssueFailure(value: unknown): PublishedIssueFailure {
  return value === "title" || value === "body" || value === "labels" ? value : "read_failed";
}

export interface CampaignIssueScopeResultMessage {
  /** v351: exact forge-verified failure; absent when unproven. */
  failedRun?: CampaignFailedRunEvidence;
  /** v347: absent or unknown failures remain failed reads. */
  publicationFailure?: PublishedIssueFailure;
  type: "campaign_issue_scope_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  /** Fixed refusal classification; older runners omit it. Never surface raw runner error text. */
  failure?: "unsupported_execution_target";
  /** Optional refinement; old peers keep the generic failure classification. */
  targetFailureReason?: HostExecutionTargetRefusalReason;
  repository?: string;
  revision?: number;
  candidates?: CampaignIssueScopeView["candidates"];
  error?: string;
  publicationDigest?: string;
  /** v291 (#4103): the facts of each requested issue, when the inspection asked for them. */
  issueFacts?: CampaignIssueFacts[];
  /** v302 (#4269): a `grant_issue_numbers` answer. `applied` set the numbers on the live session;
   * `unchanged` found exactly these numbers already held (a duplicate delivery). A refusal is
   * `ok: false` with `grantRefusal`. */
  issueNumbersGrant?: "applied" | "unchanged";
  grantRefusal?: CampaignIssueNumberGrantRefusal;
  /** Duplicate inspection searched and compared titles by their subject, without a type tag
   * (#2940). Older runners omit it: their search and comparison keep the tag, so they can miss an
   * existing issue that differs only by it, and no bounded publication is admitted through them. */
  duplicateSearch?: "subject";
}

/** What the forge reports about one requested number (#4103), for the selection floors and the
 * Decision Model's review. Title, labels and body are the forge's untrusted text. */
export interface CampaignIssueFacts {
  number: number;
  kind: "issue" | "pull_request";
  state: "open" | "closed";
  /** Every label, never truncated: the Human Required label floor reads them all. An issue with
   * more than `CAMPAIGN_ISSUE_FACT_LIMITS.labels` labels, or a longer name than `labelChars`, fails
   * the read instead. */
  labels: string[];
  assignees: string[];
  title: string;
  /** The body's first `CAMPAIGN_ISSUE_FACT_LIMITS.bodyExcerptChars` characters. */
  bodyExcerpt: string;
}

export const CAMPAIGN_ISSUE_FACT_LIMITS = { labels: 100, labelChars: 255, assignees: 20, titleChars: 512, bodyExcerptChars: 2000 } as const;

/** Whether one reported fact is within its bounds, with every label complete (#4103). */
export function validCampaignIssueFacts(value: unknown): value is CampaignIssueFacts {
  const limits = CAMPAIGN_ISSUE_FACT_LIMITS;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const strings = (list: unknown, max: number, chars: number) => Array.isArray(list) && list.length <= max &&
    list.every((item) => typeof item === "string" && item.length <= chars);
  return Number.isSafeInteger(v.number) && (v.number as number) > 0 && (v.kind === "issue" || v.kind === "pull_request") &&
    (v.state === "open" || v.state === "closed") && strings(v.labels, limits.labels, limits.labelChars) &&
    strings(v.assignees, limits.assignees, 100) && typeof v.title === "string" && v.title.length <= limits.titleChars &&
    typeof v.bodyExcerpt === "string" && v.bodyExcerpt.length <= limits.bodyExcerptChars;
}

export interface GithubIssueClosureInspection {
  /** v360 (#4403): complete server-derived campaign PR identities in this repository. Missing
   * retains conservative mention matching; null means unreadable and relates every open PR.
   * Execution reuses this exact binding. */
  campaignPullRequests?: number[] | null;
  repository: string;
  issue: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  /** Digest of what a closure depends on: the issue's identity, contents, updatedAt, labels and
   * assignees, and each related open PR's identity and closing reference (#4059). A related PR's
   * title, body, head and updatedAt are left out, so routine activity on it keeps an approval;
   * a body edit that changes whether it is related or closes the issue still changes the digest. */
  forgeDigest: string;
  /** `closesIssue` (#4059): the forge reports the PR closes this issue when merged. Older runners
   * omit it; a refusal of their snapshot cannot then name the PR that changed. */
  openPullRequests: Array<{ number: number; title: string; url: string; headSha: string; closesIssue?: boolean }>;
  delivery?: Array<{ number: number; headSha: string; mergeCommitSha: string }>;
  /** v278 (#4060): present only when the inspection asked for them, and then part of `forgeDigest`:
   * the epic's members from its sub-issues and member checklist, with each member's state. A GitLab
   * runner omits it, so a GitLab epic keeps only the work-item proof. */
  epicMembers?: IssueClosureEpicMembers;
}

export interface GithubIssueClosureRequest {
  requestId: string;
  issue: number;
  /** v323 (#4119): the campaign repository the issue belongs to. Defaults to the launch repository. */
  repository?: string;
  reason: "completed" | "not_planned";
  explanation: string;
  evidence: string[];
  comment?: string;
  dispositionRecommendationId?: string;
}

export interface GithubIssueClosureSnapshot extends Omit<GithubIssueClosureInspection, "state"> {
  /** Server-derived reason delegated delivery could not be proven: the compact line of
   * `deliveryGaps` (#4058), or `outside_boundary` for a request the boundary does not delegate. */
  deliveryFailure?: string;
  deliveryVerificationFailure?: DeliveryVerificationFailure;
  /** Server-derived (#4058): every gap that kept an in-scope closure from delegated proof, each
   * with the action that would let a new request become Orchestrator-owned. */
  deliveryGaps?: IssueClosureDeliveryGap[];
  /** Server-derived (#4120): delivering pull requests in the campaign's other repositories, each read
   * MERGED through a Location of its own repository just before the request, at the head and merge
   * commit stored here, and read again before execution. `delivery` stays the closure repository's,
   * which its runner verifies. Omitted when there are none. */
  crossRepositoryDelivery?: Array<{ repository: string; number: number; headSha: string; mergeCommitSha: string }>;
  scopeRevision?: number;
  category: "issue_closure";
  reason: GithubIssueClosureRequest["reason"];
  explanation: string;
  evidence: string[];
  comment?: string;
  /** v360: server-derived issue attempt identities, including children that ended before execution. */
  issueAttemptDigest?: string;
  activeChildren: Array<{ sessionId: string; title: string; assignmentDigest: string;
    /** v360: server-derived issue work, stable across leaving for proven unrelated work. */
    issueWorkDigest?: string }>;
  /** Server-derived (#3237): the live campaign children the ledger proves unrelated, so left out of
   * `activeChildren`, each with the ledger facts that excluded it. Read-only: it stays outside the
   * resource digest and is not sent to the runner. A snapshot from an earlier release omits it. */
  excludedChildren?: IssueClosureExcludedChild[];
  issueAdmission?: CampaignIssueAdmission;
  dispositionRecommendationId?: string;
  /** Server-derived (#4059): the latest earlier closure of this issue by this Orchestrator that was
   * refused, so whoever reviews the new request can see why the last approval was used up. */
  previousRefusal?: { occurrenceId: string; completedAt: number; refusal: GithubIssueClosureRefusal };
}

export interface GithubIssueClosureResult {
  outcome: "closed" | "already_closed" | "refused" | "uncertain";
  completedAt: number;
  /** Why a `refused` outcome was refused (#4059). The control plane records one for every refusal;
   * a result stored by an older control plane omits it. */
  refusal?: GithubIssueClosureRefusal;
  /** Read-only recovery of an uncertain mutation (#4398), never a new closure grant. */
  reconciliation?: { checkedAt: number; verified?: true; ownerDecisionOccurrenceId?: string; acknowledgedAt?: number };
  /** Start of the bounded reconnect/runner-upgrade grace period, before any read is dispatched. */
  reconciliationWaitingSince?: number;
}

export interface AutomationCreationRequest {
  requestId: string;
  /** Stable identity for revisions of one intended automation. */
  resourceKey: string;
  spec: AutomationSpec;
}

export interface AutomationCreationSnapshot {
  category: "automation_creation";
  spec: AutomationSpec;
  /** Server-calculated preview, including for a paused automation. */
  nextFireAt: number;
  /** Binds target identity, capabilities and ownership without retaining credentials. */
  targetDigest: string;
  requestedSpecDigest: string;
  /** Observed defaults, not persisted overrides. Omitted settings inherit at each normal run. */
  effectiveTargets: Array<{ runnerId: string; workspaceId: string; agentId: string; role: string; config: SessionConfig }>;
  expiresAt: number;
}

export interface AutomationCreationResult {
  automationId: string;
  navigationPath: string;
  spec: AutomationSpec;
  createdAt: number;
}

/** A decision the campaign's owner kept for themselves (#4064), as a Full Control root asks it. */
export interface CampaignRuleDelegation {
  rule: import("./workflow-decision-owner-rule.js").WorkflowDecisionOwnerRule;
  categories: ("pr_merge" | "merged_branch_deletion" | "follow_up_issue_publication" | "ui_evidence_approval")[];
}

/** Only the control plane resolves a catalog entry. No caller-supplied SSH arguments. */
export interface OwnerOperation {
  slot: number;
  kind: "ssh_preflight" | "install_service" | "apply_policy" | "runner_ssh";
  administration?: {
    delegate?: string;
    target: import("./remote-administration.js").SshTarget;
    plan: import("./remote-administration.js").AdministrationPlan;
    sessionId: string;
    repository: string;
  };
  host: string;
  account: string;
  hostPin: string;
  identity: string;
  command: string;
  output: "exit_status_only" | "diagnostics";
  ownerId: string;
  boundaryRevision: number;
  expiresAt: number;
  reconcile?: string;
}

export interface OwnerOperationResult {
  outcome: "succeeded" | "uncertain" | "reconciled" | "failed" | "not_started";
  report?: import("./remote-administration.js").AdministrationReport;
  inspections?: { at: number; report: import("./remote-administration.js").AdministrationReport }[];
  at: number;
  reconciledBy?: string;
}

export interface OwnerDecisionSnapshot {
  operation?: OwnerOperation;
  /** Campaign-scoped, authenticated approval of an exact personal instruction exception. */
  ruleDelegation?: CampaignRuleDelegation & { boundaryRevision: number };
  category: "owner_decision";
  question: string;
  options: WorkflowDecisionOption[];
  recommendedOptionId?: string;
  /** What the owner needs to decide: links, head SHAs, check state, what each option does. Shown
   * as Markdown. */
  material?: string;
  /** v303 (#4270): an Owner Question, a design choice, clarification or preference the owner
   * answers in their own words. It grants nothing, takes 0 to 12 suggested options and is never
   * revoked by a scope, boundary or policy change. Absent: an Owner Approval of one exact action
   * (v439; an approval stored earlier may offer up to 12 options). */
  kind?: "question";
}

/** Bounds of an owner decision, shared by the runner tool and the control plane. An Owner Question
 * (#4270) takes as few as `minQuestionOptions` suggested options. A new approval (v439) names exactly
 * `approvalOptions` action; an approval stored before v439 keeps up to `maxOptions`. */
export const OWNER_DECISION_LIMITS = { question: 4000, material: 8000, approvalOptions: 1, minQuestionOptions: 0, maxOptions: 12 } as const;

/**
 * v439: why a new approval was refused for offering a choice, or null. An approval (an Owner
 * Approval, or a child's implementation_question without `kind`) names exactly one action, which the
 * owner approves or declines with Do Not Proceed. Several options make it a choice, and a choice is a
 * question (`kind: "question"`), never a Workflow Decision card.
 */
export function approvalChoiceRefusal(options: unknown): string | null {
  if (Array.isArray(options) && options.length === OWNER_DECISION_LIMITS.approvalOptions) return null;
  return "an approval names exactly one action, which the owner approves or declines with Do Not Proceed" +
    (Array.isArray(options) ? `; ${options.length} options given` : "") +
    ". To offer a choice between options, or to ask a design or clarification question, use kind \"question\" instead. Nothing was requested.";
}

export type WorkflowDecisionResourceSnapshot =
  | AutomationCreationSnapshot
  | import("./location-switch.js").LocationSwitchSnapshot
  | import("./campaign-repository-addition.js").CampaignRepositoryAdditionSnapshot
  | import("./campaign-recovery.js").CampaignRecoveryDecisionSnapshot
  | GithubIssueClosureSnapshot
  | CampaignIssueScopeSnapshot
  | CampaignFollowUpAdmissionSnapshot
  | {
      category: "implementation_question";
      /** v332: a clarification, never an action approval. Absent preserves legacy approvals. */
      kind?: "question";
      question: string;
      options: WorkflowDecisionOption[];
      recommendedOptionId?: string;
    }
  | {
      category: "review_attempt_recovery";
      repository: string;
      pullRequest: number;
      headSha: string;
      epoch: number;
      round: number;
      lastReviewSessionId: string;
      reason: string;
      /** Bound by the server before hashing, never supplied by the requester. */
      failures?: Array<{ reviewSessionId: string; attempt: number; headSha: string; failureClass: string }>;
    }
  | OwnerDecisionSnapshot
  | import("./forge-decision-action.js").CiRerunDecisionSnapshot
  | import("./release-decision.js").ReleaseDecisionSnapshot
  | {
      category: "pr_merge";
      /** A GitHub `owner/repo`, or (v239, #3602) a GitLab project with its host and full namespace. */
      repository: string;
      /** The pull request number, or a GitLab merge request's IID. */
      pullRequest: number;
      headSha: string;
      reviewResult: "merge" | "merge_with_acknowledged_risk";
      /** Optional immutable upvoting attempt in this requester's review run (#3371).
       * Evidence is verified by the server; it grants no merge or human approval. */
      reviewSessionId?: string;
      requiredChecks: {
        headSha: string;
        status: "passed";
        checkedAt: number;
        checks: Array<{ name: string; state: "passed"; url?: string }>;
      };
      /** GitLab only, and then required (#3602): through the project's merge train, or a direct
       * merge where the project has no train. Absent on GitHub, so GitHub digests are unchanged. */
      mergeMethod?: "merge_train" | "merge";
      /** GitLab only: squash on merge, within the project's squash option. */
      squash?: boolean;
      /** GitLab only: delete the source branch on merge; for a train, the merge request's own setting. */
      removeSourceBranch?: boolean;
      /** Every issue this merge is meant to close (GitHub v242, #3713; GitLab v295, #3762), as sorted
       * unique `owner/repo#N`, or `host/group/project#N` for GitLab. The control plane admits the
       * merge only when these are exactly the issues the forge would close. Absent when it closes
       * none, so earlier digests are unchanged. */
      intendedClosures?: string[];
      /** GitHub only (v315, #4119): the pull request's repository requires no checks, so
       * `requiredChecks.checks` lists every check reported for the head instead, each passing,
       * with GitHub's merge state clean. With no checks at all the merge stays a person's
       * (`no_checks`). Absent for the required-checks basis, so earlier digests are unchanged. */
      checksBasis?: "all_reported";
    }
  | {
      /** #3369: more review rounds for one epoch of the requester's review run on this pull
       * request. Bound to the run's exact state when requested; the control plane checks it. */
      category: "review_round_extension";
      repository: string;
      pullRequest: number;
      epoch: number;
      /** The pull request head the next round would review. */
      headSha: string;
      /** v237: required after an upvote; the exact last valid upvoted head. */
      upvotedHeadSha?: string;
      /** Valid rounds the epoch has used, which is its current budget. */
      roundsUsed: number;
      /** Blocking findings of the epoch's last valid round, still open. */
      blockingFindings: number;
      /** Rounds asked for, 1 to 4. */
      extraRounds: number;
      /** Why more rounds are worth it (at most 1000 characters). */
      reason: string;
    }
  | {
      category: "merged_branch_deletion";
      repository: string;
      branch: string;
      merged: true;
      temporaryReceiptId?: never;
      mergeCommitSha: string;
      /** v284 (#4067): the merged pull request and its merged head. Wollipog performs the deletion
       * itself only when both are present; omitted, the snapshot and its digest are unchanged. */
      pullRequest?: number;
      headSha?: string;
      dependentPullRequests: {
        checkedAt: number;
        open: number[];
      };
    }
  | {
      /** A temporary ref has no merged pull request. Only a server-recorded creation receipt
       * can delegate this variant; historical and shell-created refs stay person-owned. */
      category: "merged_branch_deletion";
      repository: string;
      branch: string;
      merged: false;
      temporaryReceiptId?: string;
      headSha: string;
      /** Server-recorded creation facts, overwritten from the receipt at request admission. */
      creation?: { sessionId: string; sessionTitle: string; defaultBranch: string; defaultHeadSha: string; checkedAt: number };
      mergeCommitSha?: never;
      pullRequest?: never;
      dependentPullRequests: { checkedAt: number; open: number[] };
    }
  | {
      category: "follow_up_issue_publication";
      repository: string;
      sanitizedTitle: string;
      sanitizedBody: string;
      labels: string[];
      recommendationId?: string;
      issueAdmission?: CampaignIssueAdmission;
    }
  | {
      category: "ui_evidence_approval";
      evidence: Array<{
        evidenceId: string;
        /** HTTPS link for external evidence. An artifact-backed image or video may omit it. */
        uri?: string;
        /** (#1329) Response-only: this copy of `uri` was read by an agent that did not request the
         * decision, so its signed query was replaced. `resourceDigest` still names the stored snapshot. */
        uriRedacted?: true;
        sha256: string;
        /** First-class Session artifact holding the exact bytes. Only artifact-backed evidence can
         * be delivered to an Orchestrator; a bare URI is never fetched by the control plane. */
        artifactId?: string;
        /** Declared media type. Absent means unknown, which is never Orchestrator-reviewable. */
        mediaType?: string;
      }>;
      /** Server-derived visual sequence of every presentation frame of one bounded source video.
       * Child requests cannot supply this: the server computes it from the stored Session bytes. */
      videoReview?: {
        sourceEvidenceId: string;
        sourceArtifactId: string;
        sourceSha256: string;
        /** Digest of the child's exact original request, before trusted frame derivation. */
        originalRequestSha256: string;
        profile: "short-silent-webm-vp9-v1";
        manifestSha256: string;
        frames: Array<{
          evidenceId: string;
          artifactId: string;
          sha256: string;
          index: number;
          ptsMs: number;
        }>;
      };
    };

export type WorkflowDecisionStatus =
  | "pending"
  | "approved"
  | "denied"
  | "consumed"
  | "revoked"
  | "superseded"
  | "retired";

export interface WorkflowDecisionAction {
  kind: "pr_merge_enqueue";
  /** Must equal the canonical command derived from the approved repository, PR, and head SHA. */
  command: string;
}

/** Durable, content-safe record that one exact action awaits correlated provider decision evidence. */
export interface WorkflowDecisionActionAdmission extends WorkflowDecisionAction {
  commandDigest: string;
  armedAt: number;
  /** Runner-owned event sequence of the causal arm marker. */
  armedAfterEventSeq?: number;
  /** Control-plane/runner turn captured at arm time. Never substituted for a provider turn ID. */
  sessionTurnId?: string;
  /** Active provider turn captured at arm time. Required for App Server action admission. */
  providerTurnId?: string;
  /** Active provider thread captured by the runner at arm time. */
  providerThreadId?: string;
  /** Runner history generation containing `armedAfterEventSeq`. */
  runnerHistoryEpoch?: number;
}

/** Longest child-facing message a resolver may attach to a typed workflow decision. */
export const WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS = 2000;

/** Current server-verified review citation. Review approval grants no merge authority or CI result. */
export type MergeReviewEvidence =
  | { status: "refused"; reviewSessionId: string; reason: string }
  | { status: "verified"; reviewSessionId: string; requesterSessionId: string;
      repository: string; pullRequest: number; headSha: string; vote: "UPVOTE";
      reviewer: import("./session-review-job.js").SessionReviewHarness;
      epoch: number; round: number; attempt: number; completedAt: number };

/** Resolution and wake-up are independent. Only a runner start receipt confirms delivery.
 * A queued resume is already owed. Never replay a queued or uncertain wake-up. */
export interface WorkflowDecisionResumeDelivery {
  status: "queued" | "delivered" | "refused" | "uncertain" | "abandoned";
  reason: string;
}

/** Response-only metadata, absent on older control planes and when no resume is due. */
export type ApprovalResponse = SessionView & Pick<WorkflowDecisionView, "resumeDelivery">;

/** One exact workflow gate. Raw rationale is never retained; only its digest reaches audit. The
 * child-facing message is the exception by design: its audience is the child, so it is retained
 * on the decision and delivered, while audit still records only its digest. */
export interface WorkflowDecisionView {
  ownerOperationResult?: OwnerOperationResult;
  resumeDelivery?: WorkflowDecisionResumeDelivery;
  /** v344 (#4242): server-derived canonical action for an approved PR merge, available before
   * consumption. Informational only: consume the unchanged snapshot with this exact action to
   * arm it. Absent on older servers and on decisions that are not currently approved merges. */
  approvedAction?: WorkflowDecisionAction;
  /** Server-derived current verification of the optional merge citation. Never caller supplied. */
  reviewEvidence?: MergeReviewEvidence;
  requestId: string;
  occurrenceId: string;
  sessionId: string;
  controllingSessionId: string;
  category: WorkflowDecisionCategory;
  resourceKey: string;
  resourceSnapshot: WorkflowDecisionResourceSnapshot;
  resourceDigest: string;
  policyRevision: number;
  authority: WorkflowDecisionAuthority;
  /** Live server evaluation; never used as a grant supplied by a caller. */
  authorityEvaluation?: CampaignAuthorityEvaluation;
  /** Why a decision whose saved owner is the Orchestrator was routed to the human instead. */
  humanFallback?: { code: UiEvidenceReviewUnavailableCode; reason: string };
  status: WorkflowDecisionStatus;
  selectedOptionId?: string;
  evidenceReviewed?: string[];
  /** Exact non-self media proof; never an assertion that the owner inspected video frames. */
  delegatedVideoEvidence?: DelegatedVideoEvidenceReference[];
  /** v276 (#4074): the managed reviewer whose server-recorded receipts and verdict backed this
   * approval. Never an assertion that the Orchestrator looked at the images itself. */
  delegatedImageReview?: import("./delegated-image-review.js").DelegatedImageReviewReference;
  createdAt: number;
  resolvedAt?: number;
  /** Present when an Assistant thread resolved the occurrence under an explicit owner grant. */
  assistantDelegation?: import("./assistant-threads.js").RecordedAssistantDecisionResolution;
  /** v329 (#4301): durable issue-closure approval provenance; informational, never a grant. */
  approval?: { actor: GovernanceActor; at: number };
  /** (#4332) An applied scope change: exactly the decisions it revoked, which a person's Full Control
   * approval decides when it happens, so its request's `affectedDecisions` can differ. Sorted. */
  scopeRevokedDecisions?: string[];
  consumedAt?: number;
  actionAdmission?: WorkflowDecisionActionAdmission;
  /** Authority removed after a fresh, read-only forge observation; admission retained for settlement. */
  retirement?: { bySessionId: string; reason: string; observedAt: number;
    repository: string; pullRequest: number; headSha: string; state: "OPEN"; queued: false };
  /** v284 (#4067): what Wollipog did when it performed this approved forge action itself. */
  forgeAction?: import("./forge-decision-action.js").WorkflowDecisionForgeAction;
  /** v330 (#4323): a consumed merge's watch, from approval until it lands. */
  closureWatch?: import("./merge-closure-watch.js").MergeClosureWatch;
  issueClosureResult?: GithubIssueClosureResult;
  automationCreationResult?: AutomationCreationResult;
  /** (#4138) Where an approved Location switch continued the task. */
  locationSwitchResult?: import("./location-switch.js").LocationSwitchResult;
  /** (#4117) What an approved repository addition did once its Orchestrator carried it out. */
  campaignRepositoryAdditionResult?: import("./campaign-repository-addition.js").CampaignRepositoryAdditionResult;
  /** v242 (#3713): what the child's runner read from GitHub when a GitHub merge was requested.
   * Absent when the runner predates the check, so the closures it would make are unknown. */
  closingReferenceCheck?: PullRequestClosingReferenceCheck;
  /** v166: the resolver's message to the child, present only when one was attached. */
  childMessage?: string;
  /** (#1329) The evidence whose link could not be opened when this was denied: a server-derived fact,
   * never the reason for the denial. Empty when every item could be; absent when never judged. */
  evidenceUnavailable?: import("./signed-url.js").UnavailableEvidence[];
  /** Explicit withdrawal by the controlling Orchestrator (#3941) or, from v269, by the requester
   * itself (#3917). The status reads `revoked`, which is terminal and never grants authority. */
  withdrawal?: { bySessionId: string; reason: string };
  /** The occurrence that replaced this one, when the status reads `superseded` (#4066). Absent for
   * an occurrence superseded before this was recorded. */
  supersededBy?: string;
  /** v281 (#4064): the Full Control root handed this Orchestrator-owned occurrence to the campaign's
   * owner. One way: it stays the person's, and so does every later request for the same resource
   * in the campaign. Only a person resolves it. */
  ownerHandoff?: { bySessionId: string; at: number; reason: string };
  /** Presentation only; the return route independently verifies the human campaign owner. */
  returnableOwnerResource?: true;
  /** v296 (#4137): the installed or user-authored rule that keeps this occurrence for a person,
   * named by its requester or carried over from an earlier occurrence for the same resource. The
   * occurrence was created human-owned (`owner_kept`); only a person resolves it. */
  ownerRule?: import("./workflow-decision-owner-rule.js").WorkflowDecisionOwnerRule;
}

/** v281 (#4064): a Full Control root's question for its campaign's owner. */
export interface CreateOwnerDecisionRequest {
  /** Server supplies the approval wording and options; questions cannot delegate rules. */
  ruleDelegation?: CampaignRuleDelegation;
  /** Caller-owned idempotency key. Reuse with different content fails. */
  requestId: string;
  /** Stable identity; a newer owner decision under the same key replaces an unanswered older one. */
  resourceKey: string;
  question: string;
  options: WorkflowDecisionOption[];
  recommendedOptionId?: string;
  material?: string;
  /** v303 (#4270): `question` asks an Owner Question, answered in the owner's own words; `approval`
   * (the default) asks the owner to approve one exact action, its single option (v439). */
  kind?: "question" | "approval";
}

/** v281 (#4064): hand one pending Orchestrator-owned occurrence to the campaign's owner. */
export interface HandWorkflowDecisionToOwnerRequest {
  /** Why the owner decides it. Stored on the decision; audit records only its digest. */
  reason: string;
  /** The requesting session, when it is not the root itself. */
  sessionId?: string;
}

export interface CreateWorkflowDecisionRequest {
  /** Caller-owned idempotency key. Reuse with different content fails. */
  requestId: string;
  /** Stable target identity; a newer occurrence supersedes older unconsumed occurrences. A request
   * that would supersede a person-owned follow-up publication is refused instead (#4066). */
  resourceKey: string;
  resourceSnapshot: WorkflowDecisionResourceSnapshot;
  /** v296 (#4137): an installed or user-authored rule keeps this gate for a person. The occurrence
   * is created human-owned under any mode or grant; it can only narrow authority. Bounded and
   * refused, never truncated, when oversize. Reusing a requestId with a different rule fails. */
  ownerRule?: import("./workflow-decision-owner-rule.js").WorkflowDecisionOwnerRule;
}

export interface ResolveWorkflowDecisionRequest {
  outcome: "approve" | "deny";
  selectedOptionId?: string;
  /** Directly inspected evidence IDs. With admitted delegated video proof, includes only images;
   * otherwise exactly covers all requested evidence. Omit when denying or for other categories. */
  evidenceReviewed?: string[];
  /** Production managed-media provenance for original video IDs. Server verifies every reference.
   * Only an admitted Orchestrator UI approval may supply it; human and legacy paths omit it. */
  delegatedVideoEvidence?: DelegatedVideoEvidenceReference[];
  /** v276 (#4074): approve on a delegated image reviewer's verdict instead of the Orchestrator's
   * own receipts. The server requires that reviewer's current receipt for every evidence item. */
  delegatedImageReview?: import("./delegated-image-review.js").DelegatedImageReviewReference;
  /** Audit-only: never retained, never shown to the child; only its digest reaches audit. */
  rationale?: string;
  /** v166: retained on the decision for the child to read and delivered as the prompt that resumes
   * it. At most WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS, or WORKFLOW_QUESTION_ANSWER_MAX_CHARS
   * for an explicit child question's answer and note; audit records only its digest. */
  childMessage?: string;
}

export interface ConsumeWorkflowDecisionRequest {
  /** The action supplies the exact snapshot it is about to use, not only a remembered digest. */
  resourceSnapshot: WorkflowDecisionResourceSnapshot;
  /** Required for PR merge. The approved grant remains unconsumed until this exact command's
   * correlated provider decision evidence arrives; other decision categories consume directly. */
  action?: WorkflowDecisionAction;
}

export interface ReconcileWorkflowDecisionRequest {
  resourceSnapshot: WorkflowDecisionResourceSnapshot;
  /** Observe a merge completed outside the session without arming or running an enqueue. */
  externalMerge?: true;
}

/** v269 (#3917): retire one pending or approved, unconsumed and unarmed occurrence. It never
 * approves or consumes anything. */
export interface WithdrawWorkflowDecisionRequest {
  /** Why it is withdrawn. Stored on the decision; audit records only its digest. */
  reason: string;
  /** The requesting session, when the caller is its controlling Orchestrator. Omit for self. */
  sessionId?: string;
}

export interface PendingApproval {
  /** Server-derived exact recovery exception. Informational; never an approval or retry grant. */
  campaignRecovery?: import("./campaign-recovery.js").CampaignRecoveryRecord;
  /** Server-derived exception when a parked root callback could not be delivered. */
  standingAdmissionFailure?: "provider_delivery_unavailable";
  /** Server-derived, never stored (#4334): the Maximum Issues increase approving this scope request
   * applies, read when the session is read under the rule the approval applies. Informational. */
  scopeMaxIssuesIncrease?: { from: number; increase: number };
  /** Live server-derived presentation only; never authority supplied by a caller. */
  scopeDecisionDetails?: Array<{ occurrenceId: string; category: string; resource: string;
    approval: "human" | "orchestrator" | "pending"; armed: boolean;
    /** Terminal presentation outcome; withdrawals are stored as revoked decisions. */
    settledOutcome?: Exclude<WorkflowDecisionStatus, "pending" | "approved"> | "withdrawn" }>;
  /** CP-derived mandatory human rule on this occurrence. Provider input cannot set it. */
  humanRequired?: boolean;
  /** CP-derived Decision Model screen of this request's text (#4104). The control plane overwrites
   * it on every Full Control evaluation, so a runner or provider value is never read. */
  credentialScreen?: import("./campaign-authority.js").CredentialScreenFact;
  /** Runner bridge envelope, not question/tool input. Missing provenance fails closed in Full
   * Control when sensitivity cannot otherwise be verified. */
  requestSource?: CampaignRequestSource;
  /** Control-plane occurrence time. Reconnects preserve it; provider timestamps do not own it. */
  requestedAt?: number;
  /** v108: runner-verified spawning tool identity; never a raw provider thread id. */
  ownerToolUseId?: string;
  /** v108: other concurrent provider requests in this SAME approval store. The first request
   * remains the legacy presentation. Entries never contain another additionalRequests array. */
  additionalRequests?: PendingApproval[];
  requestId: string;
  /** Wollipog-owned identity for this exact pending occurrence. Unlike provider requestId it is
   * never reused when a later request happens to carry the same provider id. */
  occurrenceId?: string;
  title: string;
  options: PermissionOption[];
  /** What raised this approval. "permission" = a runner-side tool/permission request (default);
   * "authentication" = a runner-side agent sign-in method choice;
   * "cost_budget" / "max_tool_calls" = control-plane guardrail pauses (resolved CP-side, no
   * runner round-trip); "question" = a structured agent question (answered via answer_question;
   * options[] unused — see questions). */
  kind?: ApprovalKind;
  /** The structured questions when kind === "question". */
  questions?: AgentQuestion[];
  /** Codex agent-message question: the provider continues and accepts the answer as user input. */
  async?: boolean;
  /** The provider-owned response callback ended with its process. The question remains visible and
   * dismissible, but must not accept an answer that can no longer reach the exact request. */
  recoveryReason?: "provider_restart";
  /** The runner proved that this recovered, non-secret question can continue the same provider
   * conversation through the durable answer command lane. Absence retains dismiss-only recovery. */
  recoveryAction?: "resume_answer";
  /** Stable identity of this exact recovered question occurrence. Provider request ids can repeat
   * after process restart, so durable delivery must bind to this runner-owned discriminator too. */
  recoveryId?: string;
  /** What is being approved, when the driver can say (kind "permission"). */
  context?: ApprovalContext;
  /** Content-safe provenance for a CP-owned Claude hook ask. */
  governancePolicyId?: string;
  /** Absolute deadline for a policy hook ask. Absence means wait indefinitely. */
  expiresAt?: number;
  /** v129: content-free runner evidence for a runner-owned threshold cancellation. It lets
   * Continue synchronize a cleared or changed control-plane rule instead of assuming the stale
   * runner threshold is still authoritative. */
  runnerGuardrail?: {
    tripId: string;
    kind: RunnerGuardrailKind;
    threshold: number;
    observed: number;
    /** Optional owning durable command, pinned at the runner crossing. */
    commandId?: string;
  };
  /** Present only for a control-plane-owned typed workflow gate. */
  workflowDecision?: WorkflowDecisionView;
}

const HUMAN_ONLY_PARENT_CONTROL_REQUEST =
  /(?:^|[^a-z0-9])(?:account|api[\s_-]*keys?|auth(?:enticate|entication)?|authorization(?:[\s_-]*headers?)?|bearer|cookies?|credentials?|device|identity|login|logout|mfa|oauth2?|passphrases?|password|secrets?|ssh[\s_-]*keys?|tokens?|2[\s_-]*fa)(?:[^a-z0-9]|$)/iu;
const EMAIL_IDENTITY_PARENT_CONTROL_REQUEST =
  /(?:^|[^a-z0-9.!#$%&'*+/=?^_`{|}~-])[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?:[^a-z0-9.-]|$)/iu;

function containsHumanOnlyParentControlText(values: Array<string | undefined>): boolean {
  return values.some((value) => {
    const text = value ?? "";
    const camelSeparated = text
      .replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2")
      .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
      .replace(/([a-z])([0-9])/giu, "$1 $2")
      .replace(/([0-9])([a-z])/giu, "$1 $2");
    return HUMAN_ONLY_PARENT_CONTROL_REQUEST.test(text) ||
      HUMAN_ONLY_PARENT_CONTROL_REQUEST.test(camelSeparated) ||
      EMAIL_IDENTITY_PARENT_CONTROL_REQUEST.test(text);
  });
}

/** Classify a generic provider request against the campaign's durable Parent Control mode. */
export function parentControlRequestEligible(mode: ParentControlMode, request: PendingApproval): boolean {
  if (mode === "off" || request.kind === "authentication" || request.kind === "policy_hook") return false;
  if (request.kind === "question") {
    return !(request.questions ?? []).some((question) =>
      question.secret === true || question.inputFormat === "email" ||
      containsHumanOnlyParentControlText([
        question.id,
        question.header,
        question.question,
        question.context,
        ...question.options.flatMap((option) => [option.label, option.description]),
      ]));
  }
  if (mode !== "questions_and_approvals" || (request.kind && request.kind !== "permission")) return false;
  if (request.governancePolicyId || request.context?.escalatedBy ||
      containsHumanOnlyParentControlText([
        request.title,
        request.context?.toolName,
        request.context?.input,
        request.context?.path,
        request.context?.network,
        request.context?.branch,
        ...request.options.flatMap((option) => [option.optionId, option.name, option.description]),
      ])) return false;
  return request.options.some((option) =>
    option.kind === "allow_once" || option.kind === "reject_once" ||
    (option.kind == null && (option.optionId === "allow" || option.optionId === "deny")));
}

export type GovernanceActorKind = "human" | "agent" | "policy" | "system";
export interface GovernanceActor {
  kind: GovernanceActorKind;
  /** Opaque paired-device, agent, rule, or system identifier. Never a bearer token or user secret. */
  id?: string;
}

/** Automated reviewer identity. Human decisions are recorded separately as approval resolutions. */
export interface GovernanceReviewer extends GovernanceActor {
  kind: "agent" | "policy";
}

export interface GovernanceScope {
  sessionId: string;
  runnerId: string;
  organizationId?: string;
  workspaceId?: string;
  agentId?: string;
  toolName?: string;
  path?: string;
  network?: string;
  branch?: string;
}

/** Optional selectors on a stored approval policy. Every populated selector must match. `*` is
 * the only wildcard and matches within the bounded field; otherwise matching is exact. */
export interface GovernancePolicyScope {
  organizationId?: string;
  runnerId?: string;
  workspaceId?: string;
  agentId?: string;
  toolName?: string;
  path?: string;
  network?: string;
  branch?: string;
}

/** Stateful predicates evaluated from the authoritative session view at request time. */
export interface GovernancePolicyConditions {
  /** A matching ask is never delegatable, even under Full Control or an exact workflow grant. */
  humanRequired?: boolean;
  statuses?: SessionStatus[];
  minCostUsd?: number;
  maxCostUsd?: number;
  minToolCalls?: number;
  maxToolCalls?: number;
  escalated?: boolean;
  /** Issue labels, matched case-insensitively (#4103). Only a Human Required ask rule may set them,
   * and such a rule never matches a tool request: it keeps an Orchestrator from admitting an issue
   * with one of these labels into its own scope, which stays the owner's to add. */
  issueLabels?: string[];
}

export type GovernancePolicyEffect = "allow" | "deny" | "ask";
/** Case-insensitive whole-field patterns; '*' is the only wildcard. Every populated field
 * must match. Replies are validated against the provider's offered form before delivery. */
export interface GovernanceQuestionRule {
  /** Starter rules additionally exclude protected-action language across the complete form. */
  starterCategory?: "review" | "push" | "evidence";
  headerPattern?: string;
  questionPattern?: string;
  answer: { option: string } | { text: string };
}
export interface GovernancePolicy {
  policyId: string;
  name: string;
  effect: GovernancePolicyEffect;
  priority: number;
  enabled: boolean;
  scope: GovernancePolicyScope;
  /** Question policies never participate in command approvals. */
  ownerUserId?: string;
  questionRule?: GovernanceQuestionRule;
  conditions?: GovernancePolicyConditions;
  /** Seconds a hook-backed `ask` may wait. Absence means wait indefinitely. */
  askTimeout?: number;
  /** Built-ins are code-owned safety invariants and cannot be mutated through the API. */
  builtin?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type GovernanceAuditStage = "request" | "review" | "policy_decision" | "resolution";
export type GovernanceAuditOutcome =
  | "pending"
  | "asked"
  | "allowed"
  | "denied"
  | "dismissed"
  | "answered"
  | "delivery_failed"
  | "escalated"
  | "timed_out"
  | "aborted"
  | "consumed"
  | "revoked"
  | "superseded";

export type ReviewDecisionOutcome = "allowed" | "denied" | "escalated" | "timed_out" | "aborted";
export type ReviewRiskLevel = "low" | "medium" | "high";

/** Provider-structured completion receipt for one Guardian approval review.
 * It correlates the provider-reported thread, turn, target item, and command; it does not assert
 * that command execution started, completed, or inherited any particular provider grant lifetime. */
export interface ReviewDecisionApprovalReviewReceipt {
  transport: "codex-app-server";
  threadId: string;
  turnId: string;
  itemId: string;
  toolName: "commandExecution";
  /** Exact logical tool input recovered from the provider's canonical command wrapper. */
  input: string;
  /** SHA-256 of the exact UTF-8 logical input above, computed at the provider bridge. */
  inputSha256: string;
}

/** Provider-neutral terminal decision from an automated reviewer. Rationale is bounded by the
 * emitter for the visible transcript; the governance audit stores only its SHA-256 digest. */
export interface ReviewDecision {
  reviewId: string;
  reviewer: GovernanceReviewer;
  outcome: ReviewDecisionOutcome;
  riskLevel?: ReviewRiskLevel;
  rationale?: string;
  /** Provider approval/request id when the review can be correlated to one. */
  requestId?: string;
  /** Correlated approval-review completion metadata when the provider exposes a trusted envelope. */
  approvalReviewReceipt?: ReviewDecisionApprovalReviewReceipt;
}

/**
 * Why the server revoked a typed workflow decision (#3916). Every `revoked` workflow-decision
 * audit records one, with a `system` actor; the campaign continuation reports it beside
 * `resolvedBy: "system"`. Values are stable, machine-readable identifiers: add new ones, never
 * rename or reuse one.
 *
 * - `approval_refused_stale`: an attempt to approve found the bound snapshot, digest or campaign
 *   scope changed (for a scope change: its affected child work).
 * - `approval_refused_precondition`: an attempt to approve failed a check the snapshot does not
 *   carry, such as merge review evidence, a runner capability or a review-round limit.
 * - `consume_refused_stale`: the requester's attempt to act on its approval found the approved
 *   payload, its forge state or its bound work changed.
 * - `consume_refused_precondition`: the requester's attempt to act on its approval failed a check
 *   other than staleness, such as review evidence, a runner capability or the provider's evidence.
 * - `authority_superseded`: a check found the authority the decision was bound to gone: its policy
 *   revision, owner, ancestry, or a live requester or controller.
 * - `action_admission_refused`: the runner's admission of the approved command found it unbound.
 * - `superseded_by_scope_change`: an approved campaign issue-scope change revoked it.
 * - `parent_control_policy_changed`, `campaign_control_changed`,
 *   `campaign_follow_up_limit_changed`, `campaign_boundary_restored`: a change to the controlling
 *   campaign's policy or boundary revoked it.
 * - `session_ended`, `session_restarted`: the requesting session ended or restarted.
 * - `automation_approval_expired`: an automation proposal's approval deadline passed.
 * - `owner_operation_expired`: a managed host operation's approval deadline passed.
 */
export const WORKFLOW_DECISION_REVOCATION_REASONS = [
  "approval_refused_stale",
  "approval_refused_precondition",
  "consume_refused_stale",
  "consume_refused_precondition",
  "authority_superseded",
  "action_admission_refused",
  "superseded_by_scope_change",
  "parent_control_policy_changed",
  "campaign_control_changed",
  "campaign_follow_up_limit_changed",
  "follow_up_publication_linked",
  "campaign_boundary_restored",
  "session_ended",
  "session_restarted",
  "automation_approval_expired",
  "owner_operation_expired",
] as const;
export type WorkflowDecisionRevocationReason = typeof WORKFLOW_DECISION_REVOCATION_REASONS[number];

/** A server revocation's reason and, when an actor's request led to it, who that was (#3916). The
 * trigger is never the resolver: a person whose approval was refused as stale is recorded here,
 * not as the actor who revoked the decision. */
export interface WorkflowDecisionRevocation {
  reason: WorkflowDecisionRevocationReason;
  triggeredBy?: GovernanceActor;
}

/** Durable content-safe approval provenance. Raw tool input and question answers are never stored. */
export interface GovernanceAuditEntry {
  auditId: string;
  requestId: string;
  approvalKind: ApprovalKind;
  stage: GovernanceAuditStage;
  outcome: GovernanceAuditOutcome;
  actor: GovernanceActor;
  scope: GovernanceScope;
  /** SHA-256 of bounded request context/answers when present; supports correlation without content. */
  contentDigest?: string;
  /** The triggering CP policy rule, present only for policy_decision records. */
  policyRule?: PolicyRule;
  /** Stored or built-in declarative policy responsible for this decision. */
  governancePolicyId?: string;
  /** Selected opaque option id. Names/descriptions are not duplicated into the audit log. */
  optionId?: string;
  /** Typed workflow provenance. Resource content and rationale are represented only by digests. */
  workflowDecision?: {
    /** An Assistant resolved on the owner's behalf. The raw reason stays on the decision. */
    assistantDelegation?: Pick<import("./assistant-threads.js").AssistantDecisionResolution, "threadId" | "ownerUserId" | "grantRevision">;
    /** Explicit withdrawal, distinct from a server revocation; raw reason stays on the decision. */
    withdrawal?: { reasonDigest: string };
    /** Additive in v142 so a matching action audit identifies the exact authorizing occurrence. */
    occurrenceId?: string;
    parentSessionId: string;
    childSessionId: string;
    category: WorkflowDecisionCategory;
    policyRevision: number;
    resourceDigest: string;
    evidenceReferences?: string[];
    /** Evidence identity + content digest pairs, and the receipts an Orchestrator approval spent. */
    evidenceDigests?: Array<{ evidenceId: string; sha256: string }>;
    /** Source and complete-manifest identities for a server-derived video sequence, never media bytes. */
    videoReview?: {
      sourceEvidenceId: string;
      sourceArtifactId: string;
      sourceSha256: string;
      manifestSha256: string;
      frameCount: number;
    };
    reviewReceiptIds?: string[];
    /** Original acknowledged image deliveries reused without another provider delivery. */
    reusedReviewReceipts?: { receiptId: string; occurrenceId: string; evidenceId: string;
      reviewedAt: number; reviewerSessionId: string }[];
    /** v276 (#4074): the delegated image reviewer and the digest of the verdict an approval rests on. */
    delegatedImageReview?: { reviewId: string; verdictId: string; reviewerSessionId: string;
      recommendation: "approve" | "deny"; verdictSha256: string };
    rationaleDigest?: string;
    /** v166: digest of the child-facing message; its text lives only on the decision. */
    childMessageDigest?: string;
    /** (#1329) On a denial of UI evidence, what could not be opened then: ids and reasons, no links. */
    evidenceUnavailable?: import("./signed-url.js").UnavailableEvidence[];
    /** #2940: the Full Control issue boundary a person's approval of a follow-up publication was
     * made under, written by the server from the controller's boundary, never from a request. */
    publicationAuthority?: { authorizedByUserId: string; objectiveDigest: string };
    /** #3916: on a server revocation, why, and who acted when it happened. */
    revocation?: WorkflowDecisionRevocation;
    /** #4332: on the record consuming a scope change, exactly the decisions it revoked. */
    revokedDecisions?: string[];
  };
  timestamp: number;
}

export interface ApprovalQueueProvenance {
  source: "audit" | "session";
  requestedAt: number;
  actor: GovernanceActor;
  scope: GovernanceScope;
  auditId?: string;
  contentDigest?: string;
  governancePolicyId?: string;
}

/** Cross-session pending-approval inbox. Identity is the stale-safe (sessionId, requestId) pair. */
export interface ApprovalQueueItem {
  sessionId: string;
  requestId: string;
  sessionTitle: string;
  runnerId: string;
  runnerOnline: boolean;
  workspaceId?: string;
  agentId?: string;
  agentName?: string;
  approval: PendingApproval;
  provenance: ApprovalQueueProvenance;
  /** Bulk allow is intentionally absent; rejection/dismissal is the only bulk-safe mutation. */
  bulkActions: ["reject"];
}

export interface ApprovalQueueRejectRequest {
  items: Array<{ sessionId: string; requestId: string }>;
}

export interface ApprovalQueueRejectResult {
  sessionId: string;
  requestId: string;
  ok: boolean;
  status: number;
  error?: string;
}

/** One descendant request projected only through an explicitly enabled Parent Control surface. */
export interface DescendantRequestView {
  authorityEvaluation?: CampaignAuthorityEvaluation;
  sessionId: string;
  sessionTitle: string;
  runnerId: string;
  runnerOnline: boolean;
  /** Stable transcript generation used by the canonical child-session deep link. */
  eventEpoch: number;
  /** Best available time at which this exact request occurrence became pending. */
  createdAt: number;
  /** The actor assigned to answer this request; the dashboard itself is a human surface. */
  responseOwner: WorkflowDecisionAuthority;
  occurrenceId: string;
  request: PendingApproval;
  /** The child's own harness and machine account, so its request card names the child's account
   * rather than the viewing parent's (#2714). Sent to a person's view only, never to an
   * Orchestrator's listing. Omitted by older servers; the card then shows no account facts. */
  driver?: AgentDriverKind;
  providerAccountId?: string;
  providerAccountLabel?: string;
}

/** A descendant that cannot start its next turn until a condition clears (#1650). Listed beside
 * requests because it has nothing to answer: its holds name what is wrong and how to clear it. */
export interface DescendantBlockedChildView {
  sessionId: string;
  sessionTitle: string;
  runnerId: string;
  runnerOnline: boolean;
  eventEpoch: number;
  status: SessionStatus;
  holds: SessionHoldView[];
}

/** `GET /api/sessions/:id/descendant-requests`. `blockedChildren` is omitted by older servers. */
export interface DescendantRequestsView {
  requests: DescendantRequestView[];
  blockedChildren?: DescendantBlockedChildView[];
}

export type DescendantRequestResolution =
  | { action: "withdraw_workflow_decision"; reason: string }
  | { action: "answer"; answers: Record<string, string | string[]> }
  | { action: "dismiss" }
  | { action: "approve" | "deny"; optionId: string }
  | ({ action: "resolve_workflow_decision" } & ResolveWorkflowDecisionRequest);

/* -------------------------- Inline code review -------------------------- */

export type ReviewFindingSeverity = "blocker" | "major" | "minor" | "nit";
export type ReviewFindingStatus = "open" | "sent" | "resolved" | "dismissed";
export type ReviewFindingSide = "left" | "right";
export type ReviewFindingSource = "local" | "github" | "gitlab";

/**
 * The longest anchored line a finding stores verbatim.
 *
 * A diff line has no length ceiling of its own — a minified bundle is one very long line — so the
 * durable copy needs one. Clients omit {@link ReviewFinding.anchorText} past this length rather
 * than failing the create: such a finding simply falls back to hash-equality anchoring, exactly as
 * findings written before the field existed do.
 */
export const REVIEW_ANCHOR_TEXT_MAX_LENGTH = 4_000;

/** Durable line-anchored review feedback. `diffHash` makes a comment's source snapshot explicit;
 * comments whose hash no longer matches the visible diff remain in the findings list as stale
 * instead of being silently attached to a different line. */
export interface ReviewFinding {
  findingId: string;
  sessionId: string;
  scope: GitDiffScope;
  diffHash: string;
  filePath: string;
  side: ReviewFindingSide;
  line: number;
  /**
   * The exact text of the anchored line, as it read when the finding was written.
   *
   * `diffHash` is a whole-change-set identity, so it stops matching the moment anything else in the
   * worktree moves. Carrying the anchored line's own content makes "did this finding's line change?"
   * answerable from the finding alone — across a page reload, a second tab, or another device, none
   * of which hold the client-side anchor history that used to be the only answer (#1286).
   *
   * Optional and empty-string-valid: absent means the finding predates the field or its line
   * exceeded {@link REVIEW_ANCHOR_TEXT_MAX_LENGTH}; `""` is a real, anchorable blank line.
   */
  anchorText?: string;
  body: string;
  severity: ReviewFindingSeverity;
  /** Required unresolved findings block review completion and publish readiness. */
  required: boolean;
  status: ReviewFindingStatus;
  source: ReviewFindingSource;
  author: GovernanceActor;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
  resolvedAt?: number;
  resolvedBy?: GovernanceActor;
  /** Present only for findings reconciled from an external review system. Remote-owned findings
   * are read-only locally; another sync is the authority for status/body changes. */
  remote?: ReviewFindingRemote;
}

export interface ReviewFindingRemote {
  provider: ForgeProvider;
  repository: string;
  pullRequestNumber: number;
  threadId: string;
  commentId: number;
  url: string;
  commitId: string;
  outdated: boolean;
  subjectType: "line" | "file" | "remote";
  synchronizedAt: number;
}

export interface ReviewFindingSummary {
  total: number;
  unresolved: number;
  requiredUnresolved: number;
  sent: number;
  resolved: number;
  dismissed: number;
  completion: "blocked" | "in_review" | "complete";
}

export interface CreateReviewFindingRequest {
  scope: GitDiffScope;
  diffHash: string;
  filePath: string;
  side: ReviewFindingSide;
  line: number;
  /** See {@link ReviewFinding.anchorText}; omitted when the line is longer than the stored ceiling. */
  anchorText?: string;
  body: string;
  severity: ReviewFindingSeverity;
  required: boolean;
}

/** `expectedUpdatedAt` is the finding revision: mutations fail with 409 after another reviewer
 * changes the same finding, preventing a stale tab from overwriting newer triage. */
export interface UpdateReviewFindingRequest {
  status: "open" | "resolved" | "dismissed";
  expectedUpdatedAt: number;
}

export interface BundleReviewFindingsRequest {
  findings: Array<{ findingId: string; expectedUpdatedAt: number }>;
}

export interface ReviewFindingsResponse {
  findings: ReviewFinding[];
  summary: ReviewFindingSummary;
}


/* --- Guardrails (CP policy cards plus protocol-v47 runner-side mid-turn enforcement) --- */

/** A per-session rule evaluated by the control plane for the durable approval card. Protocol-v47
 * runners additionally cancel at the first normalized threshold event, then settle idle so this
 * policy engine can park the session. */
export type PolicyRule =
  | { kind: "cost_budget"; budgetUsd: number }
  | { kind: "max_tool_calls"; maxCalls: number }
  /** A soft checkpoint below the budget: asks once, then is remembered on approval (v105). */
  | { kind: "cost_checkpoint"; checkpointUsd: number }
  /** A budgeted session whose recorded usage has no price fails closed rather than spending
   * unbounded (v105). */
  | { kind: "cost_unpriced" }
  /** The organization's per-user daily allowance, measured across the owner's sessions (v105).
   * `includesEstimate`: `spentUsd` adds their running Claude turns' open live estimates (#3196). */
  | { kind: "daily_budget"; budgetUsd: number; spentUsd: number; includesEstimate?: boolean };

export type PolicyRuleKind = PolicyRule["kind"];
/** The rules a v47 runner enforces mid-turn; every other rule parks only on the control plane. */
export type RunnerGuardrailKind = "cost_budget" | "max_tool_calls";

/** The CP card decision remains "ok" or "ask"; active cancellation is runner-owned. */
export interface PolicyDecision {
  rule: PolicyRule;
  decision: "ok" | "ask";
  /** Approval-card copy when decision === "ask". */
  title?: string;
}

export const GUARDRAIL_APPROVAL_KINDS = ["cost_budget", "max_tool_calls", "cost_checkpoint", "cost_unpriced", "daily_budget"] as const;
export const POLICY_APPROVAL_KINDS = [...GUARDRAIL_APPROVAL_KINDS, "policy_hook", "workflow_decision"] as const;

/** True for approvals the CONTROL PLANE owns. The card survives runner snapshots; v47 Continue
 * sends only the next threshold, never a provider permission response. */
export function isPolicyApproval(a: PendingApproval | null | undefined): boolean {
  return a?.kind != null && (POLICY_APPROVAL_KINDS as readonly string[]).includes(a.kind);
}

export function isGuardrailApproval(a: PendingApproval | null | undefined): boolean {
  return a?.kind != null && (GUARDRAIL_APPROVAL_KINDS as readonly string[]).includes(a.kind);
}

/** An image attached to a prompt (pasted screenshot, etc.). Maps to an ACP
 * `image` ContentBlock. `data` is base64 (no `data:` URL prefix). */
export interface PromptImage {
  mimeType: string;
  data: string;
}

/** Immutable prompt-image location used on durable/network boundaries. The referenced artifact
 * remains authorization-scoped; this metadata is an integrity contract, not a download grant. */
export interface PromptImageReference {
  artifactId: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

/** Metadata-only prompt attachment resolved by the owning runner against the exact session root.
 * It deliberately extends the existing attachment-reference envelope so drafts, durable queues,
 * and mixed control-plane versions preserve it atomically with image attachments. The MIME type
 * distinguishes it before any artifact lookup: workspace contents never cross the control plane. */
export const WORKSPACE_REFERENCE_MIME_TYPE = "application/vnd.wollipog.workspace-reference+json" as const;
export const MAX_WORKSPACE_REFERENCES = 20;
export const MAX_WORKSPACE_REFERENCE_SEARCH_RESULTS = 50;

export interface WorkspaceReference extends PromptImageReference {
  artifactId: `workspace:${string}`;
  mimeType: typeof WORKSPACE_REFERENCE_MIME_TYPE;
  /** Workspace-reference schema, independent of the runner protocol version. */
  referenceVersion: 1;
  kind: "file" | "directory" | "lines" | "diff";
  /** Session-root-relative POSIX path. */
  path: string;
  /** Hash of the canonical session root identity; prevents a queued reference retargeting. */
  rootFingerprint: string;
  /** File/directory identity at mint time. Also mirrored in `sha256` for envelope integrity. */
  targetFingerprint: string;
  startLine?: number;
  endLine?: number;
  /** Diff-only side and immutable change-set identity. */
  side?: "left" | "right";
  diffHash?: string;
  diffScope?: GitDiffScope;
}

export interface WorkspaceReferenceCandidate {
  path: string;
  isDirectory: boolean;
}

export interface CreateWorkspaceReferenceRequest {
  path: string;
  kind: WorkspaceReference["kind"];
  startLine?: number;
  endLine?: number;
  side?: WorkspaceReference["side"];
  diffHash?: string;
  diffScope?: WorkspaceReference["diffScope"];
}

export function isWorkspaceReference(value: unknown): value is WorkspaceReference {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    (value as { mimeType?: unknown }).mimeType === WORKSPACE_REFERENCE_MIME_TYPE);
}

export function validateWorkspaceReference(value: unknown): { ok: true; value: WorkspaceReference } | { ok: false; error: string } {
  if (!isWorkspaceReference(value)) return { ok: false, error: "workspace reference is malformed" };
  const reference = value as unknown as Record<string, unknown>;
  const allowed = new Set([
    "artifactId", "mimeType", "sizeBytes", "sha256", "referenceVersion", "kind", "path",
    "rootFingerprint", "targetFingerprint", "startLine", "endLine", "side", "diffHash", "diffScope",
  ]);
  if (Object.keys(reference).some((key) => !allowed.has(key))) {
    return { ok: false, error: "workspace reference contains unsupported fields" };
  }
  const kind = reference.kind;
  const path = reference.path;
  const lineStart = reference.startLine;
  const lineEnd = reference.endLine;
  const lineKind = kind === "lines" || kind === "diff";
  const diffKind = kind === "diff";
  if (reference.referenceVersion !== 1 || typeof reference.artifactId !== "string" ||
      !reference.artifactId.startsWith("workspace:") || reference.artifactId.length > 128 ||
      reference.sizeBytes !== 0 || typeof path !== "string" || !path || path.length > 4096 ||
      path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..") ||
      (kind !== "file" && kind !== "directory" && kind !== "lines" && kind !== "diff") ||
      typeof reference.rootFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(reference.rootFingerprint) ||
      typeof reference.targetFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(reference.targetFingerprint) ||
      reference.sha256 !== reference.targetFingerprint ||
      (lineKind && (!Number.isSafeInteger(lineStart) || !Number.isSafeInteger(lineEnd) ||
        (lineStart as number) < 1 || (lineEnd as number) < (lineStart as number) || (lineEnd as number) > 1_000_000)) ||
      (!lineKind && (lineStart !== undefined || lineEnd !== undefined)) ||
      (diffKind && (reference.side !== "left" && reference.side !== "right")) ||
      (diffKind && (typeof reference.diffHash !== "string" || !/^[a-f0-9]{64}$/.test(reference.diffHash))) ||
      (diffKind && reference.diffScope !== "uncommitted" && reference.diffScope !== "all_branch" && reference.diffScope !== "last_turn") ||
      (!diffKind && (reference.side !== undefined || reference.diffHash !== undefined || reference.diffScope !== undefined))) {
    return { ok: false, error: "workspace reference has invalid identity or range metadata" };
  }
  return { ok: true, value };
}

/** Ordered UTF-8 artifact chunk for a large event field. Current control planes create these
 * references; runners retain their original inline source log for rolling compatibility. */
export interface EventPayloadReference {
  artifactId: string;
  mimeType: "text/plain" | "text/x-diff";
  encoding: "utf8";
  sizeBytes: number;
  sha256: string;
}

export const EVENT_PAYLOAD_PREVIEW_BYTES = 16 * 1024;
export const EVENT_PAYLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
export const EVENT_PAYLOAD_MAX_CHUNKS = 4;
export const EVENT_PAYLOAD_MAX_BYTES = EVENT_PAYLOAD_CHUNK_BYTES * EVENT_PAYLOAD_MAX_CHUNKS;

/** REST and rolling-protocol input. Current control planes externalize legacy inline bodies before
 * persistence or runner delivery; providers continue to receive `PromptImage` only. */
export type PromptImageInput = PromptImage | PromptImageReference;

/** Existing broad attachment set used by Claude, ACP, and exec Codex. */
export const PROMPT_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"] as const;
/** Stable app-server localImage formats verified by the driver-modernization contract. */
export const CODEX_APP_SERVER_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const MAX_PROMPT_IMAGES = 6;
export const MAX_PROMPT_IMAGE_BYTES = 8 * 1024 * 1024;
/** Base64 payload budget kept below the control plane's 32 MiB request limit. */
export const MAX_PROMPT_IMAGE_TOTAL_BASE64_BYTES = 28 * 1024 * 1024;

export interface PromptImageValidation {
  ok: boolean;
  error?: string;
}

/** Shared browser/control-plane/runner boundary for prompt attachments. */
export function validatePromptImages(
  images: PromptImage[],
  allowedMimeTypes: readonly string[] = PROMPT_IMAGE_MIME_TYPES,
): PromptImageValidation {
  const allowedMimeSet = new Set<string>(allowedMimeTypes);
  if (images.length > MAX_PROMPT_IMAGES) {
    return { ok: false, error: `at most ${MAX_PROMPT_IMAGES} images may be attached` };
  }
  let totalBase64Bytes = 0;
  for (let i = 0; i < images.length; i++) {
    const image = images[i]!;
    if (!allowedMimeSet.has(image.mimeType)) {
      return { ok: false, error: `image ${i + 1} has unsupported MIME type ${JSON.stringify(image.mimeType)}; allowed: ${allowedMimeTypes.join(", ")}` };
    }
    const firstPadding = image.data.indexOf("=");
    const paddingText = firstPadding === -1 ? "" : image.data.slice(firstPadding);
    const paddingIsValid = firstPadding === -1 || paddingText === "=" || paddingText === "==";
    if (
      !image.data ||
      image.data.length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]/.test(image.data) ||
      !paddingIsValid
    ) {
      return { ok: false, error: `image ${i + 1} is not valid base64 data` };
    }
    const paddingBytes = image.data.endsWith("==") ? 2 : image.data.endsWith("=") ? 1 : 0;
    const decodedBytes = image.data.length / 4 * 3 - paddingBytes;
    if (decodedBytes > MAX_PROMPT_IMAGE_BYTES) {
      return { ok: false, error: `image ${i + 1} exceeds the ${MAX_PROMPT_IMAGE_BYTES / 1024 / 1024} MiB limit` };
    }
    totalBase64Bytes += image.data.length;
  }
  if (totalBase64Bytes > MAX_PROMPT_IMAGE_TOTAL_BASE64_BYTES) {
    return { ok: false, error: `combined image payload exceeds the ${MAX_PROMPT_IMAGE_TOTAL_BASE64_BYTES / 1024 / 1024} MiB base64 limit` };
  }
  return { ok: true };
}

export function isPromptImageReference(image: unknown): image is PromptImageReference {
  return Boolean(image && typeof image === "object" && !Array.isArray(image) && "artifactId" in image);
}

export function validateEventPayloadReferences(
  value: unknown,
  expectedMimeType?: EventPayloadReference["mimeType"],
): { ok: true; value: EventPayloadReference[] } | { ok: false; error: string } {
  if (!Array.isArray(value) || value.length < 1 || value.length > EVENT_PAYLOAD_MAX_CHUNKS) {
    return { ok: false, error: `event payload references must contain 1-${EVENT_PAYLOAD_MAX_CHUNKS} chunks` };
  }
  let total = 0;
  for (let index = 0; index < value.length; index++) {
    const raw = value[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: `event payload chunk ${index + 1} is malformed` };
    }
    const reference = raw as Record<string, unknown>;
    if (Object.keys(reference).some((key) => !["artifactId", "mimeType", "encoding", "sizeBytes", "sha256"].includes(key)) ||
        typeof reference.artifactId !== "string" || !reference.artifactId || reference.artifactId.length > 256 ||
        /[\x00-\x1f\x7f]/.test(reference.artifactId) ||
        (reference.mimeType !== "text/plain" && reference.mimeType !== "text/x-diff") ||
        (expectedMimeType !== undefined && reference.mimeType !== expectedMimeType) ||
        reference.encoding !== "utf8" || !Number.isSafeInteger(reference.sizeBytes) ||
        (reference.sizeBytes as number) < 1 || (reference.sizeBytes as number) > EVENT_PAYLOAD_CHUNK_BYTES ||
        typeof reference.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(reference.sha256)) {
      return { ok: false, error: `event payload chunk ${index + 1} has invalid integrity metadata` };
    }
    total += reference.sizeBytes as number;
  }
  if (total > EVENT_PAYLOAD_MAX_BYTES) return { ok: false, error: "event payload references exceed the aggregate limit" };
  return { ok: true, value: value as EventPayloadReference[] };
}

/** How many prompt attachments are images. Workspace references share the attachment array but
 * are not images, so they are not counted. */
export function promptImageCount(images: readonly PromptImageInput[] | undefined): number {
  return images?.filter((attachment) => !isWorkspaceReference(attachment)).length ?? 0;
}

/** Validate metadata-only references and legacy inline images without resolving artifact bytes. */
export function validatePromptImageInputs(
  images: PromptImageInput[],
  allowedMimeTypes: readonly string[] = PROMPT_IMAGE_MIME_TYPES,
): PromptImageValidation {
  if (!Array.isArray(images)) return { ok: false, error: "images must be an array" };
  const inline: PromptImage[] = [];
  let imageCount = 0;
  let referenceCount = 0;
  let referencedBase64Bytes = 0;
  const allowedMimeSet = new Set<string>(allowedMimeTypes);
  for (let i = 0; i < images.length; i++) {
    const image = images[i]!;
    if (!image || typeof image !== "object" || Array.isArray(image)) {
      return { ok: false, error: `image ${i + 1} is malformed` };
    }
    if (isWorkspaceReference(image)) {
      referenceCount += 1;
      const validation = validateWorkspaceReference(image);
      if (!validation.ok) return { ok: false, error: `attachment ${i + 1}: ${validation.error}` };
      continue;
    }
    imageCount += 1;
    if (!isPromptImageReference(image)) {
      if (Object.keys(image).some((key) => key !== "mimeType" && key !== "data") ||
          typeof image.mimeType !== "string" || typeof image.data !== "string") {
        return { ok: false, error: `image ${i + 1} is malformed` };
      }
      inline.push(image);
      continue;
    }
    if (Object.keys(image).some((key) => !["artifactId", "mimeType", "sizeBytes", "sha256"].includes(key))) {
      return { ok: false, error: `image ${i + 1} reference contains unsupported fields` };
    }
    if (!allowedMimeSet.has(image.mimeType)) {
      return { ok: false, error: `image ${i + 1} has unsupported MIME type ${JSON.stringify(image.mimeType)}; allowed: ${allowedMimeTypes.join(", ")}` };
    }
    if (!image.artifactId || image.artifactId.length > 256 || /[\x00-\x1f\x7f]/.test(image.artifactId)) {
      return { ok: false, error: `image ${i + 1} has an invalid artifact id` };
    }
    if (!Number.isSafeInteger(image.sizeBytes) || image.sizeBytes <= 0 || image.sizeBytes > MAX_PROMPT_IMAGE_BYTES) {
      return { ok: false, error: `image ${i + 1} has an invalid byte length` };
    }
    if (!/^[a-f0-9]{64}$/.test(image.sha256)) {
      return { ok: false, error: `image ${i + 1} has an invalid SHA-256 digest` };
    }
    referencedBase64Bytes += Math.ceil(image.sizeBytes / 3) * 4;
  }
  if (imageCount > MAX_PROMPT_IMAGES) {
    return { ok: false, error: `at most ${MAX_PROMPT_IMAGES} images may be attached` };
  }
  if (referenceCount > MAX_WORKSPACE_REFERENCES) {
    return { ok: false, error: `at most ${MAX_WORKSPACE_REFERENCES} workspace references may be attached` };
  }
  const inlineValidation = validatePromptImages(inline, allowedMimeTypes);
  if (!inlineValidation.ok) return inlineValidation;
  const totalBase64Bytes = referencedBase64Bytes +
    inline.reduce((total, image) => total + image.data.length, 0);
  if (totalBase64Bytes > MAX_PROMPT_IMAGE_TOTAL_BASE64_BYTES) {
    return {
      ok: false,
      error: `combined image payload exceeds the ${MAX_PROMPT_IMAGE_TOTAL_BASE64_BYTES / 1024 / 1024} MiB base64 limit`,
    };
  }
  return { ok: true };
}

/* ---------------------------- Session events ------------------------------ */

/** Provider-observed subagent lifecycle. Unlike a generic tool status, this may remain active
 * after the foreground parent turn becomes idle. Consumers must not synthesize it when the
 * provider exposes only an unstructured task summary. */
export type AuthoritativeSubagentLifecycle =
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "interrupted"
  | "unreachable";

/**
 * Normalized streaming event taxonomy (brief-aligned). The runner maps ACP
 * `session/update` notifications onto these; the control plane assigns id/seq/ts.
 */
export interface ClaudeUsageCheckpoint {
  /** Prevent process-scoped totals from being subtracted from restored conversation totals. */
  accountingScope?: "process" | "conversation";
  sessionId: string;
  totalCostUsd: number;
  models: Record<string, {
    inputTokens: number; outputTokens: number; cacheReadInputTokens: number;
    cacheCreationInputTokens: number; costUSD?: number; canonicalModel?: string; thinkingTokens?: number;
  }>;
}

export type SessionEventPayload =
  // `final` marks a COMPLETE message (one whole turn), not a streaming chunk. Live drivers emit
  // many chunk events that the UI coalesces into one bubble; backfill/adopt emits whole messages
  // tagged `final` so the UI keeps them as distinct bubbles instead of concatenating them.
  // `messageId` groups provider chunks without changing the event sequence seen by older peers.
  // A matching final event may authoritatively replace the currently open message in new clients.
  | {
      kind: "user_message";
      text: string;
      /** Null explicitly identifies ordinary input matching the legacy notice prefix. */
      promptOrigin?: WollipogPromptOrigin | null;
      images?: PromptImageInput[];
      /** Runner-authenticated automatic campaign or review turn; preserves earlier async questions.
       * The historical field name is retained for persisted event compatibility. */
      campaignContinuation?: true;
      final?: boolean;
      commandId?: string;
      /** Runner-assigned active-turn coordinate. Optional so older peers retain legacy behavior. */
      turnId?: string;
      /** Stable steering submission identity used to reconcile the canonical accepted message. */
      submissionId?: string;
      /** Present only when this message was incorporated into an already-active turn. */
      deliveryIntent?: "steer";
      /** Durable provenance for an explicit provider command. Kept separate from automation
       * `commandId` and steering metadata so none of the three receipt lanes can alias another. */
      commandInvocation?: {
        invocationId: string;
        submissionId: string;
        providerCommandId: string;
        catalogRevision: string;
        commandName: string;
        executionMode: SessionCommandExecutionMode;
      };
    }
  | { kind: "agent_message"; text: string; final?: boolean; messageId?: string; parentToolUseId?: string }
  /** Control-plane-authored row for a file attachment. Bytes remain in the private artifact store. */
  | { kind: "artifact_attached"; artifact: ArtifactView }
  /** Content-free evidence that live top-level output reached a successful turn boundary.
   * `agent_message.final` completes an individual message, which may occur mid-turn. */
  | { kind: "agent_response_completed" }
  | { kind: "agent_thought"; text: string; final?: boolean; messageId?: string; parentToolUseId?: string }
  | {
      kind: "tool_call";
      toolCallId: string;
      title: string;
      toolKind?: string;
      status: string;
      text?: string;
      textRefs?: EventPayloadReference[];
      // Set (v26+) when this call was made by a subagent — the id of the spawning Task tool
      // call. The UI nests it under that Task block; absent ⇒ a top-level call.
      parentToolUseId?: string;
      /** Provider-observed lifecycle for an agent-spawning tool (v92+). */
      subagentLifecycle?: AuthoritativeSubagentLifecycle;
      /** Bounded provider-structured display identity for an agent spawn. Never parsed from
       * transcript prose or provider-private thread/process identifiers. */
      subagentName?: string;
      subagentRole?: string;
      /** v207: the integer exit code the provider reported for this call, when it reports one. */
      exitCode?: number;
    }
  | {
      kind: "tool_call_update";
      toolCallId: string;
      status: string;
      title?: string;
      text?: string;
      textRefs?: EventPayloadReference[];
      parentToolUseId?: string;
      /** Provider-observed lifecycle for an agent-spawning tool (v92+). */
      subagentLifecycle?: AuthoritativeSubagentLifecycle;
      /** v207: the integer exit code the provider reported; replaces any earlier value. */
      exitCode?: number;
      /** v393: content-safe evidence from the provider's structured permission-denial result. */
      providerForgeRefusal?: import("./forge-decision-action.js").ProviderForgeRefusal;
      /** Opaque key echoed from the authenticated Assistant MCP result (v410). */
      assistantReceiptKey?: string;
      /** Control-plane-authored, after checking the key against this backing session. */
      assistantReceipt?: import("./assistant-threads.js").AssistantTranscriptReceipt;
    }
  | { kind: "plan"; entries: PlanEntry[]; parentToolUseId?: string }
  | { kind: "command_output"; text: string; textRefs?: EventPayloadReference[]; parentToolUseId?: string }
  | { kind: "file_edit"; path: string; diff?: string; diffRefs?: EventPayloadReference[]; parentToolUseId?: string }
  | {
      kind: "stderr";
      text: string;
      textRefs?: EventPayloadReference[];
      /** Authenticated runner-only durable marker. Provider stderr can never set this field. */
      runnerMarker?: "background_continuation_delivery";
      /** Managed background turns retain their diagnostic event on older UIs. */
      backgroundPrompt?: { origin: { kind: "background_result" }; text: string };
    }
  | {
      kind: "background_continuation_delivered";
      continuationId: string;
      parentTurnId: string;
      /** Bounded terminal evidence only; provider output references remain runner-local. */
      results?: ManagedBackgroundResult[];
    }
  | { kind: "status"; status: SessionStatus }
  | { kind: "turn_interrupted" }
  | {
      kind: "error";
      message: string;
      /** A problem the driver reported while the turn kept running (#3806), not a failed turn: a
       * dashboard shows it without Retry Turn. Older peers ignore the flag and show a failed turn. */
      nonFatal?: true;
      /** A non-fatal warning that can be shown before the first turn. */
      source?: "worktree_base_fallback" | "antigravity_auto_mode_fallback" | "antigravity_worktree_auto";
      /** The exact shell command, run on the runner's host, that fixes what the message reports
       * (Antigravity's Auto Mode on an AppArmor-restricted host). Older dashboards show only the
       * message, which still says what to do. */
      fixCommand?: string;
      /** Correlates a promoted notice with this authorized transcript entry. */
      assistantThreadErrorId?: string;
    }
  | {
      kind: "policy_transport";
      state: "open" | "recovered";
      openedAt: number;
      /** Recovery can restore session-scoped hook elicitation only when v66 provisioning proved it. */
      restoresElicitation?: boolean;
    }
  | PolicyHookDecisionEvent
  | WorkflowActionAdmissionArmedEvent
  | ({ kind: "review_decision" } & ReviewDecision)
  | { kind: "permission_request"; disconnectedPolicy?: "settled" | "awaiting"; requestId: string; occurrenceId?: string; title: string; options: PermissionOption[]; context?: ApprovalContext; purpose?: "authentication"; ownerToolUseId?: string; requestSource?: CampaignRequestSource }
  | {
      kind: "permission_resolved";
      requestId: string;
      optionId: string | null;
      resolutionReason?: StructuredRequestResolutionReason;
      /** Controlling session when this decision came through Parent Control. */
      resolvedByParentSessionId?: string;
      /** v211: who settled this occurrence (#2628), delivered with the decision and recorded for
       * exactly this request. Absent for a Parent Control or Wollipog-initiated resolution, a
       * provider's own, and from older runners and control planes. Never shown raw: the transcript
       * names the member relative to the viewer and the policy by its name. */
      resolvedBy?: PermissionResolver;
    }
  | { kind: "question_request"; requestId: string; occurrenceId?: string; questions: AgentQuestion[]; ownerToolUseId?: string; async?: boolean; requestSource?: CampaignRequestSource }
  | { kind: "question_policy_answered"; requestId: string; questionEventSeq?: number; policies: { policyId: string; name: string }[] }
  | {
      kind: "question_resolved";
      requestId: string;
      /** Present for async questions so a late answer cannot clear a reused request id. */
      occurrenceId?: string;
      answered: boolean;
      /** A delivered async answer starts a new provider turn. */
      startsTurn?: boolean;
      resolutionReason?: StructuredRequestResolutionReason;
      /** Controlling session when this answer came through Parent Control. */
      resolvedByParentSessionId?: string;
      /** Durable recovery-command identity when provider continuation replaced a lost callback. */
      commandId?: string;
      /** What was answered (#2188): the control plane's content-safe summary, delivered with the
       * answer and recorded by the runner for exactly this request. Absent for a dismissal and from
       * older runners and control planes. Shared transcripts exclude it like every question event. */
      answers?: QuestionAnswerSummaryEntry[];
      /** v205: the organization user who submitted this answer (#2527), delivered with it and
       * recorded for exactly this request. Absent for a dismissal, a policy or Parent Control
       * answer, and from older runners and control planes. Never shown: the transcript names the
       * member relative to the viewer. */
      answeredByUserId?: string;
    }
  | { kind: "checkpoint"; turn: number; tree: string }
  | { kind: "checkpoint_restored"; turn: number }
  /** Protocol v227 audit record of one runner-managed ref deletion call (#3316), refused or not.
   * Ref names appear only once validated as this session's own; `reason` is a fixed runner string.
   * A client that predates the kind skips it. */
  | { kind: "worktree_refs_deleted"; worktreePath?: string; outcome: "deleted" | "refused";
      deleted: string[]; absent: string[]; reason?: string;
      /** Every ref this call left deleted, with the value it held; a refusal lists any it could not
       * put back. Names appear only once validated as the session's own. */
      deletedRefs?: SessionWorktreeRefDeletion[] }
  | { kind: "conversation_checkpoint"; turn: number }
  | { kind: "conversation_forked"; sourceSessionId: string; turn: number; handoff?: { sourceAgent: string; destinationAgent: string; disclosure: string } }
  | { kind: "provider_account_switched"; providerAccountId: string; providerAccountLabel: string; automatic?: boolean }
  /** The provider summarized the conversation to free context (Claude Code's `compact_boundary`,
   * #1224). `trigger` is `manual` for `/compact` and `auto` when the provider compacted on its own;
   * `preTokens` is the context size before compaction when reported. A client that predates the
   * kind skips it. */
  | { kind: "context_compacted"; trigger?: "manual" | "auto"; preTokens?: number }
  | {
      kind: "token_usage";
      /** Provider-reported input count. Anthropic reports the uncached portion only; Codex reports
       * the total inclusive of `cachedInputTokens`. The control plane normalizes per driver. */
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      /** Prompt-cache write tokens (Anthropic `cache_creation_input_tokens`), v103+. */
      cacheCreationInputTokens?: number;
      /** Reasoning tokens already included in `outputTokens` (Codex), v103+. Never additive. */
      reasoningOutputTokens?: number;
      /** Provider model id that produced this record (v104+). Absent from older runners; the
       * control plane then attributes the record to the session's resolved model. */
      model?: string;
      /** Provider-reported cost for this record. Absent when the provider bills opaquely; the
       * control plane then prices the tokens from its rate table. */
      costUsd?: number;
      /** SDK-computed list-price estimate, rather than authoritative billing. */
      costIsEstimate?: true;
      /** Provider counters were unavailable; this record is incomplete rather than free. */
      accountingIncomplete?: true;
      /** Content-free provider baseline, retained for crash recovery and accounting audits. */
      claudeUsageCheckpoint?: ClaudeUsageCheckpoint;
      /** Live Claude usage (v216+). A `provisional` record is one completed request of a running
       * turn. It is display-only: session views show it, rate-priced, until its window closes, but
       * no total accrues it, because a later record accounts the same request. When no cumulative
       * checkpoint can cover the window, each request is accounted as an ordinary `republished`
       * record, in order. `settled` marks the record (or a content-free marker) that closes the
       * window: the last record of a covering checkpoint or the last republished request. Older
       * peers never receive provisional records or content-free markers. */
      liveUsage?: "provisional" | "republished" | "settled";
      /** This child thread is billed independently of its parent thread. */
      independentUsage?: true;
      /** v450 (#5539): what suggested follow-ups used since the last record, beside and never part of this
       * record's own figures. A turn's next own usage carries them, so budgets see both at once and a
       * suggestion never pauses a session or raises a card by itself. When a session ends first, a record
       * without usage of its own does (`promptSuggestionUsageOnly`). An older peer ignores them. */
      promptSuggestions?: PromptSuggestionUsageRecord[];
      /** Request-level pricing coordinates; token deltas alone cannot identify a context tier. */
      pricingContext?: { requestInputTokens?: number; serviceTier?: string };
      /** The spawning agent/task tool when this usage belongs to a subagent (v31+). */
      parentToolUseId?: string;
      /** Provider-reported subagent duration when available; otherwise the UI uses tool timestamps. */
      durationMs?: number;
    };

/** What one suggested follow-up's request used (v450, #5539). It counts toward totals only, and this is
 * the only record of it: no snapshot total includes it. The control plane counts each `id` of a session
 * once, however often it reads the history. `at` is when it was spent: a clock's time, which can repeat
 * or step back, so it never tells two apart. */
export interface PromptSuggestionUsageRecord {
  id: string;
  at: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
  costUsd?: number;
  pricingContext?: { requestInputTokens?: number; serviceTier?: string };
}

/** The `parentToolUseId` of a record that only carries `promptSuggestions`. Every peer reads the record as a
 * child tool's, which it neither bills nor shows. */
export const PROMPT_SUGGESTION_USAGE_PARENT = "prompt_suggestion";

export function promptSuggestionUsageOnly(payload: SessionEventPayload): boolean {
  return payload.kind === "token_usage" && payload.parentToolUseId === PROMPT_SUGGESTION_USAGE_PARENT;
}

export type SessionEventKind = SessionEventPayload["kind"];

export interface SessionEvent {
  id: number;
  sessionId: string;
  seq: number;
  ts: number;
  payload: SessionEventPayload;
}

/** Content-safe terminal policy-hook provenance. It deliberately excludes tool input, answers,
 * policy predicates, and scope details; `toolCallId` is only the provider's opaque causal key. */
export interface PolicyHookDecisionEvent {
  kind: "policy_hook_decision";
  auditId: string;
  requestId: string;
  stage: GovernanceAuditStage;
  outcome: GovernanceAuditOutcome;
  actor: GovernanceActor;
  governancePolicyId?: string;
  toolCallId: string;
}

/** Content-safe runner-owned causal marker written before an App Server action admission returns.
 * Its sequence, rather than control-plane arrival order, separates older provider invocations from
 * the invocation that is allowed to consume the admission. */
export interface WorkflowActionAdmissionArmedEvent {
  kind: "workflow_action_admission_armed";
  occurrenceId: string;
  commandDigest: string;
  sessionTurnId: string;
  providerTurnId: string;
}

/* ---------------------- Usage and cost aggregation ---------------------- */

export type UsageAggregationGranularity = "hour" | "day" | "week";

/** Why a figure's cost is what it is.
 * - `providerReported`: every record carried an explicit provider cost.
 * - `modelPriced`: at least one record was priced from the rate table and none were unpriced.
 * - `unpriced`: at least one record's tokens are known but could not be priced. Tokens are counted;
 *   the cost is a lower bound. `unpricedRecords` says how many. */
export type UsageCostSource = "providerReported" | "modelPriced" | "unpriced";

export interface UsageAmount {
  /** Provider-reported input tokens, as accumulated on the runner (see `token_usage`). */
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Input tokens billed at the full input rate; excludes both cache buckets (v103+). */
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  /** Subset of `outputTokens`; never added on top of it. */
  reasoningTokens: number;
  /** Every token the provider processed: all input buckets plus output, derived per row with the
   * driver's input semantics (Codex input already includes its cache reads) so it sums exactly
   * across buckets, breakdowns, and drivers (v103+). Rows without a cache split count input only. */
  processedTokens: number;
  /** What cached input would have cost at the full input rate minus what it cost. */
  cacheSavingsUsd: number;
  costSource: UsageCostSource;
  unpricedRecords: number;
}

/** One model's share of a session's usage, from the per-session per-model ledger (v104+). */
export interface SessionModelUsage extends UsageAmount {
  model: string;
}

/** `GET /api/sessions/:id/usage`: a session's usage split by the model that produced it, plus the
 * session's own totals for the same buckets. Sorted by processed tokens, most first. */
export interface SessionUsageResponse {
  sessionId: string;
  totals: UsageAmount;
  byModel: SessionModelUsage[];
  pricing?: UsagePricingStatus;
  /** Claude turns whose records billed the conversation's running total instead of their own share
   * (#4069), and what they billed. Their cost is in `totals`, which may therefore overstate the
   * session; it cannot be corrected automatically. Absent when there are none, or from older planes. */
  runningTotalRecords?: { records: number; costUsd: number };
}

/** The organization's per-user daily cost allowance (v105). `perUserUsd: null` ⇒ no daily budget. */
export interface UsageDailyBudgetPolicy {
  perUserUsd: number | null;
  updatedAt: number | null;
}

/** One user's spend over the standard windows, from the owner-scoped usage buckets (v105). */
export interface UserCostWindows {
  userId: string;
  userName: string;
  todayUsd: number;
  last7DaysUsd: number;
  last30DaysUsd: number;
  /** The organization's per-user daily budget, repeated for convenience; null ⇒ none. */
  dailyBudgetUsd: number | null;
  /** While a daily budget is set, the open live estimate of the user's running turns, which the
   * daily-budget gate adds to `todayUsd` (#3196). Absent when there is none, or from older planes. */
  todayEstimateUsd?: number;
}

/** Provenance for the rate table so the UI can be honest about how good the estimates are. */
export interface UsagePricingStatus {
  /** `fresh` inside the TTL, `cached` when serving a copy that could not be refreshed,
   * `unavailable` when no table has loaded or pricing is disabled. */
  status: "fresh" | "cached" | "unavailable";
  source: string;
  fetchedAt: number | null;
  knownModels: number;
  /** Why the last refresh failed (#4056): one line of at most 200 characters, with no request
   * headers or credentials, and when it failed. A successful refresh clears it. Older control
   * planes never send it. */
  lastRefreshError?: { message: string; at: number };
  /** Only on a refresh answer that made no new attempt because one ran within the refresh floor
   * (#4056): when the next attempt may run, by the plane's clock and as a delay from the answer.
   * Older control planes never send it. */
  refreshSkipped?: { nextAttemptAt: number; retryAfterMs: number };
}

export interface UsageRetentionPolicy {
  hourlyDays: number;
  dailyDays: number;
  /** Existing lifetime session totals are a migration baseline, not backdated history. */
  coverageStartedAt: number;
}

/** Server-rendered display metadata for one archived-session row. */
export interface ArchiveSessionMetadata {
  project: string;
  location: string;
  agent: string;
}

export const ARCHIVE_SESSION_SEARCH_SCOPES = ["all", "metadata", "transcripts", "id"] as const;
export type ArchiveSessionSearchScope = typeof ARCHIVE_SESSION_SEARCH_SCOPES[number];
export type ArchiveSessionMatchSource = "id" | "title" | "metadata" | "transcript";
export type ArchiveSessionExcludingFilter = "archive" | "project" | "location" | "agent" | "lifecycle" | "type";

export interface ArchiveExactIdMatch {
  session: SessionView;
  metadata: ArchiveSessionMetadata;
  matchesFilters: boolean;
  excludedBy: ArchiveSessionExcludingFilter[];
}

export function isArchiveSessionSearchScope(value: unknown): value is ArchiveSessionSearchScope {
  return ARCHIVE_SESSION_SEARCH_SCOPES.some((scope) => scope === value);
}

export function archiveSessionSearch(raw: string, selectedScope: ArchiveSessionSearchScope = "all") {
  const trimmed = raw.trim();
  const inlineId = /^id:/i.test(trimmed);
  const scope = inlineId ? "id" : selectedScope;
  const value = inlineId ? trimmed.slice(3).trim() : trimmed;
  const unquoted = value.replace(/^(["'`])([\s\S]*)\1$/, "$2").trim();
  // Generated IDs have a fixed form. Accept a complete path component, not a mention
  // embedded in prose or the first 12 characters of an unrelated identifier.
  const canResolveId = scope === "all" || scope === "id";
  const generatedId = canResolveId ? (
    /^(s_[a-f0-9]{12})$/i.exec(unquoted)?.[1] ??
    /^(?:agent\/|(?:[^\s]*\/)?\.worktrees\/|(?:[^\s]*\/)?sessions\/)(s_[a-f0-9]{12})(?=$|[/?#])/i.exec(unquoted)?.[1]
  )?.toLowerCase() : undefined;
  return { scope, text: generatedId ?? (scope === "id" ? unquoted : value), generatedId };
}

export const ARCHIVE_SESSION_TYPE_LABELS = {
  orchestrator: "Orchestrator",
  review: "Review",
  normal: "Normal",
  assistant: "Assistant",
} as const;
export type ArchiveSessionType = keyof typeof ARCHIVE_SESSION_TYPE_LABELS;
export type ArchiveSessionTypeFilter = ArchiveSessionType | "all";

export interface ArchiveSessionFacets {
  projects: string[];
  locations: string[];
  agents: string[];
  /** Counts under all filters except Type. Assistant is present even at zero if accessible. */
  types: Partial<Record<ArchiveSessionType, number>>;
}

/** First match wins, with Normal as the fallback. SQLite uses this same precedence. */
export const ARCHIVE_SESSION_TYPE_PRIORITY = ["assistant", "orchestrator", "review"] as const;

export function isArchiveSessionTypeFilter(value: unknown): value is ArchiveSessionTypeFilter {
  return typeof value === "string" && (value === "all" || Object.hasOwn(ARCHIVE_SESSION_TYPE_LABELS, value));
}

export function archiveSessionType(session: Pick<SessionView, "role" | "permissionMode" | "kind">): ArchiveSessionType {
  const role = sessionRole(session);
  const matches = {
    assistant: role === "assistant",
    orchestrator: role === "orchestrator",
    review: session.kind === "review",
  };
  return ARCHIVE_SESSION_TYPE_PRIORITY.find((type) => matches[type]) ?? "normal";
}

export const ARCHIVE_SESSION_SORTS = ["archived_at", "updated_at", "created_at"] as const;
export const ARCHIVE_SESSION_PAGE_SIZE = 50;
export type ArchiveSessionSort = typeof ARCHIVE_SESSION_SORTS[number];
export const DEFAULT_ARCHIVE_SESSION_SORT: ArchiveSessionSort = "archived_at";

export function isArchiveSessionSort(value: unknown): value is ArchiveSessionSort {
  return ARCHIVE_SESSION_SORTS.some((sort) => sort === value);
}

type ArchiveSessionTimes = { archivedAt?: number; updatedAt?: number; createdAt: number };

export function archiveSessionSortTime(session: ArchiveSessionTimes, sort: ArchiveSessionSort): number {
  if (sort === "created_at") return session.createdAt;
  const fallback = session.updatedAt ?? session.createdAt;
  return sort === "archived_at" ? session.archivedAt ?? fallback : fallback;
}

/** Archived-history retention (#2777): bounds, in whole days after archiving. */
export const ARCHIVED_HISTORY_RETENTION_LIMITS = { minDays: 7, maxDays: 3650, suggestedDays: 90 } as const;
/** Turning retention on or shortening it takes effect only after this delay, so it can be undone. */
export const ARCHIVED_HISTORY_RETENTION_DELAY_MS = 24 * 60 * 60_000;

export interface ArchivedHistoryRetentionCounts {
  sessions: number;
  /** Approximate: the cached events of those sessions, including the few a prune keeps. */
  events: number;
}

/** One organization's archived-history retention policy. Organization owners and admins can change
 * it; everyone in the organization can read it. */
export interface ArchivedHistoryRetentionView {
  /** Days after archiving before a session's history is pruned; null when retention is off. */
  retentionDays: number | null;
  /** `organization` is a saved value (including a saved off), which overrides the host environment. */
  source: "default" | "environment" | "organization";
  /** CONTROL_PLANE_ARCHIVED_HISTORY_RETENTION_DAYS, or null when unset or off. */
  environmentDays: number | null;
  canManage: boolean;
  /** No pruning runs before this time; null when retention is off. */
  prunesFrom: number | null;
  /** The control plane's next scheduled pass; null when none is scheduled. */
  nextRunAt: number | null;
  /** Archived sessions the current policy would prune now, or once prunesFrom passes. */
  eligible: ArchivedHistoryRetentionCounts;
  lastRun: (ArchivedHistoryRetentionCounts & { finishedAt: number }) | null;
  limits: typeof ARCHIVED_HISTORY_RETENTION_LIMITS;
  /** Present when the request asked what a different threshold would prune. */
  preview?: { retentionDays: number; eligible: ArchivedHistoryRetentionCounts; prunesFrom: number };
}

export interface UpdateArchivedHistoryRetentionRequest {
  /** Whole days between the limits, or null to turn retention off for the organization. */
  retentionDays: number | null;
}

/** The archived-history retention policy pruned this session's transcript: everything except its
 * prompts, final response, turn-completion and report, usage, and attachment events (#2777). */
export interface SessionHistoryPruned {
  prunedAt: number;
  /** Events removed by every prune of this session. */
  eventCount: number;
  /** The threshold, in days after archiving, of the latest prune. */
  retentionDays: number;
}

export interface UsageTimeBucket extends UsageAmount {
  bucketTs: number;
}

/** One driver's share of one time bucket, for driver-stacked series (v103+). */
export interface UsageDriverTimeBucket extends UsageTimeBucket {
  driver: AgentDriverKind;
}

export interface UsageBreakdown extends UsageAmount {
  key: string;
}

/** Scoped, content-free accounting response. Resource ids are bounded dimensions; prompts,
 * paths, event bodies, tool inputs, and session ids never leave the aggregation boundary. */
export interface UsageAggregationResponse {
  granularity: UsageAggregationGranularity;
  /** Aggregations accepted by this control plane. Absent on older planes whose explicit query
   * contract predates weekly aggregation. */
  supportedGranularities?: UsageAggregationGranularity[];
  /** False when authorized daily rollups overlap this exact filtered window, so an hourly request
   * would be incomplete even if the configured hourly retention was later expanded. */
  hourlyDataAvailable?: boolean;
  /** Native Claude records from the older accounting path, still requiring reconciliation. */
  legacyClaudeCostRecords?: number;
  /** Claude turns in this range that billed their conversation's running total (#4069), so the
   * cost may be overstated. Absent from older planes. */
  runningTotalClaudeRecords?: number;
  since: number;
  through: number;
  retention: UsageRetentionPolicy;
  canManageRetention: boolean;
  privacy: string;
  totals: UsageAmount;
  /** Buckets in descending timestamp order, newest first. */
  series: UsageTimeBucket[];
  /** The same buckets split per driver, newest first then driver; empty from pre-v103 planes. */
  seriesByDriver: UsageDriverTimeBucket[];
  byDriver: UsageBreakdown[];
  byAgent: UsageBreakdown[];
  byRunner: UsageBreakdown[];
  /** Keyed by the provider-resolved model id, or `unknown` when a session advertised none (v103+). */
  byModel: UsageBreakdown[];
  /** Rate-table provenance; absent only from control planes older than v103. */
  pricing?: UsagePricingStatus;
}

/* -------------------------- Session naming ----------------------------- */

export type SessionNamingMode =
  | "prompt_text_only"
  | "session_agent_account"
  | "custom_model_endpoint";

export interface SessionNamingModeAvailability {
  available: boolean;
  reason?: string;
}

export interface SessionNamingAccountBoundary {
  provider: "codex" | "claude";
  /** Safe billing boundary only. Account identifiers and credential material are never included. */
  billingSource: "subscription" | "api" | "bedrock" | "vertex" | "gateway" | "provider_account" | "unknown";
  machineCount: number;
}

export interface SessionNamingCustomModelTarget {
  runnerId: string;
  machineName: string;
  online: boolean;
  available: boolean;
  configured: boolean;
  reason?: string;
}

export interface SessionNamingHarnessModel {
  id: string;
  displayName: string;
  efforts: string[];
}

export interface SessionNamingHarnessOption {
  agentId: string;
  name: string;
  driver: Extract<AgentDriverKind, "codex" | "codex-app-server" | "claude-code">;
  /** Safe execution context used to distinguish otherwise identical native and WSL choices. */
  context?: AgentContext;
  provider: SessionNamingAccountBoundary["provider"];
  billingSource: SessionNamingAccountBoundary["billingSource"];
  models: SessionNamingHarnessModel[];
}

export interface SessionNamingHarnessMachine {
  runnerId: string;
  machineName: string;
  harnesses: SessionNamingHarnessOption[];
}

/** Persisted explicit target. Every identifier is secret-free; availability is recomputed from
 * the selected runner's current authenticated capability advertisement on every read. */
export interface SessionNamingHarnessTarget {
  runnerId: string;
  machineName: string;
  agentId: string;
  harnessName: string;
  driver: SessionNamingHarnessOption["driver"];
  context?: AgentContext;
  /** Absent only for an existing target that has not yet confirmed its account boundary. */
  provider?: SessionNamingAccountBoundary["provider"];
  billingSource?: SessionNamingAccountBoundary["billingSource"];
  model: string;
  modelName: string;
  effort: string;
  available: boolean;
  reason?: string;
}

/** Secret-free organization setting. Legacy environment configuration is reported only as
 * endpoint/model metadata; bearer credentials never cross the control-plane API boundary. */
export interface SessionNamingSettingsView {
  mode: SessionNamingMode;
  effectiveMode: SessionNamingMode;
  source: "default" | "environment" | "organization";
  canManage: boolean;
  modes: Record<SessionNamingMode, SessionNamingModeAvailability>;
  customModel?: {
    endpointOrigin: string;
    model: string;
    timeoutMs: number;
    apiKeyConfigured: boolean;
    configurationSource: "environment" | "runner";
    runnerId?: string;
    machineName?: string;
    online?: boolean;
  };
  /** Secret-free candidate Machines for runner-local custom endpoint provisioning. */
  customModelTargets?: SessionNamingCustomModelTarget[];
  /** Organization-wide availability summary. The session still uses only its own Machine/account. */
  sessionAgentAccounts?: SessionNamingAccountBoundary[];
  /** Absent for a migrated v93 preference, which deliberately continues to follow each session. */
  harnessTarget?: SessionNamingHarnessTarget;
  /** Current authenticated, naming-compatible choices. Credentials remain runner-local. */
  harnessMachines?: SessionNamingHarnessMachine[];
}

export interface UpdateSessionNamingSettingsRequest {
  mode: SessionNamingMode;
}

export interface ConfigureSessionNamingHarnessRequest {
  runnerId: string;
  agentId: string;
  driver: SessionNamingHarnessOption["driver"];
  model: string;
  effort: string;
}

/** The API key is write-only. It is accepted by the control plane only long enough to relay the
 * correlated request to the selected runner and is never included in a settings response. */
export interface ConfigureSessionNamingCustomModelRequest {
  runnerId: string;
  endpoint: string;
  model: string;
  timeoutMs: number;
  apiKey?: string;
}

export interface ReplaceSessionNamingCustomModelApiKeyRequest {
  apiKey: string;
}

export interface SessionNamingConnectionTestResult {
  ok: boolean;
  status: "available" | "authentication_failed" | "endpoint_failed" | "timed_out" | "unavailable";
}

/* ----------------------------- Decision Model ---------------------------- */

/** A typed control-plane decision (#4101). Each kind has a fixed, versioned prompt and an output
 * schema registered in the control plane. `probe` is the fixed Test Decision Model question;
 * `scope_grant` reads a Full Control owner's first message into a typed scope grant (#4102), and
 * `credential_screen` screens Full Control questions (#4104); the other Full Control callers add
 * their kinds here with their prompts. */
export type DecisionKind = "probe" | "scope_grant" | "credential_screen" | "follow_up_relatedness" | "closure_reason" | "scope_review" |
  "scope_check";

/** Why one Decision attempt failed. The control plane, not the runner, decides what is transient:
 * see DECISION_TRANSIENT_ERROR_CLASSES. */
export type DecisionErrorClass =
  /** The attempt ran out of time. */
  | "timed_out"
  /** The runner was unreachable, reconnected, or the request never arrived. */
  | "transport"
  /** The provider asked the caller to slow down (429). */
  | "rate_limited"
  /** The provider was overloaded or failed on its side (5xx). */
  | "provider_overloaded"
  /** The output was empty, not JSON, or failed the kind's schema. Never parsed leniently. */
  | "invalid_output"
  /** The provider process failed without a classifiable cause. Retried within the bounded budget,
   * since an outage looks the same; it still ends in the one person-owned request. */
  | "provider_failed"
  /** The selected harness is not signed in, or its credentials were rejected. */
  | "authentication"
  /** The setting or the runner's configuration cannot run this call. */
  | "configuration"
  /** The selected model or effort is not advertised. */
  | "model_unavailable"
  /** The selected Agent Harness is missing, unavailable, or cannot run tool-less Decision calls. */
  | "harness_unavailable"
  /** The runner is offline or too old to host Decision calls. */
  | "runner_incapable"
  /** The provider refused the request. */
  | "refused";

export const DECISION_ERROR_CLASSES: readonly DecisionErrorClass[] = [
  "timed_out", "transport", "rate_limited", "provider_overloaded", "invalid_output", "provider_failed",
  "authentication", "configuration", "model_unavailable", "harness_unavailable", "runner_incapable", "refused",
];

/** Failures retried within the attempt budget. Every other class fails at once. */
export const DECISION_TRANSIENT_ERROR_CLASSES: readonly DecisionErrorClass[] = [
  "timed_out", "transport", "rate_limited", "provider_overloaded", "invalid_output", "provider_failed",
];

/** Runner-side wall-clock budget for one Decision attempt, clamped again by the runner. */
export const DECISION_ATTEMPT_BUDGET_MS = 30_000;
/** Share of an attempt's budget that preparation (isolation, authorization) may spend. */
export const DECISION_PREPARATION_BUDGET_MS = 4_000;
/** The runner waits at most this long for teardown after the answer is known. */
export const DECISION_CLEANUP_BUDGET_MS = 1_000;
/** Extra time the control plane waits on the runner round trip beyond the attempt budget. */
export const DECISION_TRANSPORT_MARGIN_MS = DECISION_CLEANUP_BUDGET_MS + 1_000;
/** Largest structured output, in UTF-8 bytes, a runner returns. A v307 runner allows 32 KiB so one
 * call can carry every typed answer (#4283); older runners stop at 8 KiB and never receive a typed
 * call. */
export const DECISION_OUTPUT_MAX_BYTES = 32 * 1024;
/** Largest output schema, in JSON characters, a v307 runner accepts (older runners: 8,000). */
export const DECISION_SCHEMA_MAX_CHARS = 32_000;
/** Largest rendered input, in characters, the control plane sends for one call. */
export const DECISION_INPUT_MAX_CHARS = 48_000;

/** Fixed order for Automatic: the first family a harness advertises wins, so a small, fast model
 * decides. A harness that advertises none of them has no Automatic model. */
export const DECISION_MODEL_AUTOMATIC_PREFERENCE: readonly string[] = ["haiku", "luna", "mini", "nano", "flash"];
/** Fixed effort order for Automatic, first advertised wins. */
export const DECISION_MODEL_AUTOMATIC_EFFORTS: readonly string[] = ["low", "minimal", "medium"];

/** A Claude Code picker alias whose model depends on plan mode, such as `opusplan`. One-shot naming
 * and Decision calls never run in plan mode (#4367), so it would answer on a model other than the
 * one it names; neither kind of target offers it. */
export function claudeModelDependsOnPlanMode(driver: string | undefined, modelId: string): boolean {
  return driver === "claude-code" && /plan$/iu.test(modelId);
}

/** Persisted explicit target, recomputed against the runner's current advertisement on every read. */
export type DecisionModelTarget = SessionNamingHarnessTarget;
export type DecisionModelMachine = SessionNamingHarnessMachine;

/** Organization setting (#4101). Automatic uses the campaign runner's own harness with the first
 * model it advertises from DECISION_MODEL_AUTOMATIC_PREFERENCE; an explicit target overrides it. */
export interface DecisionModelSettingsView {
  source: "automatic" | "organization";
  canManage: boolean;
  /** Present only when an administrator chose an explicit target. */
  target?: DecisionModelTarget;
  /** Current authenticated harnesses that can run tool-less Decision calls. */
  machines: DecisionModelMachine[];
  automaticPreference: string[];
}

export interface ConfigureDecisionModelRequest {
  runnerId: string;
  agentId: string;
  driver: SessionNamingHarnessOption["driver"];
  model: string;
  effort: string;
}

/** The harness a Decision call ran on, without credentials. */
export interface DecisionModelResolvedTarget {
  source: "automatic" | "organization";
  runnerId: string;
  machineName: string;
  agentId: string;
  harnessName: string;
  driver: SessionNamingHarnessOption["driver"];
  provider: SessionNamingAccountBoundary["provider"];
  model: string;
  /** The model's advertised display name, as Settings shows it. Absent on older records. */
  modelName?: string;
  effort: string;
}

export interface DecisionAttemptView {
  attempt: number;
  /** Absent for the attempt that produced the recorded verdict. */
  errorClass?: DecisionErrorClass;
  /** The model the provider reported answering, which can differ from the target's (#4367). Absent
   * when the attempt reported none. */
  model?: string;
  latencyMs: number;
}

export interface DecisionUsageView {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** Null when the rate table cannot price the reported model. */
  costUsd: number | null;
}

/** One audited decision occurrence. Inputs are kept only as SHA-256 digests. */
export interface DecisionOccurrenceView {
  occurrenceId: string;
  kind: DecisionKind;
  promptVersion: string;
  /** `decided` holds a verdict other than `uncertain`; `uncertain` and `failed` route to a person. */
  state: "pending" | "decided" | "uncertain" | "failed";
  verdict?: string;
  reason?: string;
  failureClass?: DecisionErrorClass;
  /** The typed, person-owned request the caller created for an uncertain or failed occurrence. */
  humanRequestId?: string;
  target?: DecisionModelResolvedTarget;
  inputDigests: Record<string, string>;
  attempts: DecisionAttemptView[];
  usage: DecisionUsageView;
  createdAt: number;
  decidedAt?: number;
  /** v307 (#4283): a typed occurrence's questions and answers; the verdict above is the server's
   * derivation from them. Absent on single-verdict occurrences. */
  typedAnswers?: import("./decision-questions.js").DecisionTypedAnswersView;
}

export interface DecisionModelTestResult {
  occurrence: DecisionOccurrenceView;
  /** Wall-clock time from the first attempt to the outcome. */
  latencyMs: number;
}

/** Campaign Status: its Decision calls and their separate usage. Never managed worker accounting. */
/** What a campaign decision affected (#4104), so Campaign Status shows its verdict beside it. */
export interface CampaignDecisionSubject {
  /** v375: live typed classification hold; false for historical, refused or revoked requests. */
  classificationPending?: boolean;
  /** The session whose request was screened. */
  sessionId: string;
  surface: "implementation_question" | "provider_question" | "tool_request" | "owner_decision" | "follow_up_publication" | "issue_closure" |
    "issue_scope_seed";
  /** The affected request: a workflow decision request id, or a provider request occurrence id. */
  requestId: string;
  /** The owner's classification of an uncertain, failed or held typed ask screen. For an epic seed, `orchestrator`
   * is the owner's Continue Without an Epic. */
  classification?: "decline" | "orchestrator";
  /** An `issue_scope_seed` subject's seed state, when this occurrence is the campaign's current
   * reading, or `scoped` once the person approved a scope, which ends any hold the seed placed.
   * Server-derived for Campaign Status; never stored on the subject. */
  seed?: CampaignIssueScopeSeed["state"] | "scoped";
}

/** Owner classification of a question the Decision Model could not screen (#4104). It never
 * carries an answer to the question itself. */
export interface ClassifyCampaignDecisionRequest {
  classification: "decline" | "orchestrator";
}

export interface CampaignDecisionsResponse {
  /** v379: viewer-specific owner permission; absence never permits classification. */
  canClassify?: boolean;
  campaignSessionId: string;
  decisions: Array<DecisionOccurrenceView & { subject?: CampaignDecisionSubject; selectionProposal?: CampaignSelectionProposal }>;
  usage: DecisionUsageView & { calls: number; unpricedCalls: number };
}

/* -------------------- Per-user Agent Harness defaults ------------------- */

/** Stable identity for one discovered Agent Harness across Machines. Display names are excluded
 * deliberately: users may rename configured agents without changing which preference applies. */
export interface AgentHarnessIdentity {
  agentId: string;
  driver: AgentDriverKind;
  context: AgentContext;
}

/**
 * A built-in driver runs one harness product, so the same driver and context is the same harness
 * on every Machine; the agent row's id is only that Machine's local name for it, and it differs
 * between Machines (#3247). An ACP row says nothing reliable about what it wraps, so ACP keeps its
 * exact agent id.
 */
export function canonicalAgentHarnessIdentity(identity: AgentHarnessIdentity): AgentHarnessIdentity {
  return identity.driver === "acp" ? identity : { ...identity, agentId: identity.driver };
}

/** Comparison key for one Agent Harness across Machines. */
export function agentHarnessIdentityKey(identity: AgentHarnessIdentity): string {
  return exactAgentHarnessIdentityKey(canonicalAgentHarnessIdentity(identity));
}

/** Key including the Machine-local agent id. Campaigns created before #3247 still enforce it. */
export function exactAgentHarnessIdentityKey(identity: AgentHarnessIdentity): string {
  return JSON.stringify([
    identity.agentId,
    identity.driver,
    identity.context.kind,
    identity.context.kind === "wsl" ? identity.context.distro : "",
  ]);
}

/** Display name of a built-in harness, independent of what any Machine named its row. */
export function builtInAgentHarnessName(driver: AgentDriverKind): string | null {
  if (driver === "claude-code") return "Claude Code";
  if (driver === "codex-app-server") return "Codex App Server";
  if (driver === "codex") return "Codex Non-Interactive";
  if (driver === "pi") return "Pi";
  return null;
}

/**
 * The agent row one Machine uses for a harness identity: an available row of the same harness, the
 * Machine's selected installation first, then the lowest agent id, so the same inputs always pick
 * the same row. Rows the Machine's installation choice excludes cannot launch, and retired Codex
 * exec rows never launch, so neither is chosen.
 */
export function resolveAgentHarnessRow<T extends Pick<AgentDefinition, "id" | "driver" | "context" |
  "available" | "source" | "installation" | "harnessSelectionBlocked">>(agents: readonly T[], identity: AgentHarnessIdentity): T | undefined {
  const key = agentHarnessIdentityKey(identity);
  const rank = (agent: T) => agent.installation?.selection === "selected" ? 0 : 1;
  return agents
    .filter((agent) => agent.available === true && !isRetiredCodexExec(agent) &&
      agent.installation?.selection !== "other" && agent.harnessSelectionBlocked !== true &&
      agentHarnessIdentityKey({
        agentId: agent.id,
        driver: agent.driver ?? "acp",
        context: agent.context?.kind === "wsl" ? { kind: "wsl", distro: agent.context.distro } : { kind: "native" },
      }) === key)
    .sort((left, right) => rank(left) - rank(right) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))[0];
}

/** Parse the credential-free durable Agent Harness identity shared by settings and campaigns. */
export function normalizeAgentHarnessIdentity(value: unknown): AgentHarnessIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Partial<AgentHarnessIdentity>;
  const identifier = (candidate: unknown, maximum = 256): candidate is string =>
    typeof candidate === "string" && candidate.length > 0 && candidate.length <= maximum &&
    candidate === candidate.trim() && !/[\0-\x1f\x7f]/u.test(candidate);
  if (!identifier(input.agentId) ||
      !["acp", "claude-code", "codex", "codex-app-server", "pi"].includes(input.driver ?? "")) return null;
  if (!input.context || typeof input.context !== "object" || Array.isArray(input.context)) return null;
  if (input.context.kind === "native") {
    return { agentId: input.agentId, driver: input.driver!, context: { kind: "native" } };
  }
  if (input.context.kind === "wsl" && identifier(input.context.distro)) {
    return { agentId: input.agentId, driver: input.driver!, context: { kind: "wsl", distro: input.context.distro } };
  }
  return null;
}

export interface AgentHarnessDefaultConfig {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

/** One current installation used to explain capability skew without exposing launch commands,
 * environment values, credentials, or other runner-local configuration. */
export interface AgentHarnessDefaultInstallation {
  runnerId: string;
  machineName: string;
  online: boolean;
  models: Array<AgentModel & { resolvedModelId?: string }>;
  effortLevels: string[];
  permissionModes: string[];
}

export interface AgentHarnessDefaultOption extends AgentHarnessIdentity {
  name: string;
  installations: AgentHarnessDefaultInstallation[];
  preference?: AgentHarnessDefaultConfig;
  /** Number of current installations that support the complete saved preference. */
  compatibleInstallations: number;
}

export interface AgentHarnessDefaultsView {
  defaults: AgentHarnessDefaultOption[];
}

/** Saved defaults apply as a complete combination, never partially under capability drift. */
export function installationSupportsDefault(
  installation: Pick<AgentHarnessDefaultInstallation, "models" | "effortLevels" | "permissionModes">,
  config: AgentHarnessDefaultConfig,
): boolean {
  const model = config.model ? installation.models.find((candidate) => candidate.id === config.model) : undefined;
  if (config.model && !model) return false;
  const efforts = model?.efforts?.length ? model.efforts : installation.effortLevels;
  if (config.effort && !efforts.includes(config.effort)) return false;
  if (config.permissionMode && !installation.permissionModes.includes(config.permissionMode)) return false;
  return Object.keys(config).length > 0;
}

export interface UpdateAgentHarnessDefaultRequest extends AgentHarnessIdentity {
  config: AgentHarnessDefaultConfig;
}

export interface DeleteAgentHarnessDefaultRequest extends AgentHarnessIdentity {}

/* ---------------- Provider subscription usage (account-level) ---------- */

export type SubscriptionUsageProvider = "codex" | "claude" | "antigravity";
export type SubscriptionUsageState =
  | "available"
  | "unavailable"
  | "unsupported"
  | "unauthenticated"
  | "not_applicable";
export type SubscriptionUsageFreshness = "fresh" | "stale";

/** One provider-defined allowance window. IDs and labels come from the provider where available;
 * unknown buckets remain renderable without a Wollipog release. Percentages are 0..100. */
export interface SubscriptionUsageBucket {
  id: string;
  label: string;
  usedPercent?: number;
  remainingPercent?: number;
  windowDurationMinutes?: number;
  /** Unix epoch milliseconds. */
  resetsAt?: number;
  /** Protocol v341, Unix epoch milliseconds: when this window's percentage was reported. The
   * snapshot's `fetchedAt` moves on with any update, so only this dates a retained reading. Absent
   * on a window with no percentage, or from an older runner. */
  observedAt?: number;
  /** Provider-reported availability of this exact window, independent of the source state. */
  status?: "available" | "warning" | "exhausted";
}

export interface SubscriptionUsageCredits {
  hasCredits?: boolean;
  unlimited?: boolean;
  /** Provider-authored decimal display value; never parsed as currency by the control plane. */
  balance?: string;
}

export interface SubscriptionUsageSpendControl {
  id: string;
  label: string;
  limit?: string;
  used?: string;
  remainingPercent?: number;
  /** Unix epoch milliseconds. */
  resetsAt?: number;
  reached?: boolean;
}

/** Credential-free runner snapshot for one configured provider source. `sourceId` is an opaque
 * hash of runner-local source coordinates, never an account id, email, credential, or
 * filesystem path. `accountLabel`, when present, is bounded personal display data and is never an
 * identity or authorization key. */
export interface SubscriptionUsageSnapshot {
  sourceId: string;
  runnerId: string;
  agentId: string;
  provider: SubscriptionUsageProvider;
  state: SubscriptionUsageState;
  detail?: string;
  fetchedAt: number;
  buckets: SubscriptionUsageBucket[];
  plan?: string;
  accountLabel?: string;
  /** Opaque runner account coordinate; absent preserves the legacy per-agent source. */
  providerAccountId?: string;
  /** Protocol v341: 64 hex digits, a one-way fingerprint of the provider's own account identity, so
   * the same subscription hashes alike on every machine. Display grouping only, never an
   * authorization key. Absent when the identity is unknown or incomplete, which never groups. */
  subscriptionIdentity?: string;
  credits?: SubscriptionUsageCredits;
  spendControls?: SubscriptionUsageSpendControl[];
}

/** Principal-scoped control-plane projection. Last-known data remains present while stale/offline. */
export interface SubscriptionUsageSourceView extends Omit<SubscriptionUsageSnapshot, "subscriptionIdentity"> {
  runnerName: string;
  agentName: string;
  runnerStatus: RunnerStatus;
  freshness: SubscriptionUsageFreshness;
  /** Protocol v341: sources sharing this opaque, organization-scoped key are one subscription. The
   * runner's fingerprint itself is never projected. Absent means this source stands alone. */
  subscriptionKey?: string;
  /** Protocol v342: Refresh Account can read this source on its own: a provider account whose
   * runner can read its provider on request. Absent from an older control plane, where only a Codex
   * account could be. */
  refreshable?: boolean;
  /** Protocol v418: true when an online runner can probe this source in a stale-only sweep even
   * without a per-account Refresh Account target (such as unmapped legacy Codex or lockdown-capable
   * Claude installations). Absent when `refreshable` already captures eligibility or the source is
   * not sweep-probeable. */
  autoRefreshable?: boolean;
}

export interface SubscriptionUsageResponse {
  sources: SubscriptionUsageSourceView[];
  staleAfterMs: number;
  generatedAt: number;
  /** Present only after a manual refresh; failures retain last-known source data. */
  refresh?: { attempted: number; failed: number };
}

/** Principal-scoped choice for one session. Only accounts on its current Machine and provider are
 * projected, and accounts that cannot take over are listed separately with a reason. */
export interface SessionProviderAccountOption {
  id: string;
  label: string;
  authStatus: ProviderAccountDefinition["authStatus"];
  usageState: SubscriptionUsageState;
  freshness: SubscriptionUsageFreshness;
  buckets: SubscriptionUsageBucket[];
}

/** Why the control plane does not offer one of the session's same-Machine, same-provider accounts
 * (#2276). `signed_out` and `sign_in_unknown` come from the account's sign-in status. A signed-in
 * account is `usage_unknown` when it has no usage source, or a source whose state is not
 * `available`, and `usage_exhausted` when its current reading reports a window used up. Clients
 * treat a code they do not know as unavailable for an unstated reason. */
export type SessionProviderAccountUnavailableReason =
  | "signed_out"
  | "sign_in_unknown"
  | "usage_unknown"
  | "usage_exhausted";

/** A same-Machine, same-provider account the switch endpoint will not offer. It carries no
 * credential, email or token beyond the account's display label, and is listed only to a requester
 * who can already see the Machine's account inventory. */
export interface SessionProviderAccountUnavailable {
  id: string;
  label: string;
  reason: SessionProviderAccountUnavailableReason;
  /** For `usage_exhausted`, the used-up window that keeps the account unavailable longest, when
   * the reading names one. */
  exhaustedWindow?: SubscriptionUsageBucket;
}

export interface SessionProviderAccountOptionsResponse {
  accounts: SessionProviderAccountOption[];
  /** Every other same-Machine, same-provider account, with why it is not offered. The session's
   * own account is never listed here, and the list is empty for a requester who can see the session
   * but not its Machine's account inventory. Absent from control planes older than #2276; clients
   * then derive the reasons themselves. */
  unavailable?: SessionProviderAccountUnavailable[];
}

export interface SwitchSessionProviderAccountRequest {
  providerAccountId: string;
}

export interface SwitchSessionProviderAccountResponse {
  accepted: true;
  /** True while the current turn still owns the provider process. */
  scheduled: boolean;
}

/** Provider-reported identity observed by a fresh status check for one Authentication Required
 * card. `email` is present only when the provider supplied one; it is returned to the requesting
 * human only and is never persisted, logged, or derived from a label or stored digest. */
export interface ProviderAuthenticationCurrentIdentity {
  status: "authenticated" | "unauthenticated" | "unknown";
  /** False when this provider exposes no account email through its status command. */
  emailSupported: boolean;
  email: string | null;
  observedAt: number;
}

export interface ProviderAuthenticationCurrentIdentityRequest {
  /** The exact Authentication Required card the viewer is looking at. */
  requestId: string;
}

export interface ProviderAuthenticationCurrentIdentityResponse {
  identity: ProviderAuthenticationCurrentIdentity;
}

/** Why a same-Machine account cannot be chosen from recovery right now. */
export type ProviderAuthenticationAccountAvailability =
  | "available"
  | "current"
  | "sign_in_required"
  | "status_unknown";

export interface ProviderAuthenticationAccountOption {
  id: string;
  label: string;
  authStatus: ProviderAccountDefinition["authStatus"];
  availability: ProviderAuthenticationAccountAvailability;
  /** Latest usage for context only; recovery never hides an account because usage is unknown. */
  usageState?: SubscriptionUsageState;
  buckets?: SubscriptionUsageBucket[];
}

export interface ProviderAuthenticationAccountOptionsResponse {
  accounts: ProviderAuthenticationAccountOption[];
}

export interface SelectProviderAuthenticationAccountRequest {
  requestId: string;
  providerAccountId: string;
  /** The configured account when rendered, or explicit null for Machine default sign-in.
   * Required: missing or empty values never skip the stale-binding check. */
  expectedProviderAccountId: string | null;
}

export interface SelectProviderAuthenticationAccountResponse {
  accepted: true;
}

/** Stable reasons a recovery account selection was refused, so the card can explain it. */
export type ProviderAuthenticationAccountSelectionError =
  | "recovery_changed"
  | "account_changed"
  | "account_unavailable"
  | "sign_in_required"
  | "status_unknown"
  | "operation_in_progress"
  | "not_resumable";

/* ------------------- Operational transcript projection ------------------- */

/**
 * Versioned, deliberately narrow transcript shape for authenticated exports and future immutable
 * share links. This is NOT a filtered SessionEvent: source ids, sequence numbers, timestamps,
 * attachments, provider metadata, and operational events never cross this boundary.
 */
export const OPERATIONAL_TRANSCRIPT_PROJECTION_VERSION = 1 as const;

export type OperationalTranscriptRole = "user" | "assistant";

export interface OperationalTranscriptMessage {
  role: OperationalTranscriptRole;
  /** Operationally redacted plain text. It may still contain secrets or source code. */
  text: string;
}

/** A deliberately narrow point-in-time snapshot of the control-plane event cache. */
export interface OperationalTranscriptProjection {
  schemaVersion: typeof OPERATIONAL_TRANSCRIPT_PROJECTION_VERSION;
  source: "control-plane-cache";
  completeness: "possibly-partial";
  messages: OperationalTranscriptMessage[];
}

export type TranscriptShareStatus = "active" | "expired" | "revoked";

/** Authenticated management metadata. The capability token is returned only on creation. */
export interface TranscriptShareView {
  shareId: string;
  sessionId: string;
  createdByUserId: string;
  createdAt: number;
  expiresAt: number;
  status: TranscriptShareStatus;
  revokedAt?: number;
  /** True while the link's public page carries the session title (#2189). Absent when the sharer
   * did not opt in, once revocation or expiry erased the title, and from older control planes. */
  includesTitle?: true;
}

/** Bound on the frozen session title a sharer may opt into, in Unicode code points. */
export const TRANSCRIPT_SHARE_TITLE_MAX_CHARS = 200;

export interface CreateTranscriptShareRequest {
  expiresInSeconds: number;
  /** Opt in to freezing the session's redacted, bounded display title onto this link (#2189).
   * Off when absent; older control planes ignore it. */
  includeTitle?: boolean;
}

export interface CreateTranscriptShareResult {
  share: TranscriptShareView;
  /** One-time plaintext capability. Persisted only as a SHA-256 hash by the control plane. */
  token: string;
}

/** Least-data response available to the bearer of an active share capability. */
export interface PublicTranscriptShare {
  expiresAt: number;
  /** The session title frozen and redacted at creation, present only when the sharer opted in for
   * this link. Older pages ignore it; links created without the opt-in never carry it. */
  title?: string;
  transcript: OperationalTranscriptProjection;
}

/** Legacy execution-context classification retained on the wire: `project` means workspace-backed,
 * not membership in a durable Project. Derived from `workspaceId` when absent. */
export type ThreadType = "chat" | "project";

/** Who currently owns the display title. Provider updates may replace generated titles but never
 * an explicit user title; optional on pre-v37 snapshots/rows. */
export type SessionTitleSource = "generated" | "user" | "provider";

/** The managed Claude background-work lifecycle, or a live provider observation.
 * `provider_running` grants no job controls or result delivery. Absent means no known activity.
 * `resumed` is accepted only for pre-v106 runners and is never a current state. */
export type BackgroundWorkState = "provider_running" | "running" | "continuation_pending" | "orphaned" | "resumed";

/** Display-only facts about the automatic turn returning managed background results. These
 * never authorize a retry. Running requires the runner's exact current background-job ids. */
export interface BackgroundFollowUpView {
  state: "queued" | "running" | "blocked";
  queuedAt?: number;
  blocker?: "governance" | "control_plane" | "budget" | "tool_limit" | "input" | "worktree" | "recovery_authorization";
  /** A local retry timer is armed; absence carries no scheduling evidence. */
  retryScheduled?: boolean;
}

/** Keep the public projection bounded and content-free, including on persisted-data reads. */
export function normalizeBackgroundFollowUp(value: unknown): BackgroundFollowUpView | undefined {
  if (value == null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (v.state !== "queued" && v.state !== "running" && v.state !== "blocked") return undefined;
  const blockers: NonNullable<BackgroundFollowUpView["blocker"]>[] =
    ["governance", "control_plane", "budget", "tool_limit", "input", "worktree", "recovery_authorization"];
  const blocker = blockers.find((candidate) => candidate === v.blocker);
  if (v.state === "blocked" && !blocker) return undefined;
  return {
    state: v.state,
    ...(typeof v.queuedAt === "number" && Number.isSafeInteger(v.queuedAt) && v.queuedAt > 0 ? { queuedAt: v.queuedAt } : {}),
    ...(v.state === "blocked" ? { blocker } : {}),
    ...(typeof v.retryScheduled === "boolean" ? { retryScheduled: v.retryScheduled } : {}),
  };
}

/** Whether the runner can durably observe detached work for this provider. `untracked` is a
 * capability boundary, not proof that detached work currently exists. */
export type BackgroundWorkTracking = "managed" | "untracked";

/** Projection-safe runner facts for one managed background job. Provider context, local paths,
 * output references, and credentials deliberately never cross this boundary. */
export interface ManagedBackgroundJobSnapshot {
  id: string;
  parentTurnId: string;
  runnerId: string;
  workspaceId: string | null;
  launchType: "agent" | "shell" | "monitor" | "workflow" | "unknown";
  registeredAt: number;
  terminalStatus?: "completed" | "failed" | "killed";
  terminalObservedAt?: number;
  continuationRequired?: boolean;
  continuationId?: string;
  continuationQueuedAt?: number;
  continuationSubmittedAt?: number;
  continuationAcceptedAt?: number;
  /** v221: bounded capacity retries ended without recorded provider acceptance. Not retry authority. */
  continuationRetryExhaustedAt?: number;
  /** The accepted provider turn ended without a complete durable top-level assistant result. */
  continuationMissingResultAt?: number;
  assistantResultPersistedAt?: number;
  /** v192: present only when Wollipog ended the job itself (#1849). */
  endedBy?: ManagedBackgroundJobEnd;
  /** The provisional record of this job's launch (a `tool:` id) that this provider task id
   * superseded (#3073). The control plane drops that record's row while it holds no result
   * evidence, so the job is listed once. Absent from earlier runners, whose superseded record stays
   * a tombstone the runner no longer lists. */
  replacesJobId?: string;
}

/** Who asked Wollipog to end a managed background job: the runner on its own policy, a person the
 * session's ownership scope names (by role only; no account identifier crosses the boundary), or
 * the controlling Orchestrator of the session's campaign. */
export type ManagedBackgroundJobEndActor =
  | { kind: "runner" }
  | { kind: "user" }
  | { kind: "orchestrator"; sessionId: string };

/** Why Wollipog ended a job. `handoff_wait_bound`: a worktree or provider-account handoff waited on
 * it past the configured bound (#1778). `stop_request`: an authorized actor stopped this one job
 * (#1780). `session_restart`: an explicit Restart replaced the conversation that ran it (#1779). */
export type ManagedBackgroundJobEndReason = "handoff_wait_bound" | "stop_request" | "session_restart";

export interface ManagedBackgroundJobEnd {
  actor: ManagedBackgroundJobEndActor;
  reason: ManagedBackgroundJobEndReason;
  endedAt: number;
}

/** Bounded, projection-safe control-plane view of one managed job. This intentionally omits raw
 * commands, paths, provider context, output references, and credentials. */
export interface ManagedBackgroundJobView {
  id: string;
  parentTurnId: string;
  launchType: ManagedBackgroundJobSnapshot["launchType"];
  registeredAt: number;
  /** Most recent time the control plane received authoritative inventory evidence for this job. */
  lastObservedAt: number;
  /** Whether the job was present in the runner's latest inventory snapshot. */
  sourcePresent: boolean;
  terminalStatus?: NonNullable<ManagedBackgroundJobSnapshot["terminalStatus"]>;
  terminalObservedAt?: number;
  continuationRequired?: boolean;
  continuationId?: string;
  continuationQueuedAt?: number;
  continuationSubmittedAt?: number;
  continuationAcceptedAt?: number;
  continuationMissingResultAt?: number;
  assistantResultPersistedAt?: number;
  /** Who ended the job and why, when Wollipog ended it (#1849). Absent for a job that ended on its
   * own, and for any job a pre-v192 runner reported. */
  endedBy?: ManagedBackgroundJobEnd;
  /** Set once a job the runner still lists has gone `BACKGROUND_JOB_STALL_MS` without a terminal
   * status (#1651). It is a report, not proof that the job ended: Wollipog cannot tell a monitor
   * that never fires from one still waiting. Past it the job no longer counts as a campaign child's
   * wait; dashboards from #4249 on still show the job Running, since elapsed time breaks no
   * liveness contract (older ones label it Stalled). */
  stalledSince?: number;
}

/** How long a listed background job may lack a terminal status before it is reported as stalled.
 * A CI watch or a subagent normally finishes well inside this; a monitor whose condition never
 * fires does not, and it would otherwise hold a sibling's result and a queued prompt in silence. */
export const BACKGROUND_JOB_STALL_MS = 60 * 60_000;

/** The runner's default bound on a queued handoff waiting for unfinished background work before it
 * ends that work (#1778; `WOLLIPOG_CLAUDE_HANDOFF_WAIT_MAX_MS` overrides it per runner). The control
 * plane reuses it: a finished result an unfinished sibling has held back this long, after its parent
 * turn ended, is reported as `continuation_blocked` (#3073). */
export const BACKGROUND_HANDOFF_WAIT_MAX_MS = 60 * 60_000;

/** Provider-neutral terminal evidence safe to project across runner/control-plane boundaries. */
export interface ManagedBackgroundResult {
  id: string;
  launchType: ManagedBackgroundJobSnapshot["launchType"];
  status: NonNullable<ManagedBackgroundJobSnapshot["terminalStatus"]>;
  terminalAt: number;
}

export type BackgroundDeliveryWatchdogState =
  | "capacity_retry_exhausted"
  | "terminal_without_continuation"
  /** A finished job's result cannot be returned: another job started by the same turn has no
   * terminal status, and the runner records a continuation only once every one of them does
   * (#1651). Unlike `terminal_without_continuation`, nothing progresses on its own. Reported only
   * once the parent turn has ended and the result has waited `BACKGROUND_HANDOFF_WAIT_MAX_MS`;
   * until then the receipt carries no watchdog state (#3073). */
  | "continuation_blocked"
  | "accepted_without_result"
  | "result_not_projected"
  | "dashboard_observation_pending";

export type BackgroundNotificationReceiptState =
  | "pending"
  | "retry"
  | "service_accepted"
  | "shown"
  | "clicked"
  | "permanent_failure"
  | "expired";

/** Per-subscription receipt without exposing the capability-bearing push endpoint. */
export interface BackgroundNotificationReceiptView {
  deliveryId: string;
  endpointKey: string;
  state: BackgroundNotificationReceiptState;
  attemptCount: number;
  serviceAcceptedAt?: number;
  shownAt?: number;
  clickedAt?: number;
  lastStatus?: number;
  lastError?: string;
}

/** Control-plane-owned durable projection of one parent continuation. `dashboardObservedAt`
 * acknowledges receipt by an authenticated dashboard, not OS notification display or user click. */
export interface BackgroundDeliveryView {
  /** Control-plane snapshot identity for acknowledging a held result without changing its jobs. */
  blockedResultRevision?: string;
  /** Clears this snapshot's attention only; later held results have a different revision. */
  blockedResultAcknowledgedAt?: number;
  /** Absent while terminal required work has not acquired a continuation identity. */
  continuationId?: string;
  parentTurnId: string;
  jobCount: number;
  terminalCount: number;
  queuedAt?: number;
  submittedAt?: number;
  acceptedAt?: number;
  /** v221: capacity retries ended before provider acceptance was recorded. */
  retryExhaustedAt?: number;
  /** Clears attention without acceptance or replay authority; audit evidence is retained. */
  retryExhaustionAcknowledgedAt?: number;
  /** Runner proof that the accepted provider turn is terminal without a complete durable result. */
  missingResultAt?: number;
  /** Durable user resolution of a terminal missing result; audit evidence remains intact. */
  missingResultAcknowledgedAt?: number;
  runnerResultPersistedAt?: number;
  transcriptProjectedAt?: number;
  notificationQueuedAt?: number;
  dashboardObservedAt?: number;
  /** Durable proof that this delivery consumed its correlated trailing busy-to-idle status. */
  statusSettledAt?: number;
  /** Separate service, display, and click acknowledgements for each push subscription. */
  notifications?: BackgroundNotificationReceiptView[];
  watchdogState?: BackgroundDeliveryWatchdogState;
  /** Jobs from the same turn that still have no terminal status, while they hold back a finished
   * result: with `continuation_blocked`, or with no watchdog state before that (#3073). */
  unfinishedSiblingJobs?: number;
}

export interface BlockedResultAcknowledgementTarget {
  parentTurnId: string;
  revision: string;
}

/** The union's single source, exported so a consumer can enumerate the states rather than restate
 * them. Protocol test files are excluded from typechecking, so a type-level list in a test proves
 * nothing; enumerating this one lets a test fail at runtime when a state goes unclassified. */
export const DURABLE_DELIVERY_STATES = ["pending", "queued", "failed", "uncertain"] as const;

export type DurableDeliveryState = typeof DURABLE_DELIVERY_STATES[number];

/** Terminal delivery has already stopped: the entry is a settled receipt, retained only so it can
 * be dismissed. It is never pending work, can be neither cancelled nor waited out, and never
 * corresponds to a prompt the runner still holds. */
const TERMINAL_DURABLE_DELIVERY_STATES = {
  pending: false,
  queued: false,
  failed: true,
  uncertain: true,
} as const satisfies Record<DurableDeliveryState, boolean>;

/** The single definition of a terminal delivery receipt, shared by the control plane's queue
 * projection and overlay and by the web client's busy gates and composer row. The exhaustive record
 * above makes adding a delivery state fail typechecking until it is classified here, rather than
 * defaulting to "not terminal" at every call site independently. */
export function isTerminalDurableDeliveryState(state: DurableDeliveryState | undefined): boolean {
  return state !== undefined && TERMINAL_DURABLE_DELIVERY_STATES[state];
}

/** A prompt waiting behind the running turn (the runner serializes turns one at a time). Ephemeral
 * runner state surfaced to the UI so queued messages are visible + individually cancelable. */
export interface QueuedPromptView {
  /** Runner-assigned id, stable for the life of the queue entry — the cancel target. */
  id: string;
  text: string;
  /** The queued prompt also carries attachments: images, workspace references, or both. */
  hasImages?: boolean;
  /** v206: how many of those attachments are images, workspace references excluded
   * (`promptImageCount`). Present exactly when `hasImages` is true, so 0 means the message carries
   * only workspace references. Older runners and control planes omit it; the queue tray then
   * labels an image-only message without a count. */
  imageCount?: number;
  /** A reserved promotion is not runnable; uncertain delivery remains held for user resolution. */
  steeringState?: "promoting" | "uncertain";
  /** Explicit false lets the runner explain why this particular entry cannot be promoted. */
  steerable?: boolean;
  steerDisabledReason?: string;
  /** Control-plane durable delivery state before the runner exposes its live queue identity. */
  durableDeliveryState?: DurableDeliveryState;
  durableDeliveryError?: string;
  /** True only when this entry came from the current runner's live in-memory queue. */
  liveQueueObserved?: boolean;
  /** Explicit runner authority for replacing this not-yet-started entry in place. */
  editable?: boolean;
  editDisabledReason?: string;
  /** Opaque optimistic-concurrency coordinate. It changes after every accepted edit. */
  editRevision?: string;
}

export interface QueuedPromptDraft {
  promptId: string;
  text: string;
  images: PromptImageInput[];
  editRevision: string;
}

export type QueuedPromptEditFailureReason =
  | "session_not_found"
  | "queue_item_absent"
  | "queue_item_started"
  | "queue_item_changed"
  | "queue_item_immutable"
  | "invalid_content"
  | "queue_capacity_exceeded";

export type PendingPromptState =
  | "pending" | "sent" | "accepted" | "queued" | "started" | "failed" | "uncertain";

/** Control-plane durable prompt projection. Unlike `queued`, this identity and state survive
 * reconnects/reloads and remain visible until a canonical command-tagged user event or dismissal. */
export interface PendingPromptView {
  commandId: string;
  text: string;
  hasImages?: boolean;
  state: PendingPromptState;
  revision: number;
  attemptCount: number;
  error?: string;
  errorCode?: DurableSessionCommandErrorCode;
  userEventSeq?: number;
  createdAt: number;
  updatedAt: number;
  /** Safe only before any runner send attempt has been recorded. */
  canCancel?: boolean;
  /** Terminal evidence may be hidden without changing its recorded outcome. */
  canDismiss?: boolean;
  /** A definitive known-undelivered failure may be copied into a fresh durable command identity. */
  canRetry?: boolean;
}

export type SteerDisposition = "accepted" | "converted_to_queue" | "rejected" | "uncertain";

export type SteerResultReason =
  | "accepted"
  | "stale_turn"
  | "unsupported_protocol"
  | "unsupported_driver"
  | "no_active_provider_turn"
  | "policy_blocked"
  | "governance_blocked"
  | "queue_item_absent"
  | "queue_item_started"
  | "configuration_mismatch"
  | "queue_capacity_exceeded"
  | "provider_rejected"
  | "transport_uncertain"
  | "history_integrity_failure";

export type SteeringAttemptState = "pending" | SteerDisposition;
export type SteeringAttemptSource = "direct" | "queued";

/** Control-plane-owned durable steering receipt projected to every dashboard. Text is a bounded
 * preview; the immutable full request remains in the control-plane attempt record. */
export interface SteeringAttemptView {
  submissionId: string;
  /** Runner-owned active-turn coordinate supplied by the caller. */
  turnId: string;
  source: SteeringAttemptSource;
  sourceQueueId?: string;
  text: string;
  hasImages?: boolean;
  state: SteeringAttemptState;
  reason?: SteerResultReason;
  queuedPromptId?: string;
  /** Durable explicit recovery state. Pending means delivery may have crossed the runner boundary;
   * applied is runner-authoritative and removes the attempt from unresolved admission. */
  resolution?: {
    action: "queue_again" | "dismiss";
    state: "pending" | "applied";
    queuedPromptId?: string;
  };
  createdAt: number;
  updatedAt: number;
}

export type SessionCommandInvocationState =
  | "pending"
  | "sent"
  | "accepted"
  | "queued"
  | "started"
  | "completed"
  | "rejected"
  | "uncertain";

export type SessionCommandInvocationErrorCode =
  | "COMMAND_ID_CONFLICT"
  | "COMMAND_EXPIRED"
  | "INVALID_COMMAND"
  | "SESSION_NOT_FOUND"
  | "QUEUE_FULL"
  | "COMMAND_CANCELLED"
  | "PROVIDER_AUTHENTICATION_REQUIRED"
  | "RECEIPT_STORE_FULL"
  | "COMMAND_CATALOG_STALE"
  | "COMMAND_UNAVAILABLE"
  | "COMMAND_MODE_UNSUPPORTED";

/** Control-plane-owned projection of one manual provider-command receipt. Opaque runner catalog
 * coordinates remain intact; consumers compare equality and monotonic revision only. */
export interface SessionCommandInvocationView {
  invocationId: string;
  submissionId: string;
  sessionId: string;
  providerCommandId: string;
  catalogRevision: string;
  commandName: string;
  argumentText: string;
  executionMode: SessionCommandExecutionMode;
  state: SessionCommandInvocationState;
  revision: number;
  error?: string;
  code?: SessionCommandInvocationErrorCode;
  userEventSeq?: number;
  createdAt: number;
  updatedAt: number;
}

/** How recovery rebuilds a usable conversation from the last safe checkpoint. "fork" asks the
 * provider to branch the thread at that turn, which excludes every later item including the
 * invalid one. "handoff" starts a fresh provider thread seeded with a bounded, sanitized draft of
 * the visible dialogue, for providers or checkpoints where a safe fork is unavailable. */
export type ProviderHistoryRecoveryMode = "fork" | "handoff";

/** A provider-owned conversation that can no longer accept turns because its stored history
 * contains an item the provider rejects before inference. Bounded and content-free: it names the
 * structural cause and the recovery coordinate, never the offending value, the prompt text, or any
 * provider thread/credential identifier. */
export interface ProviderHistoryQuarantineView {
  reason: "oversized_tool_call";
  detectedAt: number;
  /** Completed turn whose checkpoint precedes the invalid item. Absent means no safe conversation
   * checkpoint was ever recorded, so this session cannot be recovered in place. */
  recoveryTurn?: number;
  /** Absent alongside `recoveryTurn` for the same reason: there is nothing to recover from. */
  recovery?: ProviderHistoryRecoveryMode;
  /** True once a prompt attempted after quarantine was retained as an unsent draft. */
  retainedPrompt?: boolean;
}

/** Durable, content-free refusal to launch into an unverified selected worktree. The retained
 * prompt stays in the control-plane outbox; this record carries only recovery coordinates. */
export interface WorktreeRecoveryView {
  recoveryId: string;
  detectedAt: number;
  selectedPath: string;
  expectedBranch: string;
  /** Only a verified branch mismatch, never inferred from the refusal text. */
  currentBranch?: string;
  detail: string;
}

/** The step that clears a worktree-recovery hold, naming the exact tools. Shared by the 409 that
 * refuses a prompt, the hold a parent sees, and anything else that must tell someone how to
 * unblock the session (#1650).
 *
 * `reader` is what the principal reading the advice may do to the held session (#1863). One that
 * may not manage its worktrees is told who can, rather than handed tools its route refuses.
 * Without a reader every tool is named.
 *
 * The advice names no shell command: the selected worktree is agent-managed, and the same text
 * reaches people in Campaign Status and the session's held-children view, so it says what to
 * restore rather than handing a person a line to run inside that worktree. */
export function worktreeRecoveryAction(
  recovery: Pick<WorktreeRecoveryView, "selectedPath" | "expectedBranch">,
  reader?: WorktreeRecoveryReader,
): string {
  const restore = `branch ${recovery.expectedBranch} in ${recovery.selectedPath}`;
  if (reader && !reader.canManageWorktrees) {
    return "Only the session owner or its controlling Orchestrator can recover this session's worktree: ask them " +
      `to restore ${restore} and select that worktree again, or to select or create another worktree for this session.`;
  }
  return `Restore ${restore} and select that ` +
    "worktree again with select_worktree, or select or create another worktree for this session with " +
    "select_worktree or create_worktree.";
}

/** What the principal reading worktree-recovery advice may do to the held session (#1863): select
 * or create one of its worktrees. */
export interface WorktreeRecoveryReader {
  canManageWorktrees: boolean;
}

/**
 * The runner is moving this session's provider into another worktree (#3810): a selection the live
 * process cannot follow takes a relaunch. `pending` waits for the current turn to end, and
 * `relaunching` has retired the old process and is starting the new one. Display only: the queue,
 * holds and continuation rules are unchanged, and the field clears once the relaunch is over.
 */
export interface SessionWorktreeSwitchView {
  phase: "pending" | "relaunching";
  /** Branch of the selected worktree, the name a person recognises; never a path. */
  branch: string;
  /** When this switch was first reported, in epoch milliseconds. */
  since: number;
}

/** A peer's `worktreeSwitch` when it is exactly well formed, else null. */
export function validWorktreeSwitch(value: unknown): SessionWorktreeSwitchView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== "phase" && key !== "branch" && key !== "since")) return null;
  const { phase, branch, since } = candidate;
  if (phase !== "pending" && phase !== "relaunching") return null;
  // A Git branch name never holds a control character, and 255 bytes is Git's own ref-name limit.
  if (typeof branch !== "string" || !branch || branch.length > 255 || /[\u0000-\u001f\u007f]/u.test(branch)) return null;
  if (typeof since !== "number" || !Number.isSafeInteger(since) || since < 0) return null;
  return { phase, branch, since };
}

/**
 * A prompt the runner has accepted but cannot start (#1651). The runner defers a worktree or
 * provider-account handoff until the provider's detached background work has settled, because
 * retiring the provider would end that work, and every ordinary queued prompt waits behind the
 * handoff. Every other reason a handoff waits — a guardrail card, an interrupt, an unanswered
 * question — is already visible on the session, so only this silent wait is reported as a hold.
 */
export type SessionQueueHoldKind = "worktree_rebind" | "provider_account_switch";

export interface SessionQueueHoldView {
  kind: SessionQueueHoldKind;
  /** Stable for one incident; a later hold of the same kind has a new identity. */
  holdId: string;
  since: number;
  /** Where the provider moves once the handoff proceeds: the selected worktree path, or the
   * provider account's label. */
  target: string;
  /** Prompts waiting behind the barrier. */
  queuedPrompts: number;
  /** Unfinished ledger jobs plus pending ids with no unfinished row. */
  unfinishedBackgroundJobs: number;
  /** The oldest of them, for the reason text. */
  oldestUnfinishedJob?: { launchType: ManagedBackgroundJobSnapshot["launchType"] | "provisional" | "unregistered"; startedAt: number };
  /** When the runner ends the work if it is still unfinished (#1778): it records each job as
   * killed, then runs the handoff and the queued prompts in order. Absent when the runner cannot
   * end the work or its bound is disabled, and from runners older than the bound. */
  endsAt?: number;
  /** The live provider can stop one of the unfinished jobs by id without ending the others or the
   * session (#1780), through `stop_background_job`. Absent from runners older than v190. */
  canStopJobs?: true;
  /** The live provider can end the work this hold waits on right now (#3752), through
   * `release_queue_hold` or Proceed Now: what `endsAt` does at its deadline, on request. Every
   * unfinished job is recorded as killed at the requester's request, then the handoff and the
   * queued prompts run in order. Absent from runners older than v247. */
  canRelease?: true;
  /** Work the hold waits on that has no unfinished job in Background Work (#3752), so the session
   * can show it there: at most 20, sorted by id; `unfinishedBackgroundJobs` still counts all of
   * them. Proceed Now ends it with the rest. Absent when there is none, and from runners older than
   * v250. */
  unlistedJobs?: QueueHoldUnlistedJob[];
  /** v262: full number of unlisted ids, before the 20-entry display limit. */
  unlistedJobCount?: number;
  /** An explicit restart keeps the queued prompts and runs them after it, in order, and reports a
   * finished background result still owed to the new conversation (#1779). Absent from runners
   * older than v191, whose restart discards the queue. */
  restartKeepsQueue?: true;
}

/** One unlisted id a queue hold waits on (#3752). `provisional`: a launch the provider has not yet
 * confirmed as a task (`tool:<tool-use-id>`). `unregistered`: a task id the runner tracks as pending
 * without a job record, such as one found in the provider's task files. */
export interface QueueHoldUnlistedJob {
  id: string;
  kind: "provisional" | "unregistered";
  /** v262: first observed pending without an unfinished row, in epoch milliseconds. */
  startedAt?: number;
}

export function backgroundLaunchTypeNoun(launchType: NonNullable<SessionQueueHoldView["oldestUnfinishedJob"]>["launchType"]): string {
  switch (launchType) {
    case "provisional": return "an unconfirmed launch";
    case "unregistered": return "an unregistered task";
    case "agent": return "a subagent";
    case "shell": return "a shell command";
    case "monitor": return "a monitor";
    case "workflow": return "a workflow";
    default: return "a job";
  }
}

/** One bounded sentence saying why the queued prompt has not started. */
export function queueHoldReason(hold: SessionQueueHoldView): string {
  const messages = hold.queuedPrompts === 1 ? "The queued message" : `The ${hold.queuedPrompts} queued messages`;
  const cannot = "cannot start";
  const move = hold.kind === "worktree_rebind"
    ? `move to worktree ${hold.target}`
    : `switch to provider account ${hold.target}`;
  const jobs = hold.unfinishedBackgroundJobs === 1
    ? "1 background job"
    : `${hold.unfinishedBackgroundJobs} background jobs`;
  const oldest = hold.oldestUnfinishedJob
    ? ` (${hold.unfinishedBackgroundJobs === 1 ? "" : "the oldest, "}${backgroundLaunchTypeNoun(hold.oldestUnfinishedJob.launchType)}` +
      ` started at ${new Date(hold.oldestUnfinishedJob.startedAt).toISOString().slice(0, 16)}Z)`
    : "";
  // Work no Background Work row shows is named as such (#3752), so nobody looks there for it in vain.
  const unlisted = Math.min(hold.unlistedJobCount ?? hold.unlistedJobs?.length ?? 0, hold.unfinishedBackgroundJobs);
  const notListed = unlisted === 0 ? ""
    : unlisted === hold.unfinishedBackgroundJobs
      ? hold.unfinishedBackgroundJobs === 1 ? ", which Background Work does not list" : ", none of which Background Work lists"
      : `, ${unlisted} of which Background Work does not list`;
  return `${messages} ${cannot}: the provider must first ${move}, and that handoff waits for ${jobs}` +
    ` with no terminal status${oldest}${notListed}.`;
}

/** What clears a queue hold. Waiting is the ordinary way. When the runner bounds the wait
 * (`endsAt`), or can stop one job (`canStopJobs`), that is also the way out of a job that never
 * ends, so a restart is not recommended. Otherwise a restart is the bounded way out, and its costs
 * are stated so nobody is surprised. Restart ends the provider process and its background work,
 * even when it resumes the established conversation, and the control plane revokes
 * approved decisions the session has not consumed. What else it costs depends on the runner:
 * - one that keeps the queue (`restartKeepsQueue`, v191, #1779) runs the queued prompts after the
 *   restart, records unfinished work as killed, reports a finished result still owed after the
 *   restart, and the control plane tells the restarted session which decisions it revoked;
 * - an older runner rejects every prompt still in the queue ("session restart discarded the queued
 *   command") and returns no undelivered result.
 *
 * `reader` is what the person reading the advice may do to the held session (#1857). Advice written
 * for them names Stop Job only if they may stop its background jobs, and restarting only if they
 * may restart it; otherwise it tells them to wait or to ask someone who can act. The control plane
 * writes it for them (#1875), and the same for the agent credential calling its tools (#1863).
 * Without a reader (the server's own copy) every action is named. */
export function queueHoldRecoveryAction(hold: SessionQueueHoldView, reader?: QueueHoldReader): string {
  const canStopJobs = reader?.canStopJobs ?? true;
  const canRestart = reader?.canRestart ?? true;
  const one = hold.unfinishedBackgroundJobs === 1;
  const jobs = one ? "job" : "jobs";
  const messages = hold.queuedPrompts === 1 ? "message" : "messages";
  const wait = `Wait for the unfinished background ${jobs} to end; the handoff and the queued ${messages} then proceed on their own. `;
  const avoidRestart = (preferred: string) => !canRestart ? ""
    : hold.restartKeepsQueue
    ? ` Prefer ${preferred} to restarting the session: a restart keeps the queued ${messages} but ends every ` +
      "background job and relaunches the provider."
    : ` Do not restart the session to get past this hold: a restart discards the queued ${messages}.`;
  const deadline = hold.endsAt === undefined ? undefined : new Date(hold.endsAt).toISOString().slice(0, 16);
  // Releasing needs the same authority as stopping a job (#3752): the owner or the controlling
  // Orchestrator. It is named first because it works even when no listed job can be stopped.
  if (hold.canRelease && canStopJobs) {
    return wait +
      `To proceed now, release the hold with release_queue_hold (hold ${hold.holdId}) or with Proceed Now in the ` +
      `queued messages: Wollipog ends every unfinished background job, records each as killed at your request, ` +
      `and then runs the handoff and the queued ${messages} in order. The conversation keeps running, and a finished ` +
      "job's result from the same turn is still delivered." +
      (hold.canStopJobs
        ? " To end only one job instead, stop it by its job id with stop_background_job or with Stop Job in the " +
          "Background Work panel."
        : "") +
      (deadline !== undefined ? ` Wollipog also ends any job still running at ${deadline}Z.` : "") +
      avoidRestart("proceeding now");
  }
  if (hold.canStopJobs && canStopJobs) {
    return wait +
      `To end ${one ? "it" : "one"} now, stop it by its job id with stop_background_job (get_session lists the unfinished jobs) ` +
      "or with Stop Job in the Background Work panel: only that job ends, it is recorded as killed, and the conversation " +
      `keeps running. Once no unfinished job remains, the handoff and the queued ${messages} run in order` +
      (deadline !== undefined ? `; Wollipog also ends any job still running at ${deadline}Z.` : ".") +
      avoidRestart("stopping the job");
  }
  if (hold.canStopJobs || hold.canRelease) {
    return wait +
      `Only the session owner or its controlling Orchestrator can end ${one ? "it" : "one"} sooner; ask them if it must end now.` +
      (deadline !== undefined ? ` Wollipog also ends any job still running at ${deadline}Z.` : "") +
      avoidRestart("waiting");
  }
  if (deadline !== undefined) {
    return wait +
      `If ${one ? "it is" : "they are"} still running at ${deadline}Z, ` +
      `Wollipog ends ${one ? "it" : "them"}, records ${one ? "it" : "each"} as killed, and then runs the handoff and ` +
      `the queued ${messages} in order; a finished job's result from the same turn is still delivered.` +
      avoidRestart("waiting");
  }
  const never = `If ${one ? "it never ends" : "they never end"} (a monitor whose condition never fires ends only with its provider process), `;
  if (!canRestart) {
    return wait + `${never}the hold clears only when someone who can act on this session steps in; ask its owner.`;
  }
  const restartCost = hold.restartKeepsQueue
    ? `the provider and its background ${jobs} end, with unfinished work recorded as killed and unrecoverable and ` +
      "a finished result still owed reported after the restart; " +
      `the queued ${messages} ${hold.queuedPrompts === 1 ? "is" : "are"} kept and ` +
      `${hold.queuedPrompts === 1 ? "runs" : "run"} after the restart; and any approved workflow decision the session ` +
      "has not yet consumed is revoked, and the restarted session is told which ones to request again."
    : `the provider and its background ${jobs} end and no undelivered result is recovered, the queued ${messages} ` +
      `${hold.queuedPrompts === 1 ? "is" : "are"} discarded and must be sent again, and any approved workflow decision ` +
      "the session has not yet consumed is revoked and must be requested again.";
  return wait + `${never}restart the session with restart_session, knowing what that costs: ${restartCost}`;
}

/** What the person reading queue-hold advice may do to the held session (#1857), from its
 * `stopBackgroundJob` and `restart` command permissions. */
export interface QueueHoldReader {
  /** May stop the session's background jobs, and so also release its hold (#3752). */
  canStopJobs: boolean;
  canRestart: boolean;
}

/** What the principal reading a session's hold advice may do to it (#1863). */
export type SessionHoldReader = QueueHoldReader & WorktreeRecoveryReader;

/** Whom the control plane writes a session's hold advice for: an agent credential (#1863) or a
 * person (#1867, #1875), whose readers cover every hold. A reader without `canStopJobs` covers
 * worktree recovery only, and leaves queue-hold advice as the server's copy. */
export type HoldAdviceReader = SessionHoldReader | WorktreeRecoveryReader;

/** The part of `reader` that queue-hold advice is written for, if it covers queue holds. */
export function queueHoldAdviceReader(reader: HoldAdviceReader | undefined): QueueHoldReader | undefined {
  return reader && "canStopJobs" in reader ? reader : undefined;
}

/**
 * Why a session cannot start its next turn although nothing is asking a question (#1650). A hold
 * is not a request: there is nothing to answer, only a condition to clear, so it is reported
 * beside requests rather than as one. Every surface that shows a blocked session — the session
 * itself, its parent's descendant view, and the campaign projection — reads this one shape, and a
 * later runner-side hold adds a kind here rather than a surface of its own.
 */
export type SessionHoldKind = "worktree_recovery" | SessionQueueHoldKind;

/** A resume the control plane owes the session and will deliver once the hold clears. */
export interface HeldSessionResumeView {
  kind: "workflow_decision_resolution";
  /** The resolved workflow decision whose outcome is waiting to be delivered. */
  occurrenceId: string;
  since: number;
}

export interface SessionHoldView {
  kind: SessionHoldKind;
  /** Stable for one incident; a later incident of the same kind has a new identity. */
  holdId: string;
  since: number;
  /** What is held, in one bounded sentence. */
  reason: string;
  /** What clears it, naming the exact tools. */
  recoveryAction: string;
  /** Resumes retained until the hold clears; each is delivered exactly once afterward. */
  heldResumes?: HeldSessionResumeView[];
}

/** The holds a session's own state implies. Pure, so every surface derives them identically.
 * With a `reader`, each recovery action names only what that reader may do (#1863); without one
 * it is the server's copy, which names every action. */
export function sessionHolds(
  session: { worktreeRecovery?: WorktreeRecoveryView | null; queueHold?: SessionQueueHoldView | null },
  heldResumes: HeldSessionResumeView[] = [],
  reader?: HoldAdviceReader,
): SessionHoldView[] {
  const holds: SessionHoldView[] = [];
  const recovery = session.worktreeRecovery;
  if (recovery) {
    holds.push({
      kind: "worktree_recovery",
      holdId: recovery.recoveryId,
      since: recovery.detectedAt,
      // The runner's own bounded account of what failed: a switched branch, a missing path, and so on.
      reason: recovery.detail,
      recoveryAction: worktreeRecoveryAction(recovery, reader),
      ...(heldResumes.length ? { heldResumes } : {}),
    });
  }
  const queueHold = session.queueHold;
  if (queueHold) {
    holds.push({
      kind: queueHold.kind,
      holdId: queueHold.holdId,
      since: queueHold.since,
      reason: queueHoldReason(queueHold),
      recoveryAction: queueHoldRecoveryAction(queueHold, queueHoldAdviceReader(reader)),
      ...(heldResumes.length ? { heldResumes } : {}),
    });
  }
  return holds;
}

/** Whether the requesting principal may run one session command (#1843), and if not, the
 * sentence a surface shows instead of offering it. */
export type SessionCommandPermission = { allowed: true } | { allowed: false; reason: string };

/** Session commands the requesting principal may run, from the same rules their routes enforce
 * (#1843). A Viewer is read-only; stopping one background job belongs to the session owner and
 * its controlling Orchestrator alone (#1780), while an organization owner or admin who merely can
 * see the session may still stop or restart it. */
export interface SessionCommandPermissions {
  /** Owner-only campaign suspension. Absence never proves ownership. */
  pauseCampaign?: SessionCommandPermission;
  /** Owner-only change of an Orchestrator's own campaign allocation. Absence never proves ownership. */
  changeCampaignAllocation?: SessionCommandPermission;
  /** Stop Session. A person meets the same gates at Retry Stop, so the dashboard reads this for
   * it too; no agent credential may call Retry Stop, whatever this says. */
  stop: SessionCommandPermission;
  restart: SessionCommandPermission;
  /** Stop Job on one managed background job. */
  stopBackgroundJob: SessionCommandPermission;
  /** Archive, including Archive and Stop. The following entries are omitted by control planes
   * that predate them; a surface then offers the command as before. */
  archive?: SessionCommandPermission;
  /** Unarchive, and the server-owned Unarchive and Restart. */
  unarchive?: SessionCommandPermission;
  /** Send a prompt from the composer. */
  prompt?: SessionCommandPermission;
  /** Delete an archived session. */
  delete?: SessionCommandPermission;
  /** Stop Turn (#1857). */
  cancelTurn?: SessionCommandPermission;
  /** Steer, edit or cancel a queued message, and resolve a failed or uncertain delivery or a
   * steering attempt (#1857). */
  manageQueue?: SessionCommandPermission;
  /** Rename the session, including regenerating its title (#1857). */
  rename?: SessionCommandPermission;
  /** Change the session's configuration: approvals mode, Plan, model and effort (#1857). */
  configure?: SessionCommandPermission;
  /** Answer a pending question, or approve or deny a pending permission request (#1857). */
  respond?: SessionCommandPermission;
  /** Fork the conversation, including Edit in Fork, a checkpoint handoff and quarantine recovery,
   * which all use the fork route (#1864). */
  fork?: SessionCommandPermission;
  /** Rewind the worktree's files to a turn's checkpoint (#1864). */
  rewind?: SessionCommandPermission;
  /** Add a review finding, change its status, or send findings to the agent (#1864). */
  manageReviewFindings?: SessionCommandPermission;
  /** Create, attach, select or discard one of the session's worktrees (#1864). */
  manageWorktrees?: SessionCommandPermission;
  /** Retry a failed worktree setup, or generate the project's setup file (#1864). */
  worktreeSetup?: SessionCommandPermission;
  /** Run a Git action in the session's working directory: commit, push and open a pull or merge
   * request, stage, unstage or discard changes, and import forge review threads. One route serves
   * every Git action, including the status and diff reads, so this verdict covers them too (#1870). */
  gitActions?: SessionCommandPermission;
  /** v382 (#604): enqueue or merge the session's pull request. Owner and Admin roles only; a
   * session credential never may (agents use the typed `pr_merge` decision). */
  mergePullRequest?: SessionCommandPermission;
}

/** Compact CP-owned follow-up facts. No transcript fetch or lifecycle inference is required. */
export interface SessionAttentionSummary {
  version: 1;
  /** Durable CP ordering fence for shared attention facts, independent of event hydration. */
  revision?: number;
  humanActions: Array<{ requestId: string; rank: number; requestedAt: number }>;
  meaningfulAt: number;
  result: {
    revision: string;
    at: number;
    owner: "human" | "orchestrator";
    /** Later live work overtook this response. Its exact revision remains acknowledgeable. */
    superseded?: true;
  } | null;
  /** The receiving user's acknowledgment. Omitted on unscoped mutation responses; null means
   * this viewer has none. Agent views never carry a human's acknowledgment. */
  acknowledgedRevision?: string | null;
  /** Per-user ordering fence; omitted with the acknowledgment on unscoped responses. */
  acknowledgmentRevision?: number;
}

/** Denormalised session record for the UI (board cards + lists). */
export interface SessionView {
  /** The last proven Agent Control refusal has not yet been followed by authenticated use. */
  agentControlRefused?: boolean;
  /** Immutable review selection captured when this campaign child launched. */
  reviewPolicy?: import("./orchestrator-review-policy.js").SessionReviewPolicySnapshot;
  /** Lightweight list projection. Open the authorized detail endpoint before rendering controls
   * that depend on request bodies, provider capabilities, queues, or campaign inventories. */
  projection?: "summary";
  /** Omitted by older peers. Absence never implies an outstanding result. */
  attention?: SessionAttentionSummary;
  id: string;
  /** Control-plane-attributed creator session. Never accepted from a client or runner snapshot. */
  parentSessionId?: string | null;
  maxChildSessions?: number;
  /** Present on current control planes. Older servers omit it and retain the four-child fallback. */
  liveChildCapacity?: LiveChildCapacity;
  /** Explicit human-owned descendant request delegation. Omitted by older control planes. */
  parentControl?: ParentControlMode;
  /** Independent typed workflow assignments. Legacy modes never imply these grants. */
  parentControlPolicy?: ParentControlPolicy;
  /** Current session role. Omitted by control planes predating v160; use `sessionRole()` to read
   * it so the legacy coupled preset in `permissionMode` still resolves to the Orchestrator role. */
  role?: SessionRole;
  /** The total budget shared by this backing Assistant session and its launched work. */
  assistantThreadBudget?: { threadId: string; limitUsd: number | null };
  /** v226: immutable session kind. Omitted for ordinary sessions and by older control planes. */
  kind?: import("./review-session.js").SessionKind;
  /** v226: present on a review session (#3368): what it reviews and for whom. */
  review?: import("./review-session.js").ReviewSessionLink;
  /** #3369: the review sessions this session requested, summarized. Omitted when it has none. */
  reviewRuns?: import("./review-session.js").ReviewRunsSummary;
  /** v272: the merge-queue watch this session is parked on, or the latest one whose wake is still
   * owed or was lost (#4071). Omitted otherwise and by older control planes. */
  pullRequestWatch?: import("./pull-request-watch.js").PullRequestWatchView;
  /** v298: the `wait_session` and `wait_pull_request` calls in progress on this session, oldest
   * first, each classified Healthy or Stalled by the control plane (#1280, #4249). Omitted when
   * there are none and by older control planes. */
  waits?: import("./session-waits.js").SessionWaitView[];
  /** Submission stays fenced until the runner confirms the committed role. */
  roleConversion?: SessionRoleConversionView;
  /** Resolved campaign behavior and authority snapshot. Present only for Orchestrator sessions
   * created or migrated by a supporting control plane. */
  orchestratorPolicy?: OrchestratorCampaignPolicy;
  /** Current effective campaign state. Omitted by older control planes and non-Orchestrators. */
  orchestratorCampaign?: OrchestratorCampaignProjection;
  /** A Full Control campaign root's status, derived exactly as `orchestratorCampaign.status`, on
   * summary, detail and live rows alike: summaries carry no campaign projection, and a completed
   * campaign's result is informational rather than review work (#2940). Omitted for every other
   * session and by older control planes. */
  fullControlCampaignStatus?: OrchestratorCampaignStatus;
  /** Audience-scoped child-request counts, consistent across summary, detail and live rows.
   * Full campaign inventory remains detail-only. */
  campaignRequests?: { human: number; orchestrator: number; humanRequestTokens?: string[] };
  /** v196 membership of a campaign descendant in its root campaign's work ledger (#2417), filled by
   * the Read API slice. Omitted for non-members and by older control planes. */
  campaignMembership?: CampaignMembershipView;
  /** How a campaign allowance governs this session's cost and tool-call limits. Omitted for a session
   * no allowance governs, in summaries, and by older control planes. */
  campaignAllocation?: import("./campaign-budget.js").SessionCampaignAllocation;
  /** What the principal that received this view may do to the session (#1843). Computed per
   * requester, so it is never stored. Omitted by older control planes and by responses to a
   * mutation; a client then keeps the value it last received, or offers the commands as before. */
  commandPermissions?: SessionCommandPermissions;
  runnerId: string;
  workspaceId: string | null;
  workspaceName: string | null;
  /** CP-owned durable Project assignment. `undefined` is a legacy control plane; `null` is an
   * explicit No Project session. Runner snapshots never own these fields. */
  projectId?: string | null;
  projectName?: string | null;
  projectLocationId?: string | null;
  /** Current transcript audience for explicit Project-sharing consent. Older control planes omit it. */
  audience?: ResourceOwner["kind"];
  /** True only after the control plane has a runner-authoritative cwd for an imported session.
   * Older control planes omit it, so clients must fail closed before offering Location creation. */
  importLocationReady?: boolean;
  agentId: string | null;
  agentName: string | null;
  /** The bound account's id and label. An agent's credential receives neither (#4508): account ids
   * are derived from labels, which are personal data. */
  providerAccountId?: string;
  providerAccountLabel?: string;
  /** #4508: the bound account as the opaque `acct:` reference `get_provider_account_selection`
   * lists, set only in what an agent's credential receives, in place of `providerAccountId`. Older
   * control planes omit it. */
  providerAccountRef?: string;
  /** True when the current binding was chosen by the Machine's opt-in automatic policy. */
  providerAccountAutomaticallySelected?: boolean;
  /** Protocol v334 (#4353): why this session started on its account. Fixed at creation, so a later
   * policy change or usage-limit switch leaves it describing the launch. Names no account. */
  providerAccountSelection?: import("./provider-account-selection.js").ProviderAccountSelectionRecord;
  providerAccountSwitchFailure?: ProviderAccountSwitchFailureView;
  assistantThreadHealth?: import("./assistant-threads.js").AssistantThreadHealth;
  /** (#4138) An approved Location switch waiting for the provider's turn to end, or one that failed
   * and left the session in its previous Location. */
  locationSwitch?: import("./location-switch.js").LocationSwitchStateView;
  /** Protocol v233 (#3240): the lease refusal that stopped the session's last launch. */
  providerHomeRefusal?: ProviderHomeLaunchRefusalView;
  /** Protocol v248 (#3240): the busy provider account a starting session is waiting for. */
  providerHomeWait?: ProviderHomeWaitView;
  /** Protocol v225 (#3239): the provider profile the account binding recorded. Absent for a binding
   * made before the account was adopted, a legacy HOME, and older control planes. */
  providerProfileId?: string;
  title: string;
  titleSource?: SessionTitleSource;
  /** Canonical provider activity timestamp from stable ACP session_info_update; presentation-only. */
  providerUpdatedAt?: string;
  /** Set when the provider conversation is quarantined; ordinary prompts and `/compact` cannot
   * reach it and clients must offer recovery instead. Omitted by pre-v128 control planes. */
  historyQuarantine?: ProviderHistoryQuarantineView;
  /** The provider is parked until this session selects or creates a verified replacement tree. */
  worktreeRecovery?: WorktreeRecoveryView;
  /** A prompt the runner accepted waits behind a handoff barrier (#1651); see `holds`. */
  queueHold?: SessionQueueHoldView;
  /** The runner is relaunching this session in another worktree (#3810). Omitted otherwise, for
   * finished sessions, and by peers that predate v256. */
  worktreeSwitch?: SessionWorktreeSwitchView;
  /** Conditions that keep the next turn from starting, with the step that clears each (#1650).
   * Omitted when there are none, and by control planes that predate it. */
  holds?: SessionHoldView[];
  /** Durable runner-observed Claude background-work lifecycle; absent when not applicable. */
  backgroundWorkState?: BackgroundWorkState;
  /** v240: display-only follow-up facts. Missing on older peers; never retry authority. */
  backgroundFollowUp?: BackgroundFollowUpView | null;
  /** Explicit provider capability boundary. Omitted by pre-v83 control planes. */
  backgroundWorkTracking?: BackgroundWorkTracking;
  /** Durable control-plane delivery stages. Omitted by pre-v82 control planes. */
  backgroundDeliveries?: BackgroundDeliveryView[];
  /** Bounded durable job inventory. Omitted by control planes that predate the panel contract. */
  backgroundJobs?: ManagedBackgroundJobView[];
  /** Whether job history exists. Compact session-list projections omit the inventory itself. */
  backgroundJobsAvailable?: boolean;
  /** True when older managed-job history exists beyond the projected bounded window. */
  backgroundJobsTruncated?: boolean;
  status: SessionStatus;
  /** Exact current admission boundary for a capacity-queued session. */
  capacityWait?: RunnerCapacityBlocker;
  column: BoardColumn;
  useWorktree: boolean;
  worktreePath: string | null;
  /** All runner-linked worktrees attributed to this session. `worktreePath` identifies the one
   * currently targeted by Git, Files, shells, checkpoints, and PR summary actions. */
  worktrees?: SessionWorktreeView[];
  /** Resolved launch placement; absent for sessions created by a pre-v60 control plane. */
  executionTarget?: ExecutionTargetRef;
  /** Protocol-v62 cloud acceptance proof. Absent until the runner's adapter accepts the handoff. */
  executionHandoff?: ExecutionHandoffReceipt;
  archived: boolean;
  /** When the session was archived. Absent while it is not archived, and from older control planes. */
  archivedAt?: number;
  /** Present once archived-history retention pruned this session's transcript. */
  historyPruned?: SessionHistoryPruned;
  /** Durable server-owned stop-and-archive state. While pending, `archived` remains false so the
   * session cannot disappear from ordinary clients before capacity release is confirmed. */
  archiveStatus?: ArchiveStatus;
  /** Structured operation state for clients that support Stop failure recovery. Omitted by older
   * control planes and when no archive follow-up remains attached to the durable Stop intent. */
  archiveOperation?: ArchiveOperationView;
  /** Structured state for every durable Stop intent, including a plain Stop without an archive
   * follow-up. Terminal or absence evidence removes the operation. */
  stopOperation?: StopOperationView;
  createdAt: number;
  updatedAt: number;
  lastEventAt: number | null;
  messageCount: number;
  /** Control-plane-owned generation of the cached event log. Increments whenever the complete
   * timeline is replaced, allowing dashboards to discard cursors from an older generation. */
  eventEpoch?: number;
  /** Short snippet of the latest agent message, for the card preview. */
  preview: string | null;
  pendingApproval: PendingApproval | null;
  /** Effective owners of this session's unresolved requests. Omitted for direct and legacy sessions. */
  pendingRequestOwners?: {
    human: number;
    orchestrator: number;
    /** Exact current ownership keyed by provider request identity. Missing entries fail human-safe. */
    requests?: Array<{
      requestId: string;
      occurrenceId?: string;
      owner: WorkflowDecisionAuthority;
      authorityEvaluation?: CampaignAuthorityEvaluation;
    }>;
  };
  /** Compact exact-owner joins for current pending requests. The full child registry remains
   * paginated; unresolved ids stay present with `resolved: false`. */
  attentionOwners?: ChildSessionAttentionOwner[];
  driver: AgentDriverKind;
  model: string | null;
  /** Provider-resolved model used by the live session; the selected alias remains in `model`. */
  resolvedModel?: string | null;
  effort: string | null;
  /** Selected or provider-reconciled Codex service tier. Null lets the model default apply. */
  serviceTier?: string | null;
  permissionMode: string | null;
  /** Live session-scoped controls (ACP modes/config/commands). Falls back to runner-agent
   * capabilities when absent on pre-v36 sessions. */
  agentCapabilities?: SessionCapabilities;
  /** Accumulated usage across the session's turns. */
  tokensIn: number;
  tokensOut: number;
  /** Stable ACP context occupancy is a current gauge, not an additive per-turn total. */
  contextTokensUsed?: number;
  contextWindow?: number;
  costUsd: number;
  /** Provenance for `costUsd` when the per-model ledger has caught up with the session totals.
   * Omitted by older control planes and while the ledger trails the runner's live counters. */
  costSource?: UsageCostSource;
  /** Completed requests of a running Claude turn that no total includes yet (#3086), with a
   * rate-table cost estimate. Display-only: add it to `tokensIn`/`tokensOut`/`costUsd` to show
   * usage so far. Absent when nothing is pending and from older control planes. */
  liveUsage?: { tokensIn: number; tokensOut: number; costUsd: number };
  /** True for sessions adopted from an external CLI transcript — only these can be reprocessed. */
  adopted: boolean;
  /** Sidebar grouping. Absent ⇒ derive from `workspaceId` (null ⇒ "chat"). */
  threadType?: ThreadType;
  /** Absolute accumulated-cost threshold (USD); null ⇒ unlimited. */
  costBudgetUsd?: number | null;
  /** Fixed allowance window retained while the absolute cost threshold is re-armed. CP-only. */
  costBudgetStepUsd?: number | null;
  /** Absolute distinct-tool-call threshold; null ⇒ unlimited. */
  maxToolCalls?: number | null;
  /** Fixed allowance window retained while the absolute tool threshold is re-armed. CP-only. */
  maxToolCallsStep?: number | null;
  /** Distinct tool calls recorded so far — populated only when `maxToolCalls` is set. */
  toolCallCount?: number;
  /** Ascending cost checkpoints (USD) that park the session once each; null ⇒ none (v105+). */
  costCheckpointsUsd?: number[] | null;
  /** The highest checkpoint the user has approved; checkpoints at or below it never ask again. */
  costCheckpointApprovedUsd?: number | null;
  /** True once the user chose to continue a budgeted session whose usage cannot be priced. */
  costUnpricedAcknowledged?: boolean;
  /** Prompts queued behind the running turn (ephemeral; absent/empty ⇒ nothing queued). */
  queued?: QueuedPromptView[];
  /** The suggested follow-up to the last turn (#5536). Ephemeral: only dashboards of people who can
   * send messages here receive it. It is never stored, exported, shared or sent to an agent. */
  promptSuggestion?: import("./prompt-suggestion.js").PromptSuggestion;
  /** Durable user prompts rendered in the transcript while delivery remains incomplete/terminal. */
  pendingPrompts?: PendingPromptView[];
  /** The runner is temporarily holding the preserved FIFO behind a runtime or control boundary. */
  queueHeld?: boolean;
  /** Ephemeral runner-owned coordinate for the currently dequeued turn. */
  activeTurnId?: string;
  /** Durable control-plane steering attempts, including unresolved and uncertain delivery. */
  steeringAttempts?: SteeringAttemptView[];
  /** Durable manual provider-command receipts. Omitted by pre-v75 control planes. */
  commandInvocations?: SessionCommandInvocationView[];
}

/** Control-plane-owned, per-user inbox visibility and reminder state. This is deliberately
 * orthogonal to session lifecycle and archive state: snoozing never stops or detaches work. */
export type SessionReminderWakePolicy = "until_activity" | "regardless";
export type SessionReminderState = "pending" | "fired";
export type SessionReminderWakeReason =
  | "scheduled"
  | "agent_response"
  | "approval"
  | "question"
  | "failure"
  | "background_job";

interface SessionReminderBaseView {
  reminderId: string;
  sessionId: string;
  originalExpression: string;
  wakePolicy: SessionReminderWakePolicy;
  state: SessionReminderState;
  revision: number;
  createdAt: number;
  updatedAt: number;
  firedAt?: number;
  wakeReason?: SessionReminderWakeReason;
}

export type SessionReminderView = SessionReminderBaseView & (
  | {
    /** Omitted by control planes predating explicit schedule kinds. */
    scheduleKind?: "timed";
    scheduledFor: number;
    timeZone: string;
  }
  | {
    scheduleKind: "someday";
    /** Indefinite reminders deliberately have no fabricated instant or zone. */
    scheduledFor?: never;
    timeZone?: never;
  }
);

/** Exact-owner authoritative reminder state for one session. `null` is a positive observation
 * that the caller has no reminder, rather than an omitted or delayed live update. */
export interface SessionReminderReadResponse {
  reminder: SessionReminderView | null;
}

/** A provider-neutral auxiliary conversation attached to one primary session. The child is a
 * separate session (and therefore has separate transcript, accounting, and worktree state); this
 * relationship deliberately does not confer provider-fork or artifact ancestry. */
export interface SideChatView {
  parentSessionId: string;
  session: SessionView;
  createdAt: number;
}

/**
 * Phase 2: a session as the runner (the box, the source of truth) describes it on register. The
 * control plane hydrates these into its cache. Carries `seq` (the runner's per-session event
 * high-water) so the CP can lazily fetch only the events it's missing via SessionHistoryRequest.
 */
export interface SessionSnapshot {
  id: string;
  campaignBudgetCheckpoint?: import("./campaign-budget.js").CampaignBudgetUsageCheckpoint;
  /** v331 (#4331): the current generation's retirement fence carries no process evidence and no
   * provider of this runner process is still retiring it, so no later runner process can ever lift
   * it. Only the campaign's owner can then release the slot. */
  campaignRetirementHold?: import("./campaign-budget.js").CampaignRetirementHold;
  roleConversionReceipt?: SessionRoleConversionReceipt;
  /** Opaque CP launch identity echoed by runners that accepted a replacement start. */
  controlPlaneLaunchId?: string;
  workspaceId: string | null;
  agentId: string | null;
  providerAccountId?: string;
  providerAccountLabel?: string;
  providerAccountAutomaticallySelected?: boolean;
  /** Three-valued: undefined is an older peer; null explicitly clears an earlier failure. */
  providerAccountSwitchFailure?: ProviderAccountSwitchFailureView | null;
  assistantThreadHealth?: import("./assistant-threads.js").AssistantThreadHealth;
  /** (#4138) Three-valued like the account switch failure: null clears an earlier state. */
  locationSwitch?: import("./location-switch.js").LocationSwitchStateView | null;
  /** Protocol v233 (#3240). Three-valued: undefined is an older peer; null clears an earlier
   * refusal. */
  providerHomeRefusal?: ProviderHomeLaunchRefusalView | null;
  /** Protocol v248 (#3240). Three-valued: undefined is an older peer; null is no wait. */
  providerHomeWait?: ProviderHomeWaitView | null;
  /** Protocol v225 (#3239): the provider profile the session's account binding recorded when it was
   * made. Three-valued: undefined carries no information (an older peer, or a registration snapshot
   * built before version negotiation); null is a binding without a profile (a legacy HOME, or one
   * made before adoption). */
  providerProfileId?: string | null;
  title: string;
  titleSource?: SessionTitleSource;
  providerUpdatedAt?: string;
  /** Set when the provider conversation is quarantined. Runner-authoritative and durable, so a
   * reconnecting control plane never re-offers submission into a poisoned thread.
   *
   * Three-valued on purpose. `undefined` means this snapshot carries no information — a pre-v128
   * peer, or a registration snapshot built before version negotiation — and must never overwrite
   * what the control plane already stored. Explicit `null` is a v126 runner stating there is no
   * quarantine, which is what lets a restart onto a fresh provider conversation clear the guard. */
  historyQuarantine?: ProviderHistoryQuarantineView | null;
  /** Three-valued like historyQuarantine: undefined is an older peer, null explicitly clears. */
  worktreeRecovery?: WorktreeRecoveryView | null;
  /** A prompt the runner accepted but cannot start behind a handoff barrier (#1651). Three-valued
   * like worktreeRecovery: undefined is a pre-v187 peer, null explicitly clears. */
  queueHold?: SessionQueueHoldView | null;
  /** v256: a worktree relaunch in progress (#3810). Three-valued like queueHold: undefined is an
   * older peer, null explicitly clears. */
  worktreeSwitch?: SessionWorktreeSwitchView | null;
  /** Durable runner-observed Claude background-work lifecycle; absent when not applicable. */
  backgroundWorkState?: BackgroundWorkState;
  /** v240: display-only follow-up facts. Missing on older peers; never retry authority. */
  backgroundFollowUp?: BackgroundFollowUpView | null;
  /** Explicit provider capability boundary. Omitted for pre-v83 control planes. */
  backgroundWorkTracking?: BackgroundWorkTracking;
  /** Bounded projection-safe managed-job inventory. Omitted for pre-v82 control planes. */
  backgroundJobs?: ManagedBackgroundJobSnapshot[];
  status: SessionStatus;
  /** Durable runner-owned wait explanation for reconnect hydration. */
  capacityWait?: RunnerCapacityBlocker;
  /** v259; the typed reason a `failed` session's launch failed, for reconnect hydration (#3843). */
  launchFailure?: SessionLaunchFailureCode;
  driver: AgentDriverKind;
  useWorktree: boolean;
  worktreePath: string | null;
  /** Additive requested-worktree inventory. Older runners expose only worktreePath. */
  worktrees?: SessionWorktreeView[];
  executionTarget?: ExecutionTargetRef;
  executionHandoff?: ExecutionHandoffReceipt;
  /** The runner's launch directory (the box is the source of truth). Carries the ad-hoc browsed path
   * for workspace-less sessions so a cold-hydrating control plane can still restart them. */
  workspacePath?: string | null;
  config: SessionConfig;
  /** Provider-resolved model used by the live session; absent on older runners/providers. */
  resolvedModel?: string | null;
  /** Protocol v38: original session-scope overrides (unresolved environment references only).
   * Runner/workspace/agent definitions are re-merged from current operator config on restart. */
  acpSessionContext?: AcpSessionContextConfig;
  /** Live provider controls for this session; absent for native/pre-v36 sessions. */
  agentCapabilities?: SessionCapabilities;
  preview: string | null;
  pendingApproval: PendingApproval | null;
  tokensIn: number;
  tokensOut: number;
  contextTokensUsed?: number;
  contextWindow?: number;
  costUsd: number;
  /** Protocol 219: cumulative usage without a provider-reported cost, per pricing key (#3111).
   * Absent from older runners, from negotiated snapshots to older control planes, and once a
   * session exceeds the key bound; the control plane then prices residuals from flat totals. */
  ratePricedUsage?: import("./rate-priced-usage.js").RatePricedUsageTotal[];
  /** Protocol 219: the last control-plane priced cost this runner applied to `costUsd`, sent with
   * `ratePricedUsage`. Cost growth beyond the control plane's ledger is provider cost unless the
   * ledger fell below this acknowledgement, which already priced some rate-priced usage. */
  acknowledgedCostUsd?: number;
  /** Protocol 450 (#5539): the last price came from a control plane that does not say what suggested
   * follow-ups cost, so `costUsd` and `acknowledgedCostUsd` include the ones it had counted. */
  costIncludesSuggestions?: true;
  /** Protocol 197: SDK-computed cost retains estimate provenance during snapshot catch-up. */
  costIsEstimate?: true;
  /** Protocol 210: acknowledged cumulative adjustment, never inferred from scalar cost. */
  costReconciliationDeltaUsd?: number;
  /** Protocol 199: last acknowledged historical cost correction. */
  costReconciliationRevision?: number;
  /** Protocol 210: scoped correction-chain identity; absent is never an identity match. */
  costReconciliationIdentity?: string;
  costReconciliationRepairId?: string;
  /** True for sessions adopted from an external CLI transcript (gates the reprocess action). */
  adopted?: boolean;
  /** Highest event seq the runner holds for this session (its own monotonic counter). */
  seq: number;
  /** Protocol v54: runner-owned log generation. A reset invalidates every in-flight page chain. */
  historyEpoch?: number;
  createdAt: number;
  updatedAt: number;
}

/** Runner-authoritative Git identity for one session-linked worktree. */
export interface SessionWorktreeView {
  /** Stable runner-local identity used for lifecycle journals and selection. */
  id: string;
  path: string;
  branch: string;
  /** Caller-selected creation ref. Attached and legacy worktrees may omit it. */
  baseRef?: string;
  /** The automatic remote-base check failed, so creation used local HEAD. */
  baseFallback?: "remote_check_failed";
  /**
   * The repository's default branch, as a plain branch name with no remote prefix.
   *
   * Carried so a reader of `baseRef` can tell "branched from the default, as usual" from "branched
   * from somewhere deliberate" without guessing from the branch's NAME. Runners that predate this
   * field, and repositories with no locally known remote HEAD, omit it; consumers must treat it as
   * unknown rather than assuming a default.
   */
  defaultBranch?: string;
  /** Commit resolved from baseRef when this worktree was created. */
  baseCommit?: string;
  source: "legacy" | "created" | "attached";
  /** (#4138) The runner created this worktree on a branch that existed before it, such as one a
   * Location switch recovered. Removing the worktree never deletes or force-removes that branch. */
  branchPreexisted?: boolean;
  /** (#4138) An `attached` worktree that a Location switch found already holding the approved
   * branch, verified as the target Location's repository and held by nothing else on the runner,
   * and continued in place. Only the runner sets it. Like any attached worktree it is never set up,
   * torn down or removed with the session. Unlike one, it gets the protections of a runner-created
   * worktree: on native Linux the managed bubblewrap boundary, and wherever the runner derives them
   * from its managed worktrees, the Git write roots, read-only Git registration, command guard and
   * driver veto. It is also the session's own
   * worktree for hosted review, which proves its registration again first. */
  reusedInPlace?: boolean;
  /** Protocol v141: repository-owned setup lifecycle. Environment values and copied contents are
   * deliberately runner-private; only names, timing, and bounded outcomes cross the wire. */
  setup?: WorktreeSetupState;
  /** Protocol v145: stable runner-owned allocation. Repository configuration cannot override it. */
  portBlock?: WorktreePortBlock;
  /** Protocol v145: content-safe teardown outcome. Exact argv and environment stay runner-local. */
  teardown?: WorktreeTeardownState;
  /** Protocol v146: parser status from the runner's last authoritative checkout inspection.
   * Creation inspects the immutable base; generation inspects the new uncommitted checkout file.
   * Wire absence means unknown, never absent. This status does not mean setup executed. */
  setupConfig?: WorktreeSetupConfigStatus;
  /** Forge change-request linkage. The historic field name is retained on the wire for rolling
   * compatibility; `kind` and `provider` distinguish pull requests from merge requests. */
  pullRequest?: {
    url: string;
    state: "open" | "merged" | "closed";
    /** Forge-verified head OID. Only a merged record may use it as delivery proof. */
    headOid?: string;
    provider?: ForgeProvider;
    kind?: ForgeChangeRequestKind;
    /** v381 (#604): the runner's latest merge-queue observation of an open GitHub pull request,
     * refreshed by its pull request reconciliation. Absent means none observed. */
    mergeQueue?: ForgeMergeQueueFacts;
  };
}

export type WorktreeSetupConfigStatus =
  | { status: "absent" }
  | { status: "valid"; hash: string }
  | { status: "invalid"; error: string };

export type WorktreeSetupStatus = "awaiting_trust" | "declined" | "running" | "completed" | "failed";

export interface WorktreeSetupCopyResult {
  source: string;
  destination: string;
  status: "pending" | "completed" | "failed";
  durationMs?: number;
  error?: string;
}

export interface WorktreeSetupStepResult {
  name: string;
  status: "running" | "completed" | "failed";
  optional: boolean;
  startedAt: number;
  durationMs?: number;
  exitCode?: number;
  signal?: string;
  error?: string;
}

export interface WorktreeSetupState {
  status: WorktreeSetupStatus;
  configHash: string;
  attemptId: string;
  startedAt?: number;
  completedAt?: number;
  environmentKeys: string[];
  copies: WorktreeSetupCopyResult[];
  steps: WorktreeSetupStepResult[];
  error?: string;
}

export interface WorktreePortBlock {
  start: number;
  end: number;
  size: number;
}

export type WorktreeTeardownStatus = "running" | "completed" | "completed_with_failures";

export interface WorktreeTeardownStepResult {
  name: string;
  status: "running" | "completed" | "failed" | "uncertain";
  optional: boolean;
  startedAt: number;
  durationMs?: number;
  exitCode?: number;
  signal?: string;
  error?: string;
  /** Bounded command output retained on the durable cleanup record/receipt. */
  stdout: string;
  stderr: string;
  outputTruncated?: boolean;
}

export interface WorktreeTeardownState {
  status: WorktreeTeardownStatus;
  configHash: string;
  attemptId: string;
  startedAt: number;
  completedAt?: number;
  steps: WorktreeTeardownStepResult[];
}

export type ArtifactKind = "html_preview" | "patch" | "review_report" | "screenshot" | "video" | "test_log" | "verdict";
export const MAX_SESSION_VIDEO_BYTES = 32 * 1024 * 1024;
export type ArtifactEncoding = "utf8" | "base64" | "json";
export type ArtifactMetadataValue = string | number | boolean | null;

export interface ArtifactView {
  artifactId: string;
  sessionId?: string;
  kind: ArtifactKind;
  name: string;
  mimeType: string;
  encoding: ArtifactEncoding;
  sizeBytes: number;
  sha256: string;
  createdBy: GovernanceActor;
  metadata?: Record<string, ArtifactMetadataValue>;
  createdAt: number;
}

export interface Artifact extends ArtifactView {
  data: string;
}

export interface ArtifactPage {
  artifacts: ArtifactView[];
  nextCursor?: string;
}

export interface CreateArtifactRequest {
  sessionId: string;
  kind: ArtifactKind;
  name: string;
  mimeType: string;
  encoding: ArtifactEncoding;
  data: string;
  metadata?: Record<string, ArtifactMetadataValue>;
}

/** Body of POST /api/sessions/:id/artifacts/screenshots. The session comes from the route and the
 * kind and encoding are fixed, so a caller cannot redirect or retype the upload. */
export interface AttachSessionScreenshotRequest {
  name: string;
  mimeType: string;
  /** Base64 of the exact file bytes. */
  data: string;
  metadata?: Record<string, ArtifactMetadataValue>;
}

/** Body of POST /api/sessions/:id/artifacts/videos; the route fixes kind and encoding. */
export type AttachSessionVideoRequest = AttachSessionScreenshotRequest;

/* ========================================================================== */
/* Durable automations                                                        */
/* ========================================================================== */

export type AutomationMisfirePolicy =
  | { kind: "skip" }
  | { kind: "fire_once" }
  | { kind: "catch_up"; maxRuns: number };

export type AutomationRunnerPolicy =
  | { kind: "wait" }
  | { kind: "expire"; afterMinutes: number }
  | { kind: "alternate"; targets: AutomationRunnerTarget[]; expireAfterMinutes?: number };

/** Stable Machine installation identity captured when a saved action is configured. */
export interface SavedHarnessInstallation {
  driver: AgentDriverKind;
  context: AgentContext;
  installationId: string;
}

/** A create-session automation pins its installation under the `agent` key. */
export type AutomationInstallationBindings = Record<string, SavedHarnessInstallation>;

/** Explicit runner-local mappings only. Display-name/path matching is never used to infer that two
 * targets are equivalent. */
export interface AutomationRunnerTarget {
  runnerId: string;
  workspaceId: string;
  /** Exact Project Location for this alternate placement. Omit both for legacy inference. */
  projectId?: string | null;
  projectLocationId?: string | null;
  agentId?: string;
  installationBindings?: AutomationInstallationBindings;
}

/** `wait` retains one due occurrence until the previous execution settles; `skip` records and
 * advances it; `parallel` is available only for actions that create an independent target. */
export type AutomationConcurrencyPolicy = "wait" | "skip" | "parallel";

/** Every unattended execution has finite incremental ceilings. Independent create-session actions
 * use these values; a prompt action keeps the strictest existing, request, or incremental ceiling. */
export interface AutomationLimits {
  maxCostUsd: number;
  maxToolCalls: number;
}

export type AutomationNotificationEvent = "started" | "succeeded" | "failed" | "expired";

export interface AutomationNotificationRouting {
  /** Empty means no out-of-band notification. The scheduler currently routes through Web Push. */
  pushEvents: AutomationNotificationEvent[];
}

/** A fresh campaign per occurrence. The human approves its repository and settings with the
 * schedule; a provider prompt cannot grant or broaden this authority. */
export interface AutomationCampaign {
  controlMode: "custom" | "full_control";
  repository: string;
  tasks: Array<{ key: string; title: string; prompt: string }>;
  fullControl?: Omit<import("./campaign-control-launch.js").FullControlLaunchOverrides, "session">;
}

export type AutomationSessionRequest = Pick<CreateSessionRequest,
  "runnerId" | "workspaceId" | "projectId" | "projectLocationId" | "agentId" | "providerAccountId" |
  "title" | "prompt" | "useWorktree" | "executionTargetId" | "config" | "role" | "orchestrator"> & {
    campaign?: AutomationCampaign;
  };

export type AutomationAction =
  | { kind: "create_session"; request: AutomationSessionRequest; installationBindings?: AutomationInstallationBindings }
  | { kind: "prompt_session"; sessionId: string; request: Omit<PromptRequest, "images"> };

/** Historical schedules whose action was removed are permanently paused. */
export type RetiredAutomationAction = { kind: "retired"; reason: "workflow_removed" };

export const RETIRED_WORKFLOW_AUTOMATION_REASON =
  "This automation is paused because workflow runs were removed. To replace it with a campaign automation, create an automation with the Orchestrator session role.";

export interface AutomationSpec {
  name: string;
  /** Strict five-field minute/hour/day-of-month/month/day-of-week cron expression. */
  cron: string;
  /** IANA timezone interpreted by the control plane, for example `America/Chicago`. */
  timezone: string;
  enabled: boolean;
  misfirePolicy: AutomationMisfirePolicy;
  runnerPolicy: AutomationRunnerPolicy;
  concurrencyPolicy: AutomationConcurrencyPolicy;
  limits: AutomationLimits;
  notifications: AutomationNotificationRouting;
  action: AutomationAction;
}

export interface CreateAutomationRequest extends AutomationSpec {}
export interface UpdateAutomationRequest extends AutomationSpec {}

export interface AutomationSchedule extends Omit<AutomationSpec, "action"> {
  action: AutomationAction | RetiredAutomationAction;
  automationId: string;
  /** Monotonic version incremented for every edit. */
  revision: number;
  nextFireAt?: number;
  lastFiredAt?: number;
  /** Current scheduled occurrence is waiting for target resolution. */
  targetHealth?: { scheduledFor: number; firstSeenAt: number; error: string };
  /**
   * The newest execution's outcome, on `GET /api/automations` only (#2969): its status and when it
   * last changed, never its error text. Absent when the automation has never run, and from control
   * planes that predate it; the automation's own page reads the full history.
   */
  latestExecution?: AutomationLatestExecution;
  createdBy: GovernanceActor;
  createdAt: number;
  updatedAt: number;
}

/** What the Automations list shows of an automation's newest execution (#2969). */
export interface AutomationLatestExecution {
  status: AutomationExecutionStatus;
  /** Its completion, else its start, else its creation: the time the automation page's Last Run shows. */
  at: number;
}

export type AutomationTriggerKind = "webhook" | "chatops";

export type AutomationTriggerSessionSelector = "session_id" | "branch" | "pull_request";

/** Explicit capabilities granted to one signed ingress credential. Absence preserves the legacy
 * event-id-only body contract. Parameter names are identities, not values, and are safe to expose
 * in management/audit views. */
export interface AutomationTriggerDeliveryPolicy {
  allowPrompt: boolean;
  parameterNames: string[];
  missingReferences: "reject" | "use_stored";
  /** Available only when the stored action prompts an existing session. */
  sessionSelectors?: AutomationTriggerSessionSelector[];
}

/** Content-free delivery provenance shared by invocation and execution audit projections. */
export interface AutomationTriggerDeliveryMetadata {
  fields: Array<"prompt" | "parameters" | "target">;
  /** SHA-256 of the delivered prompt bytes. The prompt itself is never projected here. */
  promptSha256?: string;
  parameterNames: string[];
  targetSelector?: AutomationTriggerSessionSelector;
}

export interface AutomationTriggerView {
  triggerId: string;
  automationId: string;
  kind: AutomationTriggerKind;
  name: string;
  generation: number;
  createdBy: GovernanceActor;
  createdAt: number;
  updatedAt: number;
  lastInvokedAt?: number;
  invocationCount: number;
  deliveryPolicy?: AutomationTriggerDeliveryPolicy;
}

export interface CreateAutomationTriggerRequest {
  kind: AutomationTriggerKind;
  name: string;
  deliveryPolicy?: AutomationTriggerDeliveryPolicy;
}

/** The signing secret is returned only on create/rotate and is never included in trigger views. */
export interface AutomationTriggerCredential {
  trigger: AutomationTriggerView;
  secret: string;
}

export type AutomationTriggerInvocationState =
  | "pending"
  | "dispatched"
  | "skipped"
  | "expired"
  | "rejected";

export interface AutomationTriggerInvocationView {
  invocationId: string;
  triggerId: string;
  eventId: string;
  state: AutomationTriggerInvocationState;
  receivedAt: number;
  updatedAt: number;
  executionId?: string;
  delivery?: AutomationTriggerDeliveryMetadata;
}

export interface AutomationTriggerInvocationResult {
  invocation: AutomationTriggerInvocationView;
  duplicate: boolean;
}

export type OutboundEventKind =
  | "session.created"
  | "session.input_required"
  | "session.idle"
  | "session.completed"
  | "session.failed"
  | "session.stopped"
  | "pull_request.opened"
  | "pull_request.merged"
  | "checks.failed"
  | "cost.checkpoint"
  | "cost.budget_exhausted";

/** The content-minimized Assistant transport and receiver share this lifecycle contract. */
export const ASSISTANT_WORK_EVENT_KINDS: readonly OutboundEventKind[] = [
  "session.created", "session.input_required", "session.idle", "session.completed",
  "session.failed", "session.stopped",
];

export type OutboundEventSubscriptionScope =
  | { kind: "project"; projectId: string }
  | { kind: "automation"; automationId: string }
  | { kind: "assistant"; connectionId: string };

export type OutboundEventSubscriptionState = "active" | "paused";

export interface OutboundEventSubscriptionView {
  subscriptionId: string;
  callbackUrl: string;
  /** Owner-visible exact-address policy; never included in event envelopes or journals. */
  privateAddresses?: string[];
  scope: OutboundEventSubscriptionScope;
  eventKinds: OutboundEventKind[];
  includeSessionName: boolean;
  includeQuestionTitle: boolean;
  state: OutboundEventSubscriptionState;
  pauseReason?: string;
  generation: number;
  createdBy: GovernanceActor;
  createdAt: number;
  updatedAt: number;
  lastDeliveredAt?: number;
}

export interface CreateOutboundEventSubscriptionRequest {
  callbackUrl: string;
  scope: OutboundEventSubscriptionScope;
  eventKinds: OutboundEventKind[];
  includeSessionName?: boolean;
  includeQuestionTitle?: boolean;
}

/** The signing secret is returned once on creation or rotation and never appears in read views. */
export interface OutboundEventSubscriptionCredential {
  subscription: OutboundEventSubscriptionView;
  secret: string;
}

export type OutboundEventDeliveryStatus =
  | "pending"
  | "delivering"
  | "retrying"
  | "delivered"
  | "failed"
  | "dropped";

/** Why a delivery's latest attempt did not arrive (#3593). `http_status` pairs with `statusCode`;
 * `address_not_allowed` is the control plane's own refusal of a target; `tls_error` covers the
 * certificate and the handshake; `interrupted` means the attempt ended without a receipt; `canceled`
 * means the control plane gave the delivery up (its subscription was revoked, or it lost authority);
 * `deferred` is a retry the control plane postponed, not a failure. Later control planes may add
 * kinds; readers must tolerate one, and must not take it for a deferral. */
export type OutboundEventFailureKind =
  | "http_status"
  | "connection_refused"
  | "connection_reset"
  | "timed_out"
  | "address_not_found"
  | "address_not_allowed"
  | "tls_error"
  | "interrupted"
  | "canceled"
  | "deferred"
  | "other";

/** Content-free operator receipt. The signed request body and secret are never projected. */
export interface OutboundEventDeliveryView {
  deliveryId: string;
  subscriptionId: string;
  eventId: string;
  kind: OutboundEventKind;
  status: OutboundEventDeliveryStatus;
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
  lastAttemptAt?: number;
  statusCode?: number;
  nextRetryAt?: number;
  error?: string;
  /** Why the latest attempt failed. Absent when nothing failed and while an attempt is in flight, and
   * from control planes and receipts that predate it: only `error` describes those. */
  failureKind?: OutboundEventFailureKind;
}

export interface OutboundEventEnvelope {
  version: "v1";
  assistant?: { controlPlaneId: string; connectionId: string; work: { workId: string; revision: number; attentionRevision: number }[] };
  eventId: string;
  kind: OutboundEventKind;
  occurredAt: number;
  sessionId: string;
  /** Omitted for deliberately unassigned “No Project” sessions. */
  projectId?: string;
  automationId?: string;
  automationExecutionId?: string;
  triggerId?: string;
  triggerInvocationId?: string;
  parameters?: Record<string, string>;
  branch?: string;
  pullRequest?: {
    url: string;
    state: "open" | "merged";
    headOid?: string;
  };
  checks?: {
    failing: number;
    failingNames: string[];
    url?: string;
  };
  cost?: {
    costUsd: number;
    checkpointUsd?: number;
    budgetUsd?: number;
  };
  sessionName?: string;
  questionTitle?: string;
}

/** Exact runner evidence, present only when governance cancelled this execution's work. */
export type AutomationGovernancePause = Pick<GovernanceTrippedMessage,
  "sessionId" | "tripId" | "kind" | "threshold" | "observed" | "commandId">;

export type AutomationExecutionStatus =
  | "dispatching"
  | "running"
  | "succeeded"
  | "failed"
  | "ceiling_paused"
  | "skipped"
  | "expired";

export type AutomationCommandState =
  | "staged"
  | "pending"
  | "sent"
  | "accepted"
  | "started"
  | "completed"
  | "rejected"
  | "uncertain";

export interface AutomationCommandView {
  commandId: string;
  executionId: string;
  ordinal: number;
  runnerId: string;
  sessionId: string;
  kind: "start_session" | "prompt_session";
  state: AutomationCommandState;
  revision: number;
  attemptCount: number;
  lastError?: string;
  /** Command id of the replacement issued after a retryable provider failure. A superseded command
   * is terminal but no longer the execution's verdict; the replacement carries the outcome. */
  supersededBy?: string;
  createdAt: number;
  updatedAt: number;
  lastSentAt?: number;
  acceptedAt?: number;
  startedAt?: number;
  completedAt?: number;
}

/** Why an occurrence was skipped: `concurrency` when an earlier run was still active, `misfire` when
 * its scheduled time had passed. Later control planes may add reasons; readers must tolerate one. */
export type AutomationSkipReason = "concurrency" | "misfire";

export interface AutomationExecution {
  /** Live campaign projection for scheduled Orchestrators; root idleness is not completion. */
  campaignStatus?: OrchestratorCampaignProjection["status"];
  /** Retained even when a signed trigger's private spec snapshot is omitted from the view. */
  campaignSessionId?: string;
  executionId: string;
  automationId: string;
  /** Unique stable key `<automationId>:<scheduledFor>` used to reject duplicate ticks. */
  idempotencyKey: string;
  scheduledFor: number;
  /** Schedule revision and complete secret-free spec captured transactionally at claim time. */
  automationRevision: number;
  specSnapshot?: AutomationSpec;
  actionKind: AutomationSchedule["action"]["kind"];
  status: AutomationExecutionStatus;
  governancePause?: AutomationGovernancePause;
  /** Legacy rows retain the original at-most-once boundary; v53 rows use the durable command
   * outbox and runner receipt journal. `never_sent` rows were skipped or expired when they were
   * claimed, so nothing was ever prepared for a runner (#3595). Skipped and expired rows stored
   * before that value existed keep `legacy_at_most_once` or `receipted_v53`: read their status. */
  deliveryMode?: "legacy_at_most_once" | "receipted_v53" | "never_sent";
  /** Present only on a skipped run, and absent from control planes and rows that predate it. */
  skipReason?: AutomationSkipReason;
  actor: GovernanceActor;
  runnerId?: string;
  sessionId?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  commands?: AutomationCommandView[];
  /** Present only for signed-trigger executions and deliberately excludes delivered content. */
  triggerDelivery?: AutomationTriggerDeliveryMetadata;
}

export type AutomationAuditEventKind =
  | "created"
  | "updated"
  | "metadata_updated"
  | "enabled"
  | "disabled"
  | "deleted"
  | "execution_claimed"
  | "target_unresolved"
  | "execution_status_changed"
  | "command_status_changed"
  | "trigger_created"
  | "trigger_rotated"
  | "trigger_deleted"
  | "trigger_invoked"
  | "misfire_skipped"
  | "concurrency_skipped";

export interface AutomationAuditEvent {
  eventId: number;
  automationId: string;
  executionId?: string;
  kind: AutomationAuditEventKind;
  actor: GovernanceActor;
  detail?: Record<string, ArtifactMetadataValue>;
  createdAt: number;
}

/* ========================================================================== */
/* Runner <-> Control Plane (WebSocket)                                        */
/* ========================================================================== */

/* --- Runner -> Control Plane --- */

export interface RegisterMessage {
  type: "register";
  token: string;
  runner: RunnerMetadata;
  /** The PROTOCOL_VERSION this runner was built against, so the dashboard can flag a runner too
   * old for its features (version-skew badge). Absent ⇒ a pre-v15 runner. */
  protocolVersion?: number;
  /** Session ids the runner still has a live agent process for (reconnect resync). */
  liveSessions?: string[];
  /** Phase 2: full metadata for every session in the box's on-disk store, so any dashboard that
   * connects can hydrate sessions it didn't create. The control plane upserts these. */
  sessionSnapshots?: SessionSnapshot[];
  /** Protocol v225+ (#3239). The provider-profile id of every configured account HOME, at most 32,
   * including accounts this frame hides because the peer's version is not yet known. A v225 control
   * plane lists the grants for exactly these in `registered`, and omits that list when this is
   * absent or invalid. */
  providerProfileIds?: string[];
}

export interface HeartbeatMessage {
  type: "heartbeat";
  runnerId: string;
  ts: number;
}

/** Runner reports a session lifecycle transition. */
export interface SessionStatusMessage {
  type: "session_status";
  sessionId: string;
  status: SessionStatus;
  detail?: string;
  /** v132 exact admission boundary while status is queued; absent clears a prior wait reason. */
  capacityWait?: RunnerCapacityBlocker;
  /** Set once when the runner creates an isolated worktree for the session. */
  worktreePath?: string | null;
  /** Opaque identity of the accepted start_session command that owns this lifecycle. */
  controlPlaneLaunchId?: string;
  /** v218; emitted only after the provider has finished producing usage. */
  campaignBudgetCheckpoint?: import("./campaign-budget.js").CampaignBudgetUsageCheckpoint;
  /** v259; only with status `failed`, when the launch failed for a known reason (#3843). */
  launchFailure?: SessionLaunchFailureCode;
}

export interface StopSessionResultMessage {
  type: "stop_session_result";
  sessionId: string;
  operationId: string;
  /** Added in v89. Identifies the exact durable delivery attempt within the stable operation. */
  deliveryAttemptId?: string;
  accepted: boolean;
  /** Bounded, provider-neutral rejection detail. Present only when accepted is false. */
  error?: string;
}

/** Hash-only binding for one per-session Claude policy-hook credential. The plaintext remains in a
 * protected runner-local file and is never sent over the runner socket or persisted in commands. */
export interface PolicyHookCredentialMessage {
  type: "policy_hook_credential";
  sessionId: string;
  tokenHash: string;
}

/** Cross-transport readiness fence: hooks wait for this binding acknowledgement before HTTP. */
export interface PolicyHookCredentialRegisteredMessage {
  type: "policy_hook_credential_registered";
  sessionId: string;
  tokenHash: string;
  accepted: boolean;
  error?: string;
}

/** Correlated causal append: the control plane waits for this runner-owned history write before
 * returning a terminal PreToolUse response that can release the matching provider tool call. */
export interface RecordPolicyHookDecisionMessage {
  type: "record_policy_hook_decision";
  requestId: string;
  sessionId: string;
  decision: Omit<PolicyHookDecisionEvent, "kind">;
}

export interface PolicyHookDecisionRecordedMessage {
  type: "policy_hook_decision_recorded";
  requestId: string;
  sessionId: string;
  auditId: string;
  accepted: boolean;
  eventSeq?: number;
  error?: string;
}

/** Correlated request for the runner to establish the runner-owned action-arm ordering fence. */
export interface RecordWorkflowActionAdmissionMessage {
  type: "record_workflow_action_admission";
  requestId: string;
  sessionId: string;
  occurrenceId: string;
  commandDigest: string;
  sessionTurnId: string;
}

/** v239 (#3602): before a GitLab `pr_merge` is armed, the child's runner reads GitLab through the
 * session's own `glab` login and checks the exact snapshot against it: the merge request is open at
 * the approved head, the merge method matches whether the project runs merge trains (so a merge
 * never goes around an enabled train), squash fits the project's squash option, a train's
 * source-branch setting matches, and the instance's version has the merge-train API. Read-only. */
export interface GitLabMergePreflightMessage {
  type: "gitlab_merge_preflight";
  requestId: string;
  sessionId: string;
  repository: string;
  pullRequest: number;
  headSha: string;
  mergeMethod: "merge_train" | "merge";
  squash: boolean;
  removeSourceBranch: boolean;
}

/** `refusal` is set when `ok` is false: `stale_head` (the merge request moved, so the approval is
 * stale), `mismatch` (the snapshot does not fit the project or merge request), or `unavailable`
 * (GitLab could not be read, so nothing was proven). `reason` is a fixed sentence, never `glab`
 * output. */
export interface GitLabMergePreflightResultMessage {
  type: "gitlab_merge_preflight_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  refusal?: "stale_head" | "mismatch" | "unavailable";
  reason?: string;
}

/** One issue a merge would close (#3713). `description` is the description's text, with its line in
 * `excerpt`; `linked` is the forge's own list: GitHub's `closingIssuesReferences`, which also covers
 * an issue linked by hand, or GitLab's `closes_issues` (#3762), which also covers the title, the
 * commits and an instance's own closing pattern. Either alone closes the issue. A GitHub issue is
 * `owner/repo#N`; a GitLab issue is `host/group/project#N`, lowercased. */
export interface PullRequestClosure {
  issue: string;
  sources: Array<"description" | "linked">;
  excerpt?: string;
}

export interface PullRequestClosingReferenceCheck {
  checkedAt: number;
  closures: PullRequestClosure[];
}

/** v242 (#3713): before a GitHub `pr_merge` is requested or armed, the child's runner reads the open
 * pull request through the session's own `gh` login: its head, its description and GitHub's closing
 * links. Read-only; the control plane compares the closures with the snapshot's `intendedClosures`. */
export interface GithubMergePreflightMessage {
  type: "github_merge_preflight";
  requestId: string;
  sessionId: string;
  repository: string;
  pullRequest: number;
  headSha: string;
  /** v315 (#4119): also read the head's checks, for a snapshot whose `checksBasis` is `all_reported`. */
  checks?: true;
}

/** v315 (#4119): what GitHub reports for a pull request's head: every check, how many it marks
 * required, and whether its merge state is clean. */
export interface PullRequestChecksRead {
  /** Reported checks GitHub marks required for this pull request. */
  required: number;
  /** Every check reported for the head, at most 100, by name. */
  reported: Array<{ name: string; state: "passed" | "pending" | "failing" }>;
  /** GitHub's `mergeStateStatus` is `CLEAN`. */
  clean: boolean;
}

/** `refusal` is set when `ok` is false: `stale_head` (the pull request is not open at the snapshot's
 * head, so that snapshot cannot merge) or `unavailable` (GitHub could not be read, so nothing was
 * proven). `reason` is a fixed sentence, never `gh` output. */
export interface GithubMergePreflightResultMessage {
  type: "github_merge_preflight_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  refusal?: "stale_head" | "unavailable";
  reason?: string;
  check?: PullRequestClosingReferenceCheck;
  /** v315: present when the request asked for `checks` and the read succeeded. */
  checks?: PullRequestChecksRead;
}

/** v295 (#3762): before a GitLab `pr_merge` is requested or armed, the child's runner reads the open
 * merge request through the session's own `glab` login: its head, its description and GitLab's own
 * `closes_issues` list. Read-only; the control plane compares the closures with the snapshot's
 * `intendedClosures`. */
export interface GitLabMergeClosuresMessage {
  type: "gitlab_merge_closures";
  requestId: string;
  sessionId: string;
  repository: string;
  pullRequest: number;
  headSha: string;
}

/** As `GithubMergePreflightResultMessage`: `stale_head` (the merge request is not open at the
 * snapshot's head) or `unavailable` (GitLab could not be read, so nothing was proven). `reason` is a
 * fixed sentence, never `glab` output. */
export interface GitLabMergeClosuresResultMessage {
  type: "gitlab_merge_closures_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  refusal?: "stale_head" | "unavailable";
  reason?: string;
  check?: PullRequestClosingReferenceCheck;
}

/** Runner-authoritative coordinates for one successfully appended action-arm fence. */
export interface WorkflowActionAdmissionRecordedMessage {
  type: "workflow_action_admission_recorded";
  requestId: string;
  sessionId: string;
  occurrenceId: string;
  accepted: boolean;
  sessionTurnId?: string;
  providerTurnId?: string;
  providerThreadId?: string;
  historyEpoch?: number;
  eventSeq?: number;
  error?: string;
}

/** v323 (#4119): the Location of the issue's repository a closure runs in, when that is not the
 * Orchestrator session's own checkout. Resolved by the control plane, never by an agent. */
export interface GithubIssueClosureLocation {
  workspaceId: string;
  workspacePath: string;
  repository: string;
}

/** Trusted runner inspection or execution of one human-owned closure occurrence. */
export type GithubIssueClosureMessage = {
  type: "github_issue_closure";
  requestId: string;
  sessionId: string;
  location?: GithubIssueClosureLocation;
  /** v412 (#4894): human-owned closure for a standalone Normal session (never an Orchestrator). */
  standalone?: true;
} & (
  | { operation: "inspect"; issue: number; scopeRevision?: number; deliveryPullRequests?: Array<{ number: number; headSha: string }>;
      campaignPullRequests?: number[] | null;
      /** v278 (#4060): also read the issue's epic members into the inspection and its digest. */
      epicMembers?: true;
      /** v412 (#4894): verified Project Location repository for a standalone session. */
      expectedRepository?: string }
  | { operation: "execute"; occurrenceId: string; snapshot: GithubIssueClosureSnapshot;
      /** v360: fresh server-derived campaign context. Null relates every open PR. */
      campaignPullRequests?: number[] | null;
      /** v360: root execution also stops at the forge fence for a final control-plane recheck. */
      prepare?: true;
      /** v412 (#4894): verified Project Location repository for a standalone session. */
      expectedRepository?: string }
  | { operation: "reconcile"; occurrenceId: string; snapshot: GithubIssueClosureSnapshot; consumedAt: number }
  /** v323 (#4119): only with `location`. A Location's runner holds no copy of the campaign's scope,
   * so its `execute` stops at the mutation fence and answers `prepared`. The control plane rechecks
   * the campaign's authority after those forge reads, and this lets the prepared closure go on. */
  | { operation: "commit"; occurrenceId: string }
);

export interface GithubIssueClosureResultMessage {
  deliveryVerificationFailure?: DeliveryVerificationFailure;
  type: "github_issue_closure_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  inspection?: GithubIssueClosureInspection;
  result?: GithubIssueClosureResult;
  /** Only a read of the exact issue state, reason and unique approved comment can prove this. */
  reconciled?: boolean;
  /** v323 (#4119): a Location's `execute` passed every forge check and waits for `commit`. Nothing was written. */
  prepared?: true;
  error?: string;
  /** Classification of an `ok: false` reply (#4059), one of `GITHUB_ISSUE_CLOSURE_FAILURE_REASONS`.
   * Older runners omit it, and the control plane then records `runner_failed`. */
  failure?: GithubIssueClosureRefusalReason;
}

/** Slice 8 of #2417: read the GitHub pull requests a campaign's work items name, on the runner
 * hosting the root campaign session, through that runner's existing `gh` login. Read-only. The
 * control plane bounds `pullRequests` by `CAMPAIGN_FORGE_OBSERVATION.refsPerRequest`. */
export interface CampaignForgeObserveMessage {
  type: "campaign_forge_observe";
  requestId: string;
  /** The root campaign Orchestrator session whose repository context runs `gh`. */
  sessionId: string;
  pullRequests: CampaignPullRequestRef[];
  /** v326 (#4119): the Location of the pull requests' repository whose runner reads them, with its
   * own forge login, when that is not the root's. Resolved by the control plane, never by an agent. */
  location?: GithubIssueClosureLocation;
  /** #3600: this control plane accepts GitLab merge-request observations, so the runner may read
   * host-qualified GitLab refs through `glab`. Without it (an older control plane, which would reject
   * the whole answer), and on an older runner that ignores it, GitLab refs stay `forge_unsupported`. */
  gitlab?: true;
}

/** Why a forge read failed, for the whole request or one pull request. */
export type CampaignForgeObservationFailure = Extract<CampaignObservationUnavailableReason,
  "forge_cli_missing" | "forge_unauthenticated" | "forge_unreachable" | "forge_unsupported" |
  "forge_not_found" | "forge_rate_limited" | "forge_error">;

/** Status data only: never a token, an account, or raw `gh` output. */
export interface CampaignForgeObserveResultMessage {
  type: "campaign_forge_observe_result";
  requestId: string;
  sessionId: string;
  observedAt: number;
  ok: boolean;
  /** Set when `ok` is false: the whole read failed. */
  failure?: CampaignForgeObservationFailure;
  /** Set when `ok` is true, one entry per requested pull request. */
  results?: Array<
    | { ref: CampaignPullRequestRef; ok: true; observation: CampaignForgeChangeRequestObservation }
    | { ref: CampaignPullRequestRef; ok: false; failure: CampaignForgeObservationFailure }
  >;
}

/** Read-only request to prove that an already-armed canonical PR merge command completed and the
 * forge merged the exact approved head. It never invokes or retries the command. */
export interface ReconcileWorkflowActionMessage {
  type: "reconcile_workflow_action";
  requestId: string;
  sessionId: string;
  occurrenceId: string;
  command: string;
  commandDigest: string;
  pullRequestUrl: string;
  expectedHeadSha: string;
  armedAfterEventSeq?: number;
  runnerHistoryEpoch?: number;
  actionProviderThreadId?: string;
  actionProviderTurnId?: string;
}

/** Content-safe proof coordinates from provider-owned history and authoritative forge state. */
export interface WorkflowActionReconciliationResultMessage {
  type: "workflow_action_reconciliation_result";
  requestId: string;
  sessionId: string;
  occurrenceId: string;
  accepted: boolean;
  commandDigest?: string;
  providerThreadId?: string;
  providerTurnId?: string;
  providerAdmissionItemId?: string;
  providerItemId?: string;
  runnerHistoryEpoch?: number;
  armedAfterEventSeq?: number;
  providerReviewEventSeq?: number;
  providerCompletionEventSeq?: number;
  forgeHeadSha?: string;
  error?: string;
}

/** Hash-only binding for one runner-minted, exact-session CLI/MCP credential. The plaintext stays
 * in a protected runner-local file and is never placed in argv or a durable command snapshot. */
export interface AgentControlCredentialMessage {
  type: "agent_control_credential";
  /** v430: a current binding check cannot supersede a different registered launch. */
  recovery?: "reconnect" | "refused";
  sessionId: string;
  tokenHash: string;
}

/** v384 (#4663): the runner minted a fresh thread credential for an Assistant thread's session and
 * holds it in memory only. Only its SHA-256 crosses the wire; the control plane binds it to the
 * thread's Assistant connection with a short expiry, replacing any earlier credential at once. */
export interface AssistantCredentialMessage {
  type: "assistant_credential";
  sessionId: string;
  tokenHash: string;
}

/** Answer to `assistant_credential`. `expiresAt` is set when accepted. */
export interface AssistantCredentialRegisteredMessage {
  type: "assistant_credential_registered";
  sessionId: string;
  tokenHash: string;
  accepted: boolean;
  expiresAt?: number;
  error?: string;
}

/** The thread was archived or its connection revoked: forget the credential and stop the proxy. */
export interface AssistantCredentialRevokedMessage {
  type: "assistant_credential_revoked";
  sessionId: string;
}

/** Secret-free registration acknowledgement used for operational diagnosis and future fencing. */
export interface AgentControlCredentialRegisteredMessage {
  type: "agent_control_credential_registered";
  /** v430: retain an existing binding while a role change temporarily suspends access. */
  retryAfterRoleConversion?: true;
  sessionId: string;
  tokenHash: string;
  accepted: boolean;
  error?: string;
}

/** A live provider changed session-scoped controls/config. The full runner snapshot is
 * authoritative and lets reconnect hydration reuse the exact same persistence path. */
export interface SessionRuntimeUpdatedMessage {
  type: "session_runtime_updated";
  snapshot: SessionSnapshot;
}

/** Protocol v193: a deferred archive retirement reached a terminal safety refusal. */
export interface SessionWorktreeRetirementRefusedMessage {
  refusalId?: string;
  type: "session_worktree_retirement_refused";
  sessionId: string;
  worktreeId: string;
  path: string;
  reason: string;
}

/** A runner-owned threshold cancelled the active turn and is holding its queue. This notice is
 * replay-safe and contains no provider content; the control plane owns the durable decision card. */
export interface GovernanceTrippedMessage {
  type: "governance_tripped";
  sessionId: string;
  /** Runner-process occurrence id. Reconnect replays retain it; a later crossing gets a new id. */
  tripId: string;
  kind: RunnerGuardrailKind;
  threshold: number;
  observed: number;
  /** Additive and optional: the durable command whose active turn crossed this ceiling.
   * Reconnect retains this identity even after that turn settles. Older peers omit/ignore it;
   * turns without a durable command owner must omit it. */
  commandId?: string;
}

/** Runner streams a normalized session event. In Phase 2 the runner owns the per-session `seq`
 * (and `ts`) so its on-disk log and every dashboard's cache agree; older runners omit them and the
 * control plane allocates a seq itself. */
export interface SessionEventMessage {
  type: "session_event";
  sessionId: string;
  payload: SessionEventPayload;
  seq?: number;
  ts?: number;
}

/** Runner replies to a SessionHistoryRequest with that session's event log (from its on-disk store). */
export interface SessionHistoryResultMessage {
  type: "session_history_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  error?: string;
  /** Seq-ordered events the control plane hydrates into its cache. */
  events?: { seq: number; ts: number; payload: SessionEventPayload }[];
}

/** Sent only after a completed, armed organization prune and complete hydration. Coordinates are
 * the runner’s negotiated epoch/sequence, never control-plane event ids. */
export interface TrimSessionHistoryMessage {
  type: "trim_session_history";
  requestId: string;
  sessionId: string;
  logEpoch: number;
  throughSeq: number;
}
export interface TrimSessionHistoryResultMessage {
  type: "trim_session_history_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  trimmed?: boolean;
  /** Explicit confirmation that superseded files were removed. Missing on older runners; retry. */
  cleanupComplete?: boolean;
  /** Bytes successfully unlinked from superseded files, excluding new-file allocations. */
  bytesRemoved?: number;
  error?: string;
}

export type SessionHistoryPageErrorCode =
  | "history_epoch_changed"
  | "history_cursor_invalid"
  | "history_corrupt"
  | "history_event_too_large";

/** Protocol-v54 bounded history result. `throughSeq` and `logEpoch` freeze one continuation chain,
 * so concurrent appends wait for the next chain and a reset can never mix two log generations. */
export interface SessionHistoryPageResultMessage {
  type: "session_history_page_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  error?: string;
  code?: SessionHistoryPageErrorCode;
  events?: { seq: number; ts: number; payload: SessionEventPayload }[];
  page?: {
    logEpoch: number;
    throughSeq: number;
    nextAfterSeq: number;
    hasMore: boolean;
    /** v213 opening reads only; identifies the authoritative semantic prompt. */
    turnStartSeq?: number;
  };
}

/** Runner's reply to a ReprocessSessionMessage: it re-read the original transcript with the current
 * parser and REPLACED the session's event log. The CP invalidates its cache and re-hydrates. */
export interface ReprocessSessionResultMessage {
  type: "reprocess_session_result";
  requestId: string;
  sessionId: string;
  ok: boolean;
  error?: string;
  /** Refreshed snapshot (new seq high-water + preview) for the CP to update its cached row. */
  snapshot?: SessionSnapshot;
  /** The freshly re-parsed event log (seq-ordered) — the CP replaces its cache with this. */
  events?: { seq: number; ts: number; payload: SessionEventPayload }[];
  eventCount?: number;
}

/** Runner reports OS process status for a session's agent. */
export interface ProcessStatusMessage {
  type: "process_status";
  sessionId: string;
  processStatus: "starting" | "running" | "exited" | "error";
  pid?: number;
  exitCode?: number | null;
  message?: string;
}

/** Runner pushes a fresh discovery result (e.g. after a rediscover) without re-registering. */
export interface AgentsUpdatedMessage {
  type: "agents_updated";
  runnerId: string;
  agents: AgentDefinition[];
  providerAccounts?: ProviderAccountDefinition[];
  /** Editors found by the same discovery pass (absent on pre-v22 runners). */
  editors?: EditorInfo[];
  /** Protocol v176: target-local harness probes refreshed without replacing the target template. */
  executionTargets?: ExecutionTargetDefinition[];
  /** #3369: the review-session capability, which depends on discovered agents. A registration made
   * before discovery advertised it stale; each discovery pass replaces it (null: none). Older
   * control planes ignore it. */
  reviewSession?: import("./review-session.js").ReviewSessionCapability | null;
}

/** Authoritative replacement of one runner's active/recent provider-login cards. */
export interface ProviderLoginsUpdatedMessage {
  type: "provider_logins_updated";
  runnerId: string;
  logins: ProviderLoginView[];
}

export interface ProviderLoginResultMessage {
  type: "provider_login_result";
  requestId: string;
  action: "start" | "submit_code" | "cancel";
  ok: boolean;
  login?: ProviderLoginView;
  error?: string;
  /** v362: optional path-free start failure observation. Older peers omit/ignore it. */
  directoryDiagnostic?: ManagedProfileDirectoryDiagnostic;
}

export interface RemoveProviderAccountResultMessage {
  type: "remove_provider_account_result";
  requestId: string;
  ok: boolean;
  /** True when the credential home was kept because a session on this Machine still uses it. */
  credentialsRetained?: boolean;
  error?: string;
}

/** Authoritative live capacity/queue accounting after registration and every admission change. */
export interface RunnerCapacityStatusMessage {
  type: "runner_capacity_status";
  status: RunnerCapacityState;
}

/** Event-driven or initial account-level provider usage update. The control plane validates the
 * runner binding and persists only this normalized, secret-free shape. */
export interface SubscriptionUsageUpdatedMessage {
  type: "subscription_usage_updated";
  snapshot: SubscriptionUsageSnapshot;
}

/** Authoritative replacement of one runner's complete provider-source inventory. */
export interface SubscriptionUsageInventoryMessage {
  type: "subscription_usage_inventory";
  runnerId: string;
  snapshots: SubscriptionUsageSnapshot[];
}

/** Correlated completion of one bounded, no-turn refresh request. */
export interface SubscriptionUsageRefreshResultMessage {
  type: "subscription_usage_refresh_result";
  requestId: string;
  ok: boolean;
  snapshots?: SubscriptionUsageSnapshot[];
  error?: string;
}

/** Runner reports the current queue of prompts waiting behind a session's running turn (ephemeral,
 * relayed to dashboards — never persisted). Sent whenever the queue changes (enqueue/dequeue/cancel);
 * an empty list means the queue drained. */
export interface SessionQueueMessage {
  type: "session_queue";
  sessionId: string;
  queue: QueuedPromptView[];
  /** Additive v71 marker; absence means the queue is not held (or the runner predates the marker). */
  held?: boolean;
  /** Additive v72 runner-assigned coordinate for the dequeued turn, when one is active. */
  activeTurnId?: string;
}

/** v447 (#5536): a session's current suggested follow-up, or null once it no longer applies. It is
 * ephemeral like the queue: replaced as a whole, sent again after a reconnect, never persisted. */
export interface SessionPromptSuggestionMessage {
  type: "session_prompt_suggestion";
  sessionId: string;
  suggestion: import("./prompt-suggestion.js").PromptSuggestion | null;
}

/** v450 (#5539): the session's last turn succeeded, and its runner is ready to ask the provider for a
 * suggested follow-up. The control plane answers with `request_prompt_suggestion` when the person's
 * setting, every budget and the session's child sessions allow it, at once or once they do. */
export interface PromptSuggestionReadyMessage {
  type: "prompt_suggestion_ready";
  sessionId: string;
  turnId: string;
  /** The turn started by itself, so a working child session holds the request back. */
  automatic: boolean;
}

/** v450 (#5539): make the one suggestion request `prompt_suggestion_ready` offered for this turn. A
 * runner that has moved on ignores it. */
export interface RequestPromptSuggestionMessage {
  type: "request_prompt_suggestion";
  sessionId: string;
  turnId: string;
}

export type InterruptTurnResultReason =
  | "applied"
  | "session_not_found"
  | "turn_not_running"
  | "already_requested"
  | "stale_turn"
  | "cancel_failed";

/** Correlated v72 acknowledgement that the runner applied (or rejected) an interrupt request. */
export interface InterruptTurnResultMessage {
  type: "interrupt_turn_result";
  requestId: string;
  sessionId: string;
  applied: boolean;
  reason: InterruptTurnResultReason;
}

/** Why a runner could not stop a background job (#1780). `session_not_found`: the runner has no
 * such session. `unsupported`: the session's harness cannot end a single job. `in_progress`:
 * other background work of the session is being ended right now. `no_live_process`: no live
 * provider process owns the job (the session is not running, or its process exited). `not_owned`:
 * the live process did not launch the job. `provider_rejected`: the provider refused the request.
 * `unconfirmed`: the provider gave no proof in time that the job ended, so it is left running; if
 * the provider later reports that it ended, the job is recorded then as killed at the actor's
 * request (#1849). */
export type StopBackgroundJobRefusal =
  | "session_not_found"
  | "unsupported"
  | "in_progress"
  | "no_live_process"
  | "not_owned"
  | "provider_rejected"
  | "unconfirmed";

/** `already_terminal` reports a job that had already ended, whether before the request or on its
 * own while the stop was in flight; nothing was changed. */
export type StopBackgroundJobOutcome = "stopped" | "already_terminal" | "unknown_job" | "refused";

/** Correlated v190 answer to `stop_background_job`. */
export interface StopBackgroundJobResultMessage {
  type: "stop_background_job_result";
  requestId: string;
  sessionId: string;
  jobId: string;
  outcome: StopBackgroundJobOutcome;
  /** Present exactly when `outcome` is `refused`. */
  reason?: StopBackgroundJobRefusal;
  /** The job's terminal status for `stopped` (always `killed`) and `already_terminal`. */
  terminalStatus?: "completed" | "failed" | "killed";
}

/** Why a runner could not release a queue hold (#3752). `session_not_found`: the runner has no
 * such session. `no_hold`: nothing is held any more. `hold_changed`: the session is held, but not by
 * the hold the requester saw (it cleared and a new one formed), so nothing was ended. `unsupported`:
 * the session's harness cannot end its background work. `turn_active`: a turn started meanwhile and
 * may be consuming the work. `in_progress`: the session's background work is being ended right now.
 * `no_live_process`: no live provider process owns the work, so only its orphan recovery or a
 * restart clears the hold. `nothing_to_end`: the live provider reported no unfinished work. */
export type ReleaseQueueHoldRefusal =
  | "session_not_found"
  | "no_hold"
  | "hold_changed"
  | "unsupported"
  | "turn_active"
  | "in_progress"
  | "no_live_process"
  | "nothing_to_end";

export interface RunSessionNowMessage {
  type: "run_session_now";
  requestId: string;
  sessionId: string;
  waitId: string;
}

export interface RunSessionNowResultMessage extends Omit<RunSessionNowMessage, "type"> {
  type: "run_session_now_result";
  admitted: boolean;
}

/** Correlated v247 answer to `release_queue_hold`. */
export interface ReleaseQueueHoldResultMessage {
  type: "release_queue_hold_result";
  requestId: string;
  sessionId: string;
  holdId: string;
  outcome: "released" | "refused";
  /** Present exactly when `outcome` is `refused`. */
  reason?: ReleaseQueueHoldRefusal;
  /** For `released`, the jobs recorded as killed at the actor's request. */
  jobIds?: string[];
}

/** Correlated runner disposition for a v73 steering request. */
export interface SteerSessionResultMessage {
  type: "steer_session_result";
  requestId: string;
  submissionId: string;
  sessionId: string;
  /** Echo of the runner-owned active-turn coordinate supplied by the control plane. */
  turnId: string;
  disposition: SteerDisposition;
  reason: SteerResultReason;
  queuedPromptId?: string;
  providerTurnId?: string;
  message?: string;
}

/** Correlated acknowledgement for an explicit user resolution of uncertain steering delivery. */
export interface ResolveSteeringAttemptResultMessage {
  type: "resolve_steering_attempt_result";
  requestId: string;
  sessionId: string;
  submissionId: string;
  action: "queue_again" | "dismiss";
  applied: boolean;
  reason?: string;
  queuedPromptId?: string;
}

export interface ReadQueuedPromptResultMessage {
  type: "read_queued_prompt_result";
  requestId: string;
  sessionId: string;
  promptId: string;
  ok: boolean;
  prompt?: QueuedPromptDraft;
  reason?: QueuedPromptEditFailureReason;
  error?: string;
}

export interface EditQueuedPromptResultMessage {
  type: "edit_queued_prompt_result";
  requestId: string;
  submissionId: string;
  sessionId: string;
  promptId: string;
  applied: boolean;
  prompt?: QueuedPromptDraft;
  reason?: QueuedPromptEditFailureReason;
  error?: string;
}

export type DriverTelemetryMetric = "launch" | "resume" | "approval" | "crash" | "fallback";
export type DriverTelemetryOutcome = "success" | "failure" | "allowed" | "denied" | "cancelled" | "observed";
export type DriverTelemetryReason =
  | "fresh"
  | "process_restart"
  | "app_server_exit"
  | "agent_exit"
  | "explicit_exec"
  | "compatibility_exec";

/** Content-free operational observation. No session id, prompt, tool input, path, env, or auth. */
export interface DriverTelemetryMessage {
  type: "driver_telemetry";
  metric: DriverTelemetryMetric;
  driver: AgentDriverKind;
  version?: string;
  context: "native" | "wsl";
  outcome: DriverTelemetryOutcome;
  durationMs?: number;
  reason?: DriverTelemetryReason;
}

export type SessionNamingRunnerErrorCode =
  | "session_unavailable"
  | "account_unavailable"
  | "runner_outdated"
  | "harness_unavailable"
  | "model_unavailable"
  | "provider_unsupported"
  | "rate_limited"
  | "timed_out"
  | "provider_failed"
  | "invalid_result";

/** Classify why an advertised agent cannot execute Session Naming without conflating a missing
 * harness capability with authentication or billing-account drift. */
export function sessionNamingAgentFailureCode(
  agent: AgentDefinition | undefined,
): "harness_unavailable" | "account_unavailable" | null {
  if (!agent || agent.available !== true) return "harness_unavailable";
  if (agent.authStatus !== "authenticated") return "account_unavailable";
  const driver = agent.driver ?? "acp";
  if (driver === "codex" || driver === "codex-app-server") {
    return agent.codexAppServer?.status === "supported" && agent.codexAppServer.sessionNaming === true
      ? null
      : "harness_unavailable";
  }
  if (driver === "claude-code") {
    if (agent.claudeCode?.status !== "ready" || agent.claudeCode.sessionNaming !== true) {
      return "harness_unavailable";
    }
    return agent.claudeCode.auth.status === "authenticated" ? null : "account_unavailable";
  }
  return "harness_unavailable";
}

/** Why an advertised agent cannot host a tool-less Decision call, or null when it can. A missing
 * capability is a non-transient failure, never a silent pass (#4101). */
export function decisionAgentFailureClass(
  agent: AgentDefinition | undefined,
): "harness_unavailable" | "authentication" | null {
  if (!agent || agent.available !== true) return "harness_unavailable";
  const driver = agent.driver ?? "acp";
  if (driver === "codex-app-server") {
    if (agent.codexAppServer?.status !== "supported" || agent.codexAppServer.decisionCalls !== true) {
      return "harness_unavailable";
    }
    return agent.authStatus === "authenticated" ? null : "authentication";
  }
  if (driver === "claude-code") {
    if (agent.claudeCode?.status === "unauthenticated") return "authentication";
    if (agent.claudeCode?.status !== "ready" || agent.claudeCode.decisionCalls !== true) return "harness_unavailable";
    return agent.authStatus === "authenticated" && agent.claudeCode.auth.status === "authenticated"
      ? null
      : "authentication";
  }
  return "harness_unavailable";
}

export type SessionNamingRunnerFailurePhase =
  | "preflight"
  | "isolation"
  | "initialization"
  | "thread_start"
  | "turn_start"
  | "generation"
  | "output_validation";

/** One tool-less Decision attempt's answer. `outputText` is the provider's structured output as
 * JSON text; the control plane parses and validates it strictly against the kind's schema. */
/**
 * What one Decision attempt reported that can change its rate (#4368). Either field may be absent,
 * and a model whose rate depends on a missing one stays unpriced: neither is ever assumed.
 */
export interface DecisionPricingContext {
  /** The provider's own name for the tier that served the attempt. */
  serviceTier?: string;
  /** The smallest and largest input of any one provider request in the attempt. A rate threshold
   * applies per request, so a total across requests only bounds it: `min` 0 when the provider did
   * not report each request. */
  requestInputTokens?: { min: number; max: number };
}

export interface RunDecisionResultMessage {
  type: "run_decision_result";
  requestId: string;
  ok: boolean;
  outputText?: string;
  provider?: SessionNamingAccountBoundary["provider"];
  billingSource?: SessionNamingAccountBoundary["billingSource"];
  /** The model the provider reported answering; absent when it named none. */
  model?: string;
  /** Present whenever the provider reported usage, including on a failed attempt. */
  usage?: Omit<DecisionUsageView, "costUsd">;
  /** Absent from older runners, whose attempts on a request-rated model stay unpriced. */
  pricing?: DecisionPricingContext;
  errorClass?: DecisionErrorClass;
  /** A provider Retry-After, in milliseconds, when it reported one. */
  retryAfterMs?: number;
  phase?: SessionNamingRunnerFailurePhase;
}

/** Bounded runner-hosted title result. Provider output, diagnostics, paths, and identities stay local. */
export interface GenerateSessionTitleResultMessage {
  type: "generate_session_title_result";
  requestId: string;
  ok: boolean;
  title?: string;
  provider?: "codex" | "claude" | "custom";
  billingSource?: SessionNamingAccountBoundary["billingSource"];
  code?: SessionNamingRunnerErrorCode;
  /** Content-free stage at which a failed request stopped. */
  phase?: SessionNamingRunnerFailurePhase;
}

export type SessionNamingCustomModelOperation = "configure" | "delete_api_key" | "test";
export type SessionNamingCustomModelErrorCode =
  | "invalid_configuration"
  | "authentication_failed"
  | "endpoint_failed"
  | "timed_out"
  | "rate_limited"
  | "unavailable";

/** Correlated, secret-free acknowledgement for provisioning, deletion, and connection testing. */
export interface SessionNamingCustomModelResultMessage {
  type: "session_naming_custom_model_result";
  requestId: string;
  operation: SessionNamingCustomModelOperation;
  ok: boolean;
  status?: {
    configured: boolean;
    apiKeyConfigured: boolean;
    configDigest?: string;
  };
  code?: SessionNamingCustomModelErrorCode;
}

export interface RunnerProcessingBarrierMessage {
  type: "runner_processing_barrier";
  barrierId: number;
}
export interface RunnerProcessingAckMessage {
  type: "runner_processing_ack";
  barrierId: number;
}

export type RunnerToControlPlane =
  | { type: "session_answer_received"; sessionId: string; occurrenceId: string }
  | { type: "provider_baseline_authorization"; requestId: string; sessionId: string; recoveryRequestId: string; optionId: string; ownerUserId: string }
  | RunnerProcessingBarrierMessage
  // Ephemeral reply to one live request. An absent answer blocks interruption.
  | { type: "ssh_work_result"; requestId: string; active: boolean }
  | AssistantCredentialMessage
  | { type: "media_review_stop_acknowledged"; receipt: import("./media-active-stop.js").MediaActiveStopAcknowledgement }
  | { type: "media_review_never_dispatched"; receipt: import("./media-dispatch-fence.js").MediaNeverDispatchedFence;
      /** Outside the fence digest. `host_busy` alone lets the owner requeue a fresh identity. */
      reason?: "host_busy" }
  | { type: "media_review_dispatch_receipt"; receipt: import("./paced-video-review-windows.js").MediaReviewDispatchReceipt }
  | { type: "media_review_finished"; result: import("./paced-video-review-windows.js").MediaReviewFinished }
  | import("./campaign-control-launch.js").CampaignLaunchInspectionResult
  | import("./campaign-review-job.js").CampaignReviewJobUpdate
  | import("./session-review-job.js").SessionReviewJobUpdate
  | import("./review-session.js").ReviewSessionUpdate
  | import("./pull-request-watch.js").PullRequestWatchUpdate
  | RegisterMessage
  | HeartbeatMessage
  | SessionStatusMessage
  | StopSessionResultMessage
  /** v455. All saved policy and hook receipts precede recovery of the session inventory. */
  | { type: "background_policy_replay_complete" }
  | { type: "disconnected_policy_decision"; decision: DisconnectedPolicyDecision; waiting?: true }
  | PolicyHookCredentialMessage
  | PolicyHookDecisionRecordedMessage
  | WorkflowActionAdmissionRecordedMessage
  | GitLabMergePreflightResultMessage
  | GithubMergePreflightResultMessage
  | GitLabMergeClosuresResultMessage
  | import("./forge-decision-action.js").ForgeDecisionActionResultMessage
  | import("./campaign-command.js").CampaignCommandResultMessage
  | import("./merge-closure-watch.js").MergeClosureWatchResultMessage
  | WorkflowActionReconciliationResultMessage
  | GithubIssueClosureResultMessage
  | import("./remote-administration.js").AdministrationReply
  | CampaignIssueScopeResultMessage
  | CampaignForgeObserveResultMessage
  | AgentControlCredentialMessage
  | SessionRuntimeUpdatedMessage
  | SessionWorktreeRetirementRefusedMessage
  | GovernanceTrippedMessage
  | SessionEventMessage
  | SessionHistoryResultMessage
  | SessionHistoryPageResultMessage
  | TrimSessionHistoryResultMessage
  | ReprocessSessionResultMessage
  | ListExternalSessionsResultMessage
  | AdoptSessionResultMessage
  | ListDirectoryResultMessage
  | ListSessionFilesResultMessage
  | ReadSessionFileResultMessage
  | SearchWorkspaceReferencesResultMessage
  | CreateWorkspaceReferenceResultMessage
  | ShellOpenResultMessage
  | ShellOutputMessage
  | ShellExitMessage
  | ShellSnapshotMessage
  | ShellInventoryCompleteMessage
  | ProcessStatusMessage
  | HarnessUpdateResultMessage
  | { type: "idle_harness_update_ready"; requestId: string }
  | AgentsUpdatedMessage
  | ProviderLoginsUpdatedMessage
  | ProviderLoginResultMessage
  | import("./antigravity-setup.js").AntigravitySetupUpdatedMessage
  | import("./antigravity-setup.js").AntigravitySetupResultMessage
  | RemoveProviderAccountResultMessage
  | import("./workspace-removal.js").RemoveWorkspaceResultMessage
  | AdoptProviderProfileResultMessage
  | ImportProviderCredentialResultMessage
  | RevokeProviderProfileGrantResultMessage
  | InspectProviderHomeLeaseResultMessage
  | RecoverProviderHomeLeaseResultMessage
  | RunnerCapacityStatusMessage
  | SubscriptionUsageUpdatedMessage
  | SubscriptionUsageInventoryMessage
  | SubscriptionUsageRefreshResultMessage
  | SessionQueueMessage
  | SessionPromptSuggestionMessage
  | PromptSuggestionReadyMessage
  | InterruptTurnResultMessage
  | StopBackgroundJobResultMessage
  | ReleaseQueueHoldResultMessage
  | RunSessionNowResultMessage
  | SteerSessionResultMessage
  | ResolveSteeringAttemptResultMessage
  | ReadQueuedPromptResultMessage
  | EditQueuedPromptResultMessage
  | SessionCommandInvocationResultMessage
  | SessionCommandInvocationUpdateMessage
  | DriverTelemetryMessage
  | GenerateSessionTitleResultMessage
  | SessionNamingCustomModelResultMessage
  | RunDecisionResultMessage
  | GitActionResultMessage
  | RewindResultMessage
  | ForkResultMessage
  | SessionWorktreeProgressMessage
  | SessionWorktreeResultMessage
  | WorkspaceWorktreeSetupResultMessage
  | LogoutAgentResultMessage
  | AssistantHarnessReadinessResult
  | SwitchSessionProviderAccountResultMessage
  | import("./location-switch.js").SessionLocationSwitchResultMessage
  | import("./location-switch.js").RegisteredLocationSwitchLookupMessage
  | SessionRoleResultMessage
  | InspectProviderAuthenticationResultMessage
  | SelectProviderAuthenticationAccountResultMessage
  | AcpRegistryApprovalResultMessage
  | SkillsStateMessage
  | SkillSnapshotResultMessage
  | SkillAdoptionResultMessage
  | SkillAdoptionRecoveryResultMessage
  | SkillDriftResultMessage
  | SkillKeptAsideResultMessage
  | SkillsSyncNeedMessage
  | DurableSessionCommandResultMessage
  | DurableSessionCommandUpdateMessage
  | HostActionResultMessage;

/* --- Control Plane -> Runner --- */

/** Current Hub pending authority only; no cross-process clock epoch or persistence receipt. */
export interface PendingSkillReportRequest {
  requestId: string;
  /** Positive remaining monotonic admission lifetime, at most 30000ms at server projection. */
  remainingMs: number;
}

/** A complete replacement for one session, issued by its control plane only. */
export interface BackgroundApprovalSnapshot {
  sessionId: string;
  campaign: boolean;
  policies: GovernancePolicy[];
}

/** No command, answer, credential, or raw tool input travels in a replay receipt. */
export interface DisconnectedPolicyDecision {
  id: string;
  sessionId: string;
  requestId: string;
  kind: "permission" | "policy_hook";
  policyId: string;
  outcome: "allowed" | "denied" | "asked" | "timed_out";
  timestamp: number;
  toolName?: string;
  fingerprint?: string;
  expiresAt?: number;
}

export interface RegisteredMessage {
  /** Only the control plane that owns this background SSH service enables catch-up. */
  backgroundSessionCatchUp?: true;
  backgroundApprovalSnapshots?: BackgroundApprovalSnapshot[];
  type: "registered";
  ok: true;
  serverTime: number;
  heartbeatIntervalMs: number;
  /** The control-plane protocol version. Absent means a pre-negotiation control plane. */
  protocolVersion?: number;
  /** v366: control-plane-known root Orchestrators on this runner, never provider-asserted roles. */
  rootOrchestratorSessionIds?: string[];
  /** Present once an administrator has made the control plane authoritative for this Machine. */
  runnerCapacity?: RunnerCapacityConfiguration;
  /** Present once the Machine has a persisted automatic account-switch preference. */
  automaticAccountSwitching?: RunnerAutomaticAccountSwitchConfiguration;
  /** v325; omission preserves Strict. */
  reviewerSecurity?: RunnerReviewerSecurityConfiguration;
  /** Complete Machine choices, including unavailable installations. Protocol v177+. */
  harnessInstallationChoices?: HarnessInstallationChoice[];
  /** Protocol v209+. At most 64 pending admissions, scoped to this authenticated runner.
   * Resume requires a retained local ticket; omission/empty clears old connection candidates. */
  pendingSkillRequests?: PendingSkillReportRequest[];
  /** Protocol v225+. The complete set of this control plane's provider-profile grants, in this
   * runner's scope, for the profiles this runner reports: every active grant for a profile id it
   * reported (`RegisterMessage.providerProfileIds` or its accounts) and every pending grant recorded
   * for this runner's accounts; at most 64. Absent never means "none": the control plane omits the
   * list rather than send a partial one, and a runner removes a grant from a profile marker only
   * when a present list omits it and the marker's profile id is one the answered register frame's
   * `providerProfileIds` reported. */
  providerProfileGrants?: ProviderProfileGrantView[];
}

export interface ConfigureHarnessInstallationChoicesMessage {
  type: "configure_harness_installation_choices";
  /** Complete replacement; an empty array removes all choices. Protocol v177+. */
  choices: HarnessInstallationChoice[];
}

export interface RegisterRejectedMessage {
  type: "register_rejected";
  /** Only for a deleted background machine presenting its own retired credential. */
  removedBy?: string;
  reason: string;
}

/** Everything the runner needs to launch an agent session locally. */
export interface SessionLaunchSpec {
  /** v276 (#4074): this Session is a delegated image evidence reviewer. The runner launches it with
   * only its two review tools, and refuses the marker for a harness it cannot restrict that way. */
  uiEvidenceReviewer?: { reviewId: string };
  /** Private prepared media marker. Generic start/restart must refuse it, even on mixed peers.
   * The dedicated dispatcher additionally needs the complete immutable grant and namespace. */
  mediaReviewPurpose?: { rootSessionId: string; childSessionId: string; admissionId: string;
    occurrenceId: string; evidenceId: string; generation: string;
    operatorValidation?: import("./paced-video-review.js").OperatorVideoValidationPurpose };
  /** Server-owned accounting lifecycle; never part of user session configuration. */
  campaignBudgetDispatch?: import("./campaign-budget.js").CampaignBudgetDispatch;
  /** Server-owned v417 launch marker for a native Google Antigravity Full Control worker. */
  antigravityFullControlChild?: true;
  artifactUploads?: ArtifactUploadPreference;
  agentQuestions?: AgentQuestionPreference;
  /** v447 (#5536): whether this session may have suggested follow-ups. */
  promptSuggestions?: boolean;
  projectMemory?: SessionProjectMemory;
  /** Protocol v334 (#4353): why the control plane chose `providerAccountId`. Never names an account. */
  providerAccountSelection?: import("./provider-account-selection.js").ProviderAccountSelectionRecord;
  sessionId: string;
  /** Opaque identity used to prove that an ambiguous replacement start reached the runner. */
  controlPlaneLaunchId?: string;
  /** Protocol v248 (#3240): when this launch finds the provider HOME busy, wait for its lease
   * instead of failing. Sent only to a v248+ runner. */
  waitForProviderHome?: boolean;
  workspaceId: string | null;
  workspacePath: string;
  agentId: string;
  providerAccountId?: string;
  providerAccountLabel?: string;
  /** Discovered CLI/adapter version used only as an operational telemetry dimension. */
  agentVersion?: string;
  /** Discovery-verified launch capabilities; the runner re-checks these before emitting CLI flags. */
  capabilities?: AgentCapabilities;
  /** Display title (so the box store — and other dashboards — can show it). */
  title?: string;
  titleSource?: SessionTitleSource;
  command: string;
  args: string[];
  env: Record<string, string>;
  useWorktree: boolean;
  executionTarget?: ExecutionTargetRef;
  /** Cloud-only, control-plane-resolved artifact/source references. */
  executionHandoff?: ExecutionHandoffRequest;
  /** Which driver to use. Absent ⇒ "acp" (back-compat). */
  driver?: AgentDriverKind;
  context?: AgentContext;
  config?: SessionConfig;
  /** Runner-enforced Orchestrator restrictions. Missing on legacy peers means strict isolation. */
  orchestrator?: OrchestratorLaunchPolicy;
  /** v226: present only on a control-plane-created review session (#3368). The runner launches it
   * read-only, outside every sandbox, against its own checkout of the exact pushed head. */
  review?: import("./review-session.js").ReviewLaunchPolicy;
  /** v383: present only on an `assistant`-role session, sent on every start and restart (#4663). */
  assistant?: import("./assistant-threads.js").AssistantLaunchPolicy;
  /** ACP-only, additive in protocol v38. Contains references, never resolved secret values. */
  acpSessionContext?: AcpSessionContextConfig;
}

export interface StartSessionMessage {
  type: "start_session";
  spec: SessionLaunchSpec;
  /** Optional initial prompt to send once the ACP session is ready. */
  initialPrompt?: string;
  initialImages?: PromptImageInput[];
}

export const OWNER_CONFIRMATION_NOTICE_PREFIX = "[Wollipog Owner Confirmation]";
/** How a notice recorded without a prompt origin begins. Text that has only the prefix
 * is a person's own. */
export const LEGACY_OWNER_CONFIRMATION_OPENINGS: readonly string[] = [
  'Your owner approved "', 'Your owner denied "', 'Your request for "',
].map((opening) => `${OWNER_CONFIRMATION_NOTICE_PREFIX} ${opening}`);

/** Display metadata for a prompt authored by Wollipog, never input to the provider. */
export type WollipogPromptOrigin =
  | {
      kind: "owner_confirmation";
      confirmationId: string;
      outcome: "approved" | "denied" | "expired" | "refused";
      title: string;
      target: { kind: string; id: string; label: string };
      receiptStatus?: NonNullable<import("./assistant-threads.js").AssistantOwnerConfirmation["outcome"]>["receiptStatus"];
      resolvedAt?: number;
    }
  | { kind: "background_result" | "delegation_notice" | "scheduled_wake" | "system_notice" };

export interface PromptSessionMessage {
  /** Set only by the control plane for server-authored prompts. */
  promptOrigin?: WollipogPromptOrigin;
  /** v360: server-created approved root issue-closure notification. This marks only its durable
   * receipt as eligible for safe queue promotion; public prompt APIs never accept this field. */
  issueClosureResume?: true;
  /** v450 (#5539): set only by the control plane, for a message a signed-in person sent. Any other
   * prompt starts a turn nobody typed. */
  personMessage?: true;
  artifactUploads?: ArtifactUploadPreference;
  agentQuestions?: AgentQuestionPreference;
  /** v447 (#5536): whether this session may have suggested follow-ups. */
  promptSuggestions?: boolean;
  projectMemory?: SessionProjectMemory;
  type: "prompt_session";
  sessionId: string;
  text: string;
  images?: PromptImageInput[];
  /** Update model/effort/permission for this turn onward. */
  config?: SessionConfig;
  /** Slash command name (without leading "/") if this turn invokes one. */
  slashCommand?: string;
  /** Trusted automatic review notification; never supplied by the person-authored prompt API.
   * Requires the runner's explicit reviewSession.questionPreservation advertisement. */
  reviewContinuation?: true;
  /** Control-plane-authenticated synthetic campaign turn. Event bounds contain identities and
   * metadata only; the provider must query scoped management tools for authorized details. */
  campaignContinuation?: {
    campaignSessionId: string;
    continuationId: string;
    eventFromSeq: number;
    eventThroughSeq: number;
  };
}

/** Continue an established provider conversation with a structured answer. Used when a blocking
 * callback was lost on restart or an async question must be delivered as a later user turn.
 * This command is submit-only: dismiss remains an immediate resolution and secret answers are
 * never staged in its durable payload. */
export interface AnswerRecoveredQuestionCommand {
  type: "answer_recovered_question";
  sessionId: string;
  requestId: string;
  /** Runner-owned identity for this exact question occurrence, independent of provider request-id
   * reuse across process generations. */
  recoveryId: string;
  answers: Record<string, string | string[]>;
  /** Present only for a delegated descendant resolution authorized by the control plane. */
  resolvedByParentSessionId?: string;
  /** v200: the content-safe summary the runner records on this answer's `question_resolved`. */
  answerSummary?: QuestionAnswerSummaryEntry[];
  /** v205: the organization user who submitted the answer, recorded on its `question_resolved`. */
  answeredByUserId?: string;
}

/** Attempt to incorporate direct input or one existing queue item into the exact active turn.
 * Runtime validation enforces exactly one input form: direct content or promotePromptId. */
export interface SteerSessionMessage {
  type: "steer_session";
  requestId: string;
  submissionId: string;
  sessionId: string;
  /** Runner-owned active-turn coordinate; stale requests fail closed. */
  turnId: string;
  text?: string;
  images?: PromptImageInput[];
  /** Stable queue identity only. Every promotion action still receives a fresh submissionId. */
  promotePromptId?: string;
  /** #4022: the control plane's own prompt-outbox command whose running turn the child's
   * controlling Orchestrator may steer with direct text. Server-derived, never taken from an API
   * body; the runner admits it only when it names the exact durable command that started the active
   * turn. A runner that predates this field ignores it and keeps refusing durable turns. */
  controllingOrchestratorCommandId?: string;
}

/** Explicit user resolution for an uncertain delivery, or durable acknowledgement of rejection. */
export interface ResolveSteeringAttemptMessage {
  type: "resolve_steering_attempt";
  requestId: string;
  sessionId: string;
  submissionId: string;
  action: "queue_again" | "dismiss";
}

/** HTTP body for one explicit provider-command invocation. Name and execution mode are resolved
 * by the control plane from the current runner-authorized session catalog, never trusted here. */
export interface InvokeSessionCommandRequest {
  submissionId: string;
  providerCommandId: string;
  catalogRevision: string;
  argumentText: string;
}

/** Distinct durable lane for a manual provider command. A pre-v75 runner cannot accidentally
 * interpret this as an ordinary prompt and silently discard the receipt contract. */
export interface InvokeSessionCommandMessage {
  type: "invoke_session_command";
  requestId: string;
  invocationId: string;
  submissionId: string;
  payloadDigest: string;
  expiresAt: number;
  sessionId: string;
  providerCommandId: string;
  catalogRevision: string;
  expectedExecutionMode: SessionCommandExecutionMode;
  argumentText: string;
}

/** Direct acknowledgement for one transport attempt. Duplicate status comes only from the
 * runner's dedicated manual-command journal. */
export interface SessionCommandInvocationResultMessage {
  type: "session_command_invocation_result";
  requestId: string;
  invocationId: string;
  submissionId: string;
  sessionId: string;
  state: Exclude<SessionCommandInvocationState, "pending" | "sent">;
  revision: number;
  duplicate: boolean;
  error?: string;
  code?: SessionCommandInvocationErrorCode;
}

/** Monotonic lifecycle update replayed after reconnect until the CP has observed terminal state. */
export interface SessionCommandInvocationUpdateMessage {
  type: "session_command_invocation_update";
  invocationId: string;
  submissionId: string;
  sessionId: string;
  state: Exclude<SessionCommandInvocationState, "pending" | "sent">;
  revision: number;
  error?: string;
  code?: SessionCommandInvocationErrorCode;
  userEventSeq?: number;
}

/* --- Durable automation command delivery (protocol v53) --- */

export type DurableSessionCommand =
  | StartSessionMessage
  | PromptSessionMessage
  | AnswerRecoveredQuestionCommand;

/** A distinct outer message is load-bearing: a pre-v53 runner cannot execute the inner command
 * while silently ignoring its receipt contract. `requestId` changes on every transport attempt;
 * `commandId` and `payloadDigest` remain stable across retries. */
export interface DurableSessionCommandMessage {
  /** Current policy outside the immutable command digest; refreshed on transport retry. */
  artifactUploads?: ArtifactUploadPreference;
  agentQuestions?: AgentQuestionPreference;
  /** v447 (#5536): whether this session may have suggested follow-ups. */
  promptSuggestions?: boolean;
  projectMemory?: SessionProjectMemory;
  type: "durable_session_command";
  requestId: string;
  commandId: string;
  executionId: string;
  payloadDigest: string;
  expiresAt: number;
  command: DurableSessionCommand;
}

export type DurableSessionCommandState =
  | "accepted"
  | "queued"
  | "started"
  | "completed"
  | "failed"
  | "uncertain";

export type DurableSessionCommandErrorCode =
  | "COMMAND_ID_CONFLICT"
  | "COMMAND_EXPIRED"
  | "INVALID_COMMAND"
  | "SESSION_NOT_FOUND"
  | "QUEUE_FULL"
  | "COMMAND_CANCELLED"
  | "PROVIDER_AUTHENTICATION_REQUIRED"
  | "WORKTREE_RECOVERY_REQUIRED"
  | "RECEIPT_STORE_FULL";

const DURABLE_SESSION_COMMAND_ERROR_CODES = {
  COMMAND_ID_CONFLICT: true,
  COMMAND_EXPIRED: true,
  INVALID_COMMAND: true,
  SESSION_NOT_FOUND: true,
  QUEUE_FULL: true,
  COMMAND_CANCELLED: true,
  PROVIDER_AUTHENTICATION_REQUIRED: true,
  WORKTREE_RECOVERY_REQUIRED: true,
  RECEIPT_STORE_FULL: true,
} as const satisfies Record<DurableSessionCommandErrorCode, true>;

/** Runtime validation for receipt codes arriving over the wire. The exhaustive record above makes
 * a protocol-union addition fail typechecking until the runtime classification is updated too. */
export function isDurableSessionCommandErrorCode(value: unknown): value is DurableSessionCommandErrorCode {
  return typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(DURABLE_SESSION_COMMAND_ERROR_CODES, value);
}

/** Direct response to one delivery attempt. The runner derives duplicate status from its durable
 * journal and never re-applies a matching command merely because the control plane retried. */
export interface DurableSessionCommandResultMessage {
  type: "durable_session_command_result";
  requestId: string;
  commandId: string;
  sessionId: string;
  state: DurableSessionCommandState;
  revision: number;
  duplicate: boolean;
  error?: string;
  code?: DurableSessionCommandErrorCode;
}

/** Unsolicited monotonic lifecycle update. A terminal update is replayed after reconnect until the
 * control-plane outbox observes it; delayed lower revisions cannot regress durable state. */
export interface DurableSessionCommandUpdateMessage {
  type: "durable_session_command_update";
  commandId: string;
  sessionId: string;
  state: DurableSessionCommandState;
  revision: number;
  error?: string;
  code?: DurableSessionCommandErrorCode;
  userEventSeq?: number;
}

export interface CancelSessionMessage {
  type: "cancel_session";
  sessionId: string;
}

/** Interrupt only the active turn. Unlike cancel_session, the session remains non-terminal and
 * queued prompts resume in FIFO order after the interrupted turn safely settles. */
export interface InterruptTurnMessage {
  type: "interrupt_turn";
  sessionId: string;
  /** Optional for compatibility with the first v71 control plane; new callers correlate a result. */
  requestId?: string;
  /** Runner-assigned coordinate from the live queue overlay. Mismatches are rejected as stale. */
  turnId?: string;
}

/** Who asked to stop a background job (#1780): the session owner, or the controlling Orchestrator
 * of the session's campaign. Recorded on the job and named in the session timeline. */
export type BackgroundJobStopActor =
  | { kind: "user"; userId: string }
  | { kind: "orchestrator"; sessionId: string };

/** v190: stop one managed background job by id. Unlike cancel_session and stop_session, the
 * session, its provider conversation, and its other jobs keep running. */
export interface StopBackgroundJobMessage {
  type: "stop_background_job";
  requestId: string;
  sessionId: string;
  jobId: string;
  actor: BackgroundJobStopActor;
}

/** HTTP answer of `POST /api/sessions/:id/background-jobs/:jobId/stop`. A refusal is an HTTP error
 * instead: 404 for an unknown job, 409 when the runner cannot stop it. */
export interface BackgroundJobStopResponse {
  sessionId: string;
  jobId: string;
  outcome: "stopped" | "already_terminal";
  terminalStatus: "completed" | "failed" | "killed";
}

/** v247: release a worktree or provider-account handoff hold now (#3752). The runner ends the work
 * the hold waits on, exactly as the hold's deadline would, records every ended job as killed at the
 * actor's request, and then runs the handoff and the queued prompts in order. `holdId` is the hold
 * the requester saw; a different or cleared hold is refused without ending anything. */
export interface ReleaseQueueHoldMessage {
  type: "release_queue_hold";
  requestId: string;
  sessionId: string;
  holdId: string;
  actor: BackgroundJobStopActor;
}

/** HTTP answer of `POST /api/sessions/:id/queue-hold/release`. A refusal is an HTTP error instead:
 * 409 when the runner cannot release the hold. */
export interface QueueHoldReleaseResponse {
  sessionId: string;
  holdId: string;
  outcome: "released";
  /** The jobs recorded as killed. */
  jobIds: string[];
}

/** Control plane asks the runner to drop ONE not-yet-started prompt from a session's queue (the
 * running turn is unaffected — it's already been dequeued). No-op if the id already ran. */
export interface CancelQueuedPromptMessage {
  type: "cancel_queued_prompt";
  sessionId: string;
  promptId: string;
}

/** Fetch the exact content of one mutable live queue entry. Queue projections remain bounded. */
export interface ReadQueuedPromptMessage {
  type: "read_queued_prompt";
  requestId: string;
  sessionId: string;
  promptId: string;
}

/** Atomically replace one queue entry without changing its identity or FIFO coordinate. */
export interface EditQueuedPromptMessage {
  type: "edit_queued_prompt";
  requestId: string;
  submissionId: string;
  sessionId: string;
  promptId: string;
  expectedRevision: string;
  text: string;
  images: PromptImageInput[];
}

export interface StopSessionMessage {
  type: "stop_session";
  sessionId: string;
  /** Added in v85. Older runners ignore this optional field and emit no correlated result. */
  operationId?: string;
  /** Added in v89. Older runners omit this from their result and therefore fail conservatively. */
  deliveryAttemptId?: string;
}

/** Re-arm runner-side governance after the user continues past a threshold. Values are absolute
 * next thresholds; omitted fields remain unchanged. Added in protocol v47. */
export interface RearmGovernanceMessage {
  type: "rearm_governance";
  sessionId: string;
  campaignBudgetDispatch?: import("./campaign-budget.js").CampaignBudgetDispatch;
  config: { costBudgetUsd?: number | null; maxToolCalls?: number | null };
  /** Another serialized rule is already tripped. Update thresholds but keep queued work held. */
  /** A runner-enforced threshold names itself. `control_plane` (v105+) holds the queue for a
   * control-plane-only card (checkpoint, unpriced, daily budget) WITHOUT tripping the runner's
   * governance: no turn is cancelled, no error is swallowed, queued prompts simply wait. */
  holdFor?: RunnerGuardrailKind | "control_plane";
}

/** Acknowledge the authoritative, control-plane-priced cumulative session cost after one
 * parentless usage event. Content-free and additive; sent only to v106+ runners. */
export interface CostCorrectionCoordinate {
  revision: number;
  identity?: string;
  deltaUsd: number;
}
export interface CostCorrectionRunnerState extends CostCorrectionCoordinate {
  repairId?: string;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  seq: number;
  historyEpoch: number;
}
export interface PricedSessionCostMessage {
  type: "priced_session_cost";
  sessionId: string;
  costUsd: number;
  /** Protocol 450: the part of `costUsd` that suggested follow-ups cost (#5539); absent means none. The
   * runner enforces a budget on the whole cost and leaves this part out of its snapshots. */
  promptSuggestionCostUsd?: number;
  /** Protocol 199: durable correction coordinate; older acknowledgements cannot undo it. */
  costReconciliationRevision?: number;
  /** Protocol 210: scoped correction-chain identity; absent is never an identity match. */
  costReconciliationIdentity?: string;
  costReconciliationRepairId?: string;
  /** Cumulative correction from revision zero, applied relative to the runner's acknowledged delta. */
  costReconciliationDeltaUsd?: number;
  /** Match the runner's actual prefix before applying an incremental cumulative adjustment. */
  costReconciliationBase?: CostCorrectionCoordinate;
  /** Human-approved compare-and-swap of metadata only; never a generic revision reset. */
  costReconciliationRepair?: { id: string; expected: CostCorrectionRunnerState };
}

/** Who settled a permission (#2628): the organization user who submitted the decision, or the
 * governance policy that auto-resolved it. Identifiers only; never request content. */
export type PermissionResolver =
  | { kind: "user"; userId: string }
  | { kind: "policy"; policyId: string };

export interface ResolvePermissionMessage {
  /** v455: deliver only to the same runner-stamped request. */
  occurrenceId?: string;
  /** v425: stamped only after the control plane verifies current session ownership. */
  providerBaselineOwnerUserId?: string;
  type: "resolve_permission";
  sessionId: string;
  requestId: string;
  /** optionId to select, or null to cancel. */
  optionId: string | null;
  /** Present only for a delegated descendant resolution authorized by the control plane. */
  resolvedByParentSessionId?: string;
  /** v211: who settled it, recorded on its `permission_resolved`. */
  resolvedBy?: PermissionResolver;
  /** v282: present only when the server's Full Control policy declined this request (#4063). */
  automaticResponse?: import("./campaign-authority.js").FullControlAutomaticResponse;
}

/** Answer a structured agent question (question_request). Answers are keyed by AgentQuestion.id
 * verbatim (for Claude that's the question text); multiSelect questions carry a label array. */
export interface AnswerQuestionMessage {
  type: "answer_question";
  sessionId: string;
  requestId: string;
  /** Exact runner-generated question occurrence, when available. */
  occurrenceId?: string;
  answers: Record<string, string | string[]>;
  /** Explicit UI intent distinguishes accepting an all-optional form from dismissing it.
   * Optional for rolling compatibility; absent peers retain the legacy empty-map convention. */
  action?: "submit" | "dismiss";
  /** Present only for a delegated descendant resolution authorized by the control plane. */
  resolvedByParentSessionId?: string;
  /** v200: the content-safe summary the runner records on this answer's `question_resolved`. */
  answerSummary?: QuestionAnswerSummaryEntry[];
  /** v205: the organization user who submitted the answer, recorded on its `question_resolved`. */
  answeredByUserId?: string;
  /** v282: present only on a dismissal by the server's Full Control policy (#4063). */
  automaticResponse?: import("./campaign-authority.js").FullControlAutomaticResponse;
}

/** Restore a worktree session's FILES to the checkpoint taken before `turn` (T3-style rewind).
 * The agent conversation is not rewound — the next prompt continues the same thread against the
 * restored tree. Refused while a turn is running/queued. */
export interface RewindSessionMessage {
  type: "rewind_session";
  requestId: string;
  sessionId: string;
  turn: number;
  /** The caller's wait budget. A rewind that waited past it behind another worktree mutation
   * must EXPIRE (report failure, restore nothing) — the caller was already told it failed,
   * and executing later would silently mutate files under whatever ran meanwhile. */
  timeoutMs?: number;
}

export interface RewindResultMessage {
  type: "rewind_result";
  requestId: string;
  ok: boolean;
  error?: string;
}

/** Fork a completed provider conversation into a separate provider session and worktree. */
export interface ForkSessionMessage {
  type: "fork_session";
  requestId: string;
  sourceSessionId: string;
  targetSessionId: string;
  turn: number;
  title: string;
  /** Protocol v54+: omit the potentially unbounded inherited event array; the control plane pulls
   * the new session through session_history_page after materializing its snapshot. */
  deferHistory?: boolean;
  /** The control plane pins a saved Machine choice through discovery races. */
  handoff?: { agentId: string; config: SessionConfig; expectedInstallationId?: string };
  /** v128: recover a quarantined provider conversation. The runner revalidates the source's
   * durable quarantine and its recovery turn, and only then accepts a same-provider handoff. */
  recovery?: true;
}

export interface ForkResultMessage {
  type: "fork_result";
  requestId: string;
  ok: boolean;
  error?: string;
  snapshot?: SessionSnapshot;
  events?: { seq: number; ts: number; payload: SessionEventPayload }[];
  handoffDraft?: import("./conversation-handoff.js").ConversationHandoffDraft;
  /** v128: a prompt the source retained unsent while quarantined, handed to the recovered session
   * as a composer draft. It is never submitted by the runner or the control plane. */
  retainedPrompt?: { text: string; images: PromptImageInput[] };
  /** v248 (#3240): the provider-HOME lease refusal that stopped the fork, for a v248+ control
   * plane. `error` still carries the text. */
  providerHomeRefusal?: ProviderHomeLaunchRefusalView;
}

/** Create, attach, or select the worktree targeted by a session's Git/file actions. The runner
 * revalidates all repository and configured-location boundaries. */
export type SessionWorktreeRequestMessage =
  | {
      type: "session_worktree";
      requestId: string;
      sessionId: string;
      operation: "create";
      baseRef?: string;
      branch: string;
      /** Protocol v113+: ask the runner for bounded, content-free phase heartbeats. */
      progress?: boolean;
      /** Protocol v255: the session's own agent credential made this request (#3810). */
      requestedBySession?: boolean;
    }
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "attach" | "select"; path: string;
      /** Protocol v255: the session's own agent credential made this request (#3810). */
      requestedBySession?: boolean }
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "recover_branch";
      recoveryId: string; method: "switch_back" | "own_worktree" }
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "retry_setup"; path: string }
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "discard"; path: string;
      /** Protocol v193: require proof the exact checkout head was delivered before removal. */
      requireDelivered?: boolean;
      /** v370: server-derived consumed merge records of this same campaign child. Never agent input. */
      campaignDeliveredPullRequests?: Array<{ repository: string; number: number; headSha: string }> }
  /** Sent only by the authenticated-person Campaign Status routes. No agent operation maps here. */
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "inspect_retirement"; path: string }
  /** Control-plane-only reconciliation of a fully archived, verified child's refused generation. */
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "reconcile_removal"; path: string; worktreeId: string }
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "confirm_retirement";
      state: CampaignWorktreeRetirementState; confirmedBy: { userId: string; at: number } }
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "generate_setup" }
  | { type: "session_worktree"; requestId: string; sessionId: string; operation: "delete_refs";
      /** One of the session's recorded worktrees; the selected one when absent. Never a Git path. */
      path?: string;
      /** Protocol v227. Each ref with the full object id the caller expects it to hold. */
      refs: SessionWorktreeRefDeletion[] };

/** Protocol v227 (#3316). A ref an isolated session asks the runner to delete for it: one of the
 * worktree's `CHERRY_PICK_HEAD`, `REVERT_HEAD` or `AUTO_MERGE`, or `refs/heads/<branch>` or
 * `refs/remotes/<remote>/<branch>` for a branch the runner recorded for the session's worktrees. */
export interface SessionWorktreeRefDeletion {
  ref: string;
  oldOid: string;
}

/** Most refs one `delete_refs` call may name. */
export const MAX_SESSION_WORKTREE_REF_DELETIONS = 16;

export interface SessionWorktreeRefDeletionResult {
  worktreePath: string;
  deleted: string[];
  /** The deleted refs with the value each held, so a HEAD left on one can be restored. */
  deletedRefs: SessionWorktreeRefDeletion[];
  /** Requested refs that were already gone, so a repeated call succeeds. */
  absent: string[];
}

/** Protocol v146. Inspect or generate the canonical config for one runner-owned workspace. The workspace id is
 * resolved by the runner; callers cannot supply a filesystem destination. */
export interface WorkspaceWorktreeSetupRequestMessage {
  type: "workspace_worktree_setup";
  requestId: string;
  workspaceId: string;
  /** Server-authoritative Project Location path. It is never accepted from the browser request. */
  workspacePath: string;
  operation: "inspect" | "generate";
}

export interface WorkspaceWorktreeSetupResultMessage {
  type: "workspace_worktree_setup_result";
  requestId: string;
  workspaceId: string;
  operation: "inspect" | "generate";
  ok: boolean;
  status?: WorktreeSetupConfigStatus;
  path?: ".wollipog.json";
  detected?: string[];
  error?: string;
}

export type SessionWorktreeProgressPhase =
  | "resolving_remote"
  | "fetching_remote"
  | "validating"
  | "materializing"
  | "reading_setup_config"
  | "awaiting_setup_trust"
  | "copying_setup_files"
  | "running_setup"
  | "activating";

/**
 * A progress-aware session worktree create as the control plane reports it over HTTP. `phase` is
 * the runner's last reported phase; on failure it names where creation stopped. Control planes
 * predating the failing phase omit it on `failed`.
 *
 * `setupStep` names the repository setup step running (or the one that failed) during the setup
 * phase. It is reserved for #1348 and nothing sends it yet; a client shows it when present and
 * keeps the phase-only label otherwise. Step names only: never command output or environment.
 */
export type SessionWorktreeCreateOperationView =
  | { id: string; status: "in_progress"; phase?: SessionWorktreeProgressPhase; setupStep?: SessionWorktreeSetupStepRef }
  | { id: string; status: "completed" }
  | {
    id: string;
    status: "failed";
    error: string;
    /** A dispatched request whose result the control plane could not confirm. */
    outcome?: "unknown";
    phase?: SessionWorktreeProgressPhase;
    setupStep?: SessionWorktreeSetupStepRef;
  };

/** The setup step a worktree create is on, by its repository-declared name (#1348). */
export interface SessionWorktreeSetupStepRef {
  name: string;
}

/** A create listed by `GET /api/sessions/:id/worktrees/operations`: running, or terminal and not
 * yet consumed. Completion carries no snapshot here; the session record already holds the result. */
export type SessionWorktreeCreateOperationSummary =
  & SessionWorktreeCreateOperationView
  & {
    branch: string;
    baseRef?: string;
    /** The worktree-recovery incident the session was in when this create started, if any. A
     * recovery client reconciles only its own incident's creates, never an earlier incident's. */
    recoveryId?: string;
  };

/** Content-free phase heartbeat for one exact runner request. */
export interface SessionWorktreeProgressMessage {
  type: "session_worktree_progress";
  requestId: string;
  sessionId: string;
  phase: SessionWorktreeProgressPhase;
}

/**
 * Protocol v133: what platform isolation makes of a freshly attached worktree path.
 *
 * A bwrap/Seatbelt boundary is bound at launch and cannot gain a mount afterwards, so attaching a
 * worktree outside the boundary a live provider already holds leaves that path readable but not
 * writable until the session relaunches. This states that instead of letting the agent discover it
 * as a permission error mid-turn. Absent means unknown: either a pre-v133 runner, or an operation
 * other than attach.
 */
export interface SessionWorktreeIsolationNotice {
  /** True when the session's current provider process can already write to the attached path. */
  writableNow: boolean;
  /** True when the session's next launch binds the attached path into its writable boundary. */
  writableAtNextLaunch: boolean;
  /** Protocol v255: the session's own switch needs a new writable boundary or a new conversation.
   * The runner continues the task after relaunch even when the path is already writable (#3810,
   * #5282). Absent from older runners. */
  continuesAfterRelaunch?: boolean;
}

export interface SessionWorktreeRetirementResult {
  status: "removed" | "deferred";
  /** Present only while a durable cleanup record waits for the owning provider boundary. */
  reason?: "provider_active" | "provider_launching" | "cleanup_pending";
}

export interface SessionWorktreeResultMessage {
  type: "session_worktree_result";
  requestId: string;
  /** Protocol v113+: exact request coordinates echoed for cross-operation correlation. */
  sessionId?: string;
  operation?: "create" | "attach" | "select" | "discard" | "recover_branch" | "retry_setup" | "generate_setup" | "delete_refs" | "inspect_retirement" | "confirm_retirement" | "reconcile_removal";
  retirementState?: CampaignWorktreeRetirementState;
  ok: boolean;
  error?: string;
  worktree?: SessionWorktreeView;
  snapshot?: SessionSnapshot;
  /** Protocol v146, generate_setup only. No file contents cross the wire. */
  generatedSetup?: { path: ".wollipog.json"; detected: string[] };
  /** Protocol v133+, attach only. */
  isolation?: SessionWorktreeIsolationNotice;
  /** Protocol v159+, discard only. */
  retirement?: SessionWorktreeRetirementResult;
  /** Protocol v227+, delete_refs only. */
  refDeletion?: SessionWorktreeRefDeletionResult;
}

/** Control plane asks the runner to re-probe installed agents and push the result. */
export interface RediscoverMessage {
  type: "rediscover";
  runnerId: string;
}

/** Idempotent monotonic application of the control plane's durable Machine capacity setting. */
export interface ConfigureRunnerCapacityMessage extends RunnerCapacityConfiguration {
  type: "configure_runner_capacity";
}

/** Idempotent monotonic application of the Machine's human-selected executable policy. */
export interface ConfigureReviewerSecurityMessage extends RunnerReviewerSecurityConfiguration {
  type: "configure_reviewer_security";
}

/** Idempotent monotonic application of the Machine's automatic account-switch preference. */
export interface ConfigureAutomaticAccountSwitchMessage extends RunnerAutomaticAccountSwitchConfiguration {
  type: "configure_automatic_account_switch";
}

/** Ask the runner to refresh provider-owned account usage without starting or interrupting a turn. */
export interface RefreshSubscriptionUsageMessage {
  type: "refresh_subscription_usage";
  requestId: string;
  /** Opaque account coordinate; omission refreshes every source for legacy clients. */
  providerAccountId?: string;
  /** Protocol v413: opaque source coordinate for providers without multi-account providerAccountId. */
  sourceId?: string;
  /** Protocol v418: probe only stale or reset-elapsed sources and respect per-source automatic backoff. */
  staleOnly?: boolean;
  /** Protocol v418: soft freshness ceiling in milliseconds for staleOnly refreshes. */
  maxAgeMs?: number;
}

/** Soft freshness window for automatic stale-while-revalidate subscription usage refreshes. */
export const SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS = 5 * 60_000;

/** True when any recorded usage window's reset time has already elapsed. */
export function subscriptionUsageBucketResetElapsed(
  buckets: readonly Pick<SubscriptionUsageBucket, "resetsAt">[],
  now: number,
): boolean {
  return buckets.some((bucket) => bucket.resetsAt !== undefined && bucket.resetsAt <= now);
}

/** True when an online, probeable subscription usage source is past its soft freshness window
 * or has a usage bucket whose reset time has already elapsed. */
export function subscriptionUsageSourceNeedsRefresh(
  source: Pick<
    SubscriptionUsageSourceView,
    "runnerStatus" | "state" | "freshness" | "fetchedAt" | "buckets" | "refreshable" | "autoRefreshable" | "provider" | "providerAccountId"
  >,
  now: number,
  maxAgeMs = SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS,
  options?: { targeted?: boolean },
): boolean {
  if (source.runnerStatus !== "online") return false;
  if (source.state === "unauthenticated" || source.state === "unsupported" || source.state === "not_applicable") {
    return false;
  }
  const canRefresh = options?.targeted
    ? (source.refreshable ?? (source.provider === "codex" && Boolean(source.providerAccountId)))
    : (source.refreshable === true ||
      source.autoRefreshable === true ||
      (source.refreshable === undefined && source.provider === "codex"));
  if (!canRefresh) return false;
  if (source.state !== "available" || source.buckets.length === 0) {
    return source.freshness === "stale" || now - source.fetchedAt >= maxAgeMs;
  }
  return source.freshness === "stale" ||
    now - source.fetchedAt >= maxAgeMs ||
    subscriptionUsageBucketResetElapsed(source.buckets, now);
}

export interface SessionNamingPromptMessage {
  role: "user" | "assistant";
  text: string;
}

/** Metadata-only task for the exact runner session; the runner derives provider and account locally. */
export interface GenerateSessionTitleMessage {
  type: "generate_session_title";
  requestId: string;
  sessionId: string;
  /** Absent is the v93 session-account behavior. Custom endpoint execution requires protocol v94. */
  mode?: "session_agent_account" | "custom_model_endpoint";
  /** Protocol v95+: an explicit, secret-free target. Its live auth and capabilities are validated
   * again by the runner before invocation; omission retains v93 follow-session behavior. */
  target?: {
    agentId: string;
    driver: SessionNamingHarnessOption["driver"];
    model: string;
    effort: string;
  };
  messages: SessionNamingPromptMessage[];
  /** Complete runner-side wall-clock budget, clamped again by the runner. */
  timeoutMs: number;
}

/** One tool-less Decision attempt (#4101) on an explicit harness target. The runner validates the
 * target again, runs it with no tools, MCP servers, file access or persistence, and returns only
 * the structured output and usage. `input` already quotes every untrusted field as data. */
export interface RunDecisionMessage {
  type: "run_decision";
  requestId: string;
  occurrenceId: string;
  attempt: number;
  target: {
    agentId: string;
    driver: SessionNamingHarnessOption["driver"];
    model: string;
    effort: string;
  };
  instructions: string;
  input: string;
  outputSchema: Record<string, unknown>;
  /** Complete runner-side wall-clock budget, clamped to DECISION_ATTEMPT_BUDGET_MS. */
  timeoutMs: number;
}

export interface ConfigureSessionNamingCustomModelMessage {
  type: "configure_session_naming_custom_model";
  requestId: string;
  endpoint: string;
  model: string;
  timeoutMs: number;
  /** Write-only replacement. Omission preserves an existing runner-local key. */
  apiKey?: string;
}

export interface DeleteSessionNamingCustomModelKeyMessage {
  type: "delete_session_naming_custom_model_key";
  requestId: string;
}

export interface TestSessionNamingCustomModelMessage {
  type: "test_session_naming_custom_model";
  requestId: string;
}

export interface LogoutAgentMessage {
  type: "logout_agent";
  requestId: string;
  sessionId: string;
}

export interface LogoutAgentResultMessage {
  type: "logout_agent_result";
  requestId: string;
  ok: boolean;
  error?: string;
}

export interface AssistantHarnessReadinessRequest {
  type: "assistant_harness_readiness";
  requestId: string;
  threadId: string;
  sourceSessionId: string;
  targetSessionId: string;
  providerAccountId: string;
}

export interface AssistantHarnessReadinessResult {
  type: "assistant_harness_readiness_result";
  requestId: string;
  ok: boolean;
}

export interface SwitchSessionProviderAccountMessage {
  type: "switch_session_provider_account";
  requestId: string;
  sessionId: string;
  providerAccountId: string;
  /** Thread-account handoff. Gate on assistantThreadProviderAccount before sending. */
  assistantThread?: {
    threadId: string;
    expectedProviderAccountId: string | null;
    freshConversation: boolean;
  };
}

export interface SwitchSessionProviderAccountResultMessage {
  type: "switch_session_provider_account_result";
  requestId: string;
  ok: boolean;
  scheduled?: boolean;
  error?: string;
}

/** Fresh current-identity check for one exact Authentication Required card (v180). */
export interface InspectProviderAuthenticationMessage {
  type: "inspect_provider_authentication";
  requestId: string;
  sessionId: string;
  recoveryRequestId: string;
}

/** Ephemeral reply. Runners send it only on a live socket and never buffer or persist it. */
export interface InspectProviderAuthenticationResultMessage {
  type: "inspect_provider_authentication_result";
  requestId: string;
  ok: boolean;
  identity?: ProviderAuthenticationCurrentIdentity;
  error?: string;
}

/** Choose another same-provider account from an Authentication Required card (v180). */
export interface SelectProviderAuthenticationAccountMessage {
  type: "select_provider_authentication_account";
  requestId: string;
  sessionId: string;
  recoveryRequestId: string;
  providerAccountId: string;
  /** Explicit null means the session was unbound when the card opened. */
  expectedProviderAccountId: string | null;
  /** Who chose the account (#2783), recorded on this session's `auth:select-account` resolution
   * only, as `resolve_permission`'s v211 field is. Absent from older control planes; older runners
   * ignore it. Such selections name nobody. */
  resolvedBy?: PermissionResolver;
}

export interface SelectProviderAuthenticationAccountResultMessage {
  type: "select_provider_authentication_account_result";
  requestId: string;
  ok: boolean;
  code?: ProviderAuthenticationAccountSelectionError;
  error?: string;
}

/** Start a new-account login, or repair an existing opaque account id when accountId is present. */
export interface StartProviderLoginMessage {
  type: "start_provider_login";
  requestId: string;
  runnerId: string;
  provider?: "claude" | "codex";
  label?: string;
  accountId?: string;
  /** With a pending profile grant, record the new account under this `login-<8 hex>` id.
   * Never sent with the existing-account repair target `accountId`. */
  newAccountId?: string;
  /** Exact Machine choices from the control plane. Missing chosen targets fail closed on runner. */
  installationSelections?: Array<{ context: AgentContext; installationId: string }>;
  /** Protocol v225 (#3239): the pending grant the control plane recorded for a new account. The
   * runner creates the account as a managed provider profile whose marker records this grant. Never
   * sent with `accountId`; a runner that cannot create a profile ignores it and the account reports
   * no profile, which spends the grant. */
  profileGrantId?: string;
}

/** Transient paste-back input. The runner writes it to the supervised child's stdin and retains
 * neither the response nor a digest after the write completes. */
export interface SubmitProviderLoginCodeMessage {
  type: "submit_provider_login_code";
  requestId: string;
  runnerId: string;
  operationId: string;
  code: string;
}

export interface CancelProviderLoginMessage {
  type: "cancel_provider_login";
  requestId: string;
  runnerId: string;
  operationId: string;
}

/** Protocol v188: forget one opaque provider account on the runner. */
export interface RemoveProviderAccountMessage {
  type: "remove_provider_account";
  requestId: string;
  runnerId: string;
  accountId: string;
}

/** Protocol v225: record this control plane's grant in one account HOME's provider profile marker,
 * creating the profile identity when the HOME has none. Sent only after an Owner or Admin
 * authorized the grant; the grant id is the control plane's audited grant row. */
export interface AdoptProviderProfileMessage {
  type: "adopt_provider_profile";
  requestId: string;
  accountId: string;
  grantId: string;
}

/** Protocol v225: `PROFILE_EXISTS` means the HOME already holds a profile that cannot accept this
 * grant; `HOME_IN_USE` means another runner or control plane holds the HOME's lease;
 * `UNSUPPORTED_HOME` means the account's context or platform cannot hold a verified marker. */
export interface AdoptProviderProfileResultMessage {
  type: "adopt_provider_profile_result";
  requestId: string;
  ok: boolean;
  profileId?: string;
  code?: "PROFILE_EXISTS" | "HOME_IN_USE" | "UNSUPPORTED_HOME";
  error?: string;
}

/** Protocol v260 (#3719): which existing sign-in on the Machine an import copies. The runner
 * resolves the path itself: `default_home` is the runner user's own provider HOME (its `CODEX_HOME`,
 * else `~/.codex`), `account` a configured account of the same provider. No path crosses the wire. */
export type ProviderCredentialImportSource = { kind: "default_home" } | { kind: "account"; accountId: string };

/** Protocol v260 (#3719): create a managed provider profile from an existing sign-in on the same
 * Machine, after an Owner or Admin confirmed the source and the new profile. Only Codex API-key
 * sign-ins on native Linux and macOS runners are importable. `accountId` is the id the new account
 * must be recorded under: the control plane chose it and bound the new profile's pending grant
 * (`profileGrantId`) to it before sending, so a report of that account completes the grant even
 * when the reply is lost or the publication outcome is unknown. Sent only to a runner that reports
 * `runtime.providerCredentialImport`. */
export interface ImportProviderCredentialMessage {
  type: "import_provider_credential";
  requestId: string;
  runnerId: string;
  provider: "codex";
  label: string;
  source: ProviderCredentialImportSource;
  accountId: string;
  profileGrantId: string;
}

/** Protocol v260 (#3719): why an import was refused. Every refusal leaves both HOMEs unchanged
 * (apart from the source's lease-journal bookkeeping), except `FAILED` after the new profile was
 * created, which retains it unrecorded, as a failed sign-in retains its HOME.
 * - `UNSUPPORTED`: this provider or Machine context cannot import.
 * - `LABEL_IN_USE`: an account or running sign-in already uses the label.
 * - `SOURCE_NOT_FOUND`: the named account is not configured, or no default HOME can be resolved.
 * - `SOURCE_MISSING`: the source holds no sign-in.
 * - `SOURCE_IN_USE`: a session, sign-in, Agent TUI or import on this or another runner holds it.
 * - `SOURCE_UNSAFE`: its files are linked, foreign-owned, irregular or not private.
 * - `SOURCE_FOREIGN`: it is another provider's profile.
 * - `SOURCE_UNSUPPORTED`: the sign-in is not an API key in file storage (for example ChatGPT).
 * - `SOURCE_CHANGED`: it changed while it was read.
 * - `SOURCE_NOT_GRANTED`: it is a provider profile this control plane may not use.
 * - `PUBLICATION_UNKNOWN`: the credential was copied, but whether the runner configuration recorded
 *   the new account is unknown (#3506). Not a success: the runner stops using the grant without
 *   revoking it, and a later report of the named account with its profile completes the grant.
 * - `FAILED`: anything else. */
export type ProviderCredentialImportCode =
  | "UNSUPPORTED" | "LABEL_IN_USE" | "SOURCE_NOT_FOUND" | "SOURCE_MISSING" | "SOURCE_IN_USE" | "SOURCE_UNSAFE"
  | "SOURCE_FOREIGN" | "SOURCE_UNSUPPORTED" | "SOURCE_CHANGED" | "SOURCE_NOT_GRANTED" | "PUBLICATION_UNKNOWN" | "FAILED";

export const PROVIDER_CREDENTIAL_IMPORT_CODES: readonly ProviderCredentialImportCode[] = [
  "UNSUPPORTED", "LABEL_IN_USE", "SOURCE_NOT_FOUND", "SOURCE_MISSING", "SOURCE_IN_USE", "SOURCE_UNSAFE",
  "SOURCE_FOREIGN", "SOURCE_UNSUPPORTED", "SOURCE_CHANGED", "SOURCE_NOT_GRANTED", "PUBLICATION_UNKNOWN", "FAILED",
];

/** Protocol v260 (#3719): the import's outcome. A success names the new account and its profile;
 * the account report that follows completes the pending grant, as for Add Account. */
export interface ImportProviderCredentialResultMessage {
  type: "import_provider_credential_result";
  requestId: string;
  ok: boolean;
  accountId?: string;
  profileId?: string;
  code?: ProviderCredentialImportCode;
  error?: string;
}

/** Protocol v225: drop one revoked grant from the profile marker. The control plane has already
 * recorded the revocation, so the runner stops using the profile even if the marker update fails. */
export interface RevokeProviderProfileGrantMessage {
  type: "revoke_provider_profile_grant";
  requestId: string;
  profileId: string;
  grantId: string;
}

export interface RevokeProviderProfileGrantResultMessage {
  type: "revoke_provider_profile_grant_result";
  requestId: string;
  ok: boolean;
  /** True when this grant was found in a configured HOME's marker and taken out of it. */
  markerUpdated: boolean;
  error?: string;
}

/**
 * Protocol v229 (#3241): why recovering a stale provider-HOME lease is refused.
 * - `TIP_CHANGED`: the lease is no longer the record the authorization named (released, replaced, or none).
 * - `NO_REBOOT_PROOF`: the record carries no process evidence and was written during the current boot.
 * - `HOME_IN_USE`: the recorded runner, or a process it launched, is still running.
 * - `FOREIGN_HOST`: the lease was recorded on another host.
 * - `PROFILE_REFUSED`: the HOME's provider profile does not admit this control plane.
 * - `UNSUPPORTED_HOME`: the account's context or platform has no verified lease to recover.
 * - `UNVERIFIABLE`: anything else the runner cannot prove; nothing was changed.
 */
export type ProviderHomeLeaseRecoveryCode =
  | "TIP_CHANGED" | "NO_REBOOT_PROOF" | "HOME_IN_USE" | "FOREIGN_HOST" | "PROFILE_REFUSED" | "UNSUPPORTED_HOME" | "UNVERIFIABLE";

/** Protocol v229 (#3241): one account HOME's lease state, as an Owner or Admin sees it. */
export interface ProviderHomeLeaseInspection {
  /** `none`: no lease journal; `released`: free; `held`: held by this runner; `stale`: an unreleased
   * lease of another runner process; `unverifiable`: the journal cannot be verified. */
  state: "none" | "released" | "held" | "stale" | "unverifiable";
  /** For `stale`: the exact record a recovery authorization must name (SHA-256, hex). */
  tipHash?: string;
  /** For `stale`: when the stale record says it was written (the old runner's clock). */
  createdAt?: string;
  sameHost?: boolean;
  /** For `stale`: whether the record carries process evidence (#3241 part 1). */
  hasEvidence?: boolean;
  /** For `stale`: why a recovery would be refused now, or null when it would proceed. */
  refusal?: ProviderHomeLeaseRecoveryCode | null;
  /** v235: specific recovery cause; process observations are Owner/Admin-only. */
  cause?: ProviderHomeRecoveryCause;
  blockingProcess?: ProviderHomeBlockingProcess;
}

/** Protocol v229 (#3241): read one account HOME's lease state. Creates nothing. */
export interface InspectProviderHomeLeaseMessage {
  type: "inspect_provider_home_lease";
  requestId: string;
  accountId: string;
}

export interface InspectProviderHomeLeaseResultMessage {
  type: "inspect_provider_home_lease_result";
  requestId: string;
  ok: boolean;
  inspection?: ProviderHomeLeaseInspection;
  code?: "UNSUPPORTED_HOME";
  error?: string;
}

/** Protocol v229 (#3241): succeed exactly the stale lease record `staleTipHash` of one account HOME
 * and release the HOME again. Sent only after an Owner or Admin authorized it; the authorization id
 * is the control plane's audited authorization row and is recorded in the lease journal. */
export interface RecoverProviderHomeLeaseMessage {
  type: "recover_provider_home_lease";
  requestId: string;
  accountId: string;
  staleTipHash: string;
  authorizationId: string;
}

export interface RecoverProviderHomeLeaseResultMessage {
  type: "recover_provider_home_lease_result";
  requestId: string;
  ok: boolean;
  code?: ProviderHomeLeaseRecoveryCode;
  error?: string;
}

export type AcpRegistryApprovalAction = "approve" | "revoke";

/** A user-confirmed state transition for an exact Registry adapter version. The runner repeats all
 * policy and fingerprint checks; routing this message is never sufficient authorization alone. */
export interface AcpRegistryApprovalMessage {
  type: "acp_registry_approval";
  requestId: string;
  runnerId: string;
  agentId: string;
  schemaVersion: string;
  adapterVersion: string;
  action: AcpRegistryApprovalAction;
  confirmation: "explicit";
}

export interface AcpRegistryApprovalResultMessage {
  type: "acp_registry_approval_result";
  requestId: string;
  agentId: string;
  action: AcpRegistryApprovalAction;
  ok: boolean;
  error?: string;
}

/* --- Managed agent skills (protocol v90) --- */

/** Authoritative desired skill state for the whole machine. The runner reconciles against this
 * complete list; anything managed but absent here is removed. */
export interface SkillsSyncMessage {
  type: "skills_sync";
  runnerId: string;
  /** Present when sent via requestFromRunner; fire-and-forget push syncs omit it. */
  requestId?: string;
  skills: SkillSyncEntry[];
}

/** Content-free authoritative desired state. Receiving this frame starts (and supersedes) an
 * ephemeral transaction; it never authorizes reconciliation by itself. */
export interface SkillsSyncManifestMessage {
  type: "skills_sync_manifest";
  runnerId: string;
  syncId: string;
  requestId?: string;
  skills: Array<Omit<SkillSyncEntry, "files">>;
}

/** Runner request for the exact desired digests absent from its verified local store. */
export interface SkillsSyncNeedMessage {
  type: "skills_sync_need";
  runnerId: string;
  syncId: string;
  missing: Array<Pick<SkillSyncEntry, "name" | "versionDigest">>;
}

/** One independently bounded and digest-validated skill version. */
export interface SkillsSyncContentMessage {
  type: "skills_sync_content";
  runnerId: string;
  syncId: string;
  name: string;
  versionDigest: string;
  files: SkillFile[];
}

/** Transaction fence. The runner reconciles only when every manifest digest is available. */
export interface SkillsSyncCompleteMessage {
  type: "skills_sync_complete";
  runnerId: string;
  syncId: string;
}

/** Authoritative full replacement of one machine's deployed and unmanaged skill inventory plus its
 * current reconcile error. `removals` is the event exception documented below. Sent as the
 * correlated reply to a solicited sync and unsolicited after push syncs or discovery-time rescans. */
export interface SkillsStateMessage {
  type: "skills_state";
  runnerId: string;
  /** Echoes SkillsSyncMessage.requestId when this state answers a solicited sync. */
  requestId?: string;
  deployed: DeployedSkillState[];
  unmanaged: UnmanagedSkillInfo[];
  /** Link removals from this exact reconcile pass. This is an event, not replacement inventory:
   * the control plane retains the latest non-empty array across later empty/omitted reports and
   * timestamps it independently. Older runners omit this additive field. */
  removals?: SkillLinkRemoval[];
  /** v183 authoritative full replacement: every drifted store copy on this machine. Older runners
   * omit it and older control planes ignore it. */
  drift?: SkillDriftState[];
  /** v185 authoritative full replacement: every edited copy kept aside in the store, oldest first, up
   * to a bound. Older runners omit it and older control planes ignore it. */
  keptAside?: SkillKeptAsideCopy[];
  /** v185: kept-aside copies beyond that bound, so an omitted copy is still accounted for. */
  keptAsideOmitted?: number;
  error?: string;
}

/* --- Git / PR workflow (operates on a session's worktree) --- */

/** A git/PR action the control plane asks a runner to run in a session worktree. */
export type GitAction =
  | { kind: "status" }
  /** `reuseStatusCollection` names the `statusCollection` of the status read this summary pairs
   * with. A runner that still holds that exact local collection, recent and with no Git change
   * through it since, reuses it instead of collecting again; otherwise, or when the field is
   * unknown to it, it collects as before (#5222). */
  | { kind: "summary"; reuseStatusCollection?: string }
  | { kind: "diff"; scope: GitDiffScope }
  | { kind: "request_diff"; requestUrl: string }
  /** `all` forces the legacy commit-everything (`git add -A`) even when hunks are staged.
   * `expectStaged` is the client's belief about whether anything is staged — when it no longer
   * matches reality the runner refuses with GIT_STALE instead of committing a different set
   * than the button promised. */
  | { kind: "commit"; message: string; all?: boolean; expectStaged?: boolean }
  | { kind: "open_pr"; title: string; body: string; branch?: string; message?: string }
  /** Stage or unstage ONE hunk in the index. Identity = the parse-order hunk index within the
   * file, valid only against the exact uncommitted diff the client saw (`diffHash`) — the runner
   * re-reads and rejects with GIT_STALE when the worktree moved. */
  | { kind: "stage_hunk"; direction: "stage" | "unstage"; filePath: string; hunkIndex: number; diffHash: string }
  /** Stage selected +/- lines from the canonical unstaged pane, or unstage selected +/- lines
   * from the canonical staged pane. `lineIndices` address the source hunk returned by that pane. */
  | {
      kind: "stage_lines";
      direction: "stage" | "unstage";
      filePath: string;
      hunkIndex: number;
      lineIndices: number[];
      diffHash: string;
    }
  /** Destructively restore one tracked file to HEAD (including index state). Untracked files are
   * deliberately rejected because their content is not rendered or covered by the diff hash. */
  | { kind: "discard_file"; filePath: string; diffHash: string }
  /** Read-only import/reconciliation of review threads for the PR associated with HEAD. */
  | { kind: "github_review_sync" }
  /** Provider-selected read-only import for the change request associated with HEAD. */
  | { kind: "forge_review_sync" }
  /** v382 (#604): read the merge facts of the pull request for HEAD. Sent only by the control
   * plane's merge-readiness route; the `/git` route never accepts it. */
  | { kind: "merge_readiness" }
  /** v382 (#604): enqueue (merge-queue base) or directly merge the pull request for HEAD, pinned to
   * the head and mode the person confirmed, then read it back. Never deletes a branch. Sent only by
   * the control plane's Owner/Admin merge route; the `/git` route never accepts it. */
  | { kind: "merge_pull_request"; pullRequestUrl: string; headSha: string; mode: PullRequestMergeMode };

export interface GitActionRequestMessage {
  type: "git_action";
  /** Correlates the runner's git_result back to this request. */
  requestId: string;
  sessionId: string;
  /** Absolute linked-worktree path recorded by the control plane. Omitted only for status/summary
   * on a primary-checkout session; the runner then resolves its authoritative session repoPath. */
  worktreePath?: string;
  action: GitAction;
  /** How long the control plane waits for this request. The runner uses it to EXPIRE a queued
   * MUTATION whose caller has already been told it failed — a late commit executing after a
   * 504 would silently diverge history from what the UI reported. */
  timeoutMs?: number;
}

/* --- Host actions (open in editor / reveal in file manager, on the runner host) --- */

export type HostAction =
  | { kind: "open_editor"; editorId: string }
  | { kind: "open_editor_location"; editorId: string; location: EditorSourceLocation }
  | { kind: "reveal" };

export interface HostActionMessage {
  type: "host_action";
  requestId: string;
  /** Resolve the target from this session's root (worktree ?? repo) — like files/shells. */
  sessionId?: string;
  /** Explicit absolute path (project-level reveal). Wins over sessionId when both are set. */
  path?: string;
  action: HostAction;
}

export interface HostActionResultMessage {
  type: "host_action_result";
  requestId: string;
  ok: boolean;
  error?: string;
}

/** Phase 2: control plane asks the runner for a session's event history (events with seq > afterSeq),
 * to lazily hydrate the timeline of a session it didn't create. Runner replies with a
 * SessionHistoryResultMessage echoing requestId. Reuses the git_action request/response pattern. */
export interface SessionHistoryRequestMessage {
  type: "session_history";
  requestId: string;
  sessionId: string;
  afterSeq: number;
}

/** Protocol-v54 seekable, count/byte-bounded runner history page. The first request omits the
 * frozen fields; every continuation echoes the result's logEpoch and throughSeq exactly. */
export const SESSION_HISTORY_PAGE_MAX_BYTES = 32 * 1024 * 1024;
export const SESSION_HISTORY_PREVIEW_BYTE_BUDGET = 256 * 1024;

export interface SessionHistoryPageRequestMessage {
  type: "session_history_page";
  requestId: string;
  sessionId: string;
  afterSeq: number;
  limit: number;
  logEpoch?: number;
  throughSeq?: number;
  /** v213: initial read seeks to a semantic prompt rather than the forward hydration prefix. */
  opening?: "current-turn";
  /** Refuse an unavailable sparse index rather than rebuilding/scanning it on a reader request. */
  indexedOnly?: boolean;
  /** Preferred payload budget. One larger record may use the established global page ceiling. */
  maxBytes?: number;
}

/** Phase 2: permanently delete a session from the box store (the source of truth). Without this the
 * runner would resurrect a UI-deleted session on its next register via sessionSnapshots. */
export interface DeleteSessionMessage {
  type: "delete_session";
  sessionId: string;
}

/* ========================================================================== */
/* Phase 3: external (CLI-started) sessions                                    */
/* ========================================================================== */

/** A session the runner host found on disk that Wollipog did not create — started in the bare
 * `claude` / `codex` CLI or another compatible client. Resumable by `agentSessionId`. */
export interface ExternalSessionDescriptor {
  /** The agent-native resumable id (`claude --resume <id>` / `codex exec resume <id>`). */
  agentSessionId: string;
  /** Exact configured ACP adapter that listed this session. Absent for native transcript stores and
   * pre-v35 runners. Adoption must re-query this adapter instead of trusting descriptor fields. */
  agentId?: string;
  driver: AgentDriverKind;
  /** Working directory the session ran in (its repo). */
  cwd: string;
  /** Execution context the session lives in (native host or a WSL distro). */
  context: AgentContext;
  /** Best-effort display title (first user message), may be empty if unparseable. */
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Approx. message count (for the list view); 0 if the transcript couldn't be parsed. */
  messageCount: number;
  /** Whether the box has a matching native agent, or the exact ACP adapter negotiated resume/load.
   * false ⇒ adopting still works but lands as read-only history. Absent (pre-v15 runner) ⇒ assume resumable. */
  resumable?: boolean;
}

/** Phase 3: control plane asks the runner to enumerate external CLI sessions on the box (lazy,
 * on-demand — the list can be large). Runner replies with ListExternalSessionsResultMessage. */
export interface ListExternalSessionsRequestMessage {
  type: "list_external_sessions";
  requestId: string;
  /** Optional exact runner-advertised agent to scan. Older runners ignore this and return all
   * sessions, so callers must still filter the result before presenting it. */
  agentId?: string;
}

export interface ListExternalSessionsResultMessage {
  type: "list_external_sessions_result";
  requestId: string;
  ok: boolean;
  error?: string;
  sessions?: ExternalSessionDescriptor[];
}

/** Phase 3: adopt an external session into the box store under `sessionId`, so it becomes a normal
 * box-owned (hydratable, resumable) session. `backfill` requests the prior transcript be parsed into
 * the event log (best-effort). */
export interface AdoptSessionMessage {
  type: "adopt_session";
  /** Present for protocol-v35 authoritative ACP adoption; omitted by legacy fire-and-forget peers. */
  requestId?: string;
  sessionId: string;
  descriptor: ExternalSessionDescriptor;
  backfill: boolean;
}

export interface AdoptSessionResultMessage {
  type: "adopt_session_result";
  requestId: string;
  ok: boolean;
  error?: string;
  /** Runner-revalidated descriptor and persisted row; never copied from the client request. */
  descriptor?: ExternalSessionDescriptor;
  snapshot?: SessionSnapshot;
}

/** Re-import an adopted session: re-read its original CLI transcript with the current parser and
 * REPLACE the stored event log, so parser/formatting improvements apply to already-adopted sessions.
 * The runner replies with a ReprocessSessionResultMessage echoing requestId. */
export interface ReprocessSessionMessage {
  type: "reprocess_session";
  requestId: string;
  sessionId: string;
  /** Protocol v54+: omit the potentially unbounded replacement event array. */
  deferHistory?: boolean;
}

/** Browse the runner machine's filesystem to pick a workspace directory. `path` empty ⇒ $HOME. */
export interface ListDirectoryRequestMessage {
  type: "list_directory";
  requestId: string;
  /** Native host, or a specific WSL distro. Absent ⇒ native. */
  context?: AgentContext;
  path: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface ListDirectoryResultMessage {
  type: "list_directory_result";
  requestId: string;
  ok: boolean;
  error?: string;
  /** The resolved absolute path that was listed, and its parent (null at the root). */
  path?: string;
  parent?: string | null;
  entries?: DirectoryEntry[];
}

/** One entry in a session-root file listing. `path` is RELATIVE to the session root (POSIX-style
 * `/` separators on the wire regardless of host OS) so the dashboard never handles absolute
 * box paths. */
export interface SessionFileEntry {
  name: string;
  /** Root-relative path with `/` separators, e.g. "src/components/App.tsx". */
  path: string;
  isDir: boolean;
  /** File size in bytes; absent for directories (and when the WSL stat is unavailable). */
  size?: number;
}

/** Files panel: list one directory level under a session's root (worktreePath ?? repoPath — the
 * runner resolves it from box meta; the dashboard only ever names root-relative paths). `path`
 * empty ⇒ the root itself. Runner replies with ListSessionFilesResultMessage. */
export interface ListSessionFilesRequestMessage {
  type: "list_session_files";
  requestId: string;
  sessionId: string;
  /** Root-relative directory to list ("" = session root). */
  path: string;
}

export interface ListSessionFilesResultMessage {
  type: "list_session_files_result";
  requestId: string;
  ok: boolean;
  error?: string;
  /** Echo of the (normalized) root-relative directory that was listed. */
  path?: string;
  entries?: SessionFileEntry[];
}

/** Files panel: read one file under a session's root. Content is UTF-8 text, capped runner-side
 * (`truncated` marks a partial read); binary files return `binary: true` with no content. */
export interface ReadSessionFileRequestMessage {
  type: "read_session_file";
  requestId: string;
  sessionId: string;
  /** Root-relative file path. */
  path: string;
}

/** Bounded filename search under the exact session root. The runner never follows directory
 * symlinks and returns at most MAX_WORKSPACE_REFERENCE_SEARCH_RESULTS candidates. */
export interface SearchWorkspaceReferencesRequestMessage {
  type: "search_workspace_references";
  requestId: string;
  sessionId: string;
  query: string;
  /** Go to File (#1263): files only, matched by `fuzzyPathScore`, best first. Absent: paths that
   * contain the query, files and folders, in traversal order. A runner that predates the field
   * ignores it and answers without echoing it. */
  match?: WorkspaceReferenceSearchMatch;
  /** The composer's picker (#4129): matched like `match: "fuzzy"`, folders as well as files, ranked
   * by the same scorer within the same caps. Sent instead of `match`, so a runner or control plane
   * that predates it answers with substring results, which still include folders, rather than with
   * fuzzy files only. Takes precedence over `match`. */
  fuzzyWithDirectories?: boolean;
}

export type WorkspaceReferenceSearchMatch = "fuzzy";

/** Which cap cut a truncated search: the entries the runner visits, or the results it returns. */
export type WorkspaceReferenceSearchLimit = "entries" | "results";

export interface SearchWorkspaceReferencesResultMessage {
  type: "search_workspace_references_result";
  requestId: string;
  ok: boolean;
  error?: string;
  results?: WorkspaceReferenceCandidate[];
  truncated?: boolean;
  /** Echoes the request's `match` when the runner applied it; `"fuzzy"` too for an applied
   * `fuzzyWithDirectories`. */
  match?: WorkspaceReferenceSearchMatch;
  /** Echoes the request's `fuzzyWithDirectories` when the runner applied it (#4129). */
  fuzzyWithDirectories?: boolean;
  /** Set on a truncated fuzzy search. */
  limit?: WorkspaceReferenceSearchLimit;
}

/** Mint an immutable metadata-only attachment after runner-side path and diff validation. */
export interface CreateWorkspaceReferenceRequestMessage {
  type: "create_workspace_reference";
  requestId: string;
  sessionId: string;
  target: CreateWorkspaceReferenceRequest;
}

export interface CreateWorkspaceReferenceResultMessage {
  type: "create_workspace_reference_result";
  requestId: string;
  ok: boolean;
  error?: string;
  reference?: WorkspaceReference;
}

/* --------------------------- per-session shells --------------------------- */

export type ShellKind = "shell" | "agent_tui";
export type ShellStatus = "running" | "reconnecting" | "exited";

export interface ShellOutputChunk {
  /** Runner-monotonic within one shell lifetime. Duplicate replay is idempotent at the CP. */
  seq: number;
  stream: "stdout" | "stderr";
  data: string;
}

/** Durable shell metadata. Output bodies use the bounded history page rather than this list DTO. */
export interface ShellView {
  shellId: string;
  sessionId: string;
  name: string;
  createdAt: number;
  /** A real PTY backs this shell (xterm renderer + raw keystrokes). Absent/false ⇒ pipe mode. */
  pty?: boolean;
  /** Ordinary shell or an explicitly separate provider TUI process. */
  kind?: ShellKind;
  /** Reconnecting never means exited: input waits for authoritative runner inventory. */
  status?: ShellStatus;
  exitCode?: number | null;
  updatedAt?: number;
  outputStartSeq?: number;
  outputEndSeq?: number;
  outputTruncated?: boolean;
}

export interface ShellHistoryPage {
  shellId: string;
  chunks: ShellOutputChunk[];
  nextAfter: number;
  hasMore: boolean;
  /** True when retention removed at least one chunk before the returned range. */
  truncatedBefore: boolean;
}

/** Open a persistent shell or separately spawned provider TUI process in the session's root
 * (worktreePath ?? repoPath, resolved by the runner from box meta). POSIX/WSL use util-linux
 * `script`; Windows native uses ConPTY when supported by the runner. */
export interface ShellOpenMessage {
  type: "shell_open";
  requestId: string;
  sessionId: string;
  shellId: string;
  name?: string;
  createdAt?: number;
  kind?: ShellKind;
  /** True only for the Agent TUI opened atomically by create-session. Manual attachments omit
   * this field and retain the pre-v67 immediate-open behavior. */
  fenceStart?: true;
  /** Initial terminal size (PTY shells; ignored in pipe mode). Runner clamps to sane bounds. */
  cols?: number;
  rows?: number;
}

export interface ShellOpenResultMessage {
  type: "shell_open_result";
  requestId: string;
  ok: boolean;
  error?: string;
  /** Whether a real PTY was allocated (dashboards pick renderer/input mode on this). */
  pty?: boolean;
  /** Protocol v258 (#3338): the Agent TUI's provider-HOME lease refused the open. */
  providerHomeRefusal?: ProviderHomeLaunchRefusalView;
}

/** Best-effort terminal resize (PTY shells; no-op in pipe mode). Fire-and-forget like input. */
export interface ShellResizeMessage {
  type: "shell_resize";
  shellId: string;
  cols: number;
  rows: number;
}

/** Raw stdin passthrough — the dashboard sends whole input lines (with trailing newline). */
export interface ShellInputMessage {
  type: "shell_input";
  shellId: string;
  data: string;
}

export interface ShellCloseMessage {
  type: "shell_close";
  shellId: string;
}

/** Streamed shell output (runner→CP→UI). The CP durably retains a bounded replay tail. */
export interface ShellOutputMessage {
  type: "shell_output";
  sessionId: string;
  shellId: string;
  stream: "stdout" | "stderr";
  data: string;
  /** Present on v57+ runners; omitted by rolling-compatible older runners. */
  seq?: number;
}

/** The shell process exited (command `exit`, kill, or runner-side close). `code` null when
 * killed by signal / unknown. */
export interface ShellExitMessage {
  type: "shell_exit";
  sessionId: string;
  shellId: string;
  code: number | null;
  /** Last runner output sequence observed before exit. */
  outputSeq?: number;
}

/** Bounded runner replay for one retained live/exited terminal after transport reconnect. */
export interface ShellSnapshotMessage {
  type: "shell_snapshot";
  sessionId: string;
  shellId: string;
  name: string;
  createdAt: number;
  pty: boolean;
  kind: ShellKind;
  status: Exclude<ShellStatus, "reconnecting">;
  exitCode: number | null;
  outputStartSeq: number;
  outputEndSeq: number;
  outputTruncated: boolean;
  chunks: ShellOutputChunk[];
}

/** Authoritative fence: retained active rows absent from shellIds are no longer alive. */
export interface ShellInventoryCompleteMessage {
  type: "shell_inventory_complete";
  shellIds: string[];
}

export interface ReadSessionFileResultMessage {
  type: "read_session_file_result";
  requestId: string;
  ok: boolean;
  error?: string;
  path?: string;
  content?: string;
  /** Full size in bytes (may exceed the returned content when truncated). */
  size?: number;
  truncated?: boolean;
  binary?: boolean;
}

export interface GitFileChange {
  /** Porcelain status code, e.g. "M", "A", "??", "D". */
  status: string;
  path: string;
}

/** Additive protocol-v76 facts shared by status and summary. A missing property means a pre-v76 or
 * rolling-skew producer omitted it. A present null means the v76 runner checked and the fact is
 * unavailable (for example an unborn HEAD, no upstream, or no remote-tracking refs). */
export interface GitRepositoryFacts {
  branch: string;
  hasChanges: boolean;
  /** Commits ahead of baseRef when available, otherwise ahead of the configured upstream. This
   * preserves the pre-v76 upstream fallback; 0 only when neither comparison is available. */
  ahead: number;
  remoteUrl: string | null;
  /** Short HEAD object id, or null for an unborn or unresolvable HEAD. */
  headSha?: string | null;
  detached?: boolean;
  /** Configured upstream (for example origin/feature), or null when absent or stale. */
  upstreamBranch?: string | null;
  /** Atomic left/right counts for @{upstream}...HEAD, or null together when unavailable. */
  aheadUpstream?: number | null;
  behindUpstream?: number | null;
  /** Default-branch comparison ref. Existing ahead and behind use it when present and retain their
   * legacy configured-upstream fallback when it is absent. */
  baseRef?: string | null;
  worktreeKind?: "primary" | "linked";
  /** True or false when Git can answer; null when the installed Git cannot report shallow state. */
  shallow?: boolean | null;
  /** Raw porcelain categories overlap intentionally: a conflicted path can also be staged and/or
   * modified. Counts are paths, not mutually-exclusive buckets. */
  stagedCount?: number;
  modifiedCount?: number;
  untrackedCount?: number;
  conflictedCount?: number;
  operation?: "merge" | "rebase" | "cherry_pick" | "revert" | "bisect" | null;
  /** Unix epoch milliseconds for the newest observable write to the repository's shared
   * remote-tracking ref state (loose refs/remotes or packed-refs), or null when unavailable. */
  remoteRefsAt?: number | null;
}

export interface GitStatusInfo extends GitRepositoryFacts {
  /** Total changed paths before transport truncation (v266). */
  changedPathCount?: number;
  branch: string;
  files: GitFileChange[];
  /** True when files is capped for transport; aggregate counts and hasChanges still cover all paths. */
  filesTruncated?: boolean;
  hasChanges: boolean;
  /** Commits ahead of the upstream/base (0 if unknown). */
  ahead: number;
  remoteUrl: string | null;
  /** Paths whose porcelain X column reports index state; overlaps conflictedCount intentionally. */
  stagedCount?: number;
  /** Working-tree line totals vs HEAD (`git diff HEAD --numstat`, staged + unstaged, tracked
   * files only — binary rows don't count). Omitted by pre-v20 runners. */
  addedLines?: number;
  deletedLines?: number;
  /**
   * Content identity of the uncommitted tracked diff this status describes — HEAD versus the
   * worktree together with the index-versus-HEAD partition, so it covers both the content the
   * diff renders and which pane each hunk falls in. Every other field here describes the change
   * set's shape, so this is the only one that moves when an in-place edit rewrites a line, or an
   * external `git add` restages one of several hunks, without changing any status entry.
   *
   * A present null means the runner checked and did not compute it — the change set is larger
   * than the status read's hashing budget, or HEAD is unborn. Omitted by pre-v165 runners. Both
   * degrade to shape-only comparison rather than to a wrong answer.
   */
  contentSignature?: string | null;
}

export interface GitCommitInfo {
  sha: string;
  message: string;
  filesChanged: number;
  /** True when the commit took only the staged set (no `git add -A`). */
  stagedOnly?: boolean;
}

/* --- Git summary (pinned summary card: PR + checks at a glance) --- */

export type ForgeProvider = "github" | "gitlab";
export type ForgeChangeRequestKind = "pull_request" | "merge_request";

/** Content-free forge capability/authentication state, resolved in the session's execution
 * context. Credentials never cross the runner boundary. */
export interface GitForgeInfo {
  provider: ForgeProvider;
  host: string;
  project: string;
  authenticated: boolean;
  /** Bounded, sanitized remediation when the provider CLI is missing or not authenticated. */
  authenticationError?: string;
  /** Bounded provider read failure such as rate limiting, unsupported API behavior, or access. */
  statusError?: string;
}

/** The open PR for the session branch, from `gh pr view`. */
export interface GitPrSummary {
  number: number;
  title: string;
  url: string;
  /** gh's PR state vocabulary: OPEN | MERGED | CLOSED. */
  state: string;
  /** Additive forge identity. Missing means a pre-v106 GitHub summary. */
  provider?: ForgeProvider;
  kind?: ForgeChangeRequestKind;
  /** Read-only context; absent on older runners. */
  baseRef?: string;
  headRef?: string;
  mergeability?: string;
  /** v381 (#604): merge-queue state of an open GitHub pull request, read through the runner's `gh`
   * login. Absent means unknown (older runner, GitLab, not open, or a failed read). Map it with
   * `mergeQueueStatus`. */
  mergeQueue?: ForgeMergeQueueFacts;
}

/** Check rollup for that PR (CheckRuns + commit StatusContexts combined). */
export interface GitChecksSummary {
  failing: number;
  pending: number;
  passing: number;
  /** Names of the failing checks (bounded) — feeds the "Fix" prompt. */
  failingNames: string[];
  /** Bounded named checks using the rollup's latest-run selection. */
  jobs?: { name: string; state: "passing" | "failing" | "pending"; url: string | null }[];
  /** Named checks are unavailable or only a bounded subset was read. */
  jobsIncomplete?: boolean;
  /** The PR's checks tab, when the PR is known. */
  url: string | null;
}

/**
 * One read powering the pinned summary: branch/ahead-behind/line totals plus the PR and its
 * checks. PR/checks come from `gh` on the runner and are TTL-cached there; they are null when
 * gh is missing, unauthenticated, or the branch has no PR — never an error.
 */
export interface GitSummaryInfo extends GitRepositoryFacts {
  branch: string;
  ahead: number;
  behind: number;
  hasChanges: boolean;
  addedLines: number;
  deletedLines: number;
  remoteUrl: string | null;
  pr: GitPrSummary | null;
  checks: GitChecksSummary | null;
  /** Additive forge readiness. Missing means the runner predates provider-neutral integration. */
  forge?: GitForgeInfo | null;
}

/* --- Rich diff / review pane (PR-A, read-only) --- */

/**
 * Which change-set a diff request covers:
 *   uncommitted - working tree + index vs HEAD, plus untracked files (name-only).
 *   all_branch  - the session branch vs its merge-base with the default branch.
 *   last_turn   - the worktree vs the snapshot taken at the start of the most recent prompt turn.
 */
export type GitDiffScope = "uncommitted" | "all_branch" | "last_turn";

/** One line of a unified diff, in symbol form. `status` is the leading column:
 * ' ' = context, '+' = added, '-' = removed. `text` excludes that leading symbol. */
export interface GitDiffLine {
  status: " " | "+" | "-";
  text: string;
}

/** A single `@@ … @@` hunk of a file diff. Counts/starts come from the hunk header. */
export interface GitHunk {
  /** The raw `@@ -a,b +c,d @@` header line (with any trailing section heading). */
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: GitDiffLine[];
  /** True when the file's final line has no trailing newline (git's "\ No newline at end of file"). */
  noNewlineAtEof?: boolean;
  /** Uncommitted scope only: this exact hunk (same HEAD-side position + byte-identical lines) is in the index. */
  staged?: boolean;
}

/** A per-file diff. `hunks` is empty for pure renames, mode-only changes, and binaries. */
export interface GitDiffFile {
  path: string;
  /** Source path for a rename/copy; absent otherwise. */
  oldPath?: string;
  /** Change kind: modify | add | delete | rename | untracked (working-tree file not in HEAD). */
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  binary: boolean;
  hunks: GitHunk[];
}

/** Aggregate change stats for a diff, mirroring `git diff --shortstat`. */
export interface GitDiffStats {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

/** The parsed result of a diff request — the files, a content hash, and summary stats. */
export interface GitDiffInfo {
  scope: GitDiffScope;
  files: GitDiffFile[];
  /** Protocol v50+, uncommitted scope only: canonical HEAD->index and index->worktree panes.
   * The combined `files` field remains for compatibility and branch/last-turn scopes. */
  stagedFiles?: GitDiffFile[];
  unstagedFiles?: GitDiffFile[];
  /** sha256 (hex) over the normalized raw diff text plus, for the uncommitted scope ONLY, a
   * name-only manifest of untracked files (other scopes carry untracked content inside the raw
   * diff itself) — a stable identity for the change-set, used to detect a stale diff before
   * per-hunk staging. */
  diffHash: string;
  /** Protocol v50+, uncommitted scope only: sha256 over combined, staged, unstaged, and untracked
   * manifests. Fine-grained mutations use this stronger identity; `diffHash` remains stable across
   * index-only movement for legacy multi-hunk staging and durable review anchors. */
  fineDiffHash?: string;
  /** Protocol v51+, pane-local anchor identities. A finding authored in one canonical pane must
   * not be attached to the same numeric line in the other pane. */
  stagedDiffHash?: string;
  unstagedDiffHash?: string;
  stats: GitDiffStats;
  stagedStats?: GitDiffStats;
  unstagedStats?: GitDiffStats;
}

/** Forge-owned diff, bracketed by identical request revision reads; never derived from local HEAD. */
export interface GitRequestDiffInfo {
  requestUrl: string;
  headOid: string;
  baseOid: string;
  targetOid: string;
  baseRef: string;
  headRef: string;
  readAt: number;
  incomplete: boolean;
  diff: GitDiffInfo;
}

export interface GitPrInfo {
  /** Authoritative change-request URL or a validated prefilled creation URL fallback. */
  url: string;
  branch: string;
  pushed: boolean;
  /** True when `gh` created a real PR; false when we returned a compare URL. */
  createdWithGh: boolean;
  /** Additive provider-neutral creation result. Missing means a legacy GitHub runner. */
  provider?: ForgeProvider;
  kind?: ForgeChangeRequestKind;
  created?: boolean;
  /** Human-readable, sanitized explanation when only a prefilled creation URL was returned. */
  notice?: string;
}

/** One top-level forge review discussion. Replies remain remote context and do not become
 * duplicate local findings. Timestamps are epoch milliseconds. */
export interface ForgeReviewThread {
  threadId: string;
  commentId: number;
  url: string;
  path: string;
  side: ReviewFindingSide;
  line: number;
  body: string;
  author: string;
  createdAt: number;
  updatedAt: number;
  commitId: string;
  /** `remote` means GitLab supplied a discussion without a trustworthy diff position. */
  subjectType: "line" | "file" | "remote";
  resolved: boolean;
  outdated: boolean;
}

/** Complete authoritative review snapshot for one pull request or merge request. */
export interface ForgeReviewSyncInfo {
  provider: ForgeProvider;
  host: string;
  project: string;
  changeRequestNumber: number;
  changeRequestUrl: string;
  changeRequestHeadOid: string;
  changeRequestBaseOid: string;
  localHeadOid: string;
  diffHash: string;
  threads: ForgeReviewThread[];
  synchronizedAt: number;
}

/** One top-level GitHub PR review thread. Replies remain remote context and do not become
 * duplicate local findings. Timestamps are epoch milliseconds. */
export interface GitHubReviewThread {
  threadId: string;
  commentId: number;
  url: string;
  path: string;
  side: ReviewFindingSide;
  line: number;
  body: string;
  author: string;
  createdAt: number;
  updatedAt: number;
  commitId: string;
  subjectType: "line" | "file";
  resolved: boolean;
  outdated: boolean;
}

/** Authoritative, complete read of the current branch's GitHub review threads. */
export interface GitHubReviewSyncInfo {
  repository: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
  pullRequestHeadOid: string;
  pullRequestBaseOid: string;
  localHeadOid: string;
  /** all_branch diff identity, usable as an inline anchor only when localHeadOid matches the PR. */
  diffHash: string;
  threads: GitHubReviewThread[];
  synchronizedAt: number;
}

export interface GitHubReviewReconciliation {
  imported: number;
  updated: number;
  resolved: number;
  reopened: number;
  dismissedMissing: number;
}

export type ForgeReviewReconciliation = GitHubReviewReconciliation;

/** Result of a git action, keyed by which action ran. */
export interface GitActionData {
  status?: GitStatusInfo;
  /** Identifies the local collection behind `status`, for a paired summary to reuse (#5222). */
  statusCollection?: string;
  summary?: GitSummaryInfo;
  diff?: GitDiffInfo;
  requestDiff?: GitRequestDiffInfo;
  commit?: GitCommitInfo;
  pr?: GitPrInfo;
  githubReview?: GitHubReviewSyncInfo;
  forgeReview?: ForgeReviewSyncInfo;
  reviewFindings?: ReviewFindingsResponse;
  reviewReconciliation?: GitHubReviewReconciliation;
  /** v382 (#604). */
  mergeReadiness?: GitMergeReadinessInfo;
  mergeResult?: GitMergeResultInfo;
}

/** Machine-readable failure classes handled across the runner/control-plane/UI boundary. */
/** v275 `GIT_WORKTREE_UNLINKED`: the request named a worktree the session no longer links on the
 * runner, so there is nothing of the session's left there to inspect. */
export type GitErrorCode = "GIT_STALE" | "GIT_APPLY_FAILED" | "GIT_NO_REPOSITORY" | "GIT_WORKTREE_UNLINKED";

export interface GitActionResultMessage {
  type: "git_result";
  requestId: string;
  ok: boolean;
  error?: string;
  /** Present for failures the UI handles specially (stale diff / index conflict → refetch). */
  code?: GitErrorCode;
  data?: GitActionData;
}

export type ControlPlaneToRunner =
  | { type: "worktree_refusal_ack"; sessionId: string; refusalId: string }
  | { type: "provider_baseline_authorization_result"; requestId: string; allowed: boolean }
  | RunnerProcessingAckMessage
  | { type: "ssh_work_probe"; requestId: string; modeChange?: true }
  | AssistantCredentialRegisteredMessage
  | AssistantCredentialRevokedMessage
  | { type: "media_review_stop"; request: import("./media-active-stop.js").MediaActiveStopRequest }
  | { type: "media_review_dispatch"; dispatch: import("./paced-video-review-windows.js").MediaReviewDispatch }
  | { type: "media_review_readback"; identity: import("./media-active-stop.js").MediaActiveStopIdentity }
  | import("./campaign-control-launch.js").CampaignLaunchInspectionMessage
  | import("./campaign-control-launch.js").CampaignLaunchInspectionCancelMessage
  | import("./campaign-review-job.js").CampaignReviewJobCommand
  | { type: "cancel_campaign_review_job"; jobId: string; nonce: string }
  | import("./session-review-job.js").SessionReviewJobCommand
  | import("./pull-request-watch.js").PullRequestWatchStartCommand
  | import("./pull-request-watch.js").PullRequestWatchCancelCommand
  | import("./session-review-job.js").CancelSessionReviewJobCommand
  | RegisteredMessage
  | ConfigureHarnessInstallationChoicesMessage
  | RegisterRejectedMessage
  | { type: "background_approval_snapshot"; snapshot: BackgroundApprovalSnapshot }
  | { type: "disconnected_policy_ack"; id: string }
  | PolicyHookCredentialRegisteredMessage
  | RecordPolicyHookDecisionMessage
  | RecordWorkflowActionAdmissionMessage
  | GitLabMergePreflightMessage
  | GithubMergePreflightMessage
  | GitLabMergeClosuresMessage
  | import("./forge-decision-action.js").ForgeDecisionActionMessage
  | import("./campaign-command.js").RunCampaignCommandMessage
  | import("./merge-closure-watch.js").MergeClosureWatchMessage
  | ReconcileWorkflowActionMessage
  | GithubIssueClosureMessage
  | import("./remote-administration.js").AdministrationRequest
  | CampaignIssueScopeMessage
  | CampaignForgeObserveMessage
  | AgentControlCredentialRegisteredMessage
  | { type: "set_session_artifact_uploads"; sessionId: string; preference: ArtifactUploadPreference }
  | { type: "set_session_agent_questions"; sessionId: string; preference: AgentQuestionPreference }
  | { type: "set_session_prompt_suggestions"; sessionId: string; enabled: boolean }
  | RequestPromptSuggestionMessage
  | { type: "set_session_project_memory"; sessionId: string; projectMemory: SessionProjectMemory }
  | StartSessionMessage
  | PromptSessionMessage
  | SteerSessionMessage
  | ResolveSteeringAttemptMessage
  | InvokeSessionCommandMessage
  | DurableSessionCommandMessage
  | CancelSessionMessage
  | InterruptTurnMessage
  | StopBackgroundJobMessage
  | ReleaseQueueHoldMessage
  | RunSessionNowMessage
  | CancelQueuedPromptMessage
  | ReadQueuedPromptMessage
  | EditQueuedPromptMessage
  | StopSessionMessage
  | RearmGovernanceMessage
  | PricedSessionCostMessage
  | ResolvePermissionMessage
  | AnswerQuestionMessage
  | RewindSessionMessage
  | ForkSessionMessage
  | SessionWorktreeRequestMessage
  | WorkspaceWorktreeSetupRequestMessage
  | UpdateHarnessMessage
  | (Omit<UpdateHarnessMessage, "type"> & { type: "prepare_idle_harness_update" })
  | { type: "authorize_idle_harness_update"; requestId: string; allowed: boolean }
  | RediscoverMessage
  | ConfigureRunnerCapacityMessage
  | ConfigureAutomaticAccountSwitchMessage
  | ConfigureReviewerSecurityMessage
  | RefreshSubscriptionUsageMessage
  | GenerateSessionTitleMessage
  | RunDecisionMessage
  | ConfigureSessionNamingCustomModelMessage
  | DeleteSessionNamingCustomModelKeyMessage
  | TestSessionNamingCustomModelMessage
  | LogoutAgentMessage
  | AssistantHarnessReadinessRequest
  | SwitchSessionProviderAccountMessage
  | import("./location-switch.js").SessionLocationSwitchMessage
  | import("./location-switch.js").RegisteredLocationSwitchLookupResultMessage
  | PrepareSessionRoleMessage
  | CommitSessionRoleMessage
  | InspectProviderAuthenticationMessage
  | SelectProviderAuthenticationAccountMessage
  | StartProviderLoginMessage
  | SubmitProviderLoginCodeMessage
  | CancelProviderLoginMessage
  | import("./antigravity-setup.js").AntigravitySetupCommandMessage
  | RemoveProviderAccountMessage
  | import("./workspace-removal.js").RemoveWorkspaceMessage
  | AdoptProviderProfileMessage
  | ImportProviderCredentialMessage
  | RevokeProviderProfileGrantMessage
  | InspectProviderHomeLeaseMessage
  | RecoverProviderHomeLeaseMessage
  | AcpRegistryApprovalMessage
  | SkillsSyncMessage
  | SkillSnapshotMessage
  | SkillAdoptionMessage
  | SkillAdoptionRecoveryMessage
  | SkillDriftMessage
  | SkillKeptAsideMessage
  | SkillsSyncManifestMessage
  | SkillsSyncContentMessage
  | SkillsSyncCompleteMessage
  | GitActionRequestMessage
  | SessionHistoryRequestMessage
  | SessionHistoryPageRequestMessage
  | DeleteSessionMessage
  | ListExternalSessionsRequestMessage
  | AdoptSessionMessage
  | TrimSessionHistoryMessage
  | ReprocessSessionMessage
  | ListDirectoryRequestMessage
  | ListSessionFilesRequestMessage
  | ReadSessionFileRequestMessage
  | SearchWorkspaceReferencesRequestMessage
  | CreateWorkspaceReferenceRequestMessage
  | ShellOpenMessage
  | ShellInputMessage
  | ShellResizeMessage
  | ShellCloseMessage
  | HostActionMessage;

/* ========================================================================== */
/* Control Plane -> UI (WebSocket live stream)                                 */
/* ========================================================================== */

export interface UiSnapshotMessage {
  type: "snapshot";
  /** False while session_snapshot_page messages complete this connection's initial inventory. */
  sessionsComplete?: boolean;
  /** Additive UI-channel capabilities. Absent on older control planes. */
  capabilities?: {
    /** Session-only subscription frames. Mixed-version dashboards use legacy fan-out. */
    sessionSubscriptionsV2?: boolean;
    boundedDelivery?: boolean;
    paginatedSessionHistory?: boolean;
    /** Bounded initial page at the current semantic turn's start, with explicit unread range. */
    currentTurnOpening?: boolean;
    /** `session_subscriptions_applied` certifies newly added sessions with `coverage` (#5222). */
    subscriptionCoverage?: boolean;
    /** The snapshot carries an authoritative durable Project inventory and live Project events. */
    projects?: boolean;
    /** The control plane can register a browsed folder as a new Project Location. */
    createProjectLocations?: boolean;
    /** POST /api/projects honors `CreateProjectRequest.requestId`, so New Project may retry safely. */
    idempotentProjectCreation?: boolean;
    /** Project and Location creation/settings support explicit, preflighted access scopes. */
    accessScopeManagement?: boolean;
    /** New Session can atomically create a session and open its separate provider TUI. */
    nativeTuiLaunch?: boolean;
    /** Archive keeps nonterminal sessions visible until durable Stop evidence releases capacity. */
    stopBeforeArchive?: boolean;
    /** Durable Stop operations expose bounded failure metadata and an idempotent recovery API. */
    stopFailureRecovery?: boolean;
    /** Archived sessions can be restored and relaunched by one preflighted server operation. */
    unarchiveAndRestart?: boolean;
    /** Per-user durable session reminders and scoped live reminder events are available. */
    sessionReminders?: boolean;
    /** The current owner can read their delegated Assistant decision history. */
    assistantDecisionHistory?: true;
    /** The owner can grant typed GitHub Actions rerun decisions on this control plane. */
    assistantCiRerunDecisions?: true;
    assistantReleaseDecisions?: true;
    assistantThreadHarnessChange?: true;
    /** Session reminders support the explicit no-timer Someday schedule kind. */
    indefiniteSessionReminders?: boolean;
    /** Per-user worktree setup notices and runner-owned generation are available. */
    worktreeSetupConfig?: boolean;
    /** PATCH /api/projects/:id/locations/:locationId renames a Location within its Project. */
    renameProjectLocations?: boolean;
    /** The control plane judges evidence links itself: it refuses an unusable one in a new request and at
     * approval. A review card judges them only then (#1329). */
    evidenceLinkValidation?: boolean;
    /** Session creation accepts `role` independently of the provider permission mode. */
    orchestratorRole?: boolean;
    sessionRoleConversion?: boolean;
  };
  runners: RunnerView[];
  boxes: BoxView[];
  sessions: SessionView[];
  /** Optional for rolling compatibility with control planes predating durable Projects. */
  projects?: ProjectView[];
  /** Current user's pending and recently fired reminders. Absent on older control planes. */
  reminders?: SessionReminderView[];
  /** Project ids whose one-time setup notice this user dismissed. */
  worktreeSetupNoticeDismissals?: string[];
}

export interface UiSessionSnapshotPageMessage {
  type: "session_snapshot_page";
  sessions: SessionView[];
  complete: boolean;
}

export interface UiRunnerUpsertMessage {
  type: "runner_upsert";
  runner: RunnerView;
}

export interface UiRunnerRemovedMessage {
  type: "runner_removed";
  runnerId: string;
}

export interface UiBoxUpsertMessage {
  type: "box_upsert";
  box: BoxView;
}

export interface UiBoxRemovedMessage {
  type: "box_removed";
  boxId: string;
}

export interface UiSessionUpsertMessage {
  type: "session_upsert";
  session: SessionView;
  /** Reuse backgroundJobs, backgroundJobsTruncated and backgroundDeliveries from the last
   * inventory-bearing upsert for this session on this socket. Snapshots and HTTP reads are independent. */
  reuseBackgroundInventory?: true;
}

/** v383 (#4663): an Assistant thread changed. Delivered only to the thread's owner. */
export interface UiAssistantThreadUpsertMessage {
  type: "assistant_thread_upsert";
  userId: string;
  thread: import("./assistant-threads.js").AssistantThread;
}

export interface UiSessionRemovedMessage {
  type: "session_removed";
  sessionId: string;
}

export interface UiSessionReminderUpsertMessage {
  type: "session_reminder_upsert";
  /** Exact reminder owner used by the control plane's fail-closed fan-out boundary. */
  userId: string;
  reminder: SessionReminderView;
}

export interface UiSessionReminderRemovedMessage {
  type: "session_reminder_removed";
  /** Exact reminder owner used by the control plane's fail-closed fan-out boundary. */
  userId: string;
  sessionId: string;
}

export interface UiWorktreeSetupNoticeDismissedMessage {
  type: "worktree_setup_notice_dismissed";
  userId: string;
  projectId: string;
}

export interface UiProjectUpsertMessage {
  type: "project_upsert";
  project: ProjectView;
}

export interface UiProjectRemovedMessage {
  type: "project_removed";
  projectId: string;
}

export interface UiSessionEventMessage {
  type: "session_event";
  event: SessionEvent;
}

/** A session's whole event log was replaced (e.g. by reprocess/re-import). Dashboards drop their
 * cached events for the session and adopt this set — appended live events would otherwise duplicate
 * against the box's freshly re-issued ids. */
export interface UiSessionEventsResetMessage {
  type: "session_events_reset";
  sessionId: string;
  /** Generation of this replacement. Optional for rolling compatibility with older senders. */
  eventEpoch?: number;
  events: SessionEvent[];
}

/** Live shell output relayed to dashboards; bounded durable history is hydrated separately. */
export interface UiShellOutputMessage {
  type: "shell_output";
  sessionId: string;
  shellId: string;
  stream: "stdout" | "stderr";
  data: string;
  seq?: number;
}

export interface UiShellExitMessage {
  type: "shell_exit";
  sessionId: string;
  shellId: string;
  code: number | null;
  outputSeq?: number;
}

/** Runner inventory is now authoritative; mounted docks refresh metadata and bounded history. */
export interface UiShellRegistryReconciledMessage {
  type: "shell_registry_reconciled";
  runnerId: string;
  sessionIds: string[];
}

/** Confirms that the server has atomically replaced this socket's high-volume stream selection.
 * The browser performs a cursor fetch after this ordered acknowledgement, closing the race between
 * navigation over the WebSocket and history hydration over a separate HTTP connection. */
export interface UiSessionSubscriptionsAppliedMessage {
  type: "session_subscriptions_applied";
  revision: number;
  /** Exact authorized selection accepted by the control plane. */
  sessionIds: string[];
  /** For each session this replacement newly added, the latest persisted event seq at the moment
   * the selection was applied (#5222). Every later event of that epoch reaches this socket over the
   * stream, so a history read whose contiguous tail reaches `throughSeq` needs no forward gap read.
   * Older control planes omit it; dashboards then keep their post-acknowledgement read. */
  coverage?: UiSessionSubscriptionCoverage[];
}

export interface UiSessionSubscriptionCoverage {
  sessionId: string;
  eventEpoch: number;
  throughSeq: number;
}

/** The organization's member directory changed without changing this viewer's access (#2606): a
 * member was added or renamed, or another member's role or status changed. Dashboards refetch
 * their identity in place instead of reconnecting. A change to the viewer's own access still
 * closes the socket. Older dashboards ignore it and pick the change up on their next connect. */
export interface UiIdentityDirectoryChangedMessage {
  type: "identity_directory_changed";
}

export type ControlPlaneToUi =
  | UiSnapshotMessage
  | UiSessionSnapshotPageMessage
  | UiRunnerUpsertMessage
  | UiRunnerRemovedMessage
  | UiBoxUpsertMessage
  | UiBoxRemovedMessage
  | UiSessionUpsertMessage
  | UiSessionRemovedMessage
  | UiSessionReminderUpsertMessage
  | UiSessionReminderRemovedMessage
  | UiWorktreeSetupNoticeDismissedMessage
  | UiProjectUpsertMessage
  | UiProjectRemovedMessage
  | UiSessionEventMessage
  | UiSessionEventsResetMessage
  | UiShellOutputMessage
  | UiShellExitMessage
  | UiShellRegistryReconciledMessage
  | UiSessionSubscriptionsAppliedMessage
  | UiIdentityDirectoryChangedMessage
  | UiAssistantThreadUpsertMessage;

/** One dashboard view can display a parallel run.
 * Leave headroom for future run sizes without admitting multi-thousand-query subscription frames. */
export const MAX_UI_SESSION_SUBSCRIPTIONS = 256;
/** Subscription replacements one admission key (a paired device, else the user) may send per
 * window. The window survives reconnects, and the control plane closes a socket that exceeds it with
 * 1013, so dashboards pace their replacements under it instead of discovering it by disconnect. */
export const MAX_UI_SUBSCRIPTION_UPDATES_PER_WINDOW = 32;
export const UI_SUBSCRIPTION_RATE_WINDOW_MS = 10_000;

/** Browser dashboards replace their live high-volume session subscription whenever navigation
 * changes. Metadata upserts remain global within the caller's authorization scope; only event,
 * event-reset, and shell streams are narrowed by this set. Older dashboards send no message and
 * retain the legacy all-session stream for rolling compatibility. */
export interface UiSessionSubscriptionsMessage {
  type: "session_subscriptions";
  /** Monotonic per-WebSocket replacement id. Starts at 1. */
  revision: number;
  sessionIds: string[];
}

/** An authenticated dashboard confirms it received the durable continuation projection. This is
 * deliberately narrower than claiming an OS notification was shown or a human saw it. */
export interface UiBackgroundDeliveryObservedMessage {
  type: "background_delivery_observed";
  sessionId: string;
  continuationId: string;
}

export type UiToControlPlane = UiSessionSubscriptionsMessage | UiBackgroundDeliveryObservedMessage;

/* ========================================================================== */
/* UI -> Control Plane (REST request/response bodies)                          */
/* ========================================================================== */

export interface CreateSessionRequest {
  runnerId: string;
  workspaceId: string;
  /** Optional during rolling upgrades. New clients send the exact durable Project and Location;
   * old clients omit both and the control plane infers only from the exact runner/workspace pair. */
  projectId?: string | null;
  projectLocationId?: string | null;
  agentId: string;
  /** Protocol v170 opaque runner account selection. */
  providerAccountId?: string;
  /** One-shot launch intent. Omitted by older clients and defaults to the structured Direct flow. */
  launchSurface?: "direct" | "native_tui";
  title?: string;
  prompt?: string;
  images?: PromptImageInput[];
  useWorktree?: boolean;
  /** Preferred v60 selection. If supplied, it must belong to runnerId and agrees with useWorktree. */
  executionTargetId?: string;
  /** Cloud-only source session and existing session artifacts to transfer/prove. */
  executionHandoff?: { sourceSessionId?: string; artifactIds?: string[] };
  config?: SessionConfig;
  /** Session role, independent of `config.permissionMode`. Omitted by older clients, which encode
   * an Orchestrator only as the coupled preset value in `config.permissionMode`. A v160 control
   * plane launches a non-strict native Claude Code Orchestrator with the ordinary permission mode
   * (the saved harness default when omitted) and refuses combinations older runners cannot enforce. */
  role?: SessionRole;
  /** Human-owned opt-in. Agent-created children may not set or broaden it. */
  parentControl?: ParentControlMode;
  /** Optional initial typed policy. Only authenticated human creation may provide it. */
  parentControlPolicy?: { decisions: ParentControlDecisionPolicy };
  /** Human-only overrides for the authenticated user's Orchestrator defaults. */
  orchestrator?: OrchestratorCampaignOverrides;
  /** An ad-hoc directory chosen via the remote browser; overrides `workspaceId` when set. */
  workspacePath?: string;
  /** ACP-only session overrides. The control plane validates and persists only secret references. */
  acpSessionContext?: AcpSessionContextConfig;
  /** Protocol v220: the creating Orchestrator's campaign work item. The control plane opens the
   * child's ledger attempt on it before the launch is sent, or creates nothing (#3106). */
  campaignWorkItemId?: string;
}

export interface PromptRequest {
  /** Exact result displayed when these follow-up instructions were submitted. */
  reviewedResultRevision?: string;
  text: string;
  images?: PromptImageInput[];
  config?: SessionConfig;
  slashCommand?: string;
}

/** Which lane a newly admitted prompt took.
 *
 * `immediate` — nothing was running, so the prompt becomes the session's current turn.
 * `steered` — a turn was already running and the provider accepted the message into it, so the
 * agent sees it at its next tool boundary rather than after the turn.
 * `queued` — the session was already busy and could not be steered, so the prompt is held in the
 * session's FIFO and runs once the work ahead of it finishes.
 *
 * A caller that cannot tell these apart cannot tell a delivered message from one parked behind an
 * hour-long turn, which is how a parent Orchestrator and its child deadlocked in issue #1406. */
export type PromptDeliveryLane = "immediate" | "steered" | "queued";

/** Delivery report attached to a successful prompt admission. */
export interface PromptDelivery {
  lane: PromptDeliveryLane;
  /** Session status observed at admission — why the prompt took this lane. */
  admittedFrom: SessionStatus;
  /** Sender-facing explanation, safe to relay verbatim to an agent or a person. */
  detail: string;
}

/** Body of a successful POST /api/sessions/:id/prompt. Additive: it is the SessionView the route
 * has always returned, plus the delivery report. A client reading only SessionView keys is
 * unaffected, and one talking to a control plane that predates this sees `promptDelivery`
 * undefined — which it must report as unknown rather than assume immediate delivery. */
export type PromptAdmissionView = SessionView & { promptDelivery?: PromptDelivery };

/** Body for POST /api/sessions/:id/steer. Exactly one of direct content or promotePromptId is
 * accepted by the route. A fresh submissionId identifies each user action, including promotion. */
export interface SteerRequest {
  reviewedResultRevision?: string;
  submissionId: string;
  turnId: string;
  text?: string;
  images?: PromptImageInput[];
  promotePromptId?: string;
}

/** Explicit user-owned display title. The control plane normalizes whitespace and persists it
 * independently of runner availability; later provider/runner title updates cannot replace it. */
export interface SetSessionTitleRequest {
  title: string;
}

export interface ApproveRequest {
  requestId: string;
  optionId: string | null;
  /** Exact evidence items the human affirmatively inspected before approving a UI gate. */
  evidenceReviewed?: string[];
  /** Exact decision digest from a client that can safely review URI-free artifacts. */
  evidenceReviewDigest?: string;
}

export interface SetColumnRequest {
  column: BoardColumn;
}

export interface SetArchivedRequest {
  archived: boolean;
}

export interface TimedSnoozeScheduleInput {
  /** Omitted for compatibility with clients predating explicit schedule kinds. */
  scheduleKind?: "timed";
  /** Absolute Unix time in milliseconds. The server never reparses the user's expression. */
  scheduledFor: number;
  /** IANA time-zone identifier used to explain the instant and preserve edit intent. */
  timeZone: string;
  /** The exact bounded expression or local datetime entered by the user. */
  originalExpression: string;
}

export interface SomedaySnoozeScheduleInput {
  scheduleKind: "someday";
  scheduledFor?: never;
  timeZone?: never;
  originalExpression: string;
}

export type SnoozeScheduleInput = TimedSnoozeScheduleInput | SomedaySnoozeScheduleInput;

interface SetSessionReminderOptions {
  wakePolicy: SessionReminderWakePolicy;
  /** Required when replacing an existing reminder; rejects stale multi-client edits. */
  expectedRevision?: number;
  /** Identity paired with expectedRevision so a removed-and-recreated reminder cannot be mistaken
   * for the caller's prior reminder when both happen to have the same revision. */
  expectedReminderId?: string;
  /** Makes Snooze Again an exact fired-to-pending replacement. The server requires both
   * optimistic coordinates and a future schedule, and performs the transition atomically. */
  rescheduleFired?: true;
  /** Fired-state facts copied from the caller's observed reminder only when Undo restores it.
   * The server requires an optimistic revision and validates both bounded fields. */
  restoreFired?: {
    firedAt: number;
    wakeReason: SessionReminderWakeReason;
  };
}

export type SetSessionReminderRequest = SnoozeScheduleInput & SetSessionReminderOptions;

/** Body for POST /api/sessions/:id/workspace — re-file a session under a workspace ("Move to
 * project"). null ⇒ back to the "Chats" bucket. */
export interface SetWorkspaceRequest {
  workspaceId: string | null;
}

/** Create a durable Project independently of its sessions and Locations. */
export interface CreateProjectRequest {
  name: string;
  /** Explicit owner. Omitted only for compatibility with older clients. */
  owner?: ResourceOwner;
  /** Retry identity (#3468): 1-128 letters, digits, `-` or `_`. A repeat from the same human
   * within `PROJECT_CREATION_REQUEST_WINDOW_MS` returns the project the first request created;
   * asking for another name or access with it is refused. Honored only where the snapshot
   * advertises `idempotentProjectCreation`; older control planes ignore it. */
  requestId?: string;
}

/** How long a control plane advertising `idempotentProjectCreation` remembers a project request id
 * (#3468). The capability promises at least this window: shortening it needs a new capability,
 * since clients stop offering a safe retry against this value. */
export const PROJECT_CREATION_REQUEST_WINDOW_MS = 24 * 60 * 60_000;

/** Rename and/or show/hide a durable Project. Omitted fields remain unchanged. */
export interface UpdateProjectRequest {
  /** Human-managed defaults; null removes them so omitted child limits can remain unlimited. */
  childSessionDefaults?: ChildSessionDefaults | null;
  /** Explicit human opt-in; omitted leaves the saved policy unchanged. */
  memorySharing?: ProjectMemorySharing;
  name?: string;
  hidden?: boolean;
}

/** Link an exact runner/workspace Location to a Project. */
export interface AddProjectLocationRequest {
  runnerId: string;
  workspaceId: string;
}

/** Register a new folder-backed workspace and link it directly to one durable Project. */
export interface CreateProjectLocationRequest {
  runnerId: string;
  name: string;
  path: string;
  /** Explicit owner. Omitted only for compatibility with older clients. */
  owner?: ResourceOwner;
}

export interface AccessScopeAffectedProject {
  projectId: string;
  name: string;
}

/** Exact, server-derived impact that must be shown before changing Project or Location access. */
export interface AccessScopeChangePreview {
  resource: "project" | "workspace";
  resourceId: string;
  runnerId?: string;
  currentScope: ResourceScope;
  targetScope: ResourceScope;
  affectedProjects: AccessScopeAffectedProject[];
  activeSessionCount: number;
  totalSessionCount: number;
  sessionsToNarrow: number;
  compatible: boolean;
  reason?: string;
  /** Binds confirmation to the exact relationships, sessions, and scopes inspected by the server. */
  confirmationToken?: string;
}

/** Content-safe, durable evidence for one committed Project or Location scope transition. */
export interface AccessScopeAuditView {
  scopeChangeId: string;
  mutationAuditId?: string;
  actorId: string;
  userId: string;
  deviceId?: string;
  organizationId: string;
  resource: "project" | "workspace";
  resourceId: string;
  runnerId?: string;
  currentScope: ResourceScope;
  targetScope: ResourceScope;
  affectedProjectIds: string[];
  activeSessionIds: string[];
  sessionIds: string[];
  narrowedSessionIds: string[];
  createdAt: number;
}

export interface UpdateAccessScopeRequest {
  owner: ResourceOwner;
  confirmationToken: string;
}

/** @deprecated Rolling-compatibility request for older clients. New clients add a shared
 * Location membership to the target Project and remove the source membership separately. */
export interface MoveProjectLocationRequest {
  locationId: string;
}

/** Path parameter input used by clients removing a Location link. */
export interface RemoveProjectLocationRequest {
  locationId: string;
}

/** Body for PATCH /api/projects/:id/locations/:locationId: the Location's name in this Project.
 * Trimmed; an empty name is refused. */
export interface RenameProjectLocationRequest {
  name: string;
}

/** Path parameter input used by clients choosing a Project's default Location. */
export interface SetDefaultProjectLocationRequest {
  locationId: string;
}

/** Assign a session to a durable Project. The server resolves the session's exact compatible
 * Location; null explicitly moves it to No Project. */
export interface SetProjectRequest {
  projectId: string | null;
  /** Explicitly register/link an adopted session's existing Location when the target Project does
   * not own it yet. The route requires Project-management permission before honoring this flag. */
  linkLocation?: boolean;
}

/** Body for POST /api/sessions/:id/git — the action plus its parameters. */
export interface GitActionRequest {
  action: GitAction["kind"];
  requestUrl?: string;
  /** For summary: the paired status read's `statusCollection` (#5222). */
  reuseStatusCollection?: string;
  /** For diff. */
  scope?: GitDiffScope;
  /** For commit. */
  message?: string;
  /** For commit: force commit-everything even when hunks are staged. */
  all?: boolean;
  /** For commit: the client's belief about whether anything is staged (GIT_STALE guard). */
  expectStaged?: boolean;
  /** For open_pr. */
  title?: string;
  body?: string;
  branch?: string;
  /** For stage_hunk / stage_lines. */
  direction?: "stage" | "unstage";
  filePath?: string;
  hunkIndex?: number;
  /** For stage_lines: unique source-hunk line indices (only +/- lines are accepted). */
  lineIndices?: number[];
  diffHash?: string;
}

export interface RunnersResponse {
  runners: RunnerView[];
}

/** Body for POST /api/boxes — bootstrap a runner on a remote machine over SSH. */
export interface AddBoxRequest {
  /** User-owned Machine name shown throughout the dashboard. */
  displayName?: string;
  /** SSH target, e.g. `user@host`. */
  sshTarget: string;
  sshPort?: number;
  /** Optional workspace path on the box; defaults to the box's home directory. */
  workspacePath?: string;
}

export interface BoxesResponse {
  boxes: BoxView[];
}

/** A connectable host parsed from the dashboard machine's ~/.ssh/config, offered for import in
 * "Add a box". Wildcard-pattern Host entries are excluded. */
export interface SshConfigHost {
  /** The `Host` alias. */
  host: string;
  /** Resolved `HostName`, if the config sets one. */
  hostName?: string;
  user?: string;
  port?: number;
}

export interface BoxResponse {
  box: BoxView;
}

export interface SessionsResponse {
  sessions: SessionView[];
}

export interface ProjectsResponse {
  projects: ProjectView[];
}

export interface ProjectResponse {
  project: ProjectView;
}

export interface DeleteProjectResponse {
  deleted: true;
}

export interface ArchiveProjectSessionsResponse {
  project: ProjectView;
  /** Updated sessions are returned so clients can offer the established archive undo flow. */
  sessions: SessionView[];
  /** Exact sessions changed from unarchived to archived by this atomic operation.
   * Absent on Project-capable control planes released before exact archive undo support. */
  archivedSessionIds?: string[];
  /** Sessions whose provider stop must be confirmed before the server files them as archived. */
  pendingSessionIds?: string[];
  /** Sessions whose Stop operation failed without proving runtime capacity was released. */
  failedSessionIds?: string[];
}

/** Text-only composer recall, independent of the transcript window. Entries are chronological. */
export interface SessionPromptHistoryEntry {
  seq: number;
  text: string;
  turnId?: string;
  submissionId?: string;
}

export interface SessionPromptHistoryPage {
  prompts: SessionPromptHistoryEntry[];
  eventEpoch: number;
  nextBefore?: number;
  hasMore: boolean;
  cacheComplete: boolean;
}

/** One message the person typed, as the transcript minimap lists it (#8). */
export interface SessionPromptOutlineEntry {
  seq: number;
  /** One line, clipped. Empty for a message that carried only attachments. */
  text: string;
}

export interface SessionPromptOutline {
  /** Oldest first. Prompts Wollipog sent on its own are left out. */
  prompts: SessionPromptOutlineEntry[];
  /** Older prompts exist beyond the outline's bound. */
  truncated: boolean;
  eventEpoch: number;
  cacheComplete: boolean;
}

export interface SessionPromptReply {
  seq: number;
  eventEpoch: number;
  /** The start of the turn's last top-level reply, as Markdown; null when it has none. */
  reply: string | null;
  /** The turn is over and all of it is stored, so the reply will not change. */
  final: boolean;
  /** The turn is the one the session is working on, so any reply so far is not its answer. */
  running: boolean;
}

export interface SessionEventsResponse {
  events: SessionEvent[];
  /** Opt-in current-turn opening: the visible prefix starts here, never at the tail. Zero means
   * the cache is empty. An absent semantic anchor is reported by turnAligned=false. */
  turnStartSeq?: number;
  /** Point-in-time cached tail of an opening or forward read. A prefix is incomplete while
   * hasMoreLater is true, even when cacheComplete proves that the server has finished hydrating its
   * cache. Absent on forward reads of older control planes. */
  tailSeq?: number;
  hasMoreLater?: boolean;
  /** CP-owned replacement generation for stale-page rejection. Absent on legacy control planes. */
  eventEpoch?: number;
  /** CP event seq to pass as `after` for the next cached page. */
  nextAfter?: number;
  /** More rows were already cached at the response's point-in-time read. */
  hasMoreCached?: boolean;
  /** The contiguous runner cursor reached the last runner tail known for this generation. */
  cacheComplete?: boolean;
  /** Backward reads only: CP event seq to pass as `before` for the next older page. Absent when
   * no rows were returned, since an empty page carries no cursor to page below. */
  nextBefore?: number;
  /** Backward reads only: older cached rows exist below this page's oldest returned seq. */
  hasMoreOlder?: boolean;
  /** Backward reads that requested turn alignment: whether the page begins at a user-anchored turn
   * start. False when no anchor was within the extension cap, so the page begins mid-turn. */
  turnAligned?: boolean;
  /** Read-local authoritative runner rows. These are never CP events or CP paging cursors. */
  preview?: SessionHistoryPreview;
}

/** Bounded conversion of a frozen read-local range to proven control-plane identities. */
export interface SessionHistoryHandoff extends SessionEventsResponse {
  windowStartSeq: number;
  windowEndSeq: number;
  anchorSeq: number;
  hasMoreHandoff: boolean;
  identities: { runnerSeq: number; seq: number }[];
}

export interface SessionHistoryPreview {
  eventEpoch: number;
  logEpoch: number;
  throughSeq: number;
  turnStartSeq: number;
  events: { seq: number; ts: number; payload: SessionEventPayload }[];
  nextAfterSeq: number;
  hasMore: boolean;
}

export interface SessionResponse {
  session: SessionView;
}

export interface SideChatResponse {
  sideChat: SideChatView | null;
}

/**
 * Creating a side chat is idempotent by default: an existing relationship is returned rather than
 * replaced. `replaceEnded` is the recovery path for a child that reached a terminal state — it
 * unlinks that child (which is retained as an ordinary archived session, transcript and worktree
 * intact) and starts a fresh one. It is refused while the current child is still alive.
 */
export interface CreateSideChatRequest {
  replaceEnded?: boolean;
}

/* ========================================================================== */
/* Helpers                                                                     */
/* ========================================================================== */

/** Parse a JSON websocket frame into T, or return null on malformed input. */
export function parseMessage<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export const TERMINAL_STATUSES: SessionStatus[] = ["completed", "failed", "stopped"];

export function isTerminal(status: SessionStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export type { PacedVideoReviewReceipt, PacedVideoReviewDelivery, PacedVideoReviewBatchDelivery, PacedVideoTransportGrant, DelegatedVideoEvidenceReference, OperatorVideoValidationPurpose } from "./paced-video-review.js";

export { PACED_VIDEO_REVIEW_BATCH_LIMITS, PACED_VIDEO_REVIEW_MIN_PROTOCOL, PACED_VIDEO_REVIEW_CONTRACT_ID,
  validPacedVideoReviewPeerContract, supportsPacedVideoReviewPeer } from "./paced-video-review.js";
export type { PacedVideoReviewPeerContract } from "./paced-video-review.js";
export { PACED_VIDEO_REVIEW_WINDOW_LIMITS, pacedVideoReviewWindowPlan, pacedVideoReviewWindowPlanBody, mediaReviewerAttestationBody,
  parsePacedVideoReviewWindowNotes, validPacedVideoReviewWindowNotes } from "./paced-video-review-windows.js";
export type { PacedVideoReviewWindow, PacedVideoReviewWindowPlan, PacedVideoReviewWindowNotes, PacedVideoReviewWindowLimits,
  ClaudeMediaReviewerAttestation, MediaReviewDispatch, MediaReviewDispatchReceipt, MediaReviewFinished } from "./paced-video-review-windows.js";
export type { MediaDispatchFenceIdentity, MediaNeverDispatchedFence } from "./media-dispatch-fence.js";
export type { MediaActiveStopIdentity, MediaActiveStopRequest, MediaActiveStopAcknowledgement } from "./media-active-stop.js";
export { mediaActiveStopIdentityBody, mediaActiveStopRequestBody, mediaActiveStopAcknowledgementBody } from "./media-active-stop.js";
export { validMediaDispatchFenceIdentity, mediaDispatchFenceBody, validMediaNeverDispatchedFence } from "./media-dispatch-fence.js";

export { compareManagedModelVersions, isManagedModelChoice, launchModelChoice, managedModelChoiceId, managedModelChoiceLabel, managedModelChoices,
  managedModelFamilyLabel, resolveManagedModelChoice } from "./managed-model-choice.js";
