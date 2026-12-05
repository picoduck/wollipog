import {
  ARCHIVE_SESSION_PAGE_SIZE, ARCHIVE_SESSION_TYPE_LABELS, archiveSessionSearch, archiveSessionSortTime,
  DEFAULT_ARCHIVE_SESSION_SORT, isArchiveSessionSearchScope, isArchiveSessionSort, isArchiveSessionTypeFilter,
  type ArchiveSessionExcludingFilter, type ArchiveSessionFacets, type ArchiveSessionMatchSource,
  type ArchiveSessionMetadata, type ArchiveSessionSearchScope, type ArchiveSessionSort,
  type ArchiveSessionType, type ArchiveSessionTypeFilter, type SessionStatus, type SessionView,
} from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { AuthPrincipal } from "./identity.js";
import { withCampaignWorkForResponse, withSessionCommandPermissions, withVisibleCampaignChildren } from "./session-command-permissions.js";

export { ARCHIVE_SESSION_PAGE_SIZE };

export interface ArchiveSessionPageQuery {
  cursor?: string;
  project?: string;
  location?: string;
  agent?: string;
  archive?: "archived" | "unarchived" | "all";
  lifecycle?: SessionStatus | "all";
  q?: string;
  sort?: ArchiveSessionSort;
  type?: ArchiveSessionTypeFilter;
  scope?: ArchiveSessionSearchScope;
}

export function parseArchiveSessionPageQuery(
  raw: Record<string, unknown>,
): ArchiveSessionPageQuery | { error: string } {
  const query: Record<string, string> = {};
  for (const key of ["cursor", "project", "location", "agent", "archive", "lifecycle", "q", "sort", "type", "scope"]) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return { error: `${key} must be specified at most once` };
    query[key] = value;
  }
  return query as ArchiveSessionPageQuery;
}

export interface ArchiveSessionPage {
  sessionIds: string[];
  snippets: Record<string, string>;
  metadata: Record<string, ArchiveSessionMetadata>;
  matchSources: Record<string, ArchiveSessionMatchSource[]>;
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
  facets: ArchiveSessionFacets;
}

export type ArchiveSessionCandidate = Pick<SessionView,
  "id" | "title" | "projectId" | "workspaceId" | "agentId" | "agentName" | "driver" |
  "archived" | "archiveStatus" | "status" | "createdAt" | "archivedAt"
> & {
  updatedAt?: number;
  projectName: string | null;
  locationName: string | null;
  type: ArchiveSessionType;
};

export interface ArchiveSessionCursor {
  version: 2;
  sort: ArchiveSessionSort;
  filterKey: string;
  anchorValue: number;
  anchorId: string;
  afterValue: number;
  afterId: string;
}

export interface ArchiveSessionCursorWindow {
  archive: "archived" | "unarchived" | "all";
  lifecycle: SessionStatus | "all";
  filterKey: string;
  cursor: ArchiveSessionCursor | null;
  sort: ArchiveSessionSort;
  type: ArchiveSessionTypeFilter;
  search: ReturnType<typeof archiveSessionSearch>;
}

const STATUSES = new Set<SessionStatus>([
  "queued", "starting", "running", "input_required", "idle", "completed", "failed", "stopped",
]);

function encodeCursor(cursor: ArchiveSessionCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeArchiveCursor(raw: string): ArchiveSessionCursor | null {
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as
      (Partial<Omit<ArchiveSessionCursor, "version">> & { version?: number; anchorCreatedAt?: number; afterCreatedAt?: number }) | null;
    if (!decoded) return null;
    // Version 1 used the same fences in created-date order.
    const value = decoded.version === 1 ? {
      version: 2, sort: "created_at", filterKey: decoded.filterKey,
      anchorValue: decoded.anchorCreatedAt, anchorId: decoded.anchorId,
      afterValue: decoded.afterCreatedAt, afterId: decoded.afterId,
    } : decoded;
    if (value.version !== 2 || !isArchiveSessionSort(value.sort) ||
        typeof value.filterKey !== "string" || value.filterKey.length > 2_048 ||
        !Number.isSafeInteger(value.anchorValue) || value.anchorValue! < 0 ||
        typeof value.anchorId !== "string" || !value.anchorId || value.anchorId.length > 512 ||
        !Number.isSafeInteger(value.afterValue) || value.afterValue! < 0 ||
        typeof value.afterId !== "string" || !value.afterId || value.afterId.length > 512) return null;
    return value as ArchiveSessionCursor;
  } catch {
    return null;
  }
}

function lifecycleSearchText(status: SessionStatus): string {
  if (status === "input_required") return "Awaiting Input\nInput Required";
  if (status === "idle") return "Awaiting Prompt\nIdle";
  return status.slice(0, 1).toLocaleUpperCase() + status.slice(1);
}

