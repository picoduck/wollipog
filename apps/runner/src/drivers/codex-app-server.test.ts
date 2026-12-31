import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import type { SessionConfig, SessionEventPayload } from "@wollipog/protocol";
import {
  approvalContext,
  approvalResponse,
  codexAppServerArgs,
  buildCodexTurnParams,
  CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS,
  CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS,
  CODEX_THREAD_FORK_REQUEST_TIMEOUT_MS,
  CodexAppServerDriver,
  CodexAppServerInitializationStalledError,
  CodexAppServerRequestStalledError,
  CodexAppServerResumeError,
  DEFAULT_MODE_QUESTION_FEATURE,
  diagnosticValue,
  parseReviewDecision,
  waitForWslProviderAttemptTeardown,
} from "./codex-app-server.js";
import type { DriverCallbacks, DriverOptions } from "./driver.js";
import type { StagedPromptImages } from "./prompt-images.js";
import { JsonRpcPeer } from "../jsonrpc.js";
import { parseCodexRolloutCompletedCommand } from "./codex-rollout-proof.js";
import { codexReviewWorkingDirectory } from "../review-sessions.js";
import { quote } from "shell-quote";
import type { AgentProcess } from "../spawn.js";

function fakeAgentProcess(): AgentProcess {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 12345,
  }) as unknown as AgentProcess;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("action arming accepts only current provider-owned MCP or literal CLI admission input", () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).threadId = "thread-arm";
  (h.driver as any).setSteeringTurn("turn-arm");
  const command = "gh pr merge https://github.com/o/r/pull/1 --squash --match-head-commit " + "a".repeat(40);
  const action = { kind: "pr_merge_enqueue", command };
  // The control plane's auditDigest binds the normalized action object, not command text.
  const digest = createHash("sha256").update(JSON.stringify(action)).digest("hex");
  const literal = `"$WOLLIPOG_CLI" decision consume workflow-arm --snapshot '{"category":"pr_merge"}' --action '${JSON.stringify(action)}' --json`;
  const refuse = () => h.driver.workflowActionAdmissionRefusal("workflow-arm", digest);
  const start = (item: any, turnId = "turn-arm", threadId = "thread-arm") =>
    notifications.get("item/started")!({ threadId, turnId, item: { id: "arm-item", ...item } });
  const finish = () => notifications.get("item/completed")!({ threadId: "thread-arm", turnId: "turn-arm", item: { id: "arm-item", type: "commandExecution", exitCode: 1 } });
  assert.match(refuse()!, /consume_workflow_decision MCP tool/);
  for (const script of [
    literal.replace(`'{"category":"pr_merge"}'`, '"$(cat snapshot.json)"'),
    literal.replace(`'{"category":"pr_merge"}'`, '"$snapshot"'),
    literal.replace(`'{"category":"pr_merge"}'`, '@snapshot.json'),
    `cat <<'EOF' | sh\n${literal}\nEOF`,
    `printf '%s' '${literal}' | sh`,
    `sh -c '${literal}'`,
  ]) {
    start({ type: "commandExecution", command: script });
    assert.match(refuse()!, /standalone literal/, script);
    finish();
  }
  for (const script of [literal, quote(["/bin/zsh", "-lc", literal]),
    literal.replace(` --action '${JSON.stringify(action)}'`, "")]) {
    start({ type: "commandExecution", command: script });
    assert.equal(refuse(), null, script);
    finish();
  }
  start({ type: "mcpToolCall", server: "wollipog", tool: "consume_workflow_decision", arguments: { occurrenceId: "workflow-arm", action } });
  assert.equal(refuse(), null);
  notifications.get("item/started")!({ threadId: "thread-arm", turnId: "turn-arm", item: {
    id: "other-command", type: "commandExecution", command: "npm run dev",
  } });
  assert.match(refuse()!, /ambiguous.*wait for the other tools to finish/);
  notifications.get("item/completed")!({ threadId: "thread-arm", turnId: "turn-arm", item: {
    id: "other-command", type: "commandExecution", exitCode: 0,
  } });
  assert.equal(refuse(), null, "completion of the concurrent tool permits retry in the same turn");
  assert.match(h.driver.workflowActionAdmissionRefusal("other", digest)!, /consume_workflow_decision/);
  assert.match(h.driver.workflowActionAdmissionRefusal("workflow-arm", "b".repeat(64))!, /consume_workflow_decision/);
  finish();
  start({ type: "commandExecution", command: literal }, "stale-turn");
  assert.ok(refuse(), "stale turn cannot supply admission input");
  start({ type: "commandExecution", command: literal }, "turn-arm", "other-thread");
  assert.ok(refuse(), "another thread cannot supply admission input");
  start({ type: "commandExecution", command: literal });
  (h.driver as any).setSteeringTurn(null);
  assert.ok(refuse(), "settled input cannot arm a later turn");
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`condition was not met within ${timeoutMs}ms`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function childItemId(threadId: string, itemId: string): string {
  return `codex-child:${JSON.stringify([threadId, itemId])}`;
}

const serviceTierCapabilities = {
  models: [{
    id: "gpt-tiered",
    default: true,
    serviceTiers: [{ id: "fast", name: "Fast" }, { id: "flex", name: "Flex" }],
  }],
  effortLevels: [],
  slashCommands: [],
  supportsImages: true,
  supportsApprovals: true,
};

/**
 * Unit tests for the app-server item -> SessionEventPayload mapping and the
 * approval decision wiring. No process spawn: we drive the private onItem mapper
 * and the resolvePermission/pendingApprovals path directly.
 */
function makeHarness(
  extra: Partial<DriverOptions> = {},
  imageStager?: (images: any[], context: any) => Promise<StagedPromptImages>,
) {
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  let authenticationFailures = 0;
  const subscriptionUsage: unknown[] = [];
  const serviceTiers: Array<string | null> = [];
  const poisonedHistory: unknown[] = [];
  const unclassifiedRejections: unknown[] = [];
  const cb: DriverCallbacks = {
    onEvent: (p) => events.push(p),
    onStderr: (line) => stderr.push(line),
    onExit: () => {},
    onAuthenticationFailure: () => { authenticationFailures += 1; },
    onProviderHistoryUnrecoverable: (detail) => poisonedHistory.push(detail),
    onUnclassifiedProviderRejection: (shape) => unclassifiedRejections.push(shape),
    onSubscriptionUsage: (update) => subscriptionUsage.push(update),
    onServiceTierResolved: (serviceTier) => serviceTiers.push(serviceTier),
  };
  const opts: DriverOptions = {
    command: "codex",
    args: [],
    cwd: "/tmp/work",
    env: {},
    config: {} as DriverOptions["config"],
    context: {} as DriverOptions["context"],
    ...extra,
  };
  const driver = imageStager
    ? new CodexAppServerDriver(opts, cb, imageStager)
    : new CodexAppServerDriver(opts, cb);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onItem = (item: unknown, completed: boolean) => (driver as any).onItem(item, completed);
  return { driver, events, stderr, subscriptionUsage, serviceTiers, onItem, poisonedHistory,
    unclassifiedRejections, authenticationFailures: () => authenticationFailures };
}

test("app-server launch enables Default-mode questions before the subcommand", () => {
  const base = ["/opt/codex.js", "-c", "model=default"];
  assert.deepEqual(codexAppServerArgs(base), [
    ...base,
    "--enable",
    DEFAULT_MODE_QUESTION_FEATURE,
    "app-server",
  ]);
  assert.deepEqual(codexAppServerArgs(base, false), [...base, "app-server"]);
  assert.deepEqual(base, ["/opt/codex.js", "-c", "model=default"], "configured arguments remain immutable");
});

const expectedInitializeParams = {
  clientInfo: { name: "wollipog", version: "0.4.0" },
  capabilities: { experimentalApi: true },
};

test("app-server initialization advertises the experimental API capability", async () => {
  const child = fakeAgentProcess();
  const initializeParams: unknown[] = [];
  const driver = new CodexAppServerDriver({
    command: "codex",
    args: [],
    cwd: "/tmp/work",
    env: {},
    config: {},
    context: { kind: "native" },
  }, {
    onEvent: () => {},
    onStderr: () => {},
    onExit: () => {},
  }, undefined, {
    spawn: () => {
      child.stdin.on("data", (chunk) => {
        const message = JSON.parse(String(chunk).trim()) as { id?: number; method?: string; params?: unknown };
        if (message.method !== "initialize") return;
        initializeParams.push(message.params);
        child.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: "codex-test" } }) + "\n");
      });
      return child;
    },
    kill: () => {},
  });

  try {
    await driver.initialize();
    assert.deepEqual(initializeParams, [expectedInitializeParams]);
  } finally {
    driver.dispose();
  }
});

test("an asynchronous app-server spawn error rejects initialization without waiting for close", async () => {
  const child = fakeAgentProcess();
  const stderr: string[] = [];
  const exits: Array<number | null> = [];
  const driver = new CodexAppServerDriver({
    command: "codex",
    args: [],
    cwd: "/missing/worktree",
    env: {},
    config: {},
    context: { kind: "native" },
  }, {
    onEvent: () => {},
    onStderr: (line) => stderr.push(line),
    onExit: (code) => exits.push(code),
  }, undefined, {
    spawn: () => child,
    kill: () => {},
  });

  const initializing = driver.initialize();
  setImmediate(() => child.emit("error", new Error("spawn codex ENOENT")));
  await assert.rejects(initializing, (error: unknown) => {
    assert.match(String((error as { message?: unknown }).message), /spawn codex ENOENT/);
    return true;
  });
  assert.deepEqual(stderr, ["spawn error: spawn codex ENOENT"]);
  assert.deepEqual(exits, [null]);
  assert.equal(driver.pid, undefined);
  driver.dispose();
});

test("a close after an app-server spawn error does not report a duplicate exit", async () => {
  const child = fakeAgentProcess();
  const stderr: string[] = [];
  const exits: Array<number | null> = [];
  const driver = new CodexAppServerDriver({
    command: "codex",
    args: [],
    cwd: "/tmp/work",
    env: {},
    config: {},
    context: { kind: "native" },
  }, {
    onEvent: () => {},
    onStderr: (line) => stderr.push(line),
    onExit: (code) => exits.push(code),
  }, undefined, {
    spawn: () => {
      child.stdin.on("data", (chunk) => {
        const message = JSON.parse(String(chunk).trim()) as { id?: number; method?: string };
        if (message.method === "initialize") {
          child.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: "codex-test" } }) + "\n");
        }
      });
      return child;
    },
    kill: () => {},
  });

  await driver.initialize();
  child.emit("error", new Error("spawn codex ENOENT"));
  child.emit("close", null);
  await nextTask();

  assert.deepEqual(stderr, ["spawn error: spawn codex ENOENT"]);
  assert.deepEqual(exits, [null]);
  assert.equal(driver.pid, undefined);
  driver.dispose();
});

test("unsupported Default-mode question feature retries the unchanged app-server launch", async () => {
  const launches: string[][] = [];
  const initializeParams: unknown[] = [];
  const stderr: string[] = [];
  const exits: Array<number | null> = [];
  const driver = new CodexAppServerDriver({
    command: "codex",
    args: ["--config", "model=default"],
    cwd: "/tmp/work",
    env: {},
    config: {},
    context: { kind: "native" },
  }, {
    onEvent: () => {},
    onStderr: (line) => stderr.push(line),
    onExit: (code) => exits.push(code),
  }, undefined, {
    spawn: (opts) => {
      launches.push([...opts.args]);
      const child = fakeAgentProcess();
      if (launches.length === 1) {
        setImmediate(() => {
          child.stderr.write("Error: Unknown feature flag: default_mode_request_user_input\n");
          child.emit("close", 1);
        });
      } else {
        child.stdin.on("data", (chunk) => {
          for (const line of String(chunk).trim().split(/\r?\n/)) {
            if (!line) continue;
            const message = JSON.parse(line) as { id?: number; method?: string; params?: unknown };
            if (message.method === "initialize") {
              initializeParams.push(message.params);
              child.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: "old-codex" } }) + "\n");
            }
          }
        });
      }
      return child;
    },
    kill: () => {},
  });

  try {
    await driver.initialize();
    assert.deepEqual(launches, [
      ["--config", "model=default", "--enable", DEFAULT_MODE_QUESTION_FEATURE, "app-server"],
      ["--config", "model=default", "app-server"],
    ]);
    assert.deepEqual(initializeParams, [expectedInitializeParams],
      "the compatibility fallback must retain the same protocol capabilities");
    assert.equal(stderr.length, 1);
    assert.match(stderr[0]!, /continuing without Default-mode structured questions/);
    assert.doesNotMatch(stderr[0]!, /Unknown feature flag/);
    assert.deepEqual(exits, [], "the rejected probe launch must not fail the managed session");
  } finally {
    driver.dispose();
  }
});

test("a late rejected-probe close cannot fail or tear down the healthy fallback", async () => {
  const children: AgentProcess[] = [];
  const exits: Array<number | null> = [];
  const killed: AgentProcess[] = [];
  const stderr: string[] = [];
  const driver = new CodexAppServerDriver({
    command: "codex",
    args: [],
    cwd: "/tmp/work",
    env: {},
    config: {},
    context: { kind: "native" },
  }, {
    onEvent: () => {},
    onStderr: (line) => stderr.push(line),
    onExit: (code) => exits.push(code),
  }, undefined, {
    spawn: () => {
      const child = fakeAgentProcess();
      children.push(child);
      child.stdin.on("data", (chunk) => {
        const message = JSON.parse(String(chunk).trim()) as { id?: number; method?: string };
        if (message.method !== "initialize") return;
        if (children.length === 1) {
          child.stderr.write("Error: Unknown feature flag: default_mode_request_user_input\n");
          child.stdin.emit("error", new Error("EPIPE"));
          return;
        }
        child.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: "old-codex" } }) + "\n");
        children[0]!.stderr.write("Usage: codex [OPTIONS]\n");
        children[0]!.emit("close", 1);
      });
      return child;
    },
    kill: (child) => killed.push(child),
  });

  try {
    await driver.initialize();
    assert.equal(children.length, 2);
    assert.deepEqual(killed, [children[0]]);
    assert.deepEqual(exits, []);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0]!, /continuing without Default-mode structured questions/);
    assert.doesNotMatch(stderr[0]!, /Usage:/);
    assert.equal(driver.pid, children[1]!.pid, "the fallback remains the managed child");
  } finally {
    driver.dispose();
  }
});

test("Direct WSL fallback waits for both provider and signalled relay teardown", async () => {
  const child = fakeAgentProcess();
  const relay = Object.assign(fakeAgentProcess(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
  let disposed = 0;
  let killed = 0;
  let settled = false;
  let finishReap!: (complete: boolean) => void;
  child.wslAgentControl = {
    input: relay.stdin,
    output: relay.stdout,
    relay: relay as unknown as NonNullable<AgentProcess["wslAgentControl"]>["relay"],
    dispose: () => { disposed += 1; },
  };
  const waiting = waitForWslProviderAttemptTeardown(child, () => {
    killed += 1;
    child.wslReapCompletion = new Promise<boolean>((resolve) => { finishReap = resolve; });
  }, 1_000)
    .then(() => { settled = true; });
  await nextTask();
  assert.equal(disposed, 1);
  assert.equal(killed, 1);
  assert.equal(settled, false);
  child.closeObserved = true;
  child.emit("close", 1);
  await nextTask();
  assert.equal(settled, false, "provider close alone cannot release the shared relay directory");
  relay.signalCode = "SIGTERM";
  relay.emit("close", null, "SIGTERM");
  await nextTask();
  assert.equal(settled, false, "fallback also waits for its exact in-distro process-group reap");
  finishReap(true);
  await waiting;
  assert.equal(settled, true, "signal-terminated relays count as closed after their close event");

  const unproven = fakeAgentProcess();
  unproven.closeObserved = true;
  unproven.wslReapCompletion = Promise.resolve(false);
  await assert.rejects(
    waitForWslProviderAttemptTeardown(unproven, () => assert.fail("closed provider must not be killed")),
    /process-group reap was not proven/,
  );
});

test("Direct WSL teardown does not wait for close after an asynchronous spawn failure", async () => {
  const child = fakeAgentProcess();
  Object.defineProperty(child, "pid", { value: undefined });

  await waitForWslProviderAttemptTeardown(
    child,
    () => assert.fail("a provider without a pid was never spawned and must not be killed"),
    1,
  );
});

test("app-server auth errors emit a secret-free auth signal", () => {
  const h = makeHarness();
  const raw = "unexpected status 401 Unauthorized: bearer token secret-value";
  (h.driver as any).emitDriverError(raw);
  assert.equal(h.authenticationFailures(), 1);
  assert.deepEqual(h.events, []);
});

test("an oversized historical tool call signals unrecoverable provider history", () => {
  const h = makeHarness();
  const raw = "Invalid 'input[675].arguments': string too long. Expected a string with maximum " +
    "length 1048576, but got a string with length 1426210 instead.";
  (h.driver as any).emitDriverError(raw);
  // The transcript records a constructed description, never the provider's own text.
  assert.equal(h.events.length, 1);
  assert.equal((h.events[0] as any).kind, "error");
  assert.match((h.events[0] as any).message, /rejected this conversation's stored history/);
  assert.doesNotMatch((h.events[0] as any).message, /Invalid 'input/);
  assert.deepEqual(h.poisonedHistory, [{
    reason: "oversized_tool_call", itemIndex: 675, field: "arguments", limit: 1048576, length: 1426210,
  }]);
});

test("a classified rejection never relays provider text that could carry content", () => {
  const h = makeHarness();
  // A future server version could append an excerpt or a thread id to the same rejection.
  (h.driver as any).emitDriverError(
    "Invalid 'input[1].arguments': {\"secret\":\"leaked-value\"}; string too long. " +
      "Expected a string with maximum length 1048576, but got a string with length 2000000 instead. " +
      "thread_id=thr_private",
  );
  assert.equal(h.poisonedHistory.length, 1);
  const message = (h.events[0] as any).message as string;
  assert.doesNotMatch(message, /leaked-value|secret|thr_private/);
});

test("an unrecognized indexed-item rejection is recorded without changing its handling", () => {
  const h = makeHarness();
  const raw = "Invalid 'input[3].content[0].image_url': unsupported value 'image/tiff'";
  (h.driver as any).emitDriverError(raw);
  // Handling is unchanged: the ordinary error still reaches the transcript verbatim, and nothing
  // is quarantined. Only the observation is new.
  assert.deepEqual(h.events, [{ kind: "error", message: raw }]);
  assert.deepEqual(h.poisonedHistory, []);
  assert.deepEqual(h.unclassifiedRejections, [
    { path: "input[N].content[N].image_url", phrases: ["unsupported value"] },
  ]);
});

test("a recognized poisoned-history rejection is quarantined and not also recorded as unclassified", () => {
  const h = makeHarness();
  (h.driver as any).emitDriverError(
    "Invalid 'input[675].arguments': string too long. Expected a string with maximum length " +
      "1048576, but got a string with length 1426210 instead.",
  );
  assert.equal(h.poisonedHistory.length, 1);
  assert.deepEqual(h.unclassifiedRejections, [], "one rejection is one piece of evidence, not two");
});

test("ordinary provider errors never signal unrecoverable provider history", () => {
  const h = makeHarness();
  for (const raw of [
    "400 Bad Request: unsupported model",
    "Invalid 'input[0].content': string too long. Expected a string with maximum length 1048576.",
    "context_length_exceeded",
  ]) (h.driver as any).emitDriverError(raw);
  assert.equal(h.events.length, 3);
  assert.deepEqual(h.poisonedHistory, []);
  // The oversized prompt does name an indexed request item, so its shape is recorded as evidence.
  // That is deliberate: the journal collects what the provider rejects about items in the request,
  // and a reader deciding whether to widen the classifier needs to see the recoverable shapes too —
  // `input[N].content` being too long is fixed by shortening the message, not by quarantining.
  assert.deepEqual(h.unclassifiedRejections, [
    { path: "input[N].content", phrases: ["string too long", "maximum length", "expected a string"] },
  ]);
});

test("Codex app-server accepts a final JSON-RPC response delivered after exit", async () => {
  const child = fakeAgentProcess();
  const writes: string[] = [];
  const exits: Array<number | null> = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const driver = new CodexAppServerDriver({
    command: "codex",
    args: [],
    cwd: "/tmp/work",
    env: {},
    config: {},
    context: { kind: "native" },
  }, {
    onEvent: () => {},
    onStderr: () => {},
    onExit: (code) => exits.push(code),
  }, undefined, {
    spawn: () => child,
    kill: () => {},
  });

  const initialized = driver.initialize();
  const request = JSON.parse(writes.join("").trim()) as { id: number };
  let settled = false;
  void initialized.then(() => { settled = true; }, () => { settled = true; });
  child.emit("exit", 0, null);
  await nextTask();
  assert.equal(settled, false, "exit must not dispose a response still buffered in stdout");
  assert.deepEqual(exits, []);
  child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }) + "\n");
  child.emit("close", 0, null);

  await initialized;
  assert.deepEqual(exits, [0]);
  driver.dispose();
});

function activateSteer(
  driver: CodexAppServerDriver,
  request: (method: string, params: any, deadlineAt?: number) => Promise<any>,
): void {
  (driver as any).threadId = "thread-steer";
  (driver as any).turnId = "provider-turn-steer";
  (driver as any).promptBusy = true;
  (driver as any).peer = { request, requestWithDeadline: request, notify: () => {} };
}

const futureDeadline = (): number => Date.now() + 10_000;

test("steer sends the exact fenced request, accepts the matching turn, and retains images until settlement", async () => {
  let cleaned = 0;
  const calls: Array<{ method: string; params: any; deadlineAt?: number }> = [];
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/private/steer.png"],
    inputs: [{ type: "localImage", path: "/tmp/private/steer.png" }],
    cleanup: async () => { cleaned++; },
  }));
  activateSteer(h.driver, async (method, params, deadlineAt) => {
    calls.push({ method, params, deadlineAt });
    return { turnId: "provider-turn-steer" };
  });

  const deadlineAt = futureDeadline();
  assert.deepEqual(await h.driver.steer!({
    submissionId: "submission-steer-1",
    text: "change direction",
    images: [{ mimeType: "image/png", data: "cHg=" }],
    deadlineAt,
  }), { outcome: "accepted", providerTurnId: "provider-turn-steer" });
  assert.deepEqual(calls, [{
    method: "turn/steer",
    params: {
      threadId: "thread-steer",
      input: [
        { type: "text", text: "change direction" },
        { type: "localImage", path: "/tmp/private/steer.png" },
      ],
      expectedTurnId: "provider-turn-steer",
      clientUserMessageId: "submission-steer-1",
    },
    deadlineAt,
  }]);
  assert.equal(cleaned, 0);
  await (h.driver as any).cleanupStagedImages();
  assert.equal(cleaned, 1);
});

test("image-only steer omits an empty text item and never starts a second turn", async () => {
  const methods: string[] = [];
  let params: any;
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/private/steer.png"],
    inputs: [{ type: "localImage", path: "/tmp/private/steer.png" }],
    cleanup: async () => {},
  }));
  activateSteer(h.driver, async (method, value) => {
    methods.push(method);
    params = value;
    return { turnId: "provider-turn-steer" };
  });
  assert.equal((await h.driver.steer!({
    submissionId: "submission-image-only",
    text: "",
    images: [{ mimeType: "image/png", data: "cHg=" }],
    deadlineAt: futureDeadline(),
  })).outcome, "accepted");
  assert.deepEqual(methods, ["turn/steer"]);
  assert.deepEqual(params.input, [{ type: "localImage", path: "/tmp/private/steer.png" }]);
});

test("steer rejects before staging when there is no active provider turn", async () => {
  let staged = 0;
  const h = makeHarness({}, async () => {
    staged++;
    return { paths: [], inputs: [], cleanup: async () => {} };
  });
  assert.deepEqual(await h.driver.steer!({ submissionId: "inactive", text: "hello", deadlineAt: futureDeadline() }), {
    outcome: "no_active_turn",
    reason: "Codex has no active provider turn to steer",
  });
  assert.equal(staged, 0);
});

test("turn completion during steer image staging closes admission, cleans, and never writes", async () => {
  let finishStage!: (staged: StagedPromptImages) => void;
  const staging = new Promise<StagedPromptImages>((resolve) => { finishStage = resolve; });
  let cleaned = 0;
  let requests = 0;
  const h = makeHarness({}, async () => staging);
  activateSteer(h.driver, async () => {
    requests++;
    return { turnId: "provider-turn-steer" };
  });
  (h.driver as any).turnResolve = () => {};

  const steering = h.driver.steer!({
    submissionId: "submission-completed-during-stage",
    text: "hello",
    images: [{ mimeType: "image/png", data: "cHg=" }],
    deadlineAt: futureDeadline(),
  });
  (h.driver as any).settleTurn("end_turn");
  finishStage({
    paths: ["/tmp/completed-during-stage.png"],
    inputs: [{ type: "localImage", path: "/tmp/completed-during-stage.png" }],
    cleanup: async () => { cleaned++; },
  });

  assert.deepEqual(await steering, {
    outcome: "no_active_turn",
    reason: "Codex provider turn closed before steering submission",
  });
  assert.equal(requests, 0);
  assert.equal(cleaned, 1);
  assert.equal((h.driver as any).stagedSteerImages.size, 0);
  assert.equal((h.driver as any).steerClientIds.size, 0);
});

test("turn replacement during steer image staging returns a typed stale-turn outcome", async () => {
  let finishStage!: (staged: StagedPromptImages) => void;
  const staged = new Promise<StagedPromptImages>((resolve) => { finishStage = resolve; });
  let requests = 0;
  const h = makeHarness({}, async () => staged);
  activateSteer(h.driver, async () => { requests++; return { turnId: "provider-turn-steer" }; });
  const steering = h.driver.steer!({
    submissionId: "changed-during-stage",
    text: "hello",
    images: [{ mimeType: "image/png", data: "YQ==" }],
    deadlineAt: futureDeadline(),
  });
  (h.driver as any).turnId = "replacement-turn";
  let cleaned = 0;
  finishStage({ paths: ["/tmp/stale.png"], inputs: [], cleanup: async () => { cleaned++; } });
  assert.deepEqual(await steering, {
    outcome: "stale_turn",
    reason: "Codex active turn changed before steering submission",
  });
  assert.equal(requests, 0);
  assert.equal(cleaned, 1);
});

test("steer uses the original submission deadline and cleans if it expires during staging", async () => {
  let cleaned = 0;
  let requests = 0;
  const h = makeHarness({}, async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { paths: ["/tmp/expired.png"], inputs: [], cleanup: async () => { cleaned++; } };
  });
  activateSteer(h.driver, async () => {
    requests++;
    return { turnId: "provider-turn-steer" };
  });
  const result = await h.driver.steer!({
    submissionId: "submission-expired",
    text: "hello",
    deadlineAt: Date.now() + 1,
  });
  assert.equal(result.outcome, "rejected");
  assert.equal(requests, 0);
  assert.equal(cleaned, 1);
});

test("definite steer rejection cleans immediately while transport loss and mismatched acknowledgement remain uncertain", async () => {
  for (const scenario of ["provider", "transport", "mismatch"] as const) {
    let cleaned = 0;
    const h = makeHarness({}, async () => ({
      paths: ["/tmp/steer.png"], inputs: [], cleanup: async () => { cleaned++; },
    }));
    activateSteer(h.driver, async () => {
      if (scenario === "provider") throw { code: -32001, message: "server busy" };
      if (scenario === "transport") throw { code: -32000, message: "connection closed", transportFailure: true };
      return { turnId: "unexpected-turn" };
    });
    const result = await h.driver.steer!({
      submissionId: `submission-${scenario}`,
      text: "hello",
      deadlineAt: futureDeadline(),
    });
    assert.equal(result.outcome, scenario === "provider" ? "rejected" : "uncertain");
    assert.equal(cleaned, scenario === "provider" ? 1 : 0);
    await (h.driver as any).cleanupStagedImages();
    assert.equal(cleaned, 1);
  }
});

test("steer deadline resolves uncertain and keeps images held", async () => {
  let cleaned = 0;
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/steer.png"], inputs: [], cleanup: async () => { cleaned++; },
  }));
  activateSteer(h.driver, async () => {
    throw { code: -32002, message: "request deadline exceeded", requestTimeout: true };
  });
  const result = await h.driver.steer!({
    submissionId: "submission-timeout",
    text: "hello",
    deadlineAt: futureDeadline(),
  });
  assert.equal(result.outcome, "uncertain");
  assert.equal(cleaned, 0);
  await (h.driver as any).cleanupStagedImages();
  assert.equal(cleaned, 1);
});

/** Arm a steer against a real JSON-RPC peer so its own pre-write and post-write rejections reach
 * the driver unmodified. `written` returns every frame the peer put on the wire. */
function activateSteerWithPeer(driver: CodexAppServerDriver): { peer: JsonRpcPeer; written: () => string } {
  const stdin = new PassThrough();
  const peer = new JsonRpcPeer(stdin, new PassThrough());
  (driver as any).threadId = "thread-steer";
  (driver as any).turnId = "provider-turn-steer";
  (driver as any).promptBusy = true;
  (driver as any).peer = peer;
  return { peer, written: () => String(stdin.read() ?? "") };
}

function countingStager(counter: { cleaned: number }) {
  return async () => ({ paths: ["/tmp/steer.png"], inputs: [], cleanup: async () => { counter.cleaned++; } });
}

const steerImage = [{ mimeType: "image/png", data: "YQ==" }];

test("steer on an already-closed peer is a definite refusal that writes nothing and releases the submission", async () => {
  const counter = { cleaned: 0 };
  const h = makeHarness({}, countingStager(counter));
  const { peer, written } = activateSteerWithPeer(h.driver);
  peer.dispose("process exited");
  const result = await h.driver.steer!({
    submissionId: "submission-closed",
    text: "hello",
    images: steerImage,
    deadlineAt: futureDeadline(),
  });
  assert.deepEqual(result, { outcome: "no_active_turn", reason: "Codex connection closed before steering submission" });
  assert.equal(written(), "", "nothing reached the provider");
  assert.equal(counter.cleaned, 1, "staged images are released immediately");
  assert.equal((h.driver as any).steerClientIds.size, 0);
  assert.equal((h.driver as any).stagedSteerImages.size, 0);
});

test("steer whose deadline elapses before the peer writes is a definite refusal that writes nothing", async (t) => {
  const counter = { cleaned: 0 };
  const h = makeHarness({}, countingStager(counter));
  const { peer, written } = activateSteerWithPeer(h.driver);
  const requestWithDeadline = peer.requestWithDeadline.bind(peer);
  // The driver's own deadline check passes; the clock then reaches the deadline before the peer
  // checks it, which is the window the peer's pre-write refusal covers.
  t.mock.method(peer, "requestWithDeadline", (method: string, params: unknown, deadlineAt: number) => {
    t.mock.method(Date, "now", () => deadlineAt);
    return requestWithDeadline(method, params, deadlineAt);
  });
  const result = await h.driver.steer!({
    submissionId: "submission-elapsed",
    text: "hello",
    images: steerImage,
    deadlineAt: futureDeadline(),
  });
  assert.deepEqual(result, {
    outcome: "rejected",
    reason: "Steering submission deadline expired before provider delivery",
  });
  assert.equal(written(), "", "nothing reached the provider");
  assert.equal(counter.cleaned, 1, "staged images are released immediately");
  assert.equal((h.driver as any).steerClientIds.size, 0);
  assert.equal((h.driver as any).stagedSteerImages.size, 0);
});

test("steer failures after the peer wrote the request stay uncertain and keep the submission held", async () => {
  for (const scenario of ["transport", "deadline"] as const) {
    const counter = { cleaned: 0 };
    const h = makeHarness({}, countingStager(counter));
    const { peer, written } = activateSteerWithPeer(h.driver);
    const submissionId = `submission-written-${scenario}`;
    const steering = h.driver.steer!({
      submissionId,
      text: "hello",
      images: steerImage,
      deadlineAt: scenario === "deadline" ? Date.now() + 200 : futureDeadline(),
    });
    await waitForCondition(() => written().includes('"method":"turn/steer"'));
    if (scenario === "transport") peer.dispose("process exited");
    const result = await steering;
    assert.equal(result.outcome, "uncertain", scenario);
    assert.equal(counter.cleaned, 0, "an uncertain steer keeps its images until turn cleanup");
    assert.equal((h.driver as any).steerClientIds.has(submissionId), true);
    await (h.driver as any).cleanupStagedImages();
    assert.equal(counter.cleaned, 1);
  }
});

test("steer suppresses Codex userMessage echoes by client id", () => {
  const h = makeHarness();
  (h.driver as any).steerClientIds.add("submission-echo");
  h.onItem({ type: "userMessage", id: "user-1", clientId: "submission-echo", text: "hello" }, false);
  h.onItem({ type: "userMessage", id: "user-1", clientId: "submission-echo", text: "hello" }, true);
  assert.deepEqual(h.events, []);
  assert.equal((h.driver as any).steerClientIds.has("submission-echo"), false);
});

test("multiple accepted steers keep independent image cleanup handles", async () => {
  const cleaned: string[] = [];
  let stage = 0;
  const h = makeHarness({}, async () => {
    const id = String(++stage);
    return { paths: [`/tmp/${id}.png`], inputs: [], cleanup: async () => { cleaned.push(id); } };
  });
  activateSteer(h.driver, async () => ({ turnId: "provider-turn-steer" }));
  assert.equal((await h.driver.steer!({ submissionId: "one", text: "one", deadlineAt: futureDeadline() })).outcome, "accepted");
  assert.equal((await h.driver.steer!({ submissionId: "two", text: "two", deadlineAt: futureDeadline() })).outcome, "accepted");
  assert.deepEqual(cleaned, []);
  await (h.driver as any).cleanupStagedImages();
  assert.deepEqual(cleaned, ["1", "2"]);
});

function providerHandlers(driver: CodexAppServerDriver) {
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  const notifications = new Map<string, (params: any) => void>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  return { requests, notifications };
}

function notificationHandlers(driver: CodexAppServerDriver): Map<string, (params: any) => void> {
  return providerHandlers(driver).notifications;
}

test("reattached child recovers its own model before a new turn without replaying usage", async () => {
  const h = makeHarness({ config: { model: "parent-model", serviceTier: "fast" } });
  const d = h.driver as any;
  d.threadId = "root";
  const notifications = notificationHandlers(h.driver);
  const requests: unknown[] = [];
  d.peer = { requestWithDeadline: async (method: string, params: unknown) => {
    requests.push({ method, params });
    return { thread: { id: "child", model: "child-model", status: { type: "idle" } } };
  } };
  const attach = { threadId: "root", item: {
    type: "collabAgentToolCall", id: "resume", tool: "resumeAgent", status: "completed",
    senderThreadId: "root", receiverThreadIds: ["child"],
    agentsStates: { child: { status: "running" } },
  } };
  notifications.get("item/completed")!(attach);
  await nextTask();
  notifications.get("turn/started")!({ threadId: "child", turn: { id: "new-turn" } });
  const report = { threadId: "child", turnId: "new-turn", tokenUsage: {
    last: { inputTokens: 100, outputTokens: 5 }, total: { inputTokens: 100, outputTokens: 5 },
  } };
  notifications.get("thread/tokenUsage/updated")!(report);
  notifications.get("turn/started")!({ threadId: "child", turn: { id: "new-turn" } });
  notifications.get("thread/tokenUsage/updated")!(report);
  const usage = h.events.filter((event) => event.kind === "token_usage");
  assert.equal(usage.length, 1);
  assert.equal(usage[0]?.model, "child-model");
  assert.deepEqual(usage[0]?.pricingContext, { requestInputTokens: 100, serviceTier: "fast" });
  assert.deepEqual(requests, [{ method: "thread/read", params: { threadId: "child", includeTurns: false } }]);
  assert.equal(d.config.model, "parent-model");
});

