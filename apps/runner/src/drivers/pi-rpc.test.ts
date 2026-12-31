import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { SessionEventPayload } from "@wollipog/protocol";
import {
  MANAGED_WORKTREE_BRANCH_SWITCH_REFUSAL,
  MANAGED_WORKTREE_UNINSPECTABLE_REFUSAL,
} from "../managed-worktree-protection.js";
import {
  PI_SECURITY_REQUEST_NONCE_ENV,
  PI_SECURITY_REQUEST_PREFIX,
  PI_SECURITY_REQUEST_TITLE,
  PI_SHELL_APPROVAL_ALLOW,
  PI_SUGGESTION_PREFIX,
  PI_SUGGESTION_STATUS_KEY,
  PI_SUGGESTION_TITLE,
} from "../pi-agent-control-extension.js";
import { parsePiTranscript } from "../external/parse.js";
import { PiRpcDriver } from "./pi-rpc.js";
import type { DriverCallbacks, DriverOptions } from "./driver.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));

function options(scenario = "normal", resumeId?: string): DriverOptions {
  return {
    command: process.execPath,
    args: [fixture],
    cwd: process.cwd(),
    env: { WOLLIPOG_FAKE_PI_SCENARIO: scenario },
    config: {},
    context: { kind: "native" },
    resumeId,
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: false,
      supportsConversationFork: true,
    },
  };
}

function callbacks(events: SessionEventPayload[], extra: Partial<DriverCallbacks> = {}): DriverCallbacks {
  return {
    onEvent: (event) => events.push(event),
    onStderr: () => {},
    onExit: () => {},
    ...extra,
  };
}

function securityRequest(nonce: string, id: string, payload: Record<string, unknown>) {
  return {
    type: "extension_ui_request",
    id,
    method: "confirm",
    title: PI_SECURITY_REQUEST_TITLE,
    message: `${PI_SECURITY_REQUEST_PREFIX}${nonce}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`,
  };
}

function shellRequest(nonce: string, id: string, input: string) {
  const request = securityRequest(nonce, id, {
    kind: "tool_call", toolCallId: id, toolName: "bash", input,
  });
  return {
    type: request.type, id, method: "input", title: `${request.title}\n${request.message}`,
  };
}

function trustRequest(nonce: string, id: string, cwd: string) {
  const encoded = Buffer.from(JSON.stringify({ kind: "project_trust", cwd })).toString("base64url");
  return {
    type: "extension_ui_request",
    id,
    method: "select",
    title: `${PI_SECURITY_REQUEST_TITLE}\n${PI_SECURITY_REQUEST_PREFIX}${nonce}.${encoded}`,
    options: ["Trust This Project", "Skip Project Resources"],
  };
}

test("Pi RPC normalizes one multi-stage run without duplicate or empty messages", async (t) => {
  const events: SessionEventPayload[] = [];
  let accepted = 0;
  let context: { contextTokensUsed?: number; contextWindow: number } | undefined;
  const driver = new PiRpcDriver(options(), callbacks(events, {
    onPromptAccepted: () => { accepted++; },
    onAcpUsage: (usage) => { context = usage; },
  }));
  t.after(() => driver.dispose());
  await driver.initialize();
  assert.equal(await driver.newSession(process.cwd()), "pi-session-1");
  const stop = await driver.prompt("hello", [{ mimeType: "image/png", data: "aGVsbG8=" }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stop, "end_turn");
  assert.equal(accepted, 1);
  assert.equal(driver.agentTurnId(), "pi-entry-1", "the durable Pi leaf becomes the fork checkpoint");
  assert.deepEqual(events.filter((event) => event.kind === "agent_message").map((event) => event.text), ["Hello from Pi"]);
  assert.deepEqual(events.filter((event) => event.kind === "agent_thought").map((event) => event.text), ["Reason\u2028carefully"]);
  assert.equal(events.filter((event) => event.kind === "agent_response_completed").length, 1);
  assert.equal(events.filter((event) => event.kind === "tool_call").length, 1);
  assert.equal(events.filter((event) => event.kind === "tool_call_update" && event.status === "completed").length, 1);
  assert.deepEqual(events.filter((event) => event.kind === "token_usage").map((event) => [event.inputTokens, event.outputTokens, event.costUsd]), [[12, 4, 0.02]]);
  assert.deepEqual(context, { contextTokensUsed: 16, contextWindow: 200000 });
});

test("Pi whole-message completion waits for a successful response; failed and cancelled turns stay quiet", async () => {
  for (const reason of ["end_turn", "refusal", "cancelled", "max_tokens"]) {
    const events: SessionEventPayload[] = [];
    const driver = new PiRpcDriver(options(), callbacks(events));
    const state = driver as any;
    state.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Investigating" }] });
    assert.equal(events.some((event) => event.kind === "agent_response_completed"), false);
    state.turnStop = reason;
    state.refreshSessionStats = async () => {};
    state.refreshCompletedTurnId = async () => {};
    await state.finishSettledTurn();
    assert.equal(events.filter((event) => event.kind === "agent_response_completed").length, reason === "end_turn" ? 1 : 0);
    driver.dispose();
  }
});

test("Pi RPC clones the latest completed leaf into the target worktree without replacing the source", async (t) => {
  const driver = new PiRpcDriver(options(), callbacks([]));
  t.after(() => driver.dispose());
  await driver.initialize();
  await driver.newSession(process.cwd());
  await driver.prompt("hello");
  const forkedSessionId = await driver.forkSession("pi-entry-1", process.cwd());
  assert.match(forkedSessionId, /^[0-9a-f-]{36}$/u);
  assert.equal(driver.agentSessionId(), "pi-session-1", "the source RPC process keeps its session");
  await assert.rejects(
    driver.forkSession("historical-entry", process.cwd()),
    /latest completed conversation checkpoint/,
  );
});

test("Pi RPC rejects a mismatched fork leaf without initialization and removes its target file", async (t) => {
  const sessionRoot = mkdtempSync(join(tmpdir(), "wollipog-pi-fork-"));
  const driver = new PiRpcDriver({
    ...options("fork-leaf-mismatch", "persisted-pi-session"),
    env: {
      WOLLIPOG_FAKE_PI_SCENARIO: "fork-leaf-mismatch",
      WOLLIPOG_FAKE_PI_SESSION_ROOT: sessionRoot,
    },
  }, callbacks([]));
  t.after(() => {
    driver.dispose();
    rmSync(sessionRoot, { recursive: true, force: true });
  });
  await assert.rejects(
    driver.forkSession("expected-leaf", process.cwd()),
    /did not preserve the requested completed checkpoint/,
  );
  assert.equal(existsSync(sessionRoot), true);
  assert.deepEqual(readdirSync(sessionRoot), [], "a failed provider-mode fork leaves no orphaned Pi transcript");
});

test("Pi RPC removes the child transcript when a fork helper ignores the requested session id", async (t) => {
  const sessionRoot = mkdtempSync(join(tmpdir(), "wollipog-pi-fork-id-"));
  const driver = new PiRpcDriver({
    ...options("fork-ignores-session-id", "persisted-pi-session"),
    env: {
      WOLLIPOG_FAKE_PI_SCENARIO: "fork-ignores-session-id",
      WOLLIPOG_FAKE_PI_SESSION_ROOT: sessionRoot,
    },
  }, callbacks([]));
  t.after(() => {
    driver.dispose();
    rmSync(sessionRoot, { recursive: true, force: true });
  });
  await assert.rejects(
    driver.forkSession("pi-entry-1", process.cwd()),
    /did not establish an independent fork session/,
  );
  assert.deepEqual(readdirSync(sessionRoot), [], "the helper's independently minted transcript is removed");
});

test("Pi RPC drains an oversized optional entry response without killing the live session", async (t) => {
  const exits: Array<number | null> = [];
  const driver = new PiRpcDriver(options("oversized-entries"), callbacks([], {
    onExit: (code) => exits.push(code),
  }));
  t.after(() => driver.dispose());
  await driver.initialize();
  await driver.newSession(process.cwd());
  assert.equal(await driver.prompt("large transcript"), "end_turn");
  assert.equal(driver.agentTurnId(), null, "an oversized advisory response omits the fork checkpoint");
  assert.deepEqual(exits, [], "the oversized optional response does not close the Pi transport");
  assert.equal(await driver.prompt("still alive"), "end_turn", "later turns continue on the same process");
  assert.equal(driver.agentSessionId(), "pi-session-1");
});

test("Pi RPC skips entry refresh for capability-disabled older versions", async (t) => {
  const stderr: string[] = [];
  const legacy = options("legacy-hanging-entries");
  legacy.capabilities = { ...legacy.capabilities!, supportsConversationFork: false };
  const driver = new PiRpcDriver(legacy, callbacks([], { onStderr: (text) => stderr.push(text) }));
  t.after(() => driver.dispose());
  await driver.initialize();
  await driver.newSession(process.cwd());
  const startedAt = Date.now();
  assert.equal(await driver.prompt("legacy prompt"), "end_turn");
  assert.ok(Date.now() - startedAt < 1_000, "an unsupported optional command never delays turn settlement");
  assert.equal(driver.agentTurnId(), null);
  assert.deepEqual(stderr, []);
});

test("Pi RPC tool-only stages do not emit empty assistant messages", async (t) => {
  const events: SessionEventPayload[] = [];
  const driver = new PiRpcDriver(options("tool-only"), callbacks(events));
  t.after(() => driver.dispose());
  await driver.initialize();
  await driver.newSession(process.cwd());
  assert.equal(await driver.prompt("use a tool"), "end_turn");
  assert.equal(events.some((event) => event.kind === "agent_message"), false);
  assert.equal(events.some((event) => event.kind === "agent_response_completed"), false);
  assert.deepEqual(statedTool(events, "tool-only"), { title: "true", toolKind: "execute", status: "completed" });
});

type ToolArgs = Record<string, unknown>;

/** The call as a client shows it after replaying these events: a later title or kind replaces an
 * earlier one, and an event without one keeps it (apps/web/src/timeline.ts). */
function statedTool(events: SessionEventPayload[], id: string) {
  let stated: { title?: string; toolKind?: string; status?: string } = {};
  for (const event of events) {
    if ((event.kind !== "tool_call" && event.kind !== "tool_call_update") || event.toolCallId !== id) continue;
    stated = {
      title: event.title || stated.title,
      toolKind: (event.kind === "tool_call" ? event.toolKind : undefined) ?? stated.toolKind,
      status: event.status,
    };
  }
  return stated;
}

const callStart = (id: string, toolName?: string) =>
  ({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id, toolName } });
