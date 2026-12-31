/** Runner-local provisioning for the provider-neutral Wollipog CLI and MCP surface. */

import { assistantLaunchArgs, assistantLaunchSupported, assistantMcpConfigPath, writeAssistantMcpConfig } from "./assistant-launch.js";
import { ASSISTANT_RELAY_ENDPOINT_ENV, ASSISTANT_RELAY_KEY_ENV } from "./assistant-proxy.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  isOrchestratorLaunch,
  orchestratorAdditiveCapability,
  runnerSupportsProtocol,
  usesOrchestratorPresetPermissions,
  type AcpMcpStdioServer,
  type AgentContext,
  type AgentControlCredentialRegisteredMessage,
  type AgentDefinition,
  type RunnerProtocolCapability,
  type SessionLaunchSpec,
} from "@wollipog/protocol";
import { deriveControlPlaneHttpUrl } from "./control-plane-transport.js";
import {
  defaultRunnerReentryHost,
  runnerReentryCommand,
  type RunnerReentryHost,
} from "./runner-reentry.js";
import { assertSafeSessionFileId } from "./session-file-id.js";
import {
  WSL_AGENT_CONTROL_HELPER_PATH,
  WSL_AGENT_CONTROL_HELPER_SHA256,
  WSL_AGENT_CONTROL_HELPER_SOURCE,
  WSL_AGENT_CONTROL_PRIVATE_DIR,
  WSL_AGENT_CONTROL_PRIVATE_MCP,
  WSL_AGENT_CONTROL_PRIVATE_SOCKET,
  WSL_AGENT_CONTROL_PRIVATE_TOKEN,
  WSL_AGENT_CONTROL_PROTOCOL,
  type WslAgentControlLaunch,
} from "./wsl-agent-control.js";
import { installWslBwrapLauncher } from "./wsl-bwrap-launcher.js";
import { claudeWollipogMcpServer } from "./claude-wollipog-mcp.js";
import {
  ORCHESTRATOR_ENV_KEY,
  UI_EVIDENCE_REVIEWER_PRESET,
  uiEvidenceReviewerLaunchArgs,
  CODEX_WOLLIPOG_MCP_TOOL_TIMEOUT_SEC,
  SESSION_CODEX_MCP_MARKER,
  additiveOrchestratorLaunchArgs,
  parseCodexMcpInventory,
  readCodexMcpInventory,
  reservedCodexMcpNameCollision,
  sessionCodexMcpServerArg,
  stripSessionCodexMcpArgs,
  orchestratorLaunchArgs,
  stripAdditiveOrchestratorLaunchArgs,
  stripOrchestratorLaunchArgs,
  withCodexDirectWollipogTools,
  withoutPiIntegrationIsolationArgs,
  supportsClaudeAgentAcpOrchestrator,
  supportsNativeOrchestratorBoundary,
} from "./orchestrator-preset.js";
import { describeManagedSettings } from "./hook-settings.js";
import {
  PI_AGENT_CONTROL_ENV_KEYS,
  PI_AGENT_CONTROL_EXTENSION_SUFFIX,
  PI_AGENT_CONTROL_PROTOCOL,
  PI_ORCHESTRATOR_PRESET_TOOLS_ENV,
  PI_SECURITY_REQUEST_NONCE_ENV,
  piAgentControlExtensionSource,
} from "./pi-agent-control-extension.js";
import {
  AGENT_CONTROL_RELAY_ENDPOINT_ENV,
  AGENT_CONTROL_RELAY_KEY_ENV,
  AGENT_CONTROL_RELAY_KEY_FILE_ENV,
  type AgentControlRelayRequest,
  type AgentControlRelayResponse,
} from "./agent-control-relay.js";
import {
  AGENT_CONTROL_RELAY_FIFO_ENV,
  agentControlFifoRelayBase,
  sweepAgentControlFifoRelays,
} from "./agent-control-fifo-relay.js";
import {
  COMMAND_APPROVAL_PATH,
  COMMAND_NETWORK_ENV_KEYS,
  commandNetworkEnvironment,
  type CommandNetworkFacts,
} from "./browser-preflight.js";

const TOKEN_PREFIX = "wollipoga_";
const TOKEN_PATTERN = /^wollipoga_[A-Za-z0-9_-]{43}$/u;
const AGENT_CONTROL_ENV_KEYS = [
  ORCHESTRATOR_ENV_KEY,
  SESSION_CODEX_MCP_MARKER,
  "WOLLIPOG_CONTROL_PLANE_URL",
  "WOLLIPOG_SESSION_ID",
  "WOLLIPOG_SESSION_TOKEN_FILE",
  "WOLLIPOG_SESSION_CREDENTIAL_READY_FILE",
  AGENT_CONTROL_RELAY_ENDPOINT_ENV,
  AGENT_CONTROL_RELAY_KEY_ENV,
  AGENT_CONTROL_RELAY_KEY_FILE_ENV,
  AGENT_CONTROL_RELAY_FIFO_ENV,
  ...COMMAND_NETWORK_ENV_KEYS,
  "WOLLIPOG_CLI",
  "WOLLIPOG_CLI_ARGS",
  ...PI_AGENT_CONTROL_ENV_KEYS,
] as const;
const STAGED_AGENT_CONTROL_FILE_PATTERN =
  /^\.pending-[1-9]\d*-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface AgentControlHost extends RunnerReentryHost {
  configDir: string;
  platform?: NodeJS.Platform;
  installWslHelper?: (distro: string) => Promise<void>;
  installWslLauncher?: (distro: string) => Promise<void>;
  /** Reads `codex mcp list --json` for a launch. Without it, a Codex session without the
   * Orchestrator role keeps only the CLI, because the runner cannot prove that adding its
   * `wollipog` MCP entry leaves the user's configuration intact. */
  readCodexMcpInventory?: typeof readCodexMcpInventory;
}

export function defaultAgentControlHost(dataDir: string): AgentControlHost {
  return { ...defaultRunnerReentryHost(), configDir: resolve(dataDir, "agent-control"),
    platform: process.platform, installWslHelper, installWslLauncher: installWslBwrapLauncher,
    readCodexMcpInventory };
}

function projectPathMatchesContext(path: string, context: AgentContext, platform: NodeJS.Platform): boolean {
  if (context.kind === "wsl") return path.startsWith("/");
  return platform === "win32" ? /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\\\") : path.startsWith("/");
}

const wslLaunches = new Map<string, WslAgentControlLaunch>();

interface AgentControlMemoryState {
  register?: RegisterCredential;
  token: string;
  tokenHash: string;
  ready: boolean;
  relayKey: string;
  cpUrl: string;
  /** From the launch that provisioned this state last; a launch without one leaves it unknown. */
  commandApproval?: CommandNetworkFacts["commandApproval"];
}

/** Provider-isolated sessions keep the bearer here. The provider receives only the relay key,
 * which can exercise this session's already-allowlisted Agent Control surface while the runner is
 * alive but is not a credential the control plane accepts. */
const agentControlMemory = new Map<string, AgentControlMemoryState>();

/** The launch that last provisioned each session's Agent Control state, by identity. A native TUI
 * and a structured launch share that state, so a launch abandoned by deletion removes it only while
 * no later launch has provisioned it again (#1735). */
const agentControlOwners = new Map<string, object>();

type Recovery = "refused" | "reconnect";
type RegisterCredential = (sessionId: string, tokenHash: string, recovery?: Recovery) => void;

/** Registrations the control plane has not acknowledged yet, one per session: only the current
 * credential is ever tracked, so a superseded hash is never sent again, and an acknowledgement,
 * rejection, or teardown removes it. A registration frame lost on its way to the control plane
 * would otherwise leave every Agent Control call waiting on an acknowledgement that never comes
 * for the rest of the provider's life (#1841), so the runner re-sends these until answered. */
const unacknowledgedRegistrations = new Map<string, { tokenHash: string; sentAt: number; recovery?: Recovery }>();

/** Registration frames of each session's current hash, keyed from provisioning, that the control
 * plane has not answered on the current socket. It answers every frame, in order, on the socket
 * that carried it, so when a relaunch re-arms the fence with the same hash, the next `stale`
 * answers belong to frames sent before it. Re-sending makes such duplicate answers routine;
 * counting them keeps a late answer to an earlier frame from opening the new fence. */
const registrationAnswers = new Map<string, { tokenHash: string; unanswered: number; stale: number }>();

/** Count one registration frame written to the current control-plane socket. Only the socket
 * write counts: a frame still buffered for a later socket is counted when that socket carries it. */
export function noteAgentControlRegistrationSent(sessionId: string, tokenHash: string): void {
  const answers = registrationAnswers.get(sessionId);
  // A superseded hash's answer is discarded by hash alone, so its frames need no count.
  if (answers?.tokenHash === tokenHash) answers.unanswered++;
}

/** The control-plane socket closed: no answer to a frame it carried can arrive any more. */
export function forgetAgentControlRegistrationAnswers(): void {
  for (const answers of registrationAnswers.values()) {
    answers.unanswered = 0;
    answers.stale = 0;
  }
}

/** Current unacknowledged registrations last sent at least `minAgeMs` ago, each marked as sent
 * now: the caller re-sends every entry it receives. */
