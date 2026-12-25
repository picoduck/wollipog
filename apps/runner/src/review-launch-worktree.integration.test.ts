import assert from "node:assert/strict";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bindPullRequestScope } from "./review-snapshot.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", [
  "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-C", cwd, ...args,
], { encoding: "utf8" }).trim();

for (const mode of ["relaunch", "resume"] as const) test(`automatic launch records durable review proof; an old session gains it on ${mode}`, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-launch-review-é-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--quiet", "--allow-empty", "-m", "base");
  git(repo, "remote", "add", "origin", "https://github.com/acme/widget.git");
  const storePath = join(root, "sessions");
  let store = new SessionStore(storePath);
  let providerStarted: (() => void) | undefined;
  const factory = (_driver: unknown, _options: unknown, callbacks: { onExit(code: number | null): void }) => {
    providerStarted?.();
    return {
    pid: 1, initialize: async () => {}, newSession: async () => "provider-session",
    prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => callbacks.onExit(0),
    setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => "provider-session",
    };
  };
  const messages: unknown[] = [];
  const makeManager = () => new SessionManager(
    (message) => messages.push(message), () => {}, store, "runner", undefined, factory as never, root, 1,
  );
  let manager = makeManager();
  t.after(() => { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); });
  const spec = { sessionId: "s_automatic", workspaceId: "repo", workspacePath: repo,
    agentId: "claude", command: "claude", args: [], env: {}, useWorktree: true,
    driver: "claude-code" as const };
  assert.equal(await manager.start(spec), true);
  const first = store.readMeta(spec.sessionId)!;
  const expected = { sessionId: spec.sessionId, repoPath: repo, path: first.worktreePath!, branch: "agent/s_automatic" };
  assert.deepEqual(first.launchWorktreeProof, expected);
  assert.equal(first.worktrees?.[0]?.source, "legacy", "automatic worktree semantics stay intact");
  assert.deepEqual(new SessionStore(storePath).readMeta(spec.sessionId)?.launchWorktreeProof, expected);

  const head = git(repo, "rev-parse", "HEAD");
  const reviewEnv = { ...process.env, LC_ALL: "C.UTF-8", LANGUAGE: "de" };
  const bind = () => bindPullRequestScope({
    meta: store.readMeta(spec.sessionId),
    request: { repository: "acme/widget", number: 7, headSha: head },
    tools: { git: "git", gh: "gh" }, env: reviewEnv,
    exec: async (command, args, options) => {
      if (args.includes("list")) {
        assert.equal(options?.env?.LC_ALL, "C");
        assert.equal(options?.env?.LANGUAGE, "C");
      } else assert.equal(options?.env, reviewEnv, "only listing changes the command environment");
      return execFileSync(command, args, { encoding: "utf8", env: options?.env });
    },
    pullRequest: async () => ({ state: "open", baseRepository: "acme/widget", headRepository: "acme/widget",
      headRef: expected.branch, headSha: head, baseSha: head }),
  });
  assert.equal((await bind()).branch, expected.branch);
  manager.shutdownAll();
  // Model persisted metadata from before this proof existed, then a fresh runner process.
  store.patchMeta(spec.sessionId, { launchWorktreeProof: undefined, worktrees: undefined,
    worktreeBranch: undefined, agentSessionId: "provider-session", status: "stopped" });
  store = new SessionStore(storePath);
  await assert.rejects(bind(), /resume this session once/);
  manager = makeManager();
  messages.length = 0;
  if (mode === "relaunch") assert.equal(await manager.start(spec), true, JSON.stringify(messages));
  else await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(JSON.stringify(messages))), 5_000);
    providerStarted = () => { clearTimeout(timer); resolve(); };
    manager.prompt(spec.sessionId, "Continue");
  });
  assert.deepEqual(store.readMeta(spec.sessionId)?.launchWorktreeProof, expected);
  assert.equal((await bind()).branch, expected.branch);
});

