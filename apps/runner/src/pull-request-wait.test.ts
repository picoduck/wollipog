/**
 * Pull request wait (#3081): required checks come from the base branch's rules, an unreported
 * required check is pending, and every outcome returns one bounded summary. `gh` and the clock are
 * stubbed, so no test touches GitHub or sleeps.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { GhOutcome, GhRunner } from "./campaign-forge-status.js";
import { runContextCommand } from "./context-command.js";
import {
  evaluateCommitChecks,
  parsePullRequestRef,
  PULL_REQUEST_CONTEXTS_QUERY,
  PULL_REQUEST_WAIT_QUERY,
  requiredCheckNames,
  waitForPullRequest,
  type PullRequestWaitDeps,
} from "./pull-request-wait.js";

const HEAD = "44579c6c25235598f1a28f8ccb0449cb8dbbc810";
const OTHER_HEAD = "55579c6c25235598f1a28f8ccb0449cb8dbbc811";
const GROUP = "66679c6c25235598f1a28f8ccb0449cb8dbbc812";
const REBUILT = "77779c6c25235598f1a28f8ccb0449cb8dbbc813";
const MERGE = "dd08b41b0000000000000000000000000000beef";
const AGGREGATOR = "Typecheck, Test & Sidecar Bundle";

function run(name: string, conclusion: string | null, extra: Record<string, unknown> = {}) {
  return {
    __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion,
    startedAt: "2026-10-12T10:00:00Z", detailsUrl: `https://github.com/o/r/actions/runs/1/job/${encodeURIComponent(name)}`,
    checkSuite: { databaseId: 100 }, isRequired: false, ...extra,
  };
}

function rollup(nodes: unknown[], hasNextPage = false) {
  return { contexts: { pageInfo: { hasNextPage }, nodes } };
}

function pr(overrides: Record<string, unknown> = {}, nodes: unknown[] = []) {
  return {
    data: {
      repository: {
        defaultBranchRef: { name: "main" },
        pullRequest: {
          url: "https://github.com/o/r/pull/7", state: "OPEN", isDraft: false, headRefOid: HEAD, baseRefName: "main",
          mergeStateStatus: "BLOCKED", mergeCommit: null, mergeQueueEntry: null,
          commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: rollup(nodes) } }] },
          ...overrides,
        },
      },
    },
  };
}

const ok = (value: unknown): GhOutcome => ({ stdout: JSON.stringify(value), stderr: "", code: null, timedOut: false });
const failed = (stderr: string, code: number | string = 1): GhOutcome => ({ stdout: "", stderr, code, timedOut: false });

const RULESET = [{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: AGGREGATOR }] } }];

const READY_AT = "2026-10-12T09:00:00Z";
const RUN_AT = "2026-10-12T10:00:00Z";
function admission(readyAt = READY_AT) {
  return { createdAt: "2026-10-11T10:00:00Z", timelineItems: { nodes: [{ createdAt: readyAt }] } };
}
function provenance(checkId = 200) {
  return { databaseId: checkId, checkSuite: { databaseId: 100, app: { databaseId: 15368 } } };
}
function actionRuns(overrides: Record<string, unknown> = {}, additional: Record<string, unknown>[] = []) {
  return { total_count: 1 + additional.length, workflow_runs: [{
    id: 20, workflow_id: 30, check_suite_id: 100, head_sha: HEAD, event: "pull_request", run_attempt: 1,
    created_at: RUN_AT, status: "completed", ...overrides,
  }, ...additional.map((run, index) => ({ check_suite_id: 101 + index, ...run }))] };
}

/** A scripted `gh`: each GraphQL read takes the next entry (the last one repeats). */
function fakeGh(reads: GhOutcome[], options: { rules?: GhOutcome; branch?: GhOutcome; pages?: GhOutcome[]; runs?: GhOutcome; jobs?: GhOutcome; check?: GhOutcome } = {}) {
  const calls: string[][] = [];
  let index = 0;
  let page = 0;
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (args.includes(`query=${PULL_REQUEST_CONTEXTS_QUERY}`)) return options.pages![Math.min(page++, options.pages!.length - 1)]!;
    if (args.includes("graphql")) return reads[Math.min(index++, reads.length - 1)]!;
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.includes("/check-runs/")) return options.check ?? ok({
      id: Number(path.split("/").at(-1)), head_sha: HEAD, name: options.rules ? "Conditional CI" : AGGREGATOR,
      status: "completed", conclusion: "skipped", check_suite: { id: 100 },
    });
    if (path.includes("/attempts/")) return options.jobs ?? ok({ total_count: 1, jobs: [{
      name: options.rules ? "Conditional CI" : AGGREGATOR, check_run_url: "https://api.github.com/repos/o/r/check-runs/200", run_attempt: 1, status: "completed", conclusion: "skipped",
    }] });
    if (path.includes("/actions/runs?")) return options.runs ?? ok(actionRuns());
    if (path.includes("/rules/branches/")) return options.rules ?? ok(RULESET);
    if (path.includes("/branches/")) return options.branch ?? ok({ name: "main", protected: true, protection: { enabled: true } });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls, graphqlCalls: () => calls.filter((args) => args.includes("graphql")).length };
}

function clock(): Required<Pick<PullRequestWaitDeps, "now" | "sleep">> & { sleeps: number[] } {
  let time = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (milliseconds) => { sleeps.push(milliseconds); time += milliseconds; },
  };
}

test("an unreported required check is pending, then passing returns checks_passed", async () => {
  const fake = fakeGh([
    ok(pr({}, [run("Lint", "SUCCESS")])),
    ok(pr({}, [run("Lint", "SUCCESS"), run(AGGREGATOR, null)])),
    ok(pr({ mergeStateStatus: "CLEAN" }, [run("Lint", "SUCCESS"), run(AGGREGATOR, "SUCCESS")])),
  ]);
  const time = clock();
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: fake.gh, ...time });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.polls, 3);
  assert.deepEqual(time.sleeps, [30_000, 30_000]);
  assert.deepEqual(result.summary.requiredCheckNames, [AGGREGATOR]);
  assert.deepEqual(result.summary.checks.required.map(({ name, state, reported }) => ({ name, state, reported })),
    [{ name: AGGREGATOR, state: "passed", reported: true }]);
  assert.deepEqual(result.summary.checks.other, { passed: 1, failed: 0, pending: 0 });
  // The rules are read once per base, not once per poll.
  assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/rules/branches/"))).length, 1);
});

for (const conclusion of ["SUCCESS", "FAILURE"]) {
  test(`draft → ready on the same head waits past the skipped aggregator for admitted ${conclusion}`, async () => {
    // The draft run already completed; ready_for_review admits new jobs on this same HEAD,
    // but its required aggregator does not exist until its dependencies finish.
    const skipped = run(AGGREGATOR, "SKIPPED", { databaseId: 10, isRequired: true });
    const browser = run("Browser End-to-End Tests", null, { databaseId: 11 });
    const fake = fakeGh([
      ok(pr({}, [skipped, browser])),
      ok(pr({}, [skipped, browser, run(AGGREGATOR, null, { databaseId: 12, status: "QUEUED", startedAt: null })])),
      ok(pr({}, [skipped, run("Browser End-to-End Tests", conclusion, { databaseId: 11 }),
        run(AGGREGATOR, conclusion, { databaseId: 12 })])),
    ]);
    const time = clock();
    const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD, timeoutMs: 600_000 },
      { gh: fake.gh, ...time });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, conclusion === "SUCCESS" ? "checks_passed" : "checks_failed");
    assert.equal(result.summary.polls, 3, "the skipped draft aggregator must not certify the admitted run");
    assert.deepEqual(time.sleeps, [30_000, 30_000]);
    assert.equal(result.summary.headSha, HEAD);
    assert.equal(result.summary.checks.required[0]!.state, conclusion === "SUCCESS" ? "passed" : "failed");
  });
}

test("a current admitted required skip passes behind an outstanding review", async () => {
  const fake = fakeGh([ok(pr({ reviewDecision: "REVIEW_REQUIRED", ...admission() }, [
    run("Conditional CI", "SKIPPED", { isRequired: true, ...provenance() }),
  ]))], { rules: ok([{ type: "pull_request" }, { type: "required_status_checks", parameters: {
    required_status_checks: [{ context: "Conditional CI" }],
  } }]), runs: ok(actionRuns()) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD, timeoutMs: 1_000 },
    { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.merged, false);
  assert.equal(result.summary.mergeStateStatus, "BLOCKED");
  assert.deepEqual(result.summary.checks.required, [{ name: "Conditional CI", state: "passed", reported: true }]);
  assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs"))).length, 2);
});

test("a PR that was never a draft uses creation as its admission boundary", async () => {
  const fake = fakeGh([ok(pr({ createdAt: READY_AT, timelineItems: { nodes: [] } }, [
    run(AGGREGATOR, "SKIPPED", provenance()),
  ]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
});

test("required skip job identity accepts canonical repository casing and redirects", async () => {
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance())]))], {
    jobs: ok({ total_count: 1, jobs: [{ name: AGGREGATOR, run_attempt: 1,
      check_run_url: "https://api.github.com/repos/canonical-owner/renamed-repo/check-runs/200",
      status: "completed", conclusion: "skipped" }] }),
  });
  const result = await waitForPullRequest({ repository: "O/R", number: 7, timeoutMs: 1_000 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
});

test("a completed rerun skip must belong to the exact current attempt", async () => {
  const metadata = provenance();
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", metadata)]))], {
    runs: ok(actionRuns({ run_attempt: 2 })),
    jobs: ok({ total_count: 1, jobs: [{ name: AGGREGATOR, run_attempt: 2,
      check_run_url: "https://api.github.com/repos/o/r/check-runs/200", status: "completed", conclusion: "skipped" }] }),
  });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.ok(fake.calls.some((args) => args.some((arg) => arg.includes("/attempts/2/jobs"))));
});

for (const [label, overrides] of [
  ["missing timeline", { createdAt: READY_AT }],
  ["missing creation and empty timeline", { timelineItems: { nodes: [] } }],
  ["malformed ready event", { ...admission(), timelineItems: { nodes: [null] } }],
  ["currently draft PR", { ...admission(), isDraft: true }],
] as const) {
  test(`required skip stays pending with ${label}`, async () => {
    const fake = fakeGh([ok(pr(overrides, [run(AGGREGATOR, "SKIPPED", provenance())]))]);
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
    assert.equal(fake.calls.some((args) => args.some((arg) => arg.includes("/actions/runs"))), false);
  });
}

for (const [label, jobs] of [
  ["old job absent from current attempt", ok({ total_count: 0, jobs: [] })],
  ["wrong job attempt", ok({ total_count: 1, jobs: [{ name: AGGREGATOR, run_attempt: 2,
    check_run_url: "https://api.github.com/repos/o/r/check-runs/200", status: "completed", conclusion: "skipped" }] })],
  ["incomplete jobs list", ok({ total_count: 101, jobs: [] })],
  ["unreadable jobs", failed("gh: Forbidden (HTTP 403)")],
] as const) {
  test(`a required skip stays pending with ${label}`, async () => {
    const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance())]))], { jobs });
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
  });
}

test("required skip provenance preserves every required app restriction", async () => {
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance())]))], {
    rules: ok([{ type: "required_status_checks", parameters: { required_status_checks: [
      { context: AGGREGATOR, integration_id: 15368 }, { context: AGGREGATOR, integration_id: 99 },
    ] } }]),
  });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "timeout");
  assert.equal(result.summary.checks.required[0]!.reported, false);
  assert.equal(fake.calls.some((args) => args.some((arg) => arg.includes("/actions/runs"))), false);
});

test("ordinary check outcomes only inspect Actions provenance for failures", async () => {
  for (const nodes of [
    [run(AGGREGATOR, "SUCCESS"), run("Optional", "SKIPPED", provenance())],
    [run(AGGREGATOR, "FAILURE"), run("Optional", "SKIPPED", provenance())],
    [run("Optional", "SKIPPED", provenance())],
    [run(AGGREGATOR, null)],
  ]) {
    const fake = fakeGh([ok(pr(admission(), nodes))]);
    await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 }, { gh: fake.gh, ...clock() });
    assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs"))).length,
      nodes.some((node) => node.conclusion === "FAILURE") ? 1 : 0);
  }
});

