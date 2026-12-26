import { useEffect, useSyncExternalStore } from "react";
import type { SessionView } from "@wollipog/protocol";
import type { ApiClient } from "./api.js";
import { deviceToken } from "./device-token.js";

/**
 * Every session the control plane lists, archived ones included, for the command palette. Reading
 * it is one large request, and any database write invalidates the server's prepared copy, so
 * opening the palette used to repeat it every time. The result is kept per API client and
 * credential for PALETTE_CATALOG_MAX_AGE_MS, so archived entries may lag by up to that long.
 *
 * The live store outranks it: the store reports every session a message settles through
 * supersedePaletteSessions, and the palette lists an unarchived row from here only while the store
 * has no current inventory.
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
  catalog: (PaletteCatalog & { sessions: Map<string, SessionView> }) | null;
  inflight: Promise<void> | null;
  /** What the store settled during the read, whose answer may be older than that. */
  superseded: { ids: Set<string>; allLive: boolean };
}

const catalogs = new Map<CatalogClient, CatalogEntry>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function currentEntry(client: CatalogClient): CatalogEntry | undefined {
  const entry = catalogs.get(client);
  return entry?.credential === deviceToken() ? entry : undefined;
}

/** The catalog this client may show now: read with the current credential and not expired. */
export function cachedPaletteCatalog(client: CatalogClient, now = Date.now()): PaletteCatalog | null {
  const catalog = currentEntry(client)?.catalog;
  return catalog && now < catalog.expiresAt ? catalog : null;
}

/**
 * Start (or join) a catalog read when this client has none to show; returns null when it has. A
 * failed read is retried by the next call.
 */
export function refreshPaletteCatalog(client: CatalogClient, now = Date.now()): Promise<void> | null {
  const current = currentEntry(client);
  if (current?.inflight) return current.inflight;
  if (cachedPaletteCatalog(client, now)) return null;
  // Only a client in use keeps its catalog; one an instance switch left behind is let go here.
  for (const [other, { catalog, inflight }] of catalogs) {
    if (!inflight && !(catalog && now < catalog.expiresAt)) catalogs.delete(other);
  }
  // A read still in flight for a replaced credential settles into its own detached entry.
  const entry: CatalogEntry = { credential: deviceToken(), catalog: null, inflight: null, superseded: { ids: new Set(), allLive: false } };
  catalogs.set(client, entry);
  const inflight = client.listAllSessions().then(({ sessions }) => {
    const { ids, allLive } = entry.superseded;
    entry.catalog = {
      sessions: new Map(sessions.filter((session) => !ids.has(session.id) && (session.archived || !allLive))
        .map((session) => [session.id, session])),
      expiresAt: now + PALETTE_CATALOG_MAX_AGE_MS,
    };
  }).finally(() => {
    entry.inflight = null;
    changed();
  });
  entry.inflight = inflight;
  return inflight;
}

/** Drop sessions the live store has settled, because it removed them or holds a newer copy, so that
 * an older one cannot come back after the store lets go of it. `allLive` drops every unarchived one:
 * a complete inventory settles those it omits too. Rows are dropped in place, never by copying the
 * list, because this runs for messages that arrive many times a second; a new wrapper marks a change. */
export function supersedePaletteSessions(ids: readonly string[], allLive = false): void {
  let dropped = false;
  for (const entry of catalogs.values()) {
    if (entry.inflight) {
      for (const id of ids) entry.superseded.ids.add(id);
      entry.superseded.allLive ||= allLive;
    }
    const { catalog } = entry;
    if (!catalog) continue;
    const { size } = catalog.sessions;
    for (const id of ids) catalog.sessions.delete(id);
    if (allLive) for (const [id, session] of catalog.sessions) if (!session.archived) catalog.sessions.delete(id);
    if (catalog.sessions.size === size) continue;
    entry.catalog = { ...catalog };
    dropped = true;
  }
  if (dropped) changed();
}

const removalListeners = new Set<(id: string) => void>();

/** The control plane said this session is gone, or no longer visible to this device. */
export function paletteSessionRemoved(id: string): void {
  supersedePaletteSessions([id]);
  for (const listener of [...removalListeners]) listener(id);
}

/** Hear of each removal, also of a session no list has named. Nothing is kept for a closed palette. */
export function onPaletteSessionRemoved(listener: (id: string) => void): () => void {
  removalListeners.add(listener);
  return () => { removalListeners.delete(listener); };
}

/** Read this client's catalog again now, showing none until it answers: a new inventory left out a
 * session on screen, which an older catalog, or a read already under way, cannot account for. */
export function rereadPaletteCatalog(client: CatalogClient): void {
  catalogs.delete(client);
  refreshPaletteCatalog(client)?.catch(() => {});
  changed();
}

/** The catalog to show, or null while there is none. Reads one when needed, and again on expiry. */
export function usePaletteCatalog(client: CatalogClient): PaletteCatalog | null {
  // Checked again after every commit, so one that expired since its render is not left on screen.
  const catalog = useSyncExternalStore(subscribe, () => cachedPaletteCatalog(client));
  const expiresAt = catalog?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) {
      refreshPaletteCatalog(client)?.catch(() => {});
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    // A timer can fire just before the clock reaches the expiry, so look again rather than trust it.
    const expire = () => {
      const left = expiresAt - Date.now();
      if (left > 0) timer = setTimeout(expire, left);
      else changed();
    };
    expire();
    return () => clearTimeout(timer);
  }, [client, expiresAt]);
  return catalog;
}
