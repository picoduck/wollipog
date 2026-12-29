import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalChoiceRefusal,
  oneActionApprovalOption,
  forgeActionBranchName,
  queueHoldReason,
  validProviderHomeLaunchRefusal,
  validProviderHomeWait,
  validWorktreeSwitch,
  isProviderLoginFailureCode,
  isSessionLaunchFailureCode,
  PROVIDER_LOGIN_FAILURE_CODES,
  queueHoldRecoveryAction,
  sessionHolds,
  worktreeRecoveryAction,
  agentContextKey,
  CONTROL_PLANE_API_VERSION,
  CONTROL_PLANE_CAPABILITIES,
  CONTROL_PLANE_SERVICE,
  isControlPlaneService,
  isDurableSessionCommandErrorCode,
  isTerminalDurableDeliveryState,
  machineSkillAdoptionRecoveryRequirement,
  machineSkillAdoptionRequirement,
  DURABLE_DELIVERY_STATES,
  type DurableDeliveryState,
  LEGACY_CONTROL_PLANE_SERVICE,
  LEGACY_POLICY_HOOK_POLL_CAPABILITY_HEADER,
  POLICY_HOOK_POLL_CAPABILITY_HEADER,
  advertisesOrchestratorAdditiveRole,
  PROTOCOL_VERSION,
  PACED_VIDEO_REVIEW_MIN_PROTOCOL,
  PACED_VIDEO_REVIEW_CONTRACT_ID,
  supportsPacedVideoReviewPeer,
  UNIVERSAL_QUESTION_TEXT_MIN_PROTOCOL,
  SESSION_NAMING_CLEANUP_BUDGET_MS,
  SESSION_NAMING_GENERATION_BUDGET_MS,
  SESSION_NAMING_PREPARATION_BUDGET_MS,
  SESSION_NAMING_RUNNER_BUDGET_MS,
  SESSION_NAMING_SUPERVISION_MARGIN_MS,
  SESSION_NAMING_TRANSPORT_MARGIN_MS,
  SESSION_WORKTREE_CREATE_CLIENT_TIMEOUT_MS,
  SESSION_WORKTREE_CREATE_RUNNER_TIMEOUT_MS,
  providerAuthenticationReceiptCode,
  projectRunnerMessageForProtocol,
  projectSessionEventPayloadForProtocol,
  sessionNamingAgentFailureCode,
  sessionEventWireProjectionRequiredForProtocol,
  sessionEventWireProjectionVariant,
  SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET,
  SESSION_EVENT_WIRE_PROJECTION_VARIANTS,
  CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL,
  PROJECT_LOCATION_INSPECTION_FAILURES,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  WOLLIPOG_CONTROL_PLANE_SERVICE,
  WOLLIPOG_POLICY_HOOK_POLL_CAPABILITY_HEADER,
  normalizeSourcePath,
  parseSourceLocation,
  runnerCapabilityRequirement,
  runnerCapabilityRequirementDetails,
  runnerCapabilityRequirementError,
  orchestratorChildHarnessRequirement,
  orchestratorExecutionPolicyRequirement,
  orchestratorIntegrationIsolationRequirement,
  runnerSupportsProtocol,
  campaignStatusTerminal,
  BOARD_COLUMNS,
  archiveRequiresStop,
  scopeAudienceContained,
  columnForStatus,
  isTerminal,
  isSupportedAgentQuestion,
  TERMINAL_STATUSES,
  parseMessage,
  DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH,
  validateQuestionAnswers,
  summarizeQuestionAnswers,
  type AgentQuestion,
  QUESTION_ANSWER_SUMMARY_TEXT_MAX_LENGTH,
  validateQuestionFreeText,
  validatePromptImageInputs,
  promptImageCount,
  providerSupportsConversationFork,
  isOrchestratorOnlyCapabilities,
  mergeSessionCapabilities,
  nativeTuiHasTrackedGuardrails,
  type SessionStatus,
  type AgentCapabilities,
  type AgentDefinition,
  type AgentSlashCommand,
  type BoardColumn,
  type ControlPlaneToRunner,
  type ControlPlaneToUi,
  type CreateSessionRequest,
  type AutomationRunnerTarget,
  type ProjectLocationView,
  type ProjectView,
  type PendingPromptView,
  type ResolveSteeringAttemptMessage,
  type ResolveSteeringAttemptResultMessage,
  type RunnerToControlPlane,
  type SteerRequest,
  type SteerSessionMessage,
  type SteerSessionResultMessage,
  type SessionView,
  type SteeringAttemptView,
  type InvokeSessionCommandMessage,
  type InvokeSessionCommandRequest,
  type SessionCommandInvocationResultMessage,
  type SessionCommandInvocationUpdateMessage,
  type SessionCommandInvocationView,
  type UiSnapshotMessage,
  type ResourceScope,
  type DurableSessionCommandErrorCode,
  type EditQueuedPromptMessage,
  type EditQueuedPromptResultMessage,
  type ReadQueuedPromptMessage,
  type ReadQueuedPromptResultMessage,
  validProviderCredentialImportCapability,
} from "./index.js";

test("private media compatibility stays unadvertised and cannot borrow public221,222 or223", () => {
  const metadata = { id: PACED_VIDEO_REVIEW_CONTRACT_ID, revision: 1 };
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.backgroundRetryExhaustion, 221);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.boundedSessionEventReads, 222);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.sessionReviewJob, 223);
  assert.equal(PACED_VIDEO_REVIEW_MIN_PROTOCOL, 223);
  assert.ok(Object.values(RUNNER_CAPABILITY_MIN_PROTOCOL).every((value) => value <= PROTOCOL_VERSION));
  for (const version of [undefined, null, "223", NaN, Infinity, 223.5, 221, 222]) {
    assert.equal(supportsPacedVideoReviewPeer(version, metadata), false);
  }
  for (const version of [223, 224, 999]) {
    assert.equal(supportsPacedVideoReviewPeer(version, metadata), true, "compatibility only, not runtime readiness");
    for (const claim of [undefined, null, true, [], {}, { id: "other", revision: 1 },
      { ...metadata, revision: 2 }, { ...metadata, ready: true }, { ...metadata, [Symbol("hidden")]: true }]) {
      assert.equal(supportsPacedVideoReviewPeer(version, claim), false);
    }
  }
  let read = 0;
  const accessorClaim = { get id() { read++; return PACED_VIDEO_REVIEW_CONTRACT_ID; }, revision: 1 };
  assert.equal(supportsPacedVideoReviewPeer(223, accessorClaim), false);
  assert.equal(read, 0, "metadata validation cannot execute caller accessors");
  assert.equal(supportsPacedVideoReviewPeer(223, new Proxy({}, { ownKeys() { throw new Error("unknown"); } })), false);
});

test("agent context identity ignores JSON property order", () => {
  assert.equal(agentContextKey({ kind: "wsl", distro: "Ubuntu" }),
    agentContextKey({ distro: "Ubuntu", kind: "wsl" }));
  assert.notEqual(agentContextKey({ kind: "native" }), agentContextKey({ kind: "wsl", distro: "Ubuntu" }));
});

test("Native TUI guardrail detection follows persisted positive-limit semantics", () => {
  assert.equal(nativeTuiHasTrackedGuardrails({}), false);
  assert.equal(nativeTuiHasTrackedGuardrails({ costBudgetUsd: 0, maxToolCalls: 0.9, costCheckpointsUsd: [] }), false);
  assert.equal(nativeTuiHasTrackedGuardrails({ costBudgetUsd: 1 }), true);
  assert.equal(nativeTuiHasTrackedGuardrails({ maxToolCalls: 1 }), true);
  assert.equal(nativeTuiHasTrackedGuardrails({ costCheckpointsUsd: [0.5] }), true);
});

const DURABLE_SESSION_COMMAND_ERROR_CODES = [
  "COMMAND_ID_CONFLICT",
  "COMMAND_EXPIRED",
  "INVALID_COMMAND",
  "SESSION_NOT_FOUND",
  "QUEUE_FULL",
  "COMMAND_CANCELLED",
  "PROVIDER_AUTHENTICATION_REQUIRED",
  "WORKTREE_RECOVERY_REQUIRED",
  "RECEIPT_STORE_FULL",
] as const satisfies readonly DurableSessionCommandErrorCode[];

test("durable session command error-code validation accepts protocol values and fails closed", () => {
  for (const code of DURABLE_SESSION_COMMAND_ERROR_CODES) {
    assert.equal(isDurableSessionCommandErrorCode(code), true, code);
  }
  assert.equal(isDurableSessionCommandErrorCode("UNKNOWN_CODE"), false);
  assert.equal(isDurableSessionCommandErrorCode("toString"), false, "prototype properties are not codes");
  assert.equal(isDurableSessionCommandErrorCode(null), false);
});

/** Two guards keep this classification complete. `satisfies Record<DurableDeliveryState, boolean>`
 * fails `pnpm typecheck` when a state is missing here, because this package's tests are typechecked
 * (`tsconfig.test.json`). The runtime assertion below enumerates the exported
 * `DURABLE_DELIVERY_STATES` and fails the test run as well, so the check still holds wherever tests
 * run without a typecheck. */
const EXPECTED_TERMINALITY = {
  // Delivery may still run: pending work the user can cancel or wait out.
  pending: false,
  queued: false,
  // Delivery has stopped: a settled receipt, dismissible and never pending work.
  failed: true,
  uncertain: true,
} as const satisfies Record<DurableDeliveryState, boolean>;

test("terminal durable delivery covers exactly the settled states", () => {
  assert.deepEqual(
    [...DURABLE_DELIVERY_STATES].sort(),
    Object.keys(EXPECTED_TERMINALITY).sort(),
    "every delivery state the protocol defines is classified by this test, and no extra one is",
  );
  for (const state of DURABLE_DELIVERY_STATES) {
    assert.equal(isTerminalDurableDeliveryState(state), EXPECTED_TERMINALITY[state], state);
  }
  assert.equal(isTerminalDurableDeliveryState(undefined), false,
    "an entry with no durable delivery state is a live runner queue entry, not a receipt");
});

test("control-plane discovery accepts both service markers while emission uses Wollipog", () => {
  assert.equal(CONTROL_PLANE_API_VERSION, 1);
  assert.equal(CONTROL_PLANE_SERVICE, "wollipog-control-plane");
  assert.equal(CONTROL_PLANE_SERVICE, WOLLIPOG_CONTROL_PLANE_SERVICE);
  assert.equal(LEGACY_CONTROL_PLANE_SERVICE, "misko-agent-manager-control-plane");
  assert.equal(WOLLIPOG_CONTROL_PLANE_SERVICE, "wollipog-control-plane");
  assert.equal(isControlPlaneService(LEGACY_CONTROL_PLANE_SERVICE), true);
  assert.equal(isControlPlaneService(WOLLIPOG_CONTROL_PLANE_SERVICE), true);
  assert.equal(isControlPlaneService("other"), false);
  assert.deepEqual(CONTROL_PLANE_CAPABILITIES, ["remote-instance-v1"]);
});

test("policy-hook producers use the Wollipog header while legacy acceptance remains explicit", () => {
  assert.equal(POLICY_HOOK_POLL_CAPABILITY_HEADER, WOLLIPOG_POLICY_HOOK_POLL_CAPABILITY_HEADER);
  assert.equal(LEGACY_POLICY_HOOK_POLL_CAPABILITY_HEADER, "x-mam-hook-poll-capability");
});

/* All SessionStatus values, kept in sync with the union in index.ts. */
const ALL_STATUSES: SessionStatus[] = [
  "queued",
  "starting",
  "running",
  "input_required",
  "idle",
  "completed",
  "failed",
  "stopped",
];

/* Expected status -> column mapping, per columnForStatus. */
const EXPECTED_COLUMN: Record<SessionStatus, BoardColumn> = {
  queued: "queued",
  starting: "running",
  running: "running",
  input_required: "input_required",
  idle: "review",
  completed: "done",
  failed: "done",
  stopped: "done",
};

test("machine skill adoption is capability-gated per platform", () => {
  assert.deepEqual(machineSkillAdoptionRequirement("linux")?.capability, "machineSkillAdoption");
  assert.deepEqual(machineSkillAdoptionRequirement("macos")?.capability, "nativeMacosMachineSkillAdoption");
  assert.deepEqual(machineSkillAdoptionRequirement("windows")?.capability, "nativeWindowsMachineSkillAdoption");
  assert.deepEqual(machineSkillAdoptionRequirement("windows", { kind: "wsl", distro: "Ubuntu" })?.capability,
    "wslMachineSkillAdoption");
  assert.equal(machineSkillAdoptionRequirement("linux", { kind: "wsl", distro: "Ubuntu" }), null);
  assert.equal(machineSkillAdoptionRequirement(undefined), null);
  assert.deepEqual(machineSkillAdoptionRecoveryRequirement("linux")?.capability, "machineSkillAdoptionRecovery");
  assert.deepEqual(machineSkillAdoptionRecoveryRequirement("macos")?.capability, "nativeMacosMachineSkillAdoption");
  assert.deepEqual(machineSkillAdoptionRecoveryRequirement("windows")?.capability, "nativeWindowsMachineSkillAdoption");
  assert.equal(machineSkillAdoptionRecoveryRequirement(undefined), null);
});

test("older peers never receive display-only live Claude usage, but still account republished requests", () => {
  const provisional = { kind: "token_usage" as const, model: "claude-opus-5", inputTokens: 3, outputTokens: 2, liveUsage: "provisional" as const };
  const republished = { ...provisional, liveUsage: "republished" as const };
  const settledResult = { kind: "token_usage" as const, costUsd: 0.01, costIsEstimate: true as const, liveUsage: "settled" as const };
  for (const version of [undefined, 214, 215]) {
    assert.equal(projectSessionEventPayloadForProtocol(provisional, version), null);
    assert.equal(projectSessionEventPayloadForProtocol({ kind: "token_usage", liveUsage: "settled" }, version), null);
    assert.deepEqual(projectSessionEventPayloadForProtocol(republished, version), { kind: "token_usage", model: "claude-opus-5", inputTokens: 3, outputTokens: 2 });
    assert.deepEqual(projectSessionEventPayloadForProtocol(settledResult, version), { kind: "token_usage", costUsd: 0.01, costIsEstimate: true });
  }
  assert.equal(projectSessionEventPayloadForProtocol(provisional, 216), provisional);
});

test("campaign review sessions require accounting-aware runners", () => {
  assert.equal(runnerSupportsProtocol(231, "campaignReviewSessions"), false);
  assert.equal(runnerSupportsProtocol(232, "campaignReviewSessions"), true);
});

test("provider-HOME launch refusals require v233 runners", () => {
  assert.equal(runnerSupportsProtocol(232, "providerHomeLaunchRefusals"), false);
  assert.equal(runnerSupportsProtocol(233, "providerHomeLaunchRefusals"), true);
});

test("a provider-HOME launch refusal is accepted only when well formed and content-free", () => {
  const refusal = { code: "foreign_owner", provider: "claude", providerAccountId: "work", providerAccountLabel: "Work", detectedAt: 5 };
  assert.deepEqual(validProviderHomeLaunchRefusal(refusal), refusal);
  assert.deepEqual(validProviderHomeLaunchRefusal({ code: "busy", provider: "codex", detectedAt: 0 }),
    { code: "busy", provider: "codex", detectedAt: 0 }, "the runner's own HOME names no account");
  for (const invalid of [
    null, [], "busy",
    { ...refusal, code: "cancelled" },
    { ...refusal, provider: "pi" },
    { ...refusal, detectedAt: Number.NaN },
    { ...refusal, home: "/home/user/.claude" },
    { ...refusal, providerAccountId: "../work" },
    { ...refusal, providerAccountLabel: "" },
    { ...refusal, providerAccountLabel: "x".repeat(201) },
    { code: "busy", provider: "claude", providerAccountLabel: "Work", detectedAt: 1 },
  ]) assert.equal(validProviderHomeLaunchRefusal(invalid), null, JSON.stringify(invalid));
});

test("waiting for a busy provider account requires v248 runners", () => {
  assert.equal(runnerSupportsProtocol(247, "providerHomeWait"), false);
  assert.equal(runnerSupportsProtocol(248, "providerHomeWait"), true);
  assert.equal(runnerSupportsProtocol(247, "providerHomeForkRefusals"), false);
  assert.equal(runnerSupportsProtocol(248, "providerHomeForkRefusals"), true);
});

test("a provider-HOME wait is accepted only when well formed and content-free", () => {
  const wait = { provider: "claude", cause: "holder_alive", providerAccountId: "work", providerAccountLabel: "Work", waitingSince: 5, waitUntil: 10 };
  assert.deepEqual(validProviderHomeWait(wait), wait);
  assert.deepEqual(validProviderHomeWait({ provider: "codex", waitingSince: 0, waitUntil: 0 }),
    { provider: "codex", waitingSince: 0, waitUntil: 0 }, "the runner's own HOME names no account");
  for (const invalid of [
    null, [], "busy",
    { ...wait, provider: "pi" },
    { ...wait, cause: "no_reboot_proof" },
    { ...wait, waitingSince: Number.NaN },
    { ...wait, waitUntil: 4 },
    { ...wait, home: "/home/user/.claude" },
    { ...wait, providerAccountId: "../work" },
    { ...wait, providerAccountLabel: "" },
    { provider: "claude", providerAccountLabel: "Work", waitingSince: 1, waitUntil: 2 },
  ]) assert.equal(validProviderHomeWait(invalid), null, JSON.stringify(invalid));
});

