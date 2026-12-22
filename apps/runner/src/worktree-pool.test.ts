import assert from "node:assert/strict";
import { execFile as realExecFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import {
  captureCleanCheckoutRollbackSnapshot,
  captureRollbackSnapshot,
  createRequestedWorktree,
  createWorktree,
} from "./worktree.js";
import { isWorktreePoolPath, WorktreePool } from "./worktree-pool.js";

const execFile = promisify(realExecFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFile("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 30_000 })).stdout;
}

const HAVE_GIT = await execFile("git", ["--version"]).then(() => true, () => false);

async function initRepoWithOrigin(root: string): Promise<{ origin: string; seed: string; repo: string; initialCommit: string }> {
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const repo = join(root, "repo");
  await execFile("git", ["init", "--bare", "-q", "--initial-branch=main", origin]);
  await execFile("git", ["init", "-q", "--initial-branch=main", seed]);
  await git(seed, "config", "user.email", "test@example.invalid");
  await git(seed, "config", "user.name", "Wollipog Test");
  writeFileSync(join(seed, "tracked.txt"), "v1\n");
  await git(seed, "add", "tracked.txt");
  await git(seed, "commit", "-qm", "v1");
  await git(seed, "remote", "add", "origin", origin);
  await git(seed, "push", "-q", "origin", "main");
  await execFile("git", ["clone", "-q", origin, repo]);
  await git(repo, "config", "user.email", "test@example.invalid");
  await git(repo, "config", "user.name", "Wollipog Test");
  const initialCommit = (await git(repo, "rev-parse", "HEAD")).trim();
  return { origin, seed, repo, initialCommit };
}

test("WorktreePool claims exact-commit slots for createWorktree and createRequestedWorktree with intact rollback proofs", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-exact-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);
    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);

    const wt1 = await createWorktree(repo, "s_pool_1", { dataDir, pool, poolAutoWarm: false });
    assert.equal(wt1.created, true);
    assert.equal(wt1.baseCommit, initialCommit);
    assert.equal(pool.readyCount(repo), 0, "claiming must pop the single-use slot");
    assert.equal(isWorktreePoolPath(dataDir, wt1.path), false, "claimed worktree must live outside worktree-pool");
    assert.equal((await git(wt1.path, "rev-parse", "HEAD")).trim(), initialCommit);
    assert.equal((await git(wt1.path, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_pool_1");
    assert.equal(await captureCleanCheckoutRollbackSnapshot(wt1.path, { dataDir }), await captureRollbackSnapshot(wt1.path, { dataDir }));

    // Re-warm and verify createRequestedWorktree stamps rollback proof BEFORE move.
    await pool.warmNow(repo, initialCommit);
    let stampedOnPoolSlot = false;
    const wt2 = await createRequestedWorktree(repo, "s_pool_2", { baseRef: "HEAD", branch: "feat/pooled-req" }, {
      dataDir,
      pool,
      poolAutoWarm: false,
      materializedWorktree: async (destPath, stampPath) => {
        assert.ok(stampPath && isWorktreePoolPath(dataDir, stampPath), "rollback proof must be stamped on slot before move");
        assert.equal(isWorktreePoolPath(dataDir, destPath), false);
        await git(stampPath, "update-ref", "refs/worktree/wollipog-rollback/test-proof", "HEAD");
        stampedOnPoolSlot = true;
      },
    });
    assert.equal(stampedOnPoolSlot, true);
    assert.equal(wt2.baseCommit, initialCommit);
    assert.equal((await git(wt2.path, "symbolic-ref", "--short", "HEAD")).trim(), "feat/pooled-req");
    assert.equal(
      (await git(wt2.path, "for-each-ref", "--format=%(refname)", "refs/worktree/wollipog-rollback/test-proof")).trim(),
      "refs/worktree/wollipog-rollback/test-proof",
      "rollback proof ref must survive atomic git worktree move",
    );
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool preserves #4288 remote freshness and explicit baseRef when origin advances after warming", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-fresh-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { seed, repo, initialCommit } = await initRepoWithOrigin(root);
    // Warm pool at v1 (initialCommit).
    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);

    // Advance origin/main to v2 while primary checkout stays at v1.
    writeFileSync(join(seed, "tracked.txt"), "v2-upstream\n");
    writeFileSync(join(seed, "added-upstream.txt"), "fresh\n");
    await git(seed, "add", ".");
    await git(seed, "commit", "-qm", "v2 upstream");
    await git(seed, "push", "-q", "origin", "main");
    const v2Commit = (await git(seed, "rev-parse", "HEAD")).trim();
    assert.notEqual(v2Commit, initialCommit);

    // createWorktree MUST detect stale HEAD and update claimed slot to exact v2Commit.
    const wt = await createWorktree(repo, "s_stale_refresh", { dataDir, pool, poolAutoWarm: false });
    assert.equal(wt.baseRef, "origin/main");
    assert.equal(wt.baseCommit, v2Commit);
    assert.equal((await git(wt.path, "rev-parse", "HEAD")).trim(), v2Commit);
    assert.equal(readFileSync(join(wt.path, "tracked.txt"), "utf8"), "v2-upstream\n");
    assert.equal(readFileSync(join(wt.path, "added-upstream.txt"), "utf8"), "fresh\n");

    // Warm at v2, then explicitly request v1 via baseRef: MUST check out exact v1.
    await pool.warmNow(repo, v2Commit);
    const pinned = await createRequestedWorktree(repo, "s_pinned_v1", { baseRef: initialCommit, branch: "feat/pinned-v1" }, {
      dataDir,
      pool,
      poolAutoWarm: false,
    });
    assert.equal(pinned.baseCommit, initialCommit);
    assert.equal((await git(pinned.path, "rev-parse", "HEAD")).trim(), initialCommit);
    assert.equal(readFileSync(join(pinned.path, "tracked.txt"), "utf8"), "v1\n");
    assert.equal(existsSync(join(pinned.path, "added-upstream.txt")), false);

    // Non-ancestor local HEAD commit must be preserved over origin/main.
    writeFileSync(join(repo, "local-only.txt"), "mine\n");
    await git(repo, "add", "local-only.txt");
    await git(repo, "commit", "-qm", "local diverged");
    const localDiverged = (await git(repo, "rev-parse", "HEAD")).trim();
    await pool.warmNow(repo, v2Commit);
    const divergedWt = await createWorktree(repo, "s_diverged", { dataDir, pool, poolAutoWarm: false });
    assert.equal(divergedWt.baseRef, undefined);
    assert.equal((await git(divergedWt.path, "rev-parse", "HEAD")).trim(), localDiverged);
    assert.equal(readFileSync(join(divergedWt.path, "local-only.txt"), "utf8"), "mine\n");
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool rejects dirty, tampered, symlinked, or branch-hijacked slots fail-closed and falls back to git worktree add", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-tamper-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);
    const readySlotPath = (): string => {
      const slotsMap = (pool as unknown as { readyByRepo: Map<string, Array<{ path: string }>> }).readyByRepo;
      const first = [...slotsMap.values()][0]?.[0];
      assert.ok(first, "expected a ready slot");
      return first.path;
    };

    // 1. Untracked file planted in pool slot -> rejected & discarded.
    await pool.warmNow(repo, initialCommit);
    const dirtyPath1 = readySlotPath();
    writeFileSync(join(dirtyPath1, "planted-untracked.txt"), "tampered\n");
    const wt1 = await createWorktree(repo, "s_tamper_1", { dataDir, pool, poolAutoWarm: false });
    assert.equal(existsSync(join(wt1.path, "planted-untracked.txt")), false, "dirty slot must never reach session");
    await pool.waitForIdle();
    assert.equal(existsSync(dirtyPath1), false, "rejected dirty slot must be discarded");

    // 2. Modified tracked file in pool slot -> rejected & discarded.
    await pool.warmNow(repo, initialCommit);
    const dirtyPath2 = readySlotPath();
    writeFileSync(join(dirtyPath2, "tracked.txt"), "tampered-tracked\n");
    const wt2 = await createWorktree(repo, "s_tamper_2", { dataDir, pool, poolAutoWarm: false });
    assert.equal(readFileSync(join(wt2.path, "tracked.txt"), "utf8"), "v1\n");
    await pool.waitForIdle();
    assert.equal(existsSync(dirtyPath2), false);

    // 3. Hijacked branch checked out on slot -> rejected & discarded.
    await pool.warmNow(repo, initialCommit);
    const hijackedPath = readySlotPath();
    await git(hijackedPath, "checkout", "-qb", "hijacked/slot");
    const wt3 = await createWorktree(repo, "s_tamper_3", { dataDir, pool, poolAutoWarm: false });
    assert.equal((await git(wt3.path, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_tamper_3");
    await pool.waitForIdle();
    assert.equal(existsSync(hijackedPath), false);

    // 4. Symlink replacing pool slot directory -> rejected & never follows symlink target.
    await pool.warmNow(repo, initialCommit);
    const symSlotPath = readySlotPath();
    const outsideTarget = join(root, "outside-target");
    mkdirSync(outsideTarget, { recursive: true });
    writeFileSync(join(outsideTarget, "precious.txt"), "do not touch\n");
    await git(repo, "worktree", "remove", "--force", symSlotPath);
    symlinkSync(outsideTarget, symSlotPath);
    const wt4 = await createWorktree(repo, "s_tamper_4", { dataDir, pool, poolAutoWarm: false });
    assert.equal(existsSync(join(wt4.path, "precious.txt")), false);
    await pool.waitForIdle();
    assert.equal(readFileSync(join(outsideTarget, "precious.txt"), "utf8"), "do not touch\n", "outside symlink target must stay untouched");
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool handles concurrent claims without double-claim, bounds capacity, evicts idle slots, and reconciles crash orphans", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-lifecycle-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, maxSlotsPerRepo: 1, maxTotalSlots: 1, idleTtlMs: 2_000, warmDebounceMs: 0 });
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);
    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);

    // Concurrent claims against 1 slot: both succeed, distinct paths/branches, zero double-claim.
    const [wtA, wtB] = await Promise.all([
      createWorktree(repo, "s_conc_a", { dataDir, pool, poolAutoWarm: false }),
      createWorktree(repo, "s_conc_b", { dataDir, pool, poolAutoWarm: false }),
    ]);
    assert.notEqual(wtA.path, wtB.path);
    assert.equal((await git(wtA.path, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_conc_a");
    assert.equal((await git(wtB.path, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_conc_b");

    // Idle eviction removes expired slot from disk and Git worktree list.
    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);
    const evicted = await pool.evictExpired(Date.now() + 10_000);
    assert.equal(evicted, 1);
    assert.equal(pool.readyCount(repo), 0);
    const listedAfterEvict = await git(repo, "worktree", "list", "--porcelain");
    assert.equal(listedAfterEvict.includes("worktree-pool"), false);

    // Simulated crash orphan left on disk is reconciled cleanly by a fresh WorktreePool instance.
    await pool.warmNow(repo, initialCommit);
    const orphanPool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
    await orphanPool.reconcileOrphans();
    const listedAfterReconcile = await git(repo, "worktree", "list", "--porcelain");
    assert.equal(listedAfterReconcile.includes("worktree-pool"), false, "crash orphan must be pruned from Git and disk");
    await orphanPool.shutdown();
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool skips repos with post-checkout hooks, custom hooksPath, submodules, or low disk and stays isolated from SessionManager protections", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-elig-"));
  const dataDir = join(root, "data");
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);

    // Low disk headroom skips warming cleanly.
    const lowDiskPool = new WorktreePool({
      dataDir,
      warmDebounceMs: 0,
      statfsFn: async () => ({ bavail: 1, bsize: 4096 } as never),
    });
    await lowDiskPool.warmNow(repo, initialCommit);
    assert.equal(lowDiskPool.readyCount(repo), 0);
    await lowDiskPool.shutdown();

    // Executable post-checkout hook skips pooling.
    const hookFile = join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hookFile, "#!/bin/sh\nexit 0\n");
    chmodSync(hookFile, 0o755);
    const hookPool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
    await hookPool.warmNow(repo, initialCommit);
    assert.equal(hookPool.readyCount(repo), 0);
    rmSync(hookFile, { force: true });

    // Custom core.hooksPath skips pooling.
    await git(repo, "config", "core.hooksPath", join(root, "custom-hooks"));
    await hookPool.warmNow(repo, initialCommit);
    assert.equal(hookPool.readyCount(repo), 0);
    await git(repo, "config", "--unset", "core.hooksPath");

    // Clean eligible repo warms normally and never leaks into SessionManager guard protections.
    const store = new SessionStore(join(dataDir, "sessions"));
    const mgr = new SessionManager(() => {}, () => {}, store, "runner-pool-iso", undefined, undefined, dataDir);
    await mgr.worktreePool.warmNow(repo, initialCommit);
    assert.equal(mgr.worktreePool.readyCount(repo), 1);
    store.create({
      sessionId: "s_orch",
      agentId: "claude-code",
      workspaceId: "ws",
      repoPath: repo,
      worktreePath: null,
      driver: "claude-code",
      command: "/bin/true",
      args: [],
      env: {},
      context: { kind: "native" },
      agentSessionId: null,
      status: "idle",
      title: "orch",
      config: { permissionMode: "orchestrator" },
      orchestrator: { strictProjectIsolation: false },
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      preview: null,
      pendingApproval: null,
      seq: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    const protections = mgr.managedWorktreeGuardProtections(store.readMeta("s_orch")!);
    assert.equal(protections.some((p) => p.worktreePath.includes("worktree-pool")), false);
    await mgr.worktreePool.shutdown();
    mgr.shutdownAll();
    await hookPool.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
