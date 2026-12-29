import type {
  AgentCapabilities,
  AgentDefinition,
  ClaudeCodeAuth,
  ClaudeCodeCapabilities,
  ElicitationTransport,
} from "@wollipog/protocol";
import type { ExecResult, ResolvedBinary, ResolvedLaunch } from "./resolve.js";
import { lookupLost, run } from "./resolve.js";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import type { CodexProbeObserver } from "../codex-probe.js";

type ProbeExec = (args: string[], timeoutMs?: number) => Promise<ExecResult>;

const SAFE_LABEL = /^[a-zA-Z0-9._ -]{1,40}$/;
const MAX_ACCOUNT_LABEL_LENGTH = 160;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"];
/**
 * The permission mode of a one-shot, tool-less call: session naming and Decision calls. It refuses
 * anything not pre-approved, and with no settings nothing is. Never `plan` (#4367). Measured on
 * 2.1.318 with otherwise identical flags: `--model haiku` under `plan` answers on Sonnet at about 20
 * times the cost, while `opusplan` needs `plan` to mean Opus; and `plan` adds about 2,500 tokens of
 * planning instructions that a call answers instead of its own prompt, even on an exact model id.
 */
export const CLAUDE_TOOLLESS_CALL_PERMISSION_MODE = "dontAsk";
/** Earliest release regression-verified for the stream-json stdio control and image-block contract. */
export const CLAUDE_CONTROL_CONTRACT_MIN_VERSION = "2.1.205";
export const CLAUDE_STEERING_MIN_VERSION = "2.1.241";
/** Earliest release live-verified to show the model an image returned by an MCP tool (#1492):
 * `pnpm probe:claude-mcp-image` passed on 2.1.277, 2.1.278, 2.1.280, and 2.1.281. */
export const CLAUDE_IMAGE_TOOL_RESULT_MIN_VERSION = "2.1.277";

/** Candidate Git-for-Windows Bash paths, ordered from explicit provider configuration through
 * resolved Git installations and standard per-user/system installs. WSL bash.exe is deliberately
 * excluded: native Claude Code requires the Git-for-Windows runtime. */
export function nativeClaudeGitBashCandidates(
  env: NodeJS.ProcessEnv,
  gitExecutables: string[] = [],
): string[] {
  const out = [env.CLAUDE_CODE_GIT_BASH_PATH];
  for (const git of gitExecutables) {
    const parent = win32.dirname(git);
    const root = /^(?:cmd|bin)$/i.test(win32.basename(parent)) ? win32.dirname(parent) : parent;
    out.push(win32.join(root, "bin", "bash.exe"), win32.join(root, "usr", "bin", "bash.exe"));
  }
  for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs")]) {
    if (root) out.push(win32.join(root, "Git", "bin", "bash.exe"));
  }
  return [...new Set(out.filter((candidate): candidate is string => Boolean(candidate?.trim())).map((candidate) => candidate.trim()))];
}

/** Prove the configured/native Git Bash prerequisite without launching it. An explicit path is
 * authoritative: if stale or relative, fail closed instead of silently ignoring provider config. */
export function verifiedNativeClaudeGitBashPath(
  agentEnv: Record<string, string> = {},
  host: { env?: NodeJS.ProcessEnv; exists?: typeof existsSync } = {},
): string | undefined {
  const env = host.env ?? process.env;
  const exists = host.exists ?? existsSync;
  const explicit = agentEnv.CLAUDE_CODE_GIT_BASH_PATH ?? env.CLAUDE_CODE_GIT_BASH_PATH;
  if (explicit !== undefined) {
    const candidate = explicit.trim();
    return candidate && win32.isAbsolute(candidate) && exists(candidate) ? candidate : undefined;
  }
  return nativeClaudeGitBashCandidates(env).find((candidate) => win32.isAbsolute(candidate) && exists(candidate));
}