test("replayed child starts and last-only old usage cannot acquire the next turn's recovered model", async () => {
  const h = makeHarness({ config: { model: "parent" } });
  const d = h.driver as any;
  d.threadId = "root";
  const handlers = notificationHandlers(h.driver);
  d.peer = { requestWithDeadline: async () => ({ thread: { id: "child", model: "model-one", status: { type: "idle" } } }) };
  handlers.get("item/completed")!({ threadId: "root", item: {
    type: "collabAgentToolCall", id: "resume", tool: "resumeAgent", status: "completed", receiverThreadIds: ["child"],
  } });
  await nextTask();
  const start = (id: string) => handlers.get("turn/started")!({ threadId: "child", turn: { id } });
  const report = (turnId: string, n: number) => handlers.get("thread/tokenUsage/updated")!({
    threadId: "child", turnId, tokenUsage: { last: { inputTokens: n, outputTokens: 1 } },
  });
  start("first");
  report("first", 10);
  start("first");
  report("first", 10);
  handlers.get("thread/settings/updated")!({ threadId: "child", threadSettings: { model: "model-two" } });
  start("second");
  start("first");
  report("first", 20);
  report("second", 30);
  const usage = h.events.filter((e) => e.kind === "token_usage");
  assert.deepEqual(usage.map((e) => [e.model, e.inputTokens]), [["model-one", 10], ["model-two", 30]]);
});

test("late cumulative child usage spanning two models remains unpriced without losing tokens", async () => {
  const h = makeHarness({ config: { model: "parent" } });
  const handlers = notificationHandlers(h.driver);
  (h.driver as any).threadId = "root";
  handlers.get("item/completed")!({ threadId: "root", item: {
    type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"], model: "model-one",
  } });
  const report = (turnId: string, total: number, last: number) => handlers.get("thread/tokenUsage/updated")!({
    threadId: "child", turnId, tokenUsage: { last: { inputTokens: last, outputTokens: 1 }, total: { inputTokens: total, outputTokens: total / 10 } },
  });
  handlers.get("turn/started")!({ threadId: "child", turn: { id: "first" } });
  report("first", 10, 10);
  handlers.get("thread/settings/updated")!({ threadId: "child", threadSettings: { model: "model-two" } });
  handlers.get("turn/started")!({ threadId: "child", turn: { id: "second" } });
  report("first", 20, 10);
  report("second", 50, 30);
  report("second", 50, 30);
  const usage = h.events.filter((e) => e.kind === "token_usage");
  assert.deepEqual(usage.map((e) => [e.model, e.inputTokens]), [["model-one", 10], ["<unknown-request-model>", 40]]);
  assert.equal(usage[1]?.pricingContext?.requestInputTokens, undefined);
});

test("late child metadata cannot relabel an active request and concurrent replies stay isolated", async () => {
  const h = makeHarness({ config: { model: "parent" } });
  const d = h.driver as any;
  d.threadId = "root";
  const handlers = notificationHandlers(h.driver);
  const replies = new Map<string, (value: unknown) => void>();
  d.peer = { requestWithDeadline: (_: string, params: { threadId: string }) =>
    new Promise((resolve) => replies.set(params.threadId, resolve)) };
  for (const child of ["one", "two"]) {
    handlers.get("item/completed")!({ threadId: "root", item: {
      type: "collabAgentToolCall", id: `resume-${child}`, tool: "sendInput", status: "completed",
      receiverThreadIds: [child], senderThreadId: "root",
    } });
    handlers.get("turn/started")!({ threadId: child, turn: { id: `turn-${child}` } });
  }
  const report = (child: string, turn: string, n: number) => handlers.get("thread/tokenUsage/updated")!({
    threadId: child, turnId: turn, tokenUsage: { last: { inputTokens: 10, outputTokens: 1 }, total: { inputTokens: n, outputTokens: n / 10 } },
  });
  report("one", "turn-one", 10);
  replies.get("two")!({ thread: { id: "two", model: "model-two", status: { type: "active" } } });
  replies.get("one")!({ thread: { id: "one", model: "model-one", status: { type: "active" } } });
  await nextTask();
  report("one", "turn-one", 20);
  report("two", "turn-two", 10);
  for (const child of ["one", "two"]) {
    handlers.get("turn/completed")!({ threadId: child, turn: { id: `turn-${child}`, status: "completed" } });
    handlers.get("turn/started")!({ threadId: child, turn: { id: `next-${child}` } });
    report(child, `next-${child}`, child === "one" ? 30 : 20);
  }
  const usage = h.events.filter((e) => e.kind === "token_usage");
  assert.deepEqual(usage.map((e) => e.model), ["<unknown-subagent>", "<unknown-subagent>", "<unknown-subagent>", "model-one", "model-two"]);
  assert.deepEqual(usage.map((e) => e.parentToolUseId), ["resume-one", "resume-one", "resume-two", "resume-one", "resume-two"]);
});

test("reattaching an already active child cannot price its current turn before the first usage notification", async () => {
  const h = makeHarness({ config: { model: "parent" } });
  const d = h.driver as any;
  d.threadId = "root";
  const handlers = notificationHandlers(h.driver);
  d.peer = { requestWithDeadline: async () => ({ thread: { id: "child", model: "current-model", status: { type: "active" } } }) };
  handlers.get("item/completed")!({ threadId: "root", item: {
    type: "collabAgentToolCall", id: "resume", tool: "resumeAgent", status: "completed", receiverThreadIds: ["child"],
  } });
  await nextTask();
  handlers.get("thread/tokenUsage/updated")!({ threadId: "child", turnId: "already-active",
    tokenUsage: { last: { inputTokens: 10, outputTokens: 1 }, total: { inputTokens: 10, outputTokens: 1 } } });
  assert.equal(h.events.find((e) => e.kind === "token_usage")?.model, "<unknown-subagent>");
  handlers.get("turn/started")!({ threadId: "child", turn: { id: "future" } });
  handlers.get("thread/tokenUsage/updated")!({ threadId: "child", turnId: "future",
    tokenUsage: { last: { inputTokens: 10, outputTokens: 1 }, total: { inputTokens: 20, outputTokens: 2 } } });
  assert.equal(h.events.filter((e) => e.kind === "token_usage").at(-1)?.model, "current-model");
});

for (const unavailable of ["unsupported", "notLoaded", "wrong-thread", "null-model", "settings-race"]) {
  test(`child metadata recovery remains unpriced for ${unavailable}`, async () => {
    const h = makeHarness({ config: { model: "parent" } });
    const d = h.driver as any;
    d.threadId = "root";
    const handlers = notificationHandlers(h.driver);
    let finish!: (value: unknown) => void;
    d.peer = { requestWithDeadline: async () => {
      if (unavailable === "unsupported") throw new Error("unsupported");
      return new Promise((resolve) => { finish = resolve; });
    } };
    handlers.get("item/completed")!({ threadId: "root", item: {
      type: "collabAgentToolCall", id: "resume", tool: "resumeAgent", status: "completed", receiverThreadIds: ["child"],
    } });
    if (unavailable === "settings-race") handlers.get("thread/settings/updated")!({ threadId: "child", threadSettings: { model: "actual-new-model" } });
    if (unavailable !== "unsupported") finish({ thread: {
      id: unavailable === "wrong-thread" ? "foreign" : "child", model: unavailable === "null-model" ? null : "stale-model",
      status: { type: unavailable === "notLoaded" ? "notLoaded" : "idle" },
    } });
    await nextTask();
    handlers.get("turn/started")!({ threadId: "child", turn: { id: "new" } });
    handlers.get("thread/tokenUsage/updated")!({ threadId: "child", turnId: "new",
      tokenUsage: { last: { inputTokens: 10, outputTokens: 1 }, total: { inputTokens: 10, outputTokens: 1 } } });
    const event = h.events.find((e) => e.kind === "token_usage");
    assert.equal(event?.model, unavailable === "settings-race" ? "actual-new-model" : "<unknown-subagent>");
    assert.notEqual(event?.model, "parent");
  });
}

test("account/rateLimits/updated forwards sparse usage without creating transcript events", () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  const payload = { rateLimitsByLimitId: { codex: { primary: { usedPercent: 42 } } } };
  notifications.get("account/rateLimits/updated")!(payload);
  assert.deepEqual(h.subscriptionUsage, [{ provider: "codex", kind: "sparse", payload }]);
  assert.deepEqual(h.events, []);
});

test("thread settings reconcile only this session's returned service tier", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-current";
  const notifications = notificationHandlers(h.driver);
  notifications.get("thread/settings/updated")!({
    threadId: "thread-other",
    threadSettings: { serviceTier: "fast" },
  });
  notifications.get("thread/settings/updated")!({ threadSettings: { serviceTier: "fast" } });
  notifications.get("thread/settings/updated")!({
    threadId: "thread-current",
    threadSettings: { serviceTier: "flex" },
  });
  notifications.get("thread/settings/updated")!({
    threadId: "thread-current",
    threadSettings: { serviceTier: null },
  });
  assert.deepEqual(h.serviceTiers, ["flex", null]);
  assert.equal((h.driver as any).config.serviceTier, undefined);
});

test("prompt stages localImage inputs in text/image order and cleans them after settlement", async () => {
  let cleaned = 0;
  let turnParams: any = null;
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/private/image-1.png"],
    inputs: [{ type: "localImage", path: "/tmp/private/image-1.png" }],
    cleanup: async () => { cleaned++; },
  }));
  (h.driver as any).threadId = "thread-images";
  (h.driver as any).peer = {
    request: async (method: string, params: any) => {
      if (method === "turn/start") turnParams = params;
      return { turn: { id: "turn-images" } };
    },
  };
  const turn = h.driver.prompt("inspect", [{ mimeType: "image/png", data: "cHg=" }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(turnParams.input, [
    { type: "text", text: "inspect" },
    { type: "localImage", path: "/tmp/private/image-1.png" },
  ]);
  assert.equal(cleaned, 0, "files remain available after turn/start accepts the request");
  (h.driver as any).settleTurn("end_turn");
  assert.equal(await turn, "end_turn");
  assert.equal(cleaned, 1);
});

test("a command approval question is answered from the running turn, not the saved mode (#3367)", async () => {
  const noImages = async () => ({ paths: [], inputs: [], cleanup: async () => {} });
  const running = async (config: DriverOptions["config"], extra: Partial<DriverOptions> = {}) => {
    const h = makeHarness({ config, ...extra }, noImages);
    const sent: any[] = [];
    (h.driver as any).threadId = "thread";
    (h.driver as any).peer = { request: async (_method: string, params: any) => { sent.push(params); return { turn: { id: "turn" } }; } };
    assert.equal(h.driver.commandApproval(), "unknown", "no turn is running");
    const turn = h.driver.prompt("work");
    await new Promise((resolve) => setImmediate(resolve));
    return { h, sent, finish: async () => { (h.driver as any).settleTurn("end_turn"); await turn; } };
  };
  // The control plane shows a saved mode at once, but it only reaches the next turn.
  for (const [started, saved, during] of [
    ["on-failure", "on-request", "unknown"], ["danger-full-access", "on-request", "unavailable"],
    ["on-request", "danger-full-access", "available"],
  ] as const) {
    const { h, finish } = await running({ permissionMode: started });
    h.driver.setConfig({ permissionMode: saved });
    assert.equal(h.driver.commandApproval(), during, `${started} turn after saving ${saved}`);
    await finish();
    assert.equal(h.driver.commandApproval(), "unknown", "the turn ended");
  }
  for (const [permissionMode, expected] of [
    [undefined, "available"], ["auto-review", "available"], ["workspace-write", "available"], ["read-only", "available"],
    ["untrusted", "unknown"], ["orchestrator", "unavailable"],
  ] as const) {
    const { h, finish } = await running({ permissionMode });
    assert.equal(h.driver.commandApproval(), expected, String(permissionMode));
    await finish();
  }
  // Full access is narrowed to on-request while the session owns a managed worktree.
  const narrowed = await running({ permissionMode: "danger-full-access" }, {
    managedWorktreeProtections: () => [{ worktreePath: "/projects/worktrees/other", repoPath: "/projects/repo" }],
  });
  assert.equal(narrowed.sent[0].approvalPolicy, "on-request");
  assert.equal(narrowed.h.driver.commandApproval(), "available");
  await narrowed.finish();
});

test("no command approval is reported for a turn Codex has not confirmed or is interrupting (#3367)", async () => {
  const start = (request: (method: string) => Promise<unknown>) => {
    const h = makeHarness({ config: { permissionMode: "on-request" } }, async () => ({ paths: [], inputs: [], cleanup: async () => {} }));
    const d = h.driver as any;
    d.threadId = "thread";
    d.peer = { request, notify: () => {} };
    const notifications = notificationHandlers(h.driver);
    return { h, d, notifications, turn: h.driver.prompt("work") };
  };
  let answer!: (response: unknown) => void;
  const pending = start((method) => method === "turn/start"
    ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({}));
  await nextTask();
  assert.equal(pending.h.driver.commandApproval(), "unknown", "turn/start is unanswered");
  answer({ turn: { id: "turn" } });
  await nextTask();
  assert.equal(pending.h.driver.commandApproval(), "available", "the turn is confirmed");
  pending.h.driver.cancel();
  assert.equal(pending.h.driver.commandApproval(), "unknown", "the turn is being interrupted");
  pending.d.settleTurn("cancelled");
  await pending.turn;

  // A response without a turn id leaves the turn unconfirmed until a notification names it.
  const unnamed = start(async () => ({}));
  await nextTask();
  assert.equal(unnamed.h.driver.commandApproval(), "unknown", "no turn id yet");
  unnamed.notifications.get("turn/started")!({ threadId: "thread", turn: { id: "named" } });
  assert.equal(unnamed.h.driver.commandApproval(), "available", "a notification confirmed it");
  unnamed.d.settleTurn("end_turn");
  await unnamed.turn;

  const rejected = start(async () => { throw new Error("rejected"); });
  assert.equal(await rejected.turn, "refusal");
  assert.equal(rejected.h.driver.commandApproval(), "unknown", "the start was rejected");
});

test("image-only prompt omits an empty text block", async () => {
  let turnParams: any = null;
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/private/image-1.png"],
    inputs: [{ type: "localImage", path: "/tmp/private/image-1.png" }],
    cleanup: async () => {},
  }));
  (h.driver as any).threadId = "thread-images";
  (h.driver as any).peer = { request: async (_method: string, params: any) => { turnParams = params; } };
  const turn = h.driver.prompt("", [{ mimeType: "image/png", data: "cHg=" }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(turnParams.input, [{ type: "localImage", path: "/tmp/private/image-1.png" }]);
  (h.driver as any).settleTurn("end_turn");
  assert.equal(await turn, "end_turn");
});

test("turn/start failure cleans staged images and returns refusal", async () => {
  let cleaned = 0;
  const h = makeHarness({}, async () => ({
    paths: ["C:/temp/image.png"],
    inputs: [{ type: "localImage", path: "C:/temp/image.png" }],
    cleanup: async () => { cleaned++; },
  }));
  (h.driver as any).threadId = "thread-images";
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).peer = { request: async () => { throw new Error("rejected"); } };
  assert.equal(await h.driver.prompt("inspect", [{ mimeType: "image/png", data: "cHg=" }]), "refusal");
  assert.equal(cleaned, 1);
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "thread-images",
    tokenUsage: { last: { inputTokens: 9, outputTokens: 2 } },
  });
  assert.equal(h.events.some((event) => event.kind === "token_usage"), false,
    "a rejected turn/start closes live usage accounting");
});

test("cancel cleans staged images even while turn/start is still pending", async () => {
  let cleaned = 0;
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/image.png"],
    inputs: [{ type: "localImage", path: "/tmp/image.png" }],
    cleanup: async () => { cleaned++; },
  }));
  (h.driver as any).threadId = "thread-images";
  (h.driver as any).peer = {
    request: async () => new Promise(() => {}),
    notify: () => {},
  };
  const turn = h.driver.prompt("inspect", [{ mimeType: "image/png", data: "cHg=" }]);
  await new Promise((resolve) => setImmediate(resolve));
  h.driver.cancel();
  assert.equal(await turn, "cancelled");
  assert.equal(cleaned, 1);
});

test("dispose racing asynchronous staging cleans the produced files and never calls turn/start", async () => {
  let finishStage!: (staged: StagedPromptImages) => void;
  const staged = new Promise<StagedPromptImages>((resolve) => { finishStage = resolve; });
  let cleaned = 0;
  const h = makeHarness({}, async () => staged);
  let requests = 0;
  (h.driver as any).peer = { request: async () => { requests++; }, dispose: () => {} };
  const turn = h.driver.prompt("inspect", [{ mimeType: "image/png", data: "cHg=" }]);
  h.driver.dispose();
  finishStage({
    paths: ["/tmp/image.png"],
    inputs: [{ type: "localImage", path: "/tmp/image.png" }],
    cleanup: async () => { cleaned++; },
  });
  assert.equal(await turn, "cancelled");
  assert.equal(cleaned, 1);
  assert.equal(requests, 0);
});

test("cancel racing asynchronous staging cleans the produced files and never starts a turn", async () => {
  let finishStage!: (staged: StagedPromptImages) => void;
  const staged = new Promise<StagedPromptImages>((resolve) => { finishStage = resolve; });
  let cleaned = 0;
  const h = makeHarness({}, async () => staged);
  let requests = 0;
  (h.driver as any).peer = { request: async () => { requests++; }, notify: () => {} };
  const turn = h.driver.prompt("inspect", [{ mimeType: "image/png", data: "cHg=" }]);
  h.driver.cancel();
  finishStage({
    paths: ["/tmp/image.png"],
    inputs: [{ type: "localImage", path: "/tmp/image.png" }],
    cleanup: async () => { cleaned++; },
  });
  assert.equal(await turn, "cancelled");
  assert.equal(cleaned, 1);
  assert.equal(requests, 0);
});

test("a concurrent prompt is refused before it can overwrite the active turn's cleanup handle", async () => {
  let finishStage!: (staged: StagedPromptImages) => void;
  const staged = new Promise<StagedPromptImages>((resolve) => { finishStage = resolve; });
  let stageCalls = 0;
  const h = makeHarness({}, async () => { stageCalls++; return staged; });
  (h.driver as any).threadId = "thread-images";
  (h.driver as any).peer = { request: async () => ({ turn: { id: "turn" } }) };
  const first = h.driver.prompt("first", [{ mimeType: "image/png", data: "cHg=" }]);
  assert.equal(await h.driver.prompt("second", [{ mimeType: "image/png", data: "cHg=" }]), "refusal");
  assert.equal(stageCalls, 1);
  finishStage({ paths: [], inputs: [], cleanup: async () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  (h.driver as any).settleTurn("end_turn");
  assert.equal(await first, "end_turn");
});

test("unexpected-exit settlement cleans staged files before resolving the turn", async () => {
  const h = makeHarness();
  let cleaned = 0;
  (h.driver as any).stagedImages = {
    generation: 0,
    turnId: null,
    images: {
      paths: ["/tmp/image.png"],
      inputs: [{ type: "localImage", path: "/tmp/image.png" }],
      cleanup: async () => { cleaned++; },
    },
  };
  const reason = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });
  (h.driver as any).settleTurn("refusal");
  assert.equal(await reason, "refusal");
  assert.equal(cleaned, 1);
});

test("image validation failure is readable and never calls turn/start", async () => {
  const h = makeHarness();
  let requests = 0;
  (h.driver as any).peer = { request: async () => { requests++; } };
  assert.equal(await h.driver.prompt("inspect", [{ mimeType: "image/gif", data: "cHg=" }]), "refusal");
  assert.equal(requests, 0);
  const error = h.events.find((event) => event.kind === "error");
  assert.ok(error && error.kind === "error");
  assert.match(error.message, /unsupported MIME.*image\/png.*image\/jpeg.*image\/webp/);
});

test("remote catalog installs become available before thread start and between turns", async () => {
  const h = makeHarness();
  let installed = false;
  let materialized = false;
  const calls: string[] = [];
  (h.driver as any).peer = {
    requestWithDeadline: async (method: string) => {
      calls.push(method);
      if (method === "plugin/reconcile") {
        materialized = installed;
        return { changedPlugins: [], failedRemotePluginIds: [], failedMaterializationRemotePluginIds: [] };
      }
      if (method === "skills/list") return { data: [{ skills: materialized
        ? [{ name: "notion:search", path: "/account/plugins/cache/remote/notion/1/skills/search/SKILL.md", enabled: true }]
        : [] }] };
      if (method === "app/installed") return {};
      throw new Error(`unexpected method ${method}`);
    },
    request: async (method: string) => {
      calls.push(method);
      if (method === "thread/start") {
        assert.equal(materialized, true, "an account must receive existing catalog installs before starting its thread");
        return { thread: { id: "plugin-thread" } };
      }
      assert.equal(method, "turn/start");
      assert.equal(materialized, installed, "an external installation change must reach the next provider turn");
      return { turn: { id: "plugin-turn" } };
    },
  };
  installed = true; // Installed through ~/.codex, whose account is also signed in here.
  await h.driver.newSession("/project");
  await nextTask();
  assert.ok(h.driver.sessionCommands().some((command) => command.name === "notion:search"));
  installed = false; // Removed externally while this app-server remains running.
  const turn = h.driver.prompt("continue");
  await nextTask();
  assert.ok(calls.includes("turn/start"));
  (h.driver as any).settleTurn("end_turn");
  assert.equal(await turn, "end_turn");
  await nextTask();
  assert.equal(h.driver.sessionCommands().some((command) => command.name === "notion:search"), false);
});

test("remote plugin app and MCP changes publish runtime tools before the next turn", async () => {
  const h = makeHarness();
  const calls: string[] = [];
  let publish!: (value: unknown) => void;
  (h.driver as any).threadId = "plugin-thread";
  (h.driver as any).peer = {
    requestWithDeadline: async (method: string, params: unknown, deadline: number) => {
      calls.push(method);
      assert.ok(deadline > Date.now() && deadline <= Date.now() + 30_000);
      if (method === "plugin/reconcile") return { changedPlugins: [{ hasApps: true, hasMcps: true }], failedRemotePluginIds: [] };
      if (method === "config/mcpServer/reload") { assert.equal(params, null); return {}; }
      if (method === "app/installed") {
        assert.deepEqual(params, { threadId: "plugin-thread", forceRefresh: true });
        return new Promise((resolve) => { publish = resolve; });
      }
      return { data: [] };
    },
    request: async (method: string) => { calls.push(method); return { turn: { id: "plugin-turn" } }; },
  };
  const turn = h.driver.prompt("use Notion");
  await nextTask();
  assert.deepEqual(calls, ["plugin/reconcile", "config/mcpServer/reload", "app/installed"]);
  publish({});
  await nextTask();
  assert.ok(calls.includes("turn/start"));
  (h.driver as any).settleTurn("end_turn");
  assert.equal(await turn, "end_turn");
});

test("unsupported plugin refresh methods are probed once and never block older servers", async () => {
  const h = makeHarness();
  const probes: string[] = [];
  (h.driver as any).threadId = "old-thread";
  (h.driver as any).peer = {
    requestWithDeadline: async (method: string) => {
      probes.push(method);
      throw { code: -32600, message: `unknown variant ${method}: fixture-secret` };
    },
    request: async () => ({ turn: { id: "old-turn" } }),
  };
  for (let i = 0; i < 2; i++) {
    const turn = h.driver.prompt("continue");
    await nextTask();
    (h.driver as any).settleTurn("end_turn");
    assert.equal(await turn, "end_turn");
  }
  assert.deepEqual(probes, ["plugin/reconcile", "app/installed"]);
  assert.equal(h.stderr.filter((line) => line.includes('"event":"codex_plugin_sync"')).length, 2);
  assert.ok(h.stderr.every((line) => !line.includes("fixture-secret")));
});

test("plugin refresh network failures retry without losing the cached inventory", async () => {
  const h = makeHarness();
  let attempts = 0;
  (h.driver as any).threadId = "cached-thread";
  (h.driver as any).invocableSkills = [{ name: "cached", path: "/cached/SKILL.md" }];
  (h.driver as any).peer = {
    requestWithDeadline: async (method: string) => {
      if (method === "plugin/reconcile") { attempts++; throw { code: -32002, message: "fixture-secret", requestTimeout: true }; }
      return {};
    },
    request: async () => ({ turn: { id: "cached-turn" } }),
  };
  for (let i = 0; i < 2; i++) {
    const turn = h.driver.prompt("continue");
    await nextTask();
    (h.driver as any).settleTurn("end_turn");
    assert.equal(await turn, "end_turn");
  }
  assert.equal(attempts, 2);
  assert.ok(h.driver.sessionCommands().some((command) => command.name === "cached"));
  assert.equal(h.stderr.filter((line) => line.includes('"event":"codex_plugin_sync"')).length, 1);
  assert.equal(h.stderr[0]!.includes("fixture-secret"), false);
});

test("cancel during remote reconciliation never refreshes runtime tools or starts a turn", async () => {
  let cleaned = 0;
  const h = makeHarness({}, async () => ({ paths: [], inputs: [], cleanup: async () => { cleaned++; } }));
  let finish!: (value: unknown) => void;
  const calls: string[] = [];
  (h.driver as any).threadId = "cancel-thread";
  (h.driver as any).peer = {
    requestWithDeadline: (method: string) => {
      calls.push(method);
      return new Promise((resolve) => { finish = resolve; });
    },
    request: async (method: string) => { calls.push(method); },
    notify: () => {},
  };
  const turn = h.driver.prompt("continue");
  await nextTask();
  h.driver.cancel();
  finish({ changedPlugins: [{ hasApps: true }] });
  assert.equal(await turn, "cancelled");
  assert.deepEqual(calls, ["plugin/reconcile"]);
  assert.equal(cleaned, 1);
});

test("newSession starts a fresh thread and requires the server's actual id", async () => {
  const h = makeHarness({ config: { model: "gpt-tiered", serviceTier: "fast" }, capabilities: serviceTierCapabilities });
  const calls: Array<{ method: string; params: unknown }> = [];
  (h.driver as any).peer = {
    request: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { thread: { id: "fresh-1" }, serviceTier: "flex" };
    },
    requestWithDeadline: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { data: [] };
    },
  };
  assert.equal(await h.driver.newSession("/fresh"), "fresh-1");
  assert.deepEqual(calls, [
    { method: "plugin/reconcile", params: { reason: "wollipog_session_start" } },
    { method: "thread/start", params: { cwd: "/fresh", serviceTier: "fast" } },
    { method: "skills/list", params: { cwds: ["/fresh"] } },
  ]);
  assert.deepEqual(h.serviceTiers, ["flex"]);
  assert.equal((h.driver as any).config.serviceTier, "flex");
  assert.equal(h.driver.agentSessionId(), "fresh-1");
});

test("Codex reviews keep discovery and every turn outside the reviewed checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-skills-driver-"));
  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  const h = makeHarness({ cwd: checkout, review: true });
  const calls: Array<{ method: string; params: any }> = [];
  const request = async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "thread/start") return { thread: { id: "review" } };
    if (method === "turn/start") {
      setImmediate(() => (h.driver as any).settleTurn("end_turn"));
      return { turn: { id: "turn" } };
    }
    return { data: [] };
  };
  (h.driver as any).peer = { request, requestWithDeadline: request };
  try {
    const cwd = codexReviewWorkingDirectory(checkout);
    assert.equal((h.driver as any).cwd, cwd, "spawn uses the neutral cwd");
    await h.driver.newSession(checkout);
    const thread = calls.find(call => call.method === "thread/start")!;
    assert.equal(thread.params.cwd, cwd);
    assert.ok(thread.params.developerInstructions.includes(JSON.stringify(checkout)));
    assert.deepEqual(calls.find(call => call.method === "skills/list")!.params, { cwds: [cwd] });
    assert.equal(await h.driver.prompt("review"), "end_turn");
    assert.equal(calls.find(call => call.method === "turn/start")!.params.cwd, cwd);
    assert.equal(calls.some(call => call.method === "plugin/reconcile"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("newSession validates then resumes the exact persisted thread without replaying history", async () => {
  const h = makeHarness({
    resumeId: "thread-7",
    config: { model: "gpt-tiered", serviceTier: "default" },
    capabilities: serviceTierCapabilities,
  });
  const calls: Array<{ method: string; params: unknown }> = [];
  (h.driver as any).peer = {
    request: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "thread/read") {
        return { thread: { id: "thread-7", status: { type: "idle" }, turns: [{ id: "old-turn" }] } };
      }
      return { thread: { id: "thread-7", turns: [{ id: "old-turn" }] }, serviceTier: null };
    },
    requestWithDeadline: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { data: [] };
    },
  };
  assert.equal(await h.driver.newSession("/resume"), "thread-7");
  assert.deepEqual(calls, [
    { method: "plugin/reconcile", params: { reason: "wollipog_session_start" } },
    { method: "thread/read", params: { threadId: "thread-7", includeTurns: false } },
    { method: "thread/resume", params: { threadId: "thread-7", excludeTurns: true, serviceTier: "default" } },
    { method: "skills/list", params: { cwds: ["/resume"] } },
  ]);
  assert.deepEqual(h.serviceTiers, [null]);
  assert.equal((h.driver as any).config.serviceTier, undefined);
  assert.deepEqual(h.events, []); // provider history is never copied into the normalized log
});

test("newSession resumes large conversations without requesting historical turns", async () => {
  const h = makeHarness({ resumeId: "large-thread" });
  const calls: string[] = [];
  (h.driver as any).peer = {
    request: async (method: string, params: any) => {
      calls.push(method);
      if (method === "thread/read") {
        return { thread: { id: "large-thread", status: { type: "idle" } } };
      }
      if (method === "thread/resume" && params.excludeTurns !== true) {
        throw new Error("historical turns exceed the transport record limit");
      }
      return { thread: { id: "large-thread", turns: [] } };
    },
    requestWithDeadline: async () => ({ data: [] }),
  };
  assert.equal(await h.driver.newSession("/resume"), "large-thread");
  assert.equal(h.driver.agentSessionId(), "large-thread");
  assert.deepEqual(calls, ["thread/read", "thread/resume"]);
  assert.deepEqual(h.events, []);
});

test("active thread validation returns a typed retryable conflict and never starts a replacement", async () => {
  const h = makeHarness({ resumeId: "busy-1" });
  const calls: string[] = [];
  (h.driver as any).peer = {
    request: async (method: string) => {
      calls.push(method);
      return { thread: { id: "busy-1", status: { type: "active" } } };
    },
  };
  await assert.rejects(() => h.driver.newSession("/w"), (err: unknown) => {
    assert.ok(err instanceof CodexAppServerResumeError);
    assert.equal(err.threadId, "busy-1");
    assert.equal(err.retryable, true);
    return true;
  });
  assert.deepEqual(calls, ["thread/read"]);
});

test("resume id mismatch is non-retryable and never falls back to thread/start", async () => {
  const h = makeHarness({ resumeId: "wanted" });
  const calls: string[] = [];
  (h.driver as any).peer = {
    request: async (method: string) => {
      calls.push(method);
      return { thread: { id: "different", status: { type: "idle" } } };
    },
  };
  await assert.rejects(() => h.driver.newSession("/w"), (err: unknown) => {
    assert.ok(err instanceof CodexAppServerResumeError);
    assert.equal(err.retryable, false);
    return true;
  });
  assert.deepEqual(calls, ["thread/read"]);
});

test("dispose interrupts, cancels parked approvals, then closes transport without deleting the thread", () => {
  const h = makeHarness({ resumeId: "thread-1" });
  const order: string[] = [];
  (h.driver as any).threadId = "thread-1";
  (h.driver as any).peer = {
    notify: (method: string) => order.push(method),
    dispose: () => order.push("dispose"),
  };
  (h.driver as any).pendingApprovals.set("approval", {
    method: "item/commandExecution/requestApproval",
    params: {},
    resolve: (result: { decision: string }) => order.push(result.decision),
  });
  h.driver.dispose();
  assert.deepEqual(order, ["turn/interrupt", "cancel", "dispose"]);
});

test("dispose records active subagents as unreachable without deleting their durable threads", () => {
  const h = makeHarness({ resumeId: "thread-1" });
  (h.driver as any).threadId = "thread-1";
  (h.driver as any).peer = { notify: () => {}, dispose: () => {}, requestWithDeadline: async () => { throw new Error("unsupported"); } };
  const notifications = notificationHandlers(h.driver);
  notifications.get("item/completed")!({
    threadId: "thread-1",
    item: {
      type: "collabAgentToolCall",
      id: "spawn-child",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "thread-1",
      receiverThreadIds: ["child-thread"],
      agentsStates: { "child-thread": { status: "running" } },
    },
  });

  h.driver.dispose();

  assert.ok(h.events.some((event) => event.kind === "tool_call_update" &&
    event.toolCallId === "spawn-child" && event.subagentLifecycle === "unreachable"));
});

test("cancel emits already-consumed per-turn usage once before settling", () => {
  const h = makeHarness();
  (h.driver as any).beginRootTurnUsage();
  (h.driver as any).pendingTurnUsage = { input: 7, output: 4, cached: 2 };
  h.driver.cancel();
  assert.deepEqual(h.events, [{ kind: "token_usage", inputTokens: 7, outputTokens: 4, cachedInputTokens: 2, pricingContext: { requestInputTokens: undefined, serviceTier: "default" },}]);
  h.driver.cancel();
  assert.equal(h.events.length, 1);
});

test("late usage and completion after cancel cannot double-count the settled turn", () => {
  const h = makeHarness();
  (h.driver as any).beginRootTurnUsage();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  (h.driver as any).pendingTurnUsage = { input: 7, output: 4, cached: 2 };
  h.driver.cancel();
  notifications.get("thread/tokenUsage/updated")!({
    tokenUsage: { last: { inputTokens: 11, outputTokens: 6, cachedInputTokens: 3 } },
  });
  notifications.get("turn/completed")!({});
  assert.deepEqual(h.events, [{ kind: "token_usage", inputTokens: 7, outputTokens: 4, cachedInputTokens: 2, pricingContext: { requestInputTokens: undefined, serviceTier: "default" },}]);
});

test("failed turn/completed maps to refusal and surfaces one nested error", async () => {
  const h = makeHarness();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  const reason = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnId = "failed-turn";
  const error = { message: "usage limit reached" };
  notifications.get("error")!({ error });
  notifications.get("turn/completed")!({ turn: { id: "failed-turn", status: "failed", error } });
  assert.equal(await reason, "refusal");
  assert.deepEqual(h.events, [{ kind: "error", message: "usage limit reached" }]);
});

test("failed turn with a bare-string error remains user-readable", async () => {
  const h = makeHarness();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  const reason = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnId = "bare-failure";
  notifications.get("turn/completed")!({ turn: { id: "bare-failure", status: "failed", error: "provider failed" } });
  assert.equal(await reason, "refusal");
  assert.deepEqual(h.events, [{ kind: "error", message: "provider failed" }]);
});

test("identified turn/failed settles only its matching active root turn", async () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).threadId = "root-failed";
  (h.driver as any).turnId = "turn-failed";
  (h.driver as any).promptBusy = true;
  const reason = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });

  notifications.get("turn/failed")!({
    threadId: "root-failed",
    turnId: "turn-failed",
    error: { message: "provider failed" },
  });

  assert.equal(await reason, "refusal");
  assert.deepEqual(h.events, [{ kind: "error", message: "provider failed" }]);
});

