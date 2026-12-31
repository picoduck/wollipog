/**
 * The Driver abstraction. SessionManager talks only to this interface, so the
 * runner can drive an agent over ACP (AcpDriver) or via a native CLI harness
 * (ClaudeCodeDriver, CodexDriver) interchangeably. Every driver emits the same
 * normalized SessionEventPayload stream the control plane + UI already consume.
 */

import type {
  AgentCapabilities,
  AgentSlashCommand,
  AcpRuntimeCapabilities,
  AgentContext,
  PromptImage,
  SessionConfig,
  SessionEventPayload,
  AcpSessionContextConfig,
  FullControlAutomaticResponse,
} from "@wollipog/protocol";
import type { SpawnIsolation } from "../spawn.js";
import type { ManagedWorktreeProtection } from "../managed-worktree-protection.js";
import type { PoisonedProviderHistory } from "./poisoned-provider-history.js";
import type { ProviderRejectionShape } from "./provider-rejection-shape.js";
import type { CodexPromptTemplate } from "../discovery/codex-prompts.js";

declare const preparedDriverCommandBrand: unique symbol;

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

export interface AcpSessionState {
  capabilities: AgentCapabilities;
  config: SessionConfig;
  /** Native Auto was requested, but this Antigravity process is in interactive Default. */
  antigravityAutoFallback?: true;
}

export interface DriverCommandInput {
  commandName: string;
  argumentText: string;
  executionMode: "passthrough" | "structured";
  /** Catalog source of the authorized command; distinguishes same-named prompts and skills. */
  commandSource?: AgentSlashCommand["source"];
}

/** Opaque, single-use provider command prepared synchronously by the owning driver. The session
 * manager cannot fabricate one from client-controlled command text. */
export interface PreparedDriverCommand {
  readonly [preparedDriverCommandBrand]: true;
  readonly commandName: string;
  readonly argumentText: string;
  readonly executionMode: "passthrough" | "structured";
  readonly commandSource?: AgentSlashCommand["source"];
}

/** Content-safe identity for one exact admitted and successful command recovered from
 * provider-owned history. Raw output stays provider-local; callers must independently bind this
 * item to the external system's authoritative result before changing durable workflow state. */
export interface CompletedCommandReconciliationProof {
  commandDigest: string;
  providerThreadId: string;
  providerTurnId: string;
  providerAdmissionItemId?: string;
  providerItemId: string;
}

/** Runner-log receipt that can replace a provider-native MCP admission item. The session manager
 * derives this only from an exact Guardian review recorded after the durable action-arm fence. */
export interface CompletedCommandReconciliationFence {
  providerThreadId: string;
  providerTurnId: string;
  providerItemId: string;
}

export interface DriverSteerInput {
  submissionId: string;
  text: string;
  images?: PromptImage[];
  /** Absolute deadline for the whole steering submission, computed once at admission. */
  deadlineAt: number;
  /** Exact provider receipt, including after the initial result; never a stdin write receipt. */
  onLateAccepted?: (providerTurnId: string) => void;
}

/** Preserve the provider-delivery boundary: only a confirmed response is accepted, while a
 * transport failure after a possible write remains uncertain and must never be auto-replayed. */
export type DriverSteerResult =
  | { outcome: "accepted"; providerTurnId: string }
  | { outcome: "no_active_turn"; reason: string }
  | { outcome: "stale_turn"; reason: string }
  | { outcome: "rejected"; reason: string }
  | { outcome: "uncertain"; reason: string };

export type DriverBackgroundLaunchType = "agent" | "shell" | "monitor" | "workflow" | "unknown";

export interface DriverBackgroundJob {
  id: string;
  toolUseId?: string;
  launchType: DriverBackgroundLaunchType;
  startedAt: number;
  outputFile?: string;
}

export interface DriverBackgroundTerminalJob extends DriverBackgroundJob {
  status: "completed" | "failed" | "killed";
  terminalAt: number;
  /** True only when the terminal observation arrived outside a provider turn. */
  continuationRequired: boolean;
  /** Set only on a job the runner ended through `endBackgroundWork`, never on a provider report. */
  endedByRunner?: true;
  /** Set only when the provider reported the job ended after `stopBackgroundJob` had already
   * answered `unconfirmed` for it (#1849): the stop was carried out late, so it is still the
   * requester's stop. Never set for a stop the provider made on its own. */
  stopConfirmedLate?: true;
  /** Set only when the model ended the job with its own stop tool during a provider turn (#1855).
   * The model already knows, so the job needs no continuation and nothing is left to deliver. */
  stoppedByModel?: true;
}

