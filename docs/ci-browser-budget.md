# Browser CI Budget

The [ten-project evaluation](ci-browser-ten-shards-2026-11-05.md) uses a
**54-minute Chromium cap**, derived from both complete ten-job samples
42054331358 and 42063471740. Job 127371354382 measured maximum non-install
1147s; round upward to 1150s.
`720 + 1150 + 480 + 180 + 480 + 180 = 3190s <= 3240s`, retaining 230s residual
reserve. Production/setup/cleanup are included; runner wait and timestamp-conflict
allocation are excluded. The current fixture is
`scripts/fixtures/browser-ci-ten-shard-timings.json`. Historical five-shard models
below remain provenance, not today's deadline. Later measured workload/setup
changes require recalculation; no hosted guarantee is implied.

## Historical Five-Shard Budget: November 2, 2026

The [November 2 natural-run reconciliation](ci-browser-shards-2026-11-02.md)
extends evidence through 2026-11-02T15:00:00Z (1012 first attempts, 44 reruns).
The maximum coherent measured non-install remainder is 2453s, rounded
to 2460s. The latest successful natural group remeasures all five shards;
the 2078s #3644 group and historical October 18 evidence remain recorded.
Unexplained job/step timestamp conflicts are retained as unmeasured allocation,
not interpreted as test workload or silently corrected by subtracting an hour.
`720 + 2460 + 480 + 180 + 480 + 180 = 4500s <= 4500s`
derives **75 minutes**, retaining 180s residual reserve.
This is an envelope for coherent measured phases, not a certification of unknown
allocation or future workloads. At that revision five jobs and weights remained unchanged.

