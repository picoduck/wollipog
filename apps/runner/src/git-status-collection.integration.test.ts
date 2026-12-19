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
import { cpSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearGhPrCacheForTests,
  clearStatusCollectionsForTests,
  gitMutationLookupsSettledForTests,
  gitSummary,
  rememberedGitMutationsForTests,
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
  // When set, an index reset is applied and then held open until the gate opens.
  let resetGate: { written: () => void; open: Promise<void> } | undefined;
  // When set, the next lookup of that worktree's common Git directory waits until the gate opens.
  let commonDirGate: { cwd: string; reached: () => void; open: Promise<void> } | undefined;
  // When set, the next lookup of that worktree's common Git directory is answered by Git, then held.
  let commonDirResultGate: { cwd: string; reached: () => void; open: Promise<void> } | undefined;
  setGitRunnerForTests(async (cwd, args) => {
    if (args.includes("status") && args.some((arg) => arg.startsWith("--porcelain"))) porcelainReads.push(cwd);
    if (commonDirGate && commonDirGate.cwd === cwd && args.includes("--git-common-dir")) {
      const gate = commonDirGate;
      commonDirGate = undefined;
      gate.reached();
      await gate.open;
    }
    const out = execFileSync("git", args, { cwd, encoding: "utf8" });
    if (commonDirResultGate && commonDirResultGate.cwd === cwd && args.includes("--git-common-dir")) {
      const gate = commonDirResultGate;
      commonDirResultGate = undefined;
      gate.reached();
      await gate.open;
    }
    if (resetGate && args.includes("reset")) {
      const gate = resetGate;
      resetGate = undefined;
      gate.written();
      await gate.open;
    }
    return out;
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
    /** Hold the next index reset open after Git has applied it. */
    holdNextReset: () => {
      let written!: () => void;
      let open!: () => void;
      const applied = new Promise<void>((resolve) => { written = resolve; });
      resetGate = { written, open: new Promise<void>((resolve) => { open = resolve; }) };
      return { applied, release: () => open() };
    },
    /** Hold the next lookup of `cwd`'s common Git directory until released. */
    holdNextCommonDir: (cwd: string) => {
      let reached!: () => void;
      let open!: () => void;
      const waiting = new Promise<void>((resolve) => { reached = resolve; });
      commonDirGate = { cwd, reached, open: new Promise<void>((resolve) => { open = resolve; }) };
      return { waiting, release: () => open() };
    },
    /** Hold the answer to the next lookup of `cwd`'s common Git directory until released. */
    holdNextCommonDirResult: (cwd: string) => {
      let reached!: () => void;
      let open!: () => void;
      const answered = new Promise<void>((resolve) => { reached = resolve; });
      commonDirResultGate = { cwd, reached, open: new Promise<void>((resolve) => { open = resolve; }) };
      return { answered, release: () => open() };
    },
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
  assert.equal(late.untrackedCount, 1, "and the summary sees the file added since");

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

test("no collection is reused or kept while a Git change the runner makes is still running (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  // A status collected before the change starts, then a summary that arrives after Git applied the
  // change but while the runner still awaits the rest of it.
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

  // A status collected inside the change is not kept, during the change or after it.
  git(f.repo, ["add", "a.txt"]);
  const heldAgain = f.holdNextReset();
  const secondReset = resetWorktreeIndex(f.repo);
  await heldAgain.applied;
  const inside = await f.status();
  reads = f.porcelainReads.length;
  assert.equal((await f.summary(inside.collection)).stagedCount, 0);
  assert.equal(f.porcelainReads.length, reads + 1, "a collection taken inside a change answers no summary");
  const insideLater = await f.status();
  heldAgain.release();
  await secondReset;
  reads = f.porcelainReads.length;
  await f.summary(insideLater.collection);
  assert.equal(f.porcelainReads.length, reads + 1, "nor one after the change ends");

  // Once the runner is quiet again, pairing resumes.
  const quiet = await f.status();
  reads = f.porcelainReads.length;
  await f.summary(quiet.collection);
  assert.equal(f.porcelainReads.length, reads, "a collection taken with no change running is reused");
});

test("a change to one repository leaves another repository's pairing alone, but not a linked worktree's (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const independent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-independent-"));
  const linkedParent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-linked-"));
  const linked = join(linkedParent, "linked");
  t.after(() => {
    rmSync(independent, { recursive: true, force: true });
    rmSync(linkedParent, { recursive: true, force: true });
  });
  initRepo(independent);
  writeFileSync(join(independent, "c.txt"), "one\n");
  git(independent, ["add", "-A"]);
  git(independent, ["commit", "-q", "-m", "baseline"]);
  git(f.repo, ["worktree", "add", "-q", "-b", "linked", linked]);
  const readsIn = (cwd: string) => f.porcelainReads.filter((read) => read === cwd).length;
  const pair = async (cwd: string) => {
    const { statusCollection } = await runGitAction(cwd, { kind: "status" }, READ);
    assert.equal(typeof statusCollection, "string");
    await runGitAction(cwd, { kind: "summary", reuseStatusCollection: statusCollection! }, READ);
  };

  const held = f.holdNextReset();
  const reset = resetWorktreeIndex(f.repo);
  await held.applied;
  // Until the change's repository is known it matches every collection; this compares known ones.
  await gitMutationLookupsSettledForTests();
  await pair(independent);
  assert.equal(readsIn(independent), 1, "an independent repository pairs as usual while another changes");
  await pair(linked);
  assert.equal(readsIn(linked), 2, "a linked worktree shares the changing repository's refs, so it collects afresh");
  held.release();
  await reset;
});

