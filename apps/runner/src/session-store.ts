import type { WollipogPromptOrigin } from "@wollipog/protocol";
/**
 * Phase 2: the box's on-disk session store — the SOURCE OF TRUTH for sessions. Lives at
 * `<dataDir>/sessions/<sessionId>/` inside the runner-owned data root. Runner startup exclusively
 * leases that root, so another runner process cannot read or mutate this store concurrently.
 *
 *   <sessionId>/meta.json      session metadata incl. the resumable agent-session-id + seq high-water
 *   <sessionId>/events.ndjson  initial append-only event log (or legacy-writer directory fence)
 *   <sessionId>/events.manifest.json + events.{segment,active}.*.ndjson after lossless compaction
 *   <sessionId>/lock           per-session writer lock (owner; mtime = last refresh) so only one
 *                              process drives a turn at a time; <sessionId>/lock.guard serializes
 *                              changes to an existing lock across processes (see acquireLock)
 */

import {
  type Dirent,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  statSync,
  renameSync,
  rmSync,
  openSync,
  readSync,
  closeSync,
  fsyncSync,
  fstatSync,
  futimesSync,
  linkSync,
  lstatSync,
  truncateSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { open, rename, opendir, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import { restartResumeId } from "./restart-resume.js";
import {
  PROTOCOL_VERSION,
  SESSION_HISTORY_PAGE_MAX_BYTES,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  runnerSupportsProtocol,
  projectSessionEventPayloadForProtocol,
  sessionEventWireProjectionRequiredForProtocol,
  sessionEventWireProjectionVariant,
  SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET,
  SESSION_EVENT_WIRE_PROJECTION_VARIANTS,
} from "@wollipog/protocol";
import type {
  PermissionResolver,
  RatePricedUsageTotal,
  AgentCapabilities,
  AgentSlashCommand,
  UnsupportedSlashCommand,
  AcpRuntimeCapabilities,
  AgentContext,
  BackgroundJobStopActor,
  AgentDriverKind,
  ManagedBackgroundJobEnd,
  ManagedBackgroundJobEndReason,
  BackgroundWorkState,
  ExecutionHandoffReceipt,
  ExecutionHandoffRequest,
  ExecutionTargetRef,
  PendingApproval,
  PromptImageInput,
  ProviderAccountSwitchFailureView,
  ProviderHomeLaunchRefusalView,
  ProviderHistoryQuarantineView,
  ProviderHistoryRecoveryMode,
  RunnerCapacityBlocker,
  SessionLaunchFailureCode,
  SessionConfig,
  AcpSessionContextConfig,
  SessionEventPayload,
  SessionHistoryPageErrorCode,
  SessionCapabilityOverlay,
  SessionSnapshot,
  SessionStatus,
  SessionTitleSource,
  SessionWorktreeView,
  WorktreeRecoveryView,
} from "@wollipog/protocol";
import { RetentionResponse, scanRetentionSources } from "./history-retention.js";
import { boundHistoryPayload } from "./history-event-bound.js";
import type { WorktreeHookSnapshot } from "./worktree-setup.js";
import type { LeaseProcessEvidence } from "./provider-home-lease-evidence.js";

/** A runner process, identified by its pid and lifecycle evidence (#4256). */
export interface RetiringProviderRunner {
  pid: number;
  process: LeaseProcessEvidence;
}
import { SESSION_COMMAND_AUTHORITY_PROTOCOL_VERSION } from "./session-command-authority.js";

/** An approved, runner-verified Location switch waiting for the provider's turn to end (#4138). */
export interface PendingLocationSwitch {
  requestId: string;
  occurrenceId: string;
  workspaceId: string;
  /** Canonical path of the target repository, verified when the switch was accepted. */
  repoPath: string;
  /** Original spelling of the approved CP registration, looked up again before the switch. */
  registeredWorkspacePath?: string;
  repository: string;
  locationName: string;
  continuation: string;
  recoverBranch?: string;
  requestedAt: number;
}

/** A Location a session left (#4138), kept for attribution and cleanup of its worktrees. */
export interface LocationHistoryEntry {
  occurrenceId: string;
  workspaceId: string | null;
  repoPath: string;
  worktreePath: string | null;
  worktreeBranch?: string;
  worktrees: SessionWorktreeView[];
  switchedAt: number;
  toWorkspaceId: string;
}

/** A session's persisted metadata (superset of the protocol SessionSnapshot with runner-only fields). */
export interface SessionMeta {
  /** Logical byte length through seq after a gap-checked append. Legacy writers could skip a
   * missing sequence, even far behind the last sparse checkpoint. Validate those logs once. */
  contiguousHistoryBytes?: number;
  /** Derived semantic anchor in the local log; never a CP event identity. Missing after an
   * upgrade until ordinary append/index maintenance proves it. A read never scans the whole log. */
  historyTurnAnchor?: { logEpoch: number; seq: number; throughSeq: number };
  /** A deliberate fresh handoff may have boundary events before its first provider launch. */
  handoffPending?: boolean;
  sessionId: string;
  /** Opaque control-plane identity of the start command that created or replaced this runtime. */
  controlPlaneLaunchId?: string;
  antigravityFullControlChild?: true;
  campaignBudgetDispatch?: import("@wollipog/protocol").CampaignBudgetDispatch;
  campaignBudgetCheckpoint?: import("@wollipog/protocol").CampaignBudgetUsageCheckpoint;
  /** The campaign generation of a provider whose retirement began but is not yet proven (#3788).
   * It outlives a runner restart, so a restarted runner, which holds no provider of the session,
   * still attests no final checkpoint for a provider an interrupted shutdown may have left running. */
  retiringProviderGeneration?: string;
  /** Every runner process that has run a provider of the fenced generation since the fence was set,
   * with the evidence a later runner process proves each gone with (#4256). Absent once any of them
   * could record no evidence: such a fence is never lifted by a later runner process. */
  retiringProviderRunners?: RetiringProviderRunner[];
  /** Human-correlated two-phase role change. Retiring/prepared fence every provider submission. */
  roleConversion?: {
    command: import("@wollipog/protocol").PrepareSessionRoleMessage;
    state: "retiring" | "prepared" | "applied";
    /** A restarted runner must not mistake an unconfirmed old provider for a retired one. */
    runnerPid?: number;
    /** Instance nonce: PIDs can be reused after runner replacement. */
    runnerOwner?: string;
    providerPid?: number | null;
  };
  agentId: string | null;
  /** Opaque account identity projected to the control plane. */
  providerAccountId?: string;
  providerAccountLabel?: string;
  /** Runner-private binding captured once so config edits cannot redirect a durable session. */
  providerAccountProvider?: "claude" | "codex";
  providerCredentialHome?: string;
  /** Provider profiles (#3239): the profile id of the account HOME when this binding was made. Only
   * a binding made after the account was adopted records one; an earlier binding keeps its homes
   * without it. Every acquisition of `providerCredentialHome` expects this id, so a HOME substituted
   * under the same account (renamed or re-pointed) is refused for this session. */
  providerProfileId?: string;
  /** Runner-private source of provider history until a credential-home transfer completes. */
  providerConversationHome?: string;
  /** The folder an ACP provider conversation was created in. Google Antigravity runs every command
   * of a conversation there, whatever folder a resume names, so a launch elsewhere starts a fresh
   * conversation with a handoff instead (`conversationHandoff`). Absent for older sessions. */
  providerConversationCwd?: string;
  /** The folder a fresh Antigravity conversation replaced a conversation in, until agy has accepted
   * the handoff carrying the conversation so far. Every launch meanwhile rebuilds that handoff from
   * the event log, so parking or a runner restart before the first ordinary prompt cannot lose it. */
  pendingConversationHandoffFrom?: string;
  /** A freshly allocated Codex app-server id that has never accepted provider-visible activity.
   * Imported/forked history is never marked unused merely because its local event log is empty. */
  providerUnstartedThreadId?: string;
  /** Durable runner-private handoff target. The current binding remains authoritative until the
   * replacement provider has resumed successfully. */
  pendingProviderAccountId?: string;
  pendingProviderAccountLabel?: string;
  pendingProviderAccountProvider?: "claude" | "codex";
  pendingProviderCredentialHome?: string;
  /** The handoff target's profile id (#3239), recorded with the pending binding. */
  pendingProviderProfileId?: string;
  pendingProviderAccountSwitchAutomatic?: boolean;
  providerAccountAutomaticallySelected?: boolean;
  /** Per-session backoff, keyed by opaque provider-account id. */
  automaticProviderAccountCooldowns?: Record<string, number>;
  automaticProviderAccountLastSwitchAt?: number;
  providerAccountSwitchFailure?: ProviderAccountSwitchFailureView;
  assistantThreadTurn?: import("@wollipog/protocol").AssistantThreadHealth["turn"];
  /** (#4138) An approved Location switch, verified on this runner, that moves the live session at
   * its next turn boundary. Durable so a runner restart neither loses nor half-applies it. */
  pendingLocationSwitch?: PendingLocationSwitch;
  /** (#4138) The automatic turn a completed move owes the session, written with the move itself.
   * It is consumed when the relaunched provider queues it; a runner that stopped first resumes it. */
  pendingLocationContinuation?: { occurrenceId: string; text: string; path: string; branch: string; locationName: string; repository: string };
  /** (#4138) The last Location switch that failed; the session stayed in its previous Location. */
  locationSwitchFailure?: import("@wollipog/protocol").LocationSwitchStateView;
  /** (#4138) Each Location this session left, with the worktrees it owned there. They stay
   * attributed to that repository, and deletion still retires them from it. */
  locationHistory?: LocationHistoryEntry[];
  /** The provider-HOME lease refusal that stopped the last launch (#3240); cleared by the next. */
  providerHomeRefusal?: ProviderHomeLaunchRefusalView;
  /** Discovered adapter/CLI version, refreshed before launch for capability gates and telemetry; never an auth source. */
  agentVersion?: string;
  /** Provider task ids ended by Stop, retained after its visible job ledger is cleared. */
  stoppedBackgroundTaskIds?: string[];
  claudeUsageCheckpoint?: import("./drivers/claude-usage-accounting.js").ClaudeUsageCheckpoint;
  /** Durable event coverage for the raw baseline; generic seq repair must not advance it. */
  claudeUsageCheckpointSeq?: number;
  costReconciliationRevision?: number;
  costReconciliationDeltaUsd?: number;
  costReconciliationIdentity?: string;
  costReconciliationRepairId?: string;
  /** Discovery-verified optional CLI flags/modes, retained for restart and runner-side defense. */
  capabilities?: AgentCapabilities;
  /** Session-root command catalog. Undefined preserves the live agent catalog; [] explicitly clears it. */
  sessionSlashCommands?: AgentSlashCommand[];
  /** Runner-local proof of the exact launch boundary that produced sessionSlashCommands. */
  sessionSlashCommandProvenance?: SessionSlashCommandProvenance;
  /** Claude Code commands the agent lists but Wollipog won't send (#1224), with their reasons. */
  sessionUnsupportedSlashCommands?: UnsupportedSlashCommand[];
  /** What a Claude Code session's catalog is merged from: its command files, skills and the last
   * init list for the same provenance (#1224). */
  claudeSlashCatalogInputs?: import("./discovery/claude-slash-catalog.js").ClaudeSessionCatalogInputs;
  workspaceId: string | null;
  /** The original repo path; worktrees live in the runner data directory, outside this repo. */
  repoPath: string;
  worktreePath: string | null;
  /** Exact active worktree branch. Absent on metadata created before requested worktrees. */
  worktreeBranch?: string;
  /** Runner-private proof established at an automatic worktree's validated provider launch.
   * Separate from source=legacy, whose pinned-branch/setup/cleanup semantics must survive. */
  launchWorktreeProof?: { sessionId: string; repoPath: string; path: string; branch: string };
  /** Every attributed worktree; worktreePath/worktreeBranch select the active member. */
  worktrees?: SessionWorktreeView[];
  /** Runner-private exact approved teardown/environment snapshots keyed by stable worktree id. */
  worktreeHooks?: Record<string, WorktreeHookSnapshot>;
  /** Runner-private durable POSIX descendant markers keyed by stable worktree id. */
  worktreeProcessMarkers?: Record<string, string>;
  /** (#4209) Runner-private paths of worktrees the runner kept rather than removed because they may
   * hold a person's work, in any Location this session has been in. Deleting the session leaves them
   * where they are. A path leaves the list once the runner removes the worktree there, or makes a new
   * one there. */
  keptWorktreePaths?: string[];
  /** (#4209) `keptWorktreePaths` is complete for this session: it was made by a runner that records
   * every keep, or its earlier worktrees were looked at once. Without it, deletion first counts as
   * kept any worktree from a Location it left, or not selected, that holds work found nowhere else. */
  keptWorktreesTracked?: true;
  /** Provider-neutral placement captured at launch. Optional for pre-v60 session metadata. */
  executionTarget?: ExecutionTargetRef;
  executionHandoffRequest?: ExecutionHandoffRequest;
  executionHandoff?: ExecutionHandoffReceipt;
  /** Opaque adapter reconnect id. Runner-local only; snapshots expose its SHA-256 digest. */
  cloudAdapterHandoffKey?: string;
  driver: AgentDriverKind;
  /** Launch params, persisted so any runner on the box can re-spawn the agent to RESUME the session. */
  command: string;
  args: string[];
  /** Runtime-only launch environment. Durable session metadata always writes an empty record. */
  env: Record<string, string>;
  context: AgentContext;
  /** Agent-native resumable id (claude UUID / codex threadId / acp sessionId), or null if not resumable. */
  agentSessionId: string | null;
  /** Last live ACP handshake; determines whether the persisted id can resume after process loss. */
  acpCapabilities?: AcpRuntimeCapabilities;
  status: SessionStatus;
  /** Current durable admission wait explanation; cleared on every non-queued status. */
  capacityWait?: RunnerCapacityBlocker;
  /** Typed reason the last launch failed (#3843); kept only while the status is `failed`. */
  launchFailure?: SessionLaunchFailureCode;
  title: string;
  titleSource?: SessionTitleSource;
  providerUpdatedAt?: string;
  artifactUploads?: import("@wollipog/protocol").ArtifactUploadPreference;
  /** v428 (#5197): the effective Agent Questions preference the control plane last sent. Read when
   * the provider launches or resumes; absent when no supporting control plane has sent one. */
  agentQuestions?: import("@wollipog/protocol").AgentQuestionPreference;
  /** #5197: a question guidance block reached this session's provider conversation, so a resumed or
   * handed-off conversation without a block is told the earlier one no longer applies. */
  questionGuidanceDelivered?: boolean;
  projectMemory?: import("@wollipog/protocol").SessionProjectMemory;
  config: SessionConfig;
  /** Durable one-shot fence; never evicted, so old runner commands cannot replay mutations. */
  githubIssueClosureAttempts?: Record<string, string>;
  /** Effective Orchestrator restriction. Missing legacy metadata remains strict at launch, and a
   * missing `integrationIsolation` matches that: a strict launch never carried user integrations. */
  orchestrator?: { strictProjectIsolation: boolean; integrationIsolation?: boolean; issueNumbers?: number[]; issueScope?: import("@wollipog/protocol").CampaignIssueScope; control?: import("@wollipog/protocol").CampaignControl;
    /** v310 (#3363): the authoritative control revision `control` was read at; orders control updates. */
    controlRevision?: number };
  /** v276 (#4074): a delegated image evidence reviewer. Every launch of it restricts the harness to
   * the two review tools, and it is never relaunched without this marker. */
  uiEvidenceReviewer?: { reviewId: string };
  /** v383 (#4663): an Assistant thread's session. Sticky: once set, every relaunch keeps it, so
   * the session never relaunches as an ordinary one with the general agent-control server. */
  assistant?: import("@wollipog/protocol").AssistantLaunchPolicy;
  /** A review session (#3368): what it reviews, its runner-owned checkout, the runner process that
   * launched it (a review session is never relaunched by another), and its one outcome. */
  review?: import("@wollipog/protocol").ReviewLaunchPolicy & {
    checkout: string;
    launchOwner: string;
    /** Accounting-only snapshot preparation record; no provider session has been launched. */
    preparing?: true;
    /** Host-access observations at Codex reviewer admission (#3705). */
    admission?: import("@wollipog/protocol").ReviewSessionAdmission;
    /** v228 (#3369): the attempt's planned place in its review run. */
    round?: import("@wollipog/protocol").ReviewAttemptRound;
    update?: import("@wollipog/protocol").ReviewSessionUpdate;
  };
  /** Exact provider model resolved from the selected alias for the active session. */
  resolvedModel?: string | null;
  /** Secret references only; actual MCP credentials are never written to meta.json. */
  acpSessionContext?: AcpSessionContextConfig;
  /** Retain the requested Auto Mode for a protected worktree relaunch while the live primary
   * checkout advertises and runs Default. Runner-local, never part of the session snapshot. */
  antigravityAutoFallback?: true;
  /** Original session-scope overrides, kept separate so explicit CP restarts can re-merge current
   * runner/workspace/agent config without freezing or resurrecting operator definitions. */
  acpSessionOverrides?: AcpSessionContextConfig;
  tokensIn: number;
  tokensOut: number;
  contextTokensUsed?: number;
  contextWindow?: number;
  costUsd: number;
  /** Cumulative usage without a provider-reported cost, per pricing key (#3111), counted from the
   * session's first usage. Absent for a session whose usage predates counting, and null once the
   * key bound was exceeded: either way it is never reported. */
  ratePricedUsage?: RatePricedUsageTotal[] | null;
  /** The last control-plane priced cost applied to `costUsd` (#3111); travels with ratePricedUsage. */
  acknowledgedCostUsd?: number;
  preview: string | null;
  pendingApproval: PendingApproval | null;
  /** Owner-only discriminator retained while a restart recovery card waits for peer negotiation.
   * A successful fresh launch replaces the metadata and retires it. Not projected to peers. */
  runnerRestartRecoveryRequestId?: string;
  /** One-time upgrade scan repaired any question that an older startup path stranded in history. */
  questionRecoveryReconciled?: true;
  /** Runner-only structural identity for the provider installation + credential home/source. */
  providerCredentialScopeId?: string;
  /** Runner-only account/credential digest observed while provider-native status was authenticated. */
  providerCredentialIdentityId?: string;
  /** Per-field runner-keyed digests let the runner distinguish a changed account field from a
   * provider status observation that merely omitted a field. Raw account values never persist. */
  providerCredentialIdentityEvidence?: ProviderAuthIdentityEvidence;
  /** Durable authentication recovery state. Never projected into SessionSnapshot; the browser sees
   * only the bounded pendingApproval card and its random recovery request id. */
  /** Runner-local audit; never projected to snapshots. Prior evidence is never reinterpreted. */
  providerAuthBaselineTransitions?: Array<{
    previewId: string; recoveryId: string; ownerUserId: string; committedAt: number;
    previousScopeId: string; previousIdentityId?: string;
    previousIdentityEvidence?: ProviderAuthIdentityEvidence;
    scopeId: string;
  }>;
  providerAuthBlock?: {
    baselineTransitionRequired?: true;
    baselinePreview?: {
      id: string; ownerUserId: string; sourceBinding: string; preparedBinding: string;
      scopeId: string; observation: { status: "authenticated"; identityId?: string;
        identityEvidence?: ProviderAuthIdentityEvidence };
    };
    version: 1;
    recoveryId: string;
    credentialScopeId: string;
    detectedAt: number;
    phase: "launch" | "turn";
    delivery: "not_delivered" | "uncertain";
    canStartLogin: boolean;
    configuredCredential: boolean;
    expectedIdentityId?: string;
    expectedIdentityEvidence?: ProviderAuthIdentityEvidence;
    identityMismatch?: boolean;
    /** Redacted field names only; safe for runner logs and the authentication card. */
    reason?: string;
    /** Correlates one live login subprocess; stale cancels cannot target a later generation. */
    loginOperationId?: string;
    /** Durable prompt commands held before provider submission. The control plane retains the
     * authoritative payload and image leases; this runner-local copy preserves FIFO/configuration
     * coordinates and lets authentication recovery resume without a browser round trip. */
    durableRetries?: Array<{
      commandId: string;
      ordinal: number;
      text: string;
      images: PromptImageInput[];
      slashCommand?: string;
      config?: SessionConfig;
      /** Authenticated provenance of a retained automatic campaign prompt. */
      campaignContinuation?: true;
      promptOrigin?: WollipogPromptOrigin;
      /** Complete recovered-question continuation state. Authentication temporarily replaces the
       * visible question card, so replay cannot reconstruct this correlation from pendingApproval. */
      recoveredQuestion?: {
        requestId: string;
        recoveryId: string;
        answers: Record<string, string | string[]>;
        resolvedByParentSessionId?: string;
        pendingQuestion: PendingApproval;
      };
    }>;
    /** Recovery can settle before a restarted runner has reclaimed every durable command handle.
     * Keep the decision durable and content-free until the control plane replays those commands. */
    resolution?: "approved";
    retry?: {
      promptOrigin?: WollipogPromptOrigin;
      /** Original runner-local FIFO position reserved before asynchronous launch/preflight. */
      ordinal?: number;
      text: string;
      images: PromptImageInput[];
      slashCommand?: string;
      config?: SessionConfig;
    };
  };
  /** At-most-once tombstone written and flushed before an automatic recovery prompt is enqueued. */
  providerAuthRetryAttemptedRecoveryId?: string;
  /** Content-free command tombstones for auth recovery the user explicitly dismissed before a
   * restarted runner reclaimed the corresponding durable handles. */
  providerAuthDismissedCommandIds?: string[];
  /** An accepted Dismiss Recovery not yet completed because the provider turn had not settled
   * (#2940). Durable so a restarted runner completes it instead of re-raising the card; it never
   * expires. `recoveryId` matches a rebuilt card whose request id changed. */
  pendingProviderAuthDismissal?: { requestId: string; recoveryId?: string; resolvedBy?: PermissionResolver };
  /** Durable, content-free pre-launch worktree refusal. Prompt content remains solely in the
   * control-plane durable outbox and is correlated by its command identity there. */
  worktreeRecovery?: WorktreeRecoveryView;
  /** Durable quarantine of a provider-owned conversation whose stored history the provider rejects
   * before inference. Authoritative across process restart: while it is set, no prompt, automatic
   * continuation, or compaction may be submitted to this thread, because every submission resends
   * the same history and fails identically. Content-free by construction. */
  providerHistoryBlock?: {
    version: 1;
    reason: "oversized_tool_call";
    detectedAt: number;
    /** Structural provider evidence only; the offending value is never persisted. */
    detail: { itemIndex?: number; field: "arguments"; limit?: number; length?: number };
    /** Completed turn whose conversation checkpoint precedes the invalid item. Absent when the
     * session never recorded one, which leaves nothing to recover in place. */
    recoveryTurn?: number;
    recovery?: ProviderHistoryRecoveryMode;
    /** The prompt attempted after quarantine, retained unsent. Never submitted by the runner:
     * only a recovered session can carry it forward. */
    retry?: {
      text: string;
      images: PromptImageInput[];
      slashCommand?: string;
      config?: SessionConfig;
    };
  };
  /** This session was created to recover `fromSessionId`'s quarantined conversation. A provider
   * fork copies history through the checkpoint, so a fork that is quarantined again proves the
   * invalid item predates that checkpoint; its own recovery must escalate to a fresh thread. */
  providerHistoryRecoveryOf?: { fromSessionId: string; mode: ProviderHistoryRecoveryMode };
  /** Claude background work observed by the runner. Optional for older sessions and other drivers. */
  backgroundWorkState?: BackgroundWorkState;
  /** Runner-authoritative durable records for structured provider-managed background jobs. */
  backgroundJobs?: DurableBackgroundJob[];
  /** Provider task ids retained across runner restarts for automatic recovery. */
  pendingBackgroundTaskIds?: string[];
  /** First observation of each currently pending id without an unfinished ledger row. */
  unlistedBackgroundTaskStarts?: Record<string, number>;
  /** Task ids whose latest orphan artifact already received one unattended recovery attempt.
   * They suppress replay of the same markerless artifact until a live provider re-observes it. */
  recoveredBackgroundTaskIds?: string[];
  /** Durable trigger written before pending work loses its owning Claude process. */
  orphanedWork?: {
    pendingTaskIds: string[];
    markedAt: number;
    reason: "ceiling" | "shutdown" | "process_exit";
    /** At-most-once boundary persisted before the runner submits an unattended recovery turn. */
    recoveryAttemptedAt?: number;
    /** Seeded ids that the recovery process subsequently re-observed as live work. */
    recoveryObservedTaskIds?: string[];
  };
  /** True for sessions adopted from an external CLI transcript (vs. manager-created). Gates reprocess
   * so a normal session's rich event log is never replaced by a best-effort transcript reparse. */
  adopted?: boolean;
  /** Runner-owned copy used to resume an adopted Pi conversation without loading, migrating, or
   * appending to the external CLI's original JSONL file. The path is runner-local and is never
   * projected in SessionSnapshot. */
  adoptedProviderState?: {
    driver: "pi";
    sessionDir: string;
    /** Present only after a different-driver transition has committed and until the abandoned
     * managed copy is removed. It preserves the copy's original execution context across crashes
     * and context changes so cleanup remains safe and retryable. */
    cleanupContext?: AgentContext;
  };
  /** External Claude adoption must not run an unattended recovery turn until a user explicitly
   * continues it; this durable bit records that the manager may own later automatic recovery. */
  adoptedBackgroundRecoveryAuthorized?: boolean;
  /** Isolated provider transcript layout. Absent identifies the legacy provider-wide root;
   * version 2 is a hashed per-manager-session partition. Runner-only, never sent as capability. */
  providerStateVersion?: 2 | 3;
  /** Checkpoint ref layout. Absent is the pre-attestation shared namespace; v2 is stable-owner scoped. */
  checkpointRefVersion?: 2;
  /** Tree sha snapshotting the worktree at the start of the most recent prompt turn (the last_turn
   * diff base). null = the snapshot attempt failed for that turn; absent = never captured. Box-local
   * (names an object in this repo's odb) — deliberately NOT part of SessionSnapshot. */
  lastTurnBaseTree?: string | null;
  /** Prompt turns run so far — numbers the per-turn checkpoint refs
   * (refs/{wollipog,mam}/owners/<owner>/<sid>/turn-<n> for checkpointRefVersion 2).
   * Box-local like lastTurnBaseTree. */
  turnCount?: number;
  /** Exact attributed worktree id for each anchored turn. New refs are nested under this identity;
   * absent entries identify pre-multi-worktree checkpoints and are usable only while provenance is
   * still unambiguous. Runner-local because it names repository ref layout. */
  checkpointWorktreeIds?: Record<string, string>;
  /** Completed provider turns that can be forked, keyed by manager turn number. Box-local because
   * both ids name provider/repository objects owned by this runner. */
  forkPoints?: Record<string, { agentTurnId: string; tree: string; baseCommit?: string; eventSeq?: number; worktreeId?: string }>;
  /** True once the one-shot index migration ran (or for sessions created on a post-PR-B build).
   * Absent = the worktree index may hold the old builds' add -A residue and needs a reset. */
  indexReset?: boolean;
  /** True while worktree isolation was REQUESTED but setup hasn't resolved yet (created, or
   * fell back to in-place). Files/shells must not resolve the session root in this window —
   * falling back to repoPath would open them in the shared base checkout while the agent ends
   * up in the worktree. Cleared by start()'s resolution paths and by reconcileStore. */
  worktreePending?: boolean;
  /** Last assigned per-session event seq (high-water). */
  seq: number;
  /** Bumped by resetEvents(): identifies which "generation" of the event log a seq belongs to.
   * Pending lazy deltas record the epoch they were created under; a flush (in ANY process)
   * drops deltas from an older epoch, so a stale pre-reset seq/preview can never resurrect
   * over a reset+re-backfilled log. Absent = 0 (pre-upgrade metas). */
  logEpoch?: number;
  createdAt: number;
  updatedAt: number;
}

export type ProviderAuthIdentityField = "email" | "orgId" | "authMethod" | "apiProvider";

export interface ProviderAuthIdentityEvidence {
  /** Version 1 evidence predates the runner-stable evidence key. Version 2 is generated only by
   * the production data-directory-keyed controller. A forward change is comparable only when an
   * equal digest or aggregate proves both observations used the same stable key; rollbacks and
   * changed-key evidence fail closed. */
  version: 1 | 2;
  /** Each value is a runner-keyed digest of the field name and value, never the provider value. */
  fields: Partial<Record<ProviderAuthIdentityField, string>>;
}

/** Who asked Wollipog to end background work: the runner on its own policy (#1778), or an
 * explicit stop request from outside the session (#1780) by the session owner or by the
 * controlling Orchestrator of its campaign. */
export type BackgroundJobEndActor = { kind: "runner" } | BackgroundJobStopActor;

/** Why Wollipog ended background work. `handoff_wait_bound`: a worktree or provider-account
 * handoff, and every prompt queued behind it, waited on the work past the configured bound.
 * `stop_request`: an authorized actor asked to stop this one job (#1780). `session_restart`: an
 * explicit Restart replaced the provider process, and the conversation, that ran the job (#1779). */
export type BackgroundJobEndReason = ManagedBackgroundJobEndReason;

export interface BackgroundJobEnd {
  actor: BackgroundJobEndActor;
  reason: BackgroundJobEndReason;
  endedAt: number;
}

/** The dashboard learns who ended a job by role only: a person's account never leaves the runner. */
function projectBackgroundJobEnd(end: BackgroundJobEnd): ManagedBackgroundJobEnd {
  const actor: ManagedBackgroundJobEnd["actor"] = end.actor.kind === "orchestrator"
    ? { kind: "orchestrator", sessionId: end.actor.sessionId }
    : { kind: end.actor.kind };
  return { actor, reason: end.reason, endedAt: end.endedAt };
}

export interface DurableBackgroundJob {
  /** Stable provider task identity after provisional tool-use promotion. */
  id: string;
  toolUseId?: string;
  parentTurnId: string;
  runnerId: string;
  workspaceId: string | null;
  context: AgentContext;
  executionTarget?: ExecutionTargetRef;
  launchType: "agent" | "shell" | "monitor" | "workflow" | "unknown";
  registeredAt: number;
  /** Bounded runner-local provider artifact reference; never projected to the dashboard. */
  outputReference?: string;
  terminalStatus?: "completed" | "failed" | "killed";
  terminalObservedAt?: number;
  /** Present only when Wollipog ended the job itself (#1778): who asked, why, and when. */
  endedBy?: BackgroundJobEnd;
  /** When Restart carried this job across a process boundary (#1779). Without restartResumed,
   * its conversation was replaced and its continuation must use the retained result. */
  restartedAt?: number;
  /** The restart kept the provider conversation, so terminal task ids still belong to it. */
  restartResumed?: true;
  continuationRequired?: boolean;
  /** Stable identity shared by every job in one parent-turn barrier continuation. */
  continuationId?: string;
  continuationQueuedAt?: number;
  continuationSubmittedAt?: number;
  continuationAcceptedAt?: number;
  /** Durable proof that the accepted provider turn ended without a complete assistant result. */
  continuationMissingResultAt?: number;
  /** Capacity retries ended before provider acceptance; results remain available for inspection. */
  continuationRetryExhaustedAt?: number;
  /** Runner-private (#3542): consecutive attempts of this job's continuation that failed before the
   * provider accepted it, such as a provider process that could not start. Never projected. */
  continuationLaunchFailures?: number;
  /** Runner-private (#3542): automatic attempts stopped after the bounded launch failures. The result
   * stays owed: Restart, or a person's turn the provider accepts, retries it. Never projected. */
  continuationLaunchHeldAt?: number;
  assistantResultPersistedAt?: number;
  /** Runner-private. The launching turn itself settled the provider task before it ended. */
  terminalInParentTurn?: true;
  /** Runner-private. The continuation that includes this already-settled job for context. */
  terminalSummaryContinuationId?: string;
  /** Runner-private proof that v82 structured delivery evidence was durably published. */
  structuredDeliveryPublishedAt?: number;
  /** The provisional record of this job's launch that this one superseded (#3073). */
  replacesJobId?: string;
}

export interface SessionSlashCommandProvenance {
  driver: AgentDriverKind;
  context: string;
  root: string;
  targetAdapter: "host" | "container" | "cloud";
  targetId: string | null;
  includeUserCommands: boolean;
  handoffManifestDigest: string | null;
}

/** Whether a session was adopted from an external CLI transcript (so reprocess is safe). Uses the
 * explicit `adopted` flag, falling back to the adopt() signature for sessions stored before the flag
 * existed: no manager agent, a resumable id, and never given a worktree. A manager-created session
 * always has an `agentId`, so it never matches the fallback. */
export function isAdoptedSession(m: SessionMeta): boolean {
  return m.adopted ?? (m.agentId === null && m.agentSessionId != null && m.worktreePath === null);
}

export interface StoredEvent {
  seq: number;
  ts: number;
  payload: SessionEventPayload;
}

export const HISTORY_PAGE_MAX_EVENTS = 200;
export const HISTORY_PAGE_MAX_BYTES = SESSION_HISTORY_PAGE_MAX_BYTES;
/** Exact-id delete fences outlive normal reconnect/retry windows but do not grow forever. */
export const DELETED_SESSION_MARKER_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
const HISTORY_PAGE_EVENT_BUDGET = HISTORY_PAGE_MAX_BYTES - 64 * 1024;

export type HistoryPageResult =
  | {
      ok: true;
      events: StoredEvent[];
      page: { logEpoch: number; throughSeq: number; nextAfterSeq: number; hasMore: boolean; turnStartSeq?: number };
    }
  | { ok: false; code: SessionHistoryPageErrorCode; error: string };

const HISTORY_INDEX_MAGIC = Buffer.from("MAMHIDX1", "ascii");
const HISTORY_INDEX_VERSION = 1;
const HISTORY_INDEX_HEADER_BYTES = 24;
const HISTORY_INDEX_RECORD_BYTES = 16;
const HISTORY_INDEX_EVENT_STRIDE = 128;
const HISTORY_INDEX_BYTE_STRIDE = 1024 * 1024;
const HISTORY_SCAN_CHUNK_BYTES = 64 * 1024;
/** Compaction work per event-loop turn: parse at most one slice of the cut range, and move bulk
 * bytes through the libuv pool in chunks small enough to hash in about a millisecond. */
const HISTORY_COMPACTION_SCAN_SLICE_BYTES = 512 * 1024;
const HISTORY_COMPACTION_COPY_CHUNK_BYTES = 1024 * 1024;
/** Appends made during the copy are caught up off the lock until at most this much remains for the
 * synchronous publish step. */
const HISTORY_COMPACTION_LOCKED_CATCH_UP_BYTES = 256 * 1024;
const HISTORY_COMPACTION_CATCH_UP_ROUNDS = 8;
const HISTORY_COMPACTION_PUBLISH_ATTEMPTS = 4;
const HISTORY_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const HISTORY_RESET_VERSION = 1;
const HISTORY_MANIFEST_VERSION = 1;
const HISTORY_LEGACY_FENCE_VERSION = 1;

export interface HistoryCompactionPolicy {
  /** Compact only when the mutable active file grows beyond this many bytes. */
  triggerActiveBytes: number;
  /** Keep at least this many bytes in the mutable active file. */
  retainActiveBytes: number;
  /** Keep at least this many newest events in the mutable active file. */
  retainActiveEvents: number;
  /** Bound one immutable segment so a maintenance pass has predictable I/O. */
  maxSegmentBytes: number;
  /** Delay removal of superseded active generations so in-flight readers remain valid. */
  orphanGraceMs: number;
}

const DEFAULT_HISTORY_COMPACTION_POLICY: HistoryCompactionPolicy = {
  triggerActiveBytes: 64 * 1024 * 1024,
  retainActiveBytes: 16 * 1024 * 1024,
  retainActiveEvents: 1_024,
  maxSegmentBytes: 64 * 1024 * 1024,
  orphanGraceMs: 60 * 60 * 1_000,
};

interface HistorySegment {
  file: string;
  firstSeq: number;
  lastSeq: number;
  bytes: number;
  sha256: string;
}

export interface RunnerHistoryRetention {
  throughSeq: number;
  prunedAt: number;
  toolFile: string;
  toolBytes: number;
  toolSha256: string;
}

function historySequenceFollows(expected: number, actual: number, prunedThrough: number): boolean {
  return actual === expected || (actual > expected && expected <= prunedThrough && actual <= prunedThrough + 1);
}

interface HistoryManifest {
  /** Retention publishes its data and derived index as one atomic cohort. */
  indexFile?: string;
  retention?: RunnerHistoryRetention;
  version: number;
  logEpoch: number;
  activeFile: string;
  segments: HistorySegment[];
}

interface HistorySource {
  file: string;
  path: string;
  virtualStart: number;
  bytes: number;
  segment?: HistorySegment;
}

interface StagedHistoryFile {
  tmp: string;
  path: string;
  /** Identity of the staged inode, which the rename into `path` preserves. */
  key: string;
}

interface HistoryLayout {
  manifest: HistoryManifest | null;
  sources: HistorySource[];
  active: HistorySource;
  coldBytes: number;
  totalBytes: number;
}

export interface HistoryMaintenanceResult {
  inspected: number;
  compacted: number;
  bytesArchived: number;
  orphansRemoved: number;
  errors: number;
}

interface HistoryCheckpoint {
  seq: number;
  offset: number;
}

interface HistoryTail {
  seq: number;
  completeBytes: number;
  fileBytes: number;
  lineOffset: number;
}

interface HistoryIndexInfo {
  count: number;
  last: HistoryCheckpoint | null;
}

interface SessionEventProjectionIndex {
  protocolVersion: number | null;
  logEpoch: number;
  localTail: number;
  completeBytes: number;
  omittedSeqs: number[];
}

const HISTORY_GAP_ACTION = "Restore the missing events from a verified copy before retrying (docs/session-history-recovery.md).";

class HistoryStoreError extends Error {
  constructor(readonly code: SessionHistoryPageErrorCode, message: string) {
    super(message);
  }
}

/** A held lock is considered stale (reclaimable) after this long without a refresh. */
const LOCK_STALE_MS = 60_000;
/** How long a lock operation waits for another process's guard section (microseconds long) before
 * failing closed: acquire reports the lock busy, refresh skips one tick, release leaves it to go stale. */
const LOCK_GUARD_WAIT_MS = 25;
/** A guard this old whose holder pid is alive but started at another time belongs to a reused pid. */
const LOCK_GUARD_ABANDONED_MS = 10_000;
/** Guard tokens this process holds right now. Sections are synchronous, so any other guard naming
 * this pid was left behind by an earlier failure. */
const activeLockGuards = new Set<string>();
const lockGuardSleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(lockGuardSleepCell, 0, 0, ms);
}

/** Kernel start time of a process, to tell a live lock-guard holder from a later process that
 * reused its pid. Only Linux exposes it cheaply; elsewhere this is null and a reused pid fails closed. */
function processStartTime(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22 (starttime); the fields after the parenthesized command name start at field 3.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}
const OWN_PROCESS_START = processStartTime(process.pid);

/** Temp files the meta, lock, history index and reset-intent writers rename or link into place
 * (`<file>.<pid>.<uuid>.tmp`), and guards a break moved aside. Each is removed by its writer, so one
 * left behind names a writer that died in between. */
const WRITER_TEMP_FILE =
  /^(?:meta\.json|lock|lock\.guard|events\.idx|events\.reset\.json)\.([1-9]\d*)\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$|^lock\.guard\.([1-9]\d*)\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.broken$/;
const STATE_DOCTOR_META_TEMP_FILE =
  /^meta\.json\.state-doctor-[1-9]\d*-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** Names of the writer temp files this process may still rename after an await (the background meta
 * flush), across every store. Every other writer writes and renames without yielding, and no worker
 * thread opens a store, so the sweep, which never yields either, finds this process between a write
 * and its rename only for a name in this set. */
const writerTempsInFlight = new Set<string>();

/** True when the process named in a writer temp file can no longer rename or link it: its pid has
 * exited, or it is this process and the file is not in flight. A live pid keeps its file, even one
 * a later process reused (EPERM counts as alive), so a stalled writer's file is never taken from it.
 * Each name holds a fresh uuid, so no later writer ever reuses a removed path. */
function writerTempOrphaned(name: string, pid: number): boolean {
  if (pid === process.pid) return !writerTempsInFlight.has(name);
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

type LockGuardRecord = { pid?: unknown; start?: unknown; token?: unknown };

function parseLockGuard(raw: string): LockGuardRecord | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as LockGuardRecord : null;
  } catch {
    return null;
  }
}

