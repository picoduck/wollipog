/**
 * CodexAppServerDriver - drives `codex app-server` (a persistent JSON-RPC server)
 * instead of one-shot `codex exec`. This unlocks INTERACTIVE per-tool approvals:
 * the server sends item/<kind>/requestApproval requests over the same stdio the runner
 * owns, which we surface as permission_request events and answer from
 * resolvePermission - reusing the existing Allow/Reject UI.
 *
 * Auth is the ChatGPT-plan `~/.codex/auth.json` (no API key), same as the exec path.
 *
 * Protocol (codex 0.144.x, v2): initialize -> initialized -> thread/start|thread/resume -> per turn
 * turn/start; streamed via item/* + thread/* notifications; turn/completed ends it.
 * Approval decisions: "accept" (allow) / "decline" (deny).
 */

import {
  ASSISTANT_MCP_SERVER_NAME,
  DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH,
  redactSignedUrls,
  type AgentCapabilities,
  type AgentQuestion,
  type AgentSlashCommand,
  type AuthoritativeSubagentLifecycle,
  type PlanEntry,
  type PromptImage,
  type ReviewDecision,
  type SessionConfig,
} from "@wollipog/protocol";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, posix } from "node:path";
import { JsonRpcPeer, type RpcError } from "../jsonrpc.js";
import { CodexBackgroundActivity } from "./codex-background.js";
import { mcpElicitationResponse, normalizeMcpFormElicitation, type NormalizedQuestionRequest } from "../form-elicitation.js";
import { assistantTranscriptReceiptKey } from "./assistant-tool-result.js";
import { campaignOperationEvidence } from "../campaign-operation-evidence.js";
import { BoundedNdjsonBuffer } from "../bounded-ndjson.js";
import {
  killTree,
  ProviderProcessLedger,
  spawnAgent,
  terminateDescendantBoundaries,
  type AgentProcess,
} from "../spawn.js";
import type {
  CompletedCommandReconciliationFence,
  CompletedCommandReconciliationProof,
  Driver,
  DriverCallbacks,
  DriverCommandInput,
  DriverOptions,
  PromptSuggestionAnswer,
  PromptSuggestionRequest,
  DriverSteerInput,
  DriverSteerResult,
  PreparedDriverCommand,
  StopReason,
} from "./driver.js";
import { classifyPoisonedProviderHistory, poisonedProviderHistoryMessage } from "./poisoned-provider-history.js";
import { providerRejectionShape } from "./provider-rejection-shape.js";
import { isProviderAuthenticationFailure, shouldRecoverProviderAuthentication } from "./provider-auth-failure.js";
import { codexFailureCategory, type ProviderFailureCategory } from "./provider-failure.js";
import { codexHttpFallbackWarning, codexInferenceConfiguration, codexServerVersion, type CodexInferenceConfiguration } from "./codex-inference-transport.js";
import { MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION, versionAtLeast } from "../discovery/codex-app-server.js";
import { stagePromptImages, type StagedPromptImages } from "./prompt-images.js";
import {
  codexCommandSkillName,
  codexInvocableSkills,
  codexSkillCommand,
  codexSkillInputNames,
  codexSkillPathIndex,
  codexSkillsFromList,
  type CodexSkill,
} from "./codex-skill-catalog.js";
import { codexPromptCommand, expandCodexPrompt, type CodexPromptTemplate } from "../discovery/codex-prompts.js";
import { SKILL_TOOL_KIND, skillToolTitle } from "./skill-tool.js";
import { codexOrchestratorMcpArgs } from "../orchestrator-preset.js";
import {
  codexPermissionProfileBase,
  decideCodexPermissionProfile,
  type CodexPermissionProfileBase,
} from "../codex-permission-profile.js";
import { readCodexRolloutCompletedCommand } from "./codex-rollout-proof.js";
import { codexCliAdmission, codexCliAdmissionInput, codexCliAdmissionScript } from "./codex-cli-admission.js";
import {
  commandTargetsManagedWorktree,
  type ManagedWorktreeProtection,
} from "../managed-worktree-protection.js";
import {
  codexGuardActiveInArgs,
  codexHookInventoryVerdict,
  codexHookIsolationVerdict,
  codexHookTrustVerdict,
  codexHookTrustVersion,
  parseCodexHookEntries,
} from "../codex-managed-worktree-guard.js";
import type { CodexDriverGuardVerification } from "../hook-settings.js";
import { managedWorktreeGitWritableRoots, ownedWorktreeWritableRoots } from "../managed-worktree-sandbox.js";
import { classifyCodexSandboxProbe, CODEX_SANDBOX_PROBE_ENV, codexSandboxProbeCommand, probeExecutableWritable } from "../codex-sandbox-probe-command.js";
import type { CommandApproval } from "../browser-preflight.js";
import { codexReviewThreadParams, prepareCodexReviewWorkingDirectory, CODEX_REVIEW_TURN_PARAMS } from "../review-sessions.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;
type ToolStatus = "in_progress" | "completed" | "failed";
type FlatUsage = {
  input?: number;
  output?: number;
  cached?: number;
  cacheCreation?: number;
  reasoning?: number;
};

const CODEX_SUBAGENT_LIFECYCLES: Record<string, AuthoritativeSubagentLifecycle> = {
  pendingInit: "starting",
  running: "running",
  interrupted: "interrupted",
  completed: "completed",
  errored: "failed",
  shutdown: "interrupted",
  notFound: "unreachable",
};

function codexSubagentLifecycle(value: unknown): AuthoritativeSubagentLifecycle | undefined {
  return typeof value === "string" ? CODEX_SUBAGENT_LIFECYCLES[value] : undefined;
}

function subagentToolStatus(lifecycle: AuthoritativeSubagentLifecycle): string {
  switch (lifecycle) {
    case "starting": return "pending";
    case "running":
    case "waiting": return "in_progress";
    case "completed": return "completed";
    case "failed":
    case "unreachable": return "failed";
    case "interrupted": return "cancelled";
  }
}

function collabToolTitle(tool: unknown): string {
  switch (tool) {
    case "sendInput": return "Send Input to Agent";
    case "resumeAgent": return "Resume Agent";
    case "wait": return "Wait for Agent";
    case "closeAgent": return "Close Agent";
    default: return "Agent Collaboration";
  }
}

/** Map our approval-mode ids to the app-server SandboxPolicy `type`. */
const SANDBOX_TYPE: Record<string, string> = {
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
  "danger-full-access": "dangerFullAccess",
};
/** Interactive "ask" modes map straight to the AskForApproval string. */
const ASK_MODES = new Set(["on-request", "untrusted", "on-failure"]);

function configuredServiceTier(
  config: SessionConfig,
  capabilities?: AgentCapabilities,
): { serviceTier?: string } {
  if (!config.serviceTier) return {};
  const exactModel = config.model && config.model !== "default"
    ? capabilities?.models.find((candidate) => candidate.id === config.model)
    : undefined;
  const model = config.model && config.model !== "default"
    ? exactModel
    : capabilities?.models.find((candidate) => candidate.default && !candidate.hidden)
      ?? capabilities?.models.find((candidate) => !candidate.hidden);
  if (!model?.serviceTiers?.length) return {};
  return config.serviceTier === "default" || model.serviceTiers.some((tier) => tier.id === config.serviceTier)
    ? { serviceTier: config.serviceTier }
    : {};
}

function normalizedCodexItemId(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (typeof value === "number" && Number.isFinite(value)) return `item-${value}`;
  return undefined;
}

/** Item ids are documented only as thread-item identities, not as globally unique across the
 * App Server's multiplexed threads. Keep root ids stable for compatibility and scope every admitted
 * child id by its thread so a valid per-thread counter cannot update or suppress a root item. */
function scopedCodexItemId(value: unknown, threadId: unknown, rootThreadId: string | null): string | undefined {
  const id = normalizedCodexItemId(value);
  if (!id || typeof threadId !== "string" || !threadId || threadId === rootThreadId) return id;
  return `codex-child:${JSON.stringify([threadId, id])}`;
}
/**
 * "auto-review" = the Guardian subagent reviews each action. It is on-request approvals
 * with the reviewer swapped to `auto_review`: low-risk actions run automatically and risky
 * ones escalate to the human (arriving as the same requestApproval requests below).
 */
const AUTO_REVIEW_MODE = "auto-review";
const PERMISSIONS_METHOD = "item/permissions/requestApproval";
const APPROVAL_METHODS = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", PERMISSIONS_METHOD];
const USER_INPUT_METHOD = "item/tool/requestUserInput";
const MCP_ELICITATION_METHOD = "mcpServer/elicitation/request";
export const DEFAULT_MODE_QUESTION_FEATURE = "default_mode_request_user_input";

/** Place the global feature override before the subcommand. Codex currently has separate global
 * and app-server config parsers, and keeping the override global works across both old and new
 * app-server argument surfaces. */
export function codexAppServerArgs(baseArgs: string[], enableDefaultModeQuestions = true): string[] {
  // Supported Codex builds default the built-in OpenAI inference provider to WebSockets.
  // Keep its identity and custom-provider opt-ins intact; overriding the reserved built-in or
  // enabling removed responses_websockets flags breaks version/config compatibility (#2466).
  return enableDefaultModeQuestions
    ? [...baseArgs, "--enable", DEFAULT_MODE_QUESTION_FEATURE, "app-server"]
    : [...baseArgs, "app-server"];
}

function defaultModeQuestionFeatureUnsupported(stderr: string): boolean {
  return /unknown feature flag:\s*default_mode_request_user_input/i.test(stderr) ||
    /(?:unexpected argument|unrecognized (?:option|argument)).*--enable/is.test(stderr);
}

/** A parked server->client approval request awaiting the UI's verdict. */
interface PendingApproval {
  /** Which requestApproval method it came from — decides the response shape. */
  method: string;
  /** The original request params (echoed back for permissions grants). */
  params: Json;
  /** Settles the JSON-RPC request with the response the app-server expects. */
  resolve: (response: Json) => void;
}

interface StagedTurnImages {
  generation: number;
  turnId: string | null;
  images: StagedPromptImages;
}

/**
 * Build the response shape the app-server expects for an approval method. command/file
 * approvals take `{decision}`; permissions approvals take `{permissions, scope}` (a
 * GrantedPermissionProfile), per the app-server schema — answering a permissions request
 * with a `decision` would leave the grant unapplied even after the user clicks Allow.
 * Exported for tests.
 */
export function approvalResponse(method: string, params: Json, choice: string | boolean | null): Json {
  const allow = choice === true || choice === "allow" || choice === "accept" || choice === "acceptForSession";
  if (method === PERMISSIONS_METHOD) {
    // RequestPermissionProfile and GrantedPermissionProfile are structurally identical
    // ({fileSystem?, network?}), so on allow we grant exactly what was requested.
    return allow ? { permissions: params?.permissions ?? {}, scope: "session" } : { permissions: {}, scope: "turn" };
  }
  const decision = choice === true || choice === "allow"
    ? "accept"
    : choice === false || choice === "deny"
      ? "decline"
      : choice === "accept" || choice === "acceptForSession" || choice === "decline" || choice === "cancel"
        ? choice
        : "cancel";
  return { decision };
}

function approvalCommand(value: Json): string | null {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || value.some((part) => typeof part !== "string")) return null;
  return value.map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(" ");
}

/** The runner's bwrap boundary around a Codex process, as the turn policy needs it (#3843). */
export interface CodexOuterSandbox {
  network: "inherit" | "deny";
}

/** Codex's "already in an external sandbox" policy. Measured against codex-cli 0.165.0, it runs
 * commands with no sandbox of Codex's own and does NOT enforce `networkAccess: "restricted"`; the
 * value only tells the model what to expect. A boundary that denies the network enforces it with
 * `--unshare-net`, and one that inherits the network allows it, so the value mirrors that. */
function externalSandboxPolicy(outer: CodexOuterSandbox): Json {
  return { type: "externalSandbox", networkAccess: outer.network === "deny" ? "restricted" : "enabled" };
}

/** Launch-probe result: whether Codex could run the trusted probe command under the sandbox a turn
 * would use. */
export type CodexCommandSandboxProbe =
  | { outcome: "started" }
  /** `namespaceDenied`: bubblewrap itself refused to create a user namespace before the command
   * started, the one failure a runner bwrap boundary is known to stand in for. */
  | { outcome: "failed"; reason: string; namespaceDenied: boolean }
  | { outcome: "inconclusive" };

/** Classify a `command/exec` response to the trusted probe (#3843; see
 * `codex-sandbox-probe-command.ts`). The reason is a fixed sentence: provider stderr can carry
 * paths and is never repeated. Exported for tests. */
export function codexCommandSandboxProbe(response: Json): CodexCommandSandboxProbe {
  const classified = classifyCodexSandboxProbe(response?.exitCode, response?.stdout, response?.stderr);
  if (classified.outcome !== "failed") return classified;
  return {
    outcome: "failed",
    namespaceDenied: classified.namespaceDenied,
    reason: classified.namespaceDenied
      ? "Codex's command sandbox cannot start here because this host does not let unprivileged processes create user namespaces"
      : `Codex's command sandbox could not run a command here (exit ${classified.exitCode})`,
  };
}

/** Codex's command sandbox cannot start, and no runner boundary encloses the process to stand in
 * for it (#3843). Every command would need an approval to run outside any sandbox, so the launch
 * fails instead, with a typed reason the control plane reports. */
export class CodexCommandSandboxUnavailableError extends Error {
  readonly launchFailure = "codex_sandbox_unavailable" as const;
  constructor(reason: string) {
    super(`${reason}, and no runner sandbox encloses this session to stand in for it`);
    this.name = "CodexCommandSandboxUnavailableError";
  }
}

/** Only `on-request` is known to accept an explicit escalation. In `untrusted` and `on-failure` Codex
 * decides when to ask, which Wollipog cannot confirm for a command that requests it. */
export function codexCommandApproval(approvalPolicy: Json): CommandApproval {
  if (approvalPolicy === "on-request") return "available";
  if (approvalPolicy === "never" || approvalPolicy?.granular?.sandbox_approval === false) return "unavailable";
  return "unknown";
}

/**
 * Build the turn/start params for a permission mode. Exported for tests.
 * - default / "auto-review": on-request + approvalsReviewer=auto_review (Guardian model review).
 * - orchestrator: granular Guardian review, with sandbox and permission expansion disabled.
 * - "on-request": Codex's standard Ask for approval preset (workspace sandbox + escalation).
 * - "read-only": read-only sandbox, with escalation available for edits/network access.
 * - "danger-full-access": never-ask with no sandbox.
 *
 * Legacy "workspace-write" sessions are treated like on-request. Combining workspaceWrite
 * with approvalPolicy=never makes network denial terminal, so commands such as git fetch can
 * never request the sandbox escape that Codex CLI/Desktop normally offer.
 */
export function buildCodexTurnParams(
  cfg: SessionConfig,
  threadId: string | null,
  cwd: string,
  input: Json[],
  capabilities?: AgentCapabilities,
  managedWorktreeProtections: readonly ManagedWorktreeProtection[] = [],
  /**
   * The permission-profile base the RUNNING app-server was launched with, or null when it carries
   * none (#1336). Codex silently ignores a profile whenever a legacy sandbox policy is also sent,
   * and `sandboxPolicy` persists for the thread's remaining turns, so the policy is omitted
   * exactly when this turn's mode is the profile already in force — never mixed with it.
   */
  activeProfileBase: CodexPermissionProfileBase | null = null,
  /**
   * Whether this launch carries a PROVEN managed-worktree guard hook (#1499). With one, the
   * worktree veto runs at the tool-call boundary whoever reviews the approval — measured: a
   * protected command is denied before the approval is even raised, under a client `accept` and
   * under `approvalsReviewer: "auto_review"` alike — so Guardian can own the review again. Without
   * one, the driver's own approval-time veto is the ONLY managed-worktree protection a structured
   * Codex session has, and it is reachable only while the request comes to this client.
   */
  managedWorktreeGuardActive = false,
  /**
   * The session's other managed worktrees the runner's bwrap boundary binds writable for this
   * process (#3316). They join the workspace only beside a protected selected worktree, and never
   * from `managedWorktreeProtections`, which for an Orchestrator names every session's worktrees.
   */
  ownedWorktrees: readonly { path: string; gitAdmin: string }[] = [],
  projectSharedWritableRoots: readonly string[] = [],
  /**
   * The runner's bwrap boundary that encloses this process, set only once the launch probe has
   * shown that Codex's own workspace sandbox cannot start inside it (#3843). That boundary already
   * confines writes to the same roots, so it becomes the single sandbox: a workspace-write turn
   * runs under `externalSandbox` with the boundary's network policy. A read-only turn keeps its
   * policy, because the boundary would let it write.
   */
  outerSandbox: CodexOuterSandbox | null = null,
  runtimeDirectory?: string,
): Json {
  const protectManagedWorktrees = managedWorktreeProtections.length > 0;
  const selectedGitRoots = managedWorktreeGitWritableRoots(cwd, managedWorktreeProtections);
  const gitWritableRoots = selectedGitRoots.length
    ? [...selectedGitRoots, ...ownedWorktreeWritableRoots(cwd, ownedWorktrees)]
    : selectedGitRoots;
  // A carried :workspace profile grants the runtime leaf at launch. Keep it carried:
  // a legacy policy would suppress its hook-state deny.
  const workspaceWritableRoots = [...gitWritableRoots, ...(runtimeDirectory ? [runtimeDirectory] : [])];
  const configuredMode = cfg.permissionMode || AUTO_REVIEW_MODE;
  // Full access would let the provider unlink the worktree root or its shared Git registration
  // without crossing an approval boundary. Preserve every restricted mode, but narrow this one
  // while a runner-owned worktree is live so the local target veto remains enforceable.
  const mode = protectManagedWorktrees && configuredMode === "danger-full-access"
    ? "on-request"
    : configuredMode;
  if (mode === "orchestrator") {
    return { threadId, input, approvalPolicy: { granular: {
      mcp_elicitations: true,
      request_permissions: false,
      rules: false,
      sandbox_approval: false,
      skill_approval: false,
    } }, approvalsReviewer: "auto_review", sandboxPolicy: outerSandbox ? externalSandboxPolicy(outerSandbox) : {
      type: "workspaceWrite", writableRoots: [cwd, ...workspaceWritableRoots], networkAccess: true,
      excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    }, cwd,
      ...(cfg.model && cfg.model !== "default" ? { model: cfg.model } : {}),
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      ...configuredServiceTier(cfg, capabilities) };
  }
  const autoReview = mode === AUTO_REVIEW_MODE;
  const askMode = ASK_MODES.has(mode)
    ? mode
    : mode === "workspace-write" || mode === "read-only"
      ? "on-request"
      : null;
  const sandboxType = autoReview || ASK_MODES.has(mode) ? "workspaceWrite" : SANDBOX_TYPE[mode] ?? "workspaceWrite";
  // The profile carries this mode already, and its legacy projection is exactly the policy below,
  // so omitting the policy changes nothing except that the hook state directory stays denied. A
  // mode the running profile does NOT express keeps its policy and is documented as unenforced.
  const carriedByProfile = gitWritableRoots.length === 0 && projectSharedWritableRoots.length === 0 && activeProfileBase !== null &&
    codexPermissionProfileBase(mode) === activeProfileBase;
  const sandboxPolicy = {
    type: sandboxType,
    ...(sandboxType === "workspaceWrite" && (workspaceWritableRoots.length > 0 || projectSharedWritableRoots.length > 0)
      // An explicit root list is a complete workspace declaration at the App Server boundary.
      // Keep the selected worktree alongside its narrowly selected Git admin descendants.
      ? { writableRoots: [cwd, ...workspaceWritableRoots, ...projectSharedWritableRoots] }
      : {}),
  };
  // A profile carried by the launch cannot express the outer boundary, so this turn sends it.
  const outerPolicy = outerSandbox && sandboxType === "workspaceWrite" ? externalSandboxPolicy(outerSandbox) : null;
  const params: Json = {
    threadId,
    input,
    approvalPolicy: autoReview ? "on-request" : askMode ?? "never",
    ...(outerPolicy ? { sandboxPolicy: outerPolicy } : carriedByProfile ? {} : { sandboxPolicy }),
    cwd,
  };
  // Guardian owns ordinary automatic review, but it cannot know which host paths belong to the
  // runner lifecycle. Route boundary-crossing asks through this driver while a managed worktree
  // exists so the local target veto runs before any grant is returned — UNLESS the guard hook is
  // proven for this launch, which enforces the same veto a step earlier and independently of the
  // reviewer (#1499). Forcing every escalation to a human is what made `auto-review` mean manual
  // review in exactly the sessions that own a worktree.
  const vetoNeedsThisClient = protectManagedWorktrees && !managedWorktreeGuardActive;
  if (autoReview) params.approvalsReviewer = vetoNeedsThisClient ? "user" : "auto_review";
  if (cfg.model && cfg.model !== "default") params.model = cfg.model;
  if (cfg.effort) params.effort = cfg.effort;
  Object.assign(params, configuredServiceTier(cfg, capabilities));
  return params;
}

/** Paths of null values in turn/start params, for diagnostics (#3085). Codex reports a null where
 * it expects a string without naming the field, so the runner names it. Exported for tests. */
export function nullCodexParameterPaths(value: Json, path = "", depth = 0, found: string[] = []): string[] {
  if (found.length >= 16 || depth > 6) return found;
  if (value === null) {
    found.push(path || "<params>");
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => nullCodexParameterPaths(item, `${path}[${index}]`, depth + 1, found));
  } else if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      nullCodexParameterPaths(item, path ? `${path}.${key}` : key, depth + 1, found);
    }
  }
  return found;
}

/** A persisted Codex thread could not be resumed. Callers may retry conflicts after the
 * other app-server releases the thread, but must never replace it with a fresh thread. */
export class CodexAppServerResumeError extends Error {
  readonly name = "CodexAppServerResumeError";
  readonly code = "CODEX_APP_SERVER_RESUME";
  readonly operation = "thread/resume";

  constructor(
    message: string,
    readonly threadId: string,
    readonly retryable: boolean,
    readonly rpcCode?: number,
  ) {
    super(message);
  }
}

class WslProviderAttemptTeardownError extends Error {}

/** Inline `hooks/list` verification failed on the live `codex app-server` before `thread/start`.
 * The process has already been killed; `initialize()` retries via live probe once (for pre-warmed
 * slots) or respawns unguarded with `fallbackArgs` (keeping `--disable hooks` on Orchestrators). */
class CodexInlineGuardVerificationError extends Error {
  constructor(
    message: string,
    readonly verification: CodexDriverGuardVerification,
  ) {
    super(message);
    this.name = "CodexInlineGuardVerificationError";
  }
}

/** A rejected Direct WSL app-server attempt shares one pinned relay directory and HOME lease with
 * its fallback. Do not let that fallback start until both outer processes and the in-distro reap
 * have completed; a timeout refuses the retry instead of racing target-local authority. */
