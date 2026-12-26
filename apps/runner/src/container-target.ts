import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AgentContext, ExecutionTargetDefinition, ExecutionTargetRef, TargetHarnessInstallation } from "@wollipog/protocol";
import type { RunnerContainerTarget } from "./config.js";
import {
  CANONICAL_CONTAINER_LABELS,
  CONTAINER_LABEL_GENERATIONS,
  LEGACY_CONTAINER_LABELS,
  containerLabelArgs,
} from "./container-identity.js";
import {
  containerRuntimeIdentityReason, dockerVersionBanner, verifyContainerRuntimeIdentity,
} from "./container-runtime-identity.js";
import { dockerTargetClientConfig } from "./docker-client-config.js";
import { discoveryStopped } from "./discovery/probes.js";
import { resolveNative, run, type ExecResult, type ResolvedBinary } from "./discovery/resolve.js";
import { sensitiveEnvironmentName } from "./env-security.js";
import type { ContainerSpawnIsolation } from "./spawn.js";
import { probeTargetHarness } from "./target-harness-probe.js";

interface ContainerTargetDeps {
  resolveRuntime(name: RunnerContainerTarget["runtime"]): Promise<ResolvedContainerRuntime | null>;
  run(file: string, args: string[], opts: {
    timeoutMs?: number; maxBuffer?: number; env?: Record<string, string>; replaceEnv?: boolean;
  }): Promise<ExecResult>;
  warnLegacyContainerLabels?(message: string): void;
  podmanDefaultsSafe?(): boolean;
  /** The runner is shutting down. */
  stopped?(): boolean;
}

interface ResolvedContainerRuntime extends ResolvedBinary {
  unavailableReason?: string;
}

type RunClient = ContainerTargetDeps["run"];

/** Every client except a removal goes through here. A discovery pass can continue after shutdown
 * began, and must not start another container then. */
function untilStopped(execute: RunClient, stopped: () => boolean = discoveryStopped): RunClient {
  return async (...args) => stopped() ? { code: 1, stdout: "", stderr: "runner is stopping" } : await execute(...args);
}

/** Probe the selected command, not its basename: `docker` may exec Podman or use a
 * Podman Docker-compatible API endpoint. No container is launched by these probes. */
export async function resolveContainerRuntime(
  configured: RunnerContainerTarget["runtime"],
  resolve: (name: string) => Promise<ResolvedBinary | null> = resolveNative,
  client: RunClient = run,
  stopped?: () => boolean,
): Promise<ResolvedContainerRuntime | null> {
  const execute = untilStopped(client, stopped);
  const runtime = await resolve(configured);
  if (!runtime) return null;
  const prefix = runtime.launch.args;
  const version = await execute(runtime.launch.command, [...prefix, "--version"], {
    timeoutMs: 5_000, maxBuffer: 4_096,
  });
  const details = configured === "docker" && dockerVersionBanner(version)
    ? await execute(runtime.launch.command, [...prefix, "version", "--format", "{{json .}}"], {
      timeoutMs: 5_000, maxBuffer: 64 * 1024,
    }) : undefined;
  const unavailableReason = containerRuntimeIdentityReason(configured, version, details);
  return unavailableReason ? { ...runtime, unavailableReason } : runtime;
}

const defaultDeps: ContainerTargetDeps = {
  resolveRuntime: (name) => resolveContainerRuntime(name),
  run,
  warnLegacyContainerLabels: (message) => console.warn(`[runner] ${message}`),
};
const MAX_RUNNER_CONTAINER_INVENTORY = 128;
const LEGACY_CONTAINER_LABEL_WARNING =
  "legacy-only com.misko-agent-manager.* container state was found during orphan cleanup; " +
  "compatibility remains active for this migration window";
const PODMAN_UNSAFE_DEFAULTS_REASON = "Podman defaults prevent a secret-free container target";
const DOCKER_CLIENT_CONFIG_UNAVAILABLE_REASON = "Docker client configuration could not be isolated";

class DockerClientConfigUnavailableError extends Error {}
class DockerProbeIdentityUnavailableError extends Error {}

function dockerDiscoveryFailureReason(error: unknown): string | null {
  if (error instanceof DockerClientConfigUnavailableError) return DOCKER_CLIENT_CONFIG_UNAVAILABLE_REASON;
  if (error instanceof DockerProbeIdentityUnavailableError) return error.message;
  return null;
}

function podmanLiteralEnvironmentSafe(value: string): boolean {
  const array = /^\[(.*)\]\s*(?:#.*)?$/u.exec(value);
  if (!array) return false;
  let entries = array[1]!.trim();
  while (entries) {
    const entry = /^(?:"([^"\\]*)"|'([^']*)')(?=\s*(?:,|$))/u.exec(entries);
    if (!entry || !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(entry[1] ?? entry[2] ?? "")) return false;
    entries = entries.slice(entry[0].length).trim();
    if (!entries) break;
    if (!entries.startsWith(",")) return false;
    entries = entries.slice(1).trim();
  }
  return true;
}

