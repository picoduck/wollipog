import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  allocated, analyze, cachedApi, category, collectOccupancy, combineOccupancy, combineQueueWaitDays, dropCopiedJobs, main, mergeGroupCriticalWaits,
  modeledRequiredMinutes, options, parseScenario, projectJob, replay, runnerClass, runningAt, scenarios, timeline, withinWindow,
} from "./ci-runner-occupancy.mjs";
import { AGGREGATOR, markdown as queueWaitMarkdown, summarize } from "./merge-queue-wait-report.mjs";

const repository = "example/project";
const at = (minute) => new Date(Date.UTC(2026, 9, 27, 12, 0) + minute * 60_000).toISOString();
const step = { conclusion: "success", started_at: at(0) };
const rawJob = (id, name, created, started, completed, extra = {}) => ({
  id, name, status: "completed", conclusion: "success", created_at: at(created), started_at: at(started), completed_at: at(completed),
  runner_id: 7, runner_group_name: "GitHub Actions", labels: ["ubuntu-24.04"], steps: [{ ...step, started_at: at(started), completed_at: at(completed) }], ...extra,
});
const rawRun = (id, extra = {}) => ({
  id, path: ".github/workflows/ci.yml", event: "merge_group", status: "completed", conclusion: "success",
  run_attempt: 1, created_at: at(0), head_branch: "gh-readonly-queue/main/pr-1-" + "a".repeat(40), ...extra,
});
const job = (runId, name, created, started, completed, extra = {}) =>
  projectJob(rawRun(runId, extra.run), { run_attempt: extra.attempt ?? 1, ...rawJob(extra.id ?? runId * 100 + created, name, created, started, completed, extra.job) });
const window = { since: at(0), until: at(60) };

test("a job held a runner only with a runner id or executed steps", () => {
  assert.equal(allocated(rawJob(1, "a", 0, 1, 5)), true);
  // Cancelled while queued: GitHub keeps a start placeholder but never assigned a runner.
  assert.equal(allocated(rawJob(1, "a", 0, 0, 8, { conclusion: "cancelled", runner_id: 0, steps: [] })), false);
  assert.equal(allocated(rawJob(1, "a", 0, 0, 8, { conclusion: "cancelled", runner_id: 0, steps: [{ conclusion: "skipped", started_at: at(0) }] })), false);
  assert.equal(allocated(rawJob(1, "a", 0, 0, 8, { conclusion: "cancelled", runner_id: 0 })), true);
  assert.equal(allocated(rawJob(1, "a", 0, 0, 0, { conclusion: "skipped" })), false);
  assert.equal(allocated(rawJob(1, "a", 0, null, null, { status: "queued", started_at: null, runner_id: 0, steps: [] })), false);
  assert.equal(allocated({ ...rawJob(1, "a", 0, 1, 5), status: "in_progress", completed_at: null, runner_id: 0, steps: [] }), true);
});

test("runner classes and categories come from labels and the workflow file", () => {
  assert.equal(runnerClass(["ubuntu-24.04"]), "linux");
  assert.equal(runnerClass(["windows-latest"]), "windows");
  assert.equal(runnerClass(["macos-15"]), "macos");
  assert.equal(runnerClass(["self-hosted", "linux"]), "self-hosted");
  assert.equal(runnerClass(["wollipog-release-finalizer"]), "other");
  assert.equal(runnerClass([]), "unknown");
  assert.equal(category({ path: ".github/workflows/main-rolling-validation.yml", event: "workflow_dispatch" }), "main-rolling-validation/workflow_dispatch");
  assert.equal(category({ path: "dynamic/dependabot/dependabot-updates", event: "dynamic" }), "dependabot-updates/dynamic");
});

test("projected jobs keep only API metadata", () => {
  const projected = job(1, "Browser End-to-End Tests (1)", 0, 2, 30, { job: { runner_name: "GitHub Actions 12", steps: [{ ...step, name: "secret step" }] } });
  assert.deepEqual(Object.keys(projected).sort(), ["allocated", "apiStartedAt", "attempt", "branch", "category", "completedAt", "conclusion",
    "createdAt", "event", "hosted", "jobId", "name", "pullRequest", "runId", "runnerClass", "status", "steps", "timingQuality", "workflow"]);
  assert.equal(projected.hosted, true);
  assert.equal(job(1, "a", 0, 1, 2, { job: { runner_group_name: "Default" } }).hosted, false);
});

test("a rerun's copied jobs are counted once, at their original attempt", () => {
  const original = job(1, "Unit", 0, 1, 20, { id: 1 });
  const copy = job(1, "Unit", 40, 1, 20, { id: 2, attempt: 2 });
  const retried = job(1, "Browser", 40, 41, 60, { id: 3, attempt: 2 });
  const kept = dropCopiedJobs([copy, retried, original]);
  assert.deepEqual(kept.map((item) => item.jobId).sort(), [1, 3]);
});

