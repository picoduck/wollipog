import type { AgentContext, ProviderHomeLaunchRefusalView, ShellOpenMessage, ShellOpenResultMessage } from "@wollipog/protocol";
import type { SessionMeta } from "./session-store.js";
import type { AgentTuiProviderHome, ShellProcessLaunch } from "./shell-manager.js";

export type ShellOpenTarget =
  | { root: string; context: AgentContext; meta: SessionMeta }
  | "pending"
  /** The session names a worktree that no longer verifies; `invalid` says why. */
  | { invalid: string }
  | null;

export type ShellOpenLaunchTarget = Exclude<ShellOpenTarget, "pending" | { invalid: string } | null>;

export interface ShellCleanupBoundary {
  cleanupOwnsDescendants: boolean;
  cleanupDescendantMarker?: string;
}

export interface ShellOpenCommandDependencies {
  waitForSessionStart(sessionId: string): Promise<boolean | null>;
  registerPending(shellId: string): void;
  unregisterPending(shellId: string): void;
  consumeCancellation(shellId: string): boolean;
  sessionCanOpen(sessionId: string): boolean;
  resolveTarget(sessionId: string): ShellOpenTarget | Promise<ShellOpenTarget>;
  /** The reason a target is unusable, or null when it can be opened. */
  targetError(target: ShellOpenTarget): string | null;
  resolveCleanupBoundary(sessionId: string, worktreePath: string | null): ShellCleanupBoundary;
  launchEpoch(sessionId: string): number;
  resolveAgentTuiLaunch(meta: SessionMeta, assertCurrent: () => Promise<void>): ShellProcessLaunch | null | Promise<ShellProcessLaunch | null>;
  /** Spawn the shell. A launch's `providerHome` is owned by the opened shell once this returns
   * (its ended callback settles it); when this throws, no TUI process was started. */
  open(
    message: ShellOpenMessage,
    target: ShellOpenLaunchTarget,
    launch: ShellProcessLaunch | undefined,
    cleanupBoundary: ShellCleanupBoundary,
  ): { pty: boolean };
  send(result: ShellOpenResultMessage): void;
  errorText(error: unknown): string;
  /** The typed refusal of an Agent TUI open its provider-HOME lease refused (#3338), mapped as a
   * refused session launch is, or undefined for any other failure or a peer too old to read it. */
  providerHomeRefusal?(error: unknown, meta: SessionMeta): ProviderHomeLaunchRefusalView | undefined;
}

/** Coordinate a shell open without letting an initial Agent TUI outrun its session start.
 * Ordinary interactive shells intentionally bypass the start fence so manual attachment keeps
 * the legacy v58 behavior. Cancellation is checked on both sides of asynchronous preparation and at
 * the synchronous spawn boundary. */
