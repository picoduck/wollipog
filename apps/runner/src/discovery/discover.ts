/**
 * Agent discovery: probe the host (and every WSL distro) for installed agent CLIs,
 * returning extended AgentDefinitions with version, auth status, and capabilities.
 * Discovered agents augment the static runner config — config entries win on conflict
 * so user overrides (custom args/env/tokens) are preserved.
 */

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { withProviderCommandHomeWriteSeparation } from "../provider-command-home-write-separation.js";
import { join } from "node:path";
import { agentContextKey, CODEX_EXEC_RETIRED_CONFIG_REASON, isRetiredCodexExec } from "@wollipog/protocol";
import type {
  AgentCapabilities,
  AgentContext,
  AgentDefinition,
  AgentDriverKind,
  AgentSlashCommand,
} from "@wollipog/protocol";
import { runIsolatedProbe } from "./probe-worker-client.js";
import type { CodexProbeObserver } from "../codex-probe.js";
import { capabilitiesFor } from "../catalog.js";
import {
  applyClaudeAgentEnvironment,
  applyNativeClaudeGitBashReadiness,
  claudeCapabilitiesFromProbe,
  claudeInstallationCompatible,
  probeNativeClaudeCode,
  parseClaudeAuthStatus,
  probeWslClaudeCode,
  resolveNativeClaudeGitBash,
  unavailableClaudeCode,
} from "./claude-code.js";
import { MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION, probeNativeCodexAppServer, probeWslCodexAppServer, unavailableCodexAppServer,
  versionAtLeast } from "./codex-app-server.js";
import type { CodexVerifications } from "./codex-verifications.js";
import { discoverAgentModels, type AgentModelDiscovery } from "./models.js";
import { checkHarnessUpdate } from "./harness-updates.js";
import { unavailableNativeTuiAccounting } from "./native-tui-accounting.js";
import { probePiRpc, unavailablePiCapabilities } from "./pi-rpc.js";
import { installationId, launchTargetStillMatches, listWslDistros, resolveInWsl, resolveInWslCandidates, resolveNativeCandidates, resolvedLaunchIdentity, run, type ExecResult, type ResolvedBinary, type ResolvedLaunch } from "./resolve.js";
import { invalidateStaleNativeInstallation } from "./stale-installation.js";
import { ProviderHomeLeaseError } from "../provider-home-lease-worker-protocol.js";
import { blockedHomeReason, providerReadinessObservation } from "../provider-readiness.js";

const CONFIGURED_ACP_PROBE_TIMEOUT_MS = 20_000;
const MAX_CONCURRENT_CONFIGURED_ACP_PROBES = 4;

export interface ConfiguredAcpProbeOptions {
  cwd?: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  /** Production admission holds the same credential-HOME lease as sessions. Missing admission
   * refuses execution; the ACP initialize contract cannot stop an executable writing its HOME. */
  authorize?: (agent: AgentDefinition, env: Record<string, string>) => Promise<{ env?: Record<string, string>; settle(proofs: Promise<boolean>[]): Promise<void> }>;
  /** Separately admit the selected account/default launch HOME. Contention here must not hide
   * a successfully probed installation or label uninspected credentials as signed out. */
  authorizeLaunchHome?: ConfiguredAcpProbeOptions["authorize"];
}

/** Verify an operator-configured ACP launch with the protocol's side-effect-free initialize call.
 * Provider stderr and thrown diagnostics are deliberately reduced to fixed operator guidance: a
 * configured launch may receive credentials, so neither its environment nor its output may enter
 * runner metadata. */
export async function probeConfiguredAcpAgent(
  agent: AgentDefinition,
  env: Record<string, string>,
  options: ConfiguredAcpProbeOptions = {},
): Promise<AgentDefinition> {
  const context = agent.context ?? { kind: "native" as const };
  if (context.kind === "wsl" && (options.platform ?? process.platform) !== "win32") {
    return {
      ...agent,
      env: {},
      available: false,
      unavailableReason: "This WSL launch target is incompatible with a non-Windows runner.",
    };
  }

  const processes: Promise<boolean>[] = [];
  let authorization: Awaited<ReturnType<NonNullable<ConfiguredAcpProbeOptions["authorize"]>>> | undefined;
  let admitted = false;
  try {
    if (!options.authorize) throw new Error("provider-HOME ownership admission unavailable");
    authorization = await options.authorize(agent, env);
    admitted = true;
    const timeoutMs = options.timeoutMs ?? CONFIGURED_ACP_PROBE_TIMEOUT_MS;
    const { value: result } = await runIsolatedProbe("acp-initialize", {
      command: agent.command,
      args: [...(agent.args ?? [])],
      cwd: options.cwd ?? process.cwd(),
      env: authorization.env ?? env,
      context,
      timeoutMs,
    }, { timeoutMs, owned: true, onProcess: (proof) => processes.push(proof) });
    if (!result.ok) return { ...agent, env: {}, available: false, unavailableReason: ACP_PROBE_FAILURES[result.reason] };
    return {
      ...agent,
      env: {},
      available: true,
      unavailableReason: undefined,
      ...(result.capabilities ? { acp: result.capabilities } : {}),
    };
  } catch (error) {
    return { ...agent, env: {}, available: false, unavailableReason: admitted
      ? "The runner could not complete an ACP initialize probe of the configured launch. Rediscover agents to try again."
      : blockedHomeReason(error, "Provider HOME ownership could not be established for this configured discovery probe. Preserve lease evidence and check the runner's provider-HOME recovery diagnostics.") };
  } finally {
    if (authorization) await authorization.settle(processes);
  }
}

const ACP_PROBE_FAILURES = {
  spawn_failed: "The configured command was not found or could not be started in this execution context.",
  exited: "The configured launch exited before completing an ACP initialize probe. Check its command and arguments.",
  timed_out: "The configured launch did not complete an ACP initialize probe before the timeout.",
  invalid_response: "The configured launch did not return a valid ACP initialize response.",
} as const;

/** Probe configured ACP entries independently so one missing environment reference or broken
 * adapter cannot suppress discovery for the rest of the runner. */
export async function probeConfiguredAcpAgents(
  agents: AgentDefinition[],
  resolveEnv: (agentId: string) => Record<string, string>,
  options: ConfiguredAcpProbeOptions = {},
): Promise<AgentDefinition[]> {
  const pending = agents.filter((agent) => (agent.driver ?? "acp") === "acp");
  const results = new Array<AgentDefinition>(pending.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pending.length) {
      const index = next++;
      const agent = pending[index]!;
      try {
        results[index] = await probeConfiguredAcpAgent(agent, resolveEnv(agent.id), options);
      } catch {
        results[index] = {
          ...agent,
          env: {},
          available: false,
          unavailableReason: "The configured launch environment could not be resolved on this runner.",
        };
      }
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(MAX_CONCURRENT_CONFIGURED_ACP_PROBES, pending.length) },
    () => worker(),
  ));
  return results;
}

/** Probe configured Pi entries with their runner-resolved environment. The result is reduced to
 * metadata before it leaves the runner; credentials and provider diagnostics never cross the
 * control-plane boundary. */