const executionStart = (id: string, toolName?: string, args?: ToolArgs) =>
  ({ type: "tool_execution_start", toolCallId: id, toolName, args });
const executionEnd = (id: string) =>
  ({ type: "tool_execution_end", toolCallId: id, result: { content: [] }, isError: false });

function liveEvents(...records: object[]): SessionEventPayload[] {
  const events: SessionEventPayload[] = [];
  const driver = new PiRpcDriver(options(), callbacks(events));
  for (const record of records) (driver as any).onRpcEvent(record);
  driver.dispose();
  return events;
}

/** The same call as Pi's own transcript records it, read by the import parser. */
function importedTool(name: string, args: ToolArgs) {
  const call = parsePiTranscript([
    { type: "session", version: 1, id: "import", cwd: "/repo" },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call", name, arguments: args }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n")).find((event) => event.kind === "tool_call");
  assert.ok(call);
  return { title: call.title, toolKind: call.toolKind };
}

test("a live Pi tool call has the kind and title its import has, from both Pi event shapes (#3592)", () => {
  const calls: Array<[name: string, args: ToolArgs, title: string, kind: string | undefined]> = [
    ["bash", { command: "npm test" }, "npm test", "execute"],
    ["shell", { command: "ls -la" }, "ls -la", "execute"],
    ["read", { path: "/repo/src/a.ts" }, "read: /repo/src/a.ts", "read"],
    ["ls", { path: "/repo/src" }, "ls: /repo/src", "read"],
    ["edit", { path: "/repo/src/a.ts", edits: [] }, "edit: /repo/src/a.ts", "edit"],
    ["write", { file_path: "/repo/src/b.ts", content: "b" }, "write: /repo/src/b.ts", "edit"],
    ["grep", { pattern: "TODO" }, "grep: TODO", "search"],
    ["find", { pattern: "*.ts" }, "find: *.ts", "search"],
    ["fetch", { url: "https://example.com" }, "fetch", "fetch"],
    ["deploy_preview", { target: "staging" }, "deploy_preview", undefined],
    ["deploy_preview", {}, "deploy_preview", undefined],
  ];
  for (const [name, args, title, toolKind] of calls) {
    assert.deepEqual(importedTool(name, args), { title, toolKind }, `${name}: import`);

    const announced = liveEvents(callStart("call", name), executionStart("call", name, args), executionEnd("call"));
    assert.deepEqual(announced[0], { kind: "tool_call", toolCallId: "call", title: name, toolKind, status: "pending" },
      `${name}: the announcement has its kind before its arguments arrive`);
    assert.equal(announced.filter((event) => event.kind === "tool_call").length, 1, `${name}: stated once`);
    assert.deepEqual(statedTool(announced, "call"), { title, toolKind, status: "completed" }, `${name}: announced`);

    assert.deepEqual(liveEvents(executionStart("call", name, args)), [{
      kind: "tool_call", toolCallId: "call", title, toolKind, status: "in_progress", text: JSON.stringify(args),
    }], `${name}: execution only`);
  }
});

test("a live Pi title clips a long command exactly as its import does (#3592)", () => {
  const command = `printf ${"x".repeat(400)}`;
  const live = statedTool(liveEvents(callStart("call", "bash"), executionStart("call", "bash", { command })), "call");
  assert.equal(live.title, importedTool("bash", { command }).title);
  assert.ok(live.title!.length < command.length);
});

