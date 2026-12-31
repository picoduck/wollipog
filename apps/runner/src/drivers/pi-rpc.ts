import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { posix, win32 } from "node:path";
import {
  DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH,
  SignedUrlStreamRedactor,
  redactSignedUrls,
  type AgentQuestion,
  type PromptImage,
  type SessionConfig,
} from "@wollipog/protocol";
import {
  PiRpcOversizedResponseError,
  PiRpcPeer,
  PiRpcRequestTimeoutError,
  PiRpcResponseError,
  PiRpcTransportError,
} from "../pi-rpc-peer.js";
import { runContextCommand } from "../context-command.js";
import { redactPartialToolText } from "../tool-event-redaction.js";
import { piArgsDescribeCall, piToolKind, piToolTitle } from "../external/parse.js";
import {
  commandTargetsManagedWorktree,
  MANAGED_WORKTREE_UNINSPECTABLE_REFUSAL,
} from "../managed-worktree-protection.js";
import {
  PI_AGENT_CONTROL_EXTENSION_SUFFIX,
  PI_AGENT_CONTROL_STATUS_KEY,
  PI_PROJECT_TRUST_DECLINED,
  PI_PROJECT_TRUST_NONCE_ENV,
  PI_PROJECT_TRUST_STATUS_KEY,
  PI_SECURITY_REQUEST_NONCE_ENV,
  PI_SECURITY_REQUEST_PREFIX,
  PI_SECURITY_REQUEST_TITLE,
  PI_SHELL_APPROVAL_ALLOW,
  PI_SUGGESTION_PREFIX,
  PI_SUGGESTION_STATUS_KEY,
  PI_SUGGESTION_TITLE,
} from "../pi-agent-control-extension.js";
import {
  killTree,
  provenProcessTreeExit,
  ProviderProcessLedger,
  spawnAgent,
  terminateDescendantBoundaries,
  type AgentProcess,
} from "../spawn.js";
import type {
  Driver,
  DriverCallbacks,
  DriverOptions,
  DriverSteerInput,
  DriverSteerResult,
  PromptSuggestionAnswer,
  PromptSuggestionRequest,
  PromptSuggestionUsage,
  StopReason,
} from "./driver.js";

type Json = Record<string, unknown>;

interface PendingPiQuestion {
  method: "select" | "confirm" | "input" | "editor";
  questionId: string;
  timer?: NodeJS.Timeout;
}

interface PendingAgentControlBridge {
  nonce: string;
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
}

/** A suggested follow-up the extension was asked for (#5540), until it answers. */
interface PendingPiSuggestion {
  model: string;
  /** The open dialog whose answer cancels the request; absent until the extension sends it. */
  runningDialogId?: string;
  cancelled: boolean;
  resolve(answer: PromptSuggestionAnswer): void;
  reject(error: Error): void;
}

/** Either answered back to the extension over RPC, or decided by the driver itself. */
type PendingPiPermission =
  | { responses: ReadonlyMap<string, Json>; fallback: Json; decide?: undefined }
  | { decide(optionId: string | null): void };

const MAX_PENDING_PI_QUESTIONS = 128;
const PI_AGENT_CONTROL_READY_TIMEOUT_MS = 30_000;
const PI_RELAUNCH_EXIT_TIMEOUT_MS = 10_000;
/** The runner's own limit cancels a suggestion first. This only forgets one the extension never answers. */
const PI_SUGGESTION_ABANDON_MS = 60_000;
const PI_APPROVAL_INPUT_LIMIT = 16_000;
const PI_APPROVAL_INPUT_TRUNCATED = "\n… [truncated by Wollipog]";

function permissionModeRequiresAgentControl(mode: string | undefined): boolean {
  return mode !== undefined && mode !== "bypassPermissions" && mode !== "orchestrator";
}

function object(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** A tool's arguments or output, bounded after any signed link lost its query (#1329). */
function toolText(value: unknown, partial = false): string | undefined {
  const text = boundedText(value, Number.POSITIVE_INFINITY);
  return text === undefined ? undefined : (partial ? redactPartialToolText(text) : redactSignedUrls(text)).slice(0, 16_000);
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value === "string") return value.slice(0, max);
  if (value == null) return undefined;
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return undefined;
  }
}

function boundedApprovalInput(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  if (value.length <= PI_APPROVAL_INPUT_LIMIT) return value;
  return value.slice(0, PI_APPROVAL_INPUT_LIMIT - PI_APPROVAL_INPUT_TRUNCATED.length) +
    PI_APPROVAL_INPUT_TRUNCATED;
}

function contentText(content: unknown, kind: "text" | "thinking"): string {
  if (!Array.isArray(content)) return typeof content === "string" && kind === "text" ? content : "";
  return content.flatMap((block) => {
    const item = object(block);
    if (item?.type !== kind) return [];
    const value = kind === "text" ? item.text : item.thinking;
    return typeof value === "string" ? [value] : [];
  }).join("");
}