test("the timeline counts running and queued jobs, clipped to the window", () => {
  const segments = timeline([
    job(1, "a", -10, 5, 20),
    job(1, "b", 0, 10, 30),
    job(2, "cancelled while queued", 15, 15, 25, { job: { conclusion: "cancelled", runner_id: 0, steps: [] } }),
    job(2, "skipped", 0, 0, 0, { job: { conclusion: "skipped" } }),
  ], at(0), at(60));
  assert.deepEqual(segments.map(([a, b, r, q]) => [(a - Date.parse(at(0))) / 60_000, (b - Date.parse(at(0))) / 60_000, r, q]), [
    [0, 5, 0, 2], [5, 10, 1, 1], [10, 15, 2, 0], [15, 20, 2, 1], [20, 25, 1, 1], [25, 30, 1, 0], [30, 60, 0, 0],
  ]);
  assert.equal(runningAt(segments, Date.parse(at(12))), 2);
  assert.equal(runningAt(segments, Date.parse(at(55))), 0);
});

test("analysis attributes runner minutes and waits per workflow and event, and measures saturation", () => {
  const report = {
    kind: "runner-occupancy", repository, since: window.since, until: window.until, collectedAt: at(70),
    runListingTruncated: false, jobListingsTruncated: 0, attemptsTruncated: 0,
    runs: [{ id: 1, category: "ci/merge_group", status: "completed", conclusion: "success", createdAt: at(0) },
      { id: 2, category: "ci/pull_request", status: "completed", conclusion: "success", createdAt: at(0) },
      { id: 3, category: "pr-ci-supersede/workflow_run", status: "completed", conclusion: "skipped", createdAt: at(0) }],
    jobs: [
      job(1, "Unit", 0, 0, 20),
      job(1, "Browser", 0, 10, 40),
      job(2, "Unit", 0, 0, 30, { run: { event: "pull_request" } }),
    ],
  };
  report.jobs[2].category = "ci/pull_request";
  const result = analyze(report, { ceiling: 2, longWaitMinutes: 5 });
  assert.equal(result.totalRunnerMinutes, 80);
  assert.equal(result.categories["ci/merge_group"].runnerMinutes, 50);
  assert.equal(result.categories["ci/merge_group"].runnerWait.max, 10);
  assert.equal(result.categories["ci/pull_request"].share, 30 / 80);
  assert.equal(result.categories["pr-ci-supersede/workflow_run"].skippedRuns, 1);
  // 0-10: two running and Browser queued at the ceiling; 10-20: three running.
  assert.equal(result.occupancy.peakRunning, 3);
  assert.equal(result.occupancy.peakDemand, 3);
  assert.equal(result.occupancy.queuedJobMinutes, 10);
  assert.equal(result.occupancy.queuedNearCeilingShare, 1);
  assert.equal(result.longWaits.jobs, 1);
  assert.equal(result.longWaits.runningAtCreation.median, 2);
  assert.equal(result.days["2026-10-27"]["ci/merge_group"], 50);
  assert.equal(result.hours[12].peakRunning, 3);
});

test("merge-group critical-path waits follow the merge-queue report's dependency model", () => {
  const runs = [{ id: 9, createdAt: at(0) }];
  const jobs = [
    job(9, "Typecheck, Unit Tests & Bundles", 0, 1, 20),
    job(9, "Browser End-to-End Tests (3)", 0, 40, 58),
    job(9, AGGREGATOR, 58, 62, 63),
    job(9, "Browser End-to-End Tests (3)", 70, 71, 80, { id: 5, attempt: 2 }),
  ];
  const result = mergeGroupCriticalWaits(jobs, runs);
  assert.equal(result.measured, 1);
  assert.deepEqual(Object.keys(result.jobs).sort(), [AGGREGATOR, "Browser End-to-End Tests (3)"].sort());
  assert.equal(result.jobs["Browser End-to-End Tests (3)"].runnerWait.median, 40);
  assert.equal(result.jobs[AGGREGATOR].runnerWait.median, 4);
});

