import assert from "node:assert/strict";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import type { RunnerToControlPlane, SessionWorktreeView } from "@wollipog/protocol";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { ADMIN_DIGEST_LISTING, digestAdminListing, captureRollbackSnapshot, clearWorktreeRollbackProof, worktreeCheckoutNeverFinished, createRecoveredBranchWorktree, releaseUnchangedBranch, requestedSlot, stampWorktreeRollbackProof, worktreeRollbackProofState, worktreeRollbackWork, attachRequestedWorktree, changeRequestProvider, createRequestedWorktree, createWorktree, discardWorktreeIfSafe, isLegacyWslSessionWorktreePath, fetchRemoteDefaultBase, isGitRepo, provenNotGitRepository, CONTAINMENT_FETCH_GIT_CONFIG, CONTAINMENT_FETCH_GIT_ENV, mergedHeadForge, mergedPullRequestContainingHead, mergedWorktreePullRequestForBranch, nativeRepositoryPathIsUnavailable, parseMergedGitLabMergeRequestForHead, parseMergedWorktreePullRequestForHead, parseWorktreePullRequestState, readRepositoryDefaultBranch, reclaimRetainedWorktreeRef, retainedWorktreeRefDiagnostics, removeWorktree, requestedWorktreeBoundary, resolveWorktreeRoot, reuseRegisteredLegacyWslWorktree, sessionWorktreeBranch, setStatfsForTests, WorktreeCleanupJournal, type RetainedWorktreeRefCandidate, type RetainedWorktreeRefRecord, type WorktreeCleanupRecord } from "./worktree.js";
import { createHash, randomUUID } from "node:crypto";
import { runContextCommand } from "./context-command.js";
import { isolateFromAmbientIgnores } from "./git-test-repo.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { SessionManager } from "./session-manager.js";
import type { RefDeletionLockJournal } from "./worktree-ref-deletion.js";
import { WorktreePortAllocator } from "./worktree-port-allocator.js";
import { WorktreeSetupTrustStore } from "./worktree-setup.js";
import { anchorTurnRef, captureWorktreeTree, setGitRunnerForTests, type GitRunOpts } from "./git-ops.js";
import { sessionBranchState } from "../../web/src/worktree-identity.js";
import { worktreeHoldsUnsharedWork } from "./worktree.js";

/** The branch a session card names, read as InboxRow and SessionPreviewBar read it: through
 * `sessionBranchState`. A session without a named branch reports its state's kind instead. */
function cardBranch(session: Parameters<typeof sessionBranchState>[0]): string {
  const state = sessionBranchState(session);
  return state.kind === "branch" ? state.worktree.branch : state.kind;
}

function haveGit(): boolean {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}

async function waitForCondition(predicate: () => boolean, message: string, attempts = 500): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

/** Exercise the existing periodic recovery trigger, after the initial admitted attempts settle.
 * Ref absence and lease/directory removal can all precede checkout lock release. */
async function replayRetainedRefs(manager: SessionManager): Promise<void> {
  const replay = manager as unknown as {
    retainedRefReclaimLanes: Map<string, Promise<void>>;
    replayRetainedRefReclaims: () => Promise<void>;
  };
  // scheduleRetainedRefReclaims admits the initial attempts with setImmediate. Join that
  // admission turn before taking the snapshot, then join completion before driving a replay.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.all([...replay.retainedRefReclaimLanes.values()]);
  await replay.replayRetainedRefReclaims();
}

function initRepoWithOrigin(root: string): { repo: string; remote: string } {
  const repo = join(root, "repo");
  const remote = join(root, "origin.git");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", repo]);
  isolateFromAmbientIgnores(repo);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
  execFileSync("git", ["-C", repo, "branch", "-M", "main"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", remote]);
  execFileSync("git", ["-C", repo, "push", "-u", "origin", "main"]);
  return { repo, remote };
}

function proofGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function checkWithRewrittenHistory(
  repo: string, base: string, tip: string, check: () => Promise<void>, alsoGraftFile = false,
): Promise<void> {
  const parent = proofGit(repo, "rev-parse", `${base}^`);
  assert.equal(proofGit(repo, "rev-list", "--count", `${base}..${tip}`), "1");
  await check();
  proofGit(repo, "replace", "--graft", base, parent, tip);
  try {
    assert.equal(proofGit(repo, "rev-list", "--count", `${base}..${tip}`), "0");
    await check();
  } finally {
    proofGit(repo, "replace", "-d", base);
  }
  if (alsoGraftFile) {
    const graftFile = join(proofGit(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "grafts");
    writeFileSync(graftFile, `${base} ${parent} ${tip}\n`);
    try {
      assert.equal(proofGit(repo, "rev-list", "--count", `${base}..${tip}`), "0");
      await check();
    } finally {
      rmSync(graftFile);
    }
  }
}

test("GitHub lifecycle proof tolerates only owner and repository case differences (#5149)", () => {
  const url = "https://github.com/PicoDuck/Wollipog/pull/701";
  const parse = (actual: string) => parseWorktreePullRequestState(
    JSON.stringify({ url: actual, state: "MERGED", headRefOid: "a".repeat(40) }), url);
  assert.deepEqual(parse(url.toLowerCase()), { state: "merged", headOid: "a".repeat(40) });
  for (const other of [
    url.replace("PicoDuck", "other"), url.replace("Wollipog", "other"), url.replace("701", "702"),
    url.replace("pull", "PULL"), url.replace("github.com", "github.com.example"), url + "?query",
    url.replace("PicoDuck", "PicoDuc\u212a"), // Unicode Kelvin sign lowercases to ASCII k.
  ]) assert.equal(parse(other), null, other);
});

test("change-request lifecycle parsing requires an exact forge URL and terminal vocabulary", () => {
  const url = "https://github.com/picoduck/wollipog/pull/701";
  const githubHead = "A".repeat(40);
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ url, state: "OPEN", headRefOid: githubHead }), url),
    { state: "open", headOid: githubHead.toLowerCase() });
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ url, state: "MERGED", headRefOid: githubHead }), url),
    { state: "merged", headOid: githubHead.toLowerCase() });
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ url, state: "CLOSED", headRefOid: githubHead }), url),
    { state: "closed", headOid: githubHead.toLowerCase() });
  assert.equal(parseWorktreePullRequestState(JSON.stringify({ url, state: "UNKNOWN", headRefOid: githubHead }), url), null);
  assert.equal(parseWorktreePullRequestState(JSON.stringify({ url: `${url}/files`, state: "MERGED", headRefOid: githubHead }), url), null);
  assert.equal(parseWorktreePullRequestState(JSON.stringify({ url, state: "MERGED", headRefOid: githubHead }), "javascript:alert(1)"), null);
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ url, state: "MERGED" }), url),
    { state: "merged" }, "lifecycle proof remains usable without deletion proof");
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ url, state: "MERGED", headRefOid: "not-an-oid" }), url),
    { state: "merged" }, "a malformed OID is never exposed as deletion proof");
  assert.equal(parseWorktreePullRequestState("not json", url), null);

  const gitlab = "https://gitlab.example.test/team/sub/repo/-/merge_requests/19";
  const gitlabHead = "b".repeat(64);
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ web_url: gitlab, state: "opened", sha: gitlabHead }), gitlab),
    { state: "open", headOid: gitlabHead });
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ web_url: gitlab, state: "merged", sha: gitlabHead }), gitlab),
    { state: "merged", headOid: gitlabHead });
  assert.deepEqual(parseWorktreePullRequestState(JSON.stringify({ web_url: gitlab, state: "closed", sha: gitlabHead }), gitlab),
    { state: "closed", headOid: gitlabHead });
  assert.equal(parseWorktreePullRequestState(JSON.stringify({ web_url: `${gitlab}.evil.test`, state: "merged", sha: gitlabHead }), gitlab), null);
  assert.equal(parseWorktreePullRequestState(JSON.stringify({ web_url: gitlab, state: "merged", sha: gitlabHead }),
    "https://token@gitlab.example.test/team/sub/repo/-/merge_requests/19"), null);
});

test("a typed merge's forge proof picks glab for a GitLab merge request URL and gh otherwise (#3602)", () => {
  assert.equal(changeRequestProvider("https://gitlab.example.com/platform/agents/wollipog/-/merge_requests/7"), "gitlab");
  assert.equal(changeRequestProvider("https://github.com/picoduck/wollipog/pull/7"), "github");
  assert.equal(changeRequestProvider("not a url"), "github", "anything unrecognized keeps the GitHub read, which then fails closed");
});

test("merged head discovery requires the exact head whatever the PR branch is named", () => {
  const head = "a".repeat(40);
  const exact = { url: "https://github.com/picoduck/wollipog/pull/983", state: "MERGED", headRefOid: head.toUpperCase(), headRefName: "feat/983-renamed" };
  const proof = {
    url: exact.url,
    state: "merged",
    headOid: head,
    provider: "github",
    kind: "pull_request",
  };
  assert.deepEqual(parseMergedWorktreePullRequestForHead(JSON.stringify([exact]), head), proof);
  assert.deepEqual(parseMergedWorktreePullRequestForHead(JSON.stringify([{ ...exact, headRefName: undefined }]), head), proof,
    "the head branch name is not part of the proof");
  assert.equal(parseMergedWorktreePullRequestForHead(JSON.stringify([{ ...exact, state: "CLOSED" }]), head), null);
  assert.equal(parseMergedWorktreePullRequestForHead(JSON.stringify([{ ...exact, headRefOid: "b".repeat(40) }]), head), null);
  assert.equal(parseMergedWorktreePullRequestForHead(JSON.stringify([{ ...exact, url: "https://example.test/pull/983" }]), head), null);
  assert.equal(parseMergedWorktreePullRequestForHead("{}", head), null);
  assert.equal(parseMergedWorktreePullRequestForHead(JSON.stringify([exact]), "a".repeat(39)), null);
});

test("GitLab merged head discovery requires a merged merge request on the remote's host with the exact head (#3601)", () => {
  const head = "c".repeat(40);
  const host = "gitlab.example.test";
  const exact = { iid: 19, state: "merged", sha: head.toUpperCase(), web_url: `https://${host}/team/sub/repo/-/merge_requests/19` };
  const proof = { url: exact.web_url, state: "merged", headOid: head, provider: "gitlab", kind: "merge_request" };
  assert.deepEqual(parseMergedGitLabMergeRequestForHead(JSON.stringify([exact]), head, host), proof);
  assert.deepEqual(parseMergedGitLabMergeRequestForHead(JSON.stringify([{ ...exact, state: "opened" }, exact]), head, host), proof,
    "an open merge request carrying the same commit is skipped, not fatal");
  assert.deepEqual(parseMergedGitLabMergeRequestForHead(JSON.stringify([exact]), head, "GitLab.Example.Test"), proof);
  for (const rejected of [
    { ...exact, state: "closed" },
    { ...exact, state: "MERGED" },
    { ...exact, sha: "d".repeat(40) },
    { ...exact, web_url: `https://elsewhere.test/team/sub/repo/-/merge_requests/19` },
    { ...exact, web_url: `https://${host}/team/sub/repo/-/issues/19` },
    { ...exact, web_url: `https://token@${host}/team/sub/repo/-/merge_requests/19` },
    { ...exact, sha: undefined },
  ]) {
    assert.equal(parseMergedGitLabMergeRequestForHead(JSON.stringify([rejected]), head, host), null, JSON.stringify(rejected));
  }
  assert.equal(parseMergedGitLabMergeRequestForHead("{}", head, host), null);
  assert.equal(parseMergedGitLabMergeRequestForHead("not json", head, host), null);
  assert.equal(parseMergedGitLabMergeRequestForHead(JSON.stringify([exact]), "c".repeat(39), host), null);
});

test("branch-aware merged head discovery requires a same-repository change request from the branch (#3981)", () => {
  const head = "a".repeat(40);
  const branches = ["agent/s_reused", "feat/3981-reused"];
  const github = { url: "https://github.com/picoduck/wollipog/pull/3974", state: "MERGED", headRefOid: head,
    headRefName: "agent/s_reused", isCrossRepository: false };
  const githubProof = { url: github.url, state: "merged", headOid: head, provider: "github", kind: "pull_request" };
  assert.deepEqual(parseMergedWorktreePullRequestForHead(JSON.stringify([github]), head, branches), githubProof);
  assert.deepEqual(parseMergedWorktreePullRequestForHead(
    JSON.stringify([{ ...github, headRefName: "feat/3981-reused" }]), head, branches),
  { ...githubProof }, "the configured upstream branch name also counts");
  for (const rejected of [
    { ...github, headRefName: "fix/other" },
    { ...github, headRefName: undefined },
    { ...github, isCrossRepository: true },
    { ...github, isCrossRepository: undefined },
  ]) {
    assert.equal(parseMergedWorktreePullRequestForHead(JSON.stringify([rejected]), head, branches), null,
      JSON.stringify(rejected));
  }
  assert.deepEqual(parseMergedWorktreePullRequestForHead(
    JSON.stringify([{ ...github, url: "https://github.com/picoduck/wollipog/pull/1", headRefName: "fix/other" }, github]),
    head, branches), githubProof, "a non-matching entry is skipped, not fatal");

  const host = "gitlab.example.test";
  const gitlab = { iid: 19, state: "merged", sha: head, web_url: `https://${host}/team/repo/-/merge_requests/19`,
    source_branch: "agent/s_reused", source_project_id: 7, target_project_id: 7 };
  assert.deepEqual(parseMergedGitLabMergeRequestForHead(JSON.stringify([gitlab]), head, host, branches),
    { url: gitlab.web_url, state: "merged", headOid: head, provider: "gitlab", kind: "merge_request" });
  for (const rejected of [
    { ...gitlab, source_branch: "fix/other" },
    { ...gitlab, source_project_id: 8 },
    { ...gitlab, source_project_id: undefined, target_project_id: undefined },
  ]) {
    assert.equal(parseMergedGitLabMergeRequestForHead(JSON.stringify([rejected]), head, host, branches), null,
      JSON.stringify(rejected));
  }
});

test("the production forge choice keeps every GitHub remote the original check admitted (#3601)", async () => {
  const calls: string[][] = [];
  const run: typeof runContextCommand = async (_context, _command, args) => {
    calls.push(args);
    return { stdout: "https\n", stderr: "" };
  };
  const forge = (remote: string) => mergedHeadForge({ kind: "native" }, "/repo", remote, run);
  for (const github of [
    "git@github.com:team/repo.git",
    "https://github.com/team/repo.git",
    "https://x-access-token:secret@github.com/team/repo.git",
    "https://token@github.com/team/repo.git",
    "ssh://git@github.com/team/repo.git",
  ]) {
    assert.deepEqual(await forge(github), { provider: "github" }, github);
  }
  assert.deepEqual(await forge("git@gitlab.com:team/sub/repo.git"),
    { provider: "gitlab", host: "gitlab.com", project: "team/sub/repo" });
  assert.equal(calls.length, 0, "neither github.com nor gitlab.com needs a configuration probe");
  assert.deepEqual(await forge("https://gitlab.example.test/team/sub/repo.git"),
    { provider: "gitlab", host: "gitlab.example.test", project: "team/sub/repo" });
  assert.deepEqual(calls, [["config", "get", "api_protocol", "--host", "gitlab.example.test", "--global"]]);
  assert.equal(await forge("/srv/git/repo.git"), null, "a local path names no forge");
});

test("missing-upstream discovery asks GitLab for a GitLab remote, including a configured self-managed host (#3601)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-gitlab-discovery-"));
  try {
    const { repo } = initRepoWithOrigin(root);
    const branch = "fix/gitlab-squash-merged";
    execFileSync("git", ["-C", repo, "switch", "-c", branch]);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    let configuredProtocol: string | Error = "https\n";
    let forgeOutput: string | Error = "[]";
    const calls: Array<{ command: string; args: string[] }> = [];
    const runForgeCommand: typeof runContextCommand = async (_context, command, args) => {
      calls.push({ command, args });
      if (command === "glab" && args[0] === "config") {
        if (configuredProtocol instanceof Error) throw configuredProtocol;
        return { stdout: configuredProtocol, stderr: "" };
      }
      if (forgeOutput instanceof Error) throw forgeOutput;
      return { stdout: forgeOutput, stderr: "" };
    };
    const discover = (options: Parameters<typeof mergedWorktreePullRequestForBranch>[2] = {}) =>
      mergedWorktreePullRequestForBranch(repo, branch, { ...options, runForgeCommand });
    const merged = (host: string, project: string) => JSON.stringify([
      { iid: 7, state: "merged", sha: head, web_url: `https://${host}/${project}/-/merge_requests/7` },
    ]);

    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "git@gitlab.com:team/sub/repo.git"]);
    forgeOutput = merged("gitlab.com", "team/sub/repo");
    assert.deepEqual(await discover(), {
      url: "https://gitlab.com/team/sub/repo/-/merge_requests/7", state: "merged", headOid: head,
      provider: "gitlab", kind: "merge_request",
    }, "a squash-merged GitLab merge request proves the exact local head after its branch is gone");
    assert.deepEqual(calls.at(-1), {
      command: "glab",
      args: ["api", `projects/${encodeURIComponent("team/sub/repo")}/repository/commits/${head}/merge_requests?per_page=100`,
        "--hostname", "gitlab.com"],
    }, "gitlab.com needs no configuration probe, and the host is always explicit");
    assert.equal(calls.some((call) => call.command === "gh"), false);

    calls.length = 0;
    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://gitlab.example.test/team/sub/repo.git"]);
    forgeOutput = merged("gitlab.example.test", "team/sub/repo");
    assert.equal((await discover())?.provider, "gitlab", "a self-managed host configured for glab is asked");
    assert.deepEqual(calls[0], {
      command: "glab", args: ["config", "get", "api_protocol", "--host", "gitlab.example.test", "--global"],
    });
    assert.equal(calls[1]?.args.at(-1), "gitlab.example.test");

    forgeOutput = merged("gitlab.com", "team/sub/repo");
    assert.equal(await discover(), null, "a merge request on another host proves nothing");
    forgeOutput = JSON.stringify([{ iid: 7, state: "merged", sha: "d".repeat(40),
      web_url: "https://gitlab.example.test/team/sub/repo/-/merge_requests/7" }]);
    assert.equal(await discover(), null, "a different merged head proves nothing");

    let forgeUnavailable = 0;
    forgeOutput = new Error("401 Unauthorized");
    assert.equal(await discover({ onForgeUnavailable: () => { forgeUnavailable++; } }), null);
    assert.equal(forgeUnavailable, 1, "an unauthenticated GitLab is unavailable evidence, not a negative");

    let ineligible = 0;
    calls.length = 0;
    configuredProtocol = new Error("not configured");
    assert.equal(await discover({ onIneligible: () => { ineligible++; } }), null);
    assert.equal(ineligible, 1, "an unconfigured self-managed host has no forge to ask");
    assert.deepEqual(calls.map((call) => call.args[0]), ["config"], "no API call is made for an unconfigured host");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing-upstream discovery exercises every production Git gate before the forge", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-missing-upstream-discovery-"));
  try {
    const { repo } = initRepoWithOrigin(root);
    const branch = "fix/git-backed-discovery";
    execFileSync("git", ["-C", repo, "switch", "-c", branch]);
    let forgeOutput: string | Error = "[]";
    const forgeCalls: Array<{ command: string; args: string[]; timeoutMs?: number }> = [];
    const runForgeCommand: typeof runContextCommand = async (_context, command, args, options) => {
      forgeCalls.push({ command, args, timeoutMs: options.timeoutMs });
      if (forgeOutput instanceof Error) throw forgeOutput;
      return { stdout: forgeOutput, stderr: "" };
    };
    const discover = (options: Parameters<typeof mergedWorktreePullRequestForBranch>[2] = {}) =>
      mergedWorktreePullRequestForBranch(repo, branch, { ...options, runForgeCommand });

    let ineligible = 0;
    assert.equal(await discover({ onIneligible: () => { ineligible++; } }), null,
      "a never-pushed branch with no merged PR stays protected");
    assert.equal(ineligible, 0, "a missing upstream still permits exact forge verification");
    assert.equal(forgeCalls.length, 1);

    execFileSync("git", ["-C", repo, "push", "origin", "HEAD"]);
    execFileSync("git", ["-C", repo, "push", "origin", "--delete", branch]);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const exact = {
      url: "https://github.com/picoduck/wollipog/pull/1020",
      state: "MERGED",
      headRefOid: head,
      headRefName: branch,
    };
    forgeOutput = JSON.stringify([{ ...exact, headRefOid: "b".repeat(40) }]);
    assert.equal(await discover(), null, "a same-name PR with an unrelated head cannot prove delivery");
    forgeOutput = JSON.stringify([{ ...exact, headRefName: "feat/1020-renamed", headRefOid: "b".repeat(40) }]);
    assert.equal(await discover(), null, "a differently named PR with an unrelated head cannot prove delivery");
    forgeOutput = JSON.stringify([exact]);
    assert.equal(execFileSync("git", ["-C", repo, "config", "--get", "--default", "", `branch.${branch}.remote`], { encoding: "utf8" }).trim(), "");
    assert.deepEqual(await discover(), {
      url: exact.url,
      state: "merged",
      headOid: head,
      provider: "github",
      kind: "pull_request",
    }, "a pushed branch without -u is recovered only by exact merged-head proof");

    execFileSync("git", ["-C", repo, "push", "-u", "origin", branch]);
    assert.equal(await discover(), null, "a live upstream is ineligible");
    assert.equal(forgeCalls.length, 4);
    assert.deepEqual(await discover({ includeLiveUpstream: true }), {
      url: exact.url,
      state: "merged",
      headOid: head,
      provider: "github",
      kind: "pull_request",
    }, "a delivery-proof caller may probe a live upstream for the exact merged head");
    assert.equal(forgeCalls.length, 5);

    execFileSync("git", ["-C", repo, "push", "origin", "--delete", branch]);
    assert.deepEqual(await discover(), {
      url: exact.url,
      state: "merged",
      headOid: head,
      provider: "github",
      kind: "pull_request",
    });
    assert.equal(forgeCalls.length, 6);
    assert.equal(forgeCalls[5]?.command, "gh");
    assert.deepEqual(forgeCalls[5]?.args, [
      "pr", "list", "--search", head, "--state", "merged", "--limit", "100",
      "--json", "url,state,headRefOid",
    ], "the forge is queried by the exact head, never by the local branch name");
    assert.equal(forgeCalls[5]?.timeoutMs, 30_000, "a stuck forge has a fixed deadline");

    assert.equal(await discover({ onForgeAttempt: () => false }), null,
      "the reconciliation governor can stop before spawning the forge");
    assert.equal(forgeCalls.length, 6);

    for (const rejected of [
      [{ ...exact, headRefOid: "b".repeat(40) }],
      [{ ...exact, state: "CLOSED" }],
      { malformed: true },
    ]) {
      forgeOutput = JSON.stringify(rejected);
      assert.equal(await discover(), null);
    }
    forgeOutput = new Error("forge unavailable");
    let forgeUnavailable = 0;
    assert.equal(await discover({ onForgeUnavailable: () => { forgeUnavailable++; } }), null,
      "command failure is fail-closed");
    assert.equal(forgeUnavailable, 1, "transport failure is distinguishable from an empty result");

    const callsBeforeLocalRemote = forgeCalls.length;
    execFileSync("git", ["-C", repo, "config", `branch.${branch}.remote`, "."]);
    assert.equal(await discover(), null, "a local remote is ineligible");
    assert.equal(forgeCalls.length, callsBeforeLocalRemote);
    execFileSync("git", ["-C", repo, "config", `branch.${branch}.merge`, "refs/tags/v1"]);
    execFileSync("git", ["-C", repo, "config", `branch.${branch}.remote`, "origin"]);
    assert.equal(await discover(), null, "a non-branch merge ref is ineligible");
    execFileSync("git", ["-C", repo, "config", "--unset", `branch.${branch}.merge`]);
    assert.equal(await discover(), null, "partial upstream configuration is ineligible");
    assert.equal(forgeCalls.length, callsBeforeLocalRemote);
    forgeOutput = JSON.stringify([{ ...exact, headRefName: "fix/other" }]);
    execFileSync("git", ["-C", repo, "config", `branch.${branch}.merge`, "refs/heads/fix/other"]);
    assert.deepEqual(await discover(), {
      url: exact.url,
      state: "merged",
      headOid: head,
      provider: "github",
      kind: "pull_request",
    }, "a renamed -u push whose remote branch was deleted is recovered by exact merged-head proof");
    assert.equal(forgeCalls.length, callsBeforeLocalRemote + 1);

    let transientGitFailureReportedIneligible = 0;
    assert.equal(await mergedWorktreePullRequestForBranch(join(repo, "missing"), branch, {
      runForgeCommand,
      onIneligible: () => { transientGitFailureReportedIneligible++; },
    }), null, "a failed Git preflight is fail-closed");
    assert.equal(transientGitFailureReportedIneligible, 0,
      "Git execution failure does not invalidate an authoritative negative cache");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("git preflight distinguishes a non-repo from a broken context/path", { skip: !haveGit() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-git-preflight-"));
  try {
    assert.equal(await isGitRepo(dir), false);
    await assert.rejects(isGitRepo(join(dir, "missing")), /git preflight failed/);
    assert.equal(await provenNotGitRepository(dir), true);
    assert.equal(await provenNotGitRepository(join(dir, "missing")), false, "a failed lookup proves nothing");
    const nested = join(dir, "packages", "app");
    mkdirSync(nested, { recursive: true });
    assert.equal(await provenNotGitRepository(nested), true);
    mkdirSync(join(dir, ".git"));
    assert.equal(await isGitRepo(dir), false);
    assert.equal(await provenNotGitRepository(dir), false, "a damaged .git directory still marks a repository");
    assert.equal(await provenNotGitRepository(nested), false, "and marks every folder below it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a WSL folder is checked for a repository marker in every physical parent", { skip: process.platform === "win32" }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-wsl-marker-")));
  const path = process.env.PATH;
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "wsl.exe"), `#!/bin/sh
while [ "$1" != --exec ]; do
  if [ "$1" = --cd ]; then cd "$2" || exit 1; fi
  shift
done
shift
exec "$@"
`);
    chmodSync(join(bin, "wsl.exe"), 0o755);
    process.env.PATH = `${bin}${delimiter}${path}`;
    const options = { context: { kind: "wsl" as const, distro: "Ubuntu" } };
    const plain = join(root, "plain", "a b");
    const marked = join(root, "marked\n");
    const below = join(marked, "app");
    mkdirSync(plain, { recursive: true });
    mkdirSync(below, { recursive: true });
    mkdirSync(join(marked, ".git"));
    symlinkSync(marked, join(root, "plain", "link"));
    assert.equal(await provenNotGitRepository(plain, options), true);
    assert.equal(await provenNotGitRepository(join(root, "missing"), options), false);
    assert.equal(await provenNotGitRepository(below, options), false);
    assert.equal(await provenNotGitRepository(join(root, "plain", "link"), options), false);
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  }
});

test("native repository availability recognizes only terminal filesystem states", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-native-repo-availability-"));
  const file = join(root, "repo-file");
  const missing = join(root, "missing");
  const unreachableRoot = join(root, "offline-mounted-root");
  const unreachableRepo = join(unreachableRoot, "repo");
  try {
    writeFileSync(file, "not a directory");
    assert.equal(nativeRepositoryPathIsUnavailable({ kind: "native" }, root), false);
    assert.equal(nativeRepositoryPathIsUnavailable({ kind: "native" }, file), true);
    assert.equal(nativeRepositoryPathIsUnavailable({ kind: "native" }, missing), true,
      "a missing leaf below a reachable parent is terminal");
    assert.equal(nativeRepositoryPathIsUnavailable({ kind: "native" }, unreachableRepo), false,
      "an unreachable immediate root retains ownership for a later UNC, mapped-drive, or mount retry");
    assert.equal(nativeRepositoryPathIsUnavailable({ kind: "wsl", distro: "Ubuntu" }, missing), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("persisted legacy WSL worktree reuse fails closed unless the exact path is registered and healthy", async () => {
  const expected = "/home/me/.agent-manager/worktrees/repo-key/session-one";
  const porcelain = [
    "worktree /repo",
    "HEAD " + "a".repeat(40),
    "",
    `worktree ${expected}/`,
    "HEAD " + "b".repeat(40),
    "",
  ].join("\n");
  let healthChecks = 0;
  assert.deepEqual(
    await reuseRegisteredLegacyWslWorktree(
      `${expected}/`, expected, "session-one", porcelain,
      async () => { healthChecks++; return true; },
    ),
    { path: expected, branch: "agent/session-one", created: false },
  );
  assert.equal(healthChecks, 1);

  await assert.rejects(
    reuseRegisteredLegacyWslWorktree("/unexpected/session-one", expected, "session-one", porcelain, async () => true),
    /outside the expected legacy session path/,
  );
  await assert.rejects(
    reuseRegisteredLegacyWslWorktree(expected, expected, "session-one", "worktree /other\n", async () => true),
    /no longer registered/,
  );
  await assert.rejects(
    reuseRegisteredLegacyWslWorktree(expected, expected, "session-one", porcelain, async () => false),
    /not healthy/,
  );
  await assert.rejects(
    reuseRegisteredLegacyWslWorktree(expected, expected, "session-one", porcelain, async () => { throw new Error("offline"); }),
    /not healthy/,
  );
});

test("native worktrees live under the external runner data root and clean up", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wt-external-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "runner-data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createWorktree(repo, "s_external", { dataDir });
    assert.ok(handle.path.startsWith(join(dataDir, "worktrees")));
    assert.equal(handle.created, true);
    assert.ok(!handle.path.startsWith(repo + "\\"), "worktree must not be nested inside the base repo");
    assert.equal(execFileSync("git", ["-C", handle.path, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).trim(), "true");
    const reused = await createWorktree(repo, "s_external", { dataDir });
    assert.equal(reused.path, handle.path, "restart reuses the healthy registered worktree path");
    assert.equal(reused.branch, handle.branch);
    assert.equal(reused.created, false, "restart reports that it did not materialize the reused tree");
    await removeWorktree(repo, handle, { dataDir });
    await removeWorktree(repo, handle, { dataDir });
    assert.throws(() => execFileSync("git", ["-C", handle.path, "status"], { stdio: "ignore" }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A primary checkout on `main` whose remote has since moved ahead by `ahead` commits. */
function primaryBehindRemote(root: string, ahead = 2): { repo: string; remote: string; staleHead: string; remoteTip: string } {
  const { repo, remote } = initRepoWithOrigin(root);
  execFileSync("git", ["-C", remote, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const staleHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const upstream = join(root, "upstream");
  execFileSync("git", ["clone", "-q", remote, upstream]);
  execFileSync("git", ["-C", upstream, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", upstream, "config", "user.name", "Test"]);
  for (let index = 0; index < ahead; index++) {
    writeFileSync(join(upstream, `upstream-${index}.txt`), `upstream change ${index}\n`);
    execFileSync("git", ["-C", upstream, "add", "-A"]);
    execFileSync("git", ["-C", upstream, "commit", "-q", "-m", `upstream ${index}`]);
  }
  execFileSync("git", ["-C", upstream, "push", "-q", "origin", "main"]);
  const remoteTip = execFileSync("git", ["-C", upstream, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { repo, remote, staleHead, remoteTip };
}

test("a session worktree starts at the fetched remote default when the primary checkout is behind it", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wt-stale-primary-"));
  const dataDir = join(root, "runner-data");
  try {
    const { repo, staleHead, remoteTip } = primaryBehindRemote(root);
    const handle = await createWorktree(repo, "s_stale_primary", { dataDir });
    assert.equal(handle.created, true);
    assert.equal(handle.baseRef, "origin/main");
    assert.equal(handle.baseFallbackWarning, undefined);
    assert.equal(execFileSync("git", ["-C", handle.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), remoteTip);
    // The primary checkout itself is left exactly where it was.
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), staleHead);
    assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }).trim(), "");
    // Fast-forwarding to the remote, as an agent's first turn would, adds nothing to its turn diff.
    const firstTurnBase = await captureWorktreeTree(handle.path);
    execFileSync("git", ["-C", handle.path, "merge", "--ff-only", "-q", "origin/main"]);
    writeFileSync(join(handle.path, "own-change.txt"), "the agent's own work\n");
    const firstTurnEnd = await captureWorktreeTree(handle.path);
    const changed = execFileSync("git", ["-C", handle.path, "diff", "--name-only", firstTurnBase, firstTurnEnd], { encoding: "utf8" });
    assert.deepEqual(changed.trim().split("\n"), ["own-change.txt"]);
    await removeWorktree(repo, handle, { dataDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const relation of ["equal", "ahead", "diverged", "no-origin"] as const) {
  test(`automatic worktree keeps a deliberate HEAD without a fallback when ${relation}`, { skip: !haveGit() }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-wt-local-primary-"));
    const dataDir = join(root, "runner-data");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { repo } = primaryBehindRemote(root, relation === "diverged" ? 1 : 0);
    if (relation === "ahead" || relation === "diverged") {
      execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-q", "-m", "local work"]);
    }
    if (relation === "no-origin") execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
    const localHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const handle = await createWorktree(repo, "s_local_primary", { dataDir });
    assert.equal(handle.baseRef, undefined);
    assert.equal(handle.baseFallbackWarning, undefined);
    assert.equal(execFileSync("git", ["-C", handle.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), localHead);
    await removeWorktree(repo, handle, { dataDir });
  });
}

test("automatic worktree keeps the local starting point when a rewrite masks divergence",
  { skip: !haveGit() }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-wt-local-history-"));
    const dataDir = join(root, "runner-data");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { repo, remoteTip } = primaryBehindRemote(root, 1);
    proofGit(repo, "fetch", "origin");
    proofGit(repo, "commit", "--allow-empty", "-m", "local work");
    const localHead = proofGit(repo, "rev-parse", "HEAD");
    await checkWithRewrittenHistory(repo, remoteTip, localHead, async () => {
      const handle = await createWorktree(repo, "s_local_history", { dataDir });
      assert.equal(handle.baseRef, undefined);
      assert.equal(proofGit(handle.path, "rev-parse", "HEAD"), localHead);
      await removeWorktree(repo, handle, { dataDir });
    }, true);
  });

for (const step of ["lookup", "fetch"] as const) {
  test(`launch with a failed remote ${step} records a HEAD fallback and emits a safe warning`, { skip: !haveGit() }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-wt-fallback-"));
    const dataDir = join(root, "runner-data");
    const { repo, staleHead } = primaryBehindRemote(root);
    const secret = "fixture-credential-do-not-display";
    if (step === "lookup") {
      execFileSync("git", ["-C", repo, "remote", "set-url", "origin", join(root, `missing-${secret}.git`)]);
    } else {
      // ls-remote still succeeds. Only updating the fetched tracking ref is blocked.
      writeFileSync(join(repo, ".git", "refs", "remotes", "origin", "main.lock"), "");
    }
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: RunnerToControlPlane[] = [];
    const manager = new SessionManager(
      (message) => messages.push(message), () => {}, store, "runner", undefined,
      (() => ({
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {},
        setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => null,
      })) as never, dataDir, 1,
    );
    t.after(() => {
      manager.shutdownAll();
      rmSync(root, { recursive: true, force: true });
    });

    const sessionId = "s_worktree_fallback";
    assert.equal(await manager.start({
      sessionId, workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code",
      context: { kind: "native" },
    }), true);

    const warning = messages.flatMap((message) => message.type === "session_event" && message.payload.kind === "error" &&
      message.payload.source === "worktree_base_fallback" ? [message.payload] : []);
    assert.equal(warning.length, 1);
    assert.equal(warning[0]?.nonFatal, true);
    assert.match(warning[0]!.message, /local HEAD.*may be behind/i);
    assert.match(warning[0]!.message, step === "lookup" ? /resolving the remote default branch.*not a Git repository/i
      : /fetching the remote default branch.*could not lock a ref/i);
    assert.ok(!warning[0]!.message.includes(secret));
    assert.ok(!warning[0]!.message.includes(root));
    const worktree = store.readMeta(sessionId)?.worktrees?.[0];
    assert.equal(worktree?.baseRef, "HEAD");
    assert.equal(worktree?.baseCommit, staleHead);
    assert.equal(worktree?.baseFallback, "remote_check_failed");
    assert.equal(execFileSync("git", ["-C", worktree!.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), staleHead);
  });
}

test("forced cleanup refuses a replacement at a persisted worktree path", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wt-cleanup-identity-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "runner-data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createRequestedWorktree(repo, "s_cleanup_identity", {
      baseRef: "HEAD",
      branch: "fix/cleanup-identity",
    }, { dataDir });
    renameSync(handle.path, `${handle.path}.original`);
    mkdirSync(handle.path);
    const sentinel = join(handle.path, "operator-data.txt");
    writeFileSync(sentinel, "retain replacement contents\n");

    await assert.rejects(
      removeWorktree(repo, handle, { dataDir }),
      /worktree cleanup identity could not be revalidated/,
    );
    assert.equal(existsSync(sentinel), true, "cleanup must retain contents whose identity was never proved");
    assert.match(
      execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" }),
      /fix\/cleanup-identity/,
      "a refused cleanup retains the stale registration for operator recovery",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("forced cleanup removes a detached worktree whose registered identity is intact", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wt-cleanup-detached-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "runner-data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createRequestedWorktree(repo, "s_cleanup_detached", {
      baseRef: "HEAD",
      branch: "fix/cleanup-detached",
    }, { dataDir });
    execFileSync("git", ["-C", handle.path, "checkout", "--detach"]);

    await removeWorktree(repo, handle, { dataDir });

    assert.equal(existsSync(handle.path), false);
    assert.equal(
      execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" })
        .includes(handle.path),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("forced cleanup refuses a different linked worktree from the same repository", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wt-cleanup-linked-identity-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "runner-data");
  const replacement = join(root, "replacement");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createRequestedWorktree(repo, "s_cleanup_linked_identity", {
      baseRef: "HEAD",
      branch: "fix/cleanup-linked-identity",
    }, { dataDir });
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "operator/replacement", replacement, "HEAD"]);
    writeFileSync(join(repo, ".git", "info", "exclude"), "replacement-sentinel\n", { flag: "a" });
    const sentinel = join(handle.path, "replacement-sentinel");
    renameSync(handle.path, `${handle.path}.original`);
    renameSync(replacement, handle.path);
    writeFileSync(sentinel, "retain different linked worktree\n");

    await assert.rejects(
      removeWorktree(repo, handle, { dataDir }),
      /worktree cleanup identity could not be revalidated/,
    );
    assert.equal(existsSync(sentinel), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requested worktree uses the explicit base and branch instead of primary checkout HEAD", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-requested-wt-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "state.txt"), "base\n");
    execFileSync("git", ["-C", repo, "add", "state.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-m", "base"]);
    const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repo, "branch", "refs-for-agent", base]);
    writeFileSync(join(repo, "state.txt"), "primary drift\n");
    execFileSync("git", ["-C", repo, "commit", "-am", "primary drift"]);
    const primaryHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const phases: string[] = [];
    const handle = await createRequestedWorktree(repo, "s_requested", {
      baseRef: "refs-for-agent",
      branch: "fix/issue-42-short-slug",
    }, { dataDir, onProgress: (phase) => phases.push(phase) });
    assert.equal(phases[0], "validating");
    assert.equal(phases.at(-1), "materializing");
    assert.equal(handle.baseCommit, base);
    assert.notEqual(handle.baseCommit, primaryHead);
    assert.equal(execFileSync("git", ["-C", handle.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), base);
    assert.equal(execFileSync("git", ["-C", handle.path, "branch", "--show-current"], { encoding: "utf8" }).trim(), "fix/issue-42-short-slug");
    const reused = await createRequestedWorktree(repo, "s_requested", {
      baseRef: "refs-for-agent",
      branch: "fix/issue-42-short-slug",
    }, { dataDir });
    assert.equal(reused.created, false);
    await removeWorktree(repo, handle, { dataDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requested worktree reuse canonicalizes symlinked data roots without deleting live contents", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-requested-realpath-"));
  const repo = join(root, "repo");
  const realData = join(root, "real-data");
  const aliasData = join(root, "alias-data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    mkdirSync(realData);
    symlinkSync(realData, aliasData, "dir");
    const first = await createRequestedWorktree(repo, "s_realpath", {
      baseRef: "HEAD",
      branch: "fix/realpath-reuse",
    }, { dataDir: aliasData });
    const sentinel = join(first.path, "sentinel.txt");
    writeFileSync(sentinel, "must survive idempotent registration\n");

    const repeated = await createRequestedWorktree(repo, "s_realpath", {
      baseRef: "HEAD",
      branch: "fix/realpath-reuse",
    }, { dataDir: realData });
    assert.equal(repeated.created, false);
    assert.equal(existsSync(sentinel), true);
    assert.equal(execFileSync("git", ["-C", repeated.path, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim(), repeated.path, "the returned coordinate is Git's canonical registered path");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requested worktree creation never recursively removes a path registered by another repository", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-requested-live-path-"));
  const repo = join(root, "repo");
  const foreign = join(root, "foreign");
  const dataDir = join(root, "data");
  const branch = "fix/live-foreign-path";
  try {
    for (const path of [repo, foreign]) {
      execFileSync("git", ["init", path]);
      execFileSync("git", ["-C", path, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", path, "config", "user.name", "Test"]);
      execFileSync("git", ["-C", path, "commit", "--allow-empty", "-m", "base"]);
    }
    const boundary = await requestedWorktreeBoundary(repo, "s_foreign", { dataDir });
    const slot = createHash("sha256").update(branch).digest("hex").slice(0, 16);
    const target = join(boundary, slot);
    execFileSync("git", ["-C", foreign, "worktree", "add", "-b", "foreign/live", target]);
    const sentinel = join(target, "sentinel.txt");
    writeFileSync(sentinel, "live foreign worktree\n");

    await assert.rejects(createRequestedWorktree(repo, "s_foreign", {
      baseRef: "HEAD",
      branch,
    }, { dataDir }), /may still be a registered worktree/);
    assert.equal(existsSync(sentinel), true);
    assert.equal(execFileSync("git", ["-C", target, "branch", "--show-current"], { encoding: "utf8" }).trim(),
      "foreign/live");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requested worktree creation retains an unproved nonempty slot", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-requested-unproved-slot-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  const branch = "fix/unproved-slot";
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const boundary = await requestedWorktreeBoundary(repo, "s_unproved_slot", { dataDir });
    const slot = createHash("sha256").update(branch).digest("hex").slice(0, 16);
    const target = join(boundary, slot);
    mkdirSync(target);
    const sentinel = join(target, "operator-data.txt");
    writeFileSync(sentinel, "retain unproved contents\n");

    await assert.rejects(createRequestedWorktree(repo, "s_unproved_slot", {
      baseRef: "HEAD",
      branch,
    }, { dataDir }), /refusing to recursively remove an unproved runner-owned path/);
    assert.equal(existsSync(sentinel), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #4209: a directory whose registration went away may hold anything, whichever caller finds it.
function staleMarkerFixture(name: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `wollipog-stale-${name}-`)));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  execFileSync("git", ["init", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
  const plant = (target: string, contents: boolean) => {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "pruned")}\n`);
    if (contents) writeFileSync(join(target, "uncommitted.txt"), "the person's work\n");
  };
  return { root, repo, dataDir, plant };
}

const STALE_CALLERS = [
  { caller: "createRequestedWorktree, branch absent", branchExists: false,
    target: async (f: ReturnType<typeof staleMarkerFixture>) => join(await requestedWorktreeBoundary(f.repo, "s_stale", { dataDir: f.dataDir }), requestedSlot("fix/stale")),
    create: (f: ReturnType<typeof staleMarkerFixture>) => createRequestedWorktree(f.repo, "s_stale", { baseRef: "HEAD", branch: "fix/stale" }, { dataDir: f.dataDir }) },
  { caller: "createRecoveredBranchWorktree, branch present", branchExists: true,
    target: async (f: ReturnType<typeof staleMarkerFixture>) => join(await requestedWorktreeBoundary(f.repo, "s_stale", { dataDir: f.dataDir }), requestedSlot("fix/stale")),
    create: (f: ReturnType<typeof staleMarkerFixture>) => createRecoveredBranchWorktree(f.repo, "s_stale", "fix/stale", { dataDir: f.dataDir, holderOf: () => undefined }) },
  { caller: "createWorktree, session branch present", branchExists: "agent/s_stale",
    target: async (f: ReturnType<typeof staleMarkerFixture>) => {
      const handle = await createWorktree(f.repo, "s_stale", { dataDir: f.dataDir });
      execFileSync("git", ["-C", f.repo, "worktree", "remove", "--force", handle.path]);
      return handle.path;
    },
    create: (f: ReturnType<typeof staleMarkerFixture>) => createWorktree(f.repo, "s_stale", { dataDir: f.dataDir }) },
] as const;

for (const { caller, branchExists, target, create } of STALE_CALLERS) {
  test(`${caller}: a stale worktree directory with anything in it is refused byte for byte`, { skip: !haveGit() }, async () => {
    const fixture = staleMarkerFixture("refused");
    try {
      if (branchExists === true) execFileSync("git", ["-C", fixture.repo, "branch", "fix/stale"]);
      const path = await target(fixture);
      fixture.plant(path, true);
      const tip = execFileSync("git", ["-C", fixture.repo, "for-each-ref", "refs/heads"], { encoding: "utf8" });
      await assert.rejects(create(fixture), (error: Error) => {
        assert.ok(error.message.includes(path), "it names the directory");
        assert.match(error.message, /no longer registered/u);
        assert.match(error.message, /Move anything you want to keep out of it, delete the directory, then try again/u);
        return true;
      });
      assert.equal(readFileSync(join(path, "uncommitted.txt"), "utf8"), "the person's work\n");
      assert.equal(execFileSync("git", ["-C", fixture.repo, "for-each-ref", "refs/heads"], { encoding: "utf8" }), tip, "no branch moved");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test(`${caller}: a stale marker with nothing beside it has nothing to lose, so the worktree is made`, { skip: !haveGit() }, async () => {
    const fixture = staleMarkerFixture("marker-only");
    try {
      if (branchExists === true) execFileSync("git", ["-C", fixture.repo, "branch", "fix/stale"]);
      const path = await target(fixture);
      fixture.plant(path, false);
      const created = await create(fixture);
      assert.equal(created.path, path);
      assert.equal(execFileSync("git", ["-C", path, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).trim(), "true");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

test("a rollback proof holds only in the worktree it was written in, and in no later one on that path", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("proof");
  try {
    const options = { dataDir: fixture.dataDir };
    const handle = await createRequestedWorktree(fixture.repo, "s_proof", { baseRef: "HEAD", branch: "fix/proof" }, options);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, undefined, options), "mismatch", "no proof proves nothing");
    await stampWorktreeRollbackProof(handle.path, "token-1", options);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "proved");
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-2", options), "mismatch", "another attempt's token does not hold");
    assert.equal(await worktreeRollbackProofState(fixture.repo, fixture.repo, "token-1", options), "mismatch", "it is per worktree, so not the primary checkout");
    assert.equal(execFileSync("git", ["-C", fixture.repo, "for-each-ref", "refs/worktree"], { encoding: "utf8" }), "", "and never leaves that worktree");

    execFileSync("git", ["-C", fixture.repo, "worktree", "remove", "--force", handle.path]);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "absent");
    execFileSync("git", ["-C", fixture.repo, "worktree", "add", handle.path, "fix/proof"]);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "mismatch", "a new registration on the same path does not inherit it");

    await stampWorktreeRollbackProof(handle.path, "token-3", options);
    await clearWorktreeRollbackProof(handle.path, "token-3", options);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-3", options), "mismatch");

    // A directory whose registration went has no proof either, and asking does not fail.
    const pruned = `${handle.path}.away`;
    renameSync(handle.path, pruned);
    execFileSync("git", ["-C", fixture.repo, "worktree", "prune"]);
    renameSync(pruned, handle.path);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "unregistered");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("with its .git gone inside another repository, a worktree the repository still lists is no answer, so its rollback waits", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("proof-parent");
  try {
    const options = { dataDir: fixture.dataDir };
    execFileSync("git", ["init", fixture.root]);
    const handle = await createRequestedWorktree(fixture.repo, "s_proof", { baseRef: "HEAD", branch: "fix/proof" }, options);
    await stampWorktreeRollbackProof(handle.path, "token-1", options);
    rmSync(join(handle.path, ".git"));
    assert.equal(execFileSync("git", ["-C", handle.path, "for-each-ref", "refs/worktree/wollipog-rollback/token-1"], { encoding: "utf8" }), "",
      "the parent answers, with nothing, which is the trap");
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "unavailable");
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, undefined, options, "fix/proof"), "unavailable");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a registered tree with no file in it and no proof is unpopulated only for the branch that was reserved", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("unpopulated");
  try {
    const options = { dataDir: fixture.dataDir };
    const path = join(fixture.root, "wt");
    execFileSync("git", ["-C", fixture.repo, "worktree", "add", "--no-checkout", "-b", "fix/empty", path]);
    assert.equal(await worktreeRollbackProofState(fixture.repo, path, undefined, options, "fix/empty"), "unpopulated");
    assert.equal(await worktreeRollbackProofState(fixture.repo, path, undefined, options, "fix/other"), "mismatch");
    assert.equal(await worktreeRollbackProofState(fixture.repo, path, undefined, options), "mismatch");
    writeFileSync(join(path, "ignored-or-not.txt"), "something\n");
    assert.equal(await worktreeRollbackProofState(fixture.repo, path, undefined, options, "fix/empty"), "mismatch", "any file makes it someone's");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a branch is given back only while it is where the attempt made it and no worktree has it", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("release-branch");
  try {
    const base = execFileSync("git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const exists = (branch: string) => execFileSync("git", ["-C", fixture.repo, "for-each-ref", `refs/heads/${branch}`], { encoding: "utf8" }) !== "";
    execFileSync("git", ["-C", fixture.repo, "branch", "fix/unchanged"]);
    assert.equal(await releaseUnchangedBranch(fixture.repo, "fix/unchanged", base), true);
    assert.equal(exists("fix/unchanged"), false);

    execFileSync("git", ["-C", fixture.repo, "branch", "fix/moved"]);
    execFileSync("git", ["-C", fixture.repo, "switch", "--quiet", "fix/moved"]);
    execFileSync("git", ["-C", fixture.repo, "commit", "--quiet", "--allow-empty", "-m", "a person's commit"]);
    execFileSync("git", ["-C", fixture.repo, "switch", "--quiet", "-"]);
    assert.equal(await releaseUnchangedBranch(fixture.repo, "fix/moved", base), false, "it has a commit");
    assert.equal(exists("fix/moved"), true);

    execFileSync("git", ["-C", fixture.repo, "branch", "fix/held"]);
    execFileSync("git", ["-C", fixture.repo, "worktree", "add", join(fixture.root, "held"), "fix/held"]);
    assert.equal(await releaseUnchangedBranch(fixture.repo, "fix/held", base), false, "a worktree has it");
    assert.equal(exists("fix/held"), true);

    // Back at its base, but its reflog holds a commit nothing else does, and deleting it deletes that.
    execFileSync("git", ["-C", fixture.repo, "branch", "fix/there-and-back"]);
    const elsewhere = execFileSync("git", ["-C", fixture.repo, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "held by the reflog"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", fixture.repo, "update-ref", "refs/heads/fix/there-and-back", elsewhere]);
    execFileSync("git", ["-C", fixture.repo, "update-ref", "refs/heads/fix/there-and-back", base]);
    assert.equal(await releaseUnchangedBranch(fixture.repo, "fix/there-and-back", base), false, "its history is not only its creation");
    assert.ok(execFileSync("git", ["-C", fixture.repo, "reflog", "show", "--format=%H", "refs/heads/fix/there-and-back"], { encoding: "utf8" }).includes(elsewhere));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a session worktree remade after its directory was deleted keeps the commits already on its branch", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("session-branch");
  try {
    const options = { dataDir: fixture.dataDir };
    const handle = await createWorktree(fixture.repo, "s_kept", options);
    writeFileSync(join(handle.path, "work.txt"), "committed\n");
    execFileSync("git", ["-C", handle.path, "add", "work.txt"]);
    execFileSync("git", ["-C", handle.path, "commit", "--quiet", "-m", "this session's commit"]);
    const tip = execFileSync("git", ["-C", handle.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", fixture.repo, "worktree", "remove", "--force", handle.path]);

    const again = await createWorktree(fixture.repo, "s_kept", options);
    assert.equal(execFileSync("git", ["-C", again.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), tip, "no reset");
    assert.equal(readFileSync(join(again.path, "work.txt"), "utf8"), "committed\n");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a session branch with nothing of its own still moves forward when its worktree is remade", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("session-branch-behind");
  try {
    const options = { dataDir: fixture.dataDir };
    const handle = await createWorktree(fixture.repo, "s_behind", options);
    execFileSync("git", ["-C", fixture.repo, "worktree", "remove", "--force", handle.path]);
    execFileSync("git", ["-C", fixture.repo, "commit", "--quiet", "--allow-empty", "-m", "the primary moved on"]);
    const head = execFileSync("git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const again = await createWorktree(fixture.repo, "s_behind", options);
    assert.equal(execFileSync("git", ["-C", again.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), head);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a requested worktree registers before it holds a file, so its proof exists first; a checkout failure leaves it registered and proved", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("materialize-order");
  try {
    const options = { dataDir: fixture.dataDir };
    writeFileSync(join(fixture.repo, "a.txt"), "content\n");
    writeFileSync(join(fixture.repo, ".gitattributes"), "a.txt filter=refuses\n");
    execFileSync("git", ["-C", fixture.repo, "add", "a.txt", ".gitattributes"]);
    execFileSync("git", ["-C", fixture.repo, "commit", "--quiet", "-m", "a file"]);
    let filesWhenAnnounced: string[] | undefined;
    const announced = createRequestedWorktree(fixture.repo, "s_order", { baseRef: "HEAD", branch: "fix/order" }, {
      ...options,
      materializedWorktree: async (path) => {
        filesWhenAnnounced = execFileSync("git", ["-C", path, "ls-files", "--cached", "--others"], { encoding: "utf8" }).split("\n").filter(Boolean);
        await stampWorktreeRollbackProof(path, "token-order", options);
      },
    });
    const handle = await announced;
    assert.deepEqual(filesWhenAnnounced, []);
    assert.equal(readFileSync(join(handle.path, "a.txt"), "utf8"), "content\n", "and it ends whole");
    assert.equal(execFileSync("git", ["-C", handle.path, "status", "--porcelain"], { encoding: "utf8" }), "");
    assert.equal(execFileSync("git", ["-C", handle.path, "symbolic-ref", "HEAD"], { encoding: "utf8" }).trim(), "refs/heads/fix/order");

    execFileSync("git", ["-C", fixture.repo, "config", "filter.refuses.smudge", "false"]);
    execFileSync("git", ["-C", fixture.repo, "config", "filter.refuses.required", "true"]);
    let path = "";
    await assert.rejects(createRequestedWorktree(fixture.repo, "s_order", { baseRef: "HEAD", branch: "fix/fails" }, {
      ...options,
      materializedWorktree: async (made) => {
        path = made;
        await stampWorktreeRollbackProof(made, "token-fails", options);
      },
    }));
    assert.equal(await worktreeRollbackProofState(fixture.repo, path, "token-fails", options), "proved");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a rollback snapshot matches only while nothing at all has changed, whatever kind of change it is", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("rollback-work");
  try {
    const options = { dataDir: fixture.dataDir };
    writeFileSync(join(fixture.repo, "a.txt"), "first\n");
    writeFileSync(join(fixture.repo, ".gitignore"), "ignored.txt\n");
    execFileSync("git", ["-C", fixture.repo, "add", "a.txt", ".gitignore"]);
    execFileSync("git", ["-C", fixture.repo, "commit", "--quiet", "-m", "files"]);
    const run = (path: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-C", path, ...args],
      { encoding: "utf8", input: "" }).trim();
    const changes: Array<[string, (path: string) => void]> = [
      ["a commit", (path) => run(path, "commit", "--quiet", "--allow-empty", "-m", "a commit")],
      ["a commit then reset away, held only by the reflog", (path) => {
        run(path, "commit", "--quiet", "--allow-empty", "-m", "a commit");
        run(path, "reset", "--quiet", "--hard", "HEAD~1");
      }],
      ["a commit held only by a private ref", (path) => {
        writeFileSync(join(path, "a.txt"), "saved\n");
        run(path, "add", "a.txt");
        const commit = run(path, "commit-tree", run(path, "write-tree"), "-p", "HEAD", "-m", "saved");
        run(path, "update-ref", "refs/worktree/saved-work", commit);
        run(path, "reset", "--quiet", "--hard", "HEAD");
      }],
      ["an edit to a tracked file", (path) => writeFileSync(join(path, "a.txt"), "edited\n")],
      ["a new untracked file", (path) => writeFileSync(join(path, "notes.txt"), "notes\n")],
      ["a version only the index holds", (path) => {
        writeFileSync(join(path, "a.txt"), "staged only\n");
        run(path, "add", "a.txt");
        writeFileSync(join(path, "a.txt"), "first\n");
      }],
      ["an edit hidden by assume-unchanged", (path) => {
        run(path, "update-index", "--assume-unchanged", "a.txt");
        writeFileSync(join(path, "a.txt"), "hidden edit\n");
      }],
      ["an edit hidden by skip-worktree", (path) => {
        run(path, "update-index", "--skip-worktree", "a.txt");
        writeFileSync(join(path, "a.txt"), "hidden edit\n");
      }],
      ["a detached HEAD", (path) => run(path, "switch", "--quiet", "--detach")],
      ["another branch", (path) => run(path, "switch", "--quiet", "-c", `fix/another-${path.slice(-8)}`)],
      ["a lock", (path) => run(path, "worktree", "lock", path)],
    ];
    for (const [index, [kind, change]] of changes.entries()) {
      const { path } = await createRequestedWorktree(fixture.repo, "s_work", { baseRef: "HEAD", branch: `fix/work-${index}` }, options);
      const snapshot = await captureRollbackSnapshot(path, options);
      assert.ok(snapshot, kind);
      assert.deepEqual(await worktreeRollbackWork(path, snapshot!, options), { state: "unchanged" }, `${kind}: stable until then`);
      change(path);
      assert.equal((await worktreeRollbackWork(path, snapshot!, options)).state, "changed", kind);
    }

    const { path } = await createRequestedWorktree(fixture.repo, "s_work", { baseRef: "HEAD", branch: "fix/work-other" }, options);
    assert.deepEqual(await worktreeRollbackWork(path, undefined, options),
      { state: "changed", reason: "nothing proves what is in it is only what the runner left" }, "with nothing recorded, nothing is proved");

    // What the rule leaves out, on purpose.
    const snapshot = await captureRollbackSnapshot(path, options);
    writeFileSync(join(path, "ignored.txt"), "ignored\n");
    assert.deepEqual(await worktreeRollbackWork(path, snapshot!, options), { state: "unchanged" }, "what Git ignores is not protected");
    rmSync(join(path, "ignored.txt"));

    // Setup's own output is what the snapshot records, so it is the runner's.
    writeFileSync(join(path, "output.txt"), "from setup\n");
    const afterSetup = await captureRollbackSnapshot(path, options);
    assert.deepEqual(await worktreeRollbackWork(path, afterSetup!, options), { state: "unchanged" });

    // A flag that hides a file's contents proves nothing, even if it was there when the snapshot was taken.
    run(path, "update-index", "--assume-unchanged", "a.txt");
    assert.equal(await captureRollbackSnapshot(path, options), null);

    assert.deepEqual(await worktreeRollbackWork(join(fixture.root, "nowhere"), "anything", options), { state: "unavailable" }, "no answer is not a change");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("anything in the admin directory that cannot be read as a file proves nothing: no snapshot, and no answer", { skip: !haveGit() || process.platform === "win32" }, async () => {
  const fixture = staleMarkerFixture("rollback-symlink");
  try {
    const options = { dataDir: fixture.dataDir };
    const { path } = await createRequestedWorktree(fixture.repo, "s_link", { baseRef: "HEAD", branch: "fix/link" }, options);
    const gitDir = execFileSync("git", ["-C", path, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
    const before = await captureRollbackSnapshot(path, options);
    assert.ok(before, "Git puts nothing like that there itself, so an ordinary worktree still has a snapshot");
    for (const plant of [
      () => symlinkSync("/nowhere/one", join(gitDir, "something")),
      () => execFileSync("mkfifo", [join(gitDir, "something")]),
    ]) {
      plant();
      await assert.rejects(captureRollbackSnapshot(path, options), /cannot be read as a file/u);
      assert.deepEqual(await worktreeRollbackWork(path, before!, options), { state: "unavailable" });
      rmSync(join(gitDir, "something"));
    }
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("an admin directory that cannot be read whole gives no snapshot and no answer, never a partial digest", { skip: !haveGit() || process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const fixture = staleMarkerFixture("rollback-unreadable");
  try {
    const options = { dataDir: fixture.dataDir };
    const { path } = await createRequestedWorktree(fixture.repo, "s_unreadable", { baseRef: "HEAD", branch: "fix/unreadable" }, options);
    const gitDir = execFileSync("git", ["-C", path, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
    const snapshot = await captureRollbackSnapshot(path, options);
    const hidden = join(gitDir, "recovery-file");
    writeFileSync(hidden, "recovery\n");
    chmodSync(hidden, 0o000);
    await assert.rejects(captureRollbackSnapshot(path, options));
    assert.deepEqual(await worktreeRollbackWork(path, snapshot!, options), { state: "unavailable" });
    chmodSync(hidden, 0o644);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

// The WSL form of that digest cannot run here without a distro, but the script itself is plain sh.
test("a file's name and contents cannot be traded for another's without changing the snapshot", { skip: !haveGit() || process.platform === "win32" }, async () => {
  const fixture = staleMarkerFixture("rollback-collision");
  try {
    const options = { dataDir: fixture.dataDir };
    const { path } = await createRequestedWorktree(fixture.repo, "s_collide", { baseRef: "HEAD", branch: "fix/collide" }, options);
    const gitDir = execFileSync("git", ["-C", path, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
    writeFileSync(join(gitDir, "a"), "1\u0000file b\u00002");
    const first = await captureRollbackSnapshot(path, options);
    // The same bytes in a row, if a digest ran names and contents together: one file, or two.
    writeFileSync(join(gitDir, "a"), "1");
    writeFileSync(join(gitDir, "b"), "2");
    assert.equal((await worktreeRollbackWork(path, first!, options)).state, "changed");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("the digest script fails when it cannot read something, and flags what it cannot read as a file", { skip: !haveGit() || process.platform === "win32" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-digest-script-")));
  const listing = () => execFileSync("sh", ["-c", ADMIN_DIGEST_LISTING, "sh", root], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    writeFileSync(join(root, "HEAD"), "ref: refs/heads/x\n");
    mkdirSync(join(root, "refs"));
    writeFileSync(join(root, "refs", "saved"), "abc\n");
    const first = digestAdminListing(listing());
    assert.equal(digestAdminListing(listing()), first, "stable");

    writeFileSync(join(root, "refs", "saved"), "changed\n");
    const edited = digestAdminListing(listing());
    assert.notEqual(edited, first, "contents count");
    writeFileSync(join(root, "a b"), "same contents\n");
    const spaced = digestAdminListing(listing());
    rmSync(join(root, "a b"));
    writeFileSync(join(root, "a"), "same contents\n");
    assert.notEqual(digestAdminListing(listing()), spaced, "names count, whatever they hold");
    rmSync(join(root, "a"));

    // Round 7's collision: `a b` to `c`, and `a` to `b c`. A link is no longer described at all.
    symlinkSync("c", join(root, "a b"));
    assert.throws(() => digestAdminListing(listing()), /cannot be read as a file/u, "a link is no proof");
    rmSync(join(root, "a b"));
    symlinkSync("b c", join(root, "a"));
    assert.throws(() => digestAdminListing(listing()), /cannot be read as a file/u);
    rmSync(join(root, "a"));
    execFileSync("mkfifo", [join(root, "pipe")]);
    assert.throws(() => digestAdminListing(listing()), /cannot be read as a file/u, "and neither is anything else that is not a file");
    rmSync(join(root, "pipe"));

    if (process.getuid?.() !== 0) {
      chmodSync(join(root, "HEAD"), 0o000);
      assert.throws(listing, "an unreadable file fails the script, rather than leaving it out");
      chmodSync(join(root, "HEAD"), 0o644);
      chmodSync(join(root, "refs"), 0o000);
      assert.throws(listing, "and so does an unreadable directory");
      chmodSync(join(root, "refs"), 0o755);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a registered worktree whose index was never written, with files to check out, reads as never finished", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("never-finished");
  try {
    const options = { dataDir: fixture.dataDir };
    const empty = join(fixture.root, "empty-commit");
    execFileSync("git", ["-C", fixture.repo, "worktree", "add", "--no-checkout", "-b", "fix/empty-commit", empty]);
    assert.equal(await worktreeCheckoutNeverFinished(empty, options), false, "an empty commit has nothing to check out");
    writeFileSync(join(fixture.repo, "a.txt"), "first\n");
    execFileSync("git", ["-C", fixture.repo, "add", "a.txt"]);
    execFileSync("git", ["-C", fixture.repo, "commit", "--quiet", "-m", "a file"]);
    const unfinished = join(fixture.root, "unfinished");
    execFileSync("git", ["-C", fixture.repo, "worktree", "add", "--no-checkout", "-b", "fix/unfinished", unfinished]);
    assert.equal(await worktreeCheckoutNeverFinished(unfinished, options), true);
    execFileSync("git", ["-C", unfinished, "checkout", "--force", "HEAD"]);
    assert.equal(await worktreeCheckoutNeverFinished(unfinished, options), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a proof that cannot be read is no answer, never a missing proof", { skip: !haveGit() || process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const fixture = staleMarkerFixture("proof-unreadable");
  try {
    const options = { dataDir: fixture.dataDir };
    const handle = await createRequestedWorktree(fixture.repo, "s_proof", { baseRef: "HEAD", branch: "fix/proof" }, options);
    await stampWorktreeRollbackProof(handle.path, "token-1", options);
    const gitDir = execFileSync("git", ["-C", handle.path, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
    // Git reads an unreadable refs directory as holding nothing, and says so with success.
    for (const blocked of [join(gitDir, "refs", "worktree"), join(gitDir, "refs")]) {
      chmodSync(blocked, 0o000);
      try {
        assert.equal(execFileSync("git", ["-C", handle.path, "for-each-ref", "refs/worktree/wollipog-rollback/token-1"], { encoding: "utf8" }), "",
          "the trap: no error, no ref");
        assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "unavailable");
      } finally {
        chmodSync(blocked, 0o755);
      }
      assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "proved");
    }
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a Git refusal says nothing about a worktree still registered, so its rollback proof waits", { skip: !haveGit() }, async () => {
  const fixture = staleMarkerFixture("proof-refused");
  try {
    const options = { dataDir: fixture.dataDir };
    const handle = await createRequestedWorktree(fixture.repo, "s_proof", { baseRef: "HEAD", branch: "fix/proof" }, options);
    await stampWorktreeRollbackProof(handle.path, "token-1", options);
    const config = join(fixture.repo, ".git", "config");
    const original = readFileSync(config);
    writeFileSync(config, "[broken\n");
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "unavailable", "Git can read nothing right now");
    writeFileSync(config, original);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "proved", "and the proof was there all along");

    // Only the worktree's own link is broken: the repository still lists it, so that is no answer either.
    const marker = join(handle.path, ".git");
    const link = readFileSync(marker);
    writeFileSync(marker, "not a gitfile\n");
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "unavailable");
    writeFileSync(marker, link);
    assert.equal(await worktreeRollbackProofState(fixture.repo, handle.path, "token-1", options), "proved");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("safe discard revalidates identity after process retirement", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-safe-discard-revalidate-"));
  const dataDir = join(root, "data");
  try {
    const { repo } = initRepoWithOrigin(root);
    const handle = await createRequestedWorktree(repo, "s_safe_revalidate", {
      baseRef: "HEAD",
      branch: "fix/safe-revalidate",
    }, { dataDir });
    execFileSync("git", ["-C", handle.path, "push", "-u", "origin", handle.branch]);
    writeFileSync(join(repo, ".git", "info", "exclude"), "replacement-sentinel\n", { flag: "a" });
    const sentinel = join(handle.path, "replacement-sentinel");

    const result = await discardWorktreeIfSafe(repo, "s_safe_revalidate", {
      ...handle,
      source: "created",
    }, {
      dataDir,
      beforeRemove: async () => {
        const original = `${handle.path}.original`;
        renameSync(handle.path, original);
        cpSync(original, handle.path, { recursive: true });
        writeFileSync(sentinel, "retain replacement directory\n");
      },
    });
    assert.deepEqual(result, { removed: false, reason: "unavailable" });
    assert.equal(existsSync(sentinel), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("attach preserves a bare primary record while permitting its linked worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-attach-bare-"));
  const seed = join(root, "seed");
  const bare = join(root, "repo.git");
  const linked = join(root, "linked");
  try {
    execFileSync("git", ["init", seed]);
    execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", seed, "commit", "--allow-empty", "-m", "base"]);
    execFileSync("git", ["clone", "--bare", seed, bare]);
    execFileSync("git", ["--git-dir", bare, "worktree", "add", "-b", "fix/bare-linked", linked, "HEAD"]);

    const attached = await attachRequestedWorktree(bare, "s_bare", linked, {
      dataDir: join(root, "data"),
      allowedProjectPaths: [root],
    });
    assert.equal(attached.path, linked);
    assert.equal(attached.branch, "fix/bare-linked");
    await assert.rejects(attachRequestedWorktree(bare, "s_bare", bare, {
      dataDir: join(root, "data"),
      allowedProjectPaths: [root],
    }), /primary workspace cannot be attached/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const discardHistoryCases = [
  { proof: "changed branch", expected: { removed: false, reason: "branch_changed", checkedOutBranch: "replacement" } },
  { proof: "upstream", expected: { removed: false, reason: "unpushed" } },
  { proof: "default without upstream", expected: { removed: false, reason: "no_upstream" } },
  { proof: "archive delivery", expected: { removed: false, reason: "not_delivered" } },
] as const;

for (const { proof, expected } of discardHistoryCases) {
  test(`discard ${proof} refuses undelivered commits under rewritten history`, { skip: !haveGit() }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-discard-history-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const { repo } = initRepoWithOrigin(root);
    proofGit(repo, "remote", "set-head", "origin", "main");
    const sessionId = "s_history";
    const worktree = await createRequestedWorktree(repo, sessionId,
      { baseRef: "HEAD", branch: "feature" }, { dataDir });
    proofGit(repo, "commit", "--allow-empty", "-m", "remote tip");
    proofGit(repo, "push", "origin", "main");
    const base = proofGit(repo, "rev-parse", "origin/main");
    if (proof === "changed branch") proofGit(worktree.path, "switch", "-c", "replacement");
    if (proof === "upstream") proofGit(worktree.path, "branch", "--set-upstream-to=origin/main");
    proofGit(worktree.path, "commit", "--allow-empty", "-m", "undelivered");
    if (proof === "archive delivery") proofGit(worktree.path, "push", "-u", "origin", worktree.branch);
    const tip = proofGit(worktree.path, "rev-parse", "HEAD");
    await checkWithRewrittenHistory(repo, base, tip, async () => {
      assert.deepEqual(await discardWorktreeIfSafe(repo, sessionId, { ...worktree, source: "created" },
        { dataDir, requireDelivered: proof === "archive delivery" }), expected);
      assert.equal(existsSync(worktree.path), true);
      assert.equal(proofGit(repo, "rev-parse", `refs/heads/${proof === "changed branch" ? "replacement" : worktree.branch}`), tip);
    }, proof === "default without upstream");
  });
}

for (const hasUpstream of [false, true]) {
  test(`retained ref ${hasUpstream ? "upstream" : "default"} refuses undelivered commits under rewritten history`,
    { skip: !haveGit() }, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "wollipog-retained-history-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const { repo } = initRepoWithOrigin(root);
      proofGit(repo, "remote", "set-head", "origin", "main");
      const branch = "feature";
      const ref = `refs/heads/${branch}`;
      proofGit(repo, "switch", "-c", branch);
      proofGit(repo, "commit", "--allow-empty", "-m", "undelivered");
      const tip = proofGit(repo, "rev-parse", "HEAD");
      proofGit(repo, "switch", "main");
      if (hasUpstream) proofGit(repo, "switch", "-c", "published");
      const published = hasUpstream ? "published" : "main";
      proofGit(repo, "commit", "--allow-empty", "-m", "remote tip");
      proofGit(repo, "push", "origin", published);
      if (hasUpstream) proofGit(repo, "branch", "--set-upstream-to=origin/published", branch);
      const base = proofGit(repo, "rev-parse", `origin/${published}`);
      const reflog = execFileSync("git", ["-C", repo, "reflog", "show", "--max-count=1", "--date=raw",
        "--format=%H%x00%gD%x00%gs", ref], { encoding: "utf8" });
      const commonDir = proofGit(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const stat = statSync(join(commonDir, "logs", "refs", "heads", branch));
      const record: RetainedWorktreeRefRecord = {
        sessionId: "s_history", repoPath: repo, branch, expectedOid: tip, context: { kind: "native" },
        identityToken: createHash("sha256").update(reflog).update("\0")
          .update(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}:${stat.size}`).digest("hex"),
        reasons: ["recorded_branch"], state: "pending", armedAt: 1, createdAt: 1, updatedAt: 1,
      };
      await checkWithRewrittenHistory(repo, base, tip, async () => {
        assert.deepEqual(await reclaimRetainedWorktreeRef(record), { state: "retained", reason: "delivery_unproved" });
        assert.equal(proofGit(repo, "rev-parse", ref), tip);
      }, true);
    });
}

test("a rewritten remote tip cannot hide unshared legacy work or reset an existing session branch",
  { skip: !haveGit() }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-legacy-history-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { repo, remote } = initRepoWithOrigin(root);
    proofGit(remote, "symbolic-ref", "HEAD", "refs/heads/main");
    const sessionId = "s_history";
    const branch = `agent/${sessionId}`;
    const start = proofGit(repo, "rev-parse", "HEAD");
    proofGit(repo, "switch", "-c", branch);
    proofGit(repo, "commit", "--allow-empty", "-m", "undelivered");
    const tip = proofGit(repo, "rev-parse", "HEAD");
    proofGit(repo, "switch", "main");
    proofGit(repo, "commit", "--allow-empty", "-m", "remote tip");
    proofGit(repo, "push", "origin", "main");
    const base = proofGit(repo, "rev-parse", "origin/main");
    await checkWithRewrittenHistory(repo, base, tip, async () => {
      const worktree = await createWorktree(repo, sessionId, { dataDir: join(root, "data") });
      try {
        assert.equal(worktree.branchPreexisted, true);
        assert.equal(proofGit(worktree.path, "rev-parse", "HEAD"), tip);
        assert.equal(await worktreeHoldsUnsharedWork(worktree.path, start), true);
      } finally {
        proofGit(repo, "worktree", "remove", worktree.path);
      }
    }, true);
  });

test("archive retirement requires delivery beyond a push while preserving dirty and unpushed worktrees", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-archive-retirement-"));
  const dataDir = join(root, "data");
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const original = await createRequestedWorktree(repo, "s_archive", {
      baseRef: "HEAD", branch: "fix/original",
    }, { dataDir });
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_archive", { ...original, source: "created" },
      { dataDir, requireDelivered: true }), { removed: true });
    const pushed = await createRequestedWorktree(repo, "s_archive", {
      baseRef: "HEAD", branch: "fix/pushed-unmerged",
    }, { dataDir });
    writeFileSync(join(pushed.path, "change.txt"), "change\n");
    execFileSync("git", ["-C", pushed.path, "add", "change.txt"]);
    execFileSync("git", ["-C", pushed.path, "commit", "-m", "pushed but unmerged"]);
    execFileSync("git", ["-C", pushed.path, "push", "-u", "origin", pushed.branch]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_archive", { ...pushed, source: "created" },
      { dataDir, requireDelivered: true }), { removed: false, reason: "not_delivered" });
    assert.equal(existsSync(pushed.path), true);
    writeFileSync(join(pushed.path, "dirty.txt"), "retain\n");
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_archive", { ...pushed, source: "created" },
      { dataDir, requireDelivered: true }), { removed: false, reason: "dirty", dirtyPathsReason: 'the worktree has uncommitted changes (1 paths): "dirty.txt"' });
    rmSync(join(pushed.path, "dirty.txt"));
    writeFileSync(join(pushed.path, "later.txt"), "local\n");
    execFileSync("git", ["-C", pushed.path, "add", "later.txt"]);
    execFileSync("git", ["-C", pushed.path, "commit", "-m", "local only"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_archive", { ...pushed, source: "created" },
      { dataDir, requireDelivered: true }), { removed: false, reason: "unpushed" });
    assert.equal(existsSync(pushed.path), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive retirement retries unavailable forge proof but refuses a confirmed open pull request", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-archive-forge-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_archive_forge", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "archive forge",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const created = await manager.requestWorktree("s_archive_forge", { baseRef: "HEAD", branch: "fix/open-pr" });
    const current = store.readMeta("s_archive_forge")!;
    store.patchMeta("s_archive_forge", { worktrees: current.worktrees?.map((item) =>
      item.id === created.worktree.id
        ? { ...item, pullRequest: { url: "https://github.com/picoduck/wollipog/pull/1730",
          provider: "github" as const, state: "open" as const } }
        : item) });
    const internals = manager as unknown as {
      resolveWorktreePullRequestState: () => Promise<{ state: "open" } | null>;
    };
    internals.resolveWorktreePullRequestState = async () => null;
    await assert.rejects(manager.discardWorktree("s_archive_forge", created.worktree.path,
      { requireDelivered: true }), /forge state is temporarily unavailable/);
    internals.resolveWorktreePullRequestState = async () => ({ state: "open" });
    await assert.rejects(manager.discardWorktree("s_archive_forge", created.worktree.path,
      { requireDelivered: true }), /the linked pull request is not verified as merged/);
    assert.equal(existsSync(created.worktree.path), true);
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 0);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive retirement keeps an unlinked no-upstream worktree pending through forge outage and provider exit", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-archive-unlinked-forge-"));
  const dataDir = join(root, "data");
  const sent: RunnerToControlPlane[] = [];
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_archive_unlinked", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "archive unlinked",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager((message) => sent.push(message), () => {}, store, "runner", undefined, undefined, dataDir);
    const created = await manager.requestWorktree("s_archive_unlinked", { baseRef: "HEAD", branch: "fix/squashed" });
    writeFileSync(join(created.worktree.path, "change.txt"), "squashed elsewhere\n");
    execFileSync("git", ["-C", created.worktree.path, "add", "change.txt"]);
    execFileSync("git", ["-C", created.worktree.path, "commit", "-m", "branch head"]);
    let ineligible = false;
    let unavailable = false;
    assert.equal(await mergedWorktreePullRequestForBranch(created.worktree.path, created.worktree.branch, {
      onIneligible: () => { ineligible = true; },
      onForgeUnavailable: () => { unavailable = true; },
    }), null);
    assert.equal(ineligible, true, "a local bare origin is not a GitHub forge candidate");
    assert.equal(unavailable, false);
    await assert.rejects(manager.discardWorktree("s_archive_unlinked", created.worktree.path,
      { requireDelivered: true }), /the branch has no upstream/);
    const internals = manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
      active: Map<string, unknown>;
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
      reapWorktree: (record: WorktreeCleanupRecord) => Promise<void>;
    };
    let discoveryCalls = 0;
    internals.discoverMergedWorktreePullRequest = async (_path, _branch, options) => {
      discoveryCalls += 1;
      options.onForgeUnavailable?.();
      return null;
    };
    await assert.rejects(manager.discardWorktree("s_archive_unlinked", created.worktree.path,
      { requireDelivered: true }), /forge state is temporarily unavailable/);
    assert.equal(existsSync(created.worktree.path), true);

    const providerOwner = "runner:provider:archive-unlinked";
    assert.equal(store.acquireWorktreeLease("s_archive_unlinked", providerOwner), true);
    const activeEntry = { sessionId: "s_archive_unlinked", context: { kind: "native" },
      cwd: created.worktree.path, worktree: created.worktree, worktreeLeaseOwner: providerOwner,
      queue: [], client: { dispose: () => {} } };
    internals.active.set("s_archive_unlinked", activeEntry);
    assert.deepEqual((await manager.discardWorktree("s_archive_unlinked", created.worktree.path,
      { requireDelivered: true })).retirement, { status: "deferred", reason: "provider_active" });
    assert.equal(internals.deleteActiveSession("s_archive_unlinked", activeEntry), true);
    await waitForCondition(() => discoveryCalls >= 3,
      "deferred replay did not recheck the temporarily unavailable forge");
    assert.equal(new WorktreeCleanupJournal(dataDir).list().some((item) =>
      item.worktreeId === created.worktree.id), true,
    "forge outage must retain the durable archive intent for retry");
    assert.equal(existsSync(created.worktree.path), true);
    assert.equal(sent.filter((message) => message.type === "session_worktree_retirement_refused").length, 0);
    const headOid = execFileSync("git", ["-C", created.worktree.path, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    internals.discoverMergedWorktreePullRequest = async () => ({
      url: "https://github.com/picoduck/wollipog/pull/1730", state: "merged",
      headOid, provider: "github", kind: "pull_request",
    });
    const pending = new WorktreeCleanupJournal(dataDir).list().find((item) =>
      item.worktreeId === created.worktree.id);
    assert.ok(pending);
    await internals.reapWorktree(pending);
    await waitForCondition(() => !existsSync(created.worktree.path) &&
      new WorktreeCleanupJournal(dataDir).list().every((item) => item.worktreeId !== created.worktree.id),
    "retirement did not resume after exact merged-head proof became available");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a renamed no-upstream push retires only by exact squash-merged head proof (#3299)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-renamed-push-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_renamed_push", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "renamed push",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    // Each child commits on agent/<id>, pushes it as feat/<n>-<slug> without -u, the PR is
    // squash-merged into main, and the remote branch is deleted.
    const pullRequests: Array<{ url: string; state: string; headRefOid: string; headRefName: string }> = [];
    const deliver = async (name: string, number: number) => {
      const created = await manager!.requestWorktree("s_renamed_push",
        { baseRef: "HEAD", branch: `agent/s_renamed_${name}` });
      writeFileSync(join(created.worktree.path, `${name}.txt`), `${name}\n`);
      execFileSync("git", ["-C", created.worktree.path, "add", `${name}.txt`]);
      execFileSync("git", ["-C", created.worktree.path, "commit", "-m", name]);
      const head = execFileSync("git", ["-C", created.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const prBranch = `feat/${number}-${name}`;
      execFileSync("git", ["-C", created.worktree.path, "push", "origin", `HEAD:${prBranch}`]);
      execFileSync("git", ["-C", repo, "merge", "--squash", created.worktree.branch]);
      execFileSync("git", ["-C", repo, "commit", "-m", `${name} (#${number})`]);
      execFileSync("git", ["-C", repo, "push", "origin", "main"]);
      execFileSync("git", ["-C", repo, "push", "origin", "--delete", prBranch]);
      assert.equal(execFileSync("git", ["-C", created.worktree.path, "config", "--get", "--default", "",
        `branch.${created.worktree.branch}.remote`], { encoding: "utf8" }).trim(), "", "the push set no upstream");
      return { worktree: created.worktree, head, prBranch, number };
    };
    const explicit = await deliver("explicit", 3301);
    const deferred = await deliver("deferred", 3302);
    const periodic = await deliver("periodic", 3303);
    const unrelated = await deliver("unrelated", 3304);
    const url = (number: number) => `https://github.com/picoduck/wollipog/pull/${number}`;
    // Merged PRs that share a branch name with the kept worktree but merged a different head (#995).
    pullRequests.push(
      { url: url(3400), state: "MERGED", headRefOid: "b".repeat(40), headRefName: unrelated.worktree.branch },
      { url: url(3401), state: "MERGED", headRefOid: "c".repeat(40), headRefName: unrelated.prBranch },
    );
    const searched: string[] = [];
    (manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
    }).discoverMergedWorktreePullRequest = (path, branch, options) =>
      mergedWorktreePullRequestForBranch(path, branch, {
        ...options,
        runForgeCommand: async (_context, _command, args) => {
          searched.push(args[args.indexOf("--search") + 1]!);
          // Search noise: the forge may return unrelated merged PRs; only the exact head counts.
          return { stdout: JSON.stringify(pullRequests), stderr: "" };
        },
      });

    await assert.rejects(manager.discardWorktree("s_renamed_push", explicit.worktree.path),
      /the branch has no upstream/, "no merged PR head equals the tip yet");
    assert.equal(existsSync(explicit.worktree.path), true);
    pullRequests.push({ url: url(explicit.number), state: "MERGED", headRefOid: explicit.head, headRefName: explicit.prBranch });
    assert.equal((await manager.discardWorktree("s_renamed_push", explicit.worktree.path)).retirement.status, "removed",
      "explicit discard retires the renamed push by exact merged-head proof");
    assert.equal(existsSync(explicit.worktree.path), false);
    assert.ok(searched.includes(explicit.head), "the forge was searched by the exact local tip");

    const providerOwner = "runner:provider:renamed-deferred";
    assert.equal(store.acquireWorktreeLease("s_renamed_push", providerOwner), true);
    const activeEntry = { sessionId: "s_renamed_push", context: { kind: "native" },
      cwd: deferred.worktree.path, worktree: deferred.worktree, worktreeLeaseOwner: providerOwner,
      queue: [], client: { dispose: () => {} } };
    const internals = manager as unknown as {
      active: Map<string, unknown>;
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
    };
    internals.active.set("s_renamed_push", activeEntry);
    assert.deepEqual((await manager.discardWorktree("s_renamed_push", deferred.worktree.path)).retirement,
      { status: "deferred", reason: "provider_active" });
    pullRequests.push({ url: url(deferred.number), state: "MERGED", headRefOid: deferred.head, headRefName: deferred.prBranch });
    assert.equal(internals.deleteActiveSession("s_renamed_push", activeEntry), true);
    await waitForCondition(() => !existsSync(deferred.worktree.path),
      "deferred replay did not retire the renamed push after its exact head merged");

    pullRequests.push({ url: url(periodic.number), state: "MERGED", headRefOid: periodic.head, headRefName: periodic.prBranch });
    await manager.reconcileWorktreePullRequests();
    await waitForCondition(() => !existsSync(periodic.worktree.path),
      "periodic discovery did not retire the renamed push after its exact head merged");

    assert.equal(existsSync(unrelated.worktree.path), true,
      "same- and different-name PRs that merged a different head cannot grant deletion");
    await assert.rejects(manager.discardWorktree("s_renamed_push", unrelated.worktree.path),
      /the branch has no upstream/);
    assert.equal(existsSync(unrelated.worktree.path), true);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a takeover worktree whose tip is an earlier head of a squash-merged pull request retires by containment (#4068)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-takeover-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo, remote } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    // The configured remote names the forge repository; the local bare repository serves its Git.
    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://github.com/picoduck/wollipog.git"]);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_takeover", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "takeover",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const base = git(repo, "rev-parse", "HEAD");

    // A child takes over the orphaned pull request in a requested worktree under its own branch
    // name and pushes by URL, so neither name records an upstream.
    const prBranch = "fix/3506-orphaned";
    const takeover = (await manager.requestWorktree("s_takeover",
      { baseRef: "HEAD", branch: "agent/s_takeover" })).worktree;
    writeFileSync(join(takeover.path, "takeover.txt"), "takeover\n");
    git(takeover.path, "add", "takeover.txt");
    git(takeover.path, "commit", "-m", "takeover");
    const pushedHead = git(takeover.path, "rev-parse", "HEAD");
    git(takeover.path, "push", remote, `HEAD:refs/heads/${prBranch}`);
    assert.equal(git(takeover.path, "config", "--get", "--default", "", `branch.${takeover.branch}.remote`), "");

    // The pull request receives more commits outside this worktree, is squash-merged, and its
    // remote branch is deleted. The repository already holds the final head object locally.
    const other = join(root, "other");
    execFileSync("git", ["clone", "--quiet", "--branch", prBranch, remote, other]);
    git(other, "config", "user.email", "test@example.com");
    git(other, "config", "user.name", "Test");
    writeFileSync(join(other, "followup.txt"), "followup\n");
    git(other, "add", "followup.txt");
    git(other, "commit", "-m", "followup");
    const mergedHead = git(other, "rev-parse", "HEAD");
    git(other, "push", "--quiet", "origin", prBranch);
    git(repo, "fetch", "--quiet", remote, prBranch);
    git(other, "checkout", "--quiet", "-b", "main", "origin/main");
    git(other, "merge", "--squash", prBranch);
    git(other, "commit", "-m", "Take over the orphaned change (#3506)");
    git(other, "push", "--quiet", "origin", "main");
    git(other, "push", "--quiet", "origin", "--delete", prBranch);
    git(repo, "fetch", "--quiet", remote, "+refs/heads/main:refs/remotes/origin/main");
    assert.equal(git(repo, "merge-base", "--is-ancestor", pushedHead, mergedHead), "");
    assert.equal(git(repo, "rev-list", "--count", `origin/main..${pushedHead}`), "1", "squash merge left the tip off main");
    // Another merged pull request that shares only the base with the takeover.
    git(other, "checkout", "--quiet", "-b", "unrelated", base);
    writeFileSync(join(other, "unrelated.txt"), "unrelated\n");
    git(other, "add", "unrelated.txt");
    git(other, "commit", "-m", "unrelated");
    const unrelatedHead = git(other, "rev-parse", "HEAD");
    git(other, "push", "--quiet", "origin", "HEAD:refs/pull/3600/head");

    const url = (number: number, project = "picoduck/wollipog") => `https://github.com/${project}/pull/${number}`;
    let listed: Array<{ url: string; state: string; headRefOid: string; headRefName?: string }> = [];
    const searches: string[][] = [];
    const forge = async (_context: unknown, _command: string, args: string[]) => {
      searches.push(args);
      return { stdout: JSON.stringify(listed), stderr: "" };
    };
    const internals = manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
      probeMergedPullRequestContainment: typeof mergedPullRequestContainingHead;
      active: Map<string, unknown>;
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
    };
    internals.discoverMergedWorktreePullRequest = (path, branch, options) =>
      mergedWorktreePullRequestForBranch(path, branch, { ...options, runForgeCommand: forge });
    internals.probeMergedPullRequestContainment = (path, branch, options) =>
      mergedPullRequestContainingHead(path, branch, { ...options, runForgeCommand: forge, forgeFetchRepository: remote });
    const notContained = /worktree retained: the branch has no upstream, and the worktree tip is not the head of, or contained in, a merged pull request$/;
    const merged3506 = { url: url(3506), state: "MERGED", headRefOid: mergedHead, headRefName: prBranch };

    await assert.rejects(manager.discardWorktree("s_takeover", takeover.path), notContained,
      "no merged pull request lists the tip");
    listed = [{ ...merged3506, state: "OPEN" }];
    await assert.rejects(manager.discardWorktree("s_takeover", takeover.path), notContained,
      "an open pull request never authorizes deletion");
    listed = [merged3506];
    await assert.rejects(manager.discardWorktree("s_takeover", takeover.path),
      /worktree retained: the branch has no upstream, and the forge could not prove whether a merged pull request contains the worktree tip$/,
      "a head the forge cannot provide is unavailable proof even when the object is already local");
    listed = [{ url: url(3600), state: "MERGED", headRefOid: unrelatedHead }];
    await assert.rejects(manager.discardWorktree("s_takeover", takeover.path), notContained,
      "a merged pull request that shares only a base proves nothing");
    assert.equal(existsSync(takeover.path), true);

    // GitHub keeps the pull request's head ref after the branch is deleted.
    git(other, "push", "--quiet", "origin", `${mergedHead}:refs/pull/3506/head`);
    listed = [{ ...merged3506, url: url(3506, "someone/fork") }];
    await assert.rejects(manager.discardWorktree("s_takeover", takeover.path), notContained,
      "a pull request in another repository proves nothing");
    const diverged = (await manager.requestWorktree("s_takeover",
      { baseRef: "HEAD", branch: "agent/s_takeover_diverged" })).worktree;
    writeFileSync(join(diverged.path, "diverged.txt"), "diverged\n");
    git(diverged.path, "add", "diverged.txt");
    git(diverged.path, "commit", "-m", "diverged");
    const ahead = (await manager.requestWorktree("s_takeover",
      { baseRef: pushedHead, branch: "agent/s_takeover_ahead" })).worktree;
    writeFileSync(join(ahead.path, "ahead.txt"), "ahead\n");
    git(ahead.path, "add", "ahead.txt");
    git(ahead.path, "commit", "-m", "local only");
    listed = [merged3506];
    await assert.rejects(manager.discardWorktree("s_takeover", diverged.path), notContained,
      "a tip that shares only a base with the pull request is kept");
    // A replacement that grafts the diverged tip under the merged head is not delivery proof,
    // neither for discovery nor for safe removal handed that head directly.
    const divergedTip = git(diverged.path, "rev-parse", "HEAD");
    git(repo, "replace", "--graft", mergedHead, divergedTip);
    await assert.rejects(manager.discardWorktree("s_takeover", diverged.path), notContained);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_takeover",
      { path: diverged.path, branch: diverged.branch, source: "created" },
      { dataDir, containingMergedHead: mergedHead }), { removed: false, reason: "no_upstream" });
    git(repo, "replace", "-d", mergedHead);
    await assert.rejects(manager.discardWorktree("s_takeover", ahead.path), notContained,
      "a commit outside the merged pull request's history is kept");

    assert.equal((await manager.discardWorktree("s_takeover", takeover.path)).retirement.status, "removed",
      "explicit discard retires a tip contained in the merged pull request's head");
    assert.equal(existsSync(takeover.path), false);
    assert.ok(searches.some((args) => args.includes(pushedHead) && args.includes("github.com/picoduck/wollipog")),
      "the forge was asked about the exact tip in the remote's own repository");
    const branchExists = (branch: string) => {
      try {
        git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
        return true;
      } catch {
        return false;
      }
    };
    await waitForCondition(() => !branchExists(takeover.branch),
      "the local branch was not removed through the retained-ref path");

    const archived = (await manager.requestWorktree("s_takeover",
      { baseRef: pushedHead, branch: "agent/s_takeover_archive" })).worktree;
    assert.equal((await manager.discardWorktree("s_takeover", archived.path, { requireDelivered: true }))
      .retirement.status, "removed", "archive retirement accepts the same delivery proof");
    await waitForCondition(() => !branchExists(archived.branch), "the archived branch was not removed");

    const deferred = (await manager.requestWorktree("s_takeover",
      { baseRef: pushedHead, branch: "agent/s_takeover_deferred" })).worktree;
    const providerOwner = "runner:provider:takeover-deferred";
    assert.equal(store.acquireWorktreeLease("s_takeover", providerOwner), true);
    const activeEntry = { sessionId: "s_takeover", context: { kind: "native" },
      cwd: deferred.path, worktree: deferred, worktreeLeaseOwner: providerOwner,
      queue: [], client: { dispose: () => {} } };
    internals.active.set("s_takeover", activeEntry);
    assert.deepEqual((await manager.discardWorktree("s_takeover", deferred.path)).retirement,
      { status: "deferred", reason: "provider_active" });
    assert.equal(internals.deleteActiveSession("s_takeover", activeEntry), true);
    await waitForCondition(() => !existsSync(deferred.path) && !branchExists(deferred.branch),
      "deferred replay did not retire the contained tip");

    assert.equal(existsSync(diverged.path), true);
    assert.equal(existsSync(ahead.path), true);
    assert.equal(branchExists(diverged.branch) && branchExists(ahead.branch), true);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("merged pull request containment fails closed on every unproven input (#4068)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-containment-"));
  try {
    const { repo, remote } = initRepoWithOrigin(root);
    const forgeUrl = "https://github.com/picoduck/wollipog.git";
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git(repo, "checkout", "--quiet", "-b", "feature");
    writeFileSync(join(repo, "feature.txt"), "feature\n");
    git(repo, "add", "feature.txt");
    git(repo, "commit", "-m", "feature");
    const tip = git(repo, "rev-parse", "HEAD");
    git(repo, "push", "--quiet", "origin", `${tip}:refs/pull/7/head`);
    const listed = JSON.stringify([{ url: "https://github.com/picoduck/wollipog/pull/7", state: "MERGED", headRefOid: tip }]);
    let forgeCalls = 0;
    const answer = (stdout: string) => async () => {
      forgeCalls += 1;
      return { stdout, stderr: "" };
    };

    const served = { forgeFetchRepository: remote };
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", { ...served, runForgeCommand: answer(listed) }),
      { state: "ineligible" }, "a local path names no forge");
    assert.equal(forgeCalls, 0);
    git(repo, "remote", "set-url", "origin", forgeUrl);
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", { ...served, runForgeCommand: answer(listed) }),
      { state: "contained", url: "https://github.com/picoduck/wollipog/pull/7", headOid: tip });
    // Without the test endpoint the fetch goes to the rebuilt forge URL. A configuration rewrite of
    // it to a local path is refused by the transport allowlist, so the proof is unavailable.
    git(repo, "config", `url.${remote}.insteadOf`, forgeUrl);
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", { runForgeCommand: answer(listed) }),
      { state: "unavailable" }, "a rewritten forge endpoint outside the allowed transports proves nothing");
    git(repo, "config", "--unset", `url.${remote}.insteadOf`);
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", { ...served, runForgeCommand: answer("not json") }),
      { state: "unavailable" }, "a malformed forge answer is not a negative");
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", {
      ...served,
      runForgeCommand: async () => { throw Object.assign(new Error("gh missing"), { code: "ENOENT" }); },
    }), { state: "ineligible" });
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", {
      ...served,
      runForgeCommand: async () => { throw new Error("rate limited"); },
    }), { state: "unavailable" });
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", {
      ...served,
      runForgeCommand: async () => { throw new Error("rate limited"); },
      linkedPullRequest: { url: "https://github.com/picoduck/wollipog/pull/7", headOid: tip },
    }), { state: "contained", url: "https://github.com/picoduck/wollipog/pull/7", headOid: tip },
    "a forge-verified merged link is checked even when the search is unavailable");
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", {
      ...served,
      runForgeCommand: answer(JSON.stringify([{ url: "https://github.com/picoduck/wollipog/pull/8", state: "MERGED", headRefOid: tip }])),
    }), { state: "unavailable" }, "a pull request head the forge cannot serve proves nothing");

    // Replacement refs and a graft file cannot make a merged head appear to contain a local commit.
    git(repo, "checkout", "--quiet", "-b", "local-only", "main");
    writeFileSync(join(repo, "local-only.txt"), "local only\n");
    git(repo, "add", "local-only.txt");
    git(repo, "commit", "-m", "local only");
    const localOnly = git(repo, "rev-parse", "HEAD");
    git(repo, "replace", "--graft", tip, localOnly);
    assert.equal(git(repo, "rev-list", "--count", `${tip}..${localOnly}`), "0", "the replacement falsifies plain ancestry");
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "local-only", { ...served, runForgeCommand: answer(listed) }),
      { state: "not_contained" }, "a replacement ref is not delivery proof");
    git(repo, "replace", "-d", tip);
    writeFileSync(join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "grafts"),
      `${tip} ${localOnly}\n`);
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "local-only", { ...served, runForgeCommand: answer(listed) }),
      { state: "not_contained" }, "a graft is not delivery proof");
    rmSync(join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "grafts"));
    git(repo, "checkout", "--quiet", "feature");

    // No configured extra header survives the fetch configuration, whichever scope set it.
    git(repo, "config", "http.extraHeader", "Authorization: canary-any-host");
    git(repo, "config", "http.https://github.com/.extraHeader", "Authorization: canary-github");
    let effectiveHeaders = "";
    try {
      effectiveHeaders = execFileSync("git", ["-C", repo, ...CONTAINMENT_FETCH_GIT_CONFIG, "config", "--get-urlmatch",
        "http.extraHeader", forgeUrl], { encoding: "utf8", env: { ...process.env, ...CONTAINMENT_FETCH_GIT_ENV } }).trim();
    } catch {
      // No matching value at all is equally anonymous.
    }
    assert.equal(effectiveHeaders, "");
    assert.match(git(repo, "config", "--get-urlmatch", "http.extraHeader", forgeUrl), /canary/);
    git(repo, "config", "--unset", "http.extraHeader");
    git(repo, "config", "--unset", "http.https://github.com/.extraHeader");

    // A configured remote name never reaches Git's arguments, whatever it says.
    git(repo, "config", "branch.feature.remote", "--upload-pack=false");
    git(repo, "config", "branch.feature.merge", "refs/heads/feature");
    git(repo, "config", "remote.--upload-pack=false.url", forgeUrl);
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", { ...served, runForgeCommand: answer(listed) }),
      { state: "contained", url: "https://github.com/picoduck/wollipog/pull/7", headOid: tip });

    git(repo, "config", "branch.feature.remote", "origin");
    git(repo, "update-ref", "refs/remotes/origin/feature", tip);
    forgeCalls = 0;
    assert.deepEqual(await mergedPullRequestContainingHead(repo, "feature", { ...served, runForgeCommand: answer(listed) }),
      { state: "ineligible" }, "a live upstream keeps the upstream rule");
    assert.equal(forgeCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a retained ref is reclaimed by containment in its recorded merged pull request head (#4068)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-containing-ref-"));
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const commitOn = (branch: string, from: string, file: string) => {
      git("checkout", "--quiet", "-b", branch, from);
      writeFileSync(join(repo, file), `${file}\n`);
      git("add", file);
      git("commit", "-m", file);
      return git("rev-parse", "HEAD");
    };
    const earlier = commitOn("earlier", "main", "earlier.txt");
    const later = commitOn("later", "earlier", "later.txt");
    const sibling = commitOn("sibling", "main", "sibling.txt");
    git("checkout", "--quiet", "main");
    const record = (branch: string, expectedOid: string, containingMergedHead: string): RetainedWorktreeRefRecord => {
      const reflog = execFileSync("git", ["-C", repo, "reflog", "show", "--max-count=1", "--date=raw",
        "--format=%H%x00%gD%x00%gs", `refs/heads/${branch}`], { encoding: "utf8" });
      const commonDir = git("rev-parse", "--path-format=absolute", "--git-common-dir").replace(/[\\/]+$/u, "");
      const stat = statSync(join(commonDir, "logs", "refs", "heads", branch));
      return {
        sessionId: "s_containing_ref", repoPath: repo, context: { kind: "native" }, branch, expectedOid,
        identityToken: createHash("sha256").update(reflog).update("\0")
          .update(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}:${stat.size}`).digest("hex"),
        reasons: ["deletion_intent"], containingMergedHead, state: "pending",
        armedAt: 1, createdAt: 1, updatedAt: 1,
      };
    };
    // A replacement that grafts the sibling under the merged head does not count as delivery.
    git("replace", "--graft", later, sibling);
    assert.deepEqual(await reclaimRetainedWorktreeRef(record("sibling", sibling, later)),
      { state: "retained", reason: "delivery_unproved" });
    git("replace", "-d", later);
    assert.equal((await reclaimRetainedWorktreeRef(record("earlier", earlier, later))).reason, "deleted");
    assert.throws(() => git("rev-parse", "--verify", "--quiet", "refs/heads/earlier"));
    assert.equal(git("rev-parse", "refs/heads/sibling"), sibling);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a squash-merged GitLab merge request whose branch was deleted first still retires its worktree (#3601)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-gitlab-retire-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo, remote } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_gitlab_retire", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "gitlab retire",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const created = await manager.requestWorktree("s_gitlab_retire", { baseRef: "HEAD", branch: "agent/s_gitlab_retire" });
    const path = created.worktree.path;
    writeFileSync(join(path, "gitlab.txt"), "gitlab\n");
    execFileSync("git", ["-C", path, "add", "gitlab.txt"]);
    execFileSync("git", ["-C", path, "commit", "-m", "gitlab"]);
    const head = execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    // Pushed with tracking, squash-merged into main, then the source branch was deleted before
    // anyone retired the worktree: the configured upstream's tracking ref is gone.
    execFileSync("git", ["-C", path, "push", "-u", "origin", `HEAD:${created.worktree.branch}`]);
    execFileSync("git", ["-C", repo, "merge", "--squash", created.worktree.branch]);
    execFileSync("git", ["-C", repo, "commit", "-m", "gitlab (!7)"]);
    execFileSync("git", ["-C", repo, "push", "origin", "main"]);
    execFileSync("git", ["-C", path, "push", "origin", "--delete", created.worktree.branch]);
    // The project lives on a self-managed GitLab; pushes still reach the fixture remote.
    execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://gitlab.example.test/team/sub/repo.git"]);
    execFileSync("git", ["-C", repo, "remote", "set-url", "--push", "origin", remote]);

    const mergeRequests: unknown[] = [];
    const asked: string[] = [];
    (manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
    }).discoverMergedWorktreePullRequest = (worktreePath, branch, options) =>
      mergedWorktreePullRequestForBranch(worktreePath, branch, {
        ...options,
        runForgeCommand: async (_context, command, args) => {
          asked.push(`${command} ${args[0]}`);
          if (args[0] === "config") return { stdout: "https\n", stderr: "" };
          return { stdout: JSON.stringify(mergeRequests), stderr: "" };
        },
      });

    await assert.rejects(manager.discardWorktree("s_gitlab_retire", path), /no upstream|not delivered|unpushed/u,
      "without a merged merge request for this head the worktree is kept");
    assert.equal(existsSync(path), true);
    mergeRequests.push({ iid: 7, state: "merged", sha: head,
      web_url: "https://gitlab.example.test/team/sub/repo/-/merge_requests/7" });
    assert.equal((await manager.discardWorktree("s_gitlab_retire", path)).retirement.status, "removed",
      "the exact merged head proves delivery after the branch was deleted");
    assert.equal(existsSync(path), false);
    assert.ok(asked.includes("glab api"), "GitLab, not GitHub, was asked");
    assert.equal(asked.some((call) => call.startsWith("gh ")), false);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive retirement proves delivery of a -u pushed squash-merged worktree with a live upstream (#3299)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-archive-live-upstream-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_archive_live", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "archive live upstream",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const created = await manager.requestWorktree("s_archive_live",
      { baseRef: "HEAD", branch: "agent/s_archive_live" });
    writeFileSync(join(created.worktree.path, "change.txt"), "squashed\n");
    execFileSync("git", ["-C", created.worktree.path, "add", "change.txt"]);
    execFileSync("git", ["-C", created.worktree.path, "commit", "-m", "change"]);
    // The remote branch stays, so its tracking ref is live and publication alone is proven.
    execFileSync("git", ["-C", created.worktree.path, "push", "-u", "origin", "HEAD:feat/3305-live"]);
    execFileSync("git", ["-C", repo, "merge", "--squash", created.worktree.branch]);
    execFileSync("git", ["-C", repo, "commit", "-m", "change (#3305)"]);
    execFileSync("git", ["-C", repo, "push", "origin", "main"]);
    const head = execFileSync("git", ["-C", created.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    let forgeOutput: unknown[] = [{
      url: "https://github.com/picoduck/wollipog/pull/3399", state: "MERGED",
      headRefOid: "b".repeat(40), headRefName: "feat/3305-live",
    }];
    let forgeCalls = 0;
    (manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
    }).discoverMergedWorktreePullRequest = (path, branch, options) =>
      mergedWorktreePullRequestForBranch(path, branch, {
        ...options,
        runForgeCommand: async () => {
          forgeCalls++;
          return { stdout: JSON.stringify(forgeOutput), stderr: "" };
        },
      });
    await assert.rejects(manager.discardWorktree("s_archive_live", created.worktree.path, { requireDelivered: true }),
      /not on the default branch or a verified merged pull request/,
      "a same-name PR that merged a different head proves no delivery");
    assert.equal(forgeCalls, 1, "archive retirement probes the forge despite the live upstream");
    assert.equal(existsSync(created.worktree.path), true);
    forgeOutput = [{
      url: "https://github.com/picoduck/wollipog/pull/3305", state: "MERGED", headRefOid: head, headRefName: "feat/3305-live",
    }];
    const linkedPullRequest = () => store.readMeta("s_archive_live")?.worktrees
      ?.find((item) => item.path === created.worktree.path)?.pullRequest;

    // A proof found through a live upstream serves only the retirement that asked for it. If it
    // were persisted as the worktree's link, pull-request reconciliation could later retire a
    // pushed but undelivered successor head without any delivery check.
    writeFileSync(join(created.worktree.path, "followup.txt"), "not yet committed\n");
    await assert.rejects(manager.discardWorktree("s_archive_live", created.worktree.path, { requireDelivered: true }),
      /the worktree has uncommitted changes \(1 paths\): "followup.txt"/);
    assert.equal(linkedPullRequest(), undefined, "live-upstream delivery proof is not persisted as a link");
    execFileSync("git", ["-C", created.worktree.path, "add", "followup.txt"]);
    execFileSync("git", ["-C", created.worktree.path, "commit", "-m", "follow-up"]);
    execFileSync("git", ["-C", created.worktree.path, "push", "origin", "HEAD:feat/3305-live"]);
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(created.worktree.path), true,
      "reconciliation does not retire a pushed successor head that no merged PR delivered");
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${created.worktree.branch}`]);
    await assert.rejects(manager.discardWorktree("s_archive_live", created.worktree.path, { requireDelivered: true }),
      /not on the default branch or a verified merged pull request/,
      "the earlier merged head cannot prove delivery of its successor");
    assert.equal(existsSync(created.worktree.path), true);

    execFileSync("git", ["-C", created.worktree.path, "reset", "--hard", head]);
    execFileSync("git", ["-C", created.worktree.path, "push", "--force", "origin", "HEAD:feat/3305-live"]);
    assert.equal((await manager.discardWorktree("s_archive_live", created.worktree.path, { requireDelivered: true }))
      .retirement.status, "removed", "the exact merged head proves delivery for archive retirement");
    assert.equal(existsSync(created.worktree.path), false);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const transient of [false, true]) test(`a branch reused for a second squash-merged PR retires by that PR's exact head (#3981)${transient ? " after transient Git contention" : ""}`, { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-reused-branch-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_reused_branch", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "reused branch",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const url = (number: number) => `https://github.com/picoduck/wollipog/pull/${number}`;
    const rev = (path: string) => execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    // Commit, push the agent branch with tracking, squash-merge it into main, delete the remote
    // branch: the configured upstream's tracking ref is gone after every pull request.
    const deliverOnce = (path: string, branch: string, name: string, number: number) => {
      writeFileSync(join(path, `${name}.txt`), `${name}\n`);
      execFileSync("git", ["-C", path, "add", `${name}.txt`]);
      execFileSync("git", ["-C", path, "commit", "-m", name]);
      execFileSync("git", ["-C", path, "push", "-u", "origin", branch]);
      execFileSync("git", ["-C", repo, "merge", "--squash", branch]);
      execFileSync("git", ["-C", repo, "commit", "-m", `${name} (#${number})`]);
      execFileSync("git", ["-C", repo, "push", "origin", "main"]);
      execFileSync("git", ["-C", path, "push", "origin", "--delete", branch]);
      return rev(path);
    };
    type ForgePullRequest = {
      url: string; state: string; headRefOid: string; headRefName: string; isCrossRepository: boolean;
    };
    const pullRequests: ForgePullRequest[] = [];
    const merged = (prUrl: string, head: string, headRefName: string): ForgePullRequest =>
      ({ url: prUrl, state: "MERGED", headRefOid: head, headRefName, isCrossRepository: false });
    const deliver = async (name: string, number: number) => {
      const created = await manager!.requestWorktree("s_reused_branch",
        { baseRef: "HEAD", branch: `agent/s_reused_${name}` });
      const { path, branch } = created.worktree;
      const first = deliverOnce(path, branch, `${name}-1`, number);
      pullRequests.push(merged(url(number), first, branch));
      // The session's record links the first pull request with its forge-verified merged head.
      const meta = store.readMeta("s_reused_branch")!;
      store.patchMeta("s_reused_branch", {
        worktrees: meta.worktrees!.map((item) => item.path === path
          ? { ...item, pullRequest: { url: url(number), state: "merged" as const, headOid: first,
            provider: "github" as const, kind: "pull_request" as const } }
          : item),
      });
      // The same session resets onto the new main and delivers a follow-on change from the same
      // branch name; its second pull request is squash-merged and the remote branch deleted again.
      execFileSync("git", ["-C", path, "fetch", "origin", "main"]);
      execFileSync("git", ["-C", path, "reset", "--hard", "origin/main"]);
      const second = deliverOnce(path, branch, `${name}-2`, number + 1);
      assert.notEqual(second, first);
      assert.equal(execFileSync("git", ["-C", path, "config", "--get", `branch.${branch}.remote`], { encoding: "utf8" }).trim(),
        "origin", "the upstream stays configured while its tracking ref is gone");
      return { path, branch, first, second, secondUrl: url(number + 1) };
    };
    const explicit = await deliver("explicit", 3960);
    const archive = await deliver("archive", 3970);
    const deferred = await deliver("deferred", 3980);
    const returned = await deliver("returned", 3985);
    const kept = await deliver("kept", 3990);

    let forgeUnavailable = false;
    const searched: string[] = [];
    (manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
    }).discoverMergedWorktreePullRequest = (path, branch, options) =>
      mergedWorktreePullRequestForBranch(path, branch, {
        ...options,
        runForgeCommand: async (_context, _command, args) => {
          searched.push(args[args.indexOf("--search") + 1]!);
          if (forgeUnavailable) throw Object.assign(new Error("forge unavailable"), { code: "EFORGE" });
          return { stdout: JSON.stringify(pullRequests), stderr: "" };
        },
      });
    const linked = (path: string) => store.readMeta("s_reused_branch")?.worktrees
      ?.find((item) => item.path === path)?.pullRequest;

    // Only the first pull request is known as merged: the second head is unproven and kept.
    await assert.rejects(manager.discardWorktree("s_reused_branch", explicit.path),
      /the branch has unpushed commits/, "the earlier linked head cannot prove its successor");
    assert.equal(existsSync(explicit.path), true);
    assert.ok(searched.includes(explicit.second), "the forge was searched by the exact current tip");
    // Merged pull requests with this exact head that did not come from this branch in this
    // repository prove nothing here: another repository, a fork, or another source branch.
    for (const unrelated of [
      merged("https://github.com/someone/fork/pull/9", explicit.second, explicit.branch),
      { ...merged(url(3961), explicit.second, explicit.branch), isCrossRepository: true },
      merged(url(3962), explicit.second, "fix/someone-else"),
    ]) {
      pullRequests.push(unrelated);
      await assert.rejects(manager.discardWorktree("s_reused_branch", explicit.path),
        /the branch has unpushed commits/, `explicit discard must keep the tree for ${JSON.stringify(unrelated)}`);
      await assert.rejects(manager.discardWorktree("s_reused_branch", explicit.path, { requireDelivered: true }),
        /the branch has unpushed commits/, `archive retirement must keep the tree for ${JSON.stringify(unrelated)}`);
      assert.equal(existsSync(explicit.path), true);
      pullRequests.pop();
    }

    pullRequests.push(merged(explicit.secondUrl, explicit.second, explicit.branch));
    assert.equal((await manager.discardWorktree("s_reused_branch", explicit.path)).retirement.status, "removed",
      "explicit discard retires the tip the second merged pull request delivered");
    assert.equal(existsSync(explicit.path), false);

    // Archive retirement keeps the tree pending through a forge outage, then retires it.
    forgeUnavailable = true;
    pullRequests.push(merged(archive.secondUrl, archive.second, archive.branch));
    await assert.rejects(manager.discardWorktree("s_reused_branch", archive.path, { requireDelivered: true }),
      /forge state is temporarily unavailable/);
    assert.equal(existsSync(archive.path), true);
    forgeUnavailable = false;
    assert.equal((await manager.discardWorktree("s_reused_branch", archive.path, { requireDelivered: true }))
      .retirement.status, "removed", "archive retirement accepts the second merged pull request's head");
    assert.equal(existsSync(archive.path), false);

    // A retirement deferred by an active provider journals the stale linked head; replay re-derives
    // the proof for the current tip once the provider exits.
    const internals = manager as unknown as {
      active: Map<string, unknown>;
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
      cleanupJournal: { list: () => WorktreeCleanupRecord[]; add: (record: WorktreeCleanupRecord) => void };
    };
    const deferWhileActive = async (target: typeof deferred, owner: string) => {
      // An earlier replay releases the session lease only after its directory is already gone.
      await waitForCondition(() => store.readWorktreeLease("s_reused_branch") === null,
        "an earlier cleanup still holds the session's worktree lease");
      assert.equal(store.acquireWorktreeLease("s_reused_branch", owner), true);
      const view = store.readMeta("s_reused_branch")!.worktrees!.find((item) => item.path === target.path)!;
      const entry = { sessionId: "s_reused_branch", context: { kind: "native" },
        cwd: target.path, worktree: view, worktreeLeaseOwner: owner,
        queue: [], client: { dispose: () => {} } };
      internals.active.set("s_reused_branch", entry);
      assert.deepEqual((await manager!.discardWorktree("s_reused_branch", target.path)).retirement,
        { status: "deferred", reason: "provider_active" });
      const record = internals.cleanupJournal.list().find((item) => item.worktreePath === target.path);
      assert.equal(record?.verifiedMergedHead, target.first, "the deferral journals the linked pull request's head");
      return { entry, record: record! };
    };
    // Keep the injected pending result observable until this test drives periodic replay;
    // an unrelated warm-settle callback must not be the trigger that retries it.
    await manager.worktreePool.waitForIdle(repo);
    const deferral = await deferWhileActive(deferred, "runner:provider:reused-deferred");
    const reclaimer = manager as unknown as { reclaimRetainedWorktreeRefFn: typeof reclaimRetainedWorktreeRef };
    const realReclaim = reclaimer.reclaimRetainedWorktreeRefFn;
    let injectedPending = false;
    if (transient) reclaimer.reclaimRetainedWorktreeRefFn = (record, options) => {
      if (record.branch === deferred.branch && !injectedPending) {
        injectedPending = true;
        return Promise.resolve({ state: "pending", reason: "git_unavailable" });
      }
      return realReclaim(record, options);
    };
    pullRequests.push(merged(deferred.secondUrl, deferred.second, deferred.branch));
    assert.equal(internals.deleteActiveSession("s_reused_branch", deferral.entry), true);
    await waitForCondition(() => !existsSync(deferred.path),
      "deferred replay did not retire the tip the second merged pull request delivered");

    await manager.worktreePool.waitForIdle(repo);
    if (transient) await waitForCondition(() => new WorktreeCleanupJournal(dataDir).listRetainedRefs()
      .some((record) => record.branch === deferred.branch && record.pendingReason === "git_unavailable"),
    "the injected transient failure was not persisted for periodic recovery");
    await replayRetainedRefs(manager);

    // Directory removal and lease release precede retained-ref reclamation. That reclamation
    // locks every linked checkout's HEAD/index, including `returned`, which we reset below.
    // Terminal receipts follow lock release; drain all this session's earlier deletions too.
    await waitForCondition(() => {
      const journal = new WorktreeCleanupJournal(dataDir);
      return !journal.listRetainedRefs().some((record) => record.sessionId === "s_reused_branch") &&
        journal.retainedRefHistory().some((record) => record.sessionId === "s_reused_branch" &&
          record.branch === deferred.branch && record.state === "completed" && record.terminalReason === "deleted");
    }, "the deferred retirement's retained-ref reclamation did not finish");
    assert.throws(() => execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${deferred.branch}`]),
      "the terminal receipt agrees with Git: the deferred branch is gone");

    // A replay that already proved the later head can be fenced while the provider moves the tip
    // back to the linked pull request's head. The linked proof must replace the stale later one.
    pullRequests.push(merged(returned.secondUrl, returned.second, returned.branch));
    const returning = await deferWhileActive(returned, "runner:provider:reused-returned");
    returning.record.verifiedMergedHead = returned.second;
    internals.cleanupJournal.add(returning.record);
    execFileSync("git", ["-C", returned.path, "reset", "--hard", returned.first]);
    assert.equal(internals.deleteActiveSession("s_reused_branch", returning.entry), true);
    await waitForCondition(() => !existsSync(returned.path),
      "deferred replay did not restore the linked head's proof after the tip returned to it");

    // No merged pull request delivered this tip: every path keeps it.
    await assert.rejects(manager.discardWorktree("s_reused_branch", kept.path), /the branch has unpushed commits/);
    await assert.rejects(manager.discardWorktree("s_reused_branch", kept.path, { requireDelivered: true }),
      /the branch has unpushed commits/);
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(kept.path), true, "a tip no merged pull request delivered is kept");
    assert.equal(linked(kept.path)?.headOid, kept.first, "a successor proof is never persisted as the link");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("safe discard removes only a clean fully-pushed runner-owned worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-safe-discard-"));
  const dataDir = join(root, "data");
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const clean = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "fix/clean-pushed",
    }, { dataDir });
    execFileSync("git", ["-C", clean.path, "push", "-u", "origin", clean.branch]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...clean,
      source: "created",
    }, { dataDir }), { removed: true });
    assert.equal(existsSync(clean.path), false);
    assert.throws(() => execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${clean.branch}`]));

    const dirty = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "fix/dirty",
    }, { dataDir });
    execFileSync("git", ["-C", dirty.path, "push", "-u", "origin", dirty.branch]);
    writeFileSync(join(dirty.path, "local.txt"), "retain\n");
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...dirty,
      source: "created",
    }, { dataDir }), { removed: false, reason: "dirty", dirtyPathsReason: 'the worktree has uncommitted changes (1 paths): "local.txt"' });
    assert.equal(existsSync(dirty.path), true);

    const unpushed = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "fix/unpushed",
    }, { dataDir });
    execFileSync("git", ["-C", unpushed.path, "push", "-u", "origin", unpushed.branch]);
    writeFileSync(join(unpushed.path, "commit.txt"), "local commit\n");
    execFileSync("git", ["-C", unpushed.path, "add", "commit.txt"]);
    execFileSync("git", ["-C", unpushed.path, "commit", "-m", "local only"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...unpushed,
      source: "created",
    }, { dataDir }), { removed: false, reason: "unpushed" });
    assert.equal(existsSync(unpushed.path), true);

    const defaultContainedNoUpstream = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "fix/default-contained-no-upstream",
    }, { dataDir });
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...defaultContainedNoUpstream,
      source: "created",
    }, { dataDir }), { removed: true });
    assert.equal(existsSync(defaultContainedNoUpstream.path), false,
      "a clean unchanged branch needs no upstream when its head is contained by the default branch");
    assert.throws(() => execFileSync(
      "git",
      ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${defaultContainedNoUpstream.branch}`],
    ));

    const mismatchedMerged = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "fix/mismatched-merged-head",
    }, { dataDir });
    writeFileSync(join(mismatchedMerged.path, "local-only.txt"), "not delivered\n");
    execFileSync("git", ["-C", mismatchedMerged.path, "add", "local-only.txt"]);
    execFileSync("git", ["-C", mismatchedMerged.path, "commit", "-m", "local only"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...mismatchedMerged,
      source: "created",
    }, { dataDir, verifiedMergedHead: "0".repeat(40) }), { removed: false, reason: "unpushed" });
    assert.equal(existsSync(mismatchedMerged.path), true,
      "a merge proof for any other commit cannot authorize cleanup");
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...mismatchedMerged,
      source: "created",
    }, { dataDir, verifiedMergedHead: "not-an-oid" }), { removed: false, reason: "no_upstream" });

    const verifiedMerged = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "fix/verified-merged-head",
    }, { dataDir });
    const verifiedMergedHead = execFileSync("git", ["-C", verifiedMerged.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...verifiedMerged,
      source: "created",
    }, { dataDir, verifiedMergedHead }), { removed: true });
    assert.equal(existsSync(verifiedMerged.path), false,
      "the exact forge-verified merged head replaces only the missing upstream proof");

    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "-d"]);
    const unknownDefaultUnchanged = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/unknown-default-unchanged",
    }, { dataDir });
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...unknownDefaultUnchanged,
      source: "created",
    }, { dataDir }), { removed: false, reason: "no_upstream" },
    "an unknown default branch cannot replace missing upstream proof");

    const unknownDefault = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/unknown-default",
    }, { dataDir });
    execFileSync("git", ["-C", unknownDefault.path, "switch", "-c", "fix/unknown-default"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...unknownDefault,
      source: "created",
    }, { dataDir }), {
      removed: false,
      reason: "branch_changed",
      checkedOutBranch: "fix/unknown-default",
    }, "a changed branch is retained when the default branch cannot be proved");

    execFileSync("git", ["-C", repo, "switch", "-c", "operator/primary"]);
    const unknownDefaultMerged = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/unknown-default-merged",
    }, { dataDir });
    execFileSync("git", ["-C", unknownDefaultMerged.path, "switch", "main"]);
    const unknownDefaultMergedHead = execFileSync(
      "git", ["-C", unknownDefaultMerged.path, "rev-parse", "HEAD"], { encoding: "utf8" },
    ).trim();
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...unknownDefaultMerged,
      source: "created",
    }, { dataDir, verifiedMergedHead: unknownDefaultMergedHead }), { removed: true });
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/main"]);

    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const defaultCheckout = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/default-checkout",
    }, { dataDir });
    execFileSync("git", ["-C", defaultCheckout.path, "switch", "main"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...defaultCheckout,
      source: "created",
    }, { dataDir }), { removed: true });
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/main"]);

    const detached = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/detached",
    }, { dataDir });
    execFileSync("git", ["-C", detached.path, "checkout", "--detach"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...detached,
      source: "created",
    }, { dataDir }), { removed: false, reason: "detached_head" });

    execFileSync("git", ["-C", repo, "switch", "-c", "operator/shared"]);
    const sharedCheckout = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/shared-checkout",
    }, { dataDir });
    execFileSync("git", [
      "-C", sharedCheckout.path, "switch", "--ignore-other-worktrees", "operator/shared",
    ]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...sharedCheckout,
      source: "created",
    }, { dataDir }), { removed: true });
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/operator/shared"]);
    execFileSync("git", ["-C", repo, "switch", "operator/primary"]);

    const defaultContainedBranch = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/safe-unchanged",
    }, { dataDir });
    execFileSync("git", ["-C", defaultContainedBranch.path, "switch", "-c", "fix/safe-unchanged"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...defaultContainedBranch,
      source: "created",
    }, { dataDir }), { removed: true });
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/agent/safe-unchanged"]);
    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/safe-unchanged"],
    ));

    const drifted = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "fix/drift-original",
    }, { dataDir });
    execFileSync("git", ["-C", drifted.path, "push", "-u", "origin", drifted.branch]);
    execFileSync("git", ["-C", drifted.path, "switch", "-c", "fix/drift-replacement"]);
    writeFileSync(join(drifted.path, "replacement.txt"), "merged replacement\n");
    execFileSync("git", ["-C", drifted.path, "add", "replacement.txt"]);
    execFileSync("git", ["-C", drifted.path, "commit", "-m", "replacement work"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...drifted,
      source: "created",
    }, { dataDir }), {
      removed: false,
      reason: "branch_changed",
      checkedOutBranch: "fix/drift-replacement",
    });
    assert.equal(existsSync(drifted.path), true);
    const driftedHead = execFileSync("git", ["-C", drifted.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...drifted,
      source: "created",
    }, { dataDir, verifiedMergedHead: driftedHead }), { removed: true });
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${drifted.branch}`]);
    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/drift-replacement"],
    ));

    const missingRegistered = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/missing-registered",
    }, { dataDir });
    execFileSync("git", ["-C", missingRegistered.path, "switch", "-c", "fix/missing-registered"]);
    writeFileSync(join(missingRegistered.path, "merged.txt"), "merged work\n");
    execFileSync("git", ["-C", missingRegistered.path, "add", "merged.txt"]);
    execFileSync("git", ["-C", missingRegistered.path, "commit", "-m", "merged work"]);
    const missingRegisteredHead = execFileSync("git", ["-C", missingRegistered.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["-C", repo, "update-ref", "-d", `refs/heads/${missingRegistered.branch}`]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...missingRegistered,
      source: "created",
    }, { dataDir, verifiedMergedHead: missingRegisteredHead }), { removed: true });
    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/missing-registered"],
    ));

    const removedBeforeRetry = await createRequestedWorktree(repo, "s_safe", {
      baseRef: "HEAD",
      branch: "agent/removed-before-retry",
    }, { dataDir });
    execFileSync("git", ["-C", removedBeforeRetry.path, "push", "-u", "origin", removedBeforeRetry.branch]);
    const removedOriginal = execFileSync("git", ["-C", repo, "rev-parse", removedBeforeRetry.branch], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["-C", repo, "worktree", "remove", removedBeforeRetry.path]);
    const removedAdvanced = execFileSync(
      "git",
      ["-C", repo, "commit-tree", `${removedOriginal}^{tree}`, "-p", removedOriginal, "-m", "operator advance"],
      { encoding: "utf8" },
    ).trim();
    execFileSync("git", [
      "-C", repo, "update-ref", `refs/heads/${removedBeforeRetry.branch}`, removedAdvanced, removedOriginal,
    ]);
    execFileSync("git", ["-C", repo, "push", "origin", removedBeforeRetry.branch]);
    let missingRegistrationCleanupRan = false;
    let missingRegistrationClaimedRef = false;
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      ...removedBeforeRetry,
      source: "created",
    }, {
      dataDir,
      beforeRemove: async () => { missingRegistrationCleanupRan = true; },
      retainRefs: async () => { missingRegistrationClaimedRef = true; },
    }), { removed: true });
    assert.equal(missingRegistrationCleanupRan, true,
      "missing-registration replay still retires descendants and runs teardown");
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", removedBeforeRetry.branch], {
      encoding: "utf8",
    }).trim(), removedAdvanced, "missing-registration replay never claims the current branch generation");
    assert.equal(missingRegistrationClaimedRef, false,
      "legacy missing-registration cleanup creates no retroactive deletion intent");

    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_safe", {
      path: join(root, "operator-owned"),
      branch: "fix/not-owned",
      source: "created",
    }, { dataDir }), { removed: false, reason: "not_runner_owned" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("safe discard preserves a shared unchanged branch but deletes an exclusive one", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-safe-discard-shared-unchanged-"));
  const dataDir = join(root, "data");
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const shared = await createRequestedWorktree(repo, "s_shared_unchanged", {
      baseRef: "HEAD",
      branch: "fix/shared-unchanged",
    }, { dataDir });
    const sharedHead = execFileSync("git", ["-C", shared.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const siblingPath = join(root, "sibling");
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", siblingPath, "HEAD"]);
    execFileSync("git", [
      "-C", siblingPath, "switch", "--ignore-other-worktrees", shared.branch,
    ]);

    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_shared_unchanged", {
      ...shared,
      source: "created",
    }, { dataDir }), { removed: true });
    assert.equal(existsSync(shared.path), false);
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${shared.branch}`]);
    assert.equal(execFileSync("git", ["-C", siblingPath, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim(), shared.branch);
    assert.equal(execFileSync("git", ["-C", siblingPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(), sharedHead);

    const exclusive = await createRequestedWorktree(repo, "s_shared_unchanged", {
      baseRef: "HEAD",
      branch: "fix/exclusive-unchanged",
    }, { dataDir });
    execFileSync("git", ["-C", exclusive.path, "push", "-u", "origin", exclusive.branch]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_shared_unchanged", {
      ...exclusive,
      source: "created",
    }, { dataDir }), { removed: true });
    assert.equal(existsSync(exclusive.path), false);
    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${exclusive.branch}`],
    ));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("changed-branch discard durably hands off every preserved ref before removal", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-handoff-"));
  const dataDir = join(root, "data");
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const requested = await createRequestedWorktree(repo, "s_handoff", {
      baseRef: "HEAD",
      branch: "agent/retained-recorded",
    }, { dataDir });
    execFileSync("git", ["-C", requested.path, "switch", "-c", "fix/retained-checked-out"]);
    const head = execFileSync("git", ["-C", requested.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const sibling = join(root, "sibling");
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", sibling, "HEAD"]);
    execFileSync("git", [
      "-C", sibling, "switch", "--ignore-other-worktrees", "fix/retained-checked-out",
    ]);
    const retained: RetainedWorktreeRefCandidate[] = [];
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_handoff", {
      ...requested,
      source: "created",
    }, {
      dataDir,
      retainRefs: async (candidates) => { retained.push(...structuredClone(candidates)); },
    }), { removed: true });
    assert.equal(existsSync(requested.path), false);
    assert.deepEqual(retained.map(({ identityToken: _identityToken, ...candidate }) => candidate), [{
      branch: "agent/retained-recorded",
      expectedOid: head,
      identityProof: { stage: "capture", status: "proved", reason: "proof_recorded" },
      reasons: ["recorded_branch"],
    }, {
      branch: "fix/retained-checked-out",
      expectedOid: head,
      identityProof: { stage: "capture", status: "proved", reason: "proof_recorded" },
      reasons: ["shared_checkout"],
    }]);
    assert.ok(retained.every((candidate) => /^[a-f0-9]{64}$/u.test(candidate.identityToken ?? "")),
      "each handoff includes a reflog-generation fingerprint");

    const refused = await createRequestedWorktree(repo, "s_handoff", {
      baseRef: "HEAD",
      branch: "agent/refused-handoff",
    }, { dataDir });
    execFileSync("git", ["-C", refused.path, "switch", "-c", "fix/refused-handoff"]);
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_handoff", {
      ...refused,
      source: "created",
    }, {
      dataDir,
      retainRefs: async () => { throw new Error("injected journal failure"); },
    }), { removed: false, reason: "unavailable" });
    assert.equal(existsSync(refused.path), true,
      "worktree removal cannot outrun durable retained-ref ownership");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reflogs-disabled handoff records a bounded proof failure and retains deletion authority", {
  skip: !haveGit(),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-no-reflog-"));
  try {
    const dataDir = join(root, "data");
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "config", "core.logAllRefUpdates", "false"]);
    const requested = await createRequestedWorktree(repo, "s_no_reflog", {
      baseRef: "HEAD",
      branch: "fix/no-reflog",
    }, { dataDir });
    execFileSync("git", ["-C", requested.path, "push", "-u", "origin", requested.branch]);
    const retained: RetainedWorktreeRefCandidate[] = [];
    assert.deepEqual(await discardWorktreeIfSafe(repo, "s_no_reflog", {
      ...requested,
      source: "created",
    }, {
      dataDir,
      retainRefs: async (candidates) => { retained.push(...structuredClone(candidates)); },
    }), { removed: true });
    assert.equal(retained.length, 1);
    assert.equal(retained[0]?.identityToken, undefined);
    assert.deepEqual(retained[0]?.identityProof, {
      stage: "capture",
      status: "unavailable",
      reason: "reflogs_disabled",
    });
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/no-reflog"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-preserved branch deletion intents replay across the post-removal crash window", {
  skip: !haveGit(),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-deletion-intent-replay-"));
  const dataDir = join(root, "data");
  const sessionId = "s_deletion_intent_replay";
  let manager: SessionManager | undefined;
  let restarted: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "deletion intent",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    (manager as unknown as { discoverMergedWorktreePullRequest: () => Promise<null> })
      .discoverMergedWorktreePullRequest = async () => null;

    const crashAfterRemoval = manager as unknown as {
      discardSessionWorktreeIfSafe: typeof discardWorktreeIfSafe;
    };
    const discard = crashAfterRemoval.discardSessionWorktreeIfSafe.bind(manager);
    crashAfterRemoval.discardSessionWorktreeIfSafe = (repoPath, id, handle, options = {}) =>
      discard(repoPath, id, handle, {
        ...options,
        afterRemove: async () => { throw new Error("injected crash after worktree removal"); },
      });

    const removed = await manager.requestWorktree(sessionId, {
      baseRef: "HEAD", branch: "fix/deletion-intent-removed",
    });
    execFileSync("git", ["-C", removed.worktree.path, "push", "-u", "origin", removed.worktree.branch]);
    const removedHead = execFileSync("git", ["-C", removed.worktree.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    await assert.rejects(
      manager.discardWorktree(sessionId, removed.worktree.path),
      /Git state is unavailable or changed during cleanup/,
    );

    const recreated = await manager.requestWorktree(sessionId, {
      baseRef: "HEAD", branch: "fix/deletion-intent-recreated",
    });
    execFileSync("git", ["-C", recreated.worktree.path, "push", "-u", "origin", recreated.worktree.branch]);
    const recreatedHead = execFileSync("git", ["-C", recreated.worktree.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    await assert.rejects(
      manager.discardWorktree(sessionId, recreated.worktree.path),
      /Git state is unavailable or changed during cleanup/,
    );

    const crashedJournal = new WorktreeCleanupJournal(dataDir);
    const intents = crashedJournal.listRetainedRefs();
    assert.equal(intents.length, 2);
    assert.ok(intents.every((intent) => intent.reasons.includes("deletion_intent")));
    assert.ok(intents.every((intent) => intent.armedAt === undefined),
      "worktree removal alone does not arm a deletion generation");
    assert.ok(intents.every((intent) => /^[a-f0-9]{64}$/u.test(intent.identityToken ?? "")),
      "each intent durably captures exact reflog/file identity before removal");
    assert.equal(intents.find((intent) => intent.branch === removed.worktree.branch)?.expectedOid, removedHead);
    assert.equal(intents.find((intent) => intent.branch === recreated.worktree.branch)?.expectedOid, recreatedHead);
    assert.equal(new Set(intents.map((intent) => intent.cleanupId)).size, 2,
      "each cleanup occurrence owns an independent generation");
    assert.equal(existsSync(removed.worktree.path), false);
    assert.equal(existsSync(recreated.worktree.path), false);
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${removed.worktree.branch}`]);
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${recreated.worktree.branch}`]);

    manager.shutdownAll();
    manager = undefined;
    execFileSync("git", ["-C", repo, "update-ref", "-d", `refs/heads/${recreated.worktree.branch}`, recreatedHead]);
    execFileSync("git", ["-C", repo, "branch", recreated.worktree.branch, recreatedHead]);

    restarted = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    (restarted as unknown as { discoverMergedWorktreePullRequest: () => Promise<null> })
      .discoverMergedWorktreePullRequest = async () => null;
    restarted.reconcileStore();
    await waitForCondition(
      () => new WorktreeCleanupJournal(dataDir).list().length === 0,
      "restart replay did not finish the interrupted worktree cleanup generations",
    );
    await waitForCondition(
      () => new WorktreeCleanupJournal(dataDir).retainedRefHistory().length === 2,
      "restart replay did not persist both terminal deletion receipts",
    );

    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${removed.worktree.branch}`],
    ), "the unchanged exact generation is deleted after restart");
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", recreated.worktree.branch], {
      encoding: "utf8",
    }).trim(), recreatedHead, "a same-name same-OID recreation is retained");
    const receipts = new WorktreeCleanupJournal(dataDir).retainedRefHistory();
    assert.equal(receipts.find((receipt) => receipt.branch === removed.worktree.branch)?.terminalReason, "deleted");
    assert.equal(
      receipts.find((receipt) => receipt.branch === recreated.worktree.branch)?.terminalReason,
      "ref_changed_or_recreated",
    );
  } finally {
    manager?.shutdownAll();
    restarted?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("retained ref reclamation is exact, checkout-aware, default-safe, and idempotent", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-reclaim-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const main = execFileSync("git", ["-C", repo, "rev-parse", "main"], { encoding: "utf8" }).trim();
    const identityToken = (branch: string): string | undefined => {
      try {
        const reflog = execFileSync(
          "git",
          ["-C", repo, "reflog", "show", "--max-count=1", "--date=raw", "--format=%H%x00%gD%x00%gs", `refs/heads/${branch}`],
          { encoding: "utf8" },
        );
        const commonDir = execFileSync(
          "git",
          ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"],
          { encoding: "utf8" },
        ).trim();
        const stat = statSync(join(commonDir, "logs", "refs", "heads", ...branch.split("/")));
        const fileIdentity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}:${stat.size}`;
        return reflog
          ? createHash("sha256").update(reflog).update("\0").update(fileIdentity).digest("hex")
          : undefined;
      } catch {
        return undefined;
      }
    };
    const newCommit = (parent: string, message: string): string => execFileSync(
      "git",
      ["-C", repo, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", message],
      { encoding: "utf8" },
    ).trim();
    const record = (branch: string, expectedOid: string, extra: Partial<RetainedWorktreeRefRecord> = {}) => ({
      sessionId: "s_reclaim",
      worktreeId: `wt-${branch}`,
      repoPath: repo,
      context: { kind: "native" as const },
      branch,
      expectedOid,
      identityToken: identityToken(branch),
      reasons: ["recorded_branch" as const],
      state: "pending" as const,
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    });
    const publish = (branch: string) => {
      execFileSync("git", ["-C", repo, "branch", branch, main]);
      execFileSync("git", ["-C", repo, "push", "-u", "origin", branch]);
    };

    publish("fix/shared-retained");
    const sibling = join(root, "sibling");
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", sibling, main]);
    execFileSync("git", ["-C", sibling, "switch", "fix/shared-retained"]);
    const shared = record("fix/shared-retained", main, { reasons: ["shared_checkout"] });
    assert.deepEqual(await reclaimRetainedWorktreeRef(shared), { state: "pending", reason: "checked_out" });
    execFileSync("git", ["-C", sibling, "switch", "--detach"]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(shared), {
      state: "completed",
      reason: "deleted",
      identityProof: { stage: "reclaim", status: "proved", reason: "proof_recorded" },
    });
    assert.deepEqual(await reclaimRetainedWorktreeRef(shared), { state: "completed", reason: "already_missing" },
      "a crash after compare-and-delete is idempotently finalized");

    publish("fix/advanced-retained");
    const advanced = record("fix/advanced-retained", main);
    execFileSync("git", ["-C", repo, "update-ref", "refs/heads/fix/advanced-retained", newCommit(main, "advance")]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(advanced), {
      state: "retained", reason: "ref_changed_or_recreated",
      identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
    });

    publish("fix/recreated-retained");
    const recreated = record("fix/recreated-retained", main);
    execFileSync("git", ["-C", repo, "update-ref", "-d", "refs/heads/fix/recreated-retained", main]);
    execFileSync("git", ["-C", repo, "update-ref", "refs/heads/fix/recreated-retained", newCommit(main, "reuse")]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(recreated), {
      state: "retained", reason: "ref_changed_or_recreated",
      identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
    });

    publish("fix/same-oid-recreated-retained");
    const sameOidRecreated = record("fix/same-oid-recreated-retained", main);
    execFileSync("git", ["-C", repo, "update-ref", "-d", "refs/heads/fix/same-oid-recreated-retained", main]);
    execFileSync("git", ["-C", repo, "branch", "fix/same-oid-recreated-retained", main]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(sameOidRecreated), {
      state: "retained", reason: "ref_changed_or_recreated",
      identityProof: { stage: "reclaim", status: "changed", reason: "identity_rotated" },
    }, "same-name recreation is retained even when it points to the captured commit");

    for (const reason of [
      "reflogs_disabled",
      "unsupported_ref_storage",
      "metadata_read_failed",
      "legacy_unclassified",
    ] as const) {
      const branch = `fix/unproved-${reason.replaceAll("_", "-")}`;
      publish(branch);
      assert.deepEqual(await reclaimRetainedWorktreeRef(record(branch, main, {
        identityToken: undefined,
        identityProof: { stage: "capture", status: "unavailable", reason },
      })), {
        state: "retained",
        reason: "identity_unproved",
        identityProof: { stage: "capture", status: "unavailable", reason },
      }, `${reason} never grants deletion ownership`);
    }

    publish("fix/default-at-handoff-retained");
    execFileSync("git", ["-C", repo, "branch", "develop", main]);
    execFileSync("git", ["-C", repo, "push", "origin", "develop"]);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "develop"]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(record("fix/default-at-handoff-retained", main, {
      reasons: ["default_branch"],
    })), { state: "retained", reason: "default_branch" },
    "a ref retained as the default is never claimed after the remote default changes");
    assert.deepEqual(await reclaimRetainedWorktreeRef(record("fix/default-at-handoff-retained", main, {
      reasons: ["default_unknown"],
    })), { state: "retained", reason: "default_unproved_at_handoff" });
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);

    execFileSync("git", ["-C", repo, "branch", "fix/prefix-only/child", main]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(record("fix/prefix-only", main)), {
      state: "completed", reason: "already_missing",
    }, "a prefix-sharing child ref is not mistaken for the exact retained ref");

    publish("fix/unarmed-retained");
    const dataDir = join(root, "unarmed-data");
    const unarmed = record("fix/unarmed-retained", main, {
      sessionId: "s_unarmed",
      worktreeId: "wt-unarmed",
    });
    new WorktreeCleanupJournal(dataDir).addRetainedRef(unarmed);
    manager = new SessionManager(
      () => {},
      () => {},
      new SessionStore(join(dataDir, "sessions")),
      "runner",
      undefined,
      undefined,
      dataDir,
    );
    const privateManager = manager as unknown as {
      cleanupJournal: WorktreeCleanupJournal;
      replayRetainedRefReclaims(): Promise<void>;
    };
    await privateManager.replayRetainedRefReclaims();
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/unarmed-retained"]);
    privateManager.cleanupJournal.armRetainedRefs("s_unarmed", "wt-unarmed");
    await privateManager.replayRetainedRefReclaims();
    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/unarmed-retained"],
    ), "reclamation becomes eligible only after worktree cleanup arms the durable row");

    assert.deepEqual(await reclaimRetainedWorktreeRef(record("main", main)), {
      state: "retained", reason: "default_branch",
    });

    publish("fix/unknown-default-retained");
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "-d"]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(record("fix/unknown-default-retained", main)), {
      state: "pending", reason: "default_unknown",
    });
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);

    const undeliveredOid = newCommit(main, "undelivered");
    execFileSync("git", ["-C", repo, "update-ref", "refs/heads/fix/undelivered-retained", undeliveredOid]);
    assert.deepEqual(await reclaimRetainedWorktreeRef(record("fix/undelivered-retained", undeliveredOid)), {
      state: "retained", reason: "delivery_unproved",
    });

    assert.deepEqual(await reclaimRetainedWorktreeRef(record("fix/already-missing", main)), {
      state: "completed", reason: "already_missing",
    });

    publish("fix/racing-retained");
    const racing = record("fix/racing-retained", main);
    const racingHead = newCommit(main, "racing advance");
    assert.deepEqual(await reclaimRetainedWorktreeRef(racing, {
      beforeDelete: async () => {
        execFileSync("git", ["-C", repo, "update-ref", "refs/heads/fix/racing-retained", racingHead]);
      },
    }), {
      state: "retained",
      reason: "ref_changed_or_recreated",
      identityProof: { stage: "reclaim", status: "changed", reason: "ref_oid_changed" },
    },
    "the final object-id compare retains an advance racing deletion");
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", "fix/racing-retained"], {
      encoding: "utf8",
    }).trim(), racingHead);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed discard verifies a changed checkout and names an unproved branch", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-changed-branch-discard-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_changed_branch", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);

    const merged = await manager.requestWorktree(
      "s_changed_branch",
      { baseRef: "HEAD", branch: "agent/s_changed_branch" },
    );
    execFileSync("git", ["-C", merged.worktree.path, "switch", "-c", "fix/merged-changed-branch"]);
    writeFileSync(join(merged.worktree.path, "merged.txt"), "merged work\n");
    execFileSync("git", ["-C", merged.worktree.path, "add", "merged.txt"]);
    execFileSync("git", ["-C", merged.worktree.path, "commit", "-m", "merged work"]);
    const mergedHead = execFileSync("git", ["-C", merged.worktree.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    await manager.linkWorktreePullRequest(
      "s_changed_branch", merged.worktree.path, "https://github.com/picoduck/wollipog/pull/1318",
    );
    const linked = store.readMeta("s_changed_branch")!;
    store.patchMeta("s_changed_branch", {
      worktrees: linked.worktrees?.map((worktree) => worktree.id === merged.worktree.id
        ? { ...worktree, pullRequest: { ...worktree.pullRequest!, state: "merged" as const, headOid: mergedHead } }
        : worktree),
    });

    await manager.discardWorktree("s_changed_branch", merged.worktree.path);
    assert.equal(existsSync(merged.worktree.path), false);
    execFileSync("git", [
      "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/agent/s_changed_branch",
    ]);
    // Ref disappearance precedes the post-delete occupancy check and HEAD/index lock release.
    // Terminal receipts follow lock cleanup. Wait for both the recorded and changed branch's
    // reclamations: either can hold checkout locks after the changed ref vanishes.
    await manager.worktreePool.waitForIdle(repo);
    await replayRetainedRefs(manager);
    await waitForCondition(
      () => {
        const journal = new WorktreeCleanupJournal(dataDir);
        const belongsToDiscard = (record: RetainedWorktreeRefRecord) =>
          record.sessionId === "s_changed_branch" && record.worktreeId === merged.worktree.id;
        return !journal.listRetainedRefs().some(belongsToDiscard) &&
          journal.retainedRefHistory().some((record) => belongsToDiscard(record) &&
            record.branch === "fix/merged-changed-branch" && record.state === "completed" &&
            record.terminalReason === "deleted");
      },
      "the armed deletion intent did not finish reclaiming the changed checkout branch",
    );
    assert.throws(() => execFileSync("git", [
      "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/merged-changed-branch",
    ]));

    const unmerged = await manager.requestWorktree(
      "s_changed_branch",
      { baseRef: "HEAD", branch: "agent/s_changed_branch_unmerged" },
    );
    execFileSync("git", ["-C", unmerged.worktree.path, "switch", "-c", "fix/unmerged-changed-branch"]);
    writeFileSync(join(unmerged.worktree.path, "unmerged.txt"), "unmerged work\n");
    execFileSync("git", ["-C", unmerged.worktree.path, "add", "unmerged.txt"]);
    execFileSync("git", ["-C", unmerged.worktree.path, "commit", "-m", "unmerged work"]);
    await manager.linkWorktreePullRequest(
      "s_changed_branch", unmerged.worktree.path, "https://github.com/picoduck/wollipog/pull/1319",
    );
    await assert.rejects(
      manager.discardWorktree("s_changed_branch", unmerged.worktree.path),
      /checked out on branch "fix\/unmerged-changed-branch".*neither verified as merged nor known to be contained/u,
    );
    assert.equal(existsSync(unmerged.worktree.path), true);

    const discovered = await manager.requestWorktree(
      "s_changed_branch",
      { baseRef: "HEAD", branch: "agent/s_changed_branch_discovered" },
    );
    execFileSync("git", ["-C", discovered.worktree.path, "switch", "-c", "fix/discovered-changed-branch"]);
    writeFileSync(join(discovered.worktree.path, "discovered.txt"), "externally merged work\n");
    execFileSync("git", ["-C", discovered.worktree.path, "add", "discovered.txt"]);
    execFileSync("git", ["-C", discovered.worktree.path, "commit", "-m", "externally merged work"]);
    const discoveredHead = execFileSync("git", ["-C", discovered.worktree.path, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    let discoveryBranch: string | undefined;
    (manager as unknown as {
      discoverMergedWorktreePullRequest: (path: string, branch: string) => Promise<{
        url: string; state: "merged"; headOid: string; provider: "github"; kind: "pull_request";
      } | null>;
    }).discoverMergedWorktreePullRequest = async (path, branch) => {
      if (path !== discovered.worktree.path) return null;
      discoveryBranch = branch;
      return {
        url: "https://github.com/picoduck/wollipog/pull/1320",
        state: "merged",
        headOid: discoveredHead,
        provider: "github",
        kind: "pull_request",
      };
    };
    await manager.discardWorktree("s_changed_branch", discovered.worktree.path);
    assert.equal(discoveryBranch, "fix/discovered-changed-branch",
      "unlinked merged-PR discovery follows the branch checked out by Git");
    assert.equal(existsSync(discovered.worktree.path), false);
    execFileSync("git", [
      "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/agent/s_changed_branch_discovered",
    ]);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed retained refs survive runner restart and reclaim after a shared checkout releases", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-restart-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_retained_restart", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const selected = await manager.requestWorktree("s_retained_restart", {
      baseRef: "HEAD", branch: "agent/retained-after-switch",
    });
    execFileSync("git", ["-C", selected.worktree.path, "switch", "-c", "fix/delivered-replacement"]);
    const sibling = join(root, "sibling");
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", sibling, "HEAD"]);
    execFileSync("git", ["-C", sibling, "switch", "agent/retained-after-switch"]);

    const discarded = await manager.discardWorktree("s_retained_restart", selected.worktree.path);
    assert.deepEqual(discarded.retirement, { status: "removed" });
    assert.equal(existsSync(selected.worktree.path), false);
    await waitForCondition(
      () => new WorktreeCleanupJournal(dataDir).listRetainedRefs()[0]?.pendingReason === "checked_out",
      "the shared recorded ref was not durably marked pending",
    );
    manager.shutdownAll();
    manager = undefined;

    execFileSync("git", ["-C", sibling, "switch", "--detach"]);
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    manager.reconcileStore();
    await waitForCondition(
      () => new WorktreeCleanupJournal(dataDir).listRetainedRefs().length === 0,
      "startup replay did not finish retained-ref reclamation",
    );
    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/agent/retained-after-switch"],
    ));
    const receipt = new WorktreeCleanupJournal(dataDir).retainedRefHistory()
      .find((item) => item.branch === "agent/retained-after-switch");
    assert.equal(receipt?.state, "completed");
    assert.equal(receipt?.terminalReason, "deleted");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("existing worktree attach requires Git registration by a configured Location's repository", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-attach-wt-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  const allowed = join(root, "configured-location");
  const outside = join(root, "outside-location", "worktree");
  const existing = join(allowed, "worktree");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "fix/attach", existing]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "fix/outside", outside]);

    const attached = await attachRequestedWorktree(repo, "s_attach", existing, {
      dataDir,
      allowedProjectPaths: [allowed],
    });
    assert.equal(attached.path, existing);
    assert.equal(attached.branch, "fix/attach");
    assert.equal(attached.attached, true);
    setStatfsForTests(async () => {
      throw new Error("capacity probe must not run while attaching an existing worktree");
    });
    const reattached = await attachRequestedWorktree(repo, "s_attach", existing, {
      dataDir,
      allowedProjectPaths: [allowed],
    });
    assert.equal(reattached.path, existing);
    setStatfsForTests();
    // The repository is NOT inside the one configured Location here, and neither is `outside`, so
    // nothing ties that path to a configured project.
    await assert.rejects(
      attachRequestedWorktree(repo, "s_attach", outside, { dataDir, allowedProjectPaths: [allowed] }),
      /matched none of the runner's configured Project Locations/,
    );
    const unregistered = join(allowed, "not-registered");
    await assert.rejects(
      attachRequestedWorktree(repo, "s_attach", unregistered, { dataDir, allowedProjectPaths: [allowed] }),
      /not registered by the repository it was matched against/,
    );
    await assert.rejects(
      attachRequestedWorktree(repo, "s_attach", repo, { dataDir, allowedProjectPaths: [root] }),
      /primary workspace cannot be attached/,
    );
  } finally {
    setStatfsForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test("attach accepts a worktree the configured Location's repository registers outside every Location", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-attach-external-wt-"));
  const repo = join(root, "repo");
  const other = join(root, "other-repo");
  const dataDir = join(root, "data");
  // The issue-workflow skill's fallback layout: beside the repository, inside no Project Location.
  const beside = join(root, "repo-worktrees", "example");
  const detached = join(root, "repo-worktrees", "detached");
  const foreign = join(root, "other-repo-worktrees", "example");
  try {
    for (const path of [repo, other]) {
      execFileSync("git", ["init", path]);
      execFileSync("git", ["-C", path, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", path, "config", "user.name", "Test"]);
      execFileSync("git", ["-C", path, "commit", "--allow-empty", "-m", "base"]);
    }
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "fix/example", beside]);
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", detached]);
    execFileSync("git", ["-C", other, "worktree", "add", "-b", "fix/foreign", foreign]);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // The repository IS the only configured Project Location; its worktree is not inside one.
    const attached = await attachRequestedWorktree(repo, "s_external", beside, {
      dataDir,
      allowedProjectPaths: [repo],
    });
    assert.equal(attached.path, beside);
    assert.equal(attached.branch, "fix/example");
    assert.equal(attached.baseCommit, head);
    assert.equal(attached.attached, true);

    await assert.rejects(
      attachRequestedWorktree(repo, "s_external", detached, { dataDir, allowedProjectPaths: [repo] }),
      /detached worktree cannot be attached/,
    );
    await assert.rejects(
      attachRequestedWorktree(repo, "s_external", repo, { dataDir, allowedProjectPaths: [repo] }),
      /primary workspace cannot be attached/,
    );
    // Registration is what ties a path to a project, so a second configured repository's worktree
    // stays out of reach: this session's repository does not register it.
    const foreignRefusal = await attachRequestedWorktree(repo, "s_external", foreign, {
      dataDir,
      allowedProjectPaths: [repo, other],
    }).then(() => undefined, (error: Error) => error.message);
    assert.match(foreignRefusal ?? "", /not registered by the repository it was matched against/);
    assert.ok(foreignRefusal?.includes("repo"), `refusal names the repository: ${foreignRefusal}`);

    const absentRefusal = await attachRequestedWorktree(repo, "s_external", join(root, "repo-worktrees", "absent"), {
      dataDir,
      allowedProjectPaths: [repo],
    }).then(() => undefined, (error: Error) => error.message);
    assert.match(absentRefusal ?? "", /not registered by the repository it was matched against \(/);

    // With no Project Location covering the repository, the refusal says so rather than implying
    // the worktree itself is the problem.
    const unconfigured = await attachRequestedWorktree(repo, "s_external", beside, {
      dataDir,
      allowedProjectPaths: [],
    }).then(() => undefined, (error: Error) => error.message);
    assert.match(unconfigured ?? "", /matched none of the runner's configured Project Locations/);
    assert.ok(unconfigured?.includes("repo"), `refusal names the repository: ${unconfigured}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("attach refuses a registered path whose tree is now a different repository", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-attach-foreign-tree-"));
  const repo = join(root, "repo");
  const other = join(root, "other-repo");
  const dataDir = join(root, "data");
  const beside = join(root, "repo-worktrees", "example");
  try {
    for (const path of [repo, other]) {
      execFileSync("git", ["init", path]);
      execFileSync("git", ["-C", path, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", path, "config", "user.name", "Test"]);
      execFileSync("git", ["-C", path, "commit", "--allow-empty", "-m", "base"]);
    }
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "fix/example", beside]);

    // The registration in `repo` outlives the directory it names. Git keeps reporting the path with
    // the branch and head it recorded, and a work-tree health check at that path still passes —
    // because a DIFFERENT repository is there now. Accepting it would hand the session a repository
    // its own never registered, and bind it writable at the next launch.
    rmSync(beside, { recursive: true, force: true });
    symlinkSync(other, beside);
    assert.match(
      execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" }),
      /fix\/example/,
      "the stale registration is still advertised by the repository",
    );

    const refusal = await attachRequestedWorktree(repo, "s_foreign_tree", beside, {
      dataDir,
      allowedProjectPaths: [repo],
    }).then(() => undefined, (error: Error) => error.message);
    assert.match(refusal ?? "", /belongs to a different repository than the session/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("already-removed worktree cleanup succeeds even when creation capacity preflight fails", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-wt-low-disk-cleanup-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createWorktree(repo, "s_low_disk", { dataDir });
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", handle.path]);
    setStatfsForTests(async () => ({ bavail: 1, bsize: 1 }) as never);
    await assert.rejects(resolveWorktreeRoot({ dataDir }), /512 MiB required/);
    await removeWorktree(repo, handle, { dataDir });
  } finally {
    setStatfsForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup journal survives restart and removes records atomically", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-cleanup-journal-"));
  try {
    const record = { sessionId: "s1", repoPath: "C:\\repo", worktreePath: "C:\\data\\wt", context: { kind: "native" as const } };
    new WorktreeCleanupJournal(dataDir).add(record);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), [record]);
    new WorktreeCleanupJournal(dataDir).remove("s1");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retained ref journal survives restart and never re-arms a completed or replaced identity", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-journal-"));
  try {
    const record: RetainedWorktreeRefRecord = {
      sessionId: "s1",
      worktreeId: "wt1",
      cleanupId: "cleanup-1",
      repoPath: "/repo",
      context: { kind: "native" },
      branch: "fix/retained",
      expectedOid: "a".repeat(40),
      reasons: ["recorded_branch"],
      state: "pending",
      createdAt: 1,
      updatedAt: 1,
    };
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.addRetainedRef(record);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).listRetainedRefs(), [record]);
    journal.armRetainedRefs("s1", "other-worktree", "cleanup-1");
    assert.equal(new WorktreeCleanupJournal(dataDir).listRetainedRefs()[0]?.armedAt, undefined);
    journal.armRetainedRefs("s1", "wt1", "cleanup-1");
    const armedRecord = new WorktreeCleanupJournal(dataDir).listRetainedRefs()[0]!;
    assert.equal(typeof armedRecord.armedAt, "number");
    journal.removeUnarmedRetainedRefs("s1", "wt1", "cleanup-1");
    assert.equal(new WorktreeCleanupJournal(dataDir).listRetainedRefs().length, 1,
      "an armed ownership row is never removed as an abandoned intent");

    const changed = { ...record, expectedOid: "b".repeat(40), updatedAt: 2 };
    assert.equal(journal.addRetainedRef(changed).expectedOid, record.expectedOid,
      "a retry cannot bless an advanced or recreated ref");
    armedRecord.pendingReason = "checked_out";
    armedRecord.updatedAt = 3;
    journal.updateRetainedRef(armedRecord);
    assert.equal(new WorktreeCleanupJournal(dataDir).listRetainedRefs()[0]?.pendingReason, "checked_out");

    journal.finishRetainedRef(armedRecord, "completed", "deleted");
    journal.finishRetainedRef(armedRecord, "completed", "already_missing");
    const restarted = new WorktreeCleanupJournal(dataDir);
    assert.deepEqual(restarted.listRetainedRefs(), []);
    assert.equal(restarted.retainedRefHistory()[0]?.state, "completed");
    assert.equal(restarted.retainedRefHistory()[0]?.terminalReason, "deleted");
    assert.equal(restarted.retainedRefHistory().length, 1,
      "a stale concurrent reaper cannot replace the first terminal receipt");
    writeFileSync(join(dataDir, "worktree-retained-refs.json"), JSON.stringify([record]));
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).listRetainedRefs(), [],
      "a terminal receipt wins the crash window before pending-state removal");
    restarted.addRetainedRef(changed);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).listRetainedRefs(), [],
      "stale cleanup replay cannot re-arm a terminal generation");
    const laterGeneration = { ...changed, cleanupId: "cleanup-2", updatedAt: 4 };
    restarted.addRetainedRef(laterGeneration);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).listRetainedRefs(), [laterGeneration],
      "a later cleanup occurrence owns its ref independently of an old terminal receipt");
    restarted.removeUnarmedRetainedRefs("s1", "wt1", "cleanup-2");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).listRetainedRefs(), [],
      "an abandoned cleanup removes only its own unarmed ownership rows");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retained ref reclaims coalesce one cleanup generation without blocking independent identities", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-lanes-"));
  let manager: SessionManager | undefined;
  try {
    const logs: string[] = [];
    manager = new SessionManager(
      () => {},
      (message) => logs.push(message),
      new SessionStore(join(dataDir, "sessions")),
      "runner",
      undefined,
      undefined,
      dataDir,
    );
    (manager as unknown as { runnerOwnerHash?: string }).runnerOwnerHash = "f".repeat(64);
    const internals = manager as unknown as {
      cleanupJournal: WorktreeCleanupJournal;
      retainedRefReclaimLanes: Map<string, Promise<void>>;
      reapRetainedRef(record: RetainedWorktreeRefRecord): Promise<void>;
      reclaimRetainedRef(record: RetainedWorktreeRefRecord): ReturnType<typeof reclaimRetainedWorktreeRef>;
    };
    const record = (
      cleanupId: string,
      branch: string,
    ): RetainedWorktreeRefRecord => ({
      sessionId: "s_lanes",
      worktreeId: "wt-lanes",
      cleanupId,
      repoPath: "/repo",
      context: { kind: "native" },
      branch,
      expectedOid: "a".repeat(40),
      identityToken: "b".repeat(64),
      reasons: ["deletion_intent"],
      state: "pending",
      armedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const exact = record("cleanup-1", "fix/exact");
    const otherBranch = record("cleanup-1", "fix/other");
    const laterGeneration = record("cleanup-2", "fix/exact");
    for (const candidate of [exact, otherBranch, laterGeneration]) {
      internals.cleanupJournal.addRetainedRef(candidate);
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started: string[] = [];
    internals.reclaimRetainedRef = async (candidate) => {
      started.push(`${candidate.cleanupId}:${candidate.branch}`);
      await gate;
      if (candidate.cleanupId === "cleanup-2") {
        return { state: "completed", reason: "already_missing" };
      }
      if (candidate.branch === "fix/other") {
        return { state: "retained", reason: "delivery_unproved" };
      }
      return { state: "completed", reason: "deleted" };
    };

    const exactTriggers = Array.from({ length: 64 }, () => internals.reapRetainedRef(structuredClone(exact)));
    const independentTriggers = [
      internals.reapRetainedRef(structuredClone(otherBranch)),
      internals.reapRetainedRef(structuredClone(laterGeneration)),
    ];
    await waitForCondition(() => started.length === 3, "independent retained-ref lanes did not start");
    assert.equal(started.filter((key) => key === "cleanup-1:fix/exact").length, 1,
      "all concurrent triggers for one exact cleanup generation share one attempt");
    assert.equal(internals.retainedRefReclaimLanes.size, 3,
      "different branches and cleanup generations are independently admitted");

    release();
    await Promise.all([...exactTriggers, ...independentTriggers]);
    assert.equal(internals.retainedRefReclaimLanes.size, 0, "every successful lane is released");
    assert.deepEqual(
      internals.cleanupJournal.retainedRefHistory()
        .map((receipt) => `${receipt.cleanupId}:${receipt.branch}:${receipt.terminalReason}`)
        .sort(),
      [
        "cleanup-1:fix/exact:deleted",
        "cleanup-1:fix/other:delivery_unproved",
        "cleanup-2:fix/exact:already_missing",
      ],
      "each exact identity retains the authoritative attempt's deterministic terminal reason",
    );
    const diagnosticLogs = logs.filter((line) => line.includes("retained ref reclamation"));
    assert.equal(diagnosticLogs.length, 3);
    assert.ok(diagnosticLogs.every((line) =>
      /record=[a-f0-9]{16} generation=[a-f0-9]{16} state=/u.test(line)),
    "logs expose stable opaque coordinates");
    assert.ok(diagnosticLogs.every((line) => !line.includes("branch=")),
      "logs do not emit a dictionary-testable branch identifier");
    assert.ok(diagnosticLogs.some((line) => line.includes("state=deleted reason=deleted")));
    assert.ok(diagnosticLogs.some((line) => line.includes("state=already_absent reason=already_missing")));
    assert.ok(diagnosticLogs.some((line) => line.includes("state=retained reason=delivery_unproved")));
    assert.ok(diagnosticLogs.every((line) => !line.includes("/repo") && !line.includes("fix/")),
      "logs do not expose repository paths or branch names");
  } finally {
    manager?.shutdownAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retained-ref diagnostics prioritize actionable rows within the bounded inventory", () => {
  const base = (suffix: string): RetainedWorktreeRefRecord => ({
    sessionId: `s_${suffix}`,
    worktreeId: `wt-${suffix}`,
    cleanupId: `cleanup-${suffix}`,
    repoPath: "/private/repo",
    context: { kind: "native" },
    branch: `private/${suffix}`,
    expectedOid: "a".repeat(40),
    reasons: ["recorded_branch"],
    state: "completed",
    terminalReason: "deleted",
    identityProof: { stage: "reclaim", status: "proved", reason: "proof_recorded" },
    createdAt: 1,
    updatedAt: 1,
  });
  const history = Array.from({ length: 256 }, (_, index) => base(`deleted-${index}`));
  const retained = {
    ...base("retained"),
    state: "retained" as const,
    terminalReason: "identity_unproved" as const,
  };
  const pending = {
    ...base("pending"),
    state: "pending" as const,
    terminalReason: undefined,
    pendingReason: "checked_out" as const,
    armedAt: 1,
  };

  const diagnostics = retainedWorktreeRefDiagnostics([pending], [...history, retained], "f".repeat(64));
  assert.equal(diagnostics.records.length, 256);
  assert.equal(diagnostics.omitted, 2);
  assert.deepEqual(diagnostics.records.slice(0, 2).map((record) => record.state), ["retained", "pending"]);
});

test("retained-ref periodic replay is bounded and fair across a large mixed-arming backlog", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-fairness-"));
  let manager: SessionManager | undefined;
  try {
    manager = new SessionManager(
      () => {},
      () => {},
      new SessionStore(join(dataDir, "sessions")),
      "runner",
      undefined,
      undefined,
      dataDir,
    );
    const privateManager = (value: SessionManager) => value as unknown as {
      cleanupJournal: WorktreeCleanupJournal;
      reclaimRetainedRef(record: RetainedWorktreeRefRecord): Promise<{
        state: "pending";
        reason: "checked_out";
      }>;
      replayRetainedRefReclaims(): Promise<void>;
    };
    let internals = privateManager(manager);
    for (let index = 0; index < 8; index++) {
      internals.cleanupJournal.addRetainedRef({
        sessionId: `unarmed-${index}`,
        worktreeId: `unarmed-wt-${index}`,
        cleanupId: `unarmed-cleanup-${index}`,
        repoPath: "/repo",
        context: { kind: "native" },
        branch: `fix/unarmed-${index}`,
        expectedOid: (index + 100).toString(16).padStart(40, "0"),
        reasons: ["recorded_branch"],
        state: "pending",
        createdAt: 0,
        updatedAt: 0,
      });
    }
    for (let index = 0; index < 21; index++) {
      const record: RetainedWorktreeRefRecord = {
        sessionId: `s-${index.toString().padStart(2, "0")}`,
        worktreeId: `wt-${index}`,
        cleanupId: `cleanup-${index}`,
        repoPath: "/repo",
        context: { kind: "native" },
        branch: `fix/pending-${index}`,
        expectedOid: index.toString(16).padStart(40, "0"),
        reasons: ["recorded_branch"],
        state: "pending",
        pendingReason: "checked_out",
        armedAt: 1,
        ...(index === 0 ? { lastAttemptAt: Number.MAX_SAFE_INTEGER } : {}),
        createdAt: 1,
        updatedAt: 1,
      };
      internals.cleanupJournal.addRetainedRef(record);
    }
    const attempts: string[] = [];
    internals.reclaimRetainedRef = async (record) => {
      attempts.push(record.cleanupId!);
      return { state: "pending", reason: "checked_out" };
    };

    const runPass = async () => {
      const before = attempts.length;
      await internals.replayRetainedRefReclaims();
      return attempts.length - before;
    };
    const passSizes: number[] = [];
    for (let pass = 0; pass < 3; pass++) {
      passSizes.push(await runPass());
      if (pass === 2) break;
      manager.shutdownAll();
      manager = new SessionManager(
        () => {},
        () => {},
        new SessionStore(join(dataDir, "sessions")),
        "runner",
        undefined,
        undefined,
        dataDir,
      );
      internals = privateManager(manager);
      internals.reclaimRetainedRef = async (record) => {
        attempts.push(record.cleanupId!);
        return { state: "pending", reason: "checked_out" };
      };
    }

    assert.deepEqual(passSizes, [8, 8, 8],
      "each restarted trigger admits at most eight armed rows");
    assert.equal(new Set(attempts.slice(0, 21)).size, 21,
      "durable admission reaches every row across repeated restarts and a future attempt timestamp");
    assert.equal(new Set(attempts).size, 21,
      "a complete cycle reaches every row before repeatedly pending records can starve the tail");
    assert.equal(internals.cleanupJournal.listRetainedRefs().length, 29,
      "capacity and retry policy never retire unresolved ownership evidence");
  } finally {
    manager?.shutdownAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retained-ref logs are suppressed without an owner-scoped salt", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-no-log-salt-"));
  let manager: SessionManager | undefined;
  try {
    const logs: string[] = [];
    manager = new SessionManager(
      () => {},
      (message) => logs.push(message),
      new SessionStore(join(dataDir, "sessions")),
      "runner",
      undefined,
      undefined,
      dataDir,
    );
    const internals = manager as unknown as {
      logRetainedRefState(record: RetainedWorktreeRefRecord): void;
    };
    internals.logRetainedRefState({
      sessionId: "s_secret",
      repoPath: "/private/repo",
      context: { kind: "native" },
      branch: "private/customer",
      expectedOid: "a".repeat(40),
      reasons: ["recorded_branch"],
      state: "pending",
      createdAt: 1,
      updatedAt: 1,
    });
    assert.deepEqual(logs, []);
  } finally {
    manager?.shutdownAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("failed retained ref lanes release and later triggers reload the durable row", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-lane-retry-"));
  let manager: SessionManager | undefined;
  try {
    manager = new SessionManager(
      () => {},
      () => {},
      new SessionStore(join(dataDir, "sessions")),
      "runner",
      undefined,
      undefined,
      dataDir,
    );
    const internals = manager as unknown as {
      cleanupJournal: WorktreeCleanupJournal;
      retainedRefReclaimLanes: Map<string, Promise<void>>;
      reapRetainedRef(record: RetainedWorktreeRefRecord): Promise<void>;
      reclaimRetainedRef(record: RetainedWorktreeRefRecord): ReturnType<typeof reclaimRetainedWorktreeRef>;
    };
    const record: RetainedWorktreeRefRecord = {
      sessionId: "s_retry_lane",
      worktreeId: "wt-retry-lane",
      cleanupId: "cleanup-retry-lane",
      repoPath: "/repo",
      context: { kind: "native" },
      branch: "fix/retry-lane",
      expectedOid: "a".repeat(40),
      identityToken: "b".repeat(64),
      reasons: ["deletion_intent"],
      state: "pending",
      armedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    internals.cleanupJournal.addRetainedRef(record);
    const observed: RetainedWorktreeRefRecord[] = [];
    let attempts = 0;
    internals.reclaimRetainedRef = async (candidate) => {
      attempts++;
      observed.push(structuredClone(candidate));
      if (attempts === 1) throw new Error("injected reclaim failure");
      return { state: "completed", reason: "deleted" };
    };

    const first = internals.reapRetainedRef(structuredClone(record));
    const coalesced = internals.reapRetainedRef(structuredClone(record));
    assert.equal(first, coalesced, "concurrent callers receive the exact same in-flight attempt");
    const failed = await Promise.allSettled([first, coalesced]);
    assert.ok(failed.every((result) => result.status === "rejected"));
    assert.equal(attempts, 1);
    assert.equal(internals.retainedRefReclaimLanes.size, 0, "a rejected attempt releases its lane");

    const latest = internals.cleanupJournal.currentRetainedRef(record)!;
    latest.pendingReason = "checked_out";
    latest.updatedAt = 99;
    internals.cleanupJournal.updateRetainedRef(latest);
    await internals.reapRetainedRef(structuredClone(record));
    assert.equal(attempts, 2, "a later trigger retries after failure");
    assert.equal(observed[1]?.pendingReason, "checked_out");
    assert.equal(observed[1]?.updatedAt, 99,
      "the retry uses the latest durable row instead of its stale scheduled snapshot");
    assert.equal(internals.retainedRefReclaimLanes.size, 0, "the successful retry releases its lane");
    assert.equal(internals.cleanupJournal.retainedRefHistory()[0]?.terminalReason, "deleted");
  } finally {
    manager?.shutdownAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retained ref pending updates roll back in memory when their durable write fails", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-update-rollback-"));
  try {
    const record: RetainedWorktreeRefRecord = {
      sessionId: "s1",
      worktreeId: "wt1",
      cleanupId: "cleanup-1",
      repoPath: "/repo",
      context: { kind: "native" },
      branch: "fix/retained",
      expectedOid: "a".repeat(40),
      reasons: ["recorded_branch"],
      state: "pending",
      armedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.addRetainedRef(record);
    const internals = journal as unknown as {
      flushRetainedRefs(): void;
    };
    internals.flushRetainedRefs = () => { throw new Error("injected pending update ENOSPC"); };
    assert.throws(
      () => journal.updateRetainedRef({ ...record, pendingReason: "checked_out", updatedAt: 2 }),
      /injected pending update ENOSPC/,
    );
    assert.equal(journal.currentRetainedRef(record)?.pendingReason, undefined,
      "failed persistence cannot make an in-memory state look durable to a later trigger");
    assert.equal(journal.currentRetainedRef(record)?.updatedAt, 1);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retained ref terminal persistence rolls back a failed pending-row write", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-terminal-pending-"));
  try {
    const record: RetainedWorktreeRefRecord = {
      sessionId: "s1",
      worktreeId: "wt1",
      cleanupId: "cleanup-1",
      repoPath: "/repo",
      context: { kind: "native" },
      branch: "fix/retained",
      expectedOid: "a".repeat(40),
      reasons: ["recorded_branch"],
      state: "pending",
      armedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.addRetainedRef(record);
    const internals = journal as unknown as {
      flushFile(path: string, records: unknown[]): void;
    };
    const flushFile = internals.flushFile.bind(journal);
    let failPendingWrite = true;
    internals.flushFile = (path, records) => {
      if (failPendingWrite && path === join(dataDir, "worktree-retained-refs.json")) {
        throw new Error("injected pending-row write failure");
      }
      flushFile(path, records);
    };

    assert.throws(
      () => journal.finishRetainedRef(record, "completed", "deleted"),
      /injected pending-row write failure/,
    );
    assert.equal(journal.listRetainedRefs().length, 1,
      "the in-memory pending row rolls back when its durable removal fails");
    assert.equal(JSON.parse(readFileSync(join(dataDir, "worktree-retained-refs.json"), "utf8")).length, 1,
      "the durable pending row remains until its terminal receipt is safely stored");
    assert.equal(journal.retainedRefHistory()[0]?.terminalReason, "deleted");

    failPendingWrite = false;
    assert.equal(journal.resumeRetainedRefCompletion(record), true);
    journal.finishRetainedRef(record, "completed", "already_missing");
    assert.equal(journal.listRetainedRefs().length, 0);
    assert.equal(journal.retainedRefHistory().length, 1);
    assert.equal(journal.retainedRefHistory()[0]?.terminalReason, "deleted",
      "a later stale result cannot replace the first terminal reason");
    assert.equal(new WorktreeCleanupJournal(dataDir).listRetainedRefs().length, 0,
      "the same-process retry durably removes the pending row");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("same-process retained ref sweeps retry failed terminal history without deleting again", {
  skip: !haveGit(),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-terminal-retry-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const main = execFileSync("git", ["-C", repo, "rev-parse", "main"], { encoding: "utf8" }).trim();
    const branch = "fix/retry-terminal-history";
    execFileSync("git", ["-C", repo, "branch", branch, main]);
    execFileSync("git", ["-C", repo, "push", "-u", "origin", branch]);
    const reflog = execFileSync(
      "git",
      ["-C", repo, "reflog", "show", "--max-count=1", "--date=raw", "--format=%H%x00%gD%x00%gs", `refs/heads/${branch}`],
      { encoding: "utf8" },
    );
    const commonDir = execFileSync(
      "git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" },
    ).trim();
    const refLogStat = statSync(join(commonDir, "logs", "refs", "heads", ...branch.split("/")));
    const fileIdentity = `${refLogStat.dev}:${refLogStat.ino}:${refLogStat.birthtimeMs}:${refLogStat.ctimeMs}:${refLogStat.size}`;
    const record: RetainedWorktreeRefRecord = {
      sessionId: "s_retry",
      worktreeId: "wt-retry",
      cleanupId: "cleanup-retry",
      repoPath: repo,
      context: { kind: "native" },
      branch,
      expectedOid: main,
      identityToken: createHash("sha256").update(reflog).update("\0").update(fileIdentity).digest("hex"),
      reasons: ["recorded_branch"],
      state: "pending",
      armedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const logs: string[] = [];
    manager = new SessionManager(
      () => {},
      (message) => logs.push(message),
      new SessionStore(join(dataDir, "sessions")),
      "runner",
      undefined,
      undefined,
      dataDir,
    );
    const privateManager = manager as unknown as {
      cleanupJournal: WorktreeCleanupJournal;
      replayRetainedRefReclaims(): Promise<void>;
    };
    privateManager.cleanupJournal.addRetainedRef(record);
    const journalInternals = privateManager.cleanupJournal as unknown as {
      flushFile(path: string, records: unknown[]): void;
    };
    const flushFile = journalInternals.flushFile.bind(privateManager.cleanupJournal);
    let remainingHistoryFailures = 2;
    let historyAttempts = 0;
    journalInternals.flushFile = (path, records) => {
      if (path === join(dataDir, "worktree-retained-ref-history.json")) {
        historyAttempts++;
        if (remainingHistoryFailures-- > 0) throw new Error("injected terminal history ENOSPC");
      }
      flushFile(path, records);
    };

    await privateManager.replayRetainedRefReclaims();
    assert.throws(() => execFileSync(
      "git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    ), "the compare-and-delete completes before terminal history persistence fails");
    assert.equal(privateManager.cleanupJournal.listRetainedRefs().length, 1);
    assert.equal(new WorktreeCleanupJournal(dataDir).listRetainedRefs().length, 1,
      "a history failure leaves the durable pending row available to the same process and restart recovery");
    assert.equal(privateManager.cleanupJournal.retainedRefHistory().length, 0,
      "a failed history write rolls back the in-memory terminal map");

    const recreatedHead = execFileSync(
      "git", ["-C", repo, "commit-tree", `${main}^{tree}`, "-p", main, "-m", "recreated"], { encoding: "utf8" },
    ).trim();
    execFileSync("git", ["-C", repo, "update-ref", `refs/heads/${branch}`, recreatedHead]);
    await privateManager.replayRetainedRefReclaims();
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", branch], { encoding: "utf8" }).trim(), recreatedHead,
      "a terminal-persistence retry never repeats deletion against a recreated ref");
    assert.equal(historyAttempts, 2, "each maintenance sweep makes at most one persistence attempt");
    assert.equal(logs.filter((line) =>
      line.includes("needs retry after durable state update")).length, 2,
    "every failed bounded sweep emits a sanitized operator-visible diagnostic");
    assert.equal(logs.some((line) => line.includes("injected terminal history ENOSPC")), false,
      "raw persistence diagnostics never reach runner logs");

    await privateManager.replayRetainedRefReclaims();
    assert.equal(historyAttempts, 3);
    assert.equal(privateManager.cleanupJournal.listRetainedRefs().length, 0);
    assert.equal(privateManager.cleanupJournal.retainedRefHistory()[0]?.terminalReason, "deleted",
      "storage recovery preserves the first terminal authority rather than recording already_missing");
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", branch], { encoding: "utf8" }).trim(), recreatedHead);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pending retained ref terminals survive bounded history eviction until the second write succeeds", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-retained-ref-terminal-cap-"));
  try {
    const record = (index: number): RetainedWorktreeRefRecord => ({
      sessionId: "s1",
      worktreeId: `wt-${index}`,
      cleanupId: `cleanup-${index}`,
      repoPath: "/repo",
      context: { kind: "native" },
      branch: `fix/retained-${index}`,
      expectedOid: index.toString(16).padStart(40, "0"),
      reasons: ["recorded_branch"],
      state: "pending",
      armedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const journal = new WorktreeCleanupJournal(dataDir);
    const first = record(1);
    journal.addRetainedRef(first);
    const internals = journal as unknown as {
      flushFile(path: string, records: unknown[]): void;
    };
    const pendingPath = join(dataDir, "worktree-retained-refs.json");
    let failPendingWrite = true;
    internals.flushFile = (path) => {
      if (failPendingWrite && path === pendingPath) throw new Error("injected pending-row ENOSPC");
    };

    assert.throws(
      () => journal.finishRetainedRef(first, "completed", "deleted"),
      /injected pending-row ENOSPC/,
    );
    for (let index = 2; index <= 257; index++) {
      const later = record(index);
      failPendingWrite = false;
      journal.addRetainedRef(later);
      failPendingWrite = true;
      assert.throws(
        () => journal.finishRetainedRef(later, "completed", "already_missing"),
        /injected pending-row ENOSPC/,
      );
    }
    assert.equal(journal.retainedRefHistory().length, 256, "durable terminal history remains bounded");
    assert.equal(journal.retainedRefHistory().some((item) => item.cleanupId === first.cleanupId), false,
      "the oldest receipt is evicted from the bounded history map");

    failPendingWrite = false;
    assert.equal(journal.resumeRetainedRefCompletion(first), true,
      "the process-local retry slot retains first-terminal authority past history eviction");
    const restored = journal.retainedRefHistory().find((item) => item.cleanupId === first.cleanupId);
    assert.equal(restored?.terminalReason, "deleted");
    assert.equal(journal.listRetainedRefs().some((item) => item.cleanupId === first.cleanupId), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cleanup journal retains a bounded completed teardown receipt", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wollipog-cleanup-history-"));
  try {
    const record = {
      sessionId: "s1",
      worktreeId: "one",
      repoPath: "/repo",
      worktreePath: "/data/wt",
      context: { kind: "native" as const },
      trigger: "session_delete" as const,
      removalMode: "force" as const,
      teardown: {
        status: "completed_with_failures" as const,
        configHash: "hash",
        attemptId: "attempt",
        startedAt: 1,
        completedAt: 2,
        steps: [{
          name: "Stop",
          status: "failed" as const,
          optional: false,
          startedAt: 1,
          durationMs: 1,
          error: "failed",
          stdout: "out",
          stderr: "err",
        }],
      },
    };
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.add(record);
    journal.complete(record);
    const restarted = new WorktreeCleanupJournal(dataDir);
    assert.deepEqual(restarted.list(), []);
    assert.equal(restarted.history()[0]?.trigger, "session_delete");
    assert.equal(restarted.history()[0]?.teardown?.steps[0]?.stderr, "err");
    assert.equal(typeof restarted.history()[0]?.completedAt, "number");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("startup cleanup replays frozen teardown before removing an orphaned worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-startup-teardown-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const handle = await createWorktree(repo, "s_startup_cleanup", { dataDir });
    const marker = join(repo, "startup-teardown.txt");
    const record = {
      sessionId: "s_startup_cleanup",
      worktreeId: "legacy",
      repoPath: repo,
      worktreePath: handle.path,
      context: { kind: "native" as const },
      branch: handle.branch,
      source: "legacy" as const,
      trigger: "session_delete" as const,
      removalMode: "force" as const,
      hooks: {
        configHash: "trusted-config",
        environment: { MARKER: "${WOLLIPOG_PRIMARY_CHECKOUT}/startup-teardown.txt" },
        teardown: [{
          name: "Startup Teardown",
          command: [process.execPath, "-e", "require('fs').writeFileSync(process.env.MARKER,'done')"] as [string, ...string[]],
          timeoutSeconds: 10,
          optional: false,
        }],
      },
      createdAt: Date.now(),
    };
    new WorktreeCleanupJournal(dataDir).add(record);
    const store = new SessionStore(join(dataDir, "sessions"));
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    manager.setWorktreeShellRetirement(async () => {});
    manager.reconcileStore();
    await waitForCondition(() => !existsSync(handle.path), "startup cleanup did not remove the orphaned worktree");
    await waitForCondition(
      () => new WorktreeCleanupJournal(dataDir).list().length === 0,
      "startup cleanup did not complete its durable receipt",
    );
    assert.equal(readFileSync(marker, "utf8"), "done");
    const receipt = new WorktreeCleanupJournal(dataDir).history()[0];
    assert.equal(receipt?.teardown?.status, "completed");
    assert.equal(receipt?.teardown?.steps[0]?.status, "completed");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup resumes safe cleanup for a live session without deleting its checkpoint refs", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-startup-safe-cleanup-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const sessionId = "s_startup_safe_cleanup";
    const handle = await createWorktree(repo, sessionId, { dataDir });
    execFileSync("git", ["-C", handle.path, "push", "-u", "origin", handle.branch]);
    const checkpointRef = `refs/wollipog/${sessionId}/turn-1`;
    execFileSync("git", ["-C", repo, "update-ref", checkpointRef, "HEAD"]);
    const replayedMarker = join(repo, "ambiguous-replayed.txt");
    const continuedMarker = join(repo, "teardown-continued.txt");
    const teardown = [
      {
        name: "Ambiguous",
        command: [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1],'replayed')", replayedMarker] as [string, ...string[]],
        timeoutSeconds: 10,
        optional: false,
      },
      {
        name: "Continue",
        command: [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1],'continued')", continuedMarker] as [string, ...string[]],
        timeoutSeconds: 10,
        optional: false,
      },
    ];
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: handle.path, worktreeBranch: handle.branch,
      worktrees: [{ id: "legacy", path: handle.path, branch: handle.branch, source: "legacy" }],
      worktreeHooks: { legacy: { configHash: "trusted-config", environment: {}, teardown } },
      driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      agentSessionId: null, status: "stopped", title: "safe replay", config: {}, tokensIn: 0,
      tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    });
    const now = Date.now();
    new WorktreeCleanupJournal(dataDir).add({
      sessionId,
      worktreeId: "legacy",
      repoPath: repo,
      worktreePath: handle.path,
      context: { kind: "native" },
      branch: handle.branch,
      source: "legacy",
      trigger: "explicit_discard",
      removalMode: "safe",
      hooks: { configHash: "trusted-config", environment: {}, teardown },
      processTerminationStartedAt: now - 100,
      processesTerminatedAt: now - 50,
      teardown: {
        status: "running",
        configHash: "trusted-config",
        attemptId: "interrupted-attempt",
        startedAt: now - 50,
        steps: [{
          name: "Ambiguous", status: "running", optional: false, startedAt: now - 25,
          stdout: "partial", stderr: "",
        }],
      },
      createdAt: now - 100,
    });

    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    manager.setWorktreeShellRetirement(async () => {});
    manager.reconcileStore();
    await waitForCondition(() => !existsSync(handle.path), "safe startup cleanup did not remove the worktree");
    await waitForCondition(
      () => new WorktreeCleanupJournal(dataDir).list().length === 0,
      "safe startup cleanup did not complete its durable receipt",
    );
    assert.equal(existsSync(replayedMarker), false, "a crash-mid-step teardown command is never replayed");
    assert.equal(readFileSync(continuedMarker, "utf8"), "continued");
    const receipt = new WorktreeCleanupJournal(dataDir).history()[0];
    assert.deepEqual(receipt?.teardown?.steps.map((step) => step.status), ["uncertain", "completed"]);
    assert.equal(store.readMeta(sessionId)?.worktreePath, null);
    assert.deepEqual(store.readMeta(sessionId)?.worktrees, []);
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", checkpointRef]);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed requested-worktree creation preserves the live session's checkpoint refs", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-create-rollback-refs-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const sessionId = "s_create_rollback_refs";
    const checkpointRef = `refs/wollipog/${sessionId}/turn-1`;
    execFileSync("git", ["-C", repo, "update-ref", checkpointRef, "HEAD"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "rollback",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as {
      checkpointRefOwnership: {
        claim: (claim: { sessionId: string; repoPath: string; context: { kind: "native" } }) => unknown;
        listSession: (id: string) => unknown[];
      };
      prepareWorktreeSetup: () => Promise<never>;
    };
    internals.checkpointRefOwnership.claim({ sessionId, repoPath: repo, context: { kind: "native" } });
    internals.prepareWorktreeSetup = async () => { throw new Error("injected setup preparation failure"); };

    await assert.rejects(
      manager.requestWorktree(sessionId, { baseRef: "HEAD", branch: "fix/rollback-ref-safety" }),
      /injected setup preparation failure/,
    );
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", checkpointRef]);
    assert.equal(internals.checkpointRefOwnership.listSession(sessionId).length, 1,
      "creation rollback leaves the live session's checkpoint ownership intact");
    const receipt = new WorktreeCleanupJournal(dataDir).history()
      .find((entry) => entry.trigger === "creation_rollback");
    assert.ok(receipt?.worktreeRemovedAt, "only the failed worktree reaches a completed cleanup receipt");
    assert.equal(existsSync(receipt.worktreePath), false);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const snapshotted of [true, false]) {
test(`startup replay reclaims a disposable failed-fork checkpoint generation${snapshotted ? "" : ", and keeps a worktree its record has no snapshot for"}`, { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-fork-rollback-replay-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const sessionId = "s_fork_rollback_replay";
    const handle = await createWorktree(repo, sessionId, { dataDir });
    const checkpointRef = `refs/wollipog/${sessionId}/worktrees/legacy/fork-1`;
    execFileSync("git", ["-C", repo, "update-ref", checkpointRef, "HEAD"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: handle.path, worktreeBranch: handle.branch,
      driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "failed", title: "fork rollback",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      // As every session this runner makes has it. Without it, startup's one-shot index reset rewrites
      // the worktree's index, which is a change the rollback's snapshot sees.
      indexReset: true,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    new WorktreeCleanupJournal(dataDir).add({
      sessionId,
      worktreeId: "legacy",
      repoPath: repo,
      worktreePath: handle.path,
      context: { kind: "native" },
      branch: handle.branch,
      source: "legacy",
      trigger: "creation_rollback",
      removalMode: "force",
      checkpointGenerationDisposable: true,
      createdAt: Date.now(),
      // What the fork left there, as the runner records it when it journals the rollback (#4209). A
      // record from an older runner has none, and nothing then proves the worktree untouched.
      ...(snapshotted ? { rollbackSnapshot: (await captureRollbackSnapshot(handle.path))! } : {}),
    });

    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    manager.reconcileStore();
    await waitForCondition(
      () => new WorktreeCleanupJournal(dataDir).list().length === 0,
      "startup replay did not complete the failed fork cleanup receipt",
    );
    assert.equal(existsSync(handle.path), !snapshotted, snapshotted
      ? "startup replay removes the failed fork worktree it proves untouched"
      : "and keeps one it cannot prove untouched");
    assert.equal(execFileSync(
      "git", ["-C", repo, "for-each-ref", "--format=%(refname)", `refs/wollipog/${sessionId}/`],
      { encoding: "utf8" },
    ).trim(), "");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
}

for (const stale of ["a launch rollback a newer record replaced under its key", "a deletion record a settled rollback replaced"] as const) {
test(`a reap of ${stale} removes nothing, since it is no longer on record`, { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stale-reap-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const sessionId = "s_stale_reap";
    const handle = await createWorktree(repo, sessionId, { dataDir });
    writeFileSync(join(handle.path, "notes.txt"), "a person's work\n");
    const base = { sessionId, worktreeId: "legacy", repoPath: repo, worktreePath: handle.path, context: { kind: "native" as const },
      branch: handle.branch, source: "legacy" as const, removalMode: "force" as const };
    // Each of these was once on record and would have removed the worktree as it stood then.
    const staleRecord: WorktreeCleanupRecord = stale.startsWith("a launch")
      ? { ...base, trigger: "creation_rollback", checkpointGenerationDisposable: true, createdAt: 1,
        rollbackSnapshot: (await captureRollbackSnapshot(handle.path))! }
      : { ...base, trigger: "session_delete", createdAt: 1 };
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.add(staleRecord);
    if (stale.startsWith("a launch")) {
      // A newer launch's rollback took its key, as the journal holds one record per worktree.
      journal.add({ ...base, trigger: "creation_rollback", createdAt: 2, rollbackSnapshot: "a snapshot of something else" });
    } else {
      // A rollback replaced the deletion's record, then settled, keeping the worktree, and left the journal.
      journal.add({ ...base, trigger: "creation_rollback", auxiliaryWorktreeRollback: true, createdAt: 2 });
      journal.remove(sessionId, "legacy");
    }
    const before = readFileSync(join(handle.path, "notes.txt"), "utf8");
    const onRecord = journal.list().map((record) => record.createdAt);
    manager = new SessionManager(() => {}, () => {}, new SessionStore(join(dataDir, "sessions")), "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as { reapWorktree(record: WorktreeCleanupRecord, cleanupCurrentGeneration?: boolean): Promise<void> };
    await internals.reapWorktree(staleRecord, stale.startsWith("a launch"));

    assert.equal(existsSync(handle.path), true, "the worktree is still there");
    assert.equal(readFileSync(join(handle.path, "notes.txt"), "utf8"), before, "with the person's work");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list().map((record) => record.createdAt), onRecord,
      "and what is on record is as it was");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
}

test("a deletion record that gives way to a rollback under another id still gives back its own id's port block", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-deletion-gives-way-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const sessionId = "s_gives_way";
    const handle = await createWorktree(repo, sessionId, { dataDir });
    writeFileSync(join(handle.path, "notes.txt"), "a person's work\n");
    const base = { sessionId, repoPath: repo, worktreePath: handle.path, context: { kind: "native" as const },
      branch: handle.branch, removalMode: "force" as const, createdAt: 1 };
    // The deletion's record names the row an earlier runner stored under a branch id. The rollback still
    // pending for the same worktree uses its path id, so the two have different keys.
    const deletion: WorktreeCleanupRecord = { ...base, worktreeId: "branch-id", source: "created", trigger: "session_delete" };
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.add(deletion);
    journal.add({ ...base, worktreeId: "path-id", source: "created", trigger: "creation_rollback", auxiliaryWorktreeRollback: true });
    manager = new SessionManager(() => {}, () => {}, new SessionStore(join(dataDir, "sessions")), "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as {
      reapWorktree(record: WorktreeCleanupRecord): Promise<void>;
      worktreePortAllocator: { allocate(owner: string): unknown; get(owner: string): unknown };
    };
    internals.worktreePortAllocator.allocate(`${sessionId}\0branch-id`);

    await internals.reapWorktree(new WorktreeCleanupJournal(dataDir).list().find((record) => record.trigger === "session_delete")!);
    assert.equal(internals.worktreePortAllocator.get(`${sessionId}\0branch-id`), undefined, "the branch id's block is given back");
    assert.equal(existsSync(handle.path), true, "and the rollback, not the deletion's forced removal, decided the worktree");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

/** A deleted session's worktree, a deletion record for it, and a manager over that journal. */
async function deletedSessionWorktree(prefix: string, sessionId: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, "data");
  const { repo } = initRepoWithOrigin(root);
  const handle = await createWorktree(repo, sessionId, { dataDir });
  writeFileSync(join(handle.path, "notes.txt"), "a person's work\n");
  const base = { sessionId, repoPath: repo, worktreePath: handle.path, context: { kind: "native" as const },
    branch: handle.branch, removalMode: "force" as const, createdAt: 1 };
  return { root, dataDir, handle, base };
}

type ReapInternals = {
  reapWorktree(record: WorktreeCleanupRecord): Promise<void>;
  removeWorktreeCleanupRecord(record: WorktreeCleanupRecord): boolean;
  cleanupJournal: WorktreeCleanupJournal;
  deleteCheckpointRefsSerialized(...args: unknown[]): Promise<void>;
  terminateRollbackProcesses(marker: string): Promise<boolean>;
  worktreePortAllocator: { allocate(owner: string): unknown; get(owner: string): unknown };
};

test("a reap whose record a newer one replaced while it ran removes nothing", { skip: !haveGit() }, async () => {
  const { root, dataDir, handle, base } = await deletedSessionWorktree("wollipog-replaced-mid-reap-", "s_replaced_mid_reap");
  let manager: SessionManager | undefined;
  try {
    const deletion: WorktreeCleanupRecord = { ...base, worktreeId: "legacy", source: "legacy", trigger: "session_delete" };
    new WorktreeCleanupJournal(dataDir).add(deletion);
    manager = new SessionManager(() => {}, () => {}, new SessionStore(join(dataDir, "sessions")), "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as ReapInternals;
    const deleteRefs = internals.deleteCheckpointRefsSerialized.bind(manager);
    // While the reap waits on its refs, a newer record takes its key: one that keeps the worktree.
    internals.deleteCheckpointRefsSerialized = async (...args: unknown[]) => {
      internals.cleanupJournal.add({ ...deletion, createdAt: 2, keepWorktree: true, preserveBranch: true });
      await deleteRefs(...args);
    };

    await internals.reapWorktree(internals.cleanupJournal.list()[0]!);
    assert.equal(readFileSync(join(handle.path, "notes.txt"), "utf8"), "a person's work\n",
      "the record that started the reap no longer speaks for the worktree, so it is still there");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list().map((record) => record.createdAt), [2],
      "and the record that replaced it is still on record");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deletion record replaced while it gave way to a rollback leaves its replacement on record", { skip: !haveGit() }, async () => {
  const { root, dataDir, base } = await deletedSessionWorktree("wollipog-replaced-giving-way-", "s_replaced_giving_way");
  let manager: SessionManager | undefined;
  try {
    const deletion: WorktreeCleanupRecord = { ...base, worktreeId: "branch-id", source: "created", trigger: "session_delete",
      processMarker: "marker-deletion" };
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.add(deletion);
    journal.add({ ...base, worktreeId: "path-id", source: "created", trigger: "creation_rollback", auxiliaryWorktreeRollback: true });
    manager = new SessionManager(() => {}, () => {}, new SessionStore(join(dataDir, "sessions")), "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as ReapInternals;
    internals.worktreePortAllocator.allocate(`${base.sessionId}\0branch-id`);
    // While its processes stop, a newer deletion record takes its key.
    internals.terminateRollbackProcesses = async (marker) => {
      if (marker === "marker-deletion") internals.cleanupJournal.add({ ...deletion, createdAt: 2 });
      return true;
    };

    await internals.reapWorktree(internals.cleanupJournal.list().find((record) => record.trigger === "session_delete")!);
    assert.ok(new WorktreeCleanupJournal(dataDir).list().some((record) => record.trigger === "session_delete" && record.createdAt === 2),
      "the replacement is still on record");
    assert.notEqual(internals.worktreePortAllocator.get(`${base.sessionId}\0branch-id`), undefined,
      "and the block its id holds is the replacement's to give back");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("removing a cleanup record that another has replaced under its key leaves the replacement", { skip: !haveGit() }, async () => {
  const { root, dataDir, base } = await deletedSessionWorktree("wollipog-remove-by-identity-", "s_remove_by_identity");
  let manager: SessionManager | undefined;
  try {
    const stale: WorktreeCleanupRecord = { ...base, worktreeId: "legacy", source: "legacy", trigger: "creation_rollback" };
    new WorktreeCleanupJournal(dataDir).add({ ...stale, trigger: "session_delete", createdAt: 2 });
    manager = new SessionManager(() => {}, () => {}, new SessionStore(join(dataDir, "sessions")), "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as ReapInternals;

    assert.equal(internals.removeWorktreeCleanupRecord(stale), true, "the stale record is off record");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list().map((record) => record.trigger), ["session_delete"],
      "and the record now holding its key is untouched");
    assert.equal(internals.removeWorktreeCleanupRecord({ ...stale, trigger: "session_delete", createdAt: 2 }), true);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), [], "while that record itself, read again, is removed");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deletion record with no worktree id that gives way to a rollback gives back the legacy block once its processes stop", { skip: !haveGit() }, async () => {
  const { root, dataDir, handle, base } = await deletedSessionWorktree("wollipog-legacy-gives-way-", "s_legacy_gives_way");
  let manager: SessionManager | undefined;
  try {
    // An older runner's deletion record names no worktree id; its row's block is the session's "legacy" one.
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.add({ ...base, source: "legacy", trigger: "session_delete", processMarker: "marker-deletion" });
    journal.add({ ...base, worktreeId: "path-id", source: "created", trigger: "creation_rollback", auxiliaryWorktreeRollback: true,
      processMarker: "marker-rollback" });
    manager = new SessionManager(() => {}, () => {}, new SessionStore(join(dataDir, "sessions")), "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as ReapInternals;
    const legacyOwner = `${base.sessionId}\0legacy`;
    internals.worktreePortAllocator.allocate(legacyOwner);
    const stopped: Array<{ marker: string; blockHeld: boolean }> = [];
    internals.terminateRollbackProcesses = async (marker) => {
      stopped.push({ marker, blockHeld: internals.worktreePortAllocator.get(legacyOwner) !== undefined });
      return true;
    };

    await internals.reapWorktree(internals.cleanupJournal.list().find((record) => record.trigger === "session_delete")!);
    assert.equal(internals.worktreePortAllocator.get(legacyOwner), undefined, "the legacy block is given back");
    assert.deepEqual(stopped.find((call) => call.marker === "marker-deletion"), { marker: "marker-deletion", blockHeld: true },
      "only after the deletion's own processes were stopped");
    assert.equal(existsSync(handle.path), true, "and the rollback decided the worktree");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deletion record sharing its rollback's process marker keeps its block while those processes will not stop", { skip: !haveGit() }, async () => {
  const { root, dataDir, base } = await deletedSessionWorktree("wollipog-shared-marker-", "s_shared_marker");
  let manager: SessionManager | undefined;
  try {
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.add({ ...base, worktreeId: "branch-id", source: "created", trigger: "session_delete", processMarker: "marker-shared" });
    journal.add({ ...base, worktreeId: "path-id", source: "created", trigger: "creation_rollback", auxiliaryWorktreeRollback: true,
      processMarker: "marker-shared" });
    manager = new SessionManager(() => {}, () => {}, new SessionStore(join(dataDir, "sessions")), "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as ReapInternals;
    internals.worktreePortAllocator.allocate(`${base.sessionId}\0branch-id`);
    internals.terminateRollbackProcesses = async () => false;

    await internals.reapWorktree(internals.cleanupJournal.list().find((record) => record.trigger === "session_delete")!);
    assert.notEqual(internals.worktreePortAllocator.get(`${base.sessionId}\0branch-id`), undefined,
      "the branch id's block stays while what may use its ports still runs");
    assert.ok(new WorktreeCleanupJournal(dataDir).list().some((record) => record.trigger === "session_delete"),
      "and the deletion record stays to give it back on a retry");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replayed deletion record never stops a marker or gives back a block a live session's row still holds", { skip: !haveGit() }, async () => {
  const { root, dataDir, handle, base } = await deletedSessionWorktree("wollipog-live-shared-marker-", "s_live_shared_marker");
  let manager: SessionManager | undefined;
  try {
    // Startup replays every record, a stale deletion record of a session still on this runner too. Its
    // row works in the rollback's target and carries the marker both records name.
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: base.sessionId, agentId: "claude", workspaceId: "repo", repoPath: base.repoPath,
      worktreePath: handle.path, worktreeBranch: handle.branch, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "live", config: {},
      tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, indexReset: true, seq: 0, createdAt: 1, updatedAt: 1,
    });
    const rowId = (store.readMeta(base.sessionId)!.worktrees ?? [])[0]?.id ?? "path-id";
    store.patchMeta(base.sessionId, { worktreeProcessMarkers: { [rowId]: "marker-shared" } });
    const journal = new WorktreeCleanupJournal(dataDir);
    journal.add({ ...base, worktreeId: "branch-id", source: "created", trigger: "session_delete", processMarker: "marker-shared" });
    journal.add({ ...base, worktreeId: rowId, source: "created", trigger: "creation_rollback", auxiliaryWorktreeRollback: true,
      processMarker: "marker-shared" });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as ReapInternals;
    internals.worktreePortAllocator.allocate(`${base.sessionId}\0branch-id`);
    const stopped: string[] = [];
    internals.terminateRollbackProcesses = async (marker) => { stopped.push(marker); return true; };

    await internals.reapWorktree(internals.cleanupJournal.list().find((record) => record.trigger === "session_delete")!);
    assert.deepEqual(stopped, [], "the live row's processes are never stopped");
    assert.notEqual(internals.worktreePortAllocator.get(`${base.sessionId}\0branch-id`), undefined,
      "and the block stays while its live owner remains");
    assert.equal(readFileSync(join(handle.path, "notes.txt"), "utf8"), "a person's work\n", "and the worktree is still there");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("superseded launch rollback preserves a replacement generation reusing the worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-superseded-launch-rollback-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const sessionId = "s_superseded_launch_rollback";
    const handle = await createWorktree(repo, sessionId, { dataDir });
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: handle.path, worktreeBranch: handle.branch,
      driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "replacement",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    const cleanup: WorktreeCleanupRecord = {
      sessionId,
      worktreeId: "legacy",
      repoPath: repo,
      worktreePath: handle.path,
      context: { kind: "native" },
      branch: handle.branch,
      source: "legacy",
      trigger: "creation_rollback",
      removalMode: "force",
      createdAt: Date.now(),
    };
    new WorktreeCleanupJournal(dataDir).add(cleanup);
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const internals = manager as unknown as {
      reapWorktree(record: WorktreeCleanupRecord, cleanupCurrentGeneration?: boolean): Promise<void>;
    };

    await internals.reapWorktree(cleanup, false);

    assert.equal(existsSync(handle.path), true, "the replacement generation keeps its reused worktree");
    assert.equal(store.readMeta(sessionId)?.worktreePath, handle.path);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale worktree view cannot erase another worktree's process marker", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-marker-merge-"));
  let manager: SessionManager | undefined;
  try {
    const sessionId = "s_marker_merge";
    const store = new SessionStore(join(root, "sessions"));
    store.create({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: join(root, "repo"),
      worktreePath: join(root, "one"), worktreeBranch: "agent/one",
      worktrees: [
        { id: "one", path: join(root, "one"), branch: "agent/one", source: "created" },
        { id: "two", path: join(root, "two"), branch: "agent/two", source: "created" },
      ],
      driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      agentSessionId: null, status: "idle", title: "marker merge", config: {}, tokensIn: 0,
      tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    });
    const stale = store.readMeta(sessionId)!;
    store.patchMeta(sessionId, { worktreeProcessMarkers: { two: "marker-two" } });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, root);
    const internals = manager as unknown as {
      ensureWorktreeProcessMarker(meta: SessionMeta, worktree: SessionWorktreeView): string | undefined;
    };

    const markerOne = internals.ensureWorktreeProcessMarker(stale, stale.worktrees![0]);

    assert.ok(markerOne);
    assert.deepEqual(store.readMeta(sessionId)?.worktreeProcessMarkers, {
      two: "marker-two",
      one: markerOne,
    });
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

function initWorkspaceRemapRepo(path: string): void {
  execFileSync("git", ["init", path]);
  execFileSync("git", ["-C", path, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", path, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", path, "commit", "--allow-empty", "-m", "base"]);
}

function createStoppedWorkspaceRemapSession(store: SessionStore, sessionId: string, repoPath: string): void {
  store.create({
    sessionId, agentId: "claude", workspaceId: "stable-id", repoPath, worktreePath: null,
    driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
    agentSessionId: null, status: "stopped", title: "workspace remap", config: {}, tokensIn: 0,
    tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
  });
}

function workspaceRemapSpec(sessionId: string, workspacePath: string) {
  return {
    sessionId, workspaceId: "stable-id", workspacePath, agentId: "claude",
    command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
    context: { kind: "native" as const },
  };
}

function installWorkspaceRemapAwaitBoundary(
  manager: SessionManager,
  sessionId: string,
  boundary: "closing" | "rebinding",
): { launchGenerations: Map<string, number>; release(): void } {
  let resolveBoundary!: () => void;
  const promise = new Promise<void>((resolve) => { resolveBoundary = resolve; });
  const internals = manager as unknown as {
    launchGenerations: Map<string, number>;
    closing: Map<string, { promise: Promise<void> }>;
    worktreeRebindings: Map<string, { entry: unknown; promise: Promise<void> }>;
  };
  if (boundary === "closing") internals.closing.set(sessionId, { promise });
  else internals.worktreeRebindings.set(sessionId, { entry: {}, promise });
  return {
    launchGenerations: internals.launchGenerations,
    release: () => {
      if (boundary === "closing") internals.closing.delete(sessionId);
      else internals.worktreeRebindings.delete(sessionId);
      resolveBoundary();
    },
  };
}

test("a workspace remap fails closed while its runner-owned worktree and port block remain", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workspace-remap-retain-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const sessionId = "s_workspace_remap";
    const oldRepo = join(root, "old-repo");
    const newRepo = join(root, "new-repo");
    const worktreePath = join(root, "old-worktree");
    mkdirSync(oldRepo);
    mkdirSync(newRepo);
    mkdirSync(worktreePath);
    const store = new SessionStore(join(dataDir, "sessions"));
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const allocator = new WorktreePortAllocator(dataDir, manager.worktreePortRuntime());
    const owner = `${sessionId}\0legacy`;
    const portBlock = allocator.allocate(owner);
    store.create({
      sessionId, agentId: "claude", workspaceId: "stable-id", repoPath: oldRepo,
      worktreePath, worktreeBranch: `agent/${sessionId}`,
      worktrees: [{ id: "legacy", path: worktreePath, branch: `agent/${sessionId}`, source: "legacy", portBlock }],
      worktreeProcessMarkers: { legacy: "old-marker" },
      driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      agentSessionId: null, status: "stopped", title: "workspace remap", config: {}, tokensIn: 0,
      tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    });

    const started = await manager.start({
      sessionId, workspaceId: "stable-id", workspacePath: newRepo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code",
      context: { kind: "native" },
    });

    assert.equal(started, false);
    const retained = store.readMeta(sessionId)!;
    assert.equal(retained.repoPath, oldRepo, "the old workspace binding is not overwritten");
    assert.equal(retained.worktreePath, worktreePath, "the old worktree remains attributable");
    assert.deepEqual(retained.worktrees?.[0]?.portBlock, portBlock);
    assert.deepEqual(new WorktreePortAllocator(dataDir, manager.worktreePortRuntime()).get(owner), portBlock,
      "the old process tree keeps its reserved port block");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const boundary of ["closing", "rebinding"] as const) {
  test(`a workspace remap rechecks runner-owned worktrees after ${boundary} settles`, {
    skip: !haveGit(),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), `wollipog-workspace-remap-${boundary}-`));
    const dataDir = join(root, "data");
    const oldRepo = join(root, "old-repo");
    const newRepo = join(root, "new-repo");
    const sessionId = `s_workspace_remap_${boundary}`;
    let manager: SessionManager | undefined;
    let awaitBoundary: ReturnType<typeof installWorkspaceRemapAwaitBoundary> | undefined;
    try {
      initWorkspaceRemapRepo(oldRepo);
      initWorkspaceRemapRepo(newRepo);
      const store = new SessionStore(join(dataDir, "sessions"));
      createStoppedWorkspaceRemapSession(store, sessionId, oldRepo);
      manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
        (() => { throw new Error("a refused remap must not construct a provider"); }) as never, dataDir, 1);
      awaitBoundary = installWorkspaceRemapAwaitBoundary(manager, sessionId, boundary);

      const start = manager.start(workspaceRemapSpec(sessionId, newRepo));
      await waitForCondition(() => awaitBoundary!.launchGenerations.has(sessionId),
        "the remap did not reach its launch-generation await boundary");
      const requested = await manager.requestWorktree(sessionId, {
        baseRef: "HEAD", branch: `fix/remap-${boundary}`,
      });
      const owner = `${sessionId}\0${requested.worktree.id}`;
      assert.ok(requested.worktree.portBlock);
      awaitBoundary.release();

      assert.equal(await start, false);
      const retained = store.readMeta(sessionId)!;
      assert.equal(retained.repoPath, oldRepo);
      assert.equal(retained.worktreePath, requested.worktree.path);
      assert.equal(retained.worktrees?.some((worktree) => worktree.id === requested.worktree.id), true);
      assert.equal(existsSync(requested.worktree.path), true);
      assert.deepEqual(
        new WorktreePortAllocator(dataDir, manager.worktreePortRuntime()).get(owner),
        requested.worktree.portBlock,
        "the refused remap preserves the exact worktree port owner",
      );
    } finally {
      awaitBoundary?.release();
      manager?.shutdownAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a workspace remap waits for an already in-flight worktree request before deciding", {
  skip: !haveGit(),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workspace-remap-in-flight-"));
  const dataDir = join(root, "data");
  const oldRepo = join(root, "old-repo");
  const newRepo = join(root, "new-repo");
  const sessionId = "s_workspace_remap_in_flight";
  let manager: SessionManager | undefined;
  let awaitBoundary: ReturnType<typeof installWorkspaceRemapAwaitBoundary> | undefined;
  let releaseRequest = () => {};
  try {
    initWorkspaceRemapRepo(oldRepo);
    initWorkspaceRemapRepo(newRepo);
    const store = new SessionStore(join(dataDir, "sessions"));
    createStoppedWorkspaceRemapSession(store, sessionId, oldRepo);
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      (() => { throw new Error("a refused remap must not construct a provider"); }) as never, dataDir, 1);
    awaitBoundary = installWorkspaceRemapAwaitBoundary(manager, sessionId, "closing");
    const lane = manager as unknown as {
      runWorktreeOperation: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
    };
    const originalLane = lane.runWorktreeOperation.bind(manager);
    let requestEntered!: () => void;
    const entered = new Promise<void>((resolve) => { requestEntered = resolve; });
    const requestGate = new Promise<void>((resolve) => { releaseRequest = resolve; });
    let first = true;
    lane.runWorktreeOperation = async (id, operation) => {
      if (first) {
        first = false;
        requestEntered();
        await requestGate;
      }
      return originalLane(id, operation);
    };

    const request = manager.requestWorktree(sessionId, {
      baseRef: "HEAD", branch: "fix/remap-in-flight",
    });
    await entered;
    const start = manager.start(workspaceRemapSpec(sessionId, newRepo));
    await waitForCondition(() => awaitBoundary!.launchGenerations.has(sessionId),
      "the remap did not reach the closing boundary");
    releaseRequest();
    const requested = await request;
    awaitBoundary.release();

    assert.equal(await start, false);
    const retained = store.readMeta(sessionId)!;
    assert.equal(retained.repoPath, oldRepo);
    assert.equal(retained.worktrees?.some((worktree) => worktree.id === requested.worktree.id), true);
    assert.equal(existsSync(requested.worktree.path), true);
  } finally {
    releaseRequest();
    awaitBoundary?.release();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the final serialized launch refresh rechecks a workspace remap", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workspace-remap-final-refresh-"));
  const dataDir = join(root, "data");
  const oldRepo = join(root, "old-repo");
  const newRepo = join(root, "new-repo");
  const sessionId = "s_workspace_remap_final_refresh";
  let manager: SessionManager | undefined;
  let releaseRefresh = () => {};
  try {
    initWorkspaceRemapRepo(oldRepo);
    initWorkspaceRemapRepo(newRepo);
    const store = new SessionStore(join(dataDir, "sessions"));
    createStoppedWorkspaceRemapSession(store, sessionId, oldRepo);
    store.patchMeta(sessionId, {
      agentId: "codex-native",
      driver: "codex-app-server",
      command: "codex",
      agentSessionId: "resumable-thread-final-refresh",
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      (() => { throw new Error("a refused remap must not construct a provider"); }) as never, dataDir, 1);
    const lane = manager as unknown as {
      runWorktreeOperation: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
    };
    const originalLane = lane.runWorktreeOperation.bind(manager);
    let finalRefreshReached!: () => void;
    const finalRefresh = new Promise<void>((resolve) => { finalRefreshReached = resolve; });
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let laneCalls = 0;
    lane.runWorktreeOperation = async (id, operation) => {
      laneCalls++;
      if (laneCalls === 2) {
        finalRefreshReached();
        await refreshGate;
      }
      return originalLane(id, operation);
    };

    const start = manager.start({
      ...workspaceRemapSpec(sessionId, newRepo),
      agentId: "codex-native",
      driver: "codex-app-server" as const,
      command: "codex",
    });
    await finalRefresh;
    const managerInternals = manager as unknown as {
      lockOwner: string;
      admitted: Set<string>;
      admissionQueue: Array<{ request: { sessionId: string } }>;
    };
    assert.equal(store.readMeta(sessionId)?.agentSessionId, "resumable-thread-final-refresh");
    assert.equal(store.ownsLock(sessionId, managerInternals.lockOwner), true,
      "the exact final-refresh barrier must be after the resumable-thread lock acquisition");
    const requested = await manager.requestWorktree(sessionId, {
      baseRef: "HEAD", branch: "fix/remap-final-refresh",
    });
    releaseRefresh();

    assert.equal(await start, false);
    const retained = store.readMeta(sessionId)!;
    assert.equal(retained.repoPath, oldRepo);
    assert.equal(retained.worktrees?.some((worktree) => worktree.id === requested.worktree.id), true);
    assert.equal(managerInternals.admitted.has(sessionId), false,
      "a final remap refusal must not consume resident capacity");
    assert.equal(managerInternals.admissionQueue.some(
      (entry) => entry.request.sessionId === sessionId,
    ), false, "a final remap refusal must not leave a capacity waiter");
    assert.equal(store.acquireLock(sessionId, "third-runner"), true,
      "a final remap refusal must release the resumable-thread lock");
    store.releaseLock(sessionId, "third-runner");
  } finally {
    releaseRefresh();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a superseded launch cannot write stale workspace metadata from its final refresh", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workspace-remap-generation-"));
  const dataDir = join(root, "data");
  const oldRepo = join(root, "old-repo");
  const firstRepo = join(root, "first-repo");
  const replacementRepo = join(root, "replacement-repo");
  const sessionId = "s_workspace_remap_generation";
  let manager: SessionManager | undefined;
  let releaseRefresh = () => {};
  try {
    mkdirSync(oldRepo);
    mkdirSync(firstRepo);
    mkdirSync(replacementRepo);
    const store = new SessionStore(join(dataDir, "sessions"));
    createStoppedWorkspaceRemapSession(store, sessionId, oldRepo);
    const launched: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launched.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => ({ stopReason: "end_turn" as const }), cancel: () => {}, dispose: () => {},
        setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => null,
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 2);
    const lane = manager as unknown as {
      runWorktreeOperation: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
    };
    const originalLane = lane.runWorktreeOperation.bind(manager);
    let staleRefreshReached!: () => void;
    const staleRefresh = new Promise<void>((resolve) => { staleRefreshReached = resolve; });
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let laneCalls = 0;
    lane.runWorktreeOperation = async (id, operation) => {
      laneCalls++;
      if (laneCalls === 2) {
        staleRefreshReached();
        await refreshGate;
      }
      return originalLane(id, operation);
    };

    const staleStart = manager.start(workspaceRemapSpec(sessionId, firstRepo));
    await staleRefresh;
    const replacementStart = manager.start(workspaceRemapSpec(sessionId, replacementRepo));
    assert.equal(await replacementStart, true);
    releaseRefresh();

    assert.equal(await staleStart, false);
    assert.equal(store.readMeta(sessionId)?.repoPath, replacementRepo);
    assert.deepEqual(launched, [replacementRepo]);
  } finally {
    releaseRefresh();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a workspace remap remains compatible with attached-only attribution", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workspace-remap-attached-"));
  const oldRepo = join(root, "old-repo");
  const newRepo = join(root, "new-repo");
  const attachedPath = join(root, "operator-worktree");
  const sessionId = "s_workspace_remap_attached";
  let manager: SessionManager | undefined;
  try {
    mkdirSync(oldRepo);
    mkdirSync(newRepo);
    mkdirSync(attachedPath);
    const store = new SessionStore(join(root, "sessions"));
    createStoppedWorkspaceRemapSession(store, sessionId, oldRepo);
    store.patchMeta(sessionId, {
      worktreePath: attachedPath,
      worktreeBranch: "operator/attached",
      worktrees: [{ id: "attached", path: attachedPath, branch: "operator/attached", source: "attached" }],
    });
    const factory = () => ({
      pid: 1, initialize: async () => {}, newSession: async () => {},
      prompt: async () => ({ stopReason: "end_turn" as const }), cancel: () => {}, dispose: () => {},
      setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => null,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, root, 1);

    assert.equal(await manager.start(workspaceRemapSpec(sessionId, newRepo)), true);
    const remapped = store.readMeta(sessionId)!;
    assert.equal(remapped.repoPath, newRepo);
    assert.equal(remapped.worktreePath, null);
    assert.deepEqual(remapped.worktrees, []);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a preflight refusal with synthetic configuration failure cannot remove the worktree later", {
  skip: !haveGit(),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-refused-synthetic-cleanup-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const sessionId = "s_refused_synthetic_cleanup";
    const worktree = await createWorktree(repo, sessionId, { dataDir });
    execFileSync("git", ["-C", worktree.path, "push", "-u", "origin", worktree.branch]);
    const baseCommit = execFileSync("git", ["-C", worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const unavailableConfigHash = "f".repeat(64);
    await new WorktreeSetupTrustStore(dataDir).approve(repo, unavailableConfigHash);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: worktree.path, worktreeBranch: worktree.branch,
      worktrees: [{
        id: "legacy", path: worktree.path, branch: worktree.branch, source: "legacy",
        baseRef: "HEAD", baseCommit,
        setup: {
          status: "completed", configHash: unavailableConfigHash, attemptId: "old-setup", completedAt: 1,
          environmentKeys: [], copies: [], steps: [],
        },
      }],
      worktreeProcessMarkers: { legacy: "synthetic-refusal-marker" },
      driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      agentSessionId: null, status: "idle", title: "synthetic refusal", config: {}, tokensIn: 0,
      tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    });
    const dirtyFile = join(worktree.path, "user-untracked.txt");
    writeFileSync(dirtyFile, "retain me\n");
    let shellRetirements = 0;
    manager = new SessionManager(() => {}, () => {}, store, "runner-1", undefined, undefined, dataDir);
    manager.setWorktreeShellRetirement(async () => { shellRetirements++; });

    await assert.rejects(manager.discardWorktree(sessionId, worktree.path), /uncommitted changes/);
    assert.equal(shellRetirements, 0, "Git preflight refuses before process retirement");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), [],
      "synthetic configuration diagnostics do not retain future cleanup intent");
    manager.shutdownAll();
    manager = undefined;

    rmSync(dirtyFile);
    manager = new SessionManager(() => {}, () => {}, store, "runner-2", undefined, undefined, dataDir);
    manager.setWorktreeShellRetirement(async () => { shellRetirements++; });
    manager.reconcileStore();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(worktree.path), true, "cleaning the tree later does not authorize its removal");
    assert.equal(shellRetirements, 0, "startup has no retained destructive operation to replay");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("safe cleanup retains unreadable live metadata without deadlocking its worktree lane", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-safe-cleanup-corrupt-meta-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const sessionId = "s_corrupt_safe_cleanup";
    const sessionDir = join(dataDir, "sessions", sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "meta.json"), "{not-json");
    new WorktreeCleanupJournal(dataDir).add({
      sessionId,
      worktreeId: "created",
      repoPath: join(root, "repo"),
      worktreePath: join(root, "worktree"),
      context: { kind: "native" },
      branch: "fix/corrupt-safe-cleanup",
      source: "created",
      trigger: "explicit_discard",
      removalMode: "safe",
      createdAt: Date.now(),
    });
    const logs: string[] = [];
    const store = new SessionStore(join(dataDir, "sessions"));
    manager = new SessionManager(() => {}, (line) => logs.push(line), store, "runner", undefined, undefined, dataDir);
    manager.reconcileStore();
    await waitForCondition(
      () => logs.some((line) => line.includes("live session metadata became unreadable")),
      "safe cleanup did not report unreadable live metadata",
    );
    await waitForCondition(
      () => !(manager as unknown as { worktreeOperations: Map<string, unknown> }).worktreeOperations.has(sessionId),
      "safe cleanup recursively deadlocked its own worktree lane",
    );
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "unreadable metadata retains the cleanup proof for repair and retry");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("session deletion removes its external worktree and durable store row", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-delete-wt-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createWorktree(repo, "s_delete", { dataDir });
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_delete", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: handle.path, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "stopped", title: "delete",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const tree = execFileSync("git", ["-C", repo, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repo, "update-ref", "refs/mam/s_delete/turn-1", tree]);
    execFileSync("git", ["-C", repo, "update-ref", "refs/wollipog/s_delete/turn-1", tree]);
    execFileSync("git", ["-C", repo, "update-ref", "refs/mam/s_delete/fork-1", tree]);
    execFileSync("git", ["-C", repo, "update-ref", "refs/wollipog/s_delete/fork-1", tree]);
    await manager.delete("s_delete");
    assert.equal(store.has("s_delete"), false);
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
    assert.equal(execFileSync(
      "git", ["-C", repo, "for-each-ref", "--format=%(refname)", "refs/mam/s_delete/"],
      { encoding: "utf8" },
    ).trim(), "");
    assert.equal(execFileSync(
      "git", ["-C", repo, "for-each-ref", "--format=%(refname)", "refs/wollipog/s_delete/"],
      { encoding: "utf8" },
    ).trim(), "");
    assert.throws(() => execFileSync("git", ["-C", handle.path, "status"], { stdio: "ignore" }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a session attaches a worktree beside its repository and states the isolation boundary", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-external-wt-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  // The reproduction from the issue: the repository is the only configured Project Location and
  // the worktree lives beside it, in no Location at all.
  const beside = join(root, "repo-worktrees", "example");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "fix/example", beside]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_ext", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "external",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(
      () => {}, () => {}, store, "runner", undefined, undefined, dataDir, 1,
      undefined, undefined, { agentLimits: {}, agentWeights: {} },
      { mode: "bwrap", network: "deny" },
    );
    const internals = manager as unknown as {
      configuredProjectPaths: string[];
      active: Map<string, {
        sessionId: string;
        cwd: string;
        context: { kind: "native" | "wsl" };
        seatbeltWritableRoots?: string[];
        managedGitBoundary?: true;
        boundOwnedWorktrees?: string[];
      }>;
      executionIsolation: { mode: string; network: string };
      worktreeIsolationNotice(meta: unknown, path: string): Promise<unknown>;
      requestedWorktreeIsolation(meta: unknown): Promise<string[]>;
    };
    internals.configuredProjectPaths = [repo];

    const attached = await manager.attachWorktree("s_ext", beside);
    assert.equal(attached.worktree.path, beside);
    assert.equal(attached.worktree.branch, "fix/example");
    assert.equal(attached.worktree.source, "attached");
    assert.equal(attached.snapshot.worktreePath, beside);
    assert.equal(attached.snapshot.useWorktree, true);
    const listed = attached.snapshot.worktrees?.find((item) => item.path === beside);
    assert.equal(listed?.branch, "fix/example");
    assert.equal(listed?.source, "attached");
    assert.equal(typeof listed?.baseCommit, "string");
    assert.equal(store.readMeta("s_ext")?.worktreePath, beside);
    assert.equal(store.readMeta("s_ext")?.worktreeBranch, "fix/example");
    // The PR surface reads the same record, so it is no longer blind to this session.
    await manager.linkWorktreePullRequest("s_ext", beside, "https://example.test/pull/9");
    assert.equal(store.readMeta("s_ext")?.worktrees?.find((item) => item.path === beside)?.pullRequest?.url,
      "https://example.test/pull/9");
    // Nothing is running, so the next launch binds the path before anything can write to it.
    assert.deepEqual(attached.isolation, { writableNow: true, writableAtNextLaunch: true });

    // That next launch really does carry the external path into the writable boundary.
    const boundary = await requestedWorktreeBoundary(repo, "s_ext", { dataDir }, false);
    assert.deepEqual(await internals.requestedWorktreeIsolation(store.readMeta("s_ext")), [boundary, beside]);

    // A live provider keeps the boundary it launched with, and the response says so rather than
    // letting the agent meet it as a mid-turn write denial.
    internals.active.set("s_ext", { sessionId: "s_ext", cwd: repo, context: { kind: "native" } });
    assert.deepEqual(await internals.worktreeIsolationNotice(store.readMeta("s_ext"), beside), {
      writableNow: false,
      writableAtNextLaunch: true,
    });

    // Direct WSL read-only-binds `/` and makes only the launch cwd writable, and it never carries
    // the requested-worktree boundary, so a live WSL session must not be told it can already write
    // here — an agent that believed it would meet permission failures instead.
    const wslMeta = { ...store.readMeta("s_ext"), context: { kind: "wsl" } };
    internals.active.set("s_ext", { sessionId: "s_ext", cwd: repo, context: { kind: "wsl" } });
    assert.deepEqual(await internals.worktreeIsolationNotice(wslMeta, beside), {
      writableNow: false,
      writableAtNextLaunch: true,
    });

    // A provider launched in a runner-created worktree runs in the managed-worktree bwrap boundary
    // whatever mode the runner is configured with (#3810). That boundary binds Git admin
    // directories only for its launch worktree and the owned worktrees bound with it, so a worktree
    // inside the requested boundary — writable files, unwritable index and HEAD — is not writable,
    // while the launch worktree and a bound sibling are.
    const launched = join(boundary, "launched");
    const sibling = join(boundary, "sibling");
    const created = join(boundary, "created-since");
    internals.executionIsolation = { mode: "provider", network: "inherit" };
    internals.active.set("s_ext", {
      sessionId: "s_ext", cwd: launched, context: { kind: "native" },
      managedGitBoundary: true, boundOwnedWorktrees: [sibling],
    });
    for (const [path, writableNow] of [[launched, true], [sibling, true], [created, false], [beside, false]] as const) {
      assert.deepEqual(await internals.worktreeIsolationNotice(store.readMeta("s_ext"), path),
        { writableNow, writableAtNextLaunch: true }, path);
    }
    // Without that boundary, a runner configured for no platform sandbox writes anywhere.
    internals.active.set("s_ext", { sessionId: "s_ext", cwd: repo, context: { kind: "native" } });
    assert.deepEqual(await internals.worktreeIsolationNotice(store.readMeta("s_ext"), beside),
      { writableNow: true, writableAtNextLaunch: true });
    internals.executionIsolation = { mode: "bwrap", network: "deny" };

    // Seatbelt grants the native temporary directory outright, so a worktree under it is writable
    // already and reporting otherwise would send the agent into a pointless relaunch.
    // Seatbelt also grants the provider's transcript leaf. The notice reads the profile's own list
    // rather than restating it, so a worktree under that leaf is reported writable too. This fake
    // active session carries the same launch snapshot a real Seatbelt process retains.
    const providerHome = join(root, "provider-home");
    internals.active.set("s_ext", {
      sessionId: "s_ext",
      cwd: repo,
      context: { kind: "native" },
      seatbeltWritableRoots: [repo, dataDir, tmpdir(), join(providerHome, ".claude", "projects")],
    });
    internals.executionIsolation = { mode: "seatbelt", network: "deny" };
    assert.deepEqual(await internals.worktreeIsolationNotice(store.readMeta("s_ext"), beside), {
      writableNow: true,
      writableAtNextLaunch: true,
    });
    const providerMeta = { ...store.readMeta("s_ext"), env: { HOME: providerHome } };
    assert.deepEqual(
      await internals.worktreeIsolationNotice(providerMeta, join(providerHome, ".claude", "projects", "wt")),
      { writableNow: true, writableAtNextLaunch: true },
    );
    internals.executionIsolation = { mode: "bwrap", network: "deny" };
    internals.active.delete("s_ext");

    await manager.delete("s_ext");
    assert.equal(existsSync(beside), true, "an attached worktree is never runner-owned");
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/example"]);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent requests retain every created branch and deletion leaves attached worktrees alone", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-multi-wt-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  const attachedPath = join(root, "operator-location", "attached");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "operator/attached", attachedPath]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_multi", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "multi",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
      // A session this runner made, which records every worktree it keeps (#4209).
      keptWorktreesTracked: true,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    (manager as unknown as { configuredProjectPaths: string[] }).configuredProjectPaths = [join(root, "operator-location")];
    const firstPhases: string[] = [];
    const retryPhases: string[] = [];
    const firstPromise = manager.requestWorktree(
      "s_multi",
      { baseRef: "HEAD", branch: "fix/first" },
      (phase) => firstPhases.push(phase),
    );
    const retryPromise = manager.requestWorktree(
      "s_multi",
      { baseRef: "HEAD", branch: "fix/first" },
      (phase) => retryPhases.push(phase),
    );
    assert.equal(retryPromise, firstPromise, "an exact in-flight retry joins the original promise");
    const [first, repeated, second] = await Promise.all([
      firstPromise,
      retryPromise,
      manager.requestWorktree("s_multi", { baseRef: "HEAD", branch: "fix/second" }),
    ]);
    assert.equal(firstPhases[0], "validating");
    assert.deepEqual(firstPhases.slice(-3), ["materializing", "reading_setup_config", "activating"]);
    assert.deepEqual(retryPhases, firstPhases, "joined callers observe the same bounded phases");
    assert.equal(repeated.worktree.id, first.worktree.id,
      "an in-flight idempotent retry keeps original ownership metadata");
    const reattachedCreated = await manager.attachWorktree("s_multi", first.worktree.path);
    assert.equal(reattachedCreated.worktree.source, "created",
      "re-attaching a runner-owned path preserves its destructive cleanup ownership");
    execFileSync("git", ["-C", first.worktree.path, "switch", "-c", "fix/reattach-drift"]);
    await assert.rejects(manager.attachWorktree("s_multi", first.worktree.path),
      /branch changed since it was linked/);
    // Both refusals name the step that recovers the tree (#1650).
    for (const refused of [manager.attachWorktree("s_multi", first.worktree.path),
      manager.selectWorktree("s_multi", first.worktree.path)]) {
      await assert.rejects(refused, (error: Error) => {
        assert.ok(error.message.includes(`is on fix/reattach-drift, not ${first.worktree.branch}`), error.message);
        assert.ok(error.message.includes(`Restore branch ${first.worktree.branch} in ${first.worktree.path} and select`), error.message);
        assert.ok(!error.message.includes("git -C"), "no command to run inside the agent-managed worktree");
        assert.match(error.message, /select_worktree/u);
        assert.match(error.message, /create_worktree/u);
        return true;
      });
    }
    execFileSync("git", ["-C", first.worktree.path, "switch", first.worktree.branch]);
    await manager.attachWorktree("s_multi", attachedPath);
    assert.equal(store.readMeta("s_multi")?.worktrees?.length, 3);
    await manager.selectWorktree("s_multi", first.worktree.path);
    assert.equal(store.readMeta("s_multi")?.worktreePath, first.worktree.path);
    await manager.linkWorktreePullRequest("s_multi", second.worktree.path, "https://example.test/pull/2");
    assert.equal(store.readMeta("s_multi")?.worktrees?.find((item) => item.path === second.worktree.path)?.pullRequest?.url,
      "https://example.test/pull/2", "PR linkage stays bound to the Git action's exact worktree");
    assert.equal(store.readMeta("s_multi")?.worktrees?.find((item) => item.path === first.worktree.path)?.pullRequest,
      undefined);

    writeFileSync(join(first.worktree.path, "first-only.txt"), "checkpoint from first worktree\n");
    const firstTree = await captureWorktreeTree(first.worktree.path);
    await anchorTurnRef(first.worktree.path, "s_multi", 1, firstTree, undefined, first.worktree.id);
    store.patchMeta("s_multi", { checkpointWorktreeIds: { "1": first.worktree.id } });
    await manager.selectWorktree("s_multi", second.worktree.path);
    const secondSentinel = join(second.worktree.path, "second-only.txt");
    writeFileSync(secondSentinel, "must not be overwritten by a first-worktree rewind\n");
    const rewind = await manager.rewind("s_multi", 1);
    assert.equal(rewind.ok, false);
    assert.match(rewind.error ?? "", /belongs to a different session worktree/);
    assert.equal(existsSync(secondSentinel), true);
    await manager.selectWorktree("s_multi", first.worktree.path);
    const requestedBoundary = dirname(first.worktree.path);

    await manager.delete("s_multi");
    assert.equal(existsSync(first.worktree.path), false);
    assert.equal(existsSync(second.worktree.path), false);
    assert.equal(existsSync(attachedPath), true, "attached operator worktree remains operator-owned");
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/operator/attached"]);
    assert.throws(() => execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/first"]));
    assert.throws(() => execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/second"]));
    assert.equal(existsSync(requestedBoundary), false, "empty runner-owned session boundary is removed");
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PR reconciliation and explicit discard retain every unsafe worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pr-worktree-cleanup-"));
  const dataDir = join(root, "data");
  const operatorRoot = join(root, "operator");
  const attachedPath = join(operatorRoot, "attached");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "operator/attached", attachedPath]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_pr_cleanup", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    (manager as unknown as { configuredProjectPaths: string[] }).configuredProjectPaths = [operatorRoot];
    const clean = await manager.requestWorktree("s_pr_cleanup", { baseRef: "HEAD", branch: "fix/pr-clean" });
    const dirty = await manager.requestWorktree("s_pr_cleanup", { baseRef: "HEAD", branch: "fix/pr-dirty" });
    const unverifiable = await manager.requestWorktree("s_pr_cleanup", { baseRef: "HEAD", branch: "fix/pr-unknown" });
    for (const worktree of [clean.worktree, dirty.worktree, unverifiable.worktree]) {
      execFileSync("git", ["-C", worktree.path, "push", "-u", "origin", worktree.branch]);
    }
    writeFileSync(join(dirty.worktree.path, "local.txt"), "retain dirty state\n");
    const attached = await manager.attachWorktree("s_pr_cleanup", attachedPath);
    for (const [worktree, url] of [
      [clean.worktree, "https://github.com/picoduck/wollipog/pull/701"],
      [dirty.worktree, "https://github.com/picoduck/wollipog/pull/702"],
      [unverifiable.worktree, "https://github.com/picoduck/wollipog/pull/703"],
      [attached.worktree, "https://github.com/picoduck/wollipog/pull/704"],
    ] as const) {
      await manager.linkWorktreePullRequest("s_pr_cleanup", worktree.path, url);
    }
    (manager as unknown as {
      resolveWorktreePullRequestState: (path: string) => Promise<{ state: "merged" | "closed"; headOid: string } | null>;
    }).resolveWorktreePullRequestState = async (path) => {
      const headOid = execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (path === clean.worktree.path || path === attached.worktree.path) return { state: "merged", headOid };
      if (path === dirty.worktree.path) return { state: "closed", headOid };
      return null;
    };

    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(clean.worktree.path), false, "a definitively merged clean pushed worktree is removed");
    assert.equal(existsSync(dirty.worktree.path), true, "dirty terminal-PR worktree is retained");
    assert.equal(existsSync(unverifiable.worktree.path), true, "unverifiable forge state is retained");
    assert.equal(existsSync(attachedPath), true, "attached operator-owned worktree is retained");
    const retained = store.readMeta("s_pr_cleanup")?.worktrees ?? [];
    assert.equal(retained.some((item) => item.path === clean.worktree.path), false);
    assert.equal(retained.find((item) => item.path === dirty.worktree.path)?.pullRequest?.state, "closed");
    assert.equal(retained.find((item) => item.path === unverifiable.worktree.path)?.pullRequest?.state, "open");
    assert.equal(retained.find((item) => item.path === attachedPath)?.pullRequest?.state, "merged");
    assert.equal(new WorktreeCleanupJournal(dataDir).history()
      .find((entry) => entry.worktreeId === clean.worktree.id)?.trigger, "pull_request_reconciliation");

    await assert.rejects(manager.discardWorktree("s_pr_cleanup", dirty.worktree.path), /uncommitted changes/);
    await assert.rejects(manager.discardWorktree("s_pr_cleanup", attachedPath), /operator-owned/);
    execFileSync("git", ["-C", dirty.worktree.path, "clean", "-fd"]);
    await manager.discardWorktree("s_pr_cleanup", dirty.worktree.path);
    assert.equal(existsSync(dirty.worktree.path), false, "explicit discard uses the same safe removal checks");
    assert.equal(new WorktreeCleanupJournal(dataDir).history()
      .find((entry) => entry.worktreeId === dirty.worktree.id)?.trigger, "explicit_discard");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PR reconciliation defers cleanup until the provider turn leaves the worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pr-turn-cleanup-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_pr_turn_cleanup", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "running", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const merged = await manager.requestWorktree("s_pr_turn_cleanup", { baseRef: "HEAD", branch: "fix/turn-cleanup" });
    execFileSync("git", ["-C", merged.worktree.path, "push", "-u", "origin", merged.worktree.branch]);
    await manager.linkWorktreePullRequest(
      "s_pr_turn_cleanup", merged.worktree.path, "https://github.com/picoduck/wollipog/pull/799",
    );
    const headOid = execFileSync("git", ["-C", merged.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const meta = store.readMeta("s_pr_turn_cleanup")!;
    store.patchMeta("s_pr_turn_cleanup", {
      worktrees: meta.worktrees?.map((item) => item.id === merged.worktree.id
        ? { ...item, pullRequest: { ...item.pullRequest!, state: "merged", headOid } }
        : item),
    });
    const activeEntries = (manager as unknown as { active: Map<string, unknown> }).active;
    const active = {
      sessionId: "s_pr_turn_cleanup",
      context: { kind: "native" },
      cwd: merged.worktree.path,
      worktree: { path: merged.worktree.path, branch: merged.worktree.branch },
      running: true,
      queue: [],
      reservedPromotions: new Map(),
      client: { dispose: () => {} },
    };
    activeEntries.set("s_pr_turn_cleanup", active);

    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(merged.worktree.path), true, "automatic cleanup does not interrupt an in-flight turn");
    assert.equal(activeEntries.has("s_pr_turn_cleanup"), true, "the provider remains alive to finish its reply");
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "deferral persists one managed retirement intent");

    active.running = false;
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(merged.worktree.path), true,
      "an idle resident provider still owns its worktree boundary");
    assert.equal(activeEntries.has("s_pr_turn_cleanup"), true);
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "reconciliation preserves the same durable cleanup intent");

    assert.equal((manager as unknown as {
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
    }).deleteActiveSession("s_pr_turn_cleanup", active), true);
    await waitForCondition(() => !existsSync(merged.worktree.path),
      "deferred reconciliation did not resume after provider exit");
    assert.equal(existsSync(merged.worktree.path), false, "the same terminal worktree is removed after the turn settles");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit discard refreshes a stale open linked PR before checking a changed branch", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stale-linked-pr-discard-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_stale_linked_pr", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const requested = await manager.requestWorktree(
      "s_stale_linked_pr",
      { baseRef: "HEAD", branch: "agent/s_stale_linked_pr" },
    );
    execFileSync("git", ["-C", requested.worktree.path, "switch", "-c", "fix/delivered-change"]);
    writeFileSync(join(requested.worktree.path, "delivered.txt"), "delivered\n");
    execFileSync("git", ["-C", requested.worktree.path, "add", "delivered.txt"]);
    execFileSync("git", ["-C", requested.worktree.path, "commit", "-m", "delivered change"]);
    execFileSync("git", ["-C", requested.worktree.path, "push", "-u", "origin", "fix/delivered-change"]);
    await manager.linkWorktreePullRequest(
      "s_stale_linked_pr",
      requested.worktree.path,
      "https://github.com/picoduck/wollipog/pull/1582",
    );
    execFileSync("git", ["-C", requested.worktree.path, "push", "origin", "--delete", "fix/delivered-change"]);
    const deliveredHead = execFileSync(
      "git", ["-C", requested.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" },
    ).trim();
    let forgeCalls = 0;
    (manager as unknown as {
      resolveWorktreePullRequestState: (
        path: string,
        url: string,
      ) => Promise<{ state: "merged"; headOid: string }>;
    }).resolveWorktreePullRequestState = async (path, url) => {
      forgeCalls += 1;
      assert.equal(path, requested.worktree.path);
      assert.equal(url, "https://github.com/picoduck/wollipog/pull/1582");
      return { state: "merged", headOid: deliveredHead };
    };

    await manager.discardWorktree("s_stale_linked_pr", requested.worktree.path);

    assert.equal(forgeCalls, 1, "explicit discard revalidates a linked PR whose stored state is stale");
    assert.equal(existsSync(requested.worktree.path), false,
      "the exact forge-verified merged head permits managed cleanup of the changed branch");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("stale open linked PR refresh remains fail-closed without exact merge proof", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stale-linked-pr-proof-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const defaultHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_stale_linked_pr_proof", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const cases = ["missing", "open", "closed", "malformed", "mismatched", "replaced"] as const;
    const worktrees = new Map<(typeof cases)[number], Awaited<ReturnType<SessionManager["requestWorktree"]>>["worktree"]>();
    const heads = new Map<string, string>();
    for (const name of cases) {
      const requested = await manager.requestWorktree(
        "s_stale_linked_pr_proof",
        { baseRef: "HEAD", branch: `agent/stale-proof-${name}` },
      );
      execFileSync("git", ["-C", requested.worktree.path, "switch", "-c", `fix/stale-proof-${name}`]);
      writeFileSync(join(requested.worktree.path, `${name}.txt`), `${name}\n`);
      execFileSync("git", ["-C", requested.worktree.path, "add", `${name}.txt`]);
      execFileSync("git", ["-C", requested.worktree.path, "commit", "-m", `${name} proof`]);
      await manager.linkWorktreePullRequest(
        "s_stale_linked_pr_proof",
        requested.worktree.path,
        `https://github.com/picoduck/wollipog/pull/${8000 + worktrees.size}`,
      );
      worktrees.set(name, requested.worktree);
      heads.set(requested.worktree.path, execFileSync(
        "git", ["-C", requested.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" },
      ).trim());
    }
    (manager as unknown as {
      resolveWorktreePullRequestState: (
        path: string,
      ) => Promise<{ state: "open" | "closed" | "merged"; headOid?: string } | null>;
    }).resolveWorktreePullRequestState = async (path) => {
      const name = cases.find((candidate) => worktrees.get(candidate)?.path === path);
      assert.ok(name);
      if (name === "missing") return null;
      if (name === "open") return { state: "open", headOid: heads.get(path)! };
      if (name === "closed") return { state: "closed", headOid: heads.get(path)! };
      if (name === "malformed") return { state: "merged", headOid: "not-an-oid" };
      if (name === "mismatched") return { state: "merged", headOid: defaultHead };
      const beforeReplacement = store.readMeta("s_stale_linked_pr_proof")!;
      store.patchMeta("s_stale_linked_pr_proof", {
        worktrees: beforeReplacement.worktrees?.map((item) => item.path === path
          ? { ...item, pullRequest: { ...item.pullRequest!, url: "https://github.com/picoduck/wollipog/pull/9999" } }
          : item),
      });
      return { state: "merged", headOid: heads.get(path)! };
    };

    for (const name of cases) {
      const worktree = worktrees.get(name)!;
      await assert.rejects(
        manager.discardWorktree("s_stale_linked_pr_proof", worktree.path),
        name === "replaced" ? /worktree linkage changed/ : /neither verified as merged nor known to be contained/,
      );
      assert.equal(existsSync(worktree.path), true, `${name} forge evidence cannot retire the worktree`);
    }
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("merged PR worktrees remain discardable after their remote branches are deleted", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-merged-pr-no-upstream-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_merged_no_upstream", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const automatic = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/merged-automatic" },
    );
    const explicit = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/merged-explicit" },
    );
    const legacyMerged = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/legacy-merged-explicit" },
    );
    const unprovenMerged = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/unproven-merged" },
    );
    const discoveredAutomatic = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/discovered-merged-automatic" },
    );
    const discoveredExplicit = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/discovered-merged-explicit" },
    );
    const unmergedMissingUpstream = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/discovered-unmerged" },
    );
    const neverPushed = await manager.requestWorktree(
      "s_merged_no_upstream",
      { baseRef: "HEAD", branch: "fix/never-pushed" },
    );
    for (const worktree of [
      automatic.worktree,
      explicit.worktree,
      legacyMerged.worktree,
      unprovenMerged.worktree,
      discoveredAutomatic.worktree,
      discoveredExplicit.worktree,
      unmergedMissingUpstream.worktree,
    ]) {
      execFileSync("git", ["-C", worktree.path, "push",
        ...([discoveredAutomatic.worktree, discoveredExplicit.worktree].includes(worktree) ? [] : ["-u"]),
        "origin", worktree.branch]);
      if (![legacyMerged.worktree, discoveredAutomatic.worktree, discoveredExplicit.worktree,
        unmergedMissingUpstream.worktree].includes(worktree)) {
        await manager.linkWorktreePullRequest(
          "s_merged_no_upstream",
          worktree.path,
          `https://github.com/picoduck/wollipog/pull/${worktree === automatic.worktree
            ? "710"
            : worktree === explicit.worktree ? "711" : "713"}`,
        );
      }
      execFileSync("git", ["-C", worktree.path, "push", "origin", "--delete", worktree.branch]);
    }
    const forgeCalls = new Map<string, number>();
    const discoveryCalls = new Map<string, number>();
    let enableExplicitDiscovery = false;
    let forgeUnavailablePath: string | undefined;
    let removeSiblingOnResolve: string | undefined;
    (manager as unknown as {
      resolveWorktreePullRequestState: (path: string) => Promise<{ state: "merged"; headOid?: string } | null>;
    }).resolveWorktreePullRequestState = async (path) => {
      forgeCalls.set(path, (forgeCalls.get(path) ?? 0) + 1);
      if (removeSiblingOnResolve) {
        const latest = store.readMeta("s_merged_no_upstream")!;
        store.patchMeta("s_merged_no_upstream", {
          worktrees: latest.worktrees?.filter((item) => item.path !== removeSiblingOnResolve),
        });
        removeSiblingOnResolve = undefined;
      }
      if (path === forgeUnavailablePath) return null;
      if (path === unprovenMerged.worktree.path) return { state: "merged" };
      return {
        state: "merged",
        headOid: execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      };
    };
    (manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
    }).discoverMergedWorktreePullRequest = async (path, branch, options) => {
      discoveryCalls.set(path, (discoveryCalls.get(path) ?? 0) + 1);
      const isDiscoverable = path === discoveredAutomatic.worktree.path ||
        (enableExplicitDiscovery && path === discoveredExplicit.worktree.path);
      if (!isDiscoverable) return null;
      return mergedWorktreePullRequestForBranch(path, branch, {
        ...options,
        runForgeCommand: async () => ({
          stdout: JSON.stringify([{
            url: `https://github.com/picoduck/wollipog/pull/${path === discoveredAutomatic.worktree.path ? "714" : "715"}`,
            state: "MERGED",
            headRefOid: execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
            headRefName: branch,
          }]),
          stderr: "",
        }),
      });
    };

    const activeEntries = (manager as unknown as { active: Map<string, unknown> }).active;
    activeEntries.set("s_merged_no_upstream", {
      context: { kind: "native" },
      cwd: explicit.worktree.path,
      worktree: { path: explicit.worktree.path, branch: explicit.worktree.branch },
    });
    const beforeReconciliation = store.readMeta("s_merged_no_upstream")!;
    const reconciliationSiblingPath = join(root, "reconciliation-sibling");
    store.patchMeta("s_merged_no_upstream", {
      worktrees: [
        ...(beforeReconciliation.worktrees ?? []),
        {
          id: "reconciliation-sibling",
          path: reconciliationSiblingPath,
          branch: "fix/reconciliation-sibling",
          source: "created",
        },
      ],
    });
    removeSiblingOnResolve = reconciliationSiblingPath;
    await manager.reconcileWorktreePullRequests();

    assert.equal(existsSync(automatic.worktree.path), false,
      "automatic reconciliation removes the inactive merged worktree without its remote branch");
    assert.equal(existsSync(discoveredAutomatic.worktree.path), false,
      "automatic reconciliation discovers and removes an externally opened merged PR worktree");
    assert.equal(existsSync(discoveredExplicit.worktree.path), true,
      "an unlinked worktree remains until forge discovery provides exact merged-head proof");
    assert.equal(existsSync(unmergedMissingUpstream.worktree.path), true,
      "a deleted upstream without merged-head proof remains protected");
    assert.equal(existsSync(neverPushed.worktree.path), true,
      "a never-pushed worktree remains protected");
    assert.equal(existsSync(explicit.worktree.path), true,
      "the worktree still used by a provider remains protected");
    const persistedExplicit = store.readMeta("s_merged_no_upstream")?.worktrees
      ?.find((item) => item.path === explicit.worktree.path)?.pullRequest;
    assert.equal(persistedExplicit?.state, "merged",
      "the terminal forge proof remains available for a later explicit discard",
    );
    assert.equal(persistedExplicit?.headOid,
      execFileSync("git", ["-C", explicit.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      "the exact merged head survives the durable session-store round trip");
    assert.equal(forgeCalls.get(unprovenMerged.worktree.path), 1,
      "a reconciliation pass does not repeat a forge lookup that returned no head proof");
    assert.equal(existsSync(unprovenMerged.worktree.path), true,
      "a merged lifecycle state without head proof cannot replace the missing upstream");
    assert.equal(store.readMeta("s_merged_no_upstream")?.worktrees
      ?.some((item) => item.id === "reconciliation-sibling"), false,
      "automatic reconciliation cannot resurrect a sibling record removed during forge I/O");

    const discoveryCallsBeforeActiveDiscard = discoveryCalls.get(discoveredExplicit.worktree.path) ?? 0;
    activeEntries.set("s_merged_no_upstream", {
      context: { kind: "native" },
      cwd: discoveredExplicit.worktree.path,
      worktree: { path: discoveredExplicit.worktree.path, branch: discoveredExplicit.worktree.branch },
    });
    const activeRetirement = await manager.discardWorktree(
      "s_merged_no_upstream",
      discoveredExplicit.worktree.path,
    );
    assert.deepEqual(activeRetirement.retirement, { status: "deferred", reason: "provider_active" });
    assert.equal(discoveryCalls.get(discoveredExplicit.worktree.path) ?? 0, discoveryCallsBeforeActiveDiscard + 1,
      "safe-discard eligibility is checked before an active provider is retired");
    activeEntries.delete("s_merged_no_upstream");
    const launchGenerations = (manager as unknown as { launchGenerations: Map<string, number> }).launchGenerations;
    // A real `starting` session always owns a launch generation. Model that fence so this test's
    // explicit-discovery assertions do not race the missed-boundary `setImmediate` replay.
    launchGenerations.set("s_merged_no_upstream", 1);
    store.patchMeta("s_merged_no_upstream", {
      status: "starting",
      worktreePath: discoveredExplicit.worktree.path,
      worktreeBranch: discoveredExplicit.worktree.branch,
      worktreePending: true,
    });
    const launchingRetirement = await manager.discardWorktree(
      "s_merged_no_upstream",
      discoveredExplicit.worktree.path,
    );
    assert.deepEqual(launchingRetirement.retirement, { status: "deferred", reason: "cleanup_pending" });
    assert.equal(discoveryCalls.get(discoveredExplicit.worktree.path) ?? 0, discoveryCallsBeforeActiveDiscard + 1,
      "explicit discard rejects a launching worktree before another forge discovery");
    store.patchMeta("s_merged_no_upstream", {
      status: "idle",
      worktreePath: null,
      worktreeBranch: undefined,
      worktreePending: false,
    });
    launchGenerations.delete("s_merged_no_upstream");
    await manager.discardWorktree("s_merged_no_upstream", explicit.worktree.path);
    assert.equal(existsSync(explicit.worktree.path), false,
      "explicit discard also accepts the verified merged worktree without its remote branch");

    enableExplicitDiscovery = true;
    await manager.discardWorktree("s_merged_no_upstream", discoveredExplicit.worktree.path);
    assert.equal(existsSync(discoveredExplicit.worktree.path), false,
      "explicit discard discovers an externally opened merged PR before applying the same head proof");
    await assert.rejects(
      manager.discardWorktree("s_merged_no_upstream", unmergedMissingUpstream.worktree.path),
      /branch has no upstream/,
    );
    await assert.rejects(
      manager.discardWorktree("s_merged_no_upstream", neverPushed.worktree.path),
      /branch has no upstream/,
    );
    assert.ok((discoveryCalls.get(discoveredAutomatic.worktree.path) ?? 0) >= 1);
    assert.ok((discoveryCalls.get(unmergedMissingUpstream.worktree.path) ?? 0) >= 1);

    await manager.linkWorktreePullRequest(
      "s_merged_no_upstream",
      legacyMerged.worktree.path,
      "https://github.com/picoduck/wollipog/pull/712",
    );
    const beforeUpgrade = store.readMeta("s_merged_no_upstream")!;
    store.patchMeta("s_merged_no_upstream", {
      worktrees: [
        ...(beforeUpgrade.worktrees?.map((item) => item.path === legacyMerged.worktree.path
          ? { ...item, pullRequest: { ...item.pullRequest!, state: "merged", headOid: undefined } }
          : item) ?? []),
        {
          id: "concurrently-removed-sibling",
          path: join(root, "concurrently-removed-sibling"),
          branch: "fix/concurrently-removed-sibling",
          source: "created",
        },
      ],
    });
    removeSiblingOnResolve = join(root, "concurrently-removed-sibling");
    await manager.discardWorktree("s_merged_no_upstream", legacyMerged.worktree.path);
    assert.equal(existsSync(legacyMerged.worktree.path), false,
      "explicit discard refreshes a merged record persisted by a pre-proof runner");
    assert.equal(store.readMeta("s_merged_no_upstream")?.worktrees
      ?.some((item) => item.id === "concurrently-removed-sibling"), false,
      "forge re-verification cannot resurrect a sibling record removed by another runner");

    forgeUnavailablePath = unprovenMerged.worktree.path;
    await assert.rejects(manager.discardWorktree("s_merged_no_upstream", unprovenMerged.worktree.path),
      /branch has no upstream/);
    assert.equal(existsSync(unprovenMerged.worktree.path), true,
      "a legacy merged record remains fail-closed when forge proof is unavailable");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing-upstream reconciliation is bounded, fair, identity-aware, and lane-independent", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-bounded-pr-discovery-"));
  const dataDir = join(root, "data");
  const candidatePaths = Array.from({ length: 20 }, (_, index) =>
    join(root, `candidate-${index.toString().padStart(2, "0")}`));
  const heads = new Map(candidatePaths.map((path, index) => [path, index.toString(16).padStart(40, "0")]));
  const laneProbePath = join(root, "lane-probe-attached");
  let manager: SessionManager | undefined;
  let releaseFirstWave: (() => void) | undefined;
  try {
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_bounded_discovery", agentId: "claude", workspaceId: "repo", repoPath: root,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "bounded",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      worktrees: [
        ...[...candidatePaths].reverse().map((path) => {
          const index = candidatePaths.indexOf(path);
          return {
            id: `candidate-${index}`, path, branch: `fix/candidate-${index}`, source: "created" as const,
          };
        }),
        { id: "lane-probe", path: laneProbePath, branch: "fix/lane-probe", source: "attached" as const },
      ],
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    let now = 1_000_000;
    let holdFirstWave = true;
    const firstWave = new Promise<void>((resolve) => { releaseFirstWave = resolve; });
    let active = 0;
    let highWater = 0;
    const attempts: string[] = [];
    let mergedPath: string | undefined;
    let ineligiblePath: string | undefined;
    let forgeUnavailablePath: string | undefined;
    const internals = manager as unknown as {
      readWorktreeBranch: (path: string, options?: { timeoutMs?: number }) => Promise<string | undefined>;
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
      resolveWorktreePullRequestState: () => Promise<null>;
      discardSessionWorktreeIfSafe: () => Promise<{ removed: false; reason: "unavailable" }>;
      worktreePullRequestDiscoveryNow: () => number;
      worktreePullRequestDiscoveryCursor: number;
      worktreePullRequestDiscoveryRetryAt: Map<string, { identity: string; retryAt: number }>;
    };
    internals.worktreePullRequestDiscoveryNow = () => now;
    internals.readWorktreeBranch = async (path, options) => {
      assert.equal(options?.timeoutMs, 8_000, "periodic branch discovery uses the bounded Git preflight");
      const index = candidatePaths.indexOf(path);
      return index >= 0 ? `fix/candidate-${index}-actual` : undefined;
    };
    internals.resolveWorktreePullRequestState = async () => null;
    internals.discardSessionWorktreeIfSafe = async () => ({ removed: false, reason: "unavailable" });
    internals.discoverMergedWorktreePullRequest = async (path, branch, options = {}) => {
      assert.equal(options.preflightTimeoutMs, 8_000, "periodic discovery uses the bounded Git preflight");
      if (path === ineligiblePath) {
        options.onIneligible?.();
        return null;
      }
      const headOid = heads.get(path)!;
      if (!options.onForgeAttempt?.({ remote: "origin", merge: `refs/heads/${branch}`, headOid })) return null;
      attempts.push(path);
      if (path === forgeUnavailablePath) {
        options.onForgeUnavailable?.();
        return null;
      }
      active++;
      highWater = Math.max(highWater, active);
      if (holdFirstWave) await firstWave;
      active--;
      return path === mergedPath
        ? {
          url: "https://github.com/picoduck/wollipog/pull/1019",
          state: "merged",
          headOid,
          provider: "github",
          kind: "pull_request",
        }
        : null;
    };

    const firstPass = manager.reconcileWorktreePullRequests();
    await waitForCondition(() => attempts.length === 4, "the fixed first discovery wave did not start");
    assert.equal(active, 4);
    assert.equal(attempts.length, 4, "the fifth forge lookup waits for a worker slot");
    await manager.linkWorktreePullRequest(
      "s_bounded_discovery",
      laneProbePath,
      "https://github.com/picoduck/wollipog/pull/999",
    );
    assert.equal(store.readMeta("s_bounded_discovery")?.worktrees
      ?.find((worktree) => worktree.path === laneProbePath)?.pullRequest?.state, "open",
      "forge I/O does not hold even the candidate-owning session's worktree lane");
    holdFirstWave = false;
    releaseFirstWave();
    await firstPass;
    assert.equal(attempts.length, 8, "one pass admits only the documented candidate budget");
    assert.deepEqual(attempts, candidatePaths.slice(0, 8),
      "candidate admission is deterministic even when persisted worktrees are reversed");
    assert.equal(highWater, 4, "forge subprocess concurrency has a fixed ceiling");

    await manager.reconcileWorktreePullRequests();
    assert.equal(attempts.length, 16, "the rotating cursor advances to the next candidate slice");
    await manager.reconcileWorktreePullRequests();
    assert.equal(attempts.length, 20, "every candidate is eventually inspected despite the smaller pass budget");
    await manager.reconcileWorktreePullRequests();
    assert.equal(attempts.length, 20, "unchanged negative identities reuse their backoff");

    heads.set(candidatePaths[12]!, "f".repeat(40));
    heads.set(candidatePaths[15]!, "e".repeat(40));
    ineligiblePath = candidatePaths[14];
    forgeUnavailablePath = candidatePaths[15];
    await manager.reconcileWorktreePullRequests();
    assert.equal(attempts.length, 22, "changed heads invalidate only their prior negative identities");
    assert.equal(internals.worktreePullRequestDiscoveryRetryAt.has(
      JSON.stringify(["s_bounded_discovery", ineligiblePath]),
    ), false, "a changed upstream eligibility invalidates its negative cache entry");
    assert.equal(internals.worktreePullRequestDiscoveryRetryAt.has(
      JSON.stringify(["s_bounded_discovery", forgeUnavailablePath]),
    ), false, "forge unavailability is not cached as an authoritative negative");
    forgeUnavailablePath = undefined;
    internals.worktreePullRequestDiscoveryCursor = 12;
    await manager.reconcileWorktreePullRequests();
    assert.equal(attempts.length, 23, "an unavailable forge is retried on the candidate's next eligible pass");
    ineligiblePath = undefined;

    const linkedPath = candidatePaths[13]!;
    const linkedCacheKey = JSON.stringify(["s_bounded_discovery", linkedPath]);
    assert.equal(internals.worktreePullRequestDiscoveryRetryAt.has(linkedCacheKey), true);
    await manager.linkWorktreePullRequest(
      "s_bounded_discovery",
      linkedPath,
      "https://github.com/picoduck/wollipog/pull/1000",
    );
    assert.equal(internals.worktreePullRequestDiscoveryRetryAt.has(linkedCacheKey), false,
      "explicit linkage invalidates its negative cache entry immediately");

    mergedPath = candidatePaths[0];
    now += 31 * 60 * 1_000;
    await manager.reconcileWorktreePullRequests();
    assert.equal(store.readMeta("s_bounded_discovery")?.worktrees
      ?.find((worktree) => worktree.path === mergedPath)?.pullRequest?.state, "merged",
      "an expired negative is retried and a later merge is discovered");

    store.patchMeta("s_bounded_discovery", { worktrees: [] });
    now += 31 * 60 * 1_000;
    await manager.reconcileWorktreePullRequests();
    assert.equal(internals.worktreePullRequestDiscoveryRetryAt.size, 0,
      "expired negatives are purged even when no discovery candidates remain");
  } finally {
    releaseFirstWave?.();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy merged-worktree discard refreshes launch state and reports vanished records", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-legacy-discard-refresh-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_legacy_discard_refresh", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const launching = await manager.requestWorktree(
      "s_legacy_discard_refresh",
      { baseRef: "HEAD", branch: "fix/legacy-discard-launching" },
    );
    const vanished = await manager.requestWorktree(
      "s_legacy_discard_refresh",
      { baseRef: "HEAD", branch: "fix/legacy-discard-vanished" },
    );
    for (const [worktree, pullRequest] of [
      [launching.worktree, "https://github.com/picoduck/wollipog/pull/720"],
      [vanished.worktree, "https://github.com/picoduck/wollipog/pull/721"],
    ] as const) {
      execFileSync("git", ["-C", worktree.path, "push", "-u", "origin", worktree.branch]);
      await manager.linkWorktreePullRequest("s_legacy_discard_refresh", worktree.path, pullRequest);
      execFileSync("git", ["-C", worktree.path, "push", "origin", "--delete", worktree.branch]);
    }
    const beforeLegacyPatch = store.readMeta("s_legacy_discard_refresh")!;
    store.patchMeta("s_legacy_discard_refresh", {
      status: "idle",
      worktreePath: null,
      worktreePending: false,
      worktrees: beforeLegacyPatch.worktrees?.map((item) => ({
        ...item,
        pullRequest: item.pullRequest
          ? { ...item.pullRequest, state: "merged" as const, headOid: undefined }
          : undefined,
      })),
    });

    const internals = manager as unknown as {
      resolveWorktreePullRequestState: (path: string) => Promise<{ state: "merged"; headOid: string }>;
    };
    const deferForgeResolution = (expectedPath: string) => {
      let signalStarted!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => { signalStarted = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      internals.resolveWorktreePullRequestState = async (path) => {
        assert.equal(path, expectedPath);
        const headOid = execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
        signalStarted();
        await gate;
        return { state: "merged", headOid };
      };
      return { started, release };
    };

    const launchingResolution = deferForgeResolution(launching.worktree.path);
    const launchingDiscard = manager.discardWorktree("s_legacy_discard_refresh", launching.worktree.path);
    await launchingResolution.started;
    store.patchMeta("s_legacy_discard_refresh", {
      status: "starting",
      worktreePath: launching.worktree.path,
      worktreeBranch: launching.worktree.branch,
      worktreePending: true,
    });
    launchingResolution.release();
    assert.deepEqual((await launchingDiscard).retirement, { status: "deferred", reason: "provider_launching" });
    assert.equal(existsSync(launching.worktree.path), true,
      "a launch recorded during forge verification keeps the merged worktree intact");
    assert.equal(store.readMeta("s_legacy_discard_refresh")?.worktrees
      ?.find((item) => item.path === launching.worktree.path)?.pullRequest?.headOid,
      execFileSync("git", ["-C", launching.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      "the refreshed merge proof is retained while launch state blocks cleanup");

    store.patchMeta("s_legacy_discard_refresh", {
      status: "idle",
      worktreePath: null,
      worktreeBranch: undefined,
      worktreePending: false,
    });
    const vanishedResolution = deferForgeResolution(vanished.worktree.path);
    const vanishedDiscard = manager.discardWorktree("s_legacy_discard_refresh", vanished.worktree.path);
    await vanishedResolution.started;
    const beforeRemoval = store.readMeta("s_legacy_discard_refresh")!;
    store.patchMeta("s_legacy_discard_refresh", {
      worktrees: beforeRemoval.worktrees?.filter((item) => item.path !== vanished.worktree.path),
    });
    vanishedResolution.release();
    await assert.rejects(vanishedDiscard, /worktree record was removed while checking forge state/);
    assert.equal(existsSync(vanished.worktree.path), true,
      "a vanished metadata record is not misreported as a filesystem removal");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal PR cleanup waits until the provider releases its exact cwd", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-active-pr-worktree-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_active_pr", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "active",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const active = await manager.requestWorktree("s_active_pr", { baseRef: "HEAD", branch: "fix/active-pr" });
    execFileSync("git", ["-C", active.worktree.path, "push", "-u", "origin", active.worktree.branch]);
    await manager.linkWorktreePullRequest(
      "s_active_pr",
      active.worktree.path,
      "https://github.com/picoduck/wollipog/pull/705",
    );
    (manager as unknown as {
      resolveWorktreePullRequestState: (path: string) => Promise<{ state: "merged"; headOid: string }>;
    }).resolveWorktreePullRequestState = async (path) => ({
      state: "merged",
      headOid: execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    });
    const activeEntries = (manager as unknown as { active: Map<string, unknown> }).active;
    activeEntries.set("s_active_pr", {
      cwd: active.worktree.path,
      worktree: { path: active.worktree.path, branch: active.worktree.branch },
    });
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(active.worktree.path), true);
    assert.equal(store.readMeta("s_active_pr")?.worktrees?.[0]?.pullRequest?.state, "merged",
      "terminal state is durable while cleanup waits for the live process");

    activeEntries.delete("s_active_pr");
    const siblingStore = new SessionStore(join(dataDir, "sessions"));
    assert.equal(siblingStore.acquireWorktreeLease("s_active_pr", "sibling-provider"), true);
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(active.worktree.path), true,
      "a provider lease held through another store instance is also authoritative");
    siblingStore.releaseWorktreeLease("s_active_pr", "sibling-provider");
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(active.worktree.path), false, "durable terminal state retries without another forge call");
    assert.equal(store.readMeta("s_active_pr")?.worktreePath, null);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("deletion includes an active legacy worktree missing from a populated inventory", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-union-wt-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const requested = await createRequestedWorktree(repo, "s_union", {
      baseRef: "HEAD",
      branch: "fix/inventory",
    }, { dataDir });
    const legacy = await createWorktree(repo, "s_union", { dataDir });
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_union", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: legacy.path, worktreeBranch: legacy.branch,
      worktrees: [{
        id: "requested", path: requested.path, branch: requested.branch,
        baseRef: requested.baseRef, baseCommit: requested.baseCommit, source: "created",
      }],
      driver: "claude-code", command: "claude", args: [], env: {}, context: { kind: "native" },
      agentSessionId: null, status: "stopped", title: "union", config: {}, tokensIn: 0,
      tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0,
      createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);

    await manager.delete("s_union");
    assert.equal(existsSync(requested.path), false);
    assert.equal(existsSync(legacy.path), false);
    assert.throws(() => execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/fix/inventory"]));
    assert.throws(() => execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${legacy.branch}`]));
    assert.deepEqual(new WorktreeCleanupJournal(dataDir).list(), []);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("repository-gone deletion retains an unproved external worktree for retry", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-delete-gone-repo-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  const logs: string[] = [];
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createWorktree(repo, "s_repo_gone", { dataDir });
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_repo_gone", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: handle.path, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "stopped", title: "delete",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, (line) => logs.push(line), store, "runner", undefined, undefined, dataDir);

    rmSync(repo, { recursive: true, force: true });
    await manager.delete("s_repo_gone");

    assert.equal(store.has("s_repo_gone"), false);
    assert.equal(existsSync(handle.path), true, "cleanup retains a path whose repository identity is unavailable");
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "the durable cleanup proof remains available for a later retry");
    assert.equal(logs.some((line) => line.includes("worktree cleanup") && line.includes("needs retry")), true);
    assert.equal(logs.some((line) => line.includes(repo) || line.includes(handle.path)), false,
      "cleanup diagnostics do not expose repository or worktree values");
    assert.ok(logs.every((line) => line.length <= 160), "cleanup diagnostics remain bounded");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("session deletion waits for startup checkpoint synchronization before sweeping both namespaces", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-sync-delete-race-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseSync = () => {};
  let deletePromise: Promise<void> | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const handle = await createWorktree(repo, "s_sync_delete", { dataDir });
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_sync_delete", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: handle.path, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "stopped", title: "delete",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    const tree = execFileSync("git", ["-C", repo, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repo, "update-ref", "refs/mam/s_sync_delete/turn-1", tree]);

    let syncUpdateStartedResolve!: () => void;
    const syncUpdateStarted = new Promise<void>((resolve) => { syncUpdateStartedResolve = resolve; });
    const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
    let deletionEnumerationStarted = false;
    const realGit = async (cwd: string, args: string[], opts?: GitRunOpts): Promise<string> =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: { ...process.env, ...opts?.env },
        input: opts?.stdin,
        timeout: opts?.timeoutMs,
      });
    setGitRunnerForTests(async (cwd, args, opts) => {
      if (args[0] === "update-ref" && opts?.stdin?.includes("create refs/wollipog/s_sync_delete/turn-1")) {
        syncUpdateStartedResolve();
        await syncGate;
      }
      if (args[0] === "for-each-ref" && args[1] === "--format=%(refname)" &&
          args[2]?.endsWith("/s_sync_delete/")) {
        deletionEnumerationStarted = true;
      }
      return realGit(cwd, args, opts);
    });

    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    manager.reconcileStore();
    await syncUpdateStarted;
    let deleteSettled = false;
    deletePromise = manager.delete("s_sync_delete").finally(() => { deleteSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(deletionEnumerationStarted, false, "deletion must not enumerate a partial pre-sync ref set");
    assert.equal(deleteSettled, false, "deletion must remain fenced while startup synchronization is active");

    releaseSync();
    await deletePromise;
    assert.equal(deletionEnumerationStarted, true);
    assert.equal(execFileSync(
      "git", ["-C", repo, "for-each-ref", "--format=%(refname)", "refs/mam/s_sync_delete/"],
      { encoding: "utf8" },
    ).trim(), "");
    assert.equal(execFileSync(
      "git", ["-C", repo, "for-each-ref", "--format=%(refname)", "refs/wollipog/s_sync_delete/"],
      { encoding: "utf8" },
    ).trim(), "");
  } finally {
    releaseSync();
    await deletePromise?.catch(() => {});
    setGitRunnerForTests();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("restarting a worktree session reuses isolation instead of failing or orphaning it", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-restart-wt-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: Array<{ type: string; status?: string }> = [];
    const factory = () => ({
      pid: 1, initialize: async () => {}, newSession: async () => {},
      prompt: async () => ({ stopReason: "end_turn" as const }), cancel: () => {}, dispose: () => {},
      setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => null,
    });
    const manager = new SessionManager((message) => messages.push(message as never), () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_restart", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const firstPath = store.readMeta("s_restart")?.worktreePath;
    assert.ok(firstPath);
    await manager.start(spec);
    assert.equal(store.readMeta("s_restart")?.worktreePath, firstPath);
    assert.equal(messages.some((message) => message.type === "session_status" && message.status === "failed"), false);
    manager.stop("s_restart");
    await manager.delete("s_restart");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an automatic worktree reaches snapshots and renders its verified branch", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-automatic-worktree-snapshot-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const factory = () => ({
      pid: 1, initialize: async () => {}, newSession: async () => {},
      prompt: async () => ({ stopReason: "end_turn" as const }), cancel: () => {}, dispose: () => {},
      setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => null,
    });
    manager = new SessionManager(
      () => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1,
    );
    const sessionId = "s_automatic_snapshot";
    assert.equal(await manager.start({
      sessionId, workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code",
      context: { kind: "native" },
    }), true);

    const snapshot = store.snapshots().find((candidate) => candidate.id === sessionId);
    assert.ok(snapshot?.worktreePath, "the automatic worktree is selected in the snapshot");
    assert.equal(
      cardBranch(snapshot),
      `agent/${sessionId}`,
      "the session card names the verified current branch instead of an unknown branch",
    );
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelling automatic identity verification cannot publish or claim capacity", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-automatic-worktree-cancel-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseProof!: () => void;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: RunnerToControlPlane[] = [];
    let constructed = false;
    manager = new SessionManager(
      (message) => messages.push(message), () => {}, store, "runner", undefined,
      (() => {
        constructed = true;
        throw new Error("a cancelled launch must not construct a provider");
      }) as never,
      dataDir, 1,
    );
    const internals = manager as unknown as {
      persistedWorktreeFailure: SessionManager["persistedWorktreeFailure"];
      admitted: Set<string>;
    };
    const originalProof = internals.persistedWorktreeFailure.bind(manager);
    let proofEntered!: () => void;
    const entered = new Promise<void>((resolve) => { proofEntered = resolve; });
    const gate = new Promise<void>((resolve) => { releaseProof = resolve; });
    internals.persistedWorktreeFailure = async (...args) => {
      const verified = await originalProof(...args);
      proofEntered();
      await gate;
      return verified;
    };

    const sessionId = "s_automatic_cancel";
    const started = manager.start({
      sessionId, workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code",
      context: { kind: "native" },
    });
    await entered;
    const startingBeforeCancel = messages.filter((message) =>
      message.type === "session_status" && message.status === "starting").length;
    manager.cancel(sessionId);
    releaseProof();

    assert.equal(await started, false);
    assert.equal(constructed, false);
    assert.deepEqual([...internals.admitted], [], "the stale continuation never claims a capacity slot");
    assert.equal(messages.filter((message) =>
      message.type === "session_status" && message.status === "starting").length, startingBeforeCancel,
      "the stale continuation emits no later starting status");
    await manager.delete(sessionId);
  } finally {
    releaseProof?.();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("launch finalization cannot overwrite a worktree selected while launch is preparing", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-launch-worktree-race-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseFinalization = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => ({ stopReason: "end_turn" as const }), cancel: () => {}, dispose: () => {},
        setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => null,
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const lane = manager as unknown as {
      runWorktreeOperation: (sessionId: string, operation: () => Promise<unknown>) => Promise<unknown>;
    };
    const originalLane = lane.runWorktreeOperation.bind(manager);
    let laneCalls = 0;
    let finalizationReachedResolve!: () => void;
    const finalizationReached = new Promise<void>((resolve) => { finalizationReachedResolve = resolve; });
    const finalizationGate = new Promise<void>((resolve) => { releaseFinalization = resolve; });
    lane.runWorktreeOperation = async (sessionId, operation) => {
      laneCalls++;
      if (laneCalls === 2) {
        finalizationReachedResolve();
        await finalizationGate;
      }
      return originalLane(sessionId, operation);
    };

    const spec = {
      sessionId: "s_launch_race", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    const launch = manager.start(spec);
    await finalizationReached;
    const selected = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD",
      branch: "fix/launch-race-selection",
    });
    assert.deepEqual(
      (await manager.discardWorktree(spec.sessionId, selected.worktree.path)).retirement,
      { status: "deferred", reason: "provider_launching" },
    );
    releaseFinalization();
    assert.equal(await launch, true);
    assert.equal(store.readMeta(spec.sessionId)?.worktreePath, selected.worktree.path);
    assert.deepEqual(launchedCwds, [selected.worktree.path],
      "provider construction uses the mutation lane's winning selection");
  } finally {
    releaseFinalization();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a launching retirement journaled after failed-launch finalization still reaps", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-launch-retirement-race-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseSnapshot = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_launch_retirement_race", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const selected = await manager.requestWorktree("s_launch_retirement_race", {
      baseRef: "HEAD", branch: "fix/launch-retirement-race",
    });
    store.patchMeta("s_launch_retirement_race", {
      status: "starting",
      worktreePending: true,
    });

    const internals = manager as unknown as {
      launchGenerations: Map<string, number>;
      ensureDurableWorktreeHookSnapshot: (...args: unknown[]) => Promise<void>;
      finishLaunchGeneration: (sessionId: string, generation: number) => void;
      reapWorktree: (record: WorktreeCleanupRecord) => Promise<void>;
    };
    internals.launchGenerations.set("s_launch_retirement_race", 42);
    const originalEnsureSnapshot = internals.ensureDurableWorktreeHookSnapshot.bind(manager);
    let signalSnapshotReady!: () => void;
    const snapshotReady = new Promise<void>((resolve) => { signalSnapshotReady = resolve; });
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    internals.ensureDurableWorktreeHookSnapshot = async (...args) => {
      await originalEnsureSnapshot(...args);
      signalSnapshotReady();
      await snapshotGate;
    };
    let signalReaped!: (record: WorktreeCleanupRecord) => void;
    const reaped = new Promise<WorktreeCleanupRecord>((resolve) => { signalReaped = resolve; });
    internals.reapWorktree = async (record) => { signalReaped(record); };

    const discard = manager.discardWorktree("s_launch_retirement_race", selected.worktree.path);
    await snapshotReady;
    internals.finishLaunchGeneration("s_launch_retirement_race", 42);
    releaseSnapshot();
    assert.deepEqual((await discard).retirement, { status: "deferred", reason: "provider_launching" });
    assert.equal((await reaped).worktreePath, selected.worktree.path,
      "journal creation schedules the replay missed by failed-launch finalization");
  } finally {
    releaseSnapshot();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a retirement deferred by a closing provider replays when that retirement completes", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-closing-retirement-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseClose = () => {};
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_closing_retirement", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    let closeStartedResolve!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closeStartedResolve = resolve; });
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const factory = () => ({
      pid: 1,
      initialize: async () => {},
      newSession: async () => {},
      close: async () => { closeStartedResolve(); await closeGate; },
      prompt: async () => "end_turn" as const,
      cancel: () => {}, dispose: () => {}, setConfig: () => {},
      resolvePermission: () => false, agentSessionId: () => "provider-session-id",
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    // No forge linkage exists for this branch; keep discovery deterministic and offline.
    (manager as unknown as { discoverMergedWorktreePullRequest: () => Promise<null> })
      .discoverMergedWorktreePullRequest = async () => null;
    const selected = await manager.requestWorktree("s_closing_retirement", {
      baseRef: "HEAD", branch: "fix/closing-retirement",
    });
    execFileSync("git", ["-C", selected.worktree.path, "push", "-u", "origin", selected.worktree.branch]);
    await manager.start({
      sessionId: "s_closing_retirement", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code" as const,
      context: { kind: "native" as const },
    });

    manager.stop("s_closing_retirement");
    await closeStarted;
    const internals = manager as unknown as {
      active: Map<string, unknown>;
      closing: Map<string, unknown>;
    };
    assert.equal(internals.active.has("s_closing_retirement"), false,
      "stop deletes the active entry before installing the closing fence");
    assert.equal(internals.closing.has("s_closing_retirement"), true);

    const retirement = await manager.discardWorktree("s_closing_retirement", selected.worktree.path);
    assert.deepEqual(retirement.retirement, { status: "deferred", reason: "provider_active" },
      "a discard requested during provider retirement is durably deferred, never silently removed");
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(selected.worktree.path), true,
      "the closing fence still protects the worktree while the provider is being disposed");
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "the deferral persists exactly one durable retirement intent");

    releaseClose();
    await waitForCondition(() => !existsSync(selected.worktree.path),
      "retirement completion did not replay the journaled deferral");
    await waitForCondition(() => new WorktreeCleanupJournal(dataDir).list().length === 0,
      "the completed retirement did not clear its journal record");
    assert.equal(store.readMeta("s_closing_retirement")?.worktrees?.length ?? 0, 0,
      "replay clears the inventory row together with the worktree");
  } finally {
    releaseClose();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("replay refreshes a merged-head proof the launching deferral was journaled without", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-deferred-merged-head-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_deferred_merged_head", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const merged = await manager.requestWorktree("s_deferred_merged_head", {
      baseRef: "HEAD", branch: "fix/deferred-merged",
    });
    const unmerged = await manager.requestWorktree("s_deferred_merged_head", {
      baseRef: "HEAD", branch: "fix/deferred-unmerged",
    });
    const diverged = await manager.requestWorktree("s_deferred_merged_head", {
      baseRef: "HEAD", branch: "fix/deferred-diverged",
    });
    for (const worktree of [merged.worktree, unmerged.worktree, diverged.worktree]) {
      execFileSync("git", ["-C", worktree.path, "push",
        ...(worktree === merged.worktree ? [] : ["-u"]), "origin", worktree.branch]);
      execFileSync("git", ["-C", worktree.path, "push", "origin", "--delete", worktree.branch]);
      if (worktree !== merged.worktree) {
        execFileSync("git", ["-C", worktree.path, "switch", "-c", `${worktree.branch}-actual`]);
      }
    }
    let discoveryEnabled = false;
    const discoveryCalls = new Map<string, number>();
    const discoveryBranches = new Map<string, string>();
    (manager as unknown as {
      discoverMergedWorktreePullRequest: typeof mergedWorktreePullRequestForBranch;
    }).discoverMergedWorktreePullRequest = async (path, branch, options) => {
      discoveryCalls.set(path, (discoveryCalls.get(path) ?? 0) + 1);
      discoveryBranches.set(path, branch);
      if (!discoveryEnabled || path === unmerged.worktree.path) return null;
      if (path === merged.worktree.path) {
        return mergedWorktreePullRequestForBranch(path, branch, {
          ...options,
          runForgeCommand: async () => ({
            stdout: JSON.stringify([{
              url: "https://github.com/picoduck/wollipog/pull/810",
              state: "MERGED",
              headRefOid: execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
              headRefName: branch,
            }]),
            stderr: "",
          }),
        });
      }
      return {
        url: "https://github.com/picoduck/wollipog/pull/811",
        state: "merged",
        // The diverged worktree's forge head names a commit this branch never reached.
        headOid: "b".repeat(40),
        provider: "github",
        kind: "pull_request",
      };
    };

    const internals = manager as unknown as {
      launchGenerations: Map<string, number>;
      finishLaunchGeneration: (sessionId: string, generation: number) => void;
    };
    for (const worktree of [merged.worktree, unmerged.worktree, diverged.worktree]) {
      internals.launchGenerations.set("s_deferred_merged_head", 7);
      store.patchMeta("s_deferred_merged_head", {
        status: "starting",
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        worktreePending: true,
      });
      assert.deepEqual(
        (await manager.discardWorktree("s_deferred_merged_head", worktree.path)).retirement,
        { status: "deferred", reason: "provider_launching" },
        "a launching selection is journaled before any forge refresh can supply merged-head proof",
      );
    }
    const journaled = new WorktreeCleanupJournal(dataDir).list();
    assert.equal(journaled.length, 3);
    assert.equal(journaled.every((record) => record.verifiedMergedHead === undefined), true,
      "the launching deferral is journaled without merged-head proof");
    assert.equal([...discoveryCalls.values()].reduce((total, count) => total + count, 0), 0,
      "the launching deferral short-circuits before the forge is consulted");

    discoveryEnabled = true;
    store.patchMeta("s_deferred_merged_head", {
      status: "idle", worktreePath: null, worktreeBranch: undefined, worktreePending: false,
    });
    internals.finishLaunchGeneration("s_deferred_merged_head", 7);

    await waitForCondition(() => !existsSync(merged.worktree.path),
      "replay did not refresh the missing merged-head proof for a deleted remote branch");
    assert.equal(existsSync(unmerged.worktree.path), true,
      "a branch the forge cannot prove merged stays retained across replay");
    assert.equal(existsSync(diverged.worktree.path), true,
      "merged-head proof for a different commit cannot retire unpushed work");
    await waitForCondition(() => new WorktreeCleanupJournal(dataDir).list().length === 2,
      "only the proven retirement should complete");
    assert.equal(store.readMeta("s_deferred_merged_head")?.worktrees
      ?.find((item) => item.path === merged.worktree.path)?.pullRequest?.headOid,
      undefined,
      "the removed worktree leaves no inventory row behind");
    await waitForCondition(() => discoveryCalls.size === 3,
      "replay did not consult the forge for the proof each deferral lacks");
    assert.equal(discoveryBranches.get(merged.worktree.path), merged.worktree.branch,
      "replay discovers merge proof for the branch Git actually has checked out");

    const replay = manager as unknown as {
      cleanupJournal: { list: () => WorktreeCleanupRecord[] };
      reapWorktree: (record: WorktreeCleanupRecord) => Promise<void>;
    };
    const callsBeforeSecondReplay = new Map(discoveryCalls);
    for (const record of replay.cleanupJournal.list()) await replay.reapWorktree(record);
    assert.deepEqual(discoveryCalls, callsBeforeSecondReplay,
      "a negative refresh backs off instead of asking the forge again on every replay");
    assert.equal(existsSync(unmerged.worktree.path), true,
      "backing off the forge never relaxes the retention the missing proof requires");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("deferred replay refreshes a stale open linked PR and otherwise stays fail-closed", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-deferred-stale-linked-pr-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_deferred_stale_link", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const cases = ["merged", "missing", "open", "closed", "malformed", "mismatched", "replaced"] as const;
    type Case = (typeof cases)[number];
    const worktrees = new Map<Case, Awaited<ReturnType<SessionManager["requestWorktree"]>>["worktree"]>();
    const heads = new Map<string, string>();
    for (const name of cases) {
      const requested = await manager.requestWorktree("s_deferred_stale_link", {
        baseRef: "HEAD", branch: `agent/deferred-stale-${name}`,
      });
      execFileSync("git", ["-C", requested.worktree.path, "switch", "-c", `fix/deferred-stale-${name}`]);
      writeFileSync(join(requested.worktree.path, `${name}.txt`), `${name}\n`);
      execFileSync("git", ["-C", requested.worktree.path, "add", `${name}.txt`]);
      execFileSync("git", ["-C", requested.worktree.path, "commit", "-m", `${name} change`]);
      execFileSync("git", ["-C", requested.worktree.path, "push", "-u", "origin", `fix/deferred-stale-${name}`]);
      await manager.linkWorktreePullRequest(
        "s_deferred_stale_link",
        requested.worktree.path,
        `https://github.com/picoduck/wollipog/pull/${8200 + worktrees.size}`,
      );
      execFileSync("git", ["-C", requested.worktree.path, "push", "origin", "--delete", `fix/deferred-stale-${name}`]);
      worktrees.set(name, requested.worktree);
      heads.set(requested.worktree.path, execFileSync(
        "git", ["-C", requested.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" },
      ).trim());
    }
    const forgeCalls = new Map<string, number>();
    (manager as unknown as {
      resolveWorktreePullRequestState: (
        path: string,
      ) => Promise<{ state: "open" | "closed" | "merged"; headOid?: string } | null>;
    }).resolveWorktreePullRequestState = async (path) => {
      forgeCalls.set(path, (forgeCalls.get(path) ?? 0) + 1);
      const name = cases.find((candidate) => worktrees.get(candidate)?.path === path);
      assert.ok(name);
      if (name === "missing") return null;
      if (name === "open") return { state: "open", headOid: heads.get(path)! };
      if (name === "closed") return { state: "closed", headOid: heads.get(path)! };
      if (name === "malformed") return { state: "merged", headOid: "not-an-oid" };
      if (name === "mismatched") return { state: "merged", headOid: "b".repeat(40) };
      if (name === "replaced") {
        const beforeReplacement = store.readMeta("s_deferred_stale_link")!;
        store.patchMeta("s_deferred_stale_link", {
          worktrees: beforeReplacement.worktrees?.map((item) => item.path === path
            ? { ...item, pullRequest: { ...item.pullRequest!, url: "https://github.com/picoduck/wollipog/pull/9999" } }
            : item),
        });
      }
      return { state: "merged", headOid: heads.get(path)! };
    };

    const internals = manager as unknown as {
      launchGenerations: Map<string, number>;
      cleanupJournal: { list: () => WorktreeCleanupRecord[] };
      reapWorktree: (record: WorktreeCleanupRecord) => Promise<void>;
    };
    for (const name of cases) {
      const worktree = worktrees.get(name)!;
      internals.launchGenerations.set("s_deferred_stale_link", 17);
      store.patchMeta("s_deferred_stale_link", {
        status: "starting", worktreePath: worktree.path,
        worktreeBranch: worktree.branch, worktreePending: true,
      });
      assert.deepEqual(
        (await manager.discardWorktree("s_deferred_stale_link", worktree.path)).retirement,
        { status: "deferred", reason: "provider_launching" },
      );
    }
    assert.equal(forgeCalls.size, 0,
      "the launching boundary journals every retirement before consulting the linked PR");
    assert.equal(internals.cleanupJournal.list().length, cases.length);

    internals.launchGenerations.delete("s_deferred_stale_link");
    store.patchMeta("s_deferred_stale_link", {
      status: "idle", worktreePath: null, worktreeBranch: undefined, worktreePending: false,
    });
    for (const record of internals.cleanupJournal.list()) await internals.reapWorktree(record);

    assert.equal(existsSync(worktrees.get("merged")!.path), false,
      "an exact forge-verified merged head retires the deferred changed-branch worktree");
    assert.equal(store.readMeta("s_deferred_stale_link")?.worktrees
      ?.some((item) => item.path === worktrees.get("merged")!.path), false,
      "successful replay clears the retired worktree inventory row");
    assert.equal(forgeCalls.get(worktrees.get("merged")!.path), 1,
      "replay revalidates the exact stale open linkage once");
    for (const name of cases.filter((candidate) => candidate !== "merged")) {
      assert.equal(existsSync(worktrees.get(name)!.path), true,
        `${name} forge evidence cannot retire the deferred worktree`);
      assert.equal(forgeCalls.get(worktrees.get(name)!.path), 1,
        `${name} evidence is checked exactly once on the first replay`);
    }
    assert.equal(internals.cleanupJournal.list().length, cases.length - 1,
      "only the exact proven retirement completes");
    assert.equal(store.readMeta("s_deferred_stale_link")?.worktrees
      ?.find((item) => item.path === worktrees.get("replaced")!.path)?.pullRequest?.url,
      "https://github.com/picoduck/wollipog/pull/9999",
      "a concurrently replaced linkage is never overwritten by stale forge evidence");

    const callsBeforeBackoffReplay = new Map(forgeCalls);
    const backedOff = new Set<Case>(["missing", "open", "closed", "malformed", "mismatched"]);
    for (const record of internals.cleanupJournal.list()) {
      const name = cases.find((candidate) => worktrees.get(candidate)?.id === record.worktreeId);
      if (name && backedOff.has(name)) await internals.reapWorktree(record);
    }
    assert.deepEqual(forgeCalls, callsBeforeBackoffReplay,
      "negative or already-recorded evidence observes the existing replay backoff");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("replay never retires the worktree a launch generation is preparing to use", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-replay-launch-fence-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_replay_launch_fence", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    (manager as unknown as { discoverMergedWorktreePullRequest: () => Promise<null> })
      .discoverMergedWorktreePullRequest = async () => null;
    const selected = await manager.requestWorktree("s_replay_launch_fence", {
      baseRef: "HEAD", branch: "fix/replay-launch-fence",
    });
    execFileSync("git", ["-C", selected.worktree.path, "push", "-u", "origin", selected.worktree.branch]);
    const internals = manager as unknown as {
      launchGenerations: Map<string, number>;
      finishLaunchGeneration: (sessionId: string, generation: number) => void;
    };
    internals.launchGenerations.set("s_replay_launch_fence", 11);
    store.patchMeta("s_replay_launch_fence", {
      status: "starting",
      worktreePath: selected.worktree.path,
      worktreeBranch: selected.worktree.branch,
      worktreePending: true,
    });
    assert.deepEqual(
      (await manager.discardWorktree("s_replay_launch_fence", selected.worktree.path)).retirement,
      { status: "deferred", reason: "provider_launching" },
    );

    // The durable row still says the selected worktree is launching: no replay may touch it.
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(selected.worktree.path), true,
      "replay must not retire the selected worktree while the row says a provider is starting");

    // Launch preparation reaches the window before it publishes a provider entry or takes the
    // worktree lease: the row no longer reads as starting, but the generation still owns the path.
    store.patchMeta("s_replay_launch_fence", { status: "idle", worktreePending: false });
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(selected.worktree.path), true,
      "replay must not retire the path an unpublished launch generation still owns");
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "the durable retirement is retained, not discarded, while the launch owns the worktree");

    // The launch finishes without publishing a provider; only now may the journal converge.
    internals.finishLaunchGeneration("s_replay_launch_fence", 11);
    await waitForCondition(() => !existsSync(selected.worktree.path),
      "launch finalization did not release the deferred retirement");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failRetry of [false, true]) {
  test(failRetry
    ? "a selection during launch isolation preserves both worktrees when the new sandbox fails"
    : "a selection during launch isolation starts the provider only in the selected worktree",
  { skip: !haveGit() }, async () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-launch-selection-"));
    const dataDir = join(root, "data");
    const store = new SessionStore(join(dataDir, "sessions"));
    const sessionId = "s_launch_selection";
    const started: string[] = [];
    const factory = () => ({
      pid: 1, initialize: async () => {}, newSession: async (cwd: string) => { started.push(cwd); },
      prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
      resolvePermission: () => false, agentSessionId: () => null,
    });
    const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    try {
      const { repo } = initRepoWithOrigin(root);
      let captured = "";
      let selected = "";
      const internals = manager as unknown as {
        resolveLaunchIsolation: (meta: SessionMeta, cwd: string, ...rest: unknown[]) => unknown;
      };
      const resolveIsolation = internals.resolveLaunchIsolation.bind(manager);
      internals.resolveLaunchIsolation = async (meta, cwd, ...rest) => {
        if (!captured) {
          // The launch has finalized its worktree but has not published a provider yet.
          captured = cwd;
          writeFileSync(join(captured, "draft"), "first");
          selected = (await manager.requestWorktree(sessionId, {
            baseRef: "HEAD", branch: "fix/selected-during-launch",
          })).worktree.path;
          writeFileSync(join(selected, "draft"), "second");
        } else if (failRetry) {
          throw new Error("selected worktree isolation failed");
        }
        return resolveIsolation(meta, cwd, ...rest);
      };
      assert.equal(await manager.start({
        sessionId, workspaceId: "repo", workspacePath: repo, agentId: "claude",
        command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code",
        context: { kind: "native" },
      }), !failRetry);
      assert.notEqual(captured, selected);
      assert.deepEqual(started, failRetry ? [] : [selected], "no provider should start in the stale sandbox");
      assert.equal(store.readMeta(sessionId)?.worktreePath, selected);
      assert.equal(store.readMeta(sessionId)?.status, failRetry ? "failed" : "idle");
      assert.equal(readFileSync(join(captured, "draft"), "utf8"), "first");
      assert.equal(readFileSync(join(selected, "draft"), "utf8"), "second");
    } finally {
      manager.shutdownAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("replay never retires a launch's captured worktree after the selection moves on", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-replay-captured-path-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseIsolation = () => {};
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const factory = () => ({
      pid: 1, initialize: async () => {}, newSession: async () => {},
      prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
      resolvePermission: () => false, agentSessionId: () => "provider-session-id",
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    (manager as unknown as { discoverMergedWorktreePullRequest: () => Promise<null> })
      .discoverMergedWorktreePullRequest = async () => null;
    store.create({
      sessionId: "s_captured_path", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    // A is the path the launch will capture; it is clean, pushed, and therefore safely reapable.
    const captured = await manager.requestWorktree("s_captured_path", {
      baseRef: "HEAD", branch: "fix/captured-launch-target",
    });
    execFileSync("git", ["-C", captured.worktree.path, "push", "-u", "origin", captured.worktree.branch]);

    // Hold the launch after worktree finalization has released the session lane and before it
    // acquires the worktree lease — the exact window in which nothing else marks A as owned.
    const internals = manager as unknown as {
      resolveLaunchIsolation: (...args: unknown[]) => Promise<unknown>;
      launchGenerations: Map<string, number>;
    };
    const originalResolveIsolation = internals.resolveLaunchIsolation.bind(manager);
    let isolationReachedResolve!: () => void;
    const isolationReached = new Promise<void>((resolve) => { isolationReachedResolve = resolve; });
    const isolationGate = new Promise<void>((resolve) => { releaseIsolation = resolve; });
    internals.resolveLaunchIsolation = async (...args) => {
      isolationReachedResolve();
      await isolationGate;
      return originalResolveIsolation(...args);
    };
    const launch = manager.start({
      sessionId: "s_captured_path", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code" as const,
      context: { kind: "native" as const },
    });
    await isolationReached;

    // The selection advances to B while the launch is still preparing A, so the durable row no
    // longer names A at all.
    const advanced = await manager.requestWorktree("s_captured_path", {
      baseRef: "HEAD", branch: "fix/selection-advanced",
    });
    assert.equal(store.readMeta("s_captured_path")?.worktreePath, advanced.worktree.path,
      "the durable selection must have moved off the launch's captured path");
    assert.deepEqual(
      (await manager.discardWorktree("s_captured_path", captured.worktree.path)).retirement,
      { status: "deferred", reason: "provider_launching" },
      "an explicit discard of the captured path must defer too, never remove it under the launch");

    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(captured.worktree.path), true,
      "replay must not retire the path the in-flight launch captured before the selection moved");
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "the durable retirement is retained while the launch still owns its captured path");

    releaseIsolation();
    assert.equal(await launch, true);
    // The launch releases A only after abandoning its preparation. The live provider owns B.
    assert.equal(
      (manager as unknown as { active: Map<string, { cwd: string }> }).active.get("s_captured_path")?.cwd,
      advanced.worktree.path);
    await manager.reconcileWorktreePullRequests();
    await waitForCondition(() => !existsSync(captured.worktree.path),
      "the explicit discard never completed after launch released its captured path");
    assert.equal(existsSync(advanced.worktree.path), true);
    manager.stop("s_captured_path");
    assert.equal(
      (manager as unknown as { launchingWorktreePaths: Map<string, unknown> }).launchingWorktreePaths.size,
      0,
      "a finished launch generation leaves no captured-path claim behind");
  } finally {
    releaseIsolation();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a resuming launch claims its captured worktree just as a fresh start does", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-resume-captured-path-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseIsolation = () => {};
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const factory = () => ({
      pid: 1, initialize: async () => {}, newSession: async () => {}, loadSession: async () => {},
      prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
      resolvePermission: () => false, agentSessionId: () => "provider-session-id",
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    (manager as unknown as { discoverMergedWorktreePullRequest: () => Promise<null> })
      .discoverMergedWorktreePullRequest = async () => null;
    store.create({
      sessionId: "s_resume_captured", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: "provider-session-id", status: "idle",
      title: "cleanup", config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null,
      pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    });
    store.appendEvent("s_resume_captured", { kind: "agent_message", text: "prior" });
    store.flush("s_resume_captured");
    const captured = await manager.requestWorktree("s_resume_captured", {
      baseRef: "HEAD", branch: "fix/resume-captured-target",
    });
    execFileSync("git", ["-C", captured.worktree.path, "push", "-u", "origin", captured.worktree.branch]);
    store.patchMeta("s_resume_captured", { status: "idle", worktreePending: false });

    const internals = manager as unknown as {
      resolveLaunchIsolation: (...args: unknown[]) => Promise<unknown>;
    };
    const originalResolveIsolation = internals.resolveLaunchIsolation.bind(manager);
    let isolationReachedResolve!: () => void;
    const isolationReached = new Promise<void>((resolve) => { isolationReachedResolve = resolve; });
    const isolationGate = new Promise<void>((resolve) => { releaseIsolation = resolve; });
    internals.resolveLaunchIsolation = async (...args) => {
      isolationReachedResolve();
      await isolationGate;
      return originalResolveIsolation(...args);
    };

    // Resume, not a fresh start: this reaches launch() directly, never through startGeneration.
    manager.prompt("s_resume_captured", "continue");
    await isolationReached;

    const advanced = await manager.requestWorktree("s_resume_captured", {
      baseRef: "HEAD", branch: "fix/resume-selection-advanced",
    });
    assert.equal(store.readMeta("s_resume_captured")?.worktreePath, advanced.worktree.path);
    assert.deepEqual(
      (await manager.discardWorktree("s_resume_captured", captured.worktree.path)).retirement,
      { status: "deferred", reason: "provider_launching" },
      "a resuming launch must fence its captured path exactly as a fresh start does");
    await manager.reconcileWorktreePullRequests();
    assert.equal(existsSync(captured.worktree.path), true,
      "replay must not retire the path a resuming launch captured");

    releaseIsolation();
    await waitForCondition(
      () => (manager as unknown as { active: Map<string, unknown> }).active.has("s_resume_captured"),
      "the resumed provider never started");
  } finally {
    releaseIsolation();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup schedules each cleanup record once and a later periodic sweep retries pending records", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-cleanup-startup-once-"));
  const dataDir = join(root, "data");
  const store = new SessionStore(join(dataDir, "sessions"));
  store.create({
    sessionId: "s_cleanup_live", agentId: "claude", workspaceId: "repo", repoPath: root,
    worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
    context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
    config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
    seq: 0, createdAt: 1, updatedAt: 1,
  });
  const journal = new WorktreeCleanupJournal(dataDir);
  const records: WorktreeCleanupRecord[] = [
    { sessionId: "s_cleanup_live", removalMode: "safe" },
    { sessionId: "s_cleanup_gone", removalMode: "safe" },
    { sessionId: "s_cleanup_force", removalMode: "force", checkpointGenerationDisposable: true },
  ].map((record) => ({ ...record, repoPath: root, worktreePath: join(root, record.sessionId),
    context: { kind: "native" } } as WorktreeCleanupRecord));
  for (const record of records) journal.add(record);
  const manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const internals = manager as unknown as {
    reapWorktree: (record: WorktreeCleanupRecord) => Promise<void>;
  };
  // Leave the durable records pending and hold the startup attempts open so the old duplicate
  // sweep is observable even when both paths would otherwise finish successfully.
  internals.reapWorktree = async (record) => { calls.push(record.sessionId); await gate; };
  const reconcile = manager.reconcileWorktreePullRequests.bind(manager);
  let startupPass!: Promise<void>;
  manager.reconcileWorktreePullRequests = (options) => (startupPass = reconcile(options));
  try {
    manager.reconcileStore();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, records.map((record) => record.sessionId),
      "startup PR reconciliation must not schedule a second attempt, including for a deleted row");
    release();
    await startupPass;
    await manager.reconcileWorktreePullRequests();
    assert.deepEqual(calls, [...records, ...records.filter((record) => record.removalMode === "safe")]
      .map((record) => record.sessionId), "later sweeps still retry every pending safe record");
  } finally {
    release();
    await startupPass;
    manager.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deferred retirement survives a runner restart and converges on the periodic sweep", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-deferred-restart-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let restarted: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_deferred_restart", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const selected = await manager.requestWorktree("s_deferred_restart", {
      baseRef: "HEAD", branch: "fix/deferred-restart",
    });
    execFileSync("git", ["-C", selected.worktree.path, "push", "-u", "origin", selected.worktree.branch]);
    (manager as unknown as { launchGenerations: Map<string, number> })
      .launchGenerations.set("s_deferred_restart", 3);
    store.patchMeta("s_deferred_restart", {
      status: "starting",
      worktreePath: selected.worktree.path,
      worktreeBranch: selected.worktree.branch,
      worktreePending: true,
    });
    assert.deepEqual(
      (await manager.discardWorktree("s_deferred_restart", selected.worktree.path)).retirement,
      { status: "deferred", reason: "provider_launching" },
    );
    assert.equal(existsSync(selected.worktree.path), true);
    // The process ends without ever finishing that launch generation: nothing in this instance
    // will replay the journal again.
    manager.shutdownAll();
    manager = undefined;

    const restartedStore = new SessionStore(join(dataDir, "sessions"));
    restartedStore.patchMeta("s_deferred_restart", {
      status: "idle", worktreePath: null, worktreeBranch: undefined, worktreePending: false,
    });
    restarted = new SessionManager(() => {}, () => {}, restartedStore, "runner", undefined, undefined, dataDir);
    (restarted as unknown as { discoverMergedWorktreePullRequest: () => Promise<null> })
      .discoverMergedWorktreePullRequest = async () => null;
    assert.equal(new WorktreeCleanupJournal(dataDir).list().length, 1,
      "the durable retirement survives the restart");
    await restarted.reconcileWorktreePullRequests();
    await waitForCondition(() => !existsSync(selected.worktree.path),
      "the periodic sweep did not replay the surviving deferral");
    await waitForCondition(() => new WorktreeCleanupJournal(dataDir).list().length === 0,
      "the replayed retirement did not clear its journal record");
  } finally {
    manager?.shutdownAll();
    restarted?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a requested worktree safely rebinds the provider before its next queued turn", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-requested-cwd-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    let firstPromptStarted!: () => void;
    const firstPromptRunning = new Promise<void>((resolve) => { firstPromptStarted = resolve; });
    let finishFirstPrompt!: () => void;
    const firstPromptGate = new Promise<void>((resolve) => { finishFirstPrompt = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          if (text === "first") {
            firstPromptStarted();
            await firstPromptGate;
          }
          return "end_turn" as const;
        },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_requested_cwd", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    manager.prompt(spec.sessionId, "first");
    await firstPromptRunning;
    const requested = await manager.requestWorktree(spec.sessionId, { baseRef: "HEAD", branch: "fix/requested-cwd" });
    assert.equal(launchedCwds[0], repo, "the already-running process retains its original OS cwd");
    manager.prompt(spec.sessionId, "second");
    finishFirstPrompt();
    for (let attempt = 0; attempt < 500 && prompts.length < 2; attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(prompts, [
      { cwd: repo, text: "first" },
      { cwd: requested.worktree.path, text: "second" },
    ], "the current turn completes in place and the preserved FIFO resumes in the selected worktree");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    manager.stop(spec.sessionId);
    execFileSync("git", ["-C", requested.worktree.path, "switch", "-c", "fix/unattributed-drift"]);
    assert.equal(await manager.start(spec), false, "restart fails closed if the persisted branch identity drifted");
    assert.equal(store.readMeta(spec.sessionId)?.worktreePath, requested.worktree.path,
      "recovery retains the exact invalid selection for repair");
    assert.ok(store.readMeta(spec.sessionId)?.worktreeRecovery);
    assert.match(await manager.sessionWorktreeRootFailure(store.readMeta(spec.sessionId)!) ?? "",
      /instead of fix\/requested-cwd/u,
      "Files and shells still refuse the branch-mismatched root");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path], "branch drift never reaches a new provider process");
    execFileSync("git", ["-C", requested.worktree.path, "switch", requested.worktree.branch]);
    await manager.selectWorktree(spec.sessionId, requested.worktree.path);
    assert.equal(await manager.start(spec), true);
    assert.equal(launchedCwds[2], requested.worktree.path, "a later explicit launch also uses the selected worktree");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed retired drain cannot cancel the replacement worktree FIFO", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retired-drain-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseFirstPrompt!: () => void;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    const cancelledCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => { prompts.push({ cwd: launch.cwd, text }); return "end_turn" as const; },
        cancel: () => { cancelledCwds.push(launch.cwd); }, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_retired_drain", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const firstPromptStarted = new Promise<void>((resolve) => {
      const internals = manager as unknown as {
        runPrompt: (sessionId: string, prompt: unknown) => Promise<void>;
      };
      const originalRunPrompt = internals.runPrompt.bind(manager);
      let failFirstPrompt = true;
      internals.runPrompt = async (sessionId, prompt) => {
        if (failFirstPrompt) {
          failFirstPrompt = false;
          resolve();
          await new Promise<void>((release) => { releaseFirstPrompt = release; });
          throw new Error("unexpected retired drain failure");
        }
        await originalRunPrompt(sessionId, prompt);
      };
    });
    assert.equal(manager.prompt(spec.sessionId, "first"), true);
    await firstPromptStarted;
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/retired-drain-rebind",
    });
    assert.equal(manager.prompt(spec.sessionId, "second"), true);
    releaseFirstPrompt();
    await waitForCondition(() => prompts.some((prompt) => prompt.text === "second") &&
      store.readMeta(spec.sessionId)?.status === "idle",
    "the replacement provider did not retain and finish draining its FIFO");
    assert.deepEqual(prompts, [{ cwd: requested.worktree.path, text: "second" }]);
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.deepEqual(cancelledCwds, [], "the retired drain must not cancel the replacement provider");
    assert.equal(store.readMeta(spec.sessionId)?.status, "idle");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releaseFirstPrompt?.();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an idle worktree rebind settles back to idle without inventing a prompt", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-idle-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_idle_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/idle-rebind",
    });
    await waitForCondition(() => launchedCwds.length === 2, "idle rebind did not relaunch the provider");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.equal(store.readMeta(spec.sessionId)?.status, "idle");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a worktree rebind fails closed when the selected branch drifts before replacement launch", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-drifted-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseClose = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const sent: Array<{ type: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    let closeStartedResolve!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closeStartedResolve = resolve; });
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {},
        close: async () => { closeStartedResolve(); await closeGate; },
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager((message) => sent.push(message as never), () => {}, store,
      "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_drifted_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/drifted-rebind",
    });
    await closeStarted;
    execFileSync("git", ["-C", requested.worktree.path, "switch", "-c", "fix/drifted-after-selection"]);
    releaseClose();
    await waitForCondition(() => sent.some((message) => message.type === "session_event" &&
      message.payload?.kind === "error" && /branch changed/.test(message.payload.message ?? "")),
    "branch drift was not reported before replacement launch");
    assert.deepEqual(launchedCwds, [repo], "branch drift must not reach a replacement provider process");
    assert.equal(store.readMeta(spec.sessionId)?.status, "idle");
    execFileSync("git", ["-C", requested.worktree.path, "switch", requested.worktree.branch]);
    await manager.delete(spec.sessionId);
  } finally {
    releaseClose();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a governance hold defers worktree rebind and its queued prompt until rearm", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-governance-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releasePrompt = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    let promptStartedResolve!: () => void;
    const promptStarted = new Promise<void>((resolve) => { promptStartedResolve = resolve; });
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          if (text === "first") {
            promptStartedResolve();
            await promptGate;
          }
          return "end_turn" as const;
        },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_governance_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    manager.prompt(spec.sessionId, "first");
    await promptStarted;
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/governance-rebind",
    });
    manager.prompt(spec.sessionId, "held");
    const internals = manager as unknown as {
      active: Map<string, { governanceTripped?: "cost_budget" | "max_tool_calls" }>;
    };
    internals.active.get(spec.sessionId)!.governanceTripped = "max_tool_calls";
    releasePrompt();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo], "the governance boundary must defer provider replacement");
    assert.deepEqual(prompts, [{ cwd: repo, text: "first" }],
      "queued work must remain held before governance is re-armed");
    manager.rearmGovernance(spec.sessionId, { maxToolCalls: 2 });
    await waitForCondition(() => prompts.length === 2, "re-armed queue did not resume after worktree rebind");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.deepEqual(prompts[1], { cwd: requested.worktree.path, text: "held" });
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releasePrompt();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a queued prompt held behind a worktree rebind by unfinished background work is reported as a queue hold, not silence (#1651)", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-queue-hold-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const sent: RunnerToControlPlane[] = [];
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          return "end_turn" as const;
        },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager((message) => { sent.push(message); }, () => {}, store, "runner", undefined,
      factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_queue_hold", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    // A monitor started in an earlier turn never reached a terminal status.
    store.patchMeta(spec.sessionId, {
      backgroundWorkState: "running",
      pendingBackgroundTaskIds: ["monitor-1"],
      backgroundJobs: [{
        id: "monitor-1", parentTurnId: "turn-1", runnerId: "runner", workspaceId: "repo",
        context: { kind: "native" }, launchType: "monitor", registeredAt: 1_000,
      }],
    });
    // The session selected a new worktree during a turn: the provider rebind waits for the work.
    const requested = await manager.requestWorktree(spec.sessionId, { baseRef: "HEAD", branch: "fix/queue-hold" });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo], "the handoff waits for the background work");
    assert.equal(sent.some((message) => message.type === "session_status" && message.status === "queued"), false,
      "with nothing queued there is nothing held");

    // A prompt — a decision resume, say — arrives. It is accepted, cannot start, and says so.
    sent.length = 0;
    manager.prompt(spec.sessionId, "resume after approval");
    await waitForCondition(() => sent.some((message) => message.type === "session_status" && message.status === "queued"),
      "the held prompt did not move the session to queued");
    const status = sent.find((message) => message.type === "session_status" && message.status === "queued") as
      { detail?: string };
    assert.match(status.detail ?? "", /The queued message cannot start: the provider must first move to worktree/);
    assert.match(status.detail ?? "", /waits for 1 background job with no terminal status \(a monitor started at/);
    const holds = sent.filter((message) => message.type === "session_runtime_updated")
      .map((message) => (message as { snapshot: { queueHold?: unknown } }).snapshot.queueHold);
    const hold = holds.find(Boolean) as {
      kind: string; holdId: string; since: number; target: string; queuedPrompts: number;
      unfinishedBackgroundJobs: number; oldestUnfinishedJob?: { launchType: string; startedAt: number };
    } | undefined;
    assert.ok(hold, "the snapshot carries the hold");
    assert.equal(hold.kind, "worktree_rebind");
    assert.equal(hold.target, requested.worktree.path);
    assert.equal(hold.queuedPrompts, 1);
    assert.equal(hold.unfinishedBackgroundJobs, 1);
    assert.deepEqual(hold.oldestUnfinishedJob, { launchType: "monitor", startedAt: 1_000 });
    assert.equal(hold.holdId, `worktree-rebind:${hold.since}`);
    assert.equal(store.readMeta(spec.sessionId)?.status, "queued");
    assert.deepEqual(prompts, [], "nothing ran");

    // Reporting the same incident again publishes nothing new.
    const publishedBefore = sent.length;
    manager.reportQueues();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.equal(sent.slice(publishedBefore).some((message) => message.type === "session_status"), false,
      "an unchanged hold is not re-announced");

    // The monitor ends: the hold is cleared explicitly, the handoff proceeds, and the prompt runs
    // in the selected worktree.
    sent.length = 0;
    const internals = manager as unknown as {
      onDriverBackgroundWork(sessionId: string, update: unknown): void;
    };
    internals.onDriverBackgroundWork(spec.sessionId, {
      state: null, pendingTaskIds: [],
      terminalJobs: [{
        id: "monitor-1", launchType: "monitor", startedAt: 1_000, status: "killed", terminalAt: 2_000,
        continuationRequired: false,
      }],
    });
    await waitForCondition(() => prompts.length === 1, "the held prompt did not run once the background work ended");
    assert.deepEqual(prompts, [{ cwd: requested.worktree.path, text: "resume after approval" }]);
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    const cleared = sent.filter((message) => message.type === "session_runtime_updated")
      .map((message) => (message as { snapshot: { queueHold?: unknown } }).snapshot.queueHold);
    assert.ok(cleared.includes(null), "the hold is cleared with an explicit null");
    assert.equal(cleared.slice(cleared.indexOf(null)).some(Boolean), false, "no hold is reported after it cleared");
    assert.ok(sent.some((message) => message.type === "session_status" && message.status === "running"),
      "the runner, not admission, reports the turn once it starts");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a control-plane hold survives rebind and its release resumes an empty deferred rebind", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-control-plane-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releasePrompt = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    let promptStartedResolve!: () => void;
    const promptStarted = new Promise<void>((resolve) => { promptStartedResolve = resolve; });
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          if (text === "first") {
            promptStartedResolve();
            await promptGate;
          }
          return "end_turn" as const;
        },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_control_plane_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    manager.prompt(spec.sessionId, "first");
    await promptStarted;
    const firstRequested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/control-plane-held-rebind",
    });
    manager.prompt(spec.sessionId, "held");
    manager.rearmGovernance(spec.sessionId, {}, "control_plane");
    releasePrompt();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo], "the control-plane card must defer provider replacement");
    assert.deepEqual(prompts, [{ cwd: repo, text: "first" }],
      "queued work must remain parked behind the control-plane card");

    manager.rearmGovernance(spec.sessionId, {});
    await waitForCondition(() => prompts.length === 2, "card release did not resume the held FIFO after rebind");
    assert.deepEqual(launchedCwds, [repo, firstRequested.worktree.path]);
    assert.deepEqual(prompts[1], { cwd: firstRequested.worktree.path, text: "held" });
    await waitForCondition(() => store.readMeta(spec.sessionId)?.status === "idle", "held prompt did not settle");

    manager.rearmGovernance(spec.sessionId, {}, "control_plane");
    const emptyRequested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/control-plane-empty-rebind",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.equal(launchedCwds.length, 2, "an empty held queue must still defer provider replacement");
    manager.rearmGovernance(spec.sessionId, {});
    await waitForCondition(() => launchedCwds.length === 3, "card release did not resume the empty rebind");
    assert.equal(launchedCwds[2], emptyRequested.worktree.path);
    assert.equal(prompts.length, 2, "an empty rebind must not invent a prompt");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releasePrompt();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an interrupt hold defers worktree rebind until settlement then resumes the queue automatically", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-interrupt-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releasePrompt = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    let interrupted = false;
    let promptStartedResolve!: () => void;
    const promptStarted = new Promise<void>((resolve) => { promptStartedResolve = resolve; });
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          if (text === "first") {
            promptStartedResolve();
            await promptGate;
            return interrupted ? "cancelled" as const : "end_turn" as const;
          }
          return "end_turn" as const;
        },
        cancel: () => { interrupted = true; }, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_interrupt_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    manager.prompt(spec.sessionId, "first");
    await promptStarted;
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/interrupt-rebind",
    });
    manager.prompt(spec.sessionId, "held");
    assert.equal(manager.interruptTurn(spec.sessionId), "applied");
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo], "the interrupt hold must defer provider replacement before settlement");
    assert.deepEqual(prompts, [{ cwd: repo, text: "first" }],
      "the preserved FIFO must not run before cancellation settles");
    releasePrompt();
    await waitForCondition(() => prompts.length === 2, "settlement did not drain the preserved FIFO");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.deepEqual(prompts[1], { cwd: requested.worktree.path, text: "held" });
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releasePrompt();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an authentication hold defers worktree rebind and preserves its FIFO until an explicit prompt", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-auth-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releasePrompt = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    let promptStartedResolve!: () => void;
    const promptStarted = new Promise<void>((resolve) => { promptStartedResolve = resolve; });
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          if (text === "first") {
            promptStartedResolve();
            await promptGate;
          }
          return "end_turn" as const;
        },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_auth_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    manager.prompt(spec.sessionId, "first");
    await promptStarted;
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/auth-rebind",
    });
    manager.prompt(spec.sessionId, "held");
    const internals = manager as unknown as {
      active: Map<string, { authenticationBlocked?: boolean }>;
    };
    internals.active.get(spec.sessionId)!.authenticationBlocked = true;
    releasePrompt();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo], "authentication containment must defer provider replacement");
    assert.deepEqual(prompts, [{ cwd: repo, text: "first" }], "held work must remain intact");
    manager.prompt(spec.sessionId, "resume");
    await waitForCondition(() => prompts.length === 3, "explicit auth revalidation did not resume the FIFO");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.deepEqual(prompts.slice(1), [
      { cwd: requested.worktree.path, text: "held" },
      { cwd: requested.worktree.path, text: "resume" },
    ]);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releasePrompt();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [startInWorktree, switchDuringContinuation] of [
  [false, false], [true, false], [true, true],
] as const) test(
  `pending Claude background work defers rebind from ${startInWorktree ? "a worktree" : "the repository"}${switchDuringContinuation ? " during continuation proof" : ""} until its automatic continuation is recorded`,
  { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-background-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseFirst = () => {};
  let releaseProof = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    const callbacksByLaunch: Array<{
      onBackgroundWork?: (update: {
        state: "running" | "orphaned" | null;
        pendingTaskIds: string[];
        jobs?: Array<{ id: string; launchType: "agent"; startedAt: number }>;
        terminalJobs?: Array<{
          id: string;
          launchType: "agent";
          startedAt: number;
          status: "completed";
          terminalAt: number;
          continuationRequired: boolean;
        }>;
      }) => void;
      onPromptAccepted?: () => void;
      onEvent: (event: { kind: "agent_message"; text: string }) => void;
    }> = [];
    let firstStartedResolve!: () => void;
    const firstStarted = new Promise<void>((resolve) => { firstStartedResolve = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const factory = (
      _driver: unknown,
      launch: { cwd: string },
      callbacks: (typeof callbacksByLaunch)[number],
    ) => {
      launchedCwds.push(launch.cwd);
      callbacksByLaunch.push(callbacks);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          if (text === "first") {
            callbacks.onBackgroundWork?.({
              state: "running",
              pendingTaskIds: ["task-1"],
              jobs: [{ id: "task-1", launchType: "agent", startedAt: 1 }],
            });
            firstStartedResolve();
            await firstGate;
          } else if (/Managed background jobs reached their terminal barrier/.test(text)) {
            callbacks.onPromptAccepted?.();
            callbacks.onEvent({ kind: "agent_message", text: "Background task completed." });
          }
          return "end_turn" as const;
        },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_background_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: startInWorktree, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const originalCwd = store.readMeta(spec.sessionId)?.worktreePath ?? repo;
    manager.prompt(spec.sessionId, "first");
    await firstStarted;
    let requested: Awaited<ReturnType<SessionManager["requestWorktree"]>>;
    if (!switchDuringContinuation) {
      requested = await manager.requestWorktree(spec.sessionId, {
        baseRef: "HEAD", branch: "fix/background-rebind",
      });
      manager.prompt(spec.sessionId, "second");
    }
    releaseFirst();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [originalCwd], "the task-owning provider must stay alive after its turn ends");
    assert.equal(store.readMeta(spec.sessionId)?.backgroundWorkState, "running");

    const completeBackgroundWork = () => callbacksByLaunch[0]!.onBackgroundWork?.({
      state: null,
      pendingTaskIds: [],
      terminalJobs: [{
        id: "task-1",
        launchType: "agent",
        startedAt: 1,
        status: "completed",
        terminalAt: 2,
        continuationRequired: true,
      }],
    });
    if (switchDuringContinuation) {
      let proofStarted!: () => void;
      const started = new Promise<void>((resolve) => { proofStarted = resolve; });
      const gate = new Promise<void>((resolve) => { releaseProof = resolve; });
      const internals = manager as unknown as {
        persistedWorktreeFailure: SessionManager["persistedWorktreeFailure"];
      };
      const realProof = internals.persistedWorktreeFailure.bind(manager);
      let held = false;
      internals.persistedWorktreeFailure = async (meta, path, branch) => {
        if (!held) {
          held = true;
          proofStarted();
          await gate;
        }
        return realProof(meta, path, branch);
      };
      completeBackgroundWork();
      await started;
      requested = await manager.requestWorktree(spec.sessionId, {
        baseRef: "HEAD", branch: "fix/background-rebind",
      });
      manager.prompt(spec.sessionId, "second");
      releaseProof();
    } else {
      completeBackgroundWork();
    }
    const handoffAttempts = switchDuringContinuation ? 500 : 3_000;
    await waitForCondition(() => prompts.length === 3, "the background continuation and held prompt were not submitted", handoffAttempts);
    await waitForCondition(() => launchedCwds.length === 2, "rebind did not resume after background delivery", handoffAttempts);
    assert.equal(prompts.length, 3);
    assert.equal(prompts[1]!.cwd, originalCwd, "the task notification is consumed by its owning provider");
    assert.match(prompts[1]!.text, /Managed background jobs reached their terminal barrier/);
    assert.deepEqual(prompts[2], { cwd: requested.worktree.path, text: "second" },
      "ordinary queued work remains FIFO-held until the rebind finishes");
    assert.equal(store.readEvents(spec.sessionId).some((event) =>
      event.payload.kind === "agent_message" && event.payload.text === "Background task completed."), true);
    assert.deepEqual(launchedCwds, [originalCwd, requested.worktree.path]);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releaseFirst();
    releaseProof();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("repair wakes a delayed managed continuation and then releases the worktree rebind", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-repaired-background-worktree-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    const factory = (_driver: unknown, launch: { cwd: string }, callbacks: {
      onPromptAccepted?: () => void;
      onEvent: (event: { kind: "agent_message"; text: string }) => void;
    }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => {
          prompts.push({ cwd: launch.cwd, text });
          callbacks.onPromptAccepted?.();
          callbacks.onEvent({ kind: "agent_message", text: "Continuation recorded." });
          return "end_turn" as const;
        },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, root, 1);
    const sessionId = "s_repaired_background";
    assert.equal(await manager.start({
      sessionId, workspaceId: "repo", workspacePath: repo, agentId: "claude", command: "claude",
      args: [], env: {}, useWorktree: true, driver: "claude-code", context: { kind: "native" },
    }), true);
    const original = store.readMeta(sessionId)!;
    store.patchMeta(sessionId, {
      status: "input_required",
      worktreeRecovery: {
        recoveryId: "missing-selection", detectedAt: Date.now(), selectedPath: original.worktreePath!,
        expectedBranch: original.worktreeBranch!, detail: "selected worktree unavailable",
      },
      backgroundWorkState: "continuation_pending",
      backgroundJobs: [{
        id: "task-1", parentTurnId: "turn-1", runnerId: "runner", workspaceId: "repo",
        context: { kind: "native" }, launchType: "agent", registeredAt: 1,
        terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
        continuationQueuedAt: 3, continuationId: "bgcont-repair",
      }],
    });
    const internals = manager as unknown as {
      scheduleBackgroundContinuation(sessionId: string, delay: number): void;
      runBackgroundContinuation(sessionId: string): Promise<void>;
      backgroundContinuationTimers: Map<string, NodeJS.Timeout>;
    };
    internals.scheduleBackgroundContinuation(sessionId, 30_000);
    assert.equal(internals.backgroundContinuationTimers.has(sessionId), true);
    const replacement = await manager.requestWorktree(sessionId, {
      baseRef: "HEAD", branch: "fix/repaired-background",
    });
    await waitForCondition(() => prompts.length === 1 && launchedCwds.length === 2,
      "repair did not resume the continuation and rebind before the delayed retry", 300);
    assert.match(prompts[0]!.text, /Managed background jobs reached their terminal barrier/);
    assert.equal(prompts[0]!.cwd, original.worktreePath,
      "the task-owning provider records the continuation before its worktree rebind");
    assert.deepEqual(launchedCwds, [original.worktreePath, replacement.worktree.path]);
    await manager.selectWorktree(sessionId, replacement.worktree.path);
    await internals.runBackgroundContinuation(sessionId);
    assert.equal(prompts.length, 1, "repeated repair cannot replay an accepted continuation");

    // Repair can also land while a retry is already awaiting provider launch. Its first
    // zero-delay timer will observe that launch in progress; completion must re-arm it now.
    store.patchMeta(sessionId, {
      status: "input_required",
      worktreeRecovery: {
        recoveryId: "in-flight-repair", detectedAt: Date.now(), selectedPath: replacement.worktree.path,
        expectedBranch: replacement.worktree.branch, detail: "selected worktree unavailable",
      },
      backgroundWorkState: "continuation_pending",
      backgroundJobs: [{
        id: "task-2", parentTurnId: "turn-2", runnerId: "runner", workspaceId: "repo",
        context: { kind: "native" }, launchType: "agent", registeredAt: 4,
        terminalStatus: "completed", terminalObservedAt: 5, continuationRequired: true,
        continuationQueuedAt: 6, continuationId: "bgcont-in-flight",
      }],
    });
    const racing = manager as unknown as {
      active: Map<string, unknown>;
      resumeAndPrompt: (...args: unknown[]) => Promise<void>;
      runBackgroundContinuation(sessionId: string): Promise<void>;
    };
    racing.active.delete(sessionId);
    let releaseLaunch!: () => void;
    const launchGate = new Promise<void>((resolve) => { releaseLaunch = resolve; });
    let launchStarted!: () => void;
    const started = new Promise<void>((resolve) => { launchStarted = resolve; });
    let attempts = 0;
    racing.resumeAndPrompt = async () => {
      attempts += 1;
      if (attempts === 1) {
        launchStarted();
        await launchGate;
      }
    };
    const inFlight = racing.runBackgroundContinuation(sessionId);
    await started;
    await manager.requestWorktree(sessionId, { baseRef: "HEAD", branch: "fix/repaired-in-flight" });
    await waitForCondition(() => !internals.backgroundContinuationTimers.has(sessionId),
      "the immediate wakeup did not race the in-flight launch");
    releaseLaunch();
    await inFlight;
    await waitForCondition(() => attempts === 2,
      "repair wakeup was lost while an earlier continuation launch was in flight", 300);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("worktree repair wakes a delayed unsubmitted orphan recovery", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-repaired-orphan-worktree-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, _launch: unknown) => ({
        pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      })) as never, root, 1);
    const sessionId = "s_repaired_orphan";
    assert.equal(await manager.start({
      sessionId, workspaceId: "repo", workspacePath: repo, agentId: "claude", command: "claude",
      args: [], env: {}, useWorktree: true, driver: "claude-code", context: { kind: "native" },
    }), true);
    const original = store.readMeta(sessionId)!;
    store.patchMeta(sessionId, {
      status: "input_required",
      worktreeRecovery: {
        recoveryId: "orphan-repair", detectedAt: Date.now(), selectedPath: original.worktreePath!,
        expectedBranch: original.worktreeBranch!, detail: "selected worktree unavailable",
      },
      backgroundWorkState: "orphaned",
      pendingBackgroundTaskIds: ["task-1"],
      orphanedWork: { pendingTaskIds: ["task-1"], markedAt: Date.now(), reason: "process_exit" },
    });
    const internals = manager as unknown as {
      scheduleOrphanRecovery(sessionId: string, delay: number): void;
      runOrphanRecovery(sessionId: string): Promise<void>;
      orphanRecoveryTimers: Map<string, NodeJS.Timeout>;
    };
    let attempts = 0;
    internals.runOrphanRecovery = async () => { attempts += 1; };
    internals.scheduleOrphanRecovery(sessionId, 30_000);
    await manager.requestWorktree(sessionId, { baseRef: "HEAD", branch: "fix/repaired-orphan" });
    await waitForCondition(() => attempts === 1, "repair did not wake the delayed orphan recovery", 300);
    assert.equal(store.readMeta(sessionId)?.worktreeRecovery, undefined);
    assert.equal(internals.orphanRecoveryTimers.has(sessionId), false);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a spent one-shot orphan recovery does not hold a worktree rebind forever", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-spent-orphan-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_spent_orphan_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    store.patchMeta(spec.sessionId, {
      backgroundWorkState: "orphaned",
      pendingBackgroundTaskIds: ["task-1"],
      orphanedWork: {
        pendingTaskIds: ["task-1"],
        markedAt: 1,
        reason: "process_exit",
        recoveryAttemptedAt: 2,
      },
    });
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/spent-orphan-rebind",
    });
    await waitForCondition(() => launchedCwds.length === 2, "terminal orphan metadata held the rebind");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.equal(store.readMeta(spec.sessionId)?.orphanedWork?.recoveryAttemptedAt, 2,
      "the retained diagnostic still proves that billing-safe recovery was spent");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("history-integrity containment prevents an implicit worktree rebind", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-history-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_history_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const internals = manager as unknown as {
      active: Map<string, { historyIntegrityFailure?: string; pendingWorktreeRebind?: string }>;
    };
    internals.active.get(spec.sessionId)!.historyIntegrityFailure = "contained history failure";
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/history-rebind",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo], "history containment must not relaunch the provider");
    assert.equal(internals.active.get(spec.sessionId)?.pendingWorktreeRebind, requested.worktree.path,
      "the selection remains pending for an explicit recovery path");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a never-prompted live session moves worktrees by launching a fresh conversation", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-fresh-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => null,
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_fresh_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/fresh-rebind",
    });
    await waitForCondition(() => launchedCwds.length === 2, "fresh provider was not moved into the requested worktree");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.equal(store.readMeta(spec.sessionId)?.agentSessionId, null);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a root session with history but no provider id cannot rebind as a fresh conversation", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-unresumable-root-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => null,
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_unresumable_root", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    assert.equal(manager.prompt(spec.sessionId, "first"), true);
    await waitForCondition(() => store.readMeta(spec.sessionId)?.status === "idle",
      "the root-cwd prompt did not settle");
    assert.ok((store.readMeta(spec.sessionId)?.seq ?? 0) > 0);
    assert.equal(store.readMeta(spec.sessionId)?.turnCount, 0,
      "root-cwd history intentionally has no worktree checkpoint count");

    await assert.rejects(manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/unresumable-root",
    }), /has not established a resumable conversation/);
    assert.deepEqual(launchedCwds, [repo], "history without a provider id must not relaunch fresh");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unexpected replacement launch throw settles rebind and retires its client", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-throwing-launch-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const sent: Array<{ type: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    const disposedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => { prompts.push({ cwd: launch.cwd, text }); return "end_turn" as const; },
        cancel: () => {}, dispose: () => { disposedCwds.push(launch.cwd); }, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager((message) => sent.push(message as never), () => {}, store,
      "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_throwing_launch", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const internals = manager as unknown as {
      active: Map<string, unknown>;
      worktreeRebindings: Map<string, unknown>;
      launch(meta: unknown, resumeId: string | undefined, generation: number): Promise<boolean>;
    };
    const originalLaunch = internals.launch.bind(manager);
    let throwAfterReplacement = true;
    internals.launch = async (meta, resumeId, generation) => {
      const launched = await originalLaunch(meta, resumeId, generation);
      if (launched && throwAfterReplacement) {
        throwAfterReplacement = false;
        throw new Error("unexpected launch completion failure");
      }
      return launched;
    };
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/throwing-launch-rebind",
    });
    await waitForCondition(() => sent.some((message) => message.type === "session_event" &&
      message.payload?.kind === "error" && /could not resume/.test(message.payload.message ?? "")) &&
      !internals.worktreeRebindings.has(spec.sessionId),
    "the throwing replacement launch left rebind unsettled");
    assert.equal(internals.active.has(spec.sessionId), false,
      "the partially published replacement must be retired");
    assert.equal(disposedCwds.includes(requested.worktree.path), true);
    assert.equal(manager.prompt(spec.sessionId, "retry"), true);
    await waitForCondition(() => prompts.length === 1, "a later prompt did not resume after launch containment");
    assert.deepEqual(prompts, [{ cwd: requested.worktree.path, text: "retry" }]);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider sign-out defers worktree rebind until credential mutation settles", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-logout-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseLogout = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    let closeCalls = 0;
    let logoutStartedResolve!: () => void;
    const logoutStarted = new Promise<void>((resolve) => { logoutStartedResolve = resolve; });
    const logoutGate = new Promise<void>((resolve) => { releaseLogout = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      const launchNumber = launchedCwds.push(launch.cwd);
      return {
        pid: launchNumber, initialize: async () => {}, newSession: async () => {},
        close: async () => { closeCalls += 1; },
        logout: async () => {
          if (launchNumber === 1) {
            logoutStartedResolve();
            await logoutGate;
          }
        },
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_logout_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const logout = manager.logoutAgent(spec.sessionId);
    await logoutStarted;
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/logout-rebind",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo], "sign-out must retain exclusive use of the live provider");
    assert.equal(closeCalls, 0, "the provider must not be retired while sign-out is pending");
    releaseLogout();
    assert.deepEqual(await logout, { ok: true });
    await waitForCondition(() => launchedCwds.length === 2, "deferred rebind did not resume after sign-out");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releaseLogout();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("stop fences and cancels a worktree rebind while its old provider is closing", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stop-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseClose = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    let closeStartedResolve!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closeStartedResolve = resolve; });
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        close: async () => { closeStartedResolve(); await closeGate; },
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_stop_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/stop-rebind",
    });
    await closeStarted;
    const internals = manager as unknown as {
      liveWorktreeUsesPath: (sessionId: string, path: string) => boolean;
      worktreeRebindings: Map<string, unknown>;
    };
    assert.equal(internals.liveWorktreeUsesPath(spec.sessionId, requested.worktree.path), true,
      "cleanup must treat the selected target as live during the provider handoff");
    const replacement = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/stop-rebind-replacement",
    });
    assert.equal(internals.liveWorktreeUsesPath(spec.sessionId, replacement.worktree.path), true,
      "cleanup must also fence a replacement selection made during the provider handoff");
    assert.equal(manager.fenceRewind(spec.sessionId), false,
      "rewind must not enter while the selected-worktree provider handoff is in progress");
    manager.stop(spec.sessionId);
    assert.equal(manager.prompt(spec.sessionId, "raced prompt"), false,
      "a prompt cannot bypass the invalidated rebind generation while its provider is retiring");
    assert.deepEqual(launchedCwds, [repo]);
    releaseClose();
    await waitForCondition(() => !internals.worktreeRebindings.has(spec.sessionId), "stopped rebind did not settle");
    assert.deepEqual(launchedCwds, [repo], "stop must prevent the retiring generation from resurrecting a provider");
    assert.equal(store.readMeta(spec.sessionId)?.status, "stopped");
    await manager.delete(spec.sessionId);
  } finally {
    releaseClose();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a selection made during replacement launch is fenced and receives a follow-up rebind", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-overlap-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseClose = () => {};
  let releaseLaunch = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    let closeStartedResolve!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closeStartedResolve = resolve; });
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    let launchStartedResolve!: () => void;
    const launchStarted = new Promise<void>((resolve) => { launchStartedResolve = resolve; });
    const launchGate = new Promise<void>((resolve) => { releaseLaunch = resolve; });
    let launches = 0;
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      const launchNumber = ++launches;
      launchedCwds.push(launch.cwd);
      return {
        pid: launchNumber,
        initialize: async () => {
          if (launchNumber === 2) {
            launchStartedResolve();
            await launchGate;
          }
        },
        newSession: async () => {},
        close: async () => {
          if (launchNumber === 1) {
            closeStartedResolve();
            await closeGate;
          }
        },
        prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
        resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_overlap_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    await manager.requestWorktree(spec.sessionId, { baseRef: "HEAD", branch: "fix/overlap-first" });
    await closeStarted;
    const launching = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/overlap-launching",
    });
    releaseClose();
    await launchStarted;
    const latest = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/overlap-latest",
    });
    assert.deepEqual(
      (await manager.discardWorktree(spec.sessionId, launching.worktree.path)).retirement,
      { status: "deferred", reason: "provider_active" },
      "cleanup must durably fence the target already captured by an in-flight launch",
    );
    const internals = manager as unknown as {
      active: Map<string, {
        governanceTripped?: "cost_budget" | "max_tool_calls";
        pendingWorktreeRebind?: string;
      }>;
      liveWorktreeUsesPath: (sessionId: string, path: string) => boolean;
    };
    releaseLaunch();
    for (let attempt = 0; attempt < 500 &&
        internals.active.get(spec.sessionId)?.pendingWorktreeRebind !== latest.worktree.path; attempt++) {
      await Promise.resolve();
    }
    const rebound = internals.active.get(spec.sessionId);
    assert.equal(rebound?.pendingWorktreeRebind, latest.worktree.path);
    rebound!.governanceTripped = "max_tool_calls";
    store.patchMeta(spec.sessionId, { status: "idle", worktreePending: false });
    assert.equal(internals.liveWorktreeUsesPath(spec.sessionId, latest.worktree.path), true,
      "the pending target itself must remain fenced after launch status settles");
    assert.deepEqual(
      (await manager.discardWorktree(spec.sessionId, latest.worktree.path)).retirement,
      { status: "deferred", reason: "provider_active" },
      "cleanup must durably fence the newest target while its follow-up rebind is deferred",
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(launchedCwds, [repo, launching.worktree.path],
      "the governance boundary must defer the follow-up handoff");
    manager.rearmGovernance(spec.sessionId, { maxToolCalls: 2 });
    await waitForCondition(() => launchedCwds.length === 3, "latest selection did not trigger a follow-up rebind");
    assert.deepEqual(launchedCwds, [repo, launching.worktree.path, latest.worktree.path]);
    assert.equal(store.readMeta(spec.sessionId)?.worktreePath, latest.worktree.path);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releaseClose();
    releaseLaunch();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a queued prompt follows a newer selection made during rebind launch preparation", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-prelaunch-selection-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releasePreparation = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {}, close: async () => {},
        prompt: async (text: string) => { prompts.push({ cwd: launch.cwd, text }); return "end_turn" as const; },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_prelaunch_selection", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    let preparationStartedResolve!: () => void;
    const preparationStarted = new Promise<void>((resolve) => { preparationStartedResolve = resolve; });
    const preparationGate = new Promise<void>((resolve) => { releasePreparation = resolve; });
    let preparationCalls = 0;
    (manager as unknown as {
      prepareLaunch?: () => Promise<void>;
    }).prepareLaunch = async () => {
      if (++preparationCalls === 1) {
        preparationStartedResolve();
        await preparationGate;
      }
    };

    const launching = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/prelaunch-selection-first",
    });
    await preparationStarted;
    assert.equal(manager.prompt(spec.sessionId, "queued for newest worktree"), true);
    const latest = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/prelaunch-selection-latest",
    });
    releasePreparation();

    await waitForCondition(() => prompts.length === 1 && store.readMeta(spec.sessionId)?.status === "idle",
      "queued prompt remained stalled after follow-up rebind");
    assert.deepEqual(launchedCwds, [repo, launching.worktree.path, latest.worktree.path]);
    assert.deepEqual(prompts, [{ cwd: latest.worktree.path, text: "queued for newest worktree" }]);
    assert.equal(store.readMeta(spec.sessionId)?.status, "idle");
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releasePreparation();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a sibling runner lock prevents rebind from retiring the live provider", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-locked-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const siblingStore = new SessionStore(join(dataDir, "sessions"));
    const sent: Array<{ type: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    let closeCalls = 0;
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: launchedCwds.length, initialize: async () => {}, newSession: async () => {},
        close: async () => { closeCalls += 1; },
        prompt: async (text: string) => { prompts.push({ cwd: launch.cwd, text }); return "end_turn" as const; },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager((message) => sent.push(message as never), () => {}, store,
      "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_locked_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    assert.equal(siblingStore.acquireLock(spec.sessionId, "sibling-runner"), true);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/locked-rebind",
    });
    await waitForCondition(() => sent.some((message) =>
      message.type === "session_event" && message.payload?.kind === "error" &&
      /another dashboard/.test(message.payload.message ?? "")), "rebind did not report sibling lock ownership");
    assert.equal(closeCalls, 0, "lock refusal must happen before retiring the live provider");
    assert.deepEqual(launchedCwds, [repo]);

    siblingStore.releaseLock(spec.sessionId, "sibling-runner");
    assert.equal(manager.prompt(spec.sessionId, "retry after lock release"), true);
    await waitForCondition(() => prompts.length === 1, "released sibling lock did not allow deferred rebind");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    assert.deepEqual(prompts, [{ cwd: requested.worktree.path, text: "retry after lock release" }]);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a throwing provider dispose fences rebind admission until the exact client exits", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-dispose-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const sent: Array<{ type: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    const prompts: string[] = [];
    let closeStartedResolve!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closeStartedResolve = resolve; });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    let disposeAttemptedResolve!: () => void;
    const disposeAttempted = new Promise<void>((resolve) => { disposeAttemptedResolve = resolve; });
    let reportFirstExit!: (code: number | null) => void;
    let firstClient: unknown;
    let launches = 0;
    const factory = (
      _driver: unknown,
      launch: { cwd: string },
      callbacks: { onExit(code: number | null): void },
    ) => {
      const launchNumber = ++launches;
      launchedCwds.push(launch.cwd);
      const client = {
        pid: launchNumber, initialize: async () => {}, newSession: async () => {},
        close: async () => {
          if (launchNumber === 1) {
            closeStartedResolve();
            await closeGate;
          }
        },
        prompt: async (text: string) => { prompts.push(text); return "end_turn" as const; },
        cancel: () => {},
        dispose: () => {
          if (launchNumber === 1) {
            disposeAttemptedResolve();
            throw new Error("dispose failed");
          }
        },
        setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
      if (launchNumber === 1) {
        reportFirstExit = callbacks.onExit;
        firstClient = client;
      }
      return client;
    };
    manager = new SessionManager((message) => sent.push(message as never), () => {}, store,
      "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_dispose_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/dispose-rebind",
    });
    const internals = manager as unknown as {
      admitted: Set<string>;
      launchGenerations: Map<string, number>;
      preLaunchAdmissionGenerations: Map<string, number>;
      worktreeRebindings: Map<string, unknown>;
      closing: Map<string, { client: unknown }>;
    };
    await closeStarted;
    manager.stop(spec.sessionId);
    releaseClose();
    await disposeAttempted;
    await waitForCondition(() => !internals.worktreeRebindings.has(spec.sessionId),
      "failed provider disposal did not settle the rebind");
    assert.equal(sent.some((message) => message.type === "session_event" &&
      message.payload?.kind === "error" && /could not switch/.test(message.payload.message ?? "")), true,
    "provider disposal failure must be visible to the session");
    assert.equal(internals.launchGenerations.has(spec.sessionId), false);
    assert.equal(internals.preLaunchAdmissionGenerations.has(spec.sessionId), false);
    assert.equal(internals.closing.get(spec.sessionId)?.client, firstClient);
    assert.equal(internals.admitted.has(spec.sessionId), true,
      "a failed disposal must retain admission until exact exit proof");
    assert.equal(store.readMeta(spec.sessionId)?.status, "stopped",
      "rebind cleanup must not overwrite a concurrent stop with idle");
    assert.equal(manager.prompt(spec.sessionId, "before exit proof"), false,
      "a replacement must remain fenced while the retired provider may still be alive");
    reportFirstExit(1);
    assert.equal(internals.closing.has(spec.sessionId), false);
    assert.equal(internals.admitted.has(spec.sessionId), false);
    assert.equal(manager.prompt(spec.sessionId, "after failure"), true);
    await waitForCondition(() => prompts.length === 1, "a later prompt remained stranded after disposal failure");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path]);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("delete does not wait forever for a disposed replacement whose initialization never settles", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-hung-launch-delete-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    let launchNumber = 0;
    let replacementInitializeResolve!: () => void;
    const replacementInitializeStarted = new Promise<void>((resolve) => {
      replacementInitializeResolve = resolve;
    });
    const never = new Promise<void>(() => {});
    let replacementDisposed = false;
    const factory = () => {
      const currentLaunch = ++launchNumber;
      return {
        pid: currentLaunch,
        initialize: async () => {
          if (currentLaunch === 2) {
            replacementInitializeResolve();
            await never;
          }
        },
        newSession: async () => {}, close: async () => {}, prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => { if (currentLaunch === 2) replacementDisposed = true; },
        setConfig: () => {}, resolvePermission: () => false, agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_hung_rebind_delete", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/hung-rebind-delete",
    });
    await replacementInitializeStarted;
    // Stop at the first destructive cleanup after deletion crosses the rebind barrier. Timing the
    // whole delete also measures Git/filesystem cleanup and becomes a scheduler-load assertion.
    let cleanupStarted = false;
    let releaseCleanup = () => {};
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const internals = manager as unknown as {
      worktreeRebindings: Map<string, unknown>;
      reapWorktree: (
        cleanup: WorktreeCleanupRecord,
        reconcile: boolean,
        meta?: SessionMeta,
      ) => Promise<void>;
    };
    const reapWorktree = internals.reapWorktree.bind(manager);
    internals.reapWorktree = async (cleanup, reconcile, meta) => {
      cleanupStarted = true;
      await cleanupGate;
      await reapWorktree(cleanup, reconcile, meta);
    };
    const deletion = manager.delete(spec.sessionId);
    try {
      await waitForCondition(() => cleanupStarted,
        "deletion never passed the disposed replacement's hung initialization");
      assert.equal(replacementDisposed, true);
      assert.equal(internals.worktreeRebindings.has(spec.sessionId), false,
        "deletion must release a rebind whose disposed replacement never settles");
      assert.equal(store.has(spec.sessionId), false,
        "deletion reaches managed worktree cleanup only after removing session metadata");
    } finally {
      releaseCleanup();
    }
    await deletion;
    assert.equal(existsSync(requested.worktree.path), false);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("delete waits for a rebinding provider before removing its selected worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-delete-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseClose = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    let closeStartedResolve!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closeStartedResolve = resolve; });
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const factory = () => ({
      pid: 1, initialize: async () => {}, newSession: async () => {},
      close: async () => { closeStartedResolve(); await closeGate; },
      prompt: async () => "end_turn" as const, cancel: () => {}, dispose: () => {}, setConfig: () => {},
      resolvePermission: () => false, agentSessionId: () => "provider-session-id",
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_delete_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/delete-rebind",
    });
    await closeStarted;
    let deletionSettled = false;
    const deletion = manager.delete(spec.sessionId).finally(() => { deletionSettled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(store.isDeleted(spec.sessionId), true, "delete must fail closed to new callers immediately");
    assert.equal(store.has(spec.sessionId), true,
      "the tombstoned row retains cleanup provenance until the retiring provider settles");
    assert.equal(deletionSettled, false, "delete must still be waiting for the retiring provider");
    assert.equal(existsSync(requested.worktree.path), true,
      "the provider's selected worktree must survive until its close settles");
    releaseClose();
    await deletion;
    assert.equal(existsSync(requested.worktree.path), false);
  } finally {
    releaseClose();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("restart waits for a worktree rebind and preserves prompts queued for the replacement", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-restart-worktree-rebind-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  let releaseClose = () => {};
  try {
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const prompts: Array<{ cwd: string; text: string }> = [];
    let closeStartedResolve!: () => void;
    const closeStarted = new Promise<void>((resolve) => { closeStartedResolve = resolve; });
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    let launches = 0;
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      const launchNumber = ++launches;
      launchedCwds.push(launch.cwd);
      return {
        pid: launchNumber, initialize: async () => {}, newSession: async () => {},
        close: async () => {
          if (launchNumber === 1) { closeStartedResolve(); await closeGate; }
        },
        prompt: async (text: string) => { prompts.push({ cwd: launch.cwd, text }); return "end_turn" as const; },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const spec = {
      sessionId: "s_restart_rebind", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: false, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    await manager.start(spec);
    const requested = await manager.requestWorktree(spec.sessionId, {
      baseRef: "HEAD", branch: "fix/restart-rebind",
    });
    await closeStarted;
    const restarted = manager.start(spec);
    manager.prompt(spec.sessionId, "replacement prompt");
    releaseClose();
    assert.equal(await restarted, true);
    await waitForCondition(() => prompts.length === 1, "replacement prompt did not leave the pre-launch queue");
    assert.deepEqual(launchedCwds, [repo, requested.worktree.path],
      "the replacement must wait until the retiring provider is closed");
    assert.deepEqual(prompts, [{ cwd: requested.worktree.path, text: "replacement prompt" }]);
    manager.stop(spec.sessionId);
    await manager.delete(spec.sessionId);
  } finally {
    releaseClose();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

const wslDistro = process.env.WOLLIPOG_TEST_WSL_DISTRO;
test("WSL worktrees are created, used, and removed inside the selected distro", { skip: !wslDistro }, async () => {
  const context = { kind: "wsl" as const, distro: wslDistro! };
  const repo = `/tmp/wollipog-wsl-wt-${randomUUID()}`;
  const managerRoot = mkdtempSync(join(tmpdir(), "wollipog-wsl-manager-"));
  let manager: SessionManager | undefined;
  try {
    await runContextCommand(context, "git", ["init", repo], { cwd: "/", timeoutMs: 30_000 });
    await runContextCommand(context, "git", ["config", "user.email", "test@example.com"], { cwd: repo });
    await runContextCommand(context, "git", ["config", "user.name", "Test"], { cwd: repo });
    await runContextCommand(context, "git", ["commit", "--allow-empty", "-m", "base"], { cwd: repo });
    const ownerHash = "1".repeat(64);
    const handle = await createWorktree(repo, "s_wsl", { context, ownerHash });
    assert.match(handle.path, new RegExp(`/home/[^/]+/\\.agent-manager/runner-instances/${ownerHash}/worktrees/`));
    assert.equal((await runContextCommand(context, "git", ["rev-parse", "--is-inside-work-tree"], { cwd: handle.path })).stdout.trim(), "true");
    await removeWorktree(repo, handle, { context, ownerHash });
    await assert.rejects(runContextCommand(context, "git", ["status"], { cwd: handle.path }));
    await removeWorktree(repo, handle, { context, ownerHash });

    const legacy = await createWorktree(repo, "s_legacy", { context, legacyWslRoot: true });
    await runContextCommand(context, "sh", ["-c", "printf preserved > sentinel.txt"], { cwd: legacy.path });
    const resumed = await createWorktree(repo, "s_legacy", {
      context,
      ownerHash,
      legacyWslWorktreePath: legacy.path,
    });
    assert.equal(resumed.path, legacy.path);
    assert.equal(resumed.created, false);
    assert.equal((await runContextCommand(context, "cat", ["sentinel.txt"], { cwd: resumed.path })).stdout, "preserved");
    await removeWorktree(repo, resumed, { context, legacyWslRoot: true });

    const requested = await createRequestedWorktree(repo, "s_wsl_requested", {
      baseRef: "HEAD",
      branch: "fix/wsl-cleanup",
    }, { context, ownerHash });
    const store = new SessionStore(join(managerRoot, "sessions"));
    store.create({
      sessionId: "s_wsl_requested", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: requested.path, worktreeBranch: requested.branch,
      worktrees: [{
        id: "requested", path: requested.path, branch: requested.branch,
        baseRef: requested.baseRef, baseCommit: requested.baseCommit, source: "created",
      }],
      driver: "claude-code", command: "claude", args: [], env: {}, context,
      agentSessionId: null, status: "stopped", title: "wsl cleanup", config: {}, tokensIn: 0,
      tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0,
      createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(
      () => {}, () => {}, store, "runner", undefined, undefined, managerRoot, 1,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, [], undefined, undefined, undefined, undefined, undefined, ownerHash,
    );
    await manager.delete("s_wsl_requested");
    await assert.rejects(runContextCommand(
      context,
      "git",
      ["show-ref", "--verify", "--quiet", "refs/heads/fix/wsl-cleanup"],
      { cwd: repo },
    ), "session cleanup removes the exact recorded requested branch inside WSL");
  } finally {
    manager?.shutdownAll();
    rmSync(managerRoot, { recursive: true, force: true });
    await runContextCommand(context, "rm", ["-rf", "--", repo], { cwd: "/" }).catch(() => {});
  }
});

test("the repository default branch is read from the tracked remote HEAD, never the network", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-default-branch-"));
  const origin = join(root, "origin");
  const clone = join(root, "clone");
  try {
    // A repository whose default is deliberately NOT `main` or `master`: the exact case the name
    // heuristic in the web client gets wrong (#679).
    execFileSync("git", ["init", "--bare", "--initial-branch=develop", origin]);
    const seed = join(root, "seed");
    execFileSync("git", ["init", "--initial-branch=develop", seed]);
    execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
    writeFileSync(join(seed, "state.txt"), "base\n");
    execFileSync("git", ["-C", seed, "add", "state.txt"]);
    execFileSync("git", ["-C", seed, "commit", "-m", "base"]);
    execFileSync("git", ["-C", seed, "remote", "add", "origin", origin]);
    execFileSync("git", ["-C", seed, "push", "origin", "develop"]);
    execFileSync("git", ["clone", origin, clone]);

    // `git clone` records the remote HEAD, so the read is a local ref lookup with no round trip.
    assert.equal(await readRepositoryDefaultBranch(clone), "develop");

    // With the remote HEAD removed the repository has no locally known default, and the caller
    // must get `undefined` rather than a guess it would then present as fact.
    execFileSync("git", ["-C", clone, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    assert.equal(await readRepositoryDefaultBranch(clone), undefined);

    // A repository that was never cloned has no remote HEAD either, and must not throw.
    assert.equal(await readRepositoryDefaultBranch(seed), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a default branch whose tracking ref is gone reads as unknown, not as a name", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-dangling-head-"));
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  try {
    execFileSync("git", ["init", "--bare", "--initial-branch=develop", origin]);
    const seed = join(root, "seed");
    execFileSync("git", ["init", "--initial-branch=develop", seed]);
    execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
    writeFileSync(join(seed, "state.txt"), "base\n");
    execFileSync("git", ["-C", seed, "add", "state.txt"]);
    execFileSync("git", ["-C", seed, "commit", "-m", "base"]);
    execFileSync("git", ["-C", seed, "remote", "add", "origin", origin]);
    execFileSync("git", ["-C", seed, "push", "origin", "develop"]);
    execFileSync("git", ["clone", origin, clone]);
    assert.equal(await readRepositoryDefaultBranch(clone), "develop");

    // The symbolic ref outlives the branch it names. Reporting `develop` here would have the Inbox
    // hide a base ref on the strength of a tracking ref that no longer exists.
    execFileSync("git", ["-C", clone, "update-ref", "-d", "refs/remotes/origin/develop"]);
    assert.equal(await readRepositoryDefaultBranch(clone), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a remote that moves its default is not tracked by fetch, so the advertised branch wins", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stale-head-"));
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  try {
    execFileSync("git", ["init", "--bare", "--initial-branch=release-2027", origin]);
    const seed = join(root, "seed");
    execFileSync("git", ["init", "--initial-branch=release-2027", seed]);
    execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
    writeFileSync(join(seed, "state.txt"), "base\n");
    execFileSync("git", ["-C", seed, "add", "state.txt"]);
    execFileSync("git", ["-C", seed, "commit", "-m", "base"]);
    execFileSync("git", ["-C", seed, "remote", "add", "origin", origin]);
    execFileSync("git", ["-C", seed, "push", "origin", "release-2027"]);
    execFileSync("git", ["-C", seed, "branch", "develop"]);
    execFileSync("git", ["-C", seed, "push", "origin", "develop"]);
    execFileSync("git", ["clone", origin, clone]);
    execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/develop"]);
    execFileSync("git", ["-C", clone, "fetch", "--all"]);

    // This is the whole reason the create path prefers what the remote advertises: a plain fetch
    // leaves the tracked HEAD on the old default indefinitely.
    assert.equal(await readRepositoryDefaultBranch(clone), "release-2027");
    const phases: string[] = [];
    const advertised = await fetchRemoteDefaultBase(clone, { onProgress: (phase) => phases.push(phase) });
    assert.deepEqual(phases, ["resolving_remote", "fetching_remote"]);
    assert.equal(advertised.branch, "develop");
    assert.equal(advertised.ref, "origin/develop");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an idempotent retry applies the default branch the remote just advertised", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retry-default-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "clone");
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    execFileSync("git", ["init", "--bare", "--initial-branch=release-2027", origin]);
    const seed = join(root, "seed");
    execFileSync("git", ["init", "--initial-branch=release-2027", seed]);
    execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", seed, "commit", "--allow-empty", "-m", "base"]);
    execFileSync("git", ["-C", seed, "remote", "add", "origin", origin]);
    execFileSync("git", ["-C", seed, "push", "origin", "release-2027"]);
    execFileSync("git", ["-C", seed, "branch", "develop"]);
    execFileSync("git", ["-C", seed, "push", "origin", "develop"]);
    execFileSync("git", ["clone", origin, repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);

    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_retry", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "retry",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);

    const first = await manager.requestWorktree("s_retry", { branch: "fix/issue-679-retry" });
    assert.equal(first.worktree.defaultBranch, "release-2027");

    // The remote moves its default. A plain fetch never updates the tracked HEAD, so only the
    // retry's own `ls-remote` can notice — and it must write what it learned to the record.
    execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/develop"]);
    const retried = await manager.requestWorktree("s_retry", { branch: "fix/issue-679-retry" });
    assert.equal(retried.worktree.id, first.worktree.id, "the retry is still the same worktree");
    assert.equal(retried.worktree.defaultBranch, "develop", "a retry must not preserve a stale default");
  } finally {
    try {
      manager?.shutdownAll();
      // requestWorktree schedules detached pool warming; shutdownAll only initiates its cleanup.
      await manager?.worktreePool.shutdown();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

for (const mode of ["pooled", "cold", "shutdown", "failed-step", "parallel", "shutdown-started"] as const) {
  test(`checkout preparation shares reclamation's repository lane (${mode})`, { skip: !haveGit() }, async () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-checkout-reclaim-"));
    const dataDir = join(root, "data");
    let manager: SessionManager | undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let requesting: Promise<unknown> | undefined;
    try {
      const { repo } = initRepoWithOrigin(root);
      execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
      const store = new SessionStore(join(dataDir, "sessions"));
      store.create({
        sessionId: "s_coordinate", agentId: "claude", workspaceId: "repo", repoPath: repo,
        worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
        context: { kind: "native" }, agentSessionId: null, status: "idle", title: "coordination",
        config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
        seq: 0, createdAt: 1, updatedAt: 1,
      });
      manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
      const finished = await manager.requestWorktree("s_coordinate", { baseRef: "HEAD", branch: "fix/finished" });
      execFileSync("git", ["-C", finished.worktree.path, "push", "-u", "origin", finished.worktree.branch]);
      // Start with a settled pool, so its refresh cannot stand in for the request being tested.
      await manager.worktreePool.waitForIdle(repo, true);
      if (mode === "cold") await manager.worktreePool.shutdown();
      else assert.equal(manager.worktreePool.readyCount(repo), 1);
      const internal = manager as unknown as {
        refDeletionLocks: RefDeletionLockJournal;
        reclaimRetainedWorktreeRefFn: typeof reclaimRetainedWorktreeRef;
      };
      const locks = internal.refDeletionLocks;
      if (mode === "parallel" || mode === "shutdown-started") {
        const other = await createRequestedWorktree(repo, "s_other", { baseRef: "HEAD", branch: "fix/other" }, { dataDir });
        const controller = new AbortController();
        let started = 0;
        const commands = [[repo, "refs/heads/main"], [other.path, `refs/heads/${other.branch}`]].map(([cwd, ref]) =>
          locks.runGitStep(join(repo, ".git"), async () => {
            started++;
            await held;
            return runContextCommand({ kind: "native" }, "git", ["symbolic-ref", "HEAD", ref!], { cwd: cwd!, timeoutMs: 5000 });
          }, controller.signal));
        requesting = Promise.all(commands);
        void requesting.catch(() => {});
        await waitForCondition(() => started === 2, "independent checkouts were serialized for their full duration");
        controller.abort();
        if (mode === "shutdown-started") {
          manager.shutdownAll();
          assert.equal(await manager.drainWorktreeRefDeletions(100), true,
            "already-admitted checkout commands hold no deletion locks and must not delay the deletion drain");
          release();
          await requesting;
          return;
        }
        await manager.discardWorktree("s_coordinate", finished.worktree.path);
        await waitForCondition(() => new WorktreeCleanupJournal(dataDir).listRetainedRefs()
          .some((row) => row.branch === finished.worktree.branch && row.pendingReason === "git_unavailable"),
        "reclamation did not defer while local checkout mutations were running");
        release();
        await requesting; // Cancelling admission does not kill already-started commands.
        await replayRetainedRefs(manager);
        assert.equal(new WorktreeCleanupJournal(dataDir).retainedRefHistory()
          .find((row) => row.branch === finished.worktree.branch)?.terminalReason, "deleted");
        return;
      }
      if (mode === "failed-step") {
        await assert.rejects(locks.runGitStep(join(repo, ".git"), () => runContextCommand({ kind: "native" },
          "git", ["symbolic-ref", "--invalid-option"], { cwd: repo, timeoutMs: 5000 })), /Command failed/);
      }
      let locked = false;
      const reclaim = internal.reclaimRetainedWorktreeRefFn;
      internal.reclaimRetainedWorktreeRefFn = (record, options) => reclaim(record, {
        ...options,
        beforeLockedDelete: async () => { locked = true; await held; },
      });
      await manager.discardWorktree("s_coordinate", finished.worktree.path);
      await waitForCondition(() => locked, "reclamation never acquired the real checkout locks");

      let stepBegan = false;
      const runStep = locks.runGitStep.bind(locks);
      locks.runGitStep = (key, operation, signal) => runStep(key, async () => {
        stepBegan = true;
        return operation();
      }, signal);
      let requestError: unknown;
      requesting = manager.requestWorktree("s_coordinate", { baseRef: "HEAD", branch: "fix/after-discard" });
      void requesting.catch((error) => { requestError = error; });
      const active = (locks as unknown as { active: Map<string, unknown> }).active;
      await waitForCondition(() => active.size >= 2 || requestError !== undefined,
        "the checkout request never reached the repository lane");
      assert.equal(requestError, undefined, "the request waits instead of exposing Git's HEAD/index lock failure");
      assert.equal(stepBegan, false, "checkout-mutating Git has not started while reclamation holds its locks");
      if (mode === "shutdown") {
        manager.shutdownAll();
        const draining = manager.drainWorktreeRefDeletions(5000);
        await assert.rejects(requesting, /shutting down/);
        assert.equal(stepBegan, false, "shutdown releases the queued request without running its Git");
        release();
        assert.equal(await draining, true);
      } else {
        release();
        await requesting;
        assert.equal(stepBegan, true);
        await replayRetainedRefs(manager);
        assert.equal(new WorktreeCleanupJournal(dataDir).retainedRefHistory()
          .find((row) => row.branch === finished.worktree.branch)?.terminalReason, "deleted",
        "reclamation still completes, including after a coordinated Git step fails");
        assert.equal(execFileSync("git", ["-C", store.readMeta("s_coordinate")!.worktreePath!, "symbolic-ref", "--short", "HEAD"],
          { encoding: "utf8" }).trim(), "fix/after-discard");
      }
    } finally {
      release();
      await requesting?.catch(() => {});
      manager?.shutdownAll();
      await manager?.worktreePool.shutdown();
      await manager?.drainWorktreeRefDeletions(5000);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a running session discards its own finished worktrees despite the per-session provider lease", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-own-lease-discard-"));
  const dataDir = join(root, "data");
  const sent: RunnerToControlPlane[] = [];
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    execFileSync("git", ["-C", repo, "remote", "set-head", "origin", "main"]);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_own_lease", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "own lease",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager((message) => sent.push(message), () => {}, store, "runner", undefined, undefined, dataDir);
    const finished = await manager.requestWorktree("s_own_lease", { baseRef: "HEAD", branch: "fix/finished" });
    const current = await manager.requestWorktree("s_own_lease", { baseRef: "HEAD", branch: "fix/current" });
    const third = await manager.requestWorktree("s_own_lease", { baseRef: "HEAD", branch: "fix/third" });
    const fourth = await manager.requestWorktree("s_own_lease", { baseRef: "HEAD", branch: "fix/fourth" });
    const fifth = await manager.requestWorktree("s_own_lease", { baseRef: "HEAD", branch: "fix/fifth" });
    for (const worktree of [finished.worktree, current.worktree, third.worktree, fourth.worktree, fifth.worktree]) {
      execFileSync("git", ["-C", worktree.path, "push", "-u", "origin", worktree.branch]);
    }
    // The session's provider is running in `current` and holds the per-session lease, exactly as
    // launch records it on the active entry.
    const providerOwner = "runner:provider:1:test";
    assert.equal(store.acquireWorktreeLease("s_own_lease", providerOwner), true);
    const activeEntries = (manager as unknown as { active: Map<string, unknown> }).active;
    activeEntries.set("s_own_lease", {
      sessionId: "s_own_lease",
      context: { kind: "native" },
      cwd: current.worktree.path,
      worktree: { path: current.worktree.path, branch: current.worktree.branch },
      worktreeLeaseOwner: providerOwner,
    });

    // While cleanup runs, the lease belongs to cleanup (never unheld), and the provider gets it back.
    const internals = manager as unknown as { discardSessionWorktreeIfSafe: (...args: unknown[]) => Promise<unknown> };
    const originalDiscard = internals.discardSessionWorktreeIfSafe.bind(manager);
    let leaseDuringCleanup: { owner: string; pid: number } | null = null;
    internals.discardSessionWorktreeIfSafe = async (...args: unknown[]) => {
      leaseDuringCleanup = store.readWorktreeLease("s_own_lease");
      assert.equal(store.acquireWorktreeLease("s_own_lease", "sibling-runner:launch", process.ppid), false,
        "a sibling runner cannot take the lease while cleanup is in flight");
      return originalDiscard(...args);
    };
    await manager.discardWorktree("s_own_lease", finished.worktree.path);
    assert.equal(existsSync(finished.worktree.path), false, "the finished sibling worktree is removed while the session runs");
    assert.ok(leaseDuringCleanup && leaseDuringCleanup.owner !== providerOwner && leaseDuringCleanup.pid === process.pid,
      "cleanup held the lease under its own owner while removing the worktree");
    assert.deepEqual(store.readWorktreeLease("s_own_lease"), { owner: providerOwner, pid: process.pid },
      "the provider's lease is handed back after cleanup");

    // If handing the lease back fails (disk error), it stays held and tied to the running provider.
    const originalTransfer = store.transferWorktreeLease.bind(store);
    store.transferWorktreeLease = (id, fromOwner, toOwner) => toOwner === providerOwner ? false : originalTransfer(id, fromOwner, toOwner);
    await manager.discardWorktree("s_own_lease", third.worktree.path);
    store.transferWorktreeLease = originalTransfer;
    assert.equal(existsSync(third.worktree.path), false);
    const keptLease = store.readWorktreeLease("s_own_lease");
    assert.ok(keptLease && keptLease.owner !== providerOwner && keptLease.pid === process.pid, "the lease is still held after a failed hand-back");
    const entryAfter = activeEntries.get("s_own_lease") as { worktreeLeaseOwner?: string };
    assert.equal(entryAfter.worktreeLeaseOwner, keptLease!.owner, "the running provider now owns the cleanup lease, so retirement releases it");
    assert.equal(store.acquireWorktreeLease("s_own_lease", "sibling-runner:launch", process.ppid), false, "a sibling still cannot take the lease");
    store.releaseWorktreeLease("s_own_lease", entryAfter.worktreeLeaseOwner!);
    assert.equal(store.readWorktreeLease("s_own_lease"), null, "the provider's retirement release still frees it");
    assert.equal(store.acquireWorktreeLease("s_own_lease", providerOwner), true);
    entryAfter.worktreeLeaseOwner = providerOwner;

    // If the provider exits during cleanup, its release is a no-op and cleanup frees the lease.
    internals.discardSessionWorktreeIfSafe = async (...args: unknown[]) => {
      store.releaseWorktreeLease("s_own_lease", providerOwner);
      activeEntries.delete("s_own_lease");
      return originalDiscard(...args);
    };
    await manager.discardWorktree("s_own_lease", fourth.worktree.path);
    assert.equal(existsSync(fourth.worktree.path), false);
    assert.equal(store.readWorktreeLease("s_own_lease"), null, "a lease whose provider left mid-cleanup is released, not leaked");
    internals.discardSessionWorktreeIfSafe = originalDiscard;
    assert.equal(store.acquireWorktreeLease("s_own_lease", providerOwner), true);
    activeEntries.set("s_own_lease", {
      sessionId: "s_own_lease",
      context: { kind: "native" },
      cwd: current.worktree.path,
      worktree: { path: current.worktree.path, branch: current.worktree.branch },
      worktreeLeaseOwner: providerOwner,
      queue: [],
      client: { dispose: () => {} },
    });
    const deferredCurrent = await manager.discardWorktree("s_own_lease", current.worktree.path,
      { requireDelivered: true });
    assert.deepEqual(deferredCurrent.retirement, { status: "deferred", reason: "provider_active" });
    assert.equal(existsSync(current.worktree.path), true, "active provider keeps its selected path");
    const currentEntry = activeEntries.get("s_own_lease");
    assert.equal((manager as unknown as {
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
    }).deleteActiveSession("s_own_lease", currentEntry), true);
    await waitForCondition(() => !existsSync(current.worktree.path) &&
      store.readWorktreeLease("s_own_lease") === null,
      "deferred cleanup did not complete after provider exit");
    assert.equal(activeEntries.has("s_own_lease"), false);
    assert.equal(store.readWorktreeLease("s_own_lease"), null);
    assert.equal(store.readMeta("s_own_lease")?.worktreePath, fifth.worktree.path,
      "retiring a provider's older cwd does not clear the newer selected worktree");

    // A launch that holds the lease but has not published its active entry yet still blocks.
    store.releaseWorktreeLease("s_own_lease", providerOwner);
    assert.equal(store.acquireWorktreeLease("s_own_lease", "runner:provider:2:launching"), true);
    await assert.rejects(manager.discardWorktree("s_own_lease", fifth.worktree.path), /provider process of this session that is still starting/);
    store.releaseWorktreeLease("s_own_lease", "runner:provider:2:launching");

    // A lease held by another live process (a sibling runner) still blocks with the original reason.
    assert.equal(store.acquireWorktreeLease("s_own_lease", "sibling-runner:provider", process.ppid), true);
    await assert.rejects(manager.discardWorktree("s_own_lease", fifth.worktree.path), /leased by another runner process/);
    store.releaseWorktreeLease("s_own_lease", "sibling-runner:provider");
    assert.equal(existsSync(fifth.worktree.path), true);

    const unsafe = await manager.requestWorktree("s_own_lease", { baseRef: "HEAD", branch: "fix/unsafe-after-provider" });
    execFileSync("git", ["-C", unsafe.worktree.path, "push", "-u", "origin", unsafe.worktree.branch]);
    assert.equal(store.acquireWorktreeLease("s_own_lease", providerOwner), true);
    const unsafeEntry = { sessionId: "s_own_lease", context: { kind: "native" }, cwd: unsafe.worktree.path,
      worktree: { path: unsafe.worktree.path, branch: unsafe.worktree.branch },
      worktreeLeaseOwner: providerOwner, queue: [], client: { dispose: () => {} } };
    activeEntries.set("s_own_lease", unsafeEntry);
    const deferredUnsafe = await manager.discardWorktree("s_own_lease", unsafe.worktree.path,
      { requireDelivered: true });
    assert.deepEqual(deferredUnsafe.retirement, { status: "deferred", reason: "provider_active" });
    assert.equal(new WorktreeCleanupJournal(dataDir).list().find((item) =>
      item.worktreeId === unsafe.worktree.id)?.trigger, "archive_retirement");
    writeFileSync(join(unsafe.worktree.path, "local.txt"), "keep\n");
    assert.equal((manager as unknown as {
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
    }).deleteActiveSession("s_own_lease", unsafeEntry), true);
    await waitForCondition(() => new WorktreeCleanupJournal(dataDir).list().every((item) =>
      item.worktreeId !== unsafe.worktree.id), "terminal safety refusal did not clear deferred intent");
    assert.equal(existsSync(unsafe.worktree.path), true);
    assert.deepEqual(sent.filter((message) => message.type === "session_worktree_retirement_refused" &&
      message.path === unsafe.worktree.path).map((message) => message.reason),
    ['the worktree has uncommitted changes (1 paths): "local.txt"']);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("post-merge cleanup durably defers selected-worktree retirement until provider exit", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-selected-cleanup-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_selected_cleanup", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "running", title: "cleanup",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const merged = await manager.requestWorktree("s_selected_cleanup", { baseRef: "HEAD", branch: "fix/merged-work" });
    // Exactly the post-merge state routine cleanup runs in: clean, fully pushed, nothing to lose.
    execFileSync("git", ["-C", merged.worktree.path, "push", "-u", "origin", merged.worktree.branch]);
    assert.equal(store.readMeta("s_selected_cleanup")?.worktreePath, merged.worktree.path);

    const providerOwner = "runner:provider:1:selected";
    assert.equal(store.acquireWorktreeLease("s_selected_cleanup", providerOwner), true);
    const activeEntries = (manager as unknown as { active: Map<string, unknown> }).active;
    activeEntries.set("s_selected_cleanup", {
      sessionId: "s_selected_cleanup",
      context: { kind: "native" },
      cwd: merged.worktree.path,
      worktree: { path: merged.worktree.path, branch: merged.worktree.branch },
      worktreeLeaseOwner: providerOwner,
      queue: [],
      client: { dispose: () => {} },
    });

    const originalPatchMeta = store.patchMeta.bind(store);
    let failFinalMetadataCommit = true;
    store.patchMeta = (sessionId, patch) => {
      if (failFinalMetadataCommit && sessionId === "s_selected_cleanup" && Array.isArray(patch.worktrees) &&
          !patch.worktrees.some((item) => item.id === merged.worktree.id)) {
        failFinalMetadataCommit = false;
        return undefined;
      }
      return originalPatchMeta(sessionId, patch);
    };
    const retirementInternals = manager as unknown as {
      ensureDurableWorktreeHookSnapshot: (...args: unknown[]) => Promise<void>;
      deleteActiveSession: (sessionId: string, expected: unknown) => boolean;
    };
    const originalEnsureSnapshot = retirementInternals.ensureDurableWorktreeHookSnapshot.bind(manager);
    let signalSnapshotReady!: () => void;
    let releaseSnapshot!: () => void;
    const snapshotReady = new Promise<void>((resolve) => { signalSnapshotReady = resolve; });
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    retirementInternals.ensureDurableWorktreeHookSnapshot = async (...args) => {
      await originalEnsureSnapshot(...args);
      signalSnapshotReady();
      await snapshotGate;
    };
    const discard = manager.discardWorktree("s_selected_cleanup", merged.worktree.path);
    await snapshotReady;
    const selectedEntry = activeEntries.get("s_selected_cleanup");
    assert.equal(retirementInternals.deleteActiveSession("s_selected_cleanup", selectedEntry), true,
      "provider exit can race the journal write");
    releaseSnapshot();
    const deferred = await discard;
    retirementInternals.ensureDurableWorktreeHookSnapshot = originalEnsureSnapshot;
    assert.deepEqual(deferred.retirement, { status: "deferred", reason: "provider_active" });
    assert.equal(JSON.parse(readFileSync(join(dataDir, "worktree-cleanup.json"), "utf8")).length, 1,
      "the deferred retirement is durable before returning");
    await waitForCondition(() => !existsSync(merged.worktree.path) &&
      store.readWorktreeLease("s_selected_cleanup") === null,
      "a retirement journaled just after provider exit still completes automatically");
    assert.equal(store.readWorktreeLease("s_selected_cleanup"), null);
    assert.equal(store.readMeta("s_selected_cleanup")?.worktreePath, merged.worktree.path,
      "a failed metadata commit clears neither selection nor inventory");
    assert.equal(store.readMeta("s_selected_cleanup")?.worktrees?.some((item) => item.id === merged.worktree.id), true);
    const pending = new WorktreeCleanupJournal(dataDir).list().find((item) => item.worktreeId === merged.worktree.id);
    assert.ok(pending, "the cleanup journal remains retryable after a metadata commit failure");
    store.patchMeta = originalPatchMeta;
    originalPatchMeta("s_selected_cleanup", {
      worktrees: store.readMeta("s_selected_cleanup")?.worktrees?.filter((item) => item.id !== merged.worktree.id),
    });
    assert.equal(store.readMeta("s_selected_cleanup")?.worktreePath, merged.worktree.path,
      "a crash-shaped partial commit can leave a stale selection after inventory is gone");
    await (manager as unknown as {
      reapLiveSafeWorktree: (record: NonNullable<typeof pending>) => Promise<void>;
    }).reapLiveSafeWorktree(pending);
    assert.equal(store.readMeta("s_selected_cleanup")?.worktreePath, null,
      "the managed path clears the selection with the directory, leaving no dangling reference");
    assert.equal(store.readMeta("s_selected_cleanup")?.worktrees?.some((item) => item.id === merged.worktree.id), false,
      "idempotent cleanup preserves the already-cleared inventory while repairing selection");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a worktree removed between turns fails the resume instead of spawning a provider in it", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-resume-removed-wt-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: Array<{ type: string; status?: string; detail?: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    const prompts: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async (text: string) => { prompts.push(text); return "end_turn" as const; },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "provider-session-id",
      };
    };
    manager = new SessionManager(
      (message) => messages.push(message as never), () => {}, store, "runner", undefined,
      factory as never, dataDir, 1,
    );
    const spec = {
      sessionId: "s_removed_resume", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code" as const,
      context: { kind: "native" as const },
    };
    assert.equal(await manager.start(spec), true);
    const worktreePath = store.readMeta(spec.sessionId)?.worktreePath;
    assert.ok(worktreePath);
    manager.prompt(spec.sessionId, "first");
    await waitForCondition(() => prompts.length === 1, "the first turn never reached the provider");
    manager.stop(spec.sessionId);
    await waitForCondition(() => !(manager as unknown as { active: Map<string, unknown> }).active.has(spec.sessionId),
      "the provider never released the session");

    // The bypass this guards: a raw Git removal of a session-linked worktree between turns.
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath]);
    assert.equal(existsSync(worktreePath), false);

    const before = launchedCwds.length;
    const durableFailures: Array<{ error: string; code?: string }> = [];
    manager.prompt(spec.sessionId, "second", [], undefined, undefined, {
      commandId: "prompt-missing-worktree",
      queued() {},
      started() {},
      completed() {},
      failed(error, code) { durableFailures.push({ error, code }); },
      uncertain() {},
    }, false, undefined, true);
    await waitForCondition(
      () => durableFailures.length === 1,
      "the resume never reported the invalid worktree",
    );
    assert.equal(launchedCwds.length, before, "no provider process was created for the removed worktree");
    assert.deepEqual(prompts, ["first"], "and the resumed turn never reached a provider");
    assert.equal(messages.some((message) => message.type === "session_status" && message.status === "input_required"), true,
      "the affected session parks in a durable recovery state");
    const meta = store.readMeta(spec.sessionId);
    assert.equal(meta?.worktreePath, worktreePath,
      "the selection is retained rather than silently falling back to the primary workspace");
    assert.equal(launchedCwds.includes(repo), false, "the primary repository was never used as a substitute cwd");
    assert.deepEqual(durableFailures, [{
      error: `${meta?.worktreeRecovery?.detail}; this message was not sent`,
      code: "WORKTREE_RECOVERY_REQUIRED",
    }], "an authentication-retained pre-launch command keeps one known-not-delivered receipt");

    const restoredBranch = meta?.worktreeBranch;
    assert.ok(restoredBranch);
    execFileSync("git", ["-C", repo, "worktree", "add", worktreePath, restoredBranch]);
    const internals = manager as unknown as {
      beginLaunchGeneration(sessionId: string): number;
      verifySelectedWorktreeBeforeLaunch(
        meta: NonNullable<ReturnType<SessionStore["readMeta"]>>,
        worktree: { path: string; branch: string },
        generation: number,
      ): Promise<boolean>;
    };
    const launchGeneration = internals.beginLaunchGeneration(spec.sessionId);
    assert.equal(await internals.verifySelectedWorktreeBeforeLaunch(
      store.readMeta(spec.sessionId)!,
      { path: worktreePath, branch: restoredBranch },
      launchGeneration,
    ), true);
    assert.equal(store.readMeta(spec.sessionId)?.worktreeRecovery, undefined,
      "a positive proof retires the matching incident before a restored-path relaunch");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live turn with a removed selected worktree is Not Sent and offers recovery", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-live-removed-wt-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    const providerPrompts: string[] = [];
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, _launch: unknown) => ({
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async (text: string) => { providerPrompts.push(text); return "end_turn" as const; },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-live",
      })) as never, root, 1);
    const spec = {
      sessionId: "s_live_missing", workspaceId: "repo", workspacePath: repo, agentId: "codex",
      command: "codex", args: [], env: {}, useWorktree: true, driver: "codex-app-server" as const,
      context: { kind: "native" as const },
    };
    assert.equal(await manager.start(spec), true);
    const path = store.readMeta(spec.sessionId)?.worktreePath;
    assert.ok(path);
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", path]);
    const failures: Array<{ error: string; code?: string }> = [];
    manager.prompt(spec.sessionId, "lost prompt", [], undefined, undefined, {
      commandId: "live-missing", queued() {}, started() {}, completed() {},
      failed(error, code) { failures.push({ error, code }); }, uncertain() {},
    });
    await waitForCondition(() => failures.length > 0, "the live prompt was not settled");
    const meta = store.readMeta(spec.sessionId);
    assert.equal(meta?.status, "input_required");
    assert.equal(meta?.worktreeRecovery?.selectedPath, path);
    assert.equal(meta?.worktreePath, path);
    assert.equal(failures[0]?.code, "WORKTREE_RECOVERY_REQUIRED");
    assert.deepEqual(providerPrompts, [], "the invalid cwd never reaches the live provider");
    assert.equal(store.readEvents(spec.sessionId).some((event) =>
      event.payload.kind === "user_message" && event.payload.text === "lost prompt"), false);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a worktree removed during turn snapshot is still Not Sent", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-snapshot-removed-wt-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    const providerPrompts: string[] = [];
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, _launch: unknown) => ({
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async (text: string) => { providerPrompts.push(text); return "end_turn" as const; },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-snapshot",
      })) as never, root, 1);
    const spec = {
      sessionId: "s_snapshot_missing", workspaceId: "repo", workspacePath: repo, agentId: "codex",
      command: "codex", args: [], env: {}, useWorktree: true, driver: "codex-app-server" as const,
      context: { kind: "native" as const },
    };
    assert.equal(await manager.start(spec), true);
    const path = store.readMeta(spec.sessionId)?.worktreePath;
    assert.ok(path);
    let removed = false;
    setGitRunnerForTests(async (cwd, args, opts) => {
      if (!removed && cwd === path && args[0] === "rev-parse" && args[1] === "--absolute-git-dir") {
        removed = true;
        execFileSync("git", ["-C", repo, "worktree", "remove", "--force", path]);
      }
      return execFileSync("git", args, {
        cwd, encoding: "utf8", env: { ...process.env, ...opts?.env }, input: opts?.stdin,
        timeout: opts?.timeoutMs,
      });
    });
    const failures: Array<{ code?: string }> = [];
    const started: number[] = [];
    manager.prompt(spec.sessionId, "late loss", [], undefined, undefined, {
      commandId: "late-missing", queued() {}, started(seq) { started.push(seq); }, completed() {},
      failed(_error, code) { failures.push({ code }); }, uncertain() {},
    });
    await waitForCondition(() => failures.length > 0, "the late loss was not settled");
    assert.equal(removed, true, "the path disappeared after the first live-turn verification");
    assert.equal(failures[0]?.code, "WORKTREE_RECOVERY_REQUIRED");
    assert.deepEqual(started, [], "a retryable receipt cannot cross the durable user-event boundary");
    assert.equal(store.readEvents(spec.sessionId).some((event) =>
      event.payload.kind === "user_message" && event.payload.text === "late loss"), false);
    assert.equal(store.readMeta(spec.sessionId)?.turnCount ?? 0, 0);
    assert.equal(store.readMeta(spec.sessionId)?.status, "input_required");
    assert.deepEqual(providerPrompts, []);
  } finally {
    setGitRunnerForTests();
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a selection changed during live verification never sends in the old provider cwd", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-selection-during-proof-"));
  let manager: SessionManager | undefined;
  let releaseProof: (() => void) | undefined;
  let releaseRebind: (() => void) | undefined;
  let promptOperation: Promise<void> | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    const providerPrompts: string[] = [];
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, _launch: unknown) => ({
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async (text: string) => { providerPrompts.push(text); return "end_turn" as const; },
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-selection",
      })) as never, root, 1);
    const spec = {
      sessionId: "s_selection_during_proof", workspaceId: "repo", workspacePath: repo,
      agentId: "codex", command: "codex", args: [], env: {}, useWorktree: true,
      driver: "codex-app-server" as const, context: { kind: "native" as const },
    };
    assert.equal(await manager.start(spec), true);
    let proofStarted!: () => void;
    const started = new Promise<void>((resolve) => { proofStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseProof = resolve; });
    let rebindStarted!: () => void;
    const rebinding = new Promise<void>((resolve) => { rebindStarted = resolve; });
    const rebindGate = new Promise<void>((resolve) => { releaseRebind = resolve; });
    const internals = manager as unknown as {
      drain: (sessionId: string) => Promise<void>;
      rebindSelectedWorktree: (sessionId: string, entry: never) => Promise<void>;
      persistedWorktreeFailure: SessionManager["persistedWorktreeFailure"];
    };
    const realDrain = internals.drain.bind(manager);
    let promptFinished = false;
    let drainError: unknown;
    internals.drain = (sessionId) => {
      const operation = realDrain(sessionId);
      promptOperation ??= operation.catch((error: unknown) => { drainError = error; })
        .finally(() => { promptFinished = true; });
      return operation;
    };
    const realRebind = internals.rebindSelectedWorktree.bind(manager);
    internals.rebindSelectedWorktree = async (sessionId, entry) => {
      rebindStarted();
      await rebindGate;
      return realRebind(sessionId, entry);
    };
    const realProof = internals.persistedWorktreeFailure.bind(manager);
    let held = false;
    internals.persistedWorktreeFailure = async (meta, path, branch) => {
      if (!held) {
        held = true;
        proofStarted();
        await gate;
      }
      return realProof(meta, path, branch);
    };
    const failures: Array<{ code?: string }> = [];
    manager.prompt(spec.sessionId, "old cwd prompt", [], undefined, undefined, {
      commandId: "selection-race", queued() {}, started() {}, completed() {},
      failed(_error, code) { failures.push({ code }); }, uncertain() {},
    });
    await started;
    await manager.requestWorktree(spec.sessionId, { baseRef: "HEAD", branch: "fix/new-selection" });
    releaseProof!();
    await waitForCondition(() => failures.length > 0, "the superseded prompt was not settled");
    assert.equal(failures[0]?.code, "COMMAND_CANCELLED");
    await rebinding;
    assert.equal(promptFinished, false, "the cancelled receipt does not settle replacement verification");
    // The cancelled receipt precedes drain's finally, which rebinds the provider and verifies
    // the replacement worktree (including an asynchronous mkdir of its runner boundary).
    releaseRebind!();
    await promptOperation;
    assert.equal(promptFinished, true);
    assert.equal(drainError, undefined, "replacement verification must finish without a drain error");
    assert.deepEqual(providerPrompts, [], "the old provider never receives the superseded prompt");
    assert.equal(store.readMeta(spec.sessionId)?.worktreeRecovery, undefined,
      "a healthy replacement is not mislabeled as invalid");
  } finally {
    // Release and join even when a race assertion fails, before removing the proof's filesystem.
    releaseProof?.();
    releaseRebind?.();
    await promptOperation;
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("restart preparation parks an invalid selected worktree for recovery", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-restart-removed-wt-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, _launch: unknown) => ({
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-restart",
      })) as never, root, 1);
    const spec = {
      sessionId: "s_restart_missing", workspaceId: "repo", workspacePath: repo, agentId: "codex",
      command: "codex", args: [], env: {}, useWorktree: true, driver: "codex-app-server" as const,
      context: { kind: "native" as const },
    };
    assert.equal(await manager.start(spec), true);
    const path = store.readMeta(spec.sessionId)?.worktreePath;
    assert.ok(path);
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", path]);
    assert.equal(await manager.start(spec), false);
    const meta = store.readMeta(spec.sessionId);
    assert.equal(meta?.status, "input_required");
    assert.equal(meta?.worktreeRecovery?.selectedPath, path);
    assert.equal(meta?.worktreePath, path);
    assert.equal(meta?.agentSessionId, "thread-restart");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("restart does not restore a recovery card cleared by a concurrent selection", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-restart-selection-recovery-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, _launch: unknown) => ({
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-restart-selection",
      })) as never, root, 1);
    const spec = {
      sessionId: "s_restart_selection_recovery", workspaceId: "repo", workspacePath: repo,
      agentId: "codex", command: "codex", args: [], env: {}, useWorktree: true,
      driver: "codex-app-server" as const, context: { kind: "native" as const },
    };
    assert.equal(await manager.start(spec), true);
    const original = store.readMeta(spec.sessionId)!;
    const oldPath = original.worktreePath!;
    const replacement = join(root, "replacement");
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "fix/restart-selection", replacement]);
    manager.stop(spec.sessionId);
    store.patchMeta(spec.sessionId, {
      worktreeRecovery: {
        recoveryId: "old-incident", detectedAt: Date.now(), selectedPath: oldPath,
        expectedBranch: original.worktreeBranch!, detail: "old worktree unavailable",
      },
      status: "input_required",
      worktrees: [
        ...(original.worktrees ?? []),
        { id: "replacement", path: replacement, branch: "fix/restart-selection", source: "attached" },
      ],
    });
    const internals = manager as unknown as {
      runWorktreeOperation: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
    };
    const run = internals.runWorktreeOperation.bind(manager);
    let selected = false;
    internals.runWorktreeOperation = (sessionId, operation) => run(sessionId, async () => {
      if (!selected && sessionId === spec.sessionId) {
        selected = true;
        store.patchMeta(sessionId, {
          worktreePath: replacement, worktreeBranch: "fix/restart-selection",
          worktreeRecovery: undefined, status: "idle",
        });
      }
      return operation();
    });
    assert.equal(await manager.start(spec), true);
    assert.equal(selected, true);
    assert.equal(store.readMeta(spec.sessionId)?.worktreePath, replacement);
    assert.equal(store.readMeta(spec.sessionId)?.worktreeRecovery, undefined);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup gives a previously failed missing-worktree session recovery actions", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-upgrade-missing-wt-"));
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(root, "sessions"));
    const launches: Array<{ cwd: string; resumeId?: string }> = [];
    const providerPrompts: string[] = [];
    const path = join(root, "missing-worktree");
    store.create({
      sessionId: "s_failed_before_upgrade", agentId: "codex", workspaceId: "repo", repoPath: repo,
      // Older restart preparation replaced the row with worktreePath: null before its catch failed.
      worktreePath: null, worktreeBranch: "fix/missing", worktrees: [{
        id: "missing", path, branch: "fix/missing", source: "attached",
      }], driver: "codex-app-server", command: "codex", args: [], env: {},
      context: { kind: "native" }, agentSessionId: "thread-before-upgrade", status: "failed",
      title: "failed before upgrade", config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0,
      preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 2, indexReset: true,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined,
      ((_driver: unknown, launch: { cwd: string; resumeId?: string }) => {
        launches.push({ cwd: launch.cwd, resumeId: launch.resumeId });
        return {
          pid: 1, initialize: async () => {}, newSession: async () => {},
          prompt: async (text: string) => { providerPrompts.push(text); return "end_turn" as const; },
          cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
          agentSessionId: () => "thread-before-upgrade",
        };
      }) as never, root, 1);
    manager.reconcileStore();
    await waitForCondition(() => !!store.readMeta("s_failed_before_upgrade")?.worktreeRecovery,
      "startup did not recover the older failed session");
    const meta = store.readMeta("s_failed_before_upgrade");
    assert.equal(meta?.status, "input_required");
    assert.equal(meta?.worktreeRecovery?.selectedPath, path);
    assert.equal(meta?.worktreePath, path);
    assert.equal(meta?.agentSessionId, "thread-before-upgrade");
    const replacement = await manager.requestWorktree("s_failed_before_upgrade", {
      baseRef: "HEAD", branch: "fix/after-upgrade",
    });
    assert.equal(store.readMeta("s_failed_before_upgrade")?.status, "idle");
    assert.equal(store.readMeta("s_failed_before_upgrade")?.worktreeRecovery, undefined);
    manager.prompt("s_failed_before_upgrade", "retried prompt");
    await waitForCondition(() => providerPrompts.length === 1, "the repaired conversation did not resume");
    assert.deepEqual(providerPrompts, ["retried prompt"]);
    assert.deepEqual(launches, [{ cwd: replacement.worktree.path, resumeId: "thread-before-upgrade" }]);
    assert.equal(launches[0]?.cwd === repo, false, "repair never uses the primary checkout");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("worktree recovery remains input-required across runner restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-worktree-recovery-restart-"));
  let manager: SessionManager | undefined;
  try {
    const store = new SessionStore(join(root, "sessions"));
    const missingPath = join(root, "missing-worktree");
    store.create({
      sessionId: "s_recovery_restart", agentId: "codex", workspaceId: "repo", repoPath: join(root, "repo"),
      worktreePath: missingPath, worktreeBranch: "fix/missing", worktrees: [{
        id: "missing", path: missingPath, branch: "fix/missing", source: "attached",
      }],
      driver: "codex-app-server", command: "codex", args: [], env: {}, context: { kind: "native" },
      agentSessionId: "thread-1", status: "input_required", title: "recovery", config: {}, tokensIn: 0,
      tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 1, createdAt: 1, updatedAt: 2,
      indexReset: true,
      worktreeRecovery: {
        recoveryId: "worktree-recovery:restart", detectedAt: 2, selectedPath: missingPath,
        expectedBranch: "fix/missing", detail: "the selected worktree could not be verified",
      },
    });

    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, root);

    const restored = store.readMeta("s_recovery_restart");
    assert.equal(restored?.status, "input_required");
    assert.equal(restored?.pendingApproval, null);
    assert.equal(restored?.worktreeRecovery?.recoveryId, "worktree-recovery:restart");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("queued app-server recovery refuses to relaunch into a removed worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-recovery-removed-wt-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: Array<{ type: string; status?: string; detail?: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-1",
      };
    };
    store.create({
      sessionId: "s_recovery_wt", agentId: "codex", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "codex-app-server", command: "codex", args: [], env: {},
      context: { kind: "native" }, agentSessionId: "thread-1", status: "idle", title: "recovery",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(
      (message) => messages.push(message as never), () => {}, store, "runner", undefined,
      factory as never, dataDir, 1,
    );
    const selected = await manager.requestWorktree("s_recovery_wt", { baseRef: "HEAD", branch: "fix/recovery-removed" });
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", selected.worktree.path]);

    const internals = manager as unknown as {
      recoveryQueues: Map<string, unknown[]>;
      recoverQueuedAppServer: (sessionId: string) => Promise<void>;
    };
    const queued = [{ id: "q1", text: "held", images: [], queuedAt: 1 }];
    internals.recoveryQueues.set("s_recovery_wt", queued);
    await internals.recoverQueuedAppServer("s_recovery_wt");

    assert.deepEqual(launchedCwds, [], "recovery never spawned a provider in the removed worktree");
    assert.equal(messages.some((message) => message.type === "session_status" && message.status === "input_required" &&
      /could not be verified before provider launch/.test(message.detail ?? "")), true,
      "recovery reported the invalid worktree state through actionable status detail");
    assert.equal(internals.recoveryQueues.get("s_recovery_wt"), queued, "the queued prompts stay held");
    assert.equal(messages.some((message) => message.payload?.kind === "error" &&
      /queued prompt\(s\) remain held/.test(message.payload.message ?? "")), true,
      "and the session is told they were not lost");
    assert.equal(store.readMeta("s_recovery_wt")?.worktreePath, selected.worktree.path,
      "the selection is retained rather than silently falling back to the primary workspace");
    // The refusal happens before any lease is taken, and the caller's ordinary unwind gives the
    // session lock back, so another runner can still pick this session up.
    assert.equal(store.readWorktreeLease("s_recovery_wt"), null, "no worktree lease was left held");
    assert.equal(store.acquireLock("s_recovery_wt", "another-runner"), true, "the session lock was released");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a launch refused by worktree verification retains the tree it could not identify", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-refused-launch-retain-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => null,
      };
    };
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const worktreePath = join(root, "materialized");
    // Materialization publishes the worktree to the Native TUI, shells, and Files before capacity
    // admission resolves. Reproduce a user who used that window: a different branch and an
    // uncommitted edit, both made in a tree this launch created and would otherwise reap.
    (manager as unknown as { createSessionWorktree: (...args: unknown[]) => Promise<unknown> })
      .createSessionWorktree = async () => {
        execFileSync("git", ["-C", repo, "worktree", "add", "-b", "agent/s_refused_retain", worktreePath]);
        execFileSync("git", ["-C", worktreePath, "switch", "-c", "user/kept-work"]);
        writeFileSync(join(worktreePath, "uncommitted.txt"), "work the user has not pushed\n");
        return { path: worktreePath, branch: "agent/s_refused_retain" };
      };

    const started = await manager.start({
      sessionId: "s_refused_retain", workspaceId: "repo", workspacePath: repo, agentId: "claude",
      command: "claude", args: [], env: {}, useWorktree: true, driver: "claude-code" as const,
      context: { kind: "native" as const },
    });
    assert.equal(started, false, "the launch fails closed on the drifted branch");
    assert.deepEqual(launchedCwds, [], "and never reaches provider construction");
    assert.equal(existsSync(worktreePath), true, "the unverifiable worktree is retained, not reaped");
    assert.equal(existsSync(join(worktreePath, "uncommitted.txt")), true, "so the user's uncommitted work survives");
    assert.equal(store.readMeta("s_refused_retain")?.worktreePath, worktreePath,
      "and the selection still names the tree the error is about");
    assert.deepEqual(store.readMeta("s_refused_retain")?.worktrees ?? [], [],
      "the drifted branch is not published to the session card as a verified identity");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a non-host execution target verifies its host worktree before the adapter is reached", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-target-worktree-verify-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: Array<{ type: string; status?: string; detail?: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-1",
      };
    };
    store.create({
      sessionId: "s_container_wt", agentId: "codex", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "codex-app-server", command: "codex", args: [], env: {},
      context: { kind: "native" }, agentSessionId: "thread-1", status: "idle", title: "target",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(
      (message) => messages.push(message as never), () => {}, store, "runner", undefined,
      factory as never, dataDir, 1,
    );
    const selected = await manager.requestWorktree("s_container_wt", { baseRef: "HEAD", branch: "fix/container-target" });
    // A container target bind-mounts this exact host directory into the guest, so the local tree is
    // as load-bearing there as it is for a host launch.
    store.patchMeta("s_container_wt", {
      executionTarget: {
        id: "runner:container:test", runnerId: "runner", kind: "container",
        workspaceStrategy: "worktree", adapter: "container",
        boundaries: { filesystem: "container", network: "deny", secrets: "none", billing: "none" },
      },
    });
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", selected.worktree.path]);

    const internals = manager as unknown as {
      recoveryQueues: Map<string, unknown[]>;
      recoverQueuedAppServer: (sessionId: string) => Promise<void>;
    };
    internals.recoveryQueues.set("s_container_wt", [{ id: "q1", text: "held", images: [], queuedAt: 1 }]);
    await internals.recoverQueuedAppServer("s_container_wt");

    assert.deepEqual(launchedCwds, [], "no driver was constructed for the removed mount source");
    assert.equal(messages.some((message) => message.type === "session_status" && message.status === "input_required" &&
      /could not be verified before provider launch/.test(message.detail ?? "")), true,
      "the worktree is proved before any adapter-specific preparation runs");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("conversation fork refuses to spawn its temporary provider in a removed worktree", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-fork-removed-wt-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const, forkConversation: async () => "forked-thread",
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-1",
      };
    };
    store.create({
      sessionId: "s_fork_source", agentId: "codex", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "codex-app-server", command: "codex", args: [], env: {},
      context: { kind: "native" }, agentSessionId: "thread-1", status: "idle", title: "fork source",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      turnCount: 1, seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, factory as never, dataDir, 1);
    const selected = await manager.requestWorktree("s_fork_source", { baseRef: "HEAD", branch: "fix/fork-source" });
    const head = execFileSync("git", ["-C", selected.worktree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["-C", selected.worktree.path, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    store.patchMeta("s_fork_source", {
      forkPoints: { "1": { tree, baseCommit: head, agentTurnId: "turn-1", eventSeq: 1 } },
    });
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", selected.worktree.path]);

    const forked = await manager.forkConversation("s_fork_source", "s_fork_target", 1, "Forked");
    assert.equal(forked.ok, false);
    assert.match(forked.error ?? "", /source worktree could not be verified before fork/);
    assert.deepEqual(launchedCwds, [], "the temporary provider was never constructed");
    assert.equal(store.has("s_fork_target"), false, "and no target session row was published");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a legacy row without a recorded branch still fails closed when its worktree switches", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-legacy-branch-verify-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: Array<{ type: string; status?: string; detail?: string; payload?: { kind?: string; message?: string } }> = [];
    const launchedCwds: string[] = [];
    const factory = (_driver: unknown, launch: { cwd: string }) => {
      launchedCwds.push(launch.cwd);
      return {
        pid: 1, initialize: async () => {}, newSession: async () => {},
        prompt: async () => "end_turn" as const,
        cancel: () => {}, dispose: () => {}, setConfig: () => {}, resolvePermission: () => false,
        agentSessionId: () => "thread-1",
      };
    };
    // Metadata predating worktreeBranch: only worktreePath, on the runner's deterministic legacy
    // name for this session. Absence is not permission to skip the identity check.
    const legacy = await createWorktree(repo, "s_legacy_branch", { dataDir });
    assert.equal(legacy.branch, "agent/s_legacy_branch");
    store.create({
      sessionId: "s_legacy_branch", agentId: "codex", workspaceId: "repo", repoPath: repo,
      worktreePath: legacy.path, driver: "codex-app-server", command: "codex", args: [], env: {},
      context: { kind: "native" }, agentSessionId: "thread-1", status: "idle", title: "legacy",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    assert.equal(store.readMeta("s_legacy_branch")?.worktreeBranch, undefined);
    manager = new SessionManager(
      (message) => messages.push(message as never), () => {}, store, "runner", undefined,
      factory as never, dataDir, 1,
    );
    execFileSync("git", ["-C", legacy.path, "switch", "-c", "operator/other-work"]);

    const internals = manager as unknown as {
      recoveryQueues: Map<string, unknown[]>;
      recoverQueuedAppServer: (sessionId: string) => Promise<void>;
    };
    internals.recoveryQueues.set("s_legacy_branch", [{ id: "q1", text: "held", images: [], queuedAt: 1 }]);
    await internals.recoverQueuedAppServer("s_legacy_branch");

    assert.deepEqual(launchedCwds, [], "a switched legacy worktree never reaches a provider");
    assert.equal(messages.some((message) => message.type === "session_status" && message.status === "input_required" &&
      /instead of agent\/s_legacy_branch/.test(message.detail ?? "")), true,
      "and the status detail names the identity the legacy row implies");

    // An owner-hashed runner derives the prefixed name only for a WSL owner root. Switching a
    // native legacy tree to that form is still a switch, not an alternative spelling of itself.
    (manager as unknown as { runnerOwnerHash?: string }).runnerOwnerHash = "f".repeat(64);
    const ownerBranch = `agent/${"f".repeat(16)}/s_legacy_branch`;
    execFileSync("git", ["-C", legacy.path, "switch", "-c", ownerBranch]);
    internals.recoveryQueues.set("s_legacy_branch", [{ id: "q2", text: "held", images: [], queuedAt: 2 }]);
    await internals.recoverQueuedAppServer("s_legacy_branch");
    assert.deepEqual(launchedCwds, [], "the owner-prefixed form is not accepted for a native row");
    assert.equal(messages.some((message) => message.type === "session_status" && message.status === "input_required" &&
      message.detail?.includes(`now on branch ${ownerBranch} instead of agent/s_legacy_branch`)), true,
      "and the refusal names the one branch the path's creation mode implies");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the derived session worktree branch follows the root that created the path", () => {
  const hash = "a".repeat(64);
  const wsl = { kind: "wsl" as const, distro: "Ubuntu" };
  const native = { kind: "native" as const };
  const prefixed = `agent/${"a".repeat(16)}/s1`;
  assert.equal(
    sessionWorktreeBranch("s1", `/home/me/.agent-manager/runner-instances/${hash}/worktrees/repo/s1`, wsl, hash),
    prefixed, "an owner-instance root carries the hash prefix, exactly as createWorktree names it");
  assert.equal(
    sessionWorktreeBranch("s1", "/home/me/.agent-manager/worktrees/repo/s1", wsl, hash),
    "agent/s1", "a pre-attestation legacy root keeps the plain name even on an owner-hashed runner");
  assert.equal(
    sessionWorktreeBranch("s1", "/home/me/.agent-manager/worktrees/repo/s1", wsl, undefined),
    "agent/s1", "and so does a runner with no owner hash at all");
  assert.equal(
    sessionWorktreeBranch("s1", `/data/runners/wollipog/worktrees/repo/s1`, native, hash),
    "agent/s1", "a native worktree is never owner-prefixed, whatever the runner's hash");
  // A HOME that itself contains the legacy segment must not demote a real owner-rooted path: the
  // owner root is matched positively rather than by ruling the legacy root out.
  assert.equal(
    sessionWorktreeBranch(
      "s1",
      `/home/.agent-manager/worktrees/me/.agent-manager/runner-instances/${hash}/worktrees/repo/s1`,
      wsl,
      hash,
    ),
    prefixed, "an owner root under an unusual HOME is still owner-rooted");
  assert.equal(
    sessionWorktreeBranch("s1", `/home/me/.agent-manager/runner-instances/${"b".repeat(64)}/worktrees/repo/s1`, wsl, hash),
    "agent/s1", "another owner's root is not this runner's, so no prefix is claimed for it");
});

test("legacy WSL worktree classification keys on the whole session suffix, not a bare segment", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-legacy-wsl-classify-"));
  try {
    const repo = join(root, "repo");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "base"]);
    // Let production name the path, so the repository key under test is the real one rather than a
    // second copy of its hashing rule.
    const created = await createWorktree(repo, "s_legacy", { dataDir: join(root, "data") });
    const key = created.path.split(/[\\/]/u).at(-2)!;
    const owner = "a".repeat(64);

    for (const [path, expected, why] of [
      [`/home/dev/.agent-manager/worktrees/${key}/s_legacy`, true,
        "the legacy root, this repository's key, and this session id"],
      [`/home/dev/.agent-manager/worktrees/${key}/s_legacy/`, true,
        "a trailing slash names the same worktree"],
      [`/home/dev/.agent-manager/runner-instances/${owner}/worktrees/${key}/s_legacy`, false,
        "an owner-instance root is never legacy"],
      // The reported failure: the owner root nested under a distro HOME that itself contains the
      // legacy segment. A bare substring test reads this as legacy and fails the restart closed.
      [`/home/.agent-manager/worktrees/dev/.agent-manager/runner-instances/${owner}/worktrees/${key}/s_legacy`,
        false, "an owner root under a legacy-looking HOME stays owner-rooted"],
      [`/home/dev/.agent-manager/worktrees/other-repo-key/s_legacy`, false,
        "another repository's legacy worktree is not this session's"],
      [`/home/dev/.agent-manager/worktrees/${key}/s_other`, false,
        "another session's legacy worktree is not this one"],
    ] as const) {
      assert.equal(isLegacyWslSessionWorktreePath(path, repo, "s_legacy"), expected, why);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the shells and Files root is re-proved without the boundary's side effects", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-files-root-verify-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    // A legacy-layout worktree sits beside the `<sessionId>.requested` boundary rather than inside
    // it, so whether re-proving the root creates that directory is observable.
    const worktree = await createWorktree(repo, "s_files_root", { dataDir });
    const boundary = `${worktree.path}.requested`;
    store.create({
      sessionId: "s_files_root", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: worktree.path, worktreeBranch: worktree.branch,
      driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "files",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    // A standing proof is reused for a couple of seconds, so retire it between the steps below that
    // deliberately change Git state behind the runner's back.
    const proofs = (manager as unknown as { verifiedWorktreeRoots: Map<string, { at: number }> })
      .verifiedWorktreeRoots;
    const verify = () => {
      proofs.delete("s_files_root");
      return manager!.sessionWorktreeRootFailure(store.readMeta("s_files_root")!);
    };

    assert.equal(await verify(), null, "a healthy selected worktree resolves with no complaint");
    assert.equal(existsSync(boundary), false,
      "re-proving a read path creates no worktree boundary directory");

    execFileSync("git", ["-C", worktree.path, "switch", "-c", "operator/elsewhere"]);
    assert.match(await verify() ?? "", /instead of agent\/s_files_root/,
      "a switched branch is reported as the drift it is");

    execFileSync("git", ["-C", worktree.path, "switch", worktree.branch]);
    assert.equal(await verify(), null);
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktree.path]);
    assert.match(await verify() ?? "", /not registered by the repository it was matched against \(/,
      "a worktree removed outside Wollipog is named, not surfaced as a bare filesystem error");

    // A session with no worktree keeps using the repository root, with nothing to prove.
    store.patchMeta("s_files_root", { worktreePath: null, worktreeBranch: undefined });
    assert.equal(await verify(), null);
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("worktree reconciliation records the identity a legacy row implied, and only that", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-branch-backfill-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    const messages: RunnerToControlPlane[] = [];
    const legacyRow = (sessionId: string, worktreePath: string) => ({
      sessionId, agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath, driver: "claude-code" as const, command: "claude", args: [], env: {},
      context: { kind: "native" as const }, agentSessionId: null, status: "idle" as const,
      title: sessionId, config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null,
      pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1,
    });

    const converges = await createWorktree(repo, "s_converges", { dataDir });
    const missingInventory = await createWorktree(repo, "s_missing_inventory", { dataDir });
    const switched = await createWorktree(repo, "s_switched", { dataDir });
    const gone = await createWorktree(repo, "s_gone", { dataDir });
    store.create(legacyRow("s_converges", converges.path));
    store.create({
      ...legacyRow("s_missing_inventory", missingInventory.path),
      worktreeBranch: missingInventory.branch,
      worktrees: [],
    });
    store.create(legacyRow("s_switched", switched.path));
    store.create(legacyRow("s_gone", gone.path));
    // A row written since the field existed must not be touched, even if it disagrees with Git.
    const recorded = await createWorktree(repo, "s_recorded", { dataDir });
    store.create({ ...legacyRow("s_recorded", recorded.path), worktreeBranch: "fix/recorded-by-hand" });

    execFileSync("git", ["-C", switched.path, "switch", "-c", "operator/elsewhere"]);
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", gone.path]);

    manager = new SessionManager(
      (message) => messages.push(message), () => {}, store, "runner", undefined, undefined, dataDir,
    );
    await manager.reconcileWorktreePullRequests();

    assert.equal(store.readMeta("s_converges")?.worktreeBranch, "agent/s_converges",
      "a legacy row whose worktree still matches its layout records that identity");
    assert.deepEqual(store.readMeta("s_converges")?.worktrees, [{
      id: "legacy",
      path: converges.path,
      branch: "agent/s_converges",
      source: "legacy",
    }], "a healthy legacy selection recovers the inventory entry consumed by snapshots");
    assert.deepEqual(store.readMeta("s_missing_inventory")?.worktrees, [{
      id: "legacy",
      path: missingInventory.path,
      branch: missingInventory.branch,
      source: "legacy",
    }], "a current row with an empty inventory is reconciled without recreating its worktree");
    const recoveredSnapshot = store.snapshots()
      .find((snapshot) => snapshot.id === "s_missing_inventory");
    assert.ok(recoveredSnapshot);
    assert.equal(
      cardBranch(recoveredSnapshot),
      missingInventory.branch,
      "the recovered identity propagates through the snapshot to the branch renderer",
    );
    const recoveredUpdate = messages.find((message) =>
      message.type === "session_runtime_updated" && message.snapshot.id === "s_missing_inventory");
    assert.ok(recoveredUpdate && recoveredUpdate.type === "session_runtime_updated");
    assert.equal(
      cardBranch(recoveredUpdate.snapshot),
      missingInventory.branch,
      "the recovery is pushed to the control plane instead of waiting for another snapshot",
    );
    assert.equal(store.readMeta("s_switched")?.worktreeBranch, undefined,
      "a switched worktree is never blessed by the backfill");
    assert.deepEqual(store.readMeta("s_switched")?.worktrees ?? [], [],
      "a switched worktree is not published as a verified identity");
    assert.equal(store.readMeta("s_gone")?.worktreeBranch, undefined,
      "an unreachable worktree simply does not converge this pass");
    assert.deepEqual(store.readMeta("s_gone")?.worktrees ?? [], [],
      "an unreachable worktree is not published as a verified identity");
    assert.equal(store.readMeta("s_recorded")?.worktreeBranch, "fix/recorded-by-hand",
      "an already recorded identity is left exactly as it was");
    assert.deepEqual(store.readMeta("s_recorded")?.worktrees ?? [], [],
      "a stored branch that disagrees with Git is not promoted into inventory");

    // The switched row must still fail closed at launch: the backfill did not retire that check.
    const failure = await manager.sessionWorktreeRootFailure(store.readMeta("s_switched")!);
    assert.match(failure ?? "", /instead of agent\/s_switched/);

    // Converged rows make the pass a no-op rather than a repeating git cost.
    const before = store.readMeta("s_converges")?.updatedAt;
    await manager.reconcileWorktreePullRequests();
    assert.equal(store.readMeta("s_converges")?.updatedAt, before, "a converged row is not rewritten");
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an interactive root proof is memoized against its own identity, never past a change", { skip: !haveGit() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-root-proof-memo-"));
  const dataDir = join(root, "data");
  let manager: SessionManager | undefined;
  try {
    const { repo } = initRepoWithOrigin(root);
    const store = new SessionStore(join(dataDir, "sessions"));
    store.create({
      sessionId: "s_memo", agentId: "claude", workspaceId: "repo", repoPath: repo,
      worktreePath: null, driver: "claude-code", command: "claude", args: [], env: {},
      context: { kind: "native" }, agentSessionId: null, status: "idle", title: "memo",
      config: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    manager = new SessionManager(() => {}, () => {}, store, "runner", undefined, undefined, dataDir);
    const first = await manager.requestWorktree("s_memo", { baseRef: "HEAD", branch: "fix/memo-one" });
    const second = await manager.requestWorktree("s_memo", { baseRef: "HEAD", branch: "fix/memo-two" });

    // Count the git work the proof actually does, rather than inferring it from timings.
    const internals = manager as unknown as { verifiedWorktreeRoots: Map<string, unknown> };
    let proofs = 0;
    const original = (manager as unknown as { sessionWorktreeRootFailure: unknown })
      .sessionWorktreeRootFailure as (meta: SessionMeta) => Promise<string | null>;
    const counted = async (meta: SessionMeta) => {
      const before = internals.verifiedWorktreeRoots.get("s_memo");
      const result = await original.call(manager, meta);
      if (internals.verifiedWorktreeRoots.get("s_memo") !== before) proofs++;
      return result;
    };

    const meta = () => store.readMeta("s_memo")!;
    assert.equal(await counted(meta()), null);
    assert.equal(proofs, 1, "the first request proves the root");
    assert.equal(await counted(meta()), null);
    assert.equal(await counted(meta()), null);
    assert.equal(proofs, 1, "an overlapping burst on the same identity reuses that proof");

    // A selection this runner makes changes the identity, so the memo cannot answer for it.
    await manager.selectWorktree("s_memo", first.worktree.path);
    assert.equal(await counted(meta()), null);
    assert.equal(proofs, 2, "switching worktrees re-proves rather than reusing the previous root");

    // Drift introduced outside Wollipog changes nothing the memo is keyed on, so it is answered by
    // the standing proof until that proof ages out. This is the documented bound on the window.
    execFileSync("git", ["-C", first.worktree.path, "switch", "-c", "operator/elsewhere"]);
    assert.equal(await counted(meta()), null, "a fresh proof still stands within its window");

    const entry = internals.verifiedWorktreeRoots.get("s_memo") as { at: number };
    entry.at -= 60_000;
    assert.match(await counted(meta()) ?? "", /instead of fix\/memo-one/,
      "once the proof ages out the drift is reported");
    assert.match(await counted(meta()) ?? "", /instead of fix\/memo-one/,
      "and a failure is never memoized, so it is re-checked every time");

    execFileSync("git", ["-C", first.worktree.path, "switch", first.worktree.branch]);
    assert.equal(await counted(meta()), null, "so a repair is seen on the very next request");

    // The requests this memo exists for overlap, so a burst can arrive entirely before the first
    // proof returns. Hold one open and confirm the others join it instead of each proving again.
    const prover = manager as unknown as {
      proveRegisteredWorktree: (...args: unknown[]) => Promise<unknown>;
    };
    const real = prover.proveRegisteredWorktree.bind(manager);
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    prover.proveRegisteredWorktree = async (...args: unknown[]) => {
      started++;
      await gate;
      return real(...args);
    };
    internals.verifiedWorktreeRoots.delete("s_memo");
    const burst = [meta(), meta(), meta()].map((snapshot) => manager!.sessionWorktreeRootFailure(snapshot));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(started, 1, "three overlapping requests start one proof between them");
    release();
    assert.deepEqual(await Promise.all(burst), [null, null, null], "and every one of them is answered");
    assert.equal(started, 1, "with no second proof started behind the first");
    void second;
  } finally {
    manager?.shutdownAll();
    rmSync(root, { recursive: true, force: true });
  }
});
