/**
 * The reviewed snapshot of a session's pull request (#3306, #561): which pull request a session
 * may have reviewed, and a runner-owned checkout of its exact pushed head.
 *
 * Scope: normally the session's own runner-owned native worktree and its open pull request.
 * Explicit contributor mode instead binds an open PR targeting the registered base repository,
 * including forks, through that base forge's PR ref. Both require the exact pushed head.
 * The repository is read from the runner-recorded project checkout, never through the worktree's
 * own `.git` pointer, which the session can rewrite.
 *
 * Integrity: the snapshot comes from a runner-owned mirror filled over the pack protocol, which
 * names every object by the hash it computes, so a session that rewrites its own object store
 * cannot change what is reviewed. Every fetch URL is built by the runner from the verified
 * repository name; no remote string from session-writable configuration reaches git. Nothing is
 * written to the session's worktree or its git metadata, and the session may keep working.
 */
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readWorktreeList, WORKTREE_LIST_ENV } from "./worktree-list.js";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AMBIGUOUS_REVIEW_WORKTREE, campaignRepositoryLocation, missingReviewWorktreeReason, REVIEW_REPOSITORY_MISMATCH,
  REVIEW_SNAPSHOT_REFUSAL, retryableReviewSnapshotFailure, type ReviewSnapshotFailure,
} from "@wollipog/protocol";
import { githubSlug, parseForgeRemote } from "./git-ops.js";
import type { ReviewTools } from "./review-trust.js";
import type { SessionMeta } from "./session-store.js";
import { parseWorktreePorcelain, sameWorktreePath } from "./worktree.js";

/** A GitHub `owner/name`. */
export const GITHUB_REPOSITORY = /^[A-Za-z0-9-]{1,39}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/u;

/** The forge repository a review request names: a GitHub `owner/name`, or (v244, #3539) a GitLab
 * project named by its host and full namespace, `<host>/group[/subgroup…]/project`. */
export type ReviewRepository =
  | { forge: "github"; repository: string }
  | { forge: "gitlab"; host: string; project: string };

export function reviewRepository(repository: unknown): ReviewRepository | null {
  if (typeof repository !== "string") return null;
  if (GITHUB_REPOSITORY.test(repository)) return { forge: "github", repository };
  const location = campaignRepositoryLocation(repository);
  return location?.forge === "gitlab" ? { forge: "gitlab", host: location.host, project: location.project } : null;
}
export const SESSION_IDENTITY = /^[A-Za-z0-9_-]{1,128}$/u;
export const PUSHED_HEAD = /^[0-9a-f]{40}$/u;

/** Flags for every git command the runner runs against a session's repository. The session can
 * write its worktree's git config, and these commands run outside its sandbox. */
export const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"] as const;
/** Transports a mirror fetch may use, and full object checks on everything it receives. SSH is
 * allowed only with a verified `ssh`, which every fetch then runs by its absolute path. */
function fetchGit(ssh: boolean): string[] {
  return [
    "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", "-c", "protocol.https.allow=always",
    "-c", `protocol.ssh.allow=${ssh ? "always" : "never"}`, "-c", "transfer.fsckObjects=true",
  ];
}
/** Names the bridge's controller process (and the reviewer it starts) so a restarted runner can
 * find a controller it spawned but never recorded. Never passed on to helpers. */
export const SESSION_REVIEW_JOB_VARIABLE = "WOLLIPOG_SESSION_REVIEW_JOB";
const MIRROR_FETCH_TIMEOUT_MS = 600_000;
const CHECKOUT_TIMEOUT_MS = 120_000;

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A case-insensitive directory name for a validated repository. A GitHub `owner/name` keeps its
 * readable form (`_` cannot occur in an owner); a GitLab project, whose path can nest, is hashed,
 * and its key has no `__`, so the two never collide. */
export function repositoryKey(repository: string): string {
  if (GITHUB_REPOSITORY.test(repository)) return repository.toLowerCase().replace("/", "__");
  return `gitlab-${sha256(repository.toLowerCase()).slice(0, 32)}`;
}

