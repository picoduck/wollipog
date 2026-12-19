/**
 * #5222: opening a session reads its Git status and then its summary. The summary names the status
 * read's local collection, and the runner reuses that exact collection instead of running the same
 * repository reads again — only while it is the same checkout in the same execution context, recent,
 * and no Git write this runner makes, in any repository, overlapped it. These tests count the runner's
 * actual `git status` invocations against real repositories and check that every refusal reads
 * fresh facts without waiting on the write.
 */

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearGhPrCacheForTests,
  clearStatusCollectionsForTests,
  gitSummary,
  parseWslDirectoryIdentities,
  resetWorktreeIndex,
  restoreWorktreeToTree,
  runGitAction,
  setGitDirIdentityReaderForTests,
  setGitRunnerForTests,
  setStatusCollectionClockForTests,
  STATUS_COLLECTION_REUSE_MS,
  withGitExecutionContext,
  wslDirectoryIdentityCommand,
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

function committedRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  initRepo(repo);
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "baseline"]);
  return repo;
}

/** A real repository with one committed file and one uncommitted edit, and a recording runner. */
function fixture(t: TestContext) {
  const repo = committedRepo("wollipog-status-collection-");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  clearGhPrCacheForTests();
  clearStatusCollectionsForTests();
  let now = 1_000_000;
  setStatusCollectionClockForTests(() => now);
  const porcelainReads: string[] = [];
  // When set, an index reset is applied and then held open until the gate opens.
  let resetGate: { written: () => void; open: Promise<void> } | undefined;
  // When set, the next Git command naming this subcommand runs and then fails.
  let failAfter: string | undefined;
  // When set, the next read of that checkout's Git directory waits until the gate opens.
  let gitDirGate: { cwd: string; reached: () => void; open: Promise<void> } | undefined;
  setGitRunnerForTests(async (cwd, args, opts) => {
    if (args.includes("status") && args.some((arg) => arg.startsWith("--porcelain"))) porcelainReads.push(cwd);
    if (gitDirGate && gitDirGate.cwd === cwd && args.includes("--absolute-git-dir")) {
      const gate = gitDirGate;
      gitDirGate = undefined;
      gate.reached();
      await gate.open;
    }
    // Snapshots use a temporary index through the environment; pass it on as the real runner does.
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: opts?.env ? { ...process.env, ...opts.env } : undefined,
      input: opts?.stdin,
    });
    if (resetGate && args.includes("reset")) {
      const gate = resetGate;
      resetGate = undefined;
      gate.written();
      await gate.open;
    }
    if (failAfter && args.includes(failAfter)) {
      failAfter = undefined;
      throw new Error("injected failure after Git ran");
    }
    return out;
  });
  t.after(() => {
    setGitRunnerForTests();
    setStatusCollectionClockForTests();
    clearStatusCollectionsForTests();
    rmSync(repo, { recursive: true, force: true });
  });
  const readsIn = (cwd: string) => porcelainReads.filter((read) => read === cwd).length;
  return {
    repo,
    porcelainReads,
    readsIn,
    advance: (ms: number) => { now += ms; },
    /** Hold the next index reset open after Git has applied it. */
    holdNextReset: () => {
      let written!: () => void;
      let open!: () => void;
      const applied = new Promise<void>((resolve) => { written = resolve; });
      resetGate = { written, open: new Promise<void>((resolve) => { open = resolve; }) };
      return { applied, release: () => open() };
    },
    /** Make the next Git command naming `subcommand` fail after it has run. */
    failAfterNext: (subcommand: string) => { failAfter = subcommand; },
    /** Hold the next read of `cwd`'s Git directory until released. */
    holdNextGitDir: (cwd: string) => {
      let reached!: () => void;
      let open!: () => void;
      const waiting = new Promise<void>((resolve) => { reached = resolve; });
      gitDirGate = { cwd, reached, open: new Promise<void>((resolve) => { open = resolve; }) };
      return { waiting, release: () => open() };
    },
    status: async (cwd = repo) => {
      const data = await runGitAction(cwd, { kind: "status" }, READ);
      assert.equal(typeof data.statusCollection, "string");
      return { status: data.status!, collection: data.statusCollection! };
    },
    summary: async (reuseStatusCollection?: string, cwd = repo) =>
      (await runGitAction(cwd, { kind: "summary", ...(reuseStatusCollection ? { reuseStatusCollection } : {}) }, READ)).summary!,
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
  assert.equal(late.untrackedCount, 1, "and the summary sees the file added since");

  await f.summary("unknown-token");
  assert.equal(f.porcelainReads.length, 5, "an unknown token collects as before");
});

