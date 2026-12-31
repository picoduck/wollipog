import React from "react";
import { createRoot } from "react-dom/client";
import { campaignWorkflowOwner, PERSONAL_ORGANIZATION_ID, WORKFLOW_DECISION_CATEGORIES, type CampaignControl, type ControlPlaneToUi, type PromptImageInput,
  type RunnerView, type SessionConfig, type SessionEvent, type SessionView } from "@wollipog/protocol";
import { ORCHESTRATOR_CAMPAIGN_BEHAVIOR_KEYS, PROTOCOL_VERSION, type OrchestratorCampaignBehaviorView,
  type OrchestratorSettingsCapabilities, type UpdateOrchestratorCampaignBehaviorRequest } from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { DictationNotices } from "../components/DictationNotices.js";
import { FeedbackProvider } from "../components/FeedbackProvider.js";
import { PairingBanner } from "../components/PairingBanner.js";
import { SessionDetail } from "../components/SessionDetail.js";
import { setQuestionResponseStyle } from "../question-response-style.js";
import "../styles.css";
import { staticPinnedSummary } from "../components/pinned-summary-state.js";

declare global {
  interface Window {
    resolveSessionUsageQuestion(): void;
    finishSessionUsageAnswer(): void;
    setSessionUsageRunnerOnline(online: boolean): void;
    publishLiveSessionUsage(): void;
  }
}

/** Real-browser SessionDetail harness for recovery geometry and earlier-history pagination:
 * `?mode=preview|expanded`, `?height=<px>`, and `?pinned=1` configure the recovery fixture.
 * By default recovery stays active for the page life; `?settled=1` completes it, while
 * `?pagination=1` resolves a bounded opening window and then holds the automatic earlier-page
 * request in flight for inspection. `?pagination=resolve` serves multiple variable-height pages;
 * `?event-heavy=1` makes 200 raw opening events collapse into one partial rendered response, and
 * `?live=1` adds a live tail event during the first prepend. */
const params = new URLSearchParams(window.location.search);
/** The boundary a default Full Control launch authorizes (#2940). */
const FIXTURE_FULL_CONTROL_OPERATIONS = ["implementation_question", "pr_merge", "merged_branch_deletion", "follow_up_issue_publication",
  "ui_evidence_approval", "issue_closure", "campaign_issue_scope", "ci_rerun", "question", "tool_approval", "policy_ask"] as const;
const FIXTURE_ISSUE_AUTHORITY = { epics: [12], relatedFollowUps: true, maxIssues: 3, closureReasons: ["completed" as const] };
const FIXTURE_CODEX_HARNESS = { agentId: "codex-app-server", driver: "codex-app-server" as const, context: { kind: "native" as const } };
const FIXTURE_CLAUDE_HARNESS = { agentId: "claude-code", driver: "claude-code" as const, context: { kind: "native" as const } };
/** What the fixture's two machines offer for children (#3580). */
const FIXTURE_CHILD_CAPABILITIES: OrchestratorSettingsCapabilities = {
  harnesses: [
    { ...FIXTURE_CLAUDE_HARNESS, name: "Claude Code", installations: 2, machines: 2,
      models: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5", efforts: ["low", "medium", "high", "xhigh"] },
        { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] }],
      effortLevels: ["low", "medium", "high", "xhigh"],
      supportedPairs: [{ modelId: "claude-opus-5-5", effortLevels: ["low", "medium", "high", "xhigh"] },
        { modelId: "claude-sonnet-5-5", effortLevels: ["low", "medium", "high"] }] },
    { ...FIXTURE_CODEX_HARNESS, name: "Codex", installations: 1, machines: 1,
      models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", efforts: ["low", "medium", "high"] }],
      effortLevels: ["low", "medium", "high"], supportedPairs: [{ modelId: "gpt-6.1-sol", effortLevels: ["low", "medium", "high"] }] },
  ],
  models: [], effortLevels: [], supportedPairs: [], installations: 3, compatibleInstallations: 3, status: "available",
};
const FIXTURE_CHILD_RUNNER = {
  runnerId: "runner-children", hostname: "children-host", os: "linux", version: "1", status: "online",
  agents: FIXTURE_CHILD_CAPABILITIES.harnesses!.map((harness) => ({ id: harness.agentId, name: harness.name,
    command: harness.agentId, args: [], env: {}, driver: harness.driver, available: true,
    capabilities: { models: harness.models, effortLevels: harness.effortLevels, slashCommands: [], supportsImages: true, supportsApprovals: true } })),
  workspaces: [], connectedAt: 1, lastSeen: 1, protocolVersion: 67,
} as RunnerView;
if (params.has("theme")) document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark";
const mode = params.get("mode") === "preview" ? ("preview" as const) : ("expanded" as const);
const frameHeight = Number(params.get("height") ?? "600");
const frameWidth = Number(params.get("width") ?? "900");
const pinnedOpen = params.get("pinned") === "1";
/** `?policy-conflict=1`: every workflow gate change meets a policy another person just changed (#2192). */
const policyConflict = params.get("policy-conflict") === "1";
/** `?policy-write=transport`: workflow gate changes go through the real browser API transport, so a
 * spec can hold the request and let its client deadline expire (#2522). */
const policyWriteThroughTransport = params.get("policy-write") === "transport";
const pagination = params.get("pagination") === "1";
const resolvedPagination = params.get("pagination") === "resolve";
const eventHeavyOpening = params.get("event-heavy") === "1";
const liveDuringPagination = params.get("live") === "1";
const paginationDelay = Number(params.get("pagination-delay") ?? "80");
const settled = params.get("settled") === "1";
/** `?context=choice` swaps in a Claude catalog whose Opus base lists 200K and 1M windows, with the
 * session on `opus[1m]`; `?served=<tokens>` is the window the provider reported after launch. */
const contextChoice = params.get("context") === "choice";
const serviceTierFixture = params.has("tiers");
const serviceTierChoice = params.get("tiers") === "1";
const composerFixture = params.get("composer");
const composerDraftText = (params.get("draft") ?? "").replaceAll("\\n", "\n");
const composerDraftImages: PromptImageInput[] = params.get("attachment") === "1"
  ? [{ mimeType: "image/png", data: "iVBORw0KGgo=" }]
  : [];
