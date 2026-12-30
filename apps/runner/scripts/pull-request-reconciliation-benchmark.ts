import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SessionManager } from "../src/session-manager.js";
import { SessionStore, type SessionMeta } from "../src/session-store.js";

// Every five minutes the runner reconciles the pull requests of the worktrees its sessions hold. This
// times whole passes over a large synthetic inventory in which few sessions still have a worktree, with
// a metadata cache that holds the store and with one that does not, and counts whole-store scans and
// metadata reads (#5371). The forge is stubbed; the store, the worktree directories and Git are real.
//
// Usage: node --import tsx apps/runner/scripts/pull-request-reconciliation-benchmark.ts [--sessions 5000]
// `outcome` is a digest of what every pass asked the forge, sent and stored, for comparing two
// revisions of the runner.
const args = process.argv.slice(2);
const sessionsFlag = args.indexOf("--sessions");
const SESSIONS = sessionsFlag >= 0 ? Number(args[sessionsFlag + 1]) : 5_000;
/** One in this many sessions still works in a worktree with an open pull request. */
const WORKTREE_EVERY = 25;
/** One in this many also keeps the worktree it worked in before that one. */
const EARLIER_WORKTREE_EVERY = 100;
const PASSES = 5;
const MAX_PASS_P50_MS = 700;

const catalog = (variant: number) => ({
  sessionSlashCommands: Array.from({ length: 80 }, (_, i) => ({
    name: `command-${i}`, description: `Runs synthetic command ${i} with a realistic description length.`,
    source: variant % 2 ? "project" : "user",
  })),
});

const sessionIdOf = (i: number) => `s_bench${String(i).padStart(6, "0")}`;

function buildStore(root: string): void {
  const repo = join(root, "repo");
  const git = (...command: string[]) => execFileSync("git", ["-C", repo, ...command], { stdio: "pipe" });
  mkdirSync(repo, { recursive: true });
  git("init", "-b", "main");
  git("-c", "user.name=Benchmark", "-c", "user.email=benchmark@example.com", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "base");
  const directory = (name: string, present = true) => {
    const path = join(root, "worktrees", name);
    if (present) mkdirSync(path, { recursive: true });
    return path;
  };
  directory("");
  // Deleted by hand, so Git still lists it and its row is kept.
  const unpruned = directory("unpruned", false);
  git("worktree", "add", "-b", "unpruned", unpruned);
  rmSync(unpruned, { recursive: true });
  for (let i = 0; i < SESSIONS; i++) {
    const sessionId = sessionIdOf(i);
    const worktree = (name: string, present = true) => ({
      id: name, path: directory(`${sessionId}-${name}`, present), branch: `fix/${sessionId}-${name}`, source: "created",
    });
    const current = i % WORKTREE_EVERY === 0 ? worktree("current") : undefined;
    const pullRequest = { url: `https://github.com/example/repo/pull/${i + 1}`, state: "open" };
    const worktrees: object[] = current ? [{ ...current, pullRequest }] : [];
    if (i % EARLIER_WORKTREE_EVERY === 0) worktrees.push(worktree("earlier"));
    // Gone from disk and from Git: the first row nobody else lists is retired, the shared one is kept.
    if (i === 1) worktrees.push(worktree("gone", false));
    if (i === 2) worktrees.push({ ...worktree("shared"), path: directory("shared", false) });
    if (i === 3) worktrees.push({ ...worktree("shared"), path: directory("shared", false), source: "attached" });
    if (i === 4) worktrees.push({ ...worktree("unpruned", false), path: unpruned });
    mkdirSync(join(root, "sessions", sessionId), { recursive: true });
    writeFileSync(join(root, "sessions", sessionId, "meta.json"), JSON.stringify({
      sessionId, agentId: "claude", workspaceId: "w", repoPath: repo,
      worktreePath: current?.path ?? null, worktreeBranch: current?.branch, worktrees,
      driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      agentSessionId: null, status: "stopped", title: `Session ${i}`, config: {},
      tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: i + 1, updatedAt: i + 1,
      ...catalog(i),
    }, null, 2));
  }
}

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

async function measure(metaCacheEntries?: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-pr-reconciliation-benchmark-")));
  let manager: SessionManager | undefined;
  try {
    buildStore(root);
    const store = new SessionStore(join(root, "sessions"), undefined, undefined, false,
      metaCacheEntries === undefined ? undefined : { meta: metaCacheEntries });
    const outcome = createHash("sha256");
    const record = (...entry: unknown[]) => outcome.update(JSON.stringify(entry).replaceAll(root, ""));
    manager = new SessionManager((message) => {
      if (message.type === "session_runtime_updated") record("sent", message.snapshot.id, message.snapshot.worktrees);
    }, () => {}, store, "benchmark", undefined, undefined, join(root, "data"));
    Object.assign(manager, {
      readWorktreeBranch: async (path: string) => { record("branch", path); return null; },
      resolveWorktreePullRequestState: async (path: string, url: string) => {
        record("state", path, url);
        return { state: "open" };
      },
      resolveWorktreeMergeQueue: async (url: string) => { record("queue", url); return null; },
    });
    // The first pass fills the caches and retires what is gone; the timed ones are the steady state.
    await manager.reconcileWorktreePullRequests();
    let scans = 0;
    let reads = 0;
    const { listSessions, readMeta } = store;
    store.listSessions = () => { scans++; return listSessions.call(store); };
    store.readMeta = (id) => { reads++; return readMeta.call(store, id); };
    const passMs: number[] = [];
    for (let i = 0; i < PASSES; i++) {
      const started = performance.now();
      await manager.reconcileWorktreePullRequests();
      passMs.push(performance.now() - started);
    }
    store.listSessions = listSessions;
    store.readMeta = readMeta;
    store.forEachSessionMeta((meta: SessionMeta) => record("stored", meta.sessionId, meta.worktreePath, meta.worktrees));
    return {
      passP50Ms: Number(median(passMs).toFixed(1)), passMaxMs: Number(Math.max(...passMs).toFixed(1)),
      scansPerPass: scans / PASSES, readsPerPass: reads / PASSES, outcome: outcome.digest("hex").slice(0, 16),
    };
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
}

const cached = await measure();
const overCache = await measure(512);
console.log(JSON.stringify({ sessions: SESSIONS, withWorktrees: Math.ceil(SESSIONS / WORKTREE_EVERY),
  withEarlierWorktree: Math.ceil(SESSIONS / EARLIER_WORKTREE_EVERY), cached, overCache }));
if (Math.max(cached.passP50Ms, overCache.passP50Ms) > MAX_PASS_P50_MS) {
  console.error(`pull request reconciliation p50 exceeds ${MAX_PASS_P50_MS} ms`);
  process.exitCode = 1;
}
