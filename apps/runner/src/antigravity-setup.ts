/** Google Antigravity setup on this runner (protocol v403, Refs #4780).
 *
 * Checks the `agy` CLI, verifies the runner's sign-in by opening (and immediately discarding) an
 * ACP session in a private empty directory, and supervises Google's remote `agy acp --login`
 * paste-code sign-in. Since protocol v404 it also installs and updates a managed copy on a person's
 * explicit request (`antigravity-install.ts`): staged, verified against Google's manifest,
 * validated, then activated atomically, keeping the last working version on any failure.
 *
 * Resolution prefers a working managed copy. An operator-installed `agy` on PATH is used when
 * there is no managed copy, or when the managed copy fails its version check, and stays untouched.
 *
 * Everything here runs in one credential context (`antigravityCredentialContext`), so setup,
 * readiness checks and, once Antigravity sessions exist (#4779), session launch see the same
 * account. Antigravity keeps its sign-in in the OS keyring of the runner's user, which every
 * process of that user shares, so the context is a shared sign-in, never a per-account one.
 *
 * The CLI's sign-in output, exit codes and session errors are undocumented. They are verified
 * here only against credential-free fixtures, so every unrecognized outcome fails closed to
 * `sign_in_required` or `verification_failed`; nothing but a confirmed session reports `ready`. */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import type {
  AntigravityInstallFailure,
  AntigravityInstallOperationView,
  AntigravityInstallStage,
  AntigravityManagedInstallView,
  AntigravityManagedRelease,
  AntigravitySetupFailure,
  AntigravitySetupView,
  AntigravitySignInFailure,
  AntigravitySignInView,
} from "@wollipog/protocol";
import { antigravityVersionNewer, safeAntigravitySignInUrl } from "@wollipog/protocol";
import {
  ANTIGRAVITY_EXECUTABLE_NAME,
  AntigravityInstallError,
  AntigravityManagedStore,
  type AntigravityActivation,
  antigravityReleasePlatform,
  detectAntigravityMusl,
  downloadAntigravityArchive,
  extractAntigravityBinary,
  resolveAntigravityRelease,
  type AntigravityFetch,
  type AntigravityReleaseSource,
} from "./antigravity-install.js";
import { acpInitializeRequest, negotiateAcpInitialize } from "./acp-contract.js";
import { isAgentAuthRequiredError } from "./acp.js";
import { normalizeAcpConfigOptions, optionForCategory } from "./acp-session-state.js";
import { executableTargetIdentity, resolveNativeCandidates } from "./discovery/resolve.js";
import { JsonRpcPeer } from "./jsonrpc.js";
import { killTreeAndWait, spawnAgent, trackPendingKill, type AgentProcess } from "./spawn.js";
import { AntigravityLaunchLedger, type VerifiedAntigravityLaunch } from "./antigravity-launch-ledger.js";

/** Ambient settings that would let the CLI pick another account or billing route than the
 * runner's own Google sign-in: an API key (with `modelProvider: gemini`), a custom endpoint, or
 * Application Default Credentials and their Cloud project. */
export const ANTIGRAVITY_AMBIENT_CREDENTIAL_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "AGY_ADC_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
] as const;
export const ANTIGRAVITY_AMBIENT_CREDENTIAL_PREFIXES = ["GOOGLE_CLOUD_"] as const;

/** How every Antigravity process on this runner is launched. `scrubInheritedEnv` is passed to
 * `spawnAgent`, which also drops the runner's own credentials. */
export interface AntigravityCredentialContext {
  env: Record<string, string>;
  scrubInheritedEnv: string[];
  credentialStore: "shared_os_keyring";
}

/** Google's switch for the CLI's background self-updater. Wollipog owns a managed copy's updates,
 * so the managed copy always runs with it; a copy on PATH keeps its own behavior. */
export const ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";

/** The one credential context for setup, readiness checks and (with #4779) session launch: the
 * runner user's own HOME and OS keyring, without ambient credentials. `managed` is set when the
 * executable is Wollipog's managed copy, which then runs with its self-updater off. Windows
 * matches names in any case; this runs only on Linux and macOS (see
 * `antigravitySetupPlatformSupported`). */
export function antigravityCredentialContext(
  inherited: NodeJS.ProcessEnv = process.env,
  options: { managed?: boolean } = {},
): AntigravityCredentialContext {
  const prefixed = Object.keys(inherited).filter((name) =>
    ANTIGRAVITY_AMBIENT_CREDENTIAL_PREFIXES.some((prefix) => name.startsWith(prefix)));
  return {
    env: options.managed ? { [ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV]: "true" } : {},
    scrubInheritedEnv: [...new Set([...ANTIGRAVITY_AMBIENT_CREDENTIAL_ENV, ...prefixed])],
    credentialStore: "shared_os_keyring",
  };
}

/** Session services a staged release must not reach while it is validated: the user's runtime
 * folder, session bus (and with it the desktop keyring), agent sockets and display. */
export const ANTIGRAVITY_VALIDATION_SCRUBBED_ENV = [
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_AUTH_SOCK",
  "GPG_AGENT_INFO",
  "GNOME_KEYRING_CONTROL",
  "GNOME_KEYRING_PID",
  "KRB5CCNAME",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
] as const;

/** The context a staged release is validated in, before it is activated: the managed context with
 * HOME, the XDG folders (the runtime folder included) and TMPDIR inside the install's private
 * scratch folder, and without the session bus, agent sockets or display. A release that is not yet
 * trusted therefore doesn't use the runner user's files, keyring or sign-in in the ordinary course.
 * It still runs as that user with no operating-system sandbox; the archive's SHA-512 from Google's
 * manifest is what establishes that it is Google's build. */
export function antigravityValidationContext(scratch: string, inherited: NodeJS.ProcessEnv = process.env): AntigravityCredentialContext {
  const managed = antigravityCredentialContext(inherited, { managed: true });
  return {
    ...managed,
    scrubInheritedEnv: [...new Set([...managed.scrubInheritedEnv, ...ANTIGRAVITY_VALIDATION_SCRUBBED_ENV])],
    env: {
      ...managed.env,
      HOME: scratch,
      XDG_RUNTIME_DIR: scratch,
      XDG_CONFIG_HOME: join(scratch, "config"),
      XDG_CACHE_HOME: join(scratch, "cache"),
      XDG_DATA_HOME: join(scratch, "data"),
      XDG_STATE_HOME: join(scratch, "state"),
      TMPDIR: scratch,
    },
  };
}

/** Setup from Connections supports native Linux and macOS runners. Windows paths, shims and its
 * credential store have not been verified, so they keep the terminal setup. */
export function antigravitySetupPlatformSupported(platform: NodeJS.Platform): boolean {
  return platform === "linux" || platform === "darwin";
}

const VERSION_TIMEOUT_MS = 10_000;
const HELP_TIMEOUT_MS = 20_000;
const INSTALLER_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 20 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const SESSION_TIMEOUT_MS = 30_000;
const EFFORT_DISCOVERY_TIMEOUT_MS = 5_000;
const EFFORT_DISCOVERY_RESTORE_MS = 1_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const SIGN_IN_LINK_TIMEOUT_MS = 15_000;
/** Delays before the automatic re-checks that follow a check that timed out (#5152). A timeout
 * says nothing about the installation or its sign-in, and the first check after a runner restart
 * can time out while the machine is still busy starting. The first re-check comes soon enough to
 * finish inside an upgrade's 90-second readiness window; the bound keeps a persistent timeout
 * visible instead of probing forever. */
export const ANTIGRAVITY_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000];
const OUTPUT_LIMIT = 64 * 1024;
const CODE_LIMIT = 4_096;
const MODEL_LIMIT = 64;
// A link counts only once a terminator follows it: output arrives in chunks, and a link cut at a
// chunk's end is still a valid URL, just the wrong one.
const COMPLETE_URL_PATTERN = /https:\/\/[^\s<>"'\u0000-\u001f\u007f]+(?=[\s<>"'\u0000-\u001f\u007f])/giu;
const ANSI_ESCAPE_PATTERN = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~])|\u009b[0-?]*[ -/]*[@-~]/gu;
const VERSION_PATTERN = /(?:^|[^0-9A-Za-z.])v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.+_-]+)?)/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

/** Outcome of the access check. `models` is set only for `ready`. */
export type AntigravityAccessResult =
  | { status: "ready"; models: Array<{ id: string; name: string }>; modelEfforts: AntigravityModelEfforts;
      observedAt: number; tier?: string }
  | { status: "sign_in_required" }
  | { status: "verification_failed"; failure: AntigravitySetupFailure; timedOutStep?: "handshake" | "session" };

export type AntigravityModelEfforts = ReadonlyMap<string, readonly string[]>;

export interface AntigravityProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  context: AntigravityCredentialContext;
  spawn: typeof spawnAgent;
}

function launch(options: AntigravityProcessOptions): AgentProcess {
  return options.spawn({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.context.env,
    scrubInheritedEnv: options.context.scrubInheritedEnv,
    windowsShell: false,
  });
}

