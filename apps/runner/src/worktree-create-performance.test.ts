import assert from "node:assert/strict";
import childProcess, { execFileSync, type ExecFileOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { captureWorktreeTree } from "./git-ops.js";
import { SessionManager } from "./session-manager.js";
import { SessionStore } from "./session-store.js";
import { loadWorktreeSetupConfig } from "./worktree-setup.js";
import {
  captureRollbackSnapshot,
  captureRollbackSnapshotDetails,
  fetchRemoteDefaultBase,
  readRepositoryDefaultBranch,
  worktreeRollbackWork,
} from "./worktree.js";

function haveGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function initRepo(dir: string): void {
  execFileSync("git", ["init", "-q", "--initial-branch=main", dir]);
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Wollipog Test");
  writeFileSync(join(dir, "tracked.txt"), "baseline\n");
  writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
  git(dir, "add", "tracked.txt", ".gitignore");
  git(dir, "commit", "-qm", "initial commit");
}

function spyGitExecFile(t: TestContext): string[][] {
  const calls: string[][] = [];
  const original = childProcess.execFile;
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
      if (typeof options === "function") return original(file, args, options as never);
      return original(file, args, options as ExecFileOptions, callback as never);
    }
    if (typeof args === "function") return original(file, args as never);
    return original(file, args as ExecFileOptions, options as never);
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

test("requestWorktree fast-paths clean trees and avoids duplicate tree capture during activation", { skip: !haveGit() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-clean-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;
    const calls = spyGitExecFile(t);

    const created = await manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/clean-fast-path" });
    const expectedTree = git(created.worktree.path, "rev-parse", "HEAD^{tree}").trim();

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

test("requestWorktree reuses post-setup dirty tree in activation with a single add/write-tree pass", { skip: !haveGit() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-dirty-setup-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    initRepo(repo);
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
    git(repo, "add", ".wollipog.json");
    git(repo, "commit", "-qm", "add setup config");
    const headCommit = git(repo, "rev-parse", "HEAD").trim();

    const harness = createSessionHarness(root, repo);
    manager = harness.manager;
    const loaded = await loadWorktreeSetupConfig({ kind: "native" }, repo, headCommit);
    assert.ok(loaded);
    await (manager as unknown as { worktreeSetupTrust: { approve: (repoPath: string, hash: string) => Promise<void> } })
      .worktreeSetupTrust.approve(repo, loaded.hash);

    const calls = spyGitExecFile(t);
    const created = await manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/dirty-setup" });
    const baseTree = harness.store.readMeta(harness.sessionId)?.lastTurnBaseTree;
    const headTree = git(created.worktree.path, "rev-parse", "HEAD^{tree}").trim();

    assert.ok(baseTree);
    assert.notEqual(baseTree, headTree, "dirty setup output must produce a distinct snapshot tree");
    assert.equal(git(created.worktree.path, "show", `${baseTree}:setup-output.txt`), "generated\n");
    assert.equal(calls.filter((args) => args[0] === "write-tree").length, 1, "dirty setup tree must be written once and reused during activation");
    assert.equal(calls.filter((args) => args[0] === "add" && args[1] === "-A").length, 1, "dirty setup tree must run one add -A pass");
    assert.equal(calls.filter((args) => args[0] === "add" && args[1] === "-u").length, 0, "seeded index with restored mtime skips redundant add -u pass");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("captureWorktreeTree fast-paths clean trees while preserving racy-clean, untracked-config, and force-added-ignored accuracy", { skip: !haveGit() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-tree-"));
  const repo = join(root, "repo");
  try {
    initRepo(repo);
    git(repo, "config", "core.trustctime", "false");
    const headTree = git(repo, "rev-parse", "HEAD^{tree}").trim();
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
    git(repo, "update-index", "--refresh");
    utimesSync(join(repo, ".git", "index"), racyTime, racyTime);
    writeFileSync(trackedPath, "MODIFIED\n"); // exact same 9-byte length as "baseline\n"
    utimesSync(trackedPath, racyTime, racyTime);

    const racyTree = await captureWorktreeTree(repo);
    assert.notEqual(racyTree, headTree);
    assert.equal(git(repo, "show", `${racyTree}:tracked.txt`), "MODIFIED\n");
    git(repo, "checkout", "--", "tracked.txt");

    // User config `status.showUntrackedFiles=no` must not hide untracked files from captureWorktreeTree.
    git(repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(repo, "untracked.txt"), "hello\n");
    const untrackedTree = await captureWorktreeTree(repo);
    assert.notEqual(untrackedTree, headTree);
    assert.equal(git(repo, "show", `${untrackedTree}:untracked.txt`), "hello\n");
    rmSync(join(repo, "untracked.txt"));
    git(repo, "config", "--unset", "status.showUntrackedFiles");

    // Force-added ignored file staged in index must stay in the snapshot.
    writeFileSync(join(repo, "ignored.log"), "secret\n");
    git(repo, "add", "-f", "ignored.log");
    const ignoredStagedTree = await captureWorktreeTree(repo);
    assert.notEqual(ignoredStagedTree, headTree);
    assert.equal(git(repo, "show", `${ignoredStagedTree}:ignored.log`), "secret\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fetchRemoteDefaultBase skips redundant git fetch when tracking ref matches advertised OID and fetches on updates", { skip: !haveGit() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-fetch-skip-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const clone = join(root, "clone");
  try {
    execFileSync("git", ["init", "--bare", "-q", "--initial-branch=main", origin]);
    initRepo(seed);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "push", "-q", "origin", "main");
    execFileSync("git", ["clone", "-q", origin, clone]);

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
    git(seed, "add", "tracked.txt");
    git(seed, "commit", "-qm", "upstream advance");
    git(seed, "push", "-q", "origin", "main");
    const newMainOid = git(seed, "rev-parse", "HEAD").trim();

    calls.length = 0;
    const updated = await fetchRemoteDefaultBase(clone);
    assert.deepEqual(updated, { ref: "origin/main", branch: "main" });
    assert.equal(calls.filter((args) => args[0] === "fetch").length, 1, "must fetch when remote tip advanced");
    assert.equal(git(clone, "rev-parse", "refs/remotes/origin/main").trim(), newMainOid);

    // Remote switches default branch to a branch without a local tracking ref: must fetch it.
    git(seed, "checkout", "-qb", "release");
    writeFileSync(join(seed, "tracked.txt"), "release commit\n");
    git(seed, "add", "tracked.txt");
    git(seed, "commit", "-qm", "release branch");
    git(seed, "push", "-q", "origin", "release");
    execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/release"]);
    const releaseOid = git(seed, "rev-parse", "HEAD").trim();

    calls.length = 0;
    const switched = await fetchRemoteDefaultBase(clone);
    assert.deepEqual(switched, { ref: "origin/release", branch: "release" });
    assert.equal(calls.filter((args) => args[0] === "fetch").length, 1, "must fetch when default branch has no local tracking ref");
    assert.equal(git(clone, "rev-parse", "refs/remotes/origin/release").trim(), releaseOid);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("captureRollbackSnapshotDetails streams multi-chunk admin files asynchronously and detects edits", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-admin-stream-"));
  const repo = join(root, "repo");
  try {
    initRepo(repo);
    const gitDir = git(repo, "rev-parse", "--absolute-git-dir").trim();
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

test("worktreeRollbackWork detects staged-only index edits made while dirty tree capture runs", { skip: !haveGit() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-rollback-race-"));
  const repo = join(root, "repo");
  const wt = join(root, "linked");
  const original = childProcess.execFile;
  try {
    initRepo(repo);
    git(repo, "worktree", "add", "-qb", "linked", wt);
    writeFileSync(join(wt, "setup-output.txt"), "created by setup\n");
    const stagedOid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: wt,
      input: "staged only content\n",
      encoding: "utf8",
    }).trim();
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
        git(wt, "update-index", "--cacheinfo", `100644,${stagedOid},tracked.txt`);
        stagedDuringAdd = true;
      }
      if (Array.isArray(args)) {
        if (typeof options === "function") return original(file, args, options as never);
        return original(file, args, options as ExecFileOptions, callback as never);
      }
      if (typeof args === "function") return original(file, args as never);
      return original(file, args as ExecFileOptions, options as never);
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

test("requestWorktree rejects activation when the newly created checkout disappears before commit", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-vanished-wt-"));
  const repo = join(root, "repo");
  let manager: SessionManager | undefined;
  try {
    initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;

    let removed = false;
    await assert.rejects(
      manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/vanished-during-activate" }, (phase) => {
        if (phase !== "activating" || removed) return;
        const listed = git(repo, "worktree", "list", "--porcelain");
        const wtPath = [...listed.matchAll(/^worktree (.+)$/gmu)].at(-1)?.[1]?.trim();
        assert.ok(wtPath && wtPath !== repo);
        git(repo, "worktree", "remove", "--force", wtPath);
        removed = true;
      }),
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
    return { stdin: null } as childProcess.ChildProcess;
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

test("readRepositoryDefaultBranch ignores symbolic descendants of refs/remotes/<remote>/HEAD", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-head-descendant-"));
  const repo = join(root, "repo");
  try {
    initRepo(repo);
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD/alias", "refs/remotes/origin/main");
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
      queueMicrotask(() => callback(null, `${join(root, "missing-git-dir")}\n${oid}\n${oid}\n`, ""));
    } else {
      queueMicrotask(() => callback(null, "", ""));
    }
    return { stdin: null } as childProcess.ChildProcess;
  }) as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", mocked);
  syncBuiltinESMExports();

  await assert.rejects(captureRollbackSnapshot(root));
  assert.deepEqual(unhandled, [], "snapshot failures must not escape as unhandled rejections");
});

test("failed activation rollback preserves a worktree when a staged-only edit lands during initial post-setup capture", { skip: !haveGit() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-baseline-race-"));
  const repo = join(root, "repo");
  const original = childProcess.execFile;
  let manager: SessionManager | undefined;
  try {
    initRepo(repo);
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
    git(repo, "add", ".wollipog.json");
    git(repo, "commit", "-qm", "add setup config");
    const headCommit = git(repo, "rev-parse", "HEAD").trim();

    const harness = createSessionHarness(root, repo);
    manager = harness.manager;
    const loaded = await loadWorktreeSetupConfig({ kind: "native" }, repo, headCommit);
    assert.ok(loaded);
    await (manager as unknown as { worktreeSetupTrust: { approve: (repoPath: string, hash: string) => Promise<void> } })
      .worktreeSetupTrust.approve(repo, loaded.hash);

    const stagedOid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "staged after setup\n",
      encoding: "utf8",
    }).trim();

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
        git(cwd, "update-index", "--cacheinfo", `100644,${stagedOid},tracked.txt`);
        injected = true;
      }
      if (Array.isArray(args)) {
        if (typeof options === "function") return original(file, args, options as never);
        return original(file, args, options as ExecFileOptions, callback as never);
      }
      if (typeof args === "function") return original(file, args as never);
      return original(file, args as ExecFileOptions, options as never);
    }) as typeof childProcess.execFile;
    t.mock.method(childProcess, "execFile", wrapped);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    // Quarantine the session at the activating phase so activation fails and triggers rollback.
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
    const stagedLine = git(createdPath, "ls-files", "--stage", "tracked.txt").trim();
    assert.ok(stagedLine.includes(stagedOid), `worktree must survive rollback with staged blob intact, got: ${stagedLine}`);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("requestWorktree rejects activation of a replacement checkout at the same path and leaves it intact", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-5226-replaced-wt-"));
  const repo = join(root, "repo");
  const movedAside = join(root, "moved-original");
  let manager: SessionManager | undefined;
  try {
    initRepo(repo);
    const harness = createSessionHarness(root, repo);
    manager = harness.manager;

    let replacedPath: string | undefined;
    await assert.rejects(
      manager.requestWorktree(harness.sessionId, { baseRef: "HEAD", branch: "fix/original-branch" }, (phase) => {
        if (phase !== "activating" || replacedPath) return;
        const listed = git(repo, "worktree", "list", "--porcelain");
        const wtPath = [...listed.matchAll(/^worktree (.+)$/gmu)].at(-1)?.[1]?.trim();
        assert.ok(wtPath && wtPath !== repo);
        git(repo, "worktree", "move", wtPath, movedAside);
        git(repo, "worktree", "add", "-qb", "fix/replacement-branch", wtPath, "HEAD");
        writeFileSync(join(wtPath, "replacement-marker.txt"), "keep me\n");
        replacedPath = wtPath;
      }),
    );

    assert.ok(replacedPath);
    assert.equal(harness.store.readMeta(harness.sessionId)?.worktreePath, null, "session must not commit replacement checkout");
    assert.equal(git(replacedPath, "rev-parse", "--abbrev-ref", "HEAD").trim(), "fix/replacement-branch");
    assert.equal(readFileSync(join(replacedPath, "replacement-marker.txt"), "utf8"), "keep me\n");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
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
    return { stdin: null } as childProcess.ChildProcess;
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