function podmanNonMountDefaultsSafe(lines: string[]): boolean {
  for (const line of lines) {
    // Treat unknown TOML context conservatively: inline tables, dotted keys, and strings
    // spanning lines can make a line-by-line table tracker miss a real container default.
    let quote: "'" | '"' | undefined;
    let code = line;
    if (!line.includes('"""') && !line.includes("'''")) {
      for (let index = 0; index < line.length; index += 1) {
        const char = line[index];
        if (quote) {
          if (char === "\\" && quote === '"') { index += 1; continue; }
          if (char === quote) quote = undefined;
        } else if (char === "'" || char === '"') quote = char;
        else if (char === "#") { code = line.slice(0, index); break; }
      }
    }
    const assignments = code.matchAll(/(?:^|[\s.{,])(?:"(env_host|pidns|base_hosts_file|env|devices|ipcns)"|'(env_host|pidns|base_hosts_file|env|devices|ipcns)'|(env_host|pidns|base_hosts_file|env|devices|ipcns))\s*=\s*/giu);
    for (const assignment of assignments) {
      const key = assignment[1] ?? assignment[2] ?? assignment[3] ?? "";
      const value = code.slice(assignment.index + assignment[0].length);
      if (/^env_host$/iu.test(key) && !/^false(?=\s*(?:[,}]|$))/u.test(value)) return false;
      if (/^pidns$/iu.test(key) && !/^(?:"private"|'private')(?=\s*(?:[,}]|$))/u.test(value)) return false;
      if (/^base_hosts_file$/iu.test(key) && !/^(?:"(?:|none|image|\/etc\/hosts)"|'(?:|none|image|\/etc\/hosts)')(?=\s*(?:[,}]|$))/u.test(value)) return false;
      if (/^env$/iu.test(key) && !podmanLiteralEnvironmentSafe(value)) return false;
      if (/^devices$/iu.test(key) && !/^\[\s*\](?=\s*(?:[,}]|$))/u.test(value)) return false;
      if (/^ipcns$/iu.test(key) && !/^(?:"(?:private|shareable|none)"|'(?:private|shareable|none)')(?=\s*(?:[,}]|$))/u.test(value)) return false;
    }
  }
  return true;
}

interface PodmanConfigRoots {
  share: string;
  system: string;
  home: string;
  configHome: string;
  uid: number;
}

/** Podman can add host binds and leak host state from its defaults. Keep this path-based
 * check injectable so tests can use private fixtures rather than the developer's Podman setup. */
