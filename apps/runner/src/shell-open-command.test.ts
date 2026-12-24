import assert from "node:assert/strict";
import test from "node:test";
import type { ShellOpenMessage, ShellOpenResultMessage } from "@wollipog/protocol";
import type { SessionMeta } from "./session-store.js";
import { handleShellOpenCommand, type ShellOpenCommandDependencies } from "./shell-open-command.js";
import { PendingShellOpenCancellations } from "./pending-shell-open-cancellations.js";
import { prepareAgentTuiLaunch } from "./agent-tui.js";
import { providerHomeLaunchRefusal } from "./provider-home-launch-refusal.js";
import { ProviderHomeLeaseError } from "./provider-home-lease-worker-protocol.js";

const meta = {
  sessionId: "session-1",
  repoPath: "/repo",
  context: { kind: "native" },
} as SessionMeta;

function command(kind: "shell" | "agent_tui", fenceStart = false): ShellOpenMessage {
  return {
    type: "shell_open",
    requestId: `request-${kind}`,
    sessionId: "session-1",
    shellId: `shell-${kind}`,
    kind,
    ...(fenceStart ? { fenceStart: true as const } : {}),
  };
}

function harness(overrides: Partial<ShellOpenCommandDependencies> = {}) {
  const replies: ShellOpenResultMessage[] = [];
  let opens = 0;
  let waits = 0;
  const dependencies: ShellOpenCommandDependencies = {
    waitForSessionStart: async () => {
      waits++;
      return true;
    },
    registerPending: () => {},
    unregisterPending: () => {},
    consumeCancellation: () => false,
    sessionCanOpen: () => true,
    launchEpoch: () => 0,
    resolveTarget: () => ({ root: "/repo", context: { kind: "native" }, meta }),
    targetError: (target) => target === "pending"
      ? "the session's worktree is still being prepared — try again in a moment"
      : !target ? "unknown session" : "invalid" in target ? target.invalid : null,
    resolveCleanupBoundary: () => ({ cleanupOwnsDescendants: false }),
    resolveAgentTuiLaunch: () => ({ command: "codex", args: [] }),
    open: () => {
      opens++;
      return { pty: true };
    },
    send: (reply) => replies.push(reply),
    errorText: (error) => error instanceof Error ? error.message : String(error),
    ...overrides,
  };
  return {
    dependencies,
    replies,
    get opens() { return opens; },
    get waits() { return waits; },
  };
}

test("ownership wait fences stale TUI guard writes and spawn", async () => {
  for (const change of ["none", "refused", "deleted", "cancelled", "epoch", "target", "role"]) {
    let grant!: () => void;
    let requested!: () => void;
    const waiting = new Promise<void>((resolve) => { requested = resolve; });
    const ownership = new Promise<void>((resolve) => { grant = resolve; });
    let canOpen = true;
    let cancelled = false;
    let epoch = 0;
    let root = "/repo";
    let guards = 0;
    const source = { ...meta, driver: "claude-code", command: "claude", args: [], config: {}, env: {}, status: "idle" } as SessionMeta;
    const state = harness({
      sessionCanOpen: () => canOpen,
      consumeCancellation: () => { const value = cancelled; cancelled = false; return value; },
      launchEpoch: () => epoch,
      resolveTarget: () => ({ root, context: { kind: "native" }, meta: source }),
      resolveAgentTuiLaunch: (target, assertCurrent) => prepareAgentTuiLaunch(target, {
        controlPlaneProtocolVersion: null,
        prepareScratch: async () => "/scratch",
        provision: () => {},
        assertSessionNotDeleted: () => { if (!canOpen) throw new Error("session is being deleted"); },
        assertLaunchCurrent: assertCurrent,
        acquireProviderHome: async () => {
          requested(); await ownership;
          if (change === "refused") throw new Error("lease refused");
        },
        provisionManagedWorktreeGuard: (spec) => { guards++; return { protections: [], args: spec.args, guardActive: false }; },
      }),
    });
    const opening = handleShellOpenCommand(command("agent_tui"), state.dependencies);
    await waiting;
    assert.equal(guards, 0);
    assert.equal(state.opens, 0);
    if (change === "deleted") canOpen = false;
    if (change === "cancelled") cancelled = true;
    if (change === "epoch") epoch++;
    if (change === "target") root = "/replacement";
    if (change === "role") source.orchestrator = { strictProjectIsolation: false, integrationIsolation: false };
    grant(); await opening;
    assert.equal(guards, change === "none" ? 1 : 0, change);
    assert.equal(state.opens, change === "none" ? 1 : 0, change);
    assert.equal(state.replies[0]?.ok, change === "none", change);
  }
});

