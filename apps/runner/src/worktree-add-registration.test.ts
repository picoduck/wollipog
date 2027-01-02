import assert from "node:assert/strict";
import { execFile as callbackExecFile } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createRequestedWorktree, createWorktree, createWorktreeFromTree, parseWorktreePorcelain, removeWorktree, WorktreeCleanupJournal } from "./worktree.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import type { AgentDefinition } from "@wollipog/protocol";
import { WorktreePool } from "./worktree-pool.js";
import type { RefDeletionLockJournal } from "./worktree-ref-deletion.js";

const execFile = promisify(callbackExecFile);
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFile("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout.trim();
}

for (const form of ["session", "saved-tree"] as const) {
  test(`${form} retains an unproved checkout after recovery HEAD verification fails`, async () => {
    const root = mkdtempSync(join(tmpdir(), "wt-add-mismatch-"));
    const repo = join(root, "repo");
    try {
      await execFile("git", ["init", "-q", "--initial-branch=main", repo]);
      writeFileSync(join(repo, "tracked.txt"), "old\n");
      await git(repo, "add", ".");
      await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "old");
      const old = await git(repo, "rev-parse", "HEAD");
      writeFileSync(join(repo, "tracked.txt"), "target\n");
      await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "target");
      const target = await git(repo, "rev-parse", "HEAD");
      const tree = await git(repo, "rev-parse", "HEAD^{tree}");
      const race = registrationRace(repo, target);
      let first: unknown;
      let steps = 0;
      const refDeletionLocks = { async runGitStep<T>(common: string, run: () => Promise<T>): Promise<T> {
        if (++steps === 1) {
          try { return await race.runGitStep(common, run); } catch (error) { first = error; throw error; }
        }
        await git(repo, "update-ref", "refs/heads/agent/s_mismatch", old);
        return run();
      } } as unknown as RefDeletionLockJournal;
      const options = { dataDir: join(root, "data"), refDeletionLocks };
      await assert.rejects(form === "session"
        ? createWorktree(repo, "s_mismatch", options)
        : createWorktreeFromTree(repo, "s_mismatch", tree, "HEAD", options), (error) => error === first);
      const retained = parseWorktreePorcelain(await git(repo, "worktree", "list", "--porcelain", "-z"))
        .find((entry) => entry.branch === "agent/s_mismatch");
      assert.ok(retained);
      assert.equal(retained.head, old);
      assert.equal(readFileSync(join(retained.path, "tracked.txt"), "utf8"), "old\n");
      assert.equal(await git(repo, "rev-parse", "agent/s_mismatch"), old);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("healthy additions preserve the hook's inherited locale", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wt-add-locale-"));
  const repo = join(root, "repo");
  const inherited = process.env.LC_ALL;
  try {
    await execFile("git", ["init", "-q", "--initial-branch=main", repo]);
    await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
    const hook = join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hook, '#!/bin/sh\nprintf "%s" "$LC_ALL" > locale.txt\n');
    chmodSync(hook, 0o700);
    process.env.LC_ALL = "POSIX";
    const handle = await createWorktree(repo, "s_locale", { dataDir: join(root, "data") });
    assert.equal(readFileSync(join(handle.path, "locale.txt"), "utf8"), "POSIX");
  } finally {
    if (inherited === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = inherited;
    rmSync(root, { recursive: true, force: true });
  }
});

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

for (const kind of ["handoff", "fork"] as const) for (const outcome of ["failed", "successful"] as const) {
  test(`${outcome} ${kind} retains the branch of a recovered saved-tree addition`, async () => {
    const root = mkdtempSync(join(tmpdir(), "wt-add-handoff-"));
    const repo = join(root, "repo");
    const store = new SessionStore(join(root, "sessions"));
    const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      (() => ({ initialize: async () => {}, newSession: async () => {}, close: async () => {},
        forkSession: async () => "forked-thread", dispose: () => {}, cancel: () => {},
        agentSessionId: () => "source-thread", setConfig: () => {} })) as never, root);
    try {
      await execFile("git", ["init", "-q", "--initial-branch=main", repo]);
      writeFileSync(join(repo, "tracked.txt"), "initial\n");
      await git(repo, "add", ".");
      await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
      const commit = await git(repo, "rev-parse", "HEAD");
      const sourceWorktree = kind === "fork" ? await createWorktree(repo, "s_handoff_source", { dataDir: root }) : undefined;
      const tree = await git(repo, "rev-parse", "HEAD^{tree}");
      store.create({ sessionId: "s_handoff_source", agentId: "codex", workspaceId: "repo", repoPath: repo,
        worktreePath: sourceWorktree?.path ?? null, worktreeBranch: sourceWorktree?.branch,
        driver: "codex-app-server", command: "source", args: [], env: {},
        context: { kind: "native" }, agentSessionId: "source-thread", status: "idle", title: "In Place",
        config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
        turnCount: kind === "fork" ? 1 : 0, seq: 0, createdAt: 1, updatedAt: 1,
        ...(kind === "fork" ? { forkPoints: { "1": { agentTurnId: "turn-1", tree, baseCommit: commit, eventSeq: 4 } } } : {}) });
      store.appendEvent("s_handoff_source", { kind: "user_message", text: "task", final: true });
      store.appendEvent("s_handoff_source", { kind: "agent_message", text: "answer", final: true });
      store.appendEvent("s_handoff_source", { kind: "agent_response_completed" });
      if (kind === "fork") store.appendEvent("s_handoff_source", { kind: "conversation_checkpoint", turn: 1 });
      store.flush("s_handoff_source");
      const internals = manager as unknown as { refDeletionLocks: RefDeletionLockJournal;
        checkpointRefOwnership: { claim: (...args: unknown[]) => unknown } };
      const race = registrationRace(repo, commit);
      internals.refDeletionLocks.runGitStep = (common, run) => race.runGitStep(common, run);
      if (outcome === "failed") internals.checkpointRefOwnership.claim = () => { throw new Error("claim refused after saved-tree recovery"); };
      const destination: AgentDefinition = { id: "claude", name: "Claude", command: "destination", args: [], env: {},
        driver: "claude-code", authStatus: "authenticated", available: true,
        capabilities: { models: [{ id: "test" }], effortLevels: [], permissionModes: [], slashCommands: [],
          supportsImages: true, supportsApprovals: true } };
      const result = await manager.forkConversation("s_handoff_source", "s_handoff_target", 1, "Handoff", false,
        kind === "handoff" ? { agent: destination, config: { model: "test" } } : undefined);
      assert.equal(result.ok, outcome === "successful", result.error);
      if (outcome === "failed") assert.match(result.error!, /claim refused/u);
      else {
        assert.equal(store.readMeta("s_handoff_target")?.worktrees?.[0]?.branchPreexisted, true);
        await manager.delete("s_handoff_target");
      }
      assert.equal(await git(repo, "rev-parse", "refs/heads/agent/s_handoff_target"), commit);
    } finally {
      manager.shutdownAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