test("a sub-window keeps earlier runs occupying runners but attributes only its own runs", () => {
  const report = combineOccupancy([{ kind: "runner-occupancy", repository, since: at(-60), until: at(60), collectedAt: at(70),
    runListingTruncated: false, jobListingsTruncated: 0, attemptsTruncated: 0,
    runs: [{ id: 1, category: "ci/merge_group", status: "completed", createdAt: at(-30) },
      { id: 2, category: "ci/merge_group", status: "completed", createdAt: at(5) }],
    jobs: [job(1, "Browser", -30, -20, 30), job(2, "Unit", 5, 10, 20)] }]);
  const result = analyze(withinWindow(report, { since: at(0), until: at(60) }));
  assert.equal(result.completeness.runs, 1);
  assert.equal(result.totalRunnerMinutes, 10);
  assert.equal(result.occupancy.peakRunning, 2);
  assert.throws(() => withinWindow(report, { since: at(-120), until: at(0) }), /inside the collected windows/);
  const split = analyze(withinWindow(report, [{ since: at(-40), until: at(-20) }, { since: at(0), until: at(60) }]));
  assert.equal(split.completeness.runs, 2);
  assert.equal(split.occupancy.observedMinutes, 80);
  assert.throws(() => withinWindow(report, [{ since: at(0), until: at(30) }, { since: at(20), until: at(40) }]), /nonoverlapping/);
});

test("combining collections deduplicates shared-boundary runs and jobs", () => {
  const first = { kind: "runner-occupancy", repository, since: at(0), until: at(30), collectedAt: at(31),
    runListingTruncated: false, jobListingsTruncated: 0, attemptsTruncated: 0,
    runs: [{ id: 1 }], jobs: [job(1, "a", 0, 1, 2, { id: 11 })] };
  const second = { ...first, since: at(30), until: at(60), collectedAt: at(61), runs: [{ id: 1 }, { id: 2 }],
    jobs: [job(1, "a", 0, 1, 2, { id: 11 }), job(2, "b", 30, 31, 32, { id: 12 })] };
  const combined = combineOccupancy([second, first]);
  assert.equal(combined.runs.length, 2);
  assert.equal(combined.jobs.length, 2);
  assert.equal(combined.since, at(0));
  assert.equal(combined.until, at(60));
  assert.throws(() => combineOccupancy([first, { ...second, repository: "other/repo" }]), /one repository/);
});

test("collection lists runs in slices, skips all-skipped runs and reads every attempt's jobs", async () => {
  const calls = [];
  const runs = [rawRun(1), rawRun(2, { conclusion: "skipped" }), rawRun(3, { run_attempt: 2 }),
    rawRun(4, { created_at: at(60 * 7) })];
  const api = async (path) => {
    calls.push(path);
    if (path.includes("/actions/runs?")) {
      const range = decodeURIComponent(/created=([^&]+)/.exec(path)[1]).split("..");
      const listed = runs.filter((run) => run.created_at >= range[0] && run.created_at <= range[1]);
      return { total_count: listed.length, workflow_runs: listed };
    }
    const [, id, attempt] = /runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(path);
    return { total_count: 1, jobs: [rawJob(Number(id) * 10 + Number(attempt), "Unit", 0, 1, 5)] };
  };
  const report = await collectOccupancy(api, { repository, since: at(0), until: at(60 * 7) });
  assert.equal(calls.filter((path) => path.includes("/actions/runs?")).length, 2);
  assert.deepEqual(report.runs.map((run) => run.id), [1, 2, 3]);
  assert.deepEqual(report.jobs.map((item) => [item.runId, item.attempt]), [[1, 1], [3, 1], [3, 2]]);
  assert.equal(calls.some((path) => path.includes("runs/2/")), false);
});

test("the cache serves settled responses, refetches unsettled ones and stops at the rate-limit floor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "occupancy-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let remaining = 5000, fetched = 0;
  const api = async (path) => {
    if (path === "/rate_limit") return { resources: { core: { remaining }, graphql: { remaining: 5000 } } };
    fetched++;
    return path === "/live" ? { workflow_runs: [{ status: "in_progress" }] } : { workflow_runs: [{ status: "completed" }] };
  };
  const cached = cachedApi(api, dir, { floor: 1000, checkEvery: 3 });
  await cached("/done");
  await cached("/done");
  await cached("/live");
  await cached("/live");
  assert.equal(fetched, 3);
  assert.equal((await readdir(dir)).length, 1);
  remaining = 999;
  await assert.rejects(cached("/other"), /budget floor 1000 reached after 3 calls/);
  assert.equal(fetched, 3);
  assert.deepEqual(await cached("/done"), { workflow_runs: [{ status: "completed" }] });
});

test("the wrapper's own calls never take a quota below the floor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "occupancy-floor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let remaining = 1003;
  const api = async (path) => path === "/rate_limit"
    ? { resources: { core: { remaining }, graphql: { remaining: 5000 } } }
    : (remaining--, { status: "completed" });
  const cached = cachedApi(api, dir, { floor: 1000 });
  let served = 0;
  await assert.rejects(async () => {
    for (let i = 0; i < 10; i++, served++) await cached(`/item/${i}`);
  }, /budget floor 1000 reached after 3 calls/);
  assert.equal(served, 3);
  assert.equal(remaining, 1000);
});