export async function probeConfiguredPiAgents(
  agents: AgentDefinition[],
  resolveEnv: (agentId: string) => Record<string, string>,
  options: {
    cwd?: string;
    timeoutMs?: number;
    platform?: NodeJS.Platform;
    probe?: typeof probePiRpc;
    discovered?: AgentDefinition[];
    authorize?: ConfiguredAcpProbeOptions["authorize"];
    authorizeLaunchHome?: ConfiguredAcpProbeOptions["authorize"];
  } = {},
): Promise<AgentDefinition[]> {
  const pending = agents.filter((agent) => agent.driver === "pi");
  const results = new Array<AgentDefinition>(pending.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pending.length) {
      const index = next++;
      const agent = pending[index]!;
      const context = agent.context ?? { kind: "native" as const };
      if (context.kind === "wsl" && (options.platform ?? process.platform) !== "win32") {
        results[index] = {
          ...agent,
          env: {},
          available: false,
          unavailableReason: "This WSL launch target is incompatible with a non-Windows runner.",
        };
        continue;
      }
      let authorization: Awaited<ReturnType<NonNullable<ConfiguredAcpProbeOptions["authorize"]>>> | undefined;
      const processes: Promise<boolean>[] = [];
      try {
        const env = resolveEnv(agent.id);
        const shapeMatch = options.discovered?.find((candidate) =>
          launchKeys(agent).some((key) => launchKeys(candidate).includes(key)));
        const adoptLaunch = Boolean(shapeMatch) && !/[\\/]/.test(agent.command) && /[\\/]/.test(shapeMatch!.command);
        const launchAgent = adoptLaunch
          ? { ...shapeMatch!, args: [...(shapeMatch!.args ?? []), ...(agent.args ?? [])] }
          : agent;
        const exactLaunchMatch = Boolean(shapeMatch) && agent.command === shapeMatch!.command &&
          JSON.stringify(agent.args ?? []) === JSON.stringify(shapeMatch!.args ?? []);
        const unchangedAdoptedLaunch = adoptLaunch && (agent.args?.length ?? 0) === 0;
        if (shapeMatch && Object.keys(env).length === 0 && (unchangedAdoptedLaunch || exactLaunchMatch)) {
          results[index] = {
            ...agent,
            command: launchAgent.command,
            args: [...(launchAgent.args ?? [])],
            env: {},
            version: agent.version ?? shapeMatch.version,
            available: shapeMatch.available,
            authStatus: shapeMatch.authStatus,
            capabilities: shapeMatch.capabilities,
            piAgentControl: shapeMatch.piAgentControl,
            unavailableReason: shapeMatch.unavailableReason,
          };
          continue;
        }
        if (!options.authorize) throw new Error("provider-HOME admission unavailable");
        let launchHomeAdmitted = false;
        let launchHomeReason = "Set up a managed profile or inspect its ownership details.";
        if (options.authorizeLaunchHome) {
          try { authorization = await options.authorizeLaunchHome(launchAgent, env); launchHomeAdmitted = true; }
          catch (error) {
            // Retain installation capability without inspecting a busy launch HOME.
            if (error instanceof ProviderHomeLeaseError) launchHomeReason = error.message;
          }
        }
        authorization ??= await options.authorize(launchAgent, env);
        const result = await (options.probe ?? probePiRpc)(
          { command: launchAgent.command, args: [...(launchAgent.args ?? [])] },
          context,
          {
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
            env: authorization.env ?? env,
            installationOnly: !!options.authorizeLaunchHome && !launchHomeAdmitted,
            onProcess: (proof) => processes.push(proof),
          },
        );
        results[index] = {
          ...agent,
          command: launchAgent.command,
          args: [...(launchAgent.args ?? [])],
          env: {},
          available: options.authorizeLaunchHome && !launchHomeAdmitted ? false : result.available,
          authStatus: options.authorizeLaunchHome && !launchHomeAdmitted ? "unknown" : result.authStatus,
          capabilities: result.capabilities,
          piAgentControl: result.piAgentControl,
          unavailableReason: options.authorizeLaunchHome && !launchHomeAdmitted
            ? `The launch account could not be inspected. ${launchHomeReason}`
            : result.unavailableReason,
        };
      } catch (error) {
        results[index] = {
          ...agent,
          env: {},
          available: false,
          authStatus: "unknown",
          capabilities: unavailablePiCapabilities(),
          unavailableReason: blockedHomeReason(error, "The configured Pi launch environment could not be resolved or probed on this runner."),
        };
      } finally {
        await authorization?.settle(options.probe && processes.length === 0 ? [Promise.resolve(false)] : processes);
      }
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(MAX_CONCURRENT_CONFIGURED_ACP_PROBES, pending.length) },
    () => worker(),
  ));
  return results;
}

/** Where each driver keeps user-defined slash commands / prompts ($HOME-relative). */
const COMMAND_DIRS: Partial<Record<AgentDriverKind, { dir: string; source: AgentSlashCommand["source"] }[]>> = {
  "claude-code": [{ dir: ".claude/commands", source: "user" }],
};

/** Filesystem command sources for the agent-level catalog. Codex custom prompts and skills are
 * not part of it: they are session-scoped (`$CODEX_HOME` and the thread's `skills/list`) and are
 * advertised per session by the Codex App Server launch. Exported to keep that boundary tested. */
export function commandDirectoriesForDriver(
  driver: AgentDriverKind,
): readonly { dir: string; source: AgentSlashCommand["source"] }[] {
  return COMMAND_DIRS[driver] ?? [];
}

function nativeSlashCommands(driver: AgentDriverKind, env: Record<string, string> = {}): AgentSlashCommand[] {
  const out: AgentSlashCommand[] = [];
  for (const { dir, source } of commandDirectoriesForDriver(driver)) {
    try {
      const path = driver === "claude-code" && env.CLAUDE_CONFIG_DIR
        ? join(env.CLAUDE_CONFIG_DIR, "commands") : join(env.HOME ?? homedir(), dir);
      for (const f of readdirSync(path)) {
        if (f.endsWith(".md")) out.push({ name: f.slice(0, -3), source });
      }
    } catch {
      /* dir absent */
    }
  }
  return out;
}

async function wslSlashCommands(distro: string, driver: AgentDriverKind): Promise<AgentSlashCommand[]> {
  const out: AgentSlashCommand[] = [];
  for (const { dir, source } of commandDirectoriesForDriver(driver)) {
    const r = await run("wsl.exe", ["-d", distro, "--exec", "sh", "-c", `ls "$HOME/${dir}"/*.md 2>/dev/null`], {
      timeoutMs: 6000, isolated: true,
    });
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/([^/\\]+)\.md$/);
      if (m) out.push({ name: m[1]!, source });
    }
  }
  return out;
}

/** Discovery is only a UI/admission precondition. The root-installed launcher repeats every
 * executable and kernel check immediately before preparing a launch, so this cannot become an
 * authority-bearing pathname check. Keep the probe fixed to distro-owned system paths. */
async function probeWslSafeLauncher(distro: string, nodeRuntime: string | undefined): Promise<{ bwrapRuntime: string } | null> {
  if (!nodeRuntime?.startsWith("/") || /[\0\r\n]/u.test(nodeRuntime)) return null;
  const script = [
    "set -eu",
    "node=$1",
    "test \"$(id -u)\" != 0",
    "compiler=$(readlink -f /usr/bin/cc); case \"$compiler\" in /usr/bin/*) ;; *) exit 125;; esac",
    "for file in \"$compiler\" /usr/bin/bwrap \"$node\"; do",
    "  test -f \"$file\" && test ! -L \"$file\"",
    "  while test \"$file\" != /; do",
    "    test ! -L \"$file\"; test \"$(stat -c %u \"$file\")\" = 0",
    "    mode=$(stat -c %a \"$file\"); test $((0$mode & 022)) = 0",
    "    file=${file%/*}; test -n \"$file\" || file=/",
    "  done",
    "done",
    "/usr/bin/bwrap --help",
  ].join("\n");
  const result = await run("wsl.exe", ["-d", distro, "--exec", "sh", "-c", script, "wollipog-probe", nodeRuntime], { timeoutMs: 5_000, isolated: true });
  if (result.code !== 0) return null;
  const help = `${result.stdout}\n${result.stderr}`;
  return ["--bind-fd", "--ro-bind-fd"].every((flag) => help.includes(flag))
    ? { bwrapRuntime: "/usr/bin/bwrap" }
    : null;
}

/** Curated capabilities + the agent's discovered slash commands. Dynamic model discovery is applied
 * to the merged agent list afterward (enrichAgentModels), so config + discovered agents share it. */
function withSlashCommands(driver: AgentDriverKind, slashCommands: AgentSlashCommand[]): AgentCapabilities | undefined {
  const caps = capabilitiesFor(driver);
  return caps ? { ...caps, slashCommands } : undefined;
}

/** Same-turn steering and image tool results are transport contract evidence, never a static
 * driver-name assumption. A supported Codex App Server hands an MCP tool's image content to the
 * model as image input (reviewed end to end while dogfooding #1492); whether a given model accepts
 * it is that model's own `inputModalities`. */
