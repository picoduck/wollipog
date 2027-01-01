import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { defaultReviewSessionDependencies } from "../src/review-sessions.js";
import { configuredCodexHomes, configuredSessionWritableGrants } from "../src/review-trust.js";
import { SessionManager } from "../src/session-manager.js";
import { SessionStore } from "../src/session-store.js";

// Before a provider starts, the runner works out every Codex home to protect from it, and again when
// it records the provider as a writer. Before it runs Git, a forge CLI or a reviewer outside a sandbox,
// it works out every directory a session can write. This times those steps over a large synthetic
// inventory, with a metadata cache that holds the store and with one that does not, and counts
// whole-store scans, listings of the store's directory and metadata reads (#5371).
//
// Usage: node --import tsx apps/runner/scripts/session-launch-scan-benchmark.ts
//   [--sessions 5000] [--worktree-every 25]
// `--worktree-every 1` is the least favorable inventory: each session's own directory must be resolved
// on every trust check. `outcome` is a digest of every answer, for comparing two revisions of the runner.
const args = process.argv.slice(2);
const flag = (name: string, fallback: number) => {
  const index = args.indexOf(name);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const SESSIONS = flag("--sessions", 5_000);
const WORKTREE_EVERY = flag("--worktree-every", 25);
const PASSES = 15;
const MAX_REVIEW_LAUNCH_P50_MS = 60;

const catalog = (variant: number) => ({
  sessionSlashCommands: Array.from({ length: 80 }, (_, i) => ({
    name: `command-${i}`, description: `Runs synthetic command ${i} with a realistic description length.`,
    source: variant % 2 ? "project" : "user",
  })),
});

function buildStore(root: string): void {
  for (let i = 0; i < SESSIONS; i++) {
    const sessionId = `s_bench${String(i).padStart(6, "0")}`;
    const worktree = i % WORKTREE_EVERY === 0 ? join(root, "worktrees", sessionId) : null;
    if (worktree) mkdirSync(worktree, { recursive: true });
    const home = join(root, "accounts", String(i % 4));
    mkdirSync(join(root, "sessions", sessionId), { recursive: true });
    writeFileSync(join(root, "sessions", sessionId, "meta.json"), JSON.stringify({
      sessionId, agentId: "codex", workspaceId: i % 50 === 0 ? "removed" : "w", repoPath: join(root, "repo"),
      worktreePath: worktree,
      worktrees: worktree ? [{ id: "a", path: worktree, branch: `fix/${sessionId}`, source: "created" }] : [],
      driver: "codex-app-server", command: "codex", args: [], env: {}, context: { kind: "native" },
      providerCredentialHome: home, providerConversationHome: home,
      ...(i % 500 === 0 ? { pendingProviderCredentialHome: join(root, "accounts", `pending-${i}`) } : {}),
      agentSessionId: null, status: "stopped", title: `Session ${i}`, config: {},
      tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: i + 1, updatedAt: i + 1,
      ...catalog(i),
    }, null, 2));
  }
}

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** The two private steps of a launch that read the Codex homes. */
interface LaunchSteps {
  resolveIsolation(policy: object, context: object, deps: object, state: object): unknown;
  beginProviderReviewWriter(meta: object, isolation: object, home: string): unknown;
}

async function measure(metaCacheEntries?: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-launch-scan-benchmark-")));
  let manager: SessionManager | undefined;
  try {
    buildStore(root);
    const store = new SessionStore(join(root, "sessions"), undefined, undefined, false,
      metaCacheEntries === undefined ? undefined : { meta: metaCacheEntries });
    manager = new SessionManager(() => {}, () => {}, store, "benchmark", undefined, undefined, join(root, "data"));
    const sessions = () => manager!.writableSessions();
    const removedWorkspaces = [{ id: "removed", additionalDirectoryGrants: [join(root, "granted")] }];
    // Without an installation here, recording the writer would stop before it reads the homes.
    mkdirSync(join(root, ".codex", "packages"), { recursive: true });
    let homeLookups = 0;
    const codexHomes = () => { homeLookups++; return configuredCodexHomes(root, { sessions: sessions() }); };
    const writable = () => ({ removedWorkspaces, sessions: sessions() });
    manager.setCodexHomes(codexHomes);
    let protectedHomes: readonly string[] = [];
    Object.assign(manager, {
      resolveIsolationBoundary: (_policy: object, _context: object, _deps: object, state: { codexHomes: readonly string[] }) => {
        protectedHomes = state.codexHomes;
      },
    });
    const steps = manager as unknown as LaunchSteps;
    const launch = () => {
      steps.resolveIsolation({ mode: "provider" }, { kind: "native" }, {}, { env: {} });
      steps.beginProviderReviewWriter({ sessionId: "s_launching", context: { kind: "native" } }, { backend: "bwrap" }, root);
    };
    const trust = defaultReviewSessionDependencies(join(root, "data"), () => {}, writable);
    const verdicts: unknown[] = [];
    const check = (...commands: string[]) => {
      verdicts.push(trust.tools());
      for (const command of commands) {
        try { trust.verifyCommand(command); verdicts.push("trusted"); } catch (error) { verdicts.push((error as Error).message); }
      }
    };
    const reviewLaunch = () => { check("git"); launch(); };
    // Not a launch: each agent update the runner sends checks the review tools and both reviewers.
    const agentUpdate = () => check("git", process.execPath);
    const counts = { scans: 0, listings: 0, reads: 0 };
    const { listSessions, readMeta } = store;
    const directories = store as unknown as { listSessionDirectoryIds(): string[] | null };
    const { listSessionDirectoryIds } = directories;
    const timed = (step: () => void) => {
      step(); // The first pass fills the caches; the timed ones are the steady state.
      counts.scans = counts.listings = counts.reads = 0;
      directories.listSessionDirectoryIds = () => { counts.listings++; return listSessionDirectoryIds.call(store); };
      store.listSessions = () => { counts.scans++; return listSessions.call(store); };
      store.readMeta = (id) => { counts.reads++; return readMeta.call(store, id); };
      const passMs: number[] = [];
      for (let i = 0; i < PASSES; i++) {
        const started = performance.now();
        step();
        passMs.push(performance.now() - started);
      }
      store.listSessions = listSessions;
      store.readMeta = readMeta;
      directories.listSessionDirectoryIds = listSessionDirectoryIds;
      return { p50Ms: Number(median(passMs).toFixed(2)), maxMs: Number(Math.max(...passMs).toFixed(2)),
        scans: counts.scans / PASSES, listings: counts.listings / PASSES, reads: counts.reads / PASSES };
    };
    homeLookups = 0;
    launch();
    assert.equal(homeLookups, 2, "a launch makes both lookups");
    const result = { launch: timed(launch), reviewLaunch: timed(reviewLaunch), agentUpdate: timed(agentUpdate) };
    // Both answers must be what a fresh scan of the files says.
    const stored = new SessionStore(join(root, "sessions")).listSessions();
    assert.deepEqual(protectedHomes, configuredCodexHomes(root, { sessions: stored }));
    assert.deepEqual(configuredSessionWritableGrants(writable()), configuredSessionWritableGrants({ removedWorkspaces, sessions: stored }));
    const outcome = JSON.stringify([protectedHomes, configuredSessionWritableGrants(writable()), verdicts]).replaceAll(root, "");
    return { ...result, outcome: createHash("sha256").update(outcome).digest("hex").slice(0, 16) };
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
}

const cached = await measure();
const overCache = await measure(512);
console.log(JSON.stringify({ sessions: SESSIONS, worktreeEvery: WORKTREE_EVERY, cached, overCache }, null, 2));
if (Math.max(cached.reviewLaunch.p50Ms, overCache.reviewLaunch.p50Ms) > MAX_REVIEW_LAUNCH_P50_MS) {
  console.error(`review launch lookups p50 exceeds ${MAX_REVIEW_LAUNCH_P50_MS} ms`);
  process.exitCode = 1;
}