export async function resolveNativeClaudeGitBash(
  host: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: typeof existsSync; exec?: typeof run; onLost?: () => void } = {},
): Promise<string | undefined> {
  const platform = host.platform ?? process.platform;
  if (platform !== "win32") return undefined;
  const env = host.env ?? process.env;
  const exists = host.exists ?? existsSync;
  const exec = host.exec ?? run;
  const explicit = env.CLAUDE_CODE_GIT_BASH_PATH;
  if (explicit !== undefined) return verifiedNativeClaudeGitBashPath({}, { env, exists });
  const located = await exec("where.exe", ["git.exe"], { timeoutMs: 4_000, isolated: true });
  if (lookupLost(located)) host.onLost?.();
  const gitExecutables = located.code === 0
    ? located.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => /git\.exe$/i.test(line))
    : [];
  return nativeClaudeGitBashCandidates(env, gitExecutables).find((candidate) =>
    win32.isAbsolute(candidate) && exists(candidate));
}

export function applyNativeClaudeGitBashReadiness(
  capability: ClaudeCodeCapabilities,
  gitBashPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): ClaudeCodeCapabilities {
  if (platform !== "win32" || gitBashPath) return capability;
  return {
    ...capability,
    status: "unsupported",
    failure: {
      code: "unsupported_mode",
      message: "Native Claude Code requires Git for Windows Bash. Install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH.",
      retryable: false,
    },
  };
}

function enabledFlag(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

function firstLine(s: string): string {
  return s.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
}

function parseVersion(s: string): string | undefined {
  return s.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
}

export function claudeVersionAtLeast(version: string, floor: string): boolean {
  const parts = (value: string) => value.split(".").slice(0, 3).map((part) => Number.parseInt(part, 10));
  const prerelease = (value: string) => /^\d+\.\d+\.\d+-/.test(value);
  const a = parts(version);
  const b = parts(floor);
  return (a[0] ?? 0) > (b[0] ?? 0)
    || ((a[0] ?? 0) === (b[0] ?? 0) && (a[1] ?? 0) > (b[1] ?? 0))
    || ((a[0] ?? 0) === (b[0] ?? 0) && (a[1] ?? 0) === (b[1] ?? 0) && (a[2] ?? 0) > (b[2] ?? 0))
    // A prerelease (`2.1.277-rc.1`) precedes the release it names, so it does not meet that floor.
    || ((a[0] ?? 0) === (b[0] ?? 0) && (a[1] ?? 0) === (b[1] ?? 0) && (a[2] ?? 0) === (b[2] ?? 0) &&
      (!prerelease(version) || prerelease(floor)));
}

function optionBlock(help: string, option: string): string {
  const lines = help.split(/\r?\n/);
  const index = lines.findIndex((line) => line.includes(option));
  if (index < 0) return "";
  const out = [lines[index]!];
  for (let i = index + 1; i < Math.min(lines.length, index + 6); i += 1) {
    const line = lines[i]!;
    if (/^\s{2}--?\S/.test(line)) break;
    out.push(line);
  }
  return out.join("\n");
}

/** Project only flags and enumerated values present in this installation's own help output. */
export function parseClaudeHelp(help: string): Pick<ClaudeCodeCapabilities,
  "effortLevels" | "permissionModes" | "streamJsonInput" | "forkSession" | "replayUserMessages" | "sessionNaming" | "decisionCalls" |
  "mutableSystemPromptFlag" | "promptSuggestions"
> {
  const effortBlock = optionBlock(help, "--effort");
  const permissionBlock = optionBlock(help, "--permission-mode");
  const inputBlock = optionBlock(help, "--input-format");
  const permissionModes = permissionBlock
    ? PERMISSION_MODES.filter((value) => new RegExp(`(?:[\"']${value}[\"']|\\b${value}\\b)`).test(permissionBlock))
    : [];
  const namingFlags = [
    "--output-format", "--tools", "--safe-mode", "--strict-mcp-config", "--mcp-config",
    "--setting-sources", "--no-session-persistence", "--disable-slash-commands", "--no-chrome",
    "--system-prompt",
  ];
  const sessionNaming = permissionModes.includes(CLAUDE_TOOLLESS_CALL_PERMISSION_MODE) && namingFlags.every((flag) => help.includes(flag));
  return {
    effortLevels: effortBlock ? EFFORTS.filter((value) => new RegExp(`\\b${value}\\b`).test(effortBlock)) : [],
    permissionModes,
    streamJsonInput: /--input-format/.test(inputBlock) && /stream-json/.test(inputBlock) && /--output-format/.test(help),
    forkSession: /--fork-session\b/.test(help),
    replayUserMessages: /--replay-user-messages\b/.test(help),
    sessionNaming,
    // Decision calls reuse the naming lockdown and add an enforced schema with a JSON envelope.
    decisionCalls: sessionNaming && help.includes("--json-schema") &&
      /\bjson\b/.test(optionBlock(help, "--output-format")),
    mutableSystemPromptFlag: (["--system-prompt-recording", "--system-prompt-snapshot"] as const)
      .find((flag) => /\boff\b/.test(optionBlock(help, flag))),
    promptSuggestions: /--prompt-suggestions\b/.test(help),
  };
}

function safeEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && allowed.includes(value as T) ? value as T : undefined;
}

