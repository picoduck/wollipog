/**
 * ACP client (wire protocol version 1, official SDK schema 1.2.1). Wraps a JSON-RPC peer over a
 * spawned agent's stdio and translates ACP `session/update` notifications + agent->client calls
 * into our normalized SessionEventPayload taxonomy.
 *
 * See docs/ACP-NOTES.md for the exact wire shapes.
 */

import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  AuthenticateRequest,
  CloseSessionRequest,
  ContentBlock,
  CreateTerminalRequest,
  CreateTerminalResponse,
  CreateElicitationResponse,
  KillTerminalRequest,
  LoadSessionRequest,
  LoadSessionResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  NewSessionResponse,
  LogoutRequest,
  PromptResponse,
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ReleaseTerminalRequest,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SessionNotification,
  TerminalOutputRequest,
  TerminalOutputResponse,
  ToolCallContent,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
  McpServer,
  NewSessionRequest,
} from "@agentclientprotocol/sdk";
import {
  ANTIGRAVITY_AUTO_MODE,
  ANTIGRAVITY_FULL_PERMISSIONS_MODE,
  lostLinkEnd,
  SignedUrlStreamRedactor,
  validateQuestionAnswers,
  type AcpRuntimeCapabilities, type AcpSessionContextConfig, type AgentCapabilities, type AgentContext,
  type AgentSlashCommand, type PermissionOption, type PromptImage, type SessionConfig, type SessionEventPayload,
} from "@wollipog/protocol";
import {
  acpInitializeRequest,
  negotiateAcpInitialize,
  type AcpAuthMethod,
  type AcpNegotiation,
} from "./acp-contract.js";
import type { RpcError } from "./jsonrpc.js";
import { JsonRpcPeer } from "./jsonrpc.js";
import { normalizeAcpFormElicitation } from "./form-elicitation.js";
import { spawnAgent, killTree, provenProcessTreeExit, type AgentProcess, type SpawnIsolation } from "./spawn.js";
import {
  acpSessionPresentation,
  normalizeAcpCommands,
  normalizeAcpConfigOptions,
  normalizeAcpModes,
  normalizeAcpSessionInfo,
  normalizeAcpUsage,
  optionForCategory,
  type SafeAcpCommand,
  type SafeAcpConfigOption,
  type SafeAcpModeState,
} from "./acp-session-state.js";
import { AcpFilesystemService, AcpTerminalService } from "./acp-client-services.js";
import {
  acpCompatibilityFailure,
  acpClientFileWritesOffered,
  acpLaunchRequestOptions,
  acpRequestTimedOut,
  antigravitySandboxSpawnDenied,
  compatibleAcpInitializeRequest,
  acpStderrMirrored,
  compatibleAcpEnvironment,
  compatibleAcpNegotiation,
  resolveAcpLaunch,
  type AcpCompatibility,
} from "./acp-compatibility.js";
import { materializeAcpMcpServers } from "./acp-session-context.js";
import { AGENT_CONTROL_RELAY_KEY_ENV } from "./agent-control-relay.js";
import { antigravityAppArmorFix, antigravityAppArmorRestrictsUserNamespaces } from "./antigravity-apparmor.js";
import {
  antigravityWorktreeAgentControlCall, antigravityWorktreeAutoAllows, ANTIGRAVITY_WORKTREE_AUTO_NOTICE,
} from "./antigravity-worktree-auto.js";
import { assignedAntigravitySkillReader } from "./antigravity-skill-read.js";
import { AntigravityCommandCorrelation, type AntigravityPermissionCall } from "./antigravity-command-correlation.js";
import { antigravityPermissionContext, antigravityToolOperation, antigravityToolRecord,
  isAntigravityCommandFrame } from "./antigravity-tool-operation.js";
import { commandTargetsManagedWorktree, MANAGED_WORKTREE_UNINSPECTABLE_REFUSAL,
  type ManagedWorktreeProtection } from "./managed-worktree-protection.js";
import type { AcpSessionState } from "./drivers/driver.js";
import {
  assertClaudeAgentAcpOrchestratorIdentity,
  orchestratorAcpSessionMeta,
} from "./orchestrator-preset.js";

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

export interface AcpEvents {
  onEvent: (payload: SessionEventPayload) => void;
  onStderr: (text: string) => void;
  onExit: (code: number | null) => void;
  /** The ACP adapter emitted unsolicited turn activity after `session/prompt` returned
   * (for example, a background-task completion wakeup in `agy acp`, #4905). */
  onProviderInitiatedTurn?: (state: "started" | "settled", turnId: string) => void;
  /** Live observation only, without a durable job, stop authority or delivery promise. */
  onProviderActivity?: (running: boolean) => void;
  onAuthStatus?: (status: "authenticated" | "unauthenticated") => void;
  onAcpCapabilities?: (capabilities: AcpRuntimeCapabilities) => void;
  onAcpSessionState?: (state: AcpSessionState) => void;
  /** The agent accepted the prompt that carried `conversationHandoff`. */
  onConversationHandoffDelivered?: () => void;
  onAcpUsage?: (usage: { contextTokensUsed: number; contextWindow: number; costUsd?: number }) => void;
  onAcpSessionInfo?: (info: { title?: string | null; providerUpdatedAt?: string }) => void;
}

interface AcpClientDeps {
  spawn: typeof spawnAgent;
  kill: typeof killTree;
  /** The host command that would give agy its Auto Mode back (tests inject a host's answer). */
  antigravityAppArmorFix: (executable: string | undefined) => string | undefined;
  antigravityAppArmorRestrictsUserNamespaces: () => boolean;
  /** Quiet settle window after non-message unsolicited ACP updates (tool completion, thought, plan)
   * with no open tool calls or permissions (#4905). Bridges model TTFB latency. */
  providerTurnSettleMs: number;
  /** Shorter quiet settle window once an unsolicited ACP wakeup has streamed assistant text and
   * has no open tool calls or permissions (#4905). */
  providerTurnResponseSettleMs: number;
}

const DEFAULT_ACP_PROVIDER_TURN_SETTLE_MS = 8_000;
const DEFAULT_ACP_PROVIDER_TURN_RESPONSE_SETTLE_MS = 2_000;
const FULL_CONTROL_ANTIGRAVITY_MODE_ERROR =
  "Full Control Google Antigravity sessions require Default mode or managed Worktree Auto.";

export interface AcpListedSession {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: string | null;
}

export class AcpClient {
  private readonly peer: JsonRpcPeer;
  private readonly child: AgentProcess;
  private sessionId: string | null = null;
  private readonly permPending = new Map<string, (optionId: string | null) => void>();
  private readonly pendingElicitations = new Map<string, {
    form: NonNullable<ReturnType<typeof normalizeAcpFormElicitation>>;
    reply: (response: CreateElicitationResponse) => void;
  }>();
  private readonly offersFormElicitation: boolean;
  /** Raw ACP identities for this turn. A false entry cannot be promoted or reused. */
  private readonly antigravityQuestionCalls = new Map<string, boolean>();
  private readonly antigravityCommandCorrelation = new AntigravityCommandCorrelation();
  private readonly managedWorktreeProtections?: () => readonly ManagedWorktreeProtection[];
  private readonly delegatesAntigravityPermissions: boolean;
  private promptCancelling = false;
  private closingSession = false;
  private permCounter = 0;
  private disposed = false;
  private transportClosed = false;
  private supportsImages = false;
  private readonly artifactGuidance?: string;
  /** Pending until the first ordinary prompt carries it, then cleared. */
  private conversationHandoff?: string;
  private suppressUpdates = false;
  private negotiation: AcpNegotiation | null = null;
  private modes: SafeAcpModeState | null = null;
  private configOptions: SafeAcpConfigOption[] = [];
  private commands: SafeAcpCommand[] = [];
  private modeBarrier: string | null = null;
  private readonly configBarriers = new Map<string, string>();
  private establishingSession = false;
  private pendingSessionStateUpdates: SessionNotification[] = [];
  private replaySuppressedStateUpdates: SessionNotification[] = [];
  private streamedAgentResponse = false;
  private promptInFlight = false;
  /** Unsolicited post-`end_turn` ACP wakeup turn tracking (#4905). ACP v1 defines no explicit
   * turn-end notification outside `session/prompt`, so unsolicited execution updates open a
   * provider-initiated turn that stays active while tool calls, permissions, or client requests
   * remain in flight and settles after a bounded quiet window. */
  private providerTurnCounter = 0;
  private providerTurnId: string | null = null;
  private providerTurnStreamedResponse = false;
  private providerTurnLastWasMessage = false;
  private providerTurnCancelling = false;
  private readonly providerTurnToolCalls = new Set<string>();
  private readonly providerTurnInFlightRequests = new Set<symbol>();
  private providerTurnSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly providerTurnSettleMs: number;
  private readonly providerTurnResponseSettleMs: number;
  private readonly filesystem: AcpFilesystemService;
  private readonly terminals: AcpTerminalService;
  private readonly terminalEventOutput = new Map<string, { cursor: number; redactor: SignedUrlStreamRedactor }>();
  /** What may be the `rest` of a signed link at the start of terminal output handed to the agent, which can
   * put that output in a tool call's text. A rest too short to tell apart is known by the word `after` it. */
  private lostLinkRests: Array<{ rest: string; after: string }> = [];
  private readonly kill: typeof killTree;
  /** Wollipog's Full Permissions Mode for Antigravity, as T3 Code runs full access: agy stays in its
   * Default mode and this client approves each request it sends, so the mode changes between turns
   * without a relaunch. agy has no ACP mode for it, and its Auto mode needs a terminal sandbox that
   * many Linux hosts withhold (AppArmor-restricted user namespaces). */
  private antigravityFullPermissions: boolean;
  private readonly antigravitySandboxExecutable?: string;
  private readonly antigravityHostExecutable?: string;
  private readonly appArmorFix: AcpClientDeps["antigravityAppArmorFix"];
  private antigravitySandboxDeniedInTurn = false;
  private antigravityAutoModeRejected = false;
  private antigravityAutoFallback = false;
  private readonly antigravityWorktree?: string;
  private readonly agentControlServerName?: string;
  private readonly assignedSkillRead?: (path: string) => boolean;
  private registeredAgentControlServer?: string;
  private sessionCwd?: string;
  /** The folder agy created the active conversation in, when the runner knows it: agy runs every
   * Cwd-less command there, whatever cwd a later resume names (see session-manager). */
  private antigravityConversationCwd?: string;
  private readonly resumedConversationCwd?: string;
  private antigravityWorktreeAutoAvailable = false;
  private antigravityWorktreeAutoSelected = false;
  private handoffQuiet = false;

