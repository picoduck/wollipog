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
launches and cleanup steps can stall. A command that is still running when the stall ends is timed
out and ended, and its tree is cleaned up as after any other timeout.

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
| `worker_failed` | The worker died or was given up, so no process result was observed. |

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
  and treats it as a worker failure. That includes ending what the launch may already have created.
- **Worker failure.** A crash, or no reply within a minute after a probe's deadline, ends the worker.
  The main thread then ends what it launched, as described below. The next probe gets a new worker.
  This is cleanup, not proof for one probe, so the affected lease stays held. A stray promise rejection
  is only logged, by its type, and does not end the worker.
- **Stuck launch.** While the system holds up one launch, every other probe in that worker waits too, for
  at most a minute past its own deadline. The runner itself does not wait. If the launch returns
  within that minute, a command that finished in time is `completed`. Otherwise the worker is given up:
  its probes answer `worker_failed`, none is started a second time, and the next probe gets a new worker.
  The record of the stuck launch stays, and what it created is ended once it returns. While four workers
  are stuck, further probes answer `spawn_failed`.
- **Windows and WSL.** `run()` ends only the root process at a deadline, as before. For a command in
  WSL that is the `wsl.exe` relay.

## Who Ends a Launch When the Worker Is Lost

The main thread keeps one record per launch (`probe-launches.ts`), made before the launch. Right after
the launch the worker adds the root process, with the time just before and after its creation, and on
Linux and macOS with the start stamp the system gave it. Unless a cgroup holds the tree, it also adds
every descendant it tracks there, with its stamp. A record goes away only when the worker reports the
launch as over, or when the main thread has proven it gone. An answer, a failed cleanup or an unknown
state never removes one.

Nothing is ended by its process ID alone, because the ID could by then belong to another program. A
stamp must be equal to the one that was recorded. macOS gives it in whole seconds. If the worker is lost
before it could read the stamp, only the marker or the cgroup finds the root, and it stays unproven.

On Windows, the creation time must lie within the launch, give or take 0.1 s, because the clocks behind the
two times can differ by a tick (16 ms) each. No other process can get the ID while the worker holds the
root's handle. When the root has exited, the worker reports that, and from then on the ID ends nothing. That
report is no proof about the rest of the launch, so the record stays, and a WSL group still gets its attempt.

This is what a record proves, and how long one attempt may take:

| Launch | Linux and macOS | Native Windows | WSL From Windows |
| --- | --- | --- | --- |
| Lookup (`isolated`) | The root by its start stamp, whatever carries the marker, and their descendants. 4.5 s. | The root, through a handle opened before its creation time is compared. 5 s, or 20 s for all together. | The `wsl.exe` relay, like a root on Windows. |
| Provider command (`trackDescendants`) | The same, and everything the worker tracked. With a delegated cgroup, also everything in it. 4 s more. | The same. | The same. |
| Interactive probe | The same as a provider command. | The same. The root is a launcher, and its Windows Job ends the tree with it. | The same, and once the process group in the distribution. Its file is named before the launch. 6 s. |

At a deadline, `run()` on Windows and in WSL also ends only the root or the relay, so the record does
what the deadline would have done.

A failed attempt is repeated after 5, 30 and 120 seconds and once more at shutdown, within the runner's
own drain limit. What is still not proven gone then is logged as `discovery_probe_cleanup_unproven`, with
only the number of launches, and keeps the provider-HOME lease held.

**A WSL group gets one attempt per launch.** The group is signalled by its number, as in ordinary WSL
sessions, and a later group can have the same number. So once an attempt has ended, nothing signals that
group again. The attempt is the worker's own, at the deadline, when the runner stops, or as soon as it
cleans up after a relay that exited by itself. If the worker is lost before its attempt has ended, the
main thread makes one at once, or for a stuck launch when that launch returns or the runner stops. If
the attempt fails or runs out of time, the group stays unproven and the lease stays held.

When the worker is lost decides what the record knows:

| Moment | What Happens | Covered By |
| --- | --- | --- |
| Before the launch | Nothing exists, and the closed gate and the stopped worker prevent a launch. The record is dropped. | `a … the worker is about to launch does not start once shutdown has returned`; `a record goes away only when …` |
| During the launch, which returns in time | The worker goes on, and nothing is lost. | `a command that finished in time is not a timeout …` |
| During the launch, which returns after the worker was given up | The worker is stopped only after the launch has returned, so it has reported the process, which is then ended. Everything launched before is ended without waiting. | `a launch that returns after its worker was given up is ended …` |
| During the launch, while the runner stops | Nobody waits for the launch. What it has created is ended by marker, cgroup or WSL group. It stays unproven unless a WSL group proves it. | `a stuck launch does not hold up shutdown …`; `shutdown ends what a launch that the system never finishes has created` (also after its worker was given up); WSL: `… when its own launch is stuck at shutdown`, `… when another launch is stuck at shutdown` |
| The same, but the WSL launch finishes only after that attempt | The group is not ended. It stays unproven. The relay ends with the runner. | Not reproduced. See the limits. |
| During the launch, and the worker dies there | The process may exist, but nobody saw it. The marker, the cgroup and the WSL group are still tried. Without a WSL group to prove it, the launch stays unproven. | `a record goes away only when …` |
| While it runs | The attempts described above. | `everything a lost worker launched is ended while the runner lives on` (every platform); `… that hides its marker …`; `a lookup in the system shell …`; `a helper that hid its marker and lost its parent …`; `a process is ended only if its start is the one that was recorded`; cgroup: `a helper without this runner's markers cannot outlive …`; Windows: `a process that seems to be created just after its launch still belongs to it`; WSL: `… when the worker dies`, `a WSL command's relay …` |
| After its root or relay exited by itself | The ID ends nothing any more. Everything else is as described above. | `a process is ended only if its start is the one that was recorded`; WSL: `… when only its relay has exited`, `… when its relay has exited and then the worker dies`, `a WSL launch whose relay is known to have exited still gets its one attempt` |
| During the worker's own cleanup | The same. The record stays until that cleanup has succeeded. | `a tree does not outlive a worker that died while ending it`; WSL: `… after answering but before the kill` |
| After that cleanup failed | The same, except for a WSL group, which has had its attempt. The worker's shutdown also tries again itself. | `a helper the worker could not end is tried again when …`; WSL: `… the worker could not end is not signalled when …` |
| After the answer, before cleanup ended | The same. An answer does not touch the record. | WSL: `… after answering but before the kill`; `a helper the worker could not end …` |
| The main thread's own cleanup fails | The repeated attempts, except for a WSL group, then unproven. | `a process the main thread cannot end either is …`; WSL: `… the main thread could not end is not signalled when …` |

The tests are in `probe-launches.test.ts`, `probe-worker.test.ts`, `probe-worker.wsl.test.ts` and
`linux-cgroup.test.ts`.

**Remaining limits**, compared with discovery on the main thread, before there was a worker:

| Limit | Before |
| --- | --- |
| Without a delegated cgroup, a helper that hides its marker and leaves its parent before the worker has looked, which it does once a second, is out of reach. This also holds while the worker lives. | The same. |
| On Windows and in WSL, a command's descendants are not ended, neither at its deadline nor here. | The same. |
| A WSL group is signalled by its number. If the number belongs to another group by then, that one is signalled. This holds for ordinary WSL sessions too. | The same. |
| A WSL group whose members this user may not signal can be taken for gone. This holds for ordinary WSL sessions too. | The same. |
| macOS gives start stamps in whole seconds. A process that got the same ID within the same second would be taken for the recorded one. | The same. |
| On Windows, a worker that dies before it could report that a root exited leaves its ID in the record. If another process got that ID within 0.1 s of the launch, it would be taken for the root. The launch, the exit, the worker's death and the new process must all fall into that time. | Different. The main thread held the root's handle, so the ID could not be given to another process. |
| An attempt to end a WSL group can fail, and is not repeated. The failure is reported, and the lease stays held. | It was repeated only at shutdown, and only if the relay had not closed yet. A failure was reported as done. |
| While the runner stops, a WSL launch can finish only after shutdown's own wait of a second and the whole attempt to end its group, about three seconds in all. Its group then runs on. The relay ends with the runner, which closes the group's input. This was found by reading, not reproduced. | Different. The main thread itself was stuck in the launch, so the whole runner waited for it, and shutdown ended the group afterwards. |
| A worker that dies in the middle of a launch, for example because its memory ran out, cannot report the process. On Linux and macOS it is then found only by its marker or cgroup. On native Windows it runs until the runner ends, which ends it through its Windows Job. | Different. The same failure ended the runner. |
| While a launch is stuck, other probes in that worker wait, for at most a minute past their own deadline. The record of a launch that never returns stays until the runner ends. | Different. The whole runner waited, without a bound. |

## Verification

`apps/runner/scripts/verify-discovery-probe-worker-binary.mjs` starts a packaged runner with fake
provider commands and blocks its main thread past a version probe's deadline. The required CI job
runs it on Linux; Platform Isolation also runs it on macOS and Windows, and runs
`probe-worker.wsl.test.ts` in a real WSL distribution.