/** Text without its escape sequences. An escape still arriving at the end (a chunk cut after ESC
 * or inside a CSI) is dropped with everything after it, so it can neither show nor end a link:
 * the rest of the link arrives with the sequence's remainder. */
function stripAnsi(value: string): string {
  const stripped = value.replace(ANSI_ESCAPE_PATTERN, "");
  const incompleteOsc = stripped.indexOf("\u001b]");
  const complete = incompleteOsc < 0 ? stripped : stripped.slice(0, incompleteOsc);
  return complete.replace(/(?:\u001b(?:\[[0-?]*[ -/]*)?|\u009b[0-?]*[ -/]*)$/u, "");
}

/** The version `agy --version` printed, or undefined when it printed nothing recognizable. */
export function parseAntigravityVersion(output: string): string | undefined {
  const match = stripAnsi(output.slice(0, 4_096)).match(VERSION_PATTERN)?.[1];
  return match && match.length <= 64 ? match : undefined;
}

/** The first complete, credential-free HTTPS link in sign-in output, trimmed of trailing
 * punctuation. A link still at the end of the output may be cut short, so it is not one yet. */
export function parseAntigravitySignInUrl(output: string): string | undefined {
  for (const candidate of stripAnsi(output).match(COMPLETE_URL_PATTERN) ?? []) {
    const trimmed = candidate.replace(/[),.;]+$/u, "");
    if (safeAntigravitySignInUrl(trimmed)) return trimmed;
  }
  return undefined;
}

function boundedText(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !CONTROL.test(value) ? value : undefined;
}

/** The models an ACP `session/new` response advertises: the stable `model` select config option,
 * else the session model state some agents send. Bounded and deduplicated. */
export function advertisedAntigravityModels(response: unknown): Array<{ id: string; name: string }> {
  const models: Array<{ id: string; name: string }> = [];
  const ids = new Set<string>();
  const add = (rawId: unknown, rawName: unknown) => {
    const id = boundedText(rawId, 256);
    if (!id || ids.has(id) || models.length >= MODEL_LIMIT) return;
    ids.add(id);
    // A nameless model is shown by its id, cut to the 160 characters a name may have.
    models.push({ id, name: boundedText(rawName, 160) ?? (id.length <= 160 ? id : `${id.slice(0, 159)}…`) });
  };
  const value = response && typeof response === "object" ? response as Record<string, unknown> : {};
  const option = optionForCategory(normalizeAcpConfigOptions(value.configOptions), "model");
  if (option) {
    for (const candidate of option.options) add(candidate.value, candidate.name);
    return models;
  }
  const state = value.models && typeof value.models === "object" ? value.models as Record<string, unknown> : {};
  if (Array.isArray(state.availableModels)) {
    for (const candidate of state.availableModels) {
      if (candidate && typeof candidate === "object") {
        const model = candidate as Record<string, unknown>;
        add(model.modelId, model.name);
      }
    }
  }
  return models;
}

/** ACP describes thought_level for the active model. Use the same disposable session to inspect
 * each model, attributing an effort list only after the provider confirms the model in its reply. */
async function discoverAntigravityEfforts(
  peer: JsonRpcPeer,
  sessionId: string,
  response: unknown,
  models: ReadonlyArray<{ id: string }>,
  now: () => number,
): Promise<AntigravityModelEfforts> {
  const readOptions = (result: unknown) => normalizeAcpConfigOptions(
    (result as { configOptions?: unknown } | null)?.configOptions,
  );
  const efforts = new Map<string, string[]>();
  const initial = readOptions(response);
  const model = optionForCategory(initial, "model");
  if (!model) return efforts;

  const remember = (id: string, options: ReturnType<typeof readOptions>) => {
    if (optionForCategory(options, "model")?.currentValue !== id) return;
    const levels = optionForCategory(options, "thought_level")?.options
      .map(({ value }) => value)
      .filter((value) => value.length <= 64 && value === value.trim());
    if (levels?.length) efforts.set(id, levels);
  };
  if (models.some(({ id }) => id === model.currentValue)) remember(model.currentValue, initial);

  const deadlineAt = now() + EFFORT_DISCOVERY_TIMEOUT_MS;
  const probeDeadline = deadlineAt - EFFORT_DISCOVERY_RESTORE_MS;
  let attemptedSwitch = false;
  const select = (value: string, deadlineAt: number) =>
    peer.request("session/set_config_option", { sessionId, configId: model.id, value }, { deadlineAt });
  for (const { id } of models) {
    if (now() >= probeDeadline) break;
    if (id === model.currentValue) continue;
    attemptedSwitch = true;
    try {
      const updated = await select(id, probeDeadline);
      remember(id, readOptions(updated));
    } catch (error) {
      if (timedOut(error)) break;
      // One rejected model does not invalidate the account or a confirmed list for another model.
    }
  }
  // Leave the disposable session on its original model even if a switch failed to confirm.
  // Restoration is best effort and shares the same overall deadline as discovery.
  if (attemptedSwitch) await select(model.currentValue, deadlineAt).catch(() => undefined);
  return efforts;
}

/** The Google AI subscription tier an ACP `session/new` response reports in `_meta.antigravity.tier`
 * (observed on agy 1.5.14 as `{ name, id, upgradeUri }`). Bounded and stripped of control chars. */
export function advertisedAntigravityTier(response: unknown): string | undefined {
  const root = response && typeof response === "object" ? response as Record<string, unknown> : undefined;
  const meta = root?._meta && typeof root._meta === "object" ? root._meta as Record<string, unknown> : undefined;
  const agy = meta?.antigravity && typeof meta.antigravity === "object" ? meta.antigravity as Record<string, unknown> : undefined;
  const tier = agy?.tier;
  if (typeof tier === "string") return boundedText(tier.trim(), 80);
  if (tier && typeof tier === "object") {
    const name = (tier as Record<string, unknown>).name;
    if (typeof name === "string") return boundedText(name.trim(), 80);
  }
  return undefined;
}

/** Run `agy --version`. Undefined `version` with `ok` means it exited successfully but printed no
 * recognizable version. */
export async function checkAntigravityVersion(
  options: AntigravityProcessOptions & { kill: typeof killTreeAndWait; timeoutMs?: number },
): Promise<{ ok: true; version?: string } | { ok: false; failure: AntigravitySetupFailure }> {
  let child: AgentProcess;
  try { child = launch({ ...options, args: [...options.args, "--version"] }); }
  catch { return { ok: false, failure: "version_check_failed" }; }
  let output = "";
  const capture = (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(0, OUTPUT_LIMIT); };
  child.stdout.on("data", capture);
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdin.end();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await new Promise<number | "timeout" | "error">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs ?? VERSION_TIMEOUT_MS);
    child.once("error", () => resolve("error"));
    child.once("close", (code) => resolve(code ?? 1));
  });
  if (timer) clearTimeout(timer);
  if (outcome === "timeout") {
    await options.kill(child).catch(() => false);
    return { ok: false, failure: "timed_out" };
  }
  if (outcome !== 0) return { ok: false, failure: "version_check_failed" };
  const version = parseAntigravityVersion(output);
  return version ? { ok: true, version } : { ok: true };
}

/** Run `agy acp --help`: the CLI must offer its ACP server. */
export async function checkAntigravityAcpHelp(
  options: AntigravityProcessOptions & { kill: typeof killTreeAndWait; timeoutMs?: number },
): Promise<{ ok: true } | { ok: false; failure: "timed_out" | "failed" }> {
  let child: AgentProcess;
  try { child = launch({ ...options, args: [...options.args, "acp", "--help"] }); }
  catch { return { ok: false, failure: "failed" }; }
  child.stdout.resume();
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdin.end();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await new Promise<number | "timeout" | "error">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs ?? HELP_TIMEOUT_MS);
    child.once("error", () => resolve("error"));
    child.once("close", (code) => resolve(code ?? 1));
  });
  if (timer) clearTimeout(timer);
  if (outcome === "timeout") {
    await options.kill(child).catch(() => false);
    return { ok: false, failure: "timed_out" };
  }
  return outcome === 0 ? { ok: true } : { ok: false, failure: "failed" };
}

/** Start `agy acp` and complete an ACP `initialize` handshake, without a session or sign-in. */
export async function checkAntigravityHandshake(
  options: AntigravityProcessOptions & { kill: typeof killTreeAndWait; timeoutMs?: number; now?: () => number },
): Promise<{ ok: true } | { ok: false; failure: "timed_out" | "failed" }> {
  const now = options.now ?? Date.now;
  let child: AgentProcess;
  try { child = launch({ ...options, args: [...options.args, "acp"] }); }
  catch { return { ok: false, failure: "failed" }; }
  const peer = new JsonRpcPeer(child.stdin, child.stdout);
  child.stderr.resume();
  child.once("error", () => peer.dispose("Antigravity could not be started"));
  child.once("close", () => peer.dispose("Antigravity exited"));
  try {
    const initialize = await peer.request("initialize", acpInitializeRequest() as unknown as Record<string, unknown>,
      { deadlineAt: now() + (options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS), failOnDiscardedRecord: true });
    negotiateAcpInitialize(initialize);
    return { ok: true };
  } catch (error) {
    return { ok: false, failure: timedOut(error) ? "timed_out" : "failed" };
  } finally {
    peer.dispose("Antigravity handshake finished");
    await options.kill(child).catch(() => false);
  }
}

