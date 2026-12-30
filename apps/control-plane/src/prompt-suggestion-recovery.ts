import type { ControlPlaneDb } from "./db.js";

const EVENTS_PER_STEP = 2_000;
const RETRY_MS = 60_000;
/** Rest three times as long as a step took, so recovery uses at most a quarter of the event loop. */
const PACING_FACTOR = 3;

/** Count suggested follow-ups that an older control plane stored without counting (#5539), in short steps
 * behind other work. A counted cost is final, so it waits for the rates. Progress is durable, so a restart
 * continues where it stopped. No suggestion is asked for meanwhile: a budget may already be reached.
 * Returns a function that stops it. */
export function startPromptSuggestionRecovery(
  db: Pick<ControlPlaneDb, "promptSuggestionRecoveryPending" | "recoverPromptSuggestions">,
  ratesReady: Promise<unknown>,
  changed: (sessionId: string) => void,
  log: { info(details: object, message: string): void; warn(details: object, message: string): void },
): () => void {
  if (!db.promptSuggestionRecoveryPending()) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(step, ms);
    timer.unref();
  };
  const step = () => {
    const started = performance.now();
    try {
      const { pending, sessionId, error } = db.recoverPromptSuggestions(EVENTS_PER_STEP);
      if (error) log.warn({ event: "prompt_suggestion_recovery", sessionId, error }, "a session's stored suggested follow-ups could not be counted; the next start tries again");
      else if (sessionId) changed(sessionId);
      if (pending) schedule((performance.now() - started) * PACING_FACTOR);
      else log.info({ event: "prompt_suggestion_recovery" }, "suggested follow-ups stored by an older version are counted");
    } catch (error) {
      log.warn({ event: "prompt_suggestion_recovery", error }, "counting stored suggested follow-ups failed; it will retry");
      schedule(RETRY_MS);
    }
  };
  void ratesReady.then(() => schedule(0), () => schedule(0));
  return () => { stopped = true; clearTimeout(timer); };
}
