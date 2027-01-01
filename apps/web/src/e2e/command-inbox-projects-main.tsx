import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  CONTROL_PLANE_SERVICE,
  PERSONAL_ORGANIZATION_ID,
  PROTOCOL_VERSION,
  buildConversationHandoff,
  inPlaceHandoffTurns,
  launchModelChoice,
  removePendingRequest,
  type AccessScopeChangePreview,
  type AgentCapabilities,
  type AgentSlashCommand,
  type OrchestratorCampaignStatus,
  type CreateSessionRequest,
  type CreateWorkspaceReferenceRequest,
  type ControlPlaneToUi,
  type DescendantRequestView,
  type TeamView,
  type GitDiffScope,
  type GitStatusInfo,
  type GitSummaryInfo,
  type InvokeSessionCommandRequest,
  type PromptImageInput,
  type ProjectLocationView,
  type ProjectView,
  type ProviderAccountDefinition,
  type ProviderLoginView,
  type ResourceOwner,
  type ResourceScope,
  type RunnerView,
  type SessionConfig,
  type SessionProviderAccountOption,
  type SessionProviderAccountOptionsResponse,
  type SessionProviderAccountUnavailable,
  type SessionCommandInvocationView,
  type SessionCapabilityOverlay,
  type SessionEvent,
  type SessionReminderView,
  type SessionView,
  type ShellView,
  type SteerDisposition,
  type SteerRequest,
  type SteerResultReason,
  type SteeringAttemptView,
  type UiSnapshotMessage,
  type WorktreeSetupConfigStatus,
  type UiToControlPlane,
  type WorkspaceReference,
} from "@wollipog/protocol";
import type { ProviderComposerCommand } from "../composer-commands.js";
import { loadComposerDraft, saveComposerDraft, type ComposerDraft } from "../composer-drafts.js";
import {
  queuedEditRecoveryAccountKey,
  saveDurableQueuedEditRecovery,
  type QueuedPromptEditRecovery,
} from "../queued-edit-recovery.js";
import { scopeAudienceContainedForIdentity } from "../access-scopes.js";
import { fixturePolicies, updateMachines } from "./update-machines.js";
import { api, ApiError, type ApiClient } from "../api.js";
import { heldHandoff, heldQuestion } from "./question-classification-fixture.js";
import { ApiProvider } from "../api-context.js";
import { FeedbackProvider, useFeedback, type ToastOptions } from "../components/FeedbackProvider.js";
import { CommandLineIcon, InfoIcon, PanelRightIcon } from "../components/Icons.js";
import { InboxView } from "../components/InboxView.js";
import { NewSessionDialog, type NewSessionPreset } from "../components/NewSessionDialog.js";
import { ProjectsView } from "../components/ProjectsView.js";
import { SessionDetail } from "../components/SessionDetail.js";
import { ShellDock } from "../components/ShellDock.js";
import { SessionTerminalsProvider } from "../session-terminals.js";
import { useRightPanelState } from "../components/RightPanel.js";
import { useIsMobile } from "../components/useIsMobile.js";
import { Header, Shell } from "../App.js";
import { sessionDisplayTitle } from "../session-title.js";
import { ThemeProvider } from "../components/ThemeProvider.js";
import { InstanceScopeProvider } from "../instance-scope.js";
import { browserInstanceManager, InstancesContextProvider } from "../instances-context.js";
import { viewFromPath, viewPath, type ViewNavigation } from "../navigation.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { useNewSessionShortcut } from "../useNewSessionShortcut.js";
import { DEVICE_TOKEN_CHANGED_EVENT, deviceToken } from "../device-token.js";
import { adoptManagedDesktopPairing } from "../desktop-local-pairing.js";
import "../styles.css";
import { staticPinnedSummary } from "../components/pinned-summary-state.js";
import { DIFF_SECTIONS_STATUS_FILES, diffSectionsDiff } from "./diff-sections-fixture.js";
import { checkoutFindings, inMemoryReviewFindings } from "./review-findings-fixture.js";
import { SIDE_CHAT_STATES, installSideChatFixture, type SideChatFixtureState } from "./side-chat-fixture.js";
import { installInboxTriageFixture } from "./inbox-triage-fixture.js";
import type { ArtifactView } from "@wollipog/protocol";

const FIXTURE_QUERY = new URLSearchParams(window.location.search);
const SESSION_SUMMARIES = FIXTURE_QUERY.get("sessionSummaries") === "1";
let sessionDetailLookups = 0;
const SCENARIO = FIXTURE_QUERY.get("scenario");
// Reader restoration exercises the current protocol; unrelated fixtures retain legacy delivery.
const SYNTHETIC_HISTORY_GAP = SCENARIO === "paused-history-gap";
const READER_RECOVERY_SCENARIO = SCENARIO === "scroll-restore" || SYNTHETIC_HISTORY_GAP;
const TARGETED_READER_STREAMS = READER_RECOVERY_SCENARIO;
/** Scenarios that show the Pinned Summary open without the app shell's toggle. */
const STATIC_SUMMARY_OPEN = SCENARIO === "git-visibility" || SCENARIO === "worktree-identity" ||
  SCENARIO === "unsafe-worktree-pr";
const REVIEW_READY = FIXTURE_QUERY.get("reviewReady") === "1";
/** Alpha's Review holds the file-section fixture's uncommitted changes (#2848). */
const REVIEW_DIFF = FIXTURE_QUERY.get("reviewDiff") === "1";
/** With `reviewDiff=1`, findings are held in memory, seeded with an open and a resolved one (#2851). */
const REVIEW_FINDINGS = FIXTURE_QUERY.get("findings") === "1";
const INCLUDE_SESSION_SHELL = FIXTURE_QUERY.get("sessionShell") === "1";
/** `terminalShells=N` (#2866): every session has N running shells, Shell 1 with a test run's output. */
const TERMINAL_SHELLS = Number(FIXTURE_QUERY.get("terminalShells") ?? 0);
const TERMINAL_SHELL_OUTPUT = [
  "dev@build-box:~/alpha$ pnpm test",
  "> alpha@1.4.0 test",
  "",
  ...Array.from({ length: 24 }, (_, index) => ` ✓ src/checkout/step-${index + 1}.test.ts (4 checks) ${10 + index}ms`),
  "",
  " 24 files passed, 96 checks",
  "dev@build-box:~/alpha$ ",
].join("\r\n");
/** A running shell of the fixture's registry: Shell 1 holds the test run's output. */
function fixtureShell(sessionId: string, index: number): ShellView {
  return {
    shellId: `shell-${index}`,
    sessionId,
    name: `Shell ${index}`,
    createdAt: index,
    pty: true,
    kind: "shell",
    status: "running",
    outputStartSeq: 0,
    outputEndSeq: index === 1 && TERMINAL_SHELLS > 0 ? 1 : 0,
    outputTruncated: false,
  };
}
/** Each session's shell registry, which New Shell and a tab's Close change (#2868). */
const fixtureShellRegistry = new Map<string, ShellView[]>();
function fixtureShells(sessionId: string): ShellView[] {
  let shells = fixtureShellRegistry.get(sessionId);
  if (!shells) {
    shells = TERMINAL_SHELLS > 0
      ? Array.from({ length: TERMINAL_SHELLS }, (_, index) => fixtureShell(sessionId, index + 1))
      : lastCreateSessionRequest?.launchSurface === "native_tui"
      ? [{ ...fixtureShell(sessionId, 1), shellId: `agent-tui-${sessionId}`, name: "Agent TUI", kind: "agent_tui" }]
      : [];
    fixtureShellRegistry.set(sessionId, shells);
  }
  return shells;
}
/**
 * What the shell API was asked (#2868, #2869): each terminal size reported, what was typed, opens and
 * closes, and each shell whose history was read.
 */
const shellCalls = {
  resizes: [] as Array<{ shellId: string; cols: number; rows: number }>,
  input: [] as Array<{ shellId: string; data: string }>,
  opens: 0,
  closes: [] as string[],
  histories: [] as string[],
};
const shellOutputSeq = new Map<string, number>();
const LEGACY_WORKSPACES = FIXTURE_QUERY.get("legacyWorkspaces") === "1";
/** `scenario=session-tools` (#2844): Alpha's three background jobs, one still running. */
const SESSION_TOOLS = SCENARIO === "session-tools";
const SESSION_TOOLS_JOBS = [0, 1, 2].map((index) => ({
  id: `session-tools-job-${index}`, parentTurnId: "turn-1", launchType: "shell" as const,
  // Recent, so the running one is not yet past the stall bound.
  registeredAt: Date.now() - (index + 1) * 60_000, lastObservedAt: Date.now(), sourcePresent: index === 0,
  ...(index === 0 ? {} : { terminalStatus: "completed" as const, terminalObservedAt: Date.now() - 30_000 }),
}));
const UNFILED_WORKSPACE = FIXTURE_QUERY.get("unfiledWorkspace") === "1";
const LONG_AGENT = FIXTURE_QUERY.get("longAgent") === "1";
/** A wide list's rows (#2218): one row per kind of status, a snoozed row and a markdown preview. */
const ROW_COLUMNS = SCENARIO === "row-columns";
const SESSION_REMINDERS = FIXTURE_QUERY.get("reminders") === "1" || ROW_COLUMNS;
/** The runner's agent is an ACP agent that can sign out (Sign Out of Agent, #2162). */
const ACP_LOGOUT = FIXTURE_QUERY.get("acpLogout") === "1";
/** `?machineName=<name>` names the fixture runner; `?remoteMachine=1` reaches it over SSH (#2277). */
const MACHINE_NAME = FIXTURE_QUERY.get("machineName");
const REMOTE_MACHINE = FIXTURE_QUERY.get("remoteMachine") === "1";
/** `?createError=kept` fails New Session's request after the session was kept (#2952). */
const CREATE_ERROR = FIXTURE_QUERY.get("createError");
/** `?offlineMachine=1` adds an offline second machine, Build Server 02, for its locations (#2952). */
const OFFLINE_MACHINE = FIXTURE_QUERY.get("offlineMachine") === "1";
const HISTORY_PAGE_DELAY_MS = Number(FIXTURE_QUERY.get("historyDelay") ?? 25);
/**
 * A routed session that is not in the snapshot is looked up by id (#2202). `?lookup=pending` never
 * answers, so the page stays Loading; `?lookup=error` fails the first lookup with a transport error,
 * and Retry then reaches the fixture as usual.
 */
const SESSION_LOOKUP_MODE = FIXTURE_QUERY.get("lookup");
let sessionLookupFailed = false;
/** `?pairingRequired=1` closes every socket as unpaired (1008), so the shell shows its pairing banner,
 * until Pair This Device stores `PAIRING_ACCEPTED_CODE`, which the fixture accepts (#3005). */
const PAIRING_REQUIRED = FIXTURE_QUERY.get("pairingRequired") === "1";
const PAIRING_ACCEPTED_CODE = "e2eAcceptedPairingCode0123456789";
/** `?managedPairingFailure=1` is the desktop app that couldn't read its saved pairing: its banner offers
 * Retry Pairing, which here finds another Wollipog on the port, as a browser build's adoption does. */
if (FIXTURE_QUERY.get("managedPairingFailure") === "1") {
  void adoptManagedDesktopPairing({
    isTauri: () => true,
    invoke: async () => { throw new Error("The saved pairing file could not be read."); },
  }).catch(() => {});
}
/** `?unarchiveRestart=1` advertises the control plane's one preflighted Unarchive and Restart. */
const UNARCHIVE_RESTART = FIXTURE_QUERY.get("unarchiveRestart") === "1";
/** `?archiveStop=failed` or `?archiveStop=pending`: every archive reports its sessions' stops as
 * failed or still running, as the control plane does for Archive and Stop (#2333). */
const ARCHIVE_STOP_STATUS = FIXTURE_QUERY.get("archiveStop") === "failed" ? "stop_failed" as const
  : FIXTURE_QUERY.get("archiveStop") === "pending" ? "stop_pending" as const
    : undefined;
/**
 * The Projects page's frame (#2957). `?projects=nine` is nine projects, one hidden; `many` is forty,
 * whose Alpha has enough locations that its detail is taller than any viewport; `empty` has none;
 * `unsupported` is a control plane without projects; `loading` never delivers the snapshot. The
 * nine and the forty spread their locations over an online and an offline machine. For the Projects
 * Overview (#2958), `attention` is the nine with a second Docs Site, `healthy` only the six that can
 * start sessions, and `two` the first two of those.
 */
const SHELL_PROJECTS_MODE = FIXTURE_QUERY.get("projects");
const STORAGE_KEY = `wollipog.e2e.project-inbox-model${SCENARIO ? `.${SCENARIO}` : ""}${SHELL_PROJECTS_MODE ? `.projects-${SHELL_PROJECTS_MODE}` : ""}`;
/** The `switch-account` scenario's machine (#2149): `default`, `removed` (the session's account was
 * removed from the machine), `none` (no other account), `auth` (blocked on authentication) or
 * `reasons` (the endpoint lists an exhausted and an unknown-usage account with its reasons, #2276). */
const SWITCH_ACCOUNTS = SCENARIO === "switch-account" ? FIXTURE_QUERY.get("accounts") ?? "default" : null;
/** `?listNotices=` (#2221): what the Sessions list's notice slot holds, comma-separated. `sign-in` is a
 * pending device-code sign-in on the fixture machine, `two-sign-ins` adds a second on it, `code` is a
 * sign-in that expects a pasted authorization code, `failed` a failed one; `skills` lists two
 * recommended built-in skills; `setup` gives the preview-bar scenario's Alpha Project a setup
 * suggestion. */
const LIST_NOTICES = new Set((FIXTURE_QUERY.get("listNotices") ?? "").split(",").filter(Boolean));

interface FixtureModel {
  projects: ProjectView[];
  sessions: SessionView[];
}

interface SteeringFixtureResult {
  state: SteerDisposition;
  reason?: SteerResultReason;
  emitCanonicalEvent?: boolean;
}

interface PromptFixtureRequest {
  sessionId: string;
  text: string;
  images: PromptImageInput[];
  config?: SessionConfig;
  slashCommand?: string;
  reviewedResultRevision?: string;
}

interface SessionCommandFixtureRequest {
  sessionId: string;
  request: InvokeSessionCommandRequest;
}

function project(id: string, name: string, options: Partial<ProjectView> = {}): ProjectView {
  return {
    id,
    name,
    hidden: false,
    audience: "organization",
    locations: [],
    activeSessionCount: 0,
    unarchivedSessionCount: 0,
    totalSessionCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...options,
  };
}

function session(id: string, title: string, projectId: string | null, workspaceId: string): SessionView {
  return {
    id,
    runnerId: "runner-1",
    workspaceId,
    workspaceName: workspaceId,
    projectId,
    projectLocationId: projectId ? `location-${projectId}` : null,
    audience: "organization",
    agentId: "codex",
    agentName: "Codex",
    title,
    status: "idle",
    column: "review",
    useWorktree: false,
    worktreePath: null,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastEventAt: 1,
    eventEpoch: 0,
    messageCount: 1,
    preview: `${title} preview`,
    pendingApproval: null,
    driver: "codex-app-server",
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
  };
}