/** Validate a staged release before activation: `--version` prints a version, `acp --help`
 * succeeds and `agy acp` completes an ACP initialize handshake. It runs in the validation context
 * (`antigravityValidationContext`), never with the runner user's HOME. */
export async function validateStagedAntigravity(options: {
  executable: string;
  cwd: string;
  context: AntigravityCredentialContext;
  spawn: typeof spawnAgent;
  kill: typeof killTreeAndWait;
  versionTimeoutMs?: number;
  helpTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  now?: () => number;
}): Promise<{ ok: true; version: string } | { ok: false; failure: "validation_failed" | "timed_out" }> {
  const base = { command: options.executable, args: [], cwd: options.cwd, context: options.context, spawn: options.spawn, kill: options.kill };
  const version = await checkAntigravityVersion({ ...base, timeoutMs: options.versionTimeoutMs });
  if (!version.ok) return { ok: false, failure: version.failure === "timed_out" ? "timed_out" : "validation_failed" };
  if (!version.version) return { ok: false, failure: "validation_failed" };
  const help = await checkAntigravityAcpHelp({ ...base, timeoutMs: options.helpTimeoutMs });
  if (!help.ok) return { ok: false, failure: help.failure === "timed_out" ? "timed_out" : "validation_failed" };
  const handshake = await checkAntigravityHandshake({ ...base, timeoutMs: options.handshakeTimeoutMs, now: options.now });
  if (!handshake.ok) return { ok: false, failure: handshake.failure === "timed_out" ? "timed_out" : "validation_failed" };
  return { ok: true, version: version.version };
}

/** Verify access: ACP initialize, then `session/new` in `cwd` (a private empty directory) with no
 * prompt. The process is terminated after probing model options, which discards the session. An authentication
 * error means the sign-in is missing or expired; anything else that is not a session with at least
 * one advertised model fails verification. */
export async function checkAntigravityAccess(
  options: AntigravityProcessOptions & { kill: typeof killTreeAndWait; handshakeTimeoutMs?: number; sessionTimeoutMs?: number; now?: () => number },
): Promise<AntigravityAccessResult> {
  const now = options.now ?? Date.now;
  let child: AgentProcess;
  try { child = launch({ ...options, args: [...options.args, "acp"] }); }
  catch { return { status: "verification_failed", failure: "handshake_failed" }; }
  const peer = new JsonRpcPeer(child.stdin, child.stdout);
  child.stderr.resume();
  child.once("error", () => peer.dispose("Antigravity could not be started"));
  child.once("close", () => peer.dispose("Antigravity exited"));
  try {
    try {
      const initialize = await peer.request("initialize", acpInitializeRequest() as unknown as Record<string, unknown>,
        { deadlineAt: now() + (options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS), failOnDiscardedRecord: true });
      negotiateAcpInitialize(initialize);
    } catch (error) {
      return timedOut(error) ? { status: "verification_failed", failure: "timed_out", timedOutStep: "handshake" }
        : { status: "verification_failed", failure: "handshake_failed" };
    }
    let response: unknown;
    let observedAt: number;
    try {
      response = await peer.request("session/new", { cwd: options.cwd, mcpServers: [] },
        { deadlineAt: now() + (options.sessionTimeoutMs ?? SESSION_TIMEOUT_MS) });
      observedAt = now();
    } catch (error) {
      if (isAgentAuthRequiredError(error)) return { status: "sign_in_required" };
      return timedOut(error) ? { status: "verification_failed", failure: "timed_out", timedOutStep: "session" }
        : { status: "verification_failed", failure: "session_check_failed" };
    }
    const sessionId = boundedText((response as { sessionId?: unknown } | null)?.sessionId, 1_024);
    const models = advertisedAntigravityModels(response);
    if (!sessionId || models.length === 0) {
      return { status: "verification_failed", failure: "session_check_failed" };
    }
    const tier = advertisedAntigravityTier(response);
    // Keep the observation timestamp from session/new, before optional discovery and cleanup.
    const modelEfforts = await discoverAntigravityEfforts(peer, sessionId, response, models, now);
    return { status: "ready", models, modelEfforts, observedAt, ...(tier ? { tier } : {}) };
  } finally {
    peer.dispose("Antigravity access check finished");
    await options.kill(child).catch(() => false);
  }
}

function timedOut(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { requestTimeout?: unknown }).requestTimeout === true;
}

interface ActiveSignIn {
  view: AntigravitySignInView;
  child: AgentProcess;
  /** Output per stream, kept only until the link is found: each stream frames its own lines. */
  output: { stdout: string; stderr: string };
  /** The link was published. Output is never read again, so nothing printed after it (such as a
   * diagnostic that echoes the submitted code) can be published or reopen the code step. */
  linkPublished: boolean;
  timer: ReturnType<typeof setTimeout>;
  linkTimer?: ReturnType<typeof setTimeout>;
  codeSubmitted: boolean;
  ended: boolean;
}

export interface AntigravitySetupSupervisorOptions {
  /** Runner data directory; private scratch directories and the managed install live under it. */
  dataDir: string;
  onUpdate: (setup: AntigravitySetupView, modelEfforts: AntigravityModelEfforts) => void;
  /** Runner log for install provenance. It never receives the CLI's output or any credential. */
  log?: (message: string) => void;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Whether this Linux machine's C library is musl. Defaults to the installer's own detection. */
  musl?: () => boolean;
  inheritedEnv?: NodeJS.ProcessEnv;
  /** The `agy` executables found for the runner's user, best first. The first one outside the
   * managed folder is the PATH copy. */
  resolveExecutables?: () => Promise<string[]>;
  /** Single-result form of `resolveExecutables`, for tests. */
  resolveExecutable?: () => Promise<string | null>;
  spawn?: typeof spawnAgent;
  kill?: typeof killTreeAndWait;
  now?: () => number;
  fetch?: AntigravityFetch;
  signInTimeoutMs?: number;
  signInLinkTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  sessionTimeoutMs?: number;
  versionTimeoutMs?: number;
  helpTimeoutMs?: number;
  installerTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxArchiveBytes?: number;
  /** Delays before the bounded automatic re-checks after a check times out. Defaults to
   * `ANTIGRAVITY_TRANSIENT_RETRY_DELAYS_MS`; empty turns them off. */
  transientRetryDelaysMs?: readonly number[];
}

/** When a check also reads Google's latest release: on a person's Check Again (`always`), at runner
 * start only when a managed copy exists (`if_managed`), and during bounded metadata refreshes. */
export type AntigravityLatestRefresh = "always" | "if_managed" | "never";

/** The managed install, as the supervisor last read or changed it. */
interface ManagedState {
  active?: AntigravityManagedRelease;
  previousVersion?: string;
  activeCheckFailed?: true;
  latest?: AntigravityManagedInstallView["latest"];
  releaseCheck?: AntigravityManagedInstallView["releaseCheck"];
  pathExecutable?: string;
  operation?: AntigravityInstallOperationView;
}

/** The setup as a control plane older than v404 accepts it: without the managed install fields,
 * which its strict validator would refuse whole. */
export function antigravitySetupForControlPlane(view: AntigravitySetupView, supportsManagedInstall: boolean, supportsOffers = true): AntigravitySetupView {
  if (supportsManagedInstall) {
    if (supportsOffers || !view.managedInstall) return view;
    const { releaseCheck: _check, latest, ...install } = view.managedInstall;
    return { ...view, managedInstall: { ...install, ...(latest ? { latest: { version: latest.version, checkedAt: latest.checkedAt } } : {}) } };
  }
  const { managedInstall: _managed, ...rest } = view;
  if (!rest.executable) return rest;
  const { source: _source, ...executable } = rest.executable;
  return { ...rest, executable };
}

/** Owns this runner's Antigravity setup: one check, at most one sign-in and at most one install at a
 * time, and never a sign-in and an install together. */
