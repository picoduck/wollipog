import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  isSlashCommandName,
  type AgentCapabilities,
  type AgentContext,
  type AgentModel,
  type AgentSlashCommand,
} from "@wollipog/protocol";
import { PiRpcPeer } from "../pi-rpc-peer.js";
import {
  PI_AGENT_CONTROL_PROBE_COMMAND,
  PI_AGENT_CONTROL_PROBE_NONCE_ENV,
  PI_AGENT_CONTROL_PROBE_STATUS_KEY,
  PI_AGENT_CONTROL_PROTOCOL,
  PI_SUGGESTION_PROBE_STATUS_KEY,
  piAgentControlProbeSource,
} from "../pi-agent-control-extension.js";
import { killTree, provenProcessTreeExit, type AgentProcess } from "../spawn.js";
import { ProbeDeadlineError } from "./probe-exec.js";
import { runIsolatedProbe } from "./probe-worker-client.js";
import { spawnDiscoveryProbe } from "./probes.js";
import type { CodexProbeObserver } from "../codex-probe.js";
import type { ResolvedLaunch } from "./resolve.js";

type Json = Record<string, unknown>;

const MAX_DISCOVERED_MODELS = 128;
const MAX_DISCOVERED_COMMANDS = 512;

function object(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** Pi reports a command's scope as `sourceInfo.scope` ("user", "project", "temporary"); releases
 * before that field reported it as `location`. `sourceInfo.source` is provenance ("cli", "auto",
 * "builtin"), so the command kind still comes from the top-level `source`. */
function commandSource(command: Json): AgentSlashCommand["source"] {
  const sourceInfo = object(command.sourceInfo);
  const scope = sourceInfo && "scope" in sourceInfo ? sourceInfo.scope : command.location;
  if (scope === "project") return "project";
  return command.source === "extension" ? "plugin" : "user";
}

/** The driver's checkpoint path reads `get_entries` with a `since` cursor at the current leaf and
 * binds a fork to that leaf. Older releases reported an empty no-session list with a null leaf;
 * newer ones already hold startup entries, so prove the cursor itself answers at the reported leaf. */
async function supportsCheckpointCursor(peer: PiRpcPeer, timeoutMs: number): Promise<boolean> {
  const response = await peer.request<Json>({ type: "get_entries" }, timeoutMs).catch(() => undefined);
  const data = object(response?.data);
  if (!Array.isArray(data?.entries)) return false;
  if (data.leafId === null) return data.entries.length === 0;
  const leafId = nonempty(data.leafId);
  if (!leafId || !data.entries.some((entry) => object(entry)?.id === leafId)) return false;
  const since = await peer.request<Json>({ type: "get_entries", since: leafId }, timeoutMs).catch(() => undefined);
  const sinceData = object(since?.data);
  return Array.isArray(sinceData?.entries) && sinceData.entries.length === 0 && sinceData.leafId === leafId;
}

export interface PiRpcDiscoveryResult {
  available: boolean;
  authStatus: "authenticated" | "unauthenticated" | "unknown";
  capabilities: AgentCapabilities;
  piAgentControl?: { protocolVersion: 1 };
  unavailableReason?: string;
}

export interface PiRpcProbeOptions extends CodexProbeObserver {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Empty probe state still proves installation/RPC compatibility, never authentication. */
  installationOnly?: boolean;
}

const PI_RPC_PROBE_TIMEOUT_MS = 12_000;

/** Probe Pi on the discovery probe worker, so the deadline never depends on the main event loop. */
export async function probePiRpc(
  launch: ResolvedLaunch,
  context: AgentContext,
  { onProcess, ...options }: PiRpcProbeOptions = {},
): Promise<PiRpcDiscoveryResult> {
  try {
    const { cwd, timeoutMs, env, installationOnly } = options;
    return (await runIsolatedProbe("pi-rpc", { launch, context, cwd, timeoutMs, env, installationOnly }, {
      timeoutMs: timeoutMs ?? PI_RPC_PROBE_TIMEOUT_MS, owned: true, onProcess })).value;
  } catch { return failedPiRpcProbe(); }
}

/** Prove the installed Pi process speaks the required RPC contract and derive every selectable
 * model, thinking level, command, and skill from that exact runtime. The native probe runs in a
 * private project and proves its extension receives project_trust before declining all project
 * resources, so repository-controlled resources cannot execute. */
export async function probePiRpcInThread(
  launch: ResolvedLaunch,
  context: AgentContext,
  options: PiRpcProbeOptions & {
    spawn?: typeof spawnDiscoveryProbe;
    kill?: typeof killTree;
    onFailure?: (error: unknown) => void;
  } = {},
): Promise<PiRpcDiscoveryResult> {
  const spawn = options.spawn ?? spawnDiscoveryProbe;
  const kill = options.kill ?? killTree;
  const timeoutMs = options.timeoutMs ?? PI_RPC_PROBE_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const remaining = (): number => {
    const value = deadlineAt - Date.now();
    if (value <= 0) throw new ProbeDeadlineError("Pi RPC compatibility probe timed out");
    return value;
  };
  let child: AgentProcess | null = null;
  let completeProof!: (value: boolean) => void;
  const processProof = new Promise<boolean>((resolve) => { completeProof = resolve; });
  let peer: PiRpcPeer | null = null;
  let probeRoot: string | undefined;
  let probeNonce: string | undefined;
  let probeReady = false;
  let suggestionsReady = false;
  try {
    const extensionArgs: string[] = [];
    if (context.kind === "native") {
      probeRoot = mkdtempSync(join(tmpdir(), "wollipog-pi-probe-"));
      const extension = join(probeRoot, "agent-control-probe.mjs");
      const projectConfig = join(probeRoot, ".pi");
      mkdirSync(projectConfig, { recursive: true });
      writeFileSync(join(projectConfig, "settings.json"), "{}\n", { flag: "wx", mode: 0o600 });
      probeNonce = randomBytes(24).toString("base64url");
      writeFileSync(extension, piAgentControlProbeSource(probeNonce), { flag: "wx", mode: 0o600 });
      extensionArgs.push("--extension", extension);
    }
    options.onProcess?.(processProof);
    child = spawn({
      command: launch.command,
      args: [...launch.args, ...extensionArgs, "--mode", "rpc",
        ...(probeNonce ? [] : ["--no-approve"]), "--no-session"],
      cwd: probeRoot ?? options.cwd ?? (context.kind === "wsl" ? "/" : homedir()),
      env: {
        ...options.env,
        PI_OFFLINE: "1",
        ...(probeNonce ? { [PI_AGENT_CONTROL_PROBE_NONCE_ENV]: probeNonce } : {}),
      },
      context,
      trackDescendants: true,
    });
    let transportError: Error | null = null;
    peer = new PiRpcPeer(child.stdin, child.stdout, (event) => {
      if (!probeNonce || event.type !== "extension_ui_request" || event.method !== "setStatus" ||
          event.statusText !== probeNonce) return;
      if (event.statusKey === PI_AGENT_CONTROL_PROBE_STATUS_KEY) probeReady = true;
      if (event.statusKey === PI_SUGGESTION_PROBE_STATUS_KEY) suggestionsReady = true;
    }, (error) => { transportError = error; });
    const initialRequestTimeoutMs = remaining();
    const [stateResponse, modelsResponse, commandsResponse] = await Promise.all([
      peer.request<Json>({ type: "get_state" }, initialRequestTimeoutMs),
      peer.request<Json>({ type: "get_available_models" }, initialRequestTimeoutMs),
      peer.request<Json>({ type: "get_commands" }, initialRequestTimeoutMs),
    ]);
    if (transportError) throw transportError;
    const state = object(stateResponse.data);
    const active = object(state?.model);
    const available = object(modelsResponse.data)?.models;
    if (!Array.isArray(available)) throw new Error("get_available_models returned no model catalog");
    if (available.length > MAX_DISCOVERED_MODELS) throw new Error("model catalog exceeds the supported bound");
    // Entry cursors are an optional, newer capability. Reserve most of the shared deadline for
    // required model probes so an older RPC that ignores unknown commands stays available.
    const entriesTimeoutMs = Math.min(2_000, Math.max(1, Math.floor(remaining() / 4)));
    const supportsConversationFork = await supportsCheckpointCursor(peer, entriesTimeoutMs);

    const models: AgentModel[] = [];
    for (const rawModel of available) {
      const model = object(rawModel);
      if (!model) continue;
      const provider = nonempty(model?.provider);
      const id = nonempty(model?.id);
      if (!provider || !id) continue;
      const selection = `${provider}/${id}`;
      const effortResponse = await peer.request<Json>({ type: "set_model", provider, modelId: id }, remaining());
      const selected = object(effortResponse.data);
      if (nonempty(selected?.provider) !== provider || nonempty(selected?.id) !== id) {
        throw new Error("set_model did not confirm the requested model");
      }
      const levelsResponse = await peer.request<Json>({ type: "get_available_thinking_levels" }, remaining());
      const rawLevels = object(levelsResponse.data)?.levels;
      if (!Array.isArray(rawLevels)) throw new Error("thinking-level discovery returned no level catalog");
      const efforts = rawLevels.filter((level): level is string => typeof level === "string" && level.length > 0);
      const input = Array.isArray(model.input)
        ? model.input.filter((item): item is "text" | "image" => item === "text" || item === "image")
        : undefined;
      models.push({
        id: selection,
        displayName: nonempty(model.name) ?? selection,
        default: active?.provider === provider && active?.id === id,
        inputModalities: input?.length ? input : undefined,
        efforts: efforts.length ? efforts : undefined,
        defaultEffort: active?.provider === provider && active?.id === id &&
            efforts.includes(String(state?.thinkingLevel))
          ? String(state?.thinkingLevel)
          : undefined,
        contextWindow: typeof model.contextWindow === "number" && model.contextWindow > 0
          ? model.contextWindow
          : undefined,
      });
    }

    const rawCommands = object(commandsResponse.data)?.commands;
    if (!Array.isArray(rawCommands)) throw new Error("get_commands returned no command catalog");
    if (rawCommands.length > MAX_DISCOVERED_COMMANDS) throw new Error("command catalog exceeds the supported bound");
    const piAgentControlSupported = context.kind === "native" && probeReady &&
      rawCommands.some((raw) => object(raw)?.name === PI_AGENT_CONTROL_PROBE_COMMAND);
    const slashCommands = rawCommands.flatMap((raw): AgentSlashCommand[] => {
      const command = object(raw);
      const name = nonempty(command?.name);
      // A name the shared grammar (#2602) rejects could never be listed or chosen, so it isn't advertised.
      if (!command || !name || name === PI_AGENT_CONTROL_PROBE_COMMAND || !isSlashCommandName(name)) return [];
      return [{ name, description: nonempty(command.description), source: commandSource(command) }];
    });
    const effortLevels = [...new Set(models.flatMap((model) => model.efforts ?? []))];
    const capabilities: AgentCapabilities = {
      models,
      effortLevels,
      slashCommands,
      modelSource: "live",
      supportsImages: models.some((model) => model.inputModalities?.includes("image")),
      supportsApprovals: piAgentControlSupported,
      // get_entries was added after Pi's persisted-session --fork surface. Requiring its structured
      // response and a working `since` cursor at the reported leaf prevents older runtimes from
      // advertising a clone action they cannot bind to an authoritative completed checkpoint.
      supportsConversationFork,
      supportsSteering: true,
      permissionModes: piAgentControlSupported ? ["default", "dontAsk", "bypassPermissions"] : [],
      ...(piAgentControlSupported ? {
        elicitation: {
          default: ["stdio-control"],
          dontAsk: ["none"],
          bypassPermissions: ["none"],
        },
        ...(suggestionsReady ? { supportsPromptSuggestions: true as const } : {}),
      } : {}),
    };
    if (!models.length) {
      return {
        available: options.installationOnly === true,
        authStatus: options.installationOnly ? "unknown" : "unauthenticated",
        capabilities,
        unavailableReason: options.installationOnly ? undefined : "Pi is installed, but it reported no authenticated models. Run `pi` and configure a provider account.",
      };
    }
    return {
      available: true,
      authStatus: "authenticated",
      capabilities,
      ...(piAgentControlSupported ? { piAgentControl: { protocolVersion: PI_AGENT_CONTROL_PROTOCOL } } : {}),
    };
  } catch (error) {
    options.onFailure?.(error);
    return failedPiRpcProbe();
  } finally {
    peer?.dispose("Pi discovery complete");
    let proven = false;
    try {
      if (child) { kill(child); proven = await provenProcessTreeExit(child); }
    } finally { completeProof(proven); }
    // The answer is already decided, so leftovers must not replace it. Windows refuses to remove
    // the directory until the process that used it has fully exited.
    if (probeRoot) await rm(probeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
}

function failedPiRpcProbe(): PiRpcDiscoveryResult {
  return {
    available: false,
    authStatus: "unknown",
    capabilities: unavailablePiCapabilities(),
    unavailableReason: "The installed Pi CLI did not satisfy Wollipog's RPC compatibility probe. Upgrade `@earendil-works/pi-coding-agent` and rediscover.",
  };
}

export function unavailablePiCapabilities(): AgentCapabilities {
  return {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: false,
    supportsApprovals: false,
    supportsConversationFork: false,
    supportsSteering: false,
    permissionModes: [],
  };
}
