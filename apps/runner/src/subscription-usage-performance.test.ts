import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  ANTIGRAVITY_AGENT_ID,
  antigravityCliVersionSupportsDirectUsage,
  type AgentDefinition,
  type ProviderAccountDefinition,
} from "@wollipog/protocol";
import { antigravityCredentialContext } from "./antigravity-setup.js";
import {
  ANTIGRAVITY_CREDITS_PROBE_ARGS,
  ANTIGRAVITY_DIRECT_USAGE_PROBE_ARGS,
  ANTIGRAVITY_USAGE_PROBE_ARGS,
  probeAntigravitySubscriptionUsage,
} from "./antigravity-subscription-usage.js";
import type { AgentProcess, SpawnAgentOptions } from "./spawn.js";
import { CodexAppServerDriver } from "./drivers/codex-app-server.js";
import { executableTargetIdentity } from "./discovery/resolve.js";
import { JsonRpcPeer } from "./jsonrpc.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import {
  MAX_CONCURRENT_SUBSCRIPTION_PROBES,
  SUBSCRIPTION_USAGE_LIVE_READ_TIMEOUT_MS,
  SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
  SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS,
  SubscriptionUsageManager,
  readSubscriptionIdentity,
  subscriptionIdentityFingerprint,
  subscriptionUsageSourceId,
} from "./subscription-usage.js";

const NOW = 1_796_000_000_000;

function claudeAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "claude-native",
    name: "Claude Code",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code",
    context: { kind: "native" },
    source: "discovered",
    available: true,
    claudeCode: {
      status: "ready",
      effortLevels: [],
      permissionModes: [],
      streamJsonInput: true,
      streamJsonImages: true,
      controlProtocol: true,
      forkSession: true,
      replayUserMessages: true,
      sessionNaming: true,
      auth: { status: "authenticated", billingSource: "subscription", subscriptionType: "max" },
    },
    ...overrides,
  };
}

function codexAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "codex-app",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server",
    context: { kind: "native" },
    source: "discovered",
    available: true,
    codexAppServer: { status: "supported", appServerAvailable: true, transport: "stdio", contractFingerprint: "test" },
    ...overrides,
  };
}

function antigravityAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: ANTIGRAVITY_AGENT_ID,
    name: "Google Antigravity",
    command: "/usr/local/bin/agy",
    args: ["acp"],
    env: {},
    driver: "acp",
    context: { kind: "native" },
    source: "discovered",
    version: "1.6.1",
    available: true,
    authStatus: "authenticated",
    ...overrides,
  };
}

function fakeProcess(onSpawn?: (stdout: PassThrough, stderr: PassThrough, child: AgentProcess) => void): AgentProcess {
  const child = new EventEmitter() as AgentProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { pid: Math.floor(Math.random() * 50_000) + 10_000, stdin, stdout, stderr, killed: false, exitCode: null });
  if (onSpawn) queueMicrotask(() => onSpawn(stdout, stderr, child));
  return child;
}

test("refreshAll probes distinct provider-HOME lanes concurrently while serializing sources sharing one HOME (#5346)", async () => {
  const sharedHome = "/tmp/wollipog-shared-codex-home";
  const accounts: ProviderAccountDefinition[] = [
    { id: "claude-1", provider: "claude", label: "Claude 1", authStatus: "authenticated" },
    { id: "claude-2", provider: "claude", label: "Claude 2", authStatus: "authenticated" },
    { id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" },
    { id: "codex-2", provider: "codex", label: "Codex 2", authStatus: "authenticated" },
    { id: "codex-shared-a", provider: "codex", label: "Codex Shared A", authStatus: "authenticated" },
    { id: "codex-shared-b", provider: "codex", label: "Codex Shared B", authStatus: "authenticated" },
  ];
  const envFor = (accountId?: string): Record<string, string> => {
    if (accountId === "codex-shared-a" || accountId === "codex-shared-b") {
      return { CODEX_HOME: sharedHome };
    }
    if (accountId?.startsWith("claude-")) return { CLAUDE_CONFIG_DIR: `/tmp/wollipog-${accountId}` };
    if (accountId?.startsWith("codex-")) return { CODEX_HOME: `/tmp/wollipog-${accountId}` };
    return {};
  };

  let activeDistinct = 0;
  let maxConcurrentDistinct = 0;
  let activeShared = 0;
  let maxConcurrentShared = 0;

  const track = async (isShared: boolean, delayMs: number) => {
    if (isShared) {
      activeShared += 1;
      maxConcurrentShared = Math.max(maxConcurrentShared, activeShared);
    } else {
      activeDistinct += 1;
      maxConcurrentDistinct = Math.max(maxConcurrentDistinct, activeDistinct);
    }
    try {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    } finally {
      if (isShared) activeShared -= 1;
      else activeDistinct -= 1;
    }
  };

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [claudeAgent(), codexAgent(), antigravityAgent()],
    providerAccounts: () => accounts,
    resolveEnv: (_agentId, _driver, _context, providerAccountId) => envFor(providerAccountId),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => NOW,
    probeClaude: async () => {
      await track(false, 45);
      return {
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 25, resets_at: new Date(NOW + 3_600_000).toISOString() } },
      };
    },
    probeCodex: async (_agent, env) => {
      const isShared = env.CODEX_HOME === sharedHome;
      await track(isShared, 45);
      return {
        state: "available",
        plan: "pro",
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 30, windowDurationMins: 300 } } },
      };
    },
    probeAntigravity: async () => {
      await track(false, 45);
      return {
        state: "available",
        buckets: [{ id: "gemini:5h", label: "Gemini Models — Five-Hour Window", usedPercent: 15, remainingPercent: 85, status: "available" }],
        credits: { hasCredits: true, balance: "1000" },
      };
    },
  });

  manager.syncSources();
  const t0 = performance.now();
  const inventory = await manager.refreshAll();
  const elapsedMs = performance.now() - t0;

  assert.equal(inventory.length, 7);
  assert.ok(inventory.every((s) => s.state === "available" && s.buckets.length > 0), "all 7 sources freshly available");
  assert.ok(maxConcurrentDistinct >= 4, `expected distinct provider-HOME lanes to overlap concurrently, saw max=${maxConcurrentDistinct}`);
  assert.equal(maxConcurrentShared, 1, "sources sharing the same CODEX_HOME must remain strictly serialized");
  assert.ok(elapsedMs < 260, `expected parallel refresh under 260ms (serial would exceed 315ms), got ${Math.round(elapsedMs)}ms`);
  manager.shutdown();
});

