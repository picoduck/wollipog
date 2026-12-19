/**
 * #5222: opening a session reads its Git status and then its summary. The summary names the status
 * read's local collection, and the runner reuses that exact collection instead of running the same
 * repository reads again — only while it is the same worktree and execution context, recent, and
 * untouched by a Git change this runner made. These tests count the runner's actual `git status`
 * invocations against a real repository and check that every reuse refusal reads fresh facts.
 */

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearGhPrCacheForTests,
  clearStatusCollectionsForTests,
  gitSummary,
  resetWorktreeIndex,
  runGitAction,
  setGitRunnerForTests,
  setStatusCollectionClockForTests,
  STATUS_COLLECTION_REUSE_MS,
  withGitExecutionContext,
} from "./git-ops.js";
import { initRepo } from "./git-test-repo.js";

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const GIT = gitAvailable();
const READ = { useWorktree: false } as const;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** A real repository with one committed file and one uncommitted edit, and a recording runner. */
function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "wollipog-status-collection-"));
  initRepo(repo);
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "baseline"]);
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  clearGhPrCacheForTests();
  clearStatusCollectionsForTests();
  let now = 1_000_000;
  setStatusCollectionClockForTests(() => now);
  const porcelainReads: string[] = [];
  setGitRunnerForTests(async (cwd, args) => {
    if (args.includes("status") && args.some((arg) => arg.startsWith("--porcelain"))) porcelainReads.push(cwd);
    return execFileSync("git", args, { cwd, encoding: "utf8" });
  });
  t.after(() => {
    setGitRunnerForTests();
    setStatusCollectionClockForTests();
    clearStatusCollectionsForTests();
    rmSync(repo, { recursive: true, force: true });
  });
  return {
    repo,
    porcelainReads,
    advance: (ms: number) => { now += ms; },
    status: async () => {
      const data = await runGitAction(repo, { kind: "status" }, READ);
      assert.equal(typeof data.statusCollection, "string");
      return { status: data.status!, collection: data.statusCollection! };
    },
    summary: async (reuseStatusCollection?: string) =>
      (await runGitAction(repo, { kind: "summary", ...(reuseStatusCollection ? { reuseStatusCollection } : {}) }, READ)).summary!,
  };
}

test("a summary naming its status read's collection runs no second repository status (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const { status, collection } = await f.status();
  assert.equal(f.porcelainReads.length, 1);
  const reused = await f.summary(collection);
  assert.equal(f.porcelainReads.length, 1, "the summary reused the status read's collection");
  assert.equal(reused.hasChanges, true);
  assert.equal(reused.addedLines, 1);
  assert.equal(reused.branch, status.branch);
  assert.equal(reused.headSha, status.headSha);
  assert.equal("files" in reused, false);
  assert.equal("contentSignature" in reused, false, "a reused read carries no status-only digest");
  // A summary that collects for itself reports exactly the same facts.
  const fresh = await f.summary();
  assert.equal(f.porcelainReads.length, 2);
  assert.deepEqual(reused, fresh);
});

test("a collection answers one summary, only when recent, and a refusal reads current facts (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const first = await f.status();
  await f.summary(first.collection);
  await f.summary(first.collection);
  assert.equal(f.porcelainReads.length, 2, "a token is used once");

  const second = await f.status();
  writeFileSync(join(f.repo, "b.txt"), "new\n");
  f.advance(STATUS_COLLECTION_REUSE_MS + 1);
  const late = await f.summary(second.collection);
  assert.equal(f.porcelainReads.length, 4, "an expired collection is collected again");
  assert.equal(late.changedPathCount, 2, "and the summary sees the file added since");

  await f.summary("unknown-token");
  assert.equal(f.porcelainReads.length, 5, "an unknown token collects as before");
});

test("a Git change the runner makes ends reuse of every earlier collection (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const { collection } = await f.status();
  assert.equal((await f.summary()).stagedCount, 1);
  // The runner unstages everything (as it does after a rejected checkpoint): the kept collection,
  // which still shows the staged edit, must not answer.
  await resetWorktreeIndex(f.repo);
  const before = f.porcelainReads.length;
  const after = await f.summary(collection);
  assert.equal(f.porcelainReads.length, before + 1, "the summary collected afresh");
  assert.equal(after.stagedCount, 0, "and reports the reset index");
  assert.equal(after.hasChanges, true);
});

test("a collection answers only its own worktree and execution context (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const other = mkdtempSync(join(tmpdir(), "wollipog-status-collection-other-"));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  initRepo(other);
  writeFileSync(join(other, "z.txt"), "z\n");
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "other"]);

  const mine = await f.status();
  const elsewhere = await runGitAction(other, { kind: "summary", reuseStatusCollection: mine.collection }, READ);
  assert.equal(elsewhere.summary!.hasChanges, false, "another worktree reports its own facts");
  assert.equal(f.porcelainReads.at(-1), other);

  const wsl = await withGitExecutionContext({ kind: "wsl", distro: "Ubuntu" }, () => f.status());
  const reads = f.porcelainReads.length;
  await f.summary(wsl.collection);
  assert.equal(f.porcelainReads.length, reads + 1, "a collection from another execution context is not reused");
});

test("a status reply always carries a fresh collection token, and gitSummary without one collects (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const a = await f.status();
  const b = await f.status();
  assert.notEqual(a.collection, b.collection);
  await gitSummary(f.repo);
  assert.equal(f.porcelainReads.length, 3);
});
