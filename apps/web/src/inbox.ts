import { isOwnerQuestionRequest, sessionCampaignRequests } from "@wollipog/protocol";
import type {
  PendingApproval,
  PermissionOption,
  ProjectLocationView,
  ProjectView,
  SessionStatus,
  SessionView,
} from "@wollipog/protocol";
import { groupLegacySessionsByWorkspace, workspaceLocationKey } from "./projects.js";
import type { ProjectSessionPreset } from "./project-session-selection.js";
import { sessionFollowUp, sessionWorking, sessionsWithWorkingDescendants } from "./session-follow-up.js";
import { sessionStatusSummary } from "./status-meta.js";

export const INBOX_ALL_SPLIT_KEY = null;
export const INBOX_NO_PROJECT_SPLIT_KEY = " no-project";
export const INBOX_SPLIT_RATIO_STORAGE_KEY = "wollipog.inbox.split";
export const INBOX_SELECTION_STORAGE_KEY = "wollipog.inbox.selection";
export const INBOX_SPLIT_RATIO_DEFAULT = 0.45;
export const INBOX_SPLIT_RATIO_MIN = 0.25;
export const INBOX_SPLIT_RATIO_MAX = 0.75;

export type InboxSplitKey = string | null;

export type InboxProjectDescriptor =
  | {
    kind: "durable";
    project: ProjectView;
    primaryLocation: ProjectLocationView | null;
    /** Exact legacy runner/workspace keys accepted while persisted pins/selections migrate. */
    legacyKeys: string[];
  }
  | {
    kind: "legacy";
    runnerId: string;
    workspaceId: string;
  };

export interface InboxSplit {
  key: InboxSplitKey;
  kind: "all" | "project" | "no_project";
  name: string;
  project: InboxProjectDescriptor | null;
  sessions: SessionView[];
  count: number;
  blockedCount: number;
}

export interface InboxNewSessionPreset extends ProjectSessionPreset {
  /** Legacy workspace-group display name used only with control planes lacking durable Projects. */
  projectName?: string;
}

/** Preserve the active split as an explicit launch context. All intentionally has no preset,
 * while No Project must remain distinct from an absent selection. */
export function newSessionPresetForInboxSplit(
  split: InboxSplit | null | undefined,
): InboxNewSessionPreset | undefined {
  if (split?.kind === "no_project") return { projectId: null };
  if (split?.project?.kind === "durable") {
    const location = split.project.primaryLocation;
    return {
      projectId: split.project.project.id,
      ...(location ? {
        runnerId: location.runnerId,
        workspaceId: location.workspaceId,
        projectLocationId: location.id,
      } : {}),
    };
  }
  if (split?.project?.kind === "legacy") {
    return {
      runnerId: split.project.runnerId,
      workspaceId: split.project.workspaceId,
      projectName: split.name,
    };
  }
  return undefined;
}

const ACTIVE_STATUSES = new Set<SessionStatus>(["queued", "starting", "running", "input_required"]);

export type InboxDirection = "next" | "previous";
export type InboxApprovalIntent = "approve" | "deny";
export const INBOX_REORDER_SETTLE_MS = 500;

export function isInboxActiveStatus(status: SessionStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

export function isInboxBlocked(
  session: Pick<SessionView, "status" | "pendingApproval"> &
    Partial<SessionView>,
): boolean {
  if (session.attention) return sessionFollowUp(session as SessionView).group === "needs_input";
  if ((sessionCampaignRequests(session)?.human ?? 0) > 0) return true;
  if (session.pendingRequestOwners && session.pendingRequestOwners.human === 0) return false;
  return session.status === "input_required" || session.pendingApproval != null;
}

export function isInboxRunning(session: Pick<SessionView, "status">): boolean {
  return session.status === "running";
}

export const INBOX_COLLAPSED_THREADS_KEY = "wollipog.inbox.collapsedThreads";

interface InboxOrderKey {
  pinned: boolean;
  urgency: number;
  requestRank: number;
  at: number;
  id: string;
}

function compareInboxOrderKeys(left: InboxOrderKey, right: InboxOrderKey): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  if (left.urgency !== right.urgency) return right.urgency - left.urgency;
  if (left.urgency === 3 && left.requestRank !== right.requestRank) return left.requestRank - right.requestRank;
  if (left.at !== right.at) return left.urgency === 3 ? left.at - right.at : right.at - left.at;
  return left.id.localeCompare(right.id);
}