export function agentControlRegistrationsToResend(
  minAgeMs: number,
  now = Date.now(),
): Array<{ sessionId: string; tokenHash: string; recovery?: Recovery }> {
  const due = [];
  for (const [sessionId, registration] of unacknowledgedRegistrations) {
    if (now - registration.sentAt < minAgeMs) continue;
    registration.sentAt = now;
    due.push({ sessionId, tokenHash: registration.tokenHash, ...(registration.recovery && { recovery: registration.recovery }) });
  }
  return due;
}

/** Consume one control-plane answer and report whether it is stale: it names a superseded
 * credential, or it answers a frame sent before the current fence was armed. A stale answer must
 * neither ready nor revoke the current credential. */
function isStaleAgentControlAnswer(configDir: string, sessionId: string, tokenHash: string): boolean {
  if (!isCurrentAgentControlCredential(configDir, sessionId, tokenHash)) return true;
  const answers = registrationAnswers.get(sessionId);
  if (!answers || answers.tokenHash !== tokenHash) return false;
  if (answers.unanswered > 0) answers.unanswered--;
  if (answers.stale === 0) return false;
  answers.stale--;
  return true;
}

/** Whether `tokenHash` names the session's current credential. An acknowledgement for any other
 * hash answers a superseded registration and must not change the current one. */
export function isCurrentAgentControlCredential(configDir: string, sessionId: string, tokenHash: string): boolean {
  const memory = agentControlMemory.get(sessionId);
  if (memory) return memory.tokenHash === tokenHash;
  try {
    const file = agentControlTokenPath(configDir, sessionId);
    if (lstatSync(file).isSymbolicLink()) return false;
    return createHash("sha256").update(readFileSync(file, "utf8").trim()).digest("hex") === tokenHash;
  } catch {
    return false;
  }
}

/** Only check live bindings provisioned in this runner process. Preserve launch fences. */
export function revalidateLiveAgentControl(live: readonly string[]): void {
  for (const sessionId of live) {
    const answers = registrationAnswers.get(sessionId);
    if (!answers || unacknowledgedRegistrations.has(sessionId)) continue;
    unacknowledgedRegistrations.set(sessionId, { tokenHash: answers.tokenHash, sentAt: 0, recovery: "reconnect" });
  }
}

function ensureAgentControlMemory(sessionId: string, cpUrl: string): AgentControlMemoryState {
  let state = agentControlMemory.get(sessionId);
  if (!state) {
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    state = {
      token,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      ready: false,
      relayKey: randomBytes(32).toString("base64url"),
      cpUrl,
    };
    agentControlMemory.set(sessionId, state);
  }
  state.cpUrl = cpUrl;
  return state;
}

/** Ephemeral only: SessionStore never receives the credential or helper launch contract. */
export function wslAgentControlLaunch(sessionId: string): WslAgentControlLaunch | undefined {
  return wslLaunches.get(sessionId);
}

async function installWslHelper(distro: string): Promise<void> {
  const staged = `${WSL_AGENT_CONTROL_HELPER_PATH}.pending-${process.pid}-${randomUUID()}`;
  const script = [
    "set -eu",
    "target=$1; staged=$2; expected=$3",
    "for fixed in /usr /usr/local /usr/local/lib; do test -d \"$fixed\"; test ! -L \"$fixed\"; test \"$(/usr/bin/stat -c %u \"$fixed\")\" = 0; mode=$(/usr/bin/stat -c %a \"$fixed\"); test $((0$mode & 022)) = 0; done",
    "dir=/usr/local/lib/wollipog",
    "if test -e \"$dir\" || test -L \"$dir\"; then test -d \"$dir\"; test ! -L \"$dir\"; test \"$(/usr/bin/stat -c %u \"$dir\")\" = 0; mode=$(/usr/bin/stat -c %a \"$dir\"); test $((0$mode & 022)) = 0; else /usr/bin/mkdir -m 0755 -- \"$dir\"; /usr/bin/chown root:root \"$dir\"; fi",
    "/usr/bin/chmod 0755 \"$dir\"",
    "trap '/usr/bin/rm -f -- \"$staged\"' EXIT",
    "/usr/bin/cat > \"$staged\"",
    "/usr/bin/chown root:root \"$staged\"",
    "/usr/bin/chmod 0555 \"$staged\"",
    "printf '%s  %s\\n' \"$expected\" \"$staged\" | /usr/bin/sha256sum -c - >/dev/null",
    "/usr/bin/mv -T -- \"$staged\" \"$target\"",
    "test \"$(/usr/bin/stat -c '%u:%g:%a' \"$target\")\" = '0:0:555'",
    "printf '%s  %s\\n' \"$expected\" \"$target\" | /usr/bin/sha256sum -c - >/dev/null",
  ].join("\n");
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn("wsl.exe", [
      "-d", distro, "-u", "root", "--exec", "/bin/sh", "-c", script, "wollipog-install-wsl-helper",
      WSL_AGENT_CONTROL_HELPER_PATH, staged, WSL_AGENT_CONTROL_HELPER_SHA256,
    ], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 8_192) stderr += chunk; });
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", (code) => code === 0
      ? resolvePromise()
      : reject(new Error(`target-local Agent Control helper install failed${stderr.trim() ? `: ${stderr.trim()}` : ` (exit ${String(code)})`}`)));
    child.stdin.end(WSL_AGENT_CONTROL_HELPER_SOURCE);
  });
}

export function agentControlTokenPath(configDir: string, sessionId: string): string {
  assertSafeSessionFileId(sessionId);
  return join(configDir, `${sessionId}.token`);
}

function agentControlRelayKeyPath(configDir: string, sessionId: string): string {
  assertSafeSessionFileId(sessionId);
  return join(configDir, `${sessionId}.relay-key`);
}

export function agentControlMcpConfigPath(configDir: string, sessionId: string): string {
  assertSafeSessionFileId(sessionId);
  return join(configDir, `${sessionId}.mcp.json`);
}

export function agentControlReadyPath(configDir: string, sessionId: string): string {
  assertSafeSessionFileId(sessionId);
  return join(configDir, `${sessionId}.ready`);
}

export function agentControlCliPath(configDir: string, sessionId: string): string {
  assertSafeSessionFileId(sessionId);
  return join(configDir, `${sessionId}.cli`);
}

export function piAgentControlExtensionPath(configDir: string, sessionId: string): string {
  assertSafeSessionFileId(sessionId);
  return join(configDir, `${sessionId}${PI_AGENT_CONTROL_EXTENSION_SUFFIX}`);
}

function protectedWrite(file: string, value: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) {
    throw new Error("agent-control credential path is a symbolic link");
  }
  const staged = join(dir, `.pending-${process.pid}-${randomUUID()}`);
  writeFileSync(staged, value, { flag: "wx", mode: 0o600 });
  try { chmodSync(staged, 0o600); } catch { /* Windows uses the owning account ACL. */ }
  renameSync(staged, file);
  try { chmodSync(file, 0o600); } catch { /* Windows uses the owning account ACL. */ }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function writeCliLauncher(file: string, command: string, args: readonly string[]): void {
  const invocation = [command, ...args].map(shellQuote).join(" ");
  protectedWrite(file, `#!/bin/sh\nexec ${invocation} "$@"\n`);
  chmodSync(file, 0o700);
}

function sessionToken(file: string): string {
  try {
    if (!lstatSync(file).isSymbolicLink()) {
      const existing = readFileSync(file, "utf8").trim();
      if (TOKEN_PATTERN.test(existing)) return existing;
    }
  } catch {
    /* Missing or corrupt credentials are replaced below. */
  }
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  protectedWrite(file, token);
  return token;
}

function rotateSessionToken(file: string): string {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  protectedWrite(file, token);
  return token;
}

function removeAgentControlCredentialFiles(configDir: string, sessionId: string): void {
  for (const file of [
    agentControlTokenPath(configDir, sessionId),
    agentControlReadyPath(configDir, sessionId),
  ]) {
    try { rmSync(file, { force: true }); } catch { /* A provider-mode file is never authoritative. */ }
  }
}

function memoryStateForRelay(sessionId: string, key: string): AgentControlMemoryState | null {
  const state = agentControlMemory.get(sessionId);
  if (!state) return null;
  const presented = createHash("sha256").update(key).digest();
  const expected = createHash("sha256").update(state.relayKey).digest();
  return timingSafeEqual(presented, expected) ? state : null;
}

async function waitForMemoryCredential(
  sessionId: string,
  state: AgentControlMemoryState,
  signal: AbortSignal,
  connection?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const current = agentControlMemory.get(sessionId);
    if (current !== state) throw new Error("Agent Control relay credential was replaced");
    connection?.throwIfAborted();
    if (state.ready) return;
    if (signal.aborted) throw new Error("Agent Control relay request was cancelled");
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error("Agent Control credential was not acknowledged within 10 seconds");
}

/** Runner-side half of the provider-mode relay. The request controls only method, path, and JSON
 * body; the destination, bearer, and exact-session actor header come from runner memory. */