function initialModel(): FixtureModel {
  const location = {
    id: "location-alpha",
    projectId: "alpha",
    runnerId: "runner-1",
    workspaceId: "alpha-workspace",
    name: "Alpha",
    path: "/repos/alpha",
    source: "managed" as const,
    availability: "available" as const,
    isDefault: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const initial = {
    projects: [
      project("alpha", "Alpha", { locations: [location], unarchivedSessionCount: 1, totalSessionCount: 1 }),
      project("gamma", "Gamma"),
      project("secret", "Secret", { hidden: true, unarchivedSessionCount: 1, totalSessionCount: 1 }),
    ],
    sessions: [
      session("session-alpha", "Alpha Session", "alpha", "alpha-workspace"),
      session("session-secret", "Secret Session", "secret", "secret-workspace"),
      session("session-no-project", "No Project Session", null, "loose-workspace"),
    ],
  };
  const suggestion = FIXTURE_QUERY.get("suggestion");
  if (SCENARIO === "capacity-wait") {
    const queued = initial.sessions[0]!;
    queued.status = "queued";
    queued.capacityWait = {
      kind: "runner_capacity", description: "Runner Capacity is 4 of 4 units used", waitId: "wait-alpha",
      usedUnits: 4, limitUnits: 4, requiredUnits: 1,
    };
  }
  if (suggestion) initial.sessions[0]!.promptSuggestion = { id: "turn-1", text: suggestion };
  if (SCENARIO === "former-comparison-member") {
    initial.sessions[0]!.title = "Retry Audit";
  }
  if (SCENARIO === "closure-reports") {
    initial.sessions = [session("session-alpha", "Review Campaign Delivery", "alpha", "alpha-workspace")];
    const now = Date.now();
    Object.assign(initial.sessions[0]!, { role: "orchestrator", status: "failed", createdAt: now - 600_000, updatedAt: now - 60_000, lastEventAt: now - 60_000 });
  }
  if (SCENARIO === "question-classification") {
    const child = initial.sessions[0]!;
    const handoff = FIXTURE_QUERY.has("handoff");
    child.title = handoff ? "Rollout Documentation Campaign" : "Provider Configuration";
    if (handoff) child.role = "orchestrator";
    child.status = "input_required";
    child.createdAt = child.updatedAt = child.lastEventAt = Date.now() - 120_000;
    child.pendingApproval = handoff ? heldHandoff(FIXTURE_QUERY.has("handoffStress") ? 8 : 1) : heldQuestion();
    initial.sessions = [child];
  }
  if (SCENARIO === "scope-decisions") {
    const root = session("session-alpha", "Review Campaign Scope", "alpha", "alpha-workspace");
    const now = Date.now();
    Object.assign(root, { status: "input_required", role: "orchestrator", createdAt: now - 600_000, updatedAt: now - 60_000, lastEventAt: now - 60_000 });
    root.pendingApproval = {
      requestId: "scope-review", occurrenceId: "scope-review", kind: "workflow_decision", title: "Campaign Scope Approval",
      scopeDecisionDetails: [
        { occurrenceId: "workflow_merge_4481", category: "pr_merge", resource: "picoduck/wollipog#4481 at ce64f53", approval: "orchestrator", armed: true,
          ...(FIXTURE_QUERY.has("settled") ? { settledOutcome: "consumed" as const } : {}) },
        { occurrenceId: "workflow_publish_retry", category: "follow_up_issue_publication", resource: "picoduck/wollipog: Preserve Merge Approval History", approval: "pending", armed: false },
      ],
      options: [{ optionId: "approve", name: "Approve Scope", kind: "allow_once" }, { optionId: "deny", name: "Deny Scope", kind: "reject_once" }],
      workflowDecision: { requestId: "scope-review", occurrenceId: "scope-review", sessionId: root.id, controllingSessionId: root.id,
        category: "campaign_issue_scope", resourceKey: "scope", resourceDigest: "a".repeat(64), policyRevision: 4, authority: "human", status: "pending", createdAt: now - 60_000,
        resourceSnapshot: { category: "campaign_issue_scope", repository: "picoduck/wollipog", expectedRevision: 3, before: [4540], additions: [4547], removals: [],
          explanation: "Add the related approval history work.", affectedAssignments: [], activeChildren: [], affectedDecisions: ["workflow_merge_4481", "workflow_publish_retry"] } },
    };
    initial.sessions = [root];
  }
  if (SCENARIO === "human-follow-up") {
    const base = Date.now() - 3000;
    const make = (id: string, title: string, status: SessionView["status"], at: number) => ({
      ...session(id, title, "alpha", "alpha-workspace"), status, createdAt: base, updatedAt: base + at, lastEventAt: base + at,
      attention: { version: 1 as const, meaningfulAt: base + at, humanActions: [], result: null,
        acknowledgedRevision: null } as NonNullable<SessionView["attention"]>,
    });
    const input = make("session-input", "Choose the Release Target", "running", 500);
    input.pendingApproval = { requestId: "environment", title: "Which environment?", kind: "question", options: [],
      questions: [{ id: "environment", question: "Which environment?", options: [{ label: "Staging" }, { label: "Production" }] }] };
    input.attention.humanActions = [{ requestId: "environment", rank: 3, requestedAt: base + 500 }];
    // A result is ready for review only once its session has stopped working (#3074).
    const review = make("session-review", "Findings Ready for Assessment", "idle", 10);
    review.attention.result = { revision: "result-1", at: base + 10, owner: "human" };
    const work = make("session-working", "Investigating in the Background", "running", 2000);
    const quiet = make("session-quiet", "Previously Reviewed Explanation", "idle", 1000);
    quiet.attention.result = { revision: "quiet-1", at: base + 1000, owner: "human" };
    quiet.attention.acknowledgedRevision = "quiet-1";
    initial.sessions = [work, quiet, review, input];
    initial.projects[0]!.unarchivedSessionCount = 4;
    initial.projects[0]!.totalSessionCount = 4;
  }
  if (SCENARIO === "runner-recovery") {
    const root = session("session-recovery", "Orchestrator Recovery", "alpha", "alpha-workspace");
    root.role = "orchestrator";
    root.status = "input_required";
    root.fullControlCampaignStatus = "waiting_human";
    root.createdAt = root.updatedAt = root.lastEventAt = Date.now() - 60_000;
    root.pendingApproval = { requestId: "runner-recovery:fixture", kind: "runner_recovery",
      title: "Relaunch Orchestrator After Runner Restart",
      options: [{ optionId: "relaunch", name: "Relaunch Orchestrator", kind: "allow_once" }] };
    initial.sessions = [root];
  }
  if (SCENARIO === "campaign-complete") {
    // Three at-rest Orchestrator roots with the same unacknowledged result (#2940), shaped as the
    // list snapshot sends them: summaries carry no campaign projection, only a Full Control root's
    // server-derived `fullControlCampaignStatus`. Only the verified-complete one is informational.
    const base = Date.now() - 3000;
    const make = (id: string, title: string, at: number, fullControlCampaignStatus?: OrchestratorCampaignStatus) => ({
      ...session(id, title, "alpha", "alpha-workspace"), projection: "summary" as const, status: "idle" as const,
      role: "orchestrator" as const, createdAt: base, updatedAt: base + at, lastEventAt: base + at,
      attention: { version: 1 as const, meaningfulAt: base + at, humanActions: [],
        result: { revision: `${id}-result`, at: base + at, owner: "human" as const },
        acknowledgedRevision: null } as NonNullable<SessionView["attention"]>,
      ...(fullControlCampaignStatus ? { fullControlCampaignStatus } : {}),
    });
    // An active campaign's at-rest root continues automatically, so its intermediate result is
    // informational too (#2938); a blocked campaign keeps Ready for Review.
    initial.sessions = [
      make("session-complete", "Full Control Campaign Delivered", 300, "verified_complete"),
      make("session-active", "Full Control Campaign Continuing", 250, "active"),
      make("session-custom", "Custom Campaign Delivered", 200),
      make("session-blocked", "Full Control Campaign Blocked", 100, "blocked"),
    ];
    initial.projects[0]!.unarchivedSessionCount = 4;
    initial.projects[0]!.totalSessionCount = 4;
  }
  if (SCENARIO === "campaign-activity") {
    // Four at-rest Full Control roots (#4146), as summaries: one waiting on a merge queue with a wake
    // registered, one delivered with a merged branch still on the remote, one delivered with nothing
    // owed, and one idle with an unmerged pull request and nothing scheduled. `legacy=1` sends what a
    // control plane before v297 reported for the same facts.
    const legacy = FIXTURE_QUERY.get("legacy") === "1";
    const base = Date.now() - 3000;
    const make = (id: string, title: string, at: number, current: OrchestratorCampaignStatus, older: OrchestratorCampaignStatus) => ({
      ...session(id, title, "alpha", "alpha-workspace"), projection: "summary" as const, status: "idle" as const,
      role: "orchestrator" as const, createdAt: base, updatedAt: base + at, lastEventAt: base + at,
      attention: { version: 1 as const, meaningfulAt: base + at, humanActions: [],
        result: { revision: `${id}-result`, at: base + at, owner: "human" as const },
        acknowledgedRevision: null } as NonNullable<SessionView["attention"]>,
      fullControlCampaignStatus: legacy ? older : current,
    });
    initial.sessions = [
      make("session-queue", "Waiting on the Merge Queue", 400, "active", "active"),
      make("session-cleanup", "Delivered, Merged Branch Left", 300, "complete_needs_cleanup", "active"),
      make("session-complete", "Delivered, Nothing Owed", 200, "verified_complete", "verified_complete"),
      make("session-stuck", "Unmerged Pull Request, Nothing Running", 100, "stuck", "blocked"),
    ];
    initial.projects[0]!.unarchivedSessionCount = 4;
    initial.projects[0]!.totalSessionCount = 4;
  }
  if (SCENARIO === "inbox-live-scroll") {
    initial.sessions = Array.from({ length: 36 }, (_, index) => {
      const value = session(
        `session-overflow-${index}`,
        `Overflow Session ${String(index + 1).padStart(2, "0")}`,
        "alpha",
        "alpha-workspace",
      );
      Object.assign(value, {
        status: index < 4 ? "running" : "idle",
        activeTurnId: index < 4 ? `turn-overflow-${index}` : null,
        updatedAt: 100 - index,
        lastEventAt: 100 - index,
        attention: { version: 1, meaningfulAt: 100 - index, humanActions: [], result: null,
          acknowledgedRevision: null },
        preview: index < 4 ? `Running activity ${index + 1}` : `Waiting session ${index + 1}`,
      });
      return value;
    });
    initial.projects[0]!.unarchivedSessionCount = initial.sessions.length;
    initial.projects[0]!.totalSessionCount = initial.sessions.length;
  }
  if (SCENARIO === "merge-queue") {
    // #604: a queued pull request, one GitHub removed from the queue, and an ordinary open one.
    const row = (id: string, number: number, mergeQueue?: unknown): Partial<SessionView> => ({
      useWorktree: true,
      worktreePath: `/repos/alpha/.agent-worktrees/${id}`,
      worktrees: [{
        id: `wt-${id}`, path: `/repos/alpha/.agent-worktrees/${id}`, branch: `fix/issue-${number}`, baseRef: "origin/main",
        source: "created",
        pullRequest: { url: `https://github.com/picoduck/wollipog/pull/${number}`, state: "open", provider: "github",
          kind: "pull_request", ...(mergeQueue ? { mergeQueue } : {}) },
      }] as SessionView["worktrees"],
    });
    const rows: Array<[string, string, Partial<SessionView>]> = [
      ["session-queued", "Speed Up Checkout", row("queued", 4601, {
        enabled: true, removal: null, entry: { state: "awaiting_checks", position: 2, enqueuedAt: 1_794_800_000_000, groupChecks: "pending" },
      })],
      ["session-removed", "Retry Flaky Uploads", row("removed", 4602, {
        enabled: true, entry: null, removal: { reason: "failed_checks", removedAt: 1_794_800_000_000 },
      })],
      ["session-open", "Tidy Settings Copy", row("open", 4603)],
    ];
    // Idle for a while, as a queued pull request's session usually is: "25m ago", no activity strip.
    const recent = Date.now() - 25 * 60_000;
    initial.sessions = rows.map(([id, title, extra], index) => Object.assign(session(id, title, "alpha", "alpha-workspace"), {
      status: "idle", updatedAt: recent - index, lastEventAt: recent - index,
      attention: { version: 1, meaningfulAt: recent - index, humanActions: [], result: null, acknowledgedRevision: null },
      ...extra,
    }));
    initial.projects[0]!.unarchivedSessionCount = initial.sessions.length;
    initial.projects[0]!.totalSessionCount = initial.sessions.length;
  }
  if (SCENARIO === "inbox-row-layout") {
    // The shapes #664 has to survive at once: a title long enough to fill any viewport, a branch
    // name long enough to fill the third line on its own, a default base ref that must stay hidden,
    // a non-default one that must show, and rows with no worktree at all that stay two lines.
    const rows: Array<[string, string, Partial<SessionView>]> = [
      ["session-long-branch", "Restructure Inbox Rows so the Title Fades and the Activity Strip Is Always Visible", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/long",
        worktrees: [{
          id: "wt-long",
          path: "/repos/alpha/.agent-worktrees/long",
          branch: "fix/issue-664-restructure-inbox-rows-so-the-activity-strip-is-always-visible",
          baseRef: "origin/main",
          source: "created",
          pullRequest: { url: "https://github.com/picoduck/wollipog/pull/664", state: "open" },
        }],
      }],
      ["session-stacked-base", "Short Title", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/stacked",
        worktrees: [{
          id: "wt-stacked",
          path: "/repos/alpha/.agent-worktrees/stacked",
          branch: "fix/issue-664-follow-up",
          baseRef: "fix/issue-664-restructure-inbox-rows-so-the-activity-strip-is-always-visible",
          source: "created",
          pullRequest: { url: "https://github.com/picoduck/wollipog/pull/665", state: "merged" },
        }],
      }],
      // Session titles are derived from the opening prompt, so they get long. This one is long
      // enough to clip at 1400px, which is where the strip used to look safe.
      // Line three's own version of the #664 failure: if anything on it refuses to shrink, the
      // branch collapses before it yields and the PR pill is pushed past the line's clip.
      ["session-long-base", "Stacked on a Long Base", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/long-base",
        worktrees: [{
          id: "wt-long-base",
          path: "/repos/alpha/.agent-worktrees/long-base",
          branch: "fix/issue-664-restructure-inbox-rows-so-the-activity-strip-is-always-visible",
          baseRef: "release/2027-q1-hardening-of-the-inbox-virtualisation-and-activity-strip-measurement-path",
          source: "created",
          pullRequest: { url: "https://github.com/picoduck/wollipog/pull/666", state: "closed" },
        }],
      }],
      // #679: this repository's default is `develop`, so an explicit `origin/main` base is a
      // deliberate choice the row has to keep. Before the default branch was carried, the name
      // heuristic suppressed it.
      ["session-nondefault-repo", "Branched From Main in a Develop-Default Repository", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/develop-default",
        worktrees: [{
          id: "wt-develop-default",
          path: "/repos/alpha/.agent-worktrees/develop-default",
          branch: "fix/issue-679-default-branch",
          baseRef: "origin/main",
          defaultBranch: "develop",
          source: "created",
        }],
      }],
      ["session-default-repo", "Branched From the Default of a Develop-Default Repository", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/develop-base",
        worktrees: [{
          id: "wt-develop-base",
          path: "/repos/alpha/.agent-worktrees/develop-base",
          branch: "fix/issue-679-follow-up",
          baseRef: "origin/develop",
          defaultBranch: "develop",
          source: "created",
        }],
      }],
      ["session-no-worktree", "A Session With No Worktree Whose Title Was Derived From a Long Opening Prompt and Therefore Runs Well Past the Width of Any Viewport the Inbox Is Ever Rendered At, Including the Widest Desktop Layout", {
        // #4076: an Orchestrator's type mark leads the longest title. (A review lists only under its
        // requester, so this flat scenario cannot carry one.)
        role: "orchestrator",
      }],
      ["session-plain", "Plain", {}],
      // #782: line three is unconditional, so the scenario has to carry every combination of branch
      // state and background work — that product is exactly what used to make cards two, three, or
      // four lines tall. Appended, so the indices the #664 and #679 assertions use are untouched.
      ["session-no-branch-waiting", "No Branch, Waiting on an External Job", {
        backgroundWorkState: "running",
      }],
      ["session-branch-waiting", "A Long Branch and a Badge on the Same Line", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/waiting",
        worktrees: [{
          id: "wt-waiting",
          path: "/repos/alpha/.agent-worktrees/waiting",
          branch: "fix/issue-782-keep-every-session-card-at-three-rows-and-always-show-git-branch-state",
          baseRef: "release/2027-q1-hardening-of-the-inbox-virtualisation-and-activity-strip-measurement-path",
          source: "created",
          pullRequest: { url: "https://github.com/picoduck/wollipog/pull/782", state: "open" },
        }],
        backgroundWorkState: "running",
      }],
      // An active worktree the inventory never described: honest "Branch Unavailable", not "No Branch".
      ["session-branch-unknown", "Worktree Held, Branch Never Reported", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/unreported",
        backgroundWorkState: "continuation_pending",
      }],
      ["session-orphaned", "Orphaned Background Work Beside a Branch", {
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/orphaned",
        worktrees: [{
          id: "wt-orphaned",
          path: "/repos/alpha/.agent-worktrees/orphaned",
          branch: "fix/issue-782-orphaned",
          source: "created",
        }],
        backgroundWorkState: "orphaned",
      }],
    ];
    initial.sessions = rows.map(([id, title, extra], index) => {
      const value = session(id, title, "alpha", "alpha-workspace");
      Object.assign(value, {
        status: "running",
        activeTurnId: `turn-${id}`,
        updatedAt: 100 - index,
        lastEventAt: 100 - index,
        ...extra,
      });
      return value;
    });
    initial.projects[0]!.unarchivedSessionCount = initial.sessions.length;
    initial.projects[0]!.totalSessionCount = initial.sessions.length;
  }
  if (SCENARIO === "preview-bar") {
    // The preview's detail bar (#2210): a blocked session with three permission requests and
    // background work, a running one, an idle one and one whose machine is offline.
    const permission = (requestId: string, title: string, input: string) => ({
      requestId,
      kind: "permission" as const,
      title,
      context: { toolName: "Bash", input },
      options: [
        { optionId: `${requestId}-allow`, name: "Allow Once", kind: "allow_once" as const },
        { optionId: `${requestId}-deny`, name: "Deny", kind: "reject_once" as const },
      ],
    });
    const longCommand = Array.from({ length: 60 }, (_, index) =>
      `echo "step ${index + 1}: migrate table ${index + 1} and verify its row count"`).join("\n");
    const rows: Array<[string, string, Partial<SessionView>]> = [
      ["session-blocked", "Migrate the Billing Tables to the New Schema and Verify Every Row Count", {
        status: "input_required",
        backgroundWorkState: "running",
        useWorktree: true,
        worktreePath: "/repos/alpha/.agent-worktrees/billing",
        worktrees: [{
          id: "wt-billing",
          path: "/repos/alpha/.agent-worktrees/billing",
          branch: "fix/billing-schema-migration",
          baseRef: "origin/main",
          source: "created",
          ...(LIST_NOTICES.has("setup") ? { setupConfig: { status: "absent" as const } } : {}),
        }],
        pendingApproval: {
          ...permission("request-migrate", "Run the Migration Script", longCommand),
          additionalRequests: [
            permission("request-vacuum", "Vacuum the Billing Database", "psql billing -c 'VACUUM FULL'"),
            permission("request-restart", "Restart the Billing Service", "systemctl restart billing"),
          ],
        },
      }],
      ["session-running", "Summarize the Release Notes", {
        status: "running",
        activeTurnId: "turn-session-running",
      }],
      ["session-idle", "Draft the Quarterly Report", {}],
      ["session-offline", "Profile the Nightly Build", {
        runnerId: "runner-2",
        status: "running",
        activeTurnId: "turn-session-offline",
      }],
    ];
    // `?fill=<n>` appends n idle sessions, so the stacked list has more rows than it shows (#2217).
    const fill = Math.max(0, Math.min(40, Number(FIXTURE_QUERY.get("fill") ?? 0) || 0));
    for (let index = 0; index < fill; index += 1) {
      rows.push([`session-fill-${index + 1}`, `Review Pull Request ${index + 1}`, {}]);
    }
    initial.sessions = rows.map(([id, title, extra], index) => {
      const value = session(id, title, "alpha", "alpha-workspace");
      // Recent, so no session reads as Stalled and the times are believable.
      const at = Date.now() - (index + 1) * 60_000;
      Object.assign(value, { createdAt: at - 3_600_000, updatedAt: at, lastEventAt: at, ...extra });
      return value;
    });
    initial.projects[0]!.unarchivedSessionCount = initial.sessions.length;
    initial.projects[0]!.totalSessionCount = initial.sessions.length;
  }
  if (ROW_COLUMNS) {
    const permission = (requestId: string, title: string) => ({
      requestId,
      kind: "permission" as const,
      title,
      context: { toolName: "Bash", input: "pnpm db:migrate" },
      options: [
        { optionId: `${requestId}-allow`, name: "Allow Once", kind: "allow_once" as const },
        { optionId: `${requestId}-deny`, name: "Deny", kind: "reject_once" as const },
      ],
    });
    const rows: Array<[string, string, Partial<SessionView>]> = [
      ["session-blocked", "Migrate the Billing Tables to the New Schema", {
        status: "input_required",
        preview: "I need to run the migration before I can verify the row counts.",
        pendingApproval: { ...permission("request-migrate", "Run the Migration Script"),
          additionalRequests: [permission("request-vacuum", "Vacuum the Billing Database")] },
      }],
      ["session-running", "Summarize the Release Notes", {
        status: "running",
        activeTurnId: "turn-session-running",
        preview: "Reading `CHANGELOG.md` and the merged pull requests since **v0.42**…",
      }],
      ["session-idle", "Draft the Quarterly Report", {
        preview: "## Done\n**All 42 tests pass.** I updated [the changelog](https://example.com/changelog) and `README.md`.",
      }],
      ["session-snoozed", "Review the Accessibility Audit", {
        preview: "The audit found three contrast issues; the fixes are in `styles.css`.",
      }],
      ["session-question", "Restructure the Sessions Rows So the Title, the Snippet and Every Trailing Column Line Up Down the List at Every Width the Layout Supports, From a Phone to a Wide Desktop Monitor", {
        status: "input_required",
        preview: "Two databases match the name.",
        pendingApproval: {
          requestId: "request-question", kind: "question", title: "Which Database Should the Migration Target?", options: [],
        },
      }],
      ["session-starting", "Profile the Nightly Build", { status: "starting", preview: null }],
      ["session-failed", "Upgrade the Build Toolchain", {
        status: "failed",
        preview: "The build failed: `tsc` reported 3 errors in `packages/protocol`.",
      }],
    ];
    const fill = Math.max(0, Math.min(40, Number(FIXTURE_QUERY.get("fill") ?? 0) || 0));
    for (let index = 0; index < fill; index += 1) {
      rows.push([`session-fill-${index + 1}`, `Review Pull Request ${index + 1}`, {}]);
    }
    initial.sessions = rows.map(([id, title, extra], index) => {
      const value = session(id, title, "alpha", "alpha-workspace");
      // Busy rows are recent, so none reads as Stalled; idle ones are older than the strip's ten
      // minutes of tool activity, so their activity cell is empty.
      const minutes = { "session-running": 1, "session-starting": 1, "session-blocked": 3, "session-question": 6 }[id]
        ?? 25 + index * 40;
      const at = Date.now() - minutes * 60_000;
      Object.assign(value, { createdAt: at - 3_600_000, updatedAt: at, lastEventAt: at, ...extra });
      return value;
    });
    initial.projects[0]!.unarchivedSessionCount = initial.sessions.length;
    initial.projects[0]!.totalSessionCount = initial.sessions.length;
  }
  if (SCENARIO === "imported-location") {
    Object.assign(initial.projects.find((candidate) => candidate.id === "gamma")!, { canManage: true });
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-no-project")!, {
      adopted: true,
      importLocationReady: true,
      status: "running",
      activeTurnId: "turn-imported",
      queued: [{ id: "prompt-next", text: "Continue" }],
      queueHeld: true,
    });
  }
  if (SCENARIO === "conversation-steering") {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      status: "running",
      activeTurnId: "turn-active",
      agentCapabilities: {
        models: [],
        effortLevels: [],
        slashCommands: [{ name: "review", source: "builtin", description: "Review the current changes" }],
        supportsImages: false,
        supportsApprovals: true,
        supportsSteering: true,
      },
    });
  }
  if (SCENARIO === "conversation-handoff") {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      status: FIXTURE_QUERY.has("busyTurn") ? "running" : FIXTURE_QUERY.has("interrupted") ? "stopped" : "idle",
      activeTurnId: FIXTURE_QUERY.has("busyTurn") ? "turn-running" : null,
      useWorktree: !FIXTURE_QUERY.has("inPlace"),
      worktreePath: FIXTURE_QUERY.has("inPlace") ? null : "/repos/alpha/checkpoint",
      // A deliberate non-default tier that the destination model below does not advertise, so the
      // dialog must say so rather than substitute a default.
      serviceTier: FIXTURE_QUERY.has("inPlace") ? "priority" : "flex",
      ...(FIXTURE_QUERY.has("managedLatest") ? { agentId: "claude", driver: "claude-code", serviceTier: undefined } : {}),
    });
  }
  if (SCENARIO === "edit-in-fork") {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      status: "idle", activeTurnId: null, useWorktree: true, worktreePath: "/repos/alpha/checkpoint",
    });
  }
  if (SCENARIO === "history-quarantine" || SCENARIO === "history-quarantine-handoff" ||
      SCENARIO === "session-notices") {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      status: "idle", activeTurnId: null, useWorktree: true, worktreePath: "/repos/alpha/checkpoint",
      model: "gpt-5", effort: "high",
      historyQuarantine: {
        reason: "oversized_tool_call", detectedAt: 1,
        recoveryTurn: 1, recovery: SCENARIO === "history-quarantine-handoff" ? "handoff" : "fork",
        ...(SCENARIO === "history-quarantine-handoff" ? {} : { retainedPrompt: true }),
      },
    });
  }
  if (SCENARIO === "location-switch-notice") {
    // An approved Location switch waiting for the turn to end, or one that didn't finish (#4138).
    const failed = FIXTURE_QUERY.get("state") === "failed";
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      status: failed ? "idle" : "running", activeTurnId: failed ? null : "turn-alpha",
      locationSwitch: {
        state: failed ? "failed" : "pending", repository: "acme/docs", workspaceId: "docs", locationName: "Docs Site", at: 5,
        ...(failed ? { reason: "the target worktree could not be prepared: branch fix/install-link is checked out in worktree " +
          "/home/dev/src/docs-install-link, which session s_docs_fix is using; continue the task in that session instead, so " +
          "the work and its pull request stay with it" } : {}),
      },
    });
  }
  if (SCENARIO === "session-notices") {
    // Three problem states at once (#1966): the slot shows the quarantine, the rest behind +2 More.
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      providerAccountId: "acct-personal",
      providerAccountLabel: "Personal",
      providerAccountSwitchFailure: {
        providerAccountId: "acct-work",
        providerAccountLabel: "work@example.com",
        reason: "the provider conversation cannot be resumed under another account",
        detectedAt: 2,
      },
      worktrees: [{
        id: "wt-checkpoint", path: "/repos/alpha/checkpoint", branch: "agent/alpha", baseRef: "origin/main",
        baseCommit: "a".repeat(40), source: "created",
        setup: {
          status: "failed", configHash: "b".repeat(64), attemptId: "attempt-1", environmentKeys: [], copies: [],
          steps: [{ name: "Install Dependencies", status: "failed", optional: false, startedAt: 1, durationMs: 902, error: "exited with 1" }],
          error: "Install Dependencies exited with 1",
        },
      }],
    });
  }
  if (SWITCH_ACCOUNTS) {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      providerAccountId: "acct-current",
      providerAccountLabel: "current.me@example.com",
      ...(SWITCH_ACCOUNTS === "auth" ? {
        status: "input_required",
        pendingApproval: {
          kind: "authentication",
          requestId: "provider-auth:switch-account",
          title: "Authentication Required — Codex",
          options: [{ optionId: "auth:revalidate", name: "Retry", kind: "allow_once" }],
        },
      } : {}),
    });
  }
  if (SCENARIO === "invalid-setup-config") {
    // An invalid setup configuration and a failed account switch at once (#2036): the slot shows
    // the configuration, the account switch behind +1 More.
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      status: "failed", activeTurnId: null, useWorktree: true, worktreePath: "/repos/alpha/checkpoint",
      providerAccountId: "acct-personal",
      providerAccountLabel: "Personal",
      providerAccountSwitchFailure: {
        providerAccountId: "acct-work",
        providerAccountLabel: "work@example.com",
        reason: "the provider conversation cannot be resumed under another account",
        detectedAt: 2,
      },
      worktrees: [{
        id: "wt-checkpoint", path: "/repos/alpha/checkpoint", branch: "agent/alpha", baseRef: "origin/main",
        baseCommit: "a".repeat(40), source: "created",
        setupConfig: { status: "invalid", error: ".wollipog.json.version must be 1" },
      }],
    });
  }
  if (SCENARIO === "composer-restart") {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      status: "stopped",
      activeTurnId: null,
    });
  }
  if (SCENARIO === "session-usage-escape" || SCENARIO === "session-usage-model-settings") {
    // Recorded usage and a served window, so the status strip shows the cost chip and context ring.
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      tokensIn: 40_000, tokensOut: 900, costUsd: 0.42, contextTokensUsed: 40_000, contextWindow: 258_000,
      ...(SCENARIO === "session-usage-model-settings" ? { model: "gpt-5.6-sol", effort: "high" } : {}),
    });
  }
  if (SCENARIO === "git-visibility") {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      useWorktree: true,
      worktreePath: "/repos/alpha/.agent-worktrees/session-alpha",
    });
  }
  if (SCENARIO === "session-tools") {
    // Session Tools (#2844): a session with changes, a running subagent and background jobs, one of
    // them running; its findings and child requests are below.
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      useWorktree: true,
      worktreePath: "/repos/alpha/.agent-worktrees/session-alpha",
      status: "running",
      backgroundJobs: SESSION_TOOLS_JOBS,
      backgroundWorkState: "running",
      // Its child sessions' requests come to it, so the panel reads them.
      parentControl: "questions_and_approvals",
    });
  }
  if (SCENARIO === "pinned-summary") {
    // Every fact the session bar used to carry, now stated once in the Pinned Summary (#2160).
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      useWorktree: true,
      worktreePath: "/repos/alpha/.agent-worktrees/session-alpha",
      worktrees: [{
        id: "wt-session-alpha",
        path: "/repos/alpha/.agent-worktrees/session-alpha",
        branch: "feature/session-alpha-with-a-deliberately-long-branch-name-for-narrow-layout-validation",
        baseRef: "origin/main",
        source: "created",
        pullRequest: { url: "https://github.com/example/wollipog/pull/318", state: "open" },
      }],
      providerAccountId: "account-alpha",
      providerAccountLabel: "pat.example@example.com",
      providerAccountAutomaticallySelected: true,
      backgroundWorkTracking: "untracked",
    });
  }
  if (SCENARIO === "worktree-identity" || SCENARIO === "unsafe-worktree-pr") {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      useWorktree: true,
      worktreePath: "/repos/alpha/.agent-worktrees/fix-583",
      worktrees: [{
        id: "wt-fix-583",
        path: "/repos/alpha/.agent-worktrees/fix-583",
        branch: "fix/session-worktree-identity",
        baseRef: "origin/main",
        baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        source: "created",
        pullRequest: {
          url: SCENARIO === "unsafe-worktree-pr"
            ? "javascript:alert('unsafe')"
            : "https://github.com/picoduck/wollipog/pull/600",
          state: "open",
        },
      }],
    });
  }
  if (UNFILED_WORKSPACE) {
    Object.assign(initial.sessions.find((candidate) => candidate.id === "session-alpha")!, {
      projectId: null,
      projectLocationId: null,
      workspaceId: null,
      workspaceName: null,
    });
  }
  if (SHELL_PROJECTS_MODE === "empty") {
    initial.projects = [];
    for (const value of initial.sessions) Object.assign(value, { projectId: null, projectLocationId: null });
  }
  if (SHELL_PROJECTS_MODE === "nine" || SHELL_PROJECTS_MODE === "many") initial.projects = shellProjects(SHELL_PROJECTS_MODE === "nine" ? 9 : 40);
  if (SHELL_PROJECTS_MODE === "attention") {
    const docs = shellProjects(9).find((candidate) => candidate.id === "docs-site")!;
    initial.projects = [...shellProjects(9), project("docs-site-2", "Docs Site", {
      locations: [{
        ...shellProjects(9)[1]!.locations[0]!, id: "location-docs-site-2", projectId: "docs-site-2",
        workspaceId: SHELL_SECOND_DOCS_WORKSPACE.id, name: SHELL_SECOND_DOCS_WORKSPACE.name, path: SHELL_SECOND_DOCS_WORKSPACE.path,
      }],
      unarchivedSessionCount: 2, totalSessionCount: 2, createdAt: docs.createdAt + 1,
    })];
  }
  if (SHELL_PROJECTS_MODE === "healthy" || SHELL_PROJECTS_MODE === "two") {
    const healthy = shellProjects(9).filter((candidate) => candidate.locations.some((value) => value.availability === "available"));
    initial.projects = SHELL_PROJECTS_MODE === "two" ? healthy.slice(0, 2) : healthy;
  }
  if (SHELL_PROJECTS_MODE === "access") initial.projects = accessProjects();
  if (SHELL_PROJECTS_MODE === "locations") initial.projects = locationProjects();
  return initial;
}

/**
 * `?projects=locations` (#2961): Alpha's location rows in each state. Its default has a long name
 * and is on the offline machine; the build machine's folders have a setup file that is ready,
 * missing, invalid or still being checked; Legacy is on a machine too old to say. Edge Proxy has no
 * locations.
 */
function locationProjects(): ProjectView[] {
  const at = (id: string, name: string, path: string, options: Partial<ProjectLocationView> = {}): ProjectLocationView => ({
    id: `location-${id}`, projectId: "alpha", runnerId: "runner-1", workspaceId: `${id}-workspace`, name, path,
    source: "managed", availability: "available", isDefault: false, createdAt: 1, updatedAt: 1, totalSessionCount: 0, ...options,
  });
  return [
    project("alpha", "Alpha", {
      locations: [
        at("billing", "Customer Billing Reconciliation Workspace", "/srv/checkouts/customer-billing-reconciliation", {
          runnerId: "runner-2", availability: "runner_offline", isDefault: true, totalSessionCount: 12,
        }),
        at("alpha", "alpha", "/repos/alpha", { totalSessionCount: 3 }),
        at("alpha-docs", "alpha-docs", "/home/builder/src/github.com/picoduck/alpha/docs-site", { totalSessionCount: 1 }),
        at("alpha-api", "alpha-api", "/repos/alpha-api"),
        at("alpha-tools", "alpha-tools", "/repos/alpha-tools"),
        at("legacy", "legacy", "/repos/legacy", { runnerId: "runner-3" }),
      ],
      unarchivedSessionCount: 16, totalSessionCount: 16,
    }),
    project("edge-proxy", "Edge Proxy"),
  ];
}

/** The `locations` fixture's setup files by location; a missing one is still being checked. */
const LOCATION_SETUP: Record<string, WorktreeSetupConfigStatus> = {
  "location-alpha": { status: "valid", hash: "a".repeat(64) },
  "location-alpha-docs": { status: "absent" },
  "location-alpha-api": {
    status: "invalid",
    error: "setup.commands[0] must be a string\n  at .wollipog.json:4:7\n  > 4 |     \"commands\": [{ \"run\": \"pnpm install\" }]",
  },
};

/** The `attention` fixture's second Docs Site's folder, on the online machine. */
const SHELL_SECOND_DOCS_WORKSPACE = { id: "docs-site-2-workspace", name: "docs-site-2", path: "/repos/docs-site-2" };

const SHELL_PROJECT_NAMES = ["Alpha", "Billing Service", "Checkout Web", "Docs Site", "Edge Proxy", "Field App", "Growth Experiments", "Secret", "Infra"];

/** `?projects=nine|many`: Alpha first, with many locations; Secret hidden; every fourth on the offline machine only. */
function shellProjects(count: number): ProjectView[] {
  const at = (projectId: string, index: number, offline: boolean): ProjectLocationView => ({
    id: index === 0 ? `location-${projectId}` : `location-${projectId}-${index}`,
    projectId,
    runnerId: offline ? "runner-2" : "runner-1",
    workspaceId: index === 0 ? `${projectId}-workspace` : `${projectId}-workspace-${index}`,
    name: index === 0 ? projectId : `${projectId}-${index}`,
    path: index === 0 ? `/repos/${projectId}` : `/repos/${projectId}-${index}`,
    source: "managed",
    availability: offline ? "runner_offline" : "available",
    isDefault: index === 0,
    createdAt: 1,
    updatedAt: 1,
  });
  return Array.from({ length: count }, (_, index) => {
    const name = SHELL_PROJECT_NAMES[index] ?? `Team Project ${String(index + 1).padStart(2, "0")}`;
    const id = index === 0 ? "alpha" : name === "Secret" ? "secret" : name.toLowerCase().replace(/\s+/g, "-");
    const offline = index % 4 === 3;
    const locations = index === 0 ? Array.from({ length: 8 }, (_, location) => at(id, location, location % 3 === 2))
      : index % 5 === 4 ? [] : [at(id, 0, offline)];
    const sessions = index === 0 ? 1 : (index * 7) % 12;
    // A few are running, so the Projects Overview's counts have something to say (#2958).
    const running = index === 1 ? 2 : index === 2 ? 1 : 0;
    return project(id, name, {
      hidden: name === "Secret", locations, unarchivedSessionCount: sessions, totalSessionCount: sessions, activeSessionCount: running,
    });
  });
}

/**
 * `?projects=access` (#2960): a control plane that manages access. Alpha and Beta are shared with
 * Builders (three people). Alpha Checkout is Organization-Wide; Beta's Laptop Checkout is private to
 * the signed-in owner, so making Beta Organization-Wide is refused until that location is widened.
 * Gamma is Organization-Wide. Ghosts is a team with no members.
 * `&accessPreview=hold` leaves every preview pending, for the checking state.
 */
const ACCESS_ORG = "fixture-organization";
const ACCESS_USER = "fixture-user";
const ACCESS_TEAMS: TeamView[] = [
  { teamId: "team-builders", organizationId: ACCESS_ORG, name: "Builders", memberUserIds: [ACCESS_USER, "user-ana", "user-kofi"], createdAt: 1 },
  { teamId: "team-ghosts", organizationId: ACCESS_ORG, name: "Ghosts", memberUserIds: [], createdAt: 1 },
];
const ACCESS_PREVIEW_HOLD = FIXTURE_QUERY.get("accessPreview") === "hold";
const accessScope = (owner: ResourceOwner): ResourceScope => ({ organizationId: ACCESS_ORG, owner });
const BUILDERS_SCOPE = accessScope({ kind: "team", teamId: "team-builders" });
const organizationAccess = accessScope({ kind: "organization", organizationId: ACCESS_ORG });

function accessProjects(): ProjectView[] {
  const location = (projectId: string, name: string, scope: ResourceScope): ProjectLocationView => ({
    id: `location-${projectId}`, projectId, runnerId: "runner-1", workspaceId: `${projectId}-workspace`, name,
    path: `/repos/${projectId}`, source: "managed", availability: "available", isDefault: true, createdAt: 1, updatedAt: 1,
    scope, canManage: true,
  });
  return [
    project("alpha", "Alpha", {
      scope: BUILDERS_SCOPE, canManage: true,
      locations: [location("alpha", "Alpha Checkout", organizationAccess)],
      activeSessionCount: 2, unarchivedSessionCount: 5, totalSessionCount: 5,
    }),
    project("beta", "Beta", {
      scope: BUILDERS_SCOPE, canManage: true,
      locations: [location("beta", "Laptop Checkout", accessScope({ kind: "user", userId: ACCESS_USER }))],
      activeSessionCount: 1, unarchivedSessionCount: 3, totalSessionCount: 3,
    }),
    project("gamma", "Gamma", {
      scope: organizationAccess, canManage: true, locations: [location("gamma", "Gamma Checkout", organizationAccess)],
      activeSessionCount: 1, unarchivedSessionCount: 4, totalSessionCount: 4,
    }),
  ];
}

/** The server's preview (control-plane db.ts), from the fixture's scopes and the project's counts. */
async function accessPreview(
  resource: "project" | "workspace",
  id: { projectId?: string; runnerId?: string; workspaceId?: string },
  owner: ResourceOwner,
): Promise<AccessScopeChangePreview> {
  if (ACCESS_PREVIEW_HOLD) return new Promise(() => undefined);
  const identity = await client.getIdentity();
  const target = accessScope(owner);
  const owning = resource === "project"
    ? model.projects.filter((candidate) => candidate.id === id.projectId)
    : model.projects.filter((candidate) => candidate.locations.some((entry) => entry.workspaceId === id.workspaceId));
  const location = owning[0]?.locations.find((entry) => entry.workspaceId === id.workspaceId);
  const currentScope = resource === "project" ? owning[0]?.scope : location?.scope;
  if (!owning[0] || !currentScope) throw new Error("access scope not found");
  const contained = (narrower: ResourceScope, wider: ResourceScope) =>
    scopeAudienceContainedForIdentity(identity, narrower, wider);
  const reason = resource === "project"
    ? owning[0].locations.some((entry) => entry.scope && !contained(target, entry.scope))
      ? "The requested Project access would expose a narrower Location. Change that Location first or choose a narrower Project scope."
      : undefined
    : owning.some((candidate) => candidate.scope && !contained(candidate.scope, target))
      ? "The requested Location access is narrower than an attached Project. Narrow those Projects first or choose a broader Location scope."
      : undefined;
  const sessions = resource === "project" ? owning[0] : { activeSessionCount: 0, totalSessionCount: 0 };
  return {
    resource,
    resourceId: (resource === "project" ? id.projectId : id.workspaceId)!,
    ...(id.runnerId ? { runnerId: id.runnerId } : {}),
    currentScope,
    targetScope: target,
    affectedProjects: owning.map((candidate) => ({ projectId: candidate.id, name: candidate.name })),
    activeSessionCount: sessions.activeSessionCount,
    totalSessionCount: sessions.totalSessionCount,
    sessionsToNarrow: contained(currentScope, target) ? 0 : sessions.totalSessionCount,
    compatible: reason === undefined,
    ...(reason ? { reason } : { confirmationToken: `token-${resource}-${owner.kind}` }),
  };
}