test("a role conversion or deletion during the final target check opens nothing and reports what happened (#1735)", async () => {
  for (const change of ["role", "delete", "cancel"] as const) {
    let canOpen = true;
    let cancelled = false;
    let resolutions = 0;
    const state = harness({
      sessionCanOpen: () => canOpen,
      consumeCancellation: () => { const value = cancelled; cancelled = false; return value; },
      resolveTarget: async () => {
        const target = { root: "/repo", context: { kind: "native" as const }, meta: { ...meta } };
        if (++resolutions === 2) {
          // `sessionCanOpen` is false for a pending role conversion as well as for a deletion.
          if (change === "cancel") cancelled = true;
          else canOpen = false;
          // The runner resolves no target for a deleted session.
          if (change === "delete") return null;
          if (change === "role") target.meta.roleConversion = { state: "prepared" } as SessionMeta["roleConversion"];
        }
        return target;
      },
    });
    await handleShellOpenCommand(command("agent_tui"), state.dependencies);
    assert.equal(resolutions, 2);
    assert.equal(state.opens, 0, change);
    const reply = state.replies[0]!;
    assert.match(reply.error ?? "opened", change === "role" ? /launch or workspace changed/u
      : change === "delete" ? /being deleted/u : /canceled/u);
  }
});

test("no deletion lands between the final target check and the TUI spawn (#1735)", async () => {
  // Each depth runs the deletion one promise turn later, from before the check to after the spawn.
  const outcomes = new Set<string>();
  for (let depth = 0; depth < 8; depth++) {
    let canOpen = true;
    let resolutions = 0;
    let released = 0;
    let openedAfterDeletion = false;
    const state = harness({
      sessionCanOpen: () => canOpen,
      resolveTarget: () => {
        if (++resolutions === 2) {
          const after = (turns: number) => queueMicrotask(() => { if (turns) after(turns - 1); else canOpen = false; });
          after(depth);
        }
        return Promise.resolve({ root: "/repo", context: { kind: "native" as const }, meta });
      },
      resolveAgentTuiLaunch: () => ({ command: "codex", args: [], releaseAgentControl: async () => { released++; } }),
      open: () => { openedAfterDeletion = !canOpen; return { pty: true }; },
    });
    await handleShellOpenCommand(command("agent_tui"), state.dependencies);
    const opened = state.replies[0]!.ok;
    assert.equal(openedAfterDeletion, false, `depth ${depth}`);
    assert.equal(released, opened ? 0 : 1, `depth ${depth}`);
    outcomes.add(opened ? "opened" : "refused");
  }
  assert.deepEqual([...outcomes].sort(), ["opened", "refused"], "the depths span the spawn");
});

test("ordinary shells bypass the initial-session fence", async () => {
  const state = harness({
    waitForSessionStart: async () => {
      throw new Error("ordinary shell must not wait");
    },
  });
  await handleShellOpenCommand(command("shell"), state.dependencies);
  assert.equal(state.opens, 1);
  assert.equal(state.replies[0]?.ok, true);
});

test("shell open forwards the canonical worktree cleanup boundary at the spawn edge", async () => {
  const legacyMeta = { ...meta, worktreePath: "/worktree", worktrees: undefined };
  let openedWith: { cleanupOwnsDescendants: boolean; cleanupDescendantMarker?: string } | undefined;
  const state = harness({
    resolveTarget: () => ({ root: "/worktree", context: { kind: "native" }, meta: legacyMeta }),
    resolveCleanupBoundary: (sessionId, worktreePath) => {
      assert.equal(sessionId, "session-1");
      assert.equal(worktreePath, "/worktree");
      return { cleanupOwnsDescendants: true, cleanupDescendantMarker: "canonical-legacy-marker" };
    },
    open: (_message, _target, _launch, cleanupBoundary) => {
      openedWith = cleanupBoundary;
      return { pty: true };
    },
  });

  await handleShellOpenCommand(command("shell"), state.dependencies);

  assert.deepEqual(openedWith, {
    cleanupOwnsDescendants: true,
    cleanupDescendantMarker: "canonical-legacy-marker",
  });
  assert.equal(state.replies[0]?.ok, true);
});