test("a Git write the runner makes ends reuse of every earlier collection (#5222)", { skip: !GIT }, async (t) => {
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

test("a write that fails after Git ran still ends reuse (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const { collection } = await f.status();
  // A checkpoint restore whose worktree rewrite lands, and which then fails.
  const checkpoint = git(f.repo, ["rev-parse", "HEAD^{tree}"]).trim();
  f.failAfterNext("restore");
  await assert.rejects(restoreWorktreeToTree(f.repo, checkpoint));
  const before = f.porcelainReads.length;
  const after = await f.summary(collection);
  assert.equal(f.porcelainReads.length, before + 1, "the summary collected afresh");
  assert.equal(after.hasChanges, false, "and reports the worktree the failed restore left behind");
  assert.deepEqual(after, await f.summary());
});

test("no collection is reused or kept while a Git write the runner makes is still running (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  // A status collected before the write starts, then a summary that arrives after Git applied the
  // write but while the runner still awaits the rest of it.
  const { collection } = await f.status();
  assert.equal((await f.summary()).stagedCount, 1);
  const held = f.holdNextReset();
  const reset = resetWorktreeIndex(f.repo);
  await held.applied;
  let reads = f.porcelainReads.length;
  const during = await f.summary(collection);
  assert.equal(f.porcelainReads.length, reads + 1, "the summary collected afresh");
  assert.equal(during.stagedCount, 0, "and reports the reset index");
  held.release();
  await reset;

  // A status collected inside the write is not kept, during the write or after it.
  git(f.repo, ["add", "a.txt"]);
  const heldAgain = f.holdNextReset();
  const secondReset = resetWorktreeIndex(f.repo);
  await heldAgain.applied;
  const inside = await f.status();
  reads = f.porcelainReads.length;
  assert.equal((await f.summary(inside.collection)).stagedCount, 0);
  assert.equal(f.porcelainReads.length, reads + 1, "a collection taken inside a write answers no summary");
  const insideLater = await f.status();
  heldAgain.release();
  await secondReset;
  reads = f.porcelainReads.length;
  await f.summary(insideLater.collection);
  assert.equal(f.porcelainReads.length, reads + 1, "nor one after the write ends");

  // Once the runner is quiet again, pairing resumes.
  const quiet = await f.status();
  reads = f.porcelainReads.length;
  await f.summary(quiet.collection);
  assert.equal(f.porcelainReads.length, reads, "a collection taken with no write running is reused");
});

test("a write in another repository makes a pairing collect afresh without waiting, then pairing resumes (#5222)", { skip: !GIT }, async (t) => {
  // Round 3's case. Which refs a write touches cannot be told from paths, so any runner write ends
  // reuse: an independent repository pays one extra collection while it runs, as it always did
  // before this change, and never waits behind it.
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const independent = committedRepo("wollipog-status-collection-independent-");
  const linkedParent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-linked-"));
  const linked = join(linkedParent, "linked");
  t.after(() => {
    rmSync(independent, { recursive: true, force: true });
    rmSync(linkedParent, { recursive: true, force: true });
  });
  git(f.repo, ["worktree", "add", "-q", "-b", "linked", linked]);
  const pair = async (cwd: string) => {
    const { collection } = await f.status(cwd);
    return await f.summary(collection, cwd);
  };

  const held = f.holdNextReset();
  const reset = resetWorktreeIndex(f.repo);
  await held.applied;
  try {
    const during = await pair(independent);
    assert.equal(f.readsIn(independent), 2, "the independent repository collected again, without waiting on the held write");
    assert.equal(during.hasChanges, false);
    await pair(linked);
    assert.equal(f.readsIn(linked), 2, "so did a linked worktree, which shares the changing repository's refs");
  } finally {
    held.release();
    await reset;
  }
  await pair(independent);
  assert.equal(f.readsIn(independent), 3, "once the runner is quiet, a new pair collects once");
});

/**
 * Round 9's cases: a linked worktree's write runs while the repository's Git directory is copied or
 * moved and the worktrees are pointed at the new one. Whatever paths say, the write ends reuse.
 */