test("identified turn/failed stays inert until the matching turn/start response", async () => {
  let cleaned = 0;
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/private/legacy-failure.png"],
    inputs: [{ type: "localImage", path: "/tmp/private/legacy-failure.png" }],
    cleanup: async () => { cleaned++; },
  }));
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).threadId = "legacy-root";
  let respond!: (value: unknown) => void;
  (h.driver as any).peer = {
    request: () => new Promise((resolve) => { respond = resolve; }),
    notify: () => {},
  };

  const pending = h.driver.prompt("work", [{ mimeType: "image/png", data: "cHg=" }]);
  await nextTask();
  let approvalResponse: unknown;
  const approvals: Map<string, any> = (h.driver as any).pendingApprovals;
  approvals.set("legacy-approval", {
    method: "item/commandExecution/requestApproval",
    params: { command: "pnpm test" },
    resolve: (response: unknown) => { approvalResponse = response; },
  });

  const failure = {
    threadId: "legacy-root",
    turnId: "legacy-failed-turn",
    error: { message: "legacy provider failed" },
  };
  notifications.get("turn/failed")!(failure);
  notifications.get("turn/failed")!(failure);
  await nextTask();
  assert.equal((h.driver as any).promptBusy, true, "a pre-response failure remains inert");
  assert.equal(approvals.has("legacy-approval"), true, "the unconfirmed failure cannot decline approvals");
  assert.equal(approvalResponse, undefined);
  assert.equal(cleaned, 0, "the unconfirmed failure cannot clean staged images");
  assert.deepEqual(h.events, []);

  respond({ turn: { id: "legacy-failed-turn", status: "inProgress" } });
  const outcome = await Promise.race([
    pending,
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 100)),
  ]);
  if (outcome === "timeout") h.driver.cancel();
  assert.equal(outcome, "refusal");
  assert.deepEqual(approvalResponse, { decision: "cancel" });
  assert.equal(cleaned, 1);
  const expectedEvents: SessionEventPayload[] = [
    {
      kind: "permission_resolved",
      requestId: "legacy-approval",
      optionId: null,
      resolutionReason: "provider_resolved",
    },
    { kind: "error", message: "legacy provider failed" },
  ];
  assert.deepEqual(h.events, expectedEvents);

  notifications.get("turn/failed")!(failure);
  await nextTask();
  assert.equal(cleaned, 1, "a duplicate terminal failure cannot clean the prompt twice");
  assert.deepEqual(h.events, expectedEvents);
});

test("the first pre-response terminal notification wins for one provider turn", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-live";
  const notifications = notificationHandlers(h.driver);
  let respond!: (value: unknown) => void;
  (h.driver as any).peer = {
    request: () => new Promise((resolve) => { respond = resolve; }),
    notify: () => {},
  };

  const pending = h.driver.prompt("work");
  await nextTask();
  notifications.get("turn/completed")!({ turn: { id: "mixed-turn", status: "completed" } });
  notifications.get("turn/failed")!({
    turn: { id: "mixed-turn", error: { message: "late legacy duplicate" } },
  });
  respond({ turn: { id: "mixed-turn", status: "inProgress" } });

  assert.equal(await pending, "end_turn");
  assert.deepEqual(h.events, []);
});

test("completion-only messages wait for a successful root turn boundary", async () => {
  for (const status of ["completed", "failed", "interrupted"]) {
    const h = makeHarness();
    (h.driver as any).threadId = "thread-live";
    const notifications = notificationHandlers(h.driver);
    (h.driver as any).peer = { request: async () => ({ turn: { id: "whole-turn", status: "inProgress" } }), notify: () => {} };
    const pending = h.driver.prompt("work");
    await nextTask();
    notifications.get("item/completed")!({ item: { id: "whole", type: "agentMessage", text: "Still investigating" } });
    assert.equal(h.events.some((event) => event.kind === "agent_response_completed"), false);
    notifications.get("turn/completed")!({ turn: { id: "whole-turn", status } });
    await pending;
    assert.equal(h.events.filter((event) => event.kind === "agent_response_completed").length, status === "completed" ? 1 : 0);
  }
});

test("interrupted turn/completed maps to cancelled", async () => {
  const h = makeHarness();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  const reason = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnId = "interrupted-turn";
  notifications.get("item/agentMessage/delta")!({ itemId: "interrupted", delta: "partial" });
  notifications.get("turn/completed")!({ turn: { id: "interrupted-turn", status: "interrupted" } });
  assert.equal(await reason, "cancelled");
  assert.equal(h.events.some((event) => event.kind === "agent_response_completed"), false);
});

test("unknown Codex terminal status cannot complete a streamed response", async () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  const reason = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnId = "aborted-turn";
  notifications.get("item/agentMessage/delta")!({ itemId: "unknown-status", delta: "partial" });
  notifications.get("turn/completed")!({ turn: { id: "aborted-turn", status: "aborted" } });

  assert.equal(await reason, "end_turn", "unknown statuses retain the existing tolerant settlement");
  assert.equal(
    h.events.some((event) => event.kind === "agent_response_completed"),
    false,
    "only the explicit completed status is authoritative completion evidence",
  );
});

test("turn settlement closes the active id but retains the provider turn used by conversation forks", () => {
  const h = makeHarness();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnResolve = () => {};
  (h.driver as any).turnStartResponseGeneration = 0;
  notifications.get("turn/started")!({ turn: { id: "turn-provider-7" } });
  notifications.get("turn/completed")!({ turn: { id: "turn-provider-7", status: "completed" } });
  assert.equal((h.driver as any).turnId, null);
  assert.equal((h.driver as any).promptBusy, false);
  assert.equal(h.driver.agentTurnId(), "turn-provider-7");
});

test("a second prompt missing turn/started cannot reuse the first completed turn id", async () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnResolve = () => {};
  (h.driver as any).turnStartResponseGeneration = 0;
  notifications.get("turn/started")!({ turn: { id: "first-completed-turn" } });
  notifications.get("turn/completed")!({ turn: { id: "first-completed-turn", status: "completed" } });
  assert.equal(h.driver.agentTurnId(), "first-completed-turn", "the completed checkpoint remains available between turns");

  (h.driver as any).threadId = "thread-two-turns";
  (h.driver as any).peer = { request: async () => ({}) };
  const second = h.driver.prompt("second turn");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.driver.agentTurnId(), null, "missing turn/started fails closed instead of reusing the checkpoint");
  notifications.get("turn/completed")!({ turn: { status: "completed" } });
  await nextTask();
  assert.equal((h.driver as any).promptBusy, true, "an unidentified completion cannot settle the new prompt");
  h.driver.cancel();
  assert.equal(await second, "cancelled");
  assert.equal(h.driver.agentTurnId(), null);
});

test("turn/start response recovers steering without a notification and publishes both availability edges", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-live";
  const notifications = notificationHandlers(h.driver);
  const changes: (string | null)[] = [];
  (h.driver as any).cb.onSteeringTurnChanged = () => changes.push(h.driver.activeSteeringTurnId());
  let turn = 0;
  (h.driver as any).peer = { request: async () => ({ turn: { id: `turn-${++turn}`, status: "inProgress" } }) };
  for (const id of ["turn-1", "turn-2"]) {
    const pending = h.driver.prompt("next");
    assert.equal(h.driver.activeSteeringTurnId(), null);
    await nextTask();
    assert.equal(h.driver.activeSteeringTurnId(), id);
    if (id === "turn-2") {
      notifications.get("turn/started")!({ turn: { id: "turn-1" } });
      notifications.get("turn/completed")!({ turn: { id: "turn-1", status: "completed" } });
      assert.equal(h.driver.activeSteeringTurnId(), id);
    }
    notifications.get("turn/completed")!({ turn: { id, status: "completed" } });
    assert.equal(await pending, "end_turn");
    assert.equal(h.driver.activeSteeringTurnId(), null);
    notifications.get("turn/started")!({ turn: { id } });
    assert.equal(h.driver.activeSteeringTurnId(), null);
  }
  assert.deepEqual(changes, ["turn-1", null, "turn-2", null]);
});

test("late turn/start responses cannot resurrect a completed turn or overwrite a newer notification", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-live";
  const notifications = notificationHandlers(h.driver);
  let respond!: (value: unknown) => void;
  (h.driver as any).peer = { request: () => new Promise((resolve) => { respond = resolve; }) };
  const first = h.driver.prompt("first");
  await nextTask();
  const firstRespond = respond;
  h.driver.cancel();
  assert.equal(await first, "cancelled");
  const second = h.driver.prompt("second");
  await nextTask();
  firstRespond({ turn: { id: "old", status: "inProgress" } });
  await nextTask();
  assert.equal(h.driver.activeSteeringTurnId(), null);
  respond({ turn: { id: "newest", status: "inProgress" } });
  await nextTask();
  assert.equal(h.driver.activeSteeringTurnId(), "newest");
  notifications.get("turn/started")!({ turn: { id: "old" } });
  assert.equal(h.driver.activeSteeringTurnId(), "newest");
  notifications.get("turn/completed")!({ turn: { id: "newest", status: "completed" } });
  await second;
});

test("a late completion from a cancelled pre-id turn cannot settle a new image prompt", async () => {
  let cleaned = 0;
  const h = makeHarness({}, async () => ({
    paths: ["/tmp/private/image-1.png"],
    inputs: [{ type: "localImage", path: "/tmp/private/image-1.png" }],
    cleanup: async () => { cleaned++; },
  }));
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).threadId = "thread-auth-recovery";
  let respond!: (value: unknown) => void;
  (h.driver as any).peer = {
    request: () => new Promise((resolve) => { respond = resolve; }),
    notify: () => {},
  };

  const interrupted = h.driver.prompt("before authentication recovery");
  await nextTask();
  h.driver.cancel();
  assert.equal(await interrupted, "cancelled");
  const cleanedAfterInterrupted = cleaned;

  let settled = false;
  const recovered = h.driver.prompt("inspect", [{ mimeType: "image/png", data: "cHg=" }]);
  void recovered.then(() => { settled = true; });
  await nextTask();
  notifications.get("turn/started")!({
    threadId: "thread-auth-recovery",
    turn: { id: "cancelled-before-id-arrived" },
  });
  notifications.get("turn/completed")!({
    threadId: "thread-auth-recovery",
    turn: { id: "cancelled-before-id-arrived", status: "interrupted" },
  });
  notifications.get("turn/completed")!({
    threadId: "thread-auth-recovery",
    turn: { id: "cancelled-before-id-arrived", status: "interrupted" },
  });
  notifications.get("turn/failed")!({
    threadId: "thread-auth-recovery",
    turnId: "cancelled-before-id-arrived",
    error: { message: "late predecessor failure" },
  });
  await nextTask();

  assert.equal(settled, false, "the old completion does not settle the replacement prompt");
  assert.equal(cleaned, cleanedAfterInterrupted, "the replacement prompt's staged image remains available");

  respond({ turn: { id: "replacement-turn", status: "inProgress" } });
  await nextTask();
  notifications.get("turn/completed")!({
    threadId: "thread-auth-recovery",
    turn: { id: "replacement-turn", status: "completed" },
  });
  assert.equal(await recovered, "end_turn");
  assert.equal(cleaned, cleanedAfterInterrupted + 1);
});

test("the turn/start response preserves provider requests admitted after an early started notification", async () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).threadId = "thread-response-boundary";
  let respond!: (value: unknown) => void;
  (h.driver as any).peer = {
    request: () => new Promise((resolve) => { respond = resolve; }),
    notify: () => {},
  };

  const turn = h.driver.prompt("work");
  await nextTask();
  notifications.get("turn/started")!({
    threadId: "thread-response-boundary",
    turn: { id: "current-turn" },
  });
  let approvalResponse: unknown;
  const approvals: Map<string, any> = (h.driver as any).pendingApprovals;
  approvals.set("live-approval", {
    method: "item/commandExecution/requestApproval",
    params: { command: "pnpm test" },
    resolve: (response: unknown) => { approvalResponse = response; },
  });

  respond({ turn: { id: "current-turn", status: "inProgress" } });
  await nextTask();
  assert.equal(approvals.has("live-approval"), true);
  assert.equal(approvalResponse, undefined);
  assert.equal(h.driver.resolvePermission("live-approval", "allow"), true);
  assert.deepEqual(approvalResponse, { decision: "accept" });

  notifications.get("turn/completed")!({
    threadId: "thread-response-boundary",
    turn: { id: "current-turn", status: "completed" },
  });
  assert.equal(await turn, "end_turn");
});

test("missing coordinates explain the running server identity rather than assuming the installed CLI version", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-live";
  const notifications = notificationHandlers(h.driver);
  (h.driver as any).serverIdentity = "codex/0.149.1";
  (h.driver as any).peer = { request: async () => ({}) };
  const pending = h.driver.prompt("work");
  await nextTask();
  assert.equal(h.driver.activeSteeringTurnId(), null);
  assert.match(h.stderr.at(-1)!, /running server: codex\/0.149.1; installed CLI version may differ/);
  notifications.get("turn/started")!({ turn: { id: "recovered" } });
  assert.equal(h.driver.activeSteeringTurnId(), "recovered");
  notifications.get("turn/completed")!({ turn: { id: "recovered", status: "completed" } });
  await pending;
});

test("forkSession calls thread/fork with source thread and last turn", async () => {
  const h = makeHarness({ config: { model: "gpt-tiered", serviceTier: "fast" }, capabilities: serviceTierCapabilities });
  (h.driver as any).threadId = "thread-source";
  let seen: unknown;
  (h.driver as any).peer = {
    request: async (method: string, params: unknown) => {
      seen = { method, params };
      return { thread: { id: "thread-forked" } };
    },
  };
  assert.equal(await h.driver.forkSession("turn-provider-7", "/tmp/fork"), "thread-forked");
  assert.deepEqual(seen, {
    method: "thread/fork",
    params: { threadId: "thread-source", lastTurnId: "turn-provider-7", cwd: "/tmp/fork", serviceTier: "fast" },
  });
});

test("archiveSession delegates failed-fork cleanup to thread/archive", async () => {
  const h = makeHarness();
  let seen: unknown;
  (h.driver as any).peer = {
    request: async (method: string, params: unknown) => { seen = { method, params }; return {}; },
  };
  await h.driver.archiveSession("thread-orphan");
  assert.deepEqual(seen, { method: "thread/archive", params: { threadId: "thread-orphan" } });
});

test("real NDJSON child resumes and continues without replaying history or cumulative usage", async () => {
  const events: SessionEventPayload[] = [];
  const fixture = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
  const driver = new CodexAppServerDriver(
    {
      command: process.execPath,
      args: [fixture, "resume"],
      cwd: process.cwd(),
      env: {},
      config: {} as SessionConfig,
      context: { kind: "native" },
      resumeId: "fixture-resume",
    },
    { onEvent: (event) => events.push(event), onStderr: () => {}, onExit: () => {} },
  );
  try {
    await driver.initialize();
    assert.equal(await driver.newSession(process.cwd()), "fixture-resume");
    assert.equal(await driver.prompt("next"), "end_turn");
    assert.deepEqual(
      events.filter((event) => event.kind === "agent_message").map((event) => event.text),
      ["continued"],
    );
    const usage = events.filter((event) => event.kind === "token_usage");
    assert.deepEqual(usage, [{ kind: "token_usage", inputTokens: 3, outputTokens: 2, cachedInputTokens: 1, pricingContext: { requestInputTokens: 3, serviceTier: "default" },}]);
  } finally {
    driver.dispose();
  }
});

test("real NDJSON transport keeps structured child output live after the parent turn settles", async () => {
  const events: SessionEventPayload[] = [];
  const fixture = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
  const driver = new CodexAppServerDriver(
    {
      command: process.execPath,
      args: [fixture, "subagents"],
      cwd: process.cwd(),
      env: {},
      config: {} as SessionConfig,
      context: { kind: "native" },
    },
    { onEvent: (event) => events.push(event), onStderr: () => {}, onExit: () => {} },
  );
  try {
    await driver.initialize();
    assert.equal(await driver.newSession(process.cwd()), "fixture-subagents");
    assert.equal(await driver.prompt("inspect"), "end_turn", "the foreground turn settles first");
    const messageId = childItemId("fixture-child", "fixture-child-message");
    await waitForCondition(() => events.some((event) => event.kind === "tool_call_update" &&
      event.toolCallId === "fixture-spawn" && event.subagentLifecycle === "completed"));
    assert.deepEqual(events.find((event) => event.kind === "agent_message" && event.messageId === messageId), {
      kind: "agent_message",
      text: "Background inspection complete.",
      messageId,
      final: true,
      parentToolUseId: "fixture-spawn",
    });
    assert.ok(events.some((event) => event.kind === "tool_call_update" &&
      event.toolCallId === "fixture-spawn" && event.subagentLifecycle === "completed"));
  } finally {
    driver.dispose();
  }
});

test("commandExecution: started -> tool_call, completed -> tool_call_update + command_output", () => {
  const h = makeHarness();
  h.onItem({ type: "commandExecution", id: "c1", command: "echo hi" }, false);
  h.onItem({ type: "commandExecution", id: "c1", command: "echo hi", exitCode: 0, aggregatedOutput: "hi\n" }, true);
  const kinds = h.events.map((e) => e.kind);
  assert.deepEqual(kinds, ["tool_call", "tool_call_update", "command_output"]);
  assert.equal((h.events[0] as { status: string }).status, "in_progress");
  assert.equal((h.events[1] as { status: string }).status, "completed");
});

test("Codex reports the Assistant receipt key on the exact completed provider call", () => {
  const h = makeHarness();
  const key = "340ec764-4c57-4f9f-ac49-a6da63c401e5";
  const result = { content: [{ type: "text", text: JSON.stringify({ wollipogTranscriptReceipt: key }) }] };
  const call = { type: "mcpToolCall", server: "wollipog_assistant", tool: "session_launch" };
  h.onItem({ ...call, id: "launch" }, false);
  h.onItem({ ...call, id: "ordinary", server: "outside", result }, true);
  h.onItem({ ...call, id: "old", result: { content: [{ type: "text", text: "{}" }] } }, true);
  h.onItem({ ...call, id: "failed", result: { ...result, isError: true } }, true);
  h.onItem({ ...call, id: "launch", result }, true);
  assert.deepEqual(h.events.filter((event) => "assistantReceiptKey" in event), [
    { kind: "tool_call_update", toolCallId: "launch", status: "completed", assistantReceiptKey: key },
  ]);
});

const skillRead = (path: string) => [{ type: "read", command: `sed -n '1,260p' ${path}`, name: "SKILL.md", path }];

test("commandExecution: a pure read of a registered SKILL.md becomes a named skill row", () => {
  const h = makeHarness();
  (h.driver as any).skillPaths = new Map([["/home/u/.codex/skills/review/SKILL.md", "review"]]);
  const item = { type: "commandExecution", id: "s1", command: "sed -n '1,260p' SKILL.md", cwd: "/tmp/work",
    commandActions: skillRead("/home/u/.codex/skills/review/SKILL.md") };
  h.onItem(item, false);
  h.onItem({ ...item, exitCode: 0, aggregatedOutput: "---\nname: review\n---\n" }, true);
  h.onItem({ type: "commandExecution", id: "c1", command: "cat notes.md", cwd: "/tmp/work",
    commandActions: skillRead("/tmp/work/skills/review/SKILL.md") }, false);
  assert.deepEqual(h.events.map((event) => event.kind), ["tool_call", "tool_call_update", "command_output", "tool_call"]);
  assert.deepEqual(h.events[0], {
    kind: "tool_call", toolCallId: "s1", title: "Skill: review", toolKind: "skill", status: "in_progress",
  });
  assert.equal((h.events[1] as { status: string }).status, "completed");
  assert.equal((h.events[3] as { title: string }).title, "$ cat notes.md", "an unregistered SKILL.md stays a command");
  assert.equal((h.events[3] as { toolKind: string }).toolKind, "execute");
});

test("commandExecution: only a host-visible provider canonicalizes symlinked skill roots", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-skill-row-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "store", "review"), { recursive: true });
  writeFileSync(join(root, "store", "review", "SKILL.md"), "skill");
  mkdirSync(join(root, "skills"));
  symlinkSync(join(root, "store", "review"), join(root, "skills", "review"), process.platform === "win32" ? "junction" : "dir");
  const catalog = new Map([[join(realpathSync(join(root, "store", "review")), "SKILL.md"), "review"]]);
  const titleFor = (extra: Partial<DriverOptions>) => {
    const h = makeHarness(extra);
    (h.driver as any).skillPaths = catalog;
    h.onItem({ type: "commandExecution", id: "s", command: "cat SKILL.md", cwd: root,
      commandActions: skillRead(join(root, "skills", "review", "SKILL.md")) }, false);
    return (h.events[0] as { title: string }).title;
  };
  assert.equal(titleFor({ context: { kind: "native" } }), "Skill: review");
  assert.equal(titleFor({ context: { kind: "native" }, isolation: { backend: "container" } as DriverOptions["isolation"] }),
    "$ cat SKILL.md", "a container path must not be resolved against the runner's filesystem");
  assert.equal(titleFor({ context: { kind: "wsl", distro: "Ubuntu" } }), "$ cat SKILL.md");
});

test("userMessage: explicit skill inputs become one named skill row each", () => {
  const h = makeHarness();
  const item = { type: "userMessage", id: "u1", clientId: null, content: [
    { type: "text", text: "run it", text_elements: [] },
    { type: "skill", name: "deploy-check", path: "/s/deploy-check/SKILL.md" },
    { type: "skill", name: "review", path: "/s/review/SKILL.md" },
  ] };
  h.onItem(item, false);
  h.onItem(item, true);
  assert.deepEqual(h.events, [
    { kind: "tool_call", toolCallId: "u1:skill:0", title: "Skill: deploy-check", toolKind: "skill", status: "completed" },
    { kind: "tool_call", toolCallId: "u1:skill:1", title: "Skill: review", toolKind: "skill", status: "completed" },
  ]);
});

test("skills/list keeps one bounded lookup in flight and coalesces skills/changed into one rerun", async () => {
  const h = makeHarness();
  const requests: Array<{ method: string; params: any; deadlineAt: number; resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  const peer = {
    requestWithDeadline: (method: string, params: any, deadlineAt: number) =>
      new Promise((resolve, reject) => requests.push({ method, params, deadlineAt, resolve, reject })),
  };
  (h.driver as any).peer = peer;
  const before = Date.now();
  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  assert.deepEqual(requests.map(({ method, params }) => [method, params]), [["skills/list", { cwds: ["/tmp/work"] }]]);
  assert.ok(requests[0]!.deadlineAt > before && requests[0]!.deadlineAt <= Date.now() + 30_000,
    "an unanswered lookup cannot stay pending forever");
  const listed = (name: string) => ({ data: [{ cwd: "/tmp/work", errors: [], skills: [
    { name, path: `/s/${name}/SKILL.md`, scope: "user", enabled: true },
  ] }] });

  const changed = notificationHandlers(h.driver).get("skills/changed")!;
  for (let i = 0; i < 50; i++) changed({});
  await nextTask();
  assert.equal(requests.length, 1, "a notification storm does not stack requests");
  requests[0]!.resolve(listed("first"));
  await nextTask();
  assert.deepEqual([...(h.driver as any).skillPaths], [["/s/first/SKILL.md", "first"]]);
  assert.equal(requests.length, 2, "invalidations during the lookup rerun it exactly once");
  requests[1]!.resolve(listed("fresh"));
  await nextTask();
  assert.deepEqual([...(h.driver as any).skillPaths], [["/s/fresh/SKILL.md", "fresh"]]);
  assert.equal(requests.length, 2);

  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  requests[2]!.reject({ code: -32002, message: "request deadline exceeded (skills/list)", requestTimeout: true });
  await nextTask();
  assert.deepEqual([...(h.driver as any).skillPaths], [["/s/fresh/SKILL.md", "fresh"]],
    "a failed or timed-out lookup keeps the last known catalog");
  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  assert.equal(requests.length, 4, "a settled failure does not block later lookups");

  const replacement = { requestWithDeadline: peer.requestWithDeadline };
  (h.driver as any).peer = replacement;
  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  assert.equal(requests.length, 5, "a restarted server gets its own lookup");
  requests[3]!.resolve(listed("old-server"));
  requests[4]!.resolve(listed("new-server"));
  await nextTask();
  assert.deepEqual([...(h.driver as any).skillPaths], [["/s/new-server/SKILL.md", "new-server"]],
    "a replaced server's response is dropped");
});

function commandHarness() {
  const h = makeHarness({
    codexPrompts: [
      { name: "review", description: "Review a change", argumentHint: "<file>", body: "Review $1 carefully." },
      { name: "summarize", body: "Summarize the branch." },
    ],
  });
  const reported: unknown[] = [];
  (h.driver as any).cb.onSessionCommands = (commands: unknown) => reported.push(commands);
  const turns: any[] = [];
  const skills = [
    { name: "review", path: "/u/.codex/skills/review/SKILL.md", enabled: true, description: "Review skill" },
    { name: "deploy-check", path: "/u/.codex/skills/deploy-check/SKILL.md", enabled: true, description: "Check a deploy" },
  ];
  (h.driver as any).threadId = "thread-commands";
  (h.driver as any).peer = {
    requestWithDeadline: async () => ({ data: [{ cwd: "/tmp/work", errors: [], skills }] }),
    request: async (method: string, params: any) => {
      if (method === "turn/start") turns.push(params.input);
      return { turn: { id: `turn-${turns.length}` } };
    },
  };
  const run = async (turn: Promise<unknown>) => {
    await nextTask();
    (h.driver as any).settleTurn("end_turn");
    return turn;
  };
  return { ...h, reported, turns, run };
}

test("the command catalog lists prompts as User and skills as Skill, reporting only changes", async () => {
  const h = commandHarness();
  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  await nextTask();
  const expected = [
    { name: "review", source: "user", description: "Review a change", argumentHint: "<file>" },
    { name: "summarize", source: "user" },
    { name: "review", source: "skill", description: "Review skill" },
    { name: "deploy-check", source: "skill", description: "Check a deploy" },
  ];
  assert.deepEqual(h.reported, [expected]);
  assert.deepEqual(h.driver.sessionCommands(), expected);
  notificationHandlers(h.driver).get("skills/changed")!({});
  await nextTask();
  await nextTask();
  assert.equal(h.reported.length, 1, "an unchanged catalog is not reported again");
});

test("invoked prompts send expanded text and skills send $name text with the skill item", async () => {
  const h = commandHarness();
  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  await nextTask();
  const prompt = h.driver.prepareCommand!({
    commandName: "review", argumentText: "src/app.ts", executionMode: "passthrough", commandSource: "user",
  });
  assert.equal(await h.run(h.driver.invokeCommand!(prompt)), "end_turn");
  const skill = h.driver.prepareCommand!({
    commandName: "review", argumentText: " pr 42 ", executionMode: "passthrough", commandSource: "skill",
  });
  assert.equal(await h.run(h.driver.invokeCommand!(skill)), "end_turn");
  const bareSkill = h.driver.prepareCommand!({
    commandName: "deploy-check", argumentText: "", executionMode: "passthrough", commandSource: "skill",
  });
  assert.equal(await h.run(h.driver.invokeCommand!(bareSkill)), "end_turn");
  assert.deepEqual(h.turns, [
    [{ type: "text", text: "Review src/app.ts carefully." }],
    [{ type: "text", text: "$review pr 42" }, { type: "skill", name: "review", path: "/u/.codex/skills/review/SKILL.md" }],
    [{ type: "text", text: "$deploy-check" }, { type: "skill", name: "deploy-check", path: "/u/.codex/skills/deploy-check/SKILL.md" }],
  ]);
  assert.throws(() => h.driver.invokeCommand!(prompt), /not prepared/, "a prepared command is single-use");
});

test("command preparation rejects unknown, mismatched, and structured commands", async () => {
  const h = commandHarness();
  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  await nextTask();
  const prepare = (commandName: string, commandSource?: any, executionMode: any = "passthrough") =>
    () => h.driver.prepareCommand!({ commandName, argumentText: "", executionMode, commandSource });
  assert.throws(prepare("missing"), /unknown Codex command/);
  assert.throws(prepare("deploy-check", "user"), /unknown Codex command/, "a skill is not a user prompt");
  assert.throws(prepare("summarize", "skill"), /unknown Codex command/, "a prompt is not a skill");
  assert.throws(prepare("review", "user", "structured"), /does not support structured/);
});

test("a legacy slash prompt resolves prompts before same-named skills and leaves unknown names literal", async () => {
  const h = commandHarness();
  (h.driver as any).refreshSkillCatalog();
  await nextTask();
  await nextTask();
  await h.run(h.driver.prompt("a.ts", [], "review"));
  await h.run(h.driver.prompt("now", [], "deploy-check"));
  await h.run(h.driver.prompt("x", [], "unknown"));
  assert.deepEqual(h.turns, [
    [{ type: "text", text: "Review a.ts carefully." }],
    [{ type: "text", text: "$deploy-check now" }, { type: "skill", name: "deploy-check", path: "/u/.codex/skills/deploy-check/SKILL.md" }],
    [{ type: "text", text: "/unknown x" }],
  ]);
});

test("a skills/list transport that throws synchronously never fails thread start", async () => {
  const h = makeHarness();
  (h.driver as any).peer = {
    request: async () => ({ thread: { id: "fresh-1" } }),
    requestWithDeadline: () => { throw new Error("transport closed"); },
  };
  assert.equal(await h.driver.newSession("/fresh"), "fresh-1");
  await nextTask();
  assert.equal((h.driver as any).skillCatalogPeer, null, "the failed lookup settles so later ones can run");
});

test("commandExecution: a catalog arriving mid-command retitles the row as the skill", () => {
  const h = makeHarness();
  const item = { type: "commandExecution", id: "late", command: "cat SKILL.md", cwd: "/tmp/work",
    commandActions: skillRead("/home/u/.codex/skills/review/SKILL.md") };
  h.onItem(item, false);
  (h.driver as any).skillPaths = new Map([["/home/u/.codex/skills/review/SKILL.md", "review"]]);
  h.onItem({ ...item, exitCode: 0 }, true);
  assert.deepEqual(h.events, [
    { kind: "tool_call", toolCallId: "late", title: "$ cat SKILL.md", toolKind: "execute", status: "in_progress" },
    { kind: "tool_call", toolCallId: "late", title: "Skill: review", toolKind: "skill", status: "completed", exitCode: 0 },
  ]);
});

test("commandExecution: a nonzero exit remains failed even with a completed lifecycle", () => {
  const h = makeHarness();
  h.onItem({ type: "commandExecution", id: "failed", command: "false" }, false);
  h.onItem({
    type: "commandExecution", id: "failed", command: "false", status: "completed", exitCode: 1,
  }, true);
  assert.equal((h.events[1] as { kind: string }).kind, "tool_call_update");
  assert.equal((h.events[1] as { status: string }).status, "failed");
});

test("commandExecution carries the provider's exit code on its completed tool event only (#2456)", () => {
  const h = makeHarness();
  h.onItem({ type: "commandExecution", id: "make", command: "make", exitCode: null }, false);
  h.onItem({
    type: "commandExecution", id: "make", command: "make", status: "failed", exitCode: 2,
    aggregatedOutput: "make: *** No rule to make target 'all'.  Stop.\n",
  }, true);
  assert.deepEqual(h.events.slice(0, 2), [
    { kind: "tool_call", toolCallId: "make", title: "$ make", toolKind: "execute", status: "in_progress" },
    { kind: "tool_call_update", toolCallId: "make", status: "failed", exitCode: 2 },
  ]);

  // A first sighting that is already complete states the code on its tool_call; so does a skill row.
  h.events.length = 0;
  h.onItem({ type: "commandExecution", id: "once", command: "false", exitCode: 1 }, true);
  (h.driver as any).skillPaths = new Map([["/home/u/.codex/skills/review/SKILL.md", "review"]]);
  h.onItem({ type: "commandExecution", id: "skill", command: "cat SKILL.md", cwd: "/tmp/work", exitCode: 1,
    commandActions: skillRead("/home/u/.codex/skills/review/SKILL.md") }, true);
  assert.deepEqual(h.events.map((event) => event.kind === "tool_call" ? [event.toolCallId, event.exitCode] : null), [
    ["once", 1],
    ["skill", 1],
  ]);

  // Anything other than an integer is not an exit code.
  for (const exitCode of [1.5, "1", Number.NaN]) {
    h.events.length = 0;
    h.onItem({ type: "commandExecution", id: `bad-${String(exitCode)}`, command: "x", exitCode, status: "failed" }, true);
    assert.equal("exitCode" in h.events[0]!, false, String(exitCode));
  }
});

test("fileChange -> a file_edit per change + a tool_call", () => {
  const h = makeHarness();
  h.onItem({ type: "fileChange", id: "f1", changes: [{ path: "a.ts", diff: "@@" }, { path: "b.ts" }] }, true);
  const kinds = h.events.map((e) => e.kind);
  assert.deepEqual(kinds, ["file_edit", "file_edit", "tool_call"]);
});

test("agentMessage completed -> agent_message; reasoning -> agent_thought; todoList -> plan", () => {
  const h = makeHarness();
  h.onItem({ type: "agentMessage", id: "m1", text: "done" }, true);
  h.onItem({ type: "reasoning", id: "r1", text: "thinking" }, true);
  h.onItem({ type: "todoList", id: "t1", items: [{ text: "step", status: "in_progress" }] }, true);
  assert.deepEqual(
    h.events.map((e) => e.kind),
    ["agent_message", "agent_thought", "plan"],
  );
});

test("completed async agentMessage retains its text and exposes structured questions", () => {
  const h = makeHarness();
  const message = {
    type: "agentMessage", id: "async-ask", text: "I will keep investigating.", delivery: "async",
    questions: [{ title: "Which path should I use?", options: ["Patch", "Replace"] }],
  };
  h.onItem(message, true);
  h.onItem(message, true);
  assert.deepEqual(h.events.map((event) => event.kind), ["agent_message", "question_request"]);
  assert.deepEqual(h.events[1], {
    kind: "question_request",
    requestId: "codex-async:async-ask",
    async: true,
    questions: [{ id: "0", question: "Which path should I use?", options: [
      { label: "Patch" }, { label: "Replace" },
    ], allowOther: true, inputFormat: "text", maxLength: 4000 }],
  });
});

for (const length of [2001, 2264, 4750, 5348, 64 * 1024]) {
  test(`an async question with ${length} characters retains its full approval context and choices`, () => {
    const h = makeHarness();
    const prefix = "Approve the reviewed change?\n\nCommit: `" + "a".repeat(40) + "`\n\n";
    const title = prefix + "Context\n".repeat(Math.ceil(length / 8)).slice(0, length - prefix.length);
    const options = ["Approve After CI Passes", "Wait"];
    h.onItem({ type: "agentMessage", id: `long-${length}`, text: title, delivery: "async",
      questions: [{ title, options }] }, true);
    assert.deepEqual(h.events.map(event => event.kind), ["agent_message", "question_request"]);
    const question = h.events.find(event => event.kind === "question_request");
    assert.equal(question?.kind, "question_request");
    if (question?.kind !== "question_request") assert.fail("expected the long question to remain answerable");
    assert.equal(question.questions[0]!.question, title, "approval context must never be truncated");
    assert.deepEqual(question.questions[0]!.options, options.map(label => ({ label })));
    assert.equal(question.questions[0]!.allowOther, true);
    assert.equal(question.requestId, `codex-async:long-${length}`);
  });
}

test("an async question exceeding the supported context bound remains a compatibility failure", () => {
  const h = makeHarness();
  h.onItem({ type: "agentMessage", id: "oversized-question", text: "Context is too large.", delivery: "async",
    questions: [{ title: "a".repeat(64 * 1024 + 1), options: ["Approve", "Wait"] }] }, true);
  assert.deepEqual(h.events.map(event => event.kind), ["agent_message", "error"]);
  assert.ok(h.stderr.some((line) => /async question.*reason=title_length index=0/.test(line)));
});

// Codex's async question contract sets no upper bound on the question count (#3724); the blocking
// requestUserInput limit of three must not leak into this path.
for (const count of [4, 20]) {
  test(`a Codex async message with ${count} questions surfaces every question in order`, () => {
    const h = makeHarness();
    const questions = Array.from({ length: count }, (_, index) => ({
      title: `Authorize decision ${index + 1}?`, options: ["Approve (Recommended)", "Hold"],
    }));
    h.onItem({ type: "agentMessage", id: `many-${count}`, text: "Several decisions.", delivery: "async", questions }, true);
    assert.deepEqual(h.events.map(event => event.kind), ["agent_message", "question_request"]);
    const request = h.events[1];
    if (request?.kind !== "question_request") assert.fail("expected an answerable async question card");
    assert.deepEqual(request.questions.map(question => [question.id, question.question]),
      questions.map((question, index) => [String(index), question.title]));
    assert.equal(h.stderr.length, 0);
  });
}

test("a Codex async message above the defensive question cap stays a compatibility failure that names the count", () => {
  const h = makeHarness();
  const questions = Array.from({ length: 21 }, (_, index) => ({ title: `Decision ${index + 1}?`, options: ["Yes"] }));
  h.onItem({ type: "agentMessage", id: "too-many", text: "Too many decisions.", delivery: "async", questions }, true);
  assert.deepEqual(h.events.map(event => event.kind), ["agent_message", "error"]);
  assert.ok(h.stderr.some((line) => /async question.*reason=question_count count=21/.test(line)));
});

test("a subagent's async question stays a compatibility failure that names its origin", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "root";
  (h.driver as any).subagentToolByThread.set("child", "spawn");
  (h.driver as any).onItem({ type: "agentMessage", id: "child-ask", text: "Child decision.", delivery: "async",
    questions: [{ title: "Proceed?", options: ["Yes"] }] }, true, "child");
  assert.deepEqual(h.events.map(event => event.kind), ["agent_message", "error"]);
  assert.ok(h.stderr.some((line) => /async question.*reason=subagent/.test(line)));
});