const servedWindow = Number(params.get("served") ?? "0");
// `?window=none` drops the context window (an agent that advertises no capacity); `?cost=none`
// marks the session unpriced, `?cost=unavailable` has no pricing provenance, and `?cost=free`
// carries provider-reported zero provenance. `?usage=absent` removes all processed usage,
// `?usage-detail=pending|failed` holds or rejects the model breakdown, and `?cost=<amount>`
// sets the total so layout specs can stress the strip with a figure much wider than the default
// (#893). Cost variants keep the token counts unless usage is explicitly absent.
const unknownContextWindow = params.get("window") === "none";
const costParam = params.get("cost");
const unpricedCost = costParam === "none";
// `?cost=partial`: one model priced, the other with no known rate (#3017).
const partialCost = costParam === "partial";
const unavailableCost = costParam === "unavailable";
const freeCost = costParam === "free";
const absentUsage = params.get("usage") === "absent";
// `?usage=cost-only` is a provider-reported cost with no token counts at all (#3017).
const costOnlyUsage = params.get("usage") === "cost-only";
const activeUsage = params.get("active-usage") === "1";
const usageDetail = params.get("usage-detail");
const parsedCost = Number(costParam);
const sessionCostUsd = unpricedCost || freeCost || costParam === null || !Number.isFinite(parsedCost)
  ? 1.37
  : parsedCost;
/** The default fixture's 1.21 / 0.16 split, held as a ratio so a `?cost=` override still sums to the
 * headline figure and a sub-cent total never produces a negative per-model row. */
const miniModelCostUsd = sessionCostUsd * (0.16 / 1.37);
const mainModelCostUsd = sessionCostUsd - miniModelCostUsd;

const SESSION_ID = "session-usage-e2e";

const runner = {
  runnerId: "runner-1",
  hostname: "runner-host",
  os: "linux",
  version: "1",
  status: "online",
  agents: [{
    id: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server",
    available: true,
  }],
  workspaces: [],
  connectedAt: 1,
  lastSeen: 1,
  protocolVersion: 67,
} as RunnerView;

