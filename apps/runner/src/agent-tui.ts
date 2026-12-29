/** Provider TUI launch policy. A TUI shares cwd and runner-local provider credentials with the
 * manager session, but never the structured driver's process, stdio, or provider session id. */

import { existsSync } from "node:fs";
import type { AgentTuiGuardProvisioning } from "./agent-tui-guard.js";
import type { SessionMeta } from "./session-store.js";
import type { AgentTuiProviderHome, ShellProcessLaunch } from "./shell-manager.js";
import { windowsCommandLine } from "./windows-conpty.js";
import { CODEX_EXEC_RETIRED_REASON, isOrchestratorLaunch, isRetiredCodexExec, runnerSupportsProtocol, usesOrchestratorPresetPermissions } from "@wollipog/protocol";
import {
  codexOrchestratorMcpArgs,
  stripSessionCodexMcpArgs,
  supportsNativeOrchestratorBoundary,
  type OrchestratorIsolationMode,
} from "./orchestrator-preset.js";
import { windowsCmdInvocationSpec } from "./windows-cmd.js";
import { inheritProviderPlugins, pluginProviderForDriver } from "./provider-plugins.js";
import { providerAccountEnvironment } from "./provider-accounts.js";

import { decideCodexPermissionProfile } from "./codex-permission-profile.js";
import { COMMAND_NETWORK_ENV_KEYS } from "./browser-preflight.js";

// The retired Codex exec driver (#3259) has no Native TUI either: its persisted launch may be `codex exec`.
const TUI_DRIVERS = new Set(["claude-code", "codex-app-server"]);

/** What the launch preparation does with the provider-HOME reference it acquires. */
interface AgentTuiProviderHomeTracking {
  acquireProviderHome(meta: SessionMeta): Promise<void>;
  /** A partial write or injected uninstrumented runner makes the launch unprovable. */
  markUnprovable(): void;
  onProcess(proof: Promise<boolean>): void;
  /** Provisioning may write from here on, so a launch that does not open must release it (#1735). */
  provisioning(): void;
}

/** Durable metadata intentionally omits credentials. Rebuild runner-owned launch state for
 * each TUI and probe at its exact cwd, including manual attachment after a runner restart. */
