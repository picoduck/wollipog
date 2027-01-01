import { scopePatternMatches } from "@wollipog/protocol/approval-policy";
import { sessionSpawnSafetyPolicy } from "./policy-engine.js";
import { createHash } from "node:crypto";
import { projectBackgroundRetryExhaustionForUi } from "./background-retry-exhaustion-compatibility.js";
import { projectCampaignStatusForUi } from "./campaign-status-compatibility.js";
/**
 * Connection hub. Two responsibilities:
 *  1. Track live runner websockets so the control plane can ROUTE commands
 *     (start_session, prompt, …) down to the runner that owns a session.
 *  2. Fan UI-relevant changes (runner/session/run upserts + events) out to every
 *     connected UI websocket, and serve an initial snapshot to new UI clients.
 *
 * The DB is the source of truth; the hub broadcasts deltas built from it.
 */

import { MAX_SKILL_REPORT_REQUESTS, SKILL_REPORT_REQUEST_LIFETIME_MS, runnerSupportsProtocol, PROJECT_MEMORY_MIN_PROTOCOL, SESSION_SUMMARY_UI_PROTOCOL, isTerminal, isTerminalDurableDeliveryState,
  MAX_UI_SUBSCRIPTION_UPDATES_PER_WINDOW, SESSION_UPSERT_BACKGROUND_REUSE_UI_PROTOCOL, UI_SUBSCRIPTION_RATE_WINDOW_MS } from "@wollipog/protocol";
import type {
  ArtifactUploadPreference,
  ControlPlaneToRunner,
  ControlPlaneToUi,
  ProjectMemorySharing,
  AdoptSessionResultMessage,
  GitActionResultMessage,
  GenerateSessionTitleResultMessage,
  EditQueuedPromptResultMessage,
  SessionNamingCustomModelResultMessage,
  SessionWorktreeResultMessage,
  WorkspaceWorktreeSetupResultMessage,
  ForkResultMessage,
  HostActionResultMessage,
  InterruptTurnResultMessage,
  StopBackgroundJobResultMessage,
  ReleaseQueueHoldResultMessage,
  RunSessionNowResultMessage,
  ListDirectoryResultMessage,
  ListExternalSessionsResultMessage,
  ListSessionFilesResultMessage,
  LogoutAgentResultMessage,
  SwitchSessionProviderAccountResultMessage,
  AssistantHarnessReadinessResult,
  SessionRoleResultMessage,
  InspectProviderAuthenticationResultMessage,
  SelectProviderAuthenticationAccountResultMessage,
  AcpRegistryApprovalResultMessage,
  PromptSuggestion,
  QueuedPromptView,
  ReadQueuedPromptResultMessage,
  ReadSessionFileResultMessage,
  SearchWorkspaceReferencesResultMessage,
  CreateWorkspaceReferenceResultMessage,
  ReprocessSessionResultMessage,
  ResolveSteeringAttemptResultMessage,
  RewindResultMessage,
  ShellOpenResultMessage,
  SkillsStateMessage,
  PendingSkillReportRequest,
  SkillSnapshotResultMessage,
  SkillAdoptionResultMessage,
  SkillAdoptionRecoveryResultMessage,
  SkillDriftResultMessage,
  SkillKeptAsideResultMessage,
  ProjectView,
  PolicyHookDecisionRecordedMessage,
  ProviderLoginResultMessage,
  RemoveProviderAccountResultMessage,
  WorkflowActionAdmissionRecordedMessage,
  GitLabMergePreflightResultMessage,
  GithubMergePreflightResultMessage,
  GitLabMergeClosuresResultMessage,
  WorkflowActionReconciliationResultMessage,
  GithubIssueClosureResultMessage,
  CampaignForgeObserveResultMessage,
  SessionEvent,
  SessionEventPayload,
  SessionHistoryResultMessage,
  SessionHistoryPageResultMessage,
  SessionReminderView,
  SessionReminderWakeReason,
  SessionView,
  UiSessionSubscriptionCoverage,
  UiSnapshotMessage,
  UiSessionUpsertMessage,
  SubscriptionUsageRefreshResultMessage,
  SteerSessionResultMessage,
  AssistantThread,
} from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { AuthPrincipal } from "./identity.js";
import { LOCAL_OWNER_USER_ID, PERSONAL_ORGANIZATION_ID } from "./identity.js";
import { withSessionCommandPermissions } from "./session-command-permissions.js";

export function reminderWakeReasonForEvent(
  payload: SessionEventPayload,
): Exclude<SessionReminderWakeReason, "scheduled"> | null {
  if (payload.kind === "permission_request" ||
      (payload.kind === "status" && payload.status === "input_required")) return "approval";
  if (payload.kind === "question_request") return "question";
  // A non-fatal driver problem (#3806) leaves the turn running, so it is no failure to wake for.
  if ((payload.kind === "error" && !payload.nonFatal) ||
      (payload.kind === "status" && payload.status === "failed")) return "failure";
  if (payload.kind === "background_continuation_delivered") return "background_job";
  if (payload.kind === "agent_response_completed" ||
      (payload.kind === "agent_message" && payload.final === true)) return "agent_response";
  return null;
}

export class RunnerRequestTimeoutError extends Error {
  override readonly name = "RunnerRequestTimeoutError";

  constructor() {
    super("runner did not respond in time");
  }
}

export class RunnerRequestNotSentError extends Error {
  override readonly name = "RunnerRequestNotSentError";

  constructor() {
    super("runner is offline");
  }
}

export function isRunnerRequestTimeoutError(error: unknown): error is RunnerRequestTimeoutError {
  return error instanceof RunnerRequestTimeoutError;
}

export function isRunnerRequestNotSentError(error: unknown): error is RunnerRequestNotSentError {
  return error instanceof RunnerRequestNotSentError;
}

/** The runner's live queue supersedes the durable admission projection it overlays, with one
 * exception: terminal delivery receipts. A `failed` or `uncertain` receipt never enters the runner's
 * queue, so replacing it outright hid an undismissed failure — and its only Dismiss control, once a
 * recorded transcript event suppresses the recovery card — for as long as anything else was queued.
 * Those receipts are kept, ahead of the live FIFO. The runner uses the durable command id as the
 * live queue id, so a receipt whose command the runner still holds is matched exactly and yields to
 * that live entry rather than being listed twice. */
export function overlayLiveQueue(
  durable: QueuedPromptView[] | undefined,
  live: QueuedPromptView[],
): QueuedPromptView[] {
  const liveIds = new Set(live.map((prompt) => prompt.id));
  const receipts = (durable ?? []).filter((prompt) =>
    isTerminalDurableDeliveryState(prompt.durableDeliveryState) && !liveIds.has(prompt.id)
  );
  return receipts.length ? [...receipts, ...live] : live;
}

export interface Socket {
  send(data: string, onComplete?: (error?: Error) => void): void;
  /** Bytes already queued by the WebSocket implementation. Test doubles may omit this; production
   * UI and runner sockets expose the live ws.bufferedAmount value. */
  readonly bufferedAmount?: number;
  /** False once the transport is closing: it then drops a write without an error. Test doubles may omit this. */
  readonly open?: boolean;
  /** Production ws sends complete asynchronously. Synchronous test doubles omit this. */
  readonly asyncDelivery?: boolean;
  onceClosed?(done: () => void): void;
  close?(code?: number, reason?: string): void;
  /** Force-drop the transport without a close handshake. Used to reap a half-open runner socket: a
   * graceful close() waits on a peer reply that a dead connection never sends (~30s ws timeout),
   * whereas terminate() emits 'close' at once so onGone marks the runner offline promptly. */
  terminate?(): void;
}

export const MAX_UI_BUFFERED_BYTES = 8 * 1024 * 1024;
export const MAX_UI_SNAPSHOT_PAGE_BYTES = 128 * 1024;
const MAX_SHARED_SNAPSHOT_BYTES = 32 * 1024 * 1024;

/** Every initial frame is checked before socket admission. Session pages share serialized bytes
 * across dashboards and are drained one at a time, rather than filling the outbound buffer. */
function* uiSnapshotFrames(snapshot: UiSnapshotMessage, paged: boolean): Generator<string, boolean> {
  if (!paged) {
    const data = JSON.stringify(snapshot);
    if (Buffer.byteLength(data) > MAX_UI_BUFFERED_BYTES) return false;
    yield data;
    return true;
  }
  const header = JSON.stringify({ ...snapshot, sessions: [], sessionsComplete: snapshot.sessions.length === 0 });
  if (Buffer.byteLength(header) > MAX_UI_BUFFERED_BYTES) return false;
  yield header;
  let items: string[] = [];
  let bytes = 80;
  const page = (complete: boolean) =>
    `{"type":"session_snapshot_page","sessions":[${items.join(",")}],"complete":${complete}}`;
  for (const session of snapshot.sessions) {
    const item = JSON.stringify(session);
    const size = Buffer.byteLength(item) + 1;
    if (size + 80 > MAX_UI_BUFFERED_BYTES) return false;
    if (items.length && bytes + size > MAX_UI_SNAPSHOT_PAGE_BYTES) {
      yield page(false);
      items = [];
      bytes = 80;
    }
    items.push(item);
    bytes += size;
  }
  if (items.length) yield page(true);
  return true;
}

export function serializeUiSnapshot(snapshot: UiSnapshotMessage, paged: boolean): string[] | null {
  const iterator = uiSnapshotFrames(snapshot, paged);
  const frames: string[] = [];
  let result = iterator.next();
  while (!result.done) { frames.push(result.value); result = iterator.next(); }
  return result.value ? frames : null;
}

async function serializeUiSnapshotAsync(snapshot: UiSnapshotMessage): Promise<string[] | null> {
  const iterator = uiSnapshotFrames(snapshot, true);
  const frames: string[] = [];
  let result = iterator.next();
  while (!result.done) {
    frames.push(result.value);
    await new Promise<void>((resolve) => setImmediate(resolve));
    result = iterator.next();
  }
  return result.value ? frames : null;
}
export const MAX_UI_QUEUED_MESSAGES = 512;
export { MAX_UI_SUBSCRIPTION_UPDATES_PER_WINDOW, UI_SUBSCRIPTION_RATE_WINDOW_MS };
export const MAX_UI_SUBSCRIPTION_ADMISSION_KEYS = 4_096;
export const UI_SUBSCRIPTION_ADMISSION_TTL_MS = 60_000;
export const MAX_UI_CLIENTS = 256;
export const MAX_UI_CLIENTS_PER_ADMISSION_KEY = 8;
export const MAX_UI_CONNECTION_STARTS_PER_WINDOW = 16;
export const MAX_UI_CONNECTION_STARTS_GLOBAL_PER_WINDOW = 256;
export const UI_CONNECTION_RATE_WINDOW_MS = 10_000;
export const MAX_UI_BACKGROUND_OBSERVATIONS_PER_CONNECTION = 1_024;
export const MAX_UI_BACKGROUND_OBSERVATIONS_PER_WINDOW = 128;
export const UI_BACKGROUND_OBSERVATION_RATE_WINDOW_MS = 10_000;
/** Upper bounds for Hub's per-session tracking maps and per-UI-client tracking sets (#5224). */
export const MAX_SESSION_PROJECT_STATE_ENTRIES = 1_024;
export const MAX_UI_VISIBLE_SESSION_IDS = 512;
export const MAX_UI_SENT_COMMAND_PERMISSIONS = 512;
export const MAX_UI_HIDDEN_REMINDER_SESSION_IDS = 512;
export const MAX_UI_SUBSCRIBED_SESSION_IDS = 4_096;
export const INDEFINITE_SESSION_REMINDER_UI_PROTOCOL = 174;
/** The refusal a client older than that protocol receives when it reads a Someday reminder. The
 * versions travel beside it as `requiredClientProtocolVersion` and `clientProtocolVersion` (#3254). */
export const SOMEDAY_REMINDER_CLIENT_UPDATE_REQUIRED =
  "This reminder uses Someday, which this version of Wollipog can't show. Update Wollipog and try again.";
/** Minimum spacing of a session's streaming-only upserts, so a dashboard receives at most four per
 * second per session while an agent streams (#2760). Any other change is sent at once. */
export const SESSION_STREAMING_UPSERT_INTERVAL_MS = 250;

/** View fields that every streamed event moves: activity time, counters, the preview, and live
 * usage. A change confined to these is paced; anything else (status, attention, requests, the
 * event epoch, queue overlay, title) is a transition and is never delayed. A republished view with
 * no change at all is a deliberate resend, such as a changed per-viewer projection, and is sent too. */
const STREAMING_SESSION_FIELDS = new Set<string>([
  "updatedAt",
  "lastEventAt",
  "messageCount",
  "preview",
  "tokensIn",
  "tokensOut",
  "contextTokensUsed",
  "costUsd",
  "liveUsage",
  "toolCallCount",
]);

interface SessionPacingKeys {
  /** Everything but the streaming fields. */
  transition: string;
  streaming: string;
}

function sessionPacingKeys(session: SessionView): SessionPacingKeys {
  // Top level only: a nested record's own `updatedAt` (a job, a worktree) is a real change.
  const rest: Record<string, unknown> = { ...session };
  const streaming: unknown[] = [];
  for (const field of STREAMING_SESSION_FIELDS) {
    streaming.push(rest[field]);
    delete rest[field];
  }
  return {
    transition: frameDigest(JSON.stringify(rest)),
    streaming: frameDigest(JSON.stringify(streaming)),
  };
}

interface SessionUpsertPacing {
  /** The view last broadcast. */
  sent: SessionPacingKeys;
  sentAt: number;
  /** Pending trailing flush; it re-reads the session, so it always carries the newest state. */
  timer?: ReturnType<typeof setTimeout>;
}

interface OutboundFrame {
  data: string;
  bytes: number;
  coalesceKey?: string;
  sessionUpsert?: SessionUpsertIdentity;
  removedSessionId?: string;
  /** Session whose queued event, history reset, or removal must be delivered before any later
   * permission-refresh upsert for that same session (#2760, #5224). */
  barrierSessionId?: string;
  /** Monotonic per-client enqueue sequence so deferred refreshes only wait for pre-existing barriers. */
  outboundSeq?: number;
}

interface SessionUpsertIdentity {
  id: string;
  digest: string;
  inventoryDigest?: string;
}

const MAX_SENT_SESSION_UPSERTS = 512;

function frameDigest(data: string): string {
  return createHash("sha256").update(data).digest("base64url");
}

function prepareSessionUpsert(message: UiSessionUpsertMessage, reuseInventory: boolean) {
  const { id } = message.session;
  let full: string | undefined;
  const fullData = () => full ??= JSON.stringify(message);
  if (!reuseInventory) {
    return { identity: { id, digest: frameDigest(fullData()) }, fullData };
  }
  const { backgroundJobs, backgroundJobsTruncated, backgroundDeliveries, ...session } = message.session;
  const inventory = JSON.stringify({ backgroundJobs, backgroundJobsTruncated, backgroundDeliveries });
  if (inventory === "{}") {
    return { identity: { id, digest: frameDigest(fullData()) }, fullData };
  }
  const inventoryDigest = frameDigest(inventory);
  const compactData = JSON.stringify({ ...message, session, reuseBackgroundInventory: true } satisfies UiSessionUpsertMessage);
  return { identity: { id, inventoryDigest, digest: frameDigest(inventoryDigest + compactData) }, fullData, compactData };
}

/** Per-UI-client metadata: which paired device (if any) authenticated the socket, and how to
 * force-close it — so revoking a device immediately severs its live stream. */
interface UiClientInfo {
  deviceId: string | null;
  /** Browser/desktop bundle protocol. Missing means a pre-negotiation UI. */
  uiProtocolVersion?: number | null;
  principal?: AuthPrincipal;
  visibleSessionIds?: Set<string>;
  visibleSessionIdsOverflowed?: boolean;
  visibleRunnerIds?: Set<string>;
  visibleProjectIds?: Set<string>;
  subscribedSessionIds?: Set<string>;
  close: (code?: number, reason?: string) => void;
  outbound?: OutboundFrame[];
  nextOutboundSeq?: number;
  queuedBytes?: number;
  sending?: boolean;
  initialFrames?: readonly string[];
  initialFrameIndex?: number;
  preparingSnapshot?: boolean;
  snapshotAccessRevision?: number;
  snapshotSessionIds?: readonly string[];
  snapshotVisibilityChanges?: {
    sessions: Map<string,boolean>;
    runners: Map<string,boolean>;
    projects: Map<string,boolean>;
  };
  lastSubscriptionRevision?: number;
  observedBackgroundDeliveryKeys?: Set<string>;
  /** Pending Someday sessions omitted from a legacy UI's compatibility projection. */
  hiddenIndefiniteReminderSessionIds?: Set<string>;
  hiddenIndefiniteReminderOverflowed?: boolean;
  /** The command-permission verdict and hold advice last sent for each session (#1843, #1875), so
   * a scope change can resend only the sessions whose verdict or advice it changed. */
  sentCommandPermissions?: Map<string, string>;
  sentCommandPermissionsOverflowed?: boolean;
  /** Resumable command-permission refresh queue for async sockets after visibility/permission overflow (#5224). */
  pendingPermissionRefresh?: {
    ids: string[];
    index: number;
    deferred: string[];
    ready: string[];
    barrierCutoffSeq: number;
    preferNext?: boolean;
    atLimitSkips: number;
  };
  /** Only dispatched frames are inventory bases. A queued frame can still be coalesced away. */
  sentSessionUpserts?: Map<string, SessionUpsertIdentity>;
  backgroundObservationWindowStartedAt?: number;
  backgroundObservationsInWindow?: number;
  /** This client's session access decisions, valid only at the database access revision they were
   * made under (#2761). Any change to what decides access discards them all. */
  sessionAccess?: { revision: number; principal: AuthPrincipal; decisions: Map<string, boolean> };
}

/** Bound on one client's cached session access decisions; past it the cache starts over. */
const MAX_CACHED_SESSION_ACCESS_DECISIONS = 512;

interface UiSubscriptionAdmission {
  windowStartedAt: number;
  updatesInWindow: number;
  lastSeenAt: number;
}