function metadata(session: ArchiveSessionCandidate): ArchiveSessionMetadata {
  const agent = session.driver === "codex-app-server"
    ? "Codex App Server"
    : session.driver === "codex"
      ? "Codex — Non-Interactive (codex exec)"
      : session.agentName ?? session.agentId ?? session.driver;
  return {
    project: session.projectName ?? (session.projectId ? "Unknown Project" : "No Project"),
    location: session.locationName ?? session.workspaceId ?? "No Location",
    agent,
  };
}

function excludedFilters(
  session: ArchiveSessionCandidate, query: ArchiveSessionPageQuery, window: ArchiveSessionCursorWindow,
): ArchiveSessionExcludingFilter[] {
  const excluded: ArchiveSessionExcludingFilter[] = [];
  const archived = session.archived || session.archiveStatus === "stop_pending" || session.archiveStatus === "stop_failed";
  if (window.archive !== "all" && archived !== (window.archive === "archived")) excluded.push("archive");
  if (window.lifecycle !== "all" && session.status !== window.lifecycle) excluded.push("lifecycle");
  if (window.type !== "all" && session.type !== window.type) excluded.push("type");
  const item = metadata(session);
  for (const key of ["project", "location", "agent"] as const) {
    if (query[key] && item[key] !== query[key]) excluded.push(key);
  }
  return excluded;
}

function searchSources(
  session: ArchiveSessionCandidate, { scope, text }: ArchiveSessionCursorWindow["search"], transcript: boolean,
): ArchiveSessionMatchSource[] {
  if (!text) return [];
  const query = text.toLowerCase();
  const includes = (value: string) => value.toLowerCase().includes(query);
  const sources: ArchiveSessionMatchSource[] = [];
  if (scope !== "transcripts" && includes(session.id)) sources.push("id");
  if (scope === "all" || scope === "metadata") {
    const item = metadata(session);
    const details = [item.project, item.location, item.agent, lifecycleSearchText(session.status),
      ARCHIVE_SESSION_TYPE_LABELS[session.type], session.archived ? "Archived" : "Not Archived"];
    if (includes(session.title)) sources.push("title");
    if (includes(details.join("\n")) ||
        (sources.length === 0 && includes([session.id, session.title, ...details].join("\n")))) sources.push("metadata");
  }
  if ((scope === "all" || scope === "transcripts") && transcript) sources.push("transcript");
  return sources;
}