test("a provider sign-in failure code is accepted only from the closed set (#3519)", () => {
  assert.deepEqual(PROVIDER_LOGIN_FAILURE_CODES, ["account_already_on_machine", "unrecognized"]);
  assert.equal(isProviderLoginFailureCode("account_already_on_machine"), true);
  assert.equal(isProviderLoginFailureCode("unrecognized"), true);
  for (const value of ["", "Account_Already_On_Machine", "account_already_on_machine ", "unknown_code", 1, null, undefined, {}]) {
    assert.equal(isProviderLoginFailureCode(value), false, JSON.stringify(value));
  }
});

test("a worktree switch is accepted only as its exact display shape (#3810)", () => {
  const pending = { phase: "pending", branch: "fix/issue-3810", since: 1_700 };
  assert.deepEqual(validWorktreeSwitch(pending), pending);
  assert.deepEqual(validWorktreeSwitch({ ...pending, phase: "relaunching" }), { ...pending, phase: "relaunching" });
  for (const invalid of [
    null, undefined, [], "pending", { ...pending, phase: "done" }, { ...pending, branch: "" },
    { ...pending, branch: "x".repeat(256) }, { ...pending, branch: "fix\nnext" }, { ...pending, since: -1 },
    { ...pending, since: 1.5 }, { ...pending, path: "/home/user/worktrees/fix" }, { phase: "pending", branch: "fix" },
  ]) assert.equal(validWorktreeSwitch(invalid), null, JSON.stringify(invalid));
});

test("session restart capability overlays controls without freezing the agent catalog", () => {
  const catalog = { models: [], effortLevels: ["high"], slashCommands: [], supportsImages: true, supportsApprovals: true };
  for (const restartResumesConversation of [true, false]) {
    assert.deepEqual(mergeSessionCapabilities(catalog, { restartResumesConversation }),
      { ...catalog, restartResumesConversation });
  }
  const marker = { ...catalog, effortLevels: [], permissionModes: ["orchestrator"],
    elicitation: { orchestrator: ["none" as const] } };
  assert.equal(mergeSessionCapabilities(marker, { restartResumesConversation: false }), undefined,
    "a session lifecycle fact cannot turn a catalog-only ACP marker into negotiated controls");
});

