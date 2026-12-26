import { PROVIDER_ACCOUNT_CHOICE_REQUIRED, PROVIDER_ACCOUNT_MODEL_UNKNOWN_SENTENCE, PROVIDER_ACCOUNT_SKIP_TEXT, providerCommandHomeWriteSeparationReport } from "@wollipog/protocol";
import { RETIRED_REVIEW_TOOL_NAMES, REVIEW_JOBS_RETIRED_REASON } from "@wollipog/protocol";
import { normalizeWorkflowDecisionOwnerRule, WORKFLOW_DECISION_OWNER_RULE_QUOTE_MAX_CHARS, WORKFLOW_DECISION_OWNER_RULE_SOURCE_MAX_CHARS } from "@wollipog/protocol";
import { sessionCredentialRefusal } from "./session-credential-error.js";
import { AgentControlRelayNotSentError } from "./agent-control-relay.js";
/** Shared session-management tools for the session-scoped CLI and MCP server. */

import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  administrationPlan,
  CAMPAIGN_FORGE_OPERATIONS,
  campaignRepositoryLocation,
  parseHistoricalEvidenceRead,
  MAX_PROMPT_IMAGE_BYTES,
  PROMPT_IMAGE_MIME_TYPES,
  type HistoricalImageDelivery,
  parseCampaignForge,
  DELEGATED_IMAGE_REVIEW_BRIEF_MAX_CHARS,
  DELEGATED_IMAGE_REVIEW_DEFECT_MAX_CHARS,
  DELEGATED_IMAGE_REVIEW_MAX_DEFECTS,
  DELEGATED_IMAGE_REVIEW_SUMMARY_MAX_CHARS,
  DELEGATED_IMAGE_REVIEW_TOOLS,
  isOrchestratorOnlyCapabilities,
  POLICY_HOOK_ABANDONMENT_MS,
  PACED_VIDEO_REVIEW_MIN_PROTOCOL,
  supportsPacedVideoReviewPeer,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  MAX_SESSION_WORKTREE_REF_DELETIONS,
  pendingRequests,
  SESSION_WORKTREE_CREATE_CLIENT_TIMEOUT_MS,
  TEMPORARY_BRANCH_CREATION_RPC_TIMEOUT_MS,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  UI_EVIDENCE_DECISION_MAX_ITEMS,
  WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS,
  WORKFLOW_QUESTION_ANSWER_MAX_CHARS,
  OWNER_DECISION_LIMITS,
  approvalChoiceRefusal,
  SESSION_WAIT_PROGRESS_REPORT_MS,
  type RunnerCapacityBlocker,
  type SessionWaitKind,
  type SessionWaitReport,
  type SessionWaitReportTarget,
  type SessionStatus,
  type SessionReviewPolicySnapshot,
  type UiEvidenceReviewDelivery,
} from "@wollipog/protocol";
import { contextGhRunner, type GhRunner } from "./campaign-forge-status.js";
import { contextGlabRunner, type GlabRunner } from "./campaign-gitlab-status.js";
import { waitForMergeRequest } from "./merge-request-wait.js";
import {
  parsePullRequestRef,
  PULL_REQUEST_WAIT_DEFAULT_INTERVAL_MS,
  PULL_REQUEST_WAIT_DEFAULT_TIMEOUT_MS,
  PULL_REQUEST_WAIT_MAX_INTERVAL_MS,
  PULL_REQUEST_WAIT_MAX_TIMEOUT_MS,
  PULL_REQUEST_WAIT_MIN_INTERVAL_MS,
  PULL_REQUEST_WAIT_READ_GRACE_MS,
  waitForPullRequest,
} from "./pull-request-wait.js";
import { readMediaFileForAttach } from "./session-artifact-file.js";
import { VERSION } from "./version.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const MCP_PROTOCOL_VERSION = "2025-06-18";
/** Response caps: lists are field-mapped and bounded so a busy manager can't eat the
 * calling session's context window (the MVP mitigation for hundreds of sessions). */
const MAX_ITEMS = 100;
const MAX_LINE = 400;
const DEFAULT_MODEL_PAGE_SIZE = 50;

/** Worker sessions an orchestrator creates may use any interactive/fixed mode EXCEPT
 * bypassPermissions (and codex danger-full-access) — the human still sees the create card. */
const WORKER_PERMISSION_MODES = ["default", "auto", "acceptEdits", "plan", "orchestrator"] as const;

/** Default cap on one CP round-trip. Without it, a half-open connection (the documented
 * box-tunnel blip) would stall an ordinary call for undici's ~300s header/body timeouts. */
const CP_TIMEOUT_MS = 30_000;
/** The control plane's forge preflight (GitLab 50 s, GitHub 45 s) plus the Codex admission fence
 * (5 s) and margin. A merge request or consume waits this long, so the server never creates or arms
 * a merge after the call gave up (#3602, #3713). */
const MERGE_DECISION_TIMEOUT_MS = 75_000;
const MAX_WAIT_SESSION_INTERVAL_MS = 10_000;
/** Every status `wait_session` can wait for. A Record so a new SessionStatus fails to compile here
 * until it is listed; the handler refuses anything else (#3269). */
const WAIT_SESSION_STATE_SET: Record<SessionStatus, true> = {
  queued: true, starting: true, running: true, input_required: true,
  idle: true, completed: true, failed: true, stopped: true,
};
const WAIT_SESSION_STATES = Object.keys(WAIT_SESSION_STATE_SET) as SessionStatus[];

/** How long one create call keeps re-polling a pending child approval before it hands the control
 * plane's 428 text back to the agent. A harness ends a tool call that outlives its own timeout with
 * no diagnostic (Codex App Server's was observed at about 300 s; Claude Code's Bash tool, which runs
 * the CLI form, defaults to 120 s), so the window is measured from the start of the call and stays
 * well inside both even when one more request is in flight at its end. */
export const SPAWN_APPROVAL_POLL_WINDOW_MS = 45_000;
const SPAWN_APPROVAL_POLL_INTERVAL_MS = 1_000;

export function nextWaitSessionIntervalMs(currentIntervalMs: number): number {
  return Math.min(MAX_WAIT_SESSION_INTERVAL_MS, Math.ceil(currentIntervalMs * 1.5));
}

/** Minimal structural fetch types so tests can inject a stub without faking Response. */
export interface McpFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}
export type McpFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<McpFetchResponse>;

export interface McpDeps {
  fetch: McpFetch;
  /** Control-plane HTTP base (no trailing slash), e.g. http://127.0.0.1:4317. */
  cpUrl: string;
  /** The calling session's OWN id — self-targeting mutations are refused. */
  selfSessionId: string;
  /** Active runner credential; paired with selfSessionId so the control plane authenticates this
   * exact live calling session without treating the credential as a general REST credential. */
  token: string;
  /** Session-scoped calls use the exact-session credential header. Device-token CLI calls omit
   * actorHeader entirely. */
  actorHeader?: typeof WOLLIPOG_AGENT_ACTOR_SESSION_HEADER | null;
  orchestrator?: boolean;
  /** A delegated image evidence reviewer (#4074) sees only its two review tools. */
  uiEvidenceReviewer?: boolean;
  /** Deterministic scheduling hooks for wait-session tests. */
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Deterministic request budgets for timeout tests. */
  requestTimeoutMs?: number;
  /** Request-scoped MCP cancellation. Never persist or share this controller across calls. */
  signal?: AbortSignal;
  /** A caller that already authenticated `/api/compatibility` may pass the exact proven version
   * so shared handlers do not repeat the same round-trip. */
  controlPlaneProtocolVersion?: number;
  /** Read-only `gh` for `wait_pull_request`; defaults to this process's own `gh` login. */
  gh?: GhRunner;
  /** Read-only `glab` for a GitLab `wait_pull_request` (#3602); defaults to this process's own login. */
  glab?: GlabRunner;
  /** Read grace for the GitLab merge-request waiter. */
  pullRequestReadGraceMs?: number;
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** The first block is always text, so text-only consumers (the CLI) never see image bytes. */
export interface ToolResult {
  content: [{ type: "text"; text: string }, ...ToolContent[]];
  isError?: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Json;
  handler: (args: Json, deps: McpDeps) => Promise<ToolResult>;
}

function textResult(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** A refusal because Wollipog is older than this runner. The sentence names what to update and keeps
 * the caller's alternative; the versions travel beside it as fields, never inside it
 * (docs/design-system.md §17.2, #3265). The text block is a JSON body like a successful result's, so
 * the CLI prints the same fields. The connected version is omitted when it is unknown. */
function controlPlaneUpdateRequired(error: string, required: number, actual?: unknown): ToolResult {
  return errorResult(JSON.stringify({
    error,
    requiredControlPlaneProtocolVersion: required,
    ...(Number.isInteger(actual) ? { controlPlaneProtocolVersion: actual } : {}),
  }));
}

const UPDATE_AND_TRY_AGAIN = "Update Wollipog and try again.";

/** `needs` takes the subject with its verb ("Attaching a file needs", "Campaign allocations need"). */
function needsNewerWollipog(needs: string, action = UPDATE_AND_TRY_AGAIN): string {
  return `${needs} a newer version of Wollipog. ${action}`;
}

function wollipogSupportUnverified(feature: string, cause: string): string {
  return `Could not check whether Wollipog supports ${feature}: ${cause}`;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function capArray(v: unknown, limit = MAX_ITEMS): Json[] {
  return Array.isArray(v) ? v.slice(0, limit) : [];
}

function advertisedStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** The installation's advertised permission modes, plus the subset create_session accepts. Codex
 * sandbox modes and bypass-equivalent Claude modes are installation truth but never selectable
 * here, so an empty `selectable` tells the caller to omit permissionMode (#3271). */
function mapPermissionModes(capabilities: Json): { supported: string[]; selectable: string[] } {
  const supported = advertisedStrings(capabilities?.permissionModes);
  return {
    supported,
    selectable: supported.filter((mode) => (WORKER_PERMISSION_MODES as readonly string[]).includes(mode)),
  };
}

/** Project one installation's model catalog without exposing runner-local launch configuration.
 * Per-model effort arrays use the same fallback rule as session creation and the UI: a non-empty
 * model list wins, otherwise the harness list applies, otherwise the model has no effort knob. */
function mapAgentModel(model: Json, harnessEfforts: string[]): Json {
  const modelEfforts = advertisedStrings(model?.efforts);
  const efforts = modelEfforts.length ? modelEfforts : harnessEfforts;
  const effortSource = modelEfforts.length ? "model" : harnessEfforts.length ? "harness" : "none";
  return {
    id: model.id,
    ...(typeof model.displayName === "string" ? { displayName: model.displayName } : {}),
    ...(typeof model.default === "boolean" ? { default: model.default } : {}),
    hidden: model.hidden === true,
    ...(typeof model.description === "string" ? { description: model.description } : {}),
    ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
    ...(Array.isArray(model.inputModalities)
      ? { inputModalities: advertisedStrings(model.inputModalities) }
      : {}),
    ...(typeof model.defaultEffort === "string" ? { defaultEffort: model.defaultEffort } : {}),
    efforts,
    effortSource,
    configurableEffort: efforts.length > 0,
  };
}

/** One REST round-trip. HTTP and transport failures come back as a message the
 * handler wraps into an isError tool result — the CP's own error text is preserved verbatim
 * so the model can explain WHY (offline / busy / guardrail-parked). */
async function cpFetch(
  deps: McpDeps,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = deps.requestTimeoutMs ?? CP_TIMEOUT_MS,
): Promise<{ ok: true; data: Json } | {
  ok: false;
  message: string;
  status?: number;
  data?: Json;
  notSent?: true;
}> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (deps.token) headers["authorization"] = `Bearer ${deps.token}`;
  const actorHeader = deps.actorHeader === undefined ? WOLLIPOG_AGENT_ACTOR_SESSION_HEADER : deps.actorHeader;
  if (actorHeader && deps.selfSessionId) headers[actorHeader] = deps.selfSessionId;
  const mutationUncertainty = method === "GET" ? ""
    : "; the control plane may already have applied it — inspect current state before retrying";
  let res: McpFetchResponse;
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    res = await deps.fetch(`${deps.cpUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // Bound the round-trip; the catch below maps the TimeoutError into an isError tool
      // result like any other network failure, so the model can relay "CP unreachable".
      signal: deps.signal ? AbortSignal.any([deps.signal, timeoutSignal]) : timeoutSignal,
    });
  } catch (err) {
    if (err instanceof AgentControlRelayNotSentError) {
      const message = deps.signal?.aborted ? "request cancelled" : `control plane request failed: ${err.message}`;
      return { ok: false, message, notSent: true };
    }
    if (deps.signal?.aborted) return { ok: false, message: `request cancelled${mutationUncertainty}` };
    return { ok: false, message: `control plane request failed: ${(err as Error)?.message ?? String(err)}` };
  }
  let raw = "";
  try {
    raw = await res.text();
  } catch {
    if (deps.signal?.aborted) return { ok: false, message: `request cancelled${mutationUncertainty}` };
    if (res.ok) {
      // With no receipt, callers must handle this like a transport failure even after 2xx headers.
      return { ok: false, message: `control plane response body could not be read${mutationUncertainty}` };
    }
    // Preserve the HTTP failure status when its details could not be read.
  }
  let data: Json = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    /* non-JSON body (proxy error page etc.) — surface the raw text below */
  }
  if (!res.ok) {
    let detail = typeof data?.error === "string" ? data.error : truncate(raw, MAX_LINE);
    if (res.status === 401 && deps.selfSessionId && actorHeader === WOLLIPOG_AGENT_ACTOR_SESSION_HEADER) {
      detail = sessionCredentialRefusal(detail);
    }
    detail += providerAccountChoiceSuffix(data);
    return { ok: false, message: `HTTP ${res.status}: ${detail}`, status: res.status, data };
  }
  return { ok: true, data };
}

/** What an unattended caller can do about a launch with no eligible account (#4353). Candidates stay
 * out of the model's context: account ids are derived from account labels. */
function providerAccountChoiceSuffix(data: Json): string {
  const selection = data?.providerAccountSelection;
  if (data?.code !== PROVIDER_ACCOUNT_CHOICE_REQUIRED || !selection || typeof selection !== "object") return "";
  const actions = Array.isArray(selection.actions) ? selection.actions.filter((action: unknown) => typeof action === "string").join(", ") : "";
  const retryAt = typeof selection.retryAt === "number" ? ` retryAt=${new Date(selection.retryAt).toISOString()}` : "";
  return ` [${PROVIDER_ACCOUNT_CHOICE_REQUIRED} refusal=${String(selection.refusal)} actions=${actions}${retryAt}] ` +
    "choose_account: read get_provider_account_selection (wollipog session accounts) and pass an accountRef whose canName is true " +
    "as create_session providerAccountId (wollipog session create --provider-account).";
}

/** A control plane below v337 can't read an account reference. Sending one would be refused as an
 * unknown account at best, so say what actually stands in the way. */
async function providerAccountChoiceCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.providerAccountAgentChoice;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) return controlPlaneUpdateRequired(wollipogSupportUnverified("provider account choice", result.message), required);
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Choosing a provider account from an agent needs",
      "No session was started. Update Wollipog, or start it without naming an account."), required, actual);
}

/** What a launch would use and which accounts could be named, for the model's context: account
 * references and reason codes, never the ids or labels beside them in the control plane's reply. */
function mapProviderAccountSelection(preview: Json): Json {
  const choices = capArray(preview?.choices).map((choice) => ({
    accountRef: choice?.accountRef,
    position: choice?.position ?? null,
    ...(choice?.expected === true ? { expected: true } : {}),
    canName: choice?.canName === true,
    ...(typeof choice?.reason === "string" ? { reason: choice.reason, because: providerAccountSkipFragment(choice.reason) } : {}),
    ...(typeof choice?.retryAt === "number" ? { retryAt: new Date(choice.retryAt).toISOString() } : {}),
    ...(typeof choice?.limitLabel === "string" ? { limitLabel: choice.limitLabel } : {}),
  }));
  return {
    provider: preview?.provider,
    mode: preview?.mode,
    policyRevision: preview?.policyRevision,
    status: preview?.status,
    source: preview?.source,
    ...(typeof preview?.refusal === "string" ? { refusal: preview.refusal } : {}),
    enforcement: preview?.enforcement,
    accounts: choices,
    ...(preview?.modelCompatibility === "unknown" ? { modelCompatibility: "unknown", modelNote: PROVIDER_ACCOUNT_MODEL_UNKNOWN_SENTENCE } : {}),
  };
}

function providerAccountSkipFragment(reason: string): string | undefined {
  return Object.hasOwn(PROVIDER_ACCOUNT_SKIP_TEXT, reason)
    ? PROVIDER_ACCOUNT_SKIP_TEXT[reason as keyof typeof PROVIDER_ACCOUNT_SKIP_TEXT]
    : undefined;
}

/** How long one wait report may take: a slow control plane never holds the wait itself. */
const WAIT_REPORT_TIMEOUT_MS = 5_000;

/** One wait call's progress reports (#1280, #4249). */
export interface WaitProgressReporter {
  /** A successful poll. Sends at most one report per SESSION_WAIT_PROGRESS_REPORT_MS, the first
   * only once the call has waited that long, so a short wait is never reported at all. */
  poll(): void;
  /** The call returned, failed or was cancelled: remove the wait if anything was reported. */
  end(): Promise<void>;
}

/**
 * Report a `wait_session` or `wait_pull_request` call to the control plane, so the waiting session
 * reads Waiting rather than only Running, and a wait whose polls stop reads Stalled. Best effort: a
 * failed report never changes the wait's own result. A control plane that refuses the report (an
 * older one has no route; a session outside a turn cannot report) stops reports for that call.
 * Durations, never timestamps, cross the wire, so the runner's clock offset does not matter.
 */
export function waitProgressReporter(deps: McpDeps, kind: SessionWaitKind, target: SessionWaitReportTarget,
  timeoutMs: number, intervalMs: number): WaitProgressReporter {
  // A device-token CLI call has no session to show the wait on.
  if (!deps.selfSessionId || deps.actorHeader === null) return { poll() {}, async end() {} };
  const now = deps.now ?? Date.now;
  const waitId = `wait_${randomUUID().replaceAll("-", "")}`;
  const startedAt = now();
  // The wait's own cancellation must not cancel the report of its end.
  const reportDeps: McpDeps = { ...deps, signal: undefined };
  let lastSentAt: number | null = null;
  let refused = false;
  let inFlight: Promise<void> | null = null;
  const send = (state: SessionWaitReport["state"]) => {
    const at = now();
    const report: SessionWaitReport = {
      waitId, kind, state, target,
      elapsedMs: Math.max(0, at - startedAt),
      remainingMs: Math.max(0, startedAt + timeoutMs - at),
      intervalMs,
    };
    return cpFetch(reportDeps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/waits`, report,
      WAIT_REPORT_TIMEOUT_MS);
  };
  return {
    poll() {
      if (refused || inFlight) return;
      const at = now();
      if (at - startedAt < SESSION_WAIT_PROGRESS_REPORT_MS) return;
      if (lastSentAt !== null && at - lastSentAt < SESSION_WAIT_PROGRESS_REPORT_MS) return;
      lastSentAt = at;
      inFlight = send("active").then((result) => {
        // A 4xx is a refusal that repeating cannot change; a transport failure may pass.
        if (!result.ok && result.status !== undefined && result.status >= 400 && result.status < 500) refused = true;
      }, () => undefined).finally(() => { inFlight = null; });
    },
    async end() {
      if (inFlight) await inFlight;
      if (lastSentAt === null || refused) return;
      refused = true;
      await send("ended").catch(() => undefined);
    },
  };
}

async function cancellableSleep(deps: McpDeps, milliseconds: number): Promise<boolean> {
  const sleep = deps.sleep ?? ((duration: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, duration)));
  const signal = deps.signal;
  if (!signal) {
    await sleep(milliseconds);
    return true;
  }
  if (signal.aborted) return false;
  let onAbort!: () => void;
  const cancelled = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([sleep(milliseconds).then(() => true), cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function campaignIssueScopeCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) return errorResult("Campaign issue scope compatibility could not be verified; update Wollipog and reconnect");
    actual = compatibility.data?.protocolVersion;
  }
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignIssueScopeChanges;
  return Number.isInteger(actual) && actual! >= required
    ? null : controlPlaneUpdateRequired(needsNewerWollipog("Campaign issue scope changes need"), required, actual);
}

async function workflowDecisionInspectionCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) return errorResult("Workflow decision inspection compatibility could not be verified; update Wollipog and reconnect");
    actual = compatibility.data?.protocolVersion;
  }
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.descendantWorkflowDecisionInspection;
  return Number.isInteger(actual) && actual! >= required
    ? null : controlPlaneUpdateRequired(needsNewerWollipog("Descendant reads and decision lists need",
      `${UPDATE_AND_TRY_AGAIN} Self get_workflow_decision still works; list_descendant_requests shows pending requests only, and a 404 never proves consumption.`),
    required, actual);
}

async function campaignBudgetCompatibilityError(deps:McpDeps):Promise<ToolResult|null> {
  let actual=deps.controlPlaneProtocolVersion;
  if(!Number.isInteger(actual)) {
    const compatibility=await cpFetch(deps,"GET","/api/compatibility");
    if(!compatibility.ok) return errorResult("Campaign budget/review compatibility could not be verified");
    actual=compatibility.data?.protocolVersion;
  }
  const required=RUNNER_CAPABILITY_MIN_PROTOCOL.campaignBudgetAdmission;
  return Number.isInteger(actual) && actual!>=required?null:controlPlaneUpdateRequired(needsNewerWollipog("Campaign budgets need"),required,actual);
}

async function reviewSessionCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) return errorResult(wollipogSupportUnverified("review sessions", compatibility.message));
    actual = compatibility.data?.protocolVersion;
  }
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.reviewSession;
  return Number.isInteger(actual) && actual! >= required ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Review sessions need"), required, actual);
}

async function delegatedImageReviewCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) return errorResult(wollipogSupportUnverified("delegated image evidence review", compatibility.message));
    actual = compatibility.data?.protocolVersion;
  }
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.delegatedImageEvidenceReview;
  return Number.isInteger(actual) && actual! >= required ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Delegated image evidence review needs",
      `${UPDATE_AND_TRY_AGAIN} Meanwhile, inspect each image directly with review_descendant_ui_evidence. Nothing was sent.`),
    required, actual);
}

async function pullRequestWatchCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) return errorResult(wollipogSupportUnverified("merge-queue watches", compatibility.message));
    actual = compatibility.data?.protocolVersion;
  }
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.pullRequestWatchProgress;
  return Number.isInteger(actual) && actual! >= required ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Merge-queue watches need"), required, actual);
}

async function issueClosureCompatibilityError(deps: McpDeps, repository?: unknown): Promise<ToolResult | null> {
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) return errorResult("Issue closure compatibility could not be verified");
    actual = compatibility.data?.protocolVersion;
  }
  if (!deps.orchestrator) {
    const standalone = RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions;
    return Number.isInteger(actual) && actual! >= standalone
      ? null
      : controlPlaneUpdateRequired(needsNewerWollipog("Standalone issue closure needs",
        "Update Wollipog; nothing was inspected or requested."), standalone, actual);
  }
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorIssueClosure;
  if (!Number.isInteger(actual) || actual! < required) return controlPlaneUpdateRequired(needsNewerWollipog("Human-approved issue closure needs"), required, actual);
  // #4119: an older control plane would ignore `repository` and inspect the launch repository's
  // issue with the same number, so the request would be about the wrong issue. Refuse by name.
  const location = RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssueClosure;
  return repository !== undefined && actual! < location
    ? controlPlaneUpdateRequired(needsNewerWollipog("Closing an issue in another campaign repository needs"), location, actual) : null;
}

/** A pre-v220 control plane would ignore `campaignWorkItemId` and start the child unattributed,
 * so the attempt the caller asked for would silently never be recorded. Refuse by name instead. */
async function campaignWorkItemAtCreationCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorkItemAtCreation;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) {
      return controlPlaneUpdateRequired(
        wollipogSupportUnverified("naming a campaign work item at child creation", compatibility.message), required);
    }
    actual = compatibility.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Naming a campaign work item at child creation needs",
      "Update Wollipog and try again; no child was created."), required, actual);
}

/** A pre-v196 control plane has no campaign work ledger. It would ignore an unknown `workItem` or
 * `originWorkItemIds` field, silently recording nothing, so refuse by name instead. */
async function campaignWorkLedgerCompatibilityError(
  deps: McpDeps, feature: "ledger" | "fixedBy" | "handoffs" = "ledger",
): Promise<ToolResult | null> {
  const required = feature === "fixedBy" ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignFixedBy
    : feature === "handoffs" ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignHandoffs : RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorkLedger;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
    if (!compatibility.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("the campaign work ledger", compatibility.message), required);
    }
    actual = compatibility.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("The campaign work ledger needs"), required, actual);
}

const CAMPAIGN_ISSUE_SCHEMA = {
  type: "object",
  properties: { repository: { type: "string", maxLength: 256 }, number: { type: "integer", minimum: 1 } },
  required: ["repository", "number"],
  additionalProperties: false,
} as const;

const EFFORT_NEEDS_NEWER_WOLLIPOG =
  needsNewerWollipog("Reasoning effort selection needs", "Update Wollipog, or omit effort to keep the default.");

async function explicitEffortCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControlReasoningEffort;
  if (Number.isInteger(deps.controlPlaneProtocolVersion)) {
    return deps.controlPlaneProtocolVersion! >= required
      ? null
      : controlPlaneUpdateRequired(EFFORT_NEEDS_NEWER_WOLLIPOG, required, deps.controlPlaneProtocolVersion);
  }
  const result = await cpFetch(deps, "GET", "/api/compatibility");
  if (!result.ok) {
    return controlPlaneUpdateRequired(wollipogSupportUnverified("reasoning effort selection", result.message), required);
  }
  const actual = result.data?.protocolVersion;
  if (!Number.isInteger(actual) || actual < required) {
    return controlPlaneUpdateRequired(EFFORT_NEEDS_NEWER_WOLLIPOG, required, actual);
  }
  return null;
}

async function worktreeRetirementCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRetirement;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("managed worktree retirement", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Managed worktree retirement needs",
      "Update Wollipog before discarding a runner-owned worktree."), required, actual);
}

/** A pre-v227 control plane has no ref deletion route, and its refusal would not say why. */
async function worktreeRefDeletionCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRefDeletion;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("runner-managed ref deletion", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Runner-managed ref deletion needs",
      "Update Wollipog before asking the runner to delete this session's refs."), required, actual);
}

/** A pre-v190 control plane has no stop route, and its refusal would not say why. */
async function backgroundJobStopCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.backgroundJobStop;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("stopping one background job", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Stopping one background job needs"), required, actual);
}

/** A pre-v247 control plane has no release route, and its refusal would not say why (#3752). */
async function queueHoldReleaseCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.queueHoldRelease;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("releasing a queue hold", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Releasing a queue hold needs"), required, actual);
}

async function workflowDecisionActionCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionActionAdmission;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("PR merge action admission", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("PR merge action admission needs",
      "Update Wollipog before consuming this approval."), required, actual);
}

/** A pre-v166 control plane drops an unknown childMessage and still resolves the decision, so the
 * resolver would believe the child was told. Refuse before the resolution instead. */
async function workflowDecisionChildMessageCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionChildMessage;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("a child-facing decision message", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("A child-facing decision message needs",
      "Resolve without childMessage and send it with prompt_session, or update Wollipog."), required, actual);
}

/** A citation must never be silently dropped by an older control plane. */
async function mergeReviewEvidenceCompatibilityError(args: Json, deps: McpDeps): Promise<ToolResult | null> {
  if (args?.resourceSnapshot?.category !== "pr_merge" || args.resourceSnapshot.reviewSessionId === undefined) return null;
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.mergeReviewEvidence;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) return controlPlaneUpdateRequired(wollipogSupportUnverified("review-run merge evidence", result.message), required);
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Review-run merge evidence needs",
      "Update Wollipog before citing a review session; this citation was not submitted."), required, actual);
}

/** A pre-v242 control plane drops intendedClosures without checking GitHub (#3713), and a pre-v295
 * one refuses them on a GitLab merge, which it does not check (#3762). */
async function intendedClosuresCompatibilityError(deps: McpDeps, gitlab = false): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL[gitlab ? "gitlabMergeClosingReferences" : "githubMergeClosingReferences"];
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("declared merge closures", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Declared merge closures (intendedClosures) need",
      "Check them with `wollipog pr closures <pr> --intended <issue>` and request without intendedClosures, or update Wollipog."), required, actual);
}

/** An 8 MiB image is about 10.7 MiB of base64. The ordinary RPC deadline would fail a valid upload
 * on a tunnelled or slow link, so an attach gets its own. */
const ARTIFACT_UPLOAD_TIMEOUT_MS = 180_000;

/** A pre-v169 control plane has no session-scoped attach route. Refuse by name instead of letting
 * the upload 404, and never fall back to the base64 tool argument this tool exists to replace. */
async function sessionArtifactFileAttachCompatibilityError(deps: McpDeps, video = false): Promise<ToolResult | null> {
  const required = video ? RUNNER_CAPABILITY_MIN_PROTOCOL.sessionVideoArtifactAttach
    : RUNNER_CAPABILITY_MIN_PROTOCOL.sessionArtifactFileAttach;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("attaching a file", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Attaching a file needs", "Update Wollipog, then attach again."), required, actual);
}

async function workflowDecisionReconciliationCompatibilityError(deps: McpDeps, externalMerge: boolean): Promise<ToolResult | null> {
  const required = externalMerge ? RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionExternalMergeReconciliation
    : RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionActionReconciliation;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("PR merge reconciliation", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("PR merge reconciliation needs",
      "Update Wollipog before reconciling this approval."), required, actual);
}

/** A pre-v269 control plane has no withdrawal route (#3917). Refuse by name rather than letting the
 * call 404, which a caller could misread as the decision being gone. */
async function workflowDecisionWithdrawalCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionWithdrawal;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("workflow decision withdrawal", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Workflow decision withdrawal needs",
      "Update Wollipog; nothing was withdrawn."), required, actual);
}
async function workflowDecisionRetirementCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionRetirement;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("workflow decision retirement", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Workflow decision retirement needs",
      "Update Wollipog; nothing was retired."), required, actual);
}

