import {
  ARCHIVE_SESSION_PAGE_SIZE, ARCHIVE_SESSION_TYPE_LABELS, archiveSessionSortTime,
  DEFAULT_ARCHIVE_SESSION_SORT, isArchiveSessionSort, isArchiveSessionTypeFilter,
  type ArchiveSessionFacets, type ArchiveSessionMetadata, type ArchiveSessionSort,
  type ArchiveSessionType, type ArchiveSessionTypeFilter, type SessionStatus, type SessionView,
} from "@wollipog/protocol";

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
}

export function parseArchiveSessionPageQuery(
  raw: Record<string, unknown>,
): ArchiveSessionPageQuery | { error: string } {
  const query: Record<string, string> = {};
  for (const key of ["cursor", "project", "location", "agent", "archive", "lifecycle", "q", "sort", "type"]) {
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

function compareIds(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export function archiveSessionCursorWindow(
  query: ArchiveSessionPageQuery,
): ArchiveSessionCursorWindow | { error: string } {
  const archive = query.archive ?? "archived";
  const lifecycle = query.lifecycle ?? "all";
  const type = query.type ?? "all";
  if (!(["archived", "unarchived", "all"] as const).includes(archive)) {
    return { error: "archive filter is invalid" };
  }
  if (lifecycle !== "all" && !STATUSES.has(lifecycle)) return { error: "lifecycle filter is invalid" };
  if (!isArchiveSessionTypeFilter(type)) return { error: "type filter is invalid" };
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
  const filterKey = JSON.stringify({ ...filters, type });
  // A cursor issued before Type existed belongs to All Types.
  const matchesLegacy = type === "all" && cursor?.filterKey === JSON.stringify(filters);
  if (cursor && cursor.filterKey !== filterKey && !matchesLegacy) return { error: "cursor does not match filters" };
  if (cursor && cursor.sort !== sort) return { error: "cursor does not match sort" };
  return { archive, lifecycle, filterKey, cursor, sort, type };
}

export function archiveSessionPage(input: {
  sessions: ArchiveSessionCandidate[];
  query: ArchiveSessionPageQuery;
  transcriptHits?: ReadonlyMap<string, string>;
}): ArchiveSessionPage | { error: string } {
  const window = archiveSessionCursorWindow(input.query);
  if ("error" in window) return window;
  const { archive, lifecycle, cursor, filterKey, sort, type } = window;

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
  const query = (input.query.q ?? "").trim().toLocaleLowerCase();
  const transcriptIds = new Set(input.transcriptHits?.keys() ?? []);
  const scoped = ordered.filter((session) => {
    const pendingArchive = session.archiveStatus === "stop_pending" || session.archiveStatus === "stop_failed";
    if (archive === "archived" && !session.archived && !pendingArchive) return false;
    if (archive === "unarchived" && (session.archived || pendingArchive)) return false;
    if (lifecycle !== "all" && session.status !== lifecycle) return false;
    if (type !== "all" && session.type !== type) return false;
    const item = metadata(session);
    if (input.query.project && item.project !== input.query.project) return false;
    if (input.query.location && item.location !== input.query.location) return false;
    if (input.query.agent && item.agent !== input.query.agent) return false;
    if (!query) return true;
    const local = [session.id, session.title, item.project, item.location, item.agent,
      lifecycleSearchText(session.status), ARCHIVE_SESSION_TYPE_LABELS[session.type],
      session.archived ? "Archived" : "Not Archived"].join("\n").toLocaleLowerCase();
    return local.includes(query) || transcriptIds.has(session.id);
  });
  const facetsSource = ordered;
  const types: ArchiveSessionFacets["types"] = {};
  for (const session of facetsSource) types[session.type] = (types[session.type] ?? 0) + 1;
  const facets = {
    projects: [...new Set(facetsSource.map((session) => metadata(session).project))].sort(),
    locations: [...new Set(facetsSource.map((session) => metadata(session).location))].sort(),
    agents: [...new Set(facetsSource.map((session) => metadata(session).agent))].sort(),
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
      return snippet ? [[session.id, snippet]] : [];
    })),
    metadata: Object.fromEntries(sessions.map((session) => [session.id, metadata(session)])),
    nextCursor,
    hasMore,
    totalCount: scoped.length,
    facets,
  };
}