export const shellQuote = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`;

/** The runner's environment without anything that can make git or ssh run another program or
 * read another repository; the callers set PATH and the SSH command themselves. */
export function helperEnvironmentBase(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("GIT_") || name.endsWith("ASKPASS") || name === SESSION_REVIEW_JOB_VARIABLE) continue;
    env[name] = value;
  }
  return env;
}

/** A review the runner refuses; the message is one of the fixed reasons the protocol allows. */
export class ReviewScopeRefusal extends Error {}
export const refuseReview = (reason: string): never => { throw new ReviewScopeRefusal(reason); };

export class ReviewSnapshotPreparationError extends ReviewScopeRefusal {
  readonly failure: ReviewSnapshotFailure;

  constructor(stage: ReviewSnapshotFailure["stage"], cause: ReviewSnapshotFailure["cause"] = "unexpected") {
    super(REVIEW_SNAPSHOT_REFUSAL);
    this.failure = { stage, cause, retryable: retryableReviewSnapshotFailure(cause), correlationId: randomUUID() };
  }
}

/** Classify only failures of a forge operation. Raw Git/SSH/CLI output can contain credentials,
 * URLs or paths, so it is used only to select a fixed cause. */
function forgeSnapshotFailure(stage: "forge_read" | "mirror_fetch", error: unknown): ReviewSnapshotPreparationError {
  const failure = error as { stderr?: unknown; message?: unknown; code?: unknown; killed?: boolean } | null;
  const detail = typeof failure?.stderr === "string" ? failure.stderr : typeof failure?.message === "string" ? failure.message : "";
  if (failure?.code === "ETIMEDOUT" || failure?.killed ||
      /(?:connection|operation|i\/o) timed out|connection timeout|context deadline exceeded/iu.test(detail)) {
    return new ReviewSnapshotPreparationError(stage, "timeout");
  }
  if (failure?.code === "ECONNREFUSED" || /connection refused/iu.test(detail)) {
    return new ReviewSnapshotPreparationError(stage, "connection_refused");
  }
  if (failure?.code === "EAI_AGAIN" || failure?.code === "ENOTFOUND" ||
      /could not resolve (?:host|hostname|proxy)|temporary failure in name resolution|no such host/iu.test(detail)) {
    return new ReviewSnapshotPreparationError(stage, "dns");
  }
  // Transport setup (for example a proxy CONNECT) can report a status before the failed request.
  let status: string | undefined;
  for (const match of detail.matchAll(/\b(?:HTTP(?:\/\d+(?:\.\d+)?)? |requested URL returned error: )(\d{3})\b/giu)) {
    status = match[1];
  }
  if (status === "401") return new ReviewSnapshotPreparationError(stage, "http_401");
  if (status === "403") return new ReviewSnapshotPreparationError(stage, "http_403");
  if (status?.startsWith("5")) return new ReviewSnapshotPreparationError(stage, "http_5xx");
  if (/couldn't connect to server|failed to connect to [^\r\n]+ port \d+/iu.test(detail)) {
    return new ReviewSnapshotPreparationError(stage, "connection_failed");
  }
  return new ReviewSnapshotPreparationError(stage);
}

export interface PullRequestFacts {
  state: string;
  baseRepository: string;
  headRepository: string;
  headRef: string;
  headSha: string;
  baseSha: string;
}

export type ReviewExec = (
  command: string, args: string[], options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<string>;

export interface ReviewScopeRequest {
  mode?: "contributor";
  repository: string;
  number: number;
  headSha: string;
}

/** What `bindPullRequestScope` proved about a request. */
export interface BoundPullRequestScope {
  /** Forge-owned ref in the verified base repository, never a fork URL. */
  contributorRef?: string;
  /** The runner-recorded project checkout, resolved. */
  repoPath: string;
  /** Its own `.git` directory, read over the pack protocol. */
  commonDir: string;
  /** The session worktree's branch, which is the pull request's head branch. */
  branch: string;
  pullRequest: PullRequestFacts;
  /** Built from the verified repository name; the origin's spelling only chooses SSH or HTTPS. */
  forgeUrl: string;
}

/**
 * Prove the own-worktree scope, or the explicitly admitted contributor scope, at the forge's
 * pushed head. Throws `ReviewScopeRefusal` otherwise.
 */
export async function bindPullRequestScope(input: {
  meta: SessionMeta | null | undefined;
  request: ReviewScopeRequest;
  tools: ReviewTools;
  env: NodeJS.ProcessEnv;
  exec: ReviewExec;
  pullRequest: (gh: string, repository: string, number: number, env?: NodeJS.ProcessEnv) => Promise<PullRequestFacts>;
  /** A GitLab merge request's facts, read with the verified `glab` (v244, #3539). Without it, only
   * GitHub pull requests can be bound. */
  mergeRequest?: (glab: string, host: string, project: string, iid: number, env?: NodeJS.ProcessEnv) => Promise<PullRequestFacts>;
  /** Whether the user's global glab configuration names `host` (a local, unauthenticated read).
   * gitlab.com needs no proof; without this check no other host is ever asked. */
  gitlabHostConfigured?: (glab: string, host: string, env?: NodeJS.ProcessEnv) => Promise<boolean>;
  /** Further refusals that apply once the worktree is proven to be the session's own. */
  beforeRepository?: () => void;
}): Promise<BoundPullRequestScope> {
  const { meta, request, tools, env, exec } = input;
  const named = reviewRepository(request.repository);
  if (!named || (named.forge === "gitlab" && !input.mergeRequest) ||
      !Number.isSafeInteger(request.number) || request.number <= 0) {
    refuseReview("the pull request is not this session's open, same-repository pull request");
  }
  if (!meta || meta.context?.kind !== "native" ||
      (meta.executionTarget?.adapter && meta.executionTarget.adapter !== "host")) {
    refuseReview("the review must cover the session's own native managed worktree");
  }
  if (request.mode !== "contributor" && !meta!.worktrees?.length) {
    if (!meta!.worktreePath) refuseReview("the review must cover the session's own native managed worktree");
    refuseReview("resume this session once so the runner can verify its automatic worktree before requesting a review");
  }
  input.beforeRepository?.();
  const repoPath = realpathSync(meta!.repoPath);
  const origin = (await exec(tools.git, [...SAFE_GIT, "-C", repoPath, "remote", "get-url", "origin"], { env })).trim();
  const repository = request.repository;
  const remote = parseForgeRemote(origin);
  const sameRepository = named!.forge === "github"
    ? githubSlug(origin)?.toLowerCase() === repository.toLowerCase()
    // GitLab: the origin names exactly this host and project; glab proves both.
    : remote?.host.toLowerCase() === named!.host.toLowerCase() &&
      remote.project.toLowerCase() === named!.project.toLowerCase();
  if (!sameRepository) {
    refuseReview(remote ? REVIEW_REPOSITORY_MISMATCH : "the pull request is not this session's open, same-repository pull request");
  }
  if (named!.forge === "github" && !tools.gh) refuseReview("the runner is missing a trusted gh for GitHub reviews");
  if (named!.forge === "gitlab" && !tools.glab) refuseReview("the runner is missing a trusted glab for GitLab reviews");
  // The origin is session-writable. Never send glab credentials to a self-managed host the
  // user's own global configuration does not name.
  if (named!.forge === "gitlab" && named!.host.toLowerCase() !== "gitlab.com" &&
      !(input.gitlabHostConfigured && await input.gitlabHostConfigured(tools.glab!, named!.host, env).catch(() => false))) {
    refuseReview("the runner's glab is not configured for this GitLab host");
  }
  const pr = await (named!.forge === "github"
    ? input.pullRequest(tools.gh!, repository, request.number, env)
    : input.mergeRequest!(tools.glab!, named!.host, named!.project, request.number, env))
    .catch((error: unknown) => { throw forgeSnapshotFailure("forge_read", error); });
  if (pr.state !== "open") refuseReview("the pull request is not open");
  if (pr.baseRepository.toLowerCase() !== repository.toLowerCase()) {
    refuseReview("the pull request is not this session's open, same-repository pull request");
  }
  if (request.mode !== "contributor" && pr.headRepository.toLowerCase() !== repository.toLowerCase()) {
    refuseReview(pr.headRepository ? "the pull request's head branch belongs to a different repository" :
      "the pull request is not this session's open, same-repository pull request");
  }
  if (request.mode === "contributor") {
    if (!reviewRepository(pr.headRepository)) throw new ReviewSnapshotPreparationError("scope_binding", "invalid_repository");
    if (!PUSHED_HEAD.test(request.headSha) || pr.headSha !== request.headSha) {
      refuseReview("the requested head is not the pull request's pushed head");
    }
    if (!PUSHED_HEAD.test(pr.baseSha)) throw new ReviewSnapshotPreparationError("base_resolution", "missing_base");
    const commonDir = join(repoPath, ".git");
    if (!lstatSync(commonDir, { throwIfNoEntry: false })?.isDirectory() || existsSync(join(commonDir, "commondir"))) {
      throw new ReviewSnapshotPreparationError("scope_binding", "invalid_repository");
    }
    const host = named!.forge === "github" ? "github.com" : named!.host;
    const path = named!.forge === "github" ? pr.baseRepository : named!.project;
    const forgeUrl = /^https:\/\//iu.test(origin) || !tools.ssh ? `https://${host}/${path}.git` : `git@${host}:${path}.git`;
    const contributorRef = named!.forge === "github" ? `refs/pull/${request.number}/head` : `refs/merge-requests/${request.number}/head`;
    return { repoPath, commonDir, branch: "", pullRequest: pr, forgeUrl, contributorRef };
  }
  const matches = meta!.worktrees!.filter((candidate) => candidate.branch === pr.headRef);
  if (matches.length === 0) refuseReview(missingReviewWorktreeReason(pr.headRef));
  if (matches.length > 1) refuseReview(AMBIGUOUS_REVIEW_WORKTREE);
  const worktree = matches[0]!;
  // A worktree a Location switch reused in place (#4138) is the session's own through the same
  // verified-Location identity as a created one; it is proven registered again below.
  const reused = worktree.source === "attached" && worktree.reusedInPlace === true;
  if (worktree.source !== "created" && worktree.source !== "legacy" && !reused) {
    refuseReview("the review must cover the session's own native managed worktree");
  }
  const automatic = worktree!.source === "legacy";
  if (automatic) {
    const proof = meta!.launchWorktreeProof;
    if (!proof || proof.sessionId !== meta!.sessionId || proof.repoPath !== meta!.repoPath ||
        proof.path !== worktree!.path || proof.branch !== worktree!.branch ||
        proof.branch !== `agent/${meta!.sessionId}` ||
        (worktree.path === meta!.worktreePath && meta!.worktreeBranch !== undefined && meta!.worktreeBranch !== proof.branch)) {
      refuseReview("resume this session once so the runner can verify its automatic worktree before requesting a review");
    }
  }
  if (!PUSHED_HEAD.test(request.headSha) || pr.headSha !== request.headSha) {
    refuseReview("the requested head is not the pull request's pushed head");
  }
  // GitLab reports no base until it has computed the merge request's diff for this head.
  if (!PUSHED_HEAD.test(pr.baseSha)) throw new ReviewSnapshotPreparationError("base_resolution", "missing_base");
  // The checkout's own `.git` directory, never a gitdir file or link that could name another
  // repository; and no `commondir` indirection inside it.
  const commonDir = join(repoPath, ".git");
  if (!lstatSync(commonDir, { throwIfNoEntry: false })?.isDirectory() || existsSync(join(commonDir, "commondir"))) {
    throw new ReviewSnapshotPreparationError("scope_binding", "invalid_repository");
  }
  if (automatic || reused || worktree.path !== meta!.worktreePath || meta!.worktreePending) {
    // Read the primary checkout's registration/HEAD records. The worktree's own pointer is only
    // compared with that trusted repository, never used to choose the snapshot's source.
    // A durable launch proof cannot authorize a removed/replaced tree or a later branch switch, and
    // neither can a selection that a restart is still reattaching.
    let registered = false;
    try {
      const listed = await readWorktreeList(repoPath, () => exec(tools.git, [...SAFE_GIT, "--git-dir", commonDir,
        "worktree", "list", "--porcelain", "-z"], { env: { ...env, ...WORKTREE_LIST_ENV } }));
      registered = parseWorktreePorcelain(listed).some((entry) => !entry.primary &&
        sameWorktreePath(meta!.context, entry.path, worktree!.path) && entry.branch === worktree!.branch && !!entry.head);
      if (registered) {
        const actual = (await exec(tools.git, [...SAFE_GIT, "-C", worktree!.path,
          "rev-parse", "--path-format=absolute", "--git-common-dir", "--symbolic-full-name", "HEAD"], { env })).trim().split("\n");
        registered = actual.length === 2 && sameWorktreePath(meta!.context, actual[0]!, commonDir) &&
          actual[1] === `refs/heads/${worktree!.branch}`;
      }
    } catch { /* an unreadable registration fails closed */ }
    // One fixed refusal for both: the protocol's review refusals are a closed list.
    if (!registered) refuseReview("the automatic worktree is no longer registered on this session's expected branch; restore it before requesting a review");
  }
  // Only a fallback: the head and, for GitLab, the merge base normally come from the session's own
  // branch. An SSH origin on a custom port is not reproduced; that fetch fails rather than guessing.
  const host = named!.forge === "github" ? "github.com" : named!.host;
  const path = named!.forge === "github" ? pr.baseRepository : named!.project;
  const forgeUrl = /^https:\/\//iu.test(origin) || !tools.ssh ? `https://${host}/${path}.git` : `git@${host}:${path}.git`;
  return { repoPath, commonDir, branch: worktree!.branch, pullRequest: pr, forgeUrl };
}

