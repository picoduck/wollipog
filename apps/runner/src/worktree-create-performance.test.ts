import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type ExecFileOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { captureWorktreeTree } from "./git-ops.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import { loadWorktreeSetupConfig } from "./worktree-setup.js";
import { RefDeletionLockJournal } from "./worktree-ref-deletion.js";
import {
  captureRollbackSnapshot,
  captureRollbackSnapshotDetails,
  createRequestedWorktree,
  fetchRemoteDefaultBase,
  readRepositoryDefaultBranch,
  verifyWorktreeCheckoutPresent,
  worktreeRollbackWork,
} from "./worktree.js";

const realExecFile = childProcess.execFile;

function execGit(args: string[], options: { cwd?: string; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = realExecFile("git", args, { cwd: options.cwd, encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    }
  });
}

const HAVE_GIT = await execGit(["--version"]).then(() => true, () => false);

function git(cwd: string, ...args: string[]): Promise<string> {
  return execGit(["-C", cwd, ...args]);
}

async function initRepo(dir: string): Promise<void> {
  await execGit(["init", "-q", "--initial-branch=main", dir]);
  await git(dir, "config", "user.email", "test@example.invalid");
  await git(dir, "config", "user.name", "Wollipog Test");
  writeFileSync(join(dir, "tracked.txt"), "baseline\n");
  writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
  await git(dir, "add", "tracked.txt", ".gitignore");
  await git(dir, "commit", "-qm", "initial commit");
}

function spyGitExecFile(t: TestContext): string[][] {
  const calls: string[][] = [];
  const wrapped = ((
    file: string,
    args?: readonly string[] | ExecFileOptions | ((...cbArgs: unknown[]) => void),
    options?: ExecFileOptions | ((...cbArgs: unknown[]) => void),
    callback?: (...cbArgs: unknown[]) => void,
  ) => {
    if (file === "git" && Array.isArray(args)) {
      calls.push([...args]);
    }
    if (Array.isArray(args)) {
      if (typeof options === "function") return realExecFile(file, args, options as never);
      return realExecFile(file, args, options as ExecFileOptions, callback as never);
    }
    if (typeof args === "function") return realExecFile(file, args as never);
    return realExecFile(file, args as ExecFileOptions, options as never);
  }) as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", wrapped);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return calls;
}

function createSessionHarness(root: string, repoPath: string) {
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  const sessionId = "s_perf_5226";
  store.create({
    sessionId,
    agentId: "claude",
    workspaceId: "repo",
    repoPath,
    worktreePath: null,
    driver: "claude-code",
    command: "claude",
    args: [],
    env: {},
    context: { kind: "native" },
    agentSessionId: null,
    status: "idle",
    title: "perf test",
    config: {},
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    preview: null,
    pendingApproval: null,
    seq: 0,
    createdAt: 1,
    updatedAt: 1,
  });
  const manager = new SessionManager(() => {}, () => {}, store, "runner-perf", undefined, undefined, dataDir);
  return { dataDir, store, sessionId, manager };
}

test("requestWorktree fast-paths clean trees and avoids duplicate tree capture during activation", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-clean-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;
    const calls = spyGitExecFile(t);

    const created = await manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/clean-fast-path" });
    const expectedTree = (await git(created.worktree.path, "rev-parse", "HEAD^{tree}")).trim();

    assert.equal(harness.store.readMeta(harness.sessionId)?.lastTurnBaseTree, expectedTree);
    assert.equal(calls.filter((args) => args[0] === "add").length, 0, "clean post-checkout tree must not run git add");
    assert.equal(calls.filter((args) => args[0] === "write-tree").length, 0, "clean post-checkout tree must not run git write-tree");
    assert.equal(
      calls.filter((args) => args[0] === "rev-parse" && args.includes("--absolute-git-dir")).length,
      1,
      "rev-parse --absolute-git-dir should run only once across rollback snapshot and activation",
    );
    assert.ok(calls.length <= 14, `expected <= 14 local git calls, observed ${calls.length}: ${JSON.stringify(calls)}`);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkout coordination rereads the common directory after replacing a repository at the same path", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-checkout-common-replaced-"));
  const repo = join(root, "repo");
  const journal = new RefDeletionLockJournal(join(root, "locks"), "runner");
  try {
    await initRepo(repo);
    const originalCommon = realpathSync(join(repo, ".git"));
    const keys: string[] = [];
    const run = journal.runGitStep.bind(journal);
    journal.runGitStep = (key, operation, signal) => {
      keys.push(realpathSync(key));
      return run(key, operation, signal);
    };
    await createRequestedWorktree(repo, "s_original", { baseRef: "HEAD", branch: "fix/original" },
      { dataDir: join(root, "data"), refDeletionLocks: journal });
    assert.deepEqual(keys, [originalCommon, originalCommon], "registration and linked checkout use the same current repository");

    // A different repository now occupies this path, using a Git file and an external Git dir.
    // A value cached by workspace path would coordinate it against the old repository.
    renameSync(join(repo, ".git"), join(root, "original.git"));
    const replacementCommon = join(root, "replacement.git");
    await execGit(["init", "-q", "--initial-branch=main", `--separate-git-dir=${replacementCommon}`, repo]);
    await initRepo(repo);
    keys.length = 0;
    const replacement = await createRequestedWorktree(repo, "s_replacement", { baseRef: "HEAD", branch: "fix/replacement" },
      { dataDir: join(root, "data"), refDeletionLocks: journal });
    assert.deepEqual(keys, [realpathSync(replacementCommon), realpathSync(replacementCommon)]);
    assert.equal((await git(replacement.path, "symbolic-ref", "--short", "HEAD")).trim(), "fix/replacement");
  } finally {
    await journal.drain(1000);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const marker of ["nested", "symlink"] as const) {
test(`checkout coordination discovers nested roots and preserves unresolved-marker fallback: ${marker}`, { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-checkout-common-fallback-"));
  const repo = join(root, "repo");
  const journal = new RefDeletionLockJournal(join(root, "locks"), "runner");
  try {
    await initRepo(repo);
    const nested = marker === "nested" ? join(repo, "nested") : repo;
    if (marker === "nested") mkdirSync(nested);
    else {
      renameSync(join(repo, ".git"), join(root, "git-dir"));
      symlinkSync(join(root, "git-dir"), join(repo, ".git"), "dir");
    }
    const keys: string[] = [];
    const run = journal.runGitStep.bind(journal);
    journal.runGitStep = (key, operation, signal) => {
      keys.push(realpathSync(key));
      return run(key, operation, signal);
    };
    const created = await createRequestedWorktree(nested, "s_nested", { baseRef: "HEAD", branch: "fix/nested" },
      { dataDir: join(root, "data"), refDeletionLocks: journal });
    assert.equal((await git(created.path, "symbolic-ref", "--short", "HEAD")).trim(), "fix/nested");
    const common = realpathSync(join(repo, ".git"));
    assert.deepEqual(keys, marker === "nested" ? [common, common] : [common],
      "nested registration coordinates; unsupported markers keep Git's fallback and linked checkout still coordinates");
  } finally {
    await journal.drain(1000);
    rmSync(root, { recursive: true, force: true });
  }
});
}