export async function relayAgentControlRequest(
  sessionId: string,
  request: AgentControlRelayRequest,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  connection?: AbortSignal,
): Promise<AgentControlRelayResponse> {
  const state = memoryStateForRelay(sessionId, request.key);
  if (!state) throw new Error("Agent Control relay authentication failed");
  // The runner knows this and the control plane does not (#3367), so it needs no credential there.
  if (request.method === "GET" && request.path === COMMAND_APPROVAL_PATH) {
    return { status: 200, body: JSON.stringify({ commandApproval: state.commandApproval?.() ?? "unknown" }) };
  }
  await waitForMemoryCredential(sessionId, state, signal, connection);
  connection?.throwIfAborted();
  const base = new URL(state.cpUrl);
  if (!request.path.startsWith("/") || request.path.startsWith("//") || request.path.includes("#")) {
    throw new Error("Agent Control relay path is invalid");
  }
  const destination = new URL(request.path, base);
  if (destination.origin !== base.origin) throw new Error("Agent Control relay destination changed origin");
  const headers: Record<string, string> = {
    authorization: `Bearer ${state.token}`,
    [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: sessionId,
  };
  if (request.contentType) headers["content-type"] = request.contentType;
  const registration = state.register;
  const response = await fetchImpl(destination, {
    method: request.method,
    headers,
    ...(request.body !== undefined ? { body: request.body } : {}),
    signal,
  });
  // Owner-only routes can also return 401. Confirm on a session-readable route before
  // reporting lost access. Never replay the caller's request (it might have side effects).
  if (response.status === 401 && registration && state.ready && agentControlMemory.get(sessionId) === state) {
    let refused = request.method === "GET" && destination.pathname === "/api/compatibility";
    if (!refused) {
      try {
        const probe = await fetchImpl(new URL("/api/compatibility", base), {
          headers, signal: AbortSignal.timeout(5_000), redirect: "error",
        });
        refused = probe.status === 401;
        await probe.body?.cancel();
      } catch { /* A failed probe must not replace the original response. */ }
    }
    if (refused && state.ready && state.register === registration && agentControlMemory.get(sessionId) === state &&
        unacknowledgedRegistrations.get(sessionId)?.recovery !== "refused") {
      const answers = registrationAnswers.get(sessionId)!;
      answers.stale = answers.unanswered;
      unacknowledgedRegistrations.set(sessionId, { tokenHash: state.tokenHash, sentAt: Date.now(), recovery: "refused" });
      registration(sessionId, state.tokenHash, "refused");
    }
  }
  return { status: response.status, body: await response.text() };
}

function writeMcpConfig(
  file: string,
  launch: { command: string; args: string[] },
  env: Record<string, string>,
): void {
  mkdirSync(dirname(file), { recursive: true });
  const body = { mcpServers: { wollipog: claudeWollipogMcpServer(launch, env) } };
  writeFileSync(file, JSON.stringify(body, null, 2), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows uses the owning account ACL. */ }
}

function removeAgentControlLaunchState(
  spec: Pick<SessionLaunchSpec, "sessionId" | "args" | "env">,
  host: AgentControlHost,
): void {
  wslLaunches.delete(spec.sessionId);
  const mcpConfig = agentControlMcpConfigPath(host.configDir, spec.sessionId);
  for (let i = spec.args.length - 2; i >= 0; i--) {
    if (spec.args[i] === "--mcp-config" && spec.args[i + 1] === mcpConfig) {
      spec.args.splice(i, 2);
    }
  }
  removePiAgentControlLaunchState(spec, host);
  for (const key of AGENT_CONTROL_ENV_KEYS) delete spec.env[key];
  removeAgentControlFiles(spec.sessionId, host.configDir);
}

function removePiAgentControlLaunchState(
  spec: Pick<SessionLaunchSpec, "sessionId" | "args" | "env">,
  host: AgentControlHost,
): void {
  const extension = piAgentControlExtensionPath(host.configDir, spec.sessionId);
  for (let i = spec.args.length - 2; i >= 0; i--) {
    if ((spec.args[i] === "--extension" || spec.args[i] === "-e") && spec.args[i + 1] === extension) {
      spec.args.splice(i, 2);
    }
  }
  for (const key of PI_AGENT_CONTROL_ENV_KEYS) delete spec.env[key];
  rmSync(extension, { force: true });
}

/**
 * A `--settings` value the Orchestrator preset must leave in place on resume: the runner-owned hook
 * settings document, recognised by its own self-description (it declares the managed-worktree
 * guard, the manager policy hooks, or both). Hook provisioning injects it before the preset's
 * arguments are rebuilt, and the guard inside it is what protects descendants' worktrees (#1473).
 */
function runnerOwnedClaudeSettings(value: string): boolean {
  return describeManagedSettings(value) != null;
}

/* Launch refusals when Wollipog (the control plane) is older than this runner. The sentence names what
 * to update; the versions go to the runner log, never into the sentence (#3254). */
export const ORCHESTRATOR_PERMISSIONS_NEED_NEWER_WOLLIPOG =
  "An Orchestrator with independent provider permissions on this harness needs a newer version of Wollipog. " +
  "Update Wollipog and try again.";
export const INTEGRATION_ISOLATION_NEEDS_NEWER_WOLLIPOG =
  "Integration Isolation needs a newer version of Wollipog. Update Wollipog and try again.";

function controlPlaneUpdateRequired(
  sessionId: string,
  controlPlaneProtocolVersion: number | null,
  capability: RunnerProtocolCapability,
  sentence: string,
  log: (line: string) => void,
): Error {
  log(`agent control ${sessionId}: refused ${capability}; control plane protocol ${
    controlPlaneProtocolVersion ?? "unknown"}, requires ${RUNNER_CAPABILITY_MIN_PROTOCOL[capability]}`);
  return new Error(sentence);
}

/** Mutates only ephemeral runner-side launch state. The credential bytes never cross the runner
 * socket and are scrubbed from durable session metadata by the existing env policy. */
export function provisionAgentControl(
  spec: Pick<SessionLaunchSpec, "sessionId" | "driver" | "context" | "executionTarget" | "command" | "args" | "env"> &
    Partial<Pick<SessionLaunchSpec, "config" | "acpSessionContext" | "workspacePath" | "uiEvidenceReviewer" | "assistant">> &
    // Persisted session metadata written before protocol v164 has no `integrationIsolation`, and a
    // resume re-provisions from exactly that metadata. Accept its absence here and resolve it to the
    // conservative value for the shape below, rather than forcing callers to invent one.
    { orchestrator?: { strictProjectIsolation: boolean; integrationIsolation?: boolean; issueNumbers?: number[]; issueScope?: import("@wollipog/protocol").CampaignIssueScope } } &
    { repoPath?: string; worktreePath?: string | null },
  config: {
    onProcess?: (proof: Promise<boolean>) => void;
    controlPlaneUrl: string;
    controlPlaneProtocolVersion: number | null;
    allowInsecureTransport?: boolean;
    registerCredential?: RegisterCredential;
    /** WSL only: registration acknowledgement is a launch fence because its private tmpfs is
     * created with the provider and cannot receive a later native ready-file update. */
    registerCredentialAndWait?: (sessionId: string, tokenHash: string) => Promise<void>;
    /** Exact runner-local catalog row used to authorize an ACP Orchestrator launch. */
    orchestratorAgent?: AgentDefinition;
    /** Direct WSL is proven only by the target-local bwrap launcher. */
    executionIsolationMode?: "provider" | "bwrap" | "seatbelt" | "windows-job";
    /** Session-bound runner listener used when `provider` isolation cannot protect a bearer file. */
    providerRelayEndpoint?: string;
    /** The same relay's FIFO channel directory, for a CLI inside a provider sandbox that refuses
     * every socket (#3270). Absent where the runner did not establish one. */
    providerRelayFifo?: string;
    /** What `wollipog browser preflight` may state about this launch's network (#3367). Facts only:
     * an absent one reads as unknown there. */
    commandNetwork?: CommandNetworkFacts;
    /** Native Antigravity only. Supply the stdio server for this launch without persisting it in
     * the session's ACP configuration. The provider starts it outside its own terminal sandbox. */
    onAntigravityMcp?: (server: AcpMcpStdioServer) => void;
    /** Operator-configured Project Locations exposed read-only to an Orchestrator. */
    orchestratorProjectPaths?: string[];
    /** The runner's Assistant thread proxies (#4663). Required to launch an `assistant` session. */
    assistantProxy?: { provision(sessionId: string, cpUrl: string): Promise<{ endpoint: string; relayKey: string }> };
    /** Where Claude Code's proxy server entry is written: the runner's hook state directory, which
     * every sandboxed launch hides from other sessions. Defaults to the agent-control directory. */
    assistantConfigDir?: string;
    /** Identifies this launch to `releaseDeletedSessionAgentControl`. */
    owner?: object;
    /** Cancels the inventory read that checks an Orchestrator's Codex tool settings (#1735). */
    signal?: AbortSignal;
  },
  log: (message: string) => void,
  host: AgentControlHost,
): Promise<void> | void {
  // An Assistant thread's session (#4663) gets no agent-control server, CLI or credential: it acts
  // only through its thread's audited Assistant connection, under the thread's grant and limits.
  if (spec.assistant) {
    if (isOrchestratorLaunch(spec) || spec.uiEvidenceReviewer) throw new Error("an Assistant thread's session has no other role");
    if ((spec.context?.kind ?? "native") !== "native" || (spec.executionTarget && spec.executionTarget.adapter !== "host")) {
      throw new Error("Wollipog Assistant threads run only on a Machine's native Claude Code or Codex");
    }
    // Refuse before any credential exists, never launching without the thread's tools.
    if (!assistantLaunchSupported(spec.driver)) {
      throw new Error("Wollipog Assistant threads run only on Claude Code or Codex. Start the thread with one of them.");
    }
    if (!runnerSupportsProtocol(config.controlPlaneProtocolVersion, "assistantRole")) {
      throw new Error("Wollipog Assistant threads need a newer Wollipog control plane. Update Wollipog, then start the thread again.");
    }
    const proxy = config.assistantProxy;
    if (!proxy) throw new Error("this runner cannot proxy Wollipog Assistant tools");
    const cpUrl = deriveControlPlaneHttpUrl(config.controlPlaneUrl, config.allowInsecureTransport);
    return (async () => {
      // The adapter gets only the relay endpoint and key; the credential stays in runner memory.
      const relay = await proxy.provision(spec.sessionId, cpUrl);
      const mcp = { ...runnerReentryCommand(host, "--assistant-mcp"),
        env: { [ASSISTANT_RELAY_ENDPOINT_ENV]: relay.endpoint, [ASSISTANT_RELAY_KEY_ENV]: relay.relayKey } };
      const configFile = spec.driver === "claude-code" ? assistantMcpConfigPath(config.assistantConfigDir ?? host.configDir, spec.sessionId) : undefined;
      // Claude Code reads them from its private config file; Codex forwards them by name.
      if (configFile) writeAssistantMcpConfig(configFile, mcp);
      else Object.assign(spec.env, mcp.env);
      spec.args = assistantLaunchArgs(spec.driver, spec.args, { ...mcp, configFile }, spec.assistant?.guide);
    })();
  }
  const supported = runnerSupportsProtocol(config.controlPlaneProtocolVersion, "sessionAgentControl");
  const codexDriver = spec.driver === "codex" || spec.driver === "codex-app-server";
  // A session `wollipog` entry from an earlier launch is re-derived below, never carried over: its
  // credential coordinates belong to that launch, and the user's inventory may have changed since.
  if (codexDriver) spec.args = stripSessionCodexMcpArgs(spec.args);
  const context = spec.context ?? { kind: "native" as const };
  const targetIsHost = !spec.executionTarget || spec.executionTarget.adapter === "host";
  const nativeHostExecution = context.kind === "native" && targetIsHost;
  const orchestrator = isOrchestratorLaunch(spec);
  // A delegated image reviewer (#4074) launches only where this runner can restrict it to its two
  // review tools. Anything else is refused before a credential exists, never launched unrestricted.
  const uiEvidenceReviewer = spec.uiEvidenceReviewer !== undefined;
  if (uiEvidenceReviewer && (!supported || orchestrator || spec.driver !== "claude-code" || !nativeHostExecution ||
      !runnerSupportsProtocol(config.controlPlaneProtocolVersion, "delegatedImageEvidenceReview"))) {
    throw new Error("a delegated image reviewer launches only as a native Claude Code session on the host, against a current control plane");
  }
  // The coupled preset replaces the provider policy with the runner-owned planning surface. An
  // Orchestrator with an ordinary provider mode (protocol v160) keeps its normal launch and only
  // gains the additive orchestration arguments below.
  const presetPermissions = usesOrchestratorPresetPermissions(spec.config);
  const additiveOrchestrator = orchestrator && !presetPermissions;
  const wslOrchestrator = context.kind === "wsl" && targetIsHost && orchestrator && presetPermissions;
  const strictProjectIsolation = orchestrator && spec.orchestrator?.strictProjectIsolation !== false;
  // Integration Isolation (protocol v164). It applies only to the ADDITIVE shape: every coupled
  // preset launch already replaces the whole integration surface, on this runner and on every older
  // one, so the preset needs nothing from this flag. Metadata written before v164 has no field, and
  // a session persisted then was launched with its integrations, so absent means disabled.
  const integrationIsolation = additiveOrchestrator && spec.orchestrator?.integrationIsolation === true;
  const additiveCapability = orchestratorAdditiveCapability(spec.driver);
  if (additiveOrchestrator) {
    if (!additiveCapability || !nativeHostExecution) {
      throw new Error("independent provider permissions are supported only for the native Claude Code, Codex, and Pi Orchestrators on the host");
    }
    if (!runnerSupportsProtocol(config.controlPlaneProtocolVersion, additiveCapability)) {
      throw controlPlaneUpdateRequired(spec.sessionId, config.controlPlaneProtocolVersion, additiveCapability,
        ORCHESTRATOR_PERMISSIONS_NEED_NEWER_WOLLIPOG, log);
    }
    if (strictProjectIsolation) {
      throw new Error("Strict Project Isolation requires the Orchestrator preset permission mode");
    }
  }
  // Refuse before any credential is minted: an unenforceable Integration Isolation would otherwise
  // launch a session the control plane has already told the human carries no ambient integration.
  if (spec.orchestrator?.integrationIsolation === true && !integrationIsolation && !presetPermissions) {
    throw new Error("Integration Isolation is supported only for the native Claude Code, Codex, and Pi Orchestrator role on the host");
  }
  if (integrationIsolation &&
      !runnerSupportsProtocol(config.controlPlaneProtocolVersion, "orchestratorIntegrationIsolation")) {
    throw controlPlaneUpdateRequired(spec.sessionId, config.controlPlaneProtocolVersion, "orchestratorIntegrationIsolation",
      INTEGRATION_ISOLATION_NEEDS_NEWER_WOLLIPOG, log);
  }
  const orchestratorProjectPaths = [...new Set([
    ...(config.orchestratorProjectPaths ?? []),
    spec.workspacePath,
    spec.repoPath,
    spec.worktreePath ?? undefined,
  ].filter((path): path is string => typeof path === "string" && path.length > 0 &&
    projectPathMatchesContext(path, context, host.platform ?? process.platform)))];
  const structuredDriver = ["codex", "codex-app-server", "claude-code", "pi"].includes(spec.driver ?? "acp");
  const orchestratorAgent = config.orchestratorAgent;
  const wslAgentControl = orchestratorAgent?.wslAgentControl;
  const wslBaseArgs = stripOrchestratorLaunchArgs(spec.args, spec.driver);
  const wslLaunchMatches = context.kind === "wsl" && orchestratorAgent &&
    orchestratorAgent.command === spec.command && orchestratorAgent.args.length === wslBaseArgs.length &&
    orchestratorAgent.args.every((arg, index) => arg === wslBaseArgs[index]) &&
    orchestratorAgent.driver === spec.driver && orchestratorAgent.context?.kind === "wsl" &&
    orchestratorAgent.context.distro === context.distro;
  if (strictProjectIsolation && nativeHostExecution && !supportsNativeOrchestratorBoundary(
    spec.driver ?? "acp", host.platform ?? process.platform, config.executionIsolationMode,
  )) {
    throw new Error("the Orchestrator preset requires an attested native filesystem boundary for this harness");
  }
  if (orchestrator && (!targetIsHost || !runnerSupportsProtocol(config.controlPlaneProtocolVersion, "sessionOrchestration") ||
      !(nativeHostExecution ? ["acp", "codex", "codex-app-server", "claude-code", "pi"].includes(spec.driver ?? "acp")
        : wslOrchestrator && structuredDriver &&
          runnerSupportsProtocol(config.controlPlaneProtocolVersion, "wslAgentControlBridge") &&
          runnerSupportsProtocol(config.controlPlaneProtocolVersion, "wslSafeLauncher") &&
          wslAgentControl?.protocolVersion === WSL_AGENT_CONTROL_PROTOCOL &&
          wslAgentControl.safeLauncherProtocolVersion === 1 &&
          config.executionIsolationMode === "bwrap" && wslLaunchMatches))) {
    throw new Error("the orchestrator preset requires a current supported native harness or verified Direct WSL bridge on the host");
  }
  if (orchestrator && spec.driver === "pi") {
    const agent = config.orchestratorAgent;
    // The coupled preset replaces Pi's whole controlled surface, so it compares against the
    // preset-stripped baseline. The additive launch must not: `stripOrchestratorLaunchArgs` also
    // removes user flags such as `--no-skills` or `--exclude-tools`, which the additive contract
    // deliberately preserves, so a catalog agent carrying one would fail this identity check.
    // Remove only what this runner provably injected: the additive arguments and, since the
    // bridge is provisioned before every relaunch, our own session-scoped extension path.
    const piExtension = piAgentControlExtensionPath(host.configDir, spec.sessionId);
    let baseArgs = additiveOrchestrator
      ? stripAdditiveOrchestratorLaunchArgs(spec.args, spec.driver, orchestratorProjectPaths, integrationIsolation)
      : stripOrchestratorLaunchArgs(spec.args, spec.driver);
    if (additiveOrchestrator) {
      baseArgs = [...baseArgs];
      for (let i = baseArgs.length - 2; i >= 0; i--) {
        if ((baseArgs[i] === "--extension" || baseArgs[i] === "-e") && baseArgs[i + 1] === piExtension) {
          baseArgs.splice(i, 2);
        }
      }
    }
    // Integration Isolation's Pi arguments are plain switches with no runner-owned value, so a
    // catalog definition that already carries one (`--no-skills`, say) is indistinguishable from
    // this runner's own injection. Compare both sides with those switches removed: the launch is
    // then verified against the discovery-verified definition on exactly the argument surface the
    // policy does not control, and a user flag cannot make the identity check fail.
    const comparableAgentArgs = integrationIsolation && agent?.args
      ? withoutPiIntegrationIsolationArgs(agent.args)
      : agent?.args;
    const launchMatches = agent && comparableAgentArgs && agent.driver === "pi" && agent.command === spec.command &&
      comparableAgentArgs.length === baseArgs.length && comparableAgentArgs.every((arg, index) => arg === baseArgs[index]);
    if (!launchMatches || agent?.piAgentControl?.protocolVersion !== PI_AGENT_CONTROL_PROTOCOL) {
      throw new Error(additiveOrchestrator
        ? "the Orchestrator role requires the exact discovery-verified Pi extension bridge"
        : "the Orchestrator preset requires the exact discovery-verified Pi extension bridge");
    }
  }
  if (orchestrator && (spec.driver ?? "acp") === "acp") {
    if (!strictProjectIsolation) {
      // The ACP Orchestrator has no non-strict shape, coupled or additive. #1306 audited the
      // provider-mode permission contract against the pinned adapter release and found it not
      // sound: the client can observe and set the session mode, but has no way to read it back,
      // and the adapter's internal query-recreation paths re-derive it from user settings without
      // notifying anyone. Who answers a bypass-immune permission request for an autonomous
      // Orchestrator, and which client fs/terminal services it should expose, are both still
      // undecided. See docs/adr/0010. (The identity assertion itself is no longer at risk: it now
      // keys on the Orchestrator role rather than the preset permission-mode literal.)
      throw new Error("provider-mode Orchestrator execution is not supported by the Claude ACP adapter; its provider permission contract was audited and does not meet the bar for an additive launch, so an ACP Orchestrator requires Strict Project Isolation and the Orchestrator preset permission mode");
    }
    const agent = config.orchestratorAgent;
    const launchMatches = agent && agent.command === spec.command && agent.args.length === spec.args.length &&
      agent.args.every((arg, index) => arg === spec.args[index]);
    if (!agent || !launchMatches || !supportsClaudeAgentAcpOrchestrator(agent)) {
      throw new Error("the Orchestrator preset requires the exact audited Claude Agent ACP adapter");
    }
  }
  const piAgentControlVerified = spec.driver === "pi" &&
    config.orchestratorAgent?.piAgentControl?.protocolVersion === PI_AGENT_CONTROL_PROTOCOL;
  if (spec.driver === "pi" && !piAgentControlVerified) {
    removePiAgentControlLaunchState(spec, host);
    log(`agent control ${spec.sessionId}: Pi extension bridge was not discovery-verified`);
  }
  if (!supported || (!nativeHostExecution && !wslOrchestrator)) {
    removeAgentControlLaunchState(spec, host);
    if (!nativeHostExecution && !wslOrchestrator) {
      log(`agent control ${spec.sessionId}: non-host path injection is not supported`);
    }
    return;
  }

  const cpUrl = deriveControlPlaneHttpUrl(config.controlPlaneUrl, config.allowInsecureTransport);
  const tokenFile = agentControlTokenPath(host.configDir, spec.sessionId);
  const readyFile = agentControlReadyPath(host.configDir, spec.sessionId);
  const relayKeyFile = agentControlRelayKeyPath(host.configDir, spec.sessionId);
  const providerRelay = config.executionIsolationMode === "provider" && nativeHostExecution;
  if (providerRelay && !config.providerRelayEndpoint) {
    throw new Error("provider-mode Agent Control requires a runner relay endpoint");
  }
  agentControlOwners.set(spec.sessionId, config.owner ?? {});
  if (!providerRelay) agentControlMemory.delete(spec.sessionId);
  const memory = providerRelay ? ensureAgentControlMemory(spec.sessionId, cpUrl) : null;
  if (memory) memory.commandApproval = config.commandNetwork?.commandApproval;
  const fileBackedRelay = providerRelay && spec.driver === "acp" && config.onAntigravityMcp !== undefined;
  if (!fileBackedRelay) rmSync(relayKeyFile, { force: true });
  const token = memory?.token ?? (wslOrchestrator ? rotateSessionToken(tokenFile) : sessionToken(tokenFile));
  const tokenHash = memory?.tokenHash ?? createHash("sha256").update(token).digest("hex");
  // Every registration gets a fresh positive-ack fence, including reconnect/resume with the same
  // token. A stale marker must never let the first request race a rejected re-binding.
  if (memory) {
    memory.ready = false;
    const register = config.registerCredential;
    // A launch-specific callback fences late HTTP responses even on a same-hash resume.
    memory.register = register && runnerSupportsProtocol(config.controlPlaneProtocolVersion, "agentControlRecovery")
      ? (...args) => register(...args) : undefined;
    removeAgentControlCredentialFiles(host.configDir, spec.sessionId);
  } else {
    rmSync(readyFile, { force: true });
  }
  unacknowledgedRegistrations.set(spec.sessionId, { tokenHash, sentAt: Date.now() });
  const answers = registrationAnswers.get(spec.sessionId);
  if (answers?.tokenHash === tokenHash) answers.stale = answers.unanswered;
  else registrationAnswers.set(spec.sessionId, { tokenHash, unanswered: 0, stale: 0 });
  const credentialRegistration = wslOrchestrator && config.registerCredentialAndWait
    ? config.registerCredentialAndWait(spec.sessionId, tokenHash)
    : (config.registerCredential?.(spec.sessionId, tokenHash), undefined);
  // Resume may change isolation mode. No transport coordinate from the previous launch survives
  // into the new one, especially not a formerly valid credential-file path.
  for (const key of AGENT_CONTROL_ENV_KEYS) delete spec.env[key];

  if (wslOrchestrator && context.kind === "wsl" && wslAgentControl) {
    const provisionWsl = async (): Promise<void> => {
      await Promise.all([
        (async () => {
          // Both installers publish into the same root-owned directory. Serialize their
          // check-and-create steps so a fresh distro cannot lose an otherwise harmless mkdir race.
          await (host.installWslHelper ?? installWslHelper)(context.distro);
          await (host.installWslLauncher ?? installWslBwrapLauncher)(context.distro);
        })(),
        credentialRegistration ?? Promise.reject(new Error("Direct WSL Agent Control requires credential acknowledgement before launch")),
      ]);
      const runtime = wslAgentControl.nodeRuntime;
      if (!runtime.startsWith("/") || /[\0\r\n]/u.test(runtime)) {
        throw new Error("Direct WSL Agent Control requires an absolute discovery-verified Linux Node runtime");
      }
      const helperLaunch = { command: runtime, args: [WSL_AGENT_CONTROL_HELPER_PATH, "mcp"], env: {
        WOLLIPOG_SESSION_ID: spec.sessionId,
        WOLLIPOG_SESSION_TOKEN_FILE: WSL_AGENT_CONTROL_PRIVATE_TOKEN,
        WOLLIPOG_AGENT_CONTROL_SOCKET: WSL_AGENT_CONTROL_PRIVATE_SOCKET,
      } };
      spec.env = {
        ...spec.env,
        WOLLIPOG_SESSION_ID: spec.sessionId,
        WOLLIPOG_SESSION_TOKEN_FILE: WSL_AGENT_CONTROL_PRIVATE_TOKEN,
        WOLLIPOG_CLI: `${WSL_AGENT_CONTROL_PRIVATE_DIR}/cli`,
        WOLLIPOG_CLI_ARGS: "",
      };
      spec.env[ORCHESTRATOR_ENV_KEY] = "orchestrator";
      spec.args = stripOrchestratorLaunchArgs(spec.args, spec.driver, runnerOwnedClaudeSettings);
      spec.args.push(...orchestratorLaunchArgs(spec.driver, helperLaunch, orchestratorProjectPaths, strictProjectIsolation));
      if (spec.driver === "claude-code") spec.args.push("--mcp-config", WSL_AGENT_CONTROL_PRIVATE_MCP);
      wslLaunches.set(spec.sessionId, {
        protocolVersion: WSL_AGENT_CONTROL_PROTOCOL,
        distro: context.distro,
        nodeRuntime: runtime,
        helperPath: WSL_AGENT_CONTROL_HELPER_PATH,
        sessionId: spec.sessionId,
        token,
        tokenFile,
        readyFile,
        cpUrl,
        safeLauncherProtocolVersion: 1,
        bwrapRuntime: wslAgentControl.bwrapRuntime!,
        socketPath: `/tmp/wlp-${process.pid}-${randomUUID()}/control.sock`,
      });
      log(`agent control ${spec.sessionId}: target-local WSL CLI and MCP bridge provisioned`);
    };
    return provisionWsl().catch((error) => {
      removeAgentControlLaunchState(spec, host);
      throw error;
    });
  }

  const cli = runnerReentryCommand(host, "--wollipog-cli");
  const cliPath = agentControlCliPath(host.configDir, spec.sessionId);
  const nativeWindows = (host.platform ?? process.platform) === "win32";
  if (!nativeWindows) writeCliLauncher(cliPath, cli.command, cli.args);
  if (memory && fileBackedRelay) {
    // ACP serializes MCP environment values in the session request. Keep both the request and
    // agy's environment free of credential bytes. This file grants only the existing relay
    // authority. The registered control-plane bearer stays in runner memory.
    try {
      protectedWrite(relayKeyFile, memory.relayKey);
    } catch {
      throw new Error("Wollipog MCP tools could not be attached because the runner could not prepare the session relay credential.");
    }
  }
  const transportEnv: Record<string, string> = memory
    ? {
        WOLLIPOG_CONTROL_PLANE_URL: cpUrl,
        WOLLIPOG_SESSION_ID: spec.sessionId,
        [AGENT_CONTROL_RELAY_ENDPOINT_ENV]: config.providerRelayEndpoint!,
        ...(fileBackedRelay
          ? { [AGENT_CONTROL_RELAY_KEY_FILE_ENV]: relayKeyFile }
          : { [AGENT_CONTROL_RELAY_KEY_ENV]: memory.relayKey }),
      }
    : {
        WOLLIPOG_CONTROL_PLANE_URL: cpUrl,
        WOLLIPOG_SESSION_ID: spec.sessionId,
        WOLLIPOG_SESSION_TOKEN_FILE: tokenFile,
        WOLLIPOG_SESSION_CREDENTIAL_READY_FILE: readyFile,
      };
  spec.env = {
    ...spec.env,
    ...transportEnv,
    // Only the CLI reads it: the MCP adapter runs outside any provider sandbox and keeps the
    // loopback relay, so its environment stays exactly `transportEnv`.
    ...(memory && config.providerRelayFifo ? { [AGENT_CONTROL_RELAY_FIFO_ENV]: config.providerRelayFifo } : {}),
    ...commandNetworkEnvironment(config.commandNetwork),
    WOLLIPOG_CLI: nativeWindows ? cli.command : cliPath,
    WOLLIPOG_CLI_ARGS: nativeWindows ? JSON.stringify(cli.args) : "",
  };
  delete spec.env[ORCHESTRATOR_ENV_KEY];
  // Both role markers are re-established below for the shape this launch actually uses, so a value
  // persisted by an earlier preset launch can never survive into an additive or ordinary one.
  delete spec.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV];
  if (piAgentControlVerified) {
    const file = piAgentControlExtensionPath(host.configDir, spec.sessionId);
    const mcp = runnerReentryCommand(host, "--agent-control-mcp");
    protectedWrite(file, piAgentControlExtensionSource());
    spec.env.WOLLIPOG_PI_AGENT_CONTROL_COMMAND = mcp.command;
    spec.env.WOLLIPOG_PI_AGENT_CONTROL_ARGS = JSON.stringify(mcp.args);
    spec.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE = randomBytes(24).toString("base64url");
    spec.env[PI_SECURITY_REQUEST_NONCE_ENV] = randomBytes(24).toString("base64url");
    for (let i = spec.args.length - 2; i >= 0; i--) {
      if ((spec.args[i] === "--extension" || spec.args[i] === "-e") && spec.args[i + 1] === file) spec.args.splice(i, 2);
    }
    spec.args.push("--extension", file);
  }
  if (uiEvidenceReviewer) {
    // Replace the whole controlled surface, as the coupled Orchestrator preset does. The runner's
    // own settings document (hook provisioning) survives; the MCP config is re-appended below.
    spec.env[ORCHESTRATOR_ENV_KEY] = UI_EVIDENCE_REVIEWER_PRESET;
    spec.args = stripOrchestratorLaunchArgs(spec.args, spec.driver, runnerOwnedClaudeSettings);
    spec.args.push(...uiEvidenceReviewerLaunchArgs());
  } else if (additiveOrchestrator) {
    spec.env[ORCHESTRATOR_ENV_KEY] = "orchestrator";
    spec.args = stripAdditiveOrchestratorLaunchArgs(spec.args, spec.driver, orchestratorProjectPaths, integrationIsolation);
    if ((spec.driver === "codex" || spec.driver === "codex-app-server") && reservedCodexMcpNameCollision(spec.args)) {
      throw new Error("the agent launch configures an MCP server named \"wollipog\", which is reserved for Wollipog's orchestration tools; rename that server to use the Orchestrator role");
    }
    // The general MCP config is re-appended below; removing it first keeps resume argv identical.
    const generalMcpConfig = agentControlMcpConfigPath(host.configDir, spec.sessionId);
    for (let i = spec.args.length - 2; i >= 0; i--) {
      if (spec.args[i] === "--mcp-config" && spec.args[i + 1] === generalMcpConfig) spec.args.splice(i, 2);
    }
    spec.args.push(...additiveOrchestratorLaunchArgs(spec.driver, {
      ...runnerReentryCommand(host, "--agent-control-mcp"),
      env: {
        ...transportEnv,
        [ORCHESTRATOR_ENV_KEY]: "orchestrator",
      },
      ...(memory ? { forwardEnv: true } : {}),
    }, orchestratorProjectPaths, integrationIsolation));
  } else if (orchestrator) {
    spec.env[ORCHESTRATOR_ENV_KEY] = "orchestrator";
    const mcp = {
      ...runnerReentryCommand(host, "--agent-control-mcp"),
      env: {
        ...transportEnv,
        [ORCHESTRATOR_ENV_KEY]: "orchestrator",
      },
      ...(memory ? { forwardEnv: true } : {}),
    };
    if ((spec.driver ?? "acp") === "acp") {
      const server: AcpMcpStdioServer = {
        type: "stdio",
        name: "wollipog",
        command: mcp.command,
        args: [...mcp.args],
        env: Object.fromEntries(Object.keys(mcp.env).map((name) => [name, { fromEnv: name }])),
      };
      // Ambient/user ACP context is not part of the audited boundary. The sole MCP definition is
      // materialized from runner-owned environment references immediately before session/new.
      spec.acpSessionContext = {
        mcpServers: [server],
        ...(orchestratorProjectPaths.length ? { additionalDirectories: orchestratorProjectPaths } : {}),
      };
    } else {
      spec.args = stripOrchestratorLaunchArgs(spec.args, spec.driver, runnerOwnedClaudeSettings);
      spec.args.push(...orchestratorLaunchArgs(spec.driver, mcp, orchestratorProjectPaths, strictProjectIsolation));
      if (spec.driver === "pi") {
        spec.args.push("--extension", piAgentControlExtensionPath(host.configDir, spec.sessionId));
        // The preset excludes bash/edit/write and disables discovery, so the extension restores the
        // read-only inspection tools. The additive role keeps the user's own inventory instead.
        spec.env[PI_ORCHESTRATOR_PRESET_TOOLS_ENV] = "1";
      }
    }
  } else if (spec.driver === "acp" && config.onAntigravityMcp) {
    // The general adapter reads its role from the environment. Override any inherited marker.
    spec.env[ORCHESTRATOR_ENV_KEY] = "";
    config.onAntigravityMcp({
      type: "stdio",
      name: "wollipog",
      ...runnerReentryCommand(host, "--agent-control-mcp"),
      // The stdio process uses the same session credential and control-plane policies as the
      // CLI. Do not pass the FIFO: that transport is for a command under the provider's sandbox.
      env: Object.fromEntries([...Object.keys(transportEnv), ORCHESTRATOR_ENV_KEY].map((name) => [name, { fromEnv: name }])),
    });
  }

  if (spec.driver === "claude-code") {
    const file = agentControlMcpConfigPath(host.configDir, spec.sessionId);
    writeMcpConfig(file, runnerReentryCommand(host, "--agent-control-mcp"), {
      ...transportEnv,
      ...(orchestrator ? { [ORCHESTRATOR_ENV_KEY]: "orchestrator" } : {}),
      ...(uiEvidenceReviewer ? { [ORCHESTRATOR_ENV_KEY]: UI_EVIDENCE_REVIEWER_PRESET } : {}),
    });
    let already = false;
    for (let i = 0; i < spec.args.length - 1; i++) {
      if (spec.args[i] === "--mcp-config" && spec.args[i + 1] === file) already = true;
    }
    if (!already) spec.args.push("--mcp-config", file);
  }
  if (codexDriver && !orchestrator && host.readCodexMcpInventory) {
    return provisionSessionCodexMcp(spec, {
      ...runnerReentryCommand(host, "--agent-control-mcp"),
      env: { ...transportEnv, [SESSION_CODEX_MCP_MARKER]: "1" },
      ...(memory ? { forwardEnv: true } : {}),
    }, host.readCodexMcpInventory, log, config.onProcess);
  }
  log(`agent control ${spec.sessionId}: CLI${["claude-code", "pi"].includes(spec.driver ?? "") ||
    (spec.driver === "acp" && (orchestrator || config.onAntigravityMcp)) ? " and MCP" : ""} provisioned`);
  if (codexDriver && orchestrator && host.readCodexMcpInventory) {
    return provisionOrchestratorCodexDirectTools(spec, presetPermissions && strictProjectIsolation,
      host.readCodexMcpInventory, log, config.onProcess, config.signal);
  }
}

