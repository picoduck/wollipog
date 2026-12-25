/**
 * Runner-managed deletion of an isolated session's own refs (#3316).
 *
 * Git takes `packed-refs.lock` in the shared Git directory before it deletes any ref, including a
 * worktree's own `CHERRY_PICK_HEAD` or `AUTO_MERGE` and refs that exist only as loose files. That
 * directory stays read-only inside a protected session, because making it writable would let the
 * sandbox create files host Git reads, such as `commondir` or `config.worktree`. No layout Git
 * supports (2.43 through 2.55) lets the sandbox take that lock without such a write path. So the
 * runner deletes the refs instead, outside the sandbox, and only refs the session owns:
 *
 * - the sequencer leftovers of one of its managed worktrees, as `git cherry-pick --quit` would
 *   clear them, never while a rebase or merge is in progress there;
 * - `refs/heads/<branch>` for a branch the runner recorded for one of its worktrees, only while no
 *   worktree has it checked out or is rebasing it;
 * - `refs/remotes/<remote>/<branch>` for such a branch and a configured remote.
 *
 * Every deletion names the value the caller expects, and one `update-ref --stdin` transaction
 * deletes all of them or none. Host Git runs as plumbing with explicit Git directories, no hooks,
 * no fsmonitor, no global or system config and a minimal environment. Refusals are fixed strings
 * that never echo repository content.
 *
 * The session can still change its writable `refs` and `logs` trees while the runner works, for
 * example by swapping a directory for a symlink after the runner checked it. The runner's Git
 * therefore runs in its own bubblewrap mount view (`confinedGitRunner`), in which only the shared
 * Git directory's `refs`, `logs`, `packed-refs` and lock files and this worktree's admin directory
 * are writable. A path redirected anywhere else then fails instead of deleting a file there. A
 * runner that cannot confine its Git that way, every non-Linux one included, refuses the operation.
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { MAX_SESSION_WORKTREE_REF_DELETIONS } from "@wollipog/protocol";

/** Per-worktree refs a stopped cherry-pick, revert or rebase leaves behind. */
export const SEQUENCER_LEFTOVER_REFS = ["CHERRY_PICK_HEAD", "REVERT_HEAD", "AUTO_MERGE"] as const;
export const MAX_WORKTREE_REF_DELETIONS = MAX_SESSION_WORKTREE_REF_DELETIONS;
/** How long runner shutdown waits for running deletions before it removes their locks itself. */
export const REF_DELETION_DRAIN_MS = 5_000;
/** Explicit requests wait briefly for local checkouts; replayable cleanup defers immediately. */
export const REF_DELETION_CHECKOUT_WAIT_MS = 1_000;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const GIT_TIMEOUT_MS = 30_000;
const SAFE_CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
] as const;

export class WorktreeRefDeletionRefusal extends Error {
  /** Refs this call deleted and could not put back, each with the value it held, so a HEAD left
   * on one of them can be restored by hand. Empty for every refusal that changed nothing. */
  readonly deletedRefs: WorktreeRefDeletionRequest[];
  constructor(message: string, deletedRefs: WorktreeRefDeletionRequest[] = []) {
    super(message);
    this.name = "WorktreeRefDeletionRefusal";
    this.deletedRefs = deletedRefs;
  }
}

export interface WorktreeRefDeletionRequest {
  ref: string;
  oldOid: string;
}

export interface WorktreeRefDeletionScope {
  /** The session's recorded worktree the per-worktree refs belong to. */
  worktreePath: string;
  /** Its admin directory, already proved by the caller to be this worktree's registration. */
  worktreeGitDir: string;
  /** The repository's shared Git directory, derived from the runner-recorded repository path. */
  commonGitDir: string;
  /** Branches the runner recorded for the session's runner-created worktrees of this repository. */
  ownedBranches: readonly string[];
}

export interface WorktreeRefDeletionResult {
  deleted: string[];
  /** The same refs with the value each held, for the audit record. */
  deletedRefs: WorktreeRefDeletionRequest[];
  /** Requested refs that no longer exist. A repeated call reports them here instead of failing. */
  absent: string[];
}

type Classified =
  | { kind: "sequencer"; ref: string; oldOid: string }
  | { kind: "branch"; ref: string; oldOid: string; branch: string }
  | { kind: "remote"; ref: string; oldOid: string; branch: string; remote: string };

export type GitRunner = (args: readonly string[], options: { env: NodeJS.ProcessEnv; input?: string }) =>
  Promise<{ code: number; stdout: string }>;

