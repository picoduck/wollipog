import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import test from "node:test";
import vm from "node:vm";
import { NODE_SHARDS } from "./node-shard-count.mjs";

const WORKFLOWS = [
  ".github/workflows/ci.yml",
  ".github/workflows/desktop-native.yml",
  ".github/workflows/platform-isolation.yml",
  ".github/workflows/intel-macos-sea.yml",
];
const RELEASE_WORKFLOW = ".github/workflows/release.yml";
const WIN32_BASELINES_WORKFLOW = ".github/workflows/settings-rows-win32.yml";

const EXPECTED_PULL_REQUEST_TYPES = ["opened", "synchronize", "reopened", "ready_for_review"];
const EXPECTED_GROUP_TEMPLATE =
  "${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}-${{ github.event_name == 'pull_request' && github.event.pull_request.draft && github.event.action != 'ready_for_review' && 'draft' || 'active' }}";
const EXPECTED_JOB_GUARD =
  "github.event_name != 'pull_request' || github.event.action == 'ready_for_review' || github.event.pull_request.draft == false";
const EXPECTED_SHADOW_GUARD = `(github.event_name == 'merge_group' || github.event_name == 'pull_request') && (${EXPECTED_JOB_GUARD})`;
const EXPECTED_ADMISSION_SHADOW_GUARD = "${{ !cancelled() && vars.CI_REGRESSION_ADMISSION == 'dry-run' && (github.event_name == 'merge_group' || github.event_name == 'pull_request' && (github.event.action == 'ready_for_review' || github.event.pull_request.draft == false)) }}";
// CI carries the required check, so its pull-request lanes are also per head and never cancel in
// progress (#3283); pr-ci-supersede.yml stops older heads. The other PR workflows report no
// required check and keep cancelling, but every workflow shares the same ready/draft lanes.
const CI_HEAD_SEGMENT = "-${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || 'ref' }}";
const CI_CANCEL = "${{ github.event_name != 'pull_request' }}";

function workflowContract(path) {
  const text = readFileSync(resolve(process.cwd(), path), "utf8");
  const pullRequestTypes = text.match(
    /^  pull_request:\r?\n    types: \[([^\]]+)\]$/m,
  );
  const concurrencyGroup = text.match(/^  group:\s*(.+)$/m);
  const jobGuards = [...text.matchAll(/^ {4}if:\s*(.+)$/gm)];

  assert.ok(pullRequestTypes, `${path}: missing pull_request types`);
  assert.ok(concurrencyGroup, `${path}: missing concurrency group`);
  const jobIds = (text.split(/^jobs:\r?\n/m)[1] ?? "").match(/^  [A-Za-z_][A-Za-z0-9_-]*:$/gm) ?? [];
  assert.ok(jobIds.length >= 1, `${path}: expected at least one job`);
  assert.equal(jobGuards.length, jobIds.length, `${path}: every job needs a job-level if guard (${jobGuards.length} of ${jobIds.length} jobs have one)`);
  const cancelInProgress = text.match(/^  cancel-in-progress: (.+)$/m)?.[1].trim();
  let groupTemplate = concurrencyGroup[1].trim();
  if (path === ".github/workflows/ci.yml") {
    assert.equal(cancelInProgress, CI_CANCEL, `${path}: only non-PR runs may cancel in progress`);
    assert.ok(groupTemplate.endsWith(CI_HEAD_SEGMENT), `${path}: PR lanes must be per head commit`);
    groupTemplate = groupTemplate.slice(0, -CI_HEAD_SEGMENT.length);
  } else {
    assert.equal(cancelInProgress, "true", `${path}: concurrency must cancel in progress`);
  }
  // Every job carries the same draft guard. The aggregator adds PR-only !cancelled()
  // admission; non-PR reporting remains unconditional, including on cancellation.
  const requiredGuards = jobGuards.filter((match, index) => {
    if (path === ".github/workflows/ci.yml" && jobIds[index].trim() === "regression-admission-shadow:") {
      assert.equal(match[1].trim(), EXPECTED_ADMISSION_SHADOW_GUARD, "admission shadow remains optional, advisory and draft guarded");
      return false;
    }
    if (path === ".github/workflows/ci.yml" && jobIds[index].trim() === "suite-shadow:") {
      assert.equal(match[1].trim(), EXPECTED_SHADOW_GUARD, "advisory selection has its explicit PR/merge-group draft guard");
      return false;
    }
    if (path === ".github/workflows/ci.yml" && jobIds[index].trim() === "merge_group_gate:") {
      // Merge-group only, so no PR draft guard applies. Disabled unless the variable is set.
      assert.equal(match[1].trim(), "github.event_name == 'merge_group' && vars.CI_MERGE_GROUP_GATE == 'enabled'");
      return false;
    }
    if (path === ".github/workflows/ci.yml" && jobIds[index].trim() === "suite_plan:") {
      assert.equal(match[1].trim(), "github.event_name == 'pull_request' && vars.CI_PR_BROWSER_ROUTING == 'enabled' && (github.event.action == 'ready_for_review' || github.event.pull_request.draft == false)");
      return false;
    }
    if (path === ".github/workflows/ci.yml" && jobIds[index].trim() === "benchmark_check:") {
      assert.equal(match[1].trim(), "${{ !cancelled() && github.event_name == 'workflow_dispatch' && inputs.browser_benchmark }}");
      return false;
    }
    return true;
  });
  const guards = [...new Set(requiredGuards.map((match) => unwrapAggregatorGuard(match[1].trim())))];
  assert.equal(guards.length, 1, `${path}: every job must carry the same draft guard, got ${JSON.stringify(guards)}`);

  return {
    pullRequestTypes: pullRequestTypes[1].split(",").map((value) => value.trim()),
    groupTemplate,
    jobGuard: guards[0],
  };
}

function unwrapAggregatorGuard(expression) {
  const work = expression.match(/^\$\{\{ !cancelled\(\) && \((.+)\) \}\}$/);
  if (work) return work[1];
  const wrapped = expression.match(/^\$\{\{\s*\(github\.event_name != 'pull_request' \|\| !cancelled\(\)\)\s*&&\s*\((.+)\)\s*\}\}$/);
  return wrapped ? wrapped[1].trim() : expression;
}

function groupExpressions(groupTemplate) {
  const match = groupTemplate.match(
    /^\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*(.+?)\s*\}\}-\$\{\{\s*(.+?)\s*\}\}$/,
  );
  assert.ok(match, "concurrency group must retain workflow, ref, and lane segments");
  return { ref: match[1], lane: match[2] };
}

test("advisory suite selection runs only on admitted PR and merge-group events", () => {
  const text = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8");
  const expression = text.match(/^  suite-shadow:\n    if: (.+)$/m)?.[1];
  assert.equal(expression, EXPECTED_SHADOW_GUARD);
  for (const row of [...EVENT_MATRIX, { name: "merge group", eventName: "merge_group", ref: "refs/heads/gh-readonly-queue/main" }]) {
    const expected = row.eventName === "merge_group" || (row.eventName === "pull_request" && row.expectedRun);
    assert.equal(evaluate(expression, githubContext(row)), expected, row.name);
  }
});

function evaluate(expression, github) {
  return vm.runInNewContext(expression, { github }, { timeout: 1_000 });
}

function githubContext(row) {
  return {
    workflow: "Contract Test",
    ref: row.ref,
    event_name: row.eventName,
    event: {
      action: row.action,
      pull_request:
        row.eventName === "pull_request"
          ? { number: 258, draft: row.draft }
          : {},
    },
  };
}

const PR_ACTIONS = ["opened", "synchronize", "reopened"];
const EVENT_MATRIX = [
  ...PR_ACTIONS.flatMap((action) => [
    {
      name: `pull_request/${action}/draft`,
      eventName: "pull_request",
      action,
      draft: true,
      ref: "refs/pull/258/merge",
      expectedLane: "draft",
      expectedRun: false,
      expectedRef: 258,
    },
    {
      name: `pull_request/${action}/ready`,
      eventName: "pull_request",
      action,
      draft: false,
      ref: "refs/pull/258/merge",
      expectedLane: "active",
      expectedRun: true,
      expectedRef: 258,
    },
  ]),
  {
    name: "pull_request/ready_for_review/current payload",
    eventName: "pull_request",
    action: "ready_for_review",
    draft: false,
    ref: "refs/pull/258/merge",
    expectedLane: "active",
    expectedRun: true,
    expectedRef: 258,
  },
  {
    name: "pull_request/ready_for_review/stale draft payload",
    eventName: "pull_request",
    action: "ready_for_review",
    draft: true,
    ref: "refs/pull/258/merge",
    expectedLane: "active",
    expectedRun: true,
    expectedRef: 258,
  },
  {
    name: "push/main",
    eventName: "push",
    action: undefined,
    draft: undefined,
    ref: "refs/heads/main",
    expectedLane: "active",
    expectedRun: true,
    expectedRef: "refs/heads/main",
  },
  {
    name: "workflow_dispatch/branch",
    eventName: "workflow_dispatch",
    action: undefined,
    draft: undefined,
    ref: "refs/heads/contract-test",
    expectedLane: "active",
    expectedRun: true,
    expectedRef: "refs/heads/contract-test",
  },
];

