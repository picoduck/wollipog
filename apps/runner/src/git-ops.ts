/**
 * Git/PR operations on a session worktree. Runs `git`/`gh` in the session's native
 * host or selected WSL distro via an async-scoped execution context.
 *
 * The pure parsers (parsePorcelain / githubSlug / pickPrUrl) are exported and unit-
 * tested; the exec-backed functions are verified end-to-end against the running stack
 * (a throwaway repo + worktree session). Child processes are time-bounded so a hung
 * git/gh can't wedge a request.
 */

import { agentContextKey, safeHttpUrl } from "@wollipog/protocol";
import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, openSync, readSync, closeSync, rmSync } from "node:fs";
import { copyFile, readdir, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type {
  GitAction,
  GitActionData,
  GitChecksSummary,
  GitCommitInfo,
  GitDiffFile,
  GitDiffInfo,
  GitDiffLine,
  GitDiffScope,
  GitDiffStats,
  GitErrorCode,
  GitFileChange,
  GitHunk,
  GitHubReviewSyncInfo,
  GitHubReviewThread,
  GitPrInfo,
  GitPrSummary,
  GitRequestDiffInfo,
  GitRepositoryFacts,
  GitStatusInfo,
  GitSummaryInfo,
  ForgeProvider,
  ForgeReviewSyncInfo,
  ForgeReviewThread,
  GitForgeInfo,
  AgentContext,
} from "@wollipog/protocol";
import { runContextCommand } from "./context-command.js";
// Function-level use only: campaign-forge-status imports this module's check-rollup helpers.
import { contextGhRunner, type GhRunner } from "./campaign-forge-status.js";
import { githubMergeQueueFacts } from "./pull-request-queue.js";
import { mergePullRequest, readPullRequestMergeFacts } from "./pull-request-merge.js";

export { safeHttpUrl };

/** A git-action failure the UI reacts to by code (stale diff / index conflict → refetch). */
export class GitOpError extends Error {
  constructor(
    message: string,
    readonly code: GitErrorCode,
  ) {
    super(message);
  }
}

/** Per-session context a git action runs with, resolved from the box store's meta.json. */
export interface GitActionContext {
  /** Session kind — gates the linked-worktree assertion + branch-relative scopes. */
  useWorktree: boolean;
  /** Turn-start snapshot tree sha from box meta.json. undefined = never captured; null = capture failed. */
  lastTurnBaseTree?: string | null;
  /** Native host or a named WSL distro. Omitted by old callers/tests means native. */
  context?: AgentContext;
}

// Bound child processes so a hung credential prompt, pre-push hook, or stuck
// `gh pr create` can't wedge a request forever (the control plane gives up too,
// but without a kill the child could still push/PR later).
const GIT_TIMEOUT_MS = 30_000;
const GH_TIMEOUT_MS = 45_000;
const GH_REVIEW_MAX_BUFFER = 8 * 1024 * 1024;
const GH_REVIEW_PAGE_SIZE = 100;
const GH_REVIEW_MAX_PAGES = 5;
const GH_REVIEW_BODY_MAX = 4_000;
const GLAB_TIMEOUT_MS = 45_000;
const FORGE_MAX_BUFFER = 8 * 1024 * 1024;
const GITLAB_REVIEW_PAGE_SIZE = 100;
const GITLAB_REVIEW_MAX_PAGES = 5;
// GitLab caps a merge request's changes_count at "1000+", so ten full pages cover every count it
// reports exactly; anything larger is already incomplete.
const GITLAB_DIFF_PAGE_SIZE = 100;
const GITLAB_DIFF_MAX_PAGES = 10;

const GH_REVIEW_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      headRefOid baseRefOid
      reviewThreads(first:100,after:$cursor){
        pageInfo{hasNextPage endCursor}
        nodes{
          id isResolved isOutdated subjectType path line originalLine diffSide
          comments(first:100){
            nodes{databaseId body url createdAt updatedAt author{login} commit{oid} originalCommit{oid} replyTo{databaseId}}
          }
        }
      }
    }
  }
}`;

/** Per-invocation extras a git call may need beyond cwd+argv. */
export interface GitRunOpts {
  /** Extra env merged over process.env (temp-index snapshots: GIT_INDEX_FILE=<tmp>). */
  env?: Record<string, string>;
  /** Text piped to git's stdin, then stdin is closed (per-hunk staging: the patch for `git apply … -`). */
  stdin?: string;
  /** Override the default 30s guard. The guard exists for credential prompts/hooks; purely local
   * commands (worktree snapshots on big repos) can legitimately need longer. */
  timeoutMs?: number;
  /** Override the default 64 MiB stdout ceiling. Lower it for reads whose output a caller cannot
   * bound in advance, so an unexpectedly huge response is abandoned cheaply instead of buffered to
   * the shared maximum first. Exceeding it kills git and rejects, exactly as the default does. */
  maxBuffer?: number;
}

/** Default stdout ceiling for one git invocation; `GitRunOpts.maxBuffer` narrows it per call. */
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * All `git` invocations go through this indirection. Production runs the real, time-bounded
 * `execFile("git", …)`; tests can swap it (via `setGitRunnerForTests`) to assert exact argv and
 * simulate ref-existence for the merge-base fallback — Node's plain test runner can't redefine the
 * non-configurable `child_process.execFile` export, so a seam here is the reliable way to mock it.
 * A rejecting runner mimics a non-zero git exit; the string it resolves is treated as stdout.
 * Two-arg test fakes remain assignable — `opts` only matters to calls that pass it.
 */
type GitRunner = (cwd: string, args: string[], opts?: GitRunOpts) => Promise<string>;

// Callback-form execFile (not promisify) because stdin needs the child handle. The rejection
// keeps promisify's shape (err.stdout/err.stderr attached) — stage errors read err.stderr.
const executionContext = new AsyncLocalStorage<AgentContext>();

/** Scope git/gh operations to a session context without leaking it across concurrent sessions. */
export function withGitExecutionContext<T>(context: AgentContext, fn: () => Promise<T>): Promise<T> {
  return executionContext.run(context, fn);
}

const realGitRunner: GitRunner = (cwd, args, opts) => {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  if (context.kind === "wsl") {
    return runContextCommand(context, "git", args, {
      cwd,
      env: opts?.env,
      stdin: opts?.stdin,
      timeoutMs: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: opts?.maxBuffer ?? GIT_MAX_BUFFER_BYTES,
    }).then((result) => result.stdout);
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd,
        timeout: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: opts?.maxBuffer ?? GIT_MAX_BUFFER_BYTES,
        env: opts?.env ? { ...process.env, ...opts.env } : undefined,
      },
      (err, stdout, stderr) => (err ? reject(Object.assign(err as Error, { stdout, stderr })) : resolve(stdout)),
    );
    if (child.stdin) {
      // EPIPE guard: if git exits before the write lands, the callback's err carries the real failure.
      child.stdin.on("error", () => {});
      child.stdin.end(opts?.stdin ?? "");
    }
  });
};

let gitRunner: GitRunner = realGitRunner;

/** Test-only: replace the git runner. Pass no argument to restore the real one. */
export function setGitRunnerForTests(runner?: GitRunner): void {
  gitRunner = runner ?? realGitRunner;
}

/** True only for Git failures that prove the requested repository is permanently unavailable.
 * Callers may treat these as an already-clean terminal state; permission, lock, timeout, and
 * transport failures deliberately remain retryable. */
export function isMissingGitRepositoryError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown; stderr?: unknown } | null;
  const detail = `${typeof candidate?.message === "string" ? candidate.message : ""}\n` +
    `${typeof candidate?.stderr === "string" ? candidate.stderr : ""}`;
  return /not a git repository|cannot change to [^\r\n]+(?:no such file or directory|system cannot find the path specified)/i
    .test(detail.slice(0, 4_096));
}

async function git(cwd: string, args: string[], opts?: GitRunOpts): Promise<string> {
  return gitRunner(cwd, args, opts);
}

/** git that swallows errors and returns "" — for best-effort reads. */
async function gitSoft(cwd: string, args: string[], opts?: GitRunOpts): Promise<string> {
  try {
    return await git(cwd, args, opts);
  } catch {
    return "";
  }
}

export interface GitPathMetadata {
  exists: boolean;
  mtimeMs: number | null;
}

type GitPathMetadataReader = (
  cwd: string,
  gitPath: string,
  context: AgentContext,
) => Promise<GitPathMetadata>;

/** Files returned by git rev-parse live inside the selected execution boundary. Native paths can
 * use Node stat; WSL paths must stay in WSL and use GNU stat. */
const realGitPathMetadataReader: GitPathMetadataReader = async (cwd, gitPath, context) => {
  try {
    if (context.kind === "wsl") {
      const { stdout } = await runContextCommand(context, "stat", ["-c", "%Y", "--", gitPath], {
        cwd,
        timeoutMs: GIT_TIMEOUT_MS,
      });
      const seconds = stdout.trim();
      return /^\d+$/.test(seconds)
        ? { exists: true, mtimeMs: Number(seconds) * 1_000 }
        : { exists: true, mtimeMs: null };
    }
    const info = await stat(isAbsolute(gitPath) ? gitPath : resolve(cwd, gitPath));
    return { exists: true, mtimeMs: Number.isFinite(info.mtimeMs) ? Math.trunc(info.mtimeMs) : null };
  } catch {
    return { exists: false, mtimeMs: null };
  }
};

let gitPathMetadataReader: GitPathMetadataReader = realGitPathMetadataReader;

/** Test-only seam for native/WSL git metadata paths. Pass no argument to restore production. */
export function setGitPathMetadataReaderForTests(reader?: GitPathMetadataReader): void {
  gitPathMetadataReader = reader ?? realGitPathMetadataReader;
}

type RemoteRefsMetadataReader = (
  cwd: string,
  commonDir: string,
  context: AgentContext,
) => Promise<GitPathMetadata>;

const MAX_REMOTE_REF_FILES = 4_096;

function commonGitPath(
  cwd: string,
  commonDir: string,
  relativePath: string,
  context: AgentContext,
): string {
  if (context.kind === "wsl") {
    return commonDir.replace(/\/+$/, "") + "/" + relativePath;
  }
  const root = isAbsolute(commonDir) ? commonDir : resolve(cwd, commonDir);
  return join(root, ...relativePath.split("/"));
}

async function newestNativeRefMtime(root: string): Promise<GitPathMetadata> {
  let visited = 0;
  let newest: number | null = null;
  const visit = async (dir: string): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
    for (const entry of entries) {
      if (++visited > MAX_REMOTE_REF_FILES) return false;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!await visit(path)) return false;
        continue;
      }
      try {
        const info = await stat(path);
        if (!Number.isFinite(info.mtimeMs)) return false;
        newest = Math.max(newest ?? 0, Math.trunc(info.mtimeMs));
      } catch {
        return false;
      }
    }
    return true;
  };
  return await visit(root)
    ? { exists: newest !== null, mtimeMs: newest }
    : { exists: true, mtimeMs: null };
}

/** Remote-tracking refs are repository-common even when status runs inside a linked worktree. */
const realRemoteRefsMetadataReader: RemoteRefsMetadataReader = async (cwd, commonDir, context) => {
  const refsDir = commonGitPath(cwd, commonDir, "refs/remotes", context);
  const packedRefs = commonGitPath(cwd, commonDir, "packed-refs", context);
  let loose: GitPathMetadata;
  if (context.kind === "wsl") {
    const directory = await gitPathMetadataReader(cwd, refsDir, context);
    if (!directory.exists) {
      loose = { exists: false, mtimeMs: null };
    } else {
      try {
        const { stdout } = await runContextCommand(
          context,
          "find",
          [refsDir, "-type", "f", "-printf", "%T@\n"],
          { cwd, timeoutMs: GIT_TIMEOUT_MS },
        );
        let newest: number | null = null;
        let count = 0;
        for (const line of stdout.split("\n").filter(Boolean)) {
          if (++count > MAX_REMOTE_REF_FILES) return { exists: true, mtimeMs: null };
          const seconds = Number(line.trim());
          if (!Number.isFinite(seconds) || seconds < 0) return { exists: true, mtimeMs: null };
          newest = Math.max(newest ?? 0, Math.trunc(seconds * 1_000));
        }
        loose = { exists: newest !== null, mtimeMs: newest };
      } catch {
        loose = { exists: true, mtimeMs: null };
      }
    }
  } else {
    loose = await newestNativeRefMtime(refsDir);
  }
  const packed = await gitPathMetadataReader(cwd, packedRefs, context);
  if ((loose.exists && loose.mtimeMs === null) || (packed.exists && packed.mtimeMs === null)) {
    return { exists: true, mtimeMs: null };
  }
  const timestamps = [loose.mtimeMs, packed.mtimeMs].filter((value): value is number => value !== null);
  return timestamps.length > 0
    ? { exists: true, mtimeMs: Math.max(...timestamps) }
    : { exists: false, mtimeMs: null };
};

let remoteRefsMetadataReader: RemoteRefsMetadataReader = realRemoteRefsMetadataReader;

/** Test-only seam for repository-common remote-ref metadata. */
export function setRemoteRefsMetadataReaderForTests(reader?: RemoteRefsMetadataReader): void {
  remoteRefsMetadataReader = reader ?? realRemoteRefsMetadataReader;
}

/** The snapshot's git steps are purely local (no credential prompts/hooks), so they may run
 * longer than the default guard — a big repo's first add -A re-hash can take a while. */
const SNAPSHOT_TIMEOUT_MS = 120_000;

const GIT_OID_RE = /^[a-f0-9]{40,64}$/u;

export interface CaptureWorktreeTreeOptions {
  /** Pre-resolved absolute git-dir to avoid a duplicate `rev-parse --absolute-git-dir`. */
  gitDir?: string;
  /** Skip the clean-worktree `HEAD^{tree}` fast path (e.g., caller already proved the worktree is dirty). */
  skipCleanFastPath?: boolean;
}

function parseGitDirAndHead(raw: string): { gitDir: string; head: string } | null {
  const lines = raw.replace(/\r?\n$/u, "").split(/\r?\n/u);
  if (lines.length < 2) return null;
  const head = lines.pop()!.trim();
  const gitDir = lines.join("\n").trim();
  if (!gitDir || !GIT_OID_RE.test(head)) return null;
  return { gitDir, head };
}

function parseCleanStatusV2Head(stdout: string): string | null {
  let branchOid: string | null = null;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("# ")) {
      if (rawLine.startsWith("# branch.oid ")) {
        const candidate = rawLine.slice("# branch.oid ".length).trim();
        if (GIT_OID_RE.test(candidate)) branchOid = candidate;
      }
      continue;
    }
    return null;
  }
  return branchOid;
}

/**
 * Snapshot the ENTIRE current worktree state (tracked changes + non-ignored untracked files) as a
 * dangling TREE object via a throwaway index. The REAL index is never touched; no refs are created.
 * Trees are content-addressed, so identical states re-use the same object, and dangling ones are
 * exactly what `git gc` prunes — consumers must treat a missing tree as "snapshot expired".
 *
 * Fast path: when a read-only `--no-optional-locks status --porcelain=v2 --branch` confirms zero
 * staged, unstaged, submodule, or non-ignored untracked changes against an exact commit OID,
 * resolve `${cleanStatusHead}^{tree}` from that immutable commit OID directly without copying
 * `.git/index` or running `add -A` / `write-tree`.
 */
export async function captureWorktreeTree(
  cwd: string,
  options?: CaptureWorktreeTreeOptions,
): Promise<string> {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  let gitDir = options?.gitDir?.trim() ?? "";

  if (!options?.skipCleanFastPath) {
    const statusPromise = git(
      cwd,
      ["--no-optional-locks", "--no-replace-objects", "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=none", "--no-renames"],
      { timeoutMs: SNAPSHOT_TIMEOUT_MS },
    ).then((stdout) => ({ ok: true as const, stdout }), () => ({ ok: false as const, stdout: "" }));

    let cleanCommitOid: string | null = null;
    if (gitDir) {
      const status = await statusPromise;
      cleanCommitOid = status.ok ? parseCleanStatusV2Head(status.stdout) : null;
    } else {
      const [revParseRaw, status] = await Promise.all([
        gitSoft(cwd, ["rev-parse", "--absolute-git-dir", "HEAD"]),
        statusPromise,
      ]);
      const parsed = parseGitDirAndHead(revParseRaw);
      if (parsed) {
        gitDir = parsed.gitDir;
        const statusHead = status.ok ? parseCleanStatusV2Head(status.stdout) : null;
        if (statusHead !== null && statusHead === parsed.head) {
          cleanCommitOid = parsed.head;
        }
      } else {
        // Unborn HEAD or a test stub that only answers plain `rev-parse --absolute-git-dir`.
        gitDir = (await gitSoft(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
      }
    }
    if (cleanCommitOid) {
      // Resolve the tree from the immutable commit OID reported by `status` with replacement refs
      // disabled, never from mutable `HEAD^{tree}`, so neither a concurrent branch update nor a
      // `git replace` ref can pair commit A's clean status with commit B's tree.
      const commitTree = (await gitSoft(cwd, ["--no-replace-objects", "rev-parse", "--verify", "--quiet", `${cleanCommitOid}^{tree}`])).trim();
      if (GIT_OID_RE.test(commitTree)) {
        return commitTree;
      }
    }
  } else if (!gitDir) {
    gitDir = (await gitSoft(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  }

  // OUTSIDE the worktree — an in-worktree temp file would itself be snapshotted by add -A.
  const indexFile = context.kind === "wsl" ? `/tmp/wollipog-idx-${randomUUID()}` : join(tmpdir(), `wollipog-idx-${randomUUID()}`);
  const opts: GitRunOpts = { env: { GIT_INDEX_FILE: indexFile }, timeoutMs: SNAPSHOT_TIMEOUT_MS };
  try {
    // Seed the temp index from a COPY of the real index when possible: it carries the stat cache
    // (so `add -A` re-hashes only what changed, not the whole tree on every turn) and keeps
    // force-added ignored files tracked (a HEAD seed would treat them as ignored-untracked and
    // silently drop them from the snapshot). Restoring the real index's mtime onto the temp copy
    // BEFORE `add -A` preserves Git's racy-clean detection in one pass without renormalizing
    // non-racy untouched files or running a second full tracked-file pass. Fall back to
    // `read-tree HEAD` when the copy fails (missing index, unusual layouts).
    let seeded = false;
    let restoredIndexMtimeBeforeAdd = false;
    if (gitDir) {
      const realIndex = context.kind === "wsl" ? `${gitDir}/index` : join(gitDir, "index");
      try {
        if (context.kind === "wsl") {
          const copied = await runContextCommand(
            context,
            "sh",
            [
              "-c",
              'if cp --preserve=timestamps -- "$1" "$2" 2>/dev/null; then printf preserved; ' +
                'else cp -- "$1" "$2" && { touch -r "$1" -- "$2" 2>/dev/null && printf preserved || printf copied; }; fi',
              "sh",
              realIndex,
              indexFile,
            ],
            { cwd, timeoutMs: SNAPSHOT_TIMEOUT_MS },
          );
          seeded = true;
          restoredIndexMtimeBeforeAdd = copied.stdout.trim() === "preserved";
        } else {
          let copiedIndexMtime: number | null = null;
          try {
            const mtimeMs = (await stat(realIndex)).mtimeMs;
            // Floor to whole milliseconds so sub-ms rounding can never make the temp index newer
            // than the real index and mask a racy-clean same-size rewrite.
            const floored = Math.floor(mtimeMs) / 1_000;
            if (Number.isFinite(floored) && floored > 0) {
              copiedIndexMtime = floored;
            }
          } catch {
            /* timestamp correction is best-effort; the copied index is still a complete seed */
          }
          await copyFile(realIndex, indexFile);
          seeded = true;
          if (copiedIndexMtime !== null) {
            try {
              await utimes(indexFile, copiedIndexMtime, copiedIndexMtime);
              restoredIndexMtimeBeforeAdd = true;
            } catch {
              /* fallback corrective pass below handles timestamp restoration failure */
            }
          }
        }
      } catch {
        // A failed copy can leave a partial destination. Remove it so read-tree starts from a
        // genuinely absent index and cannot mistake corrupt bytes for a usable fallback seed.
        if (context.kind === "wsl") {
          await runContextCommand(context, "rm", ["-f", "--", indexFile], { cwd, timeoutMs: SNAPSHOT_TIMEOUT_MS })
            .catch(() => {});
        } else {
          await rm(indexFile, { force: true }).catch(() => {});
        }
      }
    }
    if (!seeded) await git(cwd, ["read-tree", "HEAD"], opts);
    await git(cwd, ["add", "-A"], opts); // stages into the TEMP index only; .gitignore respected
    if (!restoredIndexMtimeBeforeAdd) {
      await gitSoft(cwd, ["add", "-u"], opts);
    }
    if (context.kind === "wsl") {
      await runContextCommand(context, "rm", ["-f", "--", `${indexFile}.lock`], { cwd, timeoutMs: SNAPSHOT_TIMEOUT_MS })
        .catch(() => {});
    } else {
      await rm(`${indexFile}.lock`, { force: true }).catch(() => {});
    }
    return (await git(cwd, ["write-tree"], opts)).trim();
  } finally {
    if (context.kind === "wsl") {
      await runContextCommand(context, "rm", ["-f", "--", indexFile, `${indexFile}.lock`], {
        cwd, timeoutMs: SNAPSHOT_TIMEOUT_MS,
      }).catch(() => {});
    } else {
      await Promise.all([
        rm(indexFile, { force: true }).catch(() => {}),
        rm(`${indexFile}.lock`, { force: true }).catch(() => {}),
      ]);
    }
  }
}

/* ------------------------ per-turn checkpoints (v25) ---------------------- */

const CURRENT_CHECKPOINT_REF_ROOT = "refs/wollipog";
const LEGACY_CHECKPOINT_REF_ROOT = "refs/mam";
const CHECKPOINT_REF_ROOTS = [CURRENT_CHECKPOINT_REF_ROOT, LEGACY_CHECKPOINT_REF_ROOT] as const;
const CHECKPOINT_OWNER_HASH = /^[a-f0-9]{64}$/u;
const CHECKPOINT_WORKTREE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

type CheckpointRefKind = "turn" | "fork";

export interface CheckpointRefSyncResult {
  mirroredToCurrent: number;
  mirroredToLegacy: number;
  conflicts: string[];
}

function assertCheckpointSessionId(sessionId: string): void {
  if (sessionId === "owners" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(sessionId)) {
    throw new Error(`invalid checkpoint session id: ${sessionId}`);
  }
}

function checkpointSessionRoot(root: typeof CHECKPOINT_REF_ROOTS[number], sessionId: string, ownerHash?: string): string {
  assertCheckpointSessionId(sessionId);
  if (ownerHash !== undefined && !CHECKPOINT_OWNER_HASH.test(ownerHash)) throw new Error("invalid checkpoint owner hash");
  return ownerHash ? `${root}/owners/${ownerHash}/${sessionId}` : `${root}/${sessionId}`;
}

/** Ref name for a session checkpoint. Session ids are runner-minted slugs (s_<hex>), safe as a
 * ref component. Both namespaces remain live throughout the rollback-compatible release window. */
function checkpointRefName(
  root: typeof CHECKPOINT_REF_ROOTS[number],
  sessionId: string,
  kind: CheckpointRefKind,
  turn: number,
  ownerHash?: string,
  worktreeId?: string,
): string {
  if (worktreeId !== undefined && !CHECKPOINT_WORKTREE_ID.test(worktreeId)) {
    throw new Error("invalid checkpoint worktree id");
  }
  const scope = worktreeId ? `/worktrees/${worktreeId}` : "";
  return `${checkpointSessionRoot(root, sessionId, ownerHash)}${scope}/${kind}-${turn}`;
}

function checkpointRefNames(
  sessionId: string,
  kind: CheckpointRefKind,
  turn: number,
  ownerHash?: string,
  worktreeId?: string,
) {
  return {
    current: checkpointRefName(CURRENT_CHECKPOINT_REF_ROOT, sessionId, kind, turn, ownerHash, worktreeId),
    legacy: checkpointRefName(LEGACY_CHECKPOINT_REF_ROOT, sessionId, kind, turn, ownerHash, worktreeId),
  };
}

async function updateCheckpointRefs(cwd: string, commands: string[]): Promise<void> {
  if (!commands.length) return;
  // update-ref --stdin applies every command as one ref transaction: callers never observe a
  // successful checkpoint in only one namespace because the process died between two commands.
  await git(cwd, ["update-ref", "--stdin"], { stdin: `${commands.join("\n")}\n` });
}

async function readCheckpointRefPair(
  cwd: string,
  names: { current: string; legacy: string },
): Promise<{ current: string | null; legacy: string | null }> {
  const out = await git(cwd, [
    "for-each-ref",
    "--format=%(refname)%09%(objectname)",
    names.current,
    names.legacy,
  ]);
  let current: string | null = null;
  let legacy: string | null = null;
  for (const line of out.split("\n")) {
    const separator = line.indexOf("\t");
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim();
    const oid = line.slice(separator + 1).trim();
    if (name === names.current && oid) current = oid;
    if (name === names.legacy && oid) legacy = oid;
  }
  return { current, legacy };
}

async function anchorCheckpointRef(
  cwd: string,
  sessionId: string,
  kind: CheckpointRefKind,
  turn: number,
  tree: string,
  ownerHash?: string,
  worktreeId?: string,
): Promise<void> {
  const names = checkpointRefNames(sessionId, kind, turn, ownerHash, worktreeId);
  await updateCheckpointRefs(cwd, [
    `update ${names.legacy} ${tree}`,
    `update ${names.current} ${tree}`,
  ]);
}

/** Keep a completed-turn tree alive for provider-native conversation forks. */
export async function anchorForkRef(
  cwd: string,
  sessionId: string,
  turn: number,
  tree: string,
  ownerHash?: string,
  worktreeId?: string,
): Promise<void> {
  await anchorCheckpointRef(cwd, sessionId, "fork", turn, tree, ownerHash, worktreeId);
}

/** Anchor a snapshot tree as real refs so `git gc` can never prune it (unlike the dangling
 * lastTurnBaseTree, which is only best-effort). Refs may point at tree objects directly. */
export async function anchorTurnRef(
  cwd: string,
  sessionId: string,
  turn: number,
  tree: string,
  ownerHash?: string,
  worktreeId?: string,
): Promise<void> {
  await anchorCheckpointRef(cwd, sessionId, "turn", turn, tree, ownerHash, worktreeId);
}

/** Read a session's checkpoint tree for `turn` (null = never anchored / deleted). The current
 * namespace is probed first, but the legacy value is still checked: after a downgrade an old
 * runner can update only refs/mam, so silently preferring a stale current ref would rewind files
 * to the wrong tree. Divergence therefore fails closed for explicit repair. */
export async function readTurnRef(
  cwd: string,
  sessionId: string,
  turn: number,
  ownerHash?: string,
  worktreeId?: string,
): Promise<string | null> {
  const names = checkpointRefNames(sessionId, "turn", turn, ownerHash, worktreeId);
  let pair: { current: string | null; legacy: string | null };
  try {
    pair = await readCheckpointRefPair(cwd, names);
    if (pair.current && pair.legacy && pair.current !== pair.legacy) {
      // update-ref commits atomically for writers, but a concurrent reader can straddle the
      // transaction. Only a mismatch that survives a fresh read is durable divergence.
      pair = await readCheckpointRefPair(cwd, names);
    }
  } catch {
    // Checkpoint lookup is a soft read. A missing/unreadable repository must not prevent the
    // provider turn from running; only two successfully-read, durably divergent refs fail closed.
    return null;
  }
  if (pair.current && pair.legacy && pair.current !== pair.legacy) {
    throw new Error(
      `checkpoint refs diverged for session ${sessionId} turn ${turn}: ${names.current}=${pair.current}, ${names.legacy}=${pair.legacy}`,
    );
  }
  return pair.current ?? pair.legacy;
}

/** Remove one prepared checkpoint ref without disturbing earlier turns or fork points. */
export async function deleteTurnRef(
  cwd: string,
  sessionId: string,
  turn: number,
  ownerHash?: string,
  worktreeId?: string,
): Promise<void> {
  const names = checkpointRefNames(sessionId, "turn", turn, ownerHash, worktreeId);
  await updateCheckpointRefs(cwd, [`delete ${names.current}`, `delete ${names.legacy}`]);
}

async function listCheckpointRefs(
  cwd: string,
  sessionId: string,
  root: typeof CHECKPOINT_REF_ROOTS[number],
  ownerHash?: string,
): Promise<Map<string, string>> {
  const prefix = `${checkpointSessionRoot(root, sessionId, ownerHash)}/`;
  const out = await git(cwd, ["for-each-ref", "--format=%(refname)%09%(objectname)", prefix]);
  const refs = new Map<string, string>();
  for (const line of out.split("\n")) {
    const separator = line.indexOf("\t");
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim();
    const oid = line.slice(separator + 1).trim();
    if (!name.startsWith(prefix) || !oid) continue;
    const suffix = name.slice(prefix.length);
    if (/^(?:(?:turn|fork)-[1-9]\d*|worktrees\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/(?:turn|fork)-[1-9]\d*)$/.test(suffix)) {
      refs.set(suffix, oid);
    }
  }
  return refs;
}

/** Mirror every known checkpoint for one durable session without deleting either namespace.
 * Conditional verify+create transactions prevent a startup sweep from overwriting a concurrent
 * writer. Divergent pairs are deliberately left untouched and reported to the caller. */
export async function synchronizeCheckpointRefs(
  cwd: string,
  sessionId: string,
  ownerHash?: string,
): Promise<CheckpointRefSyncResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await listCheckpointRefs(cwd, sessionId, CURRENT_CHECKPOINT_REF_ROOT, ownerHash);
    const legacy = await listCheckpointRefs(cwd, sessionId, LEGACY_CHECKPOINT_REF_ROOT, ownerHash);
    const currentPrefix = checkpointSessionRoot(CURRENT_CHECKPOINT_REF_ROOT, sessionId, ownerHash);
    const legacyPrefix = checkpointSessionRoot(LEGACY_CHECKPOINT_REF_ROOT, sessionId, ownerHash);
    const commands: string[] = [];
    const conflicts: string[] = [];
    let mirroredToCurrent = 0;
    let mirroredToLegacy = 0;
    const suffixes = [...new Set([...current.keys(), ...legacy.keys()])].sort();

    for (const suffix of suffixes) {
      const currentOid = current.get(suffix);
      const legacyOid = legacy.get(suffix);
      if (currentOid && legacyOid) {
        if (currentOid !== legacyOid) conflicts.push(suffix);
        continue;
      }
      if (legacyOid) {
        commands.push(
          `verify ${legacyPrefix}/${suffix} ${legacyOid}`,
          `create ${currentPrefix}/${suffix} ${legacyOid}`,
        );
        mirroredToCurrent++;
      } else if (currentOid) {
        commands.push(
          `verify ${currentPrefix}/${suffix} ${currentOid}`,
          `create ${legacyPrefix}/${suffix} ${currentOid}`,
        );
        mirroredToLegacy++;
      }
    }

    try {
      await updateCheckpointRefs(cwd, commands);
      return { mirroredToCurrent, mirroredToLegacy, conflicts };
    } catch (error) {
      if (attempt === 1) throw error;
      // A concurrent writer may have created or changed one of the verified refs. Re-read once;
      // the next pass either observes a stable pair or surfaces the real failure.
    }
  }
  return { mirroredToCurrent: 0, mirroredToLegacy: 0, conflicts: [] };
}

/** Explicit offline adoption: copy a legacy session namespace into one attested owner namespace.
 * Source refs are verified in the same transaction and deliberately retained for rollback. */
export async function adoptLegacyCheckpointRefs(cwd: string, sessionId: string, ownerHash: string): Promise<number> {
  const legacyCurrent = await listCheckpointRefs(cwd, sessionId, CURRENT_CHECKPOINT_REF_ROOT);
  const legacyMam = await listCheckpointRefs(cwd, sessionId, LEGACY_CHECKPOINT_REF_ROOT);
  const ownedCurrent = await listCheckpointRefs(cwd, sessionId, CURRENT_CHECKPOINT_REF_ROOT, ownerHash);
  const ownedMam = await listCheckpointRefs(cwd, sessionId, LEGACY_CHECKPOINT_REF_ROOT, ownerHash);
  const suffixes = [...new Set([...legacyCurrent.keys(), ...legacyMam.keys()])].sort();
  const commands: string[] = [];
  let adopted = 0;
  const sourceCurrentRoot = checkpointSessionRoot(CURRENT_CHECKPOINT_REF_ROOT, sessionId);
  const sourceMamRoot = checkpointSessionRoot(LEGACY_CHECKPOINT_REF_ROOT, sessionId);
  const targetCurrentRoot = checkpointSessionRoot(CURRENT_CHECKPOINT_REF_ROOT, sessionId, ownerHash);
  const targetMamRoot = checkpointSessionRoot(LEGACY_CHECKPOINT_REF_ROOT, sessionId, ownerHash);
  for (const suffix of suffixes) {
    const current = legacyCurrent.get(suffix);
    const mam = legacyMam.get(suffix);
    if (current && mam && current !== mam) throw new Error(`legacy checkpoint refs diverged for ${sessionId}/${suffix}`);
    const oid = current ?? mam!;
    const targetCurrent = ownedCurrent.get(suffix);
    const targetMam = ownedMam.get(suffix);
    if ((targetCurrent && targetCurrent !== oid) || (targetMam && targetMam !== oid)) {
      throw new Error(`owned checkpoint target conflicts for ${sessionId}/${suffix}`);
    }
    if (current) commands.push(`verify ${sourceCurrentRoot}/${suffix} ${current}`);
    if (mam) commands.push(`verify ${sourceMamRoot}/${suffix} ${mam}`);
    if (!targetCurrent) commands.push(`create ${targetCurrentRoot}/${suffix} ${oid}`);
    if (!targetMam) commands.push(`create ${targetMamRoot}/${suffix} ${oid}`);
    if (!targetCurrent || !targetMam) adopted++;
  }
  await updateCheckpointRefs(cwd, commands);
  return adopted;
}

/** Drop every checkpoint ref a session anchored (session delete / worktree removal). */
export async function deleteTurnRefs(cwd: string, sessionId: string, ownerHash?: string): Promise<void> {
  const refs = new Set<string>();
  for (const root of CHECKPOINT_REF_ROOTS) {
    const prefix = `${checkpointSessionRoot(root, sessionId, ownerHash)}/`;
    const out = await git(cwd, ["for-each-ref", "--format=%(refname)", prefix]);
    for (const ref of out.split("\n")) {
      const name = ref.trim();
      if (name.startsWith(prefix)) refs.add(name);
    }
  }
  await updateCheckpointRefs(cwd, [...refs].sort().map((name) => `delete ${name}`));
}

/**
 * Restore the WORKING TREE to a checkpoint tree (T3-style rewind, files only):
 *  1. delete files that exist now but not in the checkpoint (a plain `git restore` would
 *     leave files the agent created after the checkpoint lying around),
 *  2. write every checkpoint file's content back.
 * The REAL index is untouched (user-owned per the per-hunk staging contract) — staged
 * selections referring to rewound content will read as stale in the Git panel, which
 * re-derives from the worktree on open.
 */
export async function restoreWorktreeToTree(cwd: string, tree: string): Promise<void> {
  await withGitMutation(cwd, () => restoreWorktreeToTreeStep(cwd, tree));
}

async function restoreWorktreeToTreeStep(cwd: string, tree: string): Promise<void> {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  const now = await captureWorktreeTree(cwd);
  // Files added since the checkpoint (present in `now`, absent in `tree`) → delete.
  // -z: NUL-delimited RAW paths — the default core.quotepath C-escapes non-ASCII names,
  // and a newline+trim parser would rm the wrong (escaped) name or miss it entirely.
  const added = await git(cwd, ["diff", "-z", "--name-only", "--diff-filter=A", tree, now, "--"]);
  const root = resolve(cwd);
  for (const name of added.split("\0")) {
    if (!name) continue;
    if (context.kind === "wsl") {
      if (name.startsWith("/") || name.split("/").includes("..")) continue;
      await runContextCommand(context, "rm", ["-f", "--", `${cwd.replace(/\/$/, "")}/${name}`], {
        cwd,
        timeoutMs: SNAPSHOT_TIMEOUT_MS,
      });
      continue;
    }
    // Defense in depth: git emits repo-relative forward-slash paths; never follow one outside
    // (path-BOUNDARY check — a plain startsWith would let "<root>evil" through).
    const abs = resolve(cwd, name);
    if (abs !== root && !abs.startsWith(root + sep)) continue;
    rmSync(abs, { force: true });
  }
  // Write checkpoint content over the worktree (handles modified + deleted-since files).
  await git(cwd, ["restore", "--source", tree, "--worktree", "--", "."]);
}

/* ----------------------------- pure parsers ------------------------------ */

/** Parse `git status --porcelain` output into structured file changes. */
export function parsePorcelain(out: string): GitFileChange[] {
  return out
    .split("\n")
    .filter((l) => l.length > 0)
    .map((line) => ({ status: line.slice(0, 2).trim(), path: line.slice(3).trim() }));
}

/** Keep a pathological repository from turning one status response into an unbounded wire payload.
 * Aggregate counts and hasChanges still describe the complete porcelain snapshot. */
export const MAX_GIT_STATUS_FILES = 1_000;

export interface PorcelainCategoryCounts {
  stagedCount: number;
  modifiedCount: number;
  untrackedCount: number;
  conflictedCount: number;
}

const CONFLICTED_PORCELAIN_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** Count raw porcelain XY columns without collapsing them into exclusive buckets. */
export function parsePorcelainCategories(out: string): PorcelainCategoryCounts {
  const counts: PorcelainCategoryCounts = {
    stagedCount: 0,
    modifiedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
  };
  for (const line of out.split("\n")) {
    if (line.length < 2) continue;
    const code = line.slice(0, 2);
    if (code === "??") {
      counts.untrackedCount++;
      continue;
    }
    if (CONFLICTED_PORCELAIN_CODES.has(code)) counts.conflictedCount++;
    if (code[0] !== " " && code[0] !== "?") counts.stagedCount++;
    if (code[1] !== " " && code[1] !== "?") counts.modifiedCount++;
  }
  return counts;
}

export interface RevListPair {
  /** Commits reachable only from the left side of the three-dot range. */
  left: number;
  /** Commits reachable only from the right side of the three-dot range. */
  right: number;
}

/** Parse one atomic git rev-list --left-right --count response. */
export function parseRevListPair(out: string): RevListPair | null {
  const match = out.trim().match(/^(\d+)\s+(\d+)$/);
  if (!match) return null;
  return { left: Number(match[1]), right: Number(match[2]) };
}

export interface ForgeRemote {
  provider: ForgeProvider | null;
  host: string;
  project: string;
  webUrl: string;
}

/** Parse only network Git remotes. The host is normalized and the project remains slash-delimited
 * so subgroups work. Credentials, query strings, fragments, local paths, traversal, and control
 * characters are rejected before any forge CLI sees the identity. */
export function parseForgeRemote(remote: string): ForgeRemote | null {
  const raw = remote.trim();
  if (!raw || /[\0\r\n]/.test(raw)) return null;
  let host = "";
  let project = "";
  let protocol = "https:";
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      const url = new URL(raw);
      if (!new Set(["http:", "https:", "ssh:"]).has(url.protocol) || url.password ||
          ((url.protocol === "http:" || url.protocol === "https:") && url.username) || url.search || url.hash) return null;
      // An SSH transport port is not the forge's web/API port. glab resolves any custom API host
      // from its exact-host configuration; carrying `:2222` into browser/API URLs is incorrect.
      host = (url.protocol === "ssh:" ? url.hostname : url.host).toLowerCase();
      protocol = url.protocol;
      project = decodeURIComponent(url.pathname.replace(/^\/+/, "").replace(/\.git$/i, ""));
    } else {
      const scp = raw.match(/^(?:[^@/:\s]+@)?([^/:\s]+):(.+)$/);
      if (!scp) return null;
      host = scp[1]!.toLowerCase();
      project = scp[2]!.replace(/^\/+/, "").replace(/\.git$/i, "");
    }
  } catch {
    return null;
  }
  if (!host || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host) ||
      !project || project.length > 512 || /[\0\r\n]/.test(project) || project.includes("\\") ||
      project.split("/").length < 2 || project.split("/").some((part) => !part || part === "." || part === "..")) return null;
  const hostname = host.replace(/:\d+$/, "");
  const provider: ForgeProvider | null = hostname === "github.com"
    ? "github"
    : hostname === "gitlab.com" ? "gitlab" : null;
  const webProtocol = protocol === "http:" ? "http:" : "https:";
  const encodedProject = project.split("/").map((part) => encodeURIComponent(part)).join("/");
  return { provider, host, project, webUrl: `${webProtocol}//${host}/${encodedProject}` };
}