async function writeAcrossRelocation(t: TestContext, relocate: "copy" | "move") {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-retarget-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const first = join(parent, "first.git");
  const second = join(parent, "second.git");
  const linked = join(parent, "linked");
  git(f.repo, ["init", "-q", "--separate-git-dir", first]);
  git(f.repo, ["worktree", "add", "-q", "-b", "linked", linked]);
  // A token taken in the original repository before the write.
  const before = await f.status();
  const held = f.holdNextReset();
  const reset = resetWorktreeIndex(linked);
  await held.applied;
  if (relocate === "copy") cpSync(first, second, { recursive: true });
  else renameSync(first, second);
  writeFileSync(join(f.repo, ".git"), `gitdir: ${second}\n`);
  writeFileSync(join(linked, ".git"), `gitdir: ${join(second, "worktrees", "linked")}\n`);
  // A token taken in the new place while the write still runs.
  const during = await f.status();
  try {
    let reads = f.readsIn(f.repo);
    await f.summary(during.collection);
    assert.equal(f.readsIn(f.repo), reads + 1, "a token taken while the write runs is not reused");
    reads = f.readsIn(f.repo);
    await f.summary(before.collection);
    assert.equal(f.readsIn(f.repo), reads + 1, "nor one taken before it, while it runs");
  } finally {
    held.release();
    await reset;
  }
  const after = await f.status();
  const reads = f.readsIn(f.repo);
  await f.summary(after.collection);
  assert.equal(f.readsIn(f.repo), reads, "once the write ends, a new pair in the new place is reused");
}

test("a write across a copy of its repository and retargeted worktrees ends reuse (#5222)", { skip: !GIT }, async (t) => {
  await writeAcrossRelocation(t, "copy");
});

test("a write across a move of its repository's Git directory ends reuse (#5222)", { skip: !GIT }, async (t) => {
  await writeAcrossRelocation(t, "move");
});

test("a write after a Git directory moves, and one in a linked worktree, end reuse (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const movedParent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-moved-"));
  t.after(() => rmSync(movedParent, { recursive: true, force: true }));
  // A token taken before the checkout's Git directory moves, and a reset of that checkout after.
  const { collection: beforeMove } = await f.status();
  git(f.repo, ["init", "-q", "--separate-git-dir", join(movedParent, "git")]);
  await resetWorktreeIndex(f.repo);
  let reads = f.readsIn(f.repo);
  const afterMove = await f.summary(beforeMove);
  assert.equal(f.readsIn(f.repo), reads + 1, "a token from before the move answers no summary");
  assert.equal(afterMove.stagedCount, 0, "and the summary reports the reset index");

  // Moved away, reset, and moved back: the reset still ends reuse.
  git(f.repo, ["add", "a.txt"]);
  const { collection: beforeRoundTrip } = await f.status();
  const away = join(movedParent, "away");
  renameSync(join(movedParent, "git"), away);
  writeFileSync(join(f.repo, ".git"), `gitdir: ${away}\n`);
  await resetWorktreeIndex(f.repo);
  renameSync(away, join(movedParent, "git"));
  writeFileSync(join(f.repo, ".git"), `gitdir: ${join(movedParent, "git")}\n`);
  reads = f.readsIn(f.repo);
  assert.equal((await f.summary(beforeRoundTrip)).stagedCount, 0);
  assert.equal(f.readsIn(f.repo), reads + 1, "a reset made while the directory was away ends reuse");

  // A write in a linked worktree of the moved repository.
  const linked = join(movedParent, "linked");
  git(f.repo, ["worktree", "add", "-q", "-b", "linked", linked]);
  const { collection } = await f.status();
  await resetWorktreeIndex(linked);
  reads = f.readsIn(f.repo);
  await f.summary(collection);
  assert.equal(f.readsIn(f.repo), reads + 1, "the checkout's summary collected afresh");
});

