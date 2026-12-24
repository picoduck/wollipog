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
| `timed_out` | It was still running at its deadline and was terminated. |
| `spawn_failed` | The command never started. |
| `output_limit` | It was terminated for exceeding its output bound. |
| `protocol_failed` | An interactive probe answered wrongly, or exited before answering. |
| `cancelled` | The runner stopped discovery first, whatever the process then answered or returned. |
| `worker_failed` | The worker died, so no process result was observed. |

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
  and treats it as a worker failure.
- **Worker failure.** A crash, or no reply within a minute after a probe's deadline, ends the worker.
  Once it has stopped, the main thread ends what it launched: by marker on Linux and macOS, then
  everything left in the worker's cgroup. An interactive WSL probe has neither, so the main thread
  names the file that records its process group before the launch, and ends that group itself unless
  the worker has reported it gone. If the worker tried and failed, the main thread keeps the group.
  The next probe gets a new worker. This is cleanup, not proof for one probe, so the affected lease
  stays held. Without a delegated cgroup, a helper that dropped its markers and lost its parent is out
  of reach.
- **Worker failure on Windows.** The worker reports each process it launches, with the time just before
  and after, and reports when it has exited. The main thread ends the ones that are left
  (`windows-launched-process.ts`). A process ID alone could by then belong to another program, so it
  first opens a handle, which keeps the ID from being reused, then compares the creation time, and
  ends the process through that handle. This ends what a deadline ends: a command's root process, which
  in WSL is the `wsl.exe` relay, or an interactive probe's launcher and with it the Windows Job that
  holds the tree. A launch the worker was stuck in has not been reported. It ends with the runner, by
  the same Job or by the one Node puts its own children in.
- **Windows and WSL.** `run()` ends only the root process at a deadline, as before. For a command in
  WSL that is the `wsl.exe` relay.

## Verification

`apps/runner/scripts/verify-discovery-probe-worker-binary.mjs` starts a packaged runner with fake
provider commands and blocks its main thread past a version probe's deadline. The required CI job
runs it on Linux; Platform Isolation also runs it on macOS and Windows, and runs
`probe-worker.wsl.test.ts` in a real WSL distribution.