const session: SessionView = {
  id: SESSION_ID,
  runnerId: runner.runnerId,
  workspaceId: null,
  workspaceName: null,
  projectId: null,
  agentId: "codex",
  agentName: "Codex",
  title: "Session Usage Fixture",
  status: activeUsage ? "running" : "idle",
  column: "review",
  useWorktree: true,
  worktreePath: "/tmp/recovery-e2e-worktree",
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  lastEventAt: null,
  messageCount: 0,
  eventEpoch: 0,
  preview: null,
  pendingApproval: null,
  driver: "codex-app-server",
  model: "codex-large",
  effort: null,
  permissionMode: null,
  tokensIn: absentUsage || costOnlyUsage ? 0 : activeUsage ? 18_714 : 184_000,
  tokensOut: absentUsage || costOnlyUsage ? 0 : activeUsage ? 21 : 21_000,
  costUsd: absentUsage || unpricedCost || unavailableCost || freeCost ? 0 : activeUsage ? 0.075276 : partialCost ? mainModelCostUsd : sessionCostUsd,
  ...(freeCost ? { costSource: "providerReported" as const }
    : unpricedCost || partialCost ? { costSource: "unpriced" as const } : {}),
  contextTokensUsed: unknownContextWindow ? undefined : Number(params.get("used") ?? "72000"),
  adopted: false,
  // A known context window makes the ContextWindowMeter render in the strip's leading cell,
  // so the specs can prove the active recovery echo wins that cell in compact mode.
  contextWindow: unknownContextWindow ? undefined : 200_000,
};
const driverName = params.get("driver") === "claude-code" || contextChoice ? "claude-code" : "codex-app-server";
session.driver = driverName as SessionView["driver"];
if (contextChoice) {
  const resolvedChoice = params.get("resolved") === "1";
  runner.agents = [{
    id: "claude",
    name: "Claude Code",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code",
    available: true,
    capabilities: {
      modelSource: "live",
      models: [
        { id: "default", displayName: "Default (Opus 5)", default: true, contextWindow: 1_000_000, description: "Opus 5 with 1M context · Best for everyday, complex tasks", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "opus", displayName: "Opus 5", contextWindow: 200_000, description: "Opus 5 with 200K context", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "opus[1m]", displayName: "Opus 5 (1M Context)", baseModelId: "opus", contextWindow: 1_000_000, description: "Opus 5 with 1M context", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "sonnet", displayName: "Sonnet 5", description: "Sonnet 5 · Efficient for routine tasks", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "haiku", displayName: "Haiku 4.5", contextWindow: 200_000, description: "Haiku 4.5 · Fastest for quick answers" },
        ...(resolvedChoice ? [
          { id: "claude-opus-5-5", displayName: "Opus 5.5", contextWindow: 200_000 },
          { id: "claude-opus-5-5[1m]", baseModelId: "claude-opus-5-5", displayName: "Opus 5.5 (1M Context)", contextWindow: 1_000_000 },
          { id: "claude-sonnet-5", displayName: "Sonnet 5" },
        ] : []),
      ],
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: true,
      permissionModes: ["default", "acceptEdits", "plan", "bypassPermissions"],
    },
  }] as RunnerView["agents"];
  session.agentId = "claude";
  session.agentName = "Claude Code";
  session.model = params.get("model") ?? "opus[1m]";
  if (resolvedChoice) session.resolvedModel = "claude-opus-5-5[1m]";
  session.effort = "high";
  session.contextWindow = servedWindow > 0 ? servedWindow : undefined;
}
if (serviceTierFixture) {
  runner.protocolVersion = serviceTierChoice ? 126 : 125;
  runner.agents = [{
    id: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server",
    available: true,
    capabilities: {
      modelSource: "live",
      models: [{
        id: "gpt-tiered",
        displayName: "GPT Tiered",
        default: true,
        efforts: ["low", "high"],
        serviceTiers: [{
          id: "fast",
          name: "Fast",
          description: "Faster responses that use more ChatGPT credits.",
        }],
        defaultServiceTier: "default",
      }],
      effortLevels: ["low", "high"],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: true,
      permissionModes: ["auto-review"],
    },
  }] as RunnerView["agents"];
  session.model = "gpt-tiered";
  session.effort = "high";
  session.serviceTier = serviceTierChoice ? "fast" : null;
}
if (composerFixture) {
  const isClaude = composerFixture === "claude";
  const isPi = composerFixture === "pi";
  const isOrchestrator = composerFixture === "orchestrator";
  const driver = isClaude ? "claude-code" : isPi ? "pi" : "codex-app-server";
  const agentName = isOrchestrator ? "Codex Orchestrator" : isClaude ? "Claude Code" : isPi ? "Pi" : "Codex";
  const modelName = isClaude
    ? "Claude Opus 5.1 Extended Context Preview"
    : isPi
      ? "Pi Sonnet Extended Context Preview"
    : "GPT-6-Astra Extended Context Preview";
  const permissionModes = isOrchestrator
    ? ["orchestrator"]
    : isClaude
      ? ["default", "acceptEdits", "bypassPermissions"]
      : isPi
        ? ["default", "dontAsk", "bypassPermissions"]
      : ["auto-review", "danger-full-access"];
  const serviceTiers = isClaude || isPi ? undefined : [{
    id: "fast",
    name: "Fast",
    description: "Faster responses that use more ChatGPT credits.",
  }];
  runner.protocolVersion = isOrchestrator ? 140 : 136;
  runner.agents = [{
    id: isClaude ? "claude" : "codex",
    name: agentName,
    command: isClaude ? "claude" : "codex",
    args: [],
    env: {},
    driver,
    available: true,
    capabilities: {
      modelSource: "live",
      models: [
        {
          id: "long-model",
          displayName: modelName,
          default: true,
          contextWindow: 200_000,
          description: `${modelName} with a 200K context window`,
          efforts: ["low", "medium", "high"],
          ...(serviceTiers ? { serviceTiers, defaultServiceTier: "default" } : {}),
        },
        {
          id: "long-model[1m]",
          baseModelId: "long-model",
          displayName: `${modelName} (1M Context)`,
          contextWindow: 1_000_000,
          description: `${modelName} with a 1M context window`,
          efforts: ["low", "medium", "high"],
          ...(serviceTiers ? { serviceTiers, defaultServiceTier: "default" } : {}),
        },
      ],
      effortLevels: ["low", "medium", "high"],
      slashCommands: [],
      supportsImages: true,
      supportsApprovals: true,
      permissionModes,
      ...(isPi ? { elicitation: {
        default: ["stdio-control" as const],
        dontAsk: ["none" as const],
        bypassPermissions: ["none" as const],
      } } : {}),
    },
  }] as RunnerView["agents"];
  session.agentId = isClaude ? "claude" : isPi ? "pi" : "codex";
  session.agentName = agentName;
  session.driver = driver;
  session.model = "long-model[1m]";
  session.effort = "high";
  session.permissionMode = isOrchestrator
    ? "orchestrator"
    : params.get("unsafe") === "1"
      ? isClaude ? "bypassPermissions" : "danger-full-access"
      : permissionModes[0]!;
  if (isOrchestrator) {
    session.parentControl = "questions_and_approvals";
    session.parentControlPolicy = {
      revision: 4,
      decisions: {
        implementation_question: "orchestrator",
        pr_merge: "human",
        merged_branch_deletion: "human",
        follow_up_issue_publication: "orchestrator",
        ui_evidence_approval: "human",
        review_round_extension: "human",
      },
    };
    session.orchestratorPolicy = {
      version: 1,
      behavior: {
        childHarness: null,
        childModel: "long-model[1m]",
        childEffort: "high",
        maximumConcurrentChildren: 3,
        followUps: "recommend_only",
        completion: "stop_and_archive",
      },
      delegation: {
        parentControl: "questions_and_approvals",
        decisions: { ...session.parentControlPolicy.decisions },
      },
      execution: { strictProjectIsolation: false, integrationIsolation: false },
      sources: {
        behavior: {
          childHarness: "user_default",
          childModel: "user_default",
          childEffort: "user_default",
          maximumConcurrentChildren: "session_override",
          followUps: "user_default",
          completion: "session_override",
        },
        delegation: {
          parentControl: "user_default",
          decisions: {
            implementation_question: "session_override",
            pr_merge: "user_default",
            merged_branch_deletion: "user_default",
            follow_up_issue_publication: "session_override",
            ui_evidence_approval: "user_default",
            review_round_extension: "user_default",
          },
        },
        execution: { strictProjectIsolation: "user_default", integrationIsolation: "user_default" },
      },
    };
    if (params.get("campaign-state") !== "off") {
      if (params.get("reviewPolicy") === "1") {
      session.orchestratorPolicy.reviewPolicySnapshotVersion = 1;
      Object.assign(session.orchestratorPolicy.behavior, { reviewHarness: "codex", reviewModel: "gpt-6.1-sol", reviewEffort: "high", reviewRoundBudget: 2 });
      Object.assign(session.orchestratorPolicy.sources.behavior, { reviewHarness: "session_override", reviewModel: "session_override", reviewEffort: "session_override", reviewRoundBudget: "session_override" });
    }
    session.orchestratorCampaign = {
        status: "waiting_human",
        policyRevision: 4,
        decisionOwners: { ...session.parentControlPolicy.decisions },
        limits: {
          maximumConcurrentChildren: 3,
          occupied: 2,
          remaining: 1,
          costBudgetUsd: null,
          maxToolCalls: null,
        },
        uiEvidenceReview: {
          status: "unavailable",
          effectiveOwner: "human",
          reasonCode: "model_unsupported",
          reason: "The Orchestrator model \"text-only\" does not accept image input.",
        },
        children: { total: 4, active: 2, waitingHuman: 1, blocked: 0, verified: 1, cleanupPending: 0 },
        pendingDecisions: { human: 1, orchestrator: 0 },
        followUps: { unique: 2, duplicates: 1 },
      };
    }
    // A saved delegation the server routes to a person, because this Orchestrator can't read the
    // evidence images: the effective owners above keep the Human, as the server's projection does.
    if (params.get("owners") === "routed" && session.orchestratorCampaign) {
      session.parentControlPolicy.decisions.ui_evidence_approval = "orchestrator";
      session.orchestratorPolicy.delegation.decisions.ui_evidence_approval = "orchestrator";
    }
    const fullFixture = params.get("fullControlFixture");
    if (["1", "legacy", "enable"].includes(fullFixture ?? "") && session.orchestratorCampaign) {
      // Opt-in source UI fixture only: no authenticated Human/account/profile is created.
      const issueScope = { repository: "example/full-control-fixture", issueNumbers: [12], revision: 1,
        authorizedByUserId: "fixture-human", authorizedAt: 1 };
      session.orchestratorPolicy.issueScope = issueScope;
      session.orchestratorPolicy.issueNumbers = [12];
      // `1`: the boundary a default launch authorizes, every operation with issue authority (#2940).
      // `legacy` keeps its older two-operation boundary.
      const current = fullFixture === "1";
      session.orchestratorPolicy.control = { mode: "full_control", boundary: { version: 1, revision: 4, issueScopeRevision: 1,
        repository: issueScope.repository, objective: "Review the source fixture", authorizedByUserId: "fixture-human", authorizedAt: 2,
        operations: current ? [...FIXTURE_FULL_CONTROL_OPERATIONS] : ["implementation_question", "pr_merge"], delegatablePolicyIds: [],
        ...(current ? { issueAuthority: { ...FIXTURE_ISSUE_AUTHORITY } } : {}) } };
      session.orchestratorCampaign.control = session.orchestratorPolicy.control;
      // Full Control keeps evidence with an image-capable Orchestrator; `images=0` is one that can't
      // view images, which keeps the gate and asks or denies (#2940).
      if (current) session.orchestratorCampaign.uiEvidenceReview = params.get("images") === "0"
        ? { status: "unavailable", effectiveOwner: "orchestrator", reasonCode: "model_unsupported",
          reason: "The Orchestrator model \"text-only\" does not accept image input. It asks for inspectable evidence or denies the claim as unproven." }
        : { status: "available", effectiveOwner: "orchestrator" };
      session.orchestratorCampaign.decisionOwners = fixtureEffectiveOwners(session.orchestratorPolicy.control, current);
      // `humanRules=1` (#2940): the server reports a person-marked Human Required rule; otherwise none.
      session.orchestratorCampaign.fullControlHumanRequired = params.get("humanRules") === "1" ? ["human_required_rules"] : [];
      // The server's recovery facts: nothing waits or is blocked, and automatic recovery is available.
      session.orchestratorCampaign.recovery = { unattendedReady: true, automation: { state: "available" }, automatic: 0,
        waitingHuman: 0, blocked: 0, records: [], truncated: false };
      // `video=certified|uncertified` (#1321): the server's campaign fact for delegated video review,
      // with UI evidence delegated to an image-capable Orchestrator. Source UI fixture only.
      const videoFixture = params.get("video");
      if (fullFixture === "1" && (videoFixture === "certified" || videoFixture === "uncertified")) {
        session.orchestratorCampaign.decisionOwners = { ...session.orchestratorCampaign.decisionOwners, ui_evidence_approval: "orchestrator" };
        session.orchestratorCampaign.uiEvidenceReview = { status: "available", effectiveOwner: "orchestrator" };
        session.orchestratorCampaign.videoEvidenceReview = videoFixture === "certified"
          ? { status: "available", reason: "The Orchestrator hands video evidence to the certified media-only reviewer and decides " +
            "from its verdict. A child not running on an attested agent is asked for screenshots instead, or its claim is denied as unproven." }
          : { status: "unavailable",
            reason: "The Orchestrator can't watch video because no current live proof certifies the media-only reviewer on the Orchestrator's machine. It asks for screenshots or denies the claim as unproven." };
      }
      if (fullFixture === "enable") {
        // A live Custom root with a Human-established scope, ready to enable through the server preflight.
        session.orchestratorPolicy.control = { mode: "custom" };
        session.orchestratorCampaign.control = { mode: "custom" };
        session.orchestratorCampaign.decisionOwners = fixtureEffectiveOwners(session.orchestratorCampaign.control);
        session.parentControlPolicy = { ...session.parentControlPolicy!, revision: 3 };
        session.orchestratorCampaign.policyRevision = 3;
      }
      // A stored Maximum Concurrent Children other than the fixture's 3, such as 0 (paused).
      if (fullFixture === "enable" && params.get("maxChildren") !== null) {
        const children = Number(params.get("maxChildren"));
        session.orchestratorPolicy.behavior.maximumConcurrentChildren = children;
        session.orchestratorCampaign.limits = { ...session.orchestratorCampaign.limits, maximumConcurrentChildren: children,
          remaining: Math.max(0, children - session.orchestratorCampaign.limits.occupied) };
        session.maxChildSessions = children;
      }
      if (fullFixture === "legacy") {
        session.parentSessionId = "fixture-root-not-loaded";
        delete session.orchestratorCampaign.control;
      }
    }
    // `childHarness=codex` (#3580): a campaign launched with fixed Codex children, as the live one was.
    if (params.get("childHarness") === "codex") {
      Object.assign(session.orchestratorPolicy.behavior, { childHarness: FIXTURE_CODEX_HARNESS, childModel: "gpt-6.1-sol", childEffort: "high",
        followUps: "recommend_only", completion: "retain" });
    }
  }
  session.serviceTier = serviceTiers ? "fast" : null;
  session.contextWindow = 1_000_000;
}
// `?codexCheck` (#5369): the harness's latest check got no answer. `no-models` has none it last listed,
// and `many-models` lists more than fit, with the session's own model last.
if (params.has("codexCheck")) {
  for (const agent of runner.agents) {
    agent.codexAppServer = { status: "supported", appServerAvailable: true, revalidation: { verifiedAt: Date.now() - 5 * 60_000,
      failure: { code: "probe_timeout", message: "Wollipog couldn't check this Codex installation in time.", retryable: true } } };
    if (params.get("codexCheck") === "no-models" && agent.capabilities) Object.assign(agent.capabilities, { models: [], effortLevels: [] });
    if (params.get("codexCheck") === "many-models") {
      agent.capabilities?.models.unshift(...Array.from({ length: 13 }, (_, index) => ({
        id: `fixture-model-${index + 1}`, efforts: ["low", "medium", "high"],
        displayName: index % 3 ? `Fixture Model ${index + 1}` : `Fixture Model ${index + 1} Extended Context Research Preview for Long Running Tasks`,
        description: index % 2 ? "For everyday tasks." : "For long tasks that read and change many files across several repositories.",
      })));
    }
  }
}
// `?suggestion=<text>`: the agent's suggested next message (#5537), for the turn `?suggestion-turn=<id>`.
if (params.has("suggestion")) {
  session.promptSuggestion = { id: params.get("suggestion-turn") ?? "turn-1", text: params.get("suggestion")! };
}
if (params.get("plan") === "1") session.permissionMode = "plan";
// A model that can't read images: the + menu's Attach Image… row refuses with its reason (#2203).
if (params.get("images") === "none") {
  for (const agent of runner.agents) {
    if (agent.capabilities) agent.capabilities.supportsImages = false;
  }
}
// An agent with a plan mode, so the + menu shows its Plan Mode row beside every other row (#2203).
if (params.get("plan-mode") === "1") {
  for (const agent of runner.agents) {
    const modes = agent.capabilities?.permissionModes;
    if (modes && !modes.includes("plan")) modes.push("plan");
  }
}
if (params.get("action") === "stop") {
  session.status = "running";
  session.activeTurnId = "turn-1";
} else if (params.get("action") === "restart") {
  session.status = "stopped";
}
// The composer's other blocked states (#2154).
if (params.get("status") === "failed") session.status = "failed";
if (params.get("offline") === "1") runner.status = "offline";
if (params.has("background")) runner.protocolVersion = PROTOCOL_VERSION;
if (params.get("quarantine") === "1") {
  session.historyQuarantine = {
    reason: "oversized_tool_call",
    detectedAt: 1,
    recoveryTurn: 2,
    recovery: "handoff",
  };
}
if (params.get("account-switch-failure") === "1") {
  session.providerAccountSwitchFailure = {
    providerAccountId: "alternate-account",
    providerAccountLabel: "Alternate Account",
    reason: "the provider conversation cannot be resumed under another account",
    detectedAt: 5,
  };
}
// A launch refused at the provider HOME's lease (#3240): `lease-refusal=<code>`, on the session's
// account, or with `lease-refusal-account=none` on the Machine's own provider HOME.
const leaseRefusal = params.get("lease-refusal");
// Before-evidence replay for worker codes v233 left text-only: no typed refusal is invented.
if (params.has("lease-legacy-error")) {
  session.status = "failed";
  session.providerAccountId = "work-account";
  session.providerAccountLabel = "Work Account";
}
if (leaseRefusal) {
  runner.protocolVersion = Math.max(runner.protocolVersion ?? 0, 233);
  session.status = "failed";
  const ownHome = params.get("lease-refusal-account") === "none";
  if (!ownHome) {
    session.providerAccountId = "work-account";
    session.providerAccountLabel = "Work Account";
  }
  session.providerHomeRefusal = {
    code: leaseRefusal as NonNullable<SessionView["providerHomeRefusal"]>["code"],
    provider: session.driver === "claude-code" ? "claude" : "codex",
    ...(ownHome ? {} : { providerAccountId: "work-account", providerAccountLabel: "Work Account" }),
    detectedAt: 5,
    ...(params.get("lease-cause") ? { cause: params.get("lease-cause") as NonNullable<SessionView["providerHomeRefusal"]>["cause"] } : {}),
  };
}
// A v248 runner offers Wait for Account on a busy refusal (#3240): `lease-wait-capable`.
if (params.has("lease-wait-capable")) runner.protocolVersion = Math.max(runner.protocolVersion ?? 0, 248);
// A starting session waiting for its busy account (#3240): `lease-wait=<cause>` (or `busy`).
const leaseWait = params.get("lease-wait");
if (leaseWait) {
  runner.protocolVersion = Math.max(runner.protocolVersion ?? 0, 248);
  session.status = "starting";
  session.providerAccountId = "work-account";
  session.providerAccountLabel = "Work Account";
  session.providerHomeWait = {
    provider: session.driver === "claude-code" ? "claude" : "codex",
    ...(leaseWait === "busy" ? {} : { cause: leaseWait as NonNullable<NonNullable<SessionView["providerHomeWait"]>["cause"]> }),
    providerAccountId: "work-account", providerAccountLabel: "Work Account",
    waitingSince: Date.now() - 60_000, waitUntil: Date.now() - 60_000 + 8 * 3_600_000,
  };
}
// A session relaunching in the worktree it switched to (#3810): `worktree-switch=pending` (the turn
// ended and the relaunch is next) or `relaunching`.
const worktreeSwitch = params.get("worktree-switch");
if (worktreeSwitch === "pending" || worktreeSwitch === "relaunching") {
  session.status = worktreeSwitch === "pending" ? "idle" : "starting";
  session.worktreeSwitch = { phase: worktreeSwitch, branch: "fix/issue-3810-switching-worktree-status", since: Date.now() - 5_000 };
  session.updatedAt = Date.now() - 5_000;
}
// `lease-viewer=owner` or `member` (#3240): a viewer who manages the Machine, as an Owner of the
// personal organization (Set Up Managed Profile and Recover Existing Profile) or a member (Set Up
// Managed Profile only).
const leaseViewer = params.get("lease-viewer");
if (leaseViewer === "owner" || leaseViewer === "member") runner.canManage = true;
if (params.get("approval") === "checkpoint") {
  session.status = "input_required";
  session.costCheckpointsUsd = [1, 2.5];
  session.costCheckpointApprovedUsd = 1;
  session.pendingApproval = {
    requestId: "cost-checkpoint:session-usage-e2e:1",
    kind: "cost_checkpoint",
    title: "Cost checkpoint — $2.61 of $2.50. Continue?",
    options: [
      { optionId: "continue", name: "Continue", kind: "allow_once" },
      { optionId: "cancel", name: "Stop", kind: "reject_once" },
    ],
  };
} else if (params.get("approval") === "permission") {
  session.status = "input_required";
  session.pendingApproval = {
    requestId: "permission:session-usage-e2e:1",
    kind: "permission",
    title: "Run the requested tool?",
    options: [
      { optionId: "allow", name: "Allow Once", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "deny" },
    ],
  };
} else if (params.get("approval") === "question") {
  setQuestionResponseStyle("composer");
  session.status = "input_required";
  // Composer Response's evidence (#2212): one two-option question by default, a four-option one, or
  // several questions in one request.
  const target = params.get("questions") === "four" || params.get("questions") === "several" ? {
    id: "target",
    header: "Release",
    question: "Which environment should receive the release?",
    allowOther: params.get("other") === "1",
    options: [
      { label: "Staging", description: "Runs the full smoke suite before anyone sees it." },
      { label: "Production", description: "Ships to every customer at once." },
      { label: "Canary", description: "Five percent of traffic for an hour, then everyone." },
      { label: "Preview", description: "A throwaway deployment for this branch only." },
    ],
  } : {
    id: "target",
    question: "Which environment should receive the release?",
    ...(params.get("other") === "1" ? { allowOther: true } : {}),
    options: [{ label: "Staging" }, { label: "Production" }],
  };
  session.pendingApproval = {
    requestId: "question:session-usage-e2e:1",
    kind: "question",
    title: "Choose a release target",
    options: [],
    questions: params.get("questions") === "several" ? [target, {
      id: "checks",
      question: "Which checks should run before promotion?",
      multiSelect: true,
      options: [{ label: "Unit Tests" }, { label: "Browser Tests" }, { label: "Load Test" }],
    }, {
      id: "note",
      question: "What should the release note say?",
      options: [],
      allowOther: true,
    }] : [target],
  };
}

