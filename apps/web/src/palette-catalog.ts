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
/** Reads started so far, over all clients. */
let reads = 0;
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
  const read = ++reads;
  const inflight = client.listAllSessions().then(({ sessions }) => {
    if (currentEntry(client) === entry) settleKeptSessions(client, sessions, read);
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
  for (const [client, rows] of keptSessions) {
    const left = new Map([...rows].filter(([id]) => !ids.includes(id)));
    if (left.size === rows.size) continue;
    keptSessions.set(client, left);
    dropped = true;
  }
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

/**
 * A session an open palette lists, archived meanwhile. The store lets go of it at its next inventory,
 * which names live sessions only, and a catalog may be missing, or older than the archiving. So the
 * palette keeps the record itself, until it closes, or the store or a later read says otherwise.
 */
interface KeptSession {
  session: SessionView;
  /** Reads started before it was kept: their answers may be older than the archiving. */
  reads: number;
  /** A later read no longer lists it as archived, so the catalog and the store say what it is now. */
  settled: boolean;
}

const NONE_KEPT: ReadonlyMap<string, KeptSession> = new Map();
const keptSessions = new Map<CatalogClient, ReadonlyMap<string, KeptSession>>();

export function keepArchivedPaletteSession(client: CatalogClient, session: SessionView): void {
  const rows = keptSessions.get(client) ?? NONE_KEPT;
  // The store may hold the same record long after a read settled it, while its socket is down.
  if (rows.get(session.id)?.session === session) return;
  keptSessions.set(client, new Map(rows).set(session.id, { session, reads, settled: false }));
  changed();
}

/** Forget them all: they belong to one opening of the palette, so to one person. */
export function releaseKeptPaletteSessions(client: CatalogClient): void {
  if (keptSessions.delete(client)) changed();
}

function settleKeptSessions(client: CatalogClient, sessions: readonly SessionView[], read: number): void {
  const rows = keptSessions.get(client);
  if (!rows) return;
  const archived = new Set(sessions.filter((session) => session.archived).map((session) => session.id));
  keptSessions.set(client, new Map([...rows].map(([id, kept]) =>
    [id, read > kept.reads && !archived.has(id) ? { ...kept, settled: true } : kept])));
}

/** The archived sessions this client's open palette keeps, by id. */
export function keptPaletteSessions(client: CatalogClient): ReadonlyMap<string, KeptSession> {
  return keptSessions.get(client) ?? NONE_KEPT;
}

export function useKeptPaletteSessions(client: CatalogClient): ReadonlyMap<string, KeptSession> {
  useEffect(() => () => releaseKeptPaletteSessions(client), [client]);
  return useSyncExternalStore(subscribe, () => keptPaletteSessions(client));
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