for (const conclusion of ["SUCCESS", "FAILURE", "SKIPPED"]) {
  test(`restricted Actions access preserves ${conclusion} waiter semantics`, async () => {
    const response = pr(admission(), [run(AGGREGATOR, conclusion, provenance())]);
    const fake = fakeGh([ok(response)], { runs: failed("gh: Resource not accessible by token (HTTP 403)") });
    const gh: GhRunner = async (args, signal) => {
      if (args.some((arg) => arg.startsWith("query=") && arg.includes("workflowRun"))) {
        return ok({ ...response, errors: [{ type: "FORBIDDEN", message: "Actions read access denied" }] });
      }
      return fake.gh(args, signal);
    };
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 }, { gh, ...clock() });
    assert.ok(result.ok, "Actions permissions must never make common PR observations fail");
    assert.equal(result.summary.outcome, conclusion === "SUCCESS" ? "checks_passed" : conclusion === "FAILURE" ? "checks_failed" : "timeout");
    if (conclusion === "SUCCESS") {
      assert.equal(fake.calls.some((args) => args.some((arg) => arg.includes("/actions/"))), false);
    } else if (conclusion === "SKIPPED") {
      assert.deepEqual(result.summary.checks.required, [{ name: AGGREGATOR, state: "pending", reported: true }]);
    }
  });
}

test("common query fields never require workflow-run access, including queue and pagination observations", () => {
  assert.doesNotMatch(PULL_REQUEST_WAIT_QUERY, /workflowRun/u);
  assert.doesNotMatch(PULL_REQUEST_CONTEXTS_QUERY, /workflowRun/u);
});

for (const [label, reads] of [
  ["denied check lookup", { check: failed("gh: Forbidden (HTTP 403)") }],
  ["partial Actions lookup", { runs: ok({ ...actionRuns(), errors: [{ message: "Actions unavailable" }] }) }],
  ["partial check lookup", { check: ok({ id: 200, check_suite: { id: 100 } }) }],
  ["unmatched check suite", { runs: ok(actionRuns({ check_suite_id: 999 })) }],
] as const) {
  test(`${label} leaves a required skip pending without failing the wait`, async () => {
    const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance())]))], reads);
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
    assert.deepEqual(result.summary.checks.required, [{ name: AGGREGATOR, state: "pending", reported: true }]);
  });
}

test("a transient skip-provenance read is retried until the required skip is proved", async () => {
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance())]))]);
  let reads = 0;
  const gh: GhRunner = (args, signal) => args.some((arg) => arg.includes("/actions/runs?")) && ++reads <= 4
    ? Promise.resolve(failed("gh: HTTP 503"))
    : fake.gh(args, signal);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.transientErrorCount, 4);
});

test("a thrown provenance transport failure leaves a skip pending", async () => {
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance())]))]);
  const gh: GhRunner = (args, signal) => {
    if (args.some((arg) => arg.includes("/actions/runs?"))) throw new Error("transport unavailable");
    return fake.gh(args, signal);
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "timeout");
});

test("optional skips do not consume the required-skip provenance budget", async () => {
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance()),
    ...Array.from({ length: 20 }, (_, i) => run(`Optional ${i}`, "SKIPPED", provenance(300 + i))),
  ]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/check-runs/"))).length, 1);
});

test("cancelling provenance stops before any further GitHub read", async () => {
  const controller = new AbortController();
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", provenance())]))]);
  let afterCancellation = 0;
  const gh: GhRunner = (args, signal) => {
    if (controller.signal.aborted) afterCancellation++;
    if (args.some((arg) => arg.includes("/check-runs/"))) controller.abort();
    return fake.gh(args, signal);
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh, signal: controller.signal, ...clock() });
  assert.equal(result.ok, false);
  assert.equal(afterCancellation, 0);
});

for (const [label, metadata, runs] of [
  ["older draft run", provenance(), actionRuns({ created_at: "2026-10-12T08:00:00Z" })],
  ["same-second admission", provenance(), actionRuns({ created_at: READY_AT })],
  ["newer queued run without any check nodes", provenance(), actionRuns({}, [{
    id: 21, workflow_id: 30, head_sha: HEAD, event: "pull_request", run_attempt: 1,
    created_at: "2026-10-12T11:00:00Z", status: "queued",
  }])],
  ["in-progress current run", provenance(), actionRuns({ status: "in_progress" })],
  ["newer attempt", provenance(), actionRuns({ run_attempt: 2 })],
  ["wrong head", provenance(), actionRuns({ head_sha: OTHER_HEAD })],
  ["ineligible event", provenance(), actionRuns({ event: "workflow_dispatch" })],
  ["missing run", provenance(), { total_count: 0, workflow_runs: [] }],
  ["incomplete run list", provenance(), { ...actionRuns(), total_count: 101 }],
  ["missing provenance", {}, actionRuns()],
] as const) {
  test(`a blocked required skip stays pending with ${label}`, async () => {
    const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, "SKIPPED", metadata)]))], { runs: ok(runs) });
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1_000 },
      { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
    assert.deepEqual(result.summary.checks.required, [{ name: AGGREGATOR, state: "pending", reported: true }]);
  });
}

for (const conclusion of ["SUCCESS", "FAILURE"]) {
  test(`provenance keeps a draft skip pending until the admitted aggregator reports ${conclusion}`, async () => {
    const skipped = run(AGGREGATOR, "SKIPPED", { ...provenance(10) });
    const current = provenance();
    const fake = fakeGh([
      ok(pr(admission(), [skipped])),
      ok(pr(admission(), [skipped, run("Browser", null, { ...current, databaseId: 11 })])),
      ok(pr(admission(), [skipped, run(AGGREGATOR, conclusion, { ...current, databaseId: 12 })])),
    ], { runs: ok(actionRuns({ created_at: "2026-10-12T08:00:00Z" }, [{
      id: 21, workflow_id: 30, head_sha: HEAD, event: "pull_request", run_attempt: 1,
      created_at: RUN_AT, status: "in_progress",
    }])) });
    const time = clock();
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: fake.gh, ...time });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, conclusion === "SUCCESS" ? "checks_passed" : "checks_failed");
    assert.equal(result.summary.polls, 3);
  });
}

test("a skipped required check stays pending while GitHub blocks the ready PR", async () => {
  const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, "SKIPPED"), run("Browser End-to-End Tests", null)]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD, timeoutMs: 1 },
    { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "timeout");
  assert.deepEqual(result.summary.checks.required, [{ name: AGGREGATOR, state: "pending", reported: true }]);
  assert.deepEqual(result.summary.checks.failedJobs, []);
});

test("optional skips and genuine required successes pass even when another gate blocks the PR", async () => {
  const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, "SUCCESS"), run("Optional", "SKIPPED"), run("Other", null)]))]);
  const time = clock();
  const result = await waitForPullRequest({ repository: "o/r", number: 7, returnOnAnyFailure: true }, { gh: fake.gh, ...time });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.deepEqual(result.summary.checks.other, { passed: 1, failed: 0, pending: 1 });
  assert.deepEqual(time.sleeps, []);
});

for (const mergeStateStatus of ["CLEAN", "HAS_HOOKS", "UNSTABLE"]) {
  test(`a verified current conditional skip passes (${mergeStateStatus})`, async () => {
    const result = await waitForPullRequest({ repository: "o/r", number: 7 },
      { gh: fakeGh([ok(pr({ ...admission(), mergeStateStatus }, [run(AGGREGATOR, "SKIPPED", provenance())]))]).gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_passed");
    assert.equal(result.summary.checks.required[0]!.state, "passed");
    assert.deepEqual(result.summary.checks.runs, [
      { name: AGGREGATOR, runId: 20, event: "pull_request", admission: "admitted" },
    ]);
  });
  test(`merge state alone cannot prove skip admission (${mergeStateStatus})`, async () => {
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 },
      { gh: fakeGh([ok(pr({ mergeStateStatus }, [run(AGGREGATOR, "SKIPPED")]))]).gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
  });
}

test("the first poll reports a missing required check as pending and not reported", async () => {
  const fake = fakeGh([ok(pr({}, [run("Lint", "SUCCESS")]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "timeout");
  assert.deepEqual(result.summary.checks.required, [{ name: AGGREGATOR, state: "pending", reported: false }]);
});

test("a failing required check returns checks_failed with failed jobs and run links, required first", async () => {
  const fake = fakeGh([ok(pr({}, [
    run("Browser End-to-End Tests", "FAILURE"),
    run(AGGREGATOR, "FAILURE"),
    run("Lint", "SUCCESS"),
  ]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_failed");
  assert.deepEqual(result.summary.checks.failedJobs.map(({ name, required, conclusion }) => ({ name, required, conclusion })), [
    { name: AGGREGATOR, required: true, conclusion: "FAILURE" },
    { name: "Browser End-to-End Tests", required: false, conclusion: "FAILURE" },
  ]);
  assert.match(result.summary.checks.failedJobs[0]!.url!, /^https:\/\/github\.com\/o\/r\/actions\/runs\//u);
});

test("a non-required failure keeps waiting unless returnOnAnyFailure is set", async () => {
  const nodes = [run("Platform Isolation", "FAILURE"), run(AGGREGATOR, null)];
  const waiting = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 90_000 },
    { gh: fakeGh([ok(pr({}, nodes))]).gh, ...clock() });
  assert.ok(waiting.ok);
  assert.equal(waiting.summary.outcome, "timeout");
  assert.equal(waiting.summary.polls, 3);
  assert.equal(waiting.summary.waitedMs, 90_000);

  const early = await waitForPullRequest({ repository: "o/r", number: 7, returnOnAnyFailure: true },
    { gh: fakeGh([ok(pr({}, nodes))]).gh, ...clock() });
  assert.ok(early.ok);
  assert.equal(early.summary.outcome, "checks_failed");
  assert.equal(early.summary.checks.failedJobs[0]!.name, "Platform Isolation");
});

test("a base without required checks returns no_required_checks at once instead of waiting forever", async () => {
  const fake = fakeGh([ok(pr({ baseRefName: "feature/parent" }, [run("Lint", null)]))], { rules: ok([]) });
  const time = clock();
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 3_600_000 }, { gh: fake.gh, ...time });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "no_required_checks");
  assert.deepEqual(result.summary.requiredCheckNames, []);
  assert.equal(result.summary.baseRef, "feature/parent");
  assert.equal(result.summary.defaultBranch, "main");
  assert.deepEqual(time.sleeps, []);
  assert.ok(fake.calls.some((args) => args.includes("repos/o/r/rules/branches/feature%2Fparent?per_page=100")));
});

test("required checks are the union of rulesets, classic protection, and GitHub's own isRequired marks", async () => {
  const branch = ok({ protection: { enabled: true, required_status_checks: { contexts: ["ci/legacy"], checks: [{ context: "Build" }] } } });
  const fake = fakeGh([ok(pr({}, [run("Marked", null, { isRequired: true })]))], { branch });
  const names = await requiredCheckNames(fake.gh, "o/r", "main");
  assert.deepEqual(names, { ok: true, names: ["Build", AGGREGATOR, "ci/legacy"], apps: {} });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.deepEqual(result.summary.checks.required.map((check) => check.name), ["Build", "Marked", AGGREGATOR, "ci/legacy"]);
});

test("an unreadable base never reads as nothing required", async () => {
  const fake = fakeGh([ok(pr())], { rules: failed("gh: Not Found (HTTP 404)") });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.deepEqual(result, { ok: false, error: "could not read the rules for main: http_404 (gh: Not Found (HTTP 404))" });
});

test("of several runs sharing a name, the newest wins", () => {
  const verdict = evaluateCommitChecks(HEAD, rollup([
    run(AGGREGATOR, "FAILURE", { startedAt: "2026-10-12T09:00:00Z" }),
    run(AGGREGATOR, "SUCCESS", { startedAt: "2026-10-12T11:00:00Z" }),
  ]), [AGGREGATOR]);
  assert.equal(verdict.requiredState, "passed");
  // Check run ids grow in creation order, so a re-run that has not started yet is still newer...
  const queued = evaluateCommitChecks(HEAD, rollup([
    run(AGGREGATOR, "SUCCESS", { databaseId: 10, startedAt: "2026-10-12T09:00:00Z" }),
    run(AGGREGATOR, null, { databaseId: 11, status: "QUEUED", startedAt: null }),
  ]), [AGGREGATOR]);
  assert.equal(queued.requiredState, "pending");
  // ...while an older run cancelled before it started never displaces a newer success.
  const cancelled = evaluateCommitChecks(HEAD, rollup([
    run(AGGREGATOR, "CANCELLED", { databaseId: 10, startedAt: null }),
    run(AGGREGATOR, "SUCCESS", { databaseId: 11, startedAt: "2026-10-12T11:00:00Z" }),
  ]), [AGGREGATOR]);
  assert.equal(cancelled.requiredState, "passed");
  const untimed = evaluateCommitChecks(HEAD, rollup([
    run(AGGREGATOR, "SUCCESS", { startedAt: "2026-10-12T11:00:00Z" }),
    run(AGGREGATOR, "CANCELLED", { startedAt: null }),
  ]), [AGGREGATOR]);
  assert.equal(untimed.requiredState, "failed", "a known time cannot supersede an unknown time");
});

test("a required check restricted to an app counts only that app's runs", async () => {
  const appRun = (app: number, conclusion: string | null, databaseId: number) =>
    run("CI", conclusion, { databaseId, checkSuite: { app: { databaseId: app } } });
  const rules = ok([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI", integration_id: 123 }] } }]);
  const names = await requiredCheckNames(fakeGh([], { rules }).gh, "o/r", "main");
  assert.deepEqual(names, { ok: true, names: ["CI"], apps: { CI: [123] } });

  const impostor = evaluateCommitChecks(HEAD, rollup([appRun(999, "SUCCESS", 2)]), ["CI"], { CI: [123] });
  assert.equal(impostor.requiredState, "pending");
  assert.deepEqual(impostor.summary.required, [{ name: "CI", state: "pending", reported: false }]);
  assert.deepEqual(impostor.summary.other, { passed: 1, failed: 0, pending: 0 });
  const genuine = evaluateCommitChecks(HEAD, rollup([appRun(123, "SUCCESS", 1), appRun(999, "FAILURE", 2)]), ["CI"], { CI: [123] });
  assert.equal(genuine.requiredState, "passed", "another app's newer run neither replaces nor fails the required one");

  const branch = ok({ protection: { enabled: true, required_status_checks: { contexts: ["CI"], checks: [{ context: "CI", app_id: 77 }, { context: "Any", app_id: null }] } } });
  const classic = await requiredCheckNames(fakeGh([], { rules: ok([]), branch }).gh, "o/r", "main");
  assert.deepEqual(classic, { ok: true, names: ["Any", "CI"], apps: { CI: [77] } });

  const waited = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 },
    { gh: fakeGh([ok(pr({}, [appRun(999, "SUCCESS", 2)]))], { rules }).gh, ...clock() });
  assert.ok(waited.ok);
  assert.equal(waited.summary.outcome, "timeout");
});

test("past one page of contexts a pass also needs GitHub's merge state to confirm it", async () => {
  const page = (status: string) => ({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequest: {
    ...pr().data.repository.pullRequest, mergeStateStatus: status,
    commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: rollup([run(AGGREGATOR, "SUCCESS")], true) } }] },
  } } } });
  const unconfirmed = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 60_000 },
    { gh: fakeGh([ok(page("BLOCKED"))]).gh, ...clock() });
  assert.ok(unconfirmed.ok);
  assert.equal(unconfirmed.summary.outcome, "timeout");
  assert.equal(unconfirmed.summary.checks.truncated, true);
  const confirmed = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fakeGh([ok(page("CLEAN"))]).gh, ...clock() });
  assert.ok(confirmed.ok);
  assert.equal(confirmed.summary.outcome, "checks_passed");
});