const snapshotMessage: ControlPlaneToUi = {
  type: "snapshot",
  capabilities: {
    sessionSubscriptionsV2: false,
    boundedDelivery: false,
    paginatedSessionHistory: false,
    projects: true,
  },
  // `childHarness=codex` (#3580): a second machine whose installations name the child models, as
  // the Child Model selector and the Campaign Behavior facts both show them.
  runners: params.get("childHarness") === "codex" ? [runner, FIXTURE_CHILD_RUNNER] : [runner],
  boxes: params.has("background") ? [{ boxId: runner.runnerId, runnerId: runner.runnerId,
    sshTarget: "worker@build", status: "offline", lastError: null, createdAt: 1, background: true }] : [],
  projects: [],
  sessions: [session],
};

function usageAmount(input: number, output: number, costUsd: number, processed: number, costSource: "providerReported" | "modelPriced" | "unpriced" = "providerReported") {
  return {
    inputTokens: input, outputTokens: output, costUsd, uncachedInputTokens: input, cachedInputTokens: Math.round(input * 4.2),
    cacheCreationTokens: Math.round(input / 8), reasoningTokens: 0, cacheSavingsUsd: costUsd * 0.6, costSource, unpricedRecords: costSource === "unpriced" ? 3 : 0,
    processedTokens: processed,
  };
}