/** Recover only a GitHub identity from a credential-bearing HTTPS remote. Credentials are erased
 * before parsing and this identity is used solely to validate gh output and build safe web URLs. */
function credentialFreeGitHubRemote(remote: string): ForgeRemote | null {
  try {
    const url = new URL(remote.trim());
    if (!new Set(["http:", "https:"]).has(url.protocol) || (!url.username && !url.password)) return null;
    url.username = "";
    url.password = "";
    url.pathname = url.pathname.replace(/\/+$/, "");
    const parsed = parseForgeRemote(url.href);
    return parsed?.provider === "github" ? parsed : null;
  } catch {
    return null;
  }
}

function safeRemoteFallback(remote: string, parsed: ForgeRemote | null): string {
  if (parsed) return parsed.webUrl;
  try {
    const url = new URL(remote);
    if (url.username || url.password || url.search || url.hash) return "(no forge remote configured)";
  } catch {
    // Local paths and scp-style generic remotes retain their legacy display value.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return "(no forge remote configured)";
  }
  return remote || "(no forge remote configured)";
}

/** Extract owner/repo from an exact github.com remote (ssh or https), or null. */
export function githubSlug(remote: string): string | null {
  const parsed = parseForgeRemote(remote);
  return parsed?.provider === "github" ? parsed.project : null;
}