export class AntigravitySetupSupervisor {
  private view: AntigravitySetupView;
  // The agent catalog already has a per-model effort field. Keep these out of the setup wire view.
  private modelEfforts: AntigravityModelEfforts = new Map();
  private checking: Promise<AntigravitySetupView> | null = null;
  private signIn: ActiveSignIn | null = null;
  private installing: Promise<void> | null = null;
  /** What session launches may run (#4779): see `antigravity-launch-ledger.ts`. */
  private readonly launches = new AntigravityLaunchLedger();
  /** The executable whose version the last check read, whether or not the sign-in works. */
  private versionChecked: { command: string; version: string; targetIdentity: string; managed: boolean } | null = null;
  /** Executables launches resolved and still need kept (until their agent answers), with counts. */
  private readonly launchesInUse = new Map<string, number>();
  private installAbort: AbortController | null = null;
  private managed: ManagedState = {};
  /** Why the last install failed before its rollback failed too. Once a later restore succeeds,
   * the outcome reads this cause again. */
  private rollbackCause: AntigravityInstallFailure | undefined;
  /** Why the managed copy's version check failed in the last check that fell back to the PATH copy. */
  private managedVersionFailure: AntigravitySetupFailure | undefined;
  private releasePlatformKey: string | null | undefined;
  /** The scheduled automatic re-check after a timed-out check, and how many consecutive timed-out
   * checks have scheduled one. Any other outcome resets the count. */
  private transientRetry: ReturnType<typeof setTimeout> | null = null;
  private transientRetries = 0;
  /** A re-check came due while a sign-in or install ran; it runs once that operation ends. */
  private transientRetryDeferred = false;
  /** Orders Google release lookups: only the newest one records `managed.latest`. */
  private latestToken = 0;
  /** When the running check started, and which step of it timed out: for the runner log only. */
  private checkStartedAt = 0;
  private timedOutStep: "version" | "handshake" | "session" | undefined;
  private stopped = false;
  private readonly store: AntigravityManagedStore;
  private readonly spawn: typeof spawnAgent;
  private readonly kill: typeof killTreeAndWait;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  /** Every `agy` this supervisor started that has not closed yet (checks, sign-in, validation). */
  private readonly running = new Set<AgentProcess>();

  constructor(private readonly options: AntigravitySetupSupervisorOptions) {
    const spawn = options.spawn ?? spawnAgent;
    // A check awaits between its probes and shutdown cannot cancel it, so the probes themselves
    // stop: none starts after shutdown (the launch throws and the check settles as failed), and
    // shutdown hands every one still running to the runner's kill drain.
    this.spawn = ((...args: Parameters<typeof spawnAgent>) => {
      if (this.stopped) throw new Error("The runner is shutting down.");
      const child = spawn(...args);
      this.running.add(child);
      const settled = () => this.running.delete(child);
      child.once("close", settled);
      child.once("error", settled);
      return child;
    }) as typeof spawnAgent;
    this.kill = options.kill ?? killTreeAndWait;
    this.now = options.now ?? Date.now;
    this.platform = options.platform ?? process.platform;
    this.store = new AntigravityManagedStore(join(options.dataDir, "antigravity-managed"));
    this.store.keepInUse(() => [...this.launchesInUse.keys()]);
    this.view = { version: 1, status: "checking", checkedAt: this.now(), credentialStore: "shared_os_keyring" };
    // An activation the runner never verified (it exited mid-update) is undone before anything
    // reads `current`.
    if (antigravitySetupPlatformSupported(this.platform) && this.releasePlatform()) this.recoverPendingActivation();
  }

  current(): AntigravitySetupView {
    const view = structuredClone(this.view);
    if (!antigravitySetupPlatformSupported(this.platform)) return view;
    const managedInstall = this.managedInstallView();
    // While a rollback removes a managed copy, the last report can still name it: it is then no
    // longer the managed release, so it is reported without a source until the next check settles.
    if (view.executable?.source === "managed" && !managedInstall.active) {
      const { source: _source, ...executable } = view.executable;
      view.executable = executable;
    }
    return { ...view, managedInstall };
  }

  /** The credential context for this runner's Antigravity processes. `managed` turns the CLI's
   * self-updater off, as every launch of the managed copy must. */
  credentialContext(managed = false): AntigravityCredentialContext {
    return antigravityCredentialContext(this.options.inheritedEnv ?? process.env, { managed });
  }

  /** What an Antigravity launch runs (#4779): the checked executable and its credential context.
   * Null until a check has found one. The managed path is `current/agy`, so a later update changes
   * what the next launch runs without disturbing one already running. */
  launchTarget(): { command: string; context: AntigravityCredentialContext } | null {
    const executable = this.view.executable;
    if (!executable) return null;
    return { command: executable.path, context: this.credentialContext(executable.source === "managed") };
  }

  /** What a session launch may run right now (#4779): the executable a ready check verified whose
   * activation is committed, with its credential context. A managed copy is named by its resolved
   * generation path, never by the movable `current/agy`; the store keeps that generation through
   * the next update's commit. Null when nothing is verified (a failed check, or a rejected release
   * a rollback could not undo). Synchronous, so a launch resolves it at the moment it spawns. */
  launchableTarget(): {
    command: string;
    version?: string;
    targetIdentity?: string;
    managed: boolean;
    context: AntigravityCredentialContext;
    accessObservedAt: number;
  } | null {
    const verified = this.launches.launchable();
    return verified
      ? {
          command: verified.command,
          ...(verified.version ? { version: verified.version } : {}),
          ...(verified.targetIdentity ? { targetIdentity: verified.targetIdentity } : {}),
          managed: verified.managed,
          context: this.credentialContext(verified.managed),
          accessObservedAt: verified.accessObservedAt,
        }
      : null;
  }

  /** `launchableTarget` for a launch about to spawn, held until `release`: no update removes its
   * generation meanwhile, so a launcher that opens the executable after the spawn (bwrap, the cgroup
   * helper) still finds it. Release once the agent answered its handshake, failed or exited. */
  acquireLaunchTarget(): {
    command: string;
    version?: string;
    targetIdentity?: string;
    managed: boolean;
    context: AntigravityCredentialContext;
    release: () => void;
  } | null {
    return this.holdTarget(this.launchableTarget());
  }

  /** What may run a command that needs no sign-in, held like `acquireLaunchTarget` (#5541): what a
   * session would launch, or else the executable whose version the last check read. A managed release
   * counts only as the current one with its activation committed: undoing one restores `current` first. */
  acquireCleanupTarget(): ReturnType<AntigravitySetupSupervisor["acquireLaunchTarget"]> {
    const launchable = this.launchableTarget();
    const checked = this.versionChecked;
    if (launchable || !checked) return this.holdTarget(launchable);
    if (checked.managed && (this.uncommittedGeneration() || this.currentGeneration() !== checked.command)) return null;
    return this.holdTarget({ ...checked, context: this.credentialContext(checked.managed) });
  }

  /** The executable that the managed `current/agy` names now. */
  private currentGeneration(): string | undefined {
    try { return realpathSync(this.store.executablePath()); } catch { return undefined; }
  }

  /** The folder of a managed release whose activation is not committed yet, if any. */
  private uncommittedGeneration(): string | null {
    return antigravitySetupPlatformSupported(this.platform) && this.releasePlatform() ? this.store.pendingGeneration() : null;
  }

  private holdTarget(target: {
    command: string; version?: string; targetIdentity?: string; managed: boolean; context: AntigravityCredentialContext;
  } | null): ReturnType<AntigravitySetupSupervisor["acquireLaunchTarget"]> {
    if (!target) return null;
    const { command, version, targetIdentity, managed } = target;
    this.launchesInUse.set(command, (this.launchesInUse.get(command) ?? 0) + 1);
    let released = false;
    return {
      command,
      ...(version ? { version } : {}),
      ...(targetIdentity ? { targetIdentity } : {}),
      managed,
      context: target.context,
      release: () => {
        if (released) return;
        released = true;
        const remaining = (this.launchesInUse.get(command) ?? 1) - 1;
        if (remaining > 0) this.launchesInUse.set(command, remaining);
        else this.launchesInUse.delete(command);
      },
    };
  }

  /** `launchableTarget` once no install, update or check is running, for a launch's preparation:
   * a launch that begins during an update or check takes its outcome into account. The launch
   * still resolves its executable again when it spawns. */
  async verifiedLaunchTarget(): Promise<{
    command: string;
    version?: string;
    targetIdentity?: string;
    context: AntigravityCredentialContext;
    accessObservedAt: number;
  } | null> {
    while (this.installing || this.checking) {
      await this.installing?.catch(() => {});
      await this.checking?.catch(() => {});
    }
    return this.launchableTarget();
  }

  /** When the last ready check observed the sign-in working, or undefined after one that was not.
   * A check publishes after slower work (Google's release lookup), so its `checkedAt` can be later
   * than what it observed. */
  accessObservedAt(): number | undefined {
    return this.launches.accessObservedAt();
  }

  /** Subscription tier name observed on the committed launchable check, if `agy acp` advertised one. */
  planTier(): string | undefined {
    return this.view.status === "ready" ? this.launches.launchable()?.tier : undefined;
  }

  /** Check the runtime and its sign-in. Concurrent calls share one check. While a sign-in or an
   * install runs, its own verification decides, so the current setup is returned unchanged. */
  check(latest: AntigravityLatestRefresh = "never"): Promise<AntigravitySetupView> {
    if (this.stopped) return Promise.resolve(this.current());
    if (this.signIn && !this.signIn.ended) return Promise.resolve(this.current());
    if (this.installing) return Promise.resolve(this.current());
    if (!this.checking) {
      this.checking = this.runCheck(latest).finally(() => { this.checking = null; });
    }
    return this.checking;
  }