let fixtureSocket: FixtureSocket | null = null;
class FixtureSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    fixtureSocket = this;
    setTimeout(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify(snapshotMessage) });
    }, 0);
  }
  send() {}
  close() {}
}

let pendingAnswerResolve: ((updated: SessionView) => void) | null = null;
window.resolveSessionUsageQuestion = () => {
  session.status = "idle";
  session.pendingApproval = null;
  fixtureSocket?.onmessage?.({ data: JSON.stringify({
    type: "session_upsert",
    session: { ...session },
  } satisfies ControlPlaneToUi) });
};
window.finishSessionUsageAnswer = () => {
  session.status = "idle";
  session.pendingApproval = null;
  const updated = { ...session };
  const resolve = pendingAnswerResolve;
  pendingAnswerResolve = null;
  resolve?.(updated);
};

window.setSessionUsageRunnerOnline = (online) => {
  runner.status = online ? "online" : "offline";
  fixtureSocket?.onmessage?.({ data: JSON.stringify({
    type: "runner_upsert",
    runner: { ...runner },
  } satisfies ControlPlaneToUi) });
};

window.publishLiveSessionUsage = () => {
  if (!activeUsage) return;
  session.tokensIn = 50_000;
  session.tokensOut = 4_500;
  session.costUsd = 0.30;
  session.updatedAt += 1;
  fixtureSocket?.onmessage?.({ data: JSON.stringify({
    type: "session_upsert",
    session: { ...session },
  } satisfies ControlPlaneToUi) });
};