export function podmanDefaultsSafeForPaths(roots: PodmanConfigRoots): boolean {
  const { share, system, home, configHome, uid } = roots;
  if (![share, system, home, configHome].every(isAbsolute)) return false;
  const inheritedUid = process.env._CONTAINERS_ROOTLESS_UID;
  if (inheritedUid !== undefined &&
      (!/^(?:0|[1-9]\d*)$/u.test(inheritedUid) || Number(inheritedUid) !== uid)) return false;
  const mountFiles = [join(share, "mounts.conf"), join(system, "mounts.conf")];
  const configFiles = [join(share, "containers.conf"), join(system, "containers.conf")];
  const configDirs = [join(share, "containers.conf.d"), join(system, "containers.conf.d")];
  if (uid !== 0) {
    // mounts.conf uses HOME independently of XDG_CONFIG_HOME; inspect both locations so
    // version-specific resolution cannot make a host bind invisible to the guard.
    mountFiles.push(join(home, ".config", "containers", "mounts.conf"));
    mountFiles.push(join(configHome, "containers", "mounts.conf"));
    configFiles.push(join(configHome, "containers", "containers.conf"));
    configDirs.push(join(configHome, "containers", "containers.conf.d"));
    configFiles.push(join(system, "containers.rootless.conf"));
    configDirs.push(join(system, "containers.rootless.d"), join(system, "containers.rootless.d", String(uid)));
    for (const base of [share, system]) {
      configDirs.push(join(base, "containers.rootless.conf.d"),
        join(base, "containers.rootless.conf.d", String(uid)));
    }
  } else {
    for (const base of [share, system]) configDirs.push(join(base, "containers.rootful.conf.d"));
  }
  if (process.env.CONTAINERS_CONF) configFiles.push(process.env.CONTAINERS_CONF);
  if (process.env.CONTAINERS_CONF_OVERRIDE) configFiles.push(process.env.CONTAINERS_CONF_OVERRIDE);
  for (const dir of configDirs) {
    try {
      for (const name of readdirSync(dir)) if (name.endsWith(".conf")) configFiles.push(join(dir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
  }
  for (const [files, isMountsConf] of [[mountFiles, true], [configFiles, false]] as const) {
    for (const file of files) {
      try {
        const stat = statSync(file);
        const maxBytes = isMountsConf ? 64 * 1024 : 1024 * 1024;
        if (!stat.isFile() || stat.size > maxBytes) return false;
        const content = readFileSync(file, "utf8");
        const lines = content.split(/\r?\n/u);
        if (Buffer.byteLength(content) > maxBytes ||
            (!isMountsConf && !podmanNonMountDefaultsSafe(lines)) ||
            lines.some((line) => {
              const trimmed = line.trim();
              if (trimmed === "" || trimmed.startsWith("#")) return false;
              // TOML quoted keys can hide a mount name with escapes, including \x in TOML 1.1.
              // Reject escapes rather than guessing which syntax a Podman version accepts.
              return isMountsConf || trimmed.includes("\\") ||
                /\b(?:mounts|volumes|remote|active_service|remote_uri)\b["']?\s*=/iu.test(trimmed);
            })) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
    }
  }
  return true;
}

function podmanDefaultsSafe(): boolean {
  if (process.platform !== "linux" || process.env.CONTAINER_HOST || process.env.CONTAINER_CONNECTION) return false;
  return podmanDefaultsSafeForPaths({
    share: "/usr/share/containers", system: "/etc/containers", home: process.env.HOME ?? homedir(),
    configHome: process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
    uid: process.getuid?.() ?? 0,
  });
}

/** Match the real container launch's host-credential boundary even when a runtime is configured
 * to forward its own client environment into containers. */
export function targetProbeEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(source).filter(([name, value]) =>
    value !== undefined && !sensitiveEnvironmentName(name))) as Record<string, string>;
}

function dockerProbeEnvironment(source: NodeJS.ProcessEnv, dockerHost?: string): Record<string, string> {
  const env = targetProbeEnvironment(source);
  // A private config is useful only if no inherited Docker selector can redirect the client
  // back to an operator context. The setup check has already verified this local endpoint.
  for (const name of Object.keys(env)) if (/^DOCKER_/iu.test(name)) delete env[name];
  try { env.DOCKER_CONFIG = dockerTargetClientConfig(); }
  catch { throw new DockerClientConfigUnavailableError(); }
  if (dockerHost) env.DOCKER_HOST = dockerHost;
  return env;
}

interface PreparedContainerTarget {
  config: RunnerContainerTarget;
  definition: ExecutionTargetDefinition;
  runtime?: ResolvedBinary;
  dockerHost?: string;
  /** Retry private-config recovery and any safe-reconciliation failure on Rediscover. */
  dockerConfigRecovery?: "readiness" | "installations";
  installations?: Map<string, { agentId: string; command: string; args: string[]; info: TargetHarnessInstallation }>;
}

export function containerTargetId(runnerId: string, templateId: string): string {
  return `runner:${encodeURIComponent(runnerId)}:container:${encodeURIComponent(templateId)}`;
}

export function containerSetupCheckDigest(template: Pick<RunnerContainerTarget, "revision" | "image" | "agentCommands" | "alternateCommands" | "setupChecks">): string {
  return createHash("sha256").update(JSON.stringify({
    revision: template.revision,
    image: template.image,
    agentCommands: Object.fromEntries(Object.entries(template.agentCommands).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0)),
    ...(template.alternateCommands && Object.keys(template.alternateCommands).length ? {
      alternateCommands: Object.fromEntries(Object.entries(template.alternateCommands).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0)),
    } : {}),
    setupChecks: template.setupChecks.map((check) => ({
      name: check.name,
      command: check.command,
      args: check.args ?? [],
    })),
  })).digest("hex");
}

const RESOLVE_IN_IMAGE = 'case "$1" in /*) path="$1";; *) path=$(command -v "$1") || exit 1;; esac; case "$path" in /*) ;; *) exit 1;; esac; real=$(readlink -f "$path") || exit 1; case "$real" in /*) ;; *) exit 1;; esac; test -x "$real" || exit 1; printf "%s\\n" "$real"';

function candidateCommands(template: RunnerContainerTarget): Array<{ agentId: string; command: string; args: string[] }> {
  return Object.entries(template.agentCommands).flatMap(([agentId, primary]) => [
    { agentId, command: primary.command, args: primary.args ?? [] },
    ...(template.alternateCommands?.[agentId] ?? []).map((candidate) => ({
      agentId, command: candidate.command, args: candidate.args ?? [],
    })),
  ]);
}

function unavailableReason(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return (normalized || "container environment check failed").slice(0, 300);
}

function localRuntimePath(value: string): string {
  if (!isAbsolute(value) || value.length > 4096 || /[\r\n\0]/u.test(value)) {
    throw new Error("container runtime path is not safe to forward");
  }
  return value;
}

function localDockerEndpoint(value: string): string {
  if (value.startsWith("unix://")) return `unix://${localRuntimePath(value.slice("unix://".length))}`;
  const pipe = "npipe:////./pipe/";
  if (process.platform === "win32" && value.startsWith(pipe) &&
      /^[A-Za-z0-9_.-]{1,128}$/u.test(value.slice(pipe.length))) return value;
  throw new Error("Docker endpoint is not local");
}

/** Keep client config and credentials isolated while retaining only local, non-secret runtime
 * locations needed to find a rootless image store or Unix daemon socket. */
function setupCheckRuntimeEnvironment(home: string, runtime: RunnerContainerTarget["runtime"]): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.platform === "win32" ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32` : "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    DOCKER_CONFIG: home,
    XDG_CONFIG_HOME: home,
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } : {}),
  };
  if (runtime === "podman" && process.platform === "linux") {
    // Podman may expand $HOME inside storage.conf, even when the config file itself is
    // selected explicitly. Its general config root remains isolated below.
    env.HOME = localRuntimePath(homedir());
    env.XDG_DATA_HOME = localRuntimePath(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"));
    if (process.env.XDG_RUNTIME_DIR !== undefined) {
      env.XDG_RUNTIME_DIR = localRuntimePath(process.env.XDG_RUNTIME_DIR);
    }
    const configHome = localRuntimePath(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"));
    const storageConfig = localRuntimePath(process.env.CONTAINERS_STORAGE_CONF ??
      join(configHome, "containers", "storage.conf"));
    if (process.env.CONTAINERS_STORAGE_CONF !== undefined || existsSync(storageConfig)) {
      env.CONTAINERS_STORAGE_CONF = storageConfig;
    }
  }
  if (runtime === "podman" && process.env.CONTAINER_CONNECTION) {
    throw new Error("remote Podman connection is unsupported for setup checks");
  }
  const socket = runtime === "docker" ? process.env.DOCKER_HOST : process.env.CONTAINER_HOST;
  if (socket) {
    if (runtime === "docker") env.DOCKER_HOST = localDockerEndpoint(socket);
    else {
      if (!socket.startsWith("unix://")) throw new Error("nonlocal container endpoint is unsupported for setup checks");
      env.CONTAINER_HOST = `unix://${localRuntimePath(socket.slice("unix://".length))}`;
    }
  }
  return env;
}

function setupCheckArgs(
  template: RunnerContainerTarget,
  check: RunnerContainerTarget["setupChecks"][number],
  runnerKey: string,
): string[] {
  const containerName = setupCheckContainerName(template, check, runnerKey);
  return [
    "run", "--rm", "--pull=never",
    ...(template.runtime === "podman" ? ["--http-proxy=false"] : []),
    "--name", containerName,
    ...containerLabelArgs(runnerKey, template.id),
    "--network", "none",
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", "128",
    "--tmpfs", "/tmp:rw,nosuid,nodev",
    "--entrypoint", check.command,
    template.image,
    ...(check.args ?? []),
  ];
}

function setupCheckContainerName(
  template: RunnerContainerTarget,
  check: RunnerContainerTarget["setupChecks"][number],
  runnerKey: string,
): string {
  const checkKey = createHash("sha256").update(`${template.id}\0${check.name}`).digest("hex").slice(0, 16);
  return `wollipog-check-${runnerKey}-${checkKey}`;
}

/** Holds only templates that were validated at startup. Missing runtimes, absent digest-pinned
 * images, and failing checks stay visible but unavailable; the runner never pulls or falls back. */
