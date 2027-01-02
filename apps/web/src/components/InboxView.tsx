import { LruMap } from "../lru-map.js";
import type { AssistantThreadConfirmations } from "../assistant-confirmations.js";
import { AssistantConfirmationsNotice } from "./AssistantConfirmationCard.js";
import { createPortal } from "react-dom";
import { lazy, Profiler, Suspense, type ComponentType, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isCampaignHandoffQuestion, presentOwnerQuestionRequest, prioritizedPendingRequests, providerSupportsConversationFork, type BoardColumn, type BoxView, type ProjectView, type RunnerView, type SessionReminderView, type SessionView, type SetSessionReminderRequest, type SnoozeScheduleInput, type SourceLocation } from "@wollipog/protocol";
import { archiveAndStopMessage, archiveResultMessage, archiveResultTone, sessionArchiveRequiresStop } from "../archive-actions.js";
import { sessionArchiveActionRefusal, sessionCommandRefusal } from "../session-command-permissions.js";
import {
  INBOX_COLLAPSED_THREADS_KEY,
  INBOX_REORDER_SETTLE_MS,
  INBOX_SPLIT_RATIO_DEFAULT,
  approvalOptionForIntent,
  buildInboxSplits,
  inboxPinnedAncestorIds,
  inboxProjectName,
  migrateInboxProjectPins,
  newSessionPresetForInboxSplit,
  resolveDurableInboxNewSessionPreset,
  inboxSelectionAfterMove,
  inboxSelectionAfterArchive,
  inboxSplitByKey,
  isInboxBlocked,
  nextInboxSplitKey,
  repairInboxSelectionAfterSnapshot,
  extendInboxHeldOrder,
  reconcileInboxItems,
  reconcileInboxOrder,
  repairInboxSelectionForHeldOrder,
  shouldRestoreInboxScroll,
  threadInboxRows,
  type InboxSplit,
  type InboxApprovalIntent,
  type InboxThreadPosition,
} from "../inbox.js";
import { decideDockedRequest } from "./requests/request-reveal.js";
import { resolveCaps } from "../caps.js";
import { writeClipboardText } from "../clipboard.js";
import {
  conversationForkAvailabilityWithoutTranscript,
  pendingQueuedPromptCount,
  sessionForkInProgress,
  subscribeSessionForks,
  type ConversationForkAvailability,
} from "../session-actions.js";
import { loadKeySet, saveKeySet, SESSION_PIN_KEY } from "../pins.js";
import { isUnread, loadSeen, markSeen, markUnread, saveSeen, type SeenMap } from "../sessions-seen.js";
import { outstandingSessionResult } from "../session-follow-up.js";
import {
  projectCreationRetryAvailable,
  sameSessionsStructuralToken,
  sessionsEqualIgnoringStreaming,
  singleSessionMapDeltaFrom,
  useStoreActions,
  useStoreSelector,
  useStoreValueSource,
  type InboxState,
  type State as StoreState,
} from "../store.js";
import { useInstanceScope } from "../instance-scope.js";
import { destination, encodeResourceId, type AttentionTarget, type SessionsTab } from "../navigation.js";
import { useApi } from "../api-context.js";
import { useFeedback, type ConfirmationOptions } from "./FeedbackProvider.js";
import { InboxList, type InboxListEntry } from "./InboxList.js";
import { LazyDialogBoundary } from "./LazyDialogBoundary.js";
import { ProjectSplitMenu, type ProjectSplitActionsProps } from "./ProjectSplitMenu.js";
import type { PreviewForkControls, SessionDetailProps } from "./SessionDetail.js";
import { useStableCallbacks } from "./stable-callbacks.js";
import type { RightPanelState } from "./RightPanel.js";
import type { PinnedSummaryState } from "./pinned-summary-state.js";
import { useIsCompact, useIsMobile } from "./useIsMobile.js";
import { useInboxKeys, type InboxKeyActions } from "../useInboxKeys.js";
import {
  sessionVisibleForReminderMode,
  sortSessionsForReminders,
  type ReminderInboxMode,
} from "../session-reminders.js";
import { SessionContextMenu, type SessionContextMenuState } from "./SessionContextMenu.js";
import { SessionsListWidthDivider, SessionsSplitDivider } from "./SessionsSplitDivider.js";
import { readSessionsSplitGeometry, sessionsListRowsForRatio, type SessionsSplitGeometry } from "../sessions-split.js";
import { RenameSessionDialog } from "./RenameSessionDialog.js";
import type { NewSessionPreset } from "./NewSessionDialog.js";
import { BoardIcon, ListIcon, PanelBottomIcon, PanelRightIcon } from "./Icons.js";
import { PageHeader } from "./PageHeader.js";
import { useMarkResultReviewed } from "../useMarkResultReviewed.js";
import { useDecisionResponse } from "./useDecisionResponse.js";
import { shortcutDisplay } from "../shortcuts.js";
import { sessionDisplayTitle } from "../session-title.js";
import { Board } from "./Board.js";
import { BoardFiltersSheet, BoardFilterStrip, BoardFilterTools } from "./BoardFilters.js";
import type { SessionsViewMode } from "../sessions-view-mode.js";
import { loadSessionsListWidth, saveSessionsListWidth, type SessionsPreviewLayout } from "../sessions-preview-layout.js";
import { useSessionsPreviewLayout } from "../use-sessions-preview-layout.js";
import { dispatchVirtualViewportIntent } from "../viewport-intent.js";
import { virtualTargetScrollAdjustment } from "./MeasuredVirtualList.js";
import type { PreviewNavigationControls } from "./usePreviewNavigationRegistration.js";
import { SegmentedControl } from "./ui/ChoiceControls.js";
import { worktreeSetupNoticeSessionIds } from "../worktree-setup-notice.js";
import { SessionsListNotices } from "./SessionsListNotices.js";
import { SessionGroupTabs } from "./SessionGroupTabs.js";
import { SessionsAppBar } from "./SessionsAppBar.js";
import { sessionGroupFullName, sessionGroupLabels, sessionGroupRunnerId } from "../session-groups.js";
import { LEGACY_CHATS_SPLIT_KEY, parseLegacyWorkspaceLocationKey } from "../projects.js";
import { runnerDisplay } from "../runners.js";
import { normalizeSessionsQuery, searchInboxSplits, sessionMatchesQuery } from "../sessions-search.js";
import { sessionIdMatcher } from "../session-id-query.js";
import { SessionsNoMatches, SessionsSearchField } from "./SessionsSearch.js";
import { SessionsListSkeleton, SessionsPreviewSkeleton, SessionsSituationState } from "./SessionsStates.js";
import { SessionsArrivalFailed, useSessionsArrivalWait } from "./SessionsStates.js";
import { SessionPlaceholder } from "./SessionPlaceholder.js";
import { LazySessionBoundary } from "./LazySessionBoundary.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { sessionsSituation, sessionsSituationOffersNewSession, sessionsSyncingCount } from "../sessions-states.js";
import { sessionsToRestore } from "../sessions-states.js";
import { useOpenSearchPalette } from "./search-palette-context.js";
import { State, useSnapshotState } from "./State.js";
import { StaleContent } from "./StaleContent.js";
import { useRemovedFocus } from "./useRemovedFocus.js";
import { sessionReadingTarget } from "../focus-zones.js";
import { INBOX_VIEW_PROBE, reportRenderProbe } from "./render-probe.js";
import { scheduleIdleWork } from "../deferred-load.js";
import { clearPrimedSessionOpens, primeSessionOpen } from "../session-open-prefetch.js";
import { hasSavedFollowTailAnchor } from "../useFollowTail.js";

// One shared load, so the list can fetch the session surface's code while the browser is idle and
// the first open does not wait for it (#5222). A failed load is forgotten and retried on next use.
let sessionDetailModule: Promise<typeof import("./SessionDetail.js")> | null = null;
let loadedSessionDetail: ComponentType<SessionDetailProps> | null = null;
function loadSessionDetailModule(): Promise<typeof import("./SessionDetail.js")> {
  sessionDetailModule ??= import("./SessionDetail.js").then((module) => {
    loadedSessionDetail = module.SessionDetail;
    return module;
  }, (error: unknown) => {
    sessionDetailModule = null;
    throw error;
  });
  return sessionDetailModule;
}
/**
 * A lazy component's first render suspends on the promise its loader returns, even when the code
 * has already loaded, and React then holds the surface's reveal back to pace fallbacks, which
 * delayed a phone's first opening by about 200 ms (#5222). Once the code has loaded, the loader
 * answers with a thenable that settles at once, which React reads in that same render.
 */
const SessionDetail = lazy(() => {
  const loaded = loadedSessionDetail;
  if (loaded) {
    const settled: PromiseLike<{ default: ComponentType<SessionDetailProps> }> = {
      then: (fulfilled) => { fulfilled?.({ default: loaded }); return settled as never; },
    };
    return settled as Promise<{ default: ComponentType<SessionDetailProps> }>;
  }
  return loadSessionDetailModule().then((module) => ({ default: module.SessionDetail }));
});
// Opened only on demand, so it stays out of the Inbox entry budget (#5222).
const SnoozeDialog = lazy(() => import("./SnoozeDialog.js").then(module => ({ default: module.SnoozeDialog })));
const CreateProjectDialog = lazy(() => import("./CreateProjectDialog.js").then(module => ({ default: module.CreateProjectDialog })));
const CampaignClosureReports = lazy(() => import("./CampaignClosureReports.js").then(module => ({ default: module.CampaignClosureReports })));
const HistoricalEvidenceAccess = lazy(() => import("./HistoricalEvidenceAccess.js").then(module => ({ default: module.HistoricalEvidenceAccess })));

const PROJECT_PIN_KEY = "wollipog.projects.pinned";
const SEEN_DWELL_MS = 1_500;
/** Before the split area is measured, the list keeps its minimum rows (sessions-split.ts). */
const UNMEASURED_SPLIT: SessionsSplitGeometry = { area: 0, rowHeight: 0, pad: 0 };
const inboxScrollPositions = new LruMap<string, number>(128);
/** Why the context menu cannot fork a session no preview has loaded: only its transcript knows the
 * checkpoint a fork starts from. */
const FORK_NEEDS_TRANSCRIPT_REASON = "Open the session to fork its latest turn.";
const EMPTY_SESSIONS: ReadonlyMap<string, SessionView> = new Map();
const EMPTY_PROJECTS: ReadonlyMap<string, ProjectView> = new Map();
const EMPTY_RUNNERS: ReadonlyMap<string, RunnerView> = new Map();
const EMPTY_BOXES: ReadonlyMap<string, BoxView> = new Map();
const EMPTY_REMINDERS: ReadonlyMap<string, SessionReminderView> = new Map();
const EMPTY_DISMISSALS: ReadonlySet<string> = new Set();
const EMPTY_INBOX_STATE: InboxState = {
  selectedSessionId: null,
  splitKey: null,
  selectionCleared: false,
  splitRatio: INBOX_SPLIT_RATIO_DEFAULT,
  selectedBySplit: new Map(),
};
const EMPTY_PROJECTS_LIST: ProjectView[] = [];
const EMPTY_MACHINE_LOGINS: Array<{ runnerId: string; login: NonNullable<RunnerView["providerLogins"]>[number] }> = [];
const EMPTY_SPLITS: InboxSplit[] = [];
const EMPTY_REMINDER_SPLITS: { ordinary: InboxSplit[]; snoozed: InboxSplit[] } = {
  ordinary: EMPTY_SPLITS,
  snoozed: EMPTY_SPLITS,
};
const EMPTY_GROUP_LABELS = new Map<string | null, ReturnType<typeof sessionGroupLabels> extends Map<string | null, infer V> ? V : never>();
const EMPTY_ENTRIES: InboxListEntry[] = [];
const EMPTY_THREADED_ENTRIES: Array<InboxListEntry & { thread: InboxThreadPosition }> = [];
const EMPTY_IDS: string[] = [];
const EMPTY_STRING_SET: Set<string> = new Set();
const EMPTY_SESSION_LIST: SessionView[] = [];

function sameNewSessionPreset(a: NewSessionPreset | undefined, b: NewSessionPreset | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.projectId === b.projectId &&
    a.runnerId === b.runnerId &&
    a.workspaceId === b.workspaceId &&
    a.projectLocationId === b.projectLocationId &&
    a.projectName === b.projectName;
}

function sessionMatchesLegacySplit(
  session: SessionView | undefined,
  splitKey: string,
  parsedTarget: { runnerId: string; workspaceId: string } | null,
): session is SessionView {
  if (!session || session.archived) return false;
  if (splitKey === LEGACY_CHATS_SPLIT_KEY) return session.workspaceId == null;
  return parsedTarget !== null &&
    session.runnerId === parsedTarget.runnerId &&
    session.workspaceId === parsedTarget.workspaceId;
}

function legacyPresetForSession(session: SessionView, splitKey: string): NewSessionPreset {
  if (splitKey === LEGACY_CHATS_SPLIT_KEY) return { projectId: null };
  return {
    runnerId: session.runnerId,
    workspaceId: session.workspaceId!,
    projectName: session.workspaceName ?? session.workspaceId!,
  };
}

function sameSeenMap(a: SeenMap, b: SeenMap): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i]!;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function deriveExpandedListContext(
  state: StoreState,
  options: {
    pinnedProjects: ReadonlySet<string>;
    pinnedSessions: ReadonlySet<string>;
    collapsedThreads: ReadonlySet<string>;
    reminderMode: ReminderInboxMode;
    normalizedQuery: string;
    heldOrder?: readonly string[] | null;
  },
): { activeSplit: InboxSplit | null; liveIds: string[]; displayedIds: string[] } {
  const named = sessionIdMatcher(options.normalizedQuery);
  const base = buildInboxSplits(
    state.sessions.values(),
    options.pinnedProjects,
    options.pinnedSessions,
    state.projects.values(),
    state.projectsSupported,
    named,
  );
  const filtered = filterInboxSplitsForReminderMode(base, state.reminders, options.reminderMode, options.pinnedSessions, named);
  const split = inboxSplitByKey(filtered, state.inbox.splitKey);
  const matching = (split?.sessions ?? [])
    .filter((session) => sessionMatchesQuery(
      session,
      options.normalizedQuery,
      inboxProjectName(session, state.projectsSupported ? state.projects : undefined),
    ))
    .map((session) => ({ session }));
  const ordered = options.heldOrder
    ? reconcileInboxItems(options.heldOrder, matching, (entry) => entry.session.id)
    : matching;
  const threaded = threadInboxRows(ordered, options.collapsedThreads, [...state.sessions.values()], named);
  return {
    activeSplit: split,
    liveIds: matching.map((entry) => entry.session.id),
    displayedIds: threaded.map((entry) => entry.session.id),
  };
}

export function filterInboxSplitsForReminderMode(
  baseSplits: readonly InboxSplit[],
  reminders: ReadonlyMap<string, SessionReminderView>,
  mode: ReminderInboxMode,
  pinnedSessions: ReadonlySet<string> = new Set(),
  named?: ((sessionId: string) => boolean) | null,
): InboxSplit[] {
  const familySessions = baseSplits.find((split) => split.kind === "all")?.sessions;
  return baseSplits.map((split) => {
    const visibleSessions = split.sessions.filter((session) => sessionVisibleForReminderMode(
      session, reminders.get(session.id), mode,
    ));
    // Durable Project counts can exceed the locally loaded catalog. Preserve that server-owned
    // total in Active, subtracting only reminder-hidden rows we can prove locally. Snoozed is a
    // local reminder projection and therefore counts its exact visible membership.
    const hiddenLocalCount = split.sessions.length - visibleSessions.length;
    const count = mode === "snoozed"
      ? visibleSessions.length
      : Math.max(0, split.count - hiddenLocalCount);
    return {
      ...split,
      sessions: sortSessionsForReminders(visibleSessions, reminders, mode, pinnedSessions, familySessions, named),
      count,
      blockedCount: visibleSessions.reduce((total, session) => total + Number(isInboxBlocked(session)), 0),
    };
  });
}