test("a Pi call keeps the best name, arguments and status seen so far, in any event order (#3592)", () => {
  type Step = { label: string; record: object; name?: true; args?: true; status?: string };
  const everyOrder = (tool: string, kind: string, args: Record<string, unknown>, title: (name: string) => string) => {
    const steps: Step[] = [
      { label: "announce", record: callStart("call") },
      { label: "announce named", record: callStart("call", tool), name: true },
      { label: "start", record: executionStart("call"), status: "in_progress" },
      { label: "start named", record: executionStart("call", tool), name: true, status: "in_progress" },
      { label: "start with args", record: executionStart("call", undefined, args), args: true, status: "in_progress" },
      { label: "start named with args", record: executionStart("call", tool, args), name: true, args: true, status: "in_progress" },
      { label: "end", record: executionEnd("call"), status: "completed" },
    ];
    const check = (sequence: Step[]) => {
      const named = sequence.some((step) => step.name);
      const name = named ? tool : "Pi Tool";
      assert.deepEqual(statedTool(liveEvents(...sequence.map((step) => step.record)), "call"), {
        title: sequence.some((step) => step.args) ? title(name) : name,
        toolKind: named ? kind : undefined,
        status: sequence.findLast((step) => step.status)?.status ?? "pending",
      }, `${JSON.stringify(args)}: ${sequence.map((step) => step.label).join(" → ")}`);
    };
    const extend = (sequence: Step[]) => {
      if (sequence.length) check(sequence);
      if (sequence.length === 4) return;
      for (const step of steps) {
        // An end is only ever sent for a call that started.
        if (step.label !== "end" || sequence.some((seen) => seen.status)) extend([...sequence, step]);
      }
    };
    extend([]);
  };
  const args = { path: "/repo/src/a.ts" };
  everyOrder("read", "read", args, (name) => `${name}: /repo/src/a.ts`);
  everyOrder("bash", "execute", { command: "npm test" }, () => "npm test");
  // A command that reads like the title of a call with no name or arguments is still a command.
  everyOrder("bash", "execute", { command: "Pi Tool" }, () => "Pi Tool");

  assert.equal(liveEvents(executionStart("call", "read", args), callStart("call", "read")).length, 1,
    "a late announcement that adds nothing is not logged");
});

test("Pi RPC correlates extension dialogs to durable Wollipog questions", async (t) => {
  const events: SessionEventPayload[] = [];
  let questionReady!: () => void;
  const question = new Promise<void>((resolve) => { questionReady = resolve; });
  const driver = new PiRpcDriver(options("dialog"), callbacks(events, {
    onEvent: (event) => {
      events.push(event);
      if (event.kind === "question_request") questionReady();
    },
  }));
  t.after(() => driver.dispose());
  await driver.initialize();
  await driver.newSession(process.cwd());
  const turn = driver.prompt("ask me");
  await question;
  const request = events.find((event): event is Extract<SessionEventPayload, { kind: "question_request" }> => event.kind === "question_request")!;
  assert.deepEqual(request.questions[0]?.options, [{ label: "Stable" }, { label: "Beta" }]);
  assert.equal(driver.answerQuestion?.(request.requestId, { [request.questions[0]!.id]: "Stable" }, "submit"), true);
  assert.equal(await turn, "end_turn");
  assert.equal(events.some((event) => event.kind === "agent_message" && event.text === "Selected Stable"), true);
});

test("Pi RPC enforces live pre-execution permission modes before answering the extension", async () => {
  const events: SessionEventPayload[] = [];
  const sent: Record<string, unknown>[] = [];
  const nonce = "tool-policy-nonce";
  const driverOptions = options();
  driverOptions.env[PI_SECURITY_REQUEST_NONCE_ENV] = nonce;
  driverOptions.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE = "tool-policy-ready";
  driverOptions.config = { permissionMode: "default" };
  const driver = new PiRpcDriver(driverOptions, callbacks(events));
  (driver as any).peer = {
    send: (message: Record<string, unknown>) => { sent.push(message); return true; },
    dispose: () => {},
  };
  (driver as any).onRpcEvent(securityRequest(nonce, "tool-1", {
    kind: "tool_call",
    toolCallId: "provider-tool-1",
    toolName: "bash",
    input: JSON.stringify({ command: "git status" }),
  }));
  const request = events.find((event): event is Extract<SessionEventPayload, { kind: "permission_request" }> =>
    event.kind === "permission_request")!;
  assert.equal(request.title, "bash requires approval.");
  assert.equal(request.ownerToolUseId, "provider-tool-1");
  assert.match(request.context?.input ?? "", /git status/);
  assert.equal(driver.resolvePermission("tool-1", "deny"), true);
  assert.deepEqual(sent.pop(), { type: "extension_ui_response", id: "tool-1", confirmed: false });

  (driver as any).onRpcEvent(securityRequest(nonce, "tool-long", {
    kind: "tool_call", toolCallId: "provider-tool-long", toolName: "bash", input: "x".repeat(20_000),
  }));
  const longRequest = events.find((event): event is Extract<SessionEventPayload, { kind: "permission_request" }> =>
    event.kind === "permission_request" && event.requestId === "tool-long")!;
  assert.equal(longRequest.context?.input?.length, 16_000);
  assert.match(longRequest.context?.input ?? "", /… \[truncated by Wollipog\]$/);
  assert.equal(driver.resolvePermission("tool-long", "deny"), true);

  await driver.setConfig({ permissionMode: "bypassPermissions" });
  (driver as any).onRpcEvent(securityRequest(nonce, "tool-2", {
    kind: "tool_call", toolCallId: "provider-tool-2", toolName: "write", input: "{}",
  }));
  assert.deepEqual(sent.pop(), { type: "extension_ui_response", id: "tool-2", confirmed: true });

  await driver.setConfig({ permissionMode: "dontAsk" });
  (driver as any).onRpcEvent(securityRequest(nonce, "tool-3", {
    kind: "tool_call", toolCallId: "provider-tool-3", toolName: "write", input: "{}",
  }));
  assert.deepEqual(sent.pop(), { type: "extension_ui_response", id: "tool-3", confirmed: false });

  await driver.setConfig({ permissionMode: "" });
  (driver as any).onRpcEvent(securityRequest(nonce, "tool-4", {
    kind: "tool_call", toolCallId: "provider-tool-4", toolName: "write", input: "{}",
  }));
  assert.equal(events.some((event) => event.kind === "permission_request" && event.requestId === "tool-4"), true);
  driver.dispose();
});

