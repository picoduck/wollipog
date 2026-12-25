import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { browserEvidence, BROWSER_SELECTION_MARKER } from "./ci-pr-browser-route.mjs";
import { CRITICAL_BROWSER_FILES, PR_BROWSER_POLICY } from "./ci-pr-browser-policy.mjs";
import { BROWSER_SHARD_COUNT } from "./browser-shard-count.mjs";
import {
  applyTimingContext, attemptRecord, reprojectAttempt, dependencyCandidates, combineReports, collectEvents, eventSummary, listJobs, outcome, queueHistory, readTimingLog,
  AGGREGATOR, compareReports, collect, listRemovals, main, markdown, MAX_PAGES, MAX_TIMING_JOBS, options, pullRequestOf, quantile, runMetrics, summarize,
} from "./merge-queue-wait-report.mjs";

const repository = "example/project";
const branch = (n) => `gh-readonly-queue/main/pr-${n}-${"c".repeat(40)}`;
const at = (minute) => new Date(Date.UTC(2026, 9, 6, 17, 0) + minute * 60_000).toISOString();
const job = (name, created, started, completed, conclusion = "success") => ({
  name, conclusion, created_at: at(created), started_at: started === null ? null : at(started), completed_at: completed === null ? null : at(completed),
});
const run = (id, n, completed = 60) => ({
  id, run_attempt: 1, event: "merge_group", path: ".github/workflows/ci.yml", status: "completed", conclusion: "success",
  head_branch: branch(n), created_at: at(0), updated_at: at(completed),
});

test("one full current run's timing jobs reach the log reader without truncation", async () => {
  const names = [
    ...Array.from({ length: 4 }, (_, i) => `Unit Tests (${i + 1})`),
    ...Array.from({ length: BROWSER_SHARD_COUNT }, (_, i) => `Browser End-to-End Tests (${i + 1})`),
    "WebKit", "Suite Selection Shadow (Advisory)", "Settings-Rows win32 Baselines / Compare",
  ];
  assert.equal(MAX_TIMING_JOBS, names.length);
  const ids = names.map((_, i) => String(i + 1));
  const args = ["--repo", repository, "--all-events", "--browser-shards", String(BROWSER_SHARD_COUNT),
    "--since", at(-1), "--until", at(61), "--json", ...ids.flatMap((id) => ["--timing-job", id])];
  assert.deepEqual(options(args).timingJobs, ids);
  const requested = [], errors = [];
  let result;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    const log = /\/jobs\/(\d+)\/logs$/.exec(parsed.pathname);
    if (log) {
      requested.push(log[1]);
      return new Response(null, { status: 404 }); // Expired logs stay explicitly unmeasured.
    }
    if (parsed.pathname.endsWith("/workflows/ci.yml/runs")) {
      const rows = parsed.searchParams.get("event") === "push" ? [{ ...run(1, 1), event: "push", head_branch: "main" }] : [];
      return Response.json({ total_count: rows.length, workflow_runs: rows });
    }
    if (parsed.pathname.endsWith("/runs/1/attempts/1")) return Response.json({ ...run(1, 1), event: "push", head_branch: "main" });
    if (parsed.pathname.endsWith("/runs/1/attempts/1/jobs")) return Response.json({ total_count: names.length,
      jobs: names.map((name, i) => ({ ...job(name, 0, 1, 60), id: i + 1, status: "completed" })) });
    throw Error("Unexpected fake API path");
  };
  assert.equal(await main(args, { env: { GITHUB_TOKEN: "test-token" }, fetchImpl,
    out: (value) => { result = JSON.parse(value); }, err: (value) => errors.push(value) }), 0, errors.join("\n"));
  assert.deepEqual(requested, ids);
  assert.equal(result.records[0].jobs.length, names.length);
  assert.ok(result.records[0].jobs.every((item) => item.testTiming.state === "unmeasured"));

  const overflow = [...args, "--timing-job", String(names.length + 1)];
  const message = `--timing-job requires --all-events, positive job IDs and at most ${MAX_TIMING_JOBS} jobs`;
  assert.throws(() => options(overflow), { message });
  errors.length = 0;
  assert.equal(await main(overflow, { env: {}, fetchImpl: () => assert.fail("overflow must fail before fetching"),
    out: () => assert.fail("overflow must not emit a partial report"), err: (value) => errors.push(value) }), 1);
  assert.deepEqual(errors, [message]);
  for (const invalid of ["0", "-1", "1.5", "invalid"]) {
    assert.throws(() => options(["--repo", repository, "--all-events", `--timing-job=${invalid}`]), { message });
  }
  assert.throws(() => options(["--repo", repository, "--timing-job", "1"]), { message });
});

test("explicit shard inventories keep historical five and current ten distinct, including missing high legs", () => {
  const shards = Array.from({ length: 10 }, (_, i) => ({ ...job(`Browser End-to-End Tests (${i + 1})`, 0, 1, 10),
    steps: [{ name: "Executed Work", conclusion: "success", started_at: at(1), completed_at: at(10) }] }));
  const record = (items, expected = 5, truncated = false) => attemptRecord(repository, run(1, 1), items, {}, truncated, expected);
  const historical = record(shards.slice(0, 5));
  const current = record(shards, 10);
  assert.equal(historical.metrics.browserShardImbalance.complete, true);
  assert.equal(current.metrics.browserShardImbalance.complete, true);
  for (const row of [historical, current]) assert.deepEqual(reprojectAttempt(row).metrics.browserShardImbalance, row.metrics.browserShardImbalance);
  for (const missing of [shards.slice(0, 5), shards.slice(0, 9), [...shards.slice(0, 9), shards[0]], [...shards, shards[0]]])
    assert.equal(record(missing, 10).metrics.browserShardImbalance.complete, false);
  assert.equal(record(shards).metrics.browserShardImbalance.complete, false, "ten observed jobs cannot be reinterpreted as five");
  assert.equal(record(shards, 10, true).metrics.browserShardImbalance.complete, false);
  assert.equal(record(shards.map((j, i) => i === 9 ? { ...j, completed_at: null } : j), 10).metrics.browserShardImbalance.complete, false);
  assert.equal(options(["--repo", repository, "--all-events", "--browser-shards", "10"]).browserShards, 10);
  for (const value of ["0", "1.5", "101", "NaN"]) assert.throws(() => options(["--repo", repository, "--all-events", "--browser-shards", value]));
  assert.throws(() => options(["--repo", repository, "--browser-shards", "10"]));
  assert.throws(() => options(["--input", "old.json", "--all-events", "--browser-shards", "10"]));
  const routing = job("PR Suite Routing", 0, 0, 1);
  assert.deepEqual(dependencyCandidates(shards[9], [routing, ...shards], {}), [routing]);
});

test("queue branches name their pull request", () => {
  assert.equal(pullRequestOf(branch(2701)), 2701);
  assert.equal(pullRequestOf("main"), null);
  assert.equal(pullRequestOf(undefined), null);
});

test("a run's required result splits into critical-path waiting and executing", () => {
  // Shaped like #2701's second group: a shard waits 40 minutes, runs 18, then the aggregator
  // waits for a runner after its dependencies finish.
  const metrics = runMetrics(run(1, 2701, 63), [
    job("Typecheck, Unit Tests & Bundles", 0, 2, 20),
    job("Browser End-to-End Tests (3)", 0, 40, 58),
    job("Settings-Rows win32 Baselines / Compare", 1, 1, 1, "skipped"),
    job(AGGREGATOR, 58, 62, 63),
  ]);
  assert.equal(metrics.pullRequest, 2701);
  assert.equal(metrics.requiredMinutes, 63);
  assert.equal(metrics.criticalExecutionMinutes, 19);
  assert.equal(metrics.criticalWaitMinutes, 44);
  assert.equal(metrics.longestJobWaitMinutes, 40);
  assert.equal(metrics.longestExecutionMinutes, 18);
  assert.equal(metrics.aggregatorWaitMinutes, 4);
  assert.equal(metrics.wallMinutes, 63);
  assert.equal(metrics.aggregatorRan, true);
});