test("public runner capability floors retain their recorded version boundaries", () => {
  // The ledger tests verify the current version; these historical floors do not move with it.
  assert.equal(runnerSupportsProtocol(333, "providerAccountSelectionPolicy"), false);
  assert.equal(runnerSupportsProtocol(334, "providerAccountSelectionPolicy"), true);
  assert.equal(runnerSupportsProtocol(331, "childQuestions"), false);
  assert.equal(runnerSupportsProtocol(332, "childQuestions"), true);
  assert.equal(runnerSupportsProtocol(334, "parallelWorktreeReviews"), false);
  assert.equal(runnerSupportsProtocol(335, "parallelWorktreeReviews"), true);
  assert.equal(runnerSupportsProtocol(336, "providerAccountAgentChoice"), false);
  assert.equal(runnerSupportsProtocol(337, "providerAccountAgentChoice"), true);
  // A runner reports an evidence-less retirement fence from v331 (#4331).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRetirementHold, 331);
  assert.equal(runnerSupportsProtocol(330, "campaignRetirementHold"), false);
  // A consumed merge is watched until it lands only on a v330 runner (#4323).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.mergeClosureWatch, 330);
  assert.equal(runnerSupportsProtocol(329, "mergeClosureWatch"), false);
  assert.equal(runnerSupportsProtocol(330, "mergeClosureWatch"), true);
  // A Location joins a campaign only on a runner that can perform all of its gates (#4319). Each gate
  // done through a Location is a capability named `location*`, so a new one that raises the highest
  // floor without raising the campaign's fails here. One named otherwise would not; name it so.
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.campaignLocationGates, CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL);
  const locationGates = Object.entries(RUNNER_CAPABILITY_MIN_PROTOCOL).filter(([name]) => name.startsWith("location")).map(([name, floor]) => [name, floor] as const);
  assert.deepEqual(locationGates.map(([name]) => name).sort(), ["locationForgeObservation", "locationIssueClosure", "locationIssuePublication"]);
  assert.equal(CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL, Math.max(...locationGates.map(([, floor]) => floor)));
  assert.equal(runnerSupportsProtocol(CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL - 1, "campaignLocationGates"), false);
  assert.equal(runnerSupportsProtocol(CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL, "campaignLocationGates"), true);
  assert.match(PROJECT_LOCATION_INSPECTION_FAILURES.runner_below_gates, new RegExp(`protocol version ${CAMPAIGN_LOCATION_GATES_MIN_PROTOCOL} or newer`, "u"));
  // A publication created through a Location needs a v327 runner there (#4119).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssuePublication, 327);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssuePublication - 1, "locationIssuePublication"), false);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssuePublication, "locationIssuePublication"), true);
  // Forge facts read through a Location need a v326 runner there (#4119).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.locationForgeObservation, 326);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.locationForgeObservation - 1, "locationForgeObservation"), false);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.locationForgeObservation, "locationForgeObservation"), true);
  // A closure through a Location needs a v323 runner there (#4119).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssueClosure, 323);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssueClosure - 1, "locationIssueClosure"), false);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssueClosure, "locationIssueClosure"), true);
  // An epic in another repository is resolved through a v322 Location's runner (#4118).
  assert.equal(runnerSupportsProtocol(321, "repositoryQualifiedEpics"), false);
  assert.equal(runnerSupportsProtocol(322, "repositoryQualifiedEpics"), true);
  // A control plane reads a proposal's repository list from v320 (#4117).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryLimits, 320);
  // Another repository's proposed issues are read through a v318 Location's runner (#4118).
  assert.equal(runnerSupportsProtocol(317, "repositoryQualifiedProposals"), false);
  assert.equal(runnerSupportsProtocol(318, "repositoryQualifiedProposals"), true);
  // Merges on every reported check need a v315 runner to read them (#4119).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.githubMergeChecksBasis, 315);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.githubMergeChecksBasis - 1, "githubMergeChecksBasis"), false);
  assert.equal(runnerSupportsProtocol(RUNNER_CAPABILITY_MIN_PROTOCOL.githubMergeChecksBasis, "githubMergeChecksBasis"), true);
  // A scope proposal's constraint check (#4282) is a typed Decision call, sent only to a v307 runner.
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.typedDecisionQuestions, 307);
  // Only a v308 runner sends a structured scope proposal, and only to a v308 control plane (#4282).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.campaignScopeProposals, 308);
  // Only a v307 runner is sent a typed-question Decision call's larger schema and output (#4283).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.typedDecisionQuestions, 307);
  assert.equal(runnerSupportsProtocol(306, "typedDecisionQuestions"), false);
  assert.equal(runnerSupportsProtocol(307, "typedDecisionQuestions"), true);
  // Owner Questions need a v303 control plane and root runner (#4270).
  assert.equal(runnerSupportsProtocol(302, "ownerQuestions"), false);
  assert.equal(runnerSupportsProtocol(303, "ownerQuestions"), true);
  // A runner sends a one-action approval only to a v439 control plane, which refuses a choice.
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals, 439);
  // Only a v302 runner takes a granted issue-number delivery to a live Orchestrator (#4269).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.campaignIssueNumberGrant, 302);
  assert.equal(runnerSupportsProtocol(301, "campaignIssueNumberGrant"), false);
  assert.equal(runnerSupportsProtocol(302, "campaignIssueNumberGrant"), true);
  // Campaign activity statuses reach dashboards from v297 (#4146).
  assert.equal(runnerSupportsProtocol(296, "campaignActivityStatus"), false);
  assert.equal(runnerSupportsProtocol(297, "campaignActivityStatus"), true);
  // An owner rule on a typed decision needs a v296 control plane (#4137).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionOwnerRule, 296);
  // A v294 runner cannot report the closing references of a GitLab merge (#3762).
  assert.equal(runnerSupportsProtocol(294, "gitlabMergeClosingReferences"), false);
  assert.equal(runnerSupportsProtocol(295, "gitlabMergeClosingReferences"), true);
  // Selection floors read issue facts from a v291 runner (#4103).
  assert.equal(runnerSupportsProtocol(290, "campaignIssueFacts"), false);
  assert.equal(runnerSupportsProtocol(291, "campaignIssueFacts"), true);
  // Campaign control metadata is ordered by its own revision on a v310 runner (#3363).
  assert.equal(runnerSupportsProtocol(413, "fullControlCiRerun"), false);
  assert.equal(runnerSupportsProtocol(414, "fullControlCiRerun"), true);
  assert.equal(runnerSupportsProtocol(309, "campaignControlRevision"), false);
  assert.equal(runnerSupportsProtocol(310, "campaignControlRevision"), true);
  // A regular session's Location switch needs a v287 runner and control plane (#4138), and
  // Switch and Continue of the live session a v289 runner.
  assert.equal(runnerSupportsProtocol(286, "sessionLocationSwitch"), false);
  assert.equal(runnerSupportsProtocol(287, "sessionLocationSwitch"), true);
  assert.equal(runnerSupportsProtocol(288, "sessionLocationSwitchLive"), false);
  assert.equal(runnerSupportsProtocol(289, "sessionLocationSwitchLive"), true);
  assert.equal(runnerSupportsProtocol(284, "decisionModel"), false);
  assert.equal(runnerSupportsProtocol(285, "decisionModel"), true);
  assert.equal(runnerSupportsProtocol(283, "forgeDecisionActions"), false);
  assert.equal(runnerSupportsProtocol(284, "forgeDecisionActions"), true);
  assert.equal(runnerSupportsProtocol(287, "campaignRepositoryBoundary"), false);
  assert.equal(runnerSupportsProtocol(288, "campaignRepositoryBoundary"), true);
  // A multi-repository issue scope needs a v313 participant outside the launch repository (#4118).
  assert.equal(runnerSupportsProtocol(312, "repositoryQualifiedIssueScope"), false);
  assert.equal(runnerSupportsProtocol(313, "repositoryQualifiedIssueScope"), true);
  assert.equal(runnerSupportsProtocol(316, "campaignRepositoryAddition"), false);
  assert.equal(runnerSupportsProtocol(317, "campaignRepositoryAddition"), true);
  // Every name Git accepts is tracked, including `+`, `#` and non-ASCII (#4067).
  for (const name of ["agent/s_f0be1d3165d8", "fix/4067-branches", "release/v0.33.0", "feature/foo+bar", "fix/issue#4067", "ok/é"]) {
    assert.equal(forgeActionBranchName(name), true, name);
  }
  for (const name of ["", "-d", "/x", "x/", "a..b", "a//b", ".hidden", "a/.b", "x.lock", "a/b.lock/c", "x.", "a b", "a~1", "a:b",
    "a^b", "a?b", "a*b", "a[b", "a\\b", "a@{b", "@", "a\u0001b", "x".repeat(256)]) {
    assert.equal(forgeActionBranchName(name), false, JSON.stringify(name));
  }
  // Full Control response text rides only on a runner that can carry it (#4063), which also has
  // the owner-decision tools its root guidance names.
  assert.equal(runnerSupportsProtocol(281, "fullControlResponseAttribution"), false);
  assert.equal(runnerSupportsProtocol(282, "fullControlResponseAttribution"), true);
  assert.ok(RUNNER_CAPABILITY_MIN_PROTOCOL.fullControlResponseAttribution >= RUNNER_CAPABILITY_MIN_PROTOCOL.ownerDecisions);
  // Owner decisions need a v281 root runner and control plane (#4064).
  assert.equal(runnerSupportsProtocol(280, "ownerDecisions"), false);
  assert.equal(runnerSupportsProtocol(281, "ownerDecisions"), true);
  assert.equal(runnerSupportsProtocol(278, "workspaceRemoval"), false);
  assert.equal(runnerSupportsProtocol(279, "workspaceRemoval"), true);
  // An epic's closure reads its members only from a runner that returns them (#4060).
  assert.equal(runnerSupportsProtocol(277, "epicClosureMembers"), false);
  assert.equal(runnerSupportsProtocol(278, "epicClosureMembers"), true);
  for (const capability of ["reviewBaseMergeRounds", "fullControlReviewExtensions"] as const) {
    assert.equal(runnerSupportsProtocol(276, capability), false);
    assert.equal(runnerSupportsProtocol(277, capability), true);
  }
  assert.equal(runnerSupportsProtocol(275, "delegatedImageEvidenceReview"), false);
  assert.equal(runnerSupportsProtocol(276, "delegatedImageEvidenceReview"), true);
  assert.equal(runnerSupportsProtocol(274, "campaignHandoffs"), false);
  assert.equal(runnerSupportsProtocol(275, "campaignHandoffs"), true);
  assert.equal(campaignStatusTerminal("verified_complete"), true);
  assert.equal(campaignStatusTerminal("complete_with_handoffs"), true);
  for (const status of ["waiting_human", "active", "blocked", null, undefined] as const) assert.equal(campaignStatusTerminal(status), false);
  // #4146: Complete, Needs Cleanup ends Campaign Elapsed and automatic turns; Campaign Stuck does not.
  assert.equal(runnerSupportsProtocol(296, "campaignActivityStatus"), false);
  assert.equal(runnerSupportsProtocol(297, "campaignActivityStatus"), true);
  assert.equal(campaignStatusTerminal("complete_needs_cleanup"), true);
  assert.equal(campaignStatusTerminal("stuck"), false);
  assert.equal(runnerSupportsProtocol(271, "pullRequestWatch"), false);
  assert.equal(runnerSupportsProtocol(272, "pullRequestWatch"), true);
  assert.equal(runnerSupportsProtocol(269, "runnerProcessingBarriers"), false);
  assert.equal(runnerSupportsProtocol(270, "runnerProcessingBarriers"), true);
  assert.equal(runnerSupportsProtocol(282, "providerAccountReadiness"), false);
  assert.equal(runnerSupportsProtocol(283, "providerAccountReadiness"), true);
  assert.equal(runnerSupportsProtocol(268, "workflowDecisionWithdrawal"), false);
  assert.equal(runnerSupportsProtocol(269, "workflowDecisionWithdrawal"), true);
  assert.equal(runnerSupportsProtocol(267, "campaignFixedBy"), false);
  assert.equal(runnerSupportsProtocol(268, "campaignFixedBy"), true);
  assert.equal(runnerSupportsProtocol(260, "sessionRestartResume"), false);
  assert.equal(runnerSupportsProtocol(262, "sessionRestartResume"), false);
  assert.equal(runnerSupportsProtocol(263, "sessionRestartResume"), true);
  // A v259 runner never receives an import, and a v260 runner only with a valid capability (#3719).
  assert.equal(runnerSupportsProtocol(259, "providerCredentialImport"), false);
  assert.equal(runnerSupportsProtocol(260, "providerCredentialImport"), true);
  assert.equal(validProviderCredentialImportCapability({ version: 1, providers: ["codex"] }), true);
  for (const value of [undefined, null, {}, { version: 2, providers: ["codex"] }, { version: 1, providers: ["claude"] },
    { version: 1, providers: ["codex", "claude"] }, { version: 1, providers: [] }, { version: 1, providers: ["codex"], extra: true }]) {
    assert.equal(validProviderCredentialImportCapability(value), false, JSON.stringify(value));
  }
  // A v259 runner names a launch that failed because its command sandbox cannot start (#3843).
  assert.equal(isSessionLaunchFailureCode("codex_sandbox_unavailable"), true);
  for (const value of ["", "Command_Sandbox_Unavailable", "unknown_code", 1, null, undefined, {}]) {
    assert.equal(isSessionLaunchFailureCode(value), false, JSON.stringify(value));
  }
  // A v257 runner reports a refused Agent TUI open by its sentence alone (#3338).
  assert.equal(runnerSupportsProtocol(257, "providerHomeAgentTuiRefusals"), false);
  assert.equal(runnerSupportsProtocol(258, "providerHomeAgentTuiRefusals"), true);
  // A v255 runner never says that a session is switching worktrees (#3810).
  assert.equal(runnerSupportsProtocol(255, "worktreeSwitchStatus"), false);
  assert.equal(runnerSupportsProtocol(256, "worktreeSwitchStatus"), true);
  // A v254 runner cannot continue a session's own worktree switch after its relaunch (#3810).
  assert.equal(runnerSupportsProtocol(254, "worktreeSwitchContinuation"), false);
  assert.equal(runnerSupportsProtocol(255, "worktreeSwitchContinuation"), true);
  // A v246 runner cannot release a queue hold on request (#3752).
  assert.equal(runnerSupportsProtocol(246, "queueHoldRelease"), false);
  assert.equal(runnerSupportsProtocol(247, "queueHoldRelease"), true);
  // A v241 runner cannot report the closing references of a GitHub merge (#3713).
  assert.equal(runnerSupportsProtocol(241, "githubMergeClosingReferences"), false);
  assert.equal(runnerSupportsProtocol(242, "githubMergeClosingReferences"), true);
  // A v243 runner cannot bind a review session to a GitLab merge request (#3539).
  assert.equal(runnerSupportsProtocol(243, "gitlabReviewSessions"), false);
  assert.equal(runnerSupportsProtocol(244, "gitlabReviewSessions"), true);
  // A v248 runner cannot inspect, close or scope GitLab issues (#3539).
  assert.equal(runnerSupportsProtocol(248, "gitlabCampaignIssues"), false);
  assert.equal(runnerSupportsProtocol(249, "gitlabCampaignIssues"), true);
  // A v425 runner silently ignores campaignPullRequests on GitLab issue closures (#5100).
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.gitlabClosureCampaignPullRequests, 426);
  assert.equal(runnerSupportsProtocol(425, "gitlabClosureCampaignPullRequests"), false);
  assert.equal(runnerSupportsProtocol(426, "gitlabClosureCampaignPullRequests"), true);
  assert.equal(runnerSupportsProtocol(430, "providerBackgroundActivity"), false);
  assert.equal(runnerSupportsProtocol(431, "providerBackgroundActivity"), true);
  assert.equal(runnerSupportsProtocol(235, "agentAutomationCreation"), false);
  assert.equal(runnerSupportsProtocol(236, "agentAutomationCreation"), true);
  // A v238 runner cannot answer the GitLab merge preflight (#3602).
  assert.equal(runnerSupportsProtocol(238, "gitlabMergeDecisions"), false);
  assert.equal(runnerSupportsProtocol(239, "gitlabMergeDecisions"), true);
  // A v229 runner cannot attest Full Control worktree containment (#2940).
  assert.equal(runnerSupportsProtocol(229, "campaignWorktreeContainment"), false);
  assert.equal(runnerSupportsProtocol(230, "campaignWorktreeContainment"), true);
  // A v229 runner refuses a Dismiss Recovery while the provider turn settles (#2940 CR-8.1).
  assert.equal(runnerSupportsProtocol(229, "durableAuthDismissal"), false);
  assert.equal(runnerSupportsProtocol(230, "durableAuthDismissal"), true);
  assert.equal(runnerSupportsProtocol(230, "runnerHistoryRetention"), false);
  assert.equal(runnerSupportsProtocol(231, "runnerHistoryRetention"), true);
  // A v227 runner launches review sessions but neither plans rounds nor validates attempts (#3369).
  assert.equal(runnerSupportsProtocol(227, "reviewRuns"), false);
  assert.equal(runnerSupportsProtocol(228, "reviewRuns"), true);
  assert.equal(runnerSupportsProtocol(236, "postUpvoteReviewExtensions"), false);
  assert.equal(runnerSupportsProtocol(237, "postUpvoteReviewExtensions"), true);
  // A v228 runner cannot inspect or recover a stale provider-HOME lease (#3241).
  assert.equal(runnerSupportsProtocol(228, "providerHomeLeaseRecovery"), false);
  assert.equal(runnerSupportsProtocol(229, "providerHomeLeaseRecovery"), true);
  // A v226 runner has review sessions but cannot delete an isolated session's refs (#3316).
  assert.equal(runnerSupportsProtocol(226, "sessionWorktreeRefDeletion"), false);
  assert.equal(runnerSupportsProtocol(227, "sessionWorktreeRefDeletion"), true);
  assert.equal(runnerSupportsProtocol(223, "providerProfiles"), false);
  assert.equal(runnerSupportsProtocol(225, "providerProfiles"), true);
  assert.equal(runnerSupportsProtocol(null, "providerProfiles"), false);
  // A v225 runner has provider profiles but no review sessions.
  assert.equal(runnerSupportsProtocol(225, "reviewSession"), false);
  assert.equal(runnerSupportsProtocol(226, "reviewSession"), true);
  assert.equal(runnerSupportsProtocol(222, "sessionReviewJob"), false);
  assert.equal(runnerSupportsProtocol(223, "sessionReviewJob"), true);
  assert.equal(runnerSupportsProtocol(218, "ratePricedSnapshotUsage"), false);
  assert.equal(runnerSupportsProtocol(219, "ratePricedSnapshotUsage"), true);
  assert.equal(runnerSupportsProtocol(218, "boundedSessionEventReads"), false);
  assert.equal(runnerSupportsProtocol(219, "boundedSessionEventReads"), false);
  assert.equal(runnerSupportsProtocol(220, "boundedSessionEventReads"), false);
  assert.equal(runnerSupportsProtocol(221, "boundedSessionEventReads"), false);
  assert.equal(runnerSupportsProtocol(222, "boundedSessionEventReads"), true);
  assert.equal(runnerSupportsProtocol(219, "campaignWorkItemAtCreation"), false);
  assert.equal(runnerSupportsProtocol(220, "campaignWorkItemAtCreation"), true);
  assert.equal(runnerSupportsProtocol(220, "backgroundRetryExhaustion"), false);
  assert.equal(runnerSupportsProtocol(221, "backgroundRetryExhaustion"), true);
  assert.equal(runnerSupportsProtocol(217, "campaignBudgetAdmission"), false);
  assert.equal(runnerSupportsProtocol(218, "campaignBudgetAdmission"), true);
  assert.equal(runnerSupportsProtocol(215, "claudeLiveUsage"), false);
  assert.equal(runnerSupportsProtocol(216, "claudeLiveUsage"), true);
  assert.equal(runnerSupportsProtocol(208, "skillRequestResumption"), false);
  assert.equal(runnerSupportsProtocol(209, "skillRequestResumption"), true);
  assert.equal(runnerSupportsProtocol(207, "campaignIssueScopeChanges"), false);
  assert.equal(runnerSupportsProtocol(208, "campaignIssueScopeChanges"), true);
  assert.equal(UNIVERSAL_QUESTION_TEXT_MIN_PROTOCOL, 202, "the settled question contract stays at its own boundary");
  assert.equal(runnerSupportsProtocol(200, "artifactSessionGuidance"), false);
  assert.equal(runnerSupportsProtocol(201, "artifactSessionGuidance"), true);
  assert.equal(runnerSupportsProtocol(197, "campaignForgeStatus"), false);
  assert.equal(runnerSupportsProtocol(198, "campaignForgeStatus"), true);
  assert.equal(runnerSupportsProtocol(209, "costReconciliationIdentity"), false);
  assert.equal(runnerSupportsProtocol(210, "costReconciliationIdentity"), true);
  for (const version of [undefined, 197, 198, 199, 200, 201, 202]) {
    assert.equal(runnerSupportsProtocol(version, "sessionRoleConversion"), false);
  }
  assert.equal(runnerSupportsProtocol(203, "sessionRoleConversion"), true);
  assert.equal(runnerSupportsProtocol(195, "campaignWorkLedger"), false);
  assert.equal(runnerSupportsProtocol(196, "campaignWorkLedger"), true);
  assert.equal(runnerSupportsProtocol(192, "archiveWorktreeRetirement"), false);
  assert.equal(runnerSupportsProtocol(193, "archiveWorktreeRetirement"), true);
  assert.equal(runnerSupportsProtocol(369, "worktreePatchDelivery"), false);
  assert.equal(runnerSupportsProtocol(370, "worktreePatchDelivery"), true);
  assert.equal(runnerSupportsProtocol(191, "backgroundJobEndedBy"), false);
  assert.equal(runnerSupportsProtocol(192, "backgroundJobEndedBy"), true);
  assert.equal(runnerSupportsProtocol(190, "restartKeepsQueuedWork"), false);
  assert.equal(runnerSupportsProtocol(191, "restartKeepsQueuedWork"), true);
  assert.equal(runnerSupportsProtocol(189, "backgroundJobStop"), false);
  assert.equal(runnerSupportsProtocol(190, "backgroundJobStop"), true);
  assert.equal(runnerSupportsProtocol(188, "orchestratorVideoFrameReview"), false);
  assert.equal(runnerSupportsProtocol(189, "orchestratorVideoFrameReview"), true);
  assert.equal(runnerSupportsProtocol(187, "providerAccountRemoval"), false);
  assert.equal(runnerSupportsProtocol(188, "providerAccountRemoval"), true);
  assert.equal(runnerSupportsProtocol(186, "queueHolds"), false);
  assert.equal(runnerSupportsProtocol(187, "queueHolds"), true);
  assert.equal(runnerSupportsProtocol(184, "skillKeptAsideCopies"), false);
  assert.equal(runnerSupportsProtocol(185, "skillKeptAsideCopies"), true);
  assert.equal(runnerSupportsProtocol(183, "wslMachineSkillAdoption"), false);
  assert.equal(runnerSupportsProtocol(184, "wslMachineSkillAdoption"), true);
  assert.equal(runnerSupportsProtocol(185, "sessionVideoArtifactAttach"), false);
  assert.equal(runnerSupportsProtocol(186, "sessionVideoArtifactAttach"), true);
  assert.equal(runnerSupportsProtocol(181, "nativeWindowsMachineSkillAdoption"), false);
  assert.equal(runnerSupportsProtocol(182, "nativeWindowsMachineSkillAdoption"), true);
  assert.equal(runnerSupportsProtocol(182, "skillDrift"), false);
  assert.equal(runnerSupportsProtocol(183, "skillDrift"), true);
  assert.equal(runnerSupportsProtocol(180, "nativeMacosMachineSkillAdoption"), false);
  assert.equal(runnerSupportsProtocol(181, "nativeMacosMachineSkillAdoption"), true);
  assert.equal(runnerSupportsProtocol(179, "providerAuthenticationAccountRecovery"), false);
  assert.equal(runnerSupportsProtocol(180, "providerAuthenticationAccountRecovery"), true);
  assert.equal(runnerSupportsProtocol(178, "orchestratorImageToolResults"), false);
  assert.equal(runnerSupportsProtocol(179, "orchestratorImageToolResults"), true);
  assert.equal(runnerSupportsProtocol(174, "harnessInstallations"), false);
  assert.equal(runnerSupportsProtocol(175, "harnessInstallations"), true);
  assert.equal(runnerSupportsProtocol(175, "harnessSelectionBackgroundConsumers"), false);
  assert.equal(runnerSupportsProtocol(176, "harnessSelectionBackgroundConsumers"), false);
  assert.equal(runnerSupportsProtocol(177, "harnessSelectionBackgroundConsumers"), true);
  assert.equal(runnerSupportsProtocol(177, "automaticAccountSwitchHarnessSelection"), false);
  assert.equal(runnerSupportsProtocol(178, "automaticAccountSwitchHarnessSelection"), true);
  assert.equal(runnerSupportsProtocol(170, "sessionProviderAccountSwitch"), false);
  assert.equal(runnerSupportsProtocol(171, "sessionProviderAccountSwitch"), true);
  assert.equal(runnerSupportsProtocol(171, "accountScopedAgentSkills"), false);
  assert.equal(runnerSupportsProtocol(172, "accountScopedAgentSkills"), true);
  assert.equal(runnerSupportsProtocol(172, "automaticProviderAccountSwitch"), false);
  assert.equal(runnerSupportsProtocol(173, "automaticProviderAccountSwitch"), true);
  assert.equal(runnerSupportsProtocol(169, "providerAccounts"), false);
  assert.equal(runnerSupportsProtocol(170, "providerAccounts"), true);
  assert.equal(runnerSupportsProtocol(170, "providerLogin"), false);
  assert.equal(runnerSupportsProtocol(171, "providerLogin"), true);
  assert.equal(runnerSupportsProtocol(167, "piAcknowledgedSteerUncertain"), false);
  assert.equal(runnerSupportsProtocol(168, "piAcknowledgedSteerUncertain"), true);
  assert.equal(runnerSupportsProtocol(168, "sessionArtifactFileAttach"), false);
  assert.equal(runnerSupportsProtocol(169, "sessionArtifactFileAttach"), true);
  assert.equal(runnerSupportsProtocol(165, "workflowDecisionChildMessage"), false);
  assert.equal(runnerSupportsProtocol(166, "workflowDecisionChildMessage"), true);
  assert.equal(runnerSupportsProtocol(213, "descendantWorkflowDecisionInspection"), false);
  assert.equal(runnerSupportsProtocol(214, "descendantWorkflowDecisionInspection"), true);
  assert.equal(runnerSupportsProtocol(166, "orchestratorUiEvidenceReview"), false);
  assert.equal(runnerSupportsProtocol(167, "orchestratorUiEvidenceReview"), true);
  assert.equal(runnerSupportsProtocol(136, "capacityLockDiagnostics"), false);
  assert.equal(runnerSupportsProtocol(137, "capacityLockDiagnostics"), true);
  assert.equal(runnerSupportsProtocol(137, "sessionAgentControlReasoningEffort"), false);
  assert.equal(runnerSupportsProtocol(138, "sessionAgentControlReasoningEffort"), true);
  assert.equal(runnerSupportsProtocol(138, "typedWorkflowDecisionDelegation"), false);
  assert.equal(runnerSupportsProtocol(139, "typedWorkflowDecisionDelegation"), true);
  assert.equal(runnerSupportsProtocol(150, "workflowDecisionActionAdmission"), false);
  assert.equal(runnerSupportsProtocol(151, "workflowDecisionActionAdmission"), true);
  assert.equal(runnerSupportsProtocol(148, "campaignContinuations"), false);
  assert.equal(runnerSupportsProtocol(149, "campaignContinuations"), true);
  assert.equal(runnerSupportsProtocol(152, "workflowDecisionActionReconciliation"), false);
  assert.equal(runnerSupportsProtocol(153, "workflowDecisionActionReconciliation"), true);
  assert.equal(runnerSupportsProtocol(153, "verifiedAgentAvailability"), false);
  assert.equal(runnerSupportsProtocol(154, "verifiedAgentAvailability"), true);
  assert.equal(runnerSupportsProtocol(143, "orchestratorExecutionPolicy"), false);
  assert.equal(runnerSupportsProtocol(144, "orchestratorExecutionPolicy"), true);
  assert.equal(runnerSupportsProtocol(156, "orchestratorChildHarnessPolicy"), false);
  assert.equal(runnerSupportsProtocol(157, "orchestratorChildHarnessPolicy"), true);
  assert.equal(runnerSupportsProtocol(157, "orchestratorIssueScope"), false);
  assert.equal(runnerSupportsProtocol(158, "orchestratorIssueScope"), true);
  assert.equal(runnerSupportsProtocol(159, "orchestratorAdditiveRole"), false);
  assert.equal(runnerSupportsProtocol(160, "orchestratorAdditiveRole"), true);
  assert.equal(runnerSupportsProtocol(160, "worktreeRecovery"), false);
  assert.equal(runnerSupportsProtocol(161, "worktreeRecovery"), true);
  assert.equal(runnerSupportsProtocol(161, "orchestratorAdditiveCodex"), false);
  assert.equal(runnerSupportsProtocol(162, "orchestratorAdditiveCodex"), true);
  assert.equal(runnerSupportsProtocol(162, "orchestratorAdditivePi"), false);
  assert.equal(runnerSupportsProtocol(163, "orchestratorAdditivePi"), true);
  assert.equal(runnerSupportsProtocol(163, "orchestratorIntegrationIsolation"), false);
  assert.equal(runnerSupportsProtocol(164, "orchestratorIntegrationIsolation"), true);
  assert.equal(runnerSupportsProtocol(145, "worktreeSetupConfig"), false);
  assert.equal(runnerSupportsProtocol(146, "worktreeSetupConfig"), true);
  assert.equal(runnerSupportsProtocol(134, "runnerCapacityDimensions"), false);
  assert.equal(runnerSupportsProtocol(135, "runnerCapacityDimensions"), true);
  assert.equal(runnerSupportsProtocol(131, "machineRunnerCapacity"), false);
  assert.equal(runnerSupportsProtocol(132, "machineRunnerCapacity"), true);
  assert.equal(runnerSupportsProtocol(127, "providerHistoryQuarantine"), false);
  assert.equal(runnerSupportsProtocol(128, "providerHistoryQuarantine"), true);
  assert.equal(runnerSupportsProtocol(122, "wslAgentControlBridge"), false);
  assert.equal(runnerSupportsProtocol(123, "wslAgentControlBridge"), true);
  assert.equal(runnerSupportsProtocol(123, "wslSafeLauncher"), false);
  assert.equal(runnerSupportsProtocol(124, "wslSafeLauncher"), true);
  assert.equal(runnerSupportsProtocol(128, "governanceTripReporting"), false);
  assert.equal(runnerSupportsProtocol(129, "governanceTripReporting"), true);
  assert.equal(runnerSupportsProtocol(129, "nativePolicyHookEvents"), false);
  assert.equal(runnerSupportsProtocol(130, "nativePolicyHookEvents"), true);
  assert.equal(runnerSupportsProtocol(112, "progressAwareSessionWorktrees"), false);
  assert.equal(runnerSupportsProtocol(113, "progressAwareSessionWorktrees"), true);
  assert.equal(runnerSupportsProtocol(113, "hostAdministration"), false);
  assert.equal(runnerSupportsProtocol(114, "hostAdministration"), true);
  assert.equal(runnerSupportsProtocol(111, "orchestratorNativeTui"), false);
  assert.equal(runnerSupportsProtocol(112, "orchestratorNativeTui"), true);
  assert.equal(runnerSupportsProtocol(110, "machineSkillSnapshots"), false);
  assert.equal(runnerSupportsProtocol(111, "machineSkillSnapshots"), true);
  assert.equal(runnerSupportsProtocol(118, "nativeWindowsMachineSkillSnapshots"), false);
  assert.equal(runnerSupportsProtocol(119, "nativeWindowsMachineSkillSnapshots"), true);
  assert.equal(runnerSupportsProtocol(118, "nativeWindowsSkillDeployment"), false);
  assert.equal(runnerSupportsProtocol(119, "nativeWindowsSkillDeployment"), true);
  assert.equal(runnerSupportsProtocol(119, "nativeMacosMachineSkillSnapshots"), false);
  assert.equal(runnerSupportsProtocol(120, "nativeMacosMachineSkillSnapshots"), true);
  assert.equal(runnerSupportsProtocol(120, "nativeTuiAccountingDiagnostics"), false);
  assert.equal(runnerSupportsProtocol(121, "nativeTuiAccountingDiagnostics"), true);
  assert.equal(runnerSupportsProtocol(124, "wslMachineSkills"), false);
  assert.equal(runnerSupportsProtocol(125, "wslMachineSkills"), true);
  assert.equal(runnerSupportsProtocol(175, "targetHarnessInstallations"), false);
  assert.equal(runnerSupportsProtocol(176, "targetHarnessInstallations"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.codexServiceTiers, 126);
  assert.equal(runnerSupportsProtocol(125, "codexServiceTiers"), false);
  assert.equal(runnerSupportsProtocol(126, "codexServiceTiers"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.piHarness, 155);
  assert.equal(runnerSupportsProtocol(154, "piHarness"), false);
  assert.equal(runnerSupportsProtocol(155, "piHarness"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.piExternalSessions, 156);
  assert.equal(runnerSupportsProtocol(155, "piExternalSessions"), false);
  assert.equal(runnerSupportsProtocol(156, "piExternalSessions"), true);
  assert.equal(runnerSupportsProtocol(116, "hostAdminDoctor"), false);
  assert.equal(runnerSupportsProtocol(117, "hostAdminDoctor"), true);
  assert.equal(runnerSupportsProtocol(114, "machineSkillAdoption"), false);
  assert.equal(runnerSupportsProtocol(115, "machineSkillAdoption"), true);
  assert.equal(runnerSupportsProtocol(115, "machineSkillAdoptionRecovery"), false);
  assert.equal(runnerSupportsProtocol(116, "machineSkillAdoptionRecovery"), true);
  assert.equal(runnerSupportsProtocol(109, "conversationHandoff"), false);
  assert.equal(runnerSupportsProtocol(110, "conversationHandoff"), true);
  assert.equal(runnerSupportsProtocol(108, "sessionOrchestration"), false);
  assert.equal(runnerSupportsProtocol(109, "sessionOrchestration"), true);
  assert.equal(runnerSupportsProtocol(107, "workerAttention"), false);
  assert.equal(runnerSupportsProtocol(108, "workerAttention"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.resumableQuestionAnswers, 107);
  assert.equal(runnerSupportsProtocol(106, "resumableQuestionAnswers"), false);
  assert.equal(runnerSupportsProtocol(107, "resumableQuestionAnswers"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.pricedSessionCost, 106);
  assert.equal(runnerSupportsProtocol(105, "pricedSessionCost"), false);
  assert.equal(runnerSupportsProtocol(106, "pricedSessionCost"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.workspaceReferences, 106);
  assert.equal(runnerSupportsProtocol(105, "workspaceReferences"), false);
  assert.equal(runnerSupportsProtocol(106, "workspaceReferences"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktrees, 101);
  assert.equal(runnerSupportsProtocol(100, "sessionWorktrees"), false);
  assert.equal(runnerSupportsProtocol(101, "sessionWorktrees"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeDiscard, 102);
  assert.equal(runnerSupportsProtocol(101, "sessionWorktreeDiscard"), false);
  assert.equal(runnerSupportsProtocol(102, "sessionWorktreeDiscard"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRetirement, 159);
  assert.equal(runnerSupportsProtocol(158, "sessionWorktreeRetirement"), false);
  assert.equal(runnerSupportsProtocol(159, "sessionWorktreeRetirement"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.managedBackgroundInventory, 82);
  assert.equal(runnerSupportsProtocol(81, "managedBackgroundInventory"), false);
  assert.equal(runnerSupportsProtocol(82, "managedBackgroundInventory"), true);
  assert.equal(runnerSupportsProtocol(133, "backgroundMissingResultRecovery"), false);
  assert.equal(runnerSupportsProtocol(134, "backgroundMissingResultRecovery"), true);
  assert.equal(runnerSupportsProtocol(135, "delegatedParentControl"), false);
  assert.equal(runnerSupportsProtocol(136, "delegatedParentControl"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.worktreeSetup, 141);
  assert.equal(runnerSupportsProtocol(140, "worktreeSetup"), false);
  assert.equal(runnerSupportsProtocol(141, "worktreeSetup"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.worktreeTeardownPorts, 145);
  assert.equal(runnerSupportsProtocol(144, "worktreeTeardownPorts"), false);
  assert.equal(runnerSupportsProtocol(145, "worktreeTeardownPorts"), true);
});

test("worktree create deadlines preserve transport and error-reporting order", () => {
  assert.ok(SESSION_WORKTREE_CREATE_RUNNER_TIMEOUT_MS > 30_000,
    "runner preparation outlives the ordinary client deadline");
  assert.ok(SESSION_WORKTREE_CREATE_CLIENT_TIMEOUT_MS > SESSION_WORKTREE_CREATE_RUNNER_TIMEOUT_MS,
    "the client receives a server-side timeout before its own abort fires");
  assert.ok(SESSION_WORKTREE_CREATE_CLIENT_TIMEOUT_MS < 300_000,
    "Node fetch's default transport deadline must not preempt the client signal");
});

test("session naming budgets account for preparation and stay ordered outermost-last", () => {
  assert.ok(SESSION_NAMING_GENERATION_BUDGET_MS > 5_000,
    "provider generation alone must outlast the old five-second total budget");
  assert.equal(SESSION_NAMING_PREPARATION_BUDGET_MS + SESSION_NAMING_GENERATION_BUDGET_MS,
    SESSION_NAMING_RUNNER_BUDGET_MS,
    "preparation is charged explicitly rather than taken out of the generation allowance");
  const runnerRequestMs = SESSION_NAMING_RUNNER_BUDGET_MS + SESSION_NAMING_TRANSPORT_MARGIN_MS;
  const supervisionMs = SESSION_NAMING_RUNNER_BUDGET_MS + SESSION_NAMING_SUPERVISION_MARGIN_MS;
  assert.ok(runnerRequestMs > SESSION_NAMING_RUNNER_BUDGET_MS,
    "the runner reports its own timeout before the control plane gives up on the round trip");
  assert.ok(supervisionMs > runnerRequestMs,
    "the control-plane abort must not preempt its own runner request deadline");
  // The desktop transport grants 35s and the runner clamps naming to 15s: the chain stays bounded.
  assert.ok(SESSION_NAMING_TRANSPORT_MARGIN_MS > SESSION_NAMING_CLEANUP_BUDGET_MS,
    "teardown after a generated title must fit inside the round-trip margin it sits within");
  assert.ok(SESSION_NAMING_RUNNER_BUDGET_MS <= 15_000, "the runner rejects budgets above 15s");
  assert.ok(supervisionMs < 35_000, "the desktop naming read budget must outlast the whole chain");
});

test("v99 queued prompt editing messages preserve opaque revisions and attachments", () => {
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.queuedPromptEditing, 99);
  assert.equal(runnerSupportsProtocol(98, "queuedPromptEditing"), false);
  assert.equal(runnerSupportsProtocol(99, "queuedPromptEditing"), true);

  const read = {
    type: "read_queued_prompt",
    requestId: "request-read-1",
    sessionId: "session-1",
    promptId: "prompt-1",
  } satisfies ReadQueuedPromptMessage;
  const readResult = {
    type: "read_queued_prompt_result",
    requestId: read.requestId,
    sessionId: read.sessionId,
    promptId: read.promptId,
    ok: true,
    prompt: {
      promptId: read.promptId,
      text: "Original prompt",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
      editRevision: "qer_opaque-generation-and-content",
    },
  } satisfies ReadQueuedPromptResultMessage;
  const edit = {
    type: "edit_queued_prompt",
    requestId: "request-edit-1",
    submissionId: "submission-edit-1",
    sessionId: read.sessionId,
    promptId: read.promptId,
    expectedRevision: readResult.prompt.editRevision,
    text: "Revised prompt",
    images: [],
  } satisfies EditQueuedPromptMessage;
  const editResult = {
    type: "edit_queued_prompt_result",
    requestId: edit.requestId,
    submissionId: edit.submissionId,
    sessionId: edit.sessionId,
    promptId: edit.promptId,
    applied: false,
    reason: "queue_item_changed",
  } satisfies EditQueuedPromptResultMessage;

  assert.deepEqual(parseMessage<ControlPlaneToRunner>(JSON.stringify(read)), read);
  assert.deepEqual(parseMessage<RunnerToControlPlane>(JSON.stringify(readResult)), readResult);
  assert.deepEqual(parseMessage<ControlPlaneToRunner>(JSON.stringify(edit)), edit);
  assert.deepEqual(parseMessage<RunnerToControlPlane>(JSON.stringify(editResult)), editResult);
});

test("session-naming agent failures distinguish harness capability from account drift", () => {
  const codex = {
    id: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server",
    available: true,
    authStatus: "authenticated",
    codexAppServer: { status: "supported", appServerAvailable: true, sessionNaming: true },
  } satisfies AgentDefinition;
  const claude = {
    id: "claude-code",
    name: "Claude Code",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code",
    available: true,
    authStatus: "authenticated",
    claudeCode: {
      status: "ready",
      effortLevels: [],
      permissionModes: [],
      streamJsonInput: true,
      streamJsonImages: true,
      controlProtocol: true,
      forkSession: true,
      replayUserMessages: true,
      sessionNaming: true,
      auth: { status: "authenticated", billingSource: "subscription" },
    },
  } satisfies AgentDefinition;

  assert.equal(sessionNamingAgentFailureCode(codex), null);
  assert.equal(sessionNamingAgentFailureCode({ ...codex, available: false }), "harness_unavailable");
  assert.equal(sessionNamingAgentFailureCode({ ...codex, authStatus: "unauthenticated" }), "account_unavailable");
  assert.equal(sessionNamingAgentFailureCode({
    ...codex,
    codexAppServer: { ...codex.codexAppServer, sessionNaming: false },
  }), "harness_unavailable");
  assert.equal(sessionNamingAgentFailureCode(claude), null);
  assert.equal(sessionNamingAgentFailureCode({
    ...claude,
    claudeCode: {
      ...claude.claudeCode,
      auth: { ...claude.claudeCode.auth, status: "unauthenticated" },
    },
  }), "account_unavailable");
  assert.equal(sessionNamingAgentFailureCode({
    ...claude,
    claudeCode: { ...claude.claudeCode, sessionNaming: false },
  }), "harness_unavailable");
  assert.equal(sessionNamingAgentFailureCode({ ...codex, driver: "acp" }), "harness_unavailable");
  assert.equal(sessionNamingAgentFailureCode(undefined), "harness_unavailable");
});

test("slash-command argument hints remain additive metadata", () => {
  const current = {
    name: "review",
    source: "builtin",
    description: "Review the current changes.",
    argumentHint: "[focus]",
  } satisfies AgentSlashCommand;
  const legacy = {
    name: "compact",
    source: "builtin",
  } satisfies AgentSlashCommand;

  assert.equal(parseMessage<AgentSlashCommand>(JSON.stringify(current))?.argumentHint, "[focus]");
  assert.equal(parseMessage<AgentSlashCommand>(JSON.stringify(legacy))?.argumentHint, undefined);
});

test("v75 session commands carry opaque authorization and a distinct durable receipt lane", () => {
  const command = {
    name: "review",
    source: "project",
    description: "Review the current changes.",
    invocation: {
      id: "pci_opaque-runner-coordinate",
      catalogRevision: "pcr_opaque-catalog-revision",
      executionMode: "passthrough",
    },
  } satisfies AgentSlashCommand;
  const request = {
    submissionId: "submission-user-1",
    providerCommandId: command.invocation.id,
    catalogRevision: command.invocation.catalogRevision,
    argumentText: "focus on storage",
  } satisfies InvokeSessionCommandRequest;
  const wire = {
    type: "invoke_session_command",
    requestId: "request-attempt-1",
    invocationId: "ci_control-plane-1",
    submissionId: request.submissionId,
    payloadDigest: "a".repeat(64),
    expiresAt: 86_400_000,
    sessionId: "session-1",
    providerCommandId: request.providerCommandId,
    catalogRevision: request.catalogRevision,
    expectedExecutionMode: command.invocation.executionMode,
    argumentText: request.argumentText,
  } satisfies InvokeSessionCommandMessage;
  const accepted = {
    type: "session_command_invocation_result",
    requestId: wire.requestId,
    invocationId: wire.invocationId,
    submissionId: wire.submissionId,
    sessionId: wire.sessionId,
    state: "accepted",
    revision: 1,
    duplicate: false,
  } satisfies SessionCommandInvocationResultMessage;
  const completed = {
    type: "session_command_invocation_update",
    invocationId: wire.invocationId,
    submissionId: wire.submissionId,
    sessionId: wire.sessionId,
    state: "completed",
    revision: 4,
    userEventSeq: 42,
  } satisfies SessionCommandInvocationUpdateMessage;
  const view = {
    invocationId: wire.invocationId,
    submissionId: wire.submissionId,
    sessionId: wire.sessionId,
    providerCommandId: wire.providerCommandId,
    catalogRevision: wire.catalogRevision,
    commandName: command.name,
    argumentText: wire.argumentText,
    executionMode: wire.expectedExecutionMode,
    state: completed.state,
    revision: completed.revision,
    userEventSeq: completed.userEventSeq,
    createdAt: 1,
    updatedAt: 2,
  } satisfies SessionCommandInvocationView;

  const down: ControlPlaneToRunner = wire;
  const direct: RunnerToControlPlane = accepted;
  const update: RunnerToControlPlane = completed;
  assert.equal(parseMessage<ControlPlaneToRunner>(JSON.stringify(down))?.type, "invoke_session_command");
  assert.equal(parseMessage<RunnerToControlPlane>(JSON.stringify(direct))?.type, "session_command_invocation_result");
  assert.equal(parseMessage<RunnerToControlPlane>(JSON.stringify(update))?.type, "session_command_invocation_update");
  assert.equal(view.providerCommandId, command.invocation.id);
  assert.equal(runnerSupportsProtocol(74, "sessionCommandInvocations"), false);
  assert.equal(runnerSupportsProtocol(75, "sessionCommandInvocations"), true);
  assert.equal(runnerSupportsProtocol(75, "gitVisibility"), false);
  assert.equal(runnerSupportsProtocol(76, "gitVisibility"), true);
  assert.equal(runnerSupportsProtocol(77, "durablePromptQueueIdentity"), false);
  assert.equal(runnerSupportsProtocol(78, "durablePromptQueueIdentity"), true);
});

test("conversation steering types keep old peers optional and preserve correlated identities", () => {
  const request = {
    submissionId: "submission-1",
    turnId: "runner-turn-1",
    text: "change direction",
  } satisfies SteerRequest;
  const wire = {
    type: "steer_session",
    requestId: "request-1",
    sessionId: "session-1",
    ...request,
  } satisfies SteerSessionMessage;
  const result = {
    type: "steer_session_result",
    requestId: wire.requestId,
    submissionId: wire.submissionId,
    sessionId: wire.sessionId,
    turnId: wire.turnId,
    disposition: "accepted",
    reason: "accepted",
    providerTurnId: "provider-turn-1",
  } satisfies SteerSessionResultMessage;
  const attempt = {
    submissionId: wire.submissionId,
    turnId: wire.turnId,
    source: "direct",
    text: wire.text,
    state: result.disposition,
    reason: result.reason,
    createdAt: 1,
    updatedAt: 2,
  } satisfies SteeringAttemptView;

  assert.equal(parseMessage<SteerSessionMessage>(JSON.stringify(wire))?.submissionId, "submission-1");
  assert.equal(parseMessage<SteerSessionResultMessage>(JSON.stringify(result))?.providerTurnId, "provider-turn-1");
  assert.equal("sourceQueueId" in attempt, false, "a direct steering attempt carries no source queue id");
});

test("uncertain steering resolution remains a distinct correlated v73 exchange", () => {
  const request = {
    type: "resolve_steering_attempt",
    requestId: "resolve-request-1",
    sessionId: "session-1",
    submissionId: "submission-uncertain-1",
    action: "queue_again",
  } satisfies ResolveSteeringAttemptMessage;
  const result = {
    type: "resolve_steering_attempt_result",
    requestId: request.requestId,
    sessionId: request.sessionId,
    submissionId: request.submissionId,
    action: request.action,
    applied: true,
    queuedPromptId: "queue-new-1",
  } satisfies ResolveSteeringAttemptResultMessage;
  const outbound: ControlPlaneToRunner = request;
  const inbound: RunnerToControlPlane = result;

  assert.equal(parseMessage<ControlPlaneToRunner>(JSON.stringify(outbound))?.type, "resolve_steering_attempt");
  assert.equal(parseMessage<RunnerToControlPlane>(JSON.stringify(inbound))?.type, "resolve_steering_attempt_result");
  assert.equal(result.requestId, request.requestId);
});

test("durable pending prompts retain exact identity, state, and safe actions", () => {
  const view: PendingPromptView = {
    commandId: "prompt-1",
    text: "Run this later",
    state: "uncertain",
    revision: 4,
    attemptCount: 2,
    error: "runner disconnected after acceptance",
    createdAt: 10,
    updatedAt: 20,
    canDismiss: true,
  };
  const session = { pendingPrompts: [view] } satisfies Pick<SessionView, "pendingPrompts">;
  assert.equal(session.pendingPrompts[0]?.commandId, "prompt-1");
  assert.equal(session.pendingPrompts[0]?.state, "uncertain");
  assert.equal(session.pendingPrompts[0]?.canDismiss, true);
});

test("elicitation capabilities round-trip while legacy absence remains unknown", () => {
  const legacyCapabilities: AgentCapabilities = {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: false,
    supportsApprovals: true,
  };
  const legacy = parseMessage<{ capabilities: AgentCapabilities }>(
    JSON.stringify({ capabilities: legacyCapabilities }),
  );
  assert.equal(legacy?.capabilities.elicitation, undefined);

  const current = parseMessage<{ capabilities: AgentCapabilities }>(
    JSON.stringify({
      capabilities: {
        ...legacyCapabilities,
        elicitation: {
          default: ["stdio-control"],
          acceptEdits: ["none"],
        },
      },
    }),
  );
  assert.deepEqual(current?.capabilities.elicitation, {
    default: ["stdio-control"],
    acceptEdits: ["none"],
  });
});

test("a complete ACP session capability snapshot remains authoritative when its model list is empty", () => {
  const catalog: AgentCapabilities = {
    models: [{ id: "catalog-model", displayName: "Catalog Model", default: true }],
    effortLevels: ["high"],
    slashCommands: [],
    supportsImages: true,
    supportsApprovals: true,
  };
  const acpSession: AgentCapabilities = {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: false,
    supportsApprovals: true,
    elicitation: { default: ["acp-permission"] },
  };

  assert.deepEqual(mergeSessionCapabilities(catalog, acpSession), acpSession);
});

test("an orchestration-only ACP catalog marker never replaces live provider capabilities", () => {
  const catalog: AgentCapabilities = {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: true,
    supportsApprovals: true,
    permissionModes: ["orchestrator"],
    elicitation: { orchestrator: ["none"] },
  };
  const live: AgentCapabilities = {
    models: [{ id: "provider-model" }],
    effortLevels: ["provider-effort"],
    slashCommands: [{ name: "provider-command", source: "builtin" }],
    supportsImages: false,
    supportsApprovals: true,
  };
  assert.equal(isOrchestratorOnlyCapabilities(catalog), true);
  assert.equal(mergeSessionCapabilities(catalog, undefined), undefined,
    "unknown ACP controls stay permissive before the live handshake");
  assert.deepEqual(mergeSessionCapabilities(catalog, live), live);
});

test("native session command overlays replace only session-scoped catalog fields", () => {
  const catalog: AgentCapabilities = {
    models: [{ id: "catalog-model", default: true }],
    effortLevels: ["high"],
    slashCommands: [{ name: "catalog", source: "builtin" }],
    supportsImages: true,
    supportsApprovals: true,
    permissionModes: ["default"],
    elicitation: { default: ["stdio-control"] },
  };
  const sessionCommands: AgentSlashCommand[] = [{
    name: "project-review",
    source: "project",
    argumentHint: "<scope>",
  }];

  assert.deepEqual(mergeSessionCapabilities(catalog, { slashCommands: sessionCommands }), {
    ...catalog,
    slashCommands: sessionCommands,
  });
  assert.deepEqual(mergeSessionCapabilities(catalog, { slashCommands: [] }), {
    ...catalog,
    slashCommands: [],
  }, "an explicit empty session list clears stale catalog commands");
  assert.deepEqual(mergeSessionCapabilities(catalog, { elicitation: { default: ["hook"] } }), {
    ...catalog,
    elicitation: { default: ["hook"] },
  }, "an absent command overlay keeps live catalog commands");
  assert.deepEqual(mergeSessionCapabilities({ ...catalog, supportsSteering: true }, { supportsSteering: false }), {
    ...catalog,
    supportsSteering: false,
  }, "an explicit runtime revocation narrows stale catalog steering support");
});

test("durable Project transport is additive to legacy snapshots and session creation", () => {
  const legacyLocation: ProjectLocationView = {
    id: "legacy-location",
    projectId: "project-1",
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    name: "Legacy Checkout",
    path: "/repos/legacy",
    source: "reported",
    availability: "available",
    isDefault: false,
    createdAt: 1,
    updatedAt: 2,
  };
  const project = {
    id: "project-1",
    name: "Project One",
    hidden: false,
    locations: [{
      id: "location-1",
      projectId: "project-1",
      runnerId: "runner-1",
      workspaceId: "workspace-1",
      name: "Checkout",
      path: "/repos/one",
      source: "reported",
      availability: "available",
      isDefault: true,
      activeSessionCount: 1,
      unarchivedSessionCount: 2,
      totalSessionCount: 3,
      createdAt: 1,
      updatedAt: 2,
    }],
    activeSessionCount: 1,
    unarchivedSessionCount: 2,
    totalSessionCount: 3,
    createdAt: 1,
    updatedAt: 2,
  } satisfies ProjectView;
  const legacy: UiSnapshotMessage = {
    type: "snapshot",
    runners: [],
    boxes: [],
    sessions: [],
  };
  const current = {
    ...legacy,
    capabilities: { projects: true },
    projects: [project],
  } satisfies UiSnapshotMessage;
  const messages: ControlPlaneToUi[] = [
    { type: "project_upsert", project },
    { type: "project_removed", projectId: project.id },
  ];
  const legacyCreate: CreateSessionRequest = {
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    agentId: "agent-1",
  };
  const projectCreate = {
    ...legacyCreate,
    projectId: project.id,
    projectLocationId: project.locations[0]!.id,
  } satisfies CreateSessionRequest;
  const alternateTarget = {
    runnerId: "runner-2", workspaceId: "workspace-2", projectId: project.id,
    projectLocationId: "location-2", agentId: "agent-1",
  } satisfies AutomationRunnerTarget;

  assert.equal(legacy.projects, undefined);
  assert.equal(legacyLocation.totalSessionCount, undefined, "older Location payloads remain valid");
  assert.equal(current.projects?.[0]?.id, "project-1");
  assert.deepEqual(current.projects?.[0]?.locations[0] && {
    active: current.projects[0].locations[0].activeSessionCount,
    unarchived: current.projects[0].locations[0].unarchivedSessionCount,
    total: current.projects[0].locations[0].totalSessionCount,
  }, { active: 1, unarchived: 2, total: 3 });
  assert.deepEqual(messages.map((message) => message.type), ["project_upsert", "project_removed"]);
  assert.equal(legacyCreate.projectId, undefined);
  assert.equal(projectCreate.projectLocationId, "location-1");
  assert.equal(alternateTarget.projectLocationId, "location-2");
});

test("provider conversation fork gate preserves Codex compatibility and requires Claude or Pi proof", () => {
  assert.equal(providerSupportsConversationFork("codex-app-server"), true);
  assert.equal(providerSupportsConversationFork("codex"), false);
  assert.equal(providerSupportsConversationFork("claude-code"), false);
  const capabilities = {
    models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false,
    supportsConversationFork: true,
  };
  assert.equal(providerSupportsConversationFork("claude-code", capabilities), true);
  assert.equal(providerSupportsConversationFork("pi"), false);
  assert.equal(providerSupportsConversationFork("pi", capabilities), true);
  assert.equal(providerSupportsConversationFork("acp", capabilities), false);
});

test("runner command capability gates fail closed for unknown/old protocols", () => {
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.externalSessions, 6);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.sessionFiles, 16);
  assert.equal(runnerSupportsProtocol(11, "richDiff"), false);
  assert.equal(runnerSupportsProtocol(12, "richDiff"), true);
  assert.equal(runnerSupportsProtocol(12, "hunkStaging"), false);
  assert.equal(runnerSupportsProtocol(13, "hunkStaging"), true);
  assert.equal(runnerSupportsProtocol(49, "fineGrainedDiff"), false);
  assert.equal(runnerSupportsProtocol(50, "fineGrainedDiff"), true);
  assert.equal(runnerSupportsProtocol(50, "githubReviewReconciliation"), false);
  assert.equal(runnerSupportsProtocol(51, "githubReviewReconciliation"), true);
  assert.equal(runnerSupportsProtocol(105, "forgeIntegration"), false);
  assert.equal(runnerSupportsProtocol(106, "forgeIntegration"), true);
  assert.equal(runnerSupportsProtocol(52, "automationCommandReceipts"), false);
  assert.equal(runnerSupportsProtocol(53, "automationCommandReceipts"), true);
  assert.equal(runnerSupportsProtocol(53, "runnerLocalAgentEnv"), false);
  assert.equal(runnerSupportsProtocol(54, "runnerLocalAgentEnv"), true);
  assert.equal(runnerSupportsProtocol(54, "indexedHistory"), false);
  assert.equal(runnerSupportsProtocol(55, "indexedHistory"), true);
  assert.equal(runnerSupportsProtocol(55, "promptImageReferences"), false);
  assert.equal(runnerSupportsProtocol(56, "promptImageReferences"), true);
  assert.equal(runnerSupportsProtocol(56, "durableSessionShells"), false);
  assert.equal(runnerSupportsProtocol(57, "durableSessionShells"), true);
  assert.equal(runnerSupportsProtocol(62, "codexAppServerExternalSessions"), false);
  assert.equal(runnerSupportsProtocol(63, "codexAppServerExternalSessions"), true);
  assert.equal(runnerSupportsProtocol(58, "editorLocations"), false);
  assert.equal(runnerSupportsProtocol(59, "editorLocations"), true);
  assert.equal(RUNNER_CAPABILITY_MIN_PROTOCOL.sessionShells, 17);
  assert.equal(runnerSupportsProtocol(null, "externalSessions"), false);
  assert.equal(runnerSupportsProtocol(5, "externalSessions"), false);
  assert.equal(runnerSupportsProtocol(6, "externalSessions"), true);
  assert.equal(runnerSupportsProtocol(16, "sessionShells"), false);
  assert.equal(runnerSupportsProtocol(17, "sessionShells"), true);
  assert.equal(runnerSupportsProtocol(21, "hostActions"), false);
  assert.equal(runnerSupportsProtocol(22, "hostActions"), true);
  assert.equal(runnerSupportsProtocol(33, "acpLogout"), false);
  assert.equal(runnerSupportsProtocol(34, "acpLogout"), true);
  assert.equal(runnerSupportsProtocol(37, "acpSessionContext"), false);
  assert.equal(runnerSupportsProtocol(38, "acpSessionContext"), true);
  assert.equal(runnerSupportsProtocol(39, "acpRegistryApproval"), false);
  assert.equal(runnerSupportsProtocol(40, "acpRegistryApproval"), true);
  assert.equal(runnerSupportsProtocol(70, "turnInterruption"), false);
  assert.equal(runnerSupportsProtocol(71, "turnInterruption"), true);
  assert.equal(runnerSupportsProtocol(72, "conversationSteering"), false);
  assert.equal(runnerSupportsProtocol(73, "conversationSteering"), true);
  assert.equal(runnerSupportsProtocol(77, "providerAuthenticationReceipts"), false);
  assert.equal(runnerSupportsProtocol(78, "providerAuthenticationReceipts"), false);
  assert.equal(runnerSupportsProtocol(79, "providerAuthenticationReceipts"), true);
  assert.equal(providerAuthenticationReceiptCode(undefined), "COMMAND_CANCELLED");
  assert.equal(providerAuthenticationReceiptCode(77), "COMMAND_CANCELLED");
  assert.equal(providerAuthenticationReceiptCode(78), "COMMAND_CANCELLED");
  assert.equal(providerAuthenticationReceiptCode(79), "PROVIDER_AUTHENTICATION_REQUIRED");
  assert.equal(runnerSupportsProtocol(78, "subscriptionUsage"), false);
  assert.equal(runnerSupportsProtocol(79, "subscriptionUsage"), false);
  assert.equal(runnerSupportsProtocol(80, "subscriptionUsage"), true);
  assert.equal(runnerSupportsProtocol(341, "claudeSubscriptionUsageRefresh"), false);
  assert.equal(runnerSupportsProtocol(342, "claudeSubscriptionUsageRefresh"), true);
  assert.equal(runnerSupportsProtocol(80, "managedBackgroundDelivery"), false);
  assert.equal(runnerSupportsProtocol(81, "managedBackgroundDelivery"), false);
  assert.equal(runnerSupportsProtocol(82, "managedBackgroundDelivery"), true);
  assert.equal(runnerSupportsProtocol(81, "backgroundWorkTracking"), false);
  assert.equal(runnerSupportsProtocol(82, "backgroundWorkTracking"), false);
  assert.equal(runnerSupportsProtocol(83, "backgroundWorkTracking"), true);
  assert.equal(runnerSupportsProtocol(83, "correlatedRestartEcho"), false);
  assert.equal(runnerSupportsProtocol(84, "correlatedRestartEcho"), true);
  assert.equal(runnerSupportsProtocol(84, "stopFailureRecovery"), false);
  assert.equal(runnerSupportsProtocol(85, "stopFailureRecovery"), true);
  assert.equal(runnerSupportsProtocol(88, "stopAttemptCorrelation"), false);
  assert.equal(runnerSupportsProtocol(89, "stopAttemptCorrelation"), true);
  assert.equal(runnerSupportsProtocol(89, "agentSkills"), false);
  assert.equal(runnerSupportsProtocol(90, "agentSkills"), true);
  assert.equal(runnerSupportsProtocol(92, "sessionAgentNaming"), false);
  assert.equal(runnerSupportsProtocol(93, "sessionAgentNaming"), true);
  assert.equal(runnerSupportsProtocol(93, "sessionCustomModelNaming"), false);
  assert.equal(runnerSupportsProtocol(94, "sessionCustomModelNaming"), true);
  assert.equal(runnerSupportsProtocol(94, "sessionNamingTargets"), false);
  assert.equal(runnerSupportsProtocol(95, "sessionNamingTargets"), true);
  assert.equal(runnerSupportsProtocol(95, "skillLinkRemovalReporting"), false);
  assert.equal(runnerSupportsProtocol(96, "skillLinkRemovalReporting"), true);
  assert.equal(runnerSupportsProtocol(96, "sessionNamingDriftCodes"), false);
  assert.equal(runnerSupportsProtocol(97, "sessionNamingDriftCodes"), true);
  assert.equal(runnerSupportsProtocol(Number.NaN, "externalSessions"), false);
  assert.equal(runnerSupportsProtocol(6.5, "externalSessions"), false);
});

test("runner capability requirements read as user copy and keep versions out of the sentence", () => {
  const sentence = "This machine needs a newer runner for session file browsing. Update and restart the runner.";
  for (const version of [15, null, undefined, Number.NaN, 6.5]) {
    const copy = runnerCapabilityRequirement(version, "sessionFiles", "session file browsing");
    assert.equal(copy, sentence, `version ${version}`);
    assert.doesNotMatch(copy, /protocol|\bv\d|;/i, `version ${version}`);
  }
  assert.deepEqual(runnerCapabilityRequirementError(15, "sessionFiles", "session file browsing"), {
    error: sentence,
    requiredRunnerProtocolVersion: 16,
    runnerProtocolVersion: 15,
  });
  assert.deepEqual(runnerCapabilityRequirementError(Number.NaN, "sessionFiles", "session file browsing"), {
    error: sentence,
    requiredRunnerProtocolVersion: 16,
    runnerProtocolVersion: null,
  });
  assert.deepEqual(runnerCapabilityRequirementDetails(undefined, "directoryListing"), {
    requiredRunnerProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.directoryListing,
    runnerProtocolVersion: null,
  });
});

test("Orchestrator start refusals add the setting that starts the session now (#3219)", () => {
  const cases = [
    [orchestratorChildHarnessRequirement, "orchestratorChildHarnessPolicy",
      "This machine needs a newer runner for a fixed child harness. Update and restart the runner. To start now, choose Automatic for Child Harness."],
    [orchestratorExecutionPolicyRequirement, "orchestratorExecutionPolicy",
      "This machine needs a newer runner for an Orchestrator without strict project isolation. Update and restart the runner. To start now, turn on Strict Project Isolation."],
    [orchestratorIntegrationIsolationRequirement, "orchestratorIntegrationIsolation",
      "This machine needs a newer runner for integration isolation. Update and restart the runner. To start now, turn off Integration Isolation."],
  ] as const;
  for (const [requirement, capability, error] of cases) {
    const floor = RUNNER_CAPABILITY_MIN_PROTOCOL[capability];
    assert.deepEqual(requirement(floor - 1), { error, requiredRunnerProtocolVersion: floor, runnerProtocolVersion: floor - 1 });
    assert.deepEqual(requirement(undefined), { error, requiredRunnerProtocolVersion: floor, runnerProtocolVersion: null });
  }
});

test("provider-authentication receipts are projected for the peer only at send time", () => {
  const exact: RunnerToControlPlane = {
    type: "durable_session_command_update",
    commandId: "command-1",
    sessionId: "session-1",
    state: "failed",
    revision: 2,
    code: "PROVIDER_AUTHENTICATION_REQUIRED",
  };
  const oldPeer = projectRunnerMessageForProtocol(exact, 77);
  const queuedPromptPeer = projectRunnerMessageForProtocol(exact, 78);
  const currentPeer = projectRunnerMessageForProtocol(exact, 79);
  assert.equal(oldPeer.type === "durable_session_command_update" ? oldPeer.code : undefined, "COMMAND_CANCELLED");
  assert.equal(
    queuedPromptPeer.type === "durable_session_command_update" ? queuedPromptPeer.code : undefined,
    "COMMAND_CANCELLED",
  );
  assert.equal(
    currentPeer.type === "durable_session_command_update" ? currentPeer.code : undefined,
    "PROVIDER_AUTHENTICATION_REQUIRED",
  );
  assert.equal(exact.type === "durable_session_command_update" ? exact.code : undefined,
    "PROVIDER_AUTHENTICATION_REQUIRED", "the buffered runner message retains exact local truth");
});

test("worktree-recovery receipts fail closed for peers before v161", () => {
  const exact: RunnerToControlPlane = {
    type: "durable_session_command_update",
    commandId: "command-worktree",
    sessionId: "session-1",
    state: "failed",
    revision: 2,
    code: "WORKTREE_RECOVERY_REQUIRED",
  };
  const oldPeer = projectRunnerMessageForProtocol(exact, 160);
  const currentPeer = projectRunnerMessageForProtocol(exact, 161);
  assert.equal(oldPeer.type === "durable_session_command_update" ? oldPeer.code : undefined, "COMMAND_CANCELLED");
  assert.equal(currentPeer.type === "durable_session_command_update" ? currentPeer.code : undefined,
    "WORKTREE_RECOVERY_REQUIRED");
  assert.equal(exact.type === "durable_session_command_update" ? exact.code : undefined,
    "WORKTREE_RECOVERY_REQUIRED");
});

test("additive session-event kinds use explicit older-peer policies without mutating local truth", () => {
  const completion = { kind: "agent_response_completed" } as const;
  assert.equal(projectSessionEventPayloadForProtocol(completion, 86), null);
  assert.equal(projectSessionEventPayloadForProtocol(completion, undefined), null);
  assert.equal(projectSessionEventPayloadForProtocol(completion, 87), completion);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(undefined), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(86), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(87), true);
  assert.equal(sessionEventWireProjectionVariant(86), 7);
  assert.equal(sessionEventWireProjectionVariant(87), 6);

  const hookDecision = {
    kind: "policy_hook_decision",
    auditId: "audit-1",
    requestId: "request-1",
    stage: "resolution",
    outcome: "allowed",
    actor: { kind: "human" },
    toolCallId: "tool-1",
  } as const;
  assert.equal(projectSessionEventPayloadForProtocol(hookDecision, 129), null);
  assert.equal(projectSessionEventPayloadForProtocol(hookDecision, 130), hookDecision);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(129), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(130), true);
  assert.equal(sessionEventWireProjectionVariant(129), 6);
  assert.equal(sessionEventWireProjectionVariant(130), 5);

  const actionArm = {
    kind: "workflow_action_admission_armed",
    occurrenceId: "workflow-1",
    commandDigest: "a".repeat(64),
    sessionTurnId: "session-turn-1",
    providerTurnId: "turn-1",
  } as const;
  assert.equal(projectSessionEventPayloadForProtocol(actionArm, 150), null);
  assert.equal(projectSessionEventPayloadForProtocol(actionArm, 151), actionArm);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(150), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(151), true);
  assert.equal(sessionEventWireProjectionVariant(150), 5);
  assert.equal(sessionEventWireProjectionVariant(151), 4);

  const accountSwitch = {
    kind: "provider_account_switched",
    providerAccountId: "personal",
    providerAccountLabel: "Personal",
  } as const;
  assert.equal(projectSessionEventPayloadForProtocol(accountSwitch, 170), null);
  assert.equal(projectSessionEventPayloadForProtocol(accountSwitch, 171), accountSwitch);
  const automaticAccountSwitch = { ...accountSwitch, automatic: true } as const;
  assert.deepEqual(projectSessionEventPayloadForProtocol(automaticAccountSwitch, 171), accountSwitch);
  assert.deepEqual(projectSessionEventPayloadForProtocol(automaticAccountSwitch, 172), accountSwitch);
  assert.equal(projectSessionEventPayloadForProtocol(automaticAccountSwitch, 173), automaticAccountSwitch);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(170), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(171), true);
  assert.equal(sessionEventWireProjectionVariant(170), 4);
  assert.equal(sessionEventWireProjectionVariant(171), 3);

  // A provider compaction (#1224) is omitted for peers that predate it.
  const compacted = { kind: "context_compacted", trigger: "manual", preTokens: 48_000 } as const;
  assert.equal(projectSessionEventPayloadForProtocol(compacted, 203), null);
  assert.equal(projectSessionEventPayloadForProtocol(compacted, 204), compacted);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(204), true);
  assert.equal(sessionEventWireProjectionVariant(204), 2);
  // Live Claude usage (#3086) omits only provisional token_usage records and content-free markers.
  assert.equal(sessionEventWireProjectionRequiredForProtocol(214), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(215), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(216), true);
  assert.equal(sessionEventWireProjectionVariant(214), 2);
  assert.equal(sessionEventWireProjectionVariant(215), 2);
  assert.equal(sessionEventWireProjectionVariant(216), 1);
  // A suggested follow-up's usage (#5539) is omitted for peers that would count it as a turn's.
  const usage = { kind: "token_usage", inputTokens: 900, outputTokens: 24 } as const;
  const suggested = { ...usage, promptSuggestion: { at: 1 } };
  assert.equal(projectSessionEventPayloadForProtocol(suggested, 447), null);
  assert.equal(projectSessionEventPayloadForProtocol(suggested, undefined), null);
  assert.equal(projectSessionEventPayloadForProtocol(suggested, 448), suggested);
  assert.equal(projectSessionEventPayloadForProtocol(usage, 447), usage);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(447), true);
  assert.equal(sessionEventWireProjectionRequiredForProtocol(448), false);
  assert.equal(sessionEventWireProjectionVariant(447), 1);
  assert.equal(sessionEventWireProjectionVariant(448), 0);
  assert.equal(SESSION_EVENT_WIRE_PROJECTION_VARIANTS, 8);

  // The variant is the count of unmet policies, so it stays a dense index. The count is the
  // projected-epoch radix, and the explicit offset fences the retired encodings.
  assert.equal(sessionEventWireProjectionVariant(86), 7);
  assert.equal(sessionEventWireProjectionVariant(undefined), 7);
  assert.equal(sessionEventWireProjectionVariant(87), 6);
  assert.equal(sessionEventWireProjectionVariant(130), 5);
  assert.equal(sessionEventWireProjectionVariant(151), 4);
  assert.equal(sessionEventWireProjectionVariant(171), 3);
  assert.equal(sessionEventWireProjectionVariant(204), 2);
  assert.equal(sessionEventWireProjectionVariant(216), 1);
  assert.equal(SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET, 27);

  const required = { kind: "error", message: "still required" } as const;
  assert.equal(projectSessionEventPayloadForProtocol(required, 1), required,
    "event kinds without an omission policy fail closed by remaining exact on the wire");
  assert.deepEqual(completion, { kind: "agent_response_completed" },
    "wire projection never rewrites runner-local event history");
});

test("source locations normalize canonical root-relative paths and reject escapes", () => {
  assert.equal(normalizeSourcePath("src\\./components//App.tsx"), "src/components/App.tsx");
  for (const path of ["", "/etc/passwd", "C:\\repo\\a.ts", "../a.ts", "a/../../b", "a\0b", "a\nb"]) {
    assert.equal(normalizeSourcePath(path), null, path);
  }
  assert.equal(normalizeSourcePath("a".repeat(4096)), "a".repeat(4096));
  assert.equal(normalizeSourcePath("a".repeat(4097)), null);
});

test("source location parsing is strict, bounded, and symbol-optional", () => {
  assert.deepEqual(parseSourceLocation({ path: "src\\a.ts", line: 4, column: 2, symbol: "run" }), {
    path: "src/a.ts", line: 4, column: 2, symbol: "run",
  });
  assert.deepEqual(parseSourceLocation({ path: "src/a.ts" }, false), { path: "src/a.ts" });
  for (const value of [
    null,
    { path: "../a" },
    { path: "a", line: 0 },
    { path: "a", line: 1.5 },
    { path: "a", column: 2 },
    { path: "a", symbol: "" },
    { path: "a", symbol: "x".repeat(257) },
    { path: "a", extra: true },
    Object.create({ path: "a", line: 1 }),
  ]) assert.equal(parseSourceLocation(value), null);
  assert.equal(parseSourceLocation({ path: "a", symbol: "run" }, false), null);
});

test("prompt image references require bounded canonical integrity metadata", () => {
  const valid = {
    artifactId: "art_123",
    mimeType: "image/png",
    sizeBytes: 42,
    sha256: "a".repeat(64),
  };
  assert.deepEqual(validatePromptImageInputs([valid]), { ok: true });
  assert.match(validatePromptImageInputs([{ ...valid, sha256: "A".repeat(64) }]).error ?? "", /SHA-256/);
  assert.match(validatePromptImageInputs([{ ...valid, sizeBytes: 0 }]).error ?? "", /byte length/);
  assert.match(validatePromptImageInputs([{ ...valid, mimeType: "text/plain" }]).error ?? "", /unsupported MIME/);
  assert.match(validatePromptImageInputs([{ ...valid, data: "hidden-base64" } as never]).error ?? "", /unsupported fields/);
  assert.match(validatePromptImageInputs([null as never]).error ?? "", /malformed/);
});

test("promptImageCount counts inline and referenced images but not workspace references", () => {
  const referenced = { artifactId: "art_123", mimeType: "image/png", sizeBytes: 42, sha256: "a".repeat(64) };
  const inline = { mimeType: "image/png", data: "AAAA" };
  const workspace = {
    artifactId: "workspace:lines", mimeType: "application/vnd.wollipog.workspace-reference+json", sizeBytes: 0,
    sha256: "c".repeat(64), referenceVersion: 1, kind: "lines", path: "src/session.ts",
    rootFingerprint: "b".repeat(64), targetFingerprint: "c".repeat(64), startLine: 18, endLine: 21,
  } as const;
  assert.equal(promptImageCount(undefined), 0);
  assert.equal(promptImageCount([]), 0);
  assert.equal(promptImageCount([inline]), 1);
  assert.equal(promptImageCount([inline, workspace, referenced]), 2);
  assert.equal(promptImageCount([workspace]), 0);
});

test("columnForStatus maps every SessionStatus to the expected column", () => {
  for (const status of ALL_STATUSES) {
    assert.equal(
      columnForStatus(status),
      EXPECTED_COLUMN[status],
      `status ${status} should map to ${EXPECTED_COLUMN[status]}`,
    );
  }
});

test("columnForStatus only ever returns columns declared in BOARD_COLUMNS", () => {
  const boardIds = new Set(BOARD_COLUMNS.map((c) => c.id));
  for (const status of ALL_STATUSES) {
    assert.ok(
      boardIds.has(columnForStatus(status)),
      `${columnForStatus(status)} must be a declared board column`,
    );
  }
});

test("starting and running share the running column", () => {
  assert.equal(columnForStatus("starting"), columnForStatus("running"));
  assert.equal(columnForStatus("starting"), "running");
});

test("completed, failed and stopped all collapse into done", () => {
  assert.equal(columnForStatus("completed"), "done");
  assert.equal(columnForStatus("failed"), "done");
  assert.equal(columnForStatus("stopped"), "done");
});

test("TERMINAL_STATUSES is exactly completed/failed/stopped", () => {
  assert.deepEqual([...TERMINAL_STATUSES].sort(), ["completed", "failed", "stopped"]);
});

test("isTerminal agrees with TERMINAL_STATUSES for every status", () => {
  for (const status of ALL_STATUSES) {
    assert.equal(
      isTerminal(status),
      TERMINAL_STATUSES.includes(status),
      `isTerminal(${status}) should match membership in TERMINAL_STATUSES`,
    );
  }
});

test("isTerminal is true for terminal statuses", () => {
  assert.equal(isTerminal("completed"), true);
  assert.equal(isTerminal("failed"), true);
  assert.equal(isTerminal("stopped"), true);
});

test("isTerminal is false for non-terminal statuses", () => {
  for (const status of ["queued", "starting", "running", "input_required", "idle"] as SessionStatus[]) {
    assert.equal(isTerminal(status), false, `${status} should not be terminal`);
  }
});

test("archive requires a confirmed stop for every non-terminal lifecycle", () => {
  for (const status of ALL_STATUSES) {
    assert.equal(
      archiveRequiresStop(status),
      ["queued", "starting", "running", "input_required", "idle"].includes(status),
      status,
    );
  }
});

test("BOARD_COLUMNS covers exactly the set of columns columnForStatus can return", () => {
  const produced = new Set(ALL_STATUSES.map(columnForStatus));
  const declared = new Set(BOARD_COLUMNS.map((c) => c.id));
  // Every column columnForStatus produces must be declared.
  for (const col of produced) {
    assert.ok(declared.has(col), `${col} produced by columnForStatus must be declared`);
  }
  // The declared set is exactly { queued, running, input_required, review, done }.
  assert.deepEqual(
    [...declared].sort(),
    ["done", "input_required", "queued", "review", "running"],
  );
});

test("BOARD_COLUMNS has unique ids and non-empty titles", () => {
  const ids = BOARD_COLUMNS.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, "column ids must be unique");
  for (const c of BOARD_COLUMNS) {
    assert.ok(c.title.length > 0, `column ${c.id} must have a title`);
  }
});

