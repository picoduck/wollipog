import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AgentDefinition, CodexAppServerFailure } from "@wollipog/protocol";
import { probeClaudeCode, applyClaudeAgentEnvironment } from "./discovery/claude-code.js";
import { DiscoveryCoordinator, DiscoveryRecovery, DISCOVERY_RECOVERY_DELAYS_MS } from "./discovery-recovery.js";
import { LEASE_WORKER_ERRORS, ProviderHomeLeaseError, type LeaseWorkerError } from "./provider-home-lease-worker-protocol.js";
import { providerHomeInUse } from "./provider-readiness.js";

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

/** Discovery of fake agents, each on its own HOME. `refusal` is what the lease registry answers for a HOME now. */
function homeFixture(t: TestContext, agents = ["mock"]) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const refusal = new Map<string, LeaseWorkerError | Error>();
  const asked: [time: number, home: string, repeated: boolean][] = [], passes: number[] = [], logs: string[] = [];
  const state = { rows: [] as AgentDefinition[], open: 0, updating: false,
    hold: undefined as Promise<void> | undefined, beforePass: undefined as (() => void) | undefined, afterAdmission: undefined as (() => void) | undefined };
  const prepare = async (agent: AgentDefinition, _env: Record<string, string>, options: { repeated?: boolean }) => {
    asked.push([Date.now(), agent.id, options.repeated === true]);
    const answer = refusal.get(agent.id);
    if (options.repeated) await state.hold;
    if (answer) throw answer instanceof Error ? answer : new ProviderHomeLeaseError(answer);
    state.open++;
    return { settle: async (proofs: Promise<boolean>[]) => { assert.deepEqual(proofs, []); state.open--; } };
  };
  const coordinator: DiscoveryCoordinator = new DiscoveryCoordinator(async () => {
    passes.push(Date.now());
    state.beforePass?.();
    const rows = await Promise.all(agents.map(async (id): Promise<AgentDefinition> => {
      const agent: AgentDefinition = { id, name: id, command: "fake", args: [], env: {}, driver: "acp" };
      try {
        await (await coordinator.admit(agent, { HOME: id }, {}, () => prepare(agent, { HOME: id }, {}))).settle([]);
        return { ...agent, available: true };
      } catch (error) { return { ...agent, available: false, unavailableReason: (error as Error).message }; }
    }));
    state.afterAdmission?.();
    return state.rows = rows;
  }, (line) => logs.push(line), () => {}, () => state.updating, prepare);
  t.after(() => coordinator.stop());
  return { coordinator, refusal, state, asked, passes,
    checks: () => asked.filter(([, , repeated]) => repeated).map(([time]) => time / 1_000),
    logged: () => logs.map((line) => JSON.parse(line) as Record<string, unknown>),
    advance: async (seconds: number) => { for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1_000); await setImmediate(); } } };
}

test("a HOME in use is asked for again every 15 seconds, and once it is free one pass brings the agent back", async (t) => {
  const f = homeFixture(t);
  f.refusal.set("mock", "boundary_survivor");
  await f.coordinator.run();
  assert.equal(f.state.rows[0]!.unavailableReason,
    `${LEASE_WORKER_ERRORS.boundary_survivor} This agent becomes available again by itself once that work finishes.`);
  await f.advance(3_600);
  assert.deepEqual(f.passes, [0], "a survivor that stays for an hour causes no pass");
  assert.deepEqual(f.checks(), Array.from({ length: 240 }, (_, i) => (i + 1) * 15));
  assert.deepEqual(f.logged().map(({ state, code, agentId }) => [state, code, agentId]), [["started", "boundary_survivor", "mock"]],
    "an unchanged refusal is logged once");
  f.refusal.clear();
  await f.advance(15);
  assert.deepEqual(f.passes, [0, 3_615_000]);
  assert.equal(f.state.rows[0]!.available, true);
  assert.equal(f.state.open, 0, "every granted admission was released");
  assert.deepEqual(f.logged().slice(1).map(({ state, refusedChecks }) => [state, refusedChecks]), [["ended", 240]]);
  await f.advance(600);
  assert.equal(f.checks().length, 241, "nothing is asked once nothing is in use");
});

