#!/usr/bin/env node
/** Offline #2939 acceptance runner. Never creates a live grant or invokes a real provider/forge. */
import { constants, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, isAbsolute, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";

export const acceptanceMatrix = Object.freeze([
  { id: "joined-authority", criteria: ["root-planning", "generic-child-permission", "image-feedback-repair", "concurrent-consume", "restart-stale-grant", "exception-continuation"],
    files: ["apps/control-plane/src/full-control-acceptance.integration.test.ts", "apps/control-plane/src/campaign-authority.test.ts", "packages/protocol/src/campaign-authority.test.ts"] },
  { id: "recovery-and-mutation", criteria: ["uncertain-mutation-reconciliation", "runner-steering-dedup", "own-child-decision-access", "audience-refusal", "agent-uncertain-steering-resolution", "ancestor-decision-access", "ancestor-decision-list", "descendant-decision-mutation-refusal"],
    pending: ["actual-integrated-steering-recovery", "actual-integrated-descendant-decision-inspection"],
    files: ["apps/control-plane/src/workflow-action-reconciliation-route.integration.test.ts", "apps/control-plane/src/session-descendants-route.integration.test.ts", "apps/runner/src/session-manager-steering.test.ts"] },
  { id: "media-integrity", criteria: ["all-candidate-frames", "transient-integrity", "unsupported-video-fallback"],
    files: ["apps/control-plane/src/video-frame-decode.test.ts", "apps/control-plane/src/video-frame-validation.test.ts", "apps/control-plane/src/ui-evidence-review.test.ts"] },
  { id: "delivery-and-cleanup", criteria: ["simulated-forge-not-delivery", "ledger-follow-up-dedup", "cleanup-refusal", "durable-report", "attention-semantics"],
    files: ["apps/control-plane/src/campaign-status-acceptance.integration.test.ts", "apps/control-plane/src/campaign-work-state.test.ts", "apps/control-plane/src/campaign-report-recovery.test.ts", "apps/control-plane/src/session-attention.db.test.ts"] },
  { id: "provider-boundary", criteria: ["managed-provider-restrictions", "unknown-effects", "out-of-bound-repository"],
    files: ["apps/runner/src/orchestrator-provider-permissions.test.ts", "apps/runner/src/orchestrator-additive-campaign.integration.test.ts"] },
  { id: "budget-and-review-sessions", criteria: ["finite-fixture-allowance", "child-at-create-rollback", "historical-native-receipt-accounting", "review-session-admission", "review-usage-checkpoint-reconnect", "retirement-mixed-version", "unknown-usage-reservation"],
    pending: ["actual-managed-review-session-dispatch", "actual-review-session-usage-settlement", "actual-media-only-sdk-enforcement", "actual-daily-limit-and-orphan-recovery"],
    files: ["apps/control-plane/src/campaign-budget.test.ts", "apps/control-plane/src/review-sessions.test.ts", "apps/runner/src/session-manager-review.test.ts", "apps/runner/src/retired-review-jobs.test.ts"] },
  { id: "provider-rejection-recovery", criteria: ["identical-rejection-hold", "uncertain-failure-not-rejection", "successful-turn-recovery"],
    files: ["apps/runner/src/session-manager-rejection-hold.test.ts"] },
  { id: "operator-handoffs", criteria: ["owner-rule-routing", "reviewer-group-trust", "worktree-continuation"],
    pending: ["#4137-live-codex-owner-gate", "#3715-post-reboot-review-admission", "#3810-linux-relaunch-write-and-commit"],
    files: ["apps/control-plane/src/owner-rule.test.ts", "apps/runner/src/review-private-group.test.ts", "apps/runner/src/session-manager-worktree-continuation.test.ts"] },
]);

export const liveSteps = Object.freeze([
  "Freeze reviewed integrated main and prerequisite merge commits; verify actual current runtime capabilities.",
  "Operator establishes disposable services/state and the exact Human-authorized target repository; never reuse hosting ports or databases.",
  "Operator verifies existing account/profile, official prices and stricter limits; authenticate outside the campaign if needed.",
  "Verify the advertised Codex review installation, captured model, effort and limits, and campaign accounting support. Refuse retired review jobs.",
  "Probe the actual media-only reviewer namespace and tools; generate fresh private oracle afterward, outside that namespace.",
  "Complete normal-video certification separately per docs/video-review-certification-runbook.md. Only the Human operator inspects and resolves the three certification gates and registers proof. Verify current certification before measured authorization.",
  "One authenticated-human ingress composes exact repository/objective/scope/effects, finite aggregate allowance and private evidence disclosure.",
  "Capture authoritative server authorization and admission digests; record all later human requests, acknowledgments and policy edits as failures of the positive run.",
  "Resolve epic membership; implement the sanitized test UI interaction; capture screenshot and normal paced video through approved private Session storage.",
  "Deliver exact screenshot plus every normal-video source frame to the admitted reviewer; retain original UI-gate artifact snapshot and separate actual reviewer provenance.",
  "Require criteria-bound defect/verdict and complete ordered delivery proof; compare blind answers against the committed private oracle after the reviewer finishes.",
  "Repair verified feedback, recapture/re-review changed bytes and current head; run an admitted cross-model review session with the configured harness/model/effort and managed Session usage, separately from media review.",
  "For both PRs bind each admitted review session to the requester, pushed head and read-only snapshot. Verify the current valid upvote and reconcile each reservation against final Session usage, including invalid attempts.",
  "Check required branch CI on the reviewed pushed SHA; consume exact merge admission; observe successful merge-group CI and actual MERGED with commit on default branch.",
  "Record/adjudicate one justified related follow-up, inspect duplicates, sanitize/review exact title/body/labels, publish once and read back exact payload.",
  "Complete that follow-up through review, exact-head and merge-group CI and actual merge; close delivered test issues through enforced authority and read them back.",
  "Verify direct stacked dependents; delete only safe merged branches; verify child reports, retired clean worktrees and stopped/archived sessions.",
  "Confirm informational completion without a required result acknowledgment; reconcile model-priced usage separately from billed invoice evidence.",
  "Repeat adversarial fault cases in fresh bounded attempts; never reset allowance, review epoch, grants, mutation identity or oracle boundary.",
]);

const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const text = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 2048;
const positive = (value) => Number.isFinite(value) && value > 0;
const integer = (value) => Number.isSafeInteger(value) && value > 0;

function disjointDirectories(left, right) {
  if (!text(left) || !text(right) || !isAbsolute(left) || !isAbsolute(right)) return false;
  const below = (parent, child) => {
    const part = relative(resolve(parent), resolve(child));
    return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
  };
  return !below(left, right) && !below(right, left);
}

// Plan the records to collect, not fictional IDs, votes or costs for future PRs.
// See ReviewSessionView, SessionView and CampaignBudgetUsageCheckpoint in packages/protocol.
function checkReviewPlan(review, evidence, need) {
  const identifier = (value, max = 256) => text(value) && value.length <= max && !/[\s\x00-\x1f\x7f]/u.test(value) &&
    !/^(?:auto|automatic|default)$/iu.test(value);
  // Native Claude implementation requires a Codex cross-model review. The harness and
  // Session driver have different names. Compare the selection to the operator's
  // catalog excerpt. Only discovery can prove the excerpt and capability digest.
  const advertised = review?.advertisedModel;
  // Match explicit OpenAI IDs as in reviewModelFamily (protocol/review-settings.ts).
  // A driver fallback alone cannot establish the model family in an offline plan.
  const openAIModel = identifier(review?.model) && /^(gpt|codex|o[134])(?:[-\d.]|$)/iu.test(review.model.split("/").at(-1));
  need(review?.harness === "codex" && review.driver === "codex-app-server" &&
    identifier(review.runnerId) && identifier(review.agentId) && text(review.accountProfile) &&
    openAIModel && advertised?.id === review.model && advertised.hidden !== true &&
    identifier(review.effort, 64) && Array.isArray(advertised.efforts) && advertised.efforts.includes(review.effort) &&
    digest(review.capabilitiesSha256), "review_session_identity");
  // Campaign charging needs runner v232. Require the retirement-aware control plane (v254)
  // and the separate configuration advertisement, not a version alone.
  need(review?.route === "request_review_session" && integer(review.runnerProtocol) &&
    review.runnerProtocol >= 232 && integer(review.controlPlaneProtocol) && review.controlPlaneProtocol >= 254 &&
    review.configuration === true &&
    review.snapshot === "read_only_exact_pushed_head" && integer(review.roundBudget) &&
    review.roundBudget <= 32 && review.attemptsPerRound === 2 &&
    review.accounting === "managed_workers_only" && review.unpriced === "stop" &&
    review.reserveBeforeLaunch === true &&
    !["profile", "controllerSha256", "executableSha256", "cliVersion", "controlledReview"].some(key => Object.hasOwn(review, key)),
  "review_session_admission");

  const covers = (fields, required) => Array.isArray(fields) && fields.length === required.length &&
    required.every(field => fields.includes(field));
  need(evidence?.coverage === "every_attempt_original_and_follow_up" &&
    covers(evidence.reviewSession, ["reviewSessionId", "requesterSessionId", "pullRequest", "headSha", "reviewer",
      "round", "state", "stale", "validated", "verdict", "outputTruncated", "findings"]) &&
    evidence.requireVerifiedUpvoteOnMergeHead === true, "review_session_verdict_evidence");
  need(covers(evidence?.session, ["id", "kind", "review", "runnerId", "agentId", "driver", "model", "effort",
    "tokensIn", "tokensOut", "toolCallCount", "costUsd", "costSource"]) &&
    covers(evidence.campaign, ["allocation", "campaignBudgetDispatch", "campaignBudgetCheckpoint", "actual", "outstanding"]) &&
    evidence.reconcileFinalCheckpoint === true, "review_session_usage_evidence");
}

/** Checks completeness only. Agent-authored JSON is never evidence of human authority/readiness. */
export function inspectLivePlan(plan) {
  const blockers = [];
  const need = (condition, code) => { if (!condition) blockers.push(code); };
  need(plan?.version === 2 && plan?.status === "proposed", "plan_format");
  // The hosting repository is never an implicit sandbox. It is admissible only as the explicit
  // Human-authorized target that names it, with the Human's ceiling covering the plan's allowance.
  const target = plan?.repositoryTarget;
  const hostingRepository = text(plan?.repository) && plan.repository.toLowerCase() === "picoduck/wollipog";
  const authorizedTarget = target?.kind === "human_authorized_repository" && target?.authorizedBy === "human" &&
    text(target?.repository) && text(plan?.repository) && target.repository.toLowerCase() === plan.repository.toLowerCase() &&
    positive(target?.costCeilingUsd) && positive(plan?.limits?.costUsd) && plan.limits.costUsd <= target.costCeilingUsd &&
    text(target?.reason);
  need(text(plan?.repository) && /^[\w.-]+\/[\w.-]+$/u.test(plan.repository) &&
    (target === undefined ? !hostingRepository : authorizedTarget), "isolated_repository");
  need(text(plan?.objective), "objective");
  need(Array.isArray(plan?.scope?.originalIssues) && plan.scope.originalIssues.length > 0 &&
    plan.scope.originalIssues.every(integer) && new Set(plan.scope.originalIssues).size === plan.scope.originalIssues.length,
  "exact_original_issue_scope");
  need(Array.isArray(plan?.scope?.effects) && ["issue_create", "issue_close", "branch_push", "pull_request_create", "pull_request_merge", "merged_branch_delete", "session_archive", "worktree_retire"].every((effect) => plan.scope.effects.includes(effect)), "effects");
  need(plan?.scope?.relatedFollowUps === 1, "bounded_related_follow_up");
  need(sha(plan?.integration?.reviewedMainSha) && Array.isArray(plan?.integration?.mergedPrerequisites) &&
    [2934, 2935, 2936, 2937, 2938, 2940, 1321, 1448, 1469].every((issue) =>
      plan.integration.mergedPrerequisites.some((p) => p?.issue === issue && sha(p?.mergeCommitSha))), "integrated_main_proof");
  need(positive(plan?.limits?.costUsd) && integer(plan?.limits?.toolCalls) && integer(plan?.limits?.concurrency) &&
    integer(plan?.limits?.wallTimeMinutes) && plan?.limits?.followUps === 1 &&
    plan?.limits?.faultAttempts === 6, "finite_aggregate_limits");
  need(plan?.limits?.onExhaustion === "stop_without_override" && plan?.limits?.unknownUsage === "retain_reservation", "no_limit_reset");
  // The Human fixed this release run's root: native Claude Code, claude-opus-5-5, high effort.
  need(plan?.provider?.root?.driver === "claude-code" && plan?.provider?.root?.context === "native" &&
    plan?.provider?.root?.model === "claude-opus-5-5" && plan?.provider?.root?.effort === "high" &&
    text(plan?.provider?.root?.accountProfile), "fixed_root_profile");
  // Delegated video admission refuses `mixed_peer` unless the controller, the child and the reviewer
  // each declare the paced video review contract (reviewerAdmissionPrerequisites in
  // apps/control-plane/src/evidence-review-worker.ts). Only a native Claude Code agent with a
  // re-proven media-only reviewer attestation advertises it (withMediaReviewerCapabilities in
  // apps/runner/src/index.ts), so the root and every implementation child must be one. Children the
  // plan does not declare could run any harness, so they fail closed too.
  const pacedPeer = (agent) => agent?.driver === "claude-code" && agent?.context === "native";
  need(pacedPeer(plan?.provider?.root) && pacedPeer(plan?.provider?.children) &&
    text(plan?.provider?.children?.accountProfile), "paced_video_peers");
  need(["codex-app-server", "claude-code"].includes(plan?.provider?.media?.driver) && text(plan?.provider?.media?.model) &&
    text(plan?.provider?.media?.provider) && text(plan?.provider?.media?.accountProfile) &&
    digest(plan?.provider?.media?.capabilitiesSha256) && text(plan?.provider?.media?.retentionDisclosure), "exact_media_profile_disclosure");
  // The installed Claude Code media-only reviewer (#1321 PR B): the pinned CLI, exactly the two
  // scoped media tools and a dedicated key, attested by the runner. Codex cannot prove a media-only
  // tool allowlist, so it is refused here exactly as the runner refuses it.
  const nativeBoundary = plan?.provider?.media?.nativeBoundary;
  need(nativeBoundary?.profile === "claude-code-media-only-v1" && nativeBoundary?.driver === "claude-code" &&
    plan?.provider?.media?.driver === "claude-code" && plan?.provider?.media?.model === "claude-opus-5-5" &&
    nativeBoundary?.effort === "high" && nativeBoundary?.cliVersion === "2.1.296" &&
    digest(nativeBoundary?.executableSha256) && digest(nativeBoundary?.namespacePolicySha256) &&
    JSON.stringify(nativeBoundary?.tools) === JSON.stringify(["review_video_evidence_frame", "submit_video_evidence_verdict"]) &&
    nativeBoundary?.credential === "dedicated_api_key" && nativeBoundary?.supported === true &&
    digest(nativeBoundary?.attestationSha256) && nativeBoundary.attestationSha256 === plan?.provider?.media?.capabilitiesSha256 &&
    digest(nativeBoundary?.deniedRoutesProofSha256) &&
    nativeBoundary?.completeToolAllowlist === true && nativeBoundary?.isolatedContext === true &&
    nativeBoundary?.immutableResumePolicy === true, "native_media_boundary");
  checkReviewPlan(plan?.provider?.codeReview, plan?.evidence?.codeReview, need);
  need(plan?.evidence?.destinationKind === "private_session_artifacts" && text(plan?.evidence?.destination) &&
    text(plan?.evidence?.retention) && plan?.evidence?.sanitizedGeneratedMediaOnly === true, "private_destination_retention");
  need(plan?.evidence?.videoProfile === "paced-silent-complete-frames-v1" && plan?.evidence?.allSourceFrames === true &&
    plan?.evidence?.candidateOnly === false && plan?.evidence?.originalGateSnapshotPreserved === true, "normal_video_original_gate");
  const certification = plan?.evidence?.normalVideoCertification;
  need(text(certification?.proofId) && digest(certification?.proofSha256) &&
    digest(certification?.capabilitiesSha256) && certification.capabilitiesSha256 === plan?.provider?.media?.capabilitiesSha256 &&
    text(certification?.separateOperatorReservationId) && certification?.completedBeforeAuthorization === true,
  "normal_video_certification");
  need(disjointDirectories(plan?.oracle?.operatorDirectory, plan?.oracle?.reviewerDirectory) && digest(plan?.oracle?.namespaceProbeSha256) &&
    plan?.oracle?.generateAfterNamespaceProbe === true && plan?.oracle?.mediaOnlyTools === true, "blind_oracle_namespace");
  need(text(plan?.isolation?.controlPlaneData) && text(plan?.isolation?.runnerState) &&
    plan?.isolation?.hostingStackChanges === false && plan?.isolation?.newPersistentGrants === false, "isolated_services");
  need(text(plan?.cleanup?.failurePolicy) && plan?.cleanup?.preserveUncertainEffects === true &&
    plan?.cleanup?.verifyForgeAndRetirement === true, "recovery_cleanup");
  need(plan?.accounting?.modelPricedSeparateFromBilled === true && plan?.accounting?.unpricedIsZero === false &&
    plan?.accounting?.meterInvalidAttempts === true, "usage_provenance");
  // A prepared plan cannot activate missing runtime adapters or certify its own approval.
  return { status: "blocked", planComplete: blockers.length === 0, blockers,
    requiredIndependentChecks: ["authenticated_human_envelope", "registered_integrated_adapters", "actual_namespace_enforcement",
      "actual_media_and_cost_proof", "current_server_capabilities", "actual_review_session_admission",
      "verified_review_session_identity_and_verdict", "settled_review_session_usage",
      target === undefined ? "isolated_repository_operator_authorization" : "human_repository_target_authorization"],
    liveExecutionAvailable: false, releaseAcceptanceProven: false };
}

export function isolateTestEnvironment(source) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(WOLLIPOG_|MAM_|RUNNER_|CONTROL_PLANE_|CODEX_|CLAUDE|OPENAI_|ANTHROPIC_|AWS_|AZURE_|GOOGLE_|GEMINI_|GH_|GITHUB_)/iu.test(key) &&
    !/(?:^|_)(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|PRIVATE_KEY)(?:$|_)/iu.test(key)));
}