export async function waitForWslProviderAttemptTeardown(
  child: AgentProcess,
  kill: (child: AgentProcess) => void = killTree,
  timeoutMs = 10_000,
): Promise<void> {
  const relay = child.wslAgentControl?.relay;
  // A ChildProcess has no pid when spawn failed asynchronously. No provider exists to reap in
  // that case, and Node does not guarantee a later close event after the terminal error.
  let providerClosed = child.closeObserved === true || child.pid === undefined;
  let relayClosed = !relay || relay.exitCode !== null || relay.signalCode !== null;
  child.wslAgentControl?.dispose();
  const closed = new Promise<void>((resolve, reject) => {
    if (providerClosed && relayClosed) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      child.off("close", onProviderClose);
      relay?.off("close", onRelayClose);
    };
    const finish = () => {
      if (!providerClosed || !relayClosed) return;
      cleanup();
      resolve();
    };
    const onProviderClose = () => { providerClosed = true; finish(); };
    const onRelayClose = () => { relayClosed = true; finish(); };
    if (!providerClosed) child.once("close", onProviderClose);
    if (!relayClosed) relay!.once("close", onRelayClose);
    timer = setTimeout(() => {
      cleanup();
      reject(new WslProviderAttemptTeardownError("Direct WSL provider teardown timed out"));
    }, timeoutMs);
  });
  if (!providerClosed) kill(child);
  await closed;
  if (await child.wslReapCompletion === false) {
    throw new WslProviderAttemptTeardownError("Direct WSL provider process-group reap was not proven");
  }
}

function resumeError(threadId: string, err: Json): CodexAppServerResumeError {
  const message = err?.message ?? String(err);
  const retryable =
    err?.code === -32001 ||
    /already[- ]?(?:active|running|in use)|conflict|busy|locked|try again|temporar|overload|transport|connection (?:closed|reset)|exited|EPIPE/i.test(message);
  return new CodexAppServerResumeError(`could not resume Codex thread ${threadId}: ${message}`, threadId, retryable, err?.code);
}

/** Each launch handshake request (`initialize`, `thread/read`, `thread/resume`, `thread/start`)
 * must settle within this bound (#3099). An unanswered one would otherwise leave the session
 * Starting forever, holding every prompt admitted meanwhile. A discarded oversized record fails the
 * pending request at once instead of waiting for the bound. */
export const CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS = 120_000;
/** Codex's own bound on the launch probe's `true` (#3843); the request gets five seconds more. */
const CODEX_COMMAND_SANDBOX_PROBE_TIMEOUT_MS = 10_000;

/** A launch handshake request that will not settle. The message names only the method, never
 * provider payload, so it is safe to surface as the session's launch error. */
export class CodexAppServerInitializationStalledError extends Error {
  readonly name = "CodexAppServerInitializationStalledError";

  constructor(readonly method: string, readonly reason: "timeout" | "oversized_record", timeoutMs: number) {
    super(reason === "timeout"
      ? `Codex app-server did not answer ${method} within ${formatDuration(timeoutMs)}`
      : `Codex app-server sent a record larger than the JSON-RPC limit while ${method} was pending; it was discarded`);
  }
}

/** `thread/fork` must settle within this bound (#3146). It copies the source thread's history, so
 * it shares the launch handshake's allowance; an unanswered one would leave the fork pending with
 * no error. */
export const CODEX_THREAD_FORK_REQUEST_TIMEOUT_MS = 120_000;

/** `thread/archive` is best-effort cleanup of a failed fork's provider thread (#3146). The fork
 * failure is reported only after it settles, so its bound is kept short. */
export const CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS = 30_000;

/** A `turn/start` response without a turn id leaves the turn unowned (#4054). Codex streams its
 * first turn-scoped notification (the user message item) as the turn begins, so a turn that names
 * none within this bound is ended with a visible error instead of running without an owner. */
export const CODEX_TURN_CONFIRMATION_TIMEOUT_MS = 60_000;

/** A request outside the launch handshake that did not settle within its bound. The message names
 * only the method, never request or provider payload. */
export class CodexAppServerRequestStalledError extends Error {
  readonly name = "CodexAppServerRequestStalledError";

  constructor(readonly method: string, timeoutMs: number) {
    super(`Codex app-server did not answer ${method} within ${formatDuration(timeoutMs)}`);
  }
}

function formatDuration(ms: number): string {
  return ms % 1_000 === 0 ? `${ms / 1_000} seconds` : `${ms} ms`;
}

/** A skill catalog is display metadata; an unanswered lookup must not stay pending indefinitely. */
const SKILL_CATALOG_TIMEOUT_MS = 30_000;
const PLUGIN_RECONCILE_TIMEOUT_MS = 30_000;

/** Long after the caller's own limit canceled the request. */
const THREAD_SAMPLE_ABANDON_MS = 60_000;

/** The running server's own version, which a CLI update can leave behind the installed one. */
function codexThreadSampleVersion(serverIdentity: string): boolean {
  const version = codexServerVersion(serverIdentity);
  return !!version && versionAtLeast(version, MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION);
}

/** The server doesn't know the method, or no longer accepts its parameters. It uses the same code for
 * a request it understood and declined, such as one whose turn is no longer the latest. */
export function threadSampleRefused(error: unknown): boolean {
  const { code, message } = (error ?? {}) as Partial<RpcError>;
  return code === -32601 || code === -32602 || (code === -32600 &&
    /^invalid request:|unknown variant|unknown method|method not found|experimentalApi/iu.test(String(message)));
}

export class CodexAppServerDriver implements Driver {
  private child: AgentProcess | null = null;
  private peer: JsonRpcPeer | null = null;
  private threadId: string | null = null;
  private activity?: CodexBackgroundActivity;

  private background(): CodexBackgroundActivity | undefined {
    if (!this.cb.onProviderActivity || this.opts.review || this.disposed || !this.threadId || !this.peer) return;
    return this.activity ??= new CodexBackgroundActivity(
      this.peer, this.threadId, this.cb.onProviderActivity, () => this.promptBusy,
    );
  }
  private turnId: string | null = null;
  /** Last provider turn remains available for post-turn fork checkpoints after active admission closes. */
  private lastTurnId: string | null = null;
  private cwd: string;
  private config: SessionConfig;
  private artifactPromptGuidance?: string;
  private disposed = false;
  private cancelled = false;
  private turnResolve: ((r: StopReason) => void) | null = null;
  private turnStop: StopReason = "end_turn";
  /** What the current turn/start asked for. setConfig only changes the next one. */
  private turnApprovalPolicy: Json = null;
  /** Complete usage for the current turn. Cumulative thread totals make repeated notifications
   * idempotent; `last` is accumulated only as a compatibility fallback for older App Servers. */
  private pendingTurnUsage: FlatUsage | null = null;
  /** Portion of pendingTurnUsage already published through the additive token_usage pipeline. */
  private emittedTurnUsage: FlatUsage | null = null;
  private turnUsageBaseline: FlatUsage | null = null;
  /** Once a turn settles, ignore late usage/completion notifications from its interrupt race. */
  private turnUsageClosed = true;
  // setConfig queues the next turn; it cannot relabel a request already running.
  private usageModel: string | undefined;
  private routingModel: string | undefined;
  private usageServiceTier: string | undefined;
  private routingServiceTier: string | undefined;
  private readonly ambiguousChildModels = new Set<string>();
  private readonly ambiguousChildTiers = new Set<string>();
  private readonly seenItems = new Set<string>();
  private readonly seenAsyncQuestionItems = new Set<string>();
  private readonly emittedErrors = new Set<string>();
  /** True after the active turn emits agent-message deltas. Successful turn settlement consumes
   * it into one content-free completion event; cancellation/failure clears it. */
  private streamedAgentResponse = false;
  /** approval correlation id -> the parked JSON-RPC approval request. */
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  /** question correlation id -> the parked provider request and native response mapper. */
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  /** Monotonic fallback correlation sequence for app-server schemas without approval ids. */
  private approvalSeq = 0;
  private stagedImages: StagedTurnImages | null = null;
  /** Steering image paths must remain live until the active turn settles after accepted or
   * uncertain delivery. Keyed independently so one steer cannot overwrite another's cleanup. */
  private readonly stagedSteerImages = new Map<string, StagedTurnImages>();
  /** Codex echoes steered input as userMessage items. SessionManager owns the canonical event. */
  private readonly steerClientIds = new Set<string>();
  /** App-server multiplexes parent and spawned threads over one notification stream. A child
   * thread is admitted to this session only after a structured spawn item binds it to the exact
   * spawning collaboration tool. */
  private readonly subagentToolByThread = new Map<string, string>();
  private readonly attentionOwners = new Map<string, string>();
  private readonly subagentParentByTool = new Map<string, string | undefined>();
  private readonly subagentLifecycleByThread = new Map<string, AuthoritativeSubagentLifecycle>();
  /** Complete usage observed for each active child turn. */
  private readonly pendingSubagentUsage = new Map<string, FlatUsage>();
  /** Per-subagent portion already published through the additive token_usage pipeline. */
  private readonly emittedSubagentUsage = new Map<string, FlatUsage>();
  /** Last authoritative cumulative total observed for each admitted provider thread. Retaining it
   * across turns and reconnect replay prevents an old notification from reopening billable usage. */
  private readonly threadUsageTotals = new Map<string, FlatUsage>();
  private readonly subagentUsageBaselines = new Map<string, FlatUsage>();
  private readonly completedSubagentTurnIds = new Map<string, string>();
  /** Old App Servers expose no cumulative total. Their fallback is necessarily best-effort, but
   * exact replay duplicates must still not be added twice. */
  private readonly lastOnlyUsageFingerprints = new Map<string, Set<string>>();
  private promptGeneration = 0;
  /** Registered skill name by exact SKILL.md path from `skills/list`. Empty until the first
   * lookup lands, and permanently on servers without it, so commands then stay plain. */
  private skillPaths: ReadonlyMap<string, string> = new Map();
  /** Skills a command may invoke: one per name, from the latest applied `skills/list`. */
  private invocableSkills: readonly CodexSkill[] = [];
  /** Catalog last reported through onSessionCommands, so unchanged refreshes stay silent. */
  private reportedCommandFingerprint: string | null = null;
  private readonly preparedCommands = new Set<PreparedDriverCommand>();
  /** The peer with a `skills/list` lookup in flight; later invalidations coalesce into one rerun. */
  private skillCatalogPeer: JsonRpcPeer | null = null;
  private skillCatalogStale = false;
  private readonly unsupportedPluginMethods = new Set<string>();
  private readonly pluginSyncWarnings = new Set<string>();
  /** This process refused `thread/sample` or answered it in an unknown shape (#5539). */
  private threadSampleUnsupported = false;
  private serverIdentity = "unknown";
  private inferenceLaunch = 0;
  private inferenceHttpFallback = false;
  private inferenceUnattributedFallback = false;
  private readonly inferenceSubagentFallbacks = new Set<string>();
  private inferenceConfiguration: CodexInferenceConfiguration | null = null;
  private completedTurnId: string | null = null;
  /** A terminal notification can race ahead of both turn/started and the turn/start response.
   * Keep identified v2 completions and legacy failures inert until the active prompt confirms the
   * same provider turn. */
  private readonly deferredRootTurnTerminals = new Map<string, Json>();
  /** The request response is the causal boundary between predecessor notifications and this
   * prompt. A turn/started notification before it is provisional and cannot bind ownership. */
  private turnStartResponseGeneration: number | null = null;
  /** Root-thread turn ids seen before this prompt's turn/start response (#4054). They cannot bind
   * ownership on their own, but a response without a turn id may adopt a single one of them. */
  private readonly provisionalRootTurnIds = new Set<string>();
  /** Root-thread turn ids this prompt can never own: settled turns, and turns whose notifications
   * arrived while no turn/start was in flight. */
  private readonly staleRootTurnIds = new Set<string>();
  /** Ends a turn whose turn/start response named no turn and no notification has since (#4054). */
  private turnConfirmationTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly turnConfirmationTimeoutMs: number;
  /** Why the latest submission never started a turn, and whether that is proven (#3085). Codex
   * answering turn/start with an error, or the driver refusing to send it, proves non-delivery;
   * a transport failure after the write does not. */
  private turnStartError: string | null = null;
  private turnFailureCategory: ProviderFailureCategory | null = null;
  private turnStartUndelivered = false;
  private promptBusy = false;
  /** Provider diagnostics are held until startup succeeds so an expected unsupported-feature
   * retry does not surface a false session error. */
  private initializationStderr: string[] | null = null;
  private initializationExit: { code: number | null } | null = null;
  private initializing = false;
  private readonly spawn: typeof spawnAgent;
  private readonly kill: typeof killTree;
  private readonly readRolloutProof: typeof readCodexRolloutCompletedCommand;
  /** Every process this instance starts; its owner is each spawn's descendantOwner. */
  private readonly processes: ProviderProcessLedger;
  private readonly deps: { permissionProfile: typeof decideCodexPermissionProfile };
  private readonly initializationRequestTimeoutMs: number;
  private readonly forkRequestTimeoutMs: number;
  private readonly archiveRequestTimeoutMs: number;
  /**
   * The permission-profile base the running app-server carries, or null when it carries none.
   * Bound at spawn, because a profile is selected by config and `turn/start` has no per-turn
   * selection (#1336).
   */
  private permissionProfileBase: CodexPermissionProfileBase | null = null;
  /**
   * Re-derived from the launch argv at every spawn rather than remembered across one, because a
   * resume or a transport restart spawns again from args this driver was handed (#1499).
   */
  private managedWorktreeGuardActive = false;
  /** Effective base launch args (updated if inline guard verification reprovisions or falls back). */
  private activeLaunchBaseArgs: string[];
  /** Full launch args (including isolation and permission-profile args) passed to the current process. */
  private activeLaunchedArgs: string[] = [];
  /** Deferred ADR 0012 inline `hooks/list` verification contract for this driver instance. */
  private guardVerification: CodexDriverGuardVerification | undefined;
  /** Working directory most recently verified by inline `hooks/list` on the current process. */
  private verifiedGuardCwd: string | null = null;
  /**
   * The runner's bwrap boundary, once the launch probe found that Codex's own sandbox cannot start
   * inside it (#3843); null while Codex sandboxes its own commands. Re-probed at every launch.
   */
  private outerSandbox: CodexOuterSandbox | null = null;
  /** The trusted probe argv, or null when this host has none (#3843). */
  private readonly sandboxProbeCommand: () => { argv: string[]; visited: string[] } | null;
  /**
   * Whether a legacy `sandboxPolicy` has already been sent on the CURRENT thread.
   *
   * `turn/start`'s policy is documented as applying to "this turn and subsequent turns", so once a
   * turn sends one it keeps suppressing the profile for the rest of the thread. Omitting the policy
   * on a later turn would therefore leave the thread on the policy it was last given while this
   * driver believed the deny was in force. Once legacy, always legacy — until a new thread.
   *
   * (A thread resumed in a FRESH app-server process is NOT affected: measured on codex-cli 0.155.1,
   * `thread/resume` there reports the configured `activePermissionProfile`, not the policy an
   * earlier process had sent.)
   */
  private threadCarriesLegacySandboxPolicy = false;

  constructor(
    private readonly opts: DriverOptions,
    private readonly cb: DriverCallbacks,
    private readonly imageStager: typeof stagePromptImages = stagePromptImages,
    deps: Partial<{
      spawn: typeof spawnAgent;
      kill: typeof killTree;
      readRolloutProof: typeof readCodexRolloutCompletedCommand;
      permissionProfile: typeof decideCodexPermissionProfile;
      initializationRequestTimeoutMs: number;
      forkRequestTimeoutMs: number;
      archiveRequestTimeoutMs: number;
      turnConfirmationTimeoutMs: number;
      sandboxProbeCommand: () => { argv: string[]; visited: string[] } | null;
    }> = {},
  ) {
    this.sandboxProbeCommand = deps.sandboxProbeCommand ?? (() => codexSandboxProbeCommand());
    this.processes = new ProviderProcessLedger({ cgroup: opts.reviewWriterCgroup, processOwnership: opts.processOwnership });
    this.cwd = opts.review ? prepareCodexReviewWorkingDirectory(opts.cwd) : opts.cwd;
    this.config = opts.config;
    this.activeLaunchBaseArgs = [...opts.args];
    this.guardVerification = opts.codexGuardVerification;
    this.spawn = deps.spawn ?? spawnAgent;
    this.kill = deps.kill ?? killTree;
    this.readRolloutProof = deps.readRolloutProof ?? readCodexRolloutCompletedCommand;
    this.deps = { permissionProfile: deps.permissionProfile ? (launch) => {
      launch.onProcess?.(Promise.resolve(false));
      return deps.permissionProfile!(launch);
    } : decideCodexPermissionProfile };
    this.initializationRequestTimeoutMs = deps.initializationRequestTimeoutMs ?? CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS;
    this.forkRequestTimeoutMs = deps.forkRequestTimeoutMs ?? CODEX_THREAD_FORK_REQUEST_TIMEOUT_MS;
    this.archiveRequestTimeoutMs = deps.archiveRequestTimeoutMs ?? CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS;
    this.turnConfirmationTimeoutMs = deps.turnConfirmationTimeoutMs ?? CODEX_TURN_CONFIRMATION_TIMEOUT_MS;
  }

  /** Send one launch handshake request under the initialization bound (#3099). This returns the
   * peer's own promise, unwrapped: the peer settles a response before it dispatches notifications
   * that followed it in the same chunk, and any intermediate continuation would let those run before
   * the caller installs the thread they belong to. Map failures with initializationFailure. */
  private initializationRequest<T>(peer: JsonRpcPeer, method: string, params: Json): Promise<T> {
    return peer.request<T>(method, params, {
      deadlineAt: Date.now() + this.initializationRequestTimeoutMs,
      failOnDiscardedRecord: true,
    });
  }