/** Runner-local auth shape. The account label is stripped from advertised agent metadata and may
 * leave the runner only through the principal-scoped subscription-usage snapshot. */
export type RunnerClaudeCodeAuth = ClaudeCodeAuth & { accountLabel?: string };

function safeAccountLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= MAX_ACCOUNT_LABEL_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(normalized)
    ? normalized
    : undefined;
}

/** Parse only bounded account display data and non-secret auth fields. Organization fields and
 * provider account ids are discarded. */
export function parseClaudeAuthStatus(result: ExecResult): RunnerClaudeCodeAuth {
  let raw: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(result.stdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    // Older CLIs do not support `auth status`; keep readiness unknown instead of guessing from files.
  }
  if (!raw || typeof raw.loggedIn !== "boolean") {
    return { status: "unknown", billingSource: "unknown" };
  }
  if (!raw.loggedIn) return { status: "unauthenticated", billingSource: "unknown" };

  const rawMethod = safeEnum(raw.authMethod, ["claude.ai", "console"] as const);
  const rawProvider = safeEnum(raw.apiProvider, ["firstParty", "bedrock", "vertex"] as const);
  const subscriptionType = typeof raw.subscriptionType === "string" && SAFE_LABEL.test(raw.subscriptionType)
    ? raw.subscriptionType
    : undefined;
  const accountLabel = safeAccountLabel(raw.email);
  const billingSource: ClaudeCodeAuth["billingSource"] = rawProvider === "bedrock"
    ? "bedrock"
    : rawProvider === "vertex"
      ? "vertex"
      : rawMethod === "console"
        ? "api"
        : rawMethod === "claude.ai" || subscriptionType
          ? "subscription"
          : "unknown";
  return {
    status: "authenticated",
    method: rawMethod ?? "unknown",
    provider: rawProvider ?? "unknown",
    billingSource,
    ...(subscriptionType ? { subscriptionType } : {}),
    ...(accountLabel ? { accountLabel } : {}),
  };
}

/** Remove runner-local personal display data before ordinary agent metadata is advertised. */
export function claudeCodeCapabilitiesForControlPlane(
  capabilities: ClaudeCodeCapabilities,
): ClaudeCodeCapabilities {
  const { accountLabel: _accountLabel, ...auth } = capabilities.auth as RunnerClaudeCodeAuth;
  return { ...capabilities, auth };
}

/** Explicit per-agent auth environment wins over the CLI account's default billing path. */
export function applyClaudeConfiguredAuth(
  capability: ClaudeCodeCapabilities,
  env: Record<string, string>,
): ClaudeCodeCapabilities {
  let auth: ClaudeCodeAuth | undefined;
  // Claude's documented credential precedence puts cloud providers ahead of direct API/OAuth.
  if (enabledFlag(env.CLAUDE_CODE_USE_BEDROCK)) {
    auth = { status: "authenticated", provider: "bedrock", billingSource: "bedrock" };
  } else if (enabledFlag(env.CLAUDE_CODE_USE_VERTEX)) {
    auth = { status: "authenticated", provider: "vertex", billingSource: "vertex" };
  } else if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    auth = { status: "authenticated", method: "oauth_token", provider: "firstParty", billingSource: "subscription" };
  } else if (env.ANTHROPIC_API_KEY) {
    auth = { status: "authenticated", method: "api_key", provider: "firstParty", billingSource: "api" };
  } else if (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL) {
    auth = { status: "authenticated", method: "gateway", provider: "gateway", billingSource: "gateway" };
  }
  if (!auth) return capability;
  return {
    ...capability,
    auth,
    status: capability.status === "unauthenticated" ? "ready" : capability.status,
    failure: capability.failure?.code === "unauthenticated" ? undefined : capability.failure,
  };
}

