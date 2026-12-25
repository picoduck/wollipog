import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
  releaseUnchangedBranchDetailed,
  retryPendingBranchRestore,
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
    assert.equal(record.rollbackBranchReleasePending, true, `${mode} rollback retains pending branch release while locked`);
    assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);

    // Once the sibling checkout finishes and releases index.lock, replaying the rollback converges:
    // - cold (sibling detached at head, not on branch): branch is released cleanly;
    // - pooled (sibling checked out branch): branch is kept and sibling HEAD remains valid.
    await internals.reapCreationRollback(record);
    assert.equal(internals.cleanupJournal.list().length, 0, `${mode} cleanup journal converges on retry`);
    if (mode === "pooled") {
      assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), head, "pooled branch kept because sibling checked it out");
      assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), head, "pooled sibling HEAD stays valid after retry");
    } else {
      assert.equal(gitOut(["for-each-ref", `refs/heads/${branch}`], repo), "", "cold branch reclaimed once lock clears");
    }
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

  // 2. Lock-bypassing HEAD write restores the branch, updates identityToken, and allows clean
  // retry after sibling detaches (while an external same-OID recreation still rotates & retains).
  publish("fix/reclaim-bypass");
  const bypassRecord = retainedRecord(repo, commonGitDir, "fix/reclaim-bypass", base);
  const bypassed = await reclaimRetainedWorktreeRef(bypassRecord, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/fix/reclaim-bypass\n");
    },
  });
  assert.equal(bypassed.state, "pending");
  assert.equal(bypassed.reason, "checked_out");
  assert.ok(bypassed.restoredIdentityToken, "runner captures its own restored reflog generation");
  assert.notEqual(bypassed.restoredIdentityToken, bypassRecord.identityToken);
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/reclaim-bypass"], repo), base, "restored branch");
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base, "sibling worktree HEAD valid");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
  git(["switch", "--quiet", "--detach", base], other);

  // Applying the runner's restoredIdentityToken lets the same durable record reclaim cleanly.
  const updatedBypassRecord: RetainedWorktreeRefRecord = {
    ...bypassRecord,
    identityToken: bypassed.restoredIdentityToken,
  };
  assert.deepEqual(await reclaimRetainedWorktreeRef(updatedBypassRecord), {
    state: "completed",
    reason: "deleted",
    identityProof: { stage: "reclaim", status: "proved", reason: "proof_recorded" },
  });
  assert.equal(gitOut(["for-each-ref", "refs/heads/fix/reclaim-bypass"], repo), "");

  // An external delete + same-OID recreate AFTER the runner's own restoration still rotates and stays retained.
  publish("fix/reclaim-bypass-external-recreate");
  const recreateRecord = retainedRecord(repo, commonGitDir, "fix/reclaim-bypass-external-recreate", base);
  const recreateBypassed = await reclaimRetainedWorktreeRef(recreateRecord, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/fix/reclaim-bypass-external-recreate\n");
    },
  });
  assert.equal(recreateBypassed.state, "pending");
  assert.ok(recreateBypassed.restoredIdentityToken);
  git(["switch", "--quiet", "--detach", base], other);
  git(["update-ref", "-d", "refs/heads/fix/reclaim-bypass-external-recreate", base], repo);
  git(["branch", "fix/reclaim-bypass-external-recreate", base], repo);
  assert.deepEqual(await reclaimRetainedWorktreeRef({
    ...recreateRecord,
    identityToken: recreateBypassed.restoredIdentityToken,
  }), {
    state: "retained",
    reason: "ref_changed_or_recreated",
    identityProof: { stage: "reclaim", status: "changed", reason: "identity_rotated" },
  });
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/reclaim-bypass-external-recreate"], repo), base);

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

/** Start a real Git `update-ref --stdin` transaction that prepares a create of `ref` (holding its
 * ref lock on the absent ref) and waits until the caller aborts or commits it. */
async function holdPreparedRefTransaction(t: test.TestContext, repo: string, ref: string, oid: string): Promise<{
  abort: () => Promise<void>;
  commit: () => Promise<void>;
}> {
  const child = spawn("git", ["-C", repo, "update-ref", "--stdin"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let closed = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { out += chunk; });
  const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit));
  t.after(async () => {
    if (closed) return;
    closed = true;
    try { child.stdin.write("abort\n"); child.stdin.end(); } catch { child.kill("SIGKILL"); }
    await exited;
  });
  child.stdin.write(`start\ncreate ${ref} ${oid}\nprepare\n`);
  await until(() => out.includes("prepare: ok"), `git update-ref transaction to prepare ${ref}`);
  return {
    abort: async () => {
      if (closed) return;
      closed = true;
      child.stdin.write("abort\n");
      child.stdin.end();
      await exited;
    },
    commit: async () => {
      if (closed) return;
      closed = true;
      child.stdin.write("commit\n");
      child.stdin.end();
      await exited;
    },
  };
}

test("transient ref-lock failure during post-delete restore retries cleanly without overwriting a third writer", async (t) => {
  const { root, repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-restore-retry-");
  const thirdCommit = gitOut(["commit-tree", `${base}^{tree}`, "-p", base, "-m", "third writer"], repo);

  // Part A: releaseUnchangedBranchDetailed + retryPendingBranchRestore + SessionManager auto-retry.
  git(["branch", "fix/rollback-restore-retry", base], repo);
  let holdRollback: { abort: () => Promise<void>; commit: () => Promise<void> } | undefined;
  const rollbackResult = await releaseUnchangedBranchDetailed(repo, "fix/rollback-restore-retry", base, {
    restoreLockTimeoutMs: 0,
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/fix/rollback-restore-retry\n");
    },
    beforeRestore: async () => {
      holdRollback = await holdPreparedRefTransaction(t, repo, "refs/heads/fix/rollback-restore-retry", thirdCommit);
    },
  });
  assert.deepEqual(rollbackResult, { state: "restore_pending" });
  assert.equal(git(["rev-parse", "--verify", "HEAD"], other, true).status !== 0, true, "HEAD unborn while ref lock held");
  // While still locked, retry keeps returning failed without overwriting.
  assert.equal(await retryPendingBranchRestore(repo, "fix/rollback-restore-retry", base, { restoreLockTimeoutMs: 0 }), "failed");
  // Once the contending transaction aborts without creating the ref, retry repairs HEAD cleanly.
  await holdRollback!.abort();
  assert.equal(await retryPendingBranchRestore(repo, "fix/rollback-restore-retry", base), "restored");
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base, "sibling HEAD resolves after lock clears");
  git(["switch", "--quiet", "--detach", base], other);

  // Part A2: third writer creates the ref while restore is pending -> never overwritten.
  git(["branch", "fix/rollback-third-writer", base], repo);
  let holdThird: { abort: () => Promise<void>; commit: () => Promise<void> } | undefined;
  const thirdRollback = await releaseUnchangedBranchDetailed(repo, "fix/rollback-third-writer", base, {
    restoreLockTimeoutMs: 0,
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/fix/rollback-third-writer\n");
    },
    beforeRestore: async () => {
      holdThird = await holdPreparedRefTransaction(t, repo, "refs/heads/fix/rollback-third-writer", thirdCommit);
    },
  });
  assert.deepEqual(thirdRollback, { state: "restore_pending" });
  await holdThird!.commit();
  assert.equal(await retryPendingBranchRestore(repo, "fix/rollback-third-writer", base), "exists");
  assert.equal(gitOut(["rev-parse", "refs/heads/fix/rollback-third-writer"], repo), thirdCommit, "third writer preserved");
  git(["switch", "--quiet", "--detach", base], other);

  // Part B: reclaimRetainedWorktreeRef + durable SessionManager record retries restore, then reclaims after detach.
  git(["branch", "fix/reclaim-restore-retry", base], repo);
  git(["push", "--quiet", "-u", "origin", "fix/reclaim-restore-retry"], repo);
  const record = retainedRecord(repo, commonGitDir, "fix/reclaim-restore-retry", base);
  let holdReclaim: { abort: () => Promise<void>; commit: () => Promise<void> } | undefined;
  const firstReclaim = await reclaimRetainedWorktreeRef(record, {
    restoreLockTimeoutMs: 0,
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/fix/reclaim-restore-retry\n");
    },
    beforeRestore: async () => {
      holdReclaim = await holdPreparedRefTransaction(t, repo, "refs/heads/fix/reclaim-restore-retry", thirdCommit);
    },
  });
  assert.equal(firstReclaim.state, "pending");
  assert.equal(firstReclaim.reason, "git_unavailable");
  assert.equal(firstReclaim.restorePending, true);
  assert.ok(firstReclaim.restoreNonce);
  await holdReclaim!.abort();

  // Persist the restorePending row in SessionManager's journal and verify automatic recovery.
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  const journal = new WorktreeCleanupJournal(dataDir);
  journal.addRetainedRef({ ...record, pendingReason: "git_unavailable", restorePending: true, restoreNonce: firstReclaim.restoreNonce });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-restore-retry", undefined, undefined as never, dataDir);
  t.after(() => manager.shutdownAll());
  const internals = manager as unknown as {
    cleanupJournal: WorktreeCleanupJournal;
    reapRetainedRef(rec: RetainedWorktreeRefRecord): Promise<void>;
  };
  await internals.reapRetainedRef(internals.cleanupJournal.listRetainedRefs()[0]!);
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base, "SessionManager retry repaired sibling HEAD");
  const repairedRow = internals.cleanupJournal.listRetainedRefs()[0]!;
  assert.equal(repairedRow.pendingReason, "checked_out");
  assert.equal(repairedRow.restorePending, undefined);
  assert.ok(repairedRow.identityToken && repairedRow.identityToken !== record.identityToken);

  // Once sibling detaches without commits, the same durable SessionManager row reclaims and deletes the branch.
  git(["switch", "--quiet", "--detach", base], other);
  await internals.reapRetainedRef(repairedRow);
  assert.equal(internals.cleanupJournal.listRetainedRefs().length, 0);
  assert.equal(gitOut(["for-each-ref", "refs/heads/fix/reclaim-restore-retry"], repo), "");
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
});

