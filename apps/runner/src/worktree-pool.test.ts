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

    // 5. Ignored file planted inside a ready slot -> rejected & discarded, never reaches session.
    writeFileSync(join(repo, ".gitignore"), "*.local.secret\n");
    await git(repo, "add", ".gitignore");
    await git(repo, "commit", "-qm", "add gitignore");
    const ignoreCommit = (await git(repo, "rev-parse", "HEAD")).trim();
    await pool.warmNow(repo, ignoreCommit);
    const ignoredSlotPath = readySlotPath();
    writeFileSync(join(ignoredSlotPath, "leaked.local.secret"), "pool-only-secret\n");
    const wt5 = await createWorktree(repo, "s_tamper_ignored", { dataDir, pool, poolAutoWarm: false });
    assert.equal(existsSync(join(wt5.path, "leaked.local.secret")), false, "ignored file from pool must never enter session");
    await pool.waitForIdle();
    assert.equal(existsSync(ignoredSlotPath), false, "ignored-file-tainted slot must be discarded");
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

const BRANCH_IN_USE_RE = /used by worktree|checked out at/u;

test("WorktreePool refuses branches checked out elsewhere on exact, unborn, and cold paths without moving them", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-checkedout-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);
    // Advance repo to v2 while checking out agent/s_in_use at v1 (strict ancestor) in another worktree.
    writeFileSync(join(repo, "tracked.txt"), "v2\n");
    await git(repo, "add", "tracked.txt");
    await git(repo, "commit", "-qm", "v2");
    const v2Commit = (await git(repo, "rev-parse", "HEAD")).trim();

    const otherWt = join(root, "operator-wt");
    await git(repo, "worktree", "add", "-q", "-b", "agent/s_in_use", otherWt, initialCommit);

    // 1. With an exact-commit ready slot: MUST refuse and leave operator-wt & branch tip untouched.
    await pool.warmNow(repo, v2Commit);
    assert.equal(pool.readyCount(repo), 1);
    await assert.rejects(
      createWorktree(repo, "s_in_use", { dataDir, pool, poolAutoWarm: false }),
      BRANCH_IN_USE_RE,
    );
    assert.equal((await git(repo, "rev-parse", "refs/heads/agent/s_in_use")).trim(), initialCommit);
    assert.equal((await git(otherWt, "rev-parse", "HEAD")).trim(), initialCommit);
    assert.equal((await git(otherWt, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_in_use");

    // 2. Without any pool slot (cold path): MUST also refuse and leave operator-wt untouched.
    assert.equal(pool.readyCount(repo), 0);
    await assert.rejects(
      createWorktree(repo, "s_in_use", { dataDir, pool, poolAutoWarm: false }),
      BRANCH_IN_USE_RE,
    );
    assert.equal((await git(repo, "rev-parse", "refs/heads/agent/s_in_use")).trim(), initialCommit);
    assert.equal((await git(otherWt, "rev-parse", "HEAD")).trim(), initialCommit);

    // 3. Unborn orphan branch held by another linked worktree: MUST refuse and leave the branch ref absent.
    const orphanWt = join(root, "operator-unborn");
    await git(repo, "worktree", "add", "-q", "--detach", orphanWt, initialCommit);
    await git(orphanWt, "switch", "-q", "--orphan", "agent/s_unborn");
    await pool.warmNow(repo, v2Commit);
    assert.equal(pool.readyCount(repo), 1);
    await assert.rejects(
      createWorktree(repo, "s_unborn", { dataDir, pool, poolAutoWarm: false }),
      BRANCH_IN_USE_RE,
    );
    assert.equal(
      (await git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/agent/s_unborn")).trim(),
      "",
      "unborn branch ref must remain absent after warm refusal",
    );

    // 4. Unborn orphan branch selected AFTER preflight on an exact-slot claim: MUST refuse,
    // keep the branch ref absent, and never create destination.
    const raceWt = join(root, "operator-unborn-race");
    const raceDest = join(dataDir, "worktrees", "unborn-race-dest");
    await git(repo, "worktree", "add", "-q", "--detach", raceWt, v2Commit);
    await pool.warmNow(repo, v2Commit);
    assert.equal(pool.readyCount(repo), 1);
    const poolInternals = pool as unknown as {
      verifySlotBeforeClaim: (...args: unknown[]) => Promise<{ status: string; headOid?: string }>;
    };
    const origPreflight = poolInternals.verifySlotBeforeClaim.bind(pool);
    poolInternals.verifySlotBeforeClaim = async (...args: unknown[]) => {
      const result = await origPreflight(...args);
      assert.equal(result.status, "ok");
      await git(raceWt, "switch", "-q", "--orphan", "agent/s_unborn_race");
      return result;
    };
    try {
      await assert.rejects(
        pool.claimForBranch({
          repoPath: repo,
          targetCommit: v2Commit,
          branch: "agent/s_unborn_race",
          destPath: raceDest,
          createBranchOnly: false,
          autoReplenish: false,
        }),
        BRANCH_IN_USE_RE,
      );
    } finally {
      poolInternals.verifySlotBeforeClaim = origPreflight;
    }
    assert.equal((await git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/agent/s_unborn_race")).trim(), "");
    assert.equal(existsSync(raceDest), false);

    // 5. Another worktree attaching to the branch between the pre-create scan and HEAD attach:
    // post-create verification MUST refuse without attaching slot or creating destination, AND
    // rollback MUST NOT delete the ref out from under a worktree that holds it.
    for (const createBranchOnly of [true, false]) {
      const branchName = createBranchOnly ? "agent/s_scan_race_createonly" : "agent/s_scan_race_auto";
      const scanRaceWt = join(root, `operator-scan-race-${createBranchOnly ? "co" : "auto"}`);
      const scanRaceDest = join(dataDir, "worktrees", `scan-race-dest-${createBranchOnly ? "co" : "auto"}`);
      await git(repo, "worktree", "add", "-q", "--detach", scanRaceWt, v2Commit);
      await pool.warmNow(repo, v2Commit);
      assert.equal(pool.readyCount(repo), 1);
      const scanInternals = pool as unknown as {
        findAttachedBranchWorktree: (r: string, b: string) => Promise<string | null>;
      };
      const origScan = scanInternals.findAttachedBranchWorktree.bind(pool);
      let firstScan = true;
      scanInternals.findAttachedBranchWorktree = async (r: string, b: string) => {
        const found = await origScan(r, b);
        if (firstScan) {
          firstScan = false;
          assert.equal(found, null);
          await git(scanRaceWt, "switch", "-q", "--orphan", branchName);
        }
        return found;
      };
      try {
        await assert.rejects(
          pool.claimForBranch({
            repoPath: repo,
            targetCommit: v2Commit,
            branch: branchName,
            destPath: scanRaceDest,
            createBranchOnly,
            autoReplenish: false,
          }),
          BRANCH_IN_USE_RE,
        );
      } finally {
        scanInternals.findAttachedBranchWorktree = origScan;
      }
      assert.equal(existsSync(scanRaceDest), false, "raced claim must never create destination");
      assert.equal(
        (await git(scanRaceWt, "rev-parse", "--verify", "HEAD")).trim(),
        v2Commit,
        "rollback must never delete a branch ref out from under another worktree holding it",
      );
    }

    // 6. Failed onBeforeMove on createBranchOnly: even if another worktree switches to the branch
    // after slot removal, pool rollback retains the ref and never leaves that worktree unborn.
    const switchOtherWt = join(root, "operator-before-move-switch");
    const beforeMoveDest = join(dataDir, "worktrees", "before-move-dest");
    await git(repo, "worktree", "add", "-q", "--detach", switchOtherWt, v2Commit);
    await pool.warmNow(repo, v2Commit);
    await assert.rejects(
      pool.claimForBranch({
        repoPath: repo,
        targetCommit: v2Commit,
        branch: "feat/before-move-rollback",
        destPath: beforeMoveDest,
        createBranchOnly: true,
        autoReplenish: false,
        onBeforeMove: async () => {
          throw new Error("forced before-move failure");
        },
      }),
      /forced before-move failure/,
    );
    await git(switchOtherWt, "switch", "-q", "feat/before-move-rollback");
    assert.equal((await git(switchOtherWt, "symbolic-ref", "HEAD")).trim(), "refs/heads/feat/before-move-rollback");
    assert.equal((await git(switchOtherWt, "rev-parse", "--verify", "HEAD")).trim(), v2Commit);
    assert.equal(existsSync(beforeMoveDest), false);
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool attaches fresh commit and branch before git worktree move so crash after move never yields detached stale checkout", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-crash-after-move-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { seed, repo, initialCommit } = await initRepoWithOrigin(root);
    // Warm stale slot at v1.
    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);

    // Advance origin/main to v2.
    writeFileSync(join(seed, "tracked.txt"), "v2-fresh\n");
    await git(seed, "add", "tracked.txt");
    await git(seed, "commit", "-qm", "v2");
    await git(seed, "push", "-q", "origin", "main");
    const v2Commit = (await git(seed, "rev-parse", "HEAD")).trim();

    // Simulate a crash immediately after `git worktree move` on an automatic stale-slot claim.
    const destPath = join(dataDir, "worktrees", "crash-dest");
    await git(repo, "fetch", "-q", "origin", "main");
    await assert.rejects(
      pool.claimForBranch({
        repoPath: repo,
        targetCommit: v2Commit,
        branch: "agent/s_crash_after_move",
        destPath,
        createBranchOnly: false,
        autoReplenish: false,
        onAfterMove: () => {
          throw new Error("simulated crash immediately after git worktree move");
        },
      }),
      /simulated crash immediately after git worktree move/,
    );

    // Even immediately after the move, destPath MUST already be attached to the branch at v2Commit.
    assert.equal((await git(destPath, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_crash_after_move");
    assert.equal((await git(destPath, "rev-parse", "HEAD")).trim(), v2Commit);
    assert.equal(readFileSync(join(destPath, "tracked.txt"), "utf8"), "v2-fresh\n");

    // Verify full createWorktree retry after simulated crash right after move on the real deterministic path.
    await pool.warmNow(repo, initialCommit);
    const origClaim = pool.claimForBranch.bind(pool);
    let crashedOnce = false;
    pool.claimForBranch = (params) => origClaim({
      ...params,
      onAfterMove: () => {
        params.onAfterMove?.();
        if (!crashedOnce) {
          crashedOnce = true;
          throw new Error("simulated crash after move");
        }
      },
    });
    await assert.rejects(
      createWorktree(repo, "s_retry_after_move", { dataDir, pool, poolAutoWarm: false }),
      /simulated crash after move/,
    );
    pool.claimForBranch = origClaim;
    const retried = await createWorktree(repo, "s_retry_after_move", { dataDir, pool, poolAutoWarm: false });
    assert.equal(retried.branch, "agent/s_retry_after_move");
    assert.equal((await git(retried.path, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_retry_after_move");
    assert.equal((await git(retried.path, "rev-parse", "HEAD")).trim(), v2Commit);
    assert.equal(readFileSync(join(retried.path, "tracked.txt"), "utf8"), "v2-fresh\n");
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool enforces maxTotalSlots across concurrent warmups of distinct repositories", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-globalcap-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, maxTotalSlots: 1, warmDebounceMs: 0 });
  try {
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    for (const r of [repoA, repoB]) {
      await execFile("git", ["init", "-q", "--initial-branch=main", r]);
      await git(r, "config", "user.email", "test@example.invalid");
      await git(r, "config", "user.name", "Wollipog Test");
      writeFileSync(join(r, "file.txt"), r + "\n");
      await git(r, "add", "file.txt");
      await git(r, "commit", "-qm", "init");
    }
    const commitA = (await git(repoA, "rev-parse", "HEAD")).trim();
    const commitB = (await git(repoB, "rev-parse", "HEAD")).trim();

    await Promise.all([pool.warmNow(repoA, commitA), pool.warmNow(repoB, commitB)]);
    assert.equal(pool.readyCount(), 1, "concurrent warmups must never exceed maxTotalSlots");
    assert.equal(pool.readyCount(repoA) + pool.readyCount(repoB), 1);
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool supports SHA-256 Git repositories for createRequestedWorktree branch reservation", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-sha256-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const repo = join(root, "repo256");
    await execFile("git", ["init", "-q", "--object-format=sha256", "--initial-branch=main", repo]);
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "user.name", "Wollipog Test");
    writeFileSync(join(repo, "a.txt"), "sha256\n");
    await git(repo, "add", "a.txt");
    await git(repo, "commit", "-qm", "init sha256");
    const commit256 = (await git(repo, "rev-parse", "HEAD")).trim();
    assert.equal(commit256.length, 64, "expected 64-character SHA-256 commit OID");

    await pool.warmNow(repo, commit256);
    assert.equal(pool.readyCount(repo), 1);

    const wt = await createRequestedWorktree(repo, "s_sha256", { baseRef: "HEAD", branch: "feat/sha256-branch" }, {
      dataDir,
      pool,
      poolAutoWarm: false,
    });
    assert.equal(wt.baseCommit, commit256);
    assert.equal(pool.readyCount(repo), 0, "SHA-256 requested worktree must consume the pooled slot");
    assert.equal((await git(wt.path, "rev-parse", "HEAD")).trim(), commit256);
    assert.equal((await git(wt.path, "symbolic-ref", "--short", "HEAD")).trim(), "feat/sha256-branch");

    // Existing branch must still be refused fail-closed on a warm SHA-256 repo.
    await pool.warmNow(repo, commit256);
    await assert.rejects(
      pool.claimForBranch({
        repoPath: repo,
        targetCommit: commit256,
        branch: "feat/sha256-branch",
        destPath: join(dataDir, "worktrees", "dup-sha256"),
        createBranchOnly: true,
        autoReplenish: false,
      }),
    );
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool refuses branches reserved by an in-progress rebase or --update-refs queue on both exact and stale slots", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-rebase-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);
    // Portable Node sequence editor (works on Linux, BSD/macOS, and Windows without sed -i dialect differences).
    const writeSequenceEditor = (name: string, matchSuffix: string): string => {
      const script = join(root, name);
      writeFileSync(
        script,
        `import { readFileSync, writeFileSync } from "node:fs";\n` +
        `const todo = process.argv[2];\n` +
        `const updated = readFileSync(todo, "utf8").replace(new RegExp("^pick (.* " + ${JSON.stringify(matchSuffix)} + ")$", "m"), "edit $1");\n` +
        `writeFileSync(todo, updated);\n`,
      );
      return `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    };

    // Create agent/s_rebasing in operatorWt with commit 1 (also tagged by branch agent/s_queued),
    // plus commit 2, merge agent/s_queued into main, and advance main so both tips are ancestors of main.
    await git(repo, "config", "rebase.abbreviateCommands", "false");
    const operatorWt = join(root, "operator-rebase");
    await git(repo, "worktree", "add", "-qb", "agent/s_rebasing", operatorWt, initialCommit);
    writeFileSync(join(operatorWt, "rebase-file.txt"), "one\n");
    await git(operatorWt, "add", "rebase-file.txt");
    await git(operatorWt, "commit", "-qm", "feature-first");
    await git(operatorWt, "branch", "agent/s_queued");
    const queuedTip = (await git(operatorWt, "rev-parse", "HEAD")).trim();
    writeFileSync(join(operatorWt, "rebase-file2.txt"), "two\n");
    await git(operatorWt, "add", "rebase-file2.txt");
    await git(operatorWt, "commit", "-qm", "feature-second");
    const branchTip = (await git(operatorWt, "rev-parse", "HEAD")).trim();
    await git(repo, "merge", "-q", "--ff-only", branchTip);
    await git(repo, "commit", "-qm", "next", "--allow-empty");
    const nextCommit = (await git(repo, "rev-parse", "HEAD")).trim();

    const supportsUpdateRefs = await execFile("git", ["rebase", "-h"], { encoding: "utf8" })
      .then((res) => res.stdout.includes("--update-refs") || res.stderr.includes("--update-refs"), (err) =>
        String((err as { stdout?: string; stderr?: string }).stdout ?? "").includes("--update-refs") ||
        String((err as { stdout?: string; stderr?: string }).stderr ?? "").includes("--update-refs"));

    // Pause an interactive rebase (with --update-refs when supported) at feature-second so both
    // agent/s_rebasing (rebase head-name) and agent/s_queued (update-refs queue) are reserved.
    const rebaseArgs = supportsUpdateRefs
      ? ["-C", operatorWt, "rebase", "-i", "--update-refs", initialCommit]
      : ["-C", operatorWt, "rebase", "-i", initialCommit];
    await execFile("git", rebaseArgs, {
      env: { ...process.env, GIT_SEQUENCE_EDITOR: writeSequenceEditor("edit-todo.mjs", "feature-second") },
      timeout: 30_000,
    });
    const opGitDir = (await git(operatorWt, "rev-parse", "--path-format=absolute", "--git-dir")).trim();
    assert.equal(existsSync(join(opGitDir, "rebase-merge", "head-name")), true, "rebase must be in progress");

    // 1. Exact slot at nextCommit for rebasing branch: MUST refuse, preserve branchTip, and leave rebase in progress.
    await pool.warmNow(repo, nextCommit);
    assert.equal(pool.readyCount(repo), 1);
    await assert.rejects(
      createWorktree(repo, "s_rebasing", { dataDir, pool, poolAutoWarm: false }),
      BRANCH_IN_USE_RE,
    );
    assert.equal((await git(repo, "rev-parse", "refs/heads/agent/s_rebasing")).trim(), branchTip);
    assert.equal(existsSync(join(opGitDir, "rebase-merge", "head-name")), true);

    // 2. Stale slot at initialCommit for rebasing branch: MUST also refuse and preserve branchTip.
    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);
    await assert.rejects(
      createWorktree(repo, "s_rebasing", { dataDir, pool, poolAutoWarm: false }),
      BRANCH_IN_USE_RE,
    );
    assert.equal((await git(repo, "rev-parse", "refs/heads/agent/s_rebasing")).trim(), branchTip);
    assert.equal(existsSync(join(opGitDir, "rebase-merge", "head-name")), true);

    if (supportsUpdateRefs) {
      assert.ok(
        readFileSync(join(opGitDir, "rebase-merge", "update-refs"), "utf8").split("\n").includes("refs/heads/agent/s_queued"),
        "agent/s_queued must be queued in rebase-merge/update-refs",
      );
      // 3. Exact slot at nextCommit for --update-refs queued branch: MUST refuse and preserve queuedTip.
      await pool.warmNow(repo, nextCommit);
      assert.equal(pool.readyCount(repo), 1);
      await assert.rejects(
        createWorktree(repo, "s_queued", { dataDir, pool, poolAutoWarm: false }),
        BRANCH_IN_USE_RE,
      );
      assert.equal((await git(repo, "rev-parse", "refs/heads/agent/s_queued")).trim(), queuedTip);

      // 4. Stale slot at initialCommit for --update-refs queued branch: MUST refuse and preserve queuedTip.
      await pool.warmNow(repo, initialCommit);
      assert.equal(pool.readyCount(repo), 1);
      await assert.rejects(
        createWorktree(repo, "s_queued", { dataDir, pool, poolAutoWarm: false }),
        BRANCH_IN_USE_RE,
      );
      assert.equal((await git(repo, "rev-parse", "refs/heads/agent/s_queued")).trim(), queuedTip);
    }
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool falls back cleanly to cold checkout when a requested commit introduces submodules", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-submodule-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);
    // Warm a clean slot at initialCommit (no submodules).
    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);

    // Create a newer commit in another branch/worktree that introduces a submodule gitlink + .gitmodules,
    // while leaving the primary checkout at initialCommit (no .gitmodules on disk).
    const srcWt = join(root, "submodule-src");
    await git(repo, "worktree", "add", "-qb", "feat/adds-submodule", srcWt, initialCommit);
    writeFileSync(join(srcWt, ".gitmodules"), '[submodule "vendor"]\n\tpath = vendor\n\turl = ../repo\n');
    await git(srcWt, "add", ".gitmodules");
    await git(srcWt, "update-index", "--add", "--cacheinfo", `160000,${initialCommit},vendor`);
    await git(srcWt, "commit", "-qm", "introduce submodule");
    const submoduleCommit = (await git(srcWt, "rev-parse", "HEAD")).trim();
    assert.equal(existsSync(join(repo, ".gitmodules")), false, "primary checkout still has no .gitmodules");

    let stampedPaths: string[] = [];
    const wt = await createRequestedWorktree(
      repo,
      "s_submodule_req",
      { baseRef: submoduleCommit, branch: "feat/req-with-submodule" },
      {
        dataDir,
        pool,
        poolAutoWarm: false,
        materializedWorktree: async (destPath, stampPath) => {
          stampedPaths.push(stampPath ?? destPath);
          await git(stampPath ?? destPath, "update-ref", "refs/worktree/wollipog-rollback/sub-proof", "HEAD");
        },
      },
    );
    assert.equal(wt.baseCommit, submoduleCommit);
    assert.equal((await git(wt.path, "rev-parse", "HEAD")).trim(), submoduleCommit);
    assert.equal((await git(wt.path, "symbolic-ref", "--short", "HEAD")).trim(), "feat/req-with-submodule");
    assert.equal(existsSync(join(wt.path, ".gitmodules")), true);
    assert.deepEqual(stampedPaths, [wt.path], "cold fallback must stamp directly at destination path");
  } finally {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorktreePool falls back to cold checkout and cleans up slot if post-checkout branch scan fails", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wtpool-premove-fail-"));
  const dataDir = join(root, "data");
  const pool = new WorktreePool({ dataDir, warmDebounceMs: 0 });
  try {
    const { repo, initialCommit } = await initRepoWithOrigin(root);
    writeFileSync(join(repo, "tracked.txt"), "v2\n");
    await git(repo, "add", "tracked.txt");
    await git(repo, "commit", "-qm", "v2");
    const v2Commit = (await git(repo, "rev-parse", "HEAD")).trim();

    await pool.warmNow(repo, initialCommit);
    assert.equal(pool.readyCount(repo), 1);

    const slotsMap = (pool as unknown as { readyByRepo: Map<string, Array<{ path: string }>> }).readyByRepo;
    const slotPath = [...slotsMap.values()][0]![0]!.path;

    // 1. Stale-slot scan failure: preflight and stale checkout succeed, scan throws -> returns null
    // so caller can fall back cleanly, and pool removes both slot directory and Git registration.
    let scannedAfterStaleCheckout = false;
    const scanInternals = pool as unknown as {
      findAttachedBranchWorktree: (r: string, b: string) => Promise<string | null>;
    };
    const origScan = scanInternals.findAttachedBranchWorktree.bind(pool);
    scanInternals.findAttachedBranchWorktree = async () => {
      assert.equal((await git(slotPath, "rev-parse", "HEAD")).trim(), v2Commit, "stale checkout must have run before scan");
      scannedAfterStaleCheckout = true;
      throw new Error("simulated post-checkout worktree scan failure");
    };

    const staleClaim = await pool.claimForBranch({
      repoPath: repo,
      targetCommit: v2Commit,
      branch: "agent/s_premove_fail",
      destPath: join(dataDir, "worktrees", "premove-dest"),
      createBranchOnly: false,
      autoReplenish: false,
    });
    assert.equal(staleClaim, null, "transient scan failure must return null so caller falls back to cold checkout");
    assert.equal(scannedAfterStaleCheckout, true);
    await pool.waitForIdle();

    assert.equal(existsSync(slotPath), false, "failed pre-move scan must remove slot directory");
    const listed = await git(repo, "worktree", "list", "--porcelain");
    assert.equal(listed.includes("worktree-pool"), false, "failed pre-move scan must remove Git worktree registration");

    // 2. Exact-slot scan failure via createWorktree: falls back cleanly to cold git worktree add.
    await pool.warmNow(repo, v2Commit);
    assert.equal(pool.readyCount(repo), 1);
    scanInternals.findAttachedBranchWorktree = async () => {
      throw new Error("simulated transient exact-slot scan timeout");
    };
    try {
      const wt = await createWorktree(repo, "s_scan_fallback", { dataDir, pool, poolAutoWarm: false });
      assert.equal(wt.created, true, "transient exact-slot scan failure must fall back to cold createWorktree");
      assert.equal((await git(wt.path, "symbolic-ref", "--short", "HEAD")).trim(), "agent/s_scan_fallback");
      assert.equal((await git(wt.path, "rev-parse", "HEAD")).trim(), v2Commit);
    } finally {
      scanInternals.findAttachedBranchWorktree = origScan;
    }
    await pool.shutdown();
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