test("a dependency chain's sequential execution is not counted as waiting (#3343 review)", () => {
  // Settings-rows comparison depends on change detection; neither waited for a runner.
  const metrics = runMetrics(run(3, 1, 16), [
    job("Browser End-to-End Tests (1)", 0, 0, 12),
    job("Settings-Rows win32 Baselines / Detect Settings-Rows Changes", 0, 0, 5),
    job("Settings-Rows win32 Baselines / Compare win32 Settings-Rows Baselines", 5, 5, 15),
    job(AGGREGATOR, 15, 15, 16),
  ]);
  assert.equal(metrics.criticalExecutionMinutes, 16);
  assert.equal(metrics.criticalWaitMinutes, 0);
  // The same chain, where the comparison waited three minutes for a runner.
  const waited = runMetrics(run(4, 1, 19), [
    job("Settings-Rows win32 Baselines / Detect Settings-Rows Changes", 0, 0, 5),
    job("Settings-Rows win32 Baselines / Compare win32 Settings-Rows Baselines", 5, 8, 18),
    job(AGGREGATOR, 18, 18, 19),
  ]);
  assert.equal(waited.criticalWaitMinutes, 3);
});

test("a parallel job finishing as a dependency does is never taken for that dependency (#3343 review)", () => {
  const second = (s) => new Date(Date.UTC(2026, 9, 16) + s * 1000).toISOString();
  const timed = (name, created, started, completed) => ({
    name, conclusion: "success", created_at: second(created), started_at: second(started), completed_at: second(completed),
  });
  // A shard finishes three seconds after change detection; the comparison needs only detection.
  const metrics = runMetrics({ id: 5, run_attempt: 1, head_branch: branch(1), created_at: second(0) }, [
    timed("Browser End-to-End Tests (1)", 0, 0, 603),
    timed("Settings-Rows win32 Baselines / Detect Settings-Rows Changes", 0, 540, 600),
    timed("Settings-Rows win32 Baselines / Compare win32 Settings-Rows Baselines", 600, 600, 900),
    timed(AGGREGATOR, 900, 900, 960),
  ]);
  assert.equal(metrics.criticalExecutionMinutes, 7);
  assert.equal(metrics.criticalWaitMinutes, 9);
});

test("a late job with no known dependency leaves the split unmeasured rather than guessed", () => {
  const metrics = runMetrics(run(6, 1, 30), [
    job("Browser End-to-End Tests (1)", 0, 0, 10),
    job("Typecheck, Unit Tests & Bundles", 10, 12, 28),
    job(AGGREGATOR, 28, 29, 30),
  ]);
  assert.equal(metrics.requiredMinutes, 30);
  assert.equal(metrics.criticalExecutionMinutes, null);
  assert.equal(metrics.criticalWaitMinutes, null);
  assert.equal(summarize([metrics], [], 120).criticalPathUnmeasured, 1);
});

test("routing is sequential execution and advisory shadow work cannot become a required dependency", () => {
  const metrics = runMetrics(run(8, 1, 21), [
    job("PR Suite Routing", 0, 2, 4),
    job("Browser End-to-End Tests (1)", 4, 7, 20),
    job("Suite Selection Shadow (Advisory)", 0, 19, 20.5),
    // The admission observer can finish within the dependency timestamp slack,
    // beside the aggregator. It must never become a required dependency.
    job("Regression Admission Shadow (Advisory)", 20, 20, 20.05),
    job(AGGREGATOR, 20, 20, 21),
  ]);
  assert.equal(metrics.criticalExecutionMinutes, 16);
  assert.equal(metrics.criticalWaitMinutes, 5);
  const nested = runMetrics(run(9, 1, 14), [
    job("PR Suite Routing", 0, 0, 2),
    job("Settings-Rows win32 Baselines / Detect Settings-Rows Changes", 0, 0, 5),
    job("Settings-Rows win32 Baselines / Compare win32 Settings-Rows Baselines", 5, 5, 13),
    job(AGGREGATOR, 13, 13, 14),
  ]);
  assert.equal(nested.criticalExecutionMinutes, 14, "Windows remains independent of routing");
});

test("delegated pipeline recovery includes its successful or skipped routing dependency on the critical path", () => {
  for (const skipped of [false, true]) {
    const metrics = runMetrics(run(11, 1, 14), [
      job("PR Suite Routing", 0, 1, 4, skipped ? "skipped" : "success"),
      job("Browser End-to-End Tests (1)", 4, 4, 9),
      job("Delegated Pipeline Recovery", 4, 6, 12),
      job(AGGREGATOR, 12, 13, 14),
    ]);
    assert.equal(metrics.criticalExecutionMinutes, skipped ? 7 : 10);
    assert.equal(metrics.criticalWaitMinutes, skipped ? 7 : 4);
    assert.equal(summarize([metrics], [], 120).criticalPathUnmeasured, 0);
  }
});

test("skipped routing anchors delayed full work without counting its API start placeholder as execution", () => {
  const work = [job("Typecheck, Unit Tests & Bundles", 1, 2, 9),
    job("Browser End-to-End Tests (1)", 1, 3, 15), job(AGGREGATOR, 15, 15, 16)];
  for (const placeholder of [null, 0, 1]) {
    const metrics = runMetrics(run(10, 1, 16), [job("PR Suite Routing", 0, placeholder, 1, "skipped"), ...work]);
    assert.equal(metrics.criticalExecutionMinutes, 13, "12 browser + 1 aggregate; skipped plan executes nothing");
    assert.equal(metrics.criticalWaitMinutes, 3);
    assert.equal(metrics.longestExecutionMinutes, 12);
  }
  assert.equal(runMetrics(run(10, 1, 16), work).criticalExecutionMinutes, null, "do not guess a missing anchor");
  assert.equal(runMetrics(run(10, 1, 16), [job("PR Suite Routing", 0, null, null, "skipped"), ...work])
    .criticalExecutionMinutes, null, "missing skip completion stays unmeasured");
  assert.equal(runMetrics(run(10, 1, 16), [job("PR Suite Routing", 0, 0, 1, "skipped"),
    job("PR Suite Routing", 0, 0, 1, "skipped"), ...work]).criticalExecutionMinutes, null, "duplicate anchors are ambiguous");
  const collected = attemptRecord(repository, run(10, 1, 16), [
    { ...job("PR Suite Routing", 0, 0, 1, "skipped"), status: "completed", steps: [] },
    ...work.map((item) => ({ ...item, status: "completed", steps: [{ name: "Executed Work", conclusion: "success",
      started_at: item.started_at, completed_at: item.completed_at }] })),
  ], {});
  assert.equal(collected.metrics.criticalExecutionMinutes, 13, "attempt collection must preserve the skipped dependency");
  assert.equal(collected.metrics.criticalWaitMinutes, 3);
  assert.equal(collected.jobs[0].executionMinutes, null, "anchor is never charged runner minutes");
});