export function verifiedCodexAppServerCapabilities(
  slashCommands: AgentSlashCommand[],
  compatibility: NonNullable<AgentDefinition["codexAppServer"]>,
): AgentCapabilities | undefined {
  const caps = withSlashCommands("codex-app-server", slashCommands);
  return caps && compatibility.status === "supported"
    ? { ...caps, supportsSteering: true, imageToolResults: true,
        ...(versionAtLeast(compatibility.installedVersion ?? "", MIN_VERIFIED_CODEX_THREAD_SAMPLE_VERSION)
          ? { supportsPromptSuggestions: true } : {}) }
    : caps;
}

function withoutConfiguredProviderAttestations(agent: AgentDefinition): AgentDefinition {
  // Native TUI accounting is a live provider-contract attestation, never configuration. A stale
  // persisted value must not survive when a v121 runner cannot rediscover the same launch.
  const {
    nativeTuiAccounting: _unverifiedAccounting,
    piAgentControl: _unverifiedPiAgentControl,
    ...withoutAccounting
  } = agent;
  const codexAppServer = withoutAccounting.codexAppServer;
  const { orchestratorApproval: _unverifiedOrchestratorApproval, ...verifiedCodexAppServer } = codexAppServer ?? {};
  const unattested = withoutConfiguredImageToolResults(codexAppServer
    ? { ...withoutAccounting, codexAppServer: verifiedCodexAppServer as typeof codexAppServer }
    : withoutAccounting);
  if ((agent.driver !== "codex-app-server" && agent.driver !== "claude-code" && agent.driver !== "pi") ||
      !(unattested.capabilities?.supportsSteering || unattested.capabilities?.supportsPromptSuggestions)) {
    return unattested;
  }
  const { supportsSteering: _unverified, supportsPromptSuggestions: _unverifiedSuggestions, ...capabilities } = unattested.capabilities;
  return { ...unattested, capabilities };
}

/** Image tool results decide who may approve UI evidence, so no configuration can claim them. */
function withoutConfiguredImageToolResults(agent: AgentDefinition): AgentDefinition {
  if (agent.capabilities?.imageToolResults === undefined) return agent;
  const { imageToolResults: _unverified, ...capabilities } = agent.capabilities;
  return { ...agent, capabilities };
}

/** `driver|context` key so agents sharing an execution context read the same model source once. */
function modelKey(a: AgentDefinition): string {
  const ctx = a.context ?? { kind: "native" as const };
  const contextKey = ctx.kind === "wsl" ? `wsl:${ctx.distro}` : "native";
  return JSON.stringify([a.id, a.driver ?? "acp", contextKey, a.version ?? "unknown-version", a.source,
    a.env.HOME, a.env.CODEX_HOME, a.env.CLAUDE_CONFIG_DIR, a.command, ...(a.args ?? [])]);
}

/**
 * Apply DYNAMIC model discovery to a finished agent list: query each resolved version/context once
 * and override normalized capabilities on every agent sharing that launch. Covers config +
 * discovered agents alike; agents whose driver has no dynamic source keep the
 * catalog's models. Best-effort — a read failure just leaves the catalog list in place.
 */
export async function enrichAgentModels(
  agents: AgentDefinition[],
  options: { refresh?: boolean; authorize?: ConfiguredAcpProbeOptions["authorize"]; authorizeLaunchHome?: ConfiguredAcpProbeOptions["authorize"]; resolveEnv?: (agent: AgentDefinition) => Record<string, string>; log?: (message: string) => void } = {},
): Promise<AgentDefinition[]> {
  const pairs = new Map<string, AgentDefinition>();
  for (const agent of agents) pairs.set(modelKey(agent), agent);
  const discoveries = new Map<string, AgentModelDiscovery>();
  await Promise.all(
    [...pairs].map(async ([key, agent]) => {
      if (!agent.available || (agent.driver !== "codex-app-server" && agent.driver !== "claude-code")) return;
      let authorization: Awaited<ReturnType<NonNullable<ConfiguredAcpProbeOptions["authorize"]>>> | undefined;
      const processes: Promise<boolean>[] = [];
      try {
        if (!options.authorize) return;
        const env = options.resolveEnv?.(agent) ?? agent.env;
        try { authorization = await options.authorizeLaunchHome?.(agent, env); } catch { /* Busy launch HOME: use isolated installation state. */ }
        authorization ??= await options.authorize(agent, env);
        discoveries.set(key, await discoverAgentModels({ ...agent, env: authorization.env ?? env }, { ...options, onProcess: (proof) => processes.push(proof) }));
      } catch (error) {
        // Discovery cannot bypass another runner's HOME lease. The catalog list stays in place, so
        // say why: silently advertising catalog models hides which model list a picker shows.
        options.log?.(`model discovery for ${agent.id} did not run; advertising catalog models: ${
          error instanceof Error ? error.message : String(error)}`);
      }
      finally { await authorization?.settle(processes); }
    }),
  );
  return agents.map((agent) => {
    const found = discoveries.get(modelKey(agent));
    // The kept row is still supported, so only models that Codex itself listed may pass for verified.
    return agent.codexAppServer?.revalidation
      ? applyAgentModelDiscovery(withoutModels(agent), found?.source === "live" ? found : undefined)
      : applyAgentModelDiscovery(agent, found);
  });
}

function withoutModels(agent: AgentDefinition): AgentDefinition {
  return agent.capabilities ? { ...agent, capabilities: { ...agent.capabilities, models: [], effortLevels: [] } } : agent;
}

/** Losing the sign-in ends a kept result. Runs once accounts and configured keys have settled
 * `authStatus`. "unknown" is no loss: the ordinary launch checks decide. */
export function endSignedOutRevalidation(agents: AgentDefinition[]): AgentDefinition[] {
  return agents.map((agent) => {
    const kept = agent.codexAppServer?.revalidation;
    if (!kept || agent.authStatus !== "unauthenticated") return agent;
    const codexAppServer = { status: "unsupported" as const, appServerAvailable: false, failure: kept.failure };
    return withoutModels({ ...agent, version: undefined, available: false, codexAppServer,
      capabilities: verifiedCodexAppServerCapabilities(agent.capabilities?.slashCommands ?? [], codexAppServer) });
  });
}

/**
 * Model enrichment runs on the merged list, before provider-account projection. A native launch
 * HOME held by another runner leaves the merged row unavailable then, and the projection makes
 * it launchable through its account afterward, so it would otherwise advertise only the static
 * catalog. Enrich exactly the agents the projection made available; earlier results stay as-is.
 */
export async function enrichModelsForProjectedAvailability(
  enrichedFrom: readonly AgentDefinition[],
  projected: AgentDefinition[],
  enrich: (agents: AgentDefinition[]) => Promise<AgentDefinition[]>,
): Promise<AgentDefinition[]> {
  const alreadyEligible = new Set(enrichedFrom.filter((agent) => agent.available === true).map((agent) => agent.id));
  const pending = projected.filter((agent) => agent.available === true && !alreadyEligible.has(agent.id));
  if (!pending.length) return projected;
  const enriched = new Map((await enrich(pending)).map((agent) => [agent.id, agent]));
  return projected.map((agent) => enriched.get(agent.id) ?? agent);
}

/** Pure normalized-capability projection, exported so hidden-model aggregation stays regression-tested. */
export function applyAgentModelDiscovery(
  agent: AgentDefinition,
  discovery: AgentModelDiscovery | undefined,
): AgentDefinition {
  if (!discovery?.models.length || !agent.capabilities) return agent;
  const models = agent.claudeCode
    ? discovery.models.map((model) => {
        if (!model.efforts?.length) return model;
        const efforts = model.efforts.filter((effort) => agent.claudeCode!.effortLevels.includes(effort));
        return { ...model, efforts: efforts.length ? efforts : undefined };
      })
    : discovery.models;
  const visible = models.filter((model) => !model.hidden);
  const efforts = [...new Set(visible.flatMap((model) => model.efforts ?? []))];
  const advertisedModalities = visible.flatMap((model) => model.inputModalities ?? []);
  return {
    ...agent,
    capabilities: {
      ...agent.capabilities,
      models,
      modelSource: discovery.source,
      effortLevels: agent.claudeCode
        ? agent.claudeCode.effortLevels
        : efforts.length ? efforts : agent.capabilities.effortLevels,
      supportsImages: agent.claudeCode
        ? agent.claudeCode.streamJsonImages && (
            advertisedModalities.length ? advertisedModalities.includes("image") : agent.capabilities.supportsImages
          )
        : advertisedModalities.length
          ? advertisedModalities.includes("image")
          : agent.capabilities.supportsImages,
    },
  };
}

