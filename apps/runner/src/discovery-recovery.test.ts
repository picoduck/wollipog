import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AgentDefinition, CodexAppServerFailure } from "@wollipog/protocol";
import { probeClaudeCode, applyClaudeAgentEnvironment } from "./discovery/claude-code.js";
import { DiscoveryCoordinator, DiscoveryRecovery, DISCOVERY_RECOVERY_DELAYS_MS } from "./discovery-recovery.js";

const ATTEMPTS = DISCOVERY_RECOVERY_DELAYS_MS.length;
const LONGEST = Math.max(...DISCOVERY_RECOVERY_DELAYS_MS);

test("transient Claude discovery recovers without starting a Claude session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const logs: string[] = [];
  let pass = 0;
  let agents: AgentDefinition[] = [];
  const discover = async () => {
    const failing = ++pass === 1;
    const capability = await probeClaudeCode(async (args) => {
      if (args[0] === "--help" && failing) return { code: 1, stdout: "", stderr: "private provider text", timedOut: true };
      return { code: 0, stderr: "", stdout: args[0] === "--version" ? "2.1.299"
        : args[0] === "--help" ? '--input-format stream-json\n--output-format stream-json\n--permission-mode (choices: "acceptEdits")'
          : JSON.stringify({ loggedIn: true }) };
    }, "path");
    agents = [applyClaudeAgentEnvironment({ id: "claude", name: "Claude", command: "claude", args: [], env: {},
      driver: "claude-code", claudeCode: capability, available: false })];
    return agents;
  };
  const recovery = new DiscoveryCoordinator(discover, (line) => logs.push(line), (error) => { throw error; });
  t.after(() => recovery.stop());
  await recovery.run();
  assert.equal(agents[0]!.available, false);
  assert.equal(agents[0]!.claudeCode?.failure?.code, "probe_timeout");
  t.mock.timers.tick(LONGEST);
  await setImmediate();
  assert.equal(agents[0]!.available, true);
  assert.equal(pass, 2);
  assert.deepEqual(logs.map((line) => JSON.parse(line).reason), ["probe_timeout", "recovered"]);
  assert.equal(JSON.parse(logs[0]!).observedAt, 1000);
  assert.equal(JSON.parse(logs[1]!).entryPoint, "automatic_recovery");
  assert.doesNotMatch(logs.join(""), /private provider text/);
  t.mock.timers.tick(60_000);
  assert.equal(pass, 2, "success cancels recovery work");
});

test("steady definitive failures log once, changed reasons and recovery log once, and recurrence is visible", () => {
  const logs: string[] = [];
  const recovery = new DiscoveryRecovery(() => assert.fail("no transient failure"), (line) => logs.push(line));
  const observe = (reason?: "claude_unavailable" | "unauthenticated") => {
    recovery.begin();
    recovery.complete([{ id: "claude", driver: "claude-code", available: !reason,
      ...(reason ? { claudeCode: { failure: { code: reason } } } : {}) } as AgentDefinition]);
  };
  observe("claude_unavailable"); observe("claude_unavailable");
  observe("unauthenticated"); observe("unauthenticated");
  observe(); observe();
  observe("unauthenticated");
  assert.deepEqual(logs.map((line) => JSON.parse(line).reason),
    ["claude_unavailable", "unauthenticated", "recovered", "unauthenticated"]);
});

test("production coordinator bounds recovery, and a coalesced refresh resets the normal pass budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agents = [{ id: "claude", driver: "claude-code", available: false,
    claudeCode: { failure: { code: "probe_timeout", retryable: true } } }] as AgentDefinition[];
  const calls: boolean[][] = [];
  let release: (() => void) | undefined;
  let held = true;
  const coordinator = new DiscoveryCoordinator(async (models, usage) => {
    calls.push([models, usage]);
    if (held) await new Promise<void>((resolve) => { release = resolve; });
    return agents;
  }, () => {}, (error) => { throw error; });
  t.after(() => coordinator.stop());
  const first = coordinator.run(false, false);
  await coordinator.run(true, false);
  await coordinator.run(false, true);
  assert.equal(calls.length, 1, "concurrent requests must not start parallel probes");
  held = false; release!(); await first; await setImmediate();
  assert.deepEqual(calls, [[false, false], [true, true]], "refresh flags coalesce into one normal pass");
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(LONGEST); await setImmediate(); }
  assert.equal(calls.length, 2 + ATTEMPTS, "recovery callbacks must retain their bounded budget");
  assert.deepEqual(calls.slice(2), Array.from({ length: ATTEMPTS }, () => [false, false]), "retries do not force model or usage refresh");
  await coordinator.run();
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(LONGEST); await setImmediate(); }
  assert.equal(calls.length, 3 + 2 * ATTEMPTS, "ordinary inventory starts a fresh recovery budget");
});