type CodexInventoryLaunch = Pick<SessionLaunchSpec, "sessionId" | "command" | "args" | "env" | "context"> &
  Partial<Pick<SessionLaunchSpec, "workspacePath">> & { repoPath?: string; worktreePath?: string | null };

/** `codex mcp list --json` for `args` at `cwd`, parsed; `null` when the read fails or its output is
 * not that inventory. */
function codexInventoryReader(
  spec: CodexInventoryLaunch,
  cwd: string,
  read: typeof readCodexMcpInventory,
  onProcess?: (proof: Promise<boolean>) => void,
  signal?: AbortSignal,
): (args: string[], env?: Record<string, string>) => Promise<ReturnType<typeof parseCodexMcpInventory>> {
  return async (args, env = spec.env) => {
    if (read !== readCodexMcpInventory) onProcess?.(Promise.resolve(false));
    try {
      return parseCodexMcpInventory(await read({ command: spec.command, args, env, context: spec.context, onProcess, signal }, cwd));
    } catch { return null; }
  };
}

const CODEX_DIRECT_ONLY_KEY = "direct_only_tool_namespaces";

/**
 * Whether the launch arguments, or a Codex configuration file this runner can read, already name
 * `direct_only_tool_namespaces`. Codex replaces an array named by a `-c` override rather than
 * merging into it, so adding `CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING` would silently drop namespaces
 * the user chose. The runner keeps their list instead (#4023). The files are the ones Codex layers:
 * the Codex home's `config.toml`, each `.codex/config.toml` from the launch directory up, and the
 * system and managed files under `/etc/codex`. They are searched for the key's name and nothing is
 * logged from them. A mention anywhere, including a profile or a comment, counts, so the runner can
 * only ever add less. Project files are searched from the launch directory and from every directory
 * a `-C`/`--cd` argument names, because Codex reads its project configuration from the latter.
 */