/** A Wollipog-performed forge action reads GitHub, may push, and re-reads closures first (#4067). */
const FORGE_DECISION_ACTION_TIMEOUT_MS = 180_000;

async function forgeDecisionActionCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.forgeDecisionActions;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("Wollipog-performed forge actions", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Wollipog-performed forge actions need",
      "Update Wollipog; nothing was performed."), required, actual);
}

/** The one actionable next step when a provider refuses an approved forge command (#4067). */
function forgeActionFallback(occurrenceId: string, resourceDigest: unknown, kind: "enqueue" | "deletion"): string {
  const digest = typeof resourceDigest === "string" ? resourceDigest : "<resourceDigest from get_workflow_decision>";
  return `If your provider refuses the approved ${kind === "enqueue" ? "enqueue" : "branch deletion"} command, do not retry it ` +
    "through another shell, wrapper or permission change. Call execute_workflow_decision with occurrenceId " +
    `${occurrenceId} and resourceDigest ${digest}: Wollipog performs exactly this approved action itself` +
    (kind === "deletion" ? " (the deletion decision must name pullRequest and headSha)." : ".");
}

/** One sentence naming the decision, what Wollipog did, and what to do next. */
function forgeActionSummary(decision: unknown): string {
  const view = decision as { occurrenceId?: string; ownerOperationResult?: { outcome: string }; status?: string; resourceSnapshot?: { repository?: string }; forgeAction?: {
    kind?: string; outcome?: string; publicationVerified?: boolean; publishedIssue?: number; publishedIssueUrl?: string; performedByRunnerId?: string; refusal?: { reason?: string; summary?: string } } } | null;
  const action = view?.forgeAction;
  const name = `Decision ${view?.occurrenceId ?? "(unknown)"}`;
  if (view?.ownerOperationResult) return `${name}: owner operation ${view.ownerOperationResult.outcome}. ` +
    (view.ownerOperationResult.outcome === "uncertain" ? "Do not retry. Request owner reconciliation after one minute."
      : view.ownerOperationResult.outcome === "not_started" ? "SSH did not start. Check the runner grant, socket and expiry. Request fresh approval after correcting the problem."
      : view.status === "approved" ? "Only the remaining fixed inspections are authorized until expiry or revocation."
      : "No further action is authorized.");
  if (!action) return `${name}: no forge action was recorded; read get_workflow_decision.`;
  switch (action.outcome) {
    case "deleted": return `${name}: Wollipog deleted the approved branch.`;
    case "already_deleted": return `${name}: the approved branch was already deleted.`;
    case "enqueued": return `${name}: Wollipog enqueued the approved head. Park on the pull request until it merges.`;
    case "already_queued": return `${name}: the approved head was already in the merge queue. Park on the pull request until it merges.`;
    case "already_merged": return `${name}: the approved head was already merged.`;
    case "rerun_requested": return `${name}: GitHub accepted the approved CI rerun. Check the new attempt in GitHub Actions.`;
    case "release_tagged": return `${name}: GitHub created the approved release tag.`;
    case "release_published": return `${name}: GitHub published the approved draft release.`;
    case "published":
    case "already_published":
      if (action.publicationVerified && action.publishedIssueUrl) return `${name}: published and verified ${action.publishedIssueUrl}. Record it on the recommendation.`;
      return `${name}: a Location of ${view?.resourceSnapshot?.repository ?? "the repository"} on runner ${action.performedByRunnerId ?? "(unknown)"} ` +
      `${action.outcome === "published" ? "created" : "had already created"} issue #${action.publishedIssue ?? "(unknown)"} with that runner's login. Read it back and record it on the recommendation.`;
    case "in_progress": return `${name}: execution is in progress. Read get_workflow_decision before taking another action.`;
    case "uncertain": return action.kind === "ci_rerun"
      ? `${name}: the CI rerun may have been requested. Inspect the GitHub Actions run before proceeding. This write cannot be replayed.`
      : action.kind === "release_tag" || action.kind === "release_publish"
      ? `${name}: the release write may have taken effect. Inspect GitHub before proceeding. This write cannot be replayed.`
      : action.kind === "pr_merge_enqueue"
      ? `${name}: the enqueue may have run. Do not replay it; reconcile_workflow_decision once the pull request reads MERGED, or report it to your Orchestrator.`
      : action.kind === "issue_publication"
        ? `${name}: the issue may have been created. Do not create it yourself. Call execute_workflow_decision again, which only looks for it and never creates a second one; if it stays uncertain, report it to your Orchestrator.`
        : `${name}: the deletion may have run. Call execute_workflow_decision again; a compare-and-delete is safe to repeat.`;
    default: return view?.status === "revoked"
      ? `${name}: refused (${action.refusal?.reason ?? "unspecified"}): ${action.refusal?.summary ?? ""} The approval was revoked; request a new decision with fresh evidence, or report the branch to your Orchestrator.`
      : `${name}: refused (${action.refusal?.reason ?? "unspecified"}): ${action.refusal?.summary ?? ""} Nothing changed and the approval still stands; fix the cause and call execute_workflow_decision again, or report it to your Orchestrator.`;
  }
}

function workflowDecisionResponse(decision: Json): ToolResult {
  const snapshot = decision?.resourceSnapshot;
  if (snapshot?.category !== "follow_up_issue_publication") return textResult({ decision });
  // #2380: a body typed as JSON can gain or lose an escaping layer before Wollipog receives it. The
  // requester compares this with the text it meant to send; it is never the decision's resourceDigest.
  const storedBody = typeof snapshot.sanitizedBody === "string" ? { storedBody: {
    sha256: createHash("sha256").update(snapshot.sanitizedBody, "utf8").digest("hex"),
    sizeBytes: Buffer.byteLength(snapshot.sanitizedBody, "utf8"),
  } } : {};
  const route = decision.authorityEvaluation?.publicationRoute;
  if (!route) return textResult({ decision, ...storedBody });
  const summary = decision.forgeAction ? forgeActionSummary(decision)
    : decision.status === "approved"
      ? `Approved for @${route.login}. No issue has been published. Call execute_workflow_decision with occurrenceId and resourceDigest. Do not consume manually.`
      : `Publication ${decision.status}. No issue has been published through this decision.`;
  return textResult({ decision, ...storedBody, summary });
}

/** The operations a scope proposal may withhold (#4282): a Full Control boundary's own. */
const CAMPAIGN_SCOPE_PROPOSAL_OPERATIONS = ["implementation_question", "pr_merge", "merged_branch_deletion", "follow_up_issue_publication",
  "ui_evidence_approval", "issue_closure", "campaign_issue_scope", "ci_rerun", "question", "tool_approval", "policy_ask"] as const;

/** Whether the control plane reports at least `required`; an unreadable version counts as no. */
async function controlPlaneSupports(deps: McpDeps, required: number): Promise<boolean> {
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    actual = result.ok ? result.data?.protocolVersion : undefined;
  }
  return Number.isInteger(actual) && actual! >= required;
}

/** A pre-v281 control plane has no owner-decision routes (#4064). Refuse by name: nothing reached
 * the owner, and the decision keeps the owner it had. A pre-v303 control plane would ignore an Owner
 * Question's `kind` (#4270) and ask it as an approval, so a question needs v303. A standalone
 * session's owner decision or question needs v412 (#4894). */
async function ownerDecisionCompatibilityError(deps: McpDeps, question = false, allowStandalone = false): Promise<ToolResult | null> {
  const standalone = allowStandalone && !deps.orchestrator;
  const required = standalone
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions
    : question ? RUNNER_CAPABILITY_MIN_PROTOCOL.ownerQuestions : RUNNER_CAPABILITY_MIN_PROTOCOL.ownerDecisions;
  const noun = standalone
    ? (question ? "standalone owner questions" : "standalone owner decisions")
    : (question ? "owner questions" : "owner decisions");
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified(noun, result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  if (!Number.isInteger(actual) || actual! < required) {
    return controlPlaneUpdateRequired(needsNewerWollipog(
      standalone
        ? (question ? "Standalone owner questions need" : "Standalone owner decisions need")
        : (question ? "Owner questions need" : "Owner decisions need"),
      "Update Wollipog; nothing reached the owner."), required, actual);
  }
  if (allowStandalone && deps.orchestrator && deps.selfSessionId &&
      actual! < RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions) {
    const self = await cpFetch(deps, "GET", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}`);
    if (!self.ok) {
      return controlPlaneUpdateRequired(
        wollipogSupportUnverified(
          question ? "owner questions" : "owner decisions",
          self.message,
        ),
        RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions,
        actual,
      );
    }
    const session = self.data?.session ?? self.data;
    const mode = session?.orchestratorPolicy?.control?.mode ?? session?.orchestratorCampaign?.control?.mode;
    if (mode === "full_control") return null;
    if ((session?.orchestratorPolicy && mode !== "full_control") || mode === "custom") {
      return controlPlaneUpdateRequired(needsNewerWollipog(
        question ? "Custom campaign owner questions need" : "Custom campaign owner decisions need",
        "Update Wollipog; nothing reached the owner.",
      ), RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions, actual);
    }
    return controlPlaneUpdateRequired(
      wollipogSupportUnverified(
        question ? "owner questions" : "owner decisions",
        "could not verify whether this Orchestrator uses Full Control or Custom mode",
      ),
      RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions,
      actual,
    );
  }
  return null;
}

/** A pre-v296 control plane ignores `ownerRule` (#4137), so the decision would keep the owner its
 * policy names and the Orchestrator could decide a gate its owner kept. Refuse before sending. */
async function ownerRuleCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionOwnerRule;
  let actual = deps.controlPlaneProtocolVersion;
  if (!Number.isInteger(actual)) {
    const result = await cpFetch(deps, "GET", "/api/compatibility");
    if (!result.ok) {
      return controlPlaneUpdateRequired(wollipogSupportUnverified("owner rules", result.message), required);
    }
    actual = result.data?.protocolVersion;
  }
  return Number.isInteger(actual) && actual! >= required
    ? null
    : controlPlaneUpdateRequired(needsNewerWollipog("Owner rules (ownerRule) need",
      "Nothing was requested. Tell your Orchestrator which gate the rule keeps for a person, so it can hand the decision to the owner, or update Wollipog."), required, actual);
}

/** Bounds the fence probe so it cannot push a create call toward the harness's tool timeout. */
const SPAWN_APPROVAL_FENCE_PROBE_TIMEOUT_MS = 5_000;

/** The silence a pending child approval survives between identical create calls, as the connected
 * control plane enforces it. A control plane that does not publish it (or cannot be asked) applies
 * the ordinary POLICY_HOOK_ABANDONMENT_MS fence to spawn approvals, so null means "quote that". */
async function publishedSpawnApprovalAbandonmentMs(deps: McpDeps): Promise<number | null> {
  const result = await cpFetch(deps, "GET", "/api/compatibility", undefined,
    Math.min(deps.requestTimeoutMs ?? CP_TIMEOUT_MS, SPAWN_APPROVAL_FENCE_PROBE_TIMEOUT_MS));
  const value = result.ok ? result.data?.spawnApprovalAbandonmentMs : undefined;
  return Number.isSafeInteger(value) && value >= 1_000 ? value : null;
}

/** Keep the exact invocation alive while its CP-owned child approval is pending. Each identical retry refreshes the durable approval's abandonment fence. Polling
 * stops after SPAWN_APPROVAL_POLL_WINDOW_MS so the call returns before the harness times it out; the
 * result tells the agent to repeat the request and quotes the fence the control plane publishes,
 * falling back to POLICY_HOOK_ABANDONMENT_MS for a control plane that predates the longer spawn
 * fence. The probe starts with the first 428 so it completes inside the poll window. `retry` names
 * that request as the caller can issue it. */
async function createWithSpawnApproval(deps: McpDeps, retry: string, path: string, body: unknown) {
  const now = deps.now ?? Date.now;
  const deadline = now() + SPAWN_APPROVAL_POLL_WINDOW_MS;
  let result = await cpFetch(deps, "POST", path, body);
  let fence: Promise<number | null> | undefined;
  while (!result.ok && result.status === 428) {
    fence ??= publishedSpawnApprovalAbandonmentMs(deps);
    if (now() + SPAWN_APPROVAL_POLL_INTERVAL_MS > deadline) {
      const fenceMs = await fence;
      const withdrawal = fenceMs === null
        ? `Do not wait for the approval first: if no identical request arrives within ` +
          `${POLICY_HOOK_ABANDONMENT_MS / 1000} s, the approval is withdrawn as abandoned.`
        : `Do not wait for the approval first or end your turn: the approval is withdrawn as abandoned if no ` +
          `identical request arrives within ${Math.floor(fenceMs / 1000)} s, and shortly after this session's ` +
          `turn ends.`;
      return {
        ...result,
        message: `${result.message} Still pending after ${SPAWN_APPROVAL_POLL_WINDOW_MS / 1000} s. As your next ` +
          `action, repeat ${retry} with identical arguments to keep waiting; once approved, that identical request ` +
          `succeeds. ${withdrawal}`,
      };
    }
    if (!await cancellableSleep(deps, SPAWN_APPROVAL_POLL_INTERVAL_MS)) {
      return { ok: false as const, message: "request cancelled" };
    }
    result = await cpFetch(deps, "POST", path, body);
  }
  return result;
}

async function resolveDescendantRequestTool(
  args: Json,
  deps: McpDeps,
  action: "answer" | "dismiss" | "approve" | "deny",
): Promise<ToolResult> {
  if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
  if (typeof args?.sessionId !== "string" || !args.sessionId ||
      typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
    return errorResult("sessionId and occurrenceId are required");
  }
  let resolution: Json;
  if (action === "answer") {
    if (!args.answers || typeof args.answers !== "object" || Array.isArray(args.answers)) {
      return errorResult("answers must be an object keyed by the exact question ids");
    }
    resolution = { action, answers: args.answers };
  } else if (action === "dismiss") {
    resolution = { action };
  } else {
    if (typeof args.optionId !== "string" || !args.optionId) return errorResult("optionId is required");
    resolution = { action, optionId: args.optionId };
  }
  const r = await cpFetch(
    deps,
    "POST",
    `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests/resolve`,
    { sessionId: args.sessionId, occurrenceId: args.occurrenceId, resolution },
  );
  if (!r.ok) return errorResult(r.message);
  return textResult({ session: mapSession(r.data) });
}

/** Report how the control plane admitted a prompt. A control plane that predates the delivery
 * report says nothing, and that is surfaced as `unknown` rather than guessed: telling the sender
 * "delivered" when the message is in fact parked behind a running turn is the failure this exists
 * to end (issue #1406). */
function promptDelivery(s: Json): Json {
  const report = s?.promptDelivery;
  if (!report || typeof report !== "object") {
    return {
      lane: "unknown",
      detail: "This control plane does not report prompt delivery; the message may be queued behind a running turn.",
    };
  }
  return {
    lane: report.lane ?? "unknown",
    ...(report.admittedFrom ? { admittedFrom: report.admittedFrom } : {}),
    ...(report.detail ? { detail: report.detail } : {}),
  };
}

function unfinishedBackgroundJobs(s: Json): { unfinishedBackgroundJobs?: Json[] } {
  // A job the runner no longer lists (`sourcePresent: false`) is a retained record, not running work:
  // a launch's provisional `tool:` record superseded by its provider task id is one (#3073).
  const jobs = Array.isArray(s?.backgroundJobs)
    ? s.backgroundJobs.filter((job: Json) => typeof job?.id === "string" && !job.terminalStatus &&
      job.sourcePresent !== false)
    : [];
  return jobs.length
    ? {
        unfinishedBackgroundJobs: capArray(jobs.map((job: Json) => ({
          id: job.id,
          launchType: job.launchType ?? "unknown",
          parentTurnId: job.parentTurnId ?? null,
          registeredAt: job.registeredAt ?? null,
        })), 16),
      }
    : {};
}

const CAPACITY_RECOVERY_ACTION: Record<RunnerCapacityBlocker["kind"], string> = {
  runner_capacity: "Wait for enough runner capacity to free up. Admission retries automatically.",
  agent_quota: "Wait for a provider slot to free up. Admission retries automatically.",
  target_quota: "Wait for a slot on the execution target to free up. Admission retries automatically.",
  exclusive_group: "Wait for the session holding the exclusive provider slot to release it.",
  request_weight: "Ask the Machine owner to adjust the runner capacity or weight for this agent.",
  queue_order: "Wait for the older admission requests to advance.",
  capacity_lock: "Wait for the runner to retry after the concurrent capacity update.",
  active_turn_capacity: "Wait for an active turn to finish. The queued turn retries automatically.",
  diagnostic_overflow: "Check the Machine's capacity status for more detail.",
};

/** Only creation and detail return launch choices. Never infer a missing snapshot from live settings. */
function sessionLaunchChoices(s: Json) {
  const policy: SessionReviewPolicySnapshot | undefined = s?.reviewPolicy;
  return {
    model: s?.model ?? null,
    effort: s?.effort ?? null,
    ...(policy ? { reviewPolicy: {
      reviewHarness: policy.reviewHarness,
      reviewModel: policy.reviewModel,
      reviewEffort: policy.reviewEffort,
      reviewRoundBudget: policy.reviewRoundBudget,
      configured: policy.configured,
      source: policy.source,
    } } : {}),
  };
}

/** Field-map a SessionView to the compact shape every session-returning tool shares. */
function mapSession(s: Json): Json {
  const capacityWait: RunnerCapacityBlocker | undefined = s?.status === "queued" ? s.capacityWait : undefined;
  return {
    ...(s?.attention ? { attention: s.attention } : {}),
    id: s?.id,
    title: s?.title,
    status: s?.status,
    runnerId: s?.runnerId,
    workspaceId: s?.workspaceId ?? null,
    agentId: s?.agentId ?? null,
    parentSessionId: s?.parentSessionId ?? null,
    maxChildSessions: s?.maxChildSessions ?? null,
    liveChildCapacity: s?.liveChildCapacity ?? null,
    parentControl: s?.parentControl ?? "off",
    ...(s?.orchestratorPolicy ? { orchestratorPolicy: s.orchestratorPolicy } : {}),
    ...(s?.orchestratorCampaign ? { orchestratorCampaign: s.orchestratorCampaign } : {}),
    // A campaign child's root and its open work-item attempt, if any (#2417, #3106).
    ...(s?.campaignMembership ? { campaignMembership: s.campaignMembership } : {}),
    ...(s?.campaignRequests ? { campaignRequests: s.campaignRequests } : {}),
    // The merge-queue watch a parked session waits on (#4071): repository, number, head, since.
    ...(s?.pullRequestWatch ? { pullRequestWatch: s.pullRequestWatch } : {}),
    costUsd: s?.costUsd,
    // A running Claude turn's requests that no total includes yet, with a rate-table estimate (#3086).
    ...(s?.liveUsage ? { liveUsage: s.liveUsage } : {}),
    costBudgetUsd: s?.costBudgetUsd ?? null,
    costCheckpointsUsd: s?.costCheckpointsUsd ?? null,
    costCheckpointApprovedUsd: s?.costCheckpointApprovedUsd ?? null,
    maxToolCalls: s?.maxToolCalls ?? null,
    toolCallCount: s?.toolCallCount,
    // Title only — the options/requestId belong to the human's card, not the calling session.
    pendingApproval: s?.pendingApproval?.title ?? null,
    // What keeps the next turn from starting and the step that clears it (#1650). A held session
    // asks nothing, so a parent otherwise saw only `input_required` with no request behind it.
    ...(Array.isArray(s?.holds) && s.holds.length ? { holds: capArray(s.holds, 8) } : {}),
    ...(capacityWait ? { capacityWait: {
      ...capacityWait,
      recoveryAction: CAPACITY_RECOVERY_ACTION[capacityWait.kind] ?? CAPACITY_RECOVERY_ACTION.diagnostic_overflow,
    } } : {}),
    // The ids stop_background_job takes (#1780). Finished jobs are omitted: there is nothing to stop.
    ...unfinishedBackgroundJobs(s),
    updatedAt: s?.updatedAt,
    archived: s?.archived ?? false,
    archiveStatus: s?.archiveStatus,
  };
}

/** Longest string a compact wait status carries; ids and statuses are far shorter in practice. */
const WAIT_STATUS_MAX_STRING = 64;

/** What a `wait_session` timeout returns by default (#4071): enough to decide whether to keep
 * waiting, at a fixed size however large the session's metadata grows. A waiter that times out
 * repeatedly otherwise pays for the whole mapped session on every return. */
export function compactWaitSessionStatus(s: Json): Json {
  const text = (value: unknown) => typeof value === "string" ? value.slice(0, WAIT_STATUS_MAX_STRING) : null;
  const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  return {
    id: text(s?.id),
    status: text(s?.status),
    attentionRevision: finite(s?.attention?.revision),
    pendingRequestCount: pendingRequests(s?.pendingApproval).length,
    lastActivityAt: finite(s?.attention?.meaningfulAt) ?? finite(s?.updatedAt),
  };
}

function worktreeTarget(args: Json, deps: McpDeps): string | ToolResult {
  const sessionId = typeof args?.sessionId === "string" && args.sessionId ? args.sessionId : deps.selfSessionId;
  if (!sessionId) return errorResult("sessionId is required");
  // The control plane owns the effective Orchestrator execution policy. It rejects self-targeting
  // for Strict Project Isolation and admits it only for an authenticated non-strict session.
  if (!deps.orchestrator && deps.actorHeader === WOLLIPOG_AGENT_ACTOR_SESSION_HEADER && sessionId !== deps.selfSessionId) {
    return errorResult("refusing: a session credential may manage only its own worktrees");
  }
  return sessionId;
}

function mapWorktreeResult(data: Json): Json {
  const item = data?.worktree;
  return {
    worktree: item == null ? null : {
      id: item.id,
      path: item.path,
      branch: item.branch,
      baseRef: item.baseRef ?? null,
      baseCommit: item.baseCommit ?? null,
      source: item.source,
      pullRequest: item.pullRequest ?? null,
    },
    session: data?.session == null ? null : mapSession(data.session),
    // A switch under platform isolation: null when the runner does not report it. `writableNow:
    // false` means the path is readable but not writable until this session relaunches, which a
    // worktree switch schedules on its own — so the agent waits rather than treating a write
    // denial as a broken switch. `continuesAfterRelaunch` (v255) means the runner then resumes the
    // session's task by itself, so the agent should end its turn rather than ask for a message.
    isolation: data?.isolation == null ? null : {
      writableNow: data.isolation.writableNow === true,
      writableAtNextLaunch: data.isolation.writableAtNextLaunch === true,
      continuesAfterRelaunch: data.isolation.continuesAfterRelaunch === true,
      ...(data.isolation.continuesAfterRelaunch === true ? {
        nextStep: (data.isolation.writableNow === true
          ? "The worktree is writable, but this conversation is bound to its original folder. "
          : "This session cannot write or commit in this worktree until it relaunches there. ") +
          "End your turn now with a short note. When the turn ends, Wollipog relaunches the session in this worktree and " +
          "continues the task automatically, so do not ask the user to send a message.",
      } : data.isolation.writableNow === true ? {} : {
        nextStep: "The session cannot write or commit in this worktree until it relaunches there, which happens when " +
            "its current turn ends. The next prompt to the session then runs in this worktree.",
      }),
    },
    retirement: data?.retirement == null ? null : {
      status: data.retirement.status,
      reason: data.retirement.reason ?? null,
    },
  };
}

/** Render one timeline event as a single capped line: "(seq) kind: text…". */
function renderEventLine(ev: Json): string {
  const p = ev?.payload ?? {};
  const { kind, ...rest } = p;
  const detail =
    typeof p.text === "string" ? p.text
    : typeof p.message === "string" ? p.message
    : typeof p.title === "string" ? p.title
    : JSON.stringify(rest);
  const oneLine = String(detail).replace(/\s+/g, " ").trim();
  return truncate(`(${ev?.seq}) ${kind ?? "event"}: ${oneLine}`, MAX_LINE);
}

/**
 * Read one bounded page of a session's timeline: the first `limit` events after `after`, or the
 * newest `limit` events when `after` is undefined. Every control-plane read is pinned to one event
 * epoch: the caller's, when it passes the epoch its cursor came from, so a replaced history fails
 * instead of silently applying an old cursor to a new log; otherwise the session's current epoch,
 * retrying once if it is replaced mid-read. The CP cache hydrates forward from the runner, so a
 * short page from an incomplete cache is not the end of the log. Return the available page with
 * `incomplete` (and a forward page `hasMore`) until the cache holds the whole log. Repeated bounded
 * reads drive hydration without fetching or waiting for the entire log in one request.
 */
async function readSessionEventPage(
  deps: McpDeps,
  sessionId: string,
  after: number | undefined,
  limit: number,
  pinnedEpoch: number | undefined,
): Promise<
  | { ok: true; events: Json[]; hasMore: boolean; incomplete: boolean; eventEpoch: number }
  | { ok: false; message: string }
> {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
  const bounded = (cursor: number | undefined, count: number, epoch: number) =>
    cpFetch(deps, "GET", `${base}/events?${cursor === undefined ? "direction=backward" : `after=${cursor}`}` +
      `&limit=${count}&eventEpoch=${epoch}`);
  const replaced = {
    ok: false as const,
    message: "session event history was replaced (eventEpoch changed); restart paging without `after` or from `after: 0`",
  };
  for (let attempt = 0; ; attempt++) {
    const s = pinnedEpoch === undefined ? await cpFetch(deps, "GET", base) : undefined;
    if (s && !s.ok) return s;
    const epoch: number = pinnedEpoch ??
      (typeof s?.data?.session?.eventEpoch === "number" ? s.data.session.eventEpoch : 0);
    const retry = pinnedEpoch === undefined && attempt === 0;
    const r = await bounded(after, limit, epoch);
    if (!r.ok) {
      if (r.status !== 409) return r;
      if (retry) continue;
      return replaced;
    }
    const events: Json[] = Array.isArray(r.data?.events) ? r.data.events : [];
    const select = (all: Json[]) => after === undefined ? all.slice(-limit) : all.slice(0, limit);
    // A control plane without bounded pages ignores the page parameters and returns everything.
    if (typeof r.data?.cacheComplete !== "boolean") {
      const hasMore = after !== undefined && events.length > limit;
      return { ok: true, events: select(events), hasMore, incomplete: false, eventEpoch: epoch };
    }
    const incomplete = !r.data.cacheComplete;
    const hasMore = after !== undefined && (r.data.hasMoreCached === true || incomplete);
    return { ok: true, events, hasMore, incomplete, eventEpoch: epoch };
  }
}

function mapGovernancePolicy(policy: Json): Json {
  return {
    policyId: policy?.policyId,
    name: policy?.name,
    effect: policy?.effect,
    priority: policy?.priority,
    enabled: policy?.enabled,
    scope: policy?.scope,
    conditions: policy?.conditions ?? null,
    askTimeout: policy?.askTimeout ?? null,
    builtin: policy?.builtin ?? false,
    createdAt: policy?.createdAt,
    updatedAt: policy?.updatedAt,
  };
}

const GOVERNANCE_POLICY_PROPERTIES: Json = {
  policyId: { type: "string" },
  name: { type: "string" },
  effect: { type: "string", enum: ["allow", "deny", "ask"] },
  priority: { type: "integer", minimum: -100000, maximum: 100000 },
  enabled: { type: "boolean" },
  askTimeout: { type: "integer", minimum: 1, maximum: 2_000_000 },
  scope: {
    type: "object",
    minProperties: 1,
    properties: Object.fromEntries(
      ["organizationId", "runnerId", "workspaceId", "agentId", "toolName", "path", "network", "branch"]
        .map((key) => [key, { type: "string" }]),
    ),
    additionalProperties: false,
  },
  conditions: {
    type: "object",
    properties: {
      statuses: {
        type: "array",
        minItems: 1,
        items: { type: "string", enum: ["queued", "starting", "running", "input_required", "idle", "completed", "failed", "stopped"] },
      },
      minCostUsd: { type: "number", minimum: 0 },
      maxCostUsd: { type: "number", minimum: 0 },
      minToolCalls: { type: "integer", minimum: 0 },
      maxToolCalls: { type: "integer", minimum: 0 },
      escalated: { type: "boolean" },
    },
    additionalProperties: false,
  },
};

const RELEASE_TARGET_PROPERTIES = {
  repository: { type: "string", description: "The requesting session's GitHub owner/name." },
  tag: { type: "string", description: "An exact stable release tag, vX.Y.Z." },
  commitSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
  releasePayloadDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
};
const RELEASE_TARGET_FIELDS = Object.keys(RELEASE_TARGET_PROPERTIES);