/** Meta keys whose churn is per-streamed-delta (noisy). Patches touching ONLY these flush to
 * disk debounced; anything else (status, config, agentSessionId, worktree flags, …) flushes
 * immediately. A crash can lose at most META_FLUSH_MS of preview/usage churn and a lagging
 * `seq` — which appendEvent self-heals from the ndjson tail (see reconcileSeq). */
const LAZY_META_KEYS = new Set<string>([
  "preview", "seq", "tokensIn", "tokensOut", "contextTokensUsed", "contextWindow", "costUsd", "ratePricedUsage", "updatedAt",
]);
/** Session preferences synced from the control plane on reconnect and settings saves (#5219).
 * Patches touching only these keys become immediately visible via `readMeta()` and persist through
 * the bounded-concurrency background flush queue without blocking runner heartbeats. Unlike
 * log-epoch deltas (`seq`/`preview`), they survive history resets. */
const PREFERENCE_META_KEYS = new Set<string>([
  "artifactUploads", "agentQuestions", "projectMemory",
]);
const META_FLUSH_MS = 250;
/** Cap concurrent background metadata flushes so large reconnect preference syncs never exhaust
 * file descriptors or starve Node's libuv thread pool. */
const MAX_CONCURRENT_BACKGROUND_FLUSHES = 4;
/** A warm append layout skips cold-segment checks, so a streaming session still re-validates its
 * segments' presence and size at least this often, as the uncached path did. */
const HISTORY_LAYOUT_REVALIDATE_MS = META_FLUSH_MS;
/** Between those cheap checks the manifest is trusted by identity. A full read at least this often
 * bounds how long an in-place rewrite that preserved inode, mtime, and size could go unnoticed. It is
 * kept rare: at 30 events/s a 5 s bound put full reads on 1.4% of appends, which is the p99 tail. */
const HISTORY_LAYOUT_FULL_REVALIDATE_MS = 30_000;

/** Documented upper bounds for SessionStore's read-through in-memory caches (#5224).
 * Active/locked sessions and sessions with pending or in-flight flushes remain pinned and are
 * never evicted; cold stopped/archived entries evict LRU once a cache exceeds its cap.
 *
 * Bytes, not the entry count, bound the metadata cache in practice. Whole-store scans
 * (`listSessions`) run on registration, maintenance, discovery and many launch paths, and a cache
 * that holds only part of the store makes every such scan re-read and re-parse every meta.json
 * (#5371). Sharing the catalog fields below lets a store of several thousand sessions fit. */
export const SESSION_META_CACHE_MAX_ENTRIES = 65_536;
/** Approximate serialized bytes of cached metadata. A shared catalog value counts once. */
export const SESSION_META_CACHE_MAX_BYTES = 128 * 1024 * 1024;
/** Large catalog fields that are usually identical across sessions of the same harness, and most of
 * a typical meta.json. Values parsed from disk are shared by content and frozen: cached metadata is
 * already handed to every caller by reference and must never be mutated in place. */
const SHARED_META_FIELDS = [
  "sessionSlashCommands",
  "claudeSlashCatalogInputs",
  "capabilities",
  "sessionUnsupportedSlashCommands",
  "sessionSlashCommandProvenance",
] as const;

/** One catalog value shared by `refs` cached entries; released with the last of them. */
interface SharedMetaValue {
  key: string;
  value: object;
  bytes: number;
  refs: number;
}

interface CachedMeta {
  meta: SessionMeta;
  key: string;
  /** Serialized bytes that only this entry holds. */
  ownBytes: number;
  shared: SharedMetaValue[];
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}
export const HISTORY_CHECKPOINT_CACHE_MAX_ENTRIES = 256;
export const HISTORY_INDEX_INFO_CACHE_MAX_ENTRIES = 256;
export const HISTORY_BOUNDARY_CACHE_MAX_ENTRIES = 256;
export const EVENT_PROJECTION_INDEX_CACHE_MAX_ENTRIES = 128;
export const VERIFIED_HISTORY_SEGMENTS_MAX_ENTRIES = 1_024;
export const HISTORY_LAYOUT_CACHE_MAX_ENTRIES = 256;
export const HISTORY_INDEX_FILES_CACHE_MAX_ENTRIES = 512;

export interface SessionStoreCacheLimits {
  meta: number;
  metaBytes: number;
  checkpoint: number;
  historyIndexInfo: number;
  historyBoundary: number;
  eventProjectionIndex: number;
  verifiedHistorySegments: number;
  historyLayout: number;
  historyIndexFiles: number;
}

export const DEFAULT_SESSION_STORE_CACHE_LIMITS: SessionStoreCacheLimits = {
  meta: SESSION_META_CACHE_MAX_ENTRIES,
  metaBytes: SESSION_META_CACHE_MAX_BYTES,
  checkpoint: HISTORY_CHECKPOINT_CACHE_MAX_ENTRIES,
  historyIndexInfo: HISTORY_INDEX_INFO_CACHE_MAX_ENTRIES,
  historyBoundary: HISTORY_BOUNDARY_CACHE_MAX_ENTRIES,
  eventProjectionIndex: EVENT_PROJECTION_INDEX_CACHE_MAX_ENTRIES,
  verifiedHistorySegments: VERIFIED_HISTORY_SEGMENTS_MAX_ENTRIES,
  historyLayout: HISTORY_LAYOUT_CACHE_MAX_ENTRIES,
  historyIndexFiles: HISTORY_INDEX_FILES_CACHE_MAX_ENTRIES,
};

export interface SessionStoreCacheStats {
  meta: number;
  metaBytes: number;
  checkpoint: number;
  historyIndexInfo: number;
  historyBoundary: number;
  eventProjectionIndex: number;
  verifiedHistorySegments: number;
  historyLayout: number;
  historyIndexFiles: number;
  pinnedSessions: number;
}