function runProcess(command: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; input?: string }):
  Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = execFile(command, [...args], {
    env: options.env,
    cwd: "/",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
    }, (error, stdout) => {
      const exitCode = (error as { code?: unknown } | null)?.code;
      resolve({ code: error ? (typeof exitCode === "number" ? exitCode : 1) : 0, stdout: String(stdout ?? "") });
    });
    // A child that exits before reading its input reports through its exit code, not EPIPE.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
  });
}

const runGit: GitRunner = (args, options) => runProcess("git", args, options);

/**
 * Git inside a bubblewrap mount view where the whole filesystem is read-only except the shared Git
 * directory's root (for `packed-refs.lock` and the `packed-refs` it renames into place), its `refs`
 * and `logs` trees, and this worktree's admin directory. Every other root entry of the shared Git
 * directory (`config`, `hooks`, `objects`, `HEAD`, ...), every other worktree's admin directory and
 * this one's registration files are bound read-only over it, so they can be neither written nor
 * unlinked. The session can already write `refs` and `logs` itself, so a symlink it plants there can
 * reach nothing through this Git that it could not already change.
 */
export async function confinedGitRunner(scope: WorktreeRefDeletionScope, bwrap: string): Promise<GitRunner> {
  const common = scope.commonGitDir;
  const args = [
    "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    "--bind", common, common,
  ];
  for (const entry of await readdir(common)) {
    if (entry === "refs" || entry === "logs" || entry === "packed-refs") continue;
    args.push("--ro-bind", join(common, entry), join(common, entry));
  }
  args.push("--bind", scope.worktreeGitDir, scope.worktreeGitDir);
  for (const name of ["gitdir", "commondir", "config.worktree"]) {
    const path = join(scope.worktreeGitDir, name);
    if (await exists(path)) args.push("--ro-bind", path, path);
  }
  args.push("--chdir", "/", "--", "git");
  return (gitArgs, options) => runProcess(bwrap, [...args, ...gitArgs], options);
}