test("PR workflows share the ready-for-review concurrency contract", () => {
  const contracts = WORKFLOWS.map((path) => ({ path, ...workflowContract(path) }));

  for (const contract of contracts) {
    assert.deepEqual(
      contract.pullRequestTypes,
      EXPECTED_PULL_REQUEST_TYPES,
      `${contract.path}: pull_request event coverage drifted`,
    );
    assert.equal(
      contract.groupTemplate,
      EXPECTED_GROUP_TEMPLATE,
      `${contract.path}: concurrency expression drifted`,
    );
    assert.equal(
      contract.jobGuard,
      EXPECTED_JOB_GUARD,
      `${contract.path}: job guard drifted`,
    );
  }

  assert.equal(
    new Set(contracts.map(({ groupTemplate }) => groupTemplate)).size,
    1,
    "concurrency groups must remain identical across PR workflows",
  );
  assert.equal(
    new Set(contracts.map(({ jobGuard }) => jobGuard)).size,
    1,
    "job guards must remain identical across PR workflows",
  );
});

test("PR workflows keep least-privilege permissions and an always-present required check", () => {
  for (const path of WORKFLOWS) {
    const text = readFileSync(resolve(process.cwd(), path), "utf8");
    assert.match(
      text,
      /^permissions:\r?\n  contents: read$/m,
      `${path}: expected explicit read-only contents permission`,
    );
  }

  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8");
  assert.match(
    ci,
    /^    name: Typecheck, Test & Sidecar Bundle$/m,
    `${WORKFLOWS[0]}: job name is a protected required status context`,
  );
  assert.doesNotMatch(
    ci,
    /^\s+paths-ignore:/m,
    `${WORKFLOWS[0]}: path filters can suppress the required status check`,
  );
});

test("the required CI check aggregates parallel jobs that each own a time budget", () => {
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8");
  const jobsText = ci.split(/^jobs:\r?\n/m)[1];
  const starts = [...jobsText.matchAll(/^  ([A-Za-z_][A-Za-z0-9_-]*):$/gm)];
  const byId = Object.fromEntries(starts.map((match, index) => [
    match[1],
    jobsText.slice(match.index, index + 1 < starts.length ? starts[index + 1].index : undefined),
  ]));
  assert.deepEqual(Object.keys(byId), ["suite_plan", "merge_group_gate", "checks", "unit", "delegated_pipeline", "browser", "win32", "webkit", "suite-shadow", "regression-admission-shadow", "benchmark_check", "check"], "CI jobs drifted");
  assert.match(byId["suite-shadow"], /^    continue-on-error: true$/m);
  assert.match(byId["suite-shadow"], /^    timeout-minutes: 5$/m);
  assert.doesNotMatch(byId["suite-shadow"], /^    needs:/m);
  for (const id of ["checks", "unit", "browser", "webkit", "delegated_pipeline"]) {
    assert.match(byId[id], /^    timeout-minutes: (\d+)$/m, `${id}: needs its own time budget`);
    if (id === "webkit") assert.doesNotMatch(byId[id], /^    needs:/m);
    else if (id === "delegated_pipeline") assert.match(byId[id], /^    needs: suite_plan$/m, `${id}: delegated recovery only waits for routing`);
    else assert.match(byId[id], /^    needs: \[suite_plan, merge_group_gate\]$/m, `${id}: only routing and the gate may precede parallel work`);
  }
  assert.match(byId.browser, /Remote-Instance Browser End-to-End Tests/, "the browser suite runs in its own job");

  // The browser suite is sharded across matrix legs, and there are many ways to make that run less
  // than the whole suite while every leg still reports green. Four rounds of review found five:
  // a matrix list disagreeing with the `--shard` denominator; an `exclude:` removing a leg the list
  // still declares; the same key spelled `"exclude":`; an `if:` on the run step; and a
  // `continue-on-error` reporting a failed leg as a success. Two of those arrived only after the
  // patch for the previous one, and one of them — a quoted key — defeated a fix I had just written
  // for the unquoted spelling of a different key.
  //
  // The through-line is that a denylist cannot work here. YAML has more spellings than a pattern
  // has branches (quoted keys, reordered mappings, blank lines), and every miss is silent: a shard
  // that was never scheduled, or a step that was skipped, cannot fail.
  //
  // So the job's whole shape is asserted at once, against its exact expected text with comment-only
  // and blank lines stripped. Not "these keys are forbidden" but "these lines are the job" — which
  // forecloses spellings nobody has thought of yet, including inserting a key ANYWHERE rather than
  // only where the last bypass happened to put it. Changing the job then means editing this
  // expectation by hand, which is the reviewable act the guard exists to force.
  // Assert the exact new routing text before normalising to the established full shard shape.
  // workflow-ci-routing.test.mjs executes these same expressions and both actual shell branches.
  const fastExpression = "${{ github.event_name == 'pull_request' && vars.CI_PR_BROWSER_ROUTING == 'enabled' && needs.suite_plan.result == 'success' && needs.suite_plan.outputs.mode == 'fast' && 'true' || 'false' }}";
  const groupFastExpression = "${{ github.event_name == 'merge_group' && vars.CI_MERGE_GROUP_GATE == 'enabled' && needs.merge_group_gate.result == 'success' && needs.merge_group_gate.outputs.mode == 'fast' && 'true' || 'false' }}";
  const matrixExpression = "${{ fromJSON((github.event_name == 'pull_request' && vars.CI_PR_BROWSER_ROUTING == 'enabled' && needs.suite_plan.result == 'success' && needs.suite_plan.outputs.mode == 'fast' || github.event_name == 'workflow_dispatch' && inputs.browser_benchmark || github.event_name == 'merge_group' && vars.CI_MERGE_GROUP_GATE == 'enabled' && needs.merge_group_gate.result == 'success' && needs.merge_group_gate.outputs.mode == 'fast') && '[1]' || '[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]') }}";
  const critical = "            pnpm test:e2e authentication-recovery.spec.ts new-session-choices.spec.ts request-surfaces.spec.ts issue-closure.spec.ts conversation-handoff.spec.ts";
  const routedRun = [
    "          ROUTING_SWITCH: ${{ vars.CI_PR_BROWSER_ROUTING }}",
    `          PR_FAST: ${fastExpression}`,
    "          PR_BROWSER_FILES: ${{ needs.suite_plan.outputs.files }}",
    "          BROWSER_BENCHMARK: ${{ github.event_name == 'workflow_dispatch' && inputs.browser_benchmark && 'true' || 'false' }}",
    "          GATE_SWITCH: ${{ vars.CI_MERGE_GROUP_GATE }}",
    `          GROUP_FAST: ${groupFastExpression}`,
    "        run: |",
    '          if [ "$BROWSER_BENCHMARK" = true ]; then',
    '            PR_BROWSER_FILES="$BENCHMARK_BROWSER_FILES" pnpm test:e2e --config playwright.pr.config.ts',
    '          elif [ "$PR_FAST" = true ] && [ "$ROUTING_SWITCH" = enabled ]; then',
    "            pnpm test:e2e --config playwright.pr.config.ts",
    '          elif [ "$GROUP_FAST" = true ] && [ "$GATE_SWITCH" = enabled ]; then',
    critical,
    "          else",
    "            pnpm test:e2e --config playwright.ci.config.ts --project=shard-${{ matrix.shard }}",
    "          fi",
  ].join("\n");
  assert.ok(byId.browser.includes(`        shard: ${matrixExpression}\n`));
  assert.ok(byId.browser.includes(routedRun));
  const structural = byId.browser
    .replace("    needs: [suite_plan, merge_group_gate]\n", "")
    .replace(matrixExpression, "[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]")
    .replace(routedRun, "        run: pnpm test:e2e --config playwright.ci.config.ts --project=shard-${{ matrix.shard }}")
    .split("\n")
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"))
    .join("\n");

  // The `if:` line is the shared draft guard, asserted for every job further up; matching it loosely
  // here keeps this expectation about sharding. Everything else is fixed, in order, with nothing
  // between the lines.
  const header = structural.match(
    /^  browser:\n    if: [^\n]*\n    name: Browser End-to-End Tests\n    runs-on: ubuntu-24\.04\n    timeout-minutes: \d+\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: \[([^\]]*)\]\n    steps:$/m,
  );
  assert.ok(header,
    "browser: the job header must be exactly its guard, name, runner, timeout, `fail-fast: false`, " +
    "a single `shard:` list, and then `steps:` — nothing else and nothing between. `fail-fast` is " +
    "off because the aggregator reads a cancelled job as a budget hit, so one failing test would " +
    "otherwise be announced as several timeouts. Any other key fails here whatever it is called or " +
    "however it is quoted: `exclude` drops a leg the list still declares, `include` can add one the " +
    "denominator does not cover, `max-parallel` serialises the legs back into one long job, and " +
    "`continue-on-error` reports a failed leg to the aggregator as a success.");

  // Anchored on the NEXT step, so only the reviewed name, id, diagnostic env and run line fit.
  // YAML mapping order is irrelevant, so pinning only the first two lines let `if:` be appended
  // after `run:` and skip the suite on whichever legs it excluded — which those legs then reported
  // as success.
  const step = structural.match(
    /^      - name: Remote-Instance Browser End-to-End Tests\n        id: browser-tests\n        env:\n          PLAYWRIGHT_JSON_OUTPUT_NAME: \$\{\{ runner.temp \}\}\/synthetic-browser-report.json\n          SYNTHETIC_ARTIFACT_FAILURE: \$\{\{ github.event_name == 'workflow_dispatch' && inputs.synthetic_failure_artifacts && 'true' \|\| 'false' \}\}\n        run: pnpm test:e2e --config playwright.ci.config.ts --project=shard-\$\{\{ matrix\.shard \}\}\n      - name: /m,
  );
  assert.ok(step,
    "browser: the shard command's step must be exactly its reviewed name/id/env/run shape, followed by the " +
    "next step. A key on either side of `run:` — an `if:` most of all — skips the suite on the legs " +
    "it excludes, and each of those legs still reports success.");

  // The header pins everything BEFORE `steps:`; this pins everything after it. A job key placed at
  // the very end of the job — immediately before the next job's heading — is still a job key, and
  // `continue-on-error` there reports a failed leg to the aggregator as a success. Six bypasses over
  // four rounds, and this was the last region left unread: asserting a REGION is what kept leaving
  // one, so the two assertions together now cover the job from its first line to its last.
  const afterSteps = structural.slice(structural.indexOf("\n    steps:") + "\n    steps:".length);
  const strayJobKeys = afterSteps
    .split("\n")
    .filter((line) => /^    \S/.test(line));
  assert.deepEqual(strayJobKeys, [],
    "browser: every line after `steps:` must belong to a step. A key at this indentation is a JOB " +
    "key wherever it sits, and `continue-on-error` among them reports a failed leg to the " +
    "aggregator as a success.");

  const shards = header[1].split(",").map((value) => Number(value.trim()));
  assert.deepEqual(shards, shards.map((_, index) => index + 1),
    "browser: shard projects must be numbered consecutively with no gaps");
  assert.deepEqual(shards, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    "browser: retain the ten-job envelope; browser-shards.test.mjs compares all project test identities");

  for (const id of ["checks", "unit"]) assert.doesNotMatch(byId[id], /Remote-Instance Browser End-to-End Tests|Rendered Production Browser Smoke/,
    "the browser suites must not share the unit-test jobs' budgets");
  assert.doesNotMatch(byId.checks, /^      - name: Unit Tests$/m, "the unit tests run only in their sharded job (#3770)");

  // The unit tests are sharded like the browser suite (#3770), with the same ways to run less than
  // the whole suite while every leg reports green, so the job is pinned the same way: its exact
  // header, no job key after `steps:`, and the exact Unit Tests step, whose `/n` denominator must
  // equal the shard list. scripts/node-test-plan.test.mjs proves the shards partition the plan.
  const unit = byId.unit.split("\n").filter((line) => line.trim().length > 0 && !line.trim().startsWith("#")).join("\n");
  const unitHeader = unit.match(
    /^  unit:\n    if: [^\n]*\n    needs: \[suite_plan, merge_group_gate\]\n    name: Unit Tests\n    runs-on: ubuntu-24\.04\n    timeout-minutes: \d+\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: \[([^\]]*)\]\n    steps:$/m,
  );
  assert.ok(unitHeader, "unit: the job header must be exactly its guard, needs, name, runner, timeout, `fail-fast: false`, " +
    "a single `shard:` list, and then `steps:`; `exclude`, `include`, `max-parallel` or `continue-on-error` would each run " +
    "less than the whole suite or hide a failed shard");
  assert.deepEqual(unit.slice(unit.indexOf("\n    steps:") + "\n    steps:".length).split("\n").filter((line) => /^    \S/.test(line)), [],
    "unit: every line after `steps:` must belong to a step");
  const unitShards = unitHeader[1].split(",").map((value) => Number(value.trim()));
  assert.deepEqual(unitShards, unitShards.map((_, index) => index + 1), "unit: shards must be numbered consecutively");
  assert.deepEqual(unitShards, [1, 2, 3, 4, 5], "unit: retain the five-shard capacity envelope (#5491)");
  assert.deepEqual(unitShards, NODE_SHARDS, "workflow, timing collector and rolling inventory must agree");
  const shardArg = `--shard=\${{ matrix.shard }}/${unitShards.length}`;
  assert.ok(unit.endsWith([
    "      - name: Unit Tests",
    "        timeout-minutes: 18",
    "        env:",
    `          GATE_SWITCH: \${{ vars.CI_MERGE_GROUP_GATE }}`,
    `          GROUP_FAST: ${groupFastExpression}`,
    "        run: |",
    '          if [ "$GROUP_FAST" = true ] && [ "$GATE_SWITCH" = enabled ]; then',
    `            node scripts/test-suites.mjs --node-only --groups node-fast --ci ${shardArg}`,
    "          else",
    `            pnpm test:ci ${shardArg}`,
    "          fi",
  ].join("\n")), "unit: the Unit Tests step must be the job's last step, exactly as reviewed, and its denominator must equal the shard list");

  assert.match(byId.check, /^    name: Typecheck, Test & Sidecar Bundle$/m, "the protected context must always be a static literal");
  assert.match(byId.benchmark_check, /^    name: PR Browser Benchmark Result$/m, "benchmark result has its own static name");
  assert.match(byId.check, /^    needs: \[checks, unit, browser, win32, webkit, delegated_pipeline, suite_plan, merge_group_gate\]$/m, "the aggregator must wait for every work job");
  assert.match(byId.check, /^    if: \$\{\{ \(github\.event_name != 'pull_request' \|\| !cancelled\(\)\) && \(/m,
    "active dependency failures must report; cancellation admission changes only for PR runs");
  assert.match(byId.check, /needs\.checks\.result/, "the aggregator must inspect the checks job result");
  assert.match(byId.check, /^          UNIT_RESULT: \$\{\{ needs\.unit\.result \}\}$/m, "the aggregator must inspect every unit shard's combined result");
  assert.match(byId.check, /^          report "Unit Tests" "\$UNIT_RESULT"$/m, "the aggregator must fail when any unit shard did not succeed");
  assert.match(byId.check, /needs\.browser\.result/, "the aggregator must inspect the browser job result");
  assert.match(byId.check, /needs\.delegated_pipeline\.result/, "the aggregator must inspect recorded-boundary recovery");
  assert.match(byId.check, /^          report "Delegated Pipeline Recovery" "\$DELEGATED_PIPELINE_RESULT"$/m);
  // The win32 job is the draft guard, its name, the call and optional snapshot inputs. Its path scoping lives
  // in the called workflow, where a skip is a job the call still reports as a success; a condition
  // here would instead skip the call, which the aggregator rightly reads as a failure.
  const win32 = byId.win32
    .split("\n")
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"))
    .join("\n");
  assert.match(win32,
    /^  win32:\n    if: [^\n]*\n    name: Settings-Rows win32 Baselines\n    uses: \.\/\.github\/workflows\/settings-rows-win32\.yml\n    with:\n      ref: \$\{\{ inputs.target_sha \}\}\n      expected_sha: \$\{\{ inputs.target_sha \}\}$/,
    "win32: the job must retain its guard, name, call and exact rolling snapshot inputs");
  assert.match(byId.check, /needs\.win32\.result/,"the aggregator must inspect the win32 baselines result");
  assert.match(byId.check, /^          report "Settings-Rows win32 Baselines" "\$WIN32_RESULT"$/m,
    "the aggregator must fail when the win32 baselines job did not succeed");
  // WebKit gates the required check (#3214): it runs only the specs that opted into it, and a
  // result nobody is required to read would let a Safari regression land on a green check.
  assert.match(byId.webkit, /^    name: WebKit End-to-End Tests$/m);
  assert.match(byId.webkit, /^      - name: WebKit Browser End-to-End Tests\n        run: pnpm test:e2e:webkit\n/m,
    "webkit: the suite step must be unconditional, or a skipped step reports the job green");
  assert.doesNotMatch(byId.webkit, /continue-on-error: true\n(?:        timeout-minutes: \d+\n)?        run: pnpm test:e2e/,
    "webkit: the suite step's failure must fail the job");
  assert.doesNotMatch(byId.webkit, /^    (?:strategy|continue-on-error):/m,
    "webkit: the job runs once and its failure must reach the aggregator");
  assert.match(byId.check, /^          report "WebKit End-to-End Tests" "\$WEBKIT_RESULT"$/m,
    "the aggregator must fail when the WebKit job did not succeed");
  assert.match(byId.check, /cancelled\) .*timeout-minutes budget/, "a cancelled job is reported as a budget hit, not a flaky test");
});

