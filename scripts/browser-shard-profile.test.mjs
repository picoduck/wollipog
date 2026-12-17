import assert from "node:assert/strict";
import test from "node:test";
import { buildBrowserShardProfile, fallbackDuration, fileIdentity, ProfileError, shardPhases } from "./browser-shard-profile.mjs";

const FILES = ["a.spec.ts", "b.spec.ts", "c.spec.ts"];
const SHA = (n) => String(n).repeat(40).slice(0, 40);
const at = (second) => new Date(Date.UTC(2026, 11, 1, 12, 0, second)).toISOString();

function job(shard, { conclusion = "success", suite = [40, 140], production = shard === 1 ? [140, 150] : null } = {}) {
  const step = (name, [from, to], stepConclusion = "success") => ({ name, conclusion: stepConclusion, started_at: at(from), completed_at: at(to) });
  return { id: 1000 + shard, name: `Browser End-to-End Tests (${shard})`, conclusion, started_at: at(0), completed_at: at(155),
    steps: [step("Install Dependencies", [10, 16]), step("Remote-Instance Browser End-to-End Tests", suite),
      production ? step("Validate Web Production Build", production) : step("Validate Web Production Build", [0, 0], "skipped")] };
}

function timing(runId, rows, extra = {}) {
  return { version: 1, suite: "browser", count: 10, failed: 0, skipped: 0, cancelled: 0, unmeasured: 0, retryOnly: 0, truncated: false,
    context: { runId: String(runId), attempt: 1, testedSha: SHA(runId), workflowSha: SHA(runId) },
    slowestFiles: rows.map(([file, durationMs]) => ({ fileId: fileIdentity(file), durationMs, count: 1 })),
    slowestTests: [{ fileId: fileIdentity(rows[0][0]), testId: "f".repeat(64), durationMs: 1, state: "passing", retry: 0 }],
    reliability: { tests: [], truncated: false }, ...extra };
}

function run(id, rowsByShard, override = {}, runFields = {}) {
  return { run: { id, event: "merge_group", conclusion: "success", run_attempt: 1, head_sha: SHA(id), run_started_at: at(0), ...runFields },
    shards: rowsByShard.map((rows, i) => ({ shard: i + 1, job: job(i + 1), timing: timing(id, rows), projections: 1, logTruncated: false,
      ...override[i + 1] })) };
}

function smokeJob() {
  const shardOne = job(1);
  shardOne.steps.push({ name: "Rendered Production Browser Smoke", conclusion: "success", started_at: at(150), completed_at: at(150) });
  return shardOne;
}

test("phases split API step seconds and refuse unmeasurable jobs", () => {
  assert.deepEqual(shardPhases(job(1)), { activeSeconds: 155, installSeconds: 6, otherSetupSeconds: 34,
    suiteSeconds: 100, productionSeconds: 10, cleanupSeconds: 5 });
  assert.equal(shardPhases(job(2)).productionSeconds, 0);
  const skipped = job(2);
  skipped.steps[1].conclusion = "skipped";
  assert.equal(shardPhases(skipped), null);
  assert.equal(shardPhases(job(2, { suite: [40, 200] })), null, "a suite outlasting its job is incoherent");
});

test("weights are ceiled means; unmeasured files share the residual", () => {
  const profile = buildBrowserShardProfile([
    run(1, [[["a.spec.ts", 30_000]], [["b.spec.ts", 20_001]]]),
    run(2, [[["b.spec.ts", 20_000]], [["a.spec.ts", 31_000]]]),
  ], FILES, 2);
  assert.deepEqual(profile.files, { "a.spec.ts": 30_500, "b.spec.ts": 20_001 });
  // Each run's two suites total 200s; c.spec.ts receives what the measured files leave.
  assert.equal(profile.fallbackDurationMs, 200_000 - 30_500 - 20_001);
  assert.equal(profile.productionDurationMs, 10_000);
  assert.equal(profile.inventoryFiles, 3);
  assert.deepEqual(profile.sourceRuns.map((row) => [row.runId, row.testedSha, row.sourceWindow.until]),
    [[1, SHA(1), at(155)], [2, SHA(2), at(155)]]);
  assert.ok(profile.sources.every((source) => !("slowestTests" in source) && !("reliability" in source)));
  assert.deepEqual(profile.sources.map((source) => source.shard), [1, 2, 1, 2]);
});

