import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { releaseDecisionPayloadBytes, type ReleaseDecisionSnapshot } from "@wollipog/protocol";
import type { GhOutcome } from "./campaign-forge-status.js";
import { executeTemporaryBranch, executeBranchDeletion, executeCiRerun, executeReleaseDecision, inspectCiRerunJob, executePullRequestEnqueue, observePullRequestMerge, observePullRequestRetirement, observeIssuePublication } from "./forge-decision-action.js";

const HEAD = "a".repeat(40);
const MERGE = "c".repeat(40);
const ok = (stdout = ""): GhOutcome => ({ stdout, stderr: "", code: null, timedOut: false });
const failed = (stderr: string, code: number | string = 1, timedOut = false): GhOutcome => ({ stdout: "", stderr, code, timedOut });

const RELEASE_REPO = "picoduck/wollipog";
const releaseTarget = { repository: RELEASE_REPO, tag: "v1.2.3", commitSha: HEAD, releasePayloadDigest: "" };
const releaseAsset = { id: 4, name: "bundle.zip", size: 120, digest: `sha256:${"b".repeat(64)}` };
function signedTarget<T extends ReleaseDecisionSnapshot>(target: T): T {
  return { ...target, releasePayloadDigest: createHash("sha256").update(releaseDecisionPayloadBytes(target)).digest("hex") };
}
const { category: _tag, ...tagTarget } = signedTarget({ ...releaseTarget, category: "release_tag" });
const { category: _publish, ...publishTarget } = signedTarget({ ...releaseTarget, category: "release_publish",
  releaseId: 42, releasePayload: { name: "Wollipog v1.2.3", body: "Reviewed notes.", assets: [releaseAsset],
    draft: { name: "Draft", body: null, targetCommitish: "main" },
    previousStable: { id: 40, tag: "v1.2.2" }, workflow: { runId: 33, attempt: 1 } } });
const github = (body: unknown) => ok(JSON.stringify(body));

function releaseForge(options: {
  ref?: Record<string, unknown> | null; compareBase?: string; draft?: object; assets?: unknown[];
  latest?: object; run?: object; write?: GhOutcome;
} = {}) {
  let fenced = false;
  const writes: { method: string; endpoint: string; payload: unknown }[] = [];
  const reads: string[] = [];
  return {
    writes, reads,
    fence: { begin: () => !fenced && (fenced = true), release: () => { fenced = false; } },
    gh: async (args: string[], _signal?: AbortSignal, stdin?: string) => {
      assert.ok(args.includes("github.com"));
      if (stdin !== undefined) {
        const [method, endpoint] = args.slice(args.indexOf("--method") + 1);
        const payload = JSON.parse(stdin);
        writes.push({ method: method!, endpoint: endpoint!, payload });
        return options.write ?? (method === "POST"
          ? github({ ref: payload.ref, object: { type: "commit", sha: payload.sha } })
          : github({ ...payload, id: 42, published_at: "2026-11-20T00:00:00Z" }));
      }
      const path = args[1] === "graphql" ? "graphql" : args.at(-1)!;
      reads.push(path);
      if (path === "graphql") return github({ data: { repository: {
        nameWithOwner: RELEASE_REPO, ref: options.ref ?? null, defaultBranchRef: { target: { oid: MERGE } },
      } } });
      if (path.includes("/compare/")) return github({ status: "ahead", behind_by: 0,
        merge_base_commit: { sha: options.compareBase ?? HEAD } });
      if (path.endsWith("/releases/latest")) return github({ id: 40, tag_name: "v1.2.2", draft: false, prerelease: false, ...options.latest });
      if (path.includes("/assets?")) return github(options.assets ?? [releaseAsset]);
      if (path.endsWith("/releases/42")) return github({ id: 42, tag_name: "v1.2.3", draft: true, prerelease: false,
        name: "Draft", body: null, target_commitish: "main", ...options.draft });
      if (path.endsWith("/actions/runs/33")) return github({ id: 33, run_attempt: 1, head_sha: HEAD, head_branch: "v1.2.3",
        repository: { full_name: RELEASE_REPO }, status: "completed", conclusion: "success", ...options.run });
      throw new Error(`unexpected forge read ${path}`);
    },
  };
}

