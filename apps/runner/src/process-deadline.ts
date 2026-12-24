/** How long an exit that is already pending may take to be read once its deadline has passed. */
export const PENDING_EXIT_GRACE_MS = 250;

/** A deadline for a child process, for a thread whose event loop can stall. Returns how to cancel it.
 *
 * Node runs expired timers before it reads output and exits. After a stall, a plain timer would end
 * a command that had already finished. This one lets the loop read what is waiting first: `expire`
 * runs only after at least two complete reading passes, and the caller cancels it on exit. */
export function startProcessDeadline(expire: () => void, timeoutMs: number): () => void {
  let cancelled = false;
  let timer = setTimeout(() => {
    timer = setTimeout(() => setImmediate(() => { if (!cancelled) expire(); }), PENDING_EXIT_GRACE_MS);
    timer.unref?.();
  }, timeoutMs);
  timer.unref?.();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