test("complete coverage falls back to the measured mean for files added later", () => {
  const rows = [[["a.spec.ts", 10_000], ["c.spec.ts", 5_000]], [["b.spec.ts", 3_000]]];
  const profile = buildBrowserShardProfile([run(1, rows), run(2, rows)], FILES, 2);
  assert.equal(profile.fallbackDurationMs, 6_000);
  assert.equal(fallbackDuration(-5, 2, [1]), 1, "a negative residual still yields a positive estimate");
});

test("profiles refuse partial, failing, retried, stale or inconsistent evidence", () => {
  const rows = [[["a.spec.ts", 1]], [["b.spec.ts", 1]]];
  const refuses = (runs, pattern) => assert.throws(() => buildBrowserShardProfile(runs, FILES, 2),
    (error) => error instanceof ProfileError && pattern.test(error.message));
  refuses([run(1, rows)], /at least two runs/);
  refuses([run(1, rows), { ...run(2, rows), shards: run(2, rows).shards.slice(0, 1) }], /exactly shards 1–2/);
  refuses([run(1, rows), run(2, rows, { 2: { job: job(2, { conclusion: "failure" }) } })], /did not pass/);
  refuses([run(1, rows), run(2, rows, { 1: { timing: timing(2, rows[0], { retryOnly: 1 }) } })], /failed, retried or truncated/);
  refuses([run(1, rows), run(2, rows, { 1: { timing: timing(3, rows[0]) } })], /no browser timing projection/);
  refuses([run(1, rows), run(2, [[["deleted.spec.ts", 1]], rows[1]])], /missing from the current inventory/);
  const split = run(2, rows);
  split.shards[1].timing.context.testedSha = SHA(9);
  refuses([run(1, rows), split], /disagree on the tested commit/);
});

test("profiles refuse repeated, rerun, non-merge-group or off-head runs", () => {
  const rows = [[["a.spec.ts", 1]], [["b.spec.ts", 1]]];
  const refuses = (runs, pattern) => assert.throws(() => buildBrowserShardProfile(runs, FILES, 2),
    (error) => error instanceof ProfileError && pattern.test(error.message));
  refuses([run(1, rows), run(1, rows)], /distinct runs/);
  refuses([run(1, rows), run(2, rows, {}, { event: "pull_request" })], /passing first-attempt merge group/);
  refuses([run(1, rows), run(2, rows, {}, { conclusion: "failure" })], /passing first-attempt merge group/);
  // A full rerun's shards all pass and report the rerun attempt, so only the run attempt exposes it.
  const rerun = run(2, rows, {}, { run_attempt: 2 });
  for (const shard of rerun.shards) shard.timing.context.attempt = 2;
  refuses([run(1, rows), rerun], /passing first-attempt merge group/);
  // Every shard agreeing on a commit is not enough; it must be the commit the merge group tested.
  refuses([run(1, rows), run(2, rows, {}, { head_sha: SHA(9) })], /other than the run's head/);
});

test("profiles refuse incomplete logs and a shard 1 missing either projection", () => {
  const rows = [[["a.spec.ts", 1]], [["b.spec.ts", 1]]];
  const refuses = (runs, pattern) => assert.throws(() => buildBrowserShardProfile(runs, FILES, 2),
    (error) => error instanceof ProfileError && pattern.test(error.message));
  refuses([run(1, rows), run(2, rows, { 2: { logTruncated: true } })], /incomplete log read/);
  refuses([run(1, rows), run(2, rows, { 2: { logTruncated: undefined } })], /incomplete log read/);
  refuses([run(1, rows), run(2, rows, { 2: { projections: 2 } })], /2 browser timing projections; expected 1/);
  // With the production smoke, a lone projection could be the smoke's, so shard 1 needs both.
  refuses([run(1, rows), run(2, rows, { 1: { job: smokeJob(), projections: 1 } })], /1 browser timing projections; expected 2/);
  const profile = buildBrowserShardProfile([run(1, rows), run(2, rows, { 1: { job: smokeJob(), projections: 2 } })], FILES, 2);
  assert.equal(profile.sourceRuns.length, 2);
});
