import type { CodexAppServerCapabilities } from "@wollipog/protocol";
import { run, unanswered, type ExecResult, type ResolvedLaunch } from "./resolve.js";
import type { CodexProbeObserver } from "../codex-probe.js";
import { classifyCodexSandboxProbe, codexSandboxProbeCommand } from "../codex-sandbox-probe-command.js";

/** Oldest Codex build whose generated v2 schema is pinned in this repository. Official docs do
 * not publish a CLI minimum, so older builds remain an explicit exec fallback until verified. */
export const MIN_VERIFIED_CODEX_APP_SERVER_VERSION = "0.147.0";
export const MIN_VERIFIED_CODEX_SESSION_NAMING_VERSION = "0.149.1";
export const MIN_VERIFIED_CODEX_ORCHESTRATOR_APPROVAL_VERSION = "0.154.0";
/** The experimental `thread/sample` that suggested follow-ups use (#5539). */
export const MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION = "0.179.0";
/** Oldest build whose generated schema has been verified to expose the complete device-code flow. */
export const MIN_VERIFIED_CODEX_DEVICE_LOGIN_VERSION = "0.155.1";
export const CODEX_APP_SERVER_CONTRACT_FINGERPRINT = "codex-app-server-v2-skill-rows-2026-09-24";

export interface ProbeResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorCode?: string;
  probe?: ExecResult["probe"];
}