test("a later Codex turn may reuse an async message item id", async () => {
  const h = makeHarness();
  const message = { type: "agentMessage", id: "ask", text: "First turn", delivery: "async",
    questions: [{ title: "First question?", options: ["Patch"] }] };
  h.onItem(message, true);
  (h.driver as any).threadId = "thread-reused-item";
  (h.driver as any).peer = { request: async () => ({ turn: { id: "second-turn" } }) };
  const turn = h.driver.prompt("continue");
  await nextTask();
  h.onItem({ ...message, text: "Second turn", questions: [{ title: "Second question?", options: ["Replace"] }] }, true);
  h.driver.cancel();
  await turn;
  assert.deepEqual(h.events.filter((event) => event.kind === "question_request").map((event) =>
    event.questions[0]?.question), ["First question?", "Second question?"]);
});

test("unsupported async question payload reports compatibility failure without an answer card", () => {
  const h = makeHarness();
  h.onItem({ type: "agentMessage", id: "unsupported-ask", text: "Please decide.", delivery: "async",
    questions: [{ title: "Where?", options: [{ label: "Invalid shape" }] }] }, true);
  assert.deepEqual(h.events.map((event) => event.kind), ["agent_message", "error"]);
  assert.match((h.events[1] as { message: string }).message, /cannot safely answer/);
  assert.equal((h.events[1] as { nonFatal?: true }).nonFatal, true, "a rejected question is not a failed turn (#3806)");
  assert.ok(h.stderr.some((line) => /async question.*reason=option_shape index=0/.test(line)));
});

const REJECTED_ASK = { type: "agentMessage", id: "rejected-ask", text: "Please decide.", delivery: "async",
  questions: [{ title: "Where?", options: [{ label: "Invalid shape" }] }] };

test("a rejected async question in an open root turn steers the agent and reports a non-fatal notice (#3806)", async () => {
  const h = makeHarness();
  const calls: Array<{ method: string; params: any }> = [];
  activateSteer(h.driver, async (method, params) => {
    calls.push({ method, params });
    return { turnId: "provider-turn-steer" };
  });
  h.onItem(REJECTED_ASK, true);
  await waitForCondition(() => h.events.some((event) => event.kind === "error"));
  assert.deepEqual(calls.map((call) => call.method), ["turn/steer"]);
  assert.equal(calls[0]!.params.expectedTurnId, "provider-turn-steer");
  assert.equal(calls[0]!.params.clientUserMessageId, "wollipog-async-question-rejected:rejected-ask");
  assert.match(calls[0]!.params.input[0].text, /could not show your async question.*reason: option_shape index=0.*normal message/);
  assert.deepEqual(h.events.find((event) => event.kind === "error"), {
    kind: "error",
    nonFatal: true,
    message: "Codex asked a question Wollipog can't show as an answer card. Wollipog asked the agent to repeat it in a normal message.",
  });
});

test("a refused steer leaves the user-facing guidance to ask the agent and logs why", async () => {
  const h = makeHarness();
  activateSteer(h.driver, async () => { throw new Error("turn already completed"); });
  h.onItem(REJECTED_ASK, true);
  await waitForCondition(() => h.events.some((event) => event.kind === "error"));
  const notice = h.events.find((event) => event.kind === "error") as { message: string; nonFatal?: true };
  assert.equal(notice.nonFatal, true);
  assert.match(notice.message, /Ask the agent to repeat the question in a normal message\.$/);
  assert.ok(h.stderr.some((line) => /could not tell Codex its async question was not shown item=rejected-ask outcome=rejected/.test(line)));
});

test("a subagent's rejected async question never steers the root turn", async () => {
  const h = makeHarness();
  const methods: string[] = [];
  activateSteer(h.driver, async (method) => {
    methods.push(method);
    return { turnId: "provider-turn-steer" };
  });
  (h.driver as any).subagentToolByThread.set("child", "spawn");
  (h.driver as any).onItem({ ...REJECTED_ASK, id: "child-rejected" }, true, "child");
  await nextTask();
  assert.deepEqual(methods, []);
  const notice = h.events.find((event) => event.kind === "error") as { message: string; nonFatal?: true };
  assert.equal(notice.nonFatal, true);
  assert.match(notice.message, /Ask the agent to repeat/);
});

test("structured Codex collaboration items expose recursive live subagent output and lifecycle", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "root-thread";
  const notifications = notificationHandlers(h.driver);

  notifications.get("item/started")!({
    threadId: "root-thread",
    item: {
      type: "collabAgentToolCall",
      id: "spawn-outer",
      tool: "spawnAgent",
      status: "inProgress",
      senderThreadId: "root-thread",
      receiverThreadIds: ["child-thread"],
      prompt: "Inspect parser behavior",
      agentsStates: { "child-thread": { status: "pendingInit" } },
    },
  });
  notifications.get("item/completed")!({
    threadId: "child-thread",
    item: { type: "agentMessage", id: "child-message", text: "Inspecting parser events." },
  });
  notifications.get("item/reasoning/summaryTextDelta")!({
    threadId: "child-thread",
    turnId: "child-turn",
    itemId: "child-reasoning",
    summaryIndex: 0,
    delta: "Checking nested behavior.",
  });
  notifications.get("item/completed")!({
    threadId: "child-thread",
    item: {
      type: "collabAgentToolCall",
      id: "spawn-inner",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "child-thread",
      receiverThreadIds: ["grandchild-thread"],
      prompt: "Check nested attribution",
      agentsStates: { "grandchild-thread": { status: "running" } },
    },
  });
  notifications.get("item/started")!({
    threadId: "grandchild-thread",
    item: { type: "commandExecution", id: "grandchild-command", command: "pnpm test" },
  });
  notifications.get("item/completed")!({
    threadId: "grandchild-thread",
    item: {
      type: "commandExecution",
      id: "grandchild-command",
      command: "pnpm test",
      status: "completed",
      aggregatedOutput: "passed",
    },
  });
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "grandchild-thread",
    tokenUsage: {
      last: { inputTokens: 9, outputTokens: 4, cachedInputTokens: 2, cacheCreationInputTokens: 1, reasoningOutputTokens: 2 },
      total: { inputTokens: 9, outputTokens: 4, cachedInputTokens: 2, cacheCreationInputTokens: 1, reasoningOutputTokens: 2 },
    },
  });
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "grandchild-thread",
    tokenUsage: {
      last: { inputTokens: 11, outputTokens: 5, cachedInputTokens: 3, cacheCreationInputTokens: 2, reasoningOutputTokens: 3 },
      total: { inputTokens: 20, outputTokens: 9, cachedInputTokens: 5, cacheCreationInputTokens: 3, reasoningOutputTokens: 5 },
    },
  });
  const liveGrandchildUsage = h.events.filter((event) => event.kind === "token_usage");
  assert.deepEqual(liveGrandchildUsage, [
    {
      kind: "token_usage",
      inputTokens: 9,
      outputTokens: 4,
      cachedInputTokens: 2,
      cacheCreationInputTokens: 1,
      reasoningOutputTokens: 2,
      parentToolUseId: childItemId("child-thread", "spawn-inner"),
       pricingContext: { requestInputTokens: 9, serviceTier: "default" }, independentUsage: true, model: "<unknown-subagent>",
    },
    {
      kind: "token_usage",
      inputTokens: 11,
      outputTokens: 5,
      cachedInputTokens: 3,
      cacheCreationInputTokens: 2,
      reasoningOutputTokens: 3,
      parentToolUseId: childItemId("child-thread", "spawn-inner"),
       pricingContext: { requestInputTokens: 11, serviceTier: "default" }, independentUsage: true, model: "<unknown-subagent>",
    },
  ], "subagent usage is attributed and visible before the child turn settles");
  // App Server can replay the same cumulative update around transport recovery. The cumulative
  // counter makes this exact duplicate idempotent without mistaking two equal-sized responses.
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "grandchild-thread",
    tokenUsage: {
      last: { inputTokens: 11, outputTokens: 5, cachedInputTokens: 3, cacheCreationInputTokens: 2, reasoningOutputTokens: 3 },
      total: { inputTokens: 20, outputTokens: 9, cachedInputTokens: 5, cacheCreationInputTokens: 3, reasoningOutputTokens: 5 },
    },
  });
  notifications.get("turn/completed")!({
    threadId: "grandchild-thread",
    turn: { id: "grandchild-turn", status: "completed" },
  });
  notifications.get("item/completed")!({
    threadId: "root-thread",
    item: {
      type: "collabAgentToolCall",
      id: "wait-outer",
      tool: "wait",
      status: "completed",
      senderThreadId: "root-thread",
      receiverThreadIds: ["child-thread"],
      agentsStates: { "child-thread": { status: "completed", message: "Parser audit complete." } },
    },
  });
  notifications.get("item/completed")!({
    threadId: "unrelated-thread",
    item: { type: "agentMessage", id: "private-other-thread", text: "must not cross sessions" },
  });

  assert.deepEqual(h.events[0], {
    kind: "tool_call",
    toolCallId: "spawn-outer",
    title: "Agent: Inspect parser behavior",
    toolKind: "agent",
    status: "pending",
    subagentLifecycle: "starting",
  });
  const childMessageId = childItemId("child-thread", "child-message");
  const innerSpawnId = childItemId("child-thread", "spawn-inner");
  assert.deepEqual(h.events.find((event) => event.kind === "agent_message" && event.messageId === childMessageId), {
    kind: "agent_message",
    text: "Inspecting parser events.",
    messageId: childMessageId,
    final: true,
    parentToolUseId: "spawn-outer",
  });
  assert.deepEqual(h.events.find((event) => event.kind === "agent_thought"), {
    kind: "agent_thought",
    text: "Checking nested behavior.",
    messageId: childItemId("child-thread", "child-reasoning"),
    parentToolUseId: "spawn-outer",
  });
  assert.deepEqual(h.events.find((event) => event.kind === "tool_call" && event.toolCallId === innerSpawnId), {
    kind: "tool_call",
    toolCallId: innerSpawnId,
    title: "Agent: Check nested attribution",
    toolKind: "agent",
    status: "in_progress",
    parentToolUseId: "spawn-outer",
    subagentLifecycle: "running",
  });
  assert.deepEqual(h.events.find((event) => event.kind === "command_output"), {
    kind: "command_output",
    text: "passed",
    parentToolUseId: innerSpawnId,
  });
  assert.ok(h.events.some((event) => event.kind === "tool_call_update" &&
    event.toolCallId === "spawn-outer" && event.subagentLifecycle === "completed"));
  assert.equal(h.events.filter((event) => event.kind === "token_usage").length, 2,
    "replayed and settled child updates add no duplicate usage");
  assert.equal(h.events.some((event) => event.kind === "agent_message" && event.text.includes("must not cross")), false);
});

test("multiplexed child item ids cannot collide with root item ids", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "root-thread";
  const notifications = notificationHandlers(h.driver);
  notifications.get("item/started")!({
    threadId: "root-thread",
    item: { type: "commandExecution", id: "shared-counter", command: "root command" },
  });
  notifications.get("item/completed")!({
    threadId: "root-thread",
    item: {
      type: "collabAgentToolCall",
      id: "spawn-child",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "root-thread",
      receiverThreadIds: ["child-thread"],
      agentsStates: { "child-thread": { status: "running" } },
    },
  });
  notifications.get("item/started")!({
    threadId: "child-thread",
    item: { type: "commandExecution", id: "shared-counter", command: "child command" },
  });

  const calls = h.events.filter((event) => event.kind === "tool_call" && event.toolKind === "execute");
  assert.deepEqual(calls.map((event) => ({ id: event.toolCallId, parent: event.parentToolUseId })), [
    { id: "shared-counter", parent: undefined },
    { id: childItemId("child-thread", "shared-counter"), parent: "spawn-child" },
  ]);
});

test("resume collaboration re-admits a durable child after driver restart", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "root-thread";
  const notifications = notificationHandlers(h.driver);
  notifications.get("item/completed")!({
    threadId: "root-thread",
    item: {
      type: "collabAgentToolCall",
      id: "resume-child",
      tool: "resumeAgent",
      status: "completed",
      senderThreadId: "root-thread",
      receiverThreadIds: ["durable-child-thread"],
      agentsStates: { "durable-child-thread": { status: "running" } },
    },
  });
  notifications.get("item/completed")!({
    threadId: "durable-child-thread",
    item: { type: "agentMessage", id: "resumed-output", text: "Continued after restart." },
  });

  assert.deepEqual(h.events[0], {
    kind: "tool_call",
    toolCallId: "resume-child",
    title: "Resume Agent",
    toolKind: "agent",
    status: "in_progress",
    subagentLifecycle: "running",
  });
  assert.deepEqual(h.events[1], {
    kind: "agent_message",
    text: "Continued after restart.",
    messageId: childItemId("durable-child-thread", "resumed-output"),
    final: true,
    parentToolUseId: "resume-child",
  });
});

test("subagent turn notifications cannot replace or settle the parent turn", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "root-thread";
  (h.driver as any).turnId = "root-turn";
  const notifications = notificationHandlers(h.driver);
  notifications.get("item/completed")!({
    threadId: "root-thread",
    item: {
      type: "collabAgentToolCall",
      id: "spawn-child",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "root-thread",
      receiverThreadIds: ["child-thread"],
      agentsStates: { "child-thread": { status: "running" } },
    },
  });
  let settled = false;
  (h.driver as any).turnResolve = () => { settled = true; };
  notifications.get("turn/started")!({ threadId: "child-thread", turn: { id: "child-turn" } });
  notifications.get("turn/completed")!({ threadId: "child-thread", turn: { id: "child-turn", status: "completed" } });
  await nextTask();
  assert.equal((h.driver as any).turnId, "root-turn");
  assert.equal(settled, false);
});

test("an admitted child turn failure updates only that subagent lifecycle", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "root-thread";
  (h.driver as any).turnId = "root-turn";
  const notifications = notificationHandlers(h.driver);
  notifications.get("item/completed")!({
    threadId: "root-thread",
    item: {
      type: "collabAgentToolCall",
      id: "spawn-child",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "root-thread",
      receiverThreadIds: ["child-thread"],
      agentsStates: { "child-thread": { status: "running" } },
    },
  });
  let settled = false;
  (h.driver as any).turnResolve = () => { settled = true; };
  notifications.get("turn/failed")!({ threadId: "child-thread", error: { message: "child failed" } });
  await nextTask();

  assert.ok(h.events.some((event) => event.kind === "tool_call_update" &&
    event.toolCallId === "spawn-child" && event.subagentLifecycle === "failed"));
  assert.equal((h.driver as any).turnId, "root-turn");
  assert.equal(settled, false);
  assert.equal(h.events.some((event) => event.kind === "error"), false,
    "a child failure does not become the foreground turn error");
});

test("numeric app-server item identities normalize to safe distinct strings", () => {
  const h = makeHarness();
  h.onItem({ type: "agentMessage", id: 17, text: "answer" }, true);
  h.onItem({ type: "commandExecution", id: 18, command: "first" }, false);
  h.onItem({ type: "commandExecution", id: 19, command: "second" }, false);
  assert.deepEqual(h.events[0], {
    kind: "agent_message",
    text: "answer",
    messageId: "item-17",
    final: true,
  });
  assert.deepEqual(h.events.filter((event) => event.kind === "tool_call").map((event) => event.toolCallId), [
    "item-18",
    "item-19",
  ]);
});

test("resolvePermission writes accept on allow, decline on deny (command approval)", () => {
  const h = makeHarness();
  const seen: unknown[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pending: Map<string, any> = (h.driver as any).pendingApprovals;
  const cmd = "item/commandExecution/requestApproval";
  pending.set("req-1", { method: cmd, params: { command: "ls" }, resolve: (d: unknown) => seen.push(d) });
  h.driver.resolvePermission("req-1", "allow");
  assert.deepEqual(seen, [{ decision: "accept" }]);
  assert.equal(pending.has("req-1"), false);

  pending.set("req-2", { method: cmd, params: { command: "ls" }, resolve: (d: unknown) => seen.push(d) });
  h.driver.resolvePermission("req-2", "deny");
  assert.deepEqual(seen[1], { decision: "decline" });
});

test("a newer provider request cancels the previous parked approval and keeps unique fallback ids", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });
  const approve = requests.get("item/commandExecution/requestApproval")!;

  const first = approve({ turnId: "turn-fallback", command: "one" });
  const second = approve({ turnId: "turn-fallback", command: "two" });
  assert.deepEqual(await first, { decision: "cancel" });
  assert.deepEqual(
    h.events.filter((event) => event.kind === "permission_request").map((event) => event.requestId),
    ["turn-fallback:1", "turn-fallback:2"],
  );

  assert.equal(h.driver.resolvePermission("turn-fallback:1", "allow"), false);
  assert.equal(h.driver.resolvePermission("turn-fallback:2", "allow"), true);
  assert.deepEqual(await second, { decision: "accept" });
});

test("a repeated provider approval id cancels the replaced parked RPC", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });
  const approve = requests.get("item/commandExecution/requestApproval")!;

  const replaced = approve({ approvalId: "duplicate", command: "old" });
  const current = approve({ approvalId: "duplicate", command: "new" });
  assert.deepEqual(await replaced, { decision: "cancel" });
  assert.equal(h.driver.resolvePermission("duplicate", "allow"), true);
  assert.deepEqual(await current, { decision: "accept" });
});

const cfg = (permissionMode: string, extra: Partial<SessionConfig> = {}): SessionConfig =>
  ({ permissionMode, ...extra }) as SessionConfig;
const MANAGED_PROTECTIONS = [{ worktreePath: "/w", repoPath: "/repo" }];

function managedGitFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-app-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoPath = join(root, "repo");
  const worktreePath = join(root, "worktree");
  const commonGitDir = join(repoPath, ".git");
  const worktreeGitDir = join(commonGitDir, "worktrees", "worktree");
  const gitRoots = [worktreeGitDir, ...["objects", "refs", "logs"].map((name) => join(commonGitDir, name))];
  for (const path of [worktreePath, ...gitRoots]) mkdirSync(path, { recursive: true });
  writeFileSync(join(worktreePath, ".git"), `gitdir: ${worktreeGitDir}\n`);
  return { repoPath, worktreePath, gitRoots };
}

test("command approvals expose and deliver every stable provider decision", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });
  const pending = requests.get("item/commandExecution/requestApproval")!({ command: "pnpm test" }, "command-choice");
  const event = h.events.at(-1);
  assert.equal(event?.kind, "permission_request");
  if (event?.kind !== "permission_request") assert.fail("expected a permission request");
  assert.deepEqual(event.options, [
    { optionId: "accept", name: "Allow Once", kind: "allow_once" },
    { optionId: "acceptForSession", name: "Allow for Session", kind: "allow_always" },
    { optionId: "decline", name: "Reject", kind: "reject_once" },
    { optionId: "cancel", name: "Cancel", kind: "cancel" },
  ]);
  assert.equal(h.driver.resolvePermission("command-choice", "acceptForSession"), true);
  assert.deepEqual(await pending, { decision: "acceptForSession" });
});

test("managed-worktree command approvals are refused before automatic or human authorization", async () => {
  const worktreePath = "/runner/worktrees/session/managed";
  const h = makeHarness({
    cwd: worktreePath,
    managedWorktreeProtections: () => [{ worktreePath, repoPath: "/projects/repo" }],
  });
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) =>
      requests.set(method, handler),
    onNotification: () => {},
  });

  const response = await requests.get("item/commandExecution/requestApproval")!({
    command: `git -C /projects/repo worktree remove ${worktreePath}`,
  }, "managed-remove");
  assert.deepEqual(response, { decision: "decline" });
  assert.equal(h.events.length, 0, "the non-overridable refusal never creates an approval card");
  assert.match(h.stderr.at(-1) ?? "", /Use discard_worktree/);

  const argvResponse = await requests.get("item/commandExecution/requestApproval")!({
    command: ["rm", "-rf", worktreePath],
  }, "managed-remove-argv");
  assert.deepEqual(argvResponse, { decision: "decline" });
});

test("Orchestrator command approvals protect another session's worktree from an unrelated cwd", async () => {
  const repoPath = "/projects/repo";
  const worktreePath = "/runner/worktrees/child-session/managed";
  const cwd = "/projects/orchestrator";
  const h = makeHarness({
    cwd,
    config: cfg("orchestrator"),
    orchestrator: { strictProjectIsolation: false },
    managedWorktreeProtections: () => [
      { worktreePath: "/runner/worktrees/another-session/managed", repoPath },
      { worktreePath, repoPath },
    ],
  });
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) =>
      requests.set(method, handler),
    onNotification: () => {},
  });
  const approve = requests.get("item/commandExecution/requestApproval")!;

  const removal = approve({
    command: `git -C ${repoPath} worktree remove ${worktreePath}`,
    cwd,
  }, "other-session-remove");
  assert.equal(h.events.length, 0, "the veto must run before an approval card can be created");
  assert.deepEqual(await removal, { decision: "decline" });
  assert.match(h.stderr.at(-1) ?? "", /Use discard_worktree/);

  const readOnly = approve({ command: `git -C ${repoPath} status --short`, cwd }, "repo-status");
  const event = h.events.at(-1);
  assert.equal(event?.kind, "permission_request", "read-only access must reach ordinary approval");
  assert.equal(h.driver.resolvePermission("repo-status", "accept"), true);
  assert.deepEqual(await readOnly, { decision: "accept" });
});

test("Codex tool user input keeps the provider request id and returns native answers", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });

  const pending = requests.get("item/tool/requestUserInput")!({
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    isBlocking: true,
    questions: [
      {
        id: "framework",
        header: "Framework",
        question: "Which framework should I use?",
        isOther: true,
        options: [{ label: "React", description: "Use React" }],
      },
      {
        id: "token",
        header: "Token",
        question: "Enter the temporary token",
        isOther: true,
        isSecret: true,
        options: null,
      },
    ],
  }, 701);

  assert.deepEqual(h.events.at(-1), {
    kind: "question_request",
    requestSource: "provider_question",
    requestId: "701",
    questions: [
      {
        id: "framework",
        header: "Framework",
        question: "Which framework should I use?",
        options: [{ label: "React", description: "Use React" }],
        allowOther: true,
        inputFormat: "text",
        maxLength: 4000,
      },
      {
        id: "token",
        header: "Token",
        question: "Enter the temporary token",
        options: [],
        allowOther: true,
        inputFormat: "text",
        maxLength: 4000,
        secret: true,
      },
    ],
  });
  assert.equal(h.driver.answerQuestion("provider-item-id", { framework: "React" }), false);
  assert.equal(h.driver.answerQuestion("701", { framework: "React", token: "secret" }), true);
  assert.deepEqual(await pending, {
    answers: {
      framework: { answers: ["React"] },
      token: { answers: ["secret"] },
    },
  });

  const freeText = requests.get("item/tool/requestUserInput")!({
    questions: [{
      id: "details",
      header: "Details",
      question: "Add details",
      isOther: true,
    }],
  }, "free-text-without-options");
  assert.equal(h.driver.answerQuestion("free-text-without-options", { details: "Ready" }), true);
  assert.deepEqual(await freeText, { answers: { details: { answers: ["Ready"] } } });

  const eventCount = h.events.length;
  assert.deepEqual(await requests.get("item/tool/requestUserInput")!({
    questions: [{
      id: "malformed",
      header: "Malformed",
      question: "Missing the schema-required option description",
      isOther: false,
      options: [{ label: "A" }],
    }],
  }, 702), { answers: {} });
  assert.equal(h.events.length, eventCount);

  for (const isOther of [false, true]) {
    const custom = requests.get("item/tool/requestUserInput")!({ questions: [{
      id: "features", header: "Features", question: "Choose features or add another",
      multiSelect: true, isOther, options: [{ label: "Audit", description: "Audit events" }],
    }] }, `custom-${isOther}`);
    assert.equal(h.driver.answerQuestion(`custom-${isOther}`, { features: "Audit, but only weekly" }), true);
    assert.deepEqual(await custom, { answers: { features: { answers: ["Audit, but only weekly"] } } });
  }
});

test("MCP form elicitation maps primitive controls and returns provider-native content", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });

  const pending = requests.get("mcpServer/elicitation/request")!({
    mode: "form",
    serverName: "Deploy MCP",
    threadId: "thread-2",
    turnId: "turn-2",
    message: "Choose deployment settings",
    requestedSchema: {
      type: "object",
      required: ["region", "confirm", "retries", "features"],
      properties: {
        region: { type: "string", title: "Region", enum: ["iad", "fra"], enumNames: ["US East", "Europe"] },
        confirm: { type: "boolean", title: "Confirm" },
        retries: { type: "integer", title: "Retries", minimum: 1, maximum: 5 },
        features: { type: "array", title: "Features", items: { anyOf: [{ const: "audit", title: "Audit Trail" }, { const: "alerts", title: "Alerts" }] }, minItems: 1, maxItems: 2 },
        note: { type: "string", title: "Note", maxLength: 120 },
      },
    },
  }, "mcp-form-9");

  const event = h.events.at(-1);
  assert.equal(event?.kind, "question_request");
  if (event?.kind !== "question_request") assert.fail("expected a structured question request");
  assert.equal(event.requestId, "mcp-form-9");
  assert.equal(event.questions[0]?.context, "Deploy MCP: Choose deployment settings");
  assert.deepEqual(event.questions.map((question) => ({
    id: question.id,
    options: question.options.map((option) => option.label),
    required: question.required,
    multiSelect: question.multiSelect,
    inputFormat: question.inputFormat,
  })), [
    { id: "region", options: ["US East", "Europe"], required: true, multiSelect: undefined, inputFormat: undefined },
    { id: "confirm", options: ["True", "False"], required: true, multiSelect: undefined, inputFormat: undefined },
    { id: "retries", options: [], required: true, multiSelect: undefined, inputFormat: "integer" },
    { id: "features", options: ["Audit Trail", "Alerts"], required: true, multiSelect: true, inputFormat: undefined },
    { id: "note", options: [], required: false, multiSelect: undefined, inputFormat: "text" },
  ]);

  assert.equal(h.driver.answerQuestion("mcp-form-9", { region: "Custom region" }), false);
  assert.match(h.stderr.at(-1)!, /cannot deliver this custom text/);
  assert.equal(h.driver.answerQuestion("mcp-form-9", {
    region: "US East",
    confirm: "True",
    retries: "3",
    features: ["Audit Trail", "Alerts"],
  }), true);
  assert.deepEqual(await pending, {
    action: "accept",
    content: { region: "iad", confirm: true, retries: 3, features: ["audit", "alerts"] },
    _meta: null,
  });
});

test("MCP all-optional forms distinguish accepting empty content from dismissal", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });
  const params = {
    mode: "form",
    serverName: "Optional MCP",
    threadId: "thread-optional",
    turnId: "turn-optional",
    message: "Optional settings",
    requestedSchema: {
      type: "object",
      properties: { note: { type: "string", title: "Note" } },
    },
  };

  const submitted = requests.get("mcpServer/elicitation/request")!(params, "mcp-empty-submit");
  assert.equal(h.driver.answerQuestion("mcp-empty-submit", {}, "submit"), true);
  assert.deepEqual(await submitted, { action: "accept", content: {}, _meta: null });

  const dismissed = requests.get("mcpServer/elicitation/request")!(params, "mcp-empty-dismiss");
  assert.equal(h.driver.answerQuestion("mcp-empty-dismiss", {}, "dismiss"), true);
  assert.deepEqual(await dismissed, { action: "cancel", content: null, _meta: null });
});

test("MCP required multi-select fields honor an explicit zero-item constraint", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });

  const pending = requests.get("mcpServer/elicitation/request")!({
    mode: "form",
    serverName: "Tags MCP",
    message: "Choose no tags",
    requestedSchema: {
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string", enum: ["A"] }, minItems: 0, maxItems: 0 },
      },
      required: ["tags"],
    },
  }, "mcp-zero-items");
  assert.equal(h.driver.answerQuestion("mcp-zero-items", { tags: [] }, "submit"), true);
  assert.deepEqual(await pending, { action: "accept", content: { tags: [] }, _meta: null });
});

test("MCP URL elicitation exposes Accept, Decline, and Cancel and uses the selected native action", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });

  const pending = requests.get("mcpServer/elicitation/request")!({
    mode: "url",
    serverName: "Payments MCP",
    threadId: "thread-3",
    message: "Authorize access in your browser",
    url: "https://example.test/authorize",
    elicitationId: "provider-elicitation",
  }, "mcp-url-5");
  assert.deepEqual(h.events.at(-1), {
    kind: "permission_request",
    requestSource: "provider_elicitation",
    requestId: "mcp-url-5",
    title: "Payments MCP requests a browser flow",
    options: [
      { optionId: "accept", name: "Accept", kind: "allow_once" },
      { optionId: "decline", name: "Decline", kind: "reject_once" },
      { optionId: "cancel", name: "Cancel", kind: "cancel" },
    ],
    context: {
      toolName: "Payments MCP",
      input: "Authorize access in your browser",
      network: "https://example.test/authorize",
    },
  });
  assert.equal(h.driver.resolvePermission("mcp-url-5", "decline"), true);
  assert.deepEqual(await pending, { action: "decline", content: null, _meta: null });
});

test("unsupported MCP modes cancel safely and provider resolution clears a parked question", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });

  const parkedApproval = requests.get("item/commandExecution/requestApproval")!({ command: "pnpm test" }, "still-live");
  const eventsBeforeUnsupported = h.events.length;
  assert.deepEqual(await requests.get("mcpServer/elicitation/request")!({
    mode: "openai/form",
    serverName: "Unsupported MCP",
    message: "Extended schema",
    requestedSchema: { type: "object", properties: { value: { type: "string" } } },
  }, 800), { action: "cancel", content: null, _meta: null });
  assert.equal(h.events.length, eventsBeforeUnsupported, "invalid elicitation must not displace the parked approval");
  assert.equal(h.driver.resolvePermission("still-live", "accept"), true);
  assert.deepEqual(await parkedApproval, { decision: "accept" });

  const eventsBeforeMalformedEnum = h.events.length;
  assert.deepEqual(await requests.get("mcpServer/elicitation/request")!({
    mode: "form",
    serverName: "Oversized MCP",
    message: "Choose a region",
    requestedSchema: {
      type: "object",
      properties: { region: { type: "string", enum: Array.from({ length: 21 }, (_, index) => `region-${index}`) } },
      required: ["region"],
    },
  }, "malformed-enum"), { action: "cancel", content: null, _meta: null });
  assert.equal(h.events.length, eventsBeforeMalformedEnum, "malformed enum must not emit an unconstrained question");

  assert.deepEqual(await requests.get("mcpServer/elicitation/request")!({
    mode: "form",
    serverName: "Malformed MCP",
    message: "Invalid constraints",
    requestedSchema: {
      type: "object",
      properties: { retries: { type: "integer", minimum: "zero" } },
      required: ["retries"],
    },
  }, "malformed-constraints"), { action: "cancel", content: null, _meta: null });

  const pending = requests.get("item/tool/requestUserInput")!({
    questions: [{ id: "choice", header: "Choice", question: "Choose", isOther: false, options: [{ label: "A", description: "A" }] }],
  }, 801);
  notifications.get("serverRequest/resolved")!({ threadId: "thread-4", requestId: 801 });
  assert.deepEqual(await pending, { answers: {} });
  assert.equal(h.driver.answerQuestion("801", { choice: "A" }), false);
  assert.deepEqual(h.events.at(-1), {
    kind: "question_resolved",
    requestId: "801",
    answered: false,
    resolutionReason: "provider_resolved",
  });
});

test("negotiated child questions coexist and completion cancels only their exact owner", async () => {
  const h = makeHarness();
  (h.driver as any).cb.supportsWorkerAttention = () => true;
  (h.driver as any).threadId = "root";
  const requests = new Map<string, (params: any, id: string) => Promise<any>>();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: any) => requests.set(method, handler),
    onNotification: (method: string, handler: any) => notifications.set(method, handler),
  });
  for (const child of ["a", "b"]) notifications.get("item/completed")!({
    threadId: "root",
    item: { type: "collabAgentToolCall", id: "spawn-" + child, tool: "spawnAgent",
      status: "completed", senderThreadId: "root", receiverThreadIds: [child],
      agentsStates: { [child]: { status: "running" } } },
  });
  const ask = (threadId: string, requestId = "ask-" + threadId) => requests.get("item/tool/requestUserInput")!({
    threadId, questions: [{ id: "choice", header: "Choice", question: "Choose",
      isOther: false, options: [{ label: "A", description: "A" }] }],
  }, requestId);
  const a = ask("a");
  const b = ask("b");
  assert.deepEqual(h.events.filter((event) => event.kind === "question_request")
    .map((event) => event.ownerToolUseId), ["spawn-a", "spawn-b"]);
  const replacementB = ask("b");
  assert.deepEqual(await b, { answers: {} }, "a repeated child RPC id settles its old promise");
  const root1 = ask("root", "root-1");
  const root2 = ask("root", "root-2");
  assert.deepEqual(await root1, { answers: {} }, "root replacement still applies with children pending");
  // A root notification is authoritative only while a prompt is awaiting its turn and its
  // turn/start response has established the causal boundary for this generation.
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnResolve = () => {};
  (h.driver as any).turnStartResponseGeneration = (h.driver as any).promptGeneration;
  notifications.get("turn/started")!({ threadId: "root", turn: { id: "root-turn" } });
  assert.equal((h.driver as any).pendingQuestions.has("root-2"), true,
    "starting the confirmed turn keeps its live root question pending");
  notifications.get("turn/completed")!({ threadId: "root", turn: { id: "root-turn", status: "completed" } });
  assert.deepEqual(await root2, { answers: {} });
  notifications.get("item/completed")!({
    threadId: "root", item: { type: "collabAgentToolCall", id: "spawn-a", tool: "spawnAgent",
      status: "completed", senderThreadId: "root", receiverThreadIds: ["a"],
      agentsStates: { a: { status: "completed" } } },
  });
  assert.deepEqual(await a, { answers: {} });
  assert.equal(h.driver.answerQuestion("ask-a", { choice: "A" }), false);
  assert.equal(h.driver.answerQuestion("ask-b", { choice: "A" }), true);
  assert.deepEqual(await replacementB, { answers: { choice: { answers: ["A"] } } });
});