function piModelSelection(model: string): { provider: string; modelId: string } | null {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** The JSON the runner's own extension sent under this launch's nonce, or undefined when it is malformed. */
function decodeEnvelope(encoded: string): Json | undefined {
  try {
    const bytes = Buffer.from(encoded, "base64url");
    return encoded && encoded.length <= 64_000 && bytes.toString("base64url") === encoded
      ? object(JSON.parse(bytes.toString("utf8"))) : undefined;
  } catch {
    return undefined;
  }
}

/** Pi's usage under Wollipog's names, or undefined when it holds no number. */
function piUsage(usage: Json | undefined): Omit<PromptSuggestionUsage, "model"> | undefined {
  const number = (value: unknown) => typeof value === "number" ? value : undefined;
  const counts = {
    inputTokens: number(usage?.input),
    outputTokens: number(usage?.output),
    cachedInputTokens: number(usage?.cacheRead),
    cacheCreationInputTokens: number(usage?.cacheWrite),
    costUsd: number(object(usage?.cost)?.total),
  };
  return Object.values(counts).some((value) => value !== undefined) ? counts : undefined;
}

function promptImages(images: PromptImage[]): Json[] {
  return images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
}

function safelyAttributedSessionFile(sourceFile: string | null, targetFile: string, sessionId: string, wsl: boolean): boolean {
  if (sourceFile === targetFile) return false;
  const paths = wsl || process.platform !== "win32" ? posix : win32;
  if (!paths.isAbsolute(targetFile)) return false;
  const fileName = paths.basename(targetFile);
  if (fileName !== `${sessionId}.jsonl` && !fileName.endsWith(`_${sessionId}.jsonl`)) return false;
  // The fork id is minted by this driver and passed through --session-id, so an exact filename is
  // target-owned even when this helper deliberately was not initialized on the copied source.
  if (!sourceFile) return true;
  const sourceParts = sourceFile.split(paths.sep);
  const piRoot = sourceParts.findIndex((part, index) =>
    part === ".pi" && sourceParts[index + 1] === "agent" && sourceParts[index + 2] === "sessions");
  const root = piRoot >= 0
    ? sourceParts.slice(0, piRoot + 3).join(paths.sep) || paths.sep
    : paths.dirname(sourceFile);
  const relative = paths.relative(root, targetFile);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
}

export class PiRpcDriver implements Driver {
  private child: AgentProcess | null = null;
  private peer: PiRpcPeer | null = null;
  private config: SessionConfig;
  private cwd: string;
  private sessionId: string | null = null;
  private sessionFile: string | null = null;
  private completedTurnId: string | null = null;
  private checkpointRefreshDisabled = false;
  private turnId: string | null = null;
  private promptBusy = false;
  private promptAccepted = false;
  private providerSettled = false;
  private settling = false;
  private disposed = false;
  private exitReported = false;
  private cancelled = false;
  private turnResolve: ((reason: StopReason) => void) | null = null;
  private turnStop: StopReason = "end_turn";
  private currentMessageId: string | null = null;
  private currentTextStreamed = false;
  private currentThinkingStreamed = false;
  private streamedAgentResponse = false;
  private messageSeq = 0;
  /** This turn's tool calls by id, as last stated. A call Pi has not named yet has an empty name and
   * keeps its arguments, so the event that names it can still title it. */
  /** A signed link in streamed arguments can be cut anywhere, so each call's stream keeps its place (#1329). */
  private readonly toolInputStreams = new Map<string, SignedUrlStreamRedactor>();
  private readonly toolCalls = new Map<string, { name: string; title: string; status: string; unnamedArgs?: Json }>();
  private readonly pendingQuestions = new Map<string, PendingPiQuestion>();
  private readonly pendingPermissions = new Map<string, PendingPiPermission>();
  private readonly forkedSessionFiles = new Map<string, string>();
  /** The extension's open offer to suggest a follow-up to the run that settled last. */
  private suggestionOffer: { dialogId: string; model: string } | null = null;
  private readonly suggestions = new Map<string, PendingPiSuggestion>();
  /** Every process this instance starts; its owner is each spawn's descendantOwner. */
  private readonly processes: ProviderProcessLedger;
  private agentControlBridge: PendingAgentControlBridge | null = null;
  /** Minted per launch that lets Pi dispatch project_trust; null for --approve/--no-approve. */
  private projectTrustNonce: string | null = null;
  /** The current launch's validated project-trust report; null until one arrives. */
  private projectTrustStatus: string | null = null;
  private readonly retiredChildren = new WeakSet<AgentProcess>();

  constructor(
    private readonly opts: DriverOptions,
    private readonly cb: DriverCallbacks,
    private readonly spawn: typeof spawnAgent = spawnAgent,
    private readonly kill: typeof killTree = killTree,
  ) {
    this.processes = new ProviderProcessLedger({ cgroup: opts.reviewWriterCgroup, processOwnership: opts.processOwnership });
    this.config = opts.config;
    this.cwd = opts.cwd;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  agentSessionId(): string | null {
    return this.sessionId;
  }

  agentTurnId(): string | null {
    return this.completedTurnId;
  }

  activeSteeringTurnId(): string | null {
    return this.promptBusy ? this.turnId : null;
  }

  async initialize(): Promise<void> {
    if (this.disposed) throw new Error("session disposed before Pi launch");
    this.exitReported = false;
    const bridgeNonce = this.opts.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE;
    const trustBridgeReady = !!bridgeNonce && !!this.opts.env[PI_SECURITY_REQUEST_NONCE_ENV];
    const configuredMode = this.config.permissionMode;
    if (!trustBridgeReady && permissionModeRequiresAgentControl(configuredMode)) {
      throw new Error(`Pi permission mode ${JSON.stringify(configuredMode || "default")} requires the verified Agent Control bridge`);
    }
    if (!trustBridgeReady && this.pinnedWorktreeProtections().length) {
      throw new Error(
        "Pi requires the verified Agent Control bridge to protect a pinned managed worktree. " +
        "Use a runner and Pi installation that support Agent Control in this execution context.",
      );
    }
    // Unverified bridges and strict Orchestrators must never load repository-controlled Pi code.
    // Verified ordinary sessions let Pi dispatch project_trust, which the runner extension always
    // declines: Pi resolves trust before RPC mode reads stdin, so no client UI can answer it.
    const asksForProjectTrust = trustBridgeReady && this.config.permissionMode !== "orchestrator";
    await this.launch(asksForProjectTrust ? [] : ["--no-approve"], this.opts.resumeId);
    if (asksForProjectTrust && this.projectTrustStatus === PI_PROJECT_TRUST_DECLINED) {
      // The declined process has done nothing that writes its session: not even the model and
      // thinking selection below, which Pi records as session entries.
      const decision = await this.askProjectTrust();
      if (this.disposed || !this.peer) throw new Error("Pi exited while its project-trust decision was pending");
      if (decision === "trust") {
        // A new session has no file until its first message, so the relaunch claims the same id
        // with --session-id; a resumed one reopens its file.
        const sessionId = this.sessionId!;
        await this.retireProcess();
        await this.launch(["--approve"], this.opts.resumeId ? sessionId : undefined, this.opts.resumeId ? undefined : sessionId);
      }
    }
    await this.applyConfig(this.config);
  }

  private async launch(trustArgs: string[], resumeId?: string, newSessionId?: string): Promise<void> {
    this.projectTrustStatus = null;
    this.projectTrustNonce = trustArgs.length ? null : randomBytes(24).toString("base64url");
    this.sessionId = null;
    this.sessionFile = null;
    const bridgeNonce = this.opts.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE;
    let bridgeReady: Promise<void> | undefined;
    if (bridgeNonce) {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      this.agentControlBridge = { nonce: bridgeNonce, promise, resolve, reject };
      bridgeReady = promise;
      void promise.catch(() => {});
    }
    const args = [
      ...this.opts.args,
      "--mode", "rpc",
      ...trustArgs,
      ...(resumeId ? ["--session", resumeId] : []),
      ...(newSessionId ? ["--session-id", newSessionId] : []),
    ];
    this.processes.assertOpen();
    const child = this.processes.launch(this.spawn, {
      command: this.opts.command,
      args,
      cwd: this.cwd,
      env: this.projectTrustNonce
        ? { ...this.opts.env, [PI_PROJECT_TRUST_NONCE_ENV]: this.projectTrustNonce }
        : this.opts.env,
      context: this.opts.context,
      isolation: this.opts.isolation,
      containerAgentLaunch: true,
      cloudAgentLaunch: true,
      descendantOwner: this.processes.owner,
      descendantMarker: this.opts.descendantMarker,
    });
    this.child = child;
    const peer = new PiRpcPeer(
      child.stdin,
      child.stdout,
      (event) => this.onRpcEvent(event),
      (error) => {
        if (this.disposed || this.retiredChildren.has(child)) return;
        this.cb.onStderr(`Pi RPC transport: ${error.message}`);
        if (this.child === child) this.kill(child);
        this.reportExit(null);
      },
    );
    this.peer = peer;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const text = String(chunk).trim();
      if (text && !this.disposed) this.cb.onStderr(text);
    });
    let finished = false;
    const finish = (code: number | null, detail?: Error) => {
      if (finished) return;
      finished = true;
      if (this.peer === peer) this.peer = null;
      if (this.child === child) this.child = null;
      peer.dispose(detail?.message ?? "Pi exited");
      if (this.retiredChildren.has(child)) return;
      this.dismissQuestions("provider_resolved");
      this.abandonSuggestions();
      this.rejectAgentControlBridge(detail ?? new Error("Pi exited before Agent Control became ready"));
      this.reportExit(code);
      this.settleTurn(this.cancelled ? "cancelled" : "refusal");
    };
    child.on("error", (error: Error) => finish(null, error));
    child.on("close", (code) => finish(code));

    const state = await peer.request<Json>({ type: "get_state" });
    this.applyState(object(state.data));
    if (!this.sessionId) throw new Error("Pi RPC did not establish a persistent session id");
    const expectedSessionId = resumeId ?? newSessionId;
    if (expectedSessionId && this.sessionId !== expectedSessionId) {
      throw new Error(`Pi resumed session ${this.sessionId} instead of ${expectedSessionId}`);
    }
    if (this.agentControlBridge) {
      const timer = setTimeout(() => this.rejectAgentControlBridge(
        new Error("Pi Agent Control extension did not become ready"),
      ), PI_AGENT_CONTROL_READY_TIMEOUT_MS);
      timer.unref?.();
      this.agentControlBridge.timer = timer;
    }
    await bridgeReady;
  }

  /** Present the declined project trust as a durable security approval. Only an explicit Trust
   * resolves "trust"; Skip, a dismissal, an exited provider, or disposal all resolve "skip". */
  private askProjectTrust(): Promise<"trust" | "skip"> {
    const requestId = `pi-project-trust-${randomUUID()}`;
    return new Promise((resolve) => {
      this.pendingPermissions.set(requestId, {
        decide: (optionId) => resolve(optionId === "trust" ? "trust" : "skip"),
      });
      this.cb.onEvent({
        kind: "permission_request",
        requestId,
        title: "Trust Pi Project Resources?",
        options: [
          { optionId: "trust", name: "Trust This Project", kind: "allow_always" },
          { optionId: "skip", name: "Skip Project Resources", kind: "reject_always" },
        ],
        context: { toolName: "pi.project_trust", input: this.cwd.slice(0, 4096) },
      });
    });
  }

  /** Stop the declined process before the trusted relaunch, so two Pi processes never hold the same
   * session. Its exit is expected and is not reported as the provider's exit. */
  private async retireProcess(): Promise<void> {
    const child = this.child;
    if (!child) throw new Error("Pi exited before its trusted relaunch");
    this.retiredChildren.add(child);
    const closed = child.closeObserved || child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve(true)
      : new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), PI_RELAUNCH_EXIT_TIMEOUT_MS);
          timer.unref?.();
          child.once("close", () => { clearTimeout(timer); resolve(true); });
        });
    this.peer?.dispose("Pi relaunching with project trust");
    this.peer = null;
    this.child = null;
    this.kill(child);
    // Where the launch has a POSIX boundary, require proof that its whole tree (including the Agent
    // Control child) is gone; elsewhere the provider's own close is the strongest available signal.
    const exited = await closed && (!child.posixBoundary || await provenProcessTreeExit(child));
    if (!exited) throw new Error("the declined Pi process did not exit before its trusted relaunch");
    if (this.disposed) throw new Error("session disposed before the trusted Pi relaunch");
  }

  async newSession(cwd: string): Promise<string> {
    if (cwd !== this.cwd) throw new Error("Pi RPC working directory changed after launch");
    if (!this.peer || !this.sessionId) throw new Error("Pi RPC session is not ready");
    this.cb.onSessionEstablished?.(this.sessionId);
    return this.sessionId;
  }

  /** Pi's --fork startup option clones the active branch into the process cwd without replacing
   * the source RPC process. Wollipog deliberately exposes only the latest completed checkpoint:
   * the public RPC can clone its current leaf, but cannot fork "at" an arbitrary historical entry. */
  async forkSession(
    lastTurnId: string,
    cwd: string,
    options: { isolation?: DriverOptions["isolation"]; descendantMarker?: string } = {},
  ): Promise<string> {
    const peer = this.peer;
    const sourceSessionId = this.sessionId ?? this.opts.resumeId;
    if (!sourceSessionId || this.disposed) throw new PiRpcTransportError("Pi RPC has no resumable source session");
    if (this.promptBusy) throw new Error("Pi cannot clone while a turn is running");
    if (peer) {
      if (this.completedTurnId !== lastTurnId) {
        throw new Error("Pi can clone only its latest completed conversation checkpoint");
      }
      const sourceEntries = object((await peer.request<Json>(
        { type: "get_entries", since: lastTurnId },
        5_000,
        { discardOversizedResponse: true },
      )).data);
      if (string(sourceEntries?.leafId) !== lastTurnId) {
        throw new Error("Pi can clone only its latest completed conversation checkpoint");
      }
    }

    const expectedForkSessionId = randomUUID();
    this.processes.assertOpen();
    const child = this.processes.launch(this.spawn, {
      command: this.opts.command,
      args: [
        ...this.opts.args,
        "--mode", "rpc",
        "--no-approve",
        "--fork", sourceSessionId,
        "--session-id", expectedForkSessionId,
      ],
      cwd,
      env: this.opts.env,
      context: this.opts.context,
      isolation: options.isolation ?? this.opts.isolation,
      containerAgentLaunch: true,
      cloudAgentLaunch: true,
      descendantOwner: this.processes.owner,
      descendantMarker: options.descendantMarker ?? this.opts.descendantMarker,
    });
    const forkPeer = new PiRpcPeer(child.stdin, child.stdout, () => {}, () => {
      if (child.exitCode == null) this.kill(child);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const text = String(chunk).trim();
      if (text && !this.disposed) this.cb.onStderr(`Pi fork: ${text}`);
    });
    const close = (detail: string) => forkPeer.dispose(detail);
    child.on("error", (error: Error) => close(error.message));
    child.on("close", () => close("Pi fork helper exited"));
    try {
      const state = object((await forkPeer.request<Json>({ type: "get_state" })).data);
      const forkedSessionId = string(state?.sessionId);
      const sessionFile = string(state?.sessionFile);
      const fileIsTargetOwned = !!forkedSessionId && forkedSessionId !== sourceSessionId && !!sessionFile && safelyAttributedSessionFile(
        this.sessionFile, sessionFile, forkedSessionId, this.opts.context.kind === "wsl",
      );
      if (fileIsTargetOwned) this.forkedSessionFiles.set(expectedForkSessionId, sessionFile!);
      if (forkedSessionId !== expectedForkSessionId || forkedSessionId === sourceSessionId) {
        throw new Error("Pi did not establish an independent fork session");
      }
      const paths = this.opts.context.kind === "wsl" || process.platform !== "win32" ? posix : win32;
      const fileName = paths.basename(sessionFile ?? "");
      if (!fileIsTargetOwned || !sessionFile ||
          (fileName !== `${forkedSessionId}.jsonl` && !fileName.endsWith(`_${forkedSessionId}.jsonl`))) {
        throw new Error("Pi fork did not report a safely attributable session file");
      }
      const forkedEntries = object((await forkPeer.request<Json>(
        { type: "get_entries", since: lastTurnId },
        5_000,
        { discardOversizedResponse: true },
      )).data);
      if (string(forkedEntries?.leafId) !== lastTurnId) {
        throw new Error("Pi fork did not preserve the requested completed checkpoint");
      }
      return forkedSessionId;
    } catch (error) {
      try {
        await this.archiveSession(expectedForkSessionId);
      } catch (cleanupError) {
        this.cb.onStderr(`Pi fork cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
      throw error;
    } finally {
      forkPeer.dispose("Pi fork helper complete");
      this.kill(child);
    }
  }

  /** Roll back only a session file minted by this driver instance. Isolated forks live in the
   * target's hashed provider-state partition, which the manager removes atomically instead. */
  async archiveSession(sessionId: string): Promise<void> {
    const sessionFile = this.forkedSessionFiles.get(sessionId);
    if (!sessionFile) return;
    this.forkedSessionFiles.delete(sessionId);
    const backend = this.opts.isolation?.backend;
    if (backend === "bwrap" || backend === "wsl-bwrap") return;
    if (this.opts.context.kind === "wsl") {
      await runContextCommand(this.opts.context, "rm", ["-f", "--", sessionFile], {
        cwd: "/",
        timeoutMs: 5_000,
      });
      return;
    }
    if (backend === "container" || backend === "cloud") return;
    await rm(sessionFile, { force: true });
  }

  async prompt(text: string, images: PromptImage[] = [], slashCommand?: string): Promise<StopReason> {
    const peer = this.peer;
    if (!peer || this.disposed) throw new PiRpcTransportError("Pi RPC is not running");
    if (this.promptBusy) return "refusal";
    this.promptBusy = true;
    this.promptAccepted = false;
    this.providerSettled = false;
    this.settling = false;
    this.cancelled = false;
    this.turnStop = "end_turn";
    this.turnId = `pi-${randomUUID()}`;
    this.cb.onSteeringTurnChanged?.();
    this.toolCalls.clear();
    this.toolInputStreams.clear();
    this.streamedAgentResponse = false;
    // The extension closes its own offer once this run starts.
    this.suggestionOffer = null;
    const message = slashCommand ? `/${slashCommand}${text ? ` ${text}` : ""}`.trim() : text;

    return new Promise<StopReason>((resolve, reject) => {
      this.turnResolve = resolve;
      peer.request<Json>({ type: "prompt", message, ...(images.length ? { images: promptImages(images) } : {}) })
        .then(() => {
          if (!this.turnResolve) return;
          this.promptAccepted = true;
          this.cb.onPromptAccepted?.();
          if (this.providerSettled) void this.finishSettledTurn();
        })
        .catch((error) => {
          if (!this.turnResolve) return;
          if (error instanceof PiRpcResponseError) {
            this.cb.onEvent({ kind: "error", message: `Pi rejected the prompt: ${error.message}` });
            this.settleTurn("refusal");
          } else {
            // A transport failure after stdin.write may have delivered the prompt. Let process
            // exit remove the active session so the manager records uncertainty and never replays.
            if (this.child) this.kill(this.child);
            this.reportExit(null);
            reject(error);
            this.turnResolve = null;
            this.promptBusy = false;
            this.promptAccepted = false;
            this.providerSettled = false;
            this.settling = false;
            this.turnId = null;
            this.cb.onSteeringTurnChanged?.();
          }
        });
    });
  }

  async steer({ text, images = [], deadlineAt }: DriverSteerInput): Promise<DriverSteerResult> {
    const peer = this.peer;
    const expectedTurnId = this.turnId;
    if (!peer || !this.promptBusy || !expectedTurnId) {
      return { outcome: "no_active_turn", reason: "Pi has no active run to steer" };
    }
    if (!text && !images.length) return { outcome: "rejected", reason: "steering input is empty" };
    const remaining = deadlineAt - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      return { outcome: "rejected", reason: "steering submission deadline expired before provider delivery" };
    }
    try {
      await peer.request<Json>({
        type: "steer",
        message: text,
        ...(images.length ? { images: promptImages(images) } : {}),
      }, remaining);
      // Pi acknowledged the steer, so it may already hold the text even though the run settled
      // underneath the request. A definite stale_turn would let the runner re-queue the message as
      // an ordinary prompt and deliver it twice; the only pre-write stale case is the synchronous
      // check above, which returns before anything reaches Pi.
      if (this.turnId !== expectedTurnId || !this.promptBusy) {
        return { outcome: "uncertain", reason: "Pi acknowledged steering after its run had settled" };
      }
      return { outcome: "accepted", providerTurnId: expectedTurnId };
    } catch (error) {
      if (error instanceof PiRpcResponseError) return { outcome: "rejected", reason: error.message };
      return { outcome: "uncertain", reason: (error as Error).message };
    }
  }

  async setConfig(config: SessionConfig): Promise<void> {
    const bridgeReady = !!this.opts.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE &&
      !!this.opts.env[PI_SECURITY_REQUEST_NONCE_ENV];
    if (!bridgeReady && permissionModeRequiresAgentControl(config.permissionMode)) {
      throw new Error(`Pi permission mode ${JSON.stringify(config.permissionMode || "default")} requires the verified Agent Control bridge`);
    }
    this.config = config;
    if (this.peer) await this.applyConfig(config);
  }

  cancel(): void {
    this.cancelled = true;
    if (!this.peer || !this.promptBusy) return;
    void this.peer.request<Json>({ type: "abort" }).catch(() => {});
  }

  resolvePermission(requestId: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || !this.peer) return false;
    this.pendingPermissions.delete(requestId);
    if (pending.decide) {
      pending.decide(optionId);
      return true;
    }
    const response = optionId == null ? pending.fallback : pending.responses.get(optionId) ?? pending.fallback;
    return this.peer.send({ type: "extension_ui_response", id: requestId, ...response });
  }

  answerQuestion(
    requestId: string,
    answers: Record<string, string | string[]>,
    action: "submit" | "dismiss" = Object.keys(answers).length ? "submit" : "dismiss",
  ): boolean {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending || !this.peer) return false;
    const answer = answers[pending.questionId];
    if (action !== "dismiss" && pending.method === "confirm" && answer !== "Yes" && answer !== "No") return false;
    this.pendingQuestions.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    const value = Array.isArray(answer) ? answer[0] : answer;
    const response: Json = action === "dismiss" || value == null
      ? { type: "extension_ui_response", id: requestId, cancelled: true }
      : pending.method === "confirm"
        ? { type: "extension_ui_response", id: requestId, confirmed: value === "Yes" }
        : { type: "extension_ui_response", id: requestId, value };
    return this.peer.send(response);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelled = true;
    this.dismissQuestions("replaced");
    this.abandonSuggestions();
    this.settleTurn("cancelled");
    this.rejectAgentControlBridge(new Error("Pi driver disposed before Agent Control became ready"));
    this.peer?.dispose("Pi driver disposed");
    this.peer = null;
    if (this.child) this.kill(this.child);
    this.child = null;
    terminateDescendantBoundaries(this.processes.owner);
  }

  proveProcessTreeExit(options: { terminate: boolean }): Promise<boolean> {
    return this.processes.prove(options);
  }

  private async applyConfig(config: SessionConfig): Promise<void> {
    const peer = this.peer;
    if (!peer) return;
    if (config.model && config.model !== "default") {
      const selection = piModelSelection(config.model);
      if (!selection) throw new Error(`Pi model ${config.model} is missing its provider prefix`);
      const response = await peer.request<Json>({ type: "set_model", ...selection });
      const model = object(response.data);
      if (string(model?.provider) && string(model?.id)) {
        this.cb.onModelResolved?.(`${model!.provider}/${model!.id}`);
      } else {
        this.cb.onModelResolved?.(config.model);
      }
    }
    if (config.effort) await peer.request({ type: "set_thinking_level", level: config.effort });
  }

  private applyState(state: Json | undefined): void {
    const id = string(state?.sessionId);
    if (id) this.sessionId = id;
    const sessionFile = string(state?.sessionFile);
    if (sessionFile) this.sessionFile = sessionFile;
    const model = object(state?.model);
    const provider = string(model?.provider);
    const modelId = string(model?.id);
    if (provider && modelId) this.cb.onModelResolved?.(`${provider}/${modelId}`);
  }

  private onRpcEvent(event: Json): void {
    switch (event.type) {
      case "agent_start":
        return;
      case "agent_settled":
        this.providerSettled = true;
        if (this.promptAccepted) void this.finishSettledTurn();
        return;
      case "message_start":
        this.currentMessageId = `pi-message-${++this.messageSeq}`;
        this.currentTextStreamed = false;
        this.currentThinkingStreamed = false;
        return;
      case "message_update":
        this.onMessageUpdate(object(event.assistantMessageEvent));
        return;
      case "message_end":
        this.onMessageEnd(object(event.message));
        return;
      case "tool_execution_start":
        this.onToolStart(event);
        return;
      case "tool_execution_update":
        this.onToolUpdate(event, false);
        return;
      case "tool_execution_end":
        this.onToolUpdate(event, true);
        return;
      case "extension_ui_request":
        if (this.acceptAgentControlReady(event)) return;
        if (this.acceptProjectTrustStatus(event)) return;
        if (this.onSecurityApprovalRequest(event)) return;
        if (this.onSuggestionEvent(event)) return;
        this.onExtensionUiRequest(event);
        return;
      case "extension_error":
        if (event.extensionPath === this.agentControlExtensionPath()) {
          this.rejectAgentControlBridge(new Error("Pi Agent Control extension failed during startup"));
        }
        return;
      case "compaction_end": {
        const result = object(event.result);
        this.emitUsage(object(result?.usage));
        return;
      }
      default:
        return;
    }
  }

  private acceptAgentControlReady(event: Json): boolean {
    const pending = this.agentControlBridge;
    if (!pending || event.method !== "setStatus" || event.statusKey !== PI_AGENT_CONTROL_STATUS_KEY ||
        event.statusText !== pending.nonce) return false;
    if (pending.timer) clearTimeout(pending.timer);
    this.agentControlBridge = null;
    pending.resolve();
    return true;
  }

  private rejectAgentControlBridge(error: Error): void {
    const pending = this.agentControlBridge;
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.agentControlBridge = null;
    pending.reject(error);
  }

  /** Accept only the first report bound to this launch's nonce. A decline counts only for this
   * session's working directory; any other report, a second one, or none at all never asks the
   * user, which leaves project resources skipped. */
  private acceptProjectTrustStatus(event: Json): boolean {
    if (event.method !== "setStatus" || event.statusKey !== PI_PROJECT_TRUST_STATUS_KEY) return false;
    const nonce = this.projectTrustNonce;
    const text = typeof event.statusText === "string" ? event.statusText : "";
    if (!nonce || this.projectTrustStatus !== null) {
      this.projectTrustStatus = "replayed";
      return true;
    }
    const [eventNonce, state, encodedCwd, ...rest] = text.split(".");
    let cwd: string | undefined;
    try {
      if (encodedCwd !== undefined && Buffer.from(encodedCwd, "base64url").toString("base64url") === encodedCwd) {
        cwd = Buffer.from(encodedCwd, "base64url").toString("utf8");
      }
    } catch {
      cwd = undefined;
    }
    this.projectTrustStatus = eventNonce === nonce && !rest.length && cwd !== undefined &&
        (state !== PI_PROJECT_TRUST_DECLINED || this.isSessionCwd(cwd))
      ? state ?? "invalid"
      : "invalid";
    return true;
  }

  /** Pi reports the realpath of its working directory; the driver may hold the unresolved one. */
  private isSessionCwd(cwd: string): boolean {
    if (cwd === this.cwd) return true;
    if (this.opts.context.kind !== "native") return false;
    try {
      return cwd === realpathSync(this.cwd);
    } catch {
      return false;
    }
  }

  private agentControlExtensionPath(): string | undefined {
    for (let index = this.opts.args.length - 2; index >= 0; index--) {
      if ((this.opts.args[index] === "--extension" || this.opts.args[index] === "-e") &&
          this.opts.args[index + 1]?.endsWith(PI_AGENT_CONTROL_EXTENSION_SUFFIX)) {
        return this.opts.args[index + 1];
      }
    }
    return undefined;
  }

  private onMessageUpdate(update: Json | undefined): void {
    if (!update) return;
    const messageId = this.currentMessageId ?? `pi-message-${++this.messageSeq}`;
    this.currentMessageId = messageId;
    if (update.type === "text_delta" && typeof update.delta === "string" && update.delta) {
      this.currentTextStreamed = true;
      this.streamedAgentResponse = true;
      this.cb.onEvent({ kind: "agent_message", text: update.delta, messageId });
    } else if (update.type === "thinking_delta" && typeof update.delta === "string" && update.delta) {
      this.currentThinkingStreamed = true;
      this.cb.onEvent({ kind: "agent_thought", text: update.delta, messageId });
    } else if (update.type === "toolcall_start") {
      const id = string(update.id);
      if (!id) return;
      const name = string(update.toolName) ?? "";
      const known = this.toolCalls.get(id);
      // A call its execution start already stated has the fuller title; only a missing name is news.
      if (known && (known.name || !name)) return;
      this.stateToolCall(id, name, known?.unnamedArgs ?? {}, known?.status ?? "pending");
    } else if (update.type === "toolcall_delta") {
      const id = string(update.id) ?? string(object(update.toolCall)?.id);
      if (id && typeof update.delta === "string") {
        const redactor = this.toolInputStreams.get(id) ?? new SignedUrlStreamRedactor();
        this.toolInputStreams.set(id, redactor);
        this.cb.onEvent({ kind: "tool_call_update", toolCallId: id, status: "pending", text: redactor.push(update.delta).slice(0, 16_000) });
      }
    }
  }

  private onMessageEnd(message: Json | undefined): void {
    if (!message) return;
    const messageId = this.currentMessageId ?? `pi-message-${++this.messageSeq}`;
    if (message.role === "assistant") {
      const thought = contentText(message.content, "thinking");
      const text = contentText(message.content, "text");
      if (thought && !this.currentThinkingStreamed) {
        this.cb.onEvent({ kind: "agent_thought", text: thought, final: true, messageId });
      }
      if (text && !this.currentTextStreamed) {
        this.streamedAgentResponse = true;
        this.cb.onEvent({ kind: "agent_message", text, final: true, messageId });
      }
    }
    this.emitUsage(object(message.usage), string(message.model));
    if (message.stopReason === "length") this.turnStop = "max_tokens";
    else if (message.stopReason === "error") this.turnStop = "refusal";
    else if (message.stopReason === "aborted") this.turnStop = "cancelled";
    this.currentMessageId = null;
    this.currentTextStreamed = false;
    this.currentThinkingStreamed = false;
  }

  /** Only a tool_call carries a kind, so a call first seen without its name is stated again once a
   * later event names it; clients fold both statements into one row. */
  private stateToolCall(id: string, name: string, args: Json, status: string, text?: string): void {
    const title = piToolTitle(name || "Pi Tool", args);
    this.toolCalls.set(id, { name, title, status, ...(name ? {} : { unnamedArgs: args }) });
    this.cb.onEvent({
      kind: "tool_call", toolCallId: id, title, toolKind: piToolKind(name), status, ...(text === undefined ? {} : { text }),
    });
  }

  private onToolStart(event: Json): void {
    const id = string(event.toolCallId);
    if (!id) return;
    const known = this.toolCalls.get(id);
    const name = string(event.toolName) ?? known?.name ?? "";
    const given = object(event.args) ?? {};
    // Arguments that name no command or path never replace ones that did.
    const describes = piArgsDescribeCall(given);
    const args = describes ? given : known?.unnamedArgs ?? given;
    this.toolInputStreams.delete(id);
    const text = toolText(event.args);
    if (!known || (name && !known.name)) {
      this.stateToolCall(id, name, args, "in_progress", text);
      return;
    }
    if (describes) known.title = piToolTitle(name || "Pi Tool", args);
    if (!name) known.unnamedArgs = args;
    known.status = "in_progress";
    this.cb.onEvent({ kind: "tool_call_update", toolCallId: id, title: known.title, status: known.status, text });
  }

  private onToolUpdate(event: Json, terminal: boolean): void {
    const id = string(event.toolCallId);
    if (!id) return;
    const result = event.result ?? event.partialResult;
    const error = event.isError === true || object(result)?.isError === true;
    const status = terminal ? error ? "failed" : "completed" : "in_progress";
    const known = this.toolCalls.get(id);
    if (known) known.status = status;
    this.cb.onEvent({ kind: "tool_call_update", toolCallId: id, status, text: toolText(result, !terminal) });
    if (terminal) this.emitUsage(object(object(result)?.usage));
  }

  private emitUsage(usage: Json | undefined, model?: string): void {
    if (!usage) return;
    const counts = piUsage(usage);
    if (counts) this.cb.onEvent({ kind: "token_usage", ...counts, model });
  }

  private onExtensionUiRequest(event: Json): void {
    const requestId = string(event.id);
    const method = event.method;
    if (!requestId || !["select", "confirm", "input", "editor"].includes(String(method))) {
      if (method === "notify" && typeof event.message === "string") {
        this.cb.onEvent(event.notifyType === "error"
          ? { kind: "error", message: event.message.slice(0, 4000) }
          : { kind: "stderr", text: event.message.slice(0, 4000) });
      } else if (method === "setTitle" && typeof event.title === "string") {
        this.cb.onAcpSessionInfo?.({ title: event.title.slice(0, 200) });
      }
      return;
    }
    const typedMethod = method as PendingPiQuestion["method"];
    if (this.pendingQuestions.has(requestId) || this.pendingPermissions.has(requestId) ||
        this.pendingQuestions.size + this.pendingPermissions.size >= MAX_PENDING_PI_QUESTIONS) {
      this.peer?.send({ type: "extension_ui_response", id: requestId, cancelled: true });
      return;
    }
    const title = string(event.title) ?? "Pi Extension Request";
    const questionId = `${requestId}:value`;
    const question: AgentQuestion = typedMethod === "select"
      ? {
          id: questionId,
          header: "Pi Extension",
          question: title,
          options: Array.isArray(event.options)
            ? event.options.filter((option): option is string => typeof option === "string").slice(0, 100).map((label) => ({ label }))
            : [],
        }
      : typedMethod === "confirm"
        ? {
            id: questionId,
            header: "Pi Extension",
            question: title,
            context: boundedText(event.message, 4000),
            options: [{ label: "Yes" }, { label: "No" }],
            customAnswerError: "cannot be delivered because the provider requires a boolean confirmation",
          }
        : {
            id: questionId,
            header: typedMethod === "editor" ? "Pi Extension Editor" : "Pi Extension Input",
            question: title,
            context: boundedText(typedMethod === "editor" ? event.prefill : event.placeholder, 4000),
            options: [],
            allowOther: true,
            maxLength: DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH,
          };
    const pending: PendingPiQuestion = { method: typedMethod, questionId };
    const timeout = typeof event.timeout === "number" && event.timeout > 0 ? Math.min(event.timeout, 2_147_483_647) : undefined;
    if (timeout) {
      pending.timer = setTimeout(() => {
        if (!this.pendingQuestions.delete(requestId)) return;
        this.cb.onEvent({ kind: "question_resolved", requestId, answered: false, resolutionReason: "provider_resolved" });
      }, timeout);
      pending.timer.unref?.();
    }
    this.pendingQuestions.set(requestId, pending);
    this.cb.onEvent({ kind: "question_request", requestId, questions: [question] });
  }

  /** Recognize only the nonce-bound runner extension envelope. Project/user extension dialogs
   * remain ordinary questions even when they happen to use similar copy. */
  private onSecurityApprovalRequest(event: Json): boolean {
    const nonce = this.opts.env[PI_SECURITY_REQUEST_NONCE_ENV];
    const marker = nonce ? `${PI_SECURITY_REQUEST_PREFIX}${nonce}.` : "";
    const confirmEnvelope = event.method === "confirm" && event.title === PI_SECURITY_REQUEST_TITLE &&
      typeof event.message === "string" ? event.message : "";
    const titlePrefix = `${PI_SECURITY_REQUEST_TITLE}\n`;
    const shellRequest = event.method === "input";
    const titleEnvelope = (event.method === "select" || shellRequest) && typeof event.title === "string" &&
      event.title.startsWith(titlePrefix) ? event.title.slice(titlePrefix.length) : "";
    const envelope = confirmEnvelope || titleEnvelope;
    if (!marker || !envelope.startsWith(marker)) return false;
    const requestId = string(event.id);
    if (!requestId) return true;
    const blockedResponse = event.method === "confirm" ? { confirmed: false } : { cancelled: true };
    let payload: Json | undefined;
    try {
      const encoded = envelope.slice(marker.length);
      if (!encoded || encoded.length > 64_000 || Buffer.from(encoded, "base64url").toString("base64url") !== encoded) {
        throw new Error("invalid security envelope");
      }
      payload = object(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
    } catch {
      this.peer?.send({ type: "extension_ui_response", id: requestId, ...blockedResponse });
      this.cb.onStderr("Pi security approval request was malformed and was blocked.");
      return true;
    }
    if (!payload || this.pendingQuestions.has(requestId) || this.pendingPermissions.has(requestId) ||
        this.pendingQuestions.size + this.pendingPermissions.size >= MAX_PENDING_PI_QUESTIONS) {
      this.peer?.send({ type: "extension_ui_response", id: requestId, ...blockedResponse });
      return true;
    }
    // Project trust is never answered in-band: the extension declines it and the driver relaunches.
    if (payload.kind !== "tool_call") {
      this.peer?.send({ type: "extension_ui_response", id: requestId, ...blockedResponse });
      return true;
    }
    if (event.method !== "confirm" && !(shellRequest && payload.toolName === "bash")) {
      this.peer?.send({ type: "extension_ui_response", id: requestId, ...blockedResponse });
      return true;
    }
    if (payload.toolName === "bash") {
      const refusal = this.managedWorktreeShellRefusal(payload.input);
      if (refusal) {
        this.cb.onStderr(refusal);
        this.peer?.send({ type: "extension_ui_response", id: requestId,
          ...(shellRequest ? { value: refusal } : blockedResponse) });
        return true;
      }
    }
    const allowedResponse = shellRequest ? { value: PI_SHELL_APPROVAL_ALLOW } : { confirmed: true };
    const mode = this.config.permissionMode || "default";
    if (mode === "bypassPermissions" || mode === "orchestrator") {
      this.peer?.send({ type: "extension_ui_response", id: requestId, ...allowedResponse });
      return true;
    }
    if (mode === "dontAsk") {
      this.peer?.send({ type: "extension_ui_response", id: requestId, ...blockedResponse });
      return true;
    }
    if (mode !== "default") {
      this.peer?.send({ type: "extension_ui_response", id: requestId, ...blockedResponse });
      this.cb.onStderr(`Unsupported Pi permission mode ${JSON.stringify(mode)} was blocked.`);
      return true;
    }
    const toolName = typeof payload.toolName === "string" && payload.toolName
      ? payload.toolName.slice(0, 256)
      : "Pi Tool";
    const input = boundedApprovalInput(payload.input);
    const toolCallId = typeof payload.toolCallId === "string" && payload.toolCallId
      ? payload.toolCallId.slice(0, 512)
      : undefined;
    this.pendingPermissions.set(requestId, {
      responses: new Map<string, Json>([
        ["allow", allowedResponse],
        ["deny", blockedResponse],
      ]),
      fallback: blockedResponse,
    });
    this.cb.onEvent({
      kind: "permission_request",
      requestId,
      title: `${toolName} requires approval.`,
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Reject", kind: "reject_once" },
      ],
      context: { toolName, ...(input ? { input } : {}) },
      ...(toolCallId ? { ownerToolUseId: toolCallId } : {}),
    });
    return true;
  }

  canRequestPromptSuggestion(): boolean {
    return !this.disposed && !!this.peer &&
      (!!this.suggestionOffer || [...this.suggestions.values()].some(({ cancelled }) => !cancelled));
  }

  promptSuggestionModel(): string | null {
    return this.suggestionOffer?.model ?? null;
  }

  /** The runner's extension asks the session's own provider from inside Pi, and writes nothing to the
   * session (#5540). It opens an offer once a run has settled; this accepts it. */
  requestPromptSuggestion({ prompt, signal }: PromptSuggestionRequest): Promise<PromptSuggestionAnswer> {
    const offer = this.suggestionOffer;
    if (!offer || !this.peer || this.promptBusy || signal.aborted) return Promise.resolve({ text: null });
    this.suggestionOffer = null;
    const id = randomUUID();
    let settled!: () => void;
    const answer = new Promise<PromptSuggestionAnswer>((resolve, reject) => {
      const suggestion: PendingPiSuggestion = { model: offer.model, cancelled: false, resolve, reject };
      const cancel = () => {
        suggestion.cancelled = true;
        // Otherwise the extension has sent nothing yet, and its next dialog is dismissed.
        if (suggestion.runningDialogId) this.dismissDialog(suggestion.runningDialogId);
      };
      const abandon = setTimeout(() => reject(new Error("Pi did not answer a suggestion request")), PI_SUGGESTION_ABANDON_MS);
      abandon.unref();
      settled = () => {
        clearTimeout(abandon);
        signal.removeEventListener("abort", cancel);
        this.suggestions.delete(id);
      };
      this.suggestions.set(id, suggestion);
      signal.addEventListener("abort", cancel, { once: true });
      if (!this.peer!.send({ type: "extension_ui_response", id: offer.dialogId, value: JSON.stringify({ id, prompt }) })) {
        reject(new Error("Pi is not running"));
      }
    });
    return answer.finally(settled);
  }

  /** Recognize the runner extension's own nonce-bound messages. None is ever shown or logged. */
  private onSuggestionEvent(event: Json): boolean {
    const nonce = this.opts.env[PI_SECURITY_REQUEST_NONCE_ENV];
    if (!nonce) return false;
    if (event.method === "setStatus" && event.statusKey === PI_SUGGESTION_STATUS_KEY) {
      const text = String(event.statusText);
      const answer = text.startsWith(`${nonce}.`) ? decodeEnvelope(text.slice(nonce.length + 1)) : undefined;
      const suggestion = this.suggestions.get(String(answer?.id));
      const usage = piUsage(object(answer?.usage));
      suggestion?.resolve({
        text: typeof answer?.text === "string" ? answer.text : null,
        // All zeros is a request that ended before its provider reported anything.
        ...(usage && Object.values(usage).some(Boolean) ? { usage: { ...usage, model: string(answer?.model) ?? suggestion.model } } : {}),
      });
      return true;
    }
    const marker = `${PI_SUGGESTION_TITLE}\n${PI_SUGGESTION_PREFIX}${nonce}.`;
    const dialogId = string(event.id);
    if (event.method !== "input" || typeof event.title !== "string" || !event.title.startsWith(marker) || !dialogId) return false;
    const payload = decodeEnvelope(event.title.slice(marker.length));
    const model = string(payload?.offer);
    const ready = this.suggestions.get(String(payload?.ready));
    const running = this.suggestions.get(String(payload?.running));
    if (model) this.suggestionOffer = { dialogId, model };
    else if (ready && !ready.cancelled) this.peer?.send({ type: "extension_ui_response", id: dialogId, value: "send" });
    else if (running && !running.cancelled) running.runningDialogId = dialogId;
    else this.dismissDialog(dialogId);
    return true;
  }

  private dismissDialog(id: string): void {
    this.peer?.send({ type: "extension_ui_response", id, cancelled: true });
  }

  private abandonSuggestions(): void {
    this.suggestionOffer = null;
    for (const suggestion of this.suggestions.values()) suggestion.reject(new Error("Pi stopped before it answered a suggestion request"));
  }

  private pinnedWorktreeProtections() {
    return (this.opts.managedWorktreeProtections?.() ?? []).filter(({ pinnedBranch }) => pinnedBranch);
  }

  private managedWorktreeShellRefusal(input: unknown): string | null {
    const protections = this.pinnedWorktreeProtections();
    if (!protections.length) return null;
    let command: unknown;
    try {
      // The display payload is exact JSON within its bound. Truncated or malformed input
      // cannot be used to approve a command that the guard has only partially inspected.
      if (typeof input === "string" && input.length <= PI_APPROVAL_INPUT_LIMIT) {
        command = object(JSON.parse(input))?.command;
      }
    } catch {
      // Handled as uninspectable below.
    }
    if (typeof command !== "string" || command.includes("\0")) return MANAGED_WORKTREE_UNINSPECTABLE_REFUSAL;
    // Pi starts a fresh shell for each built-in bash call, rooted at the session's launch cwd.
    return commandTargetsManagedWorktree(
      command, this.cwd, protections, { ...process.env, ...this.opts.env }, { persistentShell: false },
    );
  }

  private async finishSettledTurn(): Promise<void> {
    if (this.settling) return;
    this.settling = true;
    this.dismissQuestions("provider_resolved");
    if (!this.cancelled && this.turnStop === "end_turn" && this.streamedAgentResponse) {
      this.cb.onEvent({ kind: "agent_response_completed" });
    }
    await this.refreshSessionStats();
    await this.refreshCompletedTurnId();
    this.settleTurn(this.cancelled ? "cancelled" : this.turnStop);
  }

  private async refreshCompletedTurnId(): Promise<void> {
    if (this.opts.capabilities?.supportsConversationFork !== true || this.checkpointRefreshDisabled) {
      this.completedTurnId = null;
      return;
    }
    const hadCursor = this.completedTurnId !== null;
    try {
      const response = await this.peer?.request<Json>(
        { type: "get_entries", ...(this.completedTurnId ? { since: this.completedTurnId } : {}) },
        5_000,
        { discardOversizedResponse: true },
      );
      const leafId = string(object(response?.data)?.leafId);
      this.completedTurnId = leafId ?? null;
      if (!leafId) this.cb.onStderr("Pi RPC did not report a completed conversation leaf; fork checkpoint omitted");
    } catch (error) {
      this.completedTurnId = null;
      if (error instanceof PiRpcOversizedResponseError || !hadCursor && error instanceof PiRpcRequestTimeoutError) {
        this.checkpointRefreshDisabled = true;
        return;
      }
      this.cb.onStderr(`Pi RPC could not read the completed conversation leaf: ${(error as Error).message}`);
    }
  }

  private async refreshSessionStats(): Promise<void> {
    try {
      const response = await this.peer?.request<Json>({ type: "get_session_stats" });
      const context = object(object(response?.data)?.contextUsage);
      const contextWindow = typeof context?.contextWindow === "number" ? context.contextWindow : undefined;
      const contextTokensUsed = typeof context?.tokens === "number" ? context.tokens : undefined;
      if (contextWindow && contextWindow > 0) this.cb.onAcpUsage?.({ contextWindow, contextTokensUsed });
    } catch {
      // Usage refresh is advisory; the turn's provider-reported token events remain authoritative.
    }
  }

  private settleTurn(reason: StopReason): void {
    const resolve = this.turnResolve;
    if (!resolve) return;
    this.turnResolve = null;
    this.promptBusy = false;
    this.promptAccepted = false;
    this.providerSettled = false;
    this.settling = false;
    this.turnId = null;
    this.cb.onSteeringTurnChanged?.();
    resolve(reason);
  }

  private reportExit(code: number | null): void {
    if (this.disposed || this.exitReported) return;
    this.exitReported = true;
    this.cb.onExit(code);
  }

  private dismissQuestions(resolutionReason: "replaced" | "provider_resolved"): void {
    const pendingPermissions = [...this.pendingPermissions];
    this.pendingPermissions.clear();
    for (const [requestId, pending] of pendingPermissions) {
      if (pending.decide) pending.decide(null);
      else this.peer?.send({ type: "extension_ui_response", id: requestId, cancelled: true });
      this.cb.onEvent({ kind: "permission_resolved", requestId, optionId: null, resolutionReason });
    }
    for (const [requestId, pending] of this.pendingQuestions) {
      if (pending.timer) clearTimeout(pending.timer);
      this.peer?.send({ type: "extension_ui_response", id: requestId, cancelled: true });
      this.cb.onEvent({ kind: "question_resolved", requestId, answered: false, resolutionReason });
    }
    this.pendingQuestions.clear();
  }
}