interface KnownAgent {
  id: string;
  name: string;
  /** Binary name to resolve on PATH / inside the distro. */
  bin: string;
  driver: AgentDriverKind;
  /** Path under $HOME whose existence means the agent is logged in. */
  authFile?: string;
}

const KNOWN: KnownAgent[] = [
  { id: "claude-code", name: "Claude Code", bin: "claude", driver: "claude-code", authFile: ".claude/.credentials.json" },
  { id: "codex", name: "Codex", bin: "codex", driver: "codex", authFile: ".codex/auth.json" },
  { id: "pi", name: "Pi", bin: "pi", driver: "pi" },
];

/** One resolved Codex launch becomes its App Server row. The `codex exec` row discovery used to
 * pair with it is retired (#3259). */
export function codexAgentDefinitions(
  base: AgentDefinition,
  compatibility: NonNullable<AgentDefinition["codexAppServer"]>,
  slashCommands: AgentSlashCommand[],
): AgentDefinition[] {
  const supported = compatibility.status === "supported";
  const signedIn = base.authStatus !== "unauthenticated";
  return [{
    ...base,
    driver: "codex-app-server",
    // Keep installation capability visible while launch readiness follows the intended account.
    // Add Account may use this installed CLI even when its current launch account is unavailable.
    available: supported && signedIn && base.available !== false,
    // The host fix is named where the Machine's agents are listed, before any session exists.
    ...(compatibility.failure?.code === "codex_sandbox_unavailable" ? { unavailableReason: compatibility.failure.message } : {}),
    capabilities: verifiedCodexAppServerCapabilities(slashCommands, compatibility),
    codexAppServer: compatibility,
    ...(base.authStatus === "authenticated" ? { codexBillingSource: "provider_account" as const } : {}),
  }];
}

/** A replacement during native probes cannot inherit their version or a different driver row. */
export function nativeDiscoveredDefinitions(
  base: AgentDefinition,
  codexAppServer: AgentDefinition["codexAppServer"],
  slashCommands: AgentSlashCommand[],
): AgentDefinition[] {
  const candidates = codexAppServer ? codexAgentDefinitions(base, codexAppServer, slashCommands) : [base];
  const checked = invalidateStaleNativeInstallation(candidates[0]!);
  return checked !== candidates[0] ? [checked] : candidates;
}

/** An explicit agent-config `OPENAI_API_KEY` is a deliberate API-billing Codex setup: the drivers
 * honor it (they scrub only the daemon-inherited key), so a missing `~/.codex/auth.json` must not
 * gate that entry. Mirrors the Claude config-auth carve-out applied in the same merge.
 *
 * The key itself is not visible here in production — the runner redacts config env before the
 * merge — so the trigger is the config row's non-secret auth assertion (set where the env is
 * redacted). For an already-authenticated discovered row the recompute is a no-op, because the
 * availability formula below equals the discovery gate with a confirmed login. */
export function applyCodexAgentEnvironment(agent: AgentDefinition, preserveAvailability = false): AgentDefinition {
  if (agent.driver !== "codex" && agent.driver !== "codex-app-server") return agent;
  if (!agent.env?.OPENAI_API_KEY && agent.authStatus !== "authenticated") return agent;
  return {
    ...agent,
    authStatus: "authenticated",
    ...(agent.env?.OPENAI_API_KEY ? { codexBillingSource: "api" as const } : {}),
    available: preserveAvailability
      ? agent.available
      : agent.driver === "codex-app-server"
        ? agent.codexAppServer?.status === "supported"
        : true,
  };
}

/** Keep Codex absence explicit per context without advertising a non-existent exec fallback. */
export function unavailableCodexAgentDefinition(
  id: string,
  name: string,
  context: AgentContext,
): AgentDefinition {
  return {
    id,
    name,
    command: "codex",
    args: [],
    env: {},
    bin: "codex",
    driver: "codex-app-server",
    context,
    available: false,
    authStatus: "unknown",
    capabilities: withSlashCommands("codex-app-server", []),
    source: "discovered",
    codexAppServer: unavailableCodexAppServer(),
    nativeTuiAccounting: unavailableNativeTuiAccounting("codex", undefined, false),
  };
}

/** Keep Claude absence explicit per context so missing-install remediation is visible. */
export function unavailableClaudeAgentDefinition(
  id: string,
  name: string,
  context: AgentContext,
): AgentDefinition {
  const claudeCode = unavailableClaudeCode();
  return {
    id,
    name,
    command: "claude",
    args: [],
    env: {},
    bin: "claude",
    driver: "claude-code",
    context,
    available: false,
    authStatus: "unknown",
    capabilities: withSlashCommands("claude-code", []),
    source: "discovered",
    claudeCode,
    nativeTuiAccounting: unavailableNativeTuiAccounting("claude-code", undefined, false),
  };
}

/** Keep Pi absence explicit so onboarding can offer exact installation guidance without ever
 * presenting a configured-but-unverified runtime as ready. */
export function unavailablePiAgentDefinition(
  id: string,
  name: string,
  context: AgentContext,
): AgentDefinition {
  return {
    id,
    name,
    command: "pi",
    args: [],
    env: {},
    bin: "pi",
    driver: "pi",
    context,
    available: false,
    authStatus: "unknown",
    unavailableReason: "Pi is not installed. Install `@earendil-works/pi-coding-agent`, authenticate a provider, then rediscover.",
    capabilities: unavailablePiCapabilities(),
    source: "discovered",
  };
}

const LOOKUP_LOST = { code: "probe_failed" as const, retryable: true,
  message: "Wollipog couldn't look for this installation. It tries again automatically, or you can rediscover now." };

/** A lookup got no answer, so finding nothing does not mean that the harness is missing. */
function lookedForInVain(missing: AgentDefinition): AgentDefinition {
  return { ...missing, unavailableReason: LOOKUP_LOST.message,
    ...(missing.claudeCode ? { claudeCode: { ...missing.claudeCode, status: "unsupported", failure: LOOKUP_LOST } } : {}),
    ...(missing.codexAppServer ? { codexAppServer: { ...missing.codexAppServer, status: "unsupported", failure: LOOKUP_LOST } } : {}) };
}

/** Pull a semver-ish token out of `--version` output, else the trimmed first line. */
export function parseVersion(s: string): string | undefined {
  const m = s.match(/\d+\.\d+\.\d+[\w.-]*/);
  if (m) return m[0];
  const line = s.split(/\r?\n/)[0]?.trim();
  return line || undefined;
}

type AuthStatus = "authenticated" | "unauthenticated" | "unknown";

export function supportedWslAgentControlNodeRuntime(
  launch: ResolvedLaunch | null,
  versionOutput: string,
): string | undefined {
  if (!launch?.command.startsWith("/") || launch.args.length !== 0) return undefined;
  const major = Number(versionOutput.trim().match(/^v(\d+)\./u)?.[1]);
  return Number.isInteger(major) && major >= 22 ? launch.command : undefined;
}

async function nativeProbe(k: KnownAgent, launch: ResolvedLaunch, observer: CodexProbeObserver & { env?: Record<string, string> }): Promise<{ version?: string; versionProbe: ExecResult; authStatus: AuthStatus }> {
  const v = await run(launch.command, [...launch.args, "--version"], { timeoutMs: 5000, trackDescendants: true, ...observer });
  const version = v.code === 0 ? parseVersion(v.stdout || v.stderr) : undefined;
  const authFile = k.bin === "codex" && observer.env?.CODEX_HOME
    ? join(observer.env.CODEX_HOME, "auth.json")
    : k.authFile ? join(observer.env?.HOME ?? homedir(), k.authFile) : undefined;
  const authStatus = authFile ? localAuthFileStatus(authFile) : "unknown";
  return { version, versionProbe: v, authStatus };
}

