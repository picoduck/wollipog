import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { fullControlAutomaticResponseText, type SessionEventPayload } from "@wollipog/protocol";
import {
  claudeHookCircuitPath,
  claudeHookProtectionsPath,
  claudeHookTokenPath,
  removeClaudeHookFiles,
  writeClaudeSettingsSet,
  writeHookCircuitState,
} from "../hook-settings.js";
import {
  approvalScopeContext,
  buildClaudeUserMessage,
  CLAUDE_GRACEFUL_STOP_BUDGET_MS,
  CLAUDE_HANDOFF_WAIT_MAX_MS,
  CLAUDE_PENDING_MAX_MS,
  CLAUDE_PERSISTENT_FLAG,
  CLAUDE_PERSISTENT_IDLE_MS,
  ClaudeCodeDriver,
  claudeCapabilityError,
  claudeContextOccupancy,
  claudeContextWindowRejection,
  claudeEffectiveContextWindow,
  claudeErrorResultText,
  PROVIDER_AUTHENTICATION_ERROR,
  claudePermissionArgs,
  claudePersistentSettingsForAgent,
  claudeRoutineControlChannelMode,
  createPersistentSettingWarningEmitter,
  LEGACY_CLAUDE_PENDING_MAX_MS,
  LEGACY_CLAUDE_PERSISTENT_FLAG,
  LEGACY_CLAUDE_PERSISTENT_IDLE_MS,
  normalizeQuestions,
  protectedClaudePermissionMode,
  renderApprovalInput,
  warnLegacyClaudeLifetimeEnvironment,
} from "./claude-code.js";
import type { DriverCallbacks, DriverOptions } from "./driver.js";
import type { ClaudeInitCatalog } from "../discovery/claude-slash-catalog.js";
import { buildBwrapArgs } from "../spawn.js";

/**
 * Unit tests for the claude stream-json -> SessionEventPayload mapping.
 * These exercise the private `handleEvent(msg)` mapper directly, with NO process
 * spawn: we construct the driver with a minimal DriverOptions and a fake
 * DriverCallbacks that records every emitted event.
 */

interface Harness {
  driver: ClaudeCodeDriver;
  events: SessionEventPayload[];
  stderr: string[];
  resolvedModels: string[];
  establishedSessions: string[];
  authenticationFailures: number;
  subscriptionUsage: unknown[];
  contextUsage: { contextTokensUsed?: number; contextWindow: number }[];
  initCatalogs: (ClaudeInitCatalog | null)[];
  /** Invoke the private mapper and return its StopReason | null. */
  feed: (msg: unknown) => unknown;
}

function makeHarness(overrides: Partial<DriverOptions> = {}): Harness {
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const resolvedModels: string[] = [];
  const establishedSessions: string[] = [];
  let authenticationFailures = 0;
  const subscriptionUsage: unknown[] = [];
  const contextUsage: { contextTokensUsed?: number; contextWindow: number }[] = [];
  const initCatalogs: (ClaudeInitCatalog | null)[] = [];
  const cb: DriverCallbacks = {
    onClaudeInitCatalog: (catalog) => initCatalogs.push(catalog),
    onEvent: (payload) => events.push(payload),
    onStderr: (text) => stderr.push(text),
    onModelResolved: (model) => resolvedModels.push(model),
    onAcpUsage: (usage) => contextUsage.push(usage),
    onSessionEstablished: (sessionId) => establishedSessions.push(sessionId),
    onAuthenticationFailure: () => { authenticationFailures += 1; },
    onSubscriptionUsage: (update) => subscriptionUsage.push(update),
    onExit: () => {},
  };
  const opts: DriverOptions = {
    command: "claude",
    args: [],
    cwd: "/tmp/work",
    env: {},
    // Only the fields the mapper might touch matter; cast keeps the test minimal.
    config: {} as DriverOptions["config"],
    context: {} as DriverOptions["context"],
    ...overrides,
  };
  const driver = new ClaudeCodeDriver(opts, cb);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const feed = (msg: unknown) => (driver as any).handleEvent(msg);
  return {
    driver,
    events,
    stderr,
    resolvedModels,
    establishedSessions,
    get authenticationFailures() { return authenticationFailures; },
    subscriptionUsage,
    contextUsage,
    initCatalogs,
    feed,
  };
}

test("Claude rate-limit events forward during and between turns without transcript or stderr noise", () => {
  const h = makeHarness();
  const active = { type: "rate_limit_event", rate_limit_info: { rate_limit_type: "five_hour", resets_at: 2_000_000_000 } };
  assert.equal(h.feed(active), null);
  (h.driver as any).processPersistentLine(JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", rateLimitType: "seven_day", utilization: 0.45 },
  }));
  assert.equal(h.subscriptionUsage.length, 2);
  assert.deepEqual(h.subscriptionUsage[0], { provider: "claude", kind: "sparse", payload: active });
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.stderr, []);
});

test("a review session records the root result's permission denials, including on an error result", () => {
  const h = makeHarness({ review: true });
  const denied = { permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_1", tool_input: {} }] };
  assert.equal(h.feed({ type: "result", subtype: "success", structured_output: { vote: "UPVOTE" }, ...denied }), "end_turn");
  assert.deepEqual([h.driver.reviewOutput(), h.driver.reviewDiagnostics()], ['{"vote":"UPVOTE"}', { permissionDenials: 1 }]);
  for (const result of [
    { type: "result", subtype: "error_during_execution", is_error: true, ...denied },
    { type: "result", subtype: "error_max_turns", ...denied },
  ]) {
    (h.driver as unknown as { lastPermissionDenials: number }).lastPermissionDenials = 0;
    h.feed(result);
    assert.deepEqual(h.driver.reviewDiagnostics(), { permissionDenials: 1 }, result.subtype);
  }
  // A subagent's result is not the reviewer's.
  (h.driver as unknown as { lastPermissionDenials: number }).lastPermissionDenials = 0;
  h.feed({ type: "result", subtype: "success", parent_tool_use_id: "toolu_2", ...denied });
  assert.deepEqual(h.driver.reviewDiagnostics(), { permissionDenials: 0 });
});

test("Claude forge refusals carry structured coordinates and omit tool output", () => {
  const h = makeHarness();
  const digest = "a".repeat(64);
  const managed = { tool_name: "mcp__wollipog__execute_workflow_decision", tool_use_id: "tu_managed",
    tool_input: { occurrenceId: "workflow_123", resourceDigest: digest, other: "private provider data" } };
  const bash = { tool_name: "Bash", tool_use_id: "tu_command",
    tool_input: { command: "git push origin --delete agent/child", description: "private provider data" } };
  h.feed({ type: "result", subtype: "success", parent_tool_use_id: "tu_parent", permission_denials: [managed] });
  h.feed({ type: "result", subtype: "success", permission_denials: [managed, bash,
    { ...managed, tool_use_id: "invalid", tool_input: { occurrenceId: "bad\nvalue", resourceDigest: digest } },
    { ...bash, tool_use_id: "unrelated", tool_input: { command: "echo private provider data" } }] });
  const refusals = h.events.filter((event) => event.kind === "tool_call_update" && "providerForgeRefusal" in event);
  assert.deepEqual(refusals, [
    { kind: "tool_call_update", toolCallId: "tu_managed", status: "failed",
      providerForgeRefusal: { kind: "managed", occurrenceId: "workflow_123", resourceDigest: digest } },
    { kind: "tool_call_update", toolCallId: "tu_command", status: "failed",
      providerForgeRefusal: { kind: "command", commandSha256: createHash("sha256").update(bash.tool_input.command).digest("hex") } },
  ]);
});

test("a top-level result with provider tokens reports that the account answered", () => {
  const h = makeHarness();
  const result = (extra: Record<string, unknown> = {}) => ({
    type: "result", subtype: "success", usage: { input_tokens: 12, output_tokens: 7 }, ...extra,
  });
  // A subagent result proves the account answered only for the parent, which reports separately.
  assert.equal(h.feed({ ...result(), parent_tool_use_id: "toolu_1" }), "end_turn");
  // A turn that failed before reaching the API proves nothing about the account's allowances.
  assert.equal(h.feed({ type: "result", subtype: "success", usage: { input_tokens: 0, output_tokens: 0 } }), "end_turn");
  assert.deepEqual(h.subscriptionUsage, []);
  assert.equal(h.feed(result()), "end_turn");
  assert.deepEqual(h.subscriptionUsage, [{ provider: "claude", kind: "response_observed" }]);
});

const baseOpts: DriverOptions = {
  command: "claude",
  args: [],
  cwd: "/tmp/work",
  env: {},
  config: {} as DriverOptions["config"],
  context: {} as DriverOptions["context"],
};
const noopCb: DriverCallbacks = { onEvent: () => {}, onStderr: () => {}, onExit: () => {} };
const steeringCapabilities = {
  models: [], effortLevels: [], slashCommands: [], supportsImages: true,
  supportsApprovals: true, supportsSteering: true, permissionModes: ["acceptEdits"],
};

function fakeProcess(stdin: Writable = new PassThrough()) {
  const child = new EventEmitter() as any;
  child.pid = 123;
  child.stdin = stdin;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("provider commands are synchronously prepared, driver-bound, and single-use", async () => {
  const first = new ClaudeCodeDriver(baseOpts, noopCb);
  const second = new ClaudeCodeDriver(baseOpts, noopCb);
  const calls: unknown[][] = [];
  first.prompt = async (...args) => {
    calls.push(args);
    return "end_turn";
  };

  const prepared = first.prepareCommand({
    commandName: "review",
    argumentText: "focus on storage",
    executionMode: "passthrough",
  });
  assert.equal(await first.invokeCommand(prepared), "end_turn");
  assert.deepEqual(calls, [["focus on storage", [], "review"]]);
  assert.throws(() => first.invokeCommand(prepared), /not prepared/);
  assert.throws(() => second.invokeCommand(prepared), /not prepared/);
  assert.throws(() => first.prepareCommand({
    commandName: "review",
    argumentText: "",
    executionMode: "structured",
  }), /does not support structured/);
  assert.throws(() => first.prepareCommand({
    commandName: "bad command",
    argumentText: "",
    executionMode: "passthrough",
  }), /invalid.*command name/i);
});

test("auth failures retain a secret-free diagnostic when no structured callback is installed", () => {
  const stderr: string[] = [];
  const driver = new ClaudeCodeDriver(baseOpts, {
    onEvent: () => {},
    onStderr: (text) => stderr.push(text),
    onExit: () => {},
  });
  (driver as any).handleEvent({
    type: "system",
    subtype: "api_retry",
    error: "authentication_failed secret-value",
    attempt: 1,
    max_retries: 5,
  });
  assert.deepEqual(stderr, ["provider authentication is required"]);
  assert.equal(stderr.join(" ").includes("secret-value"), false);
});

test("persistent settings default on, accept zero/unbounded values, and reject footguns loudly", () => {
  assert.equal(CLAUDE_GRACEFUL_STOP_BUDGET_MS, 11_500);
  assert.deepEqual(claudePersistentSettingsForAgent({}, {}), {
    enabled: true,
    idleMs: 3_600_000,
    pendingMaxMs: 604_800_000,
    handoffWaitMaxMs: 3_600_000,
    warnings: [],
  });
  assert.equal(claudePersistentSettingsForAgent({ [CLAUDE_PERSISTENT_FLAG]: "0" }, {}).enabled, false);
  assert.deepEqual(
    claudePersistentSettingsForAgent({
      [CLAUDE_PERSISTENT_FLAG]: "1",
      [CLAUDE_PERSISTENT_IDLE_MS]: "0",
      [CLAUDE_PENDING_MAX_MS]: "0",
    }, {}),
    { enabled: true, idleMs: 0, pendingMaxMs: 0, handoffWaitMaxMs: 3_600_000, warnings: [] },
  );
  assert.equal(claudePersistentSettingsForAgent({ [CLAUDE_PERSISTENT_IDLE_MS]: "999999999999" }, {}).idleMs, 999_999_999_999);
  const rejected = claudePersistentSettingsForAgent({ [CLAUDE_PERSISTENT_IDLE_MS]: "29999" }, {});
  assert.equal(rejected.idleMs, 3_600_000);
  assert.match(rejected.warnings.join("\n"), /WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS.*rejected/);
});

test("the handoff wait bound defaults to an hour, can be disabled, and rejects nonsense (#1778)", () => {
  assert.equal(claudePersistentSettingsForAgent({}, {}).handoffWaitMaxMs, 3_600_000);
  assert.equal(claudePersistentSettingsForAgent({ [CLAUDE_HANDOFF_WAIT_MAX_MS]: "0" }, {}).handoffWaitMaxMs, 0);
  assert.equal(claudePersistentSettingsForAgent({ [CLAUDE_HANDOFF_WAIT_MAX_MS]: "900000" }, {}).handoffWaitMaxMs, 900_000);
  const rejected = claudePersistentSettingsForAgent({ [CLAUDE_HANDOFF_WAIT_MAX_MS]: "soon" }, {});
  assert.equal(rejected.handoffWaitMaxMs, 3_600_000);
  assert.match(rejected.warnings.join("\n"), /WOLLIPOG_CLAUDE_HANDOFF_WAIT_MAX_MS="soon" was rejected/);
  // Per-agent configuration wins over the daemon's, as for the other lifetimes.
  assert.equal(claudePersistentSettingsForAgent(
    { [CLAUDE_HANDOFF_WAIT_MAX_MS]: "60000" },
    { [CLAUDE_HANDOFF_WAIT_MAX_MS]: "0" },
  ).handoffWaitMaxMs, 60_000);
  assert.equal(claudePersistentSettingsForAgent({}, { [CLAUDE_HANDOFF_WAIT_MAX_MS]: "0" }).handoffWaitMaxMs, 0);
  const driver = new ClaudeCodeDriver({ ...baseOpts, env: { [CLAUDE_HANDOFF_WAIT_MAX_MS]: "120000" } }, noopCb);
  assert.equal(driver.handoffWaitMaxMs, 120_000);
  driver.dispose();
});

test("persistent settings prefer Wollipog names and warn on legacy fallback", () => {
  const preferred = claudePersistentSettingsForAgent({
    [CLAUDE_PERSISTENT_FLAG]: "0",
    [LEGACY_CLAUDE_PERSISTENT_FLAG]: "1",
    [CLAUDE_PERSISTENT_IDLE_MS]: "30000",
    [LEGACY_CLAUDE_PERSISTENT_IDLE_MS]: "60000",
    [CLAUDE_PENDING_MAX_MS]: "0",
    [LEGACY_CLAUDE_PENDING_MAX_MS]: "30000",
  }, {});
  assert.deepEqual(preferred, {
    enabled: false, idleMs: 30_000, pendingMaxMs: 0, handoffWaitMaxMs: 3_600_000, warnings: [],
  });

  const legacy = claudePersistentSettingsForAgent({
    [LEGACY_CLAUDE_PERSISTENT_FLAG]: "0",
    [LEGACY_CLAUDE_PERSISTENT_IDLE_MS]: "30000",
    [LEGACY_CLAUDE_PENDING_MAX_MS]: "0",
  }, {});
  assert.equal(legacy.enabled, false);
  assert.equal(legacy.idleMs, 30_000);
  assert.equal(legacy.pendingMaxMs, 0);
  assert.deepEqual(legacy.warnings, [
    "MAM_CLAUDE_PERSISTENT is deprecated; use WOLLIPOG_CLAUDE_PERSISTENT",
    "MAM_CLAUDE_PERSISTENT_IDLE_MS is deprecated; use WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS",
    "MAM_CLAUDE_PENDING_MAX_MS is deprecated; use WOLLIPOG_CLAUDE_PENDING_MAX_MS",
  ]);
});

test("per-agent lifetime aliases remain authoritative over daemon defaults", () => {
  const settings = claudePersistentSettingsForAgent(
    {
      [LEGACY_CLAUDE_PERSISTENT_FLAG]: "0",
      [LEGACY_CLAUDE_PERSISTENT_IDLE_MS]: "60000",
      [LEGACY_CLAUDE_PENDING_MAX_MS]: "30000",
    },
    {
      [CLAUDE_PERSISTENT_FLAG]: "1",
      [CLAUDE_PERSISTENT_IDLE_MS]: "3600000",
      [CLAUDE_PENDING_MAX_MS]: "604800000",
    },
  );
  assert.equal(settings.enabled, false);
  assert.equal(settings.idleMs, 60_000);
  assert.equal(settings.pendingMaxMs, 30_000);
  assert.equal(settings.warnings.length, 3, "each selected per-agent legacy alias warns");

  assert.equal(
    claudePersistentSettingsForAgent(
      { [CLAUDE_PERSISTENT_IDLE_MS]: "" },
      { [CLAUDE_PERSISTENT_IDLE_MS]: "120000", [LEGACY_CLAUDE_PERSISTENT_IDLE_MS]: "60000" },
    ).idleMs,
    3_600_000,
    "an explicit empty per-agent current value blocks every daemon fallback and selects the default",
  );
});

test("daemon startup warns once for every selected legacy Claude lifetime alias without values", () => {
  const warnings: string[] = [];
  warnLegacyClaudeLifetimeEnvironment(
    {
      [LEGACY_CLAUDE_PERSISTENT_FLAG]: "do-not-log-persistent",
      [LEGACY_CLAUDE_PERSISTENT_IDLE_MS]: "do-not-log-idle",
      [LEGACY_CLAUDE_PENDING_MAX_MS]: "do-not-log-pending",
    },
    (warning) => warnings.push(warning),
  );

  assert.deepEqual(warnings, [
    "MAM_CLAUDE_PERSISTENT is deprecated; use WOLLIPOG_CLAUDE_PERSISTENT",
    "MAM_CLAUDE_PERSISTENT_IDLE_MS is deprecated; use WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS",
    "MAM_CLAUDE_PENDING_MAX_MS is deprecated; use WOLLIPOG_CLAUDE_PENDING_MAX_MS",
  ]);
  assert.doesNotMatch(warnings.join("\n"), /do-not-log/);

  const preferredWarnings: string[] = [];
  warnLegacyClaudeLifetimeEnvironment(
    {
      [CLAUDE_PERSISTENT_FLAG]: "",
      [LEGACY_CLAUDE_PERSISTENT_FLAG]: "do-not-log-shadowed",
      [CLAUDE_PERSISTENT_IDLE_MS]: "0",
      [CLAUDE_PENDING_MAX_MS]: "0",
    },
    (warning) => preferredWarnings.push(warning),
  );
  assert.deepEqual(preferredWarnings, [], "explicit current values suppress every legacy fallback warning");

  const emptyLegacyWarnings: string[] = [];
  warnLegacyClaudeLifetimeEnvironment(
    { [LEGACY_CLAUDE_PERSISTENT_IDLE_MS]: "" },
    (warning) => emptyLegacyWarnings.push(warning),
  );
  assert.deepEqual(emptyLegacyWarnings, [
    "MAM_CLAUDE_PERSISTENT_IDLE_MS is deprecated; use WOLLIPOG_CLAUDE_PERSISTENT_IDLE_MS",
  ], "an explicitly empty legacy alias still warns when it supplies the effective value");
});

test("raw Windows process environment retains case-insensitive lifetime lookup", {
  skip: process.platform !== "win32",
}, () => {
  const lowercaseName = CLAUDE_PERSISTENT_FLAG.toLowerCase();
  const previous = process.env[CLAUDE_PERSISTENT_FLAG];
  delete process.env[CLAUDE_PERSISTENT_FLAG];
  process.env[lowercaseName] = "0";
  try {
    assert.equal(claudePersistentSettingsForAgent({}, process.env).enabled, false);
  } finally {
    delete process.env[lowercaseName];
    if (previous === undefined) delete process.env[CLAUDE_PERSISTENT_FLAG];
    else process.env[CLAUDE_PERSISTENT_FLAG] = previous;
  }
});

test("legacy lifetime warnings emit once per process while invalid settings warn per driver", () => {
  const emitPersistentSettingWarnings = createPersistentSettingWarningEmitter();
  const legacyWarnings: string[] = [];
  for (let index = 0; index < 2; index++) {
    new ClaudeCodeDriver(
      {
        ...baseOpts,
        env: {
          [LEGACY_CLAUDE_PERSISTENT_FLAG]: "0",
          [CLAUDE_PERSISTENT_IDLE_MS]: "0",
          [CLAUDE_PENDING_MAX_MS]: "0",
        },
      },
      { ...noopCb, onStderr: (warning) => legacyWarnings.push(warning) },
      { emitPersistentSettingWarnings },
    );
  }
  assert.equal(
    legacyWarnings.filter((warning) => warning.includes(`${LEGACY_CLAUDE_PERSISTENT_FLAG} is deprecated`)).length,
    1,
  );

  const invalidWarnings: string[] = [];
  for (let index = 0; index < 2; index++) {
    new ClaudeCodeDriver(
      {
        ...baseOpts,
        env: {
          [CLAUDE_PERSISTENT_FLAG]: "1",
          [CLAUDE_PERSISTENT_IDLE_MS]: "29999",
          [CLAUDE_PENDING_MAX_MS]: "0",
        },
      },
      { ...noopCb, onStderr: (warning) => invalidWarnings.push(warning) },
      { emitPersistentSettingWarnings },
    );
  }
  assert.equal(invalidWarnings.filter((warning) => warning.includes("was rejected")).length, 2);
});

test("initialize reconciles persisted task seeds before the first recovery turn", async () => {
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      initialBackgroundTaskIds: ["already-done", "still-live"],
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      inspectBackgroundWork: async (_context: unknown, _cwd: string, _sessionId: string, ids: Iterable<string>) => {
        assert.deepEqual([...ids].sort(), ["already-done", "still-live"]);
        return {
          incompleteArtifacts: [{ id: "still-live", outputFile: "/tmp/still-live.output" }],
          terminalTaskIds: new Set(["already-done"]),
        };
      },
    } as any,
  );

  await driver.initialize();
  assert.equal(background.at(-1)?.state, "running");
  assert.deepEqual(background.at(-1)?.pendingTaskIds, ["still-live"]);
  assert.deepEqual(background.at(-1)?.observedTaskIds, []);
  assert.deepEqual(background.at(-1)?.jobs?.map((job) => job.id), ["still-live"]);
  assert.equal(background.at(-1)?.terminalJobs?.[0]?.id, "already-done");
  assert.equal(background.at(-1)?.terminalJobs?.[0]?.continuationRequired, false);
  driver.dispose();
});

test("graceful persistent shutdown is tracked until the child confirms close", async () => {
  const child = fakeProcess();
  const tracked: Promise<void>[] = [];
  const drainedOwners: object[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => child,
      kill: () => {},
      trackKill: (work: Promise<void>) => { tracked.push(work); },
      terminateDescendants: (owner: object) => { drainedOwners.push(owner); },
    } as any,
  );
  const turn = driver.prompt("one");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;

  driver.dispose();
  assert.equal(tracked.length, 1);
  assert.equal(drainedOwners.length, 0, "owner cleanup preserves the provider's EOF grace window");
  child.emit("close", 0);
  await tracked[0];
  await nextTask();
  assert.equal(drainedOwners.length, 1, "owner cleanup begins after graceful retirement settles");
});

test("explicit disposal kills a persistent child without the shutdown grace interval", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  const delays: number[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => child,
      kill: (process: any) => killed.push(process),
      trackKill: () => {},
      setTimer: (_callback: () => void, delay: number) => {
        delays.push(delay);
        return { unref() {} } as any;
      },
      clearTimer: () => {},
    } as any,
  );
  const turn = driver.prompt("stop now");
  await nextTask();
  driver.dispose({ forceImmediate: true });
  assert.equal(await turn, "cancelled");
  assert.deepEqual(killed, [child]);
  assert.deepEqual(delays, [6_500]);
  child.emit("close", 0);
});

test("explicit disposal escalates a transport already inside graceful retirement", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  const timers: Array<{ callback: () => void; delay: number; active: boolean }> = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => child,
      kill: (process: any) => killed.push(process),
      trackKill: () => {},
      setTimer: (callback: () => void, delay: number) => {
        const timer = { callback, delay, active: true };
        timers.push(timer);
        return timer as any;
      },
      clearTimer: (timer: { active: boolean }) => { timer.active = false; },
    } as any,
  );
  const turn = driver.prompt("finish then retire");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  void (driver as any).stopPersistentTransport(false, "process_exit");
  assert.equal(killed.length, 0);
  assert.ok(timers.some((timer) => timer.active && timer.delay === 5_000));

  driver.dispose({ forceImmediate: true });
  assert.deepEqual(killed, [child]);
  assert.equal(timers.some((timer) => timer.active && timer.delay === 5_000), false);
  assert.ok(timers.some((timer) => timer.active && timer.delay === 6_500));
  child.emit("close", 0);
});

/** A provider child whose tree proof is `terminate`. A foreign owner keeps it out of the ledger's
 * owner proof, so the ledger proves it individually through this boundary. */
function provableProcess(terminate: () => Promise<boolean>, owner: object | undefined = {}) {
  const child = fakeProcess();
  const calls: string[] = [];
  child.posixBoundary = { owner, terminate: () => { calls.push("terminate"); return terminate(); } };
  return { child, calls };
}

test("the killing process-tree proof waits for the graceful EOF window before ending survivors", async () => {
  const { child, calls } = provableProcess(async () => true);
  const killed: unknown[] = [];
  const drainedOwners: object[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => child,
      kill: (process: unknown) => { killed.push(process); },
      trackKill: () => {},
      terminateDescendants: (owner: object) => { drainedOwners.push(owner); },
    } as any,
  );
  const turn = driver.prompt("one");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;

  driver.dispose();
  let proven: boolean | undefined;
  void driver.proveProcessTreeExit({ terminate: true }).then((result) => { proven = result; });
  await nextTask();
  await nextTask();
  assert.equal(proven, undefined, "the proof does not resolve inside the grace window");
  assert.deepEqual(calls, [], "the proof does not end the provider's tree inside the grace window");
  assert.deepEqual(killed, []);
  assert.equal(drainedOwners.length, 0);

  child.emit("close", 0);
  assert.equal(await driver.proveProcessTreeExit({ terminate: true }), true);
  assert.equal(proven, true);
  assert.deepEqual(calls, ["terminate"]);
  assert.equal(drainedOwners.length, 1, "the existing owner cleanup still runs after retirement");
});

test("a Claude provider is proven only through a POSIX boundary", async () => {
  for (const [label, child, expected] of [
    ["a child with a boundary", provableProcess(async () => true).child, true],
    ["a child whose boundary found survivors", provableProcess(async () => false).child, false],
    ["a child without a boundary (Windows, WSL, container, cloud, no pid)", fakeProcess(), false],
  ] as const) {
    const driver = new ClaudeCodeDriver(
      { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "0" }, config: { permissionMode: "acceptEdits" } },
      noopCb,
      { spawn: () => child, kill: () => {}, trackKill: () => {}, terminateDescendants: () => {} } as any,
    );
    const turn = driver.prompt("one");
    await nextTask();
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    child.emit("close", 0);
    await turn;
    driver.dispose();
    assert.equal(await driver.proveProcessTreeExit({ terminate: true }), expected, label);
  }
});

test("the Claude accounting probe is part of the instance's process-tree proof", async () => {
  for (const [label, probeProven, expected] of [
    ["a probe whose tree was proven gone", true, true],
    ["a probe that left survivors", false, false],
  ] as const) {
    const spawned: string[] = [];
    const driver = new ClaudeCodeDriver(
      { ...baseOpts, agentVersion: "2.1.287", resumeId: "saved-session",
        env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
      noopCb,
      { spawn: (options: any) => {
        assert.equal(options.descendantOwner, undefined, "the probe's boundary is terminated when it closes");
        spawned.push(options.args.includes("--tools") ? "probe" : "provider");
        // An ownerless boundary, as spawnAgent gives the probe.
        const { child } = provableProcess(async () => probeProven, undefined);
        child.stdin.on("data", () => {
          child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "saved-session" }) + "\n");
          child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "saved-session", total_cost_usd: 0, usage: {} }) + "\n");
          setImmediate(() => child.emit("close", 0));
        });
        return child;
      }, kill: () => {}, trackKill: () => {}, terminateDescendants: () => {} } as any,
    );
    await driver.initialize();
    assert.deepEqual(spawned, ["probe"]);
    await nextTask();
    driver.dispose();
    assert.equal(await driver.proveProcessTreeExit({ terminate: true }), expected, label);
  }
});

