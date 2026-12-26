# SQLite waits during retained-child reconciliation

Refs #5444. Baseline: `fee99647c6c1e88010ca53bd1aaced3bb9c028dc`.

## Recorded occurrence versus demonstrated cause

Job 158596445614 failed the 2100-child real-server fixture with HTTP unanswered after
2001 ms and pong answered in 0 ms. The server listened at 1798030375139, acknowledged the
credential at 1798030375205, and entered the stalled SQLite call at 1798030381960.
That is 6.8 seconds after listening, inside the fixture's deliberately injected 16-second
delay **before** inventory hydration. There is no inventory-start or first-batch marker.
The last eight worker samples held stage 3, the same call-entry timestamp, and identical
main-thread runtime/runqueue counters while tick age grew from 125 to 1877 ms.

This excludes an inventory transaction in that interval. It does not identify the historical
SQLite operation or syscall. In particular, credential ACK is the last lifecycle marker,
not evidence that credential persistence was still running. Existing credentials and approvals
retain their durability.

A local trace of SQLite entry points during seconds 5–13 of the fixture found heartbeat writes,
periodic reads, and maintenance statements matching no rows. There were no slow calls in that
trace. Both traced baseline repetitions passed (HTTP/pong maxima 459/458 and 458/457 ms).
The earlier fixes addressed full scans (#3749), grouped FULL runtime commits (#3758), heartbeat
per-commit flushes (#3885), and scheduling before first inventory writes (#4600). The diagnostic
coverage fixes (#5350, #5413, #5415) made this later observation possible. None establishes the
identity of this historical call.

## Controlled flush experiment

On Linux, `strace -f -tt -e trace=write,fsync,fdatasync,pwrite64,fcntl` around a file-backed
`ControlPlaneDb.open()` demonstrated the following sequence:

1. Create a runner, then checkpoint/reset its WAL from another `DatabaseSync` connection.
2. Call `ControlPlaneDb.touch()` for that runner.
3. Inside the NORMAL heartbeat transaction, SQLite writes a new 32-byte WAL header, calls
   `fsync` on the WAL, then writes its frames and returns. The heartbeat does not need a
   FULL per-commit flush to encounter a synchronous storage wait.

The real-server experiment preloaded a wrapper around `touch`. Once, after six seconds, it
checkpointed/reset the WAL using another connection, armed a native `fsync` interposer only
for the duration of the original `touch`, and called the original method. The interposer
delayed the main thread's actual `fsync` by 2200 ms using `nanosleep`; startup and worker-thread
syncs were unaffected. The original 2100-child fixture failed:

```text
HTTP probe starved during inventory (HTTP unanswered after 2001ms, pong answered in 0ms)
```

Eight samples held `stage=3`, `sqliteOperation=1` (exec), `stageStartedAt=1798115521690`,
`mainRuntimeNs=852314547`, and `mainRunqueueWaitNs=2410512`. Tick ages were
261, 511, 762, 1012, 1262, 1513, 1763, and 2014 ms. This reproduces the recorded shape
at the actual heartbeat COMMIT/native sync boundary. It proves a reachable cause, not the
identity of the historical syscall. Other slow native I/O remains possible.

For the comparison arm, the interposer checked `fstatfs(fd)` and delayed only disk-backed
syncs. With this patch's tmpfs database, the same checkpoint/reset and original heartbeat
completed, and the real-server fixture passed: maximum HTTP/pong 78/78 ms. No SQLite mode,
deadline, server process, fixture population, or reconciliation delay changed.

To repeat the native experiment, build an `LD_PRELOAD` library overriding `fsync(int fd)`.
Delegate with `dlsym(RTLD_NEXT, "fsync")`; gate the delay on `gettid()==getpid()` and an
explicit marker file. Use `nanosleep({2, 200000000})` while armed. A test-only module preload
wrapping `ControlPlaneDb.prototype.touch` can create/remove the marker in `try/finally` around
the original call after `PRAGMA wal_checkpoint(TRUNCATE)` on a separate connection. Never
run this against a live control plane. The Linux tmpfs comparison uses `fstatfs(fd).f_type ==
0x01021994` to delegate immediately. Run only:

```sh
node --import tsx --test --test-name-pattern='^2100 retained children' \
  apps/control-plane/src/runner-channel.integration.test.ts
```

## Lock comparison

A separate worker held `BEGIN IMMEDIATE` for 2200 ms on the same file-backed database.
Calling `touch` under `withRunnerPersistenceRetry` returned base SQLITE_BUSY after about
1005 ms: four native busy waits of roughly 250 ms. The sampler's SQLite entry timestamp
changed between attempts. This differs from one unchanged entry for 1.75 seconds. The WAL
worker uses PASSIVE checkpoints, which do not take the writer lock. These observations
disfavor ordinary SQLite writer-lock contention as the recorded cause; they do not exclude
kernel/filesystem stalls while acquiring locks or performing I/O.

## Durability and the test boundary

SQLite documents that NORMAL still syncs the WAL header before reuse, although it omits the
usual commit sync ([synchronous pragma](https://sqlite.org/pragma.html#pragma_synchronous)).
This is database integrity ordering, not just durability of a heartbeat's `last_seen`.
Changing to OFF would weaken guarantees for every record in that database. Moving arbitrary
control-plane writes onto another connection/thread would require a separate transactional and
acknowledgement design. This change makes neither alteration.

The three `retainedBulk` variants now put only their database and associated files on Linux
tmpfs, verified by filesystem type, so the CI responsiveness assertion measures scheduling and
reconciliation rather than a host disk's sync latency. The server still opens the database
normally, uses its real WAL worker, and keeps its FULL/NORMAL boundaries. The test retains
two-second HTTP, pong and credential-handshake budgets, real sockets, all children, replay
receipts, flow control and convergence assertions. Disk-backed durability/lock tests remain
disk-backed. Linux hosts must provide writable tmpfs at `/dev/shm` with at least 128 MiB free;
small containers receive an explicit instruction to increase `--shm-size`, before seeding.
The availability check is not a reservation against concurrent consumers. Cleanup is registered
before setup, closes a partially seeded database, and stops the server before deleting its files.
Absent or misconfigured tmpfs fails visibly. Other operating systems retain normal temporary storage and may still
experience storage-dependent latency. tmpfs does not guarantee progress under arbitrary CPU
starvation or memory pressure.

## Probe interpretation

Only the test preload changes. `sqliteOperation` is a numeric allowlist: 0 outside SQLite,
1 exec, 2 prepare, 3 run, 4 get, 5 all, 6 iterate. Nested calls restore their enclosing stage,
timestamp and operation. No SQL text or bound values enter samples. A blocked-server regression
executes real SQLite calls invoking a deliberately sleeping SQL function; it verifies get/exec
classification, restored idle state, and worker samples while the main thread sleeps.

The bulk fixtures previously sent plain `/healthz` and empty pings. The probe recognizes a
`reconciliationProbe` query number and four-byte ping payload, so their HTTP/ping IDs always
stayed zero. The fixtures now send both and assert actual server receipt/dispatch evidence.

## Focused validation

No full unit or browser suite was run locally.

| Fixture | Normal HTTP/Pong Max (ms) | Loaded HTTP/Pong Max (ms) |
| --- | --- | --- |
| 2100 children | 78 / 77 | 160 / 160 |
| 2444 children, small frames | 82 / 82 | 167 / 167 |
| 4000 durable + 64 invocation receipts | 83 / 75 | 165 / 165 |

Each arm ran all three cases once, without retries. The loaded arm pinned the test, its server,
and two finite CPU burners to CPUs 0–1. All receive-pressure and first-ACK assertions passed.
The normal arm ran concurrently with that load experiment. Commands:

```sh
node --import tsx --test --test-name-pattern='^(2100|2444|4000)' \
  apps/control-plane/src/runner-channel.integration.test.ts
# Loaded arm: the same command under taskset -c 0,1, with two Node CPU burners on 0,1.
node --import tsx --test \
  --test-name-pattern='diagnostics|evidence survives|evidence fails|server samples|responsiveness fixtures|runner-replayable event ingest|archived-history prune removals|runner heartbeat' \
  apps/control-plane/src/runner-channel.integration.test.ts apps/control-plane/src/db.test.ts
node --import tsx --test apps/control-plane/src/runner-persistence.test.ts \
  apps/control-plane/src/wal-checkpointer.test.ts
pnpm --dir apps/control-plane typecheck
```

The final diagnostics/durability selection passed 14 tests; persistence/WAL tests passed 32.
Production and test typechecks passed. Earlier narrower diagnostic selections passed 4 and 7
tests. Both traced baseline runs passed. The standalone syscall experiment initially failed
because its synthetic INSERT used a nonexistent `name` column; the corrected `hostname`/`os`
fixture passed and produced the syscall sequence above.

Expected failures: the injected 2200 ms sync failed the original fixture's HTTP budget;
reverting database isolation to an ext4 directory while retaining the disk-only injector also
failed at HTTP 2001 ms/pong 0 ms. Removing the operation arguments from the sampler made the
blocked-server regression fail (twice); restoring them passed. An initial disk-only reversal
unexpectedly passed because this session's `/tmp` was already tmpfs, so the reversal was repeated
with an explicitly ext4 database directory. These are controlled reversals, not flaky retries.

### Review hardening

Review round 1 upvoted the change with two low, nonblocking findings, both accepted: a small
container's tmpfs could fill without an explicit capacity check, and failures during setup could
leak the database directory. The revised fixture checks available space and registers its sole
resource cleanup before validation/seeding. No disk fallback or test skip is introduced.

The review-requested blocked-server diagnostic passed ten consecutive repetitions. Fault injection
reported only 64 MiB available: the real fixture failed with the capacity message and removed its
temporary directory. Throwing from the first `createSession` made the original reviewed fixture
leave both directories behind; the revised fixture closed the partial database and removed both.
The verification script removed the original fixture's deliberately leaked directories afterward.
These expected failures ran in standalone test processes, without mounting or resizing filesystems.
Production/test typechecks passed again.

All three revised bulk fixtures passed again while sampled every 10 ms for allocated tmpfs
storage (database, WAL, shared memory and artifacts). The observed peak was 47,620,096 bytes
(45.4 MiB), so the 128 MiB free-space floor provides about 2.8 times that observed peak.
This is measured headroom, not a worst-case storage bound. Revised HTTP/pong maxima were
99/98 ms (2100), 76/76 ms (small frames), and 75/72 ms (receipts). The 14 focused diagnostic
and durability guards passed again. No production setting or latency budget changed.