function sessionOrderKey(
  session: SessionView,
  pinnedSessions: ReadonlySet<string>,
  familyWorking: boolean,
): InboxOrderKey {
  const attention = sessionFollowUp(session, { familyWorking });
  return {
    pinned: pinnedSessions.has(session.id),
    urgency: attention.priority,
    requestRank: attention.requestRank,
    at: attention.at,
    id: session.id,
  };
}

/** Keep the strongest member's coherent request/result key and the parent's deterministic id. */
function familyOrderKey(own: InboxOrderKey, members: InboxOrderKey[]): InboxOrderKey {
  const best = [own, ...members].reduce((best, member) =>
    compareInboxOrderKeys({ ...member, pinned: false }, { ...best, pinned: false }) < 0 ? member : best);
  return { ...best, id: own.id, pinned: own.pinned || members.some((member) => member.pinned) };
}

/** Children present in `sessions` keyed by parent id; a child whose parent is absent has no entry
 * here and orders as a top-level session. A session can never be its own ancestor, but the input
 * is a network projection, so the walk below still guards against a cycle. */
function inboxChildrenByParent(sessions: readonly SessionView[]): Map<string, SessionView[]> {
  const present = new Set(sessions.map((session) => session.id));
  const children = new Map<string, SessionView[]>();
  for (const session of sessions) {
    const parentId = session.parentSessionId;
    if (!parentId || !present.has(parentId) || parentId === session.id) continue;
    const siblings = children.get(parentId);
    if (siblings) siblings.push(session);
    else children.set(parentId, [session]);
  }
  return children;
}

/** A review belongs only under its requester, including when filters or archival omit the parent,
 * unless `named` says the search asked for that session itself. */
function reviewFamilies<T extends { id: string; parentSessionId?: string | null; kind?: string }>(
  sessions: readonly T[],
  named?: ((sessionId: string) => boolean) | null,
): T[] {
  const present = new Set(sessions.map(session => session.id));
  return sessions.filter(session => session.kind !== "review" || named?.(session.id) || Boolean(session.parentSessionId &&
    session.parentSessionId !== session.id && present.has(session.parentSessionId)));
}

/**
 * Stable card ordering: pinned families first, then human input, outstanding results, work, and
 * quiet, with deterministic fallbacks within each pin group. A session whose parent is also in
 * the list never orders on its own: the parent and every descendant travel as one family, placed
 * by the family's strongest member, with the parent first and each generation ordered among
 * itself by the same rule (#896).
 */
export function sortInboxSessions(
  sessions: Iterable<SessionView>,
  pinnedSessions: ReadonlySet<string> = new Set(),
  familySessions?: readonly SessionView[],
  named?: ((sessionId: string) => boolean) | null,
): SessionView[] {
  const all = reviewFamilies([...sessions], named);
  const childrenByParent = inboxChildrenByParent(all);
  const workingFamilies = sessionsWithWorkingDescendants((familySessions ?? all).filter((session) => !session.archived));
  const ownKeys = new Map(all.map((session) => [session.id, sessionOrderKey(session, pinnedSessions, workingFamilies.has(session.id))]));
  const familyKeys = new Map<string, InboxOrderKey>();
  const familyKey = (session: SessionView, trail: Set<string>): InboxOrderKey => {
    const cached = familyKeys.get(session.id);
    if (cached) return cached;
    const own = ownKeys.get(session.id)!;
    const next = new Set(trail).add(session.id);
    const members = (childrenByParent.get(session.id) ?? [])
      .filter((child) => !next.has(child.id))
      .map((child) => familyKey(child, next));
    const key = familyOrderKey(own, members);
    // A completed sibling's result cannot promote an unfinished family above completed work.
    if ((workingFamilies.has(session.id) || sessionWorking(session)) && key.urgency === 2) key.urgency = 1;
    familyKeys.set(session.id, key);
    return key;
  };
  const ordered: SessionView[] = [];
  const emitted = new Set<string>();
  const emit = (session: SessionView, trail: Set<string>) => {
    if (emitted.has(session.id)) return;
    emitted.add(session.id);
    ordered.push(session);
    const next = new Set(trail).add(session.id);
    const children = (childrenByParent.get(session.id) ?? [])
      .filter((child) => !next.has(child.id) && !emitted.has(child.id))
      .sort((left, right) => compareInboxOrderKeys(familyKey(left, next), familyKey(right, next)));
    for (const child of children) emit(child, next);
  };
  const present = new Set(all.map((session) => session.id));
  const roots = all.filter((session) =>
    !session.parentSessionId || !present.has(session.parentSessionId) || session.parentSessionId === session.id);
  roots.sort((left, right) => compareInboxOrderKeys(familyKey(left, new Set()), familyKey(right, new Set())));
  for (const root of roots) emit(root, new Set());
  // A parent cycle has no root. Its members are still sessions the user owns, so they follow the
  // rooted families in their own order rather than vanishing from every split.
  for (const session of all) emit(session, new Set());
  return ordered;
}