test("Codex child request capacity denies the new callback without dropping existing ones", async () => {
  const h = makeHarness();
  (h.driver as any).cb.supportsWorkerAttention = () => true;
  (h.driver as any).subagentToolByThread.set("child", "spawn");
  const requests = new Map<string, (params: any, id: string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: any) => requests.set(method, handler),
    onNotification: () => {},
  });
  const ask = (id: string) => requests.get("item/tool/requestUserInput")!({ threadId: "child",
    questions: [{ id: "q", header: "Choice", question: "Choose",
      isOther: false, options: [{ label: "A", description: "A" }] }] }, id);
  const pending = Array.from({ length: 128 }, (_, index) => ask(String(index)));
  assert.deepEqual(await ask("overflow"), { answers: {} });
  assert.equal(h.events.filter((event) => event.kind === "question_request").length, 128);
  h.driver.dispose();
  assert.equal((await Promise.all(pending)).length, 128);
});

/** One structured request-parking path: a valid request, the provider's safe response when Wollipog
 * gives the request up (displaced by another request or canceled with the turn), the lifecycle
 * events it produces, and how a person answers it. */
interface ParkingPath {
  name: string;
  method: string;
  params: Record<string, unknown>;
  safeResponse: unknown;
  requestKind: "permission_request" | "question_request";
  replacedEvent: (requestId: string) => SessionEventPayload;
  answer: (driver: CodexAppServerDriver, requestId: string) => boolean;
  answeredResponse: unknown;
}

const permissionLifecycle = (optionId: string) => ({
  requestKind: "permission_request" as const,
  replacedEvent: (requestId: string): SessionEventPayload =>
    ({ kind: "permission_resolved", requestId, optionId: null, resolutionReason: "replaced" }),
  answer: (driver: CodexAppServerDriver, requestId: string) => driver.resolvePermission(requestId, optionId),
});
const questionLifecycle = (answers: Record<string, string>) => ({
  requestKind: "question_request" as const,
  replacedEvent: (requestId: string): SessionEventPayload =>
    ({ kind: "question_resolved", requestId, answered: false, resolutionReason: "replaced" }),
  answer: (driver: CodexAppServerDriver, requestId: string) => driver.answerQuestion(requestId, answers, "submit"),
});

const PARKING_PATHS: ParkingPath[] = [
  {
    name: "command approval",
    method: "item/commandExecution/requestApproval",
    params: { command: "pnpm test" },
    safeResponse: { decision: "cancel" },
    ...permissionLifecycle("accept"),
    answeredResponse: { decision: "accept" },
  },
  {
    name: "file approval",
    method: "item/fileChange/requestApproval",
    params: { reason: "Write outside the workspace" },
    safeResponse: { decision: "cancel" },
    ...permissionLifecycle("accept"),
    answeredResponse: { decision: "accept" },
  },
  {
    name: "permissions approval",
    method: "item/permissions/requestApproval",
    params: { permissions: { network: { enabled: true } } },
    safeResponse: { permissions: {}, scope: "turn" },
    ...permissionLifecycle("allow"),
    answeredResponse: { permissions: { network: { enabled: true } }, scope: "session" },
  },
  {
    name: "user input",
    method: "item/tool/requestUserInput",
    params: {
      questions: [{ id: "choice", header: "Choice", question: "Choose", isOther: false, options: [{ label: "A", description: "A" }] }],
    },
    safeResponse: { answers: {} },
    ...questionLifecycle({ choice: "A" }),
    answeredResponse: { answers: { choice: { answers: ["A"] } } },
  },
  {
    name: "MCP URL elicitation",
    method: "mcpServer/elicitation/request",
    params: { mode: "url", serverName: "Payments MCP", message: "Authorize access", url: "https://example.test/authorize" },
    safeResponse: { action: "cancel", content: null, _meta: null },
    ...permissionLifecycle("accept"),
    answeredResponse: { action: "accept", content: null, _meta: null },
  },
  {
    name: "MCP form elicitation",
    method: "mcpServer/elicitation/request",
    params: {
      mode: "form",
      serverName: "Deploy MCP",
      message: "Choose settings",
      requestedSchema: { type: "object", required: ["note"], properties: { note: { type: "string", title: "Note" } } },
    },
    safeResponse: { action: "cancel", content: null, _meta: null },
    ...questionLifecycle({ note: "Ready" }),
    answeredResponse: { action: "accept", content: { note: "Ready" }, _meta: null },
  },
];

/** Every way a parked request is displaced. A peer without worker attention displaces everything;
 * a peer with it displaces requests that no subagent owns; a reused request id displaces its own
 * callback. A subagent owns the reused-id requests, so neither other rule can displace them. */
const DISPLACEMENTS = [
  { name: "without worker attention", workerAttention: false, threadId: "root", nextId: "next" },
  { name: "with worker attention and no owner", workerAttention: true, threadId: "root", nextId: "next" },
  { name: "with a subagent's reused request id", workerAttention: true, threadId: "child", nextId: "parked" },
];

function parkingHarness({ workerAttention, threadId } = DISPLACEMENTS[0]!, extra: Partial<DriverOptions> = {}) {
  const h = makeHarness(extra);
  (h.driver as any).threadId = "root";
  (h.driver as any).subagentToolByThread.set("child", "spawn");
  const cb: DriverCallbacks = (h.driver as any).cb;
  cb.supportsWorkerAttention = () => workerAttention;
  const { requests, notifications } = providerHandlers(h.driver);
  const pending = (): Map<string, { resolve: (response: unknown) => void }> =>
    new Map([...(h.driver as any).pendingApprovals, ...(h.driver as any).pendingQuestions]);
  return {
    ...h,
    cb,
    pending,
    request: (path: Pick<ParkingPath, "method" | "params">, requestId: string): Promise<unknown> =>
      requests.get(path.method)!({ threadId, ...path.params }, requestId),
    providerResolved: (requestId: string) => notifications.get("serverRequest/resolved")!({ threadId, requestId }),
    /** A promise ignores every settlement after its first, so awaiting one cannot show a second.
     * Record each call the driver makes to the parked request's own resolver instead. */
    recordSettlements: (requestId: string): unknown[] => {
      const parked = pending().get(requestId);
      assert.ok(parked, `${requestId} must be parked`);
      const settlements: unknown[] = [];
      const settle = parked.resolve;
      parked.resolve = (response) => {
        settlements.push(response);
        settle(response);
      };
      return settlements;
    },
  };
}

/** Every emitted event in order. Request events keep only their identity, because these tests cover
 * the sequence rather than the request's displayed contents. */
const lifecycle = (events: SessionEventPayload[]) => events.map((event) =>
  event.kind === "permission_request" || event.kind === "question_request"
    ? { kind: event.kind, requestId: event.requestId }
    : event);

/** The response, or "still-pending" when the provider would be left waiting. */
const settledResponse = (response: Promise<unknown>) =>
  Promise.race([response, nextTask().then(() => "still-pending")]);

for (const next of PARKING_PATHS) {
  for (const parked of PARKING_PATHS) {
    test(`${next.name} replacing ${parked.name} settles it once, before the new request`, async () => {
      for (const displacement of DISPLACEMENTS) {
        const { name, nextId } = displacement;
        const h = parkingHarness(displacement);
        const displaced = h.request(parked, "parked");
        const displacedSettlements = h.recordSettlements("parked");
        const replacement = h.request(next, nextId);
        assert.deepEqual(await settledResponse(displaced), parked.safeResponse, `${name}: safe response`);

        const replaced = [
          { kind: parked.requestKind, requestId: "parked" },
          parked.replacedEvent("parked"),
          { kind: next.requestKind, requestId: nextId },
        ];
        assert.deepEqual(lifecycle(h.events), replaced, `${name}: the old resolution precedes the new request`);

        // With a reused id, this notification would name the live replacement instead.
        if (nextId !== "parked") {
          h.providerResolved("parked");
          assert.equal(parked.answer(h.driver, "parked"), false, `${name}: the displaced request is gone`);
          assert.deepEqual(lifecycle(h.events), replaced, `${name}: a late notification emits nothing`);
        }
        assert.deepEqual([...h.pending().keys()], [nextId], `${name}: only the replacement stays parked`);

        const replacementSettlements = h.recordSettlements(nextId);
        assert.equal(next.answer(h.driver, nextId), true, `${name}: the replacement stays answerable`);
        assert.deepEqual(await settledResponse(replacement), next.answeredResponse, `${name}: answered response`);
        h.providerResolved("parked");
        h.providerResolved(nextId);
        assert.deepEqual(lifecycle(h.events), replaced, `${name}: later notifications emit nothing`);
        assert.deepEqual(displacedSettlements, [parked.safeResponse], `${name}: the displaced request settles once`);
        assert.deepEqual(replacementSettlements, [next.answeredResponse], `${name}: the replacement settles once`);
      }
    });
  }
}

test("late notifications for a chain of displaced requests leave the last one answerable", async () => {
  const h = parkingHarness();
  const chain = PARKING_PATHS.map((path) => ({ path, response: h.request(path, path.name) }));
  const last = chain.pop()!;
  const announced = lifecycle(h.events);
  for (const { path, response } of chain) {
    h.providerResolved(path.name);
    assert.deepEqual(await settledResponse(response), path.safeResponse, path.name);
  }
  assert.deepEqual(lifecycle(h.events), announced, "late notifications emit nothing");
  assert.equal(last.path.answer(h.driver, last.path.name), true);
  assert.deepEqual(await settledResponse(last.response), last.path.answeredResponse);
});

for (const next of PARKING_PATHS) {
  test(`re-entrant cancellation while ${next.name} replaces a request cannot strand it`, async () => {
    for (const parked of PARKING_PATHS) {
      for (const displacement of DISPLACEMENTS) {
        const { name, nextId } = displacement;
        const label = `${parked.name} ${name}`;
        const h = parkingHarness(displacement);
        const displaced = h.request(parked, "parked");
        const displacedSettlements = h.recordSettlements("parked");
        const emit = h.cb.onEvent;
        h.cb.onEvent = (event) => {
          emit(event);
          if (event.kind === "permission_resolved" || event.kind === "question_resolved") h.driver.cancel();
        };

        const replacement = h.request(next, nextId);
        assert.deepEqual(await settledResponse(replacement), next.safeResponse, `${label}: the new request is canceled`);
        assert.deepEqual(await settledResponse(displaced), parked.safeResponse, `${label}: the old request is canceled`);
        assert.equal(h.pending().size, 0, `${label}: nothing stays parked`);
        h.providerResolved("parked");
        h.providerResolved(nextId);
        assert.deepEqual(lifecycle(h.events), [
          { kind: parked.requestKind, requestId: "parked" },
          parked.replacedEvent("parked"),
        ], `${label}: the canceled request is never announced`);
        assert.deepEqual(displacedSettlements, [parked.safeResponse], `${label}: the old request settles once`);
      }
    }
  });
}

const urlElicitation = { mode: "url", serverName: "Payments MCP", message: "Authorize access", url: "https://example.test/authorize" };
const REFUSED_REQUESTS = [
  { name: "user input without questions", method: "item/tool/requestUserInput", params: { questions: [] }, response: { answers: {} } },
  {
    name: "user input with an unanswerable question",
    method: "item/tool/requestUserInput",
    params: { questions: [{ id: "choice", header: "Choice", question: "Choose", isOther: false, options: [] }] },
    response: { answers: {} },
  },
  ...["message", "serverName", "url"].map((field) => ({
    name: `MCP URL elicitation without its ${field}`,
    method: "mcpServer/elicitation/request",
    params: { ...urlElicitation, [field]: undefined },
    response: { action: "cancel", content: null, _meta: null },
  })),
  {
    name: "malformed MCP form elicitation",
    method: "mcpServer/elicitation/request",
    params: {
      mode: "form",
      serverName: "Malformed MCP",
      message: "Invalid constraints",
      requestedSchema: { type: "object", properties: { retries: { type: "integer", minimum: "zero" } } },
    },
    response: { action: "cancel", content: null, _meta: null },
  },
  {
    name: "unsupported MCP elicitation mode",
    method: "mcpServer/elicitation/request",
    params: {
      mode: "openai/form",
      serverName: "Unsupported MCP",
      message: "Extended schema",
      requestedSchema: { type: "object", properties: { value: { type: "string" } } },
    },
    response: { action: "cancel", content: null, _meta: null },
  },
  {
    name: "command approval refused by the managed-worktree guard",
    method: "item/commandExecution/requestApproval",
    params: { command: "git -C /repo worktree remove /w" },
    response: { decision: "decline" },
  },
];

for (const refused of REFUSED_REQUESTS) {
  test(`${refused.name} is refused without displacing a parked request`, async () => {
    for (const parked of PARKING_PATHS) {
      const h = parkingHarness(undefined, { cwd: "/w", managedWorktreeProtections: () => MANAGED_PROTECTIONS });
      const live = h.request(parked, "parked");
      const settlements = h.recordSettlements("parked");
      assert.deepEqual(await settledResponse(h.request(refused, "refused")), refused.response, `${parked.name}: refusal`);
      assert.equal(h.stderr.length, 1, `${parked.name}: the refusal is reported`);
      assert.deepEqual(settlements, [], `${parked.name}: the parked request is not settled`);
      assert.equal(parked.answer(h.driver, "parked"), true, `${parked.name}: the parked request stays answerable`);
      assert.deepEqual(await settledResponse(live), parked.answeredResponse, `${parked.name}: answered response`);
      assert.deepEqual(lifecycle(h.events), [{ kind: parked.requestKind, requestId: "parked" }],
        `${parked.name}: the refusal emits nothing`);
    }
  });
}

test("buildCodexTurnParams: orchestrator uses constrained Guardian review without sandbox expansion", () => {
  const params = buildCodexTurnParams(cfg("orchestrator"), "t1", "/w", []);
  assert.deepEqual(params.approvalPolicy, { granular: {
    mcp_elicitations: true,
    request_permissions: false,
    rules: false,
    sandbox_approval: false,
    skill_approval: false,
  } });
  assert.equal(params.approvalsReviewer, "auto_review");
  assert.deepEqual(params.sandboxPolicy, {
    type: "workspaceWrite", writableRoots: ["/w"], networkAccess: true,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true,
  });
});

test("a review session's Codex launch disables every configured MCP server, with no exemption (#3368)", async () => {
  // An empty `mcp_servers` table does not remove servers from the user's or the checkout's
  // configuration: the launch must disable each one the effective inventory lists.
  const dir = mkdtempSync(join(tmpdir(), "wollipog-review-mcp-"));
  try {
    const stub = join(dir, "codex");
    writeFileSync(stub, `#!/bin/sh\nprintf '%s' '[{"name":"railway","enabled":true},{"name":"declared","enabled":true},{"name":"wollipog","enabled":true}]'\n`, { mode: 0o755 });
    const launched: string[][] = [];
    const h = makeHarness({
      command: stub, cwd: dir, review: true, config: cfg("read-only"),
      args: ["-c", 'mcp_servers.declared={ "command" = "/x" }'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h.driver as any).spawn = (options: { args: string[] }) => {
      launched.push(options.args);
      throw new Error("spawn-reached");
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await assert.rejects(() => (h.driver as any).startAppServer(false), /spawn-reached/u);
    assert.ok(launched[0]!.includes("mcp_servers.railway.enabled=false"), "a user-configured server is disabled");
    assert.ok(launched[0]!.includes("mcp_servers.declared.enabled=false"), "a server the launch arguments declare is not exempt");
    assert.ok(launched[0]!.includes("mcp_servers.wollipog.enabled=false"), "not even a Wollipog server is kept");
    // With nothing configured at all, the launch still proceeds rather than demanding a Wollipog server.
    writeFileSync(stub, "#!/bin/sh\nprintf '%s' '[]'\n", { mode: 0o755 });
    const empty = makeHarness({ command: stub, cwd: dir, review: true, config: cfg("read-only") });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (empty.driver as any).spawn = () => { throw new Error("spawn-reached"); };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await assert.rejects(() => (empty.driver as any).startAppServer(false), /spawn-reached/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an additive Codex Orchestrator turn follows the selected mode and skips the isolation probe", async () => {
  // The additive shape is an ordinary permission mode plus runner-injected launch arguments. The
  // driver has no other signal, so both the turn parameters and the app-server launch must be
  // indistinguishable from a normal session's: the preset's fixed policy and MCP isolation probe
  // stay bound to the `orchestrator` permission mode alone.
  const preset = buildCodexTurnParams(cfg("orchestrator"), "t1", "/w", []);
  for (const mode of ["auto-review", "on-request", "read-only", "danger-full-access", "workspace-write"]) {
    const params = buildCodexTurnParams(cfg(mode, { model: "gpt-5.6", effort: "high" }), "t1", "/w", []) as
      Record<string, unknown>;
    assert.notDeepEqual(params.approvalPolicy, preset.approvalPolicy,
      `${mode}: per-turn approval follows the mode, not the preset's granular policy`);
    assert.equal(params.approvalsReviewer, mode === "auto-review" ? "auto_review" : undefined,
      `${mode}: the reviewer is whatever the selected mode already implies`);
    assert.notDeepEqual(params.sandboxPolicy, preset.sandboxPolicy,
      `${mode}: the sandbox follows the mode, not the preset's pinned writable roots`);

    const launched: string[][] = [];
    const h = makeHarness({ config: cfg(mode), args: ["-c", 'mcp_servers.wollipog={ "command" = "/runner" }'] });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h.driver as any).spawn = (options: { args: string[] }) => {
      launched.push(options.args);
      throw new Error("spawn-reached");
    };
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (h.driver as any).startAppServer(false),
      /spawn-reached/u,
      `${mode}: the launch reaches spawn without an Orchestrator MCP isolation probe`,
    );
    assert.deepEqual(launched.length, 1);
    assert.ok(launched[0]!.includes('mcp_servers.wollipog={ "command" = "/runner" }'),
      `${mode}: Wollipog's own server is the only added configuration`);
    assert.equal(launched[0]!.some((arg) => arg.startsWith("mcp_servers.") && arg.endsWith(".enabled=false")), false,
      `${mode}: no other MCP server is disabled`);
    assert.equal(launched[0]!.includes("--strict-config"), false, `${mode}: --strict-config is never added`);
  }
});

test("orchestrator surfaces Guardian escalations instead of declining them at the driver boundary", async () => {
  const h = makeHarness({ config: cfg("orchestrator") });
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) =>
      requests.set(method, handler),
    onNotification: () => {},
  });
  const pending = requests.get("item/commandExecution/requestApproval")!({
    command: "wollipog session create",
  }, "orchestrator-escalation");
  const event = h.events.at(-1);
  assert.equal(event?.kind, "permission_request");
  if (event?.kind === "permission_request") {
    assert.deepEqual(event.context?.escalatedBy, { kind: "agent", id: "codex-guardian" });
  }
  assert.equal(h.driver.resolvePermission("orchestrator-escalation", "accept"), true);
  assert.deepEqual(await pending, { decision: "accept" });
});

test("buildCodexTurnParams: default and 'auto-review' use Guardian with an escapable workspace sandbox", () => {
  const p = buildCodexTurnParams(cfg("auto-review"), "t1", "/w", [{ type: "text", text: "hi" }]);
  assert.equal(p.approvalPolicy, "on-request");
  assert.equal(p.approvalsReviewer, "auto_review");
  assert.deepEqual(p.sandboxPolicy, { type: "workspaceWrite" });
  assert.equal(p.threadId, "t1");
  assert.equal(p.cwd, "/w");
  const d = buildCodexTurnParams({} as SessionConfig, "t1", "/w", []);
  assert.equal(d.approvalPolicy, "on-request");
  assert.equal(d.approvalsReviewer, "auto_review");
  assert.deepEqual(d.sandboxPolicy, { type: "workspaceWrite" });
});

test("buildCodexTurnParams: managed worktrees route escalation through the runner veto", (t) => {
  const f = managedGitFixture(t);
  const protections = [{ worktreePath: f.worktreePath, repoPath: f.repoPath }];
  const params = buildCodexTurnParams(cfg("auto-review"), "t1", f.worktreePath, [], undefined, protections);
  assert.equal(params.approvalPolicy, "on-request");
  assert.equal(params.approvalsReviewer, "user");
  assert.deepEqual(params.sandboxPolicy, {
    type: "workspaceWrite", writableRoots: [f.worktreePath, ...f.gitRoots],
  });

  const narrowed = buildCodexTurnParams(
    cfg("danger-full-access"), "t1", f.worktreePath, [], undefined, protections,
  );
  assert.equal(narrowed.approvalPolicy, "on-request");
  assert.deepEqual(narrowed.sandboxPolicy, {
    type: "workspaceWrite", writableRoots: [f.worktreePath, ...f.gitRoots],
  });
});

test("buildCodexTurnParams: 'untrusted' asks every tool (no auto reviewer)", () => {
  const p = buildCodexTurnParams(cfg("untrusted"), "t1", "/w", []);
  assert.equal(p.approvalPolicy, "untrusted");
  assert.equal(p.approvalsReviewer, undefined);
  assert.deepEqual(p.sandboxPolicy, { type: "workspaceWrite" });
});

test("buildCodexTurnParams: restricted modes can escalate; full access never asks", () => {
  assert.equal(buildCodexTurnParams(cfg("read-only"), "t", "/w", []).approvalPolicy, "on-request");
  assert.deepEqual(buildCodexTurnParams(cfg("read-only"), "t", "/w", []).sandboxPolicy, { type: "readOnly" });
  // Old persisted workspace-write selections now use Codex's normal sandbox-escape flow.
  assert.equal(buildCodexTurnParams(cfg("on-request"), "t", "/w", []).approvalPolicy, "on-request");
  assert.deepEqual(buildCodexTurnParams(cfg("on-request"), "t", "/w", []).sandboxPolicy, { type: "workspaceWrite" });
  assert.equal(buildCodexTurnParams(cfg("workspace-write"), "t", "/w", []).approvalPolicy, "on-request");
  assert.deepEqual(buildCodexTurnParams(cfg("workspace-write"), "t", "/w", []).sandboxPolicy, { type: "workspaceWrite" });
  assert.deepEqual(buildCodexTurnParams(cfg("danger-full-access"), "t", "/w", []).sandboxPolicy, {
    type: "dangerFullAccess",
  });
  assert.equal(buildCodexTurnParams(cfg("danger-full-access"), "t", "/w", []).approvalPolicy, "never");
  assert.equal(buildCodexTurnParams(cfg("danger-full-access"), "t", "/w", []).approvalsReviewer, undefined);
});

test("buildCodexTurnParams: managed linked worktrees grant only shared Git metadata to workspace sandboxes", (t) => {
  const { worktreePath, repoPath, gitRoots } = managedGitFixture(t);
  for (const mode of [
    "auto-review", "on-request", "untrusted", "on-failure", "workspace-write", "danger-full-access",
  ]) {
    const params = buildCodexTurnParams(
      cfg(mode), "t", worktreePath, [], undefined, [{ worktreePath, repoPath }],
    );
    assert.deepEqual(params.sandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: [worktreePath, ...gitRoots],
    }, mode);
  }
  assert.deepEqual(
    buildCodexTurnParams(
      cfg("read-only"), "t", worktreePath, [], undefined, [{ worktreePath, repoPath }],
    ).sandboxPolicy,
    { type: "readOnly" },
  );
});

/** A second linked worktree of the fixture's repository with its own admin directory. */
function linkedWorktree(repoPath: string, path: string) {
  const gitAdmin = join(repoPath, ".git", "worktrees", basename(path));
  mkdirSync(path, { recursive: true });
  mkdirSync(gitAdmin, { recursive: true });
  writeFileSync(join(path, ".git"), `gitdir: ${gitAdmin}\n`);
  return { path, gitAdmin };
}

test("buildCodexTurnParams: the session's bound worktrees join a protected workspace and nothing else does (#3316)", (t) => {
  const f = managedGitFixture(t);
  const owned = linkedWorktree(f.repoPath, join(dirname(f.worktreePath), "owned"));
  const other = linkedWorktree(f.repoPath, join(dirname(f.worktreePath), "other"));
  // An Orchestrator's guard list names every session's worktrees; only the bound set is granted.
  const protections = [f.worktreePath, owned.path, other.path].map((worktreePath) => ({ worktreePath, repoPath: f.repoPath }));
  for (const mode of ["auto-review", "on-request", "workspace-write", "danger-full-access"]) {
    const params = buildCodexTurnParams(cfg(mode), "t", f.worktreePath, [], undefined, protections, null, false, [owned]);
    assert.deepEqual(params.sandboxPolicy, {
      type: "workspaceWrite", writableRoots: [f.worktreePath, ...f.gitRoots, owned.path, owned.gitAdmin],
    }, mode);
  }
  const orchestrator = buildCodexTurnParams(cfg("orchestrator"), "t", f.worktreePath, [], undefined, protections, null, false, [owned]);
  assert.deepEqual(orchestrator.sandboxPolicy.writableRoots, [f.worktreePath, ...f.gitRoots, owned.path, owned.gitAdmin]);
  assert.deepEqual(
    buildCodexTurnParams(cfg("read-only"), "t", f.worktreePath, [], undefined, protections, null, false, [owned]).sandboxPolicy,
    { type: "readOnly" },
  );

  // The selected worktree itself, a duplicate, and a worktree retired since launch add nothing.
  const retired = linkedWorktree(f.repoPath, join(dirname(f.worktreePath), "retired"));
  rmSync(retired.path, { recursive: true, force: true });
  const filtered = buildCodexTurnParams(cfg("auto-review"), "t", f.worktreePath, [], undefined, protections, null, false,
    [{ path: f.worktreePath, gitAdmin: f.gitRoots[0]! }, owned, owned, retired]);
  assert.deepEqual(filtered.sandboxPolicy.writableRoots, [f.worktreePath, ...f.gitRoots, owned.path, owned.gitAdmin]);

  // Without a protected selected worktree there is no Git grant to extend.
  assert.deepEqual(
    buildCodexTurnParams(cfg("auto-review"), "t", "/w", [], undefined, [], null, false, [owned]).sandboxPolicy,
    { type: "workspaceWrite" },
  );
});

test("prompt grants exactly the worktrees its launch boundary binds (#3316)", async (t) => {
  const f = managedGitFixture(t);
  const owned = linkedWorktree(f.repoPath, join(dirname(f.worktreePath), "owned"));
  const other = linkedWorktree(f.repoPath, join(dirname(f.worktreePath), "other"));
  let turnParams: any = null;
  const h = makeHarness({
    cwd: f.worktreePath,
    config: cfg("workspace-write"),
    managedWorktreeProtections: () => [f.worktreePath, owned.path, other.path]
      .map((worktreePath) => ({ worktreePath, repoPath: f.repoPath })),
    isolation: {
      backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit",
      protectedWorktree: {
        parent: dirname(f.worktreePath), path: f.worktreePath,
        gitWritableRoots: [...f.gitRoots, owned.gitAdmin], ownedWorktrees: [owned],
      },
    },
  });
  (h.driver as any).threadId = "thread-owned";
  (h.driver as any).peer = {
    request: async (method: string, params: any) => {
      if (method === "turn/start") turnParams = params;
      return { turn: { id: "turn-owned" } };
    },
  };
  const turn = h.driver.prompt("work");
  await nextTask();
  assert.deepEqual(turnParams.sandboxPolicy, {
    type: "workspaceWrite",
    writableRoots: [f.worktreePath, ...f.gitRoots, owned.path, owned.gitAdmin],
  });
  assert.equal(JSON.stringify(turnParams).includes(other.path), false, "another session's worktree is never granted");
  (h.driver as any).settleTurn("end_turn");
  assert.equal(await turn, "end_turn");
});

test("prompt keeps the managed Git grant with Integration Isolation enabled and disabled", async (t) => {
  const { worktreePath, repoPath, gitRoots } = managedGitFixture(t);
  for (const integrationIsolation of [false, true]) {
    let turnParams: any = null;
    const h = makeHarness({
      cwd: worktreePath,
      orchestrator: { strictProjectIsolation: false, integrationIsolation },
      config: cfg("workspace-write"),
      managedWorktreeProtections: () => [{ worktreePath, repoPath }],
    });
    (h.driver as any).threadId = `thread-${String(integrationIsolation)}`;
    (h.driver as any).peer = {
      request: async (method: string, params: any) => {
        if (method === "turn/start") turnParams = params;
        return { turn: { id: `turn-${String(integrationIsolation)}` } };
      },
    };
    const turn = h.driver.prompt("work");
    await nextTask();
    assert.deepEqual(turnParams.sandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: [worktreePath, ...gitRoots],
    });
    (h.driver as any).settleTurn("end_turn");
    assert.equal(await turn, "end_turn");
  }
});

test("buildCodexTurnParams: passes model, effort, and service tier through, skips the 'default' model sentinel", () => {
  const p = buildCodexTurnParams(
    cfg("workspace-write", { model: "gpt-tiered", effort: "high", serviceTier: "fast" }),
    "t",
    "/w",
    [],
    serviceTierCapabilities,
  );
  assert.equal(p.model, "gpt-tiered");
  assert.equal(p.effort, "high");
  assert.equal(p.serviceTier, "fast");
  const unsupported = buildCodexTurnParams(
    cfg("workspace-write", { model: "gpt-unknown", serviceTier: "fast" }),
    "t",
    "/w",
    [],
    serviceTierCapabilities,
  );
  assert.equal(unsupported.serviceTier, undefined, "tiers from another model are never sent");
  const d = buildCodexTurnParams(cfg("workspace-write", { model: "default" }), "t", "/w", []);
  assert.equal(d.model, undefined);
});

test("parseReviewDecision emits a reviewer-neutral bounded terminal decision", () => {
  const rationale = "x".repeat(250);
  assert.deepEqual(parseReviewDecision({
    review: { id: "review-1", approvalId: "approval-1", status: "timedOut", riskLevel: "high", rationale },
  }), {
    reviewId: "review-1",
    requestId: "approval-1",
    reviewer: { kind: "agent", id: "codex-guardian" },
    outcome: "timed_out",
    riskLevel: "high",
    rationale: `${"x".repeat(200)}...`,
  });
  assert.equal(parseReviewDecision({ id: "r", status: "approved", riskLevel: "critical" })?.riskLevel, undefined);
  assert.equal(parseReviewDecision({ status: "approved" }), null, "unidentified unstable payload fails closed");
});

test("Guardian notification emits a structured review_decision instead of untyped reasoning", () => {
  const h = makeHarness();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  notifications.get("item/autoApprovalReview/completed")!({
    review: { id: "review-7", status: "approved", riskLevel: "low", rationale: "read only" },
  });
  assert.deepEqual(h.events, [{
    kind: "review_decision",
    reviewId: "review-7",
    reviewer: { kind: "agent", id: "codex-guardian" },
    outcome: "allowed",
    riskLevel: "low",
    rationale: "read only",
  }]);
});

test("Guardian command approval carries one provider-correlated review receipt", () => {
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1140 --squash --match-head-commit ${"a".repeat(40)}`;
  const providerCommand = `/usr/bin/zsh -lc '${command}'`;
  const notification = {
    threadId: "thread-1",
    turnId: "turn-1",
    reviewId: "review-1",
    targetItemId: "command-1",
    decisionSource: "agent",
    review: { status: "approved", riskLevel: "high", userAuthorization: "high", rationale: "approved" },
    action: { type: "command", source: "unifiedExec", command: providerCommand, cwd: "/repo" },
  };
  assert.deepEqual(parseReviewDecision(notification)?.approvalReviewReceipt, {
    transport: "codex-app-server",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "command-1",
    toolName: "commandExecution",
    input: command,
    inputSha256: createHash("sha256").update(command, "utf8").digest("hex"),
  });

  for (const malformed of [
    { ...notification, targetItemId: null },
    { ...notification, decisionSource: "policy" },
    { ...notification, review: { ...notification.review, status: "denied" } },
    { ...notification, review: { ...notification.review, status: "timedOut" } },
    { ...notification, review: { ...notification.review, status: "aborted" } },
    { ...notification, action: { ...notification.action, type: "execve" } },
    { ...notification, action: { ...notification.action, source: "unknown" } },
    { ...notification, action: { ...notification.action, source: "shell" } },
    { ...notification, action: { ...notification.action, command } },
    { ...notification, action: { ...notification.action, command: `/usr/bin/zsh -lc '${command}' extra` } },
    { ...notification, action: { ...notification.action, command: "x".repeat(2001) } },
  ]) {
    assert.equal(parseReviewDecision(malformed)?.approvalReviewReceipt, undefined,
      "missing, denied, cancelled, or unsupported provider envelopes fail closed");
  }
});

test("Guardian review correlation is emitted only for the active root turn", () => {
  const h = makeHarness();
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  (h.driver as any).threadId = "root-thread";
  (h.driver as any).turnId = "root-turn";
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnResolve = () => {};
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1140 --squash --match-head-commit ${"a".repeat(40)}`;
  const providerCommand = `/usr/bin/zsh -lc '${command}'`;
  const notification = {
    threadId: "root-thread",
    turnId: "root-turn",
    reviewId: "review-root",
    targetItemId: "command-root",
    decisionSource: "agent",
    review: { status: "approved", riskLevel: "high", rationale: "approved" },
    action: { type: "command", source: "unifiedExec", command: providerCommand, cwd: "/repo" },
  };
  notifications.get("item/autoApprovalReview/completed")!(notification);
  notifications.get("item/autoApprovalReview/completed")!({
    ...notification,
    threadId: "subagent-thread",
    reviewId: "review-wrong-thread",
    targetItemId: "command-wrong-thread",
  });
  notifications.get("item/autoApprovalReview/completed")!({
    ...notification,
    turnId: "stale-turn",
    reviewId: "review-stale-turn",
    targetItemId: "command-stale-turn",
  });
  assert.equal(h.events.length, 3);
  assert.deepEqual((h.events[0] as any).approvalReviewReceipt, {
    transport: "codex-app-server",
    threadId: "root-thread",
    turnId: "root-turn",
    itemId: "command-root",
    toolName: "commandExecution",
    input: command,
    inputSha256: createHash("sha256").update(command, "utf8").digest("hex"),
  });
  assert.equal((h.events[1] as any).approvalReviewReceipt, undefined,
    "a foreign thread remains visible but cannot carry action-admission correlation");
  assert.equal((h.events[2] as any).approvalReviewReceipt, undefined,
    "a stale turn remains visible but cannot carry action-admission correlation");
});

