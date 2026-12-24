/** How long the output of a process that has already exited may take to arrive after its deadline. */
const EXITED_OUTPUT_GRACE_MS = 250;

/** A deadline for a child process, for a thread whose event loop can stall. Returns how to cancel it.
 *
 * Node runs expired timers before it reads output and exits. After a stall, a plain timer would end
 * a command that had already finished. This one first lets the loop read what is waiting. A process
 * that has not exited by then is late, and `expire` runs at once. One that has gets a moment for its
 * remaining output. The caller cancels the deadline when the process closes.
 *
 * Node does not say when a process exited. If this thread was stalled across the deadline, an exit
 * seen afterwards may have come just before or just after it. That exit counts as in time: the
 * process ended by itself and its answer is real, while a false timeout reports a working
 * installation as broken. A thread that was not stalled has no such doubt. */
export function startProcessDeadline(
  child: { readonly exitCode: number | null; readonly signalCode: string | null }, expire: () => void, timeoutMs: number,
): () => void {
  let cancelled = false;
  const due = () => { if (!cancelled) expire(); };
  // Immediates run after the loop's reading phase, so every exit that was pending has been seen.
  let timer = setTimeout(() => setImmediate(() => {
    if (cancelled) return;
    if (child.exitCode === null && child.signalCode === null) return due();
    timer = setTimeout(() => setImmediate(due), EXITED_OUTPUT_GRACE_MS);
    timer.unref?.();
  }), timeoutMs);
  timer.unref?.();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