interface HeldLookupCase {
  /** Move the checkout's Git directory while the summary waits. */
  move?: boolean;
  /** Reset an index while the summary waits: the token's checkout, or a linked worktree added after a move. */
  reset?: "checkout" | "linked";
  /** After the reset, move the checkout's Git directory back where it was. */
  moveBack?: boolean;
  /** Let the token age out while the summary waits. */
  ageOut?: boolean;
}

/**
 * Holds the token's paired summary inside its check, on its read of the checkout's repository, and
 * meanwhile moves the checkout's Git directory, resets an index, moves the directory back, lets the
 * token age out, or a combination. Every case must collect afresh.
 */
async function waitOnHeldLookup(t: TestContext, { move = false, reset, moveBack = false, ageOut = false }: HeldLookupCase) {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const movedParent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-moving-"));
  t.after(() => rmSync(movedParent, { recursive: true, force: true }));
  const readsIn = (cwd: string) => f.porcelainReads.filter((read) => read === cwd).length;
  const movedGitDir = join(movedParent, "git");

  const { collection } = await f.status();
  const lookup = f.holdNextCommonDir(f.repo);
  const pending = f.summary(collection);
  await lookup.waiting;
  if (move) git(f.repo, ["init", "-q", "--separate-git-dir", movedGitDir]);
  if (reset === "checkout") await resetWorktreeIndex(f.repo);
  if (reset === "linked") {
    const linked = join(movedParent, "linked");
    git(f.repo, ["worktree", "add", "-q", "-b", "linked", linked]);
    await resetWorktreeIndex(linked);
  }
  if (moveBack) {
    rmSync(join(f.repo, ".git"));
    renameSync(movedGitDir, join(f.repo, ".git"));
  }
  // The lookup may outlast the reuse window, and with it the runner's record of any reset.
  if (ageOut) f.advance(STATUS_COLLECTION_REUSE_MS + 1);
  const reads = readsIn(f.repo);
  lookup.release();
  const summary = await pending;
  assert.equal(readsIn(f.repo), reads + 1, "the summary collected afresh");
  assert.equal(summary.stagedCount, reset === "checkout" ? 0 : 1, "and reports the current index");
}

test("a change that starts while reuse reads the checkout's repository still ends the reuse (#5222)", { skip: !GIT }, async (t) => {
  await waitOnHeldLookup(t, { reset: "checkout" });
});