/** What `endBackgroundWork` did. `none` means nothing was unfinished once receipts were read. */
export type DriverBackgroundWorkEndResult =
  | { status: "ended"; jobs: DriverBackgroundTerminalJob[] }
  | { status: "none" }
  | { status: "refused"; reason: "turn_active" | "no_live_process" };

/** What `stopBackgroundJob` did (#1780). `finished`: the job ended on its own before the stop
 * landed. `not_running`: the driver holds no such unfinished job. `not_owned`: the job is not one
 * the live process launched (a seed from before a restart, or an unconfirmed launch).
 * `unconfirmed`: the provider gave no proof in time that the job ended, so it is left as it was;
 * a later report that it ended still records it as killed. */
export type DriverBackgroundJobStopResult =
  | { status: "stopped"; job: DriverBackgroundTerminalJob }
  | { status: "finished"; job: DriverBackgroundTerminalJob }
  | { status: "not_running" }
  | {
      status: "refused";
      reason: "no_live_process" | "not_owned" | "in_progress" | "provider_rejected" | "unconfirmed";
    };

export interface DriverBackgroundWorkUpdate {
  state: "running" | "orphaned" | null;
  pendingTaskIds: string[];
  /** Complete runner-observed pending set, used to durably register work before detachment. */
  jobs?: DriverBackgroundJob[];
  /** Newly terminal jobs; an idle observation becomes an all-pending-work continuation barrier. */
  terminalJobs?: DriverBackgroundTerminalJob[];
  /** Pending ids re-observed from this live provider process, excluding restart seed state. */
  observedTaskIds?: string[];
  oldestPendingAt?: number;
  reason?: "ceiling" | "shutdown" | "process_exit";
}

/** Runner-local provider payload. It is normalized and stripped of account identity before any
 * control-plane transport; drivers intentionally do not know the source/runner wire identity. */
export interface DriverSubscriptionUsageUpdate {
  provider: "codex" | "claude";
  /** `response_observed` carries no payload. It only proves the provider answered, which is what
   * separates a source that has never run from one whose provider reports no allowances at all. */
  kind: "full" | "sparse" | "response_observed";
  payload?: unknown;
}