export function claudeCapabilitiesFromProbe(
  base: AgentCapabilities,
  probe: ClaudeCodeCapabilities,
): AgentCapabilities {
  const fixedModes = probe.permissionModes.filter((mode) => mode !== "auto");
  const permissionModes = probe.controlProtocol
    ? ["default", ...(probe.permissionModes.includes("auto") ? ["auto"] : []), ...fixedModes]
    : fixedModes;
  const elicitation = Object.fromEntries(permissionModes.map((mode) => [
    mode,
    [probe.controlProtocol && (mode === "default" || mode === "auto")
      ? "stdio-control"
      : "none"] satisfies ElicitationTransport[],
  ]));
  return {
    ...base,
    effortLevels: probe.effortLevels,
    permissionModes,
    supportsImages: probe.streamJsonImages,
    supportsApprovals: probe.controlProtocol,
    ...(probe.status === "ready" && probe.streamJsonInput && probe.replayUserMessages &&
        probe.installedVersion && claudeVersionAtLeast(probe.installedVersion, CLAUDE_STEERING_MIN_VERSION)
      ? { supportsSteering: true as const }
      : {}),
    ...(probe.status === "ready" && probe.promptSuggestions ? { supportsPromptSuggestions: true as const } : {}),
    supportsConversationFork: probe.status === "ready" && probe.forkSession,
    claudeMutableSystemPromptFlag: probe.status === "ready" ? probe.mutableSystemPromptFlag : undefined,
    // Not `streamJsonImages`: that is the prompt-input contract. This is the MCP client handing a
    // tool's image content to the model, which help output cannot show, so it rests on the releases
    // `pnpm probe:claude-mcp-image` verified against a real session. A property of the installed
    // CLI, so signing out does not withdraw it; a CLI that failed its core probe attests nothing.
    imageToolResults: claudeInstallationCompatible(probe.status) &&
      probe.installedVersion !== undefined &&
      claudeVersionAtLeast(probe.installedVersion, CLAUDE_IMAGE_TOOL_RESULT_MIN_VERSION),
    ...(permissionModes.length ? { elicitation } : { elicitation: undefined }),
  };
}

export function claudeInstallationCompatible(status: ClaudeCodeCapabilities["status"] | undefined): boolean {
  // Sign-in gates session launch separately from the installed control protocol.
  return status === "ready" || status === "unauthenticated";
}