test("another repository's worktree put at the same path does not reuse the first one's collection (#5222)", { skip: !GIT }, async (t) => {
  // Round 10's case: no runner write, the same path and execution context, another checkout.
  const f = fixture(t);
  const other = committedRepo("wollipog-status-collection-replacement-");
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-replaced-"));
  t.after(() => {
    rmSync(other, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  });
  const checkout = join(parent, "checkout");
  git(f.repo, ["worktree", "add", "-q", "-b", "from-first", checkout]);
  const { status, collection } = await f.status(checkout);
  assert.equal(status.branch, "from-first");
  git(f.repo, ["worktree", "move", checkout, join(parent, "moved")]);
  git(other, ["worktree", "add", "-q", "-b", "from-second", checkout]);
  const reads = f.readsIn(checkout);
  const paired = await f.summary(collection, checkout);
  assert.equal(f.readsIn(checkout), reads + 1, "the summary collected afresh");
  assert.equal(paired.branch, "from-second", "and reports the checkout now at that path");
  assert.deepEqual(paired, await f.summary(undefined, checkout));
});

test("another checkout renamed into the same path, with the same Git directory path, collects afresh (#5222)", { skip: !GIT }, async (t) => {
  // Round 11's case: both checkouts resolve to <path>/.git while each occupies the path.
  const f = fixture(t);
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-swapped-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const checkout = join(parent, "checkout");
  const replacement = join(parent, "replacement");
  renameSync(committedRepo("wollipog-status-collection-first-"), checkout);
  renameSync(committedRepo("wollipog-status-collection-second-"), replacement);
  git(checkout, ["switch", "-q", "-c", "from-first"]);
  git(replacement, ["switch", "-q", "-c", "from-second"]);
  const { status, collection } = await f.status(checkout);
  assert.equal(status.branch, "from-first");
  const gitDir = git(checkout, ["rev-parse", "--absolute-git-dir"]).trim();
  renameSync(checkout, join(parent, "first-moved"));
  renameSync(replacement, checkout);
  assert.equal(git(checkout, ["rev-parse", "--absolute-git-dir"]).trim(), gitDir, "the Git directory path is unchanged");
  const reads = f.readsIn(checkout);
  const paired = await f.summary(collection, checkout);
  assert.equal(f.readsIn(checkout), reads + 1, "the summary collected afresh");
  assert.equal(paired.branch, "from-second", "and reports the checkout now at that path");
  assert.deepEqual(paired, await f.summary(undefined, checkout));
});

test("a copy of a checkout sharing its Git directory, renamed into its path, collects afresh (#5222)", { skip: !GIT }, async (t) => {
  // Round 12's first case: a separate Git directory, so the copy keeps the same Git directory.
  const f = fixture(t);
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-shared-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const checkout = join(parent, "checkout");
  renameSync(committedRepo("wollipog-status-collection-shared-repo-"), checkout);
  git(checkout, ["init", "-q", "--separate-git-dir", join(parent, "metadata")]);
  const copy = join(parent, "clean-copy");
  cpSync(checkout, copy, { recursive: true });
  writeFileSync(join(checkout, "a.txt"), "dirty\n");
  const { status, collection } = await f.status(checkout);
  assert.equal(status.hasChanges, true);
  const gitDir = git(checkout, ["rev-parse", "--absolute-git-dir"]);
  renameSync(checkout, join(parent, "dirty-moved"));
  renameSync(copy, checkout);
  assert.equal(git(checkout, ["rev-parse", "--absolute-git-dir"]), gitDir, "the same Git directory");
  const reads = f.readsIn(checkout);
  const paired = await f.summary(collection, checkout);
  assert.equal(f.readsIn(checkout), reads + 1, "the summary collected afresh");
  assert.equal(paired.hasChanges, false, "and reports the clean copy");
  assert.deepEqual(paired, await f.summary(undefined, checkout));
});

test("a linked worktree pointed at another repository's common directory collects afresh (#5222)", { skip: !GIT }, async (t) => {
  // Round 12's second case: the worktree's own Git directory stays; its common directory changes.
  const f = fixture(t);
  const other = committedRepo("wollipog-status-collection-common-");
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-retargeted-"));
  t.after(() => {
    rmSync(other, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  });
  const linked = join(parent, "linked");
  git(f.repo, ["worktree", "add", "-q", "-b", "paired", linked]);
  writeFileSync(join(other, "a.txt"), "other\n");
  git(other, ["commit", "-qam", "other"]);
  git(other, ["branch", "paired"]);
  const { collection } = await f.status(linked);
  const gitDir = git(linked, ["rev-parse", "--absolute-git-dir"]).trim();
  writeFileSync(join(gitDir, "commondir"), `${join(other, ".git")}\n`);
  assert.equal(git(linked, ["rev-parse", "--absolute-git-dir"]).trim(), gitDir, "the same Git directory");
  const reads = f.readsIn(linked);
  const paired = await f.summary(collection, linked);
  assert.equal(f.readsIn(linked), reads + 1, "the summary collected afresh");
  assert.equal(paired.headSha, git(other, ["rev-parse", "--short=12", "paired"]).trim(), "and reports the other repository's HEAD");
  assert.deepEqual(paired, await f.summary(undefined, linked));
});

test("a Git path that is not UTF-8 is never matched through its lossy decoding (#5222)", { skip: !GIT || process.platform !== "linux" }, async (t) => {
  // Round 13's case: the common directory's name ends in byte 0xFF, which decodes to U+FFFD, and a
  // directory spelled with a literal U+FFFD sits beside it. Replacing the real one must not reuse.
  const f = fixture(t);
  const other = committedRepo("wollipog-status-collection-bytes-");
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-encoding-"));
  const raw = Buffer.concat([Buffer.from(join(parent, "common-")), Buffer.from([0xff])]);
  t.after(() => {
    // Node removes directories by decoded names, so the byte-named one is renamed first.
    if (existsSync(raw)) renameSync(raw, join(parent, "cleanup-common"));
    rmSync(other, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  });
  const linked = join(parent, "linked");
  git(f.repo, ["worktree", "add", "-q", "-b", "paired", linked]);
  writeFileSync(join(other, "a.txt"), "other\n");
  git(other, ["commit", "-qam", "other"]);
  git(other, ["branch", "paired"]);
  const admin = git(linked, ["rev-parse", "--absolute-git-dir"]).trim();
  cpSync(join(f.repo, ".git"), join(parent, "staging"), { recursive: true });
  renameSync(join(parent, "staging"), raw);
  mkdirSync(raw.toString("utf8"));
  writeFileSync(join(admin, "commondir"), Buffer.concat([raw, Buffer.from("\n")]));
  const { collection } = await f.status(linked);
  renameSync(raw, join(parent, "old-common"));
  renameSync(join(other, ".git"), raw);
  const reads = f.readsIn(linked);
  const paired = await f.summary(collection, linked);
  assert.equal(f.readsIn(linked), reads + 1, "the summary collected afresh");
  assert.equal(paired.headSha, git(linked, ["rev-parse", "--short=12", "HEAD"]).trim(), "and reports the replacement's HEAD");
  assert.deepEqual(paired, await f.summary(undefined, linked));
});

test("a checkout whose Git directory moved, with no runner write, collects afresh (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const movedParent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-moved-"));
  t.after(() => rmSync(movedParent, { recursive: true, force: true }));
  const { collection } = await f.status();
  git(f.repo, ["init", "-q", "--separate-git-dir", join(movedParent, "git")]);
  const reads = f.readsIn(f.repo);
  const summary = await f.summary(collection);
  assert.equal(f.readsIn(f.repo), reads + 1, "its Git directory is another, so the summary collected afresh");
  assert.deepEqual(summary, await f.summary());
});