export interface HubOptions {
  /** Monotonic skill admission clock; injectable without changing other Hub timing policies. */
  skillRequestNow?: () => number;
  /** Production uses the exported hard ceiling; a smaller value makes LRU behavior testable. */
  uiSubscriptionAdmissionMaxKeys?: number;
  /** Connection ceilings are configurable only so deterministic unit tests can use tiny bounds. */
  maxUiClients?: number;
  maxUiClientsPerAdmissionKey?: number;
  maxUiConnectionStartsPerWindow?: number;
  maxUiConnectionStartsGlobalPerWindow?: number;
  /** Per-session and per-UI-client tracking bounds; configurable for deterministic LRU tests. */
  maxSessionProjectStateEntries?: number;
  maxUiVisibleSessionIds?: number;
  maxUiSentCommandPermissions?: number;
  maxUiHiddenReminderSessionIds?: number;
  maxUiSubscribedSessionIds?: number;
}

export type UiSubscriptionApplyResult =
  | { ok: true; sessionIds: string[] }
  | { ok: false; reason: "client_missing" | "stale_revision" | "rate_limited" };

/** Correlated runner replies the hub awaits (all carry `requestId`). A skills_state is only
 * correlatable when it echoes a solicited sync's requestId; unsolicited ones never enter here. */
export type RunnerRequestResult =
  | Extract<import("@wollipog/protocol").RunnerToControlPlane, { type: "ssh_work_result" }>
  | import("@wollipog/protocol").HarnessUpdateResultMessage
  | import("@wollipog/protocol").CampaignLaunchInspectionResult
  | import("@wollipog/protocol").SessionLocationSwitchResultMessage
  | SkillSnapshotResultMessage
  | SkillAdoptionResultMessage
  | SkillAdoptionRecoveryResultMessage
  | SkillDriftResultMessage
  | SkillKeptAsideResultMessage
  | (SkillsStateMessage & { requestId: string })
  | GitActionResultMessage
  | AdoptSessionResultMessage
  | ForkResultMessage
  | SessionHistoryResultMessage
  | SessionHistoryPageResultMessage
  | import("@wollipog/protocol").TrimSessionHistoryResultMessage
  | ReprocessSessionResultMessage
  | ListExternalSessionsResultMessage
  | ListDirectoryResultMessage
  | ListSessionFilesResultMessage
  | LogoutAgentResultMessage
  | SwitchSessionProviderAccountResultMessage
  | AssistantHarnessReadinessResult
  | SessionRoleResultMessage
  | InspectProviderAuthenticationResultMessage
  | SelectProviderAuthenticationAccountResultMessage
  | AcpRegistryApprovalResultMessage
  | ReadSessionFileResultMessage
  | SearchWorkspaceReferencesResultMessage
  | CreateWorkspaceReferenceResultMessage
  | RewindResultMessage
  | ShellOpenResultMessage
  | HostActionResultMessage
  | InterruptTurnResultMessage
  | StopBackgroundJobResultMessage
  | ReleaseQueueHoldResultMessage
  | RunSessionNowResultMessage
  | ResolveSteeringAttemptResultMessage
  | ReadQueuedPromptResultMessage
  | EditQueuedPromptResultMessage
  | SubscriptionUsageRefreshResultMessage
  | SteerSessionResultMessage
  | GenerateSessionTitleResultMessage
  | SessionNamingCustomModelResultMessage
  | import("@wollipog/protocol").RunDecisionResultMessage
  | SessionWorktreeResultMessage
  | WorkspaceWorktreeSetupResultMessage
  | PolicyHookDecisionRecordedMessage
  | WorkflowActionAdmissionRecordedMessage
  | GitLabMergePreflightResultMessage
  | GithubMergePreflightResultMessage
  | GitLabMergeClosuresResultMessage
  | import("@wollipog/protocol").ForgeDecisionActionResultMessage
  | import("@wollipog/protocol").CampaignCommandResultMessage
  | import("@wollipog/protocol").MergeClosureWatchResultMessage
  | WorkflowActionReconciliationResultMessage
  | import("@wollipog/protocol").AdministrationReply
  | import("@wollipog/protocol").CampaignIssueScopeResultMessage
  | GithubIssueClosureResultMessage
  | CampaignForgeObserveResultMessage
  | ProviderLoginResultMessage
  | import("@wollipog/protocol").AntigravitySetupResultMessage
  | RemoveProviderAccountResultMessage
  | import("@wollipog/protocol").RemoveWorkspaceResultMessage
  | import("@wollipog/protocol").AdoptProviderProfileResultMessage
  | import("@wollipog/protocol").ImportProviderCredentialResultMessage
  | import("@wollipog/protocol").RevokeProviderProfileGrantResultMessage
  | import("@wollipog/protocol").InspectProviderHomeLeaseResultMessage
  | import("@wollipog/protocol").RecoverProviderHomeLeaseResultMessage;

interface PendingRequest {
  runnerId: string;
  /** Initial skill admission only; existing chunk-progress inactivity refresh is independent. */
  skillAdmissionExpiresAt?: number;
  waiters: Array<{
    resolve: (result: RunnerRequestResult) => void;
    reject: (err: Error) => void;
  }>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Every recovery action a session view carries: its own holds' and its campaign's held children's. */
function holdAdviceOf(session: SessionView): string[] {
  return [
    ...(session.holds ?? []),
    ...(session.orchestratorCampaign?.heldChildren ?? []).flatMap((child) => child.holds),
  ].map((hold) => hold.recoveryAction);
}

/** What a reader was sent of a session that its principal decides: its verdict, its hold advice,
 * since each campaign child's advice follows the reader's verdict on that child rather than on this
 * session (#1867), and a person's depends on whether they own it (#1875), and which held children it
 * lists, since those are only the ones the reader may open. Two readers whose advice reads the same
 * may still be listed different children. */
function permissionsKey(session: SessionView): string {
  return JSON.stringify([
    session.commandPermissions,
    holdAdviceOf(session),
    (session.orchestratorCampaign?.heldChildren ?? []).map((child) => child.sessionId),
    // The campaign work summary is shown to some principals and not others (#2417), so two
    // clients may share one serialized view only when both see it or neither does.
    session.orchestratorCampaign?.work !== undefined,
  ]);
}

export class Hub {
  private readonly skillRequestNow: () => number;
  private readonly uiClients = new Map<Socket, UiClientInfo>();
  private readonly snapshotCache = new Map<string, { snapshot: UiSnapshotMessage; frames: readonly string[]; bytes: number; hiddenIds: Set<string> }>();
  private snapshotCacheRevision: string | undefined;
  private snapshotCacheBytes = 0;
  private snapshotQueueRevision = 0;
  private readonly preparingSnapshots = new Map<string,{ revision: string | undefined; clients: Array<{ client: Socket; info: UiClientInfo }> }>();
  /** Process-lifetime admission state. Keeping it outside UiClientInfo prevents reconnects or
   * parallel sockets from replenishing one authenticated caller's authorization-query budget. */
  private readonly uiSubscriptionAdmissions = new Map<string, UiSubscriptionAdmission>();
  private readonly uiSubscriptionAdmissionMaxKeys: number;
  private readonly maxUiClients: number;
  private readonly maxUiClientsPerAdmissionKey: number;
  private readonly uiConnectionAdmissions = new Map<string, UiSubscriptionAdmission>();
  private uiConnectionGlobalAdmission: UiSubscriptionAdmission | undefined;
  private readonly maxUiConnectionStartsPerWindow: number;
  private readonly maxUiConnectionStartsGlobalPerWindow: number;
  private readonly runnerSockets = new Map<string, Socket>();
  private readonly runnerFrameActivity = new WeakMap<Socket, number>();
  /** Protocol version each runner connection registered with; see attachRunner. */
  private readonly runnerProtocolVersions = new WeakMap<Socket, number | null>();
  /** In-flight runner request/response calls (git actions), keyed by requestId. */
  private readonly pendingRequests = new Map<string, PendingRequest>();
  /** Ephemeral per-session prompt queue state (runner-reported; never persisted). Overlaid onto the
   * DB-built SessionView so queued messages and an interruption hold survive unrelated upserts. */
  private readonly queuedBySession = new Map<string, {
    queue: QueuedPromptView[];
    held: boolean;
    activeTurnId?: string;
  }>();
  /** The next message each session's own runner currently suggests (#5536). Only ever in memory. */
  private readonly promptSuggestions = new Map<string, { runnerId: string; suggestion: PromptSuggestion }>();
  /** O(1) bounded LRU projection of the Session fields that affect Project/Location counts or
   * membership (#5224). Archived sessions are never preloaded and evict before unarchived ones. */
  private readonly sessionProjectState = new Map<string, string>();
  private sessionProjectStateOverflowed = false;
  /** Live non-archived, non-terminal sessions currently occupying a parent capacity slot (#5224). */
  private readonly sessionParentCapacityState = new Set<string>();
  private readonly maxSessionProjectStateEntries: number;
  private readonly maxUiVisibleSessionIds: number;
  private readonly maxUiSentCommandPermissions: number;
  private readonly maxUiHiddenReminderSessionIds: number;
  private readonly maxUiSubscribedSessionIds: number;
  /** Streaming upsert pacing per session, oldest send first so expired entries prune from the head. */
  private readonly sessionUpsertPacing = new Map<string, SessionUpsertPacing>();
  private sessionUpsertPacingSweepTimer?: ReturnType<typeof setTimeout>;
  private deferredProjectRefreshDepth = 0;
  private readonly deferredProjectRefreshIds = new Set<string>();

  constructor(private readonly db: ControlPlaneDb, options: HubOptions = {}) {
    this.skillRequestNow = options.skillRequestNow ?? (() => performance.now());
    this.uiSubscriptionAdmissionMaxKeys = Math.max(
      1,
      Math.floor(options.uiSubscriptionAdmissionMaxKeys ?? MAX_UI_SUBSCRIPTION_ADMISSION_KEYS),
    );
    this.maxUiClients = Math.max(1, Math.floor(options.maxUiClients ?? MAX_UI_CLIENTS));
    this.maxUiClientsPerAdmissionKey = Math.max(
      1,
      Math.floor(options.maxUiClientsPerAdmissionKey ?? MAX_UI_CLIENTS_PER_ADMISSION_KEY),
    );
    this.maxUiConnectionStartsPerWindow = Math.max(
      1,
      Math.floor(options.maxUiConnectionStartsPerWindow ?? MAX_UI_CONNECTION_STARTS_PER_WINDOW),
    );
    this.maxUiConnectionStartsGlobalPerWindow = Math.max(
      1,
      Math.floor(options.maxUiConnectionStartsGlobalPerWindow ?? MAX_UI_CONNECTION_STARTS_GLOBAL_PER_WINDOW),
    );
    this.maxSessionProjectStateEntries = Math.max(
      1,
      Math.floor(options.maxSessionProjectStateEntries ?? MAX_SESSION_PROJECT_STATE_ENTRIES),
    );
    this.maxUiVisibleSessionIds = Math.max(
      1,
      Math.floor(options.maxUiVisibleSessionIds ?? MAX_UI_VISIBLE_SESSION_IDS),
    );
    this.maxUiSentCommandPermissions = Math.max(
      1,
      Math.floor(options.maxUiSentCommandPermissions ?? MAX_UI_SENT_COMMAND_PERMISSIONS),
    );
    this.maxUiHiddenReminderSessionIds = Math.max(
      1,
      Math.floor(options.maxUiHiddenReminderSessionIds ?? MAX_UI_HIDDEN_REMINDER_SESSION_IDS),
    );
    this.maxUiSubscribedSessionIds = Math.max(
      1,
      Math.floor(options.maxUiSubscribedSessionIds ?? MAX_UI_SUBSCRIBED_SESSION_IDS),
    );
    // A held-back background result is not blocked while its parent turn runs (#3073). The queue
    // overlay is the only record of that turn; a disconnect clears it (`clearRunnerQueues`).
    this.db.setLiveTurnSource?.((sessionId) => this.queuedBySession.get(sessionId)?.activeTurnId);
    this.db.clearPendingProjectMemorySync?.();
    try {
      const initialSessions = typeof this.db.listSessionHubStates === "function"
        ? this.db.listSessionHubStates(false)
        : this.db.listSessions({ includeArchived: false });
      for (const session of initialSessions) {
        if (session.archived) continue;
        this.setSessionProjectState(session.id, this.projectStateKey(session));
        if (this.occupiesParentCapacity(session)) this.sessionParentCapacityState.add(session.id);
      }
    } catch {
      // Narrow test doubles that exercise runner-only behavior intentionally omit session reads.
    }
  }

  private setSessionProjectState(sessionId: string, state: string): void {
    this.sessionProjectState.delete(sessionId);
    this.sessionProjectState.set(sessionId, state);
    if (this.sessionProjectState.size <= this.maxSessionProjectStateEntries) return;
    // Evict cold archived entries first before evicting unarchived entries.
    for (const [candidateId, candidateState] of this.sessionProjectState) {
      if (this.sessionProjectState.size <= this.maxSessionProjectStateEntries) return;
      if (candidateState.split("\u0000", 2)[1] !== "1") continue;
      this.sessionProjectState.delete(candidateId);
      this.sessionProjectStateOverflowed = true;
    }
    while (this.sessionProjectState.size > this.maxSessionProjectStateEntries) {
      const oldest = this.sessionProjectState.keys().next().value;
      if (oldest === undefined) break;
      this.sessionProjectState.delete(oldest);
      this.sessionProjectStateOverflowed = true;
    }
  }

  private addBoundedSet(set: Set<string>, value: string, maxEntries: number): boolean {
    set.delete(value);
    set.add(value);
    let evicted = false;
    while (set.size > maxEntries) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
      evicted = true;
    }
    return evicted;
  }

  /** Capture authorized UI sockets whose visibility set overflowed before a session row is deleted,
   * so deletion delivery survives bounded visibility sets without relaxing scoped authorization. */
  captureSessionRemovalAudience(sessionId: string): Set<Socket> | undefined {
    let audience: Set<Socket> | undefined;
    for (const [client, info] of this.uiClients) {
      if (!info.visibleSessionIdsOverflowed) continue;
      audience ??= new Set();
      if (info.principal === undefined || this.clientCanAccessSession(info.principal, sessionId, info)) {
        audience.add(client);
      }
    }
    return audience;
  }

  /** Capture pre-deletion overflow audiences for every session owned by `runnerId` before bulk
   * runner or box deletion removes those rows and their ownership records (#5224). */
  captureRunnerSessionRemovalAudiences(runnerId: string): Map<string, Set<Socket>> | undefined {
    let hasOverflowed = false;
    for (const info of this.uiClients.values()) {
      if (info.visibleSessionIdsOverflowed) {
        hasOverflowed = true;
        break;
      }
    }
    if (!hasOverflowed) return undefined;
    const sessions = typeof this.db.listSessionRouting === "function"
      ? this.db.listSessionRouting(runnerId)
      : this.db.listSessions({ includeArchived: true }).filter((session) => session.runnerId === runnerId);
    const audiences = new Map<string, Set<Socket>>();
    for (const session of sessions) {
      audiences.set(session.id, this.captureSessionRemovalAudience(session.id) ?? new Set());
    }
    return audiences;
  }

  private hasPendingSomedayReminder(info: UiClientInfo, sessionId: string): boolean {
    const reminderUserId = info.principal === undefined
      ? LOCAL_OWNER_USER_ID
      : info.principal.kind === "human"
        ? info.principal.userId
        : null;
    if (reminderUserId === null) return false;
    if (typeof this.db.getSessionReminder === "function") {
      const reminder = this.db.getSessionReminder(sessionId, reminderUserId);
      return reminder?.scheduleKind === "someday" && reminder.state === "pending";
    }
    if (typeof this.db.listSessionReminders === "function") {
      return this.db.listSessionReminders(reminderUserId).some(
        (reminder) => reminder.sessionId === sessionId && reminder.scheduleKind === "someday" && reminder.state === "pending",
      );
    }
    return false;
  }