test("historical reconciliation proves one exact completed root command without replaying it", async () => {
  const h = makeHarness({ resumeId: "thread-legacy" });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1146 --squash --match-head-commit ${"a".repeat(40)}`;
  (h.driver as any).threadId = "thread-legacy";
  (h.driver as any).peer = {
    request: async (method: string, params: unknown) => {
      assert.equal(method, "thread/read");
      assert.deepEqual(params, { threadId: "thread-legacy", includeTurns: true });
      return {
        thread: {
          id: "thread-legacy",
          status: { type: "idle" },
          turns: [{
            id: "turn-legacy",
            status: "completed",
            itemsView: "full",
            items: [{
              id: "admission-legacy",
              type: "mcpToolCall",
              server: "wollipog",
              tool: "consume_workflow_decision",
              arguments: {
                occurrenceId: "workflow-legacy",
                action: { kind: "pr_merge_enqueue", command },
              },
              status: "completed",
              error: null,
              result: { content: [{ type: "text", text: JSON.stringify({
                decision: {
                  occurrenceId: "workflow-legacy",
                  status: "approved",
                  actionAdmission: { kind: "pr_merge_enqueue", command },
                },
              }) }] },
            }, {
              id: "command-legacy",
              type: "commandExecution",
              command: `/usr/bin/zsh -lc '${command}'`,
              status: "completed",
              exitCode: 0,
            }],
          }],
        },
      };
    },
  };

  assert.deepEqual(await (h.driver as any).reconcileCompletedCommand("workflow-legacy", command), {
    commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
    providerThreadId: "thread-legacy",
    providerTurnId: "turn-legacy",
    providerAdmissionItemId: "admission-legacy",
    providerItemId: "command-legacy",
  });
});

test("same-turn reconciliation trusts only terminal provider items with an exact preceding admission (#3889)", async () => {
  const h = makeHarness({ resumeId: "thread-same-turn" });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/3889 --squash --match-head-commit ${"a".repeat(40)}`;
  const admission = {
    id: "admission", type: "mcpToolCall", server: "wollipog", tool: "consume_workflow_decision",
    arguments: { occurrenceId: "workflow-same-turn", action: { kind: "pr_merge_enqueue", command } },
    status: "completed", error: null,
    result: { content: [{ type: "text", text: JSON.stringify({ decision: {
      occurrenceId: "workflow-same-turn", status: "approved",
      actionAdmission: { kind: "pr_merge_enqueue", command },
    } }) }] },
  };
  const item = { id: "command", type: "commandExecution", command, status: "completed", exitCode: 0 };
  const turn = { id: "turn-same", status: "inProgress", itemsView: "full", items: [admission, item] };
  const thread = { id: "thread-same-turn", turns: [turn] };
  Object.assign(h.driver, { threadId: thread.id, peer: { request: async () => ({ thread }) },
    readRolloutProof: async () => null });
  const proof = await h.driver.reconcileCompletedCommand("workflow-same-turn", command);
  assert.equal(proof?.providerItemId, "command");
  assert.equal(proof?.providerAdmissionItemId, "admission");
  turn.status = "completed";
  assert.deepEqual(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), proof,
    "unchanged next-turn retry returns identical coordinates without executing another command");
  turn.status = "inProgress";
  for (const invalidTurnStatus of ["failed", "interrupted", "unknown"]) {
    turn.status = invalidTurnStatus;
    assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null);
  }
  turn.status = "inProgress";
  turn.itemsView = "summary";
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null);
  turn.itemsView = "full";
  turn.items = [admission, { ...admission, id: "duplicate-admission" }, item];
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null);
  for (const invalid of [
    { ...item, status: "inProgress", exitCode: null },
    { ...item, status: "failed" }, { ...item, exitCode: 1 },
    { ...item, command: command.replace("a".repeat(40), "b".repeat(40)) },
  ]) {
    turn.items = [admission, invalid] as typeof turn.items;
    assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null);
  }
  turn.items = [admission, item, { ...item, id: "duplicate" }];
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null);
  turn.items = [admission, item, { ...item, id: "running-duplicate", status: "inProgress", exitCode: null }] as typeof turn.items;
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null,
    "a second exact invocation still running makes the proof ambiguous");
  turn.items = [item, admission];
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null);
  thread.turns = [{ ...turn, items: [admission] }, { ...turn, id: "another-turn", items: [item] }];
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null,
    "admission in another turn cannot authorize the command");
  thread.turns = [{ ...turn, items: [admission, item] }];
  thread.id = "another-session-thread";
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-same-turn", command), null);
});

test("a same-head re-enqueue ties the landed command to one admission by provider order (#3991)", async () => {
  const h = makeHarness({ resumeId: "thread-reenqueue" });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/3991 --squash --match-head-commit ${"a".repeat(40)}`;
  const admission = (id: string, occurrenceId: string, overrides: Record<string, unknown> = {}) => ({
    id, type: "mcpToolCall", server: "wollipog", tool: "consume_workflow_decision",
    arguments: { occurrenceId, action: { kind: "pr_merge_enqueue", command } },
    status: "completed", error: null,
    result: { content: [{ type: "text", text: JSON.stringify({ decision: {
      occurrenceId, status: "approved", actionAdmission: { kind: "pr_merge_enqueue", command },
    } }) }] },
    ...overrides,
  });
  const enqueue = (id: string) => ({ id, type: "commandExecution", command, status: "completed", exitCode: 0 });
  const ejectedTurn = { id: "turn-ejected", status: "completed", itemsView: "full",
    items: [admission("admission-1", "workflow-ejected"), enqueue("command-1")] as Record<string, unknown>[] };
  const landedTurn = { id: "turn-landed", status: "completed", itemsView: "full",
    items: [admission("admission-2", "workflow-landed"), enqueue("command-2")] as Record<string, unknown>[] };
  const thread = { id: "thread-reenqueue", turns: [ejectedTurn, landedTurn] as Record<string, unknown>[] };
  Object.assign(h.driver, { threadId: thread.id, peer: { request: async () => ({ thread }) },
    readRolloutProof: async () => null });
  const reconcile = (occurrenceId: string, fence?: { providerThreadId: string; providerTurnId: string; providerItemId: string }) =>
    h.driver.reconcileCompletedCommand(occurrenceId, command, fence);
  const landed = {
    commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
    providerThreadId: "thread-reenqueue",
    providerTurnId: "turn-landed",
    providerAdmissionItemId: "admission-2",
    providerItemId: "command-2",
  };

  assert.deepEqual(await reconcile("workflow-landed"), landed,
    "the earlier successful enqueue sits behind its own admission, so it does not make the later one ambiguous");
  assert.equal(await reconcile("workflow-ejected"), null, "a later successful enqueue followed the ejected admission");
  assert.deepEqual(await reconcile("workflow-landed",
    { providerThreadId: "thread-reenqueue", providerTurnId: "turn-landed", providerItemId: "command-2" }), landed);
  assert.equal(await reconcile("workflow-landed",
    { providerThreadId: "thread-reenqueue", providerTurnId: "turn-ejected", providerItemId: "command-1" }), null,
  "a durable receipt naming another command contradicts the ordered proof");

  landedTurn.items = [admission("admission-2", "workflow-landed"),
    admission("retry-2", "workflow-landed", { status: "failed", error: { message: "already armed" }, result: null }),
    enqueue("command-2")];
  assert.deepEqual(await reconcile("workflow-landed"), landed, "a refused retry of the same occurrence arms nothing");

  for (const [label, items] of [
    ["another occurrence's admission between them",
      [admission("admission-2", "workflow-landed"), admission("admission-3", "workflow-other"), enqueue("command-2")]],
    ["an unfinished admission of another occurrence between them",
      [admission("admission-2", "workflow-landed"), admission("admission-3", "workflow-other", { status: "inProgress", result: null }),
        enqueue("command-2")]],
    ["an unreadable consume call between them",
      [admission("admission-2", "workflow-landed"), admission("admission-3", "workflow-other", { arguments: "unreadable" }),
        enqueue("command-2")]],
    ["two successful commands after one admission",
      [admission("admission-2", "workflow-landed"), enqueue("command-2"), enqueue("command-3")]],
    ["a second completed admission of the same occurrence",
      [admission("admission-2", "workflow-landed"), admission("admission-2b", "workflow-landed"), enqueue("command-2")]],
    ["a missing admission", [enqueue("command-2")]],
    ["an unfinished duplicate",
      [admission("admission-2", "workflow-landed"), enqueue("command-2"),
        { ...enqueue("command-3"), status: "inProgress", exitCode: null }]],
  ] as const) {
    landedTurn.items = [...items] as Record<string, unknown>[];
    assert.equal(await reconcile("workflow-landed"), null, label);
  }

  landedTurn.items = [admission("admission-2", "workflow-landed"), enqueue("command-2")];
  thread.turns = [ejectedTurn, landedTurn, { id: "turn-later", status: "completed", itemsView: "full",
    items: [enqueue("command-later")] }];
  assert.equal(await reconcile("workflow-landed"), null, "a later successful enqueue without an admission is ambiguous");
  thread.turns = [ejectedTurn, landedTurn, { id: "turn-interrupted", status: "interrupted", itemsView: "full",
    items: [enqueue("command-interrupted")] }];
  assert.equal(await reconcile("workflow-landed"), null,
    "a later enqueue that exited 0 still counts, although its interrupted turn could prove nothing itself");
  thread.turns = [{ ...ejectedTurn, status: "interrupted" }, landedTurn];
  assert.deepEqual(await reconcile("workflow-landed"), landed,
    "an earlier enqueue behind its own admission stays tied to it, whatever its turn's status");
  thread.turns = [ejectedTurn, { id: "turn-admitted", status: "completed", itemsView: "full",
    items: [admission("admission-2", "workflow-landed")] }, { ...landedTurn, items: [enqueue("command-2")] }];
  assert.equal(await reconcile("workflow-landed"), null, "an admission in another turn still cannot authorize the command");
});

test("historical reconciliation falls back to the durable rollout after App Server restart", async () => {
  const previousCodexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try {
    const h = makeHarness({
      resumeId: "thread-restarted", context: { kind: "native" }, env: { HOME: "/provider/home" },
    });
    const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1146 --squash --match-head-commit ${"a".repeat(40)}`;
    (h.driver as any).threadId = "thread-restarted";
    (h.driver as any).peer = {
      request: async () => ({
        thread: { id: "thread-restarted", status: { type: "idle" }, turns: [] },
      }),
    };
    let fallback: unknown[] | undefined;
    (h.driver as any).readRolloutProof = async (...args: unknown[]) => {
      fallback = args;
      return {
        commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
        providerThreadId: "thread-restarted",
        providerTurnId: "turn-historical",
        providerAdmissionItemId: "admission-historical",
        providerItemId: "command-historical",
      };
    };

    const proof = await h.driver.reconcileCompletedCommand?.("workflow-historical", command);
    assert.equal(proof?.providerItemId, "command-historical");
    assert.equal(typeof fallback?.[6], "function");
    assert.deepEqual(fallback?.slice(0, 6), [
      { kind: "native" }, "/provider/home/.codex", "thread-restarted", "workflow-historical", command, undefined,
    ]);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});

test("standalone CLI admissions reconcile in the active turn and preserve re-enqueue ordering", async () => {
  const h = makeHarness({ resumeId: "thread-cli", context: { kind: "native" } });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/4350 --squash --match-head-commit ${"a".repeat(40)}`;
  const admission = (occurrenceId: string) => ({ id: `admission-${occurrenceId}`, type: "commandExecution",
    command: `"$WOLLIPOG_CLI" decision consume ${occurrenceId} --snapshot '{"category":"pr_merge"}' --action '${JSON.stringify({
      kind: "pr_merge_enqueue", command,
    })}' --json`, status: "completed", exitCode: 0,
    aggregatedOutput: `Warning: example\n${JSON.stringify({ decision: { occurrenceId, status: "approved", actionAdmission: {
      kind: "pr_merge_enqueue", command, providerThreadId: "thread-cli", providerTurnId: "turn-cli",
    } } })}\n` });
  const enqueue = { id: "command-cli", type: "commandExecution", command, status: "completed", exitCode: 0 };
  const turn = { id: "turn-cli", status: "inProgress", itemsView: "full", items: [admission("workflow-cli"), enqueue] };
  (h.driver as any).threadId = "thread-cli";
  (h.driver as any).peer = { request: async () => ({ thread: { id: "thread-cli", turns: [turn] } }) };
  assert.equal((await h.driver.reconcileCompletedCommand("workflow-cli", command))?.providerItemId, "command-cli");
  const firstAdmission = turn.items[0]!;
  firstAdmission.command = `/usr/bin/zsh -lc '${firstAdmission.command.replaceAll("'", "'\\''")}'`;
  assert.ok(await h.driver.reconcileCompletedCommand("workflow-cli", command), "provider shell rendering preserves CLI admission JSON");
  turn.items.push({ ...enqueue, id: "neighbor", command: "gh pr view 4350 --json state" });
  assert.ok(await h.driver.reconcileCompletedCommand("workflow-cli", command));
  enqueue.exitCode = 1;
  let failure = "";
  const onFailure = (reason: string) => { failure = reason; };
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-cli", command, undefined, onFailure), null);
  assert.match(failure, /successful completion/u);
  enqueue.exitCode = 0;
  turn.items = [enqueue, admission("workflow-cli")];
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-cli", command, undefined, onFailure), null);
  assert.match(failure, /admission found after the command/u);
  turn.items = [admission("workflow-cli"), enqueue, admission("workflow-latest"), { ...enqueue, id: "latest" }];
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-cli", command), null);
  assert.equal((await h.driver.reconcileCompletedCommand("workflow-latest", command))?.providerItemId, "latest");
});

test("CLI arm without --action reconciles in a later turn from live and rollout history (#4647)", async () => {
  const thread = "thread-no-action", turn = "turn-arm", occurrence = "workflow-no-action";
  const command = "gh pr merge https://github.com/team/repo/pull/1 --squash --match-head-commit " + "a".repeat(40);
  const script = `"$WOLLIPOG_CLI" decision consume ${occurrence} --snapshot '{"category":"pr_merge"}' --json`;
  const output = JSON.stringify({ decision: { occurrenceId: occurrence, status: "approved", actionAdmission: {
    kind: "pr_merge_enqueue", command, providerThreadId: thread, providerTurnId: turn,
  } } });
  const admission = { id: "arm", type: "commandExecution", command: script, status: "completed",
    exitCode: 0, aggregatedOutput: output };
  const enqueue = { id: "enqueue", type: "commandExecution", command, status: "completed", exitCode: 0 };
  const h = makeHarness({ resumeId: thread, context: { kind: "native" } });
  (h.driver as any).threadId = thread;
  (h.driver as any).turnId = "turn-reconcile";
  let items = [admission, enqueue];
  (h.driver as any).peer = { request: async () => ({ thread: { id: thread, turns: [
    { id: turn, status: "completed", itemsView: "full", items },
    { id: "turn-reconcile", status: "inProgress", items: [] },
  ] } }) };
  const rollout = [
    JSON.stringify({ type: "session_meta", payload: { id: thread } }),
    ...[admission, enqueue].map((item) => JSON.stringify({ type: "event_msg", payload: {
      type: "item_completed", thread_id: thread, turn_id: turn, item: {
        type: "CommandExecution", id: item.id, status: item.status, exit_code: item.exitCode,
        command: ["/usr/bin/zsh", "-lc", item.command],
        aggregated_output: "aggregatedOutput" in item ? item.aggregatedOutput : "",
      },
    } })),
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: turn } }),
  ].join("\n");
  (h.driver as any).readRolloutProof = async (...args: any[]) =>
    parseCodexRolloutCompletedCommand(rollout, args[2], args[3], args[4], args[5], args[6]);
  const check = async () => {
    const proof = await h.driver.reconcileCompletedCommand(occurrence, command);
    assert.equal(proof?.providerAdmissionItemId, "arm");
    assert.equal(proof?.providerItemId, "enqueue");
  };
  admission.command = `/usr/bin/zsh -lc '${script.replaceAll("'", "'\\''")}'`;
  await check();
  items = [enqueue]; // Compacted thread/read must independently recover the same CLI arm.
  await check();
  const failureFor = async (candidate: typeof items) => {
    items = candidate;
    let failure = "";
    const proof = await h.driver.reconcileCompletedCommand(occurrence, command, undefined,
      (reason) => { failure = reason; });
    assert.equal(proof, null);
    return failure;
  };
  assert.match(await failureFor([enqueue, admission]), /admission found after the command/u);
  const other = { ...admission, id: "other", command: script.replace(occurrence, "workflow-other"),
    aggregatedOutput: output.replace(occurrence, "workflow-other") };
  assert.match(await failureFor([admission, other, enqueue]), /fenced by another admission/u);
  (h.driver as any).readRolloutProof = async (...args: any[]) =>
    parseCodexRolloutCompletedCommand(rollout.split("\n").filter((row) => !row.includes('"id":"arm"')).join("\n"),
      args[2], args[3], args[4], args[5], args[6]);
  assert.match(await failureFor([enqueue]), /admission not found/u);
});

test("concurrent command reconciliations keep their failure diagnostics local to the request", async () => {
  const h = makeHarness({ resumeId: "thread-concurrent", context: { kind: "native" } });
  (h.driver as any).threadId = "thread-concurrent";
  const command = "gh pr merge https://github.com/team/repo/pull/1 --squash --match-head-commit " + "a".repeat(40);
  const resolveReads: Array<(value: unknown) => void> = [];
  (h.driver as any).peer = { request: () => new Promise((resolve) => { resolveReads.push(resolve); }) };
  let firstFailure = "", secondFailure = "";
  const first = h.driver.reconcileCompletedCommand("workflow-first", command, undefined, (reason) => { firstFailure = reason; });
  const second = h.driver.reconcileCompletedCommand("workflow-second", command, undefined, (reason) => { secondFailure = reason; });
  const history = (status: string, exitCode: number | null) => ({ thread: { id: "thread-concurrent", turns: [
    { id: "turn-concurrent", status: "completed", itemsView: "full", items: [
      { type: "commandExecution", id: "command-concurrent", command, status, exitCode },
    ] },
  ] } });
  resolveReads[1]!(history("inProgress", null));
  assert.equal(await second, null);
  resolveReads[0]!(history("completed", 1));
  assert.equal(await first, null);
  assert.match(firstFailure, /successful completion/u);
  assert.match(secondFailure, /unfinished exact command/u);
});

test("historical CLI admission survives a live projection that retained only the successful command", async () => {
  const h = makeHarness({
    resumeId: "01a0a2e5-03a9-73e3-bcf9-bc2c857954e9",
    context: { kind: "native" },
  });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1146 --squash --match-head-commit ${"a".repeat(40)}`;
  const threadId = "01a0a2e5-03a9-73e3-bcf9-bc2c857954e9";
  const turnId = "01a0a330-d0e4-7491-b4a2-56196e78efcb";
  const commandItemId = "exec-7153a846-c3dc-427d-b5e0-d1f082a9bb4c";
  const legacyAdmission = {
    id: "exec-c580c084-62e9-447f-9e42-875107743998",
    type: "commandExecution",
    command: "legacy CLI action admission",
    status: "completed",
    exitCode: 0,
  };
  const commandItem = {
    id: commandItemId,
    type: "commandExecution",
    command,
    status: "completed",
    exitCode: 0,
  };
  let liveItems: Record<string, unknown>[] = [legacyAdmission, commandItem];
  (h.driver as any).threadId = threadId;
  (h.driver as any).peer = {
    request: async () => ({
      thread: {
        id: threadId,
        turns: [{
          id: turnId,
          status: "completed",
          itemsView: "full",
          items: liveItems,
        }],
      },
    }),
  };
  let fallbackFence: unknown = "not-called";
  const acceptedProof = {
    commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
    providerThreadId: threadId,
    providerTurnId: turnId,
    providerAdmissionItemId: "exec-c580c084-62e9-447f-9e42-875107743998",
    providerItemId: commandItemId,
  };
  let rolloutProof: typeof acceptedProof | null = acceptedProof;
  let fallbackCalls = 0;
  (h.driver as any).readRolloutProof = async (
    _context: unknown,
    _home: unknown,
    _threadId: unknown,
    _occurrenceId: unknown,
    _command: unknown,
    fence: unknown,
  ) => {
    fallbackCalls++;
    fallbackFence = fence;
    return rolloutProof;
  };

  assert.deepEqual(await h.driver.reconcileCompletedCommand?.(
    "workflow_e80c5fe8343d4c8582e3d3207434ec0f",
    command,
  ), acceptedProof);
  assert.equal(fallbackFence, undefined,
    "the rollout must independently prove the historical admission rather than inherit a live fence");
  for (const candidate of [
    { ...acceptedProof, commandDigest: "f".repeat(64) },
    { ...acceptedProof, providerThreadId: "thread-other" },
    { ...acceptedProof, providerTurnId: "turn-other" },
    { ...acceptedProof, providerItemId: "command-other" },
    { ...acceptedProof, providerAdmissionItemId: "" },
    { ...acceptedProof, providerAdmissionItemId: commandItemId },
  ]) {
    rolloutProof = candidate;
    assert.equal(await h.driver.reconcileCompletedCommand?.(
      "workflow_e80c5fe8343d4c8582e3d3207434ec0f",
      command,
    ), null, "every retained rollout coordinate remains mandatory and exact");
  }
  rolloutProof = acceptedProof;
  const callsBeforeVetoes = fallbackCalls;
  const mismatchedNativeAdmission = {
    id: "native-admission-wrong-occurrence",
    type: "mcpToolCall",
    server: "wollipog",
    tool: "consume_workflow_decision",
    arguments: {
      occurrenceId: "workflow-other",
      action: { kind: "pr_merge_enqueue", command },
    },
    status: "completed",
    error: null,
  };
  liveItems = [mismatchedNativeAdmission, commandItem];
  assert.equal(await h.driver.reconcileCompletedCommand?.(
    "workflow_e80c5fe8343d4c8582e3d3207434ec0f",
    command,
  ), null, "a mismatched native admission cannot be replaced by legacy rollout evidence");
  liveItems = [commandItem, mismatchedNativeAdmission];
  assert.equal(await h.driver.reconcileCompletedCommand?.(
    "workflow_e80c5fe8343d4c8582e3d3207434ec0f",
    command,
  ), null, "a wrong-order native admission cannot be replaced by legacy rollout evidence");
  liveItems = [legacyAdmission, commandItem, { ...commandItem, id: "command-replay" }];
  assert.equal(await h.driver.reconcileCompletedCommand?.(
    "workflow_e80c5fe8343d4c8582e3d3207434ec0f",
    command,
  ), null, "duplicate successful live commands remain replay-ambiguous");
  assert.equal(fallbackCalls, callsBeforeVetoes,
    "live native-admission mismatch, wrong order, and replay ambiguity must reject before rollout lookup");
});

test("historical reconciliation never overrides an exact command rejected by live history", async () => {
  const h = makeHarness({ resumeId: "thread-live", context: { kind: "native" } });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1146 --squash --match-head-commit ${"a".repeat(40)}`;
  (h.driver as any).threadId = "thread-live";
  (h.driver as any).peer = {
    request: async () => ({
      thread: {
        id: "thread-live",
        turns: [{
          id: "turn-interrupted",
          status: "interrupted",
          itemsView: "full",
          items: [{
            type: "commandExecution", id: "command-live", command, status: "completed", exitCode: 0,
          }],
        }],
      },
    }),
  };
  let fallbackCalled = false;
  (h.driver as any).readRolloutProof = async () => {
    fallbackCalled = true;
    return {
      commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
      providerThreadId: "thread-live",
      providerTurnId: "turn-interrupted",
      providerItemId: "command-live",
    };
  };

  assert.equal(await h.driver.reconcileCompletedCommand?.("workflow-live", command, {
    providerThreadId: "thread-live",
    providerTurnId: "turn-interrupted",
    providerItemId: "command-live",
  }), null);
  assert.equal(fallbackCalled, false);
});

test("historical reconciliation searches the provider's inherited native CODEX_HOME", async () => {
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = "/provider/codex-home";
  try {
    const h = makeHarness({ resumeId: "thread-home", context: { kind: "native" } });
    const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1146 --squash --match-head-commit ${"a".repeat(40)}`;
    (h.driver as any).threadId = "thread-home";
    (h.driver as any).peer = null;
    let configuredHome: unknown;
    (h.driver as any).readRolloutProof = async (_context: unknown, codexHome: unknown) => {
      configuredHome = codexHome;
      return null;
    };
    await h.driver.reconcileCompletedCommand?.("workflow-home", command);
    assert.equal(configuredHome, "/provider/codex-home");
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

test("historical reconciliation reads only the exact runner-attested transcript bind", async () => {
  const h = makeHarness({ resumeId: "thread-bind", context: { kind: "native" }, env: { CODEX_HOME: "/provider/home" },
    isolation: { backend: "bwrap", command: "bwrap", args: [], network: "inherit", writableBinds: [
      { source: "/runner/private/session/sessions", target: "/provider/home/sessions" },
      { source: "/runner/other/sessions", target: "/other/home/sessions" },
    ] } });
  (h.driver as any).threadId = "thread-bind";
  let home: unknown;
  (h.driver as any).readRolloutProof = async (_context: unknown, codexHome: unknown) => { home = codexHome; return null; };
  await h.driver.reconcileCompletedCommand("workflow-bind", "gh pr merge example");
  assert.equal(home, "/runner/private/session");
});

test("historical reconciliation derives a POSIX Codex home for Direct WSL", async () => {
  const h = makeHarness({
    resumeId: "thread-wsl-home",
    context: { kind: "wsl", distro: "Ubuntu" },
    env: { HOME: "/home/provider" },
  });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1146 --squash --match-head-commit ${"a".repeat(40)}`;
  (h.driver as any).threadId = "thread-wsl-home";
  (h.driver as any).peer = null;
  let configuredHome: unknown;
  (h.driver as any).readRolloutProof = async (_context: unknown, codexHome: unknown) => {
    configuredHome = codexHome;
    return null;
  };
  await h.driver.reconcileCompletedCommand?.("workflow-wsl-home", command);
  assert.equal(configuredHome, "/home/provider/.codex");
});

test("historical reconciliation accepts one exact completed command from a durable runner receipt fence", async () => {
  const h = makeHarness({ resumeId: "thread-cli" });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1162 --squash --match-head-commit ${"b".repeat(40)}`;
  (h.driver as any).threadId = "thread-cli";
  (h.driver as any).readRolloutProof = async () => null;
  (h.driver as any).peer = {
    request: async () => ({
      thread: {
        id: "thread-cli",
        status: { type: "idle" },
        turns: [{
          id: "provider-turn-cli",
          status: "completed",
          itemsView: "full",
          items: [{
            id: "command-cli",
            type: "commandExecution",
            command,
            status: "completed",
            exitCode: 0,
          }],
        }],
      },
    }),
  };

  const fence = {
    providerThreadId: "thread-cli",
    providerTurnId: "provider-turn-cli",
    providerItemId: "command-cli",
  };
  assert.deepEqual(await h.driver.reconcileCompletedCommand("workflow-cli", command, fence), {
    commandDigest: createHash("sha256").update(command, "utf8").digest("hex"),
    providerThreadId: "thread-cli",
    providerTurnId: "provider-turn-cli",
    providerItemId: "command-cli",
  });
  for (const candidate of [
    { ...fence, providerThreadId: "thread-other" },
    { ...fence, providerTurnId: "provider-turn-other" },
    { ...fence, providerItemId: "command-other" },
    undefined,
  ]) {
    assert.equal(await h.driver.reconcileCompletedCommand("workflow-cli", command, candidate), null,
      "every runner receipt coordinate is mandatory and exact");
  }
});

test("a runner receipt fence cannot disambiguate replayed successful commands", async () => {
  const h = makeHarness({ resumeId: "thread-cli" });
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1162 --squash --match-head-commit ${"b".repeat(40)}`;
  (h.driver as any).threadId = "thread-cli";
  (h.driver as any).peer = {
    request: async () => ({
      thread: {
        id: "thread-cli",
        status: { type: "idle" },
        turns: [{
          id: "provider-turn-cli",
          status: "completed",
          itemsView: "full",
          items: ["command-cli", "command-replay"].map((id) => ({
            id, type: "commandExecution", command, status: "completed", exitCode: 0,
          })),
        }],
      },
    }),
  };
  assert.equal(await h.driver.reconcileCompletedCommand("workflow-cli", command, {
    providerThreadId: "thread-cli",
    providerTurnId: "provider-turn-cli",
    providerItemId: "command-cli",
  }), null);
});

test("historical reconciliation rejects failed, partial, mismatched, and replay-ambiguous history", async () => {
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1146 --squash --match-head-commit ${"a".repeat(40)}`;
  for (const mismatch of [
    "admission", "admission_result", "admission_duplicate", "order",
    "failed", "partial", "command", "duplicate",
  ] as const) {
    const h = makeHarness({ resumeId: "thread-legacy" });
    (h.driver as any).readRolloutProof = async () => null;
    (h.driver as any).threadId = "thread-legacy";
    const item = {
      id: "command-legacy",
      type: "commandExecution",
      command: mismatch === "command" ? `${command} --delete-branch` : command,
      status: "completed",
      exitCode: mismatch === "failed" ? 1 : 0,
    };
    const admission = {
      id: "admission-legacy",
      type: "mcpToolCall",
      server: "wollipog",
      tool: "consume_workflow_decision",
      arguments: {
        occurrenceId: mismatch === "admission" ? "workflow-wrong" : "workflow-legacy",
        action: { kind: "pr_merge_enqueue", command },
      },
      status: "completed",
      error: null,
      result: { content: [{ type: "text", text: JSON.stringify({
        decision: {
          occurrenceId: "workflow-legacy",
          status: mismatch === "admission_result" ? "denied" : "approved",
          actionAdmission: { kind: "pr_merge_enqueue", command },
        },
      }) }] },
    };
    (h.driver as any).peer = {
      request: async () => ({
        thread: {
          id: "thread-legacy",
          status: { type: "idle" },
          turns: [{
            id: "turn-legacy",
            status: "completed",
            itemsView: mismatch === "partial" ? "summary" : "full",
            items: mismatch === "duplicate"
              ? [admission, item, { ...item, id: "command-replay" }]
              : mismatch === "admission_duplicate"
                ? [admission, { ...admission, id: "admission-replay" }, item]
                : mismatch === "order" ? [item, admission] : [admission, item],
          }],
        },
      }),
    };
    assert.equal(await h.driver.reconcileCompletedCommand("workflow-legacy", command), null,
      `${mismatch} fails closed`);
  }
});

test("only auto-review approval requests carry Guardian escalation provenance", () => {
  for (const [mode, escalated] of [[undefined, true], ["on-request", false]] as const) {
    const h = makeHarness({ config: mode ? cfg(mode) : {} as SessionConfig });
    const requests = new Map<string, (params: any) => Promise<any>>();
    (h.driver as any).registerHandlers({
      onRequest: (method: string, handler: (params: any) => Promise<any>) => requests.set(method, handler),
      onNotification: () => {},
    });
    void requests.get("item/commandExecution/requestApproval")!({ approvalId: `a-${mode ?? "auto"}`, command: "deploy" });
    const event = h.events.at(-1);
    assert.equal(event?.kind, "permission_request");
    if (event?.kind === "permission_request") {
      assert.deepEqual(event.context?.escalatedBy, escalated ? { kind: "agent", id: "codex-guardian" } : undefined);
    }
  }
});

test("requestApproval emits command identity only for the live root provider invocation", () => {
  const command = "git status --short";
  const emit = (params: Record<string, unknown>, active = true) => {
    const h = makeHarness();
    (h.driver as any).threadId = "root-thread";
    (h.driver as any).turnId = "root-turn";
    (h.driver as any).promptBusy = active;
    (h.driver as any).turnResolve = active ? (() => {}) : null;
    const requests = new Map<string, (params: any) => Promise<any>>();
    (h.driver as any).registerHandlers({
      onRequest: (method: string, handler: (request: any) => Promise<any>) => requests.set(method, handler),
      onNotification: () => {},
    });
    void requests.get("item/commandExecution/requestApproval")!({ approvalId: "approval", ...params });
    const event = h.events.at(-1);
    assert.equal(event?.kind, "permission_request");
    return event?.kind === "permission_request" ? event.context : undefined;
  };

  assert.equal(emit({
    threadId: "root-thread", turnId: "root-turn", itemId: "command-1", command,
  })?.commandIdentity?.input, command);
  assert.equal(emit({
    threadId: "child-thread", turnId: "root-turn", itemId: "command-1", command,
  })?.commandIdentity, undefined, "a subagent thread cannot carry root command identity");
  assert.equal(emit({
    threadId: "root-thread", turnId: "root-turn", itemId: "command-1", command,
  }, false)?.commandIdentity, undefined, "a request outside a live root turn cannot carry command identity");
});

test("App Server command approval context recovers only an exact provider shell wrapper", () => {
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1140 --squash --match-head-commit ${"a".repeat(40)}`;
  const root = { threadId: "root-thread", turnId: "root-turn" };
  const correlated = { threadId: root.threadId, turnId: root.turnId, itemId: "command-1" };
  const wrapped = approvalContext("item/commandExecution/requestApproval", {
    ...correlated, command: `/usr/bin/zsh -c '${command}'`,
  }, false, root);
  assert.equal(wrapped.input, command);
  assert.deepEqual(wrapped.commandIdentity, {
    transport: "codex-app-server",
    ...correlated,
    input: command,
  });
  assert.equal(approvalContext("item/commandExecution/requestApproval", {
    ...correlated, command,
  }, false, root).commandIdentity?.input, command,
    "older raw provider input remains compatible");
  assert.equal(approvalContext("item/commandExecution/requestApproval", {
    ...correlated, command: `/usr/bin/zsh -c '${command}' trailing`,
  }, false, root).commandIdentity?.input, `/usr/bin/zsh -c '${command}' trailing`,
  "a non-canonical wrapper remains unmatched and fails closed downstream");
  for (const unsupported of [
    `/opt/custom-shell -c '${command}'`,
    `/usr/bin/zsh -c \"${command}\"`,
    "/usr/bin/zsh -c 'echo'",
  ]) {
    assert.equal(approvalContext("item/commandExecution/requestApproval", {
      ...correlated, command: unsupported,
    }, false, root).commandIdentity?.input, unsupported, "unsupported wrappers remain exact and unmatched");
  }
});

test("App Server approval reasons stay display-only and command identity requires exact root correlation", () => {
  const command = `gh pr merge https://github.com/picoduck/wollipog/pull/1140 --squash --match-head-commit ${"a".repeat(40)}`;
  const wrapped = `/usr/bin/zsh -lc '${command}'`;
  const root = { threadId: "root-thread", turnId: "root-turn" };
  const base = { threadId: root.threadId, turnId: root.turnId, itemId: "command-1" };

  for (const [name, commandValue] of [
    ["missing", undefined],
    ["null", null],
    ["empty", ""],
    ["malformed", { rendered: command }],
  ] as const) {
    const context = approvalContext("item/commandExecution/requestApproval", {
      ...base,
      ...(commandValue === undefined ? {} : { command: commandValue }),
      reason: command,
    }, false, root);
    assert.equal(context.input, command, `${name} command retains the reason only for display`);
    assert.equal(context.commandIdentity, undefined, `${name} command cannot derive identity from reason`);
  }
  for (const reason of [command, wrapped]) {
    const context = approvalContext("item/commandExecution/requestApproval", {
      ...base, reason,
    }, false, root);
    assert.equal(context.input, reason, "raw and wrapped reasons retain their display spelling");
    assert.equal(context.commandIdentity, undefined, "a canonical-looking reason is never command identity");
  }
  const networkOnly = approvalContext("item/commandExecution/requestApproval", {
    ...base, reason: command, permissions: { network: true },
  }, false, root);
  assert.equal(networkOnly.network, "requested");
  assert.equal(networkOnly.commandIdentity, undefined);

  for (const params of [
    { ...base, threadId: "child-thread", command },
    { ...base, turnId: "stale-turn", command },
    { threadId: root.threadId, turnId: root.turnId, command },
  ]) {
    assert.equal(
      approvalContext("item/commandExecution/requestApproval", params, false, root).commandIdentity,
      undefined,
      "foreign thread, stale turn, and missing item identities fail closed",
    );
  }
});

test("approvalContext exposes bounded Codex tool/path/network/branch selectors", () => {
  const selected = approvalContext("item/fileChange/requestApproval", {
    changes: [{ path: "/repo/a.ts" }],
    permissions: { network: true },
    branchName: "feature/x",
    reason: "apply patch",
  }, true);
  // The runner-observed `dev:ino` (of the nearest existing ancestor for a file to be created) is
  // host-specific; its shape is checked, then the rest of the context compared exactly.
  const target = selected.operation?.filesystem?.targets[0];
  assert.match(target?.identity ?? "", /^\d+:\d+(?::missing)?$/u);
  delete target?.identity;
  assert.deepEqual(selected, {
    toolName: "fileChange",
    providerPermissionExpansion: true,
    input: "apply patch",
    operation: { kind: "file", path: "/repo/a.ts", filesystem: { targets: [{ path: "/repo/a.ts", resolvedPath: "/repo/a.ts" }] } },
    path: "/repo/a.ts",
    network: "requested",
    branch: "feature/x",
    escalatedBy: { kind: "agent", id: "codex-guardian" },
  });
  assert.equal(approvalContext("item/commandExecution/requestApproval", { command: "x".repeat(3000) }, false).input?.length, 2003);
  assert.equal(approvalContext("item/fileChange/requestApproval", {
    changes: [{ path: "/repo/a.ts" }, { path: "/outside/b.ts" }],
  }, false).path, undefined, "multi-file approvals cannot be authorized by only their first path");
});

test("authority provenance uses concrete operations, never display reasons or a misleading first file", () => {
  assert.equal(approvalContext("item/commandExecution/requestApproval", {
    reason: "cat src/authentication.ts", operation: { kind: "command", input: "cat src/authentication.ts" },
  }, false).operation, undefined, "provider reason and authored metadata do not attest an operation");
  assert.deepEqual(approvalContext("item/commandExecution/requestApproval", {
    command: "git diff -- src/authentication.ts", cwd: "/repo",
  }, false).operation, { kind: "command", input: "git diff -- src/authentication.ts", cwd: "/repo" });
  assert.equal(approvalContext("item/commandExecution/requestApproval", { command: "x".repeat(3000) }, false).operation, undefined);
  assert.equal(approvalContext("item/fileChange/requestApproval", {
    path: "/repo/auth.ts", changes: [{ path: "/repo/auth.ts" }, { path: "/outside/auth.ts" }],
  }, false).operation, undefined);
  assert.equal(approvalContext("item/fileChange/requestApproval", {
    path: "/repo/auth.ts", changes: [{ path: "/outside/auth.ts" }],
  }, false).operation, undefined);
  assert.deepEqual(approvalContext("item/permissions/requestApproval", { permissions: { network: true } }, false).operation,
    { kind: "permission_grant", lifetime: "session" });
  for (const envelope of [{ networkApprovalContext: { host: "fixture.invalid" } }, { additionalPermissions: { fileSystem: {} } }]) {
    assert.equal(approvalContext("item/commandExecution/requestApproval", { command: "git status --short", cwd: "/repo", ...envelope }, false).providerPermissionExpansion, true);
  }
});

test("approvalResponse: command/file approvals use {decision: accept|decline}", () => {
  for (const m of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]) {
    assert.deepEqual(approvalResponse(m, { command: "ls" }, true), { decision: "accept" });
    assert.deepEqual(approvalResponse(m, { command: "ls" }, false), { decision: "decline" });
  }
});