async function poolWarmCleanupFixture(t: test.TestContext, overlapRefresh: boolean, symlinkRepo = false): Promise<void> {
  const { root, repo: physicalRepo, other, base, otherAdmin, commonGitDir } = createFixture(t, "wollipog-pool-warm-retry-");
  const repo = symlinkRepo ? join(root, "repo-alias") : physicalRepo;
  if (symlinkRepo) symlinkSync(physicalRepo, repo, process.platform === "win32" ? "junction" : "dir");
  const started = join(root, "warm-smudge-started");
  const go = join(root, "warm-smudge-go");
  writeFileSync(join(repo, ".gitattributes"), "*.slow filter=slow\n");
  writeFileSync(join(repo, "payload.slow"), "payload\n");
  git(["add", ".gitattributes", "payload.slow"], repo);
  git(["commit", "--quiet", "-m", "add smudge file for pool warmup"], repo);
  const head = gitOut(["rev-parse", "HEAD"], repo);
  git(["push", "--quiet", "origin", "main"], repo);

  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  store.create({
    sessionId: "s_warm_retry", agentId: "codex", workspaceId: "repo", repoPath: repo,
    worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
    context: { kind: "native" }, agentSessionId: null, status: "idle", title: "warm retry",
    config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
    seq: 0, createdAt: 1, updatedAt: 1,
  });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-warm-retry", undefined, undefined as never, dataDir);
  t.after(() => manager.shutdownAll());
  const internals = manager as unknown as {
    worktreePool: import("./worktree-pool.js").WorktreePool;
    cleanupJournal: WorktreeCleanupJournal;
    reapCreationRollback(record: WorktreeCleanupRecord): Promise<void>;
    reapRetainedRef(record: RetainedWorktreeRefRecord): Promise<void>;
  };

  let automaticAttempts = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let refreshStarted!: () => void;
  const refreshReady = new Promise<void>((resolve) => { refreshStarted = resolve; });
  if (overlapRefresh) {
    const wakes = manager as unknown as { resumeRefCleanupAfterCheckout(key: string): Promise<void> };
    if (wakes.resumeRefCleanupAfterCheckout) {
      const wake = wakes.resumeRefCleanupAfterCheckout.bind(wakes);
      // Force the warm checkout's idle notification to encounter the refresh too.
      wakes.resumeRefCleanupAfterCheckout = async (key) => { await refreshReady; await wake(key); };
    }
    const journal = (manager as unknown as { refDeletionLocks: RefDeletionLockJournal }).refDeletionLocks;
    const pool = internals.worktreePool as unknown as {
      checkoutGit(key: string, cwd: string, args: string[], timeout?: number, signal?: AbortSignal): Promise<string>;
      onWarmSettled(repo: string): void;
    };
    const checkout = pool.checkoutGit.bind(pool);
    const runStep = journal.runGitStep.bind(journal);
    let startingRefresh = false;
    journal.runGitStep = (key, operation, signal) => {
      const hold = startingRefresh;
      return runStep(key, async () => {
        if (hold) { refreshStarted(); await refreshGate; }
        return operation();
      }, signal);
    };
    pool.checkoutGit = (key, cwd, args, timeout, signal) => {
      startingRefresh = args[0] === "update-index";
      try { return checkout(key, cwd, args, timeout, signal); }
      finally { startingRefresh = false; }
    };
    const retry = manager as unknown as {
      releaseRollbackBranch: typeof releaseUnchangedBranchDetailed;
      reclaimRetainedRef: typeof reclaimRetainedWorktreeRef;
    };
    const rollback = retry.releaseRollbackBranch.bind(retry);
    const retained = retry.reclaimRetainedRef.bind(retry);
    retry.releaseRollbackBranch = async (...args) => {
      const result = await rollback(...args);
      if (result.state === "busy") automaticAttempts++;
      return result;
    };
    retry.reclaimRetainedRef = async (...args) => {
      const result = await retained(...args);
      if (result.state === "pending") automaticAttempts++;
      return result;
    };
    const settled = pool.onWarmSettled.bind(pool);
    pool.onWarmSettled = (path) => { void refreshReady.then(() => settled(path)); };
    t.after(releaseRefresh);
  }

  // Create a rollback worktree + branch and an unrelated armed retained ref BEFORE enabling the smudge filter.
  const rollbackBranch = "fix/rollback-during-warm";
  const created = await createRequestedWorktree(
    repo,
    "s_warm_retry",
    { baseRef: "HEAD", branch: rollbackBranch },
    {
      dataDir,
      materializedWorktree: async (path, stampPath) => {
        await stampWorktreeRollbackProof(stampPath ?? path, "proof-warm-retry");
      },
    },
  );
  const snapshot = await captureRollbackSnapshot(created.path);
  assert.ok(snapshot);
  const rollbackRecord: WorktreeCleanupRecord = {
    sessionId: "s_warm_retry",
    worktreeId: "wt-warm-retry",
    cleanupId: "cleanup-warm-retry",
    repoPath: repo,
    worktreePath: created.path,
    context: { kind: "native" },
    branch: rollbackBranch,
    source: "created",
    trigger: "creation_rollback",
    removalMode: "force",
    auxiliaryWorktreeRollback: true,
    rollbackProof: "proof-warm-retry",
    rollbackSnapshot: snapshot,
    rollbackBranchBase: head,
    createdAt: Date.now(),
  };
  internals.cleanupJournal.add(rollbackRecord);

  const retainedBranch = "fix/retained-during-warm";
  git(["branch", retainedBranch, head], repo);
  git(["push", "--quiet", "-u", "origin", retainedBranch], repo);
  const retainedRow = internals.cleanupJournal.addRetainedRef(retainedRecord(repo, commonGitDir, retainedBranch, head));

  // Enable smudge filter on repo so WorktreePool.warmNow pauses mid-checkout holding the detached slot's index.lock.
  git(["config", "filter.slow.smudge",
    `sh -c 'touch "${started}"; while [ ! -e "${go}" ]; do sleep 0.05; done; cat'`], repo);
  const warmPromise = internals.worktreePool.warmNow(repo, head);
  try {
    await until(() => existsSync(started), "detached pool warmup to hold index.lock");
    await internals.reapCreationRollback(rollbackRecord);
    await internals.reapRetainedRef(retainedRow);

    assert.equal(rollbackRecord.rollbackBranchReleasePending, true, "rollback records pending branch release instead of stranding it");
    assert.equal(gitOut(["rev-parse", `refs/heads/${rollbackBranch}`], repo), head);
    assert.equal(internals.cleanupJournal.listRetainedRefs()[0]?.pendingReason, "git_unavailable");
    assert.equal(gitOut(["rev-parse", `refs/heads/${retainedBranch}`], repo), head);
  } finally {
    writeFileSync(go, "");
  }

  await warmPromise;
  if (overlapRefresh) {
    await refreshReady;
    // Wait for both automatic attempts to settle while the refresh remains registered.
    await until(() => automaticAttempts >= 4, "automatic retries during refresh");
    assert.equal(internals.cleanupJournal.list().length, 1);
    assert.equal(internals.cleanupJournal.listRetainedRefs().length, 1);
    assert.equal(gitOut(["for-each-ref", "--format=%(refname)", `refs/heads/${rollbackBranch}`, `refs/heads/${retainedBranch}`], repo).split("\n").length, 2);
    console.log("refresh held: rollback pending=%s retained pending=%s branches=%s",
      internals.cleanupJournal.list().length, internals.cleanupJournal.listRetainedRefs().length,
      gitOut(["for-each-ref", "--format=%(refname)", `refs/heads/${rollbackBranch}`, `refs/heads/${retainedBranch}`], repo).split("\n").length);
    releaseRefresh();
  }
  // Once the detached warmup settles, SessionManager retries automatically with zero operator intervention.
  await until(
    () =>
      internals.cleanupJournal.list().length === 0 &&
      internals.cleanupJournal.listRetainedRefs().length === 0 &&
      gitOut(["for-each-ref", `refs/heads/${rollbackBranch}`, `refs/heads/${retainedBranch}`], repo) === "",
    "rollback and retained branches to be reclaimed automatically after pool warmup completes",
  );
  if (overlapRefresh) console.log("refresh released: rollback pending=0 retained pending=0 branches=0");
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base);
  assert.deepEqual(heldLocks(commonGitDir, otherAdmin), []);
}