/**
 * The sessions waiting for the person and those with a result to assess, for a flat list (#5362).
 *
 * Eligibility and order are `sortInboxSessions`'s own keys, compared session by session: a list
 * without threads has no parent row to hold a family together, so an urgent request must not wait
 * behind another family's less urgent members.
 */
export function inboxSessionsNeedingYou(
  sessions: Iterable<SessionView>,
  pinnedSessions: ReadonlySet<string>,
  familySessions: readonly SessionView[],
): { needsInput: SessionView[]; readyForReview: SessionView[] } {
  const working = sessionsWithWorkingDescendants(familySessions);
  const ordered = reviewFamilies([...sessions])
    .map((session) => ({ session, key: sessionOrderKey(session, pinnedSessions, working.has(session.id)) }))
    .sort((left, right) => compareInboxOrderKeys(left.key, right.key));
  const withUrgency = (urgency: number) => ordered.filter(({ key }) => key.urgency === urgency).map(({ session }) => session);
  return { needsInput: withUrgency(3), readyForReview: withUrgency(2) };
}

/** The dot a child contributes to its parent's family chip. */
export type InboxThreadChildState = "blocked" | "running" | "done" | "idle";

export interface InboxThreadChild {
  id: string;
  title: string;
  state: InboxThreadChildState;
  statusLabel?: string;
}

/** What a parent card says about its thread, whether or not the thread is expanded. */
export interface InboxThreadChildren {
  followUpLabel?: "Needs Your Input" | "Ready for Review";
  count: number;
  /** Direct children that are review sessions, which the chip names as reviews (#4077). */
  reviews?: number;
  /** Direct child rows available for expansion after filtering. */
  visibleCount?: number;
  /** Working descendants, including those hidden by a collapsed nested thread. */
  working?: number;
  /** Includes blocked descendants, whose work is still unfinished. */
  hasActiveWork?: boolean;
  /** Children with a pending request. */
  waiting: number;
  children: InboxThreadChild[];
}

/** The deepest indent a thread draws (#4077): a parent, its child, and that child's review or child. */
export const INBOX_THREAD_MAX_DEPTH = 2;

/**
 * A row's place in its thread. Depth is visual: rows indent to their real depth up to
 * {@link INBOX_THREAD_MAX_DEPTH}, and anything deeper indents like its depth-2 ancestor (#4077).
 */
export interface InboxThreadPosition {
  depth: number;
  parentId: string | null;
  /** The last visible row on its spine, which is where the spine ends: no later row sits at its
   * depth before a shallower one does. */
  last: boolean;
  /** A depth-2 row whose depth-1 ancestor is not the last on its own spine, so that spine runs on
   * past this row to a later sibling. */
  outerSpine: boolean;
  /** Present on a parent row, expanded or collapsed. */
  children: InboxThreadChildren | null;
  collapsed: boolean;
}

/** Every present ancestor promoted by a directly pinned descendant, including nested families. */
export function inboxPinnedAncestorIds(
  sessions: readonly Pick<SessionView, "id" | "parentSessionId">[],
  pinnedSessionIds: ReadonlySet<string>,
): Set<string> {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const ancestors = new Set<string>();
  for (const pinnedId of pinnedSessionIds) {
    let parentId = byId.get(pinnedId)?.parentSessionId ?? null;
    const seen = new Set([pinnedId]);
    while (parentId && byId.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId);
      ancestors.add(parentId);
      parentId = byId.get(parentId)?.parentSessionId ?? null;
    }
  }
  return ancestors;
}

export function inboxThreadChildState(
  session: Pick<SessionView, "status" | "pendingApproval"> &
    Partial<SessionView>,
): InboxThreadChildState {
  if (isInboxBlocked(session)) return "blocked";
  if (isInboxActiveStatus(session.status) || sessionWorking(session)) return "running";
  if (session.status === "completed") return "done";
  return "idle";
}