export async function prepareAgentTuiLaunch(
  meta: SessionMeta,
  dependencies: {
    controlPlaneProtocolVersion: number | null;
    /** The runner-local agent environment, resolved when the TUI opens as a session launch
     * resolves it (see `agentTuiProviderEnvironment`). Absent, the persisted environment is used. */
    agentEnvironment?(meta: SessionMeta): Record<string, string>;
    provision(meta: SessionMeta): Promise<void> | void;
    /** Remove what `provision` wrote if the session has since been deleted (#1735); state of a
     * session that still exists, or that a later launch provisioned again, must stay. Called when
     * the launch fails after provisioning began, and handed on as `releaseAgentControl` otherwise. */
    releaseProvisioned?(sessionId: string): Promise<void>;
    /** Aborted when the session is deleted, so the Codex MCP probe ends with it (#1735). The caller
     * gives the same signal to any probe its `provision` runs. */
    signal?: AbortSignal;
    /** Plugin reconciliation mutates the native account home before any guard or provider probe
     * runs. A returned reference is owned by the launch from then on (#3238): this preparation
     * settles it when it fails or yields no launch, and otherwise hands it on as the launch's
     * `providerHome`. */
    acquireProviderHome?(meta: SessionMeta):
      Promise<AgentTuiProviderHome | null | void> | AgentTuiProviderHome | null | void;
    /** Recheck cancellation, launch epoch and target identity after ownership awaits. */
    assertLaunchCurrent?(): Promise<void> | void;
    /**
     * Refuse a session deleted while this launch was awaiting its preparation, BEFORE `provision`
     * writes a runner-owned credential file or registers a credential (#1379).
     *
     * `delete_session` removes this session's agent-control files synchronously, and the
     * availability check that refuses the open (`sessionCanOpen`, in the shell-open handler) runs
     * only AFTER the launch has been built. Provisioning in that window therefore recreates
     * live-looking credential material for a session that no longer exists, and nothing removes it
     * until the next runner startup sweep. This is the agent-control counterpart of the refusal
     * #1337 gave the guard's protection source: refuse before the write.
     *
     * An Orchestrator launch keeps awaiting after that write, so it is checked again after each
     * such await (#1735), and `releaseProvisioned` removes anything written past the deletion.
     */
    assertSessionNotDeleted(sessionId: string): void;
    /**
     * Runner-owned managed-worktree guard provisioning for this spawn (#1337, #1377). `cwd` is the
     * directory the TUI will run in, where a Codex launch's project-scoped hooks are resolved.
     */
    provisionManagedWorktreeGuard(
      spec: SessionMeta,
      cwd?: string,
      observer?: { onProcess(proof: Promise<boolean>): void },
    ): AgentTuiGuardProvisioning | Promise<AgentTuiGuardProvisioning>;
    prepareScratch(meta: SessionMeta): Promise<string>;
    probe?: typeof codexOrchestratorMcpArgs;
    platform?: NodeJS.Platform;
    executionIsolationMode?: OrchestratorIsolationMode;
    /** The runner's hook state directory, denied to a Codex TUI at the OS level (#1336). */
    hookStateDir?: string;
    permissionProfile?: typeof decideCodexPermissionProfile;
  },
): Promise<ShellProcessLaunch | null> {
  // Before any provider home, provisioning, or guard work for a session that can no longer run.
  if (isRetiredCodexExec(meta)) throw new Error(CODEX_EXEC_RETIRED_REASON);
  const held: { home: AgentTuiProviderHome | null; releaseAgentControl?: () => Promise<void> } = { home: null };
  const tracking: AgentTuiProviderHomeTracking = {
    acquireProviderHome: async (prepared) => {
      held.home = (await dependencies.acquireProviderHome?.(prepared)) ?? null;
    },
    markUnprovable: () => held.home?.markUnprovable(),
    onProcess: (proof) => {
      if (held.home?.onProcess) held.home.onProcess(proof);
      else held.home?.markUnprovable();
    },
    provisioning: () => {
      held.releaseAgentControl = async () => {
        // Cleanup must never replace the reason the launch stopped.
        try { await dependencies.releaseProvisioned?.(meta.sessionId); } catch { /* Best effort. */ }
      };
    },
  };
  let launch: ShellProcessLaunch | null;
  try {
    launch = await prepareAgentTuiLaunchHoldingProviderHome(meta, dependencies, tracking);
  } catch (error) {
    await held.releaseAgentControl?.();
    // No TUI process was started. Partial HOME writes and unproven probes retain the reference.
    await held.home?.settle(null).catch(() => {});
    throw error;
  }
  if (!launch) {
    await held.releaseAgentControl?.();
    await held.home?.settle(null);
    return null;
  }
  return {
    ...launch,
    ...(held.home ? { providerHome: held.home } : {}),
    ...(held.releaseAgentControl ? { releaseAgentControl: held.releaseAgentControl } : {}),
  };
}

/** Agent TUI opens still preparing their launch, so deleting a session can end their work (#1735). */
export class AgentTuiPreparations {
  get busy(): boolean { return this.active.size > 0; }

  private readonly active = new Map<string, Set<AbortController>>();

  async run<T>(sessionId: string, prepare: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const controllers = this.active.get(sessionId) ?? new Set();
    this.active.set(sessionId, controllers.add(controller));
    try {
      return await prepare(controller.signal);
    } finally {
      controllers.delete(controller);
      if (controllers.size === 0) this.active.delete(sessionId);
    }
  }

  cancel(sessionId: string): void {
    for (const controller of this.active.get(sessionId) ?? []) controller.abort();
  }
}

type AgentTuiLaunchDependencies = Parameters<typeof prepareAgentTuiLaunch>[1];

/**
 * A TUI's provider environment, built when it opens exactly as `prepareLaunch` builds a session
 * launch's (#3338): the runner-local agent environment plus the bound provider account's
 * credential home. Persisted metadata carries no environment, so without the account's home the
 * TUI would run under the runner's default provider home instead of the session's account. The
 * result belongs to one launch and is never written back to the session.
 */
export function agentTuiProviderEnvironment(
  meta: Pick<SessionMeta, "providerCredentialHome" | "providerAccountProvider">,
  agentEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    ...agentEnv,
    ...(meta.providerCredentialHome && meta.providerAccountProvider ? providerAccountEnvironment({
      provider: meta.providerAccountProvider,
      credentialHome: meta.providerCredentialHome,
    }) : {}),
  };
}

function inheritTuiPlugins(meta: SessionMeta, tracking: AgentTuiProviderHomeTracking): string[] {
  try {
    return inheritProviderPlugins(meta);
  } catch (error) {
    // Like structured launch, a HOME that may be half-written stays held until shutdown.
    tracking.markUnprovable();
    throw error;
  }
}