test("a persistent required-rules outage times out without treating incomplete rules as an observation", async () => {
  const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, null)]))], { rules: failed("gh: Bad Gateway (HTTP 502)") });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 10_800_000 }, { gh: fake.gh, ...clock() });
  assert.ok(!result.ok && result.timeout);
  assert.match(result.error, /could not read the rules for main: forge_unreachable/u);
  assert.equal(result.timeout.waitedMs, 10_800_000);
  assert.equal(result.timeout.observation, null);
  assert.equal(result.timeout.forgeDegraded, true);
  assert.equal(result.timeout.transientErrorCount, fake.graphqlCalls());
  assert.ok(fake.graphqlCalls() > 4);
});

test("an ejection needs the entry missing for the whole confirmation interval", async () => {
  const entry = { position: 1, state: "AWAITING_CHECKS", enqueuedAt: null, headCommit: null };
  const time = clock();
  const early = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 30_001 },
    { gh: fakeGh([ok(pr({ mergeQueueEntry: entry })), ok(pr())]).gh, ...time });
  assert.ok(early.ok);
  assert.equal(early.summary.outcome, "timeout", "1 ms of absence is not a confirmed ejection");
  assert.deepEqual(time.sleeps, [30_000, 1]);
});

test("cancellation during a GitHub read stops before any further read", async () => {
  const controller = new AbortController();
  const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, "SUCCESS")]))]);
  const gh: GhRunner = async (args) => {
    const answer = await fake.gh(args);
    controller.abort();
    return answer;
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh, ...clock(), signal: controller.signal });
  assert.deepEqual(result, { ok: false, error: "request cancelled" });
  assert.equal(fake.calls.length, 1, "no rules read after the cancelled GraphQL read");
});

test("status contexts and skipped or neutral check runs follow GitHub's required-check rules", () => {
  const verdict = evaluateCommitChecks(HEAD, rollup([
    { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS", createdAt: "x", targetUrl: "https://ci.example/1" },
    run("Skipped", "SKIPPED"),
    run("Neutral", "NEUTRAL"),
  ]), ["ci/legacy", "Skipped", "Neutral"]);
  assert.equal(verdict.requiredState, "passed");
  const failing = evaluateCommitChecks(HEAD, rollup([
    { __typename: "StatusContext", context: "ci/legacy", state: "ERROR", createdAt: "x", targetUrl: "javascript:alert(1)" },
  ]), ["ci/legacy"]);
  assert.equal(failing.requiredState, "failed");
  assert.deepEqual(failing.summary.failedJobs, [{ name: "ci/legacy", required: true, conclusion: "ERROR" }]);
});

test("the summary stays bounded while the verdict covers every required check", () => {
  const names = Array.from({ length: 60 }, (_, index) => `required-${String(index).padStart(2, "0")}-${"x".repeat(300)}`);
  const nodes = [
    ...names.map((name, index) => run(name, index === 59 ? "FAILURE" : "SUCCESS")),
    ...Array.from({ length: 30 }, (_, index) => run(`optional-${index}`, "FAILURE", { detailsUrl: `https://x/${"y".repeat(900)}` })),
  ];
  const verdict = evaluateCommitChecks(HEAD, rollup(nodes, true), names);
  assert.equal(verdict.requiredState, "failed", "a failure past the listed bound still fails");
  assert.equal(verdict.summary.required.length, 30);
  assert.equal(verdict.summary.failedJobs.length, 20);
  assert.equal(verdict.summary.failedJobs[0]!.required, true);
  assert.equal(verdict.summary.truncated, true);
  assert.ok(verdict.summary.required.every((check) => check.name.length <= 120));
  assert.ok(verdict.summary.failedJobs.every((job) => (job.url?.length ?? 0) <= 300));
  assert.ok(JSON.stringify(verdict.summary).length < 16_000);
});

test("a merge-queue entry waits until the pull request merges", async () => {
  const queued = (state: string, position: number) => ok(pr({
    mergeQueueEntry: { position, state, enqueuedAt: "2026-10-12T10:00:00Z", headCommit: { oid: GROUP, statusCheckRollup: rollup([run(AGGREGATOR, null)]) } },
  }, [run(AGGREGATOR, "SUCCESS")]));
  const fake = fakeGh([
    queued("QUEUED", 2),
    queued("AWAITING_CHECKS", 1),
    ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } }, [run(AGGREGATOR, "SUCCESS")])),
  ]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD, timeoutMs: 600_000 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "merged");
  assert.equal(result.summary.merged, true);
  assert.equal(result.summary.mergeCommitSha, MERGE);
  assert.equal(fake.graphqlCalls(), 3, "passing PR checks do not end a wait while the pull request is queued");
});

test("the queue summary carries the merge group's checks and an UNMERGEABLE entry returns queue_failed", async () => {
  const fake = fakeGh([ok(pr({
    mergeQueueEntry: {
      position: 0, state: "UNMERGEABLE", enqueuedAt: "2026-10-12T10:00:00Z",
      headCommit: { oid: GROUP, statusCheckRollup: rollup([run(AGGREGATOR, "FAILURE"), run("Browser End-to-End Tests", "FAILURE")]) },
    },
  }, [run(AGGREGATOR, "SUCCESS")]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "queue_failed");
  assert.equal(result.summary.mergeQueue?.state, "UNMERGEABLE");
  assert.equal(result.summary.mergeQueue?.position, 0);
  assert.equal(result.summary.mergeQueue?.checks?.sha, GROUP);
  assert.deepEqual(result.summary.mergeQueue?.checks?.failedJobs.map((job) => job.name), [AGGREGATOR, "Browser End-to-End Tests"]);
});

test("an entry that leaves the queue without merging is an ejection only once confirmed", async () => {
  const entry = { position: 1, state: "AWAITING_CHECKS", enqueuedAt: null, headCommit: null };
  const ejected = fakeGh([ok(pr({ mergeQueueEntry: entry })), ok(pr()), ok(pr())]);
  const time = clock();
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: ejected.gh, ...time });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "queue_ejected");
  assert.equal(result.summary.mergeQueue, null);
  assert.deepEqual(time.sleeps, [30_000, 10_000]);

  // GitHub can drop the entry a moment before the pull request reads MERGED.
  const merged = fakeGh([ok(pr({ mergeQueueEntry: entry })), ok(pr()), ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } }))]);
  const confirmed = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: merged.gh, ...clock() });
  assert.ok(confirmed.ok);
  assert.equal(confirmed.summary.outcome, "merged");

  // Unconfirmed at the deadline it is a timeout, never a guessed ejection.
  const late = fakeGh([ok(pr({ mergeQueueEntry: entry })), ok(pr())]);
  const unconfirmed = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 30_000 }, { gh: late.gh, ...clock() });
  assert.ok(unconfirmed.ok);
  assert.equal(unconfirmed.summary.outcome, "timeout");
});

test("a head other than the reviewed one returns head_changed, before or during the wait", async () => {
  const stale = await waitForPullRequest({ repository: "o/r", number: 7, headSha: OTHER_HEAD }, { gh: fakeGh([ok(pr())]).gh, ...clock() });
  assert.ok(stale.ok);
  assert.equal(stale.summary.outcome, "head_changed");
  assert.equal(stale.summary.headSha, HEAD);
  assert.equal(stale.summary.requiredCheckNames, null);

  const moved = await waitForPullRequest({ repository: "o/r", number: 7 },
    { gh: fakeGh([ok(pr({}, [run(AGGREGATOR, null)])), ok(pr({ headRefOid: OTHER_HEAD }))]).gh, ...clock() });
  assert.ok(moved.ok);
  assert.equal(moved.summary.outcome, "head_changed");
  assert.equal(moved.summary.headSha, OTHER_HEAD);
});

test("a closed pull request returns closed", async () => {
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fakeGh([ok(pr({ state: "CLOSED" }))]).gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "closed");
  assert.equal(result.summary.merged, false);
});