function loadModel(): FixtureModel {
  const stored = localStorage.getItem(STORAGE_KEY);
  return stored ? JSON.parse(stored) as FixtureModel : initialModel();
}

let model = loadModel();
let socket: FixtureSocket | null = null;
type GitFixtureAction = "status" | "summary";
const longGitBranch = "feature/session-alpha-with-a-deliberately-long-branch-name-for-narrow-layout-validation";
/**
 * Alpha's worktree has uncommitted changes, except when Review is ready with no file list: then the
 * branch's work is all committed, and the counts agree with the empty list rather than reading
 * "2 of 0 files staged" (#2850).
 */
const alphaDirty = (id: string) => SCENARIO !== "former-comparison-member" && id === "session-alpha" && (!REVIEW_READY || REVIEW_DIFF);
const defaultGitStatus = (id: string): GitStatusInfo => ({
  branch: id === "session-no-project" ? "HEAD" : id === "session-alpha" ? longGitBranch : "main",
  files: id === "session-alpha" && REVIEW_DIFF ? DIFF_SECTIONS_STATUS_FILES : [],
  hasChanges: alphaDirty(id),
  ahead: id === "session-alpha" && REVIEW_READY ? 2 : 0,
  remoteUrl: "https://github.com/example/wollipog.git",
  headSha: id === "session-no-project" ? "bbbbbbbbbbbb" : id === "session-alpha" ? "aaaaaaaaaaaa" : "cccccccccccc",
  detached: id === "session-no-project",
  upstreamBranch: id === "session-no-project" ? null : id === "session-alpha" ? `origin/${longGitBranch}` : "origin/main",
  aheadUpstream: id === "session-no-project" ? null : 0,
  behindUpstream: id === "session-no-project" ? null : 0,
  baseRef: "origin/main",
  worktreeKind: id === "session-alpha" ? "linked" : "primary",
  shallow: false,
  stagedCount: alphaDirty(id) ? 2 : 0,
  modifiedCount: alphaDirty(id) ? 1 : 0,
  untrackedCount: alphaDirty(id) ? 1 : 0,
  conflictedCount: alphaDirty(id) ? 1 : 0,
  operation: id === "session-alpha" && SCENARIO !== "former-comparison-member" ? "rebase" : null,
  remoteRefsAt: Date.now() - 120_000,
  addedLines: alphaDirty(id) ? 9 : 0,
  deletedLines: alphaDirty(id) ? 3 : 0,
});
const gitFixtures = new Map<string, { status: GitStatusInfo; summary: GitSummaryInfo }>();
for (const value of model.sessions) {
  const fixtureStatus = defaultGitStatus(value.id);
  gitFixtures.set(value.id, {
    status: fixtureStatus,
    summary: {
      ...fixtureStatus,
      behind: value.id === "session-alpha" ? 231 : value.id === "session-no-project" ? 7 : 0,
      addedLines: fixtureStatus.addedLines ?? 0,
      deletedLines: fixtureStatus.deletedLines ?? 0,
      pr: (SCENARIO === "git-visibility" || SCENARIO === "pinned-summary") && value.id === "session-alpha"
        ? { number: 318, title: "Alpha Visibility PR", url: "https://github.com/example/wollipog/pull/318", state: "OPEN" }
        : null,
      checks: SCENARIO === "pinned-summary" && value.id === "session-alpha"
        ? {
            failing: 2,
            pending: 0,
            passing: 9,
            failingNames: ["Typecheck, Test & Sidecar Bundle", "Browser End-to-End Tests"],
            url: "https://github.com/example/wollipog/pull/318/checks",
          }
        : null,
    },
  });
}
if (SESSION_TOOLS) {
  // Nine uncommitted changes, none staged, and no operation in progress; with `committed=1`, all of
  // the work committed instead: a clean worktree three commits ahead of main (#3035).
  const alpha = gitFixtures.get("session-alpha")!;
  Object.assign(alpha.status, FIXTURE_QUERY.get("committed") === "1" ? {
    files: [], hasChanges: false, ahead: 3, stagedCount: 0, modifiedCount: 0, untrackedCount: 0, conflictedCount: 0,
    operation: null, addedLines: 0, deletedLines: 0,
  } : {
    files: Array.from({ length: 9 }, (_, index) => ({ status: "M", path: `src/session-tools/file-${index + 1}.ts` })),
    hasChanges: true, stagedCount: 0, modifiedCount: 9, untrackedCount: 0, conflictedCount: 0, operation: null,
  });
}
const gitRequestCounts = new Map<string, { status: number; summary: number }>();
const deferredGitRequests = new Set<string>();
const heldGitSessions = new Set<string>();
const pendingGitRequests = new Map<string, Array<() => void>>();
const failingGitRequests = new Map<string, string>();
const unavailableGitSessions = new Set<string>();
if (new URLSearchParams(window.location.search).get("deferGit") === "alpha") {
  heldGitSessions.add("session-alpha");
}

function gitRequestKey(id: string, action: GitFixtureAction): string {
  return `${id}:${action}`;
}

async function waitForGitFixture(id: string, action: GitFixtureAction): Promise<void> {
  const counts = gitRequestCounts.get(id) ?? { status: 0, summary: 0 };
  counts[action] += 1;
  gitRequestCounts.set(id, counts);
  const key = gitRequestKey(id, action);
  if (heldGitSessions.has(id) || deferredGitRequests.delete(key)) {
    await new Promise<void>((resolve) => {
      const pending = pendingGitRequests.get(key) ?? [];
      pending.push(resolve);
      pendingGitRequests.set(key, pending);
    });
  }
  const failure = failingGitRequests.get(key);
  if (failure) {
    failingGitRequests.delete(key);
    throw new Error(failure);
  }
}
let lastCreateSessionRequest: CreateSessionRequest | null = null;
let terminalOpenCount = 0;
let cancelTurnCount = 0;
let failNextCancelTurn = false;
let deferNextCancelTurnRequest = false;
let pendingCancelTurnSettlement: (() => void) | null = null;
let deferNextReviewRequest = false;
let pendingReviewSettlement: (() => void) | null = null;
const reviewRequests: Array<{ sessionId: string; revision: string }> = [];
let deferNextPromptRequest = false;
let failNextPromptRequest = false;
let pendingPromptSettlement: (() => void) | null = null;
let pendingQueuedEditSettlement: ((saved: boolean) => void) | null = null;
const promptRequests: PromptFixtureRequest[] = [];
/** Handoff requests the fixture observed, so a spec can prove which config actually crossed the
 * boundary rather than inferring it from the resulting session. */
const handoffRequests: Array<{ id: string; turn: number; agentId: string; config: SessionConfig }> = [];
/** Recovery requests the fixture observed, so a spec can prove the client asked for the recorded
 * safe checkpoint and never submitted a prompt into the quarantined conversation. */
const recoveryRequests: Array<{ id: string; turn: number; handoff?: { agentId: string; config: SessionConfig } }> = [];
const restartRequests: string[] = [];
const approvalRequests: Array<{ sessionId: string; requestId: string; optionId: string | null }> = [];
const sessionCommandRequests: SessionCommandFixtureRequest[] = [];
let failNextSessionCommandResponse = false;
let deferNextSessionCommandResponse = false;
let pendingSessionCommandSettlement: (() => void) | null = null;
let deferNextRetitleRequest = false;
let pendingRetitleSettlement: ((result: { title?: string; error?: string }) => void) | null = null;
const retitleRequests: string[] = [];
let nextSteeringResult: SteeringFixtureResult = {
  state: "accepted",
  reason: "accepted",
  emitCanonicalEvent: true,
};
let failNextSteeringRequest = false;
let deferNextSteeringResult = false;
let pendingSteeringSettlement: ((result: SteeringFixtureResult) => void) | null = null;
const steeringRequests: SteerRequest[] = [];
const steeringResolutionRequests: Array<{
  sessionId: string;
  submissionId: string;
  action: "queue_again" | "dismiss";
}> = [];
let deferredSteeringResolutionCount = 0;
const pendingSteeringResolutionSettlements = new Map<string, () => void>();
const sessionEvents = new Map<string, SessionEvent[]>();
/** A queued message's exact attachments, keyed by `sessionId/promptId`, for opening it to edit. */
const queuedPromptImages = new Map<string, PromptImageInput[]>();
if (SCENARIO === "history-quarantine" || SCENARIO === "history-quarantine-handoff" || SCENARIO === "session-notices") {
  sessionEvents.set("session-alpha", [
    { id: 1, sessionId: "session-alpha", seq: 1, ts: 1, payload: { kind: "user_message", text: "Summarize the release notes.", final: true } },
    { id: 2, sessionId: "session-alpha", seq: 2, ts: 2, payload: { kind: "agent_message", text: "Summarized the release notes.", final: true } },
    { id: 3, sessionId: "session-alpha", seq: 3, ts: 3, payload: { kind: "conversation_checkpoint", turn: 1 } },
    { id: 4, sessionId: "session-alpha", seq: 4, ts: 4, payload: { kind: "user_message", text: "Now scan every changed file.", final: true } },
    { id: 5, sessionId: "session-alpha", seq: 5, ts: 5, payload: { kind: "error", message: "The agent provider rejected this conversation's stored history: the recorded tool call at history position 675 cannot be resent. Its arguments field is 1,426,210 characters, over the provider's limit of 1,048,576." } },
  ]);
}
if (SCENARIO === "preview-bar") {
  // A few turns each, so the preview's first turn and its reading column can be measured.
  for (const sessionId of ["session-blocked", "session-running", "session-idle", "session-offline"]) {
    sessionEvents.set(sessionId, Array.from({ length: 6 }, (_, index): SessionEvent => {
      const seq = index + 1;
      return {
        id: seq,
        sessionId,
        seq,
        ts: Date.now() - (7 - seq) * 120_000,
        payload: index % 2 === 0
          ? { kind: "user_message", text: `Question ${seq / 2 + 0.5} about this work.`, final: true }
          : { kind: "agent_message", text: `Answer ${seq / 2}. ${"The work is progressing as planned. ".repeat(10)}`, final: true },
      };
    }));
  }
}
if (SESSION_TOOLS) {
  // A running subagent, so the Agents row has its one status badge (#2844).
  sessionEvents.set("session-alpha", [
    { id: 1, sessionId: "session-alpha", seq: 1, ts: 1, payload: { kind: "user_message", text: "Audit the checkout flow.", final: true } },
    { id: 2, sessionId: "session-alpha", seq: 2, ts: 2, payload: { kind: "tool_call", toolCallId: "session-tools-agent", title: "Audit Checkout", toolKind: "agent", status: "in_progress" } },
  ]);
}
if (SCENARIO === "conversation-handoff") {
  sessionEvents.set("session-alpha", [
    { id: 1, sessionId: "session-alpha", seq: 1, ts: 1, payload: { kind: "user_message", text: "Keep the interface accessible on mobile.", final: true } },
    { id: 2, sessionId: "session-alpha", seq: 2, ts: 2, payload: { kind: "checkpoint", turn: 1, tree: "tree-before-turn" } },
    { id: 3, sessionId: "session-alpha", seq: 3, ts: 3, payload: { kind: "agent_message", text: "The checkpoint preserves the accessible layout.", final: true } },
    { id: 4, sessionId: "session-alpha", seq: 4, ts: 4, payload: { kind: "conversation_checkpoint", turn: 1 } },
  ]);
  if (FIXTURE_QUERY.has("inPlace") && !FIXTURE_QUERY.has("removedWorktree")) {
    const history: SessionEvent[] = [
      { id: 1, sessionId: "session-alpha", seq: 1, ts: 1, payload: { kind: "user_message", text: "Keep the interface accessible on mobile.", final: true } },
      { id: 2, sessionId: "session-alpha", seq: 2, ts: 2, payload: { kind: "agent_message", text: "The current files preserve the accessible layout.", final: true } },
      { id: 3, sessionId: "session-alpha", seq: 3, ts: 3, payload: FIXTURE_QUERY.has("interrupted")
        ? { kind: "turn_interrupted" } : FIXTURE_QUERY.has("guardrail")
          ? { kind: "stderr", text: "Runner governance paused this turn at the cost threshold." }
          : { kind: "agent_response_completed" } },
    ];
    if (FIXTURE_QUERY.has("unfinishedTurn") || FIXTURE_QUERY.has("busyTurn")) {
      if (FIXTURE_QUERY.has("unfinishedTurn")) history.pop();
      const next = history.length + 1;
      history.push(
        { id: next, sessionId: "session-alpha", seq: next, ts: next, payload: { kind: "user_message", text: "A later task", final: true } },
        { id: next + 1, sessionId: "session-alpha", seq: next + 1, ts: next + 1, payload: { kind: "agent_message", text: "A later response", final: true } },
      );
      if (FIXTURE_QUERY.has("unfinishedTurn")) history.push(
        { id: 5, sessionId: "session-alpha", seq: 5, ts: 5, payload: { kind: "agent_response_completed" } },
      );
    }
    sessionEvents.set("session-alpha", FIXTURE_QUERY.has("partialHistory")
      ? history.map((event) => ({ ...event, id: event.id + 10, seq: event.seq + 10 })) : history);
  }
}
if (SCENARIO === "edit-in-fork") {
  // Two completed turns, so the second message has a checkpoint to edit from and the first has none.
  sessionEvents.set("session-alpha", [
    { id: 1, sessionId: "session-alpha", seq: 1, ts: 1, payload: { kind: "user_message", text: "Draft the release notes.", final: true } },
    { id: 2, sessionId: "session-alpha", seq: 2, ts: 2, payload: { kind: "agent_message", text: "Drafted the release notes.", final: true } },
    { id: 3, sessionId: "session-alpha", seq: 3, ts: 3, payload: { kind: "conversation_checkpoint", turn: 1 } },
    { id: 4, sessionId: "session-alpha", seq: 4, ts: 4, payload: { kind: "user_message", text: "Shorten them to five bullets.", final: true } },
    { id: 5, sessionId: "session-alpha", seq: 5, ts: 5, payload: { kind: "agent_message", text: "Shortened the release notes.", final: true } },
    { id: 6, sessionId: "session-alpha", seq: 6, ts: 6, payload: { kind: "conversation_checkpoint", turn: 2 } },
  ]);
}
if (SCENARIO === "pinned-summary") {
  // The content a floating summary used to cover (#2147): a table as wide as the reading column,
  // with its last column at the right edge, and code blocks whose Copy Code sits top right.
  const table = [
    "| Area | Owner | Status | Opened | Updated | Next Step | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...["Session bar", "Pinned Summary", "Notice slot", "Composer", "Right panel"].map((area, index) =>
      `| ${area} | Platform | In review | 2026-09-0${index + 1} | 2026-09-2${index} | Ship behind the frame epic | Last column reaches the edge ${index + 1} |`),
  ].join("\n");
  const code = (name: string) => [
    "```ts",
    `export function ${name}(width: number): boolean {`,
    "  return width >= 840; // the reader keeps 560px beside a 280px summary",
    "}",
    "```",
  ].join("\n");
  sessionEvents.set("session-alpha", [
    { id: 1, sessionId: "session-alpha", seq: 1, ts: 1, payload: { kind: "user_message", text: "Show me the frame status and the docking check.", final: true } },
    { id: 2, sessionId: "session-alpha", seq: 2, ts: 2, payload: { kind: "agent_message", text: `Here is the status of each area.\n\n${table}\n\nThe docking check:\n\n${code("docks")}\n\nAnd the drawer check:\n\n${code("drawerOpens")}`, final: true } },
    { id: 3, sessionId: "session-alpha", seq: 3, ts: 3, payload: { kind: "conversation_checkpoint", turn: 1 } },
    ...(FIXTURE_QUERY.get("psActivity") === "1" ? ([
      { id: 4, sessionId: "session-alpha", seq: 4, ts: 4, payload: { kind: "plan", entries: [
        { content: "Read the summary's facts", status: "completed" },
        { content: "Rebuild the rows", status: "in_progress" },
        { content: "Capture the evidence", status: "pending" },
      ] } },
      { id: 5, sessionId: "session-alpha", seq: 5, ts: 5, payload: { kind: "tool_call", toolCallId: "ps-read", title: "Read PinnedSummary.tsx", toolKind: "read", status: "completed" } },
      { id: 6, sessionId: "session-alpha", seq: 6, ts: 6, payload: { kind: "tool_call", toolCallId: "ps-test", title: "Run the summary tests", toolKind: "execute", status: "failed" } },
      { id: 7, sessionId: "session-alpha", seq: 7, ts: 7, payload: { kind: "file_edit", path: "apps/web/src/components/PinnedSummary.tsx" } },
      { id: 8, sessionId: "session-alpha", seq: 8, ts: 8, payload: { kind: "file_edit", path: "apps/web/src/styles.css" } },
    ] satisfies SessionEvent[]) : []),
  ]);
}
const sessionEventPageRequests: Array<{ sessionId: string; after: number; direction?: "backward" }> = [];
const syntheticIncompleteTails = new Set<string>();
// Large gaps are an indexed synthetic log, not an array held in either the fixture or the browser.
const syntheticSessionTails = new Map<string, number>();
let syntheticHistoryHold: {
  direction: "forward" | "tail"; after?: number; waiting: Promise<void>; release: () => void;
} | null = null;
function syntheticEventRange(sessionId: string, first: number, last: number): SessionEvent[] {
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => {
    const seq = first + index;
    const original = sessionEvents.get(sessionId)?.find((event) => event.seq === seq);
    return original ?? {
      id: seq, sessionId, seq, ts: seq,
      payload: seq % 2 === 1
        ? { kind: "user_message", text: `Synthetic question ${seq}.`, turnId: `synthetic-turn-${seq}` }
        : { kind: "agent_message", text: `Synthetic response ${seq}. ${"Public fixture history stays ordered. ".repeat(8)}`,
            final: true, messageId: `synthetic-message-${seq}` },
    };
  });
}
async function waitSyntheticHistoryRead(direction: "forward" | "tail", after: number): Promise<void> {
  const hold = syntheticHistoryHold;
  if (hold?.direction === direction && (hold.after === undefined || hold.after === after)) await hold.waiting;
  await new Promise((resolve) => window.setTimeout(resolve, HISTORY_PAGE_DELAY_MS));
}
if (SCENARIO === "preview-follow" || READER_RECOVERY_SCENARIO ||
    SCENARIO === "preview-opening-fill") {
  const sessionIds = READER_RECOVERY_SCENARIO
    ? ["session-alpha", "session-no-project"]
    : ["session-alpha"];
  for (const sessionId of sessionIds) {
    const value = model.sessions.find((candidate) => candidate.id === sessionId);
    if (!value) throw new Error(`${SCENARIO} fixture requires ${sessionId}`);
    const label = sessionId === "session-alpha" ? "Alpha" : "No Project";
    const events = SCENARIO === "preview-opening-fill"
      ? [
          ...Array.from({ length: 48 }, (_, index): SessionEvent => {
            const seq = index + 1;
            return {
              id: seq,
              sessionId: value.id,
              seq,
              ts: seq,
              payload: index % 2 === 0
                ? { kind: "user_message", text: `${label} earlier question ${seq}.`, turnId: `${sessionId}-turn-${seq}` }
                : {
                    kind: "agent_message",
                    text: `${label} earlier response ${seq}. ${"Older useful context fills the preview reader. ".repeat(12)}`,
                    final: true,
                    messageId: `${sessionId}-message-${seq}`,
                  },
            };
          }),
          {
            id: 49,
            sessionId: value.id,
            seq: 49,
            ts: 49,
            payload: { kind: "user_message", text: `${label} event-heavy question.`, turnId: `${sessionId}-heavy-turn` },
          } as SessionEvent,
          ...Array.from({ length: 220 }, (_, index): SessionEvent => {
            const seq = index + 50;
            return {
              id: seq,
              sessionId: value.id,
              seq,
              ts: seq,
              payload: {
                kind: "agent_message",
                text: index === 219 ? "Compact final response." : ".",
                final: index === 219,
                messageId: `${sessionId}-heavy-message`,
              },
            };
          }),
        ]
      : Array.from({ length: 56 }, (_, index): SessionEvent => {
      const seq = index + 1;
      const turnId = `${sessionId}-preview-turn-${Math.floor(index / 2) + 1}`;
      return {
        id: seq,
        sessionId: value.id,
        seq,
        ts: seq,
        payload: index % 2 === 0
          ? { kind: "user_message", text: `${label} question ${seq}: keep this row stable while output streams.`, turnId }
          : {
              kind: "agent_message",
              text: `${label} response ${seq}. ${"Measured streaming output keeps the transcript tall. ".repeat(8)}`,
              final: true,
              messageId: `${sessionId}-preview-message-${seq}`,
            },
      };
        });
    sessionEvents.set(value.id, events);
    Object.assign(value, {
      status: "running",
      activeTurnId: `${sessionId}-live-turn`,
      messageCount: events.length,
      updatedAt: events.length,
      lastEventAt: events.length,
    });
  }
}
if (SYNTHETIC_HISTORY_GAP && FIXTURE_QUERY.get("initialEmpty") === "1") {
  const value = model.sessions.find((candidate) => candidate.id === "session-alpha");
  if (!value) throw new Error("The empty reader fixture requires session-alpha");
  sessionEvents.set(value.id, []);
  Object.assign(value, { messageCount: 0, updatedAt: 0, lastEventAt: 0 });
}
let fixtureProviderCommandAttachmentPolicy: ProviderComposerCommand["attachmentPolicy"] = "send";
let orchestratorRoleSupported = false;
let updateFixtureProviderCommandAttachmentPolicy:
  ((policy: ProviderComposerCommand["attachmentPolicy"]) => void) | null = null;

function saveModel(): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(model));
}

/** A Codex account on the fixture machine; its label is an email, which the dashboard masks. */
function codexAccount(
  id: string,
  email: string,
  authStatus: ProviderAccountDefinition["authStatus"] = "authenticated",
): ProviderAccountDefinition {
  return { id, label: email, provider: "codex", authStatus };
}

const runner: RunnerView = {
  ...(SCENARIO === "capacity-wait" ? { canManage: true } : {}),
  runnerId: "runner-1",
  hostname: "fixture-runner",
  ...(ACP_LOGOUT ? { displayName: "Studio Mac" } : MACHINE_NAME ? { displayName: MACHINE_NAME } : {}),
  os: "linux",
  version: "1",
  status: "online",
  agents: [{
    id: "codex",
    name: LONG_AGENT ? "Áccented Agent With Descenders ģyq — Extended Name" : "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: LONG_AGENT ? "acp" : "codex-app-server",
    context: { kind: "native" },
    available: true,
    ...(ACP_LOGOUT ? {
      name: "Qwen Code",
      driver: "acp" as const,
      acp: { logout: true, loadSession: true, sessionList: false, sessionDelete: false, sessionResume: false, sessionClose: false },
    } : {}),
    capabilities: {
      // With a model to choose, the composer has Model Settings, which a phone opens with the
      // Session Usage group at its top (#2447).
      models: SCENARIO === "session-usage-model-settings"
        ? [{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", default: true, efforts: ["low", "high"] }]
        : [],
      effortLevels: SCENARIO === "session-usage-model-settings" ? ["low", "high"] : [],
      slashCommands: [{ name: "review", source: "builtin", description: "Review the current changes" }],
      supportsImages: false,
      supportsApprovals: true,
      ...(SCENARIO === "conversation-steering" ? { supportsSteering: true } : {}),
    },
  }],
  workspaces: [
    { id: "alpha-workspace", name: "Alpha", path: "/repos/alpha" },
    { id: "alpha-secondary-workspace", name: "Alpha Secondary", path: "/repos/alpha-secondary" },
    { id: "alpha-copy-workspace", name: "Alpha Copy", path: "/repos/alpha-copy" },
    { id: "secret-workspace", name: "Secret", path: "/repos/secret" },
    { id: "loose-workspace", name: "Loose", path: "/repos/loose" },
  ],
  connectedAt: 1,
  lastSeen: 1,
  protocolVersion: PROTOCOL_VERSION,
  ...(SWITCH_ACCOUNTS ? {
    providerAccounts: [
      ...(SWITCH_ACCOUNTS === "removed" ? [] : [codexAccount("acct-current", "current.me@example.com")]),
      ...(SWITCH_ACCOUNTS === "none" ? [] : SWITCH_ACCOUNTS === "reasons" ? [
        codexAccount("acct-work", "work.me@example.com"),
        codexAccount("acct-drained", "drained.me@example.net"),
        codexAccount("acct-unread", "unread.me@example.org"),
      ] : [
        codexAccount("acct-work", "work.me@example.com"),
        codexAccount("acct-spare", "spare.me@example.org"),
        codexAccount("acct-old", "old.me@example.net", "unauthenticated"),
      ]),
    ],
  } : {}),
};
{
  const login = (operationId: string, overrides: Partial<ProviderLoginView>): ProviderLoginView => ({
    operationId, accountId: `acct-${operationId}`, label: "Work Account", provider: "codex",
    status: "waiting_for_provider", verificationUrl: "https://auth.example.com/device", startedAt: Date.now(), ...overrides,
  });
  const logins: ProviderLoginView[] = [
    ...(LIST_NOTICES.has("sign-in") || LIST_NOTICES.has("two-sign-ins") ? [login("sign-in-1", { userCode: "WXYZ-1234" })] : []),
    ...(LIST_NOTICES.has("two-sign-ins") ? [login("sign-in-2", { provider: "claude", userCode: "KQ7M-PL3D" })] : []),
    ...(LIST_NOTICES.has("code") ? [login("sign-in-code", { provider: "claude", status: "awaiting_code", expectsCode: true })] : []),
    ...(LIST_NOTICES.has("failed") ? [login("sign-in-failed", { status: "failed", error: "The provider refused the sign-in." })] : []),
  ];
  if (logins.length > 0) runner.providerLogins = logins;
}
if (SCENARIO === "conversation-handoff" && FIXTURE_QUERY.has("managedLatest")) {
  const codex = runner.agents[0]!;
  codex.authStatus = "authenticated";
  Object.assign(codex.capabilities!, {
    modelSource: "live",
    models: [
      { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", efforts: ["low"] },
      { id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", efforts: ["high"] },
    ],
    effortLevels: ["low", "high"],
  });
}
if (SCENARIO === "conversation-handoff") runner.agents.push({
  id: "claude", name: "Claude Code", command: "claude", args: [], env: {}, driver: "claude-code",
  authStatus: "authenticated", available: true,
  capabilities: { models: [{ id: "opus", displayName: "Opus", inputModalities: ["text", "image"],
      serviceTiers: [{ id: "priority", name: "Priority" }] }],
    effortLevels: ["high"], permissionModes: ["default", "plan"], supportsImages: true, supportsApprovals: true, slashCommands: [] },
});
// #2186: an agent that can't take the hand-off stays in the list, disabled with its reason.
if (SCENARIO === "conversation-handoff") runner.agents.push({
  id: "claude-work", name: "Claude Code (Work)", command: "claude", args: [], env: {}, driver: "claude-code",
  authStatus: "unauthenticated", available: true,
  capabilities: { models: [{ id: "opus", displayName: "Opus" }], effortLevels: ["high"], permissionModes: ["default"],
    supportsImages: true, supportsApprovals: true, slashCommands: [] },
});

// Sample session used to verify a link to a former member still opens the session.
const formerPodMember: SessionView[] = FIXTURE_QUERY.get("pod") === "members" ? [{
  ...session("pod-worker", "Worker: migrate call sites", "alpha", "alpha-workspace"),
  agentId: "codex",
  agentName: "Codex",
  driver: "codex-app-server",
  useWorktree: true,
  worktreePath: "/worktrees/pod-worker",
}] : [];

/** Session attachments with real bytes and checksums, enabled by the artifact panel tests. */
const SESSION_ARTIFACTS = FIXTURE_QUERY.get("sessionArtifactsFixture") === "1";
/** `&artifactPreview=loading` never answers a preview; `mismatch` answers with bytes that fail their checksum. */
const SESSION_ARTIFACT_PREVIEW = FIXTURE_QUERY.get("artifactPreview");
const sessionArtifactText = new TextEncoder();

function sessionArtifactScreenshot(): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 760;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#f6f8fa";
  context.fillRect(40, 40, 1120, 680);
  context.fillStyle = "#0b5cad";
  context.fillRect(40, 40, 1120, 56);
  context.fillStyle = "#ffffff";
  context.font = "600 24px system-ui, sans-serif";
  context.fillText("Checkout — Order Summary", 68, 76);
  context.fillStyle = "#d0d7de";
  for (let row = 0; row < 5; row += 1) context.fillRect(68, 140 + row * 96, 1064, 72);
  return new Promise((resolve) => canvas.toBlob((blob) => {
    void blob!.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)));
  }, "image/png"));
}