/** The first executable `bwrap` on PATH, or undefined. */
export async function findBubblewrap(path = process.env.PATH ?? ""): Promise<string | undefined> {
  for (const directory of path.split(":")) {
    if (!posix.isAbsolute(directory)) continue;
    const candidate = join(directory, "bwrap");
    try {
      const entry = await stat(candidate);
      if (entry.isFile() && (entry.mode & 0o111) !== 0) return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

/** Only the names of the refs the session asked for leave this module, and only once validated. */
export function validateWorktreeRefDeletionRequests(value: unknown): WorktreeRefDeletionRequest[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_WORKTREE_REF_DELETIONS) {
    throw new WorktreeRefDeletionRefusal(`name between 1 and ${MAX_WORKTREE_REF_DELETIONS} refs to delete`);
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    const ref = (entry as { ref?: unknown } | null)?.ref;
    const oldOid = (entry as { oldOid?: unknown } | null)?.oldOid;
    if (typeof ref !== "string" || !ref || ref.length > 1024 || typeof oldOid !== "string" || !OBJECT_ID.test(oldOid)) {
      throw new WorktreeRefDeletionRefusal("each ref needs a name and its expected full object id");
    }
    if (seen.has(ref)) throw new WorktreeRefDeletionRefusal("a ref is named more than once");
    seen.add(ref);
    return { ref, oldOid };
  });
}

function gitEnvironment(scope: WorktreeRefDeletionScope): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    GIT_DIR: scope.worktreeGitDir,
    GIT_COMMON_DIR: scope.commonGitDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function configuredRemotes(git: GitRunner, env: NodeJS.ProcessEnv): Promise<Set<string>> {
  const result = await git([...SAFE_CONFIG, "config", "--null", "--name-only", "--get-regexp", "^remote\\..+\\.url$"], { env });
  // Exit 1 means no remote is configured.
  if (result.code !== 0 && result.code !== 1) throw new WorktreeRefDeletionRefusal("the repository's remotes could not be read");
  const remotes = new Set<string>();
  for (const name of result.stdout.split("\0")) {
    if (name.startsWith("remote.") && name.endsWith(".url")) remotes.add(name.slice("remote.".length, -".url".length));
  }
  return remotes;
}

function classify(request: WorktreeRefDeletionRequest, owned: ReadonlySet<string>, remotes: ReadonlySet<string>): Classified {
  const { ref, oldOid } = request;
  if ((SEQUENCER_LEFTOVER_REFS as readonly string[]).includes(ref)) return { kind: "sequencer", ref, oldOid };
  if (ref.startsWith("refs/heads/") && owned.has(ref.slice("refs/heads/".length))) {
    return { kind: "branch", ref, oldOid, branch: ref.slice("refs/heads/".length) };
  }
  if (ref.startsWith("refs/remotes/")) {
    const rest = ref.slice("refs/remotes/".length);
    for (const remote of remotes) {
      const branch = rest.startsWith(`${remote}/`) ? rest.slice(remote.length + 1) : undefined;
      if (branch && owned.has(branch)) return { kind: "remote", ref, oldOid, branch, remote };
    }
  }
  throw new WorktreeRefDeletionRefusal(
    "only this worktree's CHERRY_PICK_HEAD, REVERT_HEAD and AUTO_MERGE, and refs/heads/<branch> or " +
    "refs/remotes/<remote>/<branch> for a branch recorded for this session's worktrees, can be deleted",
  );
}

async function listWorktreeAdminDirs(commonGitDir: string): Promise<string[]> {
  const adminDirs = [commonGitDir];
  try {
    for (const entry of await readdir(join(commonGitDir, "worktrees"), { withFileTypes: true })) {
      if (entry.isDirectory()) adminDirs.push(join(commonGitDir, "worktrees", entry.name));
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  return adminDirs;
}

/** A worktree is busy with a branch while it has it checked out or is rebasing it. */
export async function isBranchInUseInWorktreeAdminDirs(commonGitDir: string, branch: string): Promise<boolean> {
  return branchInUse(commonGitDir, branch);
}

/** A worktree is busy with a branch while it has it checked out or is rebasing it. */
async function branchInUse(commonGitDir: string, branch: string): Promise<boolean> {
  const target = `refs/heads/${branch}`;
  const adminDirs = await listWorktreeAdminDirs(commonGitDir);
  for (const admin of adminDirs) {
    for (const file of ["HEAD", "rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"]) {
      let content: string;
      try {
        content = (await readFile(join(admin, file), "utf8")).trim();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        // Conservatively treat unreadable HEAD/state files as busy rather than deleting a live branch.
        return true;
      }
      if (content === `ref: ${target}` || content === target || (file === "BISECT_START" && content === branch)) return true;
    }
  }
  return false;
}

/**
 * The locks one deletion holds. `marker` is the exact content of every lock file it creates, naming
 * the runner and the operation, so only those files are ever removed: never a lock Git created.
 * `record` durably lists the paths before any is created, and `release` removes the marked ones.
 */
export interface WorktreeLockKeeper {
  readonly marker: string;
  record(paths: readonly string[]): Promise<void>;
  release(): Promise<void>;
  /** Throws once runner shutdown has cancelled this operation. Checked synchronously right before
   * every lock is created and every Git step up to the deletion, so none of them starts after it. */
  assertActive(): void;
}

function shuttingDown(): WorktreeRefDeletionRefusal {
  return new WorktreeRefDeletionRefusal("the runner is shutting down; try again once it is back");
}

/** The temporary file a lock is linked from, so the lock appears with its marker already inside. */
function lockSource(lock: string, marker: string): string {
  return `${lock}.${createHash("sha256").update(marker).digest("hex").slice(0, 16)}.wollipog`;
}

/** Removes each path that is a regular file holding exactly `marker`, and nothing else. */
async function removeMarkedLocks(paths: readonly string[], marker: string): Promise<void> {
  for (const path of paths) {
    for (const candidate of [path, lockSource(path, marker)]) {
      try {
        const entry = await lstat(candidate);
        if (!entry.isFile() || await readFile(candidate, "utf8") !== marker) continue;
        await rm(candidate, { force: true });
      } catch {
        // Already gone, or not ours.
      }
    }
  }
}

/** A keeper with no journal, for callers that own the whole process lifetime (tests). */
export function ephemeralLockKeeper(label = "ephemeral"): WorktreeLockKeeper {
  const marker = `wollipog-ref-deletion runner=${label} operation=${randomUUID()}\n`;
  let paths: readonly string[] = [];
  return {
    marker,
    record: async (recorded) => { paths = [...recorded]; },
    release: async () => { await removeMarkedLocks(paths, marker); paths = []; },
    assertActive: () => undefined,
  };
}

/**
 * Every worktree's HEAD.lock and index.lock, the main worktree's included, or a refusal holding
 * none. Git updates HEAD only through HEAD.lock, and a checkout holds index.lock while it rewrites
 * the working tree, so neither can move a worktree onto the branch while these are held. Each lock
 * is linked into place with its marker already written: it exists complete or not at all, and an
 * existing lock, Git's or anything planted in its place, refuses the call.
 */
async function acquireLocksForAdminDirs(
  adminDirs: readonly string[],
  existingLocks: readonly string[],
  keeper: WorktreeLockKeeper,
): Promise<string[]> {
  const newLocks = adminDirs.flatMap((admin) => [join(admin, "HEAD.lock"), join(admin, "index.lock")]);
  const allLocks = [...existingLocks, ...newLocks];
  keeper.assertActive();
  await keeper.record(allLocks);
  try {
    for (const lock of newLocks) {
      const source = lockSource(lock, keeper.marker);
      keeper.assertActive();
      await writeFile(source, keeper.marker, { flag: "wx", mode: 0o644 });
      try {
        // Checked in the same turn the link is issued: a cancelled operation creates no new lock.
        keeper.assertActive();
        await link(source, lock);
      } finally {
        await rm(source, { force: true });
      }
    }
    return allLocks;
  } catch (error) {
    await keeper.release();
    if (error instanceof WorktreeRefDeletionRefusal) throw error;
    throw new WorktreeRefDeletionRefusal(
      "a worktree's HEAD or index is locked, so a checkout or another Git operation is in progress; try again",
    );
  }
}

async function lockWorktrees(commonGitDir: string, keeper: WorktreeLockKeeper): Promise<{
  lockedAdminDirs: Set<string>;
  heldLocks: string[];
}> {
  const adminDirs = await listWorktreeAdminDirs(commonGitDir);
  const heldLocks = await acquireLocksForAdminDirs(adminDirs, [], keeper);
  return { lockedAdminDirs: new Set(adminDirs), heldLocks };
}

export interface LockedWorktreesContext {
  keeper: WorktreeLockKeeper;
  lockedAdminDirs: ReadonlySet<string>;
  /** Locks any worktree admin directories created since this scope started (updating the journal
   * before acquiring them). Returns true when one or more new admin directories were locked so the
   * caller can re-verify branch occupancy before deleting. */
  syncLockedAdminDirs(): Promise<boolean>;
  /** True when any current worktree's HEAD, rebase, or bisect state names `branch`. */
  isBranchInUse(branch: string): Promise<boolean>;
}

/**
 * Hold every worktree's HEAD.lock and index.lock under `commonGitDir` while `operation` runs.
 * Uses `journal` when supplied so runner crash recovery, per-repository serialization, and shutdown
 * drain track the locks; falls back to an ephemeral lock keeper for standalone callers and tests.
 */
export async function withLockedWorktrees<T>(
  commonGitDir: string,
  operation: (context: LockedWorktreesContext) => Promise<T>,
  journal?: RefDeletionLockJournal,
  mode: "deletion" | "replay" = "deletion",
): Promise<T> {
  const execute = async (keeper: WorktreeLockKeeper): Promise<T> => {
    const state = await lockWorktrees(commonGitDir, keeper);
    try {
      return await operation({
        keeper,
        lockedAdminDirs: state.lockedAdminDirs,
        syncLockedAdminDirs: async () => {
          const current = await listWorktreeAdminDirs(commonGitDir);
          const added = current.filter((dir) => !state.lockedAdminDirs.has(dir));
          if (!added.length) return false;
          state.heldLocks = await acquireLocksForAdminDirs(added, state.heldLocks, keeper);
          for (const dir of added) state.lockedAdminDirs.add(dir);
          return true;
        },
        isBranchInUse: (branch) => branchInUse(commonGitDir, branch),
      });
    } finally {
      await keeper.release();
    }
  };
  if (journal) return journal.run(execute, commonGitDir, mode);
  const keeper = ephemeralLockKeeper("worktree");
  try {
    return await execute(keeper);
  } finally {
    await keeper.release();
  }
}

/**
 * The runner's journal of the locks its deletions hold (#3316). A lock left behind would stop every
 * checkout and commit in that worktree, so:
 *
 * - each operation's lock paths are written here before any lock is created and removed after;
 * - `recover` (run before the first deletion of a runner process) removes the marked locks of
 *   journaled operations that no longer exist, which is every one a previous process left;
 * - `drain` stops new deletions at shutdown and cancels running ones, which then create no further
 *   lock and start no further Git step before their transaction, and joins them: each releases its
 *   own locks and journal entry as it stops. One that cannot stop within the bound keeps its journal
 *   entry, so the next runner's `recover` removes what it held; the journal is never removed while
 *   an acquisition may still run.
 */
export class RefDeletionLockJournal {
  private closed = false;
  private recovery: Promise<void> | undefined;
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly repoQueues = new Map<string, Promise<void>>();
  private readonly checkouts = new Map<string, number>();
  private readonly checkoutIdle = new Map<string, { done: Promise<void>; resolve: () => void }>();

  constructor(private readonly directory: string, private readonly runnerId: string,
    private readonly onCheckoutIdle?: (commonGitDir: string) => void) {}

  /** Admit one local checkout mutation after any deletion releases its locks. Checkouts may run
   * concurrently; replayable cleanup defers and explicit deletions wait briefly. Only admission
   * holds the FIFO, never the checkout. waitSignal cancels admission, not a started command. */
  runGitStep<T>(commonGitDir: string, operation: () => Promise<T>, waitSignal?: AbortSignal): Promise<T> {
    return this.run(async (keeper) => {
      keeper.assertActive();
      return operation();
    }, commonGitDir, "checkout", waitSignal);
  }

  /** Serialize concurrent in-process lock acquisitions for the same repository so two ref deletions
   * inside one runner do not collide on each other's HEAD.lock/index.lock. Abort wakes a waiter
   * immediately while still letting the tail wait for the active holder before admitting later ones. */
  private async acquireRepoSlot(repoKey: string, signal: AbortSignal): Promise<{ key: string; release: () => void }> {
    if (signal.aborted) throw shuttingDown();
    const key = await realpath(repoKey).catch(() => repoKey);
    if (signal.aborted) throw shuttingDown();
    const prev = this.repoQueues.get(key) ?? Promise.resolve();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const tail = prev.then(() => gate);
    this.repoQueues.set(key, tail);
    void tail.finally(() => {
      if (this.repoQueues.get(key) === tail) this.repoQueues.delete(key);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(shuttingDown());
          return;
        }
        const onAbort = () => reject(shuttingDown());
        signal.addEventListener("abort", onAbort, { once: true });
        void prev.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      if (signal.aborted) throw shuttingDown();
    } catch (error) {
      releaseGate();
      throw error;
    }
    return { key, release: releaseGate };
  }

  private marker(operationId: string): string {
    return `wollipog-ref-deletion runner=${encodeURIComponent(this.runnerId)} operation=${operationId}\n`;
  }

  private journalPath(operationId: string): string {
    return join(this.directory, `${operationId}.json`);
  }

  recover(): Promise<void> {
    this.recovery ??= (async () => {
      let names: string[];
      try {
        names = await readdir(this.directory);
      } catch {
        return;
      }
      for (const name of names) {
        const match = /^([0-9a-f-]{36})\.json$/u.exec(name);
        if (!match || this.active.has(match[1]!)) continue;
        try {
          const record = JSON.parse(await readFile(join(this.directory, name), "utf8")) as { paths?: unknown };
          const paths = Array.isArray(record.paths) ? record.paths.filter((path): path is string => typeof path === "string") : [];
          await removeMarkedLocks(paths, this.marker(match[1]!));
        } catch {
          // An unreadable record lists nothing this runner can prove is its own.
        }
        await rm(join(this.directory, name), { force: true });
      }
    })();
    return this.recovery;
  }

  /** Runs one deletion with a journaled keeper, or refuses once shutdown has begun. Deletions
   * queue per common Git directory. Explicit deletions wait briefly for checkouts; only callers
   * with durable replay opt into immediate deferral.
   * Checkout mode registers activity under that same FIFO but releases it before executing Git. */
  async run<T>(operation: (keeper: WorktreeLockKeeper) => Promise<T>, repoKey?: string,
    mode: "deletion" | "replay" | "checkout" = "deletion", waitSignal?: AbortSignal): Promise<T> {
    if (this.closed) throw shuttingDown();
    await this.recover();
    if (this.closed) throw shuttingDown();
    const operationId = randomUUID();
    const marker = this.marker(operationId);
    let finish!: () => void;
    const controller = new AbortController();
    const cancelWait = () => controller.abort();
    if (waitSignal?.aborted) cancelWait();
    else waitSignal?.addEventListener("abort", cancelWait, { once: true });
    const entry = { controller, done: new Promise<void>((resolve) => { finish = resolve; }) };
    this.active.set(operationId, entry);
    let paths: readonly string[] = [];
    const keeper: WorktreeLockKeeper = {
      marker,
      record: async (recorded) => {
        paths = [...recorded];
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const journal = this.journalPath(operationId);
        await writeFile(`${journal}.tmp`, JSON.stringify({ runnerId: this.runnerId, paths }), { mode: 0o600 });
        await rename(`${journal}.tmp`, journal);
      },
      // Runs only from this operation, so never while its own acquisition is still going on.
      release: async () => {
        await removeMarkedLocks(paths, marker);
        paths = [];
        await rm(this.journalPath(operationId), { force: true });
      },
      assertActive: () => {
        if (controller.signal.aborted) throw shuttingDown();
      },
    };
    let releaseRepoSlot: (() => void) | undefined;
    let checkoutKey: string | undefined;
    try {
      if (repoKey) {
        const deadline = Date.now() + REF_DELETION_CHECKOUT_WAIT_MS;
        for (;;) {
          const slot = await this.acquireRepoSlot(repoKey, controller.signal);
          releaseRepoSlot = slot.release;
          if (mode === "checkout") {
            checkoutKey = slot.key;
            if (!this.checkouts.has(slot.key)) {
              let resolve!: () => void;
              const done = new Promise<void>((finish) => { resolve = finish; });
              this.checkoutIdle.set(slot.key, { done, resolve });
            }
            this.checkouts.set(slot.key, (this.checkouts.get(slot.key) ?? 0) + 1);
            slot.release();
            releaseRepoSlot = undefined;
            break;
          }
          const idle = this.checkoutIdle.get(slot.key);
          if (!idle) break;
          // Never hold the FIFO while awaiting a long checkout: new checkouts stay parallel.
          slot.release();
          releaseRepoSlot = undefined;
          const remaining = deadline - Date.now();
          if (mode === "replay" || remaining <= 0) {
            throw new WorktreeRefDeletionRefusal("a checkout is in progress; try again after it finishes");
          }
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => settle(shuttingDown());
            const timer = setTimeout(() => settle(new WorktreeRefDeletionRefusal(
              "a checkout is in progress; try again after it finishes")), remaining);
            const settle = (error?: Error) => {
              clearTimeout(timer);
              controller.signal.removeEventListener("abort", onAbort);
              if (error) reject(error); else resolve();
            };
            controller.signal.addEventListener("abort", onAbort, { once: true });
            if (controller.signal.aborted) onAbort();
            else void idle.done.then(() => settle());
          });
          // Recheck under the lane; another checkout may have been admitted in the meantime.
        }
      }
      waitSignal?.removeEventListener("abort", cancelWait);
      keeper.assertActive();
      if (checkoutKey) {
        // Once admitted, the command owns only Git's ordinary locks. Preserve its previous
        // shutdown behavior: drain tracks queued checkouts and journaled deletions, not this Git.
        this.active.delete(operationId);
        finish();
      }
      return await operation(keeper);
    } finally {
      waitSignal?.removeEventListener("abort", cancelWait);
      if (checkoutKey) {
        const remaining = this.checkouts.get(checkoutKey)! - 1;
        if (remaining) this.checkouts.set(checkoutKey, remaining);
        else {
          this.checkouts.delete(checkoutKey);
          this.checkoutIdle.get(checkoutKey)?.resolve();
          this.checkoutIdle.delete(checkoutKey);
          // Only a checkout-to-idle transition wakes durable cleanup. Deletions never emit it.
          if (!this.closed) this.onCheckoutIdle?.(checkoutKey);
        }
      }
      await keeper.release().catch(() => undefined);
      releaseRepoSlot?.();
      this.active.delete(operationId);
      finish();
    }
  }

  /**
   * Stop admitting deletions, cancel the running ones and wait up to `timeoutMs` for them to stop.
   * True when every one stopped, having released its own locks and journal entry. False leaves the
   * rest journaled, never removed from under an acquisition that may still run, for `recover`.
   */
  async drain(timeoutMs: number): Promise<boolean> {
    this.closed = true;
    const running = [...this.active.values()];
    for (const entry of running) entry.controller.abort();
    if (!running.length) return true;
    let timer: NodeJS.Timeout | undefined;
    const joined = await Promise.race([
      Promise.all(running.map((entry) => entry.done)).then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timer);
    return joined;
  }

  close(): void {
    this.closed = true;
  }
}

/** Host Git follows a directory symlink inside the session-writable `refs` and `logs` trees, so a
 * path the sandbox redirected must be refused before Git runs, not after. */
async function assertPlainRefPath(root: string, relative: string): Promise<void> {
  const parts = relative.split("/");
  let current = root;
  const rootEntry = await lstat(root).catch(() => null);
  if (rootEntry && (!rootEntry.isDirectory() || rootEntry.isSymbolicLink())) {
    throw new WorktreeRefDeletionRefusal("a ref's storage path is not a plain file or directory");
  }
  if (!rootEntry) return;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]!);
    const entry = await lstat(current).catch(() => null);
    if (!entry) return;
    const last = index === parts.length - 1;
    if (entry.isSymbolicLink() || (last ? !entry.isFile() : !entry.isDirectory())) {
      throw new WorktreeRefDeletionRefusal("a ref's storage path is not a plain file or directory");
    }
  }
}