test("a queued wait recovers after successive 5xx, rate limit, timeout and transport errors", async () => {
  const failures = [
    failed("gh: HTTP 504"), failed("gh: Bad Gateway (HTTP 502)"), failed("gh: HTTP 503"),
    { ...failed("read timed out"), timedOut: true }, failed("read tcp: connection reset by peer"),
    ok({ errors: [{ type: "RATE_LIMITED", message: "slow down" }] }),
  ];
  const fake = fakeGh([
    ok(pr({ mergeQueueEntry: { state: "QUEUED", position: 1 } })), ...failures,
    ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } })),
  ]);
  const time = clock();
  let observations = 0;
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 2_000_000 },
    { gh: fake.gh, ...time, random: () => 0.5, onObservation: () => { observations++; } });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "merged");
  assert.equal(result.summary.transientErrorCount, failures.length);
  assert.equal(result.summary.forgeDegraded, false);
  assert.equal(observations, 1, "only a complete observation renews progress while waiting");
  assert.ok(time.sleeps[1]! < 30_000, "the first retry is jittered");
  assert.ok(time.sleeps[2]! > time.sleeps[1]!, "successive failures back off");
  assert.ok(time.sleeps.every((duration) => duration <= 600_000));
});

test("a permanent failure after a transient error ends the wait immediately", async () => {
  for (const error of [
    failed("gh: HTTP 401"), failed("gh: Forbidden (HTTP 403)"),
    failed("gh: HTTP 404"), failed("gh auth login", 4),
    ok({ ...pr(), errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest." }] }),
  ]) {
    const fake = fakeGh([failed("gh: HTTP 504"), error, ok(pr({ state: "MERGED" }))]);
    const time = clock();
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...time });
    assert.equal(result.ok, false, error.stderr);
    if (!result.ok) assert.equal(result.transientErrorCount, 1);
    assert.equal(fake.graphqlCalls(), 2);
    assert.equal(time.sleeps.length, 1);
  }
});

test("a GraphQL execution timeout with null data is retried", async () => {
  const message = "Something went wrong while executing your query. This may be the result of a timeout";
  const timeout = { ...failed(`gh: ${message}`), stdout: JSON.stringify({ data: null, errors: [{ message }] }) };
  const fake = fakeGh([timeout, ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } }))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "merged");
  assert.equal(result.summary.transientErrorCount, 1);
});

test("the polling interval and timeout are clamped", async () => {
  const time = clock();
  const result = await waitForPullRequest({ repository: "o/r", number: 7, intervalMs: 1, timeoutMs: 25_000 },
    { gh: fakeGh([ok(pr({}, [run(AGGREGATOR, null)]))]).gh, ...time });
  assert.ok(result.ok);
  assert.deepEqual(time.sleeps, [10_000, 10_000, 5_000]);

  const capped = clock();
  const long = await waitForPullRequest({ repository: "o/r", number: 7, intervalMs: 10_000_000, timeoutMs: 99_999_999 },
    { gh: fakeGh([ok(pr({}, [run(AGGREGATOR, null)]))]).gh, ...capped });
  assert.ok(long.ok);
  assert.equal(long.summary.waitedMs, 10_800_000);
  assert.ok(capped.sleeps.every((milliseconds) => milliseconds <= 600_000));
});

test("cancellation ends the wait without another read", async () => {
  const controller = new AbortController();
  const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, null)]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, {
    gh: fake.gh,
    now: () => 0,
    sleep: () => new Promise(() => { controller.abort(); }),
    signal: controller.signal,
  });
  assert.deepEqual(result, { ok: false, error: "request cancelled" });
  assert.equal(fake.graphqlCalls(), 1);
});

test("reads are GraphQL variables, never interpolated input", async () => {
  const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, "SUCCESS")]))]);
  await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  const read = fake.calls.find((args) => args.includes("graphql"))!;
  assert.deepEqual(read.slice(0, 4), ["api", "graphql", "--hostname", "github.com"]);
  assert.ok(read.includes(`query=${PULL_REQUEST_WAIT_QUERY}`));
  assert.ok(read.includes("owner=o") && read.includes("name=r") && read.includes("number=7"));
  assert.ok(fake.calls.every((args) => !args.some((arg) => /^-X$|--method|POST|PATCH|PUT|DELETE/u.test(arg))), "reads only");
  const invalid = await waitForPullRequest({ repository: "o/r\"){x}", number: 7 }, { gh: fake.gh, ...clock() });
  assert.equal(invalid.ok, false);
});

test("a check run and a status context sharing a required name must both pass", () => {
  const verdict = evaluateCommitChecks(HEAD, rollup([
    run("CI", "FAILURE", { startedAt: "2026-10-12T09:00:00Z" }),
    { __typename: "StatusContext", context: "CI", state: "SUCCESS", createdAt: "2026-10-12T11:00:00Z", targetUrl: "https://ci.example/1" },
  ]), ["CI"]);
  assert.equal(verdict.requiredState, "failed");
  assert.deepEqual(verdict.summary.failedJobs.map(({ name, required }) => ({ name, required })), [{ name: "CI", required: true }]);
  const waiting = evaluateCommitChecks(HEAD, rollup([
    run("CI", "SUCCESS"),
    { __typename: "StatusContext", context: "CI", state: "PENDING", createdAt: "x" },
  ]), ["CI"]);
  assert.equal(waiting.requiredState, "pending");
});

test("a partial GraphQL answer is never trusted, so a nulled queue entry cannot read as unqueued", async () => {
  const partial: GhOutcome = {
    stdout: JSON.stringify({ ...pr({ mergeQueueEntry: null }, [run(AGGREGATOR, "SUCCESS")]),
      errors: [{ type: "INTERNAL", message: "Something went wrong", path: ["repository", "pullRequest", "mergeQueueEntry"] }] }),
    stderr: "gh: Something went wrong", code: 1, timedOut: false,
  };
  const queued = ok(pr({ mergeQueueEntry: { position: 1, state: "AWAITING_CHECKS", enqueuedAt: null, headCommit: null } }, [run(AGGREGATOR, "SUCCESS")]));
  const fake = fakeGh([partial, queued, ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } }))]);
  const recovered = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: fake.gh, ...clock() });
  assert.ok(recovered.ok);
  assert.equal(recovered.summary.outcome, "merged", "the partial read was retried, not taken as checks_passed");

  const persistent = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: fakeGh([partial]).gh, ...clock() });
  assert.ok(!persistent.ok && persistent.timeout);
  assert.equal(persistent.timeout.waitedMs, 600_000);
  assert.equal(persistent.timeout.observation, null);
  assert.equal(persistent.error, "could not read o/r#7: Something went wrong");
});

test("the full base branch name reaches GitHub even when the summary clips it", async () => {
  const base = `release/${"b".repeat(140)}`;
  const fake = fakeGh([ok(pr({ baseRefName: base }, [run(AGGREGATOR, null)]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.ok(result.summary.baseRef.length <= 120);
  const paths = fake.calls.flatMap((args) => args.filter((arg) => arg.startsWith("repos/")));
  assert.deepEqual(paths, [
    `repos/o/r/rules/branches/${encodeURIComponent(base)}?per_page=100`,
    `repos/o/r/branches/${encodeURIComponent(base)}`,
  ]);
});

test("a failed merge group whose entry GitHub rebuilds keeps waiting until it merges", async () => {
  // #3121: an entry ahead fails, so this entry's group fails too; GitHub drops the entry ahead and
  // rebuilds this one's group on a new commit, and it merges from there.
  const entry = (oid: string, nodes: unknown[], position = 1) => ok(pr({
    mergeQueueEntry: { position, state: "AWAITING_CHECKS", enqueuedAt: null, headCommit: { oid, statusCheckRollup: rollup(nodes) } },
  }, [run(AGGREGATOR, "SUCCESS")]));
  const fake = fakeGh([
    entry(GROUP, [run(AGGREGATOR, "FAILURE")]),
    entry(REBUILT, [run(AGGREGATOR, null)], 0),
    entry(REBUILT, [run(AGGREGATOR, "SUCCESS")], 0),
    ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } }, [run(AGGREGATOR, "SUCCESS")])),
  ]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD, timeoutMs: 600_000 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "merged");
  assert.equal(result.summary.mergeCommitSha, MERGE);
  assert.equal(fake.graphqlCalls(), 4);

  // Until GitHub acts, a failed group is only reported: the summary carries it on a timeout.
  const stalled = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 60_000 },
    { gh: fakeGh([entry(GROUP, [run(AGGREGATOR, "FAILURE")])]).gh, ...clock() });
  assert.ok(stalled.ok);
  assert.equal(stalled.summary.outcome, "timeout");
  assert.equal(stalled.summary.mergeQueue?.checks?.sha, GROUP);
  assert.deepEqual(stalled.summary.mergeQueue?.checks?.failedJobs.map(({ name, required }) => ({ name, required })),
    [{ name: AGGREGATOR, required: true }]);

  // returnOnAnyFailure covers the head's checks only; it never pre-empts GitHub's verdict on the entry.
  const flagged = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 60_000, returnOnAnyFailure: true },
    { gh: fakeGh([entry(GROUP, [run(AGGREGATOR, null), run("Platform Isolation", "FAILURE")])]).gh, ...clock() });
  assert.ok(flagged.ok);
  assert.equal(flagged.summary.outcome, "timeout");
});

test("a failed merge group ends the wait only once GitHub gives up on the entry", async () => {
  const entry = (state: string) => ok(pr({
    mergeQueueEntry: { position: 0, state, enqueuedAt: null, headCommit: { oid: GROUP, statusCheckRollup: rollup([run(AGGREGATOR, "FAILURE")]) } },
  }, [run(AGGREGATOR, "SUCCESS")]));
  const unmergeable = fakeGh([entry("AWAITING_CHECKS"), entry("UNMERGEABLE")]);
  const failedGroup = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: unmergeable.gh, ...clock() });
  assert.ok(failedGroup.ok);
  assert.equal(failedGroup.summary.outcome, "queue_failed");
  assert.equal(unmergeable.graphqlCalls(), 2);

  const removed = fakeGh([entry("AWAITING_CHECKS"), ok(pr()), ok(pr())]);
  const time = clock();
  const ejected = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: removed.gh, ...time });
  assert.ok(ejected.ok);
  assert.equal(ejected.summary.outcome, "queue_ejected");
  assert.deepEqual(time.sleeps, [30_000, 10_000], "the ejection is confirmed over the whole interval");
});

const ENQUEUED_AT = "2026-10-12T11:00:00Z";
const REMOVED_AT = "2026-10-12T12:00:00Z";
const added = (createdAt = ENQUEUED_AT) => ({ __typename: "AddedToMergeQueueEvent", createdAt });
const removedEvent = (reason: string | null, createdAt = REMOVED_AT) => ({ __typename: "RemovedFromMergeQueueEvent", createdAt, reason });
const forcePushed = (createdAt: string, to: string = OTHER_HEAD) => ({ __typename: "HeadRefForcePushedEvent", createdAt, afterCommit: { oid: to } });
const BRANCH = "feature";
/** A head check run whose suite was created for the pull request's own branch, by default before the removal. */
const headCheck = (createdAt = RUN_AT, branch = BRANCH, name = AGGREGATOR, startedAt = createdAt) =>
  run(name, "SUCCESS", { startedAt, checkSuite: { app: { databaseId: 15368 }, branch: { name: branch }, createdAt } });
/** An open, unqueued pull request whose head checks passed, with its latest queue event and force pushes. */
const afterQueue = (events: unknown[], nodes: unknown[] = [headCheck()], pushes: unknown[] = []) =>
  ok(pr({ headRefName: BRANCH, queueEvents: { nodes: events.slice(-1) }, forcePushes: { nodes: pushes.slice(-1) } }, nodes));

for (const reason of ["checks_timed_out", "failed_checks", "manual"]) {
  test(`a call that starts after GitHub removed the head's entry (${reason}) returns queue_ejected`, async () => {
    // #3712: the entry left between two calls, so this call never sees it and its head checks pass.
    const fake = fakeGh([afterQueue([added(), removedEvent(reason)])]);
    const time = clock();
    const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD, timeoutMs: 600_000 }, { gh: fake.gh, ...time });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "queue_ejected");
    assert.deepEqual(result.summary.mergeQueueRemoval, { reason, removedAt: REMOVED_AT });
    assert.equal(result.summary.mergeQueue, null);
    assert.equal(result.summary.merged, false);
    assert.equal(result.summary.state, "open");
    assert.deepEqual(time.sleeps, [10_000], "the removal is confirmed over the whole ejection interval");
    assert.equal(fake.graphqlCalls(), 2);
    assert.ok(fake.calls.every((args) => !args.some((arg) => /^-X$|--method|^query=\s*mutation|enqueuePullRequest/u.test(arg))), "reads only, never re-enqueues");
  });
}