  /** A timed-out or discarded handshake request becomes an error naming only its method. Provider
   * errors pass through unchanged. */
  private initializationFailure(error: unknown): unknown {
    const rpc = error as RpcError | undefined;
    if (!rpc?.method) return error;
    if (rpc.requestTimeout) {
      return new CodexAppServerInitializationStalledError(rpc.method, "timeout", this.initializationRequestTimeoutMs);
    }
    if (rpc.discardedRecord) {
      return new CodexAppServerInitializationStalledError(rpc.method, "oversized_record", this.initializationRequestTimeoutMs);
    }
    return error;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  agentSessionId(): string | null {
    return this.threadId;
  }

  lastTurnError(): string | null {
    return this.turnStartError;
  }

  lastTurnFailureCategory(): ProviderFailureCategory | null {
    return this.turnFailureCategory;
  }

  lastPromptUndelivered(): boolean {
    return this.turnStartUndelivered;
  }

  async reconcileCompletedCommand(
    occurrenceId: string,
    command: string,
    fence?: CompletedCommandReconciliationFence,
    onFailure?: (reason: string) => void,
  ): Promise<CompletedCommandReconciliationProof | null> {
    onFailure?.("provider history could not prove command and admission ordering");
    if (!boundedProviderCorrelationId(occurrenceId) ||
        typeof command !== "string" || !command || command.length > 2000 ||
        !boundedProviderCorrelationId(this.threadId)) return null;
    let liveCompletedCommand: { turnId: string; itemId: string } | undefined;
    let liveProjectionRequiresAgreement = false;
    if (this.peer) {
      try {
        const read = await this.peer.request<Json>("thread/read", {
          threadId: this.threadId,
          includeTurns: true,
        });
        if (read?.thread?.id === this.threadId && Array.isArray(read?.thread?.turns)) {
          const matches: CompletedCommandReconciliationProof[] = [];
          const successfulExactCommands: { turnId: string; itemId: string }[] = [];
          const timeline: ProviderEnqueueEvent[] = [];
          let liveSawExactCommand = false;
          let liveSawUnfinishedExactCommand = false;
          let liveSawAdmissionCandidate = false;
          for (const turn of read.thread.turns as Json[]) {
            if (!Array.isArray(turn?.items)) continue;
            const items = (turn.items as Json[]).map((item) => {
              if (item?.type !== "commandExecution" || typeof item.command !== "string") return item;
              const cli = codexCliAdmission(codexCliAdmissionScript(item.command),
                typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "", this.threadId!, turn.id);
              if (!cli) return item.command.includes(" decision consume ") ? {
                id: item.id, type: "mcpToolCall", server: "wollipog", tool: "consume_workflow_decision",
                arguments: null, status: item.status,
              } : item;
              // Normalize provider-owned CLI input/output into the same admission timeline as MCP.
              // The command's success and exact provider coordinates remain mandatory.
              return { id: item.id, type: "mcpToolCall", server: "wollipog", tool: "consume_workflow_decision",
                arguments: { occurrenceId: cli.occurrenceId, action: { kind: "pr_merge_enqueue", command: cli.command } },
                status: item.status, error: item.exitCode === 0 && cli.approved ? null : "unproven CLI admission",
                result: { content: [{ text: JSON.stringify({ decision: { occurrenceId: cli.occurrenceId,
                  status: "approved", actionAdmission: { kind: "pr_merge_enqueue", command: cli.command } } }) }] } };
            });
            const turnSawAdmissionCandidate = items.some((candidate) =>
              candidate?.type === "mcpToolCall" && candidate?.server === "wollipog" &&
              candidate?.tool === "consume_workflow_decision");
            for (const [index, item] of items.entries()) {
              if (workflowActionAdmissionBoundary(item, command)) {
                if (completedWorkflowActionAdmission(item, occurrenceId, command)) {
                  timeline.push({ kind: "admission", own: true, turnId: turn?.id, itemId: item?.id });
                } else if (item?.arguments?.occurrenceId !== occurrenceId) {
                  timeline.push({ kind: "admission", own: false, turnId: turn?.id, itemId: item?.id });
                }
                continue;
              }
              if (item?.type !== "commandExecution" || typeof item?.command !== "string") continue;
              const logicalCommand = codexProviderShellScript(item.command) ?? item.command;
              if (logicalCommand !== command) continue;
              liveSawExactCommand = true;
              if (item.status === "inProgress") liveSawUnfinishedExactCommand = true;
              // The provider owns this item and its terminal exit status. The surrounding turn
              // may still be waiting for reconciliation; requiring it to finish creates a cycle.
              // Failed/interrupted/unknown turns remain ineligible, as do nonterminal items.
              const eligible = boundedProviderCorrelationId(turn?.id) &&
                (turn?.status === "completed" || turn?.status === "inProgress") &&
                (turn?.itemsView == null || turn.itemsView === "full") && item?.status === "completed" &&
                item?.exitCode === 0 && boundedProviderCorrelationId(item?.id);
              // An ineligible command that still exited 0 may have enqueued, so ordering counts it.
              if (item?.status === "completed" && item?.exitCode === 0) {
                timeline.push({ kind: "command", eligible, turnId: turn?.id, itemId: item?.id });
              }
              if (!eligible) continue;
              successfulExactCommands.push({ turnId: turn.id, itemId: item.id });
              const admissionCandidates = items.slice(0, index).filter((candidate) =>
                candidate?.type === "mcpToolCall" && candidate?.server === "wollipog" &&
                candidate?.tool === "consume_workflow_decision");
              if (turnSawAdmissionCandidate) liveSawAdmissionCandidate = true;
              const admissions = admissionCandidates.filter((candidate) =>
                completedWorkflowActionAdmission(candidate, occurrenceId, command));
              if (admissions.length !== 1 || !boundedProviderCorrelationId(admissions[0]?.id)) continue;
              matches.push({
                commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
                providerThreadId: this.threadId,
                providerTurnId: turn.id,
                providerAdmissionItemId: admissions[0].id,
                providerItemId: item.id,
              });
            }
          }
          // An additional invocation can still become a second success. Do not select a
          // completed proof while that duplicate is unfinished, including via a receipt fence.
          if (liveSawUnfinishedExactCommand) {
            onFailure?.("provider history contains an unfinished exact command");
            return null;
          }
          const admissionFailure = () => {
            const own = timeline.findIndex((event) => event.kind === "admission" && event.own);
            const firstCommand = timeline.findIndex((event) => event.kind === "command");
            if (own === -1) return liveSawAdmissionCandidate
              ? "provider history fenced by another admission or an unproven admission"
              : "provider history admission not found";
            if (firstCommand !== -1 && own > firstCommand &&
                !timeline.slice(own + 1).some((event) => event.kind === "command")) {
              return "provider history admission found after the command";
            }
            return "provider history fenced by another admission or ambiguous command ordering";
          };
          if (matches.length !== 0) {
            // A same-head re-enqueue leaves an earlier successful command behind its own admission
            // (#3991), so a count cannot decide; provider order ties the landed command to this one.
            const landed = landedCommandForAdmission(timeline);
            const match = landed && matches.find((candidate) =>
              candidate.providerTurnId === landed.turnId && candidate.providerItemId === landed.itemId);
            if (!match || (fence && (fence.providerThreadId !== this.threadId ||
                fence.providerTurnId !== match.providerTurnId || fence.providerItemId !== match.providerItemId))) {
              onFailure?.(admissionFailure());
              return null;
            }
            return match;
          }
          if (fence && fence.providerThreadId === this.threadId &&
              boundedProviderCorrelationId(fence.providerTurnId) &&
              boundedProviderCorrelationId(fence.providerItemId) && successfulExactCommands.length === 1) {
            const [completed] = successfulExactCommands;
            if (completed?.turnId === fence.providerTurnId && completed.itemId === fence.providerItemId) {
              return {
                commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
                providerThreadId: this.threadId,
                providerTurnId: completed.turnId,
                providerItemId: completed.itemId,
              };
            }
          }
          // A failed, interrupted, ambiguous, fenced, or explicitly mismatched live item remains
          // authoritative. Old CLI admissions are the one exception: thread/read retains their
          // successful command but cannot project the admission as an MCP tool call. Let the
          // append-only rollout independently recover that admission, then require its exact
          // provider turn/item coordinates to agree with the successful live command below.
          if (liveSawExactCommand) {
            if (fence || liveSawAdmissionCandidate || successfulExactCommands.length !== 1) {
              onFailure?.(successfulExactCommands.length === 0
                ? "provider history did not prove successful completion of the exact command"
                : successfulExactCommands.length > 1
                  ? "provider history contains ambiguous repeated successful exact commands"
                  : admissionFailure());
              return null;
            }
            liveProjectionRequiresAgreement = true;
            liveCompletedCommand = successfulExactCommands[0]!;
          }
        }
      } catch {
        // The append-only rollout below is the restart/compaction-safe provider history source.
      }
    }
    const inheritedCodexHome = this.opts.context.kind === "native" ? process.env.CODEX_HOME : undefined;
    const effectiveHome = this.opts.env.HOME ??
      (this.opts.context.kind === "native" ? process.env.HOME : undefined);
    const defaultCodexHome = effectiveHome
      ? this.opts.context.kind === "wsl"
        ? posix.isAbsolute(effectiveHome) ? posix.join(effectiveHome, ".codex") : undefined
        : isAbsolute(effectiveHome) ? join(effectiveHome, ".codex") : undefined
      : undefined;
    const configuredCodexHome = this.opts.env.CODEX_HOME ?? inheritedCodexHome ??
      defaultCodexHome;
    // A private bwrap transcript bind exists at a different host path than CODEX_HOME/sessions.
    // Use only the runner-attested exact bind, never search neighboring accounts or sessions.
    const transcriptBind = this.opts.context.kind === "native" && this.opts.isolation?.backend === "bwrap" && configuredCodexHome
      ? this.opts.isolation.writableBinds?.filter((bind) => bind.target === join(configuredCodexHome, "sessions")) : undefined;
    const rolloutHome = transcriptBind?.length === 1 ? dirname(transcriptBind[0]!.source) : configuredCodexHome;
    const proof = await this.readRolloutProof(
      this.opts.context,
      rolloutHome,
      this.threadId,
      occurrenceId,
      command,
      fence,
      (reason) => { onFailure?.(reason); },
    );
    if (!liveProjectionRequiresAgreement) return proof;
    if (!liveCompletedCommand) return null;
    const commandDigest = createHash("sha256").update(command, "utf8").digest("hex");
    return proof?.commandDigest === commandDigest && proof.providerThreadId === this.threadId &&
        proof.providerTurnId === liveCompletedCommand.turnId &&
        proof.providerItemId === liveCompletedCommand.itemId &&
        boundedProviderCorrelationId(proof.providerAdmissionItemId) &&
        proof.providerAdmissionItemId !== proof.providerItemId
      ? proof : null;
  }

  private readonly pendingAdmissionItems = new Map<string, Json>();

  workflowActionAdmissionRefusal(occurrenceId: string, commandDigest: string): string | null {
    const refusal = 'Use the consume_workflow_decision MCP tool or one standalone literal "$WOLLIPOG_CLI" decision consume <id> --snapshot \'<json>\' [--action \'<json>\'] --json command; the snapshot must be inline literal JSON.';
    const items = [...this.pendingAdmissionItems.values()];
    // The arming request has no provider item id. With multiple running root commands we
    // cannot tell whether the request came from the supported item or an opaque wrapper.
    if (items.length > 1) return `Admission input is ambiguous while multiple root tools are running; wait for the other tools to finish and retry. ${refusal}`;
    if (!this.turnId || items.length !== 1) return refusal;
    const item = items[0]!;
    if (!boundedProviderCorrelationId(item.id)) return refusal;
    const input = item.type === "commandExecution"
      ? typeof item.command === "string" ? codexCliAdmissionInput(codexCliAdmissionScript(item.command)) : null
      : item.arguments;
    if (input?.occurrenceId !== occurrenceId) return refusal;
    // MCP proof requires the explicit action; only CLI proof derives an omitted --action
    // from its completed provider response.
    if (item.type === "mcpToolCall" && input.action === undefined) return refusal;
    if (input.action !== undefined && (input.action?.kind !== "pr_merge_enqueue" ||
        typeof input.action.command !== "string" ||
        createHash("sha256").update(JSON.stringify({ kind: "pr_merge_enqueue", command: input.action.command }), "utf8").digest("hex") !== commandDigest)) return refusal;
    return null;
  }

  agentTurnId(): string | null {
    return this.turnId ?? this.lastTurnId;
  }

  canRequestPromptSuggestion(): boolean {
    return !this.threadSampleUnsupported && !this.disposed && !this.opts.review && !!this.peer && !!this.threadId &&
      codexThreadSampleVersion(this.serverIdentity);
  }

  providerActivitySettled(signal?: AbortSignal): Promise<boolean> {
    return this.background()?.settled(signal) ?? Promise.resolve(true);
  }

  /** `thread/sample` (experimental) answers from a hidden copy of the thread, so the conversation, its
   * token counters and its turns stay as they are, and Codex runs no tool for it (#5539). */
  async requestPromptSuggestion({ prompt, signal }: PromptSuggestionRequest): Promise<PromptSuggestionAnswer> {
    const peer = this.peer;
    const turnId = this.lastTurnId;
    if (!peer || !turnId || this.promptBusy || signal.aborted || !this.canRequestPromptSuggestion()) return { text: null };
    // Read now: by the time an answer arrives the next turn may run under another configuration.
    const attribution = this.eventModel();
    const serviceTier = this.usageServiceTier ?? this.config.serviceTier ?? "default";
    let requestId: number | undefined;
    const cancel = () => {
      // Codex answers the canceled request itself; nothing waits for this one.
      void peer.request("thread/sample/cancel", { requestId }, { deadlineAt: Date.now() + 5_000 }).catch(() => {});
    };
    let response: Json;
    try {
      const answered = peer.request<Json>("thread/sample", {
        threadId: this.threadId, expectedTurnId: turnId, prompt, effort: "low", disableMcp: true,
        threadSource: "wollipog_prompt_suggestion",
        // The caller's limit cancels it first. This only forgets a request a broken server never answers.
      }, { deadlineAt: Date.now() + THREAD_SAMPLE_ABANDON_MS, onId: (id) => { requestId = id; } });
      signal.addEventListener("abort", cancel, { once: true });
      response = await answered;
    } catch (error) {
      if (threadSampleRefused(error)) this.threadSampleUnsupported = true;
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    const counts = [response?.inputTokens, response?.cachedInputTokens, response?.outputTokens];
    if (typeof response?.sourceTurnId !== "string" || (response.text !== null && typeof response.text !== "string") ||
        !counts.every((count) => count === null || (Number.isSafeInteger(count) && count >= 0))) {
      this.threadSampleUnsupported = true;
      throw new Error("thread/sample answered in an unknown shape");
    }
    const [input, cached, output] = counts as Array<number | null>;
    return {
      text: response.sourceTurnId === turnId ? response.text : null,
      ...(input || cached || output ? { usage: {
        inputTokens: input ?? 0, outputTokens: output ?? 0, cachedInputTokens: cached ?? 0, ...attribution,
        pricingContext: { ...(input ? { requestInputTokens: input } : {}), serviceTier },
      } } : {}),
    };
  }

  async forkSession(lastTurnId: string, cwd: string): Promise<string> {
    if (!this.peer || !this.threadId) throw new Error("Codex app-server thread is not ready to fork");
    const res = await this.boundedRequest<Json>("thread/fork", {
      threadId: this.threadId,
      lastTurnId,
      cwd,
      ...configuredServiceTier(this.config, this.opts.capabilities),
    }, this.forkRequestTimeoutMs);
    const id = res?.thread?.id;
    if (typeof id !== "string" || !id) throw new Error("Codex fork did not return a thread id");
    return id;
  }

  async archiveSession(threadId: string): Promise<void> {
    if (!this.peer) throw new Error("Codex app-server is not running");
    await this.boundedRequest("thread/archive", { threadId }, this.archiveRequestTimeoutMs);
  }

  /** Send a request that fails with a method-named error once its bound passes (#3146). A live
   * session may stream large records meanwhile, so a discarded record does not fail it early.
   * Provider errors pass through unchanged. */
  private async boundedRequest<T>(method: string, params: Json, timeoutMs: number): Promise<T> {
    try {
      return await this.peer!.request<T>(method, params, { deadlineAt: Date.now() + timeoutMs });
    } catch (error) {
      if ((error as RpcError | undefined)?.requestTimeout) throw new CodexAppServerRequestStalledError(method, timeoutMs);
      throw error;
    }
  }

  setConfig(config: SessionConfig): void {
    this.config = config;
  }

  commandApproval(): CommandApproval {
    // Until Codex confirms the turn, or once it is interrupted, nothing says a request would be heard.
    return this.activeSteeringTurnId() && !this.cancelled ? codexCommandApproval(this.turnApprovalPolicy) : "unknown";
  }

  private reconcileServiceTier(serviceTier: string | null): void {
    this.routingServiceTier = serviceTier ?? "default";
    this.config = { ...this.config, serviceTier: serviceTier ?? undefined };
    this.cb.onServiceTierResolved?.(serviceTier);
  }

  private emitProviderStderr(text: string): void {
    if (this.initializationStderr) this.initializationStderr.push(text);
    else this.cb.onStderr(text);
  }

  private flushInitializationStderr(): void {
    for (const line of this.initializationStderr ?? []) this.cb.onStderr(line);
    this.initializationStderr = [];
  }

  private takeInitializationExit(): { code: number | null } | null {
    const exit = this.initializationExit;
    this.initializationExit = null;
    return exit;
  }
  private async startAppServer(enableDefaultModeQuestions: boolean): Promise<void> {
    this.inferenceLaunch += 1;
    this.inferenceHttpFallback = false;
    this.inferenceUnattributedFallback = false;
    this.inferenceSubagentFallbacks.clear();
    this.inferenceConfiguration = null;
    // Same rule as the exec driver: the coupled preset always isolates configured MCP servers, and
    // the additive role does so exactly when Integration Isolation is enabled. Only the additive
    // shape exempts servers the agent definition's own launch arguments declare (ADR 0011); the
    // preset's audited boundary keeps nothing but Wollipog's entry.
    const presetPermissions = this.config.permissionMode === "orchestrator";
    // A review session (#3368) isolates every server, with no exemption: an empty `mcp_servers`
    // table does not remove servers from the user's or the checkout's configuration.
    const isolationArgs = presetPermissions || this.opts.orchestrator?.integrationIsolation === true || this.opts.review
      ? await this.processes.observe((observer) => codexOrchestratorMcpArgs({ ...this.opts, ...observer }, this.cwd, {}, !presetPermissions && !this.opts.review,
        this.opts.review === true)) : [];
    if (this.disposed) throw new Error("session disposed before provider launch");
    // #1336: bind the permission profile to the mode this app-server starts under. A profile is
    // selected by config, and `turn/start` carries no per-turn selection, so the base is fixed for
    // the life of the process; a turn whose mode it does not express keeps its legacy policy
    // instead (see `buildCodexTurnParams`). The Orchestrator preset is excluded deliberately: its
    // policy has non-default writable roots that no projection reads back.
    // Without a runner hook state directory there is nothing to deny, and the launch is exactly
    // what it was before #1336 — including its timing, so nothing is awaited.
    //
    // The proof can take seconds, so a Stop that lands meanwhile must not be followed by a spawn.
    // `cancel()` advances `promptGeneration`; the per-prompt `cancelled` flag is NOT used, because
    // it can still be set from an earlier turn.
    const generationBeforeProof = this.promptGeneration;
    const profile = !this.opts.hookStateDir ? null : await this.processes.observe((observer) => this.deps.permissionProfile({
      ...observer,
      command: this.opts.command,
      args: [...this.activeLaunchBaseArgs, ...isolationArgs],
      // Every turn sends its policy explicitly, so that is the legacy launch to reproduce.
      legacy: { kind: "explicit", permissionMode: this.config.permissionMode },
      env: { ...process.env, ...this.opts.env },
      nativeHostLaunch: this.opts.context.kind === "native" && !this.opts.isolation,
      hookStateDir: this.opts.hookStateDir,
      runtimeDirectory: this.opts.codexRuntimeDirectory,
      cwd: this.cwd,
    }));
    if (profile && (this.disposed || this.promptGeneration !== generationBeforeProof)) {
      throw new Error("session disposed before provider launch");
    }
    this.permissionProfileBase = profile?.active ? profile.base : null;
    const launchArgs = profile?.active ? profile.args : [...this.activeLaunchBaseArgs, ...isolationArgs];
    this.activeLaunchedArgs = [...launchArgs];
    // When inline verification is required, keep guardActive=false until `hooks/list` on this
    // live app-server proves enabled + trusted (+ foreign-hook isolation) before `thread/start`.
    this.managedWorktreeGuardActive = this.guardVerification ? false : codexGuardActiveInArgs(launchArgs);
    this.verifiedGuardCwd = null;
    this.processes.assertOpen();
    const child = this.processes.launch(this.spawn, {
      command: this.opts.command,
      args: codexAppServerArgs(launchArgs, enableDefaultModeQuestions),
      cwd: this.cwd,
      env: this.opts.env,
      context: this.opts.context,
      // Same billing guard as the exec driver: subscription auth reads ~/.codex/auth.json;
      // only the daemon-inherited key is scrubbed, an explicit agent-config env wins.
      scrubInheritedEnv: ["OPENAI_API_KEY"],
      isolation: this.opts.isolation,
      containerAgentLaunch: true,
      cloudAgentLaunch: true,
      descendantOwner: this.processes.owner,
      descendantMarker: this.opts.descendantMarker,
    });
    this.child = child;
    const peer = new JsonRpcPeer(child.stdin, child.stdout, (err) => this.emitProviderStderr(`transport: ${err.message}`));
    this.peer = peer;

    child.stderr.setEncoding("utf8");
    const onStderrLine = (line: string) => {
      if (this.disposed || this.child !== child) return;
      const s = line.trim();
      if (s && !/DeprecationWarning|trace-deprecation/.test(s)) {
        const fallback = codexHttpFallbackWarning(s);
        if (fallback) this.reportInferenceHttpFallback("unattributed");
        if (isProviderAuthenticationFailure(s)) this.signalAuthenticationFailure();
        else if (!fallback) this.emitProviderStderr(s);
      }
    };
    // Provider warnings can be split across arbitrary stdio chunks. Frame before matching so
    // neither a partial prefix nor its sensitive error suffix reaches durable diagnostics.
    const stderrLines = new BoundedNdjsonBuffer(onStderrLine, () => {
      if (!this.disposed && this.child === child) this.emitProviderStderr(JSON.stringify({
        event: "codex_diagnostic_discarded", reason: "oversized_line",
      }));
    }, 64 * 1024);
    let discardingAuthenticationTail = false;
    child.stderr.on("data", (text: string) => {
      if (this.disposed || this.child !== child) return;
      if (discardingAuthenticationTail) {
        const newline = text.indexOf("\n");
        if (newline < 0) return;
        text = text.slice(newline + 1);
        discardingAuthenticationTail = false;
      }
      // Retain the previous whole-chunk authentication recognition: credential context may
      // occupy a different line from 401/Unauthorized. Never emit any part of a matched chunk.
      if (isProviderAuthenticationFailure(text)) {
        stderrLines.reset();
        // A suppressed chunk can end inside a credential. Drop its continuation without
        // buffering or reclassifying it, including on exit, until the line boundary returns.
        discardingAuthenticationTail = !text.endsWith("\n");
        this.signalAuthenticationFailure();
        if (codexHttpFallbackWarning(text.trim())) this.reportInferenceHttpFallback("unattributed");
        return;
      }
      stderrLines.push(text);
    });
    const finishChild = (code: number | null, reason: string, spawnError?: Error) => {
      onStderrLine(stderrLines.takeTrailing());
      peer.dispose(reason);
      // A rejected feature probe can be replaced before its delayed error/close event arrives.
      // Only the current launch may tear down session state or report an exit.
      if (this.peer !== peer && this.child !== child) return;
      if (spawnError) this.emitProviderStderr(`spawn error: ${spawnError.message}`);
      // The persistent server is gone: drop our handles so a later prompt() fails fast
      // instead of parking a turn/start request that never settles.
      if (this.peer === peer) this.peer = null;
      this.activity?.close();
      if (this.child === child) this.child = null;
      this.declinePendingRequests();
      this.closeTurnUsage();
      this.settleTurn(this.cancelled ? "cancelled" : this.turnResolve ? "refusal" : this.turnStop);
      // Tell SessionManager the process died (it removes the session and marks it failed),
      // unless this exit was our own dispose()/restart.
      if (!this.disposed) {
        if (this.initializing) this.initializationExit = { code };
        else this.cb.onExit(code);
      }
    };
    // POSIX spawn failures are asynchronous `error` events and may never emit `close`. Without an
    // explicit listener, one missing executable or cwd becomes a process-fatal uncaughtException.
    child.on("error", (error: Error) => {
      finishChild(null, `codex app-server spawn error: ${error.message}`, error);
    });
    // JSON-RPC stdout may still contain a response or final notification when
    // `exit` fires. Tear the peer down only at the post-stdio `close` boundary.
    child.on("close", (code) => {
      finishChild(code, "codex app-server exited");
    });

    this.registerHandlers(peer);
    let initialized: Json;
    try {
      initialized = await this.initializationRequest<Json>(peer, "initialize", {
        clientInfo: { name: "wollipog", version: "0.4.0" },
        capabilities: { experimentalApi: true },
      });
    } catch (error) {
      const failure = this.initializationFailure(error);
      const stalled = failure instanceof CodexAppServerInitializationStalledError;
      if (this.opts.isolation?.backend === "wsl-bwrap") {
        try {
          await waitForWslProviderAttemptTeardown(child, this.kill);
        } catch (teardownError) {
          // A refused teardown still names the stalled method instead of replacing it.
          if (!stalled) throw teardownError;
          throw new WslProviderAttemptTeardownError(`${failure.message}; ${(teardownError as Error).message}`);
        } finally {
          // That teardown killed a provider whose handshake stalled. Its exit is ours, not a crash:
          // reporting it through onExit would hand held prompts to crash recovery, which relaunches
          // into the same stall instead of settling them as never sent (#3099).
          if (stalled) this.initializationExit = null;
        }
      }
      throw failure;
    }
    this.serverIdentity = diagnosticValue(initialized?.userAgent);
    peer.notify("initialized", {});
    if (this.guardVerification) {
      await this.verifyInlineCodexGuard(peer, child, launchArgs, this.guardVerification, initialized?.userAgent);
    }
  }

  private async verifyInlineCodexGuard(
    peer: JsonRpcPeer,
    child: AgentProcess | null,
    launchArgs: readonly string[],
    verification: CodexDriverGuardVerification,
    userAgent: unknown,
    cwd = this.cwd,
  ): Promise<void> {
    let failureReason: string | null = null;
    try {
      if (!codexGuardActiveInArgs(launchArgs)) {
        failureReason = "launch arguments no longer carry an active hash-trusted runner guard";
      } else {
        const result = await this.initializationRequest<Json>(peer, "hooks/list", { cwds: [cwd] });
        const entries = parseCodexHookEntries({ result });
        const inventory = verification.isolateForeignHooks
          ? codexHookIsolationVerdict(entries, verification.guardCommand)
          : codexHookInventoryVerdict(entries, verification.guardCommand);
        if (!inventory.ok) {
          failureReason = inventory.reason;
        } else {
          const trusted = codexHookTrustVerdict(entries, verification.guardCommand, true);
          if (!trusted.ok) failureReason = trusted.reason;
        }
      }
    } catch (error) {
      failureReason = error instanceof Error ? error.message : String(error);
    }
    if (failureReason === null) {
      this.managedWorktreeGuardActive = true;
      this.verifiedGuardCwd = cwd;
      verification.log?.(JSON.stringify({
        event: "codex_managed_worktree_guard_provisioned",
        sessionId: verification.sessionId,
        entryPoint: "structured",
        mechanism: "trusted-hash",
        verification: "inline",
        source: verification.source,
        codexVersion: codexHookTrustVersion(userAgent) ?? null,
        replacedExplicitBypass: verification.replacedExplicitBypass,
      }));
      return;
    }
    // Fail closed strictly BEFORE `thread/start`: kill the unverified process so no turn or
    // foreign hook can ever execute on it.
    this.managedWorktreeGuardActive = false;
    this.verifiedGuardCwd = null;
    if (child && this.child === child) this.child = null;
    if (this.peer === peer) this.peer = null;
    peer.dispose(`inline Codex guard verification failed: ${failureReason}`);
    if (child) {
      if (this.opts.isolation?.backend === "wsl-bwrap") {
        await waitForWslProviderAttemptTeardown(child, this.kill).catch(() => undefined);
      } else {
        this.kill(child);
      }
    }
    throw new CodexInlineGuardVerificationError(failureReason, verification);
  }

  async initialize(): Promise<void> {
    this.initializing = true;
    this.initializationStderr = [];
    this.initializationExit = null;
    let enableDefaultModeQuestions = true;
    let retriedLiveGuard = false;
    let fellBackUnguarded = false;
    try {
      while (true) {
        try {
          await this.startAppServer(enableDefaultModeQuestions);
          break;
        } catch (error) {
          if (error instanceof CodexInlineGuardVerificationError && !this.disposed) {
            this.initializationStderr = [];
            this.initializationExit = null;
            if (error.verification.source === "prewarmed-slot" && error.verification.reprovisionLive && !retriedLiveGuard) {
              retriedLiveGuard = true;
              const reprovisioned = await this.processes.observe((observer) =>
                error.verification.reprovisionLive!(observer.onProcess),
              );
              if (this.disposed) throw error;
              if (reprovisioned.guardVerification) {
                this.activeLaunchBaseArgs = [...reprovisioned.args];
                this.guardVerification = reprovisioned.guardVerification;
                continue;
              }
              if (reprovisioned.guardActive) {
                this.activeLaunchBaseArgs = [...reprovisioned.args];
                this.guardVerification = undefined;
                continue;
              }
            }
            if (!fellBackUnguarded) {
              fellBackUnguarded = true;
              error.verification.log?.(
                `Codex managed worktree guard ${error.verification.sessionId}: inline verification failed ` +
                `(${error.message}); continuing unguarded with escalations routed to user`,
              );
              this.activeLaunchBaseArgs = [...error.verification.fallbackArgs];
              this.guardVerification = undefined;
              this.managedWorktreeGuardActive = false;
              continue;
            }
            throw error;
          }
          const startupDiagnostics = this.initializationStderr.join("\n");
          if (!enableDefaultModeQuestions || error instanceof WslProviderAttemptTeardownError || this.disposed ||
              !defaultModeQuestionFeatureUnsupported(startupDiagnostics)) {
            this.flushInitializationStderr();
            throw error;
          }
          // Unsupported Codex versions have already exited after rejecting the flag. Their close
          // callback normally clears the exact child/peer handles. A transport error can reject the
          // initialize request before close, so explicitly stop that probe before replacing it; its
          // identity-guarded close callback cannot tear down the fallback launch.
          const rejectedChild = this.child;
          this.child = null;
          this.peer = null;
          if (rejectedChild) this.kill(rejectedChild);
          this.initializationStderr = [];
          this.initializationExit = null;
          this.cb.onStderr(
            "Codex does not support " + DEFAULT_MODE_QUESTION_FEATURE +
              "; continuing without Default-mode structured questions.",
          );
          enableDefaultModeQuestions = false;
        }
      }
      this.flushInitializationStderr();
    } catch (error) {
      this.flushInitializationStderr();
      throw error;
    } finally {
      const initializationExit = this.takeInitializationExit();
      this.initializationStderr = null;
      this.initializationExit = null;
      this.initializing = false;
      if (initializationExit && !this.disposed) this.cb.onExit(initializationExit.code);
    }
  }

  /**
   * Prove, before any thread exists, that Codex can sandbox a command the way this session's
   * turns will ask it to (#3843). Inside the runner's own bwrap boundary, a host that restricts
   * unprivileged user namespaces stops Codex's nested bubblewrap, and every command would then
   * fail and escalate. There the boundary is already the sandbox, so turns hand it the job.
   * Anywhere else the launch fails with a typed reason. Native Linux only: the nested case is
   * bubblewrap's, and other contexts keep their behavior.
   */
  private async probeCommandSandbox(peer: JsonRpcPeer): Promise<void> {
    this.outerSandbox = null;
    if (process.platform !== "linux" || this.opts.context.kind !== "native" || this.opts.review) return;
    const isolation = this.opts.isolation;
    const bwrap = isolation?.backend === "bwrap" ? isolation : undefined;
    const turn = buildCodexTurnParams(this.config, null, this.cwd, [], this.opts.capabilities,
      this.opts.managedWorktreeProtections?.() ?? [], this.permissionProfileBase, this.managedWorktreeGuardActive,
      bwrap?.protectedWorktree?.ownedWorktrees, bwrap?.projectSharedWritableRoots, null, this.opts.codexRuntimeDirectory);
    const policy = turn.sandboxPolicy;
    // No sandbox of Codex's own to start; omitting the policy probes the profile the launch carries.
    if (policy?.type === "dangerFullAccess") return;
    // Nothing the session can write may decide the outcome: the probe is a root-owned system
    // program by absolute path, outside every root this boundary makes writable, run with a fixed
    // PATH and no loader overrides. Without one the probe does not run, and nothing changes.
    const command = this.sandboxProbeCommand();
    const writableRoots = bwrap ? [this.cwd, ...(bwrap.writableBinds ?? []).map((bind) => bind.target),
      ...(bwrap.protectedWorktree ? [bwrap.protectedWorktree.path, ...bwrap.protectedWorktree.gitWritableRoots,
        ...(bwrap.protectedWorktree.ownedWorktrees ?? []).flatMap((owned) => [owned.path, owned.gitAdmin])] : []),
      ...(bwrap.projectSharedWritableRoots ?? [])] : [this.cwd];
    // A host with no trusted `printf` (such as a runner inside a user namespace, where root's files
    // read as unmapped) is a host property and stays quiet; a boundary that makes it writable is not.
    if (!command) return;
    if (command.visited.some((path) => probeExecutableWritable(path, writableRoots))) {
      this.cb.onStderr(JSON.stringify({ event: "codex_command_sandbox_probe_inconclusive", reason: "probe_command_writable" }));
      return;
    }
    let probe: CodexCommandSandboxProbe;
    try {
      probe = codexCommandSandboxProbe(await peer.request<Json>("command/exec", {
        command: command.argv, cwd: this.cwd, env: { ...CODEX_SANDBOX_PROBE_ENV }, timeoutMs: CODEX_COMMAND_SANDBOX_PROBE_TIMEOUT_MS,
        ...(policy ? { sandboxPolicy: policy } : {}),
      }, { deadlineAt: Date.now() + CODEX_COMMAND_SANDBOX_PROBE_TIMEOUT_MS + 5_000 }));
    } catch (error) {
      if (this.disposed) throw error;
      // An App Server without `command/exec`, or one that stalls on it, proves nothing either way:
      // the session keeps the behavior it had before this probe existed. Only a stall is unusual.
      if ((error as RpcError | undefined)?.requestTimeout) {
        this.cb.onStderr(JSON.stringify({ event: "codex_command_sandbox_probe_inconclusive", reason: "timeout" }));
      }
      return;
    }
    if (probe.outcome !== "failed") return;
    // Any other failure is neither one the boundary is known to stand in for nor proof that the
    // sandbox cannot start (the probe command itself could misbehave on an unusual host, CR-2.1), so
    // the turns keep Codex's own policy, as before this probe existed, and it is only reported.
    if (!probe.namespaceDenied) {
      this.cb.onStderr(JSON.stringify({ event: "codex_command_sandbox_unavailable", reason: probe.reason }));
      return;
    }
    if (!bwrap) throw new CodexCommandSandboxUnavailableError(probe.reason);
    this.outerSandbox = { network: bwrap.network };
    // A security-relevant downgrade of Codex's own sandbox, so it is always reported.
    this.cb.onStderr(JSON.stringify({
      event: "codex_command_sandbox_outer_boundary", reason: probe.reason, network: bwrap.network,
    }));
  }

  async newSession(cwd: string): Promise<string> {
    this.cwd = this.opts.review ? prepareCodexReviewWorkingDirectory(cwd) : cwd;
    await this.reconcilePlugins("session_start");
    if (this.disposed || !this.peer) throw new Error("codex app-server is not running");
    if (this.guardVerification && this.verifiedGuardCwd !== this.cwd) {
      await this.verifyInlineCodexGuard(this.peer, this.child, this.activeLaunchedArgs, this.guardVerification, undefined, this.cwd);
    }
    const peer = this.peer;
    await this.probeCommandSandbox(peer);
    const resumeId = this.opts.resumeId;
    // Keep mutable upload authorization in each current turn, never in persisted developer
    // instructions. Codex may replay stale developer text after a cold resume/fork (#19045).
    // This also preserves layered and thread-specific provider instructions without replacing them.
    this.artifactPromptGuidance = this.opts.artifactGuidance;
    let res: Json;
    try {
      if (resumeId) {
        const read = await this.initializationRequest<Json>(peer, "thread/read", { threadId: resumeId, includeTurns: false });
        const readId = read?.thread?.id;
        if (readId !== resumeId) {
          throw new CodexAppServerResumeError(
            `Codex returned thread ${String(readId)} while validating ${resumeId}`,
            resumeId,
            false,
          );
        }
        if (read?.thread?.status?.type === "active") {
          throw new CodexAppServerResumeError(
            `Codex thread ${resumeId} is already active in another app-server`,
            resumeId,
            true,
          );
        }
        res = await this.initializationRequest<Json>(peer, "thread/resume", {
          threadId: resumeId,
          // The runner owns transcript history; full turn hydration can exceed the RPC frame limit.
          excludeTurns: true,
          ...configuredServiceTier(this.config, this.opts.capabilities),
        });
      } else {
        res = await this.initializationRequest<Json>(peer, "thread/start", {
          cwd: this.cwd,
          ...configuredServiceTier(this.config, this.opts.capabilities),
          ...(this.opts.review ? codexReviewThreadParams(cwd) : {}),
        });
      }
    } catch (caught) {
      const err = this.initializationFailure(caught);
      if (err instanceof CodexAppServerResumeError) throw err;
      if (resumeId) throw resumeError(resumeId, err);
      throw err;
    }
    const actualId = res?.thread?.id;
    if (typeof actualId !== "string" || !actualId) {
      if (resumeId) throw new CodexAppServerResumeError(`Codex resumed thread ${resumeId} without returning its id`, resumeId, false);
      throw new Error("Codex started a thread without returning its id");
    }
    if (resumeId && actualId !== resumeId) {
      throw new CodexAppServerResumeError(
        `Codex returned thread ${actualId} while resuming ${resumeId}`,
        resumeId,
        false,
      );
    }
    this.activity?.close();
    this.activity = undefined;
    this.threadId = actualId;
    if (resumeId) this.background()?.hint(actualId);
    this.threadCarriesLegacySandboxPolicy = false;
    await this.observeInferenceConfiguration(res?.modelProvider, resumeId ? "thread_resume" : "thread_start");
    this.refreshSkillCatalog();
    if (typeof res?.serviceTier === "string" && res.serviceTier) this.reconcileServiceTier(res.serviceTier);
    else if (res?.serviceTier === null) this.reconcileServiceTier(null);
    return actualId;
  }

  private async observeInferenceConfiguration(providerId: unknown, entryPoint: "thread_start" | "thread_resume"): Promise<void> {
    const peer = this.peer;
    if (!peer) return;
    let config: unknown;
    // OpenAI's built-in setting is native and immutable. Only custom definitions need a read;
    // an old/unresponsive server must not hold a session open just to produce a diagnostic.
    if (typeof providerId === "string" && providerId && providerId !== "openai") {
      try {
        const result = await peer.requestWithDeadline<Json>("config/read", { cwd: this.cwd, includeLayers: false }, Date.now() + 1_000);
        config = result?.config;
      } catch { /* Do not log a provider-controlled config error or claim known transport. */ }
    }
    if (this.disposed || this.peer !== peer) return;
    this.inferenceConfiguration = codexInferenceConfiguration(providerId, config, this.serverIdentity);
    this.cb.onStderr(JSON.stringify({
      event: "codex_inference_transport", entryPoint, launch: this.inferenceLaunch, phase: "configuration",
      ...this.inferenceConfiguration, observedTransport: this.inferenceHttpFallback ? "http" : "unverified",
    }));
  }

  private reportInferenceHttpFallback(scope: "root" | "subagent" | "unattributed" = "root", subagentThread?: string): void {
    if (scope === "unattributed") {
      if (this.inferenceUnattributedFallback) return;
      this.inferenceUnattributedFallback = true;
    } else if (scope === "subagent" && subagentThread) {
      if (this.inferenceSubagentFallbacks.has(subagentThread)) return;
      this.inferenceSubagentFallbacks.add(subagentThread);
    } else {
      if (this.inferenceHttpFallback) return;
      this.inferenceHttpFallback = true;
    }
    this.cb.onStderr(JSON.stringify({
      event: "codex_inference_transport", entryPoint: "provider_warning", launch: this.inferenceLaunch,
      phase: "fallback", ...(scope !== "root" ? { scope } : {}),
      provider: scope !== "root" ? "unknown" : this.inferenceConfiguration?.provider ?? "unknown",
      configuredTransport: scope !== "root" ? "unknown" : this.inferenceConfiguration?.configuredTransport ?? "unknown",
      observedTransport: "http", reason: "provider_http_fallback",
    }));
  }

  activeSteeringTurnId(): string | null {
    return this.promptBusy && this.turnResolve ? this.turnId : null;
  }

  private setSteeringTurn(id: string | null): void {
    if (this.turnId === id) return;
    this.pendingAdmissionItems.clear();
    this.turnId = id;
    this.cb.onSteeringTurnChanged?.();
  }

  private deferRootTurnTerminal(id: string, payload: Json): void {
    // Settlement is first-wins after a turn is bound, so preserve the same deterministic ordering
    // when mixed-version servers emit both terminal shapes before the response.
    if (this.deferredRootTurnTerminals.has(id)) return;
    this.deferredRootTurnTerminals.set(id, payload);
    if (this.deferredRootTurnTerminals.size > 16) {
      this.deferredRootTurnTerminals.delete(this.deferredRootTurnTerminals.keys().next().value!);
    }
  }

  private confirmRootTurn(id: string, generation = this.promptGeneration): boolean {
    if (
      generation !== this.promptGeneration || !this.promptBusy || !this.turnResolve ||
      id === this.completedTurnId || (this.turnId != null && this.turnId !== id)
    ) return false;
    this.clearTurnConfirmationTimer();
    this.provisionalRootTurnIds.clear();
    this.lastTurnId = id;
    this.setSteeringTurn(id);
    if (this.stagedImages?.generation === generation && this.stagedImages.turnId == null) {
      this.stagedImages = { ...this.stagedImages, turnId: id };
    }
    const deferred = this.deferredRootTurnTerminals.get(id);
    this.deferredRootTurnTerminals.clear();
    if (deferred) this.completeRootTurn(deferred, generation, id);
    return true;
  }

  private completeRootTurn(payload: Json, generation: number, id: string): void {
    if (
      generation !== this.promptGeneration || !this.promptBusy || !this.turnResolve ||
      this.turnId !== id || payload?.turn?.id !== id
    ) return;
    this.completedTurnId = id;
    this.declinePendingRequests("provider_resolved", true);
    this.closeTurnUsage();
    const status = payload?.turn?.status;
    if (status === "failed") {
      this.streamedAgentResponse = false;
      this.turnFailureCategory = codexFailureCategory(payload?.turn?.error);
      this.emitDriverError(payload?.turn?.error, this.turnFailureCategory);
      this.settleTurn("refusal");
    } else if (status === "interrupted") {
      this.streamedAgentResponse = false;
      this.settleTurn("cancelled");
    } else {
      if (status === "completed" && this.streamedAgentResponse) {
        this.streamedAgentResponse = false;
        this.cb.onEvent({ kind: "agent_response_completed" });
      }
      this.settleTurn(this.turnStop);
    }
  }

  /** Every root-thread notification passes through here before its own handler (#4054). One that
   * names a turn can confirm the turn a `turn/start` response left unconfirmed; the response is
   * still the causal boundary, so an earlier one is only provisional. */
  private observeRootTurnNotification(method: string, p: Json): void {
    if (typeof p?.threadId !== "string" || !p.threadId || p.threadId !== this.threadId) return;
    const id = method.startsWith("turn/") ? p?.turn?.id ?? p?.turnId : p?.turnId;
    if (!boundedProviderCorrelationId(id)) return;
    if (!this.promptBusy || !this.turnResolve) {
      // No turn/start is in flight, so this turn belongs to a predecessor.
      this.rememberStaleRootTurn(id);
      return;
    }
    if (this.turnId || id === this.completedTurnId || this.staleRootTurnIds.has(id)) return;
    if (this.turnStartResponseGeneration !== this.promptGeneration) {
      if (this.provisionalRootTurnIds.size < 16) this.provisionalRootTurnIds.add(id);
      return;
    }
    if (this.confirmRootTurn(id)) {
      this.cb.onStderr(JSON.stringify({ event: "codex_turn_confirmed", source: "notification", method }));
    }
  }

  private rememberStaleRootTurn(id: string): void {
    this.staleRootTurnIds.delete(id);
    this.staleRootTurnIds.add(id);
    if (this.staleRootTurnIds.size > 32) {
      this.staleRootTurnIds.delete(this.staleRootTurnIds.keys().next().value!);
    }
  }

  /** `turn/start` answered without a turn id (#4054). Adopt the one turn already announced for this
   * thread, wait a bounded time for the first that is, or end the turn: it is never left running
   * without a confirmed provider turn. */
  private awaitRootTurnConfirmation(generation: number): void {
    const candidates = [...this.provisionalRootTurnIds]
      .filter((id) => id !== this.completedTurnId && !this.staleRootTurnIds.has(id));
    if (candidates.length > 1) {
      // Settlement retires every candidate, so neither can be adopted by the next prompt.
      this.failUnconfirmedTurn(generation,
        "Codex did not confirm which provider turn started, so the turn was ended. Send the message again.");
      return;
    }
    if (candidates.length === 1 && this.confirmRootTurn(candidates[0]!, generation)) {
      this.cb.onStderr(JSON.stringify({ event: "codex_turn_confirmed", source: "provisional_notification" }));
      return;
    }
    this.provisionalRootTurnIds.clear();
    this.cb.onStderr(`Codex turn/start did not confirm a turn id; waiting up to ${formatDuration(this.turnConfirmationTimeoutMs)} for a turn notification to confirm it (running server: ${this.serverIdentity}; installed CLI version may differ).`);
    this.clearTurnConfirmationTimer();
    this.turnConfirmationTimer = setTimeout(() => {
      this.turnConfirmationTimer = null;
      this.failUnconfirmedTurn(generation,
        `Codex did not confirm a provider turn within ${formatDuration(this.turnConfirmationTimeoutMs)} of starting it, so the turn was ended. Send the message again.`);
    }, this.turnConfirmationTimeoutMs);
    this.turnConfirmationTimer.unref?.();
  }

  /** End a turn no provider turn id was confirmed for. The interrupt is thread-scoped, so it needs no
   * turn id; usage observed so far is recorded before the turn settles. */
  private failUnconfirmedTurn(generation: number, message: string): void {
    if (generation !== this.promptGeneration || !this.promptBusy || !this.turnResolve || this.turnId) return;
    this.clearTurnConfirmationTimer();
    if (this.threadId && this.peer) {
      try {
        this.peer.notify("turn/interrupt", { threadId: this.threadId });
      } catch {
        /* ignore */
      }
    }
    this.streamedAgentResponse = false;
    this.turnStartError = message;
    this.emitDriverError(message);
    this.declinePendingRequests();
    this.closeTurnUsage();
    this.settleTurn("refusal");
  }

  private clearTurnConfirmationTimer(): void {
    if (!this.turnConfirmationTimer) return;
    clearTimeout(this.turnConfirmationTimer);
    this.turnConfirmationTimer = null;
  }

  /** The complete invocable catalog: this launch's custom prompts, then its skills. */
  sessionCommands(): AgentSlashCommand[] {
    return [
      ...(this.opts.codexPrompts ?? []).map(codexPromptCommand),
      ...this.invocableSkills.map(codexSkillCommand),
    ];
  }

  private reportSessionCommands(): void {
    const commands = this.sessionCommands();
    const fingerprint = JSON.stringify(commands);
    if (fingerprint === this.reportedCommandFingerprint) return;
    this.reportedCommandFingerprint = fingerprint;
    this.cb.onSessionCommands?.(commands);
  }

  /** Resolve an advertised command by name. A source pins the kind; without one (a legacy
   * `/name` prompt), a custom prompt wins over a same-named skill, as in the composer. */
  private resolveSessionCommand(
    name: string,
    source?: AgentSlashCommand["source"],
  ): { kind: "prompt"; prompt: CodexPromptTemplate } | { kind: "skill"; skill: CodexSkill } | null {
    const find = <T extends { name: string }>(entries: readonly T[]) =>
      entries.find((entry) => entry.name === name) ??
      entries.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
    if (source !== "skill") {
      const prompt = find(this.opts.codexPrompts ?? []);
      if (prompt) return { kind: "prompt", prompt };
      if (source === "user") return null;
    }
    const skill = find(this.invocableSkills);
    return skill ? { kind: "skill", skill } : null;
  }

  /** Provider input for a resolved command: an expanded prompt, or Codex's documented `$name`
   * text with the structured skill item it resolves to. */
  private commandInput(
    resolved: NonNullable<ReturnType<CodexAppServerDriver["resolveSessionCommand"]>>,
    argumentText: string,
  ): { text: string; items: Json[] } {
    if (resolved.kind === "prompt") return { text: expandCodexPrompt(resolved.prompt.body, argumentText), items: [] };
    const { name, path } = resolved.skill;
    return {
      text: `$${name}${argumentText.trim() ? ` ${argumentText.trim()}` : ""}`,
      items: [{ type: "skill", name, path }],
    };
  }

  prepareCommand(input: DriverCommandInput): PreparedDriverCommand {
    if (input.executionMode !== "passthrough") {
      throw new Error(`Codex does not support ${input.executionMode} session commands`);
    }
    if (!input.commandName || /\s/u.test(input.commandName) ||
        !this.resolveSessionCommand(input.commandName, input.commandSource)) {
      throw new Error(`unknown Codex command: ${input.commandName}`);
    }
    const prepared = Object.freeze({
      commandName: input.commandName,
      argumentText: input.argumentText,
      executionMode: "passthrough" as const,
      ...(input.commandSource ? { commandSource: input.commandSource } : {}),
    }) as PreparedDriverCommand;
    this.preparedCommands.add(prepared);
    return prepared;
  }

  invokeCommand(command: PreparedDriverCommand): Promise<StopReason> {
    if (!this.preparedCommands.delete(command)) {
      throw new Error("session command was not prepared by this Codex driver");
    }
    const resolved = this.resolveSessionCommand(command.commandName, command.commandSource);
    if (!resolved) throw new Error(`Codex command is no longer available: ${command.commandName}`);
    const input = this.commandInput(resolved, command.argumentText);
    return this.submitTurn(input.text, [], input.items);
  }

  async prompt(text: string, images?: PromptImage[], slashCommand?: string): Promise<StopReason> {
    // A legacy (pre-authority) command arrives as a bare name; expand it like an invoked one.
    const resolved = slashCommand ? this.resolveSessionCommand(slashCommand) : null;
    if (resolved) {
      const input = this.commandInput(resolved, text);
      return this.submitTurn(input.text, images, input.items);
    }
    return this.submitTurn(slashCommand ? `/${slashCommand}${text ? " " + text : ""}`.trim() : text, images, []);
  }

  /** Review sessions: the text of the turn's last completed top-level agent message. */
  private reviewOutputText: string | null = null;

  reviewOutput(): string | null {
    return this.reviewOutputText;
  }

  private async submitTurn(base: string, images: PromptImage[] | undefined, commandItems: Json[]): Promise<StopReason> {
    this.reviewOutputText = null;
    // An in-flight turn has not settled, so its own outcome is still unset; clearing here keeps a
    // refused submission from reporting the previous one.
    this.turnStartError = null;
    this.turnFailureCategory = null;
    this.turnStartUndelivered = false;
    if (this.promptBusy) {
      this.cb.onEvent({ kind: "error", message: "codex app-server already has a turn in progress" });
      return "refusal";
    }
    this.promptBusy = true;
    this.cancelled = false;
    // A new provider submission must not inherit the prior completed-turn checkpoint. If a skewed
    // server accepts turn/start but never emits turn/started, agentTurnId() must fail closed.
    this.lastTurnId = null;
    const generation = ++this.promptGeneration;
    this.deferredRootTurnTerminals.clear();
    this.provisionalRootTurnIds.clear();
    this.turnStartResponseGeneration = null;
    let staged: StagedPromptImages;
    try {
      staged = await this.imageStager(images ?? [], this.opts.context);
    } catch (error) {
      this.promptBusy = false;
      this.cb.onEvent({ kind: "error", message: `image attachment rejected: ${(error as Error).message}` });
      return "refusal";
    }
    await this.reconcilePlugins("turn_start", () =>
      !this.cancelled && generation === this.promptGeneration);
    if (this.disposed || this.cancelled || generation !== this.promptGeneration || !this.peer) {
      await staged.cleanup();
      this.promptBusy = false;
      if (!this.cancelled && !this.disposed) this.cb.onEvent({ kind: "error", message: "codex app-server is not running" });
      return this.cancelled || this.disposed ? "cancelled" : "refusal";
    }
    this.stagedImages = { generation, turnId: null, images: staged };
    return new Promise<StopReason>((resolve) => {
      this.seenItems.clear();
      this.seenAsyncQuestionItems.clear();
      this.emittedErrors.clear();
      this.streamedAgentResponse = false;
      this.declinePendingRequests("provider_resolved", true);
      this.beginRootTurnUsage();
      this.turnResolve = resolve;
      this.turnStop = "end_turn";
      // The manager must never mistake the previous provider turn for this one if turn/start
      // fails or a skewed server omits turn/started.
      this.setSteeringTurn(null);

      const input: Json[] = base || !staged.inputs.length ? [{ type: "text", text: base }] : [];
      if (this.artifactPromptGuidance) input.push({ type: "text", text: this.artifactPromptGuidance });
      input.push(...commandItems, ...staged.inputs);
      const protections = this.opts.managedWorktreeProtections?.() ?? [];
      const params = buildCodexTurnParams(
        this.config,
        this.threadId,
        this.cwd,
        input,
        this.opts.capabilities,
        protections,
        this.threadCarriesLegacySandboxPolicy ? null : this.permissionProfileBase,
        this.managedWorktreeGuardActive,
        this.opts.isolation?.backend === "bwrap" ? this.opts.isolation.protectedWorktree?.ownedWorktrees : undefined,
        this.opts.isolation?.backend === "bwrap" ? this.opts.isolation.projectSharedWritableRoots : undefined,
        this.outerSandbox,
        this.opts.codexRuntimeDirectory,
      );
      if (this.opts.review) {
        // A review turn is read-only with network access off, never asks, and must return the
        // review schema; nothing from the session's permission mode can widen that.
        delete params.approvalsReviewer;
        Object.assign(params, CODEX_REVIEW_TURN_PARAMS);
      }
      const nullParameters = nullCodexParameterPaths(params);
      if (nullParameters.length) {
        this.cb.onStderr(JSON.stringify({ event: "codex_turn_start_null_parameter", parameters: nullParameters }));
      }
      if (typeof params.threadId !== "string" || !params.threadId) {
        // Codex rejects this with "invalid type: null, expected a string" and no field name. The
        // thread is not established yet (#3085), so the turn is never sent and stays retriable.
        this.turnStartUndelivered = true;
        this.turnStartError = "turn/start not sent: threadId is null because the Codex thread is not established";
        this.emitDriverError(this.turnStartError, this.turnFailureCategory);
        this.closeTurnUsage();
        this.settleTurn("refusal");
        return;
      }
      if (params.sandboxPolicy !== undefined) this.threadCarriesLegacySandboxPolicy = true;
      this.turnApprovalPolicy = params.approvalPolicy;

      this.peer!.request("turn/start", params).then((response: Json) => {
        // Notifications may precede the response, including completion or a later turn.
        if (generation !== this.promptGeneration || !this.turnResolve || !this.promptBusy) return;
        this.turnStartResponseGeneration = generation;
        const id = response?.turn?.id;
        if (typeof id === "string" && id) this.confirmRootTurn(id, generation);
        if (!this.turnId) this.awaitRootTurnConfirmation(generation);
      }).catch((e: Json) => {
        if (generation !== this.promptGeneration || !this.turnResolve) return;
        this.turnFailureCategory = codexFailureCategory(e);
        const authenticationDiagnostic = isProviderAuthenticationFailure(e?.message);
        const authentication = shouldRecoverProviderAuthentication(this.turnFailureCategory, authenticationDiagnostic);
        this.turnStartError = authentication ? "Provider authentication is required."
          : authenticationDiagnostic ? "The provider could not complete this turn."
          : `turn/start failed: ${e?.message ?? String(e)}`;
        // Codex's own error response proves no turn started; a broken transport after the write
        // cannot say whether Codex saw the request.
        this.turnStartUndelivered = !e?.transportFailure || e?.notSent === true;
        // Route from original evidence before its safe replacement loses the auth pattern.
        if (authentication) this.signalAuthenticationFailure();
        else this.emitDriverError(this.turnStartError, this.turnFailureCategory);
        this.closeTurnUsage();
        this.settleTurn("refusal");
      });
    });
  }

  async steer({ submissionId, text, images = [], deadlineAt }: DriverSteerInput): Promise<DriverSteerResult> {
    const peer = this.peer;
    const expectedTurnId = this.turnId;
    const generation = this.promptGeneration;
    if (!text && images.length === 0) return { outcome: "rejected", reason: "steering input is empty" };
    if (
      !this.promptBusy || this.disposed || this.cancelled || !peer || !this.threadId ||
      !expectedTurnId
    ) {
      return { outcome: "no_active_turn", reason: "Codex has no active provider turn to steer" };
    }
    if (this.stagedSteerImages.has(submissionId) || this.steerClientIds.has(submissionId)) {
      return { outcome: "rejected", reason: "steering submission is already active" };
    }

    let staged: StagedPromptImages;
    try {
      staged = await this.imageStager(images, this.opts.context);
    } catch (error) {
      return { outcome: "rejected", reason: `image attachment rejected: ${(error as Error).message}` };
    }
    if (!this.promptBusy || this.disposed || this.cancelled || !this.peer || !this.turnId) {
      await this.cleanupOneStagedSteer(submissionId, staged);
      return { outcome: "no_active_turn", reason: "Codex provider turn closed before steering submission" };
    }
    if (generation !== this.promptGeneration || this.peer !== peer || this.turnId !== expectedTurnId) {
      await this.cleanupOneStagedSteer(submissionId, staged);
      return { outcome: "stale_turn", reason: "Codex active turn changed before steering submission" };
    }
    if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt) {
      await this.cleanupOneStagedSteer(submissionId, staged);
      return { outcome: "rejected", reason: "Steering submission deadline expired before provider delivery" };
    }

    const steerInput: Json[] = text || !staged.inputs.length ? [{ type: "text", text }] : [];
    steerInput.push(...staged.inputs);
    this.stagedSteerImages.set(submissionId, { generation, turnId: expectedTurnId, images: staged });
    this.steerClientIds.add(submissionId);

    try {
      const response = await peer.requestWithDeadline<Json>("turn/steer", {
        threadId: this.threadId,
        input: steerInput,
        expectedTurnId,
        clientUserMessageId: submissionId,
      }, deadlineAt);
      if (response?.turnId !== expectedTurnId) {
        return {
          outcome: "uncertain",
          reason: `Codex returned steering turn ${String(response?.turnId)} instead of ${expectedTurnId}`,
        };
      }
      return { outcome: "accepted", providerTurnId: expectedTurnId };
    } catch (error) {
      const rpc = error as { message?: string; transportFailure?: true; requestTimeout?: true; notSent?: true };
      // The peer refused before writing (connection already closed, or the deadline elapsed after
      // the check above), so Codex provably never saw this steer. Report a definite refusal and
      // let the ordinary queue deliver it; every post-write failure below stays uncertain.
      if (rpc.notSent) {
        this.releaseDefiniteSteer(submissionId);
        if (rpc.transportFailure) {
          return { outcome: "no_active_turn", reason: "Codex connection closed before steering submission" };
        }
        return { outcome: "rejected", reason: "Steering submission deadline expired before provider delivery" };
      }
      if (rpc.requestTimeout) {
        return { outcome: "uncertain", reason: "Codex did not acknowledge steering before the submission deadline" };
      }
      if (rpc.transportFailure) {
        return { outcome: "uncertain", reason: rpc.message ?? "Codex steering transport failed" };
      }
      this.releaseDefiniteSteer(submissionId);
      return { outcome: "rejected", reason: rpc.message ?? String(error) };
    }
  }

  /** A rejected async question is not a failed turn (#3806): the turn runs on, so report it as a
   * non-fatal problem. A root agent whose turn is still open is told through a steer, because it
   * otherwise believes its card is showing; a subagent's turn is not this driver's to steer. The
   * notice waits for the steer's outcome so it only says the agent was told when Codex accepted it. */
  private async reportRejectedAsyncQuestion(itemId: string, reason: string, rootThread: boolean): Promise<void> {
    let told = false;
    if (rootThread && this.promptBusy && this.turnId) {
      const result = await this.steer({
        submissionId: `wollipog-async-question-rejected:${itemId}`,
        text: "Wollipog could not show your async question to the user as an answer card " +
          `(reason: ${reason}), so the user has not seen it as a question. If you still need an answer, ` +
          "ask it again in a normal message.",
        deadlineAt: Date.now() + ASYNC_QUESTION_REJECTION_STEER_MS,
      });
      told = result.outcome === "accepted";
      if (!told) {
        this.cb.onStderr(`could not tell Codex its async question was not shown item=${diagnosticValue(itemId)} ` +
          `outcome=${result.outcome}`);
      }
    }
    if (this.disposed) return;
    this.cb.onEvent({
      kind: "error",
      nonFatal: true,
      message: told
        ? "Codex asked a question Wollipog can't show as an answer card. Wollipog asked the agent to repeat it in a normal message."
        : "Codex sent an async question format this Wollipog version cannot safely answer. Ask the agent to repeat the question in a normal message.",
    });
  }

  /** A definitely-refused steer will never be echoed or settled by Codex, so drop its echo filter
   * and clean its staged images now instead of at turn end. Cleanup is not awaited: a slow cleanup
   * (a WSL subprocess) must not hold the refusal past the runner's steering deadline, which would
   * turn it into an uncertain result and strand a message Codex never saw. */
  private releaseDefiniteSteer(submissionId: string): void {
    this.steerClientIds.delete(submissionId);
    const staged = this.stagedSteerImages.get(submissionId);
    this.stagedSteerImages.delete(submissionId);
    if (staged) void this.cleanupOneStagedSteer(submissionId, staged.images);
  }

  cancel(): void {
    this.cancelled = true;
    // A live turn advances the fence in settleTurn(). Initialization and image staging do not yet
    // have a resolver, so invalidate their captured generation here instead.
    if (!this.turnResolve) this.promptGeneration++;
    if (this.threadId && this.peer) {
      try {
        this.peer.notify("turn/interrupt", { threadId: this.threadId });
      } catch {
        /* ignore */
      }
    }
    // Cancel any in-flight requests (with the shape each method expects) so the
    // server-side turn unblocks instead of waiting on a response we'll never send.
    this.declinePendingRequests();
    this.closeTurnUsage();
    this.settleTurn("cancelled");
  }

  resolvePermission(requestId: string, optionId: string | null): boolean {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return false;
    this.pendingApprovals.delete(requestId);
    this.attentionOwners.delete(requestId);
    pending.resolve(pending.method === MCP_ELICITATION_METHOD
      ? mcpElicitationResponse(optionId === "accept" ? "accept" : optionId === "decline" ? "decline" : "cancel")
      : approvalResponse(pending.method, pending.params, optionId));
    return true;
  }

  answerQuestion(requestId: string, answers: Record<string, string | string[]>, action?: "submit" | "dismiss"): boolean {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) return false;
    if (action !== "dismiss" && pending.questions.some((question) => {
      const answer = answers[question.id];
      return question.customAnswerError && typeof answer === "string" &&
        (question.multiSelect || !question.options.some((option) => option.label === answer));
    })) {
      this.cb.onStderr("The provider's typed form cannot deliver this custom text; the question remains pending.");
      return false;
    }
    this.pendingQuestions.delete(requestId);
    this.attentionOwners.delete(requestId);
    pending.resolve(pending.response(answers, action ?? (Object.keys(answers).length > 0 ? "submit" : "dismiss")));
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.activity?.close();
    this.cancelled = true;
    // Match cancel(): settleTurn owns the live-turn transition, while pre-turn async work needs an
    // immediate generation fence so it cannot launch or submit after disposal.
    if (!this.turnResolve) this.promptGeneration++;
    // Shutdown is deliberately non-destructive: interrupt the live turn and unblock every
    // parked server request, but never archive/delete the durable Codex thread.
    if (this.threadId && this.peer) {
      try {
        this.peer.notify("turn/interrupt", { threadId: this.threadId });
      } catch {
        /* ignore */
      }
    }
    // The Codex thread remains durable, but this driver can no longer observe or control any
    // children that were active on its transport. Persist that loss of reachability so a later
    // replay cannot present stale work as live; a successful resume/sendInput collaboration item
    // will establish a fresh live boundary if the durable child is reattached.
    for (const [threadId, lifecycle] of this.subagentLifecycleByThread) {
      if (lifecycle === "starting" || lifecycle === "running" || lifecycle === "waiting") {
        this.updateSubagentLifecycle(threadId, "unreachable");
      }
    }
    this.declinePendingRequests();
    this.closeTurnUsage();
    this.settleTurn("cancelled");
    void this.cleanupStagedImages();
    this.peer?.dispose("disposed");
    if (this.child) this.kill(this.child);
    this.child = null;
    terminateDescendantBoundaries(this.processes.owner);
  }