const releaseRefOn = (sha: string) => ({ target: { __typename: "Commit", oid: sha } });
test("typed release writes create only the absent tag and publish only the exact draft", async () => {
  const tagging = releaseForge();
  assert.equal((await executeReleaseDecision({ kind: "release_tag", ...tagTarget }, tagging.gh, tagging.fence)).outcome, "release_tagged");
  assert.equal(tagging.reads.length, 3);
  assert.deepEqual(tagging.writes, [{ method: "POST", endpoint: `repos/${RELEASE_REPO}/git/refs`,
    payload: { ref: "refs/tags/v1.2.3", sha: HEAD } }]);
  const publishing = releaseForge({ ref: releaseRefOn(HEAD) });
  assert.equal((await executeReleaseDecision({ kind: "release_publish", ...publishTarget }, publishing.gh, publishing.fence)).outcome, "release_published");
  assert.deepEqual(publishing.writes, [{ method: "PATCH", endpoint: `repos/${RELEASE_REPO}/releases/42`,
    payload: { tag_name: "v1.2.3", target_commitish: HEAD, name: "Wollipog v1.2.3", body: "Reviewed notes.",
      draft: false, prerelease: false, make_latest: "true" } }]);
});

test("typed release writes fail closed on changed tag, commit, payload, assets or workflow", async () => {
  for (const options of [{ ref: releaseRefOn(HEAD) }, { compareBase: MERGE }]) {
    const f = releaseForge(options);
    assert.equal((await executeReleaseDecision({ kind: "release_tag", ...tagTarget }, f.gh, f.fence)).refusal?.reason, "release_target_mismatch");
    assert.deepEqual(f.writes, []);
  }
  for (const options of [{ ref: releaseRefOn(MERGE) }, { draft: { id: 41 } }, { draft: { body: "Replaced" } },
    { draft: { draft: false } }, { assets: [] }, { run: { run_attempt: 2 } }, { latest: { id: 43 } }]) {
    const f = releaseForge({ ref: releaseRefOn(HEAD), ...options });
    assert.equal((await executeReleaseDecision({ kind: "release_publish", ...publishTarget }, f.gh, f.fence)).refusal?.reason,
      "release_target_mismatch", JSON.stringify(options));
    assert.deepEqual(f.writes, []);
  }
  const f = releaseForge({ ref: releaseRefOn(HEAD) });
  assert.equal((await executeReleaseDecision({ kind: "release_publish", ...publishTarget,
    releasePayload: { ...publishTarget.releasePayload, body: "Different notes" } }, f.gh, f.fence)).refusal?.reason, "release_target_mismatch");
  assert.deepEqual(f.reads, []);
});

test("uncertain release writes keep the fence and cannot be replayed", async () => {
  const f = releaseForge({ ref: releaseRefOn(HEAD), write: failed("timeout", 1, true) });
  const action = { kind: "release_publish" as const, ...publishTarget };
  assert.equal((await executeReleaseDecision(action, f.gh, f.fence)).outcome, "uncertain");
  assert.equal((await executeReleaseDecision(action, f.gh, f.fence)).outcome, "uncertain");
  assert.equal(f.writes.length, 1);
});

const ciRerun = { kind: "ci_rerun" as const, repository: "picoduck/wollipog", runId: 200, jobId: 300, headSha: HEAD, attempt: 2 };
const ciRunPath = "repos/picoduck/wollipog/actions/runs/200";
const ciJobPath = "repos/picoduck/wollipog/actions/jobs/300";