  constructor(
    opts: {
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
      context?: AgentContext;
      initialCommands?: AgentSlashCommand[];
      artifactGuidance?: string;
      /** See `DriverOptions.acpConversationHandoff`: sent once, ahead of the first prompt. */
      conversationHandoff?: string;
      /** See `DriverOptions.acpResumedConversationCwd`. */
      resumedConversationCwd?: string;
      sessionContext?: AcpSessionContextConfig;
      isolation?: SpawnIsolation;
      reviewWriterCgroup?: import("./linux-cgroup.js").LinuxCgroupGroup;
      containerAgentLaunch?: boolean;
      cloudAgentLaunch?: boolean;
      orchestrator?: boolean;
      /** The Orchestrator ROLE, however it is expressed. The exact-adapter identity assertion keys
       * on this rather than on `orchestrator` (the coupled preset), so a session that carries the
       * role without the preset permission-mode literal cannot silently drop the assertion. It is
       * OR-ed with `orchestrator`, so omitting it — or passing `false` — is never weaker than the
       * preset alone. */
      orchestratorRole?: boolean;
      descendantMarker?: string;
      /** Discovery probes negotiate only the ACP initialize response and must not expose client
       * filesystem, terminal, permission, or session-update services to the launched adapter. */
      initializeOnly?: boolean;
      /** Inherited variables the agent process must not see (an agent's credential context). */
      scrubInheritedEnv?: string[];
      /** Narrow handling for one agent (see `acp-compatibility.ts`). */
      compatibility?: AcpCompatibility;
      initialPermissionMode?: string;
      managedWorktreeProtections?: () => readonly ManagedWorktreeProtection[];
      agentControlServerName?: string;
      antigravitySkills?: import("./drivers/driver.js").DriverOptions["antigravitySkills"];
    },
    private readonly ev: AcpEvents,
    deps: Partial<AcpClientDeps> = {},
  ) {
    this.artifactGuidance = opts.artifactGuidance;
    this.conversationHandoff = opts.conversationHandoff;
    this.resumedConversationCwd = opts.resumedConversationCwd;
    this.delegatesAntigravityPermissions = opts.compatibility?.profile === "antigravity" &&
      opts.compatibility.campaignOperationAttestation === true;
    this.assertAntigravityCampaignMode(opts.initialPermissionMode);
    // Resolved at the spawn below, with no await between: what the launch runs is decided now, not
    // when it was prepared. A refusal throws before anything is spawned.
    const launch = resolveAcpLaunch(opts.command, opts.compatibility);
    this.compatibility = launch.compatibility;
    if (launch.compatibility?.profile === "antigravity") this.managedWorktreeProtections = opts.managedWorktreeProtections;
    this.agentControlServerName = opts.agentControlServerName;
    this.offersFormElicitation = launch.compatibility?.profile === "antigravity" &&
      !opts.initializeOnly && !opts.orchestrator && !opts.orchestratorRole;
    this.antigravityFullPermissions = !this.delegatesAntigravityPermissions && launch.compatibility?.profile === "antigravity" &&
      !opts.orchestrator && !opts.orchestratorRole &&
      opts.initialPermissionMode === ANTIGRAVITY_FULL_PERMISSIONS_MODE.id;
    if (launch.compatibility?.profile === "antigravity" &&
        opts.isolation?.backend === "bwrap" && opts.isolation.antigravityTerminalHelper) {
      try { this.antigravitySandboxExecutable = realpathSync.native(launch.command); }
      catch { /* The provider's spawn reports missing executables. */ }
      if (opts.isolation.protectedWorktree?.path === opts.cwd && !opts.orchestrator && !opts.orchestratorRole) {
        this.antigravityWorktree = opts.cwd;
        if (opts.antigravitySkills && !this.delegatesAntigravityPermissions) {
          this.assignedSkillRead = assignedAntigravitySkillReader(opts.antigravitySkills, opts.isolation);
        }
        // Under Ubuntu's bwrap AppArmor policy, agy can advertise Auto yet fail to fork its
        // terminal sandbox. Prefer the existing bounded Auto policy on restricted Linux hosts.
        this.antigravityWorktreeAutoAvailable = !this.delegatesAntigravityPermissions &&
          (deps.antigravityAppArmorRestrictsUserNamespaces ?? antigravityAppArmorRestrictsUserNamespaces)();
      }
    }
    // An AppArmor profile attaches to the path the kernel executes. Under bwrap agy runs inside
    // bwrap's own profile, which that host fix would not change, so it is offered only outside it.
    if (launch.compatibility?.profile === "antigravity" && opts.isolation?.backend !== "bwrap") {
      try { this.antigravityHostExecutable = realpathSync.native(launch.command); }
      catch { /* The provider's spawn reports missing executables. */ }
    }
    // The resolved executable is held until the agent answers the handshake (it has then opened
    // it), so a launcher that opens it after this spawn (bwrap, the cgroup helper) still finds it.
    this.releaseLaunch = launch.release;
    this.orchestrator = opts.orchestrator === true;
    // `||`, not `??`: the role can only ever widen the assertion. An explicit `false` alongside the
    // coupled preset must not be able to switch the pinned-identity check off.
    this.orchestratorRole = opts.orchestratorRole === true || this.orchestrator;
    this.commands = this.orchestrator ? [] : normalizeAcpCommands(opts.initialCommands);
    this.sessionContext = opts.sessionContext;
    const env = compatibleAcpEnvironment(opts.env, launch.compatibility);
    this.mcpEnvironment = { ...process.env, ...env };
    if (launch.compatibility?.profile === "antigravity") {
      delete this.mcpEnvironment[AGENT_CONTROL_RELAY_KEY_ENV];
      delete this.mcpEnvironment.WOLLIPOG_TOKEN;
    }
    const context = opts.context ?? { kind: "native" as const };
    this.filesystem = new AcpFilesystemService(opts.cwd, context);
    this.terminals = new AcpTerminalService(this.filesystem, context, opts.isolation, {
      cgroup: opts.reviewWriterCgroup,
      onActivity: id => { if (id === this.sessionId) this.reportTerminalActivity(); },
      managedWorktreeProtections: launch.compatibility?.profile === "antigravity"
        ? undefined
        : opts.managedWorktreeProtections,
    });
    this.kill = deps.kill ?? killTree;
    this.appArmorFix = deps.antigravityAppArmorFix ?? ((executable) => antigravityAppArmorFix(executable));
    this.providerTurnSettleMs = deps.providerTurnSettleMs ?? DEFAULT_ACP_PROVIDER_TURN_SETTLE_MS;
    this.providerTurnResponseSettleMs = deps.providerTurnResponseSettleMs ?? DEFAULT_ACP_PROVIDER_TURN_RESPONSE_SETTLE_MS;
    try {
      this.child = (deps.spawn ?? spawnAgent)({ ...opts, command: launch.command, env });
    } catch (error) {
      this.finishLaunch();
      throw error;
    }
    this.child.once("close", () => this.finishLaunch());
    this.peer = new JsonRpcPeer(this.child.stdin, this.child.stdout, (err) =>
      this.ev.onStderr(`transport: ${err.message}`),
    );

    this.child.stderr.setEncoding("utf8");
    let reportedWollipogMcpFailure = false;
    this.child.stderr.on("data", (t: string) => {
      if (this.disposed) return;
      if (!acpStderrMirrored(this.compatibility)) {
        // agy's stderr can contain account data. Recognize its MCP failure diagnostic while
        // emitting only runner-authored text. Never copy the provider's failure detail.
        const failure = /MCP server "?(wollipog(?:-\d+|[0-9a-f]{16})?)"? failed:/iu.exec(t);
        if (!reportedWollipogMcpFailure && this.compatibility?.profile === "antigravity" && failure &&
            this.sessionContext?.mcpServers?.some((server) => server.name === failure[1] &&
              server.type === "stdio" && server.args?.includes("--agent-control-mcp"))) {
          reportedWollipogMcpFailure = true;
          this.ev.onStderr("Google Antigravity reported that it could not start the Wollipog MCP server. Wollipog session tools may be unavailable.");
        }
        return;
      }
      const text = String(t).trim();
      if (text) this.ev.onStderr(text);
    });
    // Dispose JSON-RPC only after stdout has drained. `exit` can precede a final
    // response/notification still buffered in the child pipe.
    this.child.on("close", (code) => {
      this.transportClosed = true;
      this.terminals.dispose();
      this.peer.dispose("agent process exited");
      this.settlePendingPermissions();
      this.cancelElicitations();
      this.settleProviderInitiatedTurn(false, !this.disposed);
      if (!this.disposed) this.ev.onExit(code);
    });
    this.child.on("error", (err) => {
      this.ev.onStderr(`spawn error: ${err.message}`);
      // On POSIX a spawn failure (ENOENT/EACCES) emits 'error' but never 'close',
      // so settle in-flight requests here or initialize()/prompt() would hang.
      if (this.disposed) return;
      this.disposed = true;
      this.transportClosed = true;
      this.terminals.dispose();
      this.peer.dispose(`spawn error: ${err.message}`);
      this.settlePendingPermissions();
      this.cancelElicitations();
      this.settleProviderInitiatedTurn(false, false);
      this.ev.onExit(null);
    });

    if (!opts.initializeOnly) this.registerHandlers();
  }

  private readonly sessionContext: AcpSessionContextConfig | undefined;
  private readonly compatibility: AcpCompatibility | undefined;
  private releaseLaunch: (() => void) | undefined;
  private readonly mcpEnvironment: NodeJS.ProcessEnv;
  private readonly orchestrator: boolean;
  private readonly orchestratorRole: boolean;

  get pid(): number | undefined {
    return this.child.pid;
  }

  private registerHandlers(): void {
    this.peer.onNotification("session/update", (params) =>
      this.handleUpdate(params as SessionNotification),
    );
    this.peer.onRequest("session/request_permission", (params) =>
      this.handlePermission(params as RequestPermissionRequest),
    );
    if (this.offersFormElicitation) {
      this.peer.onDeferredRequest("elicitation/create", (params, reply) => this.handleElicitation(params, reply));
    }
    this.peer.onRequest("fs/read_text_file", (params) =>
      this.handleRead(params as ReadTextFileRequest),
    );
    this.peer.onRequest("fs/write_text_file", (params) =>
      this.handleWrite(params as WriteTextFileRequest),
    );
    this.peer.onRequest("terminal/create", (params) =>
      this.handleTerminalCreate(params as CreateTerminalRequest),
    );
    this.peer.onRequest("terminal/output", (params) =>
      this.handleTerminalOutput(params as TerminalOutputRequest),
    );
    this.peer.onRequest("terminal/wait_for_exit", (params) =>
      this.handleTerminalWait(params as WaitForTerminalExitRequest),
    );
    this.peer.onRequest("terminal/kill", (params) =>
      this.handleTerminalKill(params as KillTerminalRequest),
    );
    this.peer.onRequest("terminal/release", (params) =>
      this.handleTerminalRelease(params as ReleaseTerminalRequest),
    );
  }

  /* ----------------------------- Lifecycle ------------------------------- */

  async initialize(): Promise<void> {
    try {
      const request = acpInitializeRequest({ formElicitation: this.offersFormElicitation });
      const res = await this.peer.request("initialize", compatibleAcpInitializeRequest(request, this.compatibility),
        acpLaunchRequestOptions(this.compatibility, "handshake"));
      this.negotiation = compatibleAcpNegotiation(negotiateAcpInitialize(res), this.compatibility);
    } catch (error) {
      // A profiled agent that cannot complete the handshake is an installation problem.
      throw this.compatibilityError("start") ?? error;
    } finally {
      this.finishLaunch();
    }
    // Keyed on the role, not the preset: only the exact audited adapter release may ever carry
    // Orchestrator authority, whichever launch shape asked for it.
    if (this.orchestratorRole) assertClaudeAgentAcpOrchestratorIdentity(this.negotiation.agentInfo);
    this.supportsImages = this.negotiation.stable.promptImage;
    this.ev.onAcpCapabilities?.(runtimeCapabilities(this.negotiation));
  }

  /** The launch no longer needs its resolved executable kept (answered, failed or gone). */
  private finishLaunch(): void {
    const release = this.releaseLaunch;
    this.releaseLaunch = undefined;
    release?.();
  }