test("workflow actions use immutable commit pins", () => {
  for (const path of [...WORKFLOWS, RELEASE_WORKFLOW, WIN32_BASELINES_WORKFLOW]) {
    const text = readFileSync(resolve(process.cwd(), path), "utf8");
    // A workflow in this repository is pinned by the commit that calls it, so it needs no SHA.
    const actionRefs = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)]
      .map((match) => match[1])
      .filter((ref) => !/^\.\/\.github\/workflows\/[\w.-]+\.yml$/.test(ref));

    assert.notEqual(actionRefs.length, 0, `${path}: expected at least one action reference`);
    for (const actionRef of actionRefs) {
      assert.match(
        actionRef,
        /^[^@\s]+@[0-9a-f]{40}$/,
        `${path}: action reference must use a full commit SHA: ${actionRef}`,
      );
    }
  }
});

test("real WSL discovery cleanup CI requires all seven tests without skips", () => {
  const platform = readFileSync(resolve(process.cwd(), WORKFLOWS[2]), "utf8");
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/discovery\/probe-worker\.wsl\.test\.ts/u);
  assert.match(platform, /if \(\$wslProbeExit -ne 0\) \{ throw "WSL discovery probe cleanup test failed" \}/u);
  assert.match(platform, /if \(\$wslProbeOutput -notmatch '\(\?m\)\^# pass 7\\r\?\$' -or \$wslProbeOutput -notmatch '\(\?m\)\^# skipped 0\\r\?\$'\) \{\s+throw "WSL discovery probe cleanup tests did not execute exactly seven times"/u,
    "the Windows lane must require exactly seven passes and zero skips with a fatal check");
});