function codexConfigFiles(
  spec: CodexInventoryLaunch,
  cwd: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const env = { ...hostEnv, ...spec.env };
  const files = [
    join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "config.toml"),
    "/etc/codex/config.toml",
    "/etc/codex/managed_config.toml",
  ];
  for (const start of [cwd, ...codexDirectoryArgs(spec.args)]) {
    for (let dir = resolve(cwd, start); ; dir = dirname(dir)) {
      files.push(join(dir, ".codex", "config.toml"));
      if (dirname(dir) === dir) break;
    }
  }
  return files;
}

function codexConfigNamesDirectOnlyNamespaces(
  spec: CodexInventoryLaunch,
  cwd: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  if (spec.args.some((arg) => arg.includes(CODEX_DIRECT_ONLY_KEY))) return true;
  return codexConfigFiles(spec, cwd, hostEnv).some((file) => {
    try { return readFileSync(file, "utf8").includes(CODEX_DIRECT_ONLY_KEY); } catch { return false; }
  });
}

const SESSION_CODEX_MCP_CACHE_TTL_MS = 60_000;
const MAX_SESSION_CODEX_MCP_CACHE_ENTRIES = 128;
interface SessionCodexMcpCacheEntry {
  mode: "direct" | "entry_only" | "refused";
  refusalReason?: string;
  expiresAt: number;
}
const sessionCodexMcpCache = new Map<string, SessionCodexMcpCacheEntry>();