  private compatibilityError(stage: "start" | "resume" | "turn", detail?: string): Error | undefined {
    const message = acpCompatibilityFailure(this.compatibility, stage, detail);
    return message ? new Error(message) : undefined;
  }

  /** A profiled agent signs in from the machine's setup, never from a session: report the
   * session's agent as signed out and say where to sign in. */
  private signInRequired(): Error {
    this.ev.onAuthStatus?.("unauthenticated");
    return new Error(acpCompatibilityFailure(this.compatibility, "sign_in"));
  }

  negotiatedCapabilities(): AcpNegotiation | null {
    return this.negotiation;
  }

  async newSession(cwd: string): Promise<string> {
    this.sessionCwd = cwd;
    this.antigravityConversationCwd = cwd;
    this.antigravityQuestionCalls.clear();
    this.antigravityCommandCorrelation.clear();
    this.antigravityWorktreeAutoSelected = false;
    if (this.sessionId) this.terminals.releaseSession(this.sessionId);
    this.terminalEventOutput.clear();
    this.lostLinkRests = [];
    this.filesystem.setRoot(cwd);
    this.filesystem.setAdditionalRoots(this.sessionContext?.additionalDirectories ?? []);
    this.sessionId = null;
    this.modes = null;
    this.configOptions = [];
    this.commands = [];
    for (;;) {
      this.establishingSession = true;
      this.pendingSessionStateUpdates = [];
      try {
        const res = (await this.peer.request("session/new", this.sessionRequest(cwd),
          acpLaunchRequestOptions(this.compatibility, "session"))) as NewSessionResponse;
        this.sessionId = res.sessionId;
        this.establishingSession = false;
        this.acceptSessionState(res.modes, res.configOptions);
        this.replayPendingSessionState(res.sessionId);
        this.reportAuthenticated();
        return res.sessionId;
      } catch (error) {
        this.establishingSession = false;
        this.pendingSessionStateUpdates = [];
        if (this.compatibility && !this.transportClosed && isAgentAuthRequiredError(error)) throw this.signInRequired();
        // A profiled agent that never opens the session is a start failure, not a hang.
        if (this.compatibility && acpRequestTimedOut(error)) throw this.compatibilityError("start")!;
        if (this.transportClosed || !isAgentAuthRequiredError(error) || !this.negotiation?.authMethods.length) throw error;
        await this.authenticate();
      }
    }
  }

  async resumeSession(sessionId: string, cwd: string): Promise<string> {
    this.sessionCwd = cwd;
    // agy keeps the folder a conversation was created in. Without a recorded match it is unknown.
    this.antigravityConversationCwd = this.resumedConversationCwd === cwd ? cwd : undefined;
    this.antigravityQuestionCalls.clear();
    this.antigravityCommandCorrelation.clear();
    this.antigravityWorktreeAutoSelected = false;
    // The caller supplies the durable ACP id, so establish the notification boundary before the
    // request. Agents may publish same-session state immediately around the resume/load response.
    if (this.sessionId) this.terminals.releaseSession(this.sessionId);
    this.terminalEventOutput.clear();
    this.lostLinkRests = [];
    this.filesystem.setRoot(cwd);
    this.filesystem.setAdditionalRoots(this.sessionContext?.additionalDirectories ?? []);
    this.sessionId = sessionId;
    try {
      if (this.negotiation?.stable.sessionResume) {
        const request: ResumeSessionRequest = { sessionId, ...this.sessionRequest(cwd) };
        const response = await this.peer.request("session/resume", request,
          acpLaunchRequestOptions(this.compatibility, "session")) as ResumeSessionResponse;
        this.acceptSessionState(response.modes, response.configOptions);
      } else if (this.negotiation?.stable.loadSession) {
        const request: LoadSessionRequest = { sessionId, ...this.sessionRequest(cwd) };
        // session/load replays history through session/update. Wollipog already owns the durable event
        // log, so replaying it here would duplicate the transcript on every runner restart.
        this.suppressUpdates = true;
        this.replaySuppressedStateUpdates = [];
        try {
          const response = await this.peer.request("session/load", request) as LoadSessionResponse;
          this.acceptSessionState(response.modes, response.configOptions);
        } finally {
          this.suppressUpdates = false;
        }
        this.replaySuppressedState(sessionId);
      } else {
        throw new Error("ACP agent does not advertise session resume or load support");
      }
    } catch (error) {
      this.sessionId = null;
      this.replaySuppressedStateUpdates = [];
      if (error instanceof Error && error.message.startsWith("ACP agent does not advertise")) throw error;
      if (this.compatibility) {
        throw isAgentAuthRequiredError(error) && !this.transportClosed ? this.signInRequired() : this.compatibilityError("resume");
      }
      throw new Error(this.negotiation?.stable.sessionResume ? "ACP session resume failed" : "ACP session load failed");
    }
    this.reportAuthenticated();
    return sessionId;
  }

  private sessionRequest(cwd: string): NewSessionRequest {
    if (!this.negotiation) throw new Error("ACP initialize must complete before creating a session");
    const additionalDirectories = this.sessionContext?.additionalDirectories;
    if (additionalDirectories?.length && !this.negotiation.stable.sessionAdditionalDirectories) {
      throw new Error("ACP agent does not advertise additional-directory support");
    }
    const omitted: string[] = [];
    const mcpServers: McpServer[] = materializeAcpMcpServers(
      this.sessionContext?.mcpServers,
      this.negotiation,
      this.mcpEnvironment,
      this.compatibility?.profile === "antigravity"
        ? (name, transport) => omitted.push(`${name} (${transport})`)
        : undefined,
    );
    const ownServer = this.agentControlServerName;
    this.registeredAgentControlServer = mcpServers.some((server) => server.name === ownServer && "command" in server)
      ? ownServer : undefined;
    if (omitted.length) {
      this.ev.onStderr(`Google Antigravity skipped ${omitted.join(", ")} because it does not advertise support for their MCP transports.`);
    }
    return {
      cwd,
      mcpServers,
      ...(additionalDirectories?.length ? { additionalDirectories: [...additionalDirectories] } : {}),
      ...(this.orchestrator ? { _meta: orchestratorAcpSessionMeta(additionalDirectories ?? []) } : {}),
    };
  }

  async closeSession(): Promise<boolean> {
    this.closingSession = true;
    // A provider may wait on the form before acknowledging session/close.
    this.cancelElicitations();
    if (!this.sessionId) return false;
    if (!this.negotiation?.stable.sessionClose) {
      return false;
    }
    const request: CloseSessionRequest = { sessionId: this.sessionId };
    try {
      await this.peer.request("session/close", request);
    } catch {
      throw new Error("ACP session close failed");
    }
    this.terminals.releaseSession(this.sessionId);
    this.terminalEventOutput.clear();
    this.lostLinkRests = [];
    this.sessionId = null;
    return true;
  }

