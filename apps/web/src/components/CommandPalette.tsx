import { Fragment, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { SessionView } from "@wollipog/protocol";
import { DialogReturnFocusContext } from "./dialog-return-focus.js";
import { useApi } from "../api-context.js";
import { deviceToken } from "../device-token.js";
import { useCredentialEpoch } from "../use-credential-epoch.js";
import { cachedPaletteCatalog, onPaletteSessionRemoved, rereadPaletteCatalog, usePaletteCatalog } from "../palette-catalog.js";
import { completeSessionId } from "../session-id-query.js";
import { useSessionIdLookup } from "../use-session-id-lookup.js";
import { sessionsReadWith, useStoreActions, useStoreSelector, type View } from "../store.js";
import {
  capturePaletteHome,
  extendPaletteHome,
  paletteSections,
  transcriptQueryTooShort,
  TRANSCRIPT_QUERY_MIN,
  type PaletteEntry,
  type PaletteHome,
  type TranscriptHit,
} from "../palette.js";
import { destination, EXTRA_PALETTE_DESTINATIONS } from "../navigation.js";
import { useInstanceScope } from "../instance-scope.js";
import { loadSessionsViewMode, sessionsDestination } from "../sessions-view-mode.js";
import { railDigits, setRailLabels, visibleRailViews } from "../rail-preferences.js";
import { useRailPreferences } from "../use-rail-preferences.js";
import { loadRecentSessions } from "../recent-sessions.js";
import { loadKeySet, SESSION_PIN_KEY } from "../pins.js";
import { paletteSessionKeys, paletteSessionNumber, shortcutDisplay } from "../shortcuts.js";
import { useIsMobile, useIsTouchOnly } from "./useIsMobile.js";
import { VIEW_ICONS } from "./Rail.js";
import { RelativeTime } from "./RelativeTime.js";
import { StatusBadge } from "./StatusBadge.js";
import { Spinner } from "./common.js";
import {
  BoardIcon,
  KeyboardIcon,
  ListIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  SearchIcon,
  SettingsIcon,
  TranscriptHitIcon,
} from "./Icons.js";

export function useCommandPaletteFocus(
  inputRef: RefObject<HTMLInputElement | null>,
  returnFocusRef: RefObject<HTMLElement | null>,
): void {
  const restoreFocusTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (restoreFocusTimerRef.current != null) window.clearTimeout(restoreFocusTimerRef.current);
    restoreFocusTimerRef.current = null;
    inputRef.current?.focus();
    return () => {
      // An opener that a breakpoint crossing removed (the phone app bar's Search) hands focus to the
      // page title, the shell's rescue target, rather than leaving it on <body>.
      const target = returnFocusRef.current?.isConnected
        ? returnFocusRef.current
        : returnFocusRef.current ? document.getElementById("page-title") : null;
      if (target) {
        restoreFocusTimerRef.current = window.setTimeout(() => {
          restoreFocusTimerRef.current = null;
          // A palette reopened before this ran (Ctrl+K pressed again at once) already holds focus in
          // its field; taking it back to the old opener would strand Escape outside the dialog.
          if (document.activeElement?.closest('[aria-modal="true"]')) return;
          target.focus();
        }, 0);
      }
    };
  }, [inputRef, returnFocusRef]);
}

export { useSearchShortcut } from "../use-search-shortcut.js";

const ICON_SIZE = 16;

function EntryIcon({ entry }: { entry: PaletteEntry }): ReactNode {
  switch (entry.kind) {
    case "session":
      // The dot alone: the second line already names the status, so the badge's label is dropped.
      return <StatusBadge meta={entry.status} label="" inline />;
    case "transcript":
      return <TranscriptHitIcon size={ICON_SIZE} />;
    case "destination": {
      if (entry.icon === "settings") return <SettingsIcon size={ICON_SIZE} />;
      const Icon = VIEW_ICONS[entry.icon];
      return <Icon size={ICON_SIZE} />;
    }
    case "action":
      return entry.icon === "board" ? <BoardIcon size={ICON_SIZE} />
        : entry.icon === "keyboard" ? <KeyboardIcon size={ICON_SIZE} />
        : entry.icon === "list" ? <ListIcon size={ICON_SIZE} />
          : entry.icon === "labels-on" ? <PanelLeftOpenIcon size={ICON_SIZE} />
            : <PanelLeftCloseIcon size={ICON_SIZE} />;
  }
}