function ciForge({ run, job, written = ok("HTTP/2.0 201 Created\r\n"), fenced = false }: {
  run?: object; job?: object; written?: GhOutcome; fenced?: boolean;
} = {}) {
  const calls: string[] = [];
  const gh = async (args: string[]) => {
    const path = args.at(-1)!;
    assert.ok(args.includes("github.com"));
    const method = args[args.indexOf("--method") + 1];
    calls.push(`${method} ${path}`);
    if (method === "POST") return written;
    if (path === ciJobPath) return ok(JSON.stringify({ id: 300, run_id: 200, run_attempt: 2, head_sha: HEAD,
      status: "completed", html_url: "https://github.com/picoduck/wollipog/actions/runs/200/job/300", ...job }));
    assert.equal(path, ciRunPath);
    return ok(JSON.stringify({ id: 200, run_attempt: 2, head_sha: HEAD, status: "completed",
      repository: { full_name: "Picoduck/Wollipog" }, ...run }));
  };
  return { gh, calls, fence: { begin: () => {
    if (fenced) return false;
    fenced = true;
    return true;
  }, release: () => { fenced = false; } } };
}

test("a CI rerun reads and writes only the approved GitHub run or job", async () => {
  const job = ciForge();
  assert.deepEqual(await executeCiRerun(ciRerun, job.gh, job.fence), { outcome: "rerun_requested" });
  assert.deepEqual(job.calls, [`GET ${ciJobPath}`, `GET ${ciRunPath}`, `POST ${ciJobPath}/rerun`]);
  const run = ciForge();
  const { jobId: _jobId, ...wholeRun } = ciRerun;
  assert.deepEqual(await executeCiRerun(wholeRun, run.gh, run.fence), { outcome: "rerun_requested" });
  assert.deepEqual(run.calls, [`GET ${ciRunPath}`, `POST ${ciRunPath}/rerun`]);
});

test("a changed CI run, head, attempt, repository or job membership makes no write", async () => {
  for (const change of [{ run: { id: 201 } }, { run: { head_sha: MERGE } }, { run: { run_attempt: 3 } },
    { run: { repository: { full_name: "someone/else" } } }, { job: { id: 301 } }, { job: { run_id: 201 } },
    { job: { run_attempt: 1 } }, { job: { head_sha: MERGE } }]) {
    const f = ciForge(change);
    const result = await executeCiRerun(ciRerun, f.gh, f.fence);
    assert.equal(result.refusal?.reason, "ci_target_mismatch", JSON.stringify(change));
    assert.ok(f.calls.every((call) => call.startsWith("GET")));
  }
});

test("a CI job's display name is accepted from the exact GitHub job through a read-only request", async () => {
  const action = { ...ciRerun, kind: "ci_rerun_inspect_job" as const };
  const exact = ciForge({ job: { name: "Build and Bundle" } });
  assert.deepEqual(await inspectCiRerunJob(action, exact.gh), { outcome: "ci_job_inspected", jobName: "Build and Bundle" });
  assert.deepEqual(exact.calls, [`GET ${ciJobPath}`]);
  const wrong = ciForge({ job: { run_id: 201, name: "Different Run" } });
  assert.equal((await inspectCiRerunJob(action, wrong.gh)).refusal?.reason, "ci_target_mismatch");
});

test("an ambiguous CI rerun leaves the write fenced and a definite refusal releases it", async () => {
  const unknown = ciForge({ written: failed("timeout", 1, true) });
  assert.equal((await executeCiRerun(ciRerun, unknown.gh, unknown.fence)).outcome, "uncertain");
  assert.equal((await executeCiRerun(ciRerun, unknown.gh, unknown.fence)).outcome, "uncertain");
  assert.equal(unknown.calls.filter((call) => call.startsWith("POST")).length, 1);
  const refused = ciForge({ written: { ...failed("HTTP 403"), stdout: "HTTP/2.0 403 Forbidden\r\n" } });
  assert.equal((await executeCiRerun(ciRerun, refused.gh, refused.fence)).refusal?.reason, "forge_refused");
  assert.equal(refused.fence.begin(), true);
});

