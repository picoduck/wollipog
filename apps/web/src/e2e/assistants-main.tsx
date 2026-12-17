import { nextCronFire } from "@wollipog/protocol/cron-schedule";
import { automationDecisions } from "./automation-decisions.js";
import React from "react";
import { createRoot } from "react-dom/client";
import {
  PROTOCOL_VERSION,
  ASSISTANT_DECISION_CATEGORIES,
  titleFromPrompt,
  type AssistantDecisionOutcome,
  type AssistantDecisionCategory,
  removePendingRequest,
  type AgentHarnessDefaultsView,
  type AssistantDecisionDefault,
  type AssistantDecisionDelegation,
  type AssistantThreadLimits,
  type AssistantThreadLaunchDefaults,
  type AssistantThreadLaunchDefaultsPatch,
  type ControlPlaneToUi,
  type PendingApproval,
  type ProjectView,
  type RunnerView,
  type SessionConfig,
  type SessionEvent,
  type SessionNamingSettingsView,
  type SessionView,
  type UiSnapshotMessage,
} from "@wollipog/protocol";
import { Shell } from "../App.js";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { AssistantThread, AssistantThreadDefaults, CreateAssistantThreadRequest } from "../assistant-threads.js";
import type { AssistantOwnerConfirmation, AssistantThreadAccountChoices, ChangeAssistantThreadAccountRequest, ChangeAssistantThreadHarnessRequest, OrchestratorCampaignBudgetDefault } from "@wollipog/protocol";
import { FeedbackProvider, useFeedback } from "../components/FeedbackProvider.js";
import { installMobileViewportFallback } from "../mobile-viewport.js";
import { assistantDecisionHistoryFixture } from "./assistant-decision-fixture.js";
import { assistantReceiptFixture, receiptStressTitle } from "./assistant-receipt-fixture.js";
import { campaignProjection, workSummary } from "./campaign-status-fixtures.js";
import { confirmationResultFixture, longConfirmationTarget } from "./wollipog-prompt-fixture.js";
import { ThemeProvider } from "../components/ThemeProvider.js";
import { InstanceScopeProvider } from "../instance-scope.js";
import { viewFromPath, viewPath, type ViewNavigation } from "../navigation.js";
import { StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import "../styles.css";

/**
 * The Assistants section (#4664) against a stub of the provisional Thread API shared with #4663.
 * This page is the only place the stub lives: the dashboard itself ships no fake threads.
 *
 * `?threads=owner-only` is a person who isn't an organization owner (every route answers 403),
 * `?threads=unavailable` is a control plane without the Thread API (every route answers 404),
 * `?threads=empty` one with no threads yet, `?threads=long` a dozen threads with titles at the
 * 120-character limit, `?threads=inbox` a busy inbox with server previews and archived threads,
 * `?threads=failed` a failed list read, and the default three threads, the first of which
 * launched two sessions, one of them waiting on a tool approval. The SPA path rides in `?path=`.
 * `window.assistantsAdvance()` finishes the running launched session, as its stream would.
 * `?confirm=N` (1–8) gives the first thread N owner confirmations waiting for its owner (#4665).
 * `?attention=N` gives the first thread a confirmation, the second a question, and extra threads confirmations (#4723).
 * `?streaming-reply` opens a running turn fed by `window.assistantsReplyChunk`.
 */
const SCOPE = "assistants-e2e";
const params = new URLSearchParams(location.search);
const streamingReply = params.has("streaming-reply");
const scenario = params.get("threads") ?? "some";
const attentionCount = Number(params.get("attention") ?? 0);
const limitsScenario = params.get("limits");
const spendingScenario = params.get("spending");
const overBudgetBar = params.get("thread-bar") === "over-budget";
const panelScenario = params.get("thread-panel");
const healthScenario = params.get("thread-health");
const campaignScenario = params.get("campaign");
const resultScenario = params.get("confirmation-result");
const receiptScenario = params.get("transcript-receipts");
const delegationScenario = params.get("delegation");
let decisionHistoryCanRetry = false;
Object.defineProperty(window, "allowDecisionHistoryRetry", { value: () => { decisionHistoryCanRetry = true; } });
const showDelegation = delegationScenario === "stress" || delegationScenario === "ci-old" || delegationScenario === "release-old";
const longScopes = params.has("long-scopes");
const evidenceScenario = params.get("evidence");
const migrationScenario = params.get("harness-change");
const stressHarnessLabel = "Codex App Server With a Long Installation Label on the Shared Engineering Machine";
const stressAccountLabel = "Engineering Shared Subscription With a Long Account Display Name";
let settleHarnessLaunch: (() => void) | undefined;
Object.defineProperty(window, "finishAssistantHarnessChange", { value: () => settleHarnessLaunch?.() });
const missingEvidenceIds = evidenceScenario === "refused-stress"
  ? Array.from({ length: 16 }, (_, index) => `settings-desktop-dark-preview-${String(index + 1).padStart(2, "0")}`)
  : ["desktop-dark", "desktop-light", "phone-dark", "phone-light"];
const NOW = Date.now();
const minute = 60_000;
const accountScenario = params.get("accounts");
const newThreadScenario = params.get("new-thread");
const fixtureAccountRef = (index: number) => `acct:${index.toString(16).padStart(16, "0")}`;
const fixtureAccounts: AssistantThreadAccountChoices["accounts"] = [
  { accountRef: fixtureAccountRef(1), label: "Studio Subscription" },
  { accountRef: fixtureAccountRef(2), label: "DesignResearchAndEngineeringSubscriptionForLongRunningProjectsAcrossTheEntireNorthAmericanWorkspace" },
  { accountRef: fixtureAccountRef(3), label: "Field Subscription", reason: "signed_out" },
  { accountRef: fixtureAccountRef(4), label: "Remote Subscription", reason: "context_incompatible" },
  { accountRef: fixtureAccountRef(5), label: "Metered Account", reason: "api_billing" },
  { accountRef: fixtureAccountRef(6), label: "Review Subscription", reason: "usage_exhausted", retryAt: NOW + 120 * minute },
  { accountRef: fixtureAccountRef(7), label: "QA Subscription" },
  { accountRef: fixtureAccountRef(8), label: "Weekend Subscription" },
  { accountRef: fixtureAccountRef(9), label: "Release Subscription" },
];
const triageAccount = fixtureAccounts[accountScenario === "stress" ? 1 : 6]!;
const accountSelections = new Map([["thr_triage", triageAccount.accountRef]]);

const workEmail = "work.me@example.com";
const homeEmail = "home.me@example.org";

function fixtureAccountChoices(harness: string, currentAccountRef?: string): AssistantThreadAccountChoices {
  const accounts = accountScenario === "composer-stress" ? [
    ...fixtureAccounts,
    { accountRef: fixtureAccountRef(11), label: "Planning Subscription" },
    { accountRef: fixtureAccountRef(12), label: "Operations Subscription" },
  ] : accountScenario === "stress" ? fixtureAccounts
    : accountScenario === "choices" ? [fixtureAccounts[0]!, ...fixtureAccounts.slice(2, 6)]
    // Two eligible accounts named by an email each, for hidden-email choices.
    : accountScenario === "emails" ? [
      { accountRef: fixtureAccountRef(12), label: workEmail },
      { accountRef: fixtureAccountRef(13), label: homeEmail },
      fixtureAccounts[0]!,
    ]
    : [fixtureAccounts[0]!, fixtureAccounts[6]!, fixtureAccounts[2]!];
  // `codex-account=offline`: the Codex account's Machine is away, so it is not among the choices.
  if (harness === "codex" && params.get("codex-account") === "offline") return { accounts: [], currentAccountRef };
  return harness === "codex"
    ? { accounts: [{ accountRef: fixtureAccountRef(10), label: "Codex Studio" }], policyAccountRef: fixtureAccountRef(10), currentAccountRef }
    : { accounts, policyAccountRef: fixtureAccountRef(1), currentAccountRef };
}

const runner: RunnerView = {
  runnerId: "runner-1",
  hostname: "build-box",
  displayName: migrationScenario && migrationScenario !== "old" ? "Shared Engineering Machine" : "Build Box",
  os: "linux",
  version: "1",
  status: healthScenario === "machine_offline" ? "offline" : "online",
  agents: [
    { id: "claude", name: "Claude Code", command: "claude", args: [], env: {}, driver: "claude-code", available: true },
    { id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", available: true },
  ],
  workspaces: [{ id: "workspace-1", name: "Wollipog", path: "/repos/wollipog" }],
  connectedAt: 1,
  lastSeen: 1,
  protocolVersion: PROTOCOL_VERSION,
};

function session(id: string, title: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    id,
    runnerId: runner.runnerId,
    workspaceId: "workspace-1",
    workspaceName: "Wollipog",
    projectId: null,
    agentId: "claude",
    agentName: "Claude Code",
    title,
    status: "idle",
    column: "review",
    useWorktree: false,
    worktreePath: null,
    archived: false,
    createdAt: NOW - 40 * minute,
    updatedAt: NOW - 2 * minute,
    lastEventAt: NOW - 2 * minute,
    eventEpoch: 0,
    messageCount: 2,
    preview: null,
    pendingApproval: null,
    driver: "claude-code",
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    ...overrides,
  } as SessionView;
}

/** The Vite bump's install approval. `?deps=question` adds a nonblocking question beside it, which the
 * card shows once the approval is answered (#4776). */
const dockScenario = params.get("dock");
const dockCount = Number(params.get("dockCount") ?? 1);

function depsApproval(occurrenceId: string): PendingApproval {
  if (dockScenario === "question") {
    return {
      requestId: "req-lockfile", occurrenceId, kind: "question", title: "Choose a Lockfile", options: [],
      expiresAt: NOW + 14 * minute, async: true,
      questions: [{ id: "lockfile", question: "Which lockfile should I keep?",
        options: [{ label: "Workspace Lockfile" }, { label: "Package Lockfile" }] }],
    };
  }
  if (dockScenario === "rich") {
    return { requestId: "req-1", occurrenceId, kind: "authentication", title: "Select a Sign-In Method", options: [] };
  }
  const stress = dockScenario === "tool";
  const command = stress
    ? "pnpm install --frozen-lockfile --filter release-engineering-integration-test-fixtures --filter cross-platform-packaging-verification"
    : "pnpm install --frozen-lockfile";
  return {
    requestId: "req-1",
    occurrenceId,
    title: "Run pnpm install --frozen-lockfile",
    options: [
      { optionId: "allow", name: "Allow Once", kind: "allow_once" },
      { optionId: "reject", name: "Deny", kind: "reject_once" },
    ],
    kind: "permission",
    context: { input: command },
    ...(stress ? { expiresAt: NOW + 14 * minute, additionalRequests: Array.from({ length: dockCount - 1 }, (_, index) => ({
      requestId: `req-dock-${index}`, occurrenceId: `occ-dock-${index}`, kind: "permission",
      title: `Verify Release Engineering Package ${index + 2}`, context: { input: command }, expiresAt: NOW + 14 * minute,
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }, { optionId: "reject", name: "Deny", kind: "reject_once" }],
    })) } : {}),
    ...(params.get("deps") === "question" ? { additionalRequests: [{
      requestId: "req-lockfile", occurrenceId: "occ-lockfile", kind: "question", async: true,
      title: "Which lockfile should I keep?", options: [],
      questions: [{ id: "scope", question: "Which lockfile should I keep?", options: [{ label: "Workspace Lockfile" }] }],
    } as PendingApproval] } : {}),
  } as PendingApproval;
}