test("in-flight detached WorktreePool warmup holding index.lock retries rollback and retained-ref reclamation automatically",
  (t) => poolWarmCleanupFixture(t, false));
test("pool index refresh completion resumes rollback and retained-ref cleanup",
  (t) => poolWarmCleanupFixture(t, true));
test("pool index refresh completion resumes cleanup through a symlinked repository path",
  (t) => poolWarmCleanupFixture(t, true, true));

test("crash between ref deletion and restore recovers locks and repairs sibling HEAD on restart (CR-2.1)", async (t) => {
  const { root, repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-crash-restore-");
  const runnerSrc = realpathSync(join(import.meta.dirname, "session-manager.ts"));

  for (const kind of ["rollback", "retained"] as const) {
    const branch = `fix/crash-${kind}`;
    const dataDir = join(root, `data-${kind}`);
    git(["branch", branch, base], repo);
    if (kind === "retained") {
      git(["push", "--quiet", "-u", "origin", branch], repo);
    }
    git(["switch", "--quiet", "--detach", base], other);

    let scriptSource: string;
    if (kind === "rollback") {
      const store = new SessionStore(join(dataDir, "sessions"));
      store.create({
        sessionId: "s_crash_rb", agentId: "codex", workspaceId: "repo", repoPath: repo,
        worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
        context: { kind: "native" }, agentSessionId: null, status: "idle", title: "crash rollback",
        config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
        seq: 0, createdAt: 1, updatedAt: 1,
      });
      new WorktreeCleanupJournal(dataDir).add({
        sessionId: "s_crash_rb",
        worktreeId: "wt-crash",
        cleanupId: "cleanup-crash",
        repoPath: repo,
        worktreePath: join(root, "already-removed-worktree"),
        context: { kind: "native" },
        branch,
        source: "created",
        trigger: "creation_rollback",
        removalMode: "force",
        auxiliaryWorktreeRollback: true,
        rollbackWorktreeCleared: true,
        rollbackBranchBase: base,
        createdAt: Date.now(),
      });
      scriptSource = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from ${JSON.stringify(runnerSrc)};
import { SessionStore } from ${JSON.stringify(join(import.meta.dirname, "session-store.ts"))};
import { releaseUnchangedBranchDetailed } from ${JSON.stringify(join(import.meta.dirname, "worktree.ts"))};
const dataDir = ${JSON.stringify(dataDir)};
const otherAdmin = ${JSON.stringify(otherAdmin)};
const branch = ${JSON.stringify(branch)};
const store = new SessionStore(join(dataDir, "sessions"));
const manager = new SessionManager(() => {}, () => {}, store, "runner-crash", undefined, undefined, dataDir);
manager.releaseRollbackBranch = (r, b, c, opts) =>
  releaseUnchangedBranchDetailed(r, b, c, {
    ...opts,
    beforeLockedDelete: async () => { writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/" + branch + "\\n"); },
    beforeRestore: async () => { process.kill(process.pid, "SIGKILL"); },
  });
await manager.reapCreationRollback(manager.cleanupJournal.list()[0]);
`;
    } else {
      new WorktreeCleanupJournal(dataDir).addRetainedRef(retainedRecord(repo, commonGitDir, branch, base));
      scriptSource = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from ${JSON.stringify(runnerSrc)};
import { SessionStore } from ${JSON.stringify(join(import.meta.dirname, "session-store.ts"))};
import { reclaimRetainedWorktreeRef } from ${JSON.stringify(join(import.meta.dirname, "worktree.ts"))};
const dataDir = ${JSON.stringify(dataDir)};
const otherAdmin = ${JSON.stringify(otherAdmin)};
const branch = ${JSON.stringify(branch)};
const store = new SessionStore(join(dataDir, "sessions"));
const manager = new SessionManager(() => {}, () => {}, store, "runner-crash", undefined, undefined, dataDir);
manager.reclaimRetainedRef = (rec) =>
  reclaimRetainedWorktreeRef(rec, {
    context: rec.context,
    refDeletionLocks: manager.refDeletionLocks,
    onBeforeDelete: (restoreNonce) => {
      rec.restorePending = true;
      rec.restoreNonce = restoreNonce;
      manager.cleanupJournal.updateRetainedRef(rec);
    },
    beforeLockedDelete: async () => { writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/" + branch + "\\n"); },
    beforeRestore: async () => { process.kill(process.pid, "SIGKILL"); },
  });
await manager.reapRetainedRef(manager.cleanupJournal.listRetainedRefs()[0]);
`;
    }

    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", scriptSource], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(child.signal, "SIGKILL", `${kind} child runner dies at beforeRestore (stderr: ${child.stderr})`);
    assert.ok(heldLocks(commonGitDir, otherAdmin).length > 0, `${kind} crash left marked locks on disk`);
    assert.notEqual(git(["rev-parse", "--verify", "HEAD"], other, true).status, 0, `${kind} sibling HEAD is unborn right after crash`);

    // Restart a new SessionManager on the same data directory and runner id.
    const restartedStore = new SessionStore(join(dataDir, "sessions"));
    const restarted = new SessionManager(() => {}, () => {}, restartedStore, "runner-crash", undefined, undefined as never, dataDir);
    t.after(() => restarted.shutdownAll());
    restarted.reconcileStore();

    await until(
      () => heldLocks(commonGitDir, otherAdmin).length === 0 && git(["rev-parse", "--verify", "HEAD"], other, true).status === 0,
      `${kind} restart to remove stale locks and repair sibling HEAD`,
    );
    assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base, `${kind} sibling HEAD resolves to original OID after restart`);
    assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base);
    restarted.shutdownAll();
    git(["switch", "--quiet", "--detach", base], other);
  }
});

test("transient repo validation failure preserves durable restorePending until repo returns (CR-2.2)", async (t) => {
  const { root, repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-restore-unavail-");
  const branch = "fix/restore-temp-missing";
  git(["branch", branch, base], repo);
  git(["push", "--quiet", "-u", "origin", branch], repo);
  const record = retainedRecord(repo, commonGitDir, branch, base);
  const thirdCommit = gitOut(["commit-tree", `${base}^{tree}`, "-p", base, "-m", "lock holder"], repo);

  let hold: { abort: () => Promise<void>; commit: () => Promise<void> } | undefined;
  const first = await reclaimRetainedWorktreeRef(record, {
    restoreLockTimeoutMs: 0,
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), `ref: refs/heads/${branch}\n`);
    },
    beforeRestore: async () => {
      hold = await holdPreparedRefTransaction(t, repo, `refs/heads/${branch}`, thirdCommit);
    },
  });
  assert.equal(first.state, "pending");
  assert.equal(first.restorePending, true);
  await hold!.abort();

  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  new WorktreeCleanupJournal(dataDir).addRetainedRef({
    ...record,
    pendingReason: "git_unavailable",
    restorePending: true,
    restoreNonce: first.restoreNonce,
  });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-unavail", undefined, undefined as never, dataDir);
  t.after(() => manager.shutdownAll());
  const internals = manager as unknown as {
    cleanupJournal: WorktreeCleanupJournal;
    reapRetainedRef(rec: RetainedWorktreeRefRecord): Promise<void>;
  };

  // Temporarily make repo path inaccessible so validateBranch fails on the first reap.
  const movedRepo = join(root, "repo-temporarily-away");
  renameSync(repo, movedRepo);
  try {
    await internals.reapRetainedRef(internals.cleanupJournal.listRetainedRefs()[0]!);
    const afterOutage = internals.cleanupJournal.listRetainedRefs()[0]!;
    assert.equal(afterOutage.pendingReason, "git_unavailable");
    assert.equal(afterOutage.restorePending, true, "transient validateBranch outage must preserve restorePending");
    assert.equal(afterOutage.restoreNonce, first.restoreNonce, "and preserve restoreNonce");
  } finally {
    renameSync(movedRepo, repo);
  }

  // Once repo returns, the next reap repairs sibling HEAD cleanly.
  await internals.reapRetainedRef(internals.cleanupJournal.listRetainedRefs()[0]!);
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base);
  assert.equal(internals.cleanupJournal.listRetainedRefs()[0]?.restorePending, undefined);
});