  /** Enumerate stable ACP sessions without retaining provider metadata or allowing unbounded
   * pagination. Invalid entries are ignored; transport/provider failures remain generic because
   * they may contain account or workspace details. */
  async listSessions(): Promise<AcpListedSession[]> {
    if (!this.negotiation?.stable.sessionList) {
      throw new Error("ACP agent does not advertise session list support");
    }
    const sessions: AcpListedSession[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20 && sessions.length < 500; page += 1) {
      const request: ListSessionsRequest = cursor ? { cursor } : {};
      let response: ListSessionsResponse;
      try {
        response = await this.peer.request("session/list", request) as ListSessionsResponse;
      } catch {
        throw new Error("ACP session list failed");
      }
      if (!response || !Array.isArray(response.sessions)) {
        throw new Error("ACP session list failed");
      }
      for (const item of response.sessions) {
        if (sessions.length >= 500) break;
        if (
          !isRecord(item) ||
          typeof item.sessionId !== "string" ||
          !item.sessionId ||
          item.sessionId.length > 1_024 ||
          item.sessionId.includes("\0") ||
          typeof item.cwd !== "string" ||
          item.cwd.length > 32_768
        ) continue;
        sessions.push({
          sessionId: item.sessionId,
          cwd: item.cwd,
          title: typeof item.title === "string" ? item.title.slice(0, 4_096) : null,
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt.slice(0, 128) : null,
        });
      }
      const next = typeof response.nextCursor === "string" && response.nextCursor && response.nextCursor.length <= 4_096
        ? response.nextCursor
        : undefined;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return sessions;
  }

  async setConfig(config: SessionConfig): Promise<void> {
    if (!this.sessionId) throw new Error("ACP session is not established");
    const permissionMode = config.permissionMode;
    this.assertAntigravityCampaignMode(permissionMode);
    if (this.delegatesAntigravityPermissions && permissionMode === ANTIGRAVITY_AUTO_MODE.id &&
        this.sessionCwd !== this.antigravityWorktree) {
      throw new Error(FULL_CONTROL_ANTIGRAVITY_MODE_ERROR);
    }
    if (config.model !== undefined) await this.setSelectConfig("model", config.model);
    if (config.effort !== undefined) await this.setSelectConfig("thought_level", config.effort);
    if (permissionMode === undefined) return;
    if (permissionMode === ANTIGRAVITY_AUTO_MODE.id) {
      if ((this.delegatesAntigravityPermissions || this.antigravityWorktreeAutoAvailable) &&
          await this.enableAntigravityWorktreeAuto()) return;
      if (this.delegatesAntigravityPermissions) throw new Error(FULL_CONTROL_ANTIGRAVITY_MODE_ERROR);
    }
    if (permissionMode === ANTIGRAVITY_FULL_PERMISSIONS_MODE.id) {
      if (!this.offersAntigravityFullPermissions()) {
        throw new Error("Full Permissions Mode is available only for normal Google Antigravity sessions");
      }
      await this.setPermissionMode("default");
      this.antigravityFullPermissions = true;
      this.antigravityWorktreeAutoSelected = false;
      this.emitSessionState();
      return;
    }
    await this.setPermissionMode(permissionMode);
    this.antigravityAutoFallback = false;
    if (this.antigravityFullPermissions || this.antigravityWorktreeAutoSelected) {
      this.antigravityFullPermissions = false;
      this.antigravityWorktreeAutoSelected = false;
      this.emitSessionState();
    }
  }

  private offersAntigravityFullPermissions(): boolean {
    return this.compatibility?.profile === "antigravity" && !this.orchestratorRole && !this.delegatesAntigravityPermissions;
  }

  private assertAntigravityCampaignMode(mode: string | undefined): void {
    if (this.delegatesAntigravityPermissions && mode !== undefined && mode !== "default" &&
        mode !== ANTIGRAVITY_AUTO_MODE.id) {
      throw new Error(FULL_CONTROL_ANTIGRAVITY_MODE_ERROR);
    }
  }

  private setPermissionMode(mode: string): Promise<void> {
    if (this.delegatesAntigravityPermissions && mode !== "default") {
      return Promise.reject(new Error(FULL_CONTROL_ANTIGRAVITY_MODE_ERROR));
    }
    if (mode === ANTIGRAVITY_AUTO_MODE.id && this.antigravityAutoModeRejected) {
      return Promise.reject(new Error("Auto Mode is unavailable in this Google Antigravity session"));
    }
    return this.modes ? this.setMode(mode) : this.setSelectConfig("mode", mode);
  }

  /** Reconcile persisted controls after new/resume/load. A provider may omit or narrow controls
   * between processes; those live values are authoritative and must not make the session itself
   * unlaunchable. Prompt-time setConfig remains strict and fail-closed. */
  async restoreInitialConfig(config: SessionConfig): Promise<void> {
    const supported: SessionConfig = {};
    const modeOption = optionForCategory(this.configOptions, "mode");
    // Set Auto independently of model and effort so a rejected model change cannot skip it.
    if (this.delegatesAntigravityPermissions) {
      this.assertAntigravityCampaignMode(config.permissionMode);
      // A resumed conversation may report a native mode that can approve actions in the provider.
      // Establish Default before prompting. Worktree Auto here is only a runner-side selection.
      if (config.permissionMode === ANTIGRAVITY_AUTO_MODE.id) {
        if (!await this.enableAntigravityWorktreeAuto()) throw new Error(FULL_CONTROL_ANTIGRAVITY_MODE_ERROR);
      } else if (this.currentPermissionMode() !== "default") {
        await this.setPermissionMode("default");
      }
    } else if (this.compatibility?.profile === "antigravity" && config.permissionMode === ANTIGRAVITY_AUTO_MODE.id) {
      try {
        await this.setConfig({ permissionMode: ANTIGRAVITY_AUTO_MODE.id });
      } catch {
        this.antigravityAutoModeRejected = true;
        const withheld = this.modes
          ? !this.modes.availableModes.some((mode) => mode.id === ANTIGRAVITY_AUTO_MODE.id)
          : !modeOption?.options.some((mode) => mode.value === ANTIGRAVITY_AUTO_MODE.id);
        const bounded = (withheld || this.antigravityWorktreeAutoAvailable) && await this.enableAntigravityWorktreeAuto();
        if (!bounded) this.reportAntigravityAutoUnavailable(withheld);
      }
    } else if (this.antigravityFullPermissions) {
      // A provider process always starts in agy's Default mode; only a resumed conversation may not.
      try { await this.setPermissionMode("default"); }
      catch { this.ev.onStderr("Google Antigravity kept its own mode; Wollipog still approves its requests"); }
      this.emitSessionState();
    } else if (
      config.permissionMode &&
      (this.modes?.availableModes.some((candidate) => candidate.id === config.permissionMode) ||
        (!this.modes && modeOption?.options.some((candidate) => candidate.value === config.permissionMode)))
    ) {
      supported.permissionMode = config.permissionMode;
    }
    try {
      // A model change can replace thought_level. Validate the saved effort against the
      // provider's confirmed config for that model, before the first prompt.
      const model = optionForCategory(this.configOptions, "model");
      if (config.model && model?.options.some((candidate) => candidate.value === config.model)) {
        await this.setSelectConfig("model", config.model);
      }
      const effort = optionForCategory(this.configOptions, "thought_level");
      if (config.effort && effort?.options.some((candidate) => candidate.value === config.effort)) {
        supported.effort = config.effort;
      }
      if (supported.effort || supported.permissionMode) await this.setConfig(supported);
    } catch {
      // The setup response/update already published the provider's confirmed live values. A
      // restoration race must not make an otherwise resumable session fatal or expose its error.
      this.ev.onStderr("ACP session controls changed; using the agent-reported values");
    }
  }

  private async setMode(modeId: string): Promise<void> {
    if (!this.sessionId || !this.modes?.availableModes.some((mode) => mode.id === modeId)) {
      throw new Error("ACP agent does not advertise the requested session mode");
    }
    if (this.modes.currentModeId === modeId) return;
    this.modeBarrier = modeId;
    const request: SetSessionModeRequest = { sessionId: this.sessionId, modeId };
    try {
      await this.peer.request("session/set_mode", request, acpLaunchRequestOptions(this.compatibility, "session"));
      this.modes = { ...this.modes, currentModeId: modeId };
      if (this.modeBarrier === modeId) this.modeBarrier = null;
      this.emitSessionState();
    } catch {
      this.modeBarrier = null;
      throw new Error("ACP session mode update failed");
    }
  }

  private async fallBackFromAntigravitySandbox(): Promise<void> {
    this.antigravityAutoModeRejected = true;
    if (await this.enableAntigravityWorktreeAuto()) return;
    let message = "Google Antigravity’s terminal sandbox could not start inside this managed worktree.";
    try {
      await this.setPermissionMode("default");
      message += " This session switched to Default mode and uses the provider’s approval settings.";
    } catch {
      message += " The provider could not switch this session to Default mode.";
    }
    this.ev.onEvent({ kind: "error", nonFatal: true, source: "antigravity_auto_mode_fallback", message });
  }

  private reportAntigravityAutoUnavailable(withheld: boolean): void {
    this.antigravityAutoFallback = !this.orchestratorRole && this.currentPermissionMode() === "default";
    this.emitSessionState();
    const fixCommand = withheld ? this.appArmorFix(this.antigravityHostExecutable) : undefined;
    const meanwhile = "This session uses Default mode. Choose Full Permissions Mode to skip Antigravity’s approval prompts.";
    this.ev.onEvent({
      kind: "error",
      nonFatal: true,
      source: "antigravity_auto_mode_fallback",
      message: fixCommand
        ? "Google Antigravity does not offer Auto Mode on this machine: AppArmor blocks the user namespaces its terminal sandbox needs (kernel.apparmor_restrict_unprivileged_userns = 1). To allow them for Antigravity only, run the command below on this machine, then start a new Antigravity session. " + meanwhile
        : withheld
          ? "Google Antigravity does not offer Auto Mode on this machine: it needs Antigravity’s terminal sandbox, which this host does not provide. " + meanwhile
          : "Google Antigravity could not enable Auto Mode. " + meanwhile,
      ...(fixCommand ? { fixCommand } : {}),
    });
  }

  private currentPermissionMode(): string | undefined {
    return this.modes?.currentModeId ?? optionForCategory(this.configOptions, "mode")?.currentValue;
  }

  /** The initial mode refusal or the exact nested-sandbox diagnostic precedes this call. The
   * launched process already has the protected worktree boundary; changing agy's mode does not
   * spawn a new process or replace any part of that boundary. */
  private async enableAntigravityWorktreeAuto(): Promise<boolean> {
    if (!this.antigravityWorktree || this.sessionCwd !== this.antigravityWorktree) return false;
    try {
      await this.setPermissionMode("default");
    } catch {
      return false;
    }
    if (this.currentPermissionMode() !== "default") return false;
    const alreadySelected = this.antigravityWorktreeAutoSelected;
    this.antigravityWorktreeAutoAvailable = true;
    this.antigravityWorktreeAutoSelected = true;
    this.antigravityFullPermissions = false;
    this.emitSessionState();
    if (!alreadySelected && !this.delegatesAntigravityPermissions) {
      this.ev.onEvent({
        kind: "error", nonFatal: true, source: "antigravity_worktree_auto",
        message: ANTIGRAVITY_WORKTREE_AUTO_NOTICE,
      });
    }
    return true;
  }

  private async setSelectConfig(
    category: "model" | "thought_level" | "mode",
    value: string,
  ): Promise<void> {
    if (!this.sessionId) throw new Error("ACP session is not established");
    const option = optionForCategory(this.configOptions, category);
    if (!option || !option.options.some((candidate) => candidate.value === value)) {
      throw new Error("ACP agent does not advertise the requested session configuration");
    }
    if (option.currentValue === value) return;
    this.configBarriers.set(option.id, value);
    const request: SetSessionConfigOptionRequest = {
      sessionId: this.sessionId,
      configId: option.id,
      value,
    };
    try {
      const response = await this.peer.request("session/set_config_option", request,
        acpLaunchRequestOptions(this.compatibility, "session")) as SetSessionConfigOptionResponse;
      const next = normalizeAcpConfigOptions(response.configOptions);
      if (optionForCategory(next, category)?.currentValue !== value) {
        throw new Error("unconfirmed ACP session configuration");
      }
      this.configOptions = next;
      this.configBarriers.delete(option.id);
      this.emitSessionState();
    } catch {
      this.configBarriers.delete(option.id);
      throw new Error("ACP session configuration update failed");
    }
  }

  async logout(): Promise<void> {
    if (!this.negotiation?.stable.logout) {
      throw new Error("ACP agent does not advertise logout support");
    }
    const request: LogoutRequest = {};
    try {
      await this.peer.request("logout", request);
    } catch {
      // Provider logout failures may contain account details. Keep the UI state generic and leave
      // the prior readiness untouched because logout was not confirmed.
      throw new Error("ACP agent logout failed");
    }
    this.ev.onAuthStatus?.("unauthenticated");
  }

  /** Resolve an ACP auth-required response without ever moving agent credentials through Wollipog. */
  private async authenticate(): Promise<void> {
    let retry = false;
    for (;;) {
      const selected = await this.chooseAuthMethod(this.negotiation?.authMethods ?? [], retry);
      if (!selected) throw new Error("ACP authentication was canceled");
      try {
        const request: AuthenticateRequest = { methodId: selected.id };
        await this.peer.request("authenticate", request);
        return;
      } catch {
        if (this.disposed || this.transportClosed) throw new Error("ACP authentication was interrupted");
        // Agent errors can contain provider details or credentials. Render only our bounded retry
        // state; the agent remains responsible for browser/device flow on its own host.
        retry = true;
      }
    }
  }

  private chooseAuthMethod(methods: AcpAuthMethod[], retry: boolean): Promise<AcpAuthMethod | null> {
    if (!methods.length) return Promise.resolve(null);
    const requestId = `auth_${++this.permCounter}`;
    const byOption = new Map<string, AcpAuthMethod>();
    const options: PermissionOption[] = methods.map((method, index) => {
      const optionId = `${requestId}_method_${index + 1}`;
      byOption.set(optionId, method);
      return {
        optionId,
        name: method.name,
        kind: "allow_once",
        ...(method.description ? { description: method.description } : {}),
      };
    });
    const cancelOptionId = `${requestId}_cancel`;
    options.push({ optionId: cancelOptionId, name: "Cancel sign-in", kind: "reject_once" });
    const result = new Promise<AcpAuthMethod | null>((resolve) => {
      this.permPending.set(requestId, (optionId) => resolve(optionId ? byOption.get(optionId) ?? null : null));
    });
    this.ev.onEvent({
      kind: "permission_request",
      purpose: "authentication",
      requestId,
      title: retry
        ? "Sign-in failed. Choose a method to retry."
        : `Sign in to ${this.negotiation?.agentInfo?.title ?? this.negotiation?.agentInfo?.name ?? "ACP agent"}`,
      options,
    });
    return result;
  }

  async prompt(text: string, images: PromptImage[] = [], slashCommand?: string): Promise<StopReason> {
    if (this.delegatesAntigravityPermissions && this.currentPermissionMode() !== "default") {
      throw new Error(FULL_CONTROL_ANTIGRAVITY_MODE_ERROR);
    }
    const content: Array<Record<string, unknown>> = [];
    if (slashCommand && !this.commands.some((command) => command.name === slashCommand)) {
      throw new Error("ACP command is not available in this session");
    }
    const promptText = slashCommand ? `/${slashCommand}${text ? ` ${text}` : ""}` : text;
    // The conversation so far, ahead of the first ordinary prompt only: a slash command keeps its
    // native parse, so the handoff waits for the next prompt.
    const handoff = !slashCommand && !promptText.trimStart().startsWith("/") ? this.conversationHandoff : undefined;
    if (handoff) {
      content.push({ type: "text", text: handoff });
      this.conversationHandoff = undefined;
    }
    if (promptText) content.push({ type: "text", text: promptText });
    // ACP providers differ in native slash parsing; command turns are not instruction updates.
    if (this.artifactGuidance && !slashCommand && !promptText.trimStart().startsWith("/")) {
      content.push({ type: "text", text: this.artifactGuidance });
    }
    if (images.length) {
      if (this.supportsImages) {
        for (const img of images) {
          content.push({ type: "image", data: img.data, mimeType: img.mimeType });
        }
      } else {
        content.push({
          type: "text",
          text: `[${images.length} image(s) attached — this agent does not accept image input, so they were omitted]`,
        });
      }
    }
    if (content.length === 0) content.push({ type: "text", text: "" });
    if (this.providerTurnId !== null) this.settleProviderInitiatedTurn(true, true);
    this.streamedAgentResponse = false;
    this.handoffQuiet = Boolean(handoff && this.antigravityWorktree && this.sessionCwd === this.antigravityWorktree &&
      !this.delegatesAntigravityPermissions);
    this.antigravitySandboxDeniedInTurn = false;
    this.promptInFlight = true;
    // Await the RPC promise directly. A deferred provider request arriving in the same stdout
    // chunk as the response must run after this prompt settles. An async wrapper adds a hop.
    const submit = (prompt: Array<Record<string, unknown>>) =>
      this.peer.request<PromptResponse>("session/prompt", { sessionId: this.sessionId, prompt });
    const promptFailure = (error: unknown) => {
      if (!this.compatibility || this.transportClosed) return error;
      return isAgentAuthRequiredError(error) ? this.signInRequired()
        : this.compatibilityError("turn", errorMessage(error)) ?? error;
    };
    try {
      let res: PromptResponse;
      try {
        res = await submit(content);
      } catch (error) {
        // Not accepted: the next ordinary prompt carries the handoff again.
        if (handoff) this.conversationHandoff = handoff;
        throw promptFailure(error);
      }
      // The agent answered this prompt, so it has the conversation so far. Recording that is the
      // runner's bookkeeping: a failure there never fails the accepted turn or re-sends the seed.
      if (handoff) {
        try {
          this.ev.onConversationHandoffDelivered?.();
        } catch (error) {
          this.ev.onStderr(`could not record the delivered conversation handoff: ${errorMessage(error)}`);
        }
      }
      // An empty handoff response can leave the session idle despite a successful relaunch.
      // Nudge the conversation once, without re-sending the history, input, or any tool call.
      if (res.stopReason === "end_turn" && this.handoffQuiet && !this.streamedAgentResponse &&
          !this.promptCancelling && !this.closingSession && !this.disposed && !this.transportClosed) {
        this.handoffQuiet = false;
        try {
          res = await submit([{ type: "text", text: "Continue the task in the current worktree. " +
            "Start with a brief progress update, then proceed with the latest request." }]);
        } catch (error) {
          throw promptFailure(error);
        }
      }
      const stopReason = res.stopReason as StopReason;
      // ACP publishes response text only as chunks. Mirror the native streaming drivers' durable,
      // content-free completion fence so transcript consumers can settle the last text item.
      if (stopReason === "end_turn" && this.streamedAgentResponse) {
        this.ev.onEvent({ kind: "agent_response_completed" });
      }
      // Wait for the turn to settle before changing mode. Never replay the failed command.
      if (this.antigravitySandboxDeniedInTurn && stopReason !== "cancelled") await this.fallBackFromAntigravitySandbox();
      return stopReason;
    } finally {
      // User-write barriers exist only to reject stale notifications racing the write/next turn.
      this.cancelElicitations();
      this.promptInFlight = false;
      this.reportTerminalActivity();
      this.promptCancelling = false;
      this.modeBarrier = null;
      this.configBarriers.clear();
      this.streamedAgentResponse = false;
      this.handoffQuiet = false;
    }
  }

  /** Dispatch a command selected from the provider's live ACP catalog. The driver boundary that
   * calls this method accepts no attachment input, so a structured command can never accidentally
   * inherit images from the ordinary composer prompt path. */
  invokeCommand(commandName: string, argumentText: string): Promise<StopReason> {
    return this.prompt(argumentText, [], commandName);
  }

  cancel(): void {
    this.promptCancelling = this.promptInFlight;
    if (this.sessionId) this.peer.notify("session/cancel", { sessionId: this.sessionId });
    this.cancelElicitations();
    // ACP: after session/cancel the client answers every pending permission request as
    // `cancelled`, so the agent never waits on an approval for a stopped turn. Like the native
    // drivers, nothing is emitted here: settling the turn settles its approval card. A sign-in
    // choice is not part of a turn and stays pending.
    for (const [requestId, resolve] of [...this.permPending]) {
      if (!requestId.startsWith("perm_")) continue;
      this.permPending.delete(requestId);
      resolve(null);
    }
    if (this.providerTurnId !== null && !this.providerTurnCancelling) {
      this.providerTurnCancelling = true;
      this.clearProviderTurnSettleTimer();
      this.providerTurnToolCalls.clear();
      const cancelledTurnId = this.providerTurnId;
      // Defer settlement to the next turn of the event loop so a synchronous cancel() triggered
      // inside SessionManager.onProviderInitiatedTurn("started") (e.g. Active Turn Capacity
      // rejection) settles after the started callback records providerInitiatedTurnId.
      setImmediate(() => {
        if (this.providerTurnId === cancelledTurnId) this.settleProviderInitiatedTurn(false, true);
      });
    }
  }

  resolvePermission(requestId: string, optionId: string | null): boolean {
    const resolve = this.permPending.get(requestId);
    if (!resolve) return false;
    this.permPending.delete(requestId);
    resolve(optionId);
    if (!this.promptInFlight && this.providerTurnId !== null && !this.providerTurnCancelling) {
      this.providerTurnLastWasMessage = false;
      this.refreshProviderTurnSettleTimer();
    }
    return true;
  }

  answerQuestion(requestId: string, answers: Record<string, string | string[]>, action?: "submit" | "dismiss"): boolean {
    const pending = this.pendingElicitations.get(requestId);
    if (!pending) return false;
    const answerAction = action ?? (Object.keys(answers).length > 0 ? "submit" : "dismiss");
    if (validateQuestionAnswers(pending.form.questions, answers, answerAction)) return false;
    this.pendingElicitations.delete(requestId);
    pending.reply(answerAction === "submit" ? pending.form.accept(answers) : { action: "decline" });
    if (!this.promptInFlight && this.providerTurnId !== null) {
      this.providerTurnLastWasMessage = false;
      this.refreshProviderTurnSettleTimer();
    }
    return true;
  }

  private cancelElicitations(): void {
    this.antigravityQuestionCalls.clear();
    this.antigravityCommandCorrelation.clear();
    for (const [requestId, { reply }] of this.pendingElicitations) {
      this.pendingElicitations.delete(requestId);
      reply({ action: "cancel" });
      // Disposing the process during runner shutdown leaves the durable question available for
      // provider-restart recovery. Turn cancellation and session/close resolve it normally.
      if (!this.disposed) {
        this.ev.onEvent({ kind: "question_resolved", requestId, answered: false, resolutionReason: "provider_resolved" });
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.finishLaunch();
    this.transportClosed = true;
    this.terminals.dispose();
    this.settlePendingPermissions();
    this.cancelElicitations();
    this.settleProviderInitiatedTurn(false, false);
    this.peer.dispose("client disposed");
    this.kill(this.child);
  }

  /** Whether every client terminal's process tree is proven gone. The terminal service is disposed
   * by dispose() or when the agent's transport closes; before that the answer is false. Never kills
   * anything itself. */
  proveTerminalTreesGone(): Promise<boolean> {
    return this.terminals.proveTreesGone().catch(() => false);
  }

  /** Discovery settles its HOME reference only after disposing this initialize-only client and
   * proving the entire launched tree gone, including detached helpers. */
  async proveProcessTreeGone(): Promise<boolean> {
    const [agent, terminals] = await Promise.all([provenProcessTreeExit(this.child), this.proveTerminalTreesGone()]);
    return agent && terminals;
  }

  private settlePendingPermissions(): void {
    for (const [, resolve] of this.permPending) resolve(null);
    this.permPending.clear();
  }

  private clearProviderTurnSettleTimer(): void {
    if (!this.providerTurnSettleTimer) return;
    clearTimeout(this.providerTurnSettleTimer);
    this.providerTurnSettleTimer = null;
  }

  private hasPendingTurnPermission(): boolean {
    for (const requestId of this.permPending.keys()) {
      if (requestId.startsWith("perm_")) return true;
    }
    return false;
  }

  private hasActiveProviderTurnWork(): boolean {
    return this.providerTurnToolCalls.size > 0 ||
      this.providerTurnInFlightRequests.size > 0 ||
      this.pendingElicitations.size > 0 ||
      this.hasPendingTurnPermission();
  }

  private ensureProviderInitiatedTurnStarted(): boolean {
    if (this.disposed || this.promptInFlight || this.suppressUpdates || !this.sessionId || this.providerTurnCancelling) {
      return false;
    }
    if (this.providerTurnId !== null) return true;
    const turnId = `acp-provider:${++this.providerTurnCounter}`;
    this.providerTurnId = turnId;
    this.providerTurnStreamedResponse = false;
    this.providerTurnLastWasMessage = false;
    this.providerTurnToolCalls.clear();
    this.ev.onProviderInitiatedTurn?.("started", turnId);
    return !this.disposed && !this.providerTurnCancelling && this.providerTurnId === turnId;
  }

  private refreshProviderTurnSettleTimer(): void {
    this.clearProviderTurnSettleTimer();
    if (this.providerTurnId === null || this.providerTurnCancelling || this.disposed) return;
    if (this.hasActiveProviderTurnWork()) return;
    const delayMs = this.providerTurnLastWasMessage
      ? this.providerTurnResponseSettleMs
      : this.providerTurnSettleMs;
    this.providerTurnSettleTimer = setTimeout(() => {
      this.providerTurnSettleTimer = null;
      this.settleProviderInitiatedTurn(true, true);
    }, delayMs);
  }

  private settleProviderInitiatedTurn(emitResponseCompleted: boolean, notify: boolean): void {
    this.clearProviderTurnSettleTimer();
    const turnId = this.providerTurnId;
    if (turnId) this.cancelElicitations();
    const streamed = this.providerTurnStreamedResponse;
    this.providerTurnId = null;
    this.providerTurnStreamedResponse = false;
    this.providerTurnLastWasMessage = false;
    this.providerTurnCancelling = false;
    this.providerTurnToolCalls.clear();
    this.providerTurnInFlightRequests.clear();
    if (!turnId || !notify || this.disposed) return;
    if (emitResponseCompleted && streamed) {
      this.ev.onEvent({ kind: "agent_response_completed" });
    }
    this.reportTerminalActivity();
    this.ev.onProviderInitiatedTurn?.("settled", turnId);
  }

  private reportTerminalActivity(): void {
    if (this.compatibility?.profile !== "antigravity" || !this.sessionId) return;
    const betweenTurns = !this.promptInFlight && !this.providerTurnId;
    this.ev.onProviderActivity?.(this.terminals.reconcileBackgroundActivity(this.sessionId, betweenTurns));
  }

  private noteProviderTurnUpdate(
    kind: "thought" | "message" | "plan" | "tool_call" | "tool_call_update",
    tool?: { id: string; status: string | null | undefined },
  ): void {
    if (this.promptInFlight || this.providerTurnCancelling) return;
    if (kind === "tool_call_update" && tool?.status === "cancelled" && this.providerTurnId === null) {
      // A trailing cancelled tool update after an interrupted turn is not a new wakeup.
      return;
    }
    if (!this.ensureProviderInitiatedTurnStarted()) return;
    if (tool) {
      if (tool.status === "completed" || tool.status === "failed" || tool.status === "cancelled") {
        this.providerTurnToolCalls.delete(tool.id);
      } else if (tool.status === "pending" || tool.status === "in_progress") {
        this.providerTurnToolCalls.add(tool.id);
      }
    }
    if (kind === "message") {
      this.providerTurnStreamedResponse = true;
      this.providerTurnLastWasMessage = true;
    } else {
      this.providerTurnLastWasMessage = false;
    }
    this.refreshProviderTurnSettleTimer();
  }

  private async runProviderTurnClientRequest<T>(fn: () => T | Promise<T>): Promise<T> {
    this.handoffQuiet = false;
    if (this.promptInFlight || this.providerTurnCancelling || this.disposed) {
      return await fn();
    }
    const tracked = this.ensureProviderInitiatedTurnStarted();
    if (!tracked) return await fn();
    const requestToken = Symbol("acp-client-request");
    const ownerTurnId = this.providerTurnId;
    this.providerTurnInFlightRequests.add(requestToken);
    this.providerTurnLastWasMessage = false;
    this.refreshProviderTurnSettleTimer();
    try {
      return await fn();
    } finally {
      const removed = this.providerTurnInFlightRequests.delete(requestToken);
      if (removed && this.providerTurnId === ownerTurnId && !this.providerTurnCancelling) {
        this.providerTurnLastWasMessage = false;
        this.refreshProviderTurnSettleTimer();
      }
    }
  }

  /* ----------------------- Inbound translation --------------------------- */

  private acceptSessionState(modes: unknown, configOptions: unknown): void {
    this.modeBarrier = null;
    this.configBarriers.clear();
    this.modes = normalizeAcpModes(modes);
    this.configOptions = normalizeAcpConfigOptions(configOptions);
    this.emitSessionState();
  }

  private acceptConfigOptionUpdate(value: unknown): void {
    const incoming = normalizeAcpConfigOptions(value);
    const previous = new Map(this.configOptions.map((option) => [option.id, option]));
    const merged = incoming.map((option) => {
      const expected = this.configBarriers.get(option.id);
      if (!expected) return option;
      if (option.currentValue === expected) {
        this.configBarriers.delete(option.id);
        return option;
      }
      return previous.get(option.id) ?? option;
    });
    for (const [id] of this.configBarriers) {
      if (!merged.some((option) => option.id === id) && previous.has(id)) merged.push(previous.get(id)!);
    }
    this.configOptions = merged;
    this.emitSessionState();
  }

  private emitSessionState(): void {
    const state = acpSessionPresentation(this.modes, this.configOptions, this.commands, this.supportsImages);
    if (this.compatibility?.profile === "antigravity") {
      if (this.delegatesAntigravityPermissions) {
        state.capabilities.permissionModes = state.capabilities.permissionModes?.filter((mode) => mode === "default");
        state.capabilities.agentPermissionModes = state.capabilities.agentPermissionModes?.filter((mode) => mode.id === "default");
        if (state.capabilities.elicitation) {
          const defaults = state.capabilities.elicitation.default;
          state.capabilities.elicitation = defaults ? { default: defaults } : {};
        }
      }
      const offersWorktreeAuto = this.antigravityWorktree && this.sessionCwd === this.antigravityWorktree &&
        (this.delegatesAntigravityPermissions || this.antigravityWorktreeAutoAvailable);
      if (offersWorktreeAuto) {
        const auto = { ...ANTIGRAVITY_AUTO_MODE, source: "runner" as const,
          description: this.delegatesAntigravityPermissions
            ? "Wollipog sends every permission request to the campaign for a decision."
            : "Wollipog approves routine worktree actions and asks about the rest." };
        state.capabilities.permissionModes = [...new Set([...(state.capabilities.permissionModes ?? []), auto.id])];
        state.capabilities.agentPermissionModes = [...(state.capabilities.agentPermissionModes ?? [])
          .filter((mode) => mode.id !== auto.id), auto];
        state.capabilities.elicitation = { ...state.capabilities.elicitation, [auto.id]: ["acp-permission"] };
        if (this.antigravityWorktreeAutoSelected && this.currentPermissionMode() === "default") {
          state.config.permissionMode = auto.id;
        }
      } else if (this.antigravityAutoModeRejected && state.config.permissionMode !== ANTIGRAVITY_AUTO_MODE.id) {
        const autoId = ANTIGRAVITY_AUTO_MODE.id;
        state.capabilities.permissionModes = state.capabilities.permissionModes?.filter((mode) => mode !== autoId);
        state.capabilities.agentPermissionModes = state.capabilities.agentPermissionModes?.filter((mode) => mode.id !== autoId);
        if (state.capabilities.elicitation) delete state.capabilities.elicitation[autoId];
      }
      const auto = state.capabilities.agentPermissionModes?.find((mode) => mode.id === ANTIGRAVITY_AUTO_MODE.id);
      if (auto) auto.name = ANTIGRAVITY_AUTO_MODE.name;
      if (this.offersAntigravityFullPermissions()) {
        const full = ANTIGRAVITY_FULL_PERMISSIONS_MODE;
        state.capabilities.permissionModes = [...(state.capabilities.permissionModes ?? []), full.id];
        state.capabilities.agentPermissionModes = [...(state.capabilities.agentPermissionModes ?? []), {
          ...full, description: "Approve every Antigravity action without asking. Runner isolation still applies.",
        }];
        state.capabilities.elicitation = { ...state.capabilities.elicitation, [full.id]: ["none"] };
        if (this.antigravityFullPermissions) state.config.permissionMode = full.id;
      }
    }
    if (state.config.permissionMode && state.config.permissionMode !== "default") this.antigravityAutoFallback = false;
    this.ev.onAcpSessionState?.(this.antigravityAutoFallback && state.config.permissionMode === "default"
      ? { ...state, antigravityAutoFallback: true } : state);
  }

  private handleUpdate(params: SessionNotification): void {
    if (!this.sessionId && this.establishingSession && isRuntimeStateUpdate(params?.update)) {
      this.pendingSessionStateUpdates.push(params);
      if (this.pendingSessionStateUpdates.length > 32) this.pendingSessionStateUpdates.shift();
      return;
    }
    if (
      this.suppressUpdates &&
      params?.sessionId === this.sessionId &&
      isRuntimeStateUpdate(params?.update)
    ) {
      this.replaySuppressedStateUpdates.push(params);
      if (this.replaySuppressedStateUpdates.length > 64) this.replaySuppressedStateUpdates.shift();
      return;
    }
    if (
      this.disposed ||
      this.suppressUpdates ||
      !this.sessionId ||
      params?.sessionId !== this.sessionId
    ) return; // ignore dying-process, load-replay, pre-session, or foreign-session events
    const u = params?.update;
    if (!u) return;
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        const text = blockText(u.content as ContentBlock);
        if (text) {
          if (this.promptInFlight) this.streamedAgentResponse = true;
          else this.noteProviderTurnUpdate("message");
        }
        this.ev.onEvent({
          kind: "agent_message",
          text,
          ...(typeof u.messageId === "string" && u.messageId ? { messageId: u.messageId } : {}),
        });
        break;
      }
      case "agent_thought_chunk": {
        const text = blockText(u.content as ContentBlock);
        if (text && !this.promptInFlight) this.noteProviderTurnUpdate("thought");
        this.ev.onEvent({
          kind: "agent_thought",
          text,
          ...(typeof u.messageId === "string" && u.messageId ? { messageId: u.messageId } : {}),
        });
        break;
      }
      case "user_message_chunk":
        this.ev.onEvent({ kind: "user_message", text: blockText(u.content as ContentBlock) });
        break;
      case "tool_call": {
        this.handoffQuiet = false;
        const toolCallId = this.transcriptToolCallId(params.sessionId, u.toolCallId ?? "tool");
        const status = u.status ?? "pending";
        if (!this.promptInFlight) this.noteProviderTurnUpdate("tool_call", { id: toolCallId, status });
        this.observeAntigravityCommandUpdate(u);
        if (this.delegatesAntigravityPermissions && !this.promptCancelling && !this.providerTurnCancelling &&
            (this.promptInFlight || this.providerTurnId !== null) &&
            typeof u.toolCallId === "string" && u.toolCallId.length > 0 && u.toolCallId.length <= 256 &&
            (this.antigravityQuestionCalls.has(u.toolCallId) || this.antigravityQuestionCalls.size < 128)) {
          this.antigravityQuestionCalls.set(u.toolCallId, !this.antigravityQuestionCalls.has(u.toolCallId) &&
            "name" in u && u.name === "ask_question" && (status === "pending" || status === "in_progress"));
        }
        this.ev.onEvent({
          kind: "tool_call",
          toolCallId,
          title: u.title ?? "tool",
          toolKind: u.kind,
          status,
          text: toolText(u.content, (text) => this.recordedToolText(text)),
        });
        this.emitDiffs(u.content);
        this.emitTerminalOutputs(u.content);
        break;
      }
      case "tool_call_update": {
        this.handoffQuiet = false;
        const toolCallId = this.transcriptToolCallId(params.sessionId, u.toolCallId ?? "tool");
        if (this.promptInFlight && (u.status === "failed" || u.status === "completed") && this.antigravitySandboxExecutable &&
            this.currentPermissionMode() === ANTIGRAVITY_AUTO_MODE.id &&
            antigravitySandboxSpawnDenied(u.rawOutput, this.antigravitySandboxExecutable)) {
          this.antigravitySandboxDeniedInTurn = true;
        }
        if (!this.promptInFlight) this.noteProviderTurnUpdate("tool_call_update", { id: toolCallId, status: u.status });
        this.observeAntigravityCommandUpdate(u);
        if (this.antigravityQuestionCalls.has(u.toolCallId) &&
            ((u.status != null && u.status !== "pending" && u.status !== "in_progress") ||
              ("name" in u && u.name != null && u.name !== "ask_question"))) {
          this.antigravityQuestionCalls.set(u.toolCallId, false);
        }
        this.ev.onEvent({
          kind: "tool_call_update",
          toolCallId,
          status: u.status ?? "in_progress",
          title: u.title ?? undefined,
          text: toolText(u.content ?? undefined, (text) => this.recordedToolText(text)),
        });
        this.emitDiffs(u.content ?? undefined);
        this.emitTerminalOutputs(u.content ?? undefined);
        break;
      }
      case "plan":
        this.handoffQuiet = false;
        if (!this.promptInFlight) this.noteProviderTurnUpdate("plan");
        this.ev.onEvent({
          kind: "plan",
          entries: (u.entries ?? []).map((e) => ({
            content: e.content,
            status: (e.status as "pending" | "in_progress" | "completed") ?? "pending",
            priority: e.priority as "low" | "medium" | "high" | undefined,
          })),
        });
        break;
      case "plan_update":
      case "plan_removed":
        if (!this.promptInFlight) this.noteProviderTurnUpdate("plan");
        break;
      case "available_commands_update":
        this.commands = this.orchestrator ? [] : normalizeAcpCommands(u.availableCommands);
        this.emitSessionState();
        break;
      case "current_mode_update": {
        const next = typeof u.currentModeId === "string" ? u.currentModeId : "";
        if (!this.modes?.availableModes.some((mode) => mode.id === next)) break;
        if (this.modeBarrier && next !== this.modeBarrier) break;
        if (this.modeBarrier === next) this.modeBarrier = null;
        this.modes = { ...this.modes, currentModeId: next };
        this.emitSessionState();
        break;
      }
      case "config_option_update":
        this.acceptConfigOptionUpdate(u.configOptions);
        break;
      case "usage_update": {
        const usage = normalizeAcpUsage(u);
        if (usage) this.ev.onAcpUsage?.(usage);
        break;
      }
      case "session_info_update": {
        const info = normalizeAcpSessionInfo(u);
        if (info) this.ev.onAcpSessionInfo?.(info);
        break;
      }
    }
  }

  private transcriptToolCallId(sessionId: string, toolCallId: string): string {
    if (this.compatibility?.profile !== "antigravity") return toolCallId;
    // ACP IDs are unique within a conversation. A worktree relaunch or restart can start another
    // conversation in the same Wollipog session, whose tool budget spans both conversations.
    return createHash("sha256").update(JSON.stringify([sessionId, toolCallId])).digest("hex");
  }

  private observeAntigravityCommandUpdate(tool: Record<string, unknown>): void {
    if ((this.managedWorktreeProtections || this.delegatesAntigravityPermissions || this.antigravityWorktreeAutoSelected) &&
        !this.promptCancelling && !this.providerTurnCancelling &&
        (this.promptInFlight || this.providerTurnId !== null)) {
      this.antigravityCommandCorrelation.observe(tool);
    }
  }

  private replayPendingSessionState(sessionId: string): void {
    const pending = this.pendingSessionStateUpdates;
    this.pendingSessionStateUpdates = [];
    for (const update of pending) {
      if (update.sessionId === sessionId) this.handleUpdate(update);
    }
  }

  private replaySuppressedState(sessionId: string): void {
    const pending = this.replaySuppressedStateUpdates;
    this.replaySuppressedStateUpdates = [];
    for (const update of pending) {
      if (update.sessionId === sessionId) this.handleUpdate(update);
    }
  }

  private reportAuthenticated(): void {
    if (this.negotiation?.stable.logout || this.negotiation?.authMethods.length) {
      this.ev.onAuthStatus?.("authenticated");
    }
  }

  private emitDiffs(content: ToolCallContent[] | undefined): void {
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (item.type === "diff" && item.path) {
        this.ev.onEvent({ kind: "file_edit", path: item.path, diff: renderDiff(item) });
      }
    }
  }