for (const method of ["switch_back", "own_worktree"] as const) {
  test(`branch drift recovery via ${method} preserves both tips and review ownership`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-branch-drift-"));
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, "init", "--quiet", "--initial-branch=main");
    const commit = (cwd: string) => git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit", "--quiet", "--allow-empty", "-m", "work");
    commit(repo);
    git(repo, "remote", "add", "origin", "https://github.com/acme/widget.git");
    const store = new SessionStore(join(root, "sessions"));
    const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, _options: unknown, callbacks: { onExit(code: number | null): void }) => ({
        pid: 1, initialize: async () => {}, newSession: async () => "provider-session",
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => callbacks.onExit(0),
        setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => "provider-session",
      })) as never, root, 1);
    t.after(() => { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); });
    const sessionId = "s_drift";
    assert.ok(await manager.start({ sessionId, workspaceId: "repo", workspacePath: repo,
      agentId: "claude", command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code" }));
    const original = store.readMeta(sessionId)!;
    const path = original.worktreePath!;
    const branch = "feature/current";
    const base = git(path, "rev-parse", "HEAD");
    git(path, "switch", "-qc", branch);
    commit(path);
    const head = git(path, "rev-parse", "HEAD");
    await new Promise<void>((resolve, reject) => {
      manager.prompt(sessionId, "held", [], undefined, undefined, {
        commandId: "held", queued() {}, started() { reject(new Error("unexpected submission")); }, completed() {},
        failed(error, code) { if (code === "WORKTREE_RECOVERY_REQUIRED") resolve(); else reject(new Error(error)); },
        uncertain() {},
      });
    });
    const incident = store.readMeta(sessionId)!.worktreeRecovery!;
    assert.equal(incident.currentBranch, branch);
    assert.equal(incident.expectedBranch, original.worktreeBranch);
    const recover = () => manager.recoverWorktreeBranch(sessionId, incident.recoveryId, method);
    await assert.rejects(manager.recoverWorktreeBranch(sessionId, "expired", method), /recovery changed/);
    git(path, "switch", "-qc", "third-branch");
    await assert.rejects(recover(), /moved off branch/);
    assert.equal(git(path, "branch", "--show-current"), "third-branch");
    git(path, "switch", "-q", branch);
    const dirty = join(path, "untracked");
    writeFileSync(dirty, "keep");
    await assert.rejects(recover(), /uncommitted changes/);
    assert.equal(readFileSync(dirty, "utf8"), "keep");
    rmSync(dirty);
    const elsewhere = join(root, "elsewhere");
    git(repo, "worktree", "add", "-q", elsewhere, incident.expectedBranch);
    await assert.rejects(recover(), /checked out in another worktree/);
    git(repo, "worktree", "remove", elsewhere);
    assert.equal(git(path, "branch", "--show-current"), branch);
    assert.equal(store.readMeta(sessionId)!.worktreeRecovery?.recoveryId, incident.recoveryId);
    const bind = () => bindPullRequestScope({
      meta: store.readMeta(sessionId), request: { repository: "acme/widget", number: 7, headSha: head },
      tools: { git: "git", gh: "gh" }, env: process.env,
      exec: async (command, args, options) => execFileSync(command, args, { encoding: "utf8", env: options?.env }),
      pullRequest: async () => ({ state: "open", baseRepository: "acme/widget", headRepository: "acme/widget",
        headRef: branch, headSha: head, baseSha: base }),
    });
    await assert.rejects(bind(), {
      message: `none of this session's managed worktrees matches the pull request's head branch "${branch}". ` +
        "Use create_worktree or attach_worktree for that branch",
    });
    // Even a late failure, after Git switched the checkout, leaves both tips and the hold intact.
    const activation = t.mock.method(manager as unknown as { activateWorktree(): Promise<never> },
      "activateWorktree", async () => { throw new Error("activation failed"); });
    await assert.rejects(recover(), /activation failed/);
    activation.mock.restore();
    assert.equal(git(path, "branch", "--show-current"), branch);
    assert.equal(git(path, "rev-parse", "HEAD"), head);
    assert.equal(store.readMeta(sessionId)?.worktreeRecovery?.recoveryId, incident.recoveryId);
    await recover();
    const recovered = store.readMeta(sessionId)!;
    assert.equal(recovered.worktreeRecovery, undefined);
    assert.equal(recovered.status, "idle");
    assert.equal(git(path, "branch", "--show-current"), original.worktreeBranch);
    assert.equal(git(path, "rev-parse", "HEAD"), base);
    assert.equal(git(repo, "rev-parse", branch), head);
    if (method === "switch_back") {
      assert.equal(recovered.worktreePath, path);
      assert.equal(recovered.worktrees?.length, 1);
    } else {
      assert.notEqual(recovered.worktreePath, path);
      assert.equal(recovered.worktrees?.length, 2);
      assert.equal(recovered.worktreeBranch, branch);
      assert.equal(recovered.worktrees?.find((item) => item.branch === branch)?.branchPreexisted, true);
      assert.equal(git(recovered.worktreePath!, "rev-parse", "HEAD"), head);
      assert.equal((await bind()).branch, branch);
    }
    await assert.rejects(recover(), /recovery changed/);
  });
}
