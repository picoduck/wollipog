# Node Shard Balance, 2026-12-25

Refs #5491. Four shards retain the 18-minute Unit Tests step budget. The required
`Typecheck, Test & Sidecar Bundle` context, fail-closed aggregation, worker count,
test discovery, assertions and fast/remaining membership are unchanged.

## Diagnosis

The November profile described sixty slow files. The current inventory contains
1,569 files, versus about 1,400 at the previous capacity change. Positional snake
dealing equalized file counts rather than measured work. The current plan places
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

The replay distinguishes imbalance from capacity. Refreshing weights while keeping
the positional snake deal still leaves a dominant first shard. Least-loaded
allocation removes that avoidable imbalance without adding capacity. The planner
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

This change adds zero runner jobs, zero install steps and zero tests. Expected
aggregate test work is unchanged; there is no fixed increase in hosted runner
minutes. The four Unit Tests steps remain bounded by 72 combined runner minutes
per full run, excluding their existing setup steps. Actual runner minutes can vary
with scheduling and host contention and must be measured on natural CI runs.

Adding a fifth shard would add another checkout, dependency/video setup and cache
work to every full run. Splitting `sessions.test.ts` would distribute that file's
work but would not address other newly slow files. Reducing test workloads would
require separate equivalence evidence. Rebalancing is the smallest change that
addresses the observed clustering while retaining every test and assertion.

## Hosted Verification

PR and merge-group measurements are recorded in the delivery report after the
natural runs finish. A replay alone does not establish headroom. Both must keep
the full four-shard contract and the existing required aggregate.