export async function probeClaudeCode(
  exec: ProbeExec,
  launchSource: ResolvedBinary["via"],
): Promise<ClaudeCodeCapabilities> {
  const [versionResult, helpResult, authResult] = await Promise.all([
    exec(["--version"], 5_000),
    exec(["--help"], 5_000),
    exec(["auth", "status"], 5_000),
  ]);
  const emptyAuth: ClaudeCodeAuth = { status: "unknown", billingSource: "unknown" };
  if (versionResult.timedOut || helpResult.timedOut) {
    return {
      status: "unsupported", launchSource, effortLevels: [], permissionModes: [], streamJsonInput: false,
      streamJsonImages: false, controlProtocol: false, forkSession: false, replayUserMessages: false,
      auth: emptyAuth, failure: { code: "probe_timeout", message: "Claude Code capability discovery timed out.", retryable: true },
    };
  }
  const installedVersion = versionResult.code === 0 ? parseVersion(versionResult.stdout || versionResult.stderr) : undefined;
  if (!installedVersion) {
    return {
      status: "unsupported", launchSource, effortLevels: [], permissionModes: [], streamJsonInput: false,
      streamJsonImages: false, controlProtocol: false, forkSession: false, replayUserMessages: false,
      auth: emptyAuth, failure: { code: "version_unverified", message: "Claude Code did not report a verifiable version.", retryable: true },
    };
  }
  if (helpResult.code !== 0) {
    return {
      status: "unsupported", installedVersion, launchSource, effortLevels: [], permissionModes: [], streamJsonInput: false,
      streamJsonImages: false, controlProtocol: false, forkSession: false, replayUserMessages: false,
      auth: emptyAuth, failure: { code: "probe_failed", message: "Claude Code did not return capability help.", retryable: true },
    };
  }
  const parsed = parseClaudeHelp(helpResult.stdout || helpResult.stderr);
  const auth = parseClaudeAuthStatus(authResult);
  // The stream-json stdio control and image-block contract is regression-verified against 2.1.205.
  // Help does not advertise --permission-prompt-tool, so fail closed on other versions until a
  // release is explicitly verified instead of treating undocumented behavior as universal.
  const verifiedControlContract = claudeVersionAtLeast(installedVersion, CLAUDE_CONTROL_CONTRACT_MIN_VERSION) && parsed.streamJsonInput;
  // A normal session with no explicit permission setting defaults to acceptEdits in the driver.
  // Do not advertise launch readiness unless that implicit first turn is known to be valid.
  const coreSupported = parsed.streamJsonInput && parsed.permissionModes.includes("acceptEdits");
  const status = !coreSupported ? "unsupported" : auth.status === "unauthenticated" ? "unauthenticated" : "ready";
  return {
    status,
    installedVersion,
    verification: "version-help-auth-status",
    launchSource,
    ...parsed,
    streamJsonImages: verifiedControlContract,
    controlProtocol: verifiedControlContract,
    auth,
    ...(status === "unsupported"
      ? { failure: { code: "unsupported_mode" as const, message: "Claude Code lacks the required stream-json or acceptEdits mode." } }
      : status === "unauthenticated"
        ? { failure: { code: "unauthenticated" as const, message: "Claude Code is not signed in. Run `claude auth login`." } }
        : {}),
  };
}

export async function probeNativeClaudeCode(
  launch: ResolvedLaunch,
  via: ResolvedBinary["via"],
  observer: CodexProbeObserver & { env?: Record<string, string> } = {},
): Promise<ClaudeCodeCapabilities> {
  return probeClaudeCode(
    (args, timeoutMs) => run(launch.command, [...launch.args, ...args], { timeoutMs, trackDescendants: true, ...observer }),
    via,
  );
}

export async function probeWslClaudeCode(
  distro: string,
  launch: ResolvedLaunch,
  via: ResolvedBinary["via"],
): Promise<ClaudeCodeCapabilities> {
  return probeClaudeCode(
    (args, timeoutMs) => run("wsl.exe", ["-d", distro, "--exec", launch.command, ...launch.args, ...args], { timeoutMs, isolated: true }),
    via,
  );
}

export function unavailableClaudeCode(): ClaudeCodeCapabilities {
  return {
    status: "unavailable",
    effortLevels: [], permissionModes: [], streamJsonInput: false, streamJsonImages: false,
    controlProtocol: false, forkSession: false, replayUserMessages: false,
    auth: { status: "unknown", billingSource: "unknown" },
    failure: { code: "claude_unavailable", message: "Claude Code was not found in this runner context." },
  };
}

export function applyClaudeAgentEnvironment(
  agent: AgentDefinition,
  preserveAvailability = false,
  host: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: typeof existsSync } = {},
): AgentDefinition {
  if (agent.driver !== "claude-code" || !agent.claudeCode) return agent;
  const platform = host.platform ?? process.platform;
  const nativeWindows = platform === "win32" && (agent.context?.kind ?? "native") === "native";
  const gitBashPath = nativeWindows
    ? verifiedNativeClaudeGitBashPath(agent.env ?? {}, { env: host.env, exists: host.exists })
    : undefined;
  const gitBashReady = !nativeWindows || Boolean(gitBashPath);
  const configured = applyClaudeConfiguredAuth(agent.claudeCode, agent.env ?? {});
  const claudeCode = nativeWindows
    ? applyNativeClaudeGitBashReadiness(configured, gitBashReady ? gitBashPath : undefined, platform)
    : configured;
  return {
    ...agent,
    claudeCode,
    authStatus: claudeCode.auth.status,
    available: !gitBashReady ? false : preserveAvailability ? agent.available : claudeCode.status === "ready",
  };
}
