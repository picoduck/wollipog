# Required CI Aggregation

`Typecheck, Test & Sidecar Bundle` is the protected required context in
`.github/workflows/ci.yml`. Its `check` job waits for `checks`, the sharded
[`unit`](#unit-test-shards-and-step-budgets) job, `browser`, the `win32` reusable
workflow, `webkit`, `delegated_pipeline`, the optional PR `suite_plan`, and the
[disabled merge-group gate](#disabled-merge-group-gate) `merge_group_gate`. The six
work results must be `success`. With the routing variable absent or ordinarily off,
the plan must be `skipped` with no output; an activated PR requires a successful
plan with an explicit `full` or `fast` output. Failure, cancellation, missing or
unknown output and unexpected skipping produce a failing shell exit with a named
diagnostic. [The assurance contract](ci-pr-assurance.md) records owner activation of
`CI_PR_BROWSER_ROUTING=enabled` at 2026-11-05T14:55:12Z; merging its machinery
alone did not activate it.
GitHub's case-insensitive expression matching admits a plan for case variants of
`enabled`, but exact raw shell checks force those variants to full and reject a
fast aggregate. The absent/ordinary off state still adds no executed jobs.

Full coverage uses ten browser shards on every event while routing is off,
and always on main, ordinary manual dispatch and reusable rolling validation. Merge groups
stay full unless the disabled merge-group gate below is separately activated.
Only an activated, trusted `CI_PR_BROWSER_ROUTING` plan uses critical-plus-changed
Chromium files in one job. All PR Node shards execute the full suite.
The former `CI_PR_SUITE_ROUTING` variable no longer controls PR coverage.
The protected job name is always the static literal `Typecheck, Test & Sidecar Bundle`,
including before GitHub starts it. An explicit dispatch-only `browser_benchmark`
input simulates critical-only work under
the separate `benchmark_check` job, whose static name is `PR Browser Benchmark Result`.
That job requires success from all six work dependencies. The protected aggregator
executes and deliberately fails in this mode: a skipped check would count as
passing under [GitHub protection](https://docs.github.com/en/pull-requests/reference/status-checks).
Use the separate dispatch-only `ci-pr-browser-benchmark.yml` caller, whose
`Browser Benchmark` job prefixes every reusable result. It creates no check with
the exact protected name, so its intentional sentinel failure cannot replace a
PR result. Direct CI dispatch with the flag remains fail-closed and must not be
used on a PR head. The overall benchmark workflow is expected to fail; only its
prefixed diagnostic result describes success. The reusable input defaults to false
and rolling callers omit it. PR/merge-group events cannot consume this input.
All other coverage stays mandatory. Checks/browser
wait for optional routing and use `!cancelled()` plus the same draft guard so an
expected disabled plan skip cannot skip full work. WebKit/Windows stay independent.

For PR runs, the job condition uses `!cancelled()` with the existing draft guard.
[GitHub's expression reference](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#status-check-functions)
defines `cancelled()` as workflow cancellation and recommends `!cancelled()` for
jobs that should run regardless of success or failure. Including this status
function also prevents an implicit `success()` check from hiding failed or
skipped dependencies. A dependency's `needs.<job>.result` is inspected separately
by the aggregator shell while the PR workflow remains active. Whole-workflow
cancellation permits the PR aggregator to be cancelled with its obsolete run.
The cancellation term is `(github.event_name != 'pull_request' || !cancelled())`:
non-PR full runs retain unconditional aggregation, including after cancellation.
The benchmark's protected aggregate fails explicitly even when every work job
passes. Its independent diagnostic aggregate uses `!cancelled()`.
This preserves merge-group and reusable rolling-main failure-reporting behavior
instead of extending the PR cancellation change to those events.

Draft PRs remain excluded. `ready_for_review` still runs even with a stale draft
payload, and delayed draft events retain their separate concurrency lane.
Workflow name, PR number or ref, and draft/active lane still define concurrency,
so unrelated PRs and distinct merge-group refs remain independent. Main-push full
validation now uses the separate rolling worker's native active/pending lane; its
reusable CI call does not share ordinary CI's concurrency group.
Merge-group runs retain the same cancellation admission, dependency checks and required name.
The separate obsolete-merge-group monitor and CI permissions are unchanged.

## Unit-Test Shards and Step Budgets

Refs #3770. The full Node suite grew to 1,816–1,896 seconds by 2026-10-30, inside the
35-minute `Typecheck, Unit Tests & Bundles` job. Merge groups were cancelled during the web
build after every test had passed, and a cancelled job names no step. The work is now split:

- `checks` (**Typecheck & Bundles**) keeps typecheck, the Node engine boundaries, delegated
  containment and the bundles, about five minutes.
- `unit` (**Unit Tests (1)** through **(5)**) runs one shard each of the same planned
  suite. `scripts/node-test-plan.mjs` assigns measured files to the least-loaded shard
  in descending cost order and independently distributes unmeasured files evenly. Every
  discovered file runs in exactly one shard. Each shard installs the video decoder it
  needs; `fail-fast` is off.

Coverage is unchanged: each shard runs the same discovery and plan as `pnpm test:ci`, and
`scripts/node-test-plan.test.mjs` proves the shards are disjoint and their union is the
plan, for every suite and shard count. Only the disabled merge-group gate retains
a sharded `node-fast` selection; every PR runs full Node testing. The `unit` job uses the same guard and
`needs` as `checks`, and the aggregator requires `needs.unit.result` to be `success`: one
failed, cancelled or skipped shard fails the required check under the name **Unit Tests**.
Main-push validation reuses this workflow, so the rolling inventory, release
certification, main health and the restoration verifier require all five shard jobs and
their `Unit Tests` steps.

Every `run:` step in these two jobs has its own `timeout-minutes`, and the job budget
covers all of those bounds at once, both decoder install attempts included, plus five
minutes for the pinned setup actions. A step that overruns therefore fails under its own
name before the job budget can cancel the job. The **Unit Tests** step allows 18 minutes
with five shards ([balance and timing evidence](ci-node-shards-2026-12-25.md)).
The **Typecheck & Bundles** job allows 38 minutes, and each **Unit Tests** shard allows
50 minutes. To add a shard, extend
the matrix list, `scripts/node-shard-count.mjs` and the `/5` denominators together. The workflow contract test requires
them to agree, and pins each job's shape as it does the browser shards.

Merge groups run the workflow file from the group's own merge commit, so a pull request
changing this layout is validated by its own new jobs in the queue. Main-health and
certification records from before the split lack the shard jobs and stay unverified;
the first rolling run after the merge provides new full evidence.

## Same-Head Runs

GitHub can start two `pull_request` runs for one head commit, for example when a
pull request is retargeted and force-pushed within the same second (#3283). When
both shared one lane with `cancel-in-progress: true`, one was cancelled, and its
`cancelled` aggregator stayed on that head beside the other run's `success`. The
head's check rollup then read `FAILURE` and the pull request stayed blocked until
someone re-ran the cancelled run.

Pull-request lanes therefore also include the head commit, and pull-request runs
never cancel in progress (`cancel-in-progress` is `true` only for other events).
A second run of the same head waits for the first and then runs to completion, so
no cancelled required check is left on a head that is still current.

Runs of an older head are cancelled by `.github/workflows/pr-ci-supersede.yml`
instead. On `workflow_run` `requested` for a CI `pull_request` run, it queues the
default branch's `scripts/pr-ci-supersede.mjs`, never the pull request's code. That
script acts only when every open pull request from the run's head repository and
branch is ready and has that run's head commit. It re-reads that just before
cancelling, and then cancels only active CI `pull_request` runs of the same head
repository and branch on other head commits. A draft head supersedes nothing, as
draft events never displaced a ready run before. If the evidence is unavailable or
a cancel is refused, older-head CI simply runs to completion: that costs runner
time, never the current head's required check.

`requested` lets cleanup queue before the new CI run receives its first runner,
rather than waiting for `in_progress`. GitHub [does not emit `requested` on
reruns](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run),
so `in_progress` remains admitted for `run_attempt > 1`. First-attempt
`in_progress` invocations are skipped by the job condition, before requesting a
runner, to avoid doing the same cleanup twice. Both entry points use the same
live-head and readiness checks, including before every cancellation. A delayed
event after a force-push back to an earlier SHA cannot supersede that current SHA.

This is partial mitigation for #3420: cleanup still runs on `ubuntu-24.04` in
the contended hosted pool. Earlier queue admission provides an opportunity to act
sooner; it does not provide a runner-independent cancellation bound. That issue's
runner-independent criterion remains open pending a human infrastructure decision.
Neither fixture tests nor the trigger change prove a production latency improvement.

For before/after observation, measure first-attempt CI creation (the request-time
proxy) to the corresponding supersede job's `started_at`, as well as that job's
own `created_at` to `started_at` runner wait. The structured supersede log's
`runId` identifies its source CI run; read that run's `created_at` from the Actions
API. Exclude reruns from this request-time comparison, since their run creation
predates the rerun. Keep skipped jobs and missing source evidence separate.
Use `scripts/merge-queue-wait-report.mjs` for merge-group runner wait over the
same window (see [Merge-Queue Wait](merge-queue-wait.md)). Collect natural
post-merge traffic; do not manufacture runs or cancellations to measure this change.

## Disabled Merge-Group Gate

Refs #3637 under #3625. **Nothing is activated.** Today every merge group runs full
regression; `CI_PR_BROWSER_ROUTING` only reduces ready pull-request browser runs. The
merge-group gate is prepared, inert machinery for a later, separately approved cutover.

| Repository Variable `CI_MERGE_GROUP_GATE` | Behavior |
| --- | --- |
| Absent, empty, `disabled` (the rollback value) or any other ordinary value | `Merge Group Gate` is skipped and consumes no runner. Merge groups run today's full validation; the aggregator requires the gate to be `skipped` with no output. |
| Case variants such as `Enabled` | GitHub's case-insensitive `==` admits the gate job (one five-minute runner, no API or Git work), whose exact shell check selects `full`. Coverage is unchanged; the aggregator requires the job's success and rejects a `fast` output. |
| Exactly `enabled` | The gate evaluates every precondition below. Any unmet or unavailable precondition selects `full`. |

The gate checks out current `refs/heads/main` with non-persisted credentials and runs
`scripts/ci-merge-group-gate.mjs` from it, never the group's code. It reduces work only
when **all** of these hold:

1. The event is `merge_group` and the raw variable is exactly `enabled`.
2. **Regression admission is actually enforced** per [#3633's contract](main-merge-admission.md):
   one read of the active `main` branch rules must show the merge queue, the unchanged
   `Typecheck, Test & Sidecar Bundle` context, and the `Regression Admission` context
   pinned to a specific app issuer (`integration_id`). The dry-run shadow
   (`CI_REGRESSION_ADMISSION=dry-run`) changes no ruleset and never satisfies this.
3. `.github/workflows/ci.yml` is identical at trusted main and the group head.
4. [#3629's trusted selector](ci-suites.md) run from trusted main over the **combined**
   diff from current main to the group head (every queued change ahead of main, not
   only the last PR) returns `fast` with no reasons and only ordinary risk, with an
   exact context binding trusted main, the tested group SHA and `combined-merge-group`.
   A group that does not descend from current main, and every affected, full,
   high-risk or uncertain selection, stays full.

A `fast` decision retains the historical gate reduction: the `node-fast` group and one
critical Chromium leg. Typecheck, engine boundaries, delegated containment, bundles,
production smoke, WebKit and Windows comparison stay mandatory. The gate job records
the decision as job-level evidence: exactly one of **Record Full Merge Group Coverage**
or **Record Reduced Merge Group Coverage** runs.

Checks and browser work consume a `fast` output only from a gate whose result is
`success`; a failed, cancelled or skipped gate that retained an output still runs the
full suite set. The aggregator keeps its name and every existing requirement. With the gate admitted
it also requires the gate's `success` and an explicit `full` or `fast` output; failure,
cancellation, a missing or unknown mode, or `fast` without the exact lowercase value
fails the required check. Without admission, any gate result other than `skipped`, or
any gate output, fails it. The PR path is unchanged: the PR expressions and shells only
gain a separate merge-group branch that is false for every non-merge-group event.

Evaluate a proposed configuration offline (one local JSON file, no API or Git reads):

```sh
node scripts/ci-merge-group-gate.mjs evaluate --config proposal.json
# proposal.json: {"gate","event","trustedMainSha","testedSha","workflowMatches","selection","rules"}
```

`rules` is the branch-rules response; enforcement is always derived from it.

### Rollback and Restoration Proof

Roll back by deleting `CI_MERGE_GROUP_GATE` or setting it to `disabled`. Per
[#3633's mandatory order](main-merge-recovery.md#operator-activation-and-rollback),
full queue validation must be restored **and independently verified before any
admission hold is removed**. `scripts/ci-merge-group-restoration.mjs` is that read-only
verifier:

```sh
GITHUB_TOKEN=<read token> node scripts/ci-merge-group-restoration.mjs \
  --repository picoduck/wollipog --since <switch-back UTC time> \
  --trusted-ref <reviewed full-coverage commit SHA> [--runs 1-3]
node scripts/ci-merge-group-restoration.mjs --repository ... --since ... --trusted-ref ... --fixture runs.json
```

Job and step names prove nothing about a workflow that a merge group may have edited.
`--trusted-ref` is therefore mandatory: a reviewed commit whose `ci.yml` and
`settings-rows-win32.yml` define full coverage with the gate disabled. Every selected
run must have executed exactly those two Git blobs; any difference, including an
edited Unit Tests command under the same step name, is a refusal.

It reads the run listing, the trusted commit's `.github/workflows` listing, then one
job listing and one workflow listing per selected run (at most eight GET requests,
four for the default single run), never dispatches or writes, and exits 0 only when
the newest `--runs` completed merge-group runs created after the switch-back each
prove full coverage on their exact attempt: the trusted workflow blobs; a successful
queue run of `ci.yml`; the rolling full
inventory (`Typecheck & Bundles` with every engine, containment and bundle step, the
five `Unit Tests (n)` shards each with its `Unit Tests` step, all ten browser shards and no extra leg, shard 1's production smoke,
WebKit, the win32 change detection, the aggregator); the path-scoped win32 comparison
succeeded or was skipped; and `Merge Group Gate` absent or skipped with no reduced-coverage
record. A failing, in-progress, partial or gate-active run is a refusal, not a pass. The
JSON output is the `fullQueueProof` that `planRollback` requires (`workflowSha` is the
trusted commit, with its `workflowBlobs`); it still needs separate operator hold-removal
approval. The jobs API cannot show which shell branch a step took: Node coverage rests
on the verified definition plus the skipped gate, which make the reduced branch unreachable.

### Readiness, Rollback Triggers and Activation Proposal

Three inert companions prepare a later, separately approved cutover; none changes a
setting or reads GitHub:

- `scripts/fast-gate-rollback.mjs` defines the rollback triggers and proposed thresholds
  (`approved: false`; unapproved thresholds always evaluate to rollback). Its rehearsal
  drives each trigger from an active fast gate to `CI_MERGE_GROUP_GATE=disabled`, this
  verifier's proof and `planRollback`, and checks that hold removal is refused without
  a verified proof. `plan --proof restoration.json` runs `planRollback` offline.
- `scripts/fast-gate-readiness-report.mjs` generates the dated
  [readiness report](fast-gate-readiness-2026-10-28.md). It separates criteria that are
  met from observation, approval and code gaps, and reports too little data as incomplete.
  `--check` fails when the committed report drifts.
- The [activation proposal](fast-gate-activation-proposal.md) lists the exact variable
  values, the ruleset body, the status-writing identity, the thresholds and their basis,
  the bounded rollout, the measurement plan, rollback commands with read-back, and the
  guidance text to apply at activation.

Merge-queue wait measurement models an executed `Merge Group Gate` as critical-path
execution ([Merge-Queue Wait](merge-queue-wait.md)).

## Bounds and Evidence Limits

The aggregator owns one shell step and retains a five-minute job budget, measured
after runner execution starts. When ordinary cancellation marks a running job
for cancellation, [GitHub's cancellation reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation)
describes interruption and a five-minute forced-termination timeout for jobs
marked for cancellation. These bounds do not promise a wall-clock deadline for
queue admission, hosted-runner availability, or concurrency-slot release.

Issue #2452 records an obsolete PR run whose aggregator remained queued while
the replacement had no jobs until manual force cancellation. Final API records
corroborate the timing, but cannot reconstruct those earlier queue states or
prove their scheduler root cause. The cancellation-resistant `always()`
condition is a supported explanation for continued running jobs, and a plausible
contributor to this queued occurrence. No deterministic reproduction of GitHub's
queued-job behavior is claimed. A necessary fixture correction in PR #2454
naturally superseded [run 37085499566](https://github.com/picoduck/wollipog/actions/runs/37085499566),
which already used `!cancelled()`. The obsolete run and its required aggregator
both concluded `cancelled`; its replacement started without manual cancellation.
That is one observed check-conclusion outcome, not proof of every queued,
same-head replacement, dependency-timeout, or cancellation interleaving.

## Missing Required Aggregate

**Means:** a completed CI attempt has no protected aggregate record, or the API evidence is incomplete.
**First check:** collect the exact attempt's full job inventory, compare its check suite, and open the workflow run page's Annotations section.
**Escalate to:** a repository operator, then GitHub Support for workflow-level internal errors or unexplained absence.

Use the version-2 report (`--all-events --json`) when investigating presence and outcome.
Its per-attempt `aggregation` field is independent of timestamps: `absent` means a terminal
run with a complete inventory but no job of the protected name; `pending` distinguishes
`not-created` on an active run from a recorded `job-waiting`. `running`, `passing`,
`failing`, `cancelled` and `skipped` describe the recorded job. Incomplete listings,
duplicate aggregate records, and unsupported statuses are `unmeasured`.
Older exports can be recombined offline with `--input` to derive the field from retained metadata.
Missing timing is not missing aggregation; the legacy `aggregatorNeverRan` timing counter
alone cannot distinguish these cases. These reports are advisory and grant no merge authority.
Absence describes the API records, not whether the job should have been admitted; check event
and draft guards before treating an absent record as an incident.

For an exact incident, substitute the public repository, numeric run/attempt and check-suite IDs:

```sh
gh api repos/OWNER/REPO/actions/runs/RUN/attempts/ATTEMPT
gh api --paginate 'repos/OWNER/REPO/actions/runs/RUN/attempts/ATTEMPT/jobs?per_page=100'
gh api repos/OWNER/REPO/check-suites/SUITE
gh api --paginate 'repos/OWNER/REPO/check-suites/SUITE/check-runs?per_page=100'
gh api --paginate 'repos/OWNER/REPO/check-runs/CHECK/annotations?per_page=100'
gh api 'repos/OWNER/REPO/contents/.github/workflows/ci.yml?ref=TESTED_SHA'
gh run view RUN --attempt ATTEMPT --repo OWNER/REPO
```

Retain run ID, attempt, event, tested SHA, workflow blob, conclusions, counts and queue-removal
reason/time. Verify all pages and uniqueness against `total_count`; do not call a truncated
listing absent. Check that the suite is for the same tested SHA. The check-suite endpoint lists
current check records, so do not use it to attribute a historical attempt after reruns; correlate
job IDs to the exact attempt. Inspect output/annotations on relevant checks and the run page
for orchestration errors. The run page is a separate evidence source: workflow-level errors may
be omitted from the jobs/check-run annotations APIs and from `gh run view`. In the November 9
incident, only that page exposed GitHub's internal server error and correlation ID. Retain that
ID for support; do not treat successful job annotations as proof that no workflow error exists.
Sanitize before sharing; raw responses may contain runner and user identities.

A recorded queue wait is a scheduling investigation under #2674; a failing work job needs its
failure investigated first. A completed run without an aggregate cannot gain one by waiting.
For a workflow internal server error or unexplained missing job, preserve the public run links,
error/correlation ID when present, and workflow comparison for an operator to escalate to GitHub
Support. A successful identical definition alone does not prove a GitHub outage; a reported internal
error identifies a failure class without revealing its internal cause. See the
[November 9 incident](ci-missing-aggregate-2026-11-09.md).

Recovery requires the existing gates: recheck main health, PR head, review and required branch checks;
obtain the applicable merge authorization before re-enqueueing after removal. A rerun also needs the
normal operator authorization. Do not automatically retry, synthesize a passing status, bypass the queue,
remove a required check, or expand timeout/capacity. Verify actual merge separately. Report diagnostic
coverage separately from whether GitHub's underlying failure has been resolved.

## Safe Verification

Run the dedicated source contract and aggregation fixtures:

```sh
node --import tsx --test scripts/workflow-pr-event-contract.test.mjs scripts/workflow-ci-aggregation.test.mjs \
  scripts/workflow-ci-routing.test.mjs scripts/pr-ci-supersede.test.mjs \
  scripts/ci-merge-group-gate.test.mjs scripts/ci-merge-group-restoration.test.mjs \
  scripts/fast-gate-rollback.test.mjs scripts/fast-gate-readiness-report.test.mjs
```

The aggregation fixtures evaluate the actual job condition using inert status
functions, with workflow cancellation independent of dependency results. They
execute the actual aggregator shell for success, failure, cancelled, skipped,
and unknown dependency results; verify named failure diagnostics; and cover
draft, ready-for-review, main, merge-group, and unrelated concurrency cases.
Reverting to `always()` or introducing an implicit-success guard fails coverage.
These tests prove expression and shell behavior under the documented model,
not GitHub's scheduler, service-side status evaluation or forge check conclusions.

Normal PR and merge-queue CI validate successful required aggregation on the
exact delivered head and integration. Observe naturally superseded runs if they
occur; do not create live cancellations solely as a test, cancel unrelated runs,
or interpret any obsolete check conclusion as a current head passing. A skipped
required check can count as successful on GitHub: verify the successful aggregator
on the exact current head and merge integration, not a stale or skipped check.
