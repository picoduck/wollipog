/** Whether the document is currently hidden. Checks both `document.hidden` and
 * `document.visibilityState` so browser runtimes and DOM test harnesses behave consistently. */
export function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && (document.hidden === true || document.visibilityState === "hidden");
}

export interface VisiblePollingOptions {
  /** Run `refresh` immediately when starting while the document is visible. Defaults to `true`. */
  immediate?: boolean;
}

/** Poll only while visible, and refresh immediately when a hidden tab returns. Callers retain
 * their own in-flight guards so visibility changes cannot overlap an outstanding request. */
export function startVisiblePolling(
  refresh: () => void,
  intervalMs: number,
  options?: VisiblePollingOptions,
): () => void {
  const immediate = options?.immediate ?? true;
  const poll = () => {
    if (!isDocumentHidden()) refresh();
  };
  if (immediate) poll();
  const timer = window.setInterval(poll, intervalMs);
  document.addEventListener("visibilitychange", poll);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", poll);
  };
}
