import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { ANTIGRAVITY_AGENT_ID, type AgentDefinition, type ProviderAccountDefinition } from "@wollipog/protocol";
import {
  providerAccountCooldownUntil,
  providerAccountInventories,
} from "../src/provider-accounts.js";
import { SessionStore } from "../src/session-store.js";
import { SubscriptionUsageManager } from "../src/subscription-usage.js";

// Regression benchmark for #5371: 5,000 retained sessions with four configured provider accounts
// plus Antigravity, comparing legacy listSessions()-per-usage-projection wiring against the
// scan-free usage inventory (`forUsage`) while preserving fresh selection cooldown reads and
// measuring latency, CPU time, filesystem reads, heap usage, event-loop delay, and heartbeat
// responsiveness (<= 500 ms bound).
//
// Usage:
//   node --import tsx apps/runner/scripts/subscription-usage-scan-benchmark.ts [--store <dir>] [--meta-cap <n>]
const SESSIONS = 5_000;
const OBSERVE_UPDATES = 25;
const HEARTBEAT_INTERVAL_MS = 25;
const MAX_HEARTBEAT_DELAY_MS = 500;
const MAX_FIXED_OBSERVE_MS = 50;

const args = process.argv.slice(2);
const argValue = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const givenStore = argValue("--store");
const metaCapArg = argValue("--meta-cap");
const metaCap = metaCapArg !== undefined ? Number(metaCapArg) : undefined;

const syntheticCatalog = (variant: number) => ({
  sessionSlashCommands: Array.from({ length: 80 }, (_, i) => ({
    name: `command-${i}`,
    description: `Runs synthetic command ${i} with a realistic description length.`,
    argumentHint: i % 3 === 0 ? "[target]" : undefined,
    source: variant % 2 ? "project" : "user",
  })),
  claudeSlashCatalogInputs: {
    skills: Array.from({ length: 40 }, (_, i) => `skill-${i}`),
    variant: variant % 4,
  },
  capabilities: {
    permissionModes: ["default", "acceptEdits", "plan"],
    models: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, label: `Model ${i}` })),
  },
});

function buildSyntheticStore(): string {
  const root = mkdtempSync(join(tmpdir(), "wollipog-usage-scan-benchmark-"));
  const futureCooldown = Date.now() + 3_600_000;
  for (let i = 0; i < SESSIONS; i++) {
    const sessionId = `s_bench${String(i).padStart(6, "0")}`;
    mkdirSync(join(root, sessionId));
    writeFileSync(join(root, sessionId, "meta.json"), JSON.stringify({
      sessionId,
      agentId: i % 2 === 0 ? "codex" : "claude",
      workspaceId: "w",
      repoPath: "/repo",
      worktreePath: `/repo/wt/${i}`,
      driver: i % 2 === 0 ? "codex-app-server" : "claude-code",
      command: i % 2 === 0 ? "codex" : "claude",
      args: [],
      env: {},
      context: { kind: "native" },
      agentSessionId: `agent-${i}`,
      status: i % 50 === 0 ? "idle" : "stopped",
      title: `Session ${i}`,
      config: {},
      tokensIn: i,
      tokensOut: i,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: i,
      createdAt: i,
      updatedAt: i,
      ...(i === 42 ? { automaticProviderAccountCooldowns: { "codex-1": futureCooldown } } : {}),
      ...(i === 4_200 ? { automaticProviderAccountCooldowns: { "claude-2": futureCooldown + 60_000 } } : {}),
      ...syntheticCatalog(i),
    }, null, 2));
  }
  return root;
}

