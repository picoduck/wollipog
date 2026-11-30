import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ANTIGRAVITY_AGENT_ID,
  SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS,
  type AgentDefinition,
  type SubscriptionUsageSnapshot,
} from "@wollipog/protocol";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import {
  SUBSCRIPTION_USAGE_AUTO_BACKOFF_INITIAL_MS,
  SUBSCRIPTION_USAGE_AUTO_BACKOFF_MAX_MS,
  SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS,
  SubscriptionUsageManager,
  subscriptionUsageSourceId,
} from "./subscription-usage.js";

function codexAgent(id = "codex"): AgentDefinition {
  return {
    id,
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server",
    context: { kind: "native" },
    available: true,
    codexAppServer: { status: "supported", appServerAvailable: true, transport: "stdio", contractFingerprint: "test" },
  };
}

function antigravityAgent(): AgentDefinition {
  return {
    id: ANTIGRAVITY_AGENT_ID,
    name: "Google Antigravity",
    command: "/usr/local/bin/agy",
    args: ["acp"],
    env: {},
    driver: "acp",
    context: { kind: "native" },
    version: "1.5.14",
    available: true,
    authStatus: "authenticated",
  };
}

test("staleOnly refresh skips fresh sources, probes stale or reset-elapsed sources, and coalesces concurrent calls", async () => {
  let clock = 1_000_000;
  let probes = 0;
  let releaseProbe: (() => void) | null = null;
  let nextResetAt = clock + 3_600_000;
  const published: SubscriptionUsageSnapshot[] = [];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: (snapshot) => published.push(snapshot),
    now: () => clock,
    probeCodex: async () => {
      probes += 1;
      if (releaseProbe) {
        const wait = releaseProbe;
        releaseProbe = null;
        await new Promise<void>((resolve) => {
          const prev = wait;
          releaseProbe = () => { prev(); resolve(); };
        });
      }
      return {
        state: "available",
        plan: "pro",
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor(nextResetAt / 1_000) },
        },
      };
    },
  });

  // Initial manual refresh populates a fresh snapshot.
  await manager.refreshAll();
  assert.equal(probes, 1);

  // Within soft freshness ceiling, staleOnly skips probing.
  clock += 60_000;
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 1);

  // Past soft freshness ceiling, concurrent staleOnly calls coalesce into a single probe.
  clock += SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS;
  let unlock!: () => void;
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  let gatedProbes = 0;
  const coalescingManager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async () => {
      gatedProbes += 1;
      await gate;
      return {
        state: "available",
        plan: "pro",
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor((clock + 60_000) / 1_000) },
        },
      };
    },
  });
  const first = coalescingManager.refreshAll({ staleOnly: true });
  const second = coalescingManager.refreshAll({ staleOnly: true });
  unlock();
  await Promise.all([first, second]);
  assert.equal(gatedProbes, 1, "concurrent staleOnly sweeps share one in-flight probe");

  // Even when fetchedAt is fresh (< 5m), an elapsed bucket resetsAt triggers staleOnly refresh.
  clock += 61_000; // resetsAt was clock_before + 60_000, so now it has elapsed while age is only 61s!
  await coalescingManager.refreshAll({ staleOnly: true });
  assert.equal(gatedProbes, 2, "elapsed bucket reset triggers staleOnly probe despite recent fetchedAt");
  assert.ok(published.length >= 1);
});