test("a pull request that was never enqueued keeps returning checks_passed", async () => {
  for (const events of [undefined, { nodes: [] }]) {
    const fake = fakeGh([ok(pr(events ? { queueEvents: events } : {}, [run(AGGREGATOR, "SUCCESS")]))]);
    const time = clock();
    const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD }, { gh: fake.gh, ...time });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_passed");
    assert.equal(result.summary.mergeQueueRemoval, null);
    assert.deepEqual(time.sleeps, []);
    assert.equal(fake.graphqlCalls(), 1);
  }
  assert.match(PULL_REQUEST_WAIT_QUERY, /REMOVED_FROM_MERGE_QUEUE_EVENT/u);
  assert.match(PULL_REQUEST_WAIT_QUERY, /HEAD_REF_FORCE_PUSHED_EVENT/u);
});

test("a removal that belongs to an earlier head keeps current behavior", async () => {
  const cases: Array<[string, unknown[], unknown[]?, unknown[]?]> = [
    ["force-pushed after the removal", [removedEvent("manual")], undefined, [forcePushed("2026-10-12T12:05:00Z")]],
    ["force-pushed in the removal's second", [removedEvent("manual")], undefined, [forcePushed(REMOVED_AT)]],
    // A fast-forward push after the removal (even of an older commit) reports its checks later.
    ["pushed after the removal", [added(), removedEvent("checks_timed_out")], [headCheck("2026-10-12T12:10:00Z")]],
    ["checks reported in the removal's second", [added(), removedEvent("failed_checks")], [headCheck(REMOVED_AT)]],
    // A descendant already tested on another branch, fast-forwarded in after the removal.
    ["tested earlier on another branch", [added(), removedEvent("checks_timed_out")],
      [headCheck("2026-10-12T12:10:00Z"), headCheck(RUN_AT, "stacked-child", "Optional Lint")]],
    // A commit this branch had before a force push, restored by a later fast-forward.
    ["checked on this branch only before a force push", [added(), removedEvent("manual")], [headCheck(RUN_AT)], [forcePushed("2026-10-12T10:30:00Z")]],
    // A job of the earlier head's suite that started late, or was re-run, after a force push away from it.
    ["delayed or re-run job of a suite from before a force push", [added(), removedEvent("manual")],
      [headCheck(RUN_AT, BRANCH, AGGREGATOR, "2026-10-12T10:45:00Z")], [forcePushed("2026-10-12T10:30:00Z")]],
    ["only status contexts before the removal", [added(), removedEvent("manual")],
      [{ __typename: "StatusContext", context: AGGREGATOR, state: "SUCCESS", createdAt: RUN_AT, targetUrl: "https://ci.example/1" }]],
    ["no suite branch reported", [added(), removedEvent("manual")], [run(AGGREGATOR, "SUCCESS")]],
    ["queued again since", [removedEvent("checks_timed_out"), added("2026-10-12T12:30:00Z")]],
    ["unreadable removal time", [added(), removedEvent("manual", "not a time")]],
    ["unreadable force-push time", [added(), removedEvent("manual")], undefined, [forcePushed("not a time")]],
  ];
  for (const [label, events, nodes, pushes] of cases) {
    const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD },
      { gh: fakeGh([afterQueue(events, nodes, pushes)]).gh, ...clock() });
    assert.ok(result.ok, label);
    assert.equal(result.summary.outcome, "checks_passed", label);
    assert.equal(result.summary.mergeQueueRemoval, null, label);
  }

  // Missing force-push or head-branch fields decline attribution rather than guess.
  const unread = await waitForPullRequest({ repository: "o/r", number: 7 },
    { gh: fakeGh([ok(pr({ queueEvents: { nodes: [removedEvent("manual")] } }, [headCheck()]))]).gh, ...clock() });
  assert.ok(unread.ok);
  assert.equal(unread.summary.outcome, "checks_passed");

  // A force push before the head's on-branch check does not void the removal.
  const rebased = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 },
    { gh: fakeGh([afterQueue([added(), removedEvent("manual")], [headCheck()], [forcePushed("2026-10-12T09:30:00Z")])]).gh, ...clock() });
  assert.ok(rebased.ok);
  assert.equal(rebased.summary.outcome, "queue_ejected");

  // The rebase's own push creates the head's suites, often in the force push's second.
  const sameSecond = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 },
    { gh: fakeGh([afterQueue([added(), removedEvent("manual")], [headCheck("2026-10-12T10:30:00Z")], [forcePushed("2026-10-12T10:30:00Z", HEAD)])]).gh, ...clock() });
  assert.ok(sameSecond.ok);
  assert.equal(sameSecond.summary.outcome, "queue_ejected");

  // In that second a suite may instead belong to the commit the push replaced, restored later by a
  // fast-forward: without the push leaving this head, the shared second proves nothing.
  const replacedSecond = await waitForPullRequest({ repository: "o/r", number: 7 },
    { gh: fakeGh([afterQueue([added(), removedEvent("manual")], [headCheck("2026-10-12T10:30:00Z")], [forcePushed("2026-10-12T10:30:00Z", OTHER_HEAD)])]).gh, ...clock() });
  assert.ok(replacedSecond.ok);
  assert.equal(replacedSecond.summary.outcome, "checks_passed");
  assert.equal(replacedSecond.summary.mergeQueueRemoval, null);
});

test("a different removal restarts the confirmation interval", async () => {
  // The old removal is replaced during confirmation: the entry was queued again and GitHub's own
  // merge removed it, a second before the pull request reads MERGED.
  const LATER = "2026-10-12T12:20:00Z";
  const fake = fakeGh([
    afterQueue([added(), removedEvent("checks_timed_out")]),
    afterQueue([added("2026-10-12T12:10:00Z"), removedEvent("merged", LATER)]),
    ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } })),
  ]);
  const time = clock();
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: fake.gh, ...time });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "merged");
  assert.deepEqual(time.sleeps, [10_000, 10_000]);

  const replaced = fakeGh([
    afterQueue([added(), removedEvent("checks_timed_out")]),
    afterQueue([added("2026-10-12T12:10:00Z"), removedEvent("failed_checks", LATER)]),
  ]);
  const clockTwo = clock();
  const ejected = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: replaced.gh, ...clockTwo });
  assert.ok(ejected.ok);
  assert.equal(ejected.summary.outcome, "queue_ejected");
  assert.deepEqual(ejected.summary.mergeQueueRemoval, { reason: "failed_checks", removedAt: LATER });
  assert.deepEqual(clockTwo.sleeps, [10_000, 10_000], "the new removal is confirmed over its own whole interval");

  // An entry this call watched restarts on a new removal too, even when only status contexts report
  // on the head, so no removal can be tied to it.
  const status = [{ __typename: "StatusContext", context: AGGREGATOR, state: "SUCCESS", createdAt: RUN_AT, targetUrl: "https://ci.example/1" }];
  const entry = { position: 1, state: "AWAITING_CHECKS", enqueuedAt: ENQUEUED_AT, headCommit: null };
  const watched = fakeGh([
    ok(pr({ headRefName: BRANCH, mergeQueueEntry: entry, queueEvents: { nodes: [added()] }, forcePushes: { nodes: [] } }, status)),
    afterQueue([added(), removedEvent("checks_timed_out")], status),
    afterQueue([added("2026-10-12T12:10:00Z"), removedEvent("merged", LATER)], status),
    ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE } })),
  ]);
  const clockThree = clock();
  const statusOnly = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: watched.gh, ...clockThree });
  assert.ok(statusOnly.ok);
  assert.equal(statusOnly.summary.outcome, "merged");
  assert.deepEqual(clockThree.sleeps, [30_000, 10_000, 10_000]);
});

test("a removal immediately followed by a merge still reports merged", async () => {
  // GitHub records the queue's own removal (reason `merged`) a second before the pull request reads MERGED.
  const fake = fakeGh([
    afterQueue([added(), removedEvent("merged")]),
    ok(pr({ state: "MERGED", mergeCommit: { oid: MERGE }, queueEvents: { nodes: [added(), removedEvent("merged")] } })),
  ]);
  const time = clock();
  const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD, timeoutMs: 600_000 }, { gh: fake.gh, ...time });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "merged");
  assert.equal(result.summary.mergeCommitSha, MERGE);
  assert.deepEqual(time.sleeps, [10_000]);

  // Unconfirmed at the deadline it is a timeout that still names the removal, never a guessed ejection.
  const late = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 },
    { gh: fakeGh([afterQueue([added(), removedEvent("checks_timed_out")])]).gh, ...clock() });
  assert.ok(late.ok);
  assert.equal(late.summary.outcome, "timeout");
  assert.deepEqual(late.summary.mergeQueueRemoval, { reason: "checks_timed_out", removedAt: REMOVED_AT });
});

test("a removal that stops applying before it is confirmed falls back to the head's checks", async () => {
  // Queued again: the timeline shows the new entry before the entry itself is readable.
  const fake = fakeGh([
    afterQueue([added(), removedEvent("checks_timed_out")]),
    afterQueue([removedEvent("checks_timed_out"), added("2026-10-12T12:30:00Z")]),
  ]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.mergeQueueRemoval, null);
});

test("an ejection this call watched also carries GitHub's removal reason", async () => {
  const entry = { position: 1, state: "AWAITING_CHECKS", enqueuedAt: ENQUEUED_AT, headCommit: null };
  const fake = fakeGh([
    ok(pr({ mergeQueueEntry: entry, queueEvents: { nodes: [added()] } }, [run(AGGREGATOR, "SUCCESS")])),
    afterQueue([added(), removedEvent("failed_checks")]),
  ]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 600_000 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "queue_ejected");
  assert.deepEqual(result.summary.mergeQueueRemoval, { reason: "failed_checks", removedAt: REMOVED_AT });
});

test("HTTP 403 rate limits and 5xx answers retry; an ordinary 403 does not", async () => {
  for (const stderr of ["gh: API rate limit exceeded for user ID 1. (HTTP 403)", "gh: Bad Gateway (HTTP 502)"]) {
    const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, "SUCCESS")]))]);
    let calls = 0;
    const flaky: GhRunner = async (args) => args.some((arg) => arg.includes("/rules/branches/")) && calls++ === 0
      ? failed(stderr)
      : fake.gh(args);
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: flaky, ...clock() });
    assert.ok(result.ok, stderr);
    assert.equal(result.summary.outcome, "checks_passed");
  }
  const forbidden = await waitForPullRequest({ repository: "o/r", number: 7 },
    { gh: fakeGh([ok(pr())], { rules: failed("gh: Resource not accessible by integration (HTTP 403)") }).gh, ...clock() });
  assert.deepEqual(forbidden, { ok: false, error: "could not read the rules for main: http_403 (gh: Resource not accessible by integration (HTTP 403))" });
});

test("a required check past the first page of contexts is read from the next page", async () => {
  const optional = Array.from({ length: 100 }, (_, index) => run(`optional-${index}`, "SUCCESS"));
  const first = ok(pr({ commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
    contexts: { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: optional },
  } } }] } }));
  const next = (conclusion: string) => ok({ data: { repository: { object: { statusCheckRollup: {
    contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [run(AGGREGATOR, conclusion)] },
  } } } } });
  const passed = fakeGh([first], { pages: [next("SUCCESS")] });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: passed.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.checks.truncated, undefined);
  const page = passed.calls.find((args) => args.includes(`query=${PULL_REQUEST_CONTEXTS_QUERY}`))!;
  assert.ok(page.includes(`oid=${HEAD}`) && page.includes("after=cursor-1") && page.includes("number=7"));

  const failing = await waitForPullRequest({ repository: "o/r", number: 7 },
    { gh: fakeGh([first], { pages: [next("FAILURE")] }).gh, ...clock() });
  assert.ok(failing.ok);
  assert.equal(failing.summary.outcome, "checks_failed");
  assert.equal(failing.summary.checks.failedJobs[0]!.name, AGGREGATOR);

  // Pages are bounded: past the last one, a pass needs GitHub's merge state as before.
  const endless = ok({ data: { repository: { object: { statusCheckRollup: {
    contexts: { pageInfo: { hasNextPage: true, endCursor: "again" }, nodes: [run(AGGREGATOR, "SUCCESS")] },
  } } } } });
  const bounded = fakeGh([first], { pages: [endless] });
  const capped = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: bounded.gh, ...clock() });
  assert.ok(capped.ok);
  assert.equal(capped.summary.outcome, "timeout");
  assert.equal(bounded.calls.filter((args) => args.includes(`query=${PULL_REQUEST_CONTEXTS_QUERY}`)).length, 9 * capped.summary.polls,
    "at most nine further pages per poll");
});