/** The compact rollup on the family chip. The count always leads; what follows is the one fact
 * that matters most about the children right now. Lists can render the working count separately;
 * the default keeps the full rollup for accessible names and Board cards. */
export function inboxThreadChildrenLabel(
  children: InboxThreadChildren,
  { includeWorking = true }: { includeWorking?: boolean } = {},
): string {
  // A review is named as one rather than as another child (#4077); the counts lead either way.
  const reviews = children.reviews ?? 0;
  const others = children.count - reviews;
  const parts = [
    ...(others > 0 || reviews === 0 ? [`${others} ${others === 1 ? "Child" : "Children"}`] : []),
    ...(reviews > 0 ? [`${reviews} ${reviews === 1 ? "Review" : "Reviews"}`] : []),
  ];
  const running = children.working ?? children.children.filter((child) => child.state === "running").length;
  const done = children.children.filter((child) => child.state === "done").length;
  if (children.followUpLabel) parts.push(children.followUpLabel);
  else if (children.waiting > 0) parts.push(`${children.waiting} Awaiting Input`);
  else if (running > 0) {
    if (includeWorking) parts.push(`${running} Working`);
  }
  else if (done === children.count) parts.push(`${done} Completed`);
  if (includeWorking && running > 0 && (children.followUpLabel || children.waiting > 0)) parts.push(`${running} Working`);
  return parts.join(" · ");
}

/**
 * Thread an ordered, filtered list of rows: each parent is followed by its descendants, indented
 * to their depth up to {@link INBOX_THREAD_MAX_DEPTH} (#4077), and a collapsed parent's descendants
 * leave the list entirely rather than hiding inside a taller row, so every row stays one card (#896). A family takes the position of its
 * FIRST member in the input, whichever that is: a child that a fired reminder or a held browsing
 * order placed ahead of its parent pulls the whole thread up to that slot, so the input's own
 * ordering contract survives threading. Everything else keeps its place.
 *
 * The rows `named` picks are the ones a search named by session ID (#4240). They lead the list with
 * their own descendants, so a parent that also matches, collapsed or not, never covers them.
 */