const WORKFLOW_DECISION_RESOURCE_SCHEMA: Json = {
  oneOf: [
    {
      type: "object",
      properties: {
        category: { const: "implementation_question" },
        kind: { const: "question", description: "Required for clarifications, preferences, design choices and any choice between options. A normal question with free text; its answer grants no action authority. Omit only for a legacy approval of one exact action, which takes exactly one option and is answered Approve or Do Not Proceed (v439)." },
        question: { type: "string" },
        options: { type: "array", minItems: 0, maxItems: 12, items: {
          type: "object",
          properties: { optionId: { type: "string" }, label: { type: "string" }, description: { type: "string" } },
          required: ["optionId", "label"], additionalProperties: false,
        } },
        recommendedOptionId: { type: "string" },
      },
      required: ["category", "question", "options"], additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "pr_merge" }, repository: { type: "string" }, pullRequest: { type: "integer", minimum: 1 },
        headSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
        reviewSessionId: { type: "string", minLength: 1, maxLength: 128,
          description: "Optional immutable upvoting review session for this requester's exact PR head. The server verifies it and returns reviewEvidence; review approval grants no merge authority or passing checks." },
        reviewResult: { type: "string", enum: ["merge", "merge_with_acknowledged_risk"] },
        requiredChecks: { type: "object", properties: {
          headSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, status: { const: "passed" },
          checkedAt: { type: "integer", minimum: 1 },
          checks: { type: "array", items: { type: "object", properties: {
            name: { type: "string" }, state: { const: "passed" }, url: { type: "string" },
          }, required: ["name", "state"], additionalProperties: false } },
        }, required: ["headSha", "status", "checkedAt", "checks"], additionalProperties: false },
        // GitHub only (#4119): the repository requires no checks, so checks lists every reported check.
        checksBasis: { const: "all_reported",
          description: "GitHub only, when GitHub reports no required checks for the pull request: requiredChecks.checks then lists " +
            "every check reported for the head, each passing, with the merge state clean; the runner verifies it. A head with no " +
            "checks at all lists none, and its merge is the person's. Omit it whenever required checks exist." },
        // GitLab only, and then required (#3602): repository is <gitlab-host>/group/project, pullRequest the IID.
        mergeMethod: { type: "string", enum: ["merge_train", "merge"] },
        squash: { type: "boolean" },
        removeSourceBranch: { type: "boolean" },
        // The issues this merge should close (#3713; GitLab since #3762); omit it when it must close none.
        intendedClosures: {
          type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 512 },
          description: "Every issue this merge is meant to close: on GitHub as #N, owner/repo#N, or an issue URL; on GitLab " +
            "as #N, group/project#N, <host>/group/project#N, or an issue URL on that instance. " +
            "Omit it when the merge must close no issue. Before the decision is created and again before it is armed, " +
            "the runner reads what the forge would close: on GitHub, closing keywords in the description, even negated as in " +
            "\"does not close #N\", and issues linked by hand; on GitLab, its closing pattern on the description (also " +
            "\"closing\", \"implements\" and every reference in a list such as \"Closes #1, #2 and #3\") and GitLab's own " +
            "list, which covers the title and commits. Any difference is refused with each reference and its line.",
        },
      },
      required: ["category", "repository", "pullRequest", "headSha", "reviewResult", "requiredChecks"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "ci_rerun" },
        repository: { type: "string", description: "The requesting session's GitHub owner/name." },
        runId: { type: "integer", minimum: 1 },
        jobId: { type: "integer", minimum: 1, description: "Omit to rerun the whole workflow. GitHub also reruns jobs that depend on the selected job." },
        headSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
        attempt: { type: "integer", minimum: 1 },
      },
      required: ["category", "repository", "runId", "headSha", "attempt"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: { category: { const: "release_tag" }, ...RELEASE_TARGET_PROPERTIES },
      required: ["category", ...RELEASE_TARGET_FIELDS],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "release_publish" },
        ...RELEASE_TARGET_PROPERTIES,
        releaseId: { type: "integer", minimum: 1 },
        releasePayload: {
          type: "object",
          description: "Proposed stable publication and exact current draft, verified asset inventory and latest stable release. The release script can produce this snapshot.",
          properties: {
            name: { type: "string", maxLength: 256 },
            body: { type: "string", maxLength: 32768 },
            draft: { type: "object", properties: {
              name: { type: ["string", "null"], maxLength: 256 },
              body: { type: ["string", "null"], maxLength: 32768 },
              targetCommitish: { type: "string", maxLength: 255 },
            }, required: ["name", "body", "targetCommitish"], additionalProperties: false },
            assets: { type: "array", maxItems: 128, items: { type: "object", properties: {
              id: { type: "integer", minimum: 1 }, name: { type: "string", maxLength: 255 },
              size: { type: "integer", minimum: 1 }, digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
            }, required: ["id", "name", "size", "digest"], additionalProperties: false } },
            previousStable: { oneOf: [{ type: "null" }, { type: "object", properties: {
              id: { type: "integer", minimum: 1 }, tag: { type: "string" },
            }, required: ["id", "tag"], additionalProperties: false }] },
            workflow: { type: "object", properties: {
              runId: { type: "integer", minimum: 1 }, attempt: { type: "integer", minimum: 1 },
            }, required: ["runId", "attempt"], additionalProperties: false },
          },
          required: ["name", "body", "draft", "assets", "previousStable"],
          additionalProperties: false,
        },
      },
      required: ["category", ...RELEASE_TARGET_FIELDS, "releaseId", "releasePayload"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "review_attempt_recovery" }, repository: { type: "string" },
        pullRequest: { type: "integer", minimum: 1 }, epoch: { type: "integer", minimum: 1 },
        round: { type: "integer", minimum: 1 }, headSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
        lastReviewSessionId: { type: "string" }, reason: { type: "string", minLength: 1, maxLength: 1000 },
      },
      required: ["category", "repository", "pullRequest", "epoch", "round", "headSha", "lastReviewSessionId", "reason"],
      additionalProperties: false,
    },
    {
      // More rounds for an exhausted epoch; a changed upvoted head also binds upvotedHeadSha (#3641).
      // resourceKey must be review_round_extension:<owner/name>#<number>:epoch-<epoch>:rounds-<roundsUsed>.
      type: "object",
      properties: {
        category: { const: "review_round_extension" }, repository: { type: "string" },
        pullRequest: { type: "integer", minimum: 1 }, epoch: { type: "integer", minimum: 1 },
        upvotedHeadSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
        headSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, roundsUsed: { type: "integer", minimum: 1 },
        blockingFindings: { type: "integer", minimum: 0 }, extraRounds: { type: "integer", minimum: 1, maximum: 4 },
        reason: { type: "string", minLength: 1, maxLength: 1000 },
      },
      required: ["category", "repository", "pullRequest", "epoch", "headSha", "roundsUsed", "blockingFindings", "extraRounds", "reason"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "merged_branch_deletion" }, repository: { type: "string" }, branch: { type: "string" },
        merged: { const: true }, mergeCommitSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
        pullRequest: { type: "integer", minimum: 1, description: "The merged pull request (v284); with headSha, lets execute_workflow_decision delete it" },
        headSha: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The merged pull request's head, the tip the deletion is pinned to (v284)" },
        dependentPullRequests: { type: "object", properties: {
          checkedAt: { type: "integer", minimum: 1 }, open: { type: "array", maxItems: 0 },
        }, required: ["checkedAt", "open"], additionalProperties: false },
      },
      required: ["category", "repository", "branch", "merged", "mergeCommitSha", "dependentPullRequests"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "merged_branch_deletion" }, repository: { type: "string" }, branch: { type: "string" },
        merged: { const: false }, headSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
        temporaryReceiptId: { type: "string", description: "The server-issued creation receipt. Missing or borrowed receipts retain person-owned decisions." },
        creation: { type: "object", description: "Server-recorded creation facts returned in the admitted snapshot; preserve them on consume.",
          properties: { sessionId: { type: "string" }, sessionTitle: { type: "string" }, defaultBranch: { type: "string" },
            defaultHeadSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, checkedAt: { type: "integer", minimum: 1 } },
          required: ["sessionId", "sessionTitle", "defaultBranch", "defaultHeadSha", "checkedAt"], additionalProperties: false },
        dependentPullRequests: { type: "object", properties: {
          checkedAt: { type: "integer", minimum: 1 }, open: { type: "array", maxItems: 0 },
        }, required: ["checkedAt", "open"], additionalProperties: false },
      },
      required: ["category", "repository", "branch", "merged", "headSha", "dependentPullRequests"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "follow_up_issue_publication" }, repository: { type: "string" },
        sanitizedTitle: { type: "string" }, sanitizedBody: { type: "string" },
        labels: { type: "array", maxItems: 32, items: { type: "string" } },
        recommendationId: { type: "string", description: "The accepted campaign recommendation this publishes. Under Full Control the server inspects sanitation, duplicates, lineage and capacity for a bounded grant; otherwise the person decides. It is kept in the stored snapshot either way, so consume with exactly what you requested. After publishing, record the issue with adjudicate_campaign_recommendation (accepted, resultingIssue)." },
        issueAdmission: { type: "object", properties: { boundaryRevision: { type: "integer" }, evidenceDigest: { type: "string" },
          relatedness: { anyOf: [
            { type: "object", properties: { basis: { const: "decision_model" } }, required: ["basis"], additionalProperties: false },
            { type: "object", properties: { basis: { const: "failed_campaign_run" }, repository: { type: "string" },
              pullRequest: { type: "integer", minimum: 1 }, headSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, runId: { type: "integer", minimum: 1 },
              jobId: { type: "integer", minimum: 1 }, checkRunId: { type: "integer", minimum: 1 }, checkName: { type: "string", minLength: 1, maxLength: 512 },
              requiredCheck: { type: "object", properties: { checkRunId: { type: "integer", minimum: 1 },
                checkName: { type: "string", minLength: 1, maxLength: 512 } }, required: ["checkRunId", "checkName"], additionalProperties: false } },
              required: ["basis", "repository", "pullRequest", "headSha", "runId", "jobId", "checkRunId", "checkName"], additionalProperties: false },
          ] },
          publicationAuthority: { type: "object", properties: { authorizedByUserId: { type: "string" }, objectiveDigest: { type: "string" } }, required: ["authorizedByUserId", "objectiveDigest"], additionalProperties: false } }, required: ["boundaryRevision", "evidenceDigest"], additionalProperties: false, description: "Echo only the server-derived admission from get_workflow_decision when consuming." },
      },
      required: ["category", "repository", "sanitizedTitle", "sanitizedBody", "labels"], additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        category: { const: "ui_evidence_approval" },
        evidence: { type: "array", minItems: 1, maxItems: UI_EVIDENCE_DECISION_MAX_ITEMS, items: { type: "object", properties: {
          evidenceId: { type: "string" },
          uri: { type: "string", description: "HTTPS link for external evidence. Optional for a screenshot Session artifact with artifactId and mediaType. Without an artifact, an expired signed link or an unsigned link to a storage API (S3, Google Cloud Storage, Azure Blob, R2) is refused." },
          sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
          artifactId: { type: "string", description: "Screenshot Session artifact of this session holding the exact bytes. Required for an Orchestrator to review the item; without it the decision goes to a human, or under Full Control the Orchestrator asks for screenshots or denies it." },
          mediaType: { type: "string", description: "Exact media type of the artifact, such as image/png. It must be one the review card shows (PNG, JPEG, GIF, WebP, MP4, or WebM); any other or missing type is refused. Video normally goes to a human (under Full Control the Orchestrator asks for screenshots or denies it); only certified or exact operator-enabled short-frame review may delegate it." },
        }, required: ["evidenceId", "sha256"], additionalProperties: false } },
      },
      required: ["category", "evidence"], additionalProperties: false,
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* Tool table (tool ids as claude sees them: mcp__manager__<name>)             */
/* -------------------------------------------------------------------------- */

const CAMPAIGN_WORK_LEDGER_TOOLS = ["record_campaign_plan", "update_campaign_work_item", "assign_campaign_work_item",
  "record_campaign_work_item_delivery", "adjudicate_campaign_recommendation", "get_campaign_work_items"];
const ORCHESTRATOR_TOOLS = new Set(["list_runners", "get_agent_capabilities", "get_provider_account_selection", "list_sessions", "get_session", "get_session_events",
  "read_historical_ui_evidence",
  "request_automation_creation", "get_automation_creation", "execute_automation_creation",
  "allocate_campaign_budget",
  "get_campaign", "record_campaign_follow_up", "verify_campaign_child", ...CAMPAIGN_WORK_LEDGER_TOOLS,
  "get_campaign_issue_scope", "request_campaign_issue_scope_change",
  "request_github_issue_closure", "close_github_issue",
  "list_descendant_requests", "answer_descendant_question", "dismiss_descendant_question", "resolve_descendant_approval",
  "resolve_descendant_workflow_decision", "withdraw_descendant_workflow_decision", "review_descendant_ui_evidence", "request_workflow_decision", "get_workflow_decision", "consume_workflow_decision",
  "prepare_descendant_video_evidence_review", "get_descendant_video_evidence_provenance",
  "prepare_descendant_ui_evidence_review", "get_descendant_ui_evidence_review",
  "reconcile_workflow_decision", "execute_workflow_decision", "withdraw_workflow_decision", "retire_workflow_decision", "list_workflow_decisions",
  "request_owner_decision", "request_owner_operation", "hand_workflow_decision_to_owner",
  "request_campaign_repository_addition", "get_campaign_repository_addition", "execute_campaign_repository_addition",
  "wait_session", "wait_pull_request", "list_governance_policies", "get_governance_policy", "create_session", "prompt_session",
  "list_steering_attempts", "get_steering_attempt", "resolve_steering_attempt", "handoff_session_result",
  "stop_session", "stop_background_job", "release_queue_hold", "restart_session", "archive_session", "unarchive_session", "set_guardrails", "create_worktree",
  "attach_worktree", "select_worktree", "discard_worktree", "delete_worktree_refs", "create_temporary_branch"]);
const PARENT_CONTROL_TOOLS = new Set(["get_campaign_issue_scope", "request_campaign_issue_scope_change",
  "hand_workflow_decision_to_owner", "request_owner_operation",
  "request_campaign_repository_addition", "get_campaign_repository_addition", "execute_campaign_repository_addition",
  "allocate_campaign_budget",
  "get_campaign", "record_campaign_follow_up", "verify_campaign_child", ...CAMPAIGN_WORK_LEDGER_TOOLS,
  "list_descendant_requests", "answer_descendant_question", "dismiss_descendant_question",
  "resolve_descendant_approval", "resolve_descendant_workflow_decision", "withdraw_descendant_workflow_decision", "review_descendant_ui_evidence",
  "prepare_descendant_video_evidence_review", "get_descendant_video_evidence_provenance",
  "prepare_descendant_ui_evidence_review", "get_descendant_ui_evidence_review",
]);
/** A delegated image reviewer (#4074) has exactly these tools, and nobody else has them. */
const UI_EVIDENCE_REVIEWER_TOOLS: ReadonlySet<string> = new Set(DELEGATED_IMAGE_REVIEW_TOOLS);

/** Why this caller may not use the named tool, or null. One rule for listing, MCP calls and the CLI. */
function toolRefusal(name: string, deps: McpDeps): string | null {
  if (deps.uiEvidenceReviewer) {
    return UI_EVIDENCE_REVIEWER_TOOLS.has(name) ? null : "a delegated image reviewer has only its two review tools";
  }
  if (UI_EVIDENCE_REVIEWER_TOOLS.has(name)) return "this tool belongs to a delegated image reviewer";
  if (deps.orchestrator && !ORCHESTRATOR_TOOLS.has(name)) return "the orchestrator preset does not allow this tool";
  if (!deps.orchestrator && PARENT_CONTROL_TOOLS.has(name)) return "this tool requires the orchestrator preset";
  return null;
}

/** Delegated video review exists only on a control plane that declares the exact private paced
 * contract right now. A cached public protocol number is never enough (#1321). */
async function pacedVideoReviewCompatibilityError(deps: McpDeps): Promise<ToolResult | null> {
  const cachedVersion = deps.controlPlaneProtocolVersion;
  if (cachedVersion !== undefined && (!Number.isSafeInteger(cachedVersion) || cachedVersion < PACED_VIDEO_REVIEW_MIN_PROTOCOL)) {
    return errorResult(`Delegated video review requires control plane protocol v${PACED_VIDEO_REVIEW_MIN_PROTOCOL} or newer; nothing was sent`);
  }
  const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
  if (!compatibility.ok || !supportsPacedVideoReviewPeer(compatibility.data?.protocolVersion, compatibility.data?.pacedVideoReviewContract)) {
    return errorResult("This control plane does not offer delegated video review; video evidence stays with the Human. Nothing was sent");
  }
  return null;
}

async function automationCreationCall(deps: McpDeps, method: "GET" | "POST", suffix: string, body?: Json): Promise<ToolResult> {
  if (!deps.selfSessionId) return errorResult("Automation proposals require a Wollipog session identity");
  const compatibility = deps.controlPlaneProtocolVersion === undefined ? await cpFetch(deps, "GET", "/api/compatibility") : null;
  const version = deps.controlPlaneProtocolVersion ?? (compatibility?.ok ? compatibility.data?.protocolVersion : undefined);
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.agentAutomationCreation;
  if (!Number.isSafeInteger(version) || version < required) {
    return controlPlaneUpdateRequired("Automation creation needs a newer version of Wollipog. Update Wollipog and try again; no automation was created.", required, version);
  }
  const response = await cpFetch(deps, method, `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/automation-proposals${suffix}`, body);
  return response.ok ? textResult(response.data) : errorResult(response.message);
}

/** A regular session's own Location switch (#4138). Orchestrators never see these tools. */
async function locationSwitchCall(deps: McpDeps, method: "GET" | "POST", suffix: string, body?: Json): Promise<ToolResult> {
  if (!deps.selfSessionId) return errorResult("A Location switch requires a Wollipog session identity");
  const compatibility = deps.controlPlaneProtocolVersion === undefined ? await cpFetch(deps, "GET", "/api/compatibility") : null;
  const version = deps.controlPlaneProtocolVersion ?? (compatibility?.ok ? compatibility.data?.protocolVersion : undefined);
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.sessionLocationSwitch;
  if (!Number.isSafeInteger(version) || version < required) {
    return controlPlaneUpdateRequired("Switching Locations needs a newer version of Wollipog. Update Wollipog, or start a session in the " +
      "right Location yourself; this session was not moved.", required, version);
  }
  const response = await cpFetch(deps, method, `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/location-switch-requests${suffix}`,
    body, method === "POST" ? deps.requestTimeoutMs ?? 90_000 : undefined);
  return response.ok ? textResult(response.data) : errorResult(response.message);
}

/** A campaign root's request to add a Project repository, and carrying out its owner's approval (#4117). */
async function repositoryAdditionCall(deps: McpDeps, method: "GET" | "POST", suffix: string, body?: Json): Promise<ToolResult> {
  if (!deps.selfSessionId) return errorResult("A repository addition requires a Wollipog session identity");
  const compatibility = deps.controlPlaneProtocolVersion === undefined ? await cpFetch(deps, "GET", "/api/compatibility") : null;
  const version = deps.controlPlaneProtocolVersion ?? (compatibility?.ok ? compatibility.data?.protocolVersion : undefined);
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryAddition;
  if (!Number.isSafeInteger(version) || version < required) {
    return controlPlaneUpdateRequired("Adding a repository to a campaign needs a newer version of Wollipog. Update Wollipog; until then, " +
      "record the work that needs it as blocked on the campaign's owner.", required, version);
  }
  const response = await cpFetch(deps, method,
    `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/repository-additions${suffix}`,
    body, method === "POST" ? deps.requestTimeoutMs ?? 90_000 : undefined);
  return response.ok ? textResult(response.data) : errorResult(response.message);
}

