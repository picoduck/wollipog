# Job: Flaky Test Triage

Find tests that fail without a code change, and tests that have been failing on `main` long enough
that everyone has started ignoring them.

This job exists because two timing-dependent failures rode on `main` for weeks while every review
prompt carried a hand-written "2 pre-existing failures" note. That is exactly the state this job
should surface automatically.

## Ground Truth

Establish a clean baseline first: confirm the analysis tree matches the pinned `origin/main`
commit before running. If the shared checkout is dirty or differs from `origin/main`, use the
shared skill's detached or managed pinned analysis-worktree route and install preflight; leave
the shared checkout untouched.

Run the suite three times: `pnpm test`. Compare the failure sets. Then run the Playwright suite
three times: `pnpm test:e2e`, from the repository root (the config and baseURL live there). Every
historical flake in this repository has been e2e/browser, so a unit-only pass is structurally
blind to the layer that actually flakes. Before each e2e run, resolve and record the effective
browser port from `playwright.ports.ts` in the actual analysis worktree and the same environment
that will launch the pass. From that worktree's repository root, this prints only the resolved
development port used by `pnpm test:e2e`:

```sh
node --import tsx --input-type=module -e 'import { playwrightPort } from "./playwright.ports.ts"; console.log(playwrightPort("development"));'
```

For `pnpm test:e2e:production`, evaluate `playwrightPort("production")` instead. Managed worktrees
use their assigned port block's first port for development and second for production; plain
checkouts and CI without a block fall back to 4174 and 4175 respectively. An empty
`WOLLIPOG_PORT_BLOCK_START` also selects the fallback. A malformed block is a configuration
failure: record it rather than guessing a port or clearing the block. Never print the process
environment (`env`, `printenv`, or `/proc/<pid>/environ`) to resolve ports.

Check that the resolved port is free before launching; concurrent worktree sessions run their
own e2e servers. If it is held, wait and retry or record a port collision with listener evidence
and the blocked run; never stop another session's server. Stagger subsequent runs as needed.
Retain `--strictPort` and `reuseExistingServer: false`: do not reuse an existing server or let
Vite silently choose another port. Record the configuration, resolved port, readiness URL from
that configuration's `webServer.url`, and this pass's server process/working-directory evidence
alongside the run log so later probes target the same server.

Budget about 6 hours of wall clock for the unit runs and three e2e passes: the 2026-10-27 suite collected 3,693 browser cases
and each complete pass took 97–108 minutes; the complete sweep took about 5 hours 30 minutes. Record current
collection counts and actual durations rather than treating this estimate as fixed. A window that long is also why HEAD moves under the
sweep, so the baseline-pinning rule below matters most for the e2e passes.

Launch each full-suite pass as its own command and await its completion before starting the next.
Do not chain the three passes into one background command: a per-command lifetime limit can end
the batch partway through a later pass (the 2026-10-06 batch was cut off after two hours). Use
separate run logs and completion records, and resume from those records if the session yields.
Give each pass a unique launcher and output paths. Finish writing and checking the launcher
before starting it, then keep it immutable: never edit a script while an active pass uses it,
including its post-run recording steps. Use a new launcher for a replacement pass; never reuse
or overwrite an earlier pass's launcher or evidence.

