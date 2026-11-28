import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ANTIGRAVITY_AGENT_ID,
  SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS,
  type AgentDefinition,
  type SubscriptionUsageSnapshot,
} from "@wollipog/protocol";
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

test("staleOnly skips unauthenticated/not_applicable sources and serializes behind manual refreshAll", async () => {
  let clock = 30_000_000;
  let activeProbes = 0;
  let maxConcurrentProbes = 0;
  let probes = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "acct-ok", label: "Work", provider: "codex", authStatus: "authenticated" },
      { id: "acct-api", label: "API", provider: "codex", authStatus: "authenticated" },
      { id: "acct-unauth", label: "Signed Out", provider: "codex", authStatus: "unauthenticated" },
    ],
    resolveEnv: (_agentId, _driver, _context, providerAccountId): Record<string, string> =>
      providerAccountId === "acct-api" ? { OPENAI_API_KEY: "sk-test" } : {},
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async () => {
      probes += 1;
      activeProbes += 1;
      maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
      if (probes === 2) await firstGate;
      activeProbes -= 1;
      return {
        state: "available",
        plan: "pro",
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: Math.floor((clock + 3_600_000) / 1_000) },
        },
      };
    },
  });

  // Initial manual refresh probes acct-ok (1) and records acct-api as not_applicable, acct-unauth as unauthenticated.
  await manager.refreshAll();
  assert.equal(probes, 1);
  assert.equal(manager.inventory().find((s) => s.providerAccountId === "acct-api")?.state, "not_applicable");
  assert.equal(manager.inventory().find((s) => s.providerAccountId === "acct-unauth")?.state, "unauthenticated");

  // Past soft TTL, staleOnly probes only acct-ok (skips not_applicable and unauthenticated).
  // A manual refreshAll started concurrently waits for the in-flight staleOnly sweep rather than overlapping it.
  clock += SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS + 60_000;
  const staleSweep = manager.refreshAll({ staleOnly: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
  const manualSweep = manager.refreshAll();
  releaseFirst();
  await Promise.all([staleSweep, manualSweep]);
  assert.equal(maxConcurrentProbes, 1, "manual and staleOnly sweeps never probe concurrently");
  assert.equal(probes, 3, "staleOnly probed acct-ok once and manual refresh probed acct-ok once");
  manager.shutdown();
});