test("a token that ages out while reuse reads the checkout's repository is not reused (#5222)", { skip: !GIT }, async (t) => {
  await waitOnHeldLookup(t, { reset: "checkout", ageOut: true });
});

test("a token that ages out during that read, with no change since, is not reused (#5222)", { skip: !GIT }, async (t) => {
  await waitOnHeldLookup(t, { ageOut: true });
});

test("a checkout whose Git directory moves while reuse waits, then is reset, is not reused (#5222)", { skip: !GIT }, async (t) => {
  await waitOnHeldLookup(t, { move: true, reset: "checkout" });
});

test("a checkout reset while its Git directory is moved away, then moved back, is not reused (#5222)", { skip: !GIT }, async (t) => {
  await waitOnHeldLookup(t, { move: true, reset: "checkout", moveBack: true });
});

test("a checkout whose Git directory moves while reuse waits is not reused after a linked worktree's change (#5222)", { skip: !GIT }, async (t) => {
  await waitOnHeldLookup(t, { move: true, reset: "linked" });
});

test("a change never waits on its repository lookup, and reuse never waits on another repository's (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const other = mkdtempSync(join(tmpdir(), "wollipog-status-collection-lookup-"));
  const movedParent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-moved-"));
  t.after(() => {
    rmSync(other, { recursive: true, force: true });
    rmSync(movedParent, { recursive: true, force: true });
  });
  initRepo(other);
  writeFileSync(join(other, "c.txt"), "one\n");
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "baseline"]);
  const readsIn = (cwd: string) => f.porcelainReads.filter((read) => read === cwd).length;

  // Another repository's change finds its repository slowly; the change itself does not wait, and
  // it is still running while the checkout pairs.
  git(other, ["add", "c.txt"]);
  writeFileSync(join(other, "c.txt"), "two\n");
  git(other, ["add", "c.txt"]);
  const lookup = f.holdNextCommonDir(other);
  const running = f.holdNextReset();
  const otherReset = resetWorktreeIndex(other);
  try {
    await Promise.all([lookup.waiting, running.applied]);
    assert.equal(git(other, ["diff", "--cached", "--name-only"]).trim(), "", "the change ran while its lookup was held");
    // Until that change's repository is known, a pairing in the checkout collects afresh, at once...
    const paired = await f.status();
    let reads = readsIn(f.repo);
    assert.equal((await f.summary(paired.collection)).stagedCount, 1);
    assert.equal(readsIn(f.repo), reads + 1, "the summary collected afresh without waiting");
    // ...and so does a token whose checkout has moved since.
    const { collection } = await f.status();
    git(f.repo, ["init", "-q", "--separate-git-dir", join(movedParent, "git")]);
    reads = readsIn(f.repo);
    assert.equal((await f.summary(collection)).stagedCount, 1);
    assert.equal(readsIn(f.repo), reads + 1, "the moved checkout collected afresh");

    // Once the running change is known to be in another repository, the checkout pairs again.
    lookup.release();
    await gitMutationLookupsSettledForTests();
    const settled = await f.status();
    reads = readsIn(f.repo);
    await f.summary(settled.collection);
    assert.equal(readsIn(f.repo), reads, "an unrelated change no longer stops the pairing");
  } finally {
    lookup.release();
    running.release();
    await otherReset;
  }
});

interface RelocationPaths {
  checkout: string;
  linked: string;
  first: string;
  second: string;
}

/** Points the checkout and its linked worktree at the Git directory `second`. */
function pointWorktreesAt({ checkout, linked, second }: RelocationPaths) {
  writeFileSync(join(checkout, ".git"), `gitdir: ${second}\n`);
  writeFileSync(join(linked, ".git"), `gitdir: ${join(second, "worktrees", "linked")}\n`);
}

/**
 * Starts an index reset in a linked worktree and holds it running, with its start-of-change lookup
 * answered at the repository's first Git directory. `relocate` then moves the worktrees to a second
 * one before that answer settles. Returns the checkout's token, taken after that, and how to finish
 * the change.
 */