function temporaryForge(overrides: { tip?: string | null; heads?: number; bases?: number; contained?: boolean;
  mutation?: GhOutcome; freshTip?: string; freshDefault?: string } = {}) {
  const calls: string[][] = [];
  let reads = 0;
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args.some((value) => value.includes("updateRefs"))) return overrides.mutation ?? ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } }));
    if (args.some((value) => value.includes("/compare/"))) return ok(JSON.stringify({ status: "ahead", behind_by: 0,
      merge_base_commit: { sha: overrides.contained === false ? MERGE : HEAD } }));
    reads++;
    const tip = reads > 1 && overrides.freshTip !== undefined ? overrides.freshTip : overrides.tip === undefined ? HEAD : overrides.tip;
    return ok(JSON.stringify({ data: { repository: { id: "R_1", nameWithOwner: "picoduck/wollipog",
      defaultBranchRef: { name: "main", target: { oid: reads > 1 && overrides.freshDefault ? overrides.freshDefault : MERGE } },
      ref: tip === null ? null : { target: { oid: tip } }, heads: { totalCount: overrides.heads ?? 0 }, bases: { totalCount: overrides.bases ?? 0 } } } }));
  };
  return { gh, calls, writes: () => calls.filter((args) => args.some((value) => value.includes("updateRefs"))) };
}

const temporary = { kind: "temporary_branch_deletion" as const, repository: "picoduck/wollipog", branch: "temporary/check", headSha: HEAD };
test("temporary publication is create-only even when an existing ref has the requested tip (#4535)", async () => {
  const create = { ...temporary, kind: "temporary_branch_create" as const };
  const existing = temporaryForge();
  assert.equal((await executeTemporaryBranch(create, existing.gh)).outcome, "refused");
  assert.equal(existing.writes().length, 0);
  const fresh = temporaryForge({ tip: null });
  assert.deepEqual(await executeTemporaryBranch(create, fresh.gh), { outcome: "published",
    temporaryBranchProof: { defaultBranch: "main", defaultHeadSha: MERGE } });
  assert.equal(fresh.writes().length, 1);
  assert.ok(fresh.writes()[0]!.includes(`before=${"0".repeat(40)}`));
  assert.ok(fresh.writes()[0]!.includes(`after=${HEAD}`));
  const unknown = temporaryForge({ tip: null, mutation: failed("timeout", 1, true) });
  assert.deepEqual(await executeTemporaryBranch(create, unknown.gh), { outcome: "uncertain" });
  assert.equal(unknown.writes().length, 1, "no matching-ref readback can assert creation");
});

test("temporary deletion requires exact tip, current default containment, and no open head or base PR (#4535)", async () => {
  for (const override of [{ tip: MERGE }, { heads: 1 }, { bases: 1 }, { contained: false },
    { freshTip: MERGE }, { freshDefault: "d".repeat(40) }]) {
    const f = temporaryForge(override);
    assert.equal((await executeTemporaryBranch(temporary, f.gh)).outcome, "refused", JSON.stringify(override));
    assert.equal(f.writes().length, 0);
  }
  const f = temporaryForge();
  assert.deepEqual(await executeTemporaryBranch(temporary, f.gh), { outcome: "deleted" });
  assert.equal(f.writes().length, 1);
  assert.ok(f.writes()[0]!.includes(`before=${HEAD}`));
  assert.ok(f.writes()[0]!.includes(`after=${"0".repeat(40)}`));
  const raced = temporaryForge({ mutation: failed("compare-and-delete refused") });
  assert.deepEqual(await executeTemporaryBranch(temporary, raced.gh), { outcome: "uncertain" });
  assert.ok(raced.writes()[0]!.includes(`before=${HEAD}`), "a moved tip during mutation is protected by GitHub's CAS");
});