test("every app a required check is bound to must report", () => {
  const appRun = (app: number, conclusion: string) => run("CI", conclusion, { databaseId: app, checkSuite: { app: { databaseId: app } } });
  const one = evaluateCommitChecks(HEAD, rollup([appRun(123, "SUCCESS")]), ["CI"], { CI: [123, 456] });
  assert.equal(one.requiredState, "pending");
  assert.deepEqual(one.summary.required, [{ name: "CI", state: "pending", reported: false }]);
  const both = evaluateCommitChecks(HEAD, rollup([appRun(123, "SUCCESS"), appRun(456, "SUCCESS")]), ["CI"], { CI: [123, 456] });
  assert.equal(both.requiredState, "passed");
  const status = evaluateCommitChecks(HEAD, rollup([
    appRun(123, "SUCCESS"), { __typename: "StatusContext", context: "CI", state: "FAILURE", createdAt: "x" },
  ]), ["CI"], { CI: [123, 456] });
  assert.equal(status.requiredState, "failed", "a status context stands in for an app with no run");
  const masked = evaluateCommitChecks(HEAD, rollup([
    appRun(123, "SUCCESS"), { __typename: "StatusContext", context: "CI", state: "FAILURE", createdAt: "x", isRequired: true },
  ]), ["CI"], { CI: [123] });
  assert.equal(masked.requiredState, "failed", "the required app's run never masks a failing same-name status");
  assert.deepEqual(masked.summary.failedJobs.map(({ name, required }) => ({ name, required })), [{ name: "CI", required: true }]);
});

test("check names that collide with object prototype keys evaluate normally", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    const verdict = evaluateCommitChecks(HEAD, rollup([run(name, "SUCCESS", { checkSuite: { app: { databaseId: 9 } } })]), [name]);
    assert.equal(verdict.requiredState, "passed", name);
    const restricted = evaluateCommitChecks(HEAD, rollup([run(name, "SUCCESS", { checkSuite: { app: { databaseId: 9 } } })]), [name],
      Object.fromEntries([[name, [9]]]));
    assert.equal(restricted.requiredState, "passed", `${name} restricted`);
  }
});

test("no additional paginated read starts at or after the wait deadline", async () => {
  // Every read takes 25 s and the contexts never end, so only the shared budget stops the reads.
  const time = clock();
  const started = time.now();
  const starts: number[] = [];
  const endless = ok({ data: { repository: { object: { statusCheckRollup: {
    contexts: { pageInfo: { hasNextPage: true, endCursor: "again" }, nodes: [] },
  } } } } });
  const first = ok(pr({ commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
    contexts: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [run(AGGREGATOR, null)] },
  } } }] } }));
  const fake = fakeGh([first], { pages: [endless] });
  const slow: GhRunner = async (args) => {
    starts.push(time.now() - started);
    await time.sleep(25_000);
    return fake.gh(args);
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 60_000 }, { gh: slow, now: time.now, sleep: async () => {} });
  assert.ok(!result.ok && result.timeout);
  assert.deepEqual(starts, [0, 25_000, 50_000]);
});

test("a read hung past the budget is killed on the real clock", async () => {
  const startedAt = Date.now();
  let killed = false;
  const hung: GhRunner = (_args, signal) => new Promise(() => {
    signal?.addEventListener("abort", () => { killed = true; }, { once: true });
  });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 50 }, { gh: hung });
  assert.ok(!result.ok && result.timeout);
  assert.equal(result.timeout.forgeDegraded, false);
  assert.equal(result.timeout.transientErrorCount, 0);
  assert.ok(Date.now() - startedAt < 2_000);
  assert.equal(killed, true, "the read's process is told to stop, not merely abandoned");
});

test("the caller's deadline cutting off a healthy read does not count as a forge error", async () => {
  const fake = fakeGh([ok(pr({}, [run(AGGREGATOR, null)])), ok(pr({ state: "MERGED" }))]);
  const time = clock();
  const gh: GhRunner = async (args, signal) => {
    if (args.includes("graphql")) await time.sleep(2_000);
    return fake.gh(args, signal);
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 33_000 }, { gh, ...time });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "timeout");
  assert.equal(result.summary.state, "open");
  assert.equal(result.summary.transientErrorCount, 0);
  assert.equal(result.summary.forgeDegraded, false);
});

test("aborting a context command kills its process", async () => {
  const startedAt = Date.now();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(runContextCommand({ kind: "native" }, process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
    cwd: process.cwd(), signal: controller.signal,
  }));
  assert.ok(Date.now() - startedAt < 5_000);
});

test("a prolonged outage times out with the last complete observation and no new read at the deadline", async () => {
  const entry = { state: "QUEUED", position: 4 };
  const fake = fakeGh([ok(pr({ mergeQueueEntry: entry }, [run(AGGREGATOR, null)])), failed("gh: HTTP 504")]);
  const time = clock();
  const starts: number[] = [];
  const started = time.now();
  const timeoutMs = 500_000;
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs }, {
    ...time, random: () => 0, gh: (args, signal) => {
      starts.push(time.now() - started);
      return fake.gh(args, signal);
    },
  });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "timeout");
  assert.equal(result.summary.waitedMs, timeoutMs);
  assert.equal(result.summary.forgeDegraded, true);
  assert.ok(result.summary.transientErrorCount > 3);
  assert.equal(result.summary.transientErrorCount, fake.graphqlCalls() - 1);
  assert.ok(starts.every((at) => at < timeoutMs));
  assert.equal(result.summary.mergeQueue?.position, 4);
  assert.deepEqual(result.summary.checks.required, [{ name: AGGREGATOR, state: "pending", reported: true }]);
});

test("pull request references parse from numbers, short refs, and github.com URLs", () => {
  assert.deepEqual(parsePullRequestRef("3081", "picoduck/wollipog"), { repository: "picoduck/wollipog", number: 3081 });
  assert.deepEqual(parsePullRequestRef(3081, "picoduck/wollipog"), { repository: "picoduck/wollipog", number: 3081 });
  assert.deepEqual(parsePullRequestRef("#12", "o/r"), { repository: "o/r", number: 12 });
  assert.deepEqual(parsePullRequestRef("picoduck/wollipog#5", undefined), { repository: "picoduck/wollipog", number: 5 });
  assert.deepEqual(parsePullRequestRef("https://github.com/picoduck/wollipog/pull/3087/files", undefined),
    { repository: "picoduck/wollipog", number: 3087 });
  assert.match((parsePullRequestRef("12", undefined) as { error: string }).error, /repository/u);
  assert.match((parsePullRequestRef("https://github.com/a/b/pull/1", "c/d") as { error: string }).error, /not in repository/u);
  assert.match((parsePullRequestRef("https://example.com/a/b/merge_requests/1", undefined) as { error: string }).error, /must be/u);
  assert.match((parsePullRequestRef("0", "o/r") as { error: string }).error, /positive/u);
  assert.match((parsePullRequestRef("1", "../etc") as { error: string }).error, /invalid repository/u);
});


function workflowJob(name: string, conclusion: string | null, id: number, workflow: number, suite = workflow) {
  return run(name, conclusion, { databaseId: id, checkSuite: { databaseId: suite, workflowId: workflow, workflowEvent: "pull_request", workflowContext: "test-context", app: { databaseId: 1 } } });
}

for (const reverse of [false, true]) {
  for (const conclusion of ["FAILURE", null]) {
    test(`shared required name retains ${conclusion ?? "running"} workflow in either id order (${reverse})`, async () => {
      const bad = workflowJob(AGGREGATOR, conclusion, reverse ? 101 : 100, 1);
      const good = workflowJob(AGGREGATOR, "SUCCESS", reverse ? 100 : 101, 2);
      const nodes = reverse ? [good, bad] : [bad, good];
      const verdict = evaluateCommitChecks(HEAD, rollup(nodes), [AGGREGATOR]);
      assert.equal(verdict.requiredState, conclusion ? "failed" : "pending");
      assert.equal(verdict.summary.failedJobs.length, conclusion ? 1 : 0);
      const fake = fakeGh([ok(pr({}, nodes)), ok(pr({}, [good, workflowJob(AGGREGATOR, "SUCCESS", reverse ? 101 : 100, 1)]))]);
      const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
      assert.ok(result.ok);
      assert.equal(result.summary.outcome, conclusion ? "checks_failed" : "checks_passed");
      assert.equal(result.summary.polls, conclusion ? 1 : 2);
    });
  }
}

test("optional shared-name failure counts and returns on any failure", async () => {
  const nodes = [run(AGGREGATOR, "SUCCESS"), workflowJob("Lint", "FAILURE", 100, 1), workflowJob("Lint", "SUCCESS", 101, 2)];
  const verdict = evaluateCommitChecks(HEAD, rollup(nodes), [AGGREGATOR]);
  assert.deepEqual(verdict.summary.other, { passed: 1, failed: 1, pending: 0 });
  assert.equal(verdict.summary.failedJobs[0]?.required, false);
  const result = await waitForPullRequest({ repository: "o/r", number: 7, returnOnAnyFailure: true }, { gh: fakeGh([ok(pr({}, nodes))]).gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_failed");
});

for (const times of [[null, RUN_AT], [RUN_AT, RUN_AT]]) {
  for (const reverse of [false, true]) {
    test(`unorderable workflow runs retain the worse result (${times}, ${reverse})`, async () => {
      const nodes = [run(AGGREGATOR, "FAILURE", { startedAt: times[0] }), run(AGGREGATOR, "SUCCESS", { startedAt: times[1] })];
      assert.equal(evaluateCommitChecks(HEAD, rollup(reverse ? nodes.reverse() : nodes), [AGGREGATOR]).requiredState, "failed");
      const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fakeGh([ok(pr({}, nodes))]).gh, ...clock() });
      assert.ok(result.ok);
      assert.equal(result.summary.outcome, "checks_failed");
    });
  }
}

for (const response of [failed("HTTP 403"), ok({ total_count: 101, workflow_runs: [] }), ok({ total_count: 0, workflow_runs: [] })]) {
  test(`unavailable workflow identity retains distinct suites (${response.stdout || response.stderr})`, async () => {
    const nodes = [run(AGGREGATOR, "FAILURE", { databaseId: 100, checkSuite: { databaseId: 1 } }),
      run(AGGREGATOR, "SUCCESS", { databaseId: 101, checkSuite: { databaseId: 2 } })];
    assert.equal(evaluateCommitChecks(HEAD, rollup(nodes), [AGGREGATOR]).requiredState, "failed");
    const fake = fakeGh([ok(pr({ mergeStateStatus: "CLEAN" }, nodes))], { runs: response });
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_failed");
    assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs?"))).length, 1);
  });
}

test("optional bounded workflow lookup supersedes only runs of the same workflow", async () => {
  const nodes = [run(AGGREGATOR, "CANCELLED", { databaseId: 100, checkSuite: { databaseId: 1 } }),
    run(AGGREGATOR, "SUCCESS", { databaseId: 101, checkSuite: { databaseId: 2 } })];
  for (const same of [true, false]) {
    const fake = fakeGh([ok(pr({}, nodes))], { runs: ok({ total_count: 2, workflow_runs: [
      { head_sha: HEAD, check_suite_id: 1, workflow_id: 10, event: "pull_request", head_branch: "feature", pull_requests: [{ number: 7, base: { ref: "main" } }] }, { head_sha: HEAD, check_suite_id: 2, workflow_id: same ? 10 : 20, event: "pull_request", head_branch: "feature", pull_requests: [{ number: 7, base: { ref: "main" } }] },
    ] }) });
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, same ? "checks_passed" : "checks_failed");
    assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs?"))).length, 1);
  }
});