test("reclaim binds retry identity to runner's own restore nonce and handles transient identity-read errors (CR-2.3)", async (t) => {
  const { repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-restore-nonce-");

  // Case 1: Independent writer replaces the branch at the SAME OID between restoreBranchRef and identity capture.
  const replacedBranch = "fix/restore-external-race";
  git(["branch", replacedBranch, base], repo);
  git(["push", "--quiet", "-u", "origin", replacedBranch], repo);
  const replacedRecord = retainedRecord(repo, commonGitDir, replacedBranch, base);
  const raceResult = await reclaimRetainedWorktreeRef(replacedRecord, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), `ref: refs/heads/${replacedBranch}\n`);
    },
    afterRestore: async () => {
      // Independent writer deletes and recreates at the exact same OID via normal Git ref writes.
      git(["update-ref", "-d", `refs/heads/${replacedBranch}`, base], repo);
      git(["branch", replacedBranch, base], repo);
    },
  });
  assert.deepEqual(raceResult, {
    state: "retained",
    reason: "ref_changed_or_recreated",
    identityProof: { stage: "reclaim", status: "changed", reason: "identity_rotated" },
  }, "never adopts an independent writer's same-OID branch generation");
  git(["switch", "--quiet", "--detach", base], other);
  assert.equal(gitOut(["rev-parse", `refs/heads/${replacedBranch}`], repo), base, "independent replacement survives");

  // Case 2: Transient failure while reading the restored reflog keeps restorePending + restoreNonce,
  // and once readable the runner proves its own unmodified restoration and reclaims cleanly after detach.
  const transientBranch = "fix/restore-read-fail";
  git(["branch", transientBranch, base], repo);
  git(["push", "--quiet", "-u", "origin", transientBranch], repo);
  const transientRecord = retainedRecord(repo, commonGitDir, transientBranch, base);
  const reflogFile = join(commonGitDir, "logs", "refs", "heads", ...transientBranch.split("/"));
  const firstReadFailed = await reclaimRetainedWorktreeRef(transientRecord, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), `ref: refs/heads/${transientBranch}\n`);
    },
    afterRestore: async () => {
      chmodSync(reflogFile, 0o000);
    },
  });
  chmodSync(reflogFile, 0o644);
  assert.equal(firstReadFailed.state, "pending");
  assert.equal(firstReadFailed.reason, "git_unavailable");
  assert.equal(firstReadFailed.restorePending, true);
  assert.ok(firstReadFailed.restoreNonce);

  // Detach sibling without commits and retry with the persisted restorePending + restoreNonce.
  git(["switch", "--quiet", "--detach", base], other);
  const recovered = await reclaimRetainedWorktreeRef({
    ...transientRecord,
    restorePending: true,
    restoreNonce: firstReadFailed.restoreNonce,
  });
  assert.deepEqual(recovered, {
    state: "completed",
    reason: "deleted",
    identityProof: { stage: "reclaim", status: "proved", reason: "proof_recorded" },
  }, "runner proves its own unmodified restoration via restoreNonce and reclaims cleanly");
  assert.equal(gitOut(["for-each-ref", `refs/heads/${transientBranch}`], repo), "");
});

test("deferred rollback retains a branch deleted and recreated at the same OID before retry (CR-2.4)", async (t) => {
  const { root, repo, base, otherAdmin } = createFixture(t, "wollipog-deferred-rb-recreate-");
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  store.create({
    sessionId: "s_def_rb", agentId: "codex", workspaceId: "repo", repoPath: repo,
    worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
    context: { kind: "native" }, agentSessionId: null, status: "idle", title: "deferred rb",
    config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
    seq: 0, createdAt: 1, updatedAt: 1,
  });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-def-rb", undefined, undefined as never, dataDir);
  t.after(() => manager.shutdownAll());
  const internals = manager as unknown as {
    cleanupJournal: WorktreeCleanupJournal;
    reapCreationRollback(record: WorktreeCleanupRecord): Promise<void>;
  };

  const branch = "fix/recreated-during-defer";
  const created = await createRequestedWorktree(
    repo,
    "s_def_rb",
    { baseRef: "HEAD", branch },
    {
      dataDir,
      materializedWorktree: async (path, stampPath) => {
        await stampWorktreeRollbackProof(stampPath ?? path, "proof-def-rb");
      },
    },
  );
  const snapshot = await captureRollbackSnapshot(created.path);
  const record: WorktreeCleanupRecord = {
    sessionId: "s_def_rb",
    worktreeId: "wt-def-rb",
    cleanupId: "cleanup-def-rb",
    repoPath: repo,
    worktreePath: created.path,
    context: { kind: "native" },
    branch,
    source: "created",
    trigger: "creation_rollback",
    removalMode: "force",
    auxiliaryWorktreeRollback: true,
    rollbackProof: "proof-def-rb",
    rollbackSnapshot: snapshot!,
    rollbackBranchBase: base,
    createdAt: Date.now(),
  };
  internals.cleanupJournal.add(record);

  // Hold an external lock so rollback defers branch release.
  writeFileSync(join(otherAdmin, "index.lock"), "busy\n");
  await internals.reapCreationRollback(record);
  assert.equal(record.rollbackBranchReleasePending, true);
  assert.ok(record.rollbackBranchIdentityToken, "rollback persisted original branch generation token");
  rmSync(join(otherAdmin, "index.lock"));

  // Another writer deletes and recreates the branch at the exact same OID with one reflog entry.
  git(["update-ref", "-d", `refs/heads/${branch}`, base], repo);
  git(["branch", branch, base], repo);

  // Replaying deferred rollback detects generation rotation and preserves the recreated branch.
  await internals.reapCreationRollback(record);
  assert.equal(internals.cleanupJournal.list().length, 0);
  assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base, "recreated branch survives deferred rollback");
});

async function cleanupWakeDuringUnwind(t: test.TestContext, checkoutIdle: boolean): Promise<void> {
  const { root, repo, base, otherAdmin } = createFixture(t, "wollipog-lost-wakeup-");
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  store.create({
    sessionId: "s_wakeup", agentId: "codex", workspaceId: "repo", repoPath: repo,
    worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
    context: { kind: "native" }, agentSessionId: null, status: "idle", title: "wakeup",
    config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
    seq: 0, createdAt: 1, updatedAt: 1,
  });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-wakeup", undefined, undefined as never, dataDir);
  t.after(() => manager.shutdownAll());
  const internals = manager as unknown as {
    worktreePool: import("./worktree-pool.js").WorktreePool;
    cleanupJournal: WorktreeCleanupJournal;
    releaseRollbackBranch: typeof releaseUnchangedBranchDetailed;
    refDeletionLocks: RefDeletionLockJournal;
    reapCreationRollback(record: WorktreeCleanupRecord): Promise<void>;
  };

  const branch = "fix/lost-wakeup-branch";
  git(["branch", branch, base], repo);
  const record: WorktreeCleanupRecord = {
    sessionId: "s_wakeup",
    worktreeId: "wt-wakeup",
    cleanupId: "cleanup-wakeup",
    repoPath: repo,
    worktreePath: join(root, "absent-wt"),
    context: { kind: "native" },
    branch,
    source: "created",
    trigger: "creation_rollback",
    removalMode: "force",
    auxiliaryWorktreeRollback: true,
    rollbackWorktreeCleared: true,
    rollbackBranchBase: base,
    createdAt: Date.now(),
  };
  internals.cleanupJournal.add(record);

  // Pause the rollback while it unwinds a busy result, let WorktreePool.warmNow settle completely
  // BEFORE the rollback publishes rollbackBranchReleasePending, then let rollback finish unwinding.
  const originalRelease = internals.releaseRollbackBranch.bind(manager);
  let unwindingReached = false;
  let resumeUnwind!: () => void;
  const unwindPaused = new Promise<void>((r) => { resumeUnwind = r; });
  let firstCall = true;
  internals.releaseRollbackBranch = async (r, b, c, opts) => {
    const result = await originalRelease(r, b, c, opts);
    if (firstCall && result.state === "busy") {
      firstCall = false;
      unwindingReached = true;
      await unwindPaused;
    }
    return result;
  };

  writeFileSync(join(otherAdmin, "index.lock"), "busy-warmup\n");
  const firstRollback = internals.reapCreationRollback(record);
  await until(() => unwindingReached, "rollback to hit busy lock and pause while unwinding");

  // Clear the lock and let a real pool warmup settle BEFORE rollback records rollbackBranchReleasePending.
  rmSync(join(otherAdmin, "index.lock"));
  if (checkoutIdle) await internals.refDeletionLocks.runGitStep(join(repo, ".git"), async () => {});
  else await internals.worktreePool.warmNow(repo, base);
  assert.equal(record.rollbackBranchReleasePending, undefined, "warm settled before pending flag was published");

  resumeUnwind();
  await firstRollback;

  // Even when the wake arrives before the pending flag, the sequence triggers an immediate retry.
  await until(
    () => internals.cleanupJournal.list().length === 0 && gitOut(["for-each-ref", `refs/heads/${branch}`], repo) === "",
    "lost-wakeup retry to finish rollback immediately after unwinding",
  );
}

test("pool completion settling while rollback unwinds contention still triggers immediate retry (CR-2.5)",
  (t) => cleanupWakeDuringUnwind(t, false));
test("checkout idle before rollback persists its refusal cannot lose the cleanup wake",
  (t) => cleanupWakeDuringUnwind(t, true));