async function prepareAgentTuiLaunchHoldingProviderHome(
  meta: SessionMeta,
  dependencies: AgentTuiLaunchDependencies,
  tracking: AgentTuiProviderHomeTracking,
): Promise<ShellProcessLaunch | null> {
  if (!isOrchestratorLaunch(meta)) {
    // A fresh object: the resolved environment must never reach durable metadata (#3338). It is
    // in place before the lease, so the lease is keyed on the home the TUI will actually use.
    meta = { ...meta, env: agentTuiProviderEnvironment(meta, dependencies.agentEnvironment?.(meta) ?? meta.env) };
    await tracking.acquireProviderHome(meta);
    dependencies.assertSessionNotDeleted(meta.sessionId);
    await dependencies.assertLaunchCurrent?.();
    // An ordinary TUI is not provisioned with Agent Control, so the structured launch's persisted
    // `wollipog` entry (#3123) would name a credential the TUI was never given: a relay it cannot
    // reach, or a token file it should not read. Launch it without that entry.
    if (meta.driver === "codex" || meta.driver === "codex-app-server") {
      meta = { ...meta, args: stripSessionCodexMcpArgs(meta.args) };
    }
    if (pluginProviderForDriver(meta.driver)) {
      meta = { ...meta, args: inheritTuiPlugins(meta, tracking) };
    }
    const guarded = await withManagedWorktreeGuard(meta, dependencies, tracking);
    return withGuardState(
      agentTuiLaunch(await withCodexPermissionProfile(guarded.meta, dependencies, tracking)),
      guarded.guard,
    );
  }
  if (!usesOrchestratorPresetPermissions(meta.config)) {
    // No runner control channel exists inside a TUI, so the additive role's routine-operation
    // contract cannot be honoured there; the coupled preset's static rules are the only TUI shape.
    throw new Error("Native TUI is unavailable for an Orchestrator with independent provider permissions.");
  }
  const platform = dependencies.platform ?? process.platform;
  if (!runnerSupportsProtocol(dependencies.controlPlaneProtocolVersion, "orchestratorNativeTui") ||
      meta.context.kind !== "native" || (meta.executionTarget && meta.executionTarget.adapter !== "host") ||
      !TUI_DRIVERS.has(meta.driver)) {
    throw new Error("Orchestrator Native TUI requires a current native host harness and control plane.");
  }
  const strictProjectIsolation = meta.orchestrator?.strictProjectIsolation !== false;
  if (strictProjectIsolation && !supportsNativeOrchestratorBoundary(
    meta.driver, platform, dependencies.executionIsolationMode,
  )) {
    throw new Error("Orchestrator Native TUI requires an attested native filesystem boundary for this harness.");
  }
  if (!["idle", "starting", "running", "input_required"].includes(meta.status)) {
    throw new Error("Orchestrator Native TUI requires an active session; resume the session first.");
  }
  const cwd = await dependencies.prepareScratch(meta);
  // Scratch preparation is awaited, so `meta` is a snapshot that predates it. A session deleted
  // inside that window is refused here, while provisioning still has written nothing (#1379).
  dependencies.assertSessionNotDeleted(meta.sessionId);
  const prepared = { ...meta, args: [...meta.args], env: { ...meta.env } };
  tracking.provisioning();
  await dependencies.provision(prepared);
  // From here on every await is followed by the same check: a deletion that lands in one stops the
  // open, and the caller removes what was provisioned (#1735).
  dependencies.assertSessionNotDeleted(meta.sessionId);
  await tracking.acquireProviderHome(prepared);
  dependencies.assertSessionNotDeleted(meta.sessionId);
  await dependencies.assertLaunchCurrent?.();
  dependencies.assertSessionNotDeleted(meta.sessionId);
  if (pluginProviderForDriver(prepared.driver)) {
    prepared.args = inheritTuiPlugins(prepared, tracking);
  }
  if (strictProjectIsolation) {
    prepared.env = {
      ...prepared.env,
      ...(platform === "win32" ? { TEMP: cwd, TMP: cwd } : { TMPDIR: cwd }),
    };
  }
  if (prepared.driver !== "claude-code") {
    if (dependencies.probe) tracking.markUnprovable();
    try {
      prepared.args.push(...await (dependencies.probe ?? codexOrchestratorMcpArgs)(
        { ...prepared, onProcess: (proof) => tracking.onProcess(proof), signal: dependencies.signal }, cwd,
      ));
    } finally {
      // Deletion aborts the probe, so it is the reason to report when the probe failed after it.
      dependencies.assertSessionNotDeleted(meta.sessionId);
    }
  }
  const guarded = await withManagedWorktreeGuard(prepared, dependencies, tracking, cwd);
  dependencies.assertSessionNotDeleted(meta.sessionId);
  const launch = withGuardState(
    agentTuiLaunch(guarded.meta, { platform, comspec: process.env.ComSpec }),
    guarded.guard,
  );
  return launch ? { ...launch, cwd } : null;
}

