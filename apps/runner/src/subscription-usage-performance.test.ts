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
import { CLAUDE_PERSISTENT_FLAG, ClaudeCodeDriver } from "./drivers/claude-code.js";
import { CodexAppServerDriver } from "./drivers/codex-app-server.js";
import { JsonRpcPeer } from "./jsonrpc.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import {
  SUBSCRIPTION_USAGE_LIVE_READ_TIMEOUT_MS,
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

test("Claude refresh verifies canonical orgId in parallel with get_usage, catches same-email orgId switches, and rejects failed status checks (#5346)", { skip: process.platform === "win32" }, async () => {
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
  setTimeout(() => {
    if (state.failAuthStatus) {
      process.stderr.write("temporary auth status failure\\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      email: state.email,
      orgId: state.orgId,
    }) + "\\n");
    process.exit(0);
  }, state.authDelayMs ?? 0);
  return;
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
      setTimeout(() => {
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
      }, state.usageDelayMs ?? 0);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`);
  chmodSync(fakeClaude, 0o755);

  try {
    let clock = NOW;
    const readAuthCount = () => Number(readFileSync(counterPath, "utf8"));
    let liveReads = 0;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent({ command: fakeClaude })],
      providerAccounts: () => [{ id: "personal", provider: "claude", label: "Personal", authStatus: "authenticated" }],
      resolveEnv: () => ({ PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: dir }),
      authorizeProbe: () => ({ cwd: dir }),
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      readLiveUsage: async () => {
        liveReads += 1;
        return {
          provider: "claude",
          subscriptionIdentity: subscriptionIdentityFingerprint(JSON.stringify(["claude", "alice@example.test", "org-alice-1"])),
          reply: {
            subscription_type: "max",
            rate_limits_available: true,
            rate_limits: { five_hour: { utilization: 99, resets_at: new Date(NOW + 3600_000).toISOString() } },
          },
        };
      },
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    // Run 1: auth status (120 ms) and get_usage (140 ms) run in parallel rather than serially.
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-1", orgName: "Shared Org", usagePct: 21, onlyOldWindow: true,
      authDelayMs: 120, usageDelayMs: 140,
    }));
    const start = performance.now();
    const first = await manager.refreshAll();
    const elapsed = performance.now() - start;
    const firstIdentity = first[0]?.subscriptionIdentity;
    assert.ok(firstIdentity);
    assert.equal(readAuthCount(), 1);
    assert.ok(elapsed < 450, `expected parallel auth status + get_usage, took ${elapsed.toFixed(1)}ms`);
    assert.equal(first[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 21);
    assert.equal(first[0]?.buckets.find((b) => b.id === "seven_day_opus")?.usedPercent, 77);

    // Run 2 (same email + same org name, ONLY orgId switches): canonical orgId verification catches
    // the switch, rejects the stale live driver bound to org-alice-1, and clears old-only windows!
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-2", orgName: "Shared Org", usagePct: 14, onlyOldWindow: false,
    }));
    const second = await manager.refreshAll();
    assert.equal(readAuthCount(), 2, "canonical claude auth status runs on every refresh");
    assert.ok(second[0]?.subscriptionIdentity && second[0].subscriptionIdentity !== firstIdentity);
    assert.equal(second[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 14, "stale live reading (99%) must be rejected");
    assert.equal(second[0]?.buckets.find((b) => b.id === "seven_day_opus"), undefined, "old org windows cleared before applying new org usage");

    // Run 3 (auth status transiently fails): live reuse must NOT be accepted without fresh verification.
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-1", orgName: "Shared Org", usagePct: 33, onlyOldWindow: false, failAuthStatus: true,
    }));
    const third = await manager.refreshAll();
    assert.equal(readAuthCount(), 3);
    assert.equal(third[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 33, "failed auth status falls back to cold probe instead of stale live reading");
    assert.ok(liveReads >= 1);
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

test("SubscriptionUsageManager reuses live session usage readers and falls back cleanly on null or error (#5346)", async () => {
  let clock = NOW;
  let coldCodexCalls = 0;
  let coldClaudeCalls = 0;
  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent(), claudeAgent()],
    providerAccounts: () => [
      { id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" },
      { id: "claude-1", provider: "claude", label: "Claude 1", authStatus: "authenticated" },
    ],
    resolveEnv: (_agentId, driver, _context, accountId): Record<string, string> =>
      driver === "codex-app-server"
        ? { CODEX_HOME: `/tmp/live-${accountId}` }
        : { CLAUDE_CONFIG_DIR: `/tmp/live-${accountId}` },
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    readLiveUsage: async (source) => {
      if (source.provider === "codex") {
        return {
          provider: "codex",
          state: "available",
          plan: "pro",
          rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 14, windowDurationMins: 300 } } },
        };
      }
      return {
        provider: "claude",
        reply: {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 19, resets_at: new Date(clock + 3_600_000).toISOString() } },
        },
      };
    },
  });

  manager.syncSources();
  const liveInventory = await manager.refreshAll();
  assert.equal(liveInventory.find((s) => s.provider === "codex")?.buckets[0]?.usedPercent, 14);
  assert.equal(liveInventory.find((s) => s.provider === "claude")?.buckets[0]?.usedPercent, 19);

  // Verify fallback when readLiveUsage declines or throws (using a separate manager with cold mocks).
  const fallbackManager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [{ id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" }],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/live-fallback" }),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => clock,
    readLiveUsage: async () => {
      throw new Error("live channel unavailable");
    },
    probeCodex: async () => {
      coldCodexCalls += 1;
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
  assert.equal(coldClaudeCalls, 0);
  manager.shutdown();
  fallbackManager.shutdown();

  // Verify sourceId helper still deterministic for coverage sanity.
  assert.ok(subscriptionUsageSourceId("runner-1", "claude-native", "claude", { kind: "native" }, "claude-1"));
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

test("ClaudeCodeDriver.readSubscriptionUsage queries idle persistent transport and skips active turns (#5346)", async () => {
  const child = fakeChild();
  const seenRequests: any[] = [];
  let replySubtype: "success" | "error" = "success";
  let buf = "";
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "control_request") {
        seenRequests.push(msg.request);
        child.stdout.write(JSON.stringify({
          type: "control_response",
          response: replySubtype === "success"
            ? {
                subtype: "success",
                request_id: msg.request_id,
                response: {
                  subscription_type: "max",
                  rate_limits_available: true,
                  rate_limits: { five_hour: { utilization: 27 } },
                },
              }
            : { subtype: "error", request_id: msg.request_id, error: "unsupported" },
        }) + "\n");
      }
    }
  });

  const driver = new ClaudeCodeDriver(
    {
      command: "claude",
      args: [],
      cwd: "/tmp/work",
      env: { [CLAUDE_PERSISTENT_FLAG]: "1" },
      config: { permissionMode: "acceptEdits" } as any,
      context: { kind: "native" },
      agentVersion: "2.1.346",
    },
    { onEvent: () => {}, onStderr: () => {}, onExit: () => {} },
    {
      spawn: () => child,
      kill: () => {},
      setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimer: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    } as any,
  );

  // Start and complete one turn so the persistent child is live and idle.
  const promptPromise = driver.prompt("hi");
  await new Promise<void>((resolve) => setImmediate(resolve));
  // While turn is active, readSubscriptionUsage must decline immediately without writing.
  assert.equal(await driver.readSubscriptionUsage(500), null);
  assert.equal(seenRequests.length, 0);

  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "sess-1", usage: {} }) + "\n");
  assert.equal(await promptPromise, "end_turn");

  const live = await driver.readSubscriptionUsage(1_000);
  assert.equal(live?.provider, "claude");
  assert.deepEqual(seenRequests, [{ subtype: "get_usage", skip_behaviors: true }]);

  replySubtype = "error";
  assert.equal(await driver.readSubscriptionUsage(1_000), null);
  driver.dispose();
});

test("SessionManager.readLiveSubscriptionUsage enforces account, HOME, profile, env, review, and busy-turn isolation (#5346)", async () => {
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
    id: "claude-a",
    label: "Claude A",
    provider: "claude",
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
      agentId: "claude-native",
      driver: "claude-code",
      command: "claude",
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
            provider: "claude",
            reply: {
              subscription_type: "max",
              rate_limits_available: true,
              rate_limits: { five_hour: { utilization: opts.replyPct } },
            },
          };
        },
      },
    });
  };

  try {
    // Disqualified candidates: review session, cloud/container execution targets, wrong HOME,
    // wrong profile, wrong subscription identity, workspace API key override, busy Claude turn.
    register("s_review", { review: true, running: false, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeA }, replyPct: 91 });
    register("s_cloud", { executionTarget: { adapter: "cloud", id: "cloud-1", label: "Cloud" }, running: false, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeA }, replyPct: 96 });
    register("s_container", { executionTarget: { adapter: "container", id: "ctr-1", label: "Container" }, running: false, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeA }, replyPct: 97 });
    register("s_other_home", { running: false, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeB }, replyPct: 92 });
    register("s_old_profile", { running: false, providerAccountId: "claude-a", providerProfileId: "profile-old", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeA }, replyPct: 93 });
    register("s_old_identity", { running: false, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-stale", launchEnv: { CLAUDE_CONFIG_DIR: homeA }, replyPct: 98 });
    register("s_api_override", { running: false, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeA, ANTHROPIC_API_KEY: "sk-override" }, replyPct: 94 });
    register("s_busy", { running: true, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeA }, replyPct: 95 });

    // Only ineligible sessions present -> must return null without calling any of them.
    const none = await manager.readLiveSubscriptionUsage(
      claudeAgent(),
      "claude",
      "claude-a",
      { CLAUDE_CONFIG_DIR: homeA },
      1_000,
      "fp-a",
    );
    assert.equal(none, null);
    assert.deepEqual(calls, []);

    // Add an eligible idle host session matching account, HOME, profile, identity, and env -> selected cleanly.
    register("s_good_idle", { running: false, providerAccountId: "claude-a", providerProfileId: "profile-a", launchSubscriptionIdentity: "fp-a", launchEnv: { CLAUDE_CONFIG_DIR: homeA }, replyPct: 24 });
    const matched = await manager.readLiveSubscriptionUsage(
      claudeAgent(),
      "claude",
      "claude-a",
      { CLAUDE_CONFIG_DIR: homeA },
      1_000,
      "fp-a",
    );
    assert.equal(matched?.provider, "claude");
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
