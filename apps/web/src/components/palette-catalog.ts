import type { SessionView } from "@wollipog/protocol";
import type { ApiClient } from "../api.js";
import { deviceToken } from "../device-token.js";

/**
 * The archived sessions the command palette lists. Reading them is one large request, and any
 * database write invalidates the server's prepared copy, so opening the palette used to repeat it
 * every time. The result is kept per API client and credential for PALETTE_CATALOG_MAX_AGE_MS, so
 * archived entries may lag by up to that long. Unarchived sessions are left out: the live store has
 * all of them, and an older copy could bring back one it has since changed or removed.
 */
export const PALETTE_CATALOG_MAX_AGE_MS = 60_000;

type CatalogClient = Pick<ApiClient, "listAllSessions">;

export interface PaletteCatalog {
  sessions: ReadonlyMap<string, SessionView>;
  /** Counted from the start of the read, no later than what the server saw. */
  expiresAt: number;
}

interface CatalogEntry {
  /** The credential the catalog was read with. Pairing again swaps it without a new client, and the
   * next person must never see what the previous one could. */
  credential: string | null;
  catalog: PaletteCatalog | null;
  inflight: Promise<void> | null;
}

const catalogs = new WeakMap<CatalogClient, CatalogEntry>();

function currentEntry(client: CatalogClient): CatalogEntry | undefined {
  const entry = catalogs.get(client);
  return entry?.credential === deviceToken() ? entry : undefined;
}

/** The catalog this client may show now: read with the current credential and not expired. Callers
 * ask each time rather than keep the result, because either can change while the palette is open. */
export function cachedPaletteCatalog(client: CatalogClient, now = Date.now()): PaletteCatalog | null {
  const catalog = currentEntry(client)?.catalog;
  return catalog && now < catalog.expiresAt ? catalog : null;
}

/**
 * Start (or join) a catalog read when this client has none to show; returns null when it has. A
 * failed read is retried by the next call.
 */
export function refreshPaletteCatalog(client: CatalogClient, now = Date.now()): Promise<void> | null {
  // A read still in flight for a replaced credential settles into its own detached entry.
  const entry = currentEntry(client) ?? { credential: deviceToken(), catalog: null, inflight: null };
  catalogs.set(client, entry);
  if (entry.inflight) return entry.inflight;
  if (cachedPaletteCatalog(client, now)) return null;
  const inflight = client.listAllSessions().then(({ sessions }) => {
    entry.catalog = {
      sessions: new Map(sessions.filter((session) => session.archived).map((session) => [session.id, session])),
      expiresAt: now + PALETTE_CATALOG_MAX_AGE_MS,
    };
  }).finally(() => {
    if (entry.inflight === inflight) entry.inflight = null;
  });
  entry.inflight = inflight;
  return inflight;
}
