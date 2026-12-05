import {
  ARCHIVE_SESSION_TYPE_LABELS, archiveSessionSearch, archiveSessionSortTime, archiveSessionType, DEFAULT_ARCHIVE_SESSION_SORT,
  type ArchiveSessionMetadata, type ArchiveSessionSearchScope, type ArchiveSessionSort, type ArchiveSessionTypeFilter,
  type SessionStatus, type SessionView,
} from "@wollipog/protocol";
import { sessionAgentLabel } from "./components/agent-options.js";
import { statusMeta } from "./status-meta.js";

export type ArchiveStateFilter = "archived" | "unarchived" | "all";

export interface ArchiveBrowserFilters {
  query: string;
  scope: ArchiveSessionSearchScope;
  project: string | null;
  location: string | null;
  agent: string | null;
  archive: ArchiveStateFilter;
  lifecycle: SessionStatus | "all";
  type: ArchiveSessionTypeFilter;
}

/** The provider lifecycles a session can be filtered by, in the order the filter lists them. */
export const SESSION_LIFECYCLE_STATES: readonly SessionStatus[] = [
  "queued", "starting", "running", "input_required", "idle", "completed", "failed", "stopped",
];

export function canonicalLifecycleLabel(status: SessionStatus): string {
  return statusMeta("session", status).label;
}

/** Every word a search should match for a lifecycle: the visible label, plus the labels the archive
 * endpoint's server-side search uses, so a live upsert cannot invalidate a row solely because the
 * visible UI label differs. */
export function lifecycleSearchLabels(status: SessionStatus): string[] {
  const meta = statusMeta("session", status);
  return [meta.label, ...(meta.aliases ?? [])];
}

export function sessionArchiveSearchDetail(
  session: Pick<SessionView, "archived" | "status" | "projectName" | "workspaceName" | "agentName" | "driver" | "agentId" | "capacityWait"
    | "historyPruned">,
  /** The status the row names: its lifecycle, unless the row's dot shows another (the palette's). */
  statusLabel = canonicalLifecycleLabel(session.status),
): string {
  return [
    session.archived ? "Archived" : null,
    // Only its kept prompts and final response still match a search (#2777).
    session.historyPruned ? "History Pruned" : null,
    statusLabel,
    session.status === "queued" ? session.capacityWait?.description : null,
    session.projectName ?? session.workspaceName,
    sessionAgentLabel(session.agentName, session.driver, session.agentId),
  ].filter(Boolean).join(" · ");
}

export function archiveSessionMetadata(
  session: SessionView,
  locationNames: ReadonlyMap<string, string> = new Map(),
): ArchiveSessionMetadata {
  return {
    project: session.projectName ?? (session.projectId ? "Unknown Project" : "No Project"),
    location: session.projectLocationId
      ? locationNames.get(session.projectLocationId) ?? session.workspaceName ?? session.projectLocationId
      : session.workspaceName ?? (session.workspaceId ? session.workspaceId : "No Location"),
    agent: sessionAgentLabel(session.agentName, session.driver, session.agentId),
  };
}

const idEncoder = new TextEncoder();

export function stableArchiveOrder(left: SessionView, right: SessionView, sort = DEFAULT_ARCHIVE_SESSION_SORT): number {
  const byTime = archiveSessionSortTime(right, sort) - archiveSessionSortTime(left, sort);
  if (byTime) return byTime;
  // SQLite orders equal timestamps by the UTF-8 bytes of the session ID (BINARY collation).
  const a = idEncoder.encode(left.id);
  const b = idEncoder.encode(right.id);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

export function filterArchiveSessions(input: {
  sessions: Iterable<SessionView>;
  filters: ArchiveBrowserFilters;
  sort?: ArchiveSessionSort;
  locationNames?: ReadonlyMap<string, string>;
  transcriptSessionIds?: ReadonlySet<string>;
}): SessionView[] {
  const { scope, text } = archiveSessionSearch(input.filters.query, input.filters.scope);
  const query = text.toLowerCase();
  const matchesArchive = (session: SessionView) => {
    if (input.filters.archive === "all") return true;
    const pendingArchive = session.archiveStatus === "stop_pending" || session.archiveStatus === "stop_failed";
    return input.filters.archive === "archived"
      ? session.archived || pendingArchive
      : !session.archived && !pendingArchive;
  };

  return [...input.sessions].filter((session) => {
    const type = archiveSessionType(session);
    if (!matchesArchive(session) ||
        (input.filters.lifecycle !== "all" && session.status !== input.filters.lifecycle) ||
        (input.filters.type !== "all" && type !== input.filters.type)) return false;
    const metadata = archiveSessionMetadata(session, input.locationNames);
    if (input.filters.project !== null && metadata.project !== input.filters.project) return false;
    if (input.filters.location !== null && metadata.location !== input.filters.location) return false;
    if (input.filters.agent !== null && metadata.agent !== input.filters.agent) return false;
    if (!query) return true;
    if (scope === "id") return session.id.toLowerCase().includes(query);
    const transcript = input.transcriptSessionIds?.has(session.id) ?? false;
    if (scope === "transcripts") return transcript;
    const localText = [
      session.id,
      session.title,
      metadata.project,
      metadata.location,
      metadata.agent,
      ...lifecycleSearchLabels(session.status),
      ARCHIVE_SESSION_TYPE_LABELS[type],
      session.archived ? "Archived" : "Not Archived",
    ].join("\n").toLocaleLowerCase();
    return localText.includes(query) || (scope === "all" && transcript);
  }).sort((left, right) => stableArchiveOrder(left, right, input.sort));
}

/** Merge websocket upserts into the REST catalog without making ordering depend on arrival order.
 * A mutation's response carries no command permissions, so a row keeps the last verdict it had,
 * as the store does. */
export function mergeArchiveSessionCatalog(
  catalog: ReadonlyMap<string, SessionView>,
  upserts: Iterable<SessionView>,
): Map<string, SessionView> {
  const merged = new Map(catalog);
  for (const session of upserts) {
    const previous = merged.get(session.id)?.commandPermissions;
    merged.set(session.id, session.commandPermissions === undefined && previous
      ? { ...session, commandPermissions: previous }
      : session);
  }
  return merged;
}