  /** Remember what truncated output given to the agent starts with, for {@link recordedToolText}. */
  private noteTerminalOutput({ output, truncated }: TerminalOutputResponse): void {
    if (!truncated) return;
    const end = lostLinkEnd(output);
    const rest = output.slice(0, Math.min(end, 256));
    if (!/\w/u.test(rest)) return;
    const after = rest.length < DISTINCT_REST ? wordAfter(output, end) : "";
    if (this.lostLinkRests.some((lost) => lost.rest === rest && lost.after === after)) return;
    this.lostLinkRests = [...this.lostLinkRests.slice(-31), { rest, after }];
  }

  /** Text of a tool call as it is recorded. Truncated terminal output in it can begin inside a signed link,
   * with nothing left to recognize that by, so what may be the rest of one is left out ("…"). */
  private recordedToolText(text: string): string {
    const lost: Array<{ start: number; end: number }> = [];
    for (const { rest, after } of this.lostLinkRests) {
      for (let at = text.indexOf(rest), next: number; at >= 0; at = text.indexOf(rest, next)) {
        next = at + 1;
        if (rest.length < DISTINCT_REST) {
          const following = wordAfter(text, at + rest.length);
          const other = after ? following && following !== after : /\w/u.test(text[at + rest.length] ?? "");
          if (other || /\w/u.test(text[at - 1] ?? "")) continue;
        }
        const end = at + lostLinkEnd(text.slice(at));
        if (end > at) lost.push({ start: at, end });
        next = Math.max(next, end);
      }
    }
    let recorded = "";
    let read = 0;
    for (const { start, end } of lost.sort((a, b) => a.start - b.start)) {
      if (start >= read) recorded += `${text.slice(read, start)}…`;
      read = Math.max(read, end);
    }
    return recorded + text.slice(read);
  }