async function wslProbe(
  distro: string,
  k: KnownAgent,
  launch: ResolvedLaunch,
): Promise<{ version?: string; versionProbe: ExecResult; authStatus: AuthStatus }> {
  const [v, a] = await Promise.all([
    run("wsl.exe", ["-d", distro, "--exec", launch.command, ...launch.args, "--version"], { timeoutMs: 8000, isolated: true }),
    k.authFile
      ? run("wsl.exe", ["-d", distro, "--exec", "sh", "-c", `test -f "$HOME/${k.authFile}"`], { timeoutMs: 6000, isolated: true })
      : Promise.resolve({ code: 2, stdout: "", stderr: "" }),
  ]);
  return {
    version: v.code === 0 ? parseVersion(v.stdout || v.stderr) : undefined,
    versionProbe: v,
    authStatus: probedAuthFileStatus(a),
  };
}

/** Only a completed probe may claim the auth file is absent: "unauthenticated" gates selection,
 * and a probe that could not run has confirmed nothing. `test -f` itself exits 0 or 1; any other
 * code (127 no shell, 126 not executable, wsl.exe failures) is the probe failing, not a missing
 * file. Exported pure so the gate-feeding interpretation stays regression-tested. */
export function probedAuthFileStatus(a: { code: number | null; timedOut?: boolean; errorCode?: string }): AuthStatus {
  if (a.timedOut || a.errorCode) return "unknown";
  if (a.code === 0) return "authenticated";
  return a.code === 1 ? "unauthenticated" : "unknown";
}

/** Same confirmed-absence rule for the native stat: only ENOENT/ENOTDIR prove the file is
 * missing; EACCES or I/O errors leave auth undetermined and must not gate selection. */
export function localAuthFileStatus(path: string, stat: typeof statSync = statSync): AuthStatus {
  try {
    stat(path);
    return "authenticated";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "unauthenticated" : "unknown";
  }
}

/** Probe the native host + every WSL distro for known agent CLIs. `verifications` lets a Codex row keep
 * what it proved while a check gets no answer. `onLost` reports a lost lookup that no row can show. */