test("parseMessage returns the parsed object for valid JSON", () => {
  const parsed = parseMessage<{ type: string; n: number }>('{"type":"heartbeat","n":7}');
  assert.deepEqual(parsed, { type: "heartbeat", n: 7 });
});

test("parseMessage parses JSON primitives and arrays", () => {
  assert.equal(parseMessage<number>("42"), 42);
  assert.equal(parseMessage<boolean>("true"), true);
  assert.equal(parseMessage<null>("null"), null);
  assert.deepEqual(parseMessage<number[]>("[1,2,3]"), [1, 2, 3]);
});

test("parseMessage returns null for invalid JSON and never throws", () => {
  for (const bad of ["", "not json", "{", "{type:1}", "undefined", "{ \"a\": }"]) {
    let result: unknown;
    assert.doesNotThrow(() => {
      result = parseMessage(bad);
    });
    assert.equal(result, null, `${JSON.stringify(bad)} should parse to null`);
  }
});

test("summarizeQuestionAnswers keeps chosen labels and bounded free text, never secret or email content (#2188)", () => {
  const questions: AgentQuestion[] = [
    { id: "pick", question: "Pick one", options: [{ label: "A" }, { label: "B" }] },
    { id: "many", question: "Pick several", multiSelect: true, options: [{ label: "X" }, { label: "Y" }, { label: "Z" }] },
    { id: "other", question: "Or type", options: [{ label: "A" }], allowOther: true },
    { id: "secret", question: "Token", options: [{ label: "Use Saved" }], allowOther: true, secret: true },
    { id: "email", question: "Email", options: [], allowOther: true, inputFormat: "email" },
    { id: "long", question: "Long", options: [], allowOther: true },
    { id: "skipped", question: "Optional", options: [], allowOther: true, required: false },
  ];
  const long = "😀".repeat(QUESTION_ANSWER_SUMMARY_TEXT_MAX_LENGTH + 10);
  const summary = summarizeQuestionAnswers(questions, {
    many: ["Z", "X"], pick: "B", other: "my own words", secret: "Use Saved", email: "a@example.com", long,
  }, (text) => text.replace("own", "[hidden]"));
  assert.deepEqual(summary.slice(0, 5), [
    { questionId: "pick", selected: ["B"] },
    { questionId: "many", selected: ["Z", "X"] },
    { questionId: "other", text: "my [hidden] words" },
    { questionId: "secret", withheld: true },
    { questionId: "email", withheld: true },
  ]);
  assert.equal(summary[5]!.truncated, true);
  assert.equal(Array.from(summary[5]!.text!).length, QUESTION_ANSWER_SUMMARY_TEXT_MAX_LENGTH,
    "the bound counts characters, never splitting a surrogate pair");
  assert.equal(summary.length, 6, "an unanswered optional question has no entry");
  assert.deepEqual(summarizeQuestionAnswers(questions, {}), []);
});