// Hold real ENOENT cache misses at the filesystem boundary, before admission. Launching
// Promise.all alone does not make those asynchronous misses finish in the same turn.
async function gatedCacheMisses(t, dir) {
  const readFile = fs.readFile;
  const misses = [];
  let completed = 0;
  const ready = Promise.withResolvers();
  t.mock.method(fs, "readFile", async (file, ...args) => {
    if (dirname(file) !== dir) return readFile(file, ...args);
    const gate = Promise.withResolvers();
    // Record invocation order, independent of filesystem completion order.
    misses.push(gate);
    let miss;
    try {
      return await readFile(file, ...args);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      miss = error;
    }
    if (++completed === 6) ready.resolve();
    await gate.promise;
    throw miss;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { misses, ready: ready.promise };
}

test("concurrent callers share an active quota refresh and cannot jointly cross the floor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "occupancy-concurrent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let remaining = 1002, reads = 0;
  const cache = await gatedCacheMisses(t, dir);
  const refreshes = [Promise.withResolvers(), Promise.withResolvers()];
  const started = refreshes.map(() => Promise.withResolvers());
  const finishCalls = Promise.withResolvers();
  const api = async (path) => {
    if (path === "/rate_limit") {
      const index = reads++;
      const snapshot = remaining;
      started[index]?.resolve();
      await refreshes[index]?.promise;
      return { resources: { core: { remaining: snapshot }, graphql: { remaining: 5000 } } };
    }
    await finishCalls.promise;
    remaining--;
    return { status: "completed" };
  };
  const cached = cachedApi(api, dir, { floor: 1000 });
  const pending = Promise.allSettled(Array.from({ length: 6 }, (_, i) => cached(`/item/${i}`)));
  await cache.ready;
  cache.misses.forEach((gate) => gate.resolve());
  await started[0].promise;
  refreshes[0].resolve();
  await started[1].promise;
  // Both data calls remain in flight: the second read must reserve their quota.
  refreshes[1].resolve();
  finishCalls.resolve();
  const results = await pending;
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  assert.equal(remaining, 1000);
  assert.equal(reads, 2, `expected two shared quota refreshes, observed ${reads}`);
});

test("late cache misses refresh separately after a shared quota refresh has settled", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "occupancy-late-misses-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cache = await gatedCacheMisses(t, dir);
  let remaining = 1002, reads = 0;
  const api = async (path) => {
    if (path === "/rate_limit") {
      reads++;
      return { resources: { core: { remaining }, graphql: { remaining: 5000 } } };
    }
    remaining--;
    return { status: "in_progress" };
  };
  const cached = cachedApi(api, dir, { floor: 1000 });
  const calls = Array.from({ length: 6 }, (_, i) => cached(`/item/${i}`));
  const pending = Promise.allSettled(calls);
  await cache.ready;
  cache.misses[0].resolve();
  cache.misses[1].resolve();
  await Promise.all(calls.slice(0, 2));
  for (let i = 2; i < 6; i++) {
    cache.misses[i].resolve();
    await assert.rejects(calls[i], /budget floor 1000 reached after 2 calls/);
  }
  const results = await pending;
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  assert.equal(remaining, 1000);
  // One initial refresh admits two calls. Four misses arriving after it settled each
  // retry the exempt endpoint, so the old reads <= 3 bound was not valid.
  assert.equal(reads, 5, `expected one shared and four late quota refreshes, observed ${reads}`);
});

test("a quota read that started before a call finished does not count that call as spent", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "occupancy-stale-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The quota snapshot is taken when the read starts and returned later; data calls spend at once.
  let remaining = 1001;
  const api = async (path) => {
    if (path === "/rate_limit") {
      const snapshot = remaining;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { resources: { core: { remaining: snapshot }, graphql: { remaining: 5000 } } };
    }
    remaining--;
    return { status: "completed" };
  };
  const cached = cachedApi(api, dir, { floor: 1000 });
  await Promise.allSettled(Array.from({ length: 4 }, (_, i) => cached(`/item/${i}`)));
  assert.equal(remaining, 1000);
});

test("combining refreshed snapshots of the same hours counts their time once", () => {
  const report = { kind: "runner-occupancy", repository, since: at(0), until: at(60), collectedAt: at(70),
    runListingTruncated: false, jobListingsTruncated: 0, attemptsTruncated: 0, runs: [], jobs: [job(1, "a", 0, 10, 20, { id: 1 })] };
  const twice = combineOccupancy([report, { ...report, collectedAt: at(80) }]);
  assert.deepEqual(twice.windows, [{ since: at(0), until: at(60) }]);
  assert.equal(analyze(twice).occupancy.observedMinutes, 60);
  assert.equal(analyze(twice).occupancy.queuedJobMinutes, 10);
  const partial = combineOccupancy([report, { ...report, since: at(30), until: at(90), collectedAt: at(95) }]);
  assert.deepEqual(partial.windows, [{ since: at(0), until: at(90) }]);
  assert.equal(analyze(partial).occupancy.observedMinutes, 90);
});