test("approvalResponse: permissions approvals use {permissions, scope} — NOT a decision", () => {
  const params = { itemId: "p1", permissions: { fileSystem: { writableRoots: ["/x"] } } };
  // allow -> grant exactly what was requested, for the session
  assert.deepEqual(approvalResponse("item/permissions/requestApproval", params, true), {
    permissions: { fileSystem: { writableRoots: ["/x"] } },
    scope: "session",
  });
  // deny -> grant nothing
  assert.deepEqual(approvalResponse("item/permissions/requestApproval", params, false), {
    permissions: {},
    scope: "turn",
  });
  // a permissions response must never carry a `decision` key
  assert.equal("decision" in approvalResponse("item/permissions/requestApproval", params, true), false);
});

test("permission-profile option discloses the session lifetime returned to Codex", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, id?: string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });
  const pending = requests.get("item/permissions/requestApproval")!({ permissions: { network: true } }, "session-grant");
  const event = h.events.at(-1);
  assert.equal(event?.kind, "permission_request");
  if (event?.kind === "permission_request") {
    assert.deepEqual(event.options[0], { optionId: "allow", name: "Allow for Session", kind: "allow_always" });
    h.driver.resolvePermission("session-grant", "allow");
    assert.deepEqual(await pending, { permissions: { network: true }, scope: "session" });
  }
  h.driver.dispose();
});

test("resolvePermission builds the permissions-grant shape for a permissions request", () => {
  const h = makeHarness();
  let sent: unknown = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pending: Map<string, any> = (h.driver as any).pendingApprovals;
  pending.set("p1", { method: "item/permissions/requestApproval", params: { permissions: { network: true } }, resolve: (r: unknown) => (sent = r) });
  h.driver.resolvePermission("p1", "allow");
  assert.deepEqual(sent, { permissions: { network: true }, scope: "session" });
});

test("streamed text preserves provider ids and completion never adds an old-web duplicate", () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  const messageDelta = notifications.get("item/agentMessage/delta")!;
  const thoughtDelta = notifications.get("item/reasoning/delta")!;
  messageDelta({ itemId: "m1", delta: "streamed " });
  messageDelta({ itemId: "m1", delta: "already" });
  messageDelta({ itemId: "m2", delta: "second" });
  thoughtDelta({ itemId: "r1", delta: "thought" });

  const beforeCompletion = [...h.events];
  // Exact and differing authoritative completions are both suppressed. This preserves the
  // pre-v70 event sequence for an older web client, which otherwise renders a duplicate bubble.
  h.onItem({ type: "agentMessage", id: "m1", text: "streamed already" }, true);
  h.onItem({ type: "agentMessage", id: "m2", text: "different authoritative text" }, true);
  h.onItem({ type: "reasoning", id: "r1", text: "different thought" }, true);
  assert.deepEqual(h.events, beforeCompletion);
  assert.deepEqual(h.events, [
    { kind: "agent_message", text: "streamed ", messageId: "m1" },
    { kind: "agent_message", text: "already", messageId: "m1" },
    { kind: "agent_message", text: "second", messageId: "m2" },
    { kind: "agent_thought", text: "thought", messageId: "r1" },
  ]);

  // A completion-only item remains one event for old clients and is explicitly whole for new ones.
  h.onItem({ type: "agentMessage", id: "m2", text: "never streamed" }, true);
  h.onItem({ type: "agentMessage", id: "m3", text: "never streamed" }, true);
  assert.deepEqual(h.events.at(-1), {
    kind: "agent_message",
    text: "never streamed",
    messageId: "m3",
    final: true,
  });
});

test("streamed Codex response emits one content-free completion at successful turn settlement", async () => {
  const h = makeHarness();
  const notifications = notificationHandlers(h.driver);
  const reason = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });
  (h.driver as any).promptBusy = true;
  (h.driver as any).turnId = "streamed-turn";
  notifications.get("item/agentMessage/delta")!({ itemId: "m-streamed", delta: "answer" });
  h.onItem({ type: "agentMessage", id: "m-streamed", text: "answer" }, true);
  assert.deepEqual(h.events, [
    { kind: "agent_message", text: "answer", messageId: "m-streamed" },
  ], "chunks remain the only transcript content before turn completion");

  notifications.get("turn/completed")!({ turn: { id: "streamed-turn", status: "completed" } });
  assert.equal(await reason, "end_turn");
  assert.deepEqual(h.events, [
    { kind: "agent_message", text: "answer", messageId: "m-streamed" },
    { kind: "agent_response_completed" },
  ]);

  notifications.get("turn/completed")!({ turn: { id: "streamed-turn", status: "completed" } });
  assert.equal(
    h.events.filter((event) => event.kind === "agent_response_completed").length,
    1,
    "duplicate or replayed terminal evidence cannot emit a second marker",
  );
});

test("prompt() fails fast (refusal + error) when the app-server is not running", async () => {
  const h = makeHarness(); // constructed but never initialize()d -> peer is null
  const reason = await h.driver.prompt("do something");
  assert.equal(reason, "refusal");
  assert.equal(
    h.events.some((e) => (e as { kind: string }).kind === "error"),
    true,
  );
});

test("provider-controlled diagnostics are bounded before reaching stderr", async () => {
  const h = makeHarness();
  const requests = new Map<string, (params: any, requestId: number | string) => Promise<any>>();
  (h.driver as any).registerHandlers({
    onRequest: (method: string, handler: (params: any, requestId: number | string) => Promise<any>) => requests.set(method, handler),
    onNotification: () => {},
  });

  const parkedApproval = requests.get("item/commandExecution/requestApproval")!({ command: "pnpm test" }, "parked");
  const eventsBeforeOversizedMode = h.events.length;
  assert.deepEqual(await requests.get("mcpServer/elicitation/request")!({
    mode: "z".repeat(50_000),
    serverName: "Oversized MCP",
    threadId: "thread-diagnostic",
    message: "Extended schema",
    requestedSchema: { type: "object", properties: { value: { type: "string" } } },
  }, "oversized-mode"), { action: "cancel", content: null, _meta: null });
  const oversized = h.stderr.at(-1)!;
  assert.match(oversized, /unsupported or malformed Codex MCP elicitation mode=z+…/);
  assert.ok(oversized.length < 200, `diagnostic must stay bounded, got ${oversized.length} characters`);
  assert.equal(h.events.length, eventsBeforeOversizedMode, "a malformed elicitation must not displace the parked approval");

  // A non-primitive mode is never stringified in full: the provider controls its size.
  assert.deepEqual(await requests.get("mcpServer/elicitation/request")!({
    mode: { nested: "x".repeat(50_000) },
    serverName: "Structured MCP",
    threadId: "thread-diagnostic",
    message: "Extended schema",
  }, "object-mode"), { action: "cancel", content: null, _meta: null });
  assert.equal(h.stderr.at(-1), "unsupported or malformed Codex MCP elicitation mode=[object] — canceling it");

  assert.equal(h.driver.resolvePermission("parked", "accept"), true);
  assert.deepEqual(await parkedApproval, { decision: "accept" });
});

test("diagnosticValue bounds every provider-controlled shape", () => {
  assert.equal(diagnosticValue(undefined), "?");
  assert.equal(diagnosticValue(null), "?");
  assert.equal(diagnosticValue("form"), "form");
  assert.equal(diagnosticValue(7), "7");
  assert.equal(diagnosticValue(["a".repeat(50_000)]), "[object]");
  assert.equal(diagnosticValue("a".repeat(500)), `${"a".repeat(120)}…`);
});

test("multi-response usage publishes replay-safe live deltas while context uses only the final request", () => {
  const h = makeHarness({ config: { model: "gpt-5.5-codex" } as DriverOptions["config"] });
  const gauges: Array<{ contextTokensUsed: number; contextWindow: number }> = [];
  (h.driver as any).cb.onAcpUsage = (usage: { contextTokensUsed: number; contextWindow: number }) => gauges.push(usage);
  const notifications = new Map<string, (params: any) => void>();
  (h.driver as any).registerHandlers({
    onRequest: () => {},
    onNotification: (method: string, handler: (params: any) => void) => notifications.set(method, handler),
  });
  (h.driver as any).eventContext = () => ({ accepted: true });
  (h.driver as any).beginRootTurnUsage();
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "t1",
    tokenUsage: {
      last: { inputTokens: 11_000, outputTokens: 600, cachedInputTokens: 9_000, cacheCreationInputTokens: 100, reasoningOutputTokens: 200 },
      total: { inputTokens: 111_000, outputTokens: 10_600, cachedInputTokens: 89_000, cacheCreationInputTokens: 500, reasoningOutputTokens: 1_200 },
      modelContextWindow: 258_400,
    },
  });
  assert.deepEqual(h.events, [{
    kind: "token_usage",
    inputTokens: 11_000,
    outputTokens: 600,
    cachedInputTokens: 9_000,
    cacheCreationInputTokens: 100,
    reasoningOutputTokens: 200,
    model: "gpt-5.5-codex",
    pricingContext: { requestInputTokens: 11_000, serviceTier: "default" },
  }], "the first response is observable before turn completion");
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "t1",
    tokenUsage: {
      last: { inputTokens: 12_000, outputTokens: 700, cachedInputTokens: 8_000, cacheCreationInputTokens: 50, reasoningOutputTokens: 300 },
      total: { inputTokens: 123_000, outputTokens: 11_300, cachedInputTokens: 97_000, cacheCreationInputTokens: 550, reasoningOutputTokens: 1_500 },
      modelContextWindow: 258_400,
    },
  });
  assert.deepEqual(gauges, [
    { contextTokensUsed: 11_600, contextWindow: 258_400 },
    { contextTokensUsed: 12_700, contextWindow: 258_400 },
  ], "each gauge uses one request, never the cumulative billable total");
  (h.driver as any).emitPendingTurnUsage();
  assert.deepEqual(h.events, [
    {
      kind: "token_usage",
      inputTokens: 11_000,
      outputTokens: 600,
      cachedInputTokens: 9_000,
      cacheCreationInputTokens: 100,
      reasoningOutputTokens: 200,
      model: "gpt-5.5-codex",
       pricingContext: { requestInputTokens: 11_000, serviceTier: "default" },},
    {
      kind: "token_usage",
      inputTokens: 12_000,
      outputTokens: 700,
      cachedInputTokens: 8_000,
      cacheCreationInputTokens: 50,
      reasoningOutputTokens: 300,
      model: "gpt-5.5-codex",
       pricingContext: { requestInputTokens: 12_000, serviceTier: "default" },},
  ], "a repeated flush cannot double-count already published live usage");

  const unpinned = makeHarness({ config: { model: "default" } as DriverOptions["config"] });
  (unpinned.driver as any).pendingTurnUsage = { input: 1, output: 1 };
  (unpinned.driver as any).emitPendingTurnUsage();
  assert.equal("model" in unpinned.events[0]!, false, "an unpinned model is not guessed");
});

test("resumed thread totals establish a baseline and replayed history is never billed again", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "resumed-thread";
  const notifications = notificationHandlers(h.driver);
  const historical = {
    threadId: "resumed-thread",
    turnId: "historical-turn",
    tokenUsage: {
      last: { inputTokens: 20, outputTokens: 4, cachedInputTokens: 10, reasoningOutputTokens: 2 },
      total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, reasoningOutputTokens: 8 },
    },
  };
  (h.driver as any).completedTurnId = "historical-turn";
  (h.driver as any).beginRootTurnUsage();
  notifications.get("thread/tokenUsage/updated")!(historical);
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "resumed-thread",
    turnId: "new-turn",
    tokenUsage: {
      last: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 5, reasoningOutputTokens: 1 },
      total: { inputTokens: 110, outputTokens: 23, cachedInputTokens: 65, reasoningOutputTokens: 9 },
    },
  });
  notifications.get("turn/completed")!({
    threadId: "resumed-thread",
    turn: { id: "new-turn", status: "completed" },
  });
  assert.deepEqual(h.events, [{
    kind: "token_usage", inputTokens: 10, outputTokens: 3, cachedInputTokens: 5, reasoningOutputTokens: 1,
    pricingContext: { requestInputTokens: 10, serviceTier: "default" },}]);
});

test("resumed history received before the first prompt establishes a baseline without rebilling", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "resumed-thread";
  const notifications = notificationHandlers(h.driver);
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "resumed-thread",
    turnId: "historical-turn",
    tokenUsage: {
      last: { inputTokens: 20, outputTokens: 4, cachedInputTokens: 10 },
      total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
    },
  });
  assert.deepEqual(h.events, [], "startup history is a baseline, not a live turn");

  (h.driver as any).beginRootTurnUsage();
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "resumed-thread",
    turnId: "new-turn",
    tokenUsage: {
      last: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 5 },
      total: { inputTokens: 110, outputTokens: 23, cachedInputTokens: 65 },
    },
  });
  assert.deepEqual(h.events, [{
    kind: "token_usage", inputTokens: 10, outputTokens: 3, cachedInputTokens: 5,
    pricingContext: { requestInputTokens: 10, serviceTier: "default" },}]);
});

test("failed and interrupted turns emit the complete cumulative usage exactly once", async () => {
  for (const [status, expectedStop] of [["failed", "refusal"], ["interrupted", "cancelled"]] as const) {
    const h = makeHarness();
    (h.driver as any).threadId = `root-${status}`;
    (h.driver as any).turnId = `turn-${status}`;
    (h.driver as any).promptBusy = true;
    (h.driver as any).beginRootTurnUsage();
    const notifications = notificationHandlers(h.driver);
    const stopped = new Promise<string>((resolve) => { (h.driver as any).turnResolve = resolve; });
    notifications.get("thread/tokenUsage/updated")!({
      threadId: `root-${status}`,
      turnId: `turn-${status}`,
      tokenUsage: {
        last: { inputTokens: 4, outputTokens: 2, cachedInputTokens: 3, reasoningOutputTokens: 1 },
        total: { inputTokens: 104, outputTokens: 12, cachedInputTokens: 83, reasoningOutputTokens: 5 },
      },
    });
    notifications.get("thread/tokenUsage/updated")!({
      threadId: `root-${status}`,
      turnId: `turn-${status}`,
      tokenUsage: {
        last: { inputTokens: 6, outputTokens: 3, cachedInputTokens: 4, reasoningOutputTokens: 2 },
        total: { inputTokens: 110, outputTokens: 15, cachedInputTokens: 87, reasoningOutputTokens: 7 },
      },
    });
    assert.equal(h.events.filter((event) => event.kind === "token_usage").length, 2,
      `${status} usage must be live before settlement`);
    notifications.get("turn/completed")!({
      threadId: `root-${status}`,
      turn: { id: `turn-${status}`, status, ...(status === "failed" ? { error: "provider failed" } : {}) },
    });
    assert.equal(await stopped, expectedStop);
    assert.deepEqual(h.events.filter((event) => event.kind === "token_usage"), [
      { kind: "token_usage", inputTokens: 4, outputTokens: 2, cachedInputTokens: 3, reasoningOutputTokens: 1, pricingContext: { requestInputTokens: 4, serviceTier: "default" },},
      { kind: "token_usage", inputTokens: 6, outputTokens: 3, cachedInputTokens: 4, reasoningOutputTokens: 2, pricingContext: { requestInputTokens: 6, serviceTier: "default" },},
    ], "settlement adds no duplicate usage");
  }
});

test("legacy last-only usage accumulates distinct responses and ignores exact notification replay", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "legacy-thread";
  (h.driver as any).beginRootTurnUsage();
  const notifications = notificationHandlers(h.driver);
  const first = {
    threadId: "legacy-thread",
    tokenUsage: { last: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2, reasoningOutputTokens: 2 } },
  };
  notifications.get("thread/tokenUsage/updated")!(first);
  notifications.get("thread/tokenUsage/updated")!(first);
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "legacy-thread",
    tokenUsage: { last: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 1, reasoningOutputTokens: 9 } },
  });
  (h.driver as any).emitPendingTurnUsage();
  assert.deepEqual(h.events, [
    { kind: "token_usage", inputTokens: 7, outputTokens: 3, cachedInputTokens: 2, reasoningOutputTokens: 2, pricingContext: { requestInputTokens: 7, serviceTier: "default" },},
    { kind: "token_usage", inputTokens: 5, outputTokens: 2, cachedInputTokens: 1, reasoningOutputTokens: 2, pricingContext: { requestInputTokens: 5, serviceTier: "default" },},
  ], "distinct responses publish live while exact notification replay stays idempotent");
});

test("legacy lastTurn snapshots replace rather than add their running turn total", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "legacy-turn-thread";
  (h.driver as any).beginRootTurnUsage();
  const notifications = notificationHandlers(h.driver);
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "legacy-turn-thread",
    tokenUsage: { lastTurn: { inputTokens: 12, outputTokens: 5, cachedInputTokens: 4 } },
  });
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "legacy-turn-thread",
    tokenUsage: { lastTurn: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2 } },
  });
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "legacy-turn-thread",
    tokenUsage: { lastTurn: { inputTokens: 15, outputTokens: 7, cachedInputTokens: 6 } },
  });
  (h.driver as any).emitPendingTurnUsage();
  assert.deepEqual(h.events, [
    { kind: "token_usage", inputTokens: 12, outputTokens: 5, cachedInputTokens: 4, pricingContext: { requestInputTokens: undefined, serviceTier: "default" },},
    { kind: "token_usage", inputTokens: 3, outputTokens: 2, cachedInputTokens: 2, pricingContext: { requestInputTokens: undefined, serviceTier: "default" },},
  ]);
});

test("fields omitted from cumulative totals accumulate from distinct per-response usage", () => {
  const h = makeHarness();
  (h.driver as any).threadId = "partial-total-thread";
  (h.driver as any).beginRootTurnUsage();
  const notifications = notificationHandlers(h.driver);
  const first = {
    threadId: "partial-total-thread",
    tokenUsage: {
      last: { inputTokens: 7, outputTokens: 3, cacheCreationInputTokens: 2 },
      total: { inputTokens: 107, outputTokens: 13 },
    },
  };
  notifications.get("thread/tokenUsage/updated")!(first);
  notifications.get("thread/tokenUsage/updated")!(first);
  notifications.get("thread/tokenUsage/updated")!({
    threadId: "partial-total-thread",
    tokenUsage: {
      last: { inputTokens: 5, outputTokens: 2, cacheCreationInputTokens: 1 },
      total: { inputTokens: 112, outputTokens: 15 },
    },
  });
  (h.driver as any).emitPendingTurnUsage();
  assert.deepEqual(h.events, [
    {
      kind: "token_usage", inputTokens: 7, outputTokens: 3, cachedInputTokens: undefined,
      cacheCreationInputTokens: 2,
       pricingContext: { requestInputTokens: 7, serviceTier: "default" },},
    {
      kind: "token_usage", inputTokens: 5, outputTokens: 2, cachedInputTokens: undefined,
      cacheCreationInputTokens: 1,
       pricingContext: { requestInputTokens: 5, serviceTier: "default" },},
  ]);
});


test("queued Codex model and tier changes do not reprice an in-flight response", () => {
  const h = makeHarness({ config: { model: "gpt-6-sol", serviceTier: "fast" } });
  const d = h.driver as any;
  d.threadId = "root";
  const notifications = notificationHandlers(h.driver);
  d.beginRootTurnUsage();
  h.driver.setConfig({ model: "gpt-6.1-sol", serviceTier: "default" });
  notifications.get("thread/tokenUsage/updated")!({ threadId: "root", tokenUsage: {
    last: { inputTokens: 100, outputTokens: 5 }, total: { inputTokens: 100, outputTokens: 5 },
  } });
  const usage = h.events.find((event) => event.kind === "token_usage");
  assert.equal(usage?.model, "gpt-6-sol");
  assert.equal(usage?.pricingContext?.serviceTier, "fast");
  d.closeTurnUsage();
  assert.equal(d.routingServiceTier, "fast", "queued config does not change background child routing");
});

test("Codex child accounting requires a known model and follows shared root tier changes conservatively", () => {
  const h = makeHarness({ config: { model: "gpt-6-sol", serviceTier: "fast" } });
  const d = h.driver as any;
  d.threadId = "root";
  const notifications = notificationHandlers(h.driver);
  d.beginRootTurnUsage();
  notifications.get("item/completed")!({ threadId: "root", item: {
    type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", senderThreadId: "root",
    receiverThreadIds: ["child"], status: "completed", agentsStates: { child: { status: "running" } },
  } });
  const report = (total: number) => notifications.get("thread/tokenUsage/updated")!({ threadId: "child", tokenUsage: {
    last: { inputTokens: 100, outputTokens: 5 }, total: { inputTokens: total, outputTokens: total / 20 },
  } });
  report(100);
  notifications.get("thread/settings/updated")!({ threadId: "child", threadSettings: { model: "gpt-6.1-sol", serviceTier: null } });
  report(200);
  notifications.get("thread/settings/updated")!({ threadId: "root", threadSettings: { serviceTier: null } });
  report(300);
  d.closeTurnUsage();
  notifications.get("turn/started")!({ threadId: "child", turn: { id: "next-child-turn" } });
  report(400);
  const usage = h.events.filter((event) => event.kind === "token_usage");
  assert.deepEqual(usage.map((event) => event.model), ["<unknown-subagent>", "<unknown-subagent>", "<unknown-subagent>", "gpt-6.1-sol"]);
  assert.deepEqual(usage.map((event) => event.pricingContext?.serviceTier), ["fast", "fast", "unknown", "default"]);
});

test("resolved default Codex model prices usage without pinning future requests", () => {
  const h = makeHarness();
  (h.driver as any).config = { model: "default" };
  (h.driver as any).threadId = "root-default";
  (h.driver as any).beginRootTurnUsage();
  const handlers = notificationHandlers(h.driver);
  handlers.get("thread/settings/updated")!({ threadId: "root-default", threadSettings: { model: "gpt-6.1-sol", serviceTier: null } });
  handlers.get("thread/tokenUsage/updated")!({ threadId: "root-default", tokenUsage: { last: { inputTokens: 10, outputTokens: 1 }, total: { inputTokens: 10, outputTokens: 1 } } });
  const usage = h.events.find((event) => event.kind === "token_usage");
  assert.equal(usage?.kind === "token_usage" ? usage.model : undefined, "gpt-6.1-sol");
  assert.equal((h.driver as any).config.model, "default", "provider resolution must not pin the user configuration");
});


for (const lifecycle of ["fresh", "resume", "fork"] as const) {
  test(`artifact guidance uses current turn context and preserves ${lifecycle} developer policy`, async () => {
    const currentGuidance = lifecycle === "fresh" ? "Automatic: relevant evidence only" : "Manual: no upload authority";
    const threadId = lifecycle === "fork" ? "forked-thread" : "thread";
    const h = makeHarness({ artifactGuidance: currentGuidance, ...(lifecycle !== "fresh" ? { resumeId: threadId } : {}) });
    const calls: Array<{ method: string; params: any }> = [];
    const notifications = notificationHandlers(h.driver);
    let turnNumber = 0;
    (h.driver as any).peer = {
      request: async (method: string, params: any) => {
        calls.push({ method, params });
        return method === "turn/start" ? { turn: { id: `current-turn-${++turnNumber}`, status: "inProgress" } }
          : { thread: { id: method === "thread/fork" ? "next-fork" : threadId, status: { type: "idle" } } };
      },
      requestWithDeadline: async (method: string) => {
        assert.notEqual(method, "config/read", "discovery never needs to read or override developer policy");
        return { data: [] };
      },
    };
    assert.equal(await h.driver.newSession("/project"), threadId);
    if (lifecycle === "fork") assert.equal(await h.driver.forkSession("historical-turn", "/fork"), "next-fork");
    for (const call of calls.filter((call) => ["thread/start", "thread/resume", "thread/fork"].includes(call.method))) {
      assert.ok(!("developerInstructions" in call.params), "upload authorization must not survive as higher-priority provider policy");
    }
    for (let turn = 0; turn < 2; turn++) {
      const pending = h.driver.prompt("original task");
      await nextTask();
      const request = calls.filter((call) => call.method === "turn/start").at(-1)!;
      assert.deepEqual(request.params.input, [
        { type: "text", text: "original task" },
        { type: "text", text: currentGuidance },
      ]);
      notifications.get("turn/completed")!({ threadId, turn: { id: `current-turn-${turnNumber}`, status: "completed" } });
      assert.equal(await pending, "end_turn");
    }
  });
}

test("a discarded oversized resume fails the launch, and turn/start is never sent with a null thread id (#3085, #3099)", async () => {
  const h = makeHarness({ resumeId: "large-thread" });
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const transportErrors: string[] = [];
  // A small record bound stands in for the 64 MiB limit that a full-history resume exceeded.
  const peer = new JsonRpcPeer(toServer, fromServer, (error) => transportErrors.push(error.message), 4_096);
  const turnStarts: any[] = [];
  toServer.setEncoding("utf8");
  let buffered = "";
  toServer.on("data", (chunk: string) => {
    buffered += chunk;
    for (let index = buffered.indexOf("\n"); index >= 0; index = buffered.indexOf("\n")) {
      const message = JSON.parse(buffered.slice(0, index));
      buffered = buffered.slice(index + 1);
      const reply = (body: object) => fromServer.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }) + "\n");
      if (message.method === "thread/read") {
        reply({ result: { thread: { id: "large-thread", status: { type: "idle" } } } });
      } else if (message.method === "thread/resume") {
        reply({ result: { thread: { id: "large-thread", turns: [{ id: "old", text: "x".repeat(8_192) }] } } });
      } else if (message.method === "turn/start") {
        turnStarts.push(message.params);
        // Codex deserializes threadId as a String and reports serde errors without a field path.
        if (typeof message.params.threadId !== "string") {
          reply({ error: { code: -32600, message: "Invalid request: invalid type: null, expected a string" } });
        } else {
          reply({ result: { turn: { id: "turn-1" } } });
        }
      } else if (message.id !== undefined) {
        reply({ result: {} });
      }
    }
  });
  (h.driver as any).peer = peer;

  const started = Date.now();
  await assert.rejects(h.driver.newSession("/resume"), (error: unknown) => {
    assert.ok(error instanceof CodexAppServerResumeError);
    assert.equal(error.retryable, false);
    assert.equal(error.message, "could not resume Codex thread large-thread: Codex app-server sent a record larger " +
      "than the JSON-RPC limit while thread/resume was pending; it was discarded");
    return true;
  });
  assert.ok(Date.now() - started < 5_000, "the discard fails the launch without waiting for the initialization bound");
  assert.deepEqual(transportErrors, ["discarded oversized JSON-RPC stdout record"]);
  assert.equal(h.driver.agentSessionId(), null, "the discarded resume response never settles the thread");

  assert.equal(await h.driver.prompt("Question: Which path?\nAnswer: Patch"), "refusal");
  assert.deepEqual(turnStarts, [], "a turn without a thread id is refused before it reaches Codex");
  assert.ok(h.stderr.some((line) => {
    try {
      const diagnostic = JSON.parse(line);
      return diagnostic.event === "codex_turn_start_null_parameter" &&
        JSON.stringify(diagnostic.parameters) === JSON.stringify(["threadId"]);
    } catch { return false; }
  }), "the runner names the null turn/start parameter");
  assert.match(h.driver.lastTurnError() ?? "", /threadId/u);
  assert.equal(h.driver.lastPromptUndelivered(), true);
  assert.ok(h.events.some((event) => event.kind === "error" && /threadId/u.test(event.message)));
});

test("a Codex turn/start rejection is reported as undelivered with the provider error (#3085)", async () => {
  for (const [rejection, undelivered] of [
    [{ code: -32600, message: "Invalid request: invalid type: null, expected a string" }, true],
    [{ code: -32000, message: "connection closed", transportFailure: true }, false],
    [{ code: -32000, message: "connection closed (cannot call turn/start)", transportFailure: true, notSent: true }, true],
  ] as const) {
    const h = makeHarness();
    (h.driver as any).threadId = "thread-ready";
    const sent: any[] = [];
    (h.driver as any).peer = {
      request: async (method: string, params: any) => {
        if (method !== "turn/start") return {};
        sent.push(params);
        throw rejection;
      },
      requestWithDeadline: async () => ({}),
    };
    assert.equal(await h.driver.prompt("Answer: Patch"), "refusal");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, "thread-ready");
    assert.equal(h.driver.lastTurnError(), `turn/start failed: ${rejection.message}`);
    assert.equal(h.driver.lastPromptUndelivered(), undelivered, rejection.message);
  }
});

/** A fake app server over in-memory streams that answers every request except `silent`. */
function silentAppServer(silent: string, resumeId = "thread-held") {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const methods: string[] = [];
  toServer.setEncoding("utf8");
  let buffered = "";
  toServer.on("data", (chunk: string) => {
    buffered += chunk;
    for (let index = buffered.indexOf("\n"); index >= 0; index = buffered.indexOf("\n")) {
      const message = JSON.parse(buffered.slice(0, index));
      buffered = buffered.slice(index + 1);
      if (message.id === undefined) continue;
      methods.push(message.method);
      if (message.method === silent) continue;
      const thread = { id: message.method === "thread/start" ? "thread-new" : resumeId, status: { type: "idle" } };
      const result = message.method === "initialize" ? { userAgent: "codex-test" } :
        message.method.startsWith("thread/") ? { thread } : {};
      fromServer.write(JSON.stringify({ id: message.id, result }) + "\n");
    }
  });
  return { toServer, fromServer, methods };
}

for (const [method, resumeId] of [
  ["thread/read", "thread-held"],
  ["thread/resume", "thread-held"],
  ["thread/start", undefined],
] as const) {
  test(`a ${method} that is never answered fails the launch within the initialization bound (#3099)`, async () => {
    const timeoutMs = 40;
    const server = silentAppServer(method);
    const driver = new CodexAppServerDriver({
      command: "codex", args: [], cwd: "/tmp/work", env: {}, config: {}, context: { kind: "native" },
      ...(resumeId ? { resumeId } : {}),
    }, { onEvent: () => {}, onStderr: () => {}, onExit: () => {} }, undefined, {
      kill: () => {}, initializationRequestTimeoutMs: timeoutMs,
    });
    (driver as any).peer = new JsonRpcPeer(server.toServer, server.fromServer);
    const started = Date.now();
    try {
      await assert.rejects(driver.newSession("/tmp/work"), (error: unknown) => {
        const stalled = `Codex app-server did not answer ${method} within ${timeoutMs} ms`;
        if (resumeId) {
          assert.ok(error instanceof CodexAppServerResumeError);
          assert.equal(error.retryable, false, "a stalled resume is a failed launch, not a busy thread");
          assert.equal(error.message, `could not resume Codex thread ${resumeId}: ${stalled}`);
        } else {
          assert.ok(error instanceof CodexAppServerInitializationStalledError);
          assert.equal(error.method, method);
          assert.equal(error.reason, "timeout");
          assert.equal(error.message, stalled);
        }
        return true;
      });
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= timeoutMs - 5 && elapsed < 2_000, `failed after ${elapsed} ms`);
      assert.equal(server.methods.at(-1), method);
      assert.equal(driver.agentSessionId(), null);
    } finally {
      driver.dispose();
    }
  });
}

