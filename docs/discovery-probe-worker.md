# Discovery Probe Worker

The runner finds agent installations by running short commands such as `codex --version`. One worker
thread runs them, so a busy main event loop cannot turn a probe that finished in time into a timeout.

Node runs expired timers before it reads pending process output. When the main thread stalled past a
probe's deadline, its timeout callback therefore won against an answer that was already waiting, and
the installation was reported as broken. In the worker, spawning, reading output, deadlines and
process-tree cleanup no longer depend on the main thread. A stall can only delay the result.

## What Runs There

- `run()` in `apps/runner/src/discovery/resolve.ts` with `trackDescendants` (provider commands) or
  `isolated` (login-shell, `where.exe` and WSL lookups).
- The Pi RPC probe, the Codex and Claude model queries, and the configured ACP `initialize` probe.

Other commands stay on the main thread, including container runtime checks and the sign-in status
check of a configured provider account. Their deadlines use `startProcessDeadline()`
(`apps/runner/src/process-deadline.ts`), which reads an exit that is already pending before it ends
the command. A stall therefore cannot turn a finished command into a timeout there either, but it can
delay ending one that hangs. A command that ignores its termination is killed two seconds later, and
its caller is answered.

**Limit.** If the thread that watches a command is stalled across its deadline, an exit that really
happened after the deadline can be accepted as in time. Node gives no exit time, so once the stall
ends such an exit looks the same as one that came in time. Rejecting both would bring the false
timeout back. This holds for the main thread and for the worker, which only its own synchronous
launches and cleanup steps can stall. A command that is still running at its deadline is timed out and
ended, and its tree is cleaned up. After a stall that happens as soon as the stall ends.

A deadline starts when the launch has returned. If the system holds up the launch itself, that time does
not count, and the command then gets its full time. It was the same on the main thread.

Once the runner is stopping, container checks start no further client except to remove a container.

`probe-worker-client.ts` holds the main-thread side, and `probe-worker.ts` is the fixed worker entry.
A packaged runner embeds it as `wollipog/discovery-probe-worker-v1`.

## Outcomes

A probe ends with a typed `ProbeReport` (`probe-exec.ts`). `run()` returns it as `probe`.

| Outcome | Meaning |
| --- | --- |
| `completed` | The process exited by itself in time, subject to the limit above. `exitCode` says how. |
| `timed_out` | It was still running at its deadline. It is terminated. |
| `spawn_failed` | The command never started. |
| `output_limit` | It was terminated for exceeding its output bound. |
| `protocol_failed` | An interactive probe answered wrongly, or exited before answering. |
| `cancelled` | The runner stopped discovery first, whatever the process then answered or returned. |
| `worker_failed` | The worker died or was given up, or no worker could take the probe. No process result was observed. |

Only `completed` with an exit code is an answer, whatever the code. Any other outcome, and a process that
a signal ended, says nothing about the command. A lookup without an answer uses what the same lookup
answered last, because discovery inspects and probes every path and distribution again anyway. If there
is no earlier answer and nothing is found, discovery reports that the harness could not be checked. It
does not report it as missing. A lookup whose own command does not exist, such as `wsl.exe` on a computer
without WSL, has answered.

`executionMs` covers the process only. `deliveryDelayMs` is how long the finished result waited for
the main thread, and never affects the outcome.

The runner logs a `discovery_probe` event for every outcome other than an ordinary success, and for
any delivery delay of at least one second. It names the harness from a fixed list, or `other`. It
never contains a path, argument, environment value or output.

## Checks Without an Answer

A discovery pass puts each Codex installation in one of these states:

| State | When | Shown As |
| --- | --- | --- |
| Verified | The version and App Server checks answered, and both fit. | Ready |
| Kept | A check got no answer, but the same installation was verified before. | Checking Again. It stays usable. |
| Unchecked | A check got no answer, and there is nothing to keep. | Unavailable, with what to do |
| Unknown | Codex answered with a version that Wollipog cannot read. | Unavailable, with what to do |
| Incompatible | An answer proves it: an old version, no App Server, or another contract. | Update Required |
| Missing | The lookups answered and found nothing. | Not Installed |

An answer that proves an installation incompatible counts even if another check got none.

**Retries.** After a pass in which a Claude Code or Codex check got no answer, `DiscoveryCoordinator` runs
another one after 2, 5 and 15 seconds. After that the ordinary pass every five minutes goes on, each with
a new series. A retry waits while a harness update runs, and stopping the runner cancels it.