function withGuardState(
  launch: ShellProcessLaunch | null,
  guard: ShellProcessLaunch["managedWorktreeGuard"],
): ShellProcessLaunch | null {
  return launch && guard ? { ...launch, managedWorktreeGuard: guard } : launch;
}

/** Codex TUI launches that can carry the #1336 permission-profile deny. */
const CODEX_TUI_DRIVERS: ReadonlySet<string> = new Set(["codex", "codex-app-server"]);

/**
 * Deny the runner's hook state directory to a Codex TUI at the OS level (#1336).
 *
 * A TUI passes no `-s` of its own, so it already runs under Codex's implicit default — which IS
 * the `:workspace` built-in, WHATEVER the session's configured permission mode says. So the base
 * here is always `:workspace`, never the mode: a `read-only` session's TUI has always been
 * workspace-write, and selecting `:read-only` for it would silently take away write access that
 * the person at the terminal has today. The deny is the only thing that changes.
 *
 * Unlike the guard, a profile that cannot be established is NOT a refusal: it leaves the launch
 * exactly as it is today. The guard is a worktree-lifecycle veto with no other enforcement point,
 * while this is defence in depth over runner-owned state that the command-text veto still covers.
 */
async function withCodexPermissionProfile(
  meta: SessionMeta,
  dependencies: {
    hookStateDir?: string;
    permissionProfile?: typeof decideCodexPermissionProfile;
  },
  tracking: Pick<AgentTuiProviderHomeTracking, "markUnprovable" | "onProcess">,
): Promise<SessionMeta> {
  if (!CODEX_TUI_DRIVERS.has(meta.driver) || !meta.command) return meta;
  if (dependencies.permissionProfile) tracking.markUnprovable();
  const decide = dependencies.permissionProfile ?? decideCodexPermissionProfile;
  const profile = await decide({
    onProcess: (proof) => tracking.onProcess(proof),
    command: meta.command,
    args: meta.args,
    // Always the TUI's OWN legacy sandbox — Codex's implicit default, read from the launch's own
    // configuration — never the session's structured-driver mode. See the note above.
    legacy: { kind: "implicit" },
    hookStateDir: dependencies.hookStateDir,
    cwd: meta.worktreePath ?? meta.repoPath,
    env: { ...process.env, ...meta.env },
    nativeHostLaunch: meta.context.kind === "native" &&
      (!meta.executionTarget || meta.executionTarget.adapter === "host"),
  });
  return profile.active ? { ...meta, args: profile.args } : meta;
}

const GUARDED_TUI_DRIVERS: ReadonlySet<string> = new Set(["claude-code", "codex", "codex-app-server"]);

/**
 * Carry the managed-worktree guard into a TUI launch, or refuse the launch (#1337, #1377).
 *
 * Before this, a TUI replayed the session's persisted arguments and never re-ran launch
 * provisioning, so a runner-owned worktree opened in the TUI had neither the control-channel veto
 * nor the guard hook. The guard is the ONLY interception point a TUI has: the mediation fallback
 * (`protectedClaudePermissionMode`) is driver-side, and a TUI runs no driver. So a session that
 * owns a runner-created worktree launches only when the guard really is in the argv this spawn
 * will use — the refusal the bug report allows, rather than an unprotected launch. A session that
 * owns none launches as it always did, guarded whenever the guard is provisionable. Whether it was
 * is returned with the launch, because a TUI opened without the guard stays without it: the runner
 * tells the session so when it later acquires a worktree (#1438).
 *
 * Codex's structured protection is driver-side as well, but Codex offers the same kind of
 * `PreToolUse` hook, so a Codex launch carries the same sidecar through `-c` (#1377). Its
 * provisioning can refuse for a reason the person opening the TUI can act on (untrusted hooks of
 * their own), so that reason is part of the error. Other providers have no guard mechanism and
 * are unchanged.
 */