test("a granted check makes nothing available: a survivor that appears before the pass keeps the agent blocked", async (t) => {
  const f = homeFixture(t);
  f.refusal.set("mock", "holder_alive");
  await f.coordinator.run();
  const blocked = f.state.rows;
  f.refusal.clear();
  f.state.beforePass = () => {
    assert.equal(f.state.rows, blocked, "the granted check changed no row");
    f.refusal.set("mock", "process_survivor");
  };
  await f.advance(15);
  assert.equal(f.passes.length, 2);
  assert.equal(f.state.rows[0]!.available, false);
  assert.match(f.state.rows[0]!.unavailableReason!, /started by an earlier Wollipog runner/u);
  assert.deepEqual(f.logged().map(({ state, code }) => [state, code]), [["started", "holder_alive"], ["changed", "process_survivor"]]);
});

for (const [label, during] of [
  ["free for each check and refused to each pass", ["busy", "busy"]],
  ["refused with two alternating codes", ["busy", "holder_alive"]],
] as const) {
  test(`a HOME ${label} costs at most one pass a minute`, async (t) => {
    const f = homeFixture(t);
    f.state.beforePass = () => f.refusal.set("mock", during[0]);
    f.state.afterAdmission = () => { if (during[0] === during[1]) f.refusal.clear(); else f.refusal.set("mock", during[1]); };
    await f.coordinator.run();
    await f.advance(600);
    assert.deepEqual(f.passes.slice(0, 6), [0, 15_000, 45_000, 105_000, 165_000, 225_000]);
    f.state.beforePass = f.state.afterAdmission = undefined;
    f.refusal.clear();
    await f.advance(60);
    assert.equal(f.state.rows[0]!.available, true);
    f.refusal.set("mock", "busy");
    const at = Date.now();
    await f.coordinator.run();
    await f.advance(15);
    assert.equal(f.checks().at(-1), at / 1_000 + 15, "once the HOME was free, a new refusal starts at 15 seconds");
  });
}

test("a newly refused HOME starts at 15 seconds, but two that take turns cannot hold the wait there", async (t) => {
  const f = homeFixture(t, ["a", "b"]);
  let turn = 0;
  f.state.beforePass = () => { f.refusal.clear(); f.refusal.set(turn++ % 2 ? "b" : "a", "busy"); };
  f.state.afterAdmission = () => f.refusal.clear();
  await f.coordinator.run();
  await f.advance(300);
  assert.deepEqual(f.passes.slice(0, 6), [0, 15_000, 30_000, 60_000, 120_000, 180_000]);
});

test("a refusal that needs a person is not asked again and promises nothing", async (t) => {
  const f = homeFixture(t);
  const codes = (Object.keys(LEASE_WORKER_ERRORS) as LeaseWorkerError[]).filter((code) => !providerHomeInUse(code));
  for (const code of codes) {
    f.refusal.set("mock", code);
    await f.coordinator.run();
    assert.equal(f.state.rows[0]!.unavailableReason, LEASE_WORKER_ERRORS[code]);
  }
  f.refusal.set("mock", new Error("lease queue is full"));
  await f.coordinator.run();
  await f.advance(120);
  assert.deepEqual([f.passes.length, f.checks()], [codes.length + 1, []]);
});

test("a changed refusal starts one pass, which reports it", async (t) => {
  const f = homeFixture(t);
  f.refusal.set("mock", "boundary_survivor");
  await f.coordinator.run();
  f.refusal.set("mock", "boundary_unverifiable");
  await f.advance(120);
  assert.deepEqual([f.passes, f.checks()], [[0, 15_000], [15]]);
  assert.equal(f.state.rows[0]!.unavailableReason, LEASE_WORKER_ERRORS.boundary_unverifiable);
});