test("crashed runner with live prepared update-ref child aborts on EOF and keeps repair intent while ref is locked (CR-3.1)", async (t) => {
  const { root, repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-live-child-crash-");
  const runnerSrc = realpathSync(join(import.meta.dirname, "session-manager.ts"));

  for (const kind of ["rollback", "retained"] as const) {
    const branch = `fix/live-child-${kind}`;
    const dataDir = join(root, `data-${kind}`);
    const preparedReady = join(root, `prepared-ready-${kind}`);
    const refLockPath = `${join(commonGitDir, "refs", "heads", ...branch.split("/"))}.lock`;

    git(["branch", branch, base], repo);
    if (kind === "retained") {
      git(["push", "--quiet", "-u", "origin", branch], repo);
    }
    git(["switch", "--quiet", "--detach", base], other);

    // Part 1: Kill ONLY the runner process with SIGKILL right after `prepare: ok` (inside
    // onBeforeDelete while Git actually holds `<ref>.lock` and waits for `commit\n`). Closing
    // stdin on SIGKILL makes Git abort automatically without deleting the branch.
    let scriptSource: string;
    if (kind === "rollback") {
      const store = new SessionStore(join(dataDir, "sessions"));
      store.create({
        sessionId: "s_live_rb", agentId: "codex", workspaceId: "repo", repoPath: repo,
        worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
        context: { kind: "native" }, agentSessionId: null, status: "idle", title: "live child rb",
        config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
        seq: 0, createdAt: 1, updatedAt: 1,
      });
      new WorktreeCleanupJournal(dataDir).add({
        sessionId: "s_live_rb",
        worktreeId: "wt-live-rb",
        cleanupId: "cleanup-live-rb",
        repoPath: repo,
        worktreePath: join(root, "removed-live-rb"),
        context: { kind: "native" },
        branch,
        source: "created",
        trigger: "creation_rollback",
        removalMode: "force",
        auxiliaryWorktreeRollback: true,
        rollbackWorktreeCleared: true,
        rollbackBranchBase: base,
        createdAt: Date.now(),
      });
      scriptSource = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from ${JSON.stringify(runnerSrc)};
import { SessionStore } from ${JSON.stringify(join(import.meta.dirname, "session-store.ts"))};
const dataDir = ${JSON.stringify(dataDir)};
const store = new SessionStore(join(dataDir, "sessions"));
const manager = new SessionManager(() => {}, () => {}, store, "runner-live-child", undefined, undefined, dataDir);
const orig = manager.releaseRollbackBranch.bind(manager);
manager.releaseRollbackBranch = (rp, br, commit, opts = {}) => orig(rp, br, commit, {
  ...opts,
  onBeforeDelete: async () => {
    await opts.onBeforeDelete?.();
    writeFileSync(${JSON.stringify(preparedReady)}, "");
    await new Promise(() => {});
  },
});
await manager.reapCreationRollback(manager.cleanupJournal.list()[0]);
`;
    } else {
      new WorktreeCleanupJournal(dataDir).addRetainedRef(retainedRecord(repo, commonGitDir, branch, base));
      scriptSource = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from ${JSON.stringify(runnerSrc)};
import { SessionStore } from ${JSON.stringify(join(import.meta.dirname, "session-store.ts"))};
const dataDir = ${JSON.stringify(dataDir)};
const store = new SessionStore(join(dataDir, "sessions"));
const manager = new SessionManager(() => {}, () => {}, store, "runner-live-child", undefined, undefined, dataDir);
const orig = manager.reclaimRetainedWorktreeRefFn;
manager.reclaimRetainedWorktreeRefFn = (rec, opts = {}) => orig(rec, {
  ...opts,
  onBeforeDelete: async (nonce, tok) => {
    await opts.onBeforeDelete?.(nonce, tok);
    writeFileSync(${JSON.stringify(preparedReady)}, "");
    await new Promise(() => {});
  },
});
await manager.reapRetainedRef(manager.cleanupJournal.listRetainedRefs()[0]);
`;
    }

    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", scriptSource], {
      cwd: import.meta.dirname,
      stdio: "ignore",
    });
    const childExited = new Promise<void>((r) => child.once("exit", () => r()));
    await until(() => existsSync(preparedReady) && existsSync(refLockPath), `${kind} git update-ref to hold <ref>.lock in prepared state`);
    child.kill("SIGKILL");
    await childExited;

    // Closing stdin on SIGKILL causes Git to abort cleanly and release `<ref>.lock` without deleting.
    await until(
      () => !existsSync(refLockPath) && !existsSync(join(commonGitDir, "packed-refs.lock")),
      `${kind} orphaned git transaction to abort on EOF and release its ref lock`,
    );
    assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base);

    // Part 2: Hold an active external `git update-ref --stdin` prepared deletion lock across
    // restart so `isRefTransactionLocked` proves durable repair intent stays armed until the lock
    // settles, and if that transaction commits while a sibling is attached, retry restores HEAD.
    const tx = spawn("git", ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "--stdin"], {
      cwd: repo,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let txOut = "";
    tx.stdout.setEncoding("utf8");
    tx.stdout.on("data", (chunk: string) => { txOut += chunk; });
    tx.stdin.write(`start\ndelete refs/heads/${branch} ${base}\nprepare\n`);
    await until(() => /^prepare: ok\r?$/mu.test(txOut), `${kind} external prepared transaction to lock ref`);
    const txExited = new Promise<void>((r) => tx.once("exit", () => r()));
    t.after(() => { try { tx.stdin.write("abort\n"); tx.stdin.end(); } catch {} });

    const restartedStore = new SessionStore(join(dataDir, "sessions"));
    const restarted = new SessionManager(() => {}, () => {}, restartedStore, "runner-live-child", undefined, undefined as never, dataDir);
    t.after(() => restarted.shutdownAll());
    restarted.reconcileStore();
    await until(() => heldLocks(commonGitDir, otherAdmin).length === 0, `${kind} restart to recover marked worktree locks`);
    const internals = restarted as unknown as {
      cleanupJournal: WorktreeCleanupJournal;
      reapCreationRollback(rec: ReturnType<WorktreeCleanupJournal["list"]>[number]): Promise<boolean>;
      reapRetainedRef(rec: RetainedWorktreeRefRecord): Promise<void>;
    };
    if (kind === "rollback") {
      await internals.reapCreationRollback(internals.cleanupJournal.list()[0]!);
      assert.equal(internals.cleanupJournal.list()[0]?.rollbackBranchRestorePending, true,
        "rollback keeps repair intent while ref transaction lock is still held");
    } else {
      await internals.reapRetainedRef(internals.cleanupJournal.listRetainedRefs()[0]!);
      assert.equal(internals.cleanupJournal.listRetainedRefs()[0]?.restorePending, true,
        "retained ref keeps repair intent while ref transaction lock is still held");
    }

    // Attach sibling, commit the live prepared transaction, then run retry -> sibling HEAD restored!
    git(["switch", "--quiet", branch], other);
    tx.stdin.write("commit\n");
    tx.stdin.end();
    await txExited;
    assert.equal(gitOut(["for-each-ref", `refs/heads/${branch}`], repo), "", "external transaction deleted ref");
    if (kind === "rollback") {
      await internals.reapCreationRollback(internals.cleanupJournal.list()[0]!);
    } else {
      await internals.reapRetainedRef(internals.cleanupJournal.listRetainedRefs()[0]!);
    }
    assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base,
      `${kind} retry restores sibling HEAD after locked transaction commits`);
    assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base);
    restarted.shutdownAll();
    git(["switch", "--quiet", "--detach", base], other);
  }
});

test("post-commit update-ref error still runs occupancy check and repairs attached sibling HEAD (CR-3.2)", async (t) => {
  const { repo, other, base, otherAdmin } = createFixture(t, "wollipog-postcommit-err-");

  // Simulate Git deleting the ref and then failing (e.g. non-zero exit after ref removal):
  // native rollback must confirm ref absence, still run the occupancy check, and restore sibling HEAD.
  const rbBranch = "fix/postcommit-rb";
  git(["branch", rbBranch, base], repo);
  const rbResult = await releaseUnchangedBranchDetailed(repo, rbBranch, base, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), `ref: refs/heads/${rbBranch}\n`);
    },
    runGitCommand: async (_ctx, _cmd, args, opts) => {
      const res = git(args, opts.cwd);
      if (args[0] === "update-ref" && args.includes("-d")) {
        throw new Error("simulated post-commit error after ref deletion");
      }
      return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
    },
  });
  assert.deepEqual(rbResult, { state: "kept" });
  assert.equal(gitOut(["rev-parse", `refs/heads/${rbBranch}`], repo), base);
  assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base);
  git(["switch", "--quiet", "--detach", base], other);
});