test("Pi RPC guards shell calls before both permission prompts and automatic decisions", async (t) => {
  const events: SessionEventPayload[] = [];
  const sent: Record<string, unknown>[] = [];
  const diagnostics: string[] = [];
  const nonce = "shell-policy-nonce";
  const opts = options();
  const worktreePath = mkdtempSync(join(tmpdir(), "pi-worktree-"));
  t.after(() => rmSync(worktreePath, { recursive: true, force: true }));
  opts.cwd = worktreePath;
  let pinnedBranch: string | undefined = "agent/pi";
  opts.managedWorktreeProtections = () => [{ worktreePath, repoPath: worktreePath, pinnedBranch }];
  opts.env[PI_SECURITY_REQUEST_NONCE_ENV] = nonce;
  opts.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE = "shell-policy-ready";
  const driver = new PiRpcDriver(opts, callbacks(events, { onStderr: (value) => diagnostics.push(value) }));
  (driver as any).peer = {
    send: (message: Record<string, unknown>) => { sent.push(message); return true; },
    dispose: () => {},
  };
  t.after(() => driver.dispose());
  const call = (id: string, input: string) => (driver as any).onRpcEvent(shellRequest(nonce, id, input));
  const requests = () => events.filter((event) => event.kind === "permission_request" || event.kind === "question_request");
  const switchCommand = JSON.stringify({ command: "git switch other" });

  for (const permissionMode of [undefined, "default", "bypassPermissions", "dontAsk", "orchestrator"] as const) {
    await driver.setConfig({ permissionMode });
    const id = `branch-${permissionMode}`;
    call(id, switchCommand);
    assert.deepEqual(sent.shift(), { type: "extension_ui_response", id, value: MANAGED_WORKTREE_BRANCH_SWITCH_REFUSAL });
    assert.equal(diagnostics.at(-1), MANAGED_WORKTREE_BRANCH_SWITCH_REFUSAL);
    assert.equal(requests().length, 0, "the blocked shell call must never create an approval");
  }

  await driver.setConfig({ permissionMode: "bypassPermissions" });
  call("truncated", '{"command":"truncated');
  assert.deepEqual(sent.shift(), { type: "extension_ui_response", id: "truncated", value: MANAGED_WORKTREE_UNINSPECTABLE_REFUSAL });
  call("status-auto", JSON.stringify({ command: "git status" }));
  assert.deepEqual(sent.shift(), { type: "extension_ui_response", id: "status-auto", value: PI_SHELL_APPROVAL_ALLOW });

  await driver.setConfig({ permissionMode: "default" });
  call("status-prompt", JSON.stringify({ command: "git status" }));
  assert.equal(requests().at(-1)?.requestId, "status-prompt");
  assert.equal(sent.length, 0);
  assert.equal(driver.resolvePermission("status-prompt", "allow"), true);
  assert.deepEqual(sent.shift(), { type: "extension_ui_response", id: "status-prompt", value: PI_SHELL_APPROVAL_ALLOW });

  pinnedBranch = undefined;
  call("unpinned-prompt", switchCommand);
  assert.equal(requests().at(-1)?.requestId, "unpinned-prompt");
  assert.equal(sent.length, 0);
  assert.equal(driver.resolvePermission("unpinned-prompt", "deny"), true);
  assert.deepEqual(sent.shift(), { type: "extension_ui_response", id: "unpinned-prompt", cancelled: true });
  await driver.setConfig({ permissionMode: "bypassPermissions" });
  call("unpinned-auto", switchCommand);
  assert.deepEqual(sent.shift(), { type: "extension_ui_response", id: "unpinned-auto", value: PI_SHELL_APPROVAL_ALLOW });
});

test("Pi RPC accepts only the exact Agent Control readiness nonce and fails on extension errors", async () => {
  const extension = "/tmp/session.pi-agent-control.mjs";
  const driverOptions = options();
  driverOptions.args.push("--extension", extension);
  const driver = new PiRpcDriver(driverOptions, callbacks([]));
  let resolved = false;
  let rejected: Error | undefined;
  const timer = setTimeout(() => {}, 10_000);
  (driver as any).agentControlBridge = {
    nonce: "expected",
    promise: Promise.resolve(),
    resolve: () => { resolved = true; },
    reject: (error: Error) => { rejected = error; },
    timer,
  };
  (driver as any).onRpcEvent({ type: "extension_ui_request", method: "setStatus",
    statusKey: "wollipog-agent-control", statusText: "wrong" });
  assert.equal(resolved, false);
  (driver as any).onRpcEvent({ type: "extension_ui_request", method: "setStatus",
    statusKey: "wollipog-agent-control", statusText: "expected" });
  assert.equal(resolved, true);

  const secondTimer = setTimeout(() => {}, 10_000);
  (driver as any).agentControlBridge = {
    nonce: "another", promise: Promise.resolve(), resolve: () => {},
    reject: (error: Error) => { rejected = error; }, timer: secondTimer,
  };
  (driver as any).onRpcEvent({ type: "extension_error", extensionPath: "/home/user/broken.mjs",
    error: "secret provider detail" });
  assert.equal(rejected, undefined, "an unrelated user extension cannot fail Agent Control readiness");
  (driver as any).onRpcEvent({ type: "extension_error", extensionPath: extension,
    error: "secret provider detail" });
  assert.match(rejected?.message ?? "", /failed during startup/);
  assert.doesNotMatch(rejected?.message ?? "", /secret provider detail/);
});

test("Pi RPC initialization waits for the exact Agent Control extension readiness event", async (t) => {
  const ready = options("verified-launch");
  ready.env = {
    ...ready.env,
    WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE: "expected-ready-nonce",
    [PI_SECURITY_REQUEST_NONCE_ENV]: "expected-security-nonce",
  };
  const driver = new PiRpcDriver(ready, callbacks([]));
  t.after(() => driver.dispose());
  await driver.initialize();
  assert.equal(await driver.newSession(process.cwd()), "pi-session-1");
});

test("Pi RPC keeps project resources disabled unless both bridge nonces are present", async (t) => {
  const incomplete = options();
  incomplete.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE = "ready-without-security-bridge";
  const driver = new PiRpcDriver(incomplete, callbacks([]));
  t.after(() => driver.dispose());
  await driver.initialize();
  assert.equal(await driver.newSession(process.cwd()), "pi-session-1");
});

test("Pi RPC refuses safe permission modes when the Agent Control bridge is incomplete", async () => {
  for (const permissionMode of ["default", "dontAsk", ""] as const) {
    const incomplete = options();
    incomplete.config = { permissionMode };
    incomplete.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE = "ready-without-security-bridge";
    const driver = new PiRpcDriver(incomplete, callbacks([]));
    await assert.rejects(driver.initialize(), /requires the verified Agent Control bridge/);
    driver.dispose();
  }
  for (const permissionMode of [undefined, "bypassPermissions", "orchestrator"] as const) {
    const permitted = options(permissionMode === "orchestrator" ? "orchestrator-launch" : "normal");
    permitted.config = permissionMode === undefined ? {} : { permissionMode };
    const driver = new PiRpcDriver(permitted, callbacks([]));
    await driver.initialize();
    driver.dispose();
  }

  const legacy = new PiRpcDriver(options(), callbacks([]));
  await legacy.initialize();
  for (const permissionMode of ["default", "dontAsk", ""] as const) {
    await assert.rejects(
      legacy.setConfig({ permissionMode }),
      /requires the verified Agent Control bridge/,
      `a live switch to ${JSON.stringify(permissionMode)} must not claim protections the process lacks`,
    );
  }
  await legacy.setConfig({ permissionMode: "bypassPermissions" });
  legacy.dispose();
});

test("Pi RPC cannot launch a pinned managed worktree without the pre-execution bridge", async (t) => {
  const opts = options();
  opts.config = { permissionMode: "bypassPermissions" };
  opts.managedWorktreeProtections = () => [{ worktreePath: opts.cwd, repoPath: opts.cwd, pinnedBranch: "agent/pi" }];
  const driver = new PiRpcDriver(opts, callbacks([]));
  t.after(() => driver.dispose());
  await assert.rejects(driver.initialize(), /requires the verified Agent Control bridge to protect a pinned managed worktree/);
  assert.equal(driver.pid, undefined);
});