test("only one check waits at a time, and an answer that arrives after a new pass or a stop is ignored", async (t) => {
  const f = homeFixture(t, ["a", "b"]);
  f.refusal.set("a", "busy").set("b", "busy");
  await f.coordinator.run();
  let release!: () => void;
  f.state.hold = new Promise((resolve) => { release = resolve; });
  f.refusal.clear();
  await f.advance(15);
  assert.deepEqual(f.asked.filter(([, , repeated]) => repeated).map(([, home]) => home), ["a"], "the second HOME waits for the first answer");
  f.refusal.set("a", "busy").set("b", "busy");
  await f.coordinator.run();
  await f.advance(60);
  assert.equal(f.checks().length, 1, "no further check is queued behind the unanswered one");
  release(); f.state.hold = undefined;
  await setImmediate();
  assert.equal(f.passes.length, 2, "the answer belongs to the earlier pass");
  assert.equal(f.state.open, 0);
  f.state.hold = new Promise((resolve) => { release = resolve; });
  f.refusal.clear();
  await f.advance(15);
  assert.equal(f.checks().length, 2);
  f.coordinator.stop();
  release();
  await f.advance(120);
  assert.deepEqual([f.passes.length, f.checks().length, f.state.open], [2, 2, 0]);
});

test("checks wait for a harness update, and a failed pass keeps asking", async (t) => {
  const f = homeFixture(t);
  f.refusal.set("mock", "busy");
  f.state.updating = true;
  await f.coordinator.run();
  await f.advance(60);
  assert.deepEqual(f.checks(), []);
  f.state.updating = false;
  f.state.afterAdmission = () => { throw new Error("the last step failed"); };
  f.refusal.clear();
  await f.advance(15);
  assert.equal(f.passes.length, 2);
  assert.equal(f.state.rows[0]!.available, false, "the failed pass published nothing");
  f.state.afterAdmission = undefined;
  await f.advance(30);
  assert.equal(f.passes.length, 3);
  assert.equal(f.state.rows[0]!.available, true);
});

test("a failed pass keeps asking for the refusal that its agent still shows, even if it met another one", async (t) => {
  const f = homeFixture(t);
  f.refusal.set("mock", "boundary_survivor");
  await f.coordinator.run();
  const shown = f.state.rows;
  f.refusal.set("mock", "boundary_unverifiable");
  f.state.afterAdmission = () => { throw new Error("the last step failed"); };
  await f.advance(15);
  assert.deepEqual([f.passes.length, f.state.rows], [2, shown], "the failed pass published nothing");
  assert.equal(f.logged().length, 1, "a refusal that no row shows is not logged");
  f.refusal.clear();
  f.state.afterAdmission = undefined;
  await f.advance(30);
  assert.deepEqual([f.passes, f.state.rows[0]!.available], [[0, 15_000, 45_000], true]);
});

test("a harness update that starts during a check holds back the next HOME", async (t) => {
  const f = homeFixture(t, ["a", "b"]);
  const checked = () => f.asked.filter(([, , repeated]) => repeated).map(([, home]) => home);
  f.refusal.set("a", "busy").set("b", "busy");
  await f.coordinator.run();
  let release!: () => void;
  f.state.hold = new Promise((resolve) => { release = resolve; });
  await f.advance(15);
  f.state.updating = true;
  release();
  await f.advance(60);
  assert.deepEqual(checked(), ["a"]);
  f.state.updating = false;
  await f.advance(15);
  assert.deepEqual(checked(), ["a", "a", "b"]);
});

test("a pass that a check starts does not renew the retries of a check without an answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let passes = 0;
  const agent = codexRow(lostCheck);
  const refused = async (): Promise<never> => { throw new ProviderHomeLeaseError("busy"); };
  // Each check is granted, and each pass is refused again.
  const coordinator: DiscoveryCoordinator = new DiscoveryCoordinator(async () => {
    passes++;
    await assert.rejects(coordinator.admit(agent, {}, {}, refused));
    return [agent];
  }, () => {}, (error) => { throw error; }, undefined, async () => ({ settle: async () => {} }));
  t.after(() => coordinator.stop());
  await coordinator.run();
  for (let i = 0; i < 300; i++) { t.mock.timers.tick(1_000); await setImmediate(); }
  // Passes after 2, 7 and 22 seconds are the retries. The checks add those after 37, 67, 127, 187 and 247.
  assert.equal(passes, 1 + ATTEMPTS + 5);
});