export function pageInboxPreview(
  scroll: Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop" | "scrollTo"> &
    Partial<Pick<HTMLElement, "dispatchEvent">> | null | undefined,
  direction: "next" | "previous",
  beginProgrammaticScroll: ((direction: "next" | "previous") => void) | null | undefined,
): void {
  if (!scroll) return;
  const canMove = direction === "next"
    ? scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 0.5
    : scroll.scrollTop > 0.5;
  if (!canMove) {
    // Paging backward at the head moves nothing and must not claim preview ownership, but the
    // transcript still needs to hear the upward claim: it is how a bounded window fetches history.
    if (direction === "previous") dispatchVirtualViewportIntent(scroll, "up");
    return;
  }
  dispatchVirtualViewportIntent(scroll, direction === "next" ? "down" : "up");
  beginProgrammaticScroll?.(direction);
  const target = scroll.scrollTop + (direction === "next" ? 1 : -1) * scroll.clientHeight;
  // Following live output can leave a browser-native smooth scroll in flight after its scheduled
  // follow frames are canceled. A discrete keyboard page must replace that animation atomically;
  // starting another smooth scroll can be coalesced with the older one and leave the viewport
  // untouched in Chromium.
  scroll.scrollTo({ top: target, behavior: "auto" });
}

export interface InboxViewProps {
  assistantConfirmations?: readonly AssistantThreadConfirmations[];
  /** The Sessions destination's presentation: the project-grouped list or the status board. */
  viewMode?: SessionsViewMode;
  /** The Sessions tab the URL names (docs/design-system.md §10.1): a split key, null for All, or
   * undefined when the URL names none and the last-used tab applies. */
  routeSplit?: SessionsTab;
  expandedSessionId?: string | null;
  sourceLocation?: SourceLocation;
  campaignTarget?: import("../navigation.js").CampaignTarget;
  attentionTarget?: AttentionTarget;
  /** App-shell control cluster forwarded into the expanded session's unified bar on desktop. */
  topbarControls?: ReactNode;
  rightPanel: RightPanelState;
  onOpenTerminal: () => void;
  /** The bottom terminal dock is open; a phone's expanded session hides its composer for it (#2866). */
  terminalOpen?: boolean;
  onHideTerminal?: () => void;
  /** The Pinned Summary's state; the expanded session shows it. */
  pinnedSummary?: PinnedSummaryState;
  focusComposerSessionId?: string | null;
  onComposerFocusConsumed?: () => void;
  onExpand?: (sessionId: string, focusComposer: boolean) => void;
  onCollapse?: () => void;
  onNewSession?: (preset?: NewSessionPreset) => void;
  onShortcutNewSessionPresetChange?: (preset?: NewSessionPreset) => void;
  /** Opens the Keyboard Shortcuts reference from the page ⋯ menu. */
  onOpenShortcuts?: () => void;
}

/**
 * The session the list previews or expands. The list renders for every session's paced upsert while
 * an agent streams, four times a second; the session renders only when its own props change (#2872).
 */
const InboxSessionDetail = memo(SessionDetail);

