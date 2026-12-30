import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { ManagedWorktreeProtection } from "../src/managed-worktree-protection.js";
import { SessionManager } from "../src/session-manager.js";
import { SessionStore, type SessionMeta } from "../src/session-store.js";

// A change to any session's protected worktrees rebuilds the guard list of every Orchestrator the
// runner still stores (#5335), synchronously, inside the metadata write. This times that refresh over
// a large synthetic inventory, with a metadata cache that holds the store and with one that does not,
// and counts the stored sessions it reads (#5371).
//
// Usage: node --import tsx apps/runner/scripts/guard-refresh-benchmark.ts [--sessions 5000]
// `lists` is a digest of every list written, for comparing two revisions of the runner.
const args = process.argv.slice(2);
const sessionsFlag = args.indexOf("--sessions");
const SESSIONS = sessionsFlag >= 0 ? Number(args[sessionsFlag + 1]) : 5_000;
const ORCHESTRATOR_EVERY = 20;
const REFRESHES = 20;
const MAX_REFRESH_P50_MS = 30;

const catalog = (variant: number) => ({
  sessionSlashCommands: Array.from({ length: 80 }, (_, i) => ({
    name: `command-${i}`, description: `Runs synthetic command ${i} with a realistic description length.`,
    source: variant % 2 ? "project" : "user",
  })),
});

function buildStore(root: string): void {
  for (let i = 0; i < SESSIONS; i++) {
    const sessionId = `s_bench${String(i).padStart(6, "0")}`;
    const orchestrator = i % ORCHESTRATOR_EVERY === 0;
    const path = `/repo-worktrees/${sessionId}`;
    // Most sessions select a recorded worktree; some also keep an older default one beside it.
    const legacyBesideCreated = i % 25 === 1;
    mkdirSync(join(root, sessionId), { recursive: true });
    writeFileSync(join(root, sessionId, "meta.json"), JSON.stringify({
      sessionId, agentId: "claude", workspaceId: "w", repoPath: `/repo${i % 5}`,
      worktreePath: orchestrator ? null : legacyBesideCreated ? `${path}-default` : path, worktreeBranch: `agent/${sessionId}`,
      worktrees: orchestrator ? [] : [{ id: `wt${i}`, path, branch: `fix/${i}`, source: i % 10 === 2 ? "attached" : "created" }],
      ...(orchestrator ? { orchestrator: { strictProjectIsolation: false } } : {}),
      driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      agentSessionId: null, status: "stopped", title: `Session ${i}`, config: {},
      tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: i + 1, updatedAt: i + 1,
      ...catalog(i),
    }, null, 2));
  }
}

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

function measure(root: string, metaCacheEntries?: number) {
  const store = new SessionStore(join(root, "sessions"), undefined, undefined, false,
    metaCacheEntries === undefined ? undefined : { meta: metaCacheEntries });
  const manager = new SessionManager(() => {}, () => {}, store, "benchmark", undefined, undefined, join(root, "data"));
  const lists = createHash("sha256");
  let digesting = false;
  let guards = 0;
  manager.setManagedWorktreeGuardRefresh((session, protections: ManagedWorktreeProtection[]) => {
    guards++;
    if (digesting) lists.update(JSON.stringify([session.sessionId, protections]));
    return { state: "refreshed" };
  });
  const internals = manager as unknown as { refreshWorktreeGuards(meta: SessionMeta): void };
  const target = "s_bench000003";
  const setPath = (path: string) => store.patchMeta(target, { worktreePath: path })!;
  setPath("/repo-worktrees/warm-up");

  const readMeta = store.readMeta.bind(store);
  let reads = 0;
  store.readMeta = (id) => { reads++; return readMeta(id); };
  const refreshMs: number[] = [];
  const patchMs: number[] = [];
  let sessionsReadPerRefresh = 0;
  let guardsPerRefresh = 0;
  for (let i = 0; i < REFRESHES; i++) {
    const meta = readMeta(target)!;
    reads = 0;
    guards = 0;
    let started = performance.now();
    internals.refreshWorktreeGuards(meta);
    refreshMs.push(performance.now() - started);
    sessionsReadPerRefresh = reads;
    guardsPerRefresh = guards;
    started = performance.now();
    setPath(`/repo-worktrees/change-${i}`);
    patchMs.push(performance.now() - started);
  }
  digesting = true;
  setPath("/repo-worktrees/final");
  manager.shutdownAll();
  return {
    refreshP50Ms: Number(median(refreshMs).toFixed(2)), refreshMaxMs: Number(Math.max(...refreshMs).toFixed(2)),
    patchP50Ms: Number(median(patchMs).toFixed(2)), sessionsReadPerRefresh, guardsPerRefresh,
    lists: lists.digest("hex").slice(0, 16),
  };
}

const root = mkdtempSync(join(tmpdir(), "wollipog-guard-refresh-benchmark-"));
try {
  buildStore(join(root, "sessions"));
  const cached = measure(root);
  const overCache = measure(root, 512);
  console.log(JSON.stringify({ sessions: SESSIONS, orchestrators: Math.ceil(SESSIONS / ORCHESTRATOR_EVERY), cached, overCache }));
  if (Math.max(cached.refreshP50Ms, overCache.refreshP50Ms) > MAX_REFRESH_P50_MS) {
    console.error(`guard refresh p50 exceeds ${MAX_REFRESH_P50_MS} ms`);
    process.exitCode = 1;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
