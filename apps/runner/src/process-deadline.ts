/** How long the output of a process that has already exited may take to arrive after its deadline. */
const EXITED_OUTPUT_GRACE_MS = 250;

/** A deadline for a child process, for a thread whose event loop can stall. Returns how to cancel it.
 *
 * Node runs expired timers before it reads output and exits. After a stall, a plain timer would end
 * a command that had already finished. This one first lets the loop read what is waiting. A process
 * that has not exited by then is late, and `expire` runs at once. One that has gets a moment for its
 * remaining output. The caller cancels the deadline when the process closes.
 *
 * Limit: if this thread was stalled across the deadline, an exit that really happened after the
 * deadline, but before the stall ended, is accepted. Node gives no exit time, so it looks the same
 * as one that came in time. Rejecting both would report a command that finished in time as timed
 * out. A process still running when the stall ends is timed out and ended. */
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