export function threadInboxRows<T extends { session: SessionView }>(
  rows: readonly T[],
  collapsedParents: ReadonlySet<string>,
  familySessions: readonly SessionView[] = rows.map((row) => row.session),
  named?: ((sessionId: string) => boolean) | null,
): Array<T & { thread: InboxThreadPosition }> {
  const sessions = reviewFamilies(rows.map((row) => row.session), named);
  const childrenByParent = inboxChildrenByParent(sessions);
  const unarchivedFamily = familySessions.filter((session) => !session.archived);
  const familyChildrenByParent = inboxChildrenByParent(unarchivedFamily);
  const workingFamilies = sessionsWithWorkingDescendants(unarchivedFamily);
  const rowById = new Map(rows.map((row) => [row.session.id, row]));
  const present = new Set(sessions.map((session) => session.id));
  const out: Array<T & { thread: InboxThreadPosition }> = [];
  const emitted = new Set<string>();
  const emit = (row: T, depth: number, parentId: string | null, trail: Set<string>) => {
    if (emitted.has(row.session.id)) return;
    emitted.add(row.session.id);
    const next = new Set(trail).add(row.session.id);
    const children = (childrenByParent.get(row.session.id) ?? [])
      .filter((child) => !next.has(child.id) && !emitted.has(child.id));
    const familyChildren = (familyChildrenByParent.get(row.session.id) ?? []).filter((child) => !next.has(child.id));
    const descendants = (members: SessionView[], seen: Set<string>): SessionView[] =>
      members.flatMap((child) => seen.has(child.id) ? [] : [child,
        ...descendants(familyChildrenByParent.get(child.id) ?? [], new Set(seen).add(child.id))]);
    const members = descendants(familyChildren, next);
    const hasActiveWork = workingFamilies.has(row.session.id);
    const strongest = members.map((member) => sessionFollowUp(member, { familyWorking: workingFamilies.has(member.id) }))
      .filter((followUp) => !(hasActiveWork || sessionWorking(row.session)) || followUp.group !== "ready_for_review")
      .sort((a, b) => b.priority - a.priority)[0];
    const reviews = familyChildren.filter((child) => child.kind === "review").length;
    const summary: InboxThreadChildren | null = familyChildren.length === 0 ? null : {
      ...(strongest && strongest.priority >= 2 ? { followUpLabel: strongest.group === "needs_input"
        ? "Needs Your Input" as const : "Ready for Review" as const } : {}),
      count: familyChildren.length,
      ...(reviews > 0 ? { reviews } : {}),
      visibleCount: children.length,
      hasActiveWork,
      working: members.filter((child) => inboxThreadChildState(child) === "running").length,
      waiting: familyChildren.filter((child) => isInboxBlocked(child)).length,
      children: familyChildren.map((child) => ({
        id: child.id,
        title: child.title,
        state: inboxThreadChildState(child),
        statusLabel: (sessionStatusSummary(child).secondary ?? sessionStatusSummary(child).primary).meta.label,
      })),
    };
    const collapsed = children.length > 0 && collapsedParents.has(row.session.id);
    out.push({ ...row, thread: { depth, parentId, last: false, outerSpine: false, children: summary, collapsed } });
    if (collapsed) return;
    for (const child of children) {
      emit(rowById.get(child.id)!, Math.min(depth + 1, INBOX_THREAD_MAX_DEPTH), row.session.id, next);
    }
  };
  /** The top of a row's present ancestry; a cycle ends at the last member before it repeats. */
  const topOf = (row: T): T => {
    let current = row;
    const seen = new Set([row.session.id]);
    for (;;) {
      const parentId = current.session.parentSessionId;
      if (!parentId || !present.has(parentId) || seen.has(parentId)) return current;
      seen.add(parentId);
      current = rowById.get(parentId)!;
    }
  };
  if (named) for (const row of rows) if (named(row.session.id)) emit(row, 0, null, new Set());
  for (const row of rows) {
    if (!present.has(row.session.id)) continue;
    if (emitted.has(row.session.id)) continue;
    emit(topOf(row), 0, null, new Set());
  }
  // Where each spine ends, read back to front: `open[d]` says a later row sits at depth d before a
  // shallower row closes it. A depth-1 spine therefore ends at its last sibling, not under that
  // sibling's descendants, and a clamped great-grandchild extends its depth-2 ancestor's spine.
  const open: boolean[] = [];
  for (let index = out.length - 1; index >= 0; index -= 1) {
    const thread = out[index]!.thread;
    thread.last = thread.depth > 0 && !open[thread.depth];
    thread.outerSpine = thread.depth > 1 && Boolean(open[1]);
    open.length = thread.depth;
    open[thread.depth] = true;
  }
  return out;
}

function inboxSplit(
  key: InboxSplitKey,
  kind: InboxSplit["kind"],
  name: string,
  sessions: SessionView[],
  project: InboxProjectDescriptor | null = null,
  count = sessions.length,
): InboxSplit {
  return {
    key,
    kind,
    name,
    project,
    sessions,
    count,
    blockedCount: sessions.reduce((count, session) => count + Number(isInboxBlocked(session)), 0),
  };
}

export function durableInboxProjectKey(projectId: string): string {
  return `project:${projectId}`;
}

/** Resolve exact legacy runner/workspace pins into durable Project IDs. Unknown keys are kept for
 * older/offline instances; resolved Location keys are removed so moving that Location later cannot
 * accidentally pin its destination Project. */
export function migrateInboxProjectPins(
  pinnedProjects: ReadonlySet<string>,
  projects: Iterable<ProjectView>,
): Set<string> {
  const migrated = new Set(pinnedProjects);
  for (const project of projects) {
    const legacyKeys = project.locations.map((location) => workspaceLocationKey(location.runnerId, location.workspaceId));
    if (!legacyKeys.some((key) => migrated.has(key))) continue;
    for (const key of legacyKeys) migrated.delete(key);
    migrated.add(durableInboxProjectKey(project.id));
  }
  return migrated;
}

function preferredProjectLocation(project: ProjectView): ProjectLocationView | null {
  const available = project.locations.filter((location) => location.availability === "available");
  return available.find((location) => location.isDefault) ??
    (available.length === 1 ? available[0]! : null);
}

function durableProjectPinned(project: ProjectView, pinnedProjects: ReadonlySet<string>): boolean {
  return pinnedProjects.has(durableInboxProjectKey(project.id)) || project.locations.some((location) =>
    pinnedProjects.has(workspaceLocationKey(location.runnerId, location.workspaceId)));
}