test("a cancellation already queued before the start fence prevents Agent TUI spawn", async () => {
  let cancellationChecks = 0;
  const state = harness({
    consumeCancellation: () => ++cancellationChecks === 1,
    waitForSessionStart: async () => {
      throw new Error("a pre-fence cancellation must not wait");
    },
  });
  await handleShellOpenCommand(command("agent_tui", true), state.dependencies);
  assert.equal(state.opens, 0);
  assert.equal(cancellationChecks, 1);
  assert.match(state.replies[0]?.error ?? "", /canceled/);
});

test("Agent TUI deletion is checked before and immediately after the start fence", async () => {
  const before = harness({ sessionCanOpen: () => false });
  await handleShellOpenCommand(command("agent_tui", true), before.dependencies);
  assert.equal(before.waits, 0, "a deleting session never enters its start fence");
  assert.equal(before.opens, 0);
  assert.match(before.replies[0]?.error ?? "", /being deleted/);

  let checks = 0;
  const after = harness({
    sessionCanOpen: () => ++checks === 1,
    resolveTarget: () => {
      throw new Error("post-fence deletion must be rejected before target resolution");
    },
  });
  await handleShellOpenCommand(command("agent_tui", true), after.dependencies);
  assert.equal(after.waits, 1);
  assert.equal(after.opens, 0);
  assert.equal(checks, 2, "deletion is rechecked as soon as the fence settles");
  assert.match(after.replies[0]?.error ?? "", /being deleted/);
});

test("initial Agent TUI waits for materialization and a settled failure prevents spawn", async () => {
  const order: string[] = [];
  const state = harness({
    waitForSessionStart: async () => {
      order.push("wait");
      return false;
    },
    resolveTarget: () => {
      order.push("target");
      return ({ root: "/repo", context: { kind: "native" }, meta });
    },
  });
  await handleShellOpenCommand(command("agent_tui", true), state.dependencies);
  assert.deepEqual(order, ["wait"]);
  assert.equal(state.opens, 0);
  assert.match(state.replies[0]?.error ?? "", /launch failed/);
});

test("manual Agent TUI attachment bypasses even a retained failed start fence", async () => {
  const state = harness({
    waitForSessionStart: async () => {
      throw new Error("manual attachment must not consume the initial-start fence");
    },
  });
  await handleShellOpenCommand(command("agent_tui"), state.dependencies);
  assert.equal(state.opens, 1);
  assert.equal(state.waits, 0);
  assert.equal(state.replies[0]?.ok, true);
});

test("an Agent TUI refused after its launch was prepared settles the launch's reference as no TUI process (#3238)", async () => {
  for (const refusal of ["spawn", "cancel", "replaced"] as const) {
    const settlements: Array<boolean | null> = [];
    let resolutions = 0;
    let cancellationChecks = 0;
    const providerHome = { markUnprovable: () => {}, settle: async (proven: boolean | null) => { settlements.push(proven); } };
    const state = harness({
      resolveAgentTuiLaunch: () => ({ command: "claude", args: [], providerHome }),
      // The third check is the first one after preparation, at the spawn boundary.
      consumeCancellation: () => refusal === "cancel" && ++cancellationChecks === 3,
      resolveTarget: () => {
        resolutions++;
        // The recheck after preparation sees a replaced launch.
        return { root: "/repo", context: { kind: "native" },
          meta: refusal === "replaced" && resolutions > 1 ? { ...meta, command: "other" } : meta };
      },
      open: () => { throw new Error("session already has a running agent TUI"); },
    });
    await handleShellOpenCommand(command("agent_tui"), state.dependencies);
    assert.equal(state.replies[0]?.ok, false, refusal);
    assert.deepEqual(settlements, [null], `${refusal}: settled once, before the refusal was reported`);
  }
});

