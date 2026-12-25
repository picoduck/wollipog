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

`worker_failed` says nothing about the command, not even that it was slow. If a lookup ends this way and
finds nothing, discovery reports that the harness could not be checked and that a retry is possible. It
does not report it as missing.

`executionMs` covers the process only. `deliveryDelayMs` is how long the finished result waited for
the main thread, and never affects the outcome.

The runner logs a `discovery_probe` event for every outcome other than an ordinary success, and for
any delivery delay of at least one second. It names the harness from a fixed list, or `other`. It
never contains a path, argument, environment value or output.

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

If the lookup for WSL distributions is lost this way, discovery uses those that were found last. Each one
is still probed, so one that is gone is not reported as working. A lookup that finds none clears them.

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
| If the first lookup for WSL distributions is lost, none are shown until the next discovery. | Different. |

The tests are in `probe-worker-recovery.test.ts`, `probe-worker.test.ts`, `probe-worker.wsl.test.ts` and
`linux-cgroup.test.ts`.

## Verification

`apps/runner/scripts/verify-discovery-probe-worker-binary.mjs` starts a packaged runner with fake
provider commands and blocks its main thread past a version probe's deadline. The required CI job
runs it on Linux; Platform Isolation also runs it on macOS and Windows, and runs
`probe-worker.wsl.test.ts` in a real WSL distribution.