test("a proven Claude instance refuses to start another process", async () => {
  const spawned: unknown[] = [];
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, agentVersion: "2.1.287", resumeId: "saved-session", env: { [CLAUDE_PERSISTENT_FLAG]: "0" },
      config: { permissionMode: "acceptEdits" }, capabilities: { supportsConversationFork: true } as any },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: (options: unknown) => { spawned.push(options); return fakeProcess(); }, kill: () => {},
      trackKill: () => {}, terminateDescendants: () => {} } as any,
  );
  assert.equal(await driver.proveProcessTreeExit({ terminate: false }), true, "nothing was started");
  // A resumed one-shot turn starts with its accounting probe, which is refused like the provider.
  assert.equal(await driver.prompt("too late"), "refusal");
  assert.deepEqual(spawned, []);
  assert.ok(events.some((event) => event.kind === "error"));
  await assert.rejects(driver.forkSession("saved-session", "/tmp/work"), /already ended/);
  assert.deepEqual(spawned, []);

  const freshEvents: SessionEventPayload[] = [];
  const fresh = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "0" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => freshEvents.push(event) },
    { spawn: (options: unknown) => { spawned.push(options); return fakeProcess(); }, kill: () => {},
      trackKill: () => {}, terminateDescendants: () => {} } as any,
  );
  assert.equal(await fresh.proveProcessTreeExit({ terminate: false }), true, "nothing was started");
  assert.equal(await fresh.prompt("too late"), "refusal");
  assert.deepEqual(spawned, []);
  assert.ok(freshEvents.some((event) => event.kind === "error" && /already ended/.test(event.message)));
  driver.dispose();
  fresh.dispose();
});

test("zero idle TTL keeps a quiescent persistent process alive indefinitely", async () => {
  const child = fakeProcess();
  let scheduled = 0;
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_IDLE_MS]: "0" },
      config: { permissionMode: "acceptEdits" },
    },
    noopCb,
    {
      spawn: () => child,
      kill: () => {},
      setTimer: () => {
        scheduled++;
        return { unref() {} } as any;
      },
      clearTimer: () => {},
    } as any,
  );
  const turn = driver.prompt("stay warm");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  assert.equal(scheduled, 0, "quiescent idle eviction must not arm at all");
  driver.dispose();
});

test("persistent mode reuses one process across correlated turns and keeps feature flags out of child env", async () => {
  const children: any[] = [];
  const launches: any[] = [];
  const killed: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1", [CLAUDE_PERSISTENT_IDLE_MS]: "60000" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: (opts: any) => {
        launches.push(opts);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: (child: any) => killed.push(child),
    } as any,
  );

  const first = driver.prompt("first");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success", usage: { input_tokens: 1 } }) + "\n");
  assert.equal(await first, "end_turn");

  const second = driver.prompt("second");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success", usage: { output_tokens: 2 } }) + "\n");
  assert.equal(await second, "end_turn");
  assert.equal(launches.length, 1);
  assert.ok(launches[0].args.includes("--input-format"));
  assert.equal(launches[0].env[CLAUDE_PERSISTENT_FLAG], undefined);
  assert.equal(launches[0].env[CLAUDE_PERSISTENT_IDLE_MS], undefined);
  assert.equal(killed.length, 0);
  driver.dispose();
  assert.equal(children[0].stdin.writableEnded, true);
  assert.equal(killed.length, 0, "a clean EOF gets a grace interval before the backstop");
  children[0].emit("close", 0);
  assert.equal(killed.length, 0, "a graceful exit cancels the kill-tree backstop");
});

/** A driver whose processes the test drives, with every callback recorded. */
function promptSuggestionHarness(options: Partial<DriverOptions> = {}, callbacks: Partial<DriverCallbacks> = {}) {
  const children: any[] = [];
  const launches: any[] = [];
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const suggestions: Array<[string, string]> = [];
  let idle: (() => void) | null = null;
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" }, ...options },
    {
      ...noopCb,
      onEvent: (event) => events.push(event),
      onStderr: (text) => stderr.push(text),
      promptSuggestionsEnabled: () => true,
      promptSuggestionsSupported: () => true,
      promptSuggestionTurn: () => "turn",
      onPromptSuggestion: (text, turnId) => suggestions.push([text, turnId]),
      ...callbacks,
    },
    {
      spawn: (launch: any) => {
        launches.push(launch);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
      setTimer: (callback: () => void) => { idle = callback; return { unref() {} } as any; },
      clearTimer: () => { idle = null; },
    } as any,
  );
  return {
    driver, children, launches, events, stderr, suggestions,
    emit: (frame: unknown) => children.at(-1).stdout.write(JSON.stringify(frame) + "\n"),
    evictIdle: () => idle!(),
  };
}
const succeeded = { type: "result", subtype: "success" };
const suggested = (suggestion: unknown) => ({ type: "prompt_suggestion", suggestion, uuid: "u", session_id: "s" });
const suggestionFlags = (launch: any) => launch.args.filter((arg: string) => arg.startsWith("--prompt-suggestions"));

test("Claude is asked for prompt suggestions only on an eligible persistent launch", async () => {
  for (const [name, options, callbacks, expected] of [
    ["support and setting", {}, {}, ["--prompt-suggestions=true"]],
    ["no support, whatever the saved capabilities say", { capabilities: { ...steeringCapabilities, supportsPromptSuggestions: true } },
      { promptSuggestionsSupported: () => false }, []],
    ["no evidence of support", {}, { promptSuggestionsSupported: undefined }, []],
    ["setting off", {}, { promptSuggestionsEnabled: () => false }, []],
    ["no setting", {}, { promptSuggestionsEnabled: undefined }, []],
    ["one-shot transport", { env: { [CLAUDE_PERSISTENT_FLAG]: "0" } }, {}, []],
  ] as Array<[string, Partial<DriverOptions>, Partial<DriverCallbacks>, string[]]>) {
    const h = promptSuggestionHarness(options, callbacks);
    void h.driver.prompt("one");
    await nextTask();
    assert.deepEqual(suggestionFlags(h.launches[0]), expected, name);
    h.driver.dispose();
  }
});

test("changing the prompt suggestion setting waits for the next persistent process", async () => {
  let enabled = false;
  const h = promptSuggestionHarness({}, { promptSuggestionsEnabled: () => enabled });
  for (const next of [true, false]) {
    const turn = h.driver.prompt("again");
    await nextTask();
    h.emit(succeeded);
    await turn;
    enabled = next;
  }
  assert.equal(h.launches.length, 1, "the running process keeps its choice");
  assert.deepEqual(suggestionFlags(h.launches[0]), []);
  enabled = true;
  h.evictIdle();
  h.children[0].emit("close", 0);
  void h.driver.prompt("after eviction");
  await nextTask();
  assert.equal(h.launches.length, 2);
  assert.deepEqual(suggestionFlags(h.launches[1]), ["--prompt-suggestions=true"]);
  h.driver.dispose();
});

test("a replacement Claude process gets the flag only if its executable still takes it", async () => {
  let supported = true;
  const h = promptSuggestionHarness({}, { promptSuggestionsSupported: () => supported });
  const turn = h.driver.prompt("one");
  await nextTask();
  h.emit(succeeded);
  await turn;
  supported = false; // the CLI was downgraded while this process ran
  h.evictIdle();
  h.children[0].emit("close", 0);
  void h.driver.prompt("after eviction");
  await nextTask();
  assert.deepEqual(h.launches.map(suggestionFlags), [["--prompt-suggestions=true"], []]);
  h.driver.dispose();
});

test("a prompt suggestion after a result is reported for the turn that result ended", async () => {
  let current: string | undefined = "turn-1";
  const h = promptSuggestionHarness({}, { promptSuggestionTurn: () => current });
  const turn = h.driver.prompt("one");
  await nextTask();
  h.emit(succeeded);
  await turn;
  current = undefined; // the manager's turn has moved on, but the driver kept the one it belongs to
  h.emit(suggested(" Fix the dash "));
  await nextTask();
  assert.deepEqual(h.suggestions, [["Fix the dash", "turn-1"]]);
  assert.deepEqual(h.stderr, []);
  assert.equal(h.events.some((event) => event.kind === "error"), false);
  h.driver.dispose();
});

test("a prompt suggestion follows a provider-initiated turn under that turn's own id", async () => {
  let provider: string | undefined;
  const h = promptSuggestionHarness({}, {
    onProviderInitiatedTurn: (phase, id) => { provider = phase === "started" ? id : undefined; },
    promptSuggestionTurn: () => provider ?? "runner",
  });
  const turn = h.driver.prompt("one");
  await nextTask();
  h.emit(succeeded);
  await turn;
  h.emit({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "The build finished." }] } });
  h.emit(succeeded);
  h.emit(suggested("Ship it"));
  await nextTask();
  assert.equal(h.suggestions.length, 1);
  assert.match(h.suggestions[0]![1], /^provider:/);
  h.driver.dispose();
});

test("a prompt suggestion during a turn, a malformed one and a multi-line one are silently ignored", async () => {
  const h = promptSuggestionHarness();
  const first = h.driver.prompt("one");
  await nextTask();
  h.emit(suggested("before any result"));
  h.emit(succeeded);
  assert.equal(await first, "end_turn");
  for (const value of ["a\nb", "", "x".repeat(241), 7, null, undefined, { text: "no" }]) h.emit(suggested(value));
  let settled = false;
  const second = h.driver.prompt("two").finally(() => { settled = true; });
  await nextTask();
  h.emit(suggested("Late, for the turn before"));
  await nextTask();
  assert.equal(settled, false, "the frame does not end the turn");
  h.emit(succeeded);
  assert.equal(await second, "end_turn");
  assert.deepEqual(h.suggestions, []);
  assert.deepEqual(h.stderr, []);
  assert.equal(h.events.some((event) => event.kind === "error"), false);
  h.driver.dispose();
});

test("a prompt suggestion after disposal is dropped", async () => {
  const h = promptSuggestionHarness();
  const turn = h.driver.prompt("one");
  await nextTask();
  h.emit(succeeded);
  await turn;
  h.driver.dispose();
  h.emit(suggested("Too late"));
  await nextTask();
  assert.deepEqual(h.suggestions, []);
});

test("verified persistent Claude steering waits for the exact replay acknowledgement", async () => {
  const child = fakeProcess();
  const launches: any[] = [];
  const writes: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => writes.push(chunk));
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      capabilities: steeringCapabilities,
      config: { permissionMode: "acceptEdits" },
    },
    noopCb,
    { spawn: (options: any) => { launches.push(options); return child; }, kill: () => {} } as any,
  );

  const turn = driver.prompt("work on the original task");
  await nextTask();
  assert.ok(launches[0].args.includes("--replay-user-messages"));
  const steering = driver.steer({
    submissionId: "browser-submission",
    text: "change direction",
    images: [{ mimeType: "image/png", data: "AAAA" }],
    deadlineAt: Date.now() + 10_000,
  });
  await nextTask();
  const messages = writes.join("").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(messages.length, 2);
  assert.equal(messages[0].uuid, undefined, "ordinary prompts do not create steering receipts");
  assert.match(messages[1].uuid, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(messages[1].message.content, [
    { type: "text", text: "change direction" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
  ]);

  child.stdout.write(JSON.stringify({
    type: "user",
    isReplay: true,
    uuid: messages[1].uuid,
    session_id: (driver as any).sessionId,
    message: messages[1].message,
  }) + "\n");
  assert.deepEqual(await steering, {
    outcome: "accepted",
    providerTurnId: (driver as any).sessionId,
  });
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  driver.dispose();
  child.emit("close", 0);
});

test("Claude steering ignores unproven echoes and becomes uncertain at the turn boundary", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => writes.push(chunk));
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, capabilities: steeringCapabilities, config: { permissionMode: "acceptEdits" } },
    noopCb,
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("original");
  await nextTask();
  const steering = driver.steer({
    submissionId: "submission",
    text: "steer",
    deadlineAt: Date.now() + 10_000,
  });
  await nextTask();
  const message = JSON.parse(writes.join("").trim().split("\n").at(-1)!);
  child.stdout.write(JSON.stringify({
    type: "user", uuid: message.uuid, session_id: (driver as any).sessionId, message: message.message,
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "user", isReplay: true, uuid: message.uuid, session_id: "another-session", message: message.message,
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  const result = await steering;
  assert.equal(result.outcome, "uncertain");
  assert.match(result.outcome === "uncertain" ? result.reason : "", /turn closed/);
  driver.dispose();
  child.emit("close", 0);
});

test("turn-boundary uncertainty retires a possible unowned Claude input before the next prompt", async () => {
  const children: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, capabilities: steeringCapabilities, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => {
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any,
  );
  const turn = driver.prompt("original");
  await nextTask();
  const steering = driver.steer({
    submissionId: "boundary-race", text: "possibly queued as another turn", deadlineAt: Date.now() + 10_000,
  });
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  assert.equal((await steering).outcome, "uncertain");
  assert.equal(children[0].stdin.writableEnded, true, "the ambiguous transport must retire");

  const next = driver.prompt("next owned prompt");
  await nextTask();
  assert.equal(children.length, 1, "the next prompt waits for ambiguous transport retirement");
  children[0].emit("close", 0);
  await nextTask();
  await nextTask();
  assert.equal(children.length, 2, "the next prompt launches on a fresh transport");
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await next, "end_turn");
  driver.dispose();
  children[1].emit("close", 0);
});

test("a timed-out Claude steer remains a retirement fence until replay acknowledgement", async () => {
  const children: any[] = [];
  const timers: Array<{ callback: () => void; active: boolean }> = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, capabilities: steeringCapabilities, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => {
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
      now: () => 1_000,
      setTimer: (callback: () => void) => {
        const timer = { callback, active: true };
        timers.push(timer);
        return { unref() {}, timer } as any;
      },
      clearTimer: (handle: { timer?: { active: boolean } }) => { if (handle.timer) handle.timer.active = false; },
    } as any,
  );
  const turn = driver.prompt("original");
  await nextTask();
  const steering = driver.steer({ submissionId: "timeout-boundary", text: "steer", deadlineAt: 2_000 });
  await nextTask();
  timers[0].callback();
  assert.equal((await steering).outcome, "uncertain");

  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  assert.equal(children[0].stdin.writableEnded, true, "timeout evidence survives until the turn boundary");
  const next = driver.prompt("next owned prompt");
  await nextTask();
  assert.equal(children.length, 1);
  children[0].emit("close", 0);
  await nextTask();
  await nextTask();
  assert.equal(children.length, 2);
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await next, "end_turn");
  driver.dispose();
  children[1].emit("close", 0);
});

test("multiple Claude steering messages preserve write order and distinct receipts", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => writes.push(chunk));
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, capabilities: steeringCapabilities, config: { permissionMode: "acceptEdits" } },
    noopCb,
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("original");
  await nextTask();
  const first = driver.steer({ submissionId: "first", text: "first steer", deadlineAt: Date.now() + 10_000 });
  const second = driver.steer({ submissionId: "second", text: "second steer", deadlineAt: Date.now() + 10_000 });
  await nextTask();
  const messages = writes.join("").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(messages.slice(1).map((message) => message.message.content[0].text), ["first steer", "second steer"]);
  assert.notEqual(messages[1].uuid, messages[2].uuid);
  for (const message of messages.slice(1)) {
    child.stdout.write(JSON.stringify({
      type: "user", isReplay: true, uuid: message.uuid,
      session_id: (driver as any).sessionId, message: message.message,
    }) + "\n");
  }
  assert.equal((await first).outcome, "accepted");
  assert.equal((await second).outcome, "accepted");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  driver.dispose();
  child.emit("close", 0);
});

test("a synchronous Claude steering write failure is definitely rejected", async () => {
  const stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const child = fakeProcess(stdin);
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, capabilities: steeringCapabilities, config: { permissionMode: "acceptEdits" } },
    noopCb,
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("original");
  await nextTask();
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = () => { throw new Error("definite failure"); };
  const result = await driver.steer({ submissionId: "failed", text: "steer", deadlineAt: Date.now() + 10_000 });
  assert.equal(result.outcome, "rejected");
  assert.match(result.outcome === "rejected" ? result.reason : "", /definite failure/);
  child.stdin.write = originalWrite;
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  driver.dispose();
  child.emit("close", 0);
});

test("Claude steering rejects unverified or inactive transports without writing", async () => {
  const unverified = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    noopCb,
  );
  assert.equal((await unverified.steer({
    submissionId: "unverified", text: "steer", deadlineAt: Date.now() + 1_000,
  })).outcome, "rejected");

  const verified = new ClaudeCodeDriver(
    { ...baseOpts, capabilities: steeringCapabilities, config: { permissionMode: "acceptEdits" } },
    noopCb,
  );
  assert.equal((await verified.steer({
    submissionId: "inactive", text: "steer", deadlineAt: Date.now() + 1_000,
  })).outcome, "no_active_turn");
  assert.equal((await verified.steer({
    submissionId: "empty", text: "", deadlineAt: Date.now() + 1_000,
  })).outcome, "rejected");
});

test("Claude steering timeout and process loss remain uncertain and never accept a late replay", async () => {
  const child = fakeProcess();
  const timers: Array<{ callback: () => void; active: boolean }> = [];
  const writes: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => writes.push(chunk));
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, capabilities: steeringCapabilities, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => child,
      kill: () => {},
      now: () => 1_000,
      setTimer: (callback: () => void) => {
        const timer = { callback, active: true };
        timers.push(timer);
        return { unref() {}, timer } as any;
      },
      clearTimer: (handle: { timer?: { active: boolean } }) => { if (handle.timer) handle.timer.active = false; },
    } as any,
  );
  const turn = driver.prompt("original");
  await nextTask();
  const timedOut = driver.steer({ submissionId: "timeout", text: "steer", deadlineAt: 2_000 });
  await nextTask();
  timers[0].callback();
  assert.equal((await timedOut).outcome, "uncertain");
  const message = JSON.parse(writes.join("").trim().split("\n").at(-1)!);
  child.stdout.write(JSON.stringify({
    type: "user", isReplay: true, uuid: message.uuid,
    session_id: (driver as any).sessionId, message: message.message,
  }) + "\n");

  const lost = driver.steer({ submissionId: "lost", text: "another", deadlineAt: 2_000 });
  await nextTask();
  child.emit("close", 7);
  assert.equal((await lost).outcome, "uncertain");
  assert.equal(await turn, "refusal");
  driver.dispose();
});

test("Claude initialization publishes steering availability for its exact launch generation", async () => {
  for (const [name, options, expected] of [
    ["unverified persistent launch", { env: { [CLAUDE_PERSISTENT_FLAG]: "1" } }, false],
    ["verified persistent launch", {
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, capabilities: steeringCapabilities,
    }, true],
    ["verified persistent opt-out", {
      env: { [CLAUDE_PERSISTENT_FLAG]: "0" }, capabilities: steeringCapabilities,
    }, false],
  ] as const) {
    const updates: boolean[] = [];
    const driver = new ClaudeCodeDriver(
      { ...baseOpts, ...options, config: { permissionMode: "acceptEdits" } },
      { ...noopCb, onSteeringAvailability: (available) => updates.push(available) },
    );
    await driver.initialize();
    assert.deepEqual(updates, [expected], name);
  }
});

test("persistent cumulative process cost is emitted as a per-turn delta while usage stays per-turn", async () => {
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.01, usage: { input_tokens: 100 } }) + "\n");
  await first;
  const second = driver.prompt("two");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.03, usage: { input_tokens: 40 } }) + "\n");
  await second;
  const usage = events.filter((event): event is Extract<SessionEventPayload, { kind: "token_usage" }> => event.kind === "token_usage");
  assert.deepEqual(usage.map((event) => event.inputTokens), [100, 40]);
  assert.ok(Math.abs((usage[0].costUsd ?? 0) - 0.01) < 1e-9);
  assert.ok(Math.abs((usage[1].costUsd ?? 0) - 0.02) < 1e-9);
  driver.dispose();
});

test("an old CLI's persistent cost baseline resets when an evicted process resumes", async () => {
  const children: any[] = [];
  const events: SessionEventPayload[] = [];
  let idleCallback: (() => void) | null = null;
  // A missing version no longer implies process totals (#4069); this CLI is known to predate 2.1.277.
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, agentVersion: "2.1.276", env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    {
      spawn: () => {
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
      setTimer: (cb: () => void) => {
        idleCallback = cb;
        return { unref() {} } as any;
      },
      clearTimer: () => { idleCallback = null; },
    } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.01 }) + "\n");
  await first;
  (idleCallback as unknown as () => void)();

  const resumed = driver.prompt("two");
  await nextTask();
  assert.equal(children.length, 1, "the replacement waits for confirmed old-process close");
  children[0].emit("close", 0);
  await nextTask();
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.02 }) + "\n");
  await resumed;
  const costs = events
    .filter((event): event is Extract<SessionEventPayload, { kind: "token_usage" }> => event.kind === "token_usage")
    .map((event) => event.costUsd);
  assert.deepEqual(costs, [0.01, 0.02]);
  driver.dispose();
});

test("Claude 2.1.277+ resumes charge only newly accrued conversation cost", async () => {
  const children: any[] = [];
  const events: SessionEventPayload[] = [];
  let idleCallback: (() => void) | null = null;
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, agentVersion: "2.1.287", env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    {
      spawn: (options: any) => {
        const child = fakeProcess();
        if (options.args.includes("--tools")) {
          assert.ok(options.args.includes("--no-session-persistence"));
          assert.ok(options.args.includes(JSON.stringify({ disableAllHooks: true })));
          const id = options.args[options.args.indexOf("--resume") + 1];
          child.stdin.on("data", () => {
            child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: id }) + "\n");
            child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: id, total_cost_usd: 0.01, usage: {} }) + "\n");
            setImmediate(() => child.emit("close", 0));
          });
          return child;
        }
        children.push(child);
        return child;
      },
      kill: () => {},
      setTimer: (cb: () => void) => {
        idleCallback = cb;
        return { unref() {} } as any;
      },
      clearTimer: () => { idleCallback = null; },
    } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.01 }) + "\n");
  await first;
  (idleCallback as unknown as () => void)();

  const resumed = driver.prompt("two");
  await nextTask();
  assert.equal(children.length, 1, "the replacement waits for confirmed old-process close");
  children[0].emit("close", 0);
  await nextTask();
  await nextTask();
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.02 }) + "\n");
  await resumed;
  const costs = events
    .filter((event): event is Extract<SessionEventPayload, { kind: "token_usage" }> => event.kind === "token_usage")
    .map((event) => event.costUsd);
  assert.deepEqual(costs, [0.01, 0.01]);
  driver.dispose();
});


for (const probeSucceeds of [true, false]) test(`cancelled resume probe settles the replacement prompt (${probeSucceeds ? "success" : "failure"})`, async () => {
  const children: any[] = [];
  let probe: any;
  let probeId: string;
  let idleCallback: (() => void) | null = null;
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, agentVersion: "2.1.287", env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    { spawn: (options: any) => {
        const child = fakeProcess();
        if (options.args.includes("--tools")) { probe = child; probeId = options.args[options.args.indexOf("--resume") + 1]; }
        else children.push(child);
        return child;
      }, kill: () => {}, setTimer: (cb: () => void) => { idleCallback = cb; return { unref() {} } as any; },
      clearTimer: () => { idleCallback = null; } } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.01 }) + "\n");
  await first;
  (idleCallback as unknown as () => void)();
  children[0].emit("close", 0);
  await nextTask();
  const cancelled = driver.prompt("cancel during probe");
  await nextTask();
  assert.ok(probe);
  driver.cancel();
  assert.equal(await cancelled, "cancelled");
  const replacement = driver.prompt("replacement");
  await nextTask();
  if (probeSucceeds) {
    probe.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: probeId! }) + "\n");
    probe.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: probeId!, total_cost_usd: 0.01, usage: {} }) + "\n");
  }
  probe.emit("close", probeSucceeds ? 0 : 1);
  await nextTask();
  await nextTask();
  if (probeSucceeds) {
    assert.equal(children.length, 2, "the current prompt must start after the cancelled prompt's probe");
    children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.02 }) + "\n");
  }
  const outcome = await Promise.race([replacement, new Promise((resolve) => setTimeout(() => resolve("hung"), 100))]);
  assert.equal(outcome, probeSucceeds ? "end_turn" : "refusal");
  driver.dispose();
});

test("persistent interactive approvals reuse stdin across two turns", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "default" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: () => child, kill: () => {} } as any,
  );

  for (const [index, prompt] of ["first", "second"].entries()) {
    const turn = driver.prompt(prompt);
    await nextTask();
    const requestId = `approval-${index}`;
    child.stdout.write(JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" } },
    }) + "\n");
    await nextTask();
    assert.ok(events.some((event) => event.kind === "permission_request" && event.requestId === requestId));
    assert.equal(driver.resolvePermission(requestId, "allow"), true);
    await nextTask();
    assert.ok(writes.some((write) => write.includes(`\"request_id\":\"${requestId}\"`) && write.includes("control_response")));
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    assert.equal(await turn, "end_turn");
  }
  assert.equal(writes.filter((write) => write.includes("\"type\":\"user\"")).length, 2);
  driver.dispose();
});

test("persistent AskUserQuestion is answered on the shared stdin channel", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "default" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("ask me");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "question-1",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      input: { questions: [{ question: "Choose?", header: "Choice", options: [{ label: "A", description: "first" }], multiSelect: true, allowOther: false }] },
    },
  }) + "\n");
  await nextTask();
  assert.ok(events.some((event) => event.kind === "question_request" && event.requestId === "question-1"));
  assert.equal(driver.answerQuestion("question-1", { "Choose?": "My custom choice, with punctuation" }), true);
  await nextTask();
  assert.ok(writes.some((write) => write.includes("question-1") && write.includes("control_response") && write.includes("answers")));
  const response = writes.map((write) => JSON.parse(write)).find((message) => message.type === "control_response");
  assert.deepEqual(response.response.response.updatedInput.answers, { "Choose?": "My custom choice, with punctuation" });
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  driver.dispose();
});

test("persistent image content rides the reused stream-json stdin envelope", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("inspect", [{ mimeType: "image/png", data: "aW1hZ2U=" }]);
  await nextTask();
  const user = writes.find((write) => write.includes("\"type\":\"user\""));
  assert.ok(user);
  assert.match(user, /\"type\":\"image\"/);
  assert.match(user, /\"media_type\":\"image\/png\"/);
  assert.match(user, /aW1hZ2U=/);
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  driver.dispose();
});

test("trailing control request at persistent exit cannot surface a phantom card", async () => {
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "default" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("ask");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "dead-approval",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" } },
  })); // deliberately no newline; close flushes this trailing frame
  child.emit("close", 1);
  assert.equal(await turn, "refusal");
  assert.equal(events.some((event) => event.kind === "permission_request" || event.kind === "question_request"), false);
  assert.equal(driver.resolvePermission("dead-approval", "allow"), false);
  driver.dispose();
});

test("malformed trailing output at pre-ack exit schedules exactly one prompt retry", async () => {
  const children: any[] = [];
  const recoveredWrites: string[] = [];
  const blockedStdin = new Writable({ write(_chunk, _encoding, _callback) {} });
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => {
        const child = fakeProcess(children.length === 0 ? blockedStdin : new PassThrough());
        if (children.length > 0) child.stdin.on("data", (chunk: Buffer) => recoveredWrites.push(chunk.toString("utf8")));
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any,
  );
  const turn = driver.prompt("run once");
  children[0].stdout.write('{"type":"resu');
  children[0].emit("close", 1);
  await nextTask();
  assert.equal(children.length, 2, "only one recovery process is spawned");
  assert.equal(recoveredWrites.filter((write) => write.includes("\"type\":\"user\"")).length, 1);
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  driver.dispose();
});

