import { PROVIDER_RETRY_CONTINUATION } from "./provider-turn-retry.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { AgentDriverKind, RunnerToControlPlane, SessionConfig, SessionEventPayload, SessionLaunchSpec } from "@wollipog/protocol";
import type { Driver, DriverCallbacks, DriverOptions } from "./drivers/driver.js";
import { ClaudeCodeDriver } from "./drivers/claude-code.js";
import { claudeProjectPathKey } from "./claude-background-work.js";
import { CodexAppServerResumeError } from "./drivers/codex-app-server.js";
import { setGitRunnerForTests } from "./git-ops.js";
import { QUESTION_GUIDANCE_RETRACTION } from "./question-guidance.js";
import { SessionPreferenceSyncQueue } from "./preference-sync-queue.js";
import type { ProviderAuthRecoveryController } from "./provider-auth-recovery.js";
import { accrueRatePricedUsage, CODEX_EXEC_RETIRED_REASON } from "@wollipog/protocol";
import {
  SessionManager,
  type DurableCommandLifecycle,
  type SessionLaunchPreparation,
} from "./session-manager.js";
import {
  DELETED_SESSION_MARKER_RETENTION_MS,
  SessionStore,
  type SessionMeta,
} from "./session-store.js";

for (const driver of ["claude-code", "codex-app-server", "pi"] as const) {
  test(`stop then restart resumes the established ${driver} conversation`, async () => {
    const h = harness({ driver, agentSessionId: "conversation-before-stop", tokensIn: 42, costUsd: 1 });
    try {
      h.manager.stop("resume-session");
      assert.equal(h.store.readMeta("resume-session")?.status, "stopped");
      assert.equal(await h.manager.start({ ...launchSpec(h.root), driver }), true);
      assert.equal(h.launches[0]?.options.resumeId, "conversation-before-stop");
      assert.equal(h.store.readMeta("resume-session")?.agentSessionId, "conversation-before-stop");
      assert.equal(h.store.readMeta("resume-session")?.tokensIn, 42);
      h.manager.prompt("resume-session", "What were we doing?");
      await tick();
      assert.deepEqual(h.prompts, ["What were we doing?"]);
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  });
}

test("restarting a live Claude process resumes its established conversation", async () => {
  const h = harness({ driver: "claude-code", agentSessionId: "claude-existing" });
  try {
    h.manager.prompt("resume-session", "First turn");
    await shortDelay();
    assert.equal(h.launches.length, 1);
    h.manager.stop("resume-session");
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.equal(h.launches.length, 2);
    assert.equal(h.launches[1]?.options.resumeId, "claude-existing");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("restarting a never-run Claude session still creates its first conversation", async () => {
  const h = harness({ driver: "claude-code", agentSessionId: null });
  try {
    h.manager.stop("resume-session");
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.equal(h.launches[0]?.options.resumeId, undefined);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("switching providers on restart does not reuse the old provider conversation", async () => {
  const h = harness({ driver: "codex-app-server", agentSessionId: "codex-existing",
    stoppedBackgroundTaskIds: ["old-task"],
    claudeUsageCheckpoint: { sessionId: "old-claude", totalCostUsd: 1, models: {} } });
  try {
    h.manager.stop("resume-session");
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.equal(h.launches[0]?.options.resumeId, undefined);
    assert.deepEqual(h.launches[0]?.options.endedBackgroundTaskIds, []);
    assert.equal(h.launches[0]?.options.claudeUsageCheckpoint, undefined);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

for (const driver of ["codex-app-server", "pi"] as const) {
  test(`switching Claude to ${driver} and back clears resumed-history task ownership`, async () => {
    const h = harness({ driver: "claude-code", agentSessionId: "old-claude",
      backgroundJobs: [{ id: "task-1", toolUseId: "old-tool", parentTurnId: "old-turn", runnerId: "runner",
        workspaceId: "workspace", context: { kind: "native" }, launchType: "shell", registeredAt: 1,
        terminalStatus: "completed", terminalObservedAt: 2, assistantResultPersistedAt: 3,
        restartedAt: 4, restartResumed: true }] });
    try {
      assert.equal(await h.manager.start({ ...launchSpec(h.root), driver }), true);
      assert.equal(h.store.readMeta("resume-session")!.backgroundJobs![0]!.restartResumed, undefined);
      assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
      assert.equal(h.launches[1]!.options.resumeId, undefined);
      assert.deepEqual(h.launches[1]!.options.endedBackgroundTaskIds, []);
      h.callbacks().onBackgroundWork?.({ state: "running", pendingTaskIds: ["task-1"],
        jobs: [{ id: "task-1", launchType: "shell", startedAt: 10 }], observedTaskIds: ["task-1"] });
      const jobs = h.store.readMeta("resume-session")!.backgroundJobs!;
      assert.equal(jobs.find((job) => job.id === "task-1")?.terminalStatus, undefined);
      assert.ok(jobs.some((job) => job.id.startsWith("task-1~restart-") && job.terminalStatus === "completed"));
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  });
}

test("a resumed Claude restart seeds killed jobs into the replacement driver's ended set", async () => {
  const h = harness({ driver: "claude-code", agentSessionId: "claude-existing",
    backgroundJobs: [{ id: "watcher", toolUseId: "watch-tool", parentTurnId: "turn-1", runnerId: "runner",
      workspaceId: "workspace", context: { kind: "native" }, launchType: "monitor", registeredAt: 1 }],
    pendingBackgroundTaskIds: ["watcher"], backgroundWorkState: "running" });
  let driver: ClaudeCodeDriver | undefined;
  try {
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    const options = h.launches[0]!.options;
    assert.ok(options.endedBackgroundTaskIds?.includes("watcher"));
    assert.ok(options.endedBackgroundTaskIds?.includes("tool:watch-tool"));
    const updates: unknown[] = [];
    driver = new ClaudeCodeDriver(options, { onEvent() {}, onStderr() {}, onExit() {},
      onBackgroundWork: (update) => { updates.push(update); h.callbacks().onBackgroundWork?.(update); } });
    (driver as any).handleEvent({ type: "system", subtype: "task_notification", task_id: "watcher",
      tool_use_id: "watch-tool", status: "stopped" });
    assert.deepEqual(updates, [], "the actual driver ignores the dead task's queued notification");
    const jobs = h.store.readMeta("resume-session")!.backgroundJobs!;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.terminalStatus, "killed");
    assert.equal(h.store.readMeta("resume-session")!.backgroundWorkState, undefined);
    // The tombstone must survive another restart of the same provider conversation.
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.ok(h.launches[1]!.options.endedBackgroundTaskIds?.includes("watcher"));
    h.manager.stop("resume-session");
    h.manager.stop("resume-session"); // An idempotent Stop must not discard its tombstones.
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.ok(h.launches[2]!.options.endedBackgroundTaskIds?.includes("watcher"));
    assert.ok(h.launches[2]!.options.endedBackgroundTaskIds?.includes("tool:watch-tool"));
  } finally { driver?.dispose(); h.manager.shutdownAll(); h.cleanup(); }
});

test("a resumed Claude restart preserves its checkpoint and recovers unbilled live usage", async () => {
  const checkpoint = { sessionId: "claude-existing", totalCostUsd: 1, models: {} };
  const h = harness({ driver: "claude-code", agentSessionId: "claude-existing",
    claudeUsageCheckpoint: checkpoint, claudeUsageCheckpointSeq: 0 });
  const live = { kind: "token_usage" as const, model: "claude-opus-5", inputTokens: 9,
    outputTokens: 2, liveUsage: "provisional" as const };
  try {
    h.store.appendEvent("resume-session", live);
    h.manager.stop("resume-session");
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.deepEqual(h.launches[0]!.options.claudeUsageCheckpoint, checkpoint);
    assert.deepEqual(h.launches[0]!.options.claudeLiveUsage, [live]);
    assert.equal(h.store.readMeta("resume-session")!.claudeUsageCheckpointSeq, 0);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("Stop retains unfinished Claude task ids for the next resumed process", async () => {
  const h = harness({ driver: "claude-code", agentSessionId: "claude-existing",
    pendingBackgroundTaskIds: ["untracked-watcher"], backgroundWorkState: "running" });
  try {
    h.manager.stop("resume-session");
    assert.deepEqual(h.store.readMeta("resume-session")!.backgroundJobs, []);
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.ok(h.launches[0]!.options.endedBackgroundTaskIds?.includes("untracked-watcher"));
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("establishing the first Claude conversation publishes its restart capability", async () => {
  const h = harness({ driver: "claude-code", agentSessionId: null });
  try {
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code" }), true);
    assert.equal(h.manager.snapshotForControlPlane(h.store.readMeta("resume-session")!)
      .agentCapabilities?.restartResumesConversation, false);
    h.callbacks().onSessionEstablished?.("thread-new");
    const updated = h.sent.filter((message) => message.type === "session_runtime_updated").at(-1);
    assert.equal(updated?.type === "session_runtime_updated" &&
      updated.snapshot.agentCapabilities?.restartResumesConversation, true);
    h.manager.stop("resume-session");
    assert.equal(h.manager.snapshotForControlPlane(h.store.readMeta("resume-session")!)
      .agentCapabilities?.restartResumesConversation, true);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("restart keeps the acknowledged correction with its carried cumulative cost", async () => {
  const h = harness({ costUsd: 2, costReconciliationRevision: 1, costReconciliationDeltaUsd: -1 });
  try {
    assert.equal(await h.manager.start(launchSpec(h.root)), true);
    assert.equal(h.store.readMeta("resume-session")!.costReconciliationRevision, 1);
    assert.equal(h.store.readMeta("resume-session")!.costReconciliationDeltaUsd, -1);
    h.store.patchMeta("resume-session", { costUsd: 3 });
    h.manager.syncPricedSessionCost("resume-session", 2, 1, -1);
    assert.equal(h.store.readMeta("resume-session")!.costUsd, 3, "already applied corrections cannot discard usage after restart");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("dismissing a recovered question wakes the waiting durable prompt and live FIFO", async () => {
  const sessionId = "resume-session";
  const question = { requestId: "child", ownerToolUseId: "tool", kind: "question" as const,
    title: "Choose", options: [], questions: [{ id: "choice", question: "Choose", options: [] }] };
  const h = harness({ status: "input_required", pendingApproval: question });
  const transitions: string[] = [];
  const durable: DurableCommandLifecycle = {
    commandId: "prompt_waiting",
    queued: () => transitions.push("queued"),
    started: () => transitions.push("started"),
    completed: () => transitions.push("completed"),
    failed: (reason) => transitions.push(reason),
    uncertain: (reason) => transitions.push(reason),
  };
  try {
    h.store.appendEvent(sessionId, { kind: "question_request", requestId: question.requestId,
      ownerToolUseId: question.ownerToolUseId, questions: question.questions });
    h.manager.reconcileStore();
    assert.equal(h.store.readMeta(sessionId)?.pendingApproval?.recoveryReason, "provider_restart");
    assert.ok(h.manager.promptFromControlPlane({ type: "prompt_session", sessionId, text: "first" }, durable));
    await tick();
    assert.deepEqual(transitions, ["queued"]);
    assert.ok(h.manager.prompt(sessionId, "second"));
    await tick();
    assert.deepEqual(h.prompts, []);
    const frame = h.sent.filter((m) => m.type === "session_queue").at(-1)!;
    assert.equal(frame.queue[0]?.id, durable.commandId);
    assert.deepEqual(frame.queue.map((p) => p.text), ["first", "second"]);
    assert.ok(!frame.activeTurnId);
    // The control plane assigns an occurrence to legacy questions that have none on disk.
    h.manager.answerQuestion(sessionId, question.requestId, {}, "dismiss", undefined, "request_synthesized");
    assert.equal(h.store.readMeta(sessionId)?.pendingApproval, null);
    await tick();
    assert.deepEqual(h.prompts, ["first", "second"]);
    assert.deepEqual(transitions, ["queued", "started", "completed"]);
    const messages = h.store.readEvents(sessionId).map((event) => event.payload)
      .filter((payload) => payload.kind === "user_message");
    assert.deepEqual(messages.map((message) => message.commandId), [durable.commandId, undefined]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a failed recovered dismissal append keeps the failure visible and sends no prompt", async (t) => {
  const sessionId = "resume-session";
  const h = harness({ status: "input_required", pendingApproval: {
    requestId: "child", ownerToolUseId: "tool", kind: "question", title: "Choose",
    options: [], recoveryReason: "provider_restart",
  } });
  try {
    assert.ok(h.manager.prompt(sessionId, "waiting"));
    await tick();
    const append = h.store.appendEvent.bind(h.store);
    t.mock.method(h.store, "appendEvent", (id: string, payload: SessionEventPayload, ts?: number) => {
      if (payload.kind === "question_resolved") throw new Error("synthetic write failure");
      return append(id, payload, ts);
    });
    h.manager.answerQuestion(sessionId, "child", {}, "dismiss");
    await tick();
    assert.equal(h.store.readMeta(sessionId)?.status, "failed");
    assert.deepEqual(h.prompts, []);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a repeated recovered dismissal and concurrent enqueues share the same drain", async () => {
  const sessionId = "resume-session";
  const turn = deferred<void>();
  const question = { requestId: "child", occurrenceId: "current", ownerToolUseId: "tool",
    kind: "question" as const, title: "Choose", options: [], recoveryReason: "provider_restart" as const };
  const h = harness({ status: "input_required", pendingApproval: question },
    Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => turn.promise);
  const dismiss = () => h.manager.answerQuestion(sessionId, question.requestId, {}, "dismiss", undefined, question.occurrenceId);
  try {
    assert.ok(h.manager.prompt(sessionId, "waiting"));
    await tick();
    assert.deepEqual(h.prompts, []);
    dismiss();
    assert.ok(h.manager.prompt(sessionId, "during dispatch"));
    await tick();
    assert.deepEqual(h.prompts, ["waiting"]);
    dismiss();
    assert.ok(h.manager.prompt(sessionId, "during turn"));
    await tick();
    assert.deepEqual(h.prompts, ["waiting"]);
    turn.resolve();
    await tick();
    assert.deepEqual(h.prompts, ["waiting", "during dispatch", "during turn"]);
    assert.equal(h.store.readEvents(sessionId).filter((event) => event.payload.kind === "question_resolved").length, 1);
  } finally {
    turn.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("recovered dismissal must match the occurrence and cannot release a control-plane hold", async () => {
  const sessionId = "resume-session";
  const question = { requestId: "child", occurrenceId: "current", ownerToolUseId: "tool",
    kind: "question" as const, title: "Choose", options: [], recoveryReason: "provider_restart" as const };
  const other = { ...question, requestId: "other", occurrenceId: "another" };
  const h = harness({ driver: "claude-code", status: "input_required",
    pendingApproval: { ...question, additionalRequests: [other] } });
  try {
    assert.ok(h.manager.prompt(sessionId, "waiting"));
    await tick();
    h.manager.answerQuestion(sessionId, question.requestId, {}, "dismiss", undefined, "stale");
    assert.equal(h.store.readMeta(sessionId)?.pendingApproval?.occurrenceId, "current");
    h.manager.answerQuestion(sessionId, question.requestId, {}, "dismiss", undefined, "current");
    await tick();
    assert.equal(h.store.readMeta(sessionId)?.pendingApproval?.requestId, other.requestId);
    assert.deepEqual(h.prompts, []);
    h.manager.rearmGovernance(sessionId, {}, "control_plane");
    h.manager.answerQuestion(sessionId, other.requestId, {}, "dismiss", undefined, other.occurrenceId);
    await tick();
    assert.equal(h.store.readMeta(sessionId)?.pendingApproval, null);
    assert.deepEqual(h.prompts, []);
    h.manager.rearmGovernance(sessionId, {});
    await tick();
    assert.deepEqual(h.prompts, ["waiting"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("restart recovers exact unresolved child questions as dismiss-only and drops stale callbacks", () => {
  const a = { requestId: "a", ownerToolUseId: "tool-a", kind: "question" as const,
    title: "Choose A", options: [], questions: [{ id: "a", question: "Choose A" }] };
  const b = { ...a, requestId: "b", ownerToolUseId: "tool-b" };
  const h = harness({ status: "input_required", pendingApproval: { ...a, additionalRequests: [b] } });
  try {
    h.store.appendEvent("resume-session", { kind: "question_request",
      requestId: "a", ownerToolUseId: "tool-a", questions: a.questions });
    h.store.appendEvent("resume-session", { kind: "question_request",
      requestId: "b", ownerToolUseId: "tool-b", questions: b.questions });
    h.store.appendEvent("resume-session", { kind: "question_resolved", requestId: "a", answered: true });
    h.manager.reconcileStore();
    const pending = h.store.readMeta("resume-session")!.pendingApproval!;
    assert.equal(pending.requestId, "b");
    assert.equal(pending.ownerToolUseId, "tool-b");
    assert.equal(pending.recoveryReason, "provider_restart");
    assert.equal(pending.recoveryAction, undefined, "a parent resume cannot answer a child callback");
    assert.equal(pending.additionalRequests, undefined);
    h.manager.answerQuestion("resume-session", "b", {}, "dismiss");
    assert.equal(h.store.readMeta("resume-session")!.pendingApproval, null);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const readable of [true, false]) test(`mixed parent/child recovery is explicit when history is ${readable ? "readable" : "unreadable"}`, () => {
  const question = { requestId: "parent", kind: "question" as const, title: "Choose",
    options: [], recoveryId: "prior", questions: [{ id: "q", question: "Choose" }] };
  const child = { ...question, requestId: "child", ownerToolUseId: "spawn" };
  const h = harness({ status: "input_required", pendingApproval: { ...question, additionalRequests: [child] } });
  try {
    h.store.appendEvent("resume-session", { kind: "question_request", requestId: "parent", questions: question.questions });
    h.store.appendEvent("resume-session", { kind: "question_request", requestId: "child", ownerToolUseId: "spawn", questions: child.questions });
    if (!readable) (h.store as any).readEventPage = () => ({ ok: false });
    h.manager.reconcileStore();
    const pending = h.store.readMeta("resume-session")!.pendingApproval!;
    assert.equal(pending.requestId, "parent");
    assert.equal(pending.recoveryReason, "provider_restart");
    assert.equal(pending.recoveryAction, readable ? "resume_answer" : undefined);
    assert.equal(pending.additionalRequests?.[0]?.requestId, "child");
    assert.equal(pending.additionalRequests?.[0]?.recoveryAction, undefined);
    assert.equal(h.store.readMeta("resume-session")!.status, "input_required");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("foreground idle preserves child attention and final child resolution publishes settlement", async () => {
  const h = harness();
  try {
    h.manager.prompt("resume-session", "Start");
    for (let index = 0; index < 8 && !h.callbacks(); index++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(h.callbacks());
    h.callbacks().onEvent({ kind: "permission_request", requestId: "child", ownerToolUseId: "spawn",
      title: "Read", options: [{ optionId: "yes", name: "Allow" }] });
    (h.manager as any).emitStatus("resume-session", "idle");
    assert.equal(h.store.readMeta("resume-session")!.pendingApproval?.requestId, "child");
    assert.equal(h.store.readMeta("resume-session")!.status, "input_required");
    h.callbacks().onEvent({ kind: "permission_resolved", requestId: "child", optionId: null, resolutionReason: "provider_resolved" });
    assert.equal(h.store.readMeta("resume-session")!.pendingApproval, null);
    const status = h.sent.filter((message) => message.type === "session_status").at(-1);
    assert.ok(status && (status.status === "idle" || status.status === "running"));
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const shortDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
const identityEvidence = (fields: Partial<Record<"email" | "orgId" | "authMethod" | "apiProvider", string>>) => ({
  version: 1 as const,
  fields,
});
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function competingProcessLockState(root: string): { driver: AgentDriverKind | undefined; acquired: boolean } {
  const storeUrl = new URL("./session-store.ts", import.meta.url).href;
  const result = execFileSync(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    `import { SessionStore } from ${JSON.stringify(storeUrl)};
const store = new SessionStore(process.argv[1]);
const driver = store.readMeta("resume-session")?.driver;
const acquired = store.acquireLock("resume-session", "competing-runner");
if (acquired) store.releaseLock("resume-session", "competing-runner");
process.stdout.write(JSON.stringify({ driver, acquired }));`,
    root,
  ], { encoding: "utf8" });
  return JSON.parse(result) as { driver: AgentDriverKind | undefined; acquired: boolean };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}
const ACP_LIFECYCLE = {
  logout: true,
  loadSession: true,
  sessionList: true,
  sessionDelete: false,
  sessionResume: true,
  sessionClose: true,
};

function fakeClaudeProcess() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 123;
  child.kill = () => true;
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  return child;
}

function stored(root: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: "resume-session",
    agentId: "codex-native",
    workspaceId: "workspace",
    repoPath: root,
    worktreePath: null,
    driver: "codex-app-server",
    command: "codex",
    args: [],
    env: {},
    context: { kind: "native" },
    agentSessionId: "thread-persisted",
    status: "idle",
    title: "resume",
    config: {},
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    seq: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function launchSpec(root: string): SessionLaunchSpec {
  return {
    sessionId: "resume-session",
    agentId: "codex-native",
    workspaceId: "workspace",
    workspacePath: root,
    driver: "codex-app-server",
    command: "codex",
    args: [],
    env: {},
    context: { kind: "native" },
    useWorktree: false,
  };
}

function harness(
  metaOverrides: Partial<SessionMeta> = {},
  initializeGate: Promise<void> | ((launchIndex: number) => Promise<void>) = Promise.resolve(),
  closeGate: Promise<void> = Promise.resolve(),
  setConfig: (config: SessionConfig) => void | Promise<void> = () => {},
  prepareLaunch?: (
    meta: SessionMeta,
  ) => void | SessionLaunchPreparation | Promise<void | SessionLaunchPreparation>,
  steer?: Driver["steer"],
  maxConcurrentSessions = 4,
  promptTurn?: (text: string) => void | "refusal" | Promise<void | "refusal">,
  providerAuthRecovery?: ProviderAuthRecoveryController,
  acceptPrompt = true,
) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-resume-"));
  const store = new SessionStore(root);
  const { seq = 0, ...fields } = metaOverrides;
  store.create(stored(root, fields));
  for (let i = 0; i < seq; i++) store.appendEvent("resume-session", { kind: "agent_message", text: "prior" });
  if (seq) store.flush("resume-session");
  const sent: RunnerToControlPlane[] = [];
  const logs: string[] = [];
  const launches: Array<{ kind: AgentDriverKind; options: DriverOptions }> = [];
  const prompts: string[] = [];
  const disposals: Array<Parameters<Driver["dispose"]>[0]> = [];
  let cancelCalls = 0;
  let closes = 0;
  const authStatuses: Array<[
    string,
    { status?: "authenticated" | "unauthenticated"; capabilities?: Record<string, boolean> },
  ]> = [];
  let latestCallbacks: DriverCallbacks | null = null;
  const factory = (kind: AgentDriverKind, options: DriverOptions, callbacks: DriverCallbacks): Driver => {
    const launchIndex = launches.length;
    launches.push({ kind, options });
    latestCallbacks = callbacks;
    let id = options.resumeId ?? "thread-new";
    const gate = typeof initializeGate === "function" ? initializeGate(launchIndex) : initializeGate;
    const preparedCommands = new WeakSet<object>();
    return {
      get pid() { return undefined; },
      initialize: async () => {
        await gate;
        if (kind === "acp") callbacks.onAcpCapabilities?.(ACP_LIFECYCLE);
      },
      newSession: async () => id,
      agentSessionId: () => id,
      commandApproval: () => "available",
      prompt: async (text) => {
        prompts.push(text);
        if (acceptPrompt) callbacks.onPromptAccepted?.();
        const stop = await promptTurn?.(text);
        if (options.initialBackgroundTaskIds?.length || /consume queued background-task/i.test(text)) {
          callbacks.onBackgroundWork?.({ state: null, pendingTaskIds: [] });
        }
        return stop ?? "end_turn";
      },
      prepareCommand: (input) => {
        const prepared = {
          commandName: input.commandName,
          argumentText: input.argumentText,
          executionMode: "passthrough" as const,
        } as ReturnType<NonNullable<Driver["prepareCommand"]>>;
        preparedCommands.add(prepared);
        return prepared;
      },
      invokeCommand: async (prepared) => {
        assert.equal(preparedCommands.delete(prepared), true);
        return "end_turn";
      },
      setConfig,
      cancel: () => { cancelCalls += 1; },
      resolvePermission: () => false,
      ...(steer ? { steer } : {}),
      ...(kind === "acp" ? { close: async () => { closes += 1; await closeGate; return true; } } : {}),
      dispose: (options) => { disposals.push(options); },
    };
  };
  const manager = new SessionManager(
    (message) => sent.push(message),
    (message) => logs.push(message),
    store,
    "runner",
    undefined,
    factory,
    undefined,
    maxConcurrentSessions,
    (agentId, update) => authStatuses.push([agentId, update]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [],
    prepareLaunch,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    providerAuthRecovery,
  );
  return {
    root,
    store,
    sent,
    logs,
    launches,
    prompts,
    disposals,
    cancelCalls: () => cancelCalls,
    closes: () => closes,
    authStatuses,
    manager,
    factory,
    callbacks: () => latestCallbacks!,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

for (const mode of ["start", "resume", "queued recovery"] as const) {
  test(`${mode} keeps the prepared environment out of the session store`, async () => {
    const sessionId = "resume-session";
    const sentinel = randomUUID();
    const session = mode === "start" ? { agentSessionId: null }
      : mode === "queued recovery" ? { status: "running" as const } : {};
    let wroteIntoCache = false;
    const h = harness(session, undefined, undefined, undefined, (launch) => {
      launch.env = { TEST_LAUNCH_ENV: sentinel };
      wroteIntoCache = h.store.readMeta(sessionId)?.env.TEST_LAUNCH_ENV === sentinel;
    });
    const prompt = "Continue the conversation";
    try {
      h.store.flushAll(); // Begin each launch with no pending metadata delta.
      if (mode === "start") {
        assert.equal(await h.manager.start(launchSpec(h.root), prompt), true);
      } else if (mode === "resume") {
        assert.equal(h.manager.prompt(sessionId, prompt), true);
      } else {
        // Reuse the crash-recovery entry point with a known-unsubmitted prompt in its FIFO.
        (h.manager as any).active.set(sessionId, {
          sessionId, repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
          client: { dispose: () => {}, agentSessionId: () => "thread-persisted" },
          queue: [{ id: "queued", text: prompt, images: [] }],
        });
        exitActive(h.manager, sessionId, 1);
      }
      for (let turn = 0; turn < 10 && (h.prompts.length === 0 || h.store.readMeta(sessionId)?.status !== "idle"); turn++) {
        await tick();
      }
      assert.deepEqual(h.prompts, [prompt]);
      assert.equal(h.store.readMeta(sessionId)?.status, "idle");
      assert.equal(h.launches.length, 1);
      assert.equal(h.launches[0]?.options.resumeId, mode === "start" ? undefined : "thread-persisted");
      assert.equal(h.launches[0]?.options.env?.TEST_LAUNCH_ENV, sentinel, "the driver still receives the environment");
      assert.equal(wroteIntoCache, false, "launch preparation must not modify cached metadata");
      h.store.flushAll();
      const directory = join(h.root, sessionId);
      assert.deepEqual(h.store.readMeta(sessionId)?.env, {});
      assert.deepEqual(JSON.parse(readFileSync(join(directory, "meta.json"), "utf8")).env, {});
      for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        assert.equal(readFileSync(join(entry.parentPath, entry.name)).includes(sentinel), false, entry.name);
      }
    } finally {
      h.manager.shutdownAll();
      h.cleanup();
    }
  });
}

test("follow-up projection requires exact executing job ids and retains its durable queue time", () => {
  const h = harness({ driver: "claude-code", backgroundWorkState: "continuation_pending", backgroundJobs: [{
    id: "finished", parentTurnId: "parent", runnerId: "runner", workspaceId: null,
    context: { kind: "native" }, launchType: "shell", registeredAt: 100,
    terminalStatus: "completed", terminalObservedAt: 200, continuationRequired: true,
    continuationId: "continuation", continuationQueuedAt: 300,
  }] });
  try {
    Object.defineProperty(h.manager, "controlPlaneProtocolVersion", { value: () => 240 });
    const project = () => h.manager.snapshotForControlPlane(h.store.readMeta("resume-session")!).backgroundFollowUp;
    assert.deepEqual(project(), { state: "queued", queuedAt: 300, retryScheduled: false });
    assert.deepEqual(h.manager.sessionSnapshots().find((s) => s.id === "resume-session")?.backgroundFollowUp, project(),
      "reconnect hydration carries the same facts as runtime updates");
    const internals = h.manager as any;
    internals.active.set("resume-session", { running: true, currentBackgroundJobIds: ["unrelated"], toolCallIds: new Set() });
    h.store.patchMeta("resume-session", { status: "running" });
    assert.equal(project()?.state, "queued", "unrelated running work is not the follow-up");
    internals.active.get("resume-session").currentBackgroundJobIds = ["finished"];
    assert.deepEqual(project(), { state: "running", queuedAt: 300 });
    internals.active.clear();
    h.store.patchMeta("resume-session", { status: "idle", config: { costBudgetUsd: 1 }, costUsd: 1 });
    assert.deepEqual(project(), { state: "blocked", blocker: "budget", queuedAt: 300, retryScheduled: false });
    assert.deepEqual(h.manager.sessionSnapshots().find((s) => s.id === "resume-session")?.backgroundFollowUp, project());
    h.store.patchMeta("resume-session", { backgroundWorkState: undefined });
    assert.equal(project(), null);
    Object.defineProperty(h.manager, "controlPlaneProtocolVersion", { value: () => 239 });
    assert.equal(h.manager.snapshotForControlPlane(h.store.readMeta("resume-session")!).backgroundFollowUp, undefined);
  } finally { (h.manager as any).active.clear(); h.manager.shutdownAll(); h.cleanup(); }
});

function queuedFollowUpHarness(overrides: Partial<SessionMeta> = {}) {
  const h = harness({ driver: "claude-code", backgroundWorkState: "continuation_pending", backgroundJobs: [{
    id: "finished", parentTurnId: "parent", runnerId: "runner", workspaceId: null,
    context: { kind: "native" }, launchType: "shell", registeredAt: 100,
    terminalStatus: "completed", terminalObservedAt: 200, continuationRequired: true,
    continuationId: "continuation", continuationQueuedAt: 300,
  }], ...overrides });
  Object.defineProperty(h.manager, "controlPlaneProtocolVersion", { value: () => 240 });
  return h;
}

test("follow-up retry display clears on firing and cancellation, and excludes immediate first attempts", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = queuedFollowUpHarness();
  const internals = h.manager as any;
  try {
    internals.active.set("resume-session", { running: true, queue: [{ backgroundJobIds: ["finished"] }], toolCallIds: new Set() });
    const last = () => h.sent.filter((m) => m.type === "session_runtime_updated").at(-1)?.snapshot.backgroundFollowUp;
    internals.scheduleBackgroundContinuation("resume-session", 0);
    assert.equal(last()?.retryScheduled, false, "the initial attempt is not a retry");
    t.mock.timers.tick(0);
    assert.equal(last()?.retryScheduled, false);
    internals.scheduleBackgroundContinuation("resume-session", 30_000);
    assert.equal(last()?.retryScheduled, true);
    t.mock.timers.tick(30_000);
    assert.equal(last()?.retryScheduled, false, "a queued prompt does not leave a fictional retry timer");
    internals.scheduleBackgroundContinuation("resume-session", 30_000);
    internals.cancelBackgroundContinuationTimer("resume-session");
    assert.equal(last()?.retryScheduled, false, "cancellation republishes the clear");
  } finally { internals.active.clear(); h.manager.shutdownAll(); h.cleanup(); }
});

test("follow-up execution display publishes at turn start before provider acceptance", () => {
  const h = queuedFollowUpHarness();
  const internals = h.manager as any;
  try {
    internals.active.set("resume-session", { running: true, currentBackgroundJobIds: ["finished"], toolCallIds: new Set() });
    internals.emitStatus("resume-session", "running");
    const last = h.sent.filter((m) => m.type === "session_runtime_updated").at(-1);
    assert.equal(last?.snapshot.backgroundFollowUp?.state, "running");
    assert.equal(h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.continuationAcceptedAt, undefined,
      "displaying execution never invents provider acceptance");
  } finally { internals.active.clear(); h.manager.shutdownAll(); h.cleanup(); }
});

test("a held follow-up publishes once per retry interval without a transient scheduling clear", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = queuedFollowUpHarness({ config: { costBudgetUsd: 1 }, costUsd: 1 });
  const internals = h.manager as any;
  try {
    void internals.runBackgroundContinuation("resume-session");
    const updates = () => h.sent.filter((m) => m.type === "session_runtime_updated");
    assert.equal(updates().length, 1);
    assert.equal(updates()[0]!.snapshot.backgroundFollowUp?.retryScheduled, true);
    t.mock.timers.tick(30_000);
    assert.equal(updates().length, 2);
    assert.equal(updates()[1]!.snapshot.backgroundFollowUp?.retryScheduled, true);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

function exitActive(manager: SessionManager, sessionId: string, code: number | null): void {
  const internals = manager as any;
  const client = internals.active.get(sessionId)?.client;
  assert.ok(client, `expected an active provider for ${sessionId}`);
  internals.onExit(sessionId, code, client);
}

test("startup repairs historical TaskStop rows without artifacts, aggregate state, or paid recovery", async () => {
  const job = { id: "historical", parentTurnId: "unknown", runnerId: "runner", workspaceId: "workspace",
    context: { kind: "native" as const }, launchType: "workflow" as const, registeredAt: 1 };
  const h = harness({ driver: "claude-code", agentId: "claude-code", command: "claude",
    agentSessionId: "provider-history", backgroundJobs: [job, { ...job, id: "unresolved" }, {
      ...job, id: "already-submitted", terminalStatus: "completed", terminalObservedAt: 2,
      continuationRequired: true, continuationId: "old-continuation", continuationSubmittedAt: 3,
    }] });
  try {
    h.manager.setDetachedClaudeEnvironment(() => ({ HOME: h.root, TMPDIR: h.root }));
    const projects = join(h.root, ".claude", "projects", claudeProjectPathKey(h.root));
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, "provider-history.jsonl"), [
      { type: "assistant", message: { content: [
        { type: "tool_use", id: "stop", name: "TaskStop", input: { task_id: "historical" } },
      ] } },
      { type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "stop", content: JSON.stringify({
          task_id: "historical", message: "Successfully stopped task: historical",
        }) },
      ] } },
    ].map((record) => JSON.stringify(record)).join("\n"));
    h.manager.reconcileStore();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const first = h.store.readMeta("resume-session")!;
    assert.equal(first.backgroundJobs?.[0]?.terminalStatus, "killed");
    assert.equal(first.backgroundJobs?.[0]?.continuationRequired, false);
    assert.ok(first.backgroundJobs?.[0]?.assistantResultPersistedAt);
    assert.equal(first.backgroundJobs?.[1]?.terminalStatus, undefined, "unresolved work survives");
    assert.equal(first.backgroundJobs?.[2]?.continuationSubmittedAt, 3);
    assert.equal(first.backgroundWorkState, undefined, "unverified history is not live running proof");
    assert.equal(first.orphanedWork, undefined);
    assert.deepEqual(h.prompts, []);
    assert.deepEqual(h.launches, []);
    assert.ok(h.sent.some((message) => message.type === "session_runtime_updated" &&
      message.snapshot.backgroundJobs?.some((record) => record.id === "historical" && record.terminalStatus === "killed")));
    const log = h.logs.map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .find((record) => record?.event === "historical_claude_jobs_reconciled");
    assert.equal(log?.entryPoint, "startup");
    assert.equal(log?.reconciledJobs, 1);
    assert.equal(log?.unresolvedJobs, 1);
    assert.equal(typeof log?.correlationId, "string");
    h.manager.reconcileStore();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.terminalObservedAt,
      first.backgroundJobs?.[0]?.terminalObservedAt, "repeated inspection is idempotent");
    assert.deepEqual(h.prompts, [], "no automatic resubmission");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

for (const entryPoint of ["startup", "reconnect", "recovery_request"] as const) {
  for (const unresolved of ["none", "orphan", "historical"] as const) test(`${entryPoint} preserves orphan recovery for a stopped task and held sibling (${unresolved} unresolved work)`, async () => {
    const job = { id: "stopped", parentTurnId: "known-parent", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" as const }, launchType: "workflow" as const, registeredAt: 1 };
    const pending = unresolved === "orphan" ? ["stopped", "unresolved"] : ["stopped"];
    const h = harness({ driver: "claude-code", agentId: "claude-code", command: "claude",
      agentSessionId: "mixed-history", backgroundWorkState: "orphaned", pendingBackgroundTaskIds: pending,
      orphanedWork: { pendingTaskIds: pending, markedAt: 10, reason: "process_exit" },
      config: { costBudgetUsd: 1 }, costUsd: 1,
      backgroundJobs: [job, { ...job, id: "held", terminalStatus: "completed", terminalObservedAt: 2,
        continuationRequired: true }, ...(unresolved !== "none" ? [{ ...job, id: "unresolved" }] : [])] });
    try {
      h.manager.setDetachedClaudeEnvironment(() => ({ HOME: h.root, TMPDIR: h.root }));
      const projects = join(h.root, ".claude", "projects", claudeProjectPathKey(h.root));
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, "mixed-history.jsonl"), [
        { type: "assistant", message: { content: [
          { type: "tool_use", id: "stop", name: "TaskStop", input: { task_id: "stopped" } },
        ] } },
        { type: "user", message: { content: [
          { type: "tool_result", tool_use_id: "stop", content: JSON.stringify({
            task_id: "stopped", message: "Successfully stopped task: stopped",
          }) },
        ] } },
      ].map((record) => JSON.stringify(record)).join("\n"));
      if (entryPoint === "startup") h.manager.reconcileStore();
      else if (entryPoint === "reconnect") h.manager.recoverAllOrphanedWork();
      else h.manager.recoverOrphanedWork("resume-session");
      await tick();
      await shortDelay();
      const current = h.store.readMeta("resume-session")!;
      const stopped = current.backgroundJobs!.find((record) => record.id === "stopped")!;
      const held = current.backgroundJobs!.find((record) => record.id === "held")!;
      assert.equal(stopped.terminalStatus, "killed");
      assert.equal(stopped.continuationRequired, false);
      assert.ok(stopped.assistantResultPersistedAt);
      if (unresolved !== "none") {
        assert.equal(current.backgroundWorkState, unresolved === "orphan" ? "orphaned" : undefined,
          "unresolved work must retain honest recovery ownership, without invented running proof");
        assert.deepEqual(current.orphanedWork?.pendingTaskIds, unresolved === "orphan" ? ["unresolved"] : undefined);
        assert.equal(held.continuationId, undefined, "unfinished siblings still hold delivery");
      } else {
        assert.ok(held.continuationId, "a pending result must have a real queued continuation");
        assert.ok(held.continuationQueuedAt);
        assert.equal(current.backgroundWorkState, "continuation_pending");
        assert.equal(current.orphanedWork, undefined);
      }
      assert.deepEqual(h.prompts, [], "receipt repair never bypasses the spending hold");
      assert.deepEqual(h.launches, []);
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  });
}

for (const mode of ["budget", "request", "adopted", "history", "auth", "explicit_read_only"] as const) {
  for (const pendingCase of ["missing", "omitted", "covered"] as const) test(`${mode} repairs historical stops with ${pendingCase} pending ids without losing orphan ownership`, async () => {
    const job = { id: "stopped", parentTurnId: "known-parent", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" as const }, launchType: "workflow" as const, registeredAt: 1 };
    const pending = pendingCase === "missing" ? ["unknown"] : pendingCase === "covered" ? ["stopped"] : ["unresolved"];
    const h = harness({ driver: "claude-code", agentId: "claude-code", command: "claude",
      agentSessionId: "incomplete-history", backgroundWorkState: mode === "explicit_read_only" || mode === "request" ? "orphaned" : "running",
      ...(mode === "explicit_read_only" || mode === "request" ? {
        pendingBackgroundTaskIds: mode === "request" && pendingCase === "missing" ? [] : pending,
        orphanedWork: { pendingTaskIds: pending, markedAt: 10, reason: "process_exit" as const },
      } : pendingCase !== "missing" ? { pendingBackgroundTaskIds: pending } : {}),
      ...(mode === "budget" || mode === "request" ? { config: { costBudgetUsd: 1 }, costUsd: 1 } : {}),
      ...(mode === "adopted" ? { adopted: true } : {}),
      ...(mode === "auth" ? { providerCredentialScopeId: "test-scope", providerAuthBlock: {
        version: 1 as const, recoveryId: "auth-recovery", credentialScopeId: "test-scope", detectedAt: 1,
        phase: "turn" as const, delivery: "uncertain" as const, canStartLogin: false, configuredCredential: false,
      } } : {}),
      ...(mode === "history" ? { providerHistoryBlock: { version: 1 as const,
        reason: "oversized_tool_call" as const, detectedAt: 1, detail: { field: "arguments" } } } : {}),
      backgroundJobs: [job, { ...job, id: "held", terminalStatus: "completed", terminalObservedAt: 2,
        continuationRequired: true }, { ...job, id: "retired", parentTurnId: "retired-parent", restartedAt: 5 },
        ...(pendingCase === "omitted" ? [{ ...job, id: "unresolved", parentTurnId: "other-parent" }] : [])] });
    try {
      h.manager.setDetachedClaudeEnvironment(() => ({ HOME: h.root, TMPDIR: h.root }));
      const projects = join(h.root, ".claude", "projects", claudeProjectPathKey(h.root));
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, "incomplete-history.jsonl"), ["stopped", "retired"].flatMap((id) => [
        { type: "assistant", message: { content: [
          { type: "tool_use", id: `stop-${id}`, name: "TaskStop", input: { task_id: id } },
        ] } },
        { type: "user", message: { content: [
          { type: "tool_result", tool_use_id: `stop-${id}`, content: JSON.stringify({
            task_id: id, message: `Successfully stopped task: ${id}`,
          }) },
        ] } },
      ]).map((record) => JSON.stringify(record)).join("\n"));
      const recover = () => mode === "explicit_read_only"
        ? h.manager.recoverOrphanedWork("resume-session", false)
        : mode === "request" ? h.manager.recoverOrphanedWork("resume-session") : h.manager.reconcileStore();
      recover();
      await tick();
      await shortDelay();
      const current = h.store.readMeta("resume-session")!;
      const stopped = current.backgroundJobs!.find((record) => record.id === "stopped")!;
      const held = current.backgroundJobs!.find((record) => record.id === "held")!;
      assert.equal(stopped.terminalStatus, "killed", "retained rows must be inspected even when absent from pending ids");
      assert.equal(stopped.continuationRequired, false);
      assert.ok(stopped.assistantResultPersistedAt);
      assert.equal(stopped.continuationId, undefined);
      assert.deepEqual(current.orphanedWork?.pendingTaskIds, pendingCase === "covered" ? undefined : pending,
        "only confirmed stops leave orphan ownership; unknown or unresolved work remains");
      assert.equal(current.backgroundJobs!.find((record) => record.id === "retired")!.terminalStatus, undefined,
        "a replaced conversation's unfinished row is not reconciled");
      if (mode === "budget" || mode === "request") {
        assert.ok(held.continuationId, "normal recovery queues the sibling unblocked by authoritative stop proof");
        assert.ok(held.continuationQueuedAt);
      } else {
        assert.equal(held.continuationId, undefined, "read-only repair cannot queue a return turn");
        assert.equal(current.backgroundWorkState, pendingCase === "covered" ? undefined : "orphaned",
          "read-only repair must not invent a pending return step");
      }
      recover();
      await tick();
      await shortDelay();
      assert.equal(h.store.readMeta("resume-session")!.backgroundJobs!.find((record) => record.id === "held")!.continuationId,
        held.continuationId, "repeat repair cannot duplicate the continuation");
      assert.deepEqual(h.launches, [], "neither a spending hold nor read-only recovery permits paid replay");
      assert.deepEqual(h.prompts, []);
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  });
}

test("provider auth failure stops the turn, parks exact recovery context, and holds FIFO until explicit retry", async () => {
  let h!: ReturnType<typeof harness>;
  let attempts = 0;
  let completions = 0;
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "auth-blocked-command",
    queued: () => {}, started: () => {}, completed: () => { completions += 1; }, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  h = harness({
    driver: "claude-code",
    agentId: "claude-native",
    command: "claude",
    context: { kind: "wsl", distro: "Ubuntu" },
    agentSessionId: "claude-session",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    attempts += 1;
    if (attempts === 1) {
      h.manager.prompt("resume-session", "queued before sign-in");
      h.callbacks().onAuthenticationFailure?.();
    }
  }, {
    describe: () => null,
    revalidate: async () => ({ status: "unknown" }),
    startLogin: async () => "failed",
    cancel: () => false,
  });
  try {
    h.manager.prompt("resume-session", "first attempt", [], undefined, undefined, durable);
    await tick();
    await tick();

    const blocked = h.store.readMeta("resume-session")!;
    assert.equal(h.cancelCalls(), 1, "the provider retry loop is cancelled immediately");
    assert.equal(blocked.status, "input_required");
    assert.equal(blocked.pendingApproval?.kind, "authentication");
    assert.deepEqual(blocked.pendingApproval?.options.map((option) => option.name), ["Dismiss Recovery"]);
    assert.equal(blocked.pendingApproval?.title, "Authentication Required — Claude Code");
    assert.match(blocked.pendingApproval?.context?.input ?? "", /Provider: Claude Code/);
    assert.match(blocked.pendingApproval?.context?.input ?? "", /Machine: WSL distribution Ubuntu/);
    assert.match(blocked.pendingApproval?.context?.input ?? "", /Location:/);
    assert.equal((blocked.pendingApproval?.context?.input ?? "").includes(h.root), false, "repo paths stay runner-local");
    assert.match(blocked.pendingApproval?.context?.input ?? "", /Run `claude auth login`/);
    assert.deepEqual(h.prompts, ["first attempt"], "known-unsubmitted FIFO work remains held");
    assert.deepEqual(h.authStatuses, [["claude-native", { status: "unauthenticated" }]]);
    assert.deepEqual(failures, []);
    assert.equal(completions, 1, "a provider-completed turn is not rewritten as undelivered");

    h.manager.prompt("resume-session", "explicit retry after sign-in");
    await tick();
    await tick();
    assert.deepEqual(h.prompts, ["first attempt", "queued before sign-in", "explicit retry after sign-in"]);
    assert.equal(h.store.readMeta("resume-session")?.status, "idle");
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("runtime authentication recovery stays silent until the shared probe settles", async () => {
  const probe = deferred<{ status: "authenticated"; identityId: string }>();
  let h!: ReturnType<typeof harness>;
  let probes = 0;
  let turns = 0;
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ++probes === 1
      ? { status: "authenticated", identityId: "account-a" }
      : probe.promise,
    startLogin: async () => "failed",
    cancel: () => false,
  };
  h = harness({ driver: "claude-code", command: "claude" }, Promise.resolve(), Promise.resolve(),
    () => {}, undefined, undefined, 4, async () => {
      if (++turns === 1) h.callbacks().onAuthenticationFailure?.();
    }, controller);
  try {
    h.manager.prompt("resume-session", "possibly delivered");
    for (let i = 0; i < 5; i += 1) await tick();
    assert.equal(probes, 2);
    assert.ok(h.store.readMeta("resume-session")?.providerAuthBlock);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    assert.equal(h.sent.some((message) => message.type === "session_status" && message.status === "input_required"), false);
    h.manager.prompt("resume-session", "must not cross the probe");
    await tick();
    assert.deepEqual(h.prompts, ["possibly delivered"]);
    probe.resolve({ status: "authenticated", identityId: "account-a" });
    for (let i = 0; i < 10; i += 1) await shortDelay();
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.deepEqual(h.prompts, ["possibly delivered", PROVIDER_RETRY_CONTINUATION], "recovery continues history without replaying uncertain input");
    assert.equal(h.store.readEvents("resume-session").some((event) =>
      event.payload.kind === "permission_request" || event.payload.kind === "permission_resolved"), false);
    assert.equal(h.sent.some((message) => message.type === "session_status" && message.status === "input_required"), false);
    assert.equal(h.manager.prompt("resume-session", "retry after recovery"), true);
    for (let i = 0; i < 5; i += 1) await tick();
    assert.deepEqual(h.prompts, ["possibly delivered", PROVIDER_RETRY_CONTINUATION, "retry after recovery"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const state of ["automatic", "manual", "local-card", "shared-card"] as const) {
  test(`blocked durable prompt is visibly queued during ${state} recovery`, async () => {
    const probe = deferred<{ status: "unauthenticated" }>();
    const scope = { id: "scope-a", provider: "claude" as const, canStartLogin: false, configuredCredential: false };
    const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, {
      describe: () => scope,
      revalidate: async () => probe.promise,
      startLogin: async () => "failed",
      cancel: () => false,
    });
    const queued: Array<[string, string | undefined]> = [];
    const lifecycle: DurableCommandLifecycle = {
      commandId: `blocked-${state}`,
      queued: (message, code) => queued.push([message, code]),
      started: () => assert.fail("blocked work must not be started"),
      completed: () => assert.fail("blocked work must not be completed"),
      uncertain: () => assert.fail("blocked work has known non-delivery"),
      failed: () => assert.fail("known-undelivered blocked work must remain queued"),
    };
    try {
      const manager = h.manager as any;
      if (state === "shared-card") {
        h.store.create(stored(h.root, { sessionId: "private-peer", title: "Private peer title" }));
        manager.parkProviderAuthentication(h.store.readMeta("private-peer"), scope, "turn", "uncertain");
      }
      manager.parkProviderAuthentication(h.store.readMeta("resume-session"), scope, "turn", "uncertain", false,
        state === "automatic" || state === "manual");
      if (state === "automatic") manager.revalidateProviderAuthenticationSilently(scope.id);
      if (state === "manual") manager.providerAuthOperations.add(scope.id);
      const approvalsBefore = h.store.listSessions().filter((meta) => meta.pendingApproval).length;
      const attentionBefore = h.sent.filter((message) => message.type === "session_status" && message.status === "input_required").length;
      assert.equal(h.manager.prompt("resume-session", "new blocked prompt", [], undefined, undefined, lifecycle), true);
      assert.deepEqual(h.prompts, []);
      assert.equal(queued.length, 1);
      assert.equal(queued[0]![1], "PROVIDER_AUTHENTICATION_REQUIRED");
      assert.match(queued[0]![0], /queued.*authentication|authentication.*queued/iu);
      assert.deepEqual(
        h.store.readMeta("resume-session")?.providerAuthBlock?.durableRetries?.map((retry) => ({
          commandId: retry.commandId,
          text: retry.text,
        })),
        [{ commandId: `blocked-${state}`, text: "new blocked prompt" }],
      );
      assert.equal(h.manager.prompt("resume-session", "non-durable blocked prompt"), false);
      const stderr = h.store.readEvents("resume-session").map((event) => event.payload)
        .filter((payload) => payload.kind === "stderr").at(-1);
      assert.ok(stderr?.kind === "stderr");
      assert.match(stderr.text, /This prompt was not submitted/);
      assert.match(stderr.text, /retry this prompt/i);
      if (state === "automatic") {
        assert.match(stderr.text, /checked automatically/);
        assert.doesNotMatch(stderr.text, /Retry|Inbox/);
      } else if (state === "manual") {
        assert.match(stderr.text, /recovery is in progress/);
        assert.doesNotMatch(stderr.text, /Retry|Inbox/);
      } else if (state === "local-card") {
        assert.match(stderr.text, /this session's Authentication Required card/);
        assert.match(stderr.text, /Retry/);
      } else {
        assert.match(stderr.text, /In Inbox/);
        assert.match(stderr.text, /ask the runner owner/);
        assert.doesNotMatch(stderr.text, /private-peer|Private peer title|scope-a/);
      }
      assert.equal(h.store.listSessions().filter((meta) => meta.pendingApproval).length, approvalsBefore);
      if (state !== "local-card") {
        assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
        assert.equal(h.sent.filter((message) => message.type === "session_status" && message.status === "input_required").length,
          attentionBefore, "rejection cannot introduce another attention notification");
      }
    } finally {
      probe.resolve({ status: "unauthenticated" });
      h.manager.shutdownAll();
      await tick();
      h.cleanup();
    }
  });
}

test("silent authentication recovery waits for initialization to retain the unsubmitted prompt", async () => {
  const initialization = deferred<void>();
  const h = harness({ driver: "claude-code", command: "claude" },
    (index) => index === 0 ? initialization.promise.then(() => { throw new Error("authentication initialization failed"); }) : Promise.resolve(),
    Promise.resolve(), () => {}, undefined, undefined, 4, undefined, {
      describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
      revalidate: async () => ({ status: "authenticated", identityId: "account-a" }),
      startLogin: async () => "failed",
      cancel: () => false,
    });
  try {
    h.manager.prompt("resume-session", "retain this initial prompt");
    for (let i = 0; i < 20 && h.launches.length === 0; i += 1) await shortDelay();
    h.callbacks().onAuthenticationFailure?.();
    for (let i = 0; i < 5; i += 1) await shortDelay();
    assert.ok(h.store.readMeta("resume-session")?.providerAuthBlock,
      "a successful probe cannot clear the block before launch bookkeeping settles");
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    initialization.resolve();
    for (let i = 0; i < 40 && h.prompts.length === 0; i += 1) await shortDelay();
    assert.deepEqual(h.prompts, ["retain this initial prompt"]);
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.ok(h.store.readMeta("resume-session")?.providerAuthRetryAttemptedRecoveryId);
    assert.equal(h.store.readEvents("resume-session").some((event) => event.payload.kind === "permission_request"), false);
  } finally {
    initialization.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("silent authentication recovery stops after a repeated initialization failure", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({ driver: "claude-code", command: "claude" },
    () => Promise.resolve().then(() => {
      h.callbacks().onAuthenticationFailure?.();
      throw new Error("provider initialization remains unauthenticated");
    }), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, {
      describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
      revalidate: async () => ({ status: "authenticated", identityId: "account-a" }),
      startLogin: async () => "failed",
      cancel: () => false,
    });
  try {
    h.manager.prompt("resume-session", "bounded automatic retry");
    for (let i = 0; i < 40 && !h.store.readMeta("resume-session")?.pendingApproval; i += 1) await shortDelay();
    assert.equal(h.launches.length, 2, "only one automatic relaunch is allowed before provider acceptance");
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.kind, "authentication");
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock?.retry?.text, "bounded automatic retry");
    for (let i = 0; i < 5; i += 1) await shortDelay();
    assert.equal(h.launches.length, 2);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("silent authentication preparation timeout surfaces recovery and fences the late probe", async (context) => {
  const preparation = deferred<void>();
  let probes = 0;
  const scope = { id: "scope-a", provider: "claude" as const, canStartLogin: false, configuredCredential: false };
  const h = harness({ providerCredentialIdentityId: "account-a" }, Promise.resolve(), Promise.resolve(),
    () => {}, () => preparation.promise, undefined, 4, undefined, {
      describe: () => scope,
      revalidate: async () => { probes += 1; return { status: "authenticated", identityId: "account-a" }; },
      startLogin: async () => "failed",
      cancel: () => false,
    });
  try {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const manager = h.manager as any;
    manager.parkProviderAuthentication(h.store.readMeta("resume-session"), scope, "turn", "uncertain", false, true);
    manager.revalidateProviderAuthenticationSilently(scope.id);
    await tick();
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    context.mock.timers.tick(20_000);
    await tick();
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.kind, "authentication");
    preparation.resolve();
    await tick();
    assert.equal(probes, 0, "timed-out preparation cannot start a late probe or clear the surfaced block");
    assert.ok(h.store.readMeta("resume-session")?.providerAuthBlock);
  } finally {
    preparation.resolve();
    context.mock.timers.reset();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a healthy turn re-arms silent authentication recovery without an acceptance callback", async () => {
  let probes = 0;
  const h = harness({ providerCredentialScopeId: "scope-a" }, Promise.resolve(), Promise.resolve(),
    () => {}, undefined, undefined, 4, undefined, {
      describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: false, configuredCredential: false }),
      revalidate: async () => { probes += 1; return { status: "authenticated", identityId: "account-a" }; },
      startLogin: async () => "failed",
      cancel: () => false,
    }, false);
  try {
    (h.manager as any).providerAuthAutomaticAttempted.add("scope-a");
    h.manager.prompt("resume-session", "healthy turn without acceptance callback");
    for (let i = 0; i < 10; i += 1) await shortDelay();
    h.callbacks().onAuthenticationFailure?.();
    for (let i = 0; i < 5; i += 1) await shortDelay();
    assert.equal(probes, 2, "successful turn completion permits a later silent probe");
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const removal of ["delete", "history-failure"] as const) {
  test(`authentication card ownership transfers after ${removal}`, async () => {
    const scope = { id: "scope-a", provider: "claude" as const, canStartLogin: false, configuredCredential: false };
    const h = harness();
    try {
      h.store.create(stored(h.root, { sessionId: "shared" }));
      const manager = h.manager as any;
      for (const id of ["resume-session", "shared"]) {
        manager.parkProviderAuthentication(h.store.readMeta(id), scope, "turn", "uncertain");
      }
      const owner = h.store.listSessions().find((meta) => meta.pendingApproval?.kind === "authentication")!;
      if (removal === "delete") await h.manager.delete(owner.sessionId);
      else manager.failHistoryIntegrity(owner.sessionId, new Error("history unavailable"));
      const remaining = h.store.listSessions().filter((meta) => meta.pendingApproval?.kind === "authentication");
      assert.equal(remaining.length, 1);
      assert.notEqual(remaining[0]!.sessionId, owner.sessionId);
    } finally {
      h.manager.shutdownAll();
      h.cleanup();
    }
  });
}

for (const outcome of ["authenticated", "unauthenticated", "unknown", "wrong-account"] as const) {
  test(`shared authentication burst coalesces sessions when probe is ${outcome}`, async () => {
    const probe = deferred<{ status: "authenticated" | "unauthenticated" | "unknown"; identityId?: string }>();
    let probes = 0;
    let recovered = false;
    const scope = { id: "scope-a", provider: "claude" as const, canStartLogin: false, configuredCredential: false };
    const h = harness({ providerCredentialIdentityId: "account-a" }, Promise.resolve(), Promise.resolve(),
      () => {}, undefined, undefined, 4, undefined, {
        describe: () => scope,
        revalidate: async () => {
          probes += 1;
          return recovered ? { status: "authenticated", identityId: "account-a" } : probe.promise;
        },
        startLogin: async () => "failed",
        cancel: () => false,
      });
    try {
      h.store.create(stored(h.root, { sessionId: "shared", providerCredentialIdentityId: "account-a" }));
      const manager = h.manager as any;
      for (const id of ["resume-session", "shared"]) {
        manager.parkProviderAuthentication(h.store.readMeta(id), scope, "turn", "uncertain", false, true);
        manager.revalidateProviderAuthenticationSilently(scope.id);
      }
      await tick();
      assert.equal(probes, 1);
      assert.equal(h.store.listSessions().filter((meta) => meta.pendingApproval).length, 0);
      probe.resolve(outcome === "wrong-account"
        ? { status: "authenticated", identityId: "account-b" }
        : { status: outcome, identityId: "account-a" });
      await tick();
      await tick();
      const cards = h.store.listSessions().filter((meta) => meta.pendingApproval?.kind === "authentication");
      assert.equal(cards.length, outcome === "authenticated" ? 0 : 1);
      assert.equal(h.store.listSessions().filter((meta) => meta.providerAuthBlock).length,
        outcome === "authenticated" ? 0 : 2);
      assert.equal(h.sent.filter((message) => message.type === "session_status" && message.status === "input_required").length,
        outcome === "authenticated" ? 0 : 1, "only the owner can trigger an authentication push");
      if (outcome === "unauthenticated") {
        const peer = h.store.listSessions().find((meta) => meta.sessionId !== cards[0]!.sessionId)!;
        assert.equal(h.manager.prompt(peer.sessionId, "blocked after failed probe"), false);
        const guidance = h.store.readEvents(peer.sessionId).map((event) => event.payload)
          .filter((payload) => payload.kind === "stderr").at(-1);
        assert.ok(guidance?.kind === "stderr");
        assert.match(guidance.text, /In Inbox/);
        assert.doesNotMatch(guidance.text, /checked automatically/);
        recovered = true;
        h.manager.resolvePermission(cards[0]!.sessionId, cards[0]!.pendingApproval!.requestId, "auth:revalidate");
        for (let i = 0; i < 5; i += 1) await tick();
        assert.equal(h.store.listSessions().filter((meta) => meta.providerAuthBlock || meta.pendingApproval).length, 0);
        assert.equal(["resume-session", "shared"].flatMap((id) => h.store.readEvents(id)).filter((event) =>
          event.payload.kind === "permission_resolved").length, 1, "only the surfaced card gets a resolution");
      }
      if (outcome === "unknown") {
        // Stopping the card owner must expose recovery for the surviving blocked session.
        h.manager.stop(cards[0]!.sessionId);
        assert.equal(h.store.listSessions().filter((meta) => meta.pendingApproval?.kind === "authentication").length, 1);
      }
    } finally {
      h.manager.shutdownAll();
      h.cleanup();
    }
  });
}

test("app-server authentication recheck resumes the held FIFO without another prompt", async () => {
  let h!: ReturnType<typeof harness>;
  let attempts = 0;
  let rechecks = 0;
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ++rechecks === 2
      ? { status: "unauthenticated" }
      : { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "failed",
    cancel: () => false,
  };
  h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    attempts += 1;
    if (attempts === 1) {
      h.manager.prompt("resume-session", "held while signed out");
      h.callbacks().onAuthenticationFailure?.();
    }
  }, controller);
  try {
    h.manager.prompt("resume-session", "first attempt");
    await tick();
    await tick();
    h.callbacks().onExit(1);
    await tick();
    await tick();

    assert.equal(h.store.readMeta("resume-session")?.status, "input_required");
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.kind, "authentication");
    assert.equal(h.launches.length, 1, "auth-blocked exit must not relaunch automatically");
    assert.deepEqual(h.prompts, ["first attempt"]);
    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), true);

    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 20 && h.prompts.length < 2; index += 1) await shortDelay();
    assert.equal(h.launches.length, 2);
    assert.deepEqual(h.prompts, ["first attempt", "held while signed out"]);
    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), false);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a stale background continuation racing recovery admission must not drop the retained retry", async () => {
  const observations = [
    { status: "unauthenticated" as const },
    { status: "authenticated" as const, identityId: "account-a" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "completed",
    cancel: () => false,
  };
  let holdAdmission = false;
  let releaseAdmission!: () => void;
  const admissionGate = new Promise<void>((resolve) => { releaseAdmission = resolve; });
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, async () => {
    // Holds the retained retry's launch inside its pre-active admission window (before
    // active.set). The recheck relaunch that clears the block still has the block present at
    // prepareLaunch time and must pass through, or recovery itself would deadlock.
    if (holdAdmission && !h.store.readMeta("resume-session")?.providerAuthBlock) await admissionGate;
  }, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "retained before provider submission");
    await tick();
    await tick();
    const blocked = h.store.readMeta("resume-session")!;
    assert.equal(blocked.providerAuthBlock?.delivery, "not_delivered");
    assert.equal(blocked.providerAuthBlock?.retry?.text, "retained before provider submission");

    // A continuation queued before the auth block: its ORPHAN_RECOVERY_RETRY_MS timer survives
    // the block, so the equivalent of a stale firing can land inside the recovery window.
    h.store.patchMeta("resume-session", {
      backgroundJobs: [{
        id: "job-1", parentTurnId: "turn-1", runnerId: "runner", workspaceId: null,
        context: { kind: "native" }, launchType: "agent", registeredAt: 1,
        terminalStatus: "completed", terminalObservedAt: 2,
        continuationRequired: true, continuationQueuedAt: 3, continuationId: "bgcont-1",
      }],
    });

    holdAdmission = true;
    const requestId = blocked.pendingApproval!.requestId;
    h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = h.manager as any;
    for (let index = 0; index < 200 && !(internals.preLaunchAdmissionGenerations.has("resume-session") &&
        !internals.active.has("resume-session")); index += 1) {
      await shortDelay();
    }
    assert.ok(internals.preLaunchAdmissionGenerations.has("resume-session") &&
      !internals.active.has("resume-session"), "the pre-active admission window is held open");

    // The stale timer body fires inside the retained retry's held admission window.
    await internals.runBackgroundContinuation("resume-session");
    const queued = () => (internals.preLaunchQueues.get("resume-session") ?? []) as Array<{ text: string }>;
    assert.equal(queued().filter((prompt) => /background/i.test(prompt.text)).length, 1,
      "the continuation merged into the pre-launch queue instead of competing");
    // A retry-interval refiring while the merged prompt still sits pre-launch must dedup, not
    // stack. Mutate the job summary first so the refired prompt TEXT differs — dedup must key on
    // the job ids, not on an identical prompt string.
    h.store.patchMeta("resume-session", {
      backgroundJobs: [{
        id: "job-1", parentTurnId: "turn-1", runnerId: "runner", workspaceId: null,
        context: { kind: "native" }, launchType: "agent", registeredAt: 1,
        terminalStatus: "completed", terminalObservedAt: 99,
        continuationRequired: true, continuationQueuedAt: 3, continuationId: "bgcont-1",
      }],
    });
    await internals.runBackgroundContinuation("resume-session");
    assert.equal(queued().filter((prompt) => /background/i.test(prompt.text)).length, 1,
      "a refired continuation deduplicates against the pre-launch queue");

    releaseAdmission();
    for (let index = 0; index < 200 && !h.prompts.some((text) => /background/i.test(text)); index += 1) {
      await shortDelay();
    }
    const retryIndex = h.prompts.indexOf("retained before provider submission");
    const continuationIndex = h.prompts.findIndex((text) => /background/i.test(text));
    assert.notEqual(retryIndex, -1,
      "the retained foreground retry survives a stale continuation racing its admission");
    assert.notEqual(continuationIndex, -1, "the merged continuation is still delivered, not dropped");
    assert.ok(retryIndex < continuationIndex,
      "the retained retry keeps its FIFO ordinal ahead of the continuation");
    assert.equal(h.prompts.filter((text) => /background/i.test(text)).length, 1);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a continuation dropped with a rejected admission re-arms its retry timer", async () => {
  const observations = [
    { status: "unauthenticated" as const },
    { status: "authenticated" as const, identityId: "account-a" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "completed",
    cancel: () => false,
  };
  let failAdmission = false;
  let rejectAdmission!: (error: Error) => void;
  const admissionGate = new Promise<void>((_resolve, reject) => { rejectAdmission = reject; });
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, async () => {
    // Fail only the retained retry's admission launch; the block-clearing recheck relaunch
    // (block still present at prepareLaunch time) must pass through.
    if (failAdmission && !h.store.readMeta("resume-session")?.providerAuthBlock) await admissionGate;
  }, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "retained before provider submission");
    await tick();
    await tick();
    h.store.patchMeta("resume-session", {
      backgroundJobs: [{
        id: "job-1", parentTurnId: "turn-1", runnerId: "runner", workspaceId: null,
        context: { kind: "native" }, launchType: "agent", registeredAt: 1,
        terminalStatus: "completed", terminalObservedAt: 2,
        continuationRequired: true, continuationQueuedAt: 3, continuationId: "bgcont-1",
      }],
    });
    failAdmission = true;
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = h.manager as any;
    for (let index = 0; index < 200 && !(internals.preLaunchAdmissionGenerations.has("resume-session") &&
        !internals.active.has("resume-session")); index += 1) {
      await shortDelay();
    }
    await internals.runBackgroundContinuation("resume-session");
    assert.equal(((internals.preLaunchQueues.get("resume-session") ?? []) as Array<{ text: string }>)
      .filter((prompt) => /background/i.test(prompt.text)).length, 1, "continuation merged pre-launch");

    rejectAdmission(new Error("launch preparation failed"));
    for (let index = 0; index < 200 && internals.preLaunchQueues.has("resume-session"); index += 1) {
      await shortDelay();
    }
    assert.equal(internals.preLaunchQueues.has("resume-session"), false, "the rejected admission cleared its queue");
    assert.equal(internals.backgroundContinuationTimers.has("resume-session"), true,
      "the dropped continuation re-armed its retry timer instead of being stranded");

    // An intentional Stop is a lifecycle end, not a failed admission: it must drop the timer so
    // a restarted session's fresh background work is not suppressed for a retry interval.
    h.manager.stop("resume-session");
    assert.equal(internals.backgroundContinuationTimers.has("resume-session"), false,
      "Stop cancels the re-armed continuation timer");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a non-app-server auth exit rejects held FIFO instead of entering Codex recovery", async () => {
  const turn = deferred<void>();
  const failures: Array<[string, string | undefined]> = [];
  const h = harness({
    driver: "claude-code",
    agentId: "claude-native",
    command: "claude",
    agentSessionId: "claude-session",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    await turn.promise;
  });
  const queued: DurableCommandLifecycle = {
    commandId: "held-behind-auth-exit",
    queued: () => {},
    started: () => {},
    completed: () => {},
    uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  try {
    h.manager.prompt("resume-session", "in flight");
    await tick();
    await tick();
    h.manager.prompt("resume-session", "held", [], undefined, undefined, queued);
    h.callbacks().onAuthenticationFailure?.();
    h.callbacks().onExit(1);
    await tick();

    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), false);
    assert.deepEqual(failures, [[
      "agent exited while authentication was blocked before queued work could start",
      "COMMAND_CANCELLED",
    ]]);
    assert.equal(h.store.readMeta("resume-session")?.status, "input_required");
  } finally {
    turn.resolve();
    await tick();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a retry rejected by queue capacity does not clear the authentication block", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code",
    agentId: "claude-native",
    command: "claude",
    agentSessionId: "claude-session",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    for (let index = 0; index < 100; index += 1) {
      h.manager.prompt("resume-session", `held ${index}`);
    }
    h.callbacks().onAuthenticationFailure?.();
  });
  try {
    h.manager.prompt("resume-session", "first attempt");
    await tick();
    await tick();
    assert.equal(h.manager.prompt("resume-session", "retry that cannot be admitted"), false);
    assert.equal(h.store.readMeta("resume-session")?.status, "input_required");
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.kind, "authentication");
    assert.equal(h.cancelCalls(), 1);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("launch-time provider auth failure uses the distinct durable receipt code", async () => {
  let h!: ReturnType<typeof harness>;
  const failures: Array<[string, string | undefined]> = [];
  const gate = new Promise<void>((_resolve, reject) => setImmediate(() => {
    h.callbacks().onAuthenticationFailure?.();
    reject(new Error("authentication_failed secret-value"));
  }));
  h = harness({}, gate);
  const durable: DurableCommandLifecycle = {
    commandId: "launch-auth-command",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  try {
    h.manager.prompt("resume-session", "retry launch", [], undefined, undefined, durable);
    await tick();
    await tick();
    await tick();
    assert.deepEqual(failures, [["provider authentication is required", "PROVIDER_AUTHENTICATION_REQUIRED"]]);
    const meta = h.store.readMeta("resume-session")!;
    assert.equal(meta.status, "input_required");
    assert.equal(meta.pendingApproval?.kind, "authentication");
    assert.equal(JSON.stringify(h.sent).includes("secret-value"), false);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("launch-time authentication cannot overwrite a history-integrity failure", async () => {
  let h!: ReturnType<typeof harness>;
  let rejectInitialize!: (error: Error) => void;
  const gate = new Promise<void>((_resolve, reject) => { rejectInitialize = reject; });
  h = harness({}, gate, Promise.resolve(), () => {}, undefined, undefined, 4, undefined, {
    describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => ({ status: "authenticated" }),
    startLogin: async () => "failed",
    cancel: () => false,
  });
  const append = h.store.appendEvent.bind(h.store);
  Object.assign(h.store, {
    appendEvent: (sessionId: string, payload: Parameters<SessionStore["appendEvent"]>[1]) => {
      if (payload.kind === "permission_request") throw new Error("history append failed");
      return append(sessionId, payload);
    },
  });
  try {
    h.manager.prompt("resume-session", "retry launch");
    for (let attempt = 0; attempt < 10 && h.launches.length === 0; attempt += 1) await tick();
    assert.equal(h.launches.length, 1);
    h.callbacks().onAuthenticationFailure?.();
    rejectInitialize(new Error("authentication_failed secret-value"));
    await tick();
    await tick();

    const meta = h.store.readMeta("resume-session")!;
    assert.equal(meta.status, "failed");
    assert.equal(meta.pendingApproval, null);
    assert.equal(meta.providerAuthBlock, undefined);
    assert.equal(JSON.stringify(h.sent).includes("Authentication Required"), false);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup reconciliation restores a durable authentication card and suppresses orphan replay", async () => {
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    agentSessionId: "claude-session",
    status: "input_required",
    backgroundWorkState: "orphaned",
    pendingBackgroundTaskIds: ["blocked-task"],
    orphanedWork: { pendingTaskIds: ["blocked-task"], markedAt: 1, reason: "process_exit" },
    providerCredentialScopeId: "scope-a",
    providerCredentialIdentityId: "account-a",
    providerAuthBlock: {
      version: 1,
      recoveryId: "recovery-a",
      credentialScopeId: "scope-a",
      detectedAt: 1,
      phase: "turn",
      delivery: "uncertain",
      canStartLogin: true,
      configuredCredential: false,
      expectedIdentityId: "account-a",
      loginOperationId: "dead-login-process",
    },
    pendingApproval: {
      requestId: "provider-auth:recovery-a:dead-login-process",
      title: "Signing In — Claude Code",
      options: [{ optionId: "auth:cancel", name: "Cancel Sign-In", description: "stale", kind: "reject_once" }],
      kind: "authentication",
    },
  });
  try {
    h.manager.reconcileStore();
    await shortDelay();
    await tick();

    const restored = h.store.readMeta("resume-session")!;
    assert.equal(restored.status, "input_required");
    assert.equal(restored.providerAuthBlock?.loginOperationId, undefined);
    assert.equal(restored.questionRecoveryReconciled, undefined,
      "a higher-priority authentication block must not consume the question recovery scan");
    assert.equal(restored.pendingApproval?.requestId, "provider-auth:recovery-a");
    assert.equal(restored.pendingApproval?.title, "Authentication Required — Claude Code");
    assert.deepEqual(
      restored.pendingApproval?.options.map((option) => option.name),
      ["Start Sign-In", "Retry", "Dismiss Recovery"],
    );
    assert.equal(h.manager.sessionSnapshots()[0]?.status, "input_required");
    assert.equal(h.manager.sessionSnapshots()[0]?.pendingApproval?.kind, "authentication");
    assert.equal(h.store.readEvents("resume-session").length, 0, "reconcile does not duplicate the transcript card");
    assert.deepEqual(h.launches, [], "startup must not submit orphan recovery through an auth block");
    assert.deepEqual(h.prompts, []);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("provider-native revalidation retries a proven-not-delivered prompt once across runner restart", async () => {
  const observations = [
    { status: "unauthenticated" as const },
    { status: "authenticated" as const, identityId: "account-a" },
    { status: "authenticated" as const, identityId: "account-a" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "completed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  let replacement: SessionManager | undefined;
  try {
    h.manager.prompt("resume-session", "retained before provider submission");
    await tick();
    await tick();
    const blocked = h.store.readMeta("resume-session")!;
    assert.equal(h.prompts.length, 0);
    assert.equal(blocked.providerAuthBlock?.delivery, "not_delivered");
    assert.equal(blocked.providerAuthBlock?.retry?.text, "retained before provider submission");
    assert.deepEqual(blocked.pendingApproval?.options.map((option) => option.name), [
      "Start Sign-In",
      "Retry",
      "Dismiss Recovery",
    ]);
    const requestId = blocked.pendingApproval!.requestId;

    h.manager.shutdownAll();
    replacement = new SessionManager(
      (message) => h.sent.push(message),
      () => {},
      h.store,
      "runner-restarted",
      undefined,
      h.factory,
      undefined,
      4,
      (agentId, update) => h.authStatuses.push([agentId, update]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      controller,
    );
    replacement.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 20 && h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) {
      await Promise.resolve();
    }
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    replacement.prompt("resume-session", "newer prompt admitted after revalidation");
    for (let index = 0; index < 20 && h.prompts.length < 2; index += 1) await shortDelay();
    assert.deepEqual(h.prompts, [
      "retained before provider submission",
      "newer prompt admitted after revalidation",
    ]);
    const recovered = h.store.readMeta("resume-session")!;
    assert.equal(recovered.providerAuthBlock, undefined);
    assert.equal(recovered.providerAuthRetryAttemptedRecoveryId, blocked.providerAuthBlock?.recoveryId);

    replacement.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 4; index += 1) await tick();
    assert.deepEqual(h.prompts, [
      "retained before provider submission",
      "newer prompt admitted after revalidation",
    ], "reconnect/stale delivery cannot replay");
  } finally {
    replacement?.shutdownAll();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("durable image prompts remain queued through pre-launch authentication and replay in FIFO order", async () => {
  const observations = [
    { status: "authenticated" as const, identityId: "account-b" },
    { status: "authenticated" as const, identityId: "account-b" },
    { status: "authenticated" as const, identityId: "account-b" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-b" },
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  const queued: Array<[string, string | undefined, string | undefined]> = [];
  const started: string[] = [];
  const completed: string[] = [];
  const failed: Array<[string, string, string | undefined]> = [];
  const lifecycle = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: (error, code) => queued.push([commandId, error, code]),
    started: () => started.push(commandId),
    completed: () => completed.push(commandId),
    failed: (error, code) => failed.push([commandId, error, code]),
    uncertain: (error) => failed.push([commandId, error, "uncertain"]),
  });
  const image = { mimeType: "image/png", data: "AQID" };
  try {
    h.manager.prompt(
      "resume-session",
      "first retained image",
      [image],
      "review",
      { model: "model-a" },
      lifecycle("durable-auth-1"),
    );
    for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) {
      await tick();
    }
    assert.equal(h.manager.prompt(
      "resume-session",
      "second retained image",
      [image],
      undefined,
      { model: "model-b" },
      lifecycle("durable-auth-2"),
    ), true);

    const blocked = h.store.readMeta("resume-session")!;
    assert.deepEqual(blocked.providerAuthBlock?.durableRetries?.map((retry) => ({
      commandId: retry.commandId,
      text: retry.text,
      images: retry.images,
      slashCommand: retry.slashCommand,
      model: retry.config?.model,
    })), [
      { commandId: "durable-auth-1", text: "first retained image", images: [image], slashCommand: "review", model: "model-a" },
      { commandId: "durable-auth-2", text: "second retained image", images: [image], slashCommand: undefined, model: "model-b" },
    ]);
    assert.deepEqual(queued.map(([id, _error, code]) => [id, code]), [
      ["durable-auth-1", "PROVIDER_AUTHENTICATION_REQUIRED"],
      ["durable-auth-2", "PROVIDER_AUTHENTICATION_REQUIRED"],
    ]);
    assert.ok(queued.every(([, error]) => /queued|authentication/iu.test(error ?? "")));
    assert.deepEqual(failed, []);
    assert.deepEqual(h.prompts, []);
    assert.equal(blocked.pendingApproval?.options[0]?.name, "Use Current Account");

    h.manager.resolvePermission(
      "resume-session",
      blocked.pendingApproval!.requestId,
      "auth:accept-current",
    );
    for (let index = 0; index < 40 && completed.length < 2; index += 1) await shortDelay();
    assert.deepEqual(h.prompts, ["first retained image", "second retained image"]);
    assert.deepEqual(started, ["durable-auth-1", "durable-auth-2"]);
    assert.deepEqual(completed, ["durable-auth-1", "durable-auth-2"]);
    assert.deepEqual(failed, []);
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a recovered answer survives pre-launch authentication and runner restart exactly once", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({ status: "authenticated", identityId: "account-b" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const question = {
    requestId: "recovered-through-auth",
    recoveryId: "question:4:12",
    title: "Which target?",
    options: [],
    kind: "question" as const,
    questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    recoveryReason: "provider_restart" as const,
    recoveryAction: "resume_answer" as const,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
    status: "input_required",
    pendingApproval: question,
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  h.store.appendEvent("resume-session", {
    kind: "question_request",
    requestId: question.requestId,
    questions: question.questions,
  });
  const originalTransitions: string[] = [];
  const original: DurableCommandLifecycle = {
    commandId: "recovered-auth-command",
    queued: () => originalTransitions.push("queued"),
    started: () => originalTransitions.push("started"),
    completed: () => originalTransitions.push("completed"),
    failed: (error) => originalTransitions.push(`failed:${error}`),
    uncertain: (error) => originalTransitions.push(`uncertain:${error}`),
  };
  let replacement: SessionManager | undefined;
  try {
    h.manager.answerRecoveredQuestion(
      "resume-session",
      question.requestId,
      question.recoveryId,
      { target: "Production" },
      original,
      "parent-session",
    );
    for (let index = 0; index < 12 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) {
      await tick();
    }

    const blocked = h.store.readMeta("resume-session")!;
    const retained = blocked.providerAuthBlock?.durableRetries?.[0];
    assert.equal(blocked.providerAuthBlock?.delivery, "not_delivered");
    assert.deepEqual(originalTransitions, ["queued"]);
    assert.equal(retained?.commandId, original.commandId);
    assert.deepEqual(retained?.recoveredQuestion, {
      requestId: question.requestId,
      recoveryId: question.recoveryId,
      answers: { target: "Production" },
      resolvedByParentSessionId: "parent-session",
      pendingQuestion: question,
    });
    assert.deepEqual(h.prompts, []);
    assert.equal(h.store.readEvents("resume-session").some((event) =>
      event.payload.kind === "user_message" || event.payload.kind === "question_resolved"), false);

    h.manager.shutdownAll();
    replacement = new SessionManager(
      (message) => h.sent.push(message), () => {}, h.store, "runner-restarted", undefined,
      h.factory, undefined, 4, (agentId, update) => h.authStatuses.push([agentId, update]),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [],
      undefined, undefined, undefined, undefined, undefined, undefined, controller,
    );
    replacement.reconcileStore();
    const replayTransitions: string[] = [];
    const replay: DurableCommandLifecycle = {
      commandId: original.commandId,
      queued: () => replayTransitions.push("queued"),
      started: () => replayTransitions.push("started"),
      completed: () => replayTransitions.push("completed"),
      failed: (error) => replayTransitions.push(`failed:${error}`),
      uncertain: (error) => replayTransitions.push(`uncertain:${error}`),
    };
    replacement.answerRecoveredQuestion(
      "resume-session",
      question.requestId,
      question.recoveryId,
      { target: "Production" },
      replay,
      "parent-session",
    );
    assert.deepEqual(replayTransitions, ["queued"]);

    const authRequestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    replacement.resolvePermission("resume-session", authRequestId, "auth:accept-current");
    for (let index = 0; index < 60 && !replayTransitions.includes("completed"); index += 1) {
      await shortDelay();
    }
    replacement.resolvePermission("resume-session", authRequestId, "auth:accept-current");
    for (let index = 0; index < 4; index += 1) await tick();

    assert.deepEqual(replayTransitions, ["queued", "started", "completed"]);
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0]!, /"answer":"Production"/u);
    const events = h.store.readEvents("resume-session");
    assert.equal(events.filter((event) => event.payload.kind === "question_resolved" &&
      event.payload.requestId === question.requestId).length, 1);
    assert.equal(events.filter((event) => event.payload.kind === "user_message" &&
      event.payload.commandId === original.commandId).length, 0);
    assert.deepEqual(events.find((event) => event.payload.kind === "question_resolved" &&
      event.payload.requestId === question.requestId)?.payload, {
      kind: "question_resolved",
      requestId: question.requestId,
      answered: true,
      resolutionReason: "submitted",
      resolvedByParentSessionId: "parent-session",
      commandId: original.commandId,
    });
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    assert.equal(h.store.readMeta("resume-session")?.status, "idle");
  } finally {
    replacement?.shutdownAll();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a refused post-authentication replay restores an actionable recovered question", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({ status: "authenticated", identityId: "account-b" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const question = {
    requestId: "recovered-refused-after-auth",
    recoveryId: "question:7:21",
    title: "Which target?",
    options: [],
    kind: "question" as const,
    questions: [{ id: "target", question: "Which target?", options: [{ label: "Production" }] }],
    recoveryReason: "provider_restart" as const,
    recoveryAction: "resume_answer" as const,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
    status: "input_required",
    pendingApproval: question,
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  h.store.appendEvent("resume-session", {
    kind: "question_request",
    requestId: question.requestId,
    questions: question.questions,
  });
  const transitions: string[] = [];
  const firstAttempt: DurableCommandLifecycle = {
    commandId: "recovered-auth-refused-command",
    queued: () => transitions.push("queued"),
    started: () => transitions.push("started"),
    completed: () => transitions.push("completed"),
    failed: (_error, code) => transitions.push(`failed:${code}`),
    uncertain: (error) => transitions.push(`uncertain:${error}`),
  };
  try {
    h.manager.answerRecoveredQuestion(
      "resume-session",
      question.requestId,
      question.recoveryId,
      { target: "Production" },
      firstAttempt,
    );
    for (let index = 0; index < 12 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) {
      await tick();
    }
    const authRequestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.store.patchMeta("resume-session", {
      providerHistoryBlock: {
        version: 1,
        reason: "oversized_tool_call",
        detectedAt: Date.now(),
        detail: { field: "arguments" },
      },
    });

    h.manager.resolvePermission("resume-session", authRequestId, "auth:accept-current");
    for (let index = 0; index < 40; index += 1) {
      const pending = h.store.readMeta("resume-session")?.pendingApproval;
      if (pending?.kind === "question" && pending.recoveryId !== question.recoveryId) break;
      await shortDelay();
    }

    const refused = h.store.readMeta("resume-session")!;
    assert.deepEqual(transitions, ["queued", "failed:COMMAND_CANCELLED"]);
    assert.deepEqual(h.prompts, []);
    assert.equal(refused.status, "input_required");
    assert.equal(refused.pendingApproval?.kind, "question");
    assert.equal(refused.pendingApproval?.requestId, question.requestId);
    assert.match(refused.pendingApproval?.recoveryId ?? "", /^question-retry:/u);
    assert.notEqual(refused.pendingApproval?.recoveryId, question.recoveryId);
    assert.equal(refused.providerHistoryBlock?.retry, undefined,
      "a recovered answer must not be retained as an ordinary history-recovery prompt");
    const events = h.store.readEvents("resume-session");
    assert.equal(events.some((event) => event.payload.kind === "question_resolved"), false);
    assert.equal(events.some((event) => event.payload.kind === "user_message"), false);
    assert.ok(events.some((event) => event.payload.kind === "stderr" &&
      /question remains available/iu.test(event.payload.text)));
    assert.ok(h.sent.some((message) => message.type === "session_runtime_updated" &&
      message.snapshot.pendingApproval?.kind === "question" &&
      message.snapshot.pendingApproval.recoveryId === refused.pendingApproval?.recoveryId));

    h.store.patchMeta("resume-session", { providerHistoryBlock: undefined });
    const retryTransitions: string[] = [];
    const retry: DurableCommandLifecycle = {
      commandId: "recovered-auth-refused-retry",
      queued: () => retryTransitions.push("queued"),
      started: () => retryTransitions.push("started"),
      completed: () => retryTransitions.push("completed"),
      failed: (error) => retryTransitions.push(`failed:${error}`),
      uncertain: (error) => retryTransitions.push(`uncertain:${error}`),
    };
    h.manager.answerRecoveredQuestion(
      "resume-session",
      question.requestId,
      refused.pendingApproval!.recoveryId!,
      { target: "Production" },
      retry,
    );
    for (let index = 0; index < 60 && !retryTransitions.includes("completed"); index += 1) {
      await shortDelay();
    }
    assert.deepEqual(retryTransitions, ["started", "completed"]);
    assert.equal(h.prompts.length, 1);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("approved durable authentication recovery waits for command redelivery after runner restart", async () => {
  const observations = [
    { status: "unauthenticated" as const },
    { status: "authenticated" as const, identityId: "account-a" },
    { status: "authenticated" as const, identityId: "account-a" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code", command: "claude", agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  const original = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: () => {}, started: () => {}, completed: () => {}, failed: () => {}, uncertain: () => {},
  });
  let replacement: SessionManager | undefined;
  const transitions: Array<[string, string]> = [];
  const recovered = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: () => transitions.push([commandId, "queued"]),
    started: () => transitions.push([commandId, "started"]),
    completed: () => transitions.push([commandId, "completed"]),
    failed: (error) => transitions.push([commandId, `failed:${error}`]),
    uncertain: (error) => transitions.push([commandId, `uncertain:${error}`]),
  });
  try {
    h.manager.prompt("resume-session", "retained first", [{ mimeType: "image/png", data: "AQID" }],
      undefined, undefined, original("durable-restart-1"));
    for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    assert.equal(h.manager.prompt(
      "resume-session", "retained second", [], undefined, undefined, original("durable-restart-2"),
    ), true);
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    assert.deepEqual(
      h.store.readMeta("resume-session")!.providerAuthBlock!.durableRetries!.map((retry) => retry.ordinal),
      [1, 2],
    );
    h.manager.shutdownAll();
    replacement = new SessionManager(
      (message) => h.sent.push(message), () => {}, h.store, "runner-restarted", undefined,
      h.factory, undefined, 4, (agentId, update) => h.authStatuses.push([agentId, update]),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [],
      undefined, undefined, undefined, undefined, undefined, undefined, controller,
    );
    replacement.reconcileStore();
    assert.equal(replacement.prompt(
      "resume-session", "submitted after restart", [], undefined, undefined, recovered("durable-restart-3"),
    ), true);
    assert.deepEqual(
      h.store.readMeta("resume-session")!.providerAuthBlock!.durableRetries!.map((retry) => retry.ordinal),
      [1, 2, 3],
      "the restarted allocator observes retained FIFO coordinates before admitting new work",
    );
    replacement.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 8 && h.store.readMeta("resume-session")?.providerAuthBlock?.resolution !== "approved"; index += 1) {
      await tick();
    }
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock?.resolution, "approved");
    assert.deepEqual(h.prompts, [], "approval cannot bypass the missing durable journal handle");
    const waiting = h.store.readMeta("resume-session")!;
    assert.equal(waiting.status, "input_required");
    assert.equal(waiting.pendingApproval?.title, "Authentication Restored — Retained Messages Waiting");
    assert.deepEqual(waiting.pendingApproval?.options.map((option) => option.name), ["Dismiss Retained Messages"]);

    assert.equal(replacement.prompt("resume-session", "plain prompt during recovery"), false);
    const recoveryGuidance = h.store.readEvents("resume-session").map((event) => event.payload)
      .filter((payload) => payload.kind === "stderr").at(-1);
    assert.ok(recoveryGuidance?.kind === "stderr");
    assert.match(recoveryGuidance.text, /message was not submitted/iu);
    assert.match(recoveryGuidance.text, /Dismiss Retained Messages/iu);
    assert.doesNotMatch(recoveryGuidance.text, /message is queued/iu,
      "non-durable work must never be described as retained while durable identities recover");
    assert.deepEqual(h.prompts, []);
    const recoveryRequestId = waiting.pendingApproval!.requestId;
    const recoveryRequestCount = () => h.store.readEvents("resume-session").filter((event) =>
      event.payload.kind === "permission_request" && event.payload.requestId === recoveryRequestId).length;
    assert.equal(recoveryRequestCount(), 1);

    replacement.shutdownAll();
    replacement = new SessionManager(
      (message) => h.sent.push(message), () => {}, h.store, "runner-restarted-again", undefined,
      h.factory, undefined, 4, (agentId, update) => h.authStatuses.push([agentId, update]),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [],
      undefined, undefined, undefined, undefined, undefined, undefined, controller,
    );
    replacement.reconcileStore();
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.requestId, recoveryRequestId);
    assert.equal(h.store.readMeta("resume-session")?.status, "input_required");
    assert.equal(recoveryRequestCount(), 1, "restart reconstruction must not append a duplicate request event");

    h.store.create(stored(h.root, {
      sessionId: "recovered-sibling",
      driver: "claude-code",
      command: "claude",
      agentId: "claude-native",
      providerCredentialIdentityId: "account-a",
    }));
    const sibling = h.store.readMeta("recovered-sibling")!;
    (replacement as any).parkProviderAuthentication(
      sibling,
      controller.describe(sibling)!,
      "turn",
      "uncertain",
    );
    const siblingRequest = h.store.readMeta("recovered-sibling")!.pendingApproval!;
    assert.equal(siblingRequest.kind, "authentication");
    replacement.resolvePermission("recovered-sibling", siblingRequest.requestId, "auth:revalidate");
    for (let index = 0; index < 12 && h.store.readMeta("recovered-sibling")?.providerAuthBlock; index += 1) {
      await tick();
    }
    assert.equal(h.store.readMeta("recovered-sibling")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.requestId, recoveryRequestId,
      "a sibling recovery must preserve the approved retained-message projection");
    assert.equal(recoveryRequestCount(), 1,
      "a sibling recovery must not emit the approved session's request a second time");
    assert.equal(replacement.prompt(
      "resume-session", "retained while recovery is visible", [], undefined, undefined,
      recovered("durable-restart-4"),
    ), true);
    assert.match(h.store.readMeta("resume-session")?.pendingApproval?.context?.input ?? "", /4 retained messages/iu,
      "the stable request projection refreshes its count without another transcript event");
    assert.equal(recoveryRequestCount(), 1);

    assert.equal(replacement.prompt(
      "resume-session",
      "retained second",
      [],
      undefined,
      undefined,
      recovered("durable-restart-2"),
    ), true);
    assert.deepEqual(h.prompts, [], "out-of-order redelivery still waits for every older handle");
    assert.equal(replacement.prompt(
      "resume-session",
      "retained first",
      [{ mimeType: "image/png", data: "AQID" }],
      undefined,
      undefined,
      recovered("durable-restart-1"),
    ), true);
    assert.deepEqual(h.prompts, [], "the recovered prefix still waits for a later retained handle");
    assert.equal(replacement.prompt(
      "resume-session",
      "submitted after restart",
      [],
      undefined,
      undefined,
      recovered("durable-restart-3"),
    ), true);
    for (let index = 0; index < 60 && transitions.filter(([, state]) => state === "completed").length < 4; index += 1) {
      await shortDelay();
    }
    assert.deepEqual(h.prompts, [
      "retained first", "retained second", "submitted after restart", "retained while recovery is visible",
    ]);
    assert.deepEqual(
      transitions.filter(([, state]) => state === "started").map(([id]) => id),
      ["durable-restart-1", "durable-restart-2", "durable-restart-3", "durable-restart-4"],
    );
    assert.equal(transitions.some(([, state]) => state.startsWith("failed:") || state.startsWith("uncertain:")), false);
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    assert.equal(recoveryRequestCount(), 1);
    assert.equal(h.store.readEvents("resume-session").filter((event) =>
      event.payload.kind === "permission_resolved" && event.payload.requestId === recoveryRequestId).length, 1);
  } finally {
    replacement?.shutdownAll();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup publishes one retained-message request for a pre-projection approved block", async () => {
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    status: "idle",
    providerCredentialScopeId: "scope-a",
    providerCredentialIdentityId: "account-a",
    providerAuthBlock: {
      version: 1,
      recoveryId: "legacy-approved",
      credentialScopeId: "scope-a",
      detectedAt: 1,
      phase: "turn",
      delivery: "not_delivered",
      canStartLogin: false,
      configuredCredential: false,
      expectedIdentityId: "account-a",
      durableRetries: [{
        commandId: "legacy-retained-command",
        ordinal: 1,
        text: "retained before the projection existed",
        images: [],
      }],
      resolution: "approved",
    },
    pendingApproval: null,
  });
  try {
    const requestId = "provider-auth:legacy-approved:retained-messages";
    const requestCount = () => h.store.readEvents("resume-session").filter((event) =>
      event.payload.kind === "permission_request" && event.payload.requestId === requestId).length;
    h.manager.reconcileStore();
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.requestId, requestId);
    assert.equal(h.store.readMeta("resume-session")?.status, "input_required",
      "emitting the upgrade request accrues its attention status");
    assert.equal(requestCount(), 1);
    h.manager.reconcileStore();
    assert.equal(requestCount(), 1, "subsequent restarts must not duplicate the upgrade request");

    h.store.appendEvent("resume-session", {
      kind: "permission_resolved",
      requestId,
      optionId: "auth:automatic-retry",
    });
    const resolutionCount = () => h.store.readEvents("resume-session").filter((event) =>
      event.payload.kind === "permission_resolved" && event.payload.requestId === requestId).length;
    assert.equal(resolutionCount(), 1);
    const recovered: DurableCommandLifecycle = {
      commandId: "legacy-retained-command",
      queued: () => {},
      started: () => {},
      completed: () => {},
      failed: () => {},
      uncertain: () => {},
    };
    (h.manager as any).providerAuthDurables.set(recovered.commandId, recovered);
    (h.manager as any).settleResolvedProviderAuthentication("resume-session");
    for (let index = 0; index < 8 && h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(resolutionCount(), 1,
      "a restart after the durable resolution event must not append that resolution again");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("approved durable authentication recovery can dismiss a missing terminal handle without replay", async () => {
  const observations = [
    { status: "unauthenticated" as const },
    { status: "authenticated" as const, identityId: "account-a" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code", command: "claude", agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  const original: DurableCommandLifecycle = {
    commandId: "durable-terminal-before-redelivery",
    queued: () => {}, started: () => {}, completed: () => {}, failed: () => {}, uncertain: () => {},
  };
  let replacement: SessionManager | undefined;
  const failures: string[] = [];
  try {
    h.manager.prompt("resume-session", "retained before restart", [], undefined, undefined, original);
    for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    const authRequestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.manager.shutdownAll();
    replacement = new SessionManager(
      (message) => h.sent.push(message), () => {}, h.store, "runner-restarted", undefined,
      h.factory, undefined, 4, (agentId, update) => h.authStatuses.push([agentId, update]),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [],
      undefined, undefined, undefined, undefined, undefined, undefined, controller,
    );
    replacement.reconcileStore();
    replacement.resolvePermission("resume-session", authRequestId, "auth:revalidate");
    for (let index = 0; index < 8 && h.store.readMeta("resume-session")?.providerAuthBlock?.resolution !== "approved"; index += 1) {
      await tick();
    }
    const recoveryRequest = h.store.readMeta("resume-session")!.pendingApproval!;
    assert.equal(recoveryRequest.title, "Authentication Restored — Retained Messages Waiting");

    replacement.resolvePermission("resume-session", recoveryRequest.requestId, "auth:dismiss");
    for (let index = 0; index < 8 && h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.status, "idle");

    const redelivered: DurableCommandLifecycle = {
      commandId: original.commandId,
      queued: () => {},
      started: () => assert.fail("dismissed terminal work cannot start"),
      completed: () => assert.fail("dismissed terminal work cannot complete"),
      failed: (error) => failures.push(error),
      uncertain: () => assert.fail("known non-delivery cannot become uncertain"),
    };
    assert.equal(replacement.prompt(
      "resume-session", "retained before restart", [], undefined, undefined, redelivered,
    ), false);
    assert.match(failures[0] ?? "", /not sent/iu);
    assert.deepEqual(h.prompts, []);
  } finally {
    replacement?.shutdownAll();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("one retained authentication replay failure does not strand later durable prompts", async () => {
  const observations = [
    { status: "authenticated" as const, identityId: "account-b" },
    { status: "authenticated" as const, identityId: "account-b" },
    { status: "authenticated" as const, identityId: "account-b" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code", command: "claude", agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  const failed: string[] = [];
  const completed: string[] = [];
  const durable = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: () => {},
    started: () => {},
    completed: () => completed.push(commandId),
    failed: (error) => failed.push(`${commandId}:${error}`),
    uncertain: () => assert.fail("known non-delivery cannot become uncertain"),
  });
  try {
    h.manager.prompt(
      "resume-session", "replay receipt will fail", [], undefined, undefined,
      durable("durable-isolation-1"),
    );
    for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) {
      await tick();
    }
    assert.equal(h.manager.prompt(
      "resume-session", "later retained prompt", [], undefined, undefined,
      durable("durable-isolation-2"),
    ), true);
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    const prompt = h.manager.prompt.bind(h.manager);
    h.manager.prompt = (...args) => {
      if (args[5]?.commandId === "durable-isolation-1") {
        throw new Error("simulated replay admission failure");
      }
      return prompt(...args);
    };
    h.manager.resolvePermission("resume-session", requestId, "auth:accept-current");
    for (let index = 0; index < 60 && completed.length < 1; index += 1) await shortDelay();

    assert.match(failed[0] ?? "", /durable-isolation-1:.*could not be restored/iu);
    assert.deepEqual(h.prompts, ["later retained prompt"]);
    assert.deepEqual(completed, ["durable-isolation-2"]);
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("dismissing durable authentication recovery terminalizes redelivered commands without submission", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({ status: "unauthenticated" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native" },
    Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  const failures: string[] = [];
  const durable = (label: string): DurableCommandLifecycle => ({
    commandId: "durable-dismissed",
    queued: () => {}, started: () => assert.fail("dismissed work cannot start"),
    completed: () => assert.fail("dismissed work cannot complete"),
    failed: (error) => failures.push(`${label}:${error}`),
    uncertain: () => assert.fail("known non-delivery cannot become uncertain"),
  });
  try {
    h.manager.prompt("resume-session", "dismiss me", [], undefined, undefined, durable("original"));
    for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.manager.resolvePermission("resume-session", requestId, "auth:dismiss");
    for (let index = 0; index < 8 && h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    assert.match(failures[0] ?? "", /original:.*not sent/iu);
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.status, "idle");

    assert.equal(h.manager.prompt(
      "resume-session", "dismiss me", [], undefined, undefined, durable("redelivered"),
    ), false);
    assert.match(failures[1] ?? "", /redelivered:.*not sent/iu);
    assert.deepEqual(h.prompts, []);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("concurrent runner rechecks consume one durable retry under the session lock", async () => {
  const recheckGate = deferred<void>();
  let revalidations = 0;
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => {
      revalidations += 1;
      if (revalidations === 1) return { status: "unauthenticated" };
      await recheckGate.promise;
      return { status: "authenticated", identityId: "account-a" };
    },
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  const makeReplacement = (runnerId: string) => new SessionManager(
    (message) => h.sent.push(message),
    () => {},
    h.store,
    runnerId,
    undefined,
    h.factory,
    undefined,
    4,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    controller,
  );
  let first: SessionManager | undefined;
  let second: SessionManager | undefined;
  try {
    h.manager.prompt("resume-session", "exactly once");
    for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    const blocked = h.store.readMeta("resume-session")!;
    const requestId = blocked.pendingApproval!.requestId;
    h.manager.shutdownAll();
    first = makeReplacement("runner-a");
    second = makeReplacement("runner-b");
    first.resolvePermission("resume-session", requestId, "auth:revalidate");
    second.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 20 && revalidations < 3; index += 1) await tick();
    assert.equal(revalidations, 3, "both read-only probes may overlap before durable consumption");
    recheckGate.resolve(undefined);
    for (let index = 0; index < 30 && h.prompts.length === 0; index += 1) await shortDelay();
    assert.deepEqual(h.prompts, ["exactly once"]);
    assert.equal(h.store.readMeta("resume-session")?.providerAuthRetryAttemptedRecoveryId,
      blocked.providerAuthBlock?.recoveryId);
    for (let index = 0; index < 5; index += 1) await tick();
    assert.deepEqual(h.prompts, ["exactly once"], "the losing runner cannot enqueue after the block is consumed");
  } finally {
    first?.shutdownAll();
    second?.shutdownAll();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("provider-resolved service tiers persist and publish exact runtime snapshots", async () => {
  const h = harness();
  try {
    assert.equal(await h.manager.start(launchSpec(h.root)), true);
    const updatesBefore = h.sent.filter((message) => message.type === "session_runtime_updated").length;

    h.callbacks().onServiceTierResolved?.("fast");
    assert.equal(h.store.readMeta("resume-session")?.config.serviceTier, "fast");
    const selected = h.sent.filter((message) => message.type === "session_runtime_updated").at(-1);
    assert.equal(selected?.type === "session_runtime_updated" && selected.snapshot.config.serviceTier, "fast");

    h.callbacks().onServiceTierResolved?.("fast");
    assert.equal(h.sent.filter((message) => message.type === "session_runtime_updated").length, updatesBefore + 1,
      "an unchanged provider tier does not publish a duplicate snapshot");

    h.callbacks().onServiceTierResolved?.(null);
    assert.equal(h.store.readMeta("resume-session")?.config.serviceTier, undefined);
    const cleared = h.sent.filter((message) => message.type === "session_runtime_updated").at(-1);
    assert.equal(cleared?.type === "session_runtime_updated" && cleared.snapshot.config.serviceTier, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("fresh-start authentication failure preserves its worktree and ordinary initial prompt", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "fresh-scope", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({ status: "unauthenticated" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  Object.assign(h.manager, { dataDir: h.root }); // Keep this fixture's worktree out of the real runner state.
  const repo = join(h.root, "fresh-repo");
  try {
    execFileSync("git", ["init", repo]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "base"]);
    const started = await h.manager.start({
      ...launchSpec(repo),
      sessionId: "fresh-auth",
      driver: "claude-code",
      agentId: "claude-native",
      command: "claude",
      useWorktree: true,
    }, "initial work retained before provider submission");
    assert.equal(started, false);
    const blocked = h.store.readMeta("fresh-auth")!;
    assert.equal(blocked.status, "input_required");
    assert.equal(blocked.providerAuthBlock?.retry?.text, "initial work retained before provider submission");
    assert.ok(blocked.worktreePath);
    assert.equal(statSync(blocked.worktreePath!).isDirectory(), true, "recoverable auth must not reap the worktree");
    assert.deepEqual(
      blocked.pendingApproval?.options.map((option) => option.name),
      ["Retry", "Dismiss Recovery"],
    );
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("wrong-account revalidation fails closed and uncertain delivery is never retried", async () => {
  let h!: ReturnType<typeof harness>;
  let authenticationFailures = 0;
  const retainedReceipts: string[] = [];
  const retained: DurableCommandLifecycle = {
    commandId: "blocked-after-account-change",
    queued: () => retainedReceipts.push("queued"),
    started: () => retainedReceipts.push("started"),
    completed: () => retainedReceipts.push("completed"),
    failed: (error) => assert.fail(error),
    uncertain: (error) => assert.fail(error),
  };
  const observations = [
    { status: "authenticated" as const, identityId: "account-a" },
    { status: "authenticated" as const, identityId: "account-b" },
    { status: "authenticated" as const, identityId: "account-b" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-b" },
    startLogin: async () => "completed",
    cancel: () => false,
  };
  h = harness({
    driver: "codex-app-server",
    command: "codex",
    agentId: "codex-native",
    providerCredentialIdentityId: "account-a",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    if (authenticationFailures++ === 0) h.callbacks().onAuthenticationFailure?.();
  }, controller);
  try {
    h.manager.prompt("resume-session", "possibly delivered");
    for (let index = 0; index < 5; index += 1) await tick();
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock?.delivery, "uncertain");

    h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 5; index += 1) await tick();
    const mismatch = h.store.readMeta("resume-session")!;
    assert.equal(mismatch.providerAuthBlock?.identityMismatch, true);
    assert.equal(mismatch.pendingApproval?.options[0]?.name, "Use Current Account");
    assert.deepEqual(h.prompts, ["possibly delivered"]);
    assert.equal(h.manager.prompt(
      "resume-session",
      "queued while account replacement is blocked",
      [{ mimeType: "image/png", data: "AQID" }],
      "review",
      { model: "model-b" },
      retained,
    ), true);
    assert.deepEqual(retainedReceipts, ["queued"]);
    const blockedRetry = h.store.readMeta("resume-session")?.providerAuthBlock?.durableRetries?.[0];
    assert.deepEqual({
      text: blockedRetry?.text,
      images: blockedRetry?.images,
      slashCommand: blockedRetry?.slashCommand,
      model: blockedRetry?.config?.model,
    }, {
      text: "queued while account replacement is blocked",
      images: [{ mimeType: "image/png", data: "AQID" }],
      slashCommand: "review",
      model: "model-b",
    });

    h.manager.resolvePermission("resume-session", requestId, "auth:accept-current");
    for (let index = 0; index < 40 && retainedReceipts.at(-1) !== "completed"; index += 1) await shortDelay();
    assert.equal(h.disposals.length, 1, "accepting a changed account retires the stale provider process");
    assert.equal(h.launches.length, 2, "accepting a changed account relaunches the provider before unblocking");
    assert.equal(h.launches[1]?.options.resumeId, "thread-persisted", "the replacement resumes the exact conversation");
    assert.equal(h.store.readMeta("resume-session")?.providerCredentialIdentityId, "account-b");
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.deepEqual(h.prompts, ["possibly delivered", "queued while account replacement is blocked"],
      "the uncertain prompt is not replayed and blocked known-undelivered work is replayed once");
    assert.deepEqual(retainedReceipts, ["queued", "queued", "started", "completed"]);
    assert.equal(h.store.readEvents("resume-session").filter((event) =>
      event.payload.kind === "stderr" && /original input was not replayed/iu.test(event.payload.text)).length, 1,
    "uncertain interrupted work stays visible even while newer retained work replays");
    assert.equal(
      h.store.readEvents("resume-session").findLast((event) => event.payload.kind === "permission_resolved")?.payload.optionId,
      "auth:accept-current",
      "the durable audit records the operator's submitted decision",
    );
    assert.equal(h.manager.prompt("resume-session", "works after account replacement"), true);
    for (let index = 0; index < 10 && h.prompts.length < 3; index += 1) await shortDelay();
    assert.deepEqual(h.prompts, [
      "possibly delivered",
      "queued while account replacement is blocked",
      "works after account replacement",
    ]);
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined,
      "the accepted account does not create another authentication incident");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("changed-account replacement failure keeps one actionable recovery card and never revives the stale process", async () => {
  let h!: ReturnType<typeof harness>;
  let authenticationFailures = 0;
  const observations = [
    { status: "authenticated" as const, identityId: "account-a" },
    { status: "authenticated" as const, identityId: "account-b" },
    { status: "authenticated" as const, identityId: "account-b" },
    { status: "authenticated" as const, identityId: "account-b" },
  ];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? { status: "authenticated", identityId: "account-b" },
    startLogin: async () => "completed",
    cancel: () => false,
  };
  h = harness({
    driver: "codex-app-server",
    command: "codex",
    agentId: "codex-native",
    providerCredentialIdentityId: "account-a",
  }, (launchIndex) => launchIndex === 1
    ? Promise.reject(new Error("replacement initialize failed"))
    : Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    if (authenticationFailures++ === 0) h.callbacks().onAuthenticationFailure?.();
  }, controller);
  try {
    h.manager.prompt("resume-session", "possibly delivered");
    for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 8 &&
      !h.store.readMeta("resume-session")?.providerAuthBlock?.identityMismatch; index += 1) await tick();
    h.manager.resolvePermission("resume-session", requestId, "auth:accept-current");
    for (let index = 0; index < 40 && h.launches.length < 2; index += 1) await shortDelay();
    for (let index = 0; index < 20 &&
      !/could not resume/iu.test(h.store.readMeta("resume-session")?.pendingApproval?.context?.input ?? ""); index += 1) {
      await shortDelay();
    }

    const failed = h.store.readMeta("resume-session")!;
    assert.equal(h.disposals.length, 2, "both the stale process and failed replacement are retired");
    assert.equal(h.launches.length, 2);
    assert.equal((h.manager as any).active.has("resume-session"), false,
      "the stale process is never restored after replacement failure");
    assert.equal(failed.providerCredentialIdentityId, "account-a",
      "the new identity is not committed until its process is ready");
    assert.equal(failed.providerAuthBlock?.recoveryId, requestId.replace("provider-auth:", ""));
    assert.equal(failed.pendingApproval?.requestId, requestId);
    assert.equal(failed.status, "input_required");
    assert.match(failed.pendingApproval?.context?.input ?? "", /could not resume/iu);
    assert.equal(new Set(h.store.readEvents("resume-session")
      .filter((event) => event.payload.kind === "permission_request")
      .map((event) => event.payload.requestId)).size, 1,
    "duplicate projections reuse the same recovery-card identity");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const scenario of [
  "identity unavailable",
  "replacement probe unknown",
  "identity appears after acceptance",
] as const) {
  test(`changed-account replacement is safe when ${scenario}`, async () => {
    let h!: ReturnType<typeof harness>;
    let authenticationFailures = 0;
    const accepted = scenario === "identity unavailable" || scenario === "identity appears after acceptance"
      ? { status: "authenticated" as const }
      : { status: "authenticated" as const, identityId: "account-b" };
    const observations = [
      { status: "authenticated" as const, identityId: "account-a" },
      accepted,
      accepted,
      accepted,
      scenario === "replacement probe unknown"
        ? { status: "unknown" as const }
        : scenario === "identity appears after acceptance"
        ? { status: "authenticated" as const, identityId: "account-c" }
        : accepted,
    ];
    const controller: ProviderAuthRecoveryController = {
      describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: false, configuredCredential: false }),
      revalidate: async () => observations.shift() ?? accepted,
      startLogin: async () => "failed",
      cancel: () => false,
    };
    h = harness({
      driver: "codex-app-server",
      command: "codex",
      agentId: "codex-native",
      providerCredentialIdentityId: "account-a",
    }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
      if (authenticationFailures++ === 0) h.callbacks().onAuthenticationFailure?.();
    }, controller);
    try {
      h.manager.prompt("resume-session", "possibly delivered");
      for (let index = 0; index < 8 && !h.store.readMeta("resume-session")?.providerAuthBlock; index += 1) await tick();
      const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
      h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
      for (let index = 0; index < 8 &&
        !h.store.readMeta("resume-session")?.providerAuthBlock?.identityMismatch; index += 1) await tick();
      h.manager.resolvePermission("resume-session", requestId, "auth:accept-current");
      for (let index = 0; index < 40 && h.disposals.length < 1; index += 1) await shortDelay();
      for (let index = 0; index < 20 &&
        scenario !== "identity unavailable" &&
        !/could not resume/iu.test(h.store.readMeta("resume-session")?.pendingApproval?.context?.input ?? ""); index += 1) {
        await shortDelay();
      }

      assert.equal(h.disposals.length, 1, "explicit acceptance always retires the stale Codex process");
      if (scenario === "identity unavailable") {
        assert.equal(h.launches.length, 2, "an identity-limited provider still gets a fresh accepted process");
        assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
      } else {
        assert.equal(h.launches.length, 1, "a fresh probe that cannot match acceptance cannot construct the replacement");
        assert.equal((h.manager as any).active.has("resume-session"), false);
        assert.equal(h.store.readMeta("resume-session")?.providerCredentialIdentityId, "account-a");
        assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock?.recoveryId,
          requestId.replace("provider-auth:", ""));
        assert.equal(h.store.readMeta("resume-session")?.status, "input_required");
      }
    } finally {
      h.manager.shutdownAll();
      h.cleanup();
    }
  });
}

test("matching account evidence survives a partial observation across relaunch contexts", async () => {
  const expectedEvidence = identityEvidence({
    email: "same-email",
    orgId: "same-org",
    authMethod: "same-method",
    apiProvider: "same-provider",
  });
  const observedEvidence = identityEvidence({
    email: "same-email",
    authMethod: "same-method",
    apiProvider: "same-provider",
  });
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "shared-scope", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({
      status: "authenticated",
      identityId: "partial-aggregate",
      identityEvidence: observedEvidence,
    }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialScopeId: "shared-scope",
    providerCredentialIdentityId: "full-aggregate",
    providerCredentialIdentityEvidence: expectedEvidence,
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "continue after restart");
    for (let index = 0; index < 8; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.deepEqual(h.store.readMeta("resume-session")?.providerCredentialIdentityEvidence, expectedEvidence,
      "a partial observation must not erase a previously proven account field");
    assert.deepEqual(h.prompts, ["continue after restart"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("recheck without a recorded account asks for explicit acceptance without claiming a mismatch", async () => {
  const authenticated = {
    status: "authenticated" as const,
    identityId: "current-aggregate",
    identityEvidence: identityEvidence({ email: "current-email", orgId: "current-org" }),
  };
  const observations = [{ status: "unauthenticated" as const }, authenticated, authenticated];
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "shared-scope", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => observations.shift() ?? authenticated,
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native" },
    Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "retained before first sign-in");
    for (let index = 0; index < 8; index += 1) await tick();
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 8; index += 1) await tick();

    const confirmation = h.store.readMeta("resume-session")!;
    assert.equal(confirmation.providerAuthBlock?.identityMismatch, true);
    assert.equal(confirmation.pendingApproval?.options[0]?.name, "Use Current Account");
    assert.match(confirmation.pendingApproval?.context?.input ?? "", /no recorded account identity/i);
    assert.doesNotMatch(confirmation.pendingApproval?.context?.input ?? "", /account identity mismatch/i);
    assert.ok(h.logs.every((line) => !/account identity mismatch/i.test(line)));

    h.manager.resolvePermission("resume-session", requestId, "auth:accept-current");
    for (let index = 0; index < 12; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.deepEqual(h.prompts, ["retained before first sign-in"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("accepting an authenticated observation without an account anchor clears the stale baseline", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "shared-scope", provider: "claude", canStartLogin: false, configuredCredential: true }),
    revalidate: async () => ({ status: "authenticated" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialScopeId: "shared-scope",
    providerCredentialIdentityId: "stale-aggregate",
    providerCredentialIdentityEvidence: identityEvidence({ email: "stale-email", orgId: "stale-org" }),
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "retained across explicit acceptance");
    for (let index = 0; index < 8; index += 1) await tick();
    const blocked = h.store.readMeta("resume-session")!;
    assert.equal(blocked.providerAuthBlock?.identityMismatch, true);
    assert.equal(blocked.pendingApproval?.options[0]?.name, "Use Current Account");

    h.manager.resolvePermission(
      "resume-session",
      blocked.pendingApproval!.requestId,
      "auth:accept-current",
    );
    for (let index = 0; index < 20 && h.prompts.length === 0; index += 1) await shortDelay();
    const accepted = h.store.readMeta("resume-session")!;
    assert.equal(accepted.providerCredentialIdentityId, undefined);
    assert.equal(accepted.providerCredentialIdentityEvidence, undefined);
    assert.equal(accepted.providerAuthBlock, undefined);
    assert.deepEqual(h.prompts, ["retained across explicit acceptance"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("evidence-free identity mismatch offers accurate redacted recovery guidance", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "shared-scope", provider: "codex", canStartLogin: false, configuredCredential: true }),
    revalidate: async () => ({ status: "authenticated", identityId: "opaque-current-credential-digest" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "codex-app-server",
    command: "codex",
    agentId: "codex-native",
    env: { OPENAI_API_KEY: "current-secret" },
    providerCredentialScopeId: "shared-scope",
    providerCredentialIdentityId: "opaque-recorded-credential-digest",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "must remain held");
    for (let index = 0; index < 8; index += 1) await tick();
    const blocked = h.store.readMeta("resume-session")!;
    const guidance = blocked.pendingApproval?.context?.input ?? "";
    const options = blocked.pendingApproval?.options ?? [];

    assert.equal(blocked.providerAuthBlock?.identityMismatch, true);
    assert.match(guidance, /cannot match the current authenticated state to the state recorded for this session/i);
    assert.match(guidance, /cannot determine whether the account changed/i);
    assert.match(guidance, /Choose Use Current Account/);
    assert.match(guidance, /choose Retry/);
    assert.doesNotMatch(guidance, /current-secret|opaque-current|opaque-recorded/);
    assert.ok(h.logs.some((line) => /provider authentication identity could not be confirmed/i.test(line)));
    assert.ok(h.logs.every((line) =>
      !/account identity mismatch|current-secret|opaque-current|opaque-recorded/i.test(line)));
    assert.deepEqual(options.slice(0, 2).map((option) => option.name), [
      "Use Current Account",
      "Retry",
    ]);
    assert.equal(
      options[0]?.description,
      "Explicitly accept the current authenticated state for this session only.",
    );
    assert.deepEqual(h.prompts, [], "mismatch remains fail-closed until explicit acceptance");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("genuine account changes park with redacted field evidence in block and log", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "shared-scope", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({
      status: "authenticated",
      identityId: "changed-aggregate",
      identityEvidence: identityEvidence({
        email: "changed-email",
        authMethod: "same-method",
        apiProvider: "same-provider",
      }),
    }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
    providerCredentialScopeId: "shared-scope",
    providerCredentialIdentityId: "expected-aggregate",
    providerCredentialIdentityEvidence: identityEvidence({
      email: "expected-email",
      orgId: "expected-org",
      authMethod: "same-method",
      apiProvider: "same-provider",
    }),
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "must stay retained");
    for (let index = 0; index < 8; index += 1) await tick();
    const blocked = h.store.readMeta("resume-session")!;
    assert.equal(blocked.providerAuthBlock?.identityMismatch, true);
    assert.match(blocked.providerAuthBlock?.reason ?? "", /email differed/i);
    assert.match(blocked.providerAuthBlock?.reason ?? "", /orgId.*missing from the current observation/i);
    assert.doesNotMatch(blocked.providerAuthBlock?.reason ?? "", /expected-email|changed-email/);
    assert.ok(h.logs.some((line) => /email differed/i.test(line)));
    assert.ok(h.logs.every((line) => !/expected-email|changed-email/.test(line)));
    assert.match(blocked.pendingApproval?.context?.input ?? "", /email differed/i);
    assert.deepEqual(h.prompts, []);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a sibling held behind the surfaced authentication card exposes the wait", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "shared-scope", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({ status: "unauthenticated" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native" },
    Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  h.store.create(stored(h.root, {
    sessionId: "held-sibling",
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
  }));
  try {
    h.manager.prompt("resume-session", "first retained prompt");
    for (let index = 0; index < 5; index += 1) await tick();
    h.manager.prompt("held-sibling", "second retained prompt");
    for (let index = 0; index < 8; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.status, "input_required");
    assert.equal(h.store.readMeta("held-sibling")?.pendingApproval, null);
    assert.equal(h.store.readMeta("held-sibling")?.status, "idle");
    const heldEvents = h.store.readEvents("held-sibling");
    assert.ok(heldEvents.some((event) =>
      event.payload.kind === "stderr" && /owned by another session.*if one appears/i.test(event.payload.text)));
    assert.ok(h.sent.some((message) =>
      message.type === "session_status" && message.sessionId === "held-sibling" &&
      message.status === "idle" && /owned by another session.*if one appears/i.test(message.detail ?? "")));
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("authentication recovery fans out only to matching credential scopes", async () => {
  let h!: ReturnType<typeof harness>;
  let rechecks = 0;
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => ++rechecks === 2
      ? { status: "unauthenticated" }
      : { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "completed",
    cancel: () => false,
  };
  h = harness({ providerCredentialIdentityId: "account-a" }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    if (h.prompts.length === 1) h.callbacks().onAuthenticationFailure?.();
  }, controller);
  try {
    h.manager.prompt("resume-session", "uncertain target");
    for (let index = 0; index < 5; index += 1) await tick();
    const target = h.store.readMeta("resume-session")!;
    const shared = stored(h.root, {
      sessionId: "shared-scope",
      providerCredentialScopeId: "scope-a",
      providerCredentialIdentityId: "account-a",
      providerAuthBlock: { ...target.providerAuthBlock!, recoveryId: "shared-recovery" },
      pendingApproval: { ...target.pendingApproval!, requestId: "provider-auth:shared-recovery" },
      status: "input_required",
    });
    const other = stored(h.root, {
      sessionId: "other-scope",
      providerCredentialScopeId: "scope-b",
      providerCredentialIdentityId: "account-a",
      providerAuthBlock: { ...target.providerAuthBlock!, recoveryId: "other-recovery", credentialScopeId: "scope-b" },
      pendingApproval: { ...target.pendingApproval!, requestId: "provider-auth:other-recovery" },
      status: "input_required",
    });
    const stopped = stored(h.root, {
      sessionId: "stopped-scope",
      providerCredentialScopeId: "scope-a",
      providerCredentialIdentityId: "account-a",
      providerAuthBlock: {
        ...target.providerAuthBlock!,
        recoveryId: "stopped-recovery",
        retry: { text: "never submit after Stop", images: [] },
      },
      pendingApproval: { ...target.pendingApproval!, requestId: "provider-auth:stopped-recovery" },
      status: "stopped",
    });
    h.store.create(shared);
    h.store.create(other);
    h.store.create(stopped);
    h.manager.resolvePermission("resume-session", target.pendingApproval!.requestId, "auth:revalidate");
    for (let index = 0; index < 5; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("shared-scope")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("other-scope")?.providerAuthBlock?.credentialScopeId, "scope-b");
    assert.equal(h.store.readMeta("stopped-scope")?.status, "stopped");
    assert.equal(h.store.readMeta("stopped-scope")?.providerAuthBlock, undefined);
    assert.equal(h.prompts.includes("never submit after Stop"), false);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a person's sign-in names them on their session only; sessions it recovers automatically stay unnamed (#2742)", async () => {
  let h!: ReturnType<typeof harness>;
  // As in the fan-out test above: the second probe surfaces the card, and the person's sign-in passes.
  let rechecks = 0;
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "codex", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => ++rechecks === 2
      ? { status: "unauthenticated" }
      : { status: "authenticated", identityId: "account-a" },
    startLogin: async () => "completed",
    cancel: () => false,
  };
  h = harness({ providerCredentialIdentityId: "account-a" }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    h.callbacks().onAuthenticationFailure?.();
  }, controller);
  try {
    h.manager.prompt("resume-session", "uncertain target");
    for (let index = 0; index < 5; index += 1) await tick();
    const target = h.store.readMeta("resume-session")!;
    h.store.create(stored(h.root, {
      sessionId: "shared-scope",
      providerCredentialScopeId: "scope-a",
      providerCredentialIdentityId: "account-a",
      providerAuthBlock: { ...target.providerAuthBlock!, recoveryId: "shared-recovery" },
      pendingApproval: { ...target.pendingApproval!, requestId: "provider-auth:shared-recovery" },
      status: "input_required",
    }));
    h.manager.resolvePermission("resume-session", target.pendingApproval!.requestId, "auth:login", undefined,
      { kind: "user", userId: "usr_grace" });
    for (let index = 0; index < 6; index += 1) await tick();
    const resolution = (sessionId: string) => h.store.readEvents(sessionId)
      .map((event) => event.payload)
      .filter((payload) => payload.kind === "permission_resolved")
      .at(-1);
    // Start Sign-In re-issues the card for its login, so the outcome settles that card.
    const { requestId: _login, ...own } = resolution("resume-session") as Extract<SessionEventPayload, { kind: "permission_resolved" }>;
    assert.deepEqual(own, {
      kind: "permission_resolved",
      optionId: "auth:login",
      resolvedBy: { kind: "user", userId: "usr_grace" },
    });
    assert.deepEqual(resolution("shared-scope"), {
      kind: "permission_resolved",
      requestId: "provider-auth:shared-recovery",
      optionId: "auth:automatic-retry",
    }, "the session the same sign-in recovered names nobody");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const [name, resolvedByParentSessionId, resolvedBy, expected] of [
  ["a member's dismissal names them", undefined, { kind: "user", userId: "usr_ada" }, { kind: "user", userId: "usr_ada" }],
  ["a Parent Control dismissal names nobody", "parent-session", { kind: "user", userId: "usr_ada" }, undefined],
  ["a malformed decider is dropped", undefined, { kind: "user", userId: 7 }, undefined],
  ["an older control plane's dismissal names nobody", undefined, undefined, undefined],
] as const) {
  test(`Dismiss Recovery: ${name} (#2742)`, async () => {
    let h!: ReturnType<typeof harness>;
    h = harness({
      driver: "claude-code",
      command: "claude",
      agentId: "claude-native",
    }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
      h.callbacks().onAuthenticationFailure?.();
    });
    try {
      h.manager.prompt("resume-session", "legacy auth failure");
      for (let index = 0; index < 5; index += 1) await tick();
      const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
      h.manager.resolvePermission("resume-session", requestId, "auth:dismiss", resolvedByParentSessionId, resolvedBy);
      for (let index = 0; index < 4; index += 1) await tick();
      const resolution = h.store.readEvents("resume-session")
        .map((event) => event.payload)
        .find((payload) => payload.kind === "permission_resolved");
      assert.deepEqual(resolution, {
        kind: "permission_resolved",
        requestId,
        optionId: "auth:dismiss",
        ...(expected ? { resolvedBy: expected } : {}),
      });
    } finally {
      h.manager.shutdownAll();
      h.cleanup();
    }
  });
}

test("cancelled sign-in stays blocked while changed credential context can be explicitly dismissed", async () => {
  const login = deferred<"completed" | "cancelled" | "failed">();
  let scopeId = "scope-a";
  let revalidations = 0;
  let authenticated = false;
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: scopeId, provider: "claude", canStartLogin: true, configuredCredential: false }),
    revalidate: async () => {
      revalidations += 1;
      return authenticated
        ? { status: "authenticated", identityId: "account-a" }
        : { status: "unauthenticated" };
    },
    startLogin: () => login.promise,
    cancel: () => { login.resolve("cancelled"); return true; },
  };
  const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native" },
    Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "retained");
    for (let index = 0; index < 4; index += 1) await tick();
    const requestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    h.manager.resolvePermission("resume-session", requestId, "auth:login");
    await tick();
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.options[0]?.name, "Cancel Sign-In");
    const operationRequestId = h.store.readMeta("resume-session")!.pendingApproval!.requestId;
    assert.notEqual(operationRequestId, requestId);
    h.manager.resolvePermission("resume-session", requestId, "auth:cancel");
    await tick();
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval?.requestId, operationRequestId,
      "a stale cancel cannot target the current login generation");
    h.manager.resolvePermission("resume-session", operationRequestId, "auth:cancel");
    for (let index = 0; index < 4; index += 1) await tick();
    assert.ok(h.store.readMeta("resume-session")?.providerAuthBlock);
    assert.equal(h.prompts.length, 0);

    scopeId = "scope-b";
    const before = revalidations;
    h.manager.resolvePermission("resume-session", requestId, "auth:revalidate");
    for (let index = 0; index < 4; index += 1) await tick();
    assert.equal(revalidations, before, "wrong-context request is rejected before provider status");
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock?.credentialScopeId, "scope-a");

    assert.equal(
      h.store.readMeta("resume-session")?.pendingApproval?.options.at(-1)?.name,
      "Dismiss Recovery",
    );
    h.manager.resolvePermission("resume-session", requestId, "auth:dismiss");
    for (let index = 0; index < 4; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    assert.equal(h.store.readMeta("resume-session")?.status, "idle");

    authenticated = true;
    h.manager.prompt("resume-session", "new context prompt");
    for (let index = 0; index < 6; index += 1) await tick();
    assert.deepEqual(h.prompts, ["new context prompt"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Stop clears durable authentication recovery and restart reconciliation preserves terminal state", async () => {
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => ({ status: "unauthenticated" }),
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "durable-stopped-auth",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  try {
    h.manager.prompt("resume-session", "retained before Stop", [], undefined, undefined, durable);
    for (let index = 0; index < 4; index += 1) await tick();
    assert.ok(h.store.readMeta("resume-session")?.providerAuthBlock);

    h.manager.stop("resume-session");
    assert.equal(h.store.readMeta("resume-session")?.status, "stopped");
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    assert.match(failures[0]?.[0] ?? "", /not sent.*available for retry/iu);
    assert.equal(failures[0]?.[1], "PROVIDER_AUTHENTICATION_REQUIRED");
    assert.deepEqual(h.store.readMeta("resume-session")?.providerAuthDismissedCommandIds, ["durable-stopped-auth"]);

    h.manager.reconcileStore();
    assert.equal(h.store.readMeta("resume-session")?.status, "stopped");
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.deepEqual(h.prompts, []);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Stop during provider authentication preflight cannot revive the terminal session", async () => {
  const preflight = deferred<{
    status: "unauthenticated";
  }>();
  let revalidationStarted = false;
  const controller: ProviderAuthRecoveryController = {
    describe: () => ({ id: "scope-a", provider: "claude", canStartLogin: false, configuredCredential: false }),
    revalidate: async () => {
      revalidationStarted = true;
      return preflight.promise;
    },
    startLogin: async () => "failed",
    cancel: () => false,
  };
  const h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, undefined, controller);
  try {
    h.manager.prompt("resume-session", "retained before Stop");
    for (let index = 0; index < 8 && !revalidationStarted; index += 1) await tick();
    assert.equal(revalidationStarted, true);

    h.manager.stop("resume-session");
    preflight.resolve({ status: "unauthenticated" });
    for (let index = 0; index < 4; index += 1) await tick();

    assert.equal(h.store.readMeta("resume-session")?.status, "stopped");
    assert.equal(h.store.readMeta("resume-session")?.providerAuthBlock, undefined);
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    assert.equal(h.prompts.length, 0);
    assert.equal((h.manager as any).admitted.has("resume-session"), false);
    assert.equal(h.manager.capacityState().usedUnits, 0);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("scope-less provider authentication cards can be explicitly dismissed", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code",
    command: "claude",
    agentId: "claude-native",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    h.callbacks().onAuthenticationFailure?.();
  });
  try {
    h.manager.prompt("resume-session", "legacy auth failure");
    for (let index = 0; index < 5; index += 1) await tick();
    const blocked = h.store.readMeta("resume-session")!;
    assert.equal(blocked.providerAuthBlock, undefined);
    assert.deepEqual(blocked.pendingApproval?.options.map((option) => option.name), ["Dismiss Recovery"]);

    h.manager.resolvePermission("resume-session", blocked.pendingApproval!.requestId, "auth:dismiss");
    for (let index = 0; index < 4; index += 1) await tick();
    assert.equal(h.store.readMeta("resume-session")?.pendingApproval, null);
    assert.equal(h.store.readMeta("resume-session")?.status, "idle");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("resume refreshes and persists runner-local launch material before spawning", async () => {
  let prepared = 0;
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, (meta) => {
    prepared++;
    meta.args = [...meta.args, "--credential-refreshed"];
  });
  try {
    h.manager.prompt("resume-session", "continue", []);
    await tick();
    await tick();
    assert.equal(prepared, 1);
    assert.ok(h.launches[0]?.options.args.includes("--credential-refreshed"));
    assert.ok(h.store.readMeta("resume-session")?.args.includes("--credential-refreshed"));
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("resume authorizes only a freshly discovered live session command catalog", async () => {
  const prepared = deferred<void>();
  const h = harness({
    driver: "claude-code",
    agentId: "claude-native",
    command: "claude",
  }, Promise.resolve(), Promise.resolve(), () => {}, async (meta) => {
    await prepared.promise;
    meta.sessionSlashCommands = [{ name: "deploy", source: "project", argumentHint: "<environment>" }];
    return {
      sessionCommandCatalogFresh: true,
      sessionCommandCatalogProvenance: "native:project-root",
    };
  });
  try {
    h.manager.prompt("resume-session", "continue", []);
    await tick();
    assert.equal(h.launches.length, 0, "provider spawn waits for the session-root discovery result");
    prepared.resolve();
    await tick();
    await tick();
    assert.deepEqual(h.store.readMeta("resume-session")?.sessionSlashCommands, [
      { name: "deploy", source: "project", argumentHint: "<environment>" },
    ]);
    const runtime = h.sent.findLast((message) => message.type === "session_runtime_updated");
    const command = runtime?.snapshot.agentCapabilities?.slashCommands?.[0];
    assert.deepEqual({
      name: command?.name,
      source: command?.source,
      argumentHint: command?.argumentHint,
    }, { name: "deploy", source: "project", argumentHint: "<environment>" });
    assert.match(command?.invocation?.id ?? "", /^command_[0-9a-f-]{36}$/);
    assert.match(command?.invocation?.catalogRevision ?? "", /^catalog_[0-9a-f-]{36}$/);
    assert.equal(command?.invocation?.executionMode, "passthrough");
    assert.equal(h.launches.length, 1);
  } finally {
    h.cleanup();
  }
});

test("Restart superseding deferred resume preparation keeps the replacement admission and lock", async () => {
  const entered = [deferred<void>(), deferred<void>()];
  const gates = [deferred<void>(), deferred<void>()];
  let preparations = 0;
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "stale-resume",
    queued: () => {},
    started: () => {},
    completed: () => {},
    failed: (error, code) => failures.push([error, code]),
    uncertain: () => {},
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, async () => {
    const index = preparations++;
    entered[index]?.resolve();
    await gates[index]?.promise;
  });
  try {
    assert.equal(h.manager.prompt("resume-session", "stale continuation", [], undefined, undefined, durable), true);
    await entered[0]!.promise;

    const restart = h.manager.start(launchSpec(h.root));
    await entered[1]!.promise;
    assert.deepEqual([...(h.manager as any).admitted], ["resume-session"]);

    gates[0]!.resolve();
    await tick();
    await tick();

    assert.deepEqual(
      [...(h.manager as any).admitted],
      ["resume-session"],
      "the stale resume cannot release the replacement-owned admission",
    );
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      false,
      "the stale resume cannot release the replacement-owned same-owner lock",
    );
    assert.equal(h.launches.length, 0, "both generations are still before driver construction");
    assert.deepEqual(h.disposals, [], "the stale resume has no replacement cleanup authority");
    assert.deepEqual(failures, [["session resume was superseded by a replacement", "COMMAND_CANCELLED"]]);
    assert.equal(
      h.sent.some((message) => message.type === "session_event" && message.payload.kind === "error"),
      false,
      "the superseded resume does not publish a stale launch error",
    );

    gates[1]!.resolve();
    assert.equal(await restart, true);
  } finally {
    gates[0]!.resolve();
    gates[1]!.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a finished replacement epoch protects its active turn from stale resume cleanup", async () => {
  const staleEntered = deferred<void>();
  const staleGate = deferred<void>();
  const replacementTurn = deferred<void>();
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "stale-after-finished-replacement",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  let preparations = 0;
  const h = harness(
    {},
    Promise.resolve(),
    Promise.resolve(),
    () => {},
    async () => {
      if (preparations++ !== 0) return;
      staleEntered.resolve();
      await staleGate.promise;
    },
    undefined,
    4,
    async () => replacementTurn.promise,
  );
  try {
    assert.equal(
      h.manager.prompt("resume-session", "stale continuation", [], undefined, undefined, durable),
      true,
    );
    await staleEntered.promise;

    assert.equal(await h.manager.start(launchSpec(h.root), "replacement turn"), true);
    await tick();
    assert.equal(
      (h.manager as any).launchGenerations.has("resume-session"),
      false,
      "the replacement has already finished its launch generation",
    );
    assert.deepEqual([...(h.manager as any).admitted], ["resume-session"]);

    staleGate.resolve();
    await tick();
    await tick();

    assert.deepEqual(
      failures,
      [["session resume was superseded by a replacement", "COMMAND_CANCELLED"]],
    );
    assert.deepEqual([...(h.manager as any).admitted], ["resume-session"]);
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      false,
      "the persistent replacement epoch prevents stale same-owner lock release",
    );
    assert.equal((h.manager as any).active.has("resume-session"), true);
    assert.deepEqual(h.disposals, []);

    replacementTurn.resolve();
    await tick();
    await tick();
  } finally {
    staleGate.resolve();
    replacementTurn.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling resume during deferred launch preparation releases its lock", async () => {
  const entered = deferred<void>();
  const gate = deferred<void>();
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "cancelled-prepared-resume",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, async () => {
    entered.resolve();
    await gate.promise;
  });
  try {
    assert.equal(
      h.manager.prompt("resume-session", "cancel during preparation", [], undefined, undefined, durable),
      true,
    );
    await entered.promise;
    h.manager.cancel("resume-session");
    gate.resolve();
    await tick();
    await tick();

    assert.deepEqual(
      failures,
      [["session resume was canceled before provider startup", "COMMAND_CANCELLED"]],
    );
    assert.equal((h.manager as any).admitted.size, 0);
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    gate.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling Restart during deferred launch preparation releases its lock", async () => {
  const entered = deferred<void>();
  const gate = deferred<void>();
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "cancelled-prepared-restart",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, async () => {
    entered.resolve();
    await gate.promise;
  });
  try {
    const restart = h.manager.start(launchSpec(h.root), undefined, undefined, durable);
    await entered.promise;
    h.manager.cancel("resume-session");
    gate.resolve();
    assert.equal(await restart, false);

    assert.deepEqual(
      failures,
      [["session launch was canceled before provider startup", "COMMAND_CANCELLED"]],
    );
    assert.equal((h.manager as any).admitted.size, 0);
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    gate.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Restart superseding a capacity-queued resume keeps the replacement admission wait and lock", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "capacity-queued-resume",
    queued: () => {},
    started: () => {},
    completed: () => {},
    failed: (error, code) => failures.push([error, code]),
    uncertain: () => {},
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker",
      agentSessionId: null,
      status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);

    assert.equal(
      h.manager.prompt("resume-session", "stale queued continuation", [], undefined, undefined, durable),
      true,
    );
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );

    const restart = h.manager.start(launchSpec(h.root));
    await tick();
    await tick();

    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
      "the replacement's capacity waiter survives the stale continuation",
    );
    assert.deepEqual([...internals.admitted], ["capacity-blocker"]);
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      false,
      "the stale admission cancellation cannot release the replacement-owned same-owner lock",
    );
    assert.deepEqual(failures, [["session resume was superseded by a replacement", "COMMAND_CANCELLED"]]);
    assert.equal(h.launches.length, 0);
    assert.deepEqual(h.disposals, []);
    assert.equal(
      h.sent.some((message) => message.type === "session_event" && message.payload.kind === "error"),
      false,
      "the stale admission cancellation does not publish a launch error",
    );

    internals.releaseAdmission("capacity-blocker");
    assert.equal(await restart, true);
    assert.deepEqual([...internals.admitted], ["resume-session"]);
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("prompts received during initial capacity admission join the original launch in FIFO order", async () => {
  const transitions: string[] = [];
  const lifecycle = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: () => transitions.push(`${commandId}:queued`),
    started: () => transitions.push(`${commandId}:started`),
    completed: () => transitions.push(`${commandId}:completed`),
    failed: (error) => transitions.push(`${commandId}:failed:${error}`),
    uncertain: (error) => transitions.push(`${commandId}:uncertain:${error}`),
  });
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker", agentSessionId: null, status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);

    const started = h.manager.start(launchSpec(h.root), "initial prompt");
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );
    assert.equal(h.manager.prompt("resume-session", "queued B", [], undefined, undefined, lifecycle("B")), true);
    assert.equal(h.manager.prompt("resume-session", "queued C", [], undefined, undefined, lifecycle("C")), true);
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
      "later prompts must not supersede the original admission waiter",
    );
    assert.deepEqual(transitions, ["B:queued", "C:queued"]);

    internals.releaseAdmission("capacity-blocker");
    assert.equal(await started, true);
    for (let attempt = 0; attempt < 20 && h.prompts.length < 3; attempt++) await tick();
    assert.deepEqual(h.prompts, ["initial prompt", "queued B", "queued C"]);
    assert.deepEqual(transitions, [
      "B:queued", "C:queued", "B:started", "B:completed", "C:started", "C:completed",
    ]);
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("admission-retained durable prompts expose their command id and cancel before dequeue", async () => {
  const transitions: string[] = [];
  const lifecycle: DurableCommandLifecycle = {
    commandId: "prompt-stable-b",
    queued: () => transitions.push("queued"),
    started: () => transitions.push("started"),
    completed: () => transitions.push("completed"),
    failed: (error, code) => transitions.push(`failed:${code}:${error}`),
    uncertain: (error) => transitions.push(`uncertain:${error}`),
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker", agentSessionId: null, status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);
    const started = h.manager.start(launchSpec(h.root), "initial prompt");
    await tick();
    assert.equal(h.manager.prompt(
      "resume-session", "cancel me", [], undefined, undefined, lifecycle,
    ), true);

    const projected = h.sent.filter((message) => message.type === "session_queue").at(-1)!;
    assert.equal(projected.type, "session_queue");
    assert.deepEqual(projected.queue.map((prompt) => ({ id: prompt.id, live: prompt.liveQueueObserved })), [{
      id: "prompt-stable-b",
      live: true,
    }]);

    h.manager.removeQueuedPrompt("resume-session", "prompt-stable-b");
    assert.deepEqual(transitions, [
      "queued",
      "failed:COMMAND_CANCELLED:queued command was canceled",
    ]);
    assert.deepEqual(
      h.sent.filter((message) => message.type === "session_queue").at(-1)?.queue,
      [],
      "the exact durable identity disappears from the live admission queue",
    );

    internals.releaseAdmission("capacity-blocker");
    assert.equal(await started, true);
    for (let attempt = 0; attempt < 20 && h.prompts.length < 1; attempt++) await tick();
    assert.deepEqual(h.prompts, ["initial prompt"], "cancelled work never reaches the provider");
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("stopping an admission-queued session terminalizes every retained prompt", async () => {
  const failures: string[] = [];
  const lifecycle = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push(`${commandId}:${code}:${error}`),
  });
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker", agentSessionId: null, status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);
    void h.manager.start(launchSpec(h.root), "initial prompt");
    await tick();
    h.manager.prompt("resume-session", "queued B", [], undefined, undefined, lifecycle("B"));
    h.manager.prompt("resume-session", "queued C", [], undefined, undefined, lifecycle("C"));

    h.manager.stop("resume-session");
    await tick();
    assert.deepEqual(failures, [
      "B:COMMAND_CANCELLED:session stopped before runner admission",
      "C:COMMAND_CANCELLED:session stopped before runner admission",
    ]);
    assert.equal(internals.preLaunchQueues.has("resume-session"), false);
    assert.deepEqual(
      h.sent.filter((message) => message.type === "session_queue").at(-1)?.queue,
      [],
      "stopping clears the formerly live pre-admission queue projection",
    );
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a failed initial launch terminalizes every admission-retained prompt", async () => {
  const failures: string[] = [];
  const lifecycle = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push(`${commandId}:${code}:${error}`),
  });
  const h = harness(
    {},
    async () => { throw new Error("injected initialization failure"); },
    Promise.resolve(),
    () => {},
    undefined,
    undefined,
    1,
  );
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker", agentSessionId: null, status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);
    const started = h.manager.start(launchSpec(h.root), "initial prompt");
    await tick();
    h.manager.prompt("resume-session", "queued B", [], undefined, undefined, lifecycle("B"));
    h.manager.prompt("resume-session", "queued C", [], undefined, undefined, lifecycle("C"));

    internals.releaseAdmission("capacity-blocker");
    assert.equal(await started, false);
    assert.deepEqual(failures, [
      "B:COMMAND_CANCELLED:session launch failed before runner admission",
      "C:COMMAND_CANCELLED:session launch failed before runner admission",
    ]);
    assert.equal(internals.preLaunchQueues.has("resume-session"), false);
    assert.deepEqual(
      h.sent.filter((message) => message.type === "session_queue").at(-1)?.queue,
      [],
      "launch failure clears the formerly live pre-admission queue projection",
    );
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("resume generations never capture later prompts in the initial-admission queue", async () => {
  const transitions: string[] = [];
  const lifecycle = (commandId: string): DurableCommandLifecycle => ({
    commandId,
    queued: () => transitions.push(`${commandId}:queued`),
    started: () => transitions.push(`${commandId}:started`),
    completed: () => transitions.push(`${commandId}:completed`),
    failed: () => transitions.push(`${commandId}:failed`),
    uncertain: () => transitions.push(`${commandId}:uncertain`),
  });
  const h = harness();
  const internals = h.manager as any;
  try {
    assert.equal(h.manager.prompt(
      "resume-session", "resume A", [], undefined, undefined, lifecycle("A"),
    ), true);
    assert.equal(h.manager.prompt(
      "resume-session", "resume B", [], undefined, undefined, lifecycle("B"),
    ), true);
    assert.equal(internals.preLaunchQueues.has("resume-session"), false);
    assert.equal(transitions.includes("B:queued"), false,
      "resume/recovery generations keep their existing lifecycle instead of entering preLaunchQueues");
    for (let attempt = 0; attempt < 10; attempt++) await tick();
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling a capacity-queued resume releases its lock and terminalizes its receipt", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "cancelled-capacity-resume",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker", agentSessionId: null, status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);
    assert.equal(
      h.manager.prompt("resume-session", "cancel while queued", [], undefined, undefined, durable),
      true,
    );
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );

    h.manager.cancel("resume-session");
    await tick();
    await tick();

    assert.deepEqual(
      failures,
      [["session resume was canceled before runner admission", "COMMAND_CANCELLED"]],
    );
    assert.deepEqual([...internals.admitted], ["capacity-blocker"]);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling an immediately admitted resume releases its pre-provider lock", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "cancelled-admitted-resume",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  const h = harness();
  try {
    assert.equal(
      h.manager.prompt("resume-session", "cancel before provider", [], undefined, undefined, durable),
      true,
    );
    h.manager.cancel("resume-session");
    await tick();
    await tick();

    assert.deepEqual(
      failures,
      [["session resume was canceled before provider startup", "COMMAND_CANCELLED"]],
    );
    assert.equal((h.manager as any).admitted.size, 0);
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a capacity-queued app-server Restart transfers its lock to a superseding Restart", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "superseded-restart",
    queued: () => {},
    started: () => {},
    completed: () => {},
    failed: (error, code) => failures.push([error, code]),
    uncertain: () => {},
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker",
      agentSessionId: null,
      status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);

    const staleRestart = h.manager.start(launchSpec(h.root), undefined, undefined, durable);
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );

    const replacement = h.manager.start(launchSpec(h.root));
    await tick();
    await tick();

    assert.equal(await staleRestart, false);
    assert.deepEqual(
      failures,
      [["session launch was superseded by a replacement", "COMMAND_CANCELLED"]],
    );
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      false,
      "the superseded Restart transfers its same-owner lock to the replacement",
    );

    internals.releaseAdmission("capacity-blocker");
    assert.equal(await replacement, true);
    assert.deepEqual([...internals.admitted], ["resume-session"]);
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a different-driver Restart releases a superseded app-server Restart lock", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "superseded-app-server-restart",
    queued: () => {},
    started: () => {},
    completed: () => {},
    failed: (error, code) => failures.push([error, code]),
    uncertain: () => {},
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  const releasedDrivers: Array<AgentDriverKind | undefined> = [];
  const releaseLock = h.store.releaseLock.bind(h.store);
  h.store.releaseLock = (sessionId, owner) => {
    if (sessionId === "resume-session") {
      releasedDrivers.push(h.store.readMeta(sessionId)?.driver);
    }
    releaseLock(sessionId, owner);
  };
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker",
      agentSessionId: null,
      status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);

    const staleRestart = h.manager.start(launchSpec(h.root), undefined, undefined, durable);
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );

    const replacement = h.manager.start({
      ...launchSpec(h.root),
      agentId: "claude",
      driver: "claude-code",
      command: "claude",
    });
    await tick();
    await tick();

    assert.equal(await staleRestart, false);
    assert.deepEqual(
      failures,
      [["session launch was superseded by a replacement", "COMMAND_CANCELLED"]],
    );
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
      "the different-driver replacement retains runner admission",
    );
    assert.deepEqual(
      releasedDrivers,
      ["claude-code"],
      "the replacement row is durable before the obsolete app-server lock is released",
    );
    assert.deepEqual(
      competingProcessLockState(h.root),
      { driver: "claude-code", acquired: true },
      "a competing runner observes the replacement row and acquires promptly without stale recovery",
    );

    internals.releaseAdmission("capacity-blocker");
    assert.equal(await replacement, true);
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling a capacity-queued app-server Restart releases its resumable-thread lock", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "cancelled-restart",
    queued: () => {},
    started: () => {},
    completed: () => {},
    failed: (error, code) => failures.push([error, code]),
    uncertain: () => {},
  };
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1);
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker",
      agentSessionId: null,
      status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);

    const restart = h.manager.start(launchSpec(h.root), undefined, undefined, durable);
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );

    h.manager.cancel("resume-session");
    assert.equal(await restart, false);
    assert.deepEqual(
      failures,
      [["session launch was canceled before runner admission", "COMMAND_CANCELLED"]],
    );
    assert.deepEqual([...internals.admitted], ["capacity-blocker"]);
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      true,
      "cancellation without a replacement releases the queued Restart's lock",
    );
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling an immediately admitted app-server Restart releases its pre-provider lock", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "cancelled-admitted-restart",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  const h = harness();
  try {
    const restart = h.manager.start(launchSpec(h.root), undefined, undefined, durable);
    h.manager.cancel("resume-session");
    assert.equal(await restart, false);

    assert.deepEqual(
      failures,
      [["session launch was canceled before provider startup", "COMMAND_CANCELLED"]],
    );
    assert.equal((h.manager as any).admitted.size, 0);
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("value-identical session command discovery does not publish a redundant runtime update", async () => {
  const prior = [{ name: "deploy", source: "project" as const, argumentHint: "<environment>" }];
  const h = harness({ sessionSlashCommands: prior }, Promise.resolve(), Promise.resolve(), () => {}, (meta) => {
    meta.sessionSlashCommands = prior.map((command) => ({ ...command }));
  });
  try {
    h.manager.prompt("resume-session", "continue", []);
    await tick();
    await tick();
    // Rediscovery itself publishes nothing. The one update is the Codex thread authorizing its
    // (unchanged) catalog, which is what makes those commands invocable.
    const updates = h.sent.filter((message) => message.type === "session_runtime_updated");
    assert.equal(updates.length, 1);
    const [update] = updates;
    assert.ok(update?.type === "session_runtime_updated" &&
      update.snapshot.agentCapabilities?.slashCommands?.every((command) => command.invocation));
    assert.deepEqual(h.store.readMeta("resume-session")?.sessionSlashCommands, prior);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a restarted over-budget orphan waits for re-arm without launching a provider", async () => {
  const h = harness({
    driver: "claude-code", agentId: "claude-code", command: "claude",
    agentSessionId: "claude-session", config: { costBudgetUsd: 8 }, costUsd: 8.33,
    backgroundWorkState: "orphaned", pendingBackgroundTaskIds: ["task-held"],
    orphanedWork: { pendingTaskIds: ["task-held"], markedAt: 10, reason: "process_exit" },
  });
  try {
    await (h.manager as any).runOrphanRecovery("resume-session");
    assert.equal(h.launches.length, 0);
    assert.equal(h.prompts.length, 0);
    assert.equal(h.store.readMeta("resume-session")?.status, "idle");
    assert.ok(h.sent.some((message) => message.type === "session_runtime_updated" &&
      message.snapshot.status === "idle" && message.snapshot.costUsd === 8.33));
    h.manager.rearmGovernance("resume-session", { costBudgetUsd: 16.33 });
    await (h.manager as any).runOrphanRecovery("resume-session");
    await shortDelay();
    assert.equal(h.launches.length, 1);
    assert.equal(h.prompts.length, 1);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup automatically resumes durable Claude orphan work without a user message", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "orphaned",
    pendingBackgroundTaskIds: ["task-1"],
    orphanedWork: { pendingTaskIds: ["task-1"], markedAt: 10, reason: "process_exit" },
  });
  try {
    h.manager.reconcileStore();
    await shortDelay();
    await tick();
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0]?.options.resumeId, "claude-session");
    assert.equal(h.launches[0]?.options.sessionStateDir, h.store.sessionPath("resume-session"));
    assert.match(h.prompts[0] ?? "", /consume queued background-task notifications/i);
    assert.equal(
      h.store.readEvents("resume-session").some((event) => event.payload.kind === "user_message"),
      false,
      "the runner-owned continuation must not impersonate the user",
    );
    assert.ok(h.store.readEvents("resume-session").some((event) =>
      event.payload.kind === "stderr" && /resumed orphaned background work automatically/i.test(event.payload.text)));
    assert.equal(h.store.readMeta("resume-session")?.orphanedWork, undefined);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
    assert.deepEqual(h.store.readMeta("resume-session")?.recoveredBackgroundTaskIds, ["task-1"]);
    const promptCount = h.prompts.length;
    h.manager.recoverAllOrphanedWork();
    h.manager.recoverOrphanedWork("resume-session");
    await shortDelay();
    assert.equal(h.prompts.length, promptCount, "handled recovery work must not become billable again");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup reconciliation mirrors legacy checkpoint refs for known sessions", async () => {
  const repo = mkdtempSync(join(tmpdir(), "wollipog-ref-reconcile-"));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "tracked.txt"), "checkpoint\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const tree = git(repo, ["rev-parse", "HEAD^{tree}"]);
  git(repo, ["update-ref", "refs/mam/resume-session/turn-1", tree]);
  git(repo, ["update-ref", "refs/mam/resume-session/fork-1", tree]);
  const h = harness({ repoPath: repo, worktreePath: repo, turnCount: 1 });
  try {
    h.manager.reconcileStore();
    for (let attempt = 0; attempt < 100; attempt++) {
      if (git(repo, ["for-each-ref", "--format=%(refname)", "refs/wollipog/resume-session/"])) break;
      await shortDelay();
    }
    assert.equal(git(repo, ["rev-parse", "refs/wollipog/resume-session/turn-1"]), tree);
    assert.equal(git(repo, ["rev-parse", "refs/wollipog/resume-session/fork-1"]), tree);
    assert.equal(git(repo, ["rev-parse", "refs/mam/resume-session/turn-1"]), tree);
    assert.equal(git(repo, ["rev-parse", "refs/mam/resume-session/fork-1"]), tree);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("startup checkpoint maintenance has a deterministic fixed concurrency ceiling", async (t) => {
  const h = harness();
  const gate = deferred<void>();
  const sessionCount = 17;
  let active = 0;
  let highWater = 0;
  let started = 0;
  t.after(() => setGitRunnerForTests());
  try {
    h.store.patchMeta("resume-session", {
      repoPath: h.root,
      worktreePath: h.root,
      status: "stopped",
      indexReset: true,
    });
    for (let index = 1; index < sessionCount; index++) {
      h.store.create(stored(h.root, {
        sessionId: `sync-session-${index}`,
        repoPath: h.root,
        worktreePath: h.root,
        agentSessionId: null,
        status: "stopped",
        indexReset: true,
      }));
    }
    setGitRunnerForTests(async (_cwd, args) => {
      if (args[0] === "for-each-ref" && args[2]?.startsWith("refs/wollipog/")) {
        active++;
        started++;
        highWater = Math.max(highWater, active);
        await gate.promise;
        active--;
      }
      return "";
    });

    h.manager.reconcileStore();
    for (let attempt = 0; attempt < 100 && started < 4; attempt++) await shortDelay();
    assert.equal(started, 4, "only the fixed-cap first wave may enter Git before release");
    assert.equal(highWater, 4);
    await shortDelay();
    assert.equal(started, 4, "queued sessions cannot start while every slot is occupied");

    gate.resolve();
    for (let attempt = 0; attempt < 200; attempt++) {
      if (started === sessionCount && (h.manager as any).checkpointRefSyncs.size === 0) break;
      await shortDelay();
    }
    assert.equal(started, sessionCount);
    assert.equal(highWater, 4, "the high-water mark stays at the fixed process cap");
    assert.equal((h.manager as any).checkpointRefMaintenanceActive, 0);
    assert.equal((h.manager as any).checkpointRefMaintenanceQueue.length, 0);
  } finally {
    gate.resolve();
    for (let attempt = 0; attempt < 100 && (h.manager as any).checkpointRefSyncs.size > 0; attempt++) {
      await shortDelay();
    }
    setGitRunnerForTests();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a pre-submission recovery launch failure remains retryable without duplicate provider work", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "orphaned",
    pendingBackgroundTaskIds: ["retryable-task"],
    orphanedWork: { pendingTaskIds: ["retryable-task"], markedAt: 10, reason: "process_exit" },
  }, (launchIndex) => launchIndex === 0
    ? Promise.reject(new Error("transient launch failure"))
    : Promise.resolve());
  try {
    h.manager.recoverOrphanedWork("resume-session");
    await shortDelay();
    await tick();
    assert.equal(h.launches.length, 1);
    assert.equal(h.prompts.length, 0);
    assert.equal(h.store.readMeta("resume-session")?.orphanedWork?.recoveryAttemptedAt, undefined);

    await (h.manager as any).runOrphanRecovery("resume-session");
    await tick();
    await tick();
    assert.equal(h.launches.length, 2);
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0] ?? "", /consume queued background-task notifications/i);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a live Claude orphan callback persists first and triggers recovery without human input", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
  });
  try {
    h.manager.prompt("resume-session", "ordinary user turn", []);
    await tick();
    await tick();
    assert.deepEqual(h.prompts, ["ordinary user turn"]);
    h.callbacks().onBackgroundWork?.({
      state: "orphaned",
      pendingTaskIds: ["task-2"],
      oldestPendingAt: 20,
      reason: "ceiling",
    });
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "orphaned");
    assert.deepEqual(h.store.readMeta("resume-session")?.orphanedWork?.pendingTaskIds, ["task-2"]);
    await shortDelay();
    await tick();
    assert.equal(h.prompts.length, 2);
    assert.match(h.prompts[1] ?? "", /reconcile every orphaned task/i);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
    assert.equal(h.store.readMeta("resume-session")?.orphanedWork, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("two idle managed-job completions cross one durable barrier and resume the parent once", async () => {
  const parentTurn = deferred<void>();
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async (text) => {
    if (text === "launch background jobs") await parentTurn.promise;
    else if (/deliver the parent workflow's final user-visible result/i.test(text)) {
      h.callbacks().onEvent({ kind: "agent_message", text: "All managed jobs finished." });
    }
  });
  try {
    h.manager.prompt("resume-session", "launch background jobs", []);
    await tick();
    await tick();
    h.callbacks().onBackgroundWork?.({
      state: "running",
      pendingTaskIds: ["task-1", "task-2"],
      jobs: [
        { id: "task-1", toolUseId: "spawn-1", launchType: "agent", startedAt: 10 },
        { id: "task-2", toolUseId: "spawn-2", launchType: "workflow", startedAt: 11, outputFile: "/tmp/task-2.output" },
      ],
    });
    const registered = h.store.readMeta("resume-session")?.backgroundJobs ?? [];
    assert.equal(registered.length, 2);
    assert.ok(registered.every((job) => job.parentTurnId !== "unknown"));
    assert.ok(registered.every((job) => job.runnerId === "runner" && job.workspaceId === "workspace"));
    assert.equal(registered[1]?.outputReference, "/tmp/task-2.output");
    parentTurn.resolve();
    await tick();
    await tick();

    h.callbacks().onBackgroundWork?.({
      state: "running",
      pendingTaskIds: ["task-2"],
      jobs: [{ id: "task-2", toolUseId: "spawn-2", launchType: "workflow", startedAt: 11 }],
      terminalJobs: [{
        id: "task-1", toolUseId: "spawn-1", launchType: "agent", startedAt: 10,
        status: "completed", terminalAt: 20, continuationRequired: true,
      }],
    });
    await shortDelay();
    assert.deepEqual(h.prompts, ["launch background jobs"], "the barrier waits for every managed job");

    h.callbacks().onBackgroundWork?.({
      state: null,
      pendingTaskIds: [],
      terminalJobs: [{
        id: "task-2", toolUseId: "spawn-2", launchType: "workflow", startedAt: 11,
        outputFile: "/tmp/task-2.output", status: "failed", terminalAt: 21,
        continuationRequired: true,
      }],
    });
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "continuation_pending");
    await shortDelay();
    await tick();
    assert.equal(h.prompts.length, 2);
    assert.match(h.prompts[1] ?? "", /deliver the parent workflow's final user-visible result/i);
    assert.match(h.prompts[1] ?? "", /"id":"task-1","launchType":"agent","status":"completed","terminalAt":20/);
    assert.match(h.prompts[1] ?? "", /"id":"task-2","launchType":"workflow","status":"failed","terminalAt":21/);
    assert.equal(h.prompts[1]?.includes("outputReference"), false, "provider-local output references stay private");
    const delivered = h.store.readMeta("resume-session")?.backgroundJobs ?? [];
    assert.ok(delivered.every((job) => job.continuationQueuedAt));
    assert.equal(new Set(delivered.map((job) => job.continuationId)).size, 1);
    assert.ok(delivered.every((job) => job.continuationSubmittedAt));
    assert.ok(delivered.every((job) => job.continuationAcceptedAt));
    assert.ok(delivered.every((job) => job.assistantResultPersistedAt));
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
    assert.equal(
      h.store.readEvents("resume-session").filter((event) => event.payload.kind === "user_message").length,
      1,
      "the continuation never impersonates a second user message",
    );
    assert.deepEqual(
      h.store.readEvents("resume-session").flatMap((event) =>
        event.payload.kind === "background_continuation_delivered" ? [event.payload] : []),
      [{
        kind: "background_continuation_delivered",
        continuationId: delivered[0]!.continuationId,
        parentTurnId: delivered[0]!.parentTurnId,
        results: [
          { id: "task-1", launchType: "agent", status: "completed", terminalAt: 20 },
          { id: "task-2", launchType: "workflow", status: "failed", terminalAt: 21 },
        ],
      }],
      "v83 emits one structured, replayable delivery proof with provider-neutral terminal evidence",
    );
    const stderr = h.store.readEvents("resume-session").flatMap((event) =>
      event.payload.kind === "stderr" ? [event.payload.text] : []);
    assert.ok(stderr.includes("Runner continued after managed background work completed."));
    assert.equal(stderr.includes("Runner resumed orphaned background work automatically."), false);
  } finally {
    parentTurn.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("an in-turn managed completion is persisted without a synthetic continuation", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async (text) => {
    if (text !== "finish inline") return;
    h.callbacks().onBackgroundWork?.({
      state: "running",
      pendingTaskIds: ["inline-job"],
      jobs: [{ id: "inline-job", toolUseId: "inline-tool", launchType: "agent", startedAt: 10 }],
    });
    h.callbacks().onBackgroundWork?.({
      state: null,
      pendingTaskIds: [],
      terminalJobs: [{
        id: "inline-job", toolUseId: "inline-tool", launchType: "agent", startedAt: 10,
        status: "completed", terminalAt: 20, continuationRequired: false,
      }],
    });
    h.callbacks().onEvent({ kind: "agent_message", text: "Inline result delivered." });
  });
  try {
    h.manager.prompt("resume-session", "finish inline", []);
    await tick();
    await tick();
    assert.deepEqual(h.prompts, ["finish inline"]);
    const job = h.store.readMeta("resume-session")?.backgroundJobs?.[0];
    assert.ok(job?.assistantResultPersistedAt);
    assert.equal(job?.continuationQueuedAt, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const ceiling of ["cost", "tools"] as const) test(`restarted background continuation respects the ${ceiling} ceiling until re-arm`, async () => {
  const h = harness({
    driver: "claude-code", agentId: "claude-code", command: "claude",
    agentSessionId: "claude-session", costUsd: 8.33,
    config: ceiling === "cost" ? { costBudgetUsd: 8 } : { maxToolCalls: 1 },
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "held-job", parentTurnId: "turn-1", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-held",
    }],
  });
  try {
    if (ceiling === "tools") h.store.appendEvent("resume-session", {
      kind: "tool_call", toolCallId: "tool-1", title: "Read", status: "completed",
    });
    h.manager.reconcileStore();
    await shortDelay();
    await tick();
    assert.equal(h.launches.length, 0, "a held continuation must not initialize a provider");
    assert.deepEqual(h.prompts, []);
    assert.equal(h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.continuationSubmittedAt, undefined);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "continuation_pending");
    h.manager.rearmGovernance("resume-session", ceiling === "cost" ? { costBudgetUsd: 16.33 } : { maxToolCalls: 2 });
    await (h.manager as any).runBackgroundContinuation("resume-session");
    await tick();
    assert.equal(h.launches.length, 1);
    assert.equal(h.prompts.length, 1);
    await (h.manager as any).runBackgroundContinuation("resume-session");
    assert.equal(h.prompts.length, 1, "repeated recovery must not duplicate accepted delivery");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const hold of ["governance", "control_plane"] as const) test(`live background continuation preserves a ${hold} hold`, async () => {
  const h = harness({ driver: "claude-code", agentId: "claude-code", command: "claude" });
  try {
    h.manager.prompt("resume-session", "warm up");
    await tick();
    await tick();
    const entry = (h.manager as any).active.get("resume-session");
    assert.ok(entry && !entry.running);
    if (hold === "governance") entry.governanceTripped = "cost_budget";
    else h.manager.rearmGovernance("resume-session", {}, "control_plane");
    h.store.patchMeta("resume-session", {
      backgroundWorkState: "continuation_pending",
      backgroundJobs: [{
        id: "held-job", parentTurnId: "turn-1", runnerId: "runner", workspaceId: "workspace",
        context: { kind: "native" }, launchType: "agent", registeredAt: 1,
        terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
        continuationQueuedAt: 3, continuationId: "bgcont-held",
      }],
    });
    await (h.manager as any).runBackgroundContinuation("resume-session");
    assert.deepEqual(h.prompts, ["warm up"]);
    assert.equal(entry.queue.length, 0);
    assert.ok((h.manager as any).backgroundContinuationTimers.has("resume-session"));
    h.manager.rearmGovernance("resume-session", { costBudgetUsd: 10 });
    await (h.manager as any).runBackgroundContinuation("resume-session");
    await shortDelay();
    assert.equal(h.prompts.length, 2);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("restart retries queued continuation but never replays a submitted continuation", async () => {
  const queuedJob = {
    id: "queued-job",
    parentTurnId: "turn-1",
    runnerId: "runner",
    workspaceId: "workspace",
    context: { kind: "native" as const },
    launchType: "agent" as const,
    registeredAt: 1,
    terminalStatus: "completed" as const,
    terminalObservedAt: 2,
    continuationRequired: true,
    continuationQueuedAt: 3,
    continuationId: "bgcont-restart",
  };
  let queued!: ReturnType<typeof harness>;
  queued = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [queuedJob],
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async (text) => {
    if (/deliver the parent workflow's final user-visible result/i.test(text)) {
      queued.callbacks().onEvent({ kind: "agent_message", text: "Recovered delivery." });
    }
  });
  try {
    queued.manager.reconcileStore();
    await shortDelay();
    await tick();
    assert.equal(queued.prompts.length, 1);
    assert.equal(queued.store.readMeta("resume-session")?.backgroundWorkState, undefined);
  } finally {
    queued.manager.shutdownAll();
    queued.cleanup();
  }

  const submitted = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{ ...queuedJob, continuationSubmittedAt: 4 }],
  });
  try {
    submitted.manager.reconcileStore();
    submitted.manager.recoverAllOrphanedWork();
    await shortDelay();
    assert.deepEqual(submitted.prompts, [], "an uncertain submitted continuation is never duplicated");
    assert.equal(submitted.store.readMeta("resume-session")?.backgroundWorkState, "continuation_pending");
  } finally {
    submitted.manager.shutdownAll();
    submitted.cleanup();
  }

  // A failed Claude session with an eligible queued continuation must prioritize a saved Agent
  // Questions change ahead of a stopped replay backlog on budgeted shutdown so its automatic
  // restart resume uses the saved guidance before control-plane replay arrives (#5219).
  const failedQueued = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    status: "failed",
    agentSessionId: "claude-failed-session",
    agentQuestions: "structured",
    questionGuidanceDelivered: true,
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [queuedJob],
  });
  try {
    // Seed an older stopped backlog entry in the store first.
    const backlogMeta = {
      ...failedQueued.store.readMeta("resume-session")!,
      sessionId: "s_stopped_backlog",
      status: "stopped" as const,
      backgroundWorkState: undefined,
      backgroundJobs: [],
    };
    failedQueued.store.create(backlogMeta);
    failedQueued.store.readMeta("resume-session"); // warm cache as startup reconcile does
    assert.equal(failedQueued.manager.preferenceSyncPriority("resume-session"), "high");
    assert.equal(failedQueued.manager.preferenceSyncPriority("s_stopped_backlog"), "normal");
    failedQueued.store.patchMeta("s_stopped_backlog", { agentQuestions: "text" });
    failedQueued.manager.applySyncedPreferences("resume-session", { agentQuestions: "none" }, { priority: "high" });
    const flushedOrder: string[] = [];
    const origFlush = failedQueued.store.flush.bind(failedQueued.store);
    failedQueued.store.flush = (id: string) => {
      flushedOrder.push(id);
      origFlush(id);
    };
    failedQueued.manager.shutdownAll();
    assert.equal(flushedOrder[0], "resume-session", "failed session with queued continuation flushes before stopped backlog");

    // Restart with a fresh SessionStore + SessionManager (no control-plane replay sent yet).
    const restartedStore = new SessionStore(failedQueued.root);
    assert.equal(restartedStore.readMeta("resume-session")?.agentQuestions, "none");
    const restartedLaunches: Array<{ options: { artifactGuidance?: string } }> = [];
    const restarted = new SessionManager(
      () => {},
      () => {},
      restartedStore,
      "runner-restarted",
      undefined,
      (_driver, options) => {
        restartedLaunches.push({ options });
        return {
          pid: 99,
          initialize: async () => {},
          newSession: async () => {},
          prompt: async () => "end_turn" as const,
          cancel: () => {},
          dispose: () => {},
          setConfig: async () => {},
          resolvePermission: () => false,
          agentSessionId: () => "claude-failed-session",
        };
      },
    );
    try {
      restarted.reconcileStore();
      for (let i = 0; i < 100 && !restartedLaunches.length; i++) await shortDelay();
      assert.equal(restartedLaunches.length, 1, "automatic continuation launched on restart");
      const guidance = restartedLaunches[0]!.options.artifactGuidance ?? "";
      assert.ok(guidance.includes(QUESTION_GUIDANCE_RETRACTION), "restarted continuation retracts old Structured Questions guidance");
      assert.doesNotMatch(guidance, /Agent Questions:/);
    } finally {
      restarted.shutdownAll();
    }
  } finally {
    failedQueued.cleanup();
  }

  // A failed Claude session with persisted pendingBackgroundTaskIds (before orphan discovery has
  // stamped orphanedWork) must also be treated as preference-priority without an explicit priority
  // override, so a one-write shutdown budget preserves its saved Agent Questions setting (#5219).
  const failedPendingTask = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    status: "failed",
    agentSessionId: "claude-failed-pending-task",
    agentQuestions: "structured",
    questionGuidanceDelivered: true,
    pendingBackgroundTaskIds: ["bg-task-pending"],
    backgroundWorkState: "running",
  });
  try {
    const backlogMeta = {
      ...failedPendingTask.store.readMeta("resume-session")!,
      sessionId: "s_stopped_backlog_pending",
      status: "stopped" as const,
      pendingBackgroundTaskIds: [],
      backgroundWorkState: undefined,
    };
    failedPendingTask.store.create(backlogMeta);
    failedPendingTask.store.readMeta("resume-session");
    assert.equal(failedPendingTask.manager.preferenceSyncPriority("resume-session"), "high");
    failedPendingTask.store.patchMeta("s_stopped_backlog_pending", { agentQuestions: "text" });
    // Apply through the normal setter (no explicit priority override) to exercise cached priority.
    failedPendingTask.manager.setAgentQuestions("resume-session", "none");
    const origNow = performance.now.bind(performance);
    let nowCalls = 0;
    const origDesc = Object.getOwnPropertyDescriptor(performance, "now");
    Object.defineProperty(performance, "now", {
      configurable: true,
      value: () => (++nowCalls <= 2 ? 0 : 10_000),
    });
    try {
      failedPendingTask.manager.shutdownAll();
    } finally {
      if (origDesc) Object.defineProperty(performance, "now", origDesc);
      else Object.defineProperty(performance, "now", { configurable: true, value: origNow });
    }
    const reopenedStore = new SessionStore(failedPendingTask.root);
    assert.equal(
      reopenedStore.readMeta("resume-session")?.agentQuestions,
      "none",
      "failed session with pendingBackgroundTaskIds persisted ahead of stopped backlog under a one-write budget",
    );
    assert.equal(reopenedStore.readMeta("s_stopped_backlog_pending")?.agentQuestions, "structured");
  } finally {
    failedPendingTask.cleanup();
  }

  const accepted = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{ ...queuedJob, continuationSubmittedAt: 4, continuationAcceptedAt: 5 }],
  });
  try {
    accepted.manager.reconcileStore();
    await shortDelay();
    assert.deepEqual(accepted.prompts, [], "an accepted continuation is never replayed after restart");
    assert.ok(accepted.store.readMeta("resume-session")?.backgroundJobs?.[0]?.continuationMissingResultAt);
    assert.equal(accepted.store.readMeta("resume-session")?.backgroundWorkState, undefined);
  } finally {
    accepted.manager.shutdownAll();
    accepted.cleanup();
  }
});

test("an accepted continuation ending without an assistant message becomes terminal", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "empty-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-empty",
    }],
  });
  try {
    h.manager.reconcileStore();
    await shortDelay();
    await tick();
    const job = h.store.readMeta("resume-session")?.backgroundJobs?.[0];
    assert.ok(job?.continuationAcceptedAt);
    assert.ok(job?.continuationMissingResultAt);
    assert.equal(job?.assistantResultPersistedAt, undefined);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
    assert.equal(h.prompts.length, 1, "the continuation is submitted at most once");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a partial assistant stream terminally marks an accepted continuation without replay", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "partial-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-partial",
    }],
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    h.callbacks().onEvent({ kind: "agent_message", text: "Partial result" });
    throw new Error("provider process exited before the turn completed");
  });
  try {
    h.manager.reconcileStore();
    await shortDelay();
    await tick();
    const job = h.store.readMeta("resume-session")?.backgroundJobs?.[0];
    assert.ok(job?.continuationSubmittedAt);
    assert.ok(job?.continuationAcceptedAt);
    assert.equal(job?.assistantResultPersistedAt, undefined);
    assert.ok(job?.continuationMissingResultAt);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
    assert.equal(
      h.store.readEvents("resume-session").some((event) =>
        (event.payload.kind === "stderr" &&
          event.payload.text === "Managed background continuation delivered: bgcont-partial") ||
        (event.payload.kind === "background_continuation_delivered" &&
          event.payload.continuationId === "bgcont-partial")),
      false,
    );
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("parent-turn barriers remain independent when another workflow is still running", () => {
  const h = harness({
    driver: "claude-code",
    backgroundJobs: [
      {
        id: "job-a", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
        context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      },
      {
        id: "job-b", parentTurnId: "turn-b", runnerId: "runner", workspaceId: "workspace",
        context: { kind: "native" }, launchType: "workflow", registeredAt: 2,
      },
    ],
  });
  try {
    const first = (h.manager as any).mergeDurableBackgroundJobs(
      h.store.readMeta("resume-session"),
      {
        state: "running",
        pendingTaskIds: ["job-b"],
        jobs: [{ id: "job-b", launchType: "workflow", startedAt: 2 }],
        terminalJobs: [{
          id: "job-a", launchType: "agent", startedAt: 1, status: "completed",
          terminalAt: 3, continuationRequired: true,
        }],
      },
      undefined,
    );
    assert.deepEqual(first.queuedJobIds, ["job-a"], "turn B cannot hold turn A's terminal barrier");
    const jobA = first.jobs.find((job: any) => job.id === "job-a");
    assert.ok(jobA?.continuationId);

    h.store.patchMeta("resume-session", { backgroundJobs: first.jobs });
    const second = (h.manager as any).mergeDurableBackgroundJobs(
      h.store.readMeta("resume-session"),
      {
        state: null,
        pendingTaskIds: [],
        terminalJobs: [{
          id: "job-b", launchType: "workflow", startedAt: 2, status: "completed",
          terminalAt: 4, continuationRequired: true,
        }],
      },
      undefined,
    );
    const jobB = second.jobs.find((job: any) => job.id === "job-b");
    assert.ok(jobB?.continuationId);
    assert.notEqual(jobA.continuationId, jobB.continuationId);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a ready parent barrier stays continuation-pending while unrelated work runs", () => {
  const h = harness({
    driver: "claude-code",
    backgroundJobs: [
      {
        id: "ready-job", parentTurnId: "turn-ready", runnerId: "runner", workspaceId: "workspace",
        context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      },
      {
        id: "running-job", parentTurnId: "turn-running", runnerId: "runner", workspaceId: "workspace",
        context: { kind: "native" }, launchType: "workflow", registeredAt: 2,
      },
    ],
  });
  try {
    (h.manager as any).onDriverBackgroundWork("resume-session", {
      state: "running",
      pendingTaskIds: ["running-job"],
      jobs: [{ id: "running-job", launchType: "workflow", startedAt: 2 }],
      terminalJobs: [{
        id: "ready-job", launchType: "agent", startedAt: 1, status: "completed",
        terminalAt: 3, continuationRequired: true,
      }],
    });
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "continuation_pending");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup treats pending work masked by continuation-pending as orphaned after process loss", () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    pendingBackgroundTaskIds: ["still-running"],
    backgroundJobs: [{
      id: "ready-job", parentTurnId: "turn-ready", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-ready",
    }, {
      id: "still-running", parentTurnId: "turn-running", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "workflow", registeredAt: 4,
    }],
  });
  try {
    h.manager.reconcileStore();
    const reconciled = h.store.readMeta("resume-session");
    assert.equal(reconciled?.backgroundWorkState, "orphaned");
    assert.deepEqual(reconciled?.orphanedWork?.pendingTaskIds, ["still-running"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a running continuation generation cannot be queued again before provider submission", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "dedup-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-dedup",
    }],
  });
  try {
    h.manager.prompt("resume-session", "establish live driver");
    for (let index = 0; index < 6 && h.prompts.length === 0; index += 1) await tick();
    const entry = (h.manager as any).active.get("resume-session");
    assert.ok(entry);
    entry.currentBackgroundJobIds = ["dedup-job"];

    await (h.manager as any).runBackgroundContinuation("resume-session");
    assert.deepEqual(entry.queue, []);
    assert.deepEqual(h.prompts, ["establish live driver"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("durable job retention drops delivered history before unresolved obligations", () => {
  const unresolved = Array.from({ length: 128 }, (_, index) => ({
    id: `pending-${index}`,
    parentTurnId: `turn-${index}`,
    runnerId: "runner",
    workspaceId: "workspace",
    context: { kind: "native" as const },
    launchType: "agent" as const,
    registeredAt: index,
  }));
  const h = harness({
    driver: "claude-code",
    backgroundJobs: [
      ...unresolved,
      {
        id: "delivered-old", parentTurnId: "turn-old", runnerId: "runner", workspaceId: "workspace",
        context: { kind: "native" }, launchType: "agent", registeredAt: 200,
        assistantResultPersistedAt: 201,
      },
      {
        id: "delivered-new", parentTurnId: "turn-new", runnerId: "runner", workspaceId: "workspace",
        context: { kind: "native" }, launchType: "agent", registeredAt: 202,
        assistantResultPersistedAt: 203,
      },
    ],
  });
  try {
    const merged = (h.manager as any).mergeDurableBackgroundJobs(
      h.store.readMeta("resume-session"),
      { state: "running", pendingTaskIds: unresolved.map((job) => job.id) },
      undefined,
    );
    assert.equal(merged.jobs.length, 128);
    assert.ok(merged.jobs.every((job: any) => !job.assistantResultPersistedAt));
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("provider task promotion preserves the provisional job's parent turn", () => {
  const h = harness({ driver: "claude-code" });
  try {
    const provisional = (h.manager as any).mergeDurableBackgroundJobs(
      h.store.readMeta("resume-session"),
      {
        state: "running",
        pendingTaskIds: ["tool:spawn-1"],
        jobs: [{ id: "tool:spawn-1", toolUseId: "spawn-1", launchType: "agent", startedAt: 10 }],
      },
      "parent-turn",
    );
    h.store.patchMeta("resume-session", { backgroundJobs: provisional.jobs });
    const promoted = (h.manager as any).mergeDurableBackgroundJobs(
      h.store.readMeta("resume-session"),
      {
        state: "running",
        pendingTaskIds: ["provider-task-1"],
        jobs: [{ id: "provider-task-1", toolUseId: "spawn-1", launchType: "agent", startedAt: 11 }],
      },
      undefined,
    );
    assert.equal(promoted.jobs.length, 1);
    assert.equal(promoted.jobs[0]?.id, "provider-task-1");
    assert.equal(promoted.jobs[0]?.parentTurnId, "parent-turn");
    assert.equal(promoted.jobs[0]?.registeredAt, 10);
    assert.equal(promoted.jobs[0]?.replacesJobId, "tool:spawn-1", "the control plane is told which record it replaces (#3073)");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a provider task first seen without its tool use retires the provisional record once tied to it (#3073)", () => {
  const h = harness({ driver: "claude-code" });
  try {
    const merge = (update: Record<string, unknown>) => {
      const merged = (h.manager as any).mergeDurableBackgroundJobs(h.store.readMeta("resume-session"), update, "parent-turn");
      h.store.patchMeta("resume-session", { backgroundJobs: merged.jobs });
      return merged as { jobs: Array<{ id: string; terminalObservedAt?: number; replacesJobId?: string }>; queuedJobIds: string[] };
    };
    const sibling = { id: "shell-1", toolUseId: "spawn-shell", launchType: "shell", startedAt: 9 };
    merge({ state: "running", pendingTaskIds: ["shell-1", "tool:spawn-1"],
      jobs: [sibling, { id: "tool:spawn-1", toolUseId: "spawn-1", launchType: "agent", startedAt: 10 }] });
    // task_started named no tool use: both records are listed, as the driver still holds both.
    assert.deepEqual(merge({ state: "running", pendingTaskIds: ["provider-task-1", "shell-1", "tool:spawn-1"],
      jobs: [{ id: "provider-task-1", launchType: "unknown", startedAt: 11 }, sibling,
        { id: "tool:spawn-1", toolUseId: "spawn-1", launchType: "agent", startedAt: 10 }] }).jobs.map((job) => job.id),
    ["shell-1", "tool:spawn-1", "provider-task-1"]);
    // The async-launch result ties the provider id to the tool use; the driver drops its placeholder.
    const tied = merge({ state: "running", pendingTaskIds: ["provider-task-1", "shell-1"],
      jobs: [{ id: "provider-task-1", toolUseId: "spawn-1", launchType: "unknown", startedAt: 11 }, sibling] }).jobs;
    assert.deepEqual(tied.map((job) => [job.id, job.replacesJobId]),
      [["shell-1", undefined], ["provider-task-1", "tool:spawn-1"]], "one job for the agent, not a placeholder beside it");
    // When both finish, nothing from the launch is left unfinished, so the turn's continuation is queued.
    const finished = merge({ state: null, pendingTaskIds: [], terminalJobs: [
      { id: "shell-1", toolUseId: "spawn-shell", launchType: "shell", startedAt: 9, status: "completed", terminalAt: 20, continuationRequired: true },
      { id: "provider-task-1", toolUseId: "spawn-1", launchType: "agent", startedAt: 11, status: "completed", terminalAt: 21, continuationRequired: true },
    ] });
    assert.ok(finished.jobs.every((job) => job.terminalObservedAt !== undefined));
    assert.deepEqual(finished.queuedJobIds.sort(), ["provider-task-1", "shell-1"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a definite pre-acceptance continuation failure clears submission for a safe retry", async () => {
  let attempts = 0;
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "retry-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-retry",
    }],
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("definite pre-write failure");
    h.callbacks().onPromptAccepted?.();
    h.callbacks().onEvent({ kind: "agent_message", text: "Retry delivered." });
  }, undefined, false);
  try {
    h.manager.reconcileStore();
    await shortDelay();
    await tick();
    assert.equal(attempts, 1);
    assert.equal(
      h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.continuationSubmittedAt,
      undefined,
    );
    await (h.manager as any).runBackgroundContinuation("resume-session");
    await tick();
    await tick();
    assert.equal(attempts, 2);
    assert.ok(h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.assistantResultPersistedAt);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup reconciles structured delivery evidence written before the metadata acknowledgement", () => {
  const h = harness({
    driver: "claude-code",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "crash-window-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-crash-window",
      continuationSubmittedAt: 4, continuationAcceptedAt: 5,
    }],
  });
  try {
    h.store.appendEvent("resume-session", {
      kind: "stderr",
      text: "Managed background continuation delivered: bgcont-crash-window",
    });
    h.manager.reconcileStore();
    assert.equal(
      h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.assistantResultPersistedAt,
      undefined,
      "provider-authored stderr cannot impersonate runner delivery evidence",
    );
    const structuredEvent = h.store.appendEvent("resume-session", {
      kind: "background_continuation_delivered",
      continuationId: "bgcont-crash-window",
      parentTurnId: "turn-a",
    });
    assert.ok(structuredEvent);
    h.manager.reconcileStore();
    const reconciled = h.store.readMeta("resume-session");
    assert.ok(reconciled?.backgroundJobs?.[0]?.assistantResultPersistedAt);
    assert.equal(
      reconciled?.backgroundJobs?.[0]?.structuredDeliveryPublishedAt,
      structuredEvent.ts,
      "reconciliation preserves the original structured publication timestamp",
    );
    assert.equal(reconciled?.backgroundWorkState, undefined);
    assert.deepEqual(h.prompts, [], "reconciliation never submits a second provider turn");
    h.manager.recoverAllOrphanedWork();
    assert.equal(
      h.store.readEvents("resume-session").filter((event) =>
        event.payload.kind === "background_continuation_delivered").length,
      1,
      "the reconciled publication marker prevents a duplicate structured event",
    );
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("pre-v82 delivery emits authenticated legacy evidence", () => {
  const h = harness({
    driver: "claude-code",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "legacy-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-legacy",
      continuationSubmittedAt: 4, continuationAcceptedAt: 5,
    }],
  });
  try {
    Object.defineProperty(h.manager, "controlPlaneProtocolVersion", { value: () => 81 });
    // Exercise the crash-sensitive finalization boundary directly: the delivery proof must be
    // durable before the runner marks the job's assistant result persisted.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h.manager as any).finishBackgroundContinuation("resume-session", ["legacy-job"]);
    assert.deepEqual(
      h.store.readEvents("resume-session").map((event) => event.payload),
      [{
        kind: "stderr",
        text: "Managed background continuation delivered: bgcont-legacy",
        runnerMarker: "background_continuation_delivery",
      }],
    );
    assert.ok(h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.assistantResultPersistedAt);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("settling one continuation preserves live state while another managed job is running", () => {
  const h = harness({
    driver: "claude-code",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "settled-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-settled",
      continuationSubmittedAt: 4, continuationAcceptedAt: 5,
    }, {
      id: "live-job", parentTurnId: "turn-b", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "shell", registeredAt: 6,
    }],
  });
  try {
    Object.defineProperty(h.manager, "controlPlaneProtocolVersion", { value: () => 81 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h.manager as any).finishBackgroundContinuation("resume-session", ["settled-job"]);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "running");
    assert.equal(
      h.store.readMeta("resume-session")?.backgroundJobs?.find((job) => job.id === "live-job")?.terminalStatus,
      undefined,
    );
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("v82 registration upgrades legacy delivery evidence exactly once, including stopped sessions", () => {
  const h = harness({
    driver: "claude-code",
    status: "stopped",
    backgroundWorkState: "resumed",
    backgroundJobs: [{
      id: "legacy-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-legacy",
      continuationSubmittedAt: 4, continuationAcceptedAt: 5, assistantResultPersistedAt: 6,
    }],
  });
  try {
    h.store.appendEvent("resume-session", {
      kind: "stderr",
      text: "Managed background continuation delivered: bgcont-legacy",
      runnerMarker: "background_continuation_delivery",
    });
    h.manager.recoverAllOrphanedWork();
    const structured = () => h.store.readEvents("resume-session").filter((event) =>
      event.payload.kind === "background_continuation_delivered");
    assert.equal(structured().length, 1);
    assert.equal(
      h.store.readMeta("resume-session")?.backgroundJobs?.[0]?.structuredDeliveryPublishedAt,
      structured()[0]!.ts,
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h.manager as any).upgradeLegacyBackgroundDeliveryEvidence(h.store.readMeta("resume-session"));
    assert.equal(structured().length, 1, "the durable publication marker prevents reconnect duplicates");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("orphan recovery clears its marker while continuation-pending still represents live work", () => {
  const h = harness({
    driver: "claude-code",
    backgroundWorkState: "continuation_pending",
    pendingBackgroundTaskIds: ["still-running"],
    orphanedWork: {
      pendingTaskIds: ["still-running"],
      markedAt: 1,
      reason: "process_exit",
      recoveryAttemptedAt: 2,
      recoveryObservedTaskIds: ["still-running"],
    },
  });
  try {
    (h.manager as any).finishOrphanRecovery("resume-session");
    const current = h.store.readMeta("resume-session");
    assert.equal(current?.backgroundWorkState, "continuation_pending");
    assert.deepEqual(current?.pendingBackgroundTaskIds, ["still-running"]);
    assert.equal(current?.orphanedWork, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("an explicitly stopped Claude session is not resurrected by startup recovery", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
  });
  let restarted: SessionManager | null = null;
  try {
    h.manager.prompt("resume-session", "start background work", []);
    await tick();
    await tick();
    h.callbacks().onBackgroundWork?.({
      state: "running",
      pendingTaskIds: ["task-stop"],
      observedTaskIds: ["task-stop"],
      oldestPendingAt: 1,
    });
    h.manager.stop("resume-session");
    assert.deepEqual(h.disposals.at(-1), { forceImmediate: true });
    const stopped = h.store.readMeta("resume-session");
    assert.equal(stopped?.status, "stopped");
    assert.equal(stopped?.backgroundWorkState, undefined);
    assert.deepEqual(stopped?.pendingBackgroundTaskIds, []);
    assert.equal(stopped?.orphanedWork, undefined);
    h.callbacks().onBackgroundWork?.({
      state: "orphaned",
      pendingTaskIds: ["task-stop"],
      oldestPendingAt: 1,
      reason: "shutdown",
    });
    assert.equal(h.store.readMeta("resume-session")?.orphanedWork, undefined,
      "the disposed driver's synchronous shutdown callback is fenced after Stop");

    h.manager.shutdownAll();
    restarted = new SessionManager(() => {}, () => {}, h.store, "runner-restarted", undefined, h.factory);
    restarted.reconcileStore();
    restarted.recoverAllOrphanedWork();
    await shortDelay();
    assert.equal(h.launches.length, 1);
    assert.deepEqual(h.prompts, ["start background work"]);
  } finally {
    restarted?.shutdownAll();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup clears stale durable background jobs from an already stopped session", () => {
  const h = harness({
    driver: "claude-code",
    status: "stopped",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "stale-job", parentTurnId: "turn-stale", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-stale",
    }],
  });
  try {
    h.manager.reconcileStore();
    const stopped = h.store.readMeta("resume-session");
    assert.equal(stopped?.backgroundWorkState, undefined);
    assert.deepEqual(stopped?.backgroundJobs, []);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a completed synthetic turn cannot clear a one-shot orphan that still has pending work", () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "orphaned",
    pendingBackgroundTaskIds: ["still-running"],
    orphanedWork: {
      pendingTaskIds: ["still-running"],
      markedAt: 1,
      reason: "process_exit",
      recoveryAttemptedAt: 2,
      recoveryObservedTaskIds: ["still-running"],
    },
  });
  try {
    (h.manager as any).finishOrphanRecovery("resume-session");
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "orphaned");
    assert.deepEqual(h.store.readMeta("resume-session")?.orphanedWork?.pendingTaskIds, ["still-running"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("shrinking or expanding an attempted orphan set preserves its durable at-most-once boundary", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "orphaned",
    pendingBackgroundTaskIds: ["completed", "still-running"],
    orphanedWork: {
      pendingTaskIds: ["completed", "still-running"],
      markedAt: 1,
      reason: "process_exit",
      recoveryAttemptedAt: 2,
    },
  });
  try {
    (h.manager as any).onDriverBackgroundWork("resume-session", {
      state: "orphaned",
      pendingTaskIds: ["still-running"],
      observedTaskIds: [],
      oldestPendingAt: 1,
      reason: "process_exit",
    });
    const marker = h.store.readMeta("resume-session")?.orphanedWork;
    assert.deepEqual(marker?.pendingTaskIds, ["still-running"]);
    assert.equal(marker?.recoveryAttemptedAt, 2);
    assert.deepEqual(h.store.readMeta("resume-session")?.recoveredBackgroundTaskIds, ["completed"]);
    (h.manager as any).onDriverBackgroundWork("resume-session", {
      state: "orphaned",
      pendingTaskIds: ["still-running", "newly-observed"],
      observedTaskIds: ["newly-observed"],
      oldestPendingAt: 1,
      reason: "process_exit",
    });
    const expanded = h.store.readMeta("resume-session")?.orphanedWork;
    assert.deepEqual(expanded?.pendingTaskIds, ["still-running", "newly-observed"]);
    assert.equal(expanded?.recoveryAttemptedAt, 2);
    h.manager.recoverOrphanedWork("resume-session");
    await shortDelay();
    assert.equal(h.prompts.length, 0);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup converts a crashed running Claude task set into a durable orphan before recovery", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    status: "running",
    backgroundWorkState: "running",
    pendingBackgroundTaskIds: ["task-3"],
  });
  try {
    h.manager.reconcileStore();
    const reconciled = h.store.readMeta("resume-session");
    assert.equal(reconciled?.backgroundWorkState, "orphaned");
    assert.deepEqual(reconciled?.orphanedWork?.pendingTaskIds, ["task-3"]);
    await shortDelay();
    await tick();
    assert.equal(h.prompts.length, 1);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("artifact-only task updates preserve the at-most-once recovery tombstone", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    recoveredBackgroundTaskIds: ["artifact-only"],
  });
  try {
    (h.manager as any).onDriverBackgroundWork("resume-session", {
      state: "running",
      pendingTaskIds: ["artifact-only"],
      observedTaskIds: [],
      oldestPendingAt: 1,
    });
    assert.deepEqual(h.store.readMeta("resume-session")?.recoveredBackgroundTaskIds, ["artifact-only"]);
    h.manager.reconcileStore();
    await shortDelay();
    assert.equal(h.prompts.length, 0);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup discovers an incomplete Claude task directory even without a persisted marker", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
  });
  try {
    h.manager.setDetachedClaudeEnvironment(() => ({ HOME: "/provider/home", TMPDIR: "/provider/tmp" }));
    Object.assign(h.manager as object, {
      discoverClaudeTasks: (_cwd: string, _sessionId: string, roots: { tempRoot?: string; claudeHome?: string }) => {
        assert.equal(roots.tempRoot, "/provider/tmp");
        assert.match(roots.claudeHome ?? "", /provider[\\/]home[\\/]\.claude$/);
        return [{ id: "task-from-disk", outputFile: "task-from-disk.output" }];
      },
    });
    h.manager.reconcileStore();
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "orphaned");
    assert.deepEqual(h.store.readMeta("resume-session")?.orphanedWork?.pendingTaskIds, ["task-from-disk"]);
    await shortDelay();
    await tick();
    assert.equal(h.prompts.length, 1);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

for (const strict of [true, false]) {
  test(`detached Claude recovery finds tasks in the Orchestrator launch directory (${strict ? "strict" : "worktree"})`, async () => {
    const sessionId = "resume-session";
    const agentSessionId = "claude-task-thread";
    const h = harness({ driver: "claude-code", agentSessionId, config: { permissionMode: "orchestrator" },
      orchestrator: strict ? undefined : { strictProjectIsolation: false } });
    try {
      const worktreePath = join(h.root, "worktree");
      h.store.patchMeta(sessionId, { worktreePath });
      const cwd = await h.manager.prepareOrchestratorScratch(h.store.readMeta(sessionId)!);
      assert.equal(cwd, strict ? join(h.store.sessionPath(sessionId), "orchestrator-scratch") : worktreePath);
      const tasks = join(cwd, "claude", claudeProjectPathKey(cwd), agentSessionId, "tasks");
      mkdirSync(tasks, { recursive: true });
      writeFileSync(join(tasks, "task-from-disk.output"), "still running");
      h.manager.setDetachedClaudeEnvironment(() => ({ HOME: h.root }));
      h.manager.recoverOrphanedWork(sessionId, false);
      assert.deepEqual(h.store.readMeta(sessionId)?.orphanedWork?.pendingTaskIds, ["task-from-disk"]);
      assert.deepEqual(h.store.readMeta(sessionId)?.env, {});
    } finally {
      h.manager.shutdownAll();
      h.cleanup();
    }
  });
}

test("a reconnect scan discovers a later markerless task after prior recovery", () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
    backgroundWorkState: "resumed",
  });
  try {
    let scans = 0;
    Object.assign(h.manager as object, {
      discoverClaudeTasks: () => {
        scans++;
        return [{ id: "later-task", outputFile: "later-task.output" }];
      },
    });
    h.manager.recoverAllOrphanedWork();
    h.manager.recoverAllOrphanedWork();
    assert.equal(scans, 1, "flapping reconnects coalesce expensive provider-store scans");
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "orphaned");
    assert.deepEqual(h.store.readMeta("resume-session")?.orphanedWork?.pendingTaskIds, ["later-task"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("read-only orphan recovery stays idle until an explicit reconnect can heal the launch", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "",
    agentSessionId: "claude-session",
    backgroundWorkState: "orphaned",
    pendingBackgroundTaskIds: ["read-only-task"],
    orphanedWork: { pendingTaskIds: ["read-only-task"], markedAt: 1, reason: "process_exit" },
  });
  try {
    h.manager.reconcileStore();
    await shortDelay();
    assert.equal(h.launches.length, 0);
    assert.equal((h.manager as any).orphanRecoveryTimers.size, 0, "read-only history must not poll forever");

    Object.assign(h.manager as object, {
      resolveLaunch: () => ({ command: "claude", args: [], env: {} }),
    });
    h.manager.recoverAllOrphanedWork();
    await shortDelay();
    await tick();
    assert.equal(h.launches.length, 1);
    assert.equal(h.store.readMeta("resume-session")?.command, "claude");
    assert.equal(h.store.readMeta("resume-session")?.orphanedWork, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("WSL startup discovers markerless Claude tasks inside the selected distro", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code-wsl-Ubuntu",
    command: "",
    context: { kind: "wsl", distro: "Ubuntu" },
    agentSessionId: "claude-session",
  });
  try {
    Object.assign(h.manager as object, {
      discoverClaudeTasksInContext: async (context: unknown) => {
        assert.deepEqual(context, { kind: "wsl", distro: "Ubuntu" });
        return [{ id: "wsl-task", outputFile: "/tmp/wsl-task.output" }];
      },
    });
    h.manager.reconcileStore();
    await tick();
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, "orphaned");
    assert.deepEqual(h.store.readMeta("resume-session")?.orphanedWork?.pendingTaskIds, ["wsl-task"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }

  // A non-stopped WSL Claude session whose async startup discovery is still pending must stay in
  // the middle preference tier: behind a competing live preference save for another session, yet
  // ahead of older stopped-session replay backlog entries on budgeted shutdown (#5219).
  for (const writeBudget of [1, 2] as const) {
    const wslFailed = harness({
      driver: "claude-code",
      agentId: "claude-code-wsl-Ubuntu",
      command: "",
      status: "failed",
      context: { kind: "wsl", distro: "Ubuntu" },
      agentSessionId: "claude-wsl-failed",
      agentQuestions: "structured",
    });
    let releaseDiscovery!: () => void;
    const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
    let releaseBgWrites!: () => void;
    const bgWriteGate = new Promise<void>((resolve) => { releaseBgWrites = resolve; });
    try {
      const baseMeta = wslFailed.store.readMeta("resume-session")!;
      wslFailed.store.create({
        ...baseMeta,
        sessionId: "s_wsl_stopped_backlog",
        status: "stopped" as const,
        context: { kind: "native" as const },
      });
      wslFailed.store.create({
        ...baseMeta,
        sessionId: "s_wsl_live_save",
        status: "stopped" as const,
        context: { kind: "native" as const },
      });
      // Hold background writes so all pending preference writes remain unflushed until shutdown.
      const storeInternals = wslFailed.store as unknown as {
        writeSyncedFileInBackground: (path: string, contents: string) => Promise<void>;
      };
      const origBgWrite = storeInternals.writeSyncedFileInBackground.bind(wslFailed.store);
      storeInternals.writeSyncedFileInBackground = async (path: string, contents: string) => {
        await bgWriteGate;
        return origBgWrite(path, contents);
      };
      Object.assign(wslFailed.manager as object, {
        discoverClaudeTasksInContext: async () => {
          await discoveryGate;
          return [{ id: "wsl-task", outputFile: "/tmp/wsl-task.output" }];
        },
      });
      wslFailed.manager.reconcileStore();
      assert.equal(wslFailed.manager.preferenceSyncPriority("resume-session"), "medium");
      assert.equal(wslFailed.manager.preferenceSyncPriority("s_wsl_live_save"), "normal");
      assert.equal(wslFailed.manager.preferenceSyncPriority("s_wsl_stopped_backlog"), "normal");

      // Older stopped-session preference write enters the store first.
      wslFailed.store.patchMeta("s_wsl_stopped_backlog", { agentQuestions: "text" });
      const queue = new SessionPreferenceSyncQueue(
        (sessionId, update, priority) => wslFailed.manager.applySyncedPreferences(sessionId, update, { priority }),
        { getSessionPriority: (sessionId, update) => wslFailed.manager.preferenceSyncPriority(sessionId, update) },
      );
      // Enqueue the WSL discovery replay FIRST, then simulate a live Settings save overwriting a
      // queued replay preference for a different session.
      queue.enqueue("resume-session", { agentQuestions: "none" });
      queue.enqueue("s_wsl_live_save", { agentQuestions: "text" });
      queue.enqueue("s_wsl_live_save", { agentQuestions: "none" });
      queue.stop();
      queue.flushAll(1_000);

      // Budget shutdown for exactly `writeBudget` synchronous preference writes.
      const flushedIds: string[] = [];
      const origFlush = wslFailed.store.flush.bind(wslFailed.store);
      wslFailed.store.flush = (id: string) => {
        flushedIds.push(id);
        origFlush(id);
      };
      const origNow = performance.now.bind(performance);
      const origDesc = Object.getOwnPropertyDescriptor(performance, "now");
      Object.defineProperty(performance, "now", {
        configurable: true,
        value: () => (flushedIds.length < writeBudget ? 0 : 10_000),
      });
      try {
        wslFailed.manager.shutdownAll();
      } finally {
        if (origDesc) Object.defineProperty(performance, "now", origDesc);
        else Object.defineProperty(performance, "now", { configurable: true, value: origNow });
      }

      const reopened = new SessionStore(wslFailed.root);
      if (writeBudget === 1) {
        assert.deepEqual(flushedIds, ["s_wsl_live_save"]);
        assert.equal(
          reopened.readMeta("s_wsl_live_save")?.agentQuestions,
          "none",
          "live preference save persisted ahead of earlier WSL discovery replay under 1-write budget",
        );
        assert.equal(reopened.readMeta("resume-session")?.agentQuestions, "structured");
        assert.equal(reopened.readMeta("s_wsl_stopped_backlog")?.agentQuestions, "structured");
      } else {
        assert.deepEqual(flushedIds, ["s_wsl_live_save", "resume-session"]);
        assert.equal(reopened.readMeta("s_wsl_live_save")?.agentQuestions, "none");
        assert.equal(
          reopened.readMeta("resume-session")?.agentQuestions,
          "none",
          "WSL discovery update persisted second, ahead of older stopped replay under 2-write budget",
        );
        assert.equal(reopened.readMeta("s_wsl_stopped_backlog")?.agentQuestions, "structured");
      }
    } finally {
      releaseBgWrites();
      releaseDiscovery();
      await shortDelay();
      wslFailed.cleanup();
    }
  }
});

test("adoption surfaces provider task artifacts but waits for explicit user ownership", async () => {
  const h = harness();
  try {
    Object.assign(h.manager as object, {
      discoverClaudeTasks: (_cwd: string, providerSessionId: string) =>
        providerSessionId === "adopted-claude" ? [{ id: "adopted-task", outputFile: "adopted-task.output" }] : [],
    });
    assert.equal(h.manager.adopt("adopted-session", {
      agentSessionId: "adopted-claude",
      agentId: "claude-code",
      driver: "claude-code",
      cwd: h.root,
      context: { kind: "native" },
      title: "Adopted Claude",
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
    }, { command: "claude", args: [], env: {} }), true);
    assert.deepEqual(h.store.readMeta("adopted-session")?.orphanedWork?.pendingTaskIds, ["adopted-task"]);
    await shortDelay();
    await tick();
    assert.equal(h.launches.length, 0);
    assert.equal(h.prompts.length, 0);
    assert.equal(h.store.readMeta("adopted-session")?.backgroundWorkState, "orphaned");

    h.manager.prompt("adopted-session", "continue this adopted session", []);
    await shortDelay();
    await tick();
    assert.equal(h.launches.at(-1)?.options.resumeId, "adopted-claude");
    assert.equal(h.prompts.at(-1), "continue this adopted session");
    assert.equal(h.store.readMeta("adopted-session")?.adoptedBackgroundRecoveryAuthorized, true);
    assert.equal(h.store.readMeta("adopted-session")?.backgroundWorkState, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Pi adoption persists its managed transcript directory and resumes from that copy", async () => {
  const h = harness();
  const managedSessionDir = join(h.root, "managed-pi", "sessions");
  try {
    assert.equal(h.manager.adopt("adopted-pi-session", {
      agentSessionId: "pi-session-id",
      agentId: "pi-native",
      driver: "pi",
      cwd: h.root,
      context: { kind: "native" },
      title: "Adopted Pi",
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
    }, {
      command: "pi",
      args: ["--session-dir", managedSessionDir],
      env: {},
    }, undefined, {
      driver: "pi",
      sessionDir: managedSessionDir,
    }), true);

    const persisted = h.store.readMeta("adopted-pi-session");
    assert.deepEqual(persisted?.adoptedProviderState, {
      driver: "pi",
      sessionDir: managedSessionDir,
    });

    h.manager.prompt("adopted-pi-session", "continue from the managed copy", []);
    await shortDelay();
    await tick();

    const launch = h.launches.at(-1);
    assert.equal(launch?.kind, "pi");
    assert.equal(launch?.options.resumeId, "pi-session-id");
    assert.deepEqual(launch?.options.args, ["--session-dir", managedSessionDir]);
    assert.equal(h.prompts.at(-1), "continue from the managed copy");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("real Claude driver shutdown persists live work and a restarted manager resumes it end to end", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-claude-lifetime-e2e-"));
  const store = new SessionStore(root);
  store.create(stored(root, {
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: "claude-session",
  }));
  const firstChild = fakeClaudeProcess();
  const firstFactory = (_kind: AgentDriverKind, options: DriverOptions, callbacks: DriverCallbacks): Driver =>
    new ClaudeCodeDriver(options, callbacks, {
      spawn: () => firstChild,
      kill: () => {},
    } as any);
  const first = new SessionManager(() => {}, () => {}, store, "runner", undefined, firstFactory);
  try {
    first.prompt("resume-session", "delegate and wait", []);
    await tick();
    await tick();
    firstChild.stdout.write(JSON.stringify({
      type: "system",
      subtype: "task_started",
      task_id: "long-task",
      tool_use_id: "tool-long-task",
    }) + "\n");
    firstChild.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    await shortDelay();
    assert.equal(store.readMeta("resume-session")?.backgroundWorkState, "running");

    first.shutdownAll();
    assert.equal(firstChild.stdin.writableEnded, true);
    assert.deepEqual(store.readMeta("resume-session")?.orphanedWork?.pendingTaskIds, ["long-task"]);

    const secondChild = fakeClaudeProcess();
    const submitted: string[] = [];
    secondChild.stdin.on("data", (chunk: Buffer) => submitted.push(chunk.toString("utf8")));
    const secondFactory = (_kind: AgentDriverKind, options: DriverOptions, callbacks: DriverCallbacks): Driver =>
      new ClaudeCodeDriver(options, callbacks, {
        spawn: () => secondChild,
        kill: () => {},
      } as any);
    const restarted = new SessionManager(() => {}, () => {}, store, "runner", undefined, secondFactory);
    try {
      restarted.reconcileStore();
      await shortDelay();
      await tick();
      assert.match(submitted.join(""), /consume queued background-task notifications/i);
      secondChild.stdout.write(JSON.stringify({
        type: "system",
        subtype: "task_notification",
        task_id: "long-task",
        tool_use_id: "tool-long-task",
        status: "completed",
      }) + "\n");
      secondChild.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
      await shortDelay();
      assert.equal(store.readMeta("resume-session")?.orphanedWork, undefined);
      assert.equal(store.readMeta("resume-session")?.backgroundWorkState, undefined);
      assert.equal(
        store.readEvents("resume-session").some((event) => event.payload.kind === "user_message"),
        true,
        "only the original user prompt is durable; the recovery continuation is runner-owned",
      );
      assert.equal(
        store.readEvents("resume-session").filter((event) => event.payload.kind === "user_message").length,
        1,
      );
    } finally {
      restarted.shutdownAll();
    }
  } finally {
    first.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a cancelled first Claude turn persists its established id and resumes that conversation", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-claude-cancel-resume-"));
  const store = new SessionStore(root);
  store.create(stored(root, {
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: null,
    status: "idle",
    seq: 0,
  }));
  const firstChild = fakeClaudeProcess();
  let firstDriver!: ClaudeCodeDriver;
  const firstFactory = (_kind: AgentDriverKind, options: DriverOptions, callbacks: DriverCallbacks): Driver => {
    firstDriver = new ClaudeCodeDriver(options, callbacks, {
      spawn: () => firstChild,
      kill: () => {},
    } as any);
    return firstDriver;
  };
  const first = new SessionManager(() => {}, () => {}, store, "runner-first", undefined, firstFactory);
  let proposed = "";
  try {
    first.prompt("resume-session", "first turn", []);
    await tick();
    await tick();
    proposed = (firstDriver as any).sessionId as string;
    assert.equal(store.readMeta("resume-session")?.agentSessionId, null);

    firstChild.stdout.write(JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: proposed,
    }) + "\n");
    await tick();
    assert.equal(
      store.readMeta("resume-session")?.agentSessionId,
      proposed,
      "system/init persists the coordinate before the turn settles",
    );
    first.cancel("resume-session");
    firstChild.emit("close", 0);
    await tick();
  } finally {
    first.shutdownAll();
  }

  const secondChild = fakeClaudeProcess();
  const launches: DriverOptions[] = [];
  const secondFactory = (_kind: AgentDriverKind, options: DriverOptions, callbacks: DriverCallbacks): Driver => {
    launches.push(options);
    return new ClaudeCodeDriver(options, callbacks, {
      spawn: () => secondChild,
      kill: () => {},
    } as any);
  };
  const restarted = new SessionManager(() => {}, () => {}, store, "runner-second", undefined, secondFactory);
  try {
    restarted.prompt("resume-session", "continue after cancellation", []);
    await tick();
    await tick();
    assert.equal(launches[0]?.resumeId, store.readMeta("resume-session")?.agentSessionId);
    assert.equal(launches[0]?.resumeId, proposed);
  } finally {
    restarted.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude history without a provider conversation id refuses instead of launching fresh", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    command: "claude",
    agentSessionId: null,
    seq: 2,
  });
  try {
    h.manager.prompt("resume-session", "must not replace the conversation");
    await tick();
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.readMeta("resume-session")?.status, "stopped");
    assert.equal(h.sent.some((message) =>
      message.type === "session_event" && message.payload.kind === "error" &&
      /cannot be continued without risking a replacement conversation/.test(message.payload.message)), true);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("resume publishes session-scoped capability changes made by launch provisioning", async () => {
  const capabilities = {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: true,
    supportsApprovals: true,
    permissionModes: ["acceptEdits"],
    elicitation: { acceptEdits: ["none" as const] },
  };
  const h = harness({ capabilities }, Promise.resolve(), Promise.resolve(), () => {}, (meta) => {
    meta.capabilities = {
      ...meta.capabilities!,
      elicitation: { acceptEdits: ["hook"] },
    };
  });
  try {
    h.manager.prompt("resume-session", "continue", []);
    await tick();
    await tick();
    assert.deepEqual(h.store.readMeta("resume-session")?.capabilities?.elicitation, {
      acceptEdits: ["hook"],
    });
    const update = h.sent.find((message) => message.type === "session_runtime_updated");
    assert.ok(update && update.type === "session_runtime_updated");
    assert.deepEqual(update.snapshot.agentCapabilities?.elicitation, { acceptEdits: ["hook"] });
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("an open policy transport circuit immediately removes the session hook capability", async () => {
  const capabilities = {
    models: [],
    effortLevels: [],
    slashCommands: [],
    supportsImages: true,
    supportsApprovals: true,
    permissionModes: ["acceptEdits"],
    elicitation: { acceptEdits: ["hook" as const] },
  };
  const h = harness({
    driver: "claude-code",
    agentId: "claude-code",
    agentSessionId: null,
    capabilities,
  });
  try {
    await h.manager.start({
      ...launchSpec(h.root),
      driver: "claude-code",
      agentId: "claude-code",
      command: "claude",
      capabilities,
    });
    h.callbacks().onEvent({ kind: "policy_transport", state: "open", openedAt: 123 });
    assert.deepEqual(h.store.readMeta("resume-session")?.capabilities?.elicitation, {
      acceptEdits: ["none"],
    });
    const updates = h.sent.filter((message) => message.type === "session_runtime_updated");
    assert.ok(updates.at(-1)?.type === "session_runtime_updated");
    assert.deepEqual(
      updates.at(-1)?.type === "session_runtime_updated"
        ? updates.at(-1).snapshot.agentCapabilities?.elicitation
        : undefined,
      { acceptEdits: ["none"] },
    );
    h.callbacks().onEvent({
      kind: "policy_transport",
      state: "recovered",
      openedAt: 123,
      restoresElicitation: true,
    });
    assert.deepEqual(h.store.readMeta("resume-session")?.capabilities?.elicitation, {
      acceptEdits: ["hook"],
    });
    const recovered = h.sent.filter((message) => message.type === "session_runtime_updated").at(-1);
    assert.deepEqual(
      recovered?.type === "session_runtime_updated"
        ? recovered.snapshot.agentCapabilities?.elicitation
        : undefined,
      { acceptEdits: ["hook"] },
    );
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a retained session whose launch provisioning throws cannot resume or spawn", async () => {
  const h = harness(
    { agentId: "claude-code", driver: "claude-code", command: "claude", agentSessionId: "claude-session" },
    Promise.resolve(),
    Promise.resolve(),
    () => {},
    () => {
      throw new Error("session MCP provisioning failed: simulated");
    },
  );
  try {
    h.manager.prompt("resume-session", "continue", []);
    await tick();
    await tick();
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.readMeta("resume-session")?.status, "failed");
    assert.ok(h.sent.some((message) =>
      message.type === "session_event" &&
      message.payload.kind === "error" &&
      message.payload.message.includes("provisioning failed")));
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("provider readiness callbacks are attributed to the launched agent without identity data", async () => {
  const h = harness();
  try {
    await h.manager.start(launchSpec(h.root));
    h.callbacks().onAuthStatus?.("unauthenticated");
    const capabilities = {
      logout: true,
      loadSession: true,
      sessionList: true,
      sessionDelete: false,
      sessionResume: true,
      sessionClose: true,
    };
    h.callbacks().onAcpCapabilities?.(capabilities);
    assert.deepEqual(h.authStatuses, [
      ["codex-native", { status: "unauthenticated" }],
      ["codex-native", { capabilities }],
    ]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("ACP persists negotiated lifecycle support and its session id before the first turn", async () => {
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null });
  try {
    await h.manager.start({ ...launchSpec(h.root), driver: "acp", agentId: "qwen-code", command: "qwen" });
    const meta = h.store.readMeta("resume-session")!;
    assert.deepEqual(meta.acpCapabilities, ACP_LIFECYCLE);
    assert.equal(meta.agentSessionId, "thread-new");
    h.manager.stop("resume-session");
    await tick();
    assert.equal(h.closes(), 1);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("ACP session controls persist per session and publish an authoritative runtime snapshot", async () => {
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null });
  const capabilities = {
    models: [{ id: "fast", displayName: "Fast", default: true }],
    effortLevels: ["low", "high"],
    slashCommands: [{ name: "review", source: "builtin" as const }],
    supportsImages: true,
    supportsApprovals: true,
    permissionModes: ["default", "plan"],
  };
  try {
    await h.manager.start({ ...launchSpec(h.root), driver: "acp", agentId: "qwen-code", command: "qwen" });
    h.callbacks().onAcpSessionState?.({
      capabilities,
      config: { model: "fast", effort: "high", permissionMode: "plan" },
    });
    const meta = h.store.readMeta("resume-session")!;
    assert.deepEqual(meta.capabilities, capabilities);
    assert.equal(
      meta.capabilities?.slashCommands[0]?.invocation,
      undefined,
      "opaque live authority is never persisted in the session store",
    );
    assert.deepEqual(meta.config, { model: "fast", effort: "high", permissionMode: "plan" });
    const update = h.sent.findLast((message) => message.type === "session_runtime_updated");
    assert.ok(update && update.type === "session_runtime_updated");
    assert.deepEqual(
      update.snapshot.agentCapabilities?.slashCommands[0] && {
        name: update.snapshot.agentCapabilities.slashCommands[0].name,
        source: update.snapshot.agentCapabilities.slashCommands[0].source,
      },
      { name: "review", source: "builtin" },
    );
    assert.match(
      update.snapshot.agentCapabilities?.slashCommands[0]?.invocation?.id ?? "",
      /^command_[0-9a-f-]{36}$/,
    );
    assert.match(
      update.snapshot.agentCapabilities?.slashCommands[0]?.invocation?.catalogRevision ?? "",
      /^catalog_[0-9a-f-]{36}$/,
    );
    assert.equal(
      update.snapshot.agentCapabilities?.slashCommands[0]?.invocation?.executionMode,
      "structured",
    );
    assert.deepEqual(update.snapshot.config, meta.config);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("ACP usage is a monotonic cumulative gauge and provider titles respect user ownership", async () => {
  const h = harness({
    driver: "acp",
    agentId: "qwen-code",
    agentSessionId: null,
    title: "Generated prompt",
    titleSource: "generated",
    costUsd: 0.5,
  });
  try {
    await h.manager.start({
      ...launchSpec(h.root),
      driver: "acp",
      agentId: "qwen-code",
      command: "qwen",
      title: "Generated prompt",
      titleSource: "generated",
    });
    h.callbacks().onAcpUsage?.({ contextTokensUsed: 80, contextWindow: 1_000, costUsd: 2 });
    h.callbacks().onAcpUsage?.({ contextTokensUsed: 40, contextWindow: 2_000, costUsd: 1 });
    h.callbacks().onAcpSessionInfo?.({ title: "Provider title", providerUpdatedAt: "2026-07-11T00:00:00.000Z" });
    let meta = h.store.readMeta("resume-session")!;
    assert.equal(meta.contextTokensUsed, 40);
    assert.equal(meta.contextWindow, 2_000);
    assert.equal(meta.costUsd, 2, "a stale lower cumulative cost cannot roll back accounting");
    assert.equal(meta.title, "Provider title");
    assert.equal(meta.titleSource, "provider");
    assert.equal(meta.providerUpdatedAt, "2026-07-11T00:00:00.000Z");

    h.callbacks().onAcpSessionInfo?.({ title: null });
    meta = h.store.readMeta("resume-session")!;
    assert.equal(meta.title, "Untitled session");
    assert.equal(meta.titleSource, "provider", "an explicit provider clear still owns the title");
    h.callbacks().onAcpSessionInfo?.({ title: "Provider title" });

    h.store.patchMeta("resume-session", { title: "My title", titleSource: "user" });
    h.callbacks().onAcpSessionInfo?.({ title: "Agent replacement", providerUpdatedAt: "2026-07-12T00:00:00.000Z" });
    meta = h.store.readMeta("resume-session")!;
    assert.equal(meta.title, "My title");
    assert.equal(meta.titleSource, "user");
    assert.equal(meta.providerUpdatedAt, "2026-07-12T00:00:00.000Z");

    const runtime = h.sent.filter((message) => message.type === "session_runtime_updated");
    assert.ok(runtime.length >= 3);
    assert.equal(runtime.at(-1)?.type === "session_runtime_updated" && runtime.at(-1).snapshot.costUsd, 2);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a rejected async ACP config change fails closed before the queued turn runs", async () => {
  const h = harness(
    { driver: "acp", agentId: "qwen-code", agentSessionId: null },
    Promise.resolve(),
    Promise.resolve(),
    async () => { throw new Error("ACP session configuration update failed"); },
  );
  try {
    await h.manager.start({ ...launchSpec(h.root), driver: "acp", agentId: "qwen-code", command: "qwen" });
    h.manager.prompt("resume-session", "must not run", [], undefined, { model: "rejected" });
    await tick();
    await tick();
    assert.deepEqual(h.prompts, []);
    assert.equal(h.store.readMeta("resume-session")!.status, "idle");
    assert.equal(h.sent.some((message) =>
      message.type === "session_event" && message.payload.kind === "error" &&
      /configuration update failed/.test(message.payload.message)), true);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("ACP resume is derived from persisted capabilities, never driver name alone", async () => {
  const resumable = harness({
    driver: "acp",
    agentId: "qwen-code",
    command: "qwen",
    agentSessionId: "acp-existing",
    acpCapabilities: ACP_LIFECYCLE,
  });
  try {
    resumable.manager.prompt("resume-session", "continue");
    await tick();
    await tick();
    assert.equal(resumable.launches[0]?.options.resumeId, "acp-existing");
  } finally {
    resumable.manager.shutdownAll();
    resumable.cleanup();
  }

  const readOnly = harness({
    driver: "acp",
    agentId: "qwen-code",
    command: "qwen",
    agentSessionId: "acp-existing",
    acpCapabilities: { ...ACP_LIFECYCLE, loadSession: false, sessionResume: false },
  });
  try {
    readOnly.manager.prompt("resume-session", "must not replace the conversation");
    await tick();
    assert.equal(readOnly.launches.length, 0);
    assert.equal(readOnly.store.readMeta("resume-session")?.status, "stopped");
  } finally {
    readOnly.manager.shutdownAll();
    readOnly.cleanup();
  }
});

test("legacy ACP history without a provider id cannot become a replacement conversation", async () => {
  const h = harness({
    driver: "acp",
    agentId: "qwen-code",
    command: "qwen",
    agentSessionId: null,
    seq: 2,
    acpCapabilities: ACP_LIFECYCLE,
  });
  try {
    h.manager.prompt("resume-session", "must not launch fresh");
    await tick();
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.readMeta("resume-session")?.status, "stopped");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("ACP stop holds prompt, restart, lock, and admission through session close", async () => {
  let release!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null }, Promise.resolve(), closeGate);
  try {
    const spec = { ...launchSpec(h.root), driver: "acp" as const, agentId: "qwen-code", command: "qwen" };
    await h.manager.start(spec);
    h.manager.stop("resume-session");
    h.manager.prompt("resume-session", "must wait for close");
    const errors = h.sent.filter(
      (message) => message.type === "session_event" && message.payload.kind === "error",
    );
    assert.equal(errors.some((message) =>
      message.type === "session_event" && message.payload.kind === "error" && /session close/.test(message.payload.message)), true);
    const restart = h.manager.start(spec);
    await tick();
    assert.equal(h.launches.length, 1, "replacement launch remains behind provider close");
    release();
    await restart;
    assert.equal(h.launches.length, 2);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("ACP delete fences prompt and restart through close and removes the row", async () => {
  let release!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null }, Promise.resolve(), closeGate);
  try {
    const spec = { ...launchSpec(h.root), driver: "acp" as const, agentId: "qwen-code", command: "qwen" };
    await h.manager.start(spec);
    const deletion = h.manager.delete("resume-session");
    h.manager.prompt("resume-session", "must not relaunch during delete");
    await h.manager.start(spec);
    assert.equal(h.launches.length, 1);
    assert.equal(
      h.store.has("resume-session"),
      true,
      "the durable row remains available as retirement provenance until slow close settles",
    );
    release();
    await deletion;
    assert.equal(h.store.has("resume-session"), false);
    assert.equal(h.launches.length, 1);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a markDeleted I/O failure releases the deletion guard and a retry converges", async () => {
  const h = harness();
  try {
    const mutableStore = h.store as unknown as { markDeleted(id: string): void };
    const markDeleted = h.store.markDeleted.bind(h.store);
    mutableStore.markDeleted = () => {
      throw new Error("injected markDeleted EIO");
    };
    await assert.rejects(h.manager.delete("resume-session"), /injected markDeleted EIO/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((h.manager as any).deleting.has("resume-session"), false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((h.manager as any).deleted.has("resume-session"), false);
    mutableStore.markDeleted = markDeleted;

    await h.manager.delete("resume-session");
    assert.equal(h.store.has("resume-session"), false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((h.manager as any).deleting.has("resume-session"), false);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a cleanup-journal I/O failure releases the deletion guard and preserves retry state", async () => {
  const h = harness({ worktreePath: join(tmpdir(), `wollipog-missing-worktree-${Date.now()}`) });
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = h.manager as any;
    const add = internals.cleanupJournal.add.bind(internals.cleanupJournal);
    internals.cleanupJournal.add = () => {
      throw new Error("injected cleanup journal ENOSPC");
    };
    await assert.rejects(h.manager.delete("resume-session"), /injected cleanup journal ENOSPC/);
    assert.equal(internals.deleting.has("resume-session"), false);
    assert.equal(h.store.has("resume-session"), true, "the row survives until cleanup is journaled");
    internals.cleanupJournal.add = add;

    await h.manager.delete("resume-session");
    assert.equal(h.store.has("resume-session"), false);
    assert.equal(internals.deleting.has("resume-session"), false);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("delete during driver initialization cannot resurrect a process or leak its generation", async () => {
  let releaseInitialize!: () => void;
  const initializeGate = new Promise<void>((resolve) => { releaseInitialize = resolve; });
  const h = harness({}, initializeGate);
  try {
    const launch = h.manager.start(launchSpec(h.root));
    await tick();
    const deletion = h.manager.delete("resume-session");
    assert.equal(
      h.store.has("resume-session"),
      true,
      "delete preserves the durable row until the initializing provider is retired",
    );
    assert.equal(h.manager.sessionCanOpen("resume-session"), false);
    releaseInitialize();
    assert.equal(await launch, false);
    await deletion;
    assert.equal(h.store.has("resume-session"), false);
    // The in-memory tombstone intentionally outlives async cleanup; its expiry releases the
    // generation, while the durable exact-id fence continues rejecting delayed/replayed starts.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = h.manager as any;
    assert.equal(internals.active.has("resume-session"), false);
    assert.equal(internals.launchGenerations.has("resume-session"), true);
    internals.expireDeletedTombstone("resume-session");
    assert.equal(internals.deleted.has("resume-session"), false);
    assert.equal(internals.launchGenerations.has("resume-session"), false);
    assert.equal(h.store.isDeleted("resume-session"), true);
    assert.equal(await h.manager.start(launchSpec(h.root)), false);
    assert.equal(h.launches.length, 1);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("startup reconciliation finishes cleanup from the durable-delete crash window", async () => {
  const h = harness();
  try {
    h.manager.shutdownAll();
    h.store.markDeleted("resume-session");
    const markerPath = join(h.root, ".deleted", readdirSync(join(h.root, ".deleted"))[0]!);
    const oldMarkerTime = Date.now() - DELETED_SESSION_MARKER_RETENTION_MS - 60_000;
    utimesSync(markerPath, new Date(oldMarkerTime), new Date(oldMarkerTime));
    assert.equal(h.store.has("resume-session"), true);
    assert.deepEqual(h.store.snapshots(), [], "the tombstoned row is never advertised");
    const restarted = new SessionManager(
      () => {}, () => {}, h.store, "runner-restarted", undefined, h.factory,
    );
    // A same-process tombstone cache hit must not mask a row left by a failed/concurrent removal.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (restarted as any).deleted.add("resume-session");
    restarted.reconcileStore();
    assert.equal(h.store.has("resume-session"), false);
    assert.equal(h.store.isDeleted("resume-session"), true, "reconciliation reaffirms the old marker before reaping");
    assert.ok(
      statSync(markerPath).mtimeMs > oldMarkerTime + 30_000,
      "an EEXIST retry refreshes the marker's replay-retention age",
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    while ((restarted as any).deleting.has("resume-session")) await tick();
    restarted.shutdownAll();
  } finally {
    h.cleanup();
  }
});

test("cancel during driver initialization invalidates the launch without tombstoning restart", async () => {
  let releaseInitialize!: () => void;
  const initializeGate = new Promise<void>((resolve) => { releaseInitialize = resolve; });
  const h = harness({}, (launchIndex) => launchIndex === 0 ? initializeGate : Promise.resolve());
  try {
    const launch = h.manager.start(launchSpec(h.root));
    await tick();
    h.manager.cancel("resume-session");
    releaseInitialize();
    assert.equal(await launch, false);
    assert.equal(h.store.has("resume-session"), true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = h.manager as any;
    assert.equal(internals.active.has("resume-session"), false);
    assert.equal(internals.launchGenerations.has("resume-session"), false);
    assert.equal(await h.manager.start(launchSpec(h.root)), true, "a fresh explicit start gets a new generation");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("ACP restart re-checks deletion after both awaited an earlier provider close", async () => {
  let release!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null }, Promise.resolve(), closeGate);
  try {
    const spec = { ...launchSpec(h.root), driver: "acp" as const, agentId: "qwen-code", command: "qwen" };
    await h.manager.start(spec);
    h.manager.stop("resume-session");
    const restart = h.manager.start(spec); // registers its close continuation before delete
    const deletion = h.manager.delete("resume-session");
    release();
    await Promise.all([restart, deletion]);
    assert.equal(h.launches.length, 1, "the stale restart never relaunches a row owned by delete");
    assert.equal(h.store.has("resume-session"), false);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("explicit app-server restart preserves and passes the durable thread id", async () => {
  const h = harness({ agentVersion: "0.144.1" });
  try {
    await h.manager.start(launchSpec(h.root));
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0]!.options.resumeId, "thread-persisted");
    assert.equal(h.store.readMeta("resume-session")!.agentSessionId, "thread-persisted");
    const telemetry = h.sent.filter((message) => message.type === "driver_telemetry");
    assert.deepEqual(
      telemetry.map((message) => message.type === "driver_telemetry" ? [message.metric, message.outcome, message.version] : []),
      [["launch", "success", "0.144.1"], ["resume", "success", "0.144.1"]],
    );
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("explicit restart clears uncertain steering identity before the replacement session", async () => {
  let steerCalls = 0;
  const h = harness(
    { status: "running" },
    Promise.resolve(),
    Promise.resolve(),
    () => {},
    undefined,
    async () => { steerCalls++; return { outcome: "uncertain", reason: "retained before restart" }; },
  );
  try {
    assert.equal(await h.manager.start(launchSpec(h.root)), true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const firstEntry = (h.manager as any).active.get("resume-session");
    firstEntry.running = true;
    firstEntry.activeTurnId = "turn-before-restart";
    firstEntry.activeTurnConfig = {};
    assert.equal((await h.manager.steerSession({
      submissionId: "restart-steering-id",
      sessionId: "resume-session",
      turnId: "turn-before-restart",
      text: "before restart",
    })).disposition, "uncertain");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((h.manager as any).steeringRegistry.has("resume-session"), true);

    assert.equal(await h.manager.start(launchSpec(h.root)), true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = h.manager as any;
    assert.equal(internals.steeringRegistry.has("resume-session"), false);
    assert.equal(internals.steeringLanes.has("resume-session"), false);
    assert.equal(internals.nextQueueOrdinalBySession.has("resume-session"), false);

    const replacement = internals.active.get("resume-session");
    replacement.running = true;
    replacement.activeTurnId = "turn-after-restart";
    replacement.activeTurnConfig = {};
    const fresh = await h.manager.steerSession({
      submissionId: "restart-steering-id",
      sessionId: "resume-session",
      turnId: "turn-after-restart",
      text: "after restart",
    });
    assert.equal(fresh.disposition, "uncertain", "the old submission identity no longer aliases the replacement");
    assert.equal(steerCalls, 2);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("an unexpected app-server exit records one content-free crash observation", async () => {
  const h = harness({ agentVersion: "0.144.1" });
  try {
    await h.manager.start(launchSpec(h.root));
    h.callbacks().onExit(17);
    const crashes = h.sent.filter(
      (message) => message.type === "driver_telemetry" && message.metric === "crash",
    );
    assert.equal(crashes.length, 1);
    assert.deepEqual(crashes[0], {
      type: "driver_telemetry",
      metric: "crash",
      driver: "codex-app-server",
      version: "0.144.1",
      context: "native",
      outcome: "failure",
      reason: "app_server_exit",
    });
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a code-zero app-server exit still counts as unexpected persistent-process loss", async () => {
  const h = harness({ agentVersion: "0.144.1" });
  try {
    await h.manager.start(launchSpec(h.root));
    h.callbacks().onExit(0);
    const crashes = h.sent.filter(
      (message) => message.type === "driver_telemetry" && message.metric === "crash",
    );
    assert.equal(crashes.length, 1);
    assert.equal((crashes[0] as { outcome: string }).outcome, "failure");
    assert.equal(h.store.readMeta("resume-session")!.status, "idle", "the durable thread remains recoverable");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("an idle Claude exit with pending work records the task ids and resumes recovery", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-native",
    command: "claude",
    agentSessionId: "claude-session",
    agentVersion: "2.1.268",
  });
  try {
    await h.manager.start({
      ...launchSpec(h.root),
      driver: "claude-code",
      agentId: "claude-native",
      command: "claude",
    });
    h.store.patchMeta("resume-session", { agentSessionId: "claude-session" });
    const firstCallbacks = h.callbacks();
    firstCallbacks.onBackgroundWork?.({
      state: "orphaned",
      pendingTaskIds: ["task-z", "task-a"],
      observedTaskIds: ["task-z", "task-a"],
      oldestPendingAt: 1,
      reason: "process_exit",
      jobs: [
        { id: "task-z", launchType: "agent", startedAt: 1 },
        { id: "task-a", launchType: "shell", startedAt: 2 },
      ],
    });
    firstCallbacks.onExit(0);
    for (let attempt = 0; attempt < 20 && h.prompts.length === 0; attempt++) await shortDelay();

    assert.equal(h.launches.length, 2, "orphan recovery relaunches without another human prompt");
    assert.match(h.prompts[0] ?? "", /Continue after runner restart/);
    const error = h.sent.find((message) => message.type === "session_event" &&
      message.payload.kind === "error" && /task-a, task-z/.test(message.payload.message));
    assert.ok(error, "the durable error names every orphaned task id");
    const crashes = h.sent.filter((message) =>
      message.type === "driver_telemetry" && message.metric === "crash");
    assert.equal(crashes.length, 1);
    assert.equal(h.store.readMeta("resume-session")?.backgroundWorkState, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("an idle Claude exit without a resumable conversation reports that recovery is unavailable", async () => {
  const h = harness({
    driver: "claude-code",
    agentId: "claude-native",
    command: "claude",
    agentSessionId: null,
    agentVersion: "2.1.268",
  });
  try {
    await h.manager.start({
      ...launchSpec(h.root),
      driver: "claude-code",
      agentId: "claude-native",
      command: "claude",
    });
    h.store.patchMeta("resume-session", { agentSessionId: null });
    const firstCallbacks = h.callbacks();
    firstCallbacks.onBackgroundWork?.({
      state: "orphaned",
      pendingTaskIds: ["task-unresumable"],
      observedTaskIds: ["task-unresumable"],
      oldestPendingAt: 1,
      reason: "process_exit",
    });
    firstCallbacks.onExit(0);
    await tick();

    const error = h.sent.find((message) => message.type === "session_event" &&
      message.payload.kind === "error" && /task-unresumable/.test(message.payload.message));
    assert.ok(error?.type === "session_event" && error.payload.kind === "error");
    assert.match(error.payload.message, /automatic recovery is unavailable/);
    assert.equal(h.launches.length, 1, "the runner cannot relaunch an unknown provider conversation");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a prompt after runner restart resumes the same app-server thread", async () => {
  const h = harness();
  try {
    h.manager.prompt("resume-session", "continue after restart");
    await tick();
    await tick();
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0]!.kind, "codex-app-server");
    assert.equal(h.launches[0]!.options.resumeId, "thread-persisted");
    assert.deepEqual(h.prompts, ["continue after restart"]);
    assert.equal(h.store.readMeta("resume-session")!.agentSessionId, "thread-persisted");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("app-server crash resumes queued-but-unsubmitted prompts and never replays the in-flight prompt", async () => {
  const h = harness({ status: "running" });
  try {
    const deadDriver = {
      resolvePermission: () => false,
      cancel: () => {},
      dispose: () => {},
      prompt: async () => "refusal" as const,
      setConfig: () => {},
      agentSessionId: () => "thread-persisted",
    };
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: deadDriver,
      repoPath: h.root,
      cwd: h.root,
      worktree: null,
      status: "running",
      running: true,
      queue: [{ id: "safe-queued", text: "not submitted", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    await tick();
    await tick();
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0]!.options.resumeId, "thread-persisted");
    assert.deepEqual(h.prompts, ["not submitted"]);
    assert.equal(h.store.readMeta("resume-session")!.status, "idle");
    const userMessages = h.sent.filter(
      (message) => message.type === "session_event" && message.payload.kind === "user_message",
    );
    assert.equal(userMessages.length, 1, "only the known-unsubmitted queued prompt is emitted");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("legacy app-server history without a thread id is never replaced with a fresh conversation", async () => {
  const h = harness({ agentSessionId: null, seq: 3 });
  try {
    h.manager.prompt("resume-session", "do not replace history");
    await tick();
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.readMeta("resume-session")!.status, "stopped");
    const error = h.sent.find(
      (message) => message.type === "session_event" && message.payload.kind === "error",
    );
    assert.ok(error && error.type === "session_event" && error.payload.kind === "error");
    assert.match(error.payload.message, /no persisted Codex thread id/);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a cross-runner resume lease prevents a second app-server launch", async () => {
  const h = harness();
  try {
    assert.equal(h.store.acquireLock("resume-session", "other-runner"), true);
    h.manager.prompt("resume-session", "race");
    await tick();
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.readMeta("resume-session")!.status, "idle");
    const error = h.sent.find(
      (message) => message.type === "session_event" && message.payload.kind === "error",
    );
    assert.ok(error && error.type === "session_event" && error.payload.kind === "error");
    assert.match(error.payload.message, /another runner/);
  } finally {
    h.store.releaseLock("resume-session", "other-runner");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("explicit app-server restart takes the same cross-runner resume lease", async () => {
  const h = harness();
  try {
    assert.equal(h.store.acquireLock("resume-session", "other-runner"), true);
    await h.manager.start(launchSpec(h.root));
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.readMeta("resume-session")!.status, "idle");
  } finally {
    h.store.releaseLock("resume-session", "other-runner");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("explicit Pi restart resumes the exact persisted RPC session", async () => {
  const h = harness({
    agentId: "pi",
    driver: "pi",
    command: "pi",
    agentSessionId: "pi-session-persisted",
  });
  try {
    await h.manager.start({
      ...launchSpec(h.root),
      agentId: "pi",
      driver: "pi",
      command: "pi",
    });
    assert.equal(h.launches[0]!.kind, "pi");
    assert.equal(h.launches[0]!.options.resumeId, "pi-session-persisted");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("explicit restart preserves an adopted Pi session's managed transcript directory", async () => {
  const managedSessionDir = "/runner/sessions/resume-session/pi-adopted-sessions";
  const h = harness({
    agentId: "pi",
    driver: "pi",
    command: "pi",
    args: ["--session-dir", managedSessionDir],
    agentSessionId: "pi-session-persisted",
    adoptedProviderState: { driver: "pi", sessionDir: managedSessionDir },
  });
  try {
    await h.manager.start({
      ...launchSpec(h.root),
      agentId: "pi",
      driver: "pi",
      command: "pi",
      args: ["--model", "sonnet"],
    });
    assert.equal(h.launches[0]!.kind, "pi");
    assert.equal(h.launches[0]!.options.resumeId, "pi-session-persisted");
    assert.deepEqual(h.launches[0]!.options.args, [
      "--model", "sonnet", "--session-dir", managedSessionDir,
    ]);
    assert.deepEqual(h.store.readMeta("resume-session")?.adoptedProviderState, {
      driver: "pi",
      sessionDir: managedSessionDir,
    });
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("explicit restart refuses to detach an adopted Pi session from its managed transcript context", async () => {
  const managedSessionDir = "/home/demo/.agent-manager/wollipog/pi-adopted/key/sessions";
  const h = harness({
    agentId: "pi",
    driver: "pi",
    command: "pi",
    context: { kind: "wsl", distro: "Ubuntu" },
    agentSessionId: "pi-session-persisted",
    adoptedProviderState: { driver: "pi", sessionDir: managedSessionDir },
  });
  try {
    assert.equal(await h.manager.start({
      ...launchSpec(h.root),
      agentId: "pi",
      driver: "pi",
      command: "pi",
      context: { kind: "native" },
    }), false);
    assert.equal(h.launches.length, 0);
    const error = h.sent.find(
      (message) => message.type === "session_event" && message.payload.kind === "error",
    );
    assert.ok(error && error.type === "session_event" && error.payload.kind === "error");
    assert.match(error.payload.message, /cannot move execution contexts/u);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("changing away from an adopted Pi driver removes its managed native transcript", async () => {
  const h = harness({
    agentId: "pi",
    driver: "pi",
    command: "pi",
    agentSessionId: "pi-session-persisted",
  });
  const managedSessionDir = join(h.root, "resume-session", "pi-adopted-sessions");
  mkdirSync(managedSessionDir, { recursive: true });
  writeFileSync(join(managedSessionDir, "pi-session-persisted.jsonl"), "managed", "utf8");
  h.store.patchMeta("resume-session", {
    args: ["--session-dir", managedSessionDir],
    adoptedProviderState: { driver: "pi", sessionDir: managedSessionDir },
  });
  try {
    assert.equal(await h.manager.start({
      ...launchSpec(h.root),
      agentId: "codex-native",
      driver: "codex-app-server",
      command: "codex",
    }), true);
    assert.equal(existsSync(managedSessionDir), false);
    assert.equal(h.store.readMeta("resume-session")?.adoptedProviderState, undefined);
    assert.equal(h.launches[0]?.kind, "codex-app-server");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("restart retries a committed managed Pi cleanup before launching", async () => {
  const h = harness({
    driver: "codex-app-server",
    command: "codex",
    agentSessionId: null,
  });
  const managedSessionDir = join(h.root, "resume-session", "pi-adopted-sessions");
  mkdirSync(managedSessionDir, { recursive: true });
  writeFileSync(join(managedSessionDir, "pi-session-persisted.jsonl"), "managed", "utf8");
  h.store.patchMeta("resume-session", {
    adoptedProviderState: {
      driver: "pi",
      sessionDir: managedSessionDir,
      cleanupContext: { kind: "native" },
    },
  });
  try {
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "codex-app-server" }), true);
    assert.equal(existsSync(managedSessionDir), false);
    assert.equal(h.store.readMeta("resume-session")?.adoptedProviderState, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("failed managed Pi cleanup retains its original context for retry", async () => {
  const h = harness({
    agentId: "pi",
    driver: "pi",
    command: "pi",
    agentSessionId: "pi-session-persisted",
  });
  const originalContext = { kind: "native" as const };
  h.store.patchMeta("resume-session", {
    adoptedProviderState: { driver: "pi", sessionDir: join(h.root, "unrecognized") },
  });
  try {
    assert.equal(await h.manager.start({
      ...launchSpec(h.root),
      agentId: "codex-native",
      driver: "codex",
      command: "codex",
      useWorktree: true,
    }), false);
    const persisted = h.store.readMeta("resume-session")!;
    assert.equal(persisted.driver, "codex");
    assert.equal(persisted.status, "stopped");
    assert.equal(persisted.worktreePending, false);
    assert.deepEqual(persisted.adoptedProviderState?.cleanupContext, originalContext);
    const error = h.sent.find(
      (message) => message.type === "session_event" && message.payload.kind === "error" &&
        /managed Pi transcript cleanup failed/u.test(message.payload.message),
    );
    assert.ok(error);
    h.manager.prompt("resume-session", "must not bypass pending cleanup");
    await shortDelay();
    await tick();
    assert.equal(h.launches.length, 0);
    const promptError = h.sent.findLast(
      (message) => message.type === "session_event" && message.payload.kind === "error",
    );
    assert.ok(promptError && promptError.type === "session_event" && promptError.payload.kind === "error");
    assert.match(promptError.payload.message, /Restart this session to retry cleanup/u);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a superseding Pi restart preserves managed state before a driver switch commits", async () => {
  const h = harness({
    agentId: "pi",
    driver: "pi",
    command: "pi",
    agentSessionId: "pi-session-persisted",
  });
  const managedSessionDir = join(h.root, "resume-session", "pi-adopted-sessions");
  mkdirSync(managedSessionDir, { recursive: true });
  writeFileSync(join(managedSessionDir, "pi-session-persisted.jsonl"), "managed", "utf8");
  h.store.patchMeta("resume-session", {
    args: ["--session-dir", managedSessionDir],
    adoptedProviderState: { driver: "pi", sessionDir: managedSessionDir },
  });
  const lane = h.manager as unknown as {
    runWorktreeOperation: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
  };
  const originalLane = lane.runWorktreeOperation.bind(h.manager);
  const transitionReached = deferred<void>();
  const releaseTransition = deferred<void>();
  let laneCalls = 0;
  lane.runWorktreeOperation = async (sessionId, operation) => {
    laneCalls++;
    if (laneCalls === 2) {
      transitionReached.resolve();
      await releaseTransition.promise;
    }
    return originalLane(sessionId, operation);
  };
  try {
    const abandonedSwitch = h.manager.start({
      ...launchSpec(h.root),
      agentId: "codex-native",
      driver: "codex",
      command: "codex",
    });
    await transitionReached.promise;
    const winningRestart = h.manager.start({
      ...launchSpec(h.root),
      agentId: "pi",
      driver: "pi",
      command: "pi",
    });
    assert.equal(await winningRestart, true);
    releaseTransition.resolve();
    assert.equal(await abandonedSwitch, false);

    assert.equal(existsSync(managedSessionDir), true);
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0]?.kind, "pi");
    assert.equal(h.launches[0]?.options.resumeId, "pi-session-persisted");
    assert.deepEqual(h.store.readMeta("resume-session")?.adoptedProviderState, {
      driver: "pi",
      sessionDir: managedSessionDir,
    });
  } finally {
    releaseTransition.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a runner exit during interruption recovery resumes the preserved FIFO before newer work", async () => {
  let releaseInitialize!: () => void;
  const gate = new Promise<void>((resolve) => { releaseInitialize = resolve; });
  const h = harness({ status: "running" }, gate);
  try {
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root,
      cwd: h.root,
      worktree: null,
      status: "running",
      running: true,
      queue: [{ id: "older", text: "older recovered", images: [] }],
      interruptRequested: true,
      holdQueuedPromptsAfterInterrupt: true,
    });
    exitActive(h.manager, "resume-session", 1);
    await tick(); // recovery launch has installed an active entry and is awaiting initialize
    h.manager.prompt("resume-session", "new during recovery");
    const recovering = (h.manager as any).recoveryQueues.get("resume-session");
    assert.deepEqual(recovering.map((prompt: { text: string }) => prompt.text), [
      "older recovered",
      "new during recovery",
    ]);
    assert.ok(recovering[0].ordinal < recovering[1].ordinal);
    releaseInitialize();
    await tick();
    await tick();
    await tick();
    assert.deepEqual(h.prompts, ["older recovered", "new during recovery"]);
  } finally {
    releaseInitialize();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("crash recovery carries a provider-started promotion fence and uncertain barrier", async () => {
  const provider = deferred<{ outcome: "uncertain"; reason: string }>();
  let steerCalls = 0;
  const h = harness(
    { status: "running" },
    Promise.resolve(),
    Promise.resolve(),
    () => {},
    undefined,
    async () => { steerCalls++; return provider.promise; },
  );
  try {
    assert.equal(await h.manager.start(launchSpec(h.root)), true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const original = (h.manager as any).active.get("resume-session");
    original.running = true;
    original.activeTurnId = "turn-a";
    original.activeTurnConfig = {};
    h.manager.prompt("resume-session", "promoted across crash");
    h.manager.prompt("resume-session", "later recovered work");
    const sourceId = h.sent.filter((message) => message.type === "session_queue").at(-1)!.queue[0]!.id;
    const steering = h.manager.steerSession({
      submissionId: "crash-promotion",
      sessionId: "resume-session",
      turnId: "turn-a",
      promotePromptId: sourceId,
    });
    await tick();
    assert.equal(steerCalls, 1);

    h.callbacks().onExit(1);
    await tick();
    await tick();
    await tick();
    assert.deepEqual(h.prompts, [], "the replacement cannot drain past pending provider delivery");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const replacement = (h.manager as any).active.get("resume-session");
    assert.equal(replacement.reservedPromotions.has(sourceId), true);
    assert.equal(replacement.steerFenceIds.has("crash-promotion"), true);

    provider.resolve({ outcome: "uncertain", reason: "connection died after provider write" });
    assert.equal((await steering).disposition, "uncertain");
    await tick();
    assert.equal(replacement.steerFenceIds.size, 0);
    assert.equal(replacement.reservedPromotions.has(sourceId), true);
    assert.deepEqual(h.prompts, [], "uncertain promoted work remains an ordinal barrier");
    const projected = h.sent.filter((message) => message.type === "session_queue").at(-1)!;
    assert.equal(projected.queue.find((prompt) => prompt.id === sourceId)?.steeringState, "uncertain");

    const resolution = h.manager.resolveSteeringAttempt({
      sessionId: "resume-session",
      submissionId: "crash-promotion",
      action: "dismiss",
    });
    assert.equal(resolution.applied, true);
    await tick();
    await tick();
    assert.deepEqual(h.prompts, ["later recovered work"]);
  } finally {
    provider.resolve({ outcome: "uncertain", reason: "test cleanup" });
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a retryable recovery conflict retains unsubmitted prompts for a later retry", async () => {
  const h = harness({ status: "running" });
  try {
    (h.manager as any).createDriver = (_kind: AgentDriverKind, options: DriverOptions): Driver => ({
      get pid() { return undefined; },
      initialize: async () => { throw new CodexAppServerResumeError("busy", options.resumeId!, true); },
      newSession: async () => options.resumeId!,
      agentSessionId: () => options.resumeId ?? null,
      prompt: async () => "end_turn",
      setConfig: () => {},
      cancel: () => {},
      resolvePermission: () => false,
      dispose: () => {},
    });
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root,
      cwd: h.root,
      worktree: null,
      status: "running",
      running: true,
      queue: [{ id: "held", text: "keep me", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    await tick();
    const held = (h.manager as any).recoveryQueues.get("resume-session");
    assert.deepEqual(held.map((prompt: { text: string }) => prompt.text), ["keep me"]);
    assert.equal(h.store.readMeta("resume-session")!.status, "idle");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Stop before scheduled recovery prevents relaunch and clears held prompts", async () => {
  const h = harness({ status: "running" });
  try {
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root,
      cwd: h.root,
      worktree: null,
      status: "running",
      running: true,
      queue: [{ id: "held", text: "must not run", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    h.manager.stop("resume-session");
    await tick();
    await tick();
    assert.equal(h.launches.length, 0);
    assert.deepEqual(h.prompts, []);
    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), false);
    assert.equal(h.store.readMeta("resume-session")!.status, "stopped");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Stop during recovery initialization cancels that launch without leaving a prompt black hole", async () => {
  let releaseInitialize!: () => void;
  const gate = new Promise<void>((resolve) => { releaseInitialize = resolve; });
  const h = harness({ status: "running" }, gate);
  try {
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root,
      cwd: h.root,
      worktree: null,
      status: "running",
      running: true,
      queue: [{ id: "held", text: "must not run", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    h.manager.stop("resume-session");
    releaseInitialize();
    await tick();
    await tick();
    assert.deepEqual(h.prompts, []);
    assert.equal((h.manager as any).active.has("resume-session"), false);
    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), false);

    // A later explicit continuation is handled normally instead of being swallowed by stale
    // recovery state. The gate is already open, so this second launch completes immediately.
    h.manager.prompt("resume-session", "after stop");
    await tick();
    await tick();
    assert.deepEqual(h.prompts, ["after stop"]);
  } finally {
    releaseInitialize();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("explicit Restart carries a retained recovery queue after a retryable conflict (#1779)", async () => {
  const h = harness({ status: "running" });
  try {
    (h.manager as any).createDriver = (_kind: AgentDriverKind, options: DriverOptions): Driver => ({
      get pid() { return undefined; },
      initialize: async () => { throw new CodexAppServerResumeError("busy", options.resumeId!, true); },
      newSession: async () => options.resumeId!,
      agentSessionId: () => options.resumeId ?? null,
      prompt: async () => "end_turn",
      setConfig: () => {}, cancel: () => {}, resolvePermission: () => false, dispose: () => {},
    });
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
      queue: [{ id: "held", text: "kept by restart", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    await tick();
    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), true);

    (h.manager as any).createDriver = h.factory;
    await h.manager.start(launchSpec(h.root), "restart prompt");
    await tick();
    await tick();
    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), false,
      "no stale recovery map can intercept later prompts");
    assert.deepEqual(h.prompts, ["restart prompt", "kept by restart"],
      "the launch's own prompt runs first, then the recovered prompt the restart carried");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Restart superseding recovery initialization keeps the Restart lease", async () => {
  let releaseRecovery!: () => void;
  let releaseRestart!: () => void;
  const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
  const restartGate = new Promise<void>((resolve) => { releaseRestart = resolve; });
  const h = harness({ status: "running" }, (index) => index === 0 ? recoveryGate : restartGate);
  try {
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
      queue: [{ id: "held", text: "old held", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    assert.equal(h.launches.length, 1, "recovery launch is waiting in initialize");

    const restart = h.manager.start(launchSpec(h.root));
    await tick();
    assert.equal(h.launches.length, 2, "Restart superseded recovery and owns the active entry");
    releaseRecovery();
    await tick();
    await tick();
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      false,
      "stale recovery must not release the Restart entry's same-owner lease",
    );
    releaseRestart();
    await restart;
  } finally {
    releaseRecovery();
    releaseRestart();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Restart superseding deferred queued recovery keeps the replacement admission and lock", async () => {
  const entered = [deferred<void>(), deferred<void>()];
  const gates = [deferred<void>(), deferred<void>()];
  let preparations = 0;
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "held-recovery",
    queued: () => {},
    started: () => {},
    completed: () => {},
    failed: (error, code) => failures.push([error, code]),
    uncertain: () => {},
  };
  const h = harness({ status: "running" }, Promise.resolve(), Promise.resolve(), () => {}, async () => {
    const index = preparations++;
    entered[index]?.resolve();
    await gates[index]?.promise;
  });
  try {
    (h.manager as any).active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
      queue: [{ id: "held", text: "kept by restart", images: [], durable }],
    });
    exitActive(h.manager, "resume-session", 1);
    await entered[0]!.promise;

    const restart = h.manager.start(launchSpec(h.root));
    await entered[1]!.promise;
    assert.deepEqual([...(h.manager as any).admitted], ["resume-session"]);

    gates[0]!.resolve();
    await tick();
    await tick();

    assert.deepEqual(
      [...(h.manager as any).admitted],
      ["resume-session"],
      "the stale recovery cannot release the replacement-owned admission",
    );
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      false,
      "the stale recovery cannot release the replacement-owned same-owner lock",
    );
    assert.equal((h.manager as any).recoveryQueues.has("resume-session"), false);
    assert.equal(h.launches.length, 0, "both generations are still before driver construction");
    assert.deepEqual(h.disposals, [], "the stale recovery has no replacement cleanup authority");
    assert.deepEqual(failures, [],
      "Restart carries the recovered receipt (#1779); the stale recovery neither rejects nor takes it back");
    assert.equal(
      h.sent.some((message) =>
        message.type === "session_event" && message.payload.kind === "error" &&
        /remain held|resume error|could not recover/i.test(message.payload.message)),
      false,
      "the superseded recovery does not publish a stale retry error",
    );

    gates[1]!.resolve();
    assert.equal(await restart, true);
    for (let attempt = 0; attempt < 50 && !h.prompts.length; attempt++) await tick();
    assert.deepEqual(h.prompts, ["kept by restart"], "the carried prompt runs once, after the restart");
    assert.deepEqual(failures, []);
  } finally {
    gates[0]!.resolve();
    gates[1]!.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Restart superseding capacity-queued recovery keeps the replacement admission wait and lock", async () => {
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "capacity-queued-recovery",
    queued: () => {},
    started: () => {},
    completed: () => {},
    failed: (error, code) => failures.push([error, code]),
    uncertain: () => {},
  };
  const h = harness(
    { status: "running" },
    Promise.resolve(),
    Promise.resolve(),
    () => {},
    undefined,
    undefined,
    1,
  );
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker",
      agentSessionId: null,
      status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);
    internals.active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
      queue: [{ id: "held", text: "kept by restart", images: [], durable }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );

    const restart = h.manager.start(launchSpec(h.root));
    await tick();
    await tick();

    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
      "the replacement's capacity waiter survives the stale recovery continuation",
    );
    assert.deepEqual([...internals.admitted], ["capacity-blocker"]);
    assert.equal(
      h.store.acquireLock("resume-session", "third-runner"),
      false,
      "the stale recovery admission cancellation cannot release the replacement-owned lock",
    );
    assert.deepEqual(failures, [],
      "Restart carries the recovered receipt (#1779); the stale waiter neither rejects nor takes it back");
    assert.equal(h.launches.length, 0);
    assert.deepEqual(h.disposals, []);
    assert.equal(
      h.sent.some((message) =>
        message.type === "session_event" && message.payload.kind === "error" &&
        /remain held|resume error|could not recover/i.test(message.payload.message)),
      false,
      "the stale admission cancellation does not publish a recovery error",
    );

    internals.releaseAdmission("capacity-blocker");
    assert.equal(await restart, true);
    assert.deepEqual([...internals.admitted], ["resume-session"]);
    for (let attempt = 0; attempt < 50 && !h.prompts.length; attempt++) await tick();
    assert.deepEqual(h.prompts, ["kept by restart"], "the carried prompt runs once, after the restart");
    assert.deepEqual(failures, []);
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling capacity-queued recovery releases its lock while retaining the recovery queue", async () => {
  const h = harness(
    { status: "running" }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 1,
  );
  const internals = h.manager as any;
  try {
    h.store.create(stored(h.root, {
      sessionId: "capacity-blocker", agentSessionId: null, status: "running",
    }));
    assert.equal(await internals.acquireAdmission("capacity-blocker"), true);
    internals.active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
      queue: [{ id: "held", text: "retry later", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    assert.deepEqual(
      internals.admissionQueue.map((entry: { request: { sessionId: string } }) => entry.request.sessionId),
      ["resume-session"],
    );

    h.manager.cancel("resume-session");
    await tick();
    await tick();

    assert.equal(internals.recoveryQueues.has("resume-session"), true);
    assert.deepEqual([...internals.admitted], ["capacity-blocker"]);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    internals.releaseAdmission("capacity-blocker");
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling recovery after immediate admission releases its pre-provider lock", async () => {
  const h = harness({ status: "running" });
  const internals = h.manager as any;
  const acquireAdmission = internals.acquireAdmission.bind(h.manager);
  internals.acquireAdmission = (sessionId: string) => {
    const admitted = acquireAdmission(sessionId);
    h.manager.cancel(sessionId);
    return admitted;
  };
  try {
    internals.active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
      queue: [{ id: "held", text: "retry later", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await tick();
    await tick();

    assert.equal(internals.recoveryQueues.has("resume-session"), true);
    assert.equal(internals.admitted.size, 0);
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("cancelling recovery during deferred launch preparation releases its lock", async () => {
  const entered = deferred<void>();
  const gate = deferred<void>();
  const h = harness({ status: "running" }, Promise.resolve(), Promise.resolve(), () => {}, async () => {
    entered.resolve();
    await gate.promise;
  });
  const internals = h.manager as any;
  try {
    internals.active.set("resume-session", {
      sessionId: "resume-session",
      client: { resolvePermission: () => false, cancel: () => {}, dispose: () => {}, setConfig: () => {}, agentSessionId: () => "thread-persisted" },
      repoPath: h.root, cwd: h.root, worktree: null, status: "running", running: true,
      queue: [{ id: "held", text: "retry later", images: [] }],
    });
    exitActive(h.manager, "resume-session", 1);
    await entered.promise;
    h.manager.cancel("resume-session");
    gate.resolve();
    await tick();
    await tick();

    assert.equal(internals.recoveryQueues.has("resume-session"), true);
    assert.equal(internals.admitted.size, 0);
    assert.equal(h.launches.length, 0);
    assert.equal(h.store.acquireLock("resume-session", "third-runner"), true);
    h.store.releaseLock("resume-session", "third-runner");
  } finally {
    gate.resolve();
    h.manager.shutdownAll();
    h.cleanup();
  }
});


test("reprocessing an adopted Claude transcript resets its old accounting cursor", async () => {
  const id = "resume-session";
  const h = harness({ driver: "claude-code", adopted: true, agentSessionId: "claude-existing",
    seq: 3, claudeUsageCheckpointSeq: 3, costUsd: 1 });
  try {
    assert.equal(h.manager.reprocess(id, [{ kind: "agent_message", text: "shorter transcript" }])?.seq, 1);
    h.manager.prompt(id, "continue");
    for (let index = 0; index < 20 && h.launches.length === 0; index++) await tick();
    assert.equal(h.launches[0]?.options.resumeId, "claude-existing");
    assert.equal(h.store.readMeta(id)?.costUsd, 1);
    assert.equal(h.store.readMeta(id)?.claudeUsageCheckpointSeq, 1);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("a legacy reprocessed Claude history recovers outstanding usage despite a stale cursor (#5264)", async () => {
  const id = "resume-session";
  const checkpoint = { sessionId: "claude-conversation", totalCostUsd: 1, models: {} };
  const live = { kind: "token_usage" as const, model: "claude-opus-5", inputTokens: 9,
    outputTokens: 2, liveUsage: "provisional" as const };
  const h = harness({ driver: "claude-code", agentSessionId: checkpoint.sessionId, logEpoch: 1,
    claudeUsageCheckpoint: checkpoint, tokensIn: 11, costUsd: 1, seq: 1 });
  const settled = { ...checkpoint, totalCostUsd: 1.25 };
  try {
    h.store.appendEvent(id, live);
    h.store.patchMeta(id, { claudeUsageCheckpointSeq: 5 });
    for (const phase of ["unsettled", "settling", "settled"]) {
      const store = new SessionStore(h.root);
      const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, h.factory);
      try {
        const index = h.launches.length;
        manager.prompt(id, "resume");
        for (let i = 0; i < 20 && h.launches.length === index; i++) await tick();
        const options = h.launches[index]!.options;
        assert.equal(options.resumeId, checkpoint.sessionId);
        const meta = store.readMeta(id)!;
        if (phase === "settled") {
          assert.deepEqual(options.claudeUsageCheckpoint, settled);
          assert.equal(options.claudeLiveUsage, undefined);
          assert.deepEqual([meta.tokensIn, meta.tokensOut, meta.costUsd], [20, 2, 1.25]);
        } else {
          assert.deepEqual(options.claudeUsageCheckpoint, checkpoint);
          assert.deepEqual(options.claudeLiveUsage, [live]);
          assert.deepEqual([meta.tokensIn, meta.tokensOut, meta.costUsd], [11, 0, 1]);
          if (phase === "settling") {
            h.callbacks().onEvent({ ...live, liveUsage: "settled", costUsd: 0.25, claudeUsageCheckpoint: settled });
            h.callbacks().onClaudeUsageCheckpoint?.(settled);
          }
        }
      } finally { manager.shutdownAll(); }
    }
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("a current Claude cursor still excludes covered requests in a reprocessed log (#5264)", async () => {
  const id = "resume-session";
  const checkpoint = { sessionId: "claude-conversation", totalCostUsd: 1, models: {} };
  const h = harness({ driver: "claude-code", agentSessionId: checkpoint.sessionId, logEpoch: 1 });
  try {
    h.store.appendEvent(id, { kind: "token_usage", liveUsage: "provisional", inputTokens: 11 });
    h.store.patchMeta(id, { claudeUsageCheckpoint: checkpoint, claudeUsageCheckpointSeq: 1 });
    const live = { kind: "token_usage" as const, liveUsage: "provisional" as const, inputTokens: 9 };
    h.store.appendEvent(id, live);
    h.manager.prompt(id, "resume");
    for (let i = 0; i < 20 && !h.launches.length; i++) await tick();
    assert.deepEqual(h.launches[0]!.options.claudeUsageCheckpoint, checkpoint);
    assert.deepEqual(h.launches[0]!.options.claudeLiveUsage, [live]);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("a stale Claude cursor cannot excuse a missing event in the current history (#5264)", () => {
  const id = "resume-session";
  const h = harness({ driver: "claude-code", logEpoch: 1, seq: 1 });
  try {
    h.store.patchMeta(id, { claudeUsageCheckpointSeq: 5 });
    writeFileSync(join(h.root, id, "events.ndjson"), "");
    const store = new SessionStore(h.root);
    assert.throws(() => store.usageHistoryTail(id), /Restore the missing events/);
    assert.throws(() => store.appendEvent(id, { kind: "agent_response_completed" }), /Restore the missing events/);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("verified crash recovery resumes the original Claude conversation without replaying usage", async () => {
  const id = "resume-session";
  const checkpoint = { sessionId: "claude-conversation", totalCostUsd: 1, models: {} };
  const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native", agentVersion: "2.1.296",
    agentSessionId: checkpoint.sessionId, tokensIn: 11, costUsd: 1, claudeUsageCheckpointSeq: 0 });
  try {
    const writer = new SessionStore(h.root);
    writer.appendEvent(id, { kind: "user_message", text: "first" });
    const path = join(h.root, id, "events.ndjson");
    const prefix = readFileSync(path);
    const usage = writer.appendEvent(id, { kind: "token_usage", inputTokens: 11, costUsd: 1,
      claudeUsageCheckpoint: checkpoint, liveUsage: "settled" })!;
    writer.patchMeta(id, { status: "idle" });
    writeFileSync(path, prefix); // simulate the old writer losing its unflushed event
    const recovery = new SessionStore(h.root);
    assert.throws(() => recovery.appendEvent(id, { kind: "agent_response_completed" }), /Restore the missing events/);
    assert.throws(() => recovery.usageHistoryTail(id), /Restore the missing events/);
    assert.deepEqual(readFileSync(path), prefix);
    assert.equal(recovery.restoreHistoryGap(id, { sessionId: id, logEpoch: 0, events: [usage],
      activeSha256: createHash("sha256").update(prefix).digest("hex") }), 1);
    h.manager.prompt(id, "resume");
    for (let index = 0; index < 20 && h.launches.length === 0; index++) await tick();
    assert.equal(h.launches[0]?.options.resumeId, checkpoint.sessionId);
    assert.deepEqual(h.launches[0]?.options.claudeUsageCheckpoint, checkpoint);
    assert.equal(h.launches[0]?.options.claudeLiveUsage, undefined);
    const meta = h.store.readMeta(id)!;
    assert.equal(meta.tokensIn, 11);
    assert.equal(meta.costUsd, 1);
    const page = h.store.readEventPage(id, { afterSeq: 0, limit: 20 });
    assert.ok(page.ok);
    assert.deepEqual(page.events.filter(e => e.payload.kind === "token_usage"), [usage]);
    assert.ok(page.events.length > 2 && page.events.every((e, i) => e.seq === i + 1));
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("Claude resume recovers the latest raw checkpoint from a paged crash suffix", async () => {
  const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native", agentVersion: "2.1.287",
    agentSessionId: "claude-conversation", claudeUsageCheckpointSeq: 0 });
  const checkpoint = { sessionId: "claude-conversation", totalCostUsd: 0.03, models: {} };
  try {
    for (let index = 0; index < 205; index++) {
      h.store.appendEvent("resume-session", { kind: "agent_thought", text: "fixture" });
    }
    h.store.appendEvent("resume-session", { kind: "token_usage", costUsd: 0.03, claudeUsageCheckpoint: checkpoint });
    h.store.patchMeta("resume-session", { seq: 0 }); // metadata lost its final flush at the crash
    (h.store as any).readEvents = () => { throw new Error("launch must use bounded history pages"); };
    h.manager.prompt("resume-session", "resume");
    for (let index = 0; index < 20 && h.launches.length === 0; index++) await tick();
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0]!.options.agentVersion, "2.1.287");
    assert.deepEqual(h.launches[0]!.options.claudeUsageCheckpoint, checkpoint);
    assert.equal(h.launches[0]!.options.claudeLiveUsage, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("Claude resume hands the driver the live requests still open after its checkpoint", async () => {
  const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native", agentVersion: "2.1.296",
    agentSessionId: "claude-conversation", claudeUsageCheckpointSeq: 0, ratePricedUsage: [] });
  const checkpoint = { sessionId: "claude-conversation", totalCostUsd: 0.03, models: {} };
  const live = (inputTokens: number) => ({ kind: "token_usage" as const, model: "claude-opus-5", inputTokens, outputTokens: 2,
    cachedInputTokens: 30, cacheCreationInputTokens: 4, liveUsage: "provisional" as const });
  try {
    h.store.appendEvent("resume-session", live(100)); // settled by the checkpoint below
    h.store.appendEvent("resume-session", { kind: "token_usage", costUsd: 0.03, claudeUsageCheckpoint: checkpoint, liveUsage: "settled" });
    h.store.appendEvent("resume-session", live(5));
    h.store.appendEvent("resume-session", { kind: "token_usage", inputTokens: 9, parentToolUseId: "task" });
    h.store.appendEvent("resume-session", live(7));
    h.store.appendEvent("resume-session", live(8));
    // A crash interrupted republication after the first request was accounted.
    h.store.appendEvent("resume-session", { ...live(5), liveUsage: "republished" });
    h.manager.prompt("resume-session", "resume");
    for (let index = 0; index < 20 && h.launches.length === 0; index++) await tick();
    assert.equal(h.launches.length, 1);
    assert.deepEqual(h.launches[0]!.options.claudeUsageCheckpoint, checkpoint);
    assert.deepEqual(h.launches[0]!.options.claudeLiveUsage, [live(7), live(8)]);
    assert.equal(h.launches[0]!.options.claudeRepublicationInterrupted, true, "the checkpoint that would close it is stale (#4069)");
    // Live records are display-only: runner totals accrue the record that closes their window.
    const before = h.store.readMeta("resume-session")!;
    (h.manager as any).accrueMeta("resume-session", live(9));
    assert.deepEqual([h.store.readMeta("resume-session")!.tokensIn, h.store.readMeta("resume-session")!.costUsd], [before.tokensIn, before.costUsd]);
    (h.manager as any).accrueMeta("resume-session", { ...live(9), liveUsage: "republished" });
    // Recovery no longer rebuilds a republished request, so a crash right after it must not lose its
    // counters to the lazy metadata flush: a fresh store reads them from disk.
    assert.equal(new SessionStore(h.root).readMeta("resume-session")!.tokensIn, before.tokensIn + 9);
    // It has no provider cost, so its cache buckets are kept for snapshot catch-up pricing (#3111).
    const ratePriced = accrueRatePricedUsage(before.ratePricedUsage ?? [], { ...live(9), liveUsage: "republished" });
    assert.deepEqual(new SessionStore(h.root).readMeta("resume-session")!.ratePricedUsage, ratePriced);
    (h.manager as any).accrueMeta("resume-session", { ...live(9), liveUsage: "settled", costUsd: 0.01 });
    assert.deepEqual([h.store.readMeta("resume-session")!.tokensIn, h.store.readMeta("resume-session")!.costUsd], [before.tokensIn + 18, before.costUsd + 0.01]);
    assert.equal(new SessionStore(h.root).readMeta("resume-session")!.tokensIn, before.tokensIn + 18);
    assert.deepEqual(h.store.readMeta("resume-session")!.ratePricedUsage, ratePriced, "a provider-costed record keeps flat accounting");
    // A session whose usage predates counting never starts mid-way: its counts could not be complete.
    h.store.patchMeta("resume-session", { ratePricedUsage: undefined });
    (h.manager as any).accrueMeta("resume-session", { ...live(9), liveUsage: "republished" });
    assert.equal(h.store.readMeta("resume-session")!.ratePricedUsage, undefined);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a restart inside an uncertain Claude total keeps every unaccounted request open and flags a stale checkpoint (#4069)", async () => {
  const before = { sessionId: "claude-conversation", totalCostUsd: 1, models: {}, accountingScope: "conversation" as const };
  const after = { ...before, totalCostUsd: 1.1 };
  const live = (inputTokens: number) => ({ kind: "token_usage" as const, model: "claude-opus-5", inputTokens, outputTokens: 0,
    liveUsage: "provisional" as const });
  // The driver's batch for an uncertain total: each open request republished, then the marker that
  // closes the window and journals the new baseline.
  const batch = [{ ...live(50), liveUsage: "republished" as const }, { ...live(10), liveUsage: "republished" as const },
    { kind: "token_usage" as const, accountingIncomplete: true as const, liveUsage: "settled" as const, claudeUsageCheckpoint: after }];
  const expected = [
    { claudeUsageCheckpoint: before, claudeLiveUsage: [live(50), live(10)], claudeRepublicationInterrupted: undefined },
    { claudeUsageCheckpoint: before, claudeLiveUsage: [live(10)], claudeRepublicationInterrupted: true },
    { claudeUsageCheckpoint: before, claudeLiveUsage: undefined, claudeRepublicationInterrupted: true },
    { claudeUsageCheckpoint: after, claudeLiveUsage: undefined, claudeRepublicationInterrupted: undefined },
  ];
  for (let durable = 0; durable <= batch.length; durable++) {
    const h = harness({ driver: "claude-code", command: "claude", agentId: "claude-native", agentVersion: "2.1.296",
      agentSessionId: "claude-conversation", claudeUsageCheckpoint: before, claudeUsageCheckpointSeq: 0 });
    try {
      h.store.appendEvent("resume-session", live(50));
      h.store.appendEvent("resume-session", live(10));
      for (const event of batch.slice(0, durable)) h.store.appendEvent("resume-session", event);
      h.manager.prompt("resume-session", "resume");
      for (let index = 0; index < 20 && h.launches.length === 0; index++) await tick();
      assert.equal(h.launches.length, 1);
      const { claudeUsageCheckpoint, claudeLiveUsage, claudeRepublicationInterrupted } = h.launches[0]!.options;
      assert.deepEqual({ claudeUsageCheckpoint, claudeLiveUsage, claudeRepublicationInterrupted }, expected[durable],
        `after ${durable} durable records of the batch`);
    } finally {
      h.manager.shutdownAll();
      h.cleanup();
    }
  }
});


test("artifact preference refresh reaches the next provider launch and resume without changing user tasks", async () => {
  const h = harness({ artifactUploads: "manual" }, Promise.resolve(), Promise.resolve(), () => {}, (meta) => {
    meta.env.WOLLIPOG_CLI = "/runner-private/cli";
  });
  try {
    h.manager.prompt("resume-session", "first task");
    for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
    assert.deepEqual(h.prompts, ["first task"]);
    assert.match(h.launches[0]!.options.artifactGuidance!, /Manual/);
    assert.match(h.launches[0]!.options.artifactGuidance!, /\[Wollipog Browser Guidance\] .*browser preflight --port/, "a Codex worker learns of the preflight (#3367)");
    assert.equal(h.manager.commandApproval("resume-session"), "available", "the live driver answers for its turn");
    assert.equal(h.manager.commandApproval("another-session"), "unknown");
    h.manager.setArtifactUploads("resume-session", "external_hosting");
    assert.match(h.launches[0]!.options.artifactGuidance!, /Manual/, "active driver instructions are unchanged");
    h.manager.stop("resume-session");
    await tick();
    h.manager.prompt("resume-session", "second task");
    for (let i = 0; i < 100 && h.launches.length < 2; i++) await shortDelay();
    assert.equal(h.launches.length, 2);
    assert.match(h.launches[1]!.options.artifactGuidance!, /Use External Hosting/);
    assert.equal(h.store.readMeta("resume-session")!.artifactUploads, "external_hosting");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("an Agent Questions change reaches the next launch or resume and leaves the running provider's block alone (#5197)", async () => {
  const h = harness({ agentQuestions: "structured" });
  const relaunch = async (count: number) => {
    h.manager.stop("resume-session");
    await tick();
    h.manager.prompt("resume-session", `task ${count}`);
    for (let i = 0; i < 100 && h.launches.length < count; i++) await shortDelay();
    assert.equal(h.launches.length, count);
    return h.launches[count - 1]!.options.artifactGuidance ?? "";
  };
  try {
    h.manager.prompt("resume-session", "task 1");
    for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
    assert.deepEqual(h.prompts, ["task 1"], "the user's task is unchanged");
    const first = h.launches[0]!.options.artifactGuidance!;
    assert.match(first, /\[Wollipog Question Guidance\] Agent Questions: Structured Questions\. .*request_user_input/);
    assert.match(first, /^\[Wollipog Artifact Guidance\]/, "artifact guidance is kept first");
    h.manager.setAgentQuestions("resume-session", "text");
    assert.equal(h.launches[0]!.options.artifactGuidance, first, "the running provider keeps the block it started with");
    assert.equal(h.store.readMeta("resume-session")!.agentQuestions, "text");
    assert.match(await relaunch(2), /Agent Questions: Text Questions\. .*ask in chat as ordinary text/);
    assert.equal(h.store.readMeta("resume-session")!.questionGuidanceDelivered, true);
    h.manager.setAgentQuestions("resume-session", "none");
    const third = await relaunch(3);
    assert.ok(h.launches[2]!.options.resumeId, "the provider resumes the conversation that holds the earlier blocks");
    // The resumed conversation still holds the Text Questions block, so it is told that block no longer applies.
    assert.ok(third.includes(QUESTION_GUIDANCE_RETRACTION));
    assert.doesNotMatch(third, /Agent Questions:/);
    h.manager.setAgentQuestions("resume-session", "bogus" as never);
    assert.equal(h.store.readMeta("resume-session")!.agentQuestions, "none", "an unknown value is ignored");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("an Agent Questions save that lands while a launch is being prepared reaches that launch (#5197)", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let preparing!: () => void;
  const started = new Promise<void>((resolve) => { preparing = resolve; });
  let calls = 0;
  const h = harness({ agentQuestions: "structured" }, undefined, undefined, undefined, async () => {
    if (calls++ === 0) { preparing(); await held; }
  });
  try {
    h.manager.prompt("resume-session", "task");
    await started;
    assert.equal(h.launches.length, 0, "no provider exists yet");
    h.manager.setAgentQuestions("resume-session", "text");
    release();
    for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
    const guidance = h.launches[0]!.options.artifactGuidance ?? "";
    assert.match(guidance, /Agent Questions: Text Questions\./, "the first provider starts with the saved choice");
    assert.doesNotMatch(guidance, /Structured Questions/);
    assert.equal(h.store.readMeta("resume-session")!.agentQuestions, "text", "the launch does not write the older value back");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("an Agent Questions save that lands while Restart waits for the old provider reaches the replacement (#5197)", async () => {
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null, agentQuestions: "structured" }, Promise.resolve(), closeGate);
  const spec = { ...launchSpec(h.root), driver: "acp" as const, agentId: "qwen-code", command: "qwen" };
  try {
    assert.equal(await h.manager.start({ ...spec, agentQuestions: "structured" }), true);
    assert.match(h.launches[0]!.options.artifactGuidance ?? "", /Agent Questions: Structured Questions\./);
    h.manager.stop("resume-session");
    await tick();
    assert.equal(h.closes(), 1, "the old provider is closing and its close is held");
    // The control plane stamps the preference it knew when it sent Restart, which waits for that close.
    const restart = h.manager.start({ ...spec, agentQuestions: "structured" });
    await tick();
    await tick();
    assert.equal(h.launches.length, 1, "Restart is still waiting");
    h.manager.setAgentQuestions("resume-session", "text");
    releaseClose();
    assert.equal(await restart, true);
    for (let i = 0; i < 100 && h.launches.length < 2; i++) await shortDelay();
    assert.match(h.launches[1]!.options.artifactGuidance ?? "", /Agent Questions: Text Questions\./, "the newer save wins");
    assert.equal(h.store.readMeta("resume-session")!.agentQuestions, "text", "the replacement row keeps the newer save");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("an Agent Questions save that lands while a start waits for checkpoint cleanup reaches that launch (#5197)", async () => {
  const h = harness({ agentQuestions: "structured" });
  let releaseCleanup!: () => void;
  const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
  let cleanupStarted!: () => void;
  const waiting = new Promise<void>((resolve) => { cleanupStarted = resolve; });
  const internals = h.manager as unknown as {
    hasCheckpointRefCleanupForSession(sessionId: string): boolean;
    awaitCheckpointRefCleanupForSession(sessionId: string): Promise<void>;
  };
  let held = true;
  internals.hasCheckpointRefCleanupForSession = () => held;
  internals.awaitCheckpointRefCleanupForSession = async () => { cleanupStarted(); await cleanup; held = false; };
  try {
    const start = h.manager.start({ ...launchSpec(h.root), agentQuestions: "structured" });
    await waiting;
    h.manager.setAgentQuestions("resume-session", "text");
    releaseCleanup();
    assert.equal(await start, true);
    for (let i = 0; i < 100 && !h.launches.length; i++) await shortDelay();
    assert.match(h.launches[0]!.options.artifactGuidance ?? "", /Agent Questions: Text Questions\./, "the newer save wins");
    assert.equal(h.store.readMeta("resume-session")!.agentQuestions, "text");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("a Restart into a fresh conversation clears the marker, so its later resumes carry no retraction (#5197)", async () => {
  const h = harness({ agentQuestions: "none", questionGuidanceDelivered: true });
  try {
    // A driver change cannot keep the old conversation, so the replacement holds no earlier block.
    assert.equal(await h.manager.start({ ...launchSpec(h.root), driver: "claude-code", command: "claude", agentQuestions: "none" },
      "first task"), true);
    for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
    assert.equal(h.launches[0]!.options.resumeId, undefined, "a fresh conversation");
    assert.doesNotMatch(h.launches[0]!.options.artifactGuidance ?? "", /Question Guidance/);
    assert.equal(h.store.readMeta("resume-session")!.questionGuidanceDelivered, false);
    h.manager.stop("resume-session");
    await tick();
    h.manager.prompt("resume-session", "later task");
    for (let i = 0; i < 100 && h.launches.length < 2; i++) await shortDelay();
    assert.ok(h.launches[1]!.options.resumeId, "the later launch resumes the replacement conversation");
    assert.doesNotMatch(h.launches[1]!.options.artifactGuidance ?? "", /Question Guidance/, "nothing to retract");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("an explicit Restart of the same conversation retracts guidance that no longer applies (#5197)", async () => {
  const h = harness({ agentQuestions: "text" });
  try {
    h.manager.prompt("resume-session", "task");
    for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
    assert.match(h.launches[0]!.options.artifactGuidance ?? "", /Agent Questions: Text Questions\./);
    assert.equal(h.store.readMeta("resume-session")!.questionGuidanceDelivered, true);
    h.manager.setAgentQuestions("resume-session", "none");
    assert.equal(await h.manager.start({ ...launchSpec(h.root), agentQuestions: "none" }), true);
    for (let i = 0; i < 100 && h.launches.length < 2; i++) await shortDelay();
    assert.equal(h.launches[1]!.options.resumeId, h.launches[0]!.options.resumeId ?? "thread-persisted",
      "Restart keeps the conversation that holds the Text Questions block");
    assert.ok(h.launches[1]!.options.resumeId, "the replacement resumes a conversation");
    assert.ok((h.launches[1]!.options.artifactGuidance ?? "").includes(QUESTION_GUIDANCE_RETRACTION));
    assert.equal(h.store.readMeta("resume-session")!.questionGuidanceDelivered, true, "the replacement row keeps the marker");
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("Antigravity names the Owner Question only when the runner provisions Wollipog's MCP server (#5197)", async () => {
  for (const provisioned of [true, false]) {
    const h = harness({ driver: "acp", agentId: "antigravity", agentSessionId: null, agentQuestions: "structured" }, undefined, undefined, undefined, () => ({
      acpCompatibility: { profile: "antigravity" as const, resumable: true },
      ...(provisioned ? { antigravityMcp: { type: "stdio" as const, name: "wollipog", command: "runner", args: ["--agent-control-mcp"] } } : {}),
    }));
    try {
      await h.manager.start({ ...launchSpec(h.root), driver: "acp", agentId: "antigravity", command: "agy", agentQuestions: "structured" });
      assert.equal(h.launches.length, 1, `provisioned=${provisioned}`);
      const guidance = h.launches[0]!.options.artifactGuidance ?? "";
      assert.match(guidance, /ask with your structured question tool, ask_question,/, `provisioned=${provisioned}`);
      if (provisioned) {
        assert.ok(guidance.includes("If ask_question is unavailable in this session, ask with Wollipog's request_owner_decision tool " +
          "with kind \"question\""), "the provisioned server's Owner Question comes before chat");
      } else {
        assert.ok(guidance.includes("If ask_question is unavailable in this session, ask in chat and end your turn."));
        assert.doesNotMatch(guidance, /request_owner_decision/);
      }
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  }
});

test("a session no supporting control plane has sent a preference gets no question block (#5197)", async () => {
  const h = harness();
  try {
    h.manager.prompt("resume-session", "task");
    for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
    assert.equal(h.store.readMeta("resume-session")!.agentQuestions, undefined);
    assert.doesNotMatch(h.launches[0]!.options.artifactGuidance ?? "", /Question Guidance/);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("replaying unchanged Artifact Uploads and Agent Questions performs zero metadata writes while real changes persist (#5219)", async () => {
  const h = harness({ artifactUploads: undefined, agentQuestions: "structured" });
  const metaFile = join(h.root, "resume-session", "meta.json");
  try {
    const before = statSync(metaFile, { bigint: true });
    const beforeUpdatedAt = h.store.readMeta("resume-session")!.updatedAt;
    // Unchanged effective values (including legacy undefined artifactUploads receiving "manual")
    // must not rewrite meta.json or bump updatedAt.
    h.manager.setArtifactUploads("resume-session", "manual");
    h.manager.setAgentQuestions("resume-session", "structured");
    h.manager.applySyncedPreferences("resume-session", {
      artifactUploads: "manual",
      agentQuestions: "structured",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const afterUnchanged = statSync(metaFile, { bigint: true });
    assert.equal(afterUnchanged.ino, before.ino, "unchanged replay must not replace meta.json");
    assert.equal(afterUnchanged.mtimeNs, before.mtimeNs, "unchanged replay must not touch mtime");
    assert.equal(h.store.readMeta("resume-session")!.updatedAt, beforeUpdatedAt, "unchanged replay must not bump updatedAt");

    // Actual changes still persist durably and apply on launch/resume.
    h.manager.applySyncedPreferences("resume-session", {
      artifactUploads: "wollipog_automatic",
      agentQuestions: "text",
    });
    const deadline = Date.now() + 5_000;
    let persisted = JSON.parse(readFileSync(metaFile, "utf8")) as { artifactUploads?: string; agentQuestions?: string };
    while ((persisted.artifactUploads !== "wollipog_automatic" || persisted.agentQuestions !== "text") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      persisted = JSON.parse(readFileSync(metaFile, "utf8")) as { artifactUploads?: string; agentQuestions?: string };
    }
    assert.equal(persisted.artifactUploads, "wollipog_automatic");
    assert.equal(persisted.agentQuestions, "text");

    h.manager.prompt("resume-session", "use updated preferences");
    for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
    const guidance = h.launches[0]!.options.artifactGuidance ?? "";
    assert.match(guidance, /Artifact Uploads: Use Wollipog Automatically\./);
    assert.match(guidance, /Agent Questions: Text Questions\./);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("Claude Code and Codex launches carry zsh guidance only when their command shell is zsh (#3272)", { skip: process.platform === "win32" }, async (t) => {
  const shells = mkdtempSync(join(tmpdir(), "wollipog-shells-"));
  t.after(() => rmSync(shells, { recursive: true, force: true }));
  for (const name of ["zsh", "bash"]) writeFileSync(join(shells, name), "#!/bin/sh\n", { mode: 0o755 });
  let loginShell = join(shells, "bash");
  t.mock.method(os, "userInfo", () => ({ username: "agent", uid: 1, gid: 1, homedir: "/home/agent", shell: loginShell }));
  const launchGuidance = async (driver: AgentDriverKind, env: Record<string, string>) => {
    const h = harness({ driver }, undefined, undefined, undefined, (meta) => {
      meta.env = { ...env, WOLLIPOG_CLI: "/runner-private/cli" };
    });
    try {
      h.manager.prompt("resume-session", "task");
      for (let i = 0; i < 100 && !h.prompts.length; i++) await shortDelay();
      assert.deepEqual(h.prompts, ["task"], "the user's task is unchanged");
      const guidance = h.launches[0]!.options.artifactGuidance!;
      assert.match(guidance, /^\[Wollipog Artifact Guidance\]/, "artifact guidance is kept");
      return guidance;
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  };
  // Claude Code's Bash tool uses SHELL (or CLAUDE_CODE_SHELL); Codex uses the passwd login shell.
  const claudeZsh = await launchGuidance("claude-code", { SHELL: join(shells, "zsh"), CLAUDE_CODE_SHELL: "" });
  assert.match(claudeZsh, /\[Wollipog Shell Guidance\] Your shell commands run in zsh/);
  assert.match(claudeZsh, /no matches found/);
  assert.doesNotMatch(await launchGuidance("claude-code", { SHELL: join(shells, "bash"), CLAUDE_CODE_SHELL: "" }), /Shell Guidance|zsh/);
  assert.doesNotMatch(await launchGuidance("claude-code", { SHELL: join(shells, "zsh"), CLAUDE_CODE_SHELL: join(shells, "bash") }), /Shell Guidance/);
  for (const driver of ["codex-app-server"] as const) {
    // Codex uses an installed login shell before searching PATH, so these hold on any CI host.
    loginShell = join(shells, "zsh");
    assert.match(await launchGuidance(driver, { SHELL: join(shells, "bash") }), /Your shell commands run in zsh/, driver);
    loginShell = join(shells, "bash");
    assert.doesNotMatch(await launchGuidance(driver, { SHELL: join(shells, "zsh") }), /Shell Guidance|zsh/, driver);
  }
});

test("an async answer admitted while the provider launch is still starting waits for that launch (#3085)", async () => {
  let releaseInitialize!: () => void;
  const initialize = new Promise<void>((resolve) => { releaseInitialize = resolve; });
  const h = harness({}, initialize);
  const transitions: string[] = [];
  const answer: DurableCommandLifecycle = {
    commandId: "async-answer.retry-1",
    queued: () => transitions.push("queued"),
    started: () => transitions.push("started"),
    completed: () => transitions.push("completed"),
    failed: (error) => transitions.push(`failed:${error}`),
    uncertain: (error) => transitions.push(`uncertain:${error}`),
  };
  try {
    (h.manager as any).emitEvent("resume-session", {
      kind: "question_request", async: true, requestId: "codex-async:launch-race",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const occurrence = h.store.readMeta("resume-session")!.pendingApproval!.recoveryId!;
    // A launch publishes its session entry before the provider thread exists.
    h.manager.prompt("resume-session", "Continue the campaign.");
    for (let index = 0; index < 20 && !(h.manager as any).active.get("resume-session"); index += 1) await tick();
    assert.ok((h.manager as any).active.get("resume-session"), "the launch publishes its entry before initialization");

    h.manager.answerRecoveredQuestion("resume-session", "codex-async:launch-race", occurrence, { "0": "Patch" }, answer);
    for (let index = 0; index < 20; index += 1) await tick();
    assert.deepEqual(h.prompts, [], "no turn may reach a provider whose session is not established");
    assert.deepEqual(transitions, ["queued"]);
    assert.equal(h.store.readEvents("resume-session").some((event) =>
      event.payload.kind === "question_resolved" && event.payload.resolutionReason === "replaced"), false);

    releaseInitialize();
    for (let index = 0; index < 60 && h.prompts.length < 2; index += 1) await shortDelay();
    assert.equal(h.prompts.filter((text) => text.includes("Answer: Patch")).length, 1);
    assert.equal(h.prompts.filter((text) => text === "Continue the campaign.").length, 1);
    assert.deepEqual(transitions, ["queued", "started", "completed"]);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("an async answer admitted during a launch that fails is settled as never sent (#3085)", async () => {
  let failInitialize!: (error: Error) => void;
  const initialize = new Promise<void>((_resolve, reject) => { failInitialize = reject; });
  const h = harness({}, initialize);
  const transitions: string[] = [];
  const answer: DurableCommandLifecycle = {
    commandId: "async-answer-failed-launch",
    queued: () => transitions.push("queued"),
    started: () => transitions.push("started"),
    completed: () => transitions.push("completed"),
    failed: (error) => transitions.push(`failed:${error}`),
    uncertain: (error) => transitions.push(`uncertain:${error}`),
  };
  try {
    (h.manager as any).emitEvent("resume-session", {
      kind: "question_request", async: true, requestId: "codex-async:failed-launch",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const occurrence = h.store.readMeta("resume-session")!.pendingApproval!.recoveryId!;
    h.manager.prompt("resume-session", "Continue the campaign.");
    for (let index = 0; index < 20 && !(h.manager as any).active.get("resume-session"); index += 1) await tick();
    h.manager.answerRecoveredQuestion("resume-session", "codex-async:failed-launch", occurrence, { "0": "Patch" }, answer);
    for (let index = 0; index < 20; index += 1) await tick();
    assert.deepEqual(transitions, ["queued"]);

    failInitialize(new Error("thread/resume never answered"));
    for (let index = 0; index < 60 && transitions.length < 2; index += 1) await shortDelay();
    assert.deepEqual(h.prompts, []);
    // The receipt fails without a correlated user event, which keeps a fresh delivery stageable.
    assert.deepEqual(transitions, ["queued", "failed:the provider launch ended before this message was sent"]);
    assert.equal(h.store.readEvents("resume-session").some((event) =>
      event.payload.kind === "question_resolved" && event.payload.commandId === answer.commandId), false);
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("model capacity failures automatically continue the existing conversation", async () => {
  let h!: ReturnType<typeof harness>;
  let attempts = 0;
  h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    if (++attempts === 1) {
      h.callbacks().onEvent({ kind: "error", message: "Model is at capacity. Please try again later." });
      return "refusal";
    }
  });
  try {
    h.manager.prompt("resume-session", "original task");
    for (let i = 0; i < 200 && h.prompts.length < 2; i++) await shortDelay();
    assert.equal(h.prompts.length, 2, "capacity rejection left the session stalled");
    assert.match(h.prompts[1]!, /Continue/);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});


for (const stopDuringBackoff of [false, true]) test(`capacity recovery ${stopDuringBackoff ? "honors Stop" : "exhausts its bounded retries"}`, async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    h.callbacks().onEvent({ kind: "error", message: "overloaded_error" });
    return "refusal";
  });
  try {
    h.manager.prompt("resume-session", "original task");
    const retryEvents = () => h.store.readEvents("resume-session").filter((event) =>
      event.payload.kind === "stderr" && /Retrying in/.test(event.payload.text));
    for (let i = 0; i < 100 && retryEvents().length === 0; i++) await shortDelay();
    assert.equal(retryEvents().length, 1);
    if (stopDuringBackoff) await h.manager.stop("resume-session");
    for (let i = 0; i < 850 && h.store.readMeta("resume-session")?.status === "running"; i++) await shortDelay();
    assert.equal(h.prompts.length, stopDuringBackoff ? 1 : 4);
    assert.equal(h.store.readMeta("resume-session")?.status, stopDuringBackoff ? "stopped" : "idle");
    if (!stopDuringBackoff) assert.ok(h.logs.some((line) => line.includes('"event":"provider_capacity_retry_exhausted"')));
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

for (const boundary of ["interrupt", "control-plane", "governance", "history", "account", "worktree", "sign-out"]) {
  test(`capacity backoff respects the ${boundary} boundary`, async () => {
    let h!: ReturnType<typeof harness>;
    h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
      h.callbacks().onEvent({ kind: "error", message: "overloaded_error" });
      return "refusal";
    });
    try {
      h.manager.prompt("resume-session", "original task");
      for (let i = 0; i < 100 && !h.logs.some((line) => line.includes('"event":"provider_capacity_retry"')); i++) await shortDelay();
      assert.ok(h.logs.some((line) => line.includes('"event":"provider_capacity_retry"')));
      const entry = (h.manager as any).active.get("resume-session");
      if (boundary === "interrupt") assert.equal(h.manager.interruptTurn("resume-session"), "applied");
      if (boundary === "control-plane") h.manager.rearmGovernance("resume-session", {}, "control_plane");
      if (boundary === "governance") entry.governanceTripped = "cost_budget";
      if (boundary === "history") entry.historyQuarantined = true;
      if (boundary === "account") entry.pendingProviderAccountSwitch = "next-account";
      if (boundary === "worktree") entry.pendingWorktreeRebind = h.root;
      if (boundary === "sign-out") (h.manager as any).loggingOut.add("resume-session");
      for (let i = 0; i < 100 && entry.running; i++) await shortDelay();
      assert.equal(entry.running, false);
      assert.deepEqual(h.prompts, ["original task"]);
      assert.equal(h.store.readMeta("resume-session")!.status, "idle");
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  });
}

test("a proven-undelivered capacity refusal retries the input rather than losing the task", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    if (h.prompts.length > 1) return;
    const client = (h.manager as any).active.get("resume-session").client;
    client.lastPromptUndelivered = () => true;
    client.lastTurnError = () => h.prompts.length === 1 ? "model_capacity_exceeded" : null;
    return "refusal";
  });
  try {
    h.manager.prompt("resume-session", "original task");
    for (let i = 0; i < 200 && h.prompts.length < 2; i++) await shortDelay();
    assert.deepEqual(h.prompts, ["original task", "original task"]);
    assert.equal(h.store.readEvents("resume-session").filter((event) => event.payload.kind === "user_message").length, 1);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("a thrown capacity error continues history and emits a structured settlement log", async () => {
  let attempts = 0;
  const h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    if (++attempts === 1) throw new Error("overloaded_error");
  });
  try {
    h.manager.prompt("resume-session", "original task");
    for (let i = 0; i < 200 && !h.logs.some((line) => line.includes('"event":"provider_capacity_retry_settled"')); i++) await shortDelay();
    assert.deepEqual(h.prompts, ["original task", PROVIDER_RETRY_CONTINUATION]);
    const log = h.logs.find((line) => line.includes('"event":"provider_capacity_retry_settled"'))!;
    assert.deepEqual(JSON.parse(log), { event: "provider_capacity_retry_settled", sessionId: "resume-session", entryPoint: "prompt", attempts: 1, stopReason: "end_turn" });
    assert.ok(h.logs.every((line) => !line.includes("original task")));
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

for (const diagnostic of ["invalid API key", "billing limit reached", "context window exceeded", "connection reset", "Tool server overloaded",
  "insufficient_quota: model is at capacity", "rate_limit_error: model overloaded",
  "authentication_error: provider overloaded"]) {
  test(`a terminal ${diagnostic} does not trigger capacity recovery`, async () => {
    let h!: ReturnType<typeof harness>;
    h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
      h.callbacks().onEvent({ kind: "error", message: diagnostic });
      return "refusal";
    });
    try {
      h.manager.prompt("resume-session", "original task");
      for (let i = 0; i < 100 && (!h.prompts.length || h.store.readMeta("resume-session")?.status !== "idle"); i++) await shortDelay();
      assert.deepEqual(h.prompts, ["original task"]);
      assert.ok(h.logs.every((line) => !line.includes('"event":"provider_capacity_retry"')));
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  });
}

for (const hold of [false, true]) test(`unaccepted capacity continuation ${hold ? "remains retryable after a hold" : "records exhaustion without staying pending"}`, async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code", agentId: "claude-code", command: "claude", agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "capacity-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-capacity",
    }],
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    if (!hold || h.prompts.length === 1) {
      h.callbacks().onEvent({ kind: "error", message: "overloaded_error" });
      return "refusal";
    }
    h.callbacks().onPromptAccepted?.();
    h.callbacks().onEvent({ kind: "agent_message", text: "Background result consumed." });
  }, undefined, false);
  try {
    h.manager.reconcileStore();
    for (let i = 0; i < 100 && !h.logs.some((line) => line.includes('"event":"provider_capacity_retry"')); i++) await shortDelay();
    assert.equal(h.prompts.length, 1);
    if (hold) h.manager.rearmGovernance("resume-session", {}, "control_plane");
    for (let i = 0; i < 1000 && (h.manager as any).active.get("resume-session")?.running; i++) await shortDelay();
    const meta = h.store.readMeta("resume-session")!;
    if (hold) {
      assert.equal(meta.backgroundJobs![0]!.continuationSubmittedAt, undefined);
      assert.equal(meta.backgroundJobs![0]!.continuationMissingResultAt, undefined);
      assert.equal(meta.backgroundJobs![0]!.continuationRetryExhaustedAt, undefined);
      h.manager.rearmGovernance("resume-session", {});
      await (h.manager as any).runBackgroundContinuation("resume-session");
      for (let i = 0; i < 100 && !h.store.readMeta("resume-session")?.backgroundJobs![0]!.assistantResultPersistedAt; i++) await shortDelay();
      assert.equal(h.prompts.length, 2);
      assert.ok(h.store.readMeta("resume-session")!.backgroundJobs![0]!.assistantResultPersistedAt);
    } else {
      assert.equal(h.prompts.length, 4);
      assert.equal(meta.backgroundJobs![0]!.continuationMissingResultAt, undefined);
      assert.ok(meta.backgroundJobs![0]!.continuationRetryExhaustedAt);
      assert.equal(meta.backgroundWorkState, undefined);
      assert.equal((h.manager as any).hasAuthoritativeBackgroundWork(meta), false,
        "exhausted audit state must not consume active-turn capacity");
      assert.equal((h.manager as any).activeTurnAdmitted.has("resume-session"), false,
        "the exhausted continuation releases its active-work permit");
      await (h.manager as any).runBackgroundContinuation("resume-session");
      await shortDelay();
      assert.equal(h.prompts.length, 4, "exhaustion cannot start a second automatic burst");
    }
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("capacity backoff re-proves worktree validity before another provider turn", async () => {
  let h!: ReturnType<typeof harness>;
  let checks = 0;
  h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    const entry = (h.manager as any).active.get("resume-session");
    entry.worktree = { path: h.root, branch: "selected-branch" };
    h.store.patchMeta("resume-session", { worktreePath: h.root });
    (h.manager as any).persistedWorktreeFailure = async () => { checks++; return { detail: "selected worktree was removed" }; };
    (h.manager as any).captureDiff = async () => null;
    h.callbacks().onEvent({ kind: "error", message: "overloaded_error" });
    return "refusal";
  });
  try {
    h.manager.prompt("resume-session", "original task");
    for (let i = 0; i < 200 && !checks; i++) await shortDelay();
    assert.equal(checks, 1);
    assert.deepEqual(h.prompts, ["original task"]);
    assert.ok(h.store.readEvents("resume-session").some((event) => event.payload.kind === "stderr" && /selected worktree needs recovery/.test(event.payload.text)));
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("a delivered async answer is never re-asked after an undelivered capacity continuation", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    const client = (h.manager as any).active.get("resume-session").client;
    client.lastPromptUndelivered = () => h.prompts.length !== 2;
    client.lastTurnError = () => h.prompts.length <= 2 ? "overloaded_error" : "invalid request";
    h.callbacks().onEvent({ kind: "error", message: client.lastTurnError() });
    return "refusal";
  });
  try {
    (h.manager as any).emitEvent("resume-session", {
      kind: "question_request", async: true, requestId: "capacity-answer",
      questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
    });
    const occurrence = h.store.readMeta("resume-session")!.pendingApproval!.recoveryId!;
    h.manager.answerRecoveredQuestion("resume-session", "capacity-answer", occurrence, { "0": "Patch" }, {
      commandId: "capacity-answer-command", queued: () => {}, started: () => {}, completed: () => {},
      failed: () => {}, uncertain: () => {},
    });
    for (let i = 0; i < 500 && h.prompts.length < 3; i++) await shortDelay();
    assert.equal(h.prompts.length, 3);
    assert.equal(h.prompts[0], h.prompts[1], "only the first known-undelivered answer is replayed");
    assert.equal(h.prompts[2], PROVIDER_RETRY_CONTINUATION);
    assert.equal(h.store.readEvents("resume-session").filter((event) => event.payload.kind === "question_request").length, 1);
    assert.equal(h.store.readMeta("resume-session")!.pendingApproval, null);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("a thrown capacity error remains visible when an interrupt prevents retry", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    assert.equal(h.manager.interruptTurn("resume-session"), "applied");
    throw new Error("overloaded_error");
  });
  try {
    h.manager.prompt("resume-session", "original task");
    for (let i = 0; i < 100 && !h.store.readEvents("resume-session").some((event) => event.payload.kind === "turn_interrupted"); i++) await shortDelay();
    assert.deepEqual(h.prompts, ["original task"]);
    assert.ok(h.store.readEvents("resume-session").some((event) => event.payload.kind === "turn_interrupted"));
    assert.ok(h.store.readEvents("resume-session").some((event) => event.payload.kind === "stderr" && /model capacity is temporarily unavailable/.test(event.payload.text)));
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

test("an unaccepted background capacity retry carries its complete results before delivery is recorded", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({
    driver: "claude-code", agentId: "claude-code", command: "claude", agentSessionId: "claude-session",
    backgroundWorkState: "continuation_pending",
    backgroundJobs: [{
      id: "capacity-results-job", parentTurnId: "turn-a", runnerId: "runner", workspaceId: "workspace",
      context: { kind: "native" }, launchType: "agent", registeredAt: 1,
      terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
      continuationQueuedAt: 3, continuationId: "bgcont-capacity-results",
    }],
  }, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
    if (h.prompts.length === 1) {
      h.callbacks().onEvent({ kind: "error", message: "overloaded_error" });
      return "refusal";
    }
    h.callbacks().onPromptAccepted?.();
    h.callbacks().onEvent({ kind: "agent_message", text: "The complete job results were consumed." });
  }, undefined, false);
  try {
    h.manager.reconcileStore();
    for (let i = 0; i < 200 && !h.store.readMeta("resume-session")?.backgroundJobs![0]!.assistantResultPersistedAt; i++) await shortDelay();
    assert.equal(h.prompts.length, 2);
    assert.equal(h.prompts[0], h.prompts[1], "the provider never accepted the result-bearing first prompt");
    assert.match(h.prompts[1]!, /capacity-results-job/);
    assert.ok(h.store.readMeta("resume-session")!.backgroundJobs![0]!.assistantResultPersistedAt);
    assert.equal(h.store.readEvents("resume-session").filter((event) => event.payload.kind === "background_continuation_delivered").length, 1);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});

for (const category of ["capacity", "quota", "transport", null] as const) {
  test(`runner capacity retry prefers the exact ${category ?? "legacy"} category`, async () => {
    let h!: ReturnType<typeof harness>;
    let attempts = 0;
    h = harness({}, Promise.resolve(), Promise.resolve(), () => {}, undefined, undefined, 4, () => {
      const driver = (h.manager as any).active.get("resume-session").client;
      driver.lastTurnFailureCategory = () => attempts <= 1 ? category : null;
      if (++attempts === 1) {
        h.callbacks().onEvent({ kind: "error", message: category === "capacity" ? "wording changed" : "overloaded_error" });
        return "refusal";
      }
    });
    try {
      h.manager.prompt("resume-session", "task");
      const expected = category === "capacity" || category == null ? 2 : 1;
      for (let index = 0; index < 300 && (h.prompts.length < expected || (h.manager as any).active.get("resume-session")?.running); index++) await shortDelay();
      assert.equal(h.prompts.length, expected);
      if (expected === 2) assert.match(h.prompts[1]!, /Continue the interrupted task/);
    } finally { h.manager.shutdownAll(); h.cleanup(); }
  });
}

test("a persisted Codex exec session never relaunches and says why (#3259)", async () => {
  const h = harness({ driver: "codex", agentId: "codex-exec", args: ["exec"] });
  const failures: Array<[string, string | undefined]> = [];
  const durable: DurableCommandLifecycle = {
    commandId: "retired-exec-command",
    queued: () => {}, started: () => {}, completed: () => {}, uncertain: () => {},
    failed: (error, code) => failures.push([error, code]),
  };
  try {
    h.manager.prompt("resume-session", "keep going", [], undefined, undefined, durable);
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(failures, [[CODEX_EXEC_RETIRED_REASON, "INVALID_COMMAND"]]);
    assert.equal(h.launches.length, 0, "no driver is constructed for the retired exec driver");
    assert.equal(h.store.readMeta("resume-session")!.status, "failed");
    assert.ok(h.sent.some((message) => JSON.stringify(message).includes(CODEX_EXEC_RETIRED_REASON)),
      "the reason reaches the control plane as a session event");
  } finally {
    h.manager.shutdownAll();
    h.cleanup();
  }
});

test("a Prompt Suggestions value is kept across launches, false included, and a save made while a start waits wins (#5536)", async () => {
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null });
  const spec = { ...launchSpec(h.root), driver: "acp" as const, agentId: "qwen-code", command: "qwen" };
  const value = () => h.store.readMeta("resume-session")!.promptSuggestions;
  try {
    assert.equal(await h.manager.start(spec), true);
    assert.equal(value(), undefined, "a control plane that never sent one leaves it absent");
    assert.equal(await h.manager.start({ ...spec, promptSuggestions: true }), true);
    assert.equal(value(), true);
    assert.equal(await h.manager.start({ ...spec, promptSuggestions: false }), true);
    assert.equal(value(), false);
    assert.equal(await h.manager.start(spec), true);
    assert.equal(value(), false, "a launch without a value keeps the stored one");
  } finally { h.manager.shutdownAll(); h.cleanup(); }

  // The stored value may already equal the save: the command's older value must still not win.
  for (const [saved, before] of [[false, true], [true, false], [false, false], [true, true]] as const) {
    const waiting = harness({ promptSuggestions: before });
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const started = new Promise<void>((resolve) => { reached = resolve; });
    const internals = waiting.manager as unknown as {
      hasCheckpointRefCleanupForSession(sessionId: string): boolean;
      awaitCheckpointRefCleanupForSession(sessionId: string): Promise<void>;
    };
    let held = true;
    internals.hasCheckpointRefCleanupForSession = () => held;
    internals.awaitCheckpointRefCleanupForSession = async () => { reached(); await cleanup; held = false; };
    try {
      const start = waiting.manager.start({ ...launchSpec(waiting.root), promptSuggestions: !saved });
      await started;
      waiting.manager.applySyncedPreferences("resume-session", { promptSuggestions: saved });
      release();
      assert.equal(await start, true);
      assert.equal(waiting.store.readMeta("resume-session")!.promptSuggestions, saved, `the save of ${saved} over ${before} is newer than the command`);
      assert.equal(waiting.callbacks().promptSuggestionsEnabled!(), saved);
      assert.equal(await waiting.manager.start({ ...launchSpec(waiting.root), promptSuggestions: !saved }), true);
      assert.equal(waiting.store.readMeta("resume-session")!.promptSuggestions, !saved, "a later command is newer than that save");
    } finally { waiting.manager.shutdownAll(); waiting.cleanup(); }
  }
});

test("a Prompt Suggestions save that arrives before a new session is stored wins over its start (#5536)", async () => {
  const h = harness({ driver: "acp", agentId: "qwen-code", agentSessionId: null });
  const internals = h.manager as unknown as { runWorktreeOperation(id: string, run: () => Promise<unknown>): Promise<unknown> };
  const operate = internals.runWorktreeOperation.bind(h.manager);
  let saved = false;
  internals.runWorktreeOperation = async (id, run) => {
    if (id === "brand-new" && !saved) {
      saved = true;
      assert.equal(h.store.readMeta(id), null, "nothing is stored yet");
      h.manager.applySyncedPreferences(id, { promptSuggestions: false });
    }
    return operate(id, run);
  };
  try {
    assert.equal(await h.manager.start({ ...launchSpec(h.root), sessionId: "brand-new", driver: "acp", agentId: "qwen-code",
      command: "qwen", promptSuggestions: true }), true);
    assert.equal(saved, true);
    assert.equal(h.store.readMeta("brand-new")!.promptSuggestions, false);
  } finally { h.manager.shutdownAll(); h.cleanup(); }
});