test("manual Refresh All does not stall unrelated sources behind an in-flight staleOnly sweep (#5346)", async () => {
  let clock = NOW;
  let releaseStale!: () => void;
  const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
  const events: string[] = [];
  let staleProbes = 0;

  const accounts: ProviderAccountDefinition[] = [
    { id: "codex-stale", provider: "codex", label: "Stale Codex", authStatus: "authenticated" },
    { id: "codex-fresh", provider: "codex", label: "Fresh Codex", authStatus: "authenticated" },
  ];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => accounts,
    resolveEnv: (_agentId, _driver, _context, providerAccountId) => ({ CODEX_HOME: `/tmp/wollipog-${providerAccountId}` }),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async (_agent, env) => {
      const isStale = env.CODEX_HOME?.endsWith("codex-stale");
      if (isStale) {
        staleProbes += 1;
        events.push("stale:start");
        await staleGate;
        events.push("stale:end");
      } else {
        events.push("fresh:start");
        events.push("fresh:end");
      }
      return {
        state: "available",
        plan: "pro",
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: isStale ? 40 : 12, windowDurationMins: 300 } } },
      };
    },
  });

  manager.syncSources();
  // Seed codex-fresh as recently observed so staleOnly skips it, while codex-stale stays unprobed.
  manager.observe("codex-app", "codex-app-server", { kind: "native" }, {
    provider: "codex",
    kind: "full",
    payload: { rateLimits: { limitId: "codex", primary: { usedPercent: 5, windowDurationMins: 300 } } },
  }, "codex-fresh");

  clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
  const staleSweep = manager.refreshAll({ staleOnly: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(events, ["stale:start"]);

  const manualRefresh = manager.refreshAll();
  await new Promise((resolve) => setTimeout(resolve, 15));
  // Manual Refresh All must probe codex-fresh immediately while codex-stale is still blocked!
  assert.deepEqual(events, ["stale:start", "fresh:start", "fresh:end"]);

  releaseStale();
  const [, manualInventory] = await Promise.all([staleSweep, manualRefresh]);
  assert.equal(staleProbes, 1, "in-flight stale probe is coalesced, never duplicated");
  assert.equal(manualInventory.find((s) => s.providerAccountId === "codex-fresh")?.buckets[0]?.usedPercent, 12);
  assert.equal(manualInventory.find((s) => s.providerAccountId === "codex-stale")?.buckets[0]?.usedPercent, 40);
  manager.shutdown();
});

test("Claude refresh verifies canonical orgId before get_usage, catches same-email orgId switches, rejects failed status checks, and clears prior windows when orgId is absent (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-claude-parallel-id-"));
  const statePath = join(dir, "state.json");
  const counterPath = join(dir, "auth-status-count.txt");
  const fakeClaude = join(dir, "fake-claude.cjs");
  writeFileSync(statePath, JSON.stringify({ email: "alice@example.test", orgId: "org-alice-1", orgName: "Shared Org", usagePct: 21, onlyOldWindow: true }));
  writeFileSync(counterPath, "0");
  writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