function compareIds(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export function archiveSessionCursorWindow(
  query: ArchiveSessionPageQuery,
): ArchiveSessionCursorWindow | { error: string } {
  const archive = query.archive ?? "archived";
  const lifecycle = query.lifecycle ?? "all";
  const type = query.type ?? "all";
  const scope = query.scope ?? "all";
  if (!(["archived", "unarchived", "all"] as const).includes(archive)) {
    return { error: "archive filter is invalid" };
  }
  if (lifecycle !== "all" && !STATUSES.has(lifecycle)) return { error: "lifecycle filter is invalid" };
  if (!isArchiveSessionTypeFilter(type)) return { error: "type filter is invalid" };
  if (!isArchiveSessionSearchScope(scope)) return { error: "scope is invalid" };
  const sort = query.sort ?? DEFAULT_ARCHIVE_SESSION_SORT;
  if (!isArchiveSessionSort(sort)) return { error: "sort is invalid" };
  const cursor = query.cursor ? decodeArchiveCursor(query.cursor) : null;
  if (query.cursor && !cursor) return { error: "cursor is invalid" };
  const filters = {
    project: query.project ?? "",
    location: query.location ?? "",
    agent: query.agent ?? "",
    archive,
    lifecycle,
    q: (query.q ?? "").trim(),
  };
  const search = archiveSessionSearch(filters.q, scope);
  const filterKey = JSON.stringify({ ...filters, type, scope });
  // Pre-scope cursors used the raw All search. A full ID or an inline scope can change membership.
  const matchesLegacy = scope === "all" && search.scope === "all" && search.generatedId === undefined &&
    (cursor?.filterKey === JSON.stringify({ ...filters, type }) ||
      (type === "all" && cursor?.filterKey === JSON.stringify(filters)));
  if (cursor && cursor.filterKey !== filterKey && !matchesLegacy) return { error: "cursor does not match filters" };
  if (cursor && cursor.sort !== sort) return { error: "cursor does not match sort" };
  return { archive, lifecycle, filterKey, cursor, sort, type, search };
}

export function archiveSessionPage(input: {
  sessions: ArchiveSessionCandidate[];
  query: ArchiveSessionPageQuery;
  transcriptHits?: ReadonlyMap<string, string>;
}): ArchiveSessionPage | { error: string } {
  const window = archiveSessionCursorWindow(input.query);
  if ("error" in window) return window;
  const { cursor, filterKey, sort, search } = window;

  const time = (session: ArchiveSessionCandidate) => archiveSessionSortTime(session, sort);
  const ordered = [...input.sessions].sort((left, right) => time(right) - time(left) || compareIds(left.id, right.id));
  const anchor = cursor ?? (ordered[0] ? {
    version: 2 as const,
    sort,
    filterKey,
    anchorValue: time(ordered[0]),
    anchorId: ordered[0].id,
    afterValue: time(ordered[0]),
    afterId: ordered[0].id,
  } : null);
  const sources = new Map<string, ArchiveSessionMatchSource[]>();
  const types: ArchiveSessionFacets["types"] = {};
  const scoped: ArchiveSessionCandidate[] = [];
  for (const session of ordered) {
    if (session.type === "assistant") types.assistant ??= 0;
    const excluded = excludedFilters(session, input.query, window);
    if (excluded.some((filter) => filter !== "type")) continue;
    const matches = searchSources(session, search, input.transcriptHits?.has(session.id) ?? false);
    if (search.text && !matches.length) continue;
    types[session.type] = (types[session.type] ?? 0) + 1;
    if (excluded.length) continue;
    sources.set(session.id, matches);
    scoped.push(session);
  }
  const facets = {
    projects: [...new Set(ordered.map((session) => metadata(session).project))].sort(),
    locations: [...new Set(ordered.map((session) => metadata(session).location))].sort(),
    agents: [...new Set(ordered.map((session) => metadata(session).agent))].sort(),
    types,
  };
  const after = cursor ? scoped.filter((session) => {
    const value = time(session);
    return (value < cursor.anchorValue || (value === cursor.anchorValue && compareIds(session.id, cursor.anchorId) >= 0)) &&
      (value < cursor.afterValue || (value === cursor.afterValue && compareIds(session.id, cursor.afterId) > 0));
  }) : scoped;
  const sessions = after.slice(0, ARCHIVE_SESSION_PAGE_SIZE);
  const hasMore = after.length > sessions.length;
  const last = sessions.at(-1);
  const nextCursor = hasMore && anchor && last ? encodeCursor({
    ...anchor,
    filterKey,
    afterValue: time(last),
    afterId: last.id,
  }) : null;
  return {
    sessionIds: sessions.map((session) => session.id),
    snippets: Object.fromEntries(sessions.flatMap((session) => {
      const snippet = input.transcriptHits?.get(session.id);
      return snippet && sources.get(session.id)?.includes("transcript") ? [[session.id, snippet]] : [];
    })),
    metadata: Object.fromEntries(sessions.map((session) => [session.id, metadata(session)])),
    matchSources: Object.fromEntries(sessions.map((session) => [session.id, sources.get(session.id)!])),
    nextCursor,
    hasMore,
    totalCount: scoped.length,
    facets,
  };
}

export function readArchiveSessionPage(
  db: ControlPlaneDb, principal: AuthPrincipal | null, query: ArchiveSessionPageQuery, projectIds?: readonly string[],
) {
  const window = archiveSessionCursorWindow(query);
  if ("error" in window) return window;
  const candidates = principal
    ? db.archiveSessionCandidatePageForPrincipal(principal, query, projectIds)
    : { sessions: [], exactIdCandidate: null, transcriptSessionIds: [], totalCount: 0,
      facets: { projects: [], locations: [], agents: [], types: {} } };
  if ("error" in candidates) return candidates;
  const page = archiveSessionPage({
    sessions: candidates.sessions, query,
    transcriptHits: new Map(candidates.transcriptSessionIds.map((id) => [id, ""])),
  });
  if ("error" in page) return page;
  const sessions = page.sessionIds.flatMap((id) => {
    const session = db.getSession(id);
    return session ? [withSessionCommandPermissions(db, principal, session)] : [];
  });
  const snippetIds = sessions.filter(({ id }) => page.matchSources[id]?.includes("transcript")).map(({ id }) => id);
  const snippets = snippetIds.length
    ? Object.fromEntries(db.searchEvents(window.search.text, snippetIds.length, snippetIds).map((hit) => [hit.sessionId, hit.snippet]))
    : {};
  const candidate = candidates.exactIdCandidate;
  const exactSession = candidate && db.getSession(candidate.id);
  const excludedBy = candidate ? excludedFilters(candidate, query, window) : [];
  const { sessionIds: _sessionIds, ...pagination } = page;
  return {
    ...pagination,
    totalCount: candidates.totalCount,
    facets: candidates.facets,
    sessions,
    snippets,
    exactIdMatch: candidate && exactSession ? {
      // The usual response projection only visits top-level session values.
      session: withCampaignWorkForResponse(db, principal, withVisibleCampaignChildren(db, principal,
        withSessionCommandPermissions(db, principal, exactSession))) as SessionView,
      metadata: metadata(candidate),
      matchesFilters: excludedBy.length === 0,
      excludedBy,
    } : null,
  };
}