/** The exact ref's value, or undefined when it is gone. Never a revision lookup: `rev-parse` would
 * also accept `refs/heads/AUTO_MERGE` for `AUTO_MERGE`. A sequencer leftover is a file in the
 * worktree's admin directory, already proved to be a plain file. */
async function currentValue(
  git: GitRunner,
  env: NodeJS.ProcessEnv,
  scope: WorktreeRefDeletionScope,
  entry: Classified,
): Promise<string | undefined> {
  if (entry.kind === "sequencer") {
    let content: string;
    try {
      content = (await readFile(join(scope.worktreeGitDir, entry.ref), "utf8")).trim();
    } catch {
      return undefined;
    }
    if (!OBJECT_ID.test(content)) throw new WorktreeRefDeletionRefusal(`${entry.ref} does not hold an object id`);
    return content;
  }
  const result = await git([...SAFE_CONFIG, "for-each-ref", "--format=%(refname)%00%(objectname)", entry.ref], { env });
  if (result.code !== 0) throw new WorktreeRefDeletionRefusal("the session's refs could not be read");
  for (const line of result.stdout.split("\n")) {
    const [name, value] = line.split("\0");
    if (name === entry.ref) return value;
  }
  return undefined;
}

/** The only Git a runner deletes refs with: confined on Linux, refused everywhere else (#3316). An
 * unconfined host Git would follow a directory the session swapped for a symlink after the path
 * checks, so a platform without an equivalent confinement gets no deletion at all. */
