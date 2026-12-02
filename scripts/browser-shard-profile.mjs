import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { BROWSER_SHARD_COUNT } from "./browser-shard-count.mjs";
import { githubApi } from "./merge-group-cleanup.mjs";
import { listJobs, readTimingLog } from "./merge-queue-wait-report.mjs";

// Rebuilds scripts/fixtures/browser-shard-profile.json from natural, passing CI runs (Refs #3628).
// Read-only against GitHub: it lists runs and jobs and reads the bounded ci-timing-v1 log line.
// Every selected run must be a distinct, passing, first-attempt merge group, so a profile never
// mixes in failure or rerun timing and never counts one sample twice.

export const PROFILE_PATH = new URL("./fixtures/browser-shard-profile.json", import.meta.url);
const SHARD_JOB = /^Browser End-to-End Tests \(([1-9][0-9]*)\)$/;
const SUITE_STEP = "Remote-Instance Browser End-to-End Tests";
const INSTALL_STEP = "Install Dependencies";
const SMOKE_STEP = "Rendered Production Browser Smoke";
const PRODUCTION_STEPS = new Set(["Validate Web Production Build", SMOKE_STEP]);

export class ProfileError extends Error {}

export const fileIdentity = (file) => createHash("sha256").update(`apps/web/e2e/${file}`).digest("hex");

const seconds = (from, to) => {
  const span = (Date.parse(to) - Date.parse(from)) / 1000;
  return Number.isFinite(span) && span >= 0 ? span : null;
};

/** Splits one shard job's API step timestamps into the profile's phase seconds. */
export function shardPhases(job) {
  const steps = job.steps ?? [];
  const step = (name) => steps.find((item) => item.name === name);
  const suite = step(SUITE_STEP);
  const install = step(INSTALL_STEP);
  if (suite?.conclusion !== "success" || install?.conclusion !== "success") return null;
  const activeSeconds = seconds(job.started_at, job.completed_at);
  const suiteSeconds = seconds(suite.started_at, suite.completed_at);
  const installSeconds = seconds(install.started_at, install.completed_at);
  const toSuite = seconds(job.started_at, suite.started_at);
  const production = steps.filter((item) => PRODUCTION_STEPS.has(item.name) && item.conclusion !== "skipped");
  if (production.some((item) => item.conclusion !== "success")) return null;
  const productionSeconds = production.reduce((sum, item) => sum + (seconds(item.started_at, item.completed_at) ?? NaN), 0);
  if (![activeSeconds, suiteSeconds, installSeconds, toSuite, productionSeconds].every(Number.isFinite)) return null;
  const otherSetupSeconds = toSuite - installSeconds;
  const cleanupSeconds = activeSeconds - toSuite - suiteSeconds - productionSeconds;
  if (otherSetupSeconds < 0 || cleanupSeconds < 0) return null;
  return { activeSeconds, installSeconds, otherSetupSeconds, suiteSeconds, productionSeconds, cleanupSeconds };
}

/** Weight for a file without its own observation: the measured residual, or the measured mean once every file is known. */
export function fallbackDuration(residualMs, unmeasuredFiles, weights) {
  if (unmeasuredFiles > 0) return Math.max(1, Math.ceil(residualMs / unmeasuredFiles));
  return Math.max(1, Math.ceil(weights.reduce((sum, value) => sum + value, 0) / weights.length));
}

/**
 * Builds the profile from collected runs. Each run is { run, shards: [{ shard, job, timing,
 * projections, logTruncated }] } where `run` and `job` are GitHub API objects, `timing` is that job's
 * development-suite ci-timing-v1 projection, `projections` counts the job's browser projections for
 * this attempt, and `logTruncated` reports a log read that stopped early.
 * `files` is the current browser inventory; every observed file must still exist in it.
 */