test("the split checks job and each unit shard wait for routing like the job they replaced (#3770)", () => {
  const work = (checks) => [job(checks, 1, 2, 6), job("Unit Tests (2)", 1, 3, 15), job("Browser End-to-End Tests (1)", 1, 2, 9),
    job(AGGREGATOR, 15, 15, 16)];
  const routing = job("PR Suite Routing", 0, 0, 1, "skipped");
  for (const name of ["Typecheck & Bundles", "Typecheck, Unit Tests & Bundles"]) {
    const metrics = runMetrics(run(10, 1, 16), [routing, ...work(name)]);
    assert.equal(metrics.criticalExecutionMinutes, 13, `${name}: 12 unit-shard + 1 aggregate`);
    assert.equal(metrics.criticalWaitMinutes, 3);
  }
  for (const name of ["Typecheck & Bundles", "Unit Tests (1)", "Unit Tests (3)", "Typecheck, Unit Tests & Bundles"])
    assert.deepEqual(dependencyCandidates({ name }, [routing, { name: "Merge Group Gate" }], null).map((item) => item.name),
      ["PR Suite Routing", "Merge Group Gate"], name);
});

test("an executed merge-group gate is critical-path execution, not waiting (#3637)", () => {
  const work = [job("Typecheck, Unit Tests & Bundles", 2, 2, 10), job("Browser End-to-End Tests (1)", 2, 3, 9),
    job(AGGREGATOR, 10, 10, 11)];
  const routing = job("PR Suite Routing", 0, 0, 0.01, "skipped");
  // The gate waited one minute for a runner, then executed for one; checks/browser follow it.
  const metrics = runMetrics(run(11, 1, 11), [routing, job("Merge Group Gate", 0, 1, 2), ...work]);
  assert.equal(metrics.criticalExecutionMinutes, 10, "1 gate + 8 checks + 1 aggregate");
  assert.equal(metrics.criticalWaitMinutes, 1, "only the gate's runner wait is waiting");
  assert.equal(metrics.longestJobWaitMinutes, 1);
  const collected = attemptRecord(repository, run(11, 1, 11), [{ ...routing, status: "completed", steps: [] },
    ...[job("Merge Group Gate", 0, 1, 2), ...work].map((item) => ({ ...item, status: "completed", steps: [{ name: "Executed Work",
      conclusion: "success", started_at: item.started_at, completed_at: item.completed_at }] }))], {});
  assert.equal(collected.metrics.criticalExecutionMinutes, 10, "attempt collection keeps the executed gate");
  assert.equal(collected.metrics.criticalWaitMinutes, 1);
  // A failed gate still precedes the full fallback; its execution is still not waiting.
  assert.equal(runMetrics(run(11, 1, 11), [routing, job("Merge Group Gate", 0, 1, 2, "failure"), ...work]).criticalWaitMinutes, 1);
  // The gate itself is created with the run; it never depends on other work.
  assert.equal(runMetrics(run(11, 1, 11), [routing, job("Merge Group Gate", 3, 3, 4), ...work.slice(2)]).criticalExecutionMinutes, null);
});

test("delegated recovery waits for routing without counting an independent gate as its dependency", () => {
  const routing = job("PR Suite Routing", 0, 0, 0.01, "skipped");
  // Delayed job creation must not turn a completed independent gate into a prerequisite.
  const gate = job("Merge Group Gate", 0, 0.01, 2);
  const recovery = job("Delegated Pipeline Recovery", 2, 3, 10);
  const metrics = runMetrics(run(11, 1, 11), [routing, gate, recovery, job(AGGREGATOR, 10, 10, 11)]);
  assert.equal(metrics.criticalExecutionMinutes, 8, "seven recovery minutes plus one aggregate minute");
  assert.equal(metrics.criticalWaitMinutes, 3, "the independent gate is not charged to this path");
});

test("a skipped merge-group gate leaves every disabled-gate measurement byte-for-byte unchanged", () => {
  const shapes = [
    [job("Typecheck, Unit Tests & Bundles", 0, 2, 20), job("Browser End-to-End Tests (3)", 0, 40, 58), job(AGGREGATOR, 58, 62, 63)],
    [job("PR Suite Routing", 0, 0, 0.01, "skipped"), job("Typecheck, Unit Tests & Bundles", 0.02, 2, 9),
      job("Browser End-to-End Tests (1)", 0.02, 3, 15), job(AGGREGATOR, 15, 15, 16)],
    [job("PR Suite Routing", 0, null, 1, "skipped"), job("Typecheck, Unit Tests & Bundles", 1, 2, 9),
      job("Browser End-to-End Tests (1)", 1, 3, 15), job(AGGREGATOR, 15, 15, 16)],
    [job("Typecheck, Unit Tests & Bundles", 10, 12, 28), job(AGGREGATOR, 28, 29, 30)],
  ];
  for (const [index, jobs] of shapes.entries()) {
    for (const placeholder of [null, 0, 0.01]) {
      const gate = job("Merge Group Gate", 0, placeholder, 0.01, "skipped");
      assert.deepEqual(runMetrics(run(12, 1, 63), [gate, ...jobs]), runMetrics(run(12, 1, 63), jobs), `shape ${index}`);
      const record = (items) => attemptRecord(repository, run(12, 1, 63), items.map((item) => ({ ...item, status: "completed",
        steps: item.conclusion === "skipped" ? [] : [{ name: "Executed Work", conclusion: "success", started_at: item.started_at,
          completed_at: item.completed_at }] })), {});
      const [withGate, without] = [record([gate, ...jobs]), record(jobs)];
      assert.deepEqual(withGate.metrics, without.metrics, `shape ${index} attempt metrics`);
    }
  }
  // Baseline output includes timing quality, recomputed metrics and aggregation diagnosis. The
  // boundary statements of #4559 are additive: without them the output is still exactly this.
  const withoutBoundary = (text, json) => {
    if (!json) return text.split("\n").filter((line) => !/^(Queue merges and removals are counted only|Windows collected without boundary records)/.test(line)).join("\n");
    const { outsideWindow, ...rest } = JSON.parse(text);
    assert.equal(outsideWindow.unrecordedWindows.length, rest.windows.length);
    return JSON.stringify(rest, null, 2);
  };
  const outputs = [];
  return Promise.all([["--json"], []].map(async (flags) => {
    const lines = [];
    assert.equal(await main(["--input", "docs/ci-baseline-2026-10-22.json", ...flags], { out: (line) => lines.push(line) }), 0);
    outputs.push(createHash("sha256").update(withoutBoundary(lines.join("\n"), flags.length > 0) + "\n").digest("hex"));
  })).then(() => assert.deepEqual(outputs.sort(), ["dcb84f4cf551dcef5de8dfc429c52a28695880442b1a2092ef6ace7234858d82",
    "df68c609335127194de1196e284659de83074a483e20164550012c4a5d66165e"].sort()));
});

test("the assumed dependency structure matches the CI workflow files", () => {
  // Checks/browser wait for PR routing and the disabled merge-group gate; delegated recovery
  // waits only for routing. Skipped plans consume no runner time. Executed gates contribute
  // critical-path execution (see the gate tests above), including after a gate failure.
  // Windows/WebKit stay independent, and only the aggregator consumes every required work
  // result. Advisory shadows never supply one.
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.deepEqual(ci.match(/^\s+needs:.*$/gm).map((line) => line.trim()), ["needs: [suite_plan, merge_group_gate]",
    "needs: [suite_plan, merge_group_gate]", "needs: suite_plan", "needs: [suite_plan, merge_group_gate]",
    "needs: [checks, unit, browser, win32, webkit]",
    "needs: [checks, unit, browser, win32, webkit, delegated_pipeline]",
    "needs: [checks, unit, browser, win32, webkit, delegated_pipeline, suite_plan, merge_group_gate]"]);
  assert.match(ci, /\n  check:\n(?:    .*\n)*?    name: Typecheck, Test & Sidecar Bundle\n(?:    .*\n)*?    needs: \[checks, unit, browser, win32, webkit, delegated_pipeline, suite_plan, merge_group_gate\]\n/);
  assert.deepEqual(ci.match(/uses: \.\/\.github\/workflows\/[^\s]+/g), ["uses: ./.github/workflows/settings-rows-win32.yml"]);
  const win32 = readFileSync(".github/workflows/settings-rows-win32.yml", "utf8");
  assert.deepEqual(win32.match(/^\s+needs:.*$/gm).map((line) => line.trim()), ["needs: scope"]);
});