  /** Re-check a setup whose last check found no runtime, once one has appeared: on PATH (outside
   * the managed folder) or as a managed copy. Each discovery pass calls this, because nothing else
   * would notice. The usage poller skips an agent that is not available, and a missing runtime
   * publishes no agent row at all. So an agy that was gone briefly (a failed reinstall or a broken
   * symlink) used to stay "unknown" until Check Again or a runner restart. While nothing is found it
   * neither publishes nor spawns, so a machine without Antigravity does not see the setup flip to
   * Checking every pass. Resolves to the new setup when it started a check, or undefined. */
  async recheckIfRuntimeAppeared(): Promise<AntigravitySetupView | undefined> {
    const idle = () => this.view.status === "missing_runtime" && !this.stopped && !this.checking && !this.installing &&
      !(this.signIn && !this.signIn.ended);
    if (!idle()) return undefined;
    const managed = this.releasePlatform() ? this.store.read("current") : null;
    if (!managed) {
      const paths = await this.resolvePathCandidates().catch(() => [] as string[]);
      if (!paths.some((path) => !this.insideManagedStore(path))) return undefined;
      // Another check or an install may have started while PATH was read; it decides instead.
      if (!idle()) return undefined;
    }
    return this.check();
  }

  /** Install Google's latest release as the managed copy, or update it. Requires a supported
   * platform with a Google release and no running check, sign-in or install. The install runs in
   * the background; its progress and outcome are published as the setup's `managedInstall`. */
  startInstall(request?: { offerId?: string; idle: () => boolean; legacyControlPlane?: boolean }): AntigravitySetupView {
    if (this.stopped) throw new Error("The runner is shutting down.");
    if (!antigravitySetupPlatformSupported(this.platform)) throw new Error("Setup from Connections supports Linux and macOS machines only.");
    const platformKey = this.releasePlatform();
    if (!platformKey) throw new Error("Google publishes no Antigravity release for this machine.");
    if (this.installing) throw new Error("Google Antigravity is already being installed on this machine.");
    if (this.signIn && !this.signIn.ended) throw new Error("Finish or cancel the Google sign-in before installing.");
    if (this.checking) throw new Error("Google Antigravity is being checked. Try again when the check finishes.");
    if (request && !request.idle()) throw new Error("Wait for live sessions and other updates to finish, then retry.");
    if (this.releasePolicy()) throw new Error("Machine policy prevents installing a release.");
    // An earlier update that was never verified (or whose rollback failed) is undone first: its
    // record names the last working version. Until it can be undone, nothing new is installed.
    if (!this.recoverPendingActivation()) {
      throw new Error("Wollipog hasn't restored the version before the last update yet. Check that the runner can write its data folder, then check again.");
    }
    const current = this.readManaged();
    if (request) {
      if (current && request.legacyControlPlane) throw new Error("Update the control plane before updating managed Google Antigravity.");
      if (current ? !request.offerId || !this.matchesOffer(request.offerId) : request.offerId !== undefined) {
        throw new Error("The Antigravity release or installation changed. Check again before updating.");
      }
    }
    const operation: AntigravityInstallOperationView = {
      operationId: `agy_install_${randomUUID()}`,
      kind: current ? "update" : "install",
      status: "running",
      stage: "fetching_installer",
      startedAt: this.now(),
    };
    this.managed.operation = operation;
    const abort = new AbortController();
    this.installAbort = abort;
    // The install runs its own check after activation, and restores the version before it when
    // that check is worse. It ends its own busy state before it publishes the outcome.
    this.installing = this.runInstall(operation, platformKey, abort.signal, request).then(() => undefined);
    this.publish();
    return this.current();
  }