export async function refDeletionGitRunner(
  scope: WorktreeRefDeletionScope,
  options: { platform?: NodeJS.Platform; findBwrap?: () => Promise<string | undefined> } = {},
): Promise<GitRunner> {
  if ((options.platform ?? process.platform) !== "linux") {
    throw new WorktreeRefDeletionRefusal(
      "runner-managed ref deletion needs the runner's bubblewrap confinement, which only Linux runners provide",
    );
  }
  const bwrap = await (options.findBwrap ?? findBubblewrap)();
  if (!bwrap) throw new WorktreeRefDeletionRefusal("bubblewrap is required to delete refs on this runner");
  return confinedGitRunner(scope, bwrap);
}

/** Host Git with no confinement. Only tests use it, on fixtures no session can change. */
export const unconfinedGitRunnerForTests: GitRunner = runGit;

/** Refuse intrinsically invalid requests before waiting for checkout activity. The deletion
 * repeats these reads inside its coordinated scope; this preflight grants no mutation authority. */
export async function preflightOwnedWorktreeRefs(
  scope: WorktreeRefDeletionScope, requests: readonly WorktreeRefDeletionRequest[], git: GitRunner,
): Promise<Classified[]> {
  if (!posix.isAbsolute(scope.worktreeGitDir) || !posix.isAbsolute(scope.commonGitDir) ||
      posix.dirname(scope.worktreeGitDir) !== posix.join(scope.commonGitDir, "worktrees")) {
    throw new WorktreeRefDeletionRefusal("the worktree's Git registration could not be verified");
  }
  const env = gitEnvironment(scope);
  const owned = new Set(scope.ownedBranches.filter((branch) => branch.length > 0));
  const needsRemotes = requests.some((request) => request.ref.startsWith("refs/remotes/"));
  const remotes = needsRemotes ? await configuredRemotes(git, env) : new Set<string>();
  const classified = requests.map((request) => classify(request, owned, remotes));

  if (classified.some((entry) => entry.kind === "sequencer")) {
    for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD"]) {
      if (await exists(join(scope.worktreeGitDir, marker))) {
        throw new WorktreeRefDeletionRefusal(
          "a rebase or merge is in progress in this worktree; finish or abort it before clearing its refs",
        );
      }
    }
    if (await exists(join(scope.worktreeGitDir, "sequencer"))) {
      throw new WorktreeRefDeletionRefusal(
        "a cherry-pick or revert sequence is in progress in this worktree; run git cherry-pick --quit " +
        "(or --abort) there first, then delete the refs it could not remove",
      );
    }
  }
  for (const entry of classified) {
    if (entry.kind === "sequencer") {
      await assertPlainRefPath(scope.worktreeGitDir, entry.ref);
      await assertPlainRefPath(join(scope.worktreeGitDir, "logs"), entry.ref);
    } else {
      await assertPlainRefPath(join(scope.commonGitDir, "refs"), entry.ref.slice("refs/".length));
      await assertPlainRefPath(join(scope.commonGitDir, "logs", "refs"), entry.ref.slice("refs/".length));
    }
  }

  return classified;
}