test("Pi RPC ignores user extension errors but fails startup for its exact Agent Control extension", async (t) => {
  const extension = "/tmp/session.pi-agent-control.mjs";
  const userError = options("user-extension-error");
  userError.args.push("--extension", extension);
  userError.env = {
    ...userError.env,
    WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE: "ready-after-user-error",
    [PI_SECURITY_REQUEST_NONCE_ENV]: "security-after-user-error",
  };
  const accepted = new PiRpcDriver(userError, callbacks([]));
  t.after(() => accepted.dispose());
  await accepted.initialize();

  const bridgeError = options("agent-control-extension-error");
  bridgeError.args.push("--extension", extension);
  bridgeError.env = {
    ...bridgeError.env,
    WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE: "never-ready",
    [PI_SECURITY_REQUEST_NONCE_ENV]: "security-never-ready",
  };
  const rejected = new PiRpcDriver(bridgeError, callbacks([]));
  t.after(() => rejected.dispose());
  await assert.rejects(rejected.initialize(), /Agent Control extension failed during startup/);
});

test("Pi RPC caps pending extension dialogs and cancels excess requests", async (t) => {
  const events: SessionEventPayload[] = [];
  const sent: Record<string, unknown>[] = [];
  const driver = new PiRpcDriver(options(), callbacks(events));
  t.after(() => driver.dispose());
  await driver.initialize();
  (driver as any).peer = {
    send: (message: Record<string, unknown>) => {
      sent.push(message);
      return true;
    },
    dispose: () => {},
  };
  for (let index = 0; index <= 128; index += 1) {
    (driver as any).onExtensionUiRequest({
      type: "extension_ui_request",
      id: `dialog-${index}`,
      method: "select",
      title: "Choose",
      options: ["One"],
    });
  }
  assert.equal(events.filter((event) => event.kind === "question_request").length, 128);
  assert.deepEqual(sent, [{ type: "extension_ui_response", id: "dialog-128", cancelled: true }]);
});

test("Pi RPC receipts steering, cancels, and resumes the exact provider session", async (t) => {
  const events: SessionEventPayload[] = [];
  let acceptedReady!: () => void;
  const accepted = new Promise<void>((resolve) => { acceptedReady = resolve; });
  const driver = new PiRpcDriver(options("steer", "persisted-pi-session"), callbacks(events, {
    onPromptAccepted: acceptedReady,
  }));
  t.after(() => driver.dispose());
  await driver.initialize();
  assert.equal(await driver.newSession(process.cwd()), "persisted-pi-session");
  const turn = driver.prompt("start");
  await accepted;
  const deadlineAt = Date.now() + 2_000;
  const steered = await driver.steer({ submissionId: "steer-1", text: "change direction", deadlineAt });
  assert.equal(steered.outcome, "accepted");
  driver.cancel();
  assert.equal(await turn, "cancelled");
});

test("Pi RPC reports an acknowledged steer as uncertain when the run settled under it (#1433)", async (t) => {
  // The runner re-queues a definite stale_turn as an ordinary prompt. Once Pi has acknowledged
  // the steer it may already hold the text, so that re-queue would deliver the instruction twice.
  const driver = new PiRpcDriver(options(), callbacks([]));
  t.after(() => driver.dispose());
  const turn = new Promise((resolve) => { (driver as any).turnResolve = resolve; });
  (driver as any).promptBusy = true;
  (driver as any).turnId = "pi-turn-live";
  const requests: Record<string, unknown>[] = [];
  (driver as any).peer = {
    request: async (command: Record<string, unknown>) => {
      requests.push(command);
      // The run settles after Pi received the steer but before its acknowledgement is observed.
      (driver as any).settleTurn("end_turn");
      return { type: "response", command: "steer", success: true };
    },
    dispose: () => {},
  };

  const steered = await driver.steer({ submissionId: "steer-1", text: "change direction", deadlineAt: Date.now() + 2_000 });
  assert.equal(steered.outcome, "uncertain");
  assert.deepEqual(requests.map((command) => command.type), ["steer"]);
  assert.equal(await turn, "end_turn");

  // A steer that finds the run already settled never reaches Pi, so it stays a definite refusal.
  const late = await driver.steer({ submissionId: "steer-2", text: "too late", deadlineAt: Date.now() + 2_000 });
  assert.equal(late.outcome, "no_active_turn");
  assert.equal(requests.length, 1);
});

test("Pi RPC fails closed when the requested provider session does not exist", async (t) => {
  const driver = new PiRpcDriver(options("normal", "missing-pi-session"), callbacks([]));
  t.after(() => driver.dispose());
  await assert.rejects(driver.initialize());
});

test("Pi RPC reports process loss after a possibly accepted prompt", async (t) => {
  const events: SessionEventPayload[] = [];
  let exits = 0;
  const driver = new PiRpcDriver(options("uncertain"), callbacks(events, { onExit: () => { exits++; } }));
  t.after(() => driver.dispose());
  await driver.initialize();
  await driver.newSession(process.cwd());
  const result = await driver.prompt("possibly delivered").catch(() => "threw" as const);
  assert.ok(result === "refusal" || result === "threw");
  assert.ok(exits >= 1);
  assert.equal(driver.agentTurnId(), null);
});

test("an additive Pi Orchestrator keeps the ordinary approval path and never auto-confirms", async () => {
  // The Orchestrator ROLE is carried by SessionLaunchSpec.orchestrator and the agent-environment
  // marker; the literal permissionMode "orchestrator" is the coupled PRESET. Every permission
  // branch in this driver keys on the preset literal, so an additive Orchestrator — which carries
  // an ordinary mode — must be indistinguishable here from a normal session of that mode.
  //
  // This matters: the preset's blanket auto-confirm is safe only because the preset also excludes
  // bash/edit/write. The additive launch keeps those tools, so carrying the auto-confirm across
  // would be a real privilege escalation.
  for (const permissionMode of ["default", "acceptEdits", "on-request"] as const) {
    const events: SessionEventPayload[] = [];
    const sent: Record<string, unknown>[] = [];
    const nonce = `additive-nonce-${permissionMode}`;
    const driverOptions = options();
    driverOptions.env[PI_SECURITY_REQUEST_NONCE_ENV] = nonce;
    driverOptions.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE = `additive-ready-${permissionMode}`;
    // The agent environment marks the role; it must not change any approval decision.
    driverOptions.env.WOLLIPOG_PERMISSION_PRESET = "orchestrator";
    driverOptions.config = { permissionMode };
    const driver = new PiRpcDriver(driverOptions, callbacks(events));
    (driver as any).peer = {
      send: (message: Record<string, unknown>) => { sent.push(message); return true; },
      dispose: () => {},
    };
    (driver as any).onRpcEvent(securityRequest(nonce, `write-${permissionMode}`, {
      kind: "tool_call", toolCallId: "provider-write", toolName: "write",
      input: JSON.stringify({ path: "/repo/src/index.ts" }),
    }));
    // Never silently confirmed: either a human approval is raised, or the mode blocks it.
    assert.equal(
      sent.some((message) => message.confirmed === true), false,
      `an additive Pi Orchestrator in ${permissionMode} must not auto-confirm an implementation tool`,
    );
    if (permissionMode === "default") {
      const request = events.find((event): event is Extract<SessionEventPayload, { kind: "permission_request" }> =>
        event.kind === "permission_request")!;
      assert.equal(request.title, "write requires approval.");
      assert.equal(driver.resolvePermission(`write-${permissionMode}`, "deny"), true);
      assert.deepEqual(sent.pop(), {
        type: "extension_ui_response", id: `write-${permissionMode}`, confirmed: false,
      });
    } else {
      // Unsupported-for-Pi modes fail closed rather than falling back to the preset's confirm.
      assert.deepEqual(sent.pop(), {
        type: "extension_ui_response", id: `write-${permissionMode}`, confirmed: false,
      });
    }
    driver.dispose();
  }

  // The coupled preset does auto-confirm — and is safe only because it also excludes those tools.
  const presetSent: Record<string, unknown>[] = [];
  const presetNonce = "preset-nonce";
  const presetOptions = options("orchestrator-launch");
  presetOptions.env[PI_SECURITY_REQUEST_NONCE_ENV] = presetNonce;
  presetOptions.env.WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE = "preset-ready";
  presetOptions.config = { permissionMode: "orchestrator" };
  const presetDriver = new PiRpcDriver(presetOptions, callbacks([]));
  (presetDriver as any).peer = {
    send: (message: Record<string, unknown>) => { presetSent.push(message); return true; },
    dispose: () => {},
  };
  (presetDriver as any).onRpcEvent(securityRequest(presetNonce, "preset-write", {
    kind: "tool_call", toolCallId: "provider-write", toolName: "write", input: "{}",
  }));
  assert.deepEqual(presetSent.pop(), { type: "extension_ui_response", id: "preset-write", confirmed: true });
  presetDriver.dispose();
});

