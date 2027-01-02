import assert from "node:assert/strict";
import { execFile as callbackExecFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createRequestedWorktree, createWorktree, createWorktreeFromTree, removeWorktree, WorktreeCleanupJournal } from "./worktree.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import { WorktreePool } from "./worktree-pool.js";
import type { RefDeletionLockJournal } from "./worktree-ref-deletion.js";

const execFile = promisify(callbackExecFile);
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFile("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout.trim();
}

// Complete the peer only after the real first add exits: no timer controls the race.
function registrationRace(repo: string, commit: string): RefDeletionLockJournal {
  let injected = false;
  return {
    async runGitStep<T>(_common: string, run: () => Promise<T>): Promise<T> {
      if (injected) return run();
      injected = true;
      const admin = join(repo, ".git", "worktrees", "registering");
      mkdirSync(admin, { recursive: true });
      writeFileSync(join(admin, "HEAD"), `${commit}\n`);
      writeFileSync(join(admin, "gitdir"), `${join(repo, "peer", ".git")}\n`);
      writeFileSync(join(admin, "locked"), "initializing\n");
      writeFileSync(join(admin, "commondir"), "");
      try { return await run(); }
      catch (error) {
        assert.match(String((error as { stderr?: string }).stderr), /failed to read .*commondir/u);
        writeFileSync(join(admin, "commondir"), "../..\n");
        throw error;
      }
    },
  } as unknown as RefDeletionLockJournal;
}

for (const form of ["requested", "requested-plain", "session", "session-plain", "pool", "saved-tree"] as const) {
  test(`${form} addition recovers after a peer finishes registering`, async () => {
    const root = mkdtempSync(join(tmpdir(), "wt-add-race-"));
    const repo = join(root, "repo");
    const dataDir = join(root, "data");
    let pool: WorktreePool | undefined;
    try {
      await execFile("git", ["init", "-q", "--initial-branch=main", repo]);
      writeFileSync(join(repo, "tracked.txt"), "initial\n");
      await git(repo, "add", "tracked.txt");
      await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
      let commit = await git(repo, "rev-parse", "HEAD");
      if (form === "requested-plain") await git(repo, "branch", "topic/race", commit);
      if (form === "session-plain") {
        await git(repo, "checkout", "-b", "agent/s_race");
        await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "session work");
        commit = await git(repo, "rev-parse", "HEAD");
        await git(repo, "checkout", "main");
      }
      const refDeletionLocks = registrationRace(repo, commit);
      if (form === "pool") {
        pool = new WorktreePool({ dataDir, refDeletionLocks, warmDebounceMs: 0 });
        await pool.warmNow(repo, commit);
        assert.equal(pool.readyCount(repo), 1);
      } else if (form === "saved-tree") {
        const tree = await git(repo, "rev-parse", "HEAD^{tree}");
        const handle = await createWorktreeFromTree(repo, "s_race", tree, "HEAD", { dataDir, refDeletionLocks });
        assert.equal(await git(handle.path, "rev-parse", "HEAD"), commit);
        assert.equal(handle.branchPreexisted, true);
        await removeWorktree(repo, handle, { dataDir });
        assert.equal(await git(repo, "rev-parse", handle.branch), commit);
      } else {
        const handle = form === "requested" || form === "requested-plain"
          ? await createRequestedWorktree(repo, "s_race", { branch: "topic/race", baseRef: "HEAD",
            ...(form === "requested-plain" ? { releaseBranch: async () => {} } : {}) }, { dataDir, refDeletionLocks })
          : await createWorktree(repo, "s_race", { dataDir, refDeletionLocks });
        assert.equal(await git(handle.path, "rev-parse", "HEAD"), commit);
        assert.equal(handle.branchPreexisted, true);
        await removeWorktree(repo, handle, { dataDir });
        assert.equal(await git(repo, "rev-parse", handle.branch), commit);
      }
    } finally {
      await pool?.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("requested recovery durably relinquishes branch ownership before a failed retry and journal replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "wt-add-journal-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, (() => ({
    pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
    prompt: async () => "end_turn", cancel: () => {}, dispose: () => {}, setConfig: () => {},
    resolvePermission: () => false, agentSessionId: () => "test-provider",
  })) as never, dataDir, 1);
  try {
    await execFile("git", ["init", "-q", "--initial-branch=main", repo]);
    await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
    const commit = await git(repo, "rev-parse", "HEAD");
    await manager.start({ sessionId: "s_journal", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code", context: { kind: "native" } });
    const internals = manager as unknown as { refDeletionLocks: RefDeletionLockJournal; stateDir: string;
      cleanupJournal: WorktreeCleanupJournal; reapCreationRollback: (record: ReturnType<WorktreeCleanupJournal["list"]>[number], meta: NonNullable<ReturnType<SessionStore["readMeta"]>>) => Promise<void> };
    const race = registrationRace(repo, commit);
    let steps = 0;
    let durable: ReturnType<WorktreeCleanupJournal["list"]>[number] | undefined;
    internals.refDeletionLocks.runGitStep = async <T>(common: string, run: () => Promise<T>) => {
      if (++steps === 1) return race.runGitStep(common, run);
      durable = new WorktreeCleanupJournal(internals.stateDir).list().find((record) => record.branch === "topic/journal");
      assert.equal(durable?.preserveBranch, true);
      assert.equal(durable?.rollbackBranchBase, undefined);
      throw new Error("retry interrupted before registration");
    };
    await assert.rejects(manager.requestWorktree("s_journal", { baseRef: "HEAD", branch: "topic/journal" }), /failed to read .*commondir/u);
    assert.ok(durable, "the reservation must have been persisted before retry");
    assert.equal(await git(repo, "rev-parse", "topic/journal"), commit);
    // Replay the exact durable reservation as a restarted runner would: no worktree
    // was registered, and its unowned branch is still never deletion work.
    internals.cleanupJournal.add(durable);
    await internals.reapCreationRollback(durable, store.readMeta("s_journal")!);
    assert.equal(await git(repo, "rev-parse", "topic/journal"), commit);
  } finally {
    manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