function sortVisibleDurableProjects(
  projects: Iterable<ProjectView>,
  pinnedProjects: ReadonlySet<string>,
): ProjectView[] {
  return [...projects].filter((project) => !project.hidden).sort((left, right) => {
    const leftPinned = durableProjectPinned(left, pinnedProjects);
    const rightPinned = durableProjectPinned(right, pinnedProjects);
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
    const byName = left.name.localeCompare(right.name);
    return byName || left.id.localeCompare(right.id);
  });
}

/** Resolve the New Session preset for a durable-Projects Inbox split key using the exact same
 * visibility, pin/name/ID ordering, and legacy location fallback as {@link deriveInboxSplits} +
 * {@link inboxSplitByKey}, without materializing or sorting session lists. */
export function resolveDurableInboxNewSessionPreset(
  projects: Iterable<ProjectView>,
  requestedKey: InboxSplitKey | null | undefined,
  pinnedProjects: ReadonlySet<string> = new Set(),
): InboxNewSessionPreset | undefined {
  if (requestedKey == null) return undefined;
  if (requestedKey === INBOX_NO_PROJECT_SPLIT_KEY) return { projectId: null };
  const visibleProjects = sortVisibleDurableProjects(projects, pinnedProjects);
  const match =
    visibleProjects.find((project) => durableInboxProjectKey(project.id) === requestedKey) ??
    visibleProjects.find((project) =>
      project.locations.some((location) => workspaceLocationKey(location.runnerId, location.workspaceId) === requestedKey));
  if (!match) return undefined;
  const location = preferredProjectLocation(match);
  return {
    projectId: match.id,
    ...(location ? {
      runnerId: location.runnerId,
      workspaceId: location.workspaceId,
      projectLocationId: location.id,
    } : {}),
  };
}

/** All first, pinned-project-aware Project groups next, and No Project last. Archived rows stay out,
 * and so does a review apart from its requester, unless `named` picks it (#4240).
 * Against a legacy control plane, retain the former exact runner/workspace grouping unchanged. */
export function deriveInboxSplits(
  sessions: Iterable<SessionView>,
  pinnedProjects: ReadonlySet<string> = new Set(),
  pinnedSessions: ReadonlySet<string> = new Set(),
  projects: Iterable<ProjectView> = [],
  projectsSupported = false,
  named?: ((sessionId: string) => boolean) | null,
): InboxSplit[] {
  const visible = [...sessions].filter((session) => !session.archived);
  const all = inboxSplit(
    INBOX_ALL_SPLIT_KEY,
    "all",
    "All",
    sortInboxSessions(visible, pinnedSessions, undefined, named),
  );
  if (!projectsSupported) {
    const groups = groupLegacySessionsByWorkspace(visible, pinnedProjects, pinnedSessions).map((group) => {
      const first = group.sessions[0]!;
      const descriptor: InboxProjectDescriptor | null = group.id === null ? null : {
        kind: "legacy",
        runnerId: first.runnerId,
        workspaceId: group.id,
      };
      return inboxSplit(
        group.key,
        group.id === null ? "no_project" : "project",
        group.name,
        sortInboxSessions(group.sessions, pinnedSessions, visible, named),
        descriptor,
      );
    });
    return [all, ...groups];
  }

  const visibleProjects = sortVisibleDurableProjects(projects, pinnedProjects);
  const projectSplits = visibleProjects.map((project) => inboxSplit(
    durableInboxProjectKey(project.id),
    "project",
    project.name,
    sortInboxSessions(visible.filter((session) => session.projectId === project.id), pinnedSessions, visible, named),
    {
      kind: "durable",
      project,
      primaryLocation: preferredProjectLocation(project),
      legacyKeys: project.locations.map((location) => workspaceLocationKey(location.runnerId, location.workspaceId)),
    },
    project.unarchivedSessionCount,
  ));
  const noProjectSessions = sortInboxSessions(
    visible.filter((session) => session.projectId == null),
    pinnedSessions,
    visible,
    named,
  );
  const noProject = [inboxSplit(
      INBOX_NO_PROJECT_SPLIT_KEY,
      "no_project",
      "No Project",
      noProjectSessions,
    )];
  return [all, ...projectSplits, ...noProject];
}

export const buildInboxSplits = deriveInboxSplits;

export function inboxProjectName(
  session: Pick<SessionView, "projectId" | "workspaceId" | "workspaceName">,
  projects?: ReadonlyMap<string, ProjectView>,
): string {
  if (projects) return session.projectId ? projects.get(session.projectId)?.name ?? "Unknown Project" : "No Project";
  return session.workspaceId === null ? "Chats" : session.workspaceName ?? session.workspaceId;
}