async function withManagedWorktreeGuard(
  meta: SessionMeta,
  dependencies: Pick<AgentTuiLaunchDependencies, "provisionManagedWorktreeGuard">,
  tracking: Pick<AgentTuiProviderHomeTracking, "markUnprovable" | "onProcess">,
  cwd?: string,
): Promise<{ meta: SessionMeta; guard?: ShellProcessLaunch["managedWorktreeGuard"] }> {
  if (!GUARDED_TUI_DRIVERS.has(meta.driver) || !meta.command) return { meta };
  // Provisioning rewrites the launch arguments; durable metadata must not move under it.
  const prepared = { ...meta, args: [...meta.args] };
  const guard = await dependencies.provisionManagedWorktreeGuard(prepared, cwd, {
    onProcess: (proof) => tracking.onProcess(proof),
  });
  if (guard.protections.length > 0 && !guard.guardActive) {
    throw new Error(
      "Native TUI is unavailable for this session: its managed worktree guard could not be " +
      "provisioned, and a TUI carries no other refusal for a runner-owned worktree." +
      (guard.reason ? ` Reason: ${guard.reason}.` : ""),
    );
  }
  return {
    meta: { ...prepared, args: guard.args },
    guard: { active: guard.guardActive, ...(guard.reason ? { reason: guard.reason } : {}) },
  };
}

function scrubInheritedEnv(driver: SessionMeta["driver"]): string[] {
  return driver === "claude-code"
    ? [
        "ANTHROPIC_API_KEY",
        "WOLLIPOG_CLAUDE_PERSISTENT",
        "WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS",
        "WOLLIPOG_CLAUDE_PENDING_MAX_MS",
        "WOLLIPOG_CLAUDE_HANDOFF_WAIT_MAX_MS",
        "MAM_CLAUDE_PERSISTENT",
        "MAM_CLAUDE_PERSISTENT_IDLE_MS",
        "MAM_CLAUDE_PENDING_MAX_MS",
        ...COMMAND_NETWORK_ENV_KEYS,
      ]
    : ["OPENAI_API_KEY", ...COMMAND_NETWORK_ENV_KEYS];
}

/**
 * `claude` refuses to start when `--settings` names a file that does not exist ("Settings file not
 * found"). A TUI launch replays the session's PERSISTED args, so a settings file that the startup
 * sweep removed would break the launch outright. Since #1337 the runner-owned document is
 * re-provisioned (and healed) before every Claude TUI launch, so what remains for this to drop is
 * what provisioning does not write: an agent-supplied `--settings` whose file is gone, and any
 * launch with no guard to provision. An inline JSON object names no file at all and is kept
 * (#1378; the Claude Orchestrator preset carried one until #1473, and a catalog still may).
 */
function withoutMissingSettingsFiles(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const value = args[index + 1];
    if (args[index] === "--settings" && value !== undefined && !isInlineSettingsDocument(value) && !existsSync(value)) {
      index += 1;
      continue;
    }
    result.push(args[index]!);
  }
  return result;
}

function isInlineSettingsDocument(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

export function agentTuiLaunch(
  meta: SessionMeta,
  host: { platform: NodeJS.Platform; comspec?: string } = {
    platform: process.platform,
    comspec: process.env.ComSpec,
  },
): ShellProcessLaunch | null {
  if (!meta.command || !TUI_DRIVERS.has(meta.driver)) return null;
  const scrub = scrubInheritedEnv(meta.driver);
  meta = { ...meta, args: withoutMissingSettingsFiles(meta.args) };
  if (host.platform === "win32" && meta.context.kind === "native") {
    // Configured CLIs may be .cmd shims. ConPTY calls CreateProcess directly, so route the exact
    // non-prompt argv through cmd.exe with a single, cmd-specific quoting pass.
    const spec = windowsCmdInvocationSpec(meta.command, meta.args, host);
    const tail = spec.args.at(-1)!;
    return {
      command: spec.file,
      args: spec.args,
      env: meta.env,
      scrubInheritedEnv: scrub,
      // cmd.exe parses its /c tail itself. Wrapping the complete tail in one quote pair is the
      // canonical /s form; applying CommandLineToArgvW escaping to it again corrupts inner quotes.
      verbatimCommandLine: `${windowsCommandLine(spec.file, spec.args.slice(0, -1))} ${tail}`,
    };
  }
  return { command: meta.command, args: [...meta.args], env: meta.env, scrubInheritedEnv: scrub };
}