test("automatic refresh backs off exponentially on probe failure without advancing fetchedAt, while manual refresh bypasses backoff", async () => {
  let clock = 10_000_000;
  let shouldFail = false;
  let failureMessage = "HTTP 429 rate limited (retry-after: 0)";
  let probes = 0;

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async () => {
      probes += 1;
      if (shouldFail) throw new Error(failureMessage);
      return {
        state: "available",
        plan: "pro",
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: Math.floor((clock + 3_600_000) / 1_000) },
        },
      };
    },
  });

  // Seed initial valid snapshot.
  await manager.refreshAll();
  const initialFetchedAt = manager.inventory()[0]!.fetchedAt;
  assert.equal(probes, 1);

  // Move past soft TTL and fail: fetchedAt stays at the last good reading and 5m backoff starts.
  shouldFail = true;
  clock += SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS + 1_000;
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 2);
  assert.equal(manager.inventory()[0]!.fetchedAt, initialFetchedAt, "failed probe preserves prior fetchedAt");

  // During 5m backoff (despite retry-after: 0), staleOnly skips probing.
  clock += SUBSCRIPTION_USAGE_AUTO_BACKOFF_INITIAL_MS - 10_000;
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 2);

  // After first 5m backoff expires, second failure escalates backoff to 10m.
  clock += 11_000;
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 3);

  clock += SUBSCRIPTION_USAGE_AUTO_BACKOFF_INITIAL_MS + 60_000; // 6m < 10m
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 3, "second failure doubles automatic backoff to 10 minutes");

  // Manual refresh bypasses automatic backoff (subject only to short dedupe guard) and clears backoff on success.
  shouldFail = false;
  clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
  await manager.refreshAll();
  assert.equal(probes, 4);
  assert.ok(manager.inventory()[0]!.fetchedAt > initialFetchedAt);

  // Respects a larger retry-after header bounded by SUBSCRIPTION_USAGE_AUTO_BACKOFF_MAX_MS.
  shouldFail = true;
  failureMessage = "HTTP 429 retry-after: 900"; // 15 minutes
  clock += SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS + 1_000;
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 5);
  clock += 10 * 60_000; // 10m < 15m retry-after
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 5);
  clock += 6 * 60_000; // 16m > 15m retry-after (and <= 30m max)
  assert.ok(15 * 60_000 <= SUBSCRIPTION_USAGE_AUTO_BACKOFF_MAX_MS);
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 6);
});