  proveProcessTreeExit(options: { terminate: boolean }): Promise<boolean> {
    return this.processes.prove(options);
  }

  private declinePendingRequests(resolutionReason?: "replaced" | "provider_resolved", preserveChildren = false): void {
    for (const [requestId, p] of this.pendingApprovals) {
      if (preserveChildren && this.attentionOwners.has(requestId)) continue;
      p.resolve(p.method === MCP_ELICITATION_METHOD ? mcpElicitationResponse("cancel") : approvalResponse(p.method, p.params, null));
      this.pendingApprovals.delete(requestId);
      this.attentionOwners.delete(requestId);
      if (resolutionReason) {
        this.cb.onEvent({ kind: "permission_resolved", requestId, optionId: null, resolutionReason });
      }
    }
    for (const [requestId, p] of this.pendingQuestions) {
      if (preserveChildren && this.attentionOwners.has(requestId)) continue;
      p.resolve(p.response({}, "dismiss"));
      this.pendingQuestions.delete(requestId);
      this.attentionOwners.delete(requestId);
      if (resolutionReason) {
        this.cb.onEvent({ kind: "question_resolved", requestId, answered: false, resolutionReason });
      }
    }
    if (!preserveChildren) this.attentionOwners.clear();
  }

  private settleTurn(r: StopReason): void {
    const resolve = this.turnResolve;
    if (!resolve) return;
    const owner = { generation: this.promptGeneration, turnId: this.turnId };
    this.turnResolve = null;
    this.turnApprovalPolicy = null;
    // Close active-turn admission synchronously. In particular, an image stager already awaited by
    // steer() must observe the generation/turn/busy fence before cleanup performs its first await.
    this.lastTurnId = this.turnId ?? this.lastTurnId;
    this.completedTurnId = this.turnId ?? this.completedTurnId;
    if (this.turnId) this.rememberStaleRootTurn(this.turnId);
    // A turn announced to a prompt that settled unconfirmed can never be adopted by a later one.
    for (const id of this.provisionalRootTurnIds) this.rememberStaleRootTurn(id);
    this.setSteeringTurn(null);
    this.promptBusy = false;
    this.promptGeneration++;
    this.deferredRootTurnTerminals.clear();
    this.provisionalRootTurnIds.clear();
    this.clearTurnConfirmationTimer();
    this.turnStartResponseGeneration = null;
    this.background()?.refresh();
    void this.cleanupStagedImages(owner).finally(() => {
      resolve(r);
    });
  }

