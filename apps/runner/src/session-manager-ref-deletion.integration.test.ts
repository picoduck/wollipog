import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { RunnerToControlPlane } from "@wollipog/protocol";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { isolateFromAmbientIgnores } from "./git-test-repo.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import {
  RefDeletionLockJournal,
  REF_DELETION_CHECKOUT_WAIT_MS,
  refDeletionGitRunner,
  unconfinedGitRunnerForTests,
  type GitRunner,
  type WorktreeRefDeletionScope,
} from "./worktree-ref-deletion.js";

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Wollipog Test", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stdout}${result.stderr}`);
  return String(result.stdout ?? "").trim();
}

function meta(store: SessionStore, sessionId: string, repo: string): void {
  store.create({
    sessionId, agentId: "codex", workspaceId: "repo", repoPath: repo,
    worktreePath: null, driver: "codex-app-server", command: process.execPath, args: [], env: {},
    context: { kind: "native" }, agentSessionId: null, status: "idle", title: "refs",
    config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
    seq: 0, createdAt: 1, updatedAt: 1,
  });
}

function adminDirectory(worktreePath: string): string {
  return realpathSync(resolve(worktreePath, readFileSync(join(worktreePath, ".git"), "utf8").trim().replace(/^gitdir: /u, "")));
}

test("the runner deletes only the calling session's refs and audits every call (#3316)", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-session-ref-deletion-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-q", "--initial-branch=main", "."], repo);
  isolateFromAmbientIgnores(repo);
  writeFileSync(join(repo, "tracked.txt"), "base\n");
  git(["add", "tracked.txt"], repo);
  git(["commit", "-qm", "base"], repo);
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  meta(store, "s_owner", repo);
  meta(store, "s_other", repo);
  const sent: RunnerToControlPlane[] = [];
  const manager = new SessionManager((message) => { sent.push(message); }, () => {}, store, "runner", undefined,
    undefined as never, dataDir);
  t.after(() => manager.shutdownAll());
  // The real-bwrap confinement of the runner's Git is covered in managed-worktree-sandbox's
  // integration test; this host may not allow the user namespace it needs.
  const seam = manager as unknown as { worktreeRefDeletionGit: (scope: WorktreeRefDeletionScope) => Promise<GitRunner> };
  seam.worktreeRefDeletionGit = async () => unconfinedGitRunnerForTests;

  const first = await manager.requestWorktree("s_owner", { baseRef: "HEAD", branch: "fix/owner-first" });
  const second = await manager.requestWorktree("s_owner", { baseRef: "HEAD", branch: "fix/owner-second" });
  const foreign = await manager.requestWorktree("s_other", { baseRef: "HEAD", branch: "fix/other" });
  const head = git(["rev-parse", "HEAD"], repo);
  const secondAdmin = adminDirectory(second.worktree.path);
  const foreignAdmin = adminDirectory(foreign.worktree.path);
  for (const admin of [secondAdmin, foreignAdmin]) writeFileSync(join(admin, "CHERRY_PICK_HEAD"), `${head}\n`);
  // The first worktree moved off its recorded branch, so that branch is no longer checked out.
  git(["switch", "-q", "-c", "fix/owner-first-renamed"], first.worktree.path);
  const audits = () => sent.flatMap((message) => message.type === "session_event" && message.payload.kind === "worktree_refs_deleted"
    ? [{ sessionId: message.sessionId, payload: message.payload }] : []);

  const cleared = await manager.deleteWorktreeRefs("s_owner", second.worktree.path, [{ ref: "CHERRY_PICK_HEAD", oldOid: head }]);
  assert.deepEqual(cleared.refDeletion, { worktreePath: second.worktree.path, deleted: ["CHERRY_PICK_HEAD"],
    deletedRefs: [{ ref: "CHERRY_PICK_HEAD", oldOid: head }], absent: [] });
  assert.equal(existsSync(join(secondAdmin, "CHERRY_PICK_HEAD")), false);
  const branch = await manager.deleteWorktreeRefs("s_owner", undefined, [{ ref: "refs/heads/fix/owner-first", oldOid: head }]);
  assert.deepEqual(branch.refDeletion.deleted, ["refs/heads/fix/owner-first"]);

  const refusals: Array<[string | undefined, string, RegExp]> = [
    [foreign.worktree.path, "CHERRY_PICK_HEAD", /not a runner-created worktree of this session/u],
    [undefined, "refs/heads/fix/other", /only this worktree's/u],
    [undefined, "refs/heads/fix/owner-second", /checked out/u],
    [join(root, "elsewhere"), "CHERRY_PICK_HEAD", /not a runner-created worktree of this session/u],
  ];
  for (const [path, ref, pattern] of refusals) {
    await assert.rejects(manager.deleteWorktreeRefs("s_owner", path, [{ ref, oldOid: head }]), pattern, ref);
  }
  await assert.rejects(manager.deleteWorktreeRefs("s_owner", undefined, [{ ref: "CHERRY_PICK_HEAD", oldOid: "short" }]),
    /expected full object id/u);
  assert.equal(readFileSync(join(foreignAdmin, "CHERRY_PICK_HEAD"), "utf8"), `${head}\n`, "another session's leftovers stay");
  assert.equal(git(["rev-parse", "fix/other"], repo), head);
  assert.equal(git(["rev-parse", "fix/owner-second"], repo), head);

  // A runner without an equivalent confinement, such as macOS, refuses before any Git runs, so a
  // swapped ref directory can never steer an unconfined host Git there.
  seam.worktreeRefDeletionGit = (scope) => refDeletionGitRunner(scope, { platform: "darwin" });
  await assert.rejects(manager.deleteWorktreeRefs("s_owner", undefined, [{ ref: "CHERRY_PICK_HEAD", oldOid: head }]),
    /only Linux runners provide/u);
  await assert.rejects(manager.deleteWorktreeRefs("s_owner", undefined, [{ ref: "refs/heads/fix/owner-second", oldOid: head }]),
    /only Linux runners provide/u);
  assert.equal(git(["rev-parse", "fix/owner-second"], repo), head);

  const recorded = audits();
  assert.equal(recorded.length, 2 + refusals.length + 1 + 2, "every call leaves one audit event");
  assert.ok(recorded.every((entry) => entry.sessionId === "s_owner"));
  assert.deepEqual(recorded.slice(0, 2).map((entry) => entry.payload.outcome), ["deleted", "deleted"]);
  assert.deepEqual(recorded[1]!.payload.deletedRefs, [{ ref: "refs/heads/fix/owner-first", oldOid: head }],
    "the audit names each deleted ref with the value it held");
  for (const entry of recorded.slice(2)) {
    assert.equal(entry.payload.outcome, "refused");
    assert.deepEqual(entry.payload.deleted, []);
    assert.ok(entry.payload.reason, "a refusal names its fixed reason");
    assert.ok(!entry.payload.reason!.includes("elsewhere"), "a caller-supplied path is never echoed");
  }
});