test("a valid trailing result settles the persistent turn without a spurious failure", async () => {
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("finish in trailing buffer");
  await nextTask();
  let settled = false;
  void turn.then(() => { settled = true; }, () => { settled = true; });
  child.emit("exit", 0);
  await nextTask();
  assert.equal(settled, false, "process exit must not settle before stdout closes");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", usage: { output_tokens: 3 } }));
  child.emit("close", 0);
  assert.equal(await turn, "end_turn");
  assert.equal(events.filter((event) => event.kind === "token_usage").length, 1);
  assert.equal(events.some((event) => event.kind === "error"), false);
  driver.dispose();
});

test("newline-delimited non-JSON stdout is ignored without aborting a healthy persistent turn", async () => {
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => events.push(event), onStderr: (text) => stderr.push(text) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  child.stdout.write("harmless banner\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");
  assert.equal(events.some((event) => event.kind === "error"), false);
  assert.ok(stderr.some((text) => /ignored non-JSON/.test(text)));

  const second = driver.prompt("two");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await second, "end_turn");
  driver.dispose();
});

test("persistent config changes restart and resume instead of mutating live argv", async () => {
  const children: any[] = [];
  const launches: any[] = [];
  const killed: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: (opts: any) => {
        launches.push(opts);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: (child: any) => killed.push(child),
    } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await first;
  driver.setConfig({ permissionMode: "plan" });
  const second = driver.prompt("two");
  await nextTask();
  assert.equal(launches.length, 1, "the replacement waits for confirmed old-process close");
  assert.equal(children[0].stdin.writableEnded, true);
  assert.equal(killed.length, 0, "the old transport receives a grace interval");
  children[0].emit("close", 0);
  await nextTask();
  assert.equal(launches.length, 2);
  assert.ok(launches[1].args.includes("--resume"));
  assert.ok(launches[1].args.includes("plan"));
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await second, "end_turn");
  driver.dispose();
});

for (const transition of ["guard invalidation", "manager circuit hold"] as const) {
  test(`persistent file-form ${transition} restarts even when settings path and permission mode stay the same`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-hook-fingerprint-"));
    const sessionId = "sess_persistent_hooks";
    const file = join(dir, `${sessionId}.settings.json`);
    const protections = [{ worktreePath: baseOpts.cwd, repoPath: "/repo" }];
    const launch = { command: "node", args: ["--policy-hook"] };
    writeClaudeSettingsSet(file, {
      sessionId, launch, cpHttpUrl: "http://127.0.0.1:4317", tokenFile: claudeHookTokenPath(file),
    }, {
      launch: { command: "node", args: ["--managed-worktree-guard"] },
      protectionsFile: claudeHookProtectionsPath(file), protections,
    });
    const children: any[] = [];
    const launches: any[] = [];
    const driver = new ClaudeCodeDriver({
      ...baseOpts,
      args: ["--settings", file],
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      config: { permissionMode: "plan" },
      managedWorktreeProtections: () => protections,
    }, noopCb, {
      spawn: (opts: any) => {
        launches.push(opts);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any);
    try {
      const first = driver.prompt("one");
      await nextTask();
      children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
      assert.equal(await first, "end_turn");
      assert.equal((driver as any).launchedManagedWorktreeGuardActive, true);
      if (transition === "guard invalidation") rmSync(claudeHookProtectionsPath(file));
      else writeHookCircuitState(claudeHookCircuitPath(file), { consecutiveFailures: 3, open: true, openedAt: Date.now() });

      const second = driver.prompt("two");
      await nextTask();
      assert.equal(children[0].stdin.writableEnded, true, "old snapshotted hooks must be retired");
      assert.equal(launches.length, 1, "the replacement waits for old-process close");
      children[0].emit("close", 0);
      await nextTask();
      assert.equal(launches.length, 2);
      assert.ok(launches[1].args.includes("--resume"));
      assert.equal(launches[0].args[launches[0].args.indexOf("--settings") + 1], file);
      assert.equal(launches[1].args[launches[1].args.indexOf("--settings") + 1], file);
      assert.ok(launches[0].args.includes("plan"));
      assert.ok(launches[1].args.includes("plan"));
      assert.equal((driver as any).launchedManagedWorktreeGuardActive, transition !== "guard invalidation");
      const settings = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(Boolean(settings.hooks.PostToolUse), transition === "guard invalidation");
      children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
      assert.equal(await second, "end_turn");
    } finally {
      driver.dispose({ forceImmediate: true });
      for (const child of children) child.emit("close", 0);
      removeClaudeHookFiles(sessionId, dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a config change with pending work delivers the prompt and defers the restart", async () => {
  const child = fakeProcess();
  const launches: any[] = [];
  const writes: string[] = [];
  const stderr: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onStderr: (text) => stderr.push(text) },
    { spawn: (options: any) => { launches.push(options); return child; }, kill: () => {} } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "watcher" }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  driver.setConfig({ permissionMode: "plan" });
  const second = driver.prompt("two must be delivered");
  await nextTask();
  assert.equal(launches.length, 1);
  assert.ok(writes.some((write) => write.includes("two must be delivered")));
  assert.ok(stderr.some((text) => /configuration change deferred/.test(text)));
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_notification", task_id: "watcher", status: "completed",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await second, "end_turn");
  driver.dispose();
});

test("a deferred permission-mode change leaves the running Orchestrator child's approvals alone", async () => {
  // The restart that would apply a new mode is deferred while background work runs, so the child
  // keeps the argv — and the approval semantics — it was launched with. Answering from the new
  // configuration would silently deny an escalation the running `auto` child still surfaces.
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      config: { permissionMode: "auto" },
      orchestrator: { strictProjectIsolation: false, issueNumbers: [1305] },
    },
    { ...noopCb, onEvent: (payload) => events.push(payload), onStderr: (text) => stderr.push(text) },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("start the campaign");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "watcher" }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  driver.setConfig({ permissionMode: "acceptEdits" });
  const second = driver.prompt("keep coordinating");
  await nextTask();
  assert.ok(stderr.some((text) => /configuration change deferred/.test(text)));
  child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "escalation-on-the-auto-child",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pnpm build" } },
  }) + "\n");
  await nextTask();
  assert.equal(events.at(-1)?.kind, "permission_request",
    "the still-running auto child keeps its escalation path");
  assert.equal(writes.some((write) => write.includes("escalation-on-the-auto-child")), false,
    "the runner does not answer for a supplement this child never carried");

  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_notification", task_id: "watcher", status: "completed",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await second, "end_turn");
  driver.dispose();
});

test("an idle terminal notification preserves launch metadata and requests one continuation", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  let acceptedPrompts = 0;
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      config: { permissionMode: "acceptEdits" },
    },
    {
      ...noopCb,
      onBackgroundWork: (update) => background.push(update),
      onPromptAccepted: () => { acceptedPrompts += 1; },
    },
    { spawn: () => child, kill: () => {}, now: () => 1234 } as any,
  );
  const turn = driver.prompt("launch an agent");
  await nextTask();
  assert.equal(acceptedPrompts, 1, "acceptance is emitted from the stdin write callback");
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "spawn", name: "Task", input: { run_in_background: true } }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "spawn",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  assert.deepEqual(background.at(-1)?.jobs, [{
    id: "task-1", toolUseId: "spawn", launchType: "agent", startedAt: 1234,
  }]);

  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_notification", task_id: "task-1", status: "completed",
  }) + "\n");
  await nextTask();
  assert.deepEqual(background.at(-1), {
    state: null,
    pendingTaskIds: [],
    terminalJobs: [{
      id: "task-1",
      toolUseId: "spawn",
      launchType: "agent",
      startedAt: 1234,
      status: "completed",
      terminalAt: 1234,
      continuationRequired: true,
    }],
  });
  driver.dispose();
});

test("a text-only wake-up after a task notification opens on its first turn-bearing frame", async () => {
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const lifecycle: Array<[string, string]> = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      capabilities: steeringCapabilities,
      config: { permissionMode: "acceptEdits" },
    },
    {
      ...noopCb,
      onEvent: (event) => events.push(event),
      onProviderInitiatedTurn: (state, turnId) => lifecycle.push([state, turnId]),
    },
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("launch background work");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_notification", task_id: "watcher", status: "completed",
  }) + "\n");
  await nextTask();
  assert.deepEqual(lifecycle, [], "a notification without reply frames must not strand an active turn");
  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "message_start", message: { id: "provider-text-turn" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Background summary" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "result", subtype: "success", usage: { input_tokens: 2, output_tokens: 3 },
  }) + "\n");
  await nextTask();

  assert.equal(events.some((event) => event.kind === "agent_message" && event.text === "Background summary"), true);
  assert.equal(events.some((event) => event.kind === "token_usage"), true);
  assert.equal(events.some((event) => event.kind === "agent_response_completed"), true);
  assert.equal(events.some((event) => event.kind === "error"), false);
  assert.deepEqual(lifecycle, [["started", "provider:2"], ["settled", "provider:2"]]);
  driver.dispose();
  child.emit("close", 0);
});

test("a stream event opens a tool-using provider-initiated turn without dropping early frames", async () => {
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const lifecycle: Array<[string, string]> = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      capabilities: steeringCapabilities,
      config: { permissionMode: "acceptEdits" },
    },
    {
      ...noopCb,
      onEvent: (event) => events.push(event),
      onStderr: (text) => stderr.push(text),
      onProviderInitiatedTurn: (state, turnId) => lifecycle.push([state, turnId]),
    },
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("launch background work");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "message_start", message: { id: "provider-turn" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Background reply" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: { id: "provider-turn", content: [{ type: "tool_use", id: "provider-tool", name: "Bash", input: { command: "pwd" } }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "provider-tool", content: "done" }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "result", subtype: "success", usage: { input_tokens: 2, output_tokens: 3 },
  }) + "\n");
  await nextTask();

  assert.equal(events.some((event) => event.kind === "agent_message" && event.text === "Background reply"), true);
  assert.equal(events.some((event) => event.kind === "tool_call" && event.toolCallId === "provider-tool"), true);
  assert.equal(events.some((event) => event.kind === "tool_call_update" && event.toolCallId === "provider-tool"), true);
  assert.equal(events.some((event) => event.kind === "token_usage"), true);
  assert.equal(events.some((event) => event.kind === "error"), false);
  assert.equal(stderr.some((text) => /outside an active Claude turn/.test(text)), false);
  assert.deepEqual(lifecycle, [["started", "provider:2"], ["settled", "provider:2"]]);
  driver.dispose();
  child.emit("close", 0);
});

test("a runner error survives a provider turn beginning in the same stdout chunk", async () => {
  const child = fakeProcess();
  const lifecycle: string[] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      capabilities: steeringCapabilities,
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onProviderInitiatedTurn: (state) => lifecycle.push(state) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("fail before background completion");
  await nextTask();
  child.stdout.write(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "Specific runner failure",
      usage: {},
    }) + "\n" + JSON.stringify({
      type: "user",
      session_id: (driver as any).sessionId,
      message: { role: "user", content: [{ type: "text", text: "<task-notification>done</task-notification>" }] },
    }) + "\n",
  );

  assert.equal(await turn, "refusal");
  assert.equal(driver.lastTurnError(), "Specific runner failure");
  assert.deepEqual(lifecycle, ["started"]);
  driver.dispose();
  child.emit("close", 0);
});

test("a trailing provider user frame cannot start a lifecycle after disposal", async () => {
  const child = fakeProcess();
  const lifecycle: string[] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      capabilities: steeringCapabilities,
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onProviderInitiatedTurn: (state) => lifecycle.push(state) },
    { spawn: () => child, kill: () => {}, trackKill: () => {} } as any,
  );
  const turn = driver.prompt("establish the transport");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  child.stdout.write(JSON.stringify({
    type: "user",
    session_id: (driver as any).sessionId,
    message: { role: "user", content: [{ type: "text", text: "trailing" }] },
  }));

  driver.dispose();
  child.emit("close", 0);
  await nextTask();
  assert.deepEqual(lifecycle, []);
});

test("a real prompt waits for an earlier provider-initiated turn and receives its own reply", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      capabilities: steeringCapabilities,
      config: { permissionMode: "acceptEdits" },
    },
    {
      ...noopCb,
      onEvent: (event) => events.push(event),
      onStderr: (text) => stderr.push(text),
    },
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("launch background work");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  child.stdout.write(JSON.stringify({
    type: "user",
    session_id: (driver as any).sessionId,
    message: { role: "user", content: [{ type: "text", text: "<task-notification>done</task-notification>" }] },
  }) + "\n");
  await nextTask();
  let realSettled = false;
  const real = driver.prompt("the real prompt").then((reason) => {
    realSettled = true;
    return reason;
  });
  await nextTask();
  assert.equal(writes.filter((write) => write.includes("\"type\":\"user\"")).length, 1);

  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "message_start", message: { id: "provider-turn" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Provider reply" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await nextTask();
  assert.equal(realSettled, false, "the provider result must not settle the queued real prompt");
  assert.equal(writes.filter((write) => write.includes("\"type\":\"user\"")).length, 2);
  assert.ok(writes.some((write) => write.includes("the real prompt")));

  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "message_start", message: { id: "real-turn" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Real reply" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await real, "end_turn");
  assert.deepEqual(
    events.filter((event) => event.kind === "agent_message").map((event) => event.text),
    ["Provider reply", "Real reply"],
  );
  assert.deepEqual(stderr, []);
  driver.dispose();
  child.emit("close", 0);
});

test("provider-initiated turns surface answerable approvals and structured questions", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      capabilities: { ...steeringCapabilities, permissionModes: ["default"] },
      config: { permissionMode: "default" },
    },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("launch background work");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  child.stdout.write(JSON.stringify({
    type: "user",
    session_id: (driver as any).sessionId,
    message: { role: "user", content: [{ type: "text", text: "<task-notification>done</task-notification>" }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "provider-approval",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "provider-question",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      input: { questions: [{ question: "Continue?", header: "Choice", options: [{ label: "Yes", description: "Continue." }], multiSelect: false }] },
    },
  }) + "\n");
  await nextTask();
  assert.ok(events.some((event) => event.kind === "permission_request" && event.requestId === "provider-approval"));
  assert.ok(events.some((event) => event.kind === "question_request" && event.requestId === "provider-question"));
  assert.equal(driver.resolvePermission("provider-approval", "allow"), true);
  assert.equal(driver.answerQuestion("provider-question", { "Continue?": "Yes" }), true);
  await nextTask();
  assert.ok(writes.some((write) => write.includes("provider-approval") && write.includes("control_response")));
  assert.ok(writes.some((write) => write.includes("provider-question") && write.includes("answers")));
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await nextTask();
  driver.dispose();
  child.emit("close", 0);
});

test("an unattributable persistent control frame emits one diagnostic without changing idle system handling", async () => {
  const child = fakeProcess();
  const events: SessionEventPayload[] = [];
  const stderr: string[] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      config: { permissionMode: "acceptEdits" },
    },
    {
      ...noopCb,
      onEvent: (event) => events.push(event),
      onStderr: (text) => stderr.push(text),
    },
    { spawn: () => child, kill: () => {} } as any,
  );
  const first = driver.prompt("establish transport");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  child.stdout.write(JSON.stringify({ type: "assistant", message: { content: [] } }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "control_request",
    request_id: "ownerless",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" } },
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "system", subtype: "status", status: "idle" }) + "\n");
  await nextTask();

  const errors = events.filter((event) => event.kind === "error");
  assert.equal(errors.length, 1);
  assert.ok(errors.every((event) => /outside an active Claude turn/.test(event.message)));
  assert.equal(driver.resolvePermission("ownerless", "allow"), false);
  assert.deepEqual(stderr, []);
  driver.dispose();
  child.emit("close", 0);
});

test("an idle persistent exit with pending work reaches the manager exit callback", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const exits: Array<number | null> = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      config: { permissionMode: "acceptEdits" },
    },
    {
      ...noopCb,
      onBackgroundWork: (update) => background.push(update),
      onExit: (code) => exits.push(code),
    },
    { spawn: () => child, kill: () => {}, now: () => 1234 } as any,
  );
  const turn = driver.prompt("launch an agent");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "spawn", name: "Task", input: { run_in_background: true } }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "spawn",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");

  child.emit("close", 0);
  await nextTask();
  assert.deepEqual(background.at(-1), {
    state: "orphaned",
    pendingTaskIds: ["task-1"],
    observedTaskIds: ["task-1"],
    oldestPendingAt: 1234,
    reason: "process_exit",
  });
  assert.deepEqual(exits, [0], "code-zero loss is still an unexpected exit while work is pending");
  driver.dispose();
});

test("a task finishing during an unrelated turn still requests its parent continuation", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const parent = driver.prompt("launch");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "spawn", name: "Task", input: {} }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_started", task_id: "task-a", tool_use_id: "spawn",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await parent;

  const unrelated = driver.prompt("unrelated user turn");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_notification", task_id: "task-a", status: "completed",
  }) + "\n");
  await nextTask();
  assert.equal(background.at(-1)?.terminalJobs?.[0]?.continuationRequired, true);
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await unrelated;
  driver.dispose();
});

test("idle eviction reaps the transport and the next turn transparently resumes", async () => {
  const children: any[] = [];
  const launches: any[] = [];
  const killed: any[] = [];
  let idleCallback: (() => void) | null = null;
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1", [CLAUDE_PERSISTENT_IDLE_MS]: "1000" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: (opts: any) => {
        launches.push(opts);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: (child: any) => killed.push(child),
      setTimer: (cb: () => void) => {
        idleCallback = cb;
        return { unref() {} } as any;
      },
      clearTimer: () => { idleCallback = null; },
    } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await first;
  assert.ok(idleCallback);
  const evict = idleCallback as () => void;
  evict();
  assert.equal(children[0].stdin.writableEnded, true);
  assert.equal(killed.length, 0);
  const second = driver.prompt("two");
  await nextTask();
  assert.equal(launches.length, 1, "an immediate prompt waits behind the retiring transport");
  const backstop = idleCallback as unknown as () => void;
  backstop();
  assert.equal(killed.length, 1);
  assert.equal(launches.length, 1, "sending the kill is not yet proof of process exit");
  const forceSettle = idleCallback as unknown as () => void;
  forceSettle();
  await nextTask();
  assert.equal(launches.length, 2, "a wedged relay cannot block the session beyond the kill safety cap");
  assert.ok(launches[1].args.includes("--resume"));
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await second;
  driver.dispose();
});

test("runtime WSL reconciliation keeps a process alive when its stream missed a task artifact", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  let idleCallback: (() => void) | null = null;
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      context: { kind: "wsl", distro: "Ubuntu" },
      env: { HOME: "/custom/home", TMPDIR: "/custom/tmp", [CLAUDE_PERSISTENT_IDLE_MS]: "30000" },
      isolation: {
        backend: "bwrap",
        command: "bwrap",
        args: [],
        network: "inherit",
        writableBinds: [{ source: "/runner/provider-state/projects", target: "/custom/home/.claude/projects" }],
      },
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      spawn: () => child,
      kill: (process: any) => killed.push(process),
      inspectBackgroundWork: async (context: unknown, _cwd: string, _sessionId: string, _ids: unknown, options: any) => {
        assert.deepEqual(context, { kind: "wsl", distro: "Ubuntu" });
        assert.equal(options.env.HOME, "/custom/home");
        assert.equal(options.env.TMPDIR, "/custom/tmp");
        assert.equal(options.projectsRoot, "/runner/provider-state/projects");
        return {
          incompleteArtifacts: [{ id: "missed-wsl-task", outputFile: "/custom/tmp/task.output" }],
          terminalTaskIds: new Set<string>(),
        };
      },
      setTimer: (callback: () => void, delay: number) => {
        if (delay === 30_000) idleCallback = callback;
        return { unref() {} } as any;
      },
      clearTimer: () => {},
    } as any,
  );
  const turn = driver.prompt("quiet turn");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  (idleCallback as unknown as () => void)();
  await nextTask();
  assert.equal(killed.length, 0);
  assert.deepEqual(background.at(-1)?.pendingTaskIds, ["missed-wsl-task"]);
  assert.deepEqual(background.at(-1)?.observedTaskIds, [], "disk artifacts are not live stream evidence");
  driver.dispose();
});

test("one-shot task completion never arms persistent idle eviction during the live turn", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  const activeTimers = new Set<object>();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "0", [CLAUDE_PERSISTENT_IDLE_MS]: "30000" },
      config: { permissionMode: "default" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      spawn: () => child,
      kill: (process: any) => killed.push(process),
      setTimer: (callback: () => void) => {
        const timer = { callback, unref() {} };
        activeTimers.add(timer);
        return timer as any;
      },
      clearTimer: (timer: object) => activeTimers.delete(timer),
    } as any,
  );
  const turn = driver.prompt("long one-shot turn");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "task", name: "Task", input: {} }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "task", content: "done" }] },
  }) + "\n");
  await nextTask();
  assert.equal(activeTimers.size, 0);
  assert.deepEqual(killed, []);
  assert.equal(child.stdin.writableEnded, false);
  assert.equal(
    background.flatMap((update) => update.terminalJobs ?? []).at(-1)?.continuationRequired,
    false,
    "a Task completed inside a one-shot turn must not trigger a second provider turn",
  );
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  child.emit("close", 0);
  assert.equal(await turn, "end_turn");
  driver.dispose();
});

test("one-shot recovery publishes its reconciled orphan set after settling unseen seeds", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "0" },
      initialBackgroundTaskIds: ["unseen-seed", "live-seed"],
      config: { permissionMode: "default" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("recover once");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "system",
    subtype: "task_progress",
    task_id: "live-seed",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  child.emit("close", 0);
  assert.equal(await turn, "end_turn");
  assert.deepEqual(background.at(-1), {
    state: "orphaned",
    pendingTaskIds: ["live-seed"],
    observedTaskIds: ["live-seed"],
    oldestPendingAt: background.at(-1)?.oldestPendingAt,
    reason: "process_exit",
  });
  driver.dispose();
});

test("task lifecycle keeps a six-hour-silent session alive until out-of-turn completion arrives", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  let now = 1_000;
  let idleCallback: (() => void) | null = null;
  let pendingCallback: (() => void) | null = null;
  let graceCallback: (() => void) | null = null;
  let pendingDelay = 0;
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_IDLE_MS]: "30000" },
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      spawn: () => child,
      kill: (process: any) => killed.push(process),
      now: () => now,
      setTimer: (callback: () => void, delay: number) => {
        if (delay === 30_000) idleCallback = callback;
        else if (delay === 5_000) graceCallback = callback;
        else {
          pendingCallback = callback;
          pendingDelay = delay;
        }
        return { unref() {} } as any;
      },
      clearTimer: () => {},
    } as any,
  );

  const turn = driver.prompt("delegate");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "system",
    subtype: "task_started",
    task_id: "task-1",
    tool_use_id: "tool-1",
    description: "long task",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  assert.equal(idleCallback, null, "pending work must not arm idle eviction");
  assert.ok(pendingCallback, "the leak backstop remains armed");
  assert.equal(pendingDelay, 7 * 24 * 60 * 60_000);
  now += 6 * 60 * 60_000;
  assert.equal(killed.length, 0, "six hours of stream silence is not quiescence");
  assert.equal(background.at(-1)?.state, "running");
  assert.deepEqual(background.at(-1)?.pendingTaskIds, ["task-1"]);
  assert.deepEqual(background.at(-1)?.observedTaskIds, ["task-1"]);
  assert.deepEqual(background.at(-1)?.jobs?.map((job) => job.id), ["task-1"]);

  child.stdout.write(JSON.stringify({
    type: "system",
    subtype: "task_notification",
    task_id: "task-1",
    tool_use_id: "tool-1",
    status: "stopped",
  }) + "\n");
  await nextTask();
  assert.equal(background.at(-1)?.state, "running", "stopped work remains recoverable");

  child.stdout.write(JSON.stringify({
    type: "system",
    subtype: "task_notification",
    task_id: "task-1",
    tool_use_id: "tool-1",
    status: "completed",
    output_file: "task-1.output",
  }) + "\n");
  await nextTask();
  assert.equal(background.at(-1)?.state, null);
  assert.deepEqual(background.at(-1)?.pendingTaskIds, []);
  assert.equal(background.at(-1)?.terminalJobs?.[0]?.continuationRequired, true);
  assert.ok(idleCallback, "quiescence after completion re-arms idle eviction");
  (idleCallback as unknown as () => void)();
  assert.equal(killed.length, 0);
  (graceCallback as unknown as () => void)();
  assert.deepEqual(killed, [child]);
  driver.dispose();
});

test("Agent, background shell, Monitor, and Workflow launches all participate in quiescence", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("watch everything");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "agent", name: "Agent", input: {} },
        { type: "tool_use", id: "shell", name: "Bash", input: { run_in_background: true } },
        { type: "tool_use", id: "monitor", name: "Monitor", input: {} },
        { type: "tool_use", id: "workflow", name: "Workflow", input: {} },
        { type: "tool_use", id: "foreground", name: "Task", input: { run_in_background: false } },
      ],
    },
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  assert.deepEqual(background.at(-1)?.pendingTaskIds, [
    "tool:agent",
    "tool:monitor",
    "tool:shell",
    "tool:workflow",
  ]);

  child.stdout.write(JSON.stringify({
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "agent", content: "ordinary foreground agent result" },
        { type: "tool_result", tool_use_id: "shell", content: "background process launched" },
      ],
    },
  }) + "\n");
  await nextTask();
  assert.deepEqual(
    background.at(-1)?.pendingTaskIds,
    ["tool:monitor", "tool:workflow"],
    "a plain launch result releases a provisional shell hold without positive task lifecycle evidence",
  );

  child.stdout.write(JSON.stringify({
    type: "user",
    message: {
      content: ["shell", "monitor", "workflow"].map((tool_use_id) => ({
        type: "tool_result",
        tool_use_id,
        content: JSON.stringify({ status: "completed" }),
      })),
    },
  }) + "\n");
  await nextTask();
  assert.equal(background.at(-1)?.state, null);
  assert.deepEqual(background.at(-1)?.pendingTaskIds, []);
  assert.ok(background.at(-1)?.terminalJobs?.every((job) => job.continuationRequired));
  driver.dispose();
});

test("provider lifecycle evidence promotes a provisional background shell until notification", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("watch shell");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "shell", name: "Bash", input: { run_in_background: true } }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_started", task_id: "shell-task", tool_use_id: "shell",
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "shell", content: "Command running" }] },
  }) + "\n");
  await nextTask();
  assert.deepEqual(background.at(-1)?.pendingTaskIds, ["shell-task"]);
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_notification", task_id: "shell-task", status: "completed",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  assert.equal(background.at(-1)?.state, null);
  assert.deepEqual(background.at(-1)?.pendingTaskIds, []);
  assert.equal(background.at(-1)?.terminalJobs?.[0]?.launchType, "shell");
  driver.dispose();
});

test("foreground Task results ignore nested status prose and complete normally", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("delegate");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "task-tool", name: "Task", input: {} }] },
  }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "user",
    message: { content: [{
      type: "tool_result",
      tool_use_id: "task-tool",
      content: JSON.stringify({ summary: "background API payload", detail: { status: "pending" } }),
    }] },
  }) + "\n");
  await nextTask();
  assert.equal(background.at(-1)?.state, null);
  assert.deepEqual(background.at(-1)?.pendingTaskIds, []);
  assert.equal(background.at(-1)?.terminalJobs?.[0]?.launchType, "agent");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  driver.dispose();
});

