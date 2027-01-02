import { NATIVE_TUI_REMOVED_REASON, type AgentContext, type ShellOpenMessage, type ShellOpenResultMessage } from "@wollipog/protocol";
import type { SessionMeta } from "./session-store.js";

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
  consumeCancellation(shellId: string): boolean;
  resolveTarget(sessionId: string): ShellOpenTarget | Promise<ShellOpenTarget>;
  /** The reason a target is unusable, or null when it can be opened. */
  targetError(target: ShellOpenTarget): string | null;
  resolveCleanupBoundary(sessionId: string, worktreePath: string | null): ShellCleanupBoundary;
  open(message: ShellOpenMessage, target: ShellOpenLaunchTarget, cleanupBoundary: ShellCleanupBoundary): { pty: boolean };
  send(result: ShellOpenResultMessage): void;
  errorText(error: unknown): string;
}

/** Open a session's shell. Cancellation is checked before the target is resolved and again at the
 * synchronous spawn boundary. */
export async function handleShellOpenCommand(
  message: ShellOpenMessage,
  dependencies: ShellOpenCommandDependencies,
): Promise<void> {
  const fail = (error: string) => dependencies.send({
    type: "shell_open_result",
    requestId: message.requestId,
    ok: false,
    error,
  });

  // Only an older control plane still asks for one. Opening a plain shell instead would put the
  // person somewhere they did not choose.
  if (message.kind === "agent_tui") {
    fail(NATIVE_TUI_REMOVED_REASON);
    return;
  }
  if (dependencies.consumeCancellation(message.shellId)) {
    fail("shell open was canceled");
    return;
  }

  const target = await dependencies.resolveTarget(message.sessionId);
  const unusable = dependencies.targetError(target);
  if (unusable || !target || target === "pending" || "invalid" in target) {
    fail(unusable ?? "unknown session");
    return;
  }

  try {
    if (dependencies.consumeCancellation(message.shellId)) throw new Error("shell open was canceled");
    const cleanupBoundary = dependencies.resolveCleanupBoundary(
      message.sessionId,
      target.meta.worktreePath ?? null,
    );
    const { pty } = dependencies.open(message, target, cleanupBoundary);
    dependencies.send({ type: "shell_open_result", requestId: message.requestId, ok: true, pty });
  } catch (error) {
    fail(dependencies.errorText(error));
  }
}