/** Extract a GitLab project from GitLab.com, or from a self-managed host already proven by an
 * exact-host authenticated `glab` probe. */
export function gitlabProject(remote: string, authenticatedHost?: string): ForgeRemote | null {
  const parsed = parseForgeRemote(remote);
  if (!parsed) return null;
  if (parsed.provider === "gitlab") return parsed;
  return authenticatedHost?.toLowerCase() === parsed.host ? { ...parsed, provider: "gitlab" } : null;
}

/**
 * Pull a GitHub *pull-request* URL out of gh stdout/stderr text. Strictly matches
 * the `/pull/<n>` shape: a docs/login/status URL in a gh error must NOT be mistaken
 * for a created PR (otherwise a failed `gh pr create` looks like success).
 */
export function pickPrUrl(text: string, remote?: ForgeRemote | null): string | null {
  if (!remote) {
    const match = text.match(/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/);
    return match ? match[0] : null;
  }
  const base = new URL(remote.webUrl);
  const expectedPrefix = `${base.pathname.replace(/\/$/, "")}/pull/`.toLowerCase();
  for (const candidate of text.match(/https?:\/\/[^\s<>"']+/g) ?? []) {
    const safe = safeHttpUrl(candidate.replace(/[),.;]+$/, ""));
    if (!safe) continue;
    const url = new URL(safe);
    if (!url.username && !url.password && !url.search && !url.hash &&
        url.host.toLowerCase() === remote.host && url.pathname.toLowerCase().startsWith(expectedPrefix) &&
        /^[1-9]\d*\/?$/.test(url.pathname.slice(expectedPrefix.length))) {
      return url.href.replace(/\/$/, "");
    }
  }
  return null;
}

/* ------------------------------ diff parsing ----------------------------- */

/** Strip a `a/` or `b/` prefix git prepends to diff paths (unless it's `/dev/null`). */
function stripDiffPrefix(p: string): string {
  if (p === "/dev/null") return p;
  return p.replace(/^[ab]\//, "");
}

/** Parse the `@@ -a,b +c,d @@` header numbers. Counts default to 1 when omitted. */
function parseHunkHeader(line: string): Pick<GitHunk, "oldStart" | "oldCount" | "newStart" | "newCount"> | null {
  const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!m) return null;
  return {
    oldStart: Number(m[1]),
    oldCount: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newCount: m[4] === undefined ? 1 : Number(m[4]),
  };
}

/**
 * Parse `git diff` unified output into structured per-file diffs. Pure state machine over
 * the raw text — handles multi-file, add/delete/rename/copy, mode-only changes, binaries, and
 * the "\ No newline at end of file" marker. Renames/mode-only/binary files carry `hunks: []`.
 *
 * Line status is symbol-form: ' ' (context), '+' (added), '-' (removed). The leading symbol
 * is stripped from `text`. Empty input yields an empty list.
 */
export function parseDiff(raw: string): GitDiffFile[] {
  const files: GitDiffFile[] = [];
  const lines = raw.split("\n");
  let file: GitDiffFile | null = null;
  let hunk: GitHunk | null = null;

  const closeHunk = (): void => {
    if (file && hunk) file.hunks.push(hunk);
    hunk = null;
  };
  const closeFile = (): void => {
    closeHunk();
    if (file) files.push(file);
    file = null;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      // Start a new file. Header form: `diff --git a/old b/new` (paths may contain spaces, but
      // the actual paths are re-stated by the ---/+++ or rename from/to lines below, which we
      // prefer). Seed path from the b/ side of the header as a fallback.
      closeFile();
      const m = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      const path = m?.[2] ?? line.slice("diff --git ".length);
      file = { path, status: "modified", binary: false, hunks: [] };
      continue;
    }
    if (!file) continue; // preamble before the first file header — ignore

    if (line.startsWith("@@")) {
      closeHunk();
      const nums = parseHunkHeader(line);
      if (nums) hunk = { header: line, ...nums, lines: [] };
      continue;
    }

    if (hunk) {
      // Inside a hunk body. Every real content line carries a leading marker; an empty-context line
      // is " " (space + nothing), NOT a bare "". A bare "" is only the trailing artifact of splitting
      // on "\n" when the diff ends in a newline, so ignore it rather than inventing a context line.
      const c = line[0];
      if (c === "+") {
        hunk.lines.push({ status: "+", text: line.slice(1) });
      } else if (c === "-") {
        hunk.lines.push({ status: "-", text: line.slice(1) });
      } else if (c === " ") {
        hunk.lines.push({ status: " ", text: line.slice(1) });
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" — annotate the current hunk, don't add a line.
        hunk.noNewlineAtEof = true;
      } else if (line === "") {
        // Trailing split artifact — end of content for this hunk; keep the hunk as-is.
        continue;
      } else {
        // Any other leading char that isn't a diff/@@ header (handled above) is unexpected; close
        // the hunk defensively so stray output doesn't get absorbed as context.
        closeHunk();
      }
      continue;
    }

    // File header lines (between `diff --git` and the first `@@`).
    if (line.startsWith("new file mode")) {
      file.status = "added";
    } else if (line.startsWith("deleted file mode")) {
      file.status = "deleted";
    } else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      file.status = "renamed";
      file.oldPath = line.replace(/^(rename|copy) from /, "");
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      file.status = "renamed";
      file.path = line.replace(/^(rename|copy) to /, "");
    } else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      file.binary = true;
    } else if (line.startsWith("--- ")) {
      const p = stripDiffPrefix(line.slice(4).trim());
      if (p !== "/dev/null") file.oldPath = file.oldPath ?? p;
    } else if (line.startsWith("+++ ")) {
      const p = stripDiffPrefix(line.slice(4).trim());
      if (p !== "/dev/null") file.path = p;
    }
    // `index …`, `old mode`, `new mode`, `similarity index`, etc. carry no structural data we keep.
  }
  closeFile();

  // A pure `--- a/x` (no `+++ b/x`) fallback path: the `---`/`+++` lines set oldPath even for
  // renames; drop a redundant oldPath that equals path so context modifies read cleanly.
  for (const f of files) {
    if (f.status !== "renamed" && f.oldPath === f.path) delete f.oldPath;
  }
  return files;
}

/**
 * Deterministic content hash for a diff: sha256 (hex) over the raw text normalized to LF line
 * endings with a single trailing newline ensured. CRLF and LF inputs of the same change hash equal;
 * one changed line changes the hash. Used to detect a stale diff before per-hunk staging (PR-B).
 */
export function computeDiffHash(rawNormalized: string): string {
  let text = rawNormalized.replace(/\r/g, "");
  if (!text.endsWith("\n")) text += "\n";
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Aggregate insertion/deletion/file counts from parsed files (mirrors `git diff --shortstat`). */
function diffStats(files: GitDiffFile[]): GitDiffStats {
  let insertions = 0;
  let deletions = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      for (const l of h.lines) {
        if (l.status === "+") insertions++;
        else if (l.status === "-") deletions++;
      }
    }
  }
  return { filesChanged: files.length, insertions, deletions };
}

/* --------------------------- git operations ------------------------------ */