export async function handleShellOpenCommand(
  message: ShellOpenMessage,
  dependencies: ShellOpenCommandDependencies,
): Promise<void> {
  const fail = (error: string, providerHomeRefusal?: ProviderHomeLaunchRefusalView) => dependencies.send({
    type: "shell_open_result",
    requestId: message.requestId,
    ok: false,
    error,
    ...(providerHomeRefusal ? { providerHomeRefusal } : {}),
  });

  const registered = message.kind === "agent_tui";
  if (registered) dependencies.registerPending(message.shellId);
  try {
    if (dependencies.consumeCancellation(message.shellId)) {
      fail("shell open was canceled");
      return;
    }

    if (message.kind === "agent_tui") {
      if (!dependencies.sessionCanOpen(message.sessionId)) {
        fail("session is being deleted");
        return;
      }
      if (message.fenceStart === true) {
        const started = await dependencies.waitForSessionStart(message.sessionId);
        if (started !== true) {
          fail("session launch failed or was canceled");
          return;
        }
      }
      if (!dependencies.sessionCanOpen(message.sessionId)) {
        fail("session is being deleted");
        return;
      }
      if (dependencies.consumeCancellation(message.shellId)) {
        fail("shell open was canceled");
        return;
      }
    }

    const target = await dependencies.resolveTarget(message.sessionId);
    const unusable = dependencies.targetError(target);
    if (unusable || !target || target === "pending" || "invalid" in target) {
      fail(unusable ?? "unknown session");
      return;
    }

    // The launch's provider-HOME reference (#3238) until a TUI process owns it: any refusal between
    // a successful preparation and a successful spawn settles it as "no TUI process started".
    let unopenedProviderHome: AgentTuiProviderHome | undefined;
    // Likewise the agent-control state its preparation provisioned (#1735).
    let releaseAgentControl: (() => Promise<void>) | undefined;
    try {
      // Only launch-relevant fields participate: transcript ticks must not continually
      // invalidate a slow MCP probe, but a replacement launch or workspace change must.
      const launchIdentity = (value: ShellOpenLaunchTarget) => JSON.stringify([
        value.root, value.context, value.meta.agentId, value.meta.driver,
        value.meta.command, value.meta.args, value.meta.config,
        value.meta.executionTarget, value.meta.providerCredentialScopeId, value.meta.status,
        value.meta.orchestrator, value.meta.roleConversion,
      ]);
      const identity = launchIdentity(target);
      const epoch = dependencies.launchEpoch(message.sessionId);
      const assertCurrent = async () => {
        if (!dependencies.sessionCanOpen(message.sessionId)) throw new Error("session is being deleted");
        if (dependencies.consumeCancellation(message.shellId)) throw new Error("shell open was canceled");
        const current = await dependencies.resolveTarget(message.sessionId);
        if (!current || current === "pending" || "invalid" in current ||
            launchIdentity(current) !== identity || dependencies.launchEpoch(message.sessionId) !== epoch) {
          throw new Error("session launch or workspace changed while preparing Agent TUI; try again");
        }
        // Target verification itself awaits; cancellation/deletion may arrive in that window.
        if (!dependencies.sessionCanOpen(message.sessionId)) throw new Error("session is being deleted");
        if (dependencies.consumeCancellation(message.shellId)) throw new Error("shell open was canceled");
      };
      const launch = message.kind === "agent_tui"
        ? (await dependencies.resolveAgentTuiLaunch(target.meta, assertCurrent)) ?? undefined
        : undefined;
      unopenedProviderHome = launch?.providerHome;
      releaseAgentControl = launch?.releaseAgentControl;
      if (message.kind === "agent_tui" && !launch) {
        throw new Error("this session's agent does not expose a standalone TUI");
      }
      if (message.kind === "agent_tui" && !dependencies.sessionCanOpen(message.sessionId)) {
        throw new Error("session is being deleted");
      }
      if (dependencies.consumeCancellation(message.shellId)) {
        throw new Error("shell open was canceled");
      }
      if (message.kind === "agent_tui") {
        const current = await dependencies.resolveTarget(message.sessionId);
        // Nothing awaits between this check and the spawn, so no deletion can land after it.
        if (!dependencies.sessionCanOpen(message.sessionId)) throw new Error("session is being deleted");
        if (!current || current === "pending" || "invalid" in current ||
            launchIdentity(current) !== identity ||
            dependencies.launchEpoch(message.sessionId) !== epoch) {
          throw new Error("session launch or workspace changed while preparing Agent TUI; try again");
        }
      }
      const cleanupBoundary = dependencies.resolveCleanupBoundary(
        message.sessionId,
        target.meta.worktreePath ?? null,
      );
      const { pty } = dependencies.open(message, target, launch, cleanupBoundary);
      unopenedProviderHome = undefined;
      releaseAgentControl = undefined;
      dependencies.send({ type: "shell_open_result", requestId: message.requestId, ok: true, pty });
    } catch (error) {
      const unopened = unopenedProviderHome;
      unopenedProviderHome = undefined;
      // Settled before the failure is reported, so a caller that saw the refusal sees the release.
      await releaseAgentControl?.();
      await unopened?.settle(null).catch(() => {});
      // A busy, foreign-owned or not-granted account offers the same recovery as the session (#3338).
      fail(dependencies.errorText(error), message.kind === "agent_tui"
        ? dependencies.providerHomeRefusal?.(error, target.meta)
        : undefined);
    }
  } finally {
    if (registered) dependencies.unregisterPending(message.shellId);
  }
}