  private async cleanupStagedImages(owner?: { generation: number; turnId: string | null }): Promise<void> {
    const matches = (candidate: StagedTurnImages) => !owner ||
      (candidate.generation === owner.generation && candidate.turnId === owner.turnId);
    const staged = this.stagedImages && matches(this.stagedImages) ? this.stagedImages : null;
    if (staged) this.stagedImages = null;
    const steers = [...this.stagedSteerImages.entries()].filter(([, candidate]) => matches(candidate));
    for (const [submissionId] of steers) this.stagedSteerImages.delete(submissionId);
    this.steerClientIds.clear();
    if (staged) await this.cleanupOneStagedSteer("prompt", staged.images);
    for (const [submissionId, steer] of steers) {
      await this.cleanupOneStagedSteer(submissionId, steer.images);
    }
  }

  private async cleanupOneStagedSteer(submissionId: string, staged: StagedPromptImages): Promise<void> {
    try {
      await staged.cleanup();
    } catch (error) {
      this.cb.onStderr(`image cleanup failed for ${submissionId}: ${(error as Error).message}`);
    }
  }

  /** Admit only the root thread and descendants bound by a structured collaboration item. App
   * Server can multiplex unrelated loaded threads over the same transport, so treating every
   * notification as parent-session output would cross conversation boundaries. */
  private eventContext(threadId: unknown): { accepted: boolean; parentToolUseId?: string } {
    if (threadId == null || threadId === "") return { accepted: true };
    if (typeof threadId !== "string") return { accepted: false };
    if (threadId === this.threadId) return { accepted: true };
    const parentToolUseId = this.subagentToolByThread.get(threadId);
    return parentToolUseId ? { accepted: true, parentToolUseId } : { accepted: false };
  }

  private updateSubagentStates(states: unknown): void {
    if (!states || typeof states !== "object" || Array.isArray(states)) return;
    for (const [threadId, raw] of Object.entries(states as Record<string, Json>)) {
      const lifecycle = codexSubagentLifecycle(raw?.status);
      if (lifecycle) this.updateSubagentLifecycle(threadId, lifecycle);
    }
  }

  private updateSubagentLifecycle(threadId: string, lifecycle: AuthoritativeSubagentLifecycle): void {
    const toolCallId = this.subagentToolByThread.get(threadId);
    if (!toolCallId) return;
    if (["completed", "failed", "interrupted"].includes(lifecycle)) {
      for (const [requestId, owner] of this.attentionOwners) {
        if (owner !== toolCallId) continue;
        const permission = this.pendingApprovals.get(requestId);
        const question = this.pendingQuestions.get(requestId);
        if (permission) {
          this.resolvePermission(requestId, null);
          this.cb.onEvent({ kind: "permission_resolved", requestId, optionId: null, resolutionReason: "provider_resolved" });
        }
        if (question) {
          this.answerQuestion(requestId, {}, "dismiss");
          this.cb.onEvent({ kind: "question_resolved", requestId, answered: false, resolutionReason: "provider_resolved" });
        }
      }
    }
    if (this.subagentLifecycleByThread.get(threadId) === lifecycle) return;
    this.subagentLifecycleByThread.set(threadId, lifecycle);
    this.cb.onEvent({
      kind: "tool_call_update",
      toolCallId,
      status: subagentToolStatus(lifecycle),
      subagentLifecycle: lifecycle,
      ...(this.subagentParentByTool.get(toolCallId)
        ? { parentToolUseId: this.subagentParentByTool.get(toolCallId) }
        : {}),
    });
  }

  private flushSubagentUsage(threadId: string): void {
    this.emitPendingSubagentUsage(threadId);
    this.pendingSubagentUsage.delete(threadId);
    this.emittedSubagentUsage.delete(threadId);
    this.subagentUsageBaselines.delete(threadId);
    this.lastOnlyUsageFingerprints.delete(threadId);
  }

  private readonly usageThreadSettings = new Map<string, { model?: string }>();
  /** Settings are sampled before a turn; reads arriving later apply only to a future turn. */
  private readonly childTurnModels = new Map<string, string | undefined>();
  private readonly childSettingsRevisions = new Map<string, number>();
  private readonly childMetadataReads = new Set<string>();
  private readonly childTurnIds = new Map<string, string>();
  private readonly seenChildTurnIds = new Map<string, Set<string>>();

  private recoverChildSettings(threadId: string): void {
    const peer = this.peer;
    if (!peer || this.childMetadataReads.has(threadId)) return;
    this.childMetadataReads.add(threadId);
    const revision = this.childSettingsRevisions.get(threadId) ?? 0;
    // No resume, configuration mutation, transcript read, or provider-home access. Older
    // providers can reject this optional summary read without blocking the agent.
    void peer.requestWithDeadline<Json>("thread/read", { threadId, includeTurns: false }, Date.now() + 5_000)
      .then((result) => {
        if (this.peer !== peer || !this.subagentToolByThread.has(threadId) ||
            (this.childSettingsRevisions.get(threadId) ?? 0) !== revision ||
            result?.thread?.id !== threadId || typeof result.thread.model !== "string" ||
            !result.thread.model.trim() || result.thread.model.length > 128) return;
        // This is current/persisted configuration, not proof of an active request's model.
        // Only loaded settings are current. A persisted notLoaded summary may be stale.
        if (!["idle", "active"].includes(result.thread.status?.type)) return;
        this.usageThreadSettings.set(threadId, { model: result.thread.model });
      })
      .catch(() => { /* Unavailable metadata remains explicitly unpriced. */ })
      .finally(() => this.childMetadataReads.delete(threadId));
  }