const connection: UiConnectionRuntime = {
  instanceId: "recovery-e2e",
  runtimeKey: "recovery-e2e:1",
  createSocket: () => new FixtureSocket(),
  close() {},
};

const navigation: ViewNavigation = {
  current: () => ({ name: "session", id: SESSION_ID }),
  // Recorded so a spec can see where a control navigated (the Session Cost footer's Usage and Cost).
  push(view) { document.body.dataset.navigatedTo = view.name; },
  listen: () => () => {},
};

/** The default endpoints never answer, keeping recovery active for geometry tests. Pagination mode
 * resolves only the opening window; its next request stays pending so loading state is observable. */
let tailRequestCount = 0;
/** The projection's effective owners as the server derives them: under Full Control each gate follows
 * the boundary, and UI Evidence Approval stays with a person while this Orchestrator can't inspect images.
 * `cappedExtensions`: a current runner, so Full Control owns review round extensions within their
 * per-pull-request cap (#4075). */
function fixtureEffectiveOwners(control: CampaignControl, cappedExtensions = false) {
  const saved = session.parentControlPolicy!.decisions;
  const owners = { ...saved };
  for (const category of WORKFLOW_DECISION_CATEGORIES) owners[category] = campaignWorkflowOwner(control, saved, category, true, cappedExtensions);
  if (session.orchestratorCampaign?.uiEvidenceReview.effectiveOwner === "human") owners.ui_evidence_approval = "human";
  return owners;
}