test("a write that starts, or an expiry that passes, while the checkout is read ends reuse (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const other = committedRepo("wollipog-status-collection-identity-");
  t.after(() => rmSync(other, { recursive: true, force: true }));

  // A write elsewhere starts and ends while the summary reads which checkout it is in.
  const first = await f.status();
  let held = f.holdNextGitDir(f.repo);
  let pending = f.summary(first.collection);
  await held.waiting;
  await resetWorktreeIndex(other);
  let reads = f.readsIn(f.repo);
  held.release();
  await pending;
  assert.equal(f.readsIn(f.repo), reads + 1, "a write during that read ends reuse");

  // The token ages out during that read.
  const second = await f.status();
  held = f.holdNextGitDir(f.repo);
  pending = f.summary(second.collection);
  await held.waiting;
  f.advance(STATUS_COLLECTION_REUSE_MS + 1);
  reads = f.readsIn(f.repo);
  held.release();
  await pending;
  assert.equal(f.readsIn(f.repo), reads + 1, "so does an expiry during it");

  // And with neither, the read alone keeps the pairing.
  const third = await f.status();
  held = f.holdNextGitDir(f.repo);
  pending = f.summary(third.collection);
  await held.waiting;
  reads = f.readsIn(f.repo);
  held.release();
  await pending;
  assert.equal(f.readsIn(f.repo), reads, "the same checkout, quiet and recent, is reused");
});