test("options require a repository and cache to collect, and nothing to analyze offline", () => {
  assert.throws(() => options(["--since", at(0), "--until", at(1)]), /--repo/);
  assert.throws(() => options(["--repo", repository, "--since", at(0), "--until", at(1)]), /--cache/);
  assert.throws(() => options(["--repo", repository, "--cache", "c", "--since", at(1), "--until", at(0)]), /ordered/);
  assert.deepEqual(options(["--input", "a.json"]), { input: ["a.json"], json: false, ceiling: 20, scenarios: [] });
  assert.equal(options(["--input", "a.json", "--scenario", "capacity=60"]).scenarios[0].capacity, 60);
  assert.throws(() => options(["--input", "a.json", "--since", at(0)]), /go together/);
  assert.equal(options(["--input", "a.json", "--since", at(0), "--until", at(1)]).windows[0].until, at(1));
  assert.equal(options(["--input", "a.json", "--window", `${at(0)}..${at(1)}`, "--window", `${at(2)}..${at(3)}`]).windows.length, 2);
  assert.throws(() => options(["--input", "a.json", "--window", at(0)]), /--window/);
  assert.throws(() => options(["--input", "a.json", "--ceiling", "0"]), /--ceiling/);
});

test("collection needs a token and never prints an API error body", async () => {
  const errors = [];
  assert.equal(await main(["--repo", repository, "--cache", "unused", "--since", at(0), "--until", at(1)],
    { env: {}, out: () => {}, err: (line) => errors.push(line) }), 1);
  assert.match(errors[0], /GITHUB_TOKEN/);
});

test("replay serves waiting jobs first-come first-served on the modeled slots", () => {
  const jobs = [job(1, "a", 0, 0, 10, { id: 1 }), job(1, "b", 0, 0, 10, { id: 2 }), job(1, "c", 0, 30, 40, { id: 3 }),
    job(1, "never ran", 0, 0, 5, { id: 4, job: { conclusion: "cancelled", runner_id: 0, steps: [] } })];
  assert.deepEqual([...replay(jobs, { capacity: 2 })].sort(), [[1, 0], [2, 0], [3, 10]]);
  assert.deepEqual([...replay(jobs, { capacity: 3 })].sort(), [[1, 0], [2, 0], [3, 0]]);
});

test("replay can prioritise one category and drop modeled demand", () => {
  const pr = (id, created) => ({ ...job(1, "pr", created, created, created + 10, { id }), category: "ci/pull_request" });
  const group = { ...job(2, "group", 2, 2, 12, { id: 3 }), category: "ci/merge_group" };
  const jobs = [pr(1, 0), pr(2, 1), group];
  assert.deepEqual([...replay(jobs, { capacity: 1 })].sort(), [[1, 0], [2, 9], [3, 18]]);
  assert.deepEqual([...replay(jobs, { capacity: 1, priority: "ci/merge_group" })].sort(), [[1, 0], [2, 19], [3, 8]]);
  assert.deepEqual([...replay(jobs, { capacity: 1, drop: /^ci\/pull_request\|/ })], [[3, 0]]);
});

test("replay caps one run's matching jobs as a matrix max-parallel would", () => {
  const shard = (id) => ({ ...job(1, `Browser End-to-End Tests (${id})`, 0, 0, 10, { id }), category: "ci/pull_request" });
  const other = { ...job(2, "Unit", 0, 0, 10, { id: 9 }), category: "ci/merge_group" };
  const jobs = [shard(1), shard(2), shard(3), other];
  const limit = parseScenario("capacity=10,limit=2:^ci/pull_request\\|Browser").limit;
  assert.deepEqual([...replay(jobs, { capacity: 10, limit })].sort((a, b) => a[0] - b[0]), [[1, 0], [2, 0], [3, 10], [9, 0]]);
  // A blocked limited job does not hold back eligible work behind it.
  assert.deepEqual([...replay(jobs, { capacity: 3, limit })].sort((a, b) => a[0] - b[0]), [[1, 0], [2, 0], [3, 10], [9, 0]]);
});