export function buildBrowserShardProfile(runs, files, shardCount = BROWSER_SHARD_COUNT) {
  if (runs.length < 2) throw new ProfileError("Select at least two runs so every weight is a mean, not one sample");
  const runIds = runs.map(({ run }) => String(run.id));
  if (new Set(runIds).size !== runIds.length) throw new ProfileError("Select distinct runs; a repeated run is not a second sample");
  const byId = new Map(files.map((file) => [fileIdentity(file), file]));
  const sources = [];
  const sourceRuns = [];
  for (const { run, shards } of runs) {
    const label = `run ${run.id} attempt ${run.run_attempt}`;
    // A rerun can pass after a failed first attempt, so it is not natural evidence.
    if (run.event !== "merge_group" || run.conclusion !== "success" || run.run_attempt !== 1)
      throw new ProfileError(`${label} must be a passing first-attempt merge group`);
    const ids = shards.map((item) => item.shard).sort((a, b) => a - b);
    if (ids.length !== shardCount || ids.some((id, i) => id !== i + 1))
      throw new ProfileError(`${label} must contribute exactly shards 1–${shardCount}`);
    const tested = new Set();
    for (const { shard, job, timing, projections, logTruncated } of shards.sort((a, b) => a.shard - b.shard)) {
      if (job.conclusion !== "success") throw new ProfileError(`${label} shard ${shard} did not pass`);
      if (logTruncated !== false) throw new ProfileError(`${label} shard ${shard} has an incomplete log read`);
      // Shard 1's production smoke emits a second projection after the development suite. Require
      // exactly the expected count so a missing development line cannot promote the smoke's.
      const smoke = shard === 1 && (job.steps ?? []).some((step) => step.name === SMOKE_STEP && step.conclusion !== "skipped");
      if (projections !== (smoke ? 2 : 1))
        throw new ProfileError(`${label} shard ${shard} has ${projections} browser timing projections; expected ${smoke ? 2 : 1}`);
      if (!timing || timing.suite !== "browser" || timing.context.runId !== String(run.id) || timing.context.attempt !== run.run_attempt)
        throw new ProfileError(`${label} shard ${shard} has no browser timing projection for this attempt`);
      if (timing.failed || timing.retryOnly || timing.truncated)
        throw new ProfileError(`${label} shard ${shard} has failed, retried or truncated tests`);
      const phases = shardPhases(job);
      if (!phases) throw new ProfileError(`${label} shard ${shard} has unmeasurable step timing`);
      for (const row of timing.slowestFiles) if (!byId.has(row.fileId))
        throw new ProfileError(`${label} shard ${shard} measured a file missing from the current inventory; choose newer runs`);
      tested.add(timing.context.testedSha);
      // Keep the file weights and their accounting; per-test examples are not profile inputs.
      const { slowestTests, reliability, ...accounting } = timing;
      sources.push({ runId: run.id, attempt: run.run_attempt, jobId: job.id, shard, ...accounting,
        suiteSeconds: phases.suiteSeconds, phases });
    }
    if (tested.size !== 1 || !tested.values().next().value) throw new ProfileError(`${label} shards disagree on the tested commit`);
    if ([...tested][0] !== run.head_sha) throw new ProfileError(`${label} shards tested a commit other than the run's head`);
    sourceRuns.push({ runId: run.id, attempt: run.run_attempt, sourceHead: run.head_sha, testedSha: [...tested][0],
      sourceWindow: { since: run.run_started_at,
        until: shards.map((item) => item.job.completed_at).sort().at(-1) }, shardCount });
  }
  const observations = new Map();
  for (const source of sources) for (const row of source.slowestFiles)
    observations.set(row.fileId, [...(observations.get(row.fileId) ?? []), row.durationMs]);
  const weights = Object.fromEntries([...observations]
    .map(([id, values]) => [byId.get(id), Math.ceil(values.reduce((sum, value) => sum + value, 0) / values.length)])
    .sort(([a], [b]) => a.localeCompare(b, "en")));
  const suiteMs = sources.reduce((sum, source) => sum + source.suiteSeconds * 1000, 0) / sourceRuns.length;
  const residual = suiteMs - Object.values(weights).reduce((sum, value) => sum + value, 0);
  const production = sources.filter((source) => source.shard === 1).map((source) => source.phases.productionSeconds * 1000);
  return {
    schemaVersion: 2,
    aggregation: "ceil-mean-per-observed-file",
    sourceRuns,
    inventoryFiles: files.length,
    fallbackDurationMs: fallbackDuration(residual, files.length - observations.size, Object.values(weights)),
    productionDurationMs: Math.ceil(production.reduce((sum, value) => sum + value, 0) / production.length),
    files: weights,
    sources,
  };
}