test("validateQuestionAnswers accepts valid, empty (dismiss), rejects unknown/unoffered/wrong-shape", () => {
  const questions = [
    { id: "Lang?", question: "Lang?", options: [{ label: "TS" }, { label: "Py" }] },
    { id: "Feats?", question: "Feats?", multiSelect: true, options: [{ label: "Auth" }, { label: "API" }] },
  ];
  assert.equal(validateQuestionAnswers(questions, {}), null); // dismiss
  assert.equal(validateQuestionAnswers(questions, { "Lang?": "TS", "Feats?": ["Auth", "API"] }), null);
  assert.match(validateQuestionAnswers(questions, { "Nope?": "TS" })!, /unknown question/);
  assert.equal(validateQuestionAnswers(questions, { "Lang?": "Rust", "Feats?": ["Auth"] }), null);
  assert.match(validateQuestionAnswers(questions, { "Lang?": ["TS"], "Feats?": ["Auth"] } as never)!, /offered label/);
  assert.equal(validateQuestionAnswers(questions, { "Lang?": "TS", "Feats?": "Auth" }), null);
  assert.match(validateQuestionAnswers(questions, { "Lang?": "TS" })!, /missing answer/);
});

test("every choice question accepts exclusive custom text regardless of allowOther (#1595)", () => {
  for (const allowOther of [undefined, false, true]) {
    for (const multiSelect of [false, true]) {
      const question = { id: "q", question: "Choose", options: [{ label: "Audit" }], multiSelect, allowOther,
        minSelections: 2, maxLength: 20 };
      assert.equal(isSupportedAgentQuestion(question), true);
      assert.equal(validateQuestionAnswers([question], { q: "My own answer" }, "submit"), null);
      assert.equal(validateQuestionAnswers([question], { q: "Audit" }, "submit"), null);
      assert.match(validateQuestionAnswers([question], { q: " " }, "submit")!, /non-empty/);
      assert.match(validateQuestionAnswers([question], { q: "x".repeat(21) }, "submit")!, /at most/);
      if (multiSelect) {
        assert.match(validateQuestionAnswers([question], { q: ["custom"] }, "submit")!, /not offered/);
        assert.deepEqual(summarizeQuestionAnswers([question], { q: "Audit" }), [{ questionId: "q", text: "Audit" }]);
      }
    }
  }
});