// Usage screenshots want the settled transcript on screen; the harness defaults to settled.
const settledUsage = params.get("settled") !== "0";
const client = {
  ...api,
  ...(leaseViewer === "owner" || leaseViewer === "member" ? {
    getIdentity: async () => ({ context: { organizationId: PERSONAL_ORGANIZATION_ID, role: leaseViewer } }) as never,
  } : {}),
  enableFullControl: async (id: string, input: Parameters<typeof api.enableFullControl>[1]) => {
    if (params.get("fullControlFixture") !== "enable") return api.enableFullControl(id, input);
    if (input.expectedRevision !== session.parentControlPolicy!.revision) throw new ApiError("Fixture revision changed", 409);
    const revision = input.expectedRevision + 1;
    const scope = session.orchestratorPolicy!.issueScope!;
    const control = { mode: "full_control" as const, boundary: { version: 1 as const, revision, issueScopeRevision: scope.revision,
      repository: scope.repository, objective: "Review the source fixture", authorizedByUserId: "fixture-human", authorizedAt: 3,
      operations: [...FIXTURE_FULL_CONTROL_OPERATIONS], delegatablePolicyIds: [], issueAuthority: { ...FIXTURE_ISSUE_AUTHORITY } } };
    session.orchestratorPolicy = { ...session.orchestratorPolicy!, control };
    session.parentControlPolicy = { ...session.parentControlPolicy!, revision };
    // An image-capable Orchestrator under Full Control keeps evidence review (#2940).
    session.orchestratorCampaign = { ...session.orchestratorCampaign!, control, policyRevision: revision,
      uiEvidenceReview: { status: "available", effectiveOwner: "orchestrator" } };
    session.orchestratorCampaign.decisionOwners = fixtureEffectiveOwners(control, true);
    return { ...session };
  },
  revokeCampaignControl: async (id: string, expectedRevision: number) => {
    if (params.get("fullControlFixture") !== "1") return api.revokeCampaignControl(id, expectedRevision);
    if (expectedRevision !== session.parentControlPolicy!.revision) throw new ApiError("Fixture revision changed", 409);
    session.orchestratorPolicy = { ...session.orchestratorPolicy!, control: { mode: "custom" } };
    session.parentControlPolicy = { ...session.parentControlPolicy!, revision: expectedRevision + 1 };
    session.orchestratorCampaign = { ...session.orchestratorCampaign!, control: { mode: "custom" }, policyRevision: expectedRevision + 1,
      decisionOwners: fixtureEffectiveOwners({ mode: "custom" }) };
    return { ...session };
  },
  // Orchestrator Controls (#2192): changes save at once against the policy revision. A conflict
  // leaves the stored gates as they were and moves the revision on, as a change elsewhere would.
  setParentControl: async (_id: string, mode: NonNullable<SessionView["parentControl"]>) => {
    session.parentControl = mode;
    return { ...session };
  },
  setParentControlPolicy: async (
    id: string,
    decisions: NonNullable<SessionView["parentControlPolicy"]>["decisions"],
    expectedRevision: number,
  ) => {
    if (policyWriteThroughTransport) return api.setParentControlPolicy(id, decisions, expectedRevision);
    await new Promise((resolve) => window.setTimeout(resolve, 150));
    if (policyConflict) {
      session.parentControlPolicy = { ...session.parentControlPolicy!, revision: expectedRevision + 1 };
      throw new ApiError("Parent Control policy revision is stale", 409);
    }
    session.parentControlPolicy = { revision: expectedRevision + 1, decisions };
    return { ...session };
  },
  // Campaign Behavior (#3580): the edit form's values and catalog, and a compare-and-set save that marks
  // each changed value as changed after launch. Source UI fixture only.
  campaignBehavior: async () => {
    const policy = session.orchestratorPolicy!;
    const pick = <T,>(record: Record<string, T>) => Object.fromEntries(ORCHESTRATOR_CAMPAIGN_BEHAVIOR_KEYS.map((key) => [key, record[key]]));
    return {
      revision: policy.behaviorRevision ?? 0,
      behavior: pick(policy.behavior as unknown as Record<string, unknown>),
      sources: pick(policy.sources.behavior as unknown as Record<string, string>),
      // `childMachines=offline` (#3580): no machine offers the campaign's fixed children now.
      capabilities: params.get("childMachines") === "offline" ? {
        harnesses: [{ ...FIXTURE_CODEX_HARNESS, name: "Codex", models: [], effortLevels: [], supportedPairs: [], installations: 0, machines: 0 }],
        models: [], effortLevels: [], supportedPairs: [], installations: 0, compatibleInstallations: 0, status: "unavailable",
        reason: "No connected machine supports this Child Harness, Child Model and Child Effort combination.",
      } : FIXTURE_CHILD_CAPABILITIES,
      runnerProtocolVersion: PROTOCOL_VERSION,
    } as unknown as OrchestratorCampaignBehaviorView;
  },
  setCampaignBehavior: async (_id: string, request: UpdateOrchestratorCampaignBehaviorRequest) => {
    await new Promise((resolve) => window.setTimeout(resolve, 150));
    const policy = session.orchestratorPolicy!;
    if (request.expectedRevision !== (policy.behaviorRevision ?? 0)) throw new ApiError("Campaign behavior changed; refresh and try again.", 409);
    const behavior = { ...policy.behavior };
    const sources = { ...policy.sources.behavior };
    for (const key of ORCHESTRATOR_CAMPAIGN_BEHAVIOR_KEYS) {
      if (JSON.stringify(behavior[key]) === JSON.stringify(request.behavior[key])) continue;
      (behavior as Record<string, unknown>)[key] = request.behavior[key];
      sources[key] = "active_campaign";
    }
    session.orchestratorPolicy = { ...policy, behavior, sources: { ...policy.sources, behavior: sources },
      behaviorRevision: request.expectedRevision + 1 };
    return { ...session };
  },
  // Model Settings' choices (#2191): each patch is recorded, in order, so a spec can read what a
  // context-window switch sent alongside the effort staged before it.
  setConfig: async (_id: string, patch: Partial<SessionConfig>) => {
    const recorded = (window as unknown as { __configPatches?: Partial<SessionConfig>[] }).__configPatches ??= [];
    recorded.push(patch);
    return { ...session };
  },
  prompt: async () => {
    document.body.dataset.composerAction = "send";
    // A Full Control campaign whose authority is stale refuses the person's message (#2940).
    if (params.get("prompt-refusal") === "campaign-authority") {
      throw new ApiError("This Full Control campaign's authority no longer matches its issue scope or policy, so it can't continue. " +
        "Revoke Full Control in Orchestrator Controls, then Enable Full Control to authorize the campaign's current issue scope.", 409, "campaign_authority_stale");
    }
    return { ...session, status: "running" as const };
  },
  cancelTurn: async () => {
    document.body.dataset.composerAction = "stop";
    return { ...session, status: "idle" as const, activeTurnId: undefined };
  },
  restart: async () => {
    document.body.dataset.composerAction = "restart";
    // Why the machine lists the session's agent as unavailable (#3760): the server's 409.
    const unavailable = params.get("agent-unavailable");
    if (unavailable) throw new ApiError(`agent '${session.agentId}' is unavailable on runner '${session.runnerId}': ${unavailable}`, 409);
    return { ...session, status: "starting" as const };
  },
  answerQuestion: async () => {
    if (params.get("answerDelay") === "manual") {
      return new Promise<SessionView>((resolve) => {
        pendingAnswerResolve = resolve;
      });
    }
    session.status = "idle";
    session.pendingApproval = null;
    return { ...session };
  },
  sessionUsage: async () => {
    if (usageDetail === "pending") return new Promise<never>(() => {});
    if (usageDetail === "failed") throw new Error("Usage detail unavailable");
    if (costOnlyUsage) {
      return { sessionId: SESSION_ID, totals: usageAmount(0, 0, sessionCostUsd, 0), byModel: [{ model: "unknown", ...usageAmount(0, 0, sessionCostUsd, 0) }] };
    }
    if (activeUsage) {
      const live = session.tokensOut > 21;
      return {
        sessionId: SESSION_ID,
        totals: {
          inputTokens: session.tokensIn,
          outputTokens: session.tokensOut,
          costUsd: session.costUsd,
          uncachedInputTokens: live ? 10_000 : 4_714,
          cachedInputTokens: live ? 40_000 : 14_000,
          cacheCreationTokens: 0,
          reasoningTokens: live ? 1_200 : 0,
          cacheSavingsUsd: live ? 0.12 : 0.04,
          costSource: "modelPriced" as const,
          unpricedRecords: 0,
          processedTokens: session.tokensIn + session.tokensOut,
        },
        byModel: [],
      };
    }
    return {
      sessionId: SESSION_ID,
      totals: unpricedCost
        ? usageAmount(184_000, 21_000, 0, 205_000, "unpriced")
        : partialCost ? usageAmount(184_000, 21_000, mainModelCostUsd, 205_000, "unpriced")
        : freeCost ? usageAmount(184_000, 21_000, 0, 205_000)
        : usageAmount(184_000, 21_000, sessionCostUsd, 205_000, "modelPriced"),
      byModel: [
        {
          model: driverName === "claude-code" ? "claude-fable-5-1" : "gpt-5.5-codex",
          ...(unpricedCost
            ? usageAmount(160_000, 18_000, 0, 178_000, "unpriced")
            : usageAmount(160_000, 18_000, freeCost ? 0 : mainModelCostUsd, 178_000, partialCost ? "modelPriced" : "providerReported")),
        },
        {
          model: driverName === "claude-code" ? "claude-haiku-4-5" : "gpt-5.5-codex-mini",
          ...usageAmount(
            24_000,
            3_000,
            unpricedCost || partialCost || freeCost ? 0 : miniModelCostUsd,
            27_000,
            unpricedCost || partialCost ? "unpriced" : freeCost ? "providerReported" : "modelPriced",
          ),
        },
      ],
      pricing: {
        status: "fresh" as const,
        source: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
        fetchedAt: 1,
        knownModels: 1200,
      },
      // Claude turns that billed their conversation's running total (#4069).
      ...(params.get("runningTotals") === "1" ? { runningTotalRecords: { records: 4, costUsd: 1.2 } } : {}),
    };
  },
  // Only the conflict and transport fixtures reload the session; elsewhere the lookup never answers.
  session: policyConflict || policyWriteThroughTransport
    ? async () => {
      document.body.dataset.sessionReloads = String(Number(document.body.dataset.sessionReloads ?? 0) + 1);
      return { session: { ...session } };
    }
    : () => new Promise<never>(() => {}),
  getSessionEventPage: () => new Promise<never>(() => {}),
  getSessionEventTailPage: (_id: string, before: number | undefined, eventEpoch: number) => {
    tailRequestCount += 1;
    document.body.dataset.tailRequestCount = String(tailRequestCount);
    if ((settled || settledUsage) && before === undefined) {
      return Promise.resolve({
        events: activeFixtureEvents, eventEpoch, nextBefore: 0, hasMoreOlder: false, cacheComplete: true,
      });
    }
    if (resolvedPagination && before !== undefined) {
      const pageSize = eventHeavyOpening ? 200 : 8;
      const pageStart = Math.max(0, before - 1 - pageSize);
      const events = activeFixtureEvents.slice(pageStart, before - 1);
      if (liveDuringPagination && tailRequestCount === 2) {
        window.setTimeout(() => fixtureSocket?.onmessage?.({ data: JSON.stringify({
          type: "session_event",
          event: {
            id: 81,
            sessionId: SESSION_ID,
            seq: 81,
            ts: 81,
            payload: {
              kind: "agent_message",
              text: `live answer ${"arriving while older activity loads ".repeat(5)}`,
              final: true,
            },
          },
        } satisfies ControlPlaneToUi) }), 30);
      }
      return new Promise((resolve) => window.setTimeout(() => resolve({
        events,
        eventEpoch,
        nextBefore: events[0]?.seq ?? 0,
        hasMoreOlder: pageStart > 0,
        cacheComplete: true,
      }), paginationDelay));
    }
    if ((!pagination && !resolvedPagination) || before !== undefined) return new Promise<never>(() => {});
    const openingWindow = activeFixtureEvents.slice(-24);
    const boundedOpeningWindow = eventHeavyOpening ? activeFixtureEvents.slice(-200) : openingWindow;
    return Promise.resolve({
      events: boundedOpeningWindow, eventEpoch, nextBefore: boundedOpeningWindow[0]?.seq ?? 0,
      hasMoreOlder: true, turnAligned: eventHeavyOpening ? false : true, cacheComplete: true,
    });
  },
} as unknown as ApiClient;