async function collectRun(api, token, repository, runId) {
  const run = await api(`/repos/${repository}/actions/runs/${runId}`);
  if (run?.status !== "completed") throw new ProfileError(`run ${runId} has not completed`);
  const { jobs, truncated } = await listJobs(api, repository, runId, run.run_attempt);
  if (truncated) throw new ProfileError(`run ${runId} has an incomplete job listing`);
  const shards = [];
  for (const job of jobs) {
    const match = job.name.match(SHARD_JOB);
    if (!match) continue;
    const log = await readTimingLog(token, repository, job.id);
    const shard = Number(match[1]);
    const timing = (log.summaries ?? []).filter((summary) => summary.suite === "browser" &&
      summary.context.runId === String(run.id) && summary.context.attempt === run.run_attempt);
    // The development suite step precedes shard 1's production smoke, which emits a second
    // projection of production-only tests. Log order identifies the development one once the
    // builder has confirmed the job emitted exactly the projections its steps imply.
    shards.push({ shard, job, timing: timing[0] ?? null, projections: timing.length, logTruncated: log.truncated === true });
  }
  return { run, shards };
}

/** Planned shard loads under a profile, for the before/after summary. */
function forecast(shardsOf, files, profile) {
  return shardsOf(files, profile).map((shard) => Math.round(shard.durationMs / 1000));
}

export async function main(argv, { env = process.env, out = console.log, err = console.error } = {}) {
  try {
    const { values } = parseArgs({ args: argv, options: {
      run: { type: "string", multiple: true }, repo: { type: "string", default: "picoduck/wollipog" },
      output: { type: "string" }, "dry-run": { type: "boolean", default: false },
    } });
    const runIds = values.run ?? [];
    if (runIds.length < 2 || runIds.some((id) => !/^[1-9][0-9]*$/.test(id)))
      throw new ProfileError("Pass at least two --run <id> values from recent passing merge groups");
    const token = env.GITHUB_TOKEN ?? env.GH_TOKEN;
    if (!token) throw new ProfileError("Set GITHUB_TOKEN, for example GITHUB_TOKEN=$(gh auth token)");
    // Loaded lazily: the inventory module is TypeScript and reads the current profile.
    const { browserFiles, browserProfile, browserShards } = await import("../playwright.shards.ts");
    const api = githubApi(token);
    const runs = [];
    for (const id of runIds) runs.push(await collectRun(api, token, values.repo, id));
    const files = browserFiles();
    const profile = buildBrowserShardProfile(runs, files);
    const measured = Object.keys(profile.files).length;
    out(`Measured ${measured} of ${files.length} files; fallback ${profile.fallbackDurationMs}ms; production ${profile.productionDurationMs}ms.`);
    out(`Planned shard seconds before: ${forecast(browserShards, files, browserProfile).join(" ")}`);
    out(`Planned shard seconds after:  ${forecast(browserShards, files, profile).join(" ")}`);
    if (!values["dry-run"]) {
      const target = values.output ?? PROFILE_PATH;
      await writeFile(target, JSON.stringify(profile, null, 2) + "\n");
      out(`Wrote ${target instanceof URL ? target.pathname : target}`);
    }
    return 0;
  } catch (error) {
    // Never print other exception messages: a transport error can quote a response body.
    err(error instanceof ProfileError || error?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? error.message
      : Number.isInteger(error?.status) ? `GitHub API request failed (HTTP ${error.status})`
        : "GitHub API request failed: unreadable response or transport error");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.argv.slice(2));