export function InboxView({
  assistantConfirmations = [],
  viewMode = "list",
  routeSplit,
  expandedSessionId = null,
  sourceLocation,
  campaignTarget,
  attentionTarget,
  topbarControls,
  rightPanel,
  onOpenTerminal,
  terminalOpen = false,
  onHideTerminal,
  pinnedSummary,
  focusComposerSessionId = null,
  onComposerFocusConsumed,
  onExpand,
  onCollapse,
  onNewSession,
  onShortcutNewSessionPresetChange,
  onOpenShortcuts,
}: InboxViewProps) {
  const reportDecision = useDecisionResponse();
  const api = useApi();
  const { confirm, showToast, showUndo } = useFeedback();
  const markResultReviewed = useMarkResultReviewed();
  const expanded = expandedSessionId !== null;
  const [query, setQuery] = useState("");
  // The INPUT stays on `query` so typing is never dropped a frame; the filtering reads the deferred
  // value, so a keystroke in a 200-session inbox does not block on re-filtering and re-rendering
  // the list before the character appears.
  const deferredQuery = useDeferredValue(query);
  const normalizedQuery = normalizeSessionsQuery(deferredQuery);
  const hasQuery = !expanded && normalizedQuery !== "";
  // Pause all list/board store subscriptions while expanded full-screen so background traffic
  // triggers zero InboxView renders or split derivations; while visible with no search query,
  // ignore streaming-only upserts so only leaf rows update (#5192).
  const sessions = useStoreSelector(
    (state) => (expanded ? EMPTY_SESSIONS : state.sessions),
    expanded ? Object.is : (hasQuery ? Object.is : sessionsEqualIgnoringStreaming),
  );
  const projects = useStoreSelector((state) => (expanded ? EMPTY_PROJECTS : state.projects));
  const allProjects = useMemo(() => (expanded ? EMPTY_PROJECTS_LIST : [...projects.values()]), [expanded, projects]);
  const projectsSupported = useStoreSelector((state) => state.projectsSupported);
  const sessionRemindersSupported = useStoreSelector((state) => state.sessionRemindersSupported);
  const indefiniteSessionRemindersSupported = useStoreSelector((state) => state.indefiniteSessionRemindersSupported);
  const reminders = useStoreSelector((state) => (expanded ? EMPTY_REMINDERS : state.reminders));
  const expandedReminder = useStoreSelector((state) =>
    expanded && expandedSessionId && state.sessionRemindersSupported
      ? state.reminders.get(expandedSessionId)
      : undefined);
  // Track only fields that can change whether the expanded session belongs to the active split
  // (e.g., a snoozed session returning when its reminder fires, archival, or project/split change),
  // ignoring streaming updates and unrelated session churn.
  const expandedSessionMembershipKey = useStoreSelector((state) => {
    if (!expanded || !expandedSessionId) return "";
    const target = state.sessions.get(expandedSessionId);
    if (!target) return "missing";
    const reminder = state.reminders.get(expandedSessionId);
    return `${target.archived ? 1 : 0}:${target.projectId ?? ""}:${target.runnerId}:${target.workspaceId ?? ""}:${target.parentSessionId ?? ""}:${reminder?.state ?? ""}:${state.inbox.splitKey ?? ""}`;
  });
  const accessScopeManagementSupported = useStoreSelector((state) => state.accessScopeManagementSupported);
  const projectCreationRetrySupported = useStoreSelector(projectCreationRetryAvailable);
  const stopBeforeArchiveSupported = useStoreSelector((state) => state.stopBeforeArchiveSupported);
  const runners = useStoreSelector((state) => (expanded ? EMPTY_RUNNERS : state.runners));
  const boxes = useStoreSelector((state) => (expanded ? EMPTY_BOXES : state.boxes));
  const worktreeSetupConfigSupported = useStoreSelector((state) => state.worktreeSetupConfigSupported);
  const worktreeSetupNoticeDismissals = useStoreSelector((state) => (expanded ? EMPTY_DISMISSALS : state.worktreeSetupNoticeDismissals));
  const snapshotLoaded = useStoreSelector((state) => state.snapshotLoaded);
  const inbox = useStoreSelector((state) => (expanded ? EMPTY_INBOX_STATE : state.inbox));
  const storeState = useStoreValueSource((state) => state);
  const {
    navigate,
    loadSession,
    beginSessionDetailLoad,
    beginSessionsBackfill,
    setInboxPersistenceEnabled,
    setInboxSelection,
    setInboxSplit,
    setInboxRatio,
  } = useStoreActions();
  const instanceScope = useInstanceScope();
  const isMobile = useIsMobile();
  // Preview Right applies in windows 1100px and wider only (§6.3, #2219): the compact tier stacks.
  const isCompact = useIsCompact();
  const [previewLayout, setPreviewLayout] = useSessionsPreviewLayout();
  // Only active interactions hold the list. Follow-up priorities change infrequently, so a
  // focused window or a resting pointer must not keep actionable sessions in an old position.
  const boardMode = viewMode === "board" && expandedSessionId === null;
  // The phone Board's column (#2216) lives here rather than in the Board, which No Matches replaces
  // while a search finds nothing; it is forgotten when the Board closes.
  const [boardColumn, setBoardColumn] = useState<BoardColumn | null>(null);
  if (!boardMode && boardColumn !== null) setBoardColumn(null);
  const [seen, setSeen] = useState(() => loadSeen(instanceScope));
  const seenRef = useRef(seen);
  seenRef.current = seen;
  const [pinnedProjects, setPinnedProjects] = useState(() => loadKeySet(PROJECT_PIN_KEY, instanceScope));
  const [pinnedSessions, setPinnedSessions] = useState(() => loadKeySet(SESSION_PIN_KEY, instanceScope));
  // Parents whose thread the user collapsed (#896), remembered per instance like pins.
  const [collapsedThreads, setCollapsedThreads] = useState(() => loadKeySet(INBOX_COLLAPSED_THREADS_KEY, instanceScope));
  // Enter may arrive before the deferred filter has committed. Keep the request in React state so
  // the handoff uses the rows for the exact query the input displays, never the previous result set.
  const [searchFocusPending, setSearchFocusPending] = useState(false);
  // The phone app bar's search mode (#2211): the bar is the field and Cancel. A query kept from
  // before (a session opened from the results, or a desktop narrowed to a phone) keeps it open.
  const [phoneSearchOpen, setPhoneSearchOpen] = useState(false);
  const openSearchPalette = useOpenSearchPalette();
  const [creatingProject, setCreatingProject] = useState(false);
  const [reminderMode, setReminderMode] = useState<ReminderInboxMode>("ordinary");
  const [snoozeSessionId, setSnoozeSessionId] = useState<string | null>(null);
  const [snoozeReturnFocusRef, setSnoozeReturnFocusRef] = useState<{ current: HTMLElement | null } | undefined>(undefined);
  const [snoozeDialogLoaded, setSnoozeDialogLoaded] = useState(false);
  useEffect(() => {
    if (!snoozeSessionId || snoozeDialogLoaded) return;
    let active = true;
    // Mount the complete dialog together: a placeholder modal would move focus and expose an
    // incomplete phone sheet before its choices and footer arrive.
    void import("./SnoozeDialog.js").then(() => {
      if (active) setSnoozeDialogLoaded(true);
    }, () => {
      if (!active) return;
      snoozeReturnFocusRef?.current?.focus();
      setSnoozeReturnFocusRef(undefined);
      setSnoozeSessionId(null);
      showToast("The reminder dialog could not load. Reload the page to try again.", { tone: "error" });
    });
    return () => { active = false; };
  }, [snoozeSessionId, snoozeDialogLoaded, snoozeReturnFocusRef, showToast]);
  const snoozeSessionTitle = useStoreSelector((state) =>
    snoozeSessionId ? sessionDisplayTitle(state.sessions.get(snoozeSessionId)?.title ?? "") : "");
  const snoozeReminder = useStoreSelector((state) =>
    snoozeSessionId ? state.reminders.get(snoozeSessionId) : undefined);
  // `unread` is read when the menu opens, so Mark Unread / Mark Read keeps its label while the menu
  // is open even when the seen dwell marks the newly selected row read under it (#2214).
  const [sessionMenu, setSessionMenu] = useState<(SessionContextMenuState & { unread: boolean }) | null>(null);
  const [renameSession, setRenameSession] = useState<{
    sessionId: string;
    returnFocusRef?: { current: HTMLElement | null };
  } | null>(null);
  const [splitGeometry, setSplitGeometry] = useState<SessionsSplitGeometry>(UNMEASURED_SPLIT);
  const [listWidth, setListWidth] = useState(() => loadSessionsListWidth(instanceScope));
  const machineProviderLogins = useMemo(() => (expanded ? EMPTY_MACHINE_LOGINS : [...runners.values()].flatMap((runner) =>
    (runner.providerLogins ?? [])
      .filter((login) => !login.sessionId && login.status !== "succeeded" && login.status !== "cancelled")
      .map((login) => ({ runnerId: runner.runnerId, login })))), [expanded, runners]);
  const [heldOrder, setHeldOrder] = useState<string[] | null>(null);
  const heldOrderRef = useRef<string[] | null>(null);
  heldOrderRef.current = heldOrder;
  const [busySessionIds, setBusySessionIds] = useState<Set<string>>(() => new Set());
  const busySessionIdsRef = useRef(new Set<string>());
  const viewRef = useRef<HTMLDivElement>(null);
  const previewNavigationRef = useRef<PreviewNavigationControls | null>(null);
  const [previewForkControls, setPreviewForkControls] = useState<PreviewForkControls | null>(null);
  const registerPreviewNavigation = useCallback((controls: PreviewNavigationControls | null) => {
    previewNavigationRef.current = controls;
  }, []);
  const listRef = useRef<HTMLDivElement | null>(null);
  const seenTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const activePointerIdsRef = useRef(new Set<number>());
  const activeTouchRef = useRef(false);
  const sessionMenuOpenRef = useRef(false);
  sessionMenuOpenRef.current = sessionMenu !== null;
  const structuralOrderKeyRef = useRef<string | null>(null);
  const liveIdsRef = useRef<string[]>([]);
  const displayedIdsRef = useRef<string[]>([]);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const previousSurfaceRef = useRef<{ expanded: boolean; sessionId: string | null } | null>(null);
  const pendingSurfaceEffectRef = useRef<{
    previous: { expanded: boolean; sessionId: string | null } | null;
    savedScrollTop: number;
  } | null>(null);
  const listRevealFrameRef = useRef<number | null>(null);
  const cancelListRevealRef = useRef<(() => void) | null>(null);
  const expandedSessionIdRef = useRef(expandedSessionId);
  expandedSessionIdRef.current = expandedSessionId;
  const mountedRef = useRef(true);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const selectedSessionIdRef = useRef(inbox.selectedSessionId);
  selectedSessionIdRef.current = inbox.selectedSessionId;
  type TriageDetailRead = {
    sessionId: string;
    load: ReturnType<typeof beginSessionDetailLoad>;
    selection: string | null;
    expanded: string | null;
  };
  const triageDetailReadsRef = useRef(new Map<string, TriageDetailRead>());
  const activeTriageDetailReadsRef = useRef(new Set<TriageDetailRead>());

  useLayoutEffect(() => {
    for (const pending of activeTriageDetailReadsRef.current) {
      if (!pending.load.isCurrent()) {
        pending.load.cancel();
        activeTriageDetailReadsRef.current.delete(pending);
        if (triageDetailReadsRef.current.get(pending.sessionId) === pending) triageDetailReadsRef.current.delete(pending.sessionId);
      } else if (pending.selection !== inbox.selectedSessionId || pending.expanded !== expandedSessionId) {
        // Moving through the list releases coordination, but preserves the action already issued.
        // Keep its fence owned until settlement so leaving this component can still cancel it.
        if (triageDetailReadsRef.current.get(pending.sessionId) === pending) triageDetailReadsRef.current.delete(pending.sessionId);
      }
    }
  }, [sessions, inbox.selectedSessionId, expandedSessionId]);

  useLayoutEffect(() => () => {
    for (const pending of activeTriageDetailReadsRef.current) pending.load.cancel();
    activeTriageDetailReadsRef.current.clear();
    triageDetailReadsRef.current.clear();
  }, [api, beginSessionDetailLoad, instanceScope]);

  const clearHeldOrder = useCallback(() => {
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = null;
    heldOrderRef.current = null;
    setHeldOrder(null);
  }, []);

  const beginBusy = useCallback((sessionId: string) => {
    if (busySessionIdsRef.current.has(sessionId)) return false;
    busySessionIdsRef.current.add(sessionId);
    setBusySessionIds(new Set(busySessionIdsRef.current));
    return true;
  }, []);
  const endBusy = useCallback((sessionId: string) => {
    busySessionIdsRef.current.delete(sessionId);
    setBusySessionIds(new Set(busySessionIdsRef.current));
  }, []);

  const selectSession = useCallback((sessionId: string | null, splitKey: string | null, repair = false) => {
    setInboxSelection(sessionId, splitKey, !isMobile, repair);
  }, [isMobile, setInboxSelection]);
  const selectSplit = useCallback((splitKey: string | null) => {
    clearHeldOrder();
    setInboxSplit(splitKey, !isMobile);
    // Tabs change the URL (§10.1): a tab can be linked to, and Back returns to the previous one.
    // An expanded session owns the URL, and its list's tabs are not on screen.
    if (expandedSessionId === null) navigate({ name: viewMode === "board" ? "board" : "inbox", split: splitKey });
  }, [clearHeldOrder, expandedSessionId, isMobile, navigate, setInboxSplit, viewMode]);

  // A tab named by the URL (a link, Back or Forward) selects that tab. A URL that names none keeps
  // the tab last used on this device.
  const inboxSplitKey = inbox.splitKey;
  const inboxSplitKeyRef = useRef(inboxSplitKey);
  inboxSplitKeyRef.current = inboxSplitKey;
  // Widening from a phone restores the desktop's remembered Inbox state (the layout effect below),
  // which can name another tab than the URL does. The URL is what Back and reload return to, so it
  // is applied again after that restore, even when it matched the phone's tab before it.
  const wasMobileRef = useRef(isMobile);
  useEffect(() => {
    const persistenceResumed = wasMobileRef.current && !isMobile;
    wasMobileRef.current = isMobile;
    if (routeSplit === undefined) return;
    if (!persistenceResumed && routeSplit === inboxSplitKeyRef.current) return;
    clearHeldOrder();
    setInboxSplit(routeSplit, !isMobile);
  }, [routeSplit, isMobile]); // eslint-disable-line react-hooks/exhaustive-deps -- applied when the URL or the breakpoint changes

  useLayoutEffect(() => {
    setInboxPersistenceEnabled(!isMobile);
  }, [isMobile, setInboxPersistenceEnabled]);

  const captureListRef = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    if (node) node.scrollTop = inboxScrollPositions.get(instanceScope) ?? 0;
  }, [instanceScope]);


  // Escape's focus handoff has to wait for the DEFERRED query to catch up, not just the immediate
  // one. Clearing `query` re-renders urgently with the OLD deferredQuery, so the zero state is
  // still mounted a frame later — the handoff focused the state, and the deferred commit then
  // replaced that node with `.inbox-list`, dropping focus to <body>. Before deferral, clearing the
  // query remounted the list before the frame ran, which is why this is new.
  // STATE, not a ref. A ref mutation schedules nothing: pressing Escape in an ALREADY-empty search
  // box left `setQuery("")` a no-op, no dependency changed, and the effect never ran — so focus
  // stayed in the input, the typing context stayed active, and every Inbox shortcut stayed disabled.
  // The request has to be something React can see change.
  const [exitPending, setExitPending] = useState(false);
  useEffect(() => {
    if (!exitPending || query !== "" || deferredQuery !== "") return;
    setExitPending(false);
    // The board has no grid to hand focus to, so it takes it only when No Matches' Clear Search
    // left with it (#2200); Escape in the field keeps it there, as before.
    const active = document.activeElement;
    const focusLost = !active || active === document.body || !active.isConnected;
    (listRef.current ?? viewRef.current?.querySelector<HTMLElement>(".inbox-state") ??
      viewRef.current?.querySelector<HTMLElement>(".inbox-skeleton") ??
      (focusLost ? viewRef.current?.querySelector<HTMLElement>(".board-wrap") : null))?.focus();
  }, [exitPending, query, deferredQuery]);

  const exitSearch = useCallback(() => {
    setQuery("");
    setExitPending(true);
    setSearchFocusPending(false);
  }, []);

  // Typing CANCELS a pending handoff. Escape on a nonempty query, then a new search before the
  // deferred value converged, used to leave the request armed: clearing the second search with
  // Backspace fired the stale handoff and stole focus out of the box the user was still typing in.
  const changeQuery = useCallback((next: string) => {
    setQuery(next);
    setExitPending(false);
    setSearchFocusPending(false);
  }, []);

  useEffect(() => {
    window.addEventListener("wollipog:clear-inbox-query", exitSearch);
    return () => window.removeEventListener("wollipog:clear-inbox-query", exitSearch);
  }, [exitSearch]);

  useEffect(() => {
    setSeen(loadSeen(instanceScope));
    setPinnedProjects(loadKeySet(PROJECT_PIN_KEY, instanceScope));
    setPinnedSessions(loadKeySet(SESSION_PIN_KEY, instanceScope));
    setCollapsedThreads(loadKeySet(INBOX_COLLAPSED_THREADS_KEY, instanceScope));
    setListWidth(loadSessionsListWidth(instanceScope));
  }, [instanceScope]);

  useEffect(() => {
    if (expanded || !projectsSupported) return;
    const stored = loadKeySet(PROJECT_PIN_KEY, instanceScope);
    const migrated = migrateInboxProjectPins(stored, projects.values());
    if (stored.size === migrated.size && [...stored].every((key) => migrated.has(key))) return;
    saveKeySet(PROJECT_PIN_KEY, migrated, instanceScope);
    setPinnedProjects(migrated);
  }, [expanded, instanceScope, projects, projectsSupported]);

  useEffect(() => {
    if (expanded) return;
    // Sync any seen updates written while expanded (by SessionDetail or expanded dwell) on return.
    setSeen((current) => {
      const latest = loadSeen(instanceScope);
      return sameSeenMap(current, latest) ? current : latest;
    });
  }, [expanded, instanceScope]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (seenTimerRef.current !== null) window.clearTimeout(seenTimerRef.current);
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
      cancelListRevealRef.current?.();
    };
  }, []);

  // The sessions a query names by ID (#4240), or null for any other query, which leaves the splits alone.
  const named = useMemo(() => sessionIdMatcher(normalizedQuery), [normalizedQuery]);
  const baseSplits = useMemo(() => (expanded ? EMPTY_SPLITS : buildInboxSplits(
    sessions.values(),
    pinnedProjects,
    pinnedSessions,
    projects.values(),
    projectsSupported,
    named,
  )), [expanded, named, pinnedProjects, pinnedSessions, projects, projectsSupported, sessions]);
  const reminderSplits = useMemo(() => (expanded ? EMPTY_REMINDER_SPLITS : {
    ordinary: filterInboxSplitsForReminderMode(baseSplits, reminders, "ordinary", pinnedSessions, named),
    snoozed: filterInboxSplitsForReminderMode(baseSplits, reminders, "snoozed", pinnedSessions, named),
  }), [baseSplits, expanded, named, reminders, pinnedSessions]);
  const splits = reminderSplits[reminderMode];
  const machineName = useMemo(() => {
    const boxByRunner = new Map([...boxes.values()].map((box) => [box.runnerId, box]));
    return (runnerId: string) => runnerDisplay(runners.get(runnerId), boxByRunner.get(runnerId), runnerId).name;
  }, [boxes, runners]);
  // Two groups with one name each add their machine (#2180).
  const groupLabels = useMemo(() => (expanded ? EMPTY_GROUP_LABELS : sessionGroupLabels(baseSplits, machineName)), [baseSplits, expanded, machineName]);
  const activeSplit = expanded ? null : inboxSplitByKey(splits, inbox.splitKey);
  const snoozedActiveSplit = expanded ? null : inboxSplitByKey(reminderSplits.snoozed, inbox.splitKey);
  const snoozedCount = snoozedActiveSplit?.count ?? 0;
  const durableExpandedPresetCacheRef = useRef<{
    projects: ReadonlyMap<string, ProjectView> | null;
    splitKey: string | null;
    pinnedProjects: ReadonlySet<string> | null;
    preset: NewSessionPreset | undefined;
  }>({
    projects: null,
    splitKey: null,
    pinnedProjects: null,
    preset: undefined,
  });
  // Resolve the expanded durable-project New Session preset inside the selector with sameNewSessionPreset
  // so unrelated project_upsert count updates never re-render expanded InboxView, while session_upsert /
  // session_event publications short-circuit in O(1) when state.projects is unchanged.
  const expandedDurableNewSessionPreset = useStoreSelector((state): NewSessionPreset | undefined => {
    const cache = durableExpandedPresetCacheRef.current;
    if (!expanded || !state.projectsSupported) {
      cache.projects = null;
      cache.splitKey = null;
      cache.pinnedProjects = null;
      cache.preset = undefined;
      return undefined;
    }
    const splitKey = state.inbox.splitKey;
    if (
      cache.projects === state.projects &&
      cache.splitKey === splitKey &&
      cache.pinnedProjects === pinnedProjects
    ) {
      return cache.preset;
    }
    const preset = resolveDurableInboxNewSessionPreset(state.projects.values(), splitKey, pinnedProjects);
    cache.projects = state.projects;
    cache.splitKey = splitKey;
    cache.pinnedProjects = pinnedProjects;
    cache.preset = preset;
    return preset;
  }, sameNewSessionPreset);
  const legacyExpandedPresetCacheRef = useRef<{
    splitKey: string | null;
    parsedTarget: { runnerId: string; workspaceId: string } | null;
    sessions: ReadonlyMap<string, SessionView> | null;
    matchedSessionId: string | null;
    preset: NewSessionPreset | undefined;
  }>({
    splitKey: null,
    parsedTarget: null,
    sessions: null,
    matchedSessionId: null,
    preset: undefined,
  });
  const expandedLegacyNewSessionPreset = useStoreSelector((state): NewSessionPreset | undefined => {
    const cache = legacyExpandedPresetCacheRef.current;
    if (!expanded || state.projectsSupported) {
      cache.sessions = null;
      cache.matchedSessionId = null;
      cache.preset = undefined;
      return undefined;
    }
    const splitKey = state.inbox.splitKey;
    if (splitKey === null) {
      cache.splitKey = null;
      cache.parsedTarget = null;
      cache.sessions = state.sessions;
      cache.matchedSessionId = null;
      cache.preset = undefined;
      return undefined;
    }
    if (cache.splitKey !== splitKey) {
      cache.splitKey = splitKey;
      cache.parsedTarget = splitKey === LEGACY_CHATS_SPLIT_KEY ? null : parseLegacyWorkspaceLocationKey(splitKey);
      cache.sessions = null;
      cache.matchedSessionId = null;
      cache.preset = undefined;
    }
    if (splitKey !== LEGACY_CHATS_SPLIT_KEY && cache.parsedTarget === null) {
      cache.sessions = state.sessions;
      cache.matchedSessionId = null;
      cache.preset = undefined;
      return undefined;
    }
    // O(1) fast path: streaming-only upserts and non-session publications never change legacy split membership.
    if (cache.sessions !== null && sameSessionsStructuralToken(cache.sessions, state.sessions)) {
      cache.sessions = state.sessions;
      return cache.preset;
    }
    // O(1) incremental delta path: classify the exact single-session change without scanning the catalog,
    // including when the remembered legacy workspace is currently empty or an unrelated session changes.
    if (cache.sessions !== null) {
      const delta = singleSessionMapDeltaFrom(cache.sessions, state.sessions);
      if (delta) {
        const wasMatch = sessionMatchesLegacySplit(delta.prevSession, splitKey, cache.parsedTarget);
        const isMatch = sessionMatchesLegacySplit(delta.nextSession, splitKey, cache.parsedTarget);
        if (!wasMatch && !isMatch) {
          cache.sessions = state.sessions;
          return cache.preset;
        }
        if (!wasMatch && isMatch) {
          if (cache.matchedSessionId === null) {
            cache.sessions = state.sessions;
            cache.matchedSessionId = delta.sessionId;
            cache.preset = legacyPresetForSession(delta.nextSession!, splitKey);
            return cache.preset;
          }
          if (delta.prevSession === undefined) {
            // A newly created session appends to the end of state.sessions, so it cannot precede `matchedSessionId`.
            cache.sessions = state.sessions;
            return cache.preset;
          }
          // An earlier archived session may have returned ahead of `matchedSessionId` with an updated
          // workspace display name; fall through to find the first unarchived match in Map order.
        } else if (wasMatch && !isMatch) {
          if (delta.sessionId !== cache.matchedSessionId) {
            cache.sessions = state.sessions;
            return cache.preset;
          }
          // The leading matched session left; fall through to find the next match (if any).
        } else {
          // Both before and after match the split.
          if (delta.sessionId !== cache.matchedSessionId) {
            cache.sessions = state.sessions;
            return cache.preset;
          }
          const nextPreset = legacyPresetForSession(delta.nextSession!, splitKey);
          cache.sessions = state.sessions;
          if (sameNewSessionPreset(cache.preset, nextPreset)) return cache.preset;
          cache.preset = nextPreset;
          return cache.preset;
        }
      }
    }
    // Initial snapshot, split switch, or leading-match membership change: scan once with plain string comparison.
    cache.sessions = state.sessions;
    cache.matchedSessionId = null;
    cache.preset = undefined;
    for (const session of state.sessions.values()) {
      if (!sessionMatchesLegacySplit(session, splitKey, cache.parsedTarget)) continue;
      cache.matchedSessionId = session.id;
      cache.preset = legacyPresetForSession(session, splitKey);
      return cache.preset;
    }
    return undefined;
  }, sameNewSessionPreset);
  const expandedNewSessionPreset = projectsSupported ? expandedDurableNewSessionPreset : expandedLegacyNewSessionPreset;
  const activeNewSessionPreset = useMemo<NewSessionPreset | undefined>(() => (
    expanded ? expandedNewSessionPreset : newSessionPresetForInboxSplit(activeSplit)
  ), [activeSplit, expanded, expandedNewSessionPreset]);
  useEffect(() => {
    onShortcutNewSessionPresetChange?.(activeNewSessionPreset);
    return () => onShortcutNewSessionPresetChange?.(undefined);
  }, [activeNewSessionPreset, onShortcutNewSessionPresetChange]);
  const activeSessionIds = useMemo(
    () => (expanded ? EMPTY_IDS : (activeSplit?.sessions ?? []).map((session) => session.id)),
    [activeSplit?.sessions, expanded],
  );
  // Even an idle list repairs a deleted selection against the last visible order (#187).
  // Filtering a still-existing session out continues to choose the first matching result.
  const selectedWasRemoved = !expanded && inbox.selectedSessionId !== null &&
    (!sessions.has(inbox.selectedSessionId) || sessions.get(inbox.selectedSessionId)?.archived === true);
  const selectionOrder = heldOrder ?? (selectedWasRemoved ? displayedIdsRef.current : null);
  const repairedSelection = expanded ? null : selectionOrder
    ? repairInboxSelectionForHeldOrder(
        snapshotLoaded, activeSessionIds, selectionOrder, inbox.selectedSessionId, inbox.selectionCleared,
      )
    : repairInboxSelectionAfterSnapshot(snapshotLoaded, activeSplit, inbox.selectedSessionId);

  useEffect(() => {
    if (!expanded || !snapshotLoaded || !expandedSessionId || expandedSessionMembershipKey === "" || expandedSessionMembershipKey === "missing") return;
    const state = storeState.read();
    if (!state.sessions.has(expandedSessionId)) return;
    const { activeSplit: currentSplit } = deriveExpandedListContext(state, {
      pinnedProjects,
      pinnedSessions,
      collapsedThreads,
      reminderMode,
      normalizedQuery,
    });
    const activeContainsExpanded = currentSplit?.sessions.some((session) => session.id === expandedSessionId) === true;
    // Expanded detail can outlive its row (archive, snooze, or project reassignment).
    // Keep the originating list's group; repair its row selection when detail closes.
    if (activeContainsExpanded && state.inbox.selectedSessionId !== expandedSessionId) {
      selectSession(expandedSessionId, currentSplit?.key ?? null);
    }
  }, [collapsedThreads, expanded, expandedSessionId, expandedSessionMembershipKey, normalizedQuery, pinnedProjects, pinnedSessions, reminderMode, selectSession, snapshotLoaded, storeState]);

  useEffect(() => {
    if (!snapshotLoaded || expanded) return;
    if (activeSplit?.key !== inbox.splitKey) {
      const shouldRestoreTabFocus = document.activeElement === document.body;
      selectSession(repairedSelection, activeSplit?.key ?? null, true);
      if (shouldRestoreTabFocus) {
        window.requestAnimationFrame(() => tabRefs.current.get(activeSplit?.key ?? "all")?.focus());
      }
      return;
    }
    if (repairedSelection !== inbox.selectedSessionId) {
      selectSession(repairedSelection, activeSplit?.key ?? null, true);
    }
  }, [activeSplit, expanded, inbox.selectedSessionId, inbox.splitKey, repairedSelection, selectSession, sessions, snapshotLoaded]);

  // Return links and destination shortcuts can omit a tab. Once the snapshot has resolved
  // the remembered group, name it in this history entry so a reload keeps it on phones too.
  // Replace rather than push: restoring context must not add another Back destination.
  useEffect(() => {
    if (!snapshotLoaded || expandedSessionId !== null || routeSplit !== undefined || activeSplit?.key == null) return;
    navigate({ name: viewMode === "board" ? "board" : "inbox", split: activeSplit.key }, { replace: true });
  }, [activeSplit?.key, expandedSessionId, navigate, routeSplit, snapshotLoaded, viewMode]);

  // While a query is set, every tab counts its matches (#2200, §10.1).
  const searchedSplits = useMemo(() => (expanded ? EMPTY_SPLITS : searchInboxSplits(
    splits,
    normalizedQuery,
    (session) => inboxProjectName(session, projectsSupported ? projects : undefined),
  )), [expanded, normalizedQuery, projects, projectsSupported, splits]);
  const liveEntries = useMemo<InboxListEntry[]>(() => (expanded ? EMPTY_ENTRIES : (activeSplit?.sessions ?? [])
    .filter((session) => sessionMatchesQuery(
      session,
      normalizedQuery,
      inboxProjectName(session, projectsSupported ? projects : undefined),
    ))
    .map((session) => ({
      session,
      projectName: inboxProjectName(session, projectsSupported ? projects : undefined),
      // InboxList computes live unread state directly from `seen` and the row's latest timestamp.
      unread: false,
      reminder: reminders.get(session.id),
    }))), [activeSplit?.sessions, expanded, normalizedQuery, projects, projectsSupported, reminders]);
  // A query that matches nothing replaces both panes with No Matches (#2200, §6.1), after the
  // offline and loading states it never claims to know better than (§12).
  const snapshot = useSnapshotState();
  const noMatches = normalizedQuery !== "" && liveEntries.length === 0 && expandedSessionId === null &&
    !snapshot.offline && !snapshot.loading;
  const liveIds = useMemo(() => (expanded ? EMPTY_IDS : liveEntries.map((entry) => entry.session.id)), [expanded, liveEntries]);
  const pinnedAncestorSessionIds = useMemo(
    () => (expanded ? EMPTY_STRING_SET : inboxPinnedAncestorIds(liveEntries.map((entry) => entry.session), pinnedSessions)),
    [expanded, liveEntries, pinnedSessions],
  );
  liveIdsRef.current = liveIds;
  const structuralOrderKey = JSON.stringify([
    instanceScope,
    isMobile,
    reminderMode,
    activeSplit?.key ?? null,
    normalizedQuery,
    [...pinnedSessions].sort(),
    [...pinnedProjects].sort(),
  ]);
  useLayoutEffect(() => {
    if (structuralOrderKeyRef.current === null) {
      structuralOrderKeyRef.current = structuralOrderKey;
      return;
    }
    if (structuralOrderKeyRef.current === structuralOrderKey) return;
    structuralOrderKeyRef.current = structuralOrderKey;
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = null;
    const nextHeld = activePointerIdsRef.current.size > 0 || activeTouchRef.current || sessionMenuOpenRef.current
      ? liveIdsRef.current
      : null;
    heldOrderRef.current = nextHeld;
    setHeldOrder(nextHeld);
  }, [structuralOrderKey]);

  useLayoutEffect(() => {
    if (expanded) return;
    setHeldOrder((current) => {
      // During an interaction, keep current targets while updating their content and appending
      // new arrivals. Otherwise use canonical follow-up order immediately (#3301).
      if (!current) return current;
      const extended = extendInboxHeldOrder(current, liveIds, selectedSessionIdRef.current);
      const next = extended.length === current.length && extended.every((id, index) => id === current[index])
        ? current
        : extended;
      heldOrderRef.current = next;
      return next;
    });
  }, [expanded, liveIds]);

  // Until the layout effect above renders its replacement, the held order belongs to the previous
  // structural key. Projecting a new search's rows through it led the first commit with the old
  // results, so the list held the old first match across the change (#2804). Show the live order
  // that effect is about to hold instead.
  const structuralChangePending = structuralOrderKeyRef.current !== null &&
    structuralOrderKeyRef.current !== structuralOrderKey;
  const displayedHeldOrder = structuralChangePending ? null : heldOrder;

  // Threading happens AFTER the held order is applied (#896): a held order is a flat list of ids,
  // and threading only moves a child under its parent and drops a collapsed parent's children, so
  // the rows the user was browsing keep their places. Threading the live list before holding it
  // would have appended a re-expanded thread's children at the END of the held order instead.
  const canonicalEntries = useMemo(() => (expanded ? EMPTY_THREADED_ENTRIES : threadInboxRows(
    liveEntries, collapsedThreads, [...sessions.values()], named,
  )), [collapsedThreads, expanded, liveEntries, named, sessions]);
  const entries = useMemo(() => {
    if (expanded) return EMPTY_THREADED_ENTRIES;
    if (!displayedHeldOrder) return canonicalEntries;
    const heldEntries = threadInboxRows(
      reconcileInboxItems(displayedHeldOrder, liveEntries, (entry) => entry.session.id),
      collapsedThreads,
      [...sessions.values()],
      named,
    );
    // Starting or ending a hold usually changes no visible rows. Preserve their array identity:
    // a fabricated items change can make the virtualizer restore an old anchor between aiming
    // and clicking, before its native scroll listener has recorded the browser's latest movement.
    return heldEntries.length === canonicalEntries.length && heldEntries.every(
      (entry, index) => entry.session.id === canonicalEntries[index]?.session.id,
    ) ? canonicalEntries : heldEntries;
  }, [canonicalEntries, collapsedThreads, displayedHeldOrder, expanded, liveEntries, named, sessions]);
  const displayedIds = useMemo(() => (expanded ? EMPTY_IDS : entries.map((entry) => entry.session.id)), [entries, expanded]);
  // Selection repair reads the last committed list, never a speculative/Strict Mode render.
  // Keep the pre-expansion order while expanded so collapsing after a deletion repairs to its slot.
  useLayoutEffect(() => { if (!expanded) displayedIdsRef.current = displayedIds; }, [displayedIds, expanded]);
  // What the list pane shows (#2220), in the §12 order: offline, loading, no results, empty, rows.
  // The board keeps its own states, and an open session shows none.
  const listView = expandedSessionId === null && !boardMode;
  const listOffline = listView && snapshot.offline;
  const syncingCount = sessionsSyncingCount(activeSplit, reminderMode, normalizedQuery);
  // A connected group still waiting for the sessions its count promises (#2803). The wait is
  // bounded: past it, Couldn't Load Sessions with Retry replaces the skeleton. Reconnecting keeps
  // its own treatment, and the wait starts again once the connection is back.
  const arrival = useSessionsArrivalWait(
    listView && !snapshot.offline && !snapshot.loading && entries.length === 0 && !noMatches && syncingCount !== null
      ? activeSplit?.key ?? null
      : null,
  );
  const arrivalFailedCount = arrival.failed ? syncingCount : null;
  // Retry returns to the skeleton for a fresh wait and asks for the sessions again: the list the
  // snapshot is built from, of which the group takes the sessions the live stream has not spoken
  // for meanwhile. A failed request ends that wait early with its reason; one that finds nothing
  // lets the wait run out.
  const retryArrival = () => {
    const fail = arrival.retry();
    if (activeSplit?.project?.kind !== "durable") return;
    const projectId = activeSplit.project.project.id;
    const backfill = beginSessionsBackfill();
    api.listSessions().then(
      ({ sessions: fetched }) => backfill.apply(sessionsToRestore(fetched, projectId)),
      (cause: unknown) => {
        backfill.cancel();
        fail(cause instanceof Error ? cause.message : String(cause));
      },
    );
  };
  // A group whose sessions have not arrived shows skeleton rows, never a state card.
  const listSkeleton = listView && !snapshot.offline && entries.length === 0 && !noMatches &&
    arrivalFailedCount === null && (snapshot.loading || syncingCount !== null);
  // Disconnected with nothing loaded: Reconnecting in the panes' place, never "No … Yet" (§12.5).
  const reconnectingEmpty = listOffline && entries.length === 0;
  const situation = listView && !snapshot.offline && !snapshot.loading && !noMatches && !listSkeleton &&
    arrivalFailedCount === null && entries.length === 0
    ? sessionsSituation({ split: activeSplit, mode: reminderMode, snoozedInGroup: snoozedCount, machineName })
    : null;
  // One state replaces both panes (§6.1): no divider and no preview.
  const pageState = noMatches || reconnectingEmpty || arrivalFailedCount !== null || situation !== null;
  // While the state offers New Session, the header does not (§12.1).
  const stateOffersNewSession = situation !== null && sessionsSituationOffersNewSession(situation);
  // A live update can take the selected session out of the results, the last match or the last
  // session away, or deliver the rows a skeleton stood in for, while the list or preview holds focus.
  // What replaces the focused pane takes focus rather than <body> (§16.1): the state in the panes'
  // place, the reader of the result the preview moved to, or the list zone.
  const stateRef = useRef<HTMLDivElement>(null);
  const previewPaneRef = useRef<HTMLDivElement>(null);
  const removedFocus = useRemovedFocus(viewRef);
  const removedPreviewFocus = useRemovedFocus(previewPaneRef);
  useLayoutEffect(() => {
    const fromPreview = removedPreviewFocus();
    if (!removedFocus() || expandedSessionId !== null) return;
    // The list zone's own chain (§16.1): the grid, the state in its place, the skeleton, or the board.
    const listZone = () => listRef.current ??
      viewRef.current?.querySelector<HTMLElement>(".inbox-state") ??
      viewRef.current?.querySelector<HTMLElement>(".inbox-skeleton") ??
      viewRef.current?.querySelector<HTMLElement>(".board-wrap");
    if (pageState) stateRef.current?.focus();
    else if (fromPreview) (previewPaneRef.current?.querySelector<HTMLElement>(".detail-scroll") ?? listZone())?.focus();
    else listZone()?.focus();
  });
  // A selection that threading hid (its thread was collapsed, or a search kept the parent and not
  // the child) lands on its nearest displayed ancestor, so a row is always active and Enter, F2,
  // and the rest keep a target. The persisted selection itself is untouched: expanding the thread
  // again brings the child back as the selected row.
  const projectedSelection = useMemo(() => {
    if (expanded || !repairedSelection) return null;
    const displayed = new Set(displayedIds);
    const seen = new Set<string>();
    let id: string | null = repairedSelection;
    while (id && !displayed.has(id) && !seen.has(id)) {
      seen.add(id);
      id = sessions.get(id)?.parentSessionId ?? null;
    }
    return id && displayed.has(id) ? id : null;
  }, [displayedIds, expanded, repairedSelection, sessions]);
  // A search that leaves the selection out of its results selects the first result, as archiving
  // the selection does (#2200), so the preview never shows a session the list excludes. An open
  // session owns the selection, and the board and a phone show no preview. A query changed to the ID
  // of one session here selects it even over a selection still listed (#4240), so the preview and
  // Enter act on the session named. Only the change does: a later update never moves the selection.
  // The change is to the text as typed, so the same ID in another case is one.
  const selectedForQueryRef = useRef(deferredQuery);
  const queryChanged = selectedForQueryRef.current !== deferredQuery;
  const searchSelects = normalizedQuery !== "" && expandedSessionId === null && !boardMode && !isMobile;
  const namedIds = searchSelects && queryChanged && named ? displayedIds.filter(named) : EMPTY_IDS;
  const searchSelection = namedIds.length === 1 ? namedIds[0]!
    : searchSelects && projectedSelection === null ? displayedIds[0] ?? null : null;
  const displayedSelection = searchSelection ?? projectedSelection;
  useEffect(() => {
    selectedForQueryRef.current = deferredQuery;
    if (searchSelection !== null) selectSession(searchSelection, activeSplit?.key ?? null);
  }, [activeSplit?.key, deferredQuery, searchSelection, selectSession]);
  const displayedSelectedSession = displayedSelection ? sessions.get(displayedSelection) ?? null : null;
  // The preview surface, the seen-dwell, and the row highlight must agree on ONE session. When the
  // persisted selection was projected onto a visible ancestor above, that ancestor is the session
  // the preview shows and the preview's own actions act on; otherwise (no displayed row stands in
  // for it) the preview keeps following the persisted selection as before.
  const selectedSession = displayedSelectedSession ??
    (repairedSelection ? sessions.get(repairedSelection) ?? null : null);
  // The dwell marks the session the reader is actually looking at: the expanded one when the view
  // is expanded (a deep link can open a child whose thread is collapsed, and the projection above
  // would otherwise name its parent), else the selected preview, which a page state hides.
  const seenSessionId = expandedSessionId ?? (pageState ? null : selectedSession?.id ?? null);
  const seenActivitySource = useStoreValueSource((state) => {
    if (!seenSessionId) return null;
    const target = state.sessions.get(seenSessionId);
    return target ? (target.lastEventAt ?? target.updatedAt) : null;
  });

  useEffect(() => {
    const clearTimer = () => {
      if (seenTimerRef.current !== null) window.clearTimeout(seenTimerRef.current);
      seenTimerRef.current = null;
    };
    clearTimer();
    // Board mode renders no selected preview, so dwelling there must not mark the invisible
    // list selection as read while its activity keeps arriving.
    if (!seenSessionId || boardMode) return clearTimer;
    let lastScheduledAt: number | null = null;
    const syncTimer = () => {
      const seenAt = seenActivitySource.read();
      if (seenAt === lastScheduledAt) return;
      lastScheduledAt = seenAt;
      clearTimer();
      if (seenAt === null) return;
      seenTimerRef.current = window.setTimeout(() => {
        const next = markSeen(loadSeen(instanceScope), seenSessionId, seenAt);
        saveSeen(next, instanceScope);
        if (expandedSessionIdRef.current === null) setSeen(next);
        seenTimerRef.current = null;
      }, SEEN_DWELL_MS);
    };
    syncTimer();
    const unsubscribe = seenActivitySource.subscribe(syncTimer);
    return () => {
      unsubscribe();
      clearTimer();
    };
  }, [boardMode, instanceScope, seenActivitySource, seenSessionId]);

  useEffect(() => {
    // Unmounting the list can swallow pointerup. Do not carry an interaction into another surface.
    if (!expanded && !boardMode) return;
    activePointerIdsRef.current.clear();
    activeTouchRef.current = false;
    clearHeldOrder();
  }, [boardMode, clearHeldOrder, expanded]);
  const surfaceSessionId = expandedSessionId ?? selectedSession?.id ?? null;
  // The session the preview pane or expanded surface renders below; null while only the list shows.
  const detailSurfaceSessionId = !boardMode && !pageState && (!isMobile || expanded) && !listSkeleton
    ? surfaceSessionId : null;

  // Opening a session from the list must not wait on its code, then its detail, then its history
  // (#5222). While only the list shows, fetch that code in idle time; once a surface is chosen,
  // start its detail and opening reads alongside the subscription the selection already sends.
  const listOnly = detailSurfaceSessionId === null;
  useEffect(() => {
    if (!listOnly) return;
    return scheduleIdleWork(() => { void loadSessionDetailModule().catch(() => undefined); });
  }, [listOnly]);
  // A layout effect: a surface whose code is already loaded mounts in this same commit, and its
  // reads start in passive effects, which React runs only after every layout effect.
  useLayoutEffect(() => {
    if (!detailSurfaceSessionId) return;
    primeSessionOpen(detailSurfaceSessionId, {
      api,
      state: storeState.read(),
      beginSessionDetailLoad,
      hasSavedReadingPosition: hasSavedFollowTailAnchor(instanceScope, detailSurfaceSessionId),
    });
  }, [api, beginSessionDetailLoad, detailSurfaceSessionId, instanceScope, storeState]);
  // A read primed before the connection dropped answers for a stream that no longer exists.
  const connectionOnline = useStoreSelector((state) => state.conn === "online");
  useEffect(() => {
    if (!connectionOnline) clearPrimedSessionOpens(api);
  }, [api, connectionOnline]);

  useLayoutEffect(() => {
    cancelListRevealRef.current?.();
    const previous = previousSurfaceRef.current;
    const changed = previous?.expanded !== expanded || previous.sessionId !== surfaceSessionId;
    if (!changed && !pendingSurfaceEffectRef.current) return;
    // Remember the committed surface now: Back can arrive before the focus frame runs and
    // cancel it. Recording the transition in that frame loses a rapid list → detail → list.
    previousSurfaceRef.current = { expanded, sessionId: surfaceSessionId };
    // Hiding/showing the virtual list can deliver a clamped scroll event before this frame.
    // Restore the reader's saved position from the surface transition, before that delivery.
    if (changed) pendingSurfaceEffectRef.current = {
      previous,
      savedScrollTop: inboxScrollPositions.get(instanceScope) ?? 0,
    };
    // A dependency change or StrictMode replay can cancel and reschedule the frame without
    // changing surfaces. Keep that transition's restore target until its frame actually runs.
    const pending = pendingSurfaceEffectRef.current!;
    const { savedScrollTop } = pending;
    const frame = window.requestAnimationFrame(() => {
      pendingSurfaceEffectRef.current = null;
      if (expanded) {
        if (focusComposerSessionId !== surfaceSessionId && !attentionTarget && viewRef.current) {
          // A shell control can receive focus while the reader is opening. Its landing frame
          // belongs to this surface, not to the phone top bar or navigation rail. The title is
          // App's temporary route-focus rescue and must still hand off to the loaded reader.
          const active = document.activeElement;
          if (active && active !== document.body && active.id !== "page-title" &&
              active.isConnected && !viewRef.current.contains(active)) return;
          sessionReadingTarget(viewRef.current)?.focus();
        }
      } else if (shouldRestoreInboxScroll(pending.previous, expanded)) {
        // See shouldRestoreInboxScroll: restoring on every selection change overwrote the scroll
        // that moveSelection() had just performed, one animation frame earlier.
        if (listRef.current) listRef.current.scrollTop = savedScrollTop;
        listRef.current?.focus();
        const list = listRef.current;
        if (list && displayedSelection) {
          // aria-activedescendant requires InboxList to pin the selected virtual row, even when it
          // lies outside the ordinary rendered range. Use that mounted row to reveal by the
          // smallest possible delta after the cached viewport is restored. Repeat briefly because
          // the virtualizer can refine offscreen estimates as measured rows settle.
          let framesRemaining = 8;
          const cancelReveal = () => {
            if (listRevealFrameRef.current !== null) window.cancelAnimationFrame(listRevealFrameRef.current);
            listRevealFrameRef.current = null;
            list.removeEventListener("wheel", cancelReveal);
            list.removeEventListener("pointerdown", cancelReveal);
            list.removeEventListener("touchstart", cancelReveal);
            list.removeEventListener("keydown", cancelReveal);
            if (cancelListRevealRef.current === cancelReveal) cancelListRevealRef.current = null;
          };
          cancelListRevealRef.current = cancelReveal;
          list.addEventListener("wheel", cancelReveal, { passive: true });
          list.addEventListener("pointerdown", cancelReveal, { passive: true });
          list.addEventListener("touchstart", cancelReveal, { passive: true });
          list.addEventListener("keydown", cancelReveal);
          const revealSelection = () => {
            listRevealFrameRef.current = null;
            if (expandedSessionIdRef.current !== null) {
              cancelReveal();
              return;
            }
            // The remounted list initially renders an estimate-backed sizer and hidden rows.
            // An early restore can clamp to zero and an early reveal can then adopt that position.
            // Retry the saved position as measurements settle, before computing the minimum reveal.
            const ready = list.querySelector('[data-virtual-measurements="ready"]') !== null;
            if (ready) {
              list.scrollTop = savedScrollTop;
            }
            const row = ready ? list.querySelector<HTMLElement>(`#inbox-session-${encodeResourceId(displayedSelection)}`) : null;
            if (row) {
              const rowRect = row.getBoundingClientRect();
              const viewport = list.getBoundingClientRect();
              const adjustment = virtualTargetScrollAdjustment({
                align: "auto",
                rowStart: rowRect.top,
                rowEnd: rowRect.bottom,
                viewportStart: viewport.top,
                viewportEnd: viewport.bottom,
              });
              if (Math.abs(adjustment) >= 0.5) list.scrollTop += adjustment;
            }
            framesRemaining -= 1;
            if (framesRemaining > 0) listRevealFrameRef.current = window.requestAnimationFrame(revealSelection);
            else cancelReveal();
          };
          revealSelection();
        }
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [attentionTarget, displayedSelection, expanded, focusComposerSessionId, instanceScope, surfaceSessionId]);

  const scheduleOrderRelease = useCallback(() => {
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      if (activePointerIdsRef.current.size > 0 || activeTouchRef.current || sessionMenuOpenRef.current) return;
      heldOrderRef.current = null;
      setHeldOrder(null);
    }, INBOX_REORDER_SETTLE_MS);
  }, []);

  const holdDisplayedOrder = useCallback(() => {
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = null;
    const next = heldOrderRef.current ?? displayedIdsRef.current;
    heldOrderRef.current = next;
    setHeldOrder((current) => current ?? displayedIdsRef.current);
  }, []);

  const holdOrderAfterNavigation = useCallback(() => {
    holdDisplayedOrder();
    scheduleOrderRelease();
  }, [holdDisplayedOrder, scheduleOrderRelease]);

  const handlePointerTargetChange = useCallback((_pointerId: number, targeting: boolean) => {
    if (targeting) holdDisplayedOrder();
    // Entry/movement protects someone aiming at a row, but a stationary hover expires in 500 ms.
    scheduleOrderRelease();
  }, [holdDisplayedOrder, scheduleOrderRelease]);

  const handlePointerPressChange = useCallback((pointerId: number, active: boolean) => {
    if (active) {
      activePointerIdsRef.current.add(pointerId);
      holdDisplayedOrder();
    } else if (activePointerIdsRef.current.delete(pointerId)) {
      scheduleOrderRelease();
    }
  }, [holdDisplayedOrder, scheduleOrderRelease]);

  const handleTouchGestureChange = useCallback((active: boolean) => {
    activeTouchRef.current = active;
    if (active) holdDisplayedOrder();
    else scheduleOrderRelease();
  }, [holdDisplayedOrder, scheduleOrderRelease]);

  useEffect(() => {
    if (sessionMenu) holdDisplayedOrder();
    else scheduleOrderRelease();
  }, [holdDisplayedOrder, scheduleOrderRelease, sessionMenu]);

  useEffect(() => {
    const finishPointer = (event: PointerEvent) => {
      handlePointerPressChange(event.pointerId, false);
    };
    const finishAllPointers = () => {
      activePointerIdsRef.current.clear();
      activeTouchRef.current = false;
      scheduleOrderRelease();
    };
    const finishTouch = (event: TouchEvent) => {
      if (event.touches.length === 0) handleTouchGestureChange(false);
    };
    window.addEventListener("touchend", finishTouch);
    window.addEventListener("touchcancel", finishTouch);
    const trackVisibility = () => {
      if (document.visibilityState === "hidden") finishAllPointers();
    };
    document.addEventListener("visibilitychange", trackVisibility);
    window.addEventListener("pointerup", finishPointer);
    window.addEventListener("pointercancel", finishPointer);
    window.addEventListener("blur", finishAllPointers);
    return () => {
      window.removeEventListener("touchend", finishTouch);
      window.removeEventListener("touchcancel", finishTouch);
      document.removeEventListener("visibilitychange", trackVisibility);
      window.removeEventListener("pointerup", finishPointer);
      window.removeEventListener("pointercancel", finishPointer);
      window.removeEventListener("blur", finishAllPointers);
    };
  }, [handlePointerPressChange, handleTouchGestureChange, scheduleOrderRelease]);

  useEffect(() => {
    if (liveIds.length > 0) return;
    activePointerIdsRef.current.clear();
    activeTouchRef.current = false;
    scheduleOrderRelease();
  }, [liveIds.length, scheduleOrderRelease]);

  const moveSelection = useCallback((direction: "next" | "previous") => {
    if (!activeSplit) return;
    holdOrderAfterNavigation();
    const next = inboxSelectionAfterMove(displayedIds, displayedSelection, direction);
    if (!next) return;
    selectSession(next, activeSplit.key);
    listRef.current?.focus();
    window.requestAnimationFrame(() => {
      document.getElementById(`inbox-session-${encodeResourceId(next)}`)?.scrollIntoView({ block: "nearest" });
    });
  }, [activeSplit, displayedIds, displayedSelection, holdOrderAfterNavigation, selectSession]);

  // One context-menu opener for rows and cards (#154). Rows restore focus to the grid, which is
  // where their keyboard position lives; cards supply their own tabbable target.
  const openSessionMenuAt = useCallback((
    sessionId: string,
    anchor: { x: number; y: number },
    restoreTarget?: () => HTMLElement | null,
  ) => {
    // The list fallback chain mirrors the search-exit handoff: the grid, then the empty state
    // that replaces it when the last row leaves, then the always-present page title — dismissal
    // must land focus SOMEWHERE durable even when the row that opened the menu took the grid
    // down with it.
    const listRestore = () =>
      listRef.current ??
      viewRef.current?.querySelector<HTMLElement>(".inbox-state") ??
      viewRef.current?.querySelector<HTMLElement>(".inbox-skeleton") ??
      document.getElementById("page-title");
    // A supplied target that is gone by then (a preview's ⋯ whose session left) falls back the same way.
    const target = storeState.read().sessions.get(sessionId) ?? sessionsRef.current.get(sessionId);
    holdDisplayedOrder();
    sessionMenuOpenRef.current = true;
    setSessionMenu({
      sessionId,
      anchor,
      unread: target ? isUnread(seenRef.current, target.id, target.lastEventAt) : false,
      reviewedResultRevision: target?.attention?.result?.revision,
      restoreTarget: restoreTarget ? () => restoreTarget() ?? listRestore() : listRestore,
    });
  }, [holdDisplayedOrder, storeState]);
  // A desktop row's menu (its ⋯, right-click or Shift+F10) selects the row first (#2214), so the
  // menu, the preview and the list's keys all act on one session, and Fork Conversation reads the
  // preview's own availability. The displayed order is held first, as keyboard navigation holds
  // it, so selecting never moves a row out from under the menu. A phone opens no preview.
  const openRowSessionMenu = useCallback((sessionId: string, anchor: { x: number; y: number }) => {
    if (!isMobile && sessionId !== selectedSessionIdRef.current) {
      holdOrderAfterNavigation();
      selectSession(sessionId, activeSplit?.key ?? null);
    }
    openSessionMenuAt(sessionId, anchor);
  }, [activeSplit?.key, holdOrderAfterNavigation, isMobile, openSessionMenuAt, selectSession]);
  useEffect(() => {
    if (!sessionMenu) return;
    // Valid means ON THE SURFACE, not merely in the catalog: another client archiving the
    // session removes its row or card while the store keeps the archived record, and a menu
    // over a vanished target must close. The menu owns focus, so dropping it without a handoff
    // would strand focus on <body> even though a durable surface is right there.
    const target = sessions.get(sessionMenu.sessionId);
    if (target && !target.archived) return;
    sessionMenu.restoreTarget()?.focus();
    setSessionMenu(null);
  }, [sessionMenu, sessions]);

  const expand = useCallback((sessionId: string, focusComposer = false) => {
    selectSession(sessionId, activeSplit?.key ?? null);
    if (onExpand) onExpand(sessionId, focusComposer);
    else navigate({ name: "session", id: sessionId });
  }, [activeSplit?.key, navigate, onExpand, selectSession]);

  const handleSelect = useCallback((sessionId: string) => {
    if (isMobile) {
      expand(sessionId);
      return;
    }
    selectSession(sessionId, activeSplit?.key ?? null);
    listRef.current?.focus();
  }, [isMobile, expand, selectSession, activeSplit?.key]);

  /** Select a row from the keyboard: hold the order, focus the grid, and bring the row into view. */
  const selectRow = useCallback((sessionId: string) => {
    holdOrderAfterNavigation();
    selectSession(sessionId, activeSplit?.key ?? null);
    listRef.current?.focus();
    window.requestAnimationFrame(() => {
      document.getElementById(`inbox-session-${encodeResourceId(sessionId)}`)?.scrollIntoView({ block: "nearest" });
    });
  }, [activeSplit?.key, holdOrderAfterNavigation, selectSession]);

  useEffect(() => {
    if (!searchFocusPending || query !== deferredQuery) return;
    setSearchFocusPending(false);
    if (isMobile || boardMode || entries.length === 0) return;
    // Preserve a visible selection. A selection hidden by the filter has no active descendant, so
    // establish one at the first displayed row before moving focus into the grid.
    selectRow(displayedSelection ?? entries[0]!.session.id);
  }, [boardMode, deferredQuery, displayedSelection, entries, isMobile, query, searchFocusPending, selectRow]);

  const threadRowOf = useCallback((sessionId: string | null) =>
    sessionId === null ? undefined : entries.find((entry) => entry.session.id === sessionId), [entries]);
  /** Every visible ancestor of a row, nearest first. */
  const threadAncestors = useCallback((sessionId: string | null): string[] => {
    const out: string[] = [];
    let parentId = threadRowOf(sessionId)?.thread.parentId ?? null;
    while (parentId && !out.includes(parentId)) {
      out.push(parentId);
      parentId = threadRowOf(parentId)?.thread.parentId ?? null;
    }
    return out;
  }, [threadRowOf]);
  const saveCollapsedThreads = useCallback((next: Set<string>) => {
    saveKeySet(INBOX_COLLAPSED_THREADS_KEY, next, instanceScope);
    setCollapsedThreads(next);
  }, [instanceScope]);
  /** Collapse the named parents; a selection inside one of them moves to its nearest collapsed ancestor. */
  const collapseThreads = useCallback((parentIds: readonly string[]) => {
    const next = new Set(collapsedThreads);
    for (const parentId of parentIds) next.add(parentId);
    const ancestors = threadAncestors(displayedSelection);
    const landing = ancestors.filter((id) => next.has(id)).at(-1);
    saveCollapsedThreads(next);
    if (landing) selectRow(landing);
  }, [collapsedThreads, displayedSelection, saveCollapsedThreads, selectRow, threadAncestors]);
  const expandThreads = useCallback((parentIds: readonly string[]) => {
    const next = new Set(collapsedThreads);
    for (const parentId of parentIds) next.delete(parentId);
    saveCollapsedThreads(next);
  }, [collapsedThreads, saveCollapsedThreads]);
  /** t, the chevron, and the family chip: toggle a parent's thread; from a child, close its thread
   * and land on the parent (#896). */
  const toggleThread = useCallback((sessionId: string) => {
    const row = threadRowOf(sessionId);
    if (!row) return;
    if (row.thread.children && row.thread.children.visibleCount !== 0) {
      if (row.thread.collapsed) expandThreads([sessionId]);
      else collapseThreads([sessionId]);
      return;
    }
    if (row.thread.parentId) {
      collapseThreads([row.thread.parentId]);
      selectRow(row.thread.parentId);
    }
  }, [collapseThreads, expandThreads, selectRow, threadRowOf]);
  const toggleAllThreads = useCallback(() => {
    // EVERY parent in the split, not only the rendered ones: an inner parent hidden inside a
    // collapsed thread must expand with the rest, or "expand all" leaves it shut.
    const present = new Set(liveEntries.map((entry) => entry.session.id));
    const parents = [...new Set(liveEntries
      .map((entry) => entry.session.parentSessionId)
      .filter((parentId): parentId is string => Boolean(parentId) && present.has(parentId!)))];
    if (parents.length === 0) return;
    if (parents.some((id) => collapsedThreads.has(id))) expandThreads(parents);
    else collapseThreads(parents);
  }, [collapseThreads, collapsedThreads, expandThreads, liveEntries]);
  const goToParent = useCallback(() => {
    const parentId = threadRowOf(displayedSelection)?.thread.parentId;
    if (parentId) selectRow(parentId);
  }, [displayedSelection, selectRow, threadRowOf]);
  const expandThread = useCallback(() => {
    const row = threadRowOf(displayedSelection);
    if (!row?.thread.children || row.thread.children.visibleCount === 0) return;
    if (row.thread.collapsed) { expandThreads([row.session.id]); return; }
    const firstChild = entries.find((entry) => entry.thread.parentId === row.session.id);
    if (firstChild) selectRow(firstChild.session.id);
  }, [displayedSelection, entries, expandThreads, selectRow, threadRowOf]);
  const collapseThread = useCallback(() => {
    const row = threadRowOf(displayedSelection);
    if (!row) return;
    if (row.thread.children && row.thread.children.visibleCount !== 0 && !row.thread.collapsed) collapseThreads([row.session.id]);
    else if (row.thread.parentId) selectRow(row.thread.parentId);
  }, [collapseThreads, displayedSelection, selectRow, threadRowOf]);

  const togglePin = useCallback((sessionId: string) => {
    clearHeldOrder();
    const next = loadKeySet(SESSION_PIN_KEY, instanceScope);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    saveKeySet(SESSION_PIN_KEY, next, instanceScope);
    setPinnedSessions(next);
  }, [clearHeldOrder, instanceScope]);

  const setProjectPinned = useCallback((split: NonNullable<typeof activeSplit>, enabled: boolean) => {
    clearHeldOrder();
    // Reload before writing so another tab or surface cannot be overwritten by stale React state.
    const next = loadKeySet(PROJECT_PIN_KEY, instanceScope);
    const keys = [split.key, ...(split.project?.kind === "durable" ? split.project.legacyKeys : [])]
      .filter((key): key is string => key !== null);
    for (const key of keys) next.delete(key);
    if (enabled && split.key !== null) next.add(split.key);
    saveKeySet(PROJECT_PIN_KEY, next, instanceScope);
    setPinnedProjects(next);
  }, [clearHeldOrder, instanceScope]);

  const focusSplit = useCallback((splitKey: string | null) => {
    selectSplit(splitKey);
    window.requestAnimationFrame(() => tabRefs.current.get(splitKey ?? "all")?.focus());
  }, [selectSplit]);

  const onTabKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, splitKey: string | null) => {
    const keys = splits.map((split) => split.key);
    let next: string | null | undefined;
    if (event.key === "ArrowRight") next = nextInboxSplitKey(keys, splitKey, "next");
    else if (event.key === "ArrowLeft") next = nextInboxSplitKey(keys, splitKey, "previous");
    else if (event.key === "Home") next = keys[0];
    else if (event.key === "End") next = keys.at(-1);
    else return;
    event.preventDefault();
    if (next !== undefined) focusSplit(next);
  }, [focusSplit, splits]);

  const setUnread = useCallback((sessionId: string) => {
    const session = storeState.read().sessions.get(sessionId);
    if (!session) return;
    if (seenTimerRef.current !== null) window.clearTimeout(seenTimerRef.current);
    seenTimerRef.current = null;
    const next = markUnread(loadSeen(instanceScope), sessionId, session.lastEventAt);
    saveSeen(next, instanceScope);
    setSeen(next);
  }, [instanceScope, storeState]);
  /** The menu's Mark Unread and Mark Read (#2214): each does what its label says. */
  const setSessionUnread = useCallback((sessionId: string, unread: boolean) => {
    const session = storeState.read().sessions.get(sessionId);
    if (!session) return;
    if (unread) {
      setUnread(sessionId);
      return;
    }
    const next = markSeen(loadSeen(instanceScope), sessionId, session.lastEventAt ?? session.updatedAt);
    saveSeen(next, instanceScope);
    setSeen(next);
  }, [instanceScope, setUnread, storeState]);
  /** U: an unread session is marked read, any other unread. */
  const toggleUnread = useCallback((sessionId: string) => {
    const session = storeState.read().sessions.get(sessionId);
    if (session) setSessionUnread(sessionId, !isUnread(seen, session.id, session.lastEventAt));
  }, [seen, setSessionUnread, storeState]);

  const saveReminder = useCallback(async (
    sessionId: string,
    request: SetSessionReminderRequest,
    previous?: SessionReminderView,
  ) => {
    const updated = await api.setReminder(sessionId, request);
    showUndo(previous ? "Reminder updated." : "Session snoozed.", async () => {
      if (previous) {
        await api.setReminder(sessionId, {
          ...scheduleForReminder(previous),
          wakePolicy: previous.wakePolicy,
          expectedRevision: updated.revision,
          expectedReminderId: updated.reminderId,
          ...(previous.state === "fired" && previous.firedAt !== undefined && previous.wakeReason !== undefined
            ? { restoreFired: { firedAt: previous.firedAt, wakeReason: previous.wakeReason } }
            : {}),
        });
      } else {
        await api.removeReminder(sessionId, updated.revision, updated.reminderId);
      }
    });
  }, [api, showUndo]);

  const removeReminder = useCallback(async (
    sessionId: string,
    previous: SessionReminderView,
  ) => {
    await api.removeReminder(sessionId, previous.revision, previous.reminderId);
    showUndo("Reminder removed.", async () => {
      await api.setReminder(sessionId, {
        ...scheduleForReminder(previous),
        wakePolicy: previous.wakePolicy,
        expectedRevision: 0,
        ...(previous.state === "fired" && previous.firedAt !== undefined && previous.wakeReason !== undefined
          ? { restoreFired: { firedAt: previous.firedAt, wakeReason: previous.wakeReason } }
          : {}),
      });
    });
  }, [api, reminders, showUndo]);

  const dismissReturnedReminder = useCallback(async (sessionId: string) => {
    const current = storeState.read().reminders.get(sessionId);
    if (current?.state !== "fired") return;
    await removeReminder(sessionId, current);
  }, [removeReminder, storeState]);

  const archive = useCallback(async (sessionId: string, back?: ConfirmationOptions["back"]) => {
    const state = storeState.read();
    const session = state.sessions.get(sessionId);
    if (!session) return;
    // The `E` shortcut, the rail and the row menu all land here; a refused person is told why and
    // nothing is confirmed or sent (#1857).
    const refusal = sessionArchiveActionRefusal(session);
    if (refusal !== null) {
      showToast(refusal, { tone: "error" });
      return;
    }
    if (!beginBusy(sessionId)) return;
    // Detail opened from a link need not be the remembered project's selected row.
    const expandedAtRequest = expandedSessionIdRef.current === sessionId;
    const selectionAtRequest = expandedAtRequest ? sessionId : selectedSessionIdRef.current;
    const expandedContext = expanded
      ? deriveExpandedListContext(state, {
          pinnedProjects,
          pinnedSessions,
          collapsedThreads,
          reminderMode,
          normalizedQuery,
          heldOrder: heldOrderRef.current,
        })
      : null;
    const currentDisplayedIds = expandedContext ? expandedContext.displayedIds : displayedIds;
    const currentSplitKey = expandedContext ? (expandedContext.activeSplit?.key ?? null) : (activeSplit?.key ?? null);
    const belongsToDisplayedList = currentDisplayedIds.includes(sessionId);
    try {
      if (sessionArchiveRequiresStop(session, stopBeforeArchiveSupported)) {
        const retrying = session.archiveStatus === "stop_failed";
        // Snooze Instead hands Snooze's focus back to whatever asked to archive, as the menus do.
        const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        // Repeating a stop the person already asked for is the safe path, so Retry Stop is not
        // destructive and opens on its primary (§7.4). Snooze is the harmless alternative to
        // archiving, offered beside it on desktop.
        const accepted = await confirm({
          title: retrying ? "Retry Stop" : "Archive and Stop Session",
          message: archiveAndStopMessage(session.title, retrying),
          confirmLabel: retrying ? "Retry Stop" : "Archive and Stop",
          tone: retrying ? "default" : "danger",
          ...(back ? { back } : {}),
          ...(!retrying && sessionRemindersSupported ? {
            secondaryAction: {
              label: "Snooze Instead…",
              run: () => {
                setSnoozeReturnFocusRef(invoker ? { current: invoker } : undefined);
                setSnoozeSessionId(sessionId);
              },
            },
          } : {}),
        });
        if (!accepted) return;
      }
      const updated = session.archiveStatus === "stop_failed"
        ? await api.retryStop(sessionId)
        : await api.setArchived(sessionId, true);
      loadSession(updated);
      if (updated.archiveStatus === "stop_pending") {
        showUndo(archiveResultMessage(updated.archiveStatus), async () => {
          const restored = await api.setArchived(sessionId, false);
          loadSession(restored);
        }, archiveResultTone(updated.archiveStatus));
        return;
      }
      if (updated.archiveStatus === "stop_failed") {
        showToast(archiveResultMessage(updated.archiveStatus), { tone: archiveResultTone(updated.archiveStatus) });
        return;
      }
      const archiveSelection = inboxSelectionAfterArchive(
        expandedAtRequest && !belongsToDisplayedList ? [] : currentDisplayedIds,
        sessionId,
        selectionAtRequest,
        expandedAtRequest ? expandedSessionIdRef.current : selectedSessionIdRef.current,
      );
      if (archiveSelection.apply) {
        // Outside this list, close detail and retain its remembered selection rather than
        // advancing to an unrelated project row. A late response cannot close another detail.
        if (!expandedAtRequest || belongsToDisplayedList) {
          selectSession(archiveSelection.sessionId, currentSplitKey);
        }
        if (mountedRef.current && expandedSessionIdRef.current === sessionId) {
          if (archiveSelection.sessionId) onExpand?.(archiveSelection.sessionId, false);
          else onCollapse?.();
        }
      }
      showUndo(archiveResultMessage(updated.archiveStatus), async () => {
        const restored = await api.setArchived(sessionId, false);
        loadSession(restored);
      });
    } catch (cause) {
      showToast(`Could not archive session: ${(cause as Error).message}`, { tone: "error" });
    } finally {
      endBusy(sessionId);
    }
  }, [activeSplit?.key, api, beginBusy, collapsedThreads, confirm, displayedIds, endBusy, expanded, loadSession, normalizedQuery, onCollapse, onExpand, pinnedProjects, pinnedSessions, reminderMode, selectSession, sessionRemindersSupported, showToast, showUndo, stopBeforeArchiveSupported, storeState]);

  // The rows' trailing Archive and Snooze (#2214): ONE stable callback each, so the memoised rows
  // do not re-render whenever archive()'s own dependencies change.
  const archiveRef = useRef(archive);
  archiveRef.current = archive;
  const archiveRow = useCallback((sessionId: string) => { void archiveRef.current(sessionId); }, []);
  const snoozeRow = useCallback((sessionId: string) => setSnoozeSessionId(sessionId), []);

  /** Open the session with one exact request focused; the session's own request card takes it. */
  const openRequest = useCallback((targetSession: SessionView, requestId: string) => {
    selectSession(targetSession.id, expanded ? storeState.read().inbox.splitKey : (activeSplit?.key ?? null));
    navigate({ name: "session", id: targetSession.id, attention: { eventEpoch: targetSession.eventEpoch ?? 0, requestId } });
  }, [activeSplit?.key, expanded, navigate, selectSession, storeState]);

  const openTopRequest = useCallback((sessionId: string) => {
    const targetSession = storeState.read().sessions.get(sessionId);
    if (!targetSession) return;
    const top = prioritizedPendingRequests(targetSession.pendingApproval)[0];
    if (top) openRequest(targetSession, top.requestId);
    else expand(sessionId);
  }, [expand, openRequest, storeState]);

  // One-key triage acts on the TOP-PRIORITY request, not the first to arrive (#896): a session
  // with several pending requests used to be untouchable from the keyboard.
  const decide = useCallback(async (sessionId: string, intent: InboxApprovalIntent) => {
    let targetSession = storeState.read().sessions.get(sessionId);
    if (targetSession?.projection === "summary") {
      const reads = triageDetailReadsRef.current;
      const previous = reads.get(sessionId);
      // Refuse repeated keys only while this exact hydration fence and browsing target are current.
      // A replaced request or selection can retry without waiting for an obsolete transport.
      if (previous?.load.isCurrent() && previous.selection === selectedSessionIdRef.current &&
          previous.expanded === expandedSessionIdRef.current) return;
      // A new intent for this session supersedes any read released by earlier navigation.
      for (const pending of activeTriageDetailReadsRef.current) {
        if (pending.sessionId !== sessionId) continue;
        pending.load.cancel();
        activeTriageDetailReadsRef.current.delete(pending);
      }
      const pending = {
        sessionId,
        load: beginSessionDetailLoad(sessionId),
        selection: selectedSessionIdRef.current,
        expanded: expandedSessionIdRef.current,
      };
      reads.set(sessionId, pending);
      activeTriageDetailReadsRef.current.add(pending);
      try {
        targetSession = (await api.session(sessionId)).session;
        if (!pending.load.apply(targetSession)) return;
      } finally {
        pending.load.cancel();
        activeTriageDetailReadsRef.current.delete(pending);
        // An older response must never release a replacement read's ownership.
        if (reads.get(sessionId) === pending) reads.delete(sessionId);
      }
    }
    const first = targetSession ? prioritizedPendingRequests(targetSession.pendingApproval)[0] : undefined;
    const approval = first ? presentOwnerQuestionRequest(first) : undefined;
    if (!targetSession || !approval) return;
    const handoff = isCampaignHandoffQuestion(approval.workflowDecision);
    const canOpen = approval.kind === "question" || handoff;
    // Opening a question or status update stays available to read-only viewers (#1857).
    const refusal = canOpen && intent === "approve"
      ? null
      : sessionCommandRefusal(targetSession, "respond");
    if (refusal !== null) {
      showToast(refusal, { tone: "error" });
      return;
    }
    // The preview's request dock may have another of the session's own requests expanded, a question
    // included; the key acts on the card the person is reading, and does nothing behind its strip
    // (#2179, #2205).
    if (!approval.ownerToolUseId && decideDockedRequest(targetSession.id, intent)) return;
    if (!beginBusy(targetSession.id)) return;
    try {
      if (canOpen) {
        if (intent === "approve" || handoff && approval.workflowDecision?.authorityEvaluation?.reason === "credential_screen_review") {
          openRequest(targetSession, approval.requestId);
          return;
        }
        const updated = await api.answerQuestion(targetSession.id, {
          requestId: approval.requestId,
          ...(approval.occurrenceId ? { occurrenceId: approval.occurrenceId } : {}),
          answers: {}, action: "dismiss",
        }).then(reportDecision);
        loadSession(updated);
        return;
      }
      const option = approvalOptionForIntent(approval, intent);
      if (!option) {
        showToast(`No safe one-key ${intent === "approve" ? "approval" : "denial"} is available for this request.`);
        return;
      }
      const updated = await api.approve(targetSession.id, { requestId: approval.requestId, optionId: option.optionId }).then(reportDecision);
      loadSession(updated);
    } finally {
      endBusy(targetSession.id);
    }
  }, [api, beginBusy, endBusy, loadSession, beginSessionDetailLoad, openRequest, reportDecision, showToast, storeState]);

  const hopExpanded = useCallback((direction: "next" | "previous") => {
    if (!expandedSessionId) return;
    if (expanded) {
      const {
        activeSplit: currentSplit,
        liveIds: currentLiveIds,
        displayedIds: currentDisplayedIds,
      } = deriveExpandedListContext(storeState.read(), {
        pinnedProjects,
        pinnedSessions,
        collapsedThreads,
        reminderMode,
        normalizedQuery,
        heldOrder: heldOrderRef.current,
      });
      // A linked or filtered-out session has no neighbour in the remembered list.
      if (!currentDisplayedIds.includes(expandedSessionId)) return;
      const nextHeld = heldOrderRef.current
        ? extendInboxHeldOrder(heldOrderRef.current, currentLiveIds, expandedSessionId)
        : currentDisplayedIds;
      heldOrderRef.current = nextHeld;
      setHeldOrder(nextHeld);
      scheduleOrderRelease();
      const next = inboxSelectionAfterMove(currentDisplayedIds, expandedSessionId, direction);
      if (!next || next === expandedSessionId) return;
      selectSession(next, currentSplit?.key ?? null);
      onExpand?.(next, false);
      return;
    }
    if (!displayedIds.includes(expandedSessionId)) return;
    holdOrderAfterNavigation();
    const next = inboxSelectionAfterMove(displayedIds, expandedSessionId, direction);
    if (!next || next === expandedSessionId) return;
    selectSession(next, activeSplit?.key ?? null);
    onExpand?.(next, false);
  }, [activeSplit, collapsedThreads, displayedIds, expanded, expandedSessionId, holdOrderAfterNavigation, normalizedQuery, onExpand, pinnedProjects, pinnedSessions, reminderMode, scheduleOrderRelease, selectSession, storeState]);

  const keyActions = useMemo<InboxKeyActions>(() => ({
    next: () => moveSelection("next"),
    previous: () => moveSelection("previous"),
    first: () => { if (displayedIds[0]) selectRow(displayedIds[0]); },
    last: () => { if (displayedIds.at(-1)) selectRow(displayedIds.at(-1)!); },
    expand: () => { if (displayedSelection) expand(displayedSelection); },
    openTopRequest: () => { if (displayedSelection) openTopRequest(displayedSelection); },
    toggleThread: () => { if (displayedSelection) toggleThread(displayedSelection); },
    toggleAllThreads,
    goToParent,
    expandThread,
    collapseThread,
    fork: () => {
      if (!previewForkControls) {
        showToast("Fork availability is still loading.", { tone: "error" });
      } else if (!previewForkControls.availability.available) {
        showToast(previewForkControls.availability.reason, { tone: "error" });
      } else {
        previewForkControls.fork();
      }
    },
    nextSplit: () => selectSplit(nextInboxSplitKey(splits.map((split) => split.key), activeSplit?.key ?? null, "next")),
    previousSplit: () => selectSplit(nextInboxSplitKey(splits.map((split) => split.key), activeSplit?.key ?? null, "previous")),
    approve: () => { if (displayedSelection) void decide(displayedSelection, "approve").catch((cause: unknown) => showToast((cause as Error).message, { tone: "error" })); },
    deny: () => { if (displayedSelection) void decide(displayedSelection, "deny").catch((cause: unknown) => showToast((cause as Error).message, { tone: "error" })); },
    archive: () => { if (displayedSelection) void archive(displayedSelection); },
    snooze: () => { if (displayedSelection && sessionRemindersSupported) setSnoozeSessionId(displayedSelection); },
    pin: () => { if (displayedSelection) togglePin(displayedSelection); },
    unread: () => { if (displayedSelection) toggleUnread(displayedSelection); },
    markReviewed: () => {
      const target = displayedSelection ? sessions.get(displayedSelection) : undefined;
      const result = target && outstandingSessionResult(target);
      if (result) markResultReviewed(target.id, result.revision);
    },
    reply: () => { if (displayedSelection) expand(displayedSelection, true); },
    resumeFollow: () => {
      const controls = previewNavigationRef.current;
      if (!controls) return false;
      controls.follow();
      return true;
    },
    pageDown: () => {
      const scroll = viewRef.current?.querySelector<HTMLElement>(".detail-scroll");
      pageInboxPreview(scroll, "next", previewNavigationRef.current?.beginProgrammaticScroll);
    },
    pageUp: () => {
      const scroll = viewRef.current?.querySelector<HTMLElement>(".detail-scroll");
      pageInboxPreview(scroll, "previous", previewNavigationRef.current?.beginProgrammaticScroll);
    },
  }), [activeSplit?.key, archive, collapseThread, decide, displayedIds, displayedSelection, expand, expandThread, goToParent, markResultReviewed, moveSelection, openTopRequest, previewForkControls, selectRow, selectSplit, sessionRemindersSupported, sessions, showToast, splits, toggleAllThreads, togglePin, toggleThread, toggleUnread]);
  // Board mode has no row selection, so the list's j/k/a/d… vocabulary would act on an invisible
  // row; only the shared toolbar (tabs, search, toggle) stays keyboard-reachable there.
  useInboxKeys(!isMobile && !expanded && !boardMode, keyActions);
  // The context menu's session, and its Fork Conversation (#2214, #2161). The previewed session's
  // transcript knows the checkpoint a fork starts from, so its item reads the preview's own
  // availability and forks through it. Any other session is offered exactly where it could fork,
  // and keeps every reason a transcript is not needed for (a running turn among them).
  const menuSession = sessionMenu ? sessions.get(sessionMenu.sessionId) : undefined;
  const menuForkInProgress = useSyncExternalStore(
    subscribeSessionForks,
    () => menuSession ? sessionForkInProgress(menuSession.id) : false,
  );
  const menuPreviewFork = menuSession && !expanded && !boardMode && previewForkControls?.sessionId === menuSession.id
    ? previewForkControls
    : null;
  const menuForkAvailability = useMemo<ConversationForkAvailability | undefined>(() => {
    if (!menuSession) return undefined;
    if (menuPreviewFork) return menuPreviewFork.availability;
    const runner = runners.get(menuSession.runnerId);
    return conversationForkAvailabilityWithoutTranscript({
      driver: menuSession.driver,
      providerSupported: providerSupportsConversationFork(menuSession.driver, resolveCaps(runner, menuSession)),
      hasWorktree: menuSession.worktreePath != null,
      runnerOnline: runner?.status === "online",
      runnerProtocolVersion: runner?.protocolVersion,
      status: menuSession.status,
      queuedPrompts: pendingQueuedPromptCount(menuSession.queued),
      busy: busySessionIds.has(menuSession.id),
      forkInProgress: menuForkInProgress,
      forkRefusal: sessionCommandRefusal(menuSession, "fork"),
    }, !isMobile && !boardMode && menuSession.id === surfaceSessionId
      ? "Fork availability is still loading."
      : FORK_NEEDS_TRANSCRIPT_REASON);
  }, [boardMode, busySessionIds, isMobile, menuForkInProgress, menuPreviewFork, menuSession, runners, surfaceSessionId]);
  const forkFromMenu = useCallback((sessionId: string) => {
    if (previewForkControls?.sessionId === sessionId) previewForkControls.fork();
  }, [previewForkControls]);
  const copySessionId = useCallback(async (sessionId: string) => {
    // The menu has handed focus back to what opened it; a write reports, and a refused one falls
    // back, only while the view is mounted and focus is still there or nowhere.
    const from = document.activeElement;
    const current = () => mountedRef.current && (document.activeElement === null ||
      document.activeElement === document.body || document.activeElement === from);
    const copied = await writeClipboardText(sessionId, current);
    if (copied === null) return;
    if (from instanceof HTMLElement && (document.activeElement === document.body || document.activeElement === null)) from.focus();
    if (copied) showToast("Session ID copied.", { tone: "success", detail: sessionId, detailStyle: "mono" });
    else showToast("Couldn't copy the session ID.", { tone: "error" });
  }, [showToast]);
  const boardSessions = useMemo(() => (expanded ? EMPTY_SESSION_LIST : liveEntries.map((entry) => entry.session)), [expanded, liveEntries]);
  const setupNoticeSessionIds = useMemo(
    () => (expanded ? EMPTY_STRING_SET : worktreeSetupNoticeSessionIds(
      sessions.values(), runners, worktreeSetupNoticeDismissals, worktreeSetupConfigSupported,
    )),
    [expanded, sessions, runners, worktreeSetupNoticeDismissals, worktreeSetupConfigSupported],
  );
  const openGeneratedWorktreeSetup = useCallback((sessionId: string) => {
    selectSession(sessionId, activeSplit?.key ?? null);
    navigate({ name: "session", id: sessionId, location: { path: ".wollipog.json" } });
  }, [activeSplit?.key, navigate, selectSession]);

  // The list and preview (§6.3), on desktop and tablet only. A state in both panes' place (No
  // Matches #2200, an empty group #2220) gives the list the whole page, with no preview to divide
  // from. Stacked is whole rows of the stored ratio; Preview Right (#2219) is the stored list width
  // beside the preview, in windows 1100px and wider.
  const split = !boardMode && !isMobile && !expanded && !pageState;
  const layout: SessionsPreviewLayout = previewLayout === "right" && !isCompact ? "right" : "below";
  const stacked = split && layout === "below";
  const changeListWidth = useCallback((width: number) => {
    setListWidth(width);
    saveSessionsListWidth(width, instanceScope);
  }, [instanceScope]);
  const listRows = sessionsListRowsForRatio(inbox.splitRatio, splitGeometry);
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!stacked || !view) return;
    const measure = () => {
      const next = readSessionsSplitGeometry(view);
      setSplitGeometry((current) => current.area === next.area && current.rowHeight === next.rowHeight &&
        current.pad === next.pad ? current : next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    return () => observer.disconnect();
  }, [stacked]);
  // The list's notices take whole rows of the stacked list's height (#2221): the rows start right
  // under them and keep to whole rows, and the divider stays where the stored ratio puts it. What
  // the notices leave of their last row is space under the last whole row, above the divider.
  const listNoticesRef = useRef<HTMLDivElement>(null);
  // Put errors before even a long list of working reports in both visual and keyboard order.
  const [noticeErrors, setNoticeErrors] = useState<HTMLDivElement | null>(null);
  const showNoticeError = (notice: ReactNode) => noticeErrors && createPortal(notice, noticeErrors);
  const [listNoticesHeight, setListNoticesHeight] = useState(0);
  useLayoutEffect(() => {
    const notices = listNoticesRef.current;
    if (!stacked || !notices) {
      setListNoticesHeight(0);
      return;
    }
    const measure = () => setListNoticesHeight(notices.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(notices);
    return () => observer.disconnect();
  }, [stacked]);
  // The epsilon keeps notices of exactly whole rows from taking one more through floating-point error.
  const listNoticeRows = stacked && listNoticesHeight > 0 && splitGeometry.rowHeight > 0
    ? Math.ceil(listNoticesHeight / splitGeometry.rowHeight - 1e-6)
    : 0;
  // A resize or expanded error details can shrink a notice that already holds focus. Keep that control
  // inside the notice's own scroller without moving the list or taking focus elsewhere.
  useLayoutEffect(() => {
    const notices = listNoticesRef.current;
    if (expanded || !notices || typeof ResizeObserver === "undefined") return;
    const revealFocusedControl = () => {
      const focused = notices.ownerDocument.activeElement;
      if (!(focused instanceof HTMLElement) || !notices.contains(focused)) return;
      const bounds = notices.getBoundingClientRect(), control = focused.getBoundingClientRect();
      const style = getComputedStyle(focused);
      const outline = style.outlineStyle === "none" ? 0 :
        parseFloat(style.outlineWidth) + Math.max(0, parseFloat(style.outlineOffset));
      const clearance = outline + 1;
      if (control.bottom + clearance > bounds.bottom) notices.scrollTop += control.bottom + clearance - bounds.bottom;
      else if (control.top - clearance < bounds.top) notices.scrollTop -= bounds.top - control.top + clearance;
    };
    const observer = new ResizeObserver(revealFocusedControl);
    observer.observe(notices);
    notices.addEventListener("focusin", revealFocusedControl);
    return () => {
      observer.disconnect();
      notices.removeEventListener("focusin", revealFocusedControl);
    };
  }, [expanded]);
  // A list notice that held focus and went (Dismiss All took the last skill) leaves focus in the list.
  const focusListZone = useCallback(() => {
    const target = listRef.current ?? stateRef.current ?? document.getElementById("page-title");
    target?.focus({ preventScroll: true });
  }, []);
  const activeProjectId = activeSplit?.project?.kind === "durable" ? activeSplit.project.project.id : undefined;
  const activeDurableProject = activeSplit?.project?.kind === "durable" ? activeSplit.project.project : null;
  // The setup suggestion is per Project (#1977): one notice above the list on that Project's tab,
  // none on All, and never inside a row.
  const activeSetupSession = useMemo(() => {
    if (!activeProjectId) return undefined;
    for (const sessionId of setupNoticeSessionIds) {
      const candidate = sessions.get(sessionId);
      if (candidate?.projectId === activeProjectId) return candidate as SessionView & { projectId: string };
    }
    return undefined;
  }, [activeProjectId, sessions, setupNoticeSessionIds]);
  const newSession = () => onNewSession?.(activeNewSessionPreset);
  const projectPinned = (split: InboxSplit) => split.key !== null && (pinnedProjects.has(split.key) ||
    (split.project?.kind === "durable" && split.project.legacyKeys.some((key) => pinnedProjects.has(key))));
  const projectActionsFor = (split: InboxSplit): ProjectSplitActionsProps => {
    const durableProjectId = split.project?.kind === "durable" ? split.project.project.id : undefined;
    return {
      split,
      unfilteredSplit: baseSplits.find((candidate) => candidate.key === split.key),
      runner: runners.get(sessionGroupRunnerId(split) ?? ""),
      stopBeforeArchiveSupported,
      pinned: projectPinned(split),
      onPinnedChange: (enabled) => setProjectPinned(split, enabled),
      onNewSession: (preset) => onNewSession?.(preset),
      onManageProject: durableProjectId ? () => navigate({ name: "projects", id: durableProjectId }) : undefined,
    };
  };
  const changeViewMode = (mode: SessionsViewMode) => {
    if (mode === viewMode) return;
    // The route IS the mode; the App-level view effect persists it as last-used.
    // A tab the URL names stays named across the mode switch.
    navigate({ name: mode === "board" ? "board" : "inbox", ...(routeSplit === undefined ? {} : { split: routeSplit }) });
  };
  // The callbacks made here are new closures on every render of the list; stable ones that call the
  // latest let the memoized session skip those renders (#2872). Callbacks the list was handed, and the
  // registrations the session's effects clean up with, are already stable and pass through as they are.
  const surfaceCallbacks = useStableCallbacks<Partial<SessionDetailProps>>({
    onExpand: () => { if (surfaceSessionId) expand(surfaceSessionId); },
    onNextSession: () => hopExpanded("next"),
    onPreviousSession: () => hopExpanded("previous"),
    onApprove: () => {
      if (!surfaceSessionId) return;
      void decide(surfaceSessionId, "approve").catch((cause: unknown) => showToast((cause as Error).message, { tone: "error" }));
    },
    onDeny: () => {
      if (!surfaceSessionId) return;
      void decide(surfaceSessionId, "deny").catch((cause: unknown) => showToast((cause as Error).message, { tone: "error" }));
    },
    onArchive: () => { if (surfaceSessionId) void archive(surfaceSessionId); },
    ...(sessionRemindersSupported && surfaceSessionId ? {
      onSnooze: () => setSnoozeSessionId(surfaceSessionId),
      onDismissReminder: () => {
        void dismissReturnedReminder(surfaceSessionId)
          .catch((cause: unknown) => showToast((cause as Error).message, { tone: "error" }));
      },
    } : {}),
    ...(expanded || !surfaceSessionId ? {} : {
      onSessionMenu: (anchor: { x: number; y: number }, restoreTarget: () => HTMLElement | null) =>
        openSessionMenuAt(surfaceSessionId, anchor, restoreTarget),
      onOpenRequest: (requestId: string) => {
        const target = sessions.get(surfaceSessionId);
        if (target) openRequest(target, requestId);
      },
    }),
  });
  const surfaceProps: SessionDetailProps = {
    sessionId: surfaceSessionId ?? "",
    mode: expanded ? "expanded" : "preview",
    sourceLocation: expanded ? sourceLocation : undefined,
    campaignTarget: expanded ? campaignTarget : undefined,
    attentionTarget: expanded ? attentionTarget : undefined,
    topbarControls: expanded ? topbarControls : undefined,
    rightPanel,
    onOpenTerminal,
    terminalOpen: expanded && terminalOpen,
    onHideTerminal,
    pinnedSummary: expanded ? pinnedSummary : undefined,
    composerFocusIntent: focusComposerSessionId === surfaceSessionId ? "reply" : undefined,
    onComposerFocusConsumed,
    onBack: onCollapse,
    ...surfaceCallbacks,
    ...(sessionRemindersSupported && surfaceSessionId
      ? { reminder: expanded ? expandedReminder : reminders.get(surfaceSessionId) }
      : {}),
    onPreviewNavigationReady: expanded ? undefined : registerPreviewNavigation,
    onPreviewForkReady: expanded ? undefined : setPreviewForkControls,
  };
  return (
    <>
    <Profiler id={INBOX_VIEW_PROBE} onRender={reportRenderProbe} />
    {/* The Sessions page header (§4.2): the view switch, the Snoozed filter, ⋯ and New Session; on a
        phone, the 48px app bar with the group picker (#2211). It goes when a session opens, and the
        view below keeps its place in the tree. */}
    {!expanded && isMobile && (
      <SessionsAppBar
        title={destination("inbox").name}
        splits={searchedSplits}
        labels={groupLabels}
        activeKey={activeSplit?.key ?? null}
        snoozed={reminderMode === "snoozed"}
        // No Snoozed Sessions (#2220) already says so and offers Show Active: no second strip.
        snoozedStrip={reminderMode === "snoozed" && situation?.kind !== "snoozed"}
        onSelectGroup={selectSplit}
        search={{
          open: phoneSearchOpen || query !== "",
          query,
          onOpen: () => setPhoneSearchOpen(true),
          onChange: changeQuery,
          // Cancel hands focus back to Search itself, so it clears without the list's focus handoff.
          onCancel: () => {
            changeQuery("");
            setPhoneSearchOpen(false);
          },
        }}
        viewMode={viewMode}
        onViewModeChange={changeViewMode}
        reminders={sessionRemindersSupported ? { snoozedCount, onModeChange: setReminderMode } : null}
        newProjectUnavailableReason={projectsSupported ? null : "New Project is unavailable on this connection."}
        onNewProject={() => setCreatingProject(true)}
        projectActions={activeSplit && activeSplit.project !== null ? projectActionsFor(activeSplit) : null}
        // While the page's state offers New Session, the bar does not (§12.1, #2220).
        onNewSession={stateOffersNewSession ? undefined : newSession}
        newSessionShortcut={shortcutDisplay("new-session")}
        boardFilters={boardMode ? <BoardFiltersSheet sessions={boardSessions} /> : undefined}
        boardFilterStrip={boardMode ? <BoardFilterStrip sessions={boardSessions} /> : undefined}
      />
    )}
    {!expanded && !isMobile && (
      <PageHeader
        title={destination("inbox").name}
        controls={(
          <>
            <SegmentedControl<SessionsViewMode>
              label="Sessions View"
              value={viewMode}
              options={[
                { value: "list", label: <><ListIcon size={16} />List</>, ariaLabel: "List", title: "List" },
                { value: "board", label: <><BoardIcon size={16} />Board</>, ariaLabel: "Board", title: "Board" },
              ]}
              onChange={changeViewMode}
            />
            {/* Where the preview sits (§6.3, #2219): only where Preview Right can apply, so the compact
                header keeps its budget. The Board keeps its place but hides it from sight, focus and
                the accessibility tree, so switching List / Board never moves the switch (#2159). */}
            {!isMobile && !isCompact && (
              <span className="sessions-preview-layout" data-reserved={boardMode ? "" : undefined}
                aria-hidden={boardMode || undefined} inert={boardMode || undefined}>
                <SegmentedControl<SessionsPreviewLayout>
                  label="Preview Layout"
                  value={previewLayout}
                  options={[
                    { value: "below", label: <PanelBottomIcon size={16} />, ariaLabel: "Preview Below", title: "Preview below the list" },
                    { value: "right", label: <PanelRightIcon size={16} />, ariaLabel: "Preview Right", title: "Preview beside the list" },
                  ]}
                  onChange={setPreviewLayout}
                />
              </span>
            )}
          </>
        )}
        secondary={sessionRemindersSupported ? [{
          label: "Snoozed",
          menuLabel: "Show Snoozed Sessions",
          pressed: reminderMode === "snoozed",
          count: snoozedCount,
          onClick: () => setReminderMode((mode) => mode === "snoozed" ? "ordinary" : "snoozed"),
        }] : []}
        menu={[
          {
            label: "New Project…",
            disabled: !projectsSupported,
            description: projectsSupported ? undefined : "New Project is unavailable on this connection.",
            onClick: () => setCreatingProject(true),
          },
          ...(onOpenShortcuts ? [{ label: "Keyboard Shortcuts", onClick: () => onOpenShortcuts() }] : []),
        ]}
        primary={stateOffersNewSession ? undefined : { label: "New Session", shortcut: shortcutDisplay("new-session"), onClick: newSession }}
        tabs={(
          <SessionGroupTabs
            splits={searchedSplits}
            labels={groupLabels}
            activeKey={activeSplit?.key ?? null}
            snoozed={reminderMode === "snoozed"}
            onSelect={selectSplit}
            onTabKeyDown={onTabKeyDown}
            tabRef={(key, node) => {
              if (node) tabRefs.current.set(key ?? "all", node);
              else tabRefs.current.delete(key ?? "all");
            }}
            tabMenu={(split, { active, request, closeRequest }) => {
              if (split.project === null) return null;
              return (
                <ProjectSplitMenu
                  // The tab counts a search's matches; the group's actions (Archive All Sessions)
                  // still act on the whole group.
                  {...projectActionsFor(splits.find((candidate) => candidate.key === split.key) ?? split)}
                  active={active}
                  tabMenu={request}
                  onTabMenuClose={closeRequest}
                />
              );
            }}
            tools={(
              <>
                {boardMode && <BoardFilterTools sessions={boardSessions} />}
                <SessionsSearchField
                  value={query}
                  onChange={changeQuery}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
                        !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !isMobile && !boardMode) {
                      event.preventDefault();
                      event.stopPropagation();
                      setSearchFocusPending(true);
                      return;
                    }
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    exitSearch();
                  }}
                />
              </>
            )}
          />
        )}
      />
    )}
    <div
      className={`inbox-view${split ? " master-detail sessions-md" : ""}${expanded ? " expanded" : ""}${boardMode ? " board-mode" : ""}`}
      ref={viewRef}
      data-layout={split ? layout : undefined}
      style={!split ? undefined : stacked
        ? { "--sessions-list-rows": listRows, "--sessions-list-head-rows": listNoticeRows } as CSSProperties
        : { "--sessions-list-w": `${listWidth}px` } as CSSProperties}
      data-focus-zone={expanded ? "main" : "list"}
    >
      <section
        className="inbox-list-pane"
        aria-label="Sessions"
        aria-hidden={expanded || undefined}
        inert={expanded || undefined}
      >
        {!expanded && (
          <>
            {/* One mounted notice slot: above the list on desktop, below its scroller on a phone so
                asynchronously loaded recommendations cannot move the already rendered top rows. */}
            <div className="inbox-list-notices" ref={listNoticesRef}>
              <div className="inbox-notice-errors" ref={setNoticeErrors} />
              <AssistantConfirmationsNotice waiting={assistantConfirmations} />
              <ErrorBoundary compact name="Campaign Closure Reports" wrapError={showNoticeError}>
                <Suspense fallback={null}><CampaignClosureReports /></Suspense>
              </ErrorBoundary>
              <ErrorBoundary compact name="Historical Evidence" wrapError={showNoticeError}>
                <Suspense fallback={null}><HistoricalEvidenceAccess onFocusLost={focusListZone} /></Suspense>
              </ErrorBoundary>
              <SessionsListNotices
                signIns={machineProviderLogins}
                machineName={machineName}
                {...(activeSetupSession && activeDurableProject
                  ? { setup: { session: activeSetupSession, projectName: activeDurableProject.name } }
                  : {})}
                hidden={snapshot.offline}
                onOpenSkill={(skillId) => navigate({ name: "skills", id: skillId })}
                onSetupGenerated={openGeneratedWorktreeSetup}
                onFocusLost={focusListZone}
              />
            </div>
            {pageState ? (
              // One state in both panes' place (§6.1), on the page grid. It is the list zone's landing
              // spot while the list is replaced (F6, §16.1).
              <div className="master-detail-state inbox-state" tabIndex={-1} ref={stateRef}>
                {noMatches ? (
                  <SessionsNoMatches
                    query={deferredQuery}
                    group={{
                      kind: activeSplit?.kind ?? "all",
                      name: activeSplit ? sessionGroupFullName(groupLabels.get(activeSplit.key) ?? { name: activeSplit.name }) : "",
                    }}
                    onClearSearch={exitSearch}
                    {...(openSearchPalette ? { onSearchTranscripts: () => openSearchPalette(deferredQuery.trim()) } : {})}
                  />
                ) : arrivalFailedCount !== null ? (
                  <SessionsArrivalFailed
                    group={activeSplit ? sessionGroupFullName(groupLabels.get(activeSplit.key) ?? { name: activeSplit.name }) : ""}
                    count={arrivalFailedCount}
                    detail={arrival.detail}
                    onRetry={retryArrival}
                  />
                ) : situation ? (
                  <SessionsSituationState
                    situation={situation}
                    newSessionShortcut={shortcutDisplay("new-session")}
                    onNewSession={newSession}
                    {...(projectsSupported ? { onNewProject: () => setCreatingProject(true) } : {})}
                    {...(activeProjectId ? { onManageProject: () => navigate({ name: "projects", id: activeProjectId }) } : {})}
                    onShowActive={() => setReminderMode("ordinary")}
                    onShowSnoozed={() => setReminderMode("snoozed")}
                  />
                ) : (
                  <State variant="offline" pageLevel>Reconnecting…</State>
                )}
              </div>
            ) : boardMode ? (
              <Board
                sessions={boardSessions}
                pinnedSessionIds={pinnedSessions}
                reminders={reminders}
                searchActive={normalizedQuery.length > 0 || (activeSplit?.key ?? null) !== null || reminderMode === "snoozed"}
                onShowAll={() => {
                  exitSearch();
                  selectSplit(null);
                  setReminderMode("ordinary");
                }}
                onNewSession={newSession}
                onSessionMenu={openSessionMenuAt}
                column={boardColumn}
                onColumnChange={setBoardColumn}
              />
            ) : listSkeleton ? (
              <SessionsListSkeleton count={syncingCount} threeRow={isMobile} />
            ) : (
              <>
                {/* The last-known list stays readable and operable while the connection is down, dimmed
                    under a neutral line in the list head (§12.5). The wrapper is always there, so
                    reconnecting keeps the grid, its scroll position and its focus. */}
                <StaleContent stale={listOffline} className="inbox-list-stale">
                  <InboxList
                    ref={captureListRef}
                    entries={entries}
                    query={normalizedQuery}
                    selectedSessionId={displayedSelection}
                    pinnedSessionIds={pinnedSessions}
                    pinnedAncestorSessionIds={pinnedAncestorSessionIds}
                    seen={seen}
                    onSelect={handleSelect}
                    onExpand={expand}
                    onToggleThread={toggleThread}
                    onScrollPosition={(scrollTop, layoutCorrection) => {
                      if (expandedSessionIdRef.current !== null) return;
                      inboxScrollPositions.set(instanceScope, scrollTop);
                      if (layoutCorrection) return;
                      // Native pans cancel pointer events; wheel and momentum scrolling have no press.
                      // Wait until all native scroll listeners record the anchor before a parent commit.
                      // Browser-dispatched events can run microtasks between those listeners.
                      window.requestAnimationFrame(() => { if (mountedRef.current) holdOrderAfterNavigation(); });
                    }}
                    onTouchGestureChange={handleTouchGestureChange}
                    onPointerTargetChange={handlePointerTargetChange}
                    onPointerPressChange={handlePointerPressChange}
                    onSessionMenu={openRowSessionMenu}
                    onArchive={archiveRow}
                    {...(sessionRemindersSupported ? { onSnooze: snoozeRow } : {})}
                    stopBeforeArchiveSupported={stopBeforeArchiveSupported}
                  />
                </StaleContent>
              </>
            )}
          </>
        )}
      </section>

      {!boardMode && !pageState && (!isMobile || expanded) && (
        <>
          {stacked && (
            <SessionsSplitDivider grid={viewRef} geometry={splitGeometry} rows={listRows} onRatioChange={setInboxRatio} />
          )}
          {split && !stacked && <SessionsListWidthDivider grid={viewRef} width={listWidth} onWidthChange={changeListWidth} />}
          <div className="inbox-preview-pane" ref={previewPaneRef} data-focus-zone="main">
            {surfaceSessionId && !listSkeleton ? (
              <LazySessionBoundary sessionId={surfaceSessionId} preview={!expanded} isMobile={isMobile}
                containerRef={previewPaneRef} onBack={onCollapse ?? (() => navigate({ name: "inbox" }))}>
              <Suspense fallback={expanded
                ? <SessionPlaceholder sessionId={surfaceSessionId} preview={false} isMobile={isMobile}
                    placeholder={{ title: "Loading Session…", hint: null, variant: "loading", actions: [] }}
                    onBack={onCollapse ?? (() => navigate({ name: "inbox" }))} onRetry={() => {}} />
                : <SessionsPreviewSkeleton />}>
                <InboxSessionDetail key={surfaceSessionId} {...surfaceProps} />
              </Suspense>
              </LazySessionBoundary>
            ) : (
              // Rows always select their first (inbox.ts repairInboxSelection), so the preview is
              // empty only while the list loads.
              <SessionsPreviewSkeleton />
            )}
          </div>
        </>
      )}
      {creatingProject && (
        <LazyDialogBoundary title="New Project" onClose={() => setCreatingProject(false)}>
          <CreateProjectDialog
            accessScopeManagementSupported={accessScopeManagementSupported}
            retrySupported={projectCreationRetrySupported}
            projects={allProjects}
            onClose={() => setCreatingProject(false)}
            onCreated={(project) => {
              setCreatingProject(false);
              showToast(`Created ${project.name}.`);
            }}
          />
        </LazyDialogBoundary>
      )}
      {sessionMenu && menuSession && (
        <SessionContextMenu
          state={sessionMenu}
          session={menuSession}
          pinned={pinnedSessions.has(sessionMenu.sessionId)}
          unread={sessionMenu.unread}
          snoozeAvailable={sessionRemindersSupported}
          reminder={reminders.get(sessionMenu.sessionId)}
          stopBeforeArchiveSupported={stopBeforeArchiveSupported}
          forkAvailability={menuForkAvailability}
          // The list's keys act on the selected row, so its keycaps are shown only for that session.
          showKeys={!isMobile && !boardMode && !expanded && sessionMenu.sessionId === displayedSelection}
          onClose={() => setSessionMenu(null)}
          onReply={(sessionId) => expand(sessionId, true)}
          onSetUnread={setSessionUnread}
          onFork={forkFromMenu}
          onRename={(sessionId) => {
            // The dialog snapshots focus AFTER the menu item unmounts, so it needs a durable
            // return target — the same resolver the menu itself restores through.
            const restore = sessionMenu.restoreTarget;
            setRenameSession({ sessionId, returnFocusRef: { get current() { return restore(); } } });
          }}
          onTogglePin={togglePin}
          onMarkReviewed={sessionMenu.reviewedResultRevision && outstandingSessionResult(sessions.get(sessionMenu.sessionId)!) ? (sessionId) => {
            if (sessionMenu.reviewedResultRevision) markResultReviewed(sessionId, sessionMenu.reviewedResultRevision);
          } : undefined}
          onSnooze={(sessionId) => {
            const restore = sessionMenu.restoreTarget;
            setSnoozeReturnFocusRef({ get current() { return restore(); } });
            setSnoozeSessionId(sessionId);
          }}
          onDismissReminder={(sessionId) => {
            void dismissReturnedReminder(sessionId)
              .catch((cause: unknown) => showToast((cause as Error).message, { tone: "error" }));
          }}
          onCopyId={(sessionId) => void copySessionId(sessionId)}
          onArchive={(sessionId) => {
            // On a phone the confirmation replaces the sheet, and Back brings the sheet back (§7.5).
            const menu = sessionMenu;
            void archive(sessionId, isMobile ? { label: "Back to Session Actions", run: () => setSessionMenu(menu) } : undefined);
          }}
          renameRefusal={sessionCommandRefusal(menuSession, "rename")}
          archiveRefusal={sessionArchiveActionRefusal(menuSession)}
        />
      )}
      {renameSession && sessions.has(renameSession.sessionId) && (
        <RenameSessionDialog
          key={renameSession.sessionId}
          session={sessions.get(renameSession.sessionId)!}
          onClose={() => setRenameSession(null)}
          onRenamed={(updated) => {
            loadSession(updated);
            showToast("Session renamed.");
          }}
          {...(renameSession.returnFocusRef ? { returnFocusRef: renameSession.returnFocusRef } : {})}
        />
      )}
      {snoozeSessionId && sessionRemindersSupported && snoozeDialogLoaded && (
        <Suspense fallback={null}>
          <SnoozeDialog
            key={snoozeSessionId}
            sessionTitle={snoozeSessionTitle}
            reminder={snoozeReminder}
            supportsSomeday={indefiniteSessionRemindersSupported}
            {...(snoozeReturnFocusRef ? { returnFocusRef: snoozeReturnFocusRef } : {})}
            onClose={() => {
              setSnoozeSessionId(null);
              setSnoozeReturnFocusRef(undefined);
            }}
            onSave={(request, previous) => saveReminder(snoozeSessionId, request, previous)}
            onRemove={(previous) => removeReminder(snoozeSessionId, previous)}
            onReconcile={async () => (await api.sessionReminder(snoozeSessionId)).reminder}
          />
        </Suspense>
      )}
    </div>
    </>
  );
}

function scheduleForReminder(reminder: SessionReminderView): SnoozeScheduleInput {
  if (reminder.scheduleKind === "someday") {
    return { scheduleKind: "someday", originalExpression: reminder.originalExpression };
  }
  return {
    scheduleKind: "timed",
    scheduledFor: reminder.scheduledFor,
    timeZone: reminder.timeZone,
    originalExpression: reminder.originalExpression,
  };
}