test("an opened Agent TUI leaves its reference to the opened shell", async () => {
  const settlements: Array<boolean | null> = [];
  const providerHome = { markUnprovable: () => {}, settle: async (proven: boolean | null) => { settlements.push(proven); } };
  const state = harness({ resolveAgentTuiLaunch: () => ({ command: "claude", args: [], providerHome }) });
  await handleShellOpenCommand(command("agent_tui"), state.dependencies);
  assert.equal(state.opens, 1);
  assert.equal(state.replies[0]?.ok, true);
  assert.deepEqual(settlements, [], "the TUI's ended callback settles it, not the open path");
});

test("Agent TUI launch-resolution failures return a failed shell result", async () => {
  const state = harness({
    resolveAgentTuiLaunch: () => { throw new Error("provider HOME lease is unavailable"); },
  });
  await handleShellOpenCommand(command("agent_tui"), state.dependencies);
  assert.equal(state.opens, 0);
  assert.equal(state.replies[0]?.ok, false);
  assert.match(state.replies[0]?.error ?? "", /provider HOME lease is unavailable/);
});

test("missing and pending shell targets fail with distinct messages without spawning", async () => {
  const missing = harness({ resolveTarget: () => null });
  await handleShellOpenCommand(command("shell"), missing.dependencies);
  assert.equal(missing.opens, 0);
  assert.match(missing.replies[0]?.error ?? "", /unknown session/);

  const pending = harness({ resolveTarget: () => "pending" });
  await handleShellOpenCommand(command("shell"), pending.dependencies);
  assert.equal(pending.opens, 0);
  assert.match(pending.replies[0]?.error ?? "", /worktree is still being prepared/);

  // A selected worktree that no longer verifies is neither missing nor pending: the session exists
  // and its root is materialized, but it is not the tree the session recorded.
  const invalid = harness({
    resolveTarget: () => ({ invalid: "the session's worktree could not be verified: it is gone" }),
  });
  await handleShellOpenCommand(command("shell"), invalid.dependencies);
  assert.equal(invalid.opens, 0, "no shell is spawned in an unverified worktree");
  assert.match(invalid.replies[0]?.error ?? "", /could not be verified/);

  const invalidTui = harness({
    resolveTarget: () => ({ invalid: "the session's worktree could not be verified: it is gone" }),
  });
  await handleShellOpenCommand(command("agent_tui"), invalidTui.dependencies);
  assert.equal(invalidTui.opens, 0, "and neither is a Native TUI");
  assert.match(invalidTui.replies[0]?.error ?? "", /could not be verified/);
});

test("a cancellation at the synchronous Agent TUI spawn boundary prevents open", async () => {
  let cancellationChecks = 0;
  const state = harness({
    consumeCancellation: () => ++cancellationChecks === 3,
  });
  await handleShellOpenCommand(command("agent_tui"), state.dependencies);
  assert.equal(cancellationChecks, 3);
  assert.equal(state.opens, 0);
  assert.match(state.replies[0]?.error ?? "", /canceled/);
});

test("a close arriving while Agent TUI waits prevents the delayed spawn", async () => {
  let releaseStart!: (started: boolean) => void;
  const start = new Promise<boolean>((resolve) => { releaseStart = resolve; });
  let cancelled = false;
  const state = harness({
    waitForSessionStart: () => start,
    consumeCancellation: () => {
      if (!cancelled) return false;
      cancelled = false;
      return true;
    },
    resolveTarget: () => {
      throw new Error("post-fence cancellation must be rejected before target resolution");
    },
  });
  const opening = handleShellOpenCommand(command("agent_tui", true), state.dependencies);
  await Promise.resolve();
  cancelled = true;
  releaseStart(true);
  await opening;
  assert.equal(state.opens, 0);
  assert.match(state.replies[0]?.error ?? "", /canceled/);
});