test("production coordinator ignores late discovery results and coalesced work after shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let release!: (agents: AgentDefinition[]) => void;
  const logs: string[] = [];
  const coordinator = new DiscoveryCoordinator(async () => {
    calls++;
    return new Promise<AgentDefinition[]>((resolve) => { release = resolve; });
  }, (line) => logs.push(line), (error) => { throw error; });
  const active = coordinator.run();
  await coordinator.run(true, true);
  coordinator.stop();
  release([{ id: "claude", driver: "claude-code", available: false,
    claudeCode: { failure: { code: "probe_timeout", retryable: true } } } as AgentDefinition]);
  await active;
  t.mock.timers.tick(60_000); await setImmediate();
  await coordinator.run();
  assert.equal(calls, 1);
  assert.deepEqual(logs, [], "late results must not schedule or report recovery after shutdown");
});

test("production coordinator reports a failed pass and still runs its queued refresh", async () => {
  let reject!: (error: unknown) => void;
  let calls = 0;
  const failures: unknown[] = [];
  const coordinator = new DiscoveryCoordinator(async () => {
    if (++calls === 1) return new Promise<AgentDefinition[]>((_, fail) => { reject = fail; });
    return [];
  }, () => {}, (error) => failures.push(error));
  const first = coordinator.run();
  await coordinator.run(true, true);
  reject(new Error("fixture failure")); await first; await setImmediate();
  coordinator.stop();
  assert.equal(calls, 2);
  assert.equal(failures.length, 1);
});

test("persistent discovery failures stop retrying, normal inventory gets a fresh bounded budget, and shutdown cancels", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const agents = [{ id: "claude", driver: "claude-code", available: false,
    claudeCode: { failure: { code: "probe_failed", retryable: true } } }] as AgentDefinition[];
  const recovery = new DiscoveryRecovery(() => { calls++; recovery.begin(true); recovery.complete(agents); }, () => {});
  recovery.begin(); recovery.complete(agents);
  for (let i = 0; i < 10; i++) t.mock.timers.tick(LONGEST);
  assert.equal(calls, ATTEMPTS);
  recovery.begin(); recovery.complete(agents);
  t.mock.timers.tick(LONGEST);
  assert.equal(calls, ATTEMPTS + 1);
  recovery.dispose();
  t.mock.timers.tick(60_000);
  assert.equal(calls, ATTEMPTS + 1);
});

test("definitive authentication, unsupported installs and operator selection do not trigger recovery", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const recovery = new DiscoveryRecovery(() => { calls++; }, () => {});
  for (const code of ["unauthenticated", "unsupported_mode", "claude_unavailable"] as const) {
    recovery.begin();
    recovery.complete([{ id: "claude", driver: "claude-code", available: false,
      claudeCode: { failure: { code } } } as AgentDefinition]);
    t.mock.timers.tick(60_000);
  }
  recovery.begin();
  recovery.complete([{ id: "claude", driver: "claude-code", available: false, harnessSelectionBlocked: true,
    claudeCode: { failure: { code: "probe_timeout", retryable: true } } } as AgentDefinition]);
  t.mock.timers.tick(60_000);
  assert.equal(calls, 0);
});

const codexRow = (failure: CodexAppServerFailure, extra: Partial<AgentDefinition> = {}): AgentDefinition => ({
  id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", available: false,
  codexAppServer: { status: "unsupported", appServerAvailable: false, failure }, ...extra });
const lostCheck: CodexAppServerFailure = { code: "probe_timeout", message: "x", retryable: true };