test("scenarios replace critical-path waits to model merge-group latency", () => {
  const runs = [{ id: 9, createdAt: at(0) }];
  const jobs = [job(9, "Typecheck, Unit Tests & Bundles", 0, 1, 20, { id: 1 }), job(9, "Browser End-to-End Tests (3)", 0, 40, 58, { id: 2 }),
    job(9, AGGREGATOR, 58, 62, 63, { id: 3 })];
  const [result] = scenarios(jobs, jobs, runs, [parseScenario("capacity=10")]);
  assert.equal(result.mergeGroupRequired.observed.median, 63);
  // With free slots unit/build (19 minutes) now finishes after the browser job (18), and the
  // aggregator, created when its last dependency finishes, adds its 1 minute.
  assert.equal(result.mergeGroupRequired.modeled.median, 20);
  assert.equal(result.mergeGroupRequired.overSixty.observed, 1);
  assert.equal(result.mergeGroupRequired.overSixty.modeled, 0);
});

test("modeled latency waits for every required branch, not only the observed critical one", () => {
  const runs = [{ id: 9, createdAt: at(0) }];
  // The browser job ended the observed critical path only because it waited 50 minutes.
  const jobs = [job(9, "Typecheck, Unit Tests & Bundles", 0, 0, 40, { id: 1 }), job(9, "Browser End-to-End Tests (3)", 0, 50, 51, { id: 2 }),
    job(9, AGGREGATOR, 51, 51, 52, { id: 3 })];
  const [result] = scenarios(jobs, jobs, runs, [parseScenario("capacity=10")]);
  assert.equal(result.mergeGroupRequired.observed.median, 52);
  assert.equal(result.mergeGroupRequired.modeled.median, 41);
  // A called workflow's later job is created when its own earlier job finishes.
  const called = [job(9, "Typecheck, Unit Tests & Bundles", 0, 0, 5, { id: 1 }),
    job(9, "Settings-Rows win32 Baselines / Detect Settings-Rows Changes", 0, 20, 21, { id: 4 }),
    job(9, "Settings-Rows win32 Baselines / Compare win32 Settings-Rows Baselines", 21, 60, 70, { id: 5 }),
    job(9, AGGREGATOR, 70, 70, 71, { id: 3 })];
  const [modeled] = scenarios(called, called, runs, [parseScenario("capacity=10")]);
  assert.equal(modeled.mergeGroupRequired.modeled.median, 12);
});

test("short jobs within the creation slack cannot form a dependency cycle", () => {
  const second = (s) => new Date(Date.UTC(2026, 9, 27) + s * 1000).toISOString();
  const short = (jobId, name, c, st, e) => ({ jobId, name, conclusion: "success", createdAt: second(c), apiStartedAt: second(st), completedAt: second(e) });
  const jobs = [short(1, "Settings-Rows win32 Baselines / Detect Settings-Rows Changes", 10, 10, 11),
    short(2, "Settings-Rows win32 Baselines / Compare win32 Settings-Rows Baselines", 11, 11, 12), short(3, AGGREGATOR, 12, 12, 13)];
  assert.equal(modeledRequiredMinutes(second(0), jobs, new Map([[1, 0], [2, 0], [3, 0]])), 13 / 60);
});

test("scenario specs are validated", () => {
  assert.deepEqual({ ...parseScenario("capacity=20,priority=ci/merge_group"), drop: null },
    { label: "capacity=20,priority=ci/merge_group", capacity: 20, priority: "ci/merge_group", drop: null, limit: null });
  assert.equal(parseScenario("capacity=20,drop=^ci/push").drop.source, "^ci\\/push");
  assert.throws(() => parseScenario("capacity=0"), /Unreadable scenario/);
  assert.throws(() => parseScenario("capacity=20,speed=2"), /Unreadable scenario/);
  assert.throws(() => parseScenario("capacity=20,drop=("), /scenario pattern/);
  assert.equal(parseScenario("capacity=20,limit=2:^ci/pull_request\\|Browser").limit.count, 2);
  assert.throws(() => parseScenario("capacity=20,limit=0:x"), /Unreadable scenario/);
});

// A completed-run report. `outside` null is a report from before #4559, whose window included both ends.
// `tracked` lists the pull requests with a merge-group run in the window, one run each.
const queueDay = (since, until, tracked, inWindow, outside) => {
  const row = ([pullRequest, minute, reason]) => ({ pullRequest, at: at(minute), reason });
  const metrics = tracked.map((pullRequest) => ({ id: pullRequest, pullRequest, createdAt: at(since), requiredMinutes: pullRequest, aggregatorRan: true }));
  const report = { repository, since: at(since), until: at(until), truncated: false, removalsTruncated: false, metrics,
    summary: summarize(metrics, inWindow.map(row), 120) };
  return outside === null ? report : { ...report, removals: inWindow.map(row), outsideWindow: { removals: outside.map(row), unrecordedWindows: [] } };
};
const removalView = (report) => ({ reasons: report.summary.removalReasons,
  removals: report.removals.map((row) => `${row.pullRequest}/${row.at}/${row.reason}`).sort(),
  outside: report.outsideWindow.removals.map((row) => `${row.pullRequest}/${row.at}/${row.reason}`).sort() });