  /** This terminal is being released. A link its recorded output stopped in is finished first, from the
   * output that followed, which may show it is signed. When that can't be told, its query is left out. */
  private endTerminalOutput(terminalId: string, last: (TerminalOutputResponse & { cursor: number }) | null): void {
    const recorded = this.terminalEventOutput.get(terminalId);
    this.terminalEventOutput.delete(terminalId);
    if (!recorded || !last) return;
    const { cursor, redactor } = recorded;
    const unseen = terminalOutputLost(cursor, last) ? null
      : (terminalOutputDelta(cursor, last) ?? "").replace(TERMINAL_OUTPUT_TRUNCATED, "");
    let text = redactor.holding ? "…" : "";
    if (unseen !== null) {
      const rest = /^\S*/u.exec(unseen)![0];
      const ended = rest.length < unseen.length || last.exitStatus != null;
      if (redactor.holding) text = redactor.push(rest);
      if (ended) text += redactor.flush();
      else if (redactor.holding) text += "…";
    }
    if (text) this.ev.onEvent({ kind: "command_output", text });
  }

  private emitTerminalOutputs(content: ToolCallContent[] | undefined): void {
    if (!this.sessionId || !Array.isArray(content)) return;
    const embedded = content
      .filter((item): item is Extract<ToolCallContent, { type: "content" }> => item.type === "content")
      .map((item) => blockText(item.content))
      .filter(Boolean)
      .join("\n");
    for (const item of content) {
      if (item.type !== "terminal") continue;
      let snapshot: TerminalOutputResponse & { cursor: number };
      try {
        snapshot = this.terminals.snapshot(this.sessionId, item.terminalId);
      } catch {
        this.terminalEventOutput.delete(item.terminalId);
        continue;
      }
      const previous = this.terminalEventOutput.get(item.terminalId);
      const delta = terminalOutputDelta(previous?.cursor, snapshot);
      if (delta === null) continue;
      const redactor = previous?.redactor ?? new SignedUrlStreamRedactor();
      this.terminalEventOutput.set(item.terminalId, { cursor: snapshot.cursor, redactor });
      const text = redactTerminalOutput(redactor, delta, terminalOutputLost(previous?.cursor, snapshot));
      if (!delta) continue;
      if (embedded.includes(delta) || embedded.includes(snapshot.output)) {
        // Told by the tool call's own text, so what was held back of it is not told again.
        if (redactor.holding) redactor.resume();
        continue;
      }
      for (const chunk of utf8Chunks(text, 64 * 1024)) {
        this.ev.onEvent({ kind: "command_output", text: chunk });
      }
    }
  }