test("publication observation pins a known creation receipt and never substitutes a copied issue (#4537)", async () => {
  const action = { kind: "issue_publication_observe" as const, repository: "picoduck/wollipog", title: "Exact Title", body: "Exact Body", issue: 77 };
  const calls: string[][] = [];
  const row = (number: number) => JSON.stringify({ number, html_url: `https://github.com/picoduck/wollipog/issues/${number}`,
    title: action.title, body: action.body });
  const observed = await observeIssuePublication(action, async (args) => { calls.push(args); return ok(row(77)); });
  assert.deepEqual(observed, { outcome: "already_published", issue: 77 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.at(-1), "repos/picoduck/wollipog/issues/77");
  assert.deepEqual(await observeIssuePublication(action, async () => ok(row(78))), { outcome: "uncertain" });
  assert.deepEqual(await observeIssuePublication(action, async () => failed("HTTP 404")), { outcome: "uncertain" });
  assert.deepEqual(await observeIssuePublication({ ...action, issue: -1 }, async () => { throw new Error("invalid issue must never reach gh"); }), { outcome: "uncertain" });
});

const deletion = { kind: "branch_deletion" as const, repository: "picoduck/wollipog", branch: "agent/s_child",
  pullRequest: 4067, headSha: HEAD, mergeCommitSha: MERGE };

function repository(overrides: { pr?: Record<string, unknown>; ref?: unknown; dependents?: number } = {}) {
  return JSON.stringify({ data: { repository: { id: "R_1", nameWithOwner: "picoduck/wollipog",
    pullRequest: { number: 4067, state: "MERGED", headRefName: "agent/s_child", headRefOid: HEAD, isCrossRepository: false,
      mergeCommit: { oid: MERGE }, ...overrides.pr },
    ref: overrides.ref === undefined ? { target: { oid: HEAD } } : overrides.ref,
    pullRequests: { totalCount: overrides.dependents ?? 0 } } } });
}

const refAfter = (ref: unknown) => JSON.stringify({ data: { repository: { nameWithOwner: "picoduck/wollipog", ref } } });

/** A fake `gh`: the full read, the `updateRefs` mutation, and the re-read after a refused update. */
function forge(read: string | GhOutcome, mutation: GhOutcome = ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
  reread: GhOutcome = ok(refAfter({ target: { oid: HEAD } }))) {
  const calls: string[][] = [];
  return {
    calls,
    gh: async (args: string[]) => {
      calls.push(args);
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      if (query.includes("updateRefs")) return mutation;
      if (query.includes("pullRequests(states")) return typeof read === "string" ? ok(read) : read;
      return reread;
    },
  };
}
const mutations = (calls: string[][]) => calls.filter((args) => args.some((arg) => arg.includes("updateRefs")));

test("a merged branch whose tip is the approved head is deleted by a compare-and-delete pinned to that head (#4067)", async () => {
  const f = forge(repository());
  assert.deepEqual(await executeBranchDeletion(deletion, f.gh), { outcome: "deleted" });
  const [mutation] = mutations(f.calls);
  assert.ok(mutation, "one updateRefs call");
  for (const field of ["repositoryId=R_1", "ref=refs/heads/agent/s_child", `before=${HEAD}`, `after=${"0".repeat(40)}`]) {
    assert.ok(mutation.includes(field), field);
  }
  assert.ok(f.calls.every((args) => args[0] === "api"), "only gh api against the explicit repository; no git");
});

test("a deletion is refused, and nothing is deleted, when the tip moved or a dependent pull request is open (#4067)", async () => {
  const moved = forge(repository({ ref: { target: { oid: "f".repeat(40) } } }));
  assert.equal((await executeBranchDeletion(deletion, moved.gh)).refusal?.reason, "tip_moved");
  assert.equal(mutations(moved.calls).length, 0);

  const dependent = forge(repository({ dependents: 1 }));
  assert.equal((await executeBranchDeletion(deletion, dependent.gh)).refusal?.reason, "dependent_pull_request_open");
  assert.equal(mutations(dependent.calls).length, 0);

  // GitHub applies beforeOid: a tip that moves after the read refuses the update itself.
  const raced = forge(repository(), failed("GraphQL: A ref update failed"), ok(refAfter({ target: { oid: "f".repeat(40) } })));
  assert.equal((await executeBranchDeletion(deletion, raced.gh)).refusal?.reason, "tip_moved");

  for (const pr of [{ state: "OPEN" }, { headRefOid: "f".repeat(40) }, { headRefName: "other" }, { isCrossRepository: true },
    { mergeCommit: { oid: "d".repeat(40) } }]) {
    const mismatch = forge(repository({ pr }));
    assert.equal((await executeBranchDeletion(deletion, mismatch.gh)).refusal?.reason, "pull_request_mismatch", JSON.stringify(pr));
    assert.equal(mutations(mismatch.calls).length, 0);
  }
});

test("an already deleted branch, an unreachable forge, or a protected branch change nothing (#4067)", async () => {
  const gone = forge(repository({ ref: null }));
  assert.deepEqual(await executeBranchDeletion(deletion, gone.gh), { outcome: "already_deleted" });
  assert.equal(mutations(gone.calls).length, 0);

  const offline = forge(failed("error connecting to api.github.com"));
  assert.equal((await executeBranchDeletion(deletion, offline.gh)).refusal?.reason, "forge_unavailable");

  const protectedBranch = forge(repository(), failed("GraphQL: Cannot delete this protected ref"));
  assert.equal((await executeBranchDeletion(deletion, protectedBranch.gh)).refusal?.reason, "forge_refused");

  const deletedMeanwhile = forge(repository(), failed("GraphQL: A ref update failed"), ok(refAfter(null)));
  assert.deepEqual(await executeBranchDeletion(deletion, deletedMeanwhile.gh), { outcome: "already_deleted" });

  const slow = forge(repository(), failed("", "SIGKILL", true));
  assert.deepEqual(await executeBranchDeletion(deletion, slow.gh), { outcome: "uncertain" });

  const unsafe = forge(repository());
  assert.equal((await executeBranchDeletion({ ...deletion, branch: "--delete" }, unsafe.gh)).refusal?.reason, "pull_request_mismatch");
  assert.equal(unsafe.calls.length, 0, "an unsafe ref is never put in a command");
});

const enqueue = { kind: "pr_merge_enqueue" as const, repository: "picoduck/wollipog", pullRequest: 4067, headSha: HEAD };
const pullRequest = (pr: Record<string, unknown>) => JSON.stringify({ data: { repository: { nameWithOwner: "picoduck/wollipog",
  pullRequest: { number: 4067, state: "OPEN", headRefOid: HEAD, mergeQueueEntry: null, ...pr } } } });

test("an approved enqueue runs the canonical pinned command, never --delete-branch (#4067)", async () => {
  const calls: string[][] = [];
  const gh = async (args: string[]) => { calls.push(args); return args[0] === "api" ? ok(pullRequest({})) : ok(); };
  assert.deepEqual(await executePullRequestEnqueue(enqueue, gh), { outcome: "enqueued" });
  assert.deepEqual(calls.at(-1), ["pr", "merge", "https://github.com/picoduck/wollipog/pull/4067", "--squash", "--match-head-commit", HEAD]);
  assert.ok(!calls.flat().includes("--delete-branch"));
});

test("an enqueue already in effect is reported, and a stale or refused one runs nothing more (#4067)", async () => {
  const answer = (pr: Record<string, unknown>, merge: GhOutcome = ok()) => {
    const calls: string[][] = [];
    return { calls, gh: async (args: string[]) => { calls.push(args); return args[0] === "api" ? ok(pullRequest(pr)) : merge; } };
  };
  const queued = answer({ mergeQueueEntry: { state: "QUEUED" } });
  assert.deepEqual(await executePullRequestEnqueue(enqueue, queued.gh), { outcome: "already_queued" });
  assert.equal(queued.calls.length, 1);
  const merged = answer({ state: "MERGED" });
  assert.deepEqual(await executePullRequestEnqueue(enqueue, merged.gh), { outcome: "already_merged" });
  const moved = answer({ headRefOid: "f".repeat(40) });
  assert.equal((await executePullRequestEnqueue(enqueue, moved.gh)).refusal?.reason, "pull_request_mismatch");
  assert.equal(moved.calls.length, 1);
  const closed = answer({ state: "CLOSED" });
  assert.equal((await executePullRequestEnqueue(enqueue, closed.gh)).refusal?.reason, "pull_request_mismatch");
  const unmergeable = answer({}, failed("GraphQL: Pull request is not mergeable"));
  assert.equal((await executePullRequestEnqueue(enqueue, unmergeable.gh)).refusal?.reason, "forge_refused");
  const signedOut = answer({}, failed("To get started with GitHub CLI, please run:  gh auth login", 4));
  assert.equal((await executePullRequestEnqueue(enqueue, signedOut.gh)).refusal?.reason, "forge_unavailable");
  const timedOut = answer({}, failed("", "SIGKILL", true));
  assert.deepEqual(await executePullRequestEnqueue(enqueue, timedOut.gh), { outcome: "uncertain" });
  // A transport failure may follow an accepted enqueue: uncertain, never a retryable refusal.
  for (const stderr of ["Post \"https://api.github.com/graphql\": read tcp: connection reset by peer", "HTTP 502: Bad Gateway",
    "something unexpected happened"]) {
    const ambiguous = answer({}, failed(stderr));
    assert.deepEqual(await executePullRequestEnqueue(enqueue, ambiguous.gh), { outcome: "uncertain" }, stderr);
  }
  const limited = answer({}, failed("GraphQL: API rate limit exceeded"));
  assert.equal((await executePullRequestEnqueue(enqueue, limited.gh)).refusal?.reason, "forge_unavailable");
});

test("a reconciliation read reports the merge and never enqueues (#4067)", async () => {
  const read = (pr: Record<string, unknown>) => {
    const calls: string[][] = [];
    return { calls, gh: async (args: string[]) => { calls.push(args); return args[0] === "api" ? ok(pullRequest(pr)) : ok(); } };
  };
  const observe = { kind: "pr_merge_observe" as const, repository: enqueue.repository, pullRequest: enqueue.pullRequest,
    headSha: enqueue.headSha };
  const merged = read({ state: "MERGED" });
  assert.deepEqual(await observePullRequestMerge(observe, merged.gh), { outcome: "already_merged" });
  const otherHead = read({ state: "MERGED", headRefOid: "f".repeat(40) });
  assert.equal((await observePullRequestMerge(observe, otherHead.gh)).refusal?.reason, "pull_request_mismatch",
    "only the exact approved head counts as merged");
  const open = read({});
  assert.equal((await observePullRequestMerge(observe, open.gh)).refusal?.reason, "pull_request_mismatch");
  const queued = read({ mergeQueueEntry: { state: "QUEUED" } });
  assert.equal((await observePullRequestMerge(observe, queued.gh)).refusal?.reason, "pull_request_mismatch",
    "queued is not merged");
  for (const { calls } of [merged, otherHead, open, queued]) {
    assert.deepEqual(calls.map((args) => args[0]), ["api"], "one read, and no gh pr merge");
  }
});


test("retirement observes only an open unqueued approved head and never writes (#4533)", async () => {
  const action = { ...enqueue, kind: "pr_merge_retirement_observe" as const };
  for (const [pr, accepted] of [
    [{}, true], [{ state: "MERGED" }, false], [{ state: "CLOSED" }, false],
    [{ mergeQueueEntry: { state: "QUEUED" } }, false], [{ headRefOid: "f".repeat(40) }, false],
    [{ mergeQueueEntry: undefined }, false],
  ] as const) {
    const calls: string[][] = [];
    const result = await observePullRequestRetirement(action, async args => {
      calls.push(args); return ok(pullRequest(pr));
    });
    assert.equal(result.outcome === "open_unqueued", accepted, JSON.stringify(pr));
    assert.deepEqual(calls.map(args => args[0]), ["api"]);
  }
  assert.equal((await observePullRequestRetirement(action, async () => failed("not authenticated", 4))).outcome, "refused");
  assert.equal((await observePullRequestRetirement(action, async () => ok("malformed"))).outcome, "refused");
});

test("legacy observation keeps the first valid issue while a bound publisher needs a unique match (#5353)", async () => {
  const action = { kind: "issue_publication_observe" as const, repository: "picoduck/wollipog", title: "Exact Title", body: "Exact Body" };
  const user = { login: "fixture", id: 42 };
  const rows = [77, 76].map(number => ({ number, html_url: `https://github.com/picoduck/wollipog/issues/${number}`,
    title: action.title, body: action.body, user, labels: [] }));
  const read = async (args: string[]) => ok(JSON.stringify(args.at(-1) === "user" ? user : rows));
  assert.deepEqual(await observeIssuePublication(action, read), { outcome: "already_published", issue: 77 });
  assert.deepEqual(await observeIssuePublication({ ...action, publisher: { login: user.login, accountId: user.id }, labels: [] }, read),
    { outcome: "uncertain" });
});