test("Pi custom select text is delivered and boolean custom text never becomes false (#1595)", () => {
  const events: SessionEventPayload[] = [];
  const sent: Record<string, unknown>[] = [];
  const driver = new PiRpcDriver(options(), callbacks(events));
  (driver as any).peer = { send: (message: Record<string, unknown>) => { sent.push(message); return true; }, dispose: () => {} };
  (driver as any).onRpcEvent({ type: "extension_ui_request", id: "custom-select", method: "select", title: "Pick", options: ["A"] });
  const question = events.at(-1)!;
  assert.equal(question.kind, "question_request");
  if (question.kind !== "question_request") return;
  assert.equal(driver.answerQuestion("custom-select", { [question.questions[0]!.id]: "My custom answer" }), true);
  assert.deepEqual(sent.pop(), { type: "extension_ui_response", id: "custom-select", value: "My custom answer" });
  (driver as any).onRpcEvent({ type: "extension_ui_request", id: "custom-confirm", method: "confirm", title: "Confirm" });
  assert.equal(driver.answerQuestion("custom-confirm", { "custom-confirm:value": "Maybe" }), false);
  assert.equal(driver.answerQuestion("custom-confirm", { "custom-confirm:value": "Yes" }), true);
  driver.dispose();
});

// Project trust on Pi 1.4.0: Pi resolves trust before RPC reads stdin, so the runner extension
// declines it and reports the decline; the driver asks and relaunches with --approve on Trust.

interface RecordedLaunch { args: string[]; requests: string[]; closed: boolean }

function recordLaunches(driver: PiRpcDriver): RecordedLaunch[] {
  const launches: RecordedLaunch[] = [];
  const realSpawn = (driver as any).spawn;
  (driver as any).spawn = (spawnOptions: { args: string[] }) => {
    const child = realSpawn(spawnOptions);
    const launch: RecordedLaunch = { args: [...spawnOptions.args], requests: [], closed: false };
    child.on("close", () => { launch.closed = true; });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk: unknown, ...rest: unknown[]) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) launch.requests.push(JSON.parse(line).type);
      return write(chunk, ...rest);
    };
    launches.push(launch);
    return child;
  };
  return launches;
}

function verifiedOptions(scenario: string, resumeId?: string): DriverOptions {
  const driverOptions = options(scenario, resumeId);
  driverOptions.env = {
    ...driverOptions.env,
    WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE: "trust-ready-nonce",
    [PI_SECURITY_REQUEST_NONCE_ENV]: "trust-security-nonce",
  };
  driverOptions.config = { permissionMode: "default", model: "openai/mini", effort: "off" };
  return driverOptions;
}

type PermissionRequest = Extract<SessionEventPayload, { kind: "permission_request" }>;

/** Initialize a verified session, answering the project-trust card with `answer`. */
function trustRun(
  t: { after(fn: () => void): void },
  driverOptions: DriverOptions,
  answer: string | null | "ignore",
) {
  const events: SessionEventPayload[] = [];
  const exits: Array<number | null> = [];
  let driver!: PiRpcDriver;
  driver = new PiRpcDriver(driverOptions, callbacks(events, {
    onEvent: (event) => {
      events.push(event);
      if (event.kind === "permission_request" && answer !== "ignore") {
        setImmediate(() => driver.resolvePermission(event.requestId, answer));
      }
    },
    onExit: (code) => exits.push(code),
  }));
  t.after(() => driver.dispose());
  const launches = recordLaunches(driver);
  const cards = () => events.filter((event): event is PermissionRequest => event.kind === "permission_request");
  const commands = async () => ((await (driver as any).peer.request({ type: "get_commands" })).data.commands as Array<{ name: string }>)
    .map((command) => command.name);
  return { driver, events, exits, launches, cards, commands };
}

