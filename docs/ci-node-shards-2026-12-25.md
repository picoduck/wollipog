# Node Shard Balance, 2026-12-25

Refs #5491. Five shards retain the 18-minute Unit Tests step budget. The required
`Typecheck, Test & Sidecar Bundle` context, fail-closed aggregation, per-job worker count,
test discovery, assertions and fast/remaining membership are unchanged.

## Diagnosis

The November profile described sixty slow files. The current inventory contains
1,569 files, versus about 1,400 at the previous capacity change. Positional snake
dealing equalized file counts rather than measured work. The old plan placed
`sessions.test.ts`, `archived-history-retention.size.test.ts` and
`session-tool-call-counter.test.ts` together on shard 1. In rolling run
[51751365741](https://github.com/picoduck/wollipog/actions/runs/51751365741),
their accumulated top-level durations were 715s, 103s and 79s. The first file alone
grew from 465s in November. `campaign-issue-authority.test.ts` (275s) and
`db.test.ts` (240s) were also on shard 1. Its interrupted projection reported
6,979 tests, zero assertion failures and 391 file identities; it is partial evidence,
not a complete successful suite.

| Shard | Rolling Unit Tests Step | Result |
| --- | --- | --- |
| 1 | 18m07s | Step timeout |
| 2 | 10m23s | Success |
| 3 | 13m17s | Success |
| 4 | 12m31s | Success |

The [scheduling profile](ci-node-profile-shards-2026-12-25.json) records public run,
job and tested-commit identities. It uses the median of each reported file cost
from four complete December 21 suites, overriding available costs with the latest
December 25 shard-1 projection. Logs were checked for shard command, matching
tested SHA within each set and a single Node summary. These are the twenty slowest
reported files per shard, not a full timing inventory. Absence from a projection
is not a zero-cost measurement. All 93 profiled paths remain in current discovery;
new files since those runs are still planned automatically.

The latest partial shard ran under an uneven load, so contention can inflate its
costs. The refreshed profile is a scheduling estimate, not an intrinsic per-file
benchmark; compare these costs with the balanced PR run before claiming headroom.

The four complete sets are runs
[50797540286](https://github.com/picoduck/wollipog/actions/runs/50797540286),
[50797606669](https://github.com/picoduck/wollipog/actions/runs/50797606669),
[50797713591](https://github.com/picoduck/wollipog/actions/runs/50797713591) and
[50797768396](https://github.com/picoduck/wollipog/actions/runs/50797768396).
Their file counts total 1,530 (the summary counts measured files, rather than
certifying discovery completeness). Their slowest Node command elapsed times
range from 12m19s to 16m02s. Runtime varies across hosts, as well as with suite growth.

## Allocation and Cost

Sort measured files by descending cost, then assign each to the shard with the
smallest accumulated measured load (ties choose the first shard). Independently
distribute unmeasured files round-robin so growth cannot cluster them on the shard
with the lowest measured load. Return each shard in the original plan order.
All suites and shard counts use the same deterministic allocation. Partition
tests verify the union, disjointness, order and new-file coverage.

The cause is both imbalance and capacity. Refreshing weights while keeping
the positional snake deal still leaves a dominant first shard. Least-loaded
allocation removes that avoidable imbalance; a fifth shard adds capacity. The planner
tests replay both allocations and require a measured-load spread below 20s and
a maximum load below 85% of the old plan's maximum. These loads are accumulated
top-level durations, which overlap between workers, **not
predicted step wall times**.

| Allocation | Shard 1 | Shard 2 | Shard 3 | Shard 4 |
| --- | ---: | ---: | ---: | ---: |
| November Costs, Positional Deal | 1,903s | 1,423s | 1,315s | 1,149s |
| Refreshed Costs, Positional Deal | 1,708s | 1,426s | 1,314s | 1,341s |
| Refreshed Costs, Least-Loaded Allocation | 1,451s | 1,439s | 1,449s | 1,450s |

All rows sum the same refreshed captured costs over the current 1,569-file
inventory; the first row uses November costs only to order the old plan.

With five shards, the same captured costs become 1,156/1,155/1,167/1,156/1,155s,
and file counts become 312/314/315/314/314. These remain replay estimates.

A broader natural-run comparison covered 26 complete old-plan runs (24 merge
groups plus PR runs [51786193195](https://github.com/picoduck/wollipog/actions/runs/51786193195)
and [51786517860](https://github.com/picoduck/wollipog/actions/runs/51786517860)).
The slowest shard's median/worst was 15.79/17.85 minutes. The four-shard mean's
median/worst was 13.05/14.98 minutes; slowest/mean had median 1.17 and worst 1.35.
The four-shard rebalanced trial below improved the ratio to 1.11, but applying
even that ratio to the observed slow-host mean would still give about 16.6 minutes.
One 2m29s margin is not enough evidence of durable headroom as the suite grows.

At unchanged aggregate work, five shards project a mean of 10.44 minutes at the
old median and 11.98 at the old worst. One extra hosted job adds another checkout,
dependency/video setup, cache work and teardown: measured median overhead was
0.73 runner minutes per job (worst observed 4.55), per full run. No test or
assertion is removed. The test steps' combined maximum increases from 72 to 90
runner minutes, while each step remains bounded at 18 minutes. These are capacity
and overhead estimates, not measured five-shard speedups or billing guarantees.
Actual setup, execution and queue costs must be reported from natural runs.

`sessions.test.ts` took about 714s in one file worker in the four-shard trial,
so about twelve minutes is a practical floor for the shard that receives it;
adding shards cannot divide that file's serial work. Splitting it or reducing
genuinely wasteful setup requires separate equivalence evidence and is a follow-up,
not part of this capacity change. Five-shard coverage is required by the rolling
validator, health report, release certification and restoration verifier; historical
four-shard runs remain advisory evidence and cannot certify the new envelope.

## Hosted Verification

The current complete pre-change merge-group run
[51784383528](https://github.com/picoduck/wollipog/actions/runs/51784383528)
tested `0cfd757606d823466e87447188fb09fe4b1f647d`. The first measured PR run
[51786801149](https://github.com/picoduck/wollipog/actions/runs/51786801149)
tested GitHub's merge commit `52b82d7848eb14ae88361264a08effd5fe18fcd6`
for PR head `db4595712632d7cf8b2c7be9b9beadaf7cd985e7`.
Both used the full four-shard suite and reported 1,569 file identities in total.
Each log was checked for its shard command and matching timing context. Durations
below come from the hosted **Unit Tests** step timestamps, excluding setup and queue wait.

| Shard | Before | Four-Shard Trial | Trial Step Result |
| --- | ---: | ---: | --- |
| 1 | 11m31s | 15m31s | Success |
| 2 | 11m43s | 13m44s | Success |
| 3 | 17m20s | 11m44s | Success |
| 4 | 10m42s | 14m43s | One assertion failure |

The maximum fell from 17m20s to 15m31s, leaving 2m29s below the unchanged
18-minute budget. Total unit-step occupation increased from 51m16s to 55m42s
in this pair; zero added jobs does not establish a measured runner-minute saving.
The allocation moved files between hosts, and top-level timings varied materially:
`sessions.test.ts` took 522s before and 714s after, while the delegated-media file
took 474s before and 292s after. These natural runs cannot isolate a causal change
in aggregate CPU work. The profiled session cost of 715s remains representative
of the slower observation. Some weights remain conservative: `db.test.ts` took
146s in both complete runs against its partial-run profile cost of 240s.

The trial's shard 4 failed a separate existing worktree fixture's competing-Git
race in the own-provider-lease discard test. This is in the same contention family
as #5492, but was not addressed by PR #5496's two tests. It completed the suite in
14m43s; this is useful duration evidence but
does not count as a successful required check or authorize merging. The failed
test does not change this PR's discovery or assertions.

Final PR and merge-group measurements are recorded in the delivery report after
successful required validation. A replay alone does not establish headroom. Both
must keep the full five-shard contract and the existing required aggregate.
