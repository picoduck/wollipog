import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { isolateFromAmbientIgnores } from "./git-test-repo.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import {
  captureRollbackSnapshot,
  createRequestedWorktree,
  reclaimRetainedWorktreeRef,
  releaseUnchangedBranch,
  stampWorktreeRollbackProof,
  WorktreeCleanupJournal,
  type RetainedWorktreeRefRecord,
  type WorktreeCleanupRecord,
} from "./worktree.js";
import { RefDeletionLockJournal } from "./worktree-ref-deletion.js";

function git(args: string[], cwd: string, allowFailure = false): ReturnType<typeof spawnSync> {
  const result = spawnSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Wollipog Test", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stdout}${result.stderr}`);
  }
  return result;
}

function gitOut(args: string[], cwd: string): string {
  return String(git(args, cwd).stdout ?? "").trim();
}

function adminDir(worktreePath: string): string {
  return realpathSync(resolve(worktreePath, readFileSync(join(worktreePath, ".git"), "utf8").trim().replace(/^gitdir:\s*/u, "")));
}

function heldLocks(...admins: string[]): string[] {
  return admins.flatMap((admin) =>
    readdirSync(admin)
      .filter((name) => name === "HEAD.lock" || name === "index.lock" || name.endsWith(".wollipog"))
      .map((name) => join(admin, name)),
  );
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await delay(25);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function createFixture(t: test.TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const other = join(root, "other");
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], root);
  git(["init", "--quiet", "--initial-branch=main", "."], repo);
  isolateFromAmbientIgnores(repo);
  writeFileSync(join(repo, "tracked.txt"), "base\n");
  git(["add", "tracked.txt"], repo);
  git(["commit", "--quiet", "-m", "base"], repo);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "--quiet", "-u", "origin", "main"], repo);
  git(["remote", "set-head", "origin", "main"], repo);
  const base = gitOut(["rev-parse", "HEAD"], repo);
  git(["worktree", "add", "--quiet", "--detach", other, base], repo);
  const commonGitDir = realpathSync(join(repo, ".git"));
  const otherAdmin = adminDir(other);
  return { root, origin, repo, other, base, commonGitDir, otherAdmin };
}