export interface DriverCallbacks {
  /** Negotiated control-plane capability; absence retains legacy request replacement. */
  supportsWorkerAttention?: () => boolean;
  /** Negotiated control-plane capability: provisional live Claude usage is netted at settlement. */
  supportsLiveClaudeUsage?: () => boolean;
  onEvent: (payload: SessionEventPayload) => void;
  onClaudeUsageCheckpoint?: (checkpoint: import("./claude-usage-accounting.js").ClaudeUsageCheckpoint) => void;
  onStderr: (text: string) => void;
  onExit: (code: number | null) => void;
  /** Claude-only lifecycle signal. The session manager persists it before process teardown. */
  onBackgroundWork?: (update: DriverBackgroundWorkUpdate) => void;
  /** Exact provider input acknowledgement for the currently active prompt. */
  onPromptAccepted?: () => void;
  /** A persistent provider began or settled a turn without a runner prompt owning it. The session
   * manager uses this to keep status, approvals, and governance aligned with the live turn. */
  onProviderInitiatedTurn?: (state: "started" | "settled", turnId: string) => void;
  /** Live observation only, without a durable job, stop authority or delivery promise. */
  onProviderActivity?: (running: boolean) => void;
  /** The provider proved that its resumable conversation coordinate exists. Drivers must not
   * emit this for a locally minted id until provider initialization confirms it. */
  onSessionEstablished?: (providerSessionId: string) => void;
  /** Provider-confirmed account readiness changes; credentials and identity never cross here. */
  onAuthStatus?: (status: "authenticated" | "unauthenticated") => void;
  /** A harness request proved that its provider credentials need user action. Raw provider text
   * stays inside the driver because it can contain secrets or authorization URLs. */
  onAuthenticationFailure?: () => void;
  /** The provider rejected an item already stored in its own conversation history, before
   * inference. That thread can never accept another turn, so the manager must quarantine it
   * instead of retrying, continuing, or compacting. Structure only: the offending value stays
   * inside the driver. */
  onProviderHistoryUnrecoverable?: (detail: PoisonedProviderHistory) => void;
  /** The provider rejected an indexed item in the request that the history classifier does not
   * recognize. Evidence only: it changes nothing about how the error is handled, and carries a
   * content-free structural shape rather than the provider's message. */
  onUnclassifiedProviderRejection?: (shape: ProviderRejectionShape) => void;
  onAcpCapabilities?: (capabilities: AcpRuntimeCapabilities) => void;
  /** Session-scoped ACP controls/config; never merge these onto the agent row because two live
   * sessions may advertise different modes or commands. */
  onAcpSessionState?: (state: AcpSessionState) => void;
  /** The agent accepted the prompt that carried `acpConversationHandoff`. */
  onConversationHandoffDelivered?: () => void;
  /** The driver's complete invocable session command catalog changed. */
  onSessionCommands?: (commands: AgentSlashCommand[]) => void;
  /** Claude Code reported its session command catalog in a `system/init` message (#1224). The
   * session manager merges it with the disk scan; it arrives on every launch, resume and fork, and
   * again on each one-shot turn. `null` is an init without the list (a Claude Code release that
   * predates it), which returns the session to its disk-only catalog. */
  onClaudeInitCatalog?: (catalog: import("../discovery/claude-slash-catalog.js").ClaudeInitCatalog | null) => void;
  /** Authoritative context gauge: the effective context window the provider is serving plus its
   * current occupancy when known (stable ACP usage; Claude's terminal `result.modelUsage` and last
   * request size), with optional cumulative USD cost. Omitted occupancy leaves the prior gauge. */
  onAcpUsage?: (usage: { contextTokensUsed?: number; contextWindow: number; costUsd?: number }) => void;
  /** Bounded stable provider metadata; null title is the protocol's explicit clear operation. */
  onAcpSessionInfo?: (info: { title?: string | null; providerUpdatedAt?: string }) => void;
  /** Exact provider model resolved from a selected alias for the active native session. */
  onModelResolved?: (model: string) => void;
  /** Provider-reconciled Codex thread service tier. Null clears an unsupported or inherited tier. */
  onServiceTierResolved?: (serviceTier: string | null) => void;
  /** Provider-owned account usage observed on an already-running process. */
  onSubscriptionUsage?: (update: DriverSubscriptionUsageUpdate) => void;
  /** Session-scoped steering availability changed after launch (for example, a persistent
   * transport circuit fell back to a one-shot provider process). */
  onSteeringAvailability?: (available: boolean) => void;
  /** The live provider turn coordinate changed; refresh queue admission immediately. */
  onSteeringTurnChanged?: () => void;
  /** Whether this session may offer prompt suggestions (#5536): its user wants them, a person converses
   * in it, and the control plane relays them. It can change while the provider runs, so read it at
   * each launch and each turn rather than keeping a copy. */
  promptSuggestionsEnabled?: () => boolean;
  /** Whether the executable this session launches next takes the provider's prompt suggestion flag
   * (#5538). The file can change while the session is open, so read it at each launch. */
  promptSuggestionsSupported?: () => boolean;
  /** The runner's id for the turn the provider is on now, or finished last. Read it when that turn's
   * result arrives, before reporting the result or asking for a suggestion, and keep it: by the time a
   * suggestion arrives another turn may have started, or even finished. */
  promptSuggestionTurn?: () => string | undefined;
  /** The provider suggests this as the user's next message after turn `turnId`, the value
   * `promptSuggestionTurn` gave for it. Call it as late as you like: a suggestion that outlives its
   * turn is dropped, as is one that is not a single line of 1 to 240 characters. */
  onPromptSuggestion?: (text: string, turnId: string) => void;
}