test("noteTurnCompleted schedules a debounced, cooldown-bounded background probe for Google Antigravity and ignores streaming providers", async () => {
  let clock = 20_000_000;
  let agyProbes = 0;
  let codexProbes = 0;

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [antigravityAgent(), codexAgent()],
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    postTurnDebounceMs: 25,
    postTurnCooldownMs: 60_000,
    probeAntigravity: async () => {
      agyProbes += 1;
      return {
        state: "available",
        buckets: [{ id: "gemini:five_hour", label: "Gemini Models — Five-Hour Window", usedPercent: 10, remainingPercent: 90, status: "available" }],
      };
    },
    probeCodex: async () => {
      codexProbes += 1;
      return { state: "available", rateLimits: { limitId: "codex", primary: { usedPercent: 5 } } };
    },
  });

  // Streaming provider turn completion does not schedule a probe.
  manager.noteTurnCompleted("codex", "codex-app-server", { kind: "native" });
  // Back-to-back Antigravity turns debounce into one background probe.
  manager.noteTurnCompleted(ANTIGRAVITY_AGENT_ID, "acp", { kind: "native" });
  manager.noteTurnCompleted(ANTIGRAVITY_AGENT_ID, "acp", { kind: "native" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(codexProbes, 0);
  assert.equal(agyProbes, 1);

  // Another turn within the 60s cooldown does not spawn another probe.
  clock += 20_000;
  manager.noteTurnCompleted(ANTIGRAVITY_AGENT_ID, "acp", { kind: "native" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(agyProbes, 1);

  // After cooldown elapses, the next completed turn triggers a fresh probe.
  clock += 50_000;
  manager.noteTurnCompleted(ANTIGRAVITY_AGENT_ID, "acp", { kind: "native" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(agyProbes, 2);

  const expectedId = subscriptionUsageSourceId("runner-1", ANTIGRAVITY_AGENT_ID, "antigravity", { kind: "native" });
  assert.equal(manager.inventory().find((s) => s.sourceId === expectedId)?.state, "available");
  manager.shutdown();
});

test("staleOnly skips unauthenticated/not_applicable sources, joins concurrent Refresh Account, and avoids re-probing in manual Refresh All", async () => {
  let clock = 30_000_000;
  let activeProbes = 0;
  let maxConcurrentProbes = 0;
  const probedAccounts: string[] = [];
  let gateAccount: string | null = null;
  let releaseGate!: () => void;
  let gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let nextPercent = 15;

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "acct-stale-1", label: "Work 1", provider: "codex", authStatus: "authenticated" },
      { id: "acct-stale-2", label: "Work 2", provider: "codex", authStatus: "authenticated" },
      { id: "acct-stale-3", label: "Work 3", provider: "codex", authStatus: "authenticated" },
      { id: "acct-fresh", label: "Fresh", provider: "codex", authStatus: "authenticated" },
      { id: "acct-api", label: "API", provider: "codex", authStatus: "authenticated" },
      { id: "acct-unauth", label: "Signed Out", provider: "codex", authStatus: "unauthenticated" },
    ],
    resolveEnv: (_agentId, _driver, _context, providerAccountId): Record<string, string> =>
      providerAccountId === "acct-api" ? { OPENAI_API_KEY: "sk-test" } : { TEST_ACCOUNT: providerAccountId ?? "" },
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async (_agent, env) => {
      const account = env.TEST_ACCOUNT ?? "";
      probedAccounts.push(account);
      activeProbes += 1;
      maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
      if (gateAccount === account) await gate;
      // Simulate an 8-second probe so two stale accounts exceed the 15s dedupe window from start.
      clock += 8_000;
      activeProbes -= 1;
      return {
        state: "available",
        plan: "pro",
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: nextPercent, windowDurationMins: 300, resetsAt: Math.floor((clock + 3_600_000) / 1_000) },
        },
      };
    },
  });

  // Initial manual refresh populates stale accounts, acct-fresh, and records not_applicable/unauthenticated.
  await manager.refreshAll();
  assert.deepEqual(probedAccounts, ["acct-stale-1", "acct-stale-2", "acct-stale-3", "acct-fresh"]);
  assert.equal(manager.inventory().find((s) => s.providerAccountId === "acct-api")?.state, "not_applicable");
  assert.equal(manager.inventory().find((s) => s.providerAccountId === "acct-unauth")?.state, "unauthenticated");

  // Refresh acct-fresh alone later so only acct-stale-1 and acct-stale-2 are stale.
  clock += SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS - 60_000;
  probedAccounts.length = 0;
  await manager.refreshAccount("acct-fresh");
  assert.deepEqual(probedAccounts, ["acct-fresh"]);
  clock += 120_000; // acct-stale-1 & 2 are > 5m old; acct-fresh is 2m old.

  // Start a gated staleOnly sweep, then issue BOTH Refresh Account (for acct-stale-1) and manual Refresh All.
  probedAccounts.length = 0;
  nextPercent = 42;
  gateAccount = "acct-stale-1";
  gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const staleSweep = manager.refreshAll({ staleOnly: true });
  await new Promise((resolve) => setTimeout(resolve, 10));

  let accountSettledEarly = false;
  const targetedManual = manager.refreshAccount("acct-stale-1").then((inv) => {
    accountSettledEarly = true;
    return inv;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(accountSettledEarly, false, "Refresh Account waits for the active stale-only probe to finish");

  const manualAll = manager.refreshAll();
  releaseGate();
  const [, accountInventory] = await Promise.all([staleSweep, targetedManual, manualAll]);

  assert.equal(maxConcurrentProbes, 1, "probes never overlap concurrently");
  assert.equal(
    accountInventory.find((s) => s.providerAccountId === "acct-stale-1")?.buckets[0]?.usedPercent,
    42,
    "Refresh Account returns the newly probed reading after joining the active probe",
  );
  // acct-stale-1..3 were probed once by staleSweep (>15s elapsed between acct-stale-1 completion and
  // sweep end) and NOT re-probed by manualAll; manualAll still covered acct-fresh which staleSweep skipped!
  assert.deepEqual(probedAccounts, ["acct-stale-1", "acct-stale-2", "acct-stale-3", "acct-fresh"]);
  manager.shutdown();
});