test("an initialize request that is never answered fails initialization within the bound (#3099)", async () => {
  const child = fakeAgentProcess();
  const killed: AgentProcess[] = [];
  const stderr: string[] = [];
  const driver = new CodexAppServerDriver({
    command: "codex", args: [], cwd: "/tmp/work", env: {}, config: {}, context: { kind: "native" },
  }, { onEvent: () => {}, onStderr: (line) => stderr.push(line), onExit: () => {} }, undefined, {
    spawn: () => child,
    kill: (target) => { killed.push(target); },
    initializationRequestTimeoutMs: 30,
  });
  try {
    await assert.rejects(driver.initialize(), (error: unknown) => {
      assert.ok(error instanceof CodexAppServerInitializationStalledError);
      assert.equal(error.method, "initialize");
      assert.equal(error.message, "Codex app-server did not answer initialize within 30 ms");
      return true;
    });
  } finally {
    driver.dispose();
  }
  assert.deepEqual(killed, [child], "disposing the failed launch stops the unresponsive app server");
  assert.deepEqual(stderr, []);
});

for (const reapProven of [true, false]) test(`tearing down a stalled Direct WSL initialize is not reported as a provider exit (reap ${reapProven ? "proven" : "unproven"}) (#3099)`, async () => {
  const child = fakeAgentProcess();
  child.wslReapCompletion = Promise.resolve(reapProven);
  const exits: Array<number | null> = [];
  const driver = new CodexAppServerDriver({
    command: "codex", args: [], cwd: "/tmp/work", env: {}, config: {}, context: { kind: "native" },
    isolation: { backend: "wsl-bwrap" } as DriverOptions["isolation"],
  }, { onEvent: () => {}, onStderr: () => {}, onExit: (code) => exits.push(code) }, undefined, {
    spawn: () => child,
    // The intentional teardown kill closes the provider, exactly as a real process exit would.
    kill: (target) => { setImmediate(() => target.emit("close", null)); },
    initializationRequestTimeoutMs: 30,
  });
  try {
    await assert.rejects(driver.initialize(), (error: unknown) => {
      if (reapProven) {
        assert.ok(error instanceof CodexAppServerInitializationStalledError);
        assert.equal(error.method, "initialize");
      } else {
        // The teardown refusal still names the stalled method rather than replacing it.
        assert.equal((error as Error).message, "Codex app-server did not answer initialize within 30 ms; " +
          "Direct WSL provider process-group reap was not proven");
      }
      return true;
    });
    await nextTask();
    // An onExit here would send the session's held prompts to crash recovery, which relaunches into
    // the same stall instead of settling them as never sent.
    assert.deepEqual(exits, []);
  } finally {
    driver.dispose();
  }
});

test("the initialization bound defaults to two minutes per request (#3099)", () => {
  assert.equal(CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS, 120_000);
  assert.equal(new CodexAppServerInitializationStalledError("thread/resume", "timeout", CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS).message,
    "Codex app-server did not answer thread/resume within 120 seconds");
});

test("a successful launch handshake carries the bound without changing its requests (#3099)", async () => {
  const server = silentAppServer("none");
  const options: unknown[] = [];
  const peer = new JsonRpcPeer(server.toServer, server.fromServer);
  const request = peer.request.bind(peer);
  peer.request = ((method: string, params?: unknown, requestOptions?: unknown) => {
    options.push([method, requestOptions]);
    return request(method, params, requestOptions as never);
  }) as typeof peer.request;
  const driver = new CodexAppServerDriver({
    command: "codex", args: [], cwd: "/tmp/work", env: {}, config: {}, context: { kind: "native" },
    resumeId: "thread-held",
  }, { onEvent: () => {}, onStderr: () => {}, onExit: () => {} }, undefined, { kill: () => {} });
  (driver as any).peer = peer;
  try {
    const before = Date.now();
    assert.equal(await driver.newSession("/tmp/work"), "thread-held");
    const handshake = options.filter(([method]) => method === "thread/read" || method === "thread/resume") as
      Array<[string, { deadlineAt: number; failOnDiscardedRecord: boolean }]>;
    assert.deepEqual(handshake.map(([method]) => method), ["thread/read", "thread/resume"]);
    for (const [, requestOptions] of handshake) {
      assert.equal(requestOptions.failOnDiscardedRecord, true);
      assert.ok(requestOptions.deadlineAt >= before + CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS);
      assert.ok(requestOptions.deadlineAt <= Date.now() + CODEX_INITIALIZATION_REQUEST_TIMEOUT_MS);
    }
  } finally {
    driver.dispose();
  }
});

for (const method of ["thread/fork", "thread/archive"] as const) {
  test(`a ${method} that is never answered rejects within its bound, naming only the method (#3146)`, async () => {
    const timeoutMs = 40;
    const server = silentAppServer(method);
    const driver = new CodexAppServerDriver({
      command: "codex", args: [], cwd: "/tmp/work", env: {}, config: {}, context: { kind: "native" },
    }, { onEvent: () => {}, onStderr: () => {}, onExit: () => {} }, undefined, {
      kill: () => {}, forkRequestTimeoutMs: timeoutMs, archiveRequestTimeoutMs: timeoutMs,
    });
    (driver as any).peer = new JsonRpcPeer(server.toServer, server.fromServer);
    (driver as any).threadId = "thread-private-source";
    const started = Date.now();
    try {
      await assert.rejects(
        method === "thread/fork"
          ? driver.forkSession("turn-private-7", "/tmp/private-fork")
          : driver.archiveSession("thread-private-orphan"),
        (error: unknown) => {
          assert.ok(error instanceof CodexAppServerRequestStalledError);
          assert.equal(error.method, method);
          assert.equal(error.message, `Codex app-server did not answer ${method} within ${timeoutMs} ms`);
          assert.doesNotMatch(error.message, /private/, "no request or provider payload reaches the error");
          return true;
        },
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= timeoutMs - 5 && elapsed < 2_000, `failed after ${elapsed} ms`);
      assert.deepEqual(server.methods, [method]);
    } finally {
      driver.dispose();
    }
  });
}

test("successful fork and archive requests carry their bounds without changing their results (#3146)", async () => {
  const server = silentAppServer("none", "thread-forked");
  const options: unknown[] = [];
  const peer = new JsonRpcPeer(server.toServer, server.fromServer);
  const request = peer.request.bind(peer);
  peer.request = ((method: string, params?: unknown, requestOptions?: unknown) => {
    options.push([method, params, requestOptions]);
    return request(method, params, requestOptions as never);
  }) as typeof peer.request;
  const driver = new CodexAppServerDriver({
    command: "codex", args: [], cwd: "/tmp/work", env: {}, config: {}, context: { kind: "native" },
  }, { onEvent: () => {}, onStderr: () => {}, onExit: () => {} }, undefined, { kill: () => {} });
  (driver as any).peer = peer;
  (driver as any).threadId = "thread-source";
  try {
    const before = Date.now();
    assert.equal(await driver.forkSession("turn-7", "/tmp/fork"), "thread-forked");
    await driver.archiveSession("thread-forked");
    const after = Date.now();
    const [fork, archive] = options as Array<[string, unknown, { deadlineAt: number }]>;
    assert.deepEqual(fork.slice(0, 2), ["thread/fork", { threadId: "thread-source", lastTurnId: "turn-7", cwd: "/tmp/fork" }]);
    assert.deepEqual(Object.keys(fork[2]), ["deadlineAt"], "a fork may overlap other output, so it ignores discarded records");
    assert.ok(fork[2].deadlineAt >= before + CODEX_THREAD_FORK_REQUEST_TIMEOUT_MS);
    assert.ok(fork[2].deadlineAt <= after + CODEX_THREAD_FORK_REQUEST_TIMEOUT_MS);
    assert.deepEqual(archive.slice(0, 2), ["thread/archive", { threadId: "thread-forked" }]);
    assert.deepEqual(Object.keys(archive[2]), ["deadlineAt"]);
    assert.ok(archive[2].deadlineAt >= before + CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS);
    assert.ok(archive[2].deadlineAt <= after + CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS);
  } finally {
    driver.dispose();
  }
});

test("fork and archive bounds default to two minutes and thirty seconds (#3146)", () => {
  assert.equal(CODEX_THREAD_FORK_REQUEST_TIMEOUT_MS, 120_000);
  assert.equal(CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS, 30_000);
  assert.equal(new CodexAppServerRequestStalledError("thread/archive", CODEX_THREAD_ARCHIVE_REQUEST_TIMEOUT_MS).message,
    "Codex app-server did not answer thread/archive within 30 seconds");
});

for (const resumeId of [undefined, "thread-held"] as const) {
  test(`a ${resumeId ? "thread/resume" : "thread/start"} response still precedes thread settings sent in the same chunk (#3099)`, async () => {
    const h = makeHarness(resumeId ? { resumeId } : {});
    const threadId = resumeId ?? "thread-new";
    const toServer = new PassThrough();
    const fromServer = new PassThrough();
    const peer = new JsonRpcPeer(toServer, fromServer);
    toServer.setEncoding("utf8");
    let buffered = "";
    toServer.on("data", (chunk: string) => {
      buffered += chunk;
      for (let index = buffered.indexOf("\n"); index >= 0; index = buffered.indexOf("\n")) {
        const message = JSON.parse(buffered.slice(0, index));
        buffered = buffered.slice(index + 1);
        if (message.id === undefined) continue;
        if (message.method === "thread/read") {
          fromServer.write(JSON.stringify({ id: message.id, result: { thread: { id: threadId, status: { type: "idle" } } } }) + "\n");
        } else if (message.method === "thread/start" || message.method === "thread/resume") {
          // The response and the settings notification that follows it arrive in one later stdout
          // chunk, as from a real child process (a synchronous reply would settle before the await).
          setImmediate(() => fromServer.write(
            JSON.stringify({ id: message.id, result: { thread: { id: threadId } } }) + "\n" +
            JSON.stringify({ method: "thread/settings/updated", params: { threadId, threadSettings: { serviceTier: "flex" } } }) + "\n",
          ));
        } else {
          fromServer.write(JSON.stringify({ id: message.id, result: {} }) + "\n");
        }
      }
    });
    (h.driver as any).registerHandlers(peer);
    (h.driver as any).peer = peer;
    try {
      assert.equal(await h.driver.newSession("/tmp/work"), threadId);
      await waitForCondition(() => h.serviceTiers.length > 0);
      assert.deepEqual(h.serviceTiers, ["flex"], "the notification is attributed to the thread its response established");
    } finally {
      h.driver.dispose();
    }
  });
}

test("structured Codex turn categories reset before submission and ignore completed terminals", async () => {
  const h = makeHarness();
  const driver = h.driver as any;
  driver.threadId = "thread-ready";
  let turn = 0;
  driver.peer = {
    request: async (method: string) => {
      if (method !== "turn/start") return {};
      if (++turn === 1) throw { code: -32000, message: "changed provider wording", data: { codexErrorInfo: "serverOverloaded" } };
      return { turn: { id: "turn-current" } };
    },
    requestWithDeadline: async () => ({}),
  };
  assert.equal(await h.driver.prompt("first"), "refusal");
  assert.equal(h.driver.lastTurnFailureCategory(), "capacity");
  const next = h.driver.prompt("second");
  assert.equal(h.driver.lastTurnFailureCategory(), null, "no stale capacity while the next submission is pending");
  await waitForCondition(() => driver.turnId === "turn-current");
  driver.completeRootTurn({ turn: { id: "old-turn", status: "failed", error: { codexErrorInfo: "serverOverloaded" } } }, driver.promptGeneration, "old-turn");
  assert.equal(h.driver.lastTurnFailureCategory(), null);
  driver.completeRootTurn({ turn: { id: "turn-current", status: "failed", error: { message: "overloaded_error", codexErrorInfo: "usageLimitExceeded" } } }, driver.promptGeneration, "turn-current");
  assert.equal(await next, "refusal");
  assert.equal(h.driver.lastTurnFailureCategory(), "quota");
  driver.completeRootTurn({ turn: { id: "turn-current", status: "failed", error: { codexErrorInfo: "serverOverloaded" } } }, driver.promptGeneration, "turn-current");
  assert.equal(h.driver.lastTurnFailureCategory(), "quota", "a duplicate terminal cannot replace settled evidence");
});

test("structured Codex authentication rejection never publishes provider secret text", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-ready";
  (h.driver as any).peer = {
    request: async (method: string) => {
      if (method === "turn/start") throw { code: -32000, message: "synthetic-secret", data: { codexErrorInfo: "unauthorized" } };
      return {};
    },
    requestWithDeadline: async () => ({}),
  };
  assert.equal(await h.driver.prompt("task"), "refusal");
  assert.equal(h.driver.lastTurnFailureCategory(), "authentication");
  assert.equal(h.authenticationFailures(), 1);
  assert.doesNotMatch(JSON.stringify([h.events, h.stderr, h.driver.lastTurnError()]), /synthetic-secret/);
});

test("Codex structured capacity evidence outranks conflicting authentication prose without leaking it", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-ready";
  (h.driver as any).peer = {
    request: async (method: string) => {
      if (method === "turn/start") throw { code: -32000, message: "invalid API key supplied: synthetic-secret", data: { codexErrorInfo: "serverOverloaded" } };
      return {};
    },
    requestWithDeadline: async () => ({}),
  };
  assert.equal(await h.driver.prompt("task"), "refusal");
  assert.equal(h.driver.lastTurnFailureCategory(), "capacity");
  assert.equal(h.authenticationFailures(), 0);
  assert.doesNotMatch(JSON.stringify([h.events, h.stderr, h.driver.lastTurnError()]), /synthetic-secret/);
});


test("uncategorized Codex authentication rejection retains safe sign-in recovery", async () => {
  const h = makeHarness();
  (h.driver as any).threadId = "thread-ready";
  (h.driver as any).peer = {
    request: async (method: string) => {
      if (method === "turn/start") throw { code: -32000, message: "401 Unauthorized: invalid api key synthetic-secret" };
      return {};
    },
    requestWithDeadline: async () => ({}),
  };
  assert.equal(await h.driver.prompt("task"), "refusal");
  assert.equal(h.driver.lastTurnFailureCategory(), null);
  assert.equal(h.authenticationFailures(), 1);
  assert.doesNotMatch(JSON.stringify([h.events, h.stderr, h.driver.lastTurnError()]), /synthetic-secret/);
});


test("Codex revoked OAuth recovery survives structured permission rejection", async () => {
  const h=makeHarness();
  (h.driver as any).threadId="thread-ready";
  (h.driver as any).peer={
    request: async (method: string) => {
      if(method==="turn/start") throw { code: -32000, message: "OAuth token has been revoked. synthetic-secret",
        data: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 403 } } } };
      return {};
    }, requestWithDeadline: async () => ({}),
  };
  assert.equal(await h.driver.prompt("task"),"refusal");
  assert.equal(h.driver.lastTurnFailureCategory(),"permission");
  assert.equal(h.authenticationFailures(),1);
  assert.doesNotMatch(JSON.stringify([h.events,h.stderr,h.driver.lastTurnError()]),/synthetic-secret/);
});

test("Codex revoked OAuth recovery survives structured permission terminal", async () => {
  const h=makeHarness();const driver=h.driver as any;
  driver.threadId="thread-ready";
  driver.peer={ request: async () => ({ turn: { id: "turn-revoked" } }), requestWithDeadline: async () => ({}) };
  const pending=h.driver.prompt("task");
  await waitForCondition(() => driver.turnId==="turn-revoked");
  driver.completeRootTurn({ turn: { id: "turn-revoked", status: "failed", error: {
    message: "OAuth token has been revoked. synthetic-secret",
    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 403 } },
  } } },driver.promptGeneration,"turn-revoked");
  assert.equal(await pending,"refusal");
  assert.equal(h.driver.lastTurnFailureCategory(),"permission");
  assert.equal(h.authenticationFailures(),1);
  assert.doesNotMatch(JSON.stringify([h.events,h.stderr,h.driver.lastTurnError()]),/synthetic-secret/);
});

/** A fake app server over in-memory streams whose `turn/start` response names no turn and that
 * never sends `turn/started` (#4054). `script` sets what it sends around the response. */
function unconfirmedTurnAppServer(h: ReturnType<typeof makeHarness>, timeoutMs = 60_000) {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const peer = new JsonRpcPeer(toServer, fromServer);
  const received: any[] = [];
  const write = (message: object) => fromServer.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const notify = (method: string, params: object) => write({ method, params: { threadId: "thread-1", ...params } });
  let afterTurnStart: (respond: () => void) => void = (respond) => respond();
  toServer.setEncoding("utf8");
  let buffered = "";
  toServer.on("data", (chunk: string) => {
    buffered += chunk;
    for (let index = buffered.indexOf("\n"); index >= 0; index = buffered.indexOf("\n")) {
      const message = JSON.parse(buffered.slice(0, index));
      buffered = buffered.slice(index + 1);
      received.push(message);
      if (message.id === undefined) continue;
      if (message.method === "turn/start") {
        afterTurnStart(() => write({ id: message.id, result: { turn: { status: "inProgress", items: [] } } }));
      } else write({ id: message.id, result: {} });
    }
  });
  const driver = h.driver as any;
  driver.turnConfirmationTimeoutMs = timeoutMs;
  driver.peer = peer;
  driver.threadId = "thread-1";
  driver.registerHandlers(peer);
  return {
    received,
    notify,
    script: (next: typeof afterTurnStart) => { afterTurnStart = next; },
  };
}

const unconfirmedTurnUsage = (turnId: string) => ({
  turnId,
  tokenUsage: { last: { inputTokens: 120, outputTokens: 30 }, total: { inputTokens: 120, outputTokens: 30 } },
});

test("a turn/start without a turn id is confirmed by the first turn notification, settles, and records usage (#4054)", async () => {
  const h = makeHarness();
  const server = unconfirmedTurnAppServer(h);
  let confirmedDuringTurn: string | null = null;
  server.script((respond) => {
    respond();
    setTimeout(() => {
      server.notify("item/agentMessage/delta", { turnId: "turn-late", itemId: "message-1", delta: "Done." });
      server.notify("thread/tokenUsage/updated", unconfirmedTurnUsage("turn-late"));
    }, 10);
    setTimeout(() => {
      confirmedDuringTurn = h.driver.agentTurnId();
      server.notify("turn/completed", { turn: { id: "turn-late", status: "completed" } });
    }, 20);
  });

  assert.equal(await h.driver.prompt("task"), "end_turn", "the provider's completion settles the turn");
  assert.equal(confirmedDuringTurn, "turn-late", "action admission can read the confirmed provider turn");
  assert.equal(h.driver.agentTurnId(), "turn-late");
  const usage = h.events.filter((event) => event.kind === "token_usage");
  assert.deepEqual(usage.map((event: any) => [event.inputTokens, event.outputTokens]), [[120, 30]]);
  assert.ok(h.events.some((event) => event.kind === "agent_response_completed"));
  assert.ok(h.stderr.some((line) => line.includes("\"event\":\"codex_turn_confirmed\"") &&
    line.includes("\"method\":\"item/agentMessage/delta\"")), JSON.stringify(h.stderr));
  assert.ok(h.stderr.some((line) => /turn\/start did not confirm a turn id; waiting up to 60 seconds/u.test(line)));
  assert.equal(h.events.some((event) => event.kind === "error"), false);
});

test("a turn/start without a turn id adopts the single turn announced before its response (#4054)", async () => {
  const h = makeHarness();
  const server = unconfirmedTurnAppServer(h);
  server.script((respond) => {
    server.notify("thread/tokenUsage/updated", unconfirmedTurnUsage("turn-early"));
    server.notify("turn/completed", { turn: { id: "turn-early", status: "completed" } });
    respond();
  });

  assert.equal(await h.driver.prompt("task"), "end_turn",
    "a completion that raced ahead of the response settles once the response confirms nothing else");
  assert.equal(h.driver.agentTurnId(), "turn-early");
  assert.equal(h.events.filter((event) => event.kind === "token_usage").length, 1);
});

test("a turn/start without a turn id that no notification confirms ends with a visible error (#4054)", async () => {
  const h = makeHarness();
  const server = unconfirmedTurnAppServer(h, 50);
  // A predecessor's notification while no turn/start is in flight can never confirm the next turn.
  server.notify("item/agentMessage/delta", { turnId: "turn-predecessor", itemId: "old", delta: "late" });
  await waitForCondition(() => (h.driver as any).staleRootTurnIds.has("turn-predecessor"));
  server.script((respond) => {
    respond();
    setTimeout(() => {
      server.notify("item/agentMessage/delta", { turnId: "turn-predecessor", itemId: "old-2", delta: "later" });
      server.notify("item/agentMessage/delta", { itemId: "unscoped", delta: "no turn id" });
    }, 5);
  });

  const started = Date.now();
  assert.equal(await h.driver.prompt("task"), "refusal");
  assert.ok(Date.now() - started < 5_000);
  assert.equal(h.driver.agentTurnId(), null, "nothing can arm against an unconfirmed provider turn");
  assert.match(h.driver.lastTurnError() ?? "", /did not confirm a provider turn within 50 ms/u);
  assert.equal(h.driver.lastPromptUndelivered(), false, "the provider may have seen the prompt");
  assert.ok(h.events.some((event) => event.kind === "error" &&
    /did not confirm a provider turn within 50 ms of starting it, so the turn was ended/u.test(event.message)));
  assert.deepEqual(server.received.filter((message) => message.method === "turn/interrupt")
    .map((message) => message.params), [{ threadId: "thread-1" }], "the unowned provider turn is interrupted");
  assert.ok(h.stderr.some((line) => /turn\/start did not confirm a turn id; waiting up to 50 ms/u.test(line)));
});

test("a turn/start without a turn id refuses to pick between several announced turns (#4054)", async () => {
  const h = makeHarness();
  const server = unconfirmedTurnAppServer(h);
  server.script((respond) => {
    server.notify("item/agentMessage/delta", { turnId: "turn-a", itemId: "a", delta: "a" });
    server.notify("item/agentMessage/delta", { turnId: "turn-b", itemId: "b", delta: "b" });
    respond();
  });

  assert.equal(await h.driver.prompt("task"), "refusal");
  assert.equal(h.driver.agentTurnId(), null);
  assert.match(h.driver.lastTurnError() ?? "", /did not confirm which provider turn started/u);

  // Neither ambiguous candidate can be adopted by the next unconfirmed prompt.
  let bPending = true;
  server.script((respond) => {
    respond();
    setTimeout(() => {
      server.notify("item/agentMessage/delta", { turnId: "turn-a", itemId: "a2", delta: "late a" });
      server.notify("turn/completed", { turn: { id: "turn-b", status: "completed" } });
    }, 5);
  });
  const next = h.driver.prompt("next").finally(() => { bPending = false; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(bPending, true, "a retired candidate's completion cannot settle the next prompt");
  assert.equal(h.driver.agentTurnId(), null);
  server.notify("turn/completed", { turn: { id: "turn-next", status: "completed" } });
  assert.equal(await next, "end_turn");
  assert.equal(h.driver.agentTurnId(), "turn-next");
});

test("a canceled unconfirmed prompt's announced turn is never adopted by the next prompt (#4054)", async () => {
  const h = makeHarness();
  const server = unconfirmedTurnAppServer(h);
  // Prompt A's response is held; it sees a notification naming its turn, then is canceled.
  server.script(() => {
    server.notify("item/agentMessage/delta", { turnId: "turn-a", itemId: "a", delta: "a" });
  });
  const first = h.driver.prompt("first");
  await waitForCondition(() => (h.driver as any).provisionalRootTurnIds.has("turn-a"));
  h.driver.cancel();
  assert.equal(await first, "cancelled");

  let bPending = true;
  server.script((respond) => {
    respond();
    setTimeout(() => {
      server.notify("item/agentMessage/delta", { turnId: "turn-a", itemId: "a2", delta: "late a" });
      server.notify("turn/completed", { turn: { id: "turn-a", status: "interrupted" } });
    }, 5);
  });
  const second = h.driver.prompt("second").finally(() => { bPending = false; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(bPending, true, "the canceled turn's completion cannot settle the next prompt");
  assert.equal(h.driver.agentTurnId(), null, "the canceled turn is never offered to action admission");
  server.notify("item/agentMessage/delta", { turnId: "turn-b", itemId: "b", delta: "b" });
  await waitForCondition(() => h.driver.agentTurnId() === "turn-b");
  server.notify("turn/completed", { turn: { id: "turn-b", status: "completed" } });
  assert.equal(await second, "end_turn");
});

test("Codex background observations require current owned thread evidence and never expose commands (#5291)", async () => {
  const h = makeHarness();
  const d = h.driver as any;
  const changes: boolean[] = [];
  const reads: string[] = [];
  const active = new Set<string>();
  d.cb.onProviderActivity = (running: boolean) => changes.push(running);
  d.threadId = "root";
  const notifications = notificationHandlers(h.driver);
  let terminals: unknown = { data: [{ processId: "11", itemId: "item", command: "private-command" }] };
  d.peer = {
    notify() {}, dispose() {},
    requestWithDeadline: async (method: string, params: { threadId: string }) => {
      reads.push(params.threadId);
      if (method === "thread/backgroundTerminals/list") {
        if (terminals === null) throw new Error("unsupported");
        return terminals;
      }
      assert.equal(method, "thread/read");
      return { thread: { id: params.threadId, status: { type: active.has(params.threadId) ? "active" : "idle" } } };
    },
  };
  const turn = async (threadId: string, status: string) => {
    notifications.get(status === "inProgress" ? "turn/started" : "turn/completed")!({
      threadId, turn: { id: "turn-" + threadId, status },
    });
    await nextTask();
  };
  try {
    await turn("foreign", "inProgress");
    assert.deepEqual(reads, []);
    d.promptBusy = true;
    d.turnResolve = () => {};
    d.turnId = "turn-root";
    await turn("root", "completed");
    assert.deepEqual(changes, [true]);
    assert.doesNotMatch(JSON.stringify([h.events, h.stderr]), /private-command/);
    terminals = { data: [{}] };
    await turn("root", "completed");
    assert.equal(changes.at(-1), false);
    terminals = null;
    active.add("child");
    notifications.get("item/completed")!({ threadId: "root", item: {
      type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed",
      senderThreadId: "root", receiverThreadIds: ["child"], agentsStates: { child: { status: "running" } },
    } });
    await turn("child", "inProgress");
    assert.equal(changes.at(-1), true);
    active.clear();
    await turn("child", "interrupted");
    assert.equal(changes.at(-1), false);
    active.add("root");
    await turn("root", "inProgress");
    assert.equal(changes.at(-1), true);
    assert.equal(d.turnResolve, null, "no fabricated foreground prompt");
    active.clear();
    d.promptBusy = true;
    d.turnResolve = () => {};
    d.turnId = "cancel";
    h.driver.cancel();
    await nextTask();
    assert.equal(changes.at(-1), false, "cancellation rechecks current evidence");
    terminals = { data: [{ processId: "12" }] };
    notifications.get("thread/status/changed")!({ threadId: "root", status: { type: "idle" } });
    await nextTask();
    assert.equal(changes.at(-1), true);
    assert.ok(!reads.includes("foreign"));
  } finally { h.driver.dispose(); }
  assert.equal(changes.at(-1), false);
});

// #1329: a signed link is a credential. This one is made up and nothing fetches it.
const SIGNED_LINK = "https://made-up-bucket.example/shot.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=made-up%2F20260102" +
  "&X-Amz-Date=20260102T110000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=made0up0secret";
const SIGNED_QUERY = /made0up0secret|made-up%2F|X-Amz-/u;

test("Codex commands and output are stored without a signed link's query (#1329)", () => {
  const h = makeHarness();
  const command = `curl -o shot.png '${SIGNED_LINK}'`;
  const item = { type: "commandExecution", id: "c1", command };
  h.onItem(item, false);
  h.onItem({ ...item, exitCode: 0, aggregatedOutput: `${"x".repeat(1_800)} ${SIGNED_LINK} done` }, true);
  assert.deepEqual(h.events.map((event) => event.kind), ["tool_call", "tool_call_update", "command_output"]);
  assert.doesNotMatch(JSON.stringify(h.events), SIGNED_QUERY);
  assert.equal((h.events[0] as { title: string }).title, "$ curl -o shot.png 'https://made-up-bucket.example/shot.png?[redacted]'");
  assert.ok((h.events[2] as { text: string }).text.endsWith("https://made-up-bucket.example/shot.png?[redacted] done"));
});

test("a Codex agent's title is stored without a signed link's query, wherever it is cut (#1329)", () => {
  const link = "https://b.s3.amazonaws.com/a.png?AWSAccessKeyId=MADEUPKEY&Expires=1800000000&Signature=made0up0secret";
  for (let before = 0; before < 80; before += 5) {
    const h = makeHarness();
    h.onItem({ type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", prompt: `${"x".repeat(before)} ${link}`,
      senderThreadId: "root", receiverThreadIds: ["child"], agentsStates: {} }, true);
    const titles = h.events.flatMap((event) => event.kind === "tool_call" ? [event.title] : []);
    assert.equal(titles.length, 1);
    assert.ok(titles[0]!.startsWith("Agent: "));
    assert.doesNotMatch(titles[0]!, /AWSAccessKeyId|MADEUPKEY|Expires|secret/u, `${before} before the link`);
  }
});

/* ---------------- Suggested follow-ups (#5539) ---------------- */

const SAMPLE = { sourceTurnId: "turn-1", responseId: "r", text: '{"suggestion":"Run the tests"}', inputTokens: 1_000, cachedInputTokens: 900, outputTokens: 20 };

/** A driver whose last turn finished, on a server that answers `thread/sample` with `reply`. */
function sampling(reply: (params: any) => unknown = () => SAMPLE, extra: Partial<DriverOptions> = {}, identity = "wollipog/0.179.0 (Linux)") {
  const h = makeHarness({ config: { model: "gpt", serviceTier: "fast" }, ...extra });
  const requests: Array<{ method: string; params: any }> = [];
  let nextId = 7;
  const internals = h.driver as any;
  Object.assign(internals, { threadId: "thread", lastTurnId: "turn-1", serverIdentity: identity, peer: {
    request: async (method: string, params: any, options: { onId?: (id: number) => void } = {}) => {
      const id = nextId++;
      options.onId?.(id);
      requests.push({ method, params });
      return method === "thread/sample" ? reply(params) : {};
    },
    notify: () => {}, dispose: () => {},
  } });
  internals.beginRootTurnUsage(); internals.closeTurnUsage();
  const ask = (signal = new AbortController().signal) => h.driver.requestPromptSuggestion({ prompt: "predict", signal });
  return { ...h, internals, requests, ask };
}

test("a suggestion samples the finished turn at low effort without MCP servers, and changes nothing else", async () => {
  const h = sampling();
  assert.deepEqual(await h.ask(), { text: SAMPLE.text, usage: { inputTokens: 1_000, cachedInputTokens: 900, outputTokens: 20, model: "gpt",
    pricingContext: { requestInputTokens: 1_000, serviceTier: "fast" } } });
  assert.deepEqual(h.requests, [{ method: "thread/sample", params: { threadId: "thread", expectedTurnId: "turn-1", prompt: "predict",
    effort: "low", disableMcp: true, threadSource: "wollipog_prompt_suggestion" } }]);
  assert.deepEqual([h.events, h.stderr, h.driver.agentTurnId()], [[], [], "turn-1"]);
});

test("a suggestion needs Codex 0.179.0 on the running server, and is never made for a review", async () => {
  for (const [identity, supported] of [["wollipog/0.178.9 (Linux)", false], ["wollipog/0.179.0 (Linux)", true], ["wollipog/0.180.1 (Linux)", true],
    ["codex-test", false], ["unknown", false]] as const) {
    const h = sampling(undefined, {}, identity);
    assert.equal(h.driver.canRequestPromptSuggestion(), supported, identity);
    if (!supported) assert.deepEqual([await h.ask(), h.requests], [{ text: null }, []], identity);
  }
  assert.equal(sampling(undefined, { review: { harness: "codex" } as unknown as DriverOptions["review"] }).driver.canRequestPromptSuggestion(), false);
});

test("a server that lacks the method or answers in another shape is asked once", async () => {
  const refuse = (error: unknown) => () => { throw error; };
  for (const reply of [
    refuse({ code: -32601, message: "method not found" }),
    refuse({ code: -32600, message: "Invalid request: unknown variant `thread/sample`, expected one of `initialize`" }),
    refuse({ code: -32600, message: "Invalid request: missing field `turnId`" }),
    refuse({ code: -32600, message: "thread/sample requires experimentalApi capability" }),
    refuse({ code: -32602, message: "invalid params" }),
    () => null, () => ({}), () => ({ ...SAMPLE, text: undefined }), () => ({ ...SAMPLE, text: { value: "x" } }),
    () => ({ ...SAMPLE, sourceTurnId: undefined }), () => ({ ...SAMPLE, inputTokens: "1000" }), () => ({ ...SAMPLE, outputTokens: undefined }),
  ]) {
    const h = sampling(reply);
    await assert.rejects(h.ask());
    assert.equal(h.driver.canRequestPromptSuggestion(), false);
    assert.deepEqual([await h.ask(), h.requests.length, h.events], [{ text: null }, 1, []]);
  }
});

test("a request Codex understood and declined does not turn suggestions off", async () => {
  for (const error of [{ code: -32600, message: "sample source turn must be the latest finished turn" }, { code: -32603, message: "stream error" }]) {
    const h = sampling(() => { throw error; });
    await assert.rejects(h.ask());
    assert.equal(h.driver.canRequestPromptSuggestion(), true);
  }
});

test("a null answer still counts its tokens, unreported tokens count nothing, and another turn's answer is dropped", async () => {
  const usage = async (sample: object) => await sampling(() => ({ ...SAMPLE, ...sample })).ask();
  assert.equal((await usage({ text: null })).usage!.inputTokens, 1_000);
  assert.deepEqual(await usage({ inputTokens: null, cachedInputTokens: null, outputTokens: null }), { text: SAMPLE.text });
  const other = await usage({ sourceTurnId: "turn-0" });
  assert.deepEqual([other.text, other.usage!.outputTokens], [null, 20]);
});

test("withdrawing a suggestion cancels its request by id, and the next turn does not wait for either", async () => {
  let answer!: (error: unknown) => void;
  const h = sampling(() => new Promise((_resolve, reject) => { answer = reject; }));
  const abort = new AbortController();
  const asked = h.ask(abort.signal);
  abort.abort();
  assert.deepEqual(h.requests.at(-1), { method: "thread/sample/cancel", params: { requestId: 7 } });
  void h.driver.prompt("next", []);
  await waitForCondition(() => h.requests.some(({ method }) => method === "turn/start"));
  answer({ code: -32603, message: "sample canceled" });
  await assert.rejects(asked);
  assert.equal(h.driver.canRequestPromptSuggestion(), true);
  assert.equal(h.requests.filter(({ method }) => method === "thread/sample/cancel").length, 1);
});

test("whether background work is over is the server's answer, and never yes without a server to ask", async () => {
  const h = sampling();
  h.internals.cb.onProviderActivity = () => {};
  h.internals.peer.requestWithDeadline = async () => ({ data: [] });
  assert.equal(await h.driver.providerActivitySettled(), false);
  assert.equal(await h.driver.providerActivitySettled(AbortSignal.abort()), true, "the caller's signal reaches the check");
  h.internals.peer = null;
  assert.equal(await h.driver.providerActivitySettled(), true);
});

test("a suggestion already withdrawn, or asked for while a turn runs, sends nothing", async () => {
  const h = sampling();
  const abort = new AbortController(); abort.abort();
  assert.deepEqual(await h.ask(abort.signal), { text: null });
  h.internals.promptBusy = true;
  assert.deepEqual(await h.ask(), { text: null });
  assert.deepEqual(h.requests, []);
});