const payloads: SessionEvent["payload"][] = [];
for (let turn = 0; turn < 4; turn += 1) {
  payloads.push({ kind: "user_message", text: `Question ${turn + 1}: summarise the usage overhaul and its remaining risks.`, images: [] });
  payloads.push({ kind: "agent_message", text: `Answer ${turn + 1}: the ledger prices at ingestion and the view reads the buckets. ${"Detail. ".repeat(turn + 2)}`, final: true });
  payloads.push({
    kind: "token_usage",
    inputTokens: 2_400 + turn * 900,
    cachedInputTokens: 38_000 + turn * 4_000,
    cacheCreationInputTokens: 1_200,
    outputTokens: 640 + turn * 120,
    ...(turn === 2 ? {} : { costUsd: 0.18 + turn * 0.07 }),
    durationMs: 12_300 + turn * 4_000,
    model: driverName === "claude-code" ? "claude-fable-5-1" : "gpt-5.5-codex",
  });
}
if (params.has("lease-legacy-error")) payloads.push({ kind: "error", message: params.get("lease-legacy-error")! });
const fixtureEvents: SessionEvent[] = payloads.map((payload, index) => ({
  id: index + 1,
  sessionId: SESSION_ID,
  seq: index + 1,
  ts: index + 1,
  payload,
}));

const eventHeavyPayloads: SessionEvent["payload"][] = [];
for (let turn = 0; turn < 110; turn += 1) {
  eventHeavyPayloads.push(
    { kind: "user_message", text: `earlier question ${turn + 1}`, images: [] },
    { kind: "agent_message", text: `earlier complete answer ${turn + 1}`, final: true },
  );
}
eventHeavyPayloads.push({
  kind: "user_message",
  text: "Explain the bounded opening-window behavior.",
  images: [],
});
for (let chunk = 0; chunk < 240; chunk += 1) {
  eventHeavyPayloads.push({
    kind: "agent_message",
    text: "x ",
    final: chunk === 239,
  });
}
const eventHeavyFixtureEvents: SessionEvent[] = eventHeavyPayloads.map((payload, index) => ({
  id: index + 1,
  sessionId: SESSION_ID,
  seq: index + 1,
  ts: index + 1,
  payload,
}));
const activeFixtureEvents = eventHeavyOpening ? eventHeavyFixtureEvents : fixtureEvents;

function EventSeeder() {
  const ready = useStoreSelector((state) => state.sessions.has(SESSION_ID));
  const { dispatch } = useStoreActions();
  React.useEffect(() => {
    if (!ready) return;
    for (const event of activeFixtureEvents) {
      dispatch({ type: "msg", msg: { type: "session_event", event } });
    }
  }, [dispatch, ready]);
  return null;
}

const rightPanel = {
  open: false,
  mode: "launcher" as const,
  width: 360,
  dragging: false,
  subagentTarget: null,
  toggle() {},
  openMode() {},
  show() {},
  setMode() {},
  setWidth() {},
  expanded: false,
  setExpanded() {},
  setDragging() {},
  close() {},
  selectSubagent() {},
  showSubagent() {},
  consumeSubagentFocusRequest() {},
};

/**
 * `?shell=1` puts the frame in the shell's main column, beside a rail-wide column, and `&banner=1`
 * adds the offline page banner above it, so the session strip's popovers can be held to their
 * triggers when `.main` is their containing block (#2105).
 */
const inShell = params.get("shell") === "1";
const withBanner = params.get("banner") === "1";

const frame = (
  /* The frame stands in for the pane an inbox splitter produces: fixed height, clipped. */
  <div
    id="frame"
    style={{ height: frameHeight, width: frameWidth, display: "flex", flexDirection: "column", overflow: "hidden" }}
  >
    <SessionDetail
      sessionId={SESSION_ID}
      mode={mode}
      rightPanel={rightPanel}
      onOpenTerminal={() => {}}
      pinnedSummary={staticPinnedSummary(pinnedOpen)}
      composerDraftLoader={async () => ({
        text: composerDraftText,
        images: composerDraftImages,
        updatedAt: 1,
      })}
    />
  </div>
);

createRoot(document.getElementById("root")!).render(
  <ApiProvider client={client}>
    <StoreProvider connection={connection} navigation={navigation}>
      <FeedbackProvider>
      <DictationNotices />
      <EventSeeder />
      {inShell ? (
        <div className="app">
          <nav className="app-rail" aria-label="Primary Navigation" />
          <main className="main">
            {withBanner && <PairingBanner conn="unauthorized" nativePairingFailure={null} />}
            {frame}
          </main>
        </div>
      ) : frame}
      </FeedbackProvider>
    </StoreProvider>
  </ApiProvider>,
);