if (args[0] === "auth" && args[1] === "status") {
  const count = Number(fs.readFileSync(${JSON.stringify(counterPath)}, "utf8")) + 1;
  fs.writeFileSync(${JSON.stringify(counterPath)}, String(count));
  if (state.failAuthStatus) {
    process.stderr.write("temporary auth status failure\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    email: state.email,
    ...(state.omitOrgId ? {} : { orgId: state.orgId }),
  }) + "\\n");
  process.exit(0);
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type !== "control_request") continue;
    if (msg.request?.subtype === "get_usage") {
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            subscription_type: "max",
            rate_limits_available: true,
            rate_limits: {
              five_hour: { utilization: state.usagePct, resets_at: new Date(${NOW} + 3600_000).toISOString() },
              ...(state.onlyOldWindow ? { seven_day_opus: { utilization: 77, resets_at: new Date(${NOW} + 86400_000).toISOString() } } : {}),
            },
          },
        },
      }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`);
  chmodSync(fakeClaude, 0o755);

  try {
    let clock = NOW;
    const readAuthCount = () => Number(readFileSync(counterPath, "utf8"));
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent({ command: fakeClaude })],
      providerAccounts: () => [{ id: "personal", provider: "claude", label: "Personal", authStatus: "authenticated" }],
      resolveEnv: () => ({ PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: dir }),
      authorizeProbe: () => ({ cwd: dir }),
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    // Run 1: establishes canonical orgId fingerprint + windows.
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-1", orgName: "Shared Org", usagePct: 21, onlyOldWindow: true,
    }));
    const first = await manager.refreshAll();
    const firstIdentity = first[0]?.subscriptionIdentity;
    assert.ok(firstIdentity);
    assert.equal(readAuthCount(), 1);
    assert.equal(first[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 21);
    assert.equal(first[0]?.buckets.find((b) => b.id === "seven_day_opus")?.usedPercent, 77);

    // Run 2 (same email + same org name, ONLY orgId switches): canonical orgId verification catches
    // the switch and clears old-only windows before merging the new org's readings!
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-2", orgName: "Shared Org", usagePct: 14, onlyOldWindow: false,
    }));
    const second = await manager.refreshAll();
    const secondIdentity = second[0]?.subscriptionIdentity;
    assert.equal(readAuthCount(), 2, "canonical claude auth status runs on every refresh");
    assert.ok(secondIdentity && secondIdentity !== firstIdentity);
    assert.equal(second[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 14);
    assert.equal(second[0]?.buckets.find((b) => b.id === "seven_day_opus"), undefined, "old org windows cleared before applying new org usage");

    // Run 3 (auth status transiently fails while org switches): unverified cold reading MUST NOT
    // merge into the prior organization's snapshot or alter its fingerprint/windows (R2-F2)!
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-1", orgName: "Shared Org", usagePct: 88, onlyOldWindow: true, failAuthStatus: true,
    }));
    const third = await manager.refreshAll();
    assert.equal(readAuthCount(), 3);
    assert.equal(third[0]?.subscriptionIdentity, secondIdentity, "failed auth status retains previous verified identity");
    assert.equal(third[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 14, "unverified reading must never overwrite prior org snapshot");
    assert.equal(third[0]?.buckets.find((b) => b.id === "seven_day_opus"), undefined, "unverified reading must never merge foreign windows into prior org");
    assert.match(third[0]?.detail ?? "", /latest Claude refresh failed/i);

    // Run 4 (auth status succeeds but omits orgId): prior identity and windows are cleared cleanly!
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-2", orgName: "Shared Org", usagePct: 45, onlyOldWindow: false, omitOrgId: true,
    }));
    const fourth = await manager.refreshAll();
    assert.equal(readAuthCount(), 4);
    assert.equal(fourth[0]?.subscriptionIdentity, undefined, "missing orgId clears prior canonical identity");
    assert.equal(fourth[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 45);
    assert.equal(fourth[0]?.buckets.find((b) => b.id === "seven_day_opus"), undefined);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity uses direct `agy usage` on >= 1.5.22, overlaps parallelCredits, and aborts /credits on unauthenticated /usage (#5346)", async () => {
  assert.equal(antigravityCliVersionSupportsDirectUsage("1.5.21"), false);
  assert.equal(antigravityCliVersionSupportsDirectUsage("1.5.22-rc.1"), false);
  assert.equal(antigravityCliVersionSupportsDirectUsage("1.5.22"), true);
  assert.equal(antigravityCliVersionSupportsDirectUsage("1.6.1"), true);

  const spawnedArgs: string[][] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const context = antigravityCredentialContext({}, { managed: true });

  const result = await probeAntigravitySubscriptionUsage({
    command: "/managed/agy",
    version: "1.6.1",
    parallelCredits: true,
    cwd: process.cwd(),
    context,
    timeoutMs: 2_000,
    now: () => NOW,
    deps: {
      spawn: ((opts: SpawnAgentOptions) => {
        spawnedArgs.push([...opts.args]);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const isUsage = opts.args[0] === "usage";
        return fakeProcess((stdout, _stderr, child) => {
          setTimeout(() => {
            inFlight -= 1;
            if (isUsage) {
              stdout.write(JSON.stringify({
                event: "command_result",
                command: {
                  name: "usage",
                  data: {
                    groups: [{
                      name: "Gemini Models",
                      buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.72, reset_time: new Date(NOW + 3600_000).toISOString() }],
                    }],
                  },
                },
              }) + "\n");
            } else {
              stdout.write(JSON.stringify({
                event: "command_result",
                command: { name: "credits", data: { remaining_credits: 1200 } },
              }) + "\n");
            }
            stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", num_turns: 0 } }) + "\n");
            child.emit("close", 0, null);
          }, 25);
        });
      }) as never,
      kill: (() => {}) as never,
    },
  });

  assert.equal(result.state, "available");
  assert.equal(result.credits?.balance, "1200");
  assert.equal(maxInFlight, 2, "usage and credits overlap concurrently when parallelCredits is enabled");
  assert.deepEqual(spawnedArgs, [
    [...ANTIGRAVITY_DIRECT_USAGE_PROBE_ARGS],
    [...ANTIGRAVITY_CREDITS_PROBE_ARGS],
  ]);

  // Older CLI (< 1.5.22) keeps legacy `-p /usage` args.
  const legacyArgs: string[][] = [];
  await probeAntigravitySubscriptionUsage({
    command: "/managed/agy",
    version: "1.5.14",
    cwd: process.cwd(),
    context,
    timeoutMs: 2_000,
    now: () => NOW,
    deps: {
      spawn: ((opts: SpawnAgentOptions) => {
        legacyArgs.push([...opts.args]);
        return fakeProcess((stdout, _stderr, child) => {
          const isUsage = opts.args.includes("/usage");
          stdout.write(JSON.stringify({
            event: "command_result",
            command: {
              name: isUsage ? "usage" : "credits",
              data: isUsage
                ? { groups: [{ name: "Gemini", buckets: [{ id: "g", window: "5h", remaining_fraction: 0.5 }] }] }
                : { remaining_credits: 10 },
            },
          }) + "\n");
          stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", num_turns: 0 } }) + "\n");
          child.emit("close", 0, null);
        });
      }) as never,
      kill: (() => {}) as never,
    },
  });
  assert.deepEqual(legacyArgs[0], [...ANTIGRAVITY_USAGE_PROBE_ARGS]);

  // Parallel credits probe is immediately aborted/killed when /usage reports unauthenticated.
  let creditsKilled = 0;
  const unauthResult = await probeAntigravitySubscriptionUsage({
    command: "/managed/agy",
    version: "1.6.1",
    parallelCredits: true,
    cwd: process.cwd(),
    context,
    timeoutMs: 2_000,
    now: () => NOW,
    deps: {
      spawn: ((opts: SpawnAgentOptions) => {
        const isUsage = opts.args[0] === "usage";
        return fakeProcess((_stdout, stderr, child) => {
          (child as unknown as { __isCredits?: boolean }).__isCredits = !isUsage;
          if (isUsage) {
            stderr.write("Authentication required. Please visit the URL to log in:\n");
          }
          // Credits intentionally hangs until aborted.
        });
      }) as never,
      kill: ((child: AgentProcess) => {
        if ((child as unknown as { __isCredits?: boolean }).__isCredits) creditsKilled += 1;
      }) as never,
    },
  });
  assert.equal(unauthResult.state, "unauthenticated");
  assert.equal(creditsKilled, 1, "in-flight /credits child is killed immediately when /usage reports unauthenticated");
});

test("SubscriptionUsageManager reuses live Codex session usage readers and falls back cleanly on null or error (#5346)", async () => {
  let clock = NOW;
  let coldCodexCalls = 0;
  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" },
    ],
    resolveEnv: (_agentId, _driver, _context, accountId): Record<string, string> =>
      ({ CODEX_HOME: `/tmp/live-${accountId}` }),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    readLiveUsage: async () => ({
      provider: "codex",
      state: "available",
      plan: "pro",
      rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 14, windowDurationMins: 300 } } },
    }),
  });

  manager.syncSources();
  const liveInventory = await manager.refreshAll();
  assert.equal(liveInventory.find((s) => s.provider === "codex")?.buckets[0]?.usedPercent, 14);

  // Verify fallback when readLiveUsage throws and cold probe receives remaining bounded timeout.
  let observedColdTimeout = 0;
  const fallbackManager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [{ id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" }],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/live-fallback" }),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    readLiveUsage: async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new Error("live channel unavailable");
    },
    probeCodex: async (_agent, _env, timeoutMs) => {
      coldCodexCalls += 1;
      observedColdTimeout = timeoutMs ?? 0;
      return {
        state: "available",
        plan: "pro",
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 55, windowDurationMins: 300 } } },
      };
    },
  });
  fallbackManager.syncSources();
  const fallbackInv = await fallbackManager.refreshAll();
  assert.equal(coldCodexCalls, 1);
  assert.equal(fallbackInv[0]?.buckets[0]?.usedPercent, 55);
  assert.ok(
    observedColdTimeout > 0 && observedColdTimeout < SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
    `cold fallback timeout (${observedColdTimeout}ms) must deduct live wait time from ${SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS}ms`,
  );
  manager.shutdown();
  fallbackManager.shutdown();

  // Verify sourceId helper stays Windows-safe (no colons).
  const safeId = subscriptionUsageSourceId("runner-1", "codex-app", "codex", { kind: "native" }, "codex-1");
  assert.ok(safeId && !safeId.includes(":"));
});

function fakeChild(): AgentProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean } {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 12345,
    exitCode: null,
    killed: false,
    kill: () => true,
  }) as unknown as AgentProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean };
}

test("CodexAppServerDriver.readSubscriptionUsage queries existing peer and returns null when unavailable (#5346)", async () => {
  const child = fakeChild();
  const driver = new CodexAppServerDriver(
    {
      command: "codex",
      args: ["app-server"],
      cwd: "/tmp/work",
      env: {},
      config: { permissionMode: "on-request" } as any,
      context: { kind: "native" },
    },
    { onEvent: () => {}, onStderr: () => {}, onExit: () => {} },
  );

  // Without an active peer/child, returns null cleanly.
  assert.equal(await driver.readSubscriptionUsage(500), null);

  let mode: "chatgpt" | "apiKey" | "unauthenticated" | "error" = "chatgpt";
  const peer = new JsonRpcPeer(child.stdin, child.stdout);
  const requests: string[] = [];
  let buf = "";
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      requests.push(msg.method);
      if (mode === "error") {
        child.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: "boom" } }) + "\n");
      } else if (msg.method === "account/read") {
        const account = mode === "unauthenticated"
          ? null
          : mode === "apiKey"
            ? { type: "apiKey" }
            : { type: "chatgpt", planType: "pro", email: "user@example.test" };
        child.stdout.write(JSON.stringify({ id: msg.id, result: { account } }) + "\n");
      } else if (msg.method === "account/rateLimits/read") {
        child.stdout.write(JSON.stringify({
          id: msg.id,
          result: { rateLimits: { limitId: "codex", primary: { usedPercent: 31, windowDurationMins: 300 } } },
        }) + "\n");
      }
    }
  });
  (driver as any).child = child;
  (driver as any).peer = peer;

  const available = await driver.readSubscriptionUsage(1_000);
  assert.equal(available?.provider, "codex");
  assert.equal(available?.provider === "codex" && available.state, "available");
  assert.equal(available?.provider === "codex" && available.plan, "pro");
  assert.deepEqual(requests, ["account/read", "account/rateLimits/read"]);

  mode = "apiKey";
  const apiKey = await driver.readSubscriptionUsage(1_000);
  assert.equal(apiKey?.provider === "codex" && apiKey.state, "not_applicable");

  mode = "unauthenticated";
  const unauth = await driver.readSubscriptionUsage(1_000);
  assert.equal(unauth?.provider === "codex" && unauth.state, "unauthenticated");

  mode = "error";
  assert.equal(await driver.readSubscriptionUsage(1_000), null);

  driver.dispose();
  assert.equal(await driver.readSubscriptionUsage(500), null);
});

test("SessionManager.readLiveSubscriptionUsage enforces Codex account, HOME, profile, identity, execution-target, env, and review isolation (#5346)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-live-usage-isolation-"));
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  const manager = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-1",
    undefined,
    (() => { throw new Error("nothing may spawn"); }) as never,
    dataDir,
    1,
  );
  const homeA = join(root, "home-a");
  const homeB = join(root, "home-b");
  const accountA: ProviderAccountDefinition = {
    id: "codex-a",
    label: "Codex A",
    provider: "codex",
    authStatus: "authenticated",
    profile: { id: "profile-a", access: "granted" },
  };
  (manager as any).providerAccounts = () => [accountA];

  const calls: string[] = [];
  const register = (
    sessionId: string,
    opts: {
      review?: boolean;
      executionTarget?: { adapter: "host" | "cloud" | "container"; id: string; label: string };
      running: boolean;
      providerAccountId?: string;
      providerProfileId?: string;
      launchSubscriptionIdentity?: string;
      launchEnv: Record<string, string>;
      replyPct: number;
    },
  ) => {
    mkdirSync(join(dataDir, "sessions", sessionId), { recursive: true });
    (store as any).writeMeta({
      sessionId,
      workspaceId: "ws",
      workspacePath: "/repo",
      agentId: "codex-app",
      driver: "codex-app-server",
      command: "codex",
      args: [],
      useWorktree: false,
      context: { kind: "native" },
      ...(opts.review ? { review: { repo: "o/r", pr: 1, headSha: "a".repeat(40), round: 1 } as any } : {}),
      ...(opts.executionTarget ? { executionTarget: opts.executionTarget } : {}),
      ...(opts.providerAccountId ? { providerAccountId: opts.providerAccountId } : {}),
      ...(opts.providerProfileId ? { providerProfileId: opts.providerProfileId } : {}),
      createdAt: NOW,
      updatedAt: NOW,
    } as any);
    (manager as any).active.set(sessionId, {
      sessionId,
      providerReady: true,
      providerLaunchPending: false,
      status: "idle",
      running: opts.running,
      context: { kind: "native" },
      launchEnv: opts.launchEnv,
      ...(opts.launchSubscriptionIdentity ? { launchSubscriptionIdentity: opts.launchSubscriptionIdentity } : {}),
      client: {
        providerProcessLive: () => true,
        readSubscriptionUsage: async () => {
          calls.push(sessionId);
          return {
            provider: "codex",
            state: "available",
            plan: "pro",
            rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: opts.replyPct, windowDurationMins: 300 } } },
          };
        },
      },
    });
  };

  try {
    // Disqualified candidates: review session, cloud/container execution targets, wrong HOME,
    // wrong profile, wrong subscription identity, workspace API key override.
    register("s_review", { review: true, running: false, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeA }, replyPct: 91 });
    register("s_cloud", { executionTarget: { adapter: "cloud", id: "cloud-1", label: "Cloud" }, running: false, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeA }, replyPct: 96 });
    register("s_container", { executionTarget: { adapter: "container", id: "ctr-1", label: "Container" }, running: false, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeA }, replyPct: 97 });
    register("s_other_home", { running: false, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeB }, replyPct: 92 });
    register("s_old_profile", { running: false, providerAccountId: "codex-a", providerProfileId: "profile-old", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeA }, replyPct: 93 });
    register("s_old_identity", { running: false, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-stale", launchEnv: { CODEX_HOME: homeA }, replyPct: 98 });
    register("s_api_override", { running: false, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeA, OPENAI_API_KEY: "sk-override" }, replyPct: 94 });

    // Only ineligible sessions present -> must return null without calling any of them.
    const none = await manager.readLiveSubscriptionUsage(
      codexAgent(),
      "codex",
      "codex-a",
      { CODEX_HOME: homeA },
      1_000,
      "fp-a",
    );
    assert.equal(none, null);
    assert.deepEqual(calls, []);

    // Add both a busy and an idle matching host session -> prefers the idle session first.
    register("s_good_busy", { running: true, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeA }, replyPct: 44 });
    register("s_good_idle", { running: false, providerAccountId: "codex-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CODEX_HOME: homeA }, replyPct: 24 });
    const matched = await manager.readLiveSubscriptionUsage(
      codexAgent(),
      "codex",
      "codex-a",
      { CODEX_HOME: homeA },
      1_000,
      "fp-a",
    );
    assert.equal(matched?.provider, "codex");
    assert.equal(matched?.subscriptionIdentity, "fp-a");
    assert.deepEqual(calls, ["s_good_idle"]);
  } finally {
    manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("live usage rejects stale-identity Codex and Claude peers across repeated refreshes after a HOME account switch (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-live-id-switch-"));
  const fakeCodex = join(dir, "fake-codex.cjs");
  writeFileSync(fakeCodex, `#!${process.execPath}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "account/read") process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt", planType: "pro", email: "b@example.test" } } }) + "\\n");
    else if (msg.method === "account/rateLimits/read") process.stdout.write(JSON.stringify({ id: msg.id, result: { rateLimits: { limitId: "codex", primary: { usedPercent: 18, windowDurationMins: 300 } } } }) + "\\n");
  }
});
`);
  chmodSync(fakeCodex, 0o755);

  try {
    let clock = NOW;
    const fpA = subscriptionIdentityFingerprint(JSON.stringify(["codex", "a@example.test", "acct-a"]))!;
    const fpB = subscriptionIdentityFingerprint(JSON.stringify(["codex", "b@example.test", "acct-b"]))!;
    let currentRawIdentity = JSON.stringify(["codex", "a@example.test", "acct-a"]);

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [codexAgent({ command: fakeCodex })],
      providerAccounts: () => [{ id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" }],
      resolveEnv: () => ({ CODEX_HOME: dir }),
      authorizeProbe: () => ({ cwd: dir }),
      resolveSubscriptionIdentity: async () => currentRawIdentity,
      // Mock live peer stays stuck on account A (91%) even after disk switches to account B (18%).
      readLiveUsage: async () => ({
        provider: "codex",
        state: "available",
        plan: "pro",
        subscriptionIdentity: fpA,
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 91, windowDurationMins: 300 }, secondary: { usedPercent: 88, windowDurationMins: 10080 } } },
      }),
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    // Refresh 0 (under account A): matching live identity A is accepted.
    const r0 = await manager.refreshAll();
    assert.equal(r0[0]?.subscriptionIdentity, fpA);
    assert.equal(r0[0]?.buckets.length, 2);
    assert.equal(r0[0]?.buckets[0]?.usedPercent, 91);

    // Switch HOME to account B while mock live peer stays on A. Refresh TWICE past dedupe!
    currentRawIdentity = JSON.stringify(["codex", "b@example.test", "acct-b"]);
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const r1 = await manager.refreshAll();
    assert.equal(r1[0]?.subscriptionIdentity, fpB);
    assert.equal(r1[0]?.buckets.length, 1, "A's secondary window never leaks into B");
    assert.equal(r1[0]?.buckets[0]?.usedPercent, 18, "first refresh after switch rejects stale live peer A");

    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const r2 = await manager.refreshAll();
    assert.equal(r2[0]?.subscriptionIdentity, fpB);
    assert.equal(r2[0]?.buckets.length, 1);
    assert.equal(r2[0]?.buckets[0]?.usedPercent, 18, "second refresh after switch still rejects stale live peer A");
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overlapping staleOnly and manual refreshes serialize shared canonical provider HOMEs including symlink aliases (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-canonical-home-"));
  const realHome = join(dir, "real-home");
  const aliasHome = join(dir, "alias-home");
  const otherHome = join(dir, "other-home");
  mkdirSync(realHome);
  mkdirSync(otherHome);
  symlinkSync(realHome, aliasHome);

  try {
    let clock = NOW;
    let releaseStaleB!: () => void;
    const staleBGate = new Promise<void>((resolve) => { releaseStaleB = resolve; });
    const events: string[] = [];
    let sharedInFlight = 0;
    let maxSharedInFlight = 0;
    let gateB = false;

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [codexAgent()],
      providerAccounts: () => [
        { id: "fresh-a", provider: "codex", label: "Fresh A", authStatus: "authenticated" },
        { id: "stale-b", provider: "codex", label: "Stale B", authStatus: "authenticated" },
        { id: "other-c", provider: "codex", label: "Other C", authStatus: "authenticated" },
      ],
      resolveEnv: (_agentId, _driver, _context, accountId) => {
        if (accountId === "fresh-a") return { CODEX_HOME: aliasHome };
        if (accountId === "stale-b") return { CODEX_HOME: realHome };
        return { CODEX_HOME: otherHome };
      },
      authorizeProbe: () => ({ cwd: dir }),
      publish: () => {},
      now: () => clock,
      probeCodex: async (_agent, env) => {
        const home = env.CODEX_HOME!;
        const isShared = home === realHome || home === aliasHome;
        const label = home === realHome ? "B" : home === aliasHome ? "A" : "C";
        events.push(`${label}:start`);
        if (isShared) {
          sharedInFlight += 1;
          maxSharedInFlight = Math.max(maxSharedInFlight, sharedInFlight);
        }
        try {
          if (label === "B" && gateB) await staleBGate;
          else await new Promise((resolve) => setTimeout(resolve, 25));
        } finally {
          if (isShared) sharedInFlight -= 1;
          events.push(`${label}:end`);
        }
        return {
          state: "available",
          plan: "pro",
          rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 10, windowDurationMins: 300 } } },
        };
      },
    });
    manager.syncSources();

    // First single-sweep test: aliasHome (A) and realHome (B) resolve to the same canonical directory.
    await manager.refreshAll();
    assert.equal(maxSharedInFlight, 1, "symlink alias and real HOME must never exceed concurrency 1");

    // Seed stale-b as stale while fresh-a and other-c stay fresh.
    clock += 20_000;
    await manager.refreshAccount("fresh-a");
    await manager.refreshAccount("other-c");
    events.length = 0;
    sharedInFlight = 0;
    maxSharedInFlight = 0;
    gateB = true;

    const staleSweep = manager.refreshAll({ staleOnly: true, maxAgeMs: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(events, ["B:start"]);

    // Advance past dedupe so fresh-a and other-c are eligible for manual Refresh All.
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const manualRefresh = manager.refreshAll();
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Independent HOME C completes immediately, while A (sharing B's canonical HOME) waits for B!
    assert.ok(events.includes("C:start") && events.includes("C:end"), "independent HOME runs immediately");
    assert.ok(!events.includes("A:start"), "shared canonical HOME A must wait until stale B settles");

    releaseStaleB();
    await Promise.all([staleSweep, manualRefresh]);
    assert.equal(maxSharedInFlight, 1, "cross-request shared HOME concurrency stays 1");
    assert.ok(events.indexOf("B:end") < events.indexOf("A:start"), "A starts strictly after B finishes");
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveEnv failure on one source is contained without aborting healthy sources on manual or staleOnly sweeps (#5346)", async () => {
  let clock = NOW;
  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "broken", provider: "codex", label: "Broken", authStatus: "authenticated" },
      { id: "healthy", provider: "codex", label: "Healthy", authStatus: "authenticated" },
    ],
    resolveEnv: (_agentId, _driver, _context, accountId) => {
      if (accountId === "broken") throw new Error("missing runner-local environment variable");
      return { CODEX_HOME: "/tmp/healthy-codex" };
    },
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async () => ({
      state: "available",
      plan: "pro",
      rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 22, windowDurationMins: 300 } } },
    }),
  });
  manager.syncSources();

  const manual = await manager.refreshAll();
  assert.equal(manual.find((s) => s.providerAccountId === "healthy")?.buckets[0]?.usedPercent, 22);
  assert.equal(manual.find((s) => s.providerAccountId === "broken")?.state, "unavailable");

  clock += 10 * 60_000;
  const stale = await manager.refreshAll({ staleOnly: true, maxAgeMs: 60_000 });
  assert.equal(stale.find((s) => s.providerAccountId === "healthy")?.buckets[0]?.usedPercent, 22);
  manager.shutdown();
});

test("multiple hung live candidates share one short budget so cold fallback completes inside deadline (#5346)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-live-budget-"));
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  const sessionManager = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-1",
    undefined,
    (() => { throw new Error("nothing may spawn"); }) as never,
    dataDir,
    1,
  );
  const home = join(root, "codex-home");
  const observedTimeouts: number[] = [];

  for (const id of ["s_hung_1", "s_hung_2", "s_hung_3"]) {
    mkdirSync(join(dataDir, "sessions", id), { recursive: true });
    (store as any).writeMeta({
      sessionId: id,
      workspaceId: "ws",
      workspacePath: "/repo",
      agentId: "codex-app",
      driver: "codex-app-server",
      command: "codex",
      args: [],
      useWorktree: false,
      context: { kind: "native" },
      providerAccountId: "codex-1",
      createdAt: NOW,
      updatedAt: NOW,
    } as any);
    (sessionManager as any).active.set(id, {
      sessionId: id,
      providerReady: true,
      providerLaunchPending: false,
      status: "idle",
      running: false,
      context: { kind: "native" },
      launchEnv: { CODEX_HOME: home },
      client: {
        providerProcessLive: () => true,
        readSubscriptionUsage: (timeoutMs: number) => {
          observedTimeouts.push(timeoutMs);
          return new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs));
        },
      },
    });
  }

  try {
    const start = performance.now();
    const res = await sessionManager.readLiveSubscriptionUsage(
      codexAgent(),
      "codex",
      "codex-1",
      { CODEX_HOME: home },
      300,
    );
    const elapsed = performance.now() - start;
    assert.equal(res, null);
    assert.ok(observedTimeouts.length >= 1);
    assert.ok(elapsed < 600, `3 hung live candidates must share the 300ms budget, took ${elapsed.toFixed(1)}ms`);
    assert.ok(SUBSCRIPTION_USAGE_LIVE_READ_TIMEOUT_MS <= 2_500);
  } finally {
    sessionManager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("manual Refresh All retries Antigravity target B when target A is invalidated mid-flight alongside a stale sweep (#5346)", async () => {
  let clock = NOW;
  let releaseCodex!: () => void;
  const codexGate = new Promise<void>((resolve) => { releaseCodex = resolve; });
  let releaseAgyA!: () => void;
  const agyAGate = new Promise<void>((resolve) => { releaseAgyA = resolve; });

  let currentAgyTarget = { command: "/opt/agy-a", version: "1.6.1", managed: true };
  const probedCommands: string[] = [];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [
      codexAgent(),
      antigravityAgent({ command: currentAgyTarget.command, version: currentAgyTarget.version }),
    ],
    providerAccounts: () => [{ id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" }],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/f7-codex" }),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    antigravityLaunchTarget: () => currentAgyTarget,
    acquireAntigravityLaunch: () => ({ ...currentAgyTarget, context: antigravityCredentialContext({}, { managed: true }), release: () => {} }),
    publish: () => {},
    now: () => clock,
    probeCodex: async () => {
      await codexGate;
      return {
        state: "available",
        plan: "pro",
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 11, windowDurationMins: 300 } } },
      };
    },
    probeAntigravity: async (opts) => {
      probedCommands.push(opts.command);
      if (opts.command === "/opt/agy-a") await agyAGate;
      return {
        state: "available",
        buckets: [{ id: "gemini_5h", label: "Gemini 5h", usedPercent: opts.command === "/opt/agy-b" ? 42 : 99 }],
      };
    },
  });
  manager.syncSources();

  // Seed Antigravity as fresh so staleOnly only probes Codex.
  const staleSweep = manager.refreshAll({ staleOnly: true });
  await new Promise((resolve) => setTimeout(resolve, 15));

  // Start manual Refresh All -> probes Antigravity A while joining Codex.
  const manualRefresh = manager.refreshAll();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(probedCommands, ["/opt/agy-a"]);

  // Switch Antigravity to target B and syncSources BEFORE releasing either gate.
  currentAgyTarget = { command: "/opt/agy-b", version: "1.6.2", managed: true };
  manager.syncSources();

  releaseAgyA();
  releaseCodex();
  const [, manualInventory] = await Promise.all([staleSweep, manualRefresh]);
  assert.deepEqual(probedCommands, ["/opt/agy-a", "/opt/agy-b"], "manual refresh must converge onto replacement target B");
  assert.equal(manualInventory.find((s) => s.provider === "antigravity")?.buckets[0]?.usedPercent, 42);
  manager.shutdown();
});

test("parallel Antigravity credits stays disabled after a managed upgrade until the new target earns zero-turn verification (#5346)", async () => {
  let clock = NOW;
  let currentAgyTarget = { command: "/opt/agy-v1", version: "1.6.1", managed: true };
  const observedParallel: Array<{ command: string; parallelCredits: boolean }> = [];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [antigravityAgent({ command: currentAgyTarget.command, version: currentAgyTarget.version })],
    resolveEnv: () => ({}),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    antigravityLaunchTarget: () => currentAgyTarget,
    acquireAntigravityLaunch: () => ({ ...currentAgyTarget, context: antigravityCredentialContext({}, { managed: true }), release: () => {} }),
    publish: () => {},
    now: () => clock,
    probeAntigravity: async (opts) => {
      observedParallel.push({ command: opts.command, parallelCredits: Boolean(opts.parallelCredits) });
      return {
        state: "available",
        buckets: [{ id: "gemini_5h", label: "Gemini 5h", usedPercent: 15 }],
      };
    },
  });
  manager.syncSources();

  // First refresh on v1: unverified -> sequential (parallelCredits: false).
  await manager.refreshAll();
  // Second refresh on v1: verified -> parallel (parallelCredits: true).
  clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
  await manager.refreshAll();

  // Upgrade to ready managed v2: snapshot remains available, but v2 has not earned verification yet!
  currentAgyTarget = { command: "/opt/agy-v2", version: "1.6.2", managed: true };
  manager.syncSources();
  clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
  await manager.refreshAll();

  // Next refresh on v2: now v2 has earned verification -> parallelCredits: true!
  clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
  await manager.refreshAll();

  assert.deepEqual(observedParallel, [
    { command: "/opt/agy-v1", parallelCredits: false },
    { command: "/opt/agy-v1", parallelCredits: true },
    { command: "/opt/agy-v2", parallelCredits: false },
    { command: "/opt/agy-v2", parallelCredits: true },
  ]);
  manager.shutdown();
});

test("replaced Claude executable triggers rediscovery and receives neither auth status nor get_usage (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-claude-replaced-"));
  const fakeClaude = join(dir, "fake-claude.cjs");
  const markerPath = join(dir, "invocations.log");
  writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerPath)}, "v1:" + process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "auth") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "a@example.test", orgId: "org-1" }) + "\\n");
  process.exit(0);
}
process.stdin.on("data", (chunk) => {
  for (const line of String(chunk).split("\\n").filter(Boolean)) {
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "get_usage") {
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id, response: { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 12 } } } },
      }) + "\\n");
    }
  }
});
`);
  chmodSync(fakeClaude, 0o755);
  const originalIdentity = executableTargetIdentity(fakeClaude);
  assert.ok(originalIdentity);

  try {
    let clock = NOW;
    let targetChangedCount = 0;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent({
        command: fakeClaude,
        installation: {
          id: "inst-claude",
          path: fakeClaude,
          via: "path",
          targetIdentity: originalIdentity,
        },
      })],
      providerAccounts: () => [{ id: "personal", provider: "claude", label: "Personal", authStatus: "authenticated" }],
      resolveEnv: () => ({ PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: dir }),
      authorizeProbe: () => ({ cwd: dir }),
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      onTargetChanged: () => { targetChangedCount += 1; },
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    const first = await manager.refreshAll();
    assert.equal(first[0]?.buckets[0]?.usedPercent, 12);

    // Replace the executable at the exact same path with a different script.
    writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerPath)}, "v2:" + process.argv.slice(2).join(" ") + "\\n");