export interface DriverOptions {
  /** Runner-owned private runtime leaf, writable only for sandboxed native Codex sessions. */
  codexRuntimeDirectory?: string;
  /** Deferred inline `hooks/list` verification contract for `codex-app-server` launches (ADR 0012). */
  codexGuardVerification?: import("../hook-settings.js").CodexDriverGuardVerification;
  processOwnership?: import("../provider-process-ownership.js").ProviderProcessOwner;
  /** Durable parent for every process owned by one unprotected writer. */
  reviewWriterCgroup?: import("../linux-cgroup.js").LinuxCgroupGroup;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** ACP only: inherited variables the agent must not see, from the agent's credential context. */
  scrubInheritedEnv?: string[];
  /** ACP only: narrow handling for one agent (see `acp-compatibility.ts`). */
  acpCompatibility?: import("../acp-compatibility.js").AcpCompatibility;
  projectMemoryDirectory?: string;
  /** Non-secret per-turn notes (artifact capability/policy, then zsh rules when commands run in zsh),
   * re-created at launch/resume. */
  artifactGuidance?: string;
  config: SessionConfig;
  orchestrator?: { strictProjectIsolation: boolean; integrationIsolation?: boolean; issueNumbers?: number[]; issueScope?: import("@wollipog/protocol").CampaignIssueScope };
  context: AgentContext;
  /** Optional discovery-verified flags/modes. Absent only for legacy runners/sessions. */
  capabilities?: AgentCapabilities;
  /** An agent-native session/thread id to resume (Claude UUID, Codex thread id, or ACP session id). */
  resumeId?: string;
  agentVersion?: string;
  /** Refresh runner-owned hooks against the current mode and registration before each spawn. */
  prepareClaudeHooks?: (config: SessionConfig) => { args: string[]; managerRequired: boolean };
  claudeUsageCheckpoint?: import("./claude-usage-accounting.js").ClaudeUsageCheckpoint;
  /** Live request usage already published after `claudeUsageCheckpoint`, awaiting settlement. */
  claudeLiveUsage?: import("./claude-usage-accounting.js").ClaudeLiveUsage;
  /** A restart cut a republication of that window short: part of it is accounted, and the
   * checkpoint that would have closed it was never journaled (#4069). */
  claudeRepublicationInterrupted?: boolean;
  /** Runner-owned session directory used for bounded hold sentinels and lifecycle reconciliation. */
  sessionStateDir?: string;
  /** Durable Claude task ids that a resumed transport must reconcile before declaring quiescence. */
  initialBackgroundTaskIds?: string[];
  /** Task ids (and `tool:` aliases) the session already recorded as ended (#3752). A relaunched
   * transport never treats them as pending again, whatever Claude reports for them afterwards. */
  endedBackgroundTaskIds?: string[];
  acpSessionContext?: AcpSessionContextConfig;
  /** ACP only: how suggestions are requested for this session, which its own process can't answer (Google
   * Antigravity, #5541). */
  promptSuggestions?: PromptSuggestionSource;
  /** Name of the runner's per-launch server, separate from user-supplied ACP context. */
  acpAgentControlServerName?: string;
  antigravitySkills?: { home: string; dataDir: string; digest(name: string): string | undefined };
  /** Sent once, ahead of the first prompt of a fresh ACP conversation that replaces a resume the
   * agent cannot make in this folder (Google Antigravity): the conversation so far. */
  acpConversationHandoff?: string;
  /** The folder the conversation named by `resumeId` was created in, as the runner recorded it.
   * Google Antigravity runs a Cwd-less command there, so a resume vouches for it only when it
   * equals the launch cwd. */
  acpResumedConversationCwd?: string;
  isolation?: SpawnIsolation;
  /** Runner-private durable descendant marker for one managed worktree. */
  descendantMarker?: string;
  /** Live runner-owned roots whose retirement must stay behind the managed discard lifecycle. */
  managedWorktreeProtections?: () => ManagedWorktreeProtection[];
  /**
   * The runner's hook state directory. A Codex launch denies it at the OS level through a
   * permission profile (#1336), which is the only control in `provider` mode, where the runner
   * sandboxes nothing. Absent on runners that provision no hook state.
   */
  hookStateDir?: string;
  /** Codex App Server: custom prompts discovered for this launch, bodies included. */
  codexPrompts?: readonly CodexPromptTemplate[];
  /** A review session (#3368): the driver applies the read-only review parameters and keeps the
   * turn's final structured output for `reviewOutput()`. */
  review?: boolean;
}

export type { ProviderFailureCategory } from "./provider-failure.js";

/** One request for a suggested follow-up (#5539). `prompt` asks for the answer's JSON. */
export interface PromptSuggestionRequest {
  prompt: string;
  /** Aborted when the suggestion is no longer wanted or its time is up. Stop the provider's request
   * at once, and never make the next turn wait for that. */
  signal: AbortSignal;
}

/** What a request used, as its driver reports a turn's usage. */
export type PromptSuggestionUsage = Omit<import("@wollipog/protocol").PromptSuggestionUsageRecord, "id" | "at">;

export interface PromptSuggestionAnswer {
  /** The provider's whole answer, or null when it gave none or tried to use a tool. */
  text: string | null;
  /** Reported whether or not the answer is used. */
  usage?: PromptSuggestionUsage;
}