async function untilCard(cards: () => PermissionRequest[]): Promise<void> {
  while (!cards().length) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("Pi RPC asks for project trust after a declined launch and relaunches the same session with --approve only on Trust", async (t) => {
  const run = trustRun(t, verifiedOptions("project-trust"), "trust");
  await run.driver.initialize();
  assert.equal(await run.driver.newSession(process.cwd()), "pi-session-1");
  const [card] = run.cards();
  assert.equal(run.cards().length, 1);
  assert.equal(card!.title, "Trust Pi Project Resources?");
  assert.deepEqual(card!.options, [
    { optionId: "trust", name: "Trust This Project", kind: "allow_always" },
    { optionId: "skip", name: "Skip Project Resources", kind: "reject_always" },
  ]);
  assert.deepEqual(card!.context, { toolName: "pi.project_trust", input: process.cwd() });

  assert.equal(run.launches.length, 2);
  const [declined, trusted] = run.launches;
  assert.equal(declined!.args.some((arg) => arg === "--approve" || arg === "--no-approve"), false,
    "the first launch lets Pi dispatch project_trust to the declining extension");
  assert.deepEqual(declined!.requests, ["get_state"],
    "the declined process does no turn or session-writing work before the decision");
  assert.equal(declined!.closed, true, "the declined process exited before the relaunch was used");
  assert.deepEqual(trusted!.args.slice(-3), ["--approve", "--session-id", "pi-session-1"],
    "a new session has no file yet, so the relaunch claims the same id");
  assert.deepEqual(trusted!.requests, ["get_state", "set_model", "set_thinking_level"]);
  assert.ok((await run.commands()).includes("project-review"), "trusted project resources load");
  assert.deepEqual(run.exits, [], "retiring the declined process is not a provider exit");
});

test("Pi RPC relaunches a resumed session by reopening it", async (t) => {
  const run = trustRun(t, verifiedOptions("project-trust", "persisted-pi-session"), "trust");
  await run.driver.initialize();
  assert.equal(await run.driver.newSession(process.cwd()), "persisted-pi-session");
  assert.equal(run.launches.length, 2);
  assert.deepEqual(run.launches[0]!.args.slice(-2), ["--session", "persisted-pi-session"]);
  assert.deepEqual(run.launches[1]!.args.slice(-3), ["--approve", "--session", "persisted-pi-session"]);
  assert.equal(run.launches[1]!.args.includes("--session-id"), false);
  assert.deepEqual(run.launches[0]!.requests, ["get_state"],
    "the declined process never selects a model or thinking level, which Pi records as entries");
});

test("Pi RPC keeps project resources skipped on Skip, a dismissal, or a Pi that never asked", async (t) => {
  for (const [scenario, answer] of [["project-trust", "skip"], ["project-trust", null], ["verified-launch", "trust"]] as const) {
    const run = trustRun(t, verifiedOptions(scenario), answer);
    await run.driver.initialize();
    assert.equal(await run.driver.newSession(process.cwd()), "pi-session-1");
    assert.equal(run.cards().length, scenario === "verified-launch" ? 0 : 1, `${scenario}/${answer}: card count`);
    assert.equal(run.launches.length, 1, `${scenario}/${answer}: no relaunch`);
    assert.equal(run.launches[0]!.args.includes("--approve"), false);
    assert.equal((await run.commands()).includes("project-review"), false, `${scenario}/${answer}: project resources stay skipped`);
    run.driver.dispose();
  }
});

test("Pi RPC never asks for or grants trust on a mismatched, stale, or replayed trust report", async (t) => {
  for (const scenario of ["project-trust-wrong-cwd", "project-trust-stale-nonce", "project-trust-replayed"]) {
    const run = trustRun(t, verifiedOptions(scenario), "trust");
    await run.driver.initialize();
    assert.equal(run.cards().length, 0, `${scenario}: no trust question`);
    assert.equal(run.launches.length, 1, `${scenario}: no --approve relaunch`);
    assert.equal((await run.commands()).includes("project-review"), false, `${scenario}: project resources stay skipped`);
    run.driver.dispose();
  }
});

test("Pi RPC fails startup visibly, never trusted, when the trusted relaunch fails", async (t) => {
  const run = trustRun(t, verifiedOptions("project-trust-relaunch-fails"), "trust");
  await assert.rejects(run.driver.initialize());
  assert.equal(run.launches.length, 2);
  assert.equal(run.launches[0]!.closed, true, "the declined process is gone");
  assert.equal((run.driver as any).peer, null, "no process serves the session");
});

test("Pi RPC fails startup when disposed or exited while the trust decision is pending", async (t) => {
  const run = trustRun(t, verifiedOptions("project-trust"), "ignore");
  const started = run.driver.initialize();
  await untilCard(run.cards);
  run.driver.dispose();
  await assert.rejects(started, /project-trust decision was pending/);
  assert.equal(run.launches.length, 1, "disposal never relaunches with --approve");
  assert.equal(run.events.some((event) => event.kind === "permission_resolved" &&
    event.requestId === run.cards()[0]!.requestId), true);

  const exited = trustRun(t, verifiedOptions("project-trust"), "ignore");
  const pending = exited.driver.initialize();
  await untilCard(exited.cards);
  (exited.driver as any).kill((exited.driver as any).child);
  await assert.rejects(pending, /project-trust decision was pending/);
  assert.equal(exited.launches.length, 1);
  assert.equal(exited.exits.length, 1, "an unexpected exit of the declined process is reported");
});

test("Pi RPC refuses the trusted relaunch until the declined process tree is proven gone", async (t) => {
  const { EventEmitter } = await import("node:events");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stuck = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const driver = new PiRpcDriver(options(), callbacks([]), undefined, (() => {}) as any);
  (driver as any).child = stuck;
  const retired = (driver as any).retireProcess();
  t.mock.timers.tick(10_000);
  await assert.rejects(retired, /did not exit before its trusted relaunch/);
  t.mock.timers.reset();

  const unproven = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, posixBoundary: { terminate: async () => false },
  });
  const killing = new PiRpcDriver(options(), callbacks([]), undefined,
    ((child: InstanceType<typeof EventEmitter>) => setImmediate(() => child.emit("close", null))) as any);
  (killing as any).child = unproven;
  await assert.rejects((killing as any).retireProcess(), /did not exit before its trusted relaunch/,
    "a surviving descendant (such as the Agent Control child) blocks the relaunch");
  driver.dispose();
  killing.dispose();
});

test("Pi RPC blocks an in-band project-trust select instead of turning it into a trust card", () => {
  const events: SessionEventPayload[] = [];
  const sent: Record<string, unknown>[] = [];
  const nonce = "project-trust-nonce";
  const driverOptions = options();
  driverOptions.env[PI_SECURITY_REQUEST_NONCE_ENV] = nonce;
  const driver = new PiRpcDriver(driverOptions, callbacks(events));
  (driver as any).peer = {
    send: (message: Record<string, unknown>) => { sent.push(message); return true; },
    dispose: () => {},
  };
  (driver as any).onRpcEvent(trustRequest(nonce, "trust-1", "/workspace/project"));
  assert.deepEqual(sent, [{ type: "extension_ui_response", id: "trust-1", cancelled: true }]);
  assert.equal(events.some((event) => event.kind === "permission_request" || event.kind === "question_request"), false);

  (driver as any).onRpcEvent({
    type: "extension_ui_request",
    id: "ordinary-1",
    method: "confirm",
    title: PI_SECURITY_REQUEST_TITLE,
    message: "ordinary extension text",
  });
  assert.equal(events.some((event) => event.kind === "question_request" && event.requestId === "ordinary-1"), true);
  driver.dispose();
});

test("an additive Pi Orchestrator takes the ordinary project-trust path and is not launched with --no-approve", async (t) => {
  // The preset always passes --no-approve and never asks, because it must never load
  // repository-controlled Pi code. The additive launch keeps the user's extensions, skills, and
  // context files, so it takes the ordinary path: ask, and relaunch with --approve on Trust.
  const additive = verifiedOptions("project-trust");
  additive.env.WOLLIPOG_PERMISSION_PRESET = "orchestrator";
  const run = trustRun(t, additive, "trust");
  await run.driver.initialize();
  assert.equal(run.cards().length, 1);
  assert.equal(run.launches[0]!.args.includes("--no-approve"), false,
    "an additive Pi Orchestrator with a verified bridge takes the ordinary project-trust path");
  assert.equal(run.launches[1]!.args.includes("--approve"), true);
});

// #1329: a signed link is a credential. This one is made up and nothing fetches it.
const SIGNED_LINK = "https://made-up-bucket.example/shot.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=made-up%2F20260102" +
  "&X-Amz-Date=20260102T110000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=made0up0secret";
const SIGNED_QUERY = /made0up0secret|made-up%2F|X-Amz-/u;