  private handlePermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    this.handoffQuiet = false;
    if (this.disposed || this.orchestrator) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    if ((this.managedWorktreeProtections || this.delegatesAntigravityPermissions) &&
        (!this.sessionId || params?.sessionId !== this.sessionId)) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    // A tool_call notification can trip the runner's local tool guardrail before the next
    // permission RPC arrives in the same prompt. Its cancellation covers that request too.
    if (this.compatibility?.profile === "antigravity" && (this.promptCancelling || this.providerTurnCancelling)) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const trackedProviderTurn = !this.promptInFlight;
    if (trackedProviderTurn && !this.ensureProviderInitiatedTurnStarted()) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const refreshPermissionActivity = () => {
      if (!trackedProviderTurn) return;
      this.providerTurnLastWasMessage = false;
      this.refreshProviderTurnSettleTimer();
    };
    const correlated: AntigravityPermissionCall = this.compatibility?.profile === "antigravity" &&
        params.sessionId === this.sessionId
      ? this.antigravityCommandCorrelation.permission(params.toolCall)
      : { tool: params.toolCall };
    const managedRefusal = this.antigravityManagedWorktreeRefusal(correlated);
    if (managedRefusal) {
      // ACP can end without another message after a rejection. Surface the guard's reason
      // now, outside Agent Log, without failing the turn or offering to retry it (#5290).
      this.ev.onEvent({
        kind: "error", nonFatal: true,
        message: `${managedRefusal} If work stops here, ask the agent to continue with other permitted steps.`,
      });
      const reject = params.options?.find((option) => option.kind === "reject_once");
      refreshPermissionActivity();
      return Promise.resolve({ outcome: reject
        ? { outcome: "selected", optionId: reject.optionId }
        : { outcome: "cancelled" } });
    }
    const full = this.antigravityFullPermissions && this.offersAntigravityFullPermissions();
    const worktreeAuto = !this.delegatesAntigravityPermissions && this.antigravityWorktreeAutoSelected && this.antigravityWorktree &&
      this.sessionCwd === this.antigravityWorktree && this.currentPermissionMode() === "default" &&
      this.promptInFlight && !this.promptCancelling && params.sessionId === this.sessionId &&
      (antigravityWorktreeAgentControlCall(params.toolCall, this.registeredAgentControlServer) ||
        (!correlated.refusal && antigravityWorktreeAutoAllows(this.antigravityWorktree, correlated.tool,
          this.antigravityConversationCwd, this.assignedSkillRead)));
    // Full Control sends provider approvals to campaign policy, which needs containment evidence an
    // MCP call cannot carry. The per-launch Agent Control server the runner registered is exempt:
    // Agent Control authorizes each of its calls for this session server-side. Every other server,
    // including a configured one named "wollipog", stays delegated.
    const ownAgentControl = this.delegatesAntigravityPermissions &&
      antigravityWorktreeAgentControlCall(params.toolCall, this.registeredAgentControlServer);
    if (full || worktreeAuto || ownAgentControl) {
      const allow = params.options?.find((option) => option.kind === "allow_once") ??
        (full ? params.options?.find((option) => option.kind === "allow_always") : undefined);
      if (allow) {
        refreshPermissionActivity();
        return Promise.resolve({ outcome: { outcome: "selected", optionId: allow.optionId } });
      }
    }
    const requestId = `perm_${++this.permCounter}`;
    const options: PermissionOption[] = (params.options ?? []).map((o) => ({
      optionId: o.optionId,
      name: o.name,
      kind: o.kind,
    }));
    const result = new Promise<RequestPermissionResponse>((resolve) => {
      this.permPending.set(requestId, (optionId) =>
        resolve(
          optionId
            ? { outcome: { outcome: "selected", optionId } }
            : { outcome: { outcome: "cancelled" } },
        ),
      );
    });
    refreshPermissionActivity();
    const attestationRoot = this.delegatesAntigravityPermissions ? this.sessionCwd : undefined;
    const context = attestationRoot ? this.attestAntigravityPermission(correlated, attestationRoot, requestId) : undefined;
    this.ev.onEvent({
      kind: "permission_request",
      requestId,
      title: params.toolCall?.title ?? "Permission requested",
      options,
      ...(attestationRoot ? { requestSource: "provider_tool" as const } : {}),
      ...(context ? { context } : {}),
    });
    return result;
  }

  private antigravityManagedWorktreeRefusal({ tool, refusal, priorCommand }: AntigravityPermissionCall): string | null {
    if (!this.managedWorktreeProtections) return null;
    const permissionCommand = antigravityToolRecord(tool) && isAntigravityCommandFrame(tool) ? tool : undefined;
    if (!permissionCommand && !priorCommand) return null;
    const protections = this.managedWorktreeProtections();
    if (!protections.length) return null;
    let inspected = false;
    for (const candidate of [permissionCommand, priorCommand]) {
      if (!candidate || !antigravityToolRecord(candidate.rawInput) || typeof candidate.rawInput.CommandLine !== "string") continue;
      inspected = true;
      const operation = refusal || priorCommand ? undefined :
        antigravityToolOperation({ ...candidate, name: "run_command", kind: candidate.kind ?? "execute" },
          { conversationCwd: this.antigravityConversationCwd });
      const reportedCwd = operation?.kind === "command" ? operation.cwd : undefined;
      const cwd = reportedCwd && isAbsolute(reportedCwd) && !reportedCwd.includes("\0") ? reportedCwd : undefined;
      // Unknown placement can still hit a protected worktree. These roots are used only for a
      // veto. An unrecognized shape can also select a persistent terminal, so keep its cwd guard.
      const directories = cwd ? [cwd] : protections.map(({ worktreePath }) => worktreePath);
      for (const directory of directories) {
        const result = commandTargetsManagedWorktree(candidate.rawInput.CommandLine, directory, protections,
          this.mcpEnvironment, { persistentShell: !cwd });
        if (result) return result;
      }
    }
    return inspected ? null : MANAGED_WORKTREE_UNINSPECTABLE_REFUSAL;
  }

  private attestAntigravityPermission({ tool, cwdFromUpdate, diagnostic, refusal }: AntigravityPermissionCall,
    root: string, requestId: string) {
    const suffix = diagnostic ? ` ${diagnostic}` : "";
    const reportDrop = (reason: string) =>
      this.ev.onStderr(`Antigravity permission ${requestId} lacks containment evidence: ${reason}.${suffix}`);
    if (refusal) {
      reportDrop(refusal);
      return { toolName: "run_command" };
    }
    const context = antigravityPermissionContext(tool, root, reportDrop, this.antigravityConversationCwd);
    const operation = context?.operation;
    if (diagnostic && operation?.kind === "command" && operation.filesystem?.containment) {
      if (cwdFromUpdate) operation.cwdSource = "acp_tool_update";
      const source = cwdFromUpdate ? "matched tool update"
        : operation.cwdSource === "acp_session" ? "conversation's working directory" : "permission frame";
      this.ev.onStderr(`Antigravity permission ${requestId} attested cwd from its ${source}.${suffix}`);
    }
    return context;
  }

  private handleElicitation(params: unknown, reply: (response: CreateElicitationResponse) => void): void {
    this.handoffQuiet = false;
    if (this.disposed || this.transportClosed || this.closingSession || this.promptCancelling ||
        this.providerTurnCancelling || this.establishingSession || this.suppressUpdates ||
        !this.sessionId || !isRecord(params) || params.sessionId !== this.sessionId) {
      reply({ action: "cancel" });
      return;
    }
    const form = normalizeAcpFormElicitation(params);
    if (!form || this.pendingElicitations.size >= 16) {
      this.ev.onEvent({
        kind: "error", nonFatal: true,
        message: "Google Antigravity's question was declined because Wollipog could not display the form.",
      });
      reply({ action: "decline" });
      return;
    }
    const providerTurn = !this.promptInFlight;
    if (providerTurn && !this.ensureProviderInitiatedTurnStarted()) {
      reply({ action: "cancel" });
      return;
    }
    const requestId = `acp-elicitation:${randomUUID()}`;
    // ACP session scope links the form to a specific call. Match the structured provider tool
    // name observed on that call, never the form's text, the rendered title or the last tool seen.
    const toolCallId = params.toolCallId;
    const ownQuestion = typeof toolCallId === "string" && this.antigravityQuestionCalls.get(toolCallId) === true;
    if (ownQuestion) this.antigravityQuestionCalls.set(toolCallId, false);
    this.pendingElicitations.set(requestId, { form, reply });
    if (providerTurn) this.refreshProviderTurnSettleTimer();
    this.ev.onEvent({ kind: "question_request", requestId, questions: form.questions,
      requestSource: ownQuestion ? "provider_question" : "provider_elicitation" });
  }

  private async handleRead(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
    this.assertActiveSession(params.sessionId);
    this.assertOrchestratorClientServiceRefused("filesystem reads");
    return this.runProviderTurnClientRequest(async () => ({
      content: await this.filesystem.read(params.path, params.line ?? undefined, params.limit ?? undefined),
    }));
  }

  private async handleWrite(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
    this.assertActiveSession(params.sessionId);
    this.assertOrchestratorClientServiceRefused("filesystem writes");
    // The runner writes outside the agent's sandbox; a profile that withholds the service (it was
    // never advertised to that agent) refuses any write the agent asks for anyway.
    if (!acpClientFileWritesOffered(this.compatibility)) throw new Error("ACP filesystem writes are not offered to this agent");
    return this.runProviderTurnClientRequest(async () => {
      await this.filesystem.write(params.path, params.content);
      this.ev.onEvent({ kind: "file_edit", path: params.path });
      return {};
    });
  }

  private async handleTerminalCreate(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    this.assertActiveSession(params.sessionId);
    this.assertOrchestratorClientServiceRefused("terminal commands");
    return this.runProviderTurnClientRequest(() => this.terminals.create(params));
  }

  private handleTerminalOutput(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    this.assertActiveSession(params.sessionId);
    this.assertOrchestratorClientServiceRefused("terminal commands");
    return this.runProviderTurnClientRequest(() => {
      const response = this.terminals.output(params.sessionId, params.terminalId);
      this.noteTerminalOutput(response);
      return response;
    });
  }

  private handleTerminalWait(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse> {
    this.assertActiveSession(params.sessionId);
    this.assertOrchestratorClientServiceRefused("terminal commands");
    return this.runProviderTurnClientRequest(() => this.terminals.wait(params.sessionId, params.terminalId));
  }

  private handleTerminalKill(params: KillTerminalRequest): Promise<Record<string, never>> {
    this.assertActiveSession(params.sessionId);
    this.assertOrchestratorClientServiceRefused("terminal commands");
    return this.runProviderTurnClientRequest(() => {
      this.terminals.kill(params.sessionId, params.terminalId);
      return {};
    });
  }

  private handleTerminalRelease(params: ReleaseTerminalRequest): Promise<Record<string, never>> {
    this.assertActiveSession(params.sessionId);
    this.assertOrchestratorClientServiceRefused("terminal commands");
    return this.runProviderTurnClientRequest(() => {
      const last = this.terminalEventOutput.has(params.terminalId)
        ? this.terminals.snapshot(params.sessionId, params.terminalId) : null;
      this.terminals.release(params.sessionId, params.terminalId);
      this.endTerminalOutput(params.terminalId, last);
      return {};
    });
  }

  private assertActiveSession(sessionId: unknown): asserts sessionId is string {
    if (!this.sessionId || sessionId !== this.sessionId) throw new Error("ACP request is not for the active session");
  }

  private assertOrchestratorClientServiceRefused(operation: string): void {
    if (this.orchestrator) throw new Error(`the Orchestrator preset does not allow ACP ${operation}`);
  }
}