**Kept results.** `CodexVerifications` (`codex-verifications.ts`) holds what a pass verified or kept, for three
passes in a row without an answer. It is in memory only. `withCodexVerifications` runs the passes and is the only
place that hands results on: after the whole pass has returned its final rows, and only for installations that every
row shows as supported and not signed out. Any of these therefore ends a kept result:

- the executable or what launches it changed. In WSL, where the launch identity holds only paths, the
  file's metadata, the user's ID and a digest of `HOME` and `CODEX_HOME` are compared too, and nothing is
  kept unless the inspection printed exactly that
- `HOME` or `CODEX_HOME` changed, or provider-HOME admission refused the check
- a check answered with another version or without a readable one, or proved Codex incompatible
- Codex is signed out. A sign-in check without an answer is reported as unknown, not as signed in
- the installation was not found, or the pass failed at any step. A check that outlives a failed pass
  changes nothing

A kept result grants nothing. Provider-HOME admission, authentication and the launch checks run as always,
and it does not count as proof for recovering an interrupted npm update. Its models come from a live
query, or are the last list that one returned for the same installation, version and HOME. Without either it
lists none, and never the built-in catalog or Codex's own cache file. In WSL the remembered list is not
separated by user: after the distribution's default user changes, it can be the previous user's until the
next rediscovery, for a kept Codex as for any other.

Because a failed pass hands nothing on, it also drops results that were still valid. If the next check then gets
no answer, Codex is unchecked until one does. Losing them is the safe direction.

## Refused Provider HOMEs

A discovery pass takes the provider-HOME lease of every HOME it inspects. If that is refused, the agent stays
listed as unavailable with the refusal's fixed text, and Restart and a new session answer 409 with it.

| Refusal | What Happens Next |
| --- | --- |
| `busy`, `holder_alive`, `boundary_survivor`, `process_survivor` | Other work holds the HOME, so the refusal ends with that work. `DiscoveryCoordinator` asks for the same admission again, and the text says that the agent returns by itself. |
| Every other code | It needs a person, a grant, a machine restart or another account. Only the ordinary pass asks again, and the text promises nothing. |

**Checks.** The first check comes 15 seconds after the pass. It repeats only the admission, through the same lease
registry, and releases it at once. No provider command runs. A granted check changes what the same admission in a
pass would change: it can succeed an abandoned lease, and it then publishes the release. Checks run one after
another, so at most one waits in the lease worker, and within one runner a check and a launch share the HOME
instead of refusing each other.

**Passes.** The same refusal means another wait. Any other answer starts one ordinary pass, and only that pass can
make the agent available, because it is admitted, or refused, anew. If it ends with a HOME still in use, the wait
grows from 15 to 30 and then 60 seconds. It starts at 15 again for a HOME that was not in use before, counted since
a pass last ended with none in use. A HOME that comes and goes therefore costs at most one pass a minute, and an
agent returns at the latest about a minute after its HOME is free, plus the pass itself.

Checks wait while a harness update runs, and end when the runner stops. An answer that arrives after a newer pass
has begun is ignored. A pass that fails publishes nothing, so the refusals before it still count. A pass that a check
starts does not renew the retries above.

**Log.** `provider_home_refusal` reports when a refusal `started`, `changed` its code or `ended`. A check that
changes nothing logs nothing; the next line counts them as `refusedChecks`, with `longestCheckMs`.

## Ownership and Cleanup

- **Containment.** The main thread gives each worker its own group inside the provider cgroup, and its
  runner marker. The worker never selects containment itself, because provider-HOME leases record the
  main thread's provider cgroup. If it cannot adopt the group, it refuses to launch.
- **Provider HOME.** The worker returns the process-tree proof. Any answer other than a proof keeps the
  lease.
- **Shutdown.** `shutdownDiscoveryProbes()` cancels the worker's probes and joins their cleanup to the
  daemon's bounded pending-kill drain. The two threads share a launch gate. Once shutdown
  has closed it, a queued probe never launches. It waits, for at most a second, only for a launch that
  has already begun. If that launch is stuck, shutdown terminates the worker, so it cannot continue,
  and treats it as one that died. A worker that was given up before gets a second to say that it goes on
  and cleans up. If it does not, the same happens to it.
- **Lookups.** A lookup leads no process group, so it is ended only through its own process handle, and
  never once it has exited, when its ID can belong to another process.
- **Windows and WSL.** `run()` ends only the root process at a deadline, as before. For a command in
  WSL that is the `wsl.exe` relay.

## When a Worker Fails

**The worker that launched a process ends it, through its own handles.** The main thread
answers the callers. Of the processes it knows only the random marker in each probe's environment.