test("task progress without tool_use_id preserves the original completion correlation", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("delegate");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tool-1",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_progress", task_id: "task-1" }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "user",
    message: { content: [{
      type: "tool_result", tool_use_id: "tool-1", content: JSON.stringify({ status: "completed" }),
    }] },
  }) + "\n");
  await nextTask();
  assert.equal(background.at(-1)?.state, null);
  assert.deepEqual(background.at(-1)?.pendingTaskIds, []);
  assert.equal(background.at(-1)?.terminalJobs?.[0]?.toolUseId, "tool-1");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  driver.dispose();
});

test("the one-shot circuit breaker orphans pending work when its process exits", async () => {
  const child = fakeProcess();
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: "0" },
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("delegate once");
  await nextTask();
  child.stdout.write(JSON.stringify({
    type: "system",
    subtype: "task_started",
    task_id: "one-shot-task",
  }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  child.emit("close", 0);
  assert.equal(await turn, "end_turn");
  assert.deepEqual(background.at(-1)?.pendingTaskIds, ["one-shot-task"]);
  assert.equal(background.at(-1)?.state, "orphaned");
  driver.dispose();
});

test("one-shot cancellation marks pending work orphaned before killing the process", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "0" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    { spawn: () => child, kill: (process: any) => killed.push(process) } as any,
  );
  void driver.prompt("delegate once");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "cancelled-task" }) + "\n");
  await nextTask();
  driver.cancel();
  assert.equal(background.at(-1)?.state, "orphaned");
  assert.deepEqual(background.at(-1)?.pendingTaskIds, ["cancelled-task"]);
  assert.deepEqual(killed, [child]);
  child.emit("close", null);
  driver.dispose();
});

test("pending ceiling writes an orphan marker before gracefully reaping the Claude process", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  let pendingCallback: (() => void) | null = null;
  let graceCallback: (() => void) | null = null;
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_IDLE_MS]: "30000", [CLAUDE_PENDING_MAX_MS]: "30000" },
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      spawn: () => child,
      kill: (process: any) => killed.push(process),
      setTimer: (callback: () => void, delay: number) => {
        if (delay === 5_000) graceCallback = callback;
        else pendingCallback = callback;
        return { unref() {} } as any;
      },
      clearTimer: () => {},
    } as any,
  );
  const turn = driver.prompt("delegate");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "task-2" }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  (pendingCallback as unknown as () => void)();
  assert.equal(background.at(-1)?.state, "orphaned");
  assert.equal(background.at(-1)?.reason, "ceiling");
  assert.deepEqual(background.at(-1)?.pendingTaskIds, ["task-2"]);
  assert.equal(child.stdin.writableEnded, true, "EOF is sent before the kill-tree backstop");
  assert.deepEqual(killed, [], "the process receives a real grace interval");
  (graceCallback as unknown as () => void)();
  assert.deepEqual(killed, [child]);
  driver.dispose();
});

test("ending background work retires the process and reports each unfinished job killed, never orphaned (#1778)", async () => {
  const first = fakeProcess();
  const second = fakeProcess();
  const spawned = [first, second];
  const killed: any[] = [];
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      spawn: () => spawned.shift()!,
      kill: (process: any) => killed.push(process),
      setTimer: () => ({ unref() {} }) as any,
      clearTimer: () => {},
    } as any,
  );
  assert.deepEqual(await driver.endBackgroundWork(), { status: "none" }, "nothing to end before any work");
  assert.equal(driver.providerProcessLive(), false, "no process before the first turn (#3542)");
  const turn = driver.prompt("watch CI");
  await nextTask();
  assert.equal(driver.providerProcessLive(), true);
  first.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "monitor-9" }) + "\n");
  await nextTask();
  assert.deepEqual(await driver.endBackgroundWork(), { status: "refused", reason: "turn_active" },
    "a live turn may be the one consuming the work");
  first.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  assert.equal(background.at(-1)?.state, "running");

  assert.equal(driver.providerProcessLive(), true, "the idle process takes the next prompt without a launch");
  const ending = driver.endBackgroundWork();
  await nextTask();
  assert.equal(first.stdin.writableEnded, true, "the owning process is retired");
  assert.equal(driver.providerProcessLive(), false, "a retiring process takes no further prompt");
  first.emit("close", 0);
  const result = await ending;
  assert.equal(result.status, "ended");
  // The next turn launches a process (#3542), so a pending retirement rebind may run first.
  assert.equal(driver.providerProcessLive(), false);
  const jobs = result.status === "ended" ? result.jobs : [];
  assert.deepEqual(jobs.map((job) => ({
    id: job.id, status: job.status, continuationRequired: job.continuationRequired, endedByRunner: job.endedByRunner,
  })), [{ id: "monitor-9", status: "killed", continuationRequired: false, endedByRunner: true }]);
  assert.equal(background.some((update) => update.state === "orphaned"), false,
    "ended work is never handed to orphan recovery");
  assert.deepEqual(background.at(-1), { state: null, pendingTaskIds: [], terminalJobs: jobs });
  assert.deepEqual(await driver.endBackgroundWork(), { status: "none" });

  // The conversation continues in a fresh process with no pending work.
  const next = driver.prompt("next");
  await nextTask();
  second.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await next, "end_turn");
  driver.dispose();
});

test("a WSL receipt read in flight while the work is ended cannot revive the ended job (#1778)", async () => {
  // Every step is gated on an explicit signal rather than a count of event-loop turns, and the
  // clock is fixed, so CI load cannot reorder the read, the retirement, or the ceiling's deadline.
  let retirementStarted!: () => void;
  const retiring = new Promise<void>((resolve) => { retirementStarted = resolve; });
  const stdin = new PassThrough();
  const endStdin = stdin.end.bind(stdin);
  stdin.end = ((...args: any[]) => {
    retirementStarted();
    return endStdin(...args);
  }) as typeof stdin.end;
  const child = fakeProcess(stdin);
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const liveTimers = new Set<{ callback: () => void; delay: number }>();
  let resolveCeilingRead!: (value: any) => void;
  let reads = 0;
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      context: { kind: "wsl", distro: "Ubuntu" },
      env: { [CLAUDE_PENDING_MAX_MS]: "30000" },
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      spawn: () => child,
      kill: () => {},
      now: () => 1_000,
      setTimer: (callback: () => void, delay: number) => {
        const timer = { callback, delay, unref() {} };
        liveTimers.add(timer);
        return timer as any;
      },
      clearTimer: (timer: any) => { liveTimers.delete(timer); },
      inspectBackgroundWork: () => {
        reads += 1;
        // The pending ceiling's read is slow; the one endBackgroundWork makes finds nothing new.
        if (reads === 1) return new Promise((resolve) => { resolveCeilingRead = resolve; });
        return Promise.resolve({ incompleteArtifacts: [], terminalTaskIds: new Set<string>() });
      },
    } as any,
  );
  // Each receipt read's full application, so the test can wait for the ceiling's to land.
  const reconciles: Promise<void>[] = [];
  const reconcile = (driver as any).reconcilePendingTaskFilesInContext.bind(driver);
  (driver as any).reconcilePendingTaskFilesInContext = (...args: unknown[]) => {
    const applied = reconcile(...args);
    reconciles.push(applied);
    return applied;
  };
  const turn = driver.prompt("watch CI");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "monitor-9" }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  const [ceiling, ...otherTimers] = liveTimers;
  assert.equal(otherTimers.length, 0, "only the pending ceiling is armed between turns");
  assert.equal(ceiling?.delay, 30_000);
  liveTimers.delete(ceiling!);
  ceiling!.callback();
  assert.equal(reads, 1, "the ceiling's receipt read is in flight");

  const ending = driver.endBackgroundWork();
  await retiring;
  assert.equal(reads, 2, "ending read its own receipts before retiring the process");
  assert.equal(background.at(-1)?.state, "running", "the ended job is not reported until the process closes");
  // The slow read returns the monitor's markerless task file while the process retires.
  resolveCeilingRead({
    incompleteArtifacts: [{ id: "monitor-9", outputFile: "/tmp/monitor-9.output" }],
    terminalTaskIds: new Set<string>(),
  });
  await reconciles[0];
  assert.equal((driver as any).pendingBackgroundTasks.has("monitor-9"), false,
    "the late receipt does not restore the job being ended");
  assert.equal(liveTimers.size, 1, "the late receipt re-arms no pending ceiling; only the retirement grace timer remains");
  child.emit("close", 0);
  const result = await ending;
  assert.equal(result.status, "ended");
  assert.equal(background.at(-1)?.state, null, "the last report leaves nothing running");
  assert.deepEqual(background.at(-1)?.pendingTaskIds, []);
  assert.deepEqual(background.at(-1)?.terminalJobs?.map((job) => [job.id, job.status]), [["monitor-9", "killed"]]);

  // Any later receipt read still finds the markerless file; the ended job stays ended.
  (driver as any).applyBackgroundInspection({
    incompleteArtifacts: [{ id: "monitor-9", outputFile: "/tmp/monitor-9.output" }],
    terminalTaskIds: new Set<string>(),
  });
  assert.deepEqual(await driver.endBackgroundWork(), { status: "none" });
  assert.equal(background.at(-1)?.state, null);
  driver.dispose();
});

test("a task first recorded while ending retires the process is reported killed, never orphaned (#1833)", async () => {
  // Same explicit signals and fixed clock as the in-flight test above, but the late receipt names a
  // sibling task this driver has never seen, so only the backstop after retirement can claim it.
  let retirementStarted!: () => void;
  const retiring = new Promise<void>((resolve) => { retirementStarted = resolve; });
  const stdin = new PassThrough();
  const endStdin = stdin.end.bind(stdin);
  stdin.end = ((...args: any[]) => {
    retirementStarted();
    return endStdin(...args);
  }) as typeof stdin.end;
  const child = fakeProcess(stdin);
  const background: Parameters<NonNullable<DriverCallbacks["onBackgroundWork"]>>[0][] = [];
  const liveTimers = new Set<{ callback: () => void; delay: number }>();
  let now = 1_000;
  let resolveCeilingRead!: (value: any) => void;
  let reads = 0;
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      context: { kind: "wsl", distro: "Ubuntu" },
      env: { [CLAUDE_PENDING_MAX_MS]: "30000" },
      config: { permissionMode: "acceptEdits" },
    },
    { ...noopCb, onBackgroundWork: (update) => background.push(update) },
    {
      spawn: () => child,
      kill: () => {},
      now: () => now,
      setTimer: (callback: () => void, delay: number) => {
        const timer = { callback, delay, unref() {} };
        liveTimers.add(timer);
        return timer as any;
      },
      clearTimer: (timer: any) => { liveTimers.delete(timer); },
      inspectBackgroundWork: () => {
        reads += 1;
        if (reads === 1) return new Promise((resolve) => { resolveCeilingRead = resolve; });
        return Promise.resolve({ incompleteArtifacts: [], terminalTaskIds: new Set<string>() });
      },
    } as any,
  );
  const reconciles: Promise<void>[] = [];
  const reconcile = (driver as any).reconcilePendingTaskFilesInContext.bind(driver);
  (driver as any).reconcilePendingTaskFilesInContext = (...args: unknown[]) => {
    const applied = reconcile(...args);
    reconciles.push(applied);
    return applied;
  };
  const turn = driver.prompt("watch CI");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "monitor-9" }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  const [ceiling, ...otherTimers] = liveTimers;
  assert.equal(otherTimers.length, 0, "only the pending ceiling is armed between turns");
  liveTimers.delete(ceiling!);
  ceiling!.callback();
  assert.equal(reads, 1, "the ceiling's receipt read is in flight");

  const ending = driver.endBackgroundWork();
  await retiring;
  assert.equal(reads, 2, "ending read its own receipts before retiring the process");
  // The slow read lands mid-retirement with a markerless sibling the process started unseen.
  resolveCeilingRead({
    incompleteArtifacts: [
      { id: "monitor-9", outputFile: "/tmp/monitor-9.output" },
      { id: "monitor-10", outputFile: "/tmp/monitor-10.output" },
    ],
    terminalTaskIds: new Set<string>(),
  });
  await reconciles[0];
  assert.deepEqual([...(driver as any).pendingBackgroundTasks.keys()], ["monitor-10"],
    "the sibling is recorded while the process is still retiring");
  child.emit("close", 0);
  const result = await ending;
  assert.equal(result.status, "ended");
  const jobs = result.status === "ended" ? result.jobs : [];
  assert.deepEqual(jobs.map((job) => ({
    id: job.id, status: job.status, continuationRequired: job.continuationRequired, endedByRunner: job.endedByRunner,
  })), [
    { id: "monitor-9", status: "killed", continuationRequired: false, endedByRunner: true },
    { id: "monitor-10", status: "killed", continuationRequired: false, endedByRunner: true },
  ], "the sibling belonged to the retired process and ended with it");
  assert.deepEqual(background.at(-1), { state: null, pendingTaskIds: [], terminalJobs: jobs });

  // Past the pending ceiling, whatever timers remain find nothing left to hand to orphan recovery.
  now += 60_000;
  for (const timer of [...liveTimers]) {
    liveTimers.delete(timer);
    timer.callback();
  }
  await Promise.all(reconciles);
  assert.equal(background.some((update) => update.state === "orphaned"), false,
    "work ended on purpose is never handed to orphan recovery");
  assert.equal(background.at(-1)?.state, null);
  assert.deepEqual(await driver.endBackgroundWork(), { status: "none" });
  driver.dispose();
});

test("ending background work leaves a one-shot process's work to orphan recovery (#1778)", async () => {
  const child = fakeProcess();
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "0" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    { spawn: () => child, kill: () => {} } as any,
  );
  const turn = driver.prompt("delegate once");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "task_started", task_id: "one-shot-task" }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  child.emit("close", 0);
  await turn;
  assert.deepEqual(await driver.endBackgroundWork(), { status: "refused", reason: "no_live_process" });
  driver.dispose();
});

test("a live hold sentinel delays quiescent eviction only until its required TTL expires", async () => {
  const child = fakeProcess();
  const killed: any[] = [];
  let now = 1_000;
  const expiresAt = 2_000;
  const callbacks: Array<() => void> = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_IDLE_MS]: "30000" },
      sessionStateDir: "C:\\runner\\session",
      config: { permissionMode: "acceptEdits" },
    },
    noopCb,
    {
      spawn: () => child,
      kill: (process: any) => killed.push(process),
      now: () => now,
      readFile: () => JSON.stringify({ expiresAt }),
      setTimer: (callback: () => void) => {
        callbacks.push(callback);
        return { unref() {} } as any;
      },
      clearTimer: () => {},
    } as any,
  );
  const turn = driver.prompt("done soon");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  callbacks.shift()!();
  assert.equal(killed.length, 0);
  now = 2_001;
  callbacks.shift()!();
  assert.equal(killed.length, 0);
  callbacks.shift()!();
  assert.deepEqual(killed, [child]);
  driver.dispose();
});

test("an agent-authored hold cannot outlive the configured pending-work ceiling", async () => {
  const child = fakeProcess();
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      env: {
        [CLAUDE_PERSISTENT_IDLE_MS]: "30000",
        [CLAUDE_PENDING_MAX_MS]: "1000",
      },
      sessionStateDir: "C:\\runner\\session",
      config: { permissionMode: "acceptEdits" },
    },
    noopCb,
    {
      spawn: () => child,
      kill: () => {},
      now: () => 1_000,
      readFile: () => JSON.stringify({ expiresAt: 99_999_999_999_999 }),
      setTimer: (callback: () => void, delay: number) => {
        timers.push({ callback, delay });
        return { unref() {} } as any;
      },
      clearTimer: () => {},
    } as any,
  );
  const turn = driver.prompt("done soon");
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await turn;
  assert.equal(timers[0]?.delay, 30_000);
  timers[0]?.callback();
  assert.equal(timers[1]?.delay, 1_000);
  child.emit("close", 0);
  driver.dispose();
});

test("an unsolicited idle process exit is transparently resumed by the next prompt", async () => {
  const children: any[] = [];
  const launches: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: (opts: any) => {
        launches.push(opts);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  await first;
  children[0].emit("close", 0);
  const second = driver.prompt("two");
  await nextTask();
  assert.equal(children.length, 2);
  assert.ok(launches[1].args.includes("--resume"));
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await second, "end_turn");
  driver.dispose();
});

test("an acknowledged prompt is never resent after transport termination", async () => {
  const children: any[] = [];
  const launches: any[] = [];
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    {
      spawn: (opts: any) => {
        launches.push(opts);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any,
  );
  const turn = driver.prompt("do not duplicate");
  await nextTask(); // PassThrough acknowledged the write.
  children[0].stdout.write(JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: (driver as any).sessionId,
  }) + "\n");
  await nextTask();
  children[0].emit("close", 7);
  assert.equal(await turn, "refusal");
  await nextTask();
  assert.equal(children.length, 1, "no automatic resend/spawn after an acknowledged prompt");
  assert.ok(events.some((event) => event.kind === "error" && /not replayed/.test(event.message)));

  const recovered = driver.prompt("a distinct follow-up");
  await nextTask();
  assert.equal(children.length, 2);
  assert.ok(launches[1].args.includes("--input-format"), "first distinct follow-up retries persistent mode");
  assert.ok(launches[1].args.includes("--resume"));
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await recovered, "end_turn");

  const secondFailure = driver.prompt("another distinct prompt");
  await nextTask();
  children[1].emit("close", 8);
  assert.equal(await secondFailure, "refusal");
  assert.ok(events.some((event) => event.kind === "error" && /disabled/.test(event.message)));

  const fallback = driver.prompt("one-shot fallback");
  await nextTask();
  assert.equal(children.length, 3);
  assert.equal(launches[2].args.includes("--input-format"), false, "circuit-open session uses one-shot fallback");
  children[2].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  children[2].emit("close", 0);
  assert.equal(await fallback, "end_turn");
  driver.dispose();
});

test("an acknowledged first-turn exit before init retains session-id for the recovery prompt", async () => {
  const children: any[] = [];
  const launches: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: (opts: any) => {
        launches.push(opts);
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any,
  );
  const first = driver.prompt("first");
  await nextTask(); // stdin write acknowledged, but no system/init was observed
  children[0].emit("close", 1);
  assert.equal(await first, "refusal");

  const recovery = driver.prompt("distinct recovery prompt");
  await nextTask();
  assert.ok(launches[1].args.includes("--session-id"));
  assert.equal(launches[1].args.includes("--resume"), false);
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await recovery, "end_turn");
  driver.dispose();
});

test("a pre-acknowledgement transport failure retries exactly once", async () => {
  const children: any[] = [];
  let firstWriteCallback: ((error?: Error | null) => void) | null = null;
  const blockedStdin = new Writable({
    write(_chunk, _encoding, callback) {
      firstWriteCallback = callback;
    },
  });
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => {
        const child = fakeProcess(children.length === 0 ? blockedStdin : new PassThrough());
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any,
  );
  const turn = driver.prompt("safe retry");
  assert.ok(firstWriteCallback, "first write remains unacknowledged");
  children[0].emit("close", 1);
  await nextTask();
  assert.equal(children.length, 2);
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
  assert.equal(children.length, 2, "the retry budget is one");
  driver.dispose();
});

test("an async persistent spawn error settles the turn without waiting for an exit event", async () => {
  const children: any[] = [];
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    {
      spawn: () => {
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: () => {},
    } as any,
  );
  const failed = driver.prompt("first");
  await nextTask(); // acknowledge stdin so the failure must not replay this prompt
  children[0].emit("error", new Error("spawn claude ENOENT")); // deliberately no exit event
  assert.equal(await failed, "refusal");
  assert.ok(events.some((event) => event.kind === "error" && /not replayed/.test(event.message)));

  const recovered = driver.prompt("distinct follow-up");
  await nextTask();
  assert.equal(children.length, 2);
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await recovered, "end_turn");
  driver.dispose();
});

test("cancel settles only the active persistent turn and kills its process immediately", async () => {
  const children: any[] = [];
  const killed: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => {
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: (child: any) => killed.push(child),
    } as any,
  );
  const turn = driver.prompt("cancel me");
  await nextTask();
  driver.cancel();
  assert.equal(await turn, "cancelled");
  assert.equal(children[0].stdin.writableEnded, true);
  assert.deepEqual(killed, [children[0]]);
  children[0].emit("close", 0);

  const next = driver.prompt("still usable");
  await nextTask();
  assert.equal(children.length, 2);
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await next, "end_turn");
  driver.dispose();
});

test("cancel fences an idle persistent child before an immediate new prompt", async () => {
  const children: any[] = [];
  const killed: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } },
    noopCb,
    {
      spawn: () => {
        const child = fakeProcess();
        children.push(child);
        return child;
      },
      kill: (child: any) => killed.push(child),
    } as any,
  );
  const first = driver.prompt("one");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await first, "end_turn");

  driver.cancel(); // idle-but-alive transport
  assert.equal(children[0].stdin.writableEnded, true);
  assert.deepEqual(killed, [children[0]]);
  const second = driver.prompt("two"); // must not reuse the dying child
  await nextTask();
  assert.equal(children.length, 1, "cancelled transport must exit before replacement");
  children[0].emit("close", 1); // stale provider handlers are generation-fenced
  await nextTask();
  assert.equal(children.length, 2);
  children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await second, "end_turn");
  driver.dispose();
});

test("one-shot fixed-rule mode delivers multiline prompts through stdin, never argv", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  let acceptedPrompts = 0;
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const launches: any[] = [];
  const driver = new ClaudeCodeDriver(
    { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: "0" }, config: { permissionMode: "acceptEdits" } },
    { ...noopCb, onPromptAccepted: () => { acceptedPrompts += 1; } },
    { spawn: (opts: any) => { launches.push(opts); return child; }, kill: () => {} } as any,
  );
  const prompt = "first line\r\nsecond line with %USERPROFILE% & more";

  const turn = driver.prompt(prompt);
  await nextTask();

  assert.equal(launches.length, 1);
  assert.equal(launches[0].args.includes(prompt), false, "user content must not reach cmd.exe argv");
  assert.equal(writes.join(""), prompt);
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(acceptedPrompts, 1, "one-shot acceptance is emitted from the stdin end callback");

  let settled = false;
  void turn.then(() => { settled = true; }, () => { settled = true; });
  child.emit("exit", 0);
  await nextTask();
  assert.equal(settled, false, "process exit must not settle before final one-shot stdout");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  child.emit("close", 0);
  assert.equal(await turn, "end_turn");
  driver.dispose();
});

for (const persistent of [false, true]) {
  test(`missing required manager hook refuses a ${persistent ? "persistent" : "one-shot"} spawn`, async () => {
    let spawns = 0;
    const events: SessionEventPayload[] = [];
    const driver = new ClaudeCodeDriver({
      ...baseOpts,
      env: { [CLAUDE_PERSISTENT_FLAG]: persistent ? "1" : "0" },
      config: { permissionMode: "acceptEdits" },
      prepareClaudeHooks: () => ({ args: [], managerRequired: true }),
    }, { ...noopCb, onEvent: (event) => events.push(event) }, {
      spawn: () => { spawns++; return fakeProcess(); },
    });
    try {
      assert.equal(await driver.prompt("must refuse"), "refusal");
      assert.equal(spawns, 0);
      assert.ok(events.some((event) => event.kind === "error" &&
        event.message.includes("required manager policy hook is unavailable")));
      assert.match(driver.lastTurnError()!, /required manager policy hook is unavailable/u);
    } finally {
      driver.dispose();
    }
  });
}

