import type { ControlPlaneDb } from "./db.js";

const ROWS_PER_STEP = 1_000;
const START_DELAY_MS = 5_000;
const RETRY_MS = 60_000;
/** Rest three times as long as a step took, so the backfill uses at most a quarter of the event loop. */
const PACING_FACTOR = 3;

type BackfillDb = Pick<ControlPlaneDb, "searchRowOwnersPending" | "backfillSearchRowOwners">;

/** Index the owners of search rows an older build wrote, in short steps behind other work. Searches
 * stay correct meanwhile, only slower. Progress is durable, so a restart continues where it stopped.
 * Returns a function that stops it. */
export function startSearchRowOwnerBackfill(
  db: BackfillDb,
  log: { info(details: object, message: string): void; warn(details: object, message: string): void },
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (ms: number) => {
    timer = setTimeout(step, ms);
    timer.unref();
  };
  const step = () => {
    const started = performance.now();
    try {
      if (db.backfillSearchRowOwners(ROWS_PER_STEP).pending) schedule((performance.now() - started) * PACING_FACTOR);
      else log.info({ event: "search_row_owner_backfill" }, "transcript search index is up to date");
    } catch (error) {
      log.warn({ event: "search_row_owner_backfill", error }, "transcript search indexing failed; it will retry");
      schedule(RETRY_MS);
    }
  };
  if (db.searchRowOwnersPending()) schedule(START_DELAY_MS);
  return () => clearTimeout(timer);
}