export function inboxSplitByKey(
  splits: readonly InboxSplit[],
  requestedKey: InboxSplitKey | null | undefined,
): InboxSplit | null {
  return splits.find((split) => split.key === requestedKey) ??
    splits.find((split) => split.project?.kind === "durable" && split.project.legacyKeys.includes(requestedKey ?? "")) ??
    splits.find((split) => split.key === INBOX_ALL_SPLIT_KEY) ??
    splits[0] ??
    null;
}

/** Keep a valid remembered row, otherwise repair selection to the first row in split order. */
export function repairInboxSelection(split: InboxSplit | null, requestedSessionId: string | null | undefined): string | null {
  if (!split || split.sessions.length === 0) return null;
  return split.sessions.some((session) => session.id === requestedSessionId)
    ? requestedSessionId!
    : split.sessions[0]!.id;
}

/** Do not clear a persisted choice while the initial socket snapshot is still in flight. */
export function repairInboxSelectionAfterSnapshot(
  snapshotLoaded: boolean,
  split: InboxSplit | null,
  requestedSessionId: string | null | undefined,
): string | null {
  return snapshotLoaded ? repairInboxSelection(split, requestedSessionId) : requestedSessionId ?? null;
}

/** Move through only the rows currently displayed by search/filtering, clamping at each end. */
export function inboxSelectionAfterMove(
  displayedIds: readonly string[],
  currentId: string | null | undefined,
  direction: InboxDirection,
): string | null {
  if (displayedIds.length === 0) return null;
  const currentIndex = currentId == null ? -1 : displayedIds.indexOf(currentId);
  if (currentIndex < 0) return direction === "previous" ? displayedIds.at(-1)! : displayedIds[0]!;
  const delta = direction === "next" ? 1 : -1;
  const nextIndex = Math.min(displayedIds.length - 1, Math.max(0, currentIndex + delta));
  return displayedIds[nextIndex]!;
}

/** Select the row that slides into the removed row's slot, or the new last row at list end. */
export function inboxSelectionAfterRemoval(
  displayedIds: readonly string[],
  removedId: string,
): string | null {
  const removedIndex = displayedIds.indexOf(removedId);
  if (removedIndex < 0) return displayedIds[0] ?? null;
  if (displayedIds.length <= 1) return null;
  return displayedIds[removedIndex + 1] ?? displayedIds[removedIndex - 1] ?? null;
}

export interface InboxArchiveSelection {
  apply: boolean;
  sessionId: string | null;
}

/** Advance only when the archived row still owns selection after its async request settles. */
export function inboxSelectionAfterArchive(
  displayedIds: readonly string[],
  archivedId: string,
  selectionAtRequest: string | null,
  currentSelection: string | null,
): InboxArchiveSelection {
  if (selectionAtRequest !== archivedId || currentSelection !== selectionAtRequest) {
    return { apply: false, sessionId: currentSelection };
  }
  return { apply: true, sessionId: inboxSelectionAfterRemoval(displayedIds, archivedId) };
}

/** Cycle split tabs in either direction, wrapping at the ends. */
export function nextInboxSplitKey(
  splitKeys: readonly InboxSplitKey[],
  currentKey: InboxSplitKey,
  direction: InboxDirection,
): InboxSplitKey {
  if (splitKeys.length === 0) return currentKey;
  const currentIndex = splitKeys.indexOf(currentKey);
  if (currentIndex < 0) return direction === "previous" ? splitKeys.at(-1)! : splitKeys[0]!;
  const delta = direction === "next" ? 1 : -1;
  return splitKeys[(currentIndex + delta + splitKeys.length) % splitKeys.length]!;
}

/**
 * Accumulate arrivals in observed order, keeping only ids the Inbox still holds. A vanished
 * selection is retained through `keepId` so a removed selected row can still repair against the
 * slot the user was actually seeing.
 */
export function extendInboxHeldOrder(
  currentIds: readonly string[],
  nextIds: readonly string[],
  keepId: string | null = null,
): string[] {
  const nextSet = new Set(nextIds);
  // Rows that have left the Inbox are dropped: a desktop lease can live for a whole working day,
  // and retaining every departed id would grow the held order without bound. `keepId` holds the
  // one exception — a selection that just vanished, which repairInboxSelectionForHeldOrder still
  // needs in place to resolve the row that took its slot.
  const extended = currentIds.filter((id) => nextSet.has(id) || id === keepId);
  const extendedSet = new Set(extended);
  for (const id of nextIds) {
    if (!extendedSet.has(id)) {
      extended.push(id);
      extendedSet.add(id);
    }
  }
  return extended;
}

