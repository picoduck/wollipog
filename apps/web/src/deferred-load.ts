/** Default upper bound for idle deferral so non-critical notices and badges still settle promptly. */
export const DEFAULT_IDLE_DEFER_TIMEOUT_MS = 1_500;

interface IdleCallbackWindow {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
}

/**
 * Defer non-critical work past initial render/hydration until browser idle time (bounded by
 * `timeoutMs`), falling back to a macrotask timer when `requestIdleCallback` is unavailable.
 * Returns an idempotent cancellation function.
 */
export function scheduleIdleWork(
  task: () => void,
  timeoutMs: number = DEFAULT_IDLE_DEFER_TIMEOUT_MS,
): () => void {
  let cancelled = false;
  const run = () => {
    if (cancelled) return;
    cancelled = true;
    task();
  };
  const win = typeof window !== "undefined" ? (window as Window & IdleCallbackWindow) : undefined;
  if (win && typeof win.requestIdleCallback === "function" && typeof win.cancelIdleCallback === "function") {
    const handle = win.requestIdleCallback(run, { timeout: timeoutMs });
    return () => {
      if (cancelled) return;
      cancelled = true;
      win.cancelIdleCallback?.(handle);
    };
  }
  const timer = window.setTimeout(run, 0);
  return () => {
    if (cancelled) return;
    cancelled = true;
    window.clearTimeout(timer);
  };
}