export const TOOLS: McpTool[] = [
  {
    name: "run_campaign_command",
    description: "Run a local command in your protected Full Control Antigravity worktree, without provider or forge credentials. Use this for scripts, tests, and local Git. Supply your assigned commit identity explicitly using Git's -c user.name and -c user.email. Host Git configuration and LFS are unavailable. The runner refuses execution when it cannot confine the command.",
    inputSchema: { type: "object", properties: {
      command: { type: "string", minLength: 1, maxLength: 8192 },
      directory: { type: "string", description: "Working directory relative to the selected worktree." },
    }, required: ["command"], additionalProperties: false },
    handler: async (args, deps) => {
      const result = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/campaign-command`, args, 130_000);
      if (!result.ok) return errorResult(result.message);
      return result.data.outcome === "refused" ? errorResult(result.data.reason) : textResult(result.data);
    },
  },
  {
    name: "install_campaign_packages",
    description: "Install the selected Full Control Antigravity worktree's locked pnpm dependencies offline. Uses only the store seeded by its approved worktree setup, with no package scripts or registry access.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async (args, deps) => {
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0) {
        return errorResult("This tool accepts no arguments.");
      }
      const result = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/campaign-command`, { operation: "install_packages" }, 130_000);
      if (!result.ok) return errorResult(result.message);
      return result.data.outcome === "refused" ? errorResult(result.data.reason) : textResult(result.data);
    },
  },
  {
    name: "run_campaign_forge",
    description: "Use the runner's GitHub login for the selected Full Control Antigravity worktree. Fetch the default and assigned branch into origin tracking refs, push only your assigned branch by fast-forward, or open, view, or check its own pull request. Supply title and body only when opening a pull request. The repository, branch, and PR are resolved by Wollipog.",
    inputSchema: { type: "object", properties: {
      operation: { type: "string", enum: [...CAMPAIGN_FORGE_OPERATIONS] },
      title: { type: "string", maxLength: 256 },
      body: { type: "string", maxLength: 16000 },
    }, required: ["operation"], additionalProperties: false },
    handler: async (args, deps) => {
      const input = parseCampaignForge(args);
      if (!input) return errorResult("Supply an operation and, only when opening a pull request, its title and body.");
      const result = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/campaign-command`, input, 130_000);
      if (!result.ok) return errorResult(result.message);
      return result.data.outcome === "forge_completed" ? textResult(result.data) : errorResult(result.data.reason);
    },
  },
  {
    name: "request_campaign_repository_addition",
    description: "Ask your campaign's owner to add one Location of the campaign's Project, and so its repository, to the campaign, " +
      "when recorded work needs a Project repository the campaign does not cover (most often a follow-up in another repository), " +
      "or its launch repository after the owner's first message limited the campaign to others (name one of its Locations, even a listed one). " +
      "Name the Location by id (list it with get_campaign or the Project), a one-line reason, and the recorded follow-up or work item " +
      "that needs it. The control plane inspects that Location first; one outside the Project or failing inspection is refused before " +
      "the owner sees it. The decision is always the owner's, in Full Control and Custom: nobody acting for the campaign can approve it. " +
      "A pending request for the same repository is reused, and a declined one is not asked again for the same work. You cannot create " +
      "a Location: when no Location of the repository exists, report that instead. Then end your turn; the owner's answer resumes you.",
    inputSchema: { type: "object", properties: {
      requestId: { type: "string", minLength: 1, maxLength: 256 },
      locationId: { type: "string", minLength: 1, maxLength: 256, description: "The Project Location to add, by id." },
      reason: { type: "string", minLength: 1, maxLength: 1000, description: "One line the owner reads, quoted as your words: why the campaign needs this repository." },
      work: { type: "object", properties: {
        kind: { type: "string", enum: ["follow_up", "work_item"] },
        id: { type: "string", minLength: 1, maxLength: 256, description: "The recorded follow-up's id or the work item's id." },
      }, required: ["kind", "id"], additionalProperties: false },
    }, required: ["requestId", "locationId", "reason", "work"], additionalProperties: false },
    handler: async (args, deps) => repositoryAdditionCall(deps, "POST", "", args),
  },
  {
    name: "get_campaign_repository_addition",
    description: "Read one of your campaign's repository-addition requests: the Location, the repository it verified as, the owner's " +
      "answer and, once carried out, the boundary revision it joined at. Nothing is approved or added.",
    inputSchema: { type: "object", properties: { occurrenceId: { type: "string", minLength: 1, maxLength: 256 } }, required: ["occurrenceId"], additionalProperties: false },
    handler: async (args, deps) => repositoryAdditionCall(deps, "GET", `/${encodeURIComponent(args.occurrenceId)}`),
  },
  {
    name: "execute_campaign_repository_addition",
    description: "Carry out a repository addition your campaign's owner approved: the control plane inspects the exact approved Location " +
      "again and adds its repository to the campaign at a new boundary revision. Supply the occurrenceId and resourceDigest of the " +
      "request; no Location can be supplied. Read get_campaign afterwards for the new boundary.",
    inputSchema: { type: "object", properties: { occurrenceId: { type: "string", minLength: 1, maxLength: 256 }, resourceDigest: { type: "string", pattern: "^[0-9a-f]{64}$" } }, required: ["occurrenceId", "resourceDigest"], additionalProperties: false },
    handler: async (args, deps) => repositoryAdditionCall(deps, "POST", `/${encodeURIComponent(args.occurrenceId)}/execute`, { resourceDigest: args.resourceDigest }),
  },
  {
    name: "request_location_switch",
    description: "Ask your person to continue this task in another Location of the same Project when the task belongs to another " +
      "repository than this session's (for example, the issue or pull request you were asked to work on is in another repository). " +
      "Call it before implementing when you notice the mismatch, or when attaching a worktree or requesting a review is refused " +
      "because the repository differs (trigger worktree_attach or review). The control plane inspects every Location of the Project, " +
      "and the person chooses one: Switch and Continue (this session moves there on the same machine and keeps its conversation), " +
      "Start a New Session there with your handoff, or Stay Here. Only the person approves; nothing " +
      "moves until they do. Regular sessions only: Orchestrators dispatch children instead, and a child session reports the mismatch " +
      "to the session that started it. Then end your turn; the outcome resumes you.",
    inputSchema: { type: "object", properties: {
      requestId: { type: "string", minLength: 1, maxLength: 256 },
      repository: { type: "string", minLength: 1, maxLength: 300, description: "The repository the task belongs to: GitHub owner/name, or a GitLab host/group/project." },
      reason: { type: "string", minLength: 1, maxLength: 1000, description: "One or two sentences the person reads: why the task belongs to that repository." },
      handoff: { type: "string", minLength: 1, maxLength: 8000, description: "The task as whoever continues it needs it: the request, what is done so far, " +
        "branches or pull requests that exist, and what remains. The person sees it before approving." },
      trigger: { type: "string", enum: ["early", "worktree_attach", "review"] },
      recoverBranch: { type: "string", minLength: 1, maxLength: 255, description: "An existing branch of the target repository that " +
        "already holds this task's work, such as an open pull request's head branch. Switch and Continue continues on it, " +
        "never resetting it, instead of starting a new branch. A worktree that already has it checked out and that no " +
        "session holds is continued in place, uncommitted changes included." },
    }, required: ["requestId", "repository", "reason", "handoff"], additionalProperties: false },
    handler: async (args, deps) => locationSwitchCall(deps, "POST", "", args),
  },
  {
    name: "get_location_switch",
    description: "Read your own Location switch request: the Locations it offered, the person's choice and, once carried out, " +
      "the session that continues the task. Nothing is approved or moved.",
    inputSchema: { type: "object", properties: { occurrenceId: { type: "string", minLength: 1, maxLength: 256 } }, required: ["occurrenceId"], additionalProperties: false },
    handler: async (args, deps) => locationSwitchCall(deps, "GET", `/${encodeURIComponent(args.occurrenceId)}`),
  },
  {
    name: "execute_location_switch",
    description: "Carry out the exact Location and action your person approved, after the control plane verifies the Location again. " +
      "Supply the occurrenceId and resourceDigest of the request; no target can be supplied. The approval expires after an hour. " +
      "After Start a New Session, tell your person where the task continues and stop working on it here. After Switch and " +
      "Continue, end your turn: this session moves when the turn ends and continues the task in the new Location by itself.",
    inputSchema: { type: "object", properties: { occurrenceId: { type: "string", minLength: 1, maxLength: 256 }, resourceDigest: { type: "string", pattern: "^[0-9a-f]{64}$" } }, required: ["occurrenceId", "resourceDigest"], additionalProperties: false },
    handler: async (args, deps) => locationSwitchCall(deps, "POST", `/${encodeURIComponent(args.occurrenceId)}/execute`, { resourceDigest: args.resourceDigest }),
  },
  {
    name: "request_automation_creation",
    description: "Propose an exact automation for authenticated human approval. Available to Normal and Orchestrator sessions; Full Control never delegates this approval. Returns a pending typed decision, never creates a schedule. Reuse requestId with identical content to recover its result; reuse resourceKey with a new requestId to revise a proposal. Read the decision with get_automation_creation and execute only after human approval. Future runs retain their own budgets, permissions and approval gates.",
    inputSchema: { type: "object", properties: {
      requestId: { type: "string", minLength: 1, maxLength: 256 },
      resourceKey: { type: "string", minLength: 1, maxLength: 512 },
      spec: { type: "object", description: "Complete AutomationSpec: name, cron, timezone, enabled, action, misfirePolicy, runnerPolicy, concurrencyPolicy, finite limits and notifications." },
    }, required: ["requestId", "resourceKey", "spec"], additionalProperties: false },
    handler: async (args, deps) => automationCreationCall(deps, "POST", "", args),
  },
  {
    name: "get_automation_creation",
    description: "Read your own automation creation proposal, exact human approval status and durable creation receipt. A consumed receipt identifies the original creation even if the human subsequently edits or deletes the automation. No approval or creation occurs.",
    inputSchema: { type: "object", properties: { occurrenceId: { type: "string", minLength: 1, maxLength: 256 } }, required: ["occurrenceId"], additionalProperties: false },
    handler: async (args, deps) => automationCreationCall(deps, "GET", `/${encodeURIComponent(args.occurrenceId)}`),
  },
  {
    name: "execute_automation_creation",
    description: "Create the exact human-approved automation once, after revalidating targets and capabilities. Supply the occurrenceId and resourceDigest returned by the proposal. No configuration overrides are accepted. Approval expires after 30 minutes; stale or changed proposals require fresh human approval. Retry the same occurrence after a lost response: creation and its receipt commit atomically.",
    inputSchema: { type: "object", properties: { occurrenceId: { type: "string", minLength: 1, maxLength: 256 }, resourceDigest: { type: "string", pattern: "^[0-9a-f]{64}$" } }, required: ["occurrenceId", "resourceDigest"], additionalProperties: false },
    handler: async (args, deps) => automationCreationCall(deps, "POST", `/${encodeURIComponent(args.occurrenceId)}/execute`, { resourceDigest: args.resourceDigest }),
  },
  {
    name: "get_campaign_issue_scope",
    description: "Inspect the root campaign's authorized repository-qualified issue scope, grouped by repository under `repositories` (every campaign repository, the launch repository first, with whether one of its Locations is online), its revision, outside-scope work, and optional epic membership candidates. Native sub-issues and leading checklist entries in member sections are proposals only; dependencies and incidental references grant no authority. GitLab issues are supported from runner protocol v249: a GitLab epic is an ordinary issue of the same project whose member checklist (#N or same-project issue URLs) names its members; GitLab epics and issue links are not read. Use before delegating an epic and after any human scope change.",
    inputSchema: { type: "object", properties: { epic: { type: "integer", minimum: 1 },
      repository: { type: "string", minLength: 1, maxLength: 256, description: "The epic's repository, owner/name, in any of the campaign's repositories; defaults to the launch repository. Requires epic. Its members are read through a Location of that repository." } }, additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const compatibility = await campaignIssueScopeCompatibilityError(deps);
      if (compatibility) return compatibility;
      if (typeof args.repository === "string" && typeof args.epic !== "number") return errorResult("repository names an epic's repository, so it requires epic.");
      // Left out, an epic would be read in the launch repository: the same number, another issue.
      if (typeof args.repository === "string" && !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedEpics)) {
        return errorResult("This campaign's control plane can't read an epic in another repository yet. Update the control plane.");
      }
      const query = typeof args.epic === "number" ? `?epic=${args.epic}${typeof args.repository === "string" ? `&repository=${encodeURIComponent(args.repository)}` : ""}` : "";
      const result = await cpFetch(deps, "GET", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/campaign/issue-scope${query}`, undefined, deps.requestTimeoutMs ?? 75_000);
      return result.ok ? textResult(result.data) : errorResult(result.message);
    },
  },
  {
    name: "request_campaign_issue_scope_change",
    description: "Propose exact repository-qualified issue additions/removals at the current scope revision, in any of the campaign's repositories; the same number in two repositories is two issues. Each repository is verified through one of its own online Locations. A repository outside the campaign is refused with repository_outside_boundary before any runner call. Under Full Control whose owner's first message started the campaign, you read that message and propose its scope (#4282): your first campaign action is the initial proposal, and nothing is dispatched until it is admitted. A proposal may add issues in any of the campaign's repositories: a bare #N in the message means the launch repository, so an issue in another repository counts as owner-named only when the message writes owner/repo#N or its URL. When the message limits the work to some of the campaign's repositories, send its words for each as `repositoryNames`. Send the issues as additions with `proposal`: for each issue whether the owner named it (owner_named: its number is in the owner's message) or you chose it (orchestrator_chosen), with a one-line rationale; `requestedCount`, the number the owner asked for or null; `constraints`, each checkable limit you read (\"open\", \"UI only\", \"skip anything labeled security\"), never ranking criteria such as priority, which are your call; and `withheldOperations`, operations the message rules out (\"don't merge\" withholds pr_merge). A task that needs no issues proposes no additions. Deterministic floors refuse, naming the issue: an owner-named number the message doesn't write, an issue outside the campaign's repositories, a pull request, a closed issue, one already in scope or held by another campaign, one past an explicit Maximum Issues, and one with a Human Required label; revise and propose again. A proposal of only owner-named issues the message writes as issue references (#12, owner/repo#12 or a URL), with nothing else to check, returns an Orchestrator-owned change: resolve it with resolve_descendant_workflow_decision and your own session ID. Anything else goes to the Decision Model's constraint check, which checks only what the owner's words allow, never priority: its admit returns an Orchestrator-owned change, its refusal (constraint_check_refused) names the question and issue so you revise, and when it is uncertain or fails the proposal becomes the owner's one approval, asked as an Owner Question; proposing the same issues again returns the recorded outcome. A stated count must be written in the message, and chosen issues stay within it (3 when none is stated; later additions within the admitted count). Custom requires a human, except a Custom root's first-message proposal (#4282): when create_session refuses with seed_proposal_required, propose exactly the issues the person's first message asks for, each owner_named, or none; the server checks it against their words, and an admit seeds the epic the person approves (one issue with members) or makes the issues the campaign's issue numbers with no person step, while an uncertain or failed check leaves the scope to the person. A human-established Full Control issue boundary admits verified epic or exact published follow-up lineage within its limits. When the owner's first message asked the campaign to choose issues (a selection grant), propose the issues you chose with lineage {kind:\"selection\"} and your ranking as the explanation, additions only: the server refuses, with a fixed code and no model call, an issue outside the campaign's repositories, a pull request, a closed issue, one already in scope, one in another active campaign's scope, one past the selection count or Maximum Issues, and one with a Human Required label; otherwise the owner decides. Under Full Control, additions without lineage that no grant admits become the owner's one typed approval, stating any Maximum Issues increase they need; tell the owner to approve it, and a repeat while it is pending returns the same request. Lineage that needs a person becomes the same single, person-owned Scope Approval: epic_not_authorized, follow_ups_not_authorized, publication_unapproved, publication_authority_changed, publication_approved_under_earlier_boundary, publication_approver_not_owner and selection_not_granted. The server derives the cause, explains it in plain words and states any Maximum Issues increase. Keep published follow-up lineage: only server-verified consumed payloads settle their reserved slots on approval, so Maximum Issues counts the issue once. Denial changes nothing. Fixable errors (for example follow_up_not_single, publication_not_consumed, publication_already_admitted, payload_title_mismatch, payload_body_mismatch, payload_labels_mismatch and epic_members_unverified) remain refusals; correct them and retry. payload_read_failed means the published issue could not be read and verified; retry the read. Only trailing body whitespace is ignored; titles and labels stay exact. Older peers may report the generic payload_mismatch refusal. Under Full Control started by an automation, an open issue that an earlier occurrence of the same automation still holds but has stopped working on can be carried over with lineage {kind:\"prior_occurrence\", campaignSessionId: that earlier root}, one launch-repository addition at a time, and needs no publication: the server checks that both occurrences come from that automation under the same person's boundary and objective, that the earlier one is not running and nothing of it works on the issue, that no other campaign holds it, and the open and Human Required floors; resolving the change moves the issue out of the earlier occurrence's scope and work in the same step. Its refusals (prior_occurrence_not_single, prior_occurrence_unrelated, prior_occurrence_not_authorized, prior_occurrence_not_holding, prior_occurrence_active) are final for that lineage: when the issue is still needed, propose it without lineage for the owner's approval. An issue this campaign carried over to a later occurrence is refused as issue_transferred_out. Never supply an owner-review cause or a settled publication yourself. Resolution atomically applies and consumes scope; do not consume it yourself. Pending, denied, stale and replayed requests never widen authority.",
    inputSchema: { type: "object", properties: {
      requestId: { type: "string" }, expectedRevision: { type: "integer", minimum: 0 }, explanation: { type: "string", minLength: 1, maxLength: 4000 },
      additions: { type: "array", maxItems: 100, items: { type: "object", properties: { repository: { type: "string" }, number: { type: "integer", minimum: 1 } }, required: ["repository", "number"], additionalProperties: false } },
      removals: { type: "array", maxItems: 100, items: { type: "object", properties: { repository: { type: "string" }, number: { type: "integer", minimum: 1 } }, required: ["repository", "number"], additionalProperties: false } },
      lineage: { oneOf: [ { type: "object", properties: { kind: { const: "epic" }, epic: { type: "integer", minimum: 1 },
        repository: { type: "string", minLength: 1, maxLength: 256, description: "The epic's repository, defaulting to the launch repository. Its members must all be in it." } }, required: ["kind", "epic"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "follow_up" }, publicationOccurrenceId: { type: "string" } }, required: ["kind", "publicationOccurrenceId"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "selection" } }, required: ["kind"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "prior_occurrence" }, campaignSessionId: { type: "string", minLength: 1, maxLength: 256,
          description: "The root session of an earlier occurrence of the automation that started this campaign, which holds the issue." } },
          required: ["kind", "campaignSessionId"], additionalProperties: false } ] },
      proposal: { type: "object", description: "Under Full Control (#4282): how you read the owner's message. Its issues are exactly the additions.",
        properties: {
          issues: { type: "array", maxItems: 100, items: { type: "object", properties: {
            repository: { type: "string" }, number: { type: "integer", minimum: 1 },
            origin: { type: "string", enum: ["owner_named", "orchestrator_chosen"] },
            rationale: { type: "string", minLength: 1, maxLength: 500 } }, required: ["repository", "number", "origin", "rationale"], additionalProperties: false } },
          requestedCount: { anyOf: [{ type: ["integer", "null"], minimum: 1, maximum: 100 }, { type: "string", enum: ["all"] }] },
          constraints: { type: "array", maxItems: 10, items: { type: "string", minLength: 1, maxLength: 200 } },
          withheldOperations: { type: "array", items: { type: "string", enum: [...CAMPAIGN_SCOPE_PROPOSAL_OPERATIONS] } },
          repositoryNames: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Every repository the owner's message limits the work to, each in the message's own words (\"the api repo\"). The server resolves each and the constraint check judges whether the message really limits the work to them. Admission removes every other repository from the campaign. Leave it out when the message sets no such limit." },
        }, required: ["issues", "requestedCount", "constraints", "withheldOperations"], additionalProperties: false },
    }, required: ["requestId", "expectedRevision", "explanation", "additions", "removals"], additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const compatibility = await campaignIssueScopeCompatibilityError(deps);
      if (compatibility) return compatibility;
      // A repository name left out would silently widen what the owner limited, so it is refused.
      // A v318 control plane reads one name, in the field it knows.
      const names = (args.proposal as { repositoryNames?: unknown } | undefined)?.repositoryNames;
      let sent = args;
      if (names !== undefined && !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryLimits)) {
        if (!Array.isArray(names) || names.length !== 1 || !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedProposals)) {
          return errorResult("This campaign's control plane can't read proposal.repositoryNames yet. Update the control plane, or state the repositories in proposal.constraints instead.");
        }
        const { repositoryNames: _names, ...proposal } = args.proposal as Record<string, unknown>;
        sent = { ...args, proposal: { ...proposal, repositoryName: names[0] } };
      }
      // An older control plane refuses the unknown lineage as a malformed proposal; say why instead.
      if ((args.lineage as { kind?: unknown } | undefined)?.kind === "prior_occurrence" &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.priorOccurrenceScopeLineage)) {
        return errorResult("This campaign's control plane can't carry work over from an earlier occurrence yet. Update the control plane, or propose the issue without lineage for the owner's approval.");
      }
      if ((args.lineage as { repository?: unknown } | undefined)?.repository !== undefined &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedEpics)) {
        return errorResult("This campaign's control plane can't read an epic in another repository yet. Update the control plane.");
      }
      // A pre-v308 control plane reads no proposal (#4282); it keeps its own first-message grant, so
      // the proposal is left out rather than sent to be ignored.
      const body = args.proposal !== undefined && !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.campaignScopeProposals)
        ? Object.fromEntries(Object.entries(sent).filter(([key]) => key !== "proposal")) : sent;
      const result = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/campaign/issue-scope/proposals`, body, deps.requestTimeoutMs ?? 150_000);
      return result.ok ? textResult({ decision: result.data }) : errorResult(result.message);
    },
  },
  {
    name: "request_github_issue_closure",
    description: "Propose closing one authorized issue with fresh forge/conflict evidence. Available to campaign root Orchestrators and standalone Normal sessions (standalone requires control plane and runner v412 and verifies the session's Project Location repository). Custom roots and standalone sessions require human owner approval; bounded Full Control additionally requires verified delivery and actual default-branch merges, or a recorded supported not-planned disposition. An in-scope Full Control closure that fails that proof stays a person's, with reason closure_proof_incomplete and proofGaps naming each gap, its work item and pull requests, and the action that would let a new request become Orchestrator-owned and supersede it while pending. An approved, unconsumed closure is preserved: a re-request refuses with its occurrenceId and resourceDigest so it can be executed. Execution checks the original snapshot; a stale approval is retired explicitly before requesting again. An already-closed issue is reported without posting a comment. GitLab issues are supported from runner protocol v249 through the session's glab login: not_planned closes the issue after a note stating 'Closed as not planned: <explanation>' (then the comment), and completed posts the comment as a note only when one is supplied. repository names the authorized repository the issue belongs to and defaults to the launch/Location repository; outside that authorized repository the request is refused.",
    inputSchema: { type: "object", properties: {
      requestId: { type: "string" }, issue: { type: "integer", minimum: 1 },
      repository: { type: "string", minLength: 1, maxLength: 256 },
      reason: { type: "string", enum: ["completed", "not_planned"] },
      explanation: { type: "string", minLength: 1, maxLength: 4000 },
      evidence: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: 4000 } },
      comment: { type: "string", minLength: 1, maxLength: 65536 },
      dispositionRecommendationId: { type: "string", maxLength: 256 },
    }, required: ["requestId", "issue", "reason", "explanation", "evidence"], additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const compatibility = await issueClosureCompatibilityError(deps, args?.repository);
      if (compatibility) return compatibility;
      const result = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/github-issue-closures`, args, deps.requestTimeoutMs ?? 75_000);
      return result.ok ? textResult(result.data) : errorResult(result.message);
    },
  },
  {
    name: "close_github_issue",
    description: "Execute one exact approved issue closure using its occurrenceId and resourceDigest from get_workflow_decision. A human-owned closure needs a person's approval first; an Orchestrator-owned one is approved by this root itself with resolve_descendant_workflow_decision using its own session ID. Checks current child assignments and GitHub or GitLab evidence, consumes approval once, and verifies the final state. Read issueClosureResult: refused wrote nothing, and its refusal.reason and refusal.summary say why (naming any changed pull request); a new request is needed. uncertain means the mutation may have succeeded and must not be replayed. Approval does not expire on age alone on a current control plane: every binding must remain unchanged and forge evidence is re-read at execution. Older control planes retain their age cutoff. Changed, denied, revoked, consumed, or superseded approvals fail closed. Never use a shell command as a substitute.",
    inputSchema: { type: "object", properties: {
      occurrenceId: { type: "string" }, resourceDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
    }, required: ["occurrenceId", "resourceDigest"], additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string") return errorResult("occurrenceId and a session identity are required");
      const compatibility = await issueClosureCompatibilityError(deps);
      if (compatibility) return compatibility;
      const result = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/github-issue-closures/${encodeURIComponent(args.occurrenceId)}/execute`, { resourceDigest: args.resourceDigest }, deps.requestTimeoutMs ?? 180_000);
      return result.ok ? textResult({ decision: result.data }) : errorResult(result.status === undefined || result.status >= 500
        ? `${result.message}. Closure may already have been applied; inspect get_workflow_decision and the issue on its forge before requesting renewed human review. Never replay a mutation.`
        : result.message);
    },
  },

  /* ------------------------------- READS --------------------------------- */
  {
    name: "list_runners",
    description: "List runner machines with their agents and workspaces (source of runnerId/agentId/workspaceId). Use get_agent_capabilities before choosing a child model or effort.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, deps) => {
      const r = await cpFetch(deps, "GET", "/api/runners");
      if (!r.ok) return errorResult(r.message);
      const runners = capArray(r.data?.runners).map((run) => ({
        runnerId: run?.runnerId,
        hostname: run?.hostname,
        os: run?.os,
        status: run?.status,
        agents: capArray(run?.agents).map((a) => ({
          id: a?.id,
          name: a?.name,
          driver: a?.driver ?? "acp",
          context: a?.context ?? { kind: "native" },
          available: a?.available ?? null,
          authStatus: a?.authStatus ?? null,
        })),
        workspaces: capArray(run?.workspaces).map((w) => ({ id: w?.id, name: w?.name, path: w?.path })),
      }));
      return textResult({ runners });
    },
  },
  {
    name: "get_provider_account_selection",
    description:
      "Read which provider account a new session of this agent would use and which accounts you could name instead, without launching anything. Accounts appear only as opaque accountRef values, never as names. canName says whether create_session accepts one in providerAccountId; reason says why not, or which usage limit naming it would override. A reading promises nothing: every launch resolves again.",
    inputSchema: {
      type: "object",
      properties: {
        runnerId: { type: "string" },
        agentId: { type: "string" },
        workspaceId: { type: "string", description: "The workspace the session would run in, for the project it would join" },
        model: { type: "string", minLength: 1, description: "The model the session would name, if any" },
      },
      required: ["runnerId", "agentId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.runnerId !== "string" || typeof args?.agentId !== "string") {
        return errorResult("runnerId and agentId are required");
      }
      const compatibilityError = await providerAccountChoiceCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const query = new URLSearchParams({ agentId: args.agentId,
        ...(typeof args.workspaceId === "string" ? { workspaceId: args.workspaceId } : {}),
        ...(typeof args.model === "string" ? { model: args.model } : {}) });
      const r = await cpFetch(deps, "GET", `/api/runners/${encodeURIComponent(args.runnerId)}/provider-account-selection?${query.toString()}`);
      if (!r.ok) return errorResult(r.message);
      return textResult(mapProviderAccountSelection(r.data));
    },
  },
  {
    name: "get_agent_capabilities",
    description:
      "Read the advertised model, reasoning-effort, and permission-mode capabilities for one visible runner and agent installation without launching a child. permissionModes.supported lists the installation's modes; permissionModes.selectable is the subset create_session accepts, and when it is empty omit permissionMode. Hidden models are excluded by default; exact modelId lookup remains available for persisted hidden selections. Results are bounded and creation revalidates every selected pair.",
    inputSchema: {
      type: "object",
      properties: {
        runnerId: { type: "string" },
        agentId: { type: "string" },
        offset: { type: "integer", minimum: 0, description: "Zero-based model offset; defaults to 0" },
        limit: { type: "integer", minimum: 1, maximum: MAX_ITEMS, description: `Models per page; defaults to ${DEFAULT_MODEL_PAGE_SIZE}` },
        includeHidden: { type: "boolean", description: "Include hidden models in paginated results" },
        modelId: { type: "string", description: "Return one exact model, including a hidden persisted model" },
      },
      required: ["runnerId", "agentId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.runnerId !== "string" || !args.runnerId ||
          typeof args?.agentId !== "string" || !args.agentId) {
        return errorResult("runnerId and agentId are required");
      }
      if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) {
        return errorResult("offset must be a non-negative integer");
      }
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_ITEMS)) {
        return errorResult(`limit must be an integer from 1 to ${MAX_ITEMS}`);
      }
      if (args.modelId !== undefined && (typeof args.modelId !== "string" || !args.modelId)) {
        return errorResult("modelId must be a non-empty string");
      }
      if (args.modelId !== undefined &&
          (args.offset !== undefined || args.limit !== undefined || args.includeHidden === true)) {
        return errorResult("modelId cannot be combined with offset, limit, or includeHidden");
      }
      const r = await cpFetch(deps, "GET", "/api/runners");
      if (!r.ok) return errorResult(r.message);
      // This is a targeted lookup, so search the complete authorized response before bounding the
      // model projection. Applying list_runners' display cap here would make later installations
      // unreachable even when the caller already knows their exact ids.
      const runners = Array.isArray(r.data?.runners) ? r.data.runners : [];
      const runner = runners.find((candidate: Json) => candidate?.runnerId === args.runnerId);
      const agents = Array.isArray(runner?.agents) ? runner.agents : [];
      const agent = agents.find((candidate: Json) => candidate?.id === args.agentId);
      if (!runner || !agent) return errorResult("runner or agent installation not found or not visible to this session");

      const capabilities = agent.capabilities;
      const agentView = {
        runnerId: runner.runnerId,
        agentId: agent.id,
        name: agent.name,
        driver: agent.driver ?? "acp",
        context: agent.context ?? { kind: "native" },
        available: agent.available ?? null,
        // Why an unavailable installation cannot start sessions, such as a Codex whose command
        // sandbox cannot start on its host (#3843), so a child is never created to find out.
        ...(agent.available === false && typeof agent.unavailableReason === "string"
          ? { unavailableReason: agent.unavailableReason } : {}),
        authStatus: agent.authStatus ?? null,
        providerCommandHomeWriteSeparation: providerCommandHomeWriteSeparationReport(agent.providerCommandHomeWriteSeparation),
      };
      const discoveryUnavailable = !capabilities || typeof capabilities !== "object" ||
        isOrchestratorOnlyCapabilities(capabilities);
      if (discoveryUnavailable) {
        return textResult({
          agent: agentView,
          discovery: {
            status: "unavailable",
            reason: capabilities && typeof capabilities === "object" ? "session_negotiated" : "not_advertised",
            modelSource: null,
          },
          harnessEfforts: [],
          permissionModes: mapPermissionModes(capabilities),
          models: [],
          page: { offset: 0, limit: args.limit ?? DEFAULT_MODEL_PAGE_SIZE, returned: 0, total: 0, nextOffset: null, truncated: false },
        });
      }

      const harnessEfforts = advertisedStrings(capabilities.effortLevels);
      const permissionModes = mapPermissionModes(capabilities);
      const allModels = Array.isArray(capabilities.models)
        ? capabilities.models.filter((model: Json) => typeof model?.id === "string" && model.id)
        : [];
      const modelId = typeof args.modelId === "string" ? args.modelId : undefined;
      if (modelId) {
        const model = allModels.find((candidate: Json) => candidate.id === modelId);
        if (!model) return errorResult("modelId is not advertised by the selected runner and agent installation");
        return textResult({
          agent: agentView,
          discovery: { status: "available", modelSource: capabilities.modelSource ?? null },
          harnessEfforts,
          permissionModes,
          models: [mapAgentModel(model, harnessEfforts)],
          page: { offset: 0, limit: 1, returned: 1, total: 1, nextOffset: null, truncated: false, targeted: true },
        });
      }

      const includeHidden = args.includeHidden === true;
      const visibleModels = includeHidden ? allModels : allModels.filter((model: Json) => model.hidden !== true);
      const offset = args.offset ?? 0;
      const limit = args.limit ?? DEFAULT_MODEL_PAGE_SIZE;
      const models = visibleModels.slice(offset, offset + limit).map((model: Json) => mapAgentModel(model, harnessEfforts));
      const nextOffset = offset + models.length < visibleModels.length ? offset + models.length : null;
      return textResult({
        agent: agentView,
        discovery: { status: "available", modelSource: capabilities.modelSource ?? null },
        harnessEfforts,
        permissionModes,
        models,
        hiddenModelsExcluded: includeHidden ? 0 : allModels.length - visibleModels.length,
        page: {
          offset,
          limit,
          returned: models.length,
          total: visibleModels.length,
          nextOffset,
          truncated: nextOffset !== null,
        },
      });
    },
  },
  {
    name: "list_sessions",
    description: "List session summaries with status, title, guardrails, live-child capacity, any runner capacity blocker and its recovery action, and any pending approval title. liveUsage is a running Claude turn's usage that no total includes yet. Use get_session for full campaign state and unfinished background-job ids.",
    inputSchema: {
      type: "object",
      properties: { archived: { type: "boolean", description: "Include archived sessions" } },
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      const r = await cpFetch(deps, "GET", `/api/sessions${args?.archived === true ? "?archived=true" : ""}`);
      if (!r.ok) return errorResult(r.message);
      return textResult({ sessions: capArray(r.data?.sessions).map(mapSession) });
    },
  },
  {
    name: "get_session",
    description: "Get one session's full metadata by id. When captured, reviewPolicy shows the reviewer settings at launch. Includes any hold or runner capacity blocker that keeps its next turn from starting and the recovery action that clears it. tokensIn keeps the provider's meaning: Claude Code counts only uncached input while Codex includes cache reads, as tokensInIncludesCachedInput says. providerAccountRef names the session's account as an opaque reference that create_session accepts in providerAccountId.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      required: ["sessionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      const r = await cpFetch(deps, "GET", `/api/sessions/${encodeURIComponent(args.sessionId)}`);
      if (!r.ok) return errorResult(r.message);
      const s = r.data?.session;
      // Funnel through mapSession like every other session-returning tool — the raw view
      // carries pendingApproval.requestId + options (the credential a tool could one day
      // replay against /approve) and an uncapped preview. "Full metadata" means the
      // whitelisted extras below, not the wire-verbatim row.
      return textResult({
        session:
          s == null
            ? null
            : {
                ...mapSession(s),
                workspaceName: s.workspaceName ?? null,
                agentName: s.agentName ?? null,
                driver: s.driver,
                ...sessionLaunchChoices(s),
                // The bound account as an opaque reference, never its id or label (#4508); a
                // control plane older than that omits it, and so does a session with no account.
                ...(typeof s.providerAccountRef === "string" ? { providerAccountRef: s.providerAccountRef } : {}),
                permissionMode: s.permissionMode ?? null,
                useWorktree: s.useWorktree ?? false,
                worktreePath: s.worktreePath ?? null,
                worktreeRecovery: s.worktreeRecovery ?? null,
                // A prompt the runner accepted but cannot start (#1651); `holds` carries its reason.
                queueHold: s.queueHold ?? null,
                createdAt: s.createdAt,
                lastEventAt: s.lastEventAt ?? null,
                messageCount: s.messageCount,
                tokensIn: s.tokensIn,
                tokensOut: s.tokensOut,
                // Claude Code counts only uncached input in tokensIn; Codex includes cache reads (#3086).
                tokensInIncludesCachedInput: s.driver === "claude-code" ? false
                  : s.driver === "codex" || s.driver === "codex-app-server" ? true : null,
                preview: typeof s.preview === "string" ? truncate(s.preview, MAX_LINE) : null,
              },
      });
    },
  },
  {
    name: "get_campaign",
    description: "Read this Orchestrator's effective campaign behavior, current typed-decision owners and policy revision, applicable limits (limits.costBudgetUsd is this Orchestrator session's own budget, never a campaign-wide one), follow-up counts, child completion state, and credential-free compatibility information. Status active means work is actually running (activity.live). An idle campaign reads complete_needs_cleanup (terminal like verified_complete: delivered, with housekeeping such as a merged branch on the remote or an item handed to a person, each listed in cleanup with its exact action) or stuck (unfinished work, nothing scheduled; listed in stuck). Older hosts report complete_with_handoffs and blocked instead. Under Stop and Archive, cleanupWorktrees names each retained child worktree and its pending, deferred, or safety-refused reason; older runners still require explicit cleanup.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      const r = await cpFetch(
        deps,
        "GET",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign`,
      );
      return r.ok ? textResult({ campaign: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "record_campaign_follow_up",
    description: "Record and deduplicate one child recommendation before any follow-up execution. The disposition either stops or says typed gates are still required; it never grants blanket execution approval. originWorkItemIds names the campaign work items it came from.",
    inputSchema: {
      type: "object",
      properties: {
        originSessionId: { type: "string" },
        repository: { type: "string" },
        title: { type: "string" },
        recommendationKey: { type: "string" },
        originWorkItemIds: { type: "array", maxItems: 32, items: { type: "string" } },
      },
      required: ["originSessionId", "repository", "title"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      if (args?.originWorkItemIds !== undefined) {
        const incompatible = await campaignWorkLedgerCompatibilityError(deps);
        if (incompatible) return incompatible;
      }
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/follow-ups`,
        {
          originSessionId: args?.originSessionId,
          repository: args?.repository,
          title: args?.title,
          ...(typeof args?.recommendationKey === "string" ? { recommendationKey: args.recommendationKey } : {}),
          ...(args?.originWorkItemIds !== undefined ? { originWorkItemIds: args.originWorkItemIds } : {}),
        },
      );
      return r.ok ? textResult({ followUp: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "verify_campaign_child",
    description: "Verify one campaign child's exact completed report after all reported follow-ups are recorded. Retain leaves it inspectable; Stop and Archive starts durable stop/archive and managed retirement of its clean worktrees. Unsafe worktrees remain on disk with a per-child refusal reason; pending provider-owned retirements finish after provider exit. Pass workItem to record work-item delivery for the child's open attempt on that item; without it no work item is marked delivered.",
    inputSchema: {
      type: "object",
      properties: {
        childSessionId: { type: "string" },
        reportEventSeq: { type: "integer", minimum: 1 },
        followUpsAccounted: { const: true },
        workItem: {
          type: "object",
          properties: { id: { type: "string" }, outcome: { type: "string", enum: ["delivered", "incomplete"] } },
          required: ["id", "outcome"],
          additionalProperties: false,
        },
      },
      required: ["childSessionId", "reportEventSeq", "followUpsAccounted"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      if (args?.workItem !== undefined) {
        const incompatible = await campaignWorkLedgerCompatibilityError(deps);
        if (incompatible) return incompatible;
      }
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/verify-child`,
        {
          childSessionId: args?.childSessionId,
          reportEventSeq: args?.reportEventSeq,
          followUpsAccounted: args?.followUpsAccounted,
          ...(args?.workItem !== undefined ? { workItem: args.workItem } : {}),
        },
      );
      if (!r.ok) return errorResult(r.message);
      // Keep what cleanup needs (archive operation, worktrees) and drop the rest of the full
      // child session view, which overflows tool-result limits (#3080).
      const child = r.data?.child;
      return textResult({
        ...r.data,
        ...(child && typeof child === "object" ? {
          child: {
            ...mapSession(child),
            worktreePath: child.worktreePath ?? null,
            ...(Array.isArray(child.worktrees) ? { worktrees: capArray(child.worktrees, 8) } : {}),
            ...(child.archiveOperation ? { archiveOperation: child.archiveOperation } : {}),
          },
        } : {}),
      });
    },
  },
  {
    name: "record_campaign_plan",
    description: "Record this campaign's planned work items in its root work ledger: an idempotent upsert by key (at most 100 items per call), with optional issue, title, dispatch state (planned or queued), queue position, and dependencies by key. Set planComplete when the ledger lists the whole original scope. Recording a plan grants no authority: it does not dispatch, publish, merge, or resolve any decision.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          maxItems: 100,
          items: {
            type: "object",
            properties: {
              key: { type: "string", maxLength: 256 },
              title: { type: "string", maxLength: 240 },
              issue: { anyOf: [CAMPAIGN_ISSUE_SCHEMA, { type: "null" }] },
              origin: { type: "string", enum: ["original", "follow_up"] },
              dispatchState: { type: "string", enum: ["planned", "queued"] },
              queuePosition: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
              dependsOnKeys: { type: "array", maxItems: 64, items: { type: "string" } },
            },
            required: ["key"],
            additionalProperties: false,
          },
        },
        fixedBy: { type: "array", maxItems: 100, items: { type: "object", properties: {
          issue: CAMPAIGN_ISSUE_SCHEMA,
          workItemKeys: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", maxLength: 256 } },
        }, required: ["issue", "workItemKeys"], additionalProperties: false } },
        planComplete: { type: "boolean" },
      },
      required: ["items", "planComplete"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      const incompatible = await campaignWorkLedgerCompatibilityError(deps, args?.fixedBy !== undefined ? "fixedBy" : "ledger");
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/plan`,
        { items: args?.items, planComplete: args?.planComplete, ...(args?.fixedBy === undefined ? {} : { fixedBy: args.fixedBy }) });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "update_campaign_work_item",
    description: "Update one work item in the campaign ledger: title, issue, dispatch state, queue position, dependencies (work item ids), commitment (committed, cancelled, or scope_removed with a reason), reported stage, blocker, next action, handoff, or endAttempt (abandoned or failed). null clears a field. Reported stages are claims, not observations: merged does not mark the item delivered (record_campaign_work_item_delivery does, from checked evidence). A handoff says the agent work is done and names who acts next, why, and the next action: once every unfinished item is handed to human or external and nothing else is pending, the campaign finishes as complete_needs_cleanup (complete_with_handoffs on older hosts) and lists them for the owner. A handoff to orchestrator or child still blocks that; assigning the item again clears it. Grants no authority.",
    inputSchema: {
      type: "object",
      properties: {
        workItemId: { type: "string" },
        title: { type: ["string", "null"], maxLength: 240 },
        issue: { anyOf: [CAMPAIGN_ISSUE_SCHEMA, { type: "null" }] },
        dispatchState: { type: "string", enum: ["planned", "queued"] },
        queuePosition: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
        dependsOn: { type: "array", maxItems: 64, items: { type: "string" } },
        commitment: {
          type: "object",
          properties: {
            state: { type: "string", enum: ["committed", "cancelled", "scope_removed"] },
            reason: { type: "string", maxLength: 1000 },
          },
          required: ["state"],
          additionalProperties: false,
        },
        stage: {
          anyOf: [{
            type: "object",
            properties: {
              stage: { type: "string", enum: ["implementing", "in_review", "awaiting_checks", "awaiting_approval", "merge_queued", "merged", "cleanup"] },
              note: { type: "string", maxLength: 1000 },
              pullRequests: { type: "array", maxItems: 16, items: CAMPAIGN_ISSUE_SCHEMA },
            },
            required: ["stage"],
            additionalProperties: false,
          }, { type: "null" }],
        },
        blocker: {
          anyOf: [{
            type: "object",
            properties: {
              reason: { type: "string", maxLength: 1000 },
              responsibleActor: { type: "string", enum: ["human", "orchestrator", "child", "external"] },
              requestOccurrenceId: { type: "string" },
            },
            required: ["reason", "responsibleActor"],
            additionalProperties: false,
          }, { type: "null" }],
        },
        nextAction: { type: ["string", "null"], maxLength: 1000 },
        handoff: {
          anyOf: [{
            type: "object",
            properties: {
              responsibleActor: { type: "string", enum: ["human", "orchestrator", "child", "external"] },
              reason: { type: "string", maxLength: 1000 },
              nextAction: { type: "string", maxLength: 1000 },
            },
            required: ["responsibleActor", "reason", "nextAction"],
            additionalProperties: false,
          }, { type: "null" }],
        },
        endAttempt: {
          type: "object",
          properties: { reason: { type: "string", enum: ["abandoned", "failed"] }, note: { type: "string", maxLength: 1000 } },
          required: ["reason"],
          additionalProperties: false,
        },
      },
      required: ["workItemId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      if (typeof args?.workItemId !== "string" || !args.workItemId) return errorResult("workItemId is required");
      const incompatible = await campaignWorkLedgerCompatibilityError(deps, args?.handoff !== undefined ? "handoffs" : "ledger");
      if (incompatible) return incompatible;
      const { workItemId, ...fields } = args as Record<string, unknown>;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/work-items/${encodeURIComponent(workItemId as string)}`,
        fields);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "record_campaign_work_item_delivery",
    description: "Record that a campaign work item was delivered, from evidence the control plane checks itself: pullRequests in the campaign repository that the item's reported stage names and that the forge reports merged into the default branch, a campaign child's exact completed report (report.childSessionId and reportEventSeq) inside its attempt on this item (including one closed as reassigned or superseded), or both. A report also records an ordinary delivered verification. Use it when verify_campaign_child cannot record the item, such as after a child was reused for another item. It inspects no worktree and does not verify or archive the child; it never closes an issue, merges, or publishes. Refused for an unmerged pull request, another repository, a pull request the stage does not name, or a report outside the child's attempt.",
    inputSchema: {
      type: "object",
      properties: {
        workItemId: { type: "string" },
        pullRequests: { type: "array", maxItems: 16, items: CAMPAIGN_ISSUE_SCHEMA },
        report: {
          type: "object",
          properties: { childSessionId: { type: "string" }, reportEventSeq: { type: "integer", minimum: 1 } },
          required: ["childSessionId", "reportEventSeq"],
          additionalProperties: false,
        },
        note: { type: "string", maxLength: 1000 },
      },
      required: ["workItemId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      if (typeof args?.workItemId !== "string" || !args.workItemId) return errorResult("workItemId is required");
      const incompatible = await campaignWorkLedgerCompatibilityError(deps, "handoffs");
      if (incompatible) return incompatible;
      const { workItemId, ...fields } = args as Record<string, unknown>;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/work-items/${encodeURIComponent(workItemId as string)}/delivery`,
        fields);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "assign_campaign_work_item",
    description: "Record that one of this Orchestrator's descendant sessions now works on a campaign work item. Opens a new attempt; the child's open attempt on another item closes as reassigned and the item's open attempt with another child closes as superseded, keeping earlier verification and accounting. Repeating an open assignment is a no-op. It records only: create_session and prompt_session still dispatch work.",
    inputSchema: {
      type: "object",
      properties: { workItemId: { type: "string" }, childSessionId: { type: "string" } },
      required: ["workItemId", "childSessionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      if (typeof args?.workItemId !== "string" || !args.workItemId) return errorResult("workItemId is required");
      const incompatible = await campaignWorkLedgerCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/work-items/${encodeURIComponent(args.workItemId)}/assign`,
        { childSessionId: args?.childSessionId });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "adjudicate_campaign_recommendation",
    description: "Record a disposition for one recorded follow-up recommendation: accepted (creates or links a follow_up work item by resultingWorkItemKey, optionally with resultingIssue; re-accepting with only resultingIssue records the published issue on the work item the first acceptance created), rejected, deferred, or duplicate (optionally of the existing item resultingWorkItemKey), with a reason. Accepting is not approval: publishing an issue and starting work still need their typed decisions.",
    inputSchema: {
      type: "object",
      properties: {
        recommendationId: { type: "string" },
        disposition: { type: "string", enum: ["accepted", "rejected", "deferred", "duplicate"] },
        reason: { type: "string", maxLength: 1000 },
        resultingWorkItemKey: { type: "string", maxLength: 256 },
        resultingIssue: CAMPAIGN_ISSUE_SCHEMA,
        publicationRequired: { type: "boolean" },
      },
      required: ["recommendationId", "disposition", "reason"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      if (typeof args?.recommendationId !== "string" || !args.recommendationId) return errorResult("recommendationId is required");
      const incompatible = await campaignWorkLedgerCompatibilityError(deps);
      if (incompatible) return incompatible;
      const { recommendationId, ...fields } = args as Record<string, unknown>;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/recommendations/${encodeURIComponent(recommendationId as string)}/adjudicate`,
        fields);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "allocate_campaign_budget",
    description: "Reserve absolute cumulative cost/tool allowance for an already admitted managed campaign worker within the immutable human envelope. Spent usage, concurrency and tighter session ceilings are preserved. Live reservations cannot be released until cancellation/completion settles. External reviewers are unsupported; this does not authorize new spending or permissions.",
    inputSchema: { type: "object", properties: { sessionId: { type: "string" }, costUsd: { type: "number", exclusiveMinimum: 0 }, toolCalls: { type: "integer", minimum: 1 } }, required: ["sessionId"], additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      const compatibility = deps.controlPlaneProtocolVersion === undefined ? await cpFetch(deps, "GET", "/api/compatibility") : null;
      const version = deps.controlPlaneProtocolVersion ?? (compatibility?.ok ? compatibility.data?.protocolVersion : null);
      if (typeof version !== "number" || version < RUNNER_CAPABILITY_MIN_PROTOCOL.campaignBudgetAdmission) {
        return controlPlaneUpdateRequired(needsNewerWollipog("Campaign allocations need"), RUNNER_CAPABILITY_MIN_PROTOCOL.campaignBudgetAdmission, version);
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/budget-allocations`, args);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "get_campaign_work_items",
    description: "Read this campaign's work ledger: a summary plus one page of work items (default unfinished, by queue order) or one item's detail with attempts, verifications, and recommendations. Pass the returned nextCursor for the next page; a cursor from an older ledger revision is refused, so restart from the first page. includeRecommendations adds recorded recommendations, awaiting adjudication first.",
    inputSchema: {
      type: "object",
      properties: {
        workItemId: { type: "string" },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        origin: { type: "string", enum: ["original", "follow_up"] },
        state: { type: "string", enum: ["unfinished", "finished", "all", "planned", "queued", "running", "waiting", "blocked", "delivered", "cancelled", "removed"] },
        sort: { type: "string", enum: ["queue", "activity", "elapsed", "cost"] },
        includeRecommendations: { type: "boolean" },
      },
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator) return errorResult("this tool requires an Orchestrator session identity");
      const incompatible = await campaignWorkLedgerCompatibilityError(deps);
      if (incompatible) return incompatible;
      const base = `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/orchestrator-campaign/work-items`;
      if (typeof args?.workItemId === "string" && args.workItemId) {
        const r = await cpFetch(deps, "GET", `${base}/${encodeURIComponent(args.workItemId)}`);
        return r.ok ? textResult(r.data) : errorResult(r.message);
      }
      const query = new URLSearchParams();
      for (const name of ["cursor", "limit", "origin", "state", "sort", "includeRecommendations"]) {
        if (args?.[name] !== undefined) query.set(name, String(args[name]));
      }
      const r = await cpFetch(deps, "GET", query.size ? `${base}?${query.toString()}` : base);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "list_descendant_requests",
    description: "List exact unresolved descendant questions and approvals currently assigned to this Orchestrator, and, as blockedChildren, descendants that cannot start their next turn, each with the recovery action that clears its hold. Human-owned requests remain visible only in the parent campaign UI.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const r = await cpFetch(
        deps,
        "GET",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests`,
      );
      if (!r.ok) return errorResult(r.message);
      const requests = Array.isArray(r.data?.requests) ? r.data.requests : [];
      // Held descendants have nothing to answer; they are listed apart so no caller mistakes a
      // hold for a request it could resolve (#1650). Older control planes omit the list.
      const blockedChildren = Array.isArray(r.data?.blockedChildren) ? r.data.blockedChildren : [];
      const limit = 128;
      return textResult({
        requests: requests.slice(0, limit),
        truncated: requests.length > limit || blockedChildren.length > limit,
        limit,
        ...(blockedChildren.length ? { blockedChildren: blockedChildren.slice(0, limit) } : {}),
      });
    },
  },
  {
    name: "answer_descendant_question",
    description: "Answer one exact descendant structured-question occurrence. Parent Control must allow Questions.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        occurrenceId: { type: "string" },
        answers: { type: "object", additionalProperties: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] } },
      },
      required: ["sessionId", "occurrenceId", "answers"],
      additionalProperties: false,
    },
    handler: async (args, deps) => resolveDescendantRequestTool(args, deps, "answer"),
  },
  {
    name: "dismiss_descendant_question",
    description: "Dismiss one exact descendant structured-question occurrence. Parent Control must allow Questions.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, occurrenceId: { type: "string" } },
      required: ["sessionId", "occurrenceId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => resolveDescendantRequestTool(args, deps, "dismiss"),
  },
  {
    name: "resolve_descendant_approval",
    description: "Approve or deny one exact eligible descendant approval occurrence. Parent Control must allow Questions and Approvals.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        occurrenceId: { type: "string" },
        decision: { type: "string", enum: ["approve", "deny"] },
        optionId: { type: "string", description: "Exact allow-once or reject-once option id from list_descendant_requests" },
      },
      required: ["sessionId", "occurrenceId", "decision", "optionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      const decision = args?.decision;
      if (decision !== "approve" && decision !== "deny") return errorResult("decision must be approve or deny");
      return resolveDescendantRequestTool(args, deps, decision);
    },
  },
  {
    name: "withdraw_descendant_workflow_decision",
    description: "Withdraw an unnecessary pending human-owned review_round_extension from your controlled child, with a reason and steering. This removes the human request and resumes the child without approving it or touching other decisions. Approved decisions and other categories are refused.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, occurrenceId: { type: "string" },
        reason: { type: "string", minLength: 1, maxLength: WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS } },
      required: ["sessionId", "occurrenceId", "reason"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.sessionId !== "string" || !args.sessionId ||
          typeof args?.occurrenceId !== "string" || !args.occurrenceId ||
          typeof args?.reason !== "string" || !args.reason.trim() ||
          args.reason.length > WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS) {
        return errorResult("sessionId, occurrenceId, and a bounded nonempty reason are required");
      }
      let peer = deps.controlPlaneProtocolVersion;
      if (peer === undefined) {
        const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
        peer = compatibility.ok ? compatibility.data?.protocolVersion : undefined;
      }
      if (!Number.isSafeInteger(peer) || peer === undefined || peer < 265) {
        return errorResult("Workflow request withdrawal requires control plane protocol v265; no withdrawal was sent");
      }
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests/resolve`, {
          sessionId: args.sessionId, occurrenceId: args.occurrenceId,
          resolution: { action: "withdraw_workflow_decision", reason: args.reason },
        });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "resolve_descendant_workflow_decision",
    description: "Resolve one exact typed descendant workflow decision. Check decision.resumeDelivery separately from approval. Queued awaits a runner start. Check get_workflow_decision for updates. Missing or uncertain delivery is unconfirmed. Do not replay automatically. The server rechecks category authority, controlling ancestry, audience, policy revision, and evidence coverage.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        occurrenceId: { type: "string" },
        outcome: { type: "string", enum: ["approve", "deny"] },
        selectedOptionId: { type: "string", description: "A suggested choice for kind:question, optional with a free-text childMessage. Legacy implementation approvals require one offered option." },
        evidenceReviewed: { type: "array", items: { type: "string" }, description: "Every evidence id directly inspected by this owner; excludes original videos covered by admitted managed-media proof. Omit when denying or for another category" },
        delegatedVideoEvidence: { type: "array", minItems: 1, maxItems: 32, items: {
          type: "object", properties: { evidenceId: { type: "string", maxLength: 256 }, reviewId: { type: "string", maxLength: 256 },
            verdictId: { type: "string", maxLength: 256 }, reviewerSessionId: { type: "string", maxLength: 256 } },
          required: ["evidenceId", "reviewId", "verdictId", "reviewerSessionId"], additionalProperties: false,
        }, description: "Exact original video IDs and actual non-self managed media Session verdict references; requires protected production readiness, not an ordinary worker message" },
        delegatedImageReview: {
          type: "object",
          properties: { reviewId: { type: "string", maxLength: 256 }, verdictId: { type: "string", maxLength: 256 },
            reviewerSessionId: { type: "string", maxLength: 256 } },
          required: ["reviewId", "verdictId", "reviewerSessionId"], additionalProperties: false,
          description: "Approve on a delegated image reviewer's verdict: pass exactly the delegatedImageReview that get_descendant_ui_evidence_review returned, with evidenceReviewed listing every evidence id. The server requires that reviewer's current receipt for every image. Approval only",
        },
        rationale: { type: "string", description: "Audit-only: never retained or shown to the child; only its digest is recorded" },
        childMessage: {
          type: "string",
          minLength: 1,
          maxLength: WORKFLOW_QUESTION_ANSWER_MAX_CHARS,
          description: "For kind:question, the free-text answer or note (up to 8002 characters); outcome approve delivers it without action authority. For action approvals or denials, an optional message of at most 2000 characters. Shown in get_workflow_decision and the child's resume prompt.",
        },
      },
      required: ["sessionId", "occurrenceId", "outcome"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.sessionId !== "string" || !args.sessionId ||
          typeof args?.occurrenceId !== "string" || !args.occurrenceId ||
          (args?.outcome !== "approve" && args?.outcome !== "deny")) {
        return errorResult("sessionId, occurrenceId, and an approve or deny outcome are required");
      }
      if (args?.delegatedVideoEvidence !== undefined) {
        if (!Array.isArray(args.delegatedVideoEvidence) || !args.delegatedVideoEvidence.length || args.outcome !== "approve") {
          return errorResult("Delegated video provenance is valid only for approval and must be a non-empty array");
        }
        const cachedVersion = deps.controlPlaneProtocolVersion;
        if (cachedVersion !== undefined && (!Number.isSafeInteger(cachedVersion) || cachedVersion < PACED_VIDEO_REVIEW_MIN_PROTOCOL)) {
          return errorResult(`Delegated video provenance requires production control plane protocol v${PACED_VIDEO_REVIEW_MIN_PROTOCOL}; no approval was sent`);
        }
        // A cached public version cannot stand in for this private contract. Read the authenticated
        // peer's current declaration; even matching metadata cannot grant missing runtime authority.
        const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
        if (!compatibility.ok || !supportsPacedVideoReviewPeer(compatibility.data?.protocolVersion,
          compatibility.data?.pacedVideoReviewContract)) {
          return errorResult("Delegated video provenance requires the exact private media contract; no approval was sent");
        }
      }
      if (args?.delegatedImageReview !== undefined) {
        const image = args.delegatedImageReview;
        if (!image || typeof image !== "object" || Array.isArray(image) || args.outcome !== "approve") {
          return errorResult("delegatedImageReview is valid only for approval and must be the reference get_descendant_ui_evidence_review returned");
        }
        // An older control plane would drop the field and then refuse for missing receipts, or
        // worse, judge the approval on the Orchestrator's own receipts. Never send it there.
        const compatibilityError = await delegatedImageReviewCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      if (args?.childMessage !== undefined) {
        if (typeof args.childMessage !== "string") return errorResult("childMessage must be a string");
        const compatibilityError = await workflowDecisionChildMessageCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests/resolve`,
        {
          sessionId: args.sessionId,
          occurrenceId: args.occurrenceId,
          resolution: {
            action: "resolve_workflow_decision",
            outcome: args.outcome,
            ...(typeof args.selectedOptionId === "string" ? { selectedOptionId: args.selectedOptionId } : {}),
            ...(Array.isArray(args.evidenceReviewed) ? { evidenceReviewed: args.evidenceReviewed } : {}),
            ...(Array.isArray(args.delegatedVideoEvidence) ? { delegatedVideoEvidence: args.delegatedVideoEvidence } : {}),
            ...(args.delegatedImageReview !== undefined ? { delegatedImageReview: args.delegatedImageReview } : {}),
            ...(typeof args.rationale === "string" ? { rationale: args.rationale } : {}),
            ...(typeof args.childMessage === "string" ? { childMessage: args.childMessage } : {}),
          },
        },
        // Applying a carry-over reads its issue through the forge first (#5162); the control plane
        // commits within 25 seconds of that read or applies nothing, so this wait outlasts it.
        Math.max(deps.requestTimeoutMs ?? CP_TIMEOUT_MS, MERGE_DECISION_TIMEOUT_MS),
      );
      if (!r.ok) return errorResult(r.message);
      // The control plane answers with the child's full session view, tens of KB once its
      // slash-command catalog and job history are included (#3080). Echo the accepted
      // resolution and the compact child shape every session-returning tool shares.
      return textResult({
        decision: {
          sessionId: args.sessionId,
          occurrenceId: args.occurrenceId,
          outcome: args.outcome,
          ...(typeof args.selectedOptionId === "string" ? { selectedOptionId: args.selectedOptionId } : {}),
          ...(r.data?.resumeDelivery ? { resumeDelivery: r.data.resumeDelivery } : {}),
          ...(r.data?.approvedAction ? { approvedAction: r.data.approvedAction } : {}),
        },
        session: mapSession(r.data),
      });
    },
  },
  {
    name: "prepare_descendant_video_evidence_review",
    description: "Start the managed media-only review of one video evidence item of an exact pending descendant ui_evidence_approval decision that this Orchestrator owns. The control plane derives every frame, admits a separate Claude Code reviewer and dispatches it; you never see or choose the frames, reviewer, model or budget. Returns the review id, frame and window counts, or a specific reason video stays with the Human. When the capture itself is inadequate, the refusal names the repair: deny that occurrence with its reason as childMessage so the child splits or recaptures and requests a fresh occurrence; preparing the same occurrence again returns the same refusal. Then poll get_descendant_video_evidence_provenance.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, occurrenceId: { type: "string" }, evidenceId: { type: "string" } },
      required: ["sessionId", "occurrenceId", "evidenceId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.sessionId !== "string" || !args.sessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId ||
          typeof args?.evidenceId !== "string" || !args.evidenceId) return errorResult("sessionId, occurrenceId, and evidenceId are required");
      const incompatible = await pacedVideoReviewCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/video-evidence-review/prepare`,
        { childSessionId: args.sessionId, occurrenceId: args.occurrenceId, evidenceId: args.evidenceId });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "get_descendant_video_evidence_provenance",
    description: "Read the managed reviewer's verdict for a video review this Orchestrator prepared: outcome, per-criterion observations with observed frame indices, the delivery-plan digest and the reviewer's identity and priced usage. Returns pending until the reviewer finished and its usage settled. A verdict does not resolve the decision: approve it with resolve_descendant_workflow_decision and delegatedVideoEvidence [{evidenceId, reviewId, verdictId, reviewerSessionId}].",
    inputSchema: {
      type: "object",
      properties: { reviewId: { type: "string" } },
      required: ["reviewId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.reviewId !== "string" || !args.reviewId || args.reviewId.length > 256) return errorResult("reviewId is required");
      const incompatible = await pacedVideoReviewCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/video-evidence-review/provenance`,
        { reviewId: args.reviewId });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "read_historical_ui_evidence",
    description: "Verify historical UI evidence for an issue, pull_request (repository and number), or session (sessionId). Omit image for a summary of recorded decisions and server-checked hashes. To inspect one screenshot, supply its exact occurrenceId, evidenceId, artifactId and sha256 under image with separate permission. Neither hash match, approval nor delivery proves inspection. Without access, check existing permission silently. To ask the human owner, include access with a new requestId and purpose. This waits up to 45 seconds and resumes the read on approval. While pending, repeat identical arguments without ending the turn. Never change the id to retry or repeat a denied request.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object", properties: {
          kind: { type: "string", enum: ["issue", "pull_request", "session"] },
          repository: { type: "string" }, number: { type: "integer", minimum: 1 }, sessionId: { type: "string" },
        }, required: ["kind"], additionalProperties: false },
        access: { type: "object", properties: {
          requestId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
          purpose: { type: "string", minLength: 1, maxLength: 512 },
        }, required: ["requestId", "purpose"], additionalProperties: false },
        image: { type: "object", properties: {
          occurrenceId: { type: "string" }, evidenceId: { type: "string" }, artifactId: { type: "string" }, sha256: { type: "string" },
        }, required: ["occurrenceId", "evidenceId", "artifactId", "sha256"], additionalProperties: false },
      },
      required: ["target"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const parsed = parseHistoricalEvidenceRead(args);
      if (!parsed) return errorResult("invalid historical evidence request");
      const { request, access } = parsed;
      const compatibility = deps.controlPlaneProtocolVersion === undefined ? await cpFetch(deps, "GET", "/api/compatibility") : null;
      const version = deps.controlPlaneProtocolVersion ?? (compatibility?.ok ? compatibility.data?.protocolVersion : undefined);
      const required = access ? RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidenceAccess : RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidence;
      if (!Number.isSafeInteger(version) || version < required) {
        return controlPlaneUpdateRequired("Historical evidence needs a newer version of Wollipog. Nothing was sent.", required, version);
      }
      const operation = request.image ? "image" : "verify";
      const path = `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/historical-evidence/${operation}`;
      const body = access ? { ...request, access } : request;
      const now = deps.now ?? Date.now;
      const deadline = now() + 45_000;
      let r = await cpFetch(deps, "POST", path, body);
      while (access && r.ok && r.data?.kind === "pending") {
        if (now() + 2_000 > deadline) return textResult({ kind: "pending",
          next: "Waiting for the human owner in Inbox. Repeat identical arguments now to resume this read." });
        if (!await cancellableSleep(deps, 2_000)) return errorResult("request cancelled");
        r = await cpFetch(deps, "POST", path, body);
      }
      if (!r.ok) return errorResult(r.message);
      if (!request.image) {
        return r.data?.kind === "summary" && Array.isArray(r.data.revisions) && !("data" in r.data)
          ? textResult(r.data) : errorResult("invalid historical evidence summary");
      }
      const result = r.data as HistoricalImageDelivery;
      const { image } = request;
      if (result?.kind !== "image" || result.image?.occurrenceId !== image.occurrenceId ||
          result.image.evidenceId !== image.evidenceId || result.image.artifactId !== image.artifactId ||
          result.image.sha256 !== image.sha256 || typeof result.data !== "string" ||
          !(PROMPT_IMAGE_MIME_TYPES as readonly string[]).includes(result.mimeType)) {
        return errorResult("historical evidence selection mismatch");
      }
      const bytes = Buffer.from(result.data, "base64");
      if (!bytes.length || bytes.length !== result.sizeBytes || bytes.length > MAX_PROMPT_IMAGE_BYTES ||
          bytes.toString("base64") !== result.data || createHash("sha256").update(bytes).digest("hex") !== image.sha256) {
        return errorResult("historical evidence byte verification failed");
      }
      return { content: [
        { type: "text", text: JSON.stringify({ image, mimeType: result.mimeType, sizeBytes: bytes.length, freshInspection: "not_performed" }) },
        { type: "image", data: result.data, mimeType: result.mimeType },
      ] };
    },
  },
  {
    name: "review_descendant_ui_evidence",
    description: "Inspect one evidence image of an exact pending descendant ui_evidence_approval decision that this Orchestrator owns. Returns the digest-verified image and makes the server record a review receipt. Approval requires a current receipt for every evidence item, so call this once per evidenceId, actually look at each image, and only then resolve the decision. Each image stays in your context; for a decision with several images, prefer prepare_descendant_ui_evidence_review, and keep this tool for a single image or a targeted follow-up look.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        occurrenceId: { type: "string" },
        evidenceId: { type: "string" },
      },
      required: ["sessionId", "occurrenceId", "evidenceId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.sessionId !== "string" || !args.sessionId ||
          typeof args?.occurrenceId !== "string" || !args.occurrenceId ||
          typeof args?.evidenceId !== "string" || !args.evidenceId) {
        return errorResult("sessionId, occurrenceId, and evidenceId are required");
      }
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests/review-ui-evidence`,
        { sessionId: args.sessionId, occurrenceId: args.occurrenceId, evidenceId: args.evidenceId },
      );
      if (!r.ok) return errorResult(r.message);
      const delivery = r.data as UiEvidenceReviewDelivery;
      // Recompute the digest over the bytes this process is about to hand to the model. The
      // receipt names what the server sent; this proves the same bytes arrived.
      const bytes = Buffer.from(delivery.data, "base64");
      if (createHash("sha256").update(bytes).digest("hex") !== delivery.receipt.sha256 ||
          bytes.byteLength !== delivery.sizeBytes) {
        return errorResult("delivered evidence does not match the digest bound to this workflow decision; do not approve it");
      }
      // The receipt counts only once this runner confirms the verified handoff. If that fails the
      // image is withheld too, so the model never holds evidence without a receipt or the reverse.
      const acknowledged = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests/review-ui-evidence/acknowledge`,
        { receiptId: delivery.receipt.receiptId, sha256: delivery.receipt.sha256 },
      );
      if (!acknowledged.ok) return errorResult(`evidence review could not be recorded: ${acknowledged.message}`);
      return {
        content: [
          { type: "text", text: JSON.stringify({ receipt: delivery.receipt, mimeType: delivery.mimeType, sizeBytes: delivery.sizeBytes }) },
          { type: "image", data: delivery.data, mimeType: delivery.mimeType },
        ],
      };
    },
  },
  {
    name: "prepare_descendant_ui_evidence_review",
    description: "Hand every image of an exact pending descendant ui_evidence_approval decision that this Orchestrator owns to a managed reviewer Session with a fresh context, so the images never enter your own conversation. The server starts the reviewer on your runner, agent and model, charges it to the campaign, and records its receipts and verdict. Prefer this for a decision with several images; use review_descendant_ui_evidence for a single image or a targeted follow-up look. The brief is the reviewer's only context: state the child's claims and the UI acceptance criteria each image must meet. Returns the review id and reviewer session id. Wait for the reviewer (end your turn, or wait_session on it), then read the verdict with get_descendant_ui_evidence_review. Preparing again while a review is live returns that review.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The child that requested the decision" },
        occurrenceId: { type: "string" },
        brief: { type: "string", minLength: 1, maxLength: DELEGATED_IMAGE_REVIEW_BRIEF_MAX_CHARS,
          description: "The child's claims and the UI acceptance criteria to check each image against" },
      },
      required: ["sessionId", "occurrenceId", "brief"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.sessionId !== "string" || !args.sessionId ||
          typeof args?.occurrenceId !== "string" || !args.occurrenceId ||
          typeof args?.brief !== "string" || !args.brief.trim() || args.brief.length > DELEGATED_IMAGE_REVIEW_BRIEF_MAX_CHARS) {
        return errorResult(`sessionId, occurrenceId, and a brief of at most ${DELEGATED_IMAGE_REVIEW_BRIEF_MAX_CHARS} characters are required`);
      }
      const incompatible = await delegatedImageReviewCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests/delegated-image-review`,
        { sessionId: args.sessionId, occurrenceId: args.occurrenceId, brief: args.brief });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "get_descendant_ui_evidence_review",
    description: "Read a delegated image review this Orchestrator prepared: its state, and once the reviewer finished, its verdict with each image's outcome and observed defects. While an approving verdict can still back an approval, the result carries the exact delegatedImageReview reference to pass to resolve_descendant_workflow_decision together with evidenceReviewed listing every evidence id. A deny recommendation is evidence for denying with a childMessage. A review that ended without a verdict can be prepared again.",
    inputSchema: {
      type: "object",
      properties: { reviewId: { type: "string", maxLength: 256 } },
      required: ["reviewId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.reviewId !== "string" || !args.reviewId || args.reviewId.length > 256) return errorResult("reviewId is required");
      const incompatible = await delegatedImageReviewCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/descendant-requests/delegated-image-review/get`,
        { reviewId: args.reviewId });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: DELEGATED_IMAGE_REVIEW_TOOLS[0],
    description: "Look at one evidence image of the decision you are reviewing. Returns the digest-verified image, and the server records that you were shown it. Call this once for every evidence id in your task before submitting the verdict.",
    inputSchema: {
      type: "object",
      properties: { evidenceId: { type: "string", maxLength: 256 } },
      required: ["evidenceId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (typeof args?.evidenceId !== "string" || !args.evidenceId || args.evidenceId.length > 256) {
        return errorResult("evidenceId is required");
      }
      const self = encodeURIComponent(deps.selfSessionId);
      const r = await cpFetch(deps, "POST", `/api/sessions/${self}/delegated-image-review/image`, { evidenceId: args.evidenceId });
      if (!r.ok) return errorResult(r.message);
      const delivery = r.data as UiEvidenceReviewDelivery;
      // The same handoff as direct review: re-hash the exact bytes about to reach the model, and
      // return them only once the server has acknowledged that exact receipt.
      const bytes = Buffer.from(delivery.data, "base64");
      if (createHash("sha256").update(bytes).digest("hex") !== delivery.receipt.sha256 ||
          bytes.byteLength !== delivery.sizeBytes) {
        return errorResult("delivered evidence does not match the digest bound to this decision; fail this item");
      }
      const acknowledged = await cpFetch(deps, "POST", `/api/sessions/${self}/delegated-image-review/acknowledge`,
        { receiptId: delivery.receipt.receiptId, sha256: delivery.receipt.sha256 });
      if (!acknowledged.ok) return errorResult(`evidence review could not be recorded: ${acknowledged.message}`);
      return {
        content: [
          { type: "text", text: JSON.stringify({ evidenceId: delivery.receipt.evidenceId, mimeType: delivery.mimeType, sizeBytes: delivery.sizeBytes }) },
          { type: "image", data: delivery.data, mimeType: delivery.mimeType },
        ],
      };
    },
  },
  {
    name: DELEGATED_IMAGE_REVIEW_TOOLS[1],
    description: "Submit your one verdict, after you have looked at every evidence image. List every evidence id once: \"pass\" with no defects, or \"fail\" with the defects you observed. Recommend \"approve\" only when every item passes, otherwise \"deny\". The server accepts it only if it recorded that you were shown every image.",
    inputSchema: {
      type: "object",
      properties: {
        recommendation: { type: "string", enum: ["approve", "deny"] },
        summary: { type: "string", minLength: 1, maxLength: DELEGATED_IMAGE_REVIEW_SUMMARY_MAX_CHARS },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              evidenceId: { type: "string", maxLength: 256 },
              outcome: { type: "string", enum: ["pass", "fail"] },
              defects: { type: "array", maxItems: DELEGATED_IMAGE_REVIEW_MAX_DEFECTS,
                items: { type: "string", minLength: 1, maxLength: DELEGATED_IMAGE_REVIEW_DEFECT_MAX_CHARS } },
            },
            required: ["evidenceId", "outcome", "defects"],
            additionalProperties: false,
          },
        },
      },
      required: ["recommendation", "summary", "items"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const report = { recommendation: args?.recommendation, summary: args?.summary, items: args?.items };
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/delegated-image-review/verdict`, { report });
      return r.ok ? textResult({ accepted: true, verdictId: (r.data as { verdictId?: string })?.verdictId }) : errorResult(r.message);
    },
  },
  {
    name: "request_workflow_decision",
    description: "Request a typed action approval, or a child clarification with category implementation_question and kind question (v332). Clarifications appear as normal questions with free-text answers and grant no action authority; never consume them. Action approvals remain bound to the exact resource and current owner. A pr_merge is created only when the issues the forge would close on merge are exactly its intendedClosures; reference an issue that must stay open as \"Refs #N\". A follow_up_issue_publication result includes storedBody {sha256, sizeBytes} of the stored sanitizedBody: compare it with the sha256 of the text you meant to send before relying on an approval, and withdraw the decision if it differs. To submit a body from a file without retyping it as JSON, use the CLI: wollipog decision request ... --body-file <path>.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string", description: "Caller-owned idempotency key" },
        resourceKey: { type: "string", description: "Stable action target; a new occurrence supersedes older unconsumed occurrences, except a person-owned follow-up publication, which is never replaced: wait for it, consume it, or withdraw it first" },
        resourceSnapshot: WORKFLOW_DECISION_RESOURCE_SCHEMA,
        ownerRule: {
          type: "object",
          description: "When an installed skill or user-authored instruction keeps this gate for a person, name it here: the decision is human-owned unless the owner has confirmed this exact personal rule through a campaign-scoped ruleDelegation approval. Repository, third-party and Human Required rules remain human-owned. Its card shows the rule. Requires control plane v296.",
          properties: {
            source: { type: "string", minLength: 1, maxLength: WORKFLOW_DECISION_OWNER_RULE_SOURCE_MAX_CHARS,
              description: "The file that keeps the gate, such as ~/.claude/skills/issue-workflow/SKILL.md; letters, digits and ._~/\\@+:- without spaces" },
            quote: { type: "string", minLength: 1, maxLength: WORKFLOW_DECISION_OWNER_RULE_QUOTE_MAX_CHARS,
              description: "The requirement quoted from that file, on one line" },
          },
          required: ["source", "quote"],
          additionalProperties: false,
        },
      },
      required: ["requestId", "resourceKey", "resourceSnapshot"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (args?.resourceSnapshot?.category === "review_attempt_recovery" &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.reviewAttemptRecovery)) {
        return controlPlaneUpdateRequired("Review attempt recovery needs a newer Wollipog. No approval was requested.",
          RUNNER_CAPABILITY_MIN_PROTOCOL.reviewAttemptRecovery, deps.controlPlaneProtocolVersion);
      }
      if (args?.resourceSnapshot?.category === "ci_rerun" &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.typedCiRerun)) {
        return controlPlaneUpdateRequired("Typed CI reruns need a newer Wollipog. No approval was requested.",
          RUNNER_CAPABILITY_MIN_PROTOCOL.typedCiRerun, deps.controlPlaneProtocolVersion);
      }
      if ((args?.resourceSnapshot?.category === "release_tag" || args?.resourceSnapshot?.category === "release_publish") &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.typedReleaseDecisions)) {
        return controlPlaneUpdateRequired("Typed release decisions need a newer Wollipog. No approval was requested.",
          RUNNER_CAPABILITY_MIN_PROTOCOL.typedReleaseDecisions, deps.controlPlaneProtocolVersion);
      }
      if (args?.resourceSnapshot?.category === "implementation_question" && args.resourceSnapshot.kind === "question" &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.childQuestions)) {
        return controlPlaneUpdateRequired("Child questions need a newer Wollipog. Update Wollipog; nothing was requested. Do not retry as an approval.",
          RUNNER_CAPABILITY_MIN_PROTOCOL.childQuestions, deps.controlPlaneProtocolVersion);
      }
      // A kind-less implementation_question is a legacy approval of one exact action (v439); a
      // choice between options is a question. A v439 control plane decides, because only it knows
      // whether this is an exact retry of a request it already stored. An older one would show a
      // choice as an approval card and refuse one action, so nothing is sent to it.
      if (args?.resourceSnapshot?.category === "implementation_question" && args.resourceSnapshot.kind === undefined &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals)) {
        const refusal = approvalChoiceRefusal(args.resourceSnapshot.options);
        if (refusal) return errorResult(refusal);
        return controlPlaneUpdateRequired("One-action approvals need a newer Wollipog. Update Wollipog, or ask with kind \"question\"; nothing was requested.",
          RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals, deps.controlPlaneProtocolVersion);
      }
      if (args?.ownerRule !== undefined) {
        const rule = normalizeWorkflowDecisionOwnerRule(args.ownerRule);
        if (!rule.ok) return errorResult(rule.message);
        const compatibilityError = await ownerRuleCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      if (args?.resourceSnapshot?.category === "pr_merge" && args.resourceSnapshot.intendedClosures !== undefined) {
        const compatibilityError = await intendedClosuresCompatibilityError(deps, args.resourceSnapshot.mergeMethod !== undefined);
        if (compatibilityError) return compatibilityError;
      }
      const evidenceCompatibilityError = await mergeReviewEvidenceCompatibilityError(args, deps);
      if (evidenceCompatibilityError) return evidenceCompatibilityError;
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/workflow-decisions`,
        { requestId: args?.requestId, resourceKey: args?.resourceKey, resourceSnapshot: args?.resourceSnapshot,
          ...(args?.ownerRule !== undefined ? { ownerRule: args.ownerRule } : {}) },
        // A merge is created only after the control plane reads the pull request through this runner.
        ["pr_merge", "follow_up_issue_publication"].includes(args?.resourceSnapshot?.category)
          ? Math.max(deps.requestTimeoutMs ?? CP_TIMEOUT_MS, MERGE_DECISION_TIMEOUT_MS) : undefined,
      );
      if (r.ok) return workflowDecisionResponse(r.data);
      return errorResult(typeof r.data?.publicationDraft === "string" ? `${r.message}\nDraft for handoff only\n${r.data.publicationDraft}` : r.message);
    },
  },
  {
    name: "get_workflow_decision",
    description: "Read the authoritative state of one exact workflow decision occurrence, including terminal states. Omit sessionId for self; an Orchestrator may pass an accessible descendant. A 404 never proves consumption. Descendant reads require control plane v214; older runners can use an updated CLI or the read-only HTTP endpoint where a session token is provisioned. Provider-isolated sessions hold only a relay key; upgrade the runner/CLI instead of seeking a bearer token.",
    inputSchema: {
      type: "object",
      properties: { occurrenceId: { type: "string" }, sessionId: { type: "string", minLength: 1, maxLength: 256 } },
      required: ["occurrenceId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
        return errorResult("occurrenceId and a session identity are required");
      }
      const target = args?.sessionId ?? deps.selfSessionId;
      if (typeof target !== "string" || !target) return errorResult("sessionId must be a nonempty string");
      if (target !== deps.selfSessionId) {
        const compatibilityError = await workflowDecisionInspectionCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      const r = await cpFetch(
        deps,
        "GET",
        `/api/sessions/${encodeURIComponent(target)}/workflow-decisions/${encodeURIComponent(args.occurrenceId)}`,
      );
      return r.ok ? workflowDecisionResponse(r.data) : errorResult(r.message);
    },
  },
  {
    name: "list_workflow_decisions",
    description: "List a session's nonterminal workflow decisions (pending and approved), including authority, resource key, category and timestamps. Omit sessionId for self; an Orchestrator may inspect an accessible descendant. Follow nextCursor until absent. Terminal decisions remain readable by exact occurrence. Requires control plane v214; older runners can use an updated CLI or GET /api/sessions/:id/workflow-decisions?limit=50&cursor=<occurrence> where a session token is provisioned. Provider-isolated sessions have only a relay key: upgrade the runner/CLI instead of seeking a bearer token. Older control planes support only list_descendant_requests for pending requests; absence never proves consumption.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 256 },
        cursor: { type: "string", minLength: 1, maxLength: 256 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("a session identity is required");
      const target = args?.sessionId ?? deps.selfSessionId;
      if (typeof target !== "string" || !target) return errorResult("sessionId must be a nonempty string");
      if (args?.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
        return errorResult("limit must be an integer from 1 to 100");
      }
      if (args?.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor || args.cursor.length > 256)) {
        return errorResult("cursor must be a nonempty occurrence id of at most 256 characters");
      }
      const compatibilityError = await workflowDecisionInspectionCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const query = new URLSearchParams();
      if (args?.cursor !== undefined) query.set("cursor", args.cursor);
      if (args?.limit !== undefined) query.set("limit", String(args.limit));
      const r = await cpFetch(deps, "GET",
        `/api/sessions/${encodeURIComponent(target)}/workflow-decisions${query.size ? `?${query}` : ""}`);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "consume_workflow_decision",
    description: "Immediately before the approved external action begins, consume its one-shot authorization using the exact current resource snapshot. PR merge approvals instead arm one canonical enqueue command pinned to the approved head (gh pr merge with --match-head-commit, after the runner reads again which issues GitHub would close: any the snapshot's intendedClosures does not list revoke the approval; for a GitLab merge request, one exact glab api call naming the host — a train merge is `glab api --method POST projects/<percent-encoded-project-path>/merge_trains/merge_requests/<iid> --hostname <host> -f sha=<approved-head> -F squash=<bool>` and a direct merge is `glab api --method PUT projects/<percent-encoded-project-path>/merge_requests/<iid>/merge --hostname <host> -f sha=<approved-head> -F squash=<bool> -F should_remove_source_branch=<bool>` — which the runner first checks against GitLab: a stale head, or a direct merge where the project runs merge trains, is refused, and, as on GitHub, a closure the snapshot's intendedClosures does not list revokes the approval; a refused enqueue names the approved command) and are consumed when its matching runner permission is delivered, or by reconcile_workflow_decision after the PR reads MERGED for Google Antigravity and for Claude Code without a permission receipt. Antigravity may use execute_workflow_decision to enqueue the armed GitHub merge through the runner. Revoked, changed, replayed, stale, or superseded grants fail closed.",
    inputSchema: {
      type: "object",
      properties: {
        occurrenceId: { type: "string" },
        resourceSnapshot: WORKFLOW_DECISION_RESOURCE_SCHEMA,
        action: {
          type: "object",
          properties: {
            kind: { const: "pr_merge_enqueue" },
            command: { type: "string", minLength: 1, maxLength: 2000 },
          },
          required: ["kind", "command"],
          additionalProperties: false,
        },
      },
      required: ["occurrenceId", "resourceSnapshot"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (args?.sessionId !== undefined) return errorResult("consume is self-scoped and does not accept sessionId");
      const evidenceCompatibilityError = await mergeReviewEvidenceCompatibilityError(args, deps);
      if (evidenceCompatibilityError) return evidenceCompatibilityError;
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
        return errorResult("occurrenceId and a session identity are required");
      }
      if (args?.resourceSnapshot?.category === "pr_merge") {
        if (args?.action?.kind !== "pr_merge_enqueue" || typeof args.action.command !== "string") {
          return errorResult("PR merge decisions require an exact pr_merge_enqueue action");
        }
        const compatibilityError = await workflowDecisionActionCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      // A merge is checked against its forge before it is armed (GitLab up to 50 seconds, #3602;
      // GitHub's closing references up to 45, #3713), so its consume must outlast that check;
      // otherwise the server could arm after the call gave up.
      const merge = args?.resourceSnapshot?.category === "pr_merge";
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/workflow-decisions/${encodeURIComponent(args.occurrenceId)}/consume`,
        { resourceSnapshot: args?.resourceSnapshot, ...(args?.action ? { action: args.action } : {}) },
        merge ? Math.max(deps.requestTimeoutMs ?? CP_TIMEOUT_MS, MERGE_DECISION_TIMEOUT_MS) : undefined,
      );
      if (!r.ok) return errorResult(r.message);
      // #4067: name the decision and the fallback up front, so a provider refusal is never a dead end.
      const fallback = (merge || args?.resourceSnapshot?.category === "merged_branch_deletion") &&
        !await forgeDecisionActionCompatibilityError(deps)
        ? forgeActionFallback(args.occurrenceId, r.data?.resourceDigest, merge ? "enqueue" : "deletion") : undefined;
      return textResult({ decision: r.data, ...(fallback ? { forgeActionFallback: fallback } : {}) });
    },
  },
  {
    name: "execute_workflow_decision",
    description: "Have Wollipog itself perform one approved forge action, bound to its exact snapshot, through this session's own forge login: a GitHub ci_rerun (v399, exact run or job, head and attempt; execute without consume), a GitHub release_tag or release_publish (v401, exact target and payload; execute without consume), an approved merged_branch_deletion that names pullRequest and headSha (deleted by compare-and-delete only while the remote tip is still the approved merged head and no open pull request targets the branch), a protocol-377 temporary deletion with merged:false and a matching server creation receipt (exact created tip, still default-contained, no open head or base PR), or an approved and already armed GitHub pr_merge (the canonical gh pr merge --squash --match-head-commit enqueue, never --delete-branch, after GitHub's closing references are re-read). Use it when your provider refuses the approved command, or instead of running it. For GitHub follow_up_issue_publication with authorityEvaluation.publicationRoute, use this tool exclusively with the approved account. Every approved GitLab follow_up_issue_publication requires this tool (target Location v436+ or one-time owner approval outside Full Control repositories through the requesting runner v444+, verified URL in decision.forgeAction.publishedIssueUrl). An approved follow_up_issue_publication in another of the campaign's repositories than the one you work in must use this instead of being consumed: a Location of that repository creates the issue with that runner's login, never yours, and decision.forgeAction names the issue and runner (v327). Pass occurrenceId and resourceDigest from get_workflow_decision. Read decision.forgeAction: a success consumes the approval once; a refusal that changed nothing leaves it approved for a retry; a stale snapshot (tip moved, dependent pull request opened, head or closures changed) revokes it and needs a new decision; an uncertain CI rerun, release write, or enqueue is never replayed (reconcile an enqueue once the PR reads MERGED), and after an uncertain publication another call only looks for the issue. Never retry a refused command through another shell, wrapper or permission change. Requires control plane and runner protocol v284.",
    inputSchema: {
      type: "object",
      properties: {
        occurrenceId: { type: "string", minLength: 1, maxLength: 256 },
        resourceDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
      required: ["occurrenceId", "resourceDigest"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
        return errorResult("occurrenceId and a session identity are required");
      }
      if (typeof args?.resourceDigest !== "string" || !/^[0-9a-f]{64}$/u.test(args.resourceDigest)) {
        return errorResult("resourceDigest must be the decision's 64-character hex digest");
      }
      const compatibilityError = await forgeDecisionActionCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/workflow-decisions/${encodeURIComponent(args.occurrenceId)}/execute`,
        { resourceDigest: args.resourceDigest },
        Math.max(deps.requestTimeoutMs ?? CP_TIMEOUT_MS, FORGE_DECISION_ACTION_TIMEOUT_MS),
      );
      return r.ok ? textResult({ decision: r.data, summary: forgeActionSummary(r.data) }) : errorResult(r.status === undefined || r.status >= 500
        ? `${r.message}. The action may already have been performed; read get_workflow_decision and the forge before trying again.`
        : r.message);
    },
  },
  {
    name: "reconcile_workflow_decision",
    description: "Record a completed PR merge without executing an enqueue. By default, Codex App Server needs the exact provider command receipt and the merged approved head. Claude Code, native Google Antigravity, and managed enqueues may use the forge proof alone. After a same-head re-enqueue, reconcile the latest armed occurrence that performed the enqueue. If the replacement was never armed, reconcile the original armed occurrence. When a person ran the enqueue, pass externalMerge: true (control plane v390) to record the forge-observed exact head merged after approval, without an admission or provider receipt. This never grants write authority.",
    inputSchema: {
      type: "object",
      properties: {
        occurrenceId: { type: "string" },
        resourceSnapshot: WORKFLOW_DECISION_RESOURCE_SCHEMA,
        externalMerge: { const: true, description: "Record a merge completed outside the session using read-only forge proof." },
      },
      required: ["occurrenceId", "resourceSnapshot"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (args?.sessionId !== undefined) return errorResult("reconcile is self-scoped and does not accept sessionId");
      const evidenceCompatibilityError = await mergeReviewEvidenceCompatibilityError(args, deps);
      if (evidenceCompatibilityError) return evidenceCompatibilityError;
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
        return errorResult("occurrenceId and a session identity are required");
      }
      if (args?.resourceSnapshot?.category !== "pr_merge") {
        return errorResult("only PR merge decisions support action reconciliation");
      }
      if (args.externalMerge !== undefined && args.externalMerge !== true) {
        return errorResult("externalMerge must be true when supplied");
      }
      const compatibilityError = await workflowDecisionReconciliationCompatibilityError(deps, args.externalMerge === true);
      if (compatibilityError) return compatibilityError;
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/workflow-decisions/${encodeURIComponent(args.occurrenceId)}/reconcile`,
        { resourceSnapshot: args.resourceSnapshot, ...(args.externalMerge === true ? { externalMerge: true } : {}) },
        Math.max(deps.requestTimeoutMs ?? CP_TIMEOUT_MS, MERGE_DECISION_TIMEOUT_MS),
      );
      return r.ok ? textResult({ decision: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "withdraw_workflow_decision",
    description: "Withdraw one pending or approved workflow decision that is no longer needed and was never consumed or armed, with a reason. It approves and consumes nothing: the occurrence ends revoked with withdrawal provenance naming you and the reason, can never be consumed afterwards, and no longer blocks verify_campaign_child. Omit sessionId to withdraw your own; an Orchestrator may pass its controlled child's sessionId to withdraw a decision it owns. Consumed decisions, an armed pr_merge (reconcile it after merge, or use retire_workflow_decision for an open, unqueued approved head), another session's decisions, a human-owned decision you did not request, and human-owned issue closure, follow-up admission and automation requests are refused. Only the requesting root may withdraw its own pending campaign_issue_scope before a person acts; older control planes may refuse this exception. Requires control plane v269.",
    inputSchema: {
      type: "object",
      properties: {
        occurrenceId: { type: "string" },
        reason: { type: "string", minLength: 1, maxLength: WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS },
        sessionId: { type: "string", minLength: 1, maxLength: 256 },
      },
      required: ["occurrenceId", "reason"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
        return errorResult("occurrenceId and a session identity are required");
      }
      if (typeof args?.reason !== "string" || !args.reason.trim() ||
          args.reason.length > WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS) {
        return errorResult("a bounded nonempty reason is required");
      }
      if (args?.sessionId !== undefined && (typeof args.sessionId !== "string" || !args.sessionId)) {
        return errorResult("sessionId must be a nonempty string");
      }
      const compatibilityError = await workflowDecisionWithdrawalCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/workflow-decisions/${encodeURIComponent(args.occurrenceId)}/withdraw`,
        { reason: args.reason, ...(args?.sessionId !== undefined ? { sessionId: args.sessionId } : {}) },
      );
      return r.ok ? textResult({ decision: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "retire_workflow_decision",
    description: "Retire an armed pr_merge after the server proves its approved head is open and outside the merge queue. Removes authority only; preserves admission and forge evidence for later merge reconciliation. Omit sessionId for self; the controlling Orchestrator may retire a decision it owns. Requires protocol v369.",
    inputSchema: {
      type: "object",
      properties: {
        occurrenceId: { type: "string" },
        reason: { type: "string", minLength: 1, maxLength: WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS },
        sessionId: { type: "string", minLength: 1, maxLength: 256 },
      },
      required: ["occurrenceId", "reason"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
        return errorResult("occurrenceId and a session identity are required");
      }
      if (typeof args?.reason !== "string" || !args.reason.trim() ||
          args.reason.length > WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS) {
        return errorResult("a bounded nonempty reason is required");
      }
      if (args?.sessionId !== undefined && (typeof args.sessionId !== "string" || !args.sessionId)) {
        return errorResult("sessionId must be a nonempty string");
      }
      const compatibilityError = await workflowDecisionRetirementCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/workflow-decisions/${encodeURIComponent(args.occurrenceId)}/retire`,
        { reason: args.reason, ...(args?.sessionId !== undefined ? { sessionId: args.sessionId } : {}) },
      );
      return r.ok ? textResult({ decision: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "request_owner_operation",
    description: "Full Control root only. With v445 and a configured runner target, submit plan mode inspect (1-10 fixed reads) or script (one exact, secret-free shell plan, include diff for file changes). Optionally name one direct child as delegate to share execution. Reconcile a runner target with plan {mode: inspect, uses: 1} and reconcile=true. With v440 and no plan, relay a child's numeric, operator-configured slot for one pinned SSH preflight, service install or application policy. Only the authenticated owner may approve. Use a new positive nonce per request. After approval call execute_workflow_decision with the exact occurrenceId and resourceDigest. If uncertain, wait one minute and request reconcile=true with a new nonce. Reconciliation runs no command. Never provide credentials or run the command yourself.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["slot", "nonce"],
      properties: {
        slot: { type: "integer", minimum: 1 }, nonce: { type: "integer", minimum: 1 }, reconcile: { type: "boolean", const: true },
        delegate: { type: "string" },
        plan: { type: "object", additionalProperties: false, required: ["mode"], properties: {
          mode: { type: "string", enum: ["inspect", "script"] }, uses: { type: "integer", minimum: 1, maximum: 10 },
          script: { type: "string", maxLength: 3000 }, sudo: { type: "boolean" }, diff: { type: "string", maxLength: 1200 },
          effects: { type: "string" }, risks: { type: "string" }, verification: { type: "string" }, rollback: { type: "string" },
        } },
      },
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || !deps.orchestrator || !args || Object.keys(args).some(k => !["slot", "nonce", "reconcile", "plan", "delegate"].includes(k)) ||
          ((args.plan !== undefined || args.delegate !== undefined) && !administrationPlan(args.plan)) ||
          ![args.slot, args.nonce].every(v => typeof v === "number" && Number.isSafeInteger(v) && v > 0) ||
          (args.reconcile !== undefined && args.reconcile !== true)) return errorResult("A root Orchestrator, slot and nonce are required.");
      const minimum = args.plan ? RUNNER_CAPABILITY_MIN_PROTOCOL.runnerAdministration : RUNNER_CAPABILITY_MIN_PROTOCOL.ownerOperations;
      if (!await controlPlaneSupports(deps, minimum)) {
        return controlPlaneUpdateRequired("Managed owner operations are unavailable. Nothing was requested.",
          minimum, deps.controlPlaneProtocolVersion);
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/owner-decisions`, args);
      return r.ok ? textResult({ decision: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "request_owner_decision",
    description: "Ask the session's human owner something only they can decide (available to root Orchestrators and standalone Normal sessions; campaign children remain routed through their Orchestrator). " +
      "Use kind \"question\" (an Owner Question) whenever the owner chooses between options, and for any design choice, clarification or preference: the owner sees it as a normal question, with your 0 to 12 suggested options (mark one with recommendedOptionId) plus a free-text answer, and can answer in their own words. It grants no action authority, cannot be consumed as an approval, and scope, boundary or policy changes never revoke it. " +
      "Use kind \"approval\" (the default, an Owner Approval) only for one exact action that has no dedicated typed category, answered Approve or Do Not Proceed: pass exactly one option, a short label naming that action; Wollipog adds Do Not Proceed. Two or more options are refused, because a choice is a question. For a gate that has a typed category (pr_merge, merged_branch_deletion, follow_up_issue_publication, ui_evidence_approval, or issue_closure) use the dedicated typed decision instead. " +
      "Put everything the owner needs in material, as Markdown: links, exact identifiers, and what each option or the approved action does. Only the owner can answer it, never an agent. A question's answer (the option chosen, their own words, or both) comes back as a Wollipog Owner Answer prompt; an approval's outcome (approved, or Do Not Proceed) as a Wollipog Workflow Decision prompt; get_workflow_decision reads either at any time. A newer request under the same resourceKey replaces an unanswered one; withdraw_workflow_decision withdraws it. ruleDelegation is valid only for Full Control campaign roots, and its options are set by the server. Requires control plane v281 (v303 for kind \"question\") for Full Control roots, v412 for standalone Normal sessions and Custom roots, and v439 for one-action approvals.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string", minLength: 1, maxLength: 256 },
        resourceKey: { type: "string", minLength: 1, maxLength: 512 },
        kind: { type: "string", enum: ["question", "approval"] },
        ruleDelegation: {
          type: "object",
          description: "Campaign-scoped Owner Approval of an exact general personal rule. The owner confirms authorship; the server supplies visible wording/options. Only ~/.claude/CLAUDE.md or ~/.codex/AGENTS.md, never repository rules, installed skills or Human Required rules. Requires control plane v364. Unknown peers refuse the field.",
          properties: {
            rule: { type: "object", properties: { source: { type: "string" }, quote: { type: "string" } }, required: ["source", "quote"], additionalProperties: false },
            categories: { type: "array", minItems: 1, maxItems: 4, uniqueItems: true, items: { type: "string", enum: ["pr_merge", "merged_branch_deletion", "follow_up_issue_publication", "ui_evidence_approval"] } },
          },
          required: ["rule", "categories"], additionalProperties: false,
        },
        question: { type: "string", minLength: 1, maxLength: OWNER_DECISION_LIMITS.question },
        options: {
          type: "array",
          minItems: OWNER_DECISION_LIMITS.minQuestionOptions,
          maxItems: OWNER_DECISION_LIMITS.maxOptions,
          items: {
            type: "object",
            properties: {
              optionId: { type: "string", minLength: 1, maxLength: 128 },
              label: { type: "string", minLength: 1, maxLength: 200 },
              description: { type: "string", minLength: 1, maxLength: 1000 },
            },
            required: ["optionId", "label"],
            additionalProperties: false,
          },
        },
        recommendedOptionId: { type: "string", minLength: 1, maxLength: 128 },
        material: { type: "string", minLength: 1, maxLength: OWNER_DECISION_LIMITS.material },
      },
      required: ["requestId", "resourceKey", "question", "options"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("a session identity is required");
      if (args?.sessionId !== undefined) return errorResult("an owner decision is self-scoped and does not accept sessionId");
      const { requestId, resourceKey, question, options, recommendedOptionId, material, kind, ruleDelegation } = args ?? {};
      if (kind !== undefined && kind !== "question" && kind !== "approval") return errorResult("kind must be question or approval");
      // An approval names one action, answered Approve or Do Not Proceed (v439); a choice is a
      // question (#4270). The server sets a personal-rule approval's own Delegate / Keep pair.
      const oneActionApproval = kind !== "question" && ruleDelegation === undefined;
      // A v439 control plane decides, because only it knows whether this is an exact retry of a
      // request it already stored. An older one would show a choice as an approval card and refuse
      // one action, so nothing is sent to it.
      const oneActionSupported = !oneActionApproval || await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals);
      const refusal = oneActionSupported ? null : approvalChoiceRefusal(options);
      if (refusal) return errorResult(refusal);
      const compatibilityError = await ownerDecisionCompatibilityError(deps, kind === "question", true);
      if (compatibilityError) return compatibilityError;
      if (!oneActionSupported) {
        return controlPlaneUpdateRequired("One-action Owner Approvals need a newer Wollipog. Update Wollipog, or ask with kind \"question\"; nothing reached the owner.",
          RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals, deps.controlPlaneProtocolVersion);
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/owner-decisions`, {
        requestId, resourceKey, question, options,
        ...(recommendedOptionId !== undefined ? { recommendedOptionId } : {}), ...(material !== undefined ? { material } : {}),
        ...(kind === "question" ? { kind } : {}),
        ...(ruleDelegation !== undefined ? { ruleDelegation } : {}),
      });
      return r.ok ? textResult({ decision: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "hand_workflow_decision_to_owner",
    description: "Full Control root Orchestrator only: give your campaign's owner one pending decision you own, such as a child's pr_merge when the owner kept risk consent for that merge, or your own issue closure when the owner kept closing the epic. Pass the child's sessionId for a child's decision; omit it for your own. This is one way: the decision becomes the owner's, you and every child are refused if you try to resolve it, and every later request for the same resource in the campaign (any key, any child, after a withdrawal) is the owner's too. A child keeps waiting on it; your own stops holding you. It never grants anything. Requires control plane v281.",
    inputSchema: {
      type: "object",
      properties: {
        occurrenceId: { type: "string", minLength: 1, maxLength: 256 },
        reason: { type: "string", minLength: 1, maxLength: WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS },
        sessionId: { type: "string", minLength: 1, maxLength: 256 },
      },
      required: ["occurrenceId", "reason"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.occurrenceId !== "string" || !args.occurrenceId) {
        return errorResult("occurrenceId and a session identity are required");
      }
      if (typeof args?.reason !== "string" || !args.reason.trim() || args.reason.length > WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS) {
        return errorResult("a bounded nonempty reason is required");
      }
      if (args?.sessionId !== undefined && (typeof args.sessionId !== "string" || !args.sessionId)) {
        return errorResult("sessionId must be a nonempty string");
      }
      const compatibilityError = await ownerDecisionCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/workflow-decisions/${encodeURIComponent(args.occurrenceId)}/hand-to-owner`,
        { reason: args.reason, ...(args?.sessionId !== undefined ? { sessionId: args.sessionId } : {}) },
      );
      return r.ok ? textResult({ decision: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "get_session_events",
    description: "Read a session's timeline events. Without `after`: the newest `limit` events (\"what just " +
      "happened?\"). With `after`: the first `limit` events whose seq is greater than `after`, oldest " +
      "first; pass the returned `lastSeq` as the next `after` to read every event exactly once, " +
      "while `hasMore` is true. `lastSeq` is the seq of the last returned event (or `after` when none). " +
      "`historyIncomplete` means the control plane has not yet loaded the whole log (for example, the runner is " +
      "offline); later events may exist, so retry later rather than treating the page as the end. Pass the " +
      "returned `eventEpoch` back with `after`: if the session's history was replaced, the call fails instead " +
      "of applying the old cursor to the new log.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        after: { type: "number", description: "Page forward from this seq (exclusive). Omit to read the newest events." },
        limit: { type: "number", minimum: 1, maximum: 100, description: "Max events, default 30" },
        eventEpoch: { type: "number", description: "The eventEpoch returned with the page that `after` came from" },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      if (args.eventEpoch !== undefined && (!Number.isSafeInteger(args.eventEpoch) || args.eventEpoch < 0)) {
        return errorResult("eventEpoch must be a non-negative integer");
      }
      const after = typeof args.after === "number" && Number.isFinite(args.after)
        ? Math.max(0, Math.floor(args.after))
        : undefined;
      const limit = Math.min(100, Math.max(1, typeof args.limit === "number" ? Math.floor(args.limit) : 30));
      const page = await readSessionEventPage(deps, args.sessionId, after, limit, args.eventEpoch);
      if (!page.ok) return errorResult(page.message);
      const last = page.events[page.events.length - 1];
      return textResult({
        lines: page.events.map(renderEventLine),
        lastSeq: typeof last?.seq === "number" ? last.seq : after ?? 0,
        ...(after !== undefined ? { hasMore: page.hasMore } : {}),
        ...(page.incomplete ? { historyIncomplete: true } : {}),
        eventEpoch: page.eventEpoch,
      });
    },
  },
  {
    name: "wait_session",
    description: "Wait until a session reaches one of the requested states, then return its metadata with outcome \"reached\". When timeoutMs (default 60000) elapses first, the result is not an error: it has outcome \"timeout\" and a compact status from the last read (id, status, attentionRevision, pendingRequestCount, lastActivityAt), or the full metadata when fullMetadata is true. Call again to keep waiting, or end your turn instead of polling a long wait. Unknown state names are refused at once; a missing session, a control-plane failure, or cancellation is an error.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        states: {
          type: "array",
          minItems: 1,
          items: { type: "string", enum: WAIT_SESSION_STATES },
        },
        timeoutMs: { type: "integer", minimum: 1, maximum: 3_600_000 },
        intervalMs: {
          type: "integer",
          minimum: 50,
          maximum: MAX_WAIT_SESSION_INTERVAL_MS,
          description: "Initial polling interval; successful nonterminal reads back off to 10 seconds.",
        },
        fullMetadata: { type: "boolean", description: "Return the full session metadata on a timeout instead of the compact status." },
      },
      required: ["sessionId", "states"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      if (!Array.isArray(args.states) || args.states.length === 0 ||
          args.states.some((state: unknown) => typeof state !== "string")) {
        return errorResult("states must be a non-empty array of session states");
      }
      const unknown = args.states.filter((state: string) => !Object.hasOwn(WAIT_SESSION_STATE_SET, state));
      if (unknown.length > 0) {
        return errorResult(`unknown session state${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}; ` +
          `valid states: ${WAIT_SESSION_STATES.join(", ")}`);
      }
      const wanted = new Set<string>(args.states);
      const timeoutMs = Math.min(3_600_000, Math.max(1, Number.isFinite(args.timeoutMs) ? Math.floor(args.timeoutMs) : 60_000));
      let intervalMs = Math.min(MAX_WAIT_SESSION_INTERVAL_MS,
        Math.max(50, Number.isFinite(args.intervalMs) ? Math.floor(args.intervalMs) : 500));
      const now = deps.now ?? Date.now;
      const deadline = now() + timeoutMs;
      // Polls back off to MAX_WAIT_SESSION_INTERVAL_MS, the interval progress is bounded by (#1280).
      const reporter = waitProgressReporter(deps, "wait_session",
        { kind: "session", sessionId: args.sessionId, states: [...wanted] }, timeoutMs, MAX_WAIT_SESSION_INTERVAL_MS);
      let session: Json;
      try {
        do {
          const r = await cpFetch(deps, "GET", `/api/sessions/${encodeURIComponent(args.sessionId)}`);
          if (!r.ok) return errorResult(r.message);
          if (deps.signal?.aborted) return errorResult("request cancelled");
          session = r.data?.session;
          if (typeof session?.status !== "string") {
            return errorResult(`control plane returned no session status for ${args.sessionId}`);
          }
          if (wanted.has(session.status)) {
            return textResult({ outcome: "reached", reached: session.status, session: mapSession(session) });
          }
          reporter.poll();
          const remaining = deadline - now();
          if (remaining <= 0) break;
          if (!await cancellableSleep(deps, Math.min(intervalMs, remaining))) {
            return errorResult("request cancelled");
          }
          intervalMs = nextWaitSessionIntervalMs(intervalMs);
        } while (now() <= deadline);
      } finally {
        await reporter.end();
      }
      // An elapsed timeout is the expected end of a bounded wait, not a failed call (#3269).
      return textResult({
        outcome: "timeout",
        waitingFor: [...wanted],
        session: args.fullMetadata === true ? mapSession(session) : compactWaitSessionStatus(session),
      });
    },
  },
  {
    name: "wait_pull_request",
    description: "Wait, without model turns, until a GitHub pull request's required checks pass or fail, GitHub marks its merge-queue entry UNMERGEABLE or it leaves the queue, it merges or closes, its head moves, or the timeout expires; then return one bounded summary (head SHA, each required check, merge-queue position and state, failed jobs with run links, merged). Outcome \"queue_ejected\" also covers an entry GitHub removed before this call started: when the pull request's latest merge-queue event removed its current head and it is still open, mergeQueueRemoval carries GitHub's reason (for example checks_timed_out, failed_checks, manual) and time. For GitHub, the runner retries transient errors within the caller's deadline. A timeout reports the last complete observation, if any, and whether the forge was degraded. Summaries include transientErrorCount. It never re-enqueues. Required checks come from the base branch's rules; one not reported yet is pending, never passing. Reads only, through this runner's gh login. A GitLab merge request (a merge request URL, or <gitlab-host>/group/project!iid) is read through this runner's glab login instead: it returns when its head pipeline (the merged-results pipeline where the project runs them) or its merge-train pipeline finishes, it leaves the train, merges, closes, or its head moves; only a successful pipeline passes, and a skipped or manual one returns \"checks_blocked\". Allow up to 20 extra seconds for GitLab reads when choosing a harness timeout and call again on outcome \"timeout\". Through this runner's wollipog MCP server, Claude Code and Codex allow one call 3 hours 1 minute, so any timeoutMs up to the maximum fits; on an older runner, Claude Code aborts a call that stays silent for 30 minutes.",
    inputSchema: {
      type: "object",
      properties: {
        pullRequest: {
          type: "string",
          description: "Pull request number (with repository), owner/name#number, a github.com pull request URL, a GitLab merge request URL, or <gitlab-host>/group/project!iid.",
        },
        repository: { type: "string", description: "GitHub owner/name, or a GitLab project with its host (<gitlab-host>/group/project); required with a bare number." },
        headSha: { type: "string", description: "The reviewed head; a different head returns outcome \"head_changed\"." },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: PULL_REQUEST_WAIT_MAX_TIMEOUT_MS,
          description: `Defaults to ${PULL_REQUEST_WAIT_DEFAULT_TIMEOUT_MS}.`,
        },
        intervalMs: {
          type: "integer",
          minimum: PULL_REQUEST_WAIT_MIN_INTERVAL_MS,
          maximum: PULL_REQUEST_WAIT_MAX_INTERVAL_MS,
          description: `GitHub polling interval; defaults to ${PULL_REQUEST_WAIT_DEFAULT_INTERVAL_MS}.`,
        },
        returnOnAnyFailure: { type: "boolean", description: "Also return when a check outside the required set fails on the head; a queued pull request still waits for GitHub's verdict on its entry." },
      },
      required: ["pullRequest"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      const ref = parsePullRequestRef(args?.pullRequest, args?.repository);
      if ("error" in ref) return errorResult(ref.error);
      if (args?.headSha !== undefined && typeof args.headSha !== "string") return errorResult("headSha must be a string");
      // The waiter's own clamps, so the reported deadline and progress bound match the call (#1280).
      const integer = (value: unknown, fallback: number, min: number, max: number) =>
        Math.min(max, Math.max(min, typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback));
      const gitlab = campaignRepositoryLocation(ref.repository)?.forge === "gitlab";
      const reporter = waitProgressReporter(deps, "wait_pull_request",
        { kind: "pull_request", repository: ref.repository, number: ref.number },
        integer(args?.timeoutMs, PULL_REQUEST_WAIT_DEFAULT_TIMEOUT_MS, 1, PULL_REQUEST_WAIT_MAX_TIMEOUT_MS) +
          (gitlab ? deps.pullRequestReadGraceMs ?? PULL_REQUEST_WAIT_READ_GRACE_MS : 0),
        integer(args?.intervalMs, PULL_REQUEST_WAIT_DEFAULT_INTERVAL_MS, PULL_REQUEST_WAIT_MIN_INTERVAL_MS,
          PULL_REQUEST_WAIT_MAX_INTERVAL_MS));
      const onObservation = () => reporter.poll();
      try {
        if (gitlab) {
          const waited = await waitForMergeRequest({
            ...ref,
            ...(typeof args?.headSha === "string" ? { headSha: args.headSha.trim().toLowerCase() } : {}),
            ...(Number.isFinite(args?.timeoutMs) ? { timeoutMs: args.timeoutMs } : {}),
            ...(Number.isFinite(args?.intervalMs) ? { intervalMs: args.intervalMs } : {}),
          }, {
            glab: deps.glab ?? contextGlabRunner({ kind: "native" }, process.cwd()),
            ...(deps.now ? { now: deps.now } : {}),
            ...(deps.sleep ? { sleep: deps.sleep } : {}),
            ...(deps.signal ? { signal: deps.signal } : {}),
            ...(deps.pullRequestReadGraceMs !== undefined ? { readGraceMs: deps.pullRequestReadGraceMs } : {}),
            onObservation,
          });
          return waited.ok ? textResult(waited.summary) : errorResult(waited.error);
        }
        const result = await waitForPullRequest({
          ...ref,
          ...(typeof args?.headSha === "string" ? { headSha: args.headSha.trim().toLowerCase() } : {}),
          ...(Number.isFinite(args?.timeoutMs) ? { timeoutMs: args.timeoutMs } : {}),
          ...(Number.isFinite(args?.intervalMs) ? { intervalMs: args.intervalMs } : {}),
          returnOnAnyFailure: args?.returnOnAnyFailure === true,
        }, {
          gh: deps.gh ?? contextGhRunner({ kind: "native" }, process.cwd()),
          ...(deps.now ? { now: deps.now } : {}),
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
          ...(deps.signal ? { signal: deps.signal } : {}),
          onObservation,
        });
        if (result.ok) return textResult(result.summary);
        if (result.timeout) return textResult(result.timeout);
        return result.transientErrorCount === undefined
          ? errorResult(result.error)
          : { ...textResult({ error: result.error, transientErrorCount: result.transientErrorCount }), isError: true };
      } finally {
        await reporter.end();
      }
    },
  },
  {
    name: "park_on_pull_request",
    description: "Register a server-kept wait on this session’s own GitHub pull request at an exact head, then end your turn (#4071, #4543). This works for required branch CI from any harness and for enqueued pull requests. The runner keeps watching the merge-queue entry through its read-only gh login with no model requests, and Wollipog prompts this session once, with the same bounded summary wait_pull_request returns, when the pull request merges, closes, its entry is marked unmergeable or leaves the queue, or its head moves; a pull request outside the queue waits for its required checks and wakes with checks_passed or checks_failed. Nonterminal queue stalls notify the supervising Orchestrator once per group, keeping the child parked. A watch without a successful observation for ten minutes is lost and wakes the child. The watch survives a runner restart, or the session is told it was lost. A supervising Orchestrator sees the watch and is not woken by this session's turn end, only by what it does after waking. Parking again replaces the previous watch. The wake grants nothing: re-enqueueing, merging and branch deletion keep their gates. A GitLab merge request, an older runner or an older control plane is refused: wait with wait_pull_request instead.",
    inputSchema: {
      type: "object",
      properties: {
        pullRequest: { type: "string", description: "Pull request number (with repository), owner/name#number, or a github.com pull request URL." },
        repository: { type: "string", description: "GitHub owner/name; required with a bare number." },
        headSha: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The exact head to watch; a different head wakes the session with head_changed." },
      },
      required: ["pullRequest", "headSha"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const ref = parsePullRequestRef(args?.pullRequest, args?.repository);
      if ("error" in ref) return errorResult(ref.error);
      if (campaignRepositoryLocation(ref.repository)?.forge === "gitlab") {
        return errorResult("a merge-queue watch supports GitHub pull requests only; wait with wait_pull_request instead");
      }
      const headSha = typeof args?.headSha === "string" ? args.headSha.trim().toLowerCase() : "";
      if (!/^[0-9a-f]{40}$/u.test(headSha)) return errorResult("headSha must be a full 40-character commit SHA");
      const incompatible = await pullRequestWatchCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/pull-request-watch`,
        { repository: ref.repository, number: ref.number, headSha });
      if (!r.ok) return errorResult(r.message);
      return textResult({ ...r.data, nextStep: "End your turn now with a short status. Wollipog prompts you once with the outcome." });
    },
  },
  {
    name: "request_review_session",
    description: "Start a review session for this session's own open pull request at its pushed head (#561). The reviewer is the other model family (Codex for a Claude Code session, Claude Code for a Codex session), launched by your runner as its own read-only session outside your sandbox, against the runner's checkout of exactly that head: it never touches your worktree and loads none of the repository's settings, hooks, skills or MCP servers. Push first: headSha must be the pull request's current head, and the pull request must be open, from this repository, on any of this session's own linked managed worktree branches (protocol 335+), without selecting it. A GitLab merge request works the same way (v244): repository is the project named by its host and full namespace, number is its IID, and the runner reads it with a trusted glab. The brief (intent, acceptance criteria, verification already run) is the reviewer's only context. A review session takes no session slot or child capacity; on protocol 335+ this session may have one active review per pull request, with different pull requests reviewed concurrently; older runners require selecting the worktree and serializing reviews. Reviews of a pull request form a run: the first round reviews it in full; later rounds review only the changes since the last valid round, with its open findings, unless fullReason asks for a full review; a rebased or force-pushed head starts a new epoch that reviews the range-diff. Each epoch allows 4 valid rounds and each round 2 counted attempts; an upvoted or unchanged head is refused. Returns reviewSessionId at once: you can watch it with get_session_events, and poll get_review_session until terminal is true. The runner and control plane check the report against the review contract (verdict); only a valid report's vote and findings count, and you still adjudicate every finding yourself. Campaign members request their own review sessions through this tool; the server reserves allowance before launch and records actual session usage against the campaign allowance.",
    inputSchema: { type: "object", properties: {
      mode: { type: "string", enum: ["contributor"], description: "Explicitly review a contributor PR in this registered base repository, including forks. Review only; grants no publication or merge authority. Requires contributor-review capability." },
      reviewer: { type: "object", properties: {
        harness: { type: "string", enum: ["codex", "claude-code"] },
        model: { type: "string", minLength: 1 }, effort: { type: "string", minLength: 1 },
      }, required: ["harness", "model", "effort"], additionalProperties: false },
      repository: { type: "string", description: "The pull request's GitHub repository, owner/name, or a GitLab merge request's project, <host>/group[/subgroup…]/project." },
      number: { type: "integer", minimum: 1 },
      headSha: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The pull request's current pushed head commit." },
      brief: { type: "string", minLength: 1, description: "Intent, acceptance criteria and the verification already run." },
      recoveryOccurrenceId: { type: "string", minLength: 1, description: "After two counted failures, use only the owner's approved review_attempt_recovery occurrence for this exact round and head. Stop if it fails." },
      fullReason: { type: "string", minLength: 1, maxLength: 500, description: "Why the whole pull request needs review again instead of the changes since the last valid round." },
    }, required: ["repository", "number", "headSha", "brief"], additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (args.recoveryOccurrenceId !== undefined &&
          !await controlPlaneSupports(deps, RUNNER_CAPABILITY_MIN_PROTOCOL.reviewAttemptRecovery)) {
        return controlPlaneUpdateRequired("Review attempt recovery needs a newer Wollipog. No review was requested.",
          RUNNER_CAPABILITY_MIN_PROTOCOL.reviewAttemptRecovery, deps.controlPlaneProtocolVersion);
      }
      const incompatible = await reviewSessionCompatibilityError(deps);
      if (incompatible) return incompatible;
      const { repository, number, ...rest } = args as Record<string, unknown>;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/review-sessions`,
        { pullRequest: { repository, number }, ...rest });
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "get_review_session",
    description: "Read one of this session's review sessions: state (requested, running, completed, failed, cancelled), reviewer, reason, its round (epoch, round, attempt, mode and the files in scope), and once it ends its verdict (valid, consumed, effectiveVote, failureClass, validationErrors), a valid report's findings, and the reviewer's structured output (up to 256 KiB). A snapshot preparation failure may include a sanitized stage, cause, retryable flag and correlation ID. stale is true once a newer review of the pull request covers another head.",
    inputSchema: { type: "object", properties: { reviewSessionId: { type: "string" } }, required: ["reviewSessionId"], additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.reviewSessionId !== "string") return errorResult("reviewSessionId and a session identity are required");
      const incompatible = await reviewSessionCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "GET",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/review-sessions/${encodeURIComponent(args.reviewSessionId)}`);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "list_review_sessions",
    description: "List this session's review sessions, newest first. Continue with nextAfterReviewSessionId.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 }, afterReviewSessionId: { type: "string" } }, additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      const incompatible = await reviewSessionCompatibilityError(deps);
      if (incompatible) return incompatible;
      const params = new URLSearchParams();
      for (const key of ["limit", "afterReviewSessionId"]) if (args?.[key] !== undefined) params.set(key, String(args[key]));
      const query = params.toString();
      const r = await cpFetch(deps, "GET", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/review-sessions${query ? `?${query}` : ""}`);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "cancel_review_session",
    description: "Cancel one of this session's unfinished review sessions. Its session is stopped and the review is reported as cancelled; poll get_review_session for the final state.",
    inputSchema: { type: "object", properties: { reviewSessionId: { type: "string" } }, required: ["reviewSessionId"], additionalProperties: false },
    handler: async (args, deps) => {
      if (!deps.selfSessionId || typeof args?.reviewSessionId !== "string") return errorResult("reviewSessionId and a session identity are required");
      const incompatible = await reviewSessionCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/review-sessions/${encodeURIComponent(args.reviewSessionId)}/cancel`, {});
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "list_governance_policies",
    description: "List stored and built-in governance policies with their exact scopes and conditions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, deps) => {
      const r = await cpFetch(deps, "GET", "/api/governance/policies");
      if (!r.ok) return errorResult(r.message);
      const policies = Array.isArray(r.data?.policies) ? r.data.policies : [];
      return textResult({
        policies: capArray(policies).map(mapGovernancePolicy),
        truncated: policies.length > MAX_ITEMS,
      });
    },
  },
  {
    name: "get_governance_policy",
    description: "Inspect one governance policy by its exact id.",
    inputSchema: {
      type: "object",
      properties: { policyId: { type: "string" } },
      required: ["policyId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.policyId !== "string" || !args.policyId) return errorResult("policyId is required");
      const r = await cpFetch(deps, "GET", "/api/governance/policies");
      if (!r.ok) return errorResult(r.message);
      const policies = Array.isArray(r.data?.policies) ? r.data.policies : [];
      const policy = policies.find((candidate: Json) => candidate?.policyId === args.policyId);
      if (!policy) return errorResult(`governance policy '${args.policyId}' was not found`);
      return textResult({ policy: mapGovernancePolicy(policy) });
    },
  },
  /* ---------------- MUTATIONS (each call parks on a human card) ----------- */
  {
    name: "upsert_governance_policy",
    description: "Create or replace one validated non-built-in governance policy. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: GOVERNANCE_POLICY_PROPERTIES,
      required: ["policyId", "name", "effect", "priority", "enabled", "scope"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.policyId !== "string" || !args.policyId) return errorResult("policyId is required");
      const body: Json = {};
      for (const key of ["policyId", "name", "effect", "priority", "enabled", "scope", "conditions", "askTimeout"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      const r = await cpFetch(deps, "PUT", `/api/governance/policies/${encodeURIComponent(args.policyId)}`, body);
      if (!r.ok) return errorResult(r.message);
      return textResult({ policy: mapGovernancePolicy(r.data) });
    },
  },
  {
    name: "delete_governance_policy",
    description: "Delete one exact non-built-in governance policy. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: { policyId: { type: "string" } },
      required: ["policyId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.policyId !== "string" || !args.policyId) return errorResult("policyId is required");
      const r = await cpFetch(deps, "DELETE", `/api/governance/policies/${encodeURIComponent(args.policyId)}`);
      if (!r.ok) return errorResult(r.message);
      return textResult({ deleted: true, policyId: args.policyId });
    },
  },
  {
    name: "attach_session_artifact",
    description: "Attach an image or short video file from disk to your own session. The runner uploads it directly, so its bytes never enter your context. Returns only metadata. Images (PNG, JPEG, GIF, WebP) are limited to 8 MiB; MP4 and WebM videos to 32 MiB. Cite artifactId, mediaType, and sha256 in UI evidence. Video normally routes to a human; only an operator-enabled validation campaign may delegate bounded short-video frames. Never base64 media into a tool argument. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path of a regular image or video file on the runner host" },
        name: { type: "string", description: "Display name; defaults to the file name" },
        sessionId: { type: "string", description: "Only for a paired-device caller. A session credential always attaches to its own session." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.path !== "string" || !args.path) return errorResult("path is required");
      if (args.name !== undefined && (typeof args.name !== "string" || !args.name.trim())) {
        return errorResult("name must be a non-empty string");
      }
      const sessionId = typeof args?.sessionId === "string" && args.sessionId ? args.sessionId : deps.selfSessionId;
      if (!sessionId) return errorResult("sessionId is required");
      // The control plane enforces this too; refusing here keeps a session credential from reading
      // and uploading a file for a request that can only be rejected.
      if (deps.actorHeader !== null && deps.selfSessionId && sessionId !== deps.selfSessionId) {
        return errorResult("refusing: a session credential may attach artifacts only to its own session");
      }
      const incompatible = await sessionArtifactFileAttachCompatibilityError(deps);
      if (incompatible) return incompatible;
      const file = await readMediaFileForAttach(args.path);
      if (!file.ok) return errorResult(file.error);
      if (file.kind === "video") {
        const videoIncompatible = await sessionArtifactFileAttachCompatibilityError(deps, true);
        if (videoIncompatible) return videoIncompatible;
      }
      const r = await cpFetch(
        deps,
        "POST",
        `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${file.kind === "video" ? "videos" : "screenshots"}`,
        {
          name: typeof args.name === "string" ? args.name.trim() : basename(args.path),
          mimeType: file.mediaType,
          data: file.bytes.toString("base64"),
        },
        deps.requestTimeoutMs ?? ARTIFACT_UPLOAD_TIMEOUT_MS,
      );
      // Reattaching the same file is idempotent. Explain what a retry does alongside any
      // instruction from cpFetch to inspect the current state before retrying.
      const unknownOutcome = (detail: string) => errorResult(
        `${detail}. The upload's outcome is unknown. If you attach the same file again, a previous upload is returned without creating a duplicate.`,
      );
      // A transport failure can happen after the control plane stored the artifact.
      if (!r.ok) return r.status === undefined ? unknownOutcome(r.message) : errorResult(r.message);
      // A readable success response can still omit the artifact receipt.
      if (typeof r.data?.artifactId !== "string" || typeof r.data?.sha256 !== "string" ||
          typeof r.data?.sizeBytes !== "number") {
        return unknownOutcome("the control plane accepted the upload but its answer did not arrive intact");
      }
      // The digest an agent cites must be the digest of what was stored. If the control plane's
      // differs from the file's, the upload was altered in transit; say so instead of returning an
      // id that would later fail review as a digest mismatch.
      if (r.data?.sha256 !== file.sha256 || r.data?.sizeBytes !== file.sizeBytes) {
        return errorResult("the control plane stored different bytes than the file holds; do not cite this artifact");
      }
      return textResult({
        artifact: {
          artifactId: r.data.artifactId,
          sessionId: r.data.sessionId,
          kind: r.data.kind,
          name: r.data.name,
          mediaType: r.data.mimeType,
          sizeBytes: r.data.sizeBytes,
          sha256: r.data.sha256,
        },
      });
    },
  },
  {
    name: "create_worktree",
    description: "Create and select a session worktree at an exact branch and optional base ref. Under platform isolation the result reports whether the live provider process can already write and commit there; when it cannot, follow the result's nextStep. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Defaults to the calling session" },
        branch: { type: "string" },
        baseRef: { type: "string", description: "Defaults to the fetched remote default branch" },
      },
      required: ["branch"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.branch !== "string" || !args.branch) return errorResult("branch is required");
      const sessionId = worktreeTarget(args, deps);
      if (typeof sessionId !== "string") return sessionId;
      // Additive opt-in: old control planes ignore this field and preserve their synchronous path;
      // v113 control planes acknowledge and let this client poll without one absolute HTTP wait.
      const body: Json = { branch: args.branch, progress: true };
      if (typeof args.baseRef === "string") body.baseRef = args.baseRef;
      const path = `/api/sessions/${encodeURIComponent(sessionId)}/worktrees`;
      let acknowledgedId: string | undefined;
      const unknown = (detail: string) => errorResult(JSON.stringify({
        outcome: "unknown",
        error: `Worktree creation outcome unknown. ${detail} Check the target session's worktrees in Wollipog ` +
          "or run git worktree list in its repository before retrying.",
      }));
      for (;;) {
        const result = await cpFetch(deps, "POST", path, body, SESSION_WORKTREE_CREATE_CLIENT_TIMEOUT_MS);
        const operation = result.data?.operation;
        if (!result.ok) {
          // An unsent poll (for example, a FIFO that never opened) says nothing about the
          // acknowledged create. Only a correlated terminal failure can settle it.
          const correlatedFailure = operation?.status === "failed" && operation.id === acknowledgedId;
          const uncertain = !result.notSent && (result.status === undefined || result.status >= 500);
          // Older control planes also returned 409 for an unconfirmed runner reply.
          const legacyUnconfirmed = result.status === 409 && operation?.status === "failed" && [
            "runner did not respond in time",
            "runner disconnected before the request completed (it may or may not have run)",
            "unexpected runner reply",
            "mismatched runner worktree reply",
          ].includes(operation.error);
          return uncertain || legacyUnconfirmed || (acknowledgedId && !correlatedFailure)
            ? unknown(result.message)
            : errorResult(result.message);
        }
        if (acknowledgedId && operation?.id !== acknowledgedId) {
          return unknown("The control plane did not return the acknowledged operation.");
        }
        if (operation?.status === "failed") {
          return errorResult(operation.error ?? "worktree operation failed");
        }
        if (operation?.status !== "in_progress" || typeof operation.id !== "string") {
          return result.data?.worktree?.branch === args.branch && typeof result.data.worktree.path === "string"
            ? textResult(mapWorktreeResult(result.data))
            : unknown("The control plane did not return a worktree result.");
        }
        acknowledgedId = operation.id;
        if (!await cancellableSleep(deps, 1_000)) {
          return unknown("Request cancelled after the control plane acknowledged the worktree operation. It may still complete.");
        }
        // Repeating the exact coordinates joins the existing progress-aware operation. A legacy
        // synchronous response already carries the full result, so it never enters this loop.
      }
    },
  },
  {
    name: "attach_worktree",
    description: "Attach and select an existing worktree for a session. The path may live anywhere, including beside the checkout at ../<repo>-worktrees/<slug>, as long as the session repository registers it in `git worktree list`. Under platform isolation the result reports whether a live provider process can already write there, or whether that takes effect at the session's next launch; when it cannot, follow the result's nextStep. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Defaults to the calling session" },
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.path !== "string" || !args.path) return errorResult("path is required");
      const sessionId = worktreeTarget(args, deps);
      if (typeof sessionId !== "string") return sessionId;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/worktrees/attach`, { path: args.path });
      if (!r.ok) return errorResult(r.message);
      return textResult(mapWorktreeResult(r.data));
    },
  },
  {
    name: "select_worktree",
    description: "Select one of a session's attached worktrees for future turns. Under platform isolation the result reports whether the live provider process can already write and commit there; when it cannot, follow the result's nextStep. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Defaults to the calling session" },
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.path !== "string" || !args.path) return errorResult("path is required");
      const sessionId = worktreeTarget(args, deps);
      if (typeof sessionId !== "string") return sessionId;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/worktrees/select`, { path: args.path });
      if (!r.ok) return errorResult(r.message);
      return textResult(mapWorktreeResult(r.data));
    },
  },
  {
    name: "create_temporary_branch",
    description: "Create a new temporary remote branch at a commit already contained in the default branch. Uses your campaign repository and refuses an existing ref. Returns a server-recorded creation receipt bound to your campaign and session, required for typed temporary branch deletion. Reuse requestId only with identical coordinates; uncertain creation is never replayed or claimed as owned. Historical or shell-created branches retain person-owned deletion.",
    inputSchema: {
      type: "object", properties: { requestId: { type: "string", maxLength: 128 }, branch: { type: "string" },
        headSha: { type: "string", pattern: "^[0-9a-f]{40}$" } },
      required: ["requestId", "branch", "headSha"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!args || typeof args.requestId !== "string" || typeof args.branch !== "string" || typeof args.headSha !== "string" ||
          Object.keys(args).some((key) => !["requestId", "branch", "headSha"].includes(key))) return errorResult("requestId, branch and headSha are required; creation acts only on your own campaign session");
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/temporary-branches`, args,
        TEMPORARY_BRANCH_CREATION_RPC_TIMEOUT_MS + 15_000);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "discard_worktree",
    description: "Permanently retire a runner-owned worktree and branch only when they are clean and fully pushed. Always use this instead of `git worktree remove` for a session-linked path: when a provider still owns the path, it durably defers retirement until provider exit, then applies the managed safety checks and clears the selection and inventory together. A `deferred` retirement needs no follow-up — it replays on its own; a runner too old to record one answers with an explicit refusal that names the recovery step instead. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Defaults to the calling session" },
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.path !== "string" || !args.path) return errorResult("path is required");
      const sessionId = worktreeTarget(args, deps);
      if (typeof sessionId !== "string") return sessionId;
      const compatibilityError = await worktreeRetirementCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/worktrees/discard`, { path: args.path });
      if (!r.ok) return errorResult(r.message);
      return textResult(mapWorktreeResult(r.data));
    },
  },
  {
    name: "delete_worktree_refs",
    description: "Ask the runner to delete refs this session owns but cannot delete from inside its sandbox. In an isolated session Git cannot take packed-refs.lock in the shared Git directory, so a rebase or cherry-pick prints that lock error and leaves CHERRY_PICK_HEAD or AUTO_MERGE behind, and git cherry-pick --quit, git branch -d and git update-ref -d fail. The runner deletes, outside the sandbox and in one all-or-nothing transaction: this worktree's CHERRY_PICK_HEAD, REVERT_HEAD and AUTO_MERGE (as git cherry-pick --quit would, refused while a rebase or merge is in progress; run git cherry-pick --quit first if a cherry-pick sequence is still recorded), refs/heads/<branch> for a branch recorded for this session's worktrees that no worktree has checked out, and refs/remotes/<remote>/<branch> for such a branch. Nothing else, and only for this session. Give each ref with the full object id it holds now (git rev-parse <ref>); a changed value deletes nothing. Refs already gone are reported as absent, so repeating a call is safe. Only Linux runners with bubblewrap support it; other runners refuse.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "One of this session's worktrees; defaults to the selected one" },
        refs: {
          type: "array",
          minItems: 1,
          maxItems: MAX_SESSION_WORKTREE_REF_DELETIONS,
          items: {
            type: "object",
            properties: {
              ref: { type: "string", description: "CHERRY_PICK_HEAD, REVERT_HEAD, AUTO_MERGE, refs/heads/<branch> or refs/remotes/<remote>/<branch>" },
              oldOid: { type: "string", pattern: "^([0-9a-f]{40}|[0-9a-f]{64})$", description: "The full object id the ref holds now" },
            },
            required: ["ref", "oldOid"],
            additionalProperties: false,
          },
        },
      },
      required: ["refs"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.selfSessionId) return errorResult("this tool requires a session identity");
      if (!Array.isArray(args?.refs) || args.refs.length === 0) return errorResult("refs is required");
      if (args.path !== undefined && (typeof args.path !== "string" || !args.path)) return errorResult("path must be a non-empty string");
      const compatibilityError = await worktreeRefDeletionCompatibilityError(deps);
      if (compatibilityError) return compatibilityError;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(deps.selfSessionId)}/worktrees/delete-refs`,
        { ...(typeof args.path === "string" ? { path: args.path } : {}), refs: args.refs });
      if (!r.ok) return errorResult(r.message);
      return textResult(r.data?.refDeletion ?? r.data);
    },
  },
  {
    name: "create_session",
    description:
      "Start a child session with an optional model and reasoning effort applied before its initial task. An Orchestrator passes campaignWorkItemId to record the child's attempt on that campaign work item before the task is delivered; if the attempt cannot be recorded, no child is created. Unsupported model/effort pairs fail before launch; omitting effort preserves saved/default resolution. Permission modes differ per agent installation: read get_agent_capabilities permissionModes.selectable before passing permissionMode, or omit it for the installation's default. It gets its own worktree unless you pass useWorktree: false, so its branch, diff, checkpoints, review, and PR state are visible. Omitted cost and tool-call limits remain unlimited unless Project defaults, a finite parent ceiling, or governance policy supplies them; explicit 0 opts out when the parent is unbounded. The result reports the effective model, effort, and each guardrail as a value or null (none). A pending human approval returns after about 45 seconds, stating how long the control plane keeps it pending between calls; repeat the identical call promptly, without ending your turn, to keep waiting. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: {
        runnerId: { type: "string" },
        agentId: { type: "string" },
        prompt: { type: "string", description: "Initial task for the agent" },
        workspaceId: { type: "string" },
        workspacePath: { type: "string", description: "Ad-hoc absolute directory instead of workspaceId" },
        title: { type: "string" },
        useWorktree: { type: "boolean", description: "Defaults to true; pass false to run the child in place in the workspace directory" },
        model: { type: "string" },
        effort: { type: "string", minLength: 1, description: "Reasoning effort supported by the selected model and agent installation" },
        permissionMode: {
          type: "string",
          enum: [...WORKER_PERMISSION_MODES],
          description: "One of this installation's modes from get_agent_capabilities permissionModes.selectable; omit for the default",
        },
        costBudgetUsd: { type: "number" },
        maxToolCalls: { type: "number" },
        maxChildSessions: { type: "integer", minimum: 0, maximum: 64 },
        campaignWorkItemId: { type: "string", minLength: 1, maxLength: 256, description: "Campaign work item (cwi_…) the child works on; same assignment rules as assign_campaign_work_item" },
        providerAccountId: { type: "string", minLength: 1, maxLength: 128, description: "An accountRef from get_provider_account_selection whose canName is true. Overrides the Machine's account policy for this session; omit it to let the policy choose" },
      },
      required: ["runnerId", "agentId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.runnerId !== "string" || typeof args?.agentId !== "string") {
        return errorResult("runnerId and agentId are required");
      }
      if (!args.workspaceId && !args.workspacePath) {
        return errorResult("workspaceId or workspacePath is required — pick one from list_runners");
      }
      if (args.effort !== undefined && (typeof args.effort !== "string" || !args.effort.trim())) {
        return errorResult("effort must be a non-empty reasoning effort supported by the selected model and agent installation");
      }
      if (args.permissionMode !== undefined && !WORKER_PERMISSION_MODES.includes(args.permissionMode)) {
        return errorResult(
          `permissionMode must be one of ${WORKER_PERMISSION_MODES.join(", ")} — bypassPermissions is never allowed. ` +
            "get_agent_capabilities permissionModes.selectable lists the modes this installation accepts.",
        );
      }
      if (args.campaignWorkItemId !== undefined &&
          (typeof args.campaignWorkItemId !== "string" || !args.campaignWorkItemId.trim())) {
        return errorResult("campaignWorkItemId must be a non-empty campaign work item ID");
      }
      if (args.providerAccountId !== undefined && (typeof args.providerAccountId !== "string" || !args.providerAccountId.trim())) {
        return errorResult("providerAccountId must be an accountRef from get_provider_account_selection");
      }
      if (typeof args.effort === "string") {
        const compatibilityError = await explicitEffortCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      if (typeof args.providerAccountId === "string") {
        const compatibilityError = await providerAccountChoiceCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      if (typeof args.campaignWorkItemId === "string") {
        const compatibilityError = await campaignWorkItemAtCreationCompatibilityError(deps);
        if (compatibilityError) return compatibilityError;
      }
      const config: Json = {};
      if (typeof args.model === "string") config.model = args.model;
      if (typeof args.effort === "string") config.effort = args.effort;
      if (typeof args.permissionMode === "string") config.permissionMode = args.permissionMode;
      if (typeof args.costBudgetUsd === "number") config.costBudgetUsd = args.costBudgetUsd;
      if (typeof args.maxToolCalls === "number") config.maxToolCalls = args.maxToolCalls;
      if (typeof args.maxChildSessions === "number") config.maxChildSessions = args.maxChildSessions;
      const body: Json = { runnerId: args.runnerId, agentId: args.agentId };
      if (typeof args.workspaceId === "string") body.workspaceId = args.workspaceId;
      if (typeof args.workspacePath === "string") body.workspacePath = args.workspacePath;
      if (typeof args.title === "string") body.title = args.title;
      if (typeof args.prompt === "string") body.prompt = args.prompt;
      if (typeof args.campaignWorkItemId === "string") body.campaignWorkItemId = args.campaignWorkItemId;
      if (typeof args.providerAccountId === "string") body.providerAccountId = args.providerAccountId;
      // A child that starts in the primary checkout has no branch, so diff, checkpoint, review,
      // and PR surfaces are blind to it. An agent asks for a worktree by default; only an explicit
      // `useWorktree: false` keeps the in-place behavior. Human/UI-created sessions are unaffected
      // — they post their own explicit value to the same route.
      body.useWorktree = args.useWorktree !== false;
      if (Object.keys(config).length) body.config = config;

      const created = await createWithSpawnApproval(deps, "the same create_session call (or `wollipog session create` command)", "/api/sessions", body);
      if (!created.ok) return errorResult(created.message);
      const view = created.data;
      return textResult({
        session: {
          ...mapSession(view),
          ...sessionLaunchChoices(view),
          ...(view?.providerAccountSelection?.modelCompatibility === "unknown"
            ? { modelCompatibility: "unknown", modelNote: PROVIDER_ACCOUNT_MODEL_UNKNOWN_SENTENCE } : {}),
        },
      });
    },
  },
  {
    name: "prompt_session",
    description: "Send a message/task to a descendant session. The result reports immediate, queued, or steered delivery and includes steering attempts. For uncertain delivery, read the exact submission with get_steering_attempt or list_steering_attempts, then use resolve_steering_attempt instead of sending the prompt again. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, text: { type: "string" } },
      required: ["sessionId", "text"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || typeof args?.text !== "string" || !args.text.trim()) {
        return errorResult("sessionId and a non-empty text are required");
      }
      if (args.sessionId === deps.selfSessionId) {
        return errorResult("refusing: that is my own session (an agent cannot prompt itself)");
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/prompt`, {
        text: args.text,
      });
      if (!r.ok) return errorResult(r.message);
      return textResult({ session: mapSession(r.data), delivery: promptDelivery(r.data),
        ...(Array.isArray(r.data?.steeringAttempts) ? { steeringAttempts: r.data.steeringAttempts } : {}),
      });
    },
  },
  {
    name: "list_steering_attempts",
    description: "List a descendant's bounded steering receipts, with unresolved attempts first. Pending and uncertain states may already have reached the provider: inspect before resolving or resending. Uses the same descendant permission scope as prompt_session.",
    inputSchema: {
      type: "object", properties: { sessionId: { type: "string" } },
      required: ["sessionId"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId.trim()) return errorResult("sessionId is required");
      if (args.sessionId === deps.selfSessionId) return errorResult("refusing: that is my own session");
      const r = await cpFetch(deps, "GET", `/api/sessions/${encodeURIComponent(args.sessionId)}/steering`);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "get_steering_attempt",
    description: "Read one exact steering submission of a descendant, including its durable resolution state. Reconcile this submission after an uncertain resolve before retrying the same action. Uses the same descendant permission scope as prompt_session.",
    inputSchema: {
      type: "object", properties: { sessionId: { type: "string" }, submissionId: { type: "string" } },
      required: ["sessionId", "submissionId"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId.trim() ||
          typeof args?.submissionId !== "string" || !args.submissionId.trim() || args.submissionId.length > 256) {
        return errorResult("sessionId and an exact submissionId are required");
      }
      if (args.sessionId === deps.selfSessionId) return errorResult("refusing: that is my own session");
      const r = await cpFetch(deps, "GET", `/api/sessions/${encodeURIComponent(args.sessionId)}/steering/${encodeURIComponent(args.submissionId)}`);
      return r.ok ? textResult(r.data) : errorResult(r.message);
    },
  },
  {
    name: "resolve_steering_attempt",
    description: "Resolve one exact descendant steering submission with queue_again or dismiss using the dashboard's durable recovery path. Queue Again may duplicate a provider write whose acknowledgment was lost; choose after inspecting the attempt and session events. A pending resolution is not confirmed: get_steering_attempt before retrying the identical action. Repeated identical resolutions do not queue twice. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object", properties: { sessionId: { type: "string" }, submissionId: { type: "string" },
        action: { type: "string", enum: ["queue_again", "dismiss"] } },
      required: ["sessionId", "submissionId", "action"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId.trim() ||
          typeof args?.submissionId !== "string" || !args.submissionId.trim() || args.submissionId.length > 256) {
        return errorResult("sessionId and an exact submissionId are required");
      }
      if (args.action !== "queue_again" && args.action !== "dismiss") return errorResult("action must be queue_again or dismiss");
      if (args.sessionId === deps.selfSessionId) return errorResult("refusing: that is my own session");
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/steering/${encodeURIComponent(args.submissionId)}/resolve`, { action: args.action });
      return r.ok ? textResult({ attempt: r.data }) : errorResult(r.message);
    },
  },
  {
    name: "handoff_session_result",
    description: "Hand off one exact descendant result revision for human review. Only its controlling Orchestrator may hand it off. This changes follow-up presentation, never approval or execution authority; a newer result requires a new handoff.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, revision: { type: "string" } },
      required: ["sessionId", "revision"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || typeof args?.revision !== "string" || !args.revision) {
        return errorResult("sessionId and an exact result revision are required");
      }
      if (args.sessionId === deps.selfSessionId) return errorResult("refusing: that is my own session");
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/result/handoff`, {
        revision: args.revision,
      });
      return r.ok ? textResult({ handedOff: r.data?.handedOff, session: mapSession(r.data?.session) }) : errorResult(r.message);
    },
  },
  {
    name: "stop_session",
    description: "Stop a descendant session's agent process or the reviewer process for your own terminal review. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      required: ["sessionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      if (args.sessionId === deps.selfSessionId) {
        return errorResult("refusing: that is my own session (an agent cannot stop itself)");
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/stop`);
      if (!r.ok) return errorResult(r.message);
      return textResult({ session: mapSession(r.data) });
    },
  },
  {
    name: "stop_background_job",
    description: "Stop one unfinished managed background job of a descendant session by its job id (get_session lists them as unfinishedBackgroundJobs), for example a monitor that never fires and keeps a finished sibling's result or a queued worktree or account handoff waiting. Only that job ends: it is recorded as killed with you as the actor, the session's conversation and other jobs keep running, and whatever waited only on it proceeds. Only the session's controlling Orchestrator and its owner may use it; a job that already ended is reported without change. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, jobId: { type: "string" } },
      required: ["sessionId", "jobId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId || typeof args?.jobId !== "string" || !args.jobId) {
        return errorResult("sessionId and jobId are required");
      }
      if (args.sessionId === deps.selfSessionId) {
        return errorResult("refusing: that is my own session (stop your own background task with your task-stop tool)");
      }
      const incompatible = await backgroundJobStopCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST",
        `/api/sessions/${encodeURIComponent(args.sessionId)}/background-jobs/${encodeURIComponent(args.jobId)}/stop`);
      if (!r.ok) return errorResult(r.message);
      return textResult({
        sessionId: r.data?.sessionId,
        jobId: r.data?.jobId,
        outcome: r.data?.outcome,
        terminalStatus: r.data?.terminalStatus,
      });
    },
  },
  {
    name: "release_queue_hold",
    description: "Release a descendant session's current worktree or provider-account handoff hold now, instead of waiting for its deadline (the hold's endsAt) or for its background work to finish. Wollipog ends every unfinished background job of the session, records each as killed with you as the actor, and then runs the handoff and the queued prompts in order; the session's conversation keeps running, and a finished job's result from the same turn is still delivered. Take holdId from the hold get_session reports (its holds entry or queueHold); a hold that cleared or changed since you read it is refused without ending anything. To end only one job, use stop_background_job instead. Only the session's controlling Orchestrator and its owner may use it. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, holdId: { type: "string" } },
      required: ["sessionId", "holdId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId || typeof args?.holdId !== "string" || !args.holdId) {
        return errorResult("sessionId and holdId are required");
      }
      if (args.sessionId === deps.selfSessionId) {
        return errorResult("refusing: that is my own session (an agent cannot release its own queue hold)");
      }
      const incompatible = await queueHoldReleaseCompatibilityError(deps);
      if (incompatible) return incompatible;
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/queue-hold/release`,
        { holdId: args.holdId });
      if (!r.ok) return errorResult(r.message);
      return textResult({
        sessionId: r.data?.sessionId,
        holdId: r.data?.holdId,
        outcome: r.data?.outcome,
        jobIds: Array.isArray(r.data?.jobIds) ? r.data.jobIds : [],
      });
    },
  },
  {
    name: "restart_session",
    description: "Restart a stopped descendant session, subject to its parent's available live-child slots. The result can report an initial prompt left behind by Stop. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      required: ["sessionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      if (args.sessionId === deps.selfSessionId) {
        return errorResult("refusing: that is my own session (an agent cannot restart itself)");
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/restart`);
      if (!r.ok) return errorResult(r.message);
      return textResult({ session: mapSession(r.data),
        ...(typeof r.data?.initialPromptWarning === "string" ? { initialPromptWarning: r.data.initialPromptWarning } : {}),
      });
    },
  },
  {
    name: "archive_session",
    description: "Archive a descendant session or the reviewer session for your own terminal review. This keeps its history. Existing stop-before-archive and visibility checks apply.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      required: ["sessionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      if (args.sessionId === deps.selfSessionId) return errorResult("refusing: an agent cannot archive its own session");
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/archive`, { archived: true });
      if (!r.ok) return errorResult(r.message);
      return textResult({ session: mapSession(r.data) });
    },
  },
  {
    name: "unarchive_session",
    description: "Recover a fully archived, verified campaign child whose dirty-worktree cleanup was refused. Only its controlling Orchestrator may do this. Does not delete files or restart the child; cannot cancel a pending archive.",
    inputSchema: {
      type: "object", properties: { sessionId: { type: "string" } },
      required: ["sessionId"], additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (!deps.orchestrator) return errorResult("only the controlling Orchestrator may unarchive a child");
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      if (args.sessionId === deps.selfSessionId) return errorResult("refusing: an agent cannot unarchive its own session");
      const compatibility = await cpFetch(deps, "GET", "/api/compatibility");
      const required = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorktreeRecovery;
      if (!compatibility.ok || !Number.isInteger(compatibility.data?.protocolVersion) || compatibility.data.protocolVersion < required) {
        return errorResult("Update Wollipog before recovering an archived child (campaign worktree recovery is unsupported).");
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/archive`, { archived: false });
      if (!r.ok) return errorResult(r.message);
      return textResult({ session: mapSession(r.data) });
    },
  },
  {
    name: "set_guardrails",
    description: "Set or clear a descendant's cost budget (USD) and/or tool-call limit (0 clears), or set a descendant's or this session's concurrent live-child limit from 0 through 64. Subject to session permissions and governance policies.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        costBudgetUsd: { type: "number" },
        maxToolCalls: { type: "number" },
        maxChildSessions: { type: "integer", minimum: 0, maximum: 64 },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    handler: async (args, deps) => {
      if (typeof args?.sessionId !== "string" || !args.sessionId) return errorResult("sessionId is required");
      if (args.sessionId === deps.selfSessionId &&
          (typeof args.maxChildSessions !== "number" ||
            typeof args.costBudgetUsd === "number" || typeof args.maxToolCalls === "number")) {
        return errorResult("refusing: an agent may change only its own maxChildSessions");
      }
      // ONLY guardrail keys ever ride this call — never model/effort/permissionMode.
      const body: Json = {};
      if (typeof args.costBudgetUsd === "number") body.costBudgetUsd = args.costBudgetUsd;
      if (typeof args.maxToolCalls === "number") body.maxToolCalls = args.maxToolCalls;
      if (typeof args.maxChildSessions === "number") body.maxChildSessions = args.maxChildSessions;
      if (!Object.keys(body).length) {
        return errorResult("at least one of costBudgetUsd, maxToolCalls, or maxChildSessions is required (0 clears a cost/tool limit)");
      }
      const r = await cpFetch(deps, "POST", `/api/sessions/${encodeURIComponent(args.sessionId)}/config`, body);
      if (!r.ok) return errorResult(r.message);
      return textResult({ session: mapSession(r.data) });
    },
  },
];

/* -------------------------------------------------------------------------- */
/* JSON-RPC dispatch + newline framing                                        */
/* -------------------------------------------------------------------------- */

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Json;
}

/**
 * Handle one parsed JSON-RPC message; returns the response object, or null for
 * notifications (and noise). Pure over `deps` — the unit tests drive this directly.
 */
export async function dispatch(msg: unknown, deps: McpDeps): Promise<Json | null> {
  const m = msg as RpcMessage;
  if (!m || typeof m !== "object" || typeof m.method !== "string") return null;
  const id = m.id;
  const isRequest = id !== undefined && id !== null;
  const reply = (result: Json): Json => ({ jsonrpc: "2.0", id, result });
  const rpcError = (code: number, message: string): Json => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (m.method) {
    case "initialize":
      return isRequest
        ? reply({
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "wollipog-manager", version: VERSION },
          })
        : null;
    case "notifications/initialized":
      return null; // notification — no reply
    case "ping":
      return isRequest ? reply({}) : null;
    case "tools/list":
      return isRequest
        ? reply({ tools: TOOLS.filter((tool) => toolRefusal(tool.name, deps) === null)
          .map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
        : null;
    case "tools/call": {
      if (!isRequest) return null;
      const name = m.params?.name;
      if (typeof name !== "string") return rpcError(-32602, "tools/call requires params.name");
      if (RETIRED_REVIEW_TOOL_NAMES.some((retired) => retired === name)) return reply(errorResult(REVIEW_JOBS_RETIRED_REASON));
      const tool = TOOLS.find((t) => t.name === name);
      const refused = toolRefusal(name, deps);
      if (refused) return reply(errorResult(refused));
      // Unknown tool → an isError TOOL result (not a protocol error) so the model can
      // recover in-conversation instead of the client tearing the turn down.
      if (!tool) return reply(errorResult(`unknown tool '${name}'`));
      try {
        return reply(await tool.handler(m.params?.arguments ?? {}, deps));
      } catch (err) {
        // A handler bug must never leave the request unanswered (claude would hang the turn).
        return reply(errorResult(`tool '${name}' failed: ${(err as Error)?.message ?? String(err)}`));
      }
    }
    default:
      return isRequest ? rpcError(-32601, "method not found") : null;
  }
}

/** Direct programmatic access for the CLI. It deliberately executes the exact MCP tool table so
 * schemas, response projection, self-targeting checks, and REST routes cannot drift. */
export async function executeManagerTool(name: string, args: Json, deps: McpDeps): Promise<ToolResult> {
  if (RETIRED_REVIEW_TOOL_NAMES.some((retired) => retired === name)) return errorResult(REVIEW_JOBS_RETIRED_REASON);
  const refused = toolRefusal(name, deps);
  if (refused) return errorResult(refused);
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) return errorResult(`unknown tool '${name}'`);
  try {
    return await tool.handler(args ?? {}, deps);
  } catch (error) {
    return errorResult(`tool '${name}' failed: ${(error as Error)?.message ?? String(error)}`);
  }
}

/**
 * Newline-delimited JSON-RPC over a stream pair. Non-JSON lines are skipped (same rule as
 * jsonrpc.ts — stdout noise must not kill the server). Requests dispatch CONCURRENTLY:
 * JSON-RPC correlates responses by id (out-of-order completion is legal) and each response
 * is one atomic newline-terminated write(), so frames can't interleave. Serializing here
 * would head-of-line block every tool — even ping and the pre-allowed reads — behind one
 * stalled CP request, bricking the whole server for the duration of a tunnel blip.
 */
export function serveSessionManagementMcp(input: Readable, output: Writable, deps: McpDeps): void {
  let buffer = "";
  const pending = new Map<string, AbortController>();
  const requestKey = (id: number | string): string => `${typeof id}:${String(id)}`;
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return; // skip non-JSON noise
    }
    const rpc = msg as RpcMessage;
    if (rpc?.method === "notifications/cancelled") {
      const requestId = rpc.params?.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        pending.get(requestKey(requestId))?.abort();
      }
      return;
    }
    const id = rpc?.id;
    const controller = (typeof id === "string" || typeof id === "number") && rpc.method === "tools/call"
      ? new AbortController()
      : undefined;
    const key = controller ? requestKey(id as string | number) : undefined;
    if (controller && key) {
      pending.get(key)?.abort();
      pending.set(key, controller);
    }
    void dispatch(msg, controller ? { ...deps, signal: controller.signal } : deps)
      .then((res) => {
        if (res) output.write(JSON.stringify(res) + "\n");
      })
      .catch((err) => {
        // dispatch never rejects by design; belt so a bad frame can't become an unhandled rejection.
        console.error(`[session-management-mcp] dispatch failed: ${(err as Error)?.message ?? String(err)}`);
      })
      .finally(() => {
        if (controller && key && pending.get(key) === controller) pending.delete(key);
      });
  };
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line);
    }
  });
  input.on("end", () => {
    for (const controller of pending.values()) controller.abort();
    pending.clear();
  });
}