For each browser pass, retain Playwright's JSON report beside its text log. Set
`PLAYWRIGHT_JSON_OUTPUT_NAME` to that pass's unique absolute JSON path when running
`pnpm test:e2e`; the repository config enables JSON alongside the normal text reporter. Use the
structured report for collection counts, outcomes, durations, and failure sets. Separately record
the directly observed test command exit status (not a logging pipeline's status) and the before/after
HEAD checks required below. Write the completion record only after the command and recording
steps finish, noting any recording failure; preserve each receipt independently of the text log.

On recovery, inspect those artifacts before scheduling replacements. A parseable JSON file alone
does not prove a complete pass: verify that it is finalized, accounts for the full collected suite,
and has no interruption or missing execution, using its summary and per-test results together
with the terminal job evidence. A finalized report can preserve complete test results even when
post-run recording failed or the text log was lost. In that case, label any reconstructed record,
the original recording failure, and every missing receipt explicitly; never infer the observed
process exit status from test outcomes or invent missing HEAD checks. If completion or baseline
comparability cannot be established, treat the pass as incomplete and replace it under the rules
below. A killed, interrupted, or partial report never proves completion.

A killed, interrupted, or partial pass does not count toward the three comparable complete runs;
report incomplete coverage explicitly if replacements cannot be completed.

A background-work completion notification marks the end of its reported jobs, not necessarily
the whole sweep. The runner's automatic continuation asks for the parent workflow's final result;
for this job, that requires completing the remaining passes first. Read the terminal results and
continue from the completion records until all six passes finish, keeping any pass still running.
End early only for an explicit human instruction to stop or report, an actual guardrail, or a
verified execution blocker. Record the exact interruption evidence and completed coverage; do not
infer an automation wall-clock limit from the automatic continuation's request for a final result.

Pin the baseline across the whole set of runs. Record `git rev-parse HEAD` before the first run
and re-check it before and after every run, unit and e2e alike. A user or another session can
still move the primary checkout mid-sweep, regardless of the post-merge checkout policy.
Runs that straddle a checkout update are not comparable: a test set that grows or shrinks
between runs looks like nondeterministic collection when it is just a merged PR. If HEAD moved,
name the runs on each baseline in the report, discount any run whose tree changed while it was in
flight, and re-run the affected suite three times at the new HEAD before comparing failure sets.
The shared install-freshness check in `SKILL.md` applies here first of all: a stale install fails
the same files in every run and must be reported as `environment`, never as broken tests.

Before comparing failure sets, apply the shared ownership-mapping preflight and identify setup
refusals: `helper parent permits unprotected foreign renames`, `Provider-HOME lease helper
unavailable`, `release staging refuses unsafe ancestor ownership or writable permissions`, and
`HTTP 409: Provider HOME ownership blocked discovery`. Matching setup failures are an
**environment-blocked, unexercised** subset, never broken or flaky tests, even when repeated in
every run. Preserve sanitized refusal evidence and per-run outcomes (including file/test names,
counts, and whether execution stopped before session creation); do not attribute independent
failures to this blocker. List the subset separately in the report with one `environment`
Recommended Action to schedule validation in a compatible execution context, deduplicated under
the shared reporting rules. No clean or complete result may be claimed for that subset. Do not
weaken checks, assertions, or retry policies or silently skip tests to claim green.

This classification records unexercised behavior, not the refusal's root cause. These signatures
also cover writable modes and other setup defects. Retain the CI-history check and environment
and umask reruns below to diagnose the cause, including test-isolation findings or a production
regression that blocks setup. Attribute ownership mapping only with correlated probe and refusal
evidence; otherwise leave that cause unproven. A diagnosed setup defect does not establish that
the blocked behavior was exercised.

For the remaining exercised tests:

- Failing in all three runs: a **broken test**, not a flaky one. It is a real regression or a test
  that no longer matches intended behavior.
- Failing in some runs and not others: **flaky**. Capture the failure output from each run.
- Passing in all three: nothing to report.

For anything that fails, classify the mechanism from the failure output — a time or timeout
dependency, a filesystem or port race, a shared-state or ordering dependency between tests, or a
genuine bug that surfaces nondeterministically. Name the mechanism; do not guess a fix.

Check history with `git log -1 --format='%h %ad' -- <test-file>`, and read CI history across all
events: list every failed run of both CI and Main Rolling Validation since the previous sweep
(`gh run list --workflow ci.yml --status failure --created '>=<previous sweep date>' --limit 500`
and `gh run list --workflow main-rolling-validation.yml --status failure --created '>=<previous sweep date>' --limit 500`).
After the rolling cutover, current main regressions belong to the rolling caller, while CI retains
PR/merge-group and historical or restored main-push runs. Pull the log of every failed job other
than the aggregator. A fixed run count does not cover a
week: on 2026-09-29 the last 200 runs reached back only 36 hours and held 15 of the week's 41
failed runs, missing the ejection that carried the #1819 evidence. In this repository flakes rarely show up as a red push. They surface as merge-queue
ejections and as browser jobs that failed once and passed on retry, which still fail the run
because `playwright.config.ts` sets `failOnFlakyTests` under CI. A 20-run window missed the
2026-09-22 phone-viewport flake and four merge-queue ejections entirely.
Merge groups still run the full suite today. The fast merge-group gate (`CI_MERGE_GROUP_GATE`) is
disabled; if it is ever activated, ordinary groups run a reduced suite and a flake in skipped work
surfaces only in Main Rolling Validation (see `docs/fast-gate-activation-proposal.md`).

## Gate

- Never propose deleting or skipping a flaky test to make the suite green. A flaky test is often
  reporting a real race in the code it covers.
- Distinguish "flaky test" from "flaky code". If the nondeterminism is in the implementation, the
  finding is a bug in the implementation.
- Report a resource-contention failure as environmental only when you can show it — for example a
  port already bound by another process on this machine.
- If a browser pass suddenly produces a cascade of fast connection/navigation failures, check
  whether that pass's own configured web server is still listening on its recorded effective
  port and responding at its recorded readiness URL. Correlate that port's listener and process
  identity/working directory with the pass's launch evidence and logs; if ownership or visibility
  cannot be established, record the uncertainty rather than attributing server loss. In the
  2026-10-06 sweep, hundreds of roughly 300ms failures followed the disappearance of its Vite
  server; its port was 4174 for that run, not a universal diagnostic target. Establish server loss
  only from the configured port's listener/process/readiness evidence; fast failures or connection
  refusal on an unrelated fallback port do not prove it. Record the failure, discount the incomplete
  pass when comparing test failure sets, and replace it on the same verified baseline. Preserve the logs and any
  genuine failures before server loss. Stop only processes verified to belong to this pass,
  never another session's server. Do not declare a server-exit cause without evidence.
- A hung or failing run observed in the process table may belong to another session's sandbox or
  to an agent-modified copy of a test file — this machine runs concurrent agent worktrees
  constantly. Before reporting one, verify the file is byte-identical to `main` and check the
  launching process's working directory and sandbox policy; one run nearly reported an
  environmental hang as a repository flake.
- A test that fails in every local run but passes in CI may be reading this session's environment
  rather than reporting a broken test. Before classifying it, rerun it in isolation twice: once
  under `env -u CLAUDE_CONFIG_DIR -u CODEX_HOME <command>`, and once under `umask 022`. Only a
  failure that survives both reruns may be reported as a broken test. A failure that disappears is
  a test-isolation finding: name the variable or umask, and record which rerun cleared it. Never
  print the process environment to find this out (the shared skill's rule 7 already forbids `env`
  and `printenv`); test for a variable's presence with `[ -n "${NAME+x}" ]`, or remove it with
  `env -u NAME <command>`. CI sets neither variable and uses umask 022. This is the third
  inherited-provider-environment false positive, after #3548 and #3739: in the 2026-11-03 sweep,
  `apps/runner/src/session-manager-provider-home.test.ts` failed 3/3 because it inherited
  `CLAUDE_CONFIG_DIR` from the agent session (#4179), and
  `apps/runner/src/provider-login-retention-packaged.test.ts` failed 3/3 under this machine's umask
  002 and passed under 022 (#4180). Those two reruns are what diagnosed both.
- A reproduced failure is exempt from the shared recent-work exclusion. That rule guards against
  inferring abandonment from code age; a live nondeterministic failure on the default branch is
  direct evidence, not an inference, and suppressing it for a week because its lines are young
  defeats this job's purpose. (The first run faced exactly this and overrode the rule with the
  same reasoning; this codifies it.) State each finding's line age so the reader can weigh it,
  and still skip findings whose lines are under an OPEN pull request — those belong to the PR.

## Report

For each failing or flaky test: the file and test name, the failure rate across the three runs, the
sanitized failure output, the mechanism, and how long it has been failing. State the total suite
result for each run so the baseline is visible.