function pruneSessionCodexMcpCache(now: number): void {
  for (const [key, entry] of sessionCodexMcpCache) {
    if (now >= entry.expiresAt) sessionCodexMcpCache.delete(key);
  }
  while (sessionCodexMcpCache.size > MAX_SESSION_CODEX_MCP_CACHE_ENTRIES) {
    const oldest = sessionCodexMcpCache.keys().next().value;
    if (oldest === undefined) break;
    sessionCodexMcpCache.delete(oldest);
  }
}

function getSessionCodexMcpCache(key: string, now = Date.now()): SessionCodexMcpCacheEntry | undefined {
  pruneSessionCodexMcpCache(now);
  return sessionCodexMcpCache.get(key);
}

function setSessionCodexMcpCache(key: string, entry: SessionCodexMcpCacheEntry, now = Date.now()): void {
  sessionCodexMcpCache.delete(key);
  sessionCodexMcpCache.set(key, entry);
  pruneSessionCodexMcpCache(now);
}

/** Testing seam for Codex MCP cache eviction and bounds. */
export const sessionCodexMcpCacheForTests = {
  get: getSessionCodexMcpCache,
  set: setSessionCodexMcpCache,
  size: () => sessionCodexMcpCache.size,
  clear: () => sessionCodexMcpCache.clear(),
  ttlMs: SESSION_CODEX_MCP_CACHE_TTL_MS,
  maxEntries: MAX_SESSION_CODEX_MCP_CACHE_ENTRIES,
};