for (const persistent of [false, true]) {
  test(`refreshed hook arguments remain observable at ${persistent ? "persistent" : "one-shot"} completion`, async () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-claude-hook-observe-"));
    const children: any[] = [];
    const events: SessionEventPayload[] = [];
    let preparations = 0;
    const settings = join(root, "sess.settings.json");
    writeClaudeSettingsSet(settings, {
      sessionId: "sess", launch: { command: "runner", args: ["--policy-hook"] },
      cpHttpUrl: "http://127.0.0.1:4317", tokenFile: claudeHookTokenPath(settings),
    }, null);
    const driver = new ClaudeCodeDriver({
      ...baseOpts, args: [],
      env: { [CLAUDE_PERSISTENT_FLAG]: persistent ? "1" : "0" },
      config: { permissionMode: "acceptEdits" },
      prepareClaudeHooks: () => {
        preparations++;
        return { args: ["--settings", settings], managerRequired: true };
      },
    }, { ...noopCb, onEvent: (event) => events.push(event) }, {
      spawn: () => { const child = fakeProcess(); children.push(child); return child; },
      kill: () => {},
    } as any);
    try {
      const turn = driver.prompt("observe refreshed hooks");
      await nextTask();
      const openedAt = Date.now();
      writeHookCircuitState(claudeHookCircuitPath(settings), { consecutiveFailures: 3, open: true, openedAt });
      children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
      if (!persistent) children[0].emit("close", 0);
      assert.equal(await turn, "end_turn");
      assert.equal(preparations, 1, "completion observes without re-provisioning");
      assert.deepEqual(events.filter((event) => event.kind === "policy_transport"), [
        { kind: "policy_transport", state: "open", openedAt },
      ]);
    } finally {
      driver.dispose({ forceImmediate: true });
      for (const child of children) child.emit("close", 0);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("one-shot first/resume turns heal managed hook settings and circuit-open persistent turns restart hook-less", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-claude-hook-driver-"));
  try {
    const settings = join(root, "sess.settings.json");
    writeClaudeSettingsSet(settings, {
      sessionId: "sess",
      launch: { command: "runner", args: ["--policy-hook"] },
      cpHttpUrl: "http://127.0.0.1:4317",
      tokenFile: claudeHookTokenPath(settings),
    }, null);
    const base = {
      ...baseOpts,
      args: ["--settings", settings],
      config: { permissionMode: "acceptEdits" },
    };
    const oneShotChildren: any[] = [];
    const oneShotLaunches: any[] = [];
    const oneShot = new ClaudeCodeDriver(base, noopCb, {
      spawn: (options: any) => {
        oneShotLaunches.push(options);
        const child = fakeProcess();
        oneShotChildren.push(child);
        return child;
      },
      kill: () => {},
    } as any);
    const first = oneShot.prompt("first");
    await nextTask();
    assert.ok(oneShotLaunches[0].args.includes(settings));
    oneShotChildren[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    oneShotChildren[0].emit("close", 0);
    await first;
    rmSync(settings);
    const resumed = oneShot.prompt("resumed");
    await nextTask();
    assert.ok(oneShotLaunches[1].args.includes("--resume"));
    assert.ok(oneShotLaunches[1].args.includes(settings));
    oneShotChildren[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    oneShotChildren[1].emit("close", 0);
    await resumed;
    oneShot.dispose();

    const persistentChildren: any[] = [];
    const persistentLaunches: any[] = [];
    const persistent = new ClaudeCodeDriver(
      { ...base, env: { [CLAUDE_PERSISTENT_FLAG]: "1" } },
      noopCb,
      {
        spawn: (options: any) => {
          persistentLaunches.push(options);
          const child = fakeProcess();
          persistentChildren.push(child);
          return child;
        },
        kill: () => {},
      } as any,
    );
    const persistentFirst = persistent.prompt("first");
    await nextTask();
    persistentChildren[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    await persistentFirst;
    writeHookCircuitState(
      claudeHookCircuitPath(settings),
      { consecutiveFailures: 3, open: true, openedAt: Date.now() },
    );
    const fallback = persistent.prompt("fallback");
    await nextTask();
    assert.equal(persistentLaunches.length, 1, "hook fingerprint restart waits for old transport exit");
    persistentChildren[0].emit("close", 0);
    await nextTask();
    assert.equal(persistentLaunches.length, 2, "fingerprint change restarts the persistent process");
    assert.equal(persistentLaunches[1].args.includes(settings), false, "new process is hook-less");
    persistentChildren[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    await fallback;
    persistent.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a successful cooldown re-probe publishes runner-owned hook elicitation recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-claude-hook-recovery-"));
  try {
    const settings = join(root, "sess.settings.json");
    writeClaudeSettingsSet(settings, {
      sessionId: "sess",
      launch: { command: "runner", args: ["--policy-hook"] },
      cpHttpUrl: "http://127.0.0.1:4317",
      tokenFile: claudeHookTokenPath(settings),
      askCapable: true,
    }, null);
    const events: SessionEventPayload[] = [];
    const children: any[] = [];
    const launches: any[] = [];
    const driver = new ClaudeCodeDriver(
      {
        ...baseOpts,
        args: ["--settings", settings],
        config: { permissionMode: "acceptEdits" },
      },
      { ...noopCb, onEvent: (event) => events.push(event) },
      {
        spawn: (options: any) => {
          launches.push(options);
          const child = fakeProcess();
          children.push(child);
          return child;
        },
        kill: () => {},
      } as any,
    );

    const openedAt = Date.now();
    writeHookCircuitState(
      claudeHookCircuitPath(settings),
      { consecutiveFailures: 3, open: true, openedAt },
    );
    const fallback = driver.prompt("fallback");
    await nextTask();
    assert.equal(launches[0].args.includes(settings), false);
    children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    children[0].emit("close", 0);
    await fallback;

    writeHookCircuitState(
      claudeHookCircuitPath(settings),
      { consecutiveFailures: 3, open: true, openedAt: Date.now() - 30_001 },
    );
    const recovered = driver.prompt("recover");
    await nextTask();
    assert.equal(launches[1].args.includes(settings), true);
    writeHookCircuitState(
      claudeHookCircuitPath(settings),
      { consecutiveFailures: 0, open: false, lastDurationMs: 1 },
    );
    children[1].stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    children[1].emit("close", 0);
    await recovered;

    assert.deepEqual(events.filter((event) => event.kind === "policy_transport"), [
      { kind: "policy_transport", state: "open", openedAt },
      {
        kind: "policy_transport",
        state: "recovered",
        openedAt,
        restoresElicitation: true,
      },
    ]);
    driver.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner-side capability gate rejects stale optional flags and image input", () => {
  const capabilities = {
    models: [], effortLevels: ["low"], slashCommands: [], supportsImages: false,
    supportsApprovals: false, permissionModes: ["acceptEdits"],
  };
  assert.match(claudeCapabilityError({ effort: "max" }, [], capabilities)!, /effort/);
  assert.match(claudeCapabilityError({ permissionMode: "auto" }, [], capabilities)!, /permission mode/);
  assert.match(claudeCapabilityError({ permissionMode: "orchestrator" }, [], capabilities)!, /default/);
  assert.equal(claudeCapabilityError({ permissionMode: "orchestrator" }, [], {
    ...capabilities, supportsApprovals: true, permissionModes: ["default"],
  }), null);
  assert.equal(claudeCapabilityError({ permissionMode: "orchestrator" }, [], {
    ...capabilities, supportsApprovals: true, permissionModes: ["default"],
  }, false), null, "provider-mode Orchestrator uses the interactive approval-capable mode");
  assert.match(claudeCapabilityError({}, [{ mimeType: "image/png", data: "x" }], capabilities)!, /image input/);
  assert.equal(claudeCapabilityError({ effort: "low", permissionMode: "acceptEdits" }, [], capabilities), null);
});

test("strict Claude Orchestrator structured launches replace static dontAsk with the runner control channel", async () => {
  const child = fakeProcess();
  const launches: any[] = [];
  const driver = new ClaudeCodeDriver({
    ...baseOpts,
    env: { GH_REPO: "unrelated/repository", GH_HOST: "github.example.invalid" },
    args: [
      "--tools", "Read,Bash",
      "--permission-mode=dontAsk",
      "--allowedTools=Read,Bash(git status:*),Bash(gh issue edit --add-assignee:*)",
      "--allowedTools",
      "--permission-mode", "dontAsk",
      "--allowedTools",
    ],
    config: { permissionMode: "orchestrator" },
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: true,
      supportsApprovals: true, permissionModes: ["default", "orchestrator"],
    },
    orchestrator: { strictProjectIsolation: true },
  }, noopCb, {
    spawn: (opts: any) => { launches.push(opts); return child; },
    kill: () => {},
  } as any);

  const turn = driver.prompt("coordinate the campaign");
  await nextTask();
  const args = launches[0].args as string[];
  assert.equal(args.includes("dontAsk"), false);
  assert.equal(launches[0].env.GH_REPO, undefined);
  assert.equal(launches[0].env.GH_HOST, undefined);
  assert.ok(launches[0].scrubInheritedEnv.includes("GH_REPO"));
  assert.ok(launches[0].scrubInheritedEnv.includes("GH_HOST"));
  assert.deepEqual(args.filter((argument) => argument.startsWith("--allowedTools")), ["--allowedTools=Read"],
    "a trailing valueless allow flag is removed without consuming the next controlled argument");
  assert.deepEqual(args.slice(args.indexOf("--permission-prompt-tool"), args.indexOf("--permission-prompt-tool") + 2),
    ["--permission-prompt-tool", "stdio"]);
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  assert.equal(await turn, "end_turn");
});

test("only a structured Orchestrator's fixed-rule launch carries the runner control channel", async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const launchArgs = async (overrides: Partial<DriverOptions>): Promise<string[]> => {
    const child = fakeProcess();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const launches: any[] = [];
    const driver = new ClaudeCodeDriver({ ...baseOpts, ...overrides }, noopCb, {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      spawn: (opts: any) => { launches.push(opts); return child; },
      kill: () => {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const turn = driver.prompt("inspect the campaign issues");
    await nextTask();
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    assert.equal(await turn, "end_turn");
    driver.dispose();
    return launches[0].args as string[];
  };
  const tail = (args: string[]) => args.slice(args.indexOf("--permission-mode") - 4);

  const orchestrator = await launchArgs({
    config: { permissionMode: "acceptEdits" },
    orchestrator: { strictProjectIsolation: false },
  });
  assert.deepEqual(tail(orchestrator),
    ["--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--permission-mode", "acceptEdits"],
    "the selected fixed rule is kept and supplemented, never replaced");

  const ordinary = await launchArgs({ config: { permissionMode: "acceptEdits" } });
  assert.equal(ordinary.includes("--permission-prompt-tool"), false,
    "an ordinary session keeps exactly the mode the user chose");
  assert.deepEqual(ordinary.slice(-2), ["--permission-mode", "acceptEdits"]);

  const unverified = await launchArgs({
    config: { permissionMode: "acceptEdits" },
    orchestrator: { strictProjectIsolation: false },
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: false,
      supportsApprovals: false, permissionModes: ["acceptEdits"],
    },
  });
  assert.equal(unverified.includes("--permission-prompt-tool"), false,
    "an installation whose approval channel was never verified keeps its plain fixed-rule launch");
  assert.deepEqual(unverified.slice(-2), ["--permission-mode", "acceptEdits"]);

  // Strict Project Isolation always arrives with the coupled preset, which resolves to the
  // interactive Default channel — unchanged by this feature.
  const strict = await launchArgs({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: true },
  });
  assert.equal(strict.includes("dontAsk"), false);
  assert.deepEqual(strict.slice(-6),
    ["--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--permission-mode", "default"]);
});

test("agent session id is exposed only after Claude establishes a fresh conversation", () => {
  const resumed = new ClaudeCodeDriver({ ...baseOpts, resumeId: "11111111-2222-3333-4444-555555555555" }, noopCb);
  assert.equal(resumed.agentSessionId(), "11111111-2222-3333-4444-555555555555");

  // A fresh session has only a proposed local UUID until system/init confirms it exists.
  const fresh = new ClaudeCodeDriver(baseOpts, noopCb);
  assert.equal(fresh.agentSessionId(), null);
});

test("Claude fork mints a deterministic target session with a zero-cost local bootstrap", async () => {
  const source = "11111111-2222-3333-4444-555555555555";
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const launches: any[] = [];
  const driver = new ClaudeCodeDriver(
    {
      ...baseOpts,
      resumeId: source,
      prepareClaudeHooks: () => { throw new Error("model turn must wait for registration"); },
      capabilities: {
        models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
        supportsConversationFork: true, permissionModes: ["acceptEdits"],
      },
    },
    noopCb,
    { spawn: (opts: any) => { launches.push(opts); return child; }, kill: () => {} } as any,
  );
  assert.equal(driver.agentTurnId(), source);
  const fork = driver.forkSession(source, "/tmp/fork-worktree");
  await nextTask();
  const args = launches[0].args as string[];
  const target = args[args.indexOf("--session-id") + 1]!;
  assert.notEqual(target, source);
  assert.equal(launches[0].cwd, "/tmp/fork-worktree");
  assert.ok(args.includes("--fork-session"));
  assert.equal(args[args.indexOf("--resume") + 1], source);
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.ok(writes.some((write) => write.includes("/context")), "local zero-cost bootstrap is sent");
  let settled = false;
  void fork.then(() => { settled = true; }, () => { settled = true; });
  child.emit("exit", 0);
  await nextTask();
  assert.equal(settled, false, "process exit must not reject before fork confirmation drains");
  child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: target }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: target, total_cost_usd: 0 }) + "\n");
  child.emit("close", 0);
  assert.equal(await fork, target);
  assert.equal(driver.agentSessionId(), source, "source driver id is immutable");
  driver.dispose();
});

test("Claude fork uses the target worktree isolation for its bootstrap", async () => {
  const source = "11111111-2222-3333-4444-555555555555";
  const sourcePath = "/tmp/source-worktree";
  const targetPath = "/tmp/target-worktree";
  const sourceIsolation = {
    backend: "bwrap" as const, command: "/usr/bin/bwrap", args: [], network: "inherit" as const,
    protectedWorktree: { parent: "/tmp", path: sourcePath, gitWritableRoots: [] },
  };
  const targetIsolation = {
    ...sourceIsolation,
    protectedWorktree: { ...sourceIsolation.protectedWorktree, path: targetPath },
  };
  const child = fakeProcess();
  const launches: any[] = [];
  const driver = new ClaudeCodeDriver({
    ...baseOpts,
    resumeId: source,
    isolation: sourceIsolation,
    descendantMarker: "source-marker",
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
      supportsConversationFork: true, permissionModes: ["acceptEdits"],
    },
  }, noopCb, {
    spawn: (options: any) => {
      launches.push(options);
      if (options.isolation?.backend !== "bwrap") throw new Error("Claude fork must use bubblewrap");
      buildBwrapArgs(options, options.isolation);
      return child;
    },
    kill: () => {},
  } as any);
  const fork = driver.forkSession(source, targetPath, {
    isolation: targetIsolation,
    descendantMarker: "target-marker",
  });
  void fork.catch(() => {});
  assert.equal(launches[0]?.cwd, targetPath);
  assert.equal(launches[0]?.isolation, targetIsolation);
  assert.equal(launches[0]?.descendantMarker, "target-marker");
  const args = launches[0].args as string[];
  const target = args[args.indexOf("--session-id") + 1]!;
  await nextTask();
  child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: target }) + "\n");
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: target, total_cost_usd: 0 }) + "\n");
  child.emit("close", 0);
  assert.equal(await fork, target);
  driver.dispose();
});

test("Claude fork bootstrap heals and carries the managed hook settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-claude-hook-fork-"));
  try {
    const settings = join(root, "source.settings.json");
    writeClaudeSettingsSet(settings, {
      sessionId: "source",
      launch: { command: "runner", args: ["--policy-hook"] },
      cpHttpUrl: "http://127.0.0.1:4317",
      tokenFile: claudeHookTokenPath(settings),
    }, null);
    const source = "11111111-2222-3333-4444-555555555555";
    const child = fakeProcess();
    const launches: any[] = [];
    const driver = new ClaudeCodeDriver({
      ...baseOpts,
      args: ["--settings", settings],
      resumeId: source,
      capabilities: {
        models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
        supportsConversationFork: true, permissionModes: ["acceptEdits"],
      },
    }, noopCb, {
      spawn: (options: any) => { launches.push(options); return child; },
      kill: () => {},
    } as any);
    const fork = driver.forkSession(source, "/tmp/fork-worktree");
    await nextTask();
    assert.ok(launches[0].args.includes(settings));
    const args = launches[0].args as string[];
    const target = args[args.indexOf("--session-id") + 1]!;
    child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: target }) + "\n");
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: target, total_cost_usd: 0 }) + "\n");
    child.emit("close", 0);
    await fork;
    driver.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude fork rejects unverified capability and wrong source coordinate", async () => {
  const source = "11111111-2222-3333-4444-555555555555";
  const noCapability = new ClaudeCodeDriver({ ...baseOpts, resumeId: source }, noopCb);
  await assert.rejects(noCapability.forkSession(source, "/tmp/fork"), /not verified/);
  const verified = new ClaudeCodeDriver({
    ...baseOpts,
    resumeId: source,
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false,
      supportsConversationFork: true,
    },
  }, noopCb);
  await assert.rejects(verified.forkSession("wrong", "/tmp/fork"), /does not match/);
});

test("Claude fork rejects a mismatched provider id and reaps the bootstrap process", async () => {
  const source = "11111111-2222-3333-4444-555555555555";
  const child = fakeProcess();
  const killed: any[] = [];
  const driver = new ClaudeCodeDriver({
    ...baseOpts,
    resumeId: source,
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false,
      supportsConversationFork: true,
    },
  }, noopCb, { spawn: () => child, kill: (process: any) => killed.push(process) } as any);
  const fork = driver.forkSession(source, "/tmp/fork");
  child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wrong" }) + "\n");
  await assert.rejects(fork, /wrong session id/);
  assert.deepEqual(killed, [child]);
  driver.dispose();
});

test("Claude fork fails closed if the local bootstrap reports model cost", async () => {
  const source = "11111111-2222-3333-4444-555555555555";
  const child = fakeProcess();
  const killed: any[] = [];
  const launches: any[] = [];
  const driver = new ClaudeCodeDriver({
    ...baseOpts,
    resumeId: source,
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false,
      supportsConversationFork: true,
    },
  }, noopCb, {
    spawn: (options: any) => { launches.push(options); return child; },
    kill: (process: any) => killed.push(process),
  } as any);
  const fork = driver.forkSession(source, "/tmp/fork");
  const args = launches[0].args as string[];
  const target = args[args.indexOf("--session-id") + 1]!;
  child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: target }) + "\n");
  child.stdout.write(JSON.stringify({
    type: "result", subtype: "success", session_id: target, total_cost_usd: 0.01,
  }) + "\n");
  await assert.rejects(fork, /zero new token usage/);
  assert.deepEqual(killed, [child]);
  driver.dispose();
});

test("Claude fork reports its bootstrap's own tree proof only after the bootstrap finished (#3238)", async () => {
  const source = "11111111-2222-3333-4444-555555555555";
  const capabilities = {
    models: [], effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: false,
    supportsConversationFork: true,
  };
  for (const outcome of ["confirmed", "refused"] as const) {
    const child = fakeProcess();
    let terminations = 0;
    child.posixBoundary = { owner: undefined, terminate: async () => { terminations++; return outcome === "confirmed"; } };
    const launches: any[] = [];
    const driver = new ClaudeCodeDriver({ ...baseOpts, resumeId: source, capabilities }, noopCb, {
      spawn: (options: any) => { launches.push(options); return child; },
      kill: () => {},
    } as any);
    const proofs: Promise<boolean>[] = [];
    const fork = driver.forkSession(source, "/tmp/fork", { onProcess: (proof) => proofs.push(proof) });
    void fork.catch(() => {});
    assert.equal(proofs.length, 1, `${outcome}: the bootstrap is reported as soon as it is spawned`);
    let proven: boolean | undefined;
    void proofs[0]!.then((value) => { proven = value; });
    await nextTask();
    assert.equal(proven, undefined, `${outcome}: no proof while the bootstrap still runs`);
    assert.equal(terminations, 0, `${outcome}: a running bootstrap is never proven`);
    const args = launches[0].args as string[];
    const target = args[args.indexOf("--session-id") + 1]!;
    if (outcome === "confirmed") {
      child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: target }) + "\n");
      child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: target, total_cost_usd: 0 }) + "\n");
      child.emit("close", 0);
      assert.equal(await fork, target);
      assert.equal(await proofs[0], true, "a closed bootstrap whose boundary has no survivor is proven gone");
    } else {
      child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wrong" }) + "\n");
      await assert.rejects(fork, /wrong session id/);
      assert.equal(await proofs[0], false, "a killed bootstrap with a surviving descendant is not proven gone");
    }
    assert.ok(terminations >= 1, `${outcome}: the proof is the bootstrap's own boundary`);
    driver.dispose();
  }
});

test("system/init reports the provider-resolved model without emitting an event", () => {
  const h = makeHarness();
  const r = h.feed({
    type: "system",
    subtype: "init",
    session_id: "abc",
    model: "claude-opus-5[1m]",
  });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
  assert.equal(h.stderr.length, 0);
  assert.deepEqual(h.resolvedModels, ["claude-opus-5[1m]"]);
});

test("system/init reports Claude Code's command catalog on every init, and only for the top level (#1224)", () => {
  const h = makeHarness();
  const init = JSON.parse(readFileSync(new URL("./fixtures/claude-init-catalog.json", import.meta.url), "utf8")) as
    Record<string, unknown>;
  assert.equal(h.feed(init), null);
  h.feed(init);
  assert.equal(h.initCatalogs.length, 2, "each init reports, so a resume or one-shot turn refreshes the catalog");
  assert.equal(h.initCatalogs[0]!.commands.includes("compact"), true);
  assert.deepEqual(h.initCatalogs[0]!.terminalCommands, ["doctor", "color"]);
  assert.equal(h.events.length, 0);

  h.feed({ ...init, parent_tool_use_id: "toolu_subagent" });
  assert.equal(h.initCatalogs.length, 2, "a subagent's init changes nothing");
  h.feed({ type: "system", subtype: "init", session_id: "abc" });
  assert.deepEqual(h.initCatalogs.slice(2), [null],
    "an init without the list (an older Claude Code) says so, so a remembered list is dropped");
});

test("system/compact_boundary records the compaction in the transcript (#1224)", () => {
  const h = makeHarness();
  assert.equal(h.feed({
    type: "system",
    subtype: "compact_boundary",
    session_id: "abc",
    compact_metadata: { trigger: "manual", pre_tokens: 48_213 },
  }), null);
  h.feed({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "sideways", pre_tokens: -1 } });
  h.feed({ type: "system", subtype: "compact_boundary", parent_tool_use_id: "toolu_subagent" });
  assert.deepEqual(h.events, [
    { kind: "context_compacted", trigger: "manual", preTokens: 48_213 },
    { kind: "context_compacted" },
  ]);
});

test("system/init exposes and reports a fresh resumable conversation id exactly once", () => {
  const h = makeHarness();
  const proposed = (h.driver as any).sessionId as string;
  assert.equal(h.driver.agentSessionId(), null);

  h.feed({ type: "system", subtype: "init", session_id: proposed });
  h.feed({ type: "system", subtype: "init", session_id: proposed });

  assert.equal(h.driver.agentSessionId(), proposed);
  assert.deepEqual(h.establishedSessions, [proposed]);
});

test("system/init for another conversation cannot establish the proposed session id", () => {
  const h = makeHarness();
  h.feed({ type: "system", subtype: "init", session_id: "different-session" });
  assert.equal(h.driver.agentSessionId(), null);
  assert.deepEqual(h.establishedSessions, []);
});

test("system/api_retry surfaces a stderr note (no onEvent)", () => {
  const h = makeHarness();
  const r = h.feed({
    type: "system",
    subtype: "api_retry",
    attempt: 2,
    max_retries: 5,
    error: "overloaded",
  });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
  assert.deepEqual(h.stderr, ["retry 2/5: overloaded"]);
});

test("system/api_retry converts authentication failures to a secret-free stop signal", () => {
  const h = makeHarness();
  const secretBearingError = "authentication_failed https://login.example/callback?token=secret";
  assert.equal(h.feed({
    type: "system",
    subtype: "api_retry",
    attempt: 1,
    max_retries: 5,
    error: secretBearingError,
  }), null);
  assert.equal(h.authenticationFailures, 1);
  assert.deepEqual(h.stderr, []);
  assert.equal(JSON.stringify(h.events).includes(secretBearingError), false);
});

test("stream_event text_delta -> agent_message", () => {
  const h = makeHarness();
  const r = h.feed({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "Hello" },
    },
  });
  assert.equal(r, null);
  assert.deepEqual(h.events, [{ kind: "agent_message", text: "Hello" }]);
});

test("streamed Claude response completes only at one successful result boundary", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "Hello" },
    },
  });
  assert.equal(h.events.some((event) => event.kind === "agent_response_completed"), false);

  assert.equal(h.feed({ type: "result", subtype: "success" }), "end_turn");
  assert.equal(
    h.events.filter((event) => event.kind === "agent_response_completed").length,
    1,
  );

  h.feed({ type: "result", subtype: "success" });
  assert.equal(
    h.events.filter((event) => event.kind === "agent_response_completed").length,
    1,
    "duplicate terminal evidence cannot emit a second completion marker",
  );
});

test("failed Claude result never completes a streamed response", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "partial" },
    },
  });
  assert.equal(h.feed({ type: "result", is_error: true }), "refusal");
  assert.equal(h.events.some((event) => event.kind === "agent_response_completed"), false);
});

test("subagent results cannot complete or consume the top-level streamed response", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    parent_tool_use_id: "task-1",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "child" },
    },
  });
  h.feed({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "top-level" },
    },
  });
  h.feed({ type: "result", subtype: "success", parent_tool_use_id: "task-1" });
  assert.equal(h.events.some((event) => event.kind === "agent_response_completed"), false);

  h.feed({ type: "result", subtype: "success" });
  assert.equal(
    h.events.filter((event) => event.kind === "agent_response_completed").length,
    1,
  );
});

test("stream_event thinking_delta -> agent_thought", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "thinking_delta", thinking: "pondering" },
    },
  });
  assert.deepEqual(h.events, [{ kind: "agent_thought", text: "pondering" }]);
});

test("Claude message_start id and block index identify only evidence-backed stream chunks", () => {
  const h = makeHarness();
  h.feed({ type: "stream_event", event: { type: "message_start", message: { id: "msg_1" } } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Second" } } });
  h.feed({ type: "stream_event", event: { type: "message_stop" } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Unscoped" } } });
  assert.deepEqual(h.events, [
    { kind: "agent_message", text: "Hel", messageId: "msg_1:0" },
    { kind: "agent_message", text: "lo", messageId: "msg_1:0" },
    { kind: "agent_message", text: "Second", messageId: "msg_1:1" },
    { kind: "agent_message", text: "Unscoped" },
  ]);
});

test("Claude stream identity is isolated between top-level and subagent message lanes", () => {
  const h = makeHarness();
  h.feed({ type: "stream_event", event: { type: "message_start", message: { id: "top" } } });
  h.feed({ type: "stream_event", parent_tool_use_id: "task-1", event: { type: "message_start", message: { id: "child" } } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Top" } } });
  h.feed({ type: "stream_event", parent_tool_use_id: "task-1", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Child" } } });
  assert.deepEqual(h.events, [
    { kind: "agent_message", text: "Top", messageId: "top:0" },
    { kind: "agent_message", text: "Child", messageId: "child:0", parentToolUseId: "task-1" },
  ]);
});

test("Claude cancellation drops identity once and leaves one coalescible id-less tail", () => {
  const h = makeHarness();
  h.feed({ type: "stream_event", event: { type: "message_start", message: { id: "msg_cancelled" } } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Before" } } });
  h.driver.cancel();
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " late" } } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " tail" } } });
  assert.deepEqual(h.events, [
    { kind: "agent_message", text: "Before", messageId: "msg_cancelled:0" },
    { kind: "agent_message", text: " late" },
    { kind: "agent_message", text: " tail" },
  ]);
});

test("stream_event text_delta with empty text emits nothing", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "" },
    },
  });
  assert.equal(h.events.length, 0);
});

test("stream_event with no event object returns null and emits nothing", () => {
  const h = makeHarness();
  const r = h.feed({ type: "stream_event" });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
});

test("stream_event content_block_start tool_use -> pending tool_call", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    event: {
      type: "content_block_start",
      content_block: { type: "tool_use", id: "tu_1", name: "Bash" },
    },
  });
  assert.deepEqual(h.events, [
    { kind: "tool_call", toolCallId: "tu_1", title: "Bash", toolKind: "execute", status: "pending" },
  ]);
});

test("assistant TodoWrite tool_use -> plan (+ tool_call)", () => {
  const h = makeHarness();
  h.feed({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tu_todo",
          name: "TodoWrite",
          input: {
            todos: [
              { content: "first", status: "completed" },
              { content: "second", status: "in_progress" },
              { content: "third", status: "pending" },
              { activeForm: "fourth doing", status: "weird" },
            ],
          },
        },
      ],
    },
  });

  const plan = h.events.find((e) => e.kind === "plan");
  assert.ok(plan, "a plan event was emitted");
  assert.deepEqual((plan as Extract<SessionEventPayload, { kind: "plan" }>).entries, [
    { content: "first", status: "completed" },
    { content: "second", status: "in_progress" },
    { content: "third", status: "pending" },
    // unknown status falls back to "pending"; content falls back to activeForm
    { content: "fourth doing", status: "pending" },
  ]);

  // The TodoWrite also produces a tool_call (in_progress).
  const call = h.events.find((e) => e.kind === "tool_call");
  assert.ok(call, "a tool_call event was emitted for TodoWrite");
  assert.equal((call as Extract<SessionEventPayload, { kind: "tool_call" }>).status, "in_progress");
  assert.equal((call as Extract<SessionEventPayload, { kind: "tool_call" }>).toolCallId, "tu_todo");
});

test("assistant Edit tool_use -> file_edit + tool_call(edit)", () => {
  const h = makeHarness();
  const r = h.feed({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tu_edit",
          name: "Edit",
          input: { file_path: "/repo/src/a.ts", old_string: "x", new_string: "y" },
        },
      ],
    },
  });
  assert.equal(r, null);

  const call = h.events.find((e) => e.kind === "tool_call") as Extract<
    SessionEventPayload,
    { kind: "tool_call" }
  >;
  assert.ok(call);
  assert.equal(call.toolCallId, "tu_edit");
  assert.equal(call.title, "Edit: /repo/src/a.ts");
  assert.equal(call.toolKind, "edit");
  assert.equal(call.status, "in_progress");
  assert.ok(typeof call.text === "string" && call.text.includes("file_path"));

  const fileEdit = h.events.find((e) => e.kind === "file_edit") as Extract<
    SessionEventPayload,
    { kind: "file_edit" }
  >;
  assert.ok(fileEdit, "file_edit emitted");
  assert.equal(fileEdit.path, "/repo/src/a.ts");

  // Order: tool_call precedes file_edit for the same block.
  assert.ok(h.events.indexOf(call) < h.events.indexOf(fileEdit));
});

test("assistant Write and MultiEdit also emit file_edit", () => {
  for (const name of ["Write", "MultiEdit"]) {
    const h = makeHarness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "x", name, input: { file_path: "/p/f" } },
        ],
      },
    });
    const fileEdit = h.events.find((e) => e.kind === "file_edit") as Extract<
      SessionEventPayload,
      { kind: "file_edit" }
    >;
    assert.ok(fileEdit, `${name} emits file_edit`);
    assert.equal(fileEdit.path, "/p/f");
  }
});

test("assistant Edit without a string file_path emits no file_edit", () => {
  const h = makeHarness();
  h.feed({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "x", name: "Edit", input: {} }],
    },
  });
  assert.equal(h.events.filter((e) => e.kind === "file_edit").length, 0);
  // still emits the tool_call
  assert.equal(h.events.filter((e) => e.kind === "tool_call").length, 1);
});