test("an aggregator that never ran leaves the required result unmeasured", () => {
  const metrics = runMetrics(run(2, 2741), [job("Browser End-to-End Tests (1)", 0, 5, 30), job(AGGREGATOR, 30, null, 43, "failure")]);
  assert.equal(metrics.aggregatorRan, false);
  assert.equal(metrics.requiredMinutes, null);
  assert.equal(metrics.criticalWaitMinutes, null);
  assert.equal(metrics.longestJobWaitMinutes, 5);
});

test("historical skipped protected jobs cannot yield measured required-result latency", () => {
  const metrics = runMetrics(run(2, 2741), [job("Browser End-to-End Tests (1)", 0, 1, 10),
    job("PR Browser Benchmark Result", 10, 10, 11), job(AGGREGATOR, 0, 0, 0, "skipped")]);
  assert.equal(metrics.aggregatorRan, false);
  assert.equal(metrics.requiredMinutes, null);
});

test("quantiles use nearest rank and ignore missing values", () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([null, 3, 1, 2], 0.5), 2);
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
  assert.equal(quantile([4, 1], 1), 4);
});

test("the summary counts timeouts, waiting-dominated runs and removal reasons", () => {
  const slow = { requiredMinutes: 130, criticalWaitMinutes: 100, criticalExecutionMinutes: 30, aggregatorRan: true };
  const fast = { requiredMinutes: 35, criticalWaitMinutes: 5, criticalExecutionMinutes: 30, aggregatorRan: true };
  const broken = { requiredMinutes: null, criticalWaitMinutes: null, criticalExecutionMinutes: null, aggregatorRan: false };
  const removals = [{ pullRequest: 1, at: at(0), reason: "checks_timed_out" }, { pullRequest: 2, at: at(1), reason: "merged" }];
  const summary = summarize([slow, fast, broken], removals, 120);
  assert.equal(summary.overTimeout, 1);
  assert.equal(summary.waitingDominated, 1);
  assert.equal(summary.aggregatorNeverRan, 1);
  assert.deepEqual(summary.removalReasons, { checks_timed_out: 1, merged: 1 });
  assert.deepEqual(summary.timedOut, [removals[0]]);
  assert.equal(summary.measures.requiredMinutes.max, 130);
});