function statFingerprint(path: string): string {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}`;
  } catch {
    return "missing";
  }
}

function sessionCodexMcpCacheKey(
  spec: CodexInventoryLaunch,
  cwd: string,
  mcpCommand: string,
  userList: boolean,
): string {
  const ctx = spec.context ?? { kind: "native" as const };
  const files = codexConfigFiles(spec, cwd);
  return [
    ctx.kind,
    ctx.kind === "wsl" ? ctx.distro : "",
    spec.command,
    ctx.kind === "native" ? statFingerprint(spec.command) : "",
    mcpCommand,
    String(userList),
    cwd,
    JSON.stringify(spec.args),
    ...files.map((file) => `${file}=${statFingerprint(file)}`),
  ].join("\u0000");
}

/** Every directory a Codex `-C <dir>`, `-C<dir>`, `--cd <dir>` or `--cd=<dir>` argument names. */
function codexDirectoryArgs(args: readonly string[]): string[] {
  const dirs: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if ((arg === "-C" || arg === "--cd") && typeof args[index + 1] === "string") dirs.push(args[++index]!);
    else if (arg.startsWith("--cd=")) dirs.push(arg.slice("--cd=".length));
    else if (arg.startsWith("-C") && arg.length > 2) dirs.push(arg.slice(arg[2] === "=" ? 3 : 2));
  }
  return dirs;
}

/** Why a launch carries its `wollipog` entry without `CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING`. */
function directToolsSkipped(userList: boolean): string {
  return userList
    ? `the Codex configuration already sets ${CODEX_DIRECT_ONLY_KEY}, which is kept; add "mcp__wollipog" to it to keep the wollipog tools out of code mode`
    : "this Codex installation did not load the setting that keeps the wollipog tools out of code mode";
}

/**
 * Keep an Orchestrator's `wollipog` tools out of Codex code mode (#4023), which matters most there:
 * a supervising Orchestrator waits on its children's merge queues. Its entry is part of the launch
 * already, so this adds only `CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING`, and only when Codex still loads
 * the launch with it and no user list would be replaced. Any other result leaves the launch exactly
 * as it was, so a Codex without the setting starts as it did before.
 *
 * A preset Orchestrator with Strict Project Isolation is launched from a session scratch directory
 * that is chosen after this runs, so neither the inventory read nor the configuration search can
 * see the directory Codex will actually read. It goes without the setting (`scratchLaunch`).
 */
async function provisionOrchestratorCodexDirectTools(
  spec: CodexInventoryLaunch,
  scratchLaunch: boolean,
  read: typeof readCodexMcpInventory,
  log: (message: string) => void,
  onProcess?: (proof: Promise<boolean>) => void,
  signal?: AbortSignal,
): Promise<void> {
  const candidate = withCodexDirectWollipogTools(spec.args);
  const cwd = spec.worktreePath ?? spec.repoPath ?? spec.workspacePath;
  if (candidate.length === spec.args.length) return;
  if (scratchLaunch || !cwd) {
    log(`agent control ${spec.sessionId}: wollipog tools left as Codex offers them (the launch directory is not known yet, so its Codex configuration cannot be checked)`);
    return;
  }
  const userList = codexConfigNamesDirectOnlyNamespaces(spec, cwd);
  const loaded = !userList &&
    (await codexInventoryReader(spec, cwd, read, onProcess, signal)(candidate))?.find((server) => server.name === "wollipog");
  if (!loaded || !loaded.enabled) {
    log(`agent control ${spec.sessionId}: wollipog tools left as Codex offers them (${directToolsSkipped(userList)})`);
    return;
  }
  spec.args = candidate;
}

/**
 * Give a Codex session without the Orchestrator role the general `wollipog` MCP server (#3123), so
 * `wait_pull_request` blocks inside one tool call instead of a shell command Codex keeps checking on
 * through the model. Claude sessions already receive the same server through `--mcp-config`.
 *
 * The entry is added only when Codex itself shows it is safe, from two reads of
 * `codex mcp list --json` at the launch directory:
 *
 *   1. Without the entry, no server named `wollipog` may exist. A user's own server under that name
 *      is kept: a dotted `-c` override merges into it rather than replacing it, so injecting would
 *      corrupt it, and for a `url` server Codex refuses to load its configuration at all (measured
 *      on codex-cli 0.162.1: "url is not supported for stdio").
 *   2. With the entry, Codex must load it as an enabled server running the runner's command with
 *      `CODEX_WOLLIPOG_MCP_TOOL_TIMEOUT_SEC`. Anything else (an older Codex, a managed policy) leaves
 *      the launch as it was.
 *
 * The second read includes `CODEX_DIRECT_WOLLIPOG_TOOLS_SETTING` directly after the entry, so the
 * tools stay out of Codex code mode (#4023). A Codex that refuses that setting is read once more
 * with the entry alone, which then launches exactly as before. So is a launch whose configuration
 * already has its own `direct_only_tool_namespaces`, which the setting would replace.
 *
 * Every refusal keeps the launch unchanged and the CLI available, and the runner log says why.
 */
async function provisionSessionCodexMcp(
  spec: CodexInventoryLaunch,
  mcp: Parameters<typeof sessionCodexMcpServerArg>[0],
  read: typeof readCodexMcpInventory,
  log: (message: string) => void,
  onProcess?: (proof: Promise<boolean>) => void,
): Promise<void> {
  const keepCliOnly = (reason: string): void =>
    log(`agent control ${spec.sessionId}: CLI provisioned; wollipog MCP server not added (${reason})`);
  if (reservedCodexMcpNameCollision(spec.args)) {
    return keepCliOnly("the launch arguments already configure a server named wollipog");
  }
  const cwd = spec.worktreePath ?? spec.repoPath ?? spec.workspacePath;
  if (!cwd) return keepCliOnly("the launch has no working directory to read Codex configuration from");
  const entry = sessionCodexMcpServerArg(mcp);
  const env = { ...spec.env, [SESSION_CODEX_MCP_MARKER]: "1" };
  const withEntry = [...spec.args, "-c", entry];
  const userList = codexConfigNamesDirectOnlyNamespaces(spec, cwd);
  const direct = userList ? null : withCodexDirectWollipogTools(withEntry);
  // Only cache for the default real CLI reader (never injected test readers), keyed by the Codex
  // binary stat and every config.toml along the lookup chain so config/CLI edits invalidate at once.
  const canCache = read === readCodexMcpInventory && (spec.context?.kind ?? "native") === "native";
  const cacheKey = canCache ? sessionCodexMcpCacheKey(spec, cwd, mcp.command, userList) : "";
  if (canCache) {
    const cached = getSessionCodexMcpCache(cacheKey);
    if (cached) {
      if (cached.mode === "refused") return keepCliOnly(cached.refusalReason ?? "this Codex installation did not load the entry as configured");
      spec.env = env;
      spec.args = cached.mode === "direct" && direct ? direct : withEntry;
      log(`agent control ${spec.sessionId}: CLI and MCP provisioned${cached.mode === "direct" ? "" : ` (${directToolsSkipped(userList)})`}`);
      return;
    }
  }
  const inventory = codexInventoryReader(spec, cwd, read, onProcess);
  const existing = await inventory(spec.args);
  if (!existing) return keepCliOnly("the Codex MCP inventory could not be read");
  if (existing.some((server) => server.name === "wollipog")) {
    const reason = "the user's own MCP server named wollipog is kept";
    if (canCache) {
      const now = Date.now();
      setSessionCodexMcpCache(cacheKey, { mode: "refused", refusalReason: reason, expiresAt: now + SESSION_CODEX_MCP_CACHE_TTL_MS }, now);
    }
    return keepCliOnly(reason);
  }
  const loads = async (args: string[]) => {
    const added = (await inventory(args, env))?.find((server) => server.name === "wollipog");
    return !!added?.enabled && added.command === mcp.command &&
      added.toolTimeoutSec === CODEX_WOLLIPOG_MCP_TOOL_TIMEOUT_SEC;
  };
  const args = direct && await loads(direct) ? direct : await loads(withEntry) ? withEntry : null;
  if (!args) {
    const reason = "this Codex installation did not load the entry as configured";
    if (canCache) {
      const now = Date.now();
      setSessionCodexMcpCache(cacheKey, { mode: "refused", refusalReason: reason, expiresAt: now + SESSION_CODEX_MCP_CACHE_TTL_MS }, now);
    }
    return keepCliOnly(reason);
  }
  if (canCache) {
    const now = Date.now();
    setSessionCodexMcpCache(cacheKey, {
      mode: args === direct ? "direct" : "entry_only",
      expiresAt: now + SESSION_CODEX_MCP_CACHE_TTL_MS,
    }, now);
  }
  spec.env = env;
  spec.args = args;
  log(`agent control ${spec.sessionId}: CLI and MCP provisioned${args === direct ? "" : ` (${directToolsSkipped(userList)})`}`);
}

export function removeAgentControlFiles(sessionId: string, configDir: string): void {
  wslLaunches.delete(sessionId);
  agentControlOwners.delete(sessionId);
  agentControlMemory.delete(sessionId);
  unacknowledgedRegistrations.delete(sessionId);
  registrationAnswers.delete(sessionId);
  for (const file of [
    agentControlTokenPath(configDir, sessionId),
    agentControlRelayKeyPath(configDir, sessionId),
    agentControlMcpConfigPath(configDir, sessionId),
    agentControlReadyPath(configDir, sessionId),
    piAgentControlExtensionPath(configDir, sessionId),
    agentControlCliPath(configDir, sessionId),
    assistantMcpConfigPath(configDir, sessionId),
  ]) {
    try { rmSync(file, { force: true }); } catch { /* Best effort after session deletion. */ }
  }
}

/**
 * Remove what an abandoned launch provisioned for a session deleted while the launch prepared
 * (#1735). Deletion removes this state itself, but a launch still awaiting its preparation can write
 * it again afterwards. A session that still exists keeps its state, which its structured provider
 * may be using, and so does a session a later launch has provisioned since. Never throws: the
 * caller is already reporting why the launch stopped.
 */
export async function releaseDeletedSessionAgentControl(
  launch: { sessionId: string; owner: object },
  dependencies: {
    configDir: string;
    isDeleted(sessionId: string): boolean;
    /** Close the session's provider-mode relays, which are opened before the credential exists. */
    closeRelays(sessionId: string): Promise<unknown>;
    log(message: string): void;
  },
): Promise<void> {
  const { sessionId, owner } = launch;
  try {
    if (!dependencies.isDeleted(sessionId)) return;
    const current = agentControlOwners.get(sessionId);
    if (current && current !== owner) return;
    removeAgentControlFiles(sessionId, dependencies.configDir);
    await dependencies.closeRelays(sessionId);
  } catch (error) {
    dependencies.log(`agent control ${sessionId}: cleanup after deletion failed: ${
      error instanceof Error ? error.message : String(error)}`);
  }
}

/** Startup cleanup: active sessions re-provision before launch, while terminal/orphaned secrets
 * must not survive runner restarts as live-looking credential material. */
export function sweepAgentControlFiles(configDir: string): number {
  if (!existsSync(configDir)) return 0;
  let removed = sweepAgentControlFifoRelays(agentControlFifoRelayBase(configDir));
  for (const entry of readdirSync(configDir, { withFileTypes: true })) {
    if (!entry.isFile() ||
        !([".token", ".relay-key", ".mcp.json", ".assistant-mcp.json", ".ready", ".cli", PI_AGENT_CONTROL_EXTENSION_SUFFIX].some((suffix) => entry.name.endsWith(suffix)) ||
          STAGED_AGENT_CONTROL_FILE_PATTERN.test(entry.name))) continue;
    rmSync(join(configDir, entry.name), { force: true });
    removed++;
  }
  return removed;
}

/** Publish the exact hash acknowledgement atomically. CLI/MCP callers verify it against their
 * token before issuing the first HTTP request, closing the runner-socket/HTTP race. */
export function markAgentControlCredentialReady(configDir: string, sessionId: string, tokenHash: string): void {
  if (!/^[0-9a-f]{64}$/u.test(tokenHash)) throw new Error("invalid agent-control credential hash");
  const memory = agentControlMemory.get(sessionId);
  if (memory) {
    if (memory.tokenHash !== tokenHash) {
      throw new Error("agent-control acknowledgement does not match the active token");
    }
    memory.ready = true;
    unacknowledgedRegistrations.delete(sessionId);
    removeAgentControlCredentialFiles(configDir, sessionId);
    return;
  }
  const token = readFileSync(agentControlTokenPath(configDir, sessionId), "utf8").trim();
  if (createHash("sha256").update(token).digest("hex") !== tokenHash) {
    throw new Error("agent-control acknowledgement does not match the active token");
  }
  protectedWrite(agentControlReadyPath(configDir, sessionId), tokenHash);
  unacknowledgedRegistrations.delete(sessionId);
}

/** Apply the socket answer before resolving any launch waiter. */
export function applyAgentControlRegistrationAnswer(
  configDir: string,
  message: AgentControlCredentialRegisteredMessage,
): "stale" | "ready" | "suspended" | "rejected" {
  const { sessionId, tokenHash } = message;
  if (isStaleAgentControlAnswer(configDir, sessionId, tokenHash)) return "stale";
  if (message.accepted) {
    markAgentControlCredentialReady(configDir, sessionId, tokenHash);
    return "ready";
  }
  // A temporary refusal neither opens a launch fence nor retires the live binding.
  // Its recovery registration stays queued for the next retry.
  if (message.retryAfterRoleConversion === true) {
    const registration = unacknowledgedRegistrations.get(sessionId);
    if (!registration) return "stale"; // A prior answer already settled the retry.
    if (registration.recovery) return "suspended";
  }
  markAgentControlCredentialRejected(configDir, sessionId);
  return "rejected";
}

/** A rejected binding cannot remain callable or be accidentally reused on resume. */
export function markAgentControlCredentialRejected(configDir: string, sessionId: string): void {
  removeAgentControlFiles(sessionId, configDir);
}