/**
 * Project the latest Inbox membership through a held visual order. Existing rows retain their
 * relative positions, removed rows disappear immediately, and genuinely new rows append.
 */
export function reconcileInboxOrder(
  currentIds: readonly string[],
  nextIds: readonly string[],
): string[] {
  const nextSet = new Set(nextIds);
  const projected = currentIds.filter((id) => nextSet.has(id));
  const projectedSet = new Set(projected);
  for (const id of nextIds) {
    if (!projectedSet.has(id)) {
      projected.push(id);
      projectedSet.add(id);
    }
  }
  return projected;
}

/** Keep current row objects live while applying an interaction-held id order. */
export function reconcileInboxItems<T>(
  currentIds: readonly string[],
  nextItems: readonly T[],
  getId: (item: T) => string,
): T[] {
  const itemById = new Map(nextItems.map((item) => [getId(item), item]));
  return reconcileInboxOrder(currentIds, [...itemById.keys()])
    .map((id) => itemById.get(id))
    .filter((item): item is T => item !== undefined);
}

/**
 * Repair a vanished selection against the order the user was actually seeing. The row occupying
 * the removed row slot wins, falling back to the preceding row at the end of the list.
 */
export function repairInboxSelectionForHeldOrder(
  snapshotLoaded: boolean,
  nextIds: readonly string[],
  heldIds: readonly string[] | null,
  selectedId: string | null,
  selectionCleared = false,
): string | null {
  if (!snapshotLoaded) return selectedId;
  if (selectedId === null && selectionCleared) return null;
  if (selectedId && nextIds.includes(selectedId)) return selectedId;
  if (nextIds.length === 0) return null;
  if (!heldIds) return nextIds[0]!;
  const nextSet = new Set(nextIds);
  const survivors = heldIds.filter((id) => nextSet.has(id));
  if (survivors.length === 0) return nextIds[0]!;
  const priorVisibleSet = new Set(nextIds);
  if (selectedId) priorVisibleSet.add(selectedId);
  const priorVisibleIds = heldIds.filter((id) => priorVisibleSet.has(id));
  const removedIndex = selectedId ? priorVisibleIds.indexOf(selectedId) : -1;
  if (removedIndex < 0) return survivors[0]!;
  return survivors[Math.min(removedIndex, survivors.length - 1)]!;
}

/**
 * Resolve a single-letter triage intent only from semantic option kinds. Never infer intent from
 * provider-authored labels or ids, never pick among multiple matching choices, and never treat a
 * structured question as a binary approval.
 */
export function approvalOptionForIntent(
  approval: PendingApproval | null | undefined,
  intent: InboxApprovalIntent,
): PermissionOption | null {
  // An Owner Question (#4270) is a structured question too, never a one-key choice.
  if (!approval || approval.kind === "question" || isOwnerQuestionRequest(approval)) return null;
  const kind = intent === "approve" ? "allow_once" : "reject_once";
  const matches = approval.options.filter((option) => option.kind === kind);
  return matches.length === 1 ? matches[0]! : null;
}

export function clampInboxSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return INBOX_SPLIT_RATIO_DEFAULT;
  return Math.min(INBOX_SPLIT_RATIO_MAX, Math.max(INBOX_SPLIT_RATIO_MIN, ratio));
}

export function parseInboxSplitRatio(raw: string | null | undefined): number {
  if (raw == null || raw.trim() === "") return INBOX_SPLIT_RATIO_DEFAULT;
  return clampInboxSplitRatio(Number(raw));
}

/**
 * Whether the Inbox list should restore its saved scroll position for a surface change.
 *
 * The owning effect is keyed on the surface session id, so it re-runs on EVERY selection change,
 * not just when the expanded view opens or closes. Restoring unconditionally overwrote the scroll
 * that keyboard navigation had just performed — in a later animation frame — which is why walking
 * the list with J/K left the highlighted row off-screen once it passed the first screenful.
 *
 * Restore only when collapsing back FROM the expanded view; that is the single case where the list
 * was unmounted and genuinely needs its position back.
 */
export function shouldRestoreInboxScroll(
  previous: { expanded: boolean } | null,
  expanded: boolean,
): boolean {
  return !expanded && previous?.expanded === true;
}