  private emitPendingSubagentUsage(threadId: string, requestInputTokens?: number): void {
    const usage = this.pendingSubagentUsage.get(threadId);
    const parentToolUseId = this.subagentToolByThread.get(threadId);
    if (!usage || !parentToolUseId) return;
    if (!this.childTurnModels.has(threadId)) {
      this.childTurnModels.set(threadId, this.usageThreadSettings.get(threadId)?.model);
    }
    const delta = subtractUsage(usage, this.emittedSubagentUsage.get(threadId) ?? {});
    this.emittedSubagentUsage.set(threadId, maxUsage(this.emittedSubagentUsage.get(threadId) ?? null, usage));
    if (!hasUsage(delta)) return;
    this.cb.onEvent({
      kind: "token_usage",
      inputTokens: delta.input,
      outputTokens: delta.output,
      cachedInputTokens: delta.cached,
      ...(typeof delta.cacheCreation === "number" ? { cacheCreationInputTokens: delta.cacheCreation } : {}),
      ...(typeof delta.reasoning === "number" ? { reasoningOutputTokens: delta.reasoning } : {}),
      model: this.ambiguousChildModels.has(threadId) ? "<unknown-request-model>" :
        (this.childTurnModels.has(threadId) ? this.childTurnModels.get(threadId) : this.usageThreadSettings.get(threadId)?.model) ?? "<unknown-subagent>",
      parentToolUseId,
      independentUsage: true,
      pricingContext: { requestInputTokens: delta.input === requestInputTokens ? requestInputTokens : undefined,
        serviceTier: this.ambiguousChildTiers.has(threadId) ? "unknown" : this.routingServiceTier ?? this.config.serviceTier ?? "default" },
    });
  }

  private onCollabItem(item: Json, completed: boolean, id: string, notificationParent?: string): void {
    const senderParent = typeof item?.senderThreadId === "string"
      ? this.subagentToolByThread.get(item.senderThreadId)
      : undefined;
    const parentToolUseId = senderParent ?? notificationParent;
    const failed = item?.status === "failed";
    const receivers = Array.isArray(item?.receiverThreadIds)
      ? item.receiverThreadIds.filter((value: unknown): value is string => typeof value === "string" && value.length > 0)
      : [];

    if (item?.tool !== "spawnAgent") {
      // A restarted App Server can report resume/sendInput for a durable child before this driver
      // has seen its original spawn item. That collaboration item is authoritative reattachment
      // evidence; bind only previously unknown receivers and represent them as a fresh selectable
      // agent boundary rather than dropping their subsequent multiplexed output.
      const reattached = !failed && (item?.tool === "resumeAgent" || item?.tool === "sendInput")
        ? receivers.filter((threadId: string) => !this.subagentToolByThread.has(threadId))
        : [];
      if (reattached.length > 0) {
        const firstState = reattached.map((threadId: string) => item?.agentsStates?.[threadId])
          .find((state: Json) => codexSubagentLifecycle(state?.status));
        const lifecycle = codexSubagentLifecycle(firstState?.status) ?? "starting";
        this.emitTool(id, collabToolTitle(item?.tool), "agent", subagentToolStatus(lifecycle), parentToolUseId, lifecycle);
        this.subagentParentByTool.set(id, parentToolUseId);
        for (const threadId of reattached) {
          this.subagentToolByThread.set(threadId, id);
          this.subagentLifecycleByThread.set(threadId, lifecycle);
          // Reattachment may occur inside a turn whose start we never observed. Current
          // summary metadata cannot prove that in-flight request's execution model.
          this.childTurnModels.set(threadId, undefined);
          this.recoverChildSettings(threadId);
        }
      } else {
        this.emitTool(
          id,
          collabToolTitle(item?.tool),
          "other",
          completed ? (failed ? "failed" : "completed") : "in_progress",
          parentToolUseId,
        );
      }
      this.updateSubagentStates(item?.agentsStates);
      return;
    }

    const prompt = typeof item?.prompt === "string" ? item.prompt.trim() : "";
    const title = prompt ? `Agent: ${truncate(redactSignedUrls(prompt), 80)}` : "Agent";
    const firstState = receivers.map((threadId: string) => item?.agentsStates?.[threadId])
      .find((state: Json) => codexSubagentLifecycle(state?.status));
    const lifecycle = failed ? "failed" : codexSubagentLifecycle(firstState?.status) ?? "starting";
    this.emitTool(id, title, "agent", subagentToolStatus(lifecycle), parentToolUseId, lifecycle);
    this.subagentParentByTool.set(id, parentToolUseId);
    for (const threadId of receivers) {
      const alreadyAdmitted = this.subagentToolByThread.has(threadId);
      this.subagentToolByThread.set(threadId, id);
      // A role can select a different default model. An omitted spawn model is not
      // evidence that the child used the parent's model.
      if (!alreadyAdmitted) this.usageThreadSettings.set(threadId, {
        model: typeof item.model === "string" && item.model ? item.model : undefined,
      });
      if (!this.usageThreadSettings.get(threadId)?.model) this.recoverChildSettings(threadId);
      this.subagentLifecycleByThread.set(threadId, lifecycle);
    }
    this.updateSubagentStates(item?.agentsStates);
  }

  private prepareAttention(params: Json, requestId: string): { ownerToolUseId?: string } | null {
    // Reused RPC identities replace only that callback, never orphan its parked promise.
    if (this.pendingApprovals.has(requestId)) {
      this.resolvePermission(requestId, null);
      this.cb.onEvent({ kind: "permission_resolved", requestId, optionId: null, resolutionReason: "replaced" });
    }
    if (this.pendingQuestions.has(requestId)) {
      this.answerQuestion(requestId, {}, "dismiss");
      this.cb.onEvent({ kind: "question_resolved", requestId, answered: false, resolutionReason: "replaced" });
    }
    const candidate = this.cb.supportsWorkerAttention?.() && typeof params?.threadId === "string"
      ? this.subagentToolByThread.get(params.threadId) : undefined;
    const owner = candidate && [...this.subagentToolByThread.values()].filter((value) => value === candidate).length === 1
      ? candidate : undefined;
    // Preserve provider-declared concurrent children. Unknown ownership remains on the parent;
    // older peers retain their existing replacement semantics.
    if (!this.cb.supportsWorkerAttention?.()) this.declinePendingRequests("replaced");
    else if (!owner) this.declinePendingRequests("replaced", true);
    if (owner && ["completed", "failed", "interrupted"].includes(this.subagentLifecycleByThread.get(params.threadId) ?? "")) return null;
    if (this.pendingApprovals.size + this.pendingQuestions.size >= 128) {
      this.cb.onStderr("Too many concurrent provider requests; the new request was canceled.");
      return null;
    }
    if (owner) this.attentionOwners.set(requestId, owner);
    return owner ? { ownerToolUseId: owner } : {};
  }

  private registerHandlers(transport: Pick<JsonRpcPeer, "onRequest" | "onNotification">): void {
    // Each notification can confirm an unconfirmed root turn before its handler reads the turn.
    // Handlers that check for a replaced process compare `this.peer` with `transport`, not `peer`.
    const peer: Pick<JsonRpcPeer, "onRequest" | "onNotification"> = {
      onRequest: (method, handler) => transport.onRequest(method, handler),
      onNotification: (method, handler) => transport.onNotification(method, (params) => {
        this.observeRootTurnNotification(method, params);
        handler(params);
      }),
    };
    // Server -> client approval requests: park a promise until the UI answers. The
    // method is captured so the response is built in the shape that method expects
    // (command/file -> {decision}; permissions -> {permissions, scope}).
    const makeApprover = (method: string) => (params: Json, rpcRequestId: number | string) =>
      new Promise<Json>((resolve) => {
        if (this.disposed || this.cancelled) {
          return resolve(approvalResponse(method, params, null));
        }
        const command = method === "item/commandExecution/requestApproval"
          ? approvalCommand(params?.command)
          : null;
        const refusal = command
          ? commandTargetsManagedWorktree(
              command,
              typeof params?.cwd === "string" ? params.cwd : this.cwd,
              this.opts.managedWorktreeProtections?.() ?? [],
              // Codex runs each approved command from the environment this process launched it
              // with, so a worktree path held in one of those variables resolves here (#1324).
              // `spawnAgent` overlays the explicit env on the inherited one, so both halves count.
              { ...process.env, ...this.opts.env },
            )
          : null;
        if (refusal) {
          this.cb.onStderr(refusal);
          return resolve(approvalResponse(method, params, "decline"));
        }
        const id = String(rpcRequestId ?? params?.approvalId ?? params?.itemId ?? `${params?.turnId}:${++this.approvalSeq}`);
        const ownership = this.prepareAttention(params, id);
        if (!ownership) return resolve(approvalResponse(method, params, null));
        if (this.disposed || this.cancelled) {
          return resolve(approvalResponse(method, params, null));
        }
        this.pendingApprovals.set(id, { method, params, resolve });
        this.cb.onEvent({
          kind: "permission_request",
          requestSource: "provider_tool",
          ...ownership,
          requestId: id,
          title: approvalTitle(params),
          options: method === PERMISSIONS_METHOD
            ? [
                // This method returns scope: session, so it is a persistent provider grant.
                // Accurate lifetime also keeps it outside one-time campaign delegation.
                { optionId: "allow", name: "Allow for Session", kind: "allow_always" },
                { optionId: "deny", name: "Reject", kind: "reject_once" },
              ]
            : [
                { optionId: "accept", name: "Allow Once", kind: "allow_once" },
                { optionId: "acceptForSession", name: "Allow for Session", kind: "allow_always" },
                { optionId: "decline", name: "Reject", kind: "reject_once" },
                { optionId: "cancel", name: "Cancel", kind: "cancel" },
              ],
          context: approvalContext(
            method,
            params,
            [AUTO_REVIEW_MODE, "orchestrator"].includes(this.config.permissionMode || AUTO_REVIEW_MODE),
            !ownership.ownerToolUseId && this.promptBusy && this.turnResolve && this.threadId && this.turnId
              ? { threadId: this.threadId, turnId: this.turnId }
              : undefined,
            this.cwd,
          ),
        });
      });
    for (const m of APPROVAL_METHODS) peer.onRequest(m, makeApprover(m));

    peer.onRequest(USER_INPUT_METHOD, (params: Json, rpcRequestId: number | string) =>
      new Promise<Json>((resolve) => {
        if (this.disposed || this.cancelled) return resolve({ answers: {} });
        const normalized = normalizeCodexUserInput(params);
        if (!normalized) {
          this.cb.onStderr("Codex requestUserInput arrived with no safely answerable questions — auto-dismissing");
          return resolve({ answers: {} });
        }
        const id = String(rpcRequestId ?? params?.itemId ?? `${params?.turnId}:${++this.approvalSeq}`);
        const ownership = this.prepareAttention(params, id);
        if (!ownership) return resolve(normalized.response({}, "dismiss"));
        if (this.disposed || this.cancelled) {
          return resolve(normalized.response({}, "dismiss"));
        }
        this.pendingQuestions.set(id, { resolve, response: normalized.response, questions: normalized.questions });
        this.cb.onEvent({ kind: "question_request", requestId: id, questions: normalized.questions, requestSource: "provider_question", ...ownership });
      }));

    peer.onRequest(MCP_ELICITATION_METHOD, (params: Json, rpcRequestId: number | string) =>
      new Promise<Json>((resolve) => {
        if (this.disposed || this.cancelled) return resolve(mcpElicitationResponse("cancel"));
        const id = String(rpcRequestId ?? params?.elicitationId ?? `${params?.turnId}:${++this.approvalSeq}`);
        if (params?.mode === "url") {
          const message = boundedString(params?.message, MAX_QUESTION_TEXT);
          const serverName = boundedString(params?.serverName, MAX_QUESTION_HEADER);
          const url = boundedString(params?.url, MAX_QUESTION_TEXT);
          if (!message || !serverName || !url) {
            this.cb.onStderr("Codex MCP URL elicitation was malformed — canceling it");
            return resolve(mcpElicitationResponse("cancel"));
          }
          const ownership = this.prepareAttention(params, id);
          if (!ownership) return resolve(mcpElicitationResponse("cancel"));
          if (this.disposed || this.cancelled) return resolve(mcpElicitationResponse("cancel"));
          this.pendingApprovals.set(id, { method: MCP_ELICITATION_METHOD, params, resolve });
          this.cb.onEvent({
            kind: "permission_request",
            requestSource: "provider_elicitation",
            ...ownership,
            requestId: id,
            title: `${serverName} requests a browser flow`,
            options: [
              { optionId: "accept", name: "Accept", kind: "allow_once" },
              { optionId: "decline", name: "Decline", kind: "reject_once" },
              { optionId: "cancel", name: "Cancel", kind: "cancel" },
            ],
            context: { toolName: serverName, input: message, network: url },
          });
          return;
        }
        const normalized = normalizeMcpFormElicitation(params);
        if (!normalized) {
          this.cb.onStderr(`unsupported or malformed Codex MCP elicitation mode=${diagnosticValue(params?.mode)} — canceling it`);
          return resolve(mcpElicitationResponse("cancel"));
        }
        const ownership = this.prepareAttention(params, id);
        if (!ownership) return resolve(normalized.response({}, "dismiss"));
        if (this.disposed || this.cancelled) {
          return resolve(normalized.response({}, "dismiss"));
        }
        this.pendingQuestions.set(id, { resolve, response: normalized.response, questions: normalized.questions });
        this.cb.onEvent({ kind: "question_request", requestId: id, questions: normalized.questions, requestSource: "provider_elicitation", ...ownership });
      }));

    peer.onNotification("thread/status/changed", (p: Json) => this.background()?.hint(p?.threadId));
    peer.onNotification("thread/closed", (p: Json) => this.background()?.hint(p?.threadId));
    peer.onNotification("skills/changed", () => this.refreshSkillCatalog());
    peer.onNotification("warning", (params: Json) => {
      if (this.disposed || this.peer !== transport) return;
      if (!codexHttpFallbackWarning(params?.message)) return;
      if (params?.threadId && params.threadId !== this.threadId) {
        if (this.subagentToolByThread.has(params.threadId)) this.reportInferenceHttpFallback("subagent", params.threadId);
        return;
      }
      this.reportInferenceHttpFallback();
    });
    peer.onNotification("serverRequest/resolved", (params: Json) => {
      const id = String(params?.requestId ?? "");
      this.attentionOwners.delete(id);
      const question = this.pendingQuestions.get(id);
      if (question) {
        this.pendingQuestions.delete(id);
        question.resolve(question.response({}, "dismiss"));
        this.cb.onEvent({
          kind: "question_resolved",
          requestId: id,
          answered: false,
          resolutionReason: "provider_resolved",
        });
      }
      const approval = this.pendingApprovals.get(id);
      if (approval) {
        this.pendingApprovals.delete(id);
        approval.resolve(approval.method === MCP_ELICITATION_METHOD ? mcpElicitationResponse("cancel") : approvalResponse(approval.method, approval.params, null));
        this.cb.onEvent({
          kind: "permission_resolved",
          requestId: id,
          optionId: null,
          resolutionReason: "provider_resolved",
        });
      }
    });

    // Streamed turn events. Record the streamed item id so the matching item/completed
    // doesn't re-emit the same text (deltas are the source of truth; completed is the
    // fallback only when nothing streamed).
    peer.onNotification("item/agentMessage/delta", (p: Json) => {
      if (!p?.delta) return;
      const context = this.eventContext(p?.threadId);
      if (!context.accepted) return;
      const messageId = scopedCodexItemId(p.itemId, p?.threadId, this.threadId);
      if (!context.parentToolUseId) this.streamedAgentResponse = true;
      if (messageId) this.seenItems.add(`msg:${messageId}`);
      this.cb.onEvent({
        kind: "agent_message",
        text: String(p.delta),
        ...(messageId ? { messageId } : {}),
        ...(context.parentToolUseId ? { parentToolUseId: context.parentToolUseId } : {}),
      });
    });
    const onReasoningDelta = (p: Json) => {
      if (!p?.delta) return;
      const context = this.eventContext(p?.threadId);
      if (!context.accepted) return;
      const messageId = scopedCodexItemId(p.itemId, p?.threadId, this.threadId);
      if (messageId) this.seenItems.add(`think:${messageId}`);
      this.cb.onEvent({
        kind: "agent_thought",
        text: String(p.delta),
        ...(messageId ? { messageId } : {}),
        ...(context.parentToolUseId ? { parentToolUseId: context.parentToolUseId } : {}),
      });
    };
    // summaryTextDelta/textDelta are the stable v2 notifications. Keep the older generic method as
    // a compatibility alias; all three share the same required attribution envelope.
    peer.onNotification("item/reasoning/summaryTextDelta", onReasoningDelta);
    peer.onNotification("item/reasoning/textDelta", onReasoningDelta);
    peer.onNotification("item/reasoning/delta", onReasoningDelta);
    peer.onNotification("item/started", (p: Json) => this.onItem(p?.item, false, p?.threadId, p?.turnId));
    peer.onNotification("item/completed", (p: Json) => this.onItem(p?.item, true, p?.threadId, p?.turnId));
    // Guardian auto-review (approvalsReviewer=auto_review): surface the model's verdict so
    // the user can see that a boundary-crossing action was AI-reviewed rather than silently
    // auto-approved. One thought per review; genuine escalations arrive as requestApproval
    // (the Allow/Reject prompt) instead. (The separate guardianWarning notification is
    // skipped — it duplicates this verdict for plain approvals.)
    peer.onNotification("item/autoApprovalReview/completed", (p: Json) => {
      let decision = parseReviewDecision(p);
      const receipt = decision?.approvalReviewReceipt;
      if (decision && receipt && (
        !this.promptBusy || !this.turnResolve ||
        receipt.threadId !== this.threadId || receipt.turnId !== this.turnId
      )) {
        // Keep the visible review, but only the active root turn can carry admission correlation.
        const { approvalReviewReceipt: _untrustedCorrelation, ...visibleDecision } = decision;
        decision = visibleDecision;
      }
      if (decision) this.cb.onEvent({ kind: "review_decision", ...decision });
    });
    peer.onNotification("turn/started", (p: Json) => {
      this.background()?.hint(p?.threadId);
      if (p?.threadId && p.threadId !== this.threadId) {
        if (this.subagentToolByThread.has(p.threadId)) {
          const turnId = p?.turn?.id;
          if (typeof turnId === "string" && turnId) {
            const seen = this.seenChildTurnIds.get(p.threadId) ?? new Set<string>();
            if (seen.has(turnId)) return;
            seen.add(turnId);
            this.seenChildTurnIds.set(p.threadId, seen);
            this.childTurnIds.set(p.threadId, turnId);
          }
          this.childTurnModels.set(p.threadId, this.usageThreadSettings.get(p.threadId)?.model);
          this.ambiguousChildTiers.delete(p.threadId);
          this.ambiguousChildModels.delete(p.threadId);
          this.pendingSubagentUsage.delete(p.threadId);
          this.emittedSubagentUsage.delete(p.threadId);
          const known = this.threadUsageTotals.get(p.threadId);
          if (known) this.subagentUsageBaselines.set(p.threadId, known);
          else this.subagentUsageBaselines.delete(p.threadId);
          this.lastOnlyUsageFingerprints.delete(p.threadId);
          this.completedSubagentTurnIds.delete(p.threadId);
        }
        return;
      }
      if (!this.promptBusy || !this.turnResolve || p?.turn?.id === this.completedTurnId) return;
      const id = p?.turn?.id;
      if (typeof id === "string" && id && this.turnStartResponseGeneration === this.promptGeneration) {
        this.confirmRootTurn(id);
      }
      // prompt() already opened this accounting interval before turn/start. Do not reset it here:
      // App Server notifications are allowed to arrive before the turn/start response.
    });
    peer.onNotification("thread/settings/updated", (p: Json) => {
      if (p?.threadId !== this.threadId) {
        if (!this.subagentToolByThread.has(p?.threadId)) return;
        const settings = p.threadSettings ?? {};
        const before = this.usageThreadSettings.get(p.threadId);
        this.childSettingsRevisions.set(p.threadId, (this.childSettingsRevisions.get(p.threadId) ?? 0) + 1);
        if (before?.model && typeof settings.model === "string" && before.model !== settings.model) {
          this.ambiguousChildModels.add(p.threadId);
        }
        this.usageThreadSettings.set(p.threadId, {
          model: typeof settings.model === "string" ? settings.model : before?.model,
        });
        return;
      }
      const model = p?.threadSettings?.model;
      if (typeof model === "string") {
        this.usageModel = !this.turnUsageClosed && this.usageModel && this.usageModel !== "default" && this.usageModel !== model
          ? "<unknown-request-model>" : model;
        this.routingModel = model;
      }
      const serviceTier = p?.threadSettings?.serviceTier;
      if ((typeof serviceTier === "string" && serviceTier) || serviceTier === null) {
        const tier = serviceTier ?? "default";
        if (this.usageServiceTier && this.usageServiceTier !== tier) {
          // Codex shares the root tier with children. A settings notification does not
          // identify whether an in-flight response used the old or new tier.
          for (const id of this.subagentToolByThread.keys()) this.ambiguousChildTiers.add(id);
          this.usageServiceTier = this.turnUsageClosed ? tier : "unknown";
        } else this.usageServiceTier = tier;
        this.reconcileServiceTier(serviceTier);
      }
    });
    peer.onNotification("thread/tokenUsage/updated", (p: Json) => {
      const lastIsPerResponse = p?.tokenUsage?.last != null;
      const last = flattenUsage(p?.tokenUsage?.last ?? p?.tokenUsage?.lastTurn ?? p?.tokenUsage?.last_turn);
      const total = flattenUsage(p?.tokenUsage?.total ?? p?.tokenUsage?.threadTotal ?? p?.tokenUsage?.thread_total);
      if (!last && !total) return;
      const context = this.eventContext(p?.threadId);
      if (!context.accepted) return;
      const usageThreadId = typeof p?.threadId === "string" && p.threadId
        ? p.threadId
        : this.threadId ?? "root";
      const notificationTurnId = typeof p?.turnId === "string" && p.turnId ? p.turnId : null;
      if (context.parentToolUseId && notificationTurnId && this.childTurnIds.has(usageThreadId) &&
          this.childTurnIds.get(usageThreadId) !== notificationTurnId) {
        // A late positive cumulative suffix will be included in the next valid total.
        // Its execution model belongs to the earlier turn; preserve tokens but fail pricing closed.
        const observed = this.threadUsageTotals.get(usageThreadId);
        if (total && observed && usageAtLeast(total, observed) && hasUsage(subtractUsage(total, observed))) {
          this.ambiguousChildModels.add(usageThreadId);
        }
        return;
      }
      const replayedSettledTurn = context.parentToolUseId
        ? notificationTurnId != null && this.completedSubagentTurnIds.get(usageThreadId) === notificationTurnId
        : notificationTurnId != null && (
          notificationTurnId === this.completedTurnId || (this.turnId != null && notificationTurnId !== this.turnId)
        );
      const previousTotal = this.threadUsageTotals.get(usageThreadId) ?? null;
      const candidateTotal = total ? fillUsage(total, previousTotal) : null;
      const usableTotal = candidateTotal && (!previousTotal || usageAtLeast(candidateTotal, previousTotal))
        ? candidateTotal
        : null;
      if (usableTotal) this.threadUsageTotals.set(usageThreadId, usableTotal);
      if (replayedSettledTurn) return;

      if (context.parentToolUseId) {
        if (usableTotal) {
          const baseline = this.subagentUsageBaselines.get(usageThreadId)
            ?? previousTotal
            ?? (last ? subtractUsage(usableTotal, last) : usableTotal);
          this.subagentUsageBaselines.set(usageThreadId, baseline);
          if (usageAtLeast(usableTotal, baseline)) {
            let delta = preserveNonCumulativeUsage(
              subtractUsage(usableTotal, baseline),
              this.pendingSubagentUsage.get(usageThreadId) ?? null,
              usableTotal,
            );
            const partial = last ? usageMissingFromTotal(last, usableTotal) : null;
            if (partial && hasUsage(partial)) {
              if (lastIsPerResponse && this.admitLastOnlyUsage(usageThreadId, last!)) {
                delta = addUsage(delta, partial);
              } else if (!lastIsPerResponse) {
                delta = replaceNonCumulativeUsage(delta, last!, usableTotal);
              }
            }
            if (hasUsage(delta)) this.pendingSubagentUsage.set(usageThreadId, delta);
          }
        } else if (!total && last) {
          if (!lastIsPerResponse) this.pendingSubagentUsage.set(usageThreadId, last);
          else if (this.admitLastOnlyUsage(usageThreadId, last)) {
            this.pendingSubagentUsage.set(
              usageThreadId,
              addUsage(this.pendingSubagentUsage.get(usageThreadId) ?? null, last),
            );
          }
        }
        this.emitPendingSubagentUsage(usageThreadId, lastIsPerResponse ? last?.input : undefined);
      } else if (!this.turnUsageClosed) {
        if (usableTotal) {
          const baseline = this.turnUsageBaseline
            ?? previousTotal
            ?? (last ? subtractUsage(usableTotal, last) : usableTotal);
          this.turnUsageBaseline = baseline;
          if (usageAtLeast(usableTotal, baseline)) {
            let delta = preserveNonCumulativeUsage(
              subtractUsage(usableTotal, baseline),
              this.pendingTurnUsage,
              usableTotal,
            );
            const partial = last ? usageMissingFromTotal(last, usableTotal) : null;
            if (partial && hasUsage(partial)) {
              if (lastIsPerResponse && this.admitLastOnlyUsage(usageThreadId, last!)) {
                delta = addUsage(delta, partial);
              } else if (!lastIsPerResponse) {
                delta = replaceNonCumulativeUsage(delta, last!, usableTotal);
              }
            }
            if (hasUsage(delta)) this.pendingTurnUsage = delta;
          }
        } else if (!total && last) {
          if (!lastIsPerResponse) this.pendingTurnUsage = last;
          else if (this.admitLastOnlyUsage(usageThreadId, last)) {
            this.pendingTurnUsage = addUsage(this.pendingTurnUsage, last);
          }
        }
        this.emitPendingTurnUsage(lastIsPerResponse ? last?.input : undefined);
        // App-server reports the model's context window beside the usage. The last request's
        // input (cache included) plus its output is what sits in the window now, which is the
        // same figure the Codex CLI's own "context left" reads from.
        const window = p?.tokenUsage?.modelContextWindow ?? p?.tokenUsage?.model_context_window;
        if (last && typeof window === "number" && Number.isFinite(window) && window > 0 &&
            (last.input != null || last.output != null)) {
          this.cb.onAcpUsage?.({
            contextTokensUsed: Math.max(0, (last.input ?? 0) + (last.output ?? 0)),
            contextWindow: Math.floor(window),
          });
        }
      }
    });
    peer.onNotification("account/rateLimits/updated", (payload: Json) => {
      this.cb.onSubscriptionUsage?.({ provider: "codex", kind: "sparse", payload });
    });
    peer.onNotification("turn/completed", (p: Json) => {
      this.background()?.hint(p?.threadId);
      if (p?.threadId && p.threadId !== this.threadId) {
        if (this.subagentToolByThread.has(p.threadId)) {
          const turnId = typeof p?.turn?.id === "string" && p.turn.id ? p.turn.id : null;
          if (turnId && this.completedSubagentTurnIds.get(p.threadId) === turnId) return;
          if (turnId) this.completedSubagentTurnIds.set(p.threadId, turnId);
          this.flushSubagentUsage(p.threadId);
          if (p?.turn?.status === "failed") this.updateSubagentLifecycle(p.threadId, "failed");
          if (p?.turn?.status === "interrupted") this.updateSubagentLifecycle(p.threadId, "interrupted");
        }
        return;
      }
      const id = p?.turn?.id;
      if (typeof id !== "string" || !id || id === this.completedTurnId) return;
      if (!this.promptBusy || !this.turnResolve) return;
      if (!this.turnId) {
        // This may be a replay from the interrupted predecessor. It becomes actionable only if the
        // current turn/start request or turn/started notification confirms the exact same id.
        this.deferRootTurnTerminal(id, p);
        return;
      }
      if (id !== this.turnId) return;
      this.completeRootTurn(p, this.promptGeneration, id);
    });
    peer.onNotification("turn/failed", (p: Json) => {
      this.background()?.hint(p?.threadId);
      if (p?.threadId && p.threadId !== this.threadId) {
        if (this.subagentToolByThread.has(p.threadId)) {
          const turnId = typeof p?.turn?.id === "string" && p.turn.id ? p.turn.id : null;
          if (turnId && this.completedSubagentTurnIds.get(p.threadId) === turnId) return;
          if (turnId) this.completedSubagentTurnIds.set(p.threadId, turnId);
          this.flushSubagentUsage(p.threadId);
          this.updateSubagentLifecycle(p.threadId, "failed");
        }
        return;
      }
      const id = p?.turn?.id ?? p?.turnId;
      if (typeof id !== "string" || !id || id === this.completedTurnId) return;
      if (!this.promptBusy || !this.turnResolve) return;
      const failure = {
        ...p,
        turn: { ...p?.turn, id, status: "failed", error: p?.error ?? p?.turn?.error },
      };
      if (!this.turnId) {
        // Older App Servers can report this legacy terminal shape before turn/start responds. It is
        // safe only after that response confirms the exact provider turn id for this prompt.
        this.deferRootTurnTerminal(id, failure);
        return;
      }
      if (id !== this.turnId) return;
      this.completeRootTurn(failure, this.promptGeneration, id);
    });
    peer.onNotification("error", (p: Json) => {
      this.emitDriverError(p?.error ?? p?.message);
    });
  }

