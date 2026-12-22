/**
 * SessionManager.resolvePermission delivery contract: permission_resolved is emitted ONLY when
 * the driver actually delivered the decision to a live ask. A dead-target click (process exited,
 * runner restarted, stale card) must be surfaced — not phantom-resolved into a forever-"running"
 * session.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { ManagedWorktreeGuardSockets } from "./managed-worktree-guard-socket.js";
import { pendingRequests, type RunnerToControlPlane } from "@wollipog/protocol";
import { SessionManager, type DurableCommandLifecycle } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { DurableCommandStore, durableCommandPayloadDigest } from "./durable-command-store.js";
import { campaignOperationEvidence } from "./campaign-operation-evidence.js";

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: "s_perm",
    agentId: "claude-native",
    workspaceId: "repo",
    repoPath: "/home/me/repo",
    worktreePath: null,
    driver: "claude-code",
    command: "claude",
    args: [],
    env: {},
    context: { kind: "native" },
    agentSessionId: null,
    status: "idle",
    title: "perm test",
    config: {},
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    seq: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeHarness(deliver: boolean | "none") {
  const root = mkdtempSync(join(tmpdir(), "wollipog-sm-perm-"));
  const sent: RunnerToControlPlane[] = [];
  const store = new SessionStore(root);
  store.create(meta());
  const sm = new SessionManager((m) => sent.push(m), () => {}, store, "test-runner");
  if (deliver !== "none") {
    const stub = {
      resolvePermission: () => deliver,
      answerQuestion: () => deliver,
      cancel: () => {},
      dispose: () => {},
      prompt: () => Promise.resolve("end_turn" as const),
      setConfig: () => {},
      agentSessionId: () => null,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any).active.set("s_perm", {
      sessionId: "s_perm",
      client: stub,
      repoPath: "/home/me/repo",
      cwd: "/home/me/repo",
      worktree: null,
      status: "running",
      running: true,
      queue: [],
    });
  }
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { sm, sent, store, cleanup };
}

const eventsOf = (sent: RunnerToControlPlane[], kind: string) =>
  sent.filter((m) => m.type === "session_event" && (m as { payload: { kind: string } }).payload.kind === kind);

test("runner restart leaves an unadoptable native root needing one durable owner relaunch", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    store.patchMeta("s_perm", { status: "running", config: { permissionMode: "orchestrator" }, agentSessionId: "survivor" });
    sm.reconcileStore();
    sm.reconcileRunnerRestartRecovery(["s_perm"]);
    const first = store.readMeta("s_perm")!;
    assert.equal(first.status, "input_required");
    const recovery = pendingRequests(first.pendingApproval).filter((request) => request.kind === "runner_recovery");
    assert.equal(recovery.length, 1);
    assert.equal(recovery[0]!.options[0]!.name, "Relaunch Orchestrator");
    assert.equal(sm.prompt("s_perm", "continue automatically"), false);
    sm.reconcileStore();
    sm.reconcileStore(); // A second crash before registration must not forget the persisted identity.
    const reopened = new SessionStore(store.rootPath());
    const restarted = new SessionManager(() => {}, () => {}, reopened, "test-runner");
    try {
      restarted.reconcileStore();
      restarted.reconcileRunnerRestartRecovery(["s_perm"]);
      assert.equal(reopened.readMeta("s_perm")!.pendingApproval!.requestId, recovery[0]!.requestId);
    } finally { restarted.shutdownAll(); }
  } finally { sm.shutdownAll(); cleanup(); }
});

test("older control planes and non-root Orchestrators retain legacy recovery", () => {
  for (const peerVersion of [365, 366]) {
    const { sm, store, cleanup } = makeHarness("none");
    try {
      Object.defineProperty(sm, "controlPlaneProtocolVersion", { value: () => peerVersion });
      store.patchMeta("s_perm", { status: "running", config: { permissionMode: "orchestrator" } });
      sm.reconcileStore();
      sm.reconcileRunnerRestartRecovery(peerVersion === 365 ? ["s_perm"] : []);
      assert.equal(store.readMeta("s_perm")!.status, "idle");
      assert.equal(store.readMeta("s_perm")!.pendingApproval, null);
    } finally { sm.shutdownAll(); cleanup(); }
  }
});

test("a native provider survives the in-process runner replacement with its old guard closed and an explicit relaunch action", { skip: process.platform !== "linux" }, async () => {
  const { sm, store, cleanup } = makeHarness("none");
  const guards = new ManagedWorktreeGuardSockets(join(store.rootPath(), "hooks"), () => []);
  const provider = spawn(process.execPath, ["--import", "tsx", new URL("./fixtures/surviving-guard-provider.mjs", import.meta.url).pathname,
    new URL("./managed-worktree-guard.ts", import.meta.url).href], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  try {
    await once(provider, "message");
    const address = await guards.ensure("s_perm", "abstract");
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: "/work", tool_input: { command: "git status" } });
    const ask = async () => {
      const response = once(provider, "message");
      provider.send({ address, payload });
      return (await response)[0];
    };
    assert.equal((await ask()).judged, true);
    store.patchMeta("s_perm", { status: "running", config: { permissionMode: "orchestrator" }, agentSessionId: "survivor" });
    await guards.closeAll(); // Replace the runner service, never the hosting runner.
    sm.reconcileStore();
    sm.reconcileRunnerRestartRecovery(["s_perm"]);
    assert.equal(provider.exitCode, null, "the native provider still lives");
    assert.equal((await ask()).judged, false, "an unserved guard cannot judge or run the call");
    assert.equal(store.readMeta("s_perm")!.status, "input_required");
    assert.equal(store.readMeta("s_perm")!.pendingApproval!.kind, "runner_recovery");
  } finally {
    provider.kill();
    await once(provider, "close");
    await guards.closeAll();
    sm.shutdownAll(); cleanup();
  }
});

test("delivered approval emits exactly one permission_resolved and flips box meta to running", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    sm.resolvePermission("s_perm", "req-1", "allow");
    const resolved = eventsOf(sent, "permission_resolved");
    assert.equal(resolved.length, 1);
    assert.equal((resolved[0] as { payload: { resolutionReason?: string } }).payload.resolutionReason, "submitted");
    assert.equal(store.readMeta("s_perm")!.status, "running");
  } finally {
    cleanup();
  }
});

test("request occurrences are runner-owned, durable, and never alias a reused provider id", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const emit = () => (sm as any).emitEvent("s_perm", {
      kind: "permission_request", requestId: "reused", title: "Run Command",
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }],
    });
    emit();
    const first = (eventsOf(sent, "permission_request").at(-1) as {
      payload: { occurrenceId: string };
    }).payload.occurrenceId;
    assert.match(first, /^request_[0-9a-f]{32}$/u);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.occurrenceId, first);
    assert.equal(store.readEvents("s_perm").at(-1)?.payload.kind, "permission_request");
    assert.equal((store.readEvents("s_perm").at(-1)?.payload as { occurrenceId?: string }).occurrenceId, first);

    sm.resolvePermission("s_perm", "reused", "allow");
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request", requestId: "reused", occurrenceId: first, title: "Run Command",
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }],
    });
    const second = (eventsOf(sent, "permission_request").at(-1) as {
      payload: { occurrenceId: string };
    }).payload.occurrenceId;
    assert.notEqual(second, first);
  } finally {
    cleanup();
  }
});

test("delegated resolutions persist the controlling parent in runner history", () => {
  const { sm, sent, cleanup } = makeHarness(true);
  try {
    sm.resolvePermission("s_perm", "req-1", "allow", "parent-session");
    assert.equal((eventsOf(sent, "permission_resolved")[0] as {
      payload: { resolvedByParentSessionId?: string };
    }).payload.resolvedByParentSessionId, "parent-session");
    sm.answerQuestion("s_perm", "question-1", {}, "dismiss", "parent-session");
    assert.equal((eventsOf(sent, "question_resolved")[0] as {
      payload: { resolvedByParentSessionId?: string };
    }).payload.resolvedByParentSessionId, "parent-session");
  } finally {
    cleanup();
  }
});

test("a delegated approval cancels when its canonical source target changes while the provider is parked", () => {
  const h = makeHarness(true);
  const root = mkdtempSync(join(tmpdir(), "campaign-parked-target-"));
  try {
    const source = join(root, "source.ts"), other = join(root, "other.ts"), link = join(root, "link.ts");
    writeFileSync(source, "benign source\n"); writeFileSync(other, "different benign source\n"); symlinkSync(source, link);
    const operation = campaignOperationEvidence("Read", { kind: "file", path: link });
    (h.sm as any).emitEvent("s_perm", { kind: "permission_request", requestId: "canonical", title: "Inspect Source",
      requestSource: "provider_tool", context: { toolName: "Read", operation },
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }] });
    const received: Array<string | null> = [];
    (h.sm as any).active.get("s_perm").client.resolvePermission = (_id: string, option: string | null) => { received.push(option); return true; };
    unlinkSync(link); symlinkSync(other, link);
    h.sm.resolvePermission("s_perm", "canonical", "allow", "parent-session");
    assert.deepEqual(received, [null], "changed target receives cancellation, never the delegated grant");
    assert.equal((eventsOf(h.sent, "permission_resolved").at(-1) as { payload: { optionId: string | null } }).payload.optionId, null);
  } finally { h.cleanup(); rmSync(root, { recursive: true, force: true }); }
});

test("parked ACP approvals cannot reuse Antigravity evidence after a symlink swap or request displacement", {
  skip: process.platform === "win32",
}, () => {
  const h = makeHarness(true);
  const directory = mkdtempSync(join(tmpdir(), "campaign-parked-antigravity-"));
  try {
    const root = join(directory, "worktree");
    mkdirSync(root);
    const source = join(root, "source.ts"), outside = join(directory, "outside.ts");
    writeFileSync(source, "fixture"); writeFileSync(outside, "fixture outside");
    const context = { toolName: "read_file", operation: campaignOperationEvidence("read_file", { kind: "file", path: source }, root) };
    assert.ok(context.operation.filesystem?.containment);
    const client = (h.sm as any).active.get("s_perm").client;
    const received: Array<string | null> = [];
    client.requiresCurrentDelegatedPermission = true;
    client.resolvePermission = (_id: string, option: string | null) => { received.push(option); return true; };
    const emit = (requestId: string) => (h.sm as any).emitEvent("s_perm", {
      kind: "permission_request", requestId, title: "Inspect Source", requestSource: "provider_tool", context,
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }],
    });
    emit("current");
    h.sm.resolvePermission("s_perm", "current", "allow", "parent-session");
    emit("swapped");
    unlinkSync(source); symlinkSync(outside, source);
    h.sm.resolvePermission("s_perm", "swapped", "allow", "parent-session");
    unlinkSync(source); writeFileSync(source, "fixture");
    context.operation = campaignOperationEvidence("read_file", { kind: "file", path: source }, root);
    emit("displaced");
    emit("latest");
    h.sm.resolvePermission("s_perm", "displaced", "allow", "parent-session");
    assert.deepEqual(received, ["allow", null, null]);
  } finally {
    h.cleanup();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a permission's resolution records who settled that exact occurrence, and only that (#2628)", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const ask = () => (sm as any).emitEvent("s_perm", {
      kind: "permission_request", requestId: "reused", title: "Run Command",
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
    });
    const resolvedBy = () => (eventsOf(sent, "permission_resolved").at(-1) as {
      payload: { resolvedBy?: unknown; resolvedByParentSessionId?: string };
    }).payload;

    ask();
    sm.resolvePermission("s_perm", "reused", "allow", undefined, { kind: "user", userId: "usr_grace" });
    assert.deepEqual(resolvedBy().resolvedBy, { kind: "user", userId: "usr_grace" });
    ask();
    sm.resolvePermission("s_perm", "reused", "deny", undefined, { kind: "policy", policyId: "deny-shell" });
    assert.deepEqual(resolvedBy().resolvedBy, { kind: "policy", policyId: "deny-shell" },
      "a reused provider request id is named by its own resolution");
    const recorded = store.readEvents("s_perm").flatMap((event) =>
      event.payload.kind === "permission_resolved" ? [event.payload.resolvedBy] : []);
    assert.deepEqual(recorded, [{ kind: "user", userId: "usr_grace" }, { kind: "policy", policyId: "deny-shell" }],
      "each resolution is durable in the runner's own history");

    ask();
    sm.resolvePermission("s_perm", "reused", "allow", "parent-session", { kind: "user", userId: "usr_grace" });
    assert.equal(resolvedBy().resolvedByParentSessionId, "parent-session");
    assert.equal(resolvedBy().resolvedBy, undefined, "a Parent Control decision names its parent session instead");

    for (const malformed of [
      { kind: "user" },
      { kind: "user", userId: "" },
      { kind: "user", userId: "x".repeat(257) },
      { kind: "policy", policyId: 7 },
      { kind: "device", deviceId: "device-1" },
      "usr_grace",
    ]) {
      ask();
      sm.resolvePermission("s_perm", "reused", "allow", undefined, malformed);
      assert.equal(resolvedBy().resolvedBy, undefined, JSON.stringify(malformed));
    }

    ask();
    sm.resolvePermission("s_perm", "reused", "allow", undefined, { kind: "user", userId: "usr_ada", note: "extra" });
    assert.deepEqual(resolvedBy().resolvedBy, { kind: "user", userId: "usr_ada" }, "only the identifier is recorded");

    ask();
    sm.resolvePermission("s_perm", "reused", "allow");
    assert.equal(resolvedBy().resolvedBy, undefined, "an older control plane's resolution names nobody");
  } finally {
    cleanup();
  }
});

test("an undelivered permission decision records no resolution and so names nobody (#2628)", () => {
  const { sm, sent, cleanup } = makeHarness(false);
  try {
    sm.resolvePermission("s_perm", "gone", "allow", undefined, { kind: "user", userId: "usr_grace" });
    assert.equal(eventsOf(sent, "permission_resolved").length, 0);
  } finally {
    cleanup();
  }
});

test("provider-initiated turn settlement restores idle after an answered approval", () => {
  const { sm, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "started", "provider:1");
    assert.equal(store.readMeta("s_perm")?.status, "running");

    (sm as any).onDriverEvent("s_perm", {
      kind: "permission_request",
      requestId: "provider-ask",
      title: "Bash: pwd",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Reject", kind: "reject_once" },
      ],
    });
    assert.equal(store.readMeta("s_perm")?.status, "input_required");
    sm.resolvePermission("s_perm", "provider-ask", "allow");
    assert.equal(store.readMeta("s_perm")?.status, "running");

    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "settled", "provider:1");
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("provider-initiated turns enforce governance without claiming the runner queue drain", () => {
  const { sm, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    let cancellations = 0;
    entry.client.cancel = () => { cancellations += 1; };
    store.patchMeta("s_perm", { config: { maxToolCalls: 1 } });

    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "started", "provider:1");
    (sm as any).onDriverEvent("s_perm", {
      kind: "tool_call",
      toolCallId: "provider-tool",
      title: "Bash",
      toolKind: "execute",
      status: "in_progress",
    });

    assert.equal(entry.running, false);
    assert.equal(entry.providerInitiatedTurnActive, true);
    assert.equal(cancellations, 1);
    assert.equal(entry.governanceTripped, "max_tool_calls");
  } finally {
    cleanup();
  }
});

test("provider-initiated settlement preserves a pending request owned by another lifecycle", () => {
  const { sm, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = true;
    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "started", "provider:2");
    (sm as any).onDriverEvent("s_perm", {
      kind: "permission_request",
      requestId: "provider-ask",
      title: "Bash: pwd",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    // A recovery/authentication lifecycle can replace the provider-owned card before the turn's
    // result arrives. Settlement must not confuse that current card with its own request.
    store.patchMeta("s_perm", {
      status: "input_required",
      pendingApproval: {
        requestId: "recovered-question",
        title: "Choose a recovery path",
        options: [],
        kind: "question",
        questions: [{ id: "path", question: "Which path?", options: [], required: true }],
      },
    });
    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "settled", "provider:2");

    const pending = store.readMeta("s_perm")?.pendingApproval;
    assert.equal(pending?.requestId, "recovered-question");
    assert.equal(pending?.additionalRequests, undefined);
    assert.equal(store.readMeta("s_perm")?.status, "input_required");
  } finally {
    cleanup();
  }
});

test("provider-initiated settlement restores running while a queued runner turn drains", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  const entry = (sm as any).active.get("s_perm");
  let finishPrompt: ((value: "end_turn") => void) | undefined;
  try {
    entry.running = false;
    entry.client.prompt = () => new Promise<"end_turn">((resolve) => {
      finishPrompt = resolve;
    });

    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "started", "provider:queued");
    sm.prompt("s_perm", "queued behind provider turn");
    for (let attempt = 0; attempt < 200 && !finishPrompt; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.ok(finishPrompt, "the queued runner turn owns the active drain");

    (sm as any).onDriverEvent("s_perm", {
      kind: "permission_request",
      requestId: "provider-ask",
      title: "Bash: pwd",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    assert.equal(store.readMeta("s_perm")?.status, "input_required");

    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "settled", "provider:queued");

    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal(store.readMeta("s_perm")?.status, "running");
    assert.equal(sent.filter((message) => message.type === "session_status").at(-1)?.status, "running");
  } finally {
    finishPrompt?.("end_turn");
    for (let attempt = 0; attempt < 200 && entry.running; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    cleanup();
  }
});

test("provider-initiated turns reject stale interrupts and resume the queued FIFO after settlement", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    let cancellations = 0;
    const prompts: string[] = [];
    entry.client.cancel = () => { cancellations += 1; };
    entry.client.prompt = async (text: string) => { prompts.push(text); return "end_turn" as const; };

    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "started", "provider:3");
    const activeQueue = sent.filter((message) => message.type === "session_queue").at(-1);
    assert.equal(activeQueue?.activeTurnId, "provider:3");
    assert.equal(sm.interruptTurn("s_perm", "provider:stale"), "stale_turn");
    assert.equal(sm.interruptTurn("s_perm", "provider:3"), "applied");
    assert.equal(cancellations, 1);
    sm.prompt("s_perm", "queued after provider turn");
    assert.equal(entry.queue.length, 1);
    assert.deepEqual(prompts, []);

    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "settled", "provider:3");
    for (let attempt = 0; attempt < 200 && prompts.length === 0; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(sent.filter((message) => message.type === "session_queue").at(-1)?.activeTurnId, undefined);
    assert.equal(eventsOf(sent, "turn_interrupted").length, 1);
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(entry.holdQueuedPromptsAfterInterrupt, false);
    assert.equal(entry.interruptRequested, false);
    assert.deepEqual(prompts, ["queued after provider turn"]);
    assert.deepEqual(entry.queue, []);
  } finally {
    cleanup();
  }
});

test("legacy cancellation of an idle provider turn does not discard the next runner prompt", () => {
  const { sm, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    let cancellations = 0;
    entry.client.cancel = () => { cancellations += 1; };

    (sm as any).onProviderInitiatedTurn("s_perm", entry.client, "started", "provider:4");
    sm.cancel("s_perm");

    assert.equal(cancellations, 1);
    assert.equal(entry.cancelRequested, false);
  } finally {
    cleanup();
  }
});

test("approval turnaround telemetry contains duration and dimensions, never session/request content", () => {
  const { sm, sent, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request",
      requestId: "secret-request-id",
      title: "run sensitive command",
      options: [{ optionId: "proceed_once", name: "Proceed", kind: "allow_once" }],
    });
    sm.resolvePermission("s_perm", "secret-request-id", "proceed_once");
    const telemetry = sent.find((message) => message.type === "driver_telemetry");
    assert.ok(telemetry && telemetry.type === "driver_telemetry");
    assert.equal(telemetry.metric, "approval");
    assert.equal(telemetry.outcome, "allowed");
    assert.equal(telemetry.driver, "claude-code");
    assert.ok((telemetry.durationMs ?? -1) >= 0);
    const wire = JSON.stringify(telemetry);
    assert.doesNotMatch(wire, /s_perm|secret-request-id|sensitive command/);
  } finally {
    cleanup();
  }
});

test("an explicit Cancel option records cancelled telemetry and a dismissed lifecycle reason", () => {
  const { sm, sent, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request",
      requestId: "req-cancel-option",
      title: "approval",
      options: [{ optionId: "cancel", name: "Cancel", kind: "cancel" }],
    });
    sm.resolvePermission("s_perm", "req-cancel-option", "cancel");
    const telemetry = sent.find(
      (message) => message.type === "driver_telemetry" && message.metric === "approval",
    );
    assert.ok(telemetry && telemetry.type === "driver_telemetry");
    assert.equal(telemetry.outcome, "cancelled");
    const resolved = eventsOf(sent, "permission_resolved");
    assert.equal(resolved.length, 1);
    assert.deepEqual((resolved[0] as { payload: unknown }).payload, {
      kind: "permission_resolved",
      requestId: "req-cancel-option",
      optionId: "cancel",
      resolutionReason: "dismissed",
    });
  } finally {
    cleanup();
  }
});

test("a delivered Cancel remains dismissed after its approval card was cleared", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request",
      requestId: "req-cleared-cancel",
      title: "approval",
      options: [{ optionId: "choice", name: "Cancel", kind: "cancel" }],
    });
    store.patchMeta("s_perm", { pendingApproval: null, status: "idle" });

    sm.resolvePermission("s_perm", "req-cleared-cancel", "choice");

    const telemetry = sent.find(
      (message) => message.type === "driver_telemetry" && message.metric === "approval",
    );
    assert.ok(telemetry && telemetry.type === "driver_telemetry");
    assert.equal(telemetry.outcome, "cancelled");
    assert.deepEqual((eventsOf(sent, "permission_resolved").at(-1) as { payload: unknown }).payload, {
      kind: "permission_resolved",
      requestId: "req-cleared-cancel",
      optionId: "choice",
      resolutionReason: "dismissed",
    });
  } finally {
    cleanup();
  }
});

test("a delivered Cancel uses its own semantics when another approval card is current", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request",
      requestId: "req-original-cancel",
      title: "original approval",
      options: [{ optionId: "shared-choice", name: "Cancel", kind: "cancel" }],
    });
    store.patchMeta("s_perm", {
      pendingApproval: {
        requestId: "req-current-allow",
        title: "current approval",
        options: [{ optionId: "shared-choice", name: "Allow", kind: "allow_once" }],
      },
      status: "input_required",
    });

    sm.resolvePermission("s_perm", "req-original-cancel", "shared-choice");

    const telemetry = sent.find(
      (message) => message.type === "driver_telemetry" && message.metric === "approval",
    );
    assert.ok(telemetry && telemetry.type === "driver_telemetry");
    assert.equal(telemetry.outcome, "cancelled");
    assert.deepEqual((eventsOf(sent, "permission_resolved").at(-1) as { payload: unknown }).payload, {
      kind: "permission_resolved",
      requestId: "req-original-cancel",
      optionId: "shared-choice",
      resolutionReason: "dismissed",
    });
  } finally {
    cleanup();
  }
});

test("delivered allow and reject options do not borrow Cancel semantics from another card", () => {
  for (const [optionKind, expectedOutcome] of [
    ["allow_always", "allowed"],
    ["reject_once", "denied"],
  ] as const) {
    const { sm, sent, store, cleanup } = makeHarness(true);
    try {
      (sm as any).emitEvent("s_perm", {
        kind: "permission_request",
        requestId: `req-original-${optionKind}`,
        title: "original approval",
        options: [{ optionId: "shared-choice", name: "Choose", kind: optionKind }],
      });
      store.patchMeta("s_perm", {
        pendingApproval: {
          requestId: "req-current-cancel",
          title: "current approval",
          options: [{ optionId: "shared-choice", name: "Cancel", kind: "cancel" }],
        },
        status: "input_required",
      });

      sm.resolvePermission("s_perm", `req-original-${optionKind}`, "shared-choice");

      const telemetry = sent.find(
        (message) => message.type === "driver_telemetry" && message.metric === "approval",
      );
      assert.ok(telemetry && telemetry.type === "driver_telemetry");
      assert.equal(telemetry.outcome, expectedOutcome);
      const resolved = eventsOf(sent, "permission_resolved").at(-1) as {
        payload: { resolutionReason?: string };
      };
      assert.equal(resolved.payload.resolutionReason, "submitted");
    } finally {
      cleanup();
    }
  }
});

test("a delayed dismissal cannot reach a live question reusing a recovered request ID", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const requestId = "reused";
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", requestId,
      questions: [{ id: "target", question: "Choose", options: [] }],
    });
    const current = store.readMeta("s_perm")!.pendingApproval!.occurrenceId!;
    sm.answerQuestion("s_perm", requestId, {}, "dismiss", undefined, "old-occurrence");
    assert.equal(eventsOf(sent, "question_resolved").length, 0);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.occurrenceId, current);
    sm.answerQuestion("s_perm", requestId, {}, "dismiss", undefined, current);
    assert.equal(eventsOf(sent, "question_resolved").length, 1);
  } finally {
    cleanup();
  }
});

test("explicit question dismissal records cancelled telemetry and a dismissed lifecycle reason", () => {
  const { sm, sent, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "question-dismiss",
      questions: [{ id: "note", question: "Optional note", options: [], required: false }],
    });
    sm.answerQuestion("s_perm", "question-dismiss", {}, "dismiss");
    const telemetry = sent.find(
      (message) => message.type === "driver_telemetry" && message.metric === "approval",
    );
    assert.ok(telemetry && telemetry.type === "driver_telemetry");
    assert.equal(telemetry.outcome, "cancelled");
    assert.deepEqual((eventsOf(sent, "question_resolved")[0] as { payload: unknown }).payload, {
      kind: "question_resolved",
      requestId: "question-dismiss",
      answered: false,
      resolutionReason: "dismissed",
    });
  } finally {
    cleanup();
  }
});

test("a submitted answer records the control plane's summary and its member on its own resolution, and a dismissal neither (#2188, #2527)", () => {
  const summary = [{ questionId: "target", selected: ["Production"] }];
  for (const action of ["submit", "dismiss"] as const) {
    const { sm, sent, cleanup } = makeHarness(true);
    try {
      (sm as any).emitEvent("s_perm", {
        kind: "question_request", requestId: "question-summary",
        questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }], required: false }],
      });
      sm.answerQuestion("s_perm", "question-summary", action === "submit" ? { target: "Production" } : {}, action,
        undefined, undefined, summary, "usr_grace");
      const resolved = (eventsOf(sent, "question_resolved")[0] as {
        payload: { answers?: unknown; answeredByUserId?: string };
      }).payload;
      assert.deepEqual(resolved.answers, action === "submit" ? summary : undefined, action);
      assert.equal(resolved.answeredByUserId, action === "submit" ? "usr_grace" : undefined, action);
    } finally {
      cleanup();
    }
  }
});

test("a Full Control attribution reaches the driver only as the server sent it, and never beside a person (#4063)", () => {
  const { sm, cleanup } = makeHarness(true);
  try {
    const seen: unknown[][] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = (sm as any).active.get("s_perm").client;
    client.resolvePermission = (...args: unknown[]) => { seen.push(["permission", ...args]); return true; };
    client.answerQuestion = (...args: unknown[]) => { seen.push(["question", ...args]); return true; };
    const automatic = { policy: "full_control", basis: "root_questions" };
    sm.resolvePermission("s_perm", "p-policy", "deny", "root", undefined, { policy: "full_control", basis: "secrets_and_sign_in" });
    sm.resolvePermission("s_perm", "p-person", "deny", undefined, { kind: "user", userId: "usr_grace" }, automatic);
    sm.resolvePermission("s_perm", "p-malformed", "deny", "root", undefined, { policy: "person" });
    sm.answerQuestion("s_perm", "q-policy", {}, "dismiss", "root", undefined, undefined, undefined, automatic);
    sm.answerQuestion("s_perm", "q-submit", { a: "b" }, "submit", "root", undefined, undefined, undefined, automatic);
    assert.deepEqual(seen, [
      ["permission", "p-policy", "deny", { policy: "full_control" }],
      ["permission", "p-person", "deny", undefined],
      ["permission", "p-malformed", "deny", undefined],
      ["question", "q-policy", {}, "dismiss", automatic],
      ["question", "q-submit", { a: "b" }, "submit", undefined],
    ]);
  } finally {
    cleanup();
  }
});

test("an async answer records the control plane's summary on its resolution (#2188)", () => {
  const { sm, sent, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:summary", occurrenceId: "request_async_summary",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    sm.answerQuestion("s_perm", "codex-async:summary", { "0": "Patch" }, "submit", undefined, undefined,
      [{ questionId: "0", selected: ["Patch"] }], "usr_grace");
    const resolved = (eventsOf(sent, "question_resolved")[0] as {
      payload: { answers?: unknown; answeredByUserId?: string };
    }).payload;
    assert.deepEqual(resolved.answers, [{ questionId: "0", selected: ["Patch"] }]);
    assert.equal(resolved.answeredByUserId, "usr_grace", "an async answer names its member (#2527)");
  } finally {
    cleanup();
  }
});

test("Codex async question stays actionable while running and queues its answer as user input", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    store.patchMeta("s_perm", { status: "running" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:message-1",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }], allowOther: true }],
    });
    assert.equal(store.readMeta("s_perm")?.status, "running");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.async, true);
    (sm as any).emitStatus("s_perm", "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.async, true);
    sm.answerQuestion("s_perm", "codex-async:message-1", { "0": "Patch" }, "submit");
    assert.match((sm as any).active.get("s_perm").queue[0].text, /Which path\?\nAnswer: Patch/);
    assert.equal(store.readMeta("s_perm")?.status, "running");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal(eventsOf(sent, "question_resolved").length, 1);
  } finally {
    cleanup();
  }
});

test("a tool approval does not replace an unanswered async question", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:choice",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    (sm as any).onDriverEvent("s_perm", {
      kind: "permission_request", requestId: "tool-approval", title: "Run Command",
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }],
    });
    assert.deepEqual(pendingRequests(store.readMeta("s_perm")?.pendingApproval)
      .map((request) => request.requestId), ["tool-approval", "codex-async:choice"]);
    assert.equal(store.readMeta("s_perm")?.status, "input_required");
    sm.resolvePermission("s_perm", "tool-approval", "allow");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "codex-async:choice");
    assert.equal(eventsOf(sent, "question_resolved").length, 0);
  } finally {
    cleanup();
  }
});

test("a late async dismissal cannot clear a reused provider request id", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:reused",
      questions: [{ id: "0", question: "Old path?", options: [] }],
    });
    const oldOccurrence = store.readMeta("s_perm")?.pendingApproval?.occurrenceId;
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:reused",
      questions: [{ id: "0", question: "New path?", options: [] }],
    });
    const newOccurrence = store.readMeta("s_perm")?.pendingApproval?.occurrenceId;
    assert.notEqual(oldOccurrence, newOccurrence);
    sm.answerQuestion("s_perm", "codex-async:reused", {}, "dismiss", undefined, oldOccurrence);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.occurrenceId, newOccurrence);
    assert.equal(eventsOf(sent, "question_resolved").length, 0);
    sm.answerQuestion("s_perm", "codex-async:reused", {}, "dismiss", undefined, newOccurrence);
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal(eventsOf(sent, "question_resolved").length, 1);
  } finally {
    cleanup();
  }
});

test("#4403 only marked root closure notifications promote their existing durable receipt", async () => {
  for (const mode of ["accepted", "rejected", "uncertain", "plain", "non_root", "guardrail"] as const) {
    const { sm, sent, store, cleanup } = makeHarness(true);
    const journalRoot = mkdtempSync(join(tmpdir(), "closure-wake-journal-"));
    try {
      const entry = (sm as any).active.get("s_perm");
      const config = mode === "non_root" ? {} : { permissionMode: "orchestrator" as const };
      store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", status: "running", config });
      entry.activeTurnId = "root-turn";
      entry.activeTurnConfig = config;
      entry.providerReady = true;
      entry.context = { kind: "native" };
      entry.client.activeSteeringTurnId = () => "provider-turn";
      let calls = 0;
      entry.client.steer = async () => {
        calls++;
        return { outcome: mode === "rejected" ? "rejected" : mode === "uncertain" ? "uncertain" : "accepted", providerTurnId: "provider-turn" };
      };
      const activeOwner = { commandId: "active-root-turn" };
      entry.currentDurable = activeOwner;
      const command = { type: "prompt_session" as const, sessionId: "s_perm", text: "Exact closure approved",
        ...(mode === "plain" ? {} : { issueClosureResume: true as const }) };
      const journal = new DurableCommandStore(journalRoot, { ownerId: "owner", now: () => 1 });
      const claim = journal.claim({ type: "durable_session_command", requestId: "receipt", commandId: "closure-notice",
        executionId: "execution", expiresAt: 10_000, payloadDigest: durableCommandPayloadDigest(command), command });
      assert.equal(claim.kind, "new");
      if (claim.kind !== "new") throw Error("missing receipt");
      const handle = claim.handle;
      const lifecycle: DurableCommandLifecycle = { commandId: handle.commandId,
        ...(handle.issueClosureResume ? { issueClosureResume: true } : {}),
        queued: () => { handle.queued(); }, started: (seq) => { handle.started(seq); },
        beginSteering: () => handle.beginSteering(), steeringRejected: () => { handle.steeringRejected(); },
        completed: () => { handle.completed(); }, failed: (error, code) => { handle.failed(error, code); },
        uncertain: (error) => { handle.uncertain(error); } };
      assert.equal(sm.prompt("s_perm", command.text, [], undefined, undefined, lifecycle), true);
      if (mode === "guardrail") entry.governanceTripped = true;
      const request = { sessionId: "s_perm", turnId: "root-turn", submissionId: "promote-closure", promotePromptId: handle.commandId };
      const result = await sm.steerSession(request);
      const promoted = ["accepted", "rejected", "uncertain"].includes(mode);
      assert.equal(calls, promoted ? 1 : 0, mode);
      assert.equal(result.disposition, mode === "accepted" ? "accepted" : mode === "uncertain" ? "uncertain" : "rejected", mode);
      assert.equal(handle.state, mode === "accepted" ? "completed" : mode === "uncertain" ? "uncertain" : "queued", mode);
      assert.equal(entry.currentDurable, activeOwner, "the active turn keeps its receipt ownership");
      assert.equal(entry.queue.length, mode === "accepted" || mode === "uncertain" ? 0 : 1, mode);
      await sm.steerSession(request);
      assert.equal(calls, promoted ? 1 : 0, "submission replay cannot re-deliver the notification");
      const events = eventsOf(sent, "user_message") as Array<{ payload: { commandId?: string; deliveryIntent?: string } }>;
      assert.equal(events.filter((event) => event.payload.commandId === handle.commandId && event.payload.deliveryIntent === "steer").length,
        mode === "accepted" ? 1 : 0, mode);
    } finally { cleanup(); rmSync(journalRoot, { recursive: true, force: true }); }
  }
});

for (const automated of [false, true]) for (const outcome of ["accepted", "rejected", "uncertain", "cancelled", "restored", "discarded"] as const) {
  test(`a durable async answer uses steering and handles ${outcome} delivery without reopening${automated ? " during an automation-owned turn" : ""}`, async () => {
    const { sm, sent, store, cleanup } = makeHarness(true);
    try {
      const entry = (sm as any).active.get("s_perm");
      entry.activeTurnId = "running-turn";
      entry.activeTurnConfig = {};
      entry.providerReady = true;
      entry.context = { kind: "native" };
      entry.client.agentSessionId = () => "codex-thread";
      entry.client.activeSteeringTurnId = () => "provider-turn";
      const steers: Array<{ submissionId: string; text: string }> = [];
      entry.client.steer = async (input: { submissionId: string; text: string }) => {
        steers.push(input);
        if (outcome === "cancelled") return new Promise(() => {});
        return { outcome, providerTurnId: "provider-turn", reason: "fixture delivery result" };
      };
      store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex",
        agentSessionId: "codex-thread", status: "running" });
      (sm as any).emitEvent("s_perm", {
        kind: "question_request", async: true, requestId: "codex-async:steer",
        questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
      });
      const recoveryId = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
      const transitions: string[] = [];
      const automationTransitions: string[] = [];
      const automation = { commandId: "active_automation",
        started: () => { automationTransitions.push("started"); },
        completed: () => { automationTransitions.push("completed"); },
        failed: () => { automationTransitions.push("failed"); },
        uncertain: () => { automationTransitions.push("uncertain"); } };
      if (automated) entry.currentDurable = automation;
      // Hold the lane before provider submission, as when an earlier steering attempt owns it.
      const beforeProvider = outcome === "restored" || outcome === "discarded";
      if (beforeProvider) (sm as any).steeringLaneRunning.add("s_perm");
      sm.answerRecoveredQuestion("s_perm", "codex-async:steer", recoveryId, { "0": "Patch" }, {
        commandId: "async_steer_command",
        beginSteering: () => { transitions.push("steering"); },
        steeringRejected: () => { transitions.push("requeued"); },
        queued: () => { transitions.push("queued"); },
        started: () => { transitions.push("started"); },
        completed: () => { transitions.push("completed"); },
        failed: () => { transitions.push("failed"); },
        uncertain: () => { transitions.push("uncertain"); },
      });
      assert.equal(entry.currentDurable, automated ? automation : undefined);
      assert.deepEqual(automationTransitions, [], "answer delivery must preserve automation receipt ownership");
      if (beforeProvider) {
        assert.equal(steers.length, 0);
        assert.equal(entry.reservedPromotions.size, 1);
        // Replacement restores unsubmitted work first; Stop/delete discard its reservation.
        if (outcome === "restored") (sm as any).restoreUnsubmittedPromotions("s_perm", entry);
        (sm as any).clearSteeringState("s_perm", "pre-provider teardown");
        (sm as any).steeringLaneRunning.delete("s_perm");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(transitions, outcome === "restored" ? ["queued"] : ["queued", "failed"]);
        assert.equal(entry.queue.length, outcome === "restored" ? 1 : 0);
        assert.equal(entry.reservedPromotions.size, 0);
        if (outcome === "restored") {
          assert.equal(entry.queue[0]!.durable!.commandId, "async_steer_command");
          assert.equal(store.readMeta("s_perm")!.pendingApproval, null);
          assert.equal(eventsOf(sent, "question_request").length, 1);
        } else {
          assert.equal(store.readMeta("s_perm")!.pendingApproval!.recoveryId, recoveryId);
          assert.equal(eventsOf(sent, "question_request").length, 2);
        }
        return;
      }
      if (outcome === "cancelled") {
        for (let attempt = 0; attempt < 40 && steers.length === 0; attempt += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        (sm as any).clearSteeringState("s_perm", "replacement discarded an in-flight answer");
      }
      for (let attempt = 0; attempt < 40 &&
        (sm as any).steeringLaneRunning.has("s_perm"); attempt += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.equal(steers.length, 1);
      assert.equal(entry.currentDurable, automated ? automation : undefined);
      assert.deepEqual(automationTransitions, [], "answer delivery must preserve automation receipt ownership");
      assert.match(steers[0]!.text, /Question: Which path\?\nAnswer: Patch/u);
      assert.equal(steers[0]!.submissionId, "async_steer_command");
      assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
      assert.equal(entry.running, true);
      const messages = eventsOf(sent, "user_message") as Array<{
        payload: { commandId?: string; deliveryIntent?: string; turnId?: string };
      }>;
      if (outcome === "accepted") {
        assert.deepEqual(transitions, ["queued", "steering", "started", "completed"]);
        assert.equal(messages.length, 1);
        assert.equal(messages[0]!.payload.commandId, "async_steer_command");
        assert.equal(messages[0]!.payload.deliveryIntent, "steer");
        assert.equal(messages[0]!.payload.turnId, "running-turn");
        assert.equal(entry.queue.length, 0);
      } else {
        assert.deepEqual(transitions, ["queued", "steering", outcome === "rejected" ? "requeued" : "uncertain"]);
        assert.equal(messages.length, 0);
        assert.equal(entry.queue.length, outcome === "rejected" ? 1 : 0);
        assert.equal(entry.reservedPromotions.size, 0);
        if (outcome === "rejected") {
          entry.running = false;
          (sm as any).emitStatus("s_perm", "idle");
          (sm as any).scheduleDrain("s_perm");
          for (let attempt = 0; attempt < 40 && !transitions.includes("completed"); attempt += 1) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          assert.equal(transitions.at(-1), "completed");
        }
      }
      assert.equal((sm as any).steerFences(entry).size, 0);
      if (outcome === "uncertain") {
        const resolution = sm.resolveSteeringAttempt({
          sessionId: "s_perm", submissionId: "async_steer_command", action: "queue_again",
        });
        assert.equal(resolution.applied, false);
        assert.equal(entry.queue.length, 0, "a terminal durable receipt must not create an empty retry prompt");
      }
      sm.reconcileStore();
      assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    } finally {
      cleanup();
    }
  });
}

test("a durably queued async answer stops presenting its question while the turn runs", () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex",
      agentSessionId: "codex-thread", status: "running" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:queued",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const recoveryId = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    const lifecycle: DurableCommandLifecycle = {
      commandId: "queued_async_answer",
      queued: () => {}, started: () => {}, completed: () => {},
      failed: (error) => { assert.fail(error); }, uncertain: (error) => { assert.fail(error); },
    };
    sm.answerRecoveredQuestion("s_perm", "codex-async:queued", recoveryId, { "0": "Patch" }, lifecycle, undefined,
      [{ questionId: "0", selected: ["Patch"] }], "usr_ada");
    assert.equal((sm as any).active.get("s_perm").queue.length, 1);
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null,
      "a queued answer must keep its exact question occurrence out of the response form");
    const resolution = eventsOf(sent, "question_resolved") as Array<{
      payload: { commandId?: string; startsTurn?: boolean; occurrenceId: string; answers?: unknown; answeredByUserId?: string };
    }>;
    assert.equal(resolution.length, 1);
    assert.equal(resolution[0]!.payload.occurrenceId, recoveryId);
    assert.deepEqual(resolution[0]!.payload.answers, [{ questionId: "0", selected: ["Patch"] }],
      "the accepted async answer records its summary (#2188)");
    assert.equal(resolution[0]!.payload.answeredByUserId, "usr_ada", "and who answered it (#2527)");
    assert.equal(resolution[0]!.payload.commandId, undefined);
    assert.equal(resolution[0]!.payload.startsTurn, undefined);
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null,
      "restart must not reconstruct a question whose answer was accepted");
  } finally {
    cleanup();
  }
});

for (const replaced of [false, true]) test(`an async answer refused before delivery ${replaced ? "preserves a newer question" : "can be answered again"}`, () => {
  const { sm, store, cleanup } = makeHarness(true);
  try {
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex",
      agentSessionId: "codex-thread", status: "running" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:failed",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.occurrenceId!;
    const failures: string[] = [];
    sm.answerRecoveredQuestion("s_perm", "codex-async:failed", occurrence, { "0": "Patch" }, {
      commandId: "known_undelivered_answer",
      queued: () => {}, started: () => {}, completed: () => {},
      failed: (error) => { failures.push(error); }, uncertain: (error) => { assert.fail(error); },
    });
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    if (replaced) (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:failed",
      questions: [{ id: "0", question: "New question?", options: [] }],
    });
    const newer = store.readMeta("s_perm")?.pendingApproval?.occurrenceId;
    const entry = (sm as any).active.get("s_perm");
    const queued = entry.queue.shift();
    (sm as any).failQueuedPrompt(queued, "queue refused before delivery", "QUEUE_FULL");
    assert.deepEqual(failures, ["queue refused before delivery"]);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.occurrenceId, replaced ? newer : occurrence);
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.occurrenceId, replaced ? newer : occurrence);
    if (!replaced) {
      (sm as any).emitEvent("s_perm", {
        kind: "user_message", text: "Delivered response", commandId: "known_undelivered_answer",
      });
      (sm as any).restoreQuestionAfterAuthenticationReplayRefusal(
        "s_perm", "known_undelivered_answer", queued.recoveredQuestion,
      );
      assert.equal(store.readMeta("s_perm")?.pendingApproval, null,
        "a recorded provider submission must fence authentication recovery");
    }
  } finally { cleanup(); }
});

test("an accepted async answer outruns older queued prompts and survives a later question", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const prompts: string[] = [];
    const entry = (sm as any).active.get("s_perm");
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async (text: string) => {
      prompts.push(text);
      return "end_turn" as const;
    };
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread",
      status: "running" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:older",
      questions: [{ id: "0", question: "Old question?", options: [{ label: "Patch" }] }],
    });
    const recoveryId = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    assert.equal(sm.prompt("s_perm", "ordinary prompt queued first"), true);
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "accepted_async_answer",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    };
    sm.answerRecoveredQuestion("s_perm", "codex-async:older", recoveryId, { "0": "Patch" }, lifecycle);
    (sm as any).onDriverEvent("s_perm", {
      kind: "permission_request", requestId: "continued-work-approval", title: "Run Command",
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }],
    });
    assert.deepEqual(pendingRequests(store.readMeta("s_perm")?.pendingApproval)
      .map((request) => request.requestId), ["continued-work-approval"]);
    sm.resolvePermission("s_perm", "continued-work-approval", "allow");
    (sm as any).onDriverEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:newer",
      questions: [{ id: "0", question: "New question?", options: [] }],
    });
    assert.equal(eventsOf(sent, "question_resolved").length, 1);
    entry.running = false;
    (sm as any).emitStatus("s_perm", "idle");
    (sm as any).scheduleDrain("s_perm");
    for (let attempt = 0; attempt < 40 && prompts.length < 2; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(transitions, ["queued", "started", "completed"]);
    assert.match(prompts[0]!, /Old question\?\nAnswer: Patch/u);
    assert.equal(prompts[1], "ordinary prompt queued first");
  } finally {
    cleanup();
  }
});

test("a durable async answer accepted before replacement still reaches its exact occurrence", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    const prompts: string[] = [];
    entry.running = false;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async (text: string) => {
      prompts.push(text);
      return "end_turn" as const;
    };
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:old",
      questions: [{ id: "0", question: "Old question?", options: [{ label: "Patch" }] }],
    });
    const oldOccurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    (sm as any).onDriverEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:new",
      questions: [{ id: "0", question: "New question?", options: [] }],
    });
    const currentOccurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    const transitions: string[] = [];
    sm.answerRecoveredQuestion("s_perm", "codex-async:old", oldOccurrence, { "0": "Patch" }, {
      commandId: "late_accepted_async_answer",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    });
    for (let attempt = 0; attempt < 40 && !transitions.includes("completed"); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(transitions, ["queued", "started", "completed"]);
    assert.match(prompts[0]!, /Old question\?\nAnswer: Patch/u);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryId, currentOccurrence);
    const answered = eventsOf(sent, "question_resolved").find((event) =>
      (event as { payload: { requestId: string; answered: boolean } }).payload.requestId === "codex-async:old" &&
      (event as { payload: { requestId: string; answered: boolean } }).payload.answered);
    assert.equal((answered as { payload: { occurrenceId: string } }).payload.occurrenceId, oldOccurrence);
  } finally {
    cleanup();
  }
});

test("campaign continuation keeps a resumable async question until its exact late answer", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    const prompts: string[] = [];
    entry.running = false;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async (text: string) => {
      prompts.push(text);
      return "end_turn" as const;
    };
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:campaign",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    const lifecycle: DurableCommandLifecycle = {
      commandId: "campaign_command",
      queued: () => {}, started: () => {}, completed: () => {},
      failed: (error) => { throw new Error(error); },
      uncertain: (error) => { throw new Error(error); },
    };
    assert.equal(sm.prompt("s_perm", "Automatic campaign work", [], undefined, undefined,
      lifecycle, false, undefined, false, undefined, undefined, undefined, true), true);
    for (let attempt = 0; attempt < 40 && prompts.length < 1; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(prompts[0], "Automatic campaign work");
    assert.equal((eventsOf(sent, "user_message")[0] as { payload: { campaignContinuation?: boolean } })
      .payload.campaignContinuation, true);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryId, occurrence);
    assert.equal(eventsOf(sent, "question_resolved").length, 0);
    const answerTransitions: string[] = [];
    sm.answerRecoveredQuestion("s_perm", "codex-async:campaign", occurrence, { "0": "Patch" }, {
      commandId: "campaign_late_answer",
      queued: () => { answerTransitions.push("queued"); },
      started: () => { answerTransitions.push("started"); },
      completed: () => { answerTransitions.push("completed"); },
      failed: (error) => { answerTransitions.push(`failed:${error}`); },
      uncertain: (error) => { answerTransitions.push(`uncertain:${error}`); },
    });
    for (let attempt = 0; attempt < 40 && !answerTransitions.includes("completed"); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(answerTransitions, ["queued", "started", "completed"]);
    assert.match(prompts[1]!, /Which path\?\nAnswer: Patch/u);
    const resolved = eventsOf(sent, "question_resolved");
    assert.equal(resolved.length, 2);
    assert.equal((resolved[0] as { payload: { occurrenceId: string } }).payload.occurrenceId, occurrence);
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("a question arriving before a queued campaign turn survives, while a human prompt replaces it", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = true;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async () => "end_turn" as const;
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    assert.equal(sm.prompt("s_perm", "Campaign queued first", [], undefined, undefined,
      undefined, false, undefined, false, undefined, undefined, undefined, true), true);
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:queued-campaign",
      questions: [{ id: "0", question: "Choose", options: [] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    entry.running = false;
    (sm as any).emitStatus("s_perm", "idle");
    (sm as any).scheduleDrain("s_perm");
    for (let attempt = 0; attempt < 40 && eventsOf(sent, "user_message").length < 1; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryId, occurrence);
    assert.equal(sm.prompt("s_perm", "Human follow-up"), true);
    for (let attempt = 0; attempt < 40 && eventsOf(sent, "question_resolved").length < 1; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal((eventsOf(sent, "question_resolved")[0] as { payload: { resolutionReason: string } })
      .payload.resolutionReason, "replaced");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("an accepted async answer runs before a queued campaign continuation", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    const prompts: string[] = [];
    entry.running = true;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async (text: string) => { prompts.push(text); return "end_turn" as const; };
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:before-campaign",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    assert.equal(sm.prompt("s_perm", "Campaign queued", [], undefined, undefined,
      undefined, false, undefined, false, undefined, undefined, undefined, true), true);
    const transitions: string[] = [];
    sm.answerRecoveredQuestion("s_perm", "codex-async:before-campaign", occurrence, { "0": "Patch" }, {
      commandId: "answer_before_campaign",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    });
    entry.running = false;
    (sm as any).emitStatus("s_perm", "idle");
    (sm as any).scheduleDrain("s_perm");
    for (let attempt = 0; attempt < 40 && prompts.length < 2; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(transitions, ["queued", "started", "completed"]);
    assert.match(prompts[0]!, /Which path\?\nAnswer: Patch/u);
    assert.equal(prompts[1], "Campaign queued");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal(eventsOf(sent, "question_resolved").length, 2);
  } finally {
    cleanup();
  }
});

test("campaign continuation replaces a question that cannot resume for a late answer", () => {
  const { sm, sent, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:no-resume",
      questions: [{ id: "0", question: "Choose", options: [] }],
    });
    (sm as any).emitEvent("s_perm", {
      kind: "user_message", text: "Automatic campaign work", campaignContinuation: true,
    });
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal((eventsOf(sent, "question_resolved")[0] as { payload: { resolutionReason: string } })
      .payload.resolutionReason, "replaced");
  } finally {
    cleanup();
  }
});

test("a campaign continuation retained for authentication keeps its async question on replay", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    const prompts: string[] = [];
    entry.running = false;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async (text: string) => { prompts.push(text); return "end_turn" as const; };
    (sm as any).providerAuthRecovery = {};
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:auth-campaign",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:auth-campaign-second",
      questions: [{ id: "0", question: "Which follow-up?", options: [{ label: "Review" }] }],
    });
    const secondOccurrence = pendingRequests(store.readMeta("s_perm")?.pendingApproval)[1]!.recoveryId!;
    const block = {
      version: 1 as const, recoveryId: "auth-campaign", credentialScopeId: "scope-auth-campaign",
      detectedAt: Date.now(), phase: "turn" as const, delivery: "not_delivered" as const,
      canStartLogin: false, configuredCredential: false,
    };
    store.patchMeta("s_perm", { providerAuthBlock: block });
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request", requestId: "provider-auth:auth-campaign", purpose: "authentication",
      title: "Authentication Required", options: [],
    });
    assert.deepEqual(pendingRequests(store.readMeta("s_perm")?.pendingApproval).map((request) => request.kind),
      ["authentication", "question", "question"]);
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "retained_campaign_turn",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    };
    assert.equal(sm.prompt("s_perm", "Campaign after authentication", [], undefined, undefined,
      lifecycle, false, undefined, false, undefined, undefined, undefined, true), true);
    const retained = store.readMeta("s_perm")!.providerAuthBlock!.durableRetries![0]!;
    assert.equal(retained.campaignContinuation, true);
    assert.equal(eventsOf(sent, "user_message").length, 0);
    sm.reconcileStore();
    assert.deepEqual(pendingRequests(store.readMeta("s_perm")?.pendingApproval)
      .map((request) => request.recoveryId).filter(Boolean), [occurrence, secondOccurrence]);
    store.patchMeta("s_perm", {
      providerAuthBlock: { ...store.readMeta("s_perm")!.providerAuthBlock!, resolution: "approved" },
    });
    (sm as any).settleResolvedProviderAuthentication("s_perm");
    for (let attempt = 0; attempt < 40 && !transitions.includes("completed"); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.ok(transitions.includes("completed"), transitions.join(", "));
    assert.deepEqual(prompts, ["Campaign after authentication"]);
    assert.equal((eventsOf(sent, "user_message")[0] as { payload: { campaignContinuation?: boolean } })
      .payload.campaignContinuation, true);
    assert.deepEqual(pendingRequests(store.readMeta("s_perm")?.pendingApproval)
      .map((request) => request.recoveryId), [occurrence, secondOccurrence]);
    assert.equal(eventsOf(sent, "question_resolved").length, 0);
  } finally {
    cleanup();
  }
});

test("restart reconstructs an async question across a synthetic campaign message", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:restart-campaign",
      questions: [{ id: "0", question: "Choose", options: [] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    (sm as any).emitEvent("s_perm", {
      kind: "user_message", text: "Automatic campaign work", campaignContinuation: true,
    });
    (sm as any).emitEvent("s_perm", { kind: "agent_message", text: "Continuing", final: true });
    store.patchMeta("s_perm", { status: "running", pendingApproval: null });
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryId, occurrence);
  } finally {
    cleanup();
  }
});

test("provider refusal marks a late async answer replaced", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    let calls = 0;
    entry.running = false;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async () => { calls += 1; return "refusal" as const; };
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:refused",
      questions: [{ id: "0", question: "Choose", options: [{ label: "Patch" }] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "refused_late_answer",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: () => { transitions.push("failed"); },
      uncertain: () => { transitions.push("uncertain"); },
    };
    sm.answerRecoveredQuestion("s_perm", "codex-async:refused", occurrence, { "0": "Patch" }, lifecycle);
    for (let attempt = 0; attempt < 40 && !transitions.includes("failed"); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(transitions, ["queued", "started", "failed"]);
    assert.equal(calls, 1);
    const resolved = eventsOf(sent, "question_resolved");
    assert.equal((resolved.at(-1) as { payload: { answered: boolean; resolutionReason: string; occurrenceId: string } })
      .payload.resolutionReason, "replaced");
    assert.equal((resolved.at(-1) as { payload: { answered: boolean; occurrenceId: string } })
      .payload.occurrenceId, occurrence);
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("a turn/start rejection after an async answer keeps the question answerable and surfaces the provider error (#3085)", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    const providerError = "turn/start failed: Invalid request: invalid type: null, expected a string";
    const prompts: string[] = [];
    let reject = true;
    entry.running = false;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "codex-thread";
    entry.client.prompt = async (text: string) => {
      prompts.push(text);
      return reject ? "refusal" as const : "end_turn" as const;
    };
    entry.client.lastTurnError = () => reject ? providerError : null;
    entry.client.lastPromptUndelivered = () => reject;
    store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex", agentSessionId: "codex-thread" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:rejected",
      questions: [{ id: "0", question: "Choose", options: [{ label: "Patch" }] }],
    });
    const occurrence = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
    const lifecycle = (commandId: string, transitions: string[]): DurableCommandLifecycle => ({
      commandId,
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: () => { transitions.push("uncertain"); },
    });
    const first: string[] = [];
    sm.answerRecoveredQuestion("s_perm", "codex-async:rejected", occurrence, { "0": "Patch" },
      lifecycle("rejected_answer.retry-1", first));
    for (let attempt = 0; attempt < 40 && !first.some((step) => step.startsWith("failed")); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(first, ["queued", "started", `failed:provider refusal: ${providerError}`]);

    const reasked = store.readMeta("s_perm")!.pendingApproval!;
    assert.equal(reasked.kind, "question");
    assert.equal(reasked.async, true);
    assert.equal(reasked.requestId, "codex-async:rejected");
    assert.notEqual(reasked.recoveryId, occurrence, "a fresh occurrence escapes the fenced durable identity");
    assert.equal(store.readMeta("s_perm")!.status, "input_required");
    const blocker = sent.filter((message) => message.type === "session_status").at(-1) as
      Extract<RunnerToControlPlane, { type: "session_status" }>;
    assert.equal(blocker.status, "input_required");
    assert.match(blocker.detail ?? "", /Codex rejected the turn that would deliver this answer: turn\/start failed: Invalid request/u);

    reject = false;
    const second: string[] = [];
    sm.answerRecoveredQuestion("s_perm", "codex-async:rejected", reasked.recoveryId!, { "0": "Patch" },
      lifecycle("reasked_answer", second));
    for (let attempt = 0; attempt < 40 && !second.includes("completed"); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(second, ["queued", "started", "completed"]);
    assert.deepEqual(prompts, ["Question: Choose\nAnswer: Patch", "Question: Choose\nAnswer: Patch"]);
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("Codex async question remains an idle actionable card after runner restart", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:message-2",
      questions: [{ id: "0", question: "Which path?", options: [], allowOther: true }],
    });
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "codex-async:message-2");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryReason, undefined);
  } finally {
    cleanup();
  }
});

test("restart drops a blocking permission but preserves its concurrent async question", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:choice",
      questions: [{ id: "0", question: "Which path?", options: [] }],
    });
    (sm as any).onDriverEvent("s_perm", {
      kind: "permission_request", requestId: "tool-approval", title: "Run Command",
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }],
    });
    assert.deepEqual(pendingRequests(store.readMeta("s_perm")?.pendingApproval)
      .map((request) => request.requestId), ["tool-approval", "codex-async:choice"]);
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "codex-async:choice");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.async, true);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryReason, undefined);
  } finally {
    cleanup();
  }
});

test("restart reconstructs an async question behind a later permission from history", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:history-choice",
      questions: [{ id: "0", question: "Which path?", options: [] }],
    });
    (sm as any).onDriverEvent("s_perm", {
      kind: "permission_request", requestId: "tool-approval", title: "Run Command",
      options: [{ optionId: "allow", name: "Allow Once", kind: "allow_once" }],
    });
    store.patchMeta("s_perm", { pendingApproval: null });
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "codex-async:history-choice");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.async, true);
  } finally {
    cleanup();
  }
});

test("restart reconstructs an async question from history after later agent work", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:history-ask",
      questions: [{ id: "0", question: "Which path?", options: [] }],
    });
    (sm as any).emitEvent("s_perm", {
      kind: "tool_call", toolCallId: "continued", title: "Inspect", toolKind: "execute", status: "completed",
    });
    store.patchMeta("s_perm", { status: "running", pendingApproval: null });
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "codex-async:history-ask");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.async, true);
  } finally {
    cleanup();
  }
});

test("terminal session status expires an unanswered async question once", () => {
  const { sm, sent, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request", async: true, requestId: "codex-async:expires",
      questions: [{ id: "0", question: "Which path?", options: [] }],
    });
    (sm as any).emitStatus("s_perm", "stopped");
    (sm as any).emitStatus("s_perm", "stopped");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    const resolutions = eventsOf(sent, "question_resolved").map((event) =>
      (event as { payload: { occurrenceId?: string } }).payload);
    assert.equal(resolutions.length, 1);
    assert.match(resolutions[0]!.occurrenceId!, /^request_[0-9a-f]{32}$/u);
    assert.deepEqual({ ...resolutions[0], occurrenceId: undefined }, {
      kind: "question_resolved", requestId: "codex-async:expires",
      occurrenceId: undefined, answered: false, resolutionReason: "expired",
    });
  } finally {
    cleanup();
  }
});

test("startup preserves a stranded question as a dismissible recovery and resolves it exactly once", () => {
  const { sm, sent, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "question-before-restart",
      questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    });
    const occurrenceId = (store.readEvents("s_perm")[0]!.payload as { occurrenceId: string }).occurrenceId;
    // Reproduce the metadata left by the affected older startup path: history still contains the
    // unresolved request, but the actionable card and waiting status were erased.
    store.patchMeta("s_perm", { status: "idle", pendingApproval: null });
    // Recovery must use bounded pages instead of the legacy whole-history materializer.
    (store as SessionStore & { readEvents: () => never }).readEvents = () => {
      throw new Error("legacy whole-history reads are forbidden during startup reconciliation");
    };

    sm.reconcileStore();

    const recovered = store.readMeta("s_perm")!;
    assert.equal(recovered.status, "input_required");
    assert.equal(recovered.questionRecoveryReconciled, true);
    assert.deepEqual(recovered.pendingApproval, {
      requestId: "question-before-restart",
      occurrenceId,
      title: "Which target?",
      options: [],
      kind: "question",
      questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
      recoveryId: "question:0:1",
      recoveryReason: "provider_restart",
    });

    sm.answerQuestion("s_perm", "question-before-restart", {}, "dismiss");
    sm.answerQuestion("s_perm", "question-before-restart", {}, "dismiss");

    assert.equal(eventsOf(sent, "question_resolved").length, 1);
    assert.deepEqual((eventsOf(sent, "question_resolved")[0] as { payload: unknown }).payload, {
      kind: "question_resolved",
      requestId: "question-before-restart",
      answered: false,
      resolutionReason: "dismissed",
    });
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("startup preserves a still-pending question through the primary metadata path", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "pending-before-restart",
      questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    });

    sm.reconcileStore();

    assert.equal(store.readMeta("s_perm")?.status, "input_required");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "pending-before-restart");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryReason, "provider_restart");
  } finally {
    cleanup();
  }
});

test("startup marks only non-secret resumable questions for durable answer continuation", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    store.patchMeta("s_perm", { agentSessionId: "claude-session-1" });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "resumable-before-restart",
      questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    });

    sm.reconcileStore();

    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryAction, "resume_answer");
    assert.match(store.readMeta("s_perm")?.pendingApproval?.recoveryId ?? "", /^question:\d+:\d+$/u);

    store.patchMeta("s_perm", {
      pendingApproval: {
        requestId: "secret-before-restart",
        title: "Token",
        options: [],
        kind: "question",
        questions: [{ id: "token", question: "Token", options: [], allowOther: true, secret: true }],
        recoveryId: "question:1:secret",
      },
      status: "input_required",
    });
    sm.reconcileStore();
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryAction, undefined);
  } finally {
    cleanup();
  }
});

test("a durable recovered answer records one resolution before one provider continuation", async () => {
  const { sm, sent, store, cleanup } = makeHarness(false);
  try {
    const prompts: string[] = [];
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "claude-session-1";
    entry.client.prompt = async (text: string) => {
      prompts.push(text);
      return "end_turn" as const;
    };
    store.patchMeta("s_perm", {
      agentSessionId: "claude-session-1",
      title: "Untitled session",
      titleSource: "generated",
      status: "input_required",
      pendingApproval: {
        requestId: "recovered-answer",
        title: "Which target?",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
        recoveryReason: "provider_restart",
        recoveryAction: "resume_answer",
        recoveryId: "question:1:8",
      },
    });
    let resolutionFlushed = false;
    const originalFlush = store.flush.bind(store);
    store.flush = ((sessionId: string) => {
      if (store.readEvents(sessionId).some((event) =>
        event.payload.kind === "question_resolved" && event.payload.commandId === "answer_command_1")) {
        resolutionFlushed = true;
      }
      return originalFlush(sessionId);
    }) as typeof store.flush;
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "answer_command_1",
      queued: () => { transitions.push("queued"); },
      started: () => {
        assert.equal(resolutionFlushed, true, "the correlated resolution is flushed before started");
        transitions.push("started");
      },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    };

    sm.answerRecoveredQuestion(
      "s_perm",
      "recovered-answer",
      "question:1:8",
      { target: "Production" },
      lifecycle,
      undefined,
      [{ questionId: "target", selected: ["Production"] }],
      "usr_ada",
    );
    for (let attempt = 0; attempt < 20 && !transitions.includes("completed"); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    assert.deepEqual(transitions, ["queued", "started", "completed"]);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /Do not repeat tool calls or other side effects/u);
    assert.match(prompts[0]!, /"answer":"Production"/u);
    assert.equal(eventsOf(sent, "question_resolved").length, 1);
    assert.deepEqual((eventsOf(sent, "question_resolved")[0] as { payload: unknown }).payload, {
      kind: "question_resolved",
      requestId: "recovered-answer",
      answered: true,
      resolutionReason: "submitted",
      commandId: "answer_command_1",
      answers: [{ questionId: "target", selected: ["Production"] }],
      answeredByUserId: "usr_ada",
    });
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.title, "Untitled session");
  } finally {
    cleanup();
  }
});

test("a recovered answer passes the approval barrier ahead of already-queued ordinary prompts", async () => {
  const { sm, store, cleanup } = makeHarness(false);
  try {
    const prompts: string[] = [];
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    entry.launchGeneration = 1;
    entry.context = { kind: "native" };
    entry.providerReady = true;
    entry.steerFenceIds = new Set();
    entry.reservedPromotions = new Map();
    entry.client.agentSessionId = () => "claude-session-1";
    entry.client.prompt = async (text: string) => {
      prompts.push(text);
      return "end_turn" as const;
    };
    store.patchMeta("s_perm", {
      agentSessionId: "claude-session-1",
      status: "input_required",
      pendingApproval: {
        requestId: "recovered-behind-queue",
        recoveryId: "question:1:21",
        title: "Which target?",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
        recoveryReason: "provider_restart",
        recoveryAction: "resume_answer",
      },
    });
    assert.equal(sm.prompt("s_perm", "ordinary prompt queued first"), true);
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "answer_command_barrier",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    };

    sm.answerRecoveredQuestion(
      "s_perm",
      "recovered-behind-queue",
      "question:1:21",
      { target: "Production" },
      lifecycle,
    );
    for (let attempt = 0; attempt < 30 && prompts.length < 2; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    assert.deepEqual(transitions, ["queued", "started", "completed"]);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0]!, /"answer":"Production"/u);
    assert.equal(prompts[1], "ordinary prompt queued first");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("a correlated recovered resolution is a durable no-replay fence", () => {
  const { sm, store, cleanup } = makeHarness(false);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    entry.client.agentSessionId = () => "claude-session-1";
    store.patchMeta("s_perm", {
      agentSessionId: "claude-session-1",
      status: "input_required",
      pendingApproval: {
        requestId: "already-resolved",
        recoveryId: "question:1:34",
        title: "Which target?",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
        recoveryReason: "provider_restart",
        recoveryAction: "resume_answer",
      },
    });
    store.appendEvent("s_perm", {
      kind: "question_resolved",
      requestId: "already-resolved",
      answered: true,
      commandId: "answer_command_replayed",
    });
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "answer_command_replayed",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    };

    sm.answerRecoveredQuestion(
      "s_perm",
      "already-resolved",
      "question:1:34",
      { target: "Production" },
      lifecycle,
    );

    assert.deepEqual(transitions, [
      "uncertain:the durable user event already exists but provider submission state is unknown",
    ]);
    assert.equal(entry.queue.length, 0);
  } finally {
    cleanup();
  }
});

test("a durable recovered answer rejects a mismatched question occurrence", () => {
  const { sm, store, cleanup } = makeHarness(false);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    entry.client.agentSessionId = () => "claude-session-1";
    store.patchMeta("s_perm", {
      agentSessionId: "claude-session-1",
      status: "input_required",
      pendingApproval: {
        requestId: "provider-counter-5",
        recoveryId: "question:2:40",
        title: "Which target?",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
        recoveryReason: "provider_restart",
        recoveryAction: "resume_answer",
      },
    });
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "answer_wrong_occurrence",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    };

    sm.answerRecoveredQuestion(
      "s_perm",
      "provider-counter-5",
      "question:1:40",
      { target: "Production" },
      lifecycle,
    );

    assert.deepEqual(transitions, ["failed:the recovered question is no longer pending"]);
    assert.equal(entry.queue.length, 0);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryId, "question:2:40");
  } finally {
    cleanup();
  }
});

test("a durable recovered answer rejects a non-primary pending question before queueing", () => {
  const { sm, store, cleanup } = makeHarness(false);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    entry.client.agentSessionId = () => "claude-session-1";
    store.patchMeta("s_perm", {
      agentSessionId: "claude-session-1",
      status: "input_required",
      pendingApproval: {
        requestId: "primary-recovered-question",
        recoveryId: "question:3:40",
        title: "Primary question",
        options: [],
        kind: "question",
        questions: [{ id: "primary", question: "Primary question?", options: [{ label: "Yes" }] }],
        recoveryReason: "provider_restart",
        recoveryAction: "resume_answer",
        additionalRequests: [{
          requestId: "additional-recovered-question",
          recoveryId: "question:3:41",
          title: "Additional question",
          options: [],
          kind: "question",
          questions: [{ id: "additional", question: "Additional question?", options: [{ label: "Yes" }] }],
          recoveryReason: "provider_restart",
          recoveryAction: "resume_answer",
        }],
      },
    });
    const transitions: string[] = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: "answer_non_primary_question",
      queued: () => { transitions.push("queued"); },
      started: () => { transitions.push("started"); },
      completed: () => { transitions.push("completed"); },
      failed: (error) => { transitions.push(`failed:${error}`); },
      uncertain: (error) => { transitions.push(`uncertain:${error}`); },
    };

    sm.answerRecoveredQuestion(
      "s_perm",
      "additional-recovered-question",
      "question:3:41",
      { additional: "Yes" },
      lifecycle,
    );

    assert.deepEqual(transitions, ["failed:the recovered question is no longer pending"]);
    assert.equal(entry.queue.length, 0);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "primary-recovered-question");
  } finally {
    cleanup();
  }
});

test("startup retries historical question recovery after a transient history read failure", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "question-after-read-retry",
      questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    });
    store.patchMeta("s_perm", { status: "idle", pendingApproval: null });
    const logTailSeqResult = store.logTailSeqResult.bind(store);
    store.logTailSeqResult = () => ({ ok: false });

    sm.reconcileStore();

    assert.equal(store.readMeta("s_perm")?.questionRecoveryReconciled, undefined);
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);

    store.logTailSeqResult = logTailSeqResult;
    sm.reconcileStore();

    assert.equal(store.readMeta("s_perm")?.questionRecoveryReconciled, true);
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.requestId, "question-after-read-retry");
    assert.equal(store.readMeta("s_perm")?.pendingApproval?.recoveryReason, "provider_restart");
  } finally {
    cleanup();
  }
});

test("recovered dismissal preserves a newer running turn status", () => {
  const { sm, sent, store, cleanup } = makeHarness(false);
  try {
    store.patchMeta("s_perm", {
      status: "running",
      pendingApproval: {
        requestId: "recovery-during-new-turn",
        title: "Which target?",
        options: [],
        kind: "question",
        questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
        recoveryReason: "provider_restart",
      },
    });

    sm.answerQuestion("s_perm", "recovery-during-new-turn", {}, "dismiss");

    assert.equal(eventsOf(sent, "question_resolved").length, 1);
    assert.equal(store.readMeta("s_perm")?.status, "running");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal(sent.filter((message) => message.type === "session_status").at(-1)?.status, "running");
  } finally {
    cleanup();
  }
});

test("startup never resurrects a question that already has a durable resolution", () => {
  const { sm, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "older-replaced-question",
      questions: [{ id: "target", question: "Old target?", options: [{ label: "Staging" }] }],
    });
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "resolved-before-restart",
      questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    });
    (sm as any).emitEvent("s_perm", {
      kind: "question_resolved",
      requestId: "resolved-before-restart",
      answered: true,
      resolutionReason: "submitted",
    });
    (sm as any).emitStatus("s_perm", "idle");

    sm.reconcileStore();

    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
  } finally {
    cleanup();
  }
});

test("startup clears stale question metadata when its durable resolution won the crash race", () => {
  const { sm, sent, store, cleanup } = makeHarness("none");
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "question_request",
      requestId: "resolved-before-meta-clear",
      questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    });
    store.appendEvent("s_perm", {
      kind: "question_resolved",
      requestId: "resolved-before-meta-clear",
      answered: true,
      resolutionReason: "submitted",
    });

    sm.reconcileStore();

    assert.equal(store.readMeta("s_perm")?.status, "idle");
    assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
    assert.equal(eventsOf(sent, "question_resolved").length, 0,
      "startup must not append a second resolution for an already-resolved question");
  } finally {
    cleanup();
  }
});

test("authentication requests persist as sign-in input without exposing a distinct routing path", () => {
  const { sm, store, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request",
      purpose: "authentication",
      requestId: "auth_1",
      title: "Sign in to Qwen Code",
      options: [{ optionId: "auth_1_method_1", name: "Browser sign-in", kind: "allow_once" }],
    });
    const meta = store.readMeta("s_perm")!;
    assert.equal(meta.status, "input_required");
    assert.equal(meta.pendingApproval?.kind, "authentication");
    assert.equal(meta.pendingApproval?.options[0]?.name, "Browser sign-in");
  } finally {
    cleanup();
  }
});

test("an ACP option without kind uses neutral observed instead of guessing denied", () => {
  const { sm, sent, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request",
      requestId: "req-custom",
      title: "approval",
      options: [{ optionId: "proceed_once", name: "Proceed" }],
    });
    sm.resolvePermission("s_perm", "req-custom", "proceed_once");
    const telemetry = sent.find(
      (message) => message.type === "driver_telemetry" && message.metric === "approval",
    );
    assert.ok(telemetry && telemetry.type === "driver_telemetry");
    assert.equal(telemetry.outcome, "observed");
  } finally {
    cleanup();
  }
});

test("historical approval backfill never starts a live timer or fabricates cancellation telemetry", () => {
  const resolved = makeHarness("none");
  try {
    resolved.sm.backfillTranscript("s_perm", [
      {
        kind: "permission_request",
        requestId: "old-resolved",
        title: "historical",
        options: [{ optionId: "allow", name: "Allow" }],
      },
      { kind: "permission_resolved", requestId: "old-resolved", optionId: "allow" },
    ]);
    assert.equal((resolved.sm as any).approvalStarted.size, 0);
  } finally {
    resolved.cleanup();
  }

  const unresolved = makeHarness("none");
  try {
    unresolved.sm.backfillTranscript("s_perm", [
      {
        kind: "permission_request",
        requestId: "old-unresolved",
        title: "historical",
        options: [{ optionId: "allow", name: "Allow" }],
      },
    ]);
    unresolved.sm.stop("s_perm");
    assert.equal((unresolved.sm as any).approvalStarted.size, 0);
    assert.equal(unresolved.sent.some((message) => message.type === "driver_telemetry"), false);
  } finally {
    unresolved.cleanup();
  }
});

test("cancelling a parked approval records a cancelled turnaround", () => {
  const { sm, sent, cleanup } = makeHarness(true);
  try {
    (sm as any).emitEvent("s_perm", {
      kind: "permission_request",
      requestId: "req-cancel",
      title: "approval",
      options: [{ optionId: "allow", name: "Allow" }],
    });
    sm.cancel("s_perm");
    const telemetry = sent.find(
      (message) => message.type === "driver_telemetry" && message.metric === "approval",
    );
    assert.ok(telemetry && telemetry.type === "driver_telemetry");
    assert.equal(telemetry.outcome, "cancelled");
  } finally {
    cleanup();
  }
});

test("a dead-target approval (driver returns false) surfaces stderr + the store's real status — no phantom resolution", () => {
  const { sm, sent, store, cleanup } = makeHarness(false);
  try {
    sm.resolvePermission("s_perm", "req-1", "allow");
    assert.equal(eventsOf(sent, "permission_resolved").length, 0, "never pretend the decision landed");
    const stderr = eventsOf(sent, "stderr");
    assert.equal(stderr.length, 1);
    assert.match((stderr[0] as { payload: { text: string } }).payload.text, /could not be delivered/);
    // The corrective status frame carries the store's REAL status (idle — set at meta creation),
    // which also clears any stale card through the settled-status path everywhere.
    const statuses = sent.filter((m) => m.type === "session_status");
    assert.equal(statuses.length, 1);
    assert.equal((statuses[0] as { status: string }).status, "idle");
    assert.equal(store.readMeta("s_perm")!.status, "idle", "box meta NOT phantom-flipped to running");
  } finally {
    cleanup();
  }
});

test("an approval for a session with no live entry surfaces the same correction path", () => {
  const { sm, sent, cleanup } = makeHarness("none");
  try {
    sm.resolvePermission("s_perm", "req-1", "deny");
    assert.equal(eventsOf(sent, "permission_resolved").length, 0);
    assert.equal(eventsOf(sent, "stderr").length, 1);
  } finally {
    cleanup();
  }
});

test("an approval for a session absent from the store is a total no-op", () => {
  const { sm, sent, cleanup } = makeHarness("none");
  try {
    (sm as any).approvalStarted.set("s_ghost:req-1", 1);
    sm.resolvePermission("s_ghost", "req-1", "allow");
    assert.equal(sent.length, 0);
    assert.equal((sm as any).approvalStarted.size, 0, "ephemeral timer is still reaped");
  } finally {
    cleanup();
  }
});

test("a dead-target click for an OLD ask cannot wipe a LIVE parked card in the box store", () => {
  // Shared-store scenario: another runner process on this box has the session parked on req-2
  // (store: input_required + card). A stale click for req-1 routes here, the driver has nothing
  // waiting, and the corrective status re-emit must NOT destroy the live card — input_required
  // is the parked state, not a settle.
  const root = mkdtempSync(join(tmpdir(), "wollipog-sm-perm-"));
  const sent = [];
  const store = new SessionStore(root);
  store.create(
    meta({
      status: "input_required",
      pendingApproval: {
        requestId: "req-2",
        title: "Allow Bash?",
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    }),
  );
  const sm = new SessionManager((m) => sent.push(m), () => {}, store, "test-runner");
  try {
    sm.resolvePermission("s_perm", "req-1", "allow");
    const m = store.readMeta("s_perm");
    assert.equal(m.status, "input_required");
    assert.equal(m.pendingApproval?.requestId, "req-2", "the live card survives the correction");
    assert.equal(sent.filter((x) => x.type === "session_event" && x.payload.kind === "permission_resolved").length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("logoutAgent is capability-gated and refuses to race a running turn", async () => {
  const { sm, cleanup } = makeHarness(true);
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    assert.deepEqual(await sm.logoutAgent("s_perm"), {
      ok: false,
      error: "this agent does not support in-app logout",
    });
    entry.client.logout = async () => undefined;
    entry.running = true;
    assert.deepEqual(await sm.logoutAgent("s_perm"), {
      ok: false,
      error: "wait for the running and queued turns to finish before signing out",
    });
  } finally {
    cleanup();
  }
});

test("logoutAgent delegates only to the live quiescent driver", async () => {
  const { sm, sent, store, cleanup } = makeHarness(true);
  let calls = 0;
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    entry.client.logout = async () => {
      calls += 1;
    };
    entry.providerReady = true;
    store.patchMeta("s_perm", {
      capabilities: { slashCommands: [{ name: "review", source: "project" }] },
    });
    (sm as any).sessionCommandAuthority.refresh(
      "s_perm",
      [{ name: "review", source: "project" }],
      "logout-test",
    );
    assert.deepEqual(await sm.logoutAgent("s_perm"), { ok: true });
    assert.equal(calls, 1);
    assert.equal(entry.providerReady, false);
    const revoked = sent.filter((message) => message.type === "session_runtime_updated").at(-1);
    assert.equal(
      revoked?.type === "session_runtime_updated"
        ? revoked.snapshot.agentCapabilities?.slashCommands?.[0]?.invocation
        : "missing",
      undefined,
    );
    assert.deepEqual(await sm.logoutAgent("missing"), { ok: false, error: "session not found" });
  } finally {
    cleanup();
  }
});

test("logoutAgent fences prompts and duplicate logout until the provider settles", async () => {
  const { sm, sent, cleanup } = makeHarness(true);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const entry = (sm as any).active.get("s_perm");
    entry.running = false;
    entry.client.logout = () => gate;
    const logout = sm.logoutAgent("s_perm");
    assert.deepEqual(await sm.logoutAgent("s_perm"), {
      ok: false,
      error: "agent sign-out is already in progress",
    });
    sm.prompt("s_perm", "must not run during logout");
    assert.equal(eventsOf(sent, "error").some((message) =>
      message.type === "session_event" && /sign-out is in progress/.test(String(message.payload.kind === "error" ? message.payload.message : ""))), true);
    release();
    assert.deepEqual(await logout, { ok: true });
  } finally {
    cleanup();
  }
});

for (const published of [false, true]) for (const resetFlushFails of [false, true]) {
  test(`an async answer survives a journal failure ${published ? "after" : "before"} fence publication${resetFlushFails ? " and a recovery reset flush failure" : ""}`, async (t) => {
    const { sm, sent, store, cleanup } = makeHarness(true);
    const journalRoot = mkdtempSync(join(tmpdir(), "wollipog-answer-journal-fault-"));
    try {
      const entry = (sm as any).active.get("s_perm");
      Object.assign(entry, { activeTurnId: "running-turn", activeTurnConfig: {}, providerReady: true,
        context: { kind: "native" } });
      entry.client.agentSessionId = () => "codex-thread";
      entry.client.activeSteeringTurnId = () => "provider-turn";
      let providerCalls = 0;
      let promptCalls = 0;
      entry.client.prompt = async (text: string) => {
        assert.match(text, /Question: Which path\?\nAnswer: Patch/u);
        promptCalls += 1;
        return "end_turn";
      };
      entry.client.steer = async () => {
        providerCalls += 1;
        return { outcome: "accepted", providerTurnId: "provider-turn" };
      };
      store.patchMeta("s_perm", { driver: "codex-app-server", command: "codex",
        agentSessionId: "codex-thread", status: "running" });
      (sm as any).emitEvent("s_perm", {
        kind: "question_request", async: true, requestId: "codex-async:journal",
        questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
      });
      const recoveryId = store.readMeta("s_perm")!.pendingApproval!.recoveryId!;
      const command = { type: "answer_recovered_question" as const, sessionId: "s_perm",
        requestId: "codex-async:journal", recoveryId, answers: { "0": "Patch" } };
      const journal = new DurableCommandStore(journalRoot, { ownerId: "owner-a", now: () => 1 });
      const message = { type: "durable_session_command" as const, requestId: "receipt-request",
        commandId: "journal_answer", executionId: "execution", expiresAt: 10_000,
        payloadDigest: durableCommandPayloadDigest(command), command };
      const claim = journal.claim(message);
      if (claim.kind !== "new") return assert.fail("answer was not claimed");
      const handle = claim.handle;
      const originalWrite = (journal as any).writeAtomic.bind(journal);
      let injected = false;
      let writingReset = false;
      let resetFile = "";
      let resetBytes = "";
      let flushFailed = false;
      let uncertainCalls = 0;
      const originalFlush = (journal as any).fsyncDirectory.bind(journal);
      t.mock.method(journal as any, "fsyncDirectory", (directory: string) => {
        if (writingReset && !flushFailed) {
          resetBytes = readFileSync(resetFile, "utf8");
          const reset = JSON.parse(resetBytes);
          assert.equal(reset.state, "queued", "reset must be published before its directory flush fails");
          assert.equal(reset.steeringPending, false);
          flushFailed = true;
          throw new Error("synthetic reset directory flush failure");
        }
        return originalFlush(directory);
      });
      t.mock.method(journal as any, "writeAtomic", (file: string, record: any) => {
        if (!injected && record.state === "started" && record.steeringPending) {
          injected = true;
          if (published) originalWrite(file, record);
          throw new Error("synthetic journal write failure");
        }
        if (resetFlushFails && injected && record.state === "queued" && record.steeringPending === false && !flushFailed) {
          resetFile = file;
          writingReset = true;
          try { return originalWrite(file, record); } finally { writingReset = false; }
        }
        return originalWrite(file, record);
      });
      sm.answerRecoveredQuestion("s_perm", command.requestId, recoveryId, command.answers, {
        commandId: handle.commandId,
        queued: () => { handle.queued(); },
        beginSteering: () => handle.beginSteering(),
        steeringRejected: () => { handle.steeringRejected(); },
        started: (seq) => { handle.started(seq); },
        completed: () => { handle.completed(); },
        failed: (error, code) => { handle.failed(error, code); },
        uncertain: (error) => {
          uncertainCalls += 1;
          // Match index.ts's best-effort terminal persistence, while proving its stale write
          // cannot terminalize the newer queued reset.
          assert.equal(resetFlushFails, true);
          assert.throws(() => handle.uncertain(error), /changed concurrently/u);
        },
      });
      for (let attempt = 0; attempt < 40 && (sm as any).steeringLaneRunning.has("s_perm"); attempt += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.equal(injected, true);
      assert.equal(uncertainCalls, resetFlushFails ? 1 : 0, "a failed reset must settle through the stale uncertain callback");
      assert.equal(providerCalls, 0);
      assert.equal(journal.read("journal_answer")?.state, "queued");
      if (resetFlushFails) {
        assert.equal(flushFailed, true, "the real reset reached its final directory flush");
        assert.equal(readFileSync(resetFile, "utf8"), resetBytes, "stale uncertain callback cannot overwrite the reset");
        assert.equal(handle.current.revision < JSON.parse(resetBytes).revision, true);
        assert.equal(entry.queue.length, 0, "an unflushed reset must not restore the answer to the FIFO");
        assert.equal(entry.reservedPromotions.size, 0);
        assert.equal((sm as any).steerFences(entry).size, 0);
        assert.equal(eventsOf(sent, "user_message").length, 0);
        sm.reconcileStore();
        assert.equal(store.readMeta("s_perm")?.pendingApproval, null);

        const retry = journal.claim(message);
        assert.equal(retry.kind, "reclaimed", "failed persistence must release the old local handle");
        if (retry.kind !== "reclaimed") return assert.fail("answer was not reclaimable");
        assert.equal(journal.claim(message).kind, "duplicate", "only the retry owns the answer");
        sm.answerRecoveredQuestion("s_perm", command.requestId, recoveryId, command.answers, {
          commandId: retry.handle.commandId,
          queued: () => { retry.handle.queued(); },
          beginSteering: () => retry.handle.beginSteering(),
          steeringRejected: () => { retry.handle.steeringRejected(); },
          started: (seq) => { retry.handle.started(seq); },
          completed: () => { retry.handle.completed(); },
          failed: (error, code) => { retry.handle.failed(error, code); },
          uncertain: (error) => { retry.handle.uncertain(error); },
        });
        const newerBytes = readFileSync(resetFile, "utf8");
        for (const stale of [() => handle.failed("stale failure"), () => handle.completed(),
          () => handle.uncertain("stale uncertainty"), () => handle.queued(), () => handle.started()]) {
          assert.throws(stale, /changed concurrently/u);
          assert.equal(readFileSync(resetFile, "utf8"), newerBytes, "stale callbacks cannot overwrite the newer receipt");
          assert.equal(journal.claim(message).kind, "duplicate", "queued retry retains local ownership");
        }
        assert.equal(entry.queue.length, 1);
        assert.match(entry.queue[0].text, /Question: Which path\?\nAnswer: Patch/u);
        entry.running = false;
        (sm as any).emitStatus("s_perm", "idle");
        (sm as any).scheduleDrain("s_perm");
        for (let attempt = 0; attempt < 40 && retry.handle.state !== "completed"; attempt += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.equal(retry.handle.state, "completed");
        assert.equal(providerCalls, 0);
        assert.equal(promptCalls, 1, "the identical answer is delivered exactly once");
        const duplicate = journal.claim(message);
        assert.equal(duplicate.kind, "duplicate");
        if (duplicate.kind !== "duplicate") return assert.fail("completed answer was not deduplicated");
        assert.equal(duplicate.receipt.state, "completed");
        sm.reconcileStore();
        assert.equal(store.readMeta("s_perm")?.pendingApproval, null, "retry must not resurrect the question");
        assert.equal(entry.queue.length, 0);
        return;
      }
      assert.equal(entry.queue.length, 1, "the submitted answer must remain recoverable");
      assert.match(entry.queue[0].text, /Question: Which path\?\nAnswer: Patch/u);
      assert.equal(entry.reservedPromotions.size, 0);
      assert.equal((sm as any).steerFences(entry).size, 0);
      assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
      assert.equal(eventsOf(sent, "user_message").length, 0);
      sm.reconcileStore();
      assert.equal(store.readMeta("s_perm")?.pendingApproval, null);
      entry.running = false;
      (sm as any).emitStatus("s_perm", "idle");
      (sm as any).scheduleDrain("s_perm");
      for (let attempt = 0; attempt < 40 && handle.state !== "completed"; attempt += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.equal(handle.state, "completed");
      assert.equal(promptCalls, 1);
      assert.equal(providerCalls, 0);
    } finally {
      rmSync(journalRoot, { recursive: true, force: true });
      cleanup();
    }
  });
}