async function changeAcrossRelocation(t: TestContext, relocate: (paths: RelocationPaths) => void) {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const parent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-retarget-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const paths = { checkout: f.repo, linked: join(parent, "linked"), first: join(parent, "first.git"), second: join(parent, "second.git") };
  git(f.repo, ["init", "-q", "--separate-git-dir", paths.first]);
  git(f.repo, ["worktree", "add", "-q", "-b", "linked", paths.linked]);
  const answered = f.holdNextCommonDirResult(paths.linked);
  const running = f.holdNextReset();
  const reset = resetWorktreeIndex(paths.linked);
  await Promise.all([answered.answered, running.applied]);
  relocate(paths);
  answered.release();
  await gitMutationLookupsSettledForTests();
  const { collection } = await f.status();
  return {
    f,
    collection,
    reads: () => f.porcelainReads.filter((read) => read === f.repo).length,
    finish: async () => {
      running.release();
      await reset;
      await gitMutationLookupsSettledForTests();
    },
  };
}

test("a running change whose Git directory has moved away is not trusted where it went (#5222)", { skip: !GIT }, async (t) => {
  const { f, collection, reads, finish } = await changeAcrossRelocation(t, (paths) => {
    renameSync(paths.first, paths.second);
    pointWorktreesAt(paths);
  });
  try {
    const before = reads();
    await f.summary(collection);
    assert.equal(reads(), before + 1, "while the change runs, the checkout's summary collects afresh");
  } finally {
    await finish();
  }
});

test("a change is matched where its worktree's Git directory ended up, not only where it started (#5222)", { skip: !GIT }, async (t) => {
  // The repository is copied and both worktrees pointed at the copy; the first one stays in place.
  const { f, collection, reads, finish } = await changeAcrossRelocation(t, (paths) => {
    cpSync(paths.first, paths.second, { recursive: true });
    pointWorktreesAt(paths);
  });
  await finish();
  const before = reads();
  await f.summary(collection);
  assert.equal(reads(), before + 1, "the change ended in the copy, so the copy's token is not reused");
});

test("the runner forgets changes older than the reuse window as it makes new ones (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  // The log is shared by the module, so this counts against what it held before (a change another
  // test left running is never forgotten).
  const before = rememberedGitMutationsForTests();
  for (let change = 0; change < 5; change++) {
    await resetWorktreeIndex(f.repo);
    f.advance(STATUS_COLLECTION_REUSE_MS + 1);
  }
  assert.ok(rememberedGitMutationsForTests() <= before + 1, "of these changes, only the latest is remembered");
});

test("a repository is read afresh, so a moved Git directory still scopes the changes made to it (#5222)", { skip: !GIT }, async (t) => {
  const f = fixture(t);
  git(f.repo, ["add", "a.txt"]);
  const movedParent = mkdtempSync(join(tmpdir(), "wollipog-status-collection-moved-"));
  t.after(() => rmSync(movedParent, { recursive: true, force: true }));
  const readsIn = (cwd: string) => f.porcelainReads.filter((read) => read === cwd).length;
  // A token taken before the checkout's Git directory moves, and a reset of that checkout after.
  const { collection: beforeMove } = await f.status();
  git(f.repo, ["init", "-q", "--separate-git-dir", join(movedParent, "git")]);
  await resetWorktreeIndex(f.repo);
  let reads = readsIn(f.repo);
  const afterMove = await f.summary(beforeMove);
  assert.equal(readsIn(f.repo), reads + 1, "a token from before the move answers no summary");
  assert.equal(afterMove.stagedCount, 0, "and the summary reports the reset index");

  const linked = join(movedParent, "linked");
  git(f.repo, ["worktree", "add", "-q", "-b", "linked", linked]);
  const { collection } = await f.status();
  // A change made in a linked worktree of the moved repository shares its refs.
  await resetWorktreeIndex(linked);
  await gitMutationLookupsSettledForTests();
  reads = readsIn(f.repo);
  await f.summary(collection);
  assert.equal(readsIn(f.repo), reads + 1, "the checkout's summary collected afresh");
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