test("validateQuestionAnswers: duplicate multi-select labels + prototype-chain ids are rejected", () => {
  const multi = [{ id: "Feats?", question: "Feats?", multiSelect: true, options: [{ label: "Auth" }, { label: "API" }] }];
  assert.match(validateQuestionAnswers(multi, { "Feats?": ["Auth", "Auth"] })!, /duplicate/);

  // An agent-controlled id like "constructor" must not satisfy the missing-answer check via
  // the prototype chain.
  const proto = [
    { id: "Lang?", question: "Lang?", options: [{ label: "TS" }] },
    { id: "constructor", question: "constructor", options: [{ label: "X" }] },
  ];
  assert.match(validateQuestionAnswers(proto, { "Lang?": "TS" })!, /missing answer/);
  assert.equal(validateQuestionAnswers(proto, { "Lang?": "TS", constructor: "X" }), null);
});

test("validateQuestionAnswers accepts bounded free text and optional provider form fields", () => {
  const questions = [
    { id: "name", question: "Name", options: [], allowOther: true, minLength: 2, maxLength: 8 },
    { id: "count", question: "Count", options: [], allowOther: true, inputFormat: "integer" as const, minimum: 1, maximum: 4 },
    { id: "note", question: "Note", options: [], allowOther: true, required: false },
  ];
  assert.equal(validateQuestionAnswers(questions, { name: "Ada", count: "3" }), null);
  assert.match(validateQuestionAnswers(questions, {}, "submit")!, /missing answer/);
  assert.equal(validateQuestionAnswers(questions, {}, "dismiss"), null);
  assert.match(validateQuestionAnswers(questions, { name: "Ada", count: "3" }, "dismiss")!, /dismissal/);
  assert.match(validateQuestionAnswers(questions, { name: "A", count: "3" })!, /at least 2/);
  assert.match(validateQuestionAnswers(questions, { name: "Ada", count: "3.5" })!, /valid integer/);
  assert.match(validateQuestionAnswers(questions, { name: "Ada", count: "5" })!, /above its maximum/);
});