| What Happens | Probes | Processes |
| --- | --- | --- |
| **Crash.** An exception that nothing in the worker catches. | The main thread answers those that are pending `worker_failed`. | The worker takes no new work, ends everything it launched exactly as it does at shutdown, and then exits. This may take 30 seconds, plus one for the last answers. A further exception changes nothing. If ending one process fails, the others are still ended and the cleanup counts as incomplete. |
| **Stuck.** No reply within a minute after a probe's deadline, for example because the system holds up a launch. | The same. None is started a second time. | When the worker goes on, it does the same as after a crash. Until then, what it launched keeps running. |
| **Death** without running any code, for example because its memory ran out. | The same. | On Linux and macOS the main thread looks for the unfinished probes' marker and in the worker's cgroup, and ends what it finds. On Windows and in WSL it signals nothing, because it could not tell those processes from others. |

In each case the next probe gets a new worker. A worker keeps its thread until it has cleaned up. Once
four of them exist, a further probe is answered `worker_failed` at once.

When a worker runs out of heap, Node usually ends only that worker. It can also end the whole runner.

A provider command can be answered without a proof that its tree is gone. On Linux and macOS the main
thread then keeps its marker and ends whatever still carries it: at once, whenever a worker ends without
a complete cleanup, and at shutdown. It forgets the marker once nothing carries it. The proof stays false.

None of this proves that one probe's tree has ended, so each affected provider-HOME reference stays held.
If a worker's cleanup did not succeed, or it died without one, the runner logs
`discovery_probe_cleanup_unproven` with the number of unfinished probes, and also reports its own shutdown
as incomplete. That keeps every provider-HOME lease held.

A stray promise rejection does not end the worker. Like an exception, it is logged only by its type.

**Limits**, compared with discovery on the main thread, before there was a worker:

| Limit | Before |
| --- | --- |
| On Windows and in WSL, the processes of a worker that died without running any code run on. On Windows they end with the runner, through its Windows Job, and so does a `wsl.exe` relay. A process inside the distribution can outlive that. | Different. The same failure ended the runner, and with it the same processes. |
| While a launch is stuck, the other probes in that worker wait, for at most a minute past their own deadline, and its other processes run on until the launch returns or the runner stops. | Different. The whole runner waited, without a bound. |
| If the runner stops while a launch is stuck, a process that the system creates only after the main thread has looked runs on. | Different. The whole runner waited for the launch. |
| Without a delegated cgroup, a helper that hides its marker and leaves its parent before the worker has looked, which it does once a second, is out of reach. After a worker's death, every helper that hides its marker is. | The first part is the same. |
| On Windows and in WSL, a command's descendants are not ended at its deadline. | The same. |
| A WSL group is signalled by its number, and more than once if two cleanups overlap. If the number belongs to another group by then, that one is signalled. This holds for ordinary WSL sessions too. | The same. |
| If the `wsl.exe` relay of an interactive probe exits by itself, its group is not ended. | The same. |
| A WSL group that could not be signalled is reported as ended. This holds for ordinary WSL sessions too. | The same. |
| If the first lookup for WSL distributions is lost, none are shown until a retry finds them. | Different. |
| If inspecting an installation in WSL gets no answer, that installation is missing from the pass, and nothing is kept for it. A retry follows. | The same, without the retry. |
| A discovery pass that itself fails schedules no retry. The next one is the ordinary pass. | The same. |

The tests are in `probe-worker-recovery.test.ts`, `probe-worker.test.ts`, `probe-worker.wsl.test.ts` and
`linux-cgroup.test.ts`.

## Verification

`apps/runner/scripts/verify-discovery-probe-worker-binary.mjs` starts a packaged runner with fake
provider commands and blocks its main thread past a version probe's deadline. Pull-request CI
runs it against natively built packaged runners on all six release targets:

| Target | Workflow / Runner Image |
| --- | --- |
| Linux x64 | Required CI / `ubuntu-24.04` (also Platform Isolation) |
| Linux ARM64 | Linux Release Compatibility / `ubuntu-24.04-arm` (reuses its package build) |
| Windows x64 | Platform Isolation / `windows-latest` |
| Windows ARM64 | Platform Isolation / `windows-11-arm` |
| macOS Apple Silicon | Platform Isolation / `macos-latest` |
| macOS Intel | Intel macOS SEA / `macos-15-intel` (reuses its sidecar build) |

The Platform Isolation, Linux Release Compatibility and Intel macOS SEA lanes are advisory, run
for runner changes, and have bounded job and packaged-check timeouts. They do not run in the merge queue. Platform Isolation
also runs `probe-worker.wsl.test.ts` in a real WSL distribution.