test("deferred rollback re-verifies generation inside locked scope so mid-retry same-OID replacement survives (CR-3.3)", async (t) => {
  const { repo, base, commonGitDir } = createFixture(t, "wollipog-rb-midretry-replace-");
  const branch = "fix/midretry-replace";
  git(["branch", branch, base], repo);
  const originalToken = retainedRecord(repo, commonGitDir, branch, base).identityToken;
  assert.ok(originalToken);

  const result = await releaseUnchangedBranchDetailed(repo, branch, base, {
    expectedIdentityToken: originalToken,
    requireIdentityToken: true,
    beforeLockedDelete: async () => {
      // Independent writer deletes and recreates the branch at the exact same OID AFTER the initial
      // identity check matched, right before syncLockedAdminDirs / update-ref -d.
      git(["update-ref", "-d", `refs/heads/${branch}`, base], repo);
      git(["branch", branch, base], repo);
    },
  });
  assert.deepEqual(result, { state: "kept" }, "mid-retry same-OID replacement must survive");
  assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base);
});

test("reclaim persists verified restored identityToken atomically before rotating repair nonce (CR-3.4)", async (t) => {
  const { root, repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-rotate-nonce-crash-");
  const branch = "fix/rotate-nonce-crash";
  git(["branch", branch, base], repo);
  git(["push", "--quiet", "-u", "origin", branch], repo);
  const originalRecord = retainedRecord(repo, commonGitDir, branch, base);
  const reflogFile = join(commonGitDir, "logs", "refs", "heads", ...branch.split("/"));

  // Step 1: Restore succeeds with nonce A, but transient read failure leaves restorePending + nonce A.
  const first = await reclaimRetainedWorktreeRef(originalRecord, {
    beforeLockedDelete: async () => {
      writeFileSync(join(otherAdmin, "HEAD"), `ref: refs/heads/${branch}\n`);
    },
    afterRestore: async () => {
      chmodSync(reflogFile, 0o000);
    },
  });
  chmodSync(reflogFile, 0o644);
  assert.equal(first.state, "pending");
  assert.equal(first.restorePending, true);
  assert.ok(first.restoreNonce);

  // Sibling detaches without commits.
  git(["switch", "--quiet", "--detach", base], other);

  // Step 2: Persist the row in SessionManager's journal and interrupt the second deletion right after
  // SessionManager's REAL production onBeforeDelete callback persists nonce B (CR-4.4).
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  new WorktreeCleanupJournal(dataDir).addRetainedRef({
    ...originalRecord,
    pendingReason: "git_unavailable",
    restorePending: true,
    restoreNonce: first.restoreNonce,
  });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-nonce-crash", undefined, undefined as never, dataDir);
  const internals = manager as unknown as {
    cleanupJournal: WorktreeCleanupJournal;
    reclaimRetainedWorktreeRefFn: typeof reclaimRetainedWorktreeRef;
    reapRetainedRef(rec: RetainedWorktreeRefRecord): Promise<void>;
  };
  const crashMarker = new Error("simulated crash immediately after production onBeforeDelete");
  const originalReclaimFn = internals.reclaimRetainedWorktreeRefFn;
  const originalUpdateRetainedRef = internals.cleanupJournal.updateRetainedRef.bind(internals.cleanupJournal);
  let firstDurableRowWithNewNonce: RetainedWorktreeRefRecord | undefined;
  let newNonceWriteCount = 0;
  let callbackNonce: string | undefined;
  let callbackToken: string | undefined;
  // Observe EVERY durable write to disk so a two-write implementation (persisting nonce B first
  // with the stale identity token, then updating identityToken in a second write) fails (CR-6.3).
  internals.cleanupJournal.updateRetainedRef = (updated: RetainedWorktreeRefRecord) => {
    originalUpdateRetainedRef(updated);
    const onDisk = new WorktreeCleanupJournal(dataDir).listRetainedRefs()[0];
    if (onDisk?.restoreNonce && onDisk.restoreNonce !== first.restoreNonce) {
      newNonceWriteCount += 1;
      if (!firstDurableRowWithNewNonce) firstDurableRowWithNewNonce = onDisk;
    }
  };
  internals.reclaimRetainedWorktreeRefFn = (rec, opts = {}) =>
    originalReclaimFn(rec, {
      ...opts,
      onBeforeDelete: async (restoreNonce, verifiedIdentityToken) => {
        callbackNonce = restoreNonce;
        callbackToken = verifiedIdentityToken;
        // Call SessionManager's real production callback, then simulate crash before commit\n.
        await opts.onBeforeDelete?.(restoreNonce, verifiedIdentityToken);
        throw crashMarker;
      },
    });
  await internals.reapRetainedRef(internals.cleanupJournal.listRetainedRefs()[0]!);
  manager.shutdownAll();

  assert.equal(newNonceWriteCount, 1, "new nonce written in a single atomic journal write");
  assert.ok(firstDurableRowWithNewNonce, "first durable row carrying the new nonce was captured");
  assert.equal(firstDurableRowWithNewNonce.restorePending, true, "restorePending persisted on first write with new nonce");
  assert.equal(firstDurableRowWithNewNonce.restoreNonce, callbackNonce, "exact callback nonce persisted");
  assert.notEqual(firstDurableRowWithNewNonce.restoreNonce, first.restoreNonce, "nonce rotated from nonce A to nonce B");
  assert.equal(firstDurableRowWithNewNonce.identityToken, callbackToken, "exact verified token persisted on first write with new nonce");
  assert.notEqual(firstDurableRowWithNewNonce.identityToken, originalRecord.identityToken, "verified restored token replaced original token");

  // Step 3: Restart from that exact first durable row with the new nonce; the detached branch is reclaimed.
  const crashDataDir = join(root, "data-restarted");
  new WorktreeCleanupJournal(crashDataDir).addRetainedRef(firstDurableRowWithNewNonce);
  const restarted = new SessionManager(() => {}, () => {}, new SessionStore(join(crashDataDir, "sessions")),
    "runner-nonce-crash", undefined, undefined as never, crashDataDir);
  t.after(() => restarted.shutdownAll());
  const restartedInternals = restarted as unknown as {
    cleanupJournal: WorktreeCleanupJournal;
    reapRetainedRef(rec: RetainedWorktreeRefRecord): Promise<void>;
  };
  await restartedInternals.reapRetainedRef(restartedInternals.cleanupJournal.listRetainedRefs()[0]!);
  assert.equal(restartedInternals.cleanupJournal.listRetainedRefs().length, 0);
  assert.equal(gitOut(["for-each-ref", `refs/heads/${branch}`], repo), "", "detached branch cleanly reclaimed after restart");
});

test("two-phase prepare holds target ref lock across onBeforeDelete so concurrent same-OID replacement is blocked (CR-4.2)", async (t) => {
  const { repo, base, commonGitDir } = createFixture(t, "wollipog-prepare-lock-");

  // 1. Deferred rollback path: independent Git writer inside onBeforeDelete fails on <ref>.lock.
  const rbBranch = "fix/prepared-lock-rb";
  git(["branch", rbBranch, base], repo);
  const rbToken = retainedRecord(repo, commonGitDir, rbBranch, base).identityToken;
  let rbWriterBlocked = false;
  const rbResult = await releaseUnchangedBranchDetailed(repo, rbBranch, base, {
    expectedIdentityToken: rbToken,
    requireIdentityToken: true,
    onBeforeDelete: async () => {
      const attempt = git(["-c", "core.filesRefLockTimeout=0", "update-ref", "-d", `refs/heads/${rbBranch}`, base], repo, true);
      rbWriterBlocked = attempt.status !== 0;
    },
  });
  assert.equal(rbWriterBlocked, true, "rollback prepare holds target ref lock through onBeforeDelete");
  assert.deepEqual(rbResult, { state: "deleted" });

  // 2. Retained-ref path: independent Git writer inside onBeforeDelete fails on <ref>.lock, AND a
  // replacement arriving before prepare is caught inside onPrepared and aborts cleanly.
  const retBranch = "fix/prepared-lock-ret";
  git(["branch", retBranch, base], repo);
  git(["push", "--quiet", "-u", "origin", retBranch], repo);
  const retRec = retainedRecord(repo, commonGitDir, retBranch, base);
  let retWriterBlocked = false;
  const retResult = await reclaimRetainedWorktreeRef(retRec, {
    onBeforeDelete: async () => {
      const attempt = git(["-c", "core.filesRefLockTimeout=0", "update-ref", "-d", `refs/heads/${retBranch}`, base], repo, true);
      retWriterBlocked = attempt.status !== 0;
    },
  });
  assert.equal(retWriterBlocked, true, "reclaim prepare holds target ref lock through onBeforeDelete");
  assert.equal(retResult.state, "completed");

  const retReplaced = "fix/prepared-abort-ret";
  git(["branch", retReplaced, base], repo);
  git(["push", "--quiet", "-u", "origin", retReplaced], repo);
  const retReplacedRec = retainedRecord(repo, commonGitDir, retReplaced, base);
  const aborted = await reclaimRetainedWorktreeRef(retReplacedRec, {
    beforeLockedDelete: async () => {
      git(["update-ref", "-d", `refs/heads/${retReplaced}`, base], repo);
      git(["branch", retReplaced, base], repo);
    },
  });
  assert.deepEqual(aborted, {
    state: "retained",
    reason: "ref_changed_or_recreated",
    identityProof: { stage: "reclaim", status: "changed", reason: "identity_rotated" },
  });
  assert.equal(gitOut(["rev-parse", `refs/heads/${retReplaced}`], repo), base);
});

test("prepared timeout aborts cleanly without stranding loose or packed Git ref locks (CR-5.1)", async (t) => {
  const { repo, base, commonGitDir } = createFixture(t, "wollipog-prepared-timeout-");

  for (const packed of [false, true]) {
    const branch = packed ? "fix/timeout-packed" : "fix/timeout-loose";
    git(["branch", branch, base], repo);
    if (packed) git(["pack-refs", "--all"], repo);

    let prepared = false;
    const result = await releaseUnchangedBranchDetailed(repo, branch, base, {
      deleteTimeoutMs: 300,
      onBeforeDelete: async () => {
        prepared = true;
        await delay(600);
      },
    });
    assert.equal(prepared, true, "callback ran after Git prepared");
    assert.deepEqual(result, { state: "busy" }, "prepared timeout keeps branch and returns retryable busy");
    assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base, "branch still exists");
    assert.equal(existsSync(`${join(commonGitDir, "refs", "heads", ...branch.split("/"))}.lock`), false,
      "loose ref lock released cleanly on abort");
    assert.equal(existsSync(join(commonGitDir, "packed-refs.lock")), false,
      "packed-refs.lock released cleanly on abort");
    // Subsequent Git ref write succeeds immediately with no stale locks.
    git(["update-ref", "-d", `refs/heads/${branch}`, base], repo);
    assert.equal(gitOut(["for-each-ref", `refs/heads/${branch}`], repo), "");
  }
});