process.exit(0);
`);
    chmodSync(fakeClaude, 0o755);

    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const second = await manager.refreshAll();
    assert.equal(targetChangedCount, 1, "rediscovery must be requested when executable identity changed");
    assert.equal(second[0]?.state, "unavailable");
    const log = readFileSync(markerPath, "utf8");
    assert.ok(!log.includes("v2:"), `replacement executable must receive neither auth status nor get_usage, got:\n${log}`);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inherited runnerEnvironment CODEX_HOME and explicit CODEX_HOME serialize on one lane (#5346)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-inherited-home-"));
  const sharedHome = join(dir, "shared-codex");
  mkdirSync(sharedHome);
  try {
    let active = 0;
    let maxActive = 0;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      runnerEnvironment: { ...process.env, CODEX_HOME: sharedHome },
      agents: () => [codexAgent()],
      providerAccounts: () => [
        { id: "inherited", provider: "codex", label: "Inherited", authStatus: "authenticated" },
        { id: "explicit", provider: "codex", label: "Explicit", authStatus: "authenticated" },
      ],
      resolveEnv: (_agentId, _driver, _context, accountId): Record<string, string> =>
        accountId === "explicit" ? { CODEX_HOME: sharedHome } : {},
      authorizeProbe: () => ({ cwd: dir }),
      publish: () => {},
      now: () => NOW,
      probeCodex: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 35));
        active -= 1;
        return {
          state: "available",
          plan: "pro",
          rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 17, windowDurationMins: 300 } } },
        };
      },
    });
    manager.syncSources();
    await manager.refreshAll();
    assert.equal(maxActive, 1, "inherited and explicit CODEX_HOME pointing to the same directory must serialize");
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queued Antigravity source waiting behind saturated lane workers still probes replacement target B (#5346)", async () => {
  let releaseCodex!: () => void;
  const codexGate = new Promise<void>((resolve) => { releaseCodex = resolve; });
  let startedCodex = 0;
  let currentAgyTarget = { command: "/opt/agy-queued-a", version: "1.6.1", managed: true };
  const probedAgyCommands: string[] = [];

  // Create MAX_CONCURRENT_SUBSCRIPTION_PROBES + 2 distinct Codex lanes plus Antigravity so
  // even after Antigravity runs or waits behind a full worker pool, target transitions are never lost.
  const accounts: ProviderAccountDefinition[] = Array.from(
    { length: MAX_CONCURRENT_SUBSCRIPTION_PROBES + 2 },
    (_, i) => ({ id: `codex-${i}`, provider: "codex", label: `Codex ${i}`, authStatus: "authenticated" }),
  );
  // Put all 18 Codex accounts in 17 distinct HOMEs + 1 shared multi-source lane so Antigravity
  // (weight 3) queues behind higher-weight multi-source lanes (weight 4 each) while workers fill up!
  const multiLaneAccounts: ProviderAccountDefinition[] = [];
  for (let lane = 0; lane < MAX_CONCURRENT_SUBSCRIPTION_PROBES; lane++) {
    for (let j = 0; j < 4; j++) {
      multiLaneAccounts.push({
        id: `lane-${lane}-acct-${j}`,
        provider: "codex",
        label: `Lane ${lane} Acct ${j}`,
        authStatus: "authenticated",
      });
    }
  }
  assert.ok(accounts.length > 0);

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [
      codexAgent(),
      antigravityAgent({ command: currentAgyTarget.command, version: currentAgyTarget.version }),
    ],
    providerAccounts: () => multiLaneAccounts,
    resolveEnv: (_agentId, _driver, _context, accountId) => {
      const lane = accountId?.split("-")[1] ?? "0";
      return { CODEX_HOME: `/tmp/saturated-lane-${lane}` };
    },
    authorizeProbe: () => ({ cwd: process.cwd() }),
    antigravityLaunchTarget: () => currentAgyTarget,
    acquireAntigravityLaunch: () => ({ ...currentAgyTarget, context: antigravityCredentialContext({}, { managed: true }), release: () => {} }),
    publish: () => {},
    now: () => NOW,
    probeCodex: async () => {
      startedCodex += 1;
      await codexGate;
      return {
        state: "available",
        plan: "pro",
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 10, windowDurationMins: 300 } } },
      };
    },
    probeAntigravity: async (opts) => {
      probedAgyCommands.push(opts.command);
      return {
        state: "available",
        buckets: [{ id: "gemini_5h", label: "Gemini 5h", usedPercent: opts.command === "/opt/agy-queued-b" ? 64 : 11 }],
      };
    },
  });
  manager.syncSources();

  const refresh = manager.refreshAll();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(startedCodex, MAX_CONCURRENT_SUBSCRIPTION_PROBES, "all 16 lane workers are occupied by weight-4 lanes");
  assert.deepEqual(probedAgyCommands, [], "Antigravity (weight 3) is still queued behind the 16 occupied workers");

  // Switch Antigravity target from A -> B BEFORE releasing any lane worker!
  currentAgyTarget = { command: "/opt/agy-queued-b", version: "1.6.2", managed: true };
  manager.syncSources();

  releaseCodex();
  const inv = await refresh;
  assert.deepEqual(probedAgyCommands, ["/opt/agy-queued-b"], "queued Antigravity must probe replacement target B");
  assert.equal(inv.find((s) => s.provider === "antigravity")?.buckets[0]?.usedPercent, 64);
  manager.shutdown();
});

test("replaced Claude executable during status authorization settles grant and receives neither auth status nor get_usage (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-claude-auth-wait-replace-"));
  const fakeClaude = join(dir, "fake-claude.cjs");
  const markerPath = join(dir, "invocations.log");
  writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerPath)}, "v1\\n");
process.exit(0);
`);
  chmodSync(fakeClaude, 0o755);
  const originalIdentity = executableTargetIdentity(fakeClaude);
  assert.ok(originalIdentity);

  try {
    let releaseAuth!: () => void;
    let authStarted = false;
    let settledCount = 0;
    let targetChangedCount = 0;

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent({
        command: fakeClaude,
        installation: { id: "inst-claude", path: fakeClaude, via: "path", targetIdentity: originalIdentity },
      })],
      providerAccounts: () => [{ id: "personal", provider: "claude", label: "Personal", authStatus: "authenticated" }],
      resolveEnv: () => ({ PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: dir }),
      authorizeProbe: async () => {
        authStarted = true;
        await new Promise<void>((resolve) => { releaseAuth = resolve; });
        return {
          cwd: dir,
          settle: async () => { settledCount += 1; },
        };
      },
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      onTargetChanged: () => { targetChangedCount += 1; },
      publish: () => {},
      now: () => NOW,
    });
    manager.syncSources();

    const pending = manager.refreshAll();
    while (!authStarted) await new Promise((resolve) => setImmediate(resolve));

    // Replace the Claude binary while identity authorization is waiting!
    writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerPath)}, "v2-replaced\\n");