test("real WSL isolation CI keeps automatic PE/binfmt interop out of the provider boundary", () => {
  const platform = readFileSync(resolve(process.cwd(), WORKFLOWS[2]), "utf8");
  const integration = readFileSync(resolve(process.cwd(), "apps/runner/src/wsl-bwrap-fail-closed.integration.test.ts"), "utf8");

  assert.equal(platform.match(/^        os: \[ubuntu-24\.04, windows-latest, macos-latest\]$/gmu)?.length, 2,
    "both Platform Isolation matrices must run one Windows lane (#3785)");
  assert.doesNotMatch(platform, /^        os: .*windows-2025/mu,
    "windows-2025 is the same image as windows-latest, so a second lane would only repeat the shared steps");
  assert.match(platform, /^      - name: Verify WSL Boundaries Stay Fail-Closed\r?\n        if: matrix\.os == 'windows-latest'\r?\n/mu,
    "the WSL boundary step must run on the remaining Windows lane");
  assert.match(platform, /^  platform-isolation:\r?\n(?: {4}.*\r?\n)*? {4}timeout-minutes: 35\r?$/mu,
    "the merged Windows job needs the budget sized from its measured step durations");
  assert.match(platform, /WOLLIPOG_WSL_FAIL_CLOSED_DISTRO = "Ubuntu-24\.04"/u);
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/wsl-bwrap-fail-closed\.integration\.test\.ts/u,
    "the real WSL job must exercise the product's Direct bwrap alias and PE rejection");
  assert.match(platform, /\$wslBoundaryOutput -notmatch '\(\?m\)\^# pass 1\\r\?\$'/u);
  assert.match(platform, /\$wslBoundaryOutput -notmatch '\(\?m\)\^# skipped 0\\r\?\$'/u,
    "the WSL boundary job must fail if its opt-in real integration test silently skips");
  assert.match(platform, /if \(\$wslBoundaryExit -ne 0\) \{ throw "WSL Direct bwrap fail-closed integration test failed" \}/u,
    "a failed native-launcher assertion must fail the Windows job");
  assert.match(platform, /if \(\$wslBoundaryOutput -notmatch '\(\?m\)\^# pass 1\\r\?\$' -or \$wslBoundaryOutput -notmatch '\(\?m\)\^# skipped 0\\r\?\$'\) \{\s+throw/u,
    "the exact pass and skip counts must be enforced together with a fatal check");
  assert.match(platform,
    /\$savedBoundaryPreference = \$ErrorActionPreference[\s\S]*\$ErrorActionPreference = "Continue"[\s\S]*\$wslBoundaryExit = \$LASTEXITCODE[\s\S]*\$ErrorActionPreference = \$savedBoundaryPreference/u,
    "native stderr capture must not terminate PowerShell before the explicit exit and TAP checks");
  assert.match(platform, /apt-get install -y bubblewrap build-essential curl xz-utils/u,
    "the real target must compile the checked-in native launcher source");
  assert.match(platform, /tar --no-same-owner -xJf/u,
    "the pinned Linux Node fixture must install as root instead of preserving archive owner ids");
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/wsl-agent-control\.wsl\.test\.ts/u,
    "the real WSL job must exercise the safe launcher and authenticated broker end to end");
  assert.match(platform, /\$safeWslOutput -notmatch '\(\?m\)\^# pass 1\\r\?\$'/u);
  assert.match(platform, /\$safeWslOutput -notmatch '\(\?m\)\^# skipped 0\\r\?\$'/u,
    "the safe-launcher integration must fail if it silently skips");
  assert.match(integration, /await installWslBwrapLauncher\(distro!\)/u,
    "the PE probe must install the checked-in production launcher");
  assert.match(integration, /await prepareWslBwrapIsolation\(context,/u,
    "the PE probe must use the production preparation ABI");
  assert.match(integration, /const outside = await wsl\(\["-d", distro!, "--", "cmd\.exe", "\/d", "\/c", "exit", "0"\]\)/u,
    "the capability-sensitive outside probe must use WSL's ordinary binfmt command path");
  assert.match(integration, /WSLInterop control file outside: \$\{registration\}; PE executable outside: \$\{outside\.code === 0\}/u);
  assert.match(integration, /if \(outside\.code !== 0\) assert\.match\(`\$\{outside\.stdout\}\$\{outside\.stderr\}`, \/Exec format error\/u\)/u,
    "unexpected host-side failures must not be accepted as a fail-closed baseline");
  assert.match(integration, /else if \(typeof error\.code === "number"\) resolve\([\s\S]*?else reject\(error\)/u,
    "a transport error or timeout must reject rather than masquerade as a blocked PE launch");
  assert.match(integration, /socket\(AF_VSOCK, SOCK_STREAM, 0\);\n  if \(fd != -1 \|\| errno != EPERM\) return 1;/u,
    "the VM transport probe must require policy denial even when host PE interop is unavailable");
  assert.match(integration, /if \(socketpair\(AF_UNIX, SOCK_STREAM, 0, pair\) != 0\) return 2;/u,
    "the transport probe must also prove ordinary Unix sockets remain usable");

  const modes = integration.match(/for \(const network of \["inherit", "deny"\] as const\) \{([\s\S]*?)\n    \}\n  \} finally/u)?.[1];
  assert.ok(modes, "both network policies must execute the same mandatory native-launcher assertions");
  assert.match(modes, /const launch = \(command: string, args: string\[\]\) => wsl\(preparedWslLaunchArgs\(\{[\s\S]*?preparation, network,[\s\S]*?command, args,/u,
    "every sandbox probe must use the real launcher with the selected network policy");
  const launchAdapter = readFileSync(new URL("../apps/runner/src/test-support/wsl-bwrap-launch.ts", import.meta.url), "utf8");
  assert.match(launchAdapter, /return buildWslBwrapCommandArgs\(\{[\s\S]*?launchArgs: buildPreparedWslBwrapArgs\(request\.preparation, request\.bwrap, request\.network\)/u,
    "native fixtures must compose the production preparation and command argv builders");
  const isolation = readFileSync(new URL("../apps/runner/src/execution-isolation.ts", import.meta.url), "utf8");
  assert.match(isolation, /args: buildPreparedWslBwrapArgs\(preparation, bridge\.bwrapRuntime, policy\.network\)/u,
    "the live isolation path must use the same prepared options as native fixtures");
  const spawn = readFileSync(new URL("../apps/runner/src/spawn.ts", import.meta.url), "utf8");
  assert.match(spawn, /args = buildWslBwrapCommandArgs\(\{/u,
    "the live spawn path must use the same command argv builder as native fixtures");
  assert.match(modes, /const smoke = await launch\("\/bin\/true", \[\]\);\n      assert\.equal\(smoke\.code, 0,/u,
    "a failed sandbox launch must not be mistaken for PE denial");
  assert.match(modes, /test ! -e \/proc\/sys\/fs\/binfmt_misc\/WSLInterop; test -z "\$\{WSL_INTEROP\+x\}"; test ! -s \/init/u,
    "both policies must check the fresh proc, cleared interop environment, and masked interpreter");
  assert.match(modes, /const visibility = await launch\("\/bin\/sh", \["-ec",/u,
    "the interop-mask checks must run through the native launcher and fail on any shell assertion");
  assert.match(modes, /assert\.equal\(visibility\.code, 0,/u,
    "a failed interop-mask check must fail the test");
  assert.match(modes, /const transport = await launch\(transportProbe, \[\]\);\n      assert\.equal\(transport\.code, 0,/u,
    "both policies must execute and enforce the VM-socket denial probe");
  assert.match(modes, /const pe = await launch\(cmd, \["\/d", "\/c", "exit", "0"\]\);\n      assert\.notEqual\(pe\.code, 0,/u,
    "successful Windows PE execution must fail under either network policy");
  assert.ok(modes.includes('assert.doesNotMatch(`${pe.stdout}${pe.stderr}`, /CMD\\.EXE was started/u);'),
    "Windows startup output must fail even if the PE command eventually exits nonzero");
});

test("native Linux isolation CI proves the managed-worktree read-only rule against a real kernel", () => {
  const platform = readFileSync(resolve(process.cwd(), WORKFLOWS[2]), "utf8");

  assert.match(platform, /apt-get install -y bubblewrap\r?$/mu,
    "the Linux leg must install the sandbox it claims to enforce");
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/managed-worktree-sandbox\.integration\.test\.ts apps\/runner\/src\/managed-worktree-guard-sandbox\.integration\.test\.ts apps\/runner\/src\/campaign-command-broker\.integration\.test\.ts < \/dev\/null\)/u,
    "the enforcement tests must run with stdin closed so a sandboxed child cannot block the job");
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/managed-worktree-guard-seatbelt\.integration\.test\.ts < \/dev\/null/u,
    "the Seatbelt hook-state mask (#1336) can only be verified on the macOS leg, so it must run there");
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/macos-skill-adoption\.test\.ts apps\/runner\/src\/skill-adoption-platform\.test\.ts < \/dev\/null/u,
    "native macOS skill adoption writes into harness homes, so its helper tests must run on the macOS leg");
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/windows-skill-adoption\.test\.ts apps\/runner\/src\/skill-adoption-platform\.test\.ts < \/dev\/null/u,
    "native Windows skill adoption writes into harness homes, so its helper tests must run on the Windows leg");
  assert.match(platform, /if: startsWith\(matrix\.os, 'ubuntu-'\)\r?\n        shell: bash\r?\n        run: \|\r?\n          set -uo pipefail\r?\n          status=0\r?\n          output=\$\(node --import tsx --test --test-reporter=tap apps\/runner\/src\/linux-skill-rename\.test\.ts apps\/runner\/src\/skill-adoption\.test\.ts apps\/runner\/src\/skill-adoption-recovery\.test\.ts < \/dev\/null\)/u,
    "Linux skill adoption moves files through its no-replace rename helper, so its tests must run on the Linux leg (#1722)");
  assert.match(platform, /if: matrix\.os == 'macos-latest' \|\| matrix\.os == 'windows-latest'\r?\n        shell: bash\r?\n        run: \|\r?\n          set -uo pipefail\r?\n          status=0\r?\n          output=\$\(node --import tsx --test --test-reporter=tap apps\/runner\/src\/skill-kept-aside\.test\.ts apps\/runner\/src\/skill-drift\.test\.ts < \/dev\/null\)/u,
    "kept-aside discard and restore delete user-edited content, so their tests must run on the macOS and Windows legs (#1725)");
  assert.match(platform, /bash scripts\/configure-ci-bubblewrap\.sh\r?\n          output=\$\(node --import tsx --test --test-reporter=tap --test-skip-pattern='real codex sandbox' apps\/runner\/src\/agent-control-sandbox-cli\.integration\.test\.ts < \/dev\/null\)\r?\n          printf '%s\\n' "\$output"\r?\n          if printf '%s' "\$output" \| grep -q '\^# skipped 0\$' && printf '%s' "\$output" \| grep -q '\^# pass 3\$'; then exit 0; fi/u,
    "the CLI must be proven from inside a network-off sandbox on the Linux leg, and all three cases must run (#3270)");
  assert.match(platform, /bash scripts\/configure-ci-bubblewrap\.sh\r?\n          output=\$\(node --import tsx --test --test-reporter=tap --test-skip-pattern='real codex sandbox' apps\/runner\/src\/bwrap-temporary-directory\.integration\.test\.ts < \/dev\/null\)\r?\n          printf '%s\\n' "\$output"\r?\n          if printf '%s' "\$output" \| grep -q '\^# skipped 0\$' && printf '%s' "\$output" \| grep -q '\^# pass 4\$'; then exit 0; fi/u,
    "all four TMPDIR and Bun storage cases must run under real bubblewrap on Linux (#4150, #5187)");
  assert.match(platform, /node --import tsx --test --test-reporter=tap apps\/runner\/src\/discovery\/npm-recovery\.test\.ts apps\/runner\/src\/discovery\/ordinary-releases\.test\.ts < \/dev\/null/u,
    "native npm activation and recovery must exercise the macOS exclusive rename helper");
  assert.equal(platform.match(/grep -q '\^# skipped 0\$'/gu)?.length, 9,
    "sandbox enforcement, TMPDIR and Bun storage, network-off CLI, native adoption, npm recovery and kept-aside removal tests must run without skips");
  assert.match(platform, /grep -q '\^# skipped 0\$'/u,
    "a host that cannot create a user namespace must fail the job rather than report skipped coverage");
});

test("desktop Rust verification enforces the lockfile and runs one pinned audit", () => {
  const desktop = readFileSync(resolve(process.cwd(), WORKFLOWS[1]), "utf8");

  assert.match(
    desktop,
    /^      - name: Install Cargo Audit\r?\n        if: startsWith\(matrix\.os, 'ubuntu'\)\r?\n        run: cargo install cargo-audit --version 0\.22\.2 --locked$/m,
    "desktop CI must install an exact cargo-audit release on only the Linux matrix leg",
  );
  assert.match(
    desktop,
    /^      - name: Audit Locked Dependencies\r?\n        if: startsWith\(matrix\.os, 'ubuntu'\)\r?\n        run: cargo audit --file apps\/desktop\/src-tauri\/Cargo\.lock$/m,
    "desktop CI must audit the committed lockfile on only the Linux matrix leg",
  );
  assert.equal(
    desktop.match(/cargo audit --file apps\/desktop\/src-tauri\/Cargo\.lock/g)?.length,
    1,
    "desktop CI must not duplicate the audit across matrix legs",
  );
  assert.match(
    desktop,
    /run: cargo test --locked --manifest-path apps\/desktop\/src-tauri\/Cargo\.toml/,
    "desktop tests must fail instead of resolving a changed lockfile",
  );
  assert.match(
    desktop,
    /run: cargo clippy --locked --manifest-path apps\/desktop\/src-tauri\/Cargo\.toml/,
    "desktop lint must fail instead of resolving a changed lockfile",
  );

  const rootPackage = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8"));
  assert.match(rootPackage.scripts["check:rust"], /cargo clippy --locked /);
  assert.match(rootPackage.scripts["check:rust"], /cargo test --locked /);
});

test("CI validates production builds and caches the pinned Playwright browser", () => {
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8");

  assert.match(
    ci,
    /^      - name: Validate Web Production Build\r?\n(?:        timeout-minutes: \d+\r?\n)?        run: pnpm --filter @wollipog\/web build$/m,
    "CI must exercise the web production build",
  );
  // The production pass is guarded to one shard, so the `run:` no longer follows its `name:` line
  // directly. The guard itself is asserted rather than merely tolerated: `if: false`, or a guard
  // naming a shard the matrix does not contain, would skip this step on every leg and leave the
  // assertion above still matching a step that never executes.
  assert.match(
    ci,
    /^      - name: Rendered Production Browser Smoke\r?\n        if: matrix\.shard == 1\r?\n        run: pnpm test:e2e:production$/m,
    "CI must render the built Timeline and Settings fixtures through the production preview server",
  );
  assert.match(
    ci,
    /^      - name: Validate Runner Bundle\r?\n        timeout-minutes: 5\r?\n        env:\r?\n          TARGET_TRIPLE: x86_64-unknown-linux-gnu\r?\n        run: \|\r?\n          pnpm --filter @wollipog\/runner build:binary\r?\n          node --import tsx apps\/runner\/scripts\/verify-managed-worktree-guard-binary\.mjs apps\/runner\/dist-bin\/wollipog-runner-x86_64-unknown-linux-gnu\r?\n          node apps\/runner\/scripts\/verify-discovery-probe-worker-binary\.mjs apps\/runner\/dist-bin\/wollipog-runner-x86_64-unknown-linux-gnu$/m,
    "required CI must build the real runner SEA and exercise its guard and probe worker without ignoring failures",
  );
  const platform = readFileSync(resolve(process.cwd(), ".github/workflows/platform-isolation.yml"), "utf8");
  assert.match(platform,
    /- name: Verify Windows Release CLI Dispatch[\s\S]*?pnpm --filter @wollipog\/runner build:binary[\s\S]*?- name: Verify Windows Packaged Guard\r?\n        if: matrix\.os == 'windows-latest'\r?\n        timeout-minutes: 1\r?\n        shell: pwsh\r?\n        run: \|\r?\n          node --import tsx apps\/runner\/scripts\/verify-managed-worktree-guard-binary\.mjs apps\/runner\/dist-bin\/wollipog-runner-x86_64-pc-windows-msvc\.exe\r?\n          if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/,
    "Windows CI must exercise the built SEA and propagate native verifier failure");
  assert.match(
    ci,
    /^      - name: Resolve Playwright Version\r?\n        id: playwright-version\r?\n        run: \|\r?\n          playwright_version="\$\(pnpm exec playwright --version\)"\r?\n          echo "version=\$\{playwright_version#Version \}" >> "\$GITHUB_OUTPUT"$/m,
    "the cache key must derive from the installed pinned Playwright version",
  );
  assert.match(
    ci,
    /^      - name: Cache Playwright Browser\r?\n        id: playwright-cache\r?\n        uses: actions\/cache@[0-9a-f]{40}[^\r\n]*\r?\n        with:\r?\n          path: ~\/\.cache\/ms-playwright\r?\n          key: \$\{\{ runner\.os \}\}-playwright-\$\{\{ steps\.playwright-version\.outputs\.version \}\}$/m,
    "CI must cache Playwright's browser directory by OS and exact version",
  );
  // A key shared with the Chromium cache would restore a directory without WebKit and skip its install.
  assert.match(
    ci,
    /^      - name: Cache Playwright WebKit\r?\n        id: playwright-webkit-cache\r?\n        uses: actions\/cache@[0-9a-f]{40}[^\r\n]*\r?\n        with:\r?\n          path: ~\/\.cache\/ms-playwright\r?\n          key: \$\{\{ runner\.os \}\}-playwright-webkit-\$\{\{ steps\.playwright-version\.outputs\.version \}\}$/m,
    "the WebKit job must cache its browser under its own key by OS and exact version",
  );
});

test("both Playwright installs time out and retry once after clearing the stalled attempt", () => {
  // An apt stall inside one of these steps once ran silently until the whole shard's 25-minute
  // budget cancelled it (#2123). Each attempt is bounded on its own, and both steps are compared
  // whole: a dropped timeout, a retry that no longer follows its attempt, a retry that swallows
  // its own failure, or a retry that skips clearing the first attempt's processes (which a step
  // timeout leaves running with the apt and dpkg locks held) all fail here.
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8").replace(/\r\n/g, "\n");
  const steps = ci.split(/^      - name: /m).slice(1)
    .map((step) => step.replace(/(?:\n *(?:#[^\n]*)?)+$/, ""));
  const installs = [
    ["Install Playwright Browser", "playwright-browser", "!=", "pnpm exec playwright install --with-deps chromium"],
    ["Install Playwright System Dependencies", "playwright-system-dependencies", "==", "pnpm exec playwright install-deps chromium"],
    // The WebKit job installs only WebKit, with the same handling (#3214).
    ["Install Playwright WebKit", "playwright-webkit", "!=", "pnpm exec playwright install --with-deps webkit", "playwright-webkit-cache"],
    ["Install Playwright WebKit System Dependencies", "playwright-webkit-system-dependencies", "==", "pnpm exec playwright install-deps webkit", "playwright-webkit-cache"],
  ];

  for (const [name, id, cacheHit, command, cache = "playwright-cache"] of installs) {
    const browser = command.endsWith("webkit") ? "webkit" : "chromium";
    const index = steps.findIndex((step) => step.startsWith(`${name}\n`));
    assert.notEqual(index, -1, `${name}: step is missing`);
    assert.equal(steps[index], [
      name,
      `        id: ${id}`,
      `        if: steps.${cache}.outputs.cache-hit ${cacheHit} 'true'`,
      "        continue-on-error: true",
      "        timeout-minutes: 6",
      "        env:",
      `          SYSTEM_CACHE_HIT: \${{ steps.playwright-${browser}-packages-cache.outcome == 'success' && steps.playwright-${browser}-packages-cache.outputs.cache-matched-key != '' }}`,
      `          SYSTEM_CACHE_FALLBACK: \${{ steps.playwright-${browser}-packages-resolve.outputs.key == '' }}`,
      `          SYSTEM_CACHE_EXACT: \${{ steps.playwright-${browser}-packages-cache.outputs.cache-hit == 'true' }}`,
      `        run: bash scripts/playwright-system-packages.sh install ${browser} ${cacheHit === "!=" ? "browser" : "system"}`,
    ].join("\n"), `${name}: first attempt must be bounded and allow one retry`);
    assert.equal(steps[index + 1], [
      `Retry ${name}`,
      `        if: \${{ !cancelled() && steps.${id}.outcome == 'failure' }}`,
      "        timeout-minutes: 6",
      "        run: |",
      "          pkill -KILL -f 'playwright[^ ]* install' || true",
      "          sudo pkill -KILL -x 'apt-get|dpkg' || true",
      "          sudo dpkg --configure -a",
      `          ${command}`,
    ].join("\n"), `${name}: retry must immediately follow, clear the stalled attempt, and fail the job on a second failure`);
  }
});

test("Playwright system package caches pin exact keys, optional failures and verified pre-test ordering", () => {
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8").replace(/\r\n/g, "\n");
  for (const [browser, jobId, nextJob, suite, installNames] of [
    ["chromium", "browser", "win32", "Remote-Instance Browser End-to-End Tests",
      ["Install Playwright Browser", "Install Playwright System Dependencies"]],
    ["webkit", "webkit", "check", "WebKit Browser End-to-End Tests",
      ["Install Playwright WebKit", "Install Playwright WebKit System Dependencies"]],
  ]) {
    const job = ci.slice(ci.indexOf(`\n  ${jobId}:\n`), ci.indexOf(`\n  ${nextJob}:\n`));
    const steps = job.split(/^      - name: /m).slice(1)
      .map((step) => step.replace(/(?:\n *(?:#[^\n]*)?)+$/, ""));
    const label = browser === "chromium" ? "Playwright Chromium" : "Playwright WebKit";
    const id = `playwright-${browser}-packages`;
    const path = `~/.cache/playwright-${browser}-packages`;
    const key = `\${{ steps.${id}-resolve.outputs.key }}`;
    const action = "55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
    const names = [`Resolve ${label} System Packages`, `Restore ${label} System Packages`,
      installNames[0], `Retry ${installNames[0]}`, installNames[1], `Retry ${installNames[1]}`,
      `Verify ${label} Launch`, `Collect ${label} System Packages`, `Save ${label} System Packages`];
    const first = steps.findIndex((step) => step.startsWith(`${names[0]}\n`));
    assert.ok(first >= 0);
    assert.match(steps.find((step) => step.startsWith("Resolve Playwright Version\n")),
      /echo "image=\$\{ImageOS:\?\}-\$\{ImageVersion:\?\}" >> "\$GITHUB_OUTPUT"/,
      "the image prefix must be available before apt can fail or time out");
    assert.deepEqual(steps.slice(first, first + names.length).map((step) => step.split("\n")[0]), names);
    const afterSetup = first + names.length;
    if (browser === "chromium") {
      assert.match(steps[afterSetup], /^Prepare Benchmark Browser Selection\n        if: github.event_name == 'workflow_dispatch' && inputs.browser_benchmark\n        run: node scripts\/ci-pr-browser-benchmark.mjs$/);
    }
    assert.equal(steps[afterSetup + (browser === "chromium" ? 1 : 0)].split("\n")[0], suite,
      "cache phases and real browser launch must finish before tests");
    const expected = [
      [names[0], `        id: ${id}-resolve`, "        continue-on-error: true", "        timeout-minutes: 2",
        "        env:", "          PLAYWRIGHT_VERSION: \${{ steps.playwright-version.outputs.version }}",
        `        run: bash scripts/playwright-system-packages.sh resolve ${browser}`],
      [names[1], `        id: ${id}-cache`,
        "        continue-on-error: true", "        timeout-minutes: 2",
        `        uses: actions/cache/restore@${action} # v6.1.0`, "        with:",
        `          path: ${path}`,
        `          key: \${{ steps.${id}-resolve.outputs.key || format('playwright-system-v1-${browser}-{0}-{1}-unresolved', steps.playwright-version.outputs.image, steps.playwright-version.outputs.version) }}`,
        `          restore-keys: \${{ format('playwright-system-v1-${browser}-{0}-{1}-', steps.playwright-version.outputs.image, steps.playwright-version.outputs.version) }}`],
      [names[6], "        timeout-minutes: 1", `        run: node scripts/verify-playwright-browser.mjs ${browser}`],
      [names[7], `        id: ${id}-collect`,
        `        if: steps.${id}-resolve.outputs.key != '' && (steps.${id}-cache.outcome != 'success' || steps.${id}-cache.outputs.cache-hit != 'true')`,
        "        continue-on-error: true", "        timeout-minutes: 1",
        `        run: bash scripts/playwright-system-packages.sh collect ${browser}`],
      [names[8], `        if: steps.${id}-collect.outcome == 'success'`,
        "        continue-on-error: true", "        timeout-minutes: 2",
        `        uses: actions/cache/save@${action} # v6.1.0`, "        with:",
        `          path: ${path}`, `          key: ${key}`],
    ];
    for (const [index, lines] of [[0, expected[0]], [1, expected[1]], [6, expected[2]], [7, expected[3]], [8, expected[4]]]) {
      assert.equal(steps[first + index], lines.join("\n"),
        `${names[index]}: exact-key caching must be bounded and optional; verification must fail closed`);
    }
    if (browser === "webkit") {
      const overhead = expected.reduce((minutes, lines) =>
        minutes + Number(lines.find((line) => line.includes("timeout-minutes:")).split(": ")[1]), 0);
      const budget = Number(job.match(/^    timeout-minutes: (\d+)$/m)?.[1]);
      // #3214's dated remainder was under four minutes. Include enforcement on all seven
      // active bounded steps, plus the same three-minute reserve as Chromium.
      assert.ok(budget * 60 >= 12 * 60 + overhead * 60 + 7 * 15 + 4 * 60 + 180);
    }
  }
  const helper = readFileSync(resolve(process.cwd(), "scripts/playwright-system-packages.sh"), "utf8");
  assert.match(helper, /pnpm exec playwright install-deps --dry-run "\$browser"/);
  assert.match(helper, /--print-uris --no-install-recommends "\$\{packages\[@\]\}"/);
  assert.match(helper, /cut -d ' ' -f 2- "\$manifest" \| sort \| sha256sum/);
  assert.match(helper, /key=playwright-system-v1-\$browser-\$ImageOS-\$ImageVersion-\$PLAYWRIGHT_VERSION-\$digest/);
});

test("the unit-test job's video decoder install is cached, retries once, and every step fits its budget", () => {
  // A slow apt mirror once held this install for 9-20 minutes, and the job's 20-minute budget then
  // cancelled Unit Tests with no test failing, which dropped five merge groups in one day (#2328).
  // A mirror that stayed slow for hours then failed both bounded attempts, so the packages are
  // cached (#2345). Every decoder step is compared whole, like the Playwright installs above: a
  // dropped timeout, a cache step that can fail the job, a key that no longer follows the runner
  // image or the resolved package versions, a hit that can still reach the mirror, a retry that no
  // longer follows its attempt, swallows its own failure or skips clearing the first attempt's
  // processes, or a lost error naming the install all fail here.
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8").replace(/\r\n/g, "\n");
  const job = ci.slice(ci.indexOf("\n  unit:\n"), ci.indexOf("\n  delegated_pipeline:\n"));
  const steps = job.split(/^      - name: /m).slice(1)
    .map((step) => step.replace(/(?:\n *(?:#[^\n]*)?)+$/, ""));
  const name = "Install Isolated Video Decoder for Unit Tests";
  const names = [
    "Resolve Isolated Video Decoder Packages",
    "Restore Isolated Video Decoder Packages",
    name,
    `Retry ${name}`,
    "Verify Isolated Video Decoder for Unit Tests",
    "Collect Isolated Video Decoder Packages",
    "Save Isolated Video Decoder Packages",
  ];
  const first = steps.findIndex((step) => step.startsWith(`${names[0]}\n`));
  assert.match(steps.find((step) => step.startsWith("Install Dependencies\n")),
    /id: apt-cache-image[\s\S]*echo "image=\$\{ImageOS:\?\}-\$\{ImageVersion:\?\}" >> "\$GITHUB_OUTPUT"/,
    "the image prefix must be available independently of apt resolution");
  assert.notEqual(first, -1, `${names[0]}: step is missing from the unit-test job`);
  const decoder = steps.slice(first, first + names.length);
  assert.deepEqual(decoder.map((step) => step.split("\n")[0]), names,
    "the video decoder steps must run together and in this order");
  const index = first + names.indexOf(name);
  assert.ok(first + names.length <= steps.findIndex((step) => step.startsWith("Unit Tests\n")),
    `${name}: the install must be verified before Unit Tests, which need bubblewrap and FFmpeg`);

  const bounds = decoder.map((step) => Number(step.match(/^        timeout-minutes: (\d+)$/m)?.[1]));
  bounds.forEach((minutes, position) => assert.ok(minutes > 0, `${names[position]}: needs its own timeout-minutes`));
  const [resolveStep, restoreStep, , , verifyStep, collectStep, saveStep] = decoder;
  const [resolveBound, restoreBound, , , verifyBound, collectBound, saveBound] = bounds;
  const attempts = [bounds[2], bounds[3]];
  const cacheAction = restoreStep.match(/^        uses: actions\/cache\/restore@([0-9a-f]{40}) # (v[\d.]+)$/m);
  assert.ok(cacheAction, `${names[1]}: must use actions/cache/restore pinned to a full commit SHA`);
  const path = "~/.cache/video-decoder-packages";
  const list = '"$RUNNER_TEMP/video-decoder-packages.txt"';
  const key = "${{ steps.video-decoder-packages.outputs.key }}";

  // The key covers the runner image and the exact archives apt would fetch for this install: their
  // file names carry package and version, and each line also carries the size and checksum.
  assert.equal(resolveStep, [
    names[0],
    "        id: video-decoder-packages",
    "        continue-on-error: true",
    `        timeout-minutes: ${resolveBound}`,
    "        run: |",
    '          : "${ImageOS:?}" "${ImageVersion:?}"',
    "          sudo apt-get update -qq",
    '          archives="$(sudo apt-get install -qq --print-uris --no-install-recommends bubblewrap ffmpeg)"',
    '          test -n "$archives"',
    `          printf '%s\\n' "$archives" > ${list}`,
    `          digest="$(cut -d ' ' -f 2- ${list} | sort | sha256sum | cut -c 1-64)"`,
    '          echo "key=video-decoder-$ImageOS-$ImageVersion-$digest" >> "$GITHUB_OUTPUT"',
  ].join("\n"), `${names[0]}: the key must hash the runner image and the resolved archives, and resolving must not fail the job`);
  assert.equal(restoreStep, [
    names[1],
    "        id: video-decoder-cache",
    "        continue-on-error: true",
    `        timeout-minutes: ${restoreBound}`,
    `        uses: actions/cache/restore@${cacheAction[1]} # ${cacheAction[2]}`,
    "        with:",
    `          path: ${path}`,
    "          key: ${{ steps.video-decoder-packages.outputs.key || format('video-decoder-{0}-unresolved', steps.apt-cache-image.outputs.image) }}",
    "          restore-keys: ${{ format('video-decoder-{0}-', steps.apt-cache-image.outputs.image) }}",
  ].join("\n"), `${names[1]}: must prefer an exact key and restore an image prefix on every miss`);
  assert.equal(steps[index], [
    name,
    "        id: video-decoder",
    "        continue-on-error: true",
    `        timeout-minutes: ${attempts[0]}`,
    "        env:",
    "          CACHE_HIT: ${{ steps.video-decoder-cache.outcome == 'success' && steps.video-decoder-cache.outputs.cache-matched-key != '' }}",
    "          CACHE_FALLBACK: ${{ steps.video-decoder-packages.outputs.key == '' }}",
    "          CACHE_EXACT: ${{ steps.video-decoder-cache.outputs.cache-hit == 'true' }}",
    "        run: |",
    "          sudo pkill -KILL -x apt-get || true",
    '          if [ "$CACHE_HIT" = true ]; then',
    `            sudo cp ${path}/*.deb /var/cache/apt/archives/`,
    "          fi",
    '          if [ "$CACHE_HIT" = true ] && { [ "$CACHE_EXACT" = true ] || [ "$CACHE_FALLBACK" = true ]; }; then',
    "            archives=()",
    '            if [ "$CACHE_FALLBACK" = true ]; then',
    "              archives=(~/.cache/video-decoder-packages/*.deb)",
    "            fi",
    '            sudo apt-get install -y --no-install-recommends --no-download --no-remove bubblewrap ffmpeg "${archives[@]}"',
    "          else",
    "            sudo apt-get update -qq",
    "            sudo apt-get install -y --no-install-recommends bubblewrap ffmpeg",
    "          fi",
  ].join("\n"), `${name}: first attempt must be bounded, install a hit without the mirror, and allow one retry`);
  assert.equal(steps[index + 1], [
    `Retry ${name}`,
    "        if: ${{ !cancelled() && steps.video-decoder.outcome == 'failure' }}",
    `        timeout-minutes: ${attempts[1]}`,
    "        run: |",
    `          trap 'echo "::error::${name} failed on both attempts, so the unit tests did not run"' ERR`,
    "          sudo pkill -KILL -x 'apt-get|dpkg' || true",
    "          sudo dpkg --configure -a",
    "          sudo apt-get update -qq",
    "          sudo apt-get install -y --no-install-recommends bubblewrap ffmpeg",
  ].join("\n"), `${name}: retry must immediately follow, clear the stalled attempt, and fail the job naming the install`);
  assert.equal(verifyStep, [
    names[4],
    `        timeout-minutes: ${verifyBound}`,
    "        run: |",
    "          bash scripts/configure-ci-bubblewrap.sh",
    "          bwrap --version",
    "          ffmpeg -hide_banner -version",
  ].join("\n"), `${names[4]}: bubblewrap and FFmpeg must be executable before Unit Tests, whichever path installed them`);
  assert.equal(collectStep, [
    names[5],
    "        id: video-decoder-collect",
    "        if: steps.video-decoder-packages.outputs.key != '' && steps.video-decoder-cache.outputs.cache-hit != 'true'",
    "        continue-on-error: true",
    `        timeout-minutes: ${collectBound}`,
    "        run: |",
    `          rm -rf ${path}`,
    `          mkdir -p ${path}`,
    "          while read -r _ archive _; do",
    `            cp "/var/cache/apt/archives/$archive" ${path}/`,
    `          done < ${list}`,
  ].join("\n"), `${names[5]}: a miss must cache exactly the archives its key was computed from, and never fail the job`);
  assert.equal(saveStep, [
    names[6],
    "        if: steps.video-decoder-collect.outcome == 'success'",
    "        continue-on-error: true",
    `        timeout-minutes: ${saveBound}`,
    `        uses: actions/cache/save@${cacheAction[1]} # ${cacheAction[2]}`,
    "        with:",
    `          path: ${path}`,
    `          key: ${key}`,
  ].join("\n"), `${names[6]}: must save only a complete collection under the restored key, and never fail the job`);

  // Every decoder step running to its bound, including both install attempts, must still leave the
  // Unit Tests step its whole bound, or a stall the retry recovers from cancels the unit tests anyway,
  // which is the failure #2328 removed. The next test checks that, with every other step's bound too.
});

test("video prefix-cache installs clear the resolver lock and reject incomplete archives without downloading", { skip: process.platform !== "linux" }, () => {
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8");
  const step = ci.split("      - name: Install Isolated Video Decoder for Unit Tests\n")[1].split("      - name:")[0];
  const shell = step.split("        run: |\n")[1].trimEnd().split("\n").map((line) => line.slice(10)).join("\n");
  const dir = mkdtempSync(resolve(tmpdir(), "video-cache-test-"));
  try {
    const cache = resolve(dir, ".cache/video-decoder-packages");
    mkdirSync(cache, { recursive: true });
    const archive = resolve(cache, "ffmpeg_1_amd64.deb");
    writeFileSync(archive, "inert cached archive");
    writeFileSync(resolve(dir, "sudo"), `#!/bin/bash
printf '%s\\n' "$*" >> "$CACHE_TEST_CALLS"
if [[ "$1" == pkill ]]; then exit 1; fi
if [[ "$1" == cp ]]; then exit 0; fi
if [[ "$*" == *--no-download* ]]; then exit "$CACHE_TEST_OFFLINE_STATUS"; fi
exit 0
`, { mode: 0o755 });
    for (const [cacheHit, cacheFallback, cacheExact] of [["true", "true", "false"], ["true", "false", "true"], ["false", "true", "false"], ["true", "false", "false"]]) {
      for (const offlineStatus of ["0", "23"]) {
        const callsPath = resolve(dir, "calls");
        writeFileSync(callsPath, "");
        const result = spawnSync("bash", ["-e", "-c", shell], { encoding: "utf8", env: {
          ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}`, CACHE_HIT: cacheHit, CACHE_FALLBACK: cacheFallback,
          CACHE_EXACT: cacheExact,
          CACHE_TEST_CALLS: callsPath, CACHE_TEST_OFFLINE_STATUS: offlineStatus,
        } });
        assert.equal(result.error, undefined);
        const offline = cacheHit === "true" && (cacheExact === "true" || cacheFallback === "true");
        assert.equal(result.status, offline ? Number(offlineStatus) : 0);
        const calls = readFileSync(callsPath, "utf8").trim().split("\n");
        assert.equal(calls[0], "pkill -KILL -x apt-get");
        if (offline) {
          assert.equal(calls.at(-1), `apt-get install -y --no-install-recommends --no-download --no-remove bubblewrap ffmpeg${cacheFallback === "true" ? ` ${archive}` : ""}`);
          assert.ok(!calls.some((call) => call.startsWith("apt-get update")));
        } else {
          assert.deepEqual(calls.slice(cacheHit === "true" ? 2 : 1), ["apt-get update -qq", "apt-get install -y --no-install-recommends bubblewrap ffmpeg"]);
          if (cacheHit === "true") assert.equal(calls[1], `cp ${archive} /var/cache/apt/archives/`);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the unit and checks jobs name the step that exceeds its budget (#3770)", () => {
  // A job budget that runs out cancels the job and names no step: #3770's merge groups were cancelled
  // during the web build after every unit test had passed. So every `run:` step in these two jobs
  // carries its own timeout-minutes, and the job budget covers all of those bounds at once (both
  // video decoder attempts included) plus a fixed allowance for the pinned setup actions, which
  // take well under a minute. Whichever step overruns then fails under its own name first, unless
  // a setup action itself stalls past the allowance.
  const SETUP_ACTION_ALLOWANCE_MINUTES = 5;
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8").replace(/\r\n/g, "\n");
  for (const [id, next] of [["checks", "unit"], ["unit", "delegated_pipeline"]]) {
    const job = ci.slice(ci.indexOf(`\n  ${id}:\n`), ci.indexOf(`\n  ${next}:\n`));
    const budget = Number(job.match(/^    timeout-minutes: (\d+)$/m)?.[1]);
    const steps = job.split(/^      - /m).slice(1);
    assert.ok(steps.length > 5, `${id}: steps must be readable`);
    let bounded = 0;
    for (const step of steps) {
      const name = step.match(/^(?:name: )?([^\n]*)/)[1];
      const bound = Number(step.match(/^        timeout-minutes: (\d+)$/m)?.[1] ?? 0);
      if (/^        run: /m.test(step)) assert.ok(bound > 0, `${id}: ${name} needs its own timeout-minutes`);
      else assert.match(step, /^ *(?:- )?uses: [^\s@]+@[0-9a-f]{40}/m, `${id}: ${name}: a step is a run step or a pinned action`);
      bounded += bound;
    }
    assert.ok(bounded + SETUP_ACTION_ALLOWANCE_MINUTES <= budget,
      `${id}: timeout-minutes ${budget} must cover every step's own bound (${bounded} minutes) plus ` +
      `${SETUP_ACTION_ALLOWANCE_MINUTES} minutes for the setup actions, so a timeout names its step`);
  }
});

test("PR workflow expressions satisfy the complete event matrix", () => {
  const { groupTemplate, jobGuard } = workflowContract(WORKFLOWS[0]);
  const expressions = groupExpressions(groupTemplate);

  for (const row of EVENT_MATRIX) {
    const github = githubContext(row);
    const lane = evaluate(expressions.lane, github);
    const shouldRun = evaluate(jobGuard, github);
    const refSegment = evaluate(expressions.ref, github);

    assert.equal(lane, row.expectedLane, `${row.name}: wrong concurrency lane`);
    assert.equal(shouldRun, row.expectedRun, `${row.name}: wrong job decision`);
    assert.equal(refSegment, row.expectedRef, `${row.name}: wrong concurrency ref segment`);
    assert.notEqual(String(refSegment).length, 0, `${row.name}: empty concurrency ref segment`);
    assert.equal(
      lane === "draft",
      shouldRun === false,
      `${row.name}: draft lane must be exactly the skipped-job lane`,
    );
  }
});

test("every CI Node setup retries once with the same pinned action and version", () => {
  const ci = readFileSync(resolve(process.cwd(), WORKFLOWS[0]), "utf8");
  const steps = ci.split(/^      - name: /m).slice(1);
  const setupSteps = steps.filter((step) => /^        uses: actions\/setup-node@/m.test(step));
  assert.equal(setupSteps.length, 18, "nine Node setups each need one retry");

  const versions = [];
  for (const [index, step] of steps.entries()) {
    if (!/^        uses: actions\/setup-node@/m.test(step) || step.startsWith("Retry ")) continue;

    const name = step.split("\n", 1)[0];
    const retry = steps[index + 1];
    const id = step.match(/^        id: ([a-z0-9_]+)$/m)?.[1];
    const action = step.match(/^        uses: (actions\/setup-node@[0-9a-f]{40})/m)?.[1];
    const inputs = step.match(/^        with:\n((?:          [^\n]+\n?)*)/m)?.[1];
    assert.ok(id, `${name}: first attempt needs an ID`);
    assert.ok(action, `${name}: setup-node must be pinned by commit SHA`);
    assert.ok(inputs, `${name}: setup-node needs version inputs`);
    assert.match(step, /^        continue-on-error: true$/m, `${name}: first attempt must allow a retry`);
    assert.ok(retry.startsWith(`Retry ${name}\n`), `${name}: retry must immediately follow the first attempt`);
    assert.ok(retry.includes(`        if: \${{ !cancelled() && steps.${id}.outcome == 'failure' }}\n`),
      `${name}: retry must run after this attempt fails unless the job is cancelled`);
    assert.equal(retry.match(/^        uses: (actions\/setup-node@[0-9a-f]{40})/m)?.[1], action,
      `${name}: retry must use the same pinned action`);
    assert.equal(retry.match(/^        with:\n((?:          [^\n]+\n?)*)/m)?.[1], inputs,
      `${name}: retry must use the identical version and cache inputs`);
    assert.doesNotMatch(retry, /^        continue-on-error:/m,
      `${name}: a persistent setup failure must fail the job`);
    versions.push(inputs.trim());
  }

  assert.deepEqual(versions, [
    "node-version-file: .nvmrc\n          cache: pnpm",
    "node-version: 22.13.0",
    "node-version: 23.2.0",
    "node-version: 23.4.0",
    "node-version-file: .nvmrc",
    "node-version-file: .nvmrc\n          cache: pnpm",
    "node-version-file: .nvmrc\n          cache: pnpm",
    "node-version-file: .nvmrc\n          cache: pnpm",
    "node-version-file: .nvmrc\n          cache: pnpm",
  ]);
});

test("every workflow job bounds its own runtime", () => {
  // Without timeout-minutes a hung job runs to GitHub's 360-minute default. CI normally
  // finishes in under 20 minutes, so any bound here is a large improvement; the ceiling
  // below just keeps a future edit from restoring the default in all but name.
  const MAX_TIMEOUT_MINUTES = 60;
  // The release build job is the one measured exception: its macOS legs wait on Apple's
  // notary service, which held a first submission for 39 minutes (run 35182251227), and Tauri
  // passes --wait with no cap of its own. That job may select a per-platform bound with a
  // `startsWith(matrix.os, 'macos') && <macos> || <other>` expression; the macOS value is
  // capped separately and every other platform stays under the general ceiling.
  const RELEASE_BUILD_JOB = "build";
  const MAX_RELEASE_MACOS_TIMEOUT_MINUTES = 120;
  const PLATFORM_TIMEOUT_EXPRESSION =
    /^ {4}timeout-minutes: \$\{\{ startsWith\(matrix\.os, 'macos'\) && (\d+) \|\| (\d+) \}\}$/m;

  const bounded = [...WORKFLOWS, RELEASE_WORKFLOW, WIN32_BASELINES_WORKFLOW];
  for (const path of bounded) {
    const text = readFileSync(resolve(process.cwd(), path), "utf8");
    const jobsIndex = text.search(/^jobs:$/m);
    assert.notEqual(jobsIndex, -1, `${path}: missing jobs block`);

    const jobsBlock = text.slice(jobsIndex);
    const jobHeadings = [...jobsBlock.matchAll(/^ {2}([A-Za-z0-9_-]+):$/gm)];
    assert.notEqual(jobHeadings.length, 0, `${path}: expected at least one job`);

    for (const [index, heading] of jobHeadings.entries()) {
      const end = jobHeadings[index + 1]?.index ?? jobsBlock.length;
      const body = jobsBlock.slice(heading.index, end);

      if (path === RELEASE_WORKFLOW && heading[1] === RELEASE_BUILD_JOB) {
        const platformTimeout = body.match(PLATFORM_TIMEOUT_EXPRESSION);
        if (platformTimeout) {
          const [, macos, other] = platformTimeout.map(Number);
          assert.ok(
            macos <= MAX_RELEASE_MACOS_TIMEOUT_MINUTES,
            `${path}: job "${heading[1]}" macOS timeout-minutes ${macos} exceeds ${MAX_RELEASE_MACOS_TIMEOUT_MINUTES}`,
          );
          assert.ok(
            other <= MAX_TIMEOUT_MINUTES,
            `${path}: job "${heading[1]}" non-macOS timeout-minutes ${other} exceeds ${MAX_TIMEOUT_MINUTES}`,
          );
          continue;
        }
      }

      // A job that calls a workflow cannot carry timeout-minutes; the called workflow's own jobs
      // are bounded instead, so that workflow must be one this loop reads.
      const called = body.match(/^ {4}uses: \.\/(\.github\/workflows\/[\w.-]+\.yml)$/m);
      if (called) {
        assert.ok(bounded.includes(called[1]),
          `${path}: job "${heading[1]}" calls ${called[1]}, whose jobs this test does not bound`);
        continue;
      }

      const timeout = body.match(/^ {4}timeout-minutes: (\d+)$/m);

      assert.ok(timeout, `${path}: job "${heading[1]}" must set timeout-minutes`);
      // #3649 adds 8m of bounded cache/verification phases plus 75s enforcement to
      // the measured Chromium model; #3628's ten-shard 1147s measured remainder derives a 54m cap.
      // Only this job may exceed the general ceiling (see workflow-browser-budget.test.mjs).
      const maximum = path === WORKFLOWS[0] && heading[1] === "browser" ? 54 : MAX_TIMEOUT_MINUTES;
      assert.ok(
        Number(timeout[1]) <= maximum,
        `${path}: job "${heading[1]}" timeout-minutes ${timeout[1]} exceeds ${maximum}`,
      );
    }
  }
});