test("joining an in-flight Antigravity probe retries against a newly committed launch target (#4984)", async () => {
  let clock = 50_000_000;
  let currentCommand = "/opt/agy-a/agy";
  let releaseTargetA!: () => void;
  const targetAGate = new Promise<void>((resolve) => { releaseTargetA = resolve; });
  const probedCommands: string[] = [];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [{ ...antigravityAgent(), command: currentCommand }],
    antigravityLaunchTarget: () => ({ command: currentCommand, version: "1.5.14" }),
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeAntigravity: async ({ command }) => {
      probedCommands.push(command);
      if (command === "/opt/agy-a/agy") {
        await targetAGate;
        return {
          state: "available",
          buckets: [{ id: "gemini:five_hour", label: "Gemini Models — Five-Hour Window", usedPercent: 90, remainingPercent: 10, status: "available" }],
        };
      }
      return {
        state: "available",
        buckets: [{ id: "gemini:five_hour", label: "Gemini Models — Five-Hour Window", usedPercent: 12, remainingPercent: 88, status: "available" }],
      };
    },
  });

  const first = manager.refreshAntigravitySources();
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Commit launch target B without calling selectionChanged(); syncSources() bumps sourceGeneration.
  currentCommand = "/opt/agy-b/agy";
  manager.syncSources();
  const second = manager.refreshAntigravitySources();
  releaseTargetA();
  const [, secondInventory] = await Promise.all([first, second]);

  assert.deepEqual(probedCommands, ["/opt/agy-a/agy", "/opt/agy-b/agy"]);
  assert.equal(secondInventory[0]?.buckets[0]?.usedPercent, 12, "second refresh returns target B's reading");
  manager.shutdown();
});

test("manual Refresh All probes a replacement installation when selectionChanged invalidates an in-flight stale sweep (#4984)", async () => {
  let clock = 60_000_000;
  let activeInstall = "codex-old";
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const probedCommands: string[] = [];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [{ ...codexAgent(activeInstall), command: activeInstall }],
    providerAccounts: () => [{ id: "work", label: "Work", provider: "codex", authStatus: "authenticated" }],
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async (agent) => {
      probedCommands.push(agent.command);
      if (agent.command === "codex-old") {
        await oldGate;
        return { state: "available", plan: "pro", rateLimits: { limitId: "codex", primary: { usedPercent: 95 } } };
      }
      return { state: "available", plan: "pro", rateLimits: { limitId: "codex", primary: { usedPercent: 18 } } };
    },
  });

  const staleSweep = manager.refreshAll({ staleOnly: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const manualAll = manager.refreshAll();
  activeInstall = "codex-new";
  manager.selectionChanged();
  releaseOld();
  const [, manualInventory] = await Promise.all([staleSweep, manualAll]);

  assert.deepEqual(probedCommands, ["codex-old", "codex-new"]);
  assert.equal(manualInventory[0]?.buckets[0]?.usedPercent, 18, "Refresh All probes replacement installation after invalidation");
  manager.shutdown();
});

test("manual Refresh All probes a source whose sourceGeneration changed later in a stale sweep (#4984)", async () => {
  let clock = 70_000_000;
  let currentCommand = "/opt/agy-a/agy";
  let releaseCodex!: () => void;
  const codexGate = new Promise<void>((resolve) => { releaseCodex = resolve; });
  const probedAgy: string[] = [];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [{ ...antigravityAgent(), command: currentCommand }, codexAgent()],
    antigravityLaunchTarget: () => ({ command: currentCommand, version: "1.5.14" }),
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeAntigravity: async ({ command }) => {
      probedAgy.push(command);
      return {
        state: "available",
        buckets: [{
          id: "gemini:five_hour",
          label: "Gemini Models — Five-Hour Window",
          usedPercent: command === "/opt/agy-a/agy" ? 80 : 9,
          remainingPercent: command === "/opt/agy-a/agy" ? 20 : 91,
          status: "available",
        }],
      };
    },
    probeCodex: async () => {
      await codexGate;
      return { state: "available", plan: "pro", rateLimits: { limitId: "codex", primary: { usedPercent: 25 } } };
    },
  });

  // Stale sweep completes Antigravity target A, then blocks on the later Codex probe.
  const staleSweep = manager.refreshAll({ staleOnly: true });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(probedAgy, ["/opt/agy-a/agy"]);

  // Queue manual Refresh All while staleSweep is blocked on Codex, then commit Antigravity target B.
  const manualAll = manager.refreshAll();
  currentCommand = "/opt/agy-b/agy";
  manager.syncSources();
  releaseCodex();

  const [, manualInventory] = await Promise.all([staleSweep, manualAll]);
  assert.deepEqual(probedAgy, ["/opt/agy-a/agy", "/opt/agy-b/agy"]);
  const agy = manualInventory.find((s) => s.provider === "antigravity");
  assert.equal(agy?.buckets[0]?.usedPercent, 9, "Refresh All probes target B and returns B's reading");
  manager.shutdown();
});