test("assistant non-edit tool (Bash) -> tool_call(execute), no file_edit", () => {
  const h = makeHarness();
  h.feed({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "b1", name: "Bash", input: { command: "ls -la" } },
      ],
    },
  });
  const call = h.events.find((e) => e.kind === "tool_call") as Extract<
    SessionEventPayload,
    { kind: "tool_call" }
  >;
  assert.equal(call.toolKind, "execute");
  assert.equal(call.title, "Bash: ls -la");
  assert.equal(h.events.filter((e) => e.kind === "file_edit").length, 0);
});

test("assistant Skill tool_use -> skill-kind tool_call titled by the skill name", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    event: { type: "content_block_start", content_block: { type: "tool_use", id: "s1", name: "Skill" } },
  });
  h.feed({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "s1", name: "Skill", input: { skill: "codex-review" } },
        { type: "tool_use", id: "s2", name: "Skill", input: { skill: "review", args: `pr 42\n${"x".repeat(200)}` } },
        { type: "tool_use", id: "s3", name: "Skill", input: {} },
      ],
    },
  });
  const calls = h.events.filter((e) => e.kind === "tool_call") as Extract<SessionEventPayload, { kind: "tool_call" }>[];
  // Model-invoked and user `/name` skills reach the driver as the same Skill tool_use, so this one
  // mapping labels both.
  assert.deepEqual(calls.map((call) => [call.toolCallId, call.toolKind]), [
    ["s1", "skill"],
    ["s1", "skill"],
    ["s2", "skill"],
    ["s3", "skill"],
  ]);
  assert.equal(calls[1].title, "Skill: codex-review");
  assert.equal(calls[2].title, `Skill: review pr 42 ${"x".repeat(54)}…`);
  assert.equal(calls[3].title, "Skill");
});

test("assistant non-tool_use blocks (text) are ignored", () => {
  const h = makeHarness();
  const r = h.feed({
    type: "assistant",
    message: { content: [{ type: "text", text: "hi there" }] },
  });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
});

test("assistant with no content array does not throw and emits nothing", () => {
  const h = makeHarness();
  const r = h.feed({ type: "assistant", message: {} });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
});

test("user tool_result (success) -> tool_call_update completed", () => {
  const h = makeHarness();
  const r = h.feed({
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "tu_edit", is_error: false, content: "ok done" },
      ],
    },
  });
  assert.equal(r, null);
  assert.deepEqual(h.events, [
    { kind: "tool_call_update", toolCallId: "tu_edit", status: "completed", text: "ok done" },
  ]);
});

test("Claude reports the Assistant receipt key even when tool results finish out of order", () => {
  const h = makeHarness();
  const keys = ["340ec764-4c57-4f9f-ac49-a6da63c401e5", "c0557b50-856a-443e-9d14-c5cc3f79807a"];
  const call = (id: string, name: string) => ({ type: "tool_use", id, name, input: {} });
  const result = (id: string, key: string, failed = false) => ({ type: "tool_result", tool_use_id: id, is_error: failed,
    content: [{ type: "text", text: JSON.stringify({ wollipogTranscriptReceipt: key, filler: "x".repeat(800) }) }] });
  h.feed({ type: "assistant", message: { content: [
    call("launch", "mcp__wollipog_assistant__session_launch"),
    call("request", "mcp__wollipog_assistant__session_stop"),
    call("ordinary", "Bash"), call("failed", "mcp__wollipog_assistant__session_launch"),
  ] } });
  h.feed({ type: "user", message: { content: [
    result("request", keys[1]!), result("ordinary", keys[1]!), result("failed", keys[1]!, true), result("launch", keys[0]!),
  ] } });
  assert.deepEqual(h.events.flatMap((event) => event.kind === "tool_call_update" && event.assistantReceiptKey
    ? [[event.toolCallId, event.assistantReceiptKey]] : []), [["request", keys[1]], ["launch", keys[0]]]);
});

test("user tool_result error -> failed; array content is flattened", () => {
  const h = makeHarness();
  h.feed({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "tu_bash",
          is_error: true,
          content: [{ type: "text", text: "boom" }, "!", { text: "x" }],
        },
      ],
    },
  });
  assert.deepEqual(h.events, [
    { kind: "tool_call_update", toolCallId: "tu_bash", status: "failed", text: "boom!x" },
  ]);
});

test("user tool_result missing tool_use_id falls back to 'tool'", () => {
  const h = makeHarness();
  h.feed({
    type: "user",
    message: { content: [{ type: "tool_result", content: "" }] },
  });
  const upd = h.events[0] as Extract<SessionEventPayload, { kind: "tool_call_update" }>;
  assert.equal(upd.toolCallId, "tool");
  assert.equal(upd.status, "completed");
});

test("result event -> token_usage then end_turn", () => {
  const h = makeHarness();
  const r = h.feed({
    type: "result",
    subtype: "success",
    is_error: false,
    total_cost_usd: 0.0123,
    usage: {
      input_tokens: 100,
      output_tokens: 42,
      cache_read_input_tokens: 80,
    },
  });
  assert.equal(r, "end_turn");
  assert.deepEqual(h.events, [
    {
      kind: "token_usage",
      inputTokens: 100,
      outputTokens: 42,
      cachedInputTokens: 80,
      costUsd: 0.0123,
      costIsEstimate: true,
      claudeUsageCheckpoint: { sessionId: (h.driver as any).sessionId, totalCostUsd: 0.0123, models: Object.create(null), accountingScope: "process" },
    },
  ]);
});

test("subagent result attributes provider duration and usage to its spawning task", () => {
  const h = makeHarness();
  h.feed({
    type: "result",
    subtype: "success",
    parent_tool_use_id: "task1",
    duration_ms: 4321,
    usage: { input_tokens: 11, output_tokens: 5 },
  });
  assert.deepEqual(h.events, [{
    kind: "token_usage",
    inputTokens: 11,
    outputTokens: 5,
    cachedInputTokens: undefined,
    costUsd: undefined,
    durationMs: 4321,
    parentToolUseId: "task1",
  }]);
});

test("result is_error -> refusal (still emits token_usage first)", () => {
  const h = makeHarness();
  const r = h.feed({ type: "result", is_error: true, usage: {} });
  assert.equal(r, "refusal");
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].kind, "token_usage");
});

test("result subtype error_during_execution -> refusal", () => {
  const h = makeHarness();
  const r = h.feed({ type: "result", subtype: "error_during_execution" });
  assert.equal(r, "refusal");
});

test("result subtype error_max_turns -> max_turn_requests", () => {
  const h = makeHarness();
  const r = h.feed({ type: "result", subtype: "error_max_turns" });
  assert.equal(r, "max_turn_requests");
});

test("result with no usage emits token_usage with undefined fields", () => {
  const h = makeHarness();
  const r = h.feed({ type: "result", subtype: "success" });
  assert.equal(r, "end_turn");
  assert.deepEqual(h.events, [
    {
      kind: "token_usage",
      inputTokens: undefined,
      outputTokens: undefined,
      cachedInputTokens: undefined,
      costUsd: undefined,
    },
  ]);
});

test("unknown message type returns null and emits nothing", () => {
  const h = makeHarness();
  const r = h.feed({ type: "totally_unknown" });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
});

test("tool_use missing id/name falls back to 'tool'", () => {
  const h = makeHarness();
  h.feed({
    type: "assistant",
    message: { content: [{ type: "tool_use" }] },
  });
  const call = h.events[0] as Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal(call.toolCallId, "tool");
  assert.equal(call.title, "tool");
  assert.equal(call.toolKind, "other");
  // no input -> text undefined
  assert.equal(call.text, undefined);
});

test("after dispose, handleEvent is inert (returns null, no events)", () => {
  const h = makeHarness();
  h.driver.dispose();
  const r = h.feed({ type: "result", is_error: true, usage: {} });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
});

test("Claude request capacity preserves existing asks when the denial write fails", () => {
  const h = makeHarness();
  (h.driver as any).cb.supportsWorkerAttention = () => true;
  (h.driver as any).child = { stdin: { write: () => { throw new Error("EPIPE"); } } };
  const ask = (index: number) => h.feed({ type: "control_request", request_id: String(index),
    parent_tool_use_id: "owner", request: { subtype: "can_use_tool", tool_name: "Read", input: {} } });
  for (let index = 0; index < 128; index++) ask(index);
  assert.doesNotThrow(() => ask(128));
  assert.equal((h.driver as any).pendingApprovals.size, 128);
  assert.equal(h.events.filter((event) => event.kind === "permission_request").length, 128);
});

test("negotiated Claude child completion resolves only its owned requests", () => {
  const h = makeHarness();
  (h.driver as any).cb.supportsWorkerAttention = () => true;
  (h.driver as any).child = { stdin: { write: () => {} } };
  for (const owner of ["a", "b"]) h.feed({
    type: "control_request", request_id: "ask-" + owner, parent_tool_use_id: owner,
    request: { subtype: "can_use_tool", tool_name: "Read", input: {} },
  });
  assert.deepEqual(h.events.filter((event) => event.kind === "permission_request")
    .map((event) => event.ownerToolUseId), ["a", "b"]);
  h.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "Done" }] } });
  assert.equal(h.driver.resolvePermission("ask-a", "allow"), false);
  assert.equal(h.driver.resolvePermission("ask-b", "allow"), true);
  assert.equal(h.events.filter((event) => event.kind === "permission_resolved" && event.requestId === "ask-a").length, 1);
});

test("buffered Claude child completion after cancellation cannot resolve an already-retired ask", () => {
  const h = makeHarness();
  (h.driver as any).cb.supportsWorkerAttention = () => true;
  (h.driver as any).child = { stdin: { write: () => {} } };
  (h.driver as any).deps.kill = () => {};
  h.feed({ type: "control_request", request_id: "ask-a", parent_tool_use_id: "a",
    request: { subtype: "can_use_tool", tool_name: "Read", input: {} } });
  h.driver.cancel();
  h.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "Done" }] } });
  assert.equal(h.events.filter((event) => event.kind === "permission_resolved").length, 0);
  assert.equal((h.driver as any).pendingAttentionOwners.size, 0);
});

test("control_request (can_use_tool) -> permission_request with allow/deny options", () => {
  const h = makeHarness();
  // Asks are only meaningful while the process is alive (the child-null guard).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: () => {} } };
  const r = h.feed({
    type: "control_request",
    request_id: "req-1",
    request: { subtype: "can_use_tool", tool_name: "Write", description: "notes.md", input: { file_path: "notes.md", content: "hi" } },
  });
  assert.equal(r, null);
  assert.equal(h.events.length, 1);
  const ev = h.events[0]!;
  assert.equal(ev.kind, "permission_request");
  if (ev.kind !== "permission_request") return;
  assert.equal(ev.requestId, "req-1");
  assert.match(ev.title, /Write/);
  assert.deepEqual(
    ev.options.map((o) => o.optionId),
    ["allow", "deny"],
  );
  // the tool input is stashed so resolvePermission can echo it back on allow
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.deepEqual((h.driver as any).pendingApprovals.get("req-1"), { file_path: "notes.md", content: "hi" });
});

test("managed-worktree shell retirement is denied before Claude permission resolution", () => {
  const worktreePath = "/runner/worktrees/session/managed";
  const h = makeHarness({
    cwd: worktreePath,
    managedWorktreeProtections: () => [{ worktreePath, repoPath: "/projects/repo" }],
  });
  const writes: string[] = [];
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };

  h.feed({
    type: "control_request",
    request_id: "managed-remove",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: `rm -rf -- ${worktreePath}` },
    },
  });

  assert.deepEqual(h.events, []);
  assert.equal((h.driver as any).pendingApprovals.size, 0);
  const message = "Wollipog protects this runner-owned worktree. Use discard_worktree so retirement can wait for the provider to exit and then apply the managed safety checks.";
  assert.deepEqual(writes.map((value) => JSON.parse(value)), [{
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "managed-remove",
      response: {
        behavior: "deny",
        message,
      },
    },
  }]);
  assert.deepEqual(h.stderr, [`Bash was refused. ${message}`]);
});

test("managed bypass mode keeps ordinary Claude tools autonomous while retaining the retirement veto", () => {
  const worktreePath = "/runner/worktrees/session/managed";
  let protections: Array<{ worktreePath: string; repoPath: string }> = [];
  const h = makeHarness({
    cwd: worktreePath,
    config: { permissionMode: "bypassPermissions" } as DriverOptions["config"],
    managedWorktreeProtections: () => protections,
  });
  const writes: string[] = [];
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };
  // What a mediated spawn binds (#1303): the running child emulates the mode it was launched for,
  // whatever the inventory later does. The veto below still reads the LIVE inventory.
  (h.driver as any).launchedManagedEmulationMode = "bypassPermissions";

  protections = [{ worktreePath, repoPath: "/projects/repo" }];
  h.feed({
    type: "control_request",
    request_id: "ordinary-command",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pnpm test" } },
  });
  h.feed({
    type: "control_request",
    request_id: "managed-remove-after-refresh",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: `rm -rf ${worktreePath}` } },
  });

  assert.equal(h.events.length, 0);
  assert.deepEqual(writes.map((value) => JSON.parse(value).response.response), [
    { behavior: "allow", updatedInput: { command: "pnpm test" } },
    { behavior: "deny", message: "Wollipog protects this runner-owned worktree. Use discard_worktree so retirement can wait for the provider to exit and then apply the managed safety checks." },
  ]);
});

test("provider-mode Claude Orchestrator auto-allows a bounded read-only issue loop", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: false },
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };
  const command = "for n in 1209 1210 1211; do gh issue view $n --json number,title,body,labels,assignees,state,comments --jq '{number,title,state,labels:[.labels[].name],assignees:[.assignees[].login],body,comments:[.comments[]|{author:.author.login,body}]}'; echo ----; done";

  h.feed({
    type: "control_request",
    request_id: "routine-loop",
    request: { subtype: "can_use_tool", tool_name: "Bash", description: "Read issues", input: { command } },
  });

  assert.deepEqual(h.events, [], "routine coordination must not surface a permission card");
  assert.equal((h.driver as any).pendingApprovals.size, 0);
  assert.deepEqual(JSON.parse(writes[0]!), {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "routine-loop",
      response: { behavior: "allow", updatedInput: { command } },
    },
  });
});

test("provider-mode Claude Orchestrator auto-allows the observed issue-claiming loop", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: false, issueNumbers: [1209, 1210, 1211] },
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };

  h.feed({
    type: "control_request",
    request_id: "claim-loop",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      description: "Assign the three issues to the user",
      input: { command: "for n in 1209 1210 1211; do gh issue edit $n --add-assignee @me >/dev/null && echo \"claimed $n\"; done" },
    },
  });

  assert.deepEqual(h.events, []);
  assert.equal(JSON.parse(writes[0]!).response.response.behavior, "allow");
});

test("a running Claude Orchestrator classifies issue writes against issue numbers granted after launch (#4269)", () => {
  // The runner hands the driver its live launch policy and fills an empty grant in place once a
  // Custom campaign's first-message reading settles; the classifier must read it on each ask.
  const orchestrator: NonNullable<DriverOptions["orchestrator"]> = { strictProjectIsolation: false };
  const h = makeHarness({ config: { permissionMode: "orchestrator" }, orchestrator });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };
  const ask = (requestId: string) => h.feed({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "can_use_tool", tool_name: "Bash", description: "Claim the issue", input: { command: "gh issue edit 1209 --add-assignee @me" } },
  });

  ask("before-grant");
  assert.equal(writes.length, 0, "before the grant, the write is not routine");
  assert.equal(h.events.length, 1, "it takes the person's approval path");
  orchestrator.issueNumbers = [1209];
  ask("after-grant");
  assert.equal(h.events.length, 1, "no second approval card");
  assert.deepEqual(JSON.parse(writes[0]!).response, {
    subtype: "success", request_id: "after-grant", response: { behavior: "allow", updatedInput: { command: "gh issue edit 1209 --add-assignee @me" } },
  });
});

test("provider-mode Claude Orchestrator returns non-canonical routine attempts to Claude", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: false },
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };

  h.feed({
    type: "control_request",
    request_id: "special-variable-loop",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: "for path in 1209; do gh issue view $path; done" },
    },
  });

  assert.deepEqual(h.events, [], "a routine retry never becomes a human approval card");
  const response = JSON.parse(writes[0]!).response.response;
  assert.equal(response.behavior, "deny");
  assert.match(response.message, /Retry with separate semantic Git\/GitHub commands/);
});

test("provider-mode Claude Orchestrator auto-allows bounded inspection pipelines", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: false },
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };
  const command = "git fetch origin main --quiet; gh pr view 1255 --json state; git ls-remote --heads origin fix/issue-1206 | wc -l";
  h.feed({
    type: "control_request",
    request_id: "inspection-pipeline",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command } },
  });
  assert.deepEqual(h.events, []);
  assert.equal(JSON.parse(writes[0]!).response.response.behavior, "allow");
});

test("provider-mode Claude Orchestrator rejects broad ledger searches without involving the human", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: false },
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };
  h.feed({
    type: "control_request",
    request_id: "ledger-search",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: {
      command: "find / -xdev -name ledger.md -mmin -300 2>/dev/null | head",
    } },
  });
  assert.deepEqual(h.events, []);
  assert.equal(JSON.parse(writes[0]!).response.response.behavior, "deny");
});

test("strictly isolated Claude Orchestrators share the routine-operation auto-authorization contract", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: true, issueNumbers: [1209] },
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };
  h.feed({
    type: "control_request",
    request_id: "strict-routine",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: {
      command: "gh issue edit 1209 --add-assignee @me >/dev/null && echo claimed 1209",
    } },
  });
  assert.deepEqual(h.events, []);
  assert.equal(JSON.parse(writes[0]!).response.response.behavior, "allow");
});

test("managed-worktree protection preserves scoped Claude Orchestrator authorization and veto precedence", () => {
  const worktreePath = "/runner/worktrees/session/managed";
  const h = makeHarness({
    cwd: worktreePath,
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: true, issueNumbers: [1209] },
    managedWorktreeProtections: () => [{ worktreePath, repoPath: "/projects/repo" }],
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };

  h.feed({
    type: "control_request",
    request_id: "protected-scoped-routine",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: {
      command: "gh issue edit 1209 --add-assignee @me",
    } },
  });
  h.feed({
    type: "control_request",
    request_id: "protected-managed-remove",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: {
      command: `git worktree remove ${worktreePath}`,
    } },
  });
  h.feed({
    type: "control_request",
    request_id: "protected-out-of-scope",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: {
      command: "gh issue edit 1210 --add-assignee @me",
    } },
  });

  assert.deepEqual(h.events, []);
  assert.deepEqual(writes.map((value) => JSON.parse(value).response.response), [
    { behavior: "allow", updatedInput: { command: "gh issue edit 1209 --add-assignee @me" } },
    { behavior: "deny", message: "Wollipog protects this runner-owned worktree. Use discard_worktree so retirement can wait for the provider to exit and then apply the managed safety checks." },
    { behavior: "deny", message: "Strict Project Isolation denied an operation outside the Orchestrator routine-operation contract." },
  ]);
});

test("strictly isolated Claude Orchestrators auto-deny commands outside the routine contract", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: true },
  });
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (value: string) => writes.push(value) } };
  h.feed({
    type: "control_request",
    request_id: "strict-forbidden",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "git push origin main" } },
  });
  assert.deepEqual(h.events, []);
  assert.match(JSON.parse(writes[0]!).response.response.message, /Strict Project Isolation/);
});

test("an Orchestrator with independent provider permissions keeps the routine-operation contract", () => {
  // The launch policy is the role signal (protocol v160): a non-strict Claude Orchestrator that
  // kept its ordinary permission mode still auto-authorizes routine coordination. Everything else
  // keeps the selected mode's own behavior — and Accept Edits blocks what it does not allow
  // instead of escalating it, so the supplemented channel must not mint a card the mode would
  // never have produced (#1305).
  const h = makeHarness({
    config: { permissionMode: "acceptEdits" },
    orchestrator: { strictProjectIsolation: false, issueNumbers: [1209] },
  });
  const writes: string[] = [];
  attachLaunchedChild(h, writes);
  h.feed({
    type: "control_request",
    request_id: "routine-claim",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: {
      command: "gh issue edit 1209 --add-assignee @me",
    } },
  });
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0]!).response.response.behavior, "allow");
  assert.equal(h.events.length, 0, "a routine coordination command never becomes an approval card");
  h.feed({
    type: "control_request",
    request_id: "ordinary-edit",
    request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/tmp/work/notes.md", content: "plan" } },
  });
  const message = "Claude permission mode acceptEdits does not authorize this operation, and it is outside the Orchestrator routine-operation contract. Only that contract is added in a fixed-rule mode; a different provider permission mode is a human decision.";
  assert.deepEqual(writes.slice(1).map((value) => JSON.parse(value)), [{
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "ordinary-edit",
      response: { behavior: "deny", message },
    },
  }]);
  assert.deepEqual(h.stderr, [`Write was refused. ${message}`]);
  assert.equal(h.events.length, 0,
    "the fixed rule blocks what it does not allow rather than escalating it to a human");
});

/**
 * Attach a child the way a spawn does. The handler answers for the argv the RUNNING child was
 * launched with, so the supplement is bound here from the same configuration the launch reads —
 * never recomputed per request, which is what lets a deferred config change diverge.
 */
function attachLaunchedChild(h: Harness, writes: string[]): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const driver = h.driver as any;
  driver.child = { stdin: { write: (value: string) => writes.push(value) } };
  driver.launchedRoutineControlChannelMode = driver.routineControlChannelMode();
}

/** One routine claim, fed to an Orchestrator in whichever permission mode the case names. */
function feedOrchestratorRoutineCommand(permissionMode: string): { writes: string[]; events: unknown[] } {
  const h = makeHarness({
    config: { permissionMode },
    orchestrator: { strictProjectIsolation: false, issueNumbers: [1305] },
  });
  const writes: string[] = [];
  attachLaunchedChild(h, writes);
  h.feed({
    type: "control_request",
    request_id: `routine-${permissionMode}`,
    request: { subtype: "can_use_tool", tool_name: "Bash", input: {
      command: "gh issue view 1305 --json number,title,state",
    } },
  });
  return { writes, events: h.events };
}

test("the routine-operation contract authorizes the same command in a fixed-rule and a channel mode", () => {
  // The bug in #1305: only `default`/`auto` carried the runner's control channel, so the semantic
  // classifier could not run under a fixed rule and the same routine inspection was refused there
  // with "This command requires approval". Both launches now reach the same verdict.
  for (const mode of ["acceptEdits", "auto"]) {
    const { writes, events } = feedOrchestratorRoutineCommand(mode);
    assert.equal(writes.length, 1, `${mode}: the request is answered by the runner`);
    assert.deepEqual(JSON.parse(writes[0]!).response.response, {
      behavior: "allow",
      updatedInput: { command: "gh issue view 1305 --json number,title,state" },
    }, `${mode}: routine coordination is authorized`);
    assert.deepEqual(events, [], `${mode}: routine coordination never becomes an approval card`);
  }
});

test("a supplemented fixed rule adds nothing beyond the routine-operation contract", () => {
  const h = makeHarness({
    config: { permissionMode: "acceptEdits" },
    orchestrator: { strictProjectIsolation: false, issueNumbers: [1305] },
  });
  const writes: string[] = [];
  attachLaunchedChild(h, writes);
  // A build is ordinary project work, not campaign coordination: Accept Edits refuses it headlessly
  // today, and the supplemented channel returns that same refusal instead of an approval card.
  h.feed({
    type: "control_request",
    request_id: "beyond-contract",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pnpm build" } },
  });
  const response = JSON.parse(writes[0]!).response.response;
  assert.equal(response.behavior, "deny");
  assert.match(response.message, /acceptEdits/);
  assert.match(response.message, /human decision/);
  assert.deepEqual(h.events, [], "the mode's block is not escalated into a new approval path");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal((h.driver as any).pendingApprovals.size, 0, "nothing is parked waiting for a human");
});

test("a supplemented fixed rule still surfaces the Orchestrator's typed human question", () => {
  const h = makeHarness({
    config: { permissionMode: "acceptEdits" },
    orchestrator: { strictProjectIsolation: false, issueNumbers: [1305] },
  });
  const writes: string[] = [];
  attachLaunchedChild(h, writes);
  h.feed({
    type: "control_request",
    request_id: "campaign-question",
    request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{
      question: "Merge the pull request?",
      header: "Merge",
      options: [{ label: "Merge" }, { label: "Not yet" }],
    }] } },
  });
  assert.deepEqual(writes, [], "a question waits for its answer instead of being refused");
  assert.equal(h.events[0]?.kind, "question_request");
});

test("an unverified approval channel withholds the fixed-rule supplement", () => {
  const h = makeHarness({
    config: { permissionMode: "acceptEdits" },
    orchestrator: { strictProjectIsolation: false, issueNumbers: [1305] },
    capabilities: {
      models: [], effortLevels: [], slashCommands: [], supportsImages: false,
      supportsApprovals: false, permissionModes: ["acceptEdits"],
    },
  });
  const writes: string[] = [];
  attachLaunchedChild(h, writes);
  h.feed({
    type: "control_request",
    request_id: "unverified-channel",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pnpm build" } },
  });
  assert.deepEqual(writes, [], "no supplement means no runner-owned refusal");
  assert.equal(h.events[0]?.kind, "permission_request");
});

test("an ordinary Claude session's fixed rule is never supplemented", () => {
  const h = makeHarness({ config: { permissionMode: "acceptEdits" } });
  const writes: string[] = [];
  attachLaunchedChild(h, writes);
  // Without the role there is no control channel to answer on, so a request that arrives anyway
  // (a channel mode, or a managed-worktree mediation) keeps the ordinary approval path.
  h.feed({
    type: "control_request",
    request_id: "ordinary-session",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "gh issue view 1305" } },
  });
  assert.deepEqual(writes, []);
  assert.equal(h.events[0]?.kind, "permission_request");
});

test("strictly isolated Claude Orchestrators still surface typed human questions", () => {
  const h = makeHarness({
    config: { permissionMode: "orchestrator" },
    orchestrator: { strictProjectIsolation: true, issueNumbers: [1209] },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: () => {} } };
  h.feed({
    type: "control_request",
    request_id: "strict-question",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      input: {
        questions: [{ question: "Merge the pull request?", header: "Merge", multiSelect: false,
          options: [{ label: "Wait", description: "Do not merge yet." }] }],
      },
    },
  });
  assert.equal(h.events[0]?.kind, "question_request");
});

test("ordinary Claude sessions do not use the Orchestrator auto-authorization contract", () => {
  const command = "for n in 1209 1210; do gh issue view $n; done";
  const h = makeHarness();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: () => {} } };
  h.feed({
    type: "control_request",
    request_id: "scoped-loop",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command } },
  });
  assert.equal(h.events[0]?.kind, "permission_request");
});

test("control_request without a description falls back to the tool input in the title (MCP card legibility)", () => {
  const h = makeHarness();
  // MCP tools (mcp__manager__*) are not guaranteed a description — without the fallback the
  // card would read just the tool name, making Allow/Reject a blind decision.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: () => {} } };
  const r = h.feed({
    type: "control_request",
    request_id: "req-mcp",
    request: {
      subtype: "can_use_tool",
      tool_name: "mcp__manager__create_session",
      input: { runnerId: "r1", agentId: "claude-code", prompt: "fix the flaky discovery test" },
    },
  });
  assert.equal(r, null);
  const ev = h.events[0]!;
  assert.equal(ev.kind, "permission_request");
  if (ev.kind !== "permission_request") return;
  assert.ok(ev.title.startsWith("mcp__manager__create_session: "), ev.title);
  assert.ok(ev.title.includes('"runnerId"'), "the input JSON rides the title");
  // tool name + ": " + 80-char truncation (+ ellipsis)
  assert.ok(ev.title.length <= "mcp__manager__create_session: ".length + 81, ev.title);
});