test("Pi tool calls are stored without a signed link's query, however its arguments are streamed (#1329)", () => {
  const args = { command: `curl "${SIGNED_LINK}"` };
  const json = JSON.stringify(args).replaceAll("&", "\\u0026");
  const delta = (id: string, text: string) =>
    ({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, id, delta: text } });
  const streamed = (events: SessionEventPayload[], id: string) => events
    .map((event) => event.kind === "tool_call_update" && event.toolCallId === id && event.status === "pending" ? event.text ?? "" : "").join("");
  for (const size of [1, 5, 40, json.length]) {
    const pieces: object[] = [];
    for (let at = 0; at < json.length; at += size) {
      // Another call's stream in between never continues this one's link.
      pieces.push(delta("call", json.slice(at, at + size)), delta("other", "ok "));
    }
    const events = liveEvents(callStart("call", "bash"), callStart("other", "bash"), ...pieces, executionStart("call", "bash", args),
      { type: "tool_execution_update", toolCallId: "call", partialResult: `see ${SIGNED_LINK.slice(0, 150)}` },
      { type: "tool_execution_end", toolCallId: "call", result: `${"x".repeat(15_900)} ${SIGNED_LINK}`, isError: false });
    assert.doesNotMatch(JSON.stringify(events), SIGNED_QUERY, `pieces of ${size}`);
    assert.match(streamed(events, "call"), /^\{"command":"curl \\"https:\/\/made-up-bucket\.example\/shot\.png\?\[redacted\]\\""\}$/u);
    assert.equal(streamed(events, "other"), "ok ".repeat(pieces.length / 2));
    assert.equal(statedTool(events, "call").title, 'curl "https://made-up-bucket.example/shot.png?[redacted]"');
  }
});

/* ---------------- Suggested follow-ups (#5540) ---------------- */

async function suggesting(t: { after(fn: () => void): void }, scenario: string) {
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const base = options(scenario);
  const driver = new PiRpcDriver({
    ...base,
    env: { ...base.env, WOLLIPOG_PI_AGENT_CONTROL_READY_NONCE: "ready", [PI_SECURITY_REQUEST_NONCE_ENV]: "security" },
  }, callbacks(events, { onStderr: (text) => stderr.push(text) }));
  t.after(() => driver.dispose());
  await driver.initialize();
  await driver.newSession(process.cwd());
  assert.equal(driver.canRequestPromptSuggestion(), false, "nothing to follow yet");
  assert.equal(await driver.prompt("hello"), "end_turn");
  return { driver, events, stderr };
}

test("Pi RPC accepts the extension's offer and returns its answer and usage, showing neither", async (t) => {
  const { driver, events, stderr } = await suggesting(t, "suggestion");
  assert.equal(driver.canRequestPromptSuggestion(), true);
  assert.equal(driver.promptSuggestionModel(), "anthropic/sonnet");
  const before = events.length;
  const answer = driver.requestPromptSuggestion({ prompt: "Suggest", signal: new AbortController().signal });
  assert.equal(driver.canRequestPromptSuggestion(), true, "false would cancel the request");
  assert.deepEqual(await answer, { text: "Asked: Suggest", usage: {
    inputTokens: 5, outputTokens: 2, cachedInputTokens: 100, cacheCreationInputTokens: 1, costUsd: 0.01, model: "sonnet" } });
  assert.deepEqual([events.slice(before), stderr], [[], []]);
  assert.equal(events.some((event) => event.kind === "question_request"), false, "the offer is no question");
  assert.equal(driver.canRequestPromptSuggestion(), false, "one offer, one request");
  assert.deepEqual(await driver.requestPromptSuggestion({ prompt: "Again", signal: new AbortController().signal }), { text: null });
});

test("Pi RPC cancels a suggestion without delaying the next turn, and still returns what it used", async (t) => {
  for (const when of ["before Pi started it", "while it runs"]) {
    const { driver } = await suggesting(t, "suggestion-held");
    const abort = new AbortController();
    const answer = driver.requestPromptSuggestion({ prompt: "Suggest", signal: abort.signal });
    // Two exchanges: Pi asks whether to send it, then says that it runs.
    if (when === "while it runs") for (const model of ["openai/mini", "openai/mini"]) await driver.setConfig({ model });
    abort.abort();
    assert.equal(driver.canRequestPromptSuggestion(), false);
    assert.equal(await driver.prompt("next"), "end_turn");
    assert.equal((await answer).text, null, when);
    assert.equal((await answer).usage?.inputTokens, when === "while it runs" ? 5 : undefined, "nothing was sent for one canceled earlier");
    assert.equal(driver.canRequestPromptSuggestion(), true, "the next turn has its own offer");
  }
  const { driver } = await suggesting(t, "suggestion-held-uncounted");
  const abort = new AbortController();
  const answer = driver.requestPromptSuggestion({ prompt: "Suggest", signal: abort.signal });
  abort.abort();
  assert.deepEqual(await answer, { text: null }, "no usage when Pi counted nothing");
});

test("Pi RPC drops an offer once another message is sent, and one it never got", async (t) => {
  const { driver } = await suggesting(t, "suggestion");
  const turn = driver.prompt("next");
  assert.equal(driver.canRequestPromptSuggestion(), false);
  await turn;
  driver.dispose();
  assert.equal(driver.canRequestPromptSuggestion(), false);
  const plain = await suggesting(t, "normal");
  assert.equal(plain.driver.canRequestPromptSuggestion(), false);
  assert.equal(plain.driver.promptSuggestionModel(), null);
});

test("Pi RPC fails a suggestion when Pi exits before it answers", async (t) => {
  const { driver } = await suggesting(t, "suggestion-exit");
  await assert.rejects(driver.requestPromptSuggestion({ prompt: "Suggest", signal: new AbortController().signal }), /stopped before it answered/);
});

test("Pi RPC reads only its own extension's suggestion messages", () => {
  const events: SessionEventPayload[] = [];
  const driver = new PiRpcDriver({ ...options(), env: { [PI_SECURITY_REQUEST_NONCE_ENV]: "security" } }, callbacks(events));
  const sent: unknown[] = [];
  const state = driver as any;
  state.peer = { send: (value: unknown) => { sent.push(value); return true; }, dispose: () => {} };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const dialog = (id: string, nonce: string, encoded: string) => state.onRpcEvent({ type: "extension_ui_request", id, method: "input",
    title: `${PI_SUGGESTION_TITLE}\n${PI_SUGGESTION_PREFIX}${nonce}.${encoded}` });
  dialog("forged", "other", encode({ offer: "a/b" }));
  assert.equal(driver.canRequestPromptSuggestion(), false);
  assert.deepEqual(events.map((event) => event.kind), ["question_request"], "another extension's dialog stays a question");
  for (const encoded of ["", "%%%", encode([]), encode({ running: "unknown" })]) dialog("bad", "security", encoded);
  assert.deepEqual([driver.canRequestPromptSuggestion(), events.length], [false, 1]);
  assert.deepEqual(sent, Array(4).fill({ type: "extension_ui_response", id: "bad", cancelled: true }));
  state.onRpcEvent({ type: "extension_ui_request", method: "setStatus", statusKey: PI_SUGGESTION_STATUS_KEY, statusText: `security.${encode({ id: "unknown", text: "x" })}` });
  state.peer = null;
  driver.dispose();
});