function readProcIoBytes(): number | null {
  try {
    const text = readFileSync("/proc/self/io", "utf8");
    const match = /^rchar:\s*(\d+)/m.exec(text);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

const agents: AgentDefinition[] = [
  {
    id: "codex",
    name: "Codex",
    driver: "codex-app-server",
    command: "codex",
    args: [],
    env: {},
    available: true,
    context: { kind: "native" },
    codexAppServer: {
      status: "supported",
      appServerAvailable: true,
      transport: "stdio",
      contractFingerprint: "bench",
    },
  },
  {
    id: "claude",
    name: "Claude",
    driver: "claude-code",
    command: "claude",
    args: [],
    env: {},
    available: true,
    context: { kind: "native" },
    claudeCode: {
      status: "ready",
      effortLevels: [],
      permissionModes: [],
      streamJsonInput: true,
      streamJsonImages: true,
      controlProtocol: true,
      sessionNaming: true,
      forkSession: true,
      replayUserMessages: true,
      auth: { status: "authenticated", billingSource: "subscription", subscriptionType: "max" },
    },
  },
  {
    id: ANTIGRAVITY_AGENT_ID,
    name: "Google Antigravity",
    driver: "acp",
    command: "agy",
    args: [],
    env: {},
    available: true,
    version: "1.6.1",
    context: { kind: "native" },
  },
];

const projectedAccounts: ProviderAccountDefinition[] = [
  { id: "codex-1", label: "Codex 1", provider: "codex", authStatus: "authenticated" },
  { id: "codex-2", label: "Codex 2", provider: "codex", authStatus: "authenticated" },
  { id: "claude-1", label: "Claude 1", provider: "claude", authStatus: "authenticated" },
  { id: "claude-2", label: "Claude 2", provider: "claude", authStatus: "authenticated" },
];

interface ModeMetrics {
  mode: "legacy" | "fixed";
  usageListSessionsCalls: number;
  selectionListSessionsCalls: number;
  probesInvoked: { codex: number; claude: number; antigravity: number };
  observeTotalMs: number;
  observePerUpdateMs: number;
  refreshAllMs: number;
  cpuMs: number;
  readBytesMb: number | null;
  heapUsedMb: number;
  eventLoopP99Ms: number;
  eventLoopMaxMs: number;
  heartbeatMaxDelayMs: number;
}

async function runMode(root: string, mode: "legacy" | "fixed"): Promise<ModeMetrics> {
  const store = new SessionStore(
    root,
    undefined,
    undefined,
    false,
    metaCap !== undefined && Number.isFinite(metaCap) ? { meta: metaCap } : undefined,
  );
  // Seed initial startup scan (matches runner startup reconcileStore()).
  store.listSessions();

  let listSessionsCalls = 0;
  const origListSessions = store.listSessions.bind(store);
  store.listSessions = () => {
    listSessionsCalls++;
    return origListSessions();
  };

  const legacyProviderAccounts = (): ProviderAccountDefinition[] => {
    const sessions = store.listSessions();
    const now = Date.now();
    return projectedAccounts.map((account) => {
      const until = providerAccountCooldownUntil(sessions, account.id, now);
      return until === undefined ? account : { ...account, selectionCooldownUntil: until };
    });
  };

  const fixedInventories = providerAccountInventories(
    () => projectedAccounts,
    (accountIds, now, preloadedSessions) => {
      const sessions = preloadedSessions ?? store.listSessions();
      const cooldowns = new Map<string, number>();
      for (const accountId of accountIds) {
        const until = providerAccountCooldownUntil(sessions, accountId, now);
        if (until !== undefined) cooldowns.set(accountId, until);
      }
      return cooldowns;
    },
  );

  const probesInvoked = { codex: 0, claude: 0, antigravity: 0 };
  const manager = new SubscriptionUsageManager({
    runnerId: "bench-runner",
    agents: () => agents,
    providerAccounts: mode === "legacy" ? legacyProviderAccounts : fixedInventories.forUsage,
    resolveEnv: (_agentId, _driver, _context, providerAccountId) => ({ HOME: `/bench/${providerAccountId ?? "default"}` }),
    authorizeProbe: () => ({ cwd: "/tmp" }),
    acquireAntigravityLaunch: () => ({
      command: "agy",
      version: "1.6.1",
      context: { env: { HOME: "/bench/antigravity" }, scrubInheritedEnv: [], credentialStore: "shared_os_keyring" as const },
      release: () => {},
    }),
    claudeRefreshEnabled: () => true,
    antigravityEnabled: () => true,
    publish: () => {},
    probeCodex: async () => {
      probesInvoked.codex++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { state: "available", buckets: [{ id: "five_hour", label: "5-hour", usedPercent: 20 }] };
    },
    probeClaude: async () => {
      probesInvoked.claude++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { state: "available", buckets: [{ id: "five_hour", label: "5-hour", usedPercent: 30 }] };
    },
    probeAntigravity: async () => {
      probesInvoked.antigravity++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { state: "available", buckets: [{ id: "model_quota", label: "Quota", usedPercent: 10 }] };
    },
  });

  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
  loopMonitor.enable();
  let heartbeatMaxDelayMs = 0;
  let lastBeat = performance.now();
  const heartbeat = setInterval(() => {
    const now = performance.now();
    const delay = Math.max(0, now - lastBeat - HEARTBEAT_INTERVAL_MS);
    if (delay > heartbeatMaxDelayMs) heartbeatMaxDelayMs = delay;
    lastBeat = now;
  }, HEARTBEAT_INTERVAL_MS);

  const ioBefore = readProcIoBytes();
  const cpuBefore = process.cpuUsage();

  // 1. Live observe() burst with interleaved timer yields so heartbeat ticks measure real lag.
  const observeStart = performance.now();
  for (let i = 0; i < OBSERVE_UPDATES; i++) {
    manager.observe("codex", "codex-app-server", { kind: "native" }, {
      provider: "codex",
      kind: "sparse",
      payload: { rateLimits: { primary: { usedPercent: 10 + (i % 70), windowDurationMins: 300 } } },
    }, i % 2 === 0 ? "codex-1" : "codex-2");
    if (i % 5 === 4) await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const observeTotalMs = performance.now() - observeStart;

  // 2. Full 5-source refreshAll().
  const refreshStart = performance.now();
  await manager.refreshAll();
  const refreshAllMs = performance.now() - refreshStart;
  const usageListSessionsCalls = listSessionsCalls;

  await new Promise((resolve) => setTimeout(resolve, HEARTBEAT_INTERVAL_MS * 2));
  clearInterval(heartbeat);
  loopMonitor.disable();

  const cpu = process.cpuUsage(cpuBefore);
  const ioAfter = readProcIoBytes();
  const readBytesMb = ioBefore !== null && ioAfter !== null
    ? Math.round(((ioAfter - ioBefore) / 1_048_576) * 100) / 100
    : null;

  // 3. Verify selection inventory reads fresh cooldowns in one scan per call.
  const selectionScansBefore = listSessionsCalls;
  const selected = mode === "legacy" ? legacyProviderAccounts() : fixedInventories.forSelection();
  if (!selected.find((a) => a.id === "codex-1")?.selectionCooldownUntil) {
    throw new Error(`${mode}: expected active cooldown on codex-1`);
  }
  const selectionListSessionsCalls = listSessionsCalls - selectionScansBefore;

  if (probesInvoked.codex !== 2 || probesInvoked.claude !== 2 || probesInvoked.antigravity !== 1) {
    throw new Error(`${mode}: expected 2 Codex, 2 Claude, and 1 Antigravity probe, got ${JSON.stringify(probesInvoked)}`);
  }

  return {
    mode,
    usageListSessionsCalls,
    selectionListSessionsCalls,
    probesInvoked,
    observeTotalMs: Math.round(observeTotalMs * 100) / 100,
    observePerUpdateMs: Math.round((observeTotalMs / OBSERVE_UPDATES) * 100) / 100,
    refreshAllMs: Math.round(refreshAllMs * 100) / 100,
    cpuMs: Math.round((cpu.user + cpu.system) / 1_000),
    readBytesMb,
    heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1_048_576),
    eventLoopP99Ms: Math.round((loopMonitor.percentile(99) / 1_000_000) * 100) / 100,
    eventLoopMaxMs: Math.round((loopMonitor.max / 1_000_000) * 100) / 100,
    heartbeatMaxDelayMs: Math.round(heartbeatMaxDelayMs * 100) / 100,
  };
}

const root = givenStore ?? buildSyntheticStore();
try {
  const legacy = await runMode(root, "legacy");
  const fixed = await runMode(root, "fixed");
  console.log(JSON.stringify({
    store: givenStore ? "given" : "synthetic",
    sessions: SESSIONS,
    metaCap: metaCap ?? "default",
    legacy,
    fixed,
  }, null, 2));
  if (fixed.usageListSessionsCalls !== 0) {
    console.error(`fixed mode triggered ${fixed.usageListSessionsCalls} listSessions() scans during usage work (expected 0)`);
    process.exitCode = 1;
  }
  if (fixed.selectionListSessionsCalls !== 1) {
    console.error(`fixed mode selection triggered ${fixed.selectionListSessionsCalls} listSessions() scans (expected 1)`);
    process.exitCode = 1;
  }
  if (fixed.observeTotalMs > MAX_FIXED_OBSERVE_MS) {
    console.error(`fixed observe burst ${fixed.observeTotalMs} ms exceeds ${MAX_FIXED_OBSERVE_MS} ms`);
    process.exitCode = 1;
  }
  if (fixed.heartbeatMaxDelayMs > MAX_HEARTBEAT_DELAY_MS) {
    console.error(`fixed heartbeat max delay ${fixed.heartbeatMaxDelayMs} ms exceeds ${MAX_HEARTBEAT_DELAY_MS} ms`);
    process.exitCode = 1;
  }
} finally {
  if (!givenStore) rmSync(root, { recursive: true, force: true });
}