test("collection reads each run's first attempt and only removals inside the window", async () => {
  const since = at(-60), until = at(120);
  const paths = [];
  const api = async (path, body) => {
    paths.push(path);
    if (path === "/graphql") {
      const nodes = body.variables.number === 2699
        ? [{ createdAt: at(61), reason: "checks_timed_out" }, { createdAt: at(-120), reason: "merged" }]
        : [{ createdAt: at(30), reason: "merged" }];
      return { data: { repository: { pullRequest: { timelineItems: { pageInfo: { hasNextPage: false }, nodes } } } } };
    }
    if (path.includes("/workflows/ci.yml/runs")) {
      const page = Number(new URL(path, "https://x").searchParams.get("page"));
      const runs = page === 1 ? [run(10, 2699), { ...run(11, 2700), path: ".github/workflows/other.yml" }] : [{ ...run(12, 2701), run_attempt: 2 }];
      return { total_count: 3, workflow_runs: runs };
    }
    return { jobs: [job("Browser End-to-End Tests (1)", 0, 39, 61), job(AGGREGATOR, 61, 62, 62)] };
  };
  const report = await collect(api, { repository, since, until, timeoutMinutes: 60 });
  assert.equal(report.truncated, false);
  assert.deepEqual(report.metrics.map((m) => m.id), [10, 12]);
  // A rerun is measured on its first attempt, the one the queue waited on.
  assert.ok(paths.includes("/repos/example/project/actions/runs/12/attempts/1/jobs?per_page=100"));
  assert.ok(!paths.some((path) => path.includes("/attempts/2/")));
  assert.deepEqual(report.metrics.map((m) => m.rerun), [false, true]);
  const listing = new URL(paths[0], "https://x");
  assert.equal(listing.searchParams.get("created"), `${since}..${until}`);
  assert.equal(listing.searchParams.get("event"), "merge_group");
  assert.equal(listing.searchParams.get("status"), "completed");
  assert.deepEqual(report.summary.removalReasons, { checks_timed_out: 1, merged: 1 });
  assert.equal(report.summary.overTimeout, 2);
  const text = markdown(report);
  assert.match(text, /2 runs\./);
  assert.match(text, /#2699 removed with checks_timed_out/);
  // 62 minutes to the required result, of which the shard ran 22 and the aggregator 0.
  assert.match(text, /\| Critical path waiting \| 40\.0 \| 40\.0 \| 40\.0 \|/);
});

const timeline = (nodes, hasNextPage = false, endCursor = null) =>
  ({ data: { repository: { pullRequest: { timelineItems: { pageInfo: { hasNextPage, endCursor }, nodes } } } } });

test("removal history is read page by page, and an unbounded history is marked incomplete (#3343 review)", async () => {
  const afters = [];
  const paged = await listRemovals(async (path, body) => {
    afters.push(body.variables.after);
    return body.variables.after === null
      ? timeline([{ createdAt: at(0), reason: "merged" }], true, "cursor-1")
      : timeline([{ createdAt: at(1), reason: "checks_timed_out" }]);
  }, repository, 7);
  assert.deepEqual(afters, [null, "cursor-1"]);
  assert.deepEqual(paged.nodes.map((node) => node.reason), ["merged", "checks_timed_out"]);
  assert.equal(paged.truncated, false);
  const endless = await listRemovals(async () => timeline([], true, "next"), repository, 7);
  assert.equal(endless.truncated, true);
  await assert.rejects(listRemovals(async () => timeline([], true, null), repository, 7), /Unreadable merge-queue removals/);
  await assert.rejects(listRemovals(async () => ({ data: { repository: { pullRequest: { timelineItems: { nodes: [] } } } } }), repository, 7),
    /Unreadable merge-queue removals/);

  const report = await collect(async (path) => path === "/graphql" ? timeline([], true, "next")
    : path.includes("/workflows/") ? { total_count: 1, workflow_runs: [run(1, 5)] } : { jobs: [] },
  { repository, since: at(-1), until: at(1), timeoutMinutes: 120 });
  assert.equal(report.removalsTruncated, true);
  assert.match(markdown(report), new RegExp(`more than ${MAX_PAGES * 100} removals`));
});

test("removals are filtered by instant, whatever offset the bounds are written in (#3343 review)", async () => {
  const api = async (path) => path === "/graphql" ? timeline([{ createdAt: "2026-10-14T05:30:00Z", reason: "checks_timed_out" }])
    : path.includes("/workflows/") ? { total_count: 1, workflow_runs: [{ ...run(1, 5), created_at: "2026-10-14T05:00:00Z" }] } : { jobs: [] };
  const offset = await collect(api, { repository, since: "2026-10-14T00:00:00-05:00", until: "2026-10-14T01:00:00-05:00", timeoutMinutes: 120 });
  assert.equal(offset.summary.timedOut.length, 1);
  const outside = await collect(api, { repository, since: "2026-10-14T00:00:00Z", until: "2026-10-14T05:29:59.999Z", timeoutMinutes: 120 });
  assert.equal(outside.summary.timedOut.length, 0);
  const normalised = options(["--repo", repository, "--since", "2026-10-14T00:00:00-05:00", "--until", "2026-10-14T01:00:00-05:00"]);
  assert.equal(normalised.since, "2026-10-14T05:00:00.000Z");
  assert.equal(normalised.until, "2026-10-14T06:00:00.000Z");
});

test("the CLI never prints an unexpected exception's message (#3343 review)", async () => {
  const invoke = async (fetchImpl, argv = ["--repo", repository]) => {
    const errors = [], output = [];
    const code = await main(argv, { env: { GITHUB_TOKEN: "test-token" }, fetchImpl, out: (line) => output.push(line), err: (line) => errors.push(line) });
    return { code, errors, output };
  };
  const malformed = await invoke(async () => new Response("PRIVATE_RESPONSE_SENTINEL", { status: 200 }));
  assert.equal(malformed.code, 1);
  assert.deepEqual(malformed.errors, ["GitHub API request failed: unreadable response or transport error"]);
  const transport = await invoke(async () => { throw new Error("PRIVATE_RESPONSE_SENTINEL"); });
  assert.ok(!transport.errors.join("").includes("PRIVATE_RESPONSE_SENTINEL"));
  const denied = await invoke(async () => new Response("PRIVATE_RESPONSE_SENTINEL", { status: 403 }));
  assert.deepEqual(denied.errors, ["GitHub API request failed (HTTP 403)"]);
  const unreadable = await invoke(async () => Response.json({ message: "PRIVATE_RESPONSE_SENTINEL" }));
  assert.deepEqual(unreadable.errors, ["Unreadable workflow run listing"]);
  const badArgs = await invoke(async () => { throw new Error("unreached"); }, ["--repo", repository, "--since", "nope"]);
  assert.deepEqual(badArgs.errors, ["--since must be an ISO 8601 time"]);
  const noToken = await main(["--repo", repository], { env: {}, err: () => {}, out: () => {} });
  assert.equal(noToken, 1);
  const empty = await invoke(async () => Response.json({ total_count: 0, workflow_runs: [] }));
  assert.equal(empty.code, 0);
  assert.match(empty.output[0], /0 runs\./);
});

test("unreadable listings fail instead of reporting partial numbers", async () => {
  const opts = { repository, since: at(0), until: at(1), timeoutMinutes: 120 };
  await assert.rejects(collect(async () => ({ message: "nope" }), opts), /Unreadable workflow run listing/);
  await assert.rejects(collect(async (path) => path.includes("/workflows/") ? { total_count: 1, workflow_runs: [run(1, 5)] } : {}, opts), /Unreadable job listing/);
  await assert.rejects(collect(async (path) => path === "/graphql" ? { errors: [{}] } : path.includes("/workflows/")
    ? { total_count: 1, workflow_runs: [run(1, 5)] } : { jobs: [] }, opts), /Unreadable merge-queue removals/);
});

test("options default to the last 48 hours and validate their inputs", () => {
  const now = new Date("2026-10-16T12:00:00Z");
  assert.deepEqual(options(["--repo", repository], now), {
    repository, since: "2026-10-14T12:00:00.000Z", until: "2026-10-16T12:00:00.000Z", timeoutMinutes: 120, json: false,
  });
  assert.equal(options(["--repo", repository, "--timeout-minutes", "60", "--json"], now).timeoutMinutes, 60);
  for (const argv of [[], ["--repo", "bad repo"], ["--repo", repository, "--since", "yesterday"],
    ["--repo", repository, "--since", "2026-10-17T00:00:00Z"], ["--repo", repository, "--timeout-minutes", "0"]])
    assert.throws(() => options(argv, now));
});


test("all outcome states and absent evidence remain distinct", () => {
  assert.deepEqual(["success", "failure", "cancelled", "skipped", "neutral"].map((conclusion) => outcome({ status: "completed", conclusion })),
    ["passing", "failing", "cancelled", "skipped", "unmeasured"]);
  assert.equal(outcome({ status: "queued", conclusion: null }), "unfinished");
  assert.equal(outcome(null), "unmeasured");
  const empty = attemptRecord(repository, run(1, 1), [], { since: at(0), until: at(10) });
  assert.equal(empty.metrics.consumedRunnerMinutes, null);
  assert.equal(empty.metrics.nonTestOverheadMinutes, null);
  assert.equal(empty.metrics.requiredMinutes, null);
  const unfinished = attemptRecord(repository, run(1, 1), [{ ...job("Browser End-to-End Tests (1)", 0, 1, null), status: "in_progress" }], {});
  assert.equal(unfinished.jobs[0].state, "unfinished");
  assert.equal(unfinished.metrics.consumedRunnerMinutes, null);
  const skipped = attemptRecord(repository, run(1, 1), [job("worker", 0, 0, 0, "skipped")], {});
  assert.equal(skipped.metrics.nonTestOverheadMinutes, null);
  assert.equal(skipped.metrics.consumedRunnerMinutes, null);
  const backwards = attemptRecord(repository, run(1, 1), [job(AGGREGATOR, 0, 5, 1)], {});
  assert.equal(backwards.metrics.requiredMinutes, null);
  assert.equal(backwards.metrics.consumedRunnerMinutes, null);
});

test("GitHub queued-job start placeholders never become zero runner wait", () => {
  const queued = { ...job("worker", 0, 0, null), status: "queued", conclusion: null };
  const record = attemptRecord(repository, { ...run(1, 1), status: "queued", conclusion: null, run_started_at: at(0) }, [queued], {});
  assert.equal(record.state, "unfinished");
  assert.equal(record.startedAt, null);
  assert.equal(record.apiStartedAt, at(0));
  assert.equal(record.jobs[0].startedAt, null);
  assert.equal(record.jobs[0].apiStartedAt, at(0));
  assert.equal(record.jobs[0].runnerWaitMinutes, null);
  assert.equal(record.jobs[0].executionMinutes, null);
  const running = attemptRecord(repository, run(1, 1), [{ ...queued, status: "in_progress", started_at: at(3) }], {});
  assert.equal(running.jobs[0].runnerWaitMinutes, 3);
  assert.equal(running.jobs[0].executionMinutes, null);
});

test("terminal cancellation with no executed step never becomes runner execution", () => {
  const cancelled = { ...job("worker", 0, 0, 8, "cancelled"), status: "completed", runner_id: 0, steps: [] };
  const record = attemptRecord(repository, { ...run(1, 1), conclusion: "cancelled" }, [cancelled], {});
  assert.equal(record.jobs[0].state, "cancelled");
  assert.equal(record.jobs[0].apiStartedAt, at(0));
  assert.equal(record.jobs[0].startedAt, null);
  assert.equal(record.jobs[0].runnerWaitMinutes, null);
  assert.equal(record.jobs[0].executionMinutes, null);
  assert.equal(record.metrics.measuredRunnerMinutes, null);
  assert.equal(record.metrics.consumedRunnerMinutes, null);
  assert.equal(record.metrics.wallMinutes, null);
  const allocated = attemptRecord(repository, run(1, 1), [{ ...cancelled, started_at: at(3), steps: [
    { number: 1, name: "Setup", status: "completed", conclusion: "success", started_at: at(3), completed_at: at(8) },
  ] }], {});
  assert.equal(allocated.jobs[0].runnerWaitMinutes, 3);
  assert.equal(allocated.jobs[0].executionMinutes, 5);
});

test("job pagination does not turn a partial page into complete execution evidence", async () => {
  const paths = [];
  const result = await listJobs(async (path) => {
    paths.push(path);
    return { total_count: 2, jobs: [ { id: paths.length, ...job("worker", 0, 1, 2) } ] };
  }, repository, 5, 1);
  assert.equal(result.jobs.length, 2);
  assert.match(paths[1], /page=2$/);
  const partial = attemptRecord(repository, run(5, 1), result.jobs, {}, true);
  assert.equal(partial.metrics.consumedRunnerMinutes, null);
  assert.equal(partial.metrics.requiredMinutes, null);
  assert.equal(partial.metrics.measuredRunnerMinutes, 2);
});

test("event collection uses half-open windows, actual attempt outcomes and main pushes only", async () => {
  const first = { ...run(10, 5), head_sha: "a".repeat(40), workflow_id: 4, run_attempt: 2 };
  const calls = [];
  const api = async (path, body) => {
    calls.push(path);
    if (path === "/graphql") return timeline([]);
    if (path.includes("/workflows/")) {
      const event = new URL(path, "https://x").searchParams.get("event");
      const rows = event === "merge_group" ? [first, { ...first, id: 11, created_at: at(120) }]
        : event === "push" ? [{ ...first, id: 12, event, head_branch: "other" }] : [];
      return { total_count: rows.length, workflow_runs: rows };
    }
    if (path.includes("/jobs?")) return { total_count: 1, jobs: [{ id: calls.length, ...job(AGGREGATOR, 0, 1, 3) }] };
    const attempt = Number(path.split("/").at(-1));
    return { ...first, run_attempt: attempt, conclusion: attempt === 1 ? "failure" : "success" };
  };
  const report = await collectEvents(api, { repository, since: at(0), until: at(120), timeoutMinutes: 120 });
  assert.equal(report.records.length, 2);
  assert.deepEqual(report.records.map((r) => r.state), ["failing", "passing"]);
  assert.equal(report.records[1].metrics.requiredMinutes, null);
  assert.equal(report.records[1].jobs[0].runnerWaitMinutes, null);
  assert.equal(report.records[1].metrics.nonTestOverheadMinutes, null);
  assert.equal(report.records[1].metrics.consumedRunnerMinutes, null);
  assert.equal(report.summary.retryOnlyRuns.length, 1);
  assert.equal(report.summary.validationLag.oldestUnvalidatedChangeAgeMinutes, null);
  assert.equal(report.summary.validationLag.state, "not-yet-measurable");
});

test("combined reports deduplicate boundaries and compute percentiles from raw records", () => {
  const rows = [1, 2, 3, 100].map((value, i) => {
    const row = attemptRecord(repository, { ...run(i + 1, 1), head_sha: "a".repeat(40) }, [job(AGGREGATOR, 0, 0, value)], {});
    row.metrics.requiredMinutes = value;
    return row;
  });
  const report = (records, collectedAt) => ({ schemaVersion: 2, repository, collectedAt, windows: [{}],
    records, removals: [{ repository, pullRequest: 1, at: at(0), reason: "merged" }], pagination: [],
    summary: { cohorts: "DO NOT AVERAGE THIS" } });
  const combined = combineReports([report(rows.slice(0, 3), at(10)), report(rows.slice(2), at(11))]);
  assert.equal(combined.records.length, 4);
  assert.equal(combined.removals.length, 1);
  const cohort = combined.summary.cohorts.find((row) => row.event === "merge_group" && row.attemptClass === "first");
  assert.deepEqual(cohort.measures.requiredMinutes, { measured: 4, median: 2, p90: 100, max: 100 });
  assert.throws(() => combineReports([report([], at(0)), { ...report([], at(1)), repository: "other/repo" }]));
});

// A fake GitHub for sliced collection. `now` hides events that have not happened yet, and the run
// listing includes both ends of `created`, as GitHub's does.
const added = (minute) => ({ __typename: "AddedToMergeQueueEvent", createdAt: at(minute) });
const removed = (minute, reason) => ({ __typename: "RemovedFromMergeQueueEvent", createdAt: at(minute), reason });
const merged = (minute) => ({ __typename: "MergedEvent", createdAt: at(minute), commit: { oid: "c".repeat(40) } });
const queueApi = (pulls, now = Infinity) => {
  const runs = Object.entries(pulls).flatMap(([number, { runs: starts }]) => starts.map((start, i) =>
    ({ ...run(Number(number) * 100 + i, Number(number)), created_at: at(start), head_sha: "a".repeat(40) })));
  const api = async (path, body) => {
    api.calls++;
    if (path === "/graphql") return timeline(pulls[body.variables.number].events.filter((event) => Date.parse(event.createdAt) <= Date.parse(at(0)) + now * 60_000 &&
      (body.query.includes("MERGED_EVENT") || event.__typename === "RemovedFromMergeQueueEvent")));
    if (path.includes("/workflows/")) {
      const query = new URL(path, "https://x").searchParams;
      const [since, until] = query.get("created").split("..").map(Date.parse);
      const rows = query.get("event") === "merge_group" ? runs.filter((row) => Date.parse(row.created_at) >= since && Date.parse(row.created_at) <= until) : [];
      return { total_count: rows.length, workflow_runs: rows };
    }
    if (path.includes("/jobs?")) return { total_count: 0, jobs: [] };
    return runs.find((row) => row.id === Number(path.split("/").at(-3)));
  };
  api.calls = 0;
  return api;
};
const slice = (api, since, until) => collectEvents(api, { repository, since: at(since), until: at(until), timeoutMinutes: 120 });
const queueView = ({ removals, queueEpisodes, outsideWindow }) => {
  const sorted = (rows) => rows.map((row) => JSON.stringify(row)).sort();
  return { removals: sorted(removals), queueEpisodes: sorted(queueEpisodes), outsideRemovals: sorted(outsideWindow.removals),
    outsideEpisodes: sorted(outsideWindow.queueEpisodes), stillQueued: sorted(outsideWindow.stillQueued), unrecorded: outsideWindow.unrecordedWindows };
};
const crossing = {
  // Merges across the first edge, with the 'merged' removal that precedes it.
  1: { runs: [50], events: [added(45), removed(66, "merged"), merged(67)] },
  // Ejected across the first edge, never merged.
  2: { runs: [55], events: [added(54), removed(70, "checks_timed_out")] },
  // Ejected before it had a run, then run and merged in the next slice.
  3: { runs: [75], events: [added(10), removed(20, "manual"), added(74), removed(89, "merged"), merged(90)] },
  // Everything inside one slice, with a run in each of two slices.
  4: { runs: [5, 65], events: [added(4), removed(30, "failed_checks"), added(64), removed(79, "merged"), merged(80)] },
  // Starts in the first slice and merges in the third.
  5: { runs: [58], events: [added(57), removed(130, "merged"), merged(131)] },
  // Run, removal and merge exactly on a shared edge.
  6: { runs: [60], events: [added(59), removed(120, "merged"), merged(120)] },
  // Ends after everything collected here.
  7: { runs: [170], events: [added(169), removed(200, "merged"), merged(201)] },
};

test("adjacent slices combine to the queue events of one unsliced collection, each exactly once (#4559)", async () => {
  const whole = await slice(queueApi(crossing), 0, 180);
  const slices = [await slice(queueApi(crossing), 0, 60), await slice(queueApi(crossing), 60, 120), await slice(queueApi(crossing), 120, 180)];
  assert.deepEqual(whole.queueEpisodes.map((row) => row.pullRequest).sort(), [1, 3, 4, 5, 6]);
  assert.equal(whole.removals.length, 8);
  const combined = combineReports(slices);
  assert.deepEqual(queueView(combined), queueView(whole));
  assert.equal(combined.records.length, whole.records.length);
  const episode = combined.queueEpisodes.filter((row) => row.pullRequest === 1);
  assert.deepEqual(episode, [{ repository, pullRequest: 1, enteredAt: at(45), mergedAt: at(67), mergeSha: "c".repeat(40), minutes: 22, state: "measured" }]);
  assert.deepEqual(combined.removals.filter((row) => row.pullRequest === 2), [{ repository, pullRequest: 2, at: at(70), reason: "checks_timed_out" }]);
  // Order, stepwise combination and a repeated or overlapping slice change nothing.
  for (const reports of [[...slices].reverse(), [combineReports(slices.slice(0, 2)), slices[2]], [slices[0], combineReports(slices.slice(1))],
    [combineReports([slices[0], slices[2]]), slices[1]], [...slices, slices[0]], [...slices, await slice(queueApi(crossing), 30, 100)]])
    assert.deepEqual(queueView(combineReports(reports)), queueView(whole));
});

test("one slice counts only its own window and names what crossed its edge, with no extra API calls (#4559)", async () => {
  const api = queueApi(crossing);
  const first = await slice(api, 0, 60);
  assert.deepEqual(first.queueEpisodes, []);
  assert.deepEqual(first.removals, [{ repository, pullRequest: 4, at: at(30), reason: "failed_checks" }]);
  assert.deepEqual(first.outsideWindow.queueEpisodes.map((row) => row.pullRequest).sort(), [1, 4, 5]);
  assert.deepEqual(first.outsideWindow.removals.map((row) => row.pullRequest).sort(), [1, 2, 4, 5]);
  assert.match(markdown(first), /Outside the window, not counted: 3 merges and 4 removals of tracked pull requests \(#1, #2, #4, #5\)/);
  // Three listings, then an attempt and its jobs per run, then one history per tracked pull request.
  assert.equal(api.calls, 3 + 4 * 2 + 4);
  // Combining a slice with itself, as a comparison does, never counts events outside its window.
  assert.deepEqual(queueView(combineReports([first])), queueView(first));
  assert.equal(compareReports(first, await slice(queueApi(crossing), 60, 120)).before.mergedQueueLatencyMinutes.measured, 0);
});

test("an entry that had not ended when its slice was collected is flagged until its outcome is known (#4559)", async () => {
  const early = await slice(queueApi(crossing, 60), 0, 60);
  assert.deepEqual(early.outsideWindow.stillQueued.map((row) => row.pullRequest), [1, 2, 5]);
  const later = [await slice(queueApi(crossing), 60, 120), await slice(queueApi(crossing), 120, 180)];
  const combined = combineReports([early, ...later]);
  // The later slices never track these pull requests, so the loss is stated, not silent.
  assert.deepEqual(combined.outsideWindow.stillQueued, early.outsideWindow.stillQueued);
  assert.match(markdown(combined), /Still queued when collected: #1, #2, #5\./);
  // Recollecting that one slice restores the unsliced result.
  const whole = await slice(queueApi(crossing), 0, 180);
  assert.deepEqual(queueView(combineReports([early, ...later, await slice(queueApi(crossing), 0, 60)])), queueView(whole));
  // Between a 'merged' removal and its merge event the entry has not ended.
  const between = await slice(queueApi(crossing, 66), 0, 60);
  assert.ok(between.outsideWindow.removals.some((row) => row.pullRequest === 1 && row.reason === "merged"));
  assert.ok(combineReports([between]).outsideWindow.stillQueued.some((row) => row.pullRequest === 1));
  // A cut-short history is truncated, not evidence that an entry is still open.
  const cut = await queueHistory(async () => timeline([added(0)], true, "next"), repository, 1);
  assert.deepEqual([cut.truncated, cut.queuedSince], [true, null]);
});

test("an ejection that lands while a slice is being collected is recorded or flagged, never lost (#4559 review)", async () => {
  // #2 is ejected at minute 70. Whatever number of history reads finished before that, the first
  // slice must hold the removal or still list the entry as queued.
  const reads = 2;
  for (let before = 0; before <= reads; before++) {
    const [early, late] = [queueApi(crossing, 69), queueApi(crossing)];
    let histories = 0;
    const api = (path, body) => (path === "/graphql" && body.variables.number === 2 && histories++ < before ? early : late)(path, body);
    const first = await slice(api, 0, 60);
    const combined = combineReports([first, await slice(queueApi(crossing), 60, 120)]);
    const counted = combined.removals.filter((row) => row.pullRequest === 2).length;
    const flagged = combined.outsideWindow.stillQueued.filter((row) => row.pullRequest === 2).length;
    assert.equal(counted + flagged, 1, `${before} histories read before the ejection`);
    assert.equal(counted, before === 0 ? 1 : 0);
  }
});

test("reports without boundary records say so after combining (#4559)", async () => {
  const [first, second] = [await slice(queueApi(crossing), 0, 60), await slice(queueApi(crossing), 60, 120)];
  delete first.outsideWindow;
  const combined = combineReports([first, second]);
  assert.deepEqual(combined.outsideWindow.unrecordedWindows, first.windows);
  assert.deepEqual(combineReports([combined, await slice(queueApi(crossing), 120, 180)]).outsideWindow.unrecordedWindows, first.windows);
  assert.match(markdown(combined), /Windows collected without boundary records: 1\./);
});

test("the completed-run view uses half-open windows and records removals that cross them (#4559)", async () => {
  const day = (since, until) => collect(queueApi(crossing), { repository, since: at(since), until: at(until), timeoutMinutes: 120 });
  const whole = await day(0, 180), slices = [await day(0, 60), await day(60, 120), await day(120, 180)];
  // The run on the shared edge belongs to the later slice only.
  assert.deepEqual(slices.map((report) => report.metrics.filter((row) => row.pullRequest === 6).length), [0, 1, 0]);
  assert.equal(slices.reduce((sum, report) => sum + report.metrics.length, 0), whole.metrics.length);
  const id = (row) => `${row.pullRequest}/${row.at}/${row.reason}`;
  const counted = slices.flatMap((report) => report.removals.map(id));
  assert.equal(new Set(counted).size, counted.length);
  const recorded = slices.flatMap((report) => report.outsideWindow.removals).filter((row) =>
    Date.parse(row.at) >= Date.parse(at(0)) && Date.parse(row.at) < Date.parse(at(180))).map(id);
  assert.deepEqual([...new Set([...counted, ...recorded])].sort(), whole.removals.map(id).sort());
  assert.match(markdown(slices[0]), /Outside the window, not counted: 0 merges and 4 removals/);
});

test("before/after comparisons keep natural windows, outcomes and incomplete evidence separate", () => {
  const row = (id, conclusion) => attemptRecord(repository, { ...run(id, 1), conclusion, head_sha: "a".repeat(40) }, [], {});
  const report = (records, since, until) => ({ schemaVersion: 2, repository, collectedAt: until,
    windows: [{ since, until }], records, removals: [], pagination: [], queueEpisodes: [],
    attemptsTruncated: false, removalsTruncated: false });
  const before = report([row(1, "success"), row(2, "cancelled")], at(0), at(10));
  const after = report([row(3, "failure")], at(10), at(20));
  const result = compareReports(before, after);
  assert.equal(result.before.cohorts.find((c) => c.event === "merge_group" && c.attemptClass === "first").cancellationFraction, 0.5);
  assert.equal(result.after.records, 1);
  assert.equal(result.after.mergedQueueLatencyMinutes.measured, 0);
  assert.equal(result.after.cohorts[2].passing.requiredMinutes.measured, 0);
  assert.equal(compareReports(before, { ...after, attemptsTruncated: true }).after.incomplete, true);
  assert.throws(() => compareReports(before, { ...after, repository: "other/project" }), /same repository/);
  assert.throws(() => compareReports(before, { ...after, windows: [{ since: at(9), until: at(20) }] }), /nonoverlapping/);
  assert.throws(() => compareReports(before, { ...after, records: before.records }), /repeats a run/);
  assert.throws(() => compareReports(before, { ...after, windows: [{}] }), /valid windows/);
  assert.throws(() => options(["--repo", repository, "--baseline", "before.json"]), /offline/);
  assert.equal(options(["--input", "after.json", "--baseline", "before.json"]).baseline, "before.json");
});

test("queue-to-merge measures only a surviving enqueue, without attributing an old entry", async () => {
  const report = await queueHistory(async () => timeline([
    { __typename: "AddedToMergeQueueEvent", createdAt: at(0) },
    { __typename: "RemovedFromMergeQueueEvent", createdAt: at(20) },
    { __typename: "AddedToMergeQueueEvent", createdAt: at(30) },
    { __typename: "MergedEvent", createdAt: at(50), commit: { oid: "c".repeat(40) } },
    { __typename: "MergedEvent", createdAt: at(60) },
  ]), repository, 1);
  assert.equal(report.episodes[0].minutes, 20);
  assert.equal(report.episodes[1].minutes, null);
  assert.equal(report.episodes[1].state, "unmeasured");
});

test("a merged queue removal before MergedEvent preserves the successful episode", async () => {
  const report = await queueHistory(async () => timeline([
    { __typename: "AddedToMergeQueueEvent", createdAt: at(0) },
    { __typename: "RemovedFromMergeQueueEvent", createdAt: at(5), reason: "checks_timed_out" },
    { __typename: "AddedToMergeQueueEvent", createdAt: at(10) },
    { __typename: "RemovedFromMergeQueueEvent", createdAt: at(49), reason: "merged" },
    { __typename: "MergedEvent", createdAt: at(50), commit: { oid: "c".repeat(40) } },
  ]), repository, 1);
  assert.equal(report.episodes[0].minutes, 40);
  assert.equal(report.episodes[0].enteredAt, at(10));
  assert.equal(report.episodes[0].state, "measured");
});

test("optional timing transport failure cannot discard collected metadata", async () => {
  const unavailable = await readTimingLog("token", repository, 1, async () => new Response(null, { status: 302 }));
  assert.equal(unavailable.state, "unmeasured");
  let calls = 0;
  const timedOut = await readTimingLog("token", repository, 1, async () => {
    if (++calls === 1) return new Response(null, { status: 302, headers: { location: "https://x.blob.core.windows.net/log" } });
    throw new DOMException("PRIVATE_SENTINEL", "AbortError");
  });
  assert.equal(timedOut.state, "unmeasured");
  assert.ok(!JSON.stringify(timedOut).includes("PRIVATE_SENTINEL"));
});

test("CLI routing projections bind run, attempt and PR head before changing tested identity", async () => {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const source = { ...run(1, 1), event: "pull_request", head_branch: "feature/example", head_sha: "a".repeat(40) };
  const evidence = browserEvidence({ policy: PR_BROWSER_POLICY, mode: "fast", inventoryCount: 7,
    inventoryId: hash("inventory"), selectedFileIds: CRITICAL_BROWSER_FILES.map((file) => hash(`apps/web/e2e/${file}`)),
    context: { base: "b".repeat(40), tested: "c".repeat(40), head: source.head_sha, diffBase: "b".repeat(40) } },
    { GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" });
  assert.ok(evidence);
  for (const change of [{}, { runId: "2" }, { attempt: 2 }, { changeHeadSha: "d".repeat(40) }]) {
    let result;
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname.endsWith(".blob.core.windows.net"))
        return new Response(BROWSER_SELECTION_MARKER + JSON.stringify({ ...evidence, context: { ...evidence.context, ...change } }));
      if (parsed.pathname.endsWith("/jobs/44/logs"))
        return new Response(null, { status: 302, headers: { location: "https://safe.blob.core.windows.net/job" } });
      if (parsed.pathname.endsWith("/workflows/ci.yml/runs")) {
        const rows = parsed.searchParams.get("event") === "pull_request" ? [source] : [];
        return Response.json({ total_count: rows.length, workflow_runs: rows });
      }
      if (parsed.pathname.endsWith("/runs/1/attempts/1")) return Response.json(source);
      if (parsed.pathname.endsWith("/runs/1/attempts/1/jobs")) return Response.json({ total_count: 1,
        jobs: [{ ...job("PR Suite Routing", 0, 0, 1), id: 44, status: "completed",
          steps: [{ name: "Compute Trusted PR Route", status: "completed", conclusion: "success", started_at: at(0), completed_at: at(1) }] }] });
      throw Error("Unexpected fake API path");
    };
    const errors = [];
    const code = await main(["--repo", repository, "--all-events", "--json", "--since", at(-1), "--until", at(2), "--timing-job", "44"],
      { env: { GITHUB_TOKEN: "test-token" }, fetchImpl, out: (value) => { result = JSON.parse(value); }, err: (value) => errors.push(value) });
    assert.equal(code, 0, errors.join("\n"));
    const record = result.records[0], valid = Object.keys(change).length === 0;
    assert.equal(record.testedSha, valid ? "c".repeat(40) : null);
    assert.equal(record.suiteRevision, valid ? "c".repeat(40) : null);
    assert.equal(record.jobs[0].testTiming.browserSelections.length, valid ? 1 : 0);
  }
});

test("missing timing SHA never erases known source evidence", () => {
  const record = attemptRecord(repository, { ...run(1, 1), head_sha: "a".repeat(40) }, [], {});
  applyTimingContext(record, { context: { runId: "1", attempt: 1, testedSha: null, workflowSha: "b".repeat(40) } });
  assert.equal(record.testedSha, "a".repeat(40));
  assert.equal(record.suiteRevision, "a".repeat(40));
  assert.equal(record.workflowRevision.executedSourceSha, "b".repeat(40));
  assert.equal(record.workflowRevision.state, "source-measured");
  applyTimingContext(record, { context: { runId: "1", attempt: 2, testedSha: "c".repeat(40), workflowSha: null } });
  assert.equal(record.testedSha, "a".repeat(40));
});

test("log collection projects marker lines and never forwards bearer authorization", async () => {
  const { TimingSummary, TIMING_MARKER } = await import("./ci-timing.mjs");
  const safe = new TimingSummary("browser");
  safe.add({ file: process.cwd() + "/test.spec.ts", name: "PRIVATE_SENTINEL", durationMs: 5, state: "passing", retry: 1 });
  const calls = [];
  const result = await readTimingLog("secret-token", repository, 1, async (url, options) => {
    calls.push({ url: String(url), options });
    return calls.length === 1 ? new Response(null, { status: 302, headers: { location: "https://example.blob.core.windows.net/private" } })
      : new Response("PRIVATE_LOG_SENTINEL\n2026-10-22 " + TIMING_MARKER + JSON.stringify({ ...safe.result(), secret: "PRIVATE_SENTINEL" }) + "\n");
  });
  assert.equal(result.state, "measured");
  assert.equal(result.summaries[0].retryOnly, 1);
  assert.equal(calls[1].options.headers, undefined);
  assert.ok(!JSON.stringify(result).includes("PRIVATE"));
});
