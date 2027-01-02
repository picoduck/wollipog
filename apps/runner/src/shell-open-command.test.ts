import assert from "node:assert/strict";
import test from "node:test";
import { NATIVE_TUI_REMOVED_REASON, type ShellOpenMessage, type ShellOpenResultMessage } from "@wollipog/protocol";
import type { SessionMeta } from "./session-store.js";
import { handleShellOpenCommand, type ShellCleanupBoundary, type ShellOpenCommandDependencies } from "./shell-open-command.js";
import { PendingShellOpenCancellations } from "./pending-shell-open-cancellations.js";

const meta = {
  sessionId: "session-1",
  repoPath: "/repo",
  context: { kind: "native" },
} as SessionMeta;

function command(kind: "shell" | "agent_tui" = "shell"): ShellOpenMessage {
  return {
    type: "shell_open",
    requestId: `request-${kind}`,
    sessionId: "session-1",
    shellId: `shell-${kind}`,
    kind,
  };
}

function harness(overrides: Partial<ShellOpenCommandDependencies> = {}) {
  const replies: ShellOpenResultMessage[] = [];
  let opens = 0;
  let resolutions = 0;
  const { resolveTarget, ...rest } = overrides;
  const dependencies: ShellOpenCommandDependencies = {
    consumeCancellation: () => false,
    resolveTarget: (sessionId) => {
      resolutions++;
      return resolveTarget ? resolveTarget(sessionId) : { root: "/repo", context: { kind: "native" }, meta };
    },
    targetError: (target) => target === "pending"
      ? "the session's worktree is still being prepared — try again in a moment"
      : !target ? "unknown session" : "invalid" in target ? target.invalid : null,
    resolveCleanupBoundary: () => ({ cleanupOwnsDescendants: false }),
    open: () => {
      opens++;
      return { pty: true };
    },
    send: (reply) => replies.push(reply),
    errorText: (error) => error instanceof Error ? error.message : String(error),
    ...rest,
  };
  return {
    dependencies,
    replies,
    get opens() { return opens; },
    get resolutions() { return resolutions; },
  };
}

test("a shell opens in the session's target and reports whether it is a PTY", async () => {
  const opened = harness();
  await handleShellOpenCommand(command(), opened.dependencies);
  assert.equal(opened.opens, 1);
  assert.deepEqual(opened.replies, [{ type: "shell_open_result", requestId: "request-shell", ok: true, pty: true }]);

  // A message from before shells had kinds carries none.
  const { kind: _kind, ...legacy } = command();
  const unkinded = harness();
  await handleShellOpenCommand(legacy, unkinded.dependencies);
  assert.equal(unkinded.opens, 1);
});

test("an older control plane's Native TUI request is refused and never opens a plain shell (#5594)", async () => {
  const state = harness();
  await handleShellOpenCommand(command("agent_tui"), state.dependencies);
  assert.equal(state.opens, 0);
  assert.equal(state.resolutions, 0, "the request is refused before the session is read");
  assert.deepEqual(state.replies, [{
    type: "shell_open_result", requestId: "request-agent_tui", ok: false, error: NATIVE_TUI_REMOVED_REASON,
  }]);
});

test("shell open forwards the canonical worktree cleanup boundary at the spawn edge", async () => {
  const resolved: Array<[string, string | null]> = [];
  const boundaries: ShellCleanupBoundary[] = [];
  const state = harness({
    resolveTarget: () => ({
      root: "/repo-worktrees/a",
      context: { kind: "native" },
      meta: { ...meta, worktreePath: "/repo-worktrees/a" },
    }),
    resolveCleanupBoundary: (sessionId, worktreePath) => {
      resolved.push([sessionId, worktreePath]);
      return { cleanupOwnsDescendants: true, cleanupDescendantMarker: "marker" };
    },
    open: (_message, _target, boundary) => {
      boundaries.push(boundary);
      return { pty: true };
    },
  });
  await handleShellOpenCommand(command(), state.dependencies);
  assert.deepEqual(resolved, [["session-1", "/repo-worktrees/a"]]);
  assert.deepEqual(boundaries, [{ cleanupOwnsDescendants: true, cleanupDescendantMarker: "marker" }]);
  assert.equal(state.replies[0]?.ok, true);
});

test("a close that arrived before the open, or while its target resolves, opens nothing", async () => {
  const early = new PendingShellOpenCancellations();
  early.cancel("shell-shell");
  const before = harness({ consumeCancellation: (shellId) => early.consume(shellId) });
  await handleShellOpenCommand(command(), before.dependencies);
  assert.equal(before.opens, 0);
  assert.equal(before.resolutions, 0);
  assert.match(before.replies[0]?.error ?? "", /canceled/);

  const late = new PendingShellOpenCancellations();
  const during = harness({
    consumeCancellation: (shellId) => late.consume(shellId),
    resolveTarget: async () => {
      late.cancel("shell-shell");
      return { root: "/repo", context: { kind: "native" }, meta };
    },
  });
  await handleShellOpenCommand(command(), during.dependencies);
  assert.equal(during.resolutions, 1);
  assert.equal(during.opens, 0);
  assert.match(during.replies[0]?.error ?? "", /canceled/);
  assert.equal(during.replies.length, 1);
});

test("missing and pending shell targets fail with distinct messages without spawning", async () => {
  const missing = harness({ resolveTarget: () => null });
  await handleShellOpenCommand(command(), missing.dependencies);
  assert.equal(missing.opens, 0);
  assert.match(missing.replies[0]?.error ?? "", /unknown session/);

  const pending = harness({ resolveTarget: () => "pending" });
  await handleShellOpenCommand(command(), pending.dependencies);
  assert.equal(pending.opens, 0);
  assert.match(pending.replies[0]?.error ?? "", /worktree is still being prepared/);

  // A selected worktree that no longer verifies is neither missing nor pending: the session exists
  // and its root is materialized, but it is not the tree the session recorded.
  const invalid = harness({
    resolveTarget: () => ({ invalid: "the session's worktree could not be verified: it is gone" }),
  });
  await handleShellOpenCommand(command(), invalid.dependencies);
  assert.equal(invalid.opens, 0, "no shell is spawned in an unverified worktree");
  assert.match(invalid.replies[0]?.error ?? "", /could not be verified/);
});

test("a shell that cannot be spawned returns a failed result", async () => {
  const state = harness({ open: () => { throw new Error("session already has 4 shells"); } });
  await handleShellOpenCommand(command(), state.dependencies);
  assert.deepEqual(state.replies, [{
    type: "shell_open_result", requestId: "request-shell", ok: false, error: "session already has 4 shells",
  }]);
});