/** Paths whose index content differs from HEAD — the staged set (same definition the commit gate uses). */
async function stagedPaths(cwd: string): Promise<string[]> {
  return (await gitSoft(cwd, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
}

/**
 * The base ref for ahead/behind counts: `origin/HEAD`'s target when set, else the first
 * existing candidate from the all_branch chain (`origin/main`, `origin/master`, `main`,
 * `master`). Clones don't always create the symbolic `origin/HEAD` — without this fallback
 * a branch ahead of `origin/main` silently reports 0 and the Push affordance hides.
 */
async function resolveBaseRef(cwd: string): Promise<string | null> {
  const head = await defaultBaseRef(cwd);
  if (head) return head;
  for (const cand of ALL_BRANCH_BASE_CANDIDATES) {
    if (cand === "origin/HEAD") continue; // defaultBaseRef already covers it
    if (await refExists(cwd, cand)) return cand;
  }
  return null;
}

type GitOperation = Exclude<GitRepositoryFacts["operation"], null | undefined>;

const OPERATION_MARKERS: ReadonlyArray<readonly [GitOperation, readonly string[]]> = [
  ["merge", ["MERGE_HEAD"]],
  ["rebase", ["rebase-merge", "rebase-apply"]],
  ["cherry_pick", ["CHERRY_PICK_HEAD"]],
  ["revert", ["REVERT_HEAD"]],
  ["bisect", ["BISECT_LOG"]],
];

async function repositoryOperation(cwd: string, gitDir: string): Promise<GitOperation | null> {
  if (!gitDir) return null;
  const context = executionContext.getStore() ?? { kind: "native" as const };
  const probes = await Promise.all(OPERATION_MARKERS.flatMap(([operation, markers]) => markers.map(async (marker) => ({
    operation,
    exists: (await gitPathMetadataReader(cwd, commonGitPath(cwd, gitDir, marker, context), context)).exists,
  }))));
  return probes.find((probe) => probe.exists)?.operation ?? null;
}

async function remoteRefsTimestamp(cwd: string): Promise<number | null> {
  const remoteRefs = (await gitSoft(cwd, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"]))
    .split("\n")
    .some((line) => line.startsWith("refs/remotes/"));
  if (!remoteRefs) return null;
  const commonDir = (await gitSoft(cwd, ["rev-parse", "--git-common-dir"])).trim();
  if (!commonDir) return null;
  const context = executionContext.getStore() ?? { kind: "native" as const };
  const metadata = await remoteRefsMetadataReader(cwd, commonDir, context);
  return metadata.exists ? metadata.mtimeMs : null;
}

async function revListPair(cwd: string, range: string): Promise<RevListPair | null> {
  return parseRevListPair(await gitSoft(cwd, ["rev-list", "--left-right", "--count", range]));
}

interface CollectedGitStatus {
  status: GitStatusInfo;
  behindBase: number;
}

/**
 * Upper bound on the working-tree line volume whose content the status read will hash.
 *
 * The digest below costs extra `git diff` reads per observation and their output grows with the
 * change set, so a pathological tree could emit tens of megabytes of patch text on the status
 * cadence. The numstat totals the same read already computed bound that output before it is
 * asked for: above this many added + deleted lines the digest is reported as null and clients
 * fall back to the status entries alone — the pre-v165 behaviour, not a new failure mode.
 */
export const MAX_STATUS_CONTENT_HASH_LINES = 20_000;

/**
 * Upper bound on the patch BYTES one status observation will buffer, per read.
 *
 * A line count is not a byte count: replacing one 40 MiB minified line is `1\t1` to numstat and
 * passes the line guard, yet emits both the removed and the added line. Without this, such a tree
 * would buffer to git's shared 64 MiB ceiling on every observation before failing. This cap is
 * generous for anything the Review pane can usefully render — 20,000 lines at 400 bytes each —
 * and abandons the rest cheaply, degrading to the same null the line guard produces.
 */
export const MAX_STATUS_CONTENT_HASH_BYTES = 8 * 1024 * 1024;

/**
 * A content identity for the uncommitted tracked diff, or null when it was not computed.
 *
 * Status entries, their counts, and the numstat totals all describe the SHAPE of the change set,
 * so an in-place edit that rewrites a line without adding, removing, or staging anything leaves
 * every one of them identical and no observer can tell the diff moved (#1285). This digest closes
 * that gap: each file's `index <old>..<new>` header carries git's own object id for the worktree
 * content, and every rewritten line appears as a `-`/`+` pair.
 *
 * Both halves of the rendered diff's identity are covered, mirroring `uncommittedRaw`'s
 * `fineHashInput`. `diff HEAD` alone describes only HEAD versus the final worktree, so externally
 * staging one of several hunks in a file that stays `MM` leaves it — and every status entry and
 * total — byte-identical while the per-hunk `staged` flags and the staged/unstaged panes move.
 * Folding the index-versus-HEAD patch in makes that partition part of the identity.
 *
 * `--unified=0` deliberately. Context lines cannot distinguish two change sets whose changed lines
 * all agree, so they buy nothing here, and dropping them keeps the payload proportional to the
 * change rather than to the number of hunks.
 *
 * UNTRACKED CONTENT IS OUT OF SCOPE, BY DECISION (#1384, confirming #1285's exclusion).
 *
 * The residual is exactly one label. The diff read probes each untracked file's first bytes for a
 * binary flag and the viewer tests that flag ahead of the untracked branch when it picks a card's
 * note, so an untracked file rewritten in place from text to binary would draw a different note
 * and nothing here sees it. Neither does the diff's own identity: `diffHash` and `fineDiffHash`
 * fold untracked files in name-only, so both sides of the staleness check agree about untracked
 * content today, and closing only this side would make the status identity stricter than the diff
 * it guards.
 *
 * The cost, measured rather than assumed. The probe itself is cheap — a first-bytes read, about
 * 6 us a file natively, so ~2.5 ms for 256 — but it would run on the status cadence, and that
 * cadence is wider than the Review pane: `useGitStatus` polls every 60 s for each EXPANDED view of
 * an online, unarchived rich-git session while its tab is visible and its turn is idle, because the
 * composer's branch chip shares the read — so it runs whether or not anyone has the Review panel
 * open — plus a read when a turn settles or the session reconnects. Each of those reads would walk
 * an untracked set this one does not cap the way it caps `files`, and under WSL every probe is a
 * separate wsl.exe spawn. An honest version is therefore a cap, a batched WSL probe, and a third
 * framed digest input. What that buys is one muted note on a
 * card whose content the pane never renders, which a turn boundary, the active-turn cadence, or a
 * manual refresh already corrects. Affordable, but not worth its own moving parts.
 *
 * The exclusion is pinned by the untracked-turns-binary test in git-ops.integration.test.ts: a
 * change that closes the gap must retire that test and this record together.
 */
async function statusContentSignature(
  cwd: string,
  observed: { changedLines: number; trackedChanges: boolean; stagedPaths: number },
): Promise<string | null> {
  if (observed.changedLines > MAX_STATUS_CONTENT_HASH_LINES) return null;
  // Porcelain is the authority for dirty state throughout this read, and it reports every tracked
  // difference from HEAD — modes and renames included. With no tracked entry at all there is
  // nothing for either diff to print, so the ordinary clean-worktree observation hashes the empty
  // pair directly rather than spawning git to be told so.
  if (!observed.trackedChanges) return statusContentDigest("", "");
  const read = (scope: string) => git(
    cwd,
    [...DIFF_CFG, "--no-optional-locks", "diff", "--no-ext-diff", "--unified=0", scope, "--"],
    { maxBuffer: MAX_STATUS_CONTENT_HASH_BYTES },
  );
  try {
    // A zero staged count means the index matches HEAD, so `--cached` is empty by construction and
    // the second subprocess is skipped — which is every observation of an ordinary agent worktree.
    const [combined, cached] = await Promise.all([
      read("HEAD"),
      observed.stagedPaths > 0 ? read("--cached") : Promise.resolve(""),
    ]);
    return statusContentDigest(combined, cached);
  } catch {
    // Unborn HEAD, a patch past the byte budget, or a transient git failure. Null reports "not
    // observed"; hashing the empty pair instead would assert a clean diff the authoritative
    // porcelain may well contradict.
    return null;
  }
}

/**
 * The two patches as one digest. No delimiter can frame them: git judges text versus binary from a
 * blob's first bytes only, so a patch body can carry any byte sequence verbatim. Prefixing the
 * first patch's UTF-8 byte length fixes where it ends, so distinct pairs always hash distinct input.
 * Both patches are hashed raw — `computeDiffHash`'s CR stripping and trailing-newline padding would
 * let distinct pairs meet again after framing.
 */
function statusContentDigest(combined: string, cached: string): string {
  return createHash("sha256")
    .update(`${Buffer.byteLength(combined, "utf8")}\n`, "utf8")
    .update(combined, "utf8")
    .update(cached, "utf8")
    .digest("hex");
}

/** Collect one coherent local snapshot. Divergence pairs each come from one rev-list invocation,
 * so HEAD cannot move between separate ahead and behind reads and produce an impossible pair. */
async function collectGitStatus(
  cwd: string,
  options: { hashContent?: boolean } = {},
): Promise<CollectedGitStatus> {
  // Porcelain is the authority for dirty state. Unlike optional enrichment reads, it must fail
  // closed: a timeout, max-buffer failure, or Git error must never be projected as a clean tree.
  // A bare repository has no worktree by definition, so Git legitimately rejects status there.
  const bare = (await gitSoft(cwd, ["rev-parse", "--is-bare-repository"])).trim() === "true";
  const porcelainPromise = bare
    ? Promise.resolve("")
    : git(cwd, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"]);
  const [
    abbreviatedBranch,
    symbolicBranch,
    headText,
    porcelain,
    remoteText,
    gitDirText,
    upstreamText,
    shallowText,
    resolvedBaseRef,
  ] = await Promise.all([
    gitSoft(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    gitSoft(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    gitSoft(cwd, ["rev-parse", "--short=12", "HEAD"]),
    porcelainPromise,
    gitSoft(cwd, ["remote", "get-url", "origin"]),
    gitSoft(cwd, ["rev-parse", "--git-dir"]),
    gitSoft(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
    gitSoft(cwd, ["rev-parse", "--is-shallow-repository"]),
    resolveBaseRef(cwd),
  ]);

  const abbreviated = abbreviatedBranch.trim();
  const symbolic = symbolicBranch.trim();
  const rawHead = headText.trim().toLowerCase();
  const headSha = /^[0-9a-f]{4,64}$/.test(rawHead) ? rawHead : null;
  const detached = headSha !== null && (abbreviated === "HEAD" || (!abbreviated && !symbolic));
  const branch = abbreviated && abbreviated !== "HEAD" ? abbreviated : symbolic || "HEAD";
  const upstreamBranch = upstreamText.trim() || null;
  const rawShallow = shallowText.trim();
  const shallow = rawShallow === "true" ? true : rawShallow === "false" ? false : null;

  const [baseCounts, upstreamCounts, operation, remoteRefsAt, numstat] = await Promise.all([
    resolvedBaseRef && headSha ? revListPair(cwd, resolvedBaseRef + "...HEAD") : Promise.resolve(null),
    upstreamBranch && headSha ? revListPair(cwd, "@{upstream}...HEAD") : Promise.resolve(null),
    repositoryOperation(cwd, gitDirText.trim()),
    remoteRefsTimestamp(cwd),
    gitSoft(cwd, ["--no-optional-locks", "diff", "HEAD", "--numstat"]),
  ]);
  const categories = parsePorcelainCategories(porcelain);
  let addedLines = 0;
  let deletedLines = 0;
  for (const row of numstat.split("\n")) {
    const match = row.match(/^(\d+)\t(\d+)\t/);
    if (!match) continue;
    addedLines += Number(match[1]);
    deletedLines += Number(match[2]);
  }
  const allFiles = parsePorcelain(porcelain);
  const files = allFiles.slice(0, MAX_GIT_STATUS_FILES);
  // A bare repository has no worktree to diff, and the pinned summary projects the header facts
  // only — neither needs (nor should pay for) the content digest.
  const hashContent = options.hashContent !== false && !bare;
  const contentSignature = hashContent
    ? await statusContentSignature(cwd, {
        changedLines: addedLines + deletedLines,
        // Untracked entries are deliberately not folded in: the rendered diff carries them
        // without content, and their arrival or departure already moves the file list. What that
        // leaves uncovered, why it stays uncovered, and what it would cost to close are recorded
        // with `statusContentSignature` above (#1384).
        trackedChanges: allFiles.some((file) => file.status !== "??"),
        stagedPaths: categories.stagedCount,
      })
    : null;
  return {
    status: {
      branch,
      files,
      changedPathCount: allFiles.length,
      hasChanges: allFiles.length > 0,
      ahead: baseCounts?.right ?? upstreamCounts?.right ?? 0,
      remoteUrl: remoteText.trim() || null,
      headSha,
      detached,
      upstreamBranch,
      aheadUpstream: upstreamCounts?.right ?? null,
      behindUpstream: upstreamCounts?.left ?? null,
      baseRef: baseCounts ? resolvedBaseRef : null,
      worktreeKind: isLinkedWorktreeGitDir(gitDirText.trim()) ? "linked" : "primary",
      shallow,
      ...categories,
      ...(allFiles.length > files.length ? { filesTruncated: true } : {}),
      operation,
      remoteRefsAt,
      addedLines,
      deletedLines,
      ...(hashContent ? { contentSignature } : {}),
    },
    behindBase: baseCounts?.left ?? upstreamCounts?.left ?? 0,
  };
}

export async function gitStatus(cwd: string): Promise<GitStatusInfo> {
  return (await collectGitStatus(cwd)).status;
}

/**
 * Opening a session reads its status, then its summary, and both need the same local collection
 * (#5222). A status read keeps its collection briefly under a one-use token; the summary that pairs
 * with it names the token and reuses that exact snapshot, so only the forge lookup is new work.
 * A token answers only the same worktree in the same execution context, only within
 * `STATUS_COLLECTION_REUSE_MS` of the collection's start, only while the worktree still belongs to
 * the repository it belonged to then, and only when no Git change this runner made (an action, an
 * index reset or a checkpoint restore) to that worktree or that repository was running when the
 * collection started or ran at any point since. A repository is its common Git directory, so linked
 * worktrees, which share refs, share one. Anything else, an unknown token included, collects
 * afresh, exactly as a summary always did.
 */
export const STATUS_COLLECTION_REUSE_MS = 3_000;
const STATUS_COLLECTION_LIMIT = 32;
/** A repository whose common Git directory could not be read: it matches every other scope. */
const ANY_REPOSITORY = "*";

/** What a collection is checked against: where it was taken, when, and in which repository. */
interface CollectionOrigin {
  /** The worktree in its execution context. */
  worktree: string;
  cwd: string;
  scope: string;
  startedAt: number;
  /** The mutation sequence when the collection started. */
  sequence: number;
}

interface KeptStatusCollection extends CollectionOrigin {
  collected: CollectedGitStatus;
}

interface GitMutationRecord {
  /** The worktree the change ran in, in its execution context. */
  worktree: string;
  /** Every repository the worktree was found in, as the change started and as it ended. */
  scopes: string[];
  /** Lookups of the worktree's repository still running; until they finish the change matches every collection. */
  unresolved: number;
  /** The common Git directories found on this machine, for a running change's move check. */
  localDirs: string[];
  /** The sequence number this change took when it ended; undefined while it runs. */
  endedSequence?: number;
  endedAt?: number;
}

const keptStatusCollections = new Map<string, KeptStatusCollection>();
const gitMutations = new Set<GitMutationRecord>();
const gitMutationLookups = new Set<Promise<void>>();
let gitMutationSequence = 0;
let statusCollectionClock: () => number = Date.now;

/** Test-only: replace the clock that ages kept status collections. */
export function setStatusCollectionClockForTests(clock?: () => number): void {
  statusCollectionClock = clock ?? Date.now;
}

/** Test-only: forget every kept status collection. */
export function clearStatusCollectionsForTests(): void {
  keptStatusCollections.clear();
}

/** Test-only: how many Git changes the runner still remembers. */
export function rememberedGitMutationsForTests(): number {
  return gitMutations.size;
}

/** Test-only: settles once every lookup of a changed worktree's repository has finished. */
export async function gitMutationLookupsSettledForTests(): Promise<void> {
  while (gitMutationLookups.size) await Promise.all(gitMutationLookups);
}

function statusCollectionContext(): string {
  return agentContextKey(executionContext.getStore());
}

function worktreeIdentity(cwd: string): string {
  return `${statusCollectionContext()}\0${cwd}`;
}

/**
 * The repository a worktree belongs to, in its execution context: its common Git directory. It is
 * read afresh each time, because a checkout's Git directory can move (`git init
 * --separate-git-dir`) while the runner stays up.
 */
async function repositoryScope(cwd: string): Promise<string> {
  const context = statusCollectionContext();
  const commonDir = (await gitSoft(cwd, ["rev-parse", "--git-common-dir"]).catch(() => "")).trim();
  if (!commonDir) return ANY_REPOSITORY;
  const nativeContext = (executionContext.getStore()?.kind ?? "native") === "native";
  const absolute = nativeContext
    ? await realpath(resolve(cwd, commonDir)).catch(() => resolve(cwd, commonDir))
    : isAbsolute(commonDir) ? commonDir : `${cwd.replace(/\/+$/u, "")}/${commonDir}`;
  return `${context}\0${absolute}`;
}

/**
 * Forgets changes that ended before the reuse window. A collection still usable started inside the
 * window, so it cannot have overlapped one of them.
 */
function forgetOldGitMutations(now: number): void {
  for (const record of gitMutations) {
    if (record.endedAt !== undefined && now - record.endedAt > STATUS_COLLECTION_REUSE_MS) gitMutations.delete(record);
  }
}

/**
 * Records a Git change this runner makes so that no status collection of the same repository taken
 * before it ends, or while it runs, answers a summary: reads bypass the mutation queue, so a status
 * and its summary can both land inside a change that rewrites the repository between them.
 *
 * The change starts at once: nothing it does waits on this bookkeeping. Its repository is looked up
 * beside it as it starts and again as it ends, so a Git directory that moves while it runs is caught
 * where the change left it (while it still runs, a Git directory gone from where it was found
 * counts as moved), and until each lookup finishes the change matches every collection, which then
 * collects afresh rather than wait. The record also names the worktree, which matches whatever its
 * Git directory is.
 */
async function withGitMutation<T>(cwd: string, change: () => Promise<T>): Promise<T> {
  gitMutationSequence += 1;
  forgetOldGitMutations(statusCollectionClock());
  const record: GitMutationRecord = { worktree: worktreeIdentity(cwd), scopes: [], unresolved: 0, localDirs: [] };
  gitMutations.add(record);
  observeMutationScope(record, cwd);
  try {
    return await change();
  } finally {
    observeMutationScope(record, cwd);
    record.endedSequence = ++gitMutationSequence;
    record.endedAt = statusCollectionClock();
  }
}

function observeMutationScope(record: GitMutationRecord, cwd: string): void {
  const native = (executionContext.getStore()?.kind ?? "native") === "native";
  record.unresolved += 1;
  const lookup = repositoryScope(cwd).catch(() => ANY_REPOSITORY).then((scope) => {
    record.scopes.push(scope);
    if (native && scope !== ANY_REPOSITORY) record.localDirs.push(scope.slice(scope.indexOf("\0") + 1));
    record.unresolved -= 1;
  });
  gitMutationLookups.add(lookup);
  void lookup.finally(() => gitMutationLookups.delete(lookup));
}

/**
 * Whether a collection can no longer be reused: it aged out, its worktree now belongs to another
 * repository, or a change to the worktree or its repository ran at any point since it started, or
 * runs now. The changes are compared as they stand, a change whose repository is still being looked
 * up matching every collection; only the worktree's current repository is read from Git, so the
 * check never waits on another worktree. A change (which bumps the sequence) can start or end
 * during that read, so the answer is no only once none did during a whole pass, and the collection
 * is still young when it is given.
 * Changes forgotten for age ended before any young collection started.
 */
async function collectionOutdated(origin: CollectionOrigin): Promise<boolean> {
  const young = () => statusCollectionClock() - origin.startedAt <= STATUS_COLLECTION_REUSE_MS;
  // A running change whose Git directory is gone from where it was found has moved with it, to
  // somewhere its end-of-change lookup has not read yet. Checking is a file test, not a Git call.
  const moved = (dir: string) => !existsSync(join(dir, "HEAD"));
  const affects = (record: GitMutationRecord) =>
    (record.endedSequence === undefined || record.endedSequence > origin.sequence)
    && (record.unresolved > 0 || record.worktree === origin.worktree || origin.scope === ANY_REPOSITORY
      || record.scopes.some((scope) => scope === origin.scope || scope === ANY_REPOSITORY)
      || (record.endedSequence === undefined && record.localDirs.some(moved)));
  for (;;) {
    const listed = gitMutationSequence;
    forgetOldGitMutations(statusCollectionClock());
    // An early answer only; age is judged again when the answer is no.
    if (!young()) return true;
    for (const record of gitMutations) if (affects(record)) return true;
    if (await repositoryScope(origin.cwd).catch(() => ANY_REPOSITORY) !== origin.scope) return true;
    if (gitMutationSequence === listed) return !young();
  }
}

/** A status read whose local collection a paired summary may reuse once. */
export async function gitStatusRead(cwd: string): Promise<{ status: GitStatusInfo; collection: string }> {
  const startedAt = statusCollectionClock();
  const sequence = gitMutationSequence;
  const [collected, scope] = await Promise.all([
    collectGitStatus(cwd),
    repositoryScope(cwd).catch(() => ANY_REPOSITORY),
  ]);
  const now = statusCollectionClock();
  for (const [id, kept] of keptStatusCollections) {
    if (now - kept.startedAt > STATUS_COLLECTION_REUSE_MS) keptStatusCollections.delete(id);
  }
  const collection = randomUUID().replaceAll("-", "");
  const origin: CollectionOrigin = { worktree: worktreeIdentity(cwd), cwd, scope, startedAt, sequence };
  // A collection that overlapped a change to its worktree or repository is never kept; its token
  // then names nothing, and the paired summary collects afresh.
  if (!await collectionOutdated(origin)) {
    while (keptStatusCollections.size >= STATUS_COLLECTION_LIMIT) {
      keptStatusCollections.delete(keptStatusCollections.keys().next().value!);
    }
    keptStatusCollections.set(collection, { ...origin, collected });
  }
  return { status: collected.status, collection };
}

async function takeStatusCollection(collection: string, cwd: string): Promise<CollectedGitStatus | undefined> {
  const kept = keptStatusCollections.get(collection);
  keptStatusCollections.delete(collection);
  if (!kept || kept.worktree !== worktreeIdentity(cwd) || await collectionOutdated(kept)) return undefined;
  return kept.collected;
}

/* ------------------------- git summary (pinned card) ---------------------- */

// GitHub's CheckConclusionState vocabulary as of 2026: SUCCESS, FAILURE, NEUTRAL, CANCELLED,
// SKIPPED, TIMED_OUT, ACTION_REQUIRED, STALE, STARTUP_FAILURE.
const PASS_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

type CheckContextNode = {
  name?: unknown; context?: unknown; status?: unknown; conclusion?: unknown; state?: unknown;
  workflowName?: unknown; databaseId?: unknown; detailsUrl?: unknown; startedAt?: unknown; createdAt?: unknown;
};

/** One rollup node's result. A StatusContext carries `state`; a CheckRun carries `status` and,
 * once COMPLETED, `conclusion`. A COMPLETED check run with an unrecognized conclusion fails
 * closed; only genuinely in-flight states (and unknown node shapes) are pending. */
function checkContextResult(raw: unknown): "passing" | "failing" | "pending" {
  const n = (raw ?? {}) as CheckContextNode;
  if (typeof n.state === "string") {
    if (n.state === "SUCCESS") return "passing";
    return n.state === "FAILURE" || n.state === "ERROR" ? "failing" : "pending"; // PENDING / EXPECTED
  }
  if (n.status === "COMPLETED") return PASS_CONCLUSIONS.has(n.conclusion as string) ? "passing" : "failing";
  return "pending"; // QUEUED / IN_PROGRESS / unknown shape
}

const RESULT_SEVERITY = { passing: 0, pending: 1, failing: 2 } as const;

/** An Actions job's details URL names its job id, which is its check run's id. */
const ACTIONS_JOB_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/u;

/** A check run's id, assigned in creation order: the campaign query reads it directly, and
 * `gh pr view` exposes it only inside an Actions job's details URL. Null when neither says. */
function checkRunId(n: CheckContextNode): number | null {
  if (Number.isSafeInteger(n.databaseId) && (n.databaseId as number) > 0) return n.databaseId as number;
  const job = typeof n.detailsUrl === "string" ? ACTIONS_JOB_URL.exec(n.detailsUrl)?.[1] : undefined;
  const id = job === undefined ? NaN : Number(job);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Before any check could have run: `gh` prints Go's zero time (0001-01-01) for a run that has
 * not started, which is unknown, not old. */
const EARLIEST_CHECK_TIME = Date.UTC(2000, 0, 1);

/** When a check run started or a status was created (`gh pr view` calls both `startedAt`). */
function checkContextTime(n: CheckContextNode): number | null {
  const value = typeof n.startedAt === "string" ? n.startedAt : n.createdAt;
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time >= EARLIEST_CHECK_TIME ? time : null;
}

/** Whether `node` is provably newer than `other`, an entry for the same check. Check run ids grow
 * in creation order, so a re-run, even one not started yet, has the larger id; otherwise the later
 * known time is newer. A missing time or the same second proves nothing. */
function provablyNewerCheckContext(node: CheckContextNode, other: CheckContextNode): boolean {
  const id = checkRunId(node);
  const otherId = checkRunId(other);
  if (id !== null && otherId !== null && id !== otherId) return id > otherId;
  const time = checkContextTime(node);
  const otherTime = checkContextTime(other);
  return time !== null && otherTime !== null && time > otherTime;
}

/** The entry that counts for one check: of the entries no other entry is provably newer than, the
 * worst result (the first of equals). Entries that cannot be ordered against each other all stay
 * candidates, so a failure is never hidden by a run that cannot be shown to be newer than it. If
 * mixed id and time comparisons leave no candidate, every entry is one. */
function latestOfCheck(entries: readonly unknown[]): unknown {
  const unbeaten = entries.filter((entry) =>
    !entries.some((other) => other !== entry && provablyNewerCheckContext(other as CheckContextNode, entry as CheckContextNode)));
  const candidates = unbeaten.length > 0 ? unbeaten : entries;
  return candidates.reduce((worst, entry) =>
    RESULT_SEVERITY[checkContextResult(entry)] > RESULT_SEVERITY[checkContextResult(worst)] ? entry : worst);
}

/**
 * The latest entry of each check in a rollup, in GitHub's order (#4263). A head commit can carry
 * several runs of one check, for example a cancelled run from a closed pull request and the
 * replacement pull request's passing run; only the most recent counts, as in `gh pr checks`.
 * Check runs and status contexts are separate checks even when they share a name. A check run is
 * identified by its name and, where the source reports it, its workflow, so same-named jobs in two
 * workflows stay two checks. Nodes of an unknown shape are kept as they are.
 */
export function latestCheckContexts(nodes: unknown): unknown[] {
  // Each slot is an unknown-shape node kept as it is, or the entries of one check, placed where
  // that check first appears.
  const slots: Array<{ entries: unknown[] }> = [];
  const checks = new Map<string, { entries: unknown[] }>();
  for (const raw of Array.isArray(nodes) ? nodes : []) {
    const n = (raw ?? {}) as CheckContextNode;
    const key = typeof n.state === "string" && typeof n.context === "string" ? `status\0${n.context}`
      : typeof n.state !== "string" && typeof n.name === "string"
        ? `run\0${typeof n.workflowName === "string" ? n.workflowName : ""}\0${n.name}`
        : null;
    const check = key === null ? undefined : checks.get(key);
    if (check) {
      check.entries.push(raw);
      continue;
    }
    const slot = { entries: [raw] };
    slots.push(slot);
    if (key !== null) checks.set(key, slot);
  }
  return slots.map((slot) => slot.entries.length === 1 ? slot.entries[0] : latestOfCheck(slot.entries));
}

/** Count every node in a rollup as it stands, superseded runs included. */
export function countCheckContexts(nodes: unknown): Omit<GitChecksSummary, "url"> {
  const failing: string[] = [];
  let pending = 0;
  let passing = 0;
  for (const raw of Array.isArray(nodes) ? nodes : []) {
    const result = checkContextResult(raw);
    if (result === "passing") passing++;
    else if (result === "pending") pending++;
    else {
      const n = (raw ?? {}) as CheckContextNode;
      failing.push(typeof n.name === "string" ? n.name : typeof n.context === "string" ? n.context : "check");
    }
  }
  return { failing: failing.length, pending, passing, failingNames: failing.slice(0, 8) };
}

/**
 * Collapse a `gh pr view` statusCheckRollup into counts + failing names. The rollup mixes two
 * node shapes: CheckRun ({name, status, conclusion}) and StatusContext ({context, state}).
 * Only each check's latest entry counts (#4263). Exported for unit tests. Failure stance: a
 * COMPLETED check run with an unrecognized conclusion counts as FAILING (fail closed) — labeling
 * a terminal non-pass state as "running" would hide it and suppress the Fix affordance if GitHub
 * adds new vocabulary. Only genuinely in-flight states (and unknown node shapes) count as pending.
 */
export function summarizeCheckRollup(nodes: unknown): Omit<GitChecksSummary, "url"> {
  return countCheckContexts(latestCheckContexts(nodes));
}

/** Named checks use exactly the rollup's latest-run selection. */
export function namedCheckContexts(nodes: unknown): NonNullable<GitChecksSummary["jobs"]> {
  return latestCheckContexts(nodes).slice(0, 100).map((raw) => {
    const n = (raw ?? {}) as CheckContextNode & { targetUrl?: unknown };
    return {
      name: (typeof n.name === "string" ? n.name : typeof n.context === "string" ? n.context : "Check").slice(0, 256),
      state: checkContextResult(raw),
      url: safeHttpUrl(n.detailsUrl ?? n.targetUrl),
    };
  });
}

/** TTL cache for the gh PR lookup — the pinned summary refreshes on every turn flip, and a
 * network round trip to GitHub per flip would be wasteful (and rate-limited). */
const GH_PR_CACHE_TTL_MS = 15_000;
const ghPrCache = new Map<string, { at: number; pr: GitPrSummary | null; checks: GitChecksSummary | null }>();

/** Test-only: drop forge summary caches. */
export function clearGhPrCacheForTests(): void {
  clearForgeSummaryCaches();
}

/** Drop cached forge summaries after a forge mutation, so the next summary reads it back. */
function clearForgeSummaryCaches(): void {
  ghPrCache.clear();
  forgeSummaryCache.clear();
}

/** `gh` in the current execution context and `cwd`. */
function branchGhRunner(cwd: string): GhRunner {
  return contextGhRunner(executionContext.getStore() ?? { kind: "native" }, cwd);
}

/** The open-or-not GitHub pull request for the branch checked out in `cwd`, read fresh (#604). A
 * GitLab remote, a missing PR, or a failed read is a sentence for the person instead. */
async function branchPullRequest(cwd: string): Promise<{ url: string } | { unavailable: string }> {
  const remoteUrl = (await gitSoft(cwd, ["remote", "get-url", "origin"])).trim();
  const remote = parseForgeRemote(remoteUrl) ?? credentialFreeGitHubRemote(remoteUrl);
  if (remote?.provider === "gitlab") {
    return { unavailable: "Merging from Wollipog supports GitHub pull requests only; merge this merge request on GitLab." };
  }
  const outcome = await branchGhRunner(cwd)(["pr", "view", "--json", "url"]);
  const url = outcome.code === null ? safeHttpUrl((jsonObject(parseJsonSoft(outcome.stdout)) ?? {}).url) : null;
  if (!url) return { unavailable: "This branch has no pull request GitHub could find." };
  return { url };
}

function parseJsonSoft(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type JsonObject = Record<string, unknown>;
const jsonObject = (value: unknown): JsonObject | null =>
  value != null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
const jsonString = (value: unknown): string | null => typeof value === "string" ? value : null;
const jsonInt = (value: unknown): number | null => Number.isSafeInteger(value) ? value as number : null;

function githubReviewPath(value: unknown): string | null {
  const path = jsonString(value);
  if (!path || path.length > 4096 || path.includes("\0") || path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    return null;
  }
  return path.split("/").some((part) => !part || part === "." || part === "..") ? null : path;
}

/** Strictly parse one GraphQL reviewThreads page. gh output is an external trust boundary: an
 * invalid node aborts the whole authoritative sync rather than partially reconciling it. */
export function parseGitHubReviewPage(raw: string): {
  pullRequestHeadOid: string;
  pullRequestBaseOid: string;
  hasNextPage: boolean;
  endCursor: string | null;
  threads: GitHubReviewThread[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub returned malformed review data");
  }
  const root = jsonObject(parsed);
  const errors = Array.isArray(root?.errors) ? root.errors : [];
  if (errors.length) throw new Error("GitHub could not read pull-request review threads");
  const repository = jsonObject(jsonObject(root?.data)?.repository);
  const pr = jsonObject(repository?.pullRequest);
  const head = jsonString(pr?.headRefOid);
  const base = jsonString(pr?.baseRefOid);
  const connection = jsonObject(pr?.reviewThreads);
  const pageInfo = jsonObject(connection?.pageInfo);
  const nodes = connection?.nodes;
  if (!head || !/^[0-9a-f]{40}$/i.test(head) || !base || !/^[0-9a-f]{40}$/i.test(base) ||
      !Array.isArray(nodes) || typeof pageInfo?.hasNextPage !== "boolean") {
    throw new Error("GitHub returned incomplete pull-request review data");
  }
  const endCursor = pageInfo.hasNextPage ? jsonString(pageInfo.endCursor) : null;
  if (pageInfo.hasNextPage && !endCursor) throw new Error("GitHub review pagination did not return a cursor");

  const threads = nodes.map((value): GitHubReviewThread => {
    const node = jsonObject(value);
    const threadId = jsonString(node?.id);
    const path = githubReviewPath(node?.path);
    const subjectTypeRaw = jsonString(node?.subjectType);
    const subjectType = subjectTypeRaw === "LINE" ? "line" : subjectTypeRaw === "FILE" ? "file" : null;
    const line = subjectType === "file" ? 1 : jsonInt(node?.line) ?? jsonInt(node?.originalLine);
    const diffSide = jsonString(node?.diffSide);
    const comments = jsonObject(node?.comments)?.nodes;
    const rootComment = Array.isArray(comments)
      ? comments.map(jsonObject).find((comment) => comment?.replyTo == null)
      : null;
    const commentId = jsonInt(rootComment?.databaseId);
    const url = jsonString(rootComment?.url);
    const bodyRaw = jsonString(rootComment?.body);
    const author = jsonString(jsonObject(rootComment?.author)?.login) ?? "ghost";
    const createdAt = Date.parse(jsonString(rootComment?.createdAt) ?? "");
    const updatedAt = Date.parse(jsonString(rootComment?.updatedAt) ?? "");
    const commitId = jsonString(jsonObject(rootComment?.originalCommit)?.oid)
      ?? jsonString(jsonObject(rootComment?.commit)?.oid);
    if (!threadId || !path || !subjectType || line == null || line < 1 || line > 10_000_000 ||
        (diffSide !== "LEFT" && diffSide !== "RIGHT") || commentId == null || commentId < 1 ||
        !url || !/^https:\/\/github\.com\//i.test(url) || bodyRaw == null ||
        !Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || updatedAt < createdAt ||
        !commitId || !/^[0-9a-f]{40}$/i.test(commitId) ||
        typeof node?.isResolved !== "boolean" || typeof node?.isOutdated !== "boolean") {
      throw new Error("GitHub returned an invalid review-thread anchor");
    }
    const trimmed = bodyRaw.trim() || "(empty GitHub review comment)";
    const body = trimmed.length > GH_REVIEW_BODY_MAX
      ? `${trimmed.slice(0, GH_REVIEW_BODY_MAX - 1)}…`
      : trimmed;
    return {
      threadId,
      commentId,
      url,
      path,
      side: diffSide === "LEFT" ? "left" : "right",
      line,
      body,
      author: author.slice(0, 160),
      createdAt,
      updatedAt,
      commitId: commitId.toLowerCase(),
      subjectType,
      resolved: node.isResolved,
      outdated: node.isOutdated,
    };
  });
  if (new Set(threads.map((thread) => thread.threadId)).size !== threads.length) {
    throw new Error("GitHub returned duplicate review threads");
  }
  return {
    pullRequestHeadOid: head.toLowerCase(),
    pullRequestBaseOid: base.toLowerCase(),
    hasNextPage: pageInfo.hasNextPage,
    endCursor,
    threads,
  };
}

/** Read the complete GitHub review-thread set for the PR associated with this exact worktree HEAD.
 * This operation is intentionally read-only; local reconciliation never resolves remote threads. */
async function githubReviewSync(cwd: string): Promise<GitHubReviewSyncInfo> {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  const remote = (await git(cwd, ["remote", "get-url", "origin"])).trim();
  const forge = parseForgeRemote(remote) ?? credentialFreeGitHubRemote(remote);
  const repository = forge?.provider === "github" ? forge.project.toLowerCase() : null;
  if (!repository) throw new Error("the origin remote is not a GitHub repository");
  const [owner, name] = repository.split("/");
  let prView: JsonObject;
  try {
    const result = await runContextCommand(context, "gh", ["pr", "view", "--json", "number,url,headRefOid,baseRefOid"], {
      cwd,
      timeoutMs: GH_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    prView = jsonObject(JSON.parse(result.stdout)) ?? {};
  } catch (error) {
    throw new Error(`GitHub review sync requires gh authentication and a pull request for this branch (${firstErrLine(error)})`);
  }
  const pullRequestNumber = jsonInt(prView.number);
  const pullRequestUrl = jsonString(prView.url);
  const viewHeadOid = jsonString(prView.headRefOid);
  const viewBaseOid = jsonString(prView.baseRefOid);
  const expectedPrUrl = pullRequestNumber == null
    ? ""
    : `https://github.com/${repository}/pull/${pullRequestNumber}`;
  if (pullRequestNumber == null || pullRequestNumber < 1 || !pullRequestUrl ||
      pullRequestUrl.toLowerCase() !== expectedPrUrl.toLowerCase() ||
      !viewHeadOid || !/^[0-9a-f]{40}$/i.test(viewHeadOid) ||
      !viewBaseOid || !/^[0-9a-f]{40}$/i.test(viewBaseOid)) {
    throw new Error("GitHub returned invalid pull-request metadata");
  }

  const threads: GitHubReviewThread[] = [];
  let cursor: string | null = null;
  let queryHead = "";
  let queryBase = "";
  for (let page = 0; page < GH_REVIEW_MAX_PAGES; page += 1) {
    const args = [
      "api", "graphql", "-f", `query=${GH_REVIEW_QUERY}`,
      "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${pullRequestNumber}`,
      ...(cursor ? ["-F", `cursor=${cursor}`] : []),
    ];
    let response: string;
    try {
      response = (await runContextCommand(context, "gh", args, {
        cwd,
        timeoutMs: GH_TIMEOUT_MS,
        maxBuffer: GH_REVIEW_MAX_BUFFER,
      })).stdout;
    } catch (error) {
      throw new Error(`could not read GitHub review threads (${firstErrLine(error)})`);
    }
    const parsed = parseGitHubReviewPage(response);
    if (queryHead && queryHead !== parsed.pullRequestHeadOid) {
      throw new Error("the pull request changed while its review threads were loading — retry the sync");
    }
    queryHead = parsed.pullRequestHeadOid;
    if (queryBase && queryBase !== parsed.pullRequestBaseOid) {
      throw new Error("the pull request base changed while its review threads were loading — retry the sync");
    }
    queryBase = parsed.pullRequestBaseOid;
    threads.push(...parsed.threads);
    if (threads.length > GH_REVIEW_PAGE_SIZE * GH_REVIEW_MAX_PAGES) {
      throw new Error("the pull request has more review threads than this build can reconcile safely");
    }
    if (!parsed.hasNextPage) {
      cursor = null;
      break;
    }
    cursor = parsed.endCursor;
  }
  if (cursor) throw new Error("the pull request has more than 500 review threads; no partial reconciliation was applied");
  if (queryHead !== viewHeadOid.toLowerCase()) {
    throw new Error("the pull request changed while its review threads were loading — retry the sync");
  }
  if (queryBase !== viewBaseOid.toLowerCase()) {
    throw new Error("the pull request base changed while its review threads were loading — retry the sync");
  }
  if (new Set(threads.map((thread) => thread.threadId)).size !== threads.length) {
    throw new Error("GitHub returned duplicate review threads across pages");
  }
  const localHeadOid = (await git(cwd, ["rev-parse", "HEAD"])).trim().toLowerCase();
  if (!(await treeExists(cwd, queryBase))) {
    throw new Error("the pull request base commit is not available in this worktree — fetch the base branch and retry the sync");
  }
  const mergeBase = (await git(cwd, ["merge-base", queryBase, "HEAD"])).trim();
  const raw = await git(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", `${mergeBase}..HEAD`, "--"]);
  const verifiedLocalHeadOid = (await git(cwd, ["rev-parse", "HEAD"])).trim().toLowerCase();
  if (localHeadOid !== verifiedLocalHeadOid) {
    throw new Error("the local branch changed while its review diff was loading — retry the sync");
  }
  return {
    repository,
    pullRequestNumber,
    pullRequestUrl,
    pullRequestHeadOid: queryHead,
    pullRequestBaseOid: queryBase,
    localHeadOid,
    diffHash: computeDiffHash(raw),
    threads,
    synchronizedAt: Date.now(),
  };
}

interface GitLabMergeRequest {
  iid: number;
  title: string;
  webUrl: string;
  state: string;
  headOid: string;
  baseOid: string;
  pipeline: JsonObject | null;
  baseRef?: string;
  headRef?: string;
  mergeability?: string;
}

function sanitizedForgeError(error: unknown): string {
  return firstErrLine(error)
    .replace(/(?:oauth|private|access)[-_ ]?token\s*[:=]\s*\S+/gi, "token=[redacted]")
    .replace(/https?:\/\/[^/@\s]+@/g, "https://[redacted]@")
    .slice(0, 320);
}

function isMissingCommand(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown } | null;
  return value?.code === "ENOENT" || /(?:not found|is not recognized)/i.test(String(value?.message ?? ""));
}

function gitlabUrl(value: unknown, remote: Pick<ForgeRemote, "host" | "project" | "webUrl">): string | null {
  const url = safeHttpUrl(value);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const base = new URL(remote.webUrl);
    const expectedPrefix = `${base.pathname.replace(/\/$/, "")}/-/`;
    return !parsed.username && !parsed.password && parsed.host.toLowerCase() === remote.host &&
      parsed.pathname.startsWith(expectedPrefix) ? parsed.href : null;
  } catch {
    return null;
  }
}

function gitlabOid(value: unknown): string | null {
  const oid = jsonString(value)?.toLowerCase() ?? null;
  return oid && /^[a-f0-9]{40}$/.test(oid) ? oid : null;
}

/** Parse one GitLab MR API object without trusting host, project, revision, or pipeline URLs. */
export function parseGitLabMergeRequest(value: unknown, remote: ForgeRemote): GitLabMergeRequest {
  const object = jsonObject(value);
  const iid = jsonInt(object?.iid);
  const title = jsonString(object?.title);
  const webUrl = gitlabUrl(object?.web_url, remote);
  const state = jsonString(object?.state);
  const refs = jsonObject(object?.diff_refs);
  const headOid = gitlabOid(refs?.head_sha) ?? gitlabOid(object?.sha);
  const baseOid = gitlabOid(refs?.base_sha);
  const pipeline = object?.head_pipeline == null ? null : jsonObject(object.head_pipeline);
  if (iid == null || iid < 1 || !title || title.length > 1_000 || !webUrl || !state || !headOid || !baseOid ||
      (object?.head_pipeline != null && !pipeline)) {
    throw new Error("GitLab returned invalid merge-request metadata");
  }
  return {
    iid, title, webUrl, state, headOid, baseOid, pipeline,
    ...(jsonString(object?.target_branch) ? { baseRef: jsonString(object?.target_branch)!.slice(0, 256) } : {}),
    ...(jsonString(object?.source_branch) ? { headRef: jsonString(object?.source_branch)!.slice(0, 256) } : {}),
    ...(jsonString(object?.detailed_merge_status) ? { mergeability: jsonString(object?.detailed_merge_status)!.slice(0, 128) } : {}),
  };
}

/** Collapse GitLab's bounded head-pipeline object into the existing provider-neutral check rollup. */
export function summarizeGitLabPipeline(pipeline: unknown, remote: ForgeRemote): GitChecksSummary | null {
  if (pipeline == null) return null;
  const object = jsonObject(pipeline);
  const status = jsonString(object?.status)?.toLowerCase();
  const id = jsonInt(object?.id);
  const url = gitlabUrl(object?.web_url, remote);
  if (!status || !url) throw new Error("GitLab returned invalid pipeline metadata");
  const name = id == null ? "Pipeline" : `Pipeline #${id}`;
  if (new Set(["success", "skipped"]).has(status)) {
    return { failing: 0, pending: 0, passing: 1, failingNames: [], url };
  }
  if (new Set(["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled", "manual"]).has(status)) {
    return { failing: 0, pending: 1, passing: 0, failingNames: [], url };
  }
  return { failing: 1, pending: 0, passing: 0, failingNames: [name], url };
}

/** A failed job read preserves the authoritative pipeline rollup. No mutations are made. */
export async function gitlabNamedChecks(cwd: string, remote: ForgeRemote, pipeline: unknown, read: typeof runGlab = runGlab): Promise<GitChecksSummary | null> {
  const summary = summarizeGitLabPipeline(pipeline, remote);
  if (!summary) return null;
  const id = jsonInt(jsonObject(pipeline)?.id);
  if (id == null || id < 1) return { ...summary, jobsIncomplete: true };
  try {
    const raw = await read(cwd, remote.host, ["api", `projects/${encodeURIComponent(remote.project)}/pipelines/${id}/jobs?per_page=100&include_retried=false`]);
    return { ...summary, ...parseGitLabJobs(JSON.parse(raw), remote) };
  } catch {
    return { ...summary, jobsIncomplete: true };
  }
}

export function parseGitLabJobs(value: unknown, remote: ForgeRemote): Pick<GitChecksSummary, "jobs" | "jobsIncomplete"> {
  if (!Array.isArray(value) || value.length > 100) throw new Error("GitLab returned invalid jobs");
  const jobs = value.map((raw) => {
    const job = jsonObject(raw);
    const name = jsonString(job?.name);
    const status = jsonString(job?.status);
    const url = gitlabUrl(job?.web_url, remote);
    if (!name || !status || !url) throw new Error("GitLab returned invalid job metadata");
    const state = status === "success" || status === "skipped" ? "passing" as const
      : status === "failed" || status === "canceled" ? "failing" as const : "pending" as const;
    return { name: name.slice(0, 256), state, url };
  });
  return { jobs, jobsIncomplete: value.length === 100 };
}

async function runGlab(cwd: string, host: string, args: string[]): Promise<string> {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  const result = await runContextCommand(context, "glab", [...args, "--hostname", host], {
    cwd,
    timeoutMs: GLAB_TIMEOUT_MS,
    maxBuffer: FORGE_MAX_BUFFER,
  });
  return result.stdout;
}

export async function gitlabReadiness(
  cwd: string,
  parsed: ForgeRemote,
  runCommand: typeof runContextCommand = runContextCommand,
): Promise<{
  remote: ForgeRemote;
  forge: GitForgeInfo;
} | null> {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  if (parsed.provider !== "gitlab") {
    // A local, non-secret per-host setting proves this arbitrary remote is configured for glab
    // before any authenticated/network command targets it. `glab auth login` records api_protocol
    // for self-managed hosts; generic Git servers therefore retain local-only summary behavior.
    try {
      const configured = await runCommand(
        context,
        "glab",
        ["config", "get", "api_protocol", "--host", parsed.host, "--global"],
        { cwd, timeoutMs: GLAB_TIMEOUT_MS, maxBuffer: FORGE_MAX_BUFFER },
      );
      if (!new Set(["http", "https"]).has(configured.stdout.trim().toLowerCase())) return null;
    } catch {
      return null;
    }
  }
  try {
    await runCommand(
      context,
      "glab",
      ["auth", "status", "--hostname", parsed.host],
      { cwd, timeoutMs: GLAB_TIMEOUT_MS, maxBuffer: FORGE_MAX_BUFFER },
    );
    const remote = gitlabProject(`${parsed.webUrl}.git`, parsed.host);
    if (!remote) throw new Error("the configured GitLab project identity is invalid");
    return {
      remote,
      forge: { provider: "gitlab", host: remote.host, project: remote.project, authenticated: true },
    };
  } catch (error) {
    const remediation = isMissingCommand(error)
      ? "Install the GitLab CLI (glab) in this Machine context."
      : `Run glab auth login --hostname ${parsed.host} in this Machine context.`;
    return {
      remote: parsed,
      forge: {
        provider: "gitlab",
        host: parsed.host,
        project: parsed.project,
        authenticated: false,
        authenticationError: `${remediation} (${sanitizedForgeError(error)})`,
      },
    };
  }
}

async function gitlabMergeRequestForBranch(cwd: string, remote: ForgeRemote, branch: string): Promise<GitLabMergeRequest | null> {
  const project = encodeURIComponent(remote.project);
  const query = `projects/${project}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}&per_page=20`;
  const raw = await runGlab(cwd, remote.host, ["api", query]);
  const list = JSON.parse(raw) as unknown;
  if (!Array.isArray(list) || list.length > 20) throw new Error("GitLab returned an invalid merge-request listing");
  const candidates = list.map((value) => {
    const object = jsonObject(value);
    const iid = jsonInt(object?.iid);
    const webUrl = gitlabUrl(object?.web_url, remote);
    if (iid == null || iid < 1 || !webUrl) throw new Error("GitLab returned an invalid merge-request listing");
    return { iid, webUrl };
  });
  if (candidates.length === 0) return null;
  if (candidates.length > 1) throw new Error("GitLab returned more than one open merge request for this branch");
  // The detail response carries diff_refs and head_pipeline consistently across supported GitLab
  // versions; list endpoints on older self-managed releases may omit one or both.
  const detail = await runGlab(cwd, remote.host, ["api", `projects/${project}/merge_requests/${candidates[0]!.iid}`]);
  const parsed = parseGitLabMergeRequest(JSON.parse(detail), remote);
  if (parsed.iid !== candidates[0]!.iid) throw new Error("GitLab changed the merge request while it was loading");
  return parsed;
}

/** Strictly parse one complete GitLab discussions page. An invalid note or position aborts the
 * authoritative page; callers never apply a partial reconciliation. */
function parseGitLabReviewPageResult(
  raw: string,
  remote: ForgeRemote,
  mr: GitLabMergeRequest,
): { threads: ForgeReviewThread[]; discussionCount: number } {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("GitLab returned malformed review data"); }
  if (!Array.isArray(parsed) || parsed.length > GITLAB_REVIEW_PAGE_SIZE) {
    throw new Error("GitLab returned an invalid review-discussion page");
  }
  const threads: ForgeReviewThread[] = [];
  for (const value of parsed) {
    const discussion = jsonObject(value);
    const threadId = jsonString(discussion?.id);
    const notes = discussion?.notes;
    if (!threadId || threadId.length > 512 || !Array.isArray(notes) || notes.length < 1 || notes.length > 100) {
      throw new Error("GitLab returned an invalid review discussion");
    }
    const root = notes.map(jsonObject).find((note) => note && note.system !== true) ?? null;
    // GitLab represents activity such as pushes, assignments, and label changes as standalone
    // system-note discussions. They contain no reviewer-authored finding, so exclude them from the
    // authoritative snapshot without weakening validation for any content-bearing discussion.
    if (!root) continue;
    const commentId = jsonInt(root?.id);
    const bodyRaw = jsonString(root?.body);
    const author = jsonString(jsonObject(root?.author)?.username) ?? "ghost";
    const createdAt = Date.parse(jsonString(root?.created_at) ?? "");
    const updatedAt = Date.parse(jsonString(root?.updated_at) ?? "");
    const position = jsonObject(root?.position);
    const positioned = position != null && jsonString(position.position_type) === "text";
    const newPath = positioned ? githubReviewPath(position.new_path) : null;
    const oldPath = positioned ? githubReviewPath(position.old_path) : null;
    const newLine = positioned ? jsonInt(position.new_line) : null;
    const oldLine = positioned ? jsonInt(position.old_line) : null;
    const side = newLine != null ? "right" as const : "left" as const;
    const line = newLine ?? oldLine ?? 1;
    const subjectType = positioned ? (newLine != null || oldLine != null ? "line" as const : "file" as const) : "remote" as const;
    const path = side === "right" ? newPath ?? oldPath : oldPath ?? newPath;
    const positionHead = positioned ? gitlabOid(position.head_sha) : null;
    const commitId = positionHead ?? mr.headOid;
    const url = `${mr.webUrl}#note_${commentId ?? ""}`;
    if (commentId == null || commentId < 1 || bodyRaw == null || !author || author.length > 160 ||
        !Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || updatedAt < createdAt ||
        line < 1 || line > 10_000_000 || (positioned && !path) || !gitlabUrl(url, remote) ||
        (positioned && !positionHead)) {
      throw new Error("GitLab returned an invalid review-discussion anchor");
    }
    const trimmed = bodyRaw.trim() || "(empty GitLab review comment)";
    threads.push({
      threadId,
      commentId,
      url,
      path: path ?? `__remote__/gitlab-discussion-${commentId}`,
      side,
      line,
      body: trimmed.length > GH_REVIEW_BODY_MAX ? `${trimmed.slice(0, GH_REVIEW_BODY_MAX - 1)}…` : trimmed,
      author,
      createdAt,
      updatedAt,
      commitId,
      subjectType,
      resolved: discussion?.resolved === true || root?.resolved === true,
      outdated: !positioned || positionHead !== mr.headOid,
    });
  }
  if (new Set(threads.map((thread) => thread.threadId)).size !== threads.length) {
    throw new Error("GitLab returned duplicate review discussions");
  }
  return { threads, discussionCount: parsed.length };
}

/** Load a bounded, complete sequence of GitLab discussion pages. The caller applies the returned
 * snapshot only after every page validates, so a late malformed/failed page cannot partially
 * reconcile durable findings. */
export async function loadGitLabReviewThreads(
  remote: ForgeRemote,
  mr: GitLabMergeRequest,
  loadPage: (page: number) => Promise<string>,
): Promise<ForgeReviewThread[]> {
  const threads: ForgeReviewThread[] = [];
  let complete = false;
  for (let page = 1; page <= GITLAB_REVIEW_MAX_PAGES; page += 1) {
    const pageResult = parseGitLabReviewPageResult(await loadPage(page), remote, mr);
    threads.push(...pageResult.threads);
    if (pageResult.discussionCount < GITLAB_REVIEW_PAGE_SIZE) { complete = true; break; }
  }
  if (!complete) {
    // A sixth, bounded sentinel page distinguishes exactly 500 discussions from overflow without
    // ever admitting discussion 501 into the authoritative snapshot.
    const overflow = parseGitLabReviewPageResult(await loadPage(GITLAB_REVIEW_MAX_PAGES + 1), remote, mr);
    if (overflow.discussionCount > 0) {
      throw new Error("the merge request has more than 500 discussions; no partial reconciliation was applied");
    }
  }
  if (new Set(threads.map((thread) => thread.threadId)).size !== threads.length) {
    throw new Error("GitLab returned duplicate review discussions across pages");
  }
  return threads;
}

async function gitlabReviewSync(cwd: string, remote: ForgeRemote): Promise<ForgeReviewSyncInfo> {
  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  let mr: GitLabMergeRequest | null;
  try { mr = await gitlabMergeRequestForBranch(cwd, remote, branch); } catch (error) {
    throw new Error(`could not read the GitLab merge request (${sanitizedForgeError(error)})`);
  }
  if (!mr) throw new Error("GitLab has no open merge request for this branch");
  const project = encodeURIComponent(remote.project);
  const threads = await loadGitLabReviewThreads(remote, mr, async (page) => {
    try {
      return await runGlab(cwd, remote.host, [
        "api", `projects/${project}/merge_requests/${mr.iid}/discussions?per_page=${GITLAB_REVIEW_PAGE_SIZE}&page=${page}`,
      ]);
    } catch (error) {
      throw new Error(`could not read GitLab review discussions (${sanitizedForgeError(error)})`);
    }
  });
  const confirmed = await gitlabMergeRequestForBranch(cwd, remote, branch);
  if (!confirmed || confirmed.iid !== mr.iid || confirmed.headOid !== mr.headOid || confirmed.baseOid !== mr.baseOid) {
    throw new Error("the merge request changed while its review discussions were loading — retry the sync");
  }
  const localHeadOid = (await git(cwd, ["rev-parse", "HEAD"])).trim().toLowerCase();
  if (!(await treeExists(cwd, mr.baseOid))) {
    throw new Error("the merge-request base commit is not available in this worktree — fetch the target branch and retry the sync");
  }
  const mergeBase = (await git(cwd, ["merge-base", mr.baseOid, "HEAD"])).trim();
  const raw = await git(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", `${mergeBase}..HEAD`, "--"]);
  if ((await git(cwd, ["rev-parse", "HEAD"])).trim().toLowerCase() !== localHeadOid) {
    throw new Error("the local branch changed while its review diff was loading — retry the sync");
  }
  return {
    provider: "gitlab",
    host: remote.host,
    project: remote.project,
    changeRequestNumber: mr.iid,
    changeRequestUrl: mr.webUrl,
    changeRequestHeadOid: mr.headOid,
    changeRequestBaseOid: mr.baseOid,
    localHeadOid,
    diffHash: computeDiffHash(raw),
    threads,
    synchronizedAt: Date.now(),
  };
}

function githubReviewAsForge(sync: GitHubReviewSyncInfo): ForgeReviewSyncInfo {
  return {
    provider: "github",
    host: "github.com",
    project: sync.repository,
    changeRequestNumber: sync.pullRequestNumber,
    changeRequestUrl: sync.pullRequestUrl,
    changeRequestHeadOid: sync.pullRequestHeadOid,
    changeRequestBaseOid: sync.pullRequestBaseOid,
    localHeadOid: sync.localHeadOid,
    diffHash: sync.diffHash,
    threads: sync.threads,
    synchronizedAt: sync.synchronizedAt,
  };
}

async function forgeReviewSync(cwd: string): Promise<ForgeReviewSyncInfo> {
  const remoteUrl = (await git(cwd, ["remote", "get-url", "origin"])).trim();
  const parsed = parseForgeRemote(remoteUrl);
  const github = parsed?.provider === "github" ? parsed : credentialFreeGitHubRemote(remoteUrl);
  if (github) return githubReviewAsForge(await githubReviewSync(cwd));
  if (!parsed) throw new Error("the origin remote is not a supported forge repository");
  const readiness = await gitlabReadiness(cwd, parsed);
  if (!readiness) throw new Error("the origin remote is not a supported GitHub or configured GitLab repository");
  if (!readiness.forge.authenticated) {
    throw new Error(readiness.forge.authenticationError ?? "GitLab authentication is unavailable");
  }
  return gitlabReviewSync(cwd, readiness.remote);
}

/** One validated GitLab /diffs entry as a git patch section. Paths are refused when unsafe; a
 * file whose content GitLab withheld or cannot explain is returned but marked incomplete. */
function gitlabDiffEntryPatch(entry: unknown): { patch: string; incomplete: boolean } {
  const change = jsonObject(entry);
  const path = githubReviewPath(change?.new_path);
  const oldPath = githubReviewPath(change?.old_path);
  if (!path || !oldPath || /[\x00-\x1f\x7f]/.test(path + oldPath) || typeof change?.diff !== "string") throw new Error("GitLab returned invalid diff paths");
  // Modes are interpolated into the patch, so only octal strings are used; "0" is GitLab's
  // absent side of an added or deleted file.
  const mode = (value: unknown) => typeof value === "string" && /^[0-7]{1,6}$/.test(value) ? value : null;
  const aMode = mode(change.a_mode);
  const bMode = mode(change.b_mode);
  let incomplete = change.collapsed === true || change.too_large === true || !aMode || !bMode;
  const modeChanged = !!aMode && !!bMode && !change.new_file && !change.deleted_file && aMode !== bMode;
  // An empty diff is explained by a rename, or by a mode-only change when GitLab (18.4+) states
  // explicitly that no content was withheld.
  const explained = change.renamed_file === true || (modeChanged && change.collapsed === false && change.too_large === false);
  if (!change.diff && !explained) incomplete = true;
  const header = change.new_file ? (bMode ? `new file mode ${bMode}\n` : "")
    : change.deleted_file ? (aMode ? `deleted file mode ${aMode}\n` : "")
    : modeChanged ? `old mode ${aMode}\nnew mode ${bMode}\n` : "";
  return {
    incomplete,
    patch: `diff --git a/${oldPath} b/${path}\n` + header
      + (change.renamed_file ? `rename from ${oldPath}\nrename to ${path}\n` : "")
      + `--- ${change.new_file ? "/dev/null" : `a/${oldPath}`}\n+++ ${change.deleted_file ? "/dev/null" : `b/${path}`}\n`
      + change.diff + "\n",
  };
}

/** Read only the origin's exact request. URLs never select another host or repository. */
export async function loadRequestDiff(
  remote: ForgeRemote,
  requestUrl: string,
  read: (args: string[]) => Promise<string>,
): Promise<GitRequestDiffInfo> {
  const github = remote.provider === "github";
  const url = new URL(requestUrl);
  const expectedPath = `/${remote.project}/${github ? "pull" : "-/merge_requests"}/`;
  const path = github ? url.pathname.toLowerCase() : url.pathname;
  const prefix = github ? expectedPath.toLowerCase() : expectedPath;
  const suffix = path.startsWith(prefix) ? path.slice(prefix.length) : "";
  if (url.host.toLowerCase() !== remote.host.toLowerCase() || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash || !/^[1-9][0-9]*$/.test(suffix)) {
    throw new Error("the request does not belong to the origin repository");
  }
  const endpoint = github ? `repos/${remote.project}/pulls/${suffix}`
    : `projects/${encodeURIComponent(remote.project)}/merge_requests/${suffix}`;
  const metadata = (raw: string) => {
    const value = jsonObject(JSON.parse(raw));
    const refs = jsonObject(value?.diff_refs);
    const base = jsonObject(value?.base);
    const head = jsonObject(value?.head);
    const headOid = gitlabOid(github ? head?.sha : refs?.head_sha);
    const baseOid = gitlabOid(github ? base?.sha : refs?.base_sha);
    const targetOid = gitlabOid(github ? base?.sha : refs?.start_sha);
    const baseRef = jsonString(github ? base?.ref : value?.target_branch);
    const headRef = jsonString(github ? head?.ref : value?.source_branch);
    if ((github ? value?.html_url : value?.web_url) !== requestUrl ||
        (github ? value?.number : value?.iid) !== Number(suffix) ||
        !headOid || !baseOid || !targetOid || !baseRef || !headRef) {
      throw new Error("the forge returned invalid request revisions");
    }
    // GitLab's changes_count is a string, capped at "1000+", that fills in asynchronously; it is
    // compared before and after the diff pages like the revisions.
    return { headOid, baseOid, targetOid, baseRef, headRef, state: value?.state,
      files: github ? value?.changed_files : value?.changes_count, additions: value?.additions, deletions: value?.deletions };
  };
  const before = metadata(await read(["api", endpoint]));
  let diffBaseOid = before.baseOid;
  let raw: string;
  let incomplete = false;
  let expectedFiles: unknown = before.files;
  if (github) {
    const comparison = jsonObject(JSON.parse(await read(["api", `repos/${remote.project}/compare/${before.targetOid}...${before.headOid}`])));
    const mergeBase = gitlabOid(jsonObject(comparison?.merge_base_commit)?.sha);
    if (!mergeBase) throw new Error("GitHub did not return the request's diff base revision");
    diffBaseOid = mergeBase;
    raw = await read(["api", endpoint, "-H", "Accept: application/vnd.github.diff"]);
  } else {
    // GitLab 15.7+ /diffs (the replacement for the deprecated /changes) is a paginated file list
    // without diff_refs, overflow or a total. The detail reads before and after every page pin the
    // revisions and changes_count; completeness comes from that count, the page bounds and the
    // per-file flags. Failure never falls back to /changes, a local comparison or a raw patch.
    const count = typeof before.files === "string" && /^\d+$/.test(before.files) ? Number(before.files) : null;
    expectedFiles = count;
    const pageLimit = count === null ? GITLAB_DIFF_MAX_PAGES : Math.min(GITLAB_DIFF_MAX_PAGES, Math.max(1, Math.ceil(count / GITLAB_DIFF_PAGE_SIZE)));
    const readPage = async (page: number) => {
      const response = await read(["api", `${endpoint}/diffs?per_page=${GITLAB_DIFF_PAGE_SIZE}&page=${page}`]);
      let parsed: unknown;
      try { parsed = JSON.parse(response); } catch { throw new Error("GitLab returned an invalid diff page"); }
      if (!Array.isArray(parsed) || parsed.length > GITLAB_DIFF_PAGE_SIZE) throw new Error("GitLab returned an invalid diff page");
      return parsed;
    };
    const parts: string[] = [];
    let bytes = 0;
    let lastPageFull = false;
    for (let page = 1; page <= pageLimit; page += 1) {
      const entries = await readPage(page);
      for (const entry of entries) {
        const part = gitlabDiffEntryPatch(entry);
        if (part.incomplete) incomplete = true;
        bytes += Buffer.byteLength(part.patch);
        if (bytes > FORGE_MAX_BUFFER) throw new Error("the request diff exceeds this machine's display limit — open the forge");
        parts.push(part.patch);
      }
      lastPageFull = entries.length === GITLAB_DIFF_PAGE_SIZE;
      if (!lastPageFull) break;
    }
    if (lastPageFull) {
      // A count of "1000+" (or none) is already incomplete. An exact count whose last allowed page
      // is full needs one sentinel page to prove nothing follows; its entries are never admitted.
      if (count === null) incomplete = true;
      else if ((await readPage(pageLimit + 1)).length > 0) incomplete = true;
    }
    raw = parts.join("");
  }
  if (Buffer.byteLength(raw) > FORGE_MAX_BUFFER) throw new Error("the request diff exceeds this machine's display limit — open the forge");
  const files = parseDiff(raw);
  const stats = diffStats(files);
  if (expectedFiles !== files.length || (raw.trim() && files.length === 0)) incomplete = true;
  if (github && (before.additions !== stats.insertions || before.deletions !== stats.deletions)) incomplete = true;
  for (const file of files) {
    if (!githubReviewPath(file.path) || (file.oldPath && !githubReviewPath(file.oldPath))) throw new Error("the forge returned an unsafe diff path");
    for (const hunk of file.hunks) {
      if (hunk.lines.filter((line) => line.status !== "+").length !== hunk.oldCount ||
          hunk.lines.filter((line) => line.status !== "-").length !== hunk.newCount) incomplete = true;
    }
  }
  const after = metadata(await read(["api", endpoint]));
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("the request changed while its diff was loading — reload");
  return { requestUrl, headOid: before.headOid, baseOid: diffBaseOid, targetOid: before.targetOid,
    baseRef: before.baseRef, headRef: before.headRef, readAt: Date.now(), incomplete,
    diff: { scope: "all_branch", files, stats, diffHash: computeDiffHash(raw) } };
}

async function requestDiff(cwd: string, requestUrl: string): Promise<GitRequestDiffInfo> {
  const remoteUrl = (await git(cwd, ["remote", "get-url", "origin"])).trim();
  const remote = parseForgeRemote(remoteUrl) ?? credentialFreeGitHubRemote(remoteUrl);
  if (!remote) throw new Error("the origin remote is not a supported forge repository");
  if (remote.provider !== "github") {
    const readiness = await gitlabReadiness(cwd, remote);
    if (!readiness?.forge.authenticated) throw new Error("authenticated GitLab integration is unavailable on this machine");
    return loadRequestDiff(readiness.remote, requestUrl, (args) => runGlab(cwd, remote.host, args));
  }
  const context = executionContext.getStore() ?? { kind: "native" as const };
  return loadRequestDiff(remote, requestUrl, async (args) => (await runContextCommand(context, "gh", args, {
    cwd, timeoutMs: GH_TIMEOUT_MS, maxBuffer: FORGE_MAX_BUFFER,
  })).stdout);
}

/** The PR + checks for the branch checked out in `cwd`, via gh. Null when gh is missing,
 * unauthenticated, the repo isn't on GitHub, or the branch has no PR — never a throw. */
export async function ghPrSummary(
  cwd: string,
  runCommand: typeof runContextCommand = runContextCommand,
  readMergeQueue: typeof githubMergeQueueFacts = githubMergeQueueFacts,
): Promise<{ pr: GitPrSummary | null; checks: GitChecksSummary | null }> {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  const cacheKey = `${context.kind === "wsl" ? `wsl:${context.distro}` : "native"}:${cwd}`;
  const hit = ghPrCache.get(cacheKey);
  if (hit && Date.now() - hit.at < GH_PR_CACHE_TTL_MS) return { pr: hit.pr, checks: hit.checks };
  let pr: GitPrSummary | null = null;
  let checks: GitChecksSummary | null = null;
  try {
    const { stdout } = await runCommand(context, "gh", ["pr", "view", "--json", "number,title,url,state,statusCheckRollup,baseRefName,headRefName,mergeable"], {
      cwd,
      timeoutMs: GH_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const d = JSON.parse(stdout) as {
      number?: number;
      title?: string;
      url?: string;
      state?: string;
      statusCheckRollup?: unknown;
      baseRefName?: string;
      headRefName?: string;
      mergeable?: string;
    };
    const url = safeHttpUrl(d.url);
    if (typeof d.number === "number" && url) {
      pr = {
        number: d.number,
        title: d.title ?? "",
        url,
        state: d.state ?? "OPEN",
        provider: "github",
        kind: "pull_request",
        baseRef: d.baseRefName,
        headRef: d.headRefName,
        mergeability: d.mergeable,
      };
      const rollup = summarizeCheckRollup(d.statusCheckRollup);
      // No checks configured at all → omit the section rather than showing 0/0/0.
      checks = rollup.failing + rollup.pending + rollup.passing > 0 ? {
        ...rollup, jobs: namedCheckContexts(d.statusCheckRollup),
        jobsIncomplete: latestCheckContexts(d.statusCheckRollup).length > 100,
        url: `${url.replace(/\/$/, "")}/checks`,
      } : null;
      // v381 (#604): the queue entry and any removal, which `gh pr view` cannot read. A failed read
      // leaves the field absent (unknown), never "not queued".
      if (pr.state.toUpperCase() === "OPEN") {
        const mergeQueue = await readMergeQueue(url, contextGhRunner(context, cwd, {}, runCommand));
        if (mergeQueue) pr.mergeQueue = mergeQueue;
      }
    }
  } catch {
    // gh absent/unauth/no PR — the card simply hides the PR/checks rows.
  }
  ghPrCache.set(cacheKey, { at: Date.now(), pr, checks });
  return { pr, checks };
}

const forgeSummaryCache = new Map<string, {
  at: number;
  value: { pr: GitPrSummary | null; checks: GitChecksSummary | null; forge: GitForgeInfo | null };
}>();

export async function forgeSummary(
  cwd: string,
  remoteUrl: string | null,
  branch: string,
  loadGitHubSummary: typeof ghPrSummary = ghPrSummary,
): Promise<{ pr: GitPrSummary | null; checks: GitChecksSummary | null; forge: GitForgeInfo | null }> {
  const parsed = remoteUrl ? parseForgeRemote(remoteUrl) : null;
  if (parsed?.provider === "github") {
    const result = await loadGitHubSummary(cwd);
    return {
      ...result,
      forge: { provider: "github", host: parsed.host, project: parsed.project, authenticated: true },
    };
  }
  // Before provider-neutral summaries, `gh pr view` was attempted regardless of the remote's name
  // or host. Preserve that behavior for GitHub Enterprise and repositories whose GitHub remote is
  // not named `origin`; a successful `gh` lookup is authoritative for the current worktree.
  if (parsed?.provider !== "gitlab") {
    const github = await loadGitHubSummary(cwd);
    if (github.pr) return { ...github, forge: null };
  }
  if (!parsed) return { pr: null, checks: null, forge: null };
  const context = executionContext.getStore() ?? { kind: "native" as const };
  const key = `${context.kind === "wsl" ? `wsl:${context.distro}` : "native"}:${cwd}:${parsed.host}:${branch}`;
  const hit = forgeSummaryCache.get(key);
  if (hit && Date.now() - hit.at < GH_PR_CACHE_TTL_MS) return hit.value;
  const readiness = await gitlabReadiness(cwd, parsed);
  if (!readiness) {
    const value = { pr: null, checks: null, forge: null };
    forgeSummaryCache.set(key, { at: Date.now(), value });
    return value;
  }
  if (!readiness.forge.authenticated) {
    const value = { pr: null, checks: null, forge: readiness.forge };
    forgeSummaryCache.set(key, { at: Date.now(), value });
    return value;
  }
  try {
    const mr = await gitlabMergeRequestForBranch(cwd, readiness.remote, branch);
    const value = {
      pr: mr ? {
        number: mr.iid,
        title: mr.title,
        url: mr.webUrl,
        state: mr.state.toUpperCase(),
        provider: "gitlab" as const,
        kind: "merge_request" as const,
        baseRef: mr.baseRef,
        headRef: mr.headRef,
        mergeability: mr.mergeability,
      } : null,
      checks: mr ? await gitlabNamedChecks(cwd, readiness.remote, mr.pipeline) : null,
      forge: readiness.forge,
    };
    forgeSummaryCache.set(key, { at: Date.now(), value });
    return value;
  } catch (error) {
    const value = {
      pr: null,
      checks: null,
      forge: { ...readiness.forge, statusError: `GitLab status unavailable: ${sanitizedForgeError(error)}` },
    };
    forgeSummaryCache.set(key, { at: Date.now(), value });
    return value;
  }
}

/** One read powering the pinned summary card: status bits plus provider-neutral forge metadata. */
export async function gitSummary(cwd: string, options: { reuseStatusCollection?: string } = {}): Promise<GitSummaryInfo> {
  const reused = options.reuseStatusCollection ? await takeStatusCollection(options.reuseStatusCollection, cwd) : undefined;
  const { status, behindBase } = reused ?? await collectGitStatus(cwd, { hashContent: false });
  // Commits the base has that this branch lacks (0 if unknown) — same resolved base as the
  // ahead count in gitStatus, so the two can never disagree about what "the base" is. A reused
  // status read's content digest is not a summary fact, so it is dropped with the file list.
  const { files: _files, contentSignature: _contentSignature, ...facts } = status;
  const { pr, checks, forge } = await forgeSummary(cwd, status.remoteUrl, status.branch);
  return {
    ...facts,
    behind: behindBase,
    addedLines: status.addedLines ?? 0,
    deletedLines: status.deletedLines ?? 0,
    pr,
    checks,
    forge,
  };
}

/**
 * Force the `a/ b/` path prefixes on every raw diff we parse or hand back out as a patch.
 * A repo/user `diff.noprefix=true` (or mnemonicPrefix) would otherwise change the ---/+++
 * lines, breaking both parseDiff's prefix stripping and `git apply -p1` on extracted hunks.
 */
const DIFF_CFG = ["-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"];

/** Candidate base refs for an all_branch diff, tried in order until one exists. */
const ALL_BRANCH_BASE_CANDIDATES = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];

/** True if `ref` resolves to a commit in this repo. */
async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** True if `sha` still names a tree object (dangling snapshot trees are gc-prunable). */
async function treeExists(cwd: string, sha: string): Promise<boolean> {
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the merge-base of HEAD against the first existing base ref, walking the fallback chain
 * origin/HEAD → origin/main → origin/master → main → master. Throws a clear error if none exist. */
async function allBranchBase(cwd: string): Promise<string> {
  for (const ref of ALL_BRANCH_BASE_CANDIDATES) {
    if (!(await refExists(cwd, ref))) continue;
    const base = (await gitSoft(cwd, ["merge-base", ref, "HEAD"])).trim();
    if (base) return base;
  }
  throw new Error(
    "could not determine a base branch for the all-branch diff — none of origin/HEAD, origin/main, origin/master, main, master exist",
  );
}

/** True if the file at `abs` looks binary — a NUL byte in the first 8 KiB. */
async function looksBinary(cwd: string, path: string): Promise<boolean> {
  const context = executionContext.getStore() ?? { kind: "native" as const };
  if (context.kind === "wsl") {
    if (path.startsWith("/") || path.split("/").includes("..")) return false;
    try {
      await runContextCommand(
        context,
        "sh",
        ["-c", 'od -An -tx1 -N8192 -- "$1" | grep -qw 00', "sh", `${cwd.replace(/\/$/, "")}/${path}`],
        { cwd, timeoutMs: 8_000 },
      );
      return true;
    } catch (error) {
      const code = (error as { code?: string | number }).code;
      if (Number(code) === 1) return false;
      return false;
    }
  }
  const abs = isAbsolute(path) ? path : join(cwd, path);
  let fd: number | null = null;
  try {
    fd = openSync(abs, "r");
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Map with a hard in-flight ceiling; used where each WSL item is a full wsl.exe spawn. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("concurrency limit must be a positive integer");
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

const WSL_BINARY_PROBE_CONCURRENCY = 4;

/** Untracked files as synthetic name-only `??` diff files (git diff never shows them). */
async function untrackedFiles(cwd: string): Promise<GitDiffFile[]> {
  const out = await gitSoft(cwd, ["ls-files", "--others", "--exclude-standard"]);
  const paths = out
    .split("\n")
    // Strip only the line terminator — git emits literal leading/trailing spaces in paths
    // unquoted, and a trim() would mangle them (they feed both the pane and the diffHash).
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.length > 0);
  const build = async (path: string): Promise<GitDiffFile> => ({
      path,
      status: "untracked" as const,
      binary: await looksBinary(cwd, path),
      hunks: [],
    });
  const context = executionContext.getStore() ?? { kind: "native" as const };
  return context.kind === "wsl"
    ? mapWithConcurrency(paths, WSL_BINARY_PROBE_CONCURRENCY, build)
    : Promise.all(paths.map(build));
}

/** The three canonical uncommitted views plus one hash input. The identity covers both index and
 * worktree state; this closes the old gap where an external `git add` did not change diffHash. */
async function uncommittedRaw(cwd: string): Promise<{
  raw: string;
  stagedRaw: string;
  unstagedRaw: string;
  hashInput: string;
  fineHashInput: string;
  untracked: GitDiffFile[];
}> {
  const [raw, stagedRaw, unstagedRaw] = await Promise.all([
    git(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", "HEAD", "--"]),
    git(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", "--cached", "--"]),
    git(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", "--"]),
  ]);
  // Untracked files are part of the uncommitted change-set but invisible to `git diff`, so fold
  // their (name-only) manifest into the hash input — otherwise adding or removing an untracked
  // file would leave the change-set identity unchanged. Name-only matches what the pane shows;
  // `ls-files` output is sorted, so it's deterministic.
  const untracked = await untrackedFiles(cwd);
  const manifest = untracked.map((f) => `?? ${f.path}\n`).join("");
  return {
    raw,
    stagedRaw,
    unstagedRaw,
    untracked,
    hashInput: raw + manifest,
    fineHashInput: `${raw}\0staged\n${stagedRaw}\0unstaged\n${unstagedRaw}\0untracked\n${manifest}`,
  };
}

/** The index-vs-HEAD diff, parsed — used to mark staged hunks. Best-effort ("" on failure). */
async function cachedDiffFiles(cwd: string): Promise<GitDiffFile[]> {
  return parseDiff(await gitSoft(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", "--cached", "--"]));
}

/**
 * Compute a structured diff for a session worktree.
 *   uncommitted - `git diff --no-ext-diff --unified=3 HEAD --` plus untracked files (name-only),
 *                 with per-hunk `staged` flags derived from the index-vs-HEAD diff.
 *   all_branch  - `git diff --no-ext-diff --unified=3 <merge-base>..HEAD --` against the base chain.
 *   last_turn   - tree-to-tree: the turn-start snapshot tree vs a fresh snapshot of the worktree
 *                 now. Untracked files live inside both trees, so no synthesis and no manifest.
 *
 * `ctx.useWorktree` gates the linked-worktree assertion (only worktree sessions have one).
 */
export async function gitDiff(cwd: string, scope: GitDiffScope, ctx: GitActionContext): Promise<GitDiffInfo> {
  if (ctx.useWorktree) await assertWorktree(cwd);

  if (scope === "last_turn") {
    const snap = ctx.lastTurnBaseTree;
    if (snap === undefined) {
      throw new Error("no last-turn snapshot exists for this session yet — run a prompt first, or use the Uncommitted scope");
    }
    if (snap === null) {
      throw new Error(
        "the snapshot at the start of the last turn could not be captured, so a last-turn diff isn't available — use the Uncommitted scope",
      );
    }
    if (!(await treeExists(cwd, snap))) {
      throw new Error("the last-turn snapshot was pruned by git (gc) — use the Uncommitted scope instead");
    }
    let raw: string;
    try {
      const now = await captureWorktreeTree(cwd);
      raw = await git(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", snap, now, "--"]);
    } catch (err) {
      throw new Error(
        `could not compute the last-turn diff (its snapshot may have been partially pruned by git) — use the Uncommitted scope. ${errMessage(err)}`,
      );
    }
    const files = parseDiff(raw);
    // Untracked content is inside the trees here, so the hash needs no name manifest.
    return { scope, files, diffHash: computeDiffHash(raw), stats: diffStats(files) };
  }

  if (scope === "all_branch") {
    const base = await allBranchBase(cwd);
    const raw = await git(cwd, [...DIFF_CFG, "diff", "--no-ext-diff", "--unified=3", `${base}..HEAD`, "--"]);
    const files = parseDiff(raw);
    return { scope, files, diffHash: computeDiffHash(raw), stats: diffStats(files) };
  }

  // uncommitted
  const { raw, stagedRaw, unstagedRaw, hashInput, fineHashInput, untracked } = await uncommittedRaw(cwd);
  const files = parseDiff(raw);
  const stagedFiles = parseDiff(stagedRaw);
  const unstagedFiles = parseDiff(unstagedRaw);
  for (const file of stagedFiles) for (const hunk of file.hunks) hunk.staged = true;
  markStagedHunks(files, stagedFiles);
  files.push(...untracked);
  unstagedFiles.push(...untracked);
  return {
    scope,
    files,
    stagedFiles,
    unstagedFiles,
    diffHash: computeDiffHash(hashInput),
    fineDiffHash: computeDiffHash(fineHashInput),
    stagedDiffHash: computeDiffHash(stagedRaw),
    unstagedDiffHash: computeDiffHash(unstagedRaw + untracked.map((file) => `?? ${file.path}\n`).join("")),
    stats: diffStats(files),
    stagedStats: diffStats(stagedFiles),
    unstagedStats: diffStats(unstagedFiles),
  };
}

/* ------------------------ per-hunk staging (PR-B) ------------------------- */

/**
 * Extract the patch for exactly one hunk — the file's header block plus the hunkIndex-th hunk
 * block — VERBATIM from the raw diff text (no reconstruction from parsed structures, so what git
 * applies is byte-identical to what the client reviewed, including any `\r` inside content lines
 * and the "\ No newline at end of file" markers). Returns null when the file is absent, binary,
 * renamed (its header block carries the whole rename), or the index is out of range.
 */
export function extractHunkPatch(raw: string, filePath: string, hunkIndex: number): string | null {
  const lines = raw.split("\n");
  // File sections start at `diff --git ` lines — unambiguous, since hunk body lines always begin
  // with ' ', '+', '-', or '\' (the parseDiff invariant).
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) if (lines[i]!.startsWith("diff --git ")) starts.push(i);

  // Sections ↔ parsed files are 1:1 in order, and parseDiff owns the path precedence
  // (+++/rename-to/header fallback) — so the file we pick is the one the client's list showed.
  const files = parseDiff(raw);
  const n = files.findIndex((f) => f.path === filePath);
  if (n === -1) return null;
  const file = files[n]!;
  if (file.binary || file.status === "renamed") return null;
  if (hunkIndex < 0 || hunkIndex >= file.hunks.length) return null;

  const sectionEnd = starts[n + 1] ?? lines.length;
  const section = lines.slice(starts[n]!, sectionEnd);
  const hunkStarts: number[] = [];
  for (let i = 0; i < section.length; i++) if (parseHunkHeader(section[i]!) !== null) hunkStarts.push(i);
  if (hunkIndex >= hunkStarts.length) return null;

  // Strip chmod lines (`old mode`/`new mode`) so per-hunk patches are content-only and
  // stage/unstage are true inverses — otherwise every hunk patch would silently stage the mode
  // change and reverse-applying ONE hunk would silently revert a chmod other hunks rely on.
  // (`new file mode`/`deleted file mode` are different prefixes and stay — added/deleted files
  // need them.) Mode changes flow through the Commit-all path instead.
  const headerBlock = section
    .slice(0, hunkStarts[0]!)
    .filter((l) => !l.startsWith("old mode ") && !l.startsWith("new mode "));
  const hunkEnd = hunkStarts[hunkIndex + 1] ?? section.length;
  const hunkBlock = section.slice(hunkStarts[hunkIndex]!, hunkEnd);
  // Cross-check against the parsed hunk so parser/extractor drift is a loud null, never a mis-stage.
  if (hunkBlock[0] !== file.hunks[hunkIndex]!.header) return null;

  const out = [...headerBlock, ...hunkBlock];
  // Drop the trailing "" split artifact (raw ends in \n) so join+`\n` yields exactly one terminator.
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n") + "\n";
}

/** Build a valid partial patch from selected +/- source-line indices in one canonical pane hunk.
 * Forward staging must preserve the index preimage: unselected deletions become context and
 * unselected additions disappear. Reverse unstaging mirrors that rule because git matches the
 * patch's new side against the index: unselected additions become context and unselected
 * deletions disappear. Keeping the full applicable preimage makes git apply fail closed on drift. */
export function extractSelectedLinePatch(
  raw: string,
  filePath: string,
  hunkIndex: number,
  lineIndices: readonly number[],
  direction: "stage" | "unstage",
): string | null {
  if (lineIndices.length === 0 || new Set(lineIndices).size !== lineIndices.length) return null;
  const lines = raw.split("\n");
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) if (lines[i]!.startsWith("diff --git ")) starts.push(i);
  const files = parseDiff(raw);
  const fileIndex = files.findIndex((file) => file.path === filePath);
  if (fileIndex < 0) return null;
  const file = files[fileIndex]!;
  if (file.binary || file.status === "renamed" || file.status === "untracked") return null;
  const hunk = file.hunks[hunkIndex];
  if (!hunk || hunk.noNewlineAtEof) return null;
  const selected = new Set(lineIndices);
  if ([...selected].some((index) => index < 0 || index >= hunk.lines.length || hunk.lines[index]!.status === " ")) {
    return null;
  }

  const sectionEnd = starts[fileIndex + 1] ?? lines.length;
  const section = lines.slice(starts[fileIndex]!, sectionEnd);
  const hunkStarts: number[] = [];
  for (let i = 0; i < section.length; i++) if (parseHunkHeader(section[i]!) !== null) hunkStarts.push(i);
  if (hunkIndex >= hunkStarts.length) return null;
  const headerBlock = section
    .slice(0, hunkStarts[0]!)
    .filter((line) => !line.startsWith("old mode ") && !line.startsWith("new mode "));

  const patchLines: string[] = [];
  for (let index = 0; index < hunk.lines.length; index++) {
    const line = hunk.lines[index]!;
    if (line.status === " ") patchLines.push(` ${line.text}`);
    else if (selected.has(index)) patchLines.push(`${line.status}${line.text}`);
    else if (
      (direction === "stage" && line.status === "-") ||
      (direction === "unstage" && line.status === "+")
    ) patchLines.push(` ${line.text}`);
  }
  if (!patchLines.some((line) => line.startsWith("+") || line.startsWith("-"))) return null;
  const oldCount = patchLines.filter((line) => !line.startsWith("+")).length;
  const newCount = patchLines.filter((line) => !line.startsWith("-")).length;
  const range = (start: number, count: number) => count === 1 ? `${start}` : `${start},${count}`;
  const suffix = hunk.header.replace(/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/, "");
  const patchHeader = `@@ -${range(hunk.oldStart, oldCount)} +${range(hunk.newStart, newCount)} @@${suffix}`;
  return [...headerBlock, patchHeader, ...patchLines].join("\n") + "\n";
}

/** Two hunks describe the same change iff their HEAD-side position and content match exactly.
 * The NEW-side numbers are ignored: the worktree diff and the cached diff both use HEAD as the
 * old side, so oldStart/oldCount are stable under partial staging while newStart drifts. */
function hunkMatches(a: GitHunk, b: GitHunk): boolean {
  return (
    a.oldStart === b.oldStart &&
    a.oldCount === b.oldCount &&
    (a.noNewlineAtEof ?? false) === (b.noNewlineAtEof ?? false) &&
    a.lines.length === b.lines.length &&
    a.lines.every((l, i) => l.status === b.lines[i]!.status && l.text === b.lines[i]!.text)
  );
}

/** True when `hunk` of `filePath` exists byte-identically in the index-vs-HEAD diff. */
export function hunkIsStaged(cachedFiles: GitDiffFile[], filePath: string, hunk: GitHunk): boolean {
  const cached = cachedFiles.find((f) => f.path === filePath);
  if (!cached || cached.binary || cached.status === "renamed") return false;
  return cached.hunks.some((c) => hunkMatches(c, hunk));
}

/** Set `staged` on every worktree-diff hunk that exists identically in the cached diff.
 * Conservative: merged-context hunks or post-stage edits read as unstaged, never falsely staged. */
export function markStagedHunks(files: GitDiffFile[], cachedFiles: GitDiffFile[]): void {
  for (const f of files) {
    if (f.binary || f.status === "untracked" || f.status === "renamed") continue;
    for (const h of f.hunks) {
      if (hunkIsStaged(cachedFiles, f.path, h)) h.staged = true;
    }
  }
}

function errMessage(err: unknown): string {
  return err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err);
}

/** First line of a git error's stderr (or message) — the part worth showing a user. */
function firstErrLine(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  const text = (e.stderr?.trim() || e.message || String(err)).split("\n")[0] ?? "";
  return text;
}

/**
 * Stage or unstage one hunk in the index via `git apply --cached [--reverse]`, guarded by the
 * change-set identity: the uncommitted diff is re-read and must hash to the client's `diffHash`,
 * else GIT_STALE (the UI refetches). Success returns fresh {status, diff} in one round trip.
 */
export async function stageHunk(
  cwd: string,
  action: { direction: "stage" | "unstage"; filePath: string; hunkIndex: number; diffHash: string },
  ctx: GitActionContext,
): Promise<GitActionData> {
  const { raw, hashInput } = await uncommittedRaw(cwd);
  if (computeDiffHash(hashInput) !== action.diffHash) {
    throw new GitOpError("the diff is out of date — the worktree changed since it was loaded", "GIT_STALE");
  }

  // Hash matched, so failures below are client bugs (bad identity), not races — plain errors.
  const files = parseDiff(raw);
  const file = files.find((f) => f.path === action.filePath);
  if (!file) throw new Error("file not found in the current diff (untracked, binary, and mode-only files can't be staged per-hunk)");
  if (file.status === "renamed") {
    throw new Error("staging individual hunks of a renamed file isn't supported yet — use Commit to include the whole rename");
  }
  if (file.binary) throw new Error("binary files can't be staged per-hunk");
  const hunk = file.hunks[action.hunkIndex];
  if (!hunk) throw new Error(`hunk ${action.hunkIndex} not found in ${action.filePath}`);

  const isStaged = hunkIsStaged(await cachedDiffFiles(cwd), action.filePath, hunk);
  if (action.direction === "stage" && isStaged) {
    // Already staged in this exact form — the desired end state holds (double-click, second
    // dashboard). Fall through to the fresh read; no apply.
  } else if (action.direction === "stage" && file.status === "added") {
    // The path may already exist in the index (added earlier, then edited in the worktree) and
    // `git apply --cached` refuses new-file patches for existing index entries. An added file's
    // single hunk IS the whole worktree content, so `git add` stages exactly what the client
    // reviewed (the diffHash guard above pins that content).
    try {
      await git(cwd, ["add", "--", action.filePath]);
    } catch (err) {
      throw new GitOpError(`could not stage ${action.filePath} (${firstErrLine(err)})`, "GIT_APPLY_FAILED");
    }
  } else if (action.direction === "unstage" && !isStaged) {
    // The index may hold a DRIFTED copy of this hunk; silently "succeeding" would leave that
    // content staged while the user believes it's out — noisy-but-honest beats silent wrong belief.
    throw new GitOpError(
      "this hunk isn't currently staged in this exact form — the staged copy may have drifted or was unstaged elsewhere",
      "GIT_APPLY_FAILED",
    );
  } else {
    const patch = extractHunkPatch(raw, action.filePath, action.hunkIndex);
    if (!patch) throw new Error(`could not extract hunk ${action.hunkIndex} of ${action.filePath} from the diff`);
    try {
      // --whitespace=nowarn: a repo/user `apply.whitespace=fix` would otherwise MUTATE the patch.
      // No --recount (headers are verbatim — recount would mask extraction bugs) and no --3way
      // (it would silently merge on stale content instead of failing loudly).
      await git(cwd, ["apply", "--cached", ...(action.direction === "unstage" ? ["--reverse"] : []), "--whitespace=nowarn", "-"], {
        stdin: patch,
      });
    } catch (err) {
      throw new GitOpError(
        `the hunk no longer applies to the index — it may have been staged or changed elsewhere (${firstErrLine(err)})`,
        "GIT_APPLY_FAILED",
      );
    }
  }

  // One round trip refreshes the pane AND the commit row. Mandatory re-read: unstaging an added
  // file's hunk turns it untracked (raw shrinks, manifest grows — the diffHash changes).
  return { status: await gitStatus(cwd), diff: await gitDiff(cwd, "uncommitted", ctx) };
}

/** Stage selected lines from index->worktree, or unstage selected lines from HEAD->index. The
 * canonical pane is re-read and the whole index/worktree identity must still match the UI. */
export async function stageLines(
  cwd: string,
  action: {
    direction: "stage" | "unstage";
    filePath: string;
    hunkIndex: number;
    lineIndices: number[];
    diffHash: string;
  },
  ctx: GitActionContext,
): Promise<GitActionData> {
  const current = await uncommittedRaw(cwd);
  if (computeDiffHash(current.fineHashInput) !== action.diffHash) {
    throw new GitOpError("the diff is out of date — the index or worktree changed since it was loaded", "GIT_STALE");
  }
  const source = action.direction === "stage" ? current.unstagedRaw : current.stagedRaw;
  const sourceFiles = parseDiff(source);
  const file = sourceFiles.find((candidate) => candidate.path === action.filePath);
  const hunk = file?.hunks[action.hunkIndex];
  if (!file || !hunk) throw new Error("the selected hunk is not present in the current canonical diff pane");
  if (file.status !== "modified") {
    throw new Error("line staging is limited to modified files — stage or unstage the whole added/deleted file hunk instead");
  }
  if (hunk.noNewlineAtEof) {
    throw new Error("line staging is unavailable for a hunk with a missing final newline — stage the whole hunk instead");
  }
  const patch = extractSelectedLinePatch(
    source,
    action.filePath,
    action.hunkIndex,
    action.lineIndices,
    action.direction,
  );
  if (!patch) throw new Error("the selected lines are invalid — choose one or more added/removed lines from one hunk");
  try {
    await git(cwd, [
      "apply",
      "--cached",
      ...(action.direction === "unstage" ? ["--reverse"] : []),
      "--whitespace=nowarn",
      "-",
    ], { stdin: patch });
  } catch (err) {
    throw new GitOpError(
      `the selected lines no longer apply to the index (${firstErrLine(err)})`,
      "GIT_APPLY_FAILED",
    );
  }
  return { status: await gitStatus(cwd), diff: await gitDiff(cwd, "uncommitted", ctx) };
}

/** Restore one TRACKED file to HEAD, including the index. The stale hash includes both index and
 * worktree state. Untracked files are rejected because their name-only rows do not review bytes. */
export async function discardFile(
  cwd: string,
  action: { filePath: string; diffHash: string },
  ctx: GitActionContext,
): Promise<GitActionData> {
  const current = await uncommittedRaw(cwd);
  if (computeDiffHash(current.fineHashInput) !== action.diffHash) {
    throw new GitOpError("the diff is out of date — the index or worktree changed since it was loaded", "GIT_STALE");
  }
  const file = parseDiff(current.raw).find((candidate) => candidate.path === action.filePath);
  if (!file) {
    if (current.untracked.some((candidate) => candidate.path === action.filePath)) {
      throw new Error("untracked files cannot be discarded here because their content is not shown — delete the file explicitly in a shell or editor");
    }
    throw new Error("file not found in the current tracked diff");
  }
  try {
    if (file.status === "added") {
      await git(cwd, ["reset", "-q", "HEAD", "--", file.path]);
      // A force-added path may be ignored after reset; plain `clean -f` silently leaves it behind.
      // `-x` is safe here because the exact reviewed path is pinned by the stale hash.
      await git(cwd, ["clean", "-fx", "--", file.path]);
    } else if (file.status === "renamed" && file.oldPath) {
      await git(cwd, ["reset", "-q", "HEAD", "--", file.oldPath, file.path]);
      await git(cwd, ["restore", "--source=HEAD", "--worktree", "--", file.oldPath]);
      await git(cwd, ["clean", "-f", "--", file.path]);
    } else {
      await git(cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "--", file.path]);
    }
  } catch (err) {
    throw new GitOpError(`could not discard ${file.path} (${firstErrLine(err)})`, "GIT_APPLY_FAILED");
  }
  return { status: await gitStatus(cwd), diff: await gitDiff(cwd, "uncommitted", ctx) };
}

/** Best-effort mixed reset (index -> HEAD, worktree untouched). Used once per pre-existing
 * session to clear the fully-staged index residue old builds left behind after every turn. */
export async function resetWorktreeIndex(cwd: string): Promise<void> {
  await withGitMutation(cwd, () => gitSoft(cwd, ["reset", "-q"]));
}

/**
 * Commit the session's changes. When hunks were staged selectively (index ≠ HEAD) the commit
 * takes ONLY the staged set — a blanket `git add -A` would silently bulldoze the selection.
 * `all` forces the legacy commit-everything path (the UI's "Commit all" escape hatch).
 */
export async function commitAll(cwd: string, message: string, all = false): Promise<GitCommitInfo> {
  if (!message.trim()) throw new Error("a commit message is required");
  let staged = await stagedPaths(cwd);
  const stagedOnly = !all && staged.length > 0;
  if (!stagedOnly) {
    await git(cwd, ["add", "-A"]);
    staged = await stagedPaths(cwd);
    if (staged.length === 0) throw new Error("nothing to commit — the worktree has no changes");
  }
  await git(cwd, ["commit", "-m", message]);
  const sha = (await git(cwd, ["rev-parse", "HEAD"])).trim().slice(0, 10);
  return { sha, message, filesChanged: staged.length, stagedOnly };
}

export async function openPr(
  cwd: string,
  opts: { title: string; body: string; branch?: string },
  runCommand: typeof runContextCommand = runContextCommand,
): Promise<GitPrInfo> {
  let branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (opts.branch && opts.branch.trim() && opts.branch !== branch) {
    await git(cwd, ["branch", "-m", opts.branch.trim()]);
    branch = opts.branch.trim();
  }
  const remoteUrl = (await git(cwd, ["remote", "get-url", "origin"])).trim();
  const parsed = parseForgeRemote(remoteUrl);
  const github = parsed?.provider === "github" ? parsed : credentialFreeGitHubRemote(remoteUrl);
  const gitlab = !github && parsed && parsed.provider !== "github"
    ? await gitlabReadiness(cwd, parsed, runCommand)
    : null;
  await git(cwd, ["push", "-u", "origin", branch]);

  if (github) {
    // Prefer a real PR via gh; fall back to a prefilled compare URL if gh is absent or unauthenticated.
    const gh = await tryGhPr(cwd, opts.title, opts.body, branch, github, runCommand);
    if (gh) return {
      url: gh, branch, pushed: true, createdWithGh: true,
      provider: "github", kind: "pull_request", created: true,
    };
    return {
      url: await compareUrl(cwd, branch, github), branch, pushed: true, createdWithGh: false,
      provider: "github", kind: "pull_request", created: false,
      notice: "Only the branch was pushed. Authenticate the GitHub CLI to create the pull request here.",
    };
  }
  if (gitlab) {
    const creation = gitlab.forge.authenticated
      ? await tryGitLabMr(cwd, gitlab.remote, opts.title, opts.body, branch)
      : { url: null };
    if (creation.url) return {
      url: creation.url, branch, pushed: true, createdWithGh: false,
      provider: "gitlab", kind: "merge_request", created: true,
    };
    return {
      url: await gitlabCompareUrl(cwd, gitlab.remote, branch, opts.title, opts.body),
      branch,
      pushed: true,
      createdWithGh: false,
      provider: "gitlab",
      kind: "merge_request",
      created: false,
      notice: gitlab.forge.authenticationError ??
        creation.error ?? "Only the branch was pushed. Open the prefilled GitLab page to create the merge request.",
    };
  }
  // Legacy behavior let gh resolve unknown hosts itself. Retain it for GitHub Enterprise while
  // validating any returned PR URL against the credential-free origin identity when available.
  const gh = await tryGhPr(cwd, opts.title, opts.body, branch, parsed, runCommand);
  if (gh) return {
    url: gh, branch, pushed: true, createdWithGh: true,
    provider: "github", kind: "pull_request", created: true,
  };
  return {
    url: safeRemoteFallback(remoteUrl, parsed),
    branch,
    pushed: true,
    createdWithGh: false,
    created: false,
    notice: "Only the branch was pushed. This remote has no configured forge integration.",
  };
}

const cleanGitPath = (value: string): string => {
  const normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
};

export interface GitActionSessionMeta {
  repoPath: string;
  worktreePath: string | null;
  worktreePending?: boolean;
  context?: AgentContext;
  lastTurnBaseTree?: string | null;
  /** Every worktree the session links, selected or not. */
  worktrees?: ReadonlyArray<{ path: string; source: string }>;
}

/**
 * A `status` read that names a worktree other than the selected one (v275): a campaign inspects
 * every worktree it is about to retire, not only the selected one (#4070). A worktree the session
 * still links is read in place; one it no longer links has nothing of the session's left to
 * inspect, which `GIT_WORKTREE_UNLINKED` says. Null for any other action, which keeps refusing.
 */
function unselectedWorktreeStatus(
  requestedWorktreePath: string,
  action: GitAction,
  meta: GitActionSessionMeta,
): { cwd: string; context: GitActionContext } | null {
  if (action.kind !== "status") return null;
  const linked = meta.worktrees?.find((worktree) => cleanGitPath(worktree.path) === cleanGitPath(requestedWorktreePath));
  if (!linked) throw new GitOpError("the session no longer links this worktree", "GIT_WORKTREE_UNLINKED");
  if (linked.source === "attached") return null;
  return { cwd: linked.path, context: { useWorktree: true, lastTurnBaseTree: null, context: meta.context } };
}

/** Resolve a Git request against runner-owned session metadata before executing anything. The wire
 * path is only a consistency assertion for linked worktrees; it can never select a primary path. */
export function resolveGitActionExecution(
  requestedWorktreePath: string | undefined,
  action: GitAction,
  meta: GitActionSessionMeta | null,
): { cwd: string; context: GitActionContext } {
  if (!meta) throw new Error("git action session metadata is unavailable");
  if (meta.worktreePending && !meta.worktreePath) {
    throw new Error("the session's worktree is still being prepared — try again in a moment");
  }
  if (meta.worktreePath) {
    if (requestedWorktreePath !== undefined &&
        cleanGitPath(requestedWorktreePath) !== cleanGitPath(meta.worktreePath)) {
      const unselected = unselectedWorktreeStatus(requestedWorktreePath, action, meta);
      if (unselected) return unselected;
      throw new Error("git action path does not match runner-owned session metadata");
    }
    return {
      cwd: meta.worktreePath,
      context: {
        useWorktree: true,
        lastTurnBaseTree: meta.lastTurnBaseTree,
        context: meta.context,
      },
    };
  }
  if (requestedWorktreePath !== undefined) {
    const unselected = unselectedWorktreeStatus(requestedWorktreePath, action, meta);
    if (unselected) return unselected;
    throw new Error("a primary-checkout git read cannot supply a caller-selected path");
  }
  if (action.kind !== "status" && action.kind !== "summary") {
    throw new Error("this git action requires a runner-owned linked worktree");
  }
  if (!meta.repoPath) throw new Error("the session has no authoritative repository path");
  return {
    cwd: meta.repoPath,
    context: {
      useWorktree: false,
      lastTurnBaseTree: meta.lastTurnBaseTree,
      context: meta.context,
    },
  };
}

/** Run a git action and return its typed result. `ctx` carries the session kind (worktree
 * assertion + branch-relative scopes) and the last-turn snapshot tree from the box store. */
export async function runGitAction(cwd: string, action: GitAction, ctx: GitActionContext): Promise<GitActionData> {
  if (GIT_READ_ACTIONS.has(action.kind)) return await runGitActionStep(cwd, action, ctx);
  // A change ends the reuse of every status collection taken before it or while it runs.
  return await withGitMutation(cwd, () => runGitActionStep(cwd, action, ctx));
}

/** Actions that only read the repository; any other may change what a status read reports. */
const GIT_READ_ACTIONS: ReadonlySet<GitAction["kind"]> = new Set([
  "status", "summary", "diff", "request_diff", "github_review_sync", "forge_review_sync", "merge_readiness",
]);

async function runGitActionStep(cwd: string, action: GitAction, ctx: GitActionContext): Promise<GitActionData> {
  // Only status/summary may inspect a primary checkout. Every diff, review, and mutation keeps the
  // existing linked-worktree boundary even if a caller reaches the runner directly.
  if (ctx.useWorktree) {
    await assertWorktree(cwd);
  } else {
    if (action.kind !== "status" && action.kind !== "summary") {
      throw new Error("this git action requires a runner-owned linked worktree");
    }
    await assertGitRepository(cwd);
  }
  switch (action.kind) {
    case "status": {
      const { status, collection } = await gitStatusRead(cwd);
      return { status, statusCollection: collection };
    }
    case "summary":
      return { summary: await gitSummary(cwd, action.reuseStatusCollection === undefined
        ? {} : { reuseStatusCollection: action.reuseStatusCollection }) };
    case "github_review_sync":
      return { githubReview: await githubReviewSync(cwd) };
    case "forge_review_sync":
      return { forgeReview: await forgeReviewSync(cwd) };
    case "diff":
      return { diff: await gitDiff(cwd, action.scope, ctx) };
    case "request_diff":
      return { requestDiff: await requestDiff(cwd, action.requestUrl) };
    case "commit": {
      // The button's meaning depends on whether anything is staged ("Commit Staged" vs commit-
      // everything). If the index moved since the panel read it (agent's own git add, another
      // dashboard, external reset), refuse instead of committing a different set than promised.
      if (action.all !== true && action.expectStaged !== undefined) {
        const stagedNow = (await stagedPaths(cwd)).length > 0;
        if (stagedNow !== action.expectStaged) {
          throw new GitOpError(
            "the staged set changed since this panel was loaded — refresh and re-check what will be committed",
            "GIT_STALE",
          );
        }
      }
      return { commit: await commitAll(cwd, action.message, action.all === true) };
    }
    case "stage_hunk":
      return await stageHunk(cwd, action, ctx);
    case "stage_lines":
      return await stageLines(cwd, action, ctx);
    case "discard_file":
      return await discardFile(cwd, action, ctx);
    case "merge_readiness": {
      const branch = await branchPullRequest(cwd);
      if ("unavailable" in branch) return { mergeReadiness: { facts: null, unavailable: branch.unavailable } };
      const read = await readPullRequestMergeFacts(branch.url, branchGhRunner(cwd));
      return { mergeReadiness: read.ok ? { facts: read.facts } : { facts: null, unavailable: read.reason } };
    }
    case "merge_pull_request": {
      // The pull request for HEAD must still be the one the person confirmed.
      const branch = await branchPullRequest(cwd);
      if ("unavailable" in branch || branch.url !== action.pullRequestUrl) {
        throw new Error("this branch's pull request is no longer the one you confirmed — reload and try again");
      }
      const mergeResult = await mergePullRequest(action, branchGhRunner(cwd));
      clearForgeSummaryCaches();
      return { mergeResult };
    }
    case "open_pr": {
      // One-click flow: commit any uncommitted changes first, then push + open the PR.
      // Use the explicit commit message when provided, else the PR title.
      const st = await gitStatus(cwd);
      if (st.hasChanges) {
        // A one-click PUBLISH must not guess at a partial stage: committing only the staged
        // subset ships half the work; add -A bulldozes the selection. Refuse with guidance.
        const staged = await stagedPaths(cwd);
        const unstagedDirty = (await gitSoft(cwd, ["diff", "--name-only"])).split("\n").filter(Boolean);
        const untracked = await untrackedFiles(cwd);
        if (staged.length > 0 && (unstagedDirty.length > 0 || untracked.length > 0)) {
          throw new Error(
            "this worktree has a partially staged change-set — press Commit first (it commits only the staged hunks), or stage/commit everything, then open the PR",
          );
        }
        await commitAll(cwd, action.message?.trim() || action.title, staged.length === 0);
      }
      return { pr: await openPr(cwd, action) };
    }
    default: {
      // A version-skewed unknown kind must fail loudly, not return ok:true with empty data —
      // while the `never` keeps compile-time exhaustiveness for known kinds.
      const _exhaustive: never = action;
      throw new Error(`unsupported git action: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/* ------------------------------- helpers --------------------------------- */

/** True if a `git rev-parse --git-dir` result belongs to a linked worktree. */
export function isLinkedWorktreeGitDir(gitDir: string): boolean {
  return /[\\/]worktrees[\\/]/.test(gitDir);
}

/**
 * Throw a clear error unless `cwd` is the session's git worktree. Session worktrees
 * are always *linked* worktrees (`.git/worktrees/<id>`). A fully-removed worktree makes
 * `rev-parse` fail; a partially-removed one (its `.git` link gone, dir left behind)
 * would otherwise resolve up to the parent repo and report the wrong tree as clean —
 * so we also require the resolved git dir to be a linked worktree, not the main repo.
 */
async function assertWorktree(cwd: string): Promise<void> {
  let gitDir: string;
  try {
    if ((await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") throw new Error("not a work tree");
    gitDir = (await git(cwd, ["rev-parse", "--git-dir"])).trim();
  } catch {
    throw new Error("worktree is missing or no longer a git repository — the session's worktree may have been removed");
  }
  if (!isLinkedWorktreeGitDir(gitDir)) {
    throw new Error("the session's worktree is gone — it resolved to a different repository (the worktree was likely removed)");
  }
}

async function assertGitRepository(cwd: string): Promise<void> {
  try {
    const bare = (await git(cwd, ["rev-parse", "--is-bare-repository"])).trim() === "true";
    const authoritativeRoot = bare
      ? (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim()
      : (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    if (!authoritativeRoot || cleanGitPath(authoritativeRoot) !== cleanGitPath(cwd)) {
      throw new Error("repository root does not match");
    }
  } catch {
    throw new GitOpError(
      "the session repository is missing, moved, or no longer the authoritative repository root",
      "GIT_NO_REPOSITORY",
    );
  }
}

async function tryGhPr(
  cwd: string,
  title: string,
  body: string,
  branch: string,
  remote: ForgeRemote | null = null,
  runCommand: typeof runContextCommand = runContextCommand,
): Promise<string | null> {
  try {
    const context = executionContext.getStore() ?? { kind: "native" as const };
    const { stdout } = await runCommand(context, "gh", ["pr", "create", "--title", title, "--body", body, "--head", branch], {
      cwd,
      timeoutMs: GH_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    return pickPrUrl(stdout, remote);
  } catch (err) {
    // gh missing/unauth, or a PR already exists (gh prints the existing PR URL to
    // stderr). pickPrUrl only matches a real /pull/<n> URL, so a docs/login/error
    // URL won't be misread as a created PR.
    const e = err as { stderr?: string; stdout?: string; message?: string };
    return pickPrUrl(`${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`, remote);
  }
}

async function tryGitLabMr(
  cwd: string,
  remote: ForgeRemote,
  title: string,
  body: string,
  branch: string,
): Promise<{ url: string | null; error?: string }> {
  const targetRef = ((await defaultBaseRef(cwd)) ?? "origin/main").replace(/^origin\//, "");
  const endpoint = `projects/${encodeURIComponent(remote.project)}/merge_requests`;
  try {
    const raw = await runGlab(cwd, remote.host, gitLabMergeRequestCreateArgs(endpoint, branch, targetRef, title, body));
    return { url: parseGitLabMergeRequest(JSON.parse(raw), remote).webUrl };
  } catch (error) {
    // A retry after a timeout may encounter the MR created by the first request. Read the exact
    // branch before falling back, but never claim creation from an unrelated URL in stderr.
    try {
      const existing = (await gitlabMergeRequestForBranch(cwd, remote, branch))?.webUrl ?? null;
      if (existing) return { url: existing };
    } catch {
      // The creation error is the actionable primary failure and is sanitized below.
    }
    return {
      url: null,
      error: `Only the branch was pushed. GitLab could not create the merge request (${sanitizedForgeError(error)}). Open the prefilled GitLab page to continue.`,
    };
  }
}

/** Build string-typed `glab api` fields. `--field` performs JSON/file inference, so user text such
 * as `1234` or `@reviewers` must use `--raw-field` to reach GitLab verbatim. */
export function gitLabMergeRequestCreateArgs(
  endpoint: string,
  branch: string,
  targetRef: string,
  title: string,
  body: string,
): string[] {
  return [
    "api", "--method", "POST", endpoint,
    "--raw-field", `source_branch=${branch}`,
    "--raw-field", `target_branch=${targetRef}`,
    "--raw-field", `title=${title}`,
    "--raw-field", `description=${body}`,
  ];
}

/** The default base ref (e.g. origin/main) for ahead-counts and compare URLs. */
async function defaultBaseRef(cwd: string): Promise<string | null> {
  const head = (await gitSoft(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"])).trim();
  if (head) return head.replace(/^refs\/remotes\//, ""); // origin/main
  return null;
}

async function compareUrl(cwd: string, branch: string, knownRemote?: ForgeRemote): Promise<string> {
  const remote = (await gitSoft(cwd, ["remote", "get-url", "origin"])).trim();
  const slug = knownRemote?.provider === "github" ? knownRemote.project : githubSlug(remote);
  if (!slug) return remote || "(no GitHub remote configured)";
  const baseRef = (await defaultBaseRef(cwd)) ?? "origin/main";
  const base = baseRef.replace(/^origin\//, "");
  const webUrl = knownRemote?.provider === "github" ? knownRemote.webUrl : `https://github.com/${slug}`;
  return `${webUrl}/compare/${base}...${encodeURIComponent(branch)}?expand=1`;
}

async function gitlabCompareUrl(
  cwd: string,
  remote: ForgeRemote,
  branch: string,
  title: string,
  body: string,
): Promise<string> {
  const baseRef = (await defaultBaseRef(cwd)) ?? "origin/main";
  const url = new URL(`${remote.webUrl}/-/merge_requests/new`);
  url.searchParams.set("merge_request[source_branch]", branch);
  url.searchParams.set("merge_request[target_branch]", baseRef.replace(/^origin\//, ""));
  url.searchParams.set("merge_request[title]", title);
  if (body) url.searchParams.set("merge_request[description]", body);
  const safe = gitlabUrl(url.href, remote);
  if (!safe) throw new Error("could not construct a safe GitLab merge-request URL");
  return safe;
}