At that revision the browser job retained five shards and a finite **75-minute** budget. The
2026-10-18 remeasurement replaces the stale 1,448-second non-install envelope with
2,016 seconds. The prior 49-minute limit cannot reserve three minutes beyond the
configured attempts, measured remainder, enforcement and failure diagnostics.
[Issue #2700](https://github.com/picoduck/wollipog/issues/2700) stays open until
post-change natural-run evidence is complete.

## Phase Evidence

[The identified fixture](../scripts/fixtures/browser-ci-timings.json) retains the
36 historical jobs from 2026-10-06, including the original recovered-install
failure (run 37478932815, attempt 1, shard 4). Its first install took 372 seconds
against a 360-second deadline; its 14-second retry succeeded and 377 tests passed,
but the job exhausted 25 minutes. Only shard 4 was actually rerun in attempt 2;
carried-forward successes are not independent measurements.

The refresh adds 25 jobs: the five most recently created successful, complete,
first-attempt natural main-push or merge-group runs available at
2026-10-18T17:15:00Z. Cancelled run 39145208011 is explicitly excluded. Four newer
runs were incomplete at that cutoff: main pushes 39148645626 and 39146876130,
and merge groups 39145913020 and 39144938863. Their first attempts' last jobs
completed at 17:35:06Z, 17:18:15Z, 17:49:23Z and 17:26:38Z respectively; those
later read-only observations are recorded separately from status at the cutoff.
This sizing sample is not a consecutive post-change delivery streak. No CI was dispatched,
rerun or cancelled to collect evidence. Latest baseline:
`b697f9c60a4d1d248f7662d667b69ec1d6fc63b6` (run 39142667230).
Each recent `completeRunAttempts` entry records head, event, creation time,
workflow conclusion and a workload fingerprint: SHA-256 of
`git ls-tree -r HEAD -- apps/web/e2e playwright.config.ts playwright.production.config.ts playwright.ports.ts`
at that run's head. All five shards of each selected workload are measured.
These fingerprints identify the measured workloads; they are provenance data,
not a pre-merge requirement that a future tree match an earlier measurement.

Durations below are seconds from read-only Actions job/step metadata:

- **Queue:** job `created_at` to `started_at`, excluded from the active budget.
- **Active:** job `started_at` to `completed_at`.
- **Install / Retry:** elapsed executed Playwright install steps. Cache-hit/miss
  paths are exclusive. A timed-out first attempt can have REST conclusion
  `success` due to `continue-on-error`; outcome and timeout annotations establish
  recovery, not that conclusion alone.
- **Other Setup:** job start to suite start minus install/retry, including gaps.
- **Suite:** remote-instance browser test step.
- **Production:** production build and smoke steps, intentionally shard-1-only.
- **Cleanup:** residual active time after the above, including gaps, post steps
  and finalization; not a named cleanup-step measurement.
- **Non-Install:** other setup + suite + production + cleanup, or active minus
  elapsed install and retry. Every fixture row reconciles both ways.

| Run | Shard | Queue | Active | Install | Retry | Other Setup | Suite | Production | Cleanup |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 39142667230 | 1 | 1697 | 1381 | 14 | 0 | 20 | 1266 | 78 | 3 |
| 39142667230 | 2 | 2133 | 1214 | 14 | 0 | 21 | 1176 | 0 | 3 |
| 39142667230 | 3 | 1798 | 1588 | 12 | 0 | 19 | 1555 | 0 | 2 |
| 39142667230 | 4 | 1635 | 1916 | 12 | 0 | 24 | 1876 | 0 | 4 |
| 39142667230 | 5 | 627 | 2023 | 12 | 0 | 21 | 1987 | 0 | 3 |
| 39142428503 | 1 | 730 | 1089 | 12 | 0 | 18 | 994 | 62 | 3 |
| 39142428503 | 2 | 163 | 1652 | 12 | 0 | 25 | 1612 | 0 | 3 |
| 39142428503 | 3 | 215 | 1597 | 12 | 0 | 22 | 1560 | 0 | 3 |
| 39142428503 | 4 | 2 | 1893 | 12 | 0 | 22 | 1856 | 0 | 3 |
| 39142428503 | 5 | 441 | 2030 | 14 | 0 | 22 | 1992 | 0 | 2 |
| 39141574932 | 1 | 31 | 1454 | 19 | 0 | 22 | 1332 | 77 | 4 |
| 39141574932 | 2 | 11 | 1545 | 15 | 0 | 19 | 1508 | 0 | 3 |
| 39141574932 | 3 | 355 | 1594 | 11 | 0 | 23 | 1557 | 0 | 3 |
| 39141574932 | 4 | 421 | 1928 | 18 | 0 | 24 | 1884 | 0 | 2 |
| 39141574932 | 5 | 461 | 2013 | 11 | 0 | 23 | 1976 | 0 | 3 |
| 39138757428 | 1 | 2144 | 1744 | 13 | 0 | 20 | 1612 | 97 | 2 |
| 39138757428 | 2 | 1992 | 1741 | 10 | 0 | 22 | 1706 | 0 | 3 |
| 39138757428 | 3 | 2072 | 1346 | 17 | 0 | 23 | 1302 | 0 | 4 |
| 39138757428 | 4 | 259 | 1881 | 11 | 0 | 21 | 1847 | 0 | 2 |
| 39138757428 | 5 | 2142 | 1766 | 17 | 0 | 26 | 1719 | 0 | 4 |
| 39135469681 | 1 | 3168 | 1624 | 12 | 0 | 20 | 1498 | 92 | 2 |
| 39135469681 | 2 | 2178 | 1741 | 11 | 0 | 21 | 1707 | 0 | 2 |
| 39135469681 | 3 | 1799 | 1595 | 12 | 0 | 19 | 1562 | 0 | 2 |
| 39135469681 | 4 | 2670 | 1792 | 13 | 0 | 22 | 1755 | 0 | 2 |
| 39135469681 | 5 | 1857 | 1433 | 12 | 0 | 20 | 1398 | 0 | 3 |

Per-shard non-install maxima (1–5): **1731 / 1731 / 1585 / 1910 / 2016 seconds**.
The maximum grew 568 seconds from the old 1448-second envelope. Separate maxima
are conservative sizing inputs, not a simultaneously observed worst case. All
fresh installs used the warm-cache system-dependency path, without retries.
Production checks and cleanup remain included.

## Finite Sizing Equation

| Allowance | Seconds | Basis |
| --- | --- | --- |
| Active Install Attempts | 720 | Two configured six-minute attempts on either exclusive path. |
| Non-Install Work | 2460 | Coherent natural maximum 2453, rounded upward to ten seconds. |
| System-Package Cache and Verification | 480 | Resolve 2m, restore 2m, launch verification 1m, collect 1m, save 2m (#3649). |
| Timeout Enforcement | 180 | 15 per install attempt, cache/verification phase and diagnostic step, above the observed 12-second overrun. |
| Failure Diagnostics | 480 | Sanitization/upload: one minute each; linux baseline regeneration: four minutes; upload/summary: one minute each. All five skip on success. |
| Required Reserve | 180 | Three minutes beyond the full modeled path. |
| Total | 4500 | 75m (4500s), the smallest whole-minute cap. |

`720 + 480 + 2460 + 180 + 480 + 180 = 4500 <= 4500`. Residual modeled reserve is
**180 seconds** after installs, cache/verification, rounded remainder, enforcement and diagnostics.
At the former 59 minutes the new full model would be short by **960 seconds**.
Even without failure diagnostics, the new model needs
`720 + 480 + 2460 + 105 + 180 = 3945` seconds.

Count the cache-hit **or** cache-miss path, not both. A second failed attempt still
fails. Cold browser-download installation remains unmeasured; attempt bounds
cover it. System-package cache/verification phases now have separate deadlines;
the browser-download cache's post-job save still consumes reserve. The
15-second enforcement assumption is not a hosted-runner
guarantee. Inert recovery fixtures execute the retry shell with stubs, no real
apt/dpkg commands, process signals, network or sleeps. Arithmetic near-bound
replay is not simultaneous worst-case hosted evidence. The remainder is a dated
snapshot; use natural-run phases and margins to assess workload/setup changes
and trigger remeasurement, rather than treating the snapshot as a runtime guarantee.

The Chromium job has a narrow exception to the general 60-minute workflow ceiling:
the package cache adds 480 seconds of explicit step bounds and 75 seconds of
timeout enforcement to the existing measured model. The same five
concurrent browser jobs perform unchanged normal execution work. A hang can hold
each runner 16 minutes longer than at 59 minutes. Adding shards competes for
more of the shared 20-job pool; rebalancing five needs per-file/test durations
and a fresh all-shard baseline before justifying a smaller budget. Assertions,
coverage, flaky handling, test retries, setup recovery, admission, cancellation,
permissions, rulesets and required-check semantics are preserved.

## Before and After Margin

The replay below applies both limits to identical observed jobs; these are
**not post-change measurements**. Natural integrations must supply actual after
times. The configuration change does not shorten normal execution.

| Run | Active Seconds, Shards 1–5 | Spare at 49m | Replayed Spare at 59m |
| --- | --- | --- | --- |
| [39142667230](https://github.com/picoduck/wollipog/actions/runs/39142667230) | 1381 / 1214 / 1588 / 1916 / 2023 | 1559 / 1726 / 1352 / 1024 / 917 | 2159 / 2326 / 1952 / 1624 / 1517 |
| [39142428503](https://github.com/picoduck/wollipog/actions/runs/39142428503) | 1089 / 1652 / 1597 / 1893 / 2030 | 1851 / 1288 / 1343 / 1047 / 910 | 2451 / 1888 / 1943 / 1647 / 1510 |
| [39141574932](https://github.com/picoduck/wollipog/actions/runs/39141574932) | 1454 / 1545 / 1594 / 1928 / 2013 | 1486 / 1395 / 1346 / 1012 / 927 | 2086 / 1995 / 1946 / 1612 / 1527 |
| [39138757428](https://github.com/picoduck/wollipog/actions/runs/39138757428) | 1744 / 1741 / 1346 / 1881 / 1766 | 1196 / 1199 / 1594 / 1059 / 1174 | 1796 / 1799 / 2194 / 1659 / 1774 |
| [39135469681](https://github.com/picoduck/wollipog/actions/runs/39135469681) | 1624 / 1741 / 1595 / 1792 / 1433 | 1316 / 1199 / 1345 / 1148 / 1507 | 1916 / 1799 / 1945 / 1748 / 2107 |

The separate [runner-wait report](merge-queue-wait.md), over
2026-10-16T17:15:00Z–2026-10-18T17:15:00Z, measured 129 completed merge groups
without truncation. Longest runner wait: median **41.85**, p90 **104.37**, max
**145.45 minutes**. Critical-path execution: **27.82 / 32.70 / 72.00 minutes**;
longest job execution: **31.82 / 33.72 / 71.93 minutes**. This broader window
includes failed runs. Queue wait is excluded from the active budget. No queue
improvement or satisfaction of #2674's separate target is claimed.

Repeat over a comparable post-merge window without creating traffic:

```sh
GITHUB_TOKEN=$(gh auth token) node scripts/merge-queue-wait-report.mjs --repo picoduck/wollipog \
  --since <merge-time-UTC> --until <48-hours-after-merge-UTC> --json
```

## Regression Checks and Delivery Evidence

`scripts/workflow-browser-budget.test.mjs` derives both attempt paths and diagnostic
allowances from the workflow, and the remainder from the fixture. It rejects
tested reduced budgets through 74 minutes, longer attempts or cache phases,
omitted production/cleanup, inconsistent sums, and missing or duplicated full-run
shards. These checks catch lost modeled reserve and inconsistent shard coverage;
they do not predict the duration of future workloads or require a Git checkout.
Queue-only changes cannot alter the equation. The
existing contract pins matrix/denominator agreement. Inert shell checks retain
successful recovery, apt/dpkg cleanup order, and second-install/repair failure
propagation; success and cancellation do not trigger retry.

The 2453-second coherent natural measured remainder is a dated snapshot. Natural-run margin
evidence triggers remeasurement: collect the five consecutive complete runs
below, retaining phase timings and at least 180 seconds spare on every shard.
If a shard loses that margin, remeasure all ten shards and revisit the finite
budget or distribution using those observations. A pre-merge exact tree-hash
gate would block new e2e work before its natural integration measurements exist;
authors must not edit a provenance hash to imply a measurement that never happened.

Local checks and PR/merge-group CI do not complete #2700. Observe **five consecutive
naturally occurring complete main or merge-group runs containing this change**,
all ten browser shards successful with at least 180 seconds spare:
`active <= 3060s` at the current 54-minute limit. The earlier 59-minute and
75-minute models used 3360-second and 4320-second thresholds respectively;
their observations are historical, not evidence for
the revised setup model. Read exact first-attempt metadata for each run:

```sh
gh api repos/picoduck/wollipog/actions/runs/<run-id>
gh api 'repos/picoduck/wollipog/actions/runs/<run-id>/attempts/1/jobs?per_page=100' --paginate
```

Retain event, attempt, head/workflow, all five job ids and phases, required
aggregation and margin. A complete failed/cancelled qualifying run breaks the
streak; incomplete/superseded runs cannot count. Reset if completeness is
ambiguous. Remeasure if the integrated workload changes. PR runs and pre-change
sizing samples cannot count. The issue stays open until all criteria have evidence.

The separate obsolete-merge-group monitor still stops after 35 minutes or 35
polls. A near-budget job plus queue wait can outlive it; it fails safely by
retaining CI. Its deadlines and the queue's outer response window are unchanged.

## Playwright System-Package Cache (#3649)

Chromium and WebKit each resolve the installed Playwright CLI's missing package
list, then ask apt for the exact archive names, sizes and checksums. Keys include
the browser, `ImageOS`, `ImageVersion`, Playwright version and a digest of that
archive set. Mirror URLs and output order do not change the digest. An exact
hit copies the cached archives into apt's archive directory
and uses `--no-download`; only browser binaries may still download if their
separate cache missed. The index update needed to resolve the key still contacts
the mirror. This removes archive downloads on an exact hit, not all networking.

On an exact miss (#5042), restore the newest saved entry scoped to the same browser,
image OS/version and Playwright version. Copy its archives into apt's archive
directory before the normal network-enabled install, so apt reuses unchanged
archives and downloads only missing versions. Collection and save still use the
new exact key after installation and launch verification. The isolated video
decoder uses the same approach, scoped to image OS/version. If resolution emits
no key (#4493), both helpers instead select cached local archives and install
offline; incomplete sets enter the existing network retry. Focused shell fixtures
exercise resolved prefix seeding, exact hits, no-key hits and collection. These
fixtures prove path selection, not a measured mirror-speed improvement.

Resolve, restore, collect and save are optional and bounded. An unsupported
Playwright dry-run format emits no key; cached offline installation also rejects
an unrecognized format and enters the original retry. A failed
restore uses the original install even if it emitted a hit output before failing.
An incomplete or corrupt archive hit fails its first attempt and enters the
original network-enabled retry. Cache entries are immutable: a successfully
restored bad entry remains until its key changes or an operator evicts it. Such
an entry can repeatedly fall back to network installs; no automatic repair is
claimed. Both attempts retain their six-minute deadlines
and process/lock recovery. A real browser launch must succeed before any tests
or package-cache save. Collection saves only the archives named by the key;
collection or save failures cannot turn passing tests red.

The WebKit budget is independently derived: two six-minute attempts + eight
minutes of cache/launch step bounds + 105 seconds enforcement + the dated
under-four-minute remainder from #3214 + three minutes reserve = **1725 seconds**,
rounded to **29 minutes**. The Chromium model above includes failure diagnostics
and the existing dated five-shard remainder. These increases account for explicit
new phases; they do not claim new measurements of test workload or mirror speed.

The earlier fixture's warm-cache installs are hits of the **browser binary** cache;
every one still fetched system archives. The incident evidence in #3649 records
system-package misses reaching both 372–373-second deadlines on October 23.
The first admitted PR run measured the following completed setup phases on head
`92bdd321b9216092412145796e1ef066005a15a9`, run
[40024588303](https://github.com/picoduck/wollipog/actions/runs/40024588303),
attempt 1. Durations are seconds from each step's `started_at`/`completed_at`;
zero means subsecond/rounded by the API, not zero work. Chromium shard 4 and
WebKit completed successfully. Shard 5's setup completed while its tests were
still running when these timings were collected; this is setup evidence, not a
claim that the whole run passed.

| Browser / Job | Package Cache | Resolve | Restore | Install | Retry | Launch | Collect | Save |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Chromium Shard 4 / 120657450171](https://github.com/picoduck/wollipog/actions/runs/40024588303/job/120657450171) | Miss | 10 | 0 | 8 | Skipped | 1 | 0 | 1 |
| [Chromium Shard 5 / 120657450229](https://github.com/picoduck/wollipog/actions/runs/40024588303/job/120657450229) | Reported Exact Hit | 7 | 1 | 6 | Skipped | 0 | Skipped | Skipped |
| [WebKit / 120657450255](https://github.com/picoduck/wollipog/actions/runs/40024588303/job/120657450255) | Miss | 10 | 0 | 23 | Skipped | 1 | 0 | 2 |

The miss logs report `SYSTEM_CACHE_HIT: false`, 25.9 MB fetched for Chromium and
117 MB for WebKit, followed by verified launch and saved exact-key entries.
Shard 5's completed restore/install/launch and skipped collection/save establish
the reported exact-hit branch through the pinned workflow conditions. Completed
job logs and the one authorized same-head cache-hit confirmation still need to
establish the actual zero-archive-fetch path for both browsers. A merge group
cannot restore PR-scoped entries: its first run remains cold until main seeds
the cache. Record that distinction in the delivery evidence; do not count copied
successful jobs from a rerun as fresh measurements. Use the existing
`merge-queue-wait-report.mjs --all-events --since <UTC> --until <UTC> --json`
profile and compare with `ci-baseline-2026-10-22.json`; a single PR rerun proves
the cache path only, not a latency or reliability improvement over that baseline.