process.exit(0);
`);
    chmodSync(fakeClaude, 0o755);

    releaseAuth();
    const inv = await pending;
    assert.equal(targetChangedCount, 1, "rediscovery must be requested after post-authorization recheck");
    assert.equal(settledCount, 1, "authorization grant must be settled with zero spawned children");
    assert.equal(inv[0]?.state, "unavailable");
    assert.equal(
      (() => { try { return readFileSync(markerPath, "utf8"); } catch { return ""; } })(),
      "",
      "replaced binary must receive neither auth status nor get_usage",
    );
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default HOME Codex source and explicit HOME/.codex source serialize on one lane (#5346)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-default-dotcodex-"));
  const userHome = join(dir, "alice");
  const explicitCodexHome = join(userHome, ".codex");
  mkdirSync(explicitCodexHome, { recursive: true });
  try {
    let active = 0;
    let maxActive = 0;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      runnerEnvironment: { PATH: process.env.PATH ?? "" },
      agents: () => [codexAgent()],
      providerAccounts: () => [
        { id: "default-home", provider: "codex", label: "Default HOME", authStatus: "authenticated" },
        { id: "explicit-dotcodex", provider: "codex", label: "Explicit .codex", authStatus: "authenticated" },
      ],
      resolveEnv: (_agentId, _driver, _context, accountId): Record<string, string> =>
        accountId === "explicit-dotcodex" ? { CODEX_HOME: explicitCodexHome } : { HOME: userHome },
      authorizeProbe: () => ({ cwd: dir }),
      publish: () => {},
      now: () => NOW,
      probeCodex: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 35));
        active -= 1;
        return {
          state: "available",
          plan: "pro",
          rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 19, windowDurationMins: 300 } } },
        };
      },
    });
    manager.syncSources();
    await manager.refreshAll();
    assert.equal(maxActive, 1, "default HOME and explicit HOME/.codex must serialize on the same lane");
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("targeted refresh waiting behind a shared lane retries if its source generation changes and respects remaining Codex budget (#5346)", async () => {
  let clock = NOW;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let accountTwoLabel = "Account Two Old";
  let observedSecondTimeout = 0;
  let secondProbes = 0;

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "acct-1", provider: "codex", label: "Account One", authStatus: "authenticated" },
      { id: "acct-2", provider: "codex", label: accountTwoLabel, authStatus: "authenticated" },
    ],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/shared-targeted-lane" }),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    probeCodex: async (_agent, _env, timeoutMs) => {
      if (secondProbes === 0 && observedSecondTimeout === 0 && !firstReleased) {
        await firstGate;
        return {
          state: "available",
          plan: "pro",
          rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 10, windowDurationMins: 300 } } },
        };
      }
      secondProbes += 1;
      observedSecondTimeout = timeoutMs ?? 0;
      return {
        state: "available",
        plan: "pro",
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 52, windowDurationMins: 300 } } },
      };
    },
  });
  let firstReleased = false;
  manager.syncSources();

  const firstRefresh = manager.refreshAccount("acct-1");
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Enqueue targeted refresh for acct-2 on the SAME shared HOME lane.
  const secondRefresh = manager.refreshAccount("acct-2");
  await new Promise((resolve) => setTimeout(resolve, 65));

  // Bump acct-2's source generation via syncSources (account switch) while acct-2 is still queued!
  accountTwoLabel = "Account Two New";
  (manager as any).bumpSourceGeneration(subscriptionUsageSourceId("runner-1", "codex-app", "codex", { kind: "native" }, "acct-2"));

  firstReleased = true;
  releaseFirst();
  const [, secondInv] = await Promise.all([firstRefresh, secondRefresh]);
  assert.equal(secondProbes, 1, "queued targeted refresh must retry the new source generation instead of returning stale reset state");
  assert.equal(secondInv.find((s) => s.providerAccountId === "acct-2")?.buckets[0]?.usedPercent, 52);
  assert.ok(
    observedSecondTimeout > 0 && observedSecondTimeout < SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS,
    `targeted probe timeout (${observedSecondTimeout}ms) must deduct lane-wait time from ${SUBSCRIPTION_USAGE_PROBE_TIMEOUT_MS}ms`,
  );
  manager.shutdown();
});

test("inherited CODEX_HOME identity is used instead of default ~/.codex when resolving Codex subscription identity (#5346)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-inherited-id-"));
  const defaultHome = join(dir, "default-user");
  const inheritedCodex = join(dir, "inherited-codex");
  mkdirSync(join(defaultHome, ".codex"), { recursive: true });
  mkdirSync(inheritedCodex, { recursive: true });
  const makeJwt = (user: string, acct: string) => {
    const h = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({
      sub: user,
      "https://api.openai.com/auth": { chatgpt_user_id: user, chatgpt_account_id: acct },
    })).toString("base64url");
    return `${h}.${p}.sig`;
  };
  writeFileSync(join(defaultHome, ".codex", "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: makeJwt("user-default", "acct-default") },
  }));
  writeFileSync(join(inheritedCodex, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: makeJwt("user-inherited", "acct-inherited") },
  }));

  try {
    const expectedInheritedFp = subscriptionIdentityFingerprint(
      JSON.stringify(["codex", "user-inherited", "acct-inherited"]),
    )!;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      runnerEnvironment: { PATH: process.env.PATH ?? "", HOME: defaultHome, CODEX_HOME: inheritedCodex },
      agents: () => [codexAgent()],
      resolveEnv: () => ({ HOME: defaultHome }),
      authorizeProbe: () => ({ cwd: dir }),
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      publish: () => {},
      now: () => NOW,
      probeCodex: async () => ({
        state: "available",
        plan: "pro",
        rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 28, windowDurationMins: 300 } } },
      }),
    });
    manager.syncSources();
    const inv = await manager.refreshAll();
    assert.equal(inv[0]?.subscriptionIdentity, expectedInheritedFp, "identity must come from inherited CODEX_HOME, never default ~/.codex");
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