export async function discoverAgents(options: Pick<ConfiguredAcpProbeOptions, "authorize" | "authorizeLaunchHome"> &
  { verifications?: CodexVerifications; onLost?: () => void } = {}): Promise<AgentDefinition[]> {
  // Probe in parallel, but publish in resolver order. A bare configured command must always
  // adopt the PATH-first installation even when its version/update probe finishes last.
  const nativeSlots: AgentDefinition[][][] = KNOWN.map(() => []);

  // Runner integration tests opt out of host discovery, or supply only fixture providers.
  const fixtureBin = process.env.WOLLIPOG_TEST_PROVIDER_BIN;
  // Native host.
  await Promise.all(
    KNOWN.map(async (k, knownIndex) => {
      let lost = false;
      const bins = await resolveNativeCandidates(k.bin, fixtureBin, () => { lost = true; });
      if (bins.length === 0) {
        if (k.bin === "codex") nativeSlots[knownIndex]![0] = [unavailableCodexAgentDefinition("codex", "Codex", { kind: "native" })];
        if (k.bin === "claude") nativeSlots[knownIndex]![0] = [unavailableClaudeAgentDefinition("claude-code", "Claude Code", { kind: "native" })];
        if (k.bin === "pi") nativeSlots[knownIndex]![0] = [unavailablePiAgentDefinition("pi", "Pi", { kind: "native" })];
        if (lost) nativeSlots[knownIndex] = nativeSlots[knownIndex]!.map((slot) => slot.map(lookedForInVain));
        return;
      }
      await Promise.all(bins.map(async (bin, index) => {
      const suffix = installationId({ kind: "native" }, bin);
      const installation = { id: suffix, path: bin.path, via: bin.via, targetIdentity: resolvedLaunchIdentity(bin) };
      if (!launchTargetStillMatches(bin.launch, { kind: "native" }, installation.targetIdentity)) {
        const unavailable = k.bin === "codex"
          ? unavailableCodexAgentDefinition(k.id, k.name, { kind: "native" })
          : k.bin === "claude"
            ? unavailableClaudeAgentDefinition(k.id, k.name, { kind: "native" })
            : unavailablePiAgentDefinition(k.id, k.name, { kind: "native" });
        nativeSlots[knownIndex]![index] = [invalidateStaleNativeInstallation({
          ...unavailable,
          id: index === 0 ? k.id : `${k.id}-installation-${suffix}`,
          name: index === 0 ? k.name : `${k.name} (${bin.path})`,
          command: bin.launch.command,
          args: bin.launch.args,
          installation,
        })];
        return;
      }
      let authorization: Awaited<ReturnType<NonNullable<ConfiguredAcpProbeOptions["authorize"]>>> | undefined;
      const probeAgent: AgentDefinition = { id: k.id, name: k.name, command: bin.launch.command,
        args: bin.launch.args, driver: k.driver, env: {}, source: "discovered", context: { kind: "native" } };
      try {
      if (!options.authorize) throw new Error("provider-HOME admission unavailable");
      authorization = await options.authorize(probeAgent, {});
      } catch (error) {
        const id = index === 0 ? k.id : `${k.id}-installation-${suffix}`;
        const name = index === 0 ? k.name : `${k.name} (${bin.path})`;
        const unavailable = k.bin === "codex" ? unavailableCodexAgentDefinition(id, name, { kind: "native" })
          : k.bin === "claude" ? unavailableClaudeAgentDefinition(id, name, { kind: "native" })
            : unavailablePiAgentDefinition(id, name, { kind: "native" });
        const message = error instanceof ProviderHomeLeaseError
          ? `Provider HOME ownership blocked discovery. ${error.message}`
          : "Provider HOME ownership could not be established for discovery. Preserve lease evidence and inspect the runner's recovery diagnostics.";
        const failure = { code: "probe_failed" as const, message, retryable: true };
        const blocked: AgentDefinition = { ...unavailable,
          ...(unavailable.claudeCode ? { claudeCode: { ...unavailable.claudeCode, status: "unsupported" as const, failure } } : {}),
          ...(unavailable.codexAppServer ? { codexAppServer: { ...unavailable.codexAppServer, status: "unsupported" as const, failure } } : {}),
          command: bin.launch.command,
          args: bin.launch.args, bin: k.bin, installation, source: "discovered",
          unavailableReason: message };
        blocked.providerReadiness = providerReadinessObservation(blocked, "unknown", error);
        blocked.providerReadiness.installationAdmission = "blocked";
        nativeSlots[knownIndex]![index] = [blocked];
        return;
      }
      const processes: Promise<boolean>[] = [];
      const observer = { env: authorization.env, onProcess: (proof: Promise<boolean>) => processes.push(proof) };
      try {
      let gitBashLost = false;
      const gitBashPath = k.bin === "claude" ? await resolveNativeClaudeGitBash({ onLost: () => { gitBashLost = true; } }) : undefined;
      let claudeCode = k.bin === "claude"
        ? applyNativeClaudeGitBashReadiness(await probeNativeClaudeCode(bin.launch, bin.via, observer), gitBashPath)
        : undefined;
      if (claudeCode && gitBashLost && !gitBashPath) claudeCode = { ...claudeCode, failure: LOOKUP_LOST };
      let { version, versionProbe, authStatus }: Partial<Awaited<ReturnType<typeof nativeProbe>>> = claudeCode
        ? { version: claudeCode.installedVersion, authStatus: claudeCode.auth.status }
        : await nativeProbe(k, bin.launch, observer);
      let codexAppServer = k.bin === "codex"
        ? await probeNativeCodexAppServer(bin.launch, version, observer, process.platform, versionProbe) : undefined;
      let piRpc = k.bin === "pi" ? await probePiRpc(bin.launch, { kind: "native" }, { ...observer, installationOnly: true }) : undefined;
      let commandEnv = authorization.env;
      let launchHomeUnavailableReason: string | undefined;
      let launchHomeError: unknown;
      if (options.authorizeLaunchHome) {
        let launchAuthorization: typeof authorization | undefined = undefined;
        const launchProcesses: Promise<boolean>[] = [];
        try {
          launchAuthorization = await options.authorizeLaunchHome(probeAgent, {});
          const launchObserver = { env: launchAuthorization.env, onProcess: (proof: Promise<boolean>) => launchProcesses.push(proof) };
          if (k.bin === "claude") {
            const auth = parseClaudeAuthStatus(await run(bin.launch.command, [...bin.launch.args, "auth", "status"],
              { ...launchObserver, timeoutMs: 5_000, trackDescendants: true }));
            authStatus = auth.status;
            if (claudeCode) {
              const compatible = claudeInstallationCompatible(claudeCode.status);
              claudeCode = { ...claudeCode, auth,
                ...(compatible ? { status: auth.status === "unauthenticated" ? "unauthenticated" as const : "ready" as const,
                  failure: auth.status === "unauthenticated"
                    ? { code: "unauthenticated" as const, message: "Claude Code is not signed in. Run `claude auth login`." }
                    : undefined } : {}) };
            }
          } else if (k.bin === "codex") {
            authStatus = (await nativeProbe(k, bin.launch, launchObserver)).authStatus;
          } else if (k.bin === "pi") {
            piRpc = await probePiRpc(bin.launch, { kind: "native" }, launchObserver);
          }
          commandEnv = launchAuthorization.env;
        } catch (error) {
          // Installation state proves no fact about an uninspected launch HOME's credentials.
          launchHomeError = error;
          authStatus = "unknown";
          if (claudeCode && claudeCode.status === "unauthenticated") {
            claudeCode = { ...claudeCode, status: "ready", auth: { status: "unknown", billingSource: "unknown" }, failure: undefined };
          }
          if (piRpc) piRpc = { ...piRpc, authStatus: "unknown" };
          launchHomeUnavailableReason = error instanceof ProviderHomeLeaseError
            ? `The launch account could not be inspected. ${error.message}`
            : "The launch account could not be inspected. Set up a managed profile or inspect its ownership details.";
        } finally { await launchAuthorization?.settle(launchProcesses); }
      }
      if (codexAppServer && options.verifications) {
        ({ version, capability: codexAppServer } = options.verifications.settle(suffix, { version, capability: codexAppServer,
          // A launch HOME that could not be inspected ends a kept result, and proves none.
          identity: launchHomeError ? undefined : installation.targetIdentity, home: JSON.stringify([commandEnv?.HOME, commandEnv?.USERPROFILE, commandEnv?.CODEX_HOME]) }));
      }
      const update = launchTargetStillMatches(bin.launch, { kind: "native" }, installation.targetIdentity)
        ? await checkHarnessUpdate(k.bin as "claude" | "codex" | "pi", bin, { kind: "native" }, version,
          k.bin === "codex" ? codexAppServer?.status === "supported" : k.bin === "claude" ? claudeInstallationCompatible(claudeCode?.status) : piRpc?.available === true, observer)
        : undefined;
      const slashCommands = nativeSlashCommands(k.driver, commandEnv);
      const catalogCapabilities = withSlashCommands(k.driver, slashCommands);
      const base: AgentDefinition = {
        id: index === 0 ? k.id : `${k.id}-installation-${suffix}`,
        name: index === 0 ? k.name : `${k.name} (${bin.path})`,
        // The launch shape, not the shim path: a version-manager npm shim is a node script that
        // the daemon's non-login PATH can't run, so it launches as `<version>/bin/node <shim>`.
        command: bin.launch.command,
        args: bin.launch.args,
        // The logical name is the stable launch-target identity — the node-wrapped launch's
        // command ("node") and entry file (possibly cli.js/index.js) identify nothing.
        bin: k.bin,
        env: gitBashPath ? { CLAUDE_CODE_GIT_BASH_PATH: gitBashPath } : {},
        driver: k.driver,
        context: { kind: "native" },
        version,
        update,
        available: !launchHomeUnavailableReason && (piRpc ? piRpc.available : claudeCode ? claudeCode.status === "ready" : true),
        authStatus: piRpc?.authStatus ?? authStatus,
        unavailableReason: launchHomeUnavailableReason ?? piRpc?.unavailableReason,
        capabilities: piRpc?.capabilities ?? (claudeCode && catalogCapabilities
          ? claudeCapabilitiesFromProbe(catalogCapabilities, claudeCode)
          : catalogCapabilities),
        ...(piRpc?.piAgentControl ? { piAgentControl: piRpc.piAgentControl } : {}),
        source: "discovered",
        installation,
        ...(codexAppServer ? { codexAppServer } : {}),
        ...(claudeCode ? { claudeCode } : {}),
        ...(k.bin !== "pi" ? { nativeTuiAccounting: unavailableNativeTuiAccounting(
          k.bin === "claude" ? "claude-code" : "codex",
          version,
          k.bin === "claude" ? claudeCode?.streamJsonInput === true : codexAppServer?.appServerAvailable === true,
        ) } : {}),
      };
      base.providerReadiness = providerReadinessObservation(base, base.authStatus ?? "unknown", launchHomeError);
      base.providerReadiness.installationAdmission = "permitted";
      nativeSlots[knownIndex]![index] = nativeDiscoveredDefinitions(base, codexAppServer, slashCommands);
      } finally {
        await authorization.settle(processes);
      }
      }));
    }),
  );

  // Each WSL distro (Windows only; empty elsewhere).
  const distros = fixtureBin === undefined ? await listWslDistros(options.onLost) : [];
  const wslSlots: AgentDefinition[][][][] = distros.map(() => KNOWN.map(() => []));
  await Promise.all(
    distros.flatMap((distro, distroIndex) =>
      KNOWN.map(async (k, knownIndex) => {
        let lost = false;
        const [bins, node] = await Promise.all([resolveInWslCandidates(distro, k.bin, () => { lost = true; options.onLost?.(); }), resolveInWsl(distro, "node")]);
        if (bins.length === 0) {
          if (k.bin === "codex") {
            wslSlots[distroIndex]![knownIndex]![0] = [unavailableCodexAgentDefinition(
              `codex-wsl-${distro}`,
              `Codex (WSL: ${distro})`,
              { kind: "wsl", distro },
            )];
          }
          if (k.bin === "claude") {
            wslSlots[distroIndex]![knownIndex]![0] = [unavailableClaudeAgentDefinition(
              `claude-code-wsl-${distro}`,
              `Claude Code (WSL: ${distro})`,
              { kind: "wsl", distro },
            )];
          }
          if (k.bin === "pi") {
            wslSlots[distroIndex]![knownIndex]![0] = [unavailablePiAgentDefinition(
              `pi-wsl-${distro}`,
              `Pi (WSL: ${distro})`,
              { kind: "wsl", distro },
            )];
          }
          if (lost) wslSlots[distroIndex]![knownIndex] = wslSlots[distroIndex]![knownIndex]!.map((slot) => slot.map(lookedForInVain));
          return;
        }
        await Promise.all(bins.map(async (bin, index) => {
        const suffix = installationId({ kind: "wsl", distro }, bin);
        const [baseProbe, slash, nodeVersion, safeLauncher] = await Promise.all([
          k.bin === "claude" ? probeWslClaudeCode(distro, bin.launch, bin.via) : wslProbe(distro, k, bin.launch),
          wslSlashCommands(distro, k.driver),
          node ? run("wsl.exe", ["-d", distro, "--exec", node.launch.command, ...node.launch.args, "--version"], { timeoutMs: 5_000, isolated: true }) : null,
          probeWslSafeLauncher(distro, node?.launch.command),
        ]);
        const agentControlRuntime = supportedWslAgentControlNodeRuntime(
          node?.launch ?? null,
          nodeVersion?.code === 0 ? nodeVersion.stdout || nodeVersion.stderr : "",
        );
        const claudeCode = k.bin === "claude" ? baseProbe as NonNullable<AgentDefinition["claudeCode"]> : undefined;
        let { version, versionProbe, authStatus }: Partial<Awaited<ReturnType<typeof wslProbe>>> = claudeCode
          ? { version: claudeCode.installedVersion, authStatus: claudeCode.auth.status }
          : baseProbe as Awaited<ReturnType<typeof wslProbe>>;
        let codexAppServer = k.bin === "codex" ? await probeWslCodexAppServer(distro, bin.launch, version, versionProbe) : undefined;
        if (codexAppServer && options.verifications) {
          ({ version, capability: codexAppServer } = options.verifications.settle(suffix, { version, capability: codexAppServer,
            // Its paths alone would not show a replaced file or another user. The fingerprint has the HOME.
            identity: bin.fingerprint && JSON.stringify([bin.identity, bin.fingerprint]), home: "" }));
        }
        const piRpc = k.bin === "pi" ? await probePiRpc(bin.launch, { kind: "wsl", distro }) : undefined;
        const update = await checkHarnessUpdate(k.bin as "claude" | "codex" | "pi", bin, { kind: "wsl", distro }, version,
          k.bin === "codex" ? codexAppServer?.status === "supported" : k.bin === "claude" ? claudeInstallationCompatible(claudeCode?.status) : piRpc?.available === true);
        const catalogCapabilities = withSlashCommands(k.driver, slash);
        const base: AgentDefinition = {
          id: index === 0 ? `${k.id}-wsl-${distro}` : `${k.id}-wsl-${distro}-installation-${suffix}`,
          name: index === 0 ? `${k.name} (WSL: ${distro})` : `${k.name} (WSL: ${distro}, ${bin.path})`,
          command: bin.launch.command,
          args: bin.launch.args,
          bin: k.bin,
          env: {},
          driver: k.driver,
          context: { kind: "wsl", distro },
          version,
          update,
          available: piRpc ? piRpc.available : claudeCode ? claudeCode.status === "ready" : true,
          authStatus: piRpc?.authStatus ?? authStatus,
          unavailableReason: piRpc?.unavailableReason,
          capabilities: piRpc?.capabilities ?? (claudeCode && catalogCapabilities
            ? claudeCapabilitiesFromProbe(catalogCapabilities, claudeCode)
            : catalogCapabilities),
          source: "discovered",
          installation: { id: suffix, path: bin.path, via: bin.via, targetIdentity: resolvedLaunchIdentity(bin) },
          ...(agentControlRuntime
            ? { wslAgentControl: { protocolVersion: 1 as const, nodeRuntime: agentControlRuntime,
                ...(safeLauncher ? { safeLauncherProtocolVersion: 1 as const,
                  bwrapRuntime: safeLauncher.bwrapRuntime } : {}) } }
            : {}),
          ...(codexAppServer ? { codexAppServer } : {}),
          ...(claudeCode ? { claudeCode } : {}),
          ...(k.bin !== "pi" ? { nativeTuiAccounting: unavailableNativeTuiAccounting(
            k.bin === "claude" ? "claude-code" : "codex",
            version,
            k.bin === "claude" ? claudeCode?.streamJsonInput === true : codexAppServer?.appServerAvailable === true,
          ) } : {}),
        };
        wslSlots[distroIndex]![knownIndex]![index] = codexAppServer ? codexAgentDefinitions(base, codexAppServer, slash) : [base];
        }));
      }),
    ),
  );

  const found = [...nativeSlots.flat(2), ...wslSlots.flat(3)];
  // Defensive: collapse any duplicate ids (e.g. two distros that resolve identically).
  const byId = new Map<string, AgentDefinition>();
  for (const a of found) if (!byId.has(a.id)) byId.set(a.id, a);
  return withProviderCommandHomeWriteSeparation([...byId.values()]);
}