const sessions = new Map<string, SessionView>([
  ["sess-triage", session("sess-triage", "Triage Open Issues", params.has("queuedMessage") ? {
    status: "running",
    queued: [{
      id: "queued-checks",
      text: "Summarize the remaining CI checks",
      durableDeliveryState: "failed",
      durableDeliveryError: "The machine restarted before accepting this message.",
    }],
  } : { status: streamingReply ? "running" : "idle" })],
  ["sess-release", session("sess-release", "Ship the Release Notes", { status: "running", agentId: "codex", agentName: "Codex", driver: "codex-app-server" })],
  ["sess-cleanup", session("sess-cleanup", "Weekly Cleanup", { status: "idle", updatedAt: NOW - 26 * 60 * minute })],
  ["sess-flaky", session("sess-flaky", resultScenario === "stress" || dockScenario ? longConfirmationTarget : "Fix the Flaky Upload Test", { status: "running", updatedAt: NOW - minute })],
  ["sess-deps", session("sess-deps", dockScenario ? longConfirmationTarget : "Bump the Vite Group", {
    ...(resultScenario === "approved"
      ? { status: "stopped", archived: true }
      : dockScenario === "owner" || dockScenario === "campaign" || receiptScenario ? { status: "running" }
      : { status: "input_required", pendingApproval: depsApproval("occ-deps-1") }),
  })],
]);

const receiptSessionIds = receiptScenario === "many" || receiptScenario === "stress"
  ? Array.from({ length: 10 }, (_, index) => "sess-receipt-" + (index + 1))
  : ["sess-flaky", "sess-deps"];
for (const [index, id] of receiptSessionIds.entries()) {
  if (sessions.has(id)) continue;
  const title = receiptScenario === "stress" && index === 0 ? receiptStressTitle
    : receiptScenario === "stress" ? `Verify Architecture Packaging and Deployment for the Release Candidate on Machine ${index + 1}`
    : `Verification Session ${index + 1}`;
  sessions.set(id, session(id, title, { status: index % 2 ? "completed" : "running", updatedAt: NOW - minute + index }));
}

