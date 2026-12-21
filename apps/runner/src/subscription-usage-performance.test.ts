import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
import { executableTargetIdentity } from "./discovery/resolve.js";
import { AsyncProviderHomeLeaseRegistry } from "./provider-home-lease-async.js";
import { ensureLeaseIoAvailable } from "./provider-home-lease-io.js";
import { LEASE_WORKER_CLOCK, providerHomeDigest, type LeaseWorkerAccept, type LeaseWorkerExecute } from "./provider-home-lease-worker-protocol.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import {
  MAX_CONCURRENT_SUBSCRIPTION_PROBES,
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
      return { CODEX_HOME: sharedHome, TEST_SHARED: "1" };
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
      const isShared = env.TEST_SHARED === "1";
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
      email: "alice@example.test", orgId: "org-alice-2", orgName: "Shared Org", usagePct: 45, onlyOldWindow: true, omitOrgId: true,
    }));
    const fourth = await manager.refreshAll();
    assert.equal(readAuthCount(), 4);
    assert.equal(fourth[0]?.subscriptionIdentity, undefined, "missing orgId clears prior canonical identity");
    assert.equal(fourth[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 45);
    assert.equal(fourth[0]?.buckets.find((b) => b.id === "seven_day_opus")?.usedPercent, 77);

    // Run 5 (second consecutive email-only status without orgId): never carry forward Opus window
    // from Run 4 when canonical orgId is unverified (R5-F1)!
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    writeFileSync(statePath, JSON.stringify({
      email: "alice@example.test", orgId: "org-alice-3", orgName: "Shared Org", usagePct: 19, onlyOldWindow: false, omitOrgId: true,
    }));
    const fifth = await manager.refreshAll();
    assert.equal(readAuthCount(), 5);
    assert.equal(fifth[0]?.subscriptionIdentity, undefined);
    assert.equal(fifth[0]?.buckets.find((b) => b.id === "five_hour")?.usedPercent, 19);
    assert.equal(fifth[0]?.buckets.find((b) => b.id === "seven_day_opus"), undefined, "consecutive unverified email-only refreshes must never retain prior windows");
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

test("repointing a queued source HOME symlink from lane A to held lane B waits for lane B before launching (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-symlink-repoint-"));
  const dirA = join(dir, "home-a");
  const dirB = join(dir, "home-b");
  const linkHome = join(dir, "moving-link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  symlinkSync(dirA, linkHome);

  try {
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    const events: string[] = [];

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [codexAgent()],
      providerAccounts: () => [
        { id: "holder-a", provider: "codex", label: "Holder A", authStatus: "authenticated" },
        { id: "holder-b", provider: "codex", label: "Holder B", authStatus: "authenticated" },
        { id: "mover", provider: "codex", label: "Mover", authStatus: "authenticated" },
      ],
      resolveEnv: (_agentId, _driver, _context, accountId) => {
        if (accountId === "holder-a") return { CODEX_HOME: dirA, TEST_ACCOUNT: "A" };
        if (accountId === "holder-b") return { CODEX_HOME: dirB, TEST_ACCOUNT: "B" };
        return { CODEX_HOME: linkHome, TEST_ACCOUNT: "M" };
      },
      authorizeProbe: () => ({ cwd: dir }),
      publish: () => {},
      now: () => NOW,
      probeCodex: async (_agent, env) => {
        const label = env.TEST_ACCOUNT!;
        if (label === "M") assert.equal(env.CODEX_HOME, realpathSync(dirB), "mover must receive pinned physical dirB");
        events.push(`${label}:start`);
        if (label === "A") await gateA;
        if (label === "B") await gateB;
        events.push(`${label}:end`);
        return {
          state: "available",
          plan: "pro",
          rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 15, windowDurationMins: 300 } } },
        };
      },
    });
    manager.syncSources();

    const pA = manager.refreshAccount("holder-a");
    const pB = manager.refreshAccount("holder-b");
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(events.sort(), ["A:start", "B:start"]);

    // Queue mover while its symlink points to dirA.
    const pM = manager.refreshAccount("mover");
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Repoint mover's symlink from dirA -> dirB, then release lane A while lane B stays held!
    unlinkSync(linkHome);
    symlinkSync(dirB, linkHome);
    releaseA();
    await pA;
    await new Promise((resolve) => setTimeout(resolve, 35));

    assert.ok(!events.includes("M:start"), "mover must recheck its canonical HOME after lane A opens and wait for held lane B");

    releaseB();
    await Promise.all([pB, pM]);
    assert.ok(events.indexOf("B:end") < events.indexOf("M:start"), "mover starts strictly after lane B completes");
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
        if (accountId === "fresh-a") return { CODEX_HOME: aliasHome, TEST_ACCOUNT: "A" };
        if (accountId === "stale-b") return { CODEX_HOME: realHome, TEST_ACCOUNT: "B" };
        return { CODEX_HOME: otherHome, TEST_ACCOUNT: "C" };
      },
      authorizeProbe: () => ({ cwd: dir }),
      publish: () => {},
      now: () => clock,
      probeCodex: async (_agent, env) => {
        const home = env.CODEX_HOME!;
        const label = env.TEST_ACCOUNT!;
        const isShared = label === "A" || label === "B";
        if (isShared) assert.equal(home, realpathSync(realHome), "alias must be pinned to physical realHome");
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

test("targeted Codex refresh bounds active-probe join, slow authorization (settling late grant once), and slow cleanup while holding the HOME lane (#5346)", async () => {
  // Case 1: slow authorization -> times out cleanly and late grant settles exactly once.
  let releaseAuth!: () => void;
  let lateSettled = 0;
  let probesSpawned = 0;
  const authManager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [{ id: "codex-1", provider: "codex", label: "Codex 1", authStatus: "authenticated" }],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/deadline-auth" }),
    authorizeProbe: () => new Promise((resolve) => {
      releaseAuth = () => resolve({ cwd: process.cwd(), settle: async () => { lateSettled += 1; } });
    }),
    publish: () => {},
    now: () => NOW,
    probeCodex: async () => {
      probesSpawned += 1;
      return { state: "available", plan: "pro", rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 10, windowDurationMins: 300 } } } };
    },
  });
  authManager.syncSources();
  await assert.rejects(
    () => authManager.refreshAccount("codex-1", { timeoutMs: 40 }),
    /timed out/i,
  );
  releaseAuth();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(lateSettled, 1, "late authorization grant settles exactly once");
  assert.equal(probesSpawned, 0, "timed-out authorization never spawns probe");
  authManager.shutdown();

  // Case 2: slow cleanup (settle) -> targeted caller returns at deadline while lane stays held until settle completes!
  let releaseSettle!: () => void;
  const settleGate = new Promise<void>((resolve) => { releaseSettle = resolve; });
  const events: string[] = [];
  const cleanupManager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "acct-1", provider: "codex", label: "Acct 1", authStatus: "authenticated" },
      { id: "acct-2", provider: "codex", label: "Acct 2", authStatus: "authenticated" },
    ],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/deadline-cleanup" }),
    authorizeProbe: (_a, _e, sourceId) => ({
      cwd: process.cwd(),
      settle: async () => {
        if (sourceId.includes(subscriptionUsageSourceId("runner-1", "codex-app", "codex", { kind: "native" }, "acct-1"))) {
          events.push("settle1:start");
          await settleGate;
          events.push("settle1:end");
        }
      },
    }),
    publish: () => {},
    now: () => NOW,
    probeCodex: async () => {
      events.push("probe");
      return { state: "available", plan: "pro", rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 10, windowDurationMins: 300 } } } };
    },
  });
  cleanupManager.syncSources();
  await assert.rejects(
    () => cleanupManager.refreshAccount("acct-1", { timeoutMs: 50 }),
    /timed out/i,
  );
  // Start acct-2 on the same HOME lane while acct-1's settle is still running!
  const acct2Promise = cleanupManager.refreshAccount("acct-2");
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(events.filter((e) => e === "probe").length, 1, "HOME lane remains held until acct-1 cleanup completes");
  releaseSettle();
  await acct2Promise;
  assert.equal(events.filter((e) => e === "probe").length, 2, "acct-2 runs only after acct-1 settle finishes");
  assert.ok(events.indexOf("settle1:end") < events.lastIndexOf("probe"));
  cleanupManager.shutdown();

  // Case 3: joining an already-active probe held past targeted deadline -> targeted caller rejects at deadline,
  // and Refresh All joining an expiring targeted waiter retries the source after the lane opens (R4-F6).
  let releaseBlocker!: () => void;
  const blockerGate = new Promise<void>((resolve) => { releaseBlocker = resolve; });
  let acct2ProbeCount = 0;
  const joinManager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "blocker", provider: "codex", label: "Blocker", authStatus: "authenticated" },
      { id: "victim", provider: "codex", label: "Victim", authStatus: "authenticated" },
    ],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/deadline-join" }),
    authorizeProbe: () => ({ cwd: process.cwd() }),
    publish: () => {},
    now: () => NOW,
    probeCodex: async () => {
      if (!blockerReleased) {
        await blockerGate;
        return { state: "available", plan: "pro", rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 11, windowDurationMins: 300 } } } };
      }
      acct2ProbeCount += 1;
      return { state: "available", plan: "pro", rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 66, windowDurationMins: 300 } } } };
    },
  });
  let blockerReleased = false;
  joinManager.syncSources();

  const blockerRefresh = joinManager.refreshAccount("blocker");
  await new Promise((resolve) => setTimeout(resolve, 15));
  // Targeted waiter on `victim` expires in 40ms while waiting behind `blocker`.
  const expiringTargeted = joinManager.refreshAccount("victim", { timeoutMs: 40 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  // Refresh All joins the expiring targeted waiter on `victim`!
  const sweepRefresh = joinManager.refreshAll();
  await assert.rejects(() => expiringTargeted, /timed out/i);

  blockerReleased = true;
  releaseBlocker();
  const [, sweepInv] = await Promise.all([blockerRefresh, sweepRefresh]);
  assert.equal(acct2ProbeCount, 1, "Refresh All joining an expiring targeted waiter must retry once the lane opens");
  assert.equal(sweepInv.find((s) => s.providerAccountId === "victim")?.buckets[0]?.usedPercent, 66);
  joinManager.shutdown();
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
    let currentTargetIdentity = originalIdentity;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent({
        command: fakeClaude,
        installation: {
          id: "inst-claude",
          path: fakeClaude,
          via: "path",
          targetIdentity: currentTargetIdentity,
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

    // Replace the executable at the exact same path with a new valid script (same org).
    writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerPath)}, "v2:" + process.argv.slice(2).join(" ") + "\\n");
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
        response: { subtype: "success", request_id: msg.request_id, response: { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 37 } } } },
      }) + "\\n");
    }
  }
});
`);
    chmodSync(fakeClaude, 0o755);

    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const second = await manager.refreshAll();
    assert.equal(targetChangedCount, 1, "rediscovery must be requested when executable identity changed");
    assert.equal(second[0]?.state, "unavailable");
    const log = readFileSync(markerPath, "utf8");
    assert.ok(!log.includes("v2:"), `replacement executable must receive neither auth status nor get_usage, got:\n${log}`);

    // Now rediscovery verifies the new executable under the same sourceId and same org: refresh must recover (R4-F3)!
    currentTargetIdentity = executableTargetIdentity(fakeClaude)!;
    assert.ok(currentTargetIdentity && currentTargetIdentity !== originalIdentity);
    manager.syncSources();
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const third = await manager.refreshAll();
    assert.equal(third[0]?.state, "available", "Claude source must recover to available after rediscovery verifies new executable");
    assert.equal(third[0]?.buckets[0]?.usedPercent, 37);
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
        installation: { id: "inst-claude", path: fakeClaude, via: "path", targetIdentity: currentTargetIdentity },
      })],
      providerAccounts: () => [{ id: "personal", provider: "claude", label: "Personal", authStatus: "authenticated" }],
      resolveEnv: () => ({ PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: dir }),
      authorizeProbe: async () => {
        if (pauseNextAuth) {
          pauseNextAuth = false;
          authStarted = true;
          await new Promise<void>((resolve) => { releaseAuth = resolve; });
        }
        return {
          cwd: dir,
          settle: async () => { settledCount += 1; },
        };
      },
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      onTargetChanged: () => { targetChangedCount += 1; },
      publish: () => {},
      now: () => clock,
    });
    let clock = NOW;
    let currentTargetIdentity = originalIdentity;
    let pauseNextAuth = false;
    manager.syncSources();

    // Seed a previously verified Claude source with valid v1 first!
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
        response: { subtype: "success", request_id: msg.request_id, response: { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 10 } } } },
      }) + "\\n");
    }
  }
});
`);
    chmodSync(fakeClaude, 0o755);
    currentTargetIdentity = executableTargetIdentity(fakeClaude)!;
    manager.syncSources();
    const seeded = await manager.refreshAll();
    assert.equal(seeded[0]?.buckets[0]?.usedPercent, 10);

    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    settledCount = 0;
    pauseNextAuth = true;
    const pending = manager.refreshAll();
    while (!authStarted) await new Promise((resolve) => setImmediate(resolve));

    // Replace the Claude binary while identity authorization is waiting!
    writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerPath)}, "v2:" + process.argv.slice(2).join(" ") + "\\n");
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
        response: { subtype: "success", request_id: msg.request_id, response: { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 44 } } } },
      }) + "\\n");
    }
  }
});
`);
    chmodSync(fakeClaude, 0o755);

    releaseAuth();
    const inv = await pending;
    assert.equal(targetChangedCount, 1, "rediscovery must be requested after post-authorization recheck");
    assert.equal(settledCount, 1, "authorization grant must be settled with zero spawned children");
    assert.equal(inv[0]?.state, "unavailable");
    assert.ok(!readFileSync(markerPath, "utf8").includes("v2:"), "replaced binary must receive neither auth status nor get_usage");

    // Rediscovery verifies v2 and user refreshes IMMEDIATELY without advancing clock (R5-F5)!
    currentTargetIdentity = executableTargetIdentity(fakeClaude)!;
    manager.syncSources();
    const recovered = await manager.refreshAll();
    assert.equal(recovered[0]?.state, "available", "immediate refresh after rediscovery must not stall on stale identity dedupe");
    assert.equal(recovered[0]?.buckets[0]?.usedPercent, 44);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repointing symlink during async authorizeProbe revalidates lane and waits for new HOME lane (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-auth-repoint-"));
  const dirA = join(dir, "home-a");
  const dirB = join(dir, "home-b");
  const linkHome = join(dir, "moving-link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  symlinkSync(dirA, linkHome);

  try {
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    let releaseMoverAuth!: () => void;
    let moverAuthPaused = false;
    let moverSettled = 0;
    const events: string[] = [];

    const moverAuthEnvs: string[] = [];
    const moverSourceId = subscriptionUsageSourceId("runner-1", "codex-app", "codex", { kind: "native" }, "mover");
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [codexAgent()],
      providerAccounts: () => [
        { id: "holder-b", provider: "codex", label: "Holder B", authStatus: "authenticated" },
        { id: "mover", provider: "codex", label: "Mover", authStatus: "authenticated" },
      ],
      resolveEnv: (_a, _d, _c, accountId) =>
        accountId === "holder-b" ? { CODEX_HOME: dirB } : { CODEX_HOME: linkHome },
      authorizeProbe: async (_a, env, sourceId) => {
        const isMover = sourceId === moverSourceId;
        if (isMover) moverAuthEnvs.push(env.CODEX_HOME ?? "");
        if (isMover && !moverAuthPaused) {
          moverAuthPaused = true;
          await new Promise<void>((resolve) => { releaseMoverAuth = resolve; });
          return { cwd: dir, settle: async () => { moverSettled += 1; } };
        }
        return { cwd: dir, settle: async () => { if (isMover) moverSettled += 1; } };
      },
      publish: () => {},
      now: () => NOW,
      probeCodex: async (_a, env) => {
        const label = events.includes("B:start") && !events.includes("B:end") ? "M" : (events.includes("B:end") ? "M" : "B");
        assert.equal(env.CODEX_HOME, realpathSync(dirB), "probe must receive pinned physical CODEX_HOME");
        events.push(`${label}:start`);
        if (label === "B") await gateB;
        events.push(`${label}:end`);
        return { state: "available", plan: "pro", rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 25, windowDurationMins: 300 } } } };
      },
    });
    manager.syncSources();

    const pB = manager.refreshAccount("holder-b");
    await new Promise((resolve) => setTimeout(resolve, 15));
    const pM = manager.refreshAccount("mover");
    while (!moverAuthPaused) await new Promise((resolve) => setImmediate(resolve));

    // Repoint mover's symlink from dirA -> dirB WHILE mover is inside authorizeProbe!
    unlinkSync(linkHome);
    symlinkSync(dirB, linkHome);
    releaseMoverAuth();
    await new Promise((resolve) => setTimeout(resolve, 35));

    assert.equal(moverSettled, 1, "first authorization on old lane must settle cleanly without spawning");
    assert.ok(!events.includes("M:start"), "mover must not spawn against dirB while holder-b holds lane B");

    releaseB();
    await Promise.all([pB, pM]);
    assert.deepEqual(moverAuthEnvs, [realpathSync(dirA), realpathSync(dirB)], "authorizeProbe must receive pinned physical CODEX_HOME on each attempt");
    assert.ok(events.indexOf("B:end") < events.indexOf("M:start"), "mover spawns only after holder-b finishes");
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("late Codex authorization holds HOME lane until settled and joined Refresh All retries without dedupe block (#5346)", async () => {
  let releaseLateAuth!: () => void;
  let releaseLateSettle!: () => void;
  const lateSettleGate = new Promise<void>((resolve) => { releaseLateSettle = resolve; });
  let authCalls = 0;
  let lateSettled = 0;
  const events: string[] = [];

  const manager = new SubscriptionUsageManager({
    runnerId: "runner-1",
    agents: () => [codexAgent()],
    providerAccounts: () => [
      { id: "acct-1", provider: "codex", label: "Acct 1", authStatus: "authenticated" },
      { id: "acct-2", provider: "codex", label: "Acct 2", authStatus: "authenticated" },
    ],
    resolveEnv: () => ({ CODEX_HOME: "/tmp/late-auth-lane-hold" }),
    authorizeProbe: async (_a, _e, sourceId) => {
      authCalls += 1;
      const callNum = authCalls;
      events.push(`auth:${callNum}:start`);
      if (callNum === 1) {
        await new Promise<void>((resolve) => { releaseLateAuth = resolve; });
        return {
          cwd: process.cwd(),
          settle: async () => {
            events.push("lateSettle:start");
            await lateSettleGate;
            lateSettled += 1;
            events.push("lateSettle:end");
          },
        };
      }
      assert.ok(sourceId);
      return { cwd: process.cwd() };
    },
    publish: () => {},
    now: () => NOW,
    probeCodex: async () => {
      events.push("probe");
      return { state: "available", plan: "pro", rateLimits: { rateLimits: { limitId: "codex", primary: { usedPercent: 73, windowDurationMins: 300 } } } };
    },
  });
  manager.syncSources();

  // Start targeted refresh on acct-1 (will time out inside authorizeProbe after 40ms) AND Refresh All joining it!
  const targeted = manager.refreshAccount("acct-1", { timeoutMs: 40 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const sweep = manager.refreshAll();

  await assert.rejects(() => targeted, /timed out/i);
  // Start another same-HOME refresh while late authorization has not even returned/settled yet.
  const sibling = manager.refreshAccount("acct-2");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(authCalls, 1, "HOME lane must stay held while late authorization is pending");

  releaseLateAuth();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(authCalls, 1, "HOME lane must stay held while late grant settle is in flight");
  assert.equal(lateSettled, 0);

  releaseLateSettle();
  const [sweepInv] = await Promise.all([sweep, sibling]);
  assert.equal(lateSettled, 1, "late grant settles exactly once");
  assert.ok(events.indexOf("lateSettle:end") < events.indexOf("auth:2:start"), "subsequent same-HOME auth starts strictly after late settle finishes");
  assert.equal(sweepInv.find((s) => s.providerAccountId === "acct-1")?.buckets[0]?.usedPercent, 73, "joined Refresh All retries acct-1 without hitting dedupe");
  manager.shutdown();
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

  // Enqueue two targeted refreshes for acct-2 on the SAME shared HOME lane (one joins the other).
  const secondRefresh = manager.refreshAccount("acct-2");
  await new Promise((resolve) => setTimeout(resolve, 15));
  const joinedRefresh = manager.refreshAccount("acct-2");
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Bump acct-2's source generation via syncSources (account switch) while acct-2 is still queued!
  accountTwoLabel = "Account Two New";
  (manager as any).bumpSourceGeneration(subscriptionUsageSourceId("runner-1", "codex-app", "codex", { kind: "native" }, "acct-2"));

  firstReleased = true;
  releaseFirst();
  const [, secondInv, joinedInv] = await Promise.all([firstRefresh, secondRefresh, joinedRefresh]);
  assert.equal(secondProbes, 1, "queued targeted refresh must retry the new source generation once");
  assert.equal(secondInv.find((s) => s.providerAccountId === "acct-2")?.buckets[0]?.usedPercent, 52);
  assert.equal(joinedInv.find((s) => s.providerAccountId === "acct-2")?.buckets[0]?.usedPercent, 52, "joined caller must also wait for replacement generation result");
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

test("repointing Claude credential symlink during auth status authorization settles obsolete grant and waits for new HOME lane (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-claude-status-repoint-"));
  const dirA = join(dir, "claude-a");
  const dirB = join(dir, "claude-b");
  const linkHome = join(dir, "claude-moving-link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  symlinkSync(dirA, linkHome);

  try {
    let releaseHolderB!: () => void;
    const holderBGate = new Promise<void>((resolve) => { releaseHolderB = resolve; });
    let releaseMoverStatusAuth!: () => void;
    let moverStatusAuthPaused = false;
    const settledCounts: number[] = [];
    const events: string[] = [];

    const moverAuthEnvs: string[] = [];
    const moverSourceId = subscriptionUsageSourceId("runner-1", "claude-native", "claude", { kind: "native" }, "mover");
    let statusCallCount = 0;
    let usageCallCount = 0;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent()],
      providerAccounts: () => [
        { id: "holder-b", provider: "claude", label: "Holder B", authStatus: "authenticated" },
        { id: "mover", provider: "claude", label: "Mover", authStatus: "authenticated" },
      ],
      resolveEnv: (_a, _d, _c, accountId) =>
        accountId === "holder-b" ? { CLAUDE_CONFIG_DIR: dirB } : { CLAUDE_CONFIG_DIR: linkHome },
      authorizeProbe: async (_a, env, sourceId) => {
        const isMover = sourceId === moverSourceId;
        if (isMover) moverAuthEnvs.push(env.CLAUDE_CONFIG_DIR ?? "");
        if (isMover && !moverStatusAuthPaused) {
          moverStatusAuthPaused = true;
          await new Promise<void>((resolve) => { releaseMoverStatusAuth = resolve; });
          return {
            cwd: dir,
            settle: async (children) => { settledCounts.push(children.length); },
          };
        }
        return { cwd: dir, settle: async () => {} };
      },
      resolveSubscriptionIdentity: async ({ env, authorize }) => {
        await authorize();
        statusCallCount += 1;
        const label = statusCallCount === 1 ? "B" : "M";
        assert.equal(env.CLAUDE_CONFIG_DIR, realpathSync(dirB), "auth status must receive pinned physical CLAUDE_CONFIG_DIR");
        events.push(`${label}:status`);
        return JSON.stringify(["claude", "user@example.test", label === "B" ? "org-b" : "org-m"]);
      },
      probeClaude: async (_a, env) => {
        usageCallCount += 1;
        const label = usageCallCount === 1 ? "B" : "M";
        assert.equal(env.CLAUDE_CONFIG_DIR, realpathSync(dirB), "get_usage must receive pinned physical CLAUDE_CONFIG_DIR");
        events.push(`${label}:usage:start`);
        if (label === "B") await holderBGate;
        events.push(`${label}:usage:end`);
        return {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: label === "B" ? 20 : 30 } },
        };
      },
      publish: () => {},
      now: () => NOW,
    });
    manager.syncSources();

    const pB = manager.refreshAccount("holder-b");
    while (!events.includes("B:usage:start")) await new Promise((resolve) => setImmediate(resolve));

    const pM = manager.refreshAccount("mover");
    while (!moverStatusAuthPaused) await new Promise((resolve) => setImmediate(resolve));

    // Repoint mover's symlink from dirA -> dirB while mover is awaiting auth status authorization!
    unlinkSync(linkHome);
    symlinkSync(dirB, linkHome);
    releaseMoverStatusAuth();
    await new Promise((resolve) => setTimeout(resolve, 35));

    assert.deepEqual(settledCounts, [0], "obsolete auth status grant must settle with zero children");
    assert.ok(!events.includes("M:status"), "auth status must not launch against dirB while holder-b holds lane B");

    releaseHolderB();
    await Promise.all([pB, pM]);
    assert.deepEqual(
      moverAuthEnvs.slice(0, 2),
      [realpathSync(dirA), realpathSync(dirB)],
      "mover auth status authorization must receive pinned physical CLAUDE_CONFIG_DIR",
    );
    assert.ok(events.indexOf("B:usage:end") < events.indexOf("M:status"), "mover auth status starts only after lane B becomes free");
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repointing Claude credential symlink during get_usage authorization reverifies new HOME identity and drops old org windows (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-claude-reverify-"));
  const dirA = join(dir, "claude-a");
  const dirB = join(dir, "claude-b");
  const linkHome = join(dir, "claude-link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  symlinkSync(dirA, linkHome);

  try {
    let clock = NOW;
    let repointOnNextUsageAuth = false;
    let isUsageAuthCall = false;
    let statusCalls = 0;

    const currentDir = () => realpathSync(linkHome);
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent()],
      providerAccounts: () => [
        { id: "acct", provider: "claude", label: "Shared Email", authStatus: "authenticated" },
      ],
      resolveEnv: () => ({ CLAUDE_CONFIG_DIR: linkHome }),
      authorizeProbe: async () => {
        if (repointOnNextUsageAuth && isUsageAuthCall) {
          repointOnNextUsageAuth = false;
          // Repoint symlink from A -> B while get_usage authorization is pending (within identity dedupe!).
          unlinkSync(linkHome);
          symlinkSync(dirB, linkHome);
        }
        return { cwd: dir, settle: async () => {} };
      },
      resolveSubscriptionIdentity: async ({ authorize }) => {
        isUsageAuthCall = false;
        await authorize();
        isUsageAuthCall = true;
        statusCalls += 1;
        const org = currentDir() === realpathSync(dirA) ? "org-A" : "org-B";
        return JSON.stringify(["claude", org, "same@example.test"]);
      },
      probeClaude: async () => {
        const onA = currentDir() === realpathSync(dirA);
        return {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: onA
            ? { five_hour: { utilization: 15 }, seven_day_opus: { utilization: 88 } }
            : { five_hour: { utilization: 42 } },
        };
      },
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    // Seed snapshot on HOME A (org-A) with both five_hour and seven_day_opus windows.
    const first = await manager.refreshAll();
    const expectedOrgA = subscriptionIdentityFingerprint(JSON.stringify(["claude", "org-A", "same@example.test"]))!;
    const expectedOrgB = subscriptionIdentityFingerprint(JSON.stringify(["claude", "org-B", "same@example.test"]))!;
    assert.equal(first[0]?.subscriptionIdentity, expectedOrgA);
    assert.deepEqual(first[0]?.buckets.map((b) => b.id).sort(), ["five_hour", "seven_day_opus"]);

    // Advance past dedupe, start refresh on A; auth status verifies org-A, then symlink moves to B during get_usage auth.
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    statusCalls = 0;
    repointOnNextUsageAuth = true;
    const second = await manager.refreshAll();
    assert.equal(statusCalls, 2, "lane retry must re-run identity verification on HOME B despite identity dedupe window");
    assert.equal(second[0]?.subscriptionIdentity, expectedOrgB, "snapshot must carry HOME B's canonical org fingerprint");
    assert.deepEqual(second[0]?.buckets.map((b) => b.id), ["five_hour"], "HOME A's extra seven_day_opus window must be dropped");
    assert.equal(second[0]?.buckets[0]?.usedPercent, 42);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repointing Codex credential symlink during usage authorization reverifies new HOME identity and drops old account windows (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-codex-reverify-"));
  const dirA = join(dir, "codex-a");
  const dirB = join(dir, "codex-b");
  const linkHome = join(dir, "codex-link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  const makeJwt = (user: string, acct: string) => {
    const h = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({
      sub: user,
      email: "same@example.test",
      "https://api.openai.com/auth": { chatgpt_user_id: user, chatgpt_account_id: acct },
    })).toString("base64url");
    return `${h}.${p}.sig`;
  };
  writeFileSync(join(dirA, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: makeJwt("user-same", "acct-A") },
  }));
  writeFileSync(join(dirB, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: makeJwt("user-same", "acct-B") },
  }));
  symlinkSync(dirA, linkHome);

  try {
    let clock = NOW;
    let repointOnNextUsageAuth = false;
    const currentDir = () => realpathSync(linkHome);
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [codexAgent()],
      providerAccounts: () => [
        { id: "acct", provider: "codex", label: "Shared Email", authStatus: "authenticated" },
      ],
      resolveEnv: () => ({ CODEX_HOME: linkHome }),
      authorizeProbe: async () => {
        if (repointOnNextUsageAuth) {
          repointOnNextUsageAuth = false;
          unlinkSync(linkHome);
          symlinkSync(dirB, linkHome);
        }
        return { cwd: dir, settle: async () => {} };
      },
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      probeCodex: async () => {
        const onA = currentDir() === realpathSync(dirA);
        return {
          state: "available",
          plan: "pro",
          accountLabel: "Shared Email",
          rateLimits: onA
            ? {
                rateLimits: {
                  limitId: "codex",
                  primary: { usedPercent: 18, windowDurationMins: 300 },
                  secondary: { usedPercent: 77, windowDurationMins: 10080 },
                },
              }
            : {
                rateLimits: {
                  limitId: "codex",
                  primary: { usedPercent: 33, windowDurationMins: 300 },
                },
              },
        };
      },
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    const first = await manager.refreshAll();
    const expectedAcctA = subscriptionIdentityFingerprint(JSON.stringify(["codex", "user-same", "acct-A"]))!;
    const expectedAcctB = subscriptionIdentityFingerprint(JSON.stringify(["codex", "user-same", "acct-B"]))!;
    assert.equal(first[0]?.subscriptionIdentity, expectedAcctA);
    assert.equal(first[0]?.buckets.length, 2, "HOME A has both primary and secondary windows");

    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    repointOnNextUsageAuth = true;
    const second = await manager.refreshAll();
    assert.equal(second[0]?.subscriptionIdentity, expectedAcctB, "lane retry must reverify HOME B's Codex identity");
    assert.equal(second[0]?.buckets.length, 1, "HOME A's extra secondary window must be dropped on account switch");
    assert.equal(second[0]?.buckets[0]?.usedPercent, 33);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replaced Claude executable during get_usage authorization clears identity dedupe so rediscovered v2 reverifies orgId immediately (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-claude-usage-auth-replace-"));
  const fakeClaude = join(dir, "fake-claude.cjs");
  const markerPath = join(dir, "invocations.log");
  const writeFakeClaude = (tag: string, orgId: string, utilization: number) => {
    writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(tag)} + ":" + process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "auth") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "same@example.test", orgId: ${JSON.stringify(orgId)} }) + "\\n");
  process.exit(0);
}
process.stdin.on("data", (chunk) => {
  for (const line of String(chunk).split("\\n").filter(Boolean)) {
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "get_usage") {
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id, response: { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: ${utilization} } } } },
      }) + "\\n");
    }
  }
});
`);
    chmodSync(fakeClaude, 0o755);
  };
  writeFakeClaude("v1", "org-v1", 11);

  try {
    const clock = NOW;
    let currentTargetIdentity = executableTargetIdentity(fakeClaude)!;
    let authCallCount = 0;
    let releaseUsageAuth!: () => void;
    let usageAuthPaused = false;
    let targetChangedCount = 0;

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent({
        command: fakeClaude,
        installation: { id: "inst-claude", path: fakeClaude, via: "path", targetIdentity: currentTargetIdentity },
      })],
      providerAccounts: () => [{ id: "personal", provider: "claude", label: "Personal", authStatus: "authenticated" }],
      resolveEnv: () => ({ PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: dir }),
      authorizeProbe: async () => {
        authCallCount += 1;
        // Call 1 = v1 auth status (succeeds); Call 2 = v1 get_usage (pause while executable is replaced).
        if (authCallCount === 2) {
          usageAuthPaused = true;
          await new Promise<void>((resolve) => { releaseUsageAuth = resolve; });
        }
        return { cwd: dir, settle: async () => {} };
      },
      resolveSubscriptionIdentity: readSubscriptionIdentity,
      onTargetChanged: () => { targetChangedCount += 1; },
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    const first = manager.refreshAll();
    while (!usageAuthPaused) await new Promise((resolve) => setImmediate(resolve));

    // Replace binary on disk with v2 reporting org-v2 while get_usage authorization is pending.
    writeFakeClaude("v2", "org-v2", 61);
    releaseUsageAuth();
    const blocked = await first;
    assert.equal(targetChangedCount, 1);
    assert.equal(blocked[0]?.state, "unavailable");
    const logAfterBlock = readFileSync(markerPath, "utf8");
    assert.ok(!logAfterBlock.includes("v2:"), `replaced binary must not run before rediscovery:\n${logAfterBlock}`);

    // Rediscover v2 and refresh IMMEDIATELY without advancing the clock.
    currentTargetIdentity = executableTargetIdentity(fakeClaude)!;
    manager.syncSources();
    const recovered = await manager.refreshAll();
    const expectedOrgV2 = subscriptionIdentityFingerprint(JSON.stringify(["claude", "same@example.test", "org-v2"]))!;
    assert.equal(recovered[0]?.state, "available");
    assert.equal(recovered[0]?.subscriptionIdentity, expectedOrgV2, "rediscovered v2 must publish v2's orgId fingerprint");
    assert.equal(recovered[0]?.buckets[0]?.usedPercent, 61);

    const logLines = readFileSync(markerPath, "utf8").trim().split("\n");
    const v2AuthIndex = logLines.findIndex((line) => line.startsWith("v2:auth "));
    const v2UsageIndex = logLines.findIndex((line) => line.startsWith("v2:") && !line.startsWith("v2:auth "));
    assert.ok(v2AuthIndex !== -1, `v2 must run auth status before get_usage:\n${logLines.join("\n")}`);
    assert.ok(v2UsageIndex > v2AuthIndex, `v2 auth status must precede get_usage:\n${logLines.join("\n")}`);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude auth status pins physical HOME and refuses a lease grant bound to B after A -> B -> A rollback (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-claude-aba-lease-"));
  const dirA = join(dir, "claude-a");
  const dirB = join(dir, "claude-b");
  const linkHome = join(dir, "claude-link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  symlinkSync(dirA, linkHome);

  try {
    let authCalls = 0;
    const authEnvs: string[] = [];
    const mismatchedGrantSettlements: number[] = [];
    const launchedStatusUnderGrants: string[] = [];

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent()],
      providerAccounts: () => [
        { id: "acct", provider: "claude", label: "Account", authStatus: "authenticated" },
      ],
      resolveEnv: () => ({ CLAUDE_CONFIG_DIR: linkHome }),
      authorizeProbe: async (_a, env) => {
        authCalls += 1;
        authEnvs.push(env.CLAUDE_CONFIG_DIR ?? "");
        if (authCalls === 1) {
          // Simulate A -> B -> A symlink flip while a grant bound to B is returned.
          unlinkSync(linkHome);
          symlinkSync(dirB, linkHome);
          unlinkSync(linkHome);
          symlinkSync(dirA, linkHome);
          return {
            cwd: dir,
            home: dirB,
            settle: async (children) => { mismatchedGrantSettlements.push(children.length); },
          };
        }
        return { cwd: dir, home: dirA, settle: async () => {} };
      },
      resolveSubscriptionIdentity: async ({ env, authorize }) => {
        const grant = await authorize();
        assert.equal(env.CLAUDE_CONFIG_DIR, realpathSync(dirA), "child env must be pinned to physical dirA");
        launchedStatusUnderGrants.push(grant.home ?? "");
        return JSON.stringify(["claude", "user@example.test", "org-a"]);
      },
      probeClaude: async (_a, env) => {
        assert.equal(env.CLAUDE_CONFIG_DIR, realpathSync(dirA));
        return {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 21 } },
        };
      },
      publish: () => {},
      now: () => NOW,
    });
    manager.syncSources();

    const inv = await manager.refreshAll();
    assert.deepEqual(
      authEnvs,
      [realpathSync(dirA), realpathSync(dirA), realpathSync(dirA)],
      "every authorization must receive pinned physical dirA rather than the symlink alias",
    );
    assert.deepEqual(mismatchedGrantSettlements, [0], "grant bound to B must settle with zero children");
    assert.deepEqual(launchedStatusUnderGrants, [dirA], "auth status must never launch under B's grant");
    assert.equal(inv[0]?.buckets[0]?.usedPercent, 21);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex HOME lane retry refuses to publish or merge B usage under A's fingerprint when B's identity read transiently fails (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-codex-id-fail-repoint-"));
  const dirA = join(dir, "codex-a");
  const dirB = join(dir, "codex-b");
  const linkHome = join(dir, "codex-link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  const makeJwt = (user: string, acct: string) => {
    const h = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({
      sub: user,
      email: "same@example.test",
      "https://api.openai.com/auth": { chatgpt_user_id: user, chatgpt_account_id: acct },
    })).toString("base64url");
    return `${h}.${p}.sig`;
  };
  writeFileSync(join(dirA, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: makeJwt("user-same", "acct-A") },
  }));
  writeFileSync(join(dirB, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: makeJwt("user-same", "acct-B") },
  }));
  symlinkSync(dirA, linkHome);

  try {
    let clock = NOW;
    let repointOnNextUsageAuth = false;
    let failIdentityOnBOnce = false;
    let codexProbesOnB = 0;
    const published: Array<{ id?: string; buckets: Array<number | undefined>; count: number }> = [];

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [codexAgent()],
      providerAccounts: () => [
        { id: "acct", provider: "codex", label: "Shared Email", authStatus: "authenticated" },
      ],
      resolveEnv: () => ({ CODEX_HOME: linkHome }),
      authorizeProbe: async () => {
        if (repointOnNextUsageAuth) {
          repointOnNextUsageAuth = false;
          unlinkSync(linkHome);
          symlinkSync(dirB, linkHome);
        }
        return { cwd: dir, settle: async () => {} };
      },
      resolveSubscriptionIdentity: async (request) => {
        if (failIdentityOnBOnce && request.env.CODEX_HOME === realpathSync(dirB)) {
          failIdentityOnBOnce = false;
          throw new Error("auth.json mid-rewrite");
        }
        return readSubscriptionIdentity(request);
      },
      probeCodex: async (_a, env) => {
        const onA = env.CODEX_HOME === realpathSync(dirA);
        if (!onA) codexProbesOnB += 1;
        return {
          state: "available",
          plan: "pro",
          accountLabel: "Shared Email",
          rateLimits: onA
            ? {
                rateLimits: {
                  limitId: "codex",
                  primary: { usedPercent: 18, windowDurationMins: 300 },
                  secondary: { usedPercent: 77, windowDurationMins: 10080 },
                },
              }
            : {
                rateLimits: {
                  limitId: "codex",
                  primary: { usedPercent: 33, windowDurationMins: 300 },
                },
              },
        };
      },
      publish: (snap) => {
        published.push({
          id: snap.subscriptionIdentity,
          buckets: snap.buckets.map((b) => b.usedPercent),
          count: snap.buckets.length,
        });
      },
      now: () => clock,
    });
    manager.syncSources();

    const first = await manager.refreshAll();
    const expectedAcctA = subscriptionIdentityFingerprint(JSON.stringify(["codex", "user-same", "acct-A"]))!;
    const expectedAcctB = subscriptionIdentityFingerprint(JSON.stringify(["codex", "user-same", "acct-B"]))!;
    assert.equal(first[0]?.subscriptionIdentity, expectedAcctA);
    assert.deepEqual(first[0]?.buckets.map((b) => b.usedPercent), [18, 77]);

    // Repoint A -> B during usage authorization, and fail B's identity read once.
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    repointOnNextUsageAuth = true;
    failIdentityOnBOnce = true;
    published.length = 0;
    const failedRetry = await manager.refreshAll();
    assert.equal(codexProbesOnB, 0, "Codex usage probe must not run on B when B's identity verification failed");
    assert.equal(failedRetry[0]?.subscriptionIdentity, expectedAcctA);
    assert.deepEqual(failedRetry[0]?.buckets.map((b) => b.usedPercent), [18, 77], "B's 33% reading must not merge into A's snapshot");
    assert.ok(
      published.every((p) => !p.buckets.includes(33)),
      `no B reading may be published under A's fingerprint: ${JSON.stringify(published)}`,
    );

    // Once B's auth.json rewrite finishes, a subsequent refresh verifies B and drops A's secondary window.
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const recovered = await manager.refreshAll();
    assert.equal(codexProbesOnB, 1);
    assert.equal(recovered[0]?.subscriptionIdentity, expectedAcctB);
    assert.deepEqual(recovered[0]?.buckets.map((b) => b.usedPercent), [33]);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Minimal in-process lease-worker port speaking the exact LeaseWorkerExecute/Reply protocol for
 * tests running inside user-namespace sandboxes where the rootless C lease-io helper cannot stage. */