  /** Start Google's remote sign-in. Requires a found runtime and no other sign-in, check or install. */
  startSignIn(): AntigravitySetupView {
    if (this.stopped) throw new Error("The runner is shutting down.");
    if (this.signIn && !this.signIn.ended) throw new Error("A Google Antigravity sign-in is already running on this machine.");
    if (this.installing) throw new Error("Google Antigravity is being installed. Try again when the install finishes.");
    if (this.checking) throw new Error("Google Antigravity is being checked. Try again when the check finishes.");
    const executable = this.view.executable?.path;
    if (!executable || this.view.status === "missing_runtime" || this.view.status === "unsupported") {
      throw new Error("Google Antigravity is not installed on this machine. Install it, then check again.");
    }
    const operationId = `agy_login_${randomUUID()}`;
    const view: AntigravitySignInView = { operationId, status: "starting", startedAt: this.now() };
    let child: AgentProcess;
    try {
      const cwd = this.scratchRoot();
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      child = launch({ command: executable, args: ["acp", "--login"], cwd,
        context: this.credentialContext(this.view.executable?.source === "managed"), spawn: this.spawn });
    } catch {
      throw new Error("The Google Antigravity sign-in command could not be started.");
    }
    const active: ActiveSignIn = {
      view,
      child,
      output: { stdout: "", stderr: "" },
      linkPublished: false,
      codeSubmitted: false,
      ended: false,
      timer: setTimeout(() => this.endSignIn(active, "timed_out"), this.options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS),
    };
    active.timer.unref?.();
    active.linkTimer = setTimeout(() => {
      if (!active.linkPublished) this.endSignIn(active, "failed", "link_unavailable");
    }, this.options.signInLinkTimeoutMs ?? SIGN_IN_LINK_TIMEOUT_MS);
    active.linkTimer.unref?.();
    this.signIn = active;
    // Output is read only until the link appears, stays in memory and bounded, and is never logged,
    // published or retained. After the link, both streams are drained unread.
    child.stdout.on("data", (chunk: Buffer) => this.capture(active, "stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => this.capture(active, "stderr", chunk));
    child.stdin.on("error", () => {
      if (!active.ended && active.view.status === "awaiting_code") this.endSignIn(active, "failed", "input_closed");
    });
    child.once("error", () => this.endSignIn(active, "failed", "not_completed"));
    child.once("close", (code) => { void this.settleSignIn(active, code); });
    this.view = { ...this.view, signIn: view };
    this.publish();
    return this.current();
  }

  /** Write the authorization code to the waiting sign-in command. The code is never retained. */
  submitCode(operationId: string, code: string): AntigravitySetupView {
    const active = this.signIn;
    if (!active || active.ended || active.view.operationId !== operationId || active.view.status !== "awaiting_code") {
      throw new Error("This sign-in is not waiting for an authorization code.");
    }
    const normalized = code.trim();
    if (!normalized || normalized.length > CODE_LIMIT || /[\u0000\r\n]/u.test(normalized)) {
      throw new Error("The authorization code must be a single line of 1 to 4096 characters.");
    }
    if (active.child.stdin.destroyed || active.child.stdin.writableEnded) {
      this.endSignIn(active, "failed", "input_closed");
      throw new Error("The sign-in command is no longer accepting an authorization code.");
    }
    try {
      active.child.stdin.write(`${normalized}\n`);
    } catch {
      this.endSignIn(active, "failed", "input_closed");
      throw new Error("The sign-in command is no longer accepting an authorization code.");
    }
    active.codeSubmitted = true;
    this.updateSignIn(active, { operationId, status: "waiting_for_provider", startedAt: active.view.startedAt });
    return this.current();
  }

  cancelSignIn(operationId: string): AntigravitySetupView {
    const active = this.signIn;
    if (!active || active.view.operationId !== operationId) throw new Error("This sign-in was not found.");
    if (active.ended) {
      this.publish();
      throw new Error("This sign-in is no longer running.");
    }
    this.endSignIn(active, "cancelled");
    return this.current();
  }

  shutdown(): void {
    this.stopped = true;
    this.cancelTransientRetry();
    if (this.signIn && !this.signIn.ended) this.endSignIn(this.signIn, "cancelled");
    this.installAbort?.abort();
    for (const child of this.running) trackPendingKill(this.kill(child));
  }

  /** Google's release platform for this machine, or null when Google publishes none. */
  private releasePlatform(): string | null {
    if (this.releasePlatformKey === undefined) {
      const platform = this.platform;
      const musl = platform === "linux" ? (this.options.musl ?? (() => detectAntigravityMusl()))() : false;
      this.releasePlatformKey = antigravityReleasePlatform({ platform, arch: this.options.arch ?? process.arch, musl });
    }
    return this.releasePlatformKey;
  }

  /** Undo an unverified activation, then re-read the managed pointers. Returns false while one is
   * still pending (its restore failed again). */
  private recoverPendingActivation(): boolean {
    const recovered = this.store.recoverPending();
    if (recovered.restored) this.launches.discard();
    if (recovered.found) {
      this.options.log?.(recovered.restored
        ? "Google Antigravity: restored the managed version an unverified update replaced."
        : "Google Antigravity: an unverified update couldn't be undone yet; it will be retried at the next check.");
    }
    // A failed rollback is no longer pending once the restore succeeds: the outcome becomes the
    // failed check it began with, and the restored version is reported as kept.
    const operation = this.managed.operation;
    if (recovered.restored && operation?.status === "failed" && operation.failure === "rollback_failed") {
      this.managed.operation = { ...operation, failure: this.rollbackCause ?? "activation_failed" };
      this.rollbackCause = undefined;
    }
    this.readManaged();
    return !recovered.found || recovered.restored;
  }

  /** Re-read the managed pointers from disk. Returns the current generation, if intact. */
  private readManaged() {
    const current = this.store.read("current");
    const previous = this.store.read("previous");
    this.managed.active = current?.release;
    this.managed.previousVersion = previous && previous.id !== current?.id ? previous.release.version : undefined;
    if (!current) this.managed.activeCheckFailed = undefined;
    return current;
  }

  private managedInstallView(): AntigravityManagedInstallView {
    const available = this.releasePlatform() !== null;
    const managed = this.managed;
    return {
      available,
      ...(available && managed.active ? { active: { ...managed.active } } : {}),
      ...(available && managed.active && managed.activeCheckFailed ? { activeCheckFailed: true as const } : {}),
      ...(available && managed.previousVersion ? { previousVersion: managed.previousVersion } : {}),
      ...(available && managed.latest ? { latest: { ...managed.latest } } : {}),
      ...(available && managed.releaseCheck ? { releaseCheck: managed.releaseCheck } : {}),
      ...(managed.pathExecutable ? { pathExecutable: managed.pathExecutable } : {}),
      ...(available && managed.operation ? { operation: { ...managed.operation } } : {}),
    };
  }

  /** Whether `path` is (a link into) the managed folder: PATH must not offer the managed copy as
   * its own fallback. */
  private insideManagedStore(path: string): boolean {
    try {
      const root = realpathSync(this.store.root);
      const real = realpathSync(path);
      return real === root || real.startsWith(`${root}${sep}`);
    } catch {
      return false;
    }
  }

  private async resolvePathCandidates(): Promise<string[]> {
    if (this.options.resolveExecutables) return this.options.resolveExecutables();
    if (this.options.resolveExecutable) {
      const path = await this.options.resolveExecutable();
      return path ? [path] : [];
    }
    return (await resolveNativeCandidates("agy", process.env.WOLLIPOG_TEST_PROVIDER_BIN)).map((candidate) => candidate.path);
  }

  private releasePolicy(): "disabled" | "pinned" | undefined {
    const env = this.options.inheritedEnv ?? process.env;
    if (env.WOLLIPOG_HARNESS_UPDATE_CHECKS === "off") return "disabled";
    if (env.WOLLIPOG_HARNESS_UPDATE_PINNED?.split(",").some(name => ["agy", "antigravity", "google-antigravity"].includes(name.trim()))) return "pinned";
  }

  private offeredRelease?: AntigravityReleaseSource;
  private refreshing = false;

  /** Discovery supplies the clock. Never start an auth, session or usage probe here. */
  async refreshReleaseIfDue(): Promise<void> {
    const last = this.managed.latest?.checkedAt ?? this.managed.releaseCheck?.checkedAt;
    if (!this.view.executable || this.stopped || this.installing || this.checking || this.refreshing ||
        (last !== undefined && this.now() - last < 30 * 60_000)) return;
    this.refreshing = true;
    try {
      if (await this.refreshLatest("always", !!this.managed.active) && !this.stopped) this.publish();
    } finally { this.refreshing = false; }
  }

  private releaseOffer(release: AntigravityReleaseSource): string | undefined {
    const current = this.store.read("current");
    if (!current || !antigravityVersionNewer(release.version, current.release.version)) return;
    const identity = executableTargetIdentity(this.store.executablePath());
    if (!identity) return;
    return createHash("sha256").update(JSON.stringify([current.id, current.release, identity, release])).digest("hex");
  }

  private matchesOffer(id: string): boolean {
    const latest = this.managed.latest;
    return !!this.offeredRelease && latest?.offerId === id && this.now() - latest.checkedAt < 60 * 60_000 &&
      this.view.executable?.source === "managed" && this.view.executable.version === this.managed.active?.version &&
      this.releaseOffer(this.offeredRelease) === id;
  }

  /** Read Google's latest release when `mode` asks for it. Resolves to whether it recorded a
   * result, which a timed-out check publishes on its own (see `runCheck`). */
  private async refreshLatest(mode: AntigravityLatestRefresh, hasManaged: boolean): Promise<boolean> {
    const platformKey = this.releasePlatform();
    if (!platformKey || mode === "never" || (mode === "if_managed" && !hasManaged)) return false;
    // A timed-out check does not wait for this lookup, so an older one can still be running when a
    // newer one starts (or an install records what it activated): only the newest applies.
    const token = ++this.latestToken;
    let latest: ManagedState["latest"];
    const policy = this.releasePolicy();
    let release: AntigravityReleaseSource | undefined;
    if (!policy) try {
      release = await resolveAntigravityRelease(platformKey, {
        fetch: this.options.fetch ?? defaultFetch,
        timeoutMs: this.options.installerTimeoutMs ?? INSTALLER_TIMEOUT_MS,
        ...(this.installAbort ? { signal: this.installAbort.signal } : {}),
      });
      const offerId = this.releaseOffer(release);
      latest = { version: release.version, checkedAt: this.now(), ...(offerId ? { offerId } : {}) };
    } catch {
      // Without a readable release there is nothing newer to offer.
      latest = undefined;
    }
    if (token !== this.latestToken) return false;
    this.offeredRelease = release;
    this.managed.releaseCheck = latest ? undefined : { status: policy ?? "failed", checkedAt: this.now() };
    this.managed.latest = latest;
    return true;
  }

  /** `managedOnly` checks the managed copy alone, without falling back to the PATH copy: an
   * install verifies its own candidate that way. */
  private async runCheck(latest: AntigravityLatestRefresh, options: { managedOnly?: boolean } = {}): Promise<AntigravitySetupView> {
    const signIn = this.view.signIn;
    const base = { version: 1 as const, credentialStore: "shared_os_keyring" as const, ...(signIn ? { signIn } : {}) };
    // This check decides now; its own outcome schedules any further re-check.
    this.cancelTransientRetry();
    this.checkStartedAt = this.now();
    this.timedOutStep = undefined;
    this.view = { ...base, status: "checking", checkedAt: this.checkStartedAt, ...(this.view.executable ? { executable: this.view.executable } : {}) };
    this.publish();
    if (!antigravitySetupPlatformSupported(this.platform)) {
      return this.settleCheck({ ...base, status: "unsupported", failure: "unsupported_platform", checkedAt: this.now() });
    }
    // Outside an install, retry undoing an unverified activation first (a rollback that failed).
    if (this.releasePlatform() && !this.installing) this.recoverPendingActivation();
    const managed = this.releasePlatform() ? this.readManaged() : null;
    const latestRead = this.refreshLatest(latest, !!managed);
    // A check normally publishes its outcome with Google's latest release. A timed-out check
    // settles at once instead, so its automatic re-check is not held back by a lookup that can take
    // up to a minute (#5152); the lookup publishes on its own when it lands, unless a check is
    // running then (this one has not settled yet, or a later one has started), whose settlement
    // publishes it.
    const awaitLatest = async (timedOut: boolean): Promise<void> => {
      if (!timedOut) {
        await latestRead;
        return;
      }
      void latestRead.then((recorded) => {
        if (recorded && !this.stopped && this.view.status !== "checking") this.publish();
      });
    };
    const pathCopy = (await this.resolvePathCandidates().catch(() => [] as string[]))
      .find((candidate) => !this.insideManagedStore(candidate)) ?? null;
    this.managed.pathExecutable = pathCopy ?? undefined;
    this.managed.activeCheckFailed = undefined;
    this.managedVersionFailure = undefined;
    const version = (path: string, isManaged: boolean) => checkAntigravityVersion({ command: path, args: [], cwd: this.options.dataDir,
      context: this.credentialContext(isManaged), spawn: this.spawn, kill: this.kill, timeoutMs: this.options.versionTimeoutMs });

    // A working managed copy is preferred. When it fails its version check the PATH copy is the
    // fallback; without one, the managed copy's failure is the result.
    let executable: { path: string; version?: string; source: "managed" | "path" } | undefined;
    // The managed copy's generation, resolved before it is checked: what a ready result verified.
    let managedGeneration: string | undefined;
    // File-level identity captured before the version check and re-checked after it, so an in-place
    // replacement of a PATH executable is detected before any usage probe runs.
    let targetIdentity: string | null = null;
    this.versionChecked = null;
    if (managed) {
      const path = this.store.executablePath();
      managedGeneration = this.currentGeneration();
      const checkedPath = managedGeneration ?? path;
      const beforeIdentity = executableTargetIdentity(checkedPath);
      const versioned = await version(path, true);
      const afterIdentity = beforeIdentity ? executableTargetIdentity(checkedPath) : null;
      if (versioned.ok && (!beforeIdentity || afterIdentity === beforeIdentity)) {
        executable = { path, ...(versioned.version ? { version: versioned.version } : {}), source: "managed" };
        targetIdentity = beforeIdentity;
      } else if (!pathCopy || options.managedOnly) {
        if (!versioned.ok && versioned.failure === "timed_out") this.timedOutStep = "version";
        await awaitLatest(this.timedOutStep === "version");
        return this.settleCheck({ ...base, status: "verification_failed", failure: versioned.ok ? "version_check_failed" : versioned.failure,
          executable: { path, source: "managed" }, checkedAt: this.now() });
      } else {
        this.managed.activeCheckFailed = true;
        this.managedVersionFailure = versioned.ok ? "version_check_failed" : versioned.failure;
      }
    }
    if (!executable) {
      if (!pathCopy || options.managedOnly) {
        await latestRead;
        return this.settleCheck({ ...base, status: "missing_runtime", checkedAt: this.now() });
      }
      const beforeIdentity = executableTargetIdentity(pathCopy);
      const versioned = await version(pathCopy, false);
      const afterIdentity = beforeIdentity ? executableTargetIdentity(pathCopy) : null;
      if (!versioned.ok || (beforeIdentity && afterIdentity !== beforeIdentity)) {
        if (!versioned.ok && versioned.failure === "timed_out") this.timedOutStep = "version";
        await awaitLatest(this.timedOutStep === "version");
        return this.settleCheck({ ...base, status: "verification_failed", failure: versioned.ok ? "version_check_failed" : versioned.failure,
          executable: { path: pathCopy, source: "path" }, checkedAt: this.now() });
      }
      executable = { path: pathCopy, ...(versioned.version ? { version: versioned.version } : {}), source: "path" };
      targetIdentity = beforeIdentity;
    }
    const checkedCommand = executable.source === "managed" ? managedGeneration ?? executable.path : executable.path;
    if (executable.version && targetIdentity) {
      this.versionChecked = { command: checkedCommand, version: executable.version, targetIdentity, managed: executable.source === "managed" };
    }
    const access = await this.checkAccess(executable.path, executable.source === "managed");
    await awaitLatest(access.status === "verification_failed" && access.failure === "timed_out");
    if (access.status === "ready") {
      const isManaged = executable.source === "managed";
      const finalIdentity = targetIdentity ? executableTargetIdentity(checkedCommand) : null;
      if (targetIdentity && finalIdentity !== targetIdentity) {
        return this.settleCheck({ ...base, status: "verification_failed", failure: "version_check_failed",
          executable, checkedAt: this.now() });
      }
      return this.settleCheck({ ...base, status: "ready", executable, models: access.models, checkedAt: this.now() },
        {
          command: checkedCommand,
          managed: isManaged,
          ...(executable.version ? { version: executable.version } : {}),
          ...(targetIdentity ? { targetIdentity } : {}),
          ...(access.tier ? { tier: access.tier } : {}),
          accessObservedAt: access.observedAt,
        }, access.modelEfforts);
    }
    if (access.status === "verification_failed") this.timedOutStep = access.timedOutStep;
    return this.settleCheck({ ...base, status: access.status, executable,
      ...(access.status === "verification_failed" ? { failure: access.failure } : {}), checkedAt: this.now() });
  }

  /** Fetch, verify, extract, validate and activate one release. Returns whether it was activated.
   * Any failure removes the staging folder and leaves the active version as it was. */
  private async runInstall(operation: AntigravityInstallOperationView, platformKey: string, signal: AbortSignal,
    request?: { offerId?: string; idle: () => boolean }): Promise<boolean> {
    const fetch = this.options.fetch ?? defaultFetch;
    const setStage = (stage: AntigravityInstallStage) => this.updateOperation(operation.operationId, { stage });
    this.rollbackCause = undefined;
    try {
      // What Antigravity on this machine achieves now, by the ordinary check (the last report may
      // be stale, or name a version a recovery just replaced). The new version must do at least as
      // well, so a working PATH fallback is never displaced by a worse managed copy, and the
      // ordinary selection stays published if the install stops before activation.
      const baseline = await this.runCheck("never");
      // A check that timed out proves nothing: the copy may still work once the service answers.
      // That includes a managed copy whose version check timed out while the PATH copy stood in.
      // Judging the new version against it could replace a working copy, so the update stops
      // here, before anything is downloaded or activated.
      if ((baseline.status === "verification_failed" && baseline.failure === "timed_out") || this.managedVersionFailure === "timed_out") {
        throw new AntigravityInstallError("timed_out", "The copy in use couldn't be checked in time, so the update didn't start.");
      }
      const before = accessRank(baseline.status);
      const release = await resolveAntigravityRelease(platformKey, {
        fetch, signal, timeoutMs: this.options.installerTimeoutMs ?? INSTALLER_TIMEOUT_MS, onStage: setStage,
      });
      const authorized = () => !this.stopped && (!request || (request.idle() && !this.releasePolicy() &&
        (request.offerId ? this.matchesOffer(request.offerId) && this.releaseOffer(release) === request.offerId
          : !this.store.read("current"))));
      if (!authorized()) throw new AntigravityInstallError("activation_failed", "The selected release changed or this Machine is busy.");
      this.updateOperation(operation.operationId, { targetVersion: release.version });
      let staging: { id: string; directory: string; scratch: string };
      try {
        staging = await this.store.createStaging(this.now());
      } catch {
        throw new AntigravityInstallError("activation_failed", "The runner couldn't create its staging folder.");
      }
      setStage("downloading");
      const archive = join(staging.directory, "release.tar.gz");
      const digest = await downloadAntigravityArchive(release.archiveUrl, archive, {
        fetch, signal, timeoutMs: this.options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS, maxBytes: this.options.maxArchiveBytes,
      });
      if (digest !== release.archiveSha512) {
        throw new AntigravityInstallError("checksum_mismatch", "The downloaded archive doesn't match Google's manifest.");
      }
      setStage("extracting");
      const binary = join(staging.directory, ANTIGRAVITY_EXECUTABLE_NAME);
      await extractAntigravityBinary(archive, binary);
      await rm(archive, { force: true });
      setStage("validating");
      const validated = await validateStagedAntigravity({
        executable: binary, cwd: staging.scratch,
        context: antigravityValidationContext(staging.scratch, this.options.inheritedEnv ?? process.env),
        spawn: this.spawn, kill: this.kill, now: this.now,
        versionTimeoutMs: this.options.versionTimeoutMs, helpTimeoutMs: this.options.helpTimeoutMs,
        handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      });
      if (!validated.ok || validated.version !== release.version) throw new AntigravityInstallError(validated.ok ? "validation_failed" : validated.failure, "The downloaded release didn't pass validation.");
      if (this.stopped) throw new AntigravityInstallError("activation_failed", "The runner stopped before activation.");
      setStage("activating");
      await rm(staging.scratch, { recursive: true, force: true });
      if (this.stopped) throw new AntigravityInstallError("activation_failed", "The runner stopped before activation.");
      const record: AntigravityManagedRelease = {
        version: release.version,
        activatedAt: this.now(),
        installerSha256: release.installerSha256,
        manifestUrl: release.manifestUrl,
        archiveUrl: release.archiveUrl,
        archiveSha512: release.archiveSha512,
      };
      let activation: AntigravityActivation;
      try {
        // Asked before each pointer changes: a runner that began stopping activates nothing.
        activation = await this.store.activate(staging, record, authorized);
      } catch (error) {
        throw error instanceof AntigravityInstallError ? error
          : new AntigravityInstallError("activation_failed", "The runner couldn't activate the new release.");
      }
      this.readManaged();
      // The activated version itself (never the PATH copy) runs the ordinary check with the runner
      // user's sign-in. It must get past its version check and do at least as well as the copy in
      // use before; otherwise, or if the runner began stopping, what it replaced is restored.
      const verified = this.stopped ? undefined : await this.runCheck("never", { managedOnly: true });
      const passed = !!verified && !this.stopped && verified.executable?.source === "managed" &&
        verified.executable.version === release.version && accessRank(verified.status) >= Math.max(before, 1);
      if (!passed) {
        let restored = true;
        try {
          await this.store.rollback(activation);
        } catch {
          // The pending record stays: the next check or runner start retries the restore.
          restored = false;
        }
        this.readManaged();
        if (!this.stopped) await this.runCheck("never");
        const cause = verified && !this.stopped ? "access_check_failed" : "activation_failed";
        if (!restored) this.rollbackCause = cause;
        throw new AntigravityInstallError(restored ? cause : "rollback_failed",
          restored ? "The new release didn't pass its check with this machine's sign-in, so it was rolled back."
            : "The new release didn't pass its check, and restoring the version before it failed.");
      }
      try {
        await this.store.confirm();
        // Committed: what the candidate's check verified may now be launched.
        this.launches.commit();
      } catch {
        // The activation can't be committed (its pending record can't be removed), so the next
        // check would undo it anyway: undo it now and report the failure.
        let restored = true;
        try { await this.store.rollback(activation); } catch { restored = false; }
        this.readManaged();
        if (!this.stopped) await this.runCheck("never");
        if (!restored) this.rollbackCause = "activation_failed";
        throw new AntigravityInstallError(restored ? "activation_failed" : "rollback_failed",
          "The runner couldn't commit the new release.");
      }
      this.readManaged();
      this.latestToken += 1;
      this.managed.releaseCheck = undefined;
      this.offeredRelease = undefined;
      this.managed.latest = { version: release.version, checkedAt: this.now() };
      // Provenance for the runner's log and the generation's release.json: what was verified.
      this.options.log?.(`Google Antigravity ${operation.kind}: activated managed v${release.version} ` +
        `(reports ${validated.version}; installer sha256 ${release.installerSha256}; manifest ${release.manifestUrl}; ` +
        `archive ${release.archiveUrl}; sha512 ${release.archiveSha512})`);
      await this.store.discardStaging();
      this.endInstall();
      this.finishOperation(operation.operationId, "succeeded");
      return true;
    } catch (error) {
      const failure: AntigravityInstallFailure = error instanceof AntigravityInstallError ? error.failure : "activation_failed";
      await this.store.discardStaging();
      this.readManaged();
      this.options.log?.(failure === "rollback_failed"
        ? `Google Antigravity ${operation.kind} failed and couldn't be undone yet; the restore is retried at the next check.`
        : `Google Antigravity ${operation.kind} failed (${failure}); the active version is unchanged.`);
      this.endInstall();
      this.finishOperation(operation.operationId, "failed", failure);
      return false;
    }
  }

  /** The install is over: a check, sign-in or install that starts once its outcome is published
   * runs normally. */
  private endInstall(): void {
    // A candidate the install did not commit is never launched.
    this.launches.discard();
    this.installing = null;
    this.installAbort = null;
    // After the install publishes its outcome.
    queueMicrotask(() => this.runDeferredTransientRetry());
  }

  private updateOperation(operationId: string, patch: Partial<AntigravityInstallOperationView>): void {
    const operation = this.managed.operation;
    if (!operation || operation.operationId !== operationId || operation.status !== "running") return;
    this.managed.operation = { ...operation, ...patch };
    this.publish();
  }

  private finishOperation(operationId: string, status: "succeeded" | "failed", failure?: AntigravityInstallFailure): void {
    const operation = this.managed.operation;
    if (!operation || operation.operationId !== operationId) return;
    const { stage: _stage, ...rest } = operation;
    this.managed.operation = { ...rest, status, finishedAt: this.now(), ...(failure ? { failure } : {}) };
    this.publish();
  }

  private async checkAccess(path: string, managed = false): Promise<AntigravityAccessResult> {
    let scratch: string | undefined;
    try {
      const root = this.scratchRoot();
      await mkdir(root, { recursive: true, mode: 0o700 });
      scratch = await mkdtemp(join(root, "check-"));
    } catch {
      return { status: "verification_failed", failure: "session_check_failed" };
    }
    try {
      return await checkAntigravityAccess({ command: path, args: [], cwd: scratch, context: this.credentialContext(managed),
        spawn: this.spawn, kill: this.kill, now: this.now,
        handshakeTimeoutMs: this.options.handshakeTimeoutMs, sessionTimeoutMs: this.options.sessionTimeoutMs });
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Runner-private directory the sign-in runs in and access checks make their empty folders in. */
  private scratchRoot(): string {
    return join(this.options.dataDir, "antigravity-setup");
  }

  private settleCheck(
    view: AntigravitySetupView,
    verified?: VerifiedAntigravityLaunch,
    modelEfforts: AntigravityModelEfforts = new Map(),
  ): AntigravitySetupView {
    // Only a ready check verifies what a session may launch (#4779); any other result withdraws it.
    // A ready candidate whose activation is uncommitted is held until the install commits it.
    this.launches.settle(view.status === "ready" && verified ? verified : null, this.uncommittedGeneration());
    // A sign-in's progress during the check is newer than the check's copy of it.
    const { signIn: _stale, ...rest } = view;
    this.view = { ...rest, ...(this.view.signIn ? { signIn: this.view.signIn } : {}) };
    this.modelEfforts = modelEfforts;
    this.planTransientRetry(view);
    this.publish();
    return this.current();
  }

  /** After a check that timed out, check again on a bounded backoff (#5152); any other outcome ends
   * the series. Meanwhile the timed-out result stays published, and only a check that confirms a
   * session ever reports ready. A sign-in that is required, or a check that failed on what the CLI
   * answered, is not retried: checking again would not change it. */
  private planTransientRetry(view: AntigravitySetupView): void {
    this.cancelTransientRetry();
    if (view.status !== "verification_failed" || view.failure !== "timed_out") {
      this.transientRetries = 0;
      return;
    }
    if (this.stopped) return;
    const delays = this.options.transientRetryDelaysMs ?? ANTIGRAVITY_TRANSIENT_RETRY_DELAYS_MS;
    const attempt = this.transientRetries;
    const timedOut = `the ${this.timedOutStep ?? "access"} check timed out after ${Math.max(0, this.now() - this.checkStartedAt)} ms`;
    if (attempt >= delays.length) {
      if (delays.length > 0) {
        this.options.log?.(`Google Antigravity: ${timedOut} again; stopped checking automatically after ` +
          `${delays.length} re-checks. Check Again in Connections checks it now.`);
      }
      return;
    }
    const delay = delays[attempt]!;
    this.transientRetries = attempt + 1;
    this.options.log?.(`Google Antigravity: ${timedOut}; checking again in ${delay} ms ` +
      `(automatic re-check ${attempt + 1} of ${delays.length}).`);
    const timer = setTimeout(() => {
      if (this.transientRetry !== timer) return;
      this.transientRetry = null;
      // `check` leaves the setup to a running sign-in or install. One that ends without a check of
      // its own (a cancelled sign-in, say) would then leave the timeout unchecked, so the re-check
      // waits for it instead.
      if (this.busyWithOperation()) {
        this.transientRetryDeferred = true;
        return;
      }
      void this.check().catch(() => {});
    }, delay);
    timer.unref?.();
    this.transientRetry = timer;
  }

  private busyWithOperation(): boolean {
    return !!this.installing || !!(this.signIn && !this.signIn.ended);
  }

  /** A sign-in or install ended: run the re-check that came due meanwhile, unless a check has
   * already started (and so decides) or something else is still running. */
  private runDeferredTransientRetry(): void {
    if (!this.transientRetryDeferred || this.stopped || this.checking || this.busyWithOperation()) return;
    this.transientRetryDeferred = false;
    void this.check().catch(() => {});
  }

  private cancelTransientRetry(): void {
    if (this.transientRetry) clearTimeout(this.transientRetry);
    this.transientRetry = null;
    this.transientRetryDeferred = false;
  }

  private capture(active: ActiveSignIn, stream: "stdout" | "stderr", chunk: Buffer): void {
    if (active.ended || active.linkPublished || active.view.status !== "starting") return;
    active.output[stream] = `${active.output[stream]}${chunk.toString("utf8")}`.slice(-OUTPUT_LIMIT);
    const verificationUrl = parseAntigravitySignInUrl(active.output[stream]);
    if (!verificationUrl) return;
    active.linkPublished = true;
    active.output = { stdout: "", stderr: "" };
    if (active.linkTimer) clearTimeout(active.linkTimer);
    this.updateSignIn(active, { operationId: active.view.operationId, status: "awaiting_code",
      startedAt: active.view.startedAt, verificationUrl });
  }

  /** The sign-in command exited. Only a successful exit followed by a confirmed session check
   * reports success; the check's result becomes the setup either way. */
  private async settleSignIn(active: ActiveSignIn, code: number | null): Promise<void> {
    if (active.ended) return;
    if (code !== 0) {
      this.endSignIn(active, "failed", "not_completed");
      return;
    }
    this.clearTimers(active);
    this.updateSignIn(active, { operationId: active.view.operationId, status: "verifying", startedAt: active.view.startedAt });
    active.ended = true;
    const setup = await this.check("never");
    if (this.signIn !== active) return;
    const succeeded = setup.status === "ready";
    this.updateSignIn(active, {
      operationId: active.view.operationId,
      status: succeeded ? "succeeded" : "failed",
      startedAt: active.view.startedAt,
      ...(succeeded ? {} : { failure: "not_verified" as const }),
    });
  }

  private endSignIn(active: ActiveSignIn, status: "failed" | "cancelled" | "timed_out", failure?: AntigravitySignInFailure): void {
    if (active.ended) return;
    active.ended = true;
    active.output = { stdout: "", stderr: "" };
    this.clearTimers(active);
    this.updateSignIn(active, { operationId: active.view.operationId, status, startedAt: active.view.startedAt,
      ...(failure ? { failure } : {}) });
    void this.kill(active.child).catch(() => false);
    queueMicrotask(() => this.runDeferredTransientRetry());
  }

  private clearTimers(active: ActiveSignIn): void {
    clearTimeout(active.timer);
    if (active.linkTimer) clearTimeout(active.linkTimer);
  }

  private updateSignIn(active: ActiveSignIn, view: AntigravitySignInView): void {
    active.view = view;
    if (this.signIn !== active) return;
    this.view = { ...this.view, signIn: view };
    this.publish();
  }

  private publish(): void {
    this.options.onUpdate(this.current(), this.modelEfforts);
  }
}

const defaultFetch: AntigravityFetch = (input, init) => fetch(input, init);

/** How far a check got: confirmed access, a working runtime that needs a sign-in, or neither. */
function accessRank(status: AntigravitySetupView["status"]): number {
  return status === "ready" ? 2 : status === "sign_in_required" ? 1 : 0;
}