const NO_SESSIONS: ReadonlyMap<string, SessionView> = new Map();

/**
 * Cmd/Ctrl+K palette (#1978; docs/design-system.md §4.1 Search): one listbox of labelled sections.
 * An empty query shows the sessions waiting for the person (#5362), Recent, Go To and Actions; a
 * query shows matching sessions, debounced full-text TRANSCRIPT hits from the control plane's FTS
 * index once it is 3+ chars, and the destinations and actions it names. A meta-harness aggregating N machines is unusable without
 * global search.
 */
export function CommandPalette({ initialQuery = "", onClose, onOpenShortcuts }: {
  /** The query the palette opens with: Sessions' Search Transcripts passes its own (#2200). */
  initialQuery?: string;
  onClose: () => void;
  /** Opens the Keyboard Shortcuts reference, returning focus to what had it before the palette. */
  onOpenShortcuts?: (returnFocus: HTMLElement | null) => void;
}) {
  const api = useApi();
  const instanceScope = useInstanceScope();
  const isMobile = useIsMobile();
  const touchOnly = useIsTouchOnly();
  const { navigate, loadSession } = useStoreActions();
  // Everything listed here was read as one person, so pairing again closes the palette. Opened after
  // that, it lists nothing the store still holds from before.
  useCredentialEpoch();
  const [credential] = useState(deviceToken);
  useLayoutEffect(() => {
    if (deviceToken() !== credential) onClose();
  });
  const sessions = useStoreSelector((s) => sessionsReadWith(s, credential) ? s.sessions : NO_SESSIONS);
  const view = useStoreSelector((s) => s.view);
  const reminders = useStoreSelector((s) => s.reminders);
  const runners = useStoreSelector((s) => s.runners);
  const railPreferences = useRailPreferences();
  const catalog = usePaletteCatalog(api);
  const snapshotLoaded = useStoreSelector((s) => s.snapshotLoaded && sessionsReadWith(s, credential));
  // While its socket has delivered a whole inventory, the store alone says which sessions are live.
  const currentInventory = useStoreSelector((s) => s.inventoryCurrent && sessionsReadWith(s, credential) ? s.snapshotRevision : null);
  const storeCurrent = currentInventory !== null;
  const listsPending = catalog === null || !snapshotLoaded;
  const [recent] = useState(() => loadRecentSessions(instanceScope));
  const [q, setQ] = useState(initialQuery);
  // The active row by key, so a section arriving above it (late transcript hits) does not move it.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  // The hits and the query they answer. Earlier hits stay on screen until the next ones replace them.
  const [hits, setHits] = useState<{ query: string; results: TranscriptHit[] }>({ query: "", results: [] });
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const lazyReturnFocusRef = useContext(DialogReturnFocusContext);
  const listboxId = `command-palette-${useId().replace(/:/g, "")}`;
  useCommandPaletteFocus(inputRef, lazyReturnFocusRef ?? returnFocusRef);
  // A query it opens with is one to refine, so the caret follows it.
  useEffect(() => {
    const input = inputRef.current;
    if (input && initialQuery) input.setSelectionRange(input.value.length, input.value.length);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- only the query the palette opened with
  // A control that held focus can leave the palette: crossing 760px removes Cancel, and a late
  // session catalog can replace the no-results actions with rows. Focus then falls to <body>, outside
  // the dialog, where Tab and Escape no longer reach it, so the commit that removed it hands focus
  // back to the field, before the shell's own breakpoint rescue (which then leaves it alone).
  // Only a REMOVED control: a field blurred on purpose stays blurred, such as the one
  // mobile-viewport.ts blurs when Android Back dismisses the keyboard, or the keyboard would reopen.
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected;
    if (lost && lastFocusedRef.current && !lastFocusedRef.current.isConnected) {
      lastFocusedRef.current = null;
      inputRef.current?.focus();
    }
  });

  // Every session the palette can name: the store's, then those only the catalog has.
  const known = useMemo(() => {
    const merged = new Map(sessions);
    for (const session of catalog?.sessions.values() ?? []) {
      if (!merged.has(session.id) && (session.archived || !storeCurrent)) merged.set(session.id, session);
    }
    return merged;
  }, [catalog, sessions, storeCurrent]);

  // A whole session ID that none of those holds is asked of the server (#4240). The answer joins the
  // list only for this query and is never handed on: this client may not hear of the session's removal,
  // so the page that opens it reads it again, as authorized then.
  const completeId = completeSessionId(q);
  const lookup = useSessionIdLookup(completeId && !known.has(completeId) ? completeId : null);
  const lookedUp = lookup.state === "found" ? lookup.session : null;
  const listed = useMemo(() => lookedUp ? new Map(known).set(lookedUp.id, lookedUp) : known, [known, lookedUp]);

  const query = q.trim();
  // The empty query's session rows are decided once, from the first whole inventory, and stand until
  // the palette closes, also across a query typed and cleared: a number or a highlighted row keeps
  // meaning one session whatever arrives meanwhile. Set while rendering, so no frame shows others.
  const [home, setHome] = useState<PaletteHome | null>(null);
  // An empty query was already shown without an inventory, so its session rows come after those shown.
  const [waited, setWaited] = useState(false);
  const inventory = snapshotLoaded || catalog !== null;
  // Reminders come with the inventory. While the socket is down, a session opened from the catalog
  // joins the store without its own, so nothing is called waiting until the next one.
  const attention = storeCurrent && (!home || home.attentionPending)
    ? { reminders, pins: loadKeySet(SESSION_PIN_KEY, instanceScope) } : null;
  if (home) {
    const extended = extendPaletteHome(home, known, attention);
    if (extended !== home) setHome(extended);
  } else if (query !== "") {
    if (waited) setWaited(false);
  } else if (inventory) {
    setHome(capturePaletteHome({ sessions: known, recent, attention, trailing: waited }));
  } else if (!waited) {
    setWaited(true);
  }
  // An inventory after a reconnect lists live sessions only, so a row it leaves out may be archived or
  // gone, and the catalog may be older than either. Only a new one can say, before this is painted.
  // Rows known to be gone: removed, or left out by both lists. A list read again does not make them
  // doubtful.
  const [goneIds, setGoneIds] = useState<ReadonlySet<string>>(new Set());
  const rowIds = useMemo(() => new Set(home?.sections.flatMap((section) => section.sessionIds)), [home]);
  const rowIdsRef = useRef(rowIds);
  rowIdsRef.current = rowIds;
  useLayoutEffect(() => onPaletteSessionRemoved((id) => {
    if (rowIdsRef.current.has(id)) setGoneIds((ids) => new Set(ids).add(id));
  }), []);
  const doubtful = () => [...rowIds].filter((id) => !known.has(id) && !goneIds.has(id));
  useLayoutEffect(() => {
    if (storeCurrent && doubtful().length > 0) rereadPaletteCatalog(api);
  }, [api, currentInventory]); // eslint-disable-line react-hooks/exhaustive-deps -- once for each inventory
  useLayoutEffect(() => {
    // Whatever is shown as unavailable stays so, also when the socket has dropped since the inventory.
    // A catalog just dropped above says nothing.
    if (listsPending || cachedPaletteCatalog(api) !== catalog) return;
    const omitted = doubtful();
    if (omitted.length > 0) setGoneIds((ids) => new Set([...ids, ...omitted]));
  }); // each commit: cheap, and it settles once

  const transcriptQuery = query.length >= TRANSCRIPT_QUERY_MIN ? query : "";
  // Debounced transcript search: each keystroke restarts the wait, and only the latest query's
  // answer is kept. A query too short to search clears the hits (the hint row says why).
  //
  // Every searchable query is one attempt, and "Searching" shows until that attempt settles, whether
  // it answers or fails. Earlier hits stay on screen meanwhile. The attempt is keyed by query and
  // started during render, so the first frame of a new query already shows it pending, including a
  // query that returns to one answered or failed before (login, loginx, login).
  const [attempt, setAttempt] = useState({ query: "", settled: true });
  if (attempt.query !== transcriptQuery) setAttempt({ query: transcriptQuery, settled: transcriptQuery === "" });
  useEffect(() => {
    if (!transcriptQuery) {
      setHits({ query: "", results: [] });
      return;
    }
    let cancelled = false;
    const settle = (results: TranscriptHit[]) => {
      if (cancelled) return;
      setHits({ query: transcriptQuery, results });
      setAttempt({ query: transcriptQuery, settled: true });
    };
    const t = setTimeout(() => {
      api
        .search(transcriptQuery)
        .then((r) => settle(r.results))
        .catch(() => settle([]));
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [api, transcriptQuery]);
  const searching = transcriptQuery !== "" && !(attempt.query === transcriptQuery && attempt.settled);

  const sessionsMode = view.name === "board" || (view.name !== "inbox" && loadSessionsViewMode(instanceScope) === "board")
    ? "board" : "list";
  const sections = useMemo(() => {
    // Match the visible rail order; only desktop bindings display digits.
    const visible = visibleRailViews(railPreferences);
    const digits = railDigits(visible);
    const destinations: PaletteEntry[] = [
      ...visible.map((id) => {
        const item = destination(id);
        return {
          kind: "destination" as const,
          key: `go-to:${item.id}`,
          label: item.name,
          icon: item.id,
          view: { name: item.id } as View,
          ...(isMobile ? {} : { keys: digits.get(item.id) }),
        };
      }),
      ...EXTRA_PALETTE_DESTINATIONS.map((entry) => ({
        kind: "destination" as const,
        key: `go-to:${entry.view.name}:${entry.label}`,
        label: entry.label,
        ...(entry.detail ? { detail: entry.detail } : { keys: isMobile ? undefined : shortcutDisplay("open-settings") }),
        icon: "settings" as const,
        view: entry.view,
      })),
    ];
    const actions: PaletteEntry[] = [
      {
        kind: "action",
        key: "action:toggle-sessions-view",
        action: "toggle-sessions-view",
        label: sessionsMode === "board" ? "Switch to List View" : "Switch to Board View",
        icon: sessionsMode === "board" ? "list" : "board",
        // `b` flips the mode only where Sessions is on screen, so the keycap is shown only there.
        ...(!isMobile && (view.name === "inbox" || view.name === "board") ? { keys: shortcutDisplay("toggle-sessions-view") } : {}),
      },
      // The labelled rail never applies at 760px and below (#1968), so it is not offered there.
      ...(isMobile ? [] : [{
        kind: "action" as const,
        key: "action:toggle-rail-labels",
        action: "toggle-rail-labels" as const,
        label: railPreferences.labels ? "Hide Navigation Labels" : "Show Navigation Labels",
        icon: railPreferences.labels ? "labels-off" as const : "labels-on" as const,
      }]),
      // Where Settings › Behavior offers Show Shortcuts (#3023): not on a phone or a touch-only device.
      ...(isMobile || touchOnly || !onOpenShortcuts ? [] : [{
        kind: "action" as const,
        key: "action:open-shortcut-reference",
        action: "open-shortcut-reference" as const,
        label: "Keyboard Shortcuts",
        icon: "keyboard" as const,
        keys: shortcutDisplay("shortcut-reference"),
      }]),
    ];
    return paletteSections({ query: q, sessions: listed, home, hits: hits.results, destinations, actions,
      context: { reminders, runnerOnline: (runnerId) => runners.get(runnerId)?.status !== "offline",
        isGone: (id) => goneIds.has(id), listsPending } });
  }, [listed, q, hits, railPreferences, isMobile, touchOnly, onOpenShortcuts, sessionsMode, view.name, home, reminders, runners, listsPending, goneIds]);

  const entries = useMemo(() => sections.flatMap((section) => section.entries), [sections]);
  const found = entries.findIndex((entry) => entry.key === activeKey);
  const sel = found >= 0 ? found : 0;
  const optionId = (index: number) => `${listboxId}-option-${index}`;

  // Keep the active row in view as the arrow keys walk past the list's edge.
  useEffect(() => {
    document.getElementById(optionId(sel))?.scrollIntoView?.({ block: "nearest" });
  }, [sel, listboxId]);

  const pick = (entry: PaletteEntry | undefined) => {
    if (!entry || entry.disabled) return;
    if (entry.kind === "action") {
      if (entry.action === "open-shortcut-reference") {
        // The reference takes the palette's place, and closing it returns to what the palette would.
        const returnFocus = (lazyReturnFocusRef ?? returnFocusRef).current;
        onClose();
        onOpenShortcuts?.(returnFocus);
        return;
      }
      if (entry.action === "toggle-rail-labels") setRailLabels(!railPreferences.labels, instanceScope);
      else if (entry.action === "open-sessions") navigate(sessionsDestination(instanceScope));
      else navigate({ name: sessionsMode === "board" ? "inbox" : "board" });
      onClose();
      return;
    }
    if (entry.view.name === "session") {
      // Only a session listed from the catalog is loaded into the store: the store's own copy is
      // live, and a transcript hit can name one the store has no word of yet. Asked for again here,
      // because a row can still be on screen when its catalog expires or loses it.
      const { id } = entry.view;
      const session = !sessions.has(id) && known.has(id) ? cachedPaletteCatalog(api)?.sessions.get(id) : undefined;
      if (session) loadSession(session, credential);
    }
    // "Sessions" is a destination pick, so it opens the persisted list/board mode.
    navigate(entry.view.name === "inbox" ? sessionsDestination(instanceScope) : entry.view);
    onClose();
  };

  const clearSearch = () => {
    setQ("");
    setActiveKey(null);
    inputRef.current?.focus();
  };

  const searchArchive = () => {
    navigate({ name: "archived", archiveSearch: query });
    onClose();
  };

  const noResults = query !== "" && entries.length === 0 && !searching && lookup.state !== "pending";
  let index = -1;

  return (
    <div className="palette-backdrop" onClick={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        onClick={(e) => e.stopPropagation()}
        onFocus={(event) => { lastFocusedRef.current = event.target as HTMLElement; }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // Consume the press: the shell's layered-Escape handler would otherwise ALSO
            // close a popover sitting under the palette — violating the one-layer-per-press contract.
            event.stopPropagation();
            onClose();
            return;
          }
          const number = paletteSessionNumber(event);
          if (number !== null) {
            event.preventDefault();
            pick(entries.find((entry) => entry.number === number));
            return;
          }
          if (event.key !== "Tab") return;
          // Focus stays inside: the field, Cancel on phones, and the no-results actions. Rows are
          // reached with the arrow keys, not Tab.
          event.preventDefault();
          const stops = [...event.currentTarget.querySelectorAll<HTMLElement>("input, button:not([tabindex='-1'])")];
          const at = stops.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length;
          stops[next]?.focus();
        }}
      >
        <div className="palette-bar">
          <SearchIcon size={ICON_SIZE} className="palette-bar-icon" />
          <input
            ref={inputRef}
            className="palette-input"
            role="combobox"
            aria-label="Search"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={entries[sel] ? optionId(sel) : undefined}
            placeholder="Search sessions and transcripts"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActiveKey(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveKey(entries[Math.min(sel + 1, entries.length - 1)]?.key ?? null);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveKey(entries[Math.max(sel - 1, 0)]?.key ?? null);
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                pick(entries[sel]);
              }
            }}
          />
          {/* The key that closes it, at the field's trailing edge; hidden on coarse pointers (§11.5). */}
          <kbd className="palette-esc" aria-hidden="true">Esc</kbd>
          {isMobile && (
            <button type="button" className="btn ghost palette-cancel" onClick={onClose}>Cancel</button>
          )}
        </div>
        <div className="palette-results">
          <div role="status">
            {lookup.state === "missing" && (
              <div className={`palette-note${noResults ? " alone" : ""}`}>
                <SearchIcon size={ICON_SIZE} />
                <span>No session with this ID.</span>
              </div>
            )}
            {lookedUp && <span className="sr-only">Session found: {lookedUp.title || lookedUp.id}</span>}
          </div>
          <div role="listbox" id={listboxId} aria-label="Results">
            {sections.map((section) => (
              <div key={section.id} className="palette-section" role="group" aria-labelledby={`${listboxId}-${section.id}`}>
                <div className="palette-section-label" id={`${listboxId}-${section.id}`} role="presentation">
                  {section.label}
                </div>
                {section.entries.map((entry) => {
                  index += 1;
                  const i = index;
                  const chord = entry.number === undefined || entry.disabled ? null : paletteSessionKeys(entry.number);
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      id={optionId(i)}
                      role="option"
                      aria-selected={i === sel}
                      aria-disabled={entry.disabled || undefined}
                      aria-keyshortcuts={chord?.ariaKeys}
                      tabIndex={-1}
                      className={`palette-item${i === sel ? " on" : ""}`}
                      onMouseEnter={() => setActiveKey(entry.key)}
                      onClick={() => pick(entry)}
                    >
                      <span className="palette-icon" aria-hidden="true"><EntryIcon entry={entry} /></span>
                      <span className="palette-body">
                        {entry.at === undefined ? <span className="palette-label">{entry.label}</span> : (
                          <span className="palette-line">
                            <span className="palette-label">{entry.label}</span>
                            <time className="palette-time" dateTime={new Date(entry.at).toISOString()}>
                              <RelativeTime at={entry.at} />
                            </time>
                          </span>
                        )}
                        {entry.cue || chord ? (
                          <span className="palette-line">
                            <span className="palette-detail">{entry.detail}</span>
                            {entry.cue && <span className="palette-cue">{entry.cue}</span>}
                            {chord && <kbd aria-hidden="true">{chord.keys}</kbd>}
                          </span>
                        ) : entry.detail && <span className="palette-detail">{entry.detail}</span>}
                        {entry.snippet && <span className="palette-detail palette-snippet">{renderSnippet(entry.snippet)}</span>}
                      </span>
                      {entry.keys && <kbd aria-hidden="true">{entry.keys}</kbd>}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          <div role="status">
            {searching && (
              <div className="palette-note">
                <Spinner decorative />
                <span>Searching transcripts…</span>
              </div>
            )}
            {!searching && lookup.state === "pending" && (
              <div className="palette-note">
                <Spinner decorative />
                <span>Looking up session ID…</span>
              </div>
            )}
            {transcriptQueryTooShort(q) && (
              <div className="palette-note">
                <SearchIcon size={ICON_SIZE} />
                <span>Type {TRANSCRIPT_QUERY_MIN} or more characters to search transcripts.</span>
              </div>
            )}
          </div>
          {noResults && (
            <div className="palette-empty">
              {lookup.state !== "missing" && (
                <p>
                  <SearchIcon size={ICON_SIZE} />
                  {/* An ID the server could not be asked about may still exist. */}
                  <span>
                    {lookup.state === "unavailable"
                      ? "Couldn't look up this ID. Nothing else matches."
                      : `No sessions, transcripts or pages match “${query}”.`}
                  </span>
                </p>
              )}
              <div className="palette-empty-actions">
                <button type="button" className="btn sm" onClick={clearSearch}>Clear Search</button>
                <button type="button" className="btn sm" onClick={searchArchive}>Search Archived Sessions</button>
              </div>
            </div>
          )}
        </div>
        <div className="palette-foot" aria-hidden="true">
          <span className="shortcut-hint"><kbd>↑</kbd><kbd>↓</kbd><span className="shortcut-hint-label">Move</span></span>
          <span className="shortcut-hint"><kbd>Enter</kbd><span className="shortcut-hint-label">Open</span></span>
          <span className="shortcut-hint"><kbd>Esc</kbd><span className="shortcut-hint-label">Close</span></span>
          {query === "" && (
            <span className="palette-foot-note">Transcripts are searched from {TRANSCRIPT_QUERY_MIN} characters.</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** FTS snippets mark matches with ⟪⟫ (chosen server-side; never valid HTML) — render them bold. */
function renderSnippet(s: string) {
  const parts = s.split(/⟪|⟫/);
  return parts.map((p, i) => (i % 2 === 1 ? <b key={i}>{p}</b> : <Fragment key={i}>{p}</Fragment>));
}