/**
 * Runner-owned mirrors of reviewed repositories and private checkouts of them. One instance per
 * runner: every fetch into a mirror is serialized through it.
 */
export class ReviewSnapshotter {
  /** One mirror fetch at a time per repository. */
  private readonly mirrorQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    private readonly exec: ReviewExec,
    private readonly log: (message: string) => void,
  ) {}

  /**
   * The environment for every git, gh and glab command the runner runs for a review. PATH holds only a
   * runner-private directory of links to the verified git, gh, glab and ssh, then the system
   * directories, so no program that git or a credential helper looks up by name (`ssh` for an SSH
   * fetch above all) can come from a directory a session can write; SSH runs by its verified path.
   * HOME stays, so the user's own git, gh and glab configuration and credentials keep working.
   */
  helperEnvironment(tools: ReviewTools): NodeJS.ProcessEnv {
    const links: Record<string, string> = {
      git: tools.git, ...(tools.gh ? { gh: tools.gh } : {}), ...(tools.glab ? { glab: tools.glab } : {}),
      ...(tools.ssh ? { ssh: tools.ssh } : {}),
    };
    const bin = join(this.root, "tools", sha256(JSON.stringify(links)).slice(0, 24));
    if (!existsSync(bin)) {
      // Built aside and renamed into place, so a directory that exists is always complete.
      const staging = `${bin}.${process.pid}.${randomBytes(6).toString("hex")}`;
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      for (const [name, target] of Object.entries(links)) symlinkSync(target, join(staging, name));
      try { renameSync(staging, bin); } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        if (!existsSync(bin)) throw error;
      }
    }
    return {
      ...helperEnvironmentBase(),
      PATH: `${bin}:/usr/bin:/bin`,
      GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", NO_PROMPT: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
      // Overrides any `core.sshCommand`; without a verified ssh no fetch is allowed SSH at all.
      GIT_SSH_COMMAND: tools.ssh ? shellQuote(tools.ssh) : "/bin/false",
    };
  }

  /** The bare mirror of `repository` (case-insensitive). */
  mirrorPath(repository: string): string {
    return join(this.root, "mirrors", `${repositoryKey(repository)}.git`);
  }

  /**
   * Bring `commits` into the runner-owned mirror. The session's object store is read over the pack
   * protocol, which hashes everything it receives, so rewritten objects there are refused rather
   * than reviewed; anything still missing comes from the forge.
   */
  async syncMirror(
    git: string, env: NodeJS.ProcessEnv, ssh: boolean, mirror: string, commonDir: string, branch: string, forgeUrl: string, commits: string[],
    contributorRef?: string,
  ): Promise<void> {
    const previous = this.mirrorQueues.get(mirror) ?? Promise.resolve();
    const run = previous.then(async () => {
      if (!existsSync(join(mirror, "HEAD"))) {
        mkdirSync(dirname(mirror), { recursive: true, mode: 0o700 });
        await this.exec(git, [...SAFE_GIT, "init", "--quiet", "--bare", "--end-of-options", mirror], { env });
      }
      const has = (sha: string) => this.exec(git, [...SAFE_GIT, "--git-dir", mirror, "cat-file", "-e", `${sha}^{commit}`], { env })
        .then(() => true, () => false);
      const missing = async () => (await Promise.all(commits.map(async (sha) => (await has(sha)) ? null : sha)))
        .filter((sha): sha is string => sha !== null);
      const forgeFetch = (refs: string[]) => this.exec(git, [
        ...SAFE_GIT, ...fetchGit(ssh), "--git-dir", mirror, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head",
        "--end-of-options", forgeUrl, ...refs,
      ], { timeoutMs: MIRROR_FETCH_TIMEOUT_MS, env })
        .catch((error: unknown) => { throw forgeSnapshotFailure("mirror_fetch", error); });
      if (contributorRef) {
        // Always refresh the forge-owned PR ref, even when the object already exists in our mirror.
        await forgeFetch([`+${contributorRef}:refs/review/contributor`]);
        const fetched = (await this.exec(git, [...SAFE_GIT, "--git-dir", mirror, "rev-parse", "refs/review/contributor"], { env })).trim();
        if (fetched !== commits[1]) refuseReview("the requested head is not the pull request's pushed head");
      } else if ((await missing()).length) {
        await this.exec(git, [
          ...SAFE_GIT, ...fetchGit(ssh), "--git-dir", mirror, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head",
          // Only the session's own branch: nothing else in the checkout reaches the reviewer.
          "--end-of-options", `file://${commonDir}`, `+refs/heads/${branch}:refs/session/heads/${branch}`,
        ], { timeoutMs: MIRROR_FETCH_TIMEOUT_MS, env }).catch(() => this.log("review mirror could not read the project repository"));
      }
      const still = await missing();
      if (still.length) {
        await forgeFetch(still);
      }
    });
    const settledRun = run.then(() => {}, () => {});
    this.mirrorQueues.set(mirror, settledRun);
    try {
      await run;
    } finally {
      if (this.mirrorQueues.get(mirror) === settledRun) this.mirrorQueues.delete(mirror);
    }
  }

  /** Fill the mirror for `scope` with its base and `headSha`, and return the mirror's path. */
  async syncScope(tools: ReviewTools, env: NodeJS.ProcessEnv, repository: string, scope: BoundPullRequestScope, headSha: string): Promise<string> {
    const mirror = this.mirrorPath(repository);
    await this.syncMirror(tools.git, env, Boolean(tools.ssh), mirror, scope.commonDir, scope.branch, scope.forgeUrl,
      [scope.pullRequest.baseSha, headSha], scope.contributorRef);
    return mirror;
  }

  /** A private checkout of the mirror at exactly `headSha`, detached. Without `symlinks`, every
   * symbolic link is checked out as a plain file holding its target, so a reviewer limited to the
   * checkout cannot be pointed outside it. */
  async checkout(
    git: string, env: NodeJS.ProcessEnv, mirror: string, destination: string, headSha: string,
    options: { symlinks?: boolean } = {},
  ): Promise<void> {
    const links = options.symlinks === false ? ["-c", "core.symlinks=false"] : [];
    await this.exec(git, [...SAFE_GIT, ...links, "clone", "--quiet", "--shared", "--no-checkout", "--end-of-options", mirror, destination], { timeoutMs: CHECKOUT_TIMEOUT_MS, env });
    await this.exec(git, [...SAFE_GIT, ...links, "-C", destination, "checkout", "--quiet", "--detach", headSha], { timeoutMs: CHECKOUT_TIMEOUT_MS, env });
  }
}
