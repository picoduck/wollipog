import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ARCHIVE_SESSION_PAGE_SIZE, ARCHIVE_SESSION_TYPE_LABELS, archiveSessionSearch, archiveSessionSortTime, archiveSessionType,
  DEFAULT_ARCHIVE_SESSION_SORT, isTerminal,
  type ArchiveExactIdMatch, type ArchiveSessionFacets, type ArchiveSessionMatchSource,
  type ArchiveSessionMetadata, type ArchiveSessionSearchScope, type ArchiveSessionSort,
  type ArchiveSessionType, type ArchiveSessionTypeFilter, type SessionView,
} from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { ApiError } from "../api.js";
import { readArchiveBrowse, writeArchiveBrowse } from "../archive-browse-history.js";
import { writeClipboardText } from "../clipboard.js";
import { sessionUnarchiveRestarts, unarchiveAndRestartFailureMessage } from "../archive-actions.js";
import { pendingQueuedPromptCount } from "../session-actions.js";
import { sessionCommandRefusal } from "../session-command-permissions.js";
import { deleteSessionMessage, stopArchivedSessionMessage } from "../session-confirmation-copy.js";
import {
  archiveSessionMetadata,
  canonicalLifecycleLabel,
  filterArchiveSessions,
  mergeArchiveSessionCatalog,
  SESSION_LIFECYCLE_STATES,
  stableArchiveOrder,
  type ArchiveBrowserFilters,
} from "../archive-browser.js";
import { discardComposerDraft } from "../composer-drafts.js";
import { deviceToken } from "../device-token.js";
import { historyPrunedTitle } from "../archived-history-retention.js";
import { formatRecordedRelativeTime, formatRecordedTimestamp } from "../format.js";
import { statusMeta } from "../status-meta.js";
import { matchesShortcut, shortcutLayerActive } from "../shortcuts.js";
import { useInstanceScope } from "../instance-scope.js";
import { destination, viewPath } from "../navigation.js";
import { removeFromInstanceKeySet, SESSION_PIN_KEY } from "../pins.js";
import { useRefreshLoader, useStoreActions, useStoreSelector } from "../store.js";
import { useFeedback } from "./FeedbackProvider.js";
import { ArchiveIcon, BotIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, HistoryIcon, SearchOffIcon, MoreHorizontalIcon,
  OrchestratorIcon, ProjectsIcon, ReviewSessionIcon, SearchIcon } from "./Icons.js";
import { useAccessibleMenu } from "./interactions.js";
import { MenuItem, MenuSeparator, MenuSurface } from "./Menu.js";
import { Spinner } from "./common.js";
import { PageHeader } from "./PageHeader.js";
import { StatusBadge } from "./StatusBadge.js";
import { SessionTypeIcon } from "./SessionTypeIcon.js";
import { Notice } from "./Notice.js";
import { State } from "./State.js";
import { StaleContent } from "./StaleContent.js";
import { Select, SegmentedControl, type SelectOption } from "./ui/ChoiceControls.js";
import { FilterButton } from "./FilterButton.js";
import { Modal } from "./Modal.js";

const DEFAULT_FILTERS: ArchiveBrowserFilters = {
  query: "",
  scope: "all",
  project: null,
  location: null,
  agent: null,
  archive: "archived",
  lifecycle: "all",
  type: "all",
};
const TYPE_OPTIONS = Object.entries(ARCHIVE_SESSION_TYPE_LABELS) as [ArchiveSessionType, string][];
const FACET_VALUE_PREFIX = "facet:";
const SCOPE_OPTIONS: ReadonlyArray<SelectOption<ArchiveSessionSearchScope>> = [
  { value: "all", label: "All" },
  { value: "metadata", label: "Titles & Metadata" },
  { value: "transcripts", label: "Transcripts" },
  { value: "id", label: "Session ID" },
];
const SORT_OPTIONS: ReadonlyArray<{ value: ArchiveSessionSort; label: string }> = [
  { value: "archived_at", label: "Recently Archived" },
  { value: "updated_at", label: "Last Activity" },
  { value: "created_at", label: "Newest Created" },
];

function facetValue(value: string): string {
  return FACET_VALUE_PREFIX + encodeURIComponent(value);
}

function facetName(value: string): string {
  return decodeURIComponent(value.slice(FACET_VALUE_PREFIX.length));
}

function HighlightedSnippet({ snippet }: { snippet: string }) {
  return <>{snippet.split(/(⟪[^⟫]*⟫)/g).map((part, index) => part.startsWith("⟪")
    ? <mark key={index}>{part.slice(1, -1)}</mark> : part)}</>;
}

function locallyMatches(
  session: SessionView,
  filters: ArchiveBrowserFilters,
  locationNames: ReadonlyMap<string, string>,
  transcriptSessionIds: ReadonlySet<string>,
): boolean {
  return filterArchiveSessions({
    sessions: [session],
    filters,
    locationNames,
    transcriptSessionIds,
  }).length === 1;
}

type LocalReconciliation = "match" | "exclude" | "revalidate";

function liveRevalidationKey(session: SessionView, filters: ArchiveBrowserFilters): string {
  return JSON.stringify([
    session.updatedAt,
    archiveSessionType(session),
    filters.query.trim(),
    filters.scope,
    filters.project,
    filters.location,
    filters.agent,
    filters.archive,
    filters.lifecycle,
    filters.type,
  ]);
}

/** Search misses are not authoritative: the server also searches resolved metadata and transcript
 * text that a websocket upsert does not carry. Scope misses are safe to remove immediately. */
function reconcileLocally(
  session: SessionView,
  filters: ArchiveBrowserFilters,
  locationNames: ReadonlyMap<string, string>,
  transcriptSessionIds: ReadonlySet<string>,
): LocalReconciliation {
  if (locallyMatches(session, filters, locationNames, transcriptSessionIds)) return "match";
  // The archive endpoint resolves a Project Location through its database join. A session upsert
  // carries only the Location id, so websocket and Project snapshot ordering can temporarily leave
  // the client unable to reproduce that facet value. Preserve the server row until one bounded
  // refresh unless another locally authoritative scope filter already excludes it.
  const projectLocationId = session.projectLocationId;
  const unresolvedLocation = filters.location !== null && (
    (projectLocationId != null && !locationNames.has(projectLocationId)) ||
    (projectLocationId == null && session.workspaceId != null && session.workspaceName == null)
  );
  if (unresolvedLocation && locallyMatches(
    session,
    { ...filters, query: "", location: null },
    locationNames,
    transcriptSessionIds,
  )) return "revalidate";
  return locallyMatches(session, { ...filters, query: "" }, locationNames, transcriptSessionIds)
    ? "revalidate"
    : "exclude";
}

