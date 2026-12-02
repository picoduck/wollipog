import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { campaignRepositoryLocation, findClosingReferences, forgeActionBranchName,
  type CampaignForgeInput, type CampaignForgeResult } from "@wollipog/protocol";
import { prepareCampaignGit } from "./campaign-command-broker.js";
import { observeForgeStatus, type GhRunner } from "./campaign-forge-status.js";
import { resolveTrustedExecutable } from "./codex-sandbox-probe-command.js";
import { parseForgeRemote } from "./git-ops.js";
import type { BwrapSpawnIsolation } from "./spawn.js";

const GIT = "/usr/bin/git";
const SHA = /^[0-9a-f]{40}$/u;
const MAX_PACK_BYTES = 32 * 1024 * 1024;
const GIT_ENV = {
  PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C",
};
const FORGE_CONFIG = [
  "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
  "-c", "http.followRedirects=false", "-c", "http.sslVerify=true",
  "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "gc.auto=0",
];

interface ForgeWorktree {
  repository: string;
  branch: string;
  baseCommit: string;
  isolation: BwrapSpawnIsolation;
  current(): boolean;
}

class ForgeRefusal extends Error {}
class MissingPackObject extends Error {}

function requireProof(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new ForgeRefusal(reason);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function executeCampaignForgeGit(file: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal, stdin?: Buffer | string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd: "/", env, encoding: "buffer", signal,
      maxBuffer: MAX_PACK_BYTES, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      if (error && args.includes("index-pack") && !signal.aborted &&
          /^fatal: did not receive expected object [0-9a-f]{40}\r?$/mu.test(stderr.toString("utf8"))) {
        reject(new MissingPackObject());
      } else if (error) reject(new Error("Git could not complete the bounded transfer."));
      else resolve(stdout);
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(stdin);
  });
}

type Git = (args: readonly string[], stdin?: Buffer | string) => Promise<Buffer>;

async function commitAt(git: Git, ref: string): Promise<string> {
  const sha = (await git(["rev-parse", "--verify", ref + "^{commit}"])).toString().trim();
  requireProof(SHA.test(sha), "Git did not resolve a commit at the pinned ref.");
  return sha;
}

function packObjects(git: Git, base: string, commits: string[]): Promise<Buffer> {
  return git(["pack-objects", "--stdout", "--revs"], [...commits, "^" + base, ""].join("\n"));
}

function ownedPullRequest(value: unknown, repository: string, branch: string, baseBranch: string) {
  const pr = record(value);
  const head = record(pr?.head);
  const base = record(pr?.base);
  const number = pr?.number;
  const url = `https://github.com/${repository}/pull/${number}`;
  const inRepository = (ref: Record<string, unknown> | undefined) => {
    const fullName = record(ref?.repo)?.full_name;
    return typeof fullName === "string" && fullName.toLowerCase() === repository;
  };
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || pr?.state !== "open" ||
      typeof pr.html_url !== "string" || pr.html_url.toLowerCase() !== url || !inRepository(head) || !inRepository(base) ||
      head?.ref !== branch || base?.ref !== baseBranch || typeof head.sha !== "string" || !SHA.test(head.sha)) return null;
  return { number, url, headSha: head.sha, branch, base: baseBranch };
}

/** Transfer only bounded, validated Git packs between the offline worktree and an empty,
 * runner-owned bare repository. Authenticated Git cannot read workspace config or paths. */