/** Basename of a command, treating it as either a Windows or POSIX path. */
function commandBase(cmd: string): string {
  const norm = cmd.replace(/\\/g, "/");
  return norm.slice(norm.lastIndexOf("/") + 1) || cmd;
}

/** The launch-SHAPE identity: derived purely from command/args (never `bin`), so a config entry
 * that pins the exact resolved launch (node + entry script) still matches the discovered agent.
 * Bare names compare by BASENAME; node-wrapped shims key on the SCRIPT's basename — except
 * generically-named entry files (index.js / cli.js / main.js, common npm layouts), which would
 * falsely unify DIFFERENT agents and key on the full script path instead. */
function launchShapeKey(a: AgentDefinition): string {
  const ctx = a.context?.kind === "wsl" ? `wsl:${a.context.distro}` : "native";
  let base = commandBase(a.command);
  const script = a.args?.[0];
  if (/^node(\.exe)?$/i.test(base) && script) {
    const scriptBase = commandBase(script).replace(/\.(c|m)?js$/i, "");
    base = /^(index|cli|main|bin)$/i.test(scriptBase) ? script : scriptBase;
  } else if (/^(npx|uvx)(\.cmd|\.exe)?$/i.test(base)) {
    // Package runners are generic launchers. Key on the package argument or every Registry npx
    // agent would collapse into one launch target during config/discovery merging.
    const packageArg = (a.args ?? []).find((arg) => !arg.startsWith("-"));
    if (packageArg) base = `${base}:${packageArg}`;
  }
  return `${a.driver ?? "acp"}|${ctx}|${base}`;
}

/** Every identity an agent answers to. Discovery stamps its logical binary name (`bin`:
 * "claude"/"codex") — the ground truth a bare config name matches regardless of launch shape —
 * but the shape key is ALWAYS included too, so a config entry pinning the exact node-wrapped
 * launch (no `bin`, generic cli.js entry) still merges instead of duplicating. */
function launchKeys(a: AgentDefinition): string[] {
  const shape = launchShapeKey(a);
  if (!a.bin) return [shape];
  const ctx = a.context?.kind === "wsl" ? `wsl:${a.context.distro}` : "native";
  const binKey = `${a.driver ?? "acp"}|${ctx}|${a.bin}`;
  return binKey === shape ? [shape] : [binKey, shape];
}

/** Candidate zero owns the established agent id; all later PATH hits carry an installation
 * suffix. Prefer it even if a caller supplies discovery results in completion order. */
function isDefaultDiscoveredInstallation(agent: AgentDefinition): boolean {
  if (!agent.installation) return false;
  const base = agent.driver === "claude-code" ? "claude-code"
    : agent.driver === "codex-app-server" ? "codex"
      : agent.driver === "pi" ? "pi" : null;
  if (!base) return false;
  return agent.id === (agent.context?.kind === "wsl" ? `${base}-wsl-${agent.context.distro}` : base);
}

/**
 * Merge discovered agents into the configured list. Config entries keep their launch
 * params (command/args/env/driver/context) but are ENRICHED with discovery metadata
 * (version, auth status, slash commands) when they point at the same launch target.
 * Discovered agents that don't match a config entry are appended as new entries.
 */