/** Answers a driver's suggestion requests outside its own process. */
export interface PromptSuggestionSource {
  available(): boolean;
  request(request: PromptSuggestionRequest): Promise<PromptSuggestionAnswer>;
}

export interface Driver {
  /** PID of the underlying process (for process_status), if currently spawned. */
  readonly pid: number | undefined;

  /** Protocol handshake / auth check. Resolves when ready to accept newSession. */
  initialize(): Promise<void>;

  /** Begin a logical session at cwd; returns the agent-native session id. */
  newSession(cwd: string): Promise<string>;

  /** The agent-native resumable id (claude UUID / codex threadId / acp sessionId), or null if not
   * yet established, known, or resumable. Captured into the box session store once established. */
  agentSessionId(): string | null;

  /** Whether this process can answer `requestPromptSuggestion` now. False for good once the provider
   * has shown it can't. A provider that suggests by itself (Claude Code) has neither method. */
  canRequestPromptSuggestion?(): boolean;
  /** The model the next request would use, from a driver whose provider may not cache a repeated prefix.
   * Two requests in a row without cached input for that model are the last ones it gets (#5540). */
  promptSuggestionModel?(): string | null;
  /** Ask the provider, beside the conversation, for the person's likely next message after the turn that
   * just finished. It must leave the conversation, its context use and its turns unchanged. A rejection
   * means no suggestion; the runner never asks twice for a turn. */
  requestPromptSuggestion?(request: PromptSuggestionRequest): Promise<PromptSuggestionAnswer>;
  /** Whether provider work outlives the turn that just settled, once that is known. For a provider that
   * reports it through `onProviderActivity` only some time after the turn. While it can't tell, this stays
   * unanswered: a failed check is not a finished one. When `signal` aborts, answer true and keep nothing. */
  providerActivitySettled?(signal?: AbortSignal): Promise<boolean>;

  /** Provider-native id of the most recently started turn, when the driver exposes one. */
  agentTurnId?(): string | null;
  /** Output-independent provider admission check before the runner appends its arming fence. */
  workflowActionAdmissionRefusal?(occurrenceId: string, commandDigest: string): string | null;

  /** Why the turn that just settled produced no output, in the provider's own words. Only set for
   * a turn the provider itself ended in error; the session manager attaches it to the durable
   * receipt so a scheduler sees the cause instead of a bare stop reason. */
  lastTurnError?(): string | null;
  /** Review sessions: the last completed turn's final structured output, exactly as returned. */
  reviewOutput?(): string | null;
  /** Review sessions: what the harness reported about the last turn's policy (#3369). */
  reviewDiagnostics?(): { permissionDenials?: number; modelOk?: boolean | null };
  /** Reliable provider evidence for the exact runner turn; null preserves diagnostic fallback.
   * Optional for older drivers. It must reset before submission and ignore unrelated turns. */
  lastTurnFailureCategory?(): import("./provider-failure.js").ProviderFailureCategory | null;
  /** The provider provably never started a turn for the prompt that just settled: it rejected the
   * submission itself, or the driver refused to send it. False whenever delivery is uncertain. */
  lastPromptUndelivered?(): boolean;
  /** Active steering coordinate, never a retained completed-turn checkpoint. */
  activeSteeringTurnId?(): string | null;

  /** Mint a provider-native conversation fork through the completed turn. */
  forkSession?(
    lastTurnId: string,
    cwd: string,
    options?: ForkSessionOptions,
  ): Promise<string>;

  /** Best-effort provider cleanup for a fork that failed before becoming a manager session. */
  archiveSession?(threadId: string): Promise<void>;

  /** Run one user turn to completion; resolves with the stop reason. */
  prompt(text: string, images?: PromptImage[], slashCommand?: string): Promise<StopReason>;

  /** Validate and bind a runner-authorized provider command without suspending. Unsupported
   * transports omit both command methods, and structured execution must fail closed. */
  prepareCommand?(input: DriverCommandInput): PreparedDriverCommand;

  /** Begin an already-prepared provider command synchronously. The returned promise represents
   * turn completion; implementations must reject tokens not minted by this exact driver. */
  invokeCommand?(command: PreparedDriverCommand): Promise<StopReason>;

