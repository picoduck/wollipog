import type { SessionView } from "@wollipog/protocol";
import type { ApiClient } from "../api.js";
import { deviceToken } from "../device-token.js";

/**
 * The command palette's whole-session catalog, archived sessions included, is one large read, and
 * any database write invalidates the server's prepared copy. Opening the palette used to repeat it
 * every time. The catalog is kept per API client and credential and refreshed at most once per
 * PALETTE_CATALOG_MAX_AGE_MS, so archived entries may lag by up to that long. Live sessions do not
 * lag: the palette overlays the store's sessions on the catalog.
 */
export const PALETTE_CATALOG_MAX_AGE_MS = 60_000;

type CatalogClient = Pick<ApiClient, "listAllSessions">;
export type PaletteCatalog = ReadonlyMap<string, SessionView>;

interface CatalogEntry {
  /** The credential the catalog was read with. Pairing again swaps it without a new client, and the
   * next person must never see what the previous one could. */
  credential: string | null;
  catalog: PaletteCatalog | null;
  fetchedAt: number;
  inflight: Promise<PaletteCatalog> | null;
}

const catalogs = new WeakMap<CatalogClient, CatalogEntry>();

function currentEntry(client: CatalogClient): CatalogEntry | undefined {
  const entry = catalogs.get(client);
  return entry?.credential === deviceToken() ? entry : undefined;
}

/** The last catalog this client read with the current credential, however old, or null. */
export function cachedPaletteCatalog(client: CatalogClient): PaletteCatalog | null {
  return currentEntry(client)?.catalog ?? null;
}

/**
 * Start (or join) a catalog read when this client's copy is missing or older than the maximum age.
 * Returns null when the cached copy is fresh. A failed read keeps the previous copy and lets the
 * next open retry.
 */
export function refreshPaletteCatalog(client: CatalogClient, now = Date.now()): Promise<PaletteCatalog> | null {
  // A read still in flight for a replaced credential settles into its own detached entry.
  const entry = currentEntry(client) ??
    { credential: deviceToken(), catalog: null, fetchedAt: 0, inflight: null };
  catalogs.set(client, entry);
  if (entry.inflight) return entry.inflight;
  if (entry.catalog && now - entry.fetchedAt < PALETTE_CATALOG_MAX_AGE_MS) return null;
  const inflight = client.listAllSessions().then(({ sessions }) => {
    const catalog: PaletteCatalog = new Map(sessions.map((session) => [session.id, session]));
    entry.catalog = catalog;
    entry.fetchedAt = Date.now();
    return catalog;
  }).finally(() => {
    if (entry.inflight === inflight) entry.inflight = null;
  });
  entry.inflight = inflight;
  return inflight;
}