test("Codex checks without an answer are retried after 2, 5 and 15 seconds, then again by the next ordinary pass", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const passes: number[] = [];
  const logs: string[] = [];
  const coordinator = new DiscoveryCoordinator(async () => { passes.push(Date.now()); return [codexRow(lostCheck)]; },
    (line) => logs.push(line), (error) => { throw error; });
  t.after(() => coordinator.stop());
  await coordinator.run();
  const advance = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1_000); await setImmediate(); }
  };
  await advance(60);
  assert.deepEqual(passes, [0, 2_000, 7_000, 22_000]);
  assert.deepEqual(logs.map((line) => [JSON.parse(line).harness, JSON.parse(line).nextRetryInMs, JSON.parse(line).retriesRemaining]),
    [["codex-app-server", 2_000, 3], ["codex-app-server", 5_000, 2], ["codex-app-server", 15_000, 1], ["codex-app-server", null, 0]]);
  await coordinator.run();
  await advance(60);
  assert.deepEqual(passes.slice(4), [60_000, 62_000, 67_000, 82_000]);
});

test("a kept Codex result is always checked again, and definite Codex answers are not retried", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const recovery = new DiscoveryRecovery(() => { calls++; }, () => {});
  t.after(() => recovery.dispose());
  const claude = { id: "claude", driver: "claude-code", available: false,
    claudeCode: { failure: { code: "probe_failed", retryable: true } } } as AgentDefinition;
  const kept = codexRow(lostCheck, { available: true,
    codexAppServer: { status: "supported", appServerAvailable: true, revalidation: { failure: lostCheck, verifiedAt: 1 } } });
  recovery.begin();
  for (let i = 0; i < ATTEMPTS; i++) { recovery.complete([claude]); t.mock.timers.tick(LONGEST); recovery.begin(true); }
  assert.equal(calls, ATTEMPTS);
  recovery.complete([claude]);
  t.mock.timers.tick(LONGEST);
  assert.equal(calls, ATTEMPTS, "Claude used up the series");
  recovery.begin(true); recovery.complete([claude, kept]);
  t.mock.timers.tick(LONGEST);
  assert.equal(calls, ATTEMPTS + 1);
  for (const failure of [
    { code: "version_unverified", message: "x", retryable: false }, { code: "app_server_unavailable", message: "x", retryable: false },
    { code: "contract_mismatch", message: "x", retryable: false }, { code: "codex_unavailable", message: "x", retryable: false },
    // Only a person can change this host setting.
    { code: "codex_sandbox_unavailable", message: "x", retryable: true },
  ] as CodexAppServerFailure[]) {
    recovery.begin(); recovery.complete([codexRow(failure)]);
    t.mock.timers.tick(60_000);
  }
  assert.equal(calls, ATTEMPTS + 1);
});

test("a WSL row is retried, and so is a lost lookup that no row shows", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [agents, lost] of [[[codexRow(lostCheck, { context: { kind: "wsl", distro: "Ubuntu" } })], false], [[], true]] as const) {
    let calls = 0;
    const coordinator = new DiscoveryCoordinator(async (_models, _usage, onLost) => {
      calls++;
      if (lost && calls === 1) onLost();
      return calls === 1 ? agents : [];
    }, () => {}, (error) => { throw error; });
    await coordinator.run();
    t.mock.timers.tick(DISCOVERY_RECOVERY_DELAYS_MS[0]); await setImmediate();
    assert.equal(calls, 2);
    t.mock.timers.tick(60_000); await setImmediate();
    assert.equal(calls, 2, "an answer ends the series");
    coordinator.stop();
  }
});

test("a retry waits for a harness update without using up an attempt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let updating = true;
  const coordinator = new DiscoveryCoordinator(async () => { calls++; return [codexRow(lostCheck)]; }, () => {},
    (error) => { throw error; }, () => updating);
  t.after(() => coordinator.stop());
  await coordinator.run();
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(LONGEST); await setImmediate(); }
  assert.equal(calls, 1);
  updating = false;
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(LONGEST); await setImmediate(); }
  assert.equal(calls, 1 + ATTEMPTS);
});