export async function deleteOwnedWorktreeRefs(
  scope: WorktreeRefDeletionScope,
  requests: readonly WorktreeRefDeletionRequest[],
  git: GitRunner,
  locks: WorktreeLockKeeper = ephemeralLockKeeper(),
): Promise<WorktreeRefDeletionResult> {
  const env = gitEnvironment(scope);
  const guarded: GitRunner = (args, options) => {
    locks.assertActive();
    return git(args, options);
  };
  const classified = await preflightOwnedWorktreeRefs(scope, requests, guarded);

  const branches = classified.filter((entry): entry is Extract<Classified, { kind: "branch" }> => entry.kind === "branch");
  // A worktree that checks a branch out between the scan and the deletion would be left on a branch
  // that no longer exists. Holding every worktree's HEAD.lock and index.lock across the scan and the
  // transaction makes such a checkout fail instead (see lockWorktrees for the remaining window).
  if (branches.length) await lockWorktrees(scope.commonGitDir, locks);
  try {
    for (const entry of branches) {
      if (await branchInUse(scope.commonGitDir, entry.branch)) {
        throw new WorktreeRefDeletionRefusal(`${entry.ref} is checked out or being rebased in a worktree`);
      }
    }
    const deleted: Classified[] = [];
    const absent: string[] = [];
    for (const entry of classified) {
      const current = await currentValue(guarded, env, scope, entry);
      if (current === undefined) {
        absent.push(entry.ref);
        continue;
      }
      if (current !== entry.oldOid) {
        throw new WorktreeRefDeletionRefusal(`${entry.ref} no longer has the expected value; nothing was deleted`);
      }
      deleted.push(entry);
    }
    if (deleted.length) {
      // The last cancellable step. Once Git commits the deletion, the check below always runs.
      const result = await guarded([...SAFE_CONFIG, "update-ref", "--no-deref", "--stdin"], {
        env, input: deleted.map((entry) => `delete ${entry.ref} ${entry.oldOid}\n`).join(""),
      });
      if (result.code !== 0) {
        throw new WorktreeRefDeletionRefusal("Git refused the deletion, for example because a ref changed; nothing was deleted");
      }
      // A writer that bypasses Git's lock can still point a HEAD at the branch meanwhile. Put every
      // deleted ref back rather than leave that worktree on a branch that is gone.
      for (const entry of branches) {
        if (!deleted.includes(entry) || !await branchInUse(scope.commonGitDir, entry.branch)) continue;
        const restored = await git([...SAFE_CONFIG, "update-ref", "--no-deref", "--stdin"], {
          env, input: deleted.map((item) => `create ${item.ref} ${item.oldOid}\n`).join(""),
        });
        if (restored.code === 0) {
          throw new WorktreeRefDeletionRefusal(`${entry.ref} was checked out while it was being deleted; every ref was restored`);
        }
        throw new WorktreeRefDeletionRefusal(
          `${entry.ref} was checked out while it was being deleted, and the deleted refs could not be restored: ` +
            deleted.map((item) => `${item.ref} was ${item.oldOid}`).join(", "),
          deleted.map((item) => ({ ref: item.ref, oldOid: item.oldOid })),
        );
      }
    }
    return {
      deleted: deleted.map((entry) => entry.ref),
      deletedRefs: deleted.map((entry) => ({ ref: entry.ref, oldOid: entry.oldOid })),
      absent,
    };
  } finally {
    if (branches.length) await locks.release();
  }
}
