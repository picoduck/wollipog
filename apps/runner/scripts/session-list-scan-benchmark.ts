import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { providerAccountCooldownUntil } from "../src/provider-accounts.js";
import { SessionStore } from "../src/session-store.js";

// A whole-store metadata scan (`listSessions`) runs on registration, maintenance, discovery, PR
// reconciliation and many launch paths (#5371). When the metadata cache cannot hold the store, every
// scan re-reads and re-parses every meta.json on the main thread. A warm scan must stay stat-only.
//
// It also times the store work behind one register frame (account cooldowns plus session snapshots),
// with one shared scan as `connect()` does it and with a scan each, as it did before.
//
// Usage: node --import tsx apps/runner/scripts/session-list-scan-benchmark.ts [--store <copy of a sessions dir>]
// Without --store it builds a synthetic store whose metadata carries the slash-command and
// capability catalogs that dominate real meta.json bytes.
const SESSIONS = 5_000;
const WARM_SCANS = 10;
const MAX_WARM_SCAN_MS = 120;

const args = process.argv.slice(2);
const storeFlag = args.indexOf("--store");
const givenStore = storeFlag >= 0 ? args[storeFlag + 1] : undefined;

const syntheticCatalog = (variant: number) => ({
  sessionSlashCommands: Array.from({ length: 80 }, (_, i) => ({
    name: `command-${i}`, description: `Runs synthetic command ${i} with a realistic description length.`,
    argumentHint: i % 3 === 0 ? "[target]" : undefined, source: variant % 2 ? "project" : "user",
  })),
  claudeSlashCatalogInputs: { skills: Array.from({ length: 40 }, (_, i) => `skill-${i}`), variant: variant % 4 },
  capabilities: { permissionModes: ["default", "acceptEdits", "plan"], models: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, label: `Model ${i}` })) },
});

function buildSyntheticStore(): string {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-list-benchmark-"));
  for (let i = 0; i < SESSIONS; i++) {
    const sessionId = `s_bench${String(i).padStart(6, "0")}`;
    mkdirSync(join(root, sessionId));
    writeFileSync(join(root, sessionId, "meta.json"), JSON.stringify({
      sessionId, agentId: "claude", workspaceId: "w", repoPath: "/repo", worktreePath: `/repo/wt/${i}`,
      driver: "claude-code", command: "claude", args: ["--verbose"], env: {}, context: { kind: "native" },
      agentSessionId: `agent-${i}`, status: i % 50 === 0 ? "idle" : "stopped", title: `Session ${i}`, config: {},
      tokensIn: i, tokensOut: i, costUsd: 0, preview: null, pendingApproval: null, seq: i, createdAt: i, updatedAt: i,
      ...syntheticCatalog(i),
    }, null, 2));
  }
  return root;
}

const root = givenStore ?? buildSyntheticStore();
try {
  const store = new SessionStore(root);
  let started = performance.now();
  const sessions = store.listSessions();
  const coldMs = performance.now() - started;
  const warm: number[] = [];
  for (let i = 0; i < WARM_SCANS; i++) {
    started = performance.now();
    store.listSessions();
    warm.push(performance.now() - started);
  }
  warm.sort((a, b) => a - b);
  const warmP50 = warm[Math.floor(warm.length / 2)]!;
  const warmMax = warm[warm.length - 1]!;
  const now = Date.now();
  const registerFrameP50 = (shared: boolean): number => {
    const times: number[] = [];
    for (let i = 0; i < WARM_SCANS; i++) {
      const start = performance.now();
      const stored = shared ? store.registrationSessions() : store.listSessions();
      for (const accountId of ["codex-1", "codex-2", "claude-1", "claude-2"]) providerAccountCooldownUntil(stored, accountId, now);
      store.registrationSnapshots(shared ? stored : undefined);
      times.push(performance.now() - start);
    }
    return times.sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
  };
  const registerSeparateP50 = registerFrameP50(false);
  const registerSharedP50 = registerFrameP50(true);
  const heapMb = process.memoryUsage().heapUsed / 1_048_576;
  console.log(JSON.stringify({
    store: givenStore ? "given" : "synthetic", sessions: sessions.length,
    coldScanMs: Math.round(coldMs), warmScanP50Ms: Math.round(warmP50), warmScanMaxMs: Math.round(warmMax),
    registerSeparateScansP50Ms: Math.round(registerSeparateP50), registerSharedScanP50Ms: Math.round(registerSharedP50),
    heapUsedMb: Math.round(heapMb), metaCacheMb: Math.round(store.cacheStats().metaBytes / 1_048_576),
  }));
  if (warmP50 > MAX_WARM_SCAN_MS) {
    console.error(`warm listSessions p50 ${warmP50.toFixed(0)} ms exceeds ${MAX_WARM_SCAN_MS} ms`);
    process.exitCode = 1;
  }
} finally {
  if (!givenStore) rmSync(root, { recursive: true, force: true });
}