function isRuntimeStateUpdate(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.sessionUpdate === "available_commands_update" ||
    value.sessionUpdate === "current_mode_update" ||
    value.sessionUpdate === "config_option_update" ||
    value.sessionUpdate === "usage_update" ||
    value.sessionUpdate === "session_info_update";
}

export function isAgentAuthRequiredError(value: unknown): value is RpcError {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as RpcError).code === -32000 &&
    (value as RpcError).transportFailure !== true
  );
}

/** The message of a thrown Error or JSON-RPC error object. */
function errorMessage(error: unknown): string | undefined {
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" ? message : undefined;
}

function runtimeCapabilities(negotiation: AcpNegotiation): AcpRuntimeCapabilities {
  return {
    logout: negotiation.stable.logout,
    loadSession: negotiation.stable.loadSession,
    sessionList: negotiation.stable.sessionList,
    sessionDelete: negotiation.stable.sessionDelete,
    sessionResume: negotiation.stable.sessionResume,
    sessionClose: negotiation.stable.sessionClose,
  };
}

function blockText(content: ContentBlock | undefined): string {
  if (!content) return "";
  if (content.type === "text" && typeof content.text === "string") return content.text;
  return "";
}

function toolText(content: ToolCallContent[] | undefined, recorded: (text: string) => string): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      if (c.type === "content") return recorded(blockText(c.content));
      if (c.type === "diff") return `edit ${c.path}`;
      if (c.type === "terminal") return "[terminal]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function utf8Chunks(text: string, maxBytes: number): string[] {
  const bytes = Buffer.from(text, "utf8");
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(bytes.length, start + maxBytes);
    while (end < bytes.length && end > start && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    if (end === start) end = Math.min(bytes.length, start + maxBytes);
    chunks.push(bytes.subarray(start, end).toString("utf8"));
    start = end;
  }
  return chunks;
}

/** How long the rest of a link must be to be recognized without the text after it. */
const DISTINCT_REST = 16;

/** The first word after `at`, shortened. */
function wordAfter(text: string, at: number): string {
  return /^\s*(\S{0,16})/u.exec(text.slice(at, at + 64))![1]!;
}

const TERMINAL_OUTPUT_TRUNCATED = "[terminal output truncated]\n";

/** Whether output was dropped between what was read up to `previousCursor` and this snapshot. A buffer
 * that holds exactly the unread bytes lost none of them. */
function terminalOutputLost(
  previousCursor: number | undefined,
  snapshot: Pick<TerminalOutputResponse, "output" | "truncated"> & { cursor: number },
): boolean {
  return snapshot.truncated && snapshot.cursor - (previousCursor ?? 0) > Buffer.byteLength(snapshot.output, "utf8");
}

/** The next piece of one terminal's output without the query of any signed link (#1329). Output that
 * follows a `lost` part can begin inside a link. */
function redactTerminalOutput(redactor: SignedUrlStreamRedactor, delta: string, lost: boolean): string {
  if (lost) redactor.resume();
  if (!delta.startsWith(TERMINAL_OUTPUT_TRUNCATED)) return redactor.push(delta);
  return TERMINAL_OUTPUT_TRUNCATED + redactor.push(delta.slice(TERMINAL_OUTPUT_TRUNCATED.length));
}

export function terminalOutputDelta(
  previousCursor: number | undefined,
  snapshot: Pick<TerminalOutputResponse, "output" | "truncated"> & { cursor: number },
): string | null {
  if (previousCursor !== undefined && snapshot.cursor <= previousCursor) return null;
  if (previousCursor === undefined) {
    return `${snapshot.truncated ? TERMINAL_OUTPUT_TRUNCATED : ""}${snapshot.output}`;
  }
  const current = Buffer.from(snapshot.output, "utf8");
  const newBytes = snapshot.cursor - previousCursor;
  if (newBytes >= current.length) {
    return `${snapshot.truncated ? TERMINAL_OUTPUT_TRUNCATED : ""}${snapshot.output}`;
  }
  let start = Math.max(0, current.length - newBytes);
  while (start < current.length && (current[start]! & 0xc0) === 0x80) start += 1;
  return current.subarray(start).toString("utf8");
}

function renderDiff(item: Extract<ToolCallContent, { type: "diff" }>): string {
  const path = item.path ?? "file";
  const oldText = item.oldText ?? "";
  const newText = item.newText ?? "";
  const minus = oldText
    ? oldText.split("\n").map((l) => `-${l}`).join("\n") + "\n"
    : "";
  const plus = newText.split("\n").map((l) => `+${l}`).join("\n");
  return `--- a/${path}\n+++ b/${path}\n${minus}${plus}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}