function semverParts(version: string): [number, number, number] | null {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function versionAtLeast(version: string, minimum = MIN_VERIFIED_CODEX_APP_SERVER_VERSION): boolean {
  const actual = semverParts(version);
  const floor = semverParts(minimum);
  if (!actual || !floor) return false;
  const numeric = actual[0] - floor[0] || actual[1] - floor[1] || actual[2] - floor[2];
  if (numeric !== 0) return numeric > 0;
  // A prerelease of the verified stable floor is semantically older than the release itself.
  return !/^\d+\.\d+\.\d+-/.test(version) || /^\d+\.\d+\.\d+-/.test(minimum);
}

export function supportsStructuredCodexDeviceLogin(version: string | undefined): boolean {
  return !!version && versionAtLeast(version, MIN_VERIFIED_CODEX_DEVICE_LOGIN_VERSION);
}

/** The check got no answer. Every other failure is an answer about the installation itself. */
export function codexCheckFailed(capability: Pick<CodexAppServerCapabilities, "failure"> | undefined): boolean {
  return capability?.failure?.code === "probe_timeout" || capability?.failure?.code === "probe_failed";
}

/** Convert the bounded `codex app-server --help` probe into a stable, secret-safe result. Each
 * failure message is shown to people as the reason Codex needs setup, so it names the fix.
 * `versionProbe` tells a version that got no answer from one that could not be read. An answer that
 * proves the installation incompatible wins over a probe without one. */
export function interpretCodexAppServerProbe(
  version: string | undefined, result: ProbeResult, versionProbe?: ProbeResult,
): CodexAppServerCapabilities {
  const helpAnswered = !unanswered(result);
  const readable = version !== undefined && semverParts(version) !== null;
  const versionLost = !readable && (versionProbe ? unanswered(versionProbe) : !helpAnswered);
  const unchecked = (probe: ProbeResult): CodexAppServerCapabilities => ({
    status: "unsupported",
    installedVersion: version,
    appServerAvailable: helpAnswered,
    failure: {
      code: probe.timedOut ? "probe_timeout" : "probe_failed",
      message: `Wollipog couldn't check this Codex installation${probe.timedOut ? " in time" : ""}. It tries again automatically, or you can rediscover now.`,
      retryable: true,
    },
  });
  if (!helpAnswered && (readable ? versionAtLeast(version) : versionLost)) return unchecked(result);
  if (helpAnswered && result.code !== 0) {
    return {
      status: "unsupported",
      installedVersion: version,
      appServerAvailable: false,
      failure: {
        code: "app_server_unavailable",
        message: "This Codex installation doesn't include App Server. Update Codex, then rediscover.",
        retryable: false,
      },
    };
  }

  const help = `${result.stdout}\n${result.stderr}`;
  const missing = [
    ["app-server command", /Usage:\s+codex(?:\.exe)?\s+app-server/i],
    ["stdio transport", /stdio:\/\//i],
    ["schema generator", /generate-json-schema/i],
  ].filter(([, pattern]) => !(pattern as RegExp).test(help)).map(([name]) => name as string);
  if (helpAnswered && missing.length) {
    return {
      status: "unsupported",
      installedVersion: version,
      appServerAvailable: true,
      failure: {
        code: "contract_mismatch",
        message: `This Codex App Server is missing what Wollipog needs (${missing.join(", ")}). Update Codex, then rediscover.`,
        retryable: false,
      },
    };
  }
  if (versionLost) return unchecked(versionProbe!);
  if (!readable || !versionAtLeast(version)) {
    return {
      status: "unsupported",
      // Without a readable version, compatibility is unknown rather than disproved.
      installedVersion: readable ? version : undefined,
      appServerAvailable: helpAnswered,
      ...(helpAnswered ? { transport: "stdio" as const } : {}),
      failure: {
        code: "version_unverified",
        message: readable
          ? `Codex ${version} is older than the supported version ${MIN_VERIFIED_CODEX_APP_SERVER_VERSION}. Update Codex, then rediscover.`
          : `Wollipog couldn't read this Codex version. App Server needs Codex ${MIN_VERIFIED_CODEX_APP_SERVER_VERSION} or newer.`,
        retryable: false,
      },
    };
  }
  return {
    status: "supported",
    installedVersion: version,
    appServerAvailable: true,
    transport: "stdio",
    verification: "help-and-version",
    contractFingerprint: CODEX_APP_SERVER_CONTRACT_FINGERPRINT,
    sessionNaming: versionAtLeast(version, MIN_VERIFIED_CODEX_SESSION_NAMING_VERSION),
    // Decision calls use the same ephemeral no-tool contract and its turn-level `outputSchema`.
    decisionCalls: versionAtLeast(version, MIN_VERIFIED_CODEX_SESSION_NAMING_VERSION),
    orchestratorApproval: versionAtLeast(version, MIN_VERIFIED_CODEX_ORCHESTRATOR_APPROVAL_VERSION)
      ? { status: "supported" }
      : {
          status: "unsupported",
          failure: `Codex ${version} cannot enforce Orchestrator automatic approval review; upgrade to ${MIN_VERIFIED_CODEX_ORCHESTRATOR_APPROVAL_VERSION} or newer.`,
        },
  };
}

export function unavailableCodexAppServer(): CodexAppServerCapabilities {
  return {
    status: "unavailable",
    appServerAvailable: false,
    failure: { code: "codex_unavailable", message: "Codex is not installed in this runner context.", retryable: false },
  };
}

export function nativeCodexAppServerProbeArgs(launch: ResolvedLaunch): { command: string; args: string[] } {
  return { command: launch.command, args: [...launch.args, "app-server", "--help"] };
}

export function wslCodexAppServerProbeArgs(distro: string, launch: ResolvedLaunch): { command: "wsl.exe"; args: string[] } {
  return { command: "wsl.exe", args: ["-d", distro, "--exec", launch.command, ...launch.args, "app-server", "--help"] };
}

/** `codex sandbox` running the trusted probe command, or null when the host has none. */
export function nativeCodexCommandSandboxProbeArgs(
  launch: ResolvedLaunch,
  probeCommand: string[] | null = codexSandboxProbeCommand()?.argv ?? null,
): { command: string; args: string[] } | null {
  return probeCommand ? { command: launch.command, args: [...launch.args, "sandbox", "--", ...probeCommand] } : null;
}

/** Fold the host's `codex sandbox` probe into a supported App Server row (#3843). Only bubblewrap's
 * own namespace refusal, with the probe command never started, makes Codex unsupported: the runner
 * can stand in for its sandbox only inside its own bubblewrap, which needs the same namespaces. Any
 * other result, including a Codex whose `sandbox` subcommand has another shape, leaves the row as
 * it was, and the launch probe still decides each session. */
export function applyCodexCommandSandboxProbe(
  compatibility: CodexAppServerCapabilities,
  result: ProbeResult,
): CodexAppServerCapabilities {
  if (compatibility.status !== "supported" || result.timedOut || result.errorCode) return compatibility;
  const probe = classifyCodexSandboxProbe(result.code, result.stdout, result.stderr);
  if (probe.outcome !== "failed" || !probe.namespaceDenied) return compatibility;
  return {
    ...compatibility,
    status: "unsupported",
    failure: {
      code: "codex_sandbox_unavailable",
      message: "Codex can't sandbox its commands on this host because the kernel doesn't let unprivileged processes create user namespaces. Allow them, then rediscover.",
      retryable: true,
    },
  };
}

export async function probeNativeCodexAppServer(
  launch: ResolvedLaunch,
  version: string | undefined,
  observer: CodexProbeObserver & { env?: Record<string, string> } = {},
  platform: NodeJS.Platform = process.platform,
  versionProbe?: ProbeResult,
): Promise<CodexAppServerCapabilities> {
  const probe = nativeCodexAppServerProbeArgs(launch);
  const result = await run(probe.command, probe.args, { timeoutMs: 8000, maxBuffer: 256 * 1024, trackDescendants: true, ...observer });
  const compatibility = interpretCodexAppServerProbe(version, result, versionProbe);
  if (platform !== "linux" || compatibility.status !== "supported") return compatibility;
  const sandbox = nativeCodexCommandSandboxProbeArgs(launch);
  if (!sandbox) return compatibility;
  return applyCodexCommandSandboxProbe(compatibility, await run(sandbox.command, sandbox.args, {
    timeoutMs: 8000, maxBuffer: 64 * 1024, trackDescendants: true, ...observer,
  }));
}

export async function probeWslCodexAppServer(
  distro: string,
  launch: ResolvedLaunch,
  version: string | undefined,
  versionProbe?: ProbeResult,
): Promise<CodexAppServerCapabilities> {
  const probe = wslCodexAppServerProbeArgs(distro, launch);
  const result = await run(probe.command, probe.args, { timeoutMs: 10000, maxBuffer: 256 * 1024, isolated: true });
  return interpretCodexAppServerProbe(version, result, versionProbe);
}