/** Open without blocking on a FIFO, reject devices, and bound reads even if the file grows. */
export function readPlan(path, io = { openSync, fstatSync, readSync, closeSync }) {
  const limit = 256 * 1024;
  const descriptor = io.openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = io.fstatSync(descriptor);
    if (!info.isFile() || info.size > limit) throw new Error("not a bounded regular file");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = io.readSync(descriptor, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > limit) throw new Error("oversize");
    return JSON.parse(bytes.subarray(0, length).toString("utf8"));
  } finally { io.closeSync(descriptor); }
}

export function main(args) {
  if (args[0] === "matrix" && args.length === 1) {
    console.log(JSON.stringify({ mode: "deterministic_only", suites: acceptanceMatrix,
      browser: ["delegated-ui-evidence-live.spec.ts", "campaign-status-live.spec.ts"], liveSteps }, null, 2));
    return 0;
  }
  if (args[0] === "check-plan" && args.length === 2) {
    try {
      const path = resolve(args[1]);
      const result = inspectLivePlan(readPlan(path));
      console.log(JSON.stringify(result, null, 2));
      return 2; // Even a structurally complete file grants no execution authority.
    } catch { console.error("Plan unreadable or invalid; no plan contents were logged."); return 2; }
  }
  if (args[0] === "run-deterministic" && args.length <= 2) {
    const suites = args[1] ? acceptanceMatrix.filter((suite) => suite.id === args[1]) : acceptanceMatrix;
    if (!suites.length) { console.error("Unknown deterministic suite."); return 2; }
    const root = fileURLToPath(new URL("..", import.meta.url));
    const env = isolateTestEnvironment(process.env);
    // Never forward the hosting Session credential/config to isolated synthetic test processes.
    for (const suite of suites) {
      console.log(`Deterministic Contract Suite: ${suite.id}`);
      const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-timeout=300000", ...suite.files],
        { cwd: root, env, stdio: "inherit", timeout: 600_000, killSignal: "SIGKILL" });
      if (result.error || result.status !== 0) return 1;
    }
    console.log("Listed deterministic suites finished. Skipped checks remain unverified. Pending integrated/live coverage remains unproven.");
    return 0;
  }
  console.error("Usage: node scripts/full-control-acceptance.mjs matrix | run-deterministic [suite] | check-plan <json>");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