for (const outcome of ["released", "bounded", "shutdown"] as const) {
  test(`explicit ref deletion during a held pool warm: ${outcome}`, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-explicit-ref-pool-")));
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(["init", "-q", "--initial-branch=main", "."], repo);
    isolateFromAmbientIgnores(repo);
    writeFileSync(join(repo, "tracked.txt"), "base\n");
    git(["add", "tracked.txt"], repo);
    git(["commit", "-qm", "base"], repo);
    const dataDir = join(root, "data");
    const store = new SessionStore(join(dataDir, "sessions"));
    meta(store, "s_owner", repo);
    const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined as never, dataDir);
    const seam = manager as unknown as {
      refDeletionLocks: RefDeletionLockJournal;
      worktreeRefDeletionGit: (scope: WorktreeRefDeletionScope) => Promise<GitRunner>;
    };
    seam.worktreeRefDeletionGit = async () => unconfinedGitRunnerForTests;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let warming: Promise<void> | undefined;
    t.after(async () => {
      release();
      await warming;
      manager.shutdownAll();
      await manager.worktreePool.shutdown();
      await manager.drainWorktreeRefDeletions(5_000);
      rmSync(root, { recursive: true, force: true });
    });
    const created = await manager.requestWorktree("s_owner", { baseRef: "HEAD", branch: "fix/owner" });
    await manager.worktreePool.waitForIdle(repo, true);
    const admin = adminDirectory(created.worktree.path);
    const head = git(["rev-parse", "HEAD"], repo);
    writeFileSync(join(admin, "CHERRY_PICK_HEAD"), `${head}\n`);
    git(["commit", "--allow-empty", "-qm", "new warm target"], repo);
    const target = git(["rev-parse", "HEAD"], repo);
    let entered!: () => void;
    const admitted = new Promise<void>((resolve) => { entered = resolve; });
    const journal = seam.refDeletionLocks;
    const runStep = journal.runGitStep.bind(journal);
    let holdNext = true;
    journal.runGitStep = (key, operation, signal) => runStep(key, async () => {
      if (holdNext) {
        holdNext = false;
        entered();
        await gate;
      }
      return operation();
    }, signal);
    warming = manager.worktreePool.warmNow(repo, target);
    await admitted;
    // An intrinsic refusal must not be masked by checkout activity or its timeout.
    await assert.rejects(manager.deleteWorktreeRefs("s_owner", undefined,
      [{ ref: "refs/heads/another-session", oldOid: head }]), /only this worktree's/u);
    let requested!: () => void;
    const requesting = new Promise<void>((resolve) => { requested = resolve; });
    const run = journal.run.bind(journal);
    journal.run = (...args) => {
      const result = run(...args);
      if (args[2] !== "checkout") requested();
      return result;
    };
    let settled = false;
    const started = performance.now();
    const deleting = manager.deleteWorktreeRefs("s_owner", undefined, [{ ref: "CHERRY_PICK_HEAD", oldOid: head }]);
    void deleting.then(() => { settled = true; }, () => { settled = true; });
    await requesting;
    // A waiting explicit request must not block admission of another checkout.
    await runStep(join(repo, ".git"), async () => {});
    assert.equal(settled, false, "explicit deletion waits rather than immediately refusing");
    if (outcome === "released") {
      release();
      const result = await deleting;
      assert.deepEqual(result.refDeletion.deleted, ["CHERRY_PICK_HEAD"]);
      assert.equal(existsSync(join(admin, "CHERRY_PICK_HEAD")), false);
    } else if (outcome === "bounded") {
      await assert.rejects(deleting, /checkout is in progress; try again/u);
      assert.ok(performance.now() - started >= REF_DELETION_CHECKOUT_WAIT_MS - 10);
      assert.ok(performance.now() - started < 5_000, "refusal is bounded while the warm remains held");
      assert.equal(existsSync(join(admin, "CHERRY_PICK_HEAD")), true);
    } else {
      manager.shutdownAll();
      const drained = manager.drainWorktreeRefDeletions(1_000);
      await assert.rejects(deleting, /shutting down/u);
      assert.equal(await drained, true);
      assert.equal(existsSync(join(admin, "CHERRY_PICK_HEAD")), true);
    }
  });
}