test("hung repository reference-transaction hook is bypassed and never strands loose or packed ref locks (CR-6.1, CR-7.2)", async (t) => {
  const { root, repo, base, commonGitDir } = createFixture(t, "wollipog-hung-hook-bypass-");
  const hooksDir = join(root, "hooks-hung-prepared");
  mkdirSync(hooksDir, { recursive: true });
  const hookStarted = join(root, "hung-hook-started");
  const hookGo = join(root, "hung-hook-go");
  const hookStartedPosix = hookStarted.replaceAll("\\", "/");
  const hookGoPosix = hookGo.replaceAll("\\", "/");
  const hookPath = join(hooksDir, "reference-transaction");
  // Hook stays blocked until test teardown — never opened while rollback or reclaim runs.
  writeFileSync(
    hookPath,
    `#!/bin/sh\ntouch "${hookStartedPosix}"\nwhile [ ! -e "${hookGoPosix}" ]; do sleep 0.05; done\n`,
  );
  chmodSync(hookPath, 0o755);
  t.after(() => { try { writeFileSync(hookGo, ""); } catch {} });

  for (const packed of [false, true]) {
    git(["config", "--unset", "core.hooksPath"], repo, true);
    const rbBranch = packed ? "fix/hung-hook-rb-packed" : "fix/hung-hook-rb-loose";
    const retBranch = packed ? "fix/hung-hook-ret-packed" : "fix/hung-hook-ret-loose";
    git(["branch", rbBranch, base], repo);
    git(["branch", retBranch, base], repo);
    git(["push", "--quiet", "-u", "origin", retBranch], repo);
    if (packed) git(["pack-refs", "--all"], repo);
    const retRec = retainedRecord(repo, commonGitDir, retBranch, base);
    git(["config", "core.hooksPath", hooksDir], repo);

    // 1. Rollback completes without invoking the hung hook or stranding any ref lock.
    const rbResult = await releaseUnchangedBranchDetailed(repo, rbBranch, base, { deleteTimeoutMs: 250 });
    assert.deepEqual(rbResult, { state: "deleted" });
    assert.equal(existsSync(hookStarted), false, "rollback ref transaction must bypass repository hooks");
    assert.equal(existsSync(`${join(commonGitDir, "refs", "heads", ...rbBranch.split("/"))}.lock`), false);
    assert.equal(existsSync(join(commonGitDir, "packed-refs.lock")), false);

    // 2. Retained-ref reclamation completes without invoking the hung hook or stranding any ref lock.
    const retResult = await reclaimRetainedWorktreeRef(retRec, { deleteTimeoutMs: 250 });
    assert.equal(retResult.state, "completed");
    assert.equal(existsSync(hookStarted), false, "reclaim ref transaction must bypass repository hooks");
    assert.equal(existsSync(`${join(commonGitDir, "refs", "heads", ...retBranch.split("/"))}.lock`), false);
    assert.equal(existsSync(join(commonGitDir, "packed-refs.lock")), false);

    // 3. Even when `onPrepared` times out while the hung hook is configured, abort leaves no locks.
    git(["config", "--unset", "core.hooksPath"], repo);
    const abortBranch = packed ? "fix/hung-hook-abort-packed" : "fix/hung-hook-abort-loose";
    git(["branch", abortBranch, base], repo);
    if (packed) git(["pack-refs", "--all"], repo);
    git(["config", "core.hooksPath", hooksDir], repo);
    const abortResult = await releaseUnchangedBranchDetailed(repo, abortBranch, base, {
      deleteTimeoutMs: 200,
      onBeforeDelete: async () => { await delay(400); },
    });
    assert.deepEqual(abortResult, { state: "busy" });
    assert.equal(existsSync(hookStarted), false);
    assert.equal(existsSync(`${join(commonGitDir, "refs", "heads", ...abortBranch.split("/"))}.lock`), false);
    assert.equal(existsSync(join(commonGitDir, "packed-refs.lock")), false);
    git(["config", "--unset", "core.hooksPath"], repo);
    git(["update-ref", "-d", `refs/heads/${abortBranch}`, base], repo);
  }
});

test("checkout guard stays active until a queued commit settles, repairing concurrent sibling attachment (CR-7.1)", async (t) => {
  if (process.platform === "win32") return; // SIGSTOP/SIGCONT is POSIX-only
  const { repo, other, base, commonGitDir, otherAdmin } = createFixture(t, "wollipog-delayed-commit-guard-");

  for (const kind of ["rollback", "retained"] as const) {
    const branch = `fix/delayed-commit-${kind}`;
    git(["branch", branch, base], repo);
    if (kind === "retained") git(["push", "--quiet", "-u", "origin", branch], repo);
    const rec = kind === "retained" ? retainedRecord(repo, commonGitDir, branch, base) : undefined;
    git(["switch", "--quiet", "--detach", base], other);

    let txPid: number | undefined;
    let stopped = false;
    t.after(() => {
      if (stopped && txPid !== undefined) {
        try { process.kill(txPid, "SIGCONT"); } catch {}
      }
    });

    const operation = kind === "rollback"
      ? releaseUnchangedBranchDetailed(repo, branch, base, {
          deleteTimeoutMs: 250,
          onTransactionPid: (pid) => { txPid = pid; },
          onBeforeDelete: () => {
            assert.ok(txPid !== undefined, "transaction PID captured before commit");
            process.kill(txPid, "SIGSTOP");
            stopped = true;
          },
        })
      : reclaimRetainedWorktreeRef(rec!, {
          deleteTimeoutMs: 250,
          onTransactionPid: (pid) => { txPid = pid; },
          onBeforeDelete: () => {
            assert.ok(txPid !== undefined, "transaction PID captured before commit");
            process.kill(txPid, "SIGSTOP");
            stopped = true;
          },
        });

    await until(() => stopped, `${kind} git update-ref to be paused right before commit`);
    // Wait well past deleteTimeoutMs: the operation must NOT release worktree locks or return
    // while the queued commit is still in flight.
    await delay(500);
    assert.ok(heldLocks(commonGitDir, otherAdmin).length > 0,
      `${kind} worktree checkout guard remains held past deleteTimeoutMs while commit is queued`);

    // Simulate a lock-bypassing sibling attachment while the commit is delayed, then resume Git.
    writeFileSync(join(otherAdmin, "HEAD"), `ref: refs/heads/${branch}\n`);
    process.kill(txPid!, "SIGCONT");
    stopped = false;

    const result = await operation;
    if (kind === "rollback") {
      assert.deepEqual(result, { state: "kept" });
    } else {
      assert.equal((result as { state: string }).state, "pending");
      assert.equal((result as { reason?: string }).reason, "checked_out");
    }
    assert.equal(heldLocks(commonGitDir, otherAdmin).length, 0, `${kind} worktree locks released after settle`);
    assert.equal(gitOut(["rev-parse", "--verify", "HEAD"], other), base,
      `${kind} linked HEAD resolves after delayed commit settles`);
    assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base);
    git(["switch", "--quiet", "--detach", base], other);
  }
});