class TestLeaseWorkerPort extends EventEmitter {
  private readonly heldById = new Map<string, string>();
  readonly releasedHomes: string[] = [];
  readonly acquiredRequestHomes: string[] = [];
  constructor(
    private readonly epoch: string,
    private readonly onAcquire?: (home: string) => { ok: true; physicalHome: string } | { ok: false; error: "holder_alive" },
  ) {
    super();
    queueMicrotask(() => this.emit("message", { kind: "ready", epoch: this.epoch, pid: process.pid, clock: LEASE_WORKER_CLOCK }));
  }
  postMessage(value: unknown): void {
    const msg = value as LeaseWorkerExecute | LeaseWorkerAccept;
    if (msg.kind === "execute") {
      const op = msg.operation;
      if (op.method === "acquire_reference") {
        this.acquiredRequestHomes.push(op.home);
        const decision = this.onAcquire?.(op.home) ?? { ok: true as const, physicalHome: realpathSync(op.home) };
        if (!decision.ok) {
          const reply = { kind: "receipt", epoch: this.epoch, id: msg.id, ok: false, value: false, error: decision.error };
          this.pendingReply = reply;
          queueMicrotask(() => this.emit("message", reply));
          return;
        }
        this.heldById.set(msg.id, decision.physicalHome);
        const reply = { kind: "receipt", epoch: this.epoch, id: msg.id, ok: true, value: true, homeDigest: providerHomeDigest(decision.physicalHome) };
        this.pendingReply = reply;
        queueMicrotask(() => this.emit("message", reply));
        return;
      }
      if (op.method === "release_reference") {
        const home = this.heldById.get(op.referenceId);
        if (home) {
          this.heldById.delete(op.referenceId);
          this.releasedHomes.push(home);
        }
        const reply = { kind: "receipt", epoch: this.epoch, id: msg.id, ok: true, value: true };
        this.pendingReply = reply;
        queueMicrotask(() => this.emit("message", reply));
        return;
      }
      const reply = { kind: "receipt", epoch: this.epoch, id: msg.id, ok: true, value: true };
      this.pendingReply = reply;
      queueMicrotask(() => this.emit("message", reply));
    } else if (msg.kind === "accept" && this.pendingReply) {
      const done = { ...this.pendingReply, kind: "done" };
      this.pendingReply = undefined;
      queueMicrotask(() => this.emit("message", done));
    }
  }
  private pendingReply: Record<string, unknown> | undefined;
  ref(): this { return this; }
  unref(): this { return this; }
  async terminate(): Promise<number> { return 0; }
}