test("a collection answers only its own worktree and execution context (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const other = committedRepo("wollipog-status-collection-other-");
  t.after(() => rmSync(other, { recursive: true, force: true }));

  const mine = await f.status();
  const elsewhere = await runGitAction(other, { kind: "summary", reuseStatusCollection: mine.collection }, READ);
  assert.equal(elsewhere.summary!.hasChanges, false, "another worktree reports its own facts");
  assert.equal(f.porcelainReads.at(-1), other);

  // The same Git directory identity in both contexts, so only the execution context tells them apart.
  setGitDirIdentityReaderForTests(async (_cwd, paths) => paths.map(() => "1:2:3"));
  t.after(() => setGitDirIdentityReaderForTests());
  const wsl = await withGitExecutionContext({ kind: "wsl", distro: "Ubuntu" }, () => f.status());
  const reads = f.porcelainReads.length;
  await f.summary(wsl.collection);
  assert.equal(f.porcelainReads.length, reads + 1, "a collection from another execution context is not reused");
  const native = await f.status();
  const before = f.porcelainReads.length;
  await f.summary(native.collection);
  assert.equal(f.porcelainReads.length, before, "while one from the same context still is");
});

test("an unreadable or unusable checkout identity means a fresh collection, never a failed status (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  t.after(() => setGitDirIdentityReaderForTests());
  for (const reader of [
    async (_cwd: string, paths: string[]) => paths.map(() => ""),
    async (_cwd: string, paths: string[]) => paths.slice(1).map(() => "1:2:3"),
    async () => { throw new Error("stat failed"); },
  ]) {
    setGitDirIdentityReaderForTests(reader);
    const { status, collection } = await f.status();
    assert.equal(status.hasChanges, true, "the status read still answers");
    const reads = f.readsIn(f.repo);
    const summary = await f.summary(collection);
    assert.equal(f.readsIn(f.repo), reads + 1, "the summary collected afresh");
    assert.deepEqual(summary, await f.summary());
  }
  // Each read of an identity that differs between reads also refuses.
  let calls = 0;
  setGitDirIdentityReaderForTests(async (_cwd, paths) => paths.map(() => String(calls++)));
  const { collection } = await f.status();
  const reads = f.readsIn(f.repo);
  await f.summary(collection);
  assert.equal(f.readsIn(f.repo), reads + 1, "a changed identity collected afresh");
});

test("a checkout path with surrounding spaces keeps its identity and pairs (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-spaced-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const checkout = join(parent, " spaced checkout ");
  renameSync(committedRepo("wollipog-status-collection-spaced-repo-"), checkout);
  // Its Git directory ends in a space too, so trimming the path would read another directory.
  git(checkout, ["init", "-q", "--separate-git-dir", join(parent, " git dir ")]);
  assert.ok(git(checkout, ["rev-parse", "--absolute-git-dir"]).endsWith(" \n"));
  const { collection } = await f.status(checkout);
  const reads = f.readsIn(checkout);
  const paired = await f.summary(collection, checkout);
  assert.equal(f.readsIn(checkout), reads, "the paired summary reused the collection");
  assert.deepEqual(paired, await f.summary(undefined, checkout));
});

test("WSL directory identities are read in the C locale, exactly or not at all (#5222)", () => {
  const { command, args } = wslDirectoryIdentityCommand(["/w", "/w/.git", "/w/.git"]);
  assert.deepEqual([command, ...args], ["env", "LC_ALL=C", "stat", "-L", "-c", "%F|%d|%i|%.9W", "--", "/w", "/w/.git", "/w/.git"]);
  const line = "directory|2080|131074|1797616496.083524087";
  assert.deepEqual(parseWslDirectoryIdentities(`${line}\n${line}\n${line}\n`, 3), Array(3).fill("2080:131074:1797616496.083524087"));
  assert.deepEqual(parseWslDirectoryIdentities("directory|2080|131074|-\r\ndirectory|2080|7|0\r\n", 2), ["2080:131074:-", "2080:7:0"], "birth time not kept or unknown");
  for (const unusable of [
    "directory|2080|131074|1797616496\n",
    "Verzeichnis|2080|131074|1797616496,083524087\n",
    "directory|2080|131074|1797616496,083524087\n",
    "regular file|2080|131074|1797616496.083524087\n",
    "symbolic link|2080|131074|1797616496.083524087\n",
    "directory|2080||1797616496.083524087\n",
    `${line}\n${line}\n`,
    "stat: cannot statx: No such file or directory\n",
    "",
  ]) assert.deepEqual(parseWslDirectoryIdentities(unusable, 1), [], JSON.stringify(unusable));
  assert.deepEqual(parseWslDirectoryIdentities(`${line}\n`, 2), [], "a missing line");
});

test("a status reply always carries a fresh collection token, and gitSummary without one collects (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  const a = await f.status();
  const b = await f.status();
  assert.notEqual(a.collection, b.collection);
  await gitSummary(f.repo);
  assert.equal(f.porcelainReads.length, 3);
});