export function mergeAgents(
  configAgents: AgentDefinition[],
  discovered: AgentDefinition[],
  configuredProbes: AgentDefinition[] = [],
  policyOverrideAgentIds: ReadonlySet<string> = new Set(),
): AgentDefinition[] {
  // Config selects a driver but cannot attest to live provider contracts. Strip stale steering
  // and Native TUI accounting claims first; only matching discovery may restore them.
  const safeConfigAgents = configAgents.map(withoutConfiguredProviderAttestations);
  // Index every discovered agent under ALL of its identities (bin key + launch shape), so both
  // a bare config name and a config entry pinning the exact resolved launch find their match.
  const byKey = new Map<string, AgentDefinition>();
  for (const d of discovered) {
    for (const k of launchKeys(d)) {
      const prior = byKey.get(k);
      if (!prior || (!isDefaultDiscoveredInstallation(prior) && isDefaultDiscoveredInstallation(d))) byKey.set(k, d);
    }
  }
  // Configured probes are exact evidence for one config identity. They cannot share the
  // launch-shape index: two rows may intentionally use the same command with different arguments
  // or environment references, and each probe result must stay attached to its own id.
  const configuredProbeById = new Map(configuredProbes.map((probe) => [probe.id, probe]));
  const matchedDiscoveredIds = new Set<string>();
  const overrideKeys = new Set<string>();
  const enriched = safeConfigAgents.map((c) => {
    const exactMatch = /[\\/]/.test(c.command) ? discovered.find((d) =>
      d.driver === c.driver && agentContextKey(d.context) === agentContextKey(c.context) &&
      d.command === c.command && JSON.stringify(d.args ?? []) === JSON.stringify(c.args ?? [])) : undefined;
    const shapeMatch = exactMatch ?? launchKeys(c).map((k) => byKey.get(k)).find(Boolean);
    const configuredProbe = configuredProbeById.get(c.id);
    const d = configuredProbe
      ? {
          ...shapeMatch,
          ...configuredProbe,
          version: configuredProbe.version ?? shapeMatch?.version,
          authStatus: configuredProbe.authStatus ?? shapeMatch?.authStatus,
          registry: shapeMatch?.registry ?? configuredProbe.registry,
        }
      : shapeMatch;
    if (!d) {
      const { wslAgentControl: _unverifiedWslAgentControl, ...configured } = c;
      return {
        ...configured,
        available: false,
        unavailableReason: configured.context?.kind === "wsl" && process.platform !== "win32"
          ? "This WSL launch target is incompatible with a non-Windows runner."
          : configured.unavailableReason ?? "No completed discovery probe verified this configured launch target.",
      };
    }
    // A completed configured probe is exact evidence for the launch it actually executed; keep
    // an adopted absolute executable/wrapper prefix through this merge. Otherwise a bare path-less
    // config command ("codex") is a pointer, not a launch override, and should adopt discovery's
    // resolved launch only when it has no custom arguments.
    const adoptLaunch = configuredProbe != null ||
      (!/[\\/]/.test(c.command) && (c.args?.length ?? 0) === 0 && /[\\/]/.test(d.command));
    const effectiveCommand = adoptLaunch ? d.command : c.command;
    const effectiveArgs = adoptLaunch ? d.args ?? [] : c.args ?? [];
    const sameInstallation = !!shapeMatch && effectiveCommand === shapeMatch.command &&
      JSON.stringify(effectiveArgs) === JSON.stringify(shapeMatch.args ?? []);
    if (sameInstallation && shapeMatch) matchedDiscoveredIds.add(shapeMatch.id);
    const policyOverride = Object.keys(c.env ?? {}).length > 0 || c.available === false ||
      policyOverrideAgentIds.has(c.id);
    if (shapeMatch && ((!sameInstallation && (/[\\/]/.test(c.command) || (c.args?.length ?? 0) > 0)) ||
        policyOverride)) {
      // A configured wrapper, argv, environment, or disable may enforce policy. Preserve the
      // pre-existing precedence rule across every same-name discovered installation.
      for (const key of launchKeys(c)) overrideKeys.add(key);
      if (policyOverride) for (const key of launchKeys(shapeMatch)) overrideKeys.add(key);
    }
    return applyCodexAgentEnvironment(applyClaudeAgentEnvironment({
      ...c,
      ...(adoptLaunch ? { command: d.command, args: [...(d.args ?? [])] } : {}),
      env: { ...(d.env ?? {}), ...(c.env ?? {}) },
      version: c.version ?? d.version,
      authStatus: c.authStatus ?? d.authStatus,
      available: d.available === true && c.available !== false,
      unavailableReason: d.available === true && c.available !== false
        ? undefined
        : d.unavailableReason ?? c.unavailableReason,
      // Diagnostics describe the live resolved launch, so fresh discovery wins over a stale
      // config/persisted value. Old runners simply omit the field and keep the config value.
      codexAppServer: d.codexAppServer ?? c.codexAppServer,
      codexBillingSource: c.codexBillingSource ?? d.codexBillingSource,
      claudeCode: d.claudeCode ?? c.claudeCode,
      // Fresh discovery is the only authority. Config and old-runner values never attest support.
      nativeTuiAccounting: d.nativeTuiAccounting,
      registry: d.registry ?? c.registry,
      // A basename match can enrich diagnostics for a custom wrapper, but cannot attest that
      // the wrapper launches the discovered installation chosen by the Machine owner.
      installation: sameInstallation ? shapeMatch?.installation : undefined,
      acp: d.acp ?? c.acp,
      wslAgentControl: d.wslAgentControl,
      piAgentControl: d.piAgentControl,
      capabilities: c.capabilities
        ? c.driver === "claude-code" && d.capabilities
          ? {
              ...c.capabilities,
              // Launch params remain user-authored, but installed CLI support is not a config
              // preference: discovery is authoritative for every optional argv/input surface.
              effortLevels: d.capabilities.effortLevels,
              permissionModes: d.capabilities.permissionModes,
              elicitation: d.capabilities.elicitation,
              supportsImages: d.capabilities.supportsImages,
              supportsApprovals: d.capabilities.supportsApprovals,
              supportsSteering: d.capabilities.supportsSteering,
              // Claude refuses to start on a flag it does not know, so a basename match cannot lend a
              // wrapper this either.
              supportsPromptSuggestions: sameInstallation ? d.capabilities.supportsPromptSuggestions : undefined,
              supportsConversationFork: d.capabilities.supportsConversationFork,
              // Like `installation`, this decides who may approve UI evidence, so a basename match
              // cannot lend it to a wrapper or custom argv that discovery never ran.
              ...(sameInstallation && d.capabilities.imageToolResults !== undefined
                ? { imageToolResults: d.capabilities.imageToolResults }
                : {}),
              slashCommands: d.capabilities.slashCommands,
            }
          : c.driver === "codex-app-server"
            ? {
                ...c.capabilities,
                slashCommands: d.capabilities?.slashCommands ?? c.capabilities.slashCommands,
                ...(d.codexAppServer?.status === "supported" && d.capabilities?.supportsSteering
                  ? { supportsSteering: true as const }
                  : {}),
                ...(d.codexAppServer?.status === "supported" && d.capabilities?.supportsPromptSuggestions
                  ? { supportsPromptSuggestions: true as const }
                  : {}),
                ...(sameInstallation && d.codexAppServer?.status === "supported" && d.capabilities?.imageToolResults
                  ? { imageToolResults: true as const }
                  : {}),
              }
            : c.driver === "pi" && d.capabilities
              ? d.capabilities
              : { ...c.capabilities, slashCommands: d.capabilities?.slashCommands ?? c.capabilities.slashCommands }
        : c.driver === "claude-code" && d.capabilities && !sameInstallation
          ? { ...d.capabilities, supportsPromptSuggestions: undefined }
          : d.capabilities,
    }, c.available !== undefined), c.available !== undefined);
  });
  // A discovered agent that shares a launch target with a config agent has already
  // enriched it (above). Append the rest — but if a discovered agent's id collides
  // with a config agent that is a DIFFERENT launch target (e.g. the ACP adapter also
  // named "codex"/"claude-code"), give the discovered one a distinct id so it isn't
  // suppressed and doesn't clash downstream.
  const usedIds = new Set(safeConfigAgents.map((a) => a.id));
  const extras: AgentDefinition[] = [];
  for (const d of discovered) {
    if (matchedDiscoveredIds.has(d.id)) continue;
    if (launchKeys(d).some((key) => overrideKeys.has(key))) continue;
    let id = d.id;
    if (usedIds.has(id)) {
      const suffix = d.driver === "codex-app-server"
        ? "-app-server"
        : d.context?.kind === "wsl"
          ? `-wsl-${d.context.distro}`
          : "-native";
      id = `${d.id}${suffix}`;
      let n = 2;
      while (usedIds.has(id)) id = `${d.id}${suffix}-${n++}`;
    }
    usedIds.add(id);
    extras.push(id === d.id ? d : { ...d, id });
  }
  // A configured `driver: "codex"` entry stays listed so Machine Settings can name the fix, but it
  // never launches (#3259).
  return withProviderCommandHomeWriteSeparation([...enriched, ...extras].map((agent) => isRetiredCodexExec(agent)
    ? { ...agent, available: false, unavailableReason: CODEX_EXEC_RETIRED_CONFIG_REASON }
    : agent));
}