export function ArchivedSessionsView({ restoreBrowse = false, initialSearch }: { restoreBrowse?: boolean; initialSearch?: string }) {
  const api = useApi();
  const instanceScope = useInstanceScope();
  const { confirm, showToast, showUndo } = useFeedback();
  const { dispatch, loadSession, navigate } = useStoreActions();
  const liveSessions = useStoreSelector((state) => state.sessions);
  const projects = useStoreSelector((state) => state.projects);
  const conn = useStoreSelector((state) => state.conn);
  const runners = useStoreSelector((state) => state.runners);
  const refreshCatalogRef = useRef<() => Promise<unknown>>(async () => {});
  const liveRevalidationTimerRef = useRef<number | null>(null);
  const revalidatedLiveVersionsRef = useRef(new Map<string, string>());
  const stopFailureRecoverySupported = useStoreSelector((state) => state.stopFailureRecoverySupported);
  const unarchiveAndRestartSupported = useStoreSelector((state) => state.unarchiveAndRestartSupported);
  const deletedSessionIdsRef = useRef(new Set<string>());
  const liveSessionsRef = useRef(liveSessions);
  const previousLiveSessionsRef = useRef(liveSessions);
  const requestSequenceRef = useRef(0);
  liveSessionsRef.current = liveSessions;

  const [catalog, setCatalog] = useState(() => new Map<string, SessionView>());
  const hasBeenOnlineRef = useRef(false);
  const connectionLostRef = useRef(false);
  const revalidateAfterLoadRef = useRef(false);
  // An initial search from navigation takes precedence over restored browse history.
  const [restored] = useState(() => restoreBrowse && initialSearch === undefined ? readArchiveBrowse() : null);
  const restorePositionRef = useRef(restored);
  const sectionRef = useRef<HTMLElement>(null);
  const lastRowRef = useRef(restored?.rowId ?? null);
  const [pageChanged, setPageChanged] = useState(false);
  const [filters, setFilters] = useState(() => restored?.filters ?? { ...DEFAULT_FILTERS, query: initialSearch ?? "" });
  const [sort, setSort] = useState(restored?.sort ?? DEFAULT_ARCHIVE_SESSION_SORT);
  const [loadedSort, setLoadedSort] = useState(sort);
  const [queryInput, setQueryInput] = useState(() => restored?.filters.query ?? initialSearch ?? "");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const focusResultQueryRef = useRef<string | null>(null);
  const filtersDoneRef = useRef<HTMLButtonElement>(null);
  const [page, setPage] = useState(restored?.page ?? 1);
  const [cursors, setCursors] = useState<Array<string | null>>(restored?.cursors ?? [null]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  // The server owns the total. Track the off-page portion so locally removed rows also
  // disappear from the displayed count.
  const [offPageCount, setOffPageCount] = useState<number | null>(null);
  const [facets, setFacets] = useState<ArchiveSessionFacets>({ projects: [], locations: [], agents: [], types: {} });
  const [pageMetadata, setPageMetadata] = useState<Record<string, ArchiveSessionMetadata>>({});
  const [matchSources, setMatchSources] = useState<Record<string, ArchiveSessionMatchSource[]>>({});
  const [exactIdMatch, setExactIdMatch] = useState<ArchiveExactIdMatch | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState(false);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const [showSkeleton, setShowSkeleton] = useState(false);
  const [busyIds, setBusyIds] = useState(() => new Set<string>());
  const [transcriptHits, setTranscriptHits] = useState(() => new Map<string, string>());
  const locationNames = useMemo(() => new Map(
    [...projects.values()].flatMap((project) => project.locations.map((location) => [location.id, location.name] as const)),
  ), [projects]);
  const locationNamesRef = useRef(locationNames);
  locationNamesRef.current = locationNames;

  // The device token the listed page was read with. Pairing again leaves its rows on screen until the
  // next person's page arrives.
  const pageCredentialRef = useRef<string | null>(null);
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const requestKey = JSON.stringify([filters, sort, page, cursors[page - 1] ?? null]);
  const refreshCatalog = useCallback(async () => {
    const requestSequence = ++requestSequenceRef.current;
    const credential = deviceToken();
    const replacement = loadedKeyRef.current !== requestKey;
    setLoading(true);
    setError(null);
    setRefreshError(false);
    try {
      const response = await api.archiveSessionPage({
        cursor: cursors[page - 1] ?? undefined,
        project: filters.project ?? undefined,
        location: filters.location ?? undefined,
        agent: filters.agent ?? undefined,
        archive: filters.archive,
        lifecycle: filters.lifecycle,
        type: filters.type,
        scope: filters.scope,
        sort,
        q: filters.query.trim() || undefined,
      });
      if (requestSequence !== requestSequenceRef.current) return;
      const responseSessions = new Map(response.sessions.map((session) => [session.id, session]));
      const next = new Map(responseSessions);
      const transcriptSessionIds = new Set(response.matchSources
        ? Object.entries(response.matchSources).filter(([, sources]) => sources.includes("transcript")).map(([id]) => id)
        : Object.keys(response.snippets));
      const exact = response.exactIdMatch;
      const liveExact = exact && liveSessionsRef.current.get(exact.session.id);
      if (exact && liveExact && liveExact.updatedAt > exact.session.updatedAt) {
        const key = liveRevalidationKey(liveExact, filters);
        if (revalidatedLiveVersionsRef.current.get(liveExact.id) !== key) {
          revalidatedLiveVersionsRef.current.set(liveExact.id, key);
          revalidateAfterLoadRef.current = true;
        }
      }
      for (const session of liveSessionsRef.current.values()) {
        const responseSession = responseSessions.get(session.id);
        if (responseSession === undefined || session.updatedAt <= responseSession.updatedAt) continue;
        const reconciliation = reconcileLocally(session, filters, locationNamesRef.current, transcriptSessionIds);
        if (reconciliation !== "exclude") {
          next.set(session.id, session);
        } else {
          next.delete(session.id);
        }
        const revalidationKey = liveRevalidationKey(session, filters);
        if ((reconciliation === "revalidate" || archiveSessionType(session) !== archiveSessionType(responseSession)) &&
            revalidatedLiveVersionsRef.current.get(session.id) !== revalidationKey) {
          revalidatedLiveVersionsRef.current.set(session.id, revalidationKey);
          revalidateAfterLoadRef.current = true;
        }
      }
      for (const sessionId of deletedSessionIdsRef.current) {
        next.delete(sessionId);
      }
      pageCredentialRef.current = credential;
      setCatalog(next);
      setLoadedSort(sort);
      setOffPageCount(typeof response.totalCount === "number"
        ? Math.max(0, response.totalCount - response.sessions.length)
        : null);
      setTranscriptHits(new Map(Object.entries(response.snippets)));
      setPageMetadata(response.metadata);
      setMatchSources(response.matchSources ?? {});
      setExactIdMatch(exact && !deletedSessionIdsRef.current.has(exact.session.id) ? exact : null);
      setNextCursor(response.nextCursor);
      setFacets(response.facets);
      loadedKeyRef.current = requestKey;
      setLoadedKey(requestKey);
      setError(null);
    } catch (cause) {
      if (requestSequence !== requestSequenceRef.current) return;
      if (restorePositionRef.current && page > 1 && cause instanceof ApiError && cause.status === 400) {
        restorePositionRef.current = null;
        const scroller = sectionRef.current?.closest(".main-body");
        if (scroller) scroller.scrollTop = 0;
        setPageChanged(true);
        setPage(1);
        setCursors([null]);
        setError(null);
        return;
      }
      if (!replacement && catalogRef.current.size > 0) setRefreshError(true);
      else {
        setCatalog(new Map());
        setExactIdMatch(null);
        setNextCursor(null);
        setError((cause as Error).message);
      }
      return false;
    } finally {
      if (requestSequence === requestSequenceRef.current) setLoading(false);
    }
  }, [api, cursors, filters, page, requestKey, sort]);
  refreshCatalogRef.current = refreshCatalog;

  const saveBrowse = useCallback((rowId = lastRowRef.current) => {
    lastRowRef.current = rowId;
    writeArchiveBrowse({ filters, sort, page, cursors,
      scrollTop: sectionRef.current?.closest(".main-body")?.scrollTop ?? 0, rowId });
  }, [filters, sort, page, cursors]);
  useEffect(() => {
    if (!restorePositionRef.current) saveBrowse();
    const scroller = sectionRef.current?.closest(".main-body");
    let timer: number | undefined;
    const onScroll = () => {
      if (restorePositionRef.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { timer = undefined; saveBrowse(); }, 200);
    };
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller?.removeEventListener("scroll", onScroll);
      window.clearTimeout(timer);
    };
  }, [saveBrowse]);
  useEffect(() => {
    if (loading || error || !restorePositionRef.current) return;
    const context = restorePositionRef.current;
    restorePositionRef.current = null;
    const scroller = sectionRef.current?.closest(".main-body");
    if (scroller) scroller.scrollTop = context.scrollTop;
    const row = [...(sectionRef.current?.querySelectorAll<HTMLElement>("[data-archive-row]") ?? [])]
      .find((node) => node.dataset.archiveRow === context.rowId);
    row?.scrollIntoView?.({ block: "nearest" });
    if (window.matchMedia("(min-width: 761px) and (pointer: fine)").matches) row?.focus({ preventScroll: true });
    saveBrowse();
  }, [loading, error, saveBrowse]);

  const scheduleLiveRevalidation = useCallback(() => {
    if (liveRevalidationTimerRef.current !== null) return;
    liveRevalidationTimerRef.current = window.setTimeout(() => {
      liveRevalidationTimerRef.current = null;
      void refreshCatalogRef.current();
    }, 50);
  }, []);

  useEffect(() => { void refreshCatalog(); }, [refreshCatalog]);

  useEffect(() => {
    if (filters.query === queryInput) return;
    const timer = window.setTimeout(() => {
      setPageChanged(false);
      setFilters((current) => ({ ...current, query: queryInput }));
      setPage(1);
      setCursors([null]);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [filters.query, queryInput]);

  // Remove scope misses immediately. Let the server place any newly eligible rows against the
  // cursor fences, since the live inventory does not include the full archived catalog.
  useEffect(() => {
    const currentCatalog = catalogRef.current;
    const previousLive = previousLiveSessionsRef.current;
    previousLiveSessionsRef.current = liveSessions;
    const transcriptSessionIds = new Set([...transcriptHits.keys(),
      ...Object.entries(matchSources).filter(([, sources]) => sources.includes("transcript")).map(([id]) => id)]);
    const pageUpserts: Array<{ session: SessionView; reconciliation: LocalReconciliation }> = [];
    let needsRevalidation = false;
    if (exactIdMatch) {
      const id = exactIdMatch.session.id;
      const live = liveSessions.get(id);
      if (live ? live.updatedAt > exactIdMatch.session.updatedAt && live !== previousLive.get(id) : previousLive.has(id)) {
        needsRevalidation = true;
      }
    }
    for (const session of liveSessions.values()) {
      const catalogSession = currentCatalog.get(session.id);
      const previous = previousLive.get(session.id);
      const isPageUpsert = catalogSession !== undefined && session.updatedAt > catalogSession.updatedAt;
      const oldSession = catalogSession ?? previous;
      const changedType = oldSession !== undefined && archiveSessionType(session) !== archiveSessionType(oldSession);
      const possiblyEntered = !catalogSession && session !== previous &&
        (changedType || (!previous && session.archived && filters.type !== "all"));
      if (!isPageUpsert && !possiblyEntered) continue;
      const reconciliation = reconcileLocally(session, filters, locationNames, transcriptSessionIds);
      if (isPageUpsert) pageUpserts.push({ session, reconciliation });
      const refresh = isPageUpsert ? (changedType || reconciliation !== "match") : reconciliation !== "exclude";
      if (!refresh) continue;
      const revalidationKey = liveRevalidationKey(session, filters);
      if (revalidatedLiveVersionsRef.current.get(session.id) === revalidationKey) continue;
      revalidatedLiveVersionsRef.current.set(session.id, revalidationKey);
      needsRevalidation = true;
    }
    setCatalog((current) => {
      const next = new Map(current);
      let changed = false;
      for (const { session, reconciliation } of pageUpserts) {
        if (reconciliation === "exclude") {
          changed = next.delete(session.id) || changed;
        } else if (next.get(session.id) !== session) {
          next.set(session.id, session);
          changed = true;
        }
      }
      for (const sessionId of deletedSessionIdsRef.current) {
        changed = next.delete(sessionId) || changed;
      }
      return changed ? next : current;
    });
    if (pageUpserts.length > 0) {
      setPageMetadata((current) => {
        const next = { ...current };
        for (const { session, reconciliation } of pageUpserts) {
          if (reconciliation === "match") {
            next[session.id] = archiveSessionMetadata(session, locationNames);
          }
        }
        return next;
      });
    }
    if (needsRevalidation) scheduleLiveRevalidation();
  }, [exactIdMatch, filters, liveSessions, locationNames, matchSources, scheduleLiveRevalidation, transcriptHits]);

  useEffect(() => () => {
    if (liveRevalidationTimerRef.current !== null) {
      window.clearTimeout(liveRevalidationTimerRef.current);
      liveRevalidationTimerRef.current = null;
    }
  }, []);

  // Deletions of rows that have not emitted an upsert on this socket cannot be identified by the
  // live snapshot (which omits archives). Revalidate when a client returns to the tab or reconnects.
  useEffect(() => {
    const revalidate = () => {
      if (document.visibilityState === "visible") void refreshCatalog();
    };
    document.addEventListener("visibilitychange", revalidate);
    return () => document.removeEventListener("visibilitychange", revalidate);
  }, [refreshCatalog]);
  useRefreshLoader(refreshCatalog);
  useEffect(() => {
    if (conn === "offline" || conn === "unauthorized") {
      connectionLostRef.current = true;
      return;
    }
    if (conn === "connecting") {
      if (hasBeenOnlineRef.current) connectionLostRef.current = true;
      return;
    }
    if (!hasBeenOnlineRef.current) {
      hasBeenOnlineRef.current = true;
    }
    if (!connectionLostRef.current) return;
    connectionLostRef.current = false;
    if (loading) revalidateAfterLoadRef.current = true;
    else {
      revalidateAfterLoadRef.current = false;
      void refreshCatalog();
    }
  }, [conn, loading, refreshCatalog]);
  useEffect(() => {
    if (loading || conn !== "online" || !revalidateAfterLoadRef.current) return;
    revalidateAfterLoadRef.current = false;
    void refreshCatalog();
  }, [conn, loading, refreshCatalog]);

  const pageSessions = useMemo(() => [...catalog.values()]
    .sort((left, right) => stableArchiveOrder(left, right, loadedSort)), [catalog, loadedSort]);
  const hasActiveFilters = Boolean(queryInput.trim()) || filters.project !== null || filters.location !== null ||
    filters.agent !== null || filters.lifecycle !== "all" || filters.type !== "all" || filters.archive !== "archived";
  const offline = conn === "offline" || conn === "unauthorized" || (conn === "connecting" && hasBeenOnlineRef.current);
  // Mark rows as stale immediately, including the search debounce interval.
  const replacing = loadedKey !== null && (loadedKey !== requestKey || queryInput !== filters.query);
  const pending = !error && (replacing || loading && (loadedKey === null || pageSessions.length === 0));
  const directMatch = !offline && !replacing ? exactIdMatch : null;
  const listSessions = directMatch ? pageSessions.filter((session) => session.id !== directMatch.session.id) : pageSessions;
  const mentions = directMatch && listSessions.some(({ id }) => matchSources[id]?.includes("transcript"));
  const noMatches = !offline && !pending && !error && !directMatch && pageSessions.length === 0 && hasActiveFilters;
  const focusFirstResult = useCallback(() => {
    sectionRef.current?.querySelector<HTMLElement>("[data-archive-row]")?.focus();
  }, []);
  useEffect(() => {
    if (pending || focusResultQueryRef.current === null) return;
    const query = focusResultQueryRef.current;
    focusResultQueryRef.current = null;
    if (!offline && !error && query === queryInput && document.activeElement === searchRef.current) {
      focusFirstResult();
    }
  }, [error, focusFirstResult, offline, pending, queryInput]);
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !matchesShortcut(event, "focus-inbox-search") ||
          shortcutLayerActive(document, false, event)) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    // Handle the local shortcut before App's window listener can navigate to Sessions.
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, []);
  useEffect(() => {
    setShowSkeleton(false);
    if (!pending || pageSessions.length > 0 || offline) return;
    const timer = window.setTimeout(() => setShowSkeleton(true), 300);
    return () => window.clearTimeout(timer);
  }, [pending, pageSessions.length, offline]);

  const changeFilter = <K extends keyof ArchiveBrowserFilters>(key: K, value: ArchiveBrowserFilters[K], search?: string) => {
    restorePositionRef.current = null;
    setPageChanged(false);
    setFilters((current) => ({ ...current, query: search ?? current.query, [key]: value }));
    setPage(1);
    setCursors([null]);
  };
  const changeSort = (value: ArchiveSessionSort) => {
    if (value === sort) return;
    restorePositionRef.current = null;
    setPageChanged(false);
    setSort(value);
    setPage(1);
    setCursors([null]);
  };
  const editSearch = (value: string) => {
    focusResultQueryRef.current = null;
    restorePositionRef.current = null;
    setQueryInput(value);
  };

  const searchScope = archiveSessionSearch(queryInput, filters.scope).scope;
  const queryWithoutIdPrefix = queryInput.replace(/^\s*id:\s*/i, "");
  const changeScope = (value: ArchiveSessionSearchScope) => {
    // A deliberate selection can override the inline shortcut without discarding its value.
    setQueryInput(queryWithoutIdPrefix);
    changeFilter("scope", value, queryWithoutIdPrefix);
  };
  const appliedFilters = [
    { key: "project" as const, label: "Project", value: filters.project },
    { key: "location" as const, label: "Location", value: filters.location },
    { key: "agent" as const, label: "Agent", value: filters.agent },
    { key: "lifecycle" as const, label: "Status", value: filters.lifecycle === "all" ? null : canonicalLifecycleLabel(filters.lifecycle) },
    { key: "type" as const, label: "Type", value: filters.type === "all" ? null : ARCHIVE_SESSION_TYPE_LABELS[filters.type] },
    { key: "archive" as const, label: "Show", value: filters.archive === "archived" ? null : filters.archive === "all" ? "All" : "Not Archived" },
    { key: "scope" as const, label: "Scope", value: searchScope === "all" ? null : SCOPE_OPTIONS.find((option) => option.value === searchScope)!.label },
  ].filter((filter) => filter.value !== null);
  const resetFilters = (
    archive: ArchiveBrowserFilters["archive"],
    scope = filters.scope,
    query = queryInput,
  ) => {
    restorePositionRef.current = null;
    setPageChanged(false);
    // The Clear Filters button disappears with the last chip; leave focus on a durable control.
    if (filtersOpen) filtersDoneRef.current?.focus();
    else searchRef.current?.focus();
    setQueryInput(query);
    setFilters({ ...DEFAULT_FILTERS, query, scope, archive });
    setPage(1); setCursors([null]);
  };
  const clearFilters = () => resetFilters(DEFAULT_FILTERS.archive, DEFAULT_FILTERS.scope, queryWithoutIdPrefix);
  const scopeField = (toolbar: boolean) => (
    <Select label="Scope" className={toolbar ? "archive-search-scope archive-toolbar-scope" : "archive-search-scope"}
      value={searchScope} options={SCOPE_OPTIONS} menuWidth={toolbar ? 205 : undefined}
      triggerLabel={toolbar && searchScope === "all" ? "Scope" : undefined}
      triggerClassName={toolbar ? `filter-btn${searchScope !== "all" ? " is-set" : ""}` : undefined}
      onChange={changeScope} />
  );
  const openArchiveSession = (session: SessionView) => {
    saveBrowse(session.id);
    loadSession(session, pageCredentialRef.current);
    navigate({ name: "session", id: session.id });
  };
  const copySessionId = async (id: string) => {
    const trigger = document.activeElement;
    const copied = await writeClipboardText(id, () => Boolean(sectionRef.current) && document.activeElement === trigger);
    if (copied === null) return;
    if (document.activeElement === document.body && trigger instanceof HTMLElement) trigger.focus();
    if (copied) showToast("Session ID copied.");
    else showToast("Couldn't copy the session ID.", { tone: "error" });
  };
  const showSegments = <SegmentedControl label="Show" value={filters.archive}
    options={[{ value: "archived", label: "Archived" }, { value: "unarchived", label: "Not Archived" }, { value: "all", label: "All" }]}
    onChange={(value) => changeFilter("archive", value)} />;
  const typeCounts = facets.types;
  const typeOptions: SelectOption<ArchiveSessionTypeFilter>[] = [
    { value: "all", label: "All Types", count: typeCounts ? Object.values(typeCounts).reduce((sum, count) => sum + count, 0) : undefined },
    ...TYPE_OPTIONS.filter(([value]) => value !== "assistant" || typeCounts?.assistant !== undefined)
      .map(([value, label]) => ({
        value, label, count: typeCounts ? typeCounts[value] ?? 0 : undefined,
        swatch: value === "orchestrator" ? <OrchestratorIcon size={14} aria-hidden="true" />
          : value === "review" ? <ReviewSessionIcon size={14} aria-hidden="true" /> : undefined,
      })),
  ];
  // Preserve the selected value for back/forward and for a filter whose last row was removed.
  const selectedTypeLabel = filters.type === "all" ? undefined : ARCHIVE_SESSION_TYPE_LABELS[filters.type];
  const filterFields = (toolbar: boolean) => <>
    {(["project", "location", "agent"] as const).map((key) => {
      const label = { project: "Project", location: "Location", agent: "Agent" }[key];
      const values = facets[`${key}s`];
      // Keep a selected value available even if a refreshed facet list no longer contains it.
      const choices = filters[key] !== null && !values.includes(filters[key]) ? [filters[key], ...values] : values;
      return <div key={key} className={toolbar ? undefined : "field"}>
        {!toolbar && <span>{label}</span>}
        <Select label={label} value={filters[key] === null ? "all" : facetValue(filters[key])}
          options={[{ value: "all", label: `All ${label}s` }, ...choices.map((value) => ({ value: facetValue(value), label: value }))]}
          searchable={values.length > 12} noun={`${key}s`}
          triggerLabel={toolbar ? label : undefined}
          triggerClassName={toolbar ? `filter-btn${filters[key] !== null ? " is-set" : ""}` : undefined}
          onChange={(value) => changeFilter(key, value === "all" ? null : facetName(value))} />
      </div>;
    })}
    <div className={toolbar ? undefined : "field"}>
      {!toolbar && <span>Status</span>}
      <Select label="Status" value={filters.lifecycle}
        options={[{ value: "all", label: "Any Status" }, ...SESSION_LIFECYCLE_STATES.map((value) => ({ value, label: canonicalLifecycleLabel(value) }))]}
        searchable={SESSION_LIFECYCLE_STATES.length > 12}
        triggerLabel={toolbar ? "Status" : undefined}
        triggerClassName={toolbar ? `filter-btn${filters.lifecycle !== "all" ? " is-set" : ""}` : undefined}
        onChange={(value) => changeFilter("lifecycle", value)} />
    </div>
    <div className={toolbar ? undefined : "field"}>
      {!toolbar && <span>Type</span>}
      <Select label="Type" value={filters.type} options={typeOptions}
        placeholder={selectedTypeLabel}
        triggerLabel={toolbar ? "Type" : undefined}
        triggerClassName={`filter-btn${filters.type !== "all" ? " is-set" : ""}`}
        onChange={(value) => changeFilter("type", value)} />
    </div>
  </>;
  const sortField = (toolbar: boolean) => (
    <div className={toolbar ? "archive-sort" : "field"}>
      <span className="field-label">Sort</span>
      <Select label="Sort" value={sort} options={SORT_OPTIONS} onChange={changeSort} />
    </div>
  );
  const searchingStatus = "Searching…";
  const reconnectingStatus = "Reconnecting…";
  const count = (offPageCount ?? 0) + pageSessions.length;
  const firstResult = (page - 1) * ARCHIVE_SESSION_PAGE_SIZE + 1;
  const lastResult = firstResult + pageSessions.length - 1;
  const countLabel = `${count.toLocaleString()} session${count === 1 ? "" : "s"}`;
  const resultSummary = offline ? (pageSessions.length > 0 ? reconnectingStatus : "") : pending ? (pageSessions.length > 0 ? searchingStatus : "") : error ? ""
    : directMatch && count === 0 ? ""
    : (page > 1 || nextCursor) && offPageCount === null ? `Page ${page}`
    : (page > 1 || nextCursor) && pageSessions.length > 0
      ? `${countLabel} · Showing ${firstResult.toLocaleString()}–${lastResult.toLocaleString()}`
      : `${countLabel}${filters.query.trim() ? ` ${count === 1 ? "matches" : "match"} “${filters.query.trim()}”` : ""}`;

  const setBusy = (id: string, value: boolean) => {
    setBusyIds((current) => {
      const next = new Set(current);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const updateSession = (session: SessionView) => {
    const reconciliation = reconcileLocally(
      session,
      filters,
      locationNames,
      new Set(transcriptHits.keys()),
    );
    setCatalog((current) => {
      // A mutation may finish after a replacement discarded this bounded page. Only the
      // archive endpoint can establish membership in the new page or search.
      if (!current.has(session.id)) return current;
      const next = mergeArchiveSessionCatalog(current, [session]);
      if (reconciliation === "exclude") next.delete(session.id);
      return next;
    });
    if (catalogRef.current.has(session.id) && reconciliation === "revalidate") scheduleLiveRevalidation();
    loadSession(session);
  };

  const unarchive = async (session: SessionView) => {
    setBusy(session.id, true);
    try {
      updateSession(await api.setArchived(session.id, false));
      showUndo("Session restored.", async () => {
        const restored = await api.setArchived(session.id, true);
        loadSession(restored);
        await refreshCatalogRef.current();
      });
    } catch (cause) {
      showToast(`Couldn't unarchive “${session.title || session.id}”.`, { tone: "error", detail: (cause as Error).message });
    } finally {
      setBusy(session.id, false);
    }
  };

  // No Undo: the session is running again, and re-archiving it without a Stop would hide live work.
  const unarchiveAndRestart = async (session: SessionView) => {
    setBusy(session.id, true);
    try {
      const restarted = await api.unarchiveAndRestart(session.id);
      updateSession(restarted);
      showToast("Session restored and restarting.");
      saveBrowse(restarted.id);
      navigate({ name: "session", id: restarted.id });
    } catch (cause) {
      const failure = unarchiveAndRestartFailureMessage(cause);
      showToast(failure.ambiguous ? failure.message : `Couldn't unarchive “${session.title || session.id}”.`, {
        tone: "error", detail: (cause as Error).message,
      });
      if (failure.ambiguous) void refreshCatalogRef.current();
    } finally {
      setBusy(session.id, false);
    }
  };

  const retryStop = async (session: SessionView) => {
    setBusy(session.id, true);
    try {
      const updated = session.archiveStatus === "stop_failed" || stopFailureRecoverySupported
        ? await api.retryStop(session.id)
        : await api.setArchived(session.id, true);
      updateSession(updated);
      showToast("Stop retry requested.");
    } catch (cause) {
      showToast(`Couldn't retry the stop for “${session.title || session.id}”.`, { tone: "error", detail: (cause as Error).message });
    } finally {
      setBusy(session.id, false);
    }
  };

  const stop = async (session: SessionView, back?: ConfirmBack) => {
    // The live copy carries the runner's queue, which the archive page's REST rows can lack (a steer
    // converted to a queued prompt exists only on the runner), and it is what the session header counts.
    const queued = (liveSessionsRef.current.get(session.id) ?? session).queued;
    const approved = await confirm({
      title: "Stop Session",
      message: stopArchivedSessionMessage(session.title, pendingQueuedPromptCount(queued), session.archived),
      back,
      confirmLabel: "Stop Session",
      tone: "danger",
    });
    if (!approved) return;
    setBusy(session.id, true);
    try {
      updateSession(await api.stop(session.id));
      showToast("Session stopped.");
    } catch (cause) {
      showToast(`Couldn't stop “${session.title || session.id}”.`, { tone: "error", detail: (cause as Error).message });
    } finally {
      setBusy(session.id, false);
    }
  };

  const deleteSession = async (session: SessionView, back?: ConfirmBack) => {
    const approved = await confirm({
      title: "Delete Session",
      message: deleteSessionMessage(session.title),
      back,
      confirmLabel: "Delete Session",
      tone: "danger",
    });
    if (!approved) return;
    setBusy(session.id, true);
    try {
      await api.deleteSession(session.id);
      removeFromInstanceKeySet(SESSION_PIN_KEY, instanceScope, session.id);
      void discardComposerDraft(session.id, instanceScope);
      deletedSessionIdsRef.current.add(session.id);
      setCatalog((current) => {
        const next = new Map(current);
        next.delete(session.id);
        return next;
      });
      dispatch({ type: "msg", msg: { type: "session_removed", sessionId: session.id } });
      showToast("Session deleted.");
    } catch (cause) {
      showToast(`Couldn't delete “${session.title || session.id}”.`, { tone: "error", detail: (cause as Error).message });
    } finally {
      setBusy(session.id, false);
    }
  };

  return (
    <section ref={sectionRef} className="page archive-view" aria-labelledby="page-title">
      <PageHeader title={destination("archived").name} description={destination("archived").description} />
      <div className="archive-tools">
        <div className="toolbar">
          <div className="archive-query">
            <SearchIcon size={16} aria-hidden="true" />
            <input ref={searchRef} type="search" aria-label="Search Sessions" aria-keyshortcuts="/" value={queryInput}
              title="Searches session titles, IDs, metadata, and transcripts."
              placeholder="Titles, IDs, metadata, transcripts"
              onChange={(event) => editSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape" && queryInput) {
                  event.preventDefault();
                  editSearch("");
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  if (pending) focusResultQueryRef.current = queryInput;
                  else if (!offline && !error) focusFirstResult();
                }
              }} />
            <kbd aria-hidden="true">/</kbd>
            {queryInput && <button type="button" className="icon-btn" aria-label="Clear Search" title="Clear Search"
              onClick={() => { editSearch(""); searchRef.current?.focus(); }}><CloseIcon size={14} /></button>}
          </div>
          {scopeField(true)}
          <div className="archive-show"><span className="field-label">Show</span>{showSegments}</div>
          <div className="archive-sheet-trigger"><FilterButton applied={appliedFilters.length}
            expanded={filtersOpen} onClick={() => setFiltersOpen(true)} /></div>
        </div>
        <div className="toolbar archive-desktop-facets">
          {filterFields(true)}
          {sortField(true)}
        </div>
      </div>
      {appliedFilters.length > 0 && <div className="chips" aria-label="Applied Filters">
        {appliedFilters.map(({ key, label, value }) => <button type="button" className="chip" key={key}
          aria-label={`Remove ${label}: ${value}`}
          onClick={() => {
            searchRef.current?.focus();
            if (key === "scope") changeScope(DEFAULT_FILTERS.scope);
            else changeFilter(key, DEFAULT_FILTERS[key]);
          }}>
          <span>{label}: {value}</span> <CloseIcon size={14} />
        </button>)}
        {!noMatches && <button type="button" className="btn ghost sm" onClick={clearFilters}>Clear Filters</button>}
      </div>}
      {filtersOpen && <Modal title="Filters" size="sm" onClose={() => setFiltersOpen(false)}
        tertiary={appliedFilters.length > 0 ? <button type="button" className="btn ghost sm" onClick={clearFilters}>Clear Filters</button> : undefined}
        footer={<button ref={filtersDoneRef} type="button" className="btn primary" onClick={() => setFiltersOpen(false)}>Done</button>}>
        <p role="status" aria-live="polite" aria-atomic="true">{resultSummary}</p>
        <div className="archive-sheet-show field"><span>Show</span>{showSegments}</div>
        <div className="archive-sheet-scope field"><span>Scope</span>{scopeField(false)}</div>
        {filterFields(false)}
        {sortField(false)}
      </Modal>}

      <div role={filtersOpen ? undefined : "status"} aria-live={filtersOpen ? undefined : "polite"} aria-atomic="true">
        {resultSummary && <div className="count">{resultSummary}</div>}
      </div>
      {pageChanged && <Notice tone="neutral" compact role="status">That page changed. Showing page 1.</Notice>}

      {refreshError && !offline && !pending && pageSessions.length > 0 && (
        <Notice tone="warning" compact
          actions={<button className="btn sm" type="button" onClick={() => void refreshCatalog()}>Retry</button>}>
          Couldn't refresh archived sessions. Showing the last results.
        </Notice>
      )}
      <div role="region" aria-label="Archived Session Results" aria-busy={pending}>
      {directMatch && <section className="surface archive-direct" aria-label="Direct Session Match">
        <h2>Direct Session Match</h2>
        <div className="archive-direct-details">
          <strong>{directMatch.session.title || directMatch.session.id}</strong>
          <code>{directMatch.session.id}</code>
          <span>{directMatch.metadata.project} · {directMatch.metadata.agent}</span>
        </div>
        {!directMatch.matchesFilters && <p>{`Excluded by ${directMatch.excludedBy.map((key) => {
          if (key === "archive") return `Show: ${filters.archive === "archived" ? "Archived" : "Not Archived"}`;
          const filter = appliedFilters.find((item) => item.key === key);
          return filter ? `${filter.label}: ${filter.value}` : key;
        }).join(", ")}.`}</p>}
        <div className="archive-direct-actions">
          <button type="button" className="btn" data-archive-row={directMatch.session.id}
            onClick={() => openArchiveSession(directMatch.session)}>Open Session</button>
          {!directMatch.matchesFilters && <button type="button" className="btn ghost"
            onClick={() => resetFilters("all")}>Reset Filters</button>}
          <button type="button" className="btn ghost" onClick={() => void copySessionId(directMatch.session.id)}>Copy Session ID</button>
        </div>
      </section>}
      {offline && pageSessions.length === 0 ? (
        <State variant="offline">Reconnecting…</State>
      ) : pending && pageSessions.length === 0 ? (
        showSkeleton && <>
          <div className="surface skeleton archive-skeleton" aria-hidden="true">
            {Array.from({ length: 5 }, (_, index) => <div className="row row-2 archive-skeleton-row" key={index}>
              <span className="skeleton-bar" /><span className="skeleton-bar" />
            </div>)}
          </div>
          <p role="status">Loading archived sessions…</p>
        </>
      ) : error ? (
        <State variant="error" title="Couldn't Load Archived Sessions"
          details={error}
          actions={<button className="btn sm" type="button" onClick={() => void refreshCatalog()}>Retry</button>}>
          Wollipog didn't answer. Your archived sessions are unchanged.
        </State>
      ) : listSessions.length === 0 && directMatch ? null : pageSessions.length === 0 ? (
        <State
          variant={hasActiveFilters ? "no-results" : "empty"}
          pageLevel={!hasActiveFilters}
          live={false}
          title={hasActiveFilters ? "No Matches" : `No ${destination("archived").name}`}
          headingLevel={2}
          icon={hasActiveFilters ? <SearchOffIcon /> : <ArchiveIcon />}
          actions={hasActiveFilters
            ? (appliedFilters.length > 0 && <button type="button" className="btn ghost sm" onClick={clearFilters}>Clear Filters</button>)
            : <button type="button" className="btn sm" onClick={() => navigate({ name: "inbox" })}>Go to Sessions</button>}
        >
          {hasActiveFilters
            ? `No archived sessions match${queryInput.trim() ? ` “${queryInput.trim()}”` : ""}${filters.project ? ` in ${filters.project}` : ""}${filters.location ? ` at ${filters.location}` : ""}${filters.agent ? ` with ${filters.agent}` : ""}${filters.lifecycle !== "all" ? ` with status ${canonicalLifecycleLabel(filters.lifecycle)}` : ""}${selectedTypeLabel ? ` with type ${selectedTypeLabel}` : ""}${filters.archive !== "archived" ? ` in ${filters.archive === "all" ? "All" : "Not Archived"}` : ""}.`
            : "Sessions you archive are kept here with their transcripts. Open one to read it, or restore it to keep working."}
        </State>
      ) : (
        <StaleContent stale={offline || replacing} className="surface archive-list">
          {mentions && <h2 className="archive-mentions">Mentioned in Transcripts</h2>}
          {listSessions.map((session) => {
            const metadata = pageMetadata[session.id] ?? archiveSessionMetadata(session, locationNames);
            const title = session.title || session.id;
            const sortTime = archiveSessionSortTime(session, loadedSort);
            const timestamp = formatRecordedTimestamp(sortTime);
            const snippet = transcriptHits.get(session.id);
            const target = { name: "session" as const, id: session.id };
            const openSession = () => openArchiveSession(session);
            const stopPending = session.archiveStatus === "stop_pending";
            const stopFailed = session.archiveStatus === "stop_failed";
            const showStop = stopPending || stopFailed || !isTerminal(session.status);
            const badge = stopFailed ? statusMeta("session", "stop_failed")
              : stopPending ? statusMeta("session", runners.get(session.runnerId)?.status === "offline" ? "stop_waiting_for_runner" : "stop_pending")
              : !session.archived ? statusMeta("session", session.status)
              : filters.archive === "all" ? statusMeta("session", "archived") : null;
            const restore: ArchiveRowAction | null = session.archived ? {
              label: sessionUnarchiveRestarts(session, unarchiveAndRestartSupported) ? "Unarchive and Restart" : "Unarchive",
              refusal: sessionCommandRefusal(session, "unarchive"),
              run: () => void (sessionUnarchiveRestarts(session, unarchiveAndRestartSupported) ? unarchiveAndRestart(session) : unarchive(session)),
            } : null;
            const retry: ArchiveRowAction = {
              label: "Retry Stop", refusal: sessionCommandRefusal(session, "stop"),
              description: stopFailed ? `The last stop attempt failed, so archiving is paused.${session.archiveOperation?.failure?.message ? ` ${session.archiveOperation.failure.message}` : ""}` : undefined,
              run: () => void retryStop(session),
            };
            const prunedDetail = session.historyPruned ? historyPrunedTitle(session.historyPruned) : undefined;
            const actions: ArchiveRowAction[] = [{ label: "Open Session", refusal: null, description: prunedDetail, run: openSession }];
            if (restore) actions.push(restore);
            if (stopPending || stopFailed) actions.push(retry);
            else if (showStop) actions.push({ label: "Stop Session…", refusal: sessionCommandRefusal(session, "stop"), run: (back) => void stop(session, back) });
            actions.push({ label: "Copy Session ID", refusal: null, run: () => void copySessionId(session.id) });
            if (session.archived) actions.push({ label: "Delete Session…", danger: true, refusal: sessionCommandRefusal(session, "delete"), run: (back) => void deleteSession(session, back) });
            return <div key={session.id} className={`row row-2 archive-item${snippet ? " has-snippet" : ""}`}
              data-archive-row={session.id}
              tabIndex={0} role="group" aria-label={title}
              onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || window.getSelection()?.toString()) return;
                if (!(event.target as HTMLElement).closest("a, button")) openSession();
              }}
              onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); openSession(); } }}>
              <div className="archive-item-content">
                <div className="archive-item-heading">
                  <a id={`archive-title-${session.id}`} href={viewPath(target)} title={title} tabIndex={-1} onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault(); openSession();
                  }}><SessionTypeIcon session={session} />{title}</a>
                  {badge && <span className="archive-item-badge"><StatusBadge meta={badge} /></span>}
                </div>
                {snippet && <div className="archive-item-snippet">Transcript: <HighlightedSnippet snippet={snippet} /></div>}
                <div className="archive-item-meta">
                  <span className="archive-project" title={metadata.project === metadata.location ? metadata.project : `${metadata.project} › ${metadata.location}`}><ProjectsIcon size={14} /> <span>{metadata.project}{metadata.project !== metadata.location && ` › ${metadata.location}`}</span></span>
                  <span className="archive-agent" title={metadata.agent}><BotIcon size={14} /><span>{metadata.agent}</span></span>
                  <code className={`archive-session-id${matchSources[session.id]?.includes("id") ? " is-match" : ""}`}
                    title={session.id}>{session.id}</code>
                  {prunedDetail && <span className="archive-history" role="img" aria-label="History Pruned" title={prunedDetail}><HistoryIcon size={14} /><span>History Pruned</span></span>}
                </div>
              </div>
              <time dateTime={timestamp?.dateTime} title={timestamp?.title}>{formatRecordedRelativeTime(sortTime)}</time>
              <ArchiveRowActions sessionId={session.id} title={title} actions={actions} inline={stopFailed ? retry : restore} busy={busyIds.has(session.id)} />
            </div>;
          })}
        </StaleContent>
      )}
      </div>

      {!error && !offline && (page > 1 || nextCursor) && (
        <nav className="archive-pager" aria-label="Archived Sessions Pagination">
          <button type="button" className="btn ghost sm" disabled={page <= 1 || loading} onClick={() => { setPageChanged(false); setPage((current) => current - 1); }}><ChevronLeftIcon size={14} />Previous</button>
          <span>Page {page}</span>
          <button type="button" className="btn ghost sm" disabled={!nextCursor || loading} onClick={() => {
            if (!nextCursor) return;
            setPageChanged(false);
            setCursors((current) => [...current.slice(0, page), nextCursor]);
            setPage((current) => current + 1);
          }}>Next<ChevronRightIcon size={14} /></button>
        </nav>
      )}
    </section>
  );
}