if (params.has("ci-rerun")) {
  const id = "sess-ci-rerun";
  const occurrenceId = "workflow_ci_rerun";
  const long = params.get("ci-rerun") === "long";
  const repository = long ? "some-organization-name/an-unusually-long-repository-name" : "engineering/release-validation";
  const runId = long ? 98765432109 : 44699507825;
  const jobId = long ? 98765432198765 : 136164180219;
  const jobName = long ? "Build, Typecheck and Bundle the Desktop Sidecar for Linux arm64" : "Build and Bundle";
  const attempt = long ? 12 : 2;
  sessions.set(id, session(id, "Investigate the CI Failure", { status: "input_required", pendingApproval: {
    requestId: occurrenceId, occurrenceId, kind: "workflow_decision", title: "CI Rerun Approval Required",
    options: [{ optionId: "approve", name: "Approve", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    workflowDecision: { requestId: occurrenceId, occurrenceId, sessionId: id, controllingSessionId: id,
      category: "ci_rerun", authority: "human", status: "pending", policyRevision: 0, createdAt: NOW,
      resourceKey: `ci_rerun:${repository}:${runId}:${attempt}`, resourceDigest: "b".repeat(64),
      resourceSnapshot: { category: "ci_rerun", repository, runId, jobId, jobName, attempt,
        headSha: "2d99e227b73fcad015264f7fe04674953df724b1" } },
  } }));
}

const releaseScenario = params.get("release-decision");
if (releaseScenario === "tag" || releaseScenario === "publish") {
  const id = "sess-release-decision";
  const occurrenceId = "workflow_release_decision";
  const repository = "engineering/release-validation";
  const category = releaseScenario === "tag" ? "release_tag" : "release_publish";
  const coordinates = { repository, tag: "v0.38.0", commitSha: "2d99e227b73fcad015264f7fe04674953df724b1",
    releasePayloadDigest: "a".repeat(64) };
  const resourceSnapshot = releaseScenario === "tag" ? { category: "release_tag" as const, ...coordinates }
    : { category: "release_publish" as const, ...coordinates, releaseId: 54921, releasePayload: {
      name: "Wollipog v0.38.0",
      body: [
        "# Release Notes",
        "This update adds separate approvals for creating a release tag and publishing a draft. Reviewers can see the exact commit, notes, and signed assets before choosing whether to proceed.",
        "The desktop bundle includes the runner and its sidecar for Linux, macOS, and Windows. The workflow checks each platform before packaging and verifies the signatures again before publication.",
        "If a release stops midway through verification, reopen the checkpoint after checking the job status. The release procedure repeats its checks against the same candidate before it can continue.",
        "Owners can review the approving thread from Inbox or Campaign Status. Those views show the repository, version, and delegation under which the decision was made.",
        "Installation instructions and signed checksums are included with the published assets.",
      ].join("\n\n"),
      draft: { name: "Release Draft", body: null, targetCommitish: "main" },
      assets: [
        "wollipog-desktop-v0.38.0-linux-arm64-standalone-with-signed-runner-and-bundled-sidecar.tar.gz",
        "wollipog-linux-x64.tar.gz",
        "wollipog-macos-arm64.dmg",
        "wollipog-macos-x64.dmg",
        "wollipog-windows-x64.msi",
        "wollipog-release-checksums.txt",
      ].map((name, index) => ({
        id: 23568 + index, name, size: 42240 + index * 1024,
        digest: `sha256:${(index + 10).toString(16).repeat(64)}`,
      })),
      previousStable: { id: 54920, tag: "v0.37.0" }, workflow: { runId: 4215871234, attempt: 2 },
    } };
  const title = releaseScenario === "tag" ? "Release Tag Approval Required" : "Release Publication Approval Required";
  sessions.set(id, session(id, "Prepare the Release", { status: "input_required", pendingApproval: {
    kind: "workflow_decision", requestId: occurrenceId, occurrenceId, title,
    options: [{ optionId: "approve", name: "Approve", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    workflowDecision: { requestId: occurrenceId, occurrenceId, sessionId: id, controllingSessionId: id, category,
      authority: "human", status: "pending", policyRevision: 0, createdAt: NOW,
      resourceKey: `${category}:${repository}:${coordinates.tag}`, resourceDigest: "c".repeat(64), resourceSnapshot },
  } }));
}

const delegationProjects: ProjectView[] = delegationScenario === "stress" ? Array.from({ length: 36 }, (_, index) => ({
  id: `project_${index}`, name: longScopes
    ? `Project ${index} · Release Validation, Engineering Infrastructure and Cross-Platform Compatibility`
    : index === 0 ? "Release Validation and Engineering " + "Dependencies".repeat(10) : `Project ${index}`,
  hidden: false, locations: [], activeSessionCount: 1, unarchivedSessionCount: 1, totalSessionCount: 1,
  createdAt: NOW, updatedAt: NOW,
})) : [];
for (const [index, project] of delegationProjects.entries()) {
  const id = `campaign_${index}`;
  const title = longScopes
    ? `Campaign ${index} · Review Long-Running Queue Checks and Coordinate Cross-Repository Deployment`
    : `Release Campaign ${index}`;
  sessions.set(id, session(id, title, { role: "orchestrator", projectId: project.id }));
}

const question: PendingApproval = {
  kind: "question", requestId: "ask-release", title: "Release Scope", options: [],
  questions: [{ id: "scope", question: "Which release should I write up?", options: [{ label: "Next Release" }, { label: "Last Release" }] }],
};

if (attentionCount > 0) {
  for (const id of ["sess-triage", "sess-release", "sess-cleanup"]) {
    sessions.set(id, { ...sessions.get(id)!, role: "assistant" });
  }
}
if (attentionCount > 1) {
  sessions.set("sess-release", session("sess-release", "Ship the Release Notes", {
    role: "assistant", status: "input_required", pendingApproval: structuredClone(question),
  }));
}

const access = { level: "full_access", destructive: "ask" } as const;
const antigravityCostRefusal = "Google Antigravity cannot run under a cost allowance because its ACP usage cannot be reliably priced.";

/** `?confirm=N` (#4665): the first thread's assistant asked for N destructive commands (1–8) and waits
 * for its owner: stop a session it launched, archive another, then stop a third, and so on round the
 * three. Approve Once and Deny settle one and republish the thread. */
function confirmation(index: number): AssistantOwnerConfirmation {
  const customCampaign = campaignScenario === "custom" || campaignScenario === "custom-saved";
  const antigravity = campaignScenario === "antigravity" || campaignScenario === "antigravity-saved";
  const budget = ["custom", "full-unlimited", "antigravity"].includes(campaignScenario ?? "") ? null : { costUsd: 20, toolCalls: 150 };
  const blockingReason = antigravity && budget ? antigravityCostRefusal : undefined;
  if (params.get("automation") !== null) {
    const campaignMode = params.get("automation") === "campaign";
    const cron = campaignMode ? "0 2 * * *" : "0 9 * * 1";
    const digest = index.toString(16).repeat(64);
    const creation: AssistantOwnerConfirmation = {
      id: `aoc_auto_${index}`,
      threadId: "thr_triage",
      operation: "auto_propose",
      title: "Create Automation",
      summary: "Creates this automation as an owner-authorized schedule with its own limits. It can keep running after this thread closes.",
      target: {
        kind: "automation",
        id: "new",
        label: campaignMode
          ? "Nightly Maintenance Campaign · Release Engineering · Build Machine"
          : "Weekly Read-Only Review · Release Engineering · Build Machine",
      },
      impact: [
        { label: "Name", value: campaignMode ? "Nightly Maintenance Campaign" : "Weekly Read-Only Review" },
        { label: "Schedule", value: campaignMode ? "0 2 * * * · UTC" : "0 9 * * 1 · UTC" },
        { label: "Initial State", value: index === 1 ? "Paused" : "Enabled" },
        { label: "Limits", value: campaignMode ? "$12 USD · 120 tool calls" : "$5 USD · 50 tool calls" },
        ...(campaignMode ? [{ label: "Campaign Mode", value: "Full Control" }] : []),
      ],
      arguments: [],
      automation: {
        digest,
        snapshot: {
          category: "automation_creation",
          targetDigest: "a".repeat(64),
          requestedSpecDigest: "b".repeat(64),
          nextFireAt: nextCronFire(cron, "UTC", NOW),
          expiresAt: NOW + 59 * minute,
          effectiveTargets: [{
            runnerId: "runner-build",
            workspaceId: "ws-release",
            agentId: "claude-native",
            role: "agent",
            config: { model: "claude-sonnet-4-6", effort: "high", permissionMode: "read-only" },
          }],
          spec: {
            name: campaignMode ? "Nightly Maintenance Campaign" : "Weekly Read-Only Review",
            cron,
            timezone: "UTC",
            enabled: index !== 1,
            misfirePolicy: { kind: "skip" },
            runnerPolicy: { kind: "wait" },
            concurrencyPolicy: "skip",
            limits: campaignMode ? { maxCostUsd: 12, maxToolCalls: 120 } : { maxCostUsd: 5, maxToolCalls: 50 },
            notifications: { pushEvents: ["succeeded", "failed"] },
            action: {
              kind: "create_session",
              request: {
                runnerId: "runner-build",
                workspaceId: "ws-release",
                projectId: "project-releases",
                projectLocationId: "loc-release",
                agentId: "claude-native",
                useWorktree: !campaignMode,
                config: { model: "claude-sonnet-4-6", effort: "high", permissionMode: "read-only" },
                prompt: campaignMode
                  ? `Coordinate nightly read-only repository audits without direct edits. ${"LongUnbrokenAutomationIdentifier".repeat(8)}`
                  : "Review repository health and open regressions without modifying files.",
                ...(campaignMode ? {
                  role: "orchestrator" as const,
                  orchestrator: {
                    delegation: {
                      parentControl: "questions" as const,
                      decisions: automationDecisions.decisions,
                    },
                  },
                  campaign: {
                    controlMode: "full_control" as const,
                    repository: "example/release-tools",
                    tasks: [
                      { key: "dead-code", title: "Dead Code Sweep", prompt: "Report unused exports without making edits." },
                      { key: "flaky-tests", title: "Flaky Tests Check", prompt: "Summarize intermittent test failures from recent CI runs." },
                    ],
                    fullControl: {
                      objective: "Maintain repository health within strict read-only review bounds.",
                      operations: automationDecisions.fullControlOperations,
                      budget: { costUsd: 10, toolCalls: 100, concurrency: 2, acceptedFollowUps: 1 },
                    },
                  },
                } : {}),
              },
            },
          },
        },
        targetDisplay: {
          projectName: "Release Engineering",
          locationName: "Release Checkout",
          locationPath: "/srv/repos/release-tools",
          runnerName: "Build Machine",
          workspaceName: "Release Tools",
          workspacePath: "/srv/repos/release-tools",
        },
        ...(campaignMode ? {
          campaignDecisions: {
            controlMode: "full_control",
            parentControl: "questions",
            ...automationDecisions,
            delegatablePolicyIds: [],
            budget: { costUsd: 10, toolCalls: 100, concurrency: 2, acceptedFollowUps: 1 },
          },
        } : {}),
      },
      status: "pending",
      createdAt: NOW - minute + index,
      expiresAt: NOW + 59 * minute,
      resolvedAt: null,
    };
    if (!params.has("edit")) return creation;
    const { automation, ...card } = creation;
    const { spec, effectiveTargets } = automation!.snapshot;
    const occurrence = (schedule: typeof spec) => schedule.enabled ? nextCronFire(schedule.cron, schedule.timezone, NOW) : null;
    const count = params.has("dense") ? 8 : 1;
    const updates = Array.from({length: count}, (_, i) => {
      const before = structuredClone(spec);
      before.name += count > 1 ? ` · Team ${i+1} · ${"LongTeamIdentifier".repeat(4)}` : "";
      const after = structuredClone(before);
      after.limits.maxCostUsd += 5;
      const override = after.action.kind === "create_session" ? after.action.request.campaign?.fullControl?.budget : undefined;
      if (after.action.kind === "create_session" && after.action.request.campaign) {
        after.action.request.orchestrator!.behavior = { followUps: "execute_approved" };
        if (i === 0) after.cron = "0 5 * * *";
        if (i === 1 && override) override.acceptedFollowUps = 2;
      }
      return { automationId: `auto_team_${i}`, expectedRevision: 2, before, after,
        beforeNextFireAt: occurrence(before), nextFireAt: occurrence(after), effectiveTargets,
        beforeCampaign: automation!.campaignDecisions, campaign: automation!.campaignDecisions && override && {
          ...automation!.campaignDecisions, followUps: "execute_approved" as const,
          budget: {
            ...automation!.campaignDecisions.budget,
            acceptedFollowUps: override.acceptedFollowUps ?? 1,
            costUsd: Math.min(after.limits.maxCostUsd, override.costUsd ?? Infinity),
            toolCalls: Math.min(after.limits.maxToolCalls, override.toolCalls ?? Infinity),
          },
        } };
    });
    return { ...card, operation: "auto_edit", title: "Update Automations",
      target: { kind: "automation", id: "auto_team_0", label: count === 1 ? spec.name : `${count} automations` },
      impact: [{ label: "Schedules", value: String(count) }],
      summary: "Applies all changes together to future runs under your authority. History and active campaigns stay unchanged. Pausing rejects pending trigger deliveries.",
      automationEdit: { digest, updates } };
  }
  if (campaignScenario !== null) return {
    id: `aoc_campaign_${index}`, threadId: "thr_triage", operation: "campaign_start", title: "Start Campaign",
    summary: "Starts an independent Orchestrator campaign with the settings and authority shown here." +
      (budget ? " Its usage is charged to its own campaign allowance." : ""),
    target: { kind: "project", id: "project-releases", label: index === 0
      ? "Release Engineering for Long-Running Cross-Platform Verification and Packaging · Build Machine"
      : "Release Engineering · Build Machine" },
    impact: [
      { label: "Campaign Mode", value: customCampaign ? "Custom" : "Full Control" },
      { label: "Campaign Budget", value: budget ? "$20 USD · 150 tool calls" : "No campaign budget applies." },
      { label: "Orchestrator Harness", value: "Codex (App Server)" },
      { label: "Orchestrator Model", value: "gpt-6.2-sol" },
      { label: "Orchestrator Effort", value: "high" },
      { label: "Child Harness", value: antigravity ? "Google Antigravity (google-antigravity)" : "Claude Code" },
      { label: "Child Model", value: antigravity ? "Gemini" : index === 0
        ? "claude-opus-5-5-release-engineering-long-context-verification-preview-fixture"
        : "claude-opus-5-5" },
      { label: "Child Effort", value: customCampaign ? "Automatic" : "high" },
      { label: "Concurrent Children", value: "2" },
      { label: "Follow-Ups", value: "Recommend Only · 0 accepted follow-ups" },
      { label: "Completion", value: "Retain" },
      { label: "Provider Permissions", value: "Harness Default" },
      { label: "Isolation", value: "Strict Project Isolation off · Integration Isolation off" },
      ...(customCampaign ? [
        { label: "Issue Scope", value: "The first message goes through normal Custom campaign issue admission. Scope changes still require the owner's approval." },
        { label: "Parent Control", value: "Human Approval" },
        { label: "Decision Owners", value: "Implementation Question: Orchestrator\nPR Merge: Human\nMerged Branch Deletion: Human\nFollow Up Issue Publication: Human\nUI Evidence Approval: Human\nReview Round Extension: Human\nCampaign Issue Scope: Human\nIssue Closure: Human\nCI Rerun: Human" },
      ] : [
        { label: "Repository Scope", value: "example/release-tools · Release Engineering" },
        { label: "Initial Issues", value: "#38, #41" },
        { label: "Issue Authority", value: "Up to 2 issues. Related follow-ups require owner admission. Closure reasons: Completed." },
        { label: "Delegated Operations", value: "Issue Closure, Campaign Issue Scope, PR Merge, Merged Branch Deletion, Implementation Question, UI Evidence Approval" },
        { label: "Review", value: "Regular cross-model review." },
        { label: "Evidence", value: "The Orchestrator reviews screenshots. For video and external evidence it asks for screenshots." },
        { label: "Human-Required Gates", value: "Authentication and Credentials\nGovernance and Standing Access\nBudget Increases" },
      ]),
    ],
    arguments: [{ label: "First Message", value: index === 0
      ? "Plan the release and check issues #38 and #41. Run the existing verification on the disposable Release Engineering project, then report the checks that passed and any fixes that need review. Match the results against ReleaseEngineeringCrossPlatformPackagingReadinessChecklistWithoutAdditionalSeparators."
      : customCampaign ? "Audit the release checklist and report the verification results."
        : `Audit the release checklist for issue #38. ${"LongUnbrokenReleaseChecklistIdentifier".repeat(20)}` }],
    campaign: { digest: index.toString(16).repeat(64), budget, mode: customCampaign ? "custom" : "full_control", blockingReason },
    status: "pending", createdAt: NOW - minute + index, expiresAt: NOW + 59 * minute, resolvedAt: null,
  };
  const stop = index % 3 !== 1;
  const [sessionId, label, worktree] = [["sess-flaky", "Fix the Flaky Upload Test", "flaky-upload"],
    ["sess-deps", "Bump the Vite Group", "bump-vite"], ["sess-release", "Ship the Release Notes", "release-notes"]][index % 3]!;
  return {
    id: `aoc_${index}_${sessionId}`, threadId: "thr_triage", operation: stop ? "session_stop" : "session_archive",
    title: params.has("long-confirmation-title")
      ? "Archive the Release Engineering Workspace After the Last Cross-Platform Verification"
      : stop ? "Stop Session" : "Archive Session",
    summary: stop ? "Stops the session and cancels its queued prompts and background jobs. Its transcript and worktree are kept, but it takes no further messages until it is restarted."
      : "Stops the session if it is running, then archives it and its side chat. Its transcript is kept, and it can be unarchived later.",
    target: { kind: "session", id: sessionId!, label: label! },
    impact: [{ label: "Status", value: "Running" }, { label: "Worktree Path", value: `/repos/wollipog/.worktrees/${worktree}` }],
    arguments: [{ label: "sessionId", value: sessionId! }],
    status: "pending", createdAt: NOW - minute + index, expiresAt: NOW + 59 * minute, resolvedAt: null,
  };
}
const confirmationCount = Math.min(8, Math.max(0, Number(params.get("confirm") ?? (attentionCount > 0 ? 1 : 0)) || 0));
function thread(id: string, sessionId: string, overrides: Partial<AssistantThread>): AssistantThread {
  const backing = sessions.get(sessionId)!;
  return {
    id, assistant: "wollipog", title: backing.title, harness: "claude-code", sessionId, status: "done", access,
    connectionId: `conn-${id}`, launchedSessionIds: [], lastActivityAt: backing.updatedAt, createdAt: backing.createdAt,
    ...(showDelegation || (limitsScenario && limitsScenario !== "old")
      ? { decisionDelegation: { revision: 0, grant: null } } : {}),
    ...(params.has("saved-narrow") && id === "thr_triage" ? { decisionDelegation: { revision: 1, grant: {
      categories: ["pr_merge"], selectionMode: "all", campaigns: "all", projects: "all", expiresAt: null,
    } } } : {}),
    ...(params.has("saved-release") && id === "thr_triage" ? { decisionDelegation: { revision: 1, grant: {
      categories: ["release_tag"], selectionMode: "choose", campaigns: "all", projects: "all", expiresAt: null,
    } } } : {}),
    ...(evidenceScenario === "refused-stress" && id === "thr_triage" ? { decisionDelegation: { revision: 1, grant: {
      categories: ["ui_evidence_review"], campaigns: "all", projects: "all", expiresAt: null, evidenceDisclosureDigest: "a".repeat(64),
    } } } : {}),
    ...(evidenceScenario === "available" ? { evidenceReview: { available: true, provider: "Claude Code",
      model: "claude-opus-5-5", disclosureDigest: "a".repeat(64) } } : {}),
    ...(evidenceScenario === "unavailable" ? { evidenceReview: { available: false,
      reason: "Update this Machine’s runner to enable Assistant UI evidence approval." } } : {}),
    ...(delegationScenario === "expires" ? { decisionDelegation: { revision: 1, grant: {
      categories: ["owner_question"], campaigns: "all", projects: "all", expiresAt: NOW + minute,
    } } } : {}),
    archivedAt: null, ...overrides,
  };
}

/** `?threads=long`: a dozen threads whose titles run to the control plane's 120-character limit, the
 * first being the triage thread with its launched work. */
const LONG_TITLES = [
  "Triage every open issue labelled flaky-test and fix what you can in the upload, terminal and session-list suites tonight",
  "Ship the release notes for 0.37 with a migration section for the new Assistant Thread API and every renamed setting",
  "WeeklyCleanupOfArchivedSessionsWorktreesAndOrphanedBranchesOnEveryRunnerIncludingTheOldBuildBoxThatNobodyUsesAnymore",
];
const longTitle = (index: number) => `${LONG_TITLES[(index - 1) % LONG_TITLES.length]!.slice(0, 116)} ${index}`;
const triage = (overrides: Partial<AssistantThread> = {}) =>
  thread("thr_triage", "sess-triage", { status: "needs_you", launchedSessionIds: ["sess-flaky", "sess-deps"], lastActivityAt: NOW - minute,
    ...(migrationScenario && migrationScenario !== "old" ? { status: "done", harnessChangeSupported: true, decisionDelegation: {
      revision: 1, grant: { categories: ["owner_question", "ui_evidence_review"], projects: "all", campaigns: "all",
        expiresAt: null, evidenceDisclosureDigest: "a".repeat(64) },
    } } : {}),
    ...(accountScenario ? { accountChangeSupported: true, providerAccountLabel: triageAccount.label } : {}),
    ...(confirmationCount > 0 ? { confirmations: Array.from({ length: confirmationCount }, (_unused, index) => confirmation(index)) } : {}),
    ...(receiptScenario ? { launchedSessionIds: receiptSessionIds } : {}),
    ...(receiptScenario === "request" || receiptScenario === "old"
      ? { confirmations: [{ ...confirmation(1), createdAt: NOW - 2 * minute }, confirmation(0)] } : {}),
    ...overrides });

let threads: AssistantThread[] = scenario === "long" ? [
  triage({ title: longTitle(1) }),
  ...Array.from({ length: 11 }, (_unused, index) => thread(`thr_long_${index + 2}`, index % 2 ? "sess-cleanup" : "sess-release", {
    title: longTitle(index + 2), status: index % 3 === 0 ? "working" : "done", lastActivityAt: NOW - (index + 2) * minute,
  })),
] : scenario === "some" || scenario === "inbox" ? [
  triage(streamingReply ? { status: "working", launchedSessionIds: [] } : {}),
  thread("thr_release", "sess-release", { status: attentionCount > 1 ? "needs_you" : "working", harness: "codex", lastActivityAt: NOW - 3 * minute }),
  thread("thr_cleanup", "sess-cleanup", { status: "done" }),
  // Archived: listed separately from active threads.
  thread("thr_retired", "sess-cleanup", { title: "Retire the Old Runner", status: "archived", archivedAt: NOW - 2 * 24 * 60 * minute,
    lastActivityAt: NOW - 3 * 24 * 60 * minute }),
] : [];
if (scenario === "inbox") {
  Object.assign(threads[0]!, { preview: "Waiting for you: stop Fix the Flaky Upload Test, and 2 more." });
  Object.assign(threads[1]!, {
    preview: "Spent $79.93 of its $25.00 budget.",
    usage: { costUsd: { used: 79.93, limit: 25 }, launchedSessions: { used: 3, limit: 10 } },
  });
  Object.assign(threads[2]!, { preview: "Removed three stale worktrees.", lastActivityAt: NOW - 4 * minute });
  Object.assign(threads[3]!, { preview: "The old runner is disconnected." });
  threads.push(
    thread("thr_inbox_long", "sess-release", {
      title: "Review the nightly upload tests and verify rollout notes before sharing a complete summary with the release team tonight",
      lastActivityAt: NOW - 6 * minute,
      preview: "The release checklist is ready for review.",
    }),
    thread("thr_inbox_unbroken", "sess-release", {
      title: "WOLLIPOGWORKERWORKFLOWMONITORINGWITHWEEKLYWORKSPACEWARNINGSANDWEBHOOKS",
      lastActivityAt: NOW - 7 * minute,
      preview: "The workspace checks are complete.",
    }),
    ...Array.from({ length: 12 }, (_, index) => thread(`thr_inbox_extra_${index}`, "sess-release", {
      title: `Release Checklist ${index + 1}`, lastActivityAt: NOW - (8 + index) * minute,
      preview: "Ready for the next release.",
    })),
  );
}
if (delegationScenario === "many" || delegationScenario === "active-expired") {
  const grant: Omit<NonNullable<AssistantDecisionDelegation["grant"]>, "expiresAt"> = {
    categories: ["owner_question", "pr_merge"], campaigns: "all", projects: "all",
  };
  const future = NOW + 11 * 24 * 60 * minute;
  threads[0]!.decisionDelegation = { revision: 1, grant: { ...grant, ...(delegationScenario === "active-expired" ? { selectionMode: "all" as const } : {}), expiresAt: future } };
  const count = delegationScenario === "many" ? 9 : 1;
  for (let index = 1; index <= count; index += 1) {
    threads.push(thread(`thr_grant_${index}`, "sess-release", {
      title: index === 1 ? count > 1 ? longTitle(index + 1) : "Release Follow-Up" : `Delegated Release Review ${index}`,
      decisionDelegation: { revision: 1, grant: { ...grant, expiresAt: index % 2 ? NOW - minute : null } },
    }));
  }
}
for (let index = 2; index < attentionCount; index += 1) {
  const threadId = `thr_attention_${index}`;
  const sessionId = `sess_attention_${index}`;
  sessions.set(sessionId, session(sessionId, longTitle(index + 1), { role: "assistant" }));
  threads.push(thread(threadId, sessionId, {
    status: "needs_you", lastActivityAt: NOW - (index + 3) * minute,
    confirmations: [{ ...confirmation(0), id: `aoc_attention_${index}`, threadId }],
  }));
}

if (limitsScenario === "stress") {
  const current = threads[0]!;
  current.title = longTitle(1);
  for (let index = 3; index <= 40; index += 1) {
    const id = `sess-limit-${index}`;
    sessions.set(id, session(id, longTitle(index)));
    current.launchedSessionIds.push(id);
  }
}
/** `?launched=many`: the triage thread launched 40 more sessions before its two, most of them
 * finished, every fifth still running and every seventh failed (#4776). */
if (params.get("launched") === "many") {
  const current = threads.find((candidate) => candidate.id === "thr_triage");
  const tasks = ["Fix the Lint Warnings in", "Update the Snapshot Tests for", "Rerun the Nightly Checks on", "Review the Dependency Bump in"];
  const earlier: string[] = [];
  for (let index = 1; index <= 40; index += 1) {
    const id = `sess-many-${index}`;
    const status = index % 5 === 0 ? "running" : index % 7 === 0 ? "failed" : "completed";
    const title = `${tasks[index % tasks.length]} Package ${index}`;
    sessions.set(id, session(id, panelScenario ? `${title} · ${longTitle(index)}` : title, {
      status, createdAt: NOW - (60 - index) * minute, updatedAt: NOW - (60 - index) * minute,
      costUsd: index / 5,
    }));
    earlier.push(id);
  }
  if (current) current.launchedSessionIds = [...earlier, ...current.launchedSessionIds];
}
if (limitsScenario) {
  for (const item of threads) {
    item.usage = {
      costUsd: { used: item.id === "thr_triage" ? (overBudgetBar ? 80 : 8.13) : 0, limit: 25 },
      launchedSessions: { used: item.launchedSessionIds.length, limit: limitsScenario === "stress" ? null : 10 },
    };
    if (item.status !== "archived" && limitsScenario !== "old") item.limitsEditable = true;
    if (limitsScenario !== "old" && limitsScenario !== "legacy-pause") item.launchPaused = false;
    if (item.id === "thr_triage" && limitsScenario === "budget") {
      item.launchLimitRefusal = "This Wollipog Assistant thread has spent or committed its whole $25 budget, so it cannot launch another session.";
      if (overBudgetBar) {
        item.status = "done";
        item.launchedSessionIds = ["sess-flaky"];
        item.usage.launchedSessions.used = item.launchedSessionIds.length;
      }
    }
    if (item.id === "thr_triage" && delegationScenario === "settings") {
      item.decisionDelegation = { revision: 1, grant: {
        categories: ["pr_merge"], selectionMode: "all", projects: "all", campaigns: "all",
        expiresAt: NOW + 6 * 24 * 60 * minute,
      } };
    }
    const backing = sessions.get(item.sessionId);
    if (backing && limitsScenario !== "old") {
      backing.assistantThreadBudget = { threadId: item.id, limitUsd: item.usage.costUsd.limit };
      backing.costBudgetUsd = 15;
    }
  }
}

if (spendingScenario) {
  const current = threads.find((candidate) => candidate.id === "thr_triage")!;
  delete current.launchLimitRefusal;
  const isLaunchLimit = spendingScenario === "launch-limit";
  if (isLaunchLimit) current.launchedSessionIds = current.launchedSessionIds.slice(-10);
  current.title = (longTitle(1) + " and report what remains").slice(0, 120);
  current.usage = {
    costUsd: { used: spendingScenario === "over" ? 79.93 : spendingScenario === "used-up" ? 25 : isLaunchLimit ? 8.13 : 21.40, limit: 25 },
    launchedSessions: { used: current.launchedSessionIds.length, limit: isLaunchLimit ? 10 : 60 },
  };
  for (const [index, id] of current.launchedSessionIds.entries()) {
    const launched = sessions.get(id)!;
    launched.title = "Session " + (index + 1) + " · " + longTitle(index + 1);
    if (params.has("no-running-launches") && launched.status === "running") launched.status = "completed";
  }
  const second = threads.find((candidate) => candidate.id === "thr_release");
  if (second) {
    second.usage = { costUsd: { used: 21.40, limit: 25 }, launchedSessions: { used: 1, limit: 10 } };
    second.launchedSessionIds = ["sess-unrelated-active"];
    sessions.set("sess-unrelated-active", session("sess-unrelated-active", "Unrelated Running Session", { status: "running" }));
  }
}

if (params.has("recorded-thread-model")) {
  for (const item of threads) {
    const backing = sessions.get(item.sessionId);
    if (backing) {
      backing.model = "claude-opus-4-6";
      backing.effort = "high";
    }
  }
}

if (panelScenario) {
  const current = threads[0]!;
  current.title = (current.title + " now and report what remains").slice(0, 120);
  current.usage ??= { costUsd: { used: 8.13, limit: 25 }, launchedSessions: { used: 42, limit: 60 } };
  current.earlierConversations = [{ sessionId: "sess-cleanup", harness: "codex", nextHarness: "claude-code", switchedAt: NOW - minute }];
  current.decisionDelegation = { revision: 1, grant: panelScenario === "delegated" ? {
    categories: (Object.keys(ASSISTANT_DECISION_CATEGORIES) as AssistantDecisionCategory[])
      .filter((category) => category !== "campaign_recovery"),
    selectionMode: "all",
    campaigns: "all", projects: "all", expiresAt: NOW + 8 * 24 * 60 * minute,
  } : null };
  const backing = sessions.get(current.sessionId)!;
  backing.model = "claude-opus-4-6";
  backing.effort = "high";
}

let limitDefaults: AssistantThreadLimits = { costUsd: 25, launchedSessions: 10 };
const defaults: AssistantThreadDefaults = {
  harness: "claude-code",
  harnesses: [
    { id: "claude-code", label: "Claude Code", available: true },
    { id: "codex", label: "Codex", available: true },
  ],
};
if (limitsScenario && limitsScenario !== "old") {
  defaults.launchDefaults = { harness: "claude-code", providerAccount: null };
  if (limitsScenario !== "older-defaults") {
    const savedGrant = params.get("default-grant");
    defaults.decisionDefault = savedGrant === "all-before-releases" || savedGrant === "all-scoped" ? {
      categories: (Object.keys(ASSISTANT_DECISION_CATEGORIES) as AssistantDecisionCategory[]).filter((category) =>
        !["ci_rerun", "release_tag", "release_publish", "ui_evidence_review", "campaign_recovery"].includes(category)),
      selectionMode: "all", expiresAfterMs: 7 * 24 * 60 * 60_000,
      ...(savedGrant === "all-scoped" ? { projects: ["project_0"], campaigns: ["campaign_0"] } : { projects: "all", campaigns: "all" }),
    } : null;
    // A control plane that saves a model and effort for new threads, and lists each harness's.
    defaults.launchDefaults = { ...defaults.launchDefaults, model: null, effort: null };
    defaults.harnesses[0] = { ...defaults.harnesses[0]!, driver: "claude-code", effortLevels: ["low", "medium", "high", "max"], models: [
      { id: "claude-opus-4-7", displayName: "Opus 4.7", efforts: ["low", "medium", "high", "max"] },
      { id: "claude-sonnet-4-6", displayName: "Sonnet 4.6", efforts: ["low", "medium", "high"] },
      { id: "claude-haiku-4-5", displayName: "Haiku 4.5", efforts: [] },
    ] };
    defaults.harnesses[1] = { ...defaults.harnesses[1]!, driver: "codex-app-server", effortLevels: ["low", "medium", "high", "xhigh"], models: [
      { id: "gpt-5.5", displayName: "GPT-5.5" },
    ] };
  }
}
if (accountScenario || defaults.launchDefaults) {
  for (const harness of defaults.harnesses) {
    harness.accountSelection = { ...fixtureAccountChoices(harness.id), runnerId: "runner-1", workspaceId: "workspace-1" };
  }
}
if (params.get("saved-account") === "unavailable" && defaults.launchDefaults) {
  // The saved account's Machine is offline; the one available predates account choices.
  defaults.launchDefaults = { ...defaults.launchDefaults, providerAccount: { runnerId: "runner-old", accountRef: fixtureAccountRef(1) } };
  defaults.harnesses[0]!.accountSelection = { accounts: [], unavailable: "Update this Machine's runner to choose an account.",
    runnerId: "runner-1", workspaceId: "workspace-1" };
}

/** `new-thread=hold-create`: a thread creation waits for `assistantsReleaseCreate()`. */
let releaseCreate: (() => void) | undefined;
let seq = 0;
const event = (sessionId: string, ts: number, payload: SessionEvent["payload"]): SessionEvent =>
  ({ id: ++seq, sessionId, seq, ts, payload }) as SessionEvent;
const events: Record<string, SessionEvent[]> = {
  "sess-triage": [
    // One whole turn, as a runner records it: the prompt, its checkpoint, the reply, and the turn's
    // usage and conversation checkpoint, which give the transcript's turn footer its finish time.
    event("sess-triage", NOW - 30 * minute, { kind: "user_message", text: "Last night's CI had two failures. Find out why and fix what you can.", images: [] }),
    event("sess-triage", NOW - 30 * minute + 1_000, { kind: "checkpoint", turn: 1 } as SessionEvent["payload"]),
    event("sess-triage", NOW - 29 * minute, {
      kind: "agent_message",
      text: "The upload test times out on slow runners, and the Vite group bump needs a fresh install. I started a session for each; the install is waiting for your approval.",
      final: true,
    }),
    event("sess-triage", NOW - 28 * minute, {
      kind: "token_usage", inputTokens: 3_200, cachedInputTokens: 41_000, cacheCreationInputTokens: 1_100, outputTokens: 820,
      costUsd: 0.21, durationMs: 118_000, model: "claude-opus-5-5",
    } as SessionEvent["payload"]),
    event("sess-triage", NOW - 28 * minute, { kind: "conversation_checkpoint", turn: 1 } as SessionEvent["payload"]),
    ...(resultScenario ? confirmationResultFixture(resultScenario).map((payload, index) =>
      event("sess-triage", NOW - 15 * minute + index * minute, payload)) : []),
    ...(evidenceScenario === "refused" || evidenceScenario === "refused-stress" ? [
      event("sess-triage", NOW - 2 * minute, { kind: "user_message", text: "Approve the UI evidence for the release settings.", images: [] }),
      event("sess-triage", NOW - minute, { kind: "tool_call", toolCallId: "evidence-approval", title: "Resolve UI Evidence",
        status: "failed", text: `UI evidence approval requires current review receipts for ${missingEvidenceIds.map((id) => JSON.stringify(id)).join(", ")}. Inspect those items with assistant_evidence_inspect, ask for Session screenshots, or deny the claim if your grant permits it.` }),
      event("sess-triage", NOW - 30_000, { kind: "agent_message",
        text: `The evidence decision is still pending. I need to inspect ${missingEvidenceIds.length} screenshots before I can approve it.`, final: true }),
    ] : []),
  ],
  ...(scenario === "inbox" ? { "sess-cleanup": [
    event("sess-cleanup", NOW - 3 * 24 * 60 * minute, {
      kind: "user_message", text: "Confirm that we can retire the old runner.",
    }),
    event("sess-cleanup", NOW - 3 * 24 * 60 * minute + 1_000, {
      kind: "agent_message", final: true, text: "No sessions are using it. The old runner is disconnected.",
    }),
  ] } : {}),
  ...(resultScenario === "background" ? {
    "sess-flaky": confirmationResultFixture("background").map((payload, index) =>
      event("sess-flaky", NOW - 15 * minute + index * minute, payload)),
  } : {}),
};
if (receiptScenario) {
  const startsAt = NOW - 2 * minute;
  events["sess-triage"] = assistantReceiptFixture(receiptScenario, receiptSessionIds, confirmation(0).id, startsAt + 3_000)
    .map((payload, index) => event("sess-triage", startsAt + index * 1_000, payload));
}
if (streamingReply) {
  seq = 0;
  events["sess-triage"] = [
    event("sess-triage", NOW - minute, { kind: "user_message", text: "What did you find in the tracker review?", images: [] }),
    event("sess-triage", NOW - minute + 1_000, { kind: "checkpoint", turn: 1, tree: "" }),
  ];
}

if (healthScenario && healthScenario !== "legacy") {
  const thread = threads[0]!;
  const sessionId = thread.sessionId;
  const stress = healthScenario === "stress";
  thread.runnerId = runner.runnerId;
  thread.providerAccountLabel = stress ? stressAccountLabel : "Studio Subscription";
  thread.accountChangeSupported = true;
  thread.health = {
    ...(healthScenario === "usage_limit" || stress ? { usageLimit: { resetsAt: NOW + 72 * minute } } : {}),
    ...(healthScenario === "automatic_turns_held" || stress ? { automaticTurnsHeld: "fixture-hold" } : {}),
    ...(healthScenario === "tools_unavailable" || stress ? { toolsUnavailable: true } : {}),
    ...(healthScenario === "sign_in_needed" ? { signInNeeded: true } : {}),
    ...(healthScenario === "turn_failed" || healthScenario === "turn_rejected" || stress
      ? { turn: { kind: healthScenario === "turn_failed" ? "failed" : "rejected", errorId: "fixture-turn", promptTurnId: "fixture-prompt" } } : {}),
  };
  thread.status = "done";
  if (!stress) thread.launchedSessionIds = [];
  const transcript = events[sessionId]!;
  if (stress) for (let index = 0; index < 10; index++) {
    transcript.push(event(sessionId, NOW - minute + index, { kind: "user_message",
      text: "Check release candidate " + (index + 1) + ": " + "NorthAmericanEngineeringWorkspace".repeat(8) }));
    transcript.push(event(sessionId, NOW - minute + index, { kind: "agent_message", final: true,
      text: "The candidate is still awaiting packages from the downstream validation jobs." }));
  }
  if (thread.health.turn) {
    transcript.push(event(sessionId, NOW - 3_000, { kind: "user_message", text: "Check the failed build again.", turnId: "fixture-prompt" }));
    transcript.push(event(sessionId, NOW - 2_000, { kind: "error", assistantThreadErrorId: "fixture-turn",
      message: healthScenario === "turn_failed" ? "prompt failed: network error" : "The provider refused this model selection." }));
  }
  if (thread.health.automaticTurnsHeld) {
    transcript.push(event(sessionId, NOW - 1_000, { kind: "error", assistantThreadErrorId: "fixture-hold",
      message: "Claude Code rejected two turns in a row with the same error: invalid option. Automatic turns are held until you send a message or restart the session." }));
  }
  sessions.set(sessionId, {
    ...sessions.get(sessionId)!, role: "assistant", status: thread.health.signInNeeded ? "input_required" : "idle",
    messageCount: transcript.length, providerAccountId: "studio", providerAccountLabel: thread.providerAccountLabel,
    assistantThreadHealth: thread.health,
    pendingApproval: thread.health.signInNeeded ? {
      kind: "authentication", requestId: "fixture-auth", title: "Authentication Required",
      options: [
        { optionId: "auth:login", name: "Start Sign-In", kind: "allow_once" },
        { optionId: "auth:revalidate", name: "Retry", kind: "allow_once" },
      ],
    } : null,
  });
}

class FixtureSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {}
  push(message: ControlPlaneToUi) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

/** A session as the live list carries it: a summary, whose waiting requests have no options. Only
 * `api.session` returns the detail, as the control plane's summary projection does. */
function summary(full: SessionView): SessionView {
  const pending = full.pendingApproval;
  return { ...structuredClone(full), projection: "summary",
    pendingApproval: pending ? { ...structuredClone(pending), options: [] } : null } as SessionView;
}

function snapshot(): UiSnapshotMessage {
  return {
    type: "snapshot",
    capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false,
      projects: delegationScenario === "stress", ...(showDelegation || panelScenario ? { assistantDecisionHistory: true as const } : {}),
      ...(delegationScenario === "stress" || delegationScenario === "release-old" || migrationScenario && migrationScenario !== "old"
        ? { assistantCiRerunDecisions: true as const } : {}),
      ...(delegationScenario === "stress" || migrationScenario && migrationScenario !== "old"
        ? { assistantReleaseDecisions: true as const } : {}) },
    projects: delegationProjects,
    runners: [structuredClone(runner)],
    boxes: [],
    // The launched sessions arrive as summaries; the backing sessions in full.
    sessions: [...sessions.values()].filter((entry) => !entry.archived).map((entry) => launched(entry.id) ? summary(entry) : structuredClone(entry)),
  } as UiSnapshotMessage;
}

let socket: FixtureSocket | null = null;
const connection: UiConnectionRuntime = {
  instanceId: SCOPE,
  runtimeKey: `${SCOPE}:1`,
  createSocket: () => {
    socket = new FixtureSocket();
    window.setTimeout(() => {
      socket?.onopen?.();
      socket?.push(snapshot());
    }, 0);
    return socket;
  },
  close() {},
};

function launched(id: string): boolean {
  return threads.some((candidate) => candidate.launchedSessionIds.includes(id));
}

function upsert(next: SessionView) {
  sessions.set(next.id, next);
  socket?.push({ type: "session_upsert", session: launched(next.id) ? summary(next) : structuredClone(next) } as ControlPlaneToUi);
}

/** `assistantsHoldNextList()`: the next list read answers with the threads as they were when it
 * began, but only once `assistantsReleaseList()` lets it, as a slow read would. */
let holdNextList = false;
let releaseHeldList: (() => void) | null = null;
let initialListGate = params.has("hold-initial-list") ? new Promise<void>((resolve) => {
  releaseHeldList = resolve;
}) : undefined;
let slowListMs = 0;

/** `?threads=unavailable`: the control plane's answer for routes it lacks. */
const unavailable = () => Promise.reject(new ApiError("not found", 404, undefined, { error: "not found" }));
/** `?threads=owner-only`: the person is not an organization owner. */
const OWNER_ONLY = "Only an organization owner can use Wollipog Assistant threads.";
const ownerOnly = () => Promise.reject(new ApiError(OWNER_ONLY, 403, undefined, { error: OWNER_ONLY }));
const refused = () => scenario === "unavailable" ? unavailable() : scenario === "owner-only" ? ownerOnly() : null;
const found = (threadId: string) => {
  const match = threads.find((candidate) => candidate.id === threadId);
  const message = "Assistant thread not found for this owner.";
  if (!match) throw new ApiError(message, 404, undefined, { error: message });
  return match;
};

function settleConfirmation(threadId: string, confirmationId: string, intent: "approve" | "deny") {
  const current = found(threadId);
  const asked = (current.confirmations ?? []).find((candidate) => candidate.id === confirmationId)!;
  const campaignId = asked.campaign && intent === "approve" ? `session_${asked.id}` : undefined;
  const confirmation: AssistantOwnerConfirmation = intent === "approve"
    ? { ...asked, status: "executed", resolvedAt: Date.now(), outcome: { receiptStatus: "succeeded", sessionId: campaignId } }
    : { ...asked, status: "denied", resolvedAt: Date.now(), outcome: { reason: "The owner denied it." } };
  document.body.dataset.confirmationAnswer = `${confirmationId}:${intent}`;
  const confirmations = (current.confirmations ?? []).filter((candidate) => candidate.id !== confirmationId);
  if (campaignId) upsert(session(campaignId, "Plan the Release", {
    role: "orchestrator", status: "running", orchestratorCampaign: campaignProjection(workSummary(NOW)),
  }));
  const settled = { ...current, status: confirmations.length ? "needs_you" as const : "working" as const, confirmations,
    ...(campaignId ? { launchedCampaignIds: [...(current.launchedCampaignIds ?? []), campaignId],
      campaignReceiptLinks: [...(current.campaignReceiptLinks ?? []), { confirmationId, sessionId: campaignId }] } : {}) };
  threads = threads.map((candidate) => candidate.id === threadId ? settled : candidate);
  publish(settled);
  return { confirmation: structuredClone(confirmation), thread: structuredClone(settled) };
}

/** The control plane publishes every thread change to its owner, as `assistant_thread_upsert`. */
function publish(changed: AssistantThread) {
  socket?.push({ type: "assistant_thread_upsert", userId: "usr_owner", thread: structuredClone(changed) } as ControlPlaneToUi);
}

const client = {
  ...api,
  assistantConfirmationThreads: () => refused() ?? Promise.resolve({
    threads: structuredClone(threads.filter((candidate) => candidate.status !== "archived")),
  }),
  agentHarnessDefaults: async (): Promise<AgentHarnessDefaultsView> => ({
    defaults: runner.agents.map((agent) => ({
      agentId: agent.id, driver: agent.driver ?? "claude-code", context: { kind: "native" }, name: agent.name,
      compatibleInstallations: 0,
      installations: [{ runnerId: runner.runnerId, machineName: runner.displayName ?? runner.hostname, online: true,
        models: [], effortLevels: [], permissionModes: ["default"] }],
    })),
  }),
  sessionNamingSettings: async (): Promise<SessionNamingSettingsView> => ({
    mode: "prompt_text_only", effectiveMode: "prompt_text_only", source: "default", canManage: true,
    modes: {
      prompt_text_only: { available: true },
      session_agent_account: { available: false },
      custom_model_endpoint: { available: false },
    },
  }),
  artifactUploadSettings: async () => ({ preference: "manual" }),
  assistantThreads: (options: { includeArchived?: boolean } = {}) => {
    if (params.has("track-list-reads")) {
      const key = options.includeArchived ? "fullThreadReads" : "activeThreadReads";
      document.body.dataset[key] = String(Number(document.body.dataset[key] ?? 0) + 1);
    }
    if (scenario === "failed") return Promise.reject(new ApiError("Service unavailable", 503));
    const refusal = refused();
    if (refusal) return refusal;
    const read = { threads: structuredClone(threads.filter((candidate) => options.includeArchived || candidate.status !== "archived")) };
    if (initialListGate) {
      document.body.dataset.listHeld = "true";
      return initialListGate.then(() => read);
    }
    // `assistantsSlowLists(ms)`: every later read answers after `ms`, with the threads as they were
    // when it began, as a slow control plane would.
    if (slowListMs > 0 && !holdNextList) return new Promise((resolve) => window.setTimeout(() => resolve(read), slowListMs));
    if (!holdNextList) return Promise.resolve(read);
    holdNextList = false;
    document.body.dataset.listHeld = "true";
    return new Promise((resolve) => { releaseHeldList = () => resolve(read); });
  },
  assistantThread: async (threadId: string) => {
    const refusal = refused();
    if (refusal) return refusal;
    return { thread: structuredClone(found(threadId)) };
  },
  assistantThreadDefaults: () => refused() ?? Promise.resolve(structuredClone(defaults)),
  setAssistantThreadLaunchDefaults: async (next: AssistantThreadLaunchDefaults) => {
    document.body.dataset.savedLaunchDefaults = JSON.stringify(next);
    defaults.harness = next.harness;
    defaults.launchDefaults = next;
    return structuredClone(defaults);
  },
  patchAssistantThreadLaunchDefaults: async (update: AssistantThreadLaunchDefaultsPatch) => {
    const current = defaults.launchDefaults!;
    if ("expectedHarness" in update && update.expectedHarness !== current.harness) {
      throw new ApiError("The default harness changed. Reopen Assistant Settings to choose its account.", 409);
    }
    if ("providerAccount" in update && params.get("account-patch") === "fail") {
      throw new ApiError("The chosen account is no longer available for this harness.", 409);
    }
    if ("model" in update && params.get("model-patch") === "fail-once" && !document.body.dataset.modelPatchFailed) {
      document.body.dataset.modelPatchFailed = "true";
      throw new ApiError("The saved account's Machine is offline.", 409);
    }
    defaults.launchDefaults = "harness" in update
      ? current.harness === update.harness ? current : { ...current, harness: update.harness, providerAccount: null,
        ...("model" in current ? { model: null, effort: null } : {}) }
      : "model" in update ? { ...current, model: update.model, effort: update.effort }
        : { ...current, providerAccount: update.providerAccount };
    document.body.dataset.savedLaunchDefaults = JSON.stringify(defaults.launchDefaults);
    defaults.harness = defaults.launchDefaults.harness;
    return structuredClone(defaults);
  },
  setAssistantThreadDecisionDefault: async (grant: AssistantDecisionDefault | null) => {
    document.body.dataset.savedDecisionDefault = JSON.stringify(grant);
    defaults.decisionDefault = grant;
    return { grant: structuredClone(grant) };
  },
  assistantConnections: async () => ({
    installation: { id: "fixture-installation", name: "Home Studio", canRename: true },
    connections: Array.from({ length: limitsScenario === "stress" ? 9 : 3 }, (_, index) => ({
      id: `asst_${index}`,
      name: limitsScenario === "stress" ? longTitle(index + 1) : ["Release Assistant", "Issue Triage", "Documentation"][index]!,
      ownerUserId: "usr_owner", organizationId: "org_fixture",
      grant: { operations: index === 1 ? ["projects_list"] : "all", projects: "all", destructiveConfirmation: "confirm" },
      revision: 1, revoked: index === 2, lastUsedAt: index === 0 ? NOW : null,
    })),
    operations: [], projects: [],
  }),
  assistantThreadLimitDefaults: () => refused() ?? (limitsScenario && limitsScenario !== "old"
    ? Promise.resolve(structuredClone(limitDefaults)) : unavailable()),
  setAssistantThreadLimitDefaults: async (limits: AssistantThreadLimits) => {
    document.body.dataset.savedLimitDefaults = JSON.stringify(limits);
    limitDefaults = limits;
    return structuredClone(limitDefaults);
  },
  patchAssistantThreadLimitDefaults: async (update: Partial<AssistantThreadLimits>) => {
    if (Object.keys(update).length !== 1) throw new ApiError("Specify either costUsd or launchedSessions to update.", 400);
    document.body.dataset.patchedLimitDefaults = [document.body.dataset.patchedLimitDefaults, JSON.stringify(update)]
      .filter(Boolean).join(" ");
    limitDefaults = { ...limitDefaults, ...update };
    document.body.dataset.savedLimitDefaults = JSON.stringify(limitDefaults);
    return structuredClone(limitDefaults);
  },
  setAssistantThreadLimits: async (threadId: string, limits: AssistantThreadLimits) => {
    const current = found(threadId);
    const committed = limitsScenario === "budget" ? 25 : 15;
    if (limits.costUsd !== null && limits.costUsd < committed) {
      throw new ApiError(`The thread has already spent or committed $${committed.toFixed(2)}. Choose a budget at least that high.`, 409);
    }
    current.usage = {
      costUsd: { used: current.usage!.costUsd.used, limit: limits.costUsd },
      launchedSessions: { used: current.usage!.launchedSessions.used, limit: limits.launchedSessions },
    };
    if (current.launchPaused !== undefined && limits.launchPaused !== undefined) current.launchPaused = limits.launchPaused;
    if (current.launchPaused) current.launchLimitRefusal = "This Wollipog Assistant thread has paused new launches.";
    else if (limits.costUsd !== 25 || limitsScenario !== "budget") delete current.launchLimitRefusal;
    document.body.dataset.threadLimits = JSON.stringify(limits);
    const backing = sessions.get(current.sessionId)!;
    upsert({ ...backing, assistantThreadBudget: { threadId, limitUsd: limits.costUsd }, costBudgetUsd: limits.costUsd });
    publish(current);
    return { thread: structuredClone(current) };
  },
  setAssistantThreadDelegation: async (threadId: string, delegation: AssistantDecisionDelegation) => {
    const current = found(threadId);
    if (current.decisionDelegation?.revision !== delegation.revision) throw new ApiError("Delegation changed in another window.", 409);
    current.decisionDelegation = { revision: delegation.revision + 1, grant: delegation.grant };
    document.body.dataset.delegationGrant = JSON.stringify(delegation.grant);
    publish(current);
    return { thread: structuredClone(current) };
  },
  assistantDecisionHistory: async (filter: { threadId?: string; before?: string; outcome?: AssistantDecisionOutcome }) => {
    document.body.dataset.assistantDecisionHistoryRequested = "true";
    const scenario = params.get("decision-history");
    if (scenario === "loading") await new Promise<void>((resolve) => Reflect.set(window, "releaseDecisionHistory", resolve));
    if (scenario === "error" && !decisionHistoryCanRetry) throw new ApiError("Fixture failed to load decision history.", 503);
    if (scenario === "empty" || panelScenario === "not-delegated") return { entries: [], total: 0 };
    const history = assistantDecisionHistoryFixture("campaign_0", {
      ...filter, release: params.has("release-history"), stress: scenario === "stress", legacy: scenario === "legacy",
      evidence: scenario === "evidence",
    });
    return filter.threadId && !filter.before ? { ...history, total: 24 } : history;
  },
  setConfig: async (sessionId: string, patch: SessionConfig) => {
    const current = threads.find((thread) => thread.sessionId === sessionId);
    if (current?.usage && patch.costBudgetUsd !== undefined) {
      await client.setAssistantThreadLimits(current.id, {
        costUsd: patch.costBudgetUsd > 0 ? patch.costBudgetUsd : null,
        launchedSessions: current.usage.launchedSessions.limit,
      });
    }
    return structuredClone(sessions.get(sessionId)!);
  },
  createAssistantThread: async (body: CreateAssistantThreadRequest) => {
    const refusal = refused();
    if (refusal) return refusal;
    if (newThreadScenario === "create-failure") {
      throw new ApiError("The selected Machine went offline.", 409);
    }
    if (newThreadScenario === "hold-create") {
      document.body.dataset.threadCreateHeld = "true";
      await new Promise<void>((resolve) => { releaseCreate = resolve; });
    }
    document.body.dataset.threadCreateCount = String(Number(document.body.dataset.threadCreateCount ?? 0) + 1);
    const id = `thr_new_${threads.length + 1}`;
    const sessionId = `sess-new-${threads.length + 1}`;
    const harness = body.harness ?? defaults.harness;
    const choices = fixtureAccountChoices(harness);
    const saved = defaults.launchDefaults?.harness === harness ? defaults.launchDefaults?.providerAccount : null;
    const accountRef = body.providerAccountRef === undefined ? saved?.accountRef ?? choices.policyAccountRef
      : body.providerAccountRef ?? choices.policyAccountRef;
    const account = choices.accounts.find((candidate) => candidate.accountRef === accountRef);
    if (accountScenario && account) {
      accountSelections.set(id, account.accountRef);
      document.body.dataset.createdAccount = body.providerAccountRef ?? "policy";
    }
    if ("model" in body) document.body.dataset.createdModel = body.model ?? "automatic";
    if ("effort" in body) document.body.dataset.createdEffort = body.effort ?? "automatic";
    upsert(session(sessionId, body.title ?? "New Thread", { createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0,
      ...(body.harness === "codex" ? { agentId: "codex", agentName: "Codex", driver: "codex-app-server" } : {}),
      ...(body.model ? { model: body.model } : {}), ...(body.effort ? { effort: body.effort } : {}) }));
    const created: AssistantThread = {
      id, assistant: "wollipog", title: body.title ?? "", harness: body.harness ?? defaults.harness, sessionId, status: "done",
      access, connectionId: null, launchedSessionIds: [], lastActivityAt: Date.now(), createdAt: Date.now(), archivedAt: null,
      ...(accountScenario ? { accountChangeSupported: true, providerAccountLabel: account?.label } : {}),
    };
    if (limitsScenario && limitsScenario !== "old") {
      created.limitsEditable = true;
      if (defaults.decisionDefault) {
        const { expiresAfterMs, ...scope } = defaults.decisionDefault;
        created.decisionDelegation = { revision: 1, grant: {
          ...scope, expiresAt: expiresAfterMs === null ? null : created.createdAt + expiresAfterMs,
        } };
      } else if (defaults.decisionDefault === null) {
        // A control plane with delegation reports a thread without a grant as a null one.
        created.decisionDelegation = { revision: 1, grant: null };
      }
      if (limitsScenario !== "legacy-pause") created.launchPaused = false;
      created.usage = {
        costUsd: { used: 0, limit: limitDefaults.costUsd },
        launchedSessions: { used: 0, limit: limitDefaults.launchedSessions },
      };
    }
    threads = [created, ...threads];
    publish(created);
    return { thread: structuredClone(created) };
  },
  assistantThreadHarnessChoices: async () => ({ harnesses: [{
    id: "codex", label: stressHarnessLabel, available: true,
    accountSelection: { runnerId: "runner-1", workspaceId: "workspace-1", accounts: Array.from({ length: 9 }, (_, i) => ({
      accountRef: fixtureAccountRef(20 + i), label: `${stressAccountLabel} ${i + 1}`,
    })) },
  }] }),
  changeAssistantThreadHarness: async (id: string, input: ChangeAssistantThreadHarnessRequest) => {
    const current = found(id);
    if (input.expectedSessionId !== current.sessionId) throw new ApiError("The original conversation changed.", 409);
    await new Promise<void>((resolve) => { settleHarnessLaunch = resolve; });
    settleHarnessLaunch = undefined;
    if (migrationScenario === "fail") {
      throw new ApiError("The selected harness could not start. The original conversation is ready to use.", 409);
    }
    const sessionId = "sess-triage-codex";
    upsert(session(sessionId, current.title, { status: "idle", role: "assistant", messageCount: 0,
      agentId: "codex", driver: "codex-app-server", agentName: "Codex" }));
    const changed: AssistantThread = {
      ...current, sessionId, harness: "codex", providerAccountLabel: `${stressAccountLabel} 1`,
      earlierConversations: Array.from({ length: migrationScenario === "history-stress" ? 20 : 1 }, (_, index) => ({
        sessionId: index === 0 ? current.sessionId : `earlier-session-${index}`,
        harness: current.harness, nextHarness: "codex", switchedAt: NOW - index * minute,
      })),
      decisionDelegation: { revision: 2, grant: { categories: ["owner_question", "ui_evidence_review"], projects: "all",
        campaigns: "all", expiresAt: null } },
      evidenceReview: { available: true, provider: "Codex App Server", model: "gpt-6.2-sol", disclosureDigest: "b".repeat(64) },
    };
    threads = threads.map((candidate) => candidate.id === id ? changed : candidate);
    publish(changed);
    return { thread: structuredClone(changed) };
  },
  assistantThreadAccountChoices: async (threadId: string) => fixtureAccountChoices(found(threadId).harness, accountSelections.get(threadId)),
  changeAssistantThreadAccount: async (threadId: string, input: ChangeAssistantThreadAccountRequest) => {
    const current = found(threadId);
    const choices = fixtureAccountChoices(current.harness, accountSelections.get(threadId));
    const account = choices.accounts.find((option) => option.accountRef === input.providerAccountRef && !option.reason);
    if (!account || input.expectedProviderAccountRef !== (choices.currentAccountRef ?? null)) {
      throw new ApiError("The account choice changed. Open the picker again.", 409);
    }
    const changed = { ...current, providerAccountLabel: account.label };
    accountSelections.set(threadId, account.accountRef);
    document.body.dataset.changedAccount = account.accountRef;
    threads = threads.map((candidate) => candidate.id === threadId ? changed : candidate);
    publish(changed);
    return { thread: structuredClone(changed) };
  },
  renameAssistantThread: async (threadId: string, title: string) => {
    const renamed = { ...found(threadId), title };
    threads = threads.map((candidate) => candidate.id === threadId ? renamed : candidate);
    publish(renamed);
    return { thread: structuredClone(renamed) };
  },
  // `?confirm=1`: Approve Once runs the bound command once and Deny refuses it; either way the
  // thread stops listing the request and is republished.
  approveAssistantConfirmation: async (threadId: string, confirmationId: string) => settleConfirmation(threadId, confirmationId, "approve"),
  approveAssistantCampaign: async (threadId: string, confirmationId: string, digest: string) => {
    if (found(threadId).confirmations?.find(candidate => candidate.id === confirmationId)?.campaign?.digest !== digest) {
      throw new Error("Review the campaign again.");
    }
    return settleConfirmation(threadId, confirmationId, "approve");
  },
  approveAssistantAutomation: async (threadId: string, confirmationId: string, digest: string) => {
    const request = found(threadId).confirmations?.find(candidate => candidate.id === confirmationId);
    if (params.has("editError")) {
      params.delete("editError");
      throw new Error("Connection interrupted. Try again.");
    }
    if ((request?.automation ?? request?.automationEdit)?.digest !== digest) {
      throw new Error("Review the automation again.");
    }
    return settleConfirmation(threadId, confirmationId, "approve");
  },
  reviseAssistantCampaignBudget: async (threadId: string, confirmationId: string, digest: string, budget: OrchestratorCampaignBudgetDefault) => {
    const current = found(threadId);
    const previous = current.confirmations?.find(candidate => candidate.id === confirmationId);
    if (!previous?.campaign || previous.campaign.digest !== digest) throw new Error("Review the campaign again.");
    if (campaignScenario === "antigravity" || campaignScenario === "antigravity-saved") throw new Error(antigravityCostRefusal);
    const confirmation = { ...previous, campaign: { ...previous.campaign, digest: "e".repeat(64), budget },
      summary: "Starts an independent Orchestrator campaign with the settings and authority shown here. Its usage is charged to its own campaign allowance.",
      impact: previous.impact.map(line => line.label === "Campaign Budget"
        ? { ...line, value: `$${budget.costUsd} USD · ${budget.toolCalls} tool calls` } : line) };
    const thread = { ...current, confirmations: current.confirmations!.map(candidate => candidate.id === confirmationId ? confirmation : candidate) };
    threads = threads.map(candidate => candidate.id === threadId ? thread : candidate);
    publish(thread);
    return { confirmation, thread };
  },
  denyAssistantConfirmation: async (threadId: string, confirmationId: string) => settleConfirmation(threadId, confirmationId, "deny"),
  answerQuestion: async (sessionId: string, body: { requestId: string; occurrenceId?: string; answers: Record<string, string> }) => {
    document.body.dataset.questionAnswer = JSON.stringify([sessionId, body]);
    const current = sessions.get(sessionId)!;
    const remaining = removePendingRequest(current.pendingApproval, body.requestId);
    const next = { ...current, status: remaining ? current.status : "running" as const, pendingApproval: remaining, updatedAt: Date.now() };
    upsert(next);
    const changed = threads.find((candidate) => candidate.sessionId === sessionId);
    if (changed) {
      const answered = { ...changed, status: "working" as const };
      threads = threads.map((candidate) => candidate === changed ? answered : candidate);
      publish(answered);
    }
    return structuredClone(next);
  },
  archiveAssistantThread: async (threadId: string) => {
    const archived = { ...found(threadId), status: "archived" as const, archivedAt: Date.now() };
    threads = threads.map((candidate) => candidate.id === threadId ? archived : candidate);
    publish(archived);
    return { thread: structuredClone(archived) };
  },
  session: async (id: string) => {
    const detail = structuredClone(sessions.get(id)!);
    if (id === "sess-deps" && params.has("dockHydrationRace") && !document.body.dataset.dockHydrationRace) {
      document.body.dataset.dockHydrationRace = "published";
      upsert({ ...detail, updatedAt: detail.updatedAt + 1 });
    }
    return { session: detail };
  },
  prompt: async (id: string, message: string) => {
    if (id.startsWith("sess-new-")) {
      const thread = threads.find((candidate) => candidate.sessionId === id)!;
      const now = Date.now();
      const next = { ...sessions.get(id)!, title: thread.title || titleFromPrompt(message), messageCount: 1,
        updatedAt: now, status: "running" as const };
      thread.title = next.title;
      thread.status = "working";
      thread.lastActivityAt = now;
      const delivered = event(id, now, { kind: "user_message", text: message, images: [] });
      (events[id] ??= []).push(delivered);
      upsert(next);
      publish(thread);
      socket?.push({ type: "session_event", event: delivered });
    }
    document.body.dataset.assistantPrompt = id + ":" + message;
    return structuredClone(sessions.get(id)!);
  },
  restart: async (id: string) => {
    if (params.has("restart-refusal")) throw new ApiError("The saved tool key must be replaced.", 409);
    document.body.dataset.restartedThread = id;
    const next = { ...sessions.get(id)!, status: "idle" as const };
    upsert(next);
    return structuredClone(next);
  },
  stop: async (id: string) => {
    const next = { ...sessions.get(id)!, status: "stopped" as const, updatedAt: Date.now() };
    document.body.dataset.stoppedSessions = [document.body.dataset.stoppedSessions, id].filter(Boolean).join(",");
    upsert(next);
    return structuredClone(next);
  },
  approve: async (id: string, body: { requestId: string; optionId: string | null }) => {
    if (params.has("dockFailure") && !document.body.dataset.dockAttempted) {
      document.body.dataset.dockAttempted = "true";
      await new Promise<void>(resolve => { Object.assign(window, { assistantsReleaseApproval: resolve }); });
      throw new Error("The runner did not acknowledge this approval.");
    }
    const current = sessions.get(id)!;
    // Only the answered request leaves; another one waiting beside it stays.
    const remaining = removePendingRequest(current.pendingApproval, body.requestId);
    const next = { ...current, status: remaining ? current.status : "running" as const, pendingApproval: remaining, updatedAt: Date.now() };
    document.body.dataset.approved = `${id}:${body.requestId}:${body.optionId}`;
    upsert(next);
    // The thread no longer waits on anyone once its only approval is answered.
    threads = threads.map((candidate) => candidate.launchedSessionIds.includes(id) ? { ...candidate, status: "working" } : candidate);
    for (const changed of threads.filter((candidate) => candidate.launchedSessionIds.includes(id))) publish(changed);
    return structuredClone(next);
  },
  getSessionEventPage: () => new Promise<never>(() => {}),
  getSessionEventTailPage: (id: string, _before: number | undefined, eventEpoch: number) => Promise.resolve({
    events: structuredClone(events[id] ?? []), eventEpoch, nextBefore: 0, hasMoreOlder: false, cacheComplete: true,
  }),
  descendantRequests: async () => ({ requests: [] }),
  git: async () => ({}),
  gitSummary: async () => ({}),
  reviewFindings: async () => ({ findings: [], summary: {
    total: 0, unresolved: 0, requiredUnresolved: 0, sent: 0, resolved: 0, dismissed: 0, completion: "complete",
  } }),
  runnerSkills: async () => ({ desired: [], reported: null }),
} as unknown as ApiClient;

/** The triage thread's backing session reports activity without changing its status. */
function backingActivity() {
  const backing = sessions.get("sess-triage")!;
  upsert({ ...backing, messageCount: backing.messageCount + 1, lastEventAt: Date.now(), updatedAt: Date.now() });
}

Object.assign(window, {
  assistantsSpend: (used: number) => {
    const current = found("thr_triage");
    current.usage = { ...current.usage!, costUsd: { ...current.usage!.costUsd, used } };
    publish(current);
  },
  assistantsReplyChunk: (text: string, settle: boolean) => {
    if (!streamingReply) return;
    const id = "sess-triage";
    const next = settle
      ? event(id, Date.now(), { kind: "conversation_checkpoint", turn: 1 })
      : event(id, Date.now(), { kind: "agent_message", messageId: "tracker-answer", text });
    events[id]!.push(next);
    socket?.push({ type: "session_event", event: next });
    upsert({ ...sessions.get(id)!, messageCount: events[id]!.length, status: settle ? "idle" : "running" });
    if (settle) {
      threads = threads.map((thread) => thread.sessionId === id ? { ...thread, status: "done" } : thread);
      publish(threads.find((thread) => thread.sessionId === id)!);
    }
  },
  /** The running launched session finishes, as its stream would report it. */
  assistantsAdvance: () => upsert({ ...sessions.get("sess-flaky")!, status: "completed", updatedAt: Date.now() }),
  /** Another launched session reaches an approval without a thread API update. */
  assistantsWaitOnLaunch: () => upsert({
    ...sessions.get("sess-flaky")!,
    status: "input_required",
    pendingApproval: depsApproval("occ-flaky-1"),
    updatedAt: Date.now(),
  }),
  /** Mid-turn, the assistant launches another session: the thread's status stays as it was, and
   * the control plane republishes the thread with its new launch. */
  assistantsLaunch: () => {
    threads = threads.map((candidate) => candidate.id === "thr_triage"
      ? { ...candidate, launchedSessionIds: [...candidate.launchedSessionIds, "sess-changelog"], lastActivityAt: Date.now() } : candidate);
    upsert(session("sess-changelog", "Write the Changelog", { status: "running", updatedAt: Date.now() }));
    backingActivity();
    publish(threads.find((candidate) => candidate.id === "thr_triage")!);
  },
  assistantsActivity: backingActivity,
  assistantsDisconnect: () => socket?.onclose?.({ code: 1006 }),
  assistantsReplaceConversation: () => {
    const current = found("thr_triage");
    const sessionId = "sess-triage-replacement";
    upsert({ ...sessions.get(current.sessionId)!, id: sessionId });
    const changed = { ...current, sessionId };
    threads = threads.map((thread) => thread.id === changed.id ? changed : thread);
    publish(changed);
  },
  /** A thread is renamed elsewhere and the control plane publishes it. */
  assistantsRenameElsewhere: (threadId: string, title: string) => {
    threads = threads.map((candidate) => candidate.id === threadId ? { ...candidate, title } : candidate);
    publish(threads.find((candidate) => candidate.id === threadId)!);
  },
  /** `count` more changes to one thread: `spacedMs` apart so the page renders between them, or all
   * in one task (0) so the page sees them in a single render. Resolves once the last is published. */
  assistantsFlood: (threadId: string, count: number, spacedMs: number) => new Promise<void>((resolve) => {
    let sent = 0;
    const next = () => {
      const current = threads.find((candidate) => candidate.id === threadId)!;
      const changed = { ...current, lastActivityAt: current.lastActivityAt + 1 };
      threads = threads.map((candidate) => candidate.id === threadId ? changed : candidate);
      publish(changed);
      sent += 1;
    };
    if (spacedMs === 0) {
      while (sent < count) next();
      resolve();
      return;
    }
    const timer = window.setInterval(() => {
      next();
      if (sent >= count) {
        window.clearInterval(timer);
        resolve();
      }
    }, spacedMs);
  }),
  /** A thread's status changes and the control plane publishes it, without any list read. */
  assistantsThreadStatus: (threadId: string, status: AssistantThread["status"]) => {
    threads = threads.map((candidate) => candidate.id === threadId ? { ...candidate, status } : candidate);
    publish(threads.find((candidate) => candidate.id === threadId)!);
  },
  assistantsHoldNextList: () => { holdNextList = true; },
  assistantsReleaseCreate: () => { releaseCreate?.(); releaseCreate = undefined; },
  /** The launch defaults the fixture holds now, whatever wrote them. */
  assistantsSavedLaunchDefaults: () => structuredClone(defaults.launchDefaults),
  /** Another tab saving the default harness behind this page. */
  assistantsSaveHarnessElsewhere: (harness: "claude-code" | "codex", accountRef?: string) => {
    defaults.harness = harness;
    defaults.launchDefaults = { ...defaults.launchDefaults!, harness,
      providerAccount: accountRef ? { runnerId: "runner-1", accountRef } : null };
  },
  /** Another tab saving limit defaults behind this page. */
  assistantsSaveLimitDefaultsElsewhere: (update: Partial<AssistantThreadLimits>) => { limitDefaults = { ...limitDefaults, ...update }; },
  assistantsSlowLists: (ms: number) => { slowListMs = ms; },
  assistantsReleaseList: () => {
    initialListGate = undefined;
    releaseHeldList?.();
    releaseHeldList = null;
  },
});

/** The harness page's own URL scheme: the SPA path rides in `?path=`. */
const navigation: ViewNavigation = {
  current: () => {
    const path = new URLSearchParams(window.location.search).get("path") ?? "/assistants";
    const url = new URL(path, window.location.origin);
    const view = viewFromPath(url.pathname, url.search) ?? { name: "assistants" };
    if (viewPath(view) !== path) navigation.replace?.(view);
    return view;
  },
  push: (view) => {
    const url = new URL(window.location.href);
    url.searchParams.set("path", viewPath(view));
    window.history.pushState(null, "", url);
  },
  replace: (view) => {
    const url = new URL(window.location.href);
    url.searchParams.set("path", viewPath(view));
    window.history.replaceState(null, "", url);
  },
  listen: (onView) => {
    const onPop = () => onView(navigation.current());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  },
};

const root = document.getElementById("root");
if (!root) throw new Error("missing #root element");
installMobileViewportFallback();

function FixtureToast() {
  const { showToast } = useFeedback();
  React.useEffect(() => {
    const notify = () => showToast("Thread settings saved.", { tone: "success", durationMs: 0 });
    window.addEventListener("assistants-fixture-toast", notify);
    return () => window.removeEventListener("assistants-fixture-toast", notify);
  }, [showToast]);
  return null;
}

createRoot(root).render(
  // As the app's own entry point renders it, so effects run twice on mount here too.
  <React.StrictMode>
  <InstanceScopeProvider instanceScope={SCOPE}>
    <ApiProvider client={client}>
      <FeedbackProvider>
        <FixtureToast />
        <StoreProvider connection={connection} navigation={navigation}>
          <ThemeProvider><Shell /></ThemeProvider>
        </StoreProvider>
      </FeedbackProvider>
    </ApiProvider>
  </InstanceScopeProvider>
  </React.StrictMode>,
);