  private emitDriverError(error: unknown, category?: ProviderFailureCategory | null): void {
    let message = "";
    if (typeof error === "string") message = error;
    else if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
      message = (error as { message: string }).message;
    } else if (error != null) {
      try {
        message = JSON.stringify(error);
      } catch {
        message = String(error);
      }
    }
    const authenticationDiagnostic = isProviderAuthenticationFailure(message);
    const authentication = shouldRecoverProviderAuthentication(category, authenticationDiagnostic);
    const deduplicationKey = authentication ? `authentication:${message}` : message;
    if (!message || this.emittedErrors.has(deduplicationKey)) return;
    this.emittedErrors.add(deduplicationKey);
    if (authentication) {
      this.signalAuthenticationFailure();
      return;
    }
    if (authenticationDiagnostic) message = "The provider could not complete this turn.";
    const poisoned = classifyPoisonedProviderHistory(message);
    if (poisoned) {
      // The rejection belongs in the transcript as the user-visible evidence for the quarantine,
      // but as a constructed description, never the provider's raw text: the same error could
      // carry an argument excerpt or a thread id, and this event is durable and shareable.
      this.cb.onEvent({ kind: "error", message: poisonedProviderHistoryMessage(poisoned) });
      this.cb.onProviderHistoryUnrecoverable?.(poisoned);
      return;
    }
    this.cb.onEvent({ kind: "error", message });
    // Not a recognized poisoned-history rejection. If it still names an indexed item in the
    // request, record its shape so a second classifier case can one day be evidenced rather than
    // guessed at (#876). This is observation only; the error's handling is unchanged.
    const shape = providerRejectionShape(message);
    if (shape) this.cb.onUnclassifiedProviderRejection?.(shape);
  }

  private signalAuthenticationFailure(): void {
    if (this.cb.onAuthenticationFailure) this.cb.onAuthenticationFailure();
    else this.cb.onStderr("provider authentication is required");
  }

  private emitPendingTurnUsage(requestInputTokens?: number): void {
    const u = this.pendingTurnUsage;
    if (u) {
      const delta = subtractUsage(u, this.emittedTurnUsage ?? {});
      this.emittedTurnUsage = maxUsage(this.emittedTurnUsage, u);
      if (!hasUsage(delta)) return;
      this.cb.onEvent({
        kind: "token_usage",
        inputTokens: delta.input,
        outputTokens: delta.output,
        cachedInputTokens: delta.cached,
        ...(typeof delta.cacheCreation === "number" ? { cacheCreationInputTokens: delta.cacheCreation } : {}),
        ...(typeof delta.reasoning === "number" ? { reasoningOutputTokens: delta.reasoning } : {}),
        ...(this.eventModel()),
        pricingContext: { requestInputTokens: delta.input === requestInputTokens ? requestInputTokens : undefined, serviceTier: this.usageServiceTier ?? this.config.serviceTier ?? "default" },
      });
    }
  }

  /** The configured model, as the attribution for a usage record; app-server reports none itself. */
  private eventModel(): { model?: string } {
    const model = this.turnUsageClosed ? this.usageModel ?? this.config.model : this.usageModel;
    return model && model !== "default" ? { model } : {};
  }

  private closeTurnUsage(): void {
    if (this.turnUsageClosed) return;
    this.turnUsageClosed = true;
    this.emitPendingTurnUsage();
    this.usageServiceTier = this.routingServiceTier ?? "default";
    this.pendingTurnUsage = null;
    this.emittedTurnUsage = null;
  }

  private beginRootTurnUsage(): void {
    if (this.usageServiceTier && this.usageServiceTier !== (this.config.serviceTier ?? "default")) {
      for (const id of this.subagentToolByThread.keys()) this.ambiguousChildTiers.add(id);
    }
    this.usageModel = this.config.model && this.config.model !== "default" ? this.config.model : this.routingModel;
    this.usageServiceTier = this.config.serviceTier ?? "default";
    this.routingServiceTier = this.usageServiceTier;
    this.pendingTurnUsage = null;
    this.emittedTurnUsage = null;
    this.turnUsageBaseline = this.threadId ? this.threadUsageTotals.get(this.threadId) ?? null : null;
    this.lastOnlyUsageFingerprints.delete(this.threadId ?? "root");
    this.turnUsageClosed = false;
  }

  private admitLastOnlyUsage(threadId: string, usage: FlatUsage): boolean {
    const seen = this.lastOnlyUsageFingerprints.get(threadId) ?? new Set<string>();
    this.lastOnlyUsageFingerprints.set(threadId, seen);
    const fingerprint = usageFingerprint(usage);
    if (seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  }

  /** Map an item.started/completed payload to our normalized events. */
  private onItem(item: Json, completed: boolean, threadId?: unknown, turnId?: unknown): void {
    if (!item || this.disposed) return;
    const context = this.eventContext(threadId);
    if (!context.accepted) return;
    const parentToolUseId = context.parentToolUseId;
    const id = scopedCodexItemId(item.id, threadId, this.threadId) ?? "item";
    // Keep full provider-owned input only while the root item is running. Display titles are
    // truncated and cannot prove the CLI grammar. Other threads cannot authorize this session.
    if (!parentToolUseId && threadId === this.threadId && this.turnId && turnId === this.turnId) {
      if (completed) this.pendingAdmissionItems.delete(id);
      else if (item.type === "commandExecution" || (item.type === "mcpToolCall" &&
          item.server === "wollipog" && item.tool === "consume_workflow_decision")) {
        this.pendingAdmissionItems.set(id, item);
      }
    }
    switch (item.type) {
      case "userMessage": {
        // A steered user message can arrive before the turn/steer response. Suppress both item
        // lifecycle notifications: SessionManager appends the one canonical user_message only
        // after provider acceptance and tags it with this same submission identity.
        const clientId = item.clientId;
        if (typeof clientId === "string" && this.steerClientIds.has(clientId) && completed) {
          this.steerClientIds.delete(clientId);
        }
        // Explicit skill input is the one skill invocation the protocol reports directly.
        codexSkillInputNames(item.content).forEach((name, index) => {
          const skillId = `${id}:skill:${index}`;
          if (!this.seenItems.has(skillId)) {
            this.emitTool(skillId, skillToolTitle(name), SKILL_TOOL_KIND, "completed", parentToolUseId);
          }
        });
        break;
      }
      case "agentMessage":
        if (completed && item.text && !parentToolUseId) this.reviewOutputText = String(item.text);
        // Keep the legacy event SEQUENCE for rolling compatibility: an older dashboard ignores
        // messageId, so emitting a second authoritative completion after deltas would duplicate
        // the bubble. A completion-only item is already whole and may be marked final safely.
        if (completed && item.text && !this.seenItems.has(`msg:${id}`)) {
          this.seenItems.add(`msg:${id}`);
          if (!parentToolUseId) this.streamedAgentResponse = true;
          this.cb.onEvent({
            kind: "agent_message",
            text: String(item.text),
            messageId: id,
            final: true,
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
        }
        if (completed && item.questions != null && !this.seenAsyncQuestionItems.has(id)) {
          this.seenAsyncQuestionItems.add(id);
          if (this.seenAsyncQuestionItems.size > 256) {
            this.seenAsyncQuestionItems.delete(this.seenAsyncQuestionItems.values().next().value!);
          }
          const normalized: CodexAsyncQuestions = parentToolUseId ? { rejected: "subagent" }
            : item.delivery !== "async" ? { rejected: `delivery=${diagnosticValue(item.delivery)}` }
            : normalizeCodexAsyncQuestions(item.questions);
          if ("questions" in normalized) {
            this.cb.onEvent({ kind: "question_request", requestId: `codex-async:${id}`, questions: normalized.questions, async: true });
          } else {
            this.cb.onStderr(`unsupported Codex async question item=${diagnosticValue(id)} reason=${normalized.rejected} — reporting a compatibility error`);
            void this.reportRejectedAsyncQuestion(id, normalized.rejected, !parentToolUseId);
          }
        }
        break;
      case "reasoning":
        if (completed && item.text && !this.seenItems.has(`think:${id}`)) {
          this.cb.onEvent({
            kind: "agent_thought",
            text: String(item.text),
            messageId: id,
            final: true,
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
        }
        break;
      case "commandExecution": {
        const status: ToolStatus = completed
          ? typeof item.exitCode === "number"
            ? item.exitCode === 0 ? "completed" : "failed"
            : item.status === "completed" ? "completed" : "failed"
          : "in_progress";
        const exitCode = completed && Number.isSafeInteger(item.exitCode) ? item.exitCode : undefined;
        const skill = codexCommandSkillName(item.commandActions, item.cwd ?? this.cwd, this.skillPaths,
          this.providerSharesHostFilesystem());
        if (skill == null) {
          this.emitTool(id, `$ ${truncate(redactSignedUrls(String(item.command ?? "")), 80)}`, "execute", status, parentToolUseId,
            undefined, exitCode);
        } else if (this.seenItems.has(id) && !this.seenItems.has(`skill:${id}`)) {
          // The catalog landed after this command started as a plain row. A repeated tool_call
          // replaces the row's title and kind; a status update alone would leave it a command.
          this.seenItems.add(`skill:${id}`);
          this.cb.onEvent({
            kind: "tool_call",
            toolCallId: id,
            title: skillToolTitle(skill),
            toolKind: SKILL_TOOL_KIND,
            status,
            ...(parentToolUseId ? { parentToolUseId } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
          });
        } else {
          this.seenItems.add(`skill:${id}`);
          this.emitTool(id, skillToolTitle(skill), SKILL_TOOL_KIND, status, parentToolUseId, undefined, exitCode);
        }
        const out = item.aggregatedOutput ?? item.output;
        if (completed && out) {
          this.cb.onEvent({
            kind: "command_output",
            text: truncate(redactSignedUrls(String(out)), 2000),
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
        }
        break;
      }
      case "fileChange": {
        const changes: Json[] = item.changes ?? [];
        for (const ch of changes) if (ch?.path) {
          this.cb.onEvent({
            kind: "file_edit",
            path: ch.path,
            diff: ch.diff,
            ...(parentToolUseId ? { parentToolUseId } : {}),
          });
        }
        this.emitTool(id, `edit ${changes.length} file(s)`, "edit", completed ? "completed" : "in_progress", parentToolUseId);
        break;
      }
      case "mcpToolCall":
      case "webSearch": {
        const title = item.type === "webSearch" ? `web_search: ${item.query ?? ""}` : `${item.server ?? ""}/${item.tool ?? ""}`;
        this.emitTool(
          id,
          title,
          item.type === "webSearch" ? "fetch" : "other",
          completed ? "completed" : "in_progress",
          parentToolUseId,
        );
        if (completed && item.server === ASSISTANT_MCP_SERVER_NAME && !item.error && !item.result?.isError) {
          const receiptKey = assistantTranscriptReceiptKey(item.result?.content?.[0]?.text);
          if (receiptKey) this.cb.onEvent({ kind: "tool_call_update", toolCallId: id,
            status: "completed", assistantReceiptKey: receiptKey, ...(parentToolUseId ? { parentToolUseId } : {}) });
        }
        break;
      }
      case "todoList": {
        const items: Json[] = item.items ?? [];
        const entries: PlanEntry[] = items.map((t) => ({
          content: String(t.text ?? t.content ?? ""),
          status: t.completed || t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending",
        }));
        if (entries.length) {
          this.cb.onEvent({ kind: "plan", entries, ...(parentToolUseId ? { parentToolUseId } : {}) });
        }
        break;
      }
      case "collabAgentToolCall":
        this.onCollabItem(item, completed, id, parentToolUseId);
        if (completed && item.status === "completed" && threadId === item.senderThreadId &&
            typeof threadId === "string" && ["spawnAgent", "resumeAgent", "sendInput"].includes(item.tool) &&
            Array.isArray(item.receiverThreadIds)) {
          for (const receiver of item.receiverThreadIds) {
            if (boundedProviderCorrelationId(receiver)) this.background()?.bind(threadId, receiver);
          }
        }
        break;
    }
  }

  /** Skill paths are compared in the provider's filesystem view. Only a native launch outside a
   * WSL, container, or cloud boundary may canonicalize them against the runner's own view. */
  private providerSharesHostFilesystem(): boolean {
    const backend = this.opts.isolation?.backend;
    return this.opts.context?.kind === "native" &&
      (backend == null || backend === "bwrap" || backend === "seatbelt" || backend === "windows-job");
  }

  /** Remote installations belong to the signed-in account, rather than config.toml. Refresh
   * through Codex so each isolated home downloads its own bundles and respects account policy.
   * Older servers and network failures retain the previously available inventory. */
  private async reconcilePlugins(
    reason: "session_start" | "turn_start",
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    const peer = this.peer;
    // A review session installs and reconciles nothing.
    if (!peer || this.disposed || !isCurrent() || this.opts.review) return;
    const request = async (method: string, params: Json): Promise<Json | null> => {
      if (this.unsupportedPluginMethods.has(method) || this.peer !== peer || this.disposed || !isCurrent()) return null;
      try {
        return await peer.requestWithDeadline<Json>(method, params, Date.now() + PLUGIN_RECONCILE_TIMEOUT_MS);
      } catch (error) {
        if (this.peer !== peer || this.disposed || !isCurrent()) return null;
        const code = (error as Json)?.code;
        const unsupported = code === -32601 || (code === -32600 &&
          /unknown variant|unknown method|method not found/iu.test(String((error as Json)?.message)));
        if (unsupported) this.unsupportedPluginMethods.add(method);
        const outcome = unsupported ? "unsupported" : "failed";
        const warning = `${method}:${outcome}`;
        if (!this.pluginSyncWarnings.has(warning)) {
          this.pluginSyncWarnings.add(warning);
          // Provider error messages can include endpoints and credentials. Record only shape.
          this.cb.onStderr(JSON.stringify({ event: "codex_plugin_sync", method, outcome,
            ...(typeof code === "number" ? { errorCode: code } : {}) }));
        }
        return null;
      }
    };
    const result = await request("plugin/reconcile", { reason: `wollipog_${reason}` });
    if (this.peer !== peer || this.disposed || !isCurrent()) return;
    const changed = Array.isArray(result?.changedPlugins) ? result.changedPlugins : [];
    const failedCount = Array.isArray(result?.failedRemotePluginIds) ? result.failedRemotePluginIds.length : 0;
    if (changed.length || failedCount) {
      this.cb.onStderr(JSON.stringify({ event: "codex_plugin_sync", method: "plugin/reconcile",
        outcome: failedCount ? "partial" : "changed", changedPluginCount: changed.length, failedPluginCount: failedCount }));
    }
    if (this.threadId) {
      // Reconciliation publishes bundles, but does not acknowledge runtime readiness. Explicitly
      // invalidate MCP runtimes for affected plugins, then publish the connector tool snapshot.
      if (changed.some((plugin: Json) => plugin?.hasMcps || plugin?.hasApps)) {
        await request("config/mcpServer/reload", null);
      }
      await request("app/installed", { threadId: this.threadId, forceRefresh: true });
      if (result) this.refreshSkillCatalog();
    }
  }

  /** Best-effort: a failed, unsupported, or unanswered lookup keeps the previous catalog. At most
   * one bounded request is in flight per server; invalidations meanwhile rerun it once afterwards,
   * and a response from a replaced server is dropped. */
  private refreshSkillCatalog(): void {
    const peer = this.peer;
    if (!peer || this.disposed) return;
    if (this.skillCatalogPeer === peer) {
      this.skillCatalogStale = true;
      return;
    }
    this.skillCatalogPeer = peer;
    this.skillCatalogStale = false;
    const settle = () => {
      if (this.skillCatalogPeer !== peer) return;
      this.skillCatalogPeer = null;
      if (this.skillCatalogStale) this.refreshSkillCatalog();
    };
    // Deferred so even a synchronous transport throw becomes an ignored rejection, not a failed thread start.
    Promise.resolve()
      .then(() => peer.requestWithDeadline<Json>("skills/list", { cwds: [this.cwd] }, Date.now() + SKILL_CATALOG_TIMEOUT_MS))
      .then((response) => {
        if (this.peer !== peer || this.disposed) return;
        const skills = codexSkillsFromList(response);
        this.skillPaths = codexSkillPathIndex(skills);
        this.invocableSkills = codexInvocableSkills(skills);
        this.reportSessionCommands();
      }, () => {})
      .finally(settle);
  }

  private emitTool(
    id: string,
    title: string,
    toolKind: string,
    status: string,
    parentToolUseId?: string,
    subagentLifecycle?: AuthoritativeSubagentLifecycle,
    exitCode?: number,
  ): void {
    if (!this.seenItems.has(id)) {
      this.seenItems.add(id);
      this.cb.onEvent({
        kind: "tool_call",
        toolCallId: id,
        title,
        toolKind,
        status,
        ...(parentToolUseId ? { parentToolUseId } : {}),
        ...(subagentLifecycle ? { subagentLifecycle } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
    } else {
      this.cb.onEvent({
        kind: "tool_call_update",
        toolCallId: id,
        status,
        ...(parentToolUseId ? { parentToolUseId } : {}),
        ...(subagentLifecycle ? { subagentLifecycle } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
    }
  }
}

/**
 * Best-effort summary of a Guardian auto-review verdict for the activity log. The
 * payload is flagged [UNSTABLE] in the schema, so dig defensively and bail to null
 * (no event) rather than risk emitting garbage if the shape shifts.
 */
const REVIEW_OUTCOMES = {
  approved: "allowed",
  denied: "denied",
  escalated: "escalated",
  timedOut: "timed_out",
  aborted: "aborted",
} as const;
const REVIEW_RISK_LEVELS = new Set(["low", "medium", "high"]);

/** Codex 0.154.x reports unified-exec commands after applying Rust shlex::try_join to
 * `[absolute-shell, -c|-lc, raw-script]`. Admission needs the raw script that was actually
 * reviewed, but must not accept a general shell rendering as trusted identity. Decode only the
 * canonical single-quoted representation that can contain the merge command alphabet; unusual
 * shells and quoting strategies remain visible but fail closed downstream. */
const CODEX_PROVIDER_SHELLS = new Set(["ash", "bash", "dash", "ksh", "sh", "zsh"]);
const CODEX_SHLEX_UNQUOTED = /^[+\-./:@\]_0-9A-Za-z]+$/u;
const CODEX_SINGLE_QUOTED_SHELL_WRAPPER =
  /^(\/[+\-./:@\]_0-9A-Za-z]+) (-c|-lc) '([^'\\^\x00-\x1f\x7f]+)'$/u;

function codexProviderShellScript(command: string): string | null {
  const match = CODEX_SINGLE_QUOTED_SHELL_WRAPPER.exec(command);
  if (!match) return null;
  const shellPath = match[1];
  const script = match[3];
  if (!shellPath || !script) return null;
  const shell = shellPath.slice(shellPath.lastIndexOf("/") + 1);
  // shlex::try_join leaves fully safe words unquoted. Requiring an unsafe byte proves this exact
  // shape is its canonical representation, rather than merely another shell-equivalent spelling.
  if (!CODEX_PROVIDER_SHELLS.has(shell) || CODEX_SHLEX_UNQUOTED.test(script)) return null;
  return script;
}

function boundedProviderCorrelationId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 &&
    !/[\x00-\x1f\x7f]/u.test(value);
}

type ProviderEnqueueEvent =
  | { kind: "admission"; own: boolean; turnId: unknown; itemId: unknown }
  | { kind: "command"; eligible: boolean; turnId: unknown; itemId: unknown };

/** A consume call that may have armed this exact enqueue: one naming the command, or one whose
 * arguments cannot be read. Its occurrence and outcome do not matter; an unreadable call is
 * counted rather than assumed harmless. */
function workflowActionAdmissionBoundary(item: Json, command: string): boolean {
  if (item?.type !== "mcpToolCall" || item?.server !== "wollipog" || item?.tool !== "consume_workflow_decision") return false;
  const args = item?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return true;
  return (args as Json)?.action?.command === command;
}

/** The successful command this occurrence's admission landed, by provider order (#3991): its one
 * completed admission, then exactly one exact command that exited 0 before any other occurrence's
 * admission of that command, eligible and in the admission's turn, and no exact command that
 * exited 0 after it, even in a turn that cannot prove anything itself. Another call for this same
 * occurrence never arms a second grant, so it neither ends the window nor counts. Anything else,
 * including interleaved admissions, two commands after one admission, or a later command, is
 * ambiguous and yields null. */
function landedCommandForAdmission(timeline: ProviderEnqueueEvent[]): { turnId: string; itemId: string } | null {
  const own = timeline.flatMap((event, index) => event.kind === "admission" && event.own ? [index] : []);
  if (own.length !== 1) return null;
  const admission = timeline[own[0]!]!;
  if (!boundedProviderCorrelationId(admission.turnId) || !boundedProviderCorrelationId(admission.itemId)) return null;
  const after = timeline.slice(own[0]! + 1);
  const end = after.findIndex((event) => event.kind === "admission" && !event.own);
  const window = (end === -1 ? after : after.slice(0, end)).filter((event) => event.kind === "command");
  const commands = timeline.filter((event) => event.kind === "command");
  const landed = window.length === 1 ? window[0]! : null;
  return landed?.kind === "command" && landed.eligible && commands.at(-1) === landed &&
      boundedProviderCorrelationId(landed.turnId) && boundedProviderCorrelationId(landed.itemId) &&
      landed.turnId === admission.turnId
    ? { turnId: landed.turnId, itemId: landed.itemId } : null;
}

/** The historical provider transcript is the durable causal fence when the bounded runner event
 * tail no longer contains the old command. Require the exact Wollipog admission call, its armed
 * response, and the successful command later in the same completed turn. */
function completedWorkflowActionAdmission(item: Json, occurrenceId: string, command: string): boolean {
  if (item?.type !== "mcpToolCall" || item?.server !== "wollipog" ||
      item?.tool !== "consume_workflow_decision" || item?.status !== "completed" || item?.error != null ||
      !boundedProviderCorrelationId(item?.id) || !item?.arguments ||
      typeof item.arguments !== "object" || Array.isArray(item.arguments)) return false;
  const args = item.arguments as Json;
  if (args?.occurrenceId !== occurrenceId || args?.action?.kind !== "pr_merge_enqueue" ||
      args?.action?.command !== command) return false;
  const text = item?.result?.content?.[0]?.text;
  if (typeof text !== "string" || text.length > 100_000) return false;
  try {
    const parsed = JSON.parse(text) as Json;
    return parsed?.decision?.occurrenceId === occurrenceId && parsed?.decision?.status === "approved" &&
      parsed?.decision?.actionAdmission?.kind === "pr_merge_enqueue" &&
      parsed?.decision?.actionAdmission?.command === command;
  } catch {
    return false;
  }
}

export function parseReviewDecision(p: Json): ReviewDecision | null {
  const r = p?.review ?? p?.autoApprovalReview ?? p?.guardianApprovalReview ?? p?.item ?? p;
  const status = r?.status;
  if (status === "inProgress" || typeof status !== "string" || !(status in REVIEW_OUTCOMES)) return null;
  const reviewId = r?.reviewId ?? r?.id ?? p?.reviewId ?? p?.itemId ?? p?.approvalId ?? p?.turnId;
  if (typeof reviewId !== "string" || !reviewId) return null;
  const riskLevel = typeof r?.riskLevel === "string" && REVIEW_RISK_LEVELS.has(r.riskLevel)
    ? r.riskLevel as ReviewDecision["riskLevel"]
    : undefined;
  const rationale = typeof r?.rationale === "string" && r.rationale.trim()
    ? truncate(r.rationale.trim(), 200)
    : undefined;
  const requestId = r?.requestId ?? r?.approvalId ?? p?.requestId ?? p?.approvalId;
  const approvalReviewReceipt = guardianApprovalReviewReceipt(p);
  return {
    reviewId,
    reviewer: { kind: "agent", id: "codex-guardian" },
    outcome: REVIEW_OUTCOMES[status as keyof typeof REVIEW_OUTCOMES],
    ...(riskLevel ? { riskLevel } : {}),
    ...(rationale ? { rationale } : {}),
    ...(typeof requestId === "string" && requestId ? { requestId } : {}),
    ...(approvalReviewReceipt ? { approvalReviewReceipt } : {}),
  };
}

/** Extract only the current typed App Server approval-review completion envelope. The surrounding
 * review parser is deliberately liberal for display compatibility, but action admission fails
 * closed unless every correlation field and the exact command are on the documented top-level
 * shape. This receipt does not prove command execution or a provider grant lifetime. */
function guardianApprovalReviewReceipt(p: Json): ReviewDecision["approvalReviewReceipt"] {
  const review = p?.review;
  const action = p?.action;
  const input = typeof action?.command === "string" ? codexProviderShellScript(action.command) : null;
  if (p?.decisionSource !== "agent" || review?.status !== "approved" ||
      action?.type !== "command" || action?.source !== "unifiedExec" ||
      !boundedProviderCorrelationId(p?.threadId) || !boundedProviderCorrelationId(p?.turnId) ||
      !boundedProviderCorrelationId(p?.targetItemId) || !boundedProviderCorrelationId(p?.reviewId) ||
      typeof action?.command !== "string" ||
      action.command.length < 1 || action.command.length > 2000 || !input) return undefined;
  return {
    transport: "codex-app-server",
    threadId: p.threadId,
    turnId: p.turnId,
    itemId: p.targetItemId,
    toolName: "commandExecution",
    input,
    inputSha256: createHash("sha256").update(input, "utf8").digest("hex"),
  };
}

function approvalTitle(params: Json): string {
  if (params?.command) return `Run: ${truncate(String(params.command), 80)}`;
  if (params?.changes || params?.fileChange) return "Apply file changes";
  if (params?.permissions) return "Grant elevated permissions";
  if (params?.reason) return String(params.reason);
  return "Codex requests approval";
}

export function approvalContext(
  method: string,
  params: Json,
  escalated: boolean,
  activeRoot?: { threadId: string; turnId: string },
  /** The session worktree (its launch cwd): the containment root for Full Control evidence. */
  sessionRoot?: string,
) {
  const toolName = method === PERMISSIONS_METHOD
    ? "permissions"
    : method.includes("fileChange")
      ? "fileChange"
      : "commandExecution";
  const changes = Array.isArray(params?.changes) ? params.changes : null;
  // A single path selector must describe the whole action. Multi-file changes expose no path so
  // a path-scoped auto-allow rule fails closed instead of authorizing by only the first file.
  const onlyChange = changes?.length === 1 ? changes[0] : changes ? null : params?.fileChange;
  const path = params?.path ?? params?.filePath ?? onlyChange?.path ?? onlyChange?.filePath;
  const changedPath = onlyChange?.path ?? onlyChange?.filePath;
  const verifiedFilePath = changes && changes.length !== 1 ? null :
    typeof changedPath === "string" && (path === undefined || path === changedPath) ? changedPath :
      !changes && !params?.fileChange && typeof path === "string" ? path : null;
  const branch = params?.branch ?? params?.branchName;
  const providerCommand = typeof params?.command === "string" && params.command
    ? params.command : null;
  const displayInput = providerCommand ?? (typeof params?.reason === "string" ? params.reason : null);
  // Current App Servers expose commandExecution input through the same shlex-joined wrapper used
  // by Guardian. Preserve older raw command input and all unsupported shapes unchanged so the
  // downstream exact-command matcher remains fail closed. Explanatory reason remains display-only.
  const commandInput = toolName === "commandExecution" && providerCommand
    ? codexProviderShellScript(providerCommand) ?? providerCommand
    : null;
  const input = commandInput ?? displayInput;
  const commandIdentity = commandInput && commandInput.length <= 2000 && activeRoot &&
      boundedProviderCorrelationId(params?.threadId) && params.threadId === activeRoot.threadId &&
      boundedProviderCorrelationId(params?.turnId) && params.turnId === activeRoot.turnId &&
      boundedProviderCorrelationId(params?.itemId)
    ? {
        transport: "codex-app-server" as const,
        threadId: params.threadId,
        turnId: params.turnId,
        itemId: params.itemId,
        input: commandInput,
      }
    : undefined;
  const networkRequested = params?.permissions?.network;
  return {
    toolName,
    ...(["networkApprovalContext", "additionalPermissions", "permissions", "sandbox", "sandboxPolicy", "sandboxPermissions", "sandbox_permissions"]
      .some((key) => params?.[key] != null) ? { providerPermissionExpansion: true } : {}),
    ...(method === PERMISSIONS_METHOD ? { operation: { kind: "permission_grant" as const, lifetime: "session" as const } } :
      commandInput && commandInput.length <= 2000 ? { operation: campaignOperationEvidence(toolName, { kind: "command", input: commandInput,
      ...(typeof params?.cwd === "string" && params.cwd.length <= 1024 ? { cwd: params.cwd } : {}) }, sessionRoot) } :
      toolName === "fileChange" && verifiedFilePath && verifiedFilePath.length <= 1024 ? { operation: campaignOperationEvidence(toolName, { kind: "file", path: verifiedFilePath }, sessionRoot) } : {}),
    ...(typeof input === "string" && input ? { input: truncate(input, 2000) } : {}),
    ...(commandIdentity ? { commandIdentity } : {}),
    ...(typeof path === "string" && path ? { path: truncate(path, 1024) } : {}),
    ...(networkRequested ? { network: typeof networkRequested === "string" ? truncate(networkRequested, 1024) : "requested" } : {}),
    ...(typeof branch === "string" && branch ? { branch: truncate(branch, 1024) } : {}),
    ...(escalated ? { escalatedBy: { kind: "agent" as const, id: "codex-guardian" } } : {}),
  };
}

const USAGE_FIELDS = ["input", "output", "cached", "cacheCreation", "reasoning"] as const;

function usageValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** Dig token counts out of the app-server's nested token-usage object. */
function flattenUsage(tu: Json): FlatUsage | null {
  if (!tu) return null;
  const u = tu.total ?? tu.lastTurn ?? tu.tokenUsage ?? tu;
  const input = usageValue(u.input_tokens ?? u.inputTokens ?? u.input);
  const output = usageValue(u.output_tokens ?? u.outputTokens ?? u.output);
  const cached = usageValue(u.cached_input_tokens ?? u.cachedInputTokens ?? u.cached);
  const cacheCreation = usageValue(
    u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? u.cache_creation ?? u.cacheCreation,
  );
  const rawReasoning = usageValue(u.reasoning_output_tokens ?? u.reasoningOutputTokens ?? u.reasoning);
  const reasoning = rawReasoning == null ? undefined : output == null ? rawReasoning : Math.min(output, rawReasoning);
  if (input == null && output == null) return null;
  return { input, output, cached, cacheCreation, reasoning };
}

function addUsage(left: FlatUsage | null, right: FlatUsage): FlatUsage {
  const result: FlatUsage = {};
  for (const field of USAGE_FIELDS) {
    if (left?.[field] != null || right[field] != null) result[field] = (left?.[field] ?? 0) + (right[field] ?? 0);
  }
  if (result.output != null && result.reasoning != null) result.reasoning = Math.min(result.output, result.reasoning);
  return result;
}

function subtractUsage(total: FlatUsage, baseline: FlatUsage): FlatUsage {
  const result: FlatUsage = {};
  for (const field of USAGE_FIELDS) {
    if (total[field] != null) {
      result[field] = Math.max(0, (total[field] ?? 0) - (baseline[field] ?? 0));
    }
  }
  if (result.output != null && result.reasoning != null) result.reasoning = Math.min(result.output, result.reasoning);
  return result;
}

function maxUsage(left: FlatUsage | null, right: FlatUsage): FlatUsage {
  const result: FlatUsage = {};
  for (const field of USAGE_FIELDS) {
    if (left?.[field] != null || right[field] != null) {
      result[field] = Math.max(left?.[field] ?? 0, right[field] ?? 0);
    }
  }
  if (result.output != null && result.reasoning != null) result.reasoning = Math.min(result.output, result.reasoning);
  return result;
}

function usageAtLeast(total: FlatUsage, baseline: FlatUsage): boolean {
  return USAGE_FIELDS.every((field) => total[field] == null || baseline[field] == null || total[field]! >= baseline[field]!);
}

function fillUsage(usage: FlatUsage, fallback: FlatUsage | null): FlatUsage {
  if (!fallback) return usage;
  const result = { ...usage };
  for (const field of USAGE_FIELDS) if (result[field] == null && fallback[field] != null) result[field] = fallback[field];
  return result;
}

function hasUsage(usage: FlatUsage): boolean {
  return USAGE_FIELDS.some((field) => (usage[field] ?? 0) > 0);
}

function usageMissingFromTotal(last: FlatUsage, total: FlatUsage): FlatUsage {
  const result: FlatUsage = {};
  for (const field of USAGE_FIELDS) if (total[field] == null && last[field] != null) result[field] = last[field];
  return result;
}

function preserveNonCumulativeUsage(delta: FlatUsage, pending: FlatUsage | null, total: FlatUsage): FlatUsage {
  if (!pending) return delta;
  const result = { ...delta };
  for (const field of USAGE_FIELDS) if (total[field] == null && pending[field] != null) result[field] = pending[field];
  return result;
}

function replaceNonCumulativeUsage(delta: FlatUsage, latest: FlatUsage, total: FlatUsage): FlatUsage {
  const result = { ...delta };
  for (const field of USAGE_FIELDS) if (total[field] == null && latest[field] != null) result[field] = latest[field];
  if (result.output != null && result.reasoning != null) result.reasoning = Math.min(result.output, result.reasoning);
  return result;
}

function usageFingerprint(usage: FlatUsage): string {
  return USAGE_FIELDS.map((field) => usage[field] ?? "").join(":");
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "..." : s;
}

/** A parked structured question awaiting the normalized answer_question route. */
interface PendingQuestion {
  questions: AgentQuestion[];
  resolve: (response: Json) => void;
  response: (answers: Record<string, string | string[]>, action?: "submit" | "dismiss") => Json;
}

const MAX_STRUCTURED_QUESTIONS = 20;
/** How long the rejected-async-question steer may wait for Codex before the notice asks the user to
 * prompt the agent instead. */
const ASYNC_QUESTION_REJECTION_STEER_MS = 5_000;
const MAX_QUESTION_OPTIONS = 20;
const MAX_QUESTION_ID = 256;
const MAX_QUESTION_HEADER = 80;
const MAX_QUESTION_TEXT = 2000;
// Async titles carry the complete decision brief, including review details and evidence links.
// Preserve that context verbatim while bounding provider-controlled input separately from labels.
const MAX_ASYNC_QUESTION_TEXT = 64 * 1024;
/** Provider free-text bound. The shared protocol default keeps the driver, the dashboard's submit
 * gate, and the control plane's authoritative validation on one number. */
const MAX_FREE_TEXT = DEFAULT_QUESTION_FREE_TEXT_MAX_LENGTH;
const MAX_DIAGNOSTIC_VALUE = 120;

function boundedString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** Render a provider-controlled value for a diagnostic. The value reaches stderr and the durable
 * runner log, so it is always bounded and objects are never stringified in full. */
export function diagnosticValue(value: unknown): string {
  if (value == null) return "?";
  const text = typeof value === "string" ? value : typeof value === "object" ? "[object]" : String(value);
  return text.length > MAX_DIAGNOSTIC_VALUE ? `${text.slice(0, MAX_DIAGNOSTIC_VALUE)}…` : text;
}

function distinctQuestionIds(questions: AgentQuestion[]): boolean {
  return new Set(questions.map((question) => question.id)).size === questions.length;
}

function normalizedOptions(raw: unknown): AgentQuestion["options"] | null {
  if (!Array.isArray(raw) || raw.length > MAX_QUESTION_OPTIONS) return null;
  const options = raw.map((option: Json) => {
    const label = boundedString(option?.label, MAX_QUESTION_ID);
    const description = boundedString(option?.description, MAX_QUESTION_TEXT);
    if (!label || !description) return null;
    return { label, description };
  });
  if (options.some((option) => option == null)) return null;
  const valid = options as AgentQuestion["options"];
  return new Set(valid.map((option) => option.label)).size === valid.length ? valid : null;
}

/** A rejection names the failing rule with bounded values so the runner log explains the
 * compatibility error without recording provider-controlled text. */
export type CodexAsyncQuestions = { questions: AgentQuestion[] } | { rejected: string };

/** App Server agentMessage.questions uses titles and plain string choices, not the blocking
 * requestUserInput shape. Its answer is a later user turn, never a JSON-RPC request response.
 * Codex documents no upper bound on the count ("one or more questions"), unlike requestUserInput's
 * three (#3724); MAX_STRUCTURED_QUESTIONS is only a defensive cap on one event's size. */
export function normalizeCodexAsyncQuestions(raw: unknown): CodexAsyncQuestions {
  if (!Array.isArray(raw)) return { rejected: "questions_shape" };
  if (raw.length === 0 || raw.length > MAX_STRUCTURED_QUESTIONS) return { rejected: `question_count count=${raw.length}` };
  const questions: AgentQuestion[] = [];
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index];
    const title = boundedString(entry?.title, MAX_ASYNC_QUESTION_TEXT);
    if (!title) {
      return { rejected: `${typeof entry?.title === "string" ? "title_length" : "title_shape"} index=${index}` };
    }
    if (entry.options != null && !Array.isArray(entry.options)) return { rejected: `option_shape index=${index}` };
    const options = entry.options == null ? [] : entry.options.map((value: unknown) => boundedString(value, MAX_QUESTION_ID));
    if (options.length > MAX_QUESTION_OPTIONS) return { rejected: `option_count index=${index} count=${options.length}` };
    if (options.some((value: string | null) => !value)) return { rejected: `option_shape index=${index}` };
    if (new Set(options).size !== options.length) return { rejected: `duplicate_options index=${index}` };
    questions.push({
      id: String(index), question: title,
      options: options.map((label: string) => ({ label })),
      allowOther: true, inputFormat: "text", maxLength: MAX_FREE_TEXT,
    });
  }
  return { questions };
}

/** Normalize Codex's item/tool/requestUserInput request without synthesizing a user message. */
export function normalizeCodexUserInput(params: Json): NormalizedQuestionRequest | null {
  if (!Array.isArray(params?.questions) || params.questions.length === 0 || params.questions.length > 3) return null;
  const questions: AgentQuestion[] = [];
  for (const raw of params.questions) {
    const id = boundedString(raw?.id, MAX_QUESTION_ID);
    const question = boundedString(raw?.question, MAX_QUESTION_TEXT);
    const header = boundedString(raw?.header, MAX_QUESTION_HEADER);
    if (!id || !question || !header || (raw?.options != null && !Array.isArray(raw?.options))) return null;
    const options = raw.options == null ? [] : normalizedOptions(raw.options);
    if (!options || (options.length === 0 && raw?.isOther !== true)) return null;
    questions.push({
      id,
      header,
      question,
      options,
      ...(raw?.multiSelect === true ? { multiSelect: true } : {}),
      ...(raw?.isOther === true ? { allowOther: true, inputFormat: "text" as const, maxLength: MAX_FREE_TEXT } : {}),
      ...(raw?.isSecret === true ? { secret: true } : {}),
    });
  }
  if (!distinctQuestionIds(questions)) return null;
  return {
    questions,
    response: (answers) => ({
      answers: Object.fromEntries(Object.entries(answers).map(([id, answer]) => [
        id,
        { answers: Array.isArray(answer) ? answer : [answer] },
      ])),
    }),
  };
}