test("absent suite identity cannot silently hide a failed or pending run", () => {
  for (const conclusion of ["FAILURE", null]) {
    const nodes = [run(AGGREGATOR, conclusion, { databaseId: 100, checkSuite: null }),
      run(AGGREGATOR, "SUCCESS", { databaseId: 101, checkSuite: null })];
    assert.equal(evaluateCommitChecks(HEAD, rollup(nodes), [AGGREGATOR]).requiredState, conclusion ? "failed" : "pending");
  }
});


test("all workflows of an app-restricted requirement must pass", () => {
  const nodes = [workflowJob("CI", "SUCCESS", 101, 1), workflowJob("CI", "FAILURE", 100, 2)];
  assert.equal(evaluateCommitChecks(HEAD, rollup(nodes), ["CI"], { CI: [1] }).requiredState, "failed");
});

test("a thrown optional workflow read does not fail the wait", async () => {
  const nodes = [run(AGGREGATOR, "SUCCESS", { databaseId: 100, checkSuite: { databaseId: 1 } }),
    run(AGGREGATOR, "SUCCESS", { databaseId: 101, checkSuite: { databaseId: 2 } })];
  const fake = fakeGh([ok(pr({}, nodes))]);
  const gh: GhRunner = async (args) => {
    if (args.some((arg) => arg.includes("/actions/runs?"))) throw new Error("denied");
    return fake.gh(args);
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed", "both independent suites passed without needing access");
});

test("common queries pin access-neutral suite identity", () => {
  for (const query of [PULL_REQUEST_WAIT_QUERY, PULL_REQUEST_CONTEXTS_QUERY]) {
    assert.match(query, /checkSuite\{databaseId app\{databaseId\}/u);
    assert.doesNotMatch(query, /workflowRun/u);
  }
});

function suiteJob(conclusion: string | null, id: number, suite: number) {
  return run(AGGREGATOR, conclusion, { databaseId: id, checkSuite: { databaseId: suite } });
}
function suiteRuns(events = ["pull_request", "pull_request"], head = HEAD) {
  return { total_count: 2, workflow_runs: [
    { head_sha: head, check_suite_id: 1, workflow_id: 10, event: events[0], head_branch: "feature", pull_requests: [{ number: 7, base: { ref: "main" } }] },
    { head_sha: head, check_suite_id: 2, workflow_id: 10, event: events[1], head_branch: "feature", pull_requests: [{ number: 7, base: { ref: "main" } }] },
  ] };
}

/** Fresh runs can exist before any of their job/check nodes appear in the rollup. */
function freshWorkflowRuns(status = "in_progress", newer: Record<string, unknown> = {}) {
  const runs = suiteRuns().workflow_runs;
  return { total_count: 2, workflow_runs: runs.map((run, index) => ({
    ...run, id: 20 + index, created_at: index ? "2026-10-12T11:00:00Z" : RUN_AT,
    status: index ? status : "completed", ...(index ? newer : {}),
  })) };
}

for (const conclusion of ["SUCCESS", "FAILURE"]) {
  test(`CLEAN waits past the draft skip for admitted ${conclusion} and identifies the deciding run`, async () => {
    const ready = { ...admission(RUN_AT), mergeStateStatus: "CLEAN" };
    const skipped = suiteJob("SKIPPED", 100, 1);
    const fake = fakeGh([
      ok(pr(ready, [skipped, { ...suiteJob(null, 101, 2), name: "Browser" }])),
      ok(pr(ready, [skipped, suiteJob(null, 102, 2)])),
      ok(pr(ready, [skipped, suiteJob(conclusion, 102, 2)])),
    ], { runs: ok(freshWorkflowRuns()) });
    const states: string[] = [];
    const result = await waitForPullRequest({ repository: "o/r", number: 7, headSha: HEAD }, {
      gh: fake.gh, ...clock(), onSnapshot: (s) => states.push(s.checks.required[0]!.state),
    });
    assert.ok(result.ok);
    assert.deepEqual(states, ["pending", "pending", conclusion === "SUCCESS" ? "passed" : "failed"]);
    assert.equal(result.summary.outcome, conclusion === "SUCCESS" ? "checks_passed" : "checks_failed");
    assert.deepEqual(result.summary.checks.runs, [
      { name: AGGREGATOR, runId: 21, event: "pull_request", admission: "admitted" },
    ]);
  });
}

for (const [label, created_at, conclusion] of [
  ["draft", "2026-10-12T08:00:00Z", "success"],
  ["stale ready payload", RUN_AT, "skipped"],
] as const) {
  test(`CLEAN with only a skipped ${label} workflow stays pending`, async () => {
    const fake = fakeGh([ok(pr({ ...admission(), mergeStateStatus: "CLEAN" }, [
      run(AGGREGATOR, "SKIPPED", provenance()),
    ]))], { runs: ok(actionRuns({ created_at, conclusion })) });
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
    assert.equal(result.summary.checks.required[0]!.state, "pending");
    assert.deepEqual(result.summary.checks.runs, [
      { name: AGGREGATOR, runId: 20, event: "pull_request", admission: "not_admitted" },
    ]);
  });
}

for (const [event, createdAt] of [["push", "2026-10-12T11:00:00Z"], ["pull_request", RUN_AT]]) {
  test(`CLEAN preserves a current ${event} skip at or before non-draft PR creation`, async () => {
    const ready = { createdAt, timelineItems: { nodes: [] }, mergeStateStatus: "CLEAN" };
    const fake = fakeGh([ok(pr(ready, [run(AGGREGATOR, "SKIPPED", provenance())]))], {
      runs: ok(actionRuns({ event, conclusion: "success" })),
    });
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_passed");
    assert.equal(result.summary.checks.runs?.[0]?.admission, "admitted");
  });
}

test("CLEAN preserves skips from a different CI app on a never-draft PR", async () => {
  const ready = { createdAt: READY_AT, timelineItems: { nodes: [] }, mergeStateStatus: "CLEAN" };
  const external = run(AGGREGATOR, "SKIPPED", { databaseId: 200, checkSuite: { databaseId: 100, app: { databaseId: 99 } } });
  const fake = fakeGh([ok(pr(ready, [external]))], { runs: ok({ total_count: 0, workflow_runs: [] }) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
});

test("an exact conditional skip in a successful push workflow can predate readiness", async () => {
  const ready = { ...admission(), mergeStateStatus: "CLEAN" };
  const fake = fakeGh([ok(pr(ready, [run(AGGREGATOR, "SKIPPED", provenance())]))], {
    runs: ok(actionRuns({ event: "push", conclusion: "success", created_at: "2026-10-12T08:00:00Z" })),
  });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.checks.runs?.[0]?.admission, "admitted");
});

test("a successful push run keeps its admission while another requirement blocks the PR", async () => {
  const ready = { createdAt: "2026-10-12T11:00:00Z", timelineItems: { nodes: [] } };
  const push = run(AGGREGATOR, "SUCCESS", { ...provenance(), isRequired: true });
  const fake = fakeGh([
    ok(pr(ready, [push, run("Lint", null, { isRequired: true, checkSuite: null })])),
    ok(pr({ ...ready, mergeStateStatus: "CLEAN" }, [push, run("Lint", "SUCCESS", { isRequired: true, checkSuite: null })])),
  ], { runs: ok(actionRuns({ event: "push", conclusion: "success" })) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.polls, 2);
  assert.equal(result.summary.checks.runs?.[0]?.admission, "admitted");
});

test("missing run diagnostics do not repeat the same optional lookup on every poll", async () => {
  const fake = fakeGh([ok(pr(admission(), [run(AGGREGATOR, null, { ...provenance(), isRequired: true })]))],
    { runs: ok({ total_count: 0, workflow_runs: [] }) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 90_000 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.polls, 3);
  assert.ok(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs?"))).length <= 1);
});

test("the admitted run is identified even when the draft suite has left the rollup", async () => {
  const ready = { ...admission(), mergeStateStatus: "CLEAN" };
  const fake = fakeGh([ok(pr(ready, [run(AGGREGATOR, "SUCCESS", { ...provenance(), isRequired: true })]))]);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.deepEqual(result.summary.checks.runs, [
    { name: AGGREGATOR, runId: 20, event: "pull_request", admission: "admitted" },
  ]);
});

for (const status of ["queued", "in_progress"]) {
  test(`fresh ${status} workflow before its aggregator leaves the superseded failure pending`, async () => {
    const fake = fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1)]))], { runs: ok(freshWorkflowRuns(status)) });
    const snapshots: string[] = [];
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1, returnOnAnyFailure: true }, {
      gh: fake.gh, ...clock(), onSnapshot: (snapshot) => snapshots.push(snapshot.checks.required[0]!.state),
    });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
    assert.deepEqual(snapshots, ["pending"]);
    assert.deepEqual(result.summary.checks.failedJobs, []);
    assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs?"))).length, 1);
  });
}

for (const conclusion of ["FAILURE", "SUCCESS"]) {
  test(`fresh workflow aggregator ${conclusion} settles after the pre-aggregator window`, async () => {
    const old = suiteJob("FAILURE", 100, 1);
    const fake = fakeGh([ok(pr({}, [old])), ok(pr({}, [old, suiteJob(conclusion, 101, 2)]))]);
    let reads = 0;
    const states: string[] = [];
    const gh: GhRunner = async (args) => args.some((arg) => arg.includes("/actions/runs?"))
      ? (reads++, ok(freshWorkflowRuns(reads === 1 ? "in_progress" : "completed"))) : fake.gh(args);
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, {
      gh, ...clock(), onSnapshot: (snapshot) => states.push(snapshot.checks.required[0]!.state),
    });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, conclusion === "SUCCESS" ? "checks_passed" : "checks_failed");
    assert.deepEqual(states, ["pending", conclusion === "SUCCESS" ? "passed" : "failed"]);
    assert.equal(reads, 2, "the new suite acquires identity on the next observation");
  });
}

for (const newer of [
  { id: undefined }, { id: 19 }, { created_at: undefined }, { created_at: RUN_AT },
  { workflow_id: 11 }, { event: "push" }, { head_branch: "other" },
  { pull_requests: [{ number: 8, base: { ref: "main" } }] },
  { pull_requests: [{ number: 7, base: { ref: "release" } }] },
  { status: "completed" },
]) {
  test(`unproven or inactive supersession retains the failure (${JSON.stringify(newer)})`, async () => {
    const fake = fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1)]))], { runs: ok(freshWorkflowRuns("in_progress", newer)) });
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_failed");
    assert.equal(result.summary.polls, 1);
  });
}

test("a failed check in the fresh active run still fails promptly", async () => {
  const fake = fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1), suiteJob("FAILURE", 101, 2)]))], {
    runs: ok(freshWorkflowRuns()),
  });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_failed");
  assert.equal(result.summary.polls, 1);
});

test("fresh run completion without an aggregator stops suppressing the old failure", async () => {
  const fake = fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1)]))]);
  let reads = 0;
  const gh: GhRunner = async (args) => args.some((arg) => arg.includes("/actions/runs?"))
    ? (reads++, ok(freshWorkflowRuns(reads === 1 ? "in_progress" : "completed"))) : fake.gh(args);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_failed");
  assert.equal(result.summary.polls, 2);
  assert.equal(reads, 2, "mutable status is not cached");
});

test("an intermediate active run cannot hide a later completed run", async () => {
  const runs = freshWorkflowRuns();
  runs.workflow_runs.push({ ...runs.workflow_runs[1]!, check_suite_id: 3, id: 22,
    created_at: "2026-10-12T12:00:00Z", status: "completed" });
  runs.total_count++;
  const fake = fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1)]))], { runs: ok(runs) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_failed");
});

for (const events of [["pull_request", "push"], ["workflow_dispatch", "workflow_dispatch"], ["pull_request", "pull_request"]]) {
  test(`cross-suite supersession needs a matching automatic event (${events})`, async () => {
    const fake = fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1), suiteJob("SUCCESS", 101, 2)]))], { runs: ok(suiteRuns(events)) });
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, events.every((event) => event === "pull_request") ? "checks_passed" : "checks_failed");
  });
}