test("timed-out onPrepared callback cannot write stale repair intent after retry result is persisted (CR-6.2)", async (t) => {
  const { root, repo, base, commonGitDir } = createFixture(t, "wollipog-late-onprepared-");

  // 1. Rollback path: pause after prepared reflog/generation reads inside SessionManager's real
  // rollback callback until timeout persists `rollbackBranchReleasePending` (clearing restorePending).
  const rbBranch = "fix/late-onprepared-rb";
  git(["branch", rbBranch, base], repo);
  const rbDataDir = join(root, "data-rb");
  const rbStore = new SessionStore(join(rbDataDir, "sessions"));
  rbStore.create({
    sessionId: "s_late_rb", agentId: "codex", workspaceId: "repo", repoPath: repo,
    worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
    context: { kind: "native" }, agentSessionId: null, status: "idle", title: "late rb",
    config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
    seq: 0, createdAt: 1, updatedAt: 1,
  });
  new WorktreeCleanupJournal(rbDataDir).add({
    sessionId: "s_late_rb",
    worktreeId: "wt-late-rb",
    cleanupId: "cleanup-late-rb",
    repoPath: repo,
    worktreePath: join(root, "removed-late-rb"),
    context: { kind: "native" },
    branch: rbBranch,
    source: "created",
    trigger: "creation_rollback",
    removalMode: "force",
    auxiliaryWorktreeRollback: true,
    rollbackWorktreeCleared: true,
    rollbackBranchBase: base,
    createdAt: Date.now(),
  });
  const rbManager = new SessionManager(() => {}, () => {}, rbStore, "runner-late-rb", undefined, undefined as never, rbDataDir);
  t.after(() => rbManager.shutdownAll());
  const rbInternals = rbManager as unknown as {
    cleanupJournal: WorktreeCleanupJournal;
    releaseRollbackBranch(
      repoPath: string,
      branch: string,
      expectedCommit: string,
      options: Parameters<typeof releaseUnchangedBranchDetailed>[3],
    ): ReturnType<typeof releaseUnchangedBranchDetailed>;
    reapCreationRollback(rec: ReturnType<WorktreeCleanupJournal["list"]>[number]): Promise<boolean>;
  };
  let releaseRbRead!: () => void;
  const rbReadGate = new Promise<void>((resolve) => { releaseRbRead = resolve; });
  let rbReadPaused = false;
  const origReleaseRollback = rbInternals.releaseRollbackBranch.bind(rbInternals);
  rbInternals.releaseRollbackBranch = (rp, br, commit, opts = {}) =>
    origReleaseRollback(rp, br, commit, {
      ...opts,
      deleteTimeoutMs: 150,
      afterPreparedRead: async () => {
        rbReadPaused = true;
        await rbReadGate;
      },
    });
  await rbInternals.reapCreationRollback(rbInternals.cleanupJournal.list()[0]!);
  assert.equal(rbReadPaused, true, "rollback onPrepared paused after reads");
  const rbBeforeRelease = new WorktreeCleanupJournal(rbDataDir).list()[0];
  assert.equal(rbBeforeRelease?.rollbackBranchReleasePending, true);
  assert.equal(rbBeforeRelease?.rollbackBranchRestorePending, undefined);

  // Release the expired read and confirm the abandoned callback does NOT set rollbackBranchRestorePending.
  releaseRbRead();
  await delay(80);
  const rbAfterRelease = new WorktreeCleanupJournal(rbDataDir).list()[0];
  assert.equal(rbAfterRelease?.rollbackBranchReleasePending, true);
  assert.equal(rbAfterRelease?.rollbackBranchRestorePending, undefined,
    "expired rollback onPrepared callback must not write stale rollbackBranchRestorePending");
  // Subsequent unpaused retry cleanly deletes the branch instead of taking the repair-keep path.
  rbInternals.releaseRollbackBranch = origReleaseRollback;
  await rbInternals.reapCreationRollback(rbInternals.cleanupJournal.list()[0]!);
  assert.equal(rbInternals.cleanupJournal.list().length, 0);
  assert.equal(gitOut(["for-each-ref", `refs/heads/${rbBranch}`], repo), "");

  // 2. Retained-ref path: pause after prepared identity read inside SessionManager's real
  // onBeforeDelete callback until timeout persists the retryable pending row, then release.
  const retBranch = "fix/late-onprepared-ret";
  git(["branch", retBranch, base], repo);
  git(["push", "--quiet", "-u", "origin", retBranch], repo);
  const retDataDir = join(root, "data-ret");
  new WorktreeCleanupJournal(retDataDir).addRetainedRef(retainedRecord(repo, commonGitDir, retBranch, base));
  const retManager = new SessionManager(() => {}, () => {}, new SessionStore(join(retDataDir, "sessions")),
    "runner-late-ret", undefined, undefined as never, retDataDir);
  t.after(() => retManager.shutdownAll());
  const retInternals = retManager as unknown as {
    cleanupJournal: WorktreeCleanupJournal;
    reclaimRetainedWorktreeRefFn: typeof reclaimRetainedWorktreeRef;
    reapRetainedRef(rec: RetainedWorktreeRefRecord): Promise<void>;
  };
  let releaseRetRead!: () => void;
  const retReadGate = new Promise<void>((resolve) => { releaseRetRead = resolve; });
  let retReadPaused = false;
  const origReclaim = retInternals.reclaimRetainedWorktreeRefFn;
  retInternals.reclaimRetainedWorktreeRefFn = (rec, opts = {}) =>
    origReclaim(rec, {
      ...opts,
      deleteTimeoutMs: 150,
      afterPreparedRead: async () => {
        retReadPaused = true;
        await retReadGate;
      },
    });
  await retInternals.reapRetainedRef(retInternals.cleanupJournal.listRetainedRefs()[0]!);
  assert.equal(retReadPaused, true, "retained-ref onPrepared paused after identity read");
  const retBeforeRelease = new WorktreeCleanupJournal(retDataDir).listRetainedRefs()[0];
  assert.equal(retBeforeRelease?.pendingReason, "git_unavailable");
  assert.equal(retBeforeRelease?.restorePending, undefined);
  assert.equal(retBeforeRelease?.restoreNonce, undefined);

  // Release the expired read and confirm the abandoned callback does NOT write restorePending/restoreNonce.
  releaseRetRead();
  await delay(80);
  const retAfterRelease = new WorktreeCleanupJournal(retDataDir).listRetainedRefs()[0];
  assert.equal(retAfterRelease?.restorePending, undefined,
    "expired retained-ref onPrepared callback must not write stale restorePending");
  assert.equal(retAfterRelease?.restoreNonce, undefined,
    "expired retained-ref onPrepared callback must not write a stale restoreNonce");
});

test("rollback preserves restore_pending on isolated lookup failure and preserves WSL confirmed-absence vs lookup-error results (CR-4.3, CR-5.2, CR-5.5)", async (t) => {
  const { repo, base } = createFixture(t, "wollipog-unconfirmed-absence-");
  const branch = "fix/unconfirmed-absence";
  git(["branch", branch, base], repo);

  // 1. Native: fail ONLY `update-ref` (without deleting the branch) AND fail ONLY the follow-up
  // `for-each-ref` lookup, while keeping the repo and worktree list completely readable (CR-5.5).
  let failedLookup = false;
  const nativeResult = await releaseUnchangedBranchDetailed(repo, branch, base, {
    runGitCommand: async (_context, _cmd, args, opts) => {
      if (args[0] === "update-ref") throw new Error("simulated update-ref failure");
      if (args[0] === "for-each-ref") {
        failedLookup = true;
        throw new Error("simulated follow-up lookup failure");
      }
      const res = git(args, opts.cwd);
      return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
    },
  });
  assert.equal(failedLookup, true);
  assert.deepEqual(nativeResult, { state: "restore_pending" },
    "native rollback returns restore_pending when follow-up lookup fails even with readable worktrees");
  assert.equal(gitOut(["rev-parse", `refs/heads/${branch}`], repo), base, "branch still exists");

  // 2. WSL: update-ref errors after deleting the branch (e.g. post-commit hook timeout) ->
  // confirmed absence returns `deleted`, while failed follow-up lookup returns `kept` (CR-5.2).
  const wslContext = { kind: "wsl" as const, distro: "Ubuntu" };
  const wslStub = (afterLookup: "absent" | "error") => async (_ctx: unknown, _cmd: string, args: string[]) => {
    if (args[0] === "check-ref-format") return { stdout: `${args[2]}\n`, stderr: "" };
    if (args[0] === "worktree") return { stdout: "worktree /repo\0HEAD " + base + "\0branch refs/heads/main\0\0", stderr: "" };
    if (args[0] === "reflog") return { stdout: `${base}\n`, stderr: "" };
    if (args[0] === "update-ref") throw new Error("simulated committed hook timeout");
    if (args[0] === "for-each-ref") {
      if (afterLookup === "error") throw new Error("simulated WSL lookup error");
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  };

  assert.deepEqual(
    await releaseUnchangedBranchDetailed("/repo", branch, base, { context: wslContext, runGitCommand: wslStub("absent") }),
    { state: "deleted" },
    "WSL returns deleted when follow-up lookup confirms absence",
  );
  assert.deepEqual(
    await releaseUnchangedBranchDetailed("/repo", branch, base, { context: wslContext, runGitCommand: wslStub("error") }),
    { state: "kept" },
    "WSL stays conservative (kept) when follow-up lookup fails",
  );
});