test("combined queue-wait days count each removal that crosses a slice edge exactly once (#4559)", () => {
  // #1 crosses the first edge, #2 is exactly on it, #3 crosses two slices, #4 ends after the last.
  const days = [
    queueDay(0, 60, [1, 2, 3, 5], [[5, 10, "manual"]], [[1, 70, "merged"], [2, 60, "checks_timed_out"], [3, 130, "failed_checks"]]),
    queueDay(60, 120, [2, 5, 6], [[2, 60, "checks_timed_out"], [6, 90, "merged"]], [[5, 10, "manual"]]),
    queueDay(120, 180, [4], [], [[4, 200, "merged"]]),
  ];
  const whole = queueDay(0, 180, [1, 2, 3, 4, 5, 6], [[5, 10, "manual"], [1, 70, "merged"], [2, 60, "checks_timed_out"], [3, 130, "failed_checks"], [6, 90, "merged"]],
    [[4, 200, "merged"]]);
  const combined = combineQueueWaitDays(days);
  assert.deepEqual(removalView(combined), removalView(whole));
  assert.deepEqual(combined.summary.timedOut, [{ pullRequest: 2, at: at(60), reason: "checks_timed_out" }]);
  assert.equal(combined.nonTimeoutRemovalCountsMayRepeatAtSharedEndpoints, false);
  assert.match(queueWaitMarkdown(combined), /Outside the window, not counted: 0 merges and 1 removals of tracked pull requests \(#4\)/);
  // Out of order, repeated, overlapping and stepwise inputs change nothing.
  const overlapping = queueDay(30, 80, [1, 2, 3], [[1, 70, "merged"], [2, 60, "checks_timed_out"]], [[3, 130, "failed_checks"]]);
  for (const inputs of [[...days].reverse(), [...days, days[1]], [...days, overlapping],
    [combineQueueWaitDays(days.slice(0, 2)), days[2]], [combineQueueWaitDays([days[0], days[2]]), days[1]]])
    assert.deepEqual(removalView(combineQueueWaitDays(inputs)), removalView(whole));
  // A removal in the gap between two windows is inside neither, so it is named, not counted.
  const gap = combineQueueWaitDays([days[0], days[2]]);
  assert.deepEqual(gap.summary.removalReasons, { manual: 1, failed_checks: 1 });
  assert.deepEqual(gap.outsideWindow.removals.map((row) => row.pullRequest).sort(), [1, 2, 4]);
  assert.deepEqual(removalView(combineQueueWaitDays([gap])), removalView(gap));
});

test("queue-wait days without boundary records keep their counts and duplicate-risk flag (#4559)", () => {
  // Both ends were inclusive, so both days hold the removals on their shared edge.
  const old = [queueDay(0, 60, [1, 2], [[1, 60, "merged"], [2, 60, "checks_timed_out"]], null),
    queueDay(60, 120, [1, 2, 3], [[1, 60, "merged"], [2, 60, "checks_timed_out"], [3, 90, "merged"]], null)];
  const combined = combineQueueWaitDays(old);
  assert.deepEqual(combined.summary.removalReasons, { merged: 3, checks_timed_out: 1 });
  assert.equal(combined.duplicateRunsDropped, 2);
  assert.equal(combined.nonTimeoutRemovalCountsMayRepeatAtSharedEndpoints, true);
  assert.match(queueWaitMarkdown(combined), /Windows collected without boundary records: 2\./);
  // A timed-out removal on an old day's inclusive end stays counted with no later day to hold it.
  assert.deepEqual(combineQueueWaitDays([old[0]]).summary.timedOut, [{ pullRequest: 2, at: at(60), reason: "checks_timed_out" }]);
  // The old day tracked #3, so its count holds that merge: name it, do not add it. It never tracked #4.
  const recent = queueDay(120, 180, [2, 3, 4, 5, 6], [[5, 150, "merged"]], [[3, 90, "merged"], [4, 100, "merged"], [6, 100, "checks_timed_out"], [2, 60, "checks_timed_out"]]);
  for (const mixed of [combineQueueWaitDays([...old, recent]), combineQueueWaitDays([recent, ...old]), combineQueueWaitDays([combined, recent])]) {
    assert.deepEqual(mixed.summary.removalReasons, { merged: 5, checks_timed_out: 2 });
    assert.equal(mixed.nonTimeoutRemovalCountsMayRepeatAtSharedEndpoints, true);
    assert.deepEqual(mixed.outsideWindow.removals.map((row) => row.pullRequest), [3]);
    assert.equal(mixed.outsideWindow.unrecordedWindows.length, 2);
  }
});

test("days with and without boundary records combine alike in any order and grouping (#4559 review)", () => {
  const view = (report) => ({ ...removalView(report), unrecorded: report.outsideWindow.unrecordedWindows.length });
  const check = (days, expected) => {
    const permute = (rows) => rows.length < 2 ? [rows] : rows.flatMap((row, i) => permute(rows.toSpliced(i, 1)).map((rest) => [row, ...rest]));
    for (const order of permute(days)) {
      assert.deepEqual(view(combineQueueWaitDays(order)), expected);
      for (let split = 1; split < order.length; split++)
        assert.deepEqual(view(combineQueueWaitDays([combineQueueWaitDays(order.slice(0, split)), combineQueueWaitDays(order.slice(split))])), expected);
    }
  };
  const id = (pullRequest, minute, reason) => `${pullRequest}/${at(minute)}/${reason}`;
  // Only the second day tracked #1, ejected in the third. The old first day keeps its own count,
  // including the timed-out removal on its inclusive end.
  check([queueDay(0, 60, [2, 3], [[2, 10, "manual"], [3, 60, "checks_timed_out"]], null),
    queueDay(60, 120, [1, 4], [], [[1, 130, "manual"], [4, 30, "merged"]]), queueDay(120, 180, [5], [[5, 150, "merged"]], [])],
  { reasons: { manual: 2, merged: 2, checks_timed_out: 1 }, unrecorded: 1, outside: [],
    removals: [id(1, 130, "manual"), id(3, 60, "checks_timed_out"), id(4, 30, "merged"), id(5, 150, "merged")].sort() });
  // The old day's count already holds #1. Newer days covering the same time must not add it again.
  check([queueDay(0, 120, [1], [[1, 100, "manual"]], null), queueDay(0, 60, [1, 6], [], [[1, 100, "manual"], [6, 110, "checks_timed_out"]]), queueDay(60, 120, [2], [], [])],
    { reasons: { manual: 1, checks_timed_out: 1 }, unrecorded: 1, outside: [id(1, 100, "manual")], removals: [id(6, 110, "checks_timed_out")] });
  // The same on the old day's end, which its window included.
  check([queueDay(0, 30, [1], [], [[1, 60, "manual"]]), queueDay(30, 60, [1], [[1, 60, "manual"]], null), queueDay(60, 90, [2], [], [])],
    { reasons: { manual: 1 }, unrecorded: 1, outside: [id(1, 60, "manual")], removals: [] });
  // An old day that counted no such removal, or never tracked the pull request, cannot hold it.
  for (const old of [queueDay(0, 120, [], [], null), queueDay(0, 120, [1], [], null), queueDay(0, 120, [3], [[3, 80, "manual"]], null)])
    check([old, queueDay(60, 120, [1], [[1, 90, "manual"]], [])],
      { reasons: { manual: 1 + (old.summary.removalReasons.manual ?? 0) }, unrecorded: 1, outside: [], removals: [id(1, 90, "manual")] });
});

test("combined counts match the true removals for random slices with one older report among them (#4559 review)", () => {
  let state = 4559;
  // xorshift32, scaled from its high bits: every run draws the same cases.
  const pick = (n) => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return Math.floor((state >>> 0) / 2 ** 32 * n);
  };
  for (let round = 0; round < 400; round++) {
    // Times are multiples of 30, so events often land exactly on slice edges.
    const truth = Array.from({ length: 1 + pick(6) }, (_, i) => [i + 1, 30 * pick(8), ["manual", "merged", "checks_timed_out"][pick(3)]]);
    const slices = Array.from({ length: 2 + pick(3) }, () => { const since = 30 * pick(6); return [since, since + 30 * (1 + pick(3))]; });
    const oldIndex = pick(slices.length + 1);
    const counted = new Set();
    const days = slices.map(([since, until], index) => {
      const old = index === oldIndex;
      const tracked = truth.filter(() => pick(2) === 0);
      const holds = ([, minute]) => minute >= since && (old ? minute <= until : minute < until);
      // Counted when some slice tracked it and a slice's window covers it, on either's edge rule.
      for (const row of tracked) if (holds(row) || slices.some(([a, b]) => row[1] >= a && row[1] < b) && !old) counted.add(row);
      return queueDay(since, until, tracked.map(([n]) => n), tracked.filter(holds), old ? null : tracked.filter((row) => !holds(row)));
    });
    const expected = {};
    for (const [, , reason] of counted) expected[reason] = (expected[reason] ?? 0) + 1;
    const split = 1 + pick(days.length - 1);
    for (const report of [combineQueueWaitDays(days), combineQueueWaitDays([combineQueueWaitDays(days.slice(split)), combineQueueWaitDays(days.slice(0, split))])])
      assert.deepEqual(report.summary.removalReasons, expected, `round ${round}`);
  }
});