test("requestWorktree reuses post-setup dirty tree in activation with a single add/write-tree pass", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-dirty-setup-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    writeFileSync(
      join(repo, ".wollipog.json"),
      JSON.stringify({
        version: 1,
        setup: [{
          name: "Write output",
          command: [process.execPath, "-e", "require('node:fs').writeFileSync('setup-output.txt', 'generated\\n')"],
          timeoutSeconds: 15,
        }],
      }),
    );
    await git(repo, "add", ".wollipog.json");
    await git(repo, "commit", "-qm", "add setup config");
    const headCommit = (await git(repo, "rev-parse", "HEAD")).trim();

    const harness = createSessionHarness(root, repo);
    manager = harness.manager;
    const loaded = await loadWorktreeSetupConfig({ kind: "native" }, repo, headCommit);
    assert.ok(loaded);
    await (manager as unknown as { worktreeSetupTrust: { approve: (repoPath: string, hash: string) => Promise<void> } })
      .worktreeSetupTrust.approve(repo, loaded.hash);

    const calls = spyGitExecFile(t);
    const created = await manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/dirty-setup" });
    const baseTree = harness.store.readMeta(harness.sessionId)?.lastTurnBaseTree;
    const headTree = (await git(created.worktree.path, "rev-parse", "HEAD^{tree}")).trim();

    assert.ok(baseTree);
    assert.notEqual(baseTree, headTree, "dirty setup output must produce a distinct snapshot tree");
    assert.equal(await git(created.worktree.path, "show", `${baseTree}:setup-output.txt`), "generated\n");
    assert.equal(calls.filter((args) => args[0] === "write-tree").length, 1, "dirty setup tree must be written once and reused during activation");
    assert.equal(calls.filter((args) => args[0] === "add" && args[1] === "-A").length, 1, "dirty setup tree must run one add -A pass");
    assert.equal(calls.filter((args) => args[0] === "add" && args[1] === "-u").length, 0, "seeded index with restored mtime skips redundant add -u pass");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("captureWorktreeTree fast-paths clean trees while preserving racy-clean, untracked-config, and force-added-ignored accuracy", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-tree-"));
  const repo = join(root, "repo");
  try {
    await initRepo(repo);
    await git(repo, "config", "core.trustctime", "false");
    const headTree = (await git(repo, "rev-parse", "HEAD^{tree}")).trim();
    const indexBefore = readFileSync(join(repo, ".git", "index"));

    const calls = spyGitExecFile(t);
    const cleanTree = await captureWorktreeTree(repo);
    assert.equal(cleanTree, headTree);
    assert.equal(calls.filter((args) => args[0] === "add" || args[0] === "write-tree").length, 0);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), indexBefore, "clean fast path leaves real index untouched");

    // Racy-clean same-second, same-size rewrite must still be detected by the clean check.
    const racyTime = new Date(1_700_000_000_000);
    const trackedPath = join(repo, "tracked.txt");
    utimesSync(trackedPath, racyTime, racyTime);
    await git(repo, "update-index", "--refresh");
    utimesSync(join(repo, ".git", "index"), racyTime, racyTime);
    writeFileSync(trackedPath, "MODIFIED\n"); // exact same 9-byte length as "baseline\n"
    utimesSync(trackedPath, racyTime, racyTime);

    const racyTree = await captureWorktreeTree(repo);
    assert.notEqual(racyTree, headTree);
    assert.equal(await git(repo, "show", `${racyTree}:tracked.txt`), "MODIFIED\n");
    await git(repo, "checkout", "--", "tracked.txt");

    // User config `status.showUntrackedFiles=no` must not hide untracked files from captureWorktreeTree.
    await git(repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(repo, "untracked.txt"), "hello\n");
    const untrackedTree = await captureWorktreeTree(repo);
    assert.notEqual(untrackedTree, headTree);
    assert.equal(await git(repo, "show", `${untrackedTree}:untracked.txt`), "hello\n");
    rmSync(join(repo, "untracked.txt"));
    await git(repo, "config", "--unset", "status.showUntrackedFiles");

    // Force-added ignored file staged in index must stay in the snapshot.
    writeFileSync(join(repo, "ignored.log"), "secret\n");
    await git(repo, "add", "-f", "ignored.log");
    const ignoredStagedTree = await captureWorktreeTree(repo);
    assert.notEqual(ignoredStagedTree, headTree);
    assert.equal(await git(repo, "show", `${ignoredStagedTree}:ignored.log`), "secret\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fetchRemoteDefaultBase skips redundant git fetch when tracking ref matches advertised OID and fetches on updates", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-fetch-skip-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const clone = join(root, "clone");
  try {
    await execGit(["init", "--bare", "-q", "--initial-branch=main", origin]);
    await initRepo(seed);
    await git(seed, "remote", "add", "origin", origin);
    await git(seed, "push", "-q", "origin", "main");
    await execGit(["clone", "-q", origin, clone]);

    assert.equal(await readRepositoryDefaultBranch(clone), "main");

    // Already up to date: ls-remote sees exact local OID, so `git fetch` is skipped.
    const calls = spyGitExecFile(t);
    const phases: string[] = [];
    const upToDate = await fetchRemoteDefaultBase(clone, { onProgress: (phase) => phases.push(phase) });
    assert.deepEqual(upToDate, { ref: "origin/main", branch: "main" });
    assert.deepEqual(phases, ["resolving_remote", "fetching_remote"]);
    assert.equal(calls.filter((args) => args[0] === "ls-remote").length, 1);
    assert.equal(calls.filter((args) => args[0] === "fetch").length, 0, "must skip git fetch when tracking ref already matches advertised OID");

    // Remote advances on main: must run `git fetch` and advance refs/remotes/origin/main.
    writeFileSync(join(seed, "tracked.txt"), "upstream commit\n");
    await git(seed, "add", "tracked.txt");
    await git(seed, "commit", "-qm", "upstream advance");
    await git(seed, "push", "-q", "origin", "main");
    const newMainOid = (await git(seed, "rev-parse", "HEAD")).trim();

    calls.length = 0;
    const updated = await fetchRemoteDefaultBase(clone);
    assert.deepEqual(updated, { ref: "origin/main", branch: "main" });
    assert.equal(calls.filter((args) => args[0] === "fetch").length, 1, "must fetch when remote tip advanced");
    assert.equal((await git(clone, "rev-parse", "refs/remotes/origin/main")).trim(), newMainOid);

    // Remote switches default branch to a branch without a local tracking ref: must fetch it.
    await git(seed, "checkout", "-qb", "release");
    writeFileSync(join(seed, "tracked.txt"), "release commit\n");
    await git(seed, "add", "tracked.txt");
    await git(seed, "commit", "-qm", "release branch");
    await git(seed, "push", "-q", "origin", "release");
    await execGit(["-C", origin, "symbolic-ref", "HEAD", "refs/heads/release"]);
    const releaseOid = (await git(seed, "rev-parse", "HEAD")).trim();

    calls.length = 0;
    const switched = await fetchRemoteDefaultBase(clone);
    assert.deepEqual(switched, { ref: "origin/release", branch: "release" });
    assert.equal(calls.filter((args) => args[0] === "fetch").length, 1, "must fetch when default branch has no local tracking ref");
    assert.equal((await git(clone, "rev-parse", "refs/remotes/origin/release")).trim(), releaseOid);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("captureRollbackSnapshotDetails streams multi-chunk admin files asynchronously and detects edits", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-admin-stream-"));
  const repo = join(root, "repo");
  try {
    await initRepo(repo);
    const gitDir = (await git(repo, "rev-parse", "--absolute-git-dir")).trim();
    const largeAdminFile = join(gitDir, "large-rollback-fixture");
    // > 192 KiB forces multiple 64 KiB streaming chunks in adminDirectoryDigest.
    const payload = Buffer.alloc(200 * 1024, 0x41);
    writeFileSync(largeAdminFile, payload);

    const details = await captureRollbackSnapshotDetails(repo);
    assert.ok(details);
    assert.equal(details.snapshot, await captureRollbackSnapshot(repo));
    assert.ok(details.snapshot.startsWith(`${details.head}:${details.tree}:`));
    assert.deepEqual(await worktreeRollbackWork(repo, details.snapshot), { state: "unchanged" });

    // Flip a single byte in the final chunk of the multi-chunk admin file.
    payload[payload.length - 1] = 0x42;
    writeFileSync(largeAdminFile, payload);
    assert.equal((await worktreeRollbackWork(repo, details.snapshot)).state, "changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeRollbackWork detects staged-only index edits made while dirty tree capture runs", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-rollback-race-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "linked", wt);
    writeFileSync(join(wt, "setup-output.txt"), "created by setup\n");
    const stagedOid = (await execGit(["hash-object", "-w", "--stdin"], { cwd: wt, input: "staged only content\n" })).trim();
    const recorded = await captureRollbackSnapshot(wt);
    assert.ok(recorded);

    let stagedDuringAdd = false;
    const wrapped = ((
      file: string,
      args?: readonly string[] | ExecFileOptions | ((...cbArgs: unknown[]) => void),
      options?: ExecFileOptions | ((...cbArgs: unknown[]) => void),
      callback?: (...cbArgs: unknown[]) => void,
    ) => {
      if (file === "git" && Array.isArray(args) && args[0] === "add" && args[1] === "-A" && !stagedDuringAdd) {
        stagedDuringAdd = true;
        const cb = (typeof callback === "function" ? callback : typeof options === "function" ? options : undefined) as ((...cbArgs: unknown[]) => void) | undefined;
        const opts = (typeof options === "object" ? options : {}) as ExecFileOptions;
        void git(wt, "update-index", "--cacheinfo", `100644,${stagedOid},tracked.txt`).then(
          () => realExecFile(file, args, opts, cb as never),
          (err) => cb?.(err, "", ""),
        );
        return { stdin: null } as ChildProcess;
      }
      if (Array.isArray(args)) {
        if (typeof options === "function") return realExecFile(file, args, options as never);
        return realExecFile(file, args, options as ExecFileOptions, callback as never);
      }
      if (typeof args === "function") return realExecFile(file, args as never);
      return realExecFile(file, args as ExecFileOptions, options as never);
    }) as typeof childProcess.execFile;
    t.mock.method(childProcess, "execFile", wrapped);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const result = await worktreeRollbackWork(wt, recorded);
    assert.equal(stagedDuringAdd, true);
    assert.equal(result.state, "changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requestWorktree rejects activation when the newly created checkout disappears before commit", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-vanished-wt-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;

    let removed = false;
    const origActivate = (manager as unknown as {
      activateWorktreeWithNotice: (...args: unknown[]) => Promise<unknown>;
    }).activateWorktreeWithNotice.bind(manager);
    (manager as unknown as {
      activateWorktreeWithNotice: (...args: unknown[]) => Promise<unknown>;
    }).activateWorktreeWithNotice = async (...args: unknown[]) => {
      if (!removed) {
        const worktree = args[1] as { path: string };
        await git(repo, "worktree", "remove", "--force", worktree.path);
        removed = true;
      }
      return origActivate(...args);
    };
    t.after(() => { manager?.shutdownAll(); });

    await assert.rejects(
      manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/vanished-during-activate" }),
    );
    assert.equal(removed, true);
    assert.equal(harness.store.readMeta(harness.sessionId)?.worktreePath, null);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fetchRemoteDefaultBase shares the fetching_remote deadline across tracking-ref probe and fallback fetch", async (t) => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const fullOid = "a".repeat(40);
  const mocked = ((
    _file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    queueMicrotask(() => {
      if (args[0] === "ls-remote") {
        elapsed += 90;
        callback(null, `ref: refs/heads/main\tHEAD\n${fullOid}\tHEAD\n`, "");
        return;
      }
      const timeout = Number(options.timeout ?? 0);
      elapsed += args.includes("rev-parse") ? Math.min(40, timeout) : timeout;
      callback(new Error("Git command timed out"), "", "");
    });
    return { stdin: null } as ChildProcess;
  }) as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", mocked);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await assert.rejects(fetchRemoteDefaultBase("/repo", {}, "origin", { attempts: 1, stepMs: 100 }));
  assert.ok(elapsed <= 200, `combined lookup + probe + fetch deadline exceeded at ${elapsed} ms`);
});

test("readRepositoryDefaultBranch ignores symbolic descendants of refs/remotes/<remote>/HEAD", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-head-descendant-"));
  const repo = join(root, "repo");
  try {
    await initRepo(repo);
    await git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD/alias", "refs/remotes/origin/main");
    assert.equal(await readRepositoryDefaultBranch(repo), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("captureRollbackSnapshot does not emit unhandledRejection when rev-parse/admin digest fails before ls-files settles", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-no-unhandled-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });

  const oid = "a".repeat(40);
  const mocked = ((
    _file: string,
    args: readonly string[],
    _options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (args[0] === "ls-files") {
      setTimeout(() => callback(null, "H tracked.txt\n", ""), 80);
    } else if (args[0] === "rev-parse") {
      queueMicrotask(() => callback(
        null,
        args.includes("HEAD") ? `${join(root, "missing-git-dir")}\n${oid}\n` : `${join(root, "missing-git-dir")}\n`,
        "",
      ));
    } else {
      queueMicrotask(() => callback(null, "", ""));
    }
    return { stdin: null } as ChildProcess;
  }) as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", mocked);
  syncBuiltinESMExports();

  await assert.rejects(captureRollbackSnapshot(root));
  assert.deepEqual(unhandled, [], "snapshot failures must not escape as unhandled rejections");
});

test("failed activation rollback preserves a worktree when a staged-only edit lands during initial dirty post-setup capture", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-baseline-race-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    writeFileSync(
      join(repo, ".wollipog.json"),
      JSON.stringify({
        version: 1,
        setup: [{
          name: "Write output",
          command: [process.execPath, "-e", "require('node:fs').writeFileSync('setup-output.txt', 'generated\\n')"],
          timeoutSeconds: 15,
        }],
      }),
    );
    await git(repo, "add", ".wollipog.json");
    await git(repo, "commit", "-qm", "add setup config");
    const headCommit = (await git(repo, "rev-parse", "HEAD")).trim();

    const harness = createSessionHarness(root, repo);
    manager = harness.manager;
    const loaded = await loadWorktreeSetupConfig({ kind: "native" }, repo, headCommit);
    assert.ok(loaded);
    await (manager as unknown as { worktreeSetupTrust: { approve: (repoPath: string, hash: string) => Promise<void> } })
      .worktreeSetupTrust.approve(repo, loaded.hash);

    const stagedOid = (await execGit(["hash-object", "-w", "--stdin"], { cwd: repo, input: "staged after setup\n" })).trim();

    let createdPath: string | undefined;
    let injected = false;
    const wrapped = ((
      file: string,
      args?: readonly string[] | ExecFileOptions | ((...cbArgs: unknown[]) => void),
      options?: ExecFileOptions | ((...cbArgs: unknown[]) => void),
      callback?: (...cbArgs: unknown[]) => void,
    ) => {
      const cwd = Array.isArray(args) && typeof options === "object" && options ? String(options.cwd ?? "") : "";
      if (file === "git" && Array.isArray(args) && args[0] === "add" && args[1] === "-A" && cwd && cwd !== repo && !injected) {
        createdPath = cwd;
        injected = true;
        const cb = (typeof callback === "function" ? callback : typeof options === "function" ? options : undefined) as ((...cbArgs: unknown[]) => void) | undefined;
        const opts = (typeof options === "object" ? options : {}) as ExecFileOptions;
        void git(cwd, "update-index", "--cacheinfo", `100644,${stagedOid},tracked.txt`).then(
          () => realExecFile(file, args, opts, cb as never),
          (err) => cb?.(err, "", ""),
        );
        return { stdin: null } as ChildProcess;
      }
      if (Array.isArray(args)) {
        if (typeof options === "function") return realExecFile(file, args, options as never);
        return realExecFile(file, args, options as ExecFileOptions, callback as never);
      }
      if (typeof args === "function") return realExecFile(file, args as never);
      return realExecFile(file, args as ExecFileOptions, options as never);
    }) as typeof childProcess.execFile;
    t.mock.method(childProcess, "execFile", wrapped);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    await assert.rejects(
      manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/baseline-stage-race" }, (phase) => {
        if (phase !== "activating") return;
        harness.store.patchMeta(harness.sessionId, {
          providerHistoryBlock: {
            version: 1,
            reason: "oversized_tool_call",
            detectedAt: Date.now(),
            detail: { field: "arguments" },
          },
        });
      }),
      /quarantined/u,
    );

    assert.equal(injected, true);
    assert.ok(createdPath, "worktree path was captured during post-setup add -A");
    const stagedLine = (await git(createdPath, "ls-files", "--stage", "tracked.txt")).trim();
    assert.ok(stagedLine.includes(stagedOid), `worktree must survive rollback with staged blob intact, got: ${stagedLine}`);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed activation rollback preserves a worktree when a staged-only edit lands right after clean status completes", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-clean-stage-race-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;
    const stagedOid = (await execGit(["hash-object", "-w", "--stdin"], { cwd: repo, input: "staged after clean status\n" })).trim();

    let createdPath: string | undefined;
    let injected = false;
    const wrapped = ((
      file: string,
      args?: readonly string[] | ExecFileOptions | ((...cbArgs: unknown[]) => void),
      options?: ExecFileOptions | ((...cbArgs: unknown[]) => void),
      callback?: (...cbArgs: unknown[]) => void,
    ) => {
      const cwd = Array.isArray(args) && typeof options === "object" && options ? String(options.cwd ?? "") : "";
      if (file === "git" && Array.isArray(args) && args.includes("status") && cwd && cwd !== repo && !injected) {
        createdPath = cwd;
        injected = true;
        const cb = (typeof callback === "function" ? callback : typeof options === "function" ? options : undefined) as ((...cbArgs: unknown[]) => void) | undefined;
        const opts = (typeof options === "object" ? options : {}) as ExecFileOptions;
        return realExecFile(file, args, opts, (error, stdout, stderr) => {
          if (error) {
            cb?.(error, stdout, stderr);
            return;
          }
          // Inject the staged-only edit AFTER clean `git status` finishes and BEFORE delivering its callback.
          void git(cwd, "update-index", "--cacheinfo", `100644,${stagedOid},tracked.txt`).then(
            () => cb?.(null, stdout, stderr),
            (stageErr) => cb?.(stageErr, stdout, stderr),
          );
        });
      }
      if (Array.isArray(args)) {
        if (typeof options === "function") return realExecFile(file, args, options as never);
        return realExecFile(file, args, options as ExecFileOptions, callback as never);
      }
      if (typeof args === "function") return realExecFile(file, args as never);
      return realExecFile(file, args as ExecFileOptions, options as never);
    }) as typeof childProcess.execFile;
    t.mock.method(childProcess, "execFile", wrapped);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    await assert.rejects(
      manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/clean-stage-race" }, (phase) => {
        if (phase !== "activating") return;
        harness.store.patchMeta(harness.sessionId, {
          providerHistoryBlock: {
            version: 1,
            reason: "oversized_tool_call",
            detectedAt: Date.now(),
            detail: { field: "arguments" },
          },
        });
      }),
      /quarantined/u,
    );

    assert.equal(injected, true);
    assert.ok(createdPath);
    const stagedLine = (await git(createdPath, "ls-files", "--stage", "tracked.txt")).trim();
    assert.ok(stagedLine.includes(stagedOid), `worktree must survive rollback with staged blob intact, got: ${stagedLine}`);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("requestWorktree rejects activation of a replacement checkout at the same path and leaves it intact", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-replaced-wt-"));
  const repo = join(root, "repo");
  const movedAside = join(root, "moved-original");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;

    let replacedPath: string | undefined;
    const origActivate = (manager as unknown as {
      activateWorktreeWithNotice: (...args: unknown[]) => Promise<unknown>;
    }).activateWorktreeWithNotice.bind(manager);
    (manager as unknown as {
      activateWorktreeWithNotice: (...args: unknown[]) => Promise<unknown>;
    }).activateWorktreeWithNotice = async (...args: unknown[]) => {
      if (!replacedPath) {
        const worktree = args[1] as { path: string };
        await git(repo, "worktree", "move", worktree.path, movedAside);
        await git(repo, "worktree", "add", "-qb", "fix/replacement-branch", worktree.path, "HEAD");
        writeFileSync(join(worktree.path, "replacement-marker.txt"), "keep me\n");
        replacedPath = worktree.path;
      }
      return origActivate(...args);
    };

    await assert.rejects(
      manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/original-branch" }),
    );

    assert.ok(replacedPath);
    assert.equal(harness.store.readMeta(harness.sessionId)?.worktreePath, null, "session must not commit replacement checkout");
    assert.equal((await git(replacedPath, "rev-parse", "--abbrev-ref", "HEAD")).trim(), "fix/replacement-branch");
    assert.equal(readFileSync(join(replacedPath, "replacement-marker.txt"), "utf8"), "keep me\n");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("requestWorktree rejects native activation when HEAD advances on the requested branch before commit", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-head-moved-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;

    let committedPath: string | undefined;
    let newCommitOid: string | undefined;
    const origActivate = (manager as unknown as {
      activateWorktreeWithNotice: (...args: unknown[]) => Promise<unknown>;
    }).activateWorktreeWithNotice.bind(manager);
    (manager as unknown as {
      activateWorktreeWithNotice: (...args: unknown[]) => Promise<unknown>;
    }).activateWorktreeWithNotice = async (...args: unknown[]) => {
      if (!committedPath) {
        const worktree = args[1] as { path: string };
        writeFileSync(join(worktree.path, "tracked.txt"), "user commit before activate\n");
        await git(worktree.path, "add", "tracked.txt");
        await git(worktree.path, "commit", "-qm", "intervening user commit");
        newCommitOid = (await git(worktree.path, "rev-parse", "HEAD")).trim();
        committedPath = worktree.path;
      }
      return origActivate(...args);
    };

    await assert.rejects(
      manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/head-moved" }),
      /moved HEAD before activation/u,
    );
    assert.ok(committedPath);
    assert.equal(harness.store.readMeta(harness.sessionId)?.worktreePath, null, "stale cached tree must not be committed");
    assert.equal((await git(committedPath, "rev-parse", "HEAD")).trim(), newCommitOid, "intervening commit must survive rollback");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent falls back to Git when HEAD uses the reftable placeholder", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-reftable-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "fix/reftable-sim", wt);
    const gitDir = (await git(wt, "rev-parse", "--absolute-git-dir")).trim();
    const head = (await git(wt, "rev-parse", "HEAD")).trim();
    const proof = "proof-reftable";
    await git(wt, "update-ref", `refs/worktree/wollipog-rollback/${proof}`, "HEAD");

    // Simulate reftable's on-disk placeholder HEAD while mocking Git's rev-parse answers so the
    // test runs identically on Git builds both with and without native reftable support.
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/.invalid\n");
    const mocked = ((
      _file: string,
      args: readonly string[],
      _options: ExecFileOptions,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      queueMicrotask(() => {
        if (args.includes("--symbolic-full-name")) {
          callback(null, `${wt}\n${gitDir}\nrefs/heads/fix/reftable-sim\n`, "");
        } else if (args[0] === "for-each-ref") {
          callback(null, `refs/worktree/wollipog-rollback/${proof}\n`, "");
        } else {
          callback(null, `${head}\n`, "");
        }
      });
      return { stdin: null } as ChildProcess;
    }) as typeof childProcess.execFile;
    t.mock.method(childProcess, "execFile", mocked);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    await verifyWorktreeCheckoutPresent(wt, {
      gitDir,
      head,
      branch: "fix/reftable-sim",
      rollbackProof: proof,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent waits for sibling WSL probe to settle before rejecting", async (t) => {
  let releaseSibling!: () => void;
  const siblingGate = new Promise<void>((resolve) => { releaseSibling = resolve; });
  let siblingSettled = false;

  const mocked = ((
    _file: string,
    args: readonly string[],
    _options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (args.includes("--symbolic-full-name")) {
      void siblingGate.then(() => {
        siblingSettled = true;
        callback(null, "/wt\n/repo/.git/worktrees/wt\nrefs/heads/fix/wsl\n", "");
      });
    } else {
      queueMicrotask(() => callback(new Error("proof ref missing"), "", ""));
    }
    return { stdin: null } as ChildProcess;
  }) as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", mocked);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  let rejected = false;
  const pending = verifyWorktreeCheckoutPresent(
    "/wt",
    { gitDir: "/repo/.git/worktrees/wt", head: "a".repeat(40), branch: "fix/wsl", rollbackProof: "p1" },
    { context: { kind: "wsl", distro: "Ubuntu" } },
  ).catch(() => { rejected = true; });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(rejected, false, "must not reject before sibling WSL probe settles");
  assert.equal(siblingSettled, false);

  releaseSibling();
  await pending;
  assert.equal(siblingSettled, true);
  assert.equal(rejected, true);
});

test("fetchRemoteDefaultBase caps a timed-out tracking-ref probe so fallback git fetch still runs within budget", async (t) => {
  let elapsed = 0;
  let fetchCalled = 0;
  t.mock.method(performance, "now", () => elapsed);
  const fullOid = "b".repeat(40);
  const mocked = ((
    _file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    queueMicrotask(() => {
      if (args[0] === "ls-remote") {
        elapsed += 90;
        callback(null, `ref: refs/heads/main\tHEAD\n${fullOid}\tHEAD\n`, "");
        return;
      }
      if (args[0] === "rev-parse") {
        const timeout = Number(options.timeout ?? 0);
        elapsed += timeout;
        callback(new Error("Git command timed out"), "", "");
        return;
      }
      if (args[0] === "fetch") {
        fetchCalled += 1;
        callback(null, "", "");
        return;
      }
      callback(new Error(`unexpected git call: ${args.join(" ")}`), "", "");
    });
    return { stdin: null } as ChildProcess;
  }) as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", mocked);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const result = await fetchRemoteDefaultBase("/repo", {}, "origin", { attempts: 1, stepMs: 100 });
  assert.deepEqual(result, { ref: "origin/main", branch: "main" });
  assert.equal(fetchCalled, 1, "fallback git fetch must run after a timed-out local tracking-ref probe");
  assert.ok(elapsed <= 200, `combined lookup + probe + fetch budget exceeded at ${elapsed} ms`);
});

test("requestWorktree does not pair clean status from commit A with commit B's tree when branch moves mid-snapshot", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-split-head-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    await initRepo(repo);
    const commitA = (await git(repo, "rev-parse", "HEAD")).trim();
    const treeA = (await git(repo, "rev-parse", "HEAD^{tree}")).trim();
    writeFileSync(join(repo, "tracked.txt"), "commit B content\n");
    await git(repo, "add", "tracked.txt");
    await git(repo, "commit", "-qm", "commit B");
    const commitB = (await git(repo, "rev-parse", "HEAD")).trim();
    const treeB = (await git(repo, "rev-parse", "HEAD^{tree}")).trim();
    assert.notEqual(treeA, treeB);

    const harness = createSessionHarness(root, repo);
    manager = harness.manager;

    // Gate the snapshot's `rev-parse --absolute-git-dir HEAD HEAD^{tree}` until clean `status`
    // finishes on commit A and we advance the branch ref in the primary repo to commit B.
    let releaseRevParse!: () => void;
    const revParseGate = new Promise<void>((resolve) => { releaseRevParse = resolve; });
    let intercepted = false;
    const wrapped = ((
      file: string,
      args?: readonly string[] | ExecFileOptions | ((...cbArgs: unknown[]) => void),
      options?: ExecFileOptions | ((...cbArgs: unknown[]) => void),
      callback?: (...cbArgs: unknown[]) => void,
    ) => {
      const cwd = Array.isArray(args) && typeof options === "object" && options ? String(options.cwd ?? "") : "";
      const cb = (typeof callback === "function" ? callback : typeof options === "function" ? options : undefined) as ((...cbArgs: unknown[]) => void) | undefined;
      const opts = (typeof options === "object" ? options : {}) as ExecFileOptions;
      if (file === "git" && Array.isArray(args) && cwd && cwd !== repo && !intercepted &&
          args[0] === "rev-parse" && args[1] === "--absolute-git-dir" && args[2] === "HEAD") {
        void revParseGate.then(() => realExecFile(file, args, opts, cb as never));
        return { stdin: null } as ChildProcess;
      }
      if (file === "git" && Array.isArray(args) && cwd && cwd !== repo && !intercepted && args.includes("status")) {
        intercepted = true;
        return realExecFile(file, args, opts, (error, stdout, stderr) => {
          if (error) {
            releaseRevParse();
            cb?.(error, stdout, stderr);
            return;
          }
          void git(repo, "update-ref", "refs/heads/fix/split-head", commitB).then(
            () => {
              releaseRevParse();
              cb?.(null, stdout, stderr);
            },
            (err) => {
              releaseRevParse();
              cb?.(err, stdout, stderr);
            },
          );
        });
      }
      if (Array.isArray(args)) {
        if (typeof options === "function") return realExecFile(file, args, options as never);
        return realExecFile(file, args, options as ExecFileOptions, callback as never);
      }
      if (typeof args === "function") return realExecFile(file, args as never);
      return realExecFile(file, args as ExecFileOptions, options as never);
    }) as typeof childProcess.execFile;
    t.mock.method(childProcess, "execFile", wrapped);
    syncBuiltinESMExports();
    t.after(() => {
      releaseRevParse?.();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const created = await manager.requestWorktree(harness.sessionId, { baseRef: commitA, branch: "fix/split-head" });
    assert.equal(intercepted, true);
    const savedBaseTree = harness.store.readMeta(harness.sessionId)?.lastTurnBaseTree;
    assert.equal(savedBaseTree, treeA, "activation must save commit A's actual working files, never commit B's tree");
    assert.equal(readFileSync(join(created.worktree.path, "tracked.txt"), "utf8"), "baseline\n");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent rejects a shared tag matching the rollback proof ref name", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-shared-tag-proof-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "fix/tag-proof", wt);
    const gitDir = (await git(wt, "rev-parse", "--absolute-git-dir")).trim();
    const head = (await git(wt, "rev-parse", "HEAD")).trim();
    const token = "shared-tag-token";
    // Create ONLY a shared tag whose short name equals the per-worktree proof ref path (no real
    // per-worktree proof exists in `refs/worktree/wollipog-rollback/<token>`).
    await git(repo, "tag", `refs/worktree/wollipog-rollback/${token}`, "HEAD");

    await assert.rejects(
      verifyWorktreeCheckoutPresent(wt, {
        gitDir,
        head,
        branch: "fix/tag-proof",
        rollbackProof: token,
      }),
      /changed before activation/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent fails promptly instead of hanging when a ref path is replaced by a FIFO", { skip: !HAVE_GIT || process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-fifo-proof-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "fix/fifo-proof", wt);
    const gitDir = (await git(wt, "rev-parse", "--absolute-git-dir")).trim();
    const head = (await git(wt, "rev-parse", "HEAD")).trim();
    const token = "fifo-token";
    await git(wt, "update-ref", `refs/worktree/wollipog-rollback/${token}`, "HEAD");
    const proofFile = join(gitDir, "refs", "worktree", "wollipog-rollback", token);
    rmSync(proofFile);
    await new Promise<void>((resolve, reject) => {
      realExecFile("mkfifo", [proofFile], (error) => (error ? reject(error) : resolve()));
    });

    const outcome = await Promise.race([
      verifyWorktreeCheckoutPresent(wt, {
        gitDir,
        head,
        branch: "fix/fifo-proof",
        rollbackProof: token,
      }).then(() => "resolved" as const, () => "rejected" as const),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 2_000)),
    ]);
    assert.equal(outcome, "rejected", "FIFO in place of rollback proof must fail promptly without hanging");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clean fast path resolves tree from the immutable commit OID rather than mutable HEAD^{tree}", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-immutable-tree-"));
  const repo = join(root, "repo");
  try {
    await initRepo(repo);
    const headOid = (await git(repo, "rev-parse", "HEAD")).trim();
    const expectedTree = (await git(repo, "rev-parse", `${headOid}^{tree}`)).trim();
    const calls = spyGitExecFile(t);

    const tree = await captureWorktreeTree(repo);
    assert.equal(tree, expectedTree);
    assert.equal(calls.some((args) => args.includes("HEAD^{tree}")), false, "must never resolve mutable HEAD^{tree}");
    assert.equal(calls.some((args) => args.includes(`${headOid}^{tree}`)), true, "must resolve tree from immutable commit OID");

    calls.length = 0;
    const details = await captureRollbackSnapshotDetails(repo);
    assert.ok(details);
    assert.equal(details.tree, expectedTree);
    assert.equal(calls.some((args) => args.includes("HEAD^{tree}")), false, "rollback snapshot must never resolve mutable HEAD^{tree}");
    assert.equal(calls.some((args) => args.includes(`${headOid}^{tree}`)), true, "rollback snapshot must resolve tree from immutable commit OID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent fails promptly when a symbolic branch resolves to a FIFO target", { skip: !HAVE_GIT || process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-sym-fifo-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "fix/sym-fifo", wt);
    const gitDir = (await git(wt, "rev-parse", "--absolute-git-dir")).trim();
    const head = (await git(wt, "rev-parse", "HEAD")).trim();
    await git(repo, "symbolic-ref", "refs/heads/fix/sym-fifo", "refs/heads/main");
    const targetRefFile = join(repo, ".git", "refs", "heads", "main");
    rmSync(targetRefFile);
    await new Promise<void>((resolve, reject) => {
      realExecFile("mkfifo", [targetRefFile], (error) => (error ? reject(error) : resolve()));
    });

    const outcome = await Promise.race([
      verifyWorktreeCheckoutPresent(wt, {
        gitDir,
        head,
        branch: "fix/sym-fifo",
      }).then(() => "resolved" as const, () => "rejected" as const),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 2_000)),
    ]);
    assert.equal(outcome, "rejected", "FIFO target behind symbolic branch must fail promptly without hanging");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent rejects a symlinked .git marker pointing to a saved marker file", { skip: !HAVE_GIT || process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-symlink-marker-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  const savedMarker = join(root, "saved-git-marker");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "fix/symlink-marker", wt);
    const gitDir = (await git(wt, "rev-parse", "--absolute-git-dir")).trim();
    const head = (await git(wt, "rev-parse", "HEAD")).trim();
    writeFileSync(savedMarker, readFileSync(join(wt, ".git"), "utf8"));
    rmSync(join(wt, ".git"));
    symlinkSync(savedMarker, join(wt, ".git"));

    await assert.rejects(
      verifyWorktreeCheckoutPresent(wt, { gitDir, head, branch: "fix/symlink-marker" }),
      /cannot be read as a regular file/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent rejects a symbolic branch alias pointing to another valid branch", { skip: !HAVE_GIT }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-sym-alias-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "fix/sym-alias", wt);
    const gitDir = (await git(wt, "rev-parse", "--absolute-git-dir")).trim();
    const head = (await git(wt, "rev-parse", "HEAD")).trim();
    await git(repo, "symbolic-ref", "refs/heads/fix/sym-alias", "refs/heads/main");

    await assert.rejects(
      verifyWorktreeCheckoutPresent(wt, { gitDir, head, branch: "fix/sym-alias" }),
      /non-direct ref|changed before activation/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clean fast path ignores git replace refs installed after status completes", { skip: !HAVE_GIT }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-replace-ref-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  try {
    await initRepo(repo);
    const commitA = (await git(repo, "rev-parse", "HEAD")).trim();
    const treeA = (await git(repo, "rev-parse", `${commitA}^{tree}`)).trim();
    writeFileSync(join(repo, "tracked.txt"), "commit-b\n");
    await git(repo, "commit", "-qam", "commit B");
    const commitB = (await git(repo, "rev-parse", "HEAD")).trim();
    await git(repo, "reset", "--hard", commitA);
    await git(repo, "worktree", "add", "-qb", "fix/replace-ref", wt, commitA);

    let replaceCount = 0;
    const wrapped = ((
      file: string,
      args?: readonly string[] | ExecFileOptions | ((err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void),
      options?: ExecFileOptions | ((err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void),
      callback?: (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void,
    ): ChildProcess => {
      if (file === "git" && Array.isArray(args) && args.includes("status")) {
        const opts = typeof options === "function" ? {} : (options ?? {});
        const cb = typeof options === "function" ? options : callback;
        return realExecFile(file, args, opts, (err, stdout, stderr) => {
          if (err) {
            cb?.(err, stdout, stderr);
            return;
          }
          replaceCount += 1;
          void git(repo, "replace", "-f", commitA, commitB).then(
            () => cb?.(null, stdout, stderr),
            (replaceErr) => cb?.(replaceErr, stdout, stderr),
          );
        });
      }
      if (Array.isArray(args)) {
        if (typeof options === "function") return realExecFile(file, args, options as never);
        return realExecFile(file, args, options as ExecFileOptions, callback as never);
      }
      if (typeof args === "function") return realExecFile(file, args as never);
      return realExecFile(file, args as ExecFileOptions, options as never);
    }) as typeof childProcess.execFile;
    t.mock.method(childProcess, "execFile", wrapped);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const tree = await captureWorktreeTree(wt);
    assert.equal(tree, treeA, "captureWorktreeTree must return commit A's unreplaced tree matching working files");

    await git(repo, "replace", "-d", commitA);
    const details = await captureRollbackSnapshotDetails(wt);
    assert.ok(details);
    assert.equal(details.tree, treeA, "captureRollbackSnapshotDetails must return commit A's unreplaced tree matching working files");
    assert.equal(replaceCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWorktreeCheckoutPresent rejects a .git marker renamed and symlinked after lstat when O_NOFOLLOW is unavailable", { skip: !HAVE_GIT || process.platform === "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-win-marker-toctou-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  const savedMarker = join(root, "saved-git-marker");
  try {
    await initRepo(repo);
    await git(repo, "worktree", "add", "-qb", "fix/marker-toctou", wt);
    const gitDir = (await git(wt, "rev-parse", "--absolute-git-dir")).trim();
    const head = (await git(wt, "rev-parse", "HEAD")).trim();
    const markerPath = join(wt, ".git");

    const realOpen = fsPromises.open;
    let swapped = false;
    t.mock.method(fsPromises, "open", (async (filePath: Parameters<typeof realOpen>[0], flags?: Parameters<typeof realOpen>[1], mode?: Parameters<typeof realOpen>[2]) => {
      let effectiveFlags = flags;
      if (String(filePath) === markerPath && !swapped) {
        swapped = true;
        // Simulate a same-inode rename + symlink swap between lstat and open on Windows (no O_NOFOLLOW).
        renameSync(markerPath, savedMarker);
        symlinkSync(savedMarker, markerPath);
        if (typeof effectiveFlags === "number") {
          effectiveFlags &= ~(constants.O_NOFOLLOW ?? 0);
        }
      }
      return realOpen(filePath, effectiveFlags, mode);
    }) as typeof realOpen);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    await assert.rejects(
      verifyWorktreeCheckoutPresent(wt, { gitDir, head, branch: "fix/marker-toctou" }),
      /cannot be read as a regular file/u,
    );
    assert.equal(swapped, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