test("runner shutdown during a paused deletion leaves no HEAD or index lock behind (CR-2.2)", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-session-ref-deletion-shutdown-")));
  let manager: SessionManager | undefined;
  let resume!: () => void;
  t.after(async () => {
    try {
      manager?.shutdownAll();
      resume?.();
      await manager?.worktreePool.shutdown();
      if (manager) assert.equal(await manager.drainWorktreeRefDeletions(5_000), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-q", "--initial-branch=main", "."], repo);
  isolateFromAmbientIgnores(repo);
  writeFileSync(join(repo, "tracked.txt"), "base\n");
  git(["add", "tracked.txt"], repo);
  git(["commit", "-qm", "base"], repo);
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  meta(store, "s_owner", repo);
  manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined as never, dataDir);
  const first = await manager.requestWorktree("s_owner", { baseRef: "HEAD", branch: "fix/owner-first" });
  await manager.requestWorktree("s_owner", { baseRef: "HEAD", branch: "fix/owner-second" });
  // The lock-count assertion inventories every admin directory. Stop fixture-owned warming
  // before deletion can scan them, so a detached pool slot cannot appear between the two scans.
  await manager.worktreePool.shutdown();
  git(["switch", "-q", "-c", "fix/owner-first-renamed"], first.worktree.path);
  const head = git(["rev-parse", "HEAD"], repo);
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  let reached = false;
  const seam = manager as unknown as { worktreeRefDeletionGit: (scope: WorktreeRefDeletionScope) => Promise<GitRunner> };
  seam.worktreeRefDeletionGit = async () => async (args, options) => {
    if (args.includes("for-each-ref") && !reached) {
      reached = true;
      await paused;
    }
    return unconfinedGitRunnerForTests(args, options);
  };
  const running = manager.deleteWorktreeRefs("s_owner", undefined, [{ ref: "refs/heads/fix/owner-first", oldOid: head }])
    .then(() => "done", () => "refused");
  for (let attempt = 0; !reached && attempt < 400; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(reached, "the deletion paused with its locks held");
  const common = realpathSync(join(repo, ".git"));
  const admins = [common, ...readdirSync(join(common, "worktrees")).map((name) => join(common, "worktrees", name))];
  const locks = () => admins.flatMap((admin) => ["HEAD.lock", "index.lock"].map((name) => join(admin, name)).filter(existsSync));
  assert.equal(locks().length, admins.length * 2);

  manager.shutdownAll();
  await assert.rejects(manager.deleteWorktreeRefs("s_owner", undefined, [{ ref: "refs/heads/fix/owner-first", oldOid: head }]),
    /shutting down/u, "a deletion after shutdown begins is refused");
  setTimeout(resume, 30);
  assert.equal(await manager.drainWorktreeRefDeletions(5_000), true, "the running deletion is cancelled and joined");
  assert.deepEqual(locks(), [], "no lock outlives the drain");
  assert.equal(await running, "refused");
  assert.equal(git(["rev-parse", "fix/owner-first"], repo), head, "cancelled before its transaction");
});