const SESSION_ARTIFACT_SOURCES: ReadonlyArray<{
  id: string; kind: ArtifactView["kind"]; name: string; mimeType: string; ageMinutes: number;
  author: ArtifactView["createdBy"]; body: () => Promise<Uint8Array>;
}> = [
  { id: "session-art-report", kind: "review_report", name: "Final QA report", mimeType: "text/markdown", ageMinutes: 6,
    author: { kind: "agent", id: "session-alpha" },
    body: async () => sessionArtifactText.encode("# Final QA report\n\n## Summary\n\nAll 214 checks passed on the release candidate.\n\n- Checkout: passed\n- Settings: passed\n- Sign-in: passed after one retry\n") },
  { id: "session-art-shot", kind: "screenshot", name: "Checkout at 1440px.png", mimeType: "image/png", ageMinutes: 9,
    author: { kind: "agent", id: "session-alpha" }, body: sessionArtifactScreenshot },
  { id: "session-art-log", kind: "test_log", name: "e2e shard 3 of 5.log", mimeType: "text/plain", ageMinutes: 14,
    author: { kind: "agent", id: "session-alpha" },
    body: async () => sessionArtifactText.encode(Array.from({ length: 60 }, (_, index) => `12:04:${String(index).padStart(2, "0")} ✔ checkout.spec.ts › case ${index + 1} (${(index % 9) + 3}ms)`).join("\n")) },
  { id: "session-art-html", kind: "html_preview", name: "Order summary preview for the redesigned checkout flow", mimeType: "text/html", ageMinutes: 20,
    author: { kind: "agent", id: "session-alpha" },
    body: async () => sessionArtifactText.encode("<!doctype html><style>body{font:14px system-ui;margin:24px}h1{font-size:20px}</style><h1>Order Summary</h1><p>3 items · $42.00</p>") },
  { id: "session-art-verdict", kind: "verdict", name: "Gate verdict", mimeType: "application/json", ageMinutes: 31,
    author: { kind: "system", id: "control-plane" },
    body: async () => sessionArtifactText.encode(JSON.stringify({ verdict: "pass", gate: "qa", blocking: 0, retried: ["sign-in"] })) },
];

let sessionArtifactsFixtureLoaded: Promise<Array<{ view: ArtifactView; bytes: Uint8Array }>> | null = null;
function sessionArtifactsFixture(): Promise<Array<{ view: ArtifactView; bytes: Uint8Array }>> {
  sessionArtifactsFixtureLoaded ??= Promise.all(SESSION_ARTIFACT_SOURCES.map(async (source) => {
    const bytes = await source.body();
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const view: ArtifactView = {
      artifactId: source.id, kind: source.kind, name: source.name, mimeType: source.mimeType,
      encoding: source.kind === "screenshot" ? "base64" : source.kind === "verdict" ? "json" : "utf8",
      sizeBytes: bytes.byteLength, sha256, createdBy: source.author, createdAt: Date.now() - source.ageMinutes * 60_000,
    };
    return { view, bytes };
  }));
  return sessionArtifactsFixtureLoaded;
}

/**
 * The row-columns scenario's snooze: two days ahead at 2:30 PM here, saved from a browser in another
 * zone, so its row must still read in this one (#2218).
 */
function rowColumnsReminder(): SessionReminderView {
  const returns = new Date();
  returns.setDate(returns.getDate() + 2);
  returns.setHours(14, 30, 0, 0);
  return {
    reminderId: "reminder-snoozed", sessionId: "session-snoozed", scheduledFor: returns.getTime(),
    timeZone: "Asia/Tokyo", originalExpression: "in 2 days", wakePolicy: "regardless", state: "pending",
    revision: 1, createdAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000,
  };
}

function snapshot(): UiSnapshotMessage {
  return {
    type: "snapshot",
    capabilities: {
      sessionSubscriptionsV2: TARGETED_READER_STREAMS,
      boundedDelivery: TARGETED_READER_STREAMS,
      paginatedSessionHistory: TARGETED_READER_STREAMS,
      projects: !LEGACY_WORKSPACES && SHELL_PROJECTS_MODE !== "unsupported",
      createProjectLocations: !LEGACY_WORKSPACES,
      nativeTuiLaunch: true,
      stopBeforeArchive: true,
      ...(UNARCHIVE_RESTART ? { unarchiveAndRestart: true } : {}),
      ...(SESSION_REMINDERS ? { sessionReminders: true } : {}),
      ...(orchestratorRoleSupported ? { orchestratorRole: true } : {}),
      ...(LIST_NOTICES.has("setup") || SHELL_PROJECTS_MODE === "locations" ? { worktreeSetupConfig: true } : {}),
      ...(SHELL_PROJECTS_MODE === "locations" ? { renameProjectLocations: true } : {}),
      ...(SHELL_PROJECTS_MODE === "access" ? { accessScopeManagement: true } : {}),
    },
    runners: FIXTURE_QUERY.has("updates") ? updateMachines(runner, FIXTURE_QUERY.get("updates"))
      : SHELL_SKILLS_MODE === "detail" ? [runner, secondSkillRunner]
      : SHELL_SKILLS_MODE === "notices" ? [noticeStudio, noticeLaptop]
      : shellOfflineRunner ? [runner, shellOfflineRunner, ...(shellOldRunner ? [shellOldRunner] : [])]
        : OFFLINE_MACHINE ? [runner, { ...structuredClone(runner), runnerId: "runner-3", hostname: "build-02",
          displayName: "Build Server 02", status: "offline" as const, providerLogins: undefined }]
          : [runner],
    boxes: ["bulk", "runner-only", "ssh-idle", "ssh-stopped"].includes(FIXTURE_QUERY.get("updates") ?? "") ? [{
      boxId: "box-studio", sshTarget: "test@example.test", runnerId: "studio-2", status: "online",
      lastError: null, createdAt: 1, deployedVersion: "a".repeat(16),
    }] : REMOTE_MACHINE ? [{
      boxId: "box-fixture", sshTarget: "pat@build.example.com", runnerId: runner.runnerId, status: "online",
      lastError: null, createdAt: 1,
    }] : [],
    ...(LEGACY_WORKSPACES || SHELL_PROJECTS_MODE === "unsupported" ? {} : { projects: structuredClone(model.projects) }),
    sessions: ["parked", "resident"].includes(FIXTURE_QUERY.get("updates") ?? "")
      ? [{ ...structuredClone(model.sessions[0]!), runnerId: "studio-1", status: "idle" }]
      : ["ssh-idle", "ssh-stopped"].includes(FIXTURE_QUERY.get("updates") ?? "")
        ? [{ ...structuredClone(model.sessions[0]!), runnerId: "studio-2",
          status: FIXTURE_QUERY.get("updates") === "ssh-idle" ? "idle" : "stopped", pendingApproval: null }]
        : structuredClone([...model.sessions.filter((candidate) => !candidate.archived), ...formerPodMember]),
    ...(ROW_COLUMNS ? { reminders: [rowColumnsReminder()] } : {}),
  };
}

class FixtureSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  private sessionIds = new Set<string>();
  constructor() {
    window.setTimeout(() => {
      this.onopen?.();
      const initial = snapshot();
      if (SESSION_SUMMARIES) {
        this.push({ ...initial, sessions: [], sessionsComplete: false });
        const sessions = initial.sessions.map((session): SessionView => ({
          ...session, projection: "summary", agentCapabilities: undefined,
          worktrees: session.worktrees?.filter((tree) => tree.path === session.worktreePath).map(({ id,path,branch,source,baseRef,defaultBranch,pullRequest }) =>
            ({ id,path,branch,source,baseRef,defaultBranch,pullRequest })),
          queued: undefined, pendingPrompts: undefined, steeringAttempts: undefined,
          pendingApproval: session.pendingApproval ? {
            requestId: session.pendingApproval.requestId, kind: session.pendingApproval.kind,
            title: session.pendingApproval.title, options: [],
          } : null,
        }));
        this.push({ type: "session_snapshot_page", sessions: sessions.slice(0, 1), complete: false });
        this.push({ type: "session_snapshot_page", sessions: sessions.slice(1), complete: true });
      } else if (SHELL_PROJECTS_MODE !== "loading") this.push(initial);
    }, 0);
  }
  send(data: string): void {
    if (!TARGETED_READER_STREAMS) return;
    const message = JSON.parse(data) as UiToControlPlane;
    if (message.type !== "session_subscriptions") return;
    this.sessionIds = new Set(message.sessionIds);
    this.push({ type: "session_subscriptions_applied", revision: message.revision,
      sessionIds: message.sessionIds });
  }
  close() {}
  push(message: ControlPlaneToUi): void {
    if (TARGETED_READER_STREAMS && message.type === "session_event" &&
        !this.sessionIds.has(message.event.sessionId)) return;
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

/**
 * `?connectionLost=1` loses the connection once the snapshot has landed, so the shell keeps the
 * snapshot and shows its connection status. `?connectionLost=refused` loses it to a refused pairing,
 * whose page banner sits above the loaded page (#2105). Every later socket stays connecting until the
 * window hook fails or restores it; `loseConnection` starts the same thing at any time.
 */
const CONNECTION_LOST = FIXTURE_QUERY.get("connectionLost");
let connectionLost = false;
let unansweredSocket: NeverOpenSocket | null = null;
let connectionAttempts = 0;

class NeverOpenSocket implements UiSocket {
  readonly readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {}
}

/** A socket closes once: a second close would schedule a second retry, which no browser does. */
function failUnansweredSocket() {
  const failed = unansweredSocket;
  unansweredSocket = null;
  failed?.onclose?.({ code: 1006 });
}

const connection: UiConnectionRuntime = {
  instanceId: "project-inbox-e2e",
  runtimeKey: "project-inbox-e2e:1",
  createSocket() {
    connectionAttempts += 1;
    if (connectionLost) return unansweredSocket = new NeverOpenSocket();
    if (PAIRING_REQUIRED && deviceToken() !== PAIRING_ACCEPTED_CODE) {
      const unpaired = new NeverOpenSocket();
      window.setTimeout(() => unpaired.onclose?.({ code: 1008 }), 0);
      return unpaired;
    }
    const opened = new FixtureSocket();
    socket = opened;
    if (CONNECTION_LOST) {
      // After the snapshot, and only for a socket the store still holds: StrictMode's first mount
      // detaches its socket's handlers, and losing that one would lose nothing.
      window.setTimeout(() => {
        if (!opened.onclose || connectionLost) return;
        connectionLost = true;
        opened.onclose({ code: CONNECTION_LOST === "refused" ? 1008 : 1006 });
      }, 50);
    }
    return opened;
  },
  // A stored pairing reopens the socket in-process, as the browser runtime's does.
  onCredentialChange(listener) {
    window.addEventListener(DEVICE_TOKEN_CHANGED_EVENT, listener);
    return () => window.removeEventListener(DEVICE_TOKEN_CHANGED_EVENT, listener);
  },
  close() {},
};

const navigation: ViewNavigation = {
  current: () => {
    // `?fullShell=1&path=/skills` opens any destination in the real Shell.
    const fixturePath = new URLSearchParams(window.location.search).get("path");
    const view = (fixturePath ? viewFromPath(fixturePath) : null) ?? { name: "inbox" };
    // With real history, a redirect replaces its own entry as `BrowserNavigation` does, so Back
    // never returns to `/settings/keyboard` (#3023).
    if (FIXTURE_QUERY.get("history") === "1" && fixturePath && viewPath(view) !== fixturePath) {
      const url = new URL(window.location.href);
      url.searchParams.set("path", viewPath(view));
      window.history.replaceState(window.history.state, "", url);
    }
    return view;
  },
  // `&history=1` makes navigation real history (#1947): a push rewrites `path=` in a new entry, and
  // the browser's Back returns to the previous one.
  push(view) {
    if (FIXTURE_QUERY.get("history") !== "1") return;
    const url = new URL(window.location.href);
    url.searchParams.delete("view");
    url.searchParams.set("path", viewPath(view));
    window.history.pushState(null, "", url);
  },
  listen(onView) {
    if (FIXTURE_QUERY.get("history") !== "1") return () => {};
    const listener = () => onView(navigation.current());
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  },
};

function pushSession(value: SessionView): void {
  if (syntheticSessionTails.has(value.id)) syntheticSessionTails.set(value.id, value.messageCount);
  saveModel();
  socket?.push({ type: "session_upsert", session: structuredClone(value) });
}

function upsertSteeringAttempt(value: SessionView, attempt: SteeringAttemptView): void {
  const attempts = value.steeringAttempts ?? [];
  const index = attempts.findIndex((candidate) => candidate.submissionId === attempt.submissionId);
  value.steeringAttempts = index === -1
    ? [...attempts, structuredClone(attempt)]
    : attempts.map((candidate, attemptIndex) => attemptIndex === index ? structuredClone(attempt) : candidate);
  value.updatedAt = Math.max(value.updatedAt + 1, attempt.updatedAt);
}

function pushCanonicalSteeredMessage(
  value: SessionView,
  text: string,
  turnId: string,
  submissionId: string,
): void {
  const seq = value.messageCount + 1;
  value.messageCount = seq;
  value.updatedAt += 1;
  value.lastEventAt = value.updatedAt;
  const event: SessionEvent = {
    id: seq,
    sessionId: value.id,
    seq,
    ts: value.updatedAt,
    payload: { kind: "user_message", text, turnId, submissionId, deliveryIntent: "steer" },
  };
  sessionEvents.set(value.id, [...(sessionEvents.get(value.id) ?? []), event]);
  socket?.push({
    type: "session_event",
    event,
  });
}

function settleSteeringAttempt(
  value: SessionView,
  submissionId: string,
  result: SteeringFixtureResult,
): SteeringAttemptView {
  const existing = value.steeringAttempts?.find((candidate) => candidate.submissionId === submissionId);
  if (!existing) throw new Error(`unknown steering attempt: ${submissionId}`);
  const sourceQueue = existing.sourceQueueId
    ? value.queued?.find((candidate) => candidate.id === existing.sourceQueueId)
    : undefined;
  const queuedPromptId = result.state === "converted_to_queue"
    ? existing.queuedPromptId ?? `queued-${submissionId}`
    : existing.queuedPromptId;
  const attempt: SteeringAttemptView = {
    ...existing,
    state: result.state,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(queuedPromptId ? { queuedPromptId } : {}),
    updatedAt: existing.updatedAt + 1,
  };

  if (existing.source === "queued") {
    if (result.state === "accepted") {
      value.queued = value.queued?.filter((candidate) => candidate.id !== existing.sourceQueueId);
    } else if (sourceQueue) {
      sourceQueue.steeringState = result.state === "uncertain" ? "uncertain" : undefined;
    }
  } else if (result.state === "converted_to_queue" && !value.queued?.some((candidate) => candidate.id === queuedPromptId)) {
    value.queued = [...(value.queued ?? []), { id: queuedPromptId!, text: existing.text }];
  }

  upsertSteeringAttempt(value, attempt);
  if (result.state === "accepted" && result.emitCanonicalEvent !== false) {
    pushCanonicalSteeredMessage(value, existing.text, existing.turnId, existing.submissionId);
  }
  pushSession(value);
  return structuredClone(attempt);
}

let descendantRequestRows: DescendantRequestView[] = [];
let descendantRequestCallCount = 0;
let deferNextDescendantRequest = false;
let failNextDescendantRequest = false;
let pendingDescendantRequestSettlement: (() => void) | null = null;

function descendantRequestFixture(): DescendantRequestView {
  return {
    sessionId: "session-descendant-request",
    sessionTitle: "Descendant Request Fixture",
    runnerId: runner.runnerId,
    runnerOnline: true,
    eventEpoch: 1,
    createdAt: Date.now(),
    responseOwner: "human",
    occurrenceId: "descendant-request-occurrence",
    request: {
      requestId: "descendant-request-question",
      occurrenceId: "descendant-request-occurrence",
      kind: "question",
      title: "Question",
      options: [],
      questions: [{ id: "next", question: "What should happen next?", options: [] }],
    },
  };
}

/** `scenario=session-tools` (#2844): a deploy approval and a question waiting on two child sessions. */
function sessionToolsRequests(): DescendantRequestView[] {
  const child = (id: string, sessionTitle: string, request: DescendantRequestView["request"]): DescendantRequestView => ({
    sessionId: `session-tools-${id}`, sessionTitle, runnerId: runner.runnerId, runnerOnline: true, eventEpoch: 1,
    createdAt: Date.now(), responseOwner: "human", occurrenceId: `session-tools-${id}-occurrence`, request,
  });
  return [
    child("deploy", "Deploy Pipeline", { requestId: "session-tools-deploy", kind: "permission", title: "Run the deploy script", options: [] }),
    child("docs", "Docs Subagent", {
      requestId: "session-tools-docs", kind: "question", title: "Question", options: [],
      questions: [{ id: "tone", question: "Which tone should the guide use?", options: [] }],
    }),
  ];
}
if (SESSION_TOOLS) descendantRequestRows = sessionToolsRequests();

/**
 * Agent Skills in the real Shell (#1947). `?skills=` picks the library: the default is a small one
 * whose first skill has a SKILL.md long enough to scroll and an assignments table as its widest
 * child; `many` has 40 skills, so the list scrolls on its own; `empty`, `loading` and `error` are the
 * §12 states.
 */
const SHELL_SKILLS_MODE = FIXTURE_QUERY.get("skills");
const SHELL_SKILL_NAMES = ["code-review", "release-notes", "triage-helper", "using-wollipog", "dependency-audit", "writing-tests"];
/**
 * `list` (#1961): descriptions that are empty, 20 characters, the built-in `orchestrate-issues`
 * description and 1,024 characters with line breaks, one equal to its name, and every attention
 * state (a failed link, an edited copy, a held Git update), a Platform group and orphaned copies.
 */
const SHELL_LIST_GIT_SOURCE = { url: "https://github.com/example/skills.git", ref: "main", subdirectory: "lint-rules", path: "lint-rules", commit: "4c1d".padEnd(40, "0") };
const SHELL_LIST_LONG_END = "\nFinally, it archives the run.";
const SHELL_LIST_LONG = Array.from({ length: 16 }, (_, index) =>
  `Step ${index + 1}: read the whole change, then check it against the team's written conventions.`)
  .join("\n").slice(0, 1_024 - SHELL_LIST_LONG_END.length) + SHELL_LIST_LONG_END;
const SHELL_LIST_SKILLS = [
  { name: "orchestrate-issues", description: "Coordinate explicitly requested Wollipog child-session issue campaigns through merge, cleanup, recursive follow-ups, and archival. Use only when the user invokes this skill or explicitly asks to orchestrate or delegate issue implementation across sessions. A request to claim, implement, or fix multiple issues alone stays in the current session and does not trigger this skill. Do not trigger merely because the issues concern Orchestrator features.",
    builtIn: { release: "0.29.1", heldUpdate: null }, recommendation: { dismissed: false }, assignmentCount: 0 },
  { name: "using-wollipog", description: "Operate Wollipog sessions from inside an agent session.", builtIn: { release: "0.29.1", heldUpdate: null },
    recommendation: { dismissed: true }, assignmentCount: 0 },
  { name: "code-review", description: "", assignmentCount: 1 },
  { name: "deploy-bot", description: "Ships signed builds", assignmentCount: 1, groupId: "group-platform" },
  { name: "review-checklist", description: SHELL_LIST_LONG, assignmentCount: 1 },
  { name: "release-notes", description: "Writes release notes from merged pull requests.", assignmentCount: 1 },
  { name: "lint-rules", description: "Keeps the team's lint rules current.", assignmentCount: 2, groupId: "group-platform",
    gitSource: SHELL_LIST_GIT_SOURCE,
    gitAutoUpdate: { enabled: true, held: { commit: "9e2a".padEnd(40, "0"), reason: "scripts" as const, scriptPaths: ["scripts/fix.sh"], heldAt: 1_700_000_000_000 } } },
  { name: "qa", description: "QA", assignmentCount: 0 },
].map((skill, index) => ({
  id: `skill-${index + 1}`,
  latestVersion: { id: `v${index + 1}`, digest: `${(index + 1).toString(16).padStart(4, "0")}`.padEnd(64, "a"), createdAt: 1_700_000_000_000 },
  ...skill,
}));
const shellListTarget = (name: string) => ({ name, versionDigest: "d1", targets: [{ agentId: "codex", invocation: "agent" as const }] });
const SHELL_LIST_MACHINE = {
  removalReporting: "supported" as const, driftReporting: "supported" as const, keptAsideReporting: "supported" as const,
  desired: ["deploy-bot", "release-notes", "code-review", "review-checklist", "lint-rules"].map(shellListTarget),
  reported: {
    deployed: [
      { name: "deploy-bot", digest: "d1", links: [{ agentId: "codex", status: "error" as const, detail: "Permission denied" }] },
      ...["release-notes", "code-review", "review-checklist", "lint-rules"].map((name) => ({ name, digest: "d1", links: [{ agentId: "codex", status: "linked" as const }] })),
    ],
    drift: [
      { name: "release-notes", digest: "d1", variant: "agent" as const, observedDigest: "e1".padEnd(64, "0") },
      { name: "deploy-bot", digest: "d1", variant: "agent" as const, observedDigest: "e2".padEnd(64, "0") },
    ],
    unmanaged: [],
    updatedAt: 1_700_000_000_000,
  },
  orphaned: [
    { kind: "deleted_skill" as const, name: "retired-lint", digest: "d0".padEnd(64, "0"), variant: "agent" as const, observedDigest: "e3".padEnd(64, "0") },
    { kind: "deleted_skill" as const, name: "old-triage", digest: "d0".padEnd(64, "0"), variant: "manual" as const, observedDigest: "e4".padEnd(64, "0") },
  ],
};
/**
 * `overview` (#1971): the Library Overview's case, one deployment error, one edited copy, one held
 * Git update and four orphaned copies, with a recommended built-in skill and recent versions and
 * assignment changes. `healthy` is the same library with nothing to review, all assigned, and an
 * offline second machine. Both name their machines and keep Assign and Dismiss in memory.
 * `overview` with `skillErrors=1` (#2282) adds the Deployment errors no link reports as Error: a
 * conflict on `code-review`, a Manual Only target Codex can't run on `triage-helper` and an
 * unsupported link on `writing-tests`.
 */
const SHELL_OVERVIEW = SHELL_SKILLS_MODE === "overview" || SHELL_SKILLS_MODE === "healthy";
const SHELL_OVERVIEW_DEPLOY_ERRORS = SHELL_SKILLS_MODE === "overview" && FIXTURE_QUERY.get("skillErrors") === "1";
const SHELL_OVERVIEW_LINKS: Record<string, { status: "conflict" | "unsupported"; detail: string } | null> = SHELL_OVERVIEW_DEPLOY_ERRORS ? {
  "code-review": { status: "conflict", detail: "an unmanaged file or directory already exists at ~/.codex/skills/code-review" },
  "triage-helper": null,
  "writing-tests": { status: "unsupported", detail: "this agent's driver does not support managed skills" },
} : {};
const SHELL_OVERVIEW_NOW = Date.now();
const shellAgo = (minutes: number) => SHELL_OVERVIEW_NOW - minutes * 60_000;
const SHELL_OVERVIEW_SKILLS = [
  { name: "deploy-bot", description: "Ships signed builds to the release channel.", groupId: "group-platform", assignmentCount: 1,
    latestVersion: { versionNumber: 4, note: "Sign builds with the release key", createdAt: shellAgo(26 * 60) } },
  { name: "release-notes", description: "Writes release notes from merged pull requests.", groupId: "group-writing", assignmentCount: 1,
    latestVersion: { versionNumber: 2, createdAt: shellAgo(3 * 24 * 60) } },
  { name: "lint-rules", description: "Keeps the team's lint rules current.", groupId: "group-platform", assignmentCount: 1,
    gitSource: SHELL_LIST_GIT_SOURCE,
    ...(SHELL_SKILLS_MODE === "overview"
      ? { gitAutoUpdate: { enabled: true, held: { commit: "9e2a".padEnd(40, "0"), reason: "scripts" as const, scriptPaths: ["scripts/fix.sh"], heldAt: shellAgo(90) } } }
      : { gitAutoUpdate: { enabled: true, held: null } }),
    latestVersion: { versionNumber: 7, note: "Automatic update from Git commit 4c1d000", createdAt: shellAgo(5 * 24 * 60) } },
  { name: "code-review", description: "Reviews a pull request against the team's conventions.", groupId: "group-review", assignmentCount: 2,
    lastAssignmentChangedAt: shellAgo(2 * 60), latestVersion: { versionNumber: 5, createdAt: shellAgo(6 * 24 * 60) } },
  { name: "review-checklist", description: "The checklist a reviewer walks before approving.", groupId: "group-review", assignmentCount: 1,
    latestVersion: { versionNumber: 3, note: "Add migration and test-coverage checks", createdAt: shellAgo(40) } },
  { name: "triage-helper", description: "Labels and routes new issues.", assignmentCount: 1,
    latestVersion: { versionNumber: 1, createdAt: shellAgo(9 * 24 * 60) } },
  { name: "writing-tests", description: "Writes focused tests for a change.", groupId: "group-writing", assignmentCount: 1,
    latestVersion: { versionNumber: 2, createdAt: shellAgo(12 * 24 * 60) } },
  { name: "using-wollipog", description: "Operate Wollipog sessions from inside an agent session.",
    builtIn: { release: "0.29.1", heldUpdate: null }, recommendation: { dismissed: false },
    assignmentCount: SHELL_SKILLS_MODE === "overview" ? 0 : 1, latestVersion: { versionNumber: 1, createdAt: shellAgo(20 * 24 * 60) } },
].map((skill, index) => ({
  id: `skill-${index + 1}`,
  ...skill,
  latestVersion: { id: `v${index + 1}`, digest: `${(index + 1).toString(16).padStart(4, "0")}`.padEnd(64, "a"), ...skill.latestVersion },
}));
const SHELL_OVERVIEW_GROUPS = [
  { id: "group-platform", name: "Platform", sortOrder: 1 },
  { id: "group-review", name: "Review", sortOrder: 2 },
  { id: "group-writing", name: "Writing", sortOrder: 3 },
];
const shellOverviewMachine = () => {
  const healthy = SHELL_SKILLS_MODE === "healthy";
  const names = SHELL_OVERVIEW_SKILLS.filter((skill) => skill.assignmentCount > 0).map((skill) => skill.name);
  return {
    removalReporting: "supported" as const, driftReporting: "supported" as const, keptAsideReporting: "supported" as const,
    desired: names.map((name) => name === "triage-helper" && SHELL_OVERVIEW_DEPLOY_ERRORS
      ? { ...shellListTarget(name), targets: [{ agentId: "codex", invocation: "manual" as const }] }
      : shellListTarget(name)),
    reported: {
      // The runner skips a Manual Only target Codex can't run, so it reports no link for it.
      deployed: names.map((name) => ({ name, digest: "d1", links: SHELL_OVERVIEW_LINKS[name] === null ? [] : [{ agentId: "codex",
        ...(name === "deploy-bot" && !healthy ? { status: "error" as const, detail: "Permission denied writing ~/.codex/skills/deploy-bot" }
          : SHELL_OVERVIEW_LINKS[name] ?? { status: "linked" as const }) }] })),
      drift: healthy ? [] : [{ name: "release-notes", digest: "d1", variant: "agent" as const, observedDigest: "e1".padEnd(64, "0") }],
      unmanaged: [],
      updatedAt: SHELL_OVERVIEW_NOW,
    },
    orphaned: healthy ? [] : ["retired-lint", "old-triage", "draft-notes", "legacy-review"].map((name, index) => ({
      kind: "deleted_skill" as const, name, digest: "d0".padEnd(64, "0"), variant: "agent" as const, observedDigest: `e${index + 3}`.padEnd(64, "0"),
    })),
  };
};
/** The overview's offline second machine. */
const SHELL_PROJECTS_MACHINES = ["nine", "many", "attention", "healthy", "two", "locations"].includes(SHELL_PROJECTS_MODE ?? "");
/** The `locations` fixture's machine whose runner predates setup-file checks. */
const shellOldRunner: RunnerView | null = SHELL_PROJECTS_MODE === "locations"
  ? { ...structuredClone(runner), runnerId: "runner-3", hostname: "old-laptop", displayName: "Old Laptop", protocolVersion: 140,
    providerLogins: undefined, workspaces: [{ id: "legacy-workspace", name: "legacy", path: "/repos/legacy" }] }
  : null;
const shellOfflineRunner: RunnerView | null = SHELL_OVERVIEW || SCENARIO === "preview-bar" || SHELL_PROJECTS_MACHINES
  ? { ...structuredClone(runner), runnerId: "runner-2", hostname: "studio-workstation", displayName: "Studio Workstation", status: "offline",
    providerLogins: undefined }
  : null;
if (SHELL_OVERVIEW || SHELL_PROJECTS_MACHINES) runner.displayName = "Build Machine";
// The Projects fixtures' folders are on their machines, so a project there can start sessions.
if (SHELL_PROJECTS_MACHINES) {
  for (const location of shellProjects(40).flatMap((candidate) => candidate.locations)) {
    if (location.runnerId !== runner.runnerId || runner.workspaces.some((workspace) => workspace.id === location.workspaceId)) continue;
    runner.workspaces.push({ id: location.workspaceId, name: location.name, path: location.path });
  }
  runner.workspaces.push(SHELL_SECOND_DOCS_WORKSPACE);
  if (SHELL_PROJECTS_MODE === "locations") {
    for (const location of locationProjects()[0]!.locations.filter((value) => value.runnerId === runner.runnerId)) {
      runner.workspaces.push({ id: location.workspaceId, name: location.name, path: location.path });
    }
  }
}
const shellSkills = SHELL_SKILLS_MODE === "empty" ? [] : SHELL_SKILLS_MODE === "list" ? SHELL_LIST_SKILLS : SHELL_OVERVIEW ? SHELL_OVERVIEW_SKILLS : Array.from(
  { length: SHELL_SKILLS_MODE === "many" ? 40 : SHELL_SKILL_NAMES.length },
  (_, index) => ({
    id: `skill-${index + 1}`,
    name: SHELL_SKILL_NAMES[index] ?? `team-skill-${String(index + 1).padStart(2, "0")}`,
    description: index % 3 === 2 ? undefined : `Guides an agent through ${SHELL_SKILL_NAMES[index] ?? "a team task"} the way this team does it.`,
    latestVersion: { id: `v${index + 1}`, digest: `${(index + 1).toString(16).padStart(4, "0")}`.padEnd(64, "a"), createdAt: 1_700_000_000_000 },
    assignmentCount: index === 0 ? 3 : 0,
  }));
const shellSkillMarkdown = (name: string) => [
  "---", `name: ${name}`, "---", "",
  ...Array.from({ length: 24 }, (_, index) => `${index + 1}. Step ${index + 1}: read the change, check it against the team's conventions, and write down what you found before moving on.`),
].join("\n");
/**
 * `?skills=detail` (#1962): the skill detail's header cases. The first skill carries the real
 * orchestrate-issues description (about 450 characters) in a group; the second the longest
 * description the protocol allows, 1,024 characters with line breaks; then a Git skill whose
 * description fits in two lines, a built-in skill, and a machine snapshot. Every version is numbered.
 * `&numbers=0` answers as a control plane from before version numbers.
 */
const SHELL_DETAIL_NUMBERS = FIXTURE_QUERY.get("numbers") !== "0";
const ORCHESTRATE_DESCRIPTION = "Coordinate explicitly requested Wollipog child-session issue campaigns through merge, cleanup, " +
  "recursive follow-ups, and archival. Use only when the user invokes this skill or explicitly asks to orchestrate or " +
  "delegate issue implementation across sessions. A request to claim, implement, or fix multiple issues alone stays in the " +
  "current session and does not trigger this skill. Do not trigger merely because the issues concern Orchestrator features.";
const MAXIMUM_DESCRIPTION = (() => {
  const lines = [
    "Plans a release from the merged pull requests since the last tag.",
    "Groups them by area, flags anything that changes a protocol or a migration, and drafts notes in the team's voice.",
    "",
    "Steps: read the changelog, list the merged pull requests, check each for a migration, a protocol bump or a new setting, " +
      "and write one line per change a user would notice.",
    "Never publish; hand the draft back for review.",
  ];
  let text = lines.join("\n");
  const filler = " Keep each line short, name the change in user terms, and link the pull request.";
  while (text.length < 1024) text += filler.slice(0, 1024 - text.length);
  return text;
})();
const detailVersion = (index: number, number: number) => ({
  id: `skillv_${index}`, digest: `${index.toString(16).padStart(4, "0")}`.padEnd(64, "c"), createdAt: 1_700_000_000_000,
  ...(SHELL_DETAIL_NUMBERS ? { versionNumber: number } : {}),
});
const detailGitSource = { url: "https://github.com/example/skills.git", ref: "main", subdirectory: "skills", path: "skills/code-review", commit: "a".repeat(40) };
const detailSkills = [
  { id: "skill-1", name: "orchestrate-issues", description: ORCHESTRATE_DESCRIPTION, groupId: "group-1",
    latestVersion: detailVersion(1, 3), assignmentCount: 3, updatedAt: Date.now() - 4 * 60_000 },
  { id: "skill-2", name: "release-planner", description: MAXIMUM_DESCRIPTION, latestVersion: detailVersion(2, 7), updatedAt: Date.now() - 2 * 3_600_000 },
  { id: "skill-3", name: "code-review", description: "Reviews a change against the team's conventions before it merges.",
    gitSource: detailGitSource, gitAutoUpdate: { enabled: false }, latestVersion: { ...detailVersion(3, 12), gitSource: detailGitSource },
    updatedAt: Date.now() - 26 * 3_600_000 },
  { id: "skill-4", name: "using-wollipog", description: "Operate Wollipog sessions from inside an agent session.",
    builtIn: { release: "0.29.1", heldUpdate: null }, recommendation: { dismissed: false }, assignmentCount: 1,
    latestVersion: detailVersion(4, 2), updatedAt: Date.now() - 3 * 86_400_000 },
  { id: "skill-5", name: "machine-notes", description: "Notes an agent keeps about this machine: which toolchains are " +
      "installed, where the caches live, and which services must be running before a build starts.",
    latestVersion: { ...detailVersion(5, 1), machineSource: { runnerId: "runner-1", sourceDirectory: ".codex/skills", name: "machine-notes",
      digest: "e".repeat(64), importedAt: 1_700_000_000_000 } }, updatedAt: Date.now() - 9 * 86_400_000 },
];
const detailFiles = (name: string) => [
  { path: "SKILL.md", content: shellSkillMarkdown(name), encoding: "utf8" as const },
  { path: "references/checklist.md", content: "- Read the change.\n", encoding: "utf8" as const },
  { path: "scripts/check.sh", content: "#!/bin/sh\n", encoding: "utf8" as const },
];
/** A second machine, so Deployment and the Orphaned Copies pane show what divides one machine from the next. */
const secondSkillRunner: RunnerView = {
  ...runner, runnerId: "runner-2", hostname: "build-box", displayName: "Build Box", workspaces: [],
};
const detailMode = SHELL_SKILLS_MODE === "detail";
/**
 * `&groupRules=1` (#1982): Campaigns is an owned group with three rules: a Manual Only one for Codex
 * on the fixture runner (which Codex can't run), one for every agent, and one turned off on Build Box.
 * `release-planner` joins the group too, so one skill has only group rules.
 */
const detailGroupRules = detailMode && FIXTURE_QUERY.has("groupRules");
if (detailGroupRules) Object.assign(detailSkills[1]!, { groupId: "group-1" });
const detailGroup = {
  id: "group-1", name: "Campaigns", sortOrder: 0,
  ...(detailGroupRules ? { scope: { organizationId: "org_personal", owner: { kind: "organization" as const } } } : {}),
};
const detailGroupAssignments = detailGroupRules ? [
  { id: "group-rule-1", groupId: "group-1", scopeKind: "runner" as const, runnerId: "runner-1",
    agentSelector: { kind: "agent" as const, agentId: "codex" }, enabled: true, invocation: "manual" as const },
  { id: "group-rule-2", groupId: "group-1", scopeKind: "instance" as const, agentSelector: { kind: "all" as const }, enabled: true, invocation: "agent" as const },
  { id: "group-rule-3", groupId: "group-1", scopeKind: "runner" as const, runnerId: "runner-2",
    agentSelector: { kind: "all" as const }, enabled: false, invocation: "agent" as const },
] : [];
/**
 * `?skills=notices` (#1972): one skill per notice the slot under the header can show. `collect` has a
 * Manual Only rule that Codex and Pi cannot run, and also an edited copy, which takes the slot once
 * the rule is fixed; `lint-rules` an edited Claude Code copy; `fetch-docs` a held Git update;
 * `using-wollipog` a recommended built-in skill whose release update is held; `orchestrate-issues`
 * a recommendation; and `deploy-bot` a machine's own deployment error. Assignments, dismissals and
 * rule changes apply to the fixture, so each notice clears the way it would. `&olderCopy=1` (#2291):
 * `lint-rules`' edited copy is of v2, an older version than its latest v3.
 */
const noticesMode = SHELL_SKILLS_MODE === "notices";
const noticeOlderCopy = noticesMode && FIXTURE_QUERY.get("olderCopy") === "1";
/** `&deployment=1` (#1981): the Studio also has six ACP agents that can't receive managed skills,
 * container and cloud targets, and `deploy-bot`'s error is a long one. */
const deploymentExtras = noticesMode && FIXTURE_QUERY.has("deployment");
/** `&deployment=1&directRules=1` (#2287): `collect` also has a direct rule for the Studio's Qwen Code,
 * which can't receive managed skills, and a Manual Only rule for Codex on the Travel Laptop. */
const noticeDirectRules = deploymentExtras && FIXTURE_QUERY.has("directRules");
const noticeAgent = (id: string, name: string, driver: "claude-code" | "codex" | "pi" | "acp") => ({
  id, name, command: id, args: [], env: {}, driver, context: { kind: "native" as const }, available: true,
});
const noticeTarget = (id: string, name: string, adapter: "host" | "container" | "cloud") => ({
  id, runnerId: "runner-studio", name, kind: adapter === "host" ? "local" as const : adapter, workspaceStrategy: "worktree" as const, adapter,
  boundaries: { filesystem: adapter === "host" ? "worktree" as const : adapter === "cloud" ? "snapshot" as const : "container" as const,
    network: "deny" as const, secrets: "none" as const, billing: "none" as const },
  available: true,
});
const noticeStudio: RunnerView = {
  ...runner, runnerId: "runner-studio", hostname: "studio", displayName: "Studio Workstation", workspaces: [],
  agents: [noticeAgent("claude", "Claude Code", "claude-code"), noticeAgent("codex", "Codex", "codex"), noticeAgent("pi", "Pi", "pi"),
    ...(deploymentExtras ? [noticeAgent("qwen-code", "Qwen Code", "acp"),
      ...["Goose", "Amp", "Cursor", "Aider", "Kiro"].map((name) => noticeAgent(name.toLowerCase(), name, "acp"))] : [])],
  ...(deploymentExtras ? { executionTargets: [noticeTarget("studio-host", "Runner Host", "host"),
    noticeTarget("studio-container", "Offline Container", "container"), noticeTarget("studio-cloud", "Cloud Sandbox", "cloud")] } : {}),
};
const noticeLaptop: RunnerView = {
  ...noticeStudio, runnerId: "runner-laptop", hostname: "laptop", displayName: "Travel Laptop", status: "offline",
  agents: noticeStudio.agents.slice(0, 2), executionTargets: undefined,
};
const noticeVersion = (index: number, number: number) => ({
  id: `skillv_n${index}`, digest: `${index.toString(16).padStart(4, "0")}`.padEnd(64, "b"), createdAt: 1_700_000_000_000, versionNumber: number,
});
const noticeGitSource = { url: "https://github.com/example/skills.git", ref: "main", subdirectory: "fetch-docs", path: "fetch-docs", commit: "a1b2".padEnd(40, "0") };
const noticeSkills = [
  { id: "skill-n1", name: "collect", description: "Collects build artifacts and uploads them for review.", latestVersion: noticeVersion(1, 4),
    assignmentCount: noticeDirectRules ? 3 : 1 },
  { id: "skill-n2", name: "lint-rules", description: "Keeps the team's lint rules current.", latestVersion: noticeVersion(2, 3), assignmentCount: 1 },
  { id: "skill-n3", name: "fetch-docs", description: "Fetches vendor documentation into the workspace.", gitSource: noticeGitSource,
    gitAutoUpdate: { enabled: true, intervalMs: 3_600_000, checkedAt: 1_700_000_000_000, checkedCommit: "c3d4e5f6a7b8".padEnd(40, "9"),
      held: { commit: "c3d4e5f6a7b8".padEnd(40, "9"), reason: "scripts" as const, scriptPaths: ["scripts/collect.sh", "tool.py"], heldAt: 1_700_000_000_000 } },
    latestVersion: { ...noticeVersion(3, 6), gitSource: noticeGitSource }, assignmentCount: 1 },
  { id: "skill-n4", name: "using-wollipog", description: "Operate Wollipog sessions from inside an agent session.",
    builtIn: { release: "0.29.1", heldUpdate: { release: "0.30.0", digest: "f".repeat(64) } } as { release: string; heldUpdate: { release: string; digest: string } | null },
    recommendation: { dismissed: false }, latestVersion: noticeVersion(4, 2), assignmentCount: 0 },
  { id: "skill-n5", name: "orchestrate-issues", description: ORCHESTRATE_DESCRIPTION, builtIn: { release: "0.29.1", heldUpdate: null },
    recommendation: { dismissed: false }, latestVersion: noticeVersion(5, 1), assignmentCount: 0 },
  { id: "skill-n6", name: "deploy-bot", description: "Ships signed builds.", latestVersion: noticeVersion(6, 9), assignmentCount: 1 },
].map((skill, index) => ({ ...skill, updatedAt: Date.now() - (index + 1) * 3_600_000 }));
type NoticeRule = { id: string; skillId: string; scopeKind: "instance" | "runner"; runnerId?: string; agentSelector: { kind: string; driver?: string; agentId?: string };
  enabled: boolean; invocation: "agent" | "manual"; updatedAt: number };
const noticeRules: NoticeRule[] = [
  { id: "rule-collect", skillId: "skill-n1", scopeKind: "instance", agentSelector: { kind: "all" }, enabled: true, invocation: "manual", updatedAt: 1 },
  { id: "rule-lint", skillId: "skill-n2", scopeKind: "instance", agentSelector: { kind: "driver", driver: "claude-code" }, enabled: true, invocation: "manual", updatedAt: 1 },
  { id: "rule-fetch", skillId: "skill-n3", scopeKind: "instance", agentSelector: { kind: "all" }, enabled: true, invocation: "agent", updatedAt: 1 },
  { id: "rule-deploy", skillId: "skill-n6", scopeKind: "runner", runnerId: "runner-studio", agentSelector: { kind: "driver", driver: "codex" }, enabled: true, invocation: "agent", updatedAt: 1 },
  ...(noticeDirectRules ? [
    { id: "rule-collect-qwen-code", skillId: "skill-n1", scopeKind: "runner" as const, runnerId: "runner-studio", agentSelector: { kind: "agent", agentId: "qwen-code" },
      enabled: true, invocation: "agent" as const, updatedAt: 1 },
    { id: "rule-collect-laptop", skillId: "skill-n1", scopeKind: "runner" as const, runnerId: "runner-laptop", agentSelector: { kind: "driver", driver: "codex" },
      enabled: true, invocation: "manual" as const, updatedAt: 1 },
  ] : []),
];
/** What a machine is told to deploy, from the fixture's rules, as the control plane resolves them. */
const noticeDesired = (machine: RunnerView) => noticeSkills.flatMap((skill) => {
  const rules = noticeRules.filter((rule) => rule.skillId === skill.id && (rule.scopeKind === "instance" || rule.runnerId === machine.runnerId));
  // The control plane targets only agents that can receive managed skills.
  const targets = machine.agents.filter((agent) => agent.driver !== "acp").flatMap((agent) => {
    const winner = rules.filter((rule) => rule.agentSelector.kind === "all" || rule.agentSelector.driver === agent.driver ||
      rule.agentSelector.agentId === agent.id)
      .sort((a, b) => Number(b.scopeKind === "runner") - Number(a.scopeKind === "runner") ||
        Number(b.agentSelector.kind !== "all") - Number(a.agentSelector.kind !== "all"))[0];
    return winner?.enabled ? [{ agentId: agent.id, invocation: winner.invocation }] : [];
  });
  return targets.length ? [{ name: skill.name, versionDigest: skill.latestVersion.digest, targets }] : [];
});
const noticeMachine = (runnerId: string) => {
  const machine = runnerId === noticeStudio.runnerId ? noticeStudio : noticeLaptop;
  const desired = noticeDesired(machine);
  const studio = machine === noticeStudio;
  return structuredClone({
    removalReporting: "supported" as const, driftReporting: "supported" as const, keptAsideReporting: "supported" as const,
    desired,
    reported: {
      deployed: desired.map((entry) => ({ name: entry.name, digest: entry.versionDigest, links: entry.targets.map((target) =>
        studio && entry.name === "deploy-bot"
          ? { agentId: target.agentId, status: "error" as const, detail: deploymentExtras
            ? "Permission denied: ~/.codex/skills/deploy-bot is owned by root, so the runner could not replace the link with the library's version. Change the folder's owner or remove it, then sync again."
            : "Permission denied: ~/.codex/skills/deploy-bot is owned by root." }
          // As the runner reports it: only Claude Code can enforce manual-only invocation.
          : target.invocation === "manual" && target.agentId !== "claude"
            ? { agentId: target.agentId, status: "unsupported" as const, detail: "Manual-only invocation is not supported for this agent." }
            : { agentId: target.agentId, status: "linked" as const }) })),
      drift: studio ? [
        { name: "lint-rules", digest: noticeOlderCopy ? noticeLintRulesV2.digest : noticeSkills[1]!.latestVersion.digest,
          variant: "manual" as const, observedDigest: "e2".padEnd(64, "0"), held: true },
        { name: "collect", digest: noticeSkills[0]!.latestVersion.digest, variant: "manual" as const, observedDigest: "e1".padEnd(64, "0"), held: true },
      ] : [],
      unmanaged: [],
      updatedAt: Date.now() - 5 * 60_000,
    },
  });
};
/** `lint-rules`' version 2, which `&olderCopy=1` deploys and edits. */
const noticeLintRulesV2 = { id: "skillv_n2_2", digest: "0002".padEnd(64, "c"), createdAt: 1_699_000_000_000, versionNumber: 2 };
const noticesApi = {
  listSkillVersions: async (id: string) => {
    const skill = noticeSkills.find((candidate) => candidate.id === id);
    if (!skill) throw new Error("HTTP 404: skill not found");
    return { versions: [structuredClone(skill.latestVersion), ...(id === "skill-n2" ? [{ ...noticeLintRulesV2 }] : [])], nextCursor: null };
  },
  listSkills: async () => ({ skills: structuredClone(noticeSkills) }),
  listSkillGroups: async () => ({ groups: [] }),
  getSkill: async (id: string) => {
    const skill = noticeSkills.find((candidate) => candidate.id === id);
    if (!skill) throw new Error("HTTP 404: skill not found");
    return { skill: structuredClone(skill), latestVersion: { ...structuredClone(skill.latestVersion), files: detailFiles(skill.name) } };
  },
  getMachineSkillVersionPolicy: async () => ({ policy: null }),
  listSkillAssignments: async (skillId?: string) => ({ assignments: structuredClone(noticeRules.filter((rule) => rule.skillId === skillId)) }),
  runnerSkills: async (runnerId: string) => noticeMachine(runnerId),
  syncRunnerSkills: async (runnerId: string) => noticeMachine(runnerId).reported,
  createSkillAssignment: async (body: Omit<NoticeRule, "id" | "enabled" | "updatedAt">) => {
    const rule: NoticeRule = { ...body, id: `rule-${noticeRules.length + 1}`, enabled: true, updatedAt: Date.now() };
    noticeRules.push(rule);
    const skill = noticeSkills.find((candidate) => candidate.id === body.skillId)!;
    skill.assignmentCount += 1;
    return { assignment: structuredClone(rule) };
  },
  updateSkillAssignment: async (id: string, body: Partial<Pick<NoticeRule, "enabled" | "invocation" | "agentSelector">>) => {
    const rule = noticeRules.find((candidate) => candidate.id === id)!;
    Object.assign(rule, body, { updatedAt: Date.now() });
    return { assignment: structuredClone(rule) };
  },
  setSkillRecommendationDismissed: async (id: string, dismissed: boolean) => {
    const skill = noticeSkills.find((candidate) => candidate.id === id)!;
    skill.recommendation = { dismissed };
    return { skill: structuredClone(skill) };
  },
};
const shellSkillsApi = {
  listSkills: async () => {
    if (SHELL_SKILLS_MODE === "loading") return new Promise<never>(() => {});
    if (SHELL_SKILLS_MODE === "error") throw new Error("HTTP 503: skill library unavailable (GET /api/skills)");
    return { skills: structuredClone(detailMode ? detailSkills : shellSkills) };
  },
  listSkillGroups: async () => ({ groups: detailMode ? [structuredClone(detailGroup)]
    : SHELL_SKILLS_MODE === "list" ? [{ id: "group-platform", name: "Platform", sortOrder: 1 }]
    : SHELL_OVERVIEW ? SHELL_OVERVIEW_GROUPS : [] }),
  getSkill: async (id: string) => {
    if (detailMode) {
      const skill = detailSkills.find((candidate) => candidate.id === id);
      if (!skill) throw new Error("HTTP 404: skill not found");
      return { skill: structuredClone(skill), latestVersion: { ...structuredClone(skill.latestVersion), files: detailFiles(skill.name) } };
    }
    const skill = shellSkills.find((candidate) => candidate.id === id);
    if (!skill) throw new Error("HTTP 404: skill not found");
    return {
      skill: structuredClone(skill),
      latestVersion: { ...skill.latestVersion, files: [{ path: "SKILL.md", content: shellSkillMarkdown(skill.name), encoding: "utf8" as const }] },
    };
  },
  ...(detailMode ? {
    getMachineSkillVersionPolicy: async () => ({ policy: null }),
    listSkillGroupAssignments: async () => ({ assignments: structuredClone(detailGroupAssignments) }),
  } : {}),
  listSkillAssignments: async (skillId?: string) => ({ assignments: skillId !== "skill-1" ? [] : [
    { id: "assignment-1", skillId, scopeKind: "instance" as const, agentSelector: { kind: "all" as const }, enabled: true, invocation: "agent" as const },
    { id: "assignment-2", skillId, scopeKind: "runner" as const, runnerId: "runner-1",
      agentSelector: { kind: "driver" as const, driver: "claude-code" }, enabled: true, invocation: "manual" as const },
    { id: "assignment-3", skillId, scopeKind: "runner" as const, runnerId: "runner-1",
      agentSelector: { kind: "all" as const }, enabled: false, invocation: "agent" as const },
  ] }),
  runnerSkills: async (runnerId?: string) => SHELL_SKILLS_MODE === "list"
    ? structuredClone(SHELL_LIST_MACHINE)
    : SHELL_OVERVIEW && runnerId === "runner-1"
      ? shellOverviewMachine()
      : { desired: [], reported: null, removalReporting: "unknown" as const },
  ...(SHELL_OVERVIEW ? {
    createSkillAssignment: async (body: { skillId: string }) => {
      const skill = SHELL_OVERVIEW_SKILLS.find((candidate) => candidate.id === body.skillId)!;
      skill.assignmentCount += 1;
      Object.assign(skill, { lastAssignmentChangedAt: Date.now() });
      return { assignment: { id: `assignment-${skill.id}-${skill.assignmentCount}`, enabled: true, ...body } };
    },
    setSkillRecommendationDismissed: async (skillId: string, dismissed: boolean) => {
      const skill = SHELL_OVERVIEW_SKILLS.find((candidate) => candidate.id === skillId)!;
      Object.assign(skill, { recommendation: { dismissed } });
      return { skill: structuredClone(skill) };
    },
  } : {}),
};

function switchAccountOption(
  id: string,
  email: string,
  freshness: SessionProviderAccountOption["freshness"],
  fiveHourLeft: number,
  weeklyLeft: number,
): SessionProviderAccountOption {
  return {
    id, label: email, authStatus: "authenticated", usageState: "available", freshness,
    buckets: [
      { id: "five-hour", label: "5-Hour", remainingPercent: fiveHourLeft },
      { id: "weekly", label: "Weekly", remainingPercent: weeklyLeft },
    ],
  };
}

/** The accounts the switch endpoint offers in the `switch-account` scenario: signed in, with headroom. */
const switchAccountOptions: SessionProviderAccountOption[] = SWITCH_ACCOUNTS === "none" ? [] : SWITCH_ACCOUNTS === "reasons" ? [
  switchAccountOption("acct-work", "work.me@example.com", "fresh", 78, 39),
] : [
  switchAccountOption("acct-work", "work.me@example.com", "fresh", 78, 39),
  switchAccountOption("acct-spare", "spare.me@example.org", "stale", 18, 64),
  ...(SWITCH_ACCOUNTS === "auth" ? Array.from({ length: 6 }, (_, index) =>
    switchAccountOption(`acct-team-${index}`, `Engineering team for the extended international project ${index + 1}`, "fresh", 83, 56)) : []),
];

/** The accounts the endpoint will not offer in the `reasons` variant; the others predate the list. */
const switchAccountUnavailable = (): SessionProviderAccountOptionsResponse["unavailable"] => SWITCH_ACCOUNTS === "reasons" ? [
  // Resets 2 hours from when the list is read, less a minute so it does not round up to 3.
  unavailableSwitchAccount("acct-drained", "drained.me@example.net", "usage_exhausted",
    { id: "five-hour", label: "5-Hour", remainingPercent: 0, resetsAt: Date.now() + 2 * 3_600_000 - 60_000 }),
  unavailableSwitchAccount("acct-unread", "unread.me@example.org", "usage_unknown"),
] : undefined;

function unavailableSwitchAccount(
  id: string,
  email: string,
  reason: SessionProviderAccountUnavailable["reason"],
  exhaustedWindow?: SessionProviderAccountUnavailable["exhaustedWindow"],
): SessionProviderAccountUnavailable {
  return { id, label: email, reason, ...(exhaustedWindow ? { exhaustedWindow } : {}) };
}

/** `?listNotices=skills`: two recommended built-ins, and the per-user dismissal that hides them. */
const listNoticeSkills = ["orchestrate-issues", "using-wollipog"].map((name) => ({
  id: `builtin-${name}`, name, builtIn: { release: "0.29.1", heldUpdate: null }, recommendation: { dismissed: false },
  assignmentCount: 0,
}));
const client = {
  ...api,
  ...(FIXTURE_QUERY.has("updates") ? {
    ...fixturePolicies(runner),
    instanceInfo: async () => ({ service: CONTROL_PLANE_SERVICE, instanceId: "local", displayName: "Studio",
      apiVersion: 1 as const, appVersion: "0.29.0", capabilities: [] }),
    rediscover: async (id: string) => {
      if (id === "studio-2" && FIXTURE_QUERY.get("updates") === "mixed") throw new Error("Runner unavailable");
      return { ok: true as const };
    },
    reviewedRunnerUpdate: async (_id: string, body: Parameters<ApiClient["reviewedRunnerUpdate"]>[1]) => {
      const target = { source: "release-cache" as const, triple: "x86_64-unknown-linux-gnu",
        releaseTag: "v0.30.0", sha256: "b".repeat(64) };
      if (body.action === "review") {
        if (body.from === target.sha256.slice(0, 16)) return { status: "already_current" as const };
        return { status: "ready" as const, target };
      }
      if (body.target.sha256 !== target.sha256) throw new Error("Unexpected build");
      socket?.push({ type: "box_upsert", box: { ...snapshot().boxes![0]!, deployedVersion: target.sha256.slice(0, 16),
        harnessReadiness: { state: "ready", checkedAt: 5 } } });
      return { status: "started" as const, target };
    },
    updateHarness: async (_id: string, body: { offerId: string }) => {
      if (FIXTURE_QUERY.get("updates") === "bulk") {
        if (_id === "studio-1") await new Promise<void>(resolve => {
          window.addEventListener("finish-fixture-update", () => resolve(), { once: true });
        });
        if (_id === "studio-3") throw new ApiError("Release unavailable", 409);
        if (_id === "studio-5") throw new Error("Connection lost");
        const updated = updateMachines(runner, "bulk").find(item => item.runnerId === _id)!;
        for (const agent of updated.agents) {
          agent.version = "2.0.0";
          agent.update = { ...agent.update!, status: "up_to_date", offerId: undefined };
        }
        socket?.push({ type: "runner_upsert", runner: updated });
      }
      if (body.offerId !== "a".repeat(64)) throw new Error("Unexpected offer");
      return { version: "2.0.0" };
    },
  } : {}),
  ...(formerPodMember.length ? { governanceAudit: async () => ({ entries: [], hasMore: false }) } : {}),
  ...(SCENARIO === "question-classification" ? {
    campaignDecisions: async () => ({ canClassify: true, campaignSessionId: "session-alpha", decisions: [],
      usage: { calls: 1, unpricedCalls: 0, inputTokens: 180, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0.001 } }),
    classifyCampaignDecision: async (_id: string, _screen: string, classification: "decline" | "orchestrator") => {
      const child = model.sessions[0]!;
      if (classification === "decline") child.pendingApproval = null;
      else {
        const decision = child.pendingApproval!.workflowDecision!;
        decision.authority = "orchestrator";
        decision.authorityEvaluation = { ...decision.authorityEvaluation!, owner: "orchestrator", reason: "authorized_operation" };
      }
      pushSession(child);
      return { sessionId: child.id, surface: "implementation_question" as const, requestId: "question-configuration", classification };
    },
    answerQuestion: async (id: string, body: Parameters<typeof api.answerQuestion>[1]) => {
      const root = model.sessions[0]!;
      if (!FIXTURE_QUERY.has("handoff") || id !== root.id || body.action !== "dismiss" ||
          body.occurrenceId !== root.pendingApproval?.occurrenceId) throw new Error("Unexpected fixture answer");
      root.pendingApproval = null;
      root.status = "idle";
      pushSession(root);
      return { ...root };
    },
  } : {}),
  // This synthetic Shell models an older server and must never query a real host.
  // Guided HTTPS setup has its own suite backed by a disposable control plane.
  remoteAccess: async () => { throw new ApiError("Remote access is not supported by this fixture.", 404); },
  ...shellSkillsApi,
  ...(REVIEW_DIFF ? {
    gitDiff: async (_id: string, scope: GitDiffScope) => ({ diff: { ...diffSectionsDiff(), scope } }),
    reviewFindings: async () => ({
      findings: [],
      summary: { total: 0, unresolved: 0, requiredUnresolved: 0, sent: 0, resolved: 0, dismissed: 0, completion: "complete" as const },
    }),
    ...(REVIEW_FINDINGS ? inMemoryReviewFindings(checkoutFindings("session-alpha", diffSectionsDiff().diffHash)) : {}),
  } : {}),
  // One required finding still open, as Review's findings section would count it, and two
  // decisions already recorded (#2844).
  ...(SESSION_TOOLS ? {
    reviewFindings: async () => ({
      findings: [],
      summary: { total: 1, unresolved: 1, requiredUnresolved: 1, sent: 0, resolved: 0, dismissed: 0, completion: "blocked" as const },
    }),
    governanceAudit: async (sessionId: string) => ({
      hasMore: false,
      entries: [1, 2].map((index) => ({
        auditId: `session-tools-audit-${index}`, requestId: `session-tools-request-${index}`, approvalKind: "permission" as const,
        stage: "resolution" as const, outcome: "allowed" as const, actor: { kind: "human" as const, id: "local" },
        scope: { sessionId, runnerId: runner.runnerId, toolName: "Bash" }, optionId: "allow", timestamp: Date.now() - index * 60_000,
      })),
    }),
  } : {}),
  ...(LIST_NOTICES.has("skills") ? {
    listSkills: async () => ({ skills: structuredClone(listNoticeSkills) }),
    setSkillRecommendationDismissed: async (id: string, dismissed: boolean) => {
      const skill = listNoticeSkills.find((candidate) => candidate.id === id)!;
      skill.recommendation = { dismissed };
      return { skill: structuredClone(skill) };
    },
  } : {}),
  ...(LIST_NOTICES.size > 0 ? {
    cancelProviderLogin: async () => undefined,
    submitProviderLoginCode: async () => undefined,
    dismissProviderLoginNotice: async () => undefined,
    dismissWorktreeSetupNotice: async () => undefined,
  } : {}),
  // Deciding a request removes it, so the session's next request comes up (#2210).
  ...(SCENARIO === "preview-bar" || SCENARIO === "runner-recovery" ? { approve: async (id: string, body: { requestId: string; optionId: string | null }) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    approvalRequests.push({ sessionId: id, ...body });
    value.pendingApproval = removePendingRequest(value.pendingApproval, body.requestId);
    if (!value.pendingApproval && value.status === "input_required") value.status = "running";
    value.updatedAt += 1;
    pushSession(value);
    return structuredClone(value);
  } } : {}),
  ...(SWITCH_ACCOUNTS === "auth" ? {
    authenticationCurrentIdentity: async () => ({
      identity: { status: "authenticated" as const, emailSupported: false, email: null, observedAt: Date.now() },
    }),
    selectAuthenticationAccount: async (id: string) => {
      const value = model.sessions.find((candidate) => candidate.id === id)!;
      const capacity = FIXTURE_QUERY.get("failure") === "capacity";
      const guidance = capacity
        ? "This machine has no available provider process slot. Choose Retry when a slot is free."
        : "Codex could not resume this conversation with the selected account. Choose Retry to try again.";
      value.providerAccountId = "acct-work";
      value.providerAccountLabel = "work.me@example.com";
      value.queued = Array.from({ length: 6 }, (_, i) => ({
        id: `q-${i}`, text: `Review the project documentation and summarize the remaining work for team ${i + 1}`,
        durableDeliveryState: "queued" as const, liveQueueObserved: !capacity,
      }));
      value.pendingApproval = {
        kind: "authentication", requestId: "provider-auth:switch-account", title: "Could Not Resume — Codex",
        options: [
          { optionId: "auth:revalidate", name: "Retry", kind: "allow_once" },
          { optionId: "auth:dismiss", name: "Dismiss Recovery", kind: "reject_once" },
        ],
        context: { toolName: "Codex", providerResumeFailure: guidance,
          input: "The account was verified, but the session could not resume.\n" + guidance },
      };
      value.updatedAt++;
      pushSession(value);
      return { accepted: true as const };
    },
  } : {}),
  ...(SWITCH_ACCOUNTS ? {
    sessionProviderAccounts: async () => {
      const unavailable = switchAccountUnavailable();
      return structuredClone({ accounts: switchAccountOptions, ...(unavailable ? { unavailable } : {}) });
    },
    // Held until the page settles it, so the busy primary can be observed.
    switchSessionProviderAccount: () => new Promise<{ accepted: true; scheduled: boolean }>((resolve) => {
      (window as unknown as { __settleSwitchAccount?: () => void }).__settleSwitchAccount =
        () => resolve({ accepted: true, scheduled: false });
    }),
  } : {}),
  ...(noticesMode ? noticesApi : {}),
  // One page of the fixture's sessions as the Archived Sessions table lists them. The Archived
  // filter shows every session as archived, so the table has rows to lay out.
  archiveSessionPage: async (input: Parameters<typeof api.archiveSessionPage>[0]) => {
    const sessions = model.sessions
      .map((value) => (input.archive === "archived" ? { ...value, archived: true } : value))
      .filter((value) => input.archive === "all" || value.archived === (input.archive === "archived"));
    const projectName = (id: string | null | undefined) => model.projects.find((candidate) => candidate.id === id)?.name ?? "No Project";
    return structuredClone({
      sessions,
      snippets: {},
      metadata: Object.fromEntries(sessions.map((value) => [value.id, {
        project: projectName(value.projectId), location: value.workspaceName ?? "", agent: value.agentName ?? value.agentId,
      }])),
      nextCursor: null,
      hasMore: false,
      totalCount: sessions.length,
      facets: {
        projects: [...new Set(sessions.map((value) => projectName(value.projectId)))],
        locations: [...new Set(sessions.map((value) => value.workspaceName ?? ""))],
        agents: [...new Set(sessions.map((value) => value.agentName ?? value.agentId))],
        types: {},
      },
    });
  },
  sessionUsage: async (sessionId: string) => {
    const value = model.sessions.find((candidate) => candidate.id === sessionId)!;
    const totals = {
      inputTokens: value.tokensIn, outputTokens: value.tokensOut, costUsd: value.costUsd,
      uncachedInputTokens: value.tokensIn, cachedInputTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0,
      processedTokens: value.tokensIn + value.tokensOut, cacheSavingsUsd: 0,
      costSource: "providerReported" as const, unpricedRecords: 0,
    };
    return { sessionId, totals, byModel: [] };
  },
  descendantRequests: async (_sessionId: string, signal?: AbortSignal) => {
    descendantRequestCallCount += 1;
    if (failNextDescendantRequest) {
      failNextDescendantRequest = false;
      throw new Error("Descendant request fixture unavailable");
    }
    if (deferNextDescendantRequest) {
      deferNextDescendantRequest = false;
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          pendingDescendantRequestSettlement = null;
          reject(new DOMException("Aborted", "AbortError"));
        };
        pendingDescendantRequestSettlement = () => {
          signal?.removeEventListener("abort", abort);
          pendingDescendantRequestSettlement = null;
          resolve();
        };
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    return { requests: structuredClone(descendantRequestRows) };
  },
  getIdentity: async () => ({
    context: {
      userId: "fixture-user",
      userName: "Fixture User",
      organizationId: FIXTURE_QUERY.has("updates") && FIXTURE_QUERY.get("updates") !== "team"
        ? PERSONAL_ORGANIZATION_ID : "fixture-organization",
      organizationName: "Fixture Organization",
      role: FIXTURE_QUERY.get("updates") === "team" ? "admin" as const : "owner" as const,
      deviceId: "fixture-device",
      localBootstrap: false,
    },
    organizations: [],
    memberships: [],
    teams: structuredClone(identityTeams),
  }),
  artifactExport: async (artifactId: string) => {
    const sessionArtifact = artifactId.startsWith("session-art-")
      ? (await sessionArtifactsFixture()).find((candidate) => candidate.view.artifactId === artifactId)
      : undefined;
    if (sessionArtifact && SESSION_ARTIFACT_PREVIEW === "loading") return new Promise<Blob>(() => undefined);
    if (sessionArtifact) {
      // The same length and type, one byte different: only the checksum can tell.
      const bytes = SESSION_ARTIFACT_PREVIEW === "mismatch"
        ? sessionArtifact.bytes.map((byte, index) => (index === 0 ? byte ^ 1 : byte))
        : sessionArtifact.bytes;
      return new Blob([bytes as BlobPart], { type: sessionArtifact.view.mimeType });
    }
    const encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  },
  git: async (id: string) => {
    await waitForGitFixture(id, "status");
    if (unavailableGitSessions.has(id)) return {};
    const fixture = gitFixtures.get(id);
    if (!fixture) throw new Error("not a git repository");
    return { status: structuredClone(fixture.status) };
  },
  gitSummary: async (id: string) => {
    await waitForGitFixture(id, "summary");
    if (unavailableGitSessions.has(id)) return {};
    const fixture = gitFixtures.get(id);
    if (!fixture) throw new Error("not a git repository");
    return { summary: structuredClone(fixture.summary) };
  },
  projectLocationWorktreeSetup: async (_projectId: string, locationId: string) => ({
    locationId,
    status: { status: "valid" as const, hash: "a".repeat(64) },
  }),
  agentHarnessDefaults: async () => ({ defaults: FIXTURE_QUERY.get("orchestratorDefault") === "1" ? [{
    agentId: "codex", driver: "codex-app-server" as const, context: { kind: "native" as const },
    name: "Codex", installations: [], compatibleInstallations: 1,
    preference: { permissionMode: "orchestrator" },
  }] : [] }),
  orchestratorSettings: async () => ({
    defaults: structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS),
    source: "user_default" as const,
    capabilities: {
      harnesses: [{
        agentId: "codex",
        driver: "codex-app-server" as const,
        context: { kind: "native" as const },
        name: "Codex",
        models: [{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", efforts: ["low", "high"] }],
        effortLevels: ["low", "high"],
        supportedPairs: [{ modelId: "gpt-5.6-sol", effortLevels: ["low", "high"] }],
        installations: 1,
      }],
      models: [{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", efforts: ["low", "high"] }],
      effortLevels: ["low", "high"],
      installations: 1,
      compatibleInstallations: 1,
      status: "available" as const,
    },
  }),
  ...(SESSION_ARTIFACTS ? {
    sessionArtifacts: async (sessionId: string) => ({
      artifacts: (await sessionArtifactsFixture()).map((candidate) => ({ ...candidate.view, sessionId })),
    }),
  } : {}),
  createSession: async (request: CreateSessionRequest) => {
    lastCreateSessionRequest = structuredClone(request);
    if (CREATE_ERROR === "kept") {
      throw new ApiError(
        "Session session-kept was retained because the Native TUI launch outcome is unknown.",
        504,
        "NATIVE_TUI_LAUNCH_AMBIGUOUS",
        { sessionId: "session-kept" },
      );
    }
    const created = session(
      `session-created-${model.sessions.length + 1}`,
      "Created Session",
      request.projectId ?? null,
      request.workspaceId,
    );
    created.projectLocationId = request.projectLocationId ?? null;
    if (request.launchSurface === "native_tui") {
      created.agentCapabilities = { elicitation: { default: ["hook"] } };
    }
    model.sessions.push(created);
    const owningProject = request.projectId
      ? model.projects.find((candidate) => candidate.id === request.projectId)
      : undefined;
    if (owningProject) {
      owningProject.unarchivedSessionCount += 1;
      owningProject.totalSessionCount += 1;
      owningProject.updatedAt += 1;
    }
    saveModel();
    window.setTimeout(() => {
      socket?.push({ type: "session_upsert", session: structuredClone(created) });
      if (owningProject) socket?.push({ type: "project_upsert", project: structuredClone(owningProject) });
    }, 0);
    return structuredClone(created);
  },
  session: async (id: string) => {
    sessionDetailLookups++;
    if (FIXTURE_QUERY.has("detailDelay")) {
      await new Promise((resolve) => window.setTimeout(resolve, Number(FIXTURE_QUERY.get("detailDelay"))));
    }
    if (SESSION_LOOKUP_MODE === "pending") return new Promise<never>(() => {});
    if (SESSION_LOOKUP_MODE === "error" && !sessionLookupFailed) {
      sessionLookupFailed = true;
      throw new Error("HTTP 502: upstream connect error or disconnect/reset before headers");
    }
    const value = model.sessions.find((candidate) => candidate.id === id);
    // The control plane answers a missing or hidden session with a fail-closed 404.
    if (!value) throw new ApiError("Session not found", 404);
    if (SCENARIO === "campaign-complete" && value.projection === "summary") {
      // The detail endpoint returns the full row with the root's own stored control, not a summary.
      const { projection: _summary, ...detail } = structuredClone(value);
      return { session: { ...detail, orchestratorPolicy: { control: { mode: value.fullControlCampaignStatus ? "full_control" : "custom" } },
      } as unknown as SessionView };
    }
    return { session: structuredClone(value) };
  },
  unarchiveAndRestart: async (id: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new ApiError("Session not found", 404);
    Object.assign(value, { archived: false, status: "starting" as const, updatedAt: value.updatedAt + 1 });
    saveModel();
    window.setTimeout(() => socket?.push({ type: "session_upsert", session: structuredClone(value) }), 0);
    return structuredClone(value);
  },
  // #1780: the runner ends only this job; a Result Blocked sibling's result is then delivered.
  stopBackgroundJob: async (id: string, jobId: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    const job = value.backgroundJobs?.find((candidate) => candidate.id === jobId);
    if (!job) throw new Error("background job not found");
    if (job.terminalStatus) {
      return { sessionId: id, jobId, outcome: "already_terminal" as const, terminalStatus: job.terminalStatus };
    }
    const now = Date.now();
    Object.assign(job, {
      terminalStatus: "killed", terminalObservedAt: now, continuationRequired: false, lastObservedAt: now,
      // #1849: the runner reports who asked, naming the person by role only.
      endedBy: { actor: { kind: "user" }, reason: "stop_request", endedAt: now },
    });
    for (const sibling of value.backgroundJobs ?? []) {
      if (sibling.parentTurnId === job.parentTurnId && sibling.terminalStatus && sibling.continuationRequired) {
        sibling.assistantResultPersistedAt = now;
      }
    }
    for (const delivery of value.backgroundDeliveries ?? []) {
      if (delivery.parentTurnId !== job.parentTurnId || delivery.watchdogState !== "continuation_blocked") continue;
      delete delivery.watchdogState;
      delete delivery.unfinishedSiblingJobs;
      delivery.terminalCount = delivery.jobCount;
      delivery.runnerResultPersistedAt = now;
    }
    if (!(value.backgroundJobs ?? []).some((candidate) => !candidate.terminalStatus)) value.backgroundWorkState = undefined;
    value.updatedAt += 1;
    pushSession(value);
    return { sessionId: id, jobId, outcome: "stopped" as const, terminalStatus: "killed" as const };
  },
  runSessionNow: async (id: string, waitId: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value || value.capacityWait?.waitId !== waitId) throw new ApiError("Capacity wait changed", 409);
    delete value.capacityWait;
    value.status = "running";
    value.updatedAt += 1;
    pushSession(value);
    return { sessionId: id };
  },
  // #3752: Proceed Now ends every unfinished job as killed, then the handoff and the queued prompts run.
  releaseQueueHold: async (id: string, holdId: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new ApiError("Session not found", 404);
    if (value.queueHold?.holdId !== holdId) {
      throw new ApiError("This session is no longer held by that handoff, so nothing was ended.", 409);
    }
    const now = Date.now();
    const jobIds: string[] = [];
    for (const job of value.backgroundJobs ?? []) {
      if (job.terminalStatus) continue;
      Object.assign(job, {
        terminalStatus: "killed", terminalObservedAt: now, continuationRequired: false, lastObservedAt: now,
        endedBy: { actor: { kind: "user" }, reason: "stop_request", endedAt: now },
      });
      jobIds.push(job.id);
    }
    delete value.queueHold;
    value.holds = value.holds?.filter((hold) => hold.holdId !== holdId);
    value.status = "running";
    value.updatedAt += 1;
    pushSession(value);
    return { sessionId: id, holdId, outcome: "released" as const, jobIds };
  },
  acknowledgeBackgroundBlockedResults: async (id, targets) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    for (const delivery of value.backgroundDeliveries ?? []) {
      if (delivery.watchdogState === "continuation_blocked" && targets.some((target) =>
        target.parentTurnId === delivery.parentTurnId && target.revision === delivery.blockedResultRevision)) {
        delivery.blockedResultAcknowledgedAt = Date.now();
        delete delivery.watchdogState;
      }
    }
    value.updatedAt += 1;
    pushSession(value);
    return structuredClone(value);
  },
  acknowledgeBackgroundMissingResult: async (id: string, continuationId: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    const delivery = value.backgroundDeliveries?.find((candidate) =>
      candidate.continuationId === continuationId);
    if (!delivery?.missingResultAt) throw new Error("background delivery is not terminally missing");
    delivery.missingResultAcknowledgedAt = Date.now();
    delete delivery.watchdogState;
    value.updatedAt += 1;
    pushSession(value);
    return structuredClone(value);
  },
  acknowledgeBackgroundRetryExhaustion: async (id: string, continuationId: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    const delivery = value.backgroundDeliveries?.find((candidate) => candidate.continuationId === continuationId);
    if (!delivery?.retryExhaustedAt || delivery.acceptedAt || delivery.runnerResultPersistedAt) {
      throw new Error("background delivery has not exhausted its retries");
    }
    delivery.retryExhaustionAcknowledgedAt = Date.now();
    delete delivery.watchdogState;
    value.updatedAt += 1;
    pushSession(value);
    return structuredClone(value);
  },
  retitleSession: async (id: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    retitleRequests.push(id);
    const result = deferNextRetitleRequest
      ? await new Promise<{ title?: string; error?: string }>((resolve) => {
          deferNextRetitleRequest = false;
          pendingRetitleSettlement = resolve;
        })
      : { title: "Retitled Session" };
    pendingRetitleSettlement = null;
    if (result.error) throw new Error(result.error);
    const title = result.title ?? "Retitled Session";
    Object.assign(value, { title, titleSource: "user", updatedAt: value.updatedAt + 1 });
    pushSession(value);
    return { title };
  },
  setConfig: async (id: string, config: SessionConfig) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    Object.assign(value, config, { updatedAt: value.updatedAt + 1 });
    saveModel();
    socket?.push({ type: "session_upsert", session: structuredClone(value) });
    return structuredClone(value);
  },
  handoff: async (id: string, turn: number, agentId: string, config: SessionConfig) => {
    handoffRequests.push({ id, turn, agentId, config: structuredClone(config) });
    if (FIXTURE_QUERY.has("legacyHandoff")) throw new ApiError("Update the runner to support handoffs from in-place sessions.", 409);
    if (FIXTURE_QUERY.has("unsupportedRepository")) throw new ApiError("Handoff needs a Git repository with at least one readable commit.", 409);
    if (FIXTURE_QUERY.has("savedHistoryIncomplete")) throw new ApiError("This session's saved history is incomplete, so it can't be handed off.", 409);
    const source = model.sessions.find((candidate) => candidate.id === id)!;
    const agent = runner.agents.find((candidate) => candidate.id === agentId)!;
    const history = sessionEvents.get(id) ?? [];
    const point = source.worktreePath ? undefined
      : inPlaceHandoffTurns(history, { status: source.status, throughSeq: history.at(-1)?.seq ?? 0 }).turns.find((point) => point.turn === turn);
    if (!source.worktreePath && !point?.eventSeq) throw new Error(point?.reason ?? "This turn didn't finish, so it can't be handed off yet.");
    const concrete = launchModelChoice(agent.driver, agent.capabilities, config.model);
    const pinnedConfig = concrete ? { ...config, model: concrete.id } : config;
    const handoffDraft = buildConversationHandoff(history, point?.eventSeq ?? 3, agent, pinnedConfig, { inPlace: !source.worktreePath });
    const child = { ...source, id: "handoff-child", agentId, driver: agent.driver!, title: "Checkpoint Handoff", ...pinnedConfig,
      useWorktree: true, worktreePath: "/repos/alpha/handoff-child", status: "idle" as const };
    model.sessions.push(child);
    sessionEvents.set(child.id, [{ id: 1, sessionId: child.id, seq: 1, ts: 4, payload: { kind: "conversation_forked", sourceSessionId: id, turn,
      handoff: { sourceAgent: source.agentId!, destinationAgent: agentId, disclosure: handoffDraft.disclosure } } }]);
    pushSession(child);
    return { ...structuredClone(child), handoffDraft };
  },
  recoverQuarantinedConversation: async (
    id: string,
    turn: number,
    handoff?: { agentId: string; config: SessionConfig },
  ) => {
    recoveryRequests.push({ id, turn, handoff });
    const source = model.sessions.find((candidate) => candidate.id === id)!;
    const child = { ...source, id: "recovered-child", title: "Recovered Session", status: "idle" as const };
    delete (child as { historyQuarantine?: unknown }).historyQuarantine;
    model.sessions.push(child);
    sessionEvents.set(child.id, [{ id: 1, sessionId: child.id, seq: 1, ts: 7,
      payload: { kind: "conversation_forked", sourceSessionId: id, turn } }]);
    pushSession(child);
    if (!handoff) return { ...structuredClone(child), retainedPrompt: { text: "Now scan every changed file.", images: [] } };
    const agent = runner.agents.find((candidate) => candidate.id === handoff.agentId)!;
    const handoffDraft = buildConversationHandoff(sessionEvents.get(id) ?? [], 3, agent, handoff.config);
    return { ...structuredClone(child), handoffDraft };
  },
  cancelTurn: async (id: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    cancelTurnCount += 1;
    if (failNextCancelTurn) {
      failNextCancelTurn = false;
      throw new Error("Simulated stop failure");
    }
    if (deferNextCancelTurnRequest) {
      deferNextCancelTurnRequest = false;
      await new Promise<void>((resolve) => {
        pendingCancelTurnSettlement = resolve;
      });
      pendingCancelTurnSettlement = null;
    }
    return structuredClone(value);
  },
  renameSession: async (id: string, title: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    Object.assign(value, { title, updatedAt: value.updatedAt + 1 });
    saveModel();
    socket?.push({ type: "session_upsert", session: structuredClone(value) });
    return structuredClone(value);
  },
  stop: async (id: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    Object.assign(value, {
      status: "stopped" as const,
      activeTurnId: undefined,
      queued: [],
      pendingApproval: null,
      updatedAt: value.updatedAt + 1,
    });
    saveModel();
    socket?.push({ type: "session_upsert", session: structuredClone(value) });
    return structuredClone(value);
  },
  restart: async (id: string) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    restartRequests.push(id);
    Object.assign(value, { status: "starting" as const, updatedAt: value.updatedAt + 1 });
    saveModel();
    socket?.push({ type: "session_upsert", session: structuredClone(value) });
    return structuredClone(value);
  },
  prompt: async (
    id: string,
    text: string,
    images: PromptImageInput[] = [],
    config?: SessionConfig,
    slashCommand?: string,
    reviewedResultRevision?: string,
  ) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    promptRequests.push(structuredClone({
      sessionId: id,
      text,
      images,
      ...(config ? { config } : {}),
      ...(slashCommand ? { slashCommand } : {}),
      ...(reviewedResultRevision ? { reviewedResultRevision } : {}),
    }));
    if (failNextPromptRequest) {
      failNextPromptRequest = false;
      throw new TypeError("Failed to fetch");
    }
    if (deferNextPromptRequest) {
      deferNextPromptRequest = false;
      await new Promise<void>((resolve) => {
        pendingPromptSettlement = resolve;
      });
      pendingPromptSettlement = null;
    }
    if (reviewedResultRevision && value.attention?.result?.revision === reviewedResultRevision) {
      value.attention.acknowledgedRevision = reviewedResultRevision;
      saveModel();
      socket?.push({ type: "session_upsert", session: structuredClone(value) });
    }
    return structuredClone(value);
  },
  markResultReviewed: async (id: string, revision: string) => {
    reviewRequests.push({ sessionId: id, revision });
    if (deferNextReviewRequest) {
      deferNextReviewRequest = false;
      await new Promise<void>((resolve) => { pendingReviewSettlement = resolve; });
      pendingReviewSettlement = null;
    }
    const value = model.sessions.find((candidate) => candidate.id === id)!;
    const acknowledged = value.attention?.result?.revision === revision;
    if (acknowledged) value.attention!.acknowledgedRevision = revision;
    saveModel();
    socket?.push({ type: "session_upsert", session: structuredClone(value) });
    return { acknowledged, session: structuredClone(value) };
  },
  invokeSessionCommand: async (id: string, request: InvokeSessionCommandRequest) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    const command = runner.agents[0]?.capabilities?.slashCommands.find((candidate) =>
      candidate.invocation?.id === request.providerCommandId &&
      candidate.invocation.catalogRevision === request.catalogRevision
    );
    if (!command?.invocation) throw new Error("provider command not found");
    sessionCommandRequests.push(structuredClone({ sessionId: id, request }));
    const existing = value.commandInvocations?.find((candidate) =>
      candidate.submissionId === request.submissionId);
    if (existing) {
      if (failNextSessionCommandResponse) {
        failNextSessionCommandResponse = false;
        throw new Error("Simulated lost provider command response");
      }
      return structuredClone(existing);
    }
    const now = Math.max(Date.now(), value.updatedAt + 1);
    const invocation: SessionCommandInvocationView = {
      invocationId: `fixture-command-${sessionCommandRequests.length}`,
      submissionId: request.submissionId,
      sessionId: id,
      providerCommandId: request.providerCommandId,
      catalogRevision: request.catalogRevision,
      commandName: command.name,
      argumentText: request.argumentText,
      executionMode: command.invocation.executionMode,
      state: "sent",
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    value.commandInvocations = [invocation, ...(value.commandInvocations ?? [])];
    pushSession(value);
    if (failNextSessionCommandResponse) {
      failNextSessionCommandResponse = false;
      throw new Error("Simulated lost provider command response");
    }
    if (deferNextSessionCommandResponse) {
      deferNextSessionCommandResponse = false;
      await new Promise<void>((resolve) => {
        pendingSessionCommandSettlement = resolve;
      });
      pendingSessionCommandSettlement = null;
    }
    return structuredClone(invocation);
  },
  // Opening a queued message for editing reads its exact content; the projection is its text, and a
  // projection with images carries five small PNGs, enough to fill a phone's tray row, unless a test
  // set its exact attachments.
  readQueuedPrompt: async (id: string, promptId: string) => {
    const prompt = model.sessions.find((candidate) => candidate.id === id)?.queued
      ?.find((candidate) => candidate.id === promptId);
    if (!prompt?.editRevision) throw new Error("queued prompt not editable");
    const images = queuedPromptImages.get(`${id}/${promptId}`) ?? (prompt.hasImages
      ? Array.from({ length: 5 }, () => ({
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      }))
      : []);
    return { prompt: { promptId, text: prompt.text, images, editRevision: prompt.editRevision } };
  },
  preparePromptImages: async (_id: string, images: PromptImageInput[]) => images,
  // Saving a queued message waits for `settleQueuedEdit`.
  editQueuedPrompt: async (id: string, promptId: string, request: { text: string; images: PromptImageInput[] }) => {
    const saved = await new Promise<boolean>((resolve) => { pendingQueuedEditSettlement = resolve; });
    pendingQueuedEditSettlement = null;
    if (!saved) throw new Error("Simulated failed queued message Save");
    const value = model.sessions.find((candidate) => candidate.id === id);
    const prompt = value?.queued?.find((candidate) => candidate.id === promptId);
    if (!value || !prompt) throw new Error("queued prompt not found");
    prompt.text = request.text;
    prompt.editRevision = `${prompt.editRevision}-saved`;
    saveModel();
    pushSession(value);
    return { prompt: { promptId, text: prompt.text, images: request.images, editRevision: prompt.editRevision } };
  },
  steer: async (id: string, request: SteerRequest) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    steeringRequests.push(structuredClone(request));
    if (failNextSteeringRequest) {
      failNextSteeringRequest = false;
      throw new Error("Simulated steering transport failure");
    }
    const sourceQueue = request.promotePromptId
      ? value.queued?.find((candidate) => candidate.id === request.promotePromptId)
      : undefined;
    if (request.promotePromptId && !sourceQueue) throw new Error("queued prompt not found");
    if (sourceQueue) sourceQueue.steeringState = "promoting";
    const now = Math.max(Date.now(), value.updatedAt + 1);
    const pending: SteeringAttemptView = {
      submissionId: request.submissionId,
      turnId: request.turnId,
      source: sourceQueue ? "queued" : "direct",
      ...(sourceQueue ? { sourceQueueId: sourceQueue.id } : {}),
      text: request.text ?? sourceQueue?.text ?? "",
      hasImages: Boolean(request.images?.length || sourceQueue?.hasImages),
      state: "pending",
      createdAt: now,
      updatedAt: now,
    };
    upsertSteeringAttempt(value, pending);
    pushSession(value);

    let result = nextSteeringResult;
    nextSteeringResult = { state: "accepted", reason: "accepted", emitCanonicalEvent: true };
    if (deferNextSteeringResult) {
      deferNextSteeringResult = false;
      result = await new Promise<SteeringFixtureResult>((resolve) => {
        pendingSteeringSettlement = resolve;
      });
      pendingSteeringSettlement = null;
    }
    return settleSteeringAttempt(value, request.submissionId, result);
  },
  resolveSteeringAttempt: async (
    id: string,
    submissionId: string,
    action: "queue_again" | "dismiss",
  ) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    const attempt = value?.steeringAttempts?.find((candidate) => candidate.submissionId === submissionId);
    if (!value || !attempt) throw new Error("steering attempt not found");
    steeringResolutionRequests.push({ sessionId: id, submissionId, action });
    if (deferredSteeringResolutionCount > 0) {
      deferredSteeringResolutionCount -= 1;
      await new Promise<void>((resolve) => {
        pendingSteeringResolutionSettlements.set(submissionId, resolve);
      });
      pendingSteeringResolutionSettlements.delete(submissionId);
    }
    if (action === "dismiss" && attempt.resolution?.action === "queue_again" &&
        attempt.resolution.state === "applied") {
      value.steeringAttempts = value.steeringAttempts?.filter(
        (candidate) => candidate.submissionId !== submissionId,
      );
      pushSession(value);
      return structuredClone(attempt);
    }
    const queuedPromptId = action === "queue_again"
      ? attempt.queuedPromptId ?? `queued-again-${submissionId}`
      : undefined;
    const resolved: SteeringAttemptView = {
      ...attempt,
      resolution: {
        action,
        state: "applied",
        ...(queuedPromptId ? { queuedPromptId } : {}),
      },
      updatedAt: attempt.updatedAt + 1,
    };
    if (attempt.sourceQueueId) {
      if (action === "dismiss") {
        value.queued = value.queued?.filter((candidate) => candidate.id !== attempt.sourceQueueId);
      } else {
        const sourceQueue = value.queued?.find((candidate) => candidate.id === attempt.sourceQueueId);
        if (sourceQueue) sourceQueue.steeringState = undefined;
      }
    } else if (queuedPromptId && !value.queued?.some((candidate) => candidate.id === queuedPromptId)) {
      value.queued = [...(value.queued ?? []), { id: queuedPromptId, text: attempt.text }];
    }
    upsertSteeringAttempt(value, resolved);
    pushSession(value);
    return structuredClone(resolved);
  },
  listShells: async (sessionId: string) => ({ shells: structuredClone(fixtureShells(sessionId)) }),
  shellHistory: async (_sessionId: string, shellId: string) => {
    shellCalls.histories.push(shellId);
    return {
      shellId,
      chunks: TERMINAL_SHELLS > 0 && shellId === "shell-1"
        ? [{ seq: 1, stream: "stdout" as const, data: TERMINAL_SHELL_OUTPUT }]
        : [],
      nextAfter: 0,
      hasMore: false,
      truncatedBefore: false,
    };
  },
  openShell: async (sessionId: string, request?: { kind?: "shell" | "agent_tui" }) => {
    shellCalls.opens += 1;
    const shells = fixtureShells(sessionId);
    const index = shells.length + shellCalls.opens;
    const shell = fixtureShell(sessionId, index);
    if (request?.kind === "agent_tui") Object.assign(shell, { shellId: `agent-tui-${index}`, name: "Agent TUI", kind: "agent_tui" });
    shells.push(shell);
    return { shell: structuredClone(shell) };
  },
  closeShell: async (sessionId: string, shellId: string) => {
    shellCalls.closes.push(shellId);
    const shells = fixtureShells(sessionId);
    const index = shells.findIndex((shell) => shell.shellId === shellId);
    if (index >= 0) shells.splice(index, 1);
  },
  resizeShell: async (_sessionId: string, shellId: string, cols: number, rows: number) => {
    shellCalls.resizes.push({ shellId, cols, rows });
  },
  // A PTY's echo: what is typed comes back as the shell's output, a carriage return as a new line.
  shellInput: async (sessionId: string, shellId: string, data: string) => {
    shellCalls.input.push({ shellId, data });
    const seq = (shellOutputSeq.get(shellId) ?? (TERMINAL_SHELLS > 0 && shellId === "shell-1" ? 1 : 0)) + 1;
    shellOutputSeq.set(shellId, seq);
    socket?.push({ type: "shell_output", sessionId, shellId, stream: "stdout", seq, data: data.replace(/\r/g, "\r\n") });
  },
  getSessionEventPage: async (sessionId: string, after = 0) => {
    sessionEventPageRequests.push({ sessionId, after });
    const syntheticTail = syntheticSessionTails.get(sessionId);
    if (SYNTHETIC_HISTORY_GAP && syntheticTail !== undefined) {
      const events = syntheticEventRange(sessionId, after + 1, Math.min(syntheticTail, after + 200));
      const nextAfter = events.at(-1)?.seq ?? after;
      const page = { events: structuredClone(events),
        eventEpoch: model.sessions.find((candidate) => candidate.id === sessionId)?.eventEpoch ?? 0,
        nextAfter, hasMoreCached: nextAfter < syntheticTail, cacheComplete: true };
      await waitSyntheticHistoryRead("forward", after);
      return page;
    }
    const available = (sessionEvents.get(sessionId) ?? []).filter((event) => event.seq > after &&
      !(SCENARIO === "conversation-handoff" && FIXTURE_QUERY.has("partialTail") && event.seq === 3));
    // R1.2 deliberately exposes several incomplete renders. A restored logical row can be absent
    // from the first cache page but reappear later in this same authoritative recovery chain.
    if (READER_RECOVERY_SCENARIO && after > 0) {
      await new Promise((resolve) => window.setTimeout(resolve, HISTORY_PAGE_DELAY_MS));
    }
    const events = READER_RECOVERY_SCENARIO ? available.slice(0, 12) : available;
    const hasMoreCached = events.length < available.length;
    return {
      events: structuredClone(events),
      eventEpoch: model.sessions.find((candidate) => candidate.id === sessionId)?.eventEpoch ?? 0,
      nextAfter: events.at(-1)?.seq ?? after,
      hasMoreCached,
      cacheComplete: !hasMoreCached && !(SCENARIO === "conversation-handoff" && FIXTURE_QUERY.has("partialTail")),
    };
  },
  getSessionEventTailPage: async (sessionId: string, before?: number) => {
    sessionEventPageRequests.push({ sessionId, after: before ?? 0, direction: "backward" });
    const syntheticTail = syntheticSessionTails.get(sessionId);
    if (SYNTHETIC_HISTORY_GAP && syntheticTail !== undefined) {
      const last = before === undefined ? syntheticTail : Math.min(syntheticTail, before - 1);
      const events = syntheticEventRange(sessionId, Math.max(1, last - 23), last);
      const incomplete = before === undefined && syntheticIncompleteTails.has(sessionId);
      const page = { events: incomplete ? [] : structuredClone(events),
        eventEpoch: model.sessions.find((candidate) => candidate.id === sessionId)?.eventEpoch ?? 0,
        ...(!incomplete && events[0] ? { nextBefore: events[0].seq } : {}),
        hasMoreOlder: !incomplete && (events[0]?.seq ?? 1) > 1, cacheComplete: !incomplete };
      await waitSyntheticHistoryRead("tail", before ?? 0);
      return page;
    }
    const all = sessionEvents.get(sessionId) ?? [];
    const available = (before === undefined ? all : all.filter((event) => event.seq < before))
      .filter((event) => !(SCENARIO === "conversation-handoff" && FIXTURE_QUERY.has("partialTail") && event.seq === 3));
    // A bounded opening window over a much longer log: tall enough to scroll and pause inside,
    // with older turns still only reachable by paging below it.
    const windowed = READER_RECOVERY_SCENARIO
      ? available.slice(before === undefined ? -24 : -12)
      : SCENARIO === "preview-opening-fill"
        ? available.slice(before === undefined ? -221 : -24)
        : available;
    if (READER_RECOVERY_SCENARIO && before !== undefined) {
      await new Promise((resolve) => window.setTimeout(resolve, HISTORY_PAGE_DELAY_MS));
    }
    return {
      events: structuredClone(windowed),
      eventEpoch: model.sessions.find((candidate) => candidate.id === sessionId)?.eventEpoch ?? 0,
      ...(windowed[0] ? { nextBefore: windowed[0].seq } : {}),
      hasMoreOlder: windowed.length < available.length,
      ...(SCENARIO === "preview-opening-fill" ? { turnAligned: true } : {}),
      cacheComplete: !(SCENARIO === "conversation-handoff" && FIXTURE_QUERY.has("partialTail")),
    };
  },
  archiveProjectSessions: async (projectId: string) => {
    const owningProject = model.projects.find((candidate) => candidate.id === projectId);
    if (!owningProject) throw new Error("project not found");
    const archivedSessionIds = model.sessions
      .filter((candidate) => candidate.projectId === projectId && !candidate.archived)
      .map((candidate) => candidate.id);
    const changedSessions = model.sessions.filter((candidate) => archivedSessionIds.includes(candidate.id));
    for (const value of changedSessions) {
      value.archived = true;
      if (ARCHIVE_STOP_STATUS) value.archiveStatus = ARCHIVE_STOP_STATUS;
      value.updatedAt += 1;
    }
    owningProject.unarchivedSessionCount = 0;
    owningProject.updatedAt += 1;
    saveModel();
    window.setTimeout(() => {
      for (const value of changedSessions) socket?.push({ type: "session_upsert", session: structuredClone(value) });
      socket?.push({ type: "project_upsert", project: structuredClone(owningProject) });
    }, 0);
    return {
      project: structuredClone(owningProject),
      sessions: structuredClone(model.sessions.filter((candidate) => candidate.projectId === projectId)),
      ...(ARCHIVE_STOP_STATUS === "stop_failed" ? { archivedSessionIds: [], failedSessionIds: archivedSessionIds }
        : ARCHIVE_STOP_STATUS === "stop_pending" ? { archivedSessionIds: [], pendingSessionIds: archivedSessionIds }
          : { archivedSessionIds }),
    };
  },
  setArchived: async (id: string, archived: boolean) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    value.archived = archived;
    if (ARCHIVE_STOP_STATUS) {
      if (archived) value.archiveStatus = ARCHIVE_STOP_STATUS;
      else delete value.archiveStatus;
    }
    value.updatedAt += 1;
    const owningProject = value.projectId ? model.projects.find((candidate) => candidate.id === value.projectId) : undefined;
    if (owningProject) {
      owningProject.unarchivedSessionCount = model.sessions.filter((candidate) => candidate.projectId === owningProject.id && !candidate.archived).length;
      owningProject.updatedAt += 1;
    }
    saveModel();
    window.setTimeout(() => {
      socket?.push({ type: "session_upsert", session: structuredClone(value) });
      if (owningProject) socket?.push({ type: "project_upsert", project: structuredClone(owningProject) });
    }, 0);
    return structuredClone(value);
  },
  setProject: async (
    id: string,
    projectId: string | null,
    options: { linkLocation?: boolean } = {},
  ) => {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    const previousProject = value.projectId
      ? model.projects.find((candidate) => candidate.id === value.projectId)
      : undefined;
    const nextProject = projectId ? model.projects.find((candidate) => candidate.id === projectId) : undefined;
    let nextLocation = nextProject?.locations.find((location) =>
      location.runnerId === value.runnerId && location.workspaceId === value.workspaceId);
    if (projectId && !nextProject) throw new Error("project not found");
    if (projectId && nextProject && !nextLocation) {
      if (!options.linkLocation || !value.adopted || value.importLocationReady !== true || nextProject.canManage !== true) {
        throw new Error("link this session's exact Location to the Project first");
      }
      const workspace = runner.workspaces.find((candidate) => candidate.id === value.workspaceId);
      if (!workspace) throw new Error("workspace not found");
      nextLocation = {
        id: `location-${projectId}-${workspace.id}`,
        projectId,
        runnerId: value.runnerId,
        workspaceId: workspace.id,
        name: workspace.name,
        path: workspace.path,
        source: "managed",
        availability: "available",
        isDefault: nextProject.locations.length === 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      nextProject.locations.push(nextLocation);
    }
    value.projectId = projectId;
    value.projectName = nextProject?.name ?? null;
    value.projectLocationId = nextLocation?.id ?? null;
    if (value.audience === "user" && nextProject?.audience === "team") value.audience = "team";
    value.updatedAt += 1;
    for (const project of [previousProject, nextProject]) {
      if (!project) continue;
      project.unarchivedSessionCount = model.sessions.filter((candidate) => candidate.projectId === project.id && !candidate.archived).length;
      project.totalSessionCount = model.sessions.filter((candidate) => candidate.projectId === project.id).length;
      project.updatedAt += 1;
    }
    saveModel();
    window.setTimeout(() => {
      socket?.push({ type: "session_upsert", session: structuredClone(value) });
      if (previousProject) socket?.push({ type: "project_upsert", project: structuredClone(previousProject) });
      if (nextProject && nextProject.id !== previousProject?.id) {
        socket?.push({ type: "project_upsert", project: structuredClone(nextProject) });
      }
    }, 0);
    return structuredClone(value);
  },
  createProject: async ({ name }: { name: string }) => {
    const value = project(`project-${model.projects.length + 1}`, name, { createdAt: Date.now(), updatedAt: Date.now() });
    model.projects.push(value);
    saveModel();
    window.setTimeout(() => socket?.push({ type: "project_upsert", project: structuredClone(value) }), 0);
    return { project: structuredClone(value) };
  },
  updateProject: async (id: string, patch: import("@wollipog/protocol").UpdateProjectRequest) => {
    if (nextProjectUpdateError) {
      const message = nextProjectUpdateError;
      nextProjectUpdateError = null;
      throw new Error(message);
    }
    const value = model.projects.find((candidate) => candidate.id === id);
    if (!value) throw new Error("project not found");
    Object.assign(value, patch, { updatedAt: value.updatedAt + 1 });
    saveModel();
    window.setTimeout(() => socket?.push({ type: "project_upsert", project: structuredClone(value) }), 0);
    return { project: structuredClone(value) };
  },
  project: async (id: string) => {
    const value = model.projects.find((candidate) => candidate.id === id);
    if (!value) throw new Error("project not found");
    return { project: structuredClone(value) };
  },
  previewProjectAccessScope: async (projectId: string, owner: ResourceOwner) =>
    ({ preview: await accessPreview("project", { projectId }, owner) }),
  previewWorkspaceAccessScope: async (runnerId: string, workspaceId: string, owner: ResourceOwner) =>
    ({ preview: await accessPreview("workspace", { runnerId, workspaceId }, owner) }),
  updateProjectAccessScope: async (projectId: string, owner: ResourceOwner, confirmationToken: string) => {
    const preview = await accessPreview("project", { projectId }, owner);
    if (preview.confirmationToken !== confirmationToken) throw new Error("access scope confirmation is stale");
    const value = model.projects.find((candidate) => candidate.id === projectId)!;
    Object.assign(value, { scope: preview.targetScope, updatedAt: value.updatedAt + 1 });
    saveModel();
    window.setTimeout(() => socket?.push({ type: "project_upsert", project: structuredClone(value) }), 0);
    return { project: structuredClone(value), preview };
  },
  updateWorkspaceAccessScope: async (runnerId: string, workspaceId: string, owner: ResourceOwner, confirmationToken: string) => {
    const preview = await accessPreview("workspace", { runnerId, workspaceId }, owner);
    if (preview.confirmationToken !== confirmationToken) throw new Error("access scope confirmation is stale");
    for (const value of model.projects) {
      const location = value.locations.find((entry) => entry.workspaceId === workspaceId);
      if (!location) continue;
      location.scope = preview.targetScope;
      value.updatedAt += 1;
      window.setTimeout(() => socket?.push({ type: "project_upsert", project: structuredClone(value) }), 0);
    }
    saveModel();
    // The page reads the project again rather than the workspace, so the workspace is a stand-in.
    return { workspace: { id: workspaceId } as never, preview };
  },
  addProjectLocation: async (projectId: string, body: { runnerId: string; workspaceId: string }) => {
    const owningProject = model.projects.find((candidate) => candidate.id === projectId);
    const workspace = runner.workspaces.find((candidate) => candidate.id === body.workspaceId);
    if (!owningProject || !workspace || body.runnerId !== runner.runnerId) throw new Error("workspace not found");
    const existing = owningProject.locations.find((location) =>
      location.runnerId === body.runnerId && location.workspaceId === body.workspaceId);
    if (existing) return { project: structuredClone(owningProject) };
    const location = {
      id: `location-${projectId}-${body.workspaceId}`,
      projectId,
      runnerId: body.runnerId,
      workspaceId: body.workspaceId,
      name: workspace.name,
      path: workspace.path,
      source: "reported" as const,
      availability: "available" as const,
      isDefault: owningProject.locations.length === 0,
      activeSessionCount: 0,
      unarchivedSessionCount: 0,
      totalSessionCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    owningProject.locations.push(location);
    owningProject.updatedAt += 1;
    saveModel();
    window.setTimeout(() => socket?.push({ type: "project_upsert", project: structuredClone(owningProject) }), 0);
    return { project: structuredClone(owningProject) };
  },
  removeProjectLocation: async (projectId: string, locationId: string) => {
    const owningProject = model.projects.find((candidate) => candidate.id === projectId);
    if (!owningProject) throw new Error("project not found");
    const removed = owningProject.locations.find((candidate) => candidate.id === locationId);
    if (!removed) throw new Error("project location not found");
    owningProject.locations = owningProject.locations.filter((candidate) => candidate.id !== locationId);
    if (removed.isDefault && owningProject.locations[0]) owningProject.locations[0].isDefault = true;
    owningProject.updatedAt += 1;
    saveModel();
    window.setTimeout(() => {
      socket?.push({ type: "project_upsert", project: structuredClone(owningProject) });
    }, 0);
    return { project: structuredClone(owningProject) };
  },
  renameProjectLocation: async (projectId: string, locationId: string, name: string) => {
    const owningProject = model.projects.find((candidate) => candidate.id === projectId);
    const location = owningProject?.locations.find((candidate) => candidate.id === locationId);
    if (!owningProject || !location) throw new Error("project location not found");
    const trimmed = name.trim().replace(/\s+/g, " ");
    if (!trimmed) throw new Error("Enter a location name of 1–120 characters, without control characters.");
    location.name = trimmed;
    location.nameSource = "user";
    owningProject.updatedAt += 1;
    saveModel();
    window.setTimeout(() => socket?.push({ type: "project_upsert", project: structuredClone(owningProject) }), 0);
    return { project: structuredClone(owningProject) };
  },
  setDefaultProjectLocation: async (projectId: string, locationId: string) => {
    const owningProject = model.projects.find((candidate) => candidate.id === projectId);
    if (!owningProject || !owningProject.locations.some((candidate) => candidate.id === locationId)) throw new Error("project location not found");
    for (const location of owningProject.locations) location.isDefault = location.id === locationId;
    owningProject.updatedAt += 1;
    saveModel();
    window.setTimeout(() => socket?.push({ type: "project_upsert", project: structuredClone(owningProject) }), 0);
    return { project: structuredClone(owningProject) };
  },
  deleteProject: async (projectId: string) => {
    if (!model.projects.some((candidate) => candidate.id === projectId)) throw new Error("project not found");
    model.projects = model.projects.filter((candidate) => candidate.id !== projectId);
    const changed = model.sessions.filter((candidate) => candidate.projectId === projectId);
    for (const value of changed) {
      value.projectId = null;
      value.projectLocationId = null;
      value.updatedAt += 1;
    }
    saveModel();
    window.setTimeout(() => {
      socket?.push({ type: "project_removed", projectId });
      for (const value of changed) socket?.push({ type: "session_upsert", session: structuredClone(value) });
    }, 0);
    return { deleted: true as const };
  },
  revealWorkspace: async () => ({ ok: true as const }),
  // The Files tool's folder (#2852): a root with one source folder.
  listSessionFiles: async (_sessionId: string, path: string) => ({
    path,
    entries: path === "src"
      ? [{ name: "session.ts", path: "src/session.ts", isDir: false, size: 2_048 }]
      : path === ""
        ? [
          { name: "src", path: "src", isDir: true },
          { name: "README.md", path: "README.md", isDir: false, size: 1_536 },
          { name: "package.json", path: "package.json", isDir: false, size: 812 },
        ]
        : [],
  }),
  readSessionFile: async (_sessionId: string, path: string) => ({ path, content: `// ${path}\n`, size: 16 }),
  searchWorkspaceReferences: async (_sessionId: string, query: string) => ({
    results: [{ path: "src/session.ts", isDirectory: false }].filter((candidate) => candidate.path.includes(query)),
    truncated: false,
  }),
  createWorkspaceReference: async (_sessionId: string, target: CreateWorkspaceReferenceRequest) => {
    const reference: WorkspaceReference = {
      artifactId: `workspace:${target.path}`,
      mimeType: "application/vnd.wollipog.workspace-reference+json",
      sizeBytes: 0,
      sha256: "a".repeat(64),
      referenceVersion: 1,
      kind: target.kind,
      path: target.path,
      rootFingerprint: "b".repeat(64),
      targetFingerprint: "a".repeat(64),
    };
    return { reference };
  },
  // Legacy workspace re-filing (#2163): control planes without projects.
  setWorkspace: async (id: string, workspaceId: string | null) => {
    workspaceMoveCount += 1;
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error("session not found");
    const workspace = workspaceId ? runner.workspaces.find((candidate) => candidate.id === workspaceId) : undefined;
    if (workspaceId && !workspace) throw new Error("workspace not found");
    value.workspaceId = workspaceId;
    value.workspaceName = workspace?.name ?? null;
    value.updatedAt += 1;
    saveModel();
    window.setTimeout(() => socket?.push({ type: "session_upsert", session: structuredClone(value) }), 0);
    return structuredClone(value);
  },
  createWorkspace: async (_runnerId: string, body: { name: string; path: string }) => {
    const workspace = { id: `created-workspace-${runner.workspaces.length + 1}`, name: body.name, path: body.path };
    runner.workspaces.push(workspace);
    window.setTimeout(() => socket?.push({ type: "runner_upsert", runner: structuredClone(runner) }), 0);
    return { workspace: structuredClone(workspace) };
  },
  listDirectory: async (_runnerId: string, path: string) => {
    const at = path || "/repos";
    const parent = at === "/" ? null : at.slice(0, at.lastIndexOf("/")) || "/";
    const entries = at === "/repos"
      ? ["alpha", "billing-service", "loose"].map((name) => ({ name, path: `/repos/${name}`, isDir: true }))
      : [];
    return { path: at, parent, entries };
  },
  ...(SHELL_PROJECTS_MODE === "locations" ? {
    projectLocationWorktreeSetup: (_projectId: string, locationId: string) => {
      const status = LOCATION_SETUP[locationId];
      return status ? Promise.resolve({ locationId, status: structuredClone(status) }) : new Promise<never>(() => {});
    },
    generateProjectLocationWorktreeSetup: async (_projectId: string, locationId: string) => {
      LOCATION_SETUP[locationId] = { status: "valid", hash: "b".repeat(64) };
      return { locationId, status: structuredClone(LOCATION_SETUP[locationId]!), path: ".wollipog.json" as const, detected: ["pnpm"] };
    },
    dismissWorktreeSetupNotice: async () => undefined,
  } : {}),
} as ApiClient;

if (SCENARIO === "inbox-triage") {
  installInboxTriageFixture(client, model.sessions, (message) => socket?.push(message));
}

/** `?sideChat=<state>` (#2863): the open session's side chat, in a state `side-chat-fixture.ts` names. */
const SIDE_CHAT_STATE = FIXTURE_QUERY.get("sideChat") as SideChatFixtureState | null;
const sideChatFixture = SIDE_CHAT_STATE && SIDE_CHAT_STATES.includes(SIDE_CHAT_STATE)
  ? installSideChatFixture(client, SIDE_CHAT_STATE, (id) => model.sessions.find((candidate) => candidate.id === id))
  : null;
if (sideChatFixture) {
  (window as unknown as { __WOLLIPOG_SIDE_CHAT_E2E__: typeof sideChatFixture }).__WOLLIPOG_SIDE_CHAT_E2E__ = sideChatFixture;
}

let workspaceMoveCount = 0;
let identityTeams: TeamView[] = SHELL_PROJECTS_MODE === "access" ? structuredClone(ACCESS_TEAMS) : [];

let nextProjectUpdateError: string | null = null;

declare global {
  interface Window {
    /** Raises toasts through the real provider, for the placement and stacking specs. */
    __WOLLIPOG_TOASTS_E2E__?: { show(message: string, options?: Omit<ToastOptions, "action"> & { actionLabel?: string }): number };
    __WOLLIPOG_PROJECT_INBOX_E2E__: {
      sessionDetailLookups(): number;
      reconnectSessionSummaries(): void;
      loseConnection(): void;
      failAttempt(): void;
      restoreConnection(): void;
      connectionAttempts(): number;
      failNextProjectUpdate(message?: string): void;
      updateProject(id: string, patch: Partial<Pick<ProjectView, "name" | "hidden" | "childSessionDefaults" | "memorySharing">>): void;
      updateSession(
        id: string,
        patch: Partial<Pick<SessionView,
          "projectId" | "projectName" | "projectLocationId" | "audience" | "status" | "queued" | "queueHeld" |
          "pendingApproval" | "activeTurnId" | "adopted" | "importLocationReady" | "agentCapabilities" |
          "steeringAttempts" | "preview" | "lastEventAt" | "title" | "titleSource" | "maxChildSessions">>,
      ): void;
      emitUserMessage(id: string, text: string, turnId: string): void;
      emitAgentMessage(id: string, text: string): void;
      /** Append one event as the runner would, such as a provider compaction (#1224). */
      emitSessionEvent(id: string, payload: SessionEvent["payload"]): void;
      emitActiveSubagent(id: string, toolCallId: string): void;
      sessionEventPageRequests(): Array<{ sessionId: string; after: number; direction?: "backward" }>;
      setSyntheticSessionGap(id: string, lastSeq: number): void;
      setSyntheticTailIncomplete(id: string, incomplete: boolean): void;
      holdSyntheticHistoryRead(direction: "forward" | "tail", after?: number): void;
      releaseSyntheticHistoryRead(): void;
      reconnectSyntheticHistory(): void;
      emitCanonicalSteeredMessage(id: string, text: string, turnId: string, submissionId: string): void;
      emitSteeringReceipt(id: string, attempt: SteeringAttemptView): void;
      setNextSteeringResult(result: SteeringFixtureResult): void;
      failNextSteeringRequest(): void;
      deferNextSteeringResult(): void;
      settleDeferredSteeringResult(result: SteeringFixtureResult): void;
      promptRequests(): PromptFixtureRequest[];
      recoveryRequests(): Array<{ id: string; turn: number; handoff?: { agentId: string; config: SessionConfig } }>;
      handoffRequests(): Array<{ id: string; turn: number; agentId: string; config: SessionConfig }>;
      restartRequests(): string[];
      approvalRequests(): Array<{ sessionId: string; requestId: string; optionId: string | null }>;
      sessionCommandRequests(): SessionCommandFixtureRequest[];
      retitleRequests(): string[];
      deferNextRetitle(): void;
      settleDeferredRetitle(result: { title?: string; error?: string }): void;
      composerDraft(id: string): Promise<ComposerDraft | null>;
      /** Stores a draft before its session opens, as one left from an earlier visit (#2177). */
      seedComposerDraft(id: string, text: string, images: PromptImageInput[]): Promise<boolean>;
      failNextSessionCommandResponse(): void;
      deferNextSessionCommandResponse(): void;
      settleDeferredSessionCommandResponse(): void;
      reviewRequests(): Array<{ sessionId: string; revision: string }>;
      deferNextReview(): void;
      settleDeferredReview(): void;
      deferNextPrompt(): void;
      settleDeferredPrompt(): void;
      steeringRequests(): SteerRequest[];
      steeringResolutionRequests(): Array<{
        sessionId: string;
        submissionId: string;
        action: "queue_again" | "dismiss";
      }>;
      deferNextSteeringResolutions(count?: number): void;
      settleDeferredSteeringResolution(submissionId: string): void;
      deferNextCancelTurn(): void;
      settleDeferredCancelTurn(): void;
      setRunnerProtocolVersion(version: number): void;
      setProjectMemoryClaudeVersion(version: string): void;
      setRunnerStatus(status: RunnerView["status"]): void;
      /** The editors the fixture machine advertises; none by default, so Open is Open Folder. */
      setRunnerEditors(editors: NonNullable<RunnerView["editors"]>): void;
      setOrchestratorAgentFixture(options: {
        context: "native" | "wsl";
        permissionModes: string[];
        requirement?: string;
        /** Present the fixture agent as this harness; Codex app-server when omitted. */
        driver?: "claude-code" | "codex-app-server" | "pi";
        /** Publish the runner-attested additive role flag (`capabilities.orchestratorAdditive`). */
        orchestratorAdditive?: boolean;
        /** Advertise the v160 control-plane capability for an independent Session Role. */
        controlPlaneRole?: boolean;
        /** Host platform of the fixture runner. Codex's audited sandbox exists on Linux and macOS
         * only, and that is the coupled preset's precondition rather than the additive role's. */
        os?: RunnerView["os"];
      }): void;
      pushSnapshot(): void;
      deferNextGit(id: string, action: GitFixtureAction): void;
      settleDeferredGit(id: string, action: GitFixtureAction): void;
      failNextGit(id: string, action: GitFixtureAction, message?: string): void;
      setGitUnavailable(id: string, unavailable: boolean): void;
      setGitSummary(id: string, patch: Partial<GitSummaryInfo>): void;
      setGitStatus(id: string, patch: Partial<GitStatusInfo>): void;
      gitRequestCounts(id: string): { status: number; summary: number };
      setSlashCommands(
        commands: AgentSlashCommand[],
        permissionModes?: string[],
        options?: {
          supportsImages?: boolean;
          attachmentPolicy?: ProviderComposerCommand["attachmentPolicy"];
          models?: AgentCapabilities["models"];
        },
      ): void;
      setSupportsSteering(id: string, supported: boolean | undefined): void;
      replaceSessionSnapshot(id: string, patch: Partial<SessionView>): void;
      replaceSessionEventHistory(id: string, payloads: SessionEvent["payload"][]): void;
      /** Deleted from another client: gone from the snapshot, and a lookup answers 404 (#2202). */
      deleteSession(id: string): void;
      replaceSnapshot(): void;
      settleInterrupted(id: string): void;
      upsertProject(project: ProjectView): void;
      removeProject(id: string): void;
      model(): FixtureModel;
      lastCreateSessionRequest(): CreateSessionRequest | null;
      terminalOpenCount(): number;
      /** The shell API's calls (#2868): sizes reported per shell, input, opens and closes. */
      shellCalls(): typeof shellCalls;
      cancelTurnCount(): number;
      /** The next prompt is recorded, then fails as a request that never got an answer (#2156). */
      failNextPrompt(): void;
      failNextCancelTurn(): void;
      seedQueuedEditRecovery(sessionId: string, recovery: QueuedPromptEditRecovery): void;
      /** Whether a queued message Save is waiting, and what ends it. */
      queuedEditSaving(): boolean;
      settleQueuedEdit(saved: boolean): void;
      /** What opening a queued message to edit reads as its attachments, in place of five PNGs. */
      setQueuedPromptImages(sessionId: string, promptId: string, images: PromptImageInput[]): void;
      setDescendantRequests(state: "one" | "empty"): void;
      deferNextDescendantRequests(): void;
      settleDeferredDescendantRequests(): void;
      failNextDescendantRequests(): void;
      descendantRequestCallCount(): number;
      workspaceMoveCount(): number;
      setIdentityTeams(teams: TeamView[]): void;
    };
  }
}

window.__WOLLIPOG_PROJECT_INBOX_E2E__ = {
  sessionDetailLookups: () => sessionDetailLookups,
  reconnectSessionSummaries() {
    const inventory = snapshot();
    socket?.push({ ...inventory,sessions: [],sessionsComplete: false });
    const summaries = inventory.sessions.map((session): SessionView => ({ ...session,projection: "summary",
      agentCapabilities: undefined,
      worktrees: session.worktrees?.filter((tree) => tree.path === session.worktreePath).map(({ id,path,branch,source,baseRef,defaultBranch,pullRequest }) =>
        ({ id,path,branch,source,baseRef,defaultBranch,pullRequest })),
      queued: undefined,pendingPrompts: undefined,
      pendingApproval: session.pendingApproval ? { requestId: session.pendingApproval.requestId,
        kind: session.pendingApproval.kind,title: session.pendingApproval.title,options: [] } : null }));
    socket?.push({ type: "session_snapshot_page",sessions: summaries.slice(0,1),complete: false });
    window.setTimeout(() => socket?.push({ type: "session_snapshot_page",sessions: summaries.slice(1),complete: true }),250);
  },
  loseConnection() {
    connectionLost = true;
    socket?.onclose?.({ code: 1006 });
  },
  failAttempt: failUnansweredSocket,
  /** Answers the attempt that is open, or lets the next one be answered. */
  restoreConnection() {
    connectionLost = false;
    failUnansweredSocket();
  },
  connectionAttempts: () => connectionAttempts,
  workspaceMoveCount: () => workspaceMoveCount,
  setIdentityTeams(teams) {
    identityTeams = structuredClone(teams);
  },
  setDescendantRequests(state) {
    descendantRequestRows = state === "one" ? [descendantRequestFixture()] : [];
  },
  deferNextDescendantRequests() {
    deferNextDescendantRequest = true;
  },
  settleDeferredDescendantRequests() {
    if (!pendingDescendantRequestSettlement) throw new Error("no deferred descendant request");
    pendingDescendantRequestSettlement();
  },
  failNextDescendantRequests() {
    failNextDescendantRequest = true;
  },
  descendantRequestCallCount: () => descendantRequestCallCount,
  failNextProjectUpdate(message = "Could not save Project settings. Please retry.") { nextProjectUpdateError = message; },
  updateProject(id, patch) {
    const value = model.projects.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown Project: ${id}`);
    Object.assign(value, patch, { updatedAt: value.updatedAt + 1 });
    saveModel();
    socket?.push({ type: "project_upsert", project: structuredClone(value) });
  },
  retitleRequests: () => structuredClone(retitleRequests),
  deferNextRetitle() {
    deferNextRetitleRequest = true;
  },
  settleDeferredRetitle(result) {
    if (!pendingRetitleSettlement) throw new Error("no deferred retitle request");
    pendingRetitleSettlement(result);
  },
  updateSession(id, patch) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    Object.assign(value, patch, { updatedAt: value.updatedAt + 1 });
    saveModel();
    socket?.push({ type: "session_upsert", session: structuredClone(value) });
  },
  emitUserMessage(id, text, turnId) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    const seq = value.messageCount + 1;
    value.messageCount = seq;
    value.updatedAt += 1;
    value.lastEventAt = value.updatedAt;
    const event: SessionEvent = {
      id: seq,
      sessionId: id,
      seq,
      ts: value.updatedAt,
      payload: { kind: "user_message", text, turnId },
    };
    sessionEvents.set(id, [...(sessionEvents.get(id) ?? []), event]);
    socket?.push({ type: "session_event", event: structuredClone(event) });
    pushSession(value);
  },
  emitAgentMessage(id, text) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    const seq = value.messageCount + 1;
    value.messageCount = seq;
    value.updatedAt += 1;
    value.lastEventAt = value.updatedAt;
    const event: SessionEvent = {
      id: seq,
      sessionId: id,
      seq,
      ts: value.updatedAt,
      payload: {
        kind: "agent_message",
        text,
        final: true,
        messageId: `streamed-preview-message-${seq}`,
      },
    };
    sessionEvents.set(id, [...(sessionEvents.get(id) ?? []), event]);
    socket?.push({ type: "session_event", event: structuredClone(event) });
    pushSession(value);
  },
  emitSessionEvent(id, payload) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    const seq = value.messageCount + 1;
    value.messageCount = seq;
    value.updatedAt += 1;
    value.lastEventAt = value.updatedAt;
    const event: SessionEvent = { id: seq, sessionId: id, seq, ts: value.updatedAt, payload: structuredClone(payload) };
    sessionEvents.set(id, [...(sessionEvents.get(id) ?? []), event]);
    socket?.push({ type: "session_event", event: structuredClone(event) });
    pushSession(value);
  },
  emitActiveSubagent(id, toolCallId) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    const seq = value.messageCount + 1;
    value.messageCount = seq;
    value.updatedAt += 1;
    value.lastEventAt = value.updatedAt;
    const event: SessionEvent = {
      id: seq,
      sessionId: id,
      seq,
      ts: value.updatedAt,
      payload: {
        kind: "tool_call",
        toolCallId,
        title: "Background Agent",
        text: "",
        toolKind: "agent",
        status: "in_progress",
        subagentLifecycle: "running",
      },
    };
    sessionEvents.set(id, [...(sessionEvents.get(id) ?? []), event]);
    socket?.push({ type: "session_event", event: structuredClone(event) });
    pushSession(value);
  },
  sessionEventPageRequests: () => structuredClone(sessionEventPageRequests),
  setSyntheticSessionGap(id, lastSeq) {
    if (!SYNTHETIC_HISTORY_GAP) throw new Error("Synthetic gaps require the paused-history-gap scenario");
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value || !Number.isSafeInteger(lastSeq) || lastSeq < value.messageCount) throw new Error("Invalid synthetic tail");
    syntheticSessionTails.set(id, lastSeq);
    value.messageCount = lastSeq;
    value.updatedAt += 1;
    pushSession(value);
  },
  setSyntheticTailIncomplete(id, incomplete) {
    if (!SYNTHETIC_HISTORY_GAP) throw new Error("Incomplete tails require the paused-history-gap scenario");
    if (incomplete) syntheticIncompleteTails.add(id);
    else syntheticIncompleteTails.delete(id);
  },
  holdSyntheticHistoryRead(direction, after) {
    syntheticHistoryHold?.release();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    syntheticHistoryHold = { direction, after, waiting, release };
  },
  releaseSyntheticHistoryRead() {
    syntheticHistoryHold?.release();
    syntheticHistoryHold = null;
  },
  reconnectSyntheticHistory() {
    if (!SYNTHETIC_HISTORY_GAP) throw new Error("Synthetic reconnects require the paused-history-gap scenario");
    socket?.onclose?.({ code: 1006 });
  },
  emitCanonicalSteeredMessage(id, text, turnId, submissionId) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    pushCanonicalSteeredMessage(value, text, turnId, submissionId);
    pushSession(value);
  },
  emitSteeringReceipt(id, attempt) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    upsertSteeringAttempt(value, attempt);
    pushSession(value);
  },
  setNextSteeringResult(result) {
    nextSteeringResult = structuredClone(result);
  },
  failNextSteeringRequest() {
    failNextSteeringRequest = true;
  },
  deferNextSteeringResult() {
    if (pendingSteeringSettlement) throw new Error("a steering result is already deferred");
    deferNextSteeringResult = true;
  },
  settleDeferredSteeringResult(result) {
    if (!pendingSteeringSettlement) throw new Error("no steering result is awaiting settlement");
    pendingSteeringSettlement(structuredClone(result));
  },
  promptRequests: () => structuredClone(promptRequests),
  recoveryRequests: () => structuredClone(recoveryRequests),
  handoffRequests: () => structuredClone(handoffRequests),
  restartRequests: () => structuredClone(restartRequests),
  approvalRequests: () => structuredClone(approvalRequests),
  sessionCommandRequests: () => structuredClone(sessionCommandRequests),
  composerDraft: (id) => loadComposerDraft(id, "project-inbox-e2e"),
  seedComposerDraft: (id, text, images) => saveComposerDraft(id, text, images, "project-inbox-e2e"),
  failNextSessionCommandResponse() {
    failNextSessionCommandResponse = true;
  },
  deferNextSessionCommandResponse() {
    if (pendingSessionCommandSettlement) throw new Error("a session command response is already deferred");
    deferNextSessionCommandResponse = true;
  },
  settleDeferredSessionCommandResponse() {
    if (!pendingSessionCommandSettlement) throw new Error("no session command response is awaiting settlement");
    pendingSessionCommandSettlement();
  },
  reviewRequests: () => structuredClone(reviewRequests),
  deferNextReview() {
    if (pendingReviewSettlement) throw new Error("a review is already deferred");
    deferNextReviewRequest = true;
  },
  settleDeferredReview() {
    if (!pendingReviewSettlement) throw new Error("no review is awaiting settlement");
    pendingReviewSettlement();
  },
  deferNextPrompt() {
    if (pendingPromptSettlement) throw new Error("a prompt is already deferred");
    deferNextPromptRequest = true;
  },
  settleDeferredPrompt() {
    if (!pendingPromptSettlement) throw new Error("no prompt is awaiting settlement");
    pendingPromptSettlement();
  },
  steeringRequests: () => structuredClone(steeringRequests),
  steeringResolutionRequests: () => structuredClone(steeringResolutionRequests),
  deferNextSteeringResolutions(count = 1) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("deferred resolution count must be positive");
    deferredSteeringResolutionCount += count;
  },
  settleDeferredSteeringResolution(submissionId) {
    const settle = pendingSteeringResolutionSettlements.get(submissionId);
    if (!settle) throw new Error(`no steering resolution is awaiting settlement: ${submissionId}`);
    settle();
  },
  deferNextCancelTurn() {
    if (pendingCancelTurnSettlement) throw new Error("a cancel turn request is already deferred");
    deferNextCancelTurnRequest = true;
  },
  settleDeferredCancelTurn() {
    if (!pendingCancelTurnSettlement) throw new Error("no cancel turn request is awaiting settlement");
    pendingCancelTurnSettlement();
  },
  setProjectMemoryClaudeVersion(version) {
    runner.agents = [...runner.agents.filter((agent) => agent.id !== "memory-claude"), {
      id: "memory-claude", name: "Claude", command: "claude", args: [], env: {},
      driver: "claude-code", context: { kind: "native" }, version, available: true,
    }];
    socket?.push({ type: "runner_upsert", runner: structuredClone(runner) });
  },
  setRunnerProtocolVersion(version) {
    runner.protocolVersion = version;
    socket?.push(snapshot());
  },
  setRunnerStatus(status) {
    runner.status = status;
    socket?.push(snapshot());
  },
  setRunnerEditors(editors) {
    runner.editors = editors;
    socket?.push(snapshot());
  },
  setOrchestratorAgentFixture(options) {
    const agent = runner.agents[0]!;
    const capabilities = agent.capabilities;
    runner.os = options.os ?? "linux";
    agent.context = options.context === "wsl"
      ? { kind: "wsl", distro: "Ubuntu-24.04" }
      : { kind: "native" };
    agent.capabilities = {
      ...capabilities,
      models: capabilities?.models ?? [],
      effortLevels: capabilities?.effortLevels ?? [],
      slashCommands: capabilities?.slashCommands ?? [],
      supportsImages: capabilities?.supportsImages ?? false,
      supportsApprovals: capabilities?.supportsApprovals ?? true,
      permissionModes: [...options.permissionModes],
      ...(options.orchestratorAdditive ? { orchestratorAdditive: true } : {}),
    };
    if (options.driver === "pi") {
      agent.driver = "pi";
      agent.name = "Pi";
      agent.codexAppServer = undefined;
    } else if (options.driver === "claude-code") {
      agent.driver = "claude-code";
      agent.name = "Claude Code";
      agent.codexAppServer = undefined;
    } else {
      agent.codexAppServer = {
        status: "supported",
        appServerAvailable: true,
        orchestratorApproval: options.requirement
          ? { status: "unsupported", failure: options.requirement }
          : { status: "supported" },
      };
    }
    orchestratorRoleSupported = options.controlPlaneRole === true;
    socket?.push(snapshot());
  },
  pushSnapshot() {
    socket?.push(snapshot());
  },
  deferNextGit(id, action) {
    const key = gitRequestKey(id, action);
    if ((pendingGitRequests.get(key)?.length ?? 0) > 0) throw new Error(`a Git request is already pending: ${key}`);
    deferredGitRequests.add(key);
  },
  settleDeferredGit(id, action) {
    const key = gitRequestKey(id, action);
    const settlements = pendingGitRequests.get(key);
    if (!settlements?.length) throw new Error(`no Git request is awaiting settlement: ${key}`);
    heldGitSessions.delete(id);
    pendingGitRequests.delete(key);
    for (const settle of settlements) settle();
  },
  failNextGit(id, action, message = "Simulated Git status failure") {
    failingGitRequests.set(gitRequestKey(id, action), message);
  },
  setGitUnavailable(id, unavailable) {
    if (unavailable) unavailableGitSessions.add(id);
    else unavailableGitSessions.delete(id);
  },
  setGitSummary(id, patch) {
    const fixture = gitFixtures.get(id);
    if (!fixture) throw new Error(`unknown Git fixture: ${id}`);
    Object.assign(fixture.summary, structuredClone(patch));
  },
  setGitStatus(id, patch) {
    const fixture = gitFixtures.get(id);
    if (!fixture) throw new Error(`unknown Git fixture: ${id}`);
    Object.assign(fixture.status, structuredClone(patch));
  },
  gitRequestCounts(id) {
    return structuredClone(gitRequestCounts.get(id) ?? { status: 0, summary: 0 });
  },
  setSlashCommands(commands, permissionModes = [], options = {}) {
    const capabilities = runner.agents[0]!.capabilities;
    fixtureProviderCommandAttachmentPolicy = options.attachmentPolicy ?? "send";
    updateFixtureProviderCommandAttachmentPolicy?.(fixtureProviderCommandAttachmentPolicy);
    runner.agents[0]!.capabilities = {
      ...capabilities,
      models: options.models ?? capabilities?.models ?? [],
      effortLevels: capabilities?.effortLevels ?? [],
      supportsImages: options.supportsImages ?? capabilities?.supportsImages ?? false,
      supportsApprovals: capabilities?.supportsApprovals ?? true,
      slashCommands: structuredClone(commands),
      permissionModes: [...permissionModes],
    };
    socket?.push(snapshot());
  },
  setSupportsSteering(id, supported) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    const sessionCapabilities: SessionCapabilityOverlay = { ...value.agentCapabilities };
    if (supported === undefined) delete sessionCapabilities.supportsSteering;
    else sessionCapabilities.supportsSteering = supported;
    value.agentCapabilities = sessionCapabilities;
    runner.agents[0]!.capabilities = {
      models: [],
      effortLevels: [],
      slashCommands: [{ name: "review", source: "builtin", description: "Review the current changes" }],
      supportsImages: false,
      supportsApprovals: true,
      ...(supported === undefined ? {} : { supportsSteering: supported }),
    };
    socket?.push(snapshot());
  },
  replaceSessionSnapshot(id, patch) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    Object.assign(value, structuredClone(patch));
    saveModel();
    socket?.push(snapshot());
  },
  replaceSessionEventHistory(id, payloads) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    value.eventEpoch = (value.eventEpoch ?? 0) + 1;
    value.messageCount = payloads.length;
    value.updatedAt += 1;
    syntheticSessionTails.delete(id);
    sessionEvents.set(id, payloads.map((payload, index) => ({
      id: index + 1, sessionId: id, seq: index + 1, ts: value.updatedAt,
      payload: structuredClone(payload),
    })));
    saveModel();
    socket?.push(snapshot());
  },
  replaceSnapshot() {
    socket?.push(snapshot());
  },
  deleteSession(id) {
    model.sessions = model.sessions.filter((candidate) => candidate.id !== id);
    saveModel();
    socket?.push({ type: "session_removed", sessionId: id });
  },
  settleInterrupted(id) {
    const value = model.sessions.find((candidate) => candidate.id === id);
    if (!value) throw new Error(`unknown session: ${id}`);
    const seq = value.messageCount + 1;
    const resumed = value.queued?.[0];
    value.messageCount = seq;
    value.status = "idle";
    value.queueHeld = false;
    value.activeTurnId = undefined;
    value.updatedAt += 1;
    value.lastEventAt = value.updatedAt;
    saveModel();
    socket?.push({
      type: "session_event",
      event: { id: seq, sessionId: id, seq, ts: value.updatedAt, payload: { kind: "turn_interrupted" } },
    });
    socket?.push({ type: "session_upsert", session: structuredClone(value) });
    if (resumed) {
      setTimeout(() => {
        value.queued?.shift();
        value.status = "running";
        value.activeTurnId = resumed.id;
        value.updatedAt += 1;
        value.lastEventAt = value.updatedAt;
        saveModel();
        socket?.push({ type: "session_upsert", session: structuredClone(value) });
      }, 0);
    }
  },
  upsertProject(project) {
    const index = model.projects.findIndex((candidate) => candidate.id === project.id);
    if (index === -1) model.projects.push(structuredClone(project));
    else model.projects[index] = structuredClone(project);
    saveModel();
    socket?.push({ type: "project_upsert", project: structuredClone(project) });
  },
  removeProject(id) {
    model.projects = model.projects.filter((candidate) => candidate.id !== id);
    saveModel();
    socket?.push({ type: "project_removed", projectId: id });
  },
  model: () => structuredClone(model),
  lastCreateSessionRequest: () => structuredClone(lastCreateSessionRequest),
  terminalOpenCount: () => terminalOpenCount,
  shellCalls: () => structuredClone(shellCalls),
  cancelTurnCount: () => cancelTurnCount,
  failNextPrompt: () => {
    failNextPromptRequest = true;
  },
  failNextCancelTurn: () => {
    failNextCancelTurn = true;
  },
  seedQueuedEditRecovery(sessionId, recovery) {
    const saved = saveDurableQueuedEditRecovery({
      instanceScope: "project-inbox-e2e",
      accountKey: queuedEditRecoveryAccountKey("fixture-organization", "fixture-user"),
      sessionId,
    }, recovery);
    if (!saved) throw new Error("queued edit recovery was not saved");
  },
  queuedEditSaving: () => pendingQueuedEditSettlement !== null,
  settleQueuedEdit(saved) {
    if (!pendingQueuedEditSettlement) throw new Error("no queued message Save is waiting");
    pendingQueuedEditSettlement(saved);
  },
  setQueuedPromptImages(sessionId, promptId, images) {
    // Each its own object, as a read from the server would give: the composer keys attachments by
    // identity, so a repeated image must not arrive as the same object twice.
    queuedPromptImages.set(`${sessionId}/${promptId}`, images.map((image) => structuredClone(image)));
  },
};

function FixtureSurface() {
  const rightPanel = useRightPanelState();
  const { navigate } = useStoreActions();
  const view = useStoreSelector((state) => state.view);
  const sessions = useStoreSelector((state) => state.sessions);
  const isMobile = useIsMobile();
  const [providerCommandAttachmentPolicy, setProviderCommandAttachmentPolicy] = useState(
    fixtureProviderCommandAttachmentPolicy,
  );
  updateFixtureProviderCommandAttachmentPolicy = setProviderCommandAttachmentPolicy;
  const [newSession, setNewSession] = useState<{ preset?: NewSessionPreset } | null>(null);
  const [terminalSessionId, setTerminalSessionId] = useState<string | null>(null);
  const shortcutPresetRef = useRef<NewSessionPreset | undefined>(undefined);
  const openNewSession = useCallback((preset?: NewSessionPreset) => setNewSession({ preset }), []);
  const openShortcutSession = useCallback(() => openNewSession(shortcutPresetRef.current), [openNewSession]);
  const setShortcutPreset = useCallback((preset?: NewSessionPreset) => {
    shortcutPresetRef.current = preset;
  }, []);
  const openTerminal = useCallback(() => {
    terminalOpenCount += 1;
    setTerminalSessionId(model.sessions.at(-1)?.id ?? null);
  }, []);
  useNewSessionShortcut(true, openShortcutSession);
  // As in the Shell, an open side panel covers the phone's session app bar, which is not rendered (#2843).
  const mobileSessionShell = INCLUDE_SESSION_SHELL && isMobile && view.name === "session" && !rightPanel.open ? (
    <Header
      view={view}
      sessionActions={(
        <>
          {/* Production's glyphs and small size, so the phone top bar's icon rule has an icon to size
              (#2081) and each toggle borrows its 44px touch target (#2146). */}
          <div className="panel-toggles" role="group" aria-label="Panels">
            <button type="button" className="icon-btn sm" aria-label="Pinned Summary" aria-pressed="false"><InfoIcon size={16} /></button>
            <button type="button" className="icon-btn sm" aria-label="Terminal" aria-pressed="false"><CommandLineIcon size={16} /></button>
            <button type="button" className="icon-btn sm" aria-label="Side Panel" aria-pressed="false"><PanelRightIcon size={16} /></button>
          </div>
        </>
      )}
      sessionTitle={sessionDisplayTitle(sessions.get(view.id)?.title ?? "") || "Session"}
      onSessionBack={() => navigate({ name: "inbox" })}
    />
  ) : null;
  if (view.name === "projects") {
    return (
      <>
        <ProjectsView selectedProjectId={view.id} pane={view.pane} onNewSession={openNewSession} />
        {newSession && (
          <NewSessionDialog
            preset={newSession.preset}
            onClose={() => setNewSession(null)}
            onOpenTerminal={openTerminal}
          />
        )}
      </>
    );
  }
  if (view.name === "session" && SCENARIO !== "conversation-steering" &&
      SCENARIO !== "preview-follow" && SCENARIO !== "preview-opening-fill" &&
      SCENARIO !== "permission-mode-layout") {
    return (
      <>
        {mobileSessionShell}
        <SessionDetail
          sessionId={view.id}
          mode="expanded"
          rightPanel={rightPanel}
          onOpenTerminal={openTerminal}
          pinnedSummary={staticPinnedSummary(STATIC_SUMMARY_OPEN)}
          providerCommandAttachmentPolicy={providerCommandAttachmentPolicy}
        />
        {terminalSessionId === view.id && (
          <SessionTerminalsProvider sessionId={view.id}>
            <ShellDock
              sessionId={view.id}
              onClose={() => setTerminalSessionId(null)}
              // Only the full Shell (`fullShell=1`) has the side panel's Terminal tool to move to.
              onMoveToPanel={() => {}}
              theme="dark" scheme="wollipog"
            />
          </SessionTerminalsProvider>
        )}
      </>
    );
  }
  if (view.name !== "inbox" && view.name !== "session") return <div>Fixture View: {view.name}</div>;
  return (
    <>
      {mobileSessionShell}
      {/* The app's Sessions page container, so InboxView's page header lays out as it does there. */}
      <div className="page full fill">
        <InboxView
          expandedSessionId={view.name === "session" ? view.id : null}
          rightPanel={rightPanel}
          onOpenTerminal={openTerminal}
          pinnedSummary={staticPinnedSummary(STATIC_SUMMARY_OPEN)}
          onNewSession={openNewSession}
          onShortcutNewSessionPresetChange={setShortcutPreset}
        />
      </div>
      {view.name === "session" && terminalSessionId === view.id && (
        <SessionTerminalsProvider sessionId={view.id}>
          <ShellDock
            sessionId={view.id}
            onClose={() => setTerminalSessionId(null)}
            onMoveToPanel={() => {}}
            theme="dark" scheme="wollipog"
          />
        </SessionTerminalsProvider>
      )}
      {newSession && (
        <NewSessionDialog
          preset={newSession.preset}
          onClose={() => setNewSession(null)}
          onOpenTerminal={openTerminal}
        />
      )}
    </>
  );
}

function ToastHook() {
  const feedback = useFeedback();
  useEffect(() => {
    window.__WOLLIPOG_TOASTS_E2E__ = {
      show: (message, { actionLabel, ...options } = {}) => feedback.showToast(message, {
        ...options,
        ...(actionLabel ? { action: { label: actionLabel, run: () => undefined } } : {}),
      }),
    };
  }, [feedback]);
  return null;
}

/**
 * `?fullShell=1&desktopApp=mac` renders the real Shell as the macOS desktop app lays it out (#1979):
 * the instance tile in the rail, and the strip its traffic lights sit in. A browser cannot draw the
 * native window, so this is the web content's side of it.
 */
const MAC_DESKTOP_APP = FIXTURE_QUERY.get("fullShell") === "1" && FIXTURE_QUERY.get("desktopApp") === "mac";
if (MAC_DESKTOP_APP) document.documentElement.classList.add("macos-title-bar");
const fullShell = MAC_DESKTOP_APP
  ? <InstancesContextProvider value={{ ...browserInstanceManager, desktopMultiInstance: true }}><Shell /></InstancesContextProvider>
  : <Shell />;

const root = document.getElementById("root");
if (!root) throw new Error("missing #root element");
createRoot(root).render(
  <React.StrictMode>
    <InstanceScopeProvider instanceScope="project-inbox-e2e">
      <ApiProvider client={client}>
        <FeedbackProvider>
          <ToastHook />
          <StoreProvider connection={connection} navigation={navigation}>
            {FIXTURE_QUERY.get("fullShell") === "1" ? <ThemeProvider>{fullShell}</ThemeProvider> : SCENARIO === "permission-mode-layout" ? (
              <div className="app">
                <main className="main">
                  <div className="main-body inbox-main-body">
                    <FixtureSurface />
                  </div>
                </main>
              </div>
            ) : <FixtureSurface />}
          </StoreProvider>
        </FeedbackProvider>
      </ApiProvider>
    </InstanceScopeProvider>
  </React.StrictMode>,
);