type ConfirmBack = { label: string; run: () => void };
interface ArchiveRowAction {
  label: string;
  refusal: string | null;
  description?: string;
  danger?: boolean;
  run: (back?: ConfirmBack) => void;
}

function ArchiveRowActions({ sessionId, title, actions, inline, busy }: {
  sessionId: string; title: string; actions: ArchiveRowAction[]; inline: ArchiveRowAction | null; busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const menu = useAccessibleMenu(open, setOpen, "archive-row-menu");
  const reasonId = `archive-refusal-${sessionId}`;
  const firstDanger = actions.findIndex((action) => action.danger);
  const choose = (action: ArchiveRowAction) => {
    menu.close(false);
    menu.triggerRef.current?.focus();
    action.run({ label: "Back to More Actions", run: () => setOpen(true) });
  };
  return <div className={`archive-item-actions${inline?.label === "Retry Stop" ? " retry-visible" : ""}`} onClick={(event) => event.stopPropagation()}>
    {inline && <button type="button" className="btn ghost sm archive-inline" disabled={busy || inline.refusal !== null} title={inline.refusal ?? undefined}
      aria-describedby={`archive-title-${sessionId}${inline.refusal ? ` ${reasonId}` : ""}`} onClick={() => inline.run()}>{inline.label}</button>}
    {inline?.refusal && <span id={reasonId} className="sr-only">{inline.refusal}</span>}
    <button ref={menu.triggerRef} type="button" className="icon-btn sm" disabled={busy} onClick={menu.toggle}
      onKeyDown={menu.onTriggerKeyDown} title="More Actions" aria-label={`More Actions for ${title}`}
      aria-haspopup="menu" aria-expanded={open} aria-controls={menu.menuId}><MoreHorizontalIcon /></button>
    {open && <MenuSurface surfaceRef={menu.menuRef} anchor={{ trigger: menu.triggerRef }} id={menu.menuId} label={title}
      align="end" onDismiss={() => menu.close(true)} onKeyDown={menu.onMenuKeyDown}>
      {actions.map((action, index) => <Fragment key={action.label}>
        {index === firstDanger && index > 0 && <MenuSeparator />}
        <MenuItem danger={action.danger} disabled={action.refusal !== null} description={action.refusal ?? action.description}
          onClick={() => choose(action)}>{action.label}</MenuItem>
      </Fragment>)}
    </MenuSurface>}
  </div>;
}