  /** Read provider-owned history without executing anything and prove exactly one successful
   * occurrence of the supplied command. Unsupported providers omit this method. */
  reconcileCompletedCommand?(
    occurrenceId: string,
    command: string,
    fence?: CompletedCommandReconciliationFence,
    onFailure?: (reason: string) => void,
  ): Promise<CompletedCommandReconciliationProof | null>;

  /** Incorporate input into the currently active provider turn when the transport can receipt it. */
  steer?(input: DriverSteerInput): Promise<DriverSteerResult>;

  /** Update model/effort/permission for subsequent turns (applied on next turn). */
  setConfig(config: SessionConfig): void | Promise<void>;

  /** Whether the turn running now accepts a request to run one command outside its sandbox, from the
   * policy that turn was started with. Drivers without such a request omit this method. */
  commandApproval?(): import("../browser-preflight.js").CommandApproval;

  /** Interrupt the in-flight turn (best-effort). */
  cancel(): void;

  /** How long a queued worktree or account handoff may wait on this provider's unfinished
   * background work before the runner ends that work (#1778). `0` disables the bound. Drivers that
   * cannot end background work omit it together with `endBackgroundWork`. */
  readonly handoffWaitMaxMs?: number;

  /** End every unfinished background job the live provider process owns, between turns. A job
   * whose receipt shows it already finished is reported as such; every other one is reported as
   * `killed` with `endedByRunner`, and none of them is left for orphan recovery. */
  endBackgroundWork?(): Promise<DriverBackgroundWorkEndResult>;

  /** End one unfinished background job by id without retiring the provider process, so the
   * conversation and every other job keep running (#1780). The ended job is reported as `killed`
   * with `endedByRunner`. Drivers that cannot end a single job omit it. */
  stopBackgroundJob?(jobId: string): Promise<DriverBackgroundJobStopResult>;

  /** Whether a provider process is running that takes the next prompt without a new spawn (#3542).
   * False means the next turn launches a process from this instance's stored launch settings, such
   * as its isolation bind list. Drivers that cannot tell omit it, and callers treat that as live. */
  providerProcessLive?(): boolean;

  /** Answer a pending permission/approval request surfaced via onEvent. Returns true iff a
   * live ask was answered (the response reached the agent); false = nothing was waiting
   * (unknown id / process gone) — the caller must surface that instead of pretending the
   * decision landed. `automaticResponse` is present only on a Full Control policy decline (#4063);
   * a driver whose provider result carries text says so instead of naming a person. */
  resolvePermission(requestId: string, optionId: string | null, automaticResponse?: FullControlAutomaticResponse): boolean;
  /** Delegated selections cannot reach a parked callback after its pending evidence is displaced. */
  readonly requiresCurrentDelegatedPermission?: boolean;

  /** Answer a structured agent question (question_request event). Answers are keyed by
   * AgentQuestion.id verbatim. Explicit action distinguishes an accepted all-optional form from
   * dismissal; absent action retains the legacy empty-map convention. Same truthiness contract
   * as resolvePermission. Optional — only drivers with a question channel implement it. */
  answerQuestion?(
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: "submit" | "dismiss",
    automaticResponse?: FullControlAutomaticResponse,
  ): boolean;

  /** Sign out through a negotiated provider capability. Unsupported drivers omit this method. */
  logout?(): Promise<void>;

  /** Close the active provider session before process disposal when negotiated. */
  close?(): Promise<boolean>;

  /** Dispose the process tree and reject in-flight work. Explicit user lifecycle actions request
   * an immediate kill; runner shutdown may allow a provider-specific graceful interval. */
  dispose(options?: { forceImmediate?: boolean }): void;
  /** After dispose() (`terminate: true`) or after this instance reported its own exit
   * (`terminate: false`): true only when every process the instance started, with all their
   * descendants, is proven gone (see ProviderProcessLedger). Memoized and never rejects. A driver
   * that cannot prove this omits the method, and its provider-HOME reference is kept. */
  proveProcessTreeExit?(options: { terminate: boolean }): Promise<boolean>;
}

/** Options for one provider-native conversation fork. */
export interface ForkSessionOptions {
  isolation?: SpawnIsolation;
  descendantMarker?: string;
  /** Learns about every process the fork itself starts (#3238). Each proof settles after that
   * process finished and is true only when its complete process tree is proven gone. A driver
   * that does not report its fork processes leaves the caller nothing to prove with, so a caller
   * holding a provider-HOME reference for the fork keeps it whenever no proof arrived. */
  onProcess?(proof: Promise<boolean>): void;
}