for (const reverse of [false, true]) {
  test(`unorderable SUCCESS cannot hide an unconfirmed skip (${reverse})`, async () => {
    const nodes = [run(AGGREGATOR, "SUCCESS"), run(AGGREGATOR, "SKIPPED")];
    if (reverse) nodes.reverse();
    assert.equal(evaluateCommitChecks(HEAD, rollup(nodes), [AGGREGATOR], {}, "BLOCKED").requiredState, "pending");
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fakeGh([ok(pr({}, nodes))]).gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
    assert.equal(result.summary.checks.required[0]?.state, "pending");
  });
}

for (const response of [failed("gh: Bad Gateway (HTTP 502)"), failed("API rate limit exceeded"), { ...failed("timeout"), timedOut: true }]) {
  test(`an unavailable optional lookup never invents supersession (${response.stderr})`, async () => {
    const fake = fakeGh([ok(pr({}, [suiteJob("CANCELLED", 100, 1), suiteJob("SUCCESS", 101, 2)]))], { runs: response });
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
    assert.ok(!result.ok && result.timeout, "ambiguous check conclusions time out when supersession cannot be checked");
    assert.ok(result.timeout.transientErrorCount > 3);
  });
}

test("immutable suite identity is cached across polls without hiding new job states", async () => {
  const fake = fakeGh([
    ok(pr({}, [suiteJob("CANCELLED", 100, 1), suiteJob(null, 101, 2)])),
    ok(pr({}, [suiteJob("CANCELLED", 100, 1), suiteJob("SUCCESS", 101, 2)])),
  ], { runs: ok(suiteRuns()) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.polls, 2);
  assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs?"))).length, 1);
});

for (const runs of [
  suiteRuns(["pull_request", "pull_request"], OTHER_HEAD),
  { total_count: 1, workflow_runs: [{ head_sha: HEAD, check_suite_id: 0, workflow_id: 10, event: "pull_request" }] },
  { total_count: 2, workflow_runs: [
    { head_sha: HEAD, check_suite_id: 1, workflow_id: 10, event: "pull_request", head_branch: "feature", pull_requests: [{ number: 7, base: { ref: "main" } }] },
    { head_sha: HEAD, check_suite_id: 1, workflow_id: 20, event: "pull_request", head_branch: "feature", pull_requests: [{ number: 7, base: { ref: "main" } }] },
  ] },
]) {
  test(`malformed workflow provenance retains suites (${JSON.stringify(runs)})`, async () => {
    const fake = fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1), suiteJob("SUCCESS", 101, 2)]))], { runs: ok(runs) });
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_failed");
  });
}

test("shared jobs across pagination are folded only after all pages are read", async () => {
  const first = pr({ commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
    contexts: { pageInfo: { hasNextPage: true, endCursor: "next" }, nodes: [suiteJob("FAILURE", 100, 1)] },
  } } }] } });
  const page = ok({ data: { repository: { object: { statusCheckRollup: rollup([suiteJob("SUCCESS", 101, 2)]) } } } });
  const fake = fakeGh([ok(first)], { pages: [page], runs: ok(suiteRuns()) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.checks.failedJobs.length, 0);
  assert.equal(fake.calls.filter((args) => args.includes(`repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100`)).length, 1);
});

test("queued merge-group summaries preserve shared-name workflow failures", async () => {
  const fake = fakeGh([ok(pr({ mergeQueueEntry: {
    position: 1, state: "UNMERGEABLE", headCommit: { oid: GROUP, statusCheckRollup: rollup([suiteJob("FAILURE", 100, 1), suiteJob("SUCCESS", 101, 2)]) },
  } }, [run(AGGREGATOR, "SUCCESS")]))], { runs: ok(suiteRuns(undefined, GROUP)) });
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh: fake.gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "queue_failed");
  assert.equal(result.summary.mergeQueue?.checks?.required[0]?.state, "passed");
  assert.equal(result.summary.mergeQueue?.checks?.failedJobs.length, 0);
  assert.equal(fake.calls.filter((args) => args.includes(`repos/o/r/actions/runs?head_sha=${GROUP}&per_page=100`)).length, 1);
});

for (const denied of [false, true]) {
  test(`draft-to-ready across suites remains conservative when Actions is denied (${denied})`, async () => {
    const fake = fakeGh([ok(pr(admission(), [suiteJob("SKIPPED", 100, 1), suiteJob("SUCCESS", 101, 2)]))], { runs: denied ? failed("HTTP 403") : ok(suiteRuns()) });
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, denied ? "timeout" : "checks_passed");
  });
}


for (const different of ["branch", "pr", "base", "missing"]) {
  test(`workflow supersession retains different or unknown ${different} provenance`, async () => {
    const runs = suiteRuns();
    if (different === "branch") runs.workflow_runs[1]!.head_branch = "other";
    if (different === "pr") runs.workflow_runs[1]!.pull_requests[0]!.number = 8;
    if (different === "base") runs.workflow_runs[1]!.pull_requests[0]!.base.ref = "release";
    if (different === "missing") runs.workflow_runs[1]!.head_branch = "";
    const result = await waitForPullRequest({ repository: "o/r", number: 7 }, {
      gh: fakeGh([ok(pr({}, [suiteJob("FAILURE", 100, 1), suiteJob("SUCCESS", 101, 2)]))], { runs: ok(runs) }).gh, ...clock(),
    });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_failed");
  });
}

test("transient optional identity failure retries without passing or ending on an unproved cancellation", async () => {
  const fake = fakeGh([ok(pr({}, [suiteJob("CANCELLED", 100, 1), suiteJob("SUCCESS", 101, 2)]))]);
  let reads = 0;
  const gh: GhRunner = async (args) => args.some((arg) => arg.includes("/actions/runs?"))
    ? ++reads === 1 ? failed("gh: Bad Gateway (HTTP 502)") : ok(suiteRuns()) : fake.gh(args);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.polls, 2);
  assert.equal(reads, 2);
});

test("transient optional identity failure at the deadline returns timeout", async () => {
  const fake = fakeGh([ok(pr({}, [suiteJob("CANCELLED", 100, 1), suiteJob("SUCCESS", 101, 2)]))], { runs: failed("gh: Bad Gateway (HTTP 502)") });
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1 }, { gh: fake.gh, ...clock() });
  assert.ok(!result.ok && result.timeout);
  assert.equal(result.timeout.forgeDegraded, true);
});

for (const absent of [false, true]) {
  test(`returned non-comparable identities are cached, absent suites are re-read (${absent})`, async () => {
    const fake = fakeGh([ok(pr({}, [suiteJob(null, 100, 1), suiteJob("SUCCESS", 101, 2)]))], {
      runs: ok(absent ? { total_count: 0, workflow_runs: [] } : suiteRuns(["workflow_dispatch", "workflow_dispatch"])),
    });
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 60_000 }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "timeout");
    assert.equal(result.summary.polls, 2);
    assert.equal(fake.calls.filter((args) => args.some((arg) => arg.includes("/actions/runs?"))).length, absent ? 2 : 1);
  });
}

test("suite identity cache evicts beyond 2000 entries", async () => {
  let poll = -1;
  let reads = 0;
  const fake = fakeGh([]);
  const gh: GhRunner = async (args) => {
    if (args.includes("graphql")) {
      poll++;
      const start = poll === 21 ? 0 : poll * 100;
      return ok(pr({}, Array.from({ length: 100 }, (_, index) => suiteJob(poll === 21 ? "SUCCESS" : null, start + index + 1, start + index + 1))));
    }
    if (args.some((arg) => arg.includes("/actions/runs?"))) {
      reads++;
      const start = poll === 21 ? 0 : poll * 100;
      return ok({ total_count: 100, workflow_runs: Array.from({ length: 100 }, (_, index) => ({
        head_sha: HEAD, check_suite_id: start + index + 1, workflow_id: 10, event: "push", head_branch: "feature",
      })) });
    }
    return fake.gh(args);
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 900_000 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.polls, 22);
  assert.equal(reads, 22, "the original 100 suites must be looked up again after eviction");
});


for (const required of [false, true]) {
  for (const recovers of [false, true]) {
    test(`any-failure identity retry cannot fall through to success (${required}, ${recovers})`, async () => {
      const lint = (conclusion: string, id: number, suite: number) => ({ ...suiteJob(conclusion, id, suite), name: "Lint" });
      const fake = fakeGh([ok(pr({}, [
        ...(required ? [run(AGGREGATOR, "SUCCESS")] : []), lint("FAILURE", 100, 1), lint("SUCCESS", 101, 2),
      ]))], { rules: required ? ok(RULESET) : ok([]) });
      let reads = 0;
      const gh: GhRunner = async (args) => args.some((arg) => arg.includes("/actions/runs?"))
        ? ++reads > 1 && recovers ? ok(suiteRuns()) : failed("gh: Bad Gateway (HTTP 502)") : fake.gh(args);
      const result = await waitForPullRequest({ repository: "o/r", number: 7, returnOnAnyFailure: true }, { gh, ...clock() });
      if (recovers) {
        assert.ok(result.ok);
        assert.equal(result.summary.outcome, required ? "checks_passed" : "no_required_checks");
        assert.equal(result.summary.polls, 2);
        assert.equal(reads, 2);
      } else {
        assert.ok(!result.ok && result.timeout);
        assert.equal(result.timeout.forgeDegraded, true);
        assert.equal(result.timeout.transientErrorCount, reads);
      }
    });
  }
}

for (const optionalFailure of [false, true]) {
  test(`unrelated definitive failure is immediate despite transient identity read (${optionalFailure})`, async () => {
    const nodes = [run(AGGREGATOR, optionalFailure ? "SUCCESS" : "FAILURE"),
      ...(optionalFailure ? [run("Unique", "FAILURE")] : []),
      { ...suiteJob("SUCCESS", 100, 1), name: "Lint" }, { ...suiteJob("SUCCESS", 101, 2), name: "Lint" }];
    const fake = fakeGh([ok(pr({}, nodes))], { runs: failed("gh: Bad Gateway (HTTP 502)") });
    const result = await waitForPullRequest({ repository: "o/r", number: 7, timeoutMs: 1, returnOnAnyFailure: optionalFailure }, { gh: fake.gh, ...clock() });
    assert.ok(result.ok);
    assert.equal(result.summary.outcome, "checks_failed");
    assert.equal(result.summary.polls, 1);
  });
}

test("a suite absent from one complete lookup can acquire provenance on the next poll", async () => {
  const fake = fakeGh([
    ok(pr({}, [suiteJob(null, 100, 1), suiteJob(null, 101, 2)])),
    ok(pr({}, [suiteJob("CANCELLED", 100, 1), suiteJob("SUCCESS", 101, 2)])),
  ]);
  let reads = 0;
  const gh: GhRunner = async (args) => args.some((arg) => arg.includes("/actions/runs?"))
    ? ++reads === 1 ? ok({ total_count: 1, workflow_runs: [suiteRuns().workflow_runs[0]] }) : ok(suiteRuns()) : fake.gh(args);
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.polls, 2);
  assert.equal(reads, 2);
});


test("an incomplete later listing cannot erase an established suite identity", async () => {
  const nodes = (conclusions: Array<string | null>) => conclusions.map((conclusion, index) => suiteJob(conclusion, 100 + index, index + 1));
  const fake = fakeGh([
    ok(pr({}, nodes([null, null, null]))),
    ok(pr({}, nodes(["CANCELLED", "SUCCESS", "SUCCESS"]))),
  ]);
  let reads = 0;
  const gh: GhRunner = async (args) => {
    if (!args.some((arg) => arg.includes("/actions/runs?"))) return fake.gh(args);
    reads++;
    const runs = suiteRuns();
    if (reads === 2) runs.workflow_runs[0]!.pull_requests = [];
    return ok(runs);
  };
  const result = await waitForPullRequest({ repository: "o/r", number: 7 }, { gh, ...clock() });
  assert.ok(result.ok);
  assert.equal(result.summary.outcome, "checks_passed");
  assert.equal(result.summary.polls, 2);
  assert.equal(reads, 2, "the absent third suite requires a later lookup");
});