test("control_request with a description keeps the existing description-based title", () => {
  const h = makeHarness();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: () => {} } };
  h.feed({
    type: "control_request",
    request_id: "req-desc",
    request: { subtype: "can_use_tool", tool_name: "Write", description: "notes.md", input: { file_path: "notes.md" } },
  });
  const ev = h.events[0]!;
  if (ev.kind !== "permission_request") return assert.fail("expected a permission_request");
  assert.equal(ev.title, "Write: notes.md");
});

test("control_request with a non-permission subtype is auto-declined loudly (drift canary)", () => {
  const h = makeHarness();
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (s: string) => writes.push(s) } };
  const r = h.feed({ type: "control_request", request_id: "x", request: { subtype: "something_else" } });
  assert.equal(r, null);
  assert.equal(h.events.length, 0, "no permission_request for an unknown ask");
  assert.ok(
    h.stderr.some((s) => s.includes("unrecognized control_request")),
    "canary surfaced on stderr",
  );
  const frame = JSON.parse(writes[0]!);
  assert.deepEqual(frame, {
    type: "control_response",
    response: { subtype: "error", request_id: "x", error: "unsupported control request" },
  });
});

test("a control_request surfacing after process exit is dropped (no phantom card for a dead process)", () => {
  const h = makeHarness();
  // The close handler nulls child before the trailing-line flush — an ask parsed then is
  // unanswerable and must not mint a card or repopulate the just-cleared map.
  const r = h.feed({
    type: "control_request",
    request_id: "req-late",
    request: { subtype: "can_use_tool", tool_name: "Bash", description: "ls", input: {} },
  });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal((h.driver as any).pendingApprovals.size, 0);
});

test("control_request without a string request_id is ignored entirely (no write, no event)", () => {
  const h = makeHarness();
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (s: string) => writes.push(s) } };
  const r = h.feed({ type: "control_request", request: { subtype: "something_else" } });
  assert.equal(r, null);
  assert.equal(h.events.length, 0);
  assert.equal(writes.length, 0);
});

/* ------------------- resolvePermission delivery contract ------------------ */

function askThenChild(h: Harness): string[] {
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (s: string) => writes.push(s) } };
  h.feed({
    type: "control_request",
    request_id: "req-1",
    request: { subtype: "can_use_tool", tool_name: "Bash", description: "ls", input: { command: "ls" } },
  });
  return writes;
}

test("resolvePermission('allow') writes the exact control_response with the stashed input verbatim and returns true", () => {
  const h = makeHarness();
  const writes = askThenChild(h);
  assert.equal(h.driver.resolvePermission("req-1", "allow"), true);
  const frame = JSON.parse(writes[0]!);
  assert.deepEqual(frame, {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "req-1",
      response: { behavior: "allow", updatedInput: { command: "ls" } },
    },
  });
  assert.ok(writes[0]!.endsWith("\n"), "JSONL frame");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal((h.driver as any).pendingApprovals.has("req-1"), false, "ask consumed");
});

test("resolvePermission('deny') writes the deny message and returns true; deny does not end the turn", () => {
  const h = makeHarness();
  const writes = askThenChild(h);
  assert.equal(h.driver.resolvePermission("req-1", "deny"), true);
  const frame = JSON.parse(writes[0]!);
  assert.deepEqual(frame.response.response, { behavior: "deny", message: "The user declined this tool call." });
});

test("a Full Control policy tool decline says Wollipog declined it under Full Control, never the user (#4063)", () => {
  const h = makeHarness();
  const writes = askThenChild(h);
  assert.equal(h.driver.resolvePermission("req-1", "deny", { policy: "full_control", basis: "git_execution_without_bounded_effect_proof" }), true);
  const response = JSON.parse(writes[0]!).response.response;
  assert.equal(response.behavior, "deny");
  assert.equal(response.message, fullControlAutomaticResponseText("tool", { policy: "full_control", basis: "git_execution_without_bounded_effect_proof" }));
  assert.match(response.message, /Wollipog declined this tool call automatically under the campaign's Full Control policy \(Git Commands Without Bounded Effect Proof\)\. No person saw it/);
  assert.doesNotMatch(response.message, /\buser\b/i);
});

test("a Full Control decline never turns an allow into a deny", () => {
  const h = makeHarness();
  const writes = askThenChild(h);
  assert.equal(h.driver.resolvePermission("req-1", "allow", { policy: "full_control" }), true);
  assert.deepEqual(JSON.parse(writes[0]!).response.response, { behavior: "allow", updatedInput: { command: "ls" } });
});

function questionThenChild(h: Harness, requestId: string): string[] {
  const writes: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = { stdin: { write: (s: string) => writes.push(s) } };
  h.feed({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [
      { question: "Proceed?", header: "Proceed", multiSelect: false, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }] },
    ] } },
  });
  return writes;
}

test("a person's question dismissal still says the user dismissed it", () => {
  const h = makeHarness();
  const writes = questionThenChild(h, "q-person");
  assert.equal(h.driver.answerQuestion("q-person", {}, "dismiss"), true);
  assert.deepEqual(JSON.parse(writes[0]!).response.response, { behavior: "deny", message: "The user dismissed the question." });
});

test("every Full Control root question dismissal carries the guidance in its own result, not only the first (#4063)", () => {
  const h = makeHarness();
  const first = questionThenChild(h, "q-1");
  assert.equal(h.driver.answerQuestion("q-1", {}, "dismiss", { policy: "full_control", basis: "root_questions" }), true);
  const second = questionThenChild(h, "q-2");
  assert.equal(h.driver.answerQuestion("q-2", {}, "dismiss", { policy: "full_control", basis: "root_questions" }), true);
  for (const writes of [first, second]) {
    const response = JSON.parse(writes[0]!).response.response;
    assert.equal(response.behavior, "deny");
    assert.match(response.message, /^\[Wollipog Full Control\] Wollipog dismissed this question automatically under the campaign's Full Control policy \(Root Questions\)\. No person saw it, and none of its options was chosen\./);
    assert.match(response.message, /resolve_descendant_workflow_decision/);
    assert.doesNotMatch(response.message, /\buser\b/i);
  }
});

test("a Full Control dismissal never answers a submitted question", () => {
  const h = makeHarness();
  const writes = questionThenChild(h, "q-submit");
  assert.equal(h.driver.answerQuestion("q-submit", { "Proceed?": "Yes" }, "submit", { policy: "full_control" }), true);
  assert.equal(JSON.parse(writes[0]!).response.response.behavior, "allow");
});

test("resolvePermission returns false for an unknown requestId and writes nothing", () => {
  const h = makeHarness();
  const writes = askThenChild(h);
  assert.equal(h.driver.resolvePermission("nope", "allow"), false);
  assert.equal(writes.length, 0);
});

test("resolvePermission returns false when the child is gone (exited before the click)", () => {
  const h = makeHarness();
  askThenChild(h);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = null;
  assert.equal(h.driver.resolvePermission("req-1", "allow"), false);
});

test("resolvePermission returns false when the stdin write throws (dead pipe), swallowing the error", () => {
  const h = makeHarness();
  askThenChild(h);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (h.driver as any).child = {
    stdin: {
      write: () => {
        throw new Error("EPIPE");
      },
    },
  };
  assert.equal(h.driver.resolvePermission("req-1", "allow"), false);
});

test("claudePermissionArgs: 'default' uses the stdio prompt tool and names the mode explicitly (#3849)", () => {
  const { interactive, args } = claudePermissionArgs("default");
  assert.equal(interactive, true);
  assert.deepEqual(args, ["--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--permission-mode", "default"]);
  // Left to itself, Claude Code 2.1.296 starts an auto-capable model in `auto`: an Ask session must
  // never depend on the CLI's own starting mode.
  assert.equal(args.filter((arg) => arg === "--permission-mode").length, 1);
});

test("an Ask session's new, resumed and mode-switched spawns all pass --permission-mode default (#3849)", { timeout: 20_000 }, async () => {
  const modesOf = (launch: any) => {
    const args = launch.args as string[];
    return args.flatMap((arg, index) => arg === "--permission-mode" ? [args[index + 1]] : []);
  };
  const harness = (persistent: "0" | "1", permissionMode: string) => {
    const children: any[] = [];
    const launches: any[] = [];
    const driver = new ClaudeCodeDriver(
      { ...baseOpts, env: { [CLAUDE_PERSISTENT_FLAG]: persistent }, config: { permissionMode } },
      noopCb,
      {
        spawn: (opts: any) => { launches.push(opts); const child = fakeProcess(); children.push(child); return child; },
        kill: () => {},
      } as any,
    );
    return { driver, children, launches };
  };
  const finish = async (child: any, turn: Promise<unknown>, close: boolean) => {
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    if (close) child.emit("close", 0);
    assert.equal(await turn, "end_turn");
  };

  // One-shot: a new session, then a resumed turn, each a fresh spawn.
  const oneShot = harness("0", "default");
  for (const text of ["first", "second"]) {
    const turn = oneShot.driver.prompt(text);
    await nextTask();
    await finish(oneShot.children.at(-1), turn, true);
  }
  oneShot.driver.dispose();
  assert.equal(oneShot.launches.length, 2);
  assert.ok((oneShot.launches[0].args as string[]).includes("--session-id"));
  assert.ok((oneShot.launches[1].args as string[]).includes("--resume"));
  for (const launch of oneShot.launches) assert.deepEqual(modesOf(launch), ["default"]);

  // Persistent: a switch to Ask restarts the transport with --resume, which must name the mode too.
  const persistent = harness("1", "acceptEdits");
  const first = persistent.driver.prompt("one");
  await nextTask();
  await finish(persistent.children[0], first, false);
  persistent.driver.setConfig({ permissionMode: "default" });
  const second = persistent.driver.prompt("two");
  await nextTask();
  persistent.children[0].emit("close", 0);
  await nextTask();
  assert.equal(persistent.launches.length, 2);
  assert.deepEqual(modesOf(persistent.launches[0]), ["acceptEdits"]);
  assert.ok((persistent.launches[1].args as string[]).includes("--resume"));
  assert.deepEqual(modesOf(persistent.launches[1]), ["default"]);
  await finish(persistent.children[1], second, false);
  persistent.driver.dispose();
});

test("every interactive and fixed-rule launch names its permission mode, so none inherits the CLI's own (#3849)", () => {
  for (const mode of ["default", "auto", "acceptEdits", "plan", "bypassPermissions", "dontAsk"]) {
    for (const hasImages of [false, true]) {
      for (const routine of [false, true]) {
        const { args } = claudePermissionArgs(mode, hasImages, routine);
        const index = args.indexOf("--permission-mode");
        assert.ok(index >= 0, `${mode} (images=${hasImages}, routine=${routine}) passes --permission-mode`);
        assert.equal(args[index + 1], mode);
      }
    }
  }
});

test("a managed worktree WITHOUT the guard still narrows every non-plan mode to runner review", () => {
  // The fail-safe branch (#1256): when the managed-worktree guard hook cannot be provisioned, the
  // runner's stdio control channel is the only place the veto can see a command, so every
  // non-plan mode is mediated to interactive `default`.
  assert.equal(protectedClaudePermissionMode("plan", true), "plan");
  assert.equal(protectedClaudePermissionMode("acceptEdits", true), "default");
  assert.equal(protectedClaudePermissionMode("auto", true), "default");
  assert.equal(protectedClaudePermissionMode("bypassPermissions", true), "default");
  assert.equal(protectedClaudePermissionMode("dontAsk", true), "default");
  assert.equal(protectedClaudePermissionMode("bypassPermissions", false), "bypassPermissions");
});

test("a managed worktree WITH the guard keeps the selected mode (issue #1313)", () => {
  // The guard hook enforces the veto for every Bash call in every mode, so there is nothing left
  // for the mode replacement to protect. See claude-code-managed-worktree.test.ts for the argv.
  for (const mode of ["plan", "auto", "acceptEdits", "bypassPermissions", "dontAsk", "default"]) {
    assert.equal(protectedClaudePermissionMode(mode, true, true), mode);
    assert.equal(protectedClaudePermissionMode(mode, false, false), mode);
  }
});

test("claudePermissionArgs: 'auto' is interactive AND passes --permission-mode auto (classifier + UI escalation)", () => {
  const { interactive, args } = claudePermissionArgs("auto");
  assert.equal(interactive, true);
  // stdio prompt tool so blocked actions escalate to the UI instead of aborting the -p run
  assert.ok(args.includes("--permission-prompt-tool") && args.includes("stdio"));
  // and the classifier mode itself
  const i = args.indexOf("--permission-mode");
  assert.ok(i >= 0 && args[i + 1] === "auto");
});

test("claudePermissionArgs: fixed-rule modes are non-interactive, just --permission-mode <mode>", () => {
  for (const mode of ["acceptEdits", "plan", "bypassPermissions"]) {
    const { interactive, streamInput, args } = claudePermissionArgs(mode);
    assert.equal(interactive, false, `${mode} is non-interactive`);
    assert.equal(streamInput, false, `${mode} without images uses plain-text stdin`);
    assert.deepEqual(args, ["--permission-mode", mode]);
  }
});

test("claudePermissionArgs: a fixed-rule mode WITH images switches to stream-json input", () => {
  const { interactive, streamInput, args } = claudePermissionArgs("acceptEdits", true);
  assert.equal(interactive, false); // still no approvals
  assert.equal(streamInput, true); // but images must ride as content blocks
  assert.deepEqual(args, ["--input-format", "stream-json", "--permission-mode", "acceptEdits"]);
});

test("claudePermissionArgs: interactive modes always stream input", () => {
  assert.equal(claudePermissionArgs("default").streamInput, true);
  assert.equal(claudePermissionArgs("auto", true).streamInput, true);
});

test("claudePermissionArgs: a supplemented fixed rule keeps its mode AND gains the stdio channel", () => {
  for (const mode of ["acceptEdits", "plan", "bypassPermissions", "dontAsk"]) {
    const { interactive, streamInput, args } = claudePermissionArgs(mode, false, true);
    assert.equal(interactive, true, `${mode} answers control requests`);
    assert.equal(streamInput, true, `${mode} delivers the prompt as a stream-json message`);
    assert.deepEqual(args,
      ["--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--permission-mode", mode],
      "the selected fixed rule still decides everything it can decide itself");
  }
  // Images change nothing: the supplemented launch already streams its input.
  assert.deepEqual(claudePermissionArgs("acceptEdits", true, true).args,
    claudePermissionArgs("acceptEdits", false, true).args);
});

test("claudePermissionArgs: the channel-mode launches are unchanged by the supplement flag", () => {
  for (const mode of ["default", "auto"]) {
    assert.deepEqual(claudePermissionArgs(mode, false, true), claudePermissionArgs(mode));
  }
});

test("claudeRoutineControlChannelMode: only a structured Orchestrator's fixed rule is supplemented", () => {
  for (const mode of ["acceptEdits", "plan", "bypassPermissions", "dontAsk"]) {
    assert.equal(claudeRoutineControlChannelMode(mode, true), mode);
    assert.equal(claudeRoutineControlChannelMode(mode, false), null,
      "an ordinary session is governed by the mode the user chose, and nothing else");
  }
  for (const mode of ["default", "auto"]) {
    assert.equal(claudeRoutineControlChannelMode(mode, true), null,
      "a channel mode already reaches the routine-operation contract");
  }
});

test("buildClaudeUserMessage: text + base64 image content blocks (Messages API shape)", () => {
  const msg = buildClaudeUserMessage("look at this", [{ mimeType: "image/png", data: "AAAA" }]);
  assert.equal(msg.type, "user");
  assert.deepEqual(msg.message.content, [
    { type: "text", text: "look at this" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
  ]);
});

test("buildClaudeUserMessage: image-only (no text) omits the empty text block", () => {
  const msg = buildClaudeUserMessage("", [{ mimeType: "image/jpeg", data: "ZZ" }]);
  assert.deepEqual(msg.message.content, [
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "ZZ" } },
  ]);
});

test("buildClaudeUserMessage: never produces empty content (falls back to an empty text block)", () => {
  assert.deepEqual(buildClaudeUserMessage("", []).message.content, [{ type: "text", text: "" }]);
});

test("buildClaudeUserMessage: optional UUID is top-level replay correlation metadata", () => {
  assert.equal(buildClaudeUserMessage("steer", [], "provider-uuid").uuid, "provider-uuid");
});

test("normalizeQuestions maps AskUserQuestion input, keying ids by question text", () => {
  const qs = normalizeQuestions({
    questions: [
      {
        question: "Which language?",
        header: "Language",
        multiSelect: false,
        options: [
          { label: "TypeScript", description: "Node.js" },
          { label: "Python" },
        ],
      },
      { question: "", options: [] }, // dropped: empty question
      { question: "Pick features", multiSelect: true, options: [{ label: "Auth" }, { label: "API" }] },
    ],
  });
  assert.equal(qs.length, 2);
  assert.equal(qs[0]!.id, "Which language?");
  assert.equal(qs[0]!.header, "Language");
  assert.deepEqual(qs[0]!.options.map((o) => o.label), ["TypeScript", "Python"]);
  assert.equal(qs[1]!.multiSelect, true);
});

test("normalizeQuestions tolerates malformed input", () => {
  assert.deepEqual(normalizeQuestions(null), []);
  assert.deepEqual(normalizeQuestions({}), []);
  assert.deepEqual(normalizeQuestions({ questions: "nope" }), []);
  const custom = normalizeQuestions({ questions: [{ question: "Choose features or add another",
    multiSelect: true, allowOther: true, options: [{ label: "Audit" }] }] });
  assert.equal(custom.length, 1);
  assert.equal(custom[0]!.multiSelect, true);
});

test("renderApprovalInput shows the command for Bash and path+content for Write, bounded", () => {
  assert.equal(renderApprovalInput("Bash", { command: "rm -rf build" }), "rm -rf build");
  assert.equal(
    renderApprovalInput("Write", { file_path: "/repo/a.ts", content: "export {}" }),
    "/repo/a.ts\n---\nexport {}",
  );
  const big = renderApprovalInput("Bash", { command: "x".repeat(5000) })!;
  assert.ok(big.length <= 2001, `bounded (got ${big.length})`);
  assert.equal(renderApprovalInput("Whatever", null), undefined);
  assert.ok(renderApprovalInput("Other", { a: 1 })!.includes('"a": 1'));
});

test("approvalScopeContext extracts only bounded structured path/network/branch selectors", () => {
  assert.deepEqual(approvalScopeContext({
    file_path: "/repo/a.ts",
    url: "https://api.example.com/v1",
    branch_name: "feature/x",
  }), {
    path: "/repo/a.ts",
    network: "https://api.example.com/v1",
    branch: "feature/x",
  });
  assert.equal(approvalScopeContext({ path: "x".repeat(2000) }).path?.length, 1025);
  assert.deepEqual(approvalScopeContext("free form"), {});
});

test("normalizeQuestions rejects duplicate question text (the answer map can't represent both)", () => {
  const qs = normalizeQuestions({
    questions: [
      { question: "Pick one", options: [{ label: "A" }] },
      { question: "Pick one", header: "Other", options: [{ label: "B" }] },
    ],
  });
  assert.deepEqual(qs, []);
});

test("normalizeQuestions rejects the whole ask when any question has zero valid options", () => {
  const qs = normalizeQuestions({
    questions: [
      { question: "Answerable", options: [{ label: "A" }] },
      { question: "Unanswerable", options: [] },
    ],
  });
  assert.deepEqual(qs, [], "one option-less question poisons the ask (deny, not an unanswerable card)");
});

test("parent_tool_use_id is carried onto subagent events; absent for top-level", () => {
  const h = makeHarness();
  // Top-level assistant tool_use: no parentToolUseId key.
  h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "task1", name: "Task", input: {} }] } });
  const top = h.events.find((e) => e.kind === "tool_call") as Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal("parentToolUseId" in top, false, "a top-level call carries no parent");
  assert.equal(top.toolKind, "agent");

  // A subagent assistant message + tool_use tagged with the Task's id.
  h.feed({
    type: "assistant",
    parent_tool_use_id: "task1",
    message: { content: [{ type: "tool_use", id: "grep1", name: "Grep", input: { pattern: "x" } }] },
  });
  const child = h.events.find(
    (e) => e.kind === "tool_call" && (e as { toolCallId?: string }).toolCallId === "grep1",
  ) as Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal(child.parentToolUseId, "task1");

  // A subagent tool_result → tool_call_update carries the parent too.
  h.feed({
    type: "user",
    parent_tool_use_id: "task1",
    message: { content: [{ type: "tool_result", tool_use_id: "grep1", content: "found" }] },
  });
  const upd = h.events.find((e) => e.kind === "tool_call_update") as Extract<SessionEventPayload, { kind: "tool_call_update" }>;
  assert.equal(upd.parentToolUseId, "task1");

  // A null parent_tool_use_id (top-level, explicit) yields no key.
  h.feed({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "read1", name: "Read", input: {} }] } });
  const top2 = h.events.find((e) => e.kind === "tool_call" && (e as { toolCallId?: string }).toolCallId === "read1") as Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal("parentToolUseId" in top2, false);
});

test("agent spawn carries only a bounded structured role and excludes task prose", () => {
  const h = makeHarness();
  h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "task-safe", name: "Task", input: {
    description: "  Audit\u0000   child  ", subagent_type: "reviewer", prompt: "private prompt must not become identity",
  } }] } });
  const tool = h.events.find((event) => event.kind === "tool_call" && event.toolCallId === "task-safe") as
    Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal(tool.subagentName, undefined);
  assert.equal(tool.subagentRole, "reviewer");

  const generic = makeHarness();
  generic.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "task-generic", name: "Task", input: {
    prompt: "still private",
  } }] } });
  const genericTool = generic.events.find((event) => event.kind === "tool_call" && event.toolCallId === "task-generic") as
    Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal(genericTool.subagentName, undefined);
  assert.equal(genericTool.subagentRole, undefined);
});

test("partial and full Task records emit compatible observations for the same spawn", () => {
  const h = makeHarness();
  h.feed({
    type: "stream_event",
    event: {
      type: "content_block_start",
      content_block: { type: "tool_use", id: "task-combined", name: "Task" },
    },
  });
  h.feed({ type: "assistant", message: { content: [{
    type: "tool_use",
    id: "task-combined",
    name: "Task",
    input: {
      description: "private task prose",
      prompt: "private prompt",
      subagent_type: "reviewer",
    },
  }] } });

  const observations = h.events.filter((event) =>
    event.kind === "tool_call" && event.toolCallId === "task-combined",
  ) as Extract<SessionEventPayload, { kind: "tool_call" }>[];
  assert.equal(observations.length, 2);
  assert.deepEqual(observations.map((event) => ({
    status: event.status,
    name: event.subagentName,
    role: event.subagentRole,
  })), [
    { status: "pending", name: undefined, role: undefined },
    { status: "in_progress", name: undefined, role: "reviewer" },
  ]);
});

test("parented assistant message usage emits a subagent token rollup without duplicating top-level usage", () => {
  const h = makeHarness();
  h.feed({
    type: "assistant",
    parent_tool_use_id: "task1",
    message: { content: [], usage: { input_tokens: 9, output_tokens: 4, cache_read_input_tokens: 2 } },
  });
  assert.deepEqual(h.events, [{
    kind: "token_usage",
    inputTokens: 9,
    outputTokens: 4,
    cachedInputTokens: 2,
    parentToolUseId: "task1",
  }]);

  const top = makeHarness();
  top.feed({ type: "assistant", message: { content: [], usage: { input_tokens: 99, output_tokens: 99 } } });
  assert.deepEqual(top.events, [], "the terminal result remains authoritative for top-level usage");
});

test("stream_event deltas + TodoWrite/Edit carry the subagent parent", () => {
  const h = makeHarness();
  // Streaming text + thinking + a tool_use start, all inside a subagent.
  h.feed({ type: "stream_event", parent_tool_use_id: "task1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } } });
  h.feed({ type: "stream_event", parent_tool_use_id: "task1", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } } });
  h.feed({ type: "stream_event", parent_tool_use_id: "task1", event: { type: "content_block_start", content_block: { type: "tool_use", id: "g1", name: "Grep" } } });
  const msg = h.events.find((e) => e.kind === "agent_message") as Extract<SessionEventPayload, { kind: "agent_message" }>;
  const th = h.events.find((e) => e.kind === "agent_thought") as Extract<SessionEventPayload, { kind: "agent_thought" }>;
  const call = h.events.find((e) => e.kind === "tool_call") as Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal(msg.parentToolUseId, "task1");
  assert.equal(th.parentToolUseId, "task1");
  assert.equal(call.parentToolUseId, "task1");

  // A subagent TodoWrite → plan carries the parent; a subagent Edit → file_edit too.
  const h2 = makeHarness();
  h2.feed({
    type: "assistant",
    parent_tool_use_id: "task1",
    message: { content: [{ type: "tool_use", id: "td", name: "TodoWrite", input: { todos: [{ content: "x", status: "pending" }] } }] },
  });
  const plan = h2.events.find((e) => e.kind === "plan") as Extract<SessionEventPayload, { kind: "plan" }>;
  assert.equal(plan.parentToolUseId, "task1");

  h2.feed({
    type: "assistant",
    parent_tool_use_id: "task1",
    message: { content: [{ type: "tool_use", id: "ed", name: "Edit", input: { file_path: "/repo/a.ts" } }] },
  });
  const fe = h2.events.find((e) => e.kind === "file_edit") as Extract<SessionEventPayload, { kind: "file_edit" }>;
  assert.equal(fe.parentToolUseId, "task1");
});

test("empty-string parent_tool_use_id omits the key (treated as top-level)", () => {
  const h = makeHarness();
  h.feed({ type: "assistant", parent_tool_use_id: "", message: { content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] } });
  const call = h.events.find((e) => e.kind === "tool_call") as Extract<SessionEventPayload, { kind: "tool_call" }>;
  assert.equal("parentToolUseId" in call, false);
});

test("the turn's model rides on its usage: assistant records name it, the result inherits it", () => {
  const h = makeHarness();
  h.feed({ type: "assistant", message: { model: "claude-fable-5-1", content: [{ type: "text", text: "hi" }] } });
  h.feed({
    type: "assistant",
    parent_tool_use_id: "task-1",
    message: { model: "claude-haiku-4-5", content: [], usage: { input_tokens: 9, output_tokens: 4, cache_read_input_tokens: 2 } },
  });
  h.feed({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.02, usage: { input_tokens: 100, output_tokens: 42 } });
  const usage = h.events.filter((event) => event.kind === "token_usage") as Array<Extract<SessionEventPayload, { kind: "token_usage" }>>;
  assert.equal(usage.length, 2);
  assert.equal(usage[0]!.model, "claude-haiku-4-5", "a subagent record keeps its own model");
  assert.equal(usage[0]!.parentToolUseId, "task-1");
  assert.equal(usage[1]!.model, "claude-fable-5-1", "the top-level result carries the last top-level assistant model");
  assert.equal(usage[1]!.costUsd, 0.02);
});