function retainedRecord(repo: string, commonGitDir: string, branch: string, expectedOid: string): RetainedWorktreeRefRecord {
  const ref = `refs/heads/${branch}`;
  const reflog = String(git(["reflog", "show", "--max-count=1", "--date=raw", "--format=%H%x00%gD%x00%gs", ref], repo).stdout ?? "");
  const reflogPath = join(commonGitDir, "logs", ...ref.split("/"));
  const stat = statSync(reflogPath);
  const fileIdentity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}:${stat.size}`;
  const identityToken = createHash("sha256").update(reflog).update("\0").update(fileIdentity).digest("hex");
  return {
    sessionId: "s_reclaim",
    repoPath: repo,
    context: { kind: "native" },
    branch,
    expectedOid,
    identityToken,
    identityProof: { stage: "capture", status: "proved", reason: "proof_recorded" },
    reasons: ["recorded_branch"],
    state: "pending",
    armedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

test("releaseUnchangedBranch blocks a concurrent git switch with held worktree locks and cleans up", async (t) => {
  const { repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-release-lock-race-");
  git(["branch", "fix/raced-rollback", base], repo);

  let raced: ReturnType<typeof spawnSync> | undefined;
  const released = await releaseUnchangedBranch(repo, "fix/raced-rollback", base, {
    beforeLockedDelete: async () => {
      assert.equal(heldLocks(commonGitDir, otherAdmin).length, 4, "locks held across scan-to-delete");
      raced = git(["switch", "--quiet", "fix/raced-rollback"], other, true);
    },
  });

  assert.equal(released, true);
  assert.notEqual(raced?.status, 0, "concurrent git switch fails on held HEAD.lock/index.lock");
  assert.match(String(raced?.stderr), /(?:HEAD|index)\.lock/u);
  assert.equal(gitOut(["for-each-ref", "refs/heads/fix/raced-rollback"], repo), "");
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base, "sibling worktree HEAD stays valid");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), [], "all lock files are released");
});

test("releaseUnchangedBranch restores the branch when a lock-bypassing HEAD write attaches concurrently", async (t) => {
  const { repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-release-restore-");
  git(["branch", "fix/bypassed-rollback", base], repo);

  const released = await releaseUnchangedBranch(repo, "fix/bypassed-rollback", base, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/fix/bypassed-rollback\n");
    },
  });

  assert.equal(released, false, "refuses deletion when a concurrent writer attached HEAD");
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/bypassed-rollback"], repo), base, "branch ref restored");
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base, "sibling worktree HEAD resolves cleanly");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), [], "all lock files are released");
});

test("releaseUnchangedBranch refuses while another worktree holds a lock or rebases/bisects or adds a worktree", async (t) => {
  const { root, repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-release-busy-");

  // 1. Existing external lock is respected and left untouched.
  git(["branch", "fix/external-lock", base], repo);
  writeFileSync(join(otherAdmin, "HEAD.lock"), "external-git-lock\n");
  assert.equal(await releaseUnchangedBranch(repo, "fix/external-lock", base), false);
  assert.equal(readFileSync(join(otherAdmin, "HEAD.lock"), "utf8"), "external-git-lock\n");
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/external-lock"], repo), base);
  rmSync(join(otherAdmin, "HEAD.lock"));
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);

  // 2. Branch under active rebase or bisect (detached HEAD in worktree list) is kept.
  git(["branch", "fix/rebasing", base], repo);
  mkdirSync(join(otherAdmin, "rebase-merge"));
  writeFileSync(join(otherAdmin, "rebase-merge", "head-name"), "refs/heads/fix/rebasing\n");
  assert.equal(await releaseUnchangedBranch(repo, "fix/rebasing", base), false);
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/rebasing"], repo), base);
  rmSync(join(otherAdmin, "rebase-merge"), { recursive: true });

  git(["branch", "fix/bisecting", base], repo);
  writeFileSync(join(otherAdmin, "BISECT_START"), "fix/bisecting\n");
  assert.equal(await releaseUnchangedBranch(repo, "fix/bisecting", base), false);
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/bisecting"], repo), base);
  rmSync(join(otherAdmin, "BISECT_START"));

  // 3. New worktree appearing mid-operation: an unrelated detached worktree is locked and allowed,
  // while a new worktree checking out the target branch is detected and keeps the branch.
  git(["branch", "fix/new-detached", base], repo);
  const thirdDetached = join(root, "third-detached");
  assert.equal(await releaseUnchangedBranch(repo, "fix/new-detached", base, {
    beforeLockedDelete: async () => {
      git(["worktree", "add", "--quiet", "--detach", thirdDetached, base], repo);
    },
  }), true);
  assert.equal(gitOut(["for-each-ref", "refs/heads/fix/new-detached"], repo), "");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin, adminDir(thirdDetached)), []);

  git(["branch", "fix/new-checked-out", base], repo);
  const thirdCheckedOut = join(root, "third-checked-out");
  assert.equal(await releaseUnchangedBranch(repo, "fix/new-checked-out", base, {
    beforeLockedDelete: async () => {
      git(["worktree", "add", "--quiet", thirdCheckedOut, "fix/new-checked-out"], repo);
    },
  }), false);
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/new-checked-out"], repo), base);
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], thirdCheckedOut), base);
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin, adminDir(thirdDetached), adminDir(thirdCheckedOut)), []);
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base);
});

test("releaseUnchangedBranch stops before deleting when its RefDeletionLockJournal drains at shutdown", async (t) => {
  const { root, repo, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-release-drain-");
  const journalDir = join(root, "journal");
  const journal = new RefDeletionLockJournal(journalDir, "runner-a");
  git(["branch", "fix/drain-rollback", base], repo);

  let reached = false;
  let resume!: () => void;
  const paused = new Promise<void>((r) => { resume = r; });
  const running = releaseUnchangedBranch(repo, "fix/drain-rollback", base, {
    refDeletionLocks: journal,
    beforeLockedDelete: async () => {
      reached = true;
      await paused;
    },
  });

  await until(() => reached, "releaseUnchangedBranch to pause inside locked scope");
  assert.equal(heldLocks(commonGitDir, otherAdmin).length, 4);
  assert.equal(readdirSync(journalDir).length, 1);

  setTimeout(resume, 30);
  assert.equal(await journal.drain(5_000), true);
  assert.equal(await running, false, "cancelled before update-ref -d");
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/drain-rollback"], repo), base, "branch preserved");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), [], "all locks released on drain");
  assert.deepEqual(readdirSync(journalDir), [], "journal cleaned up");
});

test("paused smudge-filter checkout keeps rollback branch alive across cold and pooled SessionManager rollbacks", async (t) => {
  const { root, repo, other, base, otherAdmin, commonGitDir } = createFixture(t, "wollipog-smudge-rollback-");
  const started = join(root, "smudge-started");
  const go = join(root, "smudge-go");
  writeFileSync(join(repo, ".gitattributes"), "*.slow filter=slow\n");
  writeFileSync(join(repo, "payload.slow"), "payload\n");
  git(["add", ".gitattributes", "payload.slow"], repo);
  git(["commit", "--quiet", "-m", "add smudge file"], repo);
  const head = gitOut(["rev-parse", "HEAD"], repo);
  git(["push", "--quiet", "origin", "main"], repo);

  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  store.create({
    sessionId: "s_rollback", agentId: "codex", workspaceId: "repo", repoPath: repo,
    worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
    context: { kind: "native" }, agentSessionId: null, status: "idle", title: "rollback",
    config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
    seq: 0, createdAt: 1, updatedAt: 1,
  });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-rollback", undefined, undefined as never, dataDir);
  t.after(() => manager.shutdownAll());
  const internals = manager as unknown as {
    worktreePool: import("./worktree-pool.js").WorktreePool;
    cleanupJournal: WorktreeCleanupJournal;
    reapCreationRollback(record: WorktreeCleanupRecord): Promise<void>;
  };

  for (const mode of ["cold", "pooled"] as const) {
    const branch = `fix/smudge-${mode}`;
    const proof = `proof-${mode}`;
    if (mode === "pooled") {
      await internals.worktreePool.warmNow(repo, head);
    }
    const created = await createRequestedWorktree(
      repo,
      "s_rollback",
      { baseRef: "HEAD", branch },
      {
        dataDir,
        ...(mode === "pooled" ? { pool: internals.worktreePool, poolAutoWarm: false } : {}),
        materializedWorktree: async (path, stampPath) => {
          await stampWorktreeRollbackProof(stampPath ?? path, proof);
        },
      },
    );
    const snapshot = await captureRollbackSnapshot(created.path);
    assert.ok(snapshot, `${mode} rollback snapshot captured`);

    const record: WorktreeCleanupRecord = {
      sessionId: "s_rollback",
      worktreeId: `wt-${mode}`,
      cleanupId: `cleanup-${mode}`,
      repoPath: repo,
      worktreePath: created.path,
      context: { kind: "native" },
      branch,
      source: "created",
      trigger: "creation_rollback",
      removalMode: "force",
      auxiliaryWorktreeRollback: true,
      rollbackProof: proof,
      rollbackSnapshot: snapshot,
      rollbackBranchBase: head,
      createdAt: Date.now(),
    };
    internals.cleanupJournal.add(record);

    // Detach the sibling worktree at `base` (before `payload.slow`), then run a smudge-paused
    // `git switch` onto `branch` (at `head`) after releasing the rollback's own worktree registration.
    // To simulate a checkout racing `releaseUnchangedBranch` immediately after worktree removal,
    // remove only the rollback worktree first (matching endRollbackUnremoved / post-release state)
    // on `pooled`, and test `removeRecordedWorktree` with an already-locked sibling worktree on `cold`.
    git(["switch", "--quiet", "--detach", base], other);
    rmSync(started, { force: true });
    rmSync(go, { force: true });

    if (mode === "pooled") {
      // Pooled rollback path: `endRollbackUnremoved` calls `releaseUnchangedBranch` after the slot
      // was discarded (worktree path absent) while the branch still exists at `head`.
      git(["worktree", "remove", "--force", created.path], repo);
    }
    const smudgeCmd = `sh -c 'touch "${started}"; while [ ! -e "${go}" ]; do sleep 0.05; done; cat'`;
    const checkout = mode === "pooled"
      ? spawn("git", ["-c", `filter.slow.smudge=${smudgeCmd}`, "switch", "-q", branch], { cwd: other, stdio: "ignore" })
      : spawn("git", ["-c", `filter.slow.smudge=${smudgeCmd}`, "switch", "-q", "--detach", head], { cwd: other, stdio: "ignore" });
    const exited = new Promise<number | null>((r) => checkout.once("exit", r));
    try {
      await until(() => existsSync(started), `${mode} smudge filter to hold index.lock`);
      assert.equal(existsSync(join(otherAdmin, "index.lock")), true);
      assert.equal(existsSync(join(otherAdmin, "HEAD.lock")), false);

      await internals.reapCreationRollback(record);
    } finally {
      writeFileSync(go, "");
    }
    assert.equal(await exited, 0, `${mode} checkout completes cleanly`);
    if (mode === "pooled") {
      assert.equal(readFileSync(join(otherAdmin, "HEAD"), "utf8"), `ref: refs/heads/${branch}\n`);
    }
    assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), head, `${mode} sibling HEAD remains valid`);
    assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), head, `${mode} branch survives busy-lock rollback`);
    assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
    git(["switch", "--quiet", "--detach", base], other);
  }
});

test("reclaimRetainedWorktreeRef blocks concurrent git switch, restores on lock bypass, retries on busy lock/drain, and respects rebase", async (t) => {
  const { root, repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-reclaim-lock-");
  const publish = (branch: string) => {
    git(["branch", branch, base], repo);
    git(["push", "--quiet", "-u", "origin", branch], repo);
  };

  // 1. Concurrent git switch inside locked window fails on held lock; reclaim succeeds cleanly.
  publish("fix/reclaim-raced");
  let raced: ReturnType<typeof spawnSync> | undefined;
  const deleted = await reclaimRetainedWorktreeRef(retainedRecord(repo, commonGitDir, "fix/reclaim-raced", base), {
    beforeLockedDelete: async () => {
      assert.equal(heldLocks(commonGitDir, otherAdmin).length, 4);
      raced = git(["switch", "--quiet", "fix/reclaim-raced"], other, true);
    },
  });
  assert.deepEqual(deleted, {
    state: "completed",
    reason: "deleted",
    identityProof: { stage: "reclaim", status: "proved", reason: "proof_recorded" },
  });
  assert.notEqual(raced?.status, 0);
  assert.match(String(raced?.stderr), /(?:HEAD|index)\.lock/u);
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base);
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);

  // 2. Lock-bypassing HEAD write restores the branch and returns pending/checked_out.
  publish("fix/reclaim-bypass");
  const bypassRecord = retainedRecord(repo, commonGitDir, "fix/reclaim-bypass", base);
  const bypassed = await reclaimRetainedWorktreeRef(bypassRecord, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/fix/reclaim-bypass\n");
    },
  });
  assert.deepEqual(bypassed, { state: "pending", reason: "checked_out" });
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/reclaim-bypass"], repo), base, "restored branch");
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base, "sibling worktree HEAD valid");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
  git(["switch", "--quiet", "--detach", base], other);

  // 3. Held external lock returns retryable pending/git_unavailable and leaves external lock intact.
  publish("fix/reclaim-busy");
  const busyRecord = retainedRecord(repo, commonGitDir, "fix/reclaim-busy", base);
  writeFileSync(join(otherAdmin, "index.lock"), "busy-index\n");
  assert.deepEqual(await reclaimRetainedWorktreeRef(busyRecord), { state: "pending", reason: "git_unavailable" });
  assert.equal(readFileSync(join(otherAdmin, "index.lock"), "utf8"), "busy-index\n");
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/reclaim-busy"], repo), base);
  rmSync(join(otherAdmin, "index.lock"));
  assert.deepEqual(await reclaimRetainedWorktreeRef(busyRecord), {
    state: "completed",
    reason: "deleted",
    identityProof: { stage: "reclaim", status: "proved", reason: "proof_recorded" },
  });

  // 4. Branch being rebased in another worktree stays pending/checked_out.
  publish("fix/reclaim-rebase");
  const rebaseRecord = retainedRecord(repo, commonGitDir, "fix/reclaim-rebase", base);
  mkdirSync(join(otherAdmin, "rebase-merge"));
  writeFileSync(join(otherAdmin, "rebase-merge", "head-name"), "refs/heads/fix/reclaim-rebase\n");
  assert.deepEqual(await reclaimRetainedWorktreeRef(rebaseRecord), { state: "pending", reason: "checked_out" });
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/reclaim-rebase"], repo), base);
  rmSync(join(otherAdmin, "rebase-merge"), { recursive: true });

  // 5. Journal drain cancels paused reclaim before update-ref -d and leaves zero locks.
  publish("fix/reclaim-drain");
  const drainRecord = retainedRecord(repo, commonGitDir, "fix/reclaim-drain", base);
  const journalDir = join(root, "reclaim-journal");
  const journal = new RefDeletionLockJournal(journalDir, "runner-reclaim");
  let reached = false;
  let resume!: () => void;
  const paused = new Promise<void>((r) => { resume = r; });
  const running = reclaimRetainedWorktreeRef(drainRecord, {
    refDeletionLocks: journal,
    beforeLockedDelete: async () => {
      reached = true;
      await paused;
    },
  });
  await until(() => reached, "reclaimRetainedWorktreeRef to pause inside locked scope");
  assert.equal(heldLocks(commonGitDir, otherAdmin).length, 4);
  setTimeout(resume, 30);
  assert.equal(await journal.drain(5_000), true);
  assert.deepEqual(await running, { state: "pending", reason: "git_unavailable" });
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/reclaim-drain"], repo), base);
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
  assert.deepEqual(readdirSync(journalDir), []);
});

test("SessionManager wires refDeletionLocks into retained-ref reclamation so shutdown blocks new deletes", async (t) => {
  const { root, repo, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-sm-retained-shutdown-");
  git(["branch", "fix/sm-retained-shutdown", base], repo);
  git(["push", "--quiet", "-u", "origin", "fix/sm-retained-shutdown"], repo);
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  const manager = new SessionManager(() => {}, () => {}, store, "runner-sm-retained", undefined, undefined as never, dataDir);
  const internals = manager as unknown as {
    reclaimRetainedRef(record: RetainedWorktreeRefRecord): ReturnType<typeof reclaimRetainedWorktreeRef>;
  };
  const record = retainedRecord(repo, commonGitDir, "fix/sm-retained-shutdown", base);

  // Closing the runner's RefDeletionLockJournal via shutdownAll prevents retained-ref deletion.
  manager.shutdownAll();
  assert.deepEqual(await internals.reclaimRetainedRef(record), { state: "pending", reason: "git_unavailable" });
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/sm-retained-shutdown"], repo), base);
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
});

test("concurrent retained-ref reclaims on the same repository serialize cleanly through RefDeletionLockJournal", async (t) => {
  const { root, repo, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-reclaim-serialize-");
  for (const branch of ["fix/concurrent-a", "fix/concurrent-b"]) {
    git(["branch", branch, base], repo);
    git(["push", "--quiet", "-u", "origin", branch], repo);
  }
  const journal = new RefDeletionLockJournal(join(root, "journal"), "runner-serialize");
  const recA = retainedRecord(repo, commonGitDir, "fix/concurrent-a", base);
  const recB = retainedRecord(repo, commonGitDir, "fix/concurrent-b", base);

  let releaseFirst!: () => void;
  let firstHoldingLocks = false;
  const firstHold = new Promise<void>((r) => { releaseFirst = r; });

  const first = reclaimRetainedWorktreeRef(recA, {
    refDeletionLocks: journal,
    beforeLockedDelete: async () => {
      firstHoldingLocks = true;
      await firstHold;
    },
  });
  await until(() => firstHoldingLocks, "first reclaim to hold worktree locks");

  const second = reclaimRetainedWorktreeRef(recB, { refDeletionLocks: journal });
  setTimeout(releaseFirst, 30);

  const [resA, resB] = await Promise.all([first, second]);
  assert.equal(resA.state, "completed");
  assert.equal(resA.reason, "deleted");
  assert.equal(resB.state, "completed");
  assert.equal(resB.reason, "deleted");
  assert.equal(gitOut(["for-each-ref", "refs/heads/fix/concurrent-a", "refs/heads/fix/concurrent-b"], repo), "");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
});
