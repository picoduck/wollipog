import type { SessionView } from "@wollipog/protocol";
import type { ApiClient } from "../api.js";

/**
 * The command palette's whole-session catalog, archived sessions included, is one large read: on a
 * 5,837-session instance it is a 14 MB response that takes the control plane ~900 ms to build, and
 * any database write invalidates the server's copy. Opening the palette used to repeat it every
 * time. The catalog is now kept per API client and refreshed in the background at most once per
 * PALETTE_CATALOG_MAX_AGE_MS, so archived entries may lag by up to that long. Live sessions do not
 * lag: the palette overlays the store's sessions on the catalog.
 */
export const PALETTE_CATALOG_MAX_AGE_MS = 60_000;

type CatalogClient = Pick<ApiClient, "listAllSessions">;
export type PaletteCatalog = ReadonlyMap<string, SessionView>;

interface CatalogEntry {
  catalog: PaletteCatalog | null;
  fetchedAt: number;
  inflight: Promise<PaletteCatalog> | null;
}

const catalogs = new WeakMap<CatalogClient, CatalogEntry>();

/** The last catalog this client read, however old, or null before the first read completes. */
export function cachedPaletteCatalog(client: CatalogClient): PaletteCatalog | null {
  return catalogs.get(client)?.catalog ?? null;
}

/**
 * Start (or join) a catalog read when this client's copy is missing or older than the maximum age.
 * Returns null when the cached copy is fresh. A failed read keeps the previous copy and lets the
 * next open retry.
 */
export function refreshPaletteCatalog(client: CatalogClient, now = Date.now()): Promise<PaletteCatalog> | null {
  const entry = catalogs.get(client) ?? { catalog: null, fetchedAt: 0, inflight: null };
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