export class ContainerTargetRegistry {
  private readonly prepared = new Map<string, PreparedContainerTarget>();
  private readonly runtimeCleanup = new Map<string, Promise<string | null>>();
  private readonly runnerKey: string;
  private readonly warnLegacyContainerLabels: (message: string) => void;
  private readonly inspect: RunClient;
  private warnedLegacyContainerLabels = false;

  private podmanDefaultsSafe(): boolean {
    return this.deps.podmanDefaultsSafe?.() ?? podmanDefaultsSafe();
  }

  constructor(
    private readonly runnerId: string,
    private readonly hostname: string,
    private readonly templates: RunnerContainerTarget[],
    private readonly deps: ContainerTargetDeps = defaultDeps,
  ) {
    this.runnerKey = createHash("sha256").update(runnerId).digest("hex").slice(0, 20);
    this.inspect = untilStopped((...args) => deps.run(...args), deps.stopped);
    this.warnLegacyContainerLabels = deps.warnLegacyContainerLabels ?? defaultDeps.warnLegacyContainerLabels!;
  }

  private async setupEnvironment(template: RunnerContainerTarget, runtime: ResolvedBinary, home: string): Promise<Record<string, string>> {
    const env = setupCheckRuntimeEnvironment(home, template.runtime);
    if (template.runtime === "podman") {
      const hostConfig = localRuntimePath(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"));
      if (process.env.CONTAINERS_CONF === "" || process.env.CONTAINERS_CONF_OVERRIDE === "") {
        throw new Error("Podman config path is invalid");
      }
      // Config drop-ins can select remote mode even when no top-level file exists. Always
      // ask the operator's Podman client before replacing its config with our private one.
      if (!process.env.CONTAINER_HOST) {
        const inspected = await this.inspect(runtime.launch.command, [
          ...runtime.launch.args, "info", "--format", "{{json .Host.ServiceIsRemote}}",
        ], { timeoutMs: 5_000, maxBuffer: 4_096, replaceEnv: true, env: {
          PATH: env.PATH!, HOME: env.HOME!, XDG_CONFIG_HOME: hostConfig,
          ...(env.XDG_DATA_HOME ? { XDG_DATA_HOME: env.XDG_DATA_HOME } : {}),
          ...(env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR } : {}),
          ...(env.CONTAINERS_STORAGE_CONF ? { CONTAINERS_STORAGE_CONF: env.CONTAINERS_STORAGE_CONF } : {}),
          ...(process.env.CONTAINERS_CONF ? { CONTAINERS_CONF: localRuntimePath(process.env.CONTAINERS_CONF) } : {}),
          ...(process.env.CONTAINERS_CONF_OVERRIDE ? {
            CONTAINERS_CONF_OVERRIDE: localRuntimePath(process.env.CONTAINERS_CONF_OVERRIDE),
          } : {}),
        } });
        if (inspected.code !== 0 || inspected.timedOut || inspected.errorCode ||
            inspected.stdout.trim() !== "false") {
          throw new Error("Podman is not a verified local runtime");
        }
      }
      const config = join(home, "containers.conf");
      // CONTAINERS_CONF bypasses system and user containers.conf, either of which can set
      // implicit container environment values. Storage-only configuration remains separate.
      await writeFile(config, "", { flag: "wx", mode: 0o600 });
      env.CONTAINERS_CONF = config;
    }
    if (template.runtime !== "docker" || process.env.DOCKER_HOST) return env;
    // A saved Docker context can select a local Unix socket even without DOCKER_CONTEXT. Ask
    // Docker for only that endpoint using a bounded client environment and the operator's
    // context directory; never expose its credential files to the actual setup check.
    const config = localRuntimePath(process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"));
    if (!process.env.DOCKER_CONTEXT && !existsSync(join(config, "config.json"))) return env;
    const context = process.env.DOCKER_CONTEXT;
    if (context && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(context)) {
      throw new Error("container context name is invalid");
    }
    const result = await this.inspect(runtime.launch.command, [
      ...runtime.launch.args, "context", "inspect", "--format", "{{json .Endpoints.docker.Host}}",
    ], { timeoutMs: 5_000, maxBuffer: 4_096, replaceEnv: true, env: {
      PATH: env.PATH!, HOME: home, DOCKER_CONFIG: config,
      ...(process.platform === "win32" ? { SystemRoot: env.SystemRoot! } : {}),
      ...(context ? { DOCKER_CONTEXT: context } : {}),
    } });
    if (result.code !== 0 || result.timedOut || result.errorCode) throw new Error("Docker context could not be resolved");
    const endpoint: unknown = JSON.parse(result.stdout.trim());
    if (typeof endpoint !== "string") throw new Error("Docker context endpoint is invalid");
    env.DOCKER_HOST = localDockerEndpoint(endpoint);
    return env;
  }

  private cleanupOrphans(runtime: ResolvedBinary, opts: { env?: Record<string, string>; replaceEnv?: boolean } = {},
    mode: "startup" | "recovery" = "startup", recoveryTemplateId?: string): Promise<string | null> {
    const key = `${runtime.launch.command}\0${runtime.launch.args.join("\0")}\0${opts.env?.DOCKER_HOST ?? ""}\0${mode}\0${recoveryTemplateId ?? ""}`;
    const existing = this.runtimeCleanup.get(key);
    if (existing) return existing;
    const cleanup = (async () => {
      const listInventory = async () => {
        const inventory = new Set<string>();
        const generationInventories = new Map<string, Set<string>>();
        const recoveryFilters: Array<{ status?: string; templateId?: string }> = mode === "startup" ? [{}] : [
          { status: "exited" },
          { status: "dead" },
          { status: "removing" },
          // A recovering template was unavailable throughout this runner lifetime, so it
          // cannot have an in-flight launch. Other templates can; leave their created state alone.
          ...(recoveryTemplateId ? [{ status: "created", templateId: recoveryTemplateId }] : []),
        ];
        const listings = await Promise.all(CONTAINER_LABEL_GENERATIONS.flatMap((labels) =>
          recoveryFilters.map(async ({ status, templateId }) => ({
            labels,
            listed: await this.inspect(runtime.launch.command, [
              ...runtime.launch.args, "ps", "-aq", "--filter", `label=${labels.runner}=${this.runnerKey}`,
              ...(status ? ["--filter", `status=${status}`] : []),
              ...(templateId ? ["--filter", `label=${labels.template}=${templateId}`] : []),
            ], { ...opts, timeoutMs: 15_000 }),
          })),
        ));
        let error: string | null = null;
        for (const { labels, listed } of listings) {
          if (listed.code !== 0) {
            error ??= unavailableReason(listed.stderr || "could not list runner-owned containers");
            continue;
          }
          const ids = listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          if (ids.length > MAX_RUNNER_CONTAINER_INVENTORY || ids.some((id) => !/^[a-f0-9]{12,64}$/i.test(id))) {
            error ??= "container runtime returned an invalid runner-owned container inventory";
            continue;
          }
          const generation = generationInventories.get(labels.runner) ?? new Set<string>();
          generationInventories.set(labels.runner, generation);
          for (const id of ids) generation.add(id);
          for (const id of ids) inventory.add(id);
        }
        if (inventory.size > MAX_RUNNER_CONTAINER_INVENTORY) {
          error ??= "container runtime returned an invalid runner-owned container inventory";
        }
        return { inventory, generationInventories, error };
      };
      const first = await listInventory();
      if (first.error) return first.error;
      const canonical = first.generationInventories.get(CANONICAL_CONTAINER_LABELS.runner) ?? new Set<string>();
      const legacy = first.generationInventories.get(LEGACY_CONTAINER_LABELS.runner) ?? new Set<string>();
      if (!this.warnedLegacyContainerLabels && [...legacy].some((id) => !canonical.has(id))) {
        this.warnedLegacyContainerLabels = true;
        this.warnLegacyContainerLabels(LEGACY_CONTAINER_LABEL_WARNING);
      }
      if (!first.inventory.size) return null;
      const removed = await this.deps.run(
        runtime.launch.command,
        [...runtime.launch.args, "rm", ...(mode === "startup" ? ["-f"] : []), ...first.inventory],
        { ...opts, timeoutMs: 30_000 },
      );
      if (removed.code === 0) return null;
      if (mode === "recovery") {
        // --rm containers can disappear during Docker's own post-exit teardown.
        // Recheck the exact candidates; a started container is no longer eligible either.
        const remaining = await listInventory();
        if (remaining.error) return remaining.error;
        if (![...first.inventory].some((id) => remaining.inventory.has(id))) return null;
      }
      return unavailableReason(removed.stderr || "could not remove orphaned runner containers");
    })();
    this.runtimeCleanup.set(key, cleanup);
    if (mode === "recovery") {
      // A failed recovery must be retryable on the next Rediscover.
      void cleanup.then((error) => { if (error) this.runtimeCleanup.delete(key); },
        () => { this.runtimeCleanup.delete(key); });
    }
    return cleanup;
  }

  private async discoverInstallations(template: RunnerContainerTarget, runtime: ResolvedBinary,
    targetId: string, dockerHost?: string): Promise<
    Map<string, { agentId: string; command: string; args: string[]; info: TargetHarnessInstallation }>
  > {
    const installations = new Map<string, { agentId: string; command: string; args: string[]; info: TargetHarnessInstallation }>();
    const seen = new Set<string>();
    let dockerProbeTail: Promise<void> = Promise.resolve();
    let dockerProbeFailure: Error | undefined;
    const runProbe = async (candidate: { agentId: string; command: string; args: string[] },
      phase: "resolve" | "version" | "capability" | "authentication", entrypoint: string, args: string[]): Promise<ExecResult> => {
      const probeKey = createHash("sha256").update(JSON.stringify([
        template.id, candidate.agentId, candidate.command, candidate.args, phase,
      ])).digest("hex").slice(0, 16);
      const name = `wollipog-probe-${this.runnerKey}-${probeKey}`;
      // A named, runner-labelled container can be forcibly removed after a client timeout
      // and found by startup orphan reconciliation if removal itself fails.
      if (template.runtime === "podman" && !this.podmanDefaultsSafe()) {
        return { code: 1, stdout: "", stderr: "" };
      }
      const env = template.runtime === "docker" ? dockerProbeEnvironment(process.env, dockerHost) :
        targetProbeEnvironment(process.env);
      if (template.runtime === "docker") {
        // Use the exact client environment of the imminent probe. Rediscovery can run long
        // after startup, and a Docker-named command or pinned daemon can change meanwhile.
        const identityRun = async (identityArgs: string[], maxBuffer: number): Promise<ExecResult> => {
          try {
            return await this.inspect(runtime.launch.command, [...runtime.launch.args, ...identityArgs], {
              timeoutMs: 5_000, maxBuffer, env, replaceEnv: true,
            });
          } catch {
            return { code: 1, stdout: "", stderr: "" };
          }
        };
        const version = await identityRun(["--version"], 4_096);
        const details = dockerVersionBanner(version)
          ? await identityRun(["version", "--format", "{{json .}}"], 64 * 1024) : undefined;
        const reason = containerRuntimeIdentityReason("docker", version, details);
        if (reason) throw new DockerProbeIdentityUnavailableError(reason);
      }
      const result = await this.inspect(runtime.launch.command, [
        ...runtime.launch.args, "run", "--rm", "--name", name,
        ...(template.runtime === "podman" ? ["--http-proxy=false"] : []),
        ...containerLabelArgs(this.runnerKey, template.id),
        "--network", "none", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--pids-limit", "128",
        "--tmpfs", "/tmp:rw,nosuid,nodev", "--workdir", "/tmp",
        "--entrypoint", entrypoint, template.image, ...args,
      ], { timeoutMs: 5_000, maxBuffer: 64 * 1024, env, replaceEnv: true });
      if (result.timedOut || result.code === null || result.errorCode) {
        await this.deps.run(runtime.launch.command, [
          ...runtime.launch.args, "rm", "-f", name,
        ], { timeoutMs: 5_000, maxBuffer: 64 * 1024, env, replaceEnv: true });
      }
      return result;
    };
    const probe = (candidate: { agentId: string; command: string; args: string[] },
      phase: "resolve" | "version" | "capability" | "authentication", entrypoint: string, args: string[]): Promise<ExecResult> => {
      if (template.runtime !== "docker") return runProbe(candidate, phase, entrypoint, args);
      // Provider status can request two probes concurrently. Serialize Docker's identity
      // check and launch so a failure cannot race another probe into the changed daemon.
      const pending = dockerProbeTail.then(() => {
        if (dockerProbeFailure) throw dockerProbeFailure;
        return runProbe(candidate, phase, entrypoint, args);
      });
      dockerProbeTail = pending.then(() => undefined, (error: Error) => { dockerProbeFailure = error; });
      return pending;
    };
    for (const candidate of candidateCommands(template)) {
      // No workspace mount, network, host secrets, or interactive stdin reaches these probes.
      const resolved = await probe(candidate, "resolve", "/bin/sh",
        ["-c", RESOLVE_IN_IMAGE, "sh", candidate.command]);
      const path = resolved.code === 0 ? resolved.stdout.trim() : "";
      if (!/^\/[A-Za-z0-9_./+-]{1,255}$/.test(path) || path.split("/").includes("..")) continue;
      const identity = JSON.stringify([candidate.agentId, path, candidate.args]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const id = createHash("sha256").update(JSON.stringify([
        targetId, template.revision, template.image, containerSetupCheckDigest(template), identity,
      ])).digest("hex").slice(0, 24);
      const versionProbe = await probe(candidate, "version", path, ["--version"]);
      const firstLine = (versionProbe.stdout || versionProbe.stderr).split(/\r?\n/u)[0]?.trim() ?? "";
      const version = firstLine.match(/\d+\.\d+\.\d+[\w.-]*/u)?.[0];
      const available = versionProbe.code === 0 && !versionProbe.timedOut && !versionProbe.errorCode && Boolean(version);
      const status = available && version
        ? await probeTargetHarness(candidate.agentId, version, candidate.args, (args) => probe(candidate,
          args[0] === "auth" || args[0] === "login" ? "authentication" : "capability", path, args))
        : { authentication: "unknown" as const, capability: "unknown" as const };
      const info: TargetHarnessInstallation = {
        agentId: candidate.agentId, id, path, provenance: "container-image",
        ...status, available,
        ...(version ? { version } : {}),
      };
      installations.set(id, { ...candidate, command: path, info });
    }
    return installations;
  }

  async initialize(): Promise<void> {
    this.prepared.clear();
    await this.prepareTemplates(this.templates);
  }

  private async prepareTemplates(templates: RunnerContainerTarget[], cleanupMode: "startup" | "recovery" = "startup"): Promise<void> {
    for (const template of templates) {
      const id = containerTargetId(this.runnerId, template.id);
      const environment = {
        id: template.id,
        revision: template.revision,
        image: template.image,
        setupCheckDigest: containerSetupCheckDigest(template),
      };
      const base: ExecutionTargetDefinition = {
        id,
        runnerId: this.runnerId,
        // Keep the runner/control-plane name contract identical even on unusually long FQDNs.
        name: `${this.hostname.trim()} · ${template.name}`.slice(0, 180).trim(),
        kind: "container",
        workspaceStrategy: "worktree",
        adapter: "container",
        boundaries: {
          filesystem: "container",
          network: template.network === "deny" ? "deny" : "policy",
          secrets: "none",
          billing: "none",
        },
        environment,
        compatibleAgentIds: Object.keys(template.agentCommands).sort((left, right) => left < right ? -1 : left > right ? 1 : 0),
        available: false,
      };
      const runtime = await this.deps.resolveRuntime(template.runtime);
      if (!runtime) {
        this.prepared.set(id, {
          config: template,
          definition: { ...base, unavailableReason: `${template.runtime} runtime is not installed` },
        });
        continue;
      }
      if (runtime.unavailableReason) {
        this.prepared.set(id, {
          config: template,
          runtime,
          definition: { ...base, unavailableReason: runtime.unavailableReason },
        });
        continue;
      }
      if (template.runtime === "podman" && !this.podmanDefaultsSafe()) {
        this.prepared.set(id, {
          config: template,
          runtime,
          definition: { ...base, unavailableReason: PODMAN_UNSAFE_DEFAULTS_REASON },
        });
        continue;
      }
      let dockerHost: string | undefined;
      let dockerStartupOpts: { env: Record<string, string>; replaceEnv: true } | undefined;
      if (template.runtime === "docker") {
        let clientConfig: string;
        try {
          clientConfig = dockerTargetClientConfig();
        } catch {
          this.prepared.set(id, {
            config: template, runtime,
            definition: { ...base, unavailableReason: DOCKER_CLIENT_CONFIG_UNAVAILABLE_REASON },
            dockerConfigRecovery: "readiness",
          });
          continue;
        }
        try {
          // Resolve the operator's context before any startup inventory or image check.
          // All subsequent Docker clients use this local endpoint and private config.
          dockerHost = (await this.setupEnvironment(template, runtime, clientConfig)).DOCKER_HOST;
          dockerStartupOpts = { env: dockerProbeEnvironment(process.env, dockerHost), replaceEnv: true };
        } catch (error) {
          const configUnavailable = error instanceof DockerClientConfigUnavailableError;
          this.prepared.set(id, {
            config: template, runtime,
            definition: { ...base, unavailableReason: configUnavailable ?
              DOCKER_CLIENT_CONFIG_UNAVAILABLE_REASON : "Docker endpoint could not be verified" },
            ...(configUnavailable ? { dockerConfigRecovery: "readiness" as const } : {}),
          });
          continue;
        }
        let reason: string | null;
        try {
          const version = await this.inspect(runtime.launch.command, [...runtime.launch.args, "--version"], {
            ...dockerStartupOpts, timeoutMs: 5_000, maxBuffer: 4_096,
          });
          const details = dockerVersionBanner(version)
            ? await this.inspect(runtime.launch.command, [...runtime.launch.args, "version", "--format", "{{json .}}"], {
              ...dockerStartupOpts, timeoutMs: 5_000, maxBuffer: 64 * 1024,
            }) : undefined;
          reason = containerRuntimeIdentityReason("docker", version, details);
        } catch {
          reason = "container runtime identity could not be verified";
        }
        if (reason) {
          this.prepared.set(id, { config: template, runtime,
            definition: { ...base, unavailableReason: reason } });
          continue;
        }
      }
      // Rediscover can share this engine with live sessions. Limit created candidates to the
      // recovering template and omit --force, so a started container cannot be killed.
      const cleanupError = await this.cleanupOrphans(runtime, dockerStartupOpts, cleanupMode,
        cleanupMode === "recovery" ? template.id : undefined);
      if (cleanupError) {
        this.prepared.set(id, {
          config: template,
          runtime,
          definition: { ...base, unavailableReason: `orphan reconciliation failed: ${cleanupError}` },
          ...(cleanupMode === "recovery" && template.runtime === "docker" ? {
            dockerConfigRecovery: "readiness" as const,
          } : {}),
        });
        continue;
      }
      const prefix = runtime.launch.args;
      const inspected = await this.inspect(runtime.launch.command, [...prefix, "image", "inspect", template.image], {
        ...dockerStartupOpts, timeoutMs: 15_000,
      });
      if (inspected.code !== 0) {
        this.prepared.set(id, {
          config: template,
          runtime,
          definition: { ...base, unavailableReason: unavailableReason(inspected.stderr || `image ${template.image} is not present`) },
        });
        continue;
      }
      let failed: string | null = null;
      let dockerHostChecked = template.runtime === "docker";
      for (const check of template.setupChecks) {
        let home: string;
        try {
          home = await mkdtemp(join(tmpdir(), "wollipog-container-check-"));
        } catch {
          failed = `setup check '${check.name}' could not prepare isolated runtime`;
          break;
        }
        try {
          const setupEnv = await this.setupEnvironment(template, runtime, home);
          if (template.runtime === "docker") {
            if (dockerHostChecked && dockerHost !== setupEnv.DOCKER_HOST) {
              throw new Error("Docker endpoint changed during setup checks");
            }
            dockerHost = setupEnv.DOCKER_HOST;
            dockerHostChecked = true;
          }
          const opts = { env: setupEnv, replaceEnv: true };
          if (template.runtime === "podman" && !this.podmanDefaultsSafe()) {
            failed = PODMAN_UNSAFE_DEFAULTS_REASON;
            break;
          }
          if (template.runtime === "docker") {
            // Cleanup, image inspection, and earlier checks can outlive startup resolution.
            // Probe the command and pinned engine with the exact client used by this run.
            const version = await this.inspect(runtime.launch.command, [...prefix, "--version"], {
              ...opts, timeoutMs: 5_000, maxBuffer: 4_096,
            });
            const details = dockerVersionBanner(version)
              ? await this.inspect(runtime.launch.command, [...prefix, "version", "--format", "{{json .}}"], {
                ...opts, timeoutMs: 5_000, maxBuffer: 64 * 1024,
              }) : undefined;
            const reason = containerRuntimeIdentityReason("docker", version, details);
            if (reason) {
              failed = `setup check '${check.name}' ${reason}`;
              break;
            }
          }
          const result = await this.inspect(runtime.launch.command,
            [...prefix, ...setupCheckArgs(template, check, this.runnerKey)], { ...opts, timeoutMs: 30_000 });
          if (result.code !== 0 || result.timedOut || result.errorCode) {
            // A timed-out client can leave a container behind. Use the same clean environment
            // for removal and let startup reconciliation handle a failed removal.
            await this.deps.run(runtime.launch.command, [
              ...prefix, "rm", "-f", setupCheckContainerName(template, check, this.runnerKey),
            ], { ...opts, timeoutMs: 15_000 });
            // Command output may contain values from the image. It is never a safe diagnostic.
            const category = result.timedOut ? "timed out" : result.errorCode ? "runtime client failed" : "exited unsuccessfully";
            failed = `setup check '${check.name}' ${category}`;
          }
        } catch {
          failed = `setup check '${check.name}' could not launch isolated runtime`;
        } finally {
          try {
            await rm(home, { recursive: true, force: true });
          } catch {
            failed = `setup check '${check.name}' could not clean isolated runtime`;
          }
        }
        if (failed) break;
      }
      let installations = new Map<string, { agentId: string; command: string; args: string[]; info: TargetHarnessInstallation }>();
      let dockerConfigRecovery: PreparedContainerTarget["dockerConfigRecovery"];
      if (!failed) {
        try { installations = await this.discoverInstallations(template, runtime, id, dockerHost); }
        catch (error) {
          const reason = dockerDiscoveryFailureReason(error);
          if (!reason) throw error;
          failed = reason;
          if (error instanceof DockerClientConfigUnavailableError) dockerConfigRecovery = "installations";
        }
      }
      const defaultsUnsafe = template.runtime === "podman" && !this.podmanDefaultsSafe();
      this.prepared.set(id, {
        config: template,
        runtime,
        dockerHost,
        dockerConfigRecovery,
        installations,
        definition: defaultsUnsafe ? { ...base, unavailableReason: PODMAN_UNSAFE_DEFAULTS_REASON } :
          failed ? { ...base, unavailableReason: failed } : {
          ...base, available: true,
          ...(installations.size ? { harnessInstallations: [...installations.values()].map((item) => item.info) } : {}),
        },
      });
    }
  }

  definitions(): ExecutionTargetDefinition[] {
    return [...this.prepared.values()].map((item) => item.definition);
  }

  async refreshInstallations(): Promise<void> {
    for (const [id, item] of this.prepared) {
      if (item.dockerConfigRecovery) {
        // Rediscover makes one bounded attempt per affected target. An unavailable private
        // config never permits a container probe or fallback to the operator's CLI config.
        try { dockerTargetClientConfig(); }
        catch { continue; }
        if (item.dockerConfigRecovery === "readiness") {
          // Repeat image and setup checks after safely reconciling this Docker target.
          await this.prepareTemplates([item.config], "recovery");
          continue;
        }
      }
      if (!item.runtime || (!item.definition.available && item.dockerConfigRecovery !== "installations")) continue;
      if (item.config.runtime === "podman" && !this.podmanDefaultsSafe()) {
        item.definition = { ...item.definition, available: false, harnessInstallations: undefined,
          unavailableReason: PODMAN_UNSAFE_DEFAULTS_REASON };
        item.installations = undefined;
        continue;
      }
      let installations: Map<string, { agentId: string; command: string; args: string[]; info: TargetHarnessInstallation }>;
      try { installations = await this.discoverInstallations(item.config, item.runtime, id, item.dockerHost); }
      catch (error) {
        const reason = dockerDiscoveryFailureReason(error);
        if (!reason) throw error;
        item.installations = undefined;
        item.dockerConfigRecovery = error instanceof DockerClientConfigUnavailableError ? "installations" : undefined;
        item.definition = {
          ...item.definition, available: false, harnessInstallations: undefined,
          unavailableReason: reason,
        };
        continue;
      }
      if (item.config.runtime === "podman" && !this.podmanDefaultsSafe()) {
        item.definition = { ...item.definition, available: false, harnessInstallations: undefined,
          unavailableReason: PODMAN_UNSAFE_DEFAULTS_REASON };
        item.installations = undefined;
        continue;
      }
      item.installations = installations;
      item.dockerConfigRecovery = undefined;
      item.definition = {
        ...item.definition, available: true, unavailableReason: undefined,
        ...(installations.size ? { harnessInstallations: [...installations.values()].map((entry) => entry.info) } :
          { harnessInstallations: undefined }),
      };
    }
  }

  validationError(target: ExecutionTargetRef, useWorktree: boolean, context: AgentContext, agentId: string): string | null {
    const prepared = this.prepared.get(target.id);
    if (!prepared || target.runnerId !== this.runnerId) return "execution target does not belong to this runner";
    if (prepared.config.runtime === "podman" && !this.podmanDefaultsSafe()) return PODMAN_UNSAFE_DEFAULTS_REASON;
    if (target.adapter !== "container" || target.kind !== "container") return "execution target requires an unsupported adapter";
    if (!useWorktree || target.workspaceStrategy !== "worktree") return "container targets require an isolated worktree";
    if (context.kind !== "native") return "container targets require a native agent context";
    if (!prepared.config.agentCommands[agentId]) return `container target does not configure agent '${agentId}'`;
    if (target.harnessInstallationId) {
      const chosen = prepared.installations?.get(target.harnessInstallationId);
      if (!chosen || chosen.agentId !== agentId || !chosen.info.available) {
        return "selected container harness installation is unavailable";
      }
    }
    const expected = prepared.definition;
    if (!expected.available || !prepared.runtime) return expected.unavailableReason ?? "container target is unavailable";
    if (target.boundaries.filesystem !== "container" ||
        target.boundaries.network !== expected.boundaries.network ||
        target.boundaries.secrets !== "none" || target.boundaries.billing !== "none") {
      return "container target boundary claims are stale or unsupported";
    }
    const actualEnvironment = target.environment;
    const expectedEnvironment = expected.environment;
    if (!actualEnvironment || !expectedEnvironment ||
        actualEnvironment.id !== expectedEnvironment.id ||
        actualEnvironment.revision !== expectedEnvironment.revision ||
        actualEnvironment.image !== expectedEnvironment.image ||
        actualEnvironment.setupCheckDigest !== expectedEnvironment.setupCheckDigest) {
      return "container environment template is stale";
    }
    return null;
  }

  isolation(
    target: ExecutionTargetRef,
    agentId: string,
    hostAgentCommand: string,
    hostAgentArgs: string[],
    sessionId: string,
  ): ContainerSpawnIsolation {
    const prepared = this.prepared.get(target.id);
    if (!prepared?.runtime || !prepared.definition.available) throw new Error("container target is unavailable");
    const runtime = prepared.runtime;
    if (prepared.config.runtime === "podman" && !this.podmanDefaultsSafe()) throw new Error(PODMAN_UNSAFE_DEFAULTS_REASON);
    const selected = target.harnessInstallationId
      ? prepared.installations?.get(target.harnessInstallationId)
      : undefined;
    if (target.harnessInstallationId && (!selected || selected.agentId !== agentId || !selected.info.available)) {
      throw new Error("selected container harness installation is unavailable");
    }
    const agent = selected ?? prepared.config.agentCommands[agentId];
    if (!agent) throw new Error(`container target does not configure agent '${agentId}'`);
    return {
      backend: "container",
      runtime: prepared.config.runtime,
      command: runtime.launch.command,
      args: runtime.launch.args,
      image: prepared.config.image,
      network: prepared.config.network,
      templateId: prepared.config.id,
      runnerKey: this.runnerKey,
      containerName: `wollipog-${createHash("sha256").update(`${this.runnerId}\0${sessionId}`).digest("hex").slice(0, 24)}`,
      hostAgentCommand,
      hostAgentArgs: [...hostAgentArgs],
      agentCommand: agent.command,
      agentArgs: agent.args ?? [],
      verifyRuntimeIdentity: (env) => verifyContainerRuntimeIdentity(prepared.config.runtime, runtime.launch, env),
      ...(prepared.config.runtime === "docker" && prepared.dockerHost ? { dockerHost: prepared.dockerHost } : {}),
      ...(prepared.config.runtime === "podman" ? { verifyDefaults: () => {
        if (!this.podmanDefaultsSafe()) throw new Error(PODMAN_UNSAFE_DEFAULTS_REASON);
      } } : {}),
    };
  }
}