test("free-text validation bounds answers when the provider declares no maxLength", () => {
  const question = { id: "note", question: "Note", options: [], allowOther: true };
  const atLimit = "n".repeat(DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH);
  assert.equal(validateQuestionFreeText(question, atLimit), null);
  assert.match(
    validateQuestionFreeText(question, `${atLimit}n`)!,
    new RegExp(`at most ${DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH} character`),
  );
  assert.match(
    validateQuestionAnswers([question], { note: `${atLimit}n` })!,
    new RegExp(`at most ${DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH} character`),
  );
  // A provider-declared bound still wins when it is present.
  const bounded = { ...question, maxLength: 8 };
  assert.match(validateQuestionFreeText(bounded, "n".repeat(9))!, /at most 8 character/);
});

test("validateQuestionAnswers enforces provider primitive formats", () => {
  const question = (id: string, inputFormat: "email" | "url" | "date" | "date-time") => [{
    id,
    question: id,
    options: [],
    allowOther: true,
    inputFormat,
  }];
  assert.equal(validateQuestionAnswers(question("email", "email"), { email: "ada@example.com" }), null);
  assert.match(validateQuestionAnswers(question("email", "email"), { email: "not-an-email" })!, /email address/);
  assert.equal(validateQuestionAnswers(question("url", "url"), { url: "urn:example:wollipog" }), null);
  assert.match(validateQuestionAnswers(question("url", "url"), { url: "not a uri" })!, /valid URI/);
  assert.equal(validateQuestionAnswers(question("date", "date"), { date: "2024-02-29" }), null);
  assert.match(validateQuestionAnswers(question("date", "date"), { date: "2024-02-30" })!, /valid date/);
  assert.equal(validateQuestionAnswers(question("date-time", "date-time"), { "date-time": "2026-08-22T12:30" }), null);
  assert.match(validateQuestionAnswers(question("date-time", "date-time"), { "date-time": "tomorrowish" })!, /date and time/);
});

test("validateQuestionAnswers enforces provider multi-select cardinality", () => {
  const questions = [{
    id: "features",
    question: "Features",
    multiSelect: true,
    options: [{ label: "A" }, { label: "B" }, { label: "C" }],
    minSelections: 2,
    maxSelections: 2,
  }];
  assert.equal(validateQuestionAnswers(questions, { features: ["A", "B"] }), null);
  assert.match(validateQuestionAnswers(questions, { features: ["A"] })!, /at least 2/);
  assert.match(validateQuestionAnswers(questions, { features: ["A", "B", "C"] })!, /at most 2/);
});

const scopeOrganization = (id = "org"): ResourceScope => ({
  organizationId: id,
  owner: { kind: "organization", organizationId: id },
});
const scopeUser = (id: string, organizationId = "org"): ResourceScope => ({
  organizationId,
  owner: { kind: "user", userId: id },
});
const scopeTeam = (id: string, organizationId = "org"): ResourceScope => ({
  organizationId,
  owner: { kind: "team", teamId: id },
});

test("scope audience containment is conservative and organization-bounded", () => {
  const cases: Array<[string, ResourceScope, ResourceScope, boolean]> = [
    ["organization to same organization", scopeOrganization(), scopeOrganization(), true],
    ["user to organization", scopeUser("one"), scopeOrganization(), true],
    ["team to organization", scopeTeam("one"), scopeOrganization(), true],
    ["user to same user", scopeUser("one"), scopeUser("one"), true],
    ["user to different user", scopeUser("one"), scopeUser("two"), false],
    ["team to same team", scopeTeam("one"), scopeTeam("one"), true],
    ["team to different team", scopeTeam("one"), scopeTeam("two"), false],
    ["user to team", scopeUser("one"), scopeTeam("one"), false],
    ["team to user", scopeTeam("one"), scopeUser("one"), false],
    ["different organization", scopeUser("one", "other"), scopeOrganization(), false],
  ];
  for (const [name, narrower, wider, expected] of cases) {
    assert.equal(scopeAudienceContained(narrower, wider), expected, name);
  }
});

test("the Orchestrator role is independent of the provider permission mode", async () => {
  const { isOrchestratorLaunch, orchestratorAdditiveCapability, sessionRole, usesOrchestratorPresetPermissions } =
    await import("./index.js");
  assert.equal(sessionRole({ role: "orchestrator", permissionMode: "acceptEdits" }), "orchestrator");
  assert.equal(sessionRole({ role: "normal", permissionMode: "orchestrator" }), "normal",
    "an explicit role wins over the legacy preset literal");
  assert.equal(sessionRole({ permissionMode: "orchestrator" }), "orchestrator",
    "pre-v160 peers encode the role only as the coupled preset");
  assert.equal(sessionRole({ permissionMode: "default" }), "normal");
  assert.equal(sessionRole({ role: null, permissionMode: null }), "normal");
  assert.equal(isOrchestratorLaunch({ config: { permissionMode: "acceptEdits" }, orchestrator: { strictProjectIsolation: false } }), true,
    "a v144+ launch policy is the role signal for every provider permission mode");
  assert.equal(isOrchestratorLaunch({ config: { permissionMode: "orchestrator" } }), true);
  assert.equal(isOrchestratorLaunch({ config: { permissionMode: "acceptEdits" } }), false);
  assert.equal(usesOrchestratorPresetPermissions({ permissionMode: "orchestrator" }), true);
  assert.equal(usesOrchestratorPresetPermissions({ permissionMode: "acceptEdits" }), false);
  assert.equal(usesOrchestratorPresetPermissions(undefined), false);
  assert.equal(orchestratorAdditiveCapability("claude-code"), "orchestratorAdditiveRole");
  assert.equal(orchestratorAdditiveCapability("codex"), "orchestratorAdditiveCodex");
  assert.equal(orchestratorAdditiveCapability("codex-app-server"), "orchestratorAdditiveCodex");
  assert.equal(orchestratorAdditiveCapability("pi"), "orchestratorAdditivePi");
  for (const coupled of ["acp", undefined, null]) {
    assert.equal(orchestratorAdditiveCapability(coupled), undefined,
      "every other harness still requires the coupled preset");
  }
  assert.equal(orchestratorAdditiveCapability("acp"), undefined,
    "the ACP provider-mode permission contract was audited and found not sound, so ACP keeps the coupled preset");
});

test("the additive Orchestrator role is advertised separately from the coupled preset", () => {
  const caps = (extra: Partial<AgentCapabilities> = {}): AgentCapabilities => ({
    models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: true,
    ...extra,
  });
  // A v163+ runner attests the role directly. This is the only accepted signal for Pi, whose
  // preset advertisement additionally encodes the strict boundary the additive role never needs.
  assert.equal(advertisesOrchestratorAdditiveRole("pi", caps({ orchestratorAdditive: true })), true);
  assert.equal(advertisesOrchestratorAdditiveRole("pi", caps({ permissionModes: ["orchestrator"] })), false,
    "the coupled preset advertisement is never a substitute for Pi's additive attestation");
  assert.equal(advertisesOrchestratorAdditiveRole("pi", caps()), false);

  // Claude and the Codex drivers keep working from a pre-v163 advertisement, because their preset
  // preconditions are a superset of their additive ones, so the stand-in is only conservative.
  for (const driver of ["claude-code", "codex", "codex-app-server"] as const) {
    assert.equal(advertisesOrchestratorAdditiveRole(driver, caps({ permissionModes: ["orchestrator"] })), true);
    assert.equal(advertisesOrchestratorAdditiveRole(driver, caps({ orchestratorAdditive: true })), true);
    assert.equal(advertisesOrchestratorAdditiveRole(driver, caps({ permissionModes: ["default"] })), false);
  }

  // Harnesses with no additive shape never advertise one, however they are described.
  for (const driver of ["acp", "unknown", undefined, null]) {
    assert.equal(advertisesOrchestratorAdditiveRole(driver, caps({ orchestratorAdditive: true })), false);
    assert.equal(advertisesOrchestratorAdditiveRole(driver, caps({ permissionModes: ["orchestrator"] })), false);
  }
  assert.equal(advertisesOrchestratorAdditiveRole("pi", undefined), false);

  // Catalog truth, not session truth: a session snapshot never narrows the attestation.
  const catalog = caps({ permissionModes: ["default"], orchestratorAdditive: true });
  assert.equal(mergeSessionCapabilities(catalog, { supportsSteering: false })?.orchestratorAdditive, true,
    "an overlay leaves the runner's attestation intact");
  assert.equal(mergeSessionCapabilities(catalog, caps({ permissionModes: ["default"] }))?.orchestratorAdditive, true,
    "even a full provider-native snapshot does not drop it");
  assert.equal(
    mergeSessionCapabilities(catalog, caps({ orchestratorAdditive: false }))?.orchestratorAdditive, false,
    "a snapshot that states it explicitly still wins");
});

test("image tool results are installation truth that session snapshots never drop (#1492)", () => {
  const caps = (extra: Partial<AgentCapabilities> = {}): AgentCapabilities => ({
    models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: true,
    ...extra,
  });
  const catalog = caps({ imageToolResults: true, orchestratorAdditive: true });
  assert.equal(mergeSessionCapabilities(catalog, undefined)?.imageToolResults, true);
  assert.equal(mergeSessionCapabilities(catalog, { supportsSteering: false })?.imageToolResults, true,
    "an overlay leaves the runner's attestation intact");
  const snapshot = mergeSessionCapabilities(catalog, caps({ supportsImages: true }));
  assert.equal(snapshot?.imageToolResults, true, "even a full provider-native snapshot does not drop it");
  assert.equal(snapshot?.orchestratorAdditive, true, "and both attestations survive together");
  assert.equal(snapshot?.supportsImages, true, "while the snapshot keeps its own prompt-image transport");
  assert.equal(mergeSessionCapabilities(catalog, caps({ imageToolResults: false }))?.imageToolResults, false,
    "a snapshot that states it explicitly still wins");
  const plain = caps();
  assert.equal(mergeSessionCapabilities(caps(), plain), plain, "nothing to inherit keeps the snapshot as is");
});