const nativeLeaseHelperAvailable = (() => {
  if (process.platform === "win32") return false;
  try {
    ensureLeaseIoAvailable();
    return true;
  } catch {
    return false;
  }
})();

test("production prepareSubscriptionUsageProbe returns lease homeDigest and refuses Claude auth status after A -> B -> A rollback (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-prod-lease-rollback-"));
  const dirA = join(dir, "claude-a");
  const dirABak = join(dir, "claude-a.bak");
  const dirB = join(dir, "claude-b");
  mkdirSync(dirA);
  mkdirSync(dirB);
  const store = new SessionStore(join(dir, "sessions"));
  let swappedOnce = false;
  let port: TestLeaseWorkerPort | undefined;
  const ownerA = nativeLeaseHelperAvailable
    ? new AsyncProviderHomeLeaseRegistry("a".repeat(64))
    : new AsyncProviderHomeLeaseRegistry("a".repeat(64), {
        workerFactoryForTest: (data) => {
          port = new TestLeaseWorkerPort(data.epoch as string, (requested) => {
            if (!swappedOnce) {
              swappedOnce = true;
              // Simulate A -> B swap right as the lease worker resolves it, then B -> A rollback!
              renameSync(dirA, dirABak);
              symlinkSync(dirB, dirA);
              const physicalHome = realpathSync(requested);
              unlinkSync(dirA);
              renameSync(dirABak, dirA);
              return { ok: true, physicalHome };
            }
            return { ok: true, physicalHome: realpathSync(requested) };
          });
          return port;
        },
      });
  const ownerB = nativeLeaseHelperAvailable ? new AsyncProviderHomeLeaseRegistry("b".repeat(64)) : undefined;
  const sessions = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-1",
    undefined,
    (() => { throw new Error("fixture provider must not start"); }) as never,
  );
  (sessions as unknown as { providerHomeLeases: AsyncProviderHomeLeaseRegistry; stateDir: string }).providerHomeLeases = ownerA;
  (sessions as unknown as { stateDir: string }).stateDir = join(dir, "state");

  try {
    const observedDigests: Array<string | undefined> = [];
    const statusRunCountByDigest: string[] = [];

    if (nativeLeaseHelperAvailable) {
      const origAcquire = ownerA.acquireReference.bind(ownerA);
      ownerA.acquireReference = async (request, cancellation, profile) => {
        if (!swappedOnce) {
          swappedOnce = true;
          renameSync(dirA, dirABak);
          symlinkSync(dirB, dirA);
          const ref = await origAcquire(request, cancellation, profile);
          unlinkSync(dirA);
          renameSync(dirABak, dirA);
          return ref;
        }
        return origAcquire(request, cancellation, profile);
      };
    }

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent()],
      providerAccounts: () => [
        { id: "acct", provider: "claude", label: "Account", authStatus: "authenticated" },
      ],
      resolveEnv: () => ({ CLAUDE_CONFIG_DIR: dirA }),
      authorizeProbe: async (agent, env, sourceId) => {
        const auth = await sessions.prepareSubscriptionUsageProbe(agent, env, sourceId);
        observedDigests.push(auth.homeDigest);
        return auth;
      },
      resolveSubscriptionIdentity: async ({ authorize }) => {
        const grant = await authorize();
        statusRunCountByDigest.push(grant.homeDigest ?? "missing");
        return JSON.stringify(["claude", "user@example.test", "org-a"]);
      },
      probeClaude: async () => ({
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 19 } },
      }),
      publish: () => {},
      now: () => NOW,
    });
    manager.syncSources();

    const inv = await manager.refreshAll();
    const digestA = providerHomeDigest(realpathSync(dirA));
    const digestB = providerHomeDigest(realpathSync(dirB));
    assert.deepEqual(
      observedDigests,
      [digestB, digestA, digestA],
      "first production grant must carry B's homeDigest, followed by valid A grants on retry",
    );
    assert.deepEqual(
      statusRunCountByDigest,
      [digestA],
      "auth status must never start under B's rolled-back lease grant",
    );
    assert.equal(inv[0]?.buckets[0]?.usedPercent, 19);

    if (ownerB) {
      assert.equal(await ownerB.acquireHome(dirB, "claude"), true, "obsolete B lease must be released cleanly");
      assert.equal(await ownerB.releaseHome(dirB), true);
    } else {
      assert.equal(port?.releasedHomes[0], realpathSync(dirB), "obsolete B lease reference must be released cleanly");
    }
    manager.shutdown();
  } finally {
    sessions.shutdownAll();
    await ownerA.close();
    await ownerB?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default HOME with symlinked .claude preserves the shared HOME lease with normal sessions (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-default-home-symlink-lease-"));
  const userHome = join(dir, "user-home");
  const externalClaude = join(dir, "external-claude");
  mkdirSync(userHome);
  mkdirSync(externalClaude);
  symlinkSync(externalClaude, join(userHome, ".claude"));

  let sessionHoldsUserHome = true;
  let port: TestLeaseWorkerPort | undefined;
  const sessionOwner = nativeLeaseHelperAvailable ? new AsyncProviderHomeLeaseRegistry("a".repeat(64)) : undefined;
  const probeOwner = nativeLeaseHelperAvailable
    ? new AsyncProviderHomeLeaseRegistry("b".repeat(64))
    : new AsyncProviderHomeLeaseRegistry("b".repeat(64), {
        workerFactoryForTest: (data) => {
          port = new TestLeaseWorkerPort(data.epoch as string, (requested) => {
            const physical = realpathSync(requested);
            if (sessionHoldsUserHome && physical === realpathSync(userHome)) {
              return { ok: false, error: "holder_alive" };
            }
            return { ok: true, physicalHome: physical };
          });
          return port;
        },
      });
  const store = new SessionStore(join(dir, "sessions"));
  const sessions = new SessionManager(
    () => {},
    () => {},
    store,
    "runner-2",
    undefined,
    (() => { throw new Error("fixture provider must not start"); }) as never,
  );
  (sessions as unknown as { providerHomeLeases: AsyncProviderHomeLeaseRegistry; stateDir: string }).providerHomeLeases = probeOwner;
  (sessions as unknown as { stateDir: string }).stateDir = join(dir, "state");

  try {
    if (sessionOwner) {
      // Owner 1 holds a normal session lease on default HOME (no CLAUDE_CONFIG_DIR).
      assert.equal(await sessionOwner.acquireHome(userHome, "claude"), true);
    }

    let clock = NOW;
    let statusCalls = 0;
    let usageCalls = 0;
    const manager = new SubscriptionUsageManager({
      runnerId: "runner-2",
      runnerEnvironment: { PATH: process.env.PATH ?? "", HOME: userHome },
      agents: () => [claudeAgent()],
      resolveEnv: () => ({ HOME: userHome }),
      authorizeProbe: (agent, env, sourceId) => sessions.prepareSubscriptionUsageProbe(agent, env, sourceId),
      resolveSubscriptionIdentity: async ({ authorize }) => {
        await authorize();
        statusCalls += 1;
        return JSON.stringify(["claude", "user@example.test", "org-a"]);
      },
      probeClaude: async () => {
        usageCalls += 1;
        return {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 27 } },
        };
      },
      publish: () => {},
      now: () => clock,
    });
    manager.syncSources();

    const blocked = await manager.refreshAll();
    assert.equal(statusCalls, 0, "probe must contend on default HOME lease while session owner holds it");
    assert.equal(usageCalls, 0, "usage probe must not bypass default HOME lease via injected CLAUDE_CONFIG_DIR");
    assert.equal(blocked[0]?.state, "unavailable");
    if (port) {
      assert.ok(
        port.acquiredRequestHomes.every((h) => realpathSync(h) === realpathSync(userHome)),
        `probe must lease userHome, not symlinked .claude target: ${JSON.stringify(port.acquiredRequestHomes)}`,
      );
    }

    // Once session owner releases default HOME, refresh succeeds cleanly.
    if (sessionOwner) assert.equal(await sessionOwner.releaseHome(userHome), true);
    sessionHoldsUserHome = false;
    clock += SUBSCRIPTION_USAGE_REFRESH_DEDUPE_MS + 1_000;
    const unblocked = await manager.refreshAll();
    assert.equal(statusCalls, 1);
    assert.equal(usageCalls, 1);
    assert.equal(unblocked[0]?.state, "available");
    assert.equal(unblocked[0]?.buckets[0]?.usedPercent, 27);
    manager.shutdown();
  } finally {
    sessions.shutdownAll();
    await sessionOwner?.close();
    await probeOwner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit credential directory with trailing whitespace is preserved verbatim and never redirected to unspaced symlink (#5346)", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-trailing-space-dir-"));
  const spacedDir = join(dir, "work ");
  const unspacedLink = join(dir, "work");
  const otherDir = join(dir, "other-account");
  mkdirSync(spacedDir);
  mkdirSync(otherDir);
  symlinkSync(otherDir, unspacedLink);

  try {
    const seenAuthDirs: string[] = [];
    const seenIdentityDirs: string[] = [];
    const seenUsageDirs: string[] = [];

    const manager = new SubscriptionUsageManager({
      runnerId: "runner-1",
      agents: () => [claudeAgent()],
      providerAccounts: () => [
        { id: "spaced", provider: "claude", label: "Spaced Account", authStatus: "authenticated" },
      ],
      resolveEnv: () => ({ CLAUDE_CONFIG_DIR: spacedDir }),
      authorizeProbe: (_a, env) => {
        seenAuthDirs.push(env.CLAUDE_CONFIG_DIR ?? "");
        return { cwd: dir, settle: async () => {} };
      },
      resolveSubscriptionIdentity: async ({ env, authorize }) => {
        await authorize();
        seenIdentityDirs.push(env.CLAUDE_CONFIG_DIR ?? "");
        return JSON.stringify(["claude", "spaced@example.test", "org-spaced"]);
      },
      probeClaude: async (_a, env) => {
        seenUsageDirs.push(env.CLAUDE_CONFIG_DIR ?? "");
        return {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 14 } },
        };
      },
      publish: () => {},
      now: () => NOW,
    });
    manager.syncSources();

    const inv = await manager.refreshAll();
    const expectedSpaced = realpathSync(spacedDir);
    assert.ok(expectedSpaced.endsWith("work "), "trailing space must remain part of physical path");
    assert.deepEqual(seenAuthDirs, [expectedSpaced, expectedSpaced]);
    assert.deepEqual(seenIdentityDirs, [expectedSpaced]);
    assert.deepEqual(seenUsageDirs, [expectedSpaced]);
    assert.equal(inv[0]?.buckets[0]?.usedPercent, 14);
    manager.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