export async function runCampaignForge(
  input: CampaignForgeInput, target: ForgeWorktree, gh: GhRunner, cancellation: AbortSignal,
  gitProcess = executeCampaignForgeGit,
): Promise<CampaignForgeResult> {
  const { isolation, branch, baseCommit } = target;
  const repository = target.repository.toLowerCase();
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(115_000)]);
  const ensureCurrent = () => requireProof(!signal.aborted && target.current(), "The session no longer has the selected worktree and an active turn.");
  let scratch: string | undefined;
  let writeAttempted = false;
  const beginForgeOperation = (writes: boolean) => {
    ensureCurrent();
    if (writes) writeAttempted = true;
  };
  try {
    requireProof(campaignRepositoryLocation(repository)?.forge === "github", "This broker requires a verified github.com Location.");
    requireProof(isolation.network === "inherit", "The runner's network policy denies campaign forge operations.");
    requireProof(forgeActionBranchName(branch) && SHA.test(baseCommit), "The runner could not prove the selected branch and its recorded base.");
    requireProof(resolveTrustedExecutable(GIT), "A trusted system Git executable is required.");
    ensureCurrent();

    const local: Git = (args, stdin) => {
      ensureCurrent();
      const plan = prepareCampaignGit(isolation, ["--no-replace-objects", ...args]);
      return gitProcess(plan.executable, plan.args, {}, signal, stdin);
    };
    const headRef = `refs/heads/${branch}`;
    requireProof((await local(["symbolic-ref", "--quiet", "HEAD"])).toString().trim() === headRef,
      "The selected worktree is not on its registered branch.");
    const objectRoot = isolation.protectedWorktree?.gitWritableRoots[1];
    requireProof(objectRoot, "The runner could not prove the selected worktree's repository.");
    // Read the protected primary configuration as data. Neither includes nor rewrites are used,
    // and the origin string does not become a URL or Git argument.
    const origins = (await gitProcess(GIT, [
      "config", "--file", join(dirname(objectRoot), "config"), "--no-includes", "--get-all", "remote.origin.url",
    ], GIT_ENV, signal)).toString().trim().split("\n");
    const origin = origins.length === 1 ? parseForgeRemote(origins[0]!) : null;
    requireProof(origin?.provider === "github" && origin.host === "github.com" &&
      origin.project.toLowerCase() === repository, "The managed worktree's origin does not match its campaign repository.");

    const endpoint = `repos/${repository}`;
    const forge: GhRunner = (args, _signal, stdin) => {
      ensureCurrent();
      return gh(args, signal, stdin);
    };
    const api = async (method: "GET" | "POST", path: string, data?: object): Promise<unknown> => {
      const args = ["api", "--hostname", "github.com", "--method", method, path, ...(data ? ["--input", "-"] : [])];
      const body = data ? JSON.stringify(data) : undefined;
      beginForgeOperation(method === "POST");
      const response = await gh(args, signal, body);
      requireProof(response.code === null && !response.timedOut, "GitHub could not verify or complete the pinned operation.");
      return JSON.parse(response.stdout);
    };
    const repo = record(await api("GET", endpoint));
    const defaultBranch = repo?.default_branch;
    requireProof(typeof repo?.full_name === "string" && repo.full_name.toLowerCase() === repository &&
      forgeActionBranchName(defaultBranch) && defaultBranch !== branch, "GitHub could not prove a separate default branch for this repository.");

    if (input.operation !== "fetch" && input.operation !== "push") {
      if (input.operation === "open_pull_request") {
        requireProof(findClosingReferences(input.title, repository).length === 0 &&
          findClosingReferences(input.body, repository).length === 0,
        "Use a non-closing issue reference, such as Refs #123, in the pull request.");
      }
      const owner = repository.split("/")[0]!;
      const listed = await api("GET", `${endpoint}/pulls?state=open&per_page=2&head=${encodeURIComponent(owner + ":" + branch)}`);
      requireProof(Array.isArray(listed) && listed.length <= 1, "GitHub did not identify a unique branch-owned pull request.");
      let pr = listed.length === 1 ? ownedPullRequest(listed[0], repository, branch, defaultBranch) : null;
      if (listed.length === 1) requireProof(pr, "The open pull request does not match the campaign repository and default branch.");
      if (!pr && input.operation === "open_pull_request") {
        const sha = await commitAt(local, headRef);
        const remoteRef = record(await api("GET", `${endpoint}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`));
        requireProof(remoteRef?.ref === headRef && record(remoteRef?.object)?.sha === sha, "Push the selected branch before opening a pull request.");
        pr = ownedPullRequest(await api("POST", `${endpoint}/pulls`, {
          title: input.title, body: input.body, head: branch, base: defaultBranch,
        }), repository, branch, defaultBranch);
        requireProof(pr?.headSha === sha, "The new pull request did not report the expected head.");
      }
      requireProof(pr, "There is no open pull request for the selected branch.");
      if (input.operation === "check_pull_request") {
        const read = await observeForgeStatus([{ repository, number: pr.number }], forge);
        const row = read.ok ? read.results[0] : undefined;
        requireProof(row?.ok && row.observation.forge !== "gitlab" && row.observation.state === "open" &&
          row.observation.headBranch?.name === branch && row.observation.headBranch.tipSha === pr.headSha &&
          row.observation.headSha === pr.headSha && row.observation.baseRef === defaultBranch && row.observation.crossRepository === false,
        "GitHub could not verify checks for the same branch and pull request head.");
        return { outcome: "forge_completed", operation: input.operation, pullRequest: pr, checks: row.observation.requiredChecks };
      }
      return { outcome: "forge_completed", operation: input.operation, pullRequest: pr };
    }

    // Managed Linux providers and the local broker both mount a private /tmp.
    const folder = await mkdtemp("/tmp/wollipog-campaign-forge-");
    scratch = folder;
    const stagingEnv = { ...GIT_ENV, HOME: folder, XDG_CONFIG_HOME: folder };
    const gitDir = ["--git-dir", folder, ...FORGE_CONFIG];
    const staging: Git = (args, stdin) => gitProcess(GIT, [...gitDir, ...args], stagingEnv, signal, stdin);
    await gitProcess(GIT, ["init", "--bare", "--template=", "--object-format=sha1", folder], stagingEnv, signal);
    const auth = await forge(["auth", "token", "--hostname", "github.com"]);
    const token = auth.stdout.trim();
    requireProof(auth.code === null && !auth.timedOut && /^[\x21-\x7e]{1,4096}$/u.test(token), "The runner has no usable GitHub login.");
    const remote = `https://github.com/${repository}.git`;
    const networkEnv = { ...stagingEnv, GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`,
      GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from(`x-access-token:${token}`).toString("base64") };
    const network = (args: string[], writes = false) => {
      beginForgeOperation(writes);
      return gitProcess(GIT, [...gitDir, ...args], networkEnv, signal);
    };
    const defaultRef = `refs/heads/${defaultBranch}`;
    const advertised = (await network(["ls-remote", "--refs", remote, defaultRef, headRef])).toString().trim();
    const refs = new Map<string, string>();
    for (const line of advertised.split("\n")) {
      const [sha, ref, extra] = line.split("\t");
      requireProof(sha && SHA.test(sha) && (ref === defaultRef || ref === headRef) && extra === undefined &&
        !refs.has(ref), "GitHub advertised unexpected refs.");
      refs.set(ref, sha);
    }
    requireProof(refs.has(defaultRef), "GitHub's default branch could not be verified.");
    const fetch = ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance"];
    // A shallow snapshot of the worktree's recorded base gives Git a common commit to
    // negotiate from. Later fetches keep that boundary and transfer the changes since it.
    const baseRef = "refs/wollipog/base";
    await network([...fetch, "--depth=1", remote, `${baseCommit}:${baseRef}`]);
    requireProof(await commitAt(staging, baseRef) === baseCommit, "GitHub could not verify the recorded worktree base.");
    await network([...fetch, remote, ...[...refs.keys()].map((ref) => `${ref}:${ref}`)]);
    for (const [ref, advertisedSha] of refs) {
      requireProof(await commitAt(staging, ref) === advertisedSha, "A GitHub ref moved during the read. Recheck before retrying.");
    }
    const branchHeadSha = refs.get(headRef) ?? null;
    const defaultHeadSha = refs.get(defaultRef)!;
    if (input.operation === "fetch") {
      await local(["cat-file", "-e", baseCommit + "^{commit}"]);
      await local(["index-pack", "--stdin", "--strict"], await packObjects(staging, baseCommit, [...refs.values()]));
      const updates = [...refs].map(([ref, sha]) => `update refs/remotes/origin/${ref.slice("refs/heads/".length)} ${sha}`);
      await local(["update-ref", "--stdin"], ["start", ...updates, "prepare", "commit", ""].join("\n"));
      return { outcome: "forge_completed", operation: "fetch", defaultBranch, defaultHeadSha, branch, branchHeadSha };
    }

    const sha = await commitAt(local, headRef);
    if (sha !== branchHeadSha) {
      const pack = await packObjects(local, baseCommit, [sha]);
      try {
        await staging(["index-pack", "--stdin", "--strict"], pack);
      } catch (error) {
        // The pack excludes objects reachable from the base. A side merge or a reused
        // historic blob can depend on one of those objects before the shallow boundary.
        if (!(error instanceof MissingPackObject)) throw error;
        await network([...fetch, "--unshallow", remote, `${baseCommit}:${baseRef}`]);
        await staging(["index-pack", "--stdin", "--strict"], pack);
      }
      requireProof(await commitAt(staging, sha) === sha, "The local pack did not contain the selected commit.");
      try { await staging(["merge-base", "--is-ancestor", baseCommit, sha]); }
      catch { throw new ForgeRefusal("The selected branch is no longer based on its recorded campaign commit."); }
      if (branchHeadSha) {
        try { await staging(["merge-base", "--is-ancestor", branchHeadSha, sha]); }
        catch { throw new ForgeRefusal("The remote branch is not an ancestor of this commit. The broker only pushes fast-forwards."); }
      }
      await network(["push", "--no-force", "--no-follow-tags", "--no-recurse-submodules", remote, `${sha}:${headRef}`], true);
    }
    return { outcome: "forge_completed", operation: "push", branch, headSha: sha };
  } catch (error) {
    if (writeAttempted) return { outcome: "uncertain", reason: "The forge write could not be confirmed. Check the selected branch or its open pull request before retrying." };
    return { outcome: "refused", reason: error instanceof ForgeRefusal ? error.message :
      "The runner could not complete the pinned forge operation. Check the branch, its recorded base, and the runner's GitHub access." };
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