  private setBoundedMap<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): boolean {
    map.delete(key);
    map.set(key, value);
    let evicted = false;
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
      evicted = true;
    }
    return evicted;
  }

  /** Entry counts of bounded Hub state and per-client tracking sets (for diagnostics and tests). */
  cacheStats(): {
    sessionProjectState: number;
    sessionParentCapacityState: number;
    sessionUpsertPacing: number;
    uiClients: number;
    maxClientVisibleSessionIds: number;
    maxClientSentCommandPermissions: number;
    maxClientHiddenReminderSessionIds: number;
    maxClientSubscribedSessionIds: number;
  } {
    let maxClientVisibleSessionIds = 0;
    let maxClientSentCommandPermissions = 0;
    let maxClientHiddenReminderSessionIds = 0;
    let maxClientSubscribedSessionIds = 0;
    for (const info of this.uiClients.values()) {
      maxClientVisibleSessionIds = Math.max(maxClientVisibleSessionIds, info.visibleSessionIds?.size ?? 0);
      maxClientSentCommandPermissions = Math.max(maxClientSentCommandPermissions, info.sentCommandPermissions?.size ?? 0);
      maxClientHiddenReminderSessionIds = Math.max(
        maxClientHiddenReminderSessionIds,
        info.hiddenIndefiniteReminderSessionIds?.size ?? 0,
      );
      maxClientSubscribedSessionIds = Math.max(maxClientSubscribedSessionIds, info.subscribedSessionIds?.size ?? 0);
    }
    return {
      sessionProjectState: this.sessionProjectState.size,
      sessionParentCapacityState: this.sessionParentCapacityState.size,
      sessionUpsertPacing: this.sessionUpsertPacing.size,
      uiClients: this.uiClients.size,
      maxClientVisibleSessionIds,
      maxClientSentCommandPermissions,
      maxClientHiddenReminderSessionIds,
      maxClientSubscribedSessionIds,
    };
  }

  /* ----------------------------- Runners --------------------------------- */

  /** `protocolVersion` is the one the connection registered with, the value registration stored for
   * the runner. It is kept for the life of this socket, so per-event capability checks need not
   * reload the runner record (#2761). */
  attachRunner(runnerId: string, socket: Socket, protocolVersion?: number | null): void {
    this.snapshotQueueRevision++;
    const previous = this.runnerSockets.get(runnerId);
    this.runnerSockets.set(runnerId, socket);
    if (protocolVersion !== undefined) this.runnerProtocolVersions.set(socket, protocolVersion);
    if (previous && previous !== socket) previous.close?.(1008, "runner credential replaced");
  }

  /** The protocol version of the runner's live connection, or the stored one while it has none. */
  runnerProtocolVersion(runnerId: string): number | null | undefined {
    const socket = this.runnerSockets.get(runnerId);
    if (socket && this.runnerProtocolVersions.has(socket)) return this.runnerProtocolVersions.get(socket);
    return this.db.getRunner?.(runnerId)?.protocolVersion;
  }

  /** Revocation has already committed. Keep the SSH forward through the close handshake
   * so it can deliver the final removal notice, even when remote uninstall failed. */
  async notifySshRemoval(runnerId: string, removedBy: string): Promise<void> {
    const socket = this.runnerSockets.get(runnerId);
    if (!socket) return;
    const closed = socket.onceClosed && new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 5_000);
      socket.onceClosed!(() => { clearTimeout(timer); resolve(); });
    });
    this.sendToRunner(runnerId, { type: "register_rejected", reason: "machine removed", removedBy });
    this.closeRunner(runnerId, "machine removed");
    await closed;
  }

  /** Immediately sever the current connection — after credential revocation, or when a liveness
   * sweep judges the socket dead (`terminate`). Either way the WebSocket close event reaches onGone,
   * which does the offline/session/shell/box cleanup. */
  closeRunner(runnerId: string, reason = "runner credential revoked", options: { terminate?: boolean } = {}): boolean {
    const socket = this.runnerSockets.get(runnerId);
    if (!socket) return false;
    // Preserve the current-socket identity until the WebSocket close event reaches onGone.
    // That shared path must detach it and perform offline/session/shell/box cleanup. Pre-deleting
    // here makes the close look stale and silently skips every durable disconnect side effect.
    if (options.terminate && socket.terminate) socket.terminate();
    else socket.close?.(1008, reason);
    return true;
  }

  /**
   * Detach a runner's socket. Returns true only when `socket` was still the CURRENT one —
   * a stale close (the runner reconnected first; this is the OLD socket going away) returns
   * false, and the caller must skip every disconnect side effect (offline marking, queue
   * clearing, session failing): those would clobber the live replacement connection.
   * In-flight requests are only rejected on a current-socket detach for the same reason —
   * they ride the replacement socket after a reconnect.
   */
  detachRunner(runnerId: string, socket: Socket): boolean {
    if (this.runnerSockets.get(runnerId) !== socket) return false;
    this.snapshotQueueRevision++;
    this.runnerSockets.delete(runnerId);
    // Fail any in-flight requests waiting on this runner instead of letting them hang
    // until their timeout fires.
    for (const [requestId, p] of this.pendingRequests) {
      if (p.runnerId !== runnerId) continue;
      clearTimeout(p.timer);
      this.pendingRequests.delete(requestId);
      for (const waiter of p.waiters) {
        waiter.reject(new Error("runner disconnected before the request completed (it may or may not have run)"));
      }
    }
    return true;
  }

  /** True while `socket` is the runner's live connection — messages from a replaced (stale)
   * socket must be dropped even though it once authenticated as this runner. */
  isCurrentRunnerSocket(runnerId: string, socket: Socket): boolean {
    return this.runnerSockets.get(runnerId) === socket;
  }

  /** Opaque identity for work that may finish after the runner reconnects. */
  runnerConnection(runnerId: string): object | undefined {
    return this.runnerSockets.get(runnerId);
  }

  /** Arrival and application of frames on the current authenticated connection keep replay live
   * when a heartbeat is behind inventory traffic or reads are paused. Avoid a durable write
   * for every replay frame. A replaced socket must never refresh its replacement's deadline. */
  noteRunnerFrameActivity(runnerId: string, socket: Socket, now: number): void {
    if (this.isCurrentRunnerSocket(runnerId, socket)) this.runnerFrameActivity.set(socket, now);
  }

  runnerLastFrameActivity(runnerId: string): number | null {
    const socket = this.runnerSockets.get(runnerId);
    return socket ? this.runnerFrameActivity.get(socket) ?? null : null;
  }

  // Supersede an idle answer if a command was sent while the probe was in flight.
  private readonly lastDispatch = new WeakMap<object, object>();
  private readonly changingMode = new Set<string>();

  dispatchStamp(runnerId: string) {
    const socket = this.runnerConnection(runnerId);
    return socket && (this.lastDispatch.get(socket) ?? socket);
  }

  fenceSshLaunches(runnerId: string, changing: boolean) {
    if (changing) this.changingMode.add(runnerId);
    else this.changingMode.delete(runnerId);
  }

  isRunnerOnline(runnerId: string): boolean {
    return !this.changingMode.has(runnerId) && this.runnerSockets.has(runnerId);
  }

  backgroundApprovalSnapshots(runnerId: string, sessionId?: string) {
    if (!runnerSupportsProtocol(this.runnerProtocolVersion(runnerId), "backgroundApprovalPolicies") ||
        !this.db.isBackgroundRunner?.(runnerId)) return undefined;
    const rules = [sessionSpawnSafetyPolicy(), ...this.db.listGovernancePolicies()]
      .filter(rule => rule.enabled && !rule.questionRule && !rule.conditions?.issueLabels);
    return this.db.backgroundPolicyTargets(runnerId, sessionId).map(target => {
      const identity = { organizationId: "local", runnerId, workspaceId: target.workspace_id ?? undefined,
        agentId: target.agent_id ?? undefined };
      const policies = rules.filter(rule =>
        (["organizationId", "runnerId", "workspaceId", "agentId"] as const).every(key =>
          rule.scope[key] === undefined || scopePatternMatches(identity[key], rule.scope[key]!)))
        .map(rule => {
          // Bind identity here. Never send project selectors, owners or free-form policy names.
          const { toolName, path, branch, network } = rule.scope;
          return { ...rule, name: "", ownerUserId: undefined, scope: { toolName, path, branch, network } };
        });
      return { sessionId: target.id, campaign: !!target.campaign, policies };
    });
  }

  refreshBackgroundPolicies(): void {
    for (const runnerId of this.runnerSockets.keys()) this.sendBackgroundPolicies(runnerId);
  }

  private sendBackgroundPolicies(runnerId: string, sessionId?: string): void {
    for (const snapshot of this.backgroundApprovalSnapshots(runnerId, sessionId) ?? []) {
      this.sendToRunner(runnerId, { type: "background_approval_snapshot", snapshot });
    }
  }

  private withProjectMemory(runnerId: string, msg: ControlPlaneToRunner): ControlPlaneToRunner {
    const command = msg.type === "durable_session_command" ? msg.command : msg;
    const sessionId = command.type === "start_session" ? command.spec.sessionId
      : "sessionId" in command ? command.sessionId : undefined;
    if (!sessionId || !(command.type === "start_session" || command.type === "prompt_session" ||
        command.type === "answer_recovered_question")) return msg;
    if ((this.runnerProtocolVersion(runnerId) ?? 0) < PROJECT_MEMORY_MIN_PROTOCOL) return msg;
    const session = this.db.getSession(sessionId);
    if (!session || session.runnerId !== runnerId) return msg;
    const projectMemory = { projectId: session.projectId ?? null,
      sharing: session.projectId ? this.db.projectMemorySharing(session.projectId) : "separate" as const };
    if (msg.type === "durable_session_command") return { ...msg, projectMemory };
    if (msg.type === "start_session") return { ...msg, spec: { ...msg.spec, projectMemory } };
    if (msg.type === "prompt_session") return { ...msg, projectMemory };
    return msg;
  }

  private withArtifactUploads(runnerId: string, msg: ControlPlaneToRunner): ControlPlaneToRunner {
    const command = msg.type === "durable_session_command" ? msg.command : msg;
    const sessionId = command.type === "start_session" ? command.spec.sessionId
      : "sessionId" in command ? command.sessionId : undefined;
    if (!sessionId || !["start_session", "prompt_session", "answer_recovered_question"].includes(command.type)) return msg;
    if (!runnerSupportsProtocol(this.runnerProtocolVersion(runnerId), "artifactSessionGuidance")) return msg;
    const session = this.db.getSession(sessionId);
    if (!session || session.runnerId !== runnerId) return msg;
    const artifactUploads = this.db.artifactUploadPreference(this.db.artifactUploadPreferenceUser(sessionId));
    if (msg.type === "durable_session_command") return { ...msg, artifactUploads };
    if (msg.type === "start_session") return { ...msg, spec: { ...msg.spec, artifactUploads } };
    if (msg.type === "prompt_session") return { ...msg, artifactUploads };
    return msg;
  }

  private syncSessionArtifactUploads(
    session: Pick<SessionView, "id" | "runnerId">,
    userId?: string,
    cache?: Map<string | undefined, ArtifactUploadPreference>,
  ): void {
    const owner = this.db.artifactUploadPreferenceUser(session.id);
    if (userId && owner !== userId) return;
    if (!runnerSupportsProtocol(this.runnerProtocolVersion(session.runnerId), "artifactSessionGuidance")) return;
    let preference = cache?.get(owner);
    if (preference === undefined) {
      preference = this.db.artifactUploadPreference(owner);
      cache?.set(owner, preference);
    }
    this.sendToRunner(session.runnerId, { type: "set_session_artifact_uploads", sessionId: session.id, preference });
  }

  syncArtifactUploads(userId?: string, runnerId?: string): void {
    const cache = new Map<string | undefined, ArtifactUploadPreference>();
    const sessions = typeof this.db.listSessionRouting === "function"
      ? this.db.listSessionRouting(runnerId)
      : this.db.listSessions({ includeArchived: true });
    for (const session of sessions) {
      if (runnerId && session.runnerId !== runnerId) continue;
      this.syncSessionArtifactUploads(session, userId, cache);
    }
  }

  /** Agent Questions (#5197) rides the same commands as Artifact Uploads, as each session's effective
   * preference, and only to a runner that adds its block. The runner reads it at launch or resume. */
  private withAgentQuestions(runnerId: string, msg: ControlPlaneToRunner): ControlPlaneToRunner {
    const command = msg.type === "durable_session_command" ? msg.command : msg;
    const sessionId = command.type === "start_session" ? command.spec.sessionId
      : "sessionId" in command ? command.sessionId : undefined;
    if (!sessionId || !["start_session", "prompt_session", "answer_recovered_question"].includes(command.type)) return msg;
    if (!runnerSupportsProtocol(this.runnerProtocolVersion(runnerId), "agentQuestionGuidance")) return msg;
    const session = this.db.getSession(sessionId);
    if (!session || session.runnerId !== runnerId) return msg;
    const agentQuestions = this.db.sessionAgentQuestionPreference(sessionId);
    if (msg.type === "durable_session_command") return { ...msg, agentQuestions };
    if (msg.type === "start_session") return { ...msg, spec: { ...msg.spec, agentQuestions } };
    if (msg.type === "prompt_session") return { ...msg, agentQuestions };
    return msg;
  }

  private syncSessionAgentQuestions(session: Pick<SessionView, "id" | "runnerId">, userId?: string): void {
    if (userId && this.db.artifactUploadPreferenceUser(session.id) !== userId) return;
    if (!runnerSupportsProtocol(this.runnerProtocolVersion(session.runnerId), "agentQuestionGuidance")) return;
    this.sendToRunner(session.runnerId, { type: "set_session_agent_questions", sessionId: session.id,
      preference: this.db.sessionAgentQuestionPreference(session.id) });
  }

  /** After a user saves Agent Questions: their sessions keep their running block and take the new
   * preference at their next launch or resume. */
  syncAgentQuestions(userId: string): void {
    const sessions = typeof this.db.listSessionRouting === "function"
      ? this.db.listSessionRouting()
      : this.db.listSessions({ includeArchived: true });
    for (const session of sessions) this.syncSessionAgentQuestions(session, userId);
  }

  /** Prompt Suggestions (#5536) rides the same commands, as whether this session may offer them. A
   * `false` is always sent, so a runner never keeps offering them on an older value. */
  private withPromptSuggestionSetting(runnerId: string, msg: ControlPlaneToRunner): ControlPlaneToRunner {
    const command = msg.type === "durable_session_command" ? msg.command : msg;
    const sessionId = command.type === "start_session" ? command.spec.sessionId
      : "sessionId" in command ? command.sessionId : undefined;
    if (!sessionId || !["start_session", "prompt_session", "answer_recovered_question"].includes(command.type)) return msg;
    if (!runnerSupportsProtocol(this.runnerProtocolVersion(runnerId), "promptSuggestions")) return msg;
    const session = this.db.getSession(sessionId);
    if (!session || session.runnerId !== runnerId) return msg;
    const promptSuggestions = this.db.sessionPromptSuggestions(sessionId);
    if (msg.type === "durable_session_command") return { ...msg, promptSuggestions };
    if (msg.type === "start_session") {
      // A side chat starts before its relationship is recorded, so its launch says so itself.
      return { ...msg, spec: { ...msg.spec, promptSuggestions: promptSuggestions && msg.spec.promptSuggestions !== false } };
    }
    if (msg.type === "prompt_session") return { ...msg, promptSuggestions };
    return msg;
  }

  /** Sends a session's current Prompt Suggestions value to its runner. */
  syncSessionPromptSuggestions(session: Pick<SessionView, "id" | "runnerId">, userId?: string): void {
    if (userId && this.db.artifactUploadPreferenceUser(session.id) !== userId) return;
    if (!runnerSupportsProtocol(this.runnerProtocolVersion(session.runnerId), "promptSuggestions")) return;
    this.sendToRunner(session.runnerId, { type: "set_session_prompt_suggestions", sessionId: session.id,
      enabled: this.db.sessionPromptSuggestions(session.id) });
  }

  /** After a user saves Prompt Suggestions: their sessions' runners learn it, and a suggestion a
   * dashboard shows now is withdrawn at once rather than when its runner answers. */
  syncPromptSuggestions(userId: string): void {
    this.snapshotQueueRevision++;
    const sessions = typeof this.db.listSessionRouting === "function"
      ? this.db.listSessionRouting()
      : this.db.listSessions({ includeArchived: true });
    for (const session of sessions) this.syncSessionPromptSuggestions(session, userId);
    for (const sessionId of [...this.promptSuggestions.keys()]) {
      const session = this.db.getSession(sessionId);
      if (session) this.publishSessionUpsert(session);
    }
  }

  sendToRunner(runnerId: string, msg: ControlPlaneToRunner): boolean {
    if (this.changingMode.has(runnerId) && (msg.type === "durable_session_command" ||
        msg.type === "shell_open" || msg.type === "start_provider_login" || msg.type === "update_harness" ||
        msg.type === "prepare_idle_harness_update" || msg.type === "antigravity_setup" ||
        msg.type === "start_session" || msg.type === "prompt_session" || msg.type === "fork_session" ||
        msg.type === "steer_session" || msg.type === "invoke_session_command" || msg.type === "commit_session_role")) return false;
    const launch = msg.type === "durable_session_command" ? msg.command : msg;
    if (launch.type === "start_session") this.sendBackgroundPolicies(runnerId, launch.spec.sessionId);
    if (launch.type === "fork_session") this.sendBackgroundPolicies(runnerId, launch.targetSessionId);
    if (launch.type === "commit_session_role" || launch.type === "prompt_session") {
      this.sendBackgroundPolicies(runnerId, launch.sessionId);
    }
    if (msg.type === "fork_session" && typeof this.db.getSession === "function") {
      // Ensure a fork issued while registration hydration or preference replay is still yielding
      // copies the source session's current preferences rather than pre-offline values (#5219).
      const source = this.db.getSession(msg.sourceSessionId);
      if (source && source.runnerId === runnerId) {
        this.syncSessionArtifactUploads(source);
        this.syncSessionAgentQuestions(source);
        this.syncSessionPromptSuggestions(source);
        this.syncSessionProjectMemory(source);
      }
    }
    if ((msg.type === "steer_session" || msg.type === "invoke_session_command") && typeof this.db.sessionRouting === "function") {
      // Neither carries the Prompt Suggestions value, and a person's can be what turns it on (#5536).
      // Sent right ahead of it, a replay after a reconnect included, it reaches the turn in time.
      const target = this.db.sessionRouting(msg.sessionId);
      if (target?.runnerId === runnerId) this.syncSessionPromptSuggestions({ id: msg.sessionId, runnerId });
    }
    msg = this.withPromptSuggestionSetting(runnerId,
      this.withAgentQuestions(runnerId, this.withArtifactUploads(runnerId, this.withProjectMemory(runnerId, msg))));
    const socket = this.runnerSockets.get(runnerId);
    // A closing socket is not a delivery, and its close handler is already on the way.
    if (!socket || socket.open === false) return false;
    try {
      if (msg.type !== "ssh_work_probe") this.lastDispatch.set(socket, {});
      socket.send(JSON.stringify(msg));
      return true;
    } catch {
      // Keep the current-socket identity until the ordinary close handler runs. Pre-deleting here
      // makes onGone treat the close as stale and skips every durable disconnect side effect.
      try {
        if (socket.close) socket.close(1011, "runner send failed");
        else socket.terminate?.();
      } catch {
        // A broken close implementation must not turn a best-effort send into a control-plane
        // exception. Force-drop when possible; its close event still follows the shared teardown.
        try {
          socket.terminate?.();
        } catch {
          // The send already failed; callers receive false while teardown remains best-effort for
          // malformed test doubles or nonstandard WebSocket implementations.
        }
      }
      return false;
    }
  }

  /** Send one bounded runner frame and wait until the WebSocket implementation has flushed it.
   * High-volume protocols use this instead of synchronously enqueueing an aggregate catalog. */
  sendToRunnerAndWait(
    runnerId: string,
    msg: ControlPlaneToRunner,
    maxBufferedBytes: number,
    timeoutMs = 30_000,
  ): Promise<boolean> {
    const socket = this.runnerSockets.get(runnerId);
    if (!socket || this.changingMode.has(runnerId)) return Promise.resolve(false);
    this.lastDispatch.set(socket, {});
    const data = JSON.stringify(this.withProjectMemory(runnerId, msg));
    const bytes = Buffer.byteLength(data, "utf8");
    if ((socket.bufferedAmount ?? 0) + bytes > maxBufferedBytes) return Promise.resolve(false);
    // Narrow synchronous test doubles have no delivery callback. Preserve their established
    // behavior while production runner sockets take the flow-controlled callback path below.
    if (!socket.asyncDelivery) return Promise.resolve(this.sendToRunner(runnerId, msg));
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try {
          if (socket.terminate) socket.terminate();
          else socket.close?.(1013, "runner send timed out");
        } catch { /* timeout still releases the caller's retained frame */ }
        finish(false);
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      try {
        socket.send(data, (error) => {
          if (!error) {
            finish(this.runnerSockets.get(runnerId) === socket);
            return;
          }
          try {
            if (socket.close) socket.close(1011, "runner send failed");
            else socket.terminate?.();
          } catch {
            try { socket.terminate?.(); } catch { /* best-effort shared close path */ }
          }
          finish(false);
        });
      } catch {
        try {
          if (socket.close) socket.close(1011, "runner send failed");
          else socket.terminate?.();
        } catch {
          try { socket.terminate?.(); } catch { /* best-effort shared close path */ }
        }
        finish(false);
      }
    });
  }

  /**
   * Send a request that expects a correlated reply (e.g. a git action) and await
   * it. `msg.requestId` must match the id the runner echoes in its result.
   */
  requestFromRunner(
    runnerId: string,
    requestId: string,
    msg: ControlPlaneToRunner,
    timeoutMs = 30_000,
  ): Promise<RunnerRequestResult> {
    return new Promise((resolve, reject) => {
      const existing = this.pendingRequests.get(requestId);
      if (existing) {
        if (existing.runnerId !== runnerId) return reject(new Error("request id is already in use by another runner"));
        existing.waiters.push({ resolve, reject });
        return;
      }
      const pending: PendingRequest = { runnerId, waiters: [{ resolve, reject }], timer: undefined };
      if ((msg.type === "skills_sync" || msg.type === "skills_sync_manifest") &&
          msg.runnerId === runnerId && msg.requestId === requestId) {
        pending.skillAdmissionExpiresAt = this.skillRequestNow() + Math.min(timeoutMs, SKILL_REPORT_REQUEST_LIFETIME_MS);
      }
      this.pendingRequests.set(requestId, pending);
      this.armRunnerRequestTimeout(requestId, pending, timeoutMs);
      if (!this.sendToRunner(runnerId, msg)) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(requestId);
        reject(new RunnerRequestNotSentError());
      }
    });
  }

  /** Replacement registration projects existing authority, never dispatches or extends it. */
  pendingSkillRequests(runnerId: string): PendingSkillReportRequest[] {
    if (!this.isRunnerOnline(runnerId)) return [];
    const now = this.skillRequestNow();
    const requests: PendingSkillReportRequest[] = [];
    for (const [requestId, pending] of this.pendingRequests) {
      if (pending.runnerId !== runnerId || pending.skillAdmissionExpiresAt === undefined) continue;
      const remainingMs = pending.skillAdmissionExpiresAt - now;
      if (remainingMs <= 0) continue;
      requests.push({ requestId, remainingMs });
      if (requests.length === MAX_SKILL_REPORT_REQUESTS) break;
    }
    return requests;
  }

  /** Extend one exact request's inactivity deadline after verified protocol progress. */
  refreshRunnerRequestTimeout(runnerId: string, requestId: string, timeoutMs = 30_000): boolean {
    const pending = this.pendingRequests.get(requestId);
    if (!pending || pending.runnerId !== runnerId) return false;
    this.armRunnerRequestTimeout(requestId, pending, timeoutMs);
    return true;
  }

  private armRunnerRequestTimeout(requestId: string, pending: PendingRequest, timeoutMs: number): void {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      if (this.pendingRequests.get(requestId) !== pending) return;
      this.pendingRequests.delete(requestId);
      for (const waiter of pending.waiters) waiter.reject(new RunnerRequestTimeoutError());
    }, Math.max(1, timeoutMs));
  }

  /** Join an already-dispatched durable request without sending it again. Steering duplicates use
   * this to share the original receipt while preserving exactly-once admission. */
  waitForRunnerRequest(runnerId: string, requestId: string): Promise<RunnerRequestResult> {
    return new Promise((resolve, reject) => {
      const pending = this.pendingRequests.get(requestId);
      if (!pending || pending.runnerId !== runnerId) {
        reject(new Error("runner request is no longer in flight"));
        return;
      }
      pending.waiters.push({ resolve, reject });
    });
  }

  /** Cancel one exact correlated request without waiting for its transport timeout. */
  cancelRunnerRequest(runnerId: string, requestId: string, error = new Error("runner request was cancelled")): boolean {
    const pending = this.pendingRequests.get(requestId);
    if (!pending || pending.runnerId !== runnerId) return false;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(requestId);
    for (const waiter of pending.waiters) waiter.reject(error);
    return true;
  }

  /** Resolve a pending runner request with its result (git_result / session_history_result). */
  resolveRunnerRequest(result: RunnerRequestResult, sourceRunnerId?: string): boolean {
    const pending = this.pendingRequests.get(result.requestId);
    if (!pending || (sourceRunnerId !== undefined && pending.runnerId !== sourceRunnerId)) return false;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(result.requestId);
    for (const waiter of pending.waiters) waiter.resolve(result);
    return true;
  }

  /* ------------------------------- UI ------------------------------------ */

  addUiClient(
    client: Socket,
    info: UiClientInfo = { deviceId: null, close: () => {} },
    now = Date.now(),
  ): boolean {
    // Enforce both bounds before any principal-scoped list is materialized. Otherwise one paired
    // device could retain unbounded snapshots/visibility sets and stay in legacy global fan-out by
    // opening sockets that never send a subscription frame.
    if (this.uiClients.size >= this.maxUiClients) return false;
    const admissionKey = this.uiSubscriptionAdmissionKey(info);
    let matchingClients = 0;
    for (const existing of this.uiClients.values()) {
      if (this.uiSubscriptionAdmissionKey(existing) === admissionKey) matchingClients++;
      if (matchingClients >= this.maxUiClientsPerAdmissionKey) return false;
    }
    if (!this.admitUiConnectionStart(info, now)) return false;
    const revision = this.db.sessionListRevision?.();
    if (revision === undefined || revision !== this.snapshotCacheRevision) {
      this.snapshotCache.clear();
      this.snapshotCacheBytes = 0;
      this.snapshotCacheRevision = revision;
    }
    const paged = (info.uiProtocolVersion ?? 0) >= SESSION_SUMMARY_UI_PROTOCOL && typeof this.db.listSessionSummaries === "function";
    info.snapshotAccessRevision=this.db.sessionAccessRevision?.();
    const cacheKey = JSON.stringify([info.principal ?? null, info.uiProtocolVersion ?? null, this.snapshotQueueRevision]);
    const cached = revision === undefined ? undefined : this.snapshotCache.get(cacheKey);
    if (cached) {
      this.installUiSnapshot(client, info, cached.snapshot, cached.frames, cached.hiddenIds);
      return true;
    }
    const preparing=this.preparingSnapshots.get(cacheKey);
    if (paged && preparing?.revision===revision) {
      info.preparingSnapshot=true;
      info.snapshotVisibilityChanges = { sessions: new Map(),runners: new Map(),projects: new Map() };
      this.uiClients.set(client,info);
      preparing.clients.push({ client,info });
      return true;
    }
    if (paged) {
      info.preparingSnapshot = true;
      info.snapshotVisibilityChanges = { sessions: new Map(),runners: new Map(),projects: new Map() };
      this.uiClients.set(client, info);
      const pending = { revision, clients: [{ client, info }] };
      this.preparingSnapshots.set(cacheKey, pending);
      void (async () => {
        try {
          const sessions = info.principal ? this.db.cachedSessionSummariesForPrincipal?.(info.principal) : undefined;
          const summaries = sessions ?? await this.db.listSessionSummariesAsync(info.principal);
          if (summaries.length > 128) await new Promise<void>((resolve) => setImmediate(resolve));
          const snapshot = this.buildUiSnapshot(info, true, summaries);
          const frames = await serializeUiSnapshotAsync(snapshot);
          const hiddenIds = info.hiddenIndefiniteReminderSessionIds!;
          for (const target of pending.clients) {
            if (this.uiClients.get(target.client) !== target.info) continue;
            if (!frames) this.evictUiClient(target.client, target.info, 1009, "dashboard inventory is too large; open a session directly");
            else this.installUiSnapshot(target.client, target.info, snapshot, frames, hiddenIds);
          }
          if (frames && revision !== undefined && this.db.sessionListRevision?.() === revision) {
            this.cacheUiSnapshot(cacheKey, snapshot, frames, hiddenIds);
          }
        } catch {
          for (const target of pending.clients) {
            if (this.uiClients.get(target.client) === target.info) this.evictUiClient(target.client, target.info, 1011, "dashboard snapshot failed");
          }
        } finally {
          if (this.preparingSnapshots.get(cacheKey) === pending) this.preparingSnapshots.delete(cacheKey);
        }
      })();
      return true;
    }
    const snapshot = this.buildUiSnapshot(info, false);
    const frames = serializeUiSnapshot(snapshot, paged);
    if (!frames) {
      info.close(1009, "dashboard inventory is too large; update the dashboard or open a session directly");
      return false;
    }
    if (revision!==undefined) this.cacheUiSnapshot(cacheKey,snapshot,frames,info.hiddenIndefiniteReminderSessionIds!);
    this.installUiSnapshot(client,info,snapshot,frames,info.hiddenIndefiniteReminderSessionIds!);
    return true;
  }

  private buildUiSnapshot(info: UiClientInfo, paged: boolean, summarySessions?: SessionView[]): UiSnapshotMessage {
    const runners = info.principal ? this.db.listRunnersForPrincipal(info.principal) : this.db.listRunners();
    const allSessions = summarySessions ?? (paged && this.db.listSessionSummaries
      ? info.principal ? this.db.cachedSessionSummariesForPrincipal?.(info.principal) ?? this.db.listSessionSummaries(info.principal) : this.db.listSessionSummaries()
      : info.principal && this.db.listSessionDetailsForPrincipal
        ? this.db.listSessionDetailsForPrincipal(info.principal)
        : info.principal ? this.db.listSessionsForPrincipal(info.principal) : this.db.listSessions());
    const projects = info.principal ? this.db.listProjectsForPrincipal(info.principal, true) : this.db.listProjects(true);
    const globalAdmin = info.principal === undefined || this.isGlobalAdmin(info.principal);
    const reminderUserId = info.principal === undefined ? LOCAL_OWNER_USER_ID
      : info.principal.kind === "human" ? info.principal.userId : null;
    const allReminders = reminderUserId === null ? []
      : info.principal && this.db.listSessionRemindersForPrincipal
        ? this.db.listSessionRemindersForPrincipal(reminderUserId, info.principal)
        : this.db.listSessionReminders(reminderUserId)
          .filter((reminder) => info.principal === undefined || this.db.canAccessSession(info.principal, reminder.sessionId));
    const supportsIndefiniteReminders = this.supportsIndefiniteReminders(info);
    info.hiddenIndefiniteReminderSessionIds = new Set(supportsIndefiniteReminders ? [] : allReminders
      .filter((reminder) => reminder.scheduleKind === "someday" && reminder.state === "pending")
      .map((reminder) => reminder.sessionId));
    const sessions = allSessions.filter((session) => !info.hiddenIndefiniteReminderSessionIds!.has(session.id))
      .map((session) => projectCampaignStatusForUi(projectBackgroundRetryExhaustionForUi(session, info.uiProtocolVersion), info.uiProtocolVersion));
    const reminders = supportsIndefiniteReminders
      ? allReminders
      : allReminders.filter((reminder) => reminder.scheduleKind !== "someday");
    const worktreeSetupNoticeDismissals = reminderUserId === null
      ? [] : this.db.worktreeSetupNoticeDismissals(reminderUserId);
    const snapshotSessions = sessions.map((s) => s.projection === "summary" ? this.withQueue(s,true) :
      withSessionCommandPermissions(this.db, info.principal, this.dashboardView(s)));
    const snapshot: UiSnapshotMessage = {
      type: "snapshot",
      capabilities: {
        sessionSubscriptionsV2: true,
        boundedDelivery: true,
        paginatedSessionHistory: true,
        currentTurnOpening: true,
        subscriptionCoverage: true,
        projects: true,
        createProjectLocations: true,
        idempotentProjectCreation: true,
        accessScopeManagement: true,
        nativeTuiLaunch: true,
        stopBeforeArchive: true,
        stopFailureRecovery: true,
        unarchiveAndRestart: true,
        sessionReminders: true,
        ...(!info.principal || info.principal.kind === "human" && info.principal.role === "owner"
          ? { assistantDecisionHistory: true, assistantCiRerunDecisions: true, assistantReleaseDecisions: true, assistantThreadHarnessChange: true } : {}),
        indefiniteSessionReminders: true,
        worktreeSetupConfig: true,
        renameProjectLocations: true,
        evidenceLinkValidation: true,
        orchestratorRole: true,
        sessionRoleConversion: true,
      },
      runners,
      boxes: globalAdmin ? this.db.listBoxes() : [],
      sessions: snapshotSessions,
      projects,
      reminders,
      worktreeSetupNoticeDismissals,
    };
    return snapshot;
  }

  private cacheUiSnapshot(cacheKey: string,snapshot: UiSnapshotMessage,frames: readonly string[],hiddenIds: Set<string>): void {
    const bytes=frames.reduce((total,frame) => total+Buffer.byteLength(frame),0);
    if (bytes <= MAX_SHARED_SNAPSHOT_BYTES) {
      while (this.snapshotCache.size >= 4 || this.snapshotCacheBytes+bytes > MAX_SHARED_SNAPSHOT_BYTES) {
        const key = this.snapshotCache.keys().next().value;
        if (key === undefined) break;
        this.snapshotCacheBytes -= this.snapshotCache.get(key)!.bytes;
        this.snapshotCache.delete(key);
      }
      this.snapshotCache.set(cacheKey, { snapshot, frames, bytes, hiddenIds });
      this.snapshotCacheBytes += bytes;
    }
  }

  private installUiSnapshot(client: Socket, info: UiClientInfo, snapshot: UiSnapshotMessage,
    frames: readonly string[], hiddenIds: Set<string>): void {
    info.visibleRunnerIds = new Set(snapshot.runners.map((runner) => runner.runnerId));
    info.visibleSessionIds = new Set<string>();
    info.visibleSessionIdsOverflowed = false;
    for (const session of snapshot.sessions) {
      if (this.addBoundedSet(info.visibleSessionIds, session.id, this.maxUiVisibleSessionIds)) {
        info.visibleSessionIdsOverflowed = true;
      }
    }
    info.visibleProjectIds = new Set((snapshot.projects ?? []).map((project) => project.id));
    info.hiddenIndefiniteReminderSessionIds = new Set<string>();
    info.hiddenIndefiniteReminderOverflowed = false;
    for (const hiddenId of hiddenIds) {
      if (this.addBoundedSet(info.hiddenIndefiniteReminderSessionIds, hiddenId, this.maxUiHiddenReminderSessionIds)) {
        info.hiddenIndefiniteReminderOverflowed = true;
      }
    }
    if (info.principal) {
      const priorPermissions = info.sentCommandPermissions;
      const nextPermissions = new Map<string, string>();
      let overflowed = info.sentCommandPermissionsOverflowed === true;
      for (const session of snapshot.sessions) {
        if (this.setBoundedMap(nextPermissions, session.id, permissionsKey(session), this.maxUiSentCommandPermissions)) {
          overflowed = true;
        }
      }
      for (const [id, key] of priorPermissions ?? []) {
        if (this.setBoundedMap(nextPermissions, id, key, this.maxUiSentCommandPermissions)) {
          overflowed = true;
        }
      }
      info.sentCommandPermissions = nextPermissions;
      info.sentCommandPermissionsOverflowed = overflowed;
    }
    for (const [changes, visible, limit, isSession] of [
      [info.snapshotVisibilityChanges?.sessions, info.visibleSessionIds, this.maxUiVisibleSessionIds, true],
      [info.snapshotVisibilityChanges?.runners, info.visibleRunnerIds, Number.POSITIVE_INFINITY, false],
      [info.snapshotVisibilityChanges?.projects, info.visibleProjectIds, Number.POSITIVE_INFINITY, false],
    ] as const) {
      for (const [id, present] of changes ?? []) {
        if (present) {
          if (Number.isFinite(limit)) {
            if (this.addBoundedSet(visible, id, limit) && isSession) {
              info.visibleSessionIdsOverflowed = true;
            }
          } else {
            visible.add(id);
          }
        } else {
          visible.delete(id);
        }
      }
    }
    for (const [id,present] of info.snapshotVisibilityChanges?.sessions ?? []) {
      if (!present) info.sentCommandPermissions?.delete(id);
    }
    info.snapshotVisibilityChanges = undefined;
    info.initialFrames = frames;
    info.snapshotSessionIds = [...new Set([...snapshot.sessions.map((session) => session.id),
      ...(snapshot.reminders ?? []).map((reminder) => reminder.sessionId)])];
    info.initialFrameIndex = 0;
    info.preparingSnapshot=false;
    this.uiClients.set(client,info);
    this.pumpUiClient(client,info);
  }

  removeUiClient(client: Socket): void {
    const info = this.uiClients.get(client);
    if (!info) return;
    this.uiClients.delete(client);
    // A ws send callback closes over `info`. It may be delayed indefinitely (or never fire) after
    // a transport close, so release every queued payload here rather than waiting for that callback.
    info.outbound = [];
    info.queuedBytes = 0;
    info.sending = false;
    info.initialFrames = undefined;
    info.snapshotSessionIds = undefined;
    info.snapshotVisibilityChanges = undefined;
    info.visibleSessionIds?.clear();
    info.visibleSessionIdsOverflowed = false;
    info.visibleRunnerIds?.clear();
    info.visibleProjectIds?.clear();
    info.subscribedSessionIds?.clear();
    info.observedBackgroundDeliveryKeys?.clear();
    info.hiddenIndefiniteReminderSessionIds?.clear();
    info.hiddenIndefiniteReminderOverflowed = false;
    info.sentCommandPermissions?.clear();
    info.sentCommandPermissionsOverflowed = false;
    info.pendingPermissionRefresh = undefined;
    info.sentSessionUpserts?.clear();
    info.sessionAccess = undefined;
    if (this.uiClients.size === 0) this.clearAllSessionUpsertPacing();
  }

  /** Replace the high-volume live stream selection. Undefined means a pre-subscription dashboard
   * and deliberately keeps legacy fan-out; an explicit empty set means metadata-only. Authorization
   * is still rechecked for every message, so a guessed id never grants future access. */
  setUiSessionSubscriptions(
    client: Socket,
    revision: number,
    sessionIds: readonly string[],
    now = Date.now(),
  ): UiSubscriptionApplyResult {
    const info = this.uiClients.get(client);
    if (!info) return { ok: false, reason: "client_missing" };
    if (info.lastSubscriptionRevision !== undefined && revision <= info.lastSubscriptionRevision) {
      return { ok: false, reason: "stale_revision" };
    }
    if (!this.admitUiSubscription(info, now)) {
      return { ok: false, reason: "rate_limited" };
    }

    const acceptedSessionIds = [...new Set(info.principal
      ? sessionIds.filter((sessionId) => this.db.canAccessSession(info.principal!, sessionId))
      : sessionIds)]
      .filter((sessionId) =>
        !info.hiddenIndefiniteReminderSessionIds?.has(sessionId) &&
        !(info.hiddenIndefiniteReminderOverflowed && this.hasPendingSomedayReminder(info, sessionId)),
      )
      .slice(0, this.maxUiSubscribedSessionIds)
      .sort();
    // Every accepted session streams from this point on. Persisted events are broadcast only after
    // they are stored, and this read and the selection change share one synchronous step, so every
    // later event of the reported epoch reaches the socket (#5222). Each acknowledgement certifies
    // every accepted session, including ones the previous selection already held: a reader that
    // ignores a superseded acknowledgement still receives a certificate from the current one.
    const coverage: UiSessionSubscriptionCoverage[] = [];
    for (const sessionId of acceptedSessionIds) {
      const covered = this.db.sessionStreamCoverage(sessionId);
      if (covered) coverage.push({ sessionId, ...covered });
    }
    info.subscribedSessionIds = new Set(acceptedSessionIds);
    info.lastSubscriptionRevision = revision;
    this.safeSend(client, {
      type: "session_subscriptions_applied",
      revision,
      sessionIds: acceptedSessionIds,
      ...(coverage.length ? { coverage } : {}),
    });
    return { ok: true, sessionIds: acceptedSessionIds };
  }

  /** Record receipt of a durable continuation projection by this authenticated dashboard. This
   * does not claim an OS notification was displayed or that a human opened it. */
  acknowledgeUiBackgroundDelivery(
    client: Socket,
    sessionId: string,
    continuationId: string,
    now = Date.now(),
  ): boolean {
    const info = this.uiClients.get(client);
    if (!info) return false;
    if (!Number.isSafeInteger(now) || now < 0) return false;
    if (info.backgroundObservationWindowStartedAt === undefined ||
        now < info.backgroundObservationWindowStartedAt ||
        now - info.backgroundObservationWindowStartedAt >= UI_BACKGROUND_OBSERVATION_RATE_WINDOW_MS) {
      info.backgroundObservationWindowStartedAt = now;
      info.backgroundObservationsInWindow = 0;
    }
    if ((info.backgroundObservationsInWindow ?? 0) >=
        MAX_UI_BACKGROUND_OBSERVATIONS_PER_WINDOW) return false;
    info.backgroundObservationsInWindow = (info.backgroundObservationsInWindow ?? 0) + 1;
    if (info.principal && !this.db.canAccessSession(info.principal, sessionId)) return false;
    const key = `${sessionId}\u0000${continuationId}`;
    const observed = info.observedBackgroundDeliveryKeys ??= new Set();
    if (observed.has(key)) return false;
    if (observed.size >= MAX_UI_BACKGROUND_OBSERVATIONS_PER_CONNECTION) {
      const oldest = observed.values().next().value;
      if (oldest !== undefined) observed.delete(oldest);
    }
    observed.add(key);
    const changed = this.db.acknowledgeBackgroundDelivery(sessionId, continuationId, now);
    if (changed) this.sessionChangedById(sessionId);
    return changed;
  }

  private uiSubscriptionAdmissionKey(info: UiClientInfo): string {
    const principal = info.principal;
    const deviceId = info.deviceId ?? (principal?.kind === "human" ? principal.deviceId : null);
    if (deviceId) return JSON.stringify(["device", deviceId]);
    if (principal?.kind === "human") {
      return JSON.stringify(["human", principal.organizationId, principal.userId]);
    }
    if (principal?.kind === "agent") {
      return JSON.stringify(["agent", principal.organizationId, principal.actorId]);
    }
    // Runtime loopback clients normally carry the local owner principal. Conservatively sharing one
    // bucket keeps legacy/test callers without identity from bypassing admission through reconnects.
    return '["fallback","local-legacy"]';
  }

  private refreshRateWindow(admission: UiSubscriptionAdmission, now: number): void {
    admission.lastSeenAt = now;
    if (now < admission.windowStartedAt || now - admission.windowStartedAt >= UI_CONNECTION_RATE_WINDOW_MS) {
      admission.windowStartedAt = now;
      admission.updatesInWindow = 0;
    }
  }

  private admitUiConnectionStart(info: UiClientInfo, now: number): boolean {
    let global = this.uiConnectionGlobalAdmission;
    if (!global) {
      global = { windowStartedAt: now, updatesInWindow: 0, lastSeenAt: now };
      this.uiConnectionGlobalAdmission = global;
    }
    this.refreshRateWindow(global, now);

    for (const [key, admission] of this.uiConnectionAdmissions) {
      if (now - admission.lastSeenAt < UI_SUBSCRIPTION_ADMISSION_TTL_MS) break;
      this.uiConnectionAdmissions.delete(key);
    }
    const key = this.uiSubscriptionAdmissionKey(info);
    let admission = this.uiConnectionAdmissions.get(key);
    if (admission) {
      this.uiConnectionAdmissions.delete(key);
      this.uiConnectionAdmissions.set(key, admission);
    } else {
      while (this.uiConnectionAdmissions.size >= this.uiSubscriptionAdmissionMaxKeys) {
        const oldest = this.uiConnectionAdmissions.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.uiConnectionAdmissions.delete(oldest);
      }
      admission = { windowStartedAt: now, updatesInWindow: 0, lastSeenAt: now };
      this.uiConnectionAdmissions.set(key, admission);
    }
    this.refreshRateWindow(admission, now);
    // Check both buckets before consuming either. A caller already over its own allowance must not
    // be able to exhaust the global bucket with requests that will never be admitted.
    if (global.updatesInWindow >= this.maxUiConnectionStartsGlobalPerWindow ||
        admission.updatesInWindow >= this.maxUiConnectionStartsPerWindow) return false;
    global.updatesInWindow++;
    admission.updatesInWindow++;
    return true;
  }

  private pruneUiSubscriptionAdmissions(now: number): void {
    // Map insertion order is LRU order because every access below moves its entry to the tail.
    for (const [key, admission] of this.uiSubscriptionAdmissions) {
      if (now - admission.lastSeenAt < UI_SUBSCRIPTION_ADMISSION_TTL_MS) break;
      this.uiSubscriptionAdmissions.delete(key);
    }
  }

  private admitUiSubscription(info: UiClientInfo, now: number): boolean {
    this.pruneUiSubscriptionAdmissions(now);
    const key = this.uiSubscriptionAdmissionKey(info);
    let admission = this.uiSubscriptionAdmissions.get(key);
    if (admission) {
      this.uiSubscriptionAdmissions.delete(key);
      admission.lastSeenAt = now;
      this.uiSubscriptionAdmissions.set(key, admission);
    } else {
      while (this.uiSubscriptionAdmissions.size >= this.uiSubscriptionAdmissionMaxKeys) {
        const oldest = this.uiSubscriptionAdmissions.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.uiSubscriptionAdmissions.delete(oldest);
      }
      admission = { windowStartedAt: now, updatesInWindow: 0, lastSeenAt: now };
      this.uiSubscriptionAdmissions.set(key, admission);
    }
    if (now < admission.windowStartedAt ||
        now - admission.windowStartedAt >= UI_SUBSCRIPTION_RATE_WINDOW_MS) {
      admission.windowStartedAt = now;
      admission.updatesInWindow = 0;
    }
    if (admission.updatesInWindow >= MAX_UI_SUBSCRIPTION_UPDATES_PER_WINDOW) return false;
    admission.updatesInWindow++;
    return true;
  }

  /** Sever every live /ui stream authenticated by a now-revoked device. Called right after the
   * device row is deleted, so a lost/stolen phone stops receiving events immediately rather than
   * riding its already-open socket until it happens to drop. */
  closeUiClientsForDevice(deviceId: string): void {
    for (const [client, info] of this.uiClients) {
      if (info.deviceId === deviceId) {
        try {
          info.close();
        } catch {
          /* already closing */
        }
        this.removeUiClient(client);
      }
    }
  }

  /** Scope changes invalidate the client's cached authorization snapshot. Reconnect creates a
   * fresh filtered snapshot, so a revoked team/membership grant cannot continue receiving data.
   * Organization admins stay connected, but ownership decides their Stop Job verdict (#1843) and
   * with it the queue-hold advice in an Orchestrator's Held Children (#1875), so each is resent the
   * sessions whose verdict or advice the change moved. */
  closeScopedUiClients(): void {
    for (const [client, info] of this.uiClients) {
      if (info.principal === undefined || this.isOrganizationAdmin(info.principal)) continue;
      try {
        info.close();
      } catch {
        /* already closing */
      }
      this.removeUiClient(client);
    }
    this.refreshSessionCommandPermissions();
  }

  private isHiddenIndefiniteReminderSession(info: UiClientInfo, sessionId: string): boolean {
    if (this.supportsIndefiniteReminders(info)) return false;
    return Boolean(info.hiddenIndefiniteReminderSessionIds?.has(sessionId)) ||
      this.hasPendingSomedayReminder(info, sessionId);
  }

  private refreshSessionCommandPermissions(): void {
    let unarchivedIds: string[] | undefined;
    for (const [client, info] of this.uiClients) {
      const principal = info.principal;
      if (!principal || !info.sentCommandPermissions) continue;
      if (info.sentCommandPermissionsOverflowed || info.visibleSessionIdsOverflowed) {
        if (unarchivedIds === undefined) {
          unarchivedIds = typeof this.db.listSessionHubStates === "function"
            ? this.db.listSessionHubStates(false).map((row) => row.id)
            : this.db.listSessions({ includeArchived: false }).map((session) => session.id);
        }
        const candidates = new Set<string>();
        for (const id of info.sentCommandPermissions.keys()) candidates.add(id);
        for (const id of info.visibleSessionIds ?? []) candidates.add(id);
        for (const id of unarchivedIds) candidates.add(id);
        info.pendingPermissionRefresh = {
          ids: [...candidates],
          index: 0,
          deferred: [],
          ready: [],
          barrierCutoffSeq: info.nextOutboundSeq ?? 0,
          preferNext: true,
          atLimitSkips: 0,
        };
        this.pumpUiClient(client, info);
        continue;
      }
      const candidates: string[] = [];
      for (const sessionId of info.sentCommandPermissions.keys()) {
        if (!info.visibleSessionIds?.has(sessionId)) continue;
        candidates.push(sessionId);
      }
      if (candidates.length === 0) continue;
      info.pendingPermissionRefresh = {
        ids: candidates,
        index: 0,
        deferred: [],
        ready: [],
        barrierCutoffSeq: info.nextOutboundSeq ?? 0,
        preferNext: true,
        atLimitSkips: 0,
      };
      this.pumpUiClient(client, info);
    }
  }

  /** Build a single projected permission-refresh upsert frame for `sessionId` if its verdict/view
   * changed and it is authorized and visible on `info`. Side effects (updating sentCommandPermissions
   * and splicing a replaced queued upsert) are deferred to `commit()` so callers can verify byte
   * headroom before committing (#5224). Returns undefined when skipped. */
  private buildPermissionRefreshFrame(
    info: UiClientInfo,
    principal: AuthPrincipal,
    sessionId: string,
  ): { frame: OutboundFrame; replacedBytes: number; commit: () => void } | undefined {
    if (!info.sentCommandPermissions) return undefined;
    if (!this.db.canAccessSession(principal, sessionId)) return undefined;
    if (this.isHiddenIndefiniteReminderSession(info, sessionId)) return undefined;
    const session = this.db.getSession(sessionId);
    if (!session) return undefined;
    const view = withSessionCommandPermissions(this.db, principal, this.dashboardView(session));
    const key = permissionsKey(view);
    if (info.sentCommandPermissions.get(sessionId) === key) return undefined;
    const upsertMsg: ControlPlaneToUi = { type: "session_upsert", session: view };
    const projected = projectCampaignStatusForUi(
      projectBackgroundRetryExhaustionForUi(upsertMsg, info.uiProtocolVersion),
      info.uiProtocolVersion,
    );
    if (projected.type !== "session_upsert") return undefined;
    const reuseInventory = (info.uiProtocolVersion ?? 0) >= SESSION_UPSERT_BACKGROUND_REUSE_UI_PROTOCOL;
    const prepared = prepareSessionUpsert(projected, reuseInventory);
    const { identity, compactData, fullData } = prepared;
    const coalesceKey = `session:${identity.id}`;
    const sent = info.sentSessionUpserts?.get(identity.id);
    const outbound = info.outbound;
    const queuedIdx = outbound ? outbound.findIndex((frame) => frame.coalesceKey === coalesceKey) : -1;
    const queued = queuedIdx === -1 ? undefined : outbound![queuedIdx]!;
    if ((queued?.sessionUpsert ?? sent)?.digest === identity.digest) {
      // Verdict is already identical to what the dashboard has or will receive; record key so we don't recheck.
      if (this.setBoundedMap(info.sentCommandPermissions, sessionId, key, this.maxUiSentCommandPermissions)) {
        info.sentCommandPermissionsOverflowed = true;
      }
      return undefined;
    }
    const data = compactData && sent?.inventoryDigest === identity.inventoryDigest ? compactData : fullData();
    const frame: OutboundFrame = { data, bytes: Buffer.byteLength(data, "utf8"), coalesceKey, sessionUpsert: identity };
    return {
      frame,
      replacedBytes: queued?.bytes ?? 0,
      commit: () => {
        if (info.sentCommandPermissions) {
          if (this.setBoundedMap(info.sentCommandPermissions, sessionId, key, this.maxUiSentCommandPermissions)) {
            info.sentCommandPermissionsOverflowed = true;
          }
        }
        if (queued && info.outbound) {
          const currentIdx = info.outbound.indexOf(queued);
          if (currentIdx !== -1) {
            info.outbound.splice(currentIdx, 1);
            info.queuedBytes = Math.max(0, (info.queuedBytes ?? 0) - queued.bytes);
          }
        }
      },
    };
  }

  /** Pull the next changed command-permission frame on demand so pumpUiClient can fairly interleave
   * permission refreshes with live outbound traffic without queueing bursts onto outbound (#5224).
   * Sessions with a pre-existing queued event, history reset, or removal barrier in outbound are
   * deferred in `pending.deferred` and moved to `pending.ready` once their last pre-existing barrier
   * shifts out, so refreshes never consume an outbound slot or mutate sentCommandPermissions before send. */
  private nextPermissionRefreshFrame(
    client: Socket,
    info: UiClientInfo,
    enforceCombinedByteCeiling: boolean,
  ): { frame?: OutboundFrame; blockedByBytes?: boolean } {
    const pending = info.pendingPermissionRefresh;
    const principal = info.principal;
    if (!pending || !principal || !info.sentCommandPermissions || this.uiClients.get(client) !== info) {
      return {};
    }
    while (pending.ready.length > 0 || pending.index < pending.ids.length) {
      if (this.uiClients.get(client) !== info || info.pendingPermissionRefresh !== pending) return {};
      const fromReady = pending.ready.length > 0;
      const sessionId = fromReady ? pending.ready.shift()! : pending.ids[pending.index++]!;
      // Preserve pre-existing event/reset/removal ordering (#2760): if this exact session has a
      // queued barrier from before the refresh began, defer until that last barrier shifts out.
      if (
        !fromReady &&
        info.outbound?.some(
          (frame) =>
            frame.barrierSessionId === sessionId &&
            (frame.outboundSeq ?? 0) <= pending.barrierCutoffSeq,
        )
      ) {
        if (!pending.deferred.includes(sessionId)) pending.deferred.push(sessionId);
        continue;
      }
      const candidate = this.buildPermissionRefreshFrame(info, principal, sessionId);
      if (!candidate) continue;
      if (
        enforceCombinedByteCeiling &&
        (client.bufferedAmount ?? 0) +
          Math.max(0, (info.queuedBytes ?? 0) - candidate.replacedBytes) +
          candidate.frame.bytes >
          MAX_UI_BUFFERED_BYTES
      ) {
        // Defer without committing sentCommandPermissions or splicing outbound until an ordinary frame frees bytes.
        pending.ready.unshift(sessionId);
        return { blockedByBytes: true };
      }
      candidate.commit();
      if (
        pending.ready.length === 0 &&
        pending.index >= pending.ids.length &&
        pending.deferred.length === 0 &&
        info.pendingPermissionRefresh === pending
      ) {
        info.pendingPermissionRefresh = undefined;
      }
      return { frame: candidate.frame };
    }
    if (
      pending.ready.length === 0 &&
      pending.index >= pending.ids.length &&
      pending.deferred.length === 0 &&
      info.pendingPermissionRefresh === pending
    ) {
      info.pendingPermissionRefresh = undefined;
    }
    return {};
  }

  /** Role changes can turn a socket that connected as admin into a scoped member. Close every
   * cached principal in the organization so no pre-change privilege survives until reconnect.
   * A change that leaves every principal authorized passes an ordinary close code instead, so the
   * UI reconnects promptly rather than treating it as an authorization failure. */
  closeOrganizationUiClients(organizationId: string, code?: number, reason?: string): void {
    for (const [client, info] of this.uiClients) {
      if (info.principal?.organizationId !== organizationId) continue;
      try {
        info.close(code, reason);
      } catch {
        /* already closing */
      }
      this.removeUiClient(client);
    }
  }

  /** A member's own role or status changed (#2606). Close every socket that member opened, in any
   * organization and on any device, with the authorization close (1008), so no cached pre-change
   * privilege survives until reconnect. Status belongs to the user rather than one membership. */
  closeUserUiClients(userId: string): void {
    for (const [client, info] of this.uiClients) {
      if (info.principal?.kind !== "human" || info.principal.userId !== userId) continue;
      try {
        info.close();
      } catch {
        /* already closing */
      }
      this.removeUiClient(client);
    }
  }

  /** The organization's member directory changed without changing any connected principal's own
   * access (#2606), so its dashboards refetch their identity in place instead of reconnecting.
   * Callers close the sockets of a member whose own access changed first. The command-permission
   * verdicts already sent are rechecked too, so a verdict that reads another member's facts cannot
   * go stale on a socket that stays open. */
  identityDirectoryChanged(organizationId: string): void {
    this.broadcast({ type: "identity_directory_changed" },
      (principal) => principal?.organizationId === organizationId);
    this.refreshSessionCommandPermissions();
  }

  /* --------------------------- Broadcasts -------------------------------- */

  runnerChanged(runnerId: string): void {
    const runner = this.db.getRunner(runnerId);
    if (runner) this.broadcast({ type: "runner_upsert", runner });
  }

  runnerRemoved(runnerId: string): void {
    this.broadcast({ type: "runner_removed", runnerId }, (_principal, info) => {
      const visible = info.visibleRunnerIds?.has(runnerId) ?? true;
      info.visibleRunnerIds?.delete(runnerId);
      info.snapshotVisibilityChanges?.runners.set(runnerId,false);
      return visible;
    });
  }

  boxChanged(boxId: string): void {
    const box = this.db.getBox(boxId);
    if (box) this.broadcast({ type: "box_upsert", box });
  }

  boxRemoved(boxId: string): void {
    this.broadcast({ type: "box_removed", boxId });
  }

  /** Observers of every session upsert and removal, such as the campaign work ledger's observed-
   * status invalidation (#2417). They must be cheap and must not throw. */
  private readonly sessionObservers: Array<{ changed(sessionId: string): void; removed(sessionId: string): void }> = [];

  observeSessions(observer: { changed(sessionId: string): void; removed(sessionId: string): void }): void {
    this.sessionObservers.push(observer);
  }

  sessionChanged(session: SessionView, refreshProject = true, forceProjectMemorySync = false): void {
    for (const observer of this.sessionObservers) observer.changed(session.id);
    const previousState = this.sessionProjectState.get(session.id);
    const nextState = this.projectStateKey(session);
    if (session.archived) this.sessionProjectState.delete(session.id);
    else this.setSessionProjectState(session.id, nextState);
    const wasOccupyingParentCapacity = this.sessionParentCapacityState.has(session.id);
    const nowOccupyingParentCapacity = this.occupiesParentCapacity(session);
    if (nowOccupyingParentCapacity) this.sessionParentCapacityState.add(session.id);
    else this.sessionParentCapacityState.delete(session.id);
    this.publishSessionUpsert(session);
    // A child's creation, restart, terminal state, or archive transition can change its parent's
    // live-capacity projection. Broadcast the direct parent only for those transitions and only
    // when a dashboard can receive it; the cache still advances while no dashboard is connected.
    if (
      session.parentSessionId &&
      wasOccupyingParentCapacity !== nowOccupyingParentCapacity &&
      this.uiClients.size > 0
    ) {
      const parent = this.db.getSession(session.parentSessionId);
      if (parent) this.publishSessionUpsert(parent);
    }
    if (!refreshProject) return;
    const projectMemoryDirty = this.db.consumePendingProjectMemorySync?.(
      session.id,
      session.projectId ?? null,
      session.updatedAt,
    ) ?? false;
    const archivedProjectCountDirty = session.archived
      ? (this.db.consumePendingArchivedProjectRefresh?.(
          session.id,
          session.projectId ?? null,
          session.updatedAt,
        ) ?? false)
      : false;
    if (
      previousState === nextState &&
      !projectMemoryDirty &&
      !forceProjectMemorySync &&
      !archivedProjectCountDirty
    ) {
      return;
    }
    if (
      previousState === undefined &&
      session.archived &&
      !projectMemoryDirty &&
      !forceProjectMemorySync &&
      !archivedProjectCountDirty
    ) {
      return;
    }
    const previousProjectId = previousState?.split("\u0000", 1)[0] || null;
    if (
      forceProjectMemorySync || projectMemoryDirty ||
      (previousState === undefined
        ? (!session.archived && (this.sessionProjectStateOverflowed || session.projectId !== null))
        : previousProjectId !== session.projectId)
    ) {
      this.syncSessionProjectMemory(session);
    }
    if (previousProjectId && previousProjectId !== session.projectId) this.projectChangedById(previousProjectId);
    if (session.projectId) this.projectChangedById(session.projectId);
  }

  /** Broadcast a session's record, pacing streaming-only changes (#2760). Event ingest publishes
   * only after broadcasting the event that caused the change, synchronously; pacing only ever sends
   * later, by a flush that re-reads the session. So a paced upsert never reaches a dashboard ahead
   * of its event, and the per-client queue keeps that order because a replaced upsert moves to the
   * tail. */
  private publishSessionUpsert(session: SessionView): void {
    if (this.uiClients.size === 0) {
      this.forgetSessionUpsertPacing(session.id);
      return;
    }
    const view = this.dashboardView(session);
    if (view.archived || isTerminal(view.status)) {
      this.forgetSessionUpsertPacing(view.id);
      this.broadcastSessionUpsert(view);
      return;
    }
    const keys = sessionPacingKeys(view);
    const now = Date.now();
    this.pruneSessionUpsertPacing(now);
    const pacing = this.sessionUpsertPacing.get(view.id);
    if (pacing?.sent.transition === keys.transition) {
      if (pacing.sent.streaming === keys.streaming) {
        // The shared view is unchanged, but a viewer's permissions or attention may have moved.
        // Compare the projected frames without resetting the streaming clock or its trailing send.
        this.broadcastSessionUpsert(view);
        return;
      }
      if (pacing.timer) return;
      // Clamped, so a wall clock stepped backwards cannot hold a paced update past one interval.
      const wait = Math.min(pacing.sentAt + SESSION_STREAMING_UPSERT_INTERVAL_MS - now, SESSION_STREAMING_UPSERT_INTERVAL_MS);
      if (wait > 0) {
        pacing.timer = setTimeout(() => this.flushSessionUpsert(view.id), wait);
        pacing.timer.unref?.();
        return;
      }
    }
    this.sendSessionUpsert(view, keys, now);
  }

  private flushSessionUpsert(sessionId: string): void {
    const pacing = this.sessionUpsertPacing.get(sessionId);
    if (!pacing) return;
    pacing.timer = undefined;
    try {
      const session = this.uiClients.size > 0 ? this.db.getSession(sessionId) : null;
      if (!session) {
        this.forgetSessionUpsertPacing(sessionId);
        return;
      }
      const view = this.dashboardView(session);
      const keys = sessionPacingKeys(view);
      if (pacing.sent.transition === keys.transition && pacing.sent.streaming === keys.streaming) {
        const now = Date.now();
        if (now - pacing.sentAt >= SESSION_STREAMING_UPSERT_INTERVAL_MS || view.archived || isTerminal(view.status)) {
          this.forgetSessionUpsertPacing(sessionId);
        } else {
          this.scheduleSessionUpsertPacingSweep(now);
        }
        this.broadcastSessionUpsert(view);
      } else if (view.archived || isTerminal(view.status)) {
        this.forgetSessionUpsertPacing(sessionId);
        this.broadcastSessionUpsert(view);
      } else {
        this.sendSessionUpsert(view, keys, Date.now());
      }
    } catch {
      // A timer has no caller to report to, and a throw here would end the process; the database
      // is closing at shutdown. Forgetting the entry sends the next change of this session at once.
      this.forgetSessionUpsertPacing(sessionId);
    }
  }

  private sendSessionUpsert(view: SessionView, keys: SessionPacingKeys, now: number): void {
    // The newest view supersedes any pending flush, and re-insertion keeps send order for pruning.
    this.forgetSessionUpsertPacing(view.id);
    this.sessionUpsertPacing.set(view.id, { sent: keys, sentAt: now });
    this.scheduleSessionUpsertPacingSweep(now);
    this.broadcastSessionUpsert(view);
  }

  private scheduleSessionUpsertPacingSweep(now: number): void {
    if (this.sessionUpsertPacingSweepTimer || this.sessionUpsertPacing.size === 0) return;
    let earliestSentAt: number | undefined;
    for (const pacing of this.sessionUpsertPacing.values()) {
      if (!pacing.timer) {
        earliestSentAt = pacing.sentAt;
        break;
      }
    }
    if (earliestSentAt === undefined) return;
    const wait = Math.max(
      0,
      Math.min(earliestSentAt + SESSION_STREAMING_UPSERT_INTERVAL_MS - now, SESSION_STREAMING_UPSERT_INTERVAL_MS),
    );
    this.sessionUpsertPacingSweepTimer = setTimeout(() => {
      this.sessionUpsertPacingSweepTimer = undefined;
      if (this.uiClients.size === 0) {
        this.clearAllSessionUpsertPacing();
        return;
      }
      const tickNow = Date.now();
      this.pruneSessionUpsertPacing(tickNow);
      this.scheduleSessionUpsertPacingSweep(tickNow);
    }, wait);
    this.sessionUpsertPacingSweepTimer.unref?.();
  }

  private clearAllSessionUpsertPacing(): void {
    if (this.sessionUpsertPacingSweepTimer) {
      clearTimeout(this.sessionUpsertPacingSweepTimer);
      this.sessionUpsertPacingSweepTimer = undefined;
    }
    for (const pacing of this.sessionUpsertPacing.values()) {
      if (pacing.timer) clearTimeout(pacing.timer);
    }
    this.sessionUpsertPacing.clear();
  }

  private broadcastSessionUpsert(view: SessionView): void {
    this.broadcast({ type: "session_upsert", session: view });
    if (view.role === "assistant") {
      try { this.assistantSessionListener?.(view); } catch { /* A thread republish never blocks the session's own. */ }
    }
  }

  private assistantSessionListener?: (view: SessionView) => void;
  /** Called with each published view of an Assistant thread's session, so its thread follows. */
  onAssistantSessionUpsert(listener: (view: SessionView) => void): void {
    this.assistantSessionListener = listener;
  }

  private forgetSessionUpsertPacing(sessionId: string): void {
    const pacing = this.sessionUpsertPacing.get(sessionId);
    if (!pacing) return;
    if (pacing.timer) clearTimeout(pacing.timer);
    this.sessionUpsertPacing.delete(sessionId);
    if (this.sessionUpsertPacing.size === 0 && this.sessionUpsertPacingSweepTimer) {
      clearTimeout(this.sessionUpsertPacingSweepTimer);
      this.sessionUpsertPacingSweepTimer = undefined;
    }
  }

  /** An entry outside its interval no longer paces anything: the next change is sent at once. */
  private pruneSessionUpsertPacing(now: number): void {
    for (const [sessionId, pacing] of this.sessionUpsertPacing) {
      if (now - pacing.sentAt < SESSION_STREAMING_UPSERT_INTERVAL_MS) break;
      if (!pacing.timer) this.sessionUpsertPacing.delete(sessionId);
    }
  }

  private projectStateKey(
    session: Pick<SessionView, "projectId" | "archived" | "status" | "projectLocationId">,
  ): string {
    const active = !session.archived && ["queued", "starting", "running", "input_required"].includes(session.status);
    return `${session.projectId ?? ""}\u0000${session.archived ? 1 : 0}\u0000${active ? 1 : 0}` +
      `\u0000${session.projectLocationId ?? ""}`;
  }

  private occupiesParentCapacity(session: Pick<SessionView, "archived" | "status">): boolean {
    return !session.archived && !isTerminal(session.status);
  }

  projectChanged(project: ProjectView): void {
    this.broadcast({ type: "project_upsert", project });
  }

  private syncSessionProjectMemory(
    session: Pick<SessionView, "id" | "runnerId" | "projectId">,
    cache?: Map<string, ProjectMemorySharing>,
  ): void {
    if ((this.runnerProtocolVersion(session.runnerId) ?? 0) < PROJECT_MEMORY_MIN_PROTOCOL) return;
    let sharing: ProjectMemorySharing = "separate";
    if (session.projectId) {
      const cached = cache?.get(session.projectId);
      if (cached !== undefined) sharing = cached;
      else {
        sharing = this.db.projectMemorySharing(session.projectId);
        cache?.set(session.projectId, sharing);
      }
    }
    this.sendToRunner(session.runnerId, { type: "set_session_project_memory", sessionId: session.id,
      projectMemory: { projectId: session.projectId ?? null, sharing } });
  }

  private syncSessionPreferencesForPass(
    session: Pick<SessionView, "id" | "runnerId" | "projectId">,
    projectId: string | undefined,
    runnerId: string | undefined,
    caches: {
      artifactUploads: Map<string | undefined, ArtifactUploadPreference>;
      projectMemory: Map<string, ProjectMemorySharing>;
    },
  ): void {
    if (runnerId) {
      this.syncSessionArtifactUploads(session, undefined, caches.artifactUploads);
      this.syncSessionAgentQuestions(session);
      this.syncSessionPromptSuggestions(session);
    }
    if (projectId && session.projectId !== projectId) return;
    this.syncSessionProjectMemory(session, caches.projectMemory);
  }

  syncProjectMemory(projectId?: string, runnerId?: string): void {
    // Reconnect runs this before credential handshakes can be answered: read only this runner's
    // routing fields, never a full view of every retained session (#2601). Artifact metadata
    // shares the same pass instead of adding another inventory, and so does Agent Questions.
    const sessions = runnerId
      ? this.db.runnerSessionInventory(runnerId)
      : typeof this.db.listSessionRouting === "function"
        ? this.db.listSessionRouting()
        : this.db.listSessions({ includeArchived: true });
    const caches = {
      artifactUploads: new Map<string | undefined, ArtifactUploadPreference>(),
      projectMemory: new Map<string, ProjectMemorySharing>(),
    };
    for (const session of sessions) {
      this.syncSessionPreferencesForPass(session, projectId, runnerId, caches);
    }
  }

  /** Cooperative runner-registration preference replay (#5219). Yields between bounded batches so
   * thousands of retained sessions never starve pings, heartbeats, or control-plane HTTP traffic,
   * and aborts immediately when the socket is superseded. */
  async syncRunnerPreferencesCooperatively(
    runnerId: string,
    options: {
      isCurrent: () => boolean;
      yieldToLoop?: () => Promise<void>;
      batchSize?: number;
    },
  ): Promise<boolean> {
    if (!options.isCurrent()) return false;
    const rawSessions = this.db.runnerSessionInventory(runnerId);
    // Sync in three tiers: active non-terminal sessions/campaigns first (never pushed out of the
    // first batch by completed history), then unarchived failed/completed sessions that may hold
    // background continuations, then archived or stopped sessions last.
    const activeSessions: typeof rawSessions = [];
    const unarchivedTerminal: typeof rawSessions = [];
    const archivedOrStopped: typeof rawSessions = [];
    for (const session of rawSessions) {
      if (!session.archived && (!session.status || !isTerminal(session.status))) activeSessions.push(session);
      else if (!session.archived && session.status !== "stopped") unarchivedTerminal.push(session);
      else archivedOrStopped.push(session);
    }
    const sessions = [...activeSessions, ...unarchivedTerminal, ...archivedOrStopped];
    const batchSize = Math.max(1, options.batchSize ?? 64);
    for (let index = 0; index < sessions.length; index += batchSize) {
      if (!options.isCurrent()) return false;
      const end = Math.min(index + batchSize, sessions.length);
      // Fresh per-batch caches avoid serving stale settings across an event-loop yield while
      // still collapsing repeated per-user/per-project lookups inside each batch.
      const caches = {
        artifactUploads: new Map<string | undefined, ArtifactUploadPreference>(),
        projectMemory: new Map<string, ProjectMemorySharing>(),
      };
      for (let i = index; i < end; i++) {
        let session = sessions[i]!;
        if (index > 0) {
          // Re-read live routing after yielding so a concurrent Project move, runner reassignment,
          // or deletion is never overwritten by the initial inventory snapshot.
          const live = typeof this.db.sessionRouting === "function"
            ? this.db.sessionRouting(session.id)
            : typeof this.db.getSession === "function"
              ? this.db.getSession(session.id)
              : session;
          if (!live || live.runnerId !== runnerId) continue;
          if (live.projectId !== session.projectId) {
            session = { ...session, projectId: live.projectId };
          }
        }
        this.syncSessionPreferencesForPass(session, undefined, runnerId, caches);
      }
      if (end < sessions.length) {
        await (options.yieldToLoop?.() ?? new Promise<void>((resolve) => setImmediate(resolve)));
      }
    }
    return options.isCurrent();
  }

  beginDeferredProjectRefreshes(): void {
    this.deferredProjectRefreshDepth++;
  }

  endDeferredProjectRefreshes(): void {
    if (this.deferredProjectRefreshDepth <= 0) return;
    this.deferredProjectRefreshDepth--;
    if (this.deferredProjectRefreshDepth > 0 || this.deferredProjectRefreshIds.size === 0) return;
    const ids = [...this.deferredProjectRefreshIds];
    this.deferredProjectRefreshIds.clear();
    for (const projectId of ids) this.projectChangedById(projectId);
  }

  withDeferredProjectRefreshes<T>(fn: () => T): T {
    this.beginDeferredProjectRefreshes();
    try {
      return fn();
    } finally {
      this.endDeferredProjectRefreshes();
    }
  }

  projectChangedById(projectId: string): void {
    if (this.uiClients.size === 0) return;
    if (this.deferredProjectRefreshDepth > 0) {
      this.deferredProjectRefreshIds.add(projectId);
      return;
    }
    const project = this.db.getProject(projectId);
    if (project) this.projectChanged(project);
  }

  projectRemoved(projectId: string): void {
    this.broadcast({ type: "project_removed", projectId }, (_principal, info) => {
      const visible = info.visibleProjectIds?.has(projectId) ?? true;
      info.visibleProjectIds?.delete(projectId);
      info.snapshotVisibilityChanges?.projects.set(projectId,false);
      return visible;
    });
  }

  sessionChangedById(sessionId: string, refreshProject = true, forceProjectMemorySync = false): void {
    const session = this.db.getSession(sessionId);
    if (session) this.sessionChanged(session, refreshProject, forceProjectMemorySync);
  }

  /** Reconcile the Project-count cache after a database mutation that can change Project
   * membership as a side effect (currently ownership-scope containment). Those mutations are
   * deliberately rare, so a bounded scan is preferable to duplicating the DB's cascade rules in
   * the transport layer. The state map is updated even with no connected dashboards. */
  synchronizeProjectSessionState(): void {
    const liveSessionIds = new Set<string>();
    const pendingChanges = this.db.consumeProjectMembershipChanges?.() ?? {
      sessionIds: [],
      overflowed: false,
      projectIds: [],
      projectsOverflowed: false,
    };
    const dbUnboundSessionIds = new Set(pendingChanges.sessionIds);
    const memoryCaches = new Map<string, ProjectMemorySharing>();
    const processRow = (
      row: {
        id: string;
        runnerId: string;
        projectId?: string | null;
        projectLocationId?: string | null;
        archived: boolean;
        status: SessionView["status"];
      },
      fullSession?: SessionView,
    ): void => {
      liveSessionIds.add(row.id);
      const tracked = this.sessionProjectState.get(row.id);
      const nextKey = this.projectStateKey(row);
      if (dbUnboundSessionIds.has(row.id) || (tracked !== undefined && tracked !== nextKey)) {
        const full = fullSession ?? this.db.getSession(row.id);
        if (full) this.sessionChanged(full, true, dbUnboundSessionIds.has(row.id));
      } else if (pendingChanges.overflowed && (row.projectId ?? null) === null) {
        // An ownership-scope cascade unbound more than 4,096 sessions at once; sync runner project
        // memory for every unbound session (including cold archived or evicted entries).
        this.db.consumePendingProjectMemorySync?.(row.id, null);
        this.syncSessionProjectMemory(row, memoryCaches);
        if (!row.archived) this.setSessionProjectState(row.id, nextKey);
        else this.sessionProjectState.delete(row.id);
        if (this.uiClients.size > 0) {
          const full = fullSession ?? this.db.getSession(row.id);
          if (full) this.publishSessionUpsert(full);
        }
      } else if (tracked === undefined && !row.archived && !this.sessionProjectStateOverflowed) {
        const full = fullSession ?? this.db.getSession(row.id);
        if (full) this.sessionChanged(full);
      }
    };
    if (typeof this.db.listSessionHubStates === "function") {
      for (const row of this.db.listSessionHubStates(true)) {
        processRow(row);
      }
    } else {
      for (const session of this.db.listSessions({ includeArchived: true })) {
        processRow(session, session);
      }
    }
    if (pendingChanges.projectsOverflowed) {
      if (this.uiClients.size > 0) {
        for (const project of this.db.listProjects(true)) {
          this.projectChanged(project);
        }
      }
    } else {
      for (const projectId of pendingChanges.projectIds) {
        this.projectChangedById(projectId);
      }
    }
    for (const sessionId of this.sessionProjectState.keys()) {
      if (!liveSessionIds.has(sessionId)) {
        this.sessionProjectState.delete(sessionId);
        this.sessionParentCapacityState.delete(sessionId);
      }
    }
    for (const sessionId of this.sessionParentCapacityState) {
      if (!liveSessionIds.has(sessionId)) {
        this.sessionParentCapacityState.delete(sessionId);
      }
    }
  }

  /** Overlay a session's ephemeral prompt queue onto its DB-built view. Suppressed when the runner
   * is offline — a queue left over from a since-disconnected runner is meaningless (its in-memory
   * turns are gone). */
  withQueue(session: SessionView, authoritative = false): SessionView {
    const state = this.queuedBySession.get(session.id);
    if (state && this.isRunnerOnline(session.runnerId)) {
      return {
        ...session,
        ...(session.projection !== "summary" && state.queue.length ? { queued: overlayLiveQueue(session.queued, state.queue) } : {}),
        ...(authoritative ? { queueHeld: state.held,activeTurnId: state.activeTurnId }
          : { ...(state.held ? { queueHeld: true } : {}),...(state.activeTurnId ? { activeTurnId: state.activeTurnId } : {}) }),
      };
    }
    return authoritative ? { ...session,queueHeld: false,activeTurnId: undefined } : session;
  }

  /** Overlay the next message a session's runner currently suggests (#5536), for dashboards only: every
   * other reader of `withQueue` never sees one. Shown only while the session is idle with nothing
   * waiting, so a suggestion its runner has yet to withdraw is already gone here. A prompt that failed
   * or whose delivery is uncertain waits for nothing: its card stays until someone dismisses it. Which
   * dashboards may see a suggestion is decided per viewer, by `withSessionCommandPermissions`. */
  withPromptSuggestion(session: SessionView): SessionView {
    const held = this.promptSuggestions.get(session.id);
    if (!held || held.runnerId !== session.runnerId || !this.isRunnerOnline(session.runnerId) ||
        session.projection === "summary" || session.archived || session.status !== "idle" || session.pendingApproval ||
        session.queued?.some((prompt) => !isTerminalDurableDeliveryState(prompt.durableDeliveryState)) ||
        session.pendingPrompts?.some((prompt) => prompt.state !== "failed" && prompt.state !== "uncertain") ||
        !this.db.sessionPromptSuggestions(session.id)) {
      return session;
    }
    return { ...session, promptSuggestion: held.suggestion };
  }

  /** A session as a dashboard sees it, before what its viewer may not see is removed. */
  private dashboardView(session: SessionView): SessionView {
    return this.withPromptSuggestion(this.withQueue(session));
  }

  /** The session's own runner offered a next message, or withdrew it (null). */
  setPromptSuggestion(runnerId: string, sessionId: string, suggestion: PromptSuggestion | null): void {
    if (!suggestion && !this.promptSuggestions.has(sessionId)) return;
    this.snapshotQueueRevision++;
    if (suggestion) this.promptSuggestions.set(sessionId, { runnerId, suggestion });
    else this.promptSuggestions.delete(sessionId);
    const session = this.db.getSession(sessionId);
    if (session) this.publishSessionUpsert(session);
  }

  /** Runner reported a session's not-yet-started prompt queue (ephemeral); relay to dashboards. */
  setSessionQueue(sessionId: string, queue: QueuedPromptView[], held = false, activeTurnId?: string): void {
    this.snapshotQueueRevision++;
    if (this.queuedBySession.get(sessionId)?.activeTurnId !== activeTurnId) this.db.derivedSessionStateChanged?.();
    if (queue.length || held || activeTurnId) this.queuedBySession.set(sessionId, { queue, held, activeTurnId });
    else this.queuedBySession.delete(sessionId);
    const session = this.db.getSession(sessionId);
    if (session) this.publishSessionUpsert(session);
  }

  /** Authoritative live turn coordinate. Missing means the runner has no interruptible turn. */
  activeTurnIdForSession(sessionId: string): string | undefined {
    const session = this.db.getSession(sessionId);
    if (!session || !this.isRunnerOnline(session.runnerId)) return undefined;
    return this.queuedBySession.get(sessionId)?.activeTurnId;
  }

  queuedPromptForSession(sessionId: string, promptId: string): QueuedPromptView | undefined {
    const session = this.db.getSession(sessionId);
    if (!session || !this.isRunnerOnline(session.runnerId)) return undefined;
    return this.queuedBySession.get(sessionId)?.queue.find((prompt) => prompt.id === promptId);
  }

  /** Forget queued state for a runner's sessions — its in-memory queues die with the connection, so
   * a fresh register (or a disconnect) must not leave a stale queue showing. Rebroadcasts each
   * affected session: dashboards hold the old queued list in their store, and a session that gets
   * no other upsert (e.g. already terminal) would otherwise show phantom cancelable prompts. */
  clearRunnerQueues(runnerId: string): void {
    // Prompt suggestions die with the connection too (#5536): the runner offers again what still holds.
    const suggested = [...this.promptSuggestions].filter(([, held]) => held.runnerId === runnerId).map(([id]) => id);
    for (const id of suggested) this.promptSuggestions.delete(id);
    if (suggested.length) this.snapshotQueueRevision++;
    for (const id of suggested) {
      const session = this.queuedBySession.has(id) ? null : this.db.getSession(id);
      if (session) this.publishSessionUpsert(session);
    }
    for (const id of [...this.queuedBySession.keys()]) {
      const s = this.db.getSession(id);
      if (!s || s.runnerId === runnerId) {
        const hadLiveTurn = Boolean(this.queuedBySession.get(id)?.activeTurnId);
        this.queuedBySession.delete(id);
        if (hadLiveTurn) this.db.derivedSessionStateChanged?.();
        // Read again once the live turn is gone: a held-back result it hid may now be blocked (#3073).
        const current = s && hadLiveTurn ? this.db.getSession(id) : s;
        if (current) this.publishSessionUpsert(current);
      }
    }
  }

  sessionRemoved(
    sessionId: string,
    refreshProject = true,
    knownProjectId?: string | null,
    overflowAuthorizedClients?: ReadonlySet<Socket>,
  ): void {
    for (const observer of this.sessionObservers) observer.removed(sessionId);
    const previousState = this.sessionProjectState.get(sessionId);
    this.sessionProjectState.delete(sessionId);
    this.sessionParentCapacityState.delete(sessionId);
    this.queuedBySession.delete(sessionId);
    this.promptSuggestions.delete(sessionId);
    this.forgetSessionUpsertPacing(sessionId);
    this.broadcast({ type: "session_removed", sessionId }, (_principal, info, client) => {
      // Archived rows are omitted from snapshots and enter a dashboard through exact REST lookup,
      // but their authorized stream subscription still proves that client knows the id. Deliver a
      // later deletion to either set so an open archived detail cannot remain stale indefinitely.
      // When visibleSessionIds overflowed its LRU cap, preserve deletion delivery for authorized
      // clients using the pre-deletion audience (or live authorization when still readable).
      const overflowVisible = info.visibleSessionIdsOverflowed === true && (
        overflowAuthorizedClients !== undefined
          ? overflowAuthorizedClients.has(client)
          : info.principal === undefined ||
            this.clientCanAccessSession(info.principal, sessionId, info) ||
            info.sessionAccess?.decisions.get(sessionId) === true
      );
      const visible = (info.visibleSessionIds?.has(sessionId) ?? true) ||
        (info.subscribedSessionIds?.has(sessionId) ?? false) ||
        overflowVisible;
      info.visibleSessionIds?.delete(sessionId);
      info.snapshotVisibilityChanges?.sessions.set(sessionId,false);
      info.hiddenIndefiniteReminderSessionIds?.delete(sessionId);
      return visible;
    });
    if (refreshProject) {
      const previousProjectId = knownProjectId ?? (previousState?.split("\u0000", 1)[0] || null);
      if (previousProjectId) this.projectChangedById(previousProjectId);
    }
  }

  private reminderPrincipalMatches(userId: unknown, principal: AuthPrincipal | undefined): boolean {
    if (typeof userId !== "string" || !userId) return false;
    return principal === undefined ? userId === LOCAL_OWNER_USER_ID
      : principal.kind === "human" && principal.userId === userId;
  }

  sessionReminderChanged(userId: string, reminder: SessionReminderView): void {
    this.broadcast({ type: "session_reminder_upsert", userId, reminder });
  }

  sessionReminderRemoved(userId: string, sessionId: string): void {
    this.broadcast({ type: "session_reminder_removed", userId, sessionId });
  }

  assistantThreadChanged(userId: string, thread: AssistantThread): void {
    this.broadcast({ type: "assistant_thread_upsert", userId, thread });
  }

  worktreeSetupNoticeDismissed(userId: string, projectId: string): void {
    this.broadcast({ type: "worktree_setup_notice_dismissed", userId, projectId });
  }

  /** Republish sessions whose held-back background result became Result Blocked in `(from, to]`:
   * the bound elapsing changes their status with no other change to announce it (#3073). */
  publishHeldResultsReachingBound(from: number, to: number): number {
    const sessionIds = this.db.sessionsWithHeldResultsReachingBound(from, to);
    if (sessionIds.length) this.db.derivedSessionStateChanged();
    for (const sessionId of sessionIds) this.sessionChangedById(sessionId);
    return sessionIds.length;
  }

  fireDueSessionReminders(now = Date.now()): number {
    const fired = this.db.fireDueSessionReminders(now);
    for (const item of fired) this.sessionReminderChanged(item.userId, item.reminder);
    return fired.length;
  }

  /** Relay already-persisted live shell output/exit to subscribed dashboards. */
  shellOutput(sessionId: string, shellId: string, stream: "stdout" | "stderr", data: string, seq?: number): void {
    this.broadcast({ type: "shell_output", sessionId, shellId, stream, data, seq });
  }

  shellExit(sessionId: string, shellId: string, code: number | null, outputSeq?: number): void {
    this.broadcast({ type: "shell_exit", sessionId, shellId, code, outputSeq });
  }

  shellRegistryReconciled(runnerId: string, sessionIds: string[]): void {
    for (const sessionId of new Set(sessionIds)) {
      this.broadcast({ type: "shell_registry_reconciled", runnerId, sessionIds: [sessionId] });
    }
  }

  /** `callerPublishesSession` is for a caller that publishes the session's change itself once it
   * has applied the event, so the session view is built once (#2761). */
  sessionEvent(
    event: SessionEvent,
    options?: { suppressReminderWake?: boolean; callerPublishesSession?: boolean },
  ): void {
    this.broadcast({ type: "session_event", event });
    if (!options?.callerPublishesSession && (
      event.payload.kind === "user_message" || event.payload.kind === "agent_response_completed" ||
      (event.payload.kind === "agent_message" && event.payload.final))) this.sessionChangedById(event.sessionId);
    if (options?.suppressReminderWake) return;
    const reason = reminderWakeReasonForEvent(event.payload);
    if (!reason) return;
    for (const item of this.db.fireSessionRemindersForActivity(event.sessionId, event.seq, reason, event.ts)) {
      this.sessionReminderChanged(item.userId, item.reminder);
    }
  }

  /** A session's whole event log was replaced (reprocess) — dashboards drop + adopt this set. */
  sessionEventsReset(sessionId: string, events: SessionEvent[], eventEpoch?: number): void {
    this.broadcast({ type: "session_events_reset", sessionId, events, eventEpoch });
  }

  private isOrganizationAdmin(principal: AuthPrincipal): boolean {
    return principal.kind === "human" && (principal.role === "owner" || principal.role === "admin");
  }

  private isGlobalAdmin(principal: AuthPrincipal): boolean {
    return this.isOrganizationAdmin(principal) && principal.organizationId === PERSONAL_ORGANIZATION_ID;
  }

  /** Whether this client may see the session, from its cached decision while the database's
   * access revision is unchanged (#2761). The revision is read for every client: another
   * connection can commit while a broadcast fans out. Without one, every call checks in full. */
  private clientCanAccessSession(principal: AuthPrincipal, sessionId: string, info?: UiClientInfo): boolean {
    const revision = info ? this.db.sessionAccessRevision?.() : undefined;
    if (!info || revision === undefined) return this.db.canAccessSession(principal, sessionId);
    let cache = info.sessionAccess;
    if (!cache || cache.revision !== revision || cache.principal !== principal ||
        cache.decisions.size >= MAX_CACHED_SESSION_ACCESS_DECISIONS) {
      cache = info.sessionAccess = { revision, principal, decisions: new Map() };
    }
    const cached = cache.decisions.get(sessionId);
    if (cached !== undefined) return cached;
    const allowed = this.db.canAccessSession(principal, sessionId);
    cache.decisions.set(sessionId, allowed);
    return allowed;
  }

  private canReceive(principal: AuthPrincipal | undefined, msg: ControlPlaneToUi, info?: UiClientInfo): boolean {
    if (msg.type === "session_reminder_upsert" || msg.type === "session_reminder_removed") {
      const sessionId = msg.type === "session_reminder_upsert" ? msg.reminder.sessionId : msg.sessionId;
      return this.reminderPrincipalMatches(msg.userId, principal) &&
        (principal === undefined || this.db.canAccessSession(principal, sessionId));
    }
    if (msg.type === "worktree_setup_notice_dismissed") {
      return this.reminderPrincipalMatches(msg.userId, principal) &&
        (principal === undefined || this.db.canAccessProject(principal, msg.projectId));
    }
    // A thread is its owner's conversation; even another owner of the organization never sees it.
    if (msg.type === "assistant_thread_upsert") {
      if (!this.reminderPrincipalMatches(msg.userId, principal)) return false;
      const thread = this.db.assistantThreads.get(msg.thread.id);
      return thread !== null && thread.owner_user_id === msg.userId && (principal === undefined
        ? thread.organization_id === PERSONAL_ORGANIZATION_ID
        : principal.kind === "human" && principal.role === "owner" && principal.organizationId === thread.organization_id);
    }
    if (principal === undefined) return true;
    switch (msg.type) {
      case "runner_upsert":
        return this.db.canAccessRunner(principal, msg.runner.runnerId);
      case "runner_removed":
        return false;
      case "session_upsert":
        return this.clientCanAccessSession(principal, msg.session.id, info);
      case "project_upsert":
        return this.db.canAccessProject(principal, msg.project.id);
      case "project_removed":
        return false;
      case "session_removed":
      case "session_event":
      case "session_events_reset":
      case "shell_output":
      case "shell_exit": {
        const sessionId = msg.type === "session_event" ? msg.event.sessionId : msg.sessionId;
        return this.clientCanAccessSession(principal, sessionId, info);
      }
      case "shell_registry_reconciled":
        return msg.sessionIds.every((sessionId) => this.clientCanAccessSession(principal, sessionId, info));
      case "box_upsert":
      case "box_removed":
        return this.isGlobalAdmin(principal);
      case "snapshot":
      case "session_snapshot_page":
        return false;
      case "session_subscriptions_applied":
        return true;
      // Scoped to one organization by identityDirectoryChanged's own predicate.
      case "identity_directory_changed":
        return false;
    }
  }

  private isSubscribed(info: UiClientInfo, msg: ControlPlaneToUi): boolean {
    if (info.subscribedSessionIds === undefined) return true;
    switch (msg.type) {
      case "session_event":
        return info.subscribedSessionIds.has(msg.event.sessionId);
      case "session_events_reset":
      case "shell_output":
      case "shell_exit":
        return info.subscribedSessionIds.has(msg.sessionId);
      case "shell_registry_reconciled":
        return msg.sessionIds.some((sessionId) => info.subscribedSessionIds!.has(sessionId));
      default:
        return true;
    }
  }

  private broadcast(
    msg: ControlPlaneToUi,
    predicate?: (principal: AuthPrincipal | undefined, info: UiClientInfo, client: Socket) => boolean,
  ): void {
    if (this.uiClients.size === 0) return;
    let data: string | undefined;
    const preparedUpserts = new Map<string, ReturnType<typeof prepareSessionUpsert>>();
    for (const [client, info] of this.uiClients) {
      if (!this.isSubscribed(info, msg)) continue;
      if (!(predicate ? predicate(info.principal, info, client) : this.canReceive(info.principal, msg, info))) continue;
      const projectedMessages = this.compatibilityProjection(info, msg);
      for (const compatible of projectedMessages) {
        const projected = projectCampaignStatusForUi(projectBackgroundRetryExhaustionForUi(compatible, info.uiProtocolVersion), info.uiProtocolVersion);
        if (projected.type === "session_upsert") {
          const session = withSessionCommandPermissions(this.db, info.principal, projected.session);
          const permissions = permissionsKey(session);
          const reuseInventory = (info.uiProtocolVersion ?? 0) >= SESSION_UPSERT_BACKGROUND_REUSE_UI_PROTOCOL;
          // Share serialization only for the same principal and verdict, since permissions,
          // campaign visibility and personal attention can differ.
          const key = JSON.stringify([info.principal, permissions, session.attention, reuseInventory]);
          const shared = projected === msg ? preparedUpserts.get(key) : undefined;
          const prepared = shared ?? prepareSessionUpsert({ ...projected, session }, reuseInventory);
          if (projected === msg && !shared) preparedUpserts.set(key, prepared);
          if (info.principal !== undefined) {
            if (
              this.setBoundedMap(
                info.sentCommandPermissions ??= new Map(),
                session.id,
                permissions,
                this.maxUiSentCommandPermissions,
              )
            ) {
              info.sentCommandPermissionsOverflowed = true;
            }
          }
          if (info.visibleSessionIds) {
            if (this.addBoundedSet(info.visibleSessionIds, session.id, this.maxUiVisibleSessionIds)) {
              info.visibleSessionIdsOverflowed = true;
            }
          }
          info.snapshotVisibilityChanges?.sessions.set(session.id, true);
          this.sendSessionUpsertFrame(client, info, prepared);
          continue;
        }
        let clientData = projected === msg ? (data ??= JSON.stringify(msg)) : JSON.stringify(projected);
        if (projected.type === "runner_upsert" && info.principal !== undefined) {
          const runner = this.db.listRunnersForPrincipal(info.principal)
            .find((item) => item.runnerId === projected.runner.runnerId);
          if (!runner) continue;
          clientData = JSON.stringify({ type: "runner_upsert", runner } satisfies ControlPlaneToUi);
        }
        if (projected.type === "project_upsert" && info.principal !== undefined) {
          const project = this.db.getProjectForPrincipal(info.principal, projected.project.id);
          if (!project) continue;
          clientData = JSON.stringify({ type: "project_upsert", project } satisfies ControlPlaneToUi);
        }
        if (projected.type === "session_removed") {
          info.sentCommandPermissions?.delete(projected.sessionId);
        }
        if (projected.type === "runner_upsert") {
          info.visibleRunnerIds?.add(projected.runner.runnerId);
          info.snapshotVisibilityChanges?.runners.set(projected.runner.runnerId,true);
        }
        if (projected.type === "project_upsert") {
          info.visibleProjectIds?.add(projected.project.id);
          info.snapshotVisibilityChanges?.projects.set(projected.project.id,true);
        }
        const barrierSessionId =
          projected.type === "session_event" ? projected.event.sessionId
            : projected.type === "session_events_reset" || projected.type === "session_removed"
              ? projected.sessionId
              : undefined;
        this.sendRaw(client, clientData, this.coalesceKey(projected), undefined,
          projected.type === "session_removed" ? projected.sessionId : undefined,
          true,
          barrierSessionId);
      }
    }
  }

  private supportsIndefiniteReminders(info: UiClientInfo): boolean {
    return (info.uiProtocolVersion ?? 0) >= INDEFINITE_SESSION_REMINDER_UI_PROTOCOL;
  }

  /** A pre-v174 UI assumes every reminder has an instant and crashes on the Someday shape. Keep
   * pending Someday sessions absent from that client's projection, then reveal the session when
   * the reminder fires, is removed, or becomes timed. Canonical storage and current clients never
   * receive a fabricated compatibility timestamp. */
  private compatibilityProjection(info: UiClientInfo, msg: ControlPlaneToUi): ControlPlaneToUi[] {
    if (this.supportsIndefiniteReminders(info)) return [msg];
    const hidden = info.hiddenIndefiniteReminderSessionIds ??= new Set();
    if (msg.type === "session_reminder_upsert") {
      const { reminder } = msg;
      if (reminder.scheduleKind === "someday") {
        if (reminder.state === "pending") {
          const wasVisible = info.visibleSessionIds?.delete(reminder.sessionId) ?? false;
          if (this.addBoundedSet(hidden, reminder.sessionId, this.maxUiHiddenReminderSessionIds)) {
            info.hiddenIndefiniteReminderOverflowed = true;
          }
          return wasVisible || info.visibleSessionIdsOverflowed
            ? [{ type: "session_removed", sessionId: reminder.sessionId }]
            : [];
        }
        const wasHidden = hidden.delete(reminder.sessionId) ||
          (info.hiddenIndefiniteReminderOverflowed === true && !info.visibleSessionIds?.has(reminder.sessionId));
        const session = wasHidden ? this.db.getSession(reminder.sessionId) : null;
        return session ? [{ type: "session_upsert", session: this.dashboardView(session) }] : [];
      }
      const wasHidden = hidden.delete(reminder.sessionId) ||
        (info.hiddenIndefiniteReminderOverflowed === true && !info.visibleSessionIds?.has(reminder.sessionId));
      const session = wasHidden ? this.db.getSession(reminder.sessionId) : null;
      return session
        ? [{ type: "session_upsert", session: this.dashboardView(session) }, msg]
        : [msg];
    }
    if (msg.type === "session_reminder_removed") {
      if (hidden.delete(msg.sessionId)) {
        const session = this.db.getSession(msg.sessionId);
        return session ? [{ type: "session_upsert", session: this.dashboardView(session) }] : [];
      }
      if (info.hiddenIndefiniteReminderOverflowed === true && !info.visibleSessionIds?.has(msg.sessionId)) {
        const session = this.db.getSession(msg.sessionId);
        // On overflow we cannot distinguish an evicted Someday reminder from an ordinary timed
        // reminder whose session fell out of visibleSessionIds: reveal the session AND forward
        // session_reminder_removed so dismissed timed reminders are never swallowed (#5224).
        return session ? [{ type: "session_upsert", session: this.dashboardView(session) }, msg] : [msg];
      }
      return [msg];
    }
    const sessionId = this.sessionIdForCompatibility(msg);
    const isHidden = Boolean(
      sessionId &&
      (hidden.has(sessionId) ||
        (info.hiddenIndefiniteReminderOverflowed === true && this.hasPendingSomedayReminder(info, sessionId))),
    );
    return isHidden ? [] : [msg];
  }

  private sessionIdForCompatibility(msg: ControlPlaneToUi): string | undefined {
    switch (msg.type) {
      case "session_upsert":
        return msg.session.id;
      case "session_removed":
      case "session_events_reset":
      case "shell_output":
      case "shell_exit":
        return msg.sessionId;
      case "session_event":
        return msg.event.sessionId;
      default:
        return undefined;
    }
  }

  private safeSend(client: Socket, msg: ControlPlaneToUi, pump = true): void {
    const info = this.uiClients.get(client);
    if (!info) return;
    const { uiProtocolVersion } = info;
    const projected = projectCampaignStatusForUi(projectBackgroundRetryExhaustionForUi(msg, uiProtocolVersion), uiProtocolVersion);
    if (projected.type === "session_upsert") {
      this.sendSessionUpsertFrame(client, info, prepareSessionUpsert(projected,
        (uiProtocolVersion ?? 0) >= SESSION_UPSERT_BACKGROUND_REUSE_UI_PROTOCOL), pump);
      return;
    }
    this.sendRaw(client, JSON.stringify(projected), this.coalesceKey(projected), undefined, undefined, pump);
  }

  private sendSessionUpsertFrame(
    client: Socket,
    info: UiClientInfo,
    prepared: ReturnType<typeof prepareSessionUpsert>,
    pump = true,
  ): void {
    const { identity, compactData, fullData } = prepared;
    const key = `session:${identity.id}`;
    const removing = info.outbound?.some((frame) => frame.removedSessionId === identity.id);
    const sent = removing ? undefined : info.sentSessionUpserts?.get(identity.id);
    const queued = info.outbound?.find((frame) => frame.coalesceKey === key)?.sessionUpsert;
    if (!removing && (queued ?? sent)?.digest === identity.digest) return;
    const data = compactData && sent?.inventoryDigest === identity.inventoryDigest ? compactData : fullData();
    this.sendRaw(client, data, key, identity, undefined, pump);
  }

  private coalesceKey(msg: ControlPlaneToUi): string | undefined {
    switch (msg.type) {
      case "runner_upsert": return `runner:${msg.runner.runnerId}`;
      case "box_upsert": return `box:${msg.box.boxId}`;
      case "session_reminder_upsert": return `reminder:${msg.reminder.sessionId}`;
      case "session_reminder_removed": return `reminder:${msg.sessionId}`;
      case "worktree_setup_notice_dismissed": return `worktree-setup-notice:${msg.projectId}`;
      case "assistant_thread_upsert": return `assistant-thread:${msg.thread.id}`;
      case "project_upsert": return `project:${msg.project.id}`;
      default: return undefined;
    }
  }

  private evictUiClient(client: Socket, info: UiClientInfo, code: number, reason: string): void {
    this.removeUiClient(client);
    try {
      info.close(code, reason);
    } catch {
      /* already closing */
    }
  }

  private sendRaw(client: Socket, data: string, coalesceKey?: string, sessionUpsert?: SessionUpsertIdentity,
    removedSessionId?: string, pump = true, barrierSessionId?: string): void {
    const info = this.uiClients.get(client);
    if (!info) return;
    const outboundSeq = (info.nextOutboundSeq ?? 0) + 1;
    info.nextOutboundSeq = outboundSeq;
    const frame: OutboundFrame = {
      data,
      bytes: Buffer.byteLength(data, "utf8"),
      coalesceKey,
      sessionUpsert,
      removedSessionId,
      barrierSessionId,
      outboundSeq,
    };
    const outbound = info.outbound ??= [];
    const queuedBytes = info.queuedBytes ?? 0;
    const replaceIndex = coalesceKey === undefined
      ? -1
      : outbound.findIndex((pending) => pending.coalesceKey === coalesceKey);
    const replaced = replaceIndex === -1 ? undefined : outbound[replaceIndex];
    const nextQueuedBytes = queuedBytes - (replaced?.bytes ?? 0) + frame.bytes;
    const nextMessageCount = outbound.length - (replaced ? 1 : 0) + 1;
    const pendingBytes = (client.bufferedAmount ?? 0) + nextQueuedBytes;
    if (pendingBytes > MAX_UI_BUFFERED_BYTES || nextMessageCount > MAX_UI_QUEUED_MESSAGES) {
      this.evictUiClient(client, info, 1013, "client is too slow; reconnect for fresh state");
      return;
    }
    // Move the newest replacement after every intervening lossless frame. This keeps durable event
    // order exact and prevents a future-state upsert from jumping ahead of the event that caused it.
    if (replaceIndex !== -1) outbound.splice(replaceIndex, 1);
    outbound.push(frame);
    info.queuedBytes = nextQueuedBytes;
    if (pump) this.pumpUiClient(client, info);
  }

  private pumpUiClient(client: Socket, info: UiClientInfo): void {
    for (;;) {
      if (info.preparingSnapshot || info.sending || this.uiClients.get(client) !== info) return;
      const initial = info.initialFrames?.[info.initialFrameIndex ?? 0];
      if (initial !== undefined && info.snapshotAccessRevision !== undefined) {
        const revision = this.db.sessionAccessRevision?.();
        if (revision !== info.snapshotAccessRevision) {
          if (info.principal && !this.db.canAccessCapturedSessions(info.principal, info.snapshotSessionIds ?? [])) {
            this.evictUiClient(client, info, 1012, "access changed; reconnect for fresh state");
            return;
          }
          info.snapshotAccessRevision = revision;
        }
      }
      let frame: OutboundFrame | undefined;
      let fromOutbound = false;
      if (initial !== undefined) {
        frame = { data: initial, bytes: Buffer.byteLength(initial) };
      } else {
        const hasOutbound = (info.outbound?.length ?? 0) > 0;
        const pending = info.pendingPermissionRefresh;
        if (pending && !hasOutbound && pending.deferred.length > 0) {
          for (const deferredId of pending.deferred.splice(0)) {
            if (!pending.ready.includes(deferredId)) pending.ready.push(deferredId);
          }
        }
        const atHardQueueLimit =
          (info.outbound?.length ?? 0) >= MAX_UI_QUEUED_MESSAGES ||
          (client.bufferedAmount ?? 0) + (info.queuedBytes ?? 0) >= MAX_UI_BUFFERED_BYTES;
        const hasActionableRefresh = Boolean(
          pending && (pending.ready.length > 0 || pending.index < pending.ids.length),
        );
        const forceAfterLimitStarvation = Boolean(
          hasActionableRefresh &&
          atHardQueueLimit &&
          pending!.preferNext &&
          pending!.atLimitSkips >= MAX_UI_QUEUED_MESSAGES,
        );
        if (pending && (!hasOutbound || (pending.preferNext && (!atHardQueueLimit || forceAfterLimitStarvation)))) {
          const next = this.nextPermissionRefreshFrame(
            client,
            info,
            hasOutbound && !forceAfterLimitStarvation,
          );
          frame = next.frame;
          if (info.pendingPermissionRefresh === pending) {
            if (next.blockedByBytes) {
              pending.atLimitSkips++;
            } else {
              if (frame) pending.preferNext = false;
              pending.atLimitSkips = 0;
            }
          }
        } else if (hasActionableRefresh && hasOutbound && pending!.preferNext && atHardQueueLimit) {
          pending!.atLimitSkips++;
        }
        if (!frame && (info.outbound?.length ?? 0) > 0) {
          frame = info.outbound!.shift();
          fromOutbound = true;
        }
      }
      if (!frame) return;
      if (initial !== undefined) {
        info.initialFrameIndex = (info.initialFrameIndex ?? 0) + 1;
        if (info.initialFrameIndex === info.initialFrames?.length) {
          info.initialFrames = undefined;
          info.snapshotSessionIds = undefined;
        }
      } else if (fromOutbound) {
        info.queuedBytes = Math.max(0, (info.queuedBytes ?? 0) - frame.bytes);
        const activePending = info.pendingPermissionRefresh;
        if (activePending) {
          if (frame.barrierSessionId && activePending.deferred.length > 0) {
            const barrierId = frame.barrierSessionId;
            const deferredIdx = activePending.deferred.indexOf(barrierId);
            if (
              deferredIdx !== -1 &&
              !info.outbound!.some(
                (queued) =>
                  queued.barrierSessionId === barrierId &&
                  (queued.outboundSeq ?? 0) <= activePending.barrierCutoffSeq,
              )
            ) {
              activePending.deferred.splice(deferredIdx, 1);
              if (!activePending.ready.includes(barrierId)) activePending.ready.push(barrierId);
            }
          }
          if (info.pendingPermissionRefresh === activePending) {
            activePending.preferNext = true;
          }
        }
      }
      if ((client.bufferedAmount ?? 0) + frame.bytes > MAX_UI_BUFFERED_BYTES) {
        this.evictUiClient(client, info, 1013, "client is too slow; reconnect for fresh state");
        return;
      }
      if (frame.removedSessionId) info.sentSessionUpserts?.delete(frame.removedSessionId);
      if (frame.sessionUpsert) {
        const upserts = info.sentSessionUpserts ??= new Map();
        const { id } = frame.sessionUpsert;
        upserts.delete(id);
        upserts.set(id, frame.sessionUpsert);
        if (upserts.size > MAX_SENT_SESSION_UPSERTS) upserts.delete(upserts.keys().next().value!);
      }
      info.sending = true;
      try {
        if (client.asyncDelivery) {
          client.send(frame.data, (error?: Error) => {
            if (this.uiClients.get(client) !== info) return;
            info.sending = false;
            if (error) {
              this.evictUiClient(client, info, 1011, "UI stream send failed");
              return;
            }
            this.pumpUiClient(client, info);
          });
          return;
        }
        client.send(frame.data);
        if (this.uiClients.get(client) !== info) return;
        info.sending = false;
      } catch {
        this.evictUiClient(client, info, 1011, "UI stream send failed");
        return;
      }
    }
  }
}