test("failed initial probe preserves placeholder fetchedAt while recording backoff (#4984)", async () => {
  let clock = 40_000_000;
  let probes = 0;
  const published: SubscriptionUsageSnapshot[] = [];
  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: (snapshot) => published.push(snapshot),
    now: () => clock,
    probeCodex: async () => {
      probes += 1;
      throw new Error("HTTP 429 rate limited");
    },
  });

  // Sync creates an unprobed placeholder at T0 = 40_000_000.
  manager.syncSources();
  const placeholderFetchedAt = manager.inventory()[0]!.fetchedAt;
  assert.equal(placeholderFetchedAt, 40_000_000);

  // First staleOnly probe fails at T1 = T0 + 60_000: fetchedAt stays at T0 and backoff suppresses immediate retry.
  clock += 60_000;
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 1);
  assert.equal(manager.inventory()[0]!.fetchedAt, placeholderFetchedAt, "failed empty probe preserves placeholder fetchedAt");
  assert.match(manager.inventory()[0]!.detail ?? "", /could not be refreshed/i);

  clock += 60_000;
  await manager.refreshAll({ staleOnly: true });
  assert.equal(probes, 1, "backoff prevents immediate retry after failed initial probe");
  manager.shutdown();
});

test("SessionManager invokes onTurnCompleted after a submitted Antigravity turn and skips pre-submission failures (#4984)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-sm-turn-completed-"));
  try {
    const store = new SessionStore(root);
    const baseMeta: SessionMeta = {
      sessionId: "s_agy",
      agentId: ANTIGRAVITY_AGENT_ID,
      workspaceId: "repo",
      repoPath: "/home/me/repo",
      worktreePath: null,
      driver: "acp",
      command: "/usr/local/bin/agy",
      args: ["acp"],
      env: {},
      context: { kind: "native" },
      agentSessionId: null,
      status: "idle",
      title: "Antigravity turn completion",
      config: {},
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: 0,
      createdAt: 1000,
      updatedAt: 1000,
    };
    store.create(baseMeta);
    const sm = new SessionManager(() => {}, () => {}, store, "test-runner");
    const completed: Array<{ agentId?: string; driver: string; context: unknown; providerAccountId?: string }> = [];
    sm.onTurnCompleted = (info) => { completed.push(info); };

    let failConfig = false;
    const stub = {
      resolvePermission: () => false,
      cancel: () => {},
      dispose: () => {},
      prompt: async () => "end_turn" as const,
      setConfig: async () => {
        if (failConfig) throw new Error("rejected config before submission");
      },
      agentSessionId: () => "agy-session-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any).active.set("s_agy", {
      sessionId: "s_agy",
      client: stub,
      repoPath: "/home/me/repo",
      cwd: "/home/me/repo",
      worktree: null,
      status: "idle",
      running: false,
      queue: [],
    });

    // 1. Pre-submission failure (config rejected before client.prompt) fires zero callbacks.
    failConfig = true;
    sm.prompt("s_agy", "hello before submission failure", [], undefined, { model: "bad-model" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(completed.length, 0, "pre-submission failure does not trigger onTurnCompleted");

    // 2. Normal submitted Antigravity turn invokes onTurnCompleted exactly once.
    failConfig = false;
    sm.prompt("s_agy", "normal Antigravity prompt");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(completed.length, 1, "completed Antigravity turn triggers onTurnCompleted once");
    assert.equal(completed[0]?.agentId, ANTIGRAVITY_AGENT_ID);
    assert.equal(completed[0]?.driver, "acp");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