test("a worktree-recovery hold names its recovery step, the branch and the worktree, without a command to run inside it (#1650)", () => {
  const recovery = {
    recoveryId: "worktree-recovery:x",
    detectedAt: 7,
    selectedPath: "/tmp/my repo/it's here",
    expectedBranch: "agent/s_1",
    detail: "the selected worktree could not be verified before a live turn",
  };
  assert.equal(worktreeRecoveryAction(recovery),
    "Restore branch agent/s_1 in /tmp/my repo/it's here and select that worktree again with select_worktree, or select " +
    "or create another worktree for this session with select_worktree or create_worktree.");
  for (const reader of [undefined, { canManageWorktrees: true }, { canManageWorktrees: false }]) {
    assert.doesNotMatch(worktreeRecoveryAction(recovery, reader), /`|\bgit\b|-C\b/u, "no shell command for the agent-managed worktree");
  }
  assert.match(worktreeRecoveryAction(recovery), /select_worktree/u);
  assert.match(worktreeRecoveryAction(recovery), /create_worktree/u);
  assert.deepEqual(sessionHolds({}), []);
  assert.deepEqual(sessionHolds({ worktreeRecovery: null }), []);
  const [hold] = sessionHolds({ worktreeRecovery: recovery }, [
    { kind: "workflow_decision_resolution", occurrenceId: "wd_1", since: 8 },
  ]);
  assert.deepEqual(hold, {
    kind: "worktree_recovery",
    holdId: "worktree-recovery:x",
    since: 7,
    reason: recovery.detail,
    recoveryAction: worktreeRecoveryAction(recovery),
    heldResumes: [{ kind: "workflow_decision_resolution", occurrenceId: "wd_1", since: 8 }],
  });
  assert.equal(Object.hasOwn(sessionHolds({ worktreeRecovery: recovery })[0]!, "heldResumes"), false);
});

test("worktree-recovery advice names select_worktree and create_worktree only to a reader that may manage the worktrees (#1863)", () => {
  const recovery = { selectedPath: "/w/s_1", expectedBranch: "agent/s_1" };
  assert.equal(worktreeRecoveryAction(recovery, { canManageWorktrees: true }), worktreeRecoveryAction(recovery),
    "a reader that may act reads the server's copy");
  const refused = worktreeRecoveryAction(recovery, { canManageWorktrees: false });
  assert.equal(refused,
    "Only the session owner or its controlling Orchestrator can recover this session's worktree: ask them to restore " +
    "branch agent/s_1 in /w/s_1 and select that worktree again, or to " +
    "select or create another worktree for this session.");
  assert.doesNotMatch(refused, /select_worktree|create_worktree/u);

  // sessionHolds writes every hold for its reader, and a reader allowed everything changes nothing.
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "worktree-rebind:1", since: 1, target: "/w/next",
    queuedPrompts: 1, unfinishedBackgroundJobs: 1, canStopJobs: true as const,
  };
  const worktreeRecovery = { ...recovery, recoveryId: "worktree-recovery:1", detectedAt: 1, detail: "switched" };
  const everything = { canStopJobs: true, canRestart: true, canManageWorktrees: true };
  assert.deepEqual(sessionHolds({ worktreeRecovery, queueHold }, [], everything), sessionHolds({ worktreeRecovery, queueHold }));
  const nothing = { canStopJobs: false, canRestart: false, canManageWorktrees: false };
  const [worktreeHold, queued] = sessionHolds({ worktreeRecovery, queueHold }, [], nothing);
  assert.equal(worktreeHold?.recoveryAction, worktreeRecoveryAction(recovery, nothing));
  assert.equal(queued?.recoveryAction, queueHoldRecoveryAction(queueHold, nothing));
  assert.doesNotMatch(queued?.recoveryAction ?? "", /stop_background_job|restart_session/u);
});

test("a queued prompt held behind a handoff waiting on background work is a hold that names its way out (#1651)", () => {
  const queueHold = {
    kind: "worktree_rebind" as const,
    holdId: "worktree-rebind:5000",
    since: 5_000,
    target: "/repos/x/.agent-worktrees/fix-1651",
    queuedPrompts: 1,
    unfinishedBackgroundJobs: 1,
    oldestUnfinishedJob: { launchType: "monitor" as const, startedAt: Date.UTC(2026, 8, 25, 0, 12, 53) },
  };
  const [hold] = sessionHolds({ queueHold });
  assert.equal(hold?.kind, "worktree_rebind");
  assert.equal(hold?.holdId, "worktree-rebind:5000");
  assert.equal(hold?.since, 5_000);
  assert.equal(hold?.reason, queueHoldReason(queueHold));
  assert.equal(hold?.recoveryAction, queueHoldRecoveryAction(queueHold));
  assert.match(hold!.reason, /The queued message cannot start: the provider must first move to worktree \/repos\/x\/\.agent-worktrees\/fix-1651/u);
  assert.match(hold!.reason, /waits for 1 background job with no terminal status \(a monitor started at 2026-09-25T00:12Z\)\./u);
  assert.match(hold!.recoveryAction, /Wait for the unfinished background job to end/u);
  assert.match(hold!.recoveryAction, /restart_session/u);
  // Every cost of the bounded way out is stated, not discovered: an explicit restart carries no
  // background work forward, the runner rejects the queued prompts, and the control plane revokes
  // unconsumed approvals.
  assert.match(hold!.recoveryAction, /background job end and no undelivered result is recovered/u);
  assert.match(hold!.recoveryAction, /the queued message is discarded and must be sent again/u);
  assert.match(hold!.recoveryAction, /is revoked and must be requested again/u);
  assert.doesNotMatch(hold!.recoveryAction, /keeps the queued|recovers the/u);
  assert.equal(Object.hasOwn(hold!, "heldResumes"), false);

  const several = sessionHolds({ queueHold: {
    ...queueHold, kind: "provider_account_switch", holdId: "provider-account-switch:7", target: "work@example.com",
    queuedPrompts: 3, unfinishedBackgroundJobs: 2, oldestUnfinishedJob: { launchType: "agent", startedAt: 0 },
  } }, [{ kind: "workflow_decision_resolution", occurrenceId: "wd_9", since: 9 }]);
  assert.equal(several[0]?.kind, "provider_account_switch");
  assert.match(several[0]!.reason, /^The 3 queued messages cannot start: the provider must first switch to provider account work@example\.com/u);
  assert.match(several[0]!.reason, /2 background jobs with no terminal status \(the oldest, a subagent started at 1970-01-01T00:00Z\)/u);
  assert.match(several[0]!.recoveryAction, /If they never end/u);
  assert.match(several[0]!.recoveryAction, /background jobs end and no undelivered result is recovered/u);
  assert.match(several[0]!.recoveryAction, /the queued messages are discarded and must be sent again/u);
  assert.deepEqual(several[0]?.heldResumes, [{ kind: "workflow_decision_resolution", occurrenceId: "wd_9", since: 9 }]);

  // Both holds can coexist, and each keeps its own identity and reason.
  const recovery = {
    recoveryId: "worktree-recovery:x", detectedAt: 7, selectedPath: "/w/s_1", expectedBranch: "agent/s_1",
    detail: "the selected worktree could not be verified before a live turn",
  };
  assert.deepEqual(sessionHolds({ worktreeRecovery: recovery, queueHold }).map((item) => item.kind),
    ["worktree_recovery", "worktree_rebind"]);
  assert.deepEqual(sessionHolds({ worktreeRecovery: null, queueHold: null }), []);
});

test("a hold the runner bounds says when the work ends and does not offer a restart that discards the queue (#1778)", () => {
  const queueHold = {
    kind: "worktree_rebind" as const,
    holdId: "worktree-rebind:5000",
    since: 5_000,
    target: "/repos/x/.agent-worktrees/fix-1778",
    queuedPrompts: 1,
    unfinishedBackgroundJobs: 1,
    oldestUnfinishedJob: { launchType: "monitor" as const, startedAt: Date.UTC(2026, 8, 25, 0, 12, 53) },
    endsAt: Date.UTC(2026, 8, 25, 1, 48, 43),
  };
  const [hold] = sessionHolds({ queueHold });
  assert.equal(hold?.reason, queueHoldReason(queueHold), "the reason is unchanged");
  assert.equal(hold?.recoveryAction,
    "Wait for the unfinished background job to end; the handoff and the queued message then proceed on their own. " +
    "If it is still running at 2026-09-25T01:48Z, Wollipog ends it, records it as killed, and then runs the handoff " +
    "and the queued message in order; a finished job's result from the same turn is still delivered. " +
    "Do not restart the session to get past this hold: a restart discards the queued message.");
  const several = queueHoldRecoveryAction({ ...queueHold, queuedPrompts: 2, unfinishedBackgroundJobs: 3 });
  assert.match(several, /If they are still running at 2026-09-25T01:48Z, Wollipog ends them, records each as killed/u);
  assert.match(several, /a restart discards the queued messages\.$/u);
});

test("a hold whose runner can stop one job names that action before the bound or a restart (#1780)", () => {
  const queueHold = {
    kind: "worktree_rebind" as const,
    holdId: "worktree-rebind:5000",
    since: 5_000,
    target: "/repos/x/.agent-worktrees/fix-1780",
    queuedPrompts: 1,
    unfinishedBackgroundJobs: 1,
    canStopJobs: true as const,
  };
  assert.equal(queueHoldRecoveryAction(queueHold),
    "Wait for the unfinished background job to end; the handoff and the queued message then proceed on their own. " +
    "To end it now, stop it by its job id with stop_background_job (get_session lists the unfinished jobs) or with " +
    "Stop Job in the Background Work panel: only that job ends, it is recorded as killed, and the conversation keeps " +
    "running. Once no unfinished job remains, the handoff and the queued message run in order. " +
    "Do not restart the session to get past this hold: a restart discards the queued message.");
  const bounded = queueHoldRecoveryAction({
    ...queueHold, queuedPrompts: 2, unfinishedBackgroundJobs: 2, endsAt: Date.UTC(2026, 8, 25, 1, 48, 43),
  });
  assert.match(bounded, /To end one now, stop it by its job id with stop_background_job/u);
  assert.match(bounded, /the queued messages run in order; Wollipog also ends any job still running at 2026-09-25T01:48Z\. /u);
  assert.doesNotMatch(bounded, /restart_session/u);
});

test("a hold whose runner keeps the queue across a restart states what a restart keeps and what it costs (#1779)", () => {
  const queueHold = {
    kind: "worktree_rebind" as const,
    holdId: "worktree-rebind:5000",
    since: 5_000,
    target: "/repos/x/.agent-worktrees/fix-1779",
    queuedPrompts: 2,
    unfinishedBackgroundJobs: 1,
    restartKeepsQueue: true as const,
  };
  assert.equal(queueHoldRecoveryAction(queueHold),
    "Wait for the unfinished background job to end; the handoff and the queued messages then proceed on their own. " +
    "If it never ends (a monitor whose condition never fires ends only with its provider process), restart the session " +
    "with restart_session, knowing what that costs: the provider and its background job end, with unfinished work " +
    "recorded as killed and unrecoverable and a finished result still owed reported after the restart; " +
    "the queued messages are kept and run after the restart; " +
    "and any approved workflow decision the session has not yet consumed is revoked, and the restarted session is told " +
    "which ones to request again.");
  for (const hold of [
    { ...queueHold, canStopJobs: true as const },
    { ...queueHold, endsAt: Date.UTC(2026, 8, 25, 1, 48, 43) },
  ]) {
    const action = queueHoldRecoveryAction(hold);
    assert.match(action, /to restarting the session: a restart keeps the queued messages but ends every background job and relaunches the provider\.$/u);
    assert.doesNotMatch(action, /discard/u);
  }
  assert.match(queueHoldRecoveryAction({ ...queueHold, restartKeepsQueue: undefined }),
    /the queued messages are discarded and must be sent again/u, "an older runner's restart still discards the queue");
});

test("queue-hold advice written for a reader names only the actions that reader may take (#1857)", () => {
  const base = {
    kind: "worktree_rebind" as const,
    holdId: "worktree-rebind:5000",
    since: 5_000,
    target: "/repos/x/.agent-worktrees/fix-1857",
    queuedPrompts: 1,
    unfinishedBackgroundJobs: 1,
  };
  const holds = [
    base,
    { ...base, restartKeepsQueue: true as const },
    { ...base, endsAt: Date.UTC(2026, 8, 25, 1, 48, 43) },
    { ...base, canStopJobs: true as const },
    { ...base, canStopJobs: true as const, restartKeepsQueue: true as const, endsAt: Date.UTC(2026, 8, 25, 1, 48, 43) },
  ];
  for (const hold of holds) {
    assert.equal(queueHoldRecoveryAction(hold, { canStopJobs: true, canRestart: true }), queueHoldRecoveryAction(hold),
      "a reader allowed both reads the server's advice");
    for (const reader of [
      { canStopJobs: false, canRestart: true },
      { canStopJobs: true, canRestart: false },
      { canStopJobs: false, canRestart: false },
    ]) {
      const advice = queueHoldRecoveryAction(hold, reader);
      assert.match(advice, /^Wait for the unfinished background job to end; the handoff and the queued message then proceed on their own\./u);
      if (!reader.canStopJobs) assert.doesNotMatch(advice, /Stop Job|stop_background_job/u, "a reader who cannot stop jobs is not told to");
      if (!reader.canRestart) assert.doesNotMatch(advice, /restart/iu, "a reader who cannot restart is not told about restarting");
    }
  }

  assert.equal(queueHoldRecoveryAction({ ...base, canStopJobs: true }, { canStopJobs: false, canRestart: true }),
    "Wait for the unfinished background job to end; the handoff and the queued message then proceed on their own. " +
    "Only the session owner or its controlling Orchestrator can end it sooner; ask them if it must end now. " +
    "Do not restart the session to get past this hold: a restart discards the queued message.",
    "a non-owning admin may restart, so the warning against restarting stays");
  assert.equal(queueHoldRecoveryAction({ ...base, canStopJobs: true, unfinishedBackgroundJobs: 2, endsAt: Date.UTC(2026, 8, 25, 1, 48, 43) },
    { canStopJobs: false, canRestart: false }),
  "Wait for the unfinished background jobs to end; the handoff and the queued message then proceed on their own. " +
    "Only the session owner or its controlling Orchestrator can end one sooner; ask them if it must end now. " +
    "Wollipog also ends any job still running at 2026-09-25T01:48Z.");
  assert.equal(queueHoldRecoveryAction(base, { canStopJobs: false, canRestart: false }),
    "Wait for the unfinished background job to end; the handoff and the queued message then proceed on their own. " +
    "If it never ends (a monitor whose condition never fires ends only with its provider process), the hold clears " +
    "only when someone who can act on this session steps in; ask its owner.");
  assert.equal(queueHoldRecoveryAction(base, { canStopJobs: false, canRestart: true }), queueHoldRecoveryAction(base),
    "a hold its runner cannot stop names restarting to anyone allowed to restart");
});

test("a releasable hold names Proceed Now only to a reader who may stop its jobs (#3752)", () => {
  // The observed case: one pending id with no listed job, so nothing can be stopped by id.
  const hold = {
    kind: "worktree_rebind" as const, holdId: "worktree-rebind:9", since: 9, target: "/w/next",
    queuedPrompts: 1, unfinishedBackgroundJobs: 1, endsAt: Date.UTC(2026, 9, 28, 5, 40),
    canRelease: true as const, restartKeepsQueue: true as const,
  };
  const owner = queueHoldRecoveryAction(hold, { canStopJobs: true, canRestart: true });
  assert.equal(owner, queueHoldRecoveryAction(hold), "a reader allowed everything reads the server's copy");
  assert.match(owner, /release the hold with release_queue_hold \(hold worktree-rebind:9\) or with Proceed Now/u);
  assert.match(owner, /records each as killed at your request, and then runs the handoff and the queued message in order/u);
  assert.match(owner, /Wollipog also ends any job still running at 2026-10-28T05:40Z\./u);
  assert.match(owner, /Prefer proceeding now to restarting the session/u);
  assert.doesNotMatch(owner, /stop_background_job/u, "no job can be stopped by id");

  const stoppable = queueHoldRecoveryAction({ ...hold, canStopJobs: true }, { canStopJobs: true, canRestart: true });
  assert.match(stoppable, /To end only one job instead, stop it by its job id with stop_background_job/u);

  const viewer = queueHoldRecoveryAction(hold, { canStopJobs: false, canRestart: false });
  assert.match(viewer, /Only the session owner or its controlling Orchestrator can end it sooner/u);
  assert.doesNotMatch(viewer, /release_queue_hold|Proceed Now|restart/u);
});

test("a hold's reason says when Background Work does not list the work it waits on (#3752)", () => {
  const hold = {
    kind: "worktree_rebind" as const, holdId: "worktree-rebind:9", since: 9, target: "/w/next",
    queuedPrompts: 1, unfinishedBackgroundJobs: 1,
  };
  const listed = queueHoldReason(hold);
  assert.match(listed, /waits for 1 background job with no terminal status\.$/u);
  assert.match(queueHoldReason({ ...hold, unlistedJobs: [{ id: "tool:toolu_1", kind: "provisional" }] }),
    /waits for 1 background job with no terminal status, which Background Work does not list\.$/u);
  assert.match(queueHoldReason({
    ...hold, unfinishedBackgroundJobs: 2,
    unlistedJobs: [{ id: "a", kind: "unregistered" }, { id: "b", kind: "unregistered" }],
  }), /waits for 2 background jobs with no terminal status, none of which Background Work lists\.$/u);
  assert.match(queueHoldReason({
    ...hold, unfinishedBackgroundJobs: 3,
    oldestUnfinishedJob: { launchType: "shell", startedAt: Date.UTC(2026, 9, 28, 4, 0) },
    unlistedJobs: [{ id: "tool:toolu_1", kind: "provisional" }],
  }), /\(the oldest, a shell command started at 2026-10-28T04:00Z\), 1 of which Background Work does not list\.$/u);
});

test("reviewer executable security requires a runner that understands the human policy", () => {
  assert.equal(runnerSupportsProtocol(324, "reviewerSecurityPolicy"), false);
  assert.equal(runnerSupportsProtocol(325, "reviewerSecurityPolicy"), true);
});

test("an approval names exactly one action; a choice is refused toward a question (v439)", () => {
  const option = (n: number) => ({ optionId: `o${n}`, label: `Option ${n}` });
  assert.equal(approvalChoiceRefusal([option(1)]), null, "one action is an approval");
  for (const [options, given] of [[[], "0"], [[option(1), option(2)], "2"]] as const) {
    const refusal = approvalChoiceRefusal(options);
    assert.ok(refusal?.includes(`; ${given} options given`), `${given} options are refused`);
    assert.match(refusal!, /kind "question"/u, "the refusal names the question form");
    assert.match(refusal!, /Nothing was requested\.$/u);
  }
  assert.match(approvalChoiceRefusal(undefined)!, /^an approval names exactly one action, which the owner approves or declines with Do Not Proceed\. /u,
    "a missing list is refused without a count");
});

test("only a one-action approval is approved rather than chosen (#5377)", () => {
  const action = { optionId: "rollout", label: "Roll the heartbeat change out to every runner now", description: "Restarts each runner once" };
  const other = { optionId: "hold", label: "Hold" };
  assert.deepEqual(oneActionApprovalOption({ category: "owner_decision", question: "Roll out?", options: [action] }), action, "an Owner Approval");
  assert.deepEqual(oneActionApprovalOption({ category: "implementation_question", question: "Roll out?", options: [action] }), action,
    "a child's kind-less approval");
  assert.equal(oneActionApprovalOption({ category: "owner_decision", question: "Roll out?", options: [action, other] }), null,
    "an approval stored with several options before v439 keeps them");
  assert.equal(oneActionApprovalOption({ category: "owner_decision", kind: "question", question: "Which?", options: [action] }), null,
    "an Owner Question");
  assert.equal(oneActionApprovalOption({ category: "implementation_question", kind: "question", question: "Which?", options: [action] }), null,
    "a child's question");
  assert.equal(oneActionApprovalOption({ category: "owner_decision", question: "Delegate?", options: [action],
    ruleDelegation: { rule: { source: "~/.claude/CLAUDE.md", quote: "Ask before merging." }, categories: ["pr_merge"], boundaryRevision: 1 } }), null,
  "a personal-rule delegation keeps its server-set options");
  assert.equal(oneActionApprovalOption({ category: "owner_decision", question: "Allow one SSH check on node-0?",
    options: [{ optionId: "confirm", label: "Run SSH Preflight" }],
    operation: { slot: 1, kind: "ssh_preflight", host: "node-0.example.invalid", account: "worker", hostPin: "SHA256:pin",
      identity: "SHA256:id", command: "true", output: "exit_status_only", ownerId: "owner", boundaryRevision: 1, expiresAt: 1 } }), null,
  "an owner operation keeps its server-written verb");
  assert.equal(oneActionApprovalOption(null), null);
});