export class SessionStore {
  /**
   * In-memory meta caching. The on-disk store is SHARED across runner processes on the box,
   * so this is structured as two layers that can never clobber another process's writes:
   *
   *  - `cache`: a clean mirror of meta.json, validated per read with one bigint stat
   *    (mtimeNs + size — plain mtimeMs is too coarse to catch two writes in one timestamp
   *    quantum) instead of a full read + parse.
   *  - `pending`: unflushed noisy-key DELTAS (preview/seq/usage). readMeta overlays them on
   *    the disk mirror; the debounced flush merges them into a FRESH disk read, so critical
   *    fields another runner wrote meanwhile (lock-steal recovery, adopt healing) survive.
   *    `seq` merges monotonically — a stale delta can never roll back a newer high-water.
   *
   * The write side is the real win: meta.json was previously re-serialized + atomically
   * renamed TWICE per streamed delta (appendEvent seq bump + preview accrual) — hundreds of
   * temp-file+rename pairs per second per streaming session, on NTFS. Noisy keys now batch.
   */
  private readonly cache = new Map<string, CachedMeta>();
  /** Own bytes of every entry in `cache` plus each shared value once; bounded by `cacheLimits.metaBytes`. */
  private metaCacheBytes = 0;
  /** Values of SHARED_META_FIELDS that cached entries hold, by content hash. */
  private readonly sharedMetaValues = new Map<string, SharedMetaValue>();
  /** The same records by identity, so metadata derived from a cached entry keeps its sharing. */
  private readonly sharedMetaByIdentity = new WeakMap<object, SharedMetaValue>();
  /** Sparse index of sessions recording `automaticProviderAccountCooldowns` (#5371), so
   * provider-account inventory publication and selection avoid whole-store scans. Bounded by
   * `cacheLimits.meta`; falls back to `forEachSessionMeta` if exceeded. */
  private providerAccountCooldownsIndexed = false;
  private providerAccountCooldownsOverflow = false;
  /** Cooldown deadlines at or below this floor may have been pruned from the sparse index; any
   * query with `now >= indexedProviderAccountCooldownMinExclusive` is guaranteed complete. */
  private indexedProviderAccountCooldownMinExclusive = 0;
  private activeCooldownScanMinExclusive: number | null = null;
  private cooldownMutationVersion = 0;
  private indexedProviderAccountCooldownBytes = 0;
  private readonly indexedProviderAccountCooldownEntryBytes = new Map<string, number>();
  private readonly indexedProviderAccountCooldowns = new Map<string, Readonly<Record<string, number>>>();
  /** Unflushed noisy-key and preference deltas + the log epoch they were recorded under (stale-epoch
   * log deltas are dropped at overlay/flush time — see SessionMeta.logEpoch — while `durableDelta`
   * preferences survive resets). `batch` identifies one run of merged deltas: it survives later
   * merges and is replaced once a write consumes or drops them, so a background flush can tell its
   * snapshot is still covered by the newest deltas. */
  private readonly pending = new Map<string, {
    delta: Partial<SessionMeta>;
    durableDelta?: Partial<SessionMeta>;
    syncEvents: boolean;
    preferencePriority?: "high" | "medium";
    epoch: number;
    batch: object;
  }>();
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Background flushes whose fsyncs are running on the libuv pool, one per session. */
  private readonly backgroundFlushes = new Map<string, Promise<void>>();
  /** Active background flushes that carry only session preference changes (no event/log deltas). */
  private readonly backgroundFlushPreferenceOnly = new Set<string>();
  /** Priority tier of an active background flush started from a promoted live save ("high") or
   * pending discovery replay ("medium"). */
  private readonly backgroundFlushPreferencePriority = new Map<string, "high" | "medium">();
  /** Preference deltas captured when an active background flush started, so live overwrites
   * arriving between `renameSync` and `fsyncDirectoryAsync` still detect the overwrite (#5219). */
  private readonly backgroundFlushPreferences = new Map<string, Partial<SessionMeta>>();
  /** Insertion-ordered sessions waiting for a bounded background-flush slot. */
  private readonly backgroundFlushQueue = new Set<string>();
  private backgroundDrainTimer: ReturnType<typeof setImmediate> | null = null;
  /** Strictly monotonic process-wide generation per session whose event log has been appended
   * without a subsequent fsync. Never reuses a cleared generation so an older background fsync
   * continuation can never clear a later append's dirty marker (#5219). */
  private readonly dirtyEventLogGen = new Map<string, number>();
  private nextDirtyEventLogGen = 1;
  /** Reconcile once per lock-held append burst, not once per streamed delta. releaseLock clears it
   * so another process's completed turn is observed before this process writes again. */
  private readonly seqReconciled = new Set<string>();
  private readonly checkpointCache = new Map<string, { epoch: number; last: HistoryCheckpoint | null }>();
  /** A validated index stays safe while its exact inode contents are unchanged. This preserves
   * logarithmic checkpoint seeks without re-validating every sparse record on every page. */
  private readonly historyIndexInfoCache = new Map<
    string,
    { epoch: number; indexKey: string; info: HistoryIndexInfo }
  >();
  /** Exact append-stable newline boundary captured when a chain freezes its durable tail. */
  private readonly historyBoundaryCache = new Map<
    string,
    { epoch: number; throughSeq: number; completeBytes: number }
  >();
  /** Exact local sequence ids omitted by the current explicit older-peer event policy. */
  private readonly eventProjectionIndexes = new Map<string, SessionEventProjectionIndex>();
  /** Immutable segment hashes are expensive but only need revalidation when inode metadata changes. */
  private readonly verifiedHistorySegments = new Map<string, string>();
  /** Append-path layout per session and log epoch. Cold segments never change once a manifest
   * references them, so a hit needs only the manifest's identity and the active file's size. Every
   * path that changes the layout (compaction, reset, lock hand-off, removal, failed append) replaces
   * or drops the entry, a manifest identity mismatch refetches from disk, and an entry older than
   * HISTORY_LAYOUT_REVALIDATE_MS is re-validated so external segment damage still fails appends. */
  private readonly historyLayoutCache = new Map<
    string,
    { epoch: number; manifestKey: string | null; layout: HistoryLayout; validatedAt: number; fullyValidatedAt: number }
  >();
  private historyMaintenanceCursor: string | null = null;
  /** Tokens of compactions this process is preparing. Their files are unreferenced until publication,
   * so orphan collection must leave them alone even with a zero grace period. */
  private readonly compactionsInFlight = new Set<string>();
  private readonly historyIndexFiles = new Map<string, { manifestKey: string; file: string }>();
  /** Writer locks currently held by this store instance, keyed by sessionId -> owner. Used to pin
   * active sessions against cold-cache LRU eviction without extra filesystem stat calls. */
  private readonly activeLocks = new Map<string, string>();
  /** Sessions whose releaseLock attempt failed transiently (e.g. EIO or busy guard) and remained
   * fail-closed in activeLocks until lock ownership can be reconciled once I/O recovers (#5224). */
  private readonly unverifiedLockReleases = new Set<string>();
  private readonly unverifiedLockRetryAfter = new Map<string, { until: number; backoffMs: number }>();
  private reconcilingUnverifiedLock = false;
  private reconcilePassActive = false;
  private reconcileGuardBudget = 0;
  private maintenanceReconcileRemaining: number | null = null;
  private readonly reconcileAttemptedThisPass = new Set<string>();
  /** Sessions currently running an async history-trim copy pass in this store instance. */
  private readonly historyTrimSessions = new Set<string>();
  private readonly cacheLimits: SessionStoreCacheLimits;
  constructor(
    private readonly root: string = join(homedir(), ".agent-manager", "sessions"),
    private readonly historyScanObserver?: (startOffset: number, endOffset: number) => void,
    private readonly historyCompactionPolicy: HistoryCompactionPolicy = DEFAULT_HISTORY_COMPACTION_POLICY,
    /** Only the runner, which holds the data-directory lease, passes true: it is then the one process
     * that may remove an abandoned writer-lock guard (see acquireLock). Every other store fails closed. */
    private readonly breakAbandonedLockGuards = false,
    cacheLimits?: Partial<SessionStoreCacheLimits>,
  ) {
    const policyValues = [
      historyCompactionPolicy.triggerActiveBytes,
      historyCompactionPolicy.retainActiveBytes,
      historyCompactionPolicy.retainActiveEvents,
      historyCompactionPolicy.maxSegmentBytes,
      historyCompactionPolicy.orphanGraceMs,
    ];
    if (
      policyValues.some((value) => !Number.isSafeInteger(value) || value < 0) ||
      historyCompactionPolicy.triggerActiveBytes < 1 ||
      historyCompactionPolicy.retainActiveEvents < 1 ||
      historyCompactionPolicy.maxSegmentBytes < 1
    ) throw new Error("invalid session history compaction policy");
    this.cacheLimits = { ...DEFAULT_SESSION_STORE_CACHE_LIMITS, ...cacheLimits };
    for (const limit of Object.values(this.cacheLimits)) {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error("invalid session store cache limits");
      }
    }
    mkdirSync(this.root, { recursive: true });
    mkdirSync(this.deletedRoot(), { recursive: true });
  }

  private withReconcilePass<T>(guardBudget: number, run: () => T, preReconcileRoundRobin = true): T {
    if (this.reconcilePassActive) return run();
    this.reconcilePassActive = true;
    this.reconcileGuardBudget = Math.max(0, guardBudget);
    this.reconcileAttemptedThisPass.clear();
    try {
      // Allocate the pass's guard-retry budget in rotating unverifiedLockReleases order rather than
      // fixed cache LRU order so a chronically busy older entry cannot starve a recovered newer entry.
      // Skip sessions currently in backoff without probing their lock files.
      if (preReconcileRoundRobin && this.reconcileGuardBudget > 0 && this.unverifiedLockReleases.size > 0) {
        const now = Date.now();
        for (const sessionId of [...this.unverifiedLockReleases]) {
          if (this.reconcileGuardBudget <= 0) break;
          if (this.maintenanceReconcileRemaining !== null && this.maintenanceReconcileRemaining <= 0) break;
          const backoff = this.unverifiedLockRetryAfter.get(sessionId);
          if (backoff && backoff.until > now) continue;
          this.reconcileUnverifiedLock(sessionId);
        }
      }
      return run();
    } finally {
      this.reconcilePassActive = false;
      this.reconcileGuardBudget = 0;
      this.reconcileAttemptedThisPass.clear();
    }
  }

  private clearUnverifiedLockRelease(id: string): void {
    this.unverifiedLockReleases.delete(id);
    this.unverifiedLockRetryAfter.delete(id);
  }

  /** Reconcile a session whose releaseLock failed transiently once I/O recovers or another store
   * takes over and releases the stale lock. No-op on healthy active locks (zero syscalls).
   * Lock-guard retries are non-blocking (0 ms wait), budgeted per pass, and exponentially backed off
   * per session so one chronically busy guard cannot starve unrelated recovered releases. */
  private reconcileUnverifiedLock(id: string, respectBackoff = true): void {
    if (this.reconcilingUnverifiedLock || !this.unverifiedLockReleases.has(id)) return;
    const owner = this.activeLocks.get(id);
    if (owner === undefined) {
      this.clearUnverifiedLockRelease(id);
      return;
    }
    const now = Date.now();
    const backoff = this.unverifiedLockRetryAfter.get(id);
    if (respectBackoff && backoff && backoff.until > now) return;
    this.reconcilingUnverifiedLock = true;
    try {
      if (this.lockDefinitivelyLost(id, owner)) {
        this.activeLocks.delete(id);
        this.clearUnverifiedLockRelease(id);
        return;
      }
      if (this.reconcileAttemptedThisPass.has(id)) return;
      if (this.maintenanceReconcileRemaining !== null && this.maintenanceReconcileRemaining <= 0) return;
      if (this.reconcilePassActive) {
        if (this.reconcileGuardBudget <= 0) return;
        this.reconcileGuardBudget -= 1;
      }
      if (this.maintenanceReconcileRemaining !== null) {
        this.maintenanceReconcileRemaining -= 1;
      }
      this.reconcileAttemptedThisPass.add(id);
      const p = this.lockPath(id);
      let released: boolean | undefined;
      try {
        released = this.withLockGuard(id, () => {
          try {
            if (readFileSync(p, "utf8") !== owner) return false;
            rmSync(p, { force: true });
            return true;
          } catch {
            return false;
          }
        }, 0);
      } catch {
        released = undefined;
      }
      if (this.activeLocks.get(id) === owner && (released || this.lockDefinitivelyLost(id, owner))) {
        this.activeLocks.delete(id);
        this.clearUnverifiedLockRelease(id);
        if (released) this.forgetLockedHistoryState(id);
      } else if (this.unverifiedLockReleases.has(id)) {
        // Rotate unresolved candidates to the tail and apply per-session exponential backoff (1s -> 30s)
        // so one busy guard cannot starve unrelated recovered sessions on subsequent eviction passes.
        this.unverifiedLockReleases.delete(id);
        this.unverifiedLockReleases.add(id);
        const nextBackoffMs = backoff ? Math.min(backoff.backoffMs * 2, 30_000) : 1_000;
        this.unverifiedLockRetryAfter.set(id, { until: now + nextBackoffMs, backoffMs: nextBackoffMs });
      }
    } finally {
      this.reconcilingUnverifiedLock = false;
    }
  }

  /** Sessions with pending or in-flight flushes, unsynced event appends, active writer locks,
   * or an active trim job are pinned and never evicted from in-memory caches (#5224). */
  private isPinnedSession(id: string): boolean {
    if (this.unverifiedLockReleases.has(id)) this.reconcileUnverifiedLock(id);
    return (
      this.pending.has(id) ||
      this.flushTimers.has(id) ||
      this.backgroundFlushes.has(id) ||
      this.backgroundFlushQueue.has(id) ||
      this.dirtyEventLogGen.has(id) ||
      this.activeLocks.has(id) ||
      this.historyTrimSessions.has(id)
    );
  }

  private sessionIdFromSegmentPath(segmentPath: string): string {
    return basename(dirname(segmentPath));
  }

  private isSoftPreferredMeta(meta: SessionMeta): boolean {
    if (!meta.status || meta.status === "stopped") return false;
    if (meta.status !== "completed" && meta.status !== "failed") return true;
    if (meta.orphanedWork || meta.backgroundWorkState !== undefined) return true;
    if (meta.pendingBackgroundTaskIds && meta.pendingBackgroundTaskIds.length > 0) return true;
    if (meta.backgroundJobs?.some((job) =>
      job.continuationQueuedAt && !job.continuationSubmittedAt &&
      !job.assistantResultPersistedAt && !job.continuationRetryExhaustedAt &&
      job.continuationLaunchHeldAt === undefined,
    )) return true;
    return meta.driver === "claude-code" && Boolean(meta.agentSessionId);
  }

  private lruGet<V>(map: Map<string, V>, key: string): V | undefined {
    const value = map.get(key);
    if (value === undefined) return undefined;
    map.delete(key);
    map.set(key, value);
    return value;
  }

  private evictLru<V>(
    map: Map<string, V>,
    maxEntries: number,
    isPinned: (entryKey: string) => boolean,
    isSoftPreferred?: (entryKey: string, entryValue: V) => boolean,
  ): void {
    if (map.size <= maxEntries) return;
    this.withReconcilePass(1, () => {
      for (const [entryKey, entryValue] of map) {
        if (map.size <= maxEntries) return;
        if (isPinned(entryKey)) continue;
        if (isSoftPreferred?.(entryKey, entryValue)) continue;
        map.delete(entryKey);
      }
      if (map.size <= maxEntries || !isSoftPreferred) return;
      for (const entryKey of map.keys()) {
        if (map.size <= maxEntries) return;
        if (isPinned(entryKey)) continue;
        map.delete(entryKey);
      }
    });
  }

  private lruSet<V>(
    map: Map<string, V>,
    key: string,
    value: V,
    maxEntries: number,
    isPinned: (entryKey: string) => boolean,
    isSoftPreferred?: (entryKey: string, entryValue: V) => boolean,
  ): void {
    map.delete(key);
    map.set(key, value);
    this.evictLru(map, maxEntries, isPinned, isSoftPreferred);
  }

  private setMetaCache(id: string, meta: SessionMeta, key: string, serializedBytes: number, parsed = false): void {
    // Take the new entry's shared values before releasing the old one's, so an update keeps them.
    const shared = this.acquireSharedMeta(meta, parsed);
    const ownBytes = Math.max(0, serializedBytes - shared.reduce((sum, value) => sum + value.bytes, 0));
    this.deleteMetaCache(id);
    this.cache.set(id, { meta, key, ownBytes, shared });
    this.metaCacheBytes += ownBytes;
    this.evictMetaCache();
  }

  private deleteMetaCache(id: string): boolean {
    const entry = this.cache.get(id);
    if (!entry) return false;
    this.cache.delete(id);
    this.metaCacheBytes -= entry.ownBytes;
    for (const value of entry.shared) {
      if (--value.refs > 0) continue;
      this.metaCacheBytes -= value.bytes;
      if (this.sharedMetaValues.get(value.key) === value) this.sharedMetaValues.delete(value.key);
    }
    return true;
  }

  private metaCacheOverLimit(): boolean {
    return this.cache.size > this.cacheLimits.meta || this.metaCacheBytes > this.cacheLimits.metaBytes;
  }

  /** LRU eviction against both the entry and byte bounds. Pinned sessions are never evicted;
   * soft-preferred (live or recoverable) sessions go only after every other unpinned entry. */
  private evictMetaCache(): void {
    if (!this.metaCacheOverLimit()) return;
    this.withReconcilePass(1, () => {
      for (const preferSoft of [true, false]) {
        for (const [sessionId, cached] of this.cache) {
          if (!this.metaCacheOverLimit()) return;
          if (this.isPinnedSession(sessionId)) continue;
          if (preferSoft && this.isSoftPreferredMeta(cached.meta)) continue;
          this.deleteMetaCache(sessionId);
        }
      }
    });
  }

  /** Reference the shared copy of each SHARED_META_FIELDS value. Only freshly `parsed` metadata,
   * which nobody else holds yet, is replaced and frozen; written metadata belongs to its caller, so
   * it shares only the values it already carries from a cached entry. */
  private acquireSharedMeta(meta: SessionMeta, parsed: boolean): SharedMetaValue[] {
    const acquired: SharedMetaValue[] = [];
    const record = meta as unknown as Record<string, unknown>;
    for (const field of SHARED_META_FIELDS) {
      const value = record[field];
      if (value === null || typeof value !== "object") continue;
      let shared = this.sharedMetaByIdentity.get(value);
      if (!shared) {
        if (!parsed) continue;
        // meta.json is written with a two-space indent, so a top-level value's span in the file is
        // its own two-space serialization plus two more spaces on every line after the first.
        const serialized = JSON.stringify(value, null, 2);
        const key = createHash("sha256").update(serialized).digest("base64");
        shared = this.sharedMetaValues.get(key);
        if (!shared) {
          const bytes = Buffer.byteLength(serialized) + 2 * (serialized.split("\n").length - 1);
          shared = { key, value: deepFreeze(value), bytes, refs: 0 };
          this.sharedMetaByIdentity.set(value, shared);
        }
        record[field] = shared.value;
      }
      if (shared.refs++ === 0) {
        this.metaCacheBytes += shared.bytes;
        if (!this.sharedMetaValues.has(shared.key)) this.sharedMetaValues.set(shared.key, shared);
      }
      acquired.push(shared);
    }
    return acquired;
  }

  private setCheckpointCache(id: string, entry: { epoch: number; last: HistoryCheckpoint | null }): void {
    this.lruSet(this.checkpointCache, id, entry, this.cacheLimits.checkpoint, (sessionId) => this.isPinnedSession(sessionId));
  }

  private setHistoryIndexInfoCache(id: string, entry: { epoch: number; indexKey: string; info: HistoryIndexInfo }): void {
    this.lruSet(this.historyIndexInfoCache, id, entry, this.cacheLimits.historyIndexInfo, (sessionId) => this.isPinnedSession(sessionId));
  }

  private setHistoryBoundaryCache(id: string, entry: { epoch: number; throughSeq: number; completeBytes: number }): void {
    this.lruSet(this.historyBoundaryCache, id, entry, this.cacheLimits.historyBoundary, (sessionId) => this.isPinnedSession(sessionId));
  }

  private setEventProjectionIndex(id: string, index: SessionEventProjectionIndex): void {
    this.lruSet(this.eventProjectionIndexes, id, index, this.cacheLimits.eventProjectionIndex, (sessionId) => this.isPinnedSession(sessionId));
  }

  private setVerifiedHistorySegment(segmentPath: string, key: string): void {
    this.lruSet(
      this.verifiedHistorySegments,
      segmentPath,
      key,
      this.cacheLimits.verifiedHistorySegments,
      (path) => this.isPinnedSession(this.sessionIdFromSegmentPath(path)),
    );
  }

  private setHistoryLayoutCache(
    id: string,
    entry: { epoch: number; manifestKey: string | null; layout: HistoryLayout; validatedAt: number; fullyValidatedAt: number },
  ): void {
    this.lruSet(this.historyLayoutCache, id, entry, this.cacheLimits.historyLayout, (sessionId) => this.isPinnedSession(sessionId));
  }

  private setHistoryIndexFile(id: string, entry: { manifestKey: string; file: string }): void {
    this.lruSet(this.historyIndexFiles, id, entry, this.cacheLimits.historyIndexFiles, (sessionId) => this.isPinnedSession(sessionId));
  }

  private evictOverLimitCaches(): void {
    const anyOverLimit =
      this.metaCacheOverLimit() ||
      this.checkpointCache.size > this.cacheLimits.checkpoint ||
      this.historyIndexInfoCache.size > this.cacheLimits.historyIndexInfo ||
      this.historyBoundaryCache.size > this.cacheLimits.historyBoundary ||
      this.eventProjectionIndexes.size > this.cacheLimits.eventProjectionIndex ||
      this.verifiedHistorySegments.size > this.cacheLimits.verifiedHistorySegments ||
      this.historyLayoutCache.size > this.cacheLimits.historyLayout ||
      this.historyIndexFiles.size > this.cacheLimits.historyIndexFiles ||
      this.seqReconciled.size > this.cacheLimits.meta;
    if (!anyOverLimit) return;
    this.withReconcilePass(1, () => {
      this.evictMetaCache();
      if (this.checkpointCache.size > this.cacheLimits.checkpoint) {
        this.evictLru(this.checkpointCache, this.cacheLimits.checkpoint, (sessionId) => this.isPinnedSession(sessionId));
      }
      if (this.historyIndexInfoCache.size > this.cacheLimits.historyIndexInfo) {
        this.evictLru(this.historyIndexInfoCache, this.cacheLimits.historyIndexInfo, (sessionId) => this.isPinnedSession(sessionId));
      }
      if (this.historyBoundaryCache.size > this.cacheLimits.historyBoundary) {
        this.evictLru(this.historyBoundaryCache, this.cacheLimits.historyBoundary, (sessionId) => this.isPinnedSession(sessionId));
      }
      if (this.eventProjectionIndexes.size > this.cacheLimits.eventProjectionIndex) {
        this.evictLru(this.eventProjectionIndexes, this.cacheLimits.eventProjectionIndex, (sessionId) => this.isPinnedSession(sessionId));
      }
      if (this.verifiedHistorySegments.size > this.cacheLimits.verifiedHistorySegments) {
        this.evictLru(
          this.verifiedHistorySegments,
          this.cacheLimits.verifiedHistorySegments,
          (path) => this.isPinnedSession(this.sessionIdFromSegmentPath(path)),
        );
      }
      if (this.historyLayoutCache.size > this.cacheLimits.historyLayout) {
        this.evictLru(this.historyLayoutCache, this.cacheLimits.historyLayout, (sessionId) => this.isPinnedSession(sessionId));
      }
      if (this.historyIndexFiles.size > this.cacheLimits.historyIndexFiles) {
        this.evictLru(this.historyIndexFiles, this.cacheLimits.historyIndexFiles, (sessionId) => this.isPinnedSession(sessionId));
      }
      if (this.seqReconciled.size > this.cacheLimits.meta) {
        for (const sessionId of this.seqReconciled) {
          if (this.seqReconciled.size <= this.cacheLimits.meta) break;
          if (this.isPinnedSession(sessionId)) continue;
          this.seqReconciled.delete(sessionId);
        }
      }
    });
  }

  /** Drop read-through caches for a cold unpinned session. Never evicts locked or dirty sessions. */
  evictColdSession(id: string): boolean {
    if (this.unverifiedLockReleases.has(id)) {
      this.withReconcilePass(1, () => this.reconcileUnverifiedLock(id, false), false);
    }
    if (this.withReconcilePass(1, () => this.isPinnedSession(id), false)) return false;
    let evicted = false;
    if (this.deleteMetaCache(id)) evicted = true;
    if (this.checkpointCache.delete(id)) evicted = true;
    if (this.historyIndexInfoCache.delete(id)) evicted = true;
    if (this.historyBoundaryCache.delete(id)) evicted = true;
    if (this.eventProjectionIndexes.delete(id)) evicted = true;
    if (this.historyLayoutCache.delete(id)) evicted = true;
    if (this.historyIndexFiles.delete(id)) evicted = true;
    if (this.seqReconciled.delete(id)) evicted = true;
    const prefixSlash = `${this.dir(id)}/`;
    const prefixBackslash = `${this.dir(id)}\\`;
    for (const path of this.verifiedHistorySegments.keys()) {
      if (path.startsWith(prefixSlash) || path.startsWith(prefixBackslash)) {
        this.verifiedHistorySegments.delete(path);
        evicted = true;
      }
    }
    return evicted;
  }

  /** Current entry counts across all bounded SessionStore caches (for diagnostics and regression tests). */
  cacheStats(): SessionStoreCacheStats {
    const pinned = new Set<string>([
      ...this.pending.keys(),
      ...this.flushTimers.keys(),
      ...this.backgroundFlushes.keys(),
      ...this.backgroundFlushQueue,
      ...this.dirtyEventLogGen.keys(),
      ...this.activeLocks.keys(),
      ...this.historyTrimSessions,
    ]);
    return {
      meta: this.cache.size,
      metaBytes: this.metaCacheBytes,
      checkpoint: this.checkpointCache.size,
      historyIndexInfo: this.historyIndexInfoCache.size,
      historyBoundary: this.historyBoundaryCache.size,
      eventProjectionIndex: this.eventProjectionIndexes.size,
      verifiedHistorySegments: this.verifiedHistorySegments.size,
      historyLayout: this.historyLayoutCache.size,
      historyIndexFiles: this.historyIndexFiles.size,
      pinnedSessions: pinned.size,
    };
  }

  rootPath(): string { return this.root; }
  /** Exact runner-owned directory for lifecycle sentinels such as hold.json. */
  sessionPath(id: string): string { return this.dir(id); }

  private dir(id: string): string {
    return join(this.root, id);
  }
  private deletedRoot(): string {
    return join(this.root, ".deleted");
  }
  private deletedPath(id: string): string {
    return join(this.deletedRoot(), createHash("sha256").update(id).digest("hex"));
  }
  private metaPath(id: string): string {
    return join(this.dir(id), "meta.json");
  }
  private eventsPath(id: string): string {
    return join(this.dir(id), "events.ndjson");
  }
  private historyManifestPath(id: string): string {
    return join(this.dir(id), "events.manifest.json");
  }
  private historyLegacyFencePath(id: string): string {
    return join(this.dir(id), "events.legacy-fence.json");
  }
  private historyIndexPath(id: string): string {
    // Index seeks and appends must not validate every cold segment merely to locate the index.
    // Atomic manifest replacement invalidates this derived name with one bounded metadata read.
    const manifestKey = this.historyManifestKey(id);
    if (manifestKey === null) {
      this.historyIndexFiles.delete(id);
      return join(this.dir(id), "events.idx");
    }
    const cached = this.lruGet(this.historyIndexFiles, id);
    if (cached?.manifestKey === manifestKey) return join(this.dir(id), cached.file);
    const file = this.readHistoryManifest(id)?.indexFile ?? "events.idx";
    if (this.historyManifestKey(id) === manifestKey) this.setHistoryIndexFile(id, { manifestKey, file });
    return join(this.dir(id), file);
  }
  private historyResetPath(id: string): string {
    return join(this.dir(id), "events.reset.json");
  }
  private lockPath(id: string): string {
    return join(this.dir(id), "lock");
  }
  private worktreeLeasePath(id: string): string {
    return join(this.dir(id), "worktree-use.json");
  }

  private isHistoryFileName(file: string): boolean {
    return basename(file) === file && (
      file === "events.ndjson" ||
      /^events\.active\.[a-zA-Z0-9._-]+\.ndjson$/.test(file) ||
      /^events\.segment\.[a-zA-Z0-9._-]+\.ndjson$/.test(file)
    );
  }

  private hashFile(path: string): string {
    const hash = createHash("sha256");
    const fd = openSync(path, "r");
    try {
      const chunk = Buffer.alloc(HISTORY_SCAN_CHUNK_BYTES);
      let offset = 0;
      for (;;) {
        const read = readSync(fd, chunk, 0, chunk.length, offset);
        if (read === 0) break;
        hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
        offset += read;
      }
    } finally {
      closeSync(fd);
    }
    return hash.digest("hex");
  }

  private readHistoryManifest(id: string, epoch?: number): HistoryManifest | null {
    const path = this.historyManifestPath(id);
    if (!existsSync(path)) return null;
    let manifest: HistoryManifest;
    try {
      manifest = JSON.parse(readFileSync(path, "utf8")) as HistoryManifest;
    } catch {
      throw new HistoryStoreError("history_corrupt", "session history manifest is malformed");
    }
    if (
      (manifest.version !== HISTORY_MANIFEST_VERSION && manifest.version !== 2) ||
      !Number.isSafeInteger(manifest.logEpoch) || manifest.logEpoch < 0 ||
      (epoch !== undefined && manifest.logEpoch !== epoch) ||
      !this.isHistoryFileName(manifest.activeFile) ||
      (manifest.activeFile !== "events.ndjson" && !manifest.activeFile.startsWith("events.active.")) ||
      !Array.isArray(manifest.segments)
    ) {
      throw new HistoryStoreError("history_corrupt", "session history manifest is invalid");
    }
    if (manifest.version === 2 && (!/^events\.index\.retention\.[a-zA-Z0-9.-]+\.idx$/.test(manifest.indexFile ?? "") || !manifest.retention ||
        !Number.isSafeInteger(manifest.retention.throughSeq) || manifest.retention.throughSeq < 1 ||
        !Number.isFinite(manifest.retention.prunedAt) ||
        !/^events\.retention-tools\.[a-zA-Z0-9.-]+\.ndjson$/.test(manifest.retention.toolFile) ||
        !Number.isSafeInteger(manifest.retention.toolBytes) || manifest.retention.toolBytes < 0 ||
        !/^[a-f0-9]{64}$/.test(manifest.retention.toolSha256))) {
      throw new HistoryStoreError("history_corrupt", "session retention manifest is invalid");
    }
    const prunedThrough = manifest.retention?.throughSeq ?? 0;
    let expectedSeq = 1;
    const files = new Set<string>([manifest.activeFile]);
    for (const segment of manifest.segments) {
      if (
        !this.isHistoryFileName(segment.file) ||
        !segment.file.startsWith("events.segment.") ||
        !Number.isSafeInteger(segment.firstSeq) || !historySequenceFollows(expectedSeq, segment.firstSeq, prunedThrough) ||
        !Number.isSafeInteger(segment.lastSeq) || segment.lastSeq < segment.firstSeq ||
        !Number.isSafeInteger(segment.bytes) || segment.bytes <= 0 ||
        !/^[a-f0-9]{64}$/.test(segment.sha256) || files.has(segment.file)
      ) {
        throw new HistoryStoreError("history_corrupt", "session history manifest has an invalid segment");
      }
      files.add(segment.file);
      const segmentPath = join(this.dir(id), segment.file);
      const key = this.statKey(segmentPath);
      let segmentStat;
      try { segmentStat = lstatSync(segmentPath); } catch { segmentStat = null; }
      if (
        key == null || !segmentStat?.isFile() || segmentStat.isSymbolicLink() ||
        segmentStat.size !== segment.bytes
      ) {
        throw new HistoryStoreError("history_corrupt", `session history segment ${segment.file} is missing or truncated`);
      }
      expectedSeq = segment.lastSeq + 1;
    }
    return manifest;
  }

  private verifyHistorySource(source: HistorySource): void {
    if (!source.segment) return;
    const key = this.statKey(source.path);
    let sourceStat;
    try { sourceStat = lstatSync(source.path); } catch { sourceStat = null; }
    if (
      key == null || !sourceStat?.isFile() || sourceStat.isSymbolicLink() ||
      sourceStat.size !== source.segment.bytes
    ) {
      throw new HistoryStoreError("history_corrupt", `session history segment ${source.file} is missing or truncated`);
    }
    if (this.lruGet(this.verifiedHistorySegments, source.path) === key) return;
    if (this.hashFile(source.path) !== source.segment.sha256) {
      throw new HistoryStoreError("history_corrupt", `session history segment ${source.file} failed integrity verification`);
    }
    this.setVerifiedHistorySegment(source.path, key);
  }

  private historyLayout(id: string, epoch?: number): HistoryLayout {
    const expectedEpoch = epoch ?? (this.readDiskMetaRaw(id)?.logEpoch ?? 0);
    const manifest = this.readHistoryManifest(id, expectedEpoch);
    this.recoverLegacyFence(id, manifest);
    return this.layoutFromManifest(id, manifest);
  }

  /** Lay out an already-validated manifest. Only the mutable active file is inspected. */
  private layoutFromManifest(id: string, manifest: HistoryManifest | null): HistoryLayout {
    const sources: HistorySource[] = [];
    let virtualStart = 0;
    for (const segment of manifest?.segments ?? []) {
      sources.push({
        file: segment.file,
        path: join(this.dir(id), segment.file),
        virtualStart,
        bytes: segment.bytes,
        segment,
      });
      virtualStart += segment.bytes;
    }
    const activeFile = manifest?.activeFile ?? "events.ndjson";
    const activePath = join(this.dir(id), activeFile);
    const active = { file: activeFile, path: activePath, virtualStart, bytes: this.activeHistoryBytes(activePath) };
    sources.push(active);
    return { manifest, sources, active, coldBytes: virtualStart, totalBytes: virtualStart + active.bytes };
  }

  private activeHistoryBytes(path: string): number {
    try {
      const activeStat = lstatSync(path);
      if (!activeStat.isFile() || activeStat.isSymbolicLink()) throw new Error("not a regular file");
      return activeStat.size;
    } catch {
      throw new HistoryStoreError("history_corrupt", "session history active file is missing");
    }
  }

  /** Identity of the published manifest. Compaction always publishes by renaming a fresh file over
   * it and reset removes it, so inode, nanosecond mtime, and size together change on every switch. */
  private historyManifestKey(id: string): string | null {
    // Most sessions never compact, so a missing manifest is the common case on every append. Report it
    // without an exception: inside the runner a thrown ENOENT costs tens of microseconds. lstat keeps a
    // symlinked manifest from resolving to "missing"; like segments and the active file, it is refused.
    const s = lstatSync(this.historyManifestPath(id), { bigint: true, throwIfNoEntry: false });
    if (!s) return null;
    if (!s.isFile()) throw new HistoryStoreError("history_corrupt", "session history manifest is not a regular file");
    return `${s.ino}:${s.mtimeNs}:${s.size}`;
  }

  private manifestKeyOf(path: string): string {
    const s = statSync(path, { bigint: true });
    return `${s.ino}:${s.mtimeNs}:${s.size}`;
  }

  /** Remember a layout for the append path. A pending legacy-fence intent keeps the session on the
   * uncached path so every append retries the fence exactly as before. */
  private cacheHistoryLayout(id: string, epoch: number, manifestKey: string | null, layout: HistoryLayout): void {
    if (existsSync(this.historyLegacyFencePath(id))) this.historyLayoutCache.delete(id);
    else {
      const now = performance.now();
      this.setHistoryLayoutCache(id, { epoch, manifestKey, layout, validatedAt: now, fullyValidatedAt: now });
    }
  }

  /** The append target without re-reading the manifest or touching cold segments. The manifest is
   * stat'ed before any refetch, so a switch racing the read leaves an older key that misses next time. */
  private appendHistoryLayout(id: string, epoch: number): HistoryLayout {
    const manifestKey = this.historyManifestKey(id);
    const cached = this.lruGet(this.historyLayoutCache, id);
    if (
      !cached || cached.epoch !== epoch || cached.manifestKey !== manifestKey ||
      !this.coldSegmentsStillValid(id, cached)
    ) {
      this.historyLayoutCache.delete(id);
      const layout = this.historyLayout(id, epoch);
      this.cacheHistoryLayout(id, epoch, manifestKey, layout);
      return layout;
    }
    const { layout } = cached;
    layout.active.bytes = this.activeHistoryBytes(layout.active.path);
    layout.totalBytes = layout.coldBytes + layout.active.bytes;
    return layout;
  }

  /** Periodic revalidation of a cached layout whose manifest identity is unchanged (#2831). That
   * manifest names the same immutable segments, so only their presence and size can have changed:
   * one lstat per segment replaces re-reading and re-parsing the manifest. A pending legacy-fence
   * intent, any segment that is damaged or cannot be inspected, or an overdue full read falls back to
   * the full read, which reports damage exactly as before. */
  private coldSegmentsStillValid(
    id: string,
    cached: { layout: HistoryLayout; validatedAt: number; fullyValidatedAt: number },
  ): boolean {
    const now = performance.now();
    if (now - cached.fullyValidatedAt >= HISTORY_LAYOUT_FULL_REVALIDATE_MS) return false;
    if (now - cached.validatedAt < HISTORY_LAYOUT_REVALIDATE_MS) return true;
    if (existsSync(this.historyLegacyFencePath(id))) return false;
    for (const source of cached.layout.sources) {
      if (!source.segment) continue;
      let stat;
      try {
        stat = lstatSync(source.path, { throwIfNoEntry: false });
      } catch {
        return false; // EACCES, EIO, ENOTDIR: the full read turns these into history_corrupt
      }
      if (!stat?.isFile() || stat.size !== source.segment.bytes) return false;
    }
    cached.validatedAt = now;
    return true;
  }

  has(id: string): boolean {
    return existsSync(this.metaPath(id));
  }

  /** Permanent exact-id deletion fence. Session ids are never reused, so a delayed/replayed
   * start command must remain rejected after process restart and after in-memory caches expire. */
  isDeleted(id: string): boolean {
    return existsSync(this.deletedPath(id));
  }

  markDeleted(id: string): void {
    const path = this.deletedPath(id);
    let created = false;
    try {
      writeFileSync(path, id, { flag: "wx" });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (created) {
      this.fsyncFile(path);
    } else {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`deleted-session marker for ${id} is not a regular file`);
      }
      const fd = openSync(path, "r+");
      try {
        const now = new Date();
        futimesSync(fd, now, now);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    this.fsyncDirectory(this.deletedRoot());
    this.cooldownMutationVersion++;
    this.deleteIndexedCooldown(id);
  }

  /** Reap old exact-id fences whose session row is already gone. Markers that still guard a
   * crash-window row remain authoritative regardless of age so startup reconciliation cannot
   * briefly advertise or recreate that session. */
  reapDeletedMarkers(
    retentionMs = DELETED_SESSION_MARKER_RETENTION_MS,
    now = Date.now(),
  ): number {
    if (!Number.isSafeInteger(retentionMs) || retentionMs < 0 || !Number.isFinite(now)) {
      throw new Error("invalid deleted-session marker retention policy");
    }
    const protectedNames = new Set<string>();
    this.forEachSessionMeta((meta) => {
      protectedNames.add(basename(this.deletedPath(meta.sessionId)));
    });
    let removed = 0;
    let entries: Dirent[];
    try {
      entries = readdirSync(this.deletedRoot(), { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.isFile() || protectedNames.has(entry.name)) continue;
      const path = join(this.deletedRoot(), entry.name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink() || now - stat.mtimeMs < retentionMs) continue;
        rmSync(path, { force: true });
        removed++;
      } catch {
        // A concurrent process may reap the same marker; inaccessible entries retry next startup.
      }
    }
    if (removed > 0) {
      try {
        this.fsyncDirectory(this.deletedRoot());
      } catch {
        // Reaping is bounded startup maintenance; deletion already succeeded and can be retried.
      }
    }
    return removed;
  }

  create(meta: SessionMeta): void {
    if (this.isDeleted(meta.sessionId)) {
      throw new Error(`session ${meta.sessionId} was permanently deleted`);
    }
    const directory = this.dir(meta.sessionId);
    const directoryExisted = existsSync(directory);
    mkdirSync(directory, { recursive: true });
    const createdEvents = !existsSync(this.eventsPath(meta.sessionId));
    if (createdEvents) {
      writeFileSync(this.eventsPath(meta.sessionId), "");
      this.fsyncFile(this.eventsPath(meta.sessionId));
      // Write history index before meta.json so meta.json's atomic rename + fsyncDirectory makes
      // events.ndjson, history.idx, and meta.json durable in a single directory sync.
      try { this.writeHistoryIndex(meta.sessionId, meta.logEpoch ?? 0, [], false); } catch { /* derived; rebuild later */ }
    }
    this.writeMeta(createdEvents ? { ...meta, historyTurnAnchor: {
      logEpoch: meta.logEpoch ?? 0, seq: 0, throughSeq: 0,
    } } : meta);
    if (!directoryExisted) this.fsyncDirectory(this.root);
    // A concurrent delete may have installed its durable fence after the first check. Never leave
    // the newly written directory visible behind that fence.
    if (this.isDeleted(meta.sessionId)) {
      this.remove(meta.sessionId);
      throw new Error(`session ${meta.sessionId} was permanently deleted`);
    }
  }

  /** Constant-cost validation: identity catches atomic replacements even with equal mtime/size.
   * ctime also invalidates in-place changes and platforms that provide less distinctive inodes. */
  private statKey(p: string): string | null {
    try {
      const s = statSync(p, { bigint: true });
      return `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`;
    } catch {
      return null;
    }
  }

  private normalizeCooldownMap(
    raw: SessionMeta["automaticProviderAccountCooldowns"],
    minExclusive = 0,
  ): Readonly<Record<string, number>> | null {
    if (!raw) return null;
    let out: Record<string, number> | null = null;
    for (const [accountId, until] of Object.entries(raw)) {
      if (typeof until === "number" && Number.isFinite(until) && until > minExclusive) {
        (out ??= Object.create(null) as Record<string, number>)[accountId] = until;
      }
    }
    return out;
  }

  private cooldownMapBytes(sessionId: string, cooldowns: Readonly<Record<string, number>>): number {
    let bytes = Buffer.byteLength(sessionId) + 32;
    for (const accountId of Object.keys(cooldowns)) {
      bytes += Buffer.byteLength(accountId) + 16;
    }
    return bytes;
  }

  private deleteIndexedCooldown(id: string): void {
    const prevBytes = this.indexedProviderAccountCooldownEntryBytes.get(id);
    if (prevBytes !== undefined) {
      this.indexedProviderAccountCooldownBytes = Math.max(0, this.indexedProviderAccountCooldownBytes - prevBytes);
      this.indexedProviderAccountCooldownEntryBytes.delete(id);
    }
    this.indexedProviderAccountCooldowns.delete(id);
  }

  private clearIndexedCooldowns(): void {
    this.indexedProviderAccountCooldowns.clear();
    this.indexedProviderAccountCooldownEntryBytes.clear();
    this.indexedProviderAccountCooldownBytes = 0;
  }

  private metaFileAbsent(p: string): boolean {
    try {
      statSync(p);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR";
    }
  }

  private recordIndexedCooldowns(id: string, meta: SessionMeta | null): void {
    if (this.providerAccountCooldownsOverflow) return;
    const cooldowns = meta
      ? this.normalizeCooldownMap(meta.automaticProviderAccountCooldowns, this.indexedProviderAccountCooldownMinExclusive)
      : null;
    if (!cooldowns || this.isDeleted(id)) {
      this.deleteIndexedCooldown(id);
      return;
    }
    const nextBytes = this.cooldownMapBytes(id, cooldowns);
    const prevBytes = this.indexedProviderAccountCooldownEntryBytes.get(id) ?? 0;
    const isNew = !this.indexedProviderAccountCooldowns.has(id);
    const totalBytes = this.indexedProviderAccountCooldownBytes - prevBytes + nextBytes;
    if ((isNew && this.indexedProviderAccountCooldowns.size >= this.cacheLimits.meta) ||
        totalBytes > this.cacheLimits.metaBytes) {
      this.providerAccountCooldownsOverflow = true;
      this.indexedProviderAccountCooldownMinExclusive = 0;
      this.clearIndexedCooldowns();
      return;
    }
    this.indexedProviderAccountCooldowns.set(id, cooldowns);
    this.indexedProviderAccountCooldownEntryBytes.set(id, nextBytes);
    this.indexedProviderAccountCooldownBytes = totalBytes;
  }

  private commitIndexedCooldowns(
    rebuilt: Map<string, { cooldowns: Readonly<Record<string, number>>; bytes: number }>,
    totalBytes: number,
    overflow: boolean,
    minExclusive: number,
  ): void {
    this.clearIndexedCooldowns();
    if (overflow) {
      this.providerAccountCooldownsOverflow = true;
      this.providerAccountCooldownsIndexed = true;
      this.indexedProviderAccountCooldownMinExclusive = 0;
      return;
    }
    for (const [id, entry] of rebuilt) {
      this.indexedProviderAccountCooldowns.set(id, entry.cooldowns);
      this.indexedProviderAccountCooldownEntryBytes.set(id, entry.bytes);
    }
    this.indexedProviderAccountCooldownBytes = totalBytes;
    this.providerAccountCooldownsOverflow = false;
    this.providerAccountCooldownsIndexed = true;
    this.indexedProviderAccountCooldownMinExclusive = minExclusive;
  }

  private createCooldownIndexRebuild(scanFloor: number | null) {
    const startVersion = this.cooldownMutationVersion;
    let minExclusive = scanFloor !== null && scanFloor < this.indexedProviderAccountCooldownMinExclusive
      ? Math.max(0, scanFloor)
      : Math.max(0, this.indexedProviderAccountCooldownMinExclusive);
    const rebuilt = new Map<string, { cooldowns: Readonly<Record<string, number>>; bytes: number }>();
    let totalBytes = 0;
    let overflow = false;
    let hadTransientReadFailure = false;

    const add = (sessionId: string, raw: SessionMeta["automaticProviderAccountCooldowns"]) => {
      if (overflow || hadTransientReadFailure) return;
      let cooldowns = this.normalizeCooldownMap(raw, minExclusive);
      if (!cooldowns) return;
      let bytes = this.cooldownMapBytes(sessionId, cooldowns);
      if ((rebuilt.size >= this.cacheLimits.meta || totalBytes + bytes > this.cacheLimits.metaBytes) &&
          scanFloor !== null && scanFloor > minExclusive) {
        // Only raise the expiry floor when retaining historical cooldowns would actually overflow.
        minExclusive = scanFloor;
        totalBytes = 0;
        for (const [existingId, existing] of [...rebuilt]) {
          const pruned = this.normalizeCooldownMap(existing.cooldowns, minExclusive);
          if (pruned) {
            const prunedBytes = this.cooldownMapBytes(existingId, pruned);
            rebuilt.set(existingId, { cooldowns: pruned, bytes: prunedBytes });
            totalBytes += prunedBytes;
          } else {
            rebuilt.delete(existingId);
          }
        }
        cooldowns = this.normalizeCooldownMap(raw, minExclusive);
        if (!cooldowns) return;
        bytes = this.cooldownMapBytes(sessionId, cooldowns);
      }
      if (rebuilt.size >= this.cacheLimits.meta || totalBytes + bytes > this.cacheLimits.metaBytes) {
        overflow = true;
        rebuilt.clear();
        totalBytes = 0;
      } else {
        rebuilt.set(sessionId, { cooldowns, bytes });
        totalBytes += bytes;
      }
    };

    const noteMissing = (sessionId: string) => {
      if (!this.metaFileAbsent(this.metaPath(sessionId)) && !this.isDeleted(sessionId)) {
        // A scan that hit a transient read/parse failure is partial and must not commit as complete.
        hadTransientReadFailure = true;
      }
    };

    const commit = () => {
      if (!hadTransientReadFailure && this.cooldownMutationVersion === startVersion) {
        this.commitIndexedCooldowns(rebuilt, totalBytes, overflow, minExclusive);
      }
    };

    return { add, noteMissing, commit };
  }

  /** The on-disk meta (via the validated clean cache), WITHOUT pending-delta overlay or reset repair. */
  private readDiskMetaRaw(id: string): SessionMeta | null {
    const p = this.metaPath(id);
    const key = this.statKey(p);
    if (key == null) {
      this.deleteMetaCache(id);
      if (this.metaFileAbsent(p)) this.deleteIndexedCooldown(id);
      return null;
    }
    const cached = this.lruGet(this.cache, id);
    if (cached && cached.key === key) return cached.meta;
    try {
      const raw = readFileSync(p, "utf8");
      const meta = JSON.parse(raw) as SessionMeta;
      this.setMetaCache(id, meta, key, Buffer.byteLength(raw), true);
      this.recordIndexedCooldowns(id, meta);
      return meta;
    } catch {
      this.deleteMetaCache(id);
      // Retain any indexed cooldown entry across a transient read/parse failure so the next
      // query retries readMeta(id) once the file recovers (#5371).
      return null;
    }
  }

  /** Finish a reset whose durable intent was published before the log was truncated. The intent is
   * the commit point: every crash position deterministically converges to the next empty epoch. */
  private recoverHistoryReset(id: string): void {
    const marker = this.historyResetPath(id);
    if (!existsSync(marker)) return;
    let intent: { version: number; nextEpoch: number };
    try {
      intent = JSON.parse(readFileSync(marker, "utf8")) as { version: number; nextEpoch: number };
    } catch {
      throw new HistoryStoreError("history_corrupt", "session history reset intent is malformed");
    }
    if (
      intent.version !== HISTORY_RESET_VERSION ||
      !Number.isSafeInteger(intent.nextEpoch) || intent.nextEpoch <= 0
    ) {
      throw new HistoryStoreError("history_corrupt", "session history reset intent is invalid");
    }
    const disk = this.readDiskMetaRaw(id);
    if (!disk) throw new HistoryStoreError("history_corrupt", "session history reset lost its metadata");
    const diskEpoch = disk.logEpoch ?? 0;
    if (diskEpoch <= intent.nextEpoch) {
      const durableDelta = this.pending.get(id)?.durableDelta;
      this.pending.delete(id);
      this.historyLayoutCache.delete(id);
      // The reset intent fences every manifest-aware reader. Publish the canonical empty legacy
      // active file, then remove the manifest so a crash at any later point still reads epoch N+1
      // as empty. Immutable segments and superseded active generations are cleanup-only afterward.
      const legacyEvents = this.eventsPath(id);
      try {
        if (existsSync(legacyEvents) && statSync(legacyEvents).isDirectory()) {
          rmSync(legacyEvents, { recursive: true, force: true });
        }
      } catch { /* the following canonical write reports a durable reset failure */ }
      writeFileSync(legacyEvents, "");
      this.fsyncFile(this.eventsPath(id));
      this.dirtyEventLogGen.delete(id);
      rmSync(this.historyManifestPath(id), { force: true });
      rmSync(this.historyLegacyFencePath(id), { force: true });
      this.fsyncDirectory(this.dir(id));
      try {
        for (const entry of readdirSync(this.dir(id), { withFileTypes: true })) {
          if (!entry.isFile() || entry.name === "events.ndjson") continue;
          if (
            entry.name.startsWith("events.active.") ||
            entry.name.startsWith("events.segment.") ||
            entry.name.startsWith("events.retired.") ||
            entry.name.startsWith("events.retention-tools.") ||
            entry.name.startsWith("events.index.")
          ) {
            try { rmSync(join(this.dir(id), entry.name), { force: true }); } catch { /* retryable orphan */ }
          }
        }
      } catch { /* the canonical empty history is already committed */ }
      for (const path of [...this.verifiedHistorySegments.keys()]) {
        if (path.startsWith(`${this.dir(id)}\\`) || path.startsWith(`${this.dir(id)}/`)) {
          this.verifiedHistorySegments.delete(path);
        }
      }
      if (diskEpoch < intent.nextEpoch || disk.seq !== 0 || disk.preview !== null) {
        this.writeMeta({
          ...disk,
          ...durableDelta,
          seq: 0,
          contiguousHistoryBytes: undefined,
          // The raw baseline and lifetime totals survive reprocessing. Its coverage
          // cursor belongs to the old sequence space and is seeded again at launch.
          claudeUsageCheckpointSeq: undefined,
          preview: null,
          logEpoch: intent.nextEpoch,
          updatedAt: Date.now(),
        });
      } else if (durableDelta) {
        this.pending.set(id, {
          delta: { ...durableDelta },
          durableDelta: { ...durableDelta },
          syncEvents: false,
          epoch: intent.nextEpoch,
          batch: {},
        });
      }
      try { this.writeHistoryIndex(id, intent.nextEpoch, []); } catch { /* derived; rebuild later */ }
      this.seqReconciled.add(id);
      this.setCheckpointCache(id, { epoch: intent.nextEpoch, last: null });
      this.evictOverLimitCaches();
    }
    rmSync(marker, { force: true });
    this.fsyncDirectory(this.dir(id));
  }

  /** The recovered on-disk meta, WITHOUT pending-delta overlay. */
  private readDiskMeta(id: string): SessionMeta | null {
    this.recoverHistoryReset(id);
    const disk = this.readDiskMetaRaw(id);
    // Legacy reprocessing kept the previous log's cursor. Detect it before pending
    // appends can mask the mismatch. Zero replays this epoch against the saved
    // baseline, whereas an absent cursor would skip directly to the current tail.
    if (disk && (disk.logEpoch ?? 0) > 0 && disk.claudeUsageCheckpointSeq !== undefined &&
        disk.claudeUsageCheckpointSeq > disk.seq) {
      return { ...disk, claudeUsageCheckpointSeq: 0 };
    }
    return disk;
  }

  private mergeDelta(disk: SessionMeta, delta: Partial<SessionMeta>): SessionMeta {
    const merged: SessionMeta = { ...disk, ...delta, sessionId: disk.sessionId };
    // seq is monotonic: a pending delta must never roll a newer on-disk high-water back,
    // and our unflushed appends must beat an older disk copy.
    merged.seq = Math.max(disk.seq, delta.seq ?? 0);
    return merged;
  }

  private retainDurablePending(id: string, nextEpoch: number): void {
    const entry = this.pending.get(id);
    if (!entry?.durableDelta) {
      this.pending.delete(id);
      return;
    }
    this.pending.set(id, {
      delta: { ...entry.durableDelta },
      durableDelta: { ...entry.durableDelta },
      syncEvents: false,
      epoch: nextEpoch,
      batch: {},
    });
  }

  /** Return the cached metadata (plus pending deltas) only if already resident in the bounded
   * in-memory cache; avoids re-reading disk for unmodified sessions evicted during a full scan. */
  readMetaIfCached(id: string): SessionMeta | null {
    const cached = this.cache.get(id);
    if (!cached) return null;
    const entry = this.pending.get(id);
    if (!entry) return cached.meta;
    const diskEpoch = cached.meta.logEpoch ?? 0;
    if (entry.epoch !== diskEpoch) return cached.meta;
    return this.mergeDelta(cached.meta, entry.delta);
  }

  readMeta(id: string): SessionMeta | null {
    const disk = this.readDiskMeta(id);
    if (!disk) return null;
    const entry = this.pending.get(id);
    if (!entry) return disk;
    const diskEpoch = disk.logEpoch ?? 0;
    if (entry.epoch !== diskEpoch) {
      // The log was reset (possibly by another process) after these deltas were recorded —
      // log-generation deltas no longer apply, while durable preference deltas survive.
      this.retainDurablePending(id, diskEpoch);
      const retained = this.pending.get(id);
      return retained ? this.mergeDelta(disk, retained.delta) : disk;
    }
    return this.mergeDelta(disk, entry.delta);
  }

  /** Immediate durable write. Callers must have FOLDED any pending deltas into `meta`
   * (readMeta does) — this clears them and any scheduled flush. */
  private writeMeta(input: SessionMeta): SessionMeta {
    // A critical patch consumes pending appends just like flush(). Sync their active file
    // before publishing the sequence or accounting cursor, even during a background flush.
    if (this.dirtyEventLogGen.has(input.sessionId)) {
      const disk = this.pending.get(input.sessionId)?.syncEvents ? null : this.readDiskMetaRaw(input.sessionId);
      if (!disk || input.seq !== disk.seq || input.claudeUsageCheckpointSeq !== disk.claudeUsageCheckpointSeq) {
        this.fsyncFile(this.historyLayout(input.sessionId).active.path);
        this.dirtyEventLogGen.delete(input.sessionId);
      }
    }
    // Store and cache only durable metadata, even if a caller hands back a launch object.
    const meta: SessionMeta = { ...input, env: {} };
    // Write to a temp file then rename, so a reader never sees a half-written meta.json.
    const p = this.metaPath(meta.sessionId);
    const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = JSON.stringify(meta, null, 2);
    try {
      writeFileSync(tmp, serialized);
      this.fsyncFile(tmp);
      renameSync(tmp, p);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.fsyncDirectory(this.dir(meta.sessionId));
    const timer = this.flushTimers.get(meta.sessionId);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(meta.sessionId);
    }
    this.pending.delete(meta.sessionId);
    this.backgroundFlushQueue.delete(meta.sessionId);
    this.backgroundFlushPreferences.delete(meta.sessionId);
    this.setMetaCache(meta.sessionId, meta, this.statKey(p) ?? "", Buffer.byteLength(serialized));
    this.cooldownMutationVersion++;
    this.recordIndexedCooldowns(meta.sessionId, meta);
    this.evictOverLimitCaches();
    return meta;
  }

  private fsyncFile(path: string): void {
    const fd = openSync(path, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  private async fsyncDirectoryAsync(path: string): Promise<void> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, "r");
      await handle.sync();
    } catch (error) {
      if (process.platform !== "win32") throw error;
    } finally {
      await handle?.close();
    }
  }

  private fsyncDirectory(path: string): void {
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      fsyncSync(fd);
    } catch (error) {
      if (process.platform !== "win32") throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private writeHistoryResetIntent(id: string, nextEpoch: number): void {
    const marker = this.historyResetPath(id);
    const tmp = `${marker}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: HISTORY_RESET_VERSION, nextEpoch }));
      this.fsyncFile(tmp);
      renameSync(tmp, marker);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.fsyncDirectory(this.dir(id));
  }

  private historyIndexHeader(epoch: number): Buffer {
    const header = Buffer.alloc(HISTORY_INDEX_HEADER_BYTES);
    HISTORY_INDEX_MAGIC.copy(header, 0);
    header.writeUInt32LE(HISTORY_INDEX_VERSION, 8);
    header.writeUInt32LE(HISTORY_INDEX_EVENT_STRIDE, 12);
    header.writeBigUInt64LE(BigInt(epoch), 16);
    return header;
  }

  private historyIndexRecord(checkpoint: HistoryCheckpoint): Buffer {
    const record = Buffer.alloc(HISTORY_INDEX_RECORD_BYTES);
    record.writeBigUInt64LE(BigInt(checkpoint.seq), 0);
    record.writeBigUInt64LE(BigInt(checkpoint.offset), 8);
    return record;
  }

  private writeAll(fd: number, contents: Buffer): void {
    let offset = 0;
    while (offset < contents.length) {
      const written = writeSync(fd, contents, offset, contents.length - offset);
      if (written === 0) throw new Error("could not make progress writing session history index");
      offset += written;
    }
  }

  private publishHistoryIndex(id: string, tmp: string, syncDirectory = true): void {
    const p = this.historyIndexPath(id);
    renameSync(tmp, p);
    this.checkpointCache.delete(id);
    this.historyIndexInfoCache.delete(id);
    if (syncDirectory) this.fsyncDirectory(this.dir(id));
  }

  private writeHistoryIndex(
    id: string,
    epoch: number,
    checkpoints: Iterable<HistoryCheckpoint>,
    syncDirectory = true,
  ): void {
    const p = this.historyIndexPath(id);
    const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(tmp, "wx");
      this.writeAll(fd, this.historyIndexHeader(epoch));
      for (const checkpoint of checkpoints) this.writeAll(fd, this.historyIndexRecord(checkpoint));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      this.publishHistoryIndex(id, tmp, syncDirectory);
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(tmp, { force: true });
    }
  }

  private checkpointFromBuffer(record: Buffer): HistoryCheckpoint | null {
    const seq = record.readBigUInt64LE(0);
    const offset = record.readBigUInt64LE(8);
    if (seq > BigInt(Number.MAX_SAFE_INTEGER) || offset > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const checkpoint = { seq: Number(seq), offset: Number(offset) };
    return checkpoint.seq > 0 && checkpoint.offset >= 0 ? checkpoint : null;
  }

  private readCheckpoint(id: string, index: number): HistoryCheckpoint | null {
    const fd = openSync(this.historyIndexPath(id), "r");
    try {
      const record = Buffer.alloc(HISTORY_INDEX_RECORD_BYTES);
      const read = readSync(
        fd,
        record,
        0,
        record.length,
        HISTORY_INDEX_HEADER_BYTES + index * HISTORY_INDEX_RECORD_BYTES,
      );
      return read === record.length ? this.checkpointFromBuffer(record) : null;
    } finally {
      closeSync(fd);
    }
  }

  /** O(1) structural metadata read. Checkpoints relevant to a seek are validated locally against
   * authoritative NDJSON; whole-prefix validation is reserved for rebuilding an invalid index. */
  private readHistoryIndexInfo(id: string, epoch: number): HistoryIndexInfo | null {
    try {
      const p = this.historyIndexPath(id);
      const indexKey = this.statKey(p);
      if (indexKey == null) return null;
      const cached = this.lruGet(this.historyIndexInfoCache, id);
      if (cached && cached.epoch === epoch && cached.indexKey === indexKey) return cached.info;
      const size = statSync(p).size;
      if (
        size < HISTORY_INDEX_HEADER_BYTES ||
        (size - HISTORY_INDEX_HEADER_BYTES) % HISTORY_INDEX_RECORD_BYTES !== 0
      ) return null;
      const indexFd = openSync(p, "r");
      try {
        const header = Buffer.alloc(HISTORY_INDEX_HEADER_BYTES);
        if (readSync(indexFd, header, 0, header.length, 0) !== header.length) return null;
        if (!header.subarray(0, HISTORY_INDEX_MAGIC.length).equals(HISTORY_INDEX_MAGIC)) return null;
        if (header.readUInt32LE(8) !== HISTORY_INDEX_VERSION) return null;
        if (header.readUInt32LE(12) !== HISTORY_INDEX_EVENT_STRIDE) return null;
        const headerEpoch = header.readBigUInt64LE(16);
        if (headerEpoch > BigInt(Number.MAX_SAFE_INTEGER) || Number(headerEpoch) !== epoch) return null;

        const count = (size - HISTORY_INDEX_HEADER_BYTES) / HISTORY_INDEX_RECORD_BYTES;
        const last = count ? this.readCheckpoint(id, count - 1) : null;
        if (count && !last) return null;
        if (this.statKey(p) !== indexKey) return null;
        const info = { count, last };
        this.setHistoryIndexInfoCache(id, { epoch, indexKey, info });
        return info;
      } finally {
        closeSync(indexFd);
      }
    } catch {
      return null;
    }
  }

  private parseStoredEvent(line: Buffer): StoredEvent {
    let event: StoredEvent;
    try {
      event = JSON.parse(HISTORY_UTF8_DECODER.decode(line)) as StoredEvent;
    } catch {
      throw new HistoryStoreError("history_corrupt", "session history contains invalid UTF-8 or malformed JSON");
    }
    if (
      !Number.isSafeInteger(event.seq) || event.seq <= 0 ||
      !Number.isFinite(event.ts) || event.payload == null || typeof event.payload !== "object"
    ) {
      throw new HistoryStoreError("history_corrupt", "session history contains an invalid event record");
    }
    return event;
  }

  /** Stream complete NDJSON lines with a hard carry ceiling. At most one bounded record plus one
   * 64 KiB read chunk is retained; an attacker-controlled missing newline cannot grow memory with
   * file size. Returning false stops after the current complete line. A `pinned` layout is scanned as
   * captured instead of the current one, so a concurrent manifest switch cannot pull other sources in. */
  private scanHistoryLines(
    id: string,
    startOffset: number,
    endOffset: number,
    visit: (line: Buffer, offset: number) => boolean | void,
    pinned?: HistoryLayout,
  ): { completeBytes: number; trailingBytes: number; stopped: boolean } {
    this.historyScanObserver?.(startOffset, endOffset);
    const layout = pinned ?? this.historyLayout(id);
    if (
      !Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) ||
      startOffset < 0 || endOffset < startOffset || endOffset > layout.totalBytes
    ) {
      throw new HistoryStoreError("history_corrupt", "session history scan range is invalid");
    }
    let lineOffset = startOffset;
    let lineBytes = 0;
    let parts: Buffer[] = [];
    let completeBytes = startOffset;
    for (const source of layout.sources) {
      const sourceEnd = source.virtualStart + source.bytes;
      const logicalStart = Math.max(startOffset, source.virtualStart);
      const logicalEnd = Math.min(endOffset, sourceEnd);
      if (logicalStart >= logicalEnd) continue;
      this.verifyHistorySource(source);
      const fd = openSync(source.path, "r");
      let logicalPosition = logicalStart;
      let filePosition = logicalStart - source.virtualStart;
      try {
        while (logicalPosition < logicalEnd) {
          const wanted = Math.min(HISTORY_SCAN_CHUNK_BYTES, logicalEnd - logicalPosition);
          const chunk = Buffer.alloc(wanted);
          const read = readSync(fd, chunk, 0, wanted, filePosition);
          if (read === 0) break;
          const actual = read === wanted ? chunk : chunk.subarray(0, read);
          let cursor = 0;
          while (cursor < actual.length) {
            const newline = actual.indexOf(0x0a, cursor);
            const segmentEnd = newline < 0 ? actual.length : newline;
            const segment = actual.subarray(cursor, segmentEnd);
            lineBytes += segment.length;
            if (lineBytes > HISTORY_PAGE_EVENT_BUDGET) {
              throw new HistoryStoreError(
                "history_event_too_large",
                `history record at byte ${lineOffset} exceeds the ${HISTORY_PAGE_MAX_BYTES} byte page budget`,
              );
            }
            if (segment.length) parts.push(Buffer.from(segment));
            if (newline < 0) break;
            if (lineBytes === 0) {
              throw new HistoryStoreError("history_corrupt", "session history contains an empty record");
            }
            const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts, lineBytes);
            completeBytes = logicalPosition + newline + 1;
            if (visit(line, lineOffset) === false) {
              return { completeBytes, trailingBytes: 0, stopped: true };
            }
            parts = [];
            lineBytes = 0;
            lineOffset = completeBytes;
            cursor = newline + 1;
          }
          logicalPosition += read;
          filePosition += read;
        }
      } finally {
        closeSync(fd);
      }
    }
    return { completeBytes, trailingBytes: lineBytes, stopped: false };
  }

  /** Stream a captured prefix of the log, validating every complete record and its contiguous seq. */
  private scanHistoryPrefix(
    id: string,
    fileBytes: number,
    visit: (event: StoredEvent, offset: number, lineBytes: number) => void,
  ): { tailSeq: number; tailOffset: number; completeBytes: number } {
    const prunedThrough = this.historyRetention(id)?.throughSeq ?? 0;
    let expectedSeq = 1;
    let tailOffset = 0;
    const scanned = this.scanHistoryLines(id, 0, fileBytes, (line, offset) => {
      const event = this.parseStoredEvent(line);
      if (!historySequenceFollows(expectedSeq, event.seq, prunedThrough)) {
        throw new HistoryStoreError(
          "history_corrupt",
          `session history sequence is not contiguous at ${event.seq} (expected ${expectedSeq}). ${HISTORY_GAP_ACTION}`,
        );
      }
      tailOffset = offset;
      visit(event, offset, line.length);
      expectedSeq = event.seq + 1;
    });
    return { tailSeq: Math.max(prunedThrough, expectedSeq - 1), tailOffset, completeBytes: scanned.completeBytes };
  }

  /** Find a frozen high-water's byte boundary without consulting any later record. Used when the
   * derived index is unavailable or invalid; authoritative corruption inside the prefix still
   * fails closed, while an append beyond `throughSeq` cannot poison an existing page chain. */
  private scanHistoryThrough(id: string, fileBytes: number, throughSeq: number): number {
    const prunedThrough = this.historyRetention(id)?.throughSeq ?? 0;
    if (throughSeq === 0) return 0;
    let expectedSeq = 1;
    let reachedThrough = false;
    let gapBoundary: number | undefined;
    const scanned = this.scanHistoryLines(id, 0, fileBytes, (line, offset) => {
      const event = this.parseStoredEvent(line);
      if (event.seq > throughSeq && expectedSeq <= throughSeq && throughSeq <= prunedThrough) {
        gapBoundary = offset;
        return false;
      }
      if (!historySequenceFollows(expectedSeq, event.seq, prunedThrough) || event.seq > throughSeq) {
        throw new HistoryStoreError(
          "history_corrupt",
          `session history sequence is not contiguous at ${event.seq} (expected ${expectedSeq}). ${HISTORY_GAP_ACTION}`,
        );
      }
      expectedSeq = event.seq + 1;
      if (event.seq === throughSeq) {
        reachedThrough = true;
        return false;
      }
    });
    if (gapBoundary !== undefined) return gapBoundary;
    if (!reachedThrough && !scanned.stopped && throughSeq <= prunedThrough && expectedSeq <= throughSeq) return scanned.completeBytes;
    if (!reachedThrough) {
      throw new HistoryStoreError("history_cursor_invalid", "history cursor is beyond the durable tail");
    }
    return scanned.completeBytes;
  }

  private rebuildHistoryIndex(id: string, epoch: number): HistoryTail {
    const initialSize = this.historyLayout(id, epoch).totalBytes;
    const p = this.historyIndexPath(id);
    const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    let prior: HistoryCheckpoint | null = null;
    let turnStartSeq = 0;
    try {
      fd = openSync(tmp, "wx");
      this.writeAll(fd, this.historyIndexHeader(epoch));
      const scanned = this.scanHistoryPrefix(id, initialSize, (event, offset) => {
        if (event.payload.kind === "user_message" && event.payload.deliveryIntent !== "steer" &&
            event.payload.commandInvocation === undefined) turnStartSeq = event.seq;
        if (
          !prior ||
          event.seq - prior.seq >= HISTORY_INDEX_EVENT_STRIDE ||
          offset - prior.offset >= HISTORY_INDEX_BYTE_STRIDE
        ) {
          prior = { seq: event.seq, offset };
          this.writeAll(fd!, this.historyIndexRecord(prior));
        }
      });
      const current = this.readDiskMeta(id);
      if (!current || (current.logEpoch ?? 0) !== epoch) {
        throw new HistoryStoreError("history_epoch_changed", "session history was reset while rebuilding its index");
      }
      const finalSize = this.historyLayout(id, epoch).totalBytes;
      if (finalSize < initialSize) {
        throw new HistoryStoreError("history_epoch_changed", "session history changed while rebuilding its index");
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      this.publishHistoryIndex(id, tmp);
      this.patchMetaLazy(id, { historyTurnAnchor: { logEpoch: epoch, seq: turnStartSeq,
        throughSeq: scanned.tailSeq } });
      return {
        seq: scanned.tailSeq,
        completeBytes: scanned.completeBytes,
        fileBytes: finalSize,
        lineOffset: scanned.tailOffset,
      };
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(tmp, { force: true });
    }
  }

  /** Locate the last complete event without reading the whole log. An incomplete non-newline suffix
   * is ignored by readers and truncated by the next append under the session lock. */
  private historyTail(id: string, allowOversizedTornRepair = false): HistoryTail {
    const layout = this.historyLayout(id);
    const fileBytes = layout.totalBytes;
    if (fileBytes === 0) return { seq: layout.manifest?.retention?.throughSeq ?? 0, completeBytes: 0, fileBytes: 0, lineOffset: 0 };
    const activeFd = openSync(layout.active.path, "r");
    let activeCompleteBytes = layout.active.bytes;
    try {
      if (layout.active.bytes > 0) {
        const one = Buffer.alloc(1);
        readSync(activeFd, one, 0, 1, layout.active.bytes - 1);
        if (one[0] !== 0x0a) {
          activeCompleteBytes = 0;
          let end = layout.active.bytes;
          while (end > 0 && activeCompleteBytes === 0) {
            const start = Math.max(0, end - HISTORY_SCAN_CHUNK_BYTES);
            const chunk = Buffer.alloc(end - start);
            readSync(activeFd, chunk, 0, chunk.length, start);
            const newline = chunk.lastIndexOf(0x0a);
            if (newline >= 0) activeCompleteBytes = start + newline + 1;
            end = start;
          }
        }
      }
    } finally {
      closeSync(activeFd);
    }
    const tornBytes = layout.active.bytes - activeCompleteBytes;
    if (tornBytes > HISTORY_PAGE_EVENT_BUDGET && !allowOversizedTornRepair) {
      throw new HistoryStoreError(
        "history_event_too_large",
        `torn history suffix exceeds the ${HISTORY_PAGE_MAX_BYTES} byte page budget`,
      );
    }

    let tailSource = layout.active;
    let tailCompleteLocal = activeCompleteBytes;
    if (tailCompleteLocal === 0 && layout.manifest?.segments.length) {
      const lastSegment = layout.sources[layout.sources.length - 2];
      if (!lastSegment?.segment) throw new HistoryStoreError("history_corrupt", "session history manifest tail is invalid");
      tailSource = lastSegment;
      tailCompleteLocal = lastSegment.bytes;
    }
    if (tailCompleteLocal === 0) {
      return { seq: layout.manifest?.retention?.throughSeq ?? 0, completeBytes: 0, fileBytes, lineOffset: 0 };
    }

    const fd = openSync(tailSource.path, "r");
    try {
      this.verifyHistorySource(tailSource);
      let lineStart = 0;
      let end = tailCompleteLocal - 1; // skip the terminating newline
      while (end > 0 && lineStart === 0) {
          const start = Math.max(0, end - HISTORY_SCAN_CHUNK_BYTES);
          const chunk = Buffer.alloc(end - start);
          readSync(fd, chunk, 0, chunk.length, start);
          const newline = chunk.lastIndexOf(0x0a);
          if (newline >= 0) lineStart = start + newline + 1;
          end = start;
        }
      const tailLineBytes = tailCompleteLocal - 1 - lineStart;
      if (tailLineBytes > HISTORY_PAGE_EVENT_BUDGET) {
        throw new HistoryStoreError(
          "history_event_too_large",
          `history tail event exceeds the ${HISTORY_PAGE_MAX_BYTES} byte page budget`,
        );
      }
      const line = Buffer.alloc(tailLineBytes);
      readSync(fd, line, 0, line.length, lineStart);
      if (line.length === 0) {
        throw new HistoryStoreError("history_corrupt", "session history contains an empty tail record");
      }
      const event = this.parseStoredEvent(line);
      if (tailSource.segment && event.seq !== tailSource.segment.lastSeq) {
        throw new HistoryStoreError("history_corrupt", "session history segment sequence metadata is invalid");
      }
      return {
        seq: Math.max(event.seq, layout.manifest?.retention?.throughSeq ?? 0),
        completeBytes: layout.coldBytes + activeCompleteBytes,
        fileBytes,
        lineOffset: tailSource.virtualStart + lineStart,
      };
    } finally {
      closeSync(fd);
    }
  }

  private ensureHistoryIndex(id: string, epoch: number, suppliedTail?: HistoryTail, deriveTurnAnchor = false): HistoryTail {
    let tail = suppliedTail ?? this.historyTail(id);
    let info = this.readHistoryIndexInfo(id, epoch);
    // Upgrade maintenance derives the semantic anchor alongside the existing full index rebuild.
    // Reader requests explicitly bypass this maintenance path and return unavailable until ready.
    const anchor = this.readMeta(id)?.historyTurnAnchor;
    const stale = !info || (deriveTurnAnchor && (!anchor || anchor.logEpoch !== epoch)) ||
      (tail.completeBytes === 0 ? info.count !== 0 : info.count === 0) ||
      Boolean(info?.last && (
        info.last.seq > tail.seq ||
        info.last.offset >= tail.completeBytes ||
        (tail.seq > info.last.seq && (
          (info.last.seq > (this.historyRetention(id)?.throughSeq ?? 0) && tail.seq - info.last.seq >= HISTORY_INDEX_EVENT_STRIDE) ||
          tail.lineOffset - info.last.offset >= HISTORY_INDEX_BYTE_STRIDE
        ))
      ));
    if (stale) {
      tail = this.rebuildHistoryIndex(id, epoch);
      info = this.readHistoryIndexInfo(id, epoch);
      if (!info) throw new HistoryStoreError("history_corrupt", "session history index could not be rebuilt");
    }
    return tail;
  }

  private appendHistoryCheckpoint(id: string, epoch: number, checkpoint: HistoryCheckpoint): void {
    let cached = this.lruGet(this.checkpointCache, id);
    if (!cached || cached.epoch !== epoch) {
      let info = this.readHistoryIndexInfo(id, epoch);
      if (!info) {
        this.rebuildHistoryIndex(id, epoch);
        info = this.readHistoryIndexInfo(id, epoch);
      }
      if (!info) return;
      cached = { epoch, last: info.last };
      this.setCheckpointCache(id, cached);
    }
    const prior = cached.last;
    if (
      prior &&
      checkpoint.seq - prior.seq < HISTORY_INDEX_EVENT_STRIDE &&
      checkpoint.offset - prior.offset < HISTORY_INDEX_BYTE_STRIDE
    ) return;
    appendFileSync(this.historyIndexPath(id), this.historyIndexRecord(checkpoint));
    cached.last = checkpoint;
    this.historyIndexInfoCache.delete(id);
  }

  private findHistoryCheckpoint(
    id: string,
    afterSeq: number,
    count: number,
  ): { checkpoint: HistoryCheckpoint; index: number } | null {
    if (count === 0) return null;
    const target = afterSeq + 1;
    let low = 0;
    let high = count - 1;
    let found: { checkpoint: HistoryCheckpoint; index: number } | null = null;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const checkpoint = this.readCheckpoint(id, mid);
      if (!checkpoint) throw new HistoryStoreError("history_corrupt", "session history index is truncated");
      if (checkpoint.seq <= target) {
        found = { checkpoint, index: mid };
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found;
  }

  /** Validate only the checkpoint interval selected by a binary seek. */
  private validateHistoryCheckpoint(id: string, index: number, fileBytes: number): boolean {
    const prunedThrough = this.historyRetention(id)?.throughSeq ?? 0;
    const checkpoint = this.readCheckpoint(id, index);
    if (!checkpoint) return false;
    if (index === 0) {
      if (!historySequenceFollows(1, checkpoint.seq, prunedThrough) || checkpoint.offset !== 0) return false;
      try {
        let matched = false;
        this.scanHistoryLines(id, 0, fileBytes, (line, offset) => {
          matched = offset === 0 && this.parseStoredEvent(line).seq === checkpoint.seq;
          return false;
        });
        return matched;
      } catch {
        return false;
      }
    }
    const prior = this.readCheckpoint(id, index - 1);
    if (!prior || checkpoint.seq <= prior.seq || checkpoint.offset <= prior.offset) return false;
    if (prior.seq > prunedThrough && checkpoint.seq - prior.seq > HISTORY_INDEX_EVENT_STRIDE) return false;
    if (checkpoint.offset - prior.offset < HISTORY_INDEX_BYTE_STRIDE) {
      try {
        let matched = false;
        this.scanHistoryLines(id, checkpoint.offset, fileBytes, (line, offset) => {
          matched = offset === checkpoint.offset && this.parseStoredEvent(line).seq === checkpoint.seq;
          return false;
        });
        return matched;
      } catch {
        return false;
      }
    }
    try {
      let expectedSeq = prior.seq;
      let matched = false;
      this.scanHistoryLines(id, prior.offset, fileBytes, (line, offset) => {
        const event = this.parseStoredEvent(line);
        if (!historySequenceFollows(expectedSeq, event.seq, prunedThrough)) return false;
        if (event.seq === prior.seq && offset !== prior.offset) return false;
        if (event.seq === checkpoint.seq) {
          matched = offset === checkpoint.offset;
          return false;
        }
        if (
          event.seq > checkpoint.seq ||
          (prior.seq > prunedThrough && event.seq - prior.seq >= HISTORY_INDEX_EVENT_STRIDE) ||
          offset - prior.offset >= HISTORY_INDEX_BYTE_STRIDE
        ) return false;
        expectedSeq = event.seq + 1;
      });
      return matched;
    } catch {
      return false;
    }
  }

  /** Scan at most the selected checkpoint interval to an exact frozen/current high-water. */
  private scanCheckpointThrough(
    id: string,
    checkpoint: HistoryCheckpoint,
    throughSeq: number,
    fileBytes: number,
  ): { ok: true; completeBytes: number } | { ok: false; endedEarly: boolean } {
    const prunedThrough = this.historyRetention(id)?.throughSeq ?? 0;
    let expectedSeq = checkpoint.seq;
    let reached = false;
    let invalidIndex = false;
    let gapBoundary: number | undefined;
    const scanned = this.scanHistoryLines(id, checkpoint.offset, fileBytes, (line, offset) => {
      const event = this.parseStoredEvent(line);
      if (event.seq > throughSeq && expectedSeq <= throughSeq && throughSeq <= prunedThrough) {
        gapBoundary = offset;
        return false;
      }
      if (!historySequenceFollows(expectedSeq, event.seq, prunedThrough)) {
        throw new HistoryStoreError(
          "history_corrupt",
          `session history sequence is not contiguous at ${event.seq} (expected ${expectedSeq}). ${HISTORY_GAP_ACTION}`,
        );
      }
      if (event.seq === checkpoint.seq && offset !== checkpoint.offset) {
        invalidIndex = true;
        return false;
      }
      if (
        event.seq > checkpoint.seq &&
        ((checkpoint.seq > prunedThrough && event.seq - checkpoint.seq >= HISTORY_INDEX_EVENT_STRIDE) ||
          offset - checkpoint.offset >= HISTORY_INDEX_BYTE_STRIDE)
      ) {
        invalidIndex = true;
        return false;
      }
      expectedSeq = event.seq + 1;
      if (event.seq === throughSeq) {
        reached = true;
        return false;
      }
    });
    if (gapBoundary !== undefined) return { ok: true, completeBytes: gapBoundary };
    if (!reached && !scanned.stopped && throughSeq <= prunedThrough && expectedSeq <= throughSeq) {
      return { ok: true, completeBytes: scanned.completeBytes };
    }
    if (invalidIndex) return { ok: false, endedEarly: false };
    if (!reached) return { ok: false, endedEarly: true };
    return { ok: true, completeBytes: scanned.completeBytes };
  }

  /** Memory-only check for sessions eligible for automatic resume or background continuation
   * after restart (any non-terminal session, or a non-stopped session with orphaned work or a
   * queued background continuation, matching SessionManager startup recovery) (#5219). */
  isPreferencePriorityCached(id: string): boolean {
    const pending = this.pending.get(id);
    const meta = this.cache.get(id)?.meta;
    const status = pending?.delta.status ?? meta?.status;
    if (!status || status === "stopped") return false;
    if (status !== "completed" && status !== "failed") return true;
    const orphaned = pending && "orphanedWork" in pending.delta ? pending.delta.orphanedWork : meta?.orphanedWork;
    if (orphaned) return true;
    const backgroundWorkState = pending && "backgroundWorkState" in pending.delta
      ? pending.delta.backgroundWorkState
      : meta?.backgroundWorkState;
    if (backgroundWorkState !== undefined) return true;
    const pendingTaskIds = pending?.delta.pendingBackgroundTaskIds ?? meta?.pendingBackgroundTaskIds;
    if (pendingTaskIds && pendingTaskIds.length > 0) return true;
    const jobs = pending?.delta.backgroundJobs ?? meta?.backgroundJobs;
    return Boolean(jobs?.some((job) =>
      job.continuationQueuedAt && !job.continuationSubmittedAt &&
      !job.assistantResultPersistedAt && !job.continuationRetryExhaustedAt &&
      job.continuationLaunchHeldAt === undefined,
    ));
  }

  /** Memory-only check for non-stopped Claude sessions with an established conversation that may
   * still be discovered for orphan recovery on startup (native or WSL) (#5219). */
  isRecoverableClaudeCached(id: string): boolean {
    const pending = this.pending.get(id);
    const meta = this.cache.get(id)?.meta;
    const status = pending?.delta.status ?? meta?.status;
    if (!status || status === "stopped") return false;
    return meta?.driver === "claude-code" && Boolean(pending?.delta.agentSessionId ?? meta.agentSessionId);
  }

  /** Memory-only check for whether `update` changes a preference field that is still pending in
   * `pending` or in flight in `backgroundFlushes`, identifying a live settings save that
   * superseded an earlier replay write (#5219). */
  wouldOverwritePendingPreference(
    id: string,
    update: {
      artifactUploads?: SessionMeta["artifactUploads"];
      agentQuestions?: SessionMeta["agentQuestions"];
      projectMemory?: SessionMeta["projectMemory"];
    },
  ): boolean {
    const pending = this.pending.get(id)?.durableDelta;
    const inFlight = this.backgroundFlushPreferences.get(id);
    if (!pending && !inFlight) return false;
    const currentArtifactUploads = pending?.artifactUploads ?? inFlight?.artifactUploads;
    if (
      update.artifactUploads !== undefined &&
      currentArtifactUploads !== undefined &&
      currentArtifactUploads !== update.artifactUploads
    ) {
      return true;
    }
    const currentAgentQuestions = pending?.agentQuestions ?? inFlight?.agentQuestions;
    if (
      update.agentQuestions !== undefined &&
      currentAgentQuestions !== undefined &&
      currentAgentQuestions !== update.agentQuestions
    ) {
      return true;
    }
    const currentProjectMemory = pending?.projectMemory ?? inFlight?.projectMemory;
    if (
      update.projectMemory !== undefined &&
      currentProjectMemory !== undefined &&
      JSON.stringify(currentProjectMemory) !== JSON.stringify(update.projectMemory)
    ) {
      return true;
    }
    return false;
  }

  /** Record a noisy-key delta and schedule its coalesced flush. */
  private patchMetaLazy(id: string, delta: Partial<SessionMeta>): void {
    const epoch = this.readDiskMeta(id)?.logEpoch ?? 0;
    const prev = this.pending.get(id);
    const continued = prev && prev.epoch === epoch ? prev : undefined;
    const durableDelta = prev?.durableDelta ? { ...prev.durableDelta } : undefined;
    const cur = continued ? continued.delta : (durableDelta ?? {});
    const merged: Partial<SessionMeta> = { ...cur, ...delta };
    if (cur.seq != null || delta.seq != null) merged.seq = Math.max(cur.seq ?? 0, delta.seq ?? 0);
    this.pending.set(id, {
      delta: merged,
      ...(durableDelta ? { durableDelta } : {}),
      syncEvents: true,
      epoch,
      batch: continued?.batch ?? {},
    });
    this.armFlushTimer(id);
  }

  /** Record an epoch-independent preference delta and persist it off the event loop via the
   * bounded background flush queue (#5219). Same-tick updates for one session coalesce before
   * the first background write begins. */
  private patchMetaPreferences(
    id: string,
    delta: Partial<SessionMeta>,
    preferences: Partial<SessionMeta>,
    priority?: "high" | "medium",
  ): void {
    const epoch = this.readDiskMeta(id)?.logEpoch ?? 0;
    const prev = this.pending.get(id);
    const continued = prev && prev.epoch === epoch ? prev : undefined;
    const durableDelta: Partial<SessionMeta> = { ...(prev?.durableDelta ?? {}), ...preferences };
    const overwrotePreference = this.wouldOverwritePendingPreference(id, preferences);
    const preferencePriority: "high" | "medium" | undefined =
      overwrotePreference || priority === "high" || prev?.preferencePriority === "high"
        ? "high"
        : (priority === "medium" || prev?.preferencePriority === "medium" ? "medium" : undefined);
    const cur = continued ? continued.delta : durableDelta;
    const merged: Partial<SessionMeta> = { ...cur, ...delta };
    if (cur.seq != null || delta.seq != null) merged.seq = Math.max(cur.seq ?? 0, delta.seq ?? 0);
    this.pending.set(id, {
      delta: merged,
      durableDelta,
      syncEvents: continued?.syncEvents ?? false,
      ...(preferencePriority ? { preferencePriority } : {}),
      epoch,
      batch: continued?.batch ?? {},
    });
    const timer = this.flushTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(id);
    }
    this.enqueueBackgroundFlush(id);
  }

  private armFlushTimer(id: string): void {
    if (this.flushTimers.has(id)) return;
    const t = setTimeout(() => {
      this.flushTimers.delete(id);
      this.startBackgroundFlush(id);
    }, META_FLUSH_MS);
    t.unref?.();
    this.flushTimers.set(id, t);
  }

  private enqueueBackgroundFlush(id: string): void {
    if (!this.pending.has(id)) return;
    this.backgroundFlushQueue.add(id);
    this.scheduleBackgroundDrain();
  }

  private scheduleBackgroundDrain(): void {
    if (this.backgroundDrainTimer || this.backgroundFlushQueue.size === 0) return;
    if (this.backgroundFlushes.size >= MAX_CONCURRENT_BACKGROUND_FLUSHES) return;
    this.backgroundDrainTimer = setImmediate(() => {
      this.backgroundDrainTimer = null;
      this.drainBackgroundFlushes();
    });
    this.backgroundDrainTimer.unref?.();
  }

  private drainBackgroundFlushes(): void {
    while (
      this.backgroundFlushes.size < MAX_CONCURRENT_BACKGROUND_FLUSHES &&
      this.backgroundFlushQueue.size > 0
    ) {
      const nextId = this.backgroundFlushQueue.values().next().value;
      if (nextId === undefined) break;
      this.backgroundFlushQueue.delete(nextId);
      if (!this.pending.has(nextId)) continue;
      if (this.backgroundFlushes.has(nextId)) continue;
      this.launchBackgroundFlush(nextId);
    }
  }

  /** The debounced flush runs at most once at a time per session, bounded across sessions so
   * large bursts never saturate file descriptors or the libuv pool. A timer that fires while one
   * is in flight re-arms, so its deltas stay pending for the next pass. */
  private startBackgroundFlush(id: string): void {
    if (this.backgroundFlushes.has(id)) {
      this.armFlushTimer(id);
      return;
    }
    if (this.backgroundFlushes.size >= MAX_CONCURRENT_BACKGROUND_FLUSHES) {
      this.backgroundFlushQueue.add(id);
      return;
    }
    this.backgroundFlushQueue.delete(id);
    this.launchBackgroundFlush(id);
  }

  private isPreferenceOnlyPending(id: string): boolean {
    if (this.dirtyEventLogGen.has(id)) return false;
    const entry = this.pending.get(id);
    if (!entry) return false;
    return !entry.syncEvents && Object.keys(entry.delta).every((k) => PREFERENCE_META_KEYS.has(k) || k === "updatedAt");
  }

  private launchBackgroundFlush(id: string): void {
    const entry = this.pending.get(id);
    if (this.isPreferenceOnlyPending(id)) this.backgroundFlushPreferenceOnly.add(id);
    else this.backgroundFlushPreferenceOnly.delete(id);
    if (entry?.preferencePriority) this.backgroundFlushPreferencePriority.set(id, entry.preferencePriority);
    else this.backgroundFlushPreferencePriority.delete(id);
    if (entry?.durableDelta) this.backgroundFlushPreferences.set(id, { ...entry.durableDelta });
    else this.backgroundFlushPreferences.delete(id);
    const finish = (): void => {
      this.backgroundFlushes.delete(id);
      this.backgroundFlushPreferenceOnly.delete(id);
      this.backgroundFlushPreferencePriority.delete(id);
      this.backgroundFlushPreferences.delete(id);
      // Preference updates that arrived while this write was in flight have no debounce timer;
      // re-queue them so the newer snapshot still lands on disk.
      if (this.pending.has(id) && !this.flushTimers.has(id)) {
        this.backgroundFlushQueue.add(id);
      }
      this.evictOverLimitCaches();
      this.scheduleBackgroundDrain();
    };
    const run = this.flushInBackground(id).then(
      () => { finish(); },
      () => new Promise<void>((resolve) => {
        // Any I/O failure retries synchronously in its own task. A persistent one then throws out of
        // a timer-like task, exactly as the synchronous debounced flush did, rather than being
        // swallowed as a promise rejection.
        setImmediate(() => {
          try {
            this.flush(id);
          } finally {
            finish();
            resolve();
          }
        });
      }),
    );
    this.backgroundFlushes.set(id, run);
  }

  /**
   * The debounced flush with every fsync and the temp write on the libuv pool (#2833). The deltas
   * are snapshotted before the event log's fsync starts, so the metadata never names a seq whose
   * event line the fsync did not cover, which is the ordering the synchronous flush gives. The
   * rename publishes only if meta.json is still the exact file the merge read and the snapshot's
   * batch is still the pending one, checked without yielding. An explicit flush(), a critical patch,
   * or a reset that lands meanwhile has already made the batch durable or dropped it. Later deltas
   * then start a new batch, and republishing the older snapshot over them would roll back fields such
   * as usage totals, so it is abandoned. A peer process's write is merged again.
   */
  private async flushInBackground(id: string): Promise<void> {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.syncEvents) {
      const dirtyGen = this.dirtyEventLogGen.get(id);
      const events = this.flushTarget(id, entry.epoch);
      if (!events && dirtyGen !== undefined) throw new Error("Cannot sync pending session history");
      if (events) {
        await this.fsyncFileInBackground(events);
        if (dirtyGen !== undefined && this.dirtyEventLogGen.get(id) === dirtyGen) {
          this.dirtyEventLogGen.delete(id);
        }
      }
    }
    const p = this.metaPath(id);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.pending.get(id)?.batch !== entry.batch) return;
      let next: SessionMeta;
      let identity: string | null;
      try {
        // Taken before the read: a file replaced after it never matches at the rename.
        identity = this.metaFileIdentity(p);
        const disk = this.readDiskMeta(id);
        if (!disk) {
          this.pending.delete(id);
          return;
        }
        const delta = entry.epoch === (disk.logEpoch ?? 0) ? entry.delta : entry.durableDelta;
        if (!delta) {
          this.pending.delete(id);
          return;
        }
        next = this.mergeDelta(disk, delta);
        next.env = {};
      } catch {
        this.pending.delete(id); // removed or reset beyond repair by another process
        return;
      }
      const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
      let renamed = false;
      writerTempsInFlight.add(basename(tmp));
      const serialized = JSON.stringify(next, null, 2);
      try {
        await this.writeSyncedFileInBackground(tmp, serialized);
        if (this.pending.get(id)?.batch !== entry.batch) return; // consumed or dropped meanwhile
        if (this.metaFileIdentity(p) !== identity) continue;
        renameSync(tmp, p);
        renamed = true;
      } finally {
        if (!renamed) rmSync(tmp, { force: true });
        writerTempsInFlight.delete(basename(tmp));
      }
      // Deltas recorded during the write are a superset of this snapshot and stay pending.
      if (this.pending.get(id) === entry) this.pending.delete(id);
      this.setMetaCache(id, next, this.statKey(p) ?? "", Buffer.byteLength(serialized));
      await this.fsyncDirectoryAsync(this.dir(id));
      return;
    }
    // meta.json kept changing under the merge; the deltas stay pending for the next pass.
    if (this.pending.has(id)) this.armFlushTimer(id);
  }

  /** The active file the debounced flush makes durable. The append path keeps its layout current
   * for every event it writes, so the cached path is the file those events went to. */
  private flushTarget(id: string, epoch: number): string | null {
    const cached = this.lruGet(this.historyLayoutCache, id);
    if (cached && cached.epoch === epoch) return cached.layout.active.path;
    try { return this.historyLayout(id).active.path; } catch { return null; }
  }

  private async fsyncFileInBackground(path: string): Promise<void> {
    // Even ENOENT must take the synchronous retry path. Only a fresh read can distinguish
    // a deleted session from a missing active file whose sequence must not be published.
    const handle = await open(path, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
  }

  private async writeSyncedFileInBackground(path: string, contents: string): Promise<void> {
    const handle = await open(path, "w");
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Exact identity of meta.json: every write renames a new inode over it. */
  private metaFileIdentity(p: string): string | null {
    const s = statSync(p, { bigint: true, throwIfNoEntry: false });
    return s ? `${s.ino}:${s.mtimeNs}:${s.size}` : null;
  }

  /** Flush a session's pending deltas by merging into a FRESH disk read — another runner may
   * have written newer critical fields meanwhile (lock-steal recovery, healing); overwriting
   * the whole meta with our stale copy would undo that. Session gone ⇒ deltas are dropped.
   * This stays synchronous: when it returns, the event log and pending metadata are durable, even
   * if a debounced flush is still in flight (that one then finds its deltas gone or meta.json
   * replaced, and does not publish). */
  flush(id: string): void {
    const timer = this.flushTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(id);
    }
    this.backgroundFlushQueue.delete(id);
    const entry = this.pending.get(id);
    // appendFileSync only closes the descriptor; it does not establish a power-loss boundary.
    // Flush the event log before publishing a durable command's `started` receipt. Pure preference
    // patches never wrote events, so skip re-fsyncing the event log only when no unsynced event
    // append is outstanding for this session.
    if (!entry || entry.syncEvents || this.dirtyEventLogGen.has(id)) {
      let events: string | null = null;
      try { events = this.historyLayout(id).active.path; } catch { /* handled by append/read paths */ }
      if (events && existsSync(events)) {
        // Windows rejects fsync on a read-only handle; r+ supplies a flushable handle without
        // truncating or changing the append-only log.
        this.fsyncFile(events);
        this.dirtyEventLogGen.delete(id);
      }
    }
    if (!entry) {
      // A debounced flush may have renamed its meta.json and still be waiting on the directory fsync.
      if (this.backgroundFlushes.has(id) && existsSync(this.dir(id))) this.fsyncDirectory(this.dir(id));
      return;
    }
    try {
      const disk = this.readDiskMeta(id);
      if (!disk) {
        this.pending.delete(id);
        this.evictOverLimitCaches();
        return;
      }
      const delta = entry.epoch === (disk.logEpoch ?? 0) ? entry.delta : entry.durableDelta;
      if (!delta) {
        // Session's log was reset since these log-generation deltas were recorded (a stale
        // pre-reset seq/preview must never be written over the new generation).
        this.pending.delete(id);
        this.evictOverLimitCaches();
        return;
      }
      this.writeMeta(this.mergeDelta(disk, delta));
    } catch {
      // Discarding the delta allows a failure status to persist against the previous
      // durable sequence. The next append must first reconcile the actual log again.
      this.pending.delete(id);
      this.forgetLockedHistoryState(id);
      this.evictOverLimitCaches();
    }
  }

  /** Flush every pending delta to disk now (shutdown path). When `preferenceBudgetMs` is set,
   * all event-dirty / non-preference deltas still flush unconditionally while pure preference-only
   * backlog flushes are time-bounded so a multi-thousand-session reconnect backlog on slow storage
   * never exhausts the service shutdown deadline (#5219). */
  flushAll(options?: { preferenceBudgetMs?: number }): void {
    if (this.backgroundDrainTimer) {
      clearImmediate(this.backgroundDrainTimer);
      this.backgroundDrainTimer = null;
    }
    const ids = new Set([...this.pending.keys(), ...this.backgroundFlushes.keys(), ...this.backgroundFlushQueue]);
    const priorityIds: string[] = [];
    const priorityPreferenceIds: string[] = [];
    const recoverableClaudePreferenceIds: string[] = [];
    const backlogPreferenceIds: string[] = [];
    for (const id of ids) {
      const entry = this.pending.get(id);
      const hasInFlightNonPreference =
        this.backgroundFlushes.has(id) && !this.backgroundFlushPreferenceOnly.has(id);
      const isPreferenceOnly =
        !this.dirtyEventLogGen.has(id) &&
        !hasInFlightNonPreference &&
        (entry
          ? !entry.syncEvents && Object.keys(entry.delta).every((k) => PREFERENCE_META_KEYS.has(k) || k === "updatedAt")
          : this.backgroundFlushPreferenceOnly.has(id));
      if (!isPreferenceOnly) {
        priorityIds.push(id);
        continue;
      }
      const inFlightPriority = this.backgroundFlushPreferencePriority.get(id);
      const isResumableOrLiveUpdate = Boolean(
        entry?.preferencePriority === "high" ||
        inFlightPriority === "high" ||
        this.isPreferencePriorityCached(id),
      );
      if (isResumableOrLiveUpdate) {
        priorityPreferenceIds.push(id);
      } else if (
        entry?.preferencePriority === "medium" ||
        inFlightPriority === "medium" ||
        this.isRecoverableClaudeCached(id)
      ) {
        recoverableClaudePreferenceIds.push(id);
      } else {
        backlogPreferenceIds.push(id);
      }
    }
    for (const id of priorityIds) this.flush(id);
    const budgetMs = options?.preferenceBudgetMs;
    const started = budgetMs !== undefined ? performance.now() : 0;
    for (const id of [...priorityPreferenceIds, ...recoverableClaudePreferenceIds, ...backlogPreferenceIds]) {
      if (budgetMs !== undefined && performance.now() - started >= budgetMs) break;
      this.flush(id);
    }
  }

  patchMeta(
    id: string,
    patch: Partial<SessionMeta>,
    options?: { preferencePriority?: "high" | "medium" },
  ): SessionMeta | null {
    const cur = this.readMeta(id);
    if (!cur) return null;
    let next: SessionMeta = { ...cur, ...patch, sessionId: cur.sessionId, updatedAt: Date.now() };
    if ("pendingBackgroundTaskIds" in patch || "backgroundJobs" in patch) {
      const listed = new Set((next.backgroundJobs ?? []).filter((job) => !job.terminalStatus)
        .flatMap((job) => job.toolUseId ? [job.id, `tool:${job.toolUseId}`] : [job.id]));
      next.unlistedBackgroundTaskStarts = Object.fromEntries(
        [...new Set(next.pendingBackgroundTaskIds ?? [])].filter((taskId) => !listed.has(taskId))
          .map((taskId) => [taskId, cur.unlistedBackgroundTaskStarts && Object.hasOwn(cur.unlistedBackgroundTaskStarts, taskId)
            ? cur.unlistedBackgroundTaskStarts[taskId]! : next.updatedAt]));
      patch = { ...patch, unlistedBackgroundTaskStarts: next.unlistedBackgroundTaskStarts };
    }
    const keys = Object.keys(patch);
    const hasPendingDeltas =
      this.pending.has(id) ||
      this.backgroundFlushQueue.has(id) ||
      this.backgroundFlushes.has(id);
    const unchanged = keys.length > 0 && !hasPendingDeltas && keys.every((key) => {
      const k = key as keyof SessionMeta;
      return isDeepStrictEqual(cur[k], next[k]);
    });
    if (unchanged) {
      return cur;
    }
    if (keys.length > 0 && keys.every((k) => LAZY_META_KEYS.has(k))) {
      this.patchMetaLazy(id, { ...patch, updatedAt: next.updatedAt });
    } else if (keys.length > 0 && keys.every((k) => PREFERENCE_META_KEYS.has(k))) {
      this.patchMetaPreferences(id, { ...patch, updatedAt: next.updatedAt }, patch, options?.preferencePriority);
    } else {
      next = this.writeMeta(next); // folds the pending deltas readMeta overlaid into `cur`
    }
    if (this.metaPatchObserver) {
      try {
        this.metaPatchObserver(next, patch, cur);
      } catch {
        /* A post-patch side effect must never fail the persisted state change. */
      }
    }
    return next;
  }

  private metaPatchObserver?: (meta: SessionMeta, patch: Partial<SessionMeta>, previous: SessionMeta) => void;

  /**
   * One runner-owned post-patch observer. SessionManager uses it to keep launch-local material
   * that mirrors meta (the managed-worktree guard's protections file) in step with every change,
   * including ones made deep inside a worktree operation. `previous` is the meta the patch was
   * applied to, for an observer that must tell a change from a field merely being carried.
   */
  observeMetaPatch(
    observer: (meta: SessionMeta, patch: Partial<SessionMeta>, previous: SessionMeta) => void,
  ): void {
    this.metaPatchObserver = observer;
  }

  /** Append an event (assigning the next seq) and bump meta's seq/updatedAt. Returns the stored
   * event. The seq bump rides the debounced meta flush; callers that need a power-loss boundary
   * must call flush(id) after appending. */
  appendEvent(id: string, payload: SessionEventPayload, ts: number = Date.now()): StoredEvent | null {
    const meta = this.readMeta(id);
    if (!meta) return null;
    const epoch = meta.logEpoch ?? 0;
    let seq: number;
    let offset: number | undefined;
    if (!this.seqReconciled.has(id)) {
      // Reconciliation re-derives the whole layout from disk; nothing cached may outlive it.
      this.historyLayoutCache.delete(id);
      let tail = this.historyTail(id, true);
      if (tail.seq < meta.seq) {
        throw new HistoryStoreError("history_corrupt",
          `session history ends at ${tail.seq} but metadata records ${meta.seq}. ${HISTORY_GAP_ACTION}`);
      }
      if (tail.completeBytes < tail.fileBytes) {
        // A crash can leave an incomplete JSON suffix. Appending onto it would corrupt the next
        // event; only bytes after the final newline are non-events, so remove them before continuing.
        const layout = this.historyLayout(id, epoch);
        if (tail.completeBytes < layout.coldBytes) {
          throw new HistoryStoreError("history_corrupt", "immutable session history has a torn suffix");
        }
        truncateSync(layout.active.path, tail.completeBytes - layout.coldBytes);
        this.fsyncFile(layout.active.path);
        tail = { ...tail, fileBytes: tail.completeBytes };
      }
      try {
        // A durable tail that disagrees with metadata means the previous writer did not publish a
        // complete append state. Rebuilding validates that exceptional authoritative prefix before
        // we mint another sequence. The normal indexed path stays bounded to its final checkpoint
        // interval rather than rescanning healthy history from byte zero on every lock burst.
        tail = tail.seq === meta.seq && (tail.seq === 0 || meta.contiguousHistoryBytes === tail.completeBytes)
          ? this.ensureHistoryIndex(id, epoch, tail)
          : this.rebuildHistoryIndex(id, epoch);
        let info = this.readHistoryIndexInfo(id, epoch);
        if (tail.seq > 0) {
          const lastIndex = (info?.count ?? 0) - 1;
          const checkpointValid = lastIndex >= 0 &&
            this.validateHistoryCheckpoint(id, lastIndex, tail.completeBytes);
          const suffixValid = checkpointValid && info?.last
            ? this.scanCheckpointThrough(id, info.last, tail.seq, tail.completeBytes).ok
            : false;
          if (!suffixValid) {
            tail = this.rebuildHistoryIndex(id, epoch);
            info = this.readHistoryIndexInfo(id, epoch);
          }
        }
        this.setCheckpointCache(id, { epoch, last: info?.last ?? null });
      } catch (error) {
        // The index is derived and must never make a valid authoritative append fail. Structural
        // log errors still fail closed; index I/O is retried by the next paged read.
        if (error instanceof HistoryStoreError) throw error;
        // Even if the index could not be opened, never bypass the legacy gap check.
        this.scanHistoryPrefix(id, tail.completeBytes, () => {});
        this.checkpointCache.delete(id);
      }
      this.seqReconciled.add(id);
      seq = tail.seq + 1;
      offset = tail.completeBytes;
    } else {
      seq = meta.seq + 1;
    }
    const layout = this.appendHistoryLayout(id, epoch);
    if (offset === undefined && meta.contiguousHistoryBytes !== undefined &&
        layout.totalBytes !== meta.contiguousHistoryBytes) {
      // A changed layout within this burst invalidates the fast path as well.
      this.seqReconciled.delete(id);
      return this.appendEvent(id, payload, ts);
    }
    offset ??= layout.totalBytes;
    let ev: StoredEvent = { seq, ts, payload };
    let contiguousHistoryBytes: number;
    try {
      // The reader refuses any record above its page budget, and one refused record makes the
      // whole session unreadable (#4288). Shorten an oversized record's bulky text before it is
      // written, or refuse it outright: nothing is persisted, so the existing history stays
      // readable. The record is serialized once; only an oversized one pays for bounding.
      let line = JSON.stringify(ev);
      if (line.length * 3 > HISTORY_PAGE_EVENT_BUDGET && Buffer.byteLength(line, "utf8") > HISTORY_PAGE_EVENT_BUDGET) {
        const bounded = boundHistoryPayload(payload, HISTORY_PAGE_EVENT_BUDGET,
          (candidate) => JSON.stringify({ seq, ts, payload: candidate }));
        if (!bounded) {
          throw new HistoryStoreError(
            "history_event_too_large",
            `refused to write a ${payload.kind} record larger than the ${HISTORY_PAGE_MAX_BYTES} byte page budget`,
          );
        }
        ev = { seq, ts, payload: bounded };
        line = JSON.stringify(ev);
      }
      contiguousHistoryBytes = offset + Buffer.byteLength(line) + 1;
      appendFileSync(layout.active.path, `${line}\n`);
    } catch (error) {
      // A failed write can leave a torn suffix. Reconcile the tail and layout from disk next time
      // instead of appending after bytes no reader will accept.
      this.historyLayoutCache.delete(id);
      this.seqReconciled.delete(id);
      throw error;
    }
    try {
      this.appendHistoryCheckpoint(id, epoch, { seq, offset });
    } catch {
      this.checkpointCache.delete(id); // a torn/missing derived index rebuilds on demand
    }
    const anchor = this.readMeta(id)?.historyTurnAnchor;
    const semanticPrompt = payload.kind === "user_message" && payload.deliveryIntent !== "steer" &&
      payload.commandInvocation === undefined;
    this.dirtyEventLogGen.set(id, this.nextDirtyEventLogGen++);
    this.patchMetaLazy(id, { seq, contiguousHistoryBytes, updatedAt: ts,
      ...((semanticPrompt || anchor?.logEpoch === epoch) ? { historyTurnAnchor: {
        logEpoch: epoch, seq: semanticPrompt ? seq : anchor!.seq, throughSeq: seq,
      } } : {}),
    });
    return ev;
  }

  /** Offline repair under the runner data-directory lease, on a fresh store. Only insert
   * independently verified records at proven gaps. Never replay them through the driver,
   * adjust usage or rewrite surviving lines. A crash leaves the old or new active file and
   * at worst a missing derived index, which normal reads rebuild. */
  restoreHistoryGap(id: string, copy: {
    sessionId: string; logEpoch: number; activeSha256: string; events: StoredEvent[];
  }): number {
    const meta = this.readDiskMetaRaw(id);
    if (!meta || meta.sessionId !== id || copy.sessionId !== id || (meta.logEpoch ?? 0) !== copy.logEpoch ||
        this.isDeleted(id) || existsSync(this.historyResetPath(id)) || existsSync(this.historyLegacyFencePath(id)) ||
        !Number.isSafeInteger(meta.seq) || meta.seq < 0 || !Array.isArray(copy.events) || !copy.events.length) {
      throw new Error("Invalid recovery scope or pending history transition");
    }
    const layout = this.historyLayout(id, copy.logEpoch);
    const active = layout.active.path;
    if (this.hashFile(active) !== copy.activeSha256) throw new Error("Damaged history has changed");
    const pruned = layout.manifest?.retention?.throughSeq ?? 0;
    const tmp = `${active}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      const out = openSync(tmp, "wx", 0o600);
      fd = out;
      let next = 1;
      let inserted = 0;
      const newline = Buffer.from("\n");
      const fill = (until: number) => {
        next = Math.max(next, pruned + 1);
        while (next < until) {
          const event = copy.events[inserted++];
          if (!event || event.seq !== next || typeof event.payload?.kind !== "string") {
            throw new Error(`Expected verified event ${next}`);
          }
          const line = Buffer.from(JSON.stringify(event));
          if (line.length > HISTORY_PAGE_EVENT_BUDGET) throw new Error("Recovery event too large");
          this.parseStoredEvent(line);
          this.writeAll(out, line);
          this.writeAll(out, newline);
          next++;
        }
      };
      const scanned = this.scanHistoryLines(id, 0, layout.totalBytes, (line, offset) => {
        const event = this.parseStoredEvent(line);
        if (offset >= layout.coldBytes) {
          if (event.seq > next && event.seq > pruned) fill(event.seq);
          this.writeAll(out, line);
          this.writeAll(out, newline);
        }
        if (!historySequenceFollows(next, event.seq, pruned)) throw new Error("Conflicting or immutable history");
        next = event.seq + 1;
      }, layout);
      // An interrupted append can leave a prefix of the missing record. Accept only
      // a byte-for-byte match, never discard unexplained bytes during gap recovery.
      if (scanned.trailingBytes) {
        const candidate = copy.events[inserted];
        if (!candidate || scanned.completeBytes < layout.coldBytes) throw new Error("Unverified torn suffix");
        const prefix = Buffer.alloc(scanned.trailingBytes);
        const source = openSync(active, "r");
        try {
          if (readSync(source, prefix, 0, prefix.length, scanned.completeBytes - layout.coldBytes) !== prefix.length ||
              !Buffer.from(JSON.stringify(candidate)).subarray(0, prefix.length).equals(prefix)) {
            throw new Error("Unverified torn suffix");
          }
        } finally { closeSync(source); }
      }
      fill(meta.seq + 1);
      if (inserted !== copy.events.length) throw new Error("Recovery includes events outside the gap");
      fsyncSync(out);
      closeSync(out);
      fd = undefined;
      rmSync(this.historyIndexPath(id), { force: true });
      this.fsyncDirectory(this.dir(id));
      renameSync(tmp, active);
      this.fsyncDirectory(this.dir(id));
      return inserted;
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(tmp, { force: true });
    }
  }

  /** A cursor at or beyond a lost event must not let Claude skip recovery and start billing.
   * Legacy logs can have an interior gap before the checkpoint, beyond the last index stride. */
  usageHistoryTail(id: string): { seq: number } {
    const meta = this.readMeta(id);
    if (!meta) throw new Error("Cannot read durable Claude usage history");
    const tail = this.historyTail(id);
    // Older reprocess operations can leave a checkpoint from the prior log epoch.
    // Only the current metadata sequence is authoritative for gap detection.
    if (tail.seq < meta.seq) {
      throw new HistoryStoreError("history_corrupt", `Claude history ends at ${tail.seq}. ${HISTORY_GAP_ACTION}`);
    }
    if (tail.seq && (meta.contiguousHistoryBytes !== tail.completeBytes || tail.seq !== meta.seq)) {
      this.scanHistoryPrefix(id, tail.completeBytes, () => {});
    }
    return tail;
  }

  /** Highest seq in the ndjson log — public so callers can consult the DURABLE tail (a
   * concurrent writer's appends are visible here before its debounced meta flush lands). */
  logTailSeq(id: string): number {
    const result = this.logTailSeqResult(id);
    return result.ok ? result.seq : 0;
  }

  /** Structured variant for callers that must distinguish an empty log from a failed read. */
  logTailSeqResult(id: string): { ok: true; seq: number } | { ok: false } {
    try {
      this.recoverHistoryReset(id);
      return { ok: true, seq: this.historyTail(id).seq };
    } catch {
      return { ok: false };
    }
  }

  private copyHistoryRange(source: string, start: number, bytes: number, target: string): string {
    const input = openSync(source, "r");
    let output: number | undefined;
    const hash = createHash("sha256");
    try {
      output = openSync(target, "wx");
      const chunk = Buffer.alloc(HISTORY_SCAN_CHUNK_BYTES);
      let copied = 0;
      while (copied < bytes) {
        const wanted = Math.min(chunk.length, bytes - copied);
        const read = readSync(input, chunk, 0, wanted, start + copied);
        if (read === 0) throw new HistoryStoreError("history_corrupt", "session history changed during compaction");
        const contents = read === chunk.length ? chunk : chunk.subarray(0, read);
        this.writeAll(output, contents);
        hash.update(contents);
        copied += read;
      }
      fsyncSync(output);
      closeSync(output);
      output = undefined;
      return hash.digest("hex");
    } finally {
      closeSync(input);
      if (output !== undefined) closeSync(output);
    }
  }

  /** Write and fsync a small control file beside its target without blocking the event loop. */
  private async stageHistoryFile(path: string, token: string, contents: string): Promise<StagedHistoryFile> {
    const tmp = `${path}.${process.pid}.${token}.tmp`;
    try {
      const handle = await open(tmp, "wx");
      try {
        await handle.writeFile(contents);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return { tmp, path, key: this.manifestKeyOf(tmp) };
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** Atomically publish a staged file and make the rename durable. Returns the identity of the exact
   * inode published: rename keeps inode, mtime, and size, so a later stat that differs means another
   * publication replaced this one. */
  private publishHistoryFile(id: string, staged: StagedHistoryFile): string {
    renameSync(staged.tmp, staged.path);
    this.fsyncDirectory(this.dir(id));
    return staged.key;
  }

  /** Once a manifest owns the real active generation, turn the legacy monolithic pathname into a
   * directory fence. A pre-compaction runner then fails its read/append closed instead of forking a
   * second writable history. The retired inode remains for grace-period readers and orphan GC. */
  private recoverLegacyFence(id: string, manifest: HistoryManifest | null): void {
    const marker = this.historyLegacyFencePath(id);
    if (!existsSync(marker)) return;
    let intent: { version: number; activeFile: string; retiredFile: string };
    try {
      intent = JSON.parse(readFileSync(marker, "utf8")) as typeof intent;
    } catch {
      throw new HistoryStoreError("history_corrupt", "session history legacy-fence intent is malformed");
    }
    if (
      intent.version !== HISTORY_LEGACY_FENCE_VERSION ||
      !this.isHistoryFileName(intent.activeFile) || !intent.activeFile.startsWith("events.active.") ||
      basename(intent.retiredFile) !== intent.retiredFile ||
      !/^events\.retired\.[a-zA-Z0-9._-]+\.ndjson$/.test(intent.retiredFile)
    ) throw new HistoryStoreError("history_corrupt", "session history legacy-fence intent is invalid");
    if (!manifest || manifest.activeFile !== intent.activeFile) {
      rmSync(marker, { force: true }); // uncommitted compaction; monolithic history remains authoritative
      this.fsyncDirectory(this.dir(id));
      return;
    }
    const legacy = this.eventsPath(id);
    try {
      const retired = join(this.dir(id), intent.retiredFile);
      if (existsSync(legacy) && !statSync(legacy).isDirectory()) {
        if (existsSync(retired)) rmSync(legacy, { force: true });
        else renameSync(legacy, retired);
      }
      if (!existsSync(legacy)) mkdirSync(legacy);
      if (!statSync(legacy).isDirectory()) return;
      rmSync(marker, { force: true });
      this.fsyncDirectory(this.dir(id));
    } catch {
      // Windows can refuse the rename while an earlier reader holds the file open. Leaving the
      // durable intent preserves that reader and makes the next layout/maintenance retry the fence.
    }
  }

  /** Durable marker is part of the atomic manifest, never inferred from a partial temp file. */
  historyRetention(id: string): RunnerHistoryRetention | undefined {
    return this.readHistoryManifest(id)?.retention;
  }

  private retainedToolPath(id: string, retention: RunnerHistoryRetention): string {
    const path = join(this.dir(id), retention.toolFile);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== retention.toolBytes) {
      throw new HistoryStoreError("history_corrupt", "retained tool-call evidence is damaged");
    }
    return path;
  }

  /** Removed call ids remain accounting evidence without retaining their command/output text. */
  toolCallIds(id: string): string[] {
    const ids = new Set<string>();
    const retention = this.historyRetention(id);
    if (retention) {
      const bytes = readFileSync(this.retainedToolPath(id, retention));
      if (bytes.length !== retention.toolBytes || createHash("sha256").update(bytes).digest("hex") !== retention.toolSha256) {
        throw new HistoryStoreError("history_corrupt", "retained tool-call evidence is damaged");
      }
      for (const line of bytes.toString("utf8").split("\n")) if (line) ids.add(JSON.parse(line) as string);
    }
    for (const event of this.readEvents(id)) if (event.payload.kind === "tool_call") ids.add(event.payload.toolCallId);
    return [...ids];
  }

  /** One asynchronous copy pass. Atomic manifest publication is the sole commit point: before it
   * the complete old generation is readable; after it the complete retained generation is readable.
   * A writer may acquire the free lock throughout copying and always wins over maintenance. */
  private readonly historyTrimJobs = new Map<string, Promise<{ trimmed: boolean; bytesRemoved: number; cleanupComplete?: boolean }>>();

  trimHistory(id: string, request: { logEpoch: number; throughSeq: number }, owner: string,
    inactive: () => boolean = () => true): Promise<{ trimmed: boolean; bytesRemoved: number; cleanupComplete?: boolean }> {
    const key = JSON.stringify([id, request.logEpoch, request.throughSeq]);
    const running = this.historyTrimJobs.get(key);
    if (running) return running;
    // A timed-out CP request can leave its copy running. Never accumulate concurrent copies.
    if (this.historyTrimJobs.size > 0) return Promise.resolve({ trimmed: false, bytesRemoved: 0 });
    this.historyTrimSessions.add(id);
    const job = this.trimHistoryPass(id, request, owner, inactive).finally(() => {
      this.historyTrimJobs.delete(key);
      this.historyTrimSessions.delete(id);
      this.evictOverLimitCaches();
    });
    this.historyTrimJobs.set(key, job);
    return job;
  }

  private async trimHistoryPass(id: string, request: { logEpoch: number; throughSeq: number }, owner: string,
    inactive: () => boolean = () => true): Promise<{ trimmed: boolean; bytesRemoved: number; cleanupComplete?: boolean }> {
    const deferred = { trimmed: false, bytesRemoved: 0 };
    if (!inactive() || !this.acquireFreeLock(id, owner)) return deferred;
    let sourceLayout: HistoryLayout;
    let original: SessionMeta;
    let manifestKey: string | null;
    try {
      // Copying the visible complete records into fsynced new files supplies durability. A bulk
      // synchronous flush of the old file here would stall every live session on this runner.
      const meta = this.readMeta(id);
      if (!meta || !["completed", "failed", "stopped"].includes(meta.status) ||
          (meta.logEpoch ?? 0) !== request.logEpoch || meta.seq !== request.throughSeq || request.throughSeq < 1) return deferred;
      sourceLayout = this.historyLayout(id, request.logEpoch);
      original = meta;
      manifestKey = this.historyManifestKey(id);
      if ((sourceLayout.manifest?.retention?.throughSeq ?? 0) >= request.throughSeq) {
        this.releaseLock(id, owner);
        const cleanup = await this.cleanupRetainedHistory(id);
        return { trimmed: true, ...cleanup };
      }
    } finally { this.releaseLock(id, owner); }
    const layout = sourceLayout!;
    const sourceKeys = new Map(layout.sources.map((source) => [source.path, this.statKey(source.path)]));
    const priorRetention = layout.manifest?.retention;
    const sources = layout.sources.map((source) => ({ path: source.path, bytes: source.bytes,
      ...(source.segment ? { sha256: source.segment.sha256 } : {}) }));
    const token = `retention.${randomUUID()}`;
    const segmentFile = `events.segment.${token}.ndjson`;
    const activeFile = `events.active.${token}.ndjson`;
    const toolFile = `events.retention-tools.${randomUUID()}.ndjson`;
    let outputPath = join(this.dir(id), segmentFile);
    const outputFiles = [segmentFile];
    const segments: HistorySegment[] = [];
    const toolPath = join(this.dir(id), toolFile);
    const staged: StagedHistoryFile[] = [];
    let committed = false;
    let publicationStarted = false;
    this.compactionsInFlight.add(token);
    let output: FileHandle | undefined;
    let tools: FileHandle | undefined;
    let indexOut: FileHandle | undefined;
    const indexFile = `events.index.${token}.idx`;
    const indexTmp = join(this.dir(id), indexFile);
    try {
      const response = new RetentionResponse();
      let lastSeq = 0;
      await scanRetentionSources(sources, HISTORY_PAGE_EVENT_BUDGET, (event) => {
        response.observe(event); lastSeq = event.seq;
      }, priorRetention?.throughSeq);
      if (Math.max(lastSeq, priorRetention?.throughSeq ?? 0) !== request.throughSeq) throw new Error("retention boundary differs from durable history");
      output = await open(outputPath, "wx");
      tools = await open(toolPath, "wx");
      indexOut = await open(indexTmp, "wx");
      await indexOut.writeFile(this.historyIndexHeader(request.logEpoch));
      let checkpoint: HistoryCheckpoint | null = null;
      let turnStartSeq = 0;
      let hash = createHash("sha256");
      const toolHash = createHash("sha256");
      let bytes = 0, toolBytes = 0, firstSeq = 0, keptLastSeq = 0, segmentBytes = 0;
      const finishSegment = async () => {
        await output!.sync(); await output!.close(); output = undefined;
        if (segmentBytes) segments.push({ file: outputFiles.at(-1)!, firstSeq, lastSeq: keptLastSeq,
          bytes: segmentBytes, sha256: hash.digest("hex") });
      };
      if (priorRetention) {
        const prior = await open(this.retainedToolPath(id, priorRetention), "r");
        const priorHash = createHash("sha256");
        try {
          for (let offset = 0; offset < priorRetention.toolBytes;) {
            const buffer = Buffer.alloc(Math.min(64 * 1024, priorRetention.toolBytes - offset));
            const { bytesRead } = await prior.read(buffer, 0, buffer.length, offset);
            if (!bytesRead) throw new Error("retained tool-call evidence was truncated");
            const part = buffer.subarray(0, bytesRead);
            await tools.writeFile(part); priorHash.update(part); toolHash.update(part);
            offset += bytesRead; toolBytes += bytesRead;
            await yieldToEventLoop();
          }
          if (priorHash.digest("hex") !== priorRetention.toolSha256) throw new Error("retained tool-call evidence failed integrity verification");
        } finally { await prior.close(); }
      }
      await scanRetentionSources(sources, HISTORY_PAGE_EVENT_BUDGET, async (event, line) => {
        if (response.keep(event)) {
          if (segmentBytes && segmentBytes + line.length > 1024 * 1024) {
            await finishSegment();
            const file = `events.segment.${token}.${outputFiles.length}.ndjson`;
            outputFiles.push(file); outputPath = join(this.dir(id), file);
            output = await open(outputPath, "wx"); hash = createHash("sha256");
            segmentBytes = 0; firstSeq = 0;
          }
          if (!checkpoint || event.seq - checkpoint.seq >= HISTORY_INDEX_EVENT_STRIDE || bytes - checkpoint.offset >= HISTORY_INDEX_BYTE_STRIDE) {
            checkpoint = { seq: event.seq, offset: bytes };
            await indexOut!.writeFile(this.historyIndexRecord(checkpoint));
          }
          if (event.payload.kind === "user_message" && event.payload.deliveryIntent !== "steer" && event.payload.commandInvocation === undefined) turnStartSeq = event.seq;
          await output!.writeFile(line); hash.update(line); bytes += line.length; segmentBytes += line.length;
          firstSeq ||= event.seq; keptLastSeq = event.seq;
        } else if (event.payload.kind === "tool_call") {
          const line = Buffer.from(JSON.stringify(event.payload.toolCallId) + "\n");
          await tools!.writeFile(line); toolHash.update(line); toolBytes += line.length;
        }
      }, priorRetention?.throughSeq);
      await finishSegment();
      await Promise.all([tools.sync(), indexOut.sync()]);
      await Promise.all([tools.close(), indexOut.close()]); tools = indexOut = undefined;
      const active = await open(join(this.dir(id), activeFile), "wx");
      await active.sync(); await active.close();
      const manifest: HistoryManifest = { version: 2, logEpoch: request.logEpoch, activeFile, indexFile,
        segments,
        retention: { throughSeq: request.throughSeq, prunedAt: Date.now(), toolFile, toolBytes, toolSha256: toolHash.digest("hex") } };
      // Preserve the legacy-writer fence when replacing a monolithic generation.
      if (!layout.manifest) staged.push(await this.stageHistoryFile(this.historyLegacyFencePath(id), token,
        JSON.stringify({ version: HISTORY_LEGACY_FENCE_VERSION, activeFile, retiredFile: `events.retired.${token}.ndjson` })));
      const published = await this.stageHistoryFile(this.historyManifestPath(id), token, JSON.stringify(manifest));
      staged.push(published);
      await this.fsyncDirectoryAsync(this.dir(id));
      const preparedKeys = new Map([...outputFiles, activeFile, toolFile, indexFile].map((file) => [file, this.statKey(join(this.dir(id), file))]));
      if (!inactive() || !this.acquireFreeLock(id, owner)) return deferred;
      try {
        const current = this.readMeta(id);
        if (!current || current.seq !== original!.seq || current.updatedAt !== original!.updatedAt ||
            current.status !== original!.status || (current.logEpoch ?? 0) !== request.logEpoch ||
            this.historyManifestKey(id) !== manifestKey!) return deferred;
        // The source identity and byte count must still match, including an unflushed append.
        if (layout.sources.some((source) => this.statKey(source.path) !== sourceKeys.get(source.path)) ||
            [...preparedKeys].some(([file, key]) => key === null || this.statKey(join(this.dir(id), file)) !== key) ||
            staged.some((file) => !existsSync(file.tmp))) return deferred;
        publicationStarted = true;
        for (const file of staged) this.publishHistoryFile(id, file);
        committed = true;
        this.historyLayoutCache.delete(id);
        this.historyBoundaryCache.delete(id);
        this.eventProjectionIndexes.delete(id);
        this.checkpointCache.delete(id);
        this.historyIndexInfoCache.delete(id);
        this.seqReconciled.delete(id);
        this.patchMeta(id, { historyTurnAnchor: { logEpoch: request.logEpoch, seq: turnStartSeq, throughSeq: request.throughSeq } });
        // The immutable retained segment was just hashed and fsynced by this copy.
        for (const segment of segments) {
          const path = join(this.dir(id), segment.file);
          this.setVerifiedHistorySegment(path, this.statKey(path)!);
        }
      } finally { this.releaseLock(id, owner); }
      this.recoverLegacyFence(id, manifest);
      this.compactionsInFlight.delete(token);
      const cleanup = await this.cleanupRetainedHistory(id);
      return { trimmed: true, ...cleanup };
    } finally {
      this.compactionsInFlight.delete(token);
      if (publicationStarted) {
        this.historyLayoutCache.delete(id); this.historyBoundaryCache.delete(id);
        this.eventProjectionIndexes.delete(id); this.checkpointCache.delete(id);
        this.historyIndexInfoCache.delete(id); this.seqReconciled.delete(id);
      }
      await Promise.all([output?.close(), tools?.close(), indexOut?.close()]);
      if (!committed && !publicationStarted) rmSync(indexTmp, { force: true });
      for (const file of staged) rmSync(file.tmp, { force: true });
      if (!committed && !publicationStarted) for (const file of [...outputFiles, activeFile, toolFile]) rmSync(join(this.dir(id), file), { force: true });
    }
  }

  /** Superseded generations are no longer authoritative. Unlink asynchronously and in bounded
   * directory pages; an interrupted cleanup is retried by the next control-plane pass. */
  private async cleanupRetainedHistory(id: string): Promise<{ bytesRemoved: number; cleanupComplete: boolean }> {
    const layout = this.historyLayout(id);
    if (!layout.manifest?.retention) return { bytesRemoved: 0, cleanupComplete: false };
    let cleanupComplete = true;
    let deletedBytes = 0;
    let manifestKey = this.historyManifestKey(id);
    let kept = new Set([layout.active.file, ...layout.sources.map((source) => source.file), layout.manifest.retention.toolFile, layout.manifest.indexFile!]);
    const directory = await opendir(this.dir(id));
    for await (const entry of directory) {
      const currentKey = this.historyManifestKey(id);
      if (currentKey !== manifestKey) {
        const current = this.historyLayout(id);
        if (!current.manifest?.retention) return { bytesRemoved: deletedBytes, cleanupComplete: false };
        cleanupComplete = false;
        kept = new Set([current.active.file, ...current.sources.map((source) => source.file), current.manifest.retention.toolFile, current.manifest.indexFile!]);
        manifestKey = currentKey;
      }
      if (!entry.isFile() || kept.has(entry.name)) continue;
      if (!/^events\.(segment|active|retired|retention-tools)\..+\.ndjson$/.test(entry.name) &&
          !/^events\.(manifest|legacy-fence)\.json\..+\.tmp$/.test(entry.name) &&
          !/^events\.(?:idx|index\..+\.idx)(?:\..+\.tmp)?$/.test(entry.name)) continue;
      if ([...this.compactionsInFlight].some((token) => entry.name.includes(token))) {
        cleanupComplete = false;
        continue;
      }
      const path = join(this.dir(id), entry.name);
      try {
        const bytes = lstatSync(path).size;
        await unlink(path);
        deletedBytes += bytes;
      } catch (error) {
        // A concurrently removed file is already clean; an open-file refusal needs another pass.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") cleanupComplete = false;
      }
      await yieldToEventLoop();
    }
    // The legacy path/fence intent are deliberately excluded from unlinking: recoverLegacyFence
    // owns their safe rename. A blocked rename still needs another trim, even if all matched
    // superseded files were deleted. Do not run recovery here and create a new retired file
    // after the directory scan has finished.
    const legacy = this.eventsPath(id);
    if (this.historyManifestKey(id) !== manifestKey || existsSync(this.historyLegacyFencePath(id)) ||
        (existsSync(legacy) && !lstatSync(legacy).isDirectory())) cleanupComplete = false;
    return { bytesRemoved: deletedBytes, cleanupComplete };
  }

  /** Move one bounded, newline-aligned prefix of the mutable active log into a content-addressed,
   * immutable segment. Logical bytes and seqs do not change, so sparse-index offsets and frozen
   * pagination chains remain valid across the atomic manifest switch. The caller must own the
   * per-session writer lock when it calls and still own it when the copy is ready to publish;
   * ordinary history reads remain lock-free.
   *
   * Only planning and publication run synchronously. The cut search parses bounded slices and the
   * bulk copy, hash, and fsync run on the libuv pool, so neither blocks the event loop for long.
   * Events appended while the copy runs land in the old active file after the copied prefix; they
   * are copied in order, complete lines only, and the remainder is copied under the lock
   * immediately before the manifest switch. */
  compactHistory(id: string, owner: string, force = false): Promise<{ compacted: boolean; bytesArchived: number }> {
    return this.runHistoryCompaction(id, owner, force, false);
  }

  /** `yieldLock` releases the writer lock for the copy and takes it back only to publish, so a turn
   * that starts meanwhile is never refused. A turn still holding the lock at publication wins; the
   * copy is discarded and a later maintenance pass retries. */
  private async runHistoryCompaction(
    id: string,
    owner: string,
    force: boolean,
    yieldLock: boolean,
  ): Promise<{ compacted: boolean; bytesArchived: number }> {
    const notCompacted = { compacted: false, bytesArchived: 0 };
    const plan = this.planHistoryCompaction(id, owner, force);
    if (!plan) return notCompacted;
    const { epoch, manifestKey, layout } = plan;
    if (yieldLock) this.releaseLock(id, owner);

    const activeStart = layout.active.virtualStart;
    let firstSeq = 0;
    let lastSeq = 0;
    let cutBytes = 0;
    let sliceStart = activeStart;
    let sliceBytes = HISTORY_COMPACTION_SCAN_SLICE_BYTES;
    const scanEnd = activeStart + plan.maxCutBytes;
    while (sliceStart < scanEnd) {
      const sliceEnd = Math.min(scanEnd, sliceStart + sliceBytes);
      // The cut lies inside the planned active file. Scanning the pinned layout keeps a peer's newly
      // published segment (which a fresh layout would verify by hashing it whole) out of the scan.
      const scanned = this.scanHistoryLines(id, sliceStart, sliceEnd, (line, offset) => {
        const event = this.parseStoredEvent(line);
        if (firstSeq === 0) firstSeq = event.seq;
        if (event.seq > plan.maxCutSeq) return false;
        lastSeq = event.seq;
        cutBytes = offset + line.length + 1 - activeStart;
      }, layout);
      if (scanned.stopped || sliceEnd === scanEnd) break;
      if (scanned.completeBytes === sliceStart) {
        sliceBytes *= 2; // one record wider than the slice; scanHistoryLines bounds its size
      } else {
        sliceStart = scanned.completeBytes;
        sliceBytes = HISTORY_COMPACTION_SCAN_SLICE_BYTES;
      }
      await yieldToEventLoop();
      if (this.historyManifestKey(id) !== manifestKey || (this.readDiskMetaRaw(id)?.logEpoch ?? 0) !== epoch) {
        throw new HistoryStoreError("history_epoch_changed", "session history changed during compaction");
      }
    }
    const expectedFirstSeq = Math.max(layout.manifest?.segments.at(-1)?.lastSeq ?? 0, layout.manifest?.retention?.throughSeq ?? 0) + 1;
    if (cutBytes <= 0 || firstSeq !== expectedFirstSeq || lastSeq >= plan.tailSeq) return notCompacted;

    const token = `${epoch}.${firstSeq}-${lastSeq}.${randomUUID()}`;
    const segmentTmp = join(this.dir(id), `events.segment.${token}.ndjson.tmp`);
    // The new active generation is written under its final name. Until the manifest names it, it is
    // unreferenced debris that the finally block or orphan collection removes.
    const activeFile = `events.active.${token}.ndjson`;
    const activePath = join(this.dir(id), activeFile);
    const retiredFile = `events.retired.${token}.ndjson`;
    let segmentPath: string | null = null;
    let source: FileHandle | null = null;
    let activeOut: FileHandle | null = null;
    const staged: StagedHistoryFile[] = [];
    let committed = false;
    this.compactionsInFlight.add(token);
    try {
      source = await open(layout.active.path, "r");
      const sourceIdentity = await source.stat({ bigint: true });
      const sha256 = await this.copyHistoryRangeAsync(source, 0, cutBytes, segmentTmp);
      const segmentFile = `events.segment.${token}.${sha256.slice(0, 16)}.ndjson`;
      segmentPath = join(this.dir(id), segmentFile);
      await rename(segmentTmp, segmentPath);
      activeOut = await open(activePath, "wx");
      let copiedThrough = await this.appendCompleteHistoryLines(source, cutBytes, layout.active.bytes, activeOut);
      if (copiedThrough !== layout.active.bytes) {
        throw new HistoryStoreError("history_corrupt", "session history changed during compaction");
      }
      // Stage the control files too, so publication is only renames plus one directory fsync.
      const manifest: HistoryManifest = {
        ...(layout.manifest?.retention ? { retention: layout.manifest.retention, indexFile: layout.manifest.indexFile } : {}),
        version: layout.manifest?.retention ? 2 : HISTORY_MANIFEST_VERSION,
        logEpoch: epoch,
        activeFile,
        segments: [
          ...(layout.manifest?.segments ?? []),
          { file: segmentFile, firstSeq, lastSeq, bytes: cutBytes, sha256 },
        ],
      };
      const legacy = layout.active.file === "events.ndjson";
      if (legacy) {
        staged.push(await this.stageHistoryFile(this.historyLegacyFencePath(id), token, JSON.stringify({
          version: HISTORY_LEGACY_FENCE_VERSION,
          activeFile,
          retiredFile,
        })));
      }
      const stagedManifest = await this.stageHistoryFile(this.historyManifestPath(id), token, JSON.stringify(manifest));
      staged.push(stagedManifest);

      // Appends keep arriving while this awaits. Catch up off the lock until the remainder fits the
      // synchronous bound; a burst that lands just before the lock is taken sends it back for another
      // asynchronous round instead of being copied while every session waits.
      let remainder = 0;
      for (let attempt = 1; ; attempt++) {
        for (let round = 0; round < HISTORY_COMPACTION_CATCH_UP_ROUNDS; round++) {
          const size = Number((await source.stat({ bigint: true })).size);
          if (size - copiedThrough <= HISTORY_COMPACTION_LOCKED_CATCH_UP_BYTES) break;
          copiedThrough = await this.appendCompleteHistoryLines(source, copiedThrough, size, activeOut);
        }
        await activeOut.sync();
        if (attempt === 1) await this.fsyncDirectoryAsync(this.dir(id));

        if (!(yieldLock ? this.acquireFreeLock(id, owner) : this.ownsLock(id, owner))) return notCompacted;
        // Everything from here to the cache update runs without yielding: no append from this process
        // can interleave, and other processes are fenced by the writer lock. Handles close afterward.
        const beforePublish = this.readDiskMeta(id);
        let current;
        try { current = lstatSync(layout.active.path, { bigint: true }); } catch { current = null; }
        if (
          !beforePublish || (beforePublish.logEpoch ?? 0) !== epoch ||
          this.historyManifestKey(id) !== manifestKey ||
          !current?.isFile() || current.ino !== sourceIdentity.ino || current.dev !== sourceIdentity.dev ||
          Number(current.size) < copiedThrough
        ) {
          throw new HistoryStoreError("history_epoch_changed", "session history changed during compaction");
        }
        remainder = Number(current.size) - copiedThrough;
        if (remainder <= HISTORY_COMPACTION_LOCKED_CATCH_UP_BYTES) break;
        if (yieldLock) this.releaseLock(id, owner);
        if (attempt >= HISTORY_COMPACTION_PUBLISH_ATTEMPTS) return notCompacted;
      }
      if (remainder > 0) {
        const tail = Buffer.alloc(remainder);
        const read = readSync(source.fd, tail, 0, remainder, copiedThrough);
        // A torn suffix belongs to a writer that has not repaired it yet; let it, then retry.
        if (read !== remainder || tail[remainder - 1] !== 0x0a) return notCompacted;
        this.writeAll(activeOut.fd, tail);
        fsyncSync(activeOut.fd);
      }
      // While the lock was free, another store's orphan collection may have removed the prepared files.
      // Writes to an unlinked active file still succeed, so check the names before committing to them.
      let preparedSegment;
      let preparedActive;
      try {
        preparedSegment = lstatSync(segmentPath);
        preparedActive = lstatSync(activePath, { bigint: true });
      } catch {
        preparedSegment = preparedActive = null;
      }
      const written = fstatSync(activeOut.fd, { bigint: true });
      if (
        !preparedSegment?.isFile() || preparedSegment.size !== cutBytes ||
        !preparedActive?.isFile() || preparedActive.ino !== written.ino || preparedActive.dev !== written.dev ||
        staged.some((file) => !existsSync(file.tmp))
      ) {
        throw new HistoryStoreError("history_epoch_changed", "prepared compaction files were removed before publication");
      }
      // The session lock is best effort: another acquirer can overwrite it. Re-read it last.
      if (!this.ownsLock(id, owner)) return notCompacted;
      // The fence intent must be durable before the manifest that commits it.
      for (const file of staged) this.publishHistoryFile(id, file);
      committed = true;
      // Extend the append layout in place of a full refetch: the new segment was just written,
      // fsynced, and published, so only the new active file needs reading. Keying the entry by the
      // published inode, not a fresh stat, makes any later replacement miss.
      try {
        this.cacheHistoryLayout(id, epoch, stagedManifest.key, this.layoutFromManifest(id, manifest));
      } catch {
        this.historyLayoutCache.delete(id); // the next append refetches and reports any damage
      }
      if (legacy) {
        // Retiring the legacy file is its own durable step (rename, mkdir, directory fsync). The committed
        // intent makes any layout read finish it, even after a crash, so let other work run first. This
        // continuation resumed from I/O, so one immediate would still run in this loop iteration; the
        // second waits for the next one, after its timers and I/O.
        await yieldToEventLoop();
        await yieldToEventLoop();
        this.recoverLegacyFence(id, manifest);
      }
      // Logical history is byte-identical. Only source-file topology changed; keep the derived
      // index/checkpoint caches and frozen cursor boundaries intact.
      return { compacted: true, bytesArchived: cutBytes };
    } finally {
      this.compactionsInFlight.delete(token);
      await Promise.all([source?.close(), activeOut?.close()]).catch(() => undefined);
      rmSync(segmentTmp, { force: true });
      for (const file of staged) rmSync(file.tmp, { force: true });
      if (!committed) {
        if (segmentPath) rmSync(segmentPath, { force: true });
        rmSync(activePath, { force: true });
      }
    }
  }

  /** Validate the durable tail under the writer lock and bound the cut. Returns null when there is
   * nothing to archive. */
  private planHistoryCompaction(id: string, owner: string, force: boolean): {
    epoch: number;
    manifestKey: string | null;
    layout: HistoryLayout;
    tailSeq: number;
    maxCutBytes: number;
    maxCutSeq: number;
  } | null {
    if (!this.ownsLock(id, owner)) return null;
    // No flush(): the new segment and active generation are fsynced before the manifest names them,
    // so the old active file's durability is irrelevant, and pending metadata keeps its own flush.
    const meta = this.readDiskMeta(id);
    if (!meta) return null;
    const epoch = meta.logEpoch ?? 0;
    const manifestKey = this.historyManifestKey(id);
    const layout = this.historyLayout(id, epoch);
    const policy = this.historyCompactionPolicy;
    if (!force && layout.active.bytes <= policy.triggerActiveBytes) {
      if (!this.readHistoryIndexInfo(id, epoch)) {
        this.ensureHistoryIndex(id, epoch, this.historyTail(id));
      }
      return null;
    }
    const tail = this.ensureHistoryIndex(id, epoch, this.historyTail(id));
    if (tail.completeBytes !== tail.fileBytes) {
      throw new HistoryStoreError("history_corrupt", "session history has a torn suffix and cannot be compacted");
    }
    const maxCutBytes = Math.min(
      policy.maxSegmentBytes,
      Math.max(0, layout.active.bytes - policy.retainActiveBytes),
    );
    const maxCutSeq = tail.seq - policy.retainActiveEvents;
    if (maxCutBytes <= 0 || maxCutSeq < 1) return null;
    return { epoch, manifestKey, layout, tailSeq: tail.seq, maxCutBytes, maxCutSeq };
  }

  /** Copy `bytes` from `start` into a new fsynced file and return its SHA-256. */
  private async copyHistoryRangeAsync(source: FileHandle, start: number, bytes: number, target: string): Promise<string> {
    const output = await open(target, "wx");
    const hash = createHash("sha256");
    try {
      const chunk = Buffer.alloc(HISTORY_COMPACTION_COPY_CHUNK_BYTES);
      let copied = 0;
      while (copied < bytes) {
        const wanted = Math.min(chunk.length, bytes - copied);
        const { bytesRead } = await source.read(chunk, 0, wanted, start + copied);
        if (bytesRead === 0) throw new HistoryStoreError("history_corrupt", "session history changed during compaction");
        const contents = chunk.subarray(0, bytesRead);
        hash.update(contents);
        await this.writeAllAsync(output, contents);
        copied += bytesRead;
      }
      await output.sync();
    } finally {
      await output.close();
    }
    return hash.digest("hex");
  }

  /** Append source bytes `[start, end)` through their last newline and return the new copy cursor.
   * Torn-tail repair truncates only after a file's final newline, so bytes ending at an observed
   * newline never change again within one log epoch. */
  private async appendCompleteHistoryLines(source: FileHandle, start: number, end: number, target: FileHandle): Promise<number> {
    let completeEnd = end;
    const probe = Buffer.alloc(HISTORY_SCAN_CHUNK_BYTES);
    while (completeEnd > start) {
      const probeStart = Math.max(start, completeEnd - probe.length);
      const { bytesRead } = await source.read(probe, 0, completeEnd - probeStart, probeStart);
      const newline = probe.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (newline >= 0) {
        completeEnd = probeStart + newline + 1;
        break;
      }
      completeEnd = probeStart;
    }
    const chunk = Buffer.alloc(HISTORY_COMPACTION_COPY_CHUNK_BYTES);
    let position = start;
    while (position < completeEnd) {
      const wanted = Math.min(chunk.length, completeEnd - position);
      const { bytesRead } = await source.read(chunk, 0, wanted, position);
      if (bytesRead === 0) throw new HistoryStoreError("history_corrupt", "session history changed during compaction");
      await this.writeAllAsync(target, chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    return completeEnd;
  }

  private async writeAllAsync(target: FileHandle, contents: Buffer): Promise<void> {
    let written = 0;
    while (written < contents.length) {
      const result = await target.write(contents, written, contents.length - written);
      written += result.bytesWritten;
    }
  }

  private cleanupHistoryOrphans(id: string, now = Date.now(), limit = 32): number {
    let layout: HistoryLayout;
    try { layout = this.historyLayout(id); } catch { return 0; }
    const referenced = new Set(layout.sources.map((source) => source.file));
    let removed = 0;
    try {
      for (const entry of readdirSync(this.dir(id), { withFileTypes: true })) {
        if (removed >= limit || !entry.isFile() || referenced.has(entry.name)) continue;
        if ([...this.compactionsInFlight].some((token) => entry.name.includes(token))) continue;
        if (
          !this.isHistoryFileName(entry.name) &&
          !/^events\.(active|segment)\..+\.ndjson\.tmp$/.test(entry.name) &&
          !/^events\.(manifest|legacy-fence)\.json\..+\.tmp$/.test(entry.name) &&
          !/^events\.retired\..+\.ndjson$/.test(entry.name)
        ) continue;
        const path = join(this.dir(id), entry.name);
        try {
          if (now - statSync(path).mtimeMs < this.historyCompactionPolicy.orphanGraceMs) continue;
          if (entry.name === "events.ndjson") {
            // Retry the legacy-writer fence if the post-publish rename was blocked by an open file.
            this.recoverLegacyFence(id, layout.manifest);
            if (!statSync(path).isDirectory()) continue;
          } else {
            rmSync(path, { force: true });
          }
          this.verifiedHistorySegments.delete(path);
          removed += 1;
        } catch { /* open on Windows or concurrently replaced; retry next pass */ }
      }
    } catch { /* session removed concurrently */ }
    if (removed) this.fsyncDirectory(this.dir(id));
    return removed;
  }

  /** Remove meta, lock, history index and reset-intent temp files whose writer died between writing
   * and renaming (or linking) them. A file goes only once it is past the orphan grace period and its
   * writer is gone, so a stalled live writer still finds its temp file when it resumes. */
  private cleanupWriterTemps(id: string, now = Date.now(), limit = 32): number {
    let removed = 0;
    try {
      for (const entry of readdirSync(this.dir(id), { withFileTypes: true })) {
        if (removed >= limit) break;
        const match = entry.isFile() ? WRITER_TEMP_FILE.exec(entry.name) : null;
        if (!match) continue;
        const path = join(this.dir(id), entry.name);
        try {
          if (now - statSync(path).mtimeMs < this.historyCompactionPolicy.orphanGraceMs) continue;
          if (!writerTempOrphaned(entry.name, Number(match[1] ?? match[2]))) continue;
          rmSync(path, { force: true });
          removed += 1;
        } catch { /* removed concurrently, or open on Windows; retry next pass */ }
      }
    } catch { /* session removed concurrently */ }
    return removed;
  }

  /** Bounded idle maintenance. It never steals a fresh writer lock and processes only `limit`
   * sessions per pass, keeping fleet startup and command completion independent of archive work.
   * The lock is released while a compaction copies, so a turn may start at any point. */
  async maintainHistories(owner: string, limit = 4): Promise<HistoryMaintenanceResult> {
    const result: HistoryMaintenanceResult = {
      inspected: 0,
      compacted: 0,
      bytesArchived: 0,
      orphansRemoved: 0,
      errors: 0,
    };
    const prevMaintenanceBudget = this.maintenanceReconcileRemaining;
    this.maintenanceReconcileRemaining = Math.max(1, limit);
    try {
      const sessions = this.withReconcilePass(Math.max(1, limit), () => {
        if (this.unverifiedLockReleases.size > 0) {
          const before = this.activeLocks.size;
          const budget = Math.max(1, limit);
          const candidates = [...this.unverifiedLockReleases].slice(0, budget);
          for (const sessionId of candidates) {
            this.reconcileUnverifiedLock(sessionId);
          }
          if (this.activeLocks.size < before) this.evictOverLimitCaches();
        }
        return this.listSessions().sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      });
      if (!sessions.length) return result;
      let start = 0;
      if (this.historyMaintenanceCursor) {
        const next = sessions.findIndex((meta) => meta.sessionId > this.historyMaintenanceCursor!);
        start = next >= 0 ? next : 0;
      }
      for (let visited = 0; visited < sessions.length; visited += 1) {
        if (result.inspected >= limit) break;
        const meta = sessions[(start + visited) % sessions.length]!;
        this.historyMaintenanceCursor = meta.sessionId;
        if (!this.acquireLock(meta.sessionId, owner)) continue;
        result.inspected += 1;
        try {
          const compacted = await this.runHistoryCompaction(meta.sessionId, owner, false, true);
          if (compacted.compacted) result.compacted += 1;
          result.bytesArchived += compacted.bytesArchived;
          if (this.ownsLock(meta.sessionId, owner)) {
            result.orphansRemoved += this.cleanupHistoryOrphans(meta.sessionId);
            result.orphansRemoved += this.cleanupWriterTemps(meta.sessionId);
          }
        } catch {
          result.errors += 1;
        } finally {
          this.releaseLock(meta.sessionId, owner);
        }
      }
      return result;
    } finally {
      this.maintenanceReconcileRemaining = prevMaintenanceBudget;
    }
  }

  /** Truncate the event log and reset the seq high-water + preview, so the caller can re-backfill
   * from scratch (used by reprocess to re-import an adopted transcript). Authoritative top-level
   * usage/cost are preserved: transcript parsers can recover display-only parented subagent usage,
   * but not the provider's terminal session total. Preview is rebuilt from agent messages.
   *
   * The reset is DURABLE and bypasses the delta layer entirely: `seq: 0` is a deliberate
   * ROLLBACK, which the monotonic delta merge would otherwise refuse, and a lazily-flushed
   * reset racing another process (or a crash) would pair the truncated log with the OLD
   * high-water and mint far-future seqs over the replaced history. */
  resetEvents(id: string): void {
    const disk = this.readDiskMeta(id);
    if (!disk) return;
    const nextEpoch = (disk.logEpoch ?? 0) + 1;
    // Drop stale preview/seq deltas from the pre-reset log while keeping epoch-independent
    // durable preferences so recoverHistoryReset folds them into the reset metadata.
    this.retainDurablePending(id, nextEpoch);
    this.eventProjectionIndexes.delete(id);
    // Bump the log epoch: OTHER processes may hold pending deltas recorded against the old
    // log — their flushes see the mismatch and drop them instead of resurrecting the old
    // seq high-water over the reset (or over a shorter re-backfilled) log.
    this.writeHistoryResetIntent(id, nextEpoch);
    this.recoverHistoryReset(id);
  }

  private eventProjectionRequired(protocolVersion: number | null | undefined): boolean {
    return sessionEventWireProjectionRequiredForProtocol(protocolVersion);
  }

  private upperBound(values: readonly number[], target: number): number {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (values[middle]! <= target) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** Build an append-incremental index containing only explicitly omittable local sequence ids.
   * The exact JSONL remains authoritative; this derived index can be discarded on reset/restart. */
  private refreshEventProjectionIndex(
    id: string,
    protocolVersion: number | null | undefined,
  ): SessionEventProjectionIndex {
    const meta = this.readDiskMeta(id);
    if (!meta) throw new HistoryStoreError("history_cursor_invalid", "session history does not exist");
    const peerProtocolVersion = Number.isInteger(protocolVersion) ? protocolVersion! : null;
    const logEpoch = meta.logEpoch ?? 0;
    const tail = this.historyTail(id);
    let index = this.lruGet(this.eventProjectionIndexes, id);
    if (!index || index.protocolVersion !== peerProtocolVersion || index.logEpoch !== logEpoch ||
        index.localTail > tail.seq || index.completeBytes > tail.completeBytes) {
      index = {
        protocolVersion: peerProtocolVersion,
        logEpoch,
        localTail: 0,
        completeBytes: 0,
        omittedSeqs: [],
      };
    }
    if (index.localTail < tail.seq) {
      let expected = index.localTail + 1;
      // A scan can fail after visiting a valid prefix (for example when compaction replaces a
      // later segment). Keep the cached index immutable until the whole captured suffix validates,
      // otherwise a retry appends the same omissions again and shifts the dense wire sequence.
      const omittedSeqs = [...index.omittedSeqs];
      const scanned = this.scanHistoryLines(id, index.completeBytes, tail.completeBytes, (line) => {
        const event = this.parseStoredEvent(line);
        if (event.seq !== expected || event.seq > tail.seq) {
          throw new HistoryStoreError("history_corrupt", "session history is not contiguous during wire projection");
        }
        if (projectSessionEventPayloadForProtocol(event.payload, protocolVersion) === null) {
          omittedSeqs.push(event.seq);
        }
        expected += 1;
      });
      if (scanned.trailingBytes !== 0) {
        throw new HistoryStoreError("history_corrupt", "session history has an incomplete projected record");
      }
      if (expected - 1 !== tail.seq) {
        throw new HistoryStoreError("history_corrupt", "session history ended before its projected tail");
      }
      index = {
        ...index,
        localTail: tail.seq,
        completeBytes: scanned.completeBytes,
        omittedSeqs,
      };
    }
    this.setEventProjectionIndex(id, index);
    return index;
  }

  private projectedSeq(index: SessionEventProjectionIndex, localSeq: number): number {
    return localSeq - this.upperBound(index.omittedSeqs, localSeq);
  }

  private localSeqForProjected(index: SessionEventProjectionIndex, projectedSeq: number): number {
    const projectedTail = this.projectedSeq(index, index.localTail);
    if (!Number.isSafeInteger(projectedSeq) || projectedSeq < 0 || projectedSeq > projectedTail) {
      throw new HistoryStoreError("history_cursor_invalid", "projected history cursor is beyond the durable tail");
    }
    if (projectedSeq === 0) return 0;
    let localSeq = projectedSeq;
    for (const omittedSeq of index.omittedSeqs) {
      if (omittedSeq > localSeq) break;
      localSeq += 1;
    }
    return localSeq;
  }

  /** Peer-version fence for the projected sequence space. A version change that adds or removes
   * omitted events must present a new history generation so the control plane cannot retain rows
   * whose dense sequence ids now refer to different exact local events. */
  projectedHistoryEpoch(
    localEpoch: number,
    protocolVersion: number | null | undefined,
  ): number {
    // One dense sequence space per distinct projection, not per "projected or not": a peer that
    // omits two event kinds numbers the log differently from one that omits a single kind, so they
    // must never share an epoch or a reconnect would reuse cursors that now name different events.
    const variant = sessionEventWireProjectionVariant(protocolVersion);
    if (!Number.isSafeInteger(localEpoch) || localEpoch < 0 ||
        localEpoch > Math.floor(
          (Number.MAX_SAFE_INTEGER - SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET - variant) /
            SESSION_EVENT_WIRE_PROJECTION_VARIANTS,
        )) {
      throw new HistoryStoreError("history_corrupt", "session history epoch cannot be projected safely");
    }
    return SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET +
      localEpoch * SESSION_EVENT_WIRE_PROJECTION_VARIANTS + variant;
  }

  private projectEventsWithIndex(
    events: StoredEvent[],
    protocolVersion: number | null | undefined,
    index: SessionEventProjectionIndex,
  ): StoredEvent[] {
    return events.flatMap((event) => {
      const payload = projectSessionEventPayloadForProtocol(event.payload, protocolVersion);
      return payload === null ? [] : [{ ...event, seq: this.projectedSeq(index, event.seq), payload }];
    });
  }
  /** Dense peer-facing high-water for a local durable sequence. */
  projectedEventSeq(
    id: string,
    localSeq: number,
    protocolVersion: number | null | undefined,
  ): number {
    if (!this.eventProjectionRequired(protocolVersion)) return localSeq;
    return this.projectedSeq(this.refreshEventProjectionIndex(id, protocolVersion), localSeq);
  }

  /** Resolve one exact peer-facing history coordinate back into the runner's local append-only
   * sequence space. Both the encoded epoch and dense event sequence must still identify the
   * current local generation; a stale or differently projected coordinate fails closed. */
  resolveProjectedHistoryCoordinate(
    id: string,
    projectedEpoch: number,
    projectedSeq: number,
    protocolVersion: number | null | undefined,
  ): { logEpoch: number; seq: number } | null {
    const meta = this.readMeta(id);
    if (!meta) return null;
    const logEpoch = meta.logEpoch ?? 0;
    if (this.projectedHistoryEpoch(logEpoch, protocolVersion) !== projectedEpoch) return null;
    const index = this.refreshEventProjectionIndex(id, protocolVersion);
    if (index.logEpoch !== logEpoch) return null;
    const seq = this.localSeqForProjected(index, projectedSeq);
    return this.projectedSeq(index, seq) === projectedSeq ? { logEpoch, seq } : null;
  }

  /** Project an exact local snapshot at the negotiated socket boundary. */
  projectSnapshotForProtocol(
    snapshot: SessionSnapshot,
    protocolVersion: number | null | undefined,
  ): SessionSnapshot {
    const projected: SessionSnapshot = {
      ...snapshot,
      seq: this.projectedEventSeq(snapshot.id, snapshot.seq, protocolVersion),
      ...(snapshot.historyEpoch === undefined ? {} : {
        historyEpoch: this.projectedHistoryEpoch(snapshot.historyEpoch, protocolVersion),
      }),
    };
    if (!Number.isInteger(protocolVersion) || protocolVersion! < RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktrees) {
      delete projected.worktrees;
    }
    return projected;
  }

  /** Project one exact local event for live delivery. An omitted event consumes no peer sequence. */
  projectEventForProtocol(
    id: string,
    event: StoredEvent,
    protocolVersion: number | null | undefined,
  ): StoredEvent | null {
    if (!this.eventProjectionRequired(protocolVersion)) return event;
    return this.projectEventsWithIndex(
      [event],
      protocolVersion,
      this.refreshEventProjectionIndex(id, protocolVersion),
    )[0] ?? null;
  }

  /** Project a batch against one exact derived index snapshot, avoiding repeated metadata/layout
   * and tail reads for every hydrated or correlated result event. */
  projectEventsForProtocol(
    id: string,
    events: StoredEvent[],
    protocolVersion: number | null | undefined,
  ): StoredEvent[] {
    if (!this.eventProjectionRequired(protocolVersion)) return events;
    return this.projectEventsWithIndex(
      events,
      protocolVersion,
      this.refreshEventProjectionIndex(id, protocolVersion),
    );
  }

  /** Legacy whole-history hydration projected into the peer's dense sequence space. */
  readEventsForProtocol(
    id: string,
    afterSeq: number,
    protocolVersion: number | null | undefined,
  ): StoredEvent[] {
    if (!this.eventProjectionRequired(protocolVersion)) return this.readEvents(id, afterSeq);
    const index = this.refreshEventProjectionIndex(id, protocolVersion);
    if (afterSeq >= this.projectedSeq(index, index.localTail)) return [];
    const localAfter = this.localSeqForProjected(index, afterSeq);
    return this.projectEventsWithIndex(this.readEvents(id, localAfter), protocolVersion, index);
  }

  /** Indexed history keeps its frozen page contract while omitting reviewed additive events. */
  readEventPageForProtocol(
    id: string,
    request: { afterSeq: number; limit: number; logEpoch?: number; throughSeq?: number; maxBytes?: number },
    protocolVersion: number | null | undefined,
    indexedOnly = false,
  ): HistoryPageResult {
    try {
      if (!this.eventProjectionRequired(protocolVersion)) {
        const wireEpoch = request.logEpoch;
        if (wireEpoch !== undefined && wireEpoch < SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET) {
          throw new HistoryStoreError("history_epoch_changed", "session history projection format changed");
        }
        const localEpoch = wireEpoch === undefined ? undefined
          : Math.floor(
              (wireEpoch - SESSION_EVENT_WIRE_EPOCH_FORMAT_OFFSET) /
                SESSION_EVENT_WIRE_PROJECTION_VARIANTS,
            );
        if (localEpoch !== undefined && this.projectedHistoryEpoch(localEpoch, protocolVersion) !== wireEpoch) {
          throw new HistoryStoreError("history_epoch_changed", "session history projection changed during pagination");
        }
        const result = this.readEventPage(
          id,
          { ...request, ...(localEpoch === undefined ? {} : { logEpoch: localEpoch }) },
          indexedOnly,
        );
        if (!result.ok) return result;
        return {
          ...result,
          page: { ...result.page, logEpoch: this.projectedHistoryEpoch(result.page.logEpoch, protocolVersion) },
        };
      }
      if (!Number.isSafeInteger(request.afterSeq) || request.afterSeq < 0) {
        throw new HistoryStoreError("history_cursor_invalid", "afterSeq must be a non-negative safe integer");
      }
      if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > HISTORY_PAGE_MAX_EVENTS) {
        throw new HistoryStoreError(
          "history_cursor_invalid",
          `limit must be an integer from 1 to ${HISTORY_PAGE_MAX_EVENTS}`,
        );
      }
      const hasEpoch = request.logEpoch !== undefined;
      const hasThrough = request.throughSeq !== undefined;
      if (hasEpoch !== hasThrough) {
        throw new HistoryStoreError(
          "history_cursor_invalid", "logEpoch and throughSeq must either both be omitted or both be supplied",
        );
      }
      if (hasEpoch && (!Number.isSafeInteger(request.logEpoch) || request.logEpoch! < 0 ||
          !Number.isSafeInteger(request.throughSeq) || request.throughSeq! < 0)) {
        throw new HistoryStoreError("history_cursor_invalid", "history continuation is not a safe integer cursor");
      }
      const index = this.refreshEventProjectionIndex(id, protocolVersion);
      const projectedEpoch = this.projectedHistoryEpoch(index.logEpoch, protocolVersion);
      if (request.logEpoch === undefined) {
        // The underlying page call is intentionally frozen below; prepare/repair its sparse index
        // here so legacy projection does not permanently bypass normal first-page maintenance.
        this.ensureHistoryIndex(id, index.logEpoch, this.historyTail(id));
      }

      if (request.logEpoch !== undefined && request.logEpoch !== projectedEpoch) {
        throw new HistoryStoreError("history_epoch_changed", "session history was reset during pagination");
      }
      const throughSeq = request.throughSeq ?? this.projectedSeq(index, index.localTail);
      if (request.afterSeq > throughSeq) {
        throw new HistoryStoreError("history_cursor_invalid", "history cursor is beyond the frozen durable tail");
      }
      if (request.afterSeq === throughSeq) {
        return {
          ok: true,
          events: [],
          page: { logEpoch: projectedEpoch, throughSeq, nextAfterSeq: request.afterSeq, hasMore: false },
        };
      }
      let localAfter = this.localSeqForProjected(index, request.afterSeq);
      const localThrough = this.localSeqForProjected(index, throughSeq);
      while (localAfter < localThrough) {
        const page = this.readEventPage(id, {
          afterSeq: localAfter,
          limit: request.limit,
          logEpoch: index.logEpoch,
          throughSeq: localThrough,
        });
        if (!page.ok) return page;
        const events = this.projectEventsWithIndex(page.events, protocolVersion, index);
        if (events.length) {
          const nextAfterSeq = events.at(-1)!.seq;
          return {
            ok: true,
            events,
            page: { logEpoch: projectedEpoch, throughSeq, nextAfterSeq, hasMore: nextAfterSeq < throughSeq },
          };
        }
        if (!page.page.hasMore) break;
        localAfter = page.page.nextAfterSeq;
      }
      return {
        ok: true,
        events: [],
        page: { logEpoch: projectedEpoch, throughSeq, nextAfterSeq: request.afterSeq, hasMore: false },
      };
    } catch (error) {
      if (error instanceof HistoryStoreError) return { ok: false, code: error.code, error: error.message };
      return { ok: false, code: "history_corrupt", error: (error as Error).message };
    }
  }

  /** Seek one authoritative current-turn prefix without replaying history or updating any CP
   * cursor. Unsaved metadata is checked only across a bounded append suffix. Missing upgrade
   * anchors wait for ordinary index/hydration maintenance instead of adding an opening scan. */
  readCurrentTurnPageForProtocol(id: string, limit: number, protocolVersion: number | null | undefined, maxBytes?: number): HistoryPageResult {
    const meta = this.readMeta(id);
    const anchor = meta?.historyTurnAnchor;
    if (!meta || !anchor || anchor.logEpoch !== (meta.logEpoch ?? 0) ||
        ![anchor.seq, anchor.throughSeq].every(value => Number.isSafeInteger(value) && value >= 0) ||
        anchor.seq > anchor.throughSeq || this.eventProjectionRequired(protocolVersion)) {
      return { ok: false, code: "history_cursor_invalid", error: "current-turn anchor is not available yet" };
    }
    // Reading after the observed anchor boundary freezes and validates the durable tail using the
    // existing sparse index. At most 200 raced appends may be examined before opening.
    const suffix = this.readEventPageForProtocol(id, { afterSeq: anchor.throughSeq, limit: 200 }, protocolVersion, true);
    if (!suffix.ok) return suffix;
    if (suffix.page.hasMore) return { ok: false, code: "history_cursor_invalid", error: "current-turn anchor is still catching up" };
    let start = anchor.seq;
    for (const event of suffix.events) if (event.payload.kind === "user_message" &&
        event.payload.deliveryIntent !== "steer" && event.payload.commandInvocation === undefined) start = event.seq;
    const page = this.readEventPageForProtocol(id, { afterSeq: start > 0 ? start - 1 : 0, limit,
      logEpoch: suffix.page.logEpoch, throughSeq: suffix.page.throughSeq, maxBytes }, protocolVersion, true);
    if (!page.ok) return page;
    if (start > 0 && (page.events[0]?.seq !== start || page.events[0]?.payload.kind !== "user_message" ||
        page.events[0].payload.deliveryIntent === "steer" || page.events[0].payload.commandInvocation !== undefined)) {
      return { ok: false, code: "history_corrupt", error: "current-turn anchor does not identify a semantic prompt" };
    }
    return { ...page, page: { ...page.page, turnStartSeq: start || page.events[0]?.seq || 0 } };
  }

  /** Events with seq > afterSeq, in seq order. */
  readEvents(id: string, afterSeq = 0): StoredEvent[] {
    let sources: HistorySource[];
    try {
      this.recoverHistoryReset(id);
      sources = this.historyLayout(id).sources;
    } catch {
      return [];
    }
    const out: StoredEvent[] = [];
    for (const source of sources) {
      let raw: string;
      try {
        this.verifyHistorySource(source);
        raw = readFileSync(source.path, "utf8");
      } catch { return []; }
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line) as StoredEvent;
          if (ev.seq > afterSeq) out.push(ev);
        } catch {
          /* legacy whole-history RPC skips a corrupt/partial line exactly as before */
        }
      }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  /** Protocol-v54 count/byte-bounded forward page. Legacy readEvents deliberately remains unchanged
   * for old control planes; only this path relies on the derived sparse index. */
  readEventPage(
    id: string,
    request: { afterSeq: number; limit: number; logEpoch?: number; throughSeq?: number; maxBytes?: number },
    indexedOnly = false,
  ): HistoryPageResult {
    let observedEpoch: number | undefined;
    try {
      const prunedThrough = this.historyRetention(id)?.throughSeq ?? 0;
      if (!Number.isSafeInteger(request.afterSeq) || request.afterSeq < 0) {
        throw new HistoryStoreError("history_cursor_invalid", "afterSeq must be a non-negative safe integer");
      }
      if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > HISTORY_PAGE_MAX_EVENTS) {
        throw new HistoryStoreError(
          "history_cursor_invalid",
          `limit must be an integer from 1 to ${HISTORY_PAGE_MAX_EVENTS}`,
        );
      }
      if (request.maxBytes !== undefined && (!Number.isSafeInteger(request.maxBytes) ||
          request.maxBytes < 1 || request.maxBytes > HISTORY_PAGE_EVENT_BUDGET)) {
        throw new HistoryStoreError("history_cursor_invalid", "maxBytes must fit the bounded history page budget");
      }
      const preferredBytes = request.maxBytes ?? HISTORY_PAGE_EVENT_BUDGET;
      const hasEpoch = request.logEpoch !== undefined;
      const hasThrough = request.throughSeq !== undefined;
      if (hasEpoch !== hasThrough) {
        throw new HistoryStoreError(
          "history_cursor_invalid",
          "logEpoch and throughSeq must either both be omitted or both be supplied",
        );
      }
      if (
        hasEpoch &&
        (!Number.isSafeInteger(request.logEpoch) || request.logEpoch! < 0 ||
          !Number.isSafeInteger(request.throughSeq) || request.throughSeq! < 0)
      ) {
        throw new HistoryStoreError("history_cursor_invalid", "history continuation is not a safe integer cursor");
      }

      const meta = this.readDiskMeta(id);
      if (!meta) throw new HistoryStoreError("history_cursor_invalid", "session history does not exist");
      const currentEpoch = meta.logEpoch ?? 0;
      observedEpoch = currentEpoch;
      if (hasEpoch && request.logEpoch !== currentEpoch) {
        throw new HistoryStoreError("history_epoch_changed", "session history was reset during pagination");
      }

      const throughSeq = hasThrough ? request.throughSeq! : undefined;
      if (throughSeq !== undefined && request.afterSeq > throughSeq) {
        throw new HistoryStoreError("history_cursor_invalid", "history cursor is beyond the frozen durable tail");
      }
      let tail: HistoryTail;
      let info: HistoryIndexInfo | null;
      let frozenThrough: number;
      if (throughSeq === undefined) {
        tail = this.historyTail(id);
        if (indexedOnly) {
          const ready = this.readHistoryIndexInfo(id, currentEpoch);
          if (!ready || (tail.completeBytes > 0 && (!ready.last || ready.last.seq > tail.seq ||
              (ready.last.seq > prunedThrough && tail.seq - ready.last.seq >= HISTORY_INDEX_EVENT_STRIDE) ||
              tail.lineOffset - ready.last.offset >= HISTORY_INDEX_BYTE_STRIDE))) {
            throw new HistoryStoreError("history_cursor_invalid", "session history index is not ready for bounded reading");
          }
        } else tail = this.ensureHistoryIndex(id, currentEpoch, tail, true);
        frozenThrough = tail.seq;
        info = this.readHistoryIndexInfo(id, currentEpoch);
        if (!info) throw new HistoryStoreError("history_corrupt", "session history index is unavailable");
        this.setHistoryBoundaryCache(id, {
          epoch: currentEpoch,
          throughSeq: frozenThrough,
          completeBytes: tail.completeBytes,
        });
      } else {
        const fileBytes = this.historyLayout(id, currentEpoch).totalBytes;
        info = this.readHistoryIndexInfo(id, currentEpoch);
        tail = { seq: throughSeq, completeBytes: 0, fileBytes, lineOffset: 0 };
        frozenThrough = throughSeq;
      }
      if (request.afterSeq > frozenThrough) {
        throw new HistoryStoreError("history_cursor_invalid", "history cursor is beyond the frozen durable tail");
      }

      const cachedBoundary = this.lruGet(this.historyBoundaryCache, id);
      if (frozenThrough === 0) {
        tail.completeBytes = 0;
      } else if (
        throughSeq !== undefined && cachedBoundary?.epoch === currentEpoch &&
        cachedBoundary.throughSeq === frozenThrough
      ) {
        tail.completeBytes = cachedBoundary.completeBytes;
      } else if (throughSeq !== undefined) {
        const throughEntry = this.findHistoryCheckpoint(id, frozenThrough - 1, info?.count ?? 0);
        const boundary = throughEntry
          ? this.scanCheckpointThrough(id, throughEntry.checkpoint, frozenThrough, tail.fileBytes)
          : { ok: false as const, endedEarly: false };
        if (boundary.ok) {
          tail.completeBytes = boundary.completeBytes;
          this.setHistoryBoundaryCache(id, {
            epoch: currentEpoch,
            throughSeq: frozenThrough,
            completeBytes: boundary.completeBytes,
          });
        } else {
          // A frozen chain cannot rebuild through a later oversized/corrupt append. Recover by
          // validating only its authoritative prefix from byte zero.
          if (indexedOnly) throw new HistoryStoreError("history_corrupt", "frozen history checkpoint is unavailable");
          tail.completeBytes = this.scanHistoryThrough(id, tail.fileBytes, frozenThrough);
          info = null;
        }
      }

      // A terminal continuation is fast only after proving that its frozen high-water exists.
      if (request.afterSeq === frozenThrough) {
        return {
          ok: true,
          events: [],
          page: { logEpoch: currentEpoch, throughSeq: frozenThrough, nextAfterSeq: request.afterSeq, hasMore: false },
        };
      }

      let checkpointEntry = this.findHistoryCheckpoint(id, request.afterSeq, info?.count ?? 0);
      if (
        checkpointEntry &&
        !this.validateHistoryCheckpoint(id, checkpointEntry.index, tail.fileBytes)
      ) {
        if (indexedOnly) throw new HistoryStoreError("history_corrupt", "history checkpoint is invalid");
        if (throughSeq === undefined) {
          this.rebuildHistoryIndex(id, currentEpoch);
          return this.readEventPage(id, request);
        }
        checkpointEntry = null;
      }
      if (checkpointEntry) {
        const seekThrough = Math.min(
          frozenThrough,
          Math.max(checkpointEntry.checkpoint.seq, request.afterSeq + 1),
        );
        const interval = this.scanCheckpointThrough(
          id,
          checkpointEntry.checkpoint,
          seekThrough,
          tail.fileBytes,
        );
        if (!interval.ok) {
          if (indexedOnly) throw new HistoryStoreError("history_corrupt", "history seek checkpoint is invalid");
          if (throughSeq === undefined) {
            this.rebuildHistoryIndex(id, currentEpoch);
            return this.readEventPage(id, request);
          }
          checkpointEntry = null;
        }
      }
      if (indexedOnly && !checkpointEntry && request.afterSeq > prunedThrough && request.afterSeq >= HISTORY_INDEX_EVENT_STRIDE) {
        throw new HistoryStoreError("history_corrupt", "bounded history seek requires a checkpoint");
      }
      const checkpoint = checkpointEntry?.checkpoint;
      const offset = checkpoint?.offset ?? 0;
      let expectedSeq = checkpoint?.seq ?? 1;
      let lastParsedSeq = expectedSeq - 1;
      let responseBytes = 0;
      let stoppedAtBound = false;
      const events: StoredEvent[] = [];
      this.scanHistoryLines(id, offset, tail.completeBytes, (line) => {
        const event = this.parseStoredEvent(line);
        if (!historySequenceFollows(expectedSeq, event.seq, prunedThrough)) {
          throw new HistoryStoreError(
            "history_corrupt",
            `session history sequence is not contiguous at ${event.seq} (expected ${expectedSeq}). ${HISTORY_GAP_ACTION}`,
          );
        }
        expectedSeq = event.seq + 1;
        lastParsedSeq = event.seq;
        if (event.seq > frozenThrough) {
          stoppedAtBound = true;
          return false;
        }
        if (event.seq <= request.afterSeq) return;
        if (
          events.length >= request.limit ||
          (events.length > 0 && responseBytes + line.length + 1 > preferredBytes) ||
          responseBytes + line.length + (events.length ? 1 : 0) > HISTORY_PAGE_EVENT_BUDGET
        ) {
          stoppedAtBound = true;
          return false;
        }
        const separatorBytes = events.length ? 1 : 0;
        events.push(event);
        responseBytes += line.length + separatorBytes;
        if (events.length >= request.limit) {
          stoppedAtBound = true;
          return false;
        }
      });

      const afterRead = this.readDiskMeta(id);
      if (!afterRead || (afterRead.logEpoch ?? 0) !== currentEpoch) {
        throw new HistoryStoreError("history_epoch_changed", "session history was reset during pagination");
      }
      if (!stoppedAtBound && Math.max(lastParsedSeq, prunedThrough) < frozenThrough) {
        throw new HistoryStoreError("history_corrupt", "session history ended before its frozen durable tail");
      }
      const nextAfterSeq = !stoppedAtBound ? frozenThrough : events.at(-1)?.seq ?? request.afterSeq;
      return {
        ok: true,
        events,
        page: {
          logEpoch: currentEpoch,
          throughSeq: frozenThrough,
          nextAfterSeq,
          hasMore: nextAfterSeq < frozenThrough,
        },
      };
    } catch (error) {
      if (observedEpoch !== undefined) {
        const latest = this.readDiskMeta(id);
        if (!latest || (latest.logEpoch ?? 0) !== observedEpoch) {
          return { ok: false, code: "history_epoch_changed", error: "session history was reset during pagination" };
        }
      }
      if (error instanceof HistoryStoreError) return { ok: false, code: error.code, error: error.message };
      return { ok: false, code: "history_corrupt", error: (error as Error).message };
    }
  }

  private sessionDirectoryIds(): string[] {
    try {
      return readdirSync(this.root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  /** Return all non-deleted session directory ids without reading or parsing meta.json files. */
  listSessionIds(): string[] {
    return this.sessionDirectoryIds().filter((id) => !this.isDeleted(id));
  }

  /** Stream every persisted session's metadata without holding the full dataset in one array. */
  forEachSessionMeta(visit: (meta: SessionMeta) => void): void {
    const rebuild = this.createCooldownIndexRebuild(this.activeCooldownScanMinExclusive);
    let completed = false;
    this.withReconcilePass(1, () => {
      for (const id of this.sessionDirectoryIds()) {
        const m = this.readMeta(id);
        if (!m) {
          rebuild.noteMissing(id);
          continue;
        }
        if (m.automaticProviderAccountCooldowns && !this.isDeleted(m.sessionId)) {
          rebuild.add(m.sessionId, m.automaticProviderAccountCooldowns);
        }
        visit(m);
      }
      completed = true;
    });
    if (completed) rebuild.commit();
  }

  /** Latest active automatic-switch cooldown per requested provider account (#5371).
   * Uses the sparse bounded cooldown index once seeded by startup reconciliation, registration, or
   * the first query, re-validating indexed sessions via O(1) stat checks so external extensions,
   * updates, and removals stay fresh. */
  providerAccountCooldowns(accountIds: readonly string[], now = Date.now()): Map<string, number> {
    const latest = new Map<string, number>();
    if (accountIds.length === 0) return latest;
    const wanted = new Set(accountIds);
    const record = (cooldowns: SessionMeta["automaticProviderAccountCooldowns"]) => {
      if (!cooldowns) return;
      for (const accountId of wanted) {
        const until = Object.hasOwn(cooldowns, accountId) ? cooldowns[accountId] : undefined;
        if (typeof until === "number" && Number.isFinite(until) && until > now) {
          const prev = latest.get(accountId);
          if (prev === undefined || until > prev) latest.set(accountId, until);
        }
      }
    };
    if (!this.providerAccountCooldownsIndexed ||
        this.providerAccountCooldownsOverflow ||
        now < this.indexedProviderAccountCooldownMinExclusive) {
      const prevFloor = this.activeCooldownScanMinExclusive;
      this.activeCooldownScanMinExclusive = now;
      try {
        this.forEachSessionMeta((meta) => {
          if (meta.automaticProviderAccountCooldowns && !this.isDeleted(meta.sessionId)) {
            record(meta.automaticProviderAccountCooldowns);
          }
        });
      } finally {
        this.activeCooldownScanMinExclusive = prevFloor;
      }
      return latest;
    }
    for (const sessionId of [...this.indexedProviderAccountCooldowns.keys()]) {
      if (this.isDeleted(sessionId)) {
        this.deleteIndexedCooldown(sessionId);
        continue;
      }
      const fresh = this.readMeta(sessionId);
      if (fresh) {
        this.recordIndexedCooldowns(sessionId, fresh);
        record(fresh.automaticProviderAccountCooldowns);
      } else if (this.metaFileAbsent(this.metaPath(sessionId))) {
        this.deleteIndexedCooldown(sessionId);
      }
    }
    return latest;
  }

  listSessions(): SessionMeta[] {
    const out: SessionMeta[] = [];
    this.forEachSessionMeta((m) => out.push(m));
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Remove legacy launch environments before any writers start, under the runner data-dir lease.
   * Launch-time resolution reconstructs the environment from current runner-local config. */
  scrubLegacyAgentEnv(reportUnreadableDirectories?: (count: number) => void): number {
    let scrubbed = 0;
    let unreadableDirectories = 0;
    for (const id of this.sessionDirectoryIds()) {
      const meta = this.readMeta(id);
      if (meta?.env && Object.keys(meta.env).length > 0) {
        this.patchMeta(id, { env: {} });
        this.flush(id);
        scrubbed++;
      }
      // A crash can leave an unpublished metadata write even with a clean or missing meta.json.
      // The data-dir lease excludes both another runner and offline state-doctor maintenance.
      const directory = this.dir(id);
      try {
        let removedTemp = false;
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.startsWith("meta.json.")) continue;
          if (!WRITER_TEMP_FILE.test(entry.name) && !STATE_DOCTOR_META_TEMP_FILE.test(entry.name)) continue;
          rmSync(join(directory, entry.name), { force: true });
          removedTemp = true;
        }
        if (removedTemp) this.fsyncDirectory(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadableDirectories++;
      }
    }
    if (unreadableDirectories) reportUnreadableDirectories?.(unreadableDirectories);
    return scrubbed;
  }

  /** Metadata-only snapshots for the pre-negotiation register frame. History stays neutral until
   * the ordered `registered` acknowledgement lets the socket publish one authoritative peer-facing
   * sequence space. This path deliberately performs no history tail or projection scan. */
  registrationSnapshots(): SessionSnapshot[] {
    const metas: SessionMeta[] = [];
    const rebuild = this.createCooldownIndexRebuild(null);
    let completed = false;
    this.withReconcilePass(1, () => {
      for (const id of this.sessionDirectoryIds()) {
        if (this.isDeleted(id)) continue;
        this.recoverHistoryReset(id);
        const meta = this.readMeta(id);
        if (!meta) {
          rebuild.noteMissing(id);
          continue;
        }
        metas.push(meta);
        if (meta.automaticProviderAccountCooldowns) {
          rebuild.add(meta.sessionId, meta.automaticProviderAccountCooldowns);
        }
      }
      completed = true;
    });
    if (completed) rebuild.commit();
    metas.sort((a, b) => a.createdAt - b.createdAt);
    return metas.map((meta) => {
      const snapshot = metaToSnapshot(meta, null);
      return { ...snapshot, seq: 0, historyEpoch: undefined };
    });
  }

  /** Protocol snapshots for every stored session after the peer version is known. */
  snapshots(
    controlPlaneProtocolVersion: number | null = PROTOCOL_VERSION,
    exactEventSeq = false,
  ): SessionSnapshot[] {
    const snapshots: SessionSnapshot[] = [];
    for (const listed of this.listSessions()) {
      const snapshot = this.sessionSnapshot(listed.sessionId, controlPlaneProtocolVersion, exactEventSeq);
      if (snapshot) snapshots.push(snapshot);
    }
    return snapshots;
  }

  /** Read one current negotiated snapshot when a reconnect window is ready to write it. */
  sessionSnapshot(id: string, controlPlaneProtocolVersion: number | null = PROTOCOL_VERSION,
    exactEventSeq = false): SessionSnapshot | null {
    if (this.isDeleted(id)) return null;
    // A reset intent may be published after listSessions read this metadata. Recovery is the
    // commit point, so run it again and re-read the bumped epoch/cleared seq before registering.
    this.recoverHistoryReset(id);
    const meta = this.readMeta(id);
    if (!meta) return null;
    // A crash may lose the debounced metadata flush after events.ndjson was already appended.
    // Registration must advertise the authoritative durable tail or the CP can incorrectly mark
    // a stale cache complete and never open a page chain for those recovered events.
    let durableSeq = meta.seq;
    try {
      durableSeq = this.historyTail(meta.sessionId).seq;
      if (!exactEventSeq) {
        durableSeq = this.projectedEventSeq(meta.sessionId, durableSeq, controlPlaneProtocolVersion);
      }
    } catch {
      // An exact peer can safely retain the metadata high-water. A projected peer cannot: that
      // number belongs to the local sequence space and may exceed every dense cursor it can page.
      // Zero is a conservative same-generation tail; a later page attempt still fails closed.
      if (!exactEventSeq && this.eventProjectionRequired(controlPlaneProtocolVersion)) durableSeq = 0;
    }
    const snapshot = metaToSnapshot(meta, controlPlaneProtocolVersion);
    return {
      ...snapshot,
      seq: durableSeq,
      ...(!exactEventSeq && snapshot.historyEpoch !== undefined
        ? { historyEpoch: this.projectedHistoryEpoch(snapshot.historyEpoch, controlPlaneProtocolVersion) }
        : {}),
    };
  }

  remove(id: string): void {
    const timer = this.flushTimers.get(id);
    if (timer) clearTimeout(timer);
    this.flushTimers.delete(id);
    this.deleteMetaCache(id);
    this.cooldownMutationVersion++;
    this.deleteIndexedCooldown(id);
    this.pending.delete(id);
    this.backgroundFlushQueue.delete(id);
    this.backgroundFlushPreferenceOnly.delete(id);
    this.backgroundFlushPreferencePriority.delete(id);
    this.backgroundFlushPreferences.delete(id);
    this.dirtyEventLogGen.delete(id);
    this.seqReconciled.delete(id);
    this.activeLocks.delete(id);
    this.clearUnverifiedLockRelease(id);
    this.historyTrimSessions.delete(id);
    this.checkpointCache.delete(id);
    this.historyLayoutCache.delete(id);
    this.historyIndexInfoCache.delete(id);
    this.historyIndexFiles.delete(id);
    this.historyBoundaryCache.delete(id);
    this.eventProjectionIndexes.delete(id);
    for (const path of [...this.verifiedHistorySegments.keys()]) {
      if (path.startsWith(`${this.dir(id)}\\`) || path.startsWith(`${this.dir(id)}/`)) {
        this.verifiedHistorySegments.delete(path);
      }
    }
    try {
      rmSync(this.dir(id), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  /* ---- per-session writer lock: only the holder drives turns (appends events) ---- */
  /*
   * The lock file holds its owner, and its mtime is the last refresh: a lock unrefreshed for
   * LOCK_STALE_MS is stale (#2832). Every change to the lock is atomic with respect to the others:
   *
   * - Publication. A lock or guard file is written to a private temp file and hard-linked into place
   *   (create-if-absent), so it is never visible empty or partial.
   * - Free acquire. One exclusive publication of `lock`, so of two acquirers exactly one wins. Linking
   *   keeps the temp file's mtime, so the acquirer then always touches the new lock inside the guard
   *   (or finds it was taken over meanwhile). On a filesystem without hard links the
   *   free path runs inside the guard instead, where no takeover can see the file before it is written.
   * - Guard section. Stale takeover, refresh, release and same-owner re-acquisition run while holding
   *   `lock.guard`, a published `{pid, start, token}` record, for a few synchronous file operations.
   *   Inside it the lock can change only by a free publication, which needs it absent, so a takeover
   *   replaces exactly the stale lock it inspected, in one rename, and never one that was refreshed,
   *   released or retaken meanwhile. Every published lock, free or not, is touched inside the guard
   *   before it is reported taken, so a lease starts after publication, not when its temp file was
   *   written. A busy guard is waited on briefly and then fails closed.
   * - Breaking. Only the store created with `breakAbandonedLockGuards` (the runner, which holds the
   *   data-directory lease, so one per data directory, and whose sections are synchronous) ever
   *   removes a guard, and only when its holder is gone: its pid has exited (EPERM counts as alive), it
   *   names this process outside a section, or it is old and its pid now belongs to a process that
   *   started later (Linux start times). With a single breaker and no holder left to release it,
   *   nothing else can change an abandoned guard, so re-reading it and renaming it aside moves exactly
   *   that guard. Every other store fails closed on an abandoned guard. An empty or malformed guard is
   *   never broken: it fails closed until the file is deleted by hand.
   *
   * The data directory is host-local: pids and start times mean nothing to another machine, so a store
   * shared across hosts would treat a remote guard holder as dead.
   */

  /** Try to take the lock for `owner` (e.g. the runner id). Succeeds if free, stale, or already ours. */
  acquireLock(id: string, owner: string): boolean {
    const p = this.lockPath(id);
    const published = this.publishExclusive(p, owner);
    if (published === "created") {
      this.forgetLockedHistoryState(id);
      const confirmed = this.confirmPublishedLock(id, owner);
      if (confirmed) {
        this.activeLocks.set(id, owner);
        this.clearUnverifiedLockRelease(id);
      }
      return confirmed;
    }
    if (published === "failed") return false;
    let outcome: "taken" | "mine" | "busy" | undefined;
    try {
      outcome = this.withLockGuard(id, () => this.takeLockInsideGuard(p, owner));
    } catch {
      return false;
    }
    if (outcome === "taken") this.forgetLockedHistoryState(id);
    const acquired = outcome === "taken" || outcome === "mine";
    if (acquired) {
      this.activeLocks.set(id, owner);
      this.clearUnverifiedLockRelease(id);
    }
    return acquired;
  }

  /** Inside the guard: take a free lock, refresh our own, refuse a fresh foreign one, or replace a
   * stale one. Anything published here is touched before the guard is released. */
  private takeLockInsideGuard(p: string, owner: string): "taken" | "mine" | "busy" {
    let mtimeMs: number;
    let holder: string;
    try {
      mtimeMs = statSync(p).mtimeMs;
      holder = readFileSync(p, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "busy";
      // Free (released meanwhile, or this filesystem has no hard links). Inside the guard even a
      // create-then-write is invisible to takeovers, which need the guard too.
      const published = this.publishExclusive(p, owner, "create-then-write");
      return published === "created" && this.touchLock(p) ? "taken" : "busy";
    }
    if (holder === owner) return this.touchLock(p) ? "mine" : "busy";
    if (Date.now() - mtimeMs < LOCK_STALE_MS) return "busy";
    return this.replaceLockFile(p, owner) && this.touchLock(p) ? "taken" : "busy";
  }

  /**
   * Linking keeps the temp file's mtime, so a lock published outside the guard carries whatever age
   * its temp file had. Its lease starts only when it is touched inside the guard, where no takeover
   * can interleave: one guard section per free acquire, which also finds a takeover that replaced the
   * lock meanwhile. If the guard stays busy the acquire fails closed, and the published lock goes stale
   * unless this owner's next acquire keeps it.
   */
  private confirmPublishedLock(id: string, owner: string): boolean {
    return this.refreshLock(id, owner);
  }

  private touchLock(p: string): boolean {
    try {
      const now = new Date();
      utimesSync(p, now, now);
      return true;
    } catch {
      return false;
    }
  }

  /** A new holder must re-derive the append state another process may have changed. */
  private forgetLockedHistoryState(id: string): void {
    this.seqReconciled.delete(id);
    this.checkpointCache.delete(id);
    this.historyLayoutCache.delete(id);
  }

  /** Replace a stale lock in one rename, so it is never absent for a free acquirer to take meanwhile.
   * Windows refuses to replace a file another process has open; retry briefly, then fail closed. */
  private replaceLockFile(p: string, owner: string): boolean {
    const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, owner, { flag: "wx" });
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(tmp, p);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) return false;
          sleepSync(2);
        }
      }
    } catch {
      return false;
    } finally {
      try { rmSync(tmp, { force: true }); } catch { /* a stray temp file is inert */ }
    }
  }

  private lockGuardPath(id: string): string {
    return join(this.dir(id), "lock.guard");
  }

  /** Run `section` while holding the session's lock guard, or return undefined when it stays busy. */
  private withLockGuard<T>(id: string, section: () => T, waitMs = LOCK_GUARD_WAIT_MS): T | undefined {
    const path = this.lockGuardPath(id);
    const token = randomUUID();
    const record = JSON.stringify({ pid: process.pid, start: OWN_PROCESS_START, token });
    const deadline = waitMs > 0 ? performance.now() + waitMs : 0;
    for (;;) {
      // Without hard links the guard is created then written. A guard seen empty is never broken
      // (see lockGuardHolderGone), so that window cannot admit a second holder.
      const created = this.publishExclusive(path, record, "create-then-write");
      if (created === "created") break;
      if (created === "failed") return undefined;
      if (this.reclaimAbandonedLockGuard(path)) continue;
      if (waitMs <= 0 || performance.now() >= deadline) return undefined;
      sleepSync(1);
    }
    activeLockGuards.add(token);
    try {
      return section();
    } finally {
      activeLockGuards.delete(token);
      this.releaseLockGuard(path, record);
    }
  }

  /**
   * Create `path` holding `record` only if nothing is there. The record is written to a private temp
   * file first and hard-linked into place, so no reader ever sees the file empty or partial. Without
   * hard links, "unsupported" is returned, or with `create-then-write` an exclusive create followed by
   * the write is used, which only callers holding the guard (or the guard itself) may rely on.
   */
  private publishExclusive(
    path: string,
    record: string,
    withoutLinks: "unsupported" | "create-then-write" = "unsupported",
  ): "created" | "exists" | "failed" | "unsupported" {
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, record, { flag: "wx" });
      linkSync(tmp, path);
      return "created";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return "exists";
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "ENOSYS") return "failed";
    } finally {
      try { rmSync(tmp, { force: true }); } catch { /* a stray temp file is inert */ }
    }
    if (withoutLinks === "unsupported") return "unsupported";
    let fd: number | undefined;
    try {
      fd = openSync(path, "wx");
      writeFileSync(fd, record); // loops until every byte is written; a short write never counts
      return "created";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "failed";
    } finally {
      try { if (fd !== undefined) closeSync(fd); } catch { /* the record is written */ }
    }
  }

  /** Remove our own guard; a guard someone else now holds is left alone. */
  private releaseLockGuard(path: string, record: string): void {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (readFileSync(path, "utf8") !== record) return;
        rmSync(path);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        // Windows can refuse while another process reads the guard. A guard left behind names this
        // process; the runner breaks it once this process has exited, or itself at its next section.
        sleepSync(1);
      }
    }
  }

  /** True when the guard is gone, or was abandoned and this store (the breaker) has now removed it,
   * so a create can retry. */
  private reclaimAbandonedLockGuard(path: string): boolean {
    let raw: string;
    let ageMs: number;
    try {
      raw = readFileSync(path, "utf8");
      ageMs = Date.now() - statSync(path).mtimeMs;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!this.breakAbandonedLockGuards) return false;
    if (!this.lockGuardHolderGone(parseLockGuard(raw), ageMs)) return false;
    return this.breakLockGuard(path, raw);
  }

  private lockGuardHolderGone(holder: LockGuardRecord | null, ageMs: number): boolean {
    if (!holder || !Number.isSafeInteger(holder.pid) || (holder.pid as number) <= 0 || typeof holder.token !== "string") {
      // Never judged abandoned: damage, or a creator on a filesystem without hard links that is (or
      // was) between its create and its write. Breaking it could admit a second holder; leaving it
      // fails closed until the file is deleted by hand.
      return false;
    }
    const pid = holder.pid as number;
    if (pid === process.pid) return !activeLockGuards.has(holder.token);
    try {
      process.kill(pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return true;
      // EPERM: the process exists but belongs to someone else. Anything unexpected: assume alive.
      if (code !== "EPERM") return false;
    }
    if (ageMs < LOCK_GUARD_ABANDONED_MS || typeof holder.start !== "string") return false;
    const start = processStartTime(pid);
    return start !== null && start !== holder.start;
  }

  /** Remove the abandoned guard `observed` if it is still installed. This store is the only breaker
   * and the guard's holder is gone, so nothing else changes that path: the re-read is a safeguard. */
  private breakLockGuard(path: string, observed: string): boolean {
    try {
      if (readFileSync(path, "utf8") !== observed) return false;
      const aside = `${path}.${process.pid}.${randomUUID()}.broken`;
      renameSync(path, aside);
      try { rmSync(aside, { force: true }); } catch { /* inert once moved aside */ }
      return true;
    } catch {
      return false; // e.g. Windows refusing the rename; a later attempt retries
    }
  }

  /** Take the lock only if no lock file exists, with an exclusive create. A compaction that let the
   * lock go for its copy must never take it back by overwriting or by stale takeover. */
  private acquireFreeLock(id: string, owner: string): boolean {
    const p = this.lockPath(id);
    const published = this.publishExclusive(p, owner);
    if (published === "created") {
      this.forgetLockedHistoryState(id);
      const confirmed = this.confirmPublishedLock(id, owner);
      if (confirmed) {
        this.activeLocks.set(id, owner);
        this.clearUnverifiedLockRelease(id);
      }
      return confirmed;
    }
    if (published !== "unsupported") return false;
    let taken: boolean | undefined;
    try {
      taken = this.withLockGuard(id, () => {
        try {
          statSync(p);
          return false; // someone holds it: never a takeover here
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
        }
        return this.publishExclusive(p, owner, "create-then-write") === "created" && this.touchLock(p);
      });
    } catch {
      return false;
    }
    if (taken) {
      this.forgetLockedHistoryState(id);
      this.activeLocks.set(id, owner);
      this.clearUnverifiedLockRelease(id);
    }
    return taken === true;
  }

  ownsLock(id: string, owner: string): boolean {
    try {
      return readFileSync(this.lockPath(id), "utf8") === owner;
    } catch {
      return false;
    }
  }

  /** True only when the lock file is conclusively absent (ENOENT) or names another owner.
   * Transient read errors (EIO, EACCES, EBUSY) fail closed and keep the active lock pinned. */
  private lockDefinitivelyLost(id: string, owner: string): boolean {
    try {
      return readFileSync(this.lockPath(id), "utf8") !== owner;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  /** Refresh only while `owner` still holds the lock. A stale holder must not overwrite a lock
   * that another process legitimately stole after the stale window elapsed. Only the mtime moves. */
  refreshLock(id: string, owner: string): boolean {
    const p = this.lockPath(id);
    try {
      const refreshed = this.withLockGuard(id, () => {
        try {
          return readFileSync(p, "utf8") === owner && this.touchLock(p);
        } catch {
          return false;
        }
      }) ?? false;
      if (refreshed) {
        this.activeLocks.set(id, owner);
        this.clearUnverifiedLockRelease(id);
      } else if (this.activeLocks.get(id) === owner && this.lockDefinitivelyLost(id, owner)) {
        this.activeLocks.delete(id);
        this.clearUnverifiedLockRelease(id);
        this.evictOverLimitCaches();
      }
      return refreshed;
    } catch {
      return false;
    }
  }

  /** Release the lock ONLY if we still own it — a holder whose lock went stale and was stolen
   * (60s without refresh) must not delete the new owner's lock on its way out. */
  releaseLock(id: string, owner: string): void {
    const p = this.lockPath(id);
    let released: boolean | undefined;
    try {
      released = this.withLockGuard(id, () => {
        try {
          if (readFileSync(p, "utf8") !== owner) return false;
          rmSync(p, { force: true });
          return true;
        } catch {
          return false; // no lock file, or unreadable
        }
      });
    } catch {
      // the lock stays and goes stale; record as unverified so cache eviction can reconcile once I/O recovers
    }
    if (this.activeLocks.get(id) === owner) {
      if (released || this.lockDefinitivelyLost(id, owner)) {
        this.activeLocks.delete(id);
        this.clearUnverifiedLockRelease(id);
      } else {
        this.unverifiedLockReleases.add(id);
        this.unverifiedLockRetryAfter.delete(id);
      }
    }
    if (released) this.forgetLockedHistoryState(id);
    this.withReconcilePass(0, () => this.evictOverLimitCaches());
  }

  /** Cross-process lease for a provider cwd or a cleanup operation. Unlike the turn lock, this is
   * held for the provider process lifetime. A crashed manager's lease is reclaimable only after its
   * exact host PID is conclusively absent; PID reuse therefore fails closed by retaining the tree. */
  acquireWorktreeLease(id: string, owner: string, pid = process.pid): boolean {
    const path = this.worktreeLeasePath(id);
    const record = JSON.stringify({ owner, pid });
    for (let attempt = 0; attempt < 2; attempt++) {
      let fd: number | undefined;
      try {
        fd = openSync(path, "wx", 0o600);
        writeFileSync(fd, record);
        closeSync(fd);
        return true;
      } catch (error) {
        if (fd !== undefined) closeSync(fd);
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      }
      let existingRaw: string;
      let existing: { owner: string; pid: number };
      try {
        existingRaw = readFileSync(path, "utf8");
        existing = JSON.parse(existingRaw) as { owner: string; pid: number };
        if (existing.owner === owner) return true;
        if (typeof existing.owner !== "string" || !Number.isSafeInteger(existing.pid) || existing.pid <= 0) {
          return false;
        }
      } catch {
        return false;
      }
      try {
        process.kill(existing.pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
      }
      try {
        // The dead owner cannot refresh its record. Re-read before removal so a concurrently
        // replaced lease is never unlinked by this stale observer.
        if (readFileSync(path, "utf8") !== existingRaw) return false;
        rmSync(path);
      } catch {
        return false;
      }
    }
    return false;
  }

  /** The current worktree lease record for a session, or null when none is held or it is unreadable. */
  readWorktreeLease(id: string): { owner: string; pid: number } | null {
    try {
      const record = JSON.parse(readFileSync(this.worktreeLeasePath(id), "utf8")) as { owner?: unknown; pid?: unknown };
      if (typeof record.owner !== "string" || !Number.isSafeInteger(record.pid) || (record.pid as number) <= 0) return null;
      return { owner: record.owner, pid: record.pid as number };
    } catch {
      return null;
    }
  }

  /**
   * Hand a lease held by this process from one owner to another without a gap: the file is
   * rewritten in place, so a sibling process never observes it absent. Returns false unless the
   * current record is exactly `{ fromOwner, pid: process.pid }`.
   */
  transferWorktreeLease(id: string, fromOwner: string, toOwner: string): boolean {
    const path = this.worktreeLeasePath(id);
    const current = this.readWorktreeLease(id);
    if (!current || current.owner !== fromOwner || current.pid !== process.pid) return false;
    const staged = `${path}.${process.pid}.${randomUUID()}`;
    try {
      writeFileSync(staged, JSON.stringify({ owner: toOwner, pid: process.pid }), { mode: 0o600 });
      if (readFileSync(path, "utf8") !== JSON.stringify({ owner: fromOwner, pid: process.pid })) {
        rmSync(staged, { force: true });
        return false;
      }
      renameSync(staged, path);
      return true;
    } catch {
      rmSync(staged, { force: true });
      return false;
    }
  }

  releaseWorktreeLease(id: string, owner: string): void {
    const path = this.worktreeLeasePath(id);
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as { owner?: unknown };
      if (record.owner !== owner) return;
      rmSync(path);
    } catch {
      /* absent, unreadable, or concurrently replaced leases remain fail-closed */
    }
  }
}

/** Map persisted metadata to the protocol snapshot the control plane hydrates from. */
const NATIVE_ELICITATION_OVERLAY_PROTOCOL_VERSION = 66;
const NATIVE_SLASH_COMMAND_OVERLAY_PROTOCOL_VERSION = 74;
const MANAGED_BACKGROUND_JOBS_PROTOCOL_VERSION = RUNNER_CAPABILITY_MIN_PROTOCOL.managedBackgroundDelivery;
const BACKGROUND_WORK_TRACKING_PROTOCOL_VERSION = RUNNER_CAPABILITY_MIN_PROTOCOL.backgroundWorkTracking;
const PROVIDER_HISTORY_QUARANTINE_PROTOCOL_VERSION = RUNNER_CAPABILITY_MIN_PROTOCOL.providerHistoryQuarantine;
const WORKTREE_RECOVERY_PROTOCOL_VERSION = RUNNER_CAPABILITY_MIN_PROTOCOL.worktreeRecovery;

/** Bounded projection of the durable quarantine. Sizes and the offending item's position are
 * structural provider evidence; the retained prompt is reported only as a boolean so its text
 * stays on the runner until a recovered session carries it into a composer draft. */
export function providerHistoryQuarantineView(m: SessionMeta): ProviderHistoryQuarantineView | undefined {
  const block = m.providerHistoryBlock;
  if (!block) return undefined;
  return {
    reason: block.reason,
    detectedAt: block.detectedAt,
    ...(block.recoveryTurn === undefined ? {} : { recoveryTurn: block.recoveryTurn }),
    ...(block.recovery === undefined ? {} : { recovery: block.recovery }),
    ...(block.retry ? { retainedPrompt: true } : {}),
  };
}

export function metaToSnapshot(
  m: SessionMeta,
  controlPlaneProtocolVersion: number | null = PROTOCOL_VERSION,
): SessionSnapshot {
  const restartCapability = runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionRestartResume")
    ? { restartResumesConversation: !!restartResumeId(m) } : undefined;
  const nativeElicitation = controlPlaneProtocolVersion != null &&
    controlPlaneProtocolVersion >= NATIVE_ELICITATION_OVERLAY_PROTOCOL_VERSION
    ? m.capabilities?.elicitation
    : undefined;
  // A skill is unambiguous only through runner-minted command authority: a pre-authority peer
  // dispatches by bare name, which a same-named custom prompt would capture.
  const nativeSlashCommands = controlPlaneProtocolVersion != null &&
    controlPlaneProtocolVersion >= NATIVE_SLASH_COMMAND_OVERLAY_PROTOCOL_VERSION
    ? controlPlaneProtocolVersion < SESSION_COMMAND_AUTHORITY_PROTOCOL_VERSION
      ? m.sessionSlashCommands?.filter((command) => command.source !== "skill")
      : m.sessionSlashCommands
    : undefined;
  const config = controlPlaneProtocolVersion != null &&
    controlPlaneProtocolVersion >= RUNNER_CAPABILITY_MIN_PROTOCOL.codexServiceTiers
    ? m.config
    : (({ serviceTier: _serviceTier, ...legacyConfig }) => legacyConfig)(m.config);
  // Travels with the slash commands it qualifies; a client that ignores it sends the token as text.
  const nativeUnsupportedSlashCommands = nativeSlashCommands !== undefined
    ? m.sessionUnsupportedSlashCommands
    : undefined;
  const nativeCapabilities: SessionCapabilityOverlay | undefined =
    nativeElicitation !== undefined || nativeSlashCommands !== undefined
      ? {
          ...(nativeElicitation !== undefined ? { elicitation: nativeElicitation } : {}),
          ...(nativeSlashCommands !== undefined ? { slashCommands: nativeSlashCommands } : {}),
          ...(nativeUnsupportedSlashCommands?.length
            ? { unsupportedSlashCommands: nativeUnsupportedSlashCommands }
            : {}),
        }
      : undefined;
  const providerCapabilities = m.driver === "acp" ? m.capabilities : nativeCapabilities;
  const agentCapabilities = providerCapabilities || restartCapability
    ? { ...providerCapabilities, ...restartCapability } : undefined;
  return {
    id: m.sessionId,
    controlPlaneLaunchId: m.controlPlaneLaunchId,
    ...(runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionRoleConversion") &&
      m.roleConversion && m.roleConversion.state !== "retiring" ? {
        roleConversionReceipt: { conversionId: m.roleConversion.command.conversionId, state: m.roleConversion.state },
      } : {}),
    workspaceId: m.workspaceId,
    agentId: m.agentId,
    providerAccountId: m.providerAccountId,
    providerAccountLabel: m.providerAccountLabel,
    providerAccountAutomaticallySelected: runnerSupportsProtocol(
      controlPlaneProtocolVersion,
      "automaticProviderAccountSwitch",
    ) ? m.providerAccountAutomaticallySelected : undefined,
    providerAccountSwitchFailure: controlPlaneProtocolVersion != null &&
      controlPlaneProtocolVersion >= RUNNER_CAPABILITY_MIN_PROTOCOL.sessionProviderAccountSwitch
      ? m.providerAccountSwitchFailure ?? null
      : undefined,
    ...(runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionLocationSwitchLive") ? {
      locationSwitch: m.pendingLocationSwitch
        ? { state: "pending" as const, repository: m.pendingLocationSwitch.repository, workspaceId: m.pendingLocationSwitch.workspaceId,
            locationName: m.pendingLocationSwitch.locationName, at: m.pendingLocationSwitch.requestedAt }
        : m.locationSwitchFailure ?? null,
    } : {}),
    ...(runnerSupportsProtocol(controlPlaneProtocolVersion, "providerHomeLaunchRefusals")
      ? { providerHomeRefusal: m.providerHomeRefusal
        ? runnerSupportsProtocol(controlPlaneProtocolVersion, "providerHomeRecoveryDetails")
          ? m.providerHomeRefusal
          : (({ cause: _cause, ...coarse }) => coarse)(m.providerHomeRefusal)
        : null }
      : {}),
    // Absent before version negotiation and for older control planes; null is "no profile".
    ...(runnerSupportsProtocol(controlPlaneProtocolVersion, "providerProfiles")
      ? { providerProfileId: m.providerProfileId ?? null }
      : {}),
    title: m.title,
    titleSource: m.titleSource,
    providerUpdatedAt: m.providerUpdatedAt,
    status: m.status,
    capacityWait: runnerSupportsProtocol(controlPlaneProtocolVersion, "machineRunnerCapacity")
      ? m.capacityWait
      : undefined,
    ...(m.status === "failed" && m.launchFailure ? { launchFailure: m.launchFailure } : {}),
    driver: m.driver,
    useWorktree: m.worktreePath != null,
    worktreePath: m.worktreePath,
    worktrees: runnerSupportsProtocol(controlPlaneProtocolVersion, "worktreeTeardownPorts")
      ? m.worktrees
      : runnerSupportsProtocol(controlPlaneProtocolVersion, "worktreeSetup")
        ? m.worktrees?.map(({ teardown: _teardown, portBlock: _portBlock, ...worktree }) => worktree)
        : m.worktrees?.map(({ setup: _setup, teardown: _teardown, portBlock: _portBlock, ...worktree }) => worktree),
    executionTarget: m.executionTarget,
    executionHandoff: m.executionHandoff,
    workspacePath: m.repoPath, // the box's launch dir — lets the CP restart ad-hoc/box-owned sessions
    config,
    resolvedModel: m.resolvedModel,
    acpSessionContext: m.acpSessionOverrides,
    // ACP owns complete per-session controls. Native drivers publish session overlays and lifecycle facts;
    // their model/effort/mode/modalities remain live runner-catalog truth after CLI upgrades.
    agentCapabilities,
    preview: m.preview,
    pendingApproval: m.pendingApproval,
    // A supporting peer always hears the current truth, including its absence: `null` is how a
    // restart onto a fresh provider conversation clears the control plane's guard. `undefined` is
    // reserved for peers and registration snapshots that carry no information at all.
    historyQuarantine: controlPlaneProtocolVersion != null &&
      controlPlaneProtocolVersion >= PROVIDER_HISTORY_QUARANTINE_PROTOCOL_VERSION
      ? providerHistoryQuarantineView(m) ?? null
      : undefined,
    worktreeRecovery: controlPlaneProtocolVersion != null &&
      controlPlaneProtocolVersion >= WORKTREE_RECOVERY_PROTOCOL_VERSION
      ? m.worktreeRecovery ?? null
      : undefined,
    backgroundWorkState: m.backgroundWorkState,
    backgroundWorkTracking: controlPlaneProtocolVersion != null &&
      controlPlaneProtocolVersion >= BACKGROUND_WORK_TRACKING_PROTOCOL_VERSION
      ? (m.driver === "claude-code" ? "managed" : "untracked")
      : undefined,
    backgroundJobs: controlPlaneProtocolVersion != null &&
      controlPlaneProtocolVersion >= MANAGED_BACKGROUND_JOBS_PROTOCOL_VERSION &&
      m.backgroundJobs !== undefined
      ? m.backgroundJobs.map((job) => ({
          id: job.id,
          parentTurnId: job.parentTurnId,
          runnerId: job.runnerId,
          workspaceId: job.workspaceId,
          launchType: job.launchType,
          registeredAt: job.registeredAt,
          terminalStatus: job.terminalStatus,
          terminalObservedAt: job.terminalObservedAt,
          continuationRequired: job.continuationRequired,
          continuationId: job.continuationId,
          continuationQueuedAt: job.continuationQueuedAt,
          continuationSubmittedAt: job.continuationSubmittedAt,
          continuationAcceptedAt: job.continuationAcceptedAt,
          ...(runnerSupportsProtocol(controlPlaneProtocolVersion, "backgroundRetryExhaustion") &&
              job.continuationRetryExhaustedAt != null
            ? { continuationRetryExhaustedAt: job.continuationRetryExhaustedAt } : {}),
          continuationMissingResultAt: runnerSupportsProtocol(
            controlPlaneProtocolVersion,
            "backgroundMissingResultRecovery",
          ) ? job.continuationMissingResultAt : undefined,
          assistantResultPersistedAt: job.assistantResultPersistedAt,
          endedBy: job.endedBy && runnerSupportsProtocol(controlPlaneProtocolVersion, "backgroundJobEndedBy")
            ? projectBackgroundJobEnd(job.endedBy)
            : undefined,
          ...(job.replacesJobId ? { replacesJobId: job.replacesJobId } : {}),
        }))
      : undefined,
    tokensIn: m.tokensIn,
    tokensOut: m.tokensOut,
    contextTokensUsed: m.contextTokensUsed,
    contextWindow: m.contextWindow,
    costUsd: m.costUsd,
    // Registration precedes negotiation and is where a reconnect prices unseen usage, so it always
    // carries the entries; an older control plane ignores the field.
    ...(Array.isArray(m.ratePricedUsage) &&
        (controlPlaneProtocolVersion === null || runnerSupportsProtocol(controlPlaneProtocolVersion, "ratePricedSnapshotUsage"))
      ? { ratePricedUsage: m.ratePricedUsage,
          ...(m.acknowledgedCostUsd === undefined ? {} : { acknowledgedCostUsd: m.acknowledgedCostUsd }) } : {}),
    ...(m.costReconciliationRevision ? { costReconciliationRevision: m.costReconciliationRevision } : {}),
    ...(m.costReconciliationIdentity ? { costReconciliationIdentity: m.costReconciliationIdentity } : {}),
    ...(m.costReconciliationDeltaUsd !== undefined ? { costReconciliationDeltaUsd: m.costReconciliationDeltaUsd } : {}),
    ...(m.costReconciliationRepairId ? { costReconciliationRepairId: m.costReconciliationRepairId } : {}),
    ...(m.driver === "claude-code" && m.claudeUsageCheckpoint?.accountingScope ? { costIsEstimate: true as const } : {}),
    adopted: isAdoptedSession(m),
    seq: m.seq,
    historyEpoch: m.logEpoch ?? 0,
    ...(runnerSupportsProtocol(controlPlaneProtocolVersion,"campaignBudgetAdmission") &&
        ["completed","failed","stopped"].includes(m.status) && m.campaignBudgetCheckpoint?.generation===m.campaignBudgetDispatch?.generation &&
        (m.retiringProviderGeneration===undefined || m.retiringProviderGeneration!==m.campaignBudgetDispatch?.generation)
      ? {campaignBudgetCheckpoint:m.campaignBudgetCheckpoint}:{}),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}