test("a slow Agent TUI start remains cancellable after the unknown-close TTL", async () => {
  const cancellations = new PendingShellOpenCancellations(5);
  let releaseStart!: (started: boolean) => void;
  const start = new Promise<boolean>((resolve) => { releaseStart = resolve; });
  const state = harness({
    waitForSessionStart: () => start,
    registerPending: (shellId) => cancellations.register(shellId),
    unregisterPending: (shellId) => cancellations.unregister(shellId),
    consumeCancellation: (shellId) => cancellations.consume(shellId),
  });
  const opening = handleShellOpenCommand(command("agent_tui", true), state.dependencies);
  await Promise.resolve();
  cancellations.cancel("shell-agent_tui");
  await new Promise((resolve) => setTimeout(resolve, 15));
  releaseStart(true);
  await opening;
  assert.equal(state.opens, 0);
  assert.match(state.replies[0]?.error ?? "", /canceled/);
});

test("delete after the fence settles is rechecked before Agent TUI spawn", async () => {
  let checks = 0;
  const state = harness({
    sessionCanOpen: () => ++checks < 3,
  });
  await handleShellOpenCommand(command("agent_tui", true), state.dependencies);
  assert.equal(state.opens, 0);
  assert.match(state.replies[0]?.error ?? "", /being deleted/);
});

test("asynchronous TUI preparation never outlives cancellation, deletion, replacement, or workspace selection", async () => {
  for (const change of ["cancel", "delete", "epoch", "workspace", "stop", "probe-failure", "none"]) {
    let settle!: () => void;
    const probe = new Promise<void>((resolve) => { settle = resolve; });
    let changed = false;
    const state = harness({
      consumeCancellation: () => changed && change === "cancel",
      sessionCanOpen: () => !(changed && change === "delete"),
      launchEpoch: () => changed && change === "epoch" ? 1 : 0,
      resolveTarget: () => ({
        root: changed && change === "workspace" ? "/different" : "/repo",
        context: meta.context,
        meta: changed && change === "stop" ? { ...meta, status: "stopped" } : meta,
      }),
      resolveAgentTuiLaunch: async () => {
        await probe;
        if (change === "probe-failure") throw new Error("isolation unavailable");
        return { command: "codex", args: [] };
      },
    });
    const opening = handleShellOpenCommand(command("agent_tui"), state.dependencies);
    await Promise.resolve();
    assert.equal(state.opens, 0);
    changed = true;
    settle();
    await opening;
    assert.equal(state.opens, change === "none" ? 1 : 0, change);
    assert.equal(state.replies.length, 1);
    assert.equal(state.replies[0]?.ok, change === "none", change);
  }
});

test("a TUI open its provider-HOME lease refused reports the session's typed refusal (#3338)", async () => {
  const bound = {
    ...meta, driver: "claude-code", providerAccountId: "work", providerAccountLabel: "Work",
  } as SessionMeta;
  for (const code of ["busy", "foreign_owner", "profile_not_granted"] as const) {
    const state = harness({
      resolveTarget: () => ({ root: "/repo", context: { kind: "native" }, meta: bound }),
      resolveAgentTuiLaunch: () => { throw new ProviderHomeLeaseError(code); },
      providerHomeRefusal: (error, target) => providerHomeLaunchRefusal(error, target, 7),
    });
    await handleShellOpenCommand(command("agent_tui"), state.dependencies);
    assert.equal(state.opens, 0);
    assert.deepEqual(state.replies, [{
      type: "shell_open_result", requestId: "request-agent_tui", ok: false,
      error: new ProviderHomeLeaseError(code).message,
      providerHomeRefusal: {
        code, provider: "claude", providerAccountId: "work", providerAccountLabel: "Work", detectedAt: 7,
      },
    }], code);
  }

  // Any other failure, and a peer too old to read the refusal, keep the sentence alone.
  for (const [failure, providerHomeRefusal] of [
    [new Error("isolation unavailable"), providerHomeLaunchRefusal],
    [new ProviderHomeLeaseError("busy"), () => undefined],
  ] as const) {
    const state = harness({
      resolveTarget: () => ({ root: "/repo", context: { kind: "native" }, meta: bound }),
      resolveAgentTuiLaunch: () => { throw failure; },
      providerHomeRefusal,
    });
    await handleShellOpenCommand(command("agent_tui"), state.dependencies);
    assert.deepEqual(state.replies, [{
      type: "shell_open_result", requestId: "request-agent_tui", ok: false, error: failure.message,
    }]);
  }
});