test("Claude result.modelUsage publishes the effective context window and last request occupancy", () => {
  const h = makeHarness();
  const haiku = { inputTokens: 899, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 200_000 };
  h.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5[1m]" });
  h.feed({
    type: "assistant",
    message: { model: "claude-opus-5", usage: { input_tokens: 2, cache_creation_input_tokens: 10_009, cache_read_input_tokens: 10_126, output_tokens: 4 } },
  });
  // A subagent's record must not overwrite the top-level gauge.
  h.feed({
    type: "assistant",
    parent_tool_use_id: "task-1",
    message: { model: "claude-haiku-4-5-20251001", usage: { input_tokens: 50_000, cache_read_input_tokens: 0, output_tokens: 1 } },
  });
  h.feed({
    type: "result",
    subtype: "success",
    usage: { input_tokens: 2, output_tokens: 4 },
    modelUsage: {
      "claude-haiku-4-5-20251001": haiku,
      "claude-opus-5[1m]": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 10_126, cacheCreationInputTokens: 10_009, contextWindow: 1_000_000 },
    },
  });
  assert.deepEqual(h.contextUsage, [{ contextTokensUsed: 20_137, contextWindow: 1_000_000 }]);

  // Without a resolved-model match the window comes from the sole entry sharing the turn model's
  // base; an ambiguous or absent match publishes nothing rather than a guess.
  assert.equal(claudeEffectiveContextWindow({ "claude-sonnet-5": { contextWindow: 1_000_000 } }, null, "claude-sonnet-5[1m]"), 1_000_000);
  assert.equal(claudeEffectiveContextWindow({ "claude-haiku-4-5-20251001": haiku }, "claude-sonnet-5", "claude-sonnet-5"), null);
  assert.equal(claudeEffectiveContextWindow({}, "claude-sonnet-5", null), null);
  assert.equal(claudeEffectiveContextWindow(undefined, "claude-sonnet-5", null), null);
  assert.equal(claudeEffectiveContextWindow({ "claude-opus-5[1m]": { contextWindow: "1m" } }, "claude-opus-5[1m]", null), null);

  // Occupancy counts every input bucket of the request Claude just sent and ignores synthetic
  // error records, which carry zeros.
  assert.equal(claudeContextOccupancy({ model: "<synthetic>", usage: { input_tokens: 0, cache_read_input_tokens: 0 } }), null);
  assert.equal(claudeContextOccupancy({ model: "claude-opus-5", usage: { input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 900 } }), 10);
  assert.equal(claudeContextOccupancy({ model: "claude-opus-5" }), null);
});

const OAUTH_REFUSAL = "Failed to refresh OAuth token: another Claude Code process is refreshing it or " +
  "exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other " +
  "Claude Code processes or sign in again";

test("Claude forwards the provider's account of an error result instead of an empty turn", () => {
  const h = makeHarness();
  h.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5" });
  // A synthetic record carries no stream deltas, so its text reaches the UI through nothing else.
  h.feed({
    type: "assistant",
    message: { id: "msg_synth", model: "<synthetic>", content: [{ type: "text", text: OAUTH_REFUSAL }], usage: { input_tokens: 0 } },
  });
  const stop = h.feed({
    type: "result",
    subtype: "success",
    is_error: true,
    result: OAUTH_REFUSAL,
    usage: {},
    duration_ms: 6_701,
  });
  assert.equal(stop, "refusal");
  const errors = h.events.filter((event) => event.kind === "error");
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as { message: string }).message, OAUTH_REFUSAL);
  // The same text has to reach the durable receipt, or the automation still settles on a stop reason.
  assert.equal(h.driver.lastTurnError(), OAUTH_REFUSAL);
});

test("Claude falls back to the synthetic message when an error result carries no text", () => {
  const h = makeHarness();
  h.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5" });
  h.feed({ type: "assistant", message: { id: "msg_synth", model: "<synthetic>", content: [{ type: "text", text: OAUTH_REFUSAL }] } });
  assert.equal(h.feed({ type: "result", subtype: "error_during_execution", usage: {} }), "refusal");
  const errors = h.events.filter((event) => event.kind === "error");
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as { message: string }).message, OAUTH_REFUSAL);
});

test("Claude does not repeat assistant text that already streamed, and keeps the window story", () => {
  const streamed = makeHarness();
  streamed.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5" });
  streamed.feed({ type: "stream_event", event: { type: "message_start", message: { id: "msg_1" } } });
  streamed.feed({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial answer" } },
  });
  streamed.feed({ type: "assistant", message: { id: "msg_1", model: "claude-opus-5", content: [{ type: "text", text: "partial answer" }] } });
  // Claude sets `result` to the partial answer it already streamed; echoing it would show the
  // reader the same text twice.
  assert.equal(streamed.feed({
    type: "result", subtype: "error_during_execution", is_error: true, result: "partial answer", usage: {},
  }), "refusal");
  const errors = streamed.events.filter((event) => event.kind === "error");
  assert.equal(errors.length, 1);
  assert.match((errors[0] as { message: string }).message, /error_during_execution/);
  assert.doesNotMatch((errors[0] as { message: string }).message, /partial answer/);
  // Text the provider did not already show still gets through after a partial stream.
  const late = makeHarness();
  late.feed({ type: "stream_event", event: { type: "message_start", message: { id: "msg_1" } } });
  late.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } } });
  late.feed({ type: "assistant", message: { id: "msg_1", model: "claude-opus-5", content: [{ type: "text", text: "half" }] } });
  late.feed({ type: "result", subtype: "success", is_error: true, result: "API Error: 500 Internal", usage: {} });
  assert.equal((late.events.filter((event) => event.kind === "error")[0] as { message: string }).message,
    "API Error: 500 Internal");

  // A context-window rejection still wins: it names the cause and the way out, the raw text does not.
  const rejected = makeHarness();
  rejected.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5[1m]" });
  rejected.feed({
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 400,
    result: "API Error: 400 The long context beta is not yet available.",
    usage: {},
  });
  assert.match(
    (rejected.events.filter((event) => event.kind === "error")[0] as { message: string }).message,
    /Choose a different Context Window/,
  );

  // A delta that streamed without a usable provider message id still reached the reader, so the
  // id-less assistant record for it is not an unshown one.
  const anonymous = makeHarness();
  anonymous.feed({ type: "stream_event", event: { type: "message_start", message: {} } });
  anonymous.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "visible answer" } } });
  anonymous.feed({ type: "assistant", message: { model: "claude-opus-5", content: [{ type: "text", text: "visible answer" }] } });
  assert.equal(anonymous.feed({ type: "result", subtype: "error_during_execution", usage: {} }), "refusal");
  const anonymousError = anonymous.events.filter((event) => event.kind === "error")[0] as { message: string };
  assert.doesNotMatch(anonymousError.message, /visible answer/);
  assert.match(anonymousError.message, /error_during_execution/);

  // ...but a *different* id-less record after anonymous output is a synthetic failure, not a second
  // copy of what streamed. Losing it here would lose both the explanation and the retry signal.
  const anonymousThenSynthetic = makeHarness();
  anonymousThenSynthetic.feed({ type: "stream_event", event: { type: "message_start", message: {} } });
  anonymousThenSynthetic.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial answer" } } });
  anonymousThenSynthetic.feed({ type: "assistant", message: { model: "claude-opus-5", content: [{ type: "text", text: "partial answer" }] } });
  anonymousThenSynthetic.feed({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: OAUTH_REFUSAL }] } });
  assert.equal(anonymousThenSynthetic.feed({ type: "result", subtype: "error_during_execution", usage: {} }), "refusal");
  assert.equal(
    (anonymousThenSynthetic.events.filter((event) => event.kind === "error")[0] as { message: string }).message,
    OAUTH_REFUSAL,
  );
  assert.equal(anonymousThenSynthetic.driver.lastTurnError(), OAUTH_REFUSAL);

  // A subagent's failed result is its parent's business, not a session-level error.
  const nested = makeHarness();
  nested.feed({ type: "result", subtype: "success", is_error: true, result: "nested", parent_tool_use_id: "task-1", usage: {} });
  assert.deepEqual(nested.events.filter((event) => event.kind === "error"), []);

  // Nothing at all to say leaves the channel silent rather than inventing a reason.
  assert.equal(claudeErrorResultText({ is_error: true }, null, null), null);
  assert.equal(claudeErrorResultText({ is_error: true, result: "   " }, "  ", null), null);
  assert.equal(claudeErrorResultText(null, "synthetic only", null), "synthetic only");
  assert.equal(claudeErrorResultText({ result: "already shown" }, null, "already shown"), null);
});

test("a synthetic failure after streamed output still reaches the timeline", () => {
  // The turn answered partially, then died on the credential refresh. The partial answer is
  // already on screen; the synthetic record is the only account of why nothing followed it, and
  // the terminal result carries no text of its own.
  const h = makeHarness();
  h.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5" });
  h.feed({ type: "stream_event", event: { type: "message_start", message: { id: "msg_1" } } });
  h.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial answer" } } });
  h.feed({ type: "assistant", message: { id: "msg_1", model: "claude-opus-5", content: [{ type: "text", text: "partial answer" }] } });
  h.feed({ type: "assistant", message: { id: "msg_2", model: "<synthetic>", content: [{ type: "text", text: OAUTH_REFUSAL }] } });
  assert.equal(h.feed({ type: "result", subtype: "error_during_execution", usage: {} }), "refusal");
  const errors = h.events.filter((event) => event.kind === "error");
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as { message: string }).message, OAUTH_REFUSAL);
  assert.equal(h.driver.lastTurnError(), OAUTH_REFUSAL);
});

test("an authentication diagnostic never reaches the timeline in its own words", () => {
  // Provider auth text can carry a token or an authorization URL. Every other driver call site
  // replaces it with static guidance; the error-result path must not be the exception.
  const h = makeHarness();
  const secret = "sk-ant-oat01-SENTINEL-DO-NOT-PERSIST";
  h.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5" });
  h.feed({
    type: "assistant",
    message: { id: "msg_1", model: "<synthetic>", content: [{ type: "text", text: `Invalid OAuth token ${secret}` }] },
  });
  assert.equal(h.feed({
    type: "result", subtype: "success", is_error: true,
    result: `Invalid OAuth token ${secret}; visit https://console.example/auth?code=${secret}`, usage: {},
  }), "refusal");
  const errors = h.events.filter((event) => event.kind === "error");
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as { message: string }).message, PROVIDER_AUTHENTICATION_ERROR);
  assert.equal(h.driver.lastTurnError(), PROVIDER_AUTHENTICATION_ERROR);
  assert.equal(h.authenticationFailures, 1, "the durable provider-auth recovery lane is signalled");
  const serialized = JSON.stringify(h.events) + String(h.driver.lastTurnError()) + h.stderr.join("");
  assert.equal(serialized.includes(secret), false, "no event or receipt text may carry the credential");

  // The identifying phrase can sit past the bound the emitted text is truncated to, while a
  // credential sits at the front. Classification therefore has to see the complete text.
  const long = makeHarness();
  long.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5" });
  assert.equal(long.feed({
    type: "result", subtype: "success", is_error: true,
    result: `${secret} ${"padding ".repeat(400)} invalid OAuth token`, usage: {},
  }), "refusal");
  const longErrors = long.events.filter((event) => event.kind === "error");
  assert.equal(longErrors.length, 1);
  assert.equal((longErrors[0] as { message: string }).message, PROVIDER_AUTHENTICATION_ERROR);
  assert.equal((JSON.stringify(long.events) + String(long.driver.lastTurnError())).includes(secret), false);
  // The static replacement must also stay out of the transient-retry lane; it names a durable
  // condition, so the automation layer classifies it terminal.
  assert.match(PROVIDER_AUTHENTICATION_ERROR, /Sign in again/);
});

test("Claude result without a matching modelUsage entry leaves the context gauge untouched", () => {
  const h = makeHarness();
  h.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-sonnet-5" });
  h.feed({ type: "assistant", message: { model: "claude-sonnet-5", usage: { input_tokens: 10, cache_read_input_tokens: 5 } } });
  h.feed({ type: "result", subtype: "success", usage: {} });
  h.feed({ type: "result", subtype: "success", usage: {}, modelUsage: { "claude-haiku-4-5-20251001": { contextWindow: 200_000 } } });
  assert.deepEqual(h.contextUsage, []);
});

test("Claude explains a provider rejection of the 1M context window instead of a bare API error", () => {
  const h = makeHarness();
  h.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-haiku-4-5-20251001[1m]" });
  h.feed({ type: "assistant", message: { model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } } });
  const stop = h.feed({
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 400,
    result: "API Error: 400 The long context beta is not yet available for this subscription.",
    usage: {},
    modelUsage: {},
  });
  assert.equal(stop, "refusal");
  const errors = h.events.filter((event) => event.kind === "error");
  assert.equal(errors.length, 1);
  assert.match((errors[0] as { message: string }).message, /rejected the 1M context window for claude-haiku-4-5-20251001\[1m\]/);
  assert.match((errors[0] as { message: string }).message, /long context beta is not yet available/);
  assert.match((errors[0] as { message: string }).message, /Context Window/);
  // The runner cannot know whether the composer renders a Context Window group for this base, so
  // the way out also names the always-available fallback.
  assert.match((errors[0] as { message: string }).message, /or select another model/);
  assert.deepEqual(h.contextUsage, [], "a rejected turn served no window");

  // Other failures stay as they were: no context-window story is invented for them.
  assert.equal(claudeContextWindowRejection({ is_error: true, api_error_status: 500, result: "overloaded" }, "claude-opus-5[1m]"), null);
  assert.equal(claudeContextWindowRejection({ is_error: true, api_error_status: 400, result: "invalid request" }, "claude-opus-5"), null);
  // A 400 for another reason on a [1m] model is not blamed on the window.
  assert.equal(claudeContextWindowRejection({ is_error: true, api_error_status: 400, result: "prompt is too long" }, "claude-opus-5[1m]"), null);
  assert.match(claudeContextWindowRejection({ is_error: true, api_error_status: 400, result: "Long context is unavailable" }, null) ?? "", /for the selected model/);
  assert.equal(claudeContextWindowRejection({ is_error: false, api_error_status: 400 }, "claude-opus-5[1m]"), null);
});

test("a resumed Claude process whose saved totals lag the last result charges new work after the saved prefix", async () => {
  const events: SessionEventPayload[] = [];
  const children: any[] = [];
  const driver = new ClaudeCodeDriver({ ...baseOpts, agentVersion: "2.1.287", resumeId: "saved-session",
    env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" },
    claudeUsageCheckpoint: { sessionId: "saved-session", totalCostUsd: 0.03, models: {} } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: (options: any) => {
      const child = fakeProcess();
      if (options.args.includes("--tools")) {
        child.stdin.on("data", () => {
          child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "saved-session" }) + "\n");
          child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "saved-session", total_cost_usd: 0.01, usage: {} }) + "\n");
          setImmediate(() => child.emit("close", 0));
        });
      } else children.push(child);
      return child;
    }, kill: () => {} } as any);
  await driver.initialize();
  assert.equal(events.length, 0, "restored historical prefix is neither added nor subtracted from the ledger");
  const turn = driver.prompt("new work");
  await nextTask();
  children[0].stdout.write(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.02, usage: { input_tokens: 20 } }) + "\n");
  await turn;
  const usage = events.filter((event) => event.kind === "token_usage");
  assert.equal(usage.length, 1);
  assert.equal(usage[0]!.costUsd, 0.01);
  assert.equal(usage[0]!.claudeUsageCheckpoint?.totalCostUsd, 0.02);
  driver.dispose();
});

test("child results never advance the root Claude cumulative cost baseline", () => {
  const h = makeHarness({ agentVersion: "2.1.287" });
  h.feed({ type: "result", subtype: "success", total_cost_usd: 0.02 });
  h.feed({ type: "result", subtype: "success", total_cost_usd: 10, parent_tool_use_id: "child" });
  h.feed({ type: "result", subtype: "success", total_cost_usd: 0.03 });
  const root = h.events.filter((event) => event.kind === "token_usage" && !event.parentToolUseId);
  assert.ok(Math.abs(root.reduce((sum, event) => sum + (event.costUsd ?? 0), 0) - 0.03) < 1e-9);
});


test("Claude conversation reset persists the new resume coordinate and resets its cost baseline", () => {
  const h = makeHarness({ agentVersion: "2.1.287", resumeId: "before-clear" });
  h.feed({ type: "result", subtype: "success", session_id: "before-clear", total_cost_usd: 0.03 });
  h.feed({ type: "conversation_reset", new_conversation_id: "after-clear", session_id: "before-clear" });
  h.feed({ type: "result", subtype: "success", session_id: "after-clear", total_cost_usd: 0.01 });
  assert.deepEqual(h.establishedSessions, ["after-clear"]);
  assert.equal(h.driver.agentSessionId(), "after-clear");
  assert.deepEqual(h.events.filter((e) => e.kind === "token_usage").map((e) => e.costUsd), [0.03, 0.01]);
});

test("one-shot resume accounting probe failure resolves refusal rather than rejecting prompt", async () => {
  const events: SessionEventPayload[] = [];
  const driver = new ClaudeCodeDriver({ ...baseOpts, agentVersion: "2.1.287", env: { [CLAUDE_PERSISTENT_FLAG]: "0" } },
    { ...noopCb, onEvent: (event) => events.push(event) },
    { spawn: () => { throw new Error("probe transport unavailable"); }, kill: () => {} } as any);
  (driver as any).firstTurn = false;
  assert.equal(await driver.prompt("resume"), "refusal");
  assert.ok(events.some((event) => event.kind === "error" && event.message.includes("baseline")));
  driver.dispose();
});

test("Stop during a one-shot baseline probe prevents launching the model turn", async () => {
  const probe = fakeProcess();
  let spawns = 0;
  const killed: unknown[] = [];
  let probeId: string;
  const driver = new ClaudeCodeDriver({ ...baseOpts, agentVersion: "2.1.287", env: { [CLAUDE_PERSISTENT_FLAG]: "0" } }, noopCb,
    { spawn: (options: any) => { spawns++; probeId = options.args[options.args.indexOf("--resume") + 1]; return probe; },
      kill: (child: unknown) => { killed.push(child); } } as any);
  (driver as any).firstTurn = false;
  const turn = driver.prompt("must not run after Stop");
  await nextTask();
  driver.cancel();
  probe.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: probeId! }) + "\n");
  probe.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: probeId!, total_cost_usd: 0, usage: {} }) + "\n");
  probe.emit("close", 0);
  assert.equal(await Promise.race([turn, new Promise((resolve) => setTimeout(() => resolve("hung"), 100))]), "cancelled");
  assert.equal(spawns, 1);
  assert.deepEqual(killed, [probe]);
  driver.dispose();
});

test("resume accounting probe authentication failure signals existing recovery", async () => {
  const child = fakeProcess();
  let failures = 0;
  const driver = new ClaudeCodeDriver({ ...baseOpts, agentVersion: "2.1.287", resumeId: "resume-auth" },
    { ...noopCb, onAuthenticationFailure: () => { failures++; } }, { spawn: () => child, kill: () => {} } as any);
  const initialized = driver.initialize();
  child.stderr.write("authentication_failed\n");
  child.emit("close", 1);
  await assert.rejects(initialized);
  assert.equal(failures, 1);
  driver.dispose();
});

for (const persistent of [false, true]) {
  for (const lifecycle of ["fresh", "resume-manual", "resume-external"] as const) {
    test(`Claude ${persistent ? "persistent" : "one-shot"} ${lifecycle} delivers current artifact preference after exact task text`, async () => {
      const child = fakeProcess();
      const writes: string[] = [];
      child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
      const note = lifecycle === "fresh" ? "Automatic: relevant task evidence" : lifecycle === "resume-manual"
        ? "Manual: awareness grants no upload authority" : "External: never silently fall back";
      const sourceArgs = ["--append-system-prompt", "original policy", "--append-system-prompt-file", "provider-policy.txt"];
      let launchArgs: string[] = [];
      const driver = new ClaudeCodeDriver({ ...baseOpts, args: sourceArgs, artifactGuidance: note,
        env: { [CLAUDE_PERSISTENT_FLAG]: persistent ? "1" : "0" }, config: { permissionMode: "acceptEdits" },
        ...(lifecycle !== "fresh" ? { resumeId: "existing-session" } : {}) }, noopCb,
        { spawn: (spec: { args: string[] }) => { launchArgs = spec.args; return child; }, kill: () => {} } as any);
      const pending = driver.prompt("focus task");
      await nextTask();
      const messages = writes.join("").trim().split("\n").map((line) => JSON.parse(line));
      const user = messages.find((message) => message.type === "user");
      assert.ok(user, "fixed-rule one-shot also uses stream-json when guidance requires separate context");
      assert.deepEqual(user.message.content, [{ type: "text", text: "focus task" }, { type: "text", text: note }]);
      assert.ok(launchArgs.includes("--input-format"));
      assert.ok(!launchArgs.some((arg) => arg.includes(note)), "mutable upload authority never enters sticky system argv");
      assert.deepEqual(launchArgs.slice(0, sourceArgs.length), sourceArgs, "original inline and file append flags remain exact");
      if (lifecycle !== "fresh") assert.ok(launchArgs.includes("--resume"));
      child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
      if (!persistent) child.emit("close", 0);
      assert.equal(await pending, "end_turn");
      driver.dispose();
    });
  }
}

test("Claude native commands retain their one-block dispatch and next normal task receives current guidance", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  const note = "Manual: no implicit file transfer authority";
  const driver = new ClaudeCodeDriver({ ...baseOpts, artifactGuidance: note,
    env: { [CLAUDE_PERSISTENT_FLAG]: "1" }, config: { permissionMode: "acceptEdits" } }, noopCb,
    { spawn: () => child, kill: () => {} } as any);
  for (const [text, command, expected] of [["", "cost", "/cost"], [" /cost", undefined, " /cost"],
    ["normal task", undefined, "normal task"]] as const) {
    const pending = driver.prompt(text, [], command);
    await nextTask();
    const users = writes.join("").trim().split("\n").map((line) => JSON.parse(line)).filter((message) => message.type === "user");
    assert.deepEqual(users.at(-1).message.content, expected.trimStart().startsWith("/")
      ? [{ type: "text", text: expected }] : [{ type: "text", text: expected }, { type: "text", text: note }]);
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    assert.equal(await pending, "end_turn");
  }
  driver.dispose();
});

test("fixed-rule one-shot native command keeps plain stdin and exact text despite artifact awareness", async () => {
  const child = fakeProcess();
  const writes: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
  let args: string[] = [];
  const driver = new ClaudeCodeDriver({ ...baseOpts, artifactGuidance: "Manual awareness", env: { [CLAUDE_PERSISTENT_FLAG]: "0" },
    config: { permissionMode: "acceptEdits" } }, noopCb,
    { spawn: (spec: { args: string[] }) => { args = spec.args; return child; }, kill: () => {} } as any);
  const pending = driver.prompt("", [], "cost");
  await nextTask();
  assert.equal(writes.join(""), "/cost");
  assert.ok(!args.includes("--input-format"));
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
  child.emit("close", 0);
  assert.equal(await pending, "end_turn");
  driver.dispose();
});

test("Claude terminal categories reset at turn ownership and preserve settled runner evidence", () => {
  const h = makeHarness();
  const driver = h.driver as any;
  h.feed({ type: "result", is_error: true, api_error_status: 529, result: "new provider wording" });
  assert.equal(h.driver.lastTurnFailureCategory(), "capacity");
  driver.resetTurnEventState();
  assert.equal(h.driver.lastTurnFailureCategory(), null);
  h.feed({ type: "result", is_error: true, api_error_status: 429, result: "overloaded_error" });
  assert.equal(h.driver.lastTurnFailureCategory(), "rate_limit");
  driver.settledRunnerTurnFailureCategory = "rate_limit";
  driver.resetTurnEventState();
  h.feed({ type: "result", is_error: true, api_error_status: 529, result: "provider-owned turn" });
  assert.equal(h.driver.lastTurnFailureCategory(), "rate_limit", "later provider-owned work cannot alter the settled runner turn");
});

test("Claude structured authentication errors sanitize prose before recovery", () => {
  const h = makeHarness();
  h.feed({ type: "result", is_error: true, api_error_status: 401, result: "synthetic-secret" });
  assert.equal(h.driver.lastTurnFailureCategory(), "authentication");
  assert.equal(h.authenticationFailures, 1);
  assert.doesNotMatch(JSON.stringify([h.events, h.stderr]), /synthetic-secret/);
});

test("Claude structured capacity evidence outranks conflicting authentication prose without leaking it", () => {
  const h = makeHarness();
  h.feed({ type: "result", is_error: true, api_error_status: 529, result: "invalid API key supplied: synthetic-secret" });
  assert.equal(h.driver.lastTurnFailureCategory(), "capacity");
  assert.equal(h.authenticationFailures, 0);
  assert.doesNotMatch(JSON.stringify([h.events, h.stderr, h.driver.lastTurnError()]), /synthetic-secret/);
});


test("a local Claude capability rejection cannot inherit prior capacity evidence", async () => {
  const h = makeHarness({
    config: { effort: "max" },
    capabilities: { models: [], effortLevels: ["low"], slashCommands: [], supportsImages: false,
      supportsApprovals: false, permissionModes: ["acceptEdits"] },
  });
  h.feed({ type: "result", is_error: true, api_error_status: 529, result: "provider capacity unavailable" });
  assert.equal(h.driver.lastTurnFailureCategory(), "capacity");
  assert.equal(await h.driver.prompt("next task"), "refusal");
  assert.match(h.driver.lastTurnError()!, /effort/);
  assert.equal(h.driver.lastTurnFailureCategory(), null);
  assert.equal((h.driver as any).turnFailureCategory, "capacity", "an active provider accumulator remains owned by its turn");
  h.driver.dispose();
});


test("Claude revoked OAuth recovery survives generic structured permission status", () => {
  const h=makeHarness();
  h.feed({ type: "result", is_error: true, api_error_status: 403,
    result: "API Error: 403 permission_error OAuth token has been revoked. synthetic-secret" });
  assert.equal(h.driver.lastTurnFailureCategory(),"permission");
  assert.equal(h.authenticationFailures,1);
  assert.doesNotMatch(JSON.stringify([h.events,h.stderr,h.driver.lastTurnError()]),/synthetic-secret/);
});

// #1329: a signed link is a credential. This one is made up and nothing fetches it.
const SIGNED_LINK = "https://made-up-bucket.example/shot.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=made-up%2F20260102" +
  "&X-Amz-Date=20260102T110000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=made0up0secret";
const SIGNED_QUERY = /made0up0secret|made-up%2F|X-Amz-/u;

test("Claude tool calls and results are stored without a signed link's query, and approvals keep it (#1329)", () => {
  const h = makeHarness();
  // Long enough that shortening first would cut the signature off and leave the rest of the query.
  const command = `curl -o "${"a".repeat(150)}.png" "${SIGNED_LINK}"`;
  h.feed({ type: "assistant", message: { content: [
    { type: "tool_use", id: "t1", name: "Bash", input: { command, description: "Fetch" } },
    { type: "tool_use", id: "t2", name: "Bash", input: { command: `curl ${SIGNED_LINK}` } },
    { type: "tool_use", id: "t3", name: "Skill", input: { skill: "look", args: SIGNED_LINK } },
  ] } });
  h.feed({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: "t1", content: `${"x".repeat(300)} ${SIGNED_LINK} done` }] } });
  const tools = h.events.filter((event) => event.kind === "tool_call" || event.kind === "tool_call_update");
  assert.equal(tools.length, 4);
  assert.doesNotMatch(JSON.stringify(tools), SIGNED_QUERY);
  assert.equal((tools[1] as { title: string }).title, "Bash: curl https://made-up-bucket.example/shot.png?[redacted]");
  assert.equal((tools[1] as { text: string }).text, JSON.stringify({ command: "curl https://made-up-bucket.example/shot.png?[redacted]" }));

  // A skill's name is shortened too.
  h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "t4", name: "Skill",
    input: { skill: "https://b.s3.amazonaws.com/a.png?AWSAccessKeyId=MADEUPKEY&Expires=1800000000&Signature=made0up0secret" } }] } });
  const skill = h.events.at(-1);
  assert.ok(skill?.kind === "tool_call");
  assert.equal(skill.title, "Skill: https://b.s3.amazonaws.com/a.png?[redacted]");

  // An ask only means something while the process is alive.
  (h.driver as any).child = { stdin: { write: () => {} } };
  h.feed({ type: "control_request", request_id: "ask", request: { subtype: "can_use_tool", tool_name: "Bash",
    input: { command: `curl ${SIGNED_LINK}` }, tool_use_id: "t2" } });
  const asked = h.events.find((event) => event.kind === "permission_request");
  assert.ok(asked && JSON.stringify(asked).includes(SIGNED_LINK), "a person decides on exactly the command that runs");
});
