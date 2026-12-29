import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { VirtualScrollAnchor } from "./components/MeasuredVirtualList.js";
import { dispatchVirtualViewportIntent, VIRTUAL_ROW_RESIZE_EVENT, VIRTUAL_VIEWPORT_CORRECTION_EVENT } from "./viewport-intent.js";

export const FOLLOW_TAIL_THRESHOLD_PX = 48;
export const FOLLOW_TAIL_RESUME_THRESHOLD_PX = 2;
export const FOLLOW_TAIL_SCROLL_INTENT_DELAY_MS = 120;
export const FOLLOW_TAIL_PROGRAMMATIC_SCROLL_SETTLE_MS = 120;
/** Tolerance for matching a scroll event against the predicted layout-owned position. */
export const FOLLOW_TAIL_LAYOUT_SCROLL_EPSILON_PX = 1;
const FOLLOW_TAIL_PROGRAMMATIC_SCROLL_MAX_MS = 2_000;
const FOLLOW_TAIL_SETTLE_FRAMES = 8;

export type FollowTailState = "following" | "paused" | "previewing";

/** One row of the transcript; `id` is the event sequence that created it, so it orders appends. */
export interface FollowTailRow {
  id: number;
}

/** Rows newer than the reader's detach point. Prepended earlier history is older, never new. */
export function countRowsAfter(rows: readonly FollowTailRow[], baseline: number): number {
  let count = 0;
  for (const row of rows) if (row.id > baseline) count += 1;
  return count;
}

function newestRowId(rows: readonly FollowTailRow[]): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const row of rows) if (row.id > newest) newest = row.id;
  return newest;
}

export interface FollowTailMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface FollowTailKey {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** The part of a native `touchstart` that says which fingers went down, and where. */
export type FollowTailTouchStart = Pick<TouchEvent, "target" | "changedTouches">;

export interface UseFollowTailOptions {
  /** The mounted transcript element. */
  scrollRef: RefObject<HTMLElement | null>;
  /** Changes whenever streamed or optimistic transcript content changes. */
  contentRevision: unknown;
  /** The session itself is the reset boundary; display-mode changes are intentionally omitted. */
  sessionId: string;
  /** Separates saved reader positions for the same session on different instances. */
  persistenceScope?: string;
  /** The transcript's rows, for counting the ones that arrive while the reader is away. */
  rows?: readonly FollowTailRow[];
  /** The rows' id space (the session's event epoch). A new one restarts the count from its rows. */
  rowGeneration?: unknown;
  /** A cold current-turn opening owns its first position before any content can paint. */
  openingAnchor?: VirtualScrollAnchor | null;
  /** A frozen read-local window cannot follow live activity in another coordinate space. */
  allowFollowing?: boolean;
  /** False while newer activity is not loaded: the end of those rows is not the latest message, so
   * scrolling there keeps the reader where they are. `follow` still returns to the latest one. */
  resumeAtBottom?: boolean;
}

export interface FollowTailApi {
  state: FollowTailState;
  isFollowing: boolean;
  /** Synchronous even between a scroll gesture and the next React commit. */
  isFollowingNow: () => boolean;
  /** Rows appended since the reader left the tail; 0 while following. */
  newRowCount: number;
  /** Whether the transcript overflows at all. One that cannot scroll is at its latest message, so
   * there is nothing to jump to, whatever the follow state (#2526). */
  canScroll: boolean;
  pause: () => void;
  preview: () => void;
  /** Claims viewport movement before Inbox paging starts its programmatic scroll. */
  beginProgrammaticScroll: (direction: "next" | "previous") => void;
  follow: () => void;
  /** Stable mount-time reader for the latest persisted logical anchor. */
  getInitialAnchor: () => VirtualScrollAnchor | null;
  onVisibleAnchorChange: (anchor: VirtualScrollAnchor) => void;
  onAnchorLost: (anchor: VirtualScrollAnchor) => void;
  /** Forgets the reading position because the caller replaces the rows it is in and places the reader
   * itself. Losing that row would otherwise return them to the latest message. */
  releaseAnchor: () => void;
  onScroll: () => void;
  onWheel: (event: Pick<WheelEvent, "deltaY">) => void;
  onPointerMove: (event: Pick<PointerEvent, "buttons">) => void;
  /** A native touch went down on the reader: following pauses, and each finger counts as held
   * until that touch itself ends. */
  onTouchStart: (event: FollowTailTouchStart) => void;
  /** A touch pointer went down on the reader: following pauses, and the pointer counts as held until
   * it lifts or is cancelled. A drag the floating tail control hands over (#2425) arrives only as
   * these. */
  onTouchPointerDown: (event: Pick<PointerEvent, "pointerId">) => void;
  /** A held touch claimed earlier history even though the viewport could not scroll. */
  onTouchHistoryGesture: () => void;
  /** Returns true when the caller should consume the key event. */
  onKeyDown: (event: FollowTailKey) => boolean;
}

export function isAtFollowTailBottom(
  metrics: FollowTailMetrics,
  threshold = FOLLOW_TAIL_THRESHOLD_PX,
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold;
}

/** Whether the transcript has anywhere to scroll, beyond the sub-pixel slack of the resume band. */
export function canFollowTailScroll(metrics: Pick<FollowTailMetrics, "scrollHeight" | "clientHeight">): boolean {
  return metrics.scrollHeight - metrics.clientHeight > FOLLOW_TAIL_RESUME_THRESHOLD_PX;
}

export function nextFollowTailState(
  state: FollowTailState,
  event: "pause" | "preview" | "resume",
): FollowTailState {
  if (event === "pause") return "paused";
  if (event === "preview") return "previewing";
  if (event === "resume") return "following";
  return state;
}

interface FollowTailSnapshot {
  state: FollowTailState;
  anchor: VirtualScrollAnchor | null;
  /** Mounted readers keep this identity through cleanup. Expiration revokes it so an old
   * layout-effect cleanup or queued anchor callback cannot recreate a discarded position. */
  generation: { valid: boolean };
}

const MAX_FOLLOW_TAIL_SNAPSHOTS = 200;
const followTailSnapshots = new Map<string, FollowTailSnapshot>();

function snapshotKey(scope: string, sessionId: string): string {
  return `${scope.length}:${scope}${sessionId}`;
}

function loadSnapshot(key: string): FollowTailSnapshot {
  let snapshot = followTailSnapshots.get(key);
  if (!snapshot) {
    snapshot = { state: "following", anchor: null, generation: { valid: true } };
    storeSnapshot(key, snapshot, snapshot.generation);
  }
  return { ...snapshot, anchor: snapshot.anchor && { ...snapshot.anchor } };
}

function storeSnapshot(
  key: string,
  snapshot: Pick<FollowTailSnapshot, "state" | "anchor">,
  generation: FollowTailSnapshot["generation"],
): void {
  if (!generation.valid) return;
  followTailSnapshots.delete(key);
  followTailSnapshots.set(key, { ...snapshot, anchor: snapshot.anchor && { ...snapshot.anchor }, generation });
  while (followTailSnapshots.size > MAX_FOLLOW_TAIL_SNAPSHOTS) {
    const oldest = followTailSnapshots.keys().next().value as string | undefined;
    if (oldest == null) break;
    followTailSnapshots.get(oldest)!.generation.valid = false;
    followTailSnapshots.delete(oldest);
  }
}

/** Whether a reader has a saved position for this session, without disturbing it.
 *
 * Store retains a bounded contiguous reader window across navigation, so saved positions restore
 * against already-loaded rows. Eviction or an event-epoch change expires the matching position;
 * callers can then open at the tail without walking the whole log to restore an absent row. */
export function hasSavedFollowTailAnchor(scope: string, sessionId: string): boolean {
  const snapshot = followTailSnapshots.get(snapshotKey(scope, sessionId));
  // Exactly what `getInitialAnchor` would hand back. A visible anchor is recorded continuously,
  // including while following, so testing the anchor alone would report every session ever
  // rendered as needing restoration.
  return snapshot != null && snapshot.state !== "following" && snapshot.anchor != null;
}

/** A position whose rows were evicted or replaced must not turn the next open into a full-log
 * fetch. Expire only this instance's reader; another instance may still hold its own window. */
export function expireFollowTailAnchor(scope: string, sessionId: string): void {
  const key = snapshotKey(scope, sessionId);
  const snapshot = followTailSnapshots.get(key);
  if (snapshot) snapshot.generation.valid = false;
  followTailSnapshots.delete(key);
}

/** Transfer a proven logical anchor into another coordinate space. Revoke queued writes from
 * the old owner before seeding the remounted reader. */
export function seedFollowTailAnchor(scope: string, sessionId: string, anchor: VirtualScrollAnchor,
  state: FollowTailState = "paused"): void {
  expireFollowTailAnchor(scope, sessionId);
  const key = snapshotKey(scope, sessionId);
  const snapshot = loadSnapshot(key);
  storeSnapshot(key, { state, anchor }, snapshot.generation);
}

export function isFollowTailUpwardReadingKey(event: FollowTailKey): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return event.key === "k" || event.key === "ArrowUp" || event.key === "PageUp" ||
    event.key === "Home" || (event.key === " " && event.shiftKey);
}

export function isFollowTailResumeKey(event: FollowTailKey): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return event.key === "End" || (event.shiftKey && event.key.toLowerCase() === "g");
}

/** Owns the following/paused transition rules and all automatic bottom-scroll requests. */
export function useFollowTail({
  scrollRef,
  contentRevision,
  sessionId,
  persistenceScope = "default",
  rows,
  rowGeneration,
  openingAnchor,
  allowFollowing = true,
  resumeAtBottom = true,
}: UseFollowTailOptions): FollowTailApi {
  const initialKey = snapshotKey(persistenceScope, sessionId);
  const initialSnapshotRef = useRef<FollowTailSnapshot | undefined>(undefined);
  if (!initialSnapshotRef.current) initialSnapshotRef.current = loadSnapshot(initialKey);
  const [, setState] = useState<FollowTailState>(initialSnapshotRef.current.state);
  const [canScroll, setCanScroll] = useState(false);
  const stateRef = useRef<FollowTailState>(initialSnapshotRef.current.state);
  const anchorRef = useRef<VirtualScrollAnchor | null>(initialSnapshotRef.current.anchor);
  const snapshotGenerationRef = useRef(initialSnapshotRef.current.generation);
  const activeKeyRef = useRef(initialKey);
  const rowsRef = useRef<readonly FollowTailRow[]>([]);
  rowsRef.current = rows ?? [];
  const resumeAtBottomRef = useRef(resumeAtBottom);
  resumeAtBottomRef.current = resumeAtBottom;
  /** The newest row id when the reader left the tail; null while following or not yet known. */
  const detachBaselineRef = useRef<number | null>(null);
  const rowGenerationRef = useRef(rowGeneration);
  const previousSessionIdRef = useRef(sessionId);
  const followFrameRef = useRef<number | null>(null);
  const followFramesRemainingRef = useRef(0);
  /** Settle frames left that re-pin unconditionally, rather than only for a change no pin covered. */
  const followConvergeFramesRef = useRef(0);
  /** A change has landed since the last bottom pin, and a settle frame should pin for it. */
  const followDirtyRef = useRef(false);
  const resizeFollowOwnsScrollRef = useRef(false);
  const scrollIntentTimerRef = useRef<number | null>(null);
  const viewportGeometryRef = useRef<{ scrollTop: number; scrollHeight: number; clientHeight: number } | null>(null);
  const layoutScrollPredictionRef = useRef<number | null>(null);
  /** Each held finger, keyed by its touch or pointer identity, with the listeners awaiting its end. */
  const heldTouchesRef = useRef(new Map<string, () => void>());
  /** The press the held fingers belong to: whether it began following and expressed reading intent,
   * through native/nested scrolling or an earlier-history gesture with no scroll range (#3188). */
  const pressRef = useRef<{ startedFollowing: boolean; reading: boolean } | null>(null);
  const programmaticScrollRef = useRef<{
    direction: "next" | "previous";
    settleTimer: number | null;
    maxTimer: number;
  } | null>(null);

  const currentKey = snapshotKey(persistenceScope, sessionId);
  const openingPositionRef = useRef<string | null>(null);
  if (activeKeyRef.current !== currentKey) {
    const restored = loadSnapshot(currentKey);
    activeKeyRef.current = currentKey;
    stateRef.current = restored.state;
    anchorRef.current = restored.anchor;
    snapshotGenerationRef.current = restored.generation;
    detachBaselineRef.current = null;
  } else if (!Object.is(rowGenerationRef.current, rowGeneration)) {
    // This mounted session now renders a replacement log. Renew its reader generation without
    // reviving the old position; a newly reported row can persist in the new sequence space.
    expireFollowTailAnchor(persistenceScope, sessionId);
    snapshotGenerationRef.current = loadSnapshot(currentKey).generation;
    anchorRef.current = null;
    detachBaselineRef.current = null;
  }
  rowGenerationRef.current = rowGeneration;
  const openingPositionKey = `${currentKey}:${String(rowGeneration)}`;
  if (openingAnchor && openingPositionRef.current !== openingPositionKey) {
    openingPositionRef.current = openingPositionKey;
    if (stateRef.current === "following" && anchorRef.current === null) {
      stateRef.current = "paused";
      anchorRef.current = openingAnchor;
      setState("paused");
      storeSnapshot(currentKey, { state: "paused", anchor: openingAnchor }, snapshotGenerationRef.current);
    }
  }
  if (!allowFollowing && stateRef.current === "following") {
    stateRef.current = "paused";
    setState("paused");
    storeSnapshot(currentKey, { state: "paused", anchor: anchorRef.current }, snapshotGenerationRef.current);
  }
  const snapshotGeneration = snapshotGenerationRef.current;

  const persist = useCallback(() => {
    if (activeKeyRef.current !== currentKey || snapshotGenerationRef.current !== snapshotGeneration) return;
    storeSnapshot(currentKey, { state: stateRef.current, anchor: anchorRef.current }, snapshotGeneration);
  }, [currentKey, snapshotGeneration]);

  const transition = useCallback((event: "pause" | "preview" | "resume") => {
    // Eviction revokes persistence, not this mounted reader's controls. Identity still fences
    // callbacks from another session or event log; storeSnapshot rejects an expired generation.
    if (activeKeyRef.current !== currentKey ||
        snapshotGenerationRef.current !== snapshotGeneration) return;
    const next = nextFollowTailState(stateRef.current, event === "resume" && !allowFollowing ? "pause" : event);
    if (next === stateRef.current) return;
    if (next === "following") detachBaselineRef.current = null;
    else if (stateRef.current === "following") {
      // Everything on screen now has been seen; with no rows yet, every later row is new.
      const rowsNow = rowsRef.current;
      detachBaselineRef.current = rowsNow.length > 0 ? newestRowId(rowsNow) : Number.NEGATIVE_INFINITY;
    }
    stateRef.current = next;
    setState(next);
    storeSnapshot(currentKey, { state: next, anchor: anchorRef.current }, snapshotGeneration);
  }, [allowFollowing, currentKey, snapshotGeneration]);

  /**
   * Position accounting for layout-driven scrolls. When viewport geometry changes, the browser's
   * own contribution to scrollTop is fully predictable: it clamps the previous position into the
   * new scrollable range and does nothing else. Record that prediction at whichever observation
   * sees the geometry delta first — the ResizeObserver callback or a scroll event's own sampling —
   * so classification is independent of their delivery order, which differs across engines.
   */
  const observeViewportGeometry = useCallback((metrics: FollowTailMetrics): void => {
    const previous = viewportGeometryRef.current;
    if (previous != null &&
        (previous.scrollHeight !== metrics.scrollHeight || previous.clientHeight !== metrics.clientHeight)) {
      const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
      layoutScrollPredictionRef.current = Math.min(previous.scrollTop, maxScrollTop);
    }
    viewportGeometryRef.current = {
      scrollTop: metrics.scrollTop,
      scrollHeight: metrics.scrollHeight,
      clientHeight: metrics.clientHeight,
    };
    setCanScroll(canFollowTailScroll(metrics));
  }, []);

  /**
   * True when this scroll event sits on the pending layout prediction: the browser's clamp, owned
   * by layout, carrying no reader intent in either direction. Any deviating event is the reader's
   * — wheel, touch, scrollbar, assistive technology, and the reading keys' scrollBy all move
   * scrollTop away from the prediction, with no per-input-source bookkeeping — and consumes the
   * prediction so a stale one can never reclassify later genuine movement.
   */
  const consumeLayoutScrollPrediction = useCallback((metrics: FollowTailMetrics): boolean => {
    const prediction = layoutScrollPredictionRef.current;
    if (prediction == null) return false;
    if (Math.abs(metrics.scrollTop - prediction) <= FOLLOW_TAIL_LAYOUT_SCROLL_EPSILON_PX) return true;
    layoutScrollPredictionRef.current = null;
    return false;
  }, []);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onAnchorCorrection = () => {
      observeViewportGeometry(element);
      layoutScrollPredictionRef.current = element.scrollTop;
    };
    element.addEventListener(VIRTUAL_VIEWPORT_CORRECTION_EVENT, onAnchorCorrection);
    return () => element.removeEventListener(VIRTUAL_VIEWPORT_CORRECTION_EVENT, onAnchorCorrection);
  }, [observeViewportGeometry, scrollRef]);

  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    followDirtyRef.current = false;
    element.scrollTo({ top: element.scrollHeight });
  }, [scrollRef]);

  const cancelScheduledFollow = useCallback(() => {
    followFramesRemainingRef.current = 0;
    followConvergeFramesRef.current = 0;
    followDirtyRef.current = false;
    resizeFollowOwnsScrollRef.current = false;
    if (followFrameRef.current != null) {
      window.cancelAnimationFrame(followFrameRef.current);
      followFrameRef.current = null;
    }
  }, []);

  const cancelScheduledScrollIntent = useCallback(() => {
    if (scrollIntentTimerRef.current == null) return;
    window.clearTimeout(scrollIntentTimerRef.current);
    scrollIntentTimerRef.current = null;
  }, []);

  const cancelProgrammaticScroll = useCallback(() => {
    const ownership = programmaticScrollRef.current;
    if (!ownership) return;
    if (ownership.settleTimer != null) window.clearTimeout(ownership.settleTimer);
    window.clearTimeout(ownership.maxTimer);
    programmaticScrollRef.current = null;
  }, []);

  const finishProgrammaticScroll = useCallback(() => {
    const ownership = programmaticScrollRef.current;
    if (!ownership) return;
    const direction = ownership.direction;
    cancelProgrammaticScroll();
    const element = scrollRef.current;
    if (direction === "next" && resumeAtBottomRef.current && element && stateRef.current !== "following" &&
        isAtFollowTailBottom(element, FOLLOW_TAIL_RESUME_THRESHOLD_PX)) {
      transition("resume");
    }
  }, [cancelProgrammaticScroll, scrollRef, transition]);

  /**
   * Keeps a bounded settle window of animation frames alive after a pin; each later mutation or
   * resize refreshes it, and explicit reader intent cancels it synchronously through pause().
   *
   * Reading `scrollHeight` forces a synchronous layout whenever anything has changed since the
   * last one, and while a reply streams, something always has: the next chunk, a keystroke in the
   * composer. So growth is pinned where it is observed, before paint: in the commit, in the list's
   * row-resize report, or in the resize delivery. Settle frames then pin only for a change that no
   * pin has covered yet. Opening a session or returning to the tail `converge`s instead: for one
   * window of its own, every settle frame re-pins while the rows measure in. Later refreshes do not
   * extend it, so a session opened mid-stream does not keep re-reading layout.
   */
  const scheduleFollow = useCallback(({ ownsResizeScroll = false, converge = false } = {}) => {
    if (stateRef.current !== "following") return;
    followFramesRemainingRef.current = FOLLOW_TAIL_SETTLE_FRAMES;
    if (ownsResizeScroll) resizeFollowOwnsScrollRef.current = true;
    if (converge) followConvergeFramesRef.current = FOLLOW_TAIL_SETTLE_FRAMES;
    if (followFrameRef.current != null) return;
    const advance = () => {
      followFrameRef.current = null;
      if (stateRef.current !== "following") {
        followFramesRemainingRef.current = 0;
        followConvergeFramesRef.current = 0;
        resizeFollowOwnsScrollRef.current = false;
        return;
      }
      if (scrollIntentTimerRef.current != null) {
        if (!resizeFollowOwnsScrollRef.current) return;
        // A measured geometry change explains the bare scroll that started this timer; the
        // scroll it explains left the tail, so it needs a pin.
        cancelScheduledScrollIntent();
        followDirtyRef.current = true;
      }
      if (followConvergeFramesRef.current > 0 || followDirtyRef.current) scrollToBottom();
      if (followConvergeFramesRef.current > 0) followConvergeFramesRef.current -= 1;
      followFramesRemainingRef.current -= 1;
      if (followFramesRemainingRef.current > 0) {
        followFrameRef.current = window.requestAnimationFrame(advance);
      } else {
        followConvergeFramesRef.current = 0;
        resizeFollowOwnsScrollRef.current = false;
      }
    };
    followFrameRef.current = window.requestAnimationFrame(advance);
  }, [cancelScheduledScrollIntent, scrollToBottom]);

  const pause = useCallback(() => {
    cancelProgrammaticScroll();
    cancelScheduledFollow();
    cancelScheduledScrollIntent();
    transition("pause");
  }, [cancelProgrammaticScroll, cancelScheduledFollow, cancelScheduledScrollIntent, transition]);
  const preview = useCallback(() => {
    cancelProgrammaticScroll();
    cancelScheduledFollow();
    cancelScheduledScrollIntent();
    transition("preview");
  }, [cancelProgrammaticScroll, cancelScheduledFollow, cancelScheduledScrollIntent, transition]);
  const beginProgrammaticScroll = useCallback((direction: "next" | "previous") => {
    preview();
    programmaticScrollRef.current = {
      direction,
      settleTimer: null,
      maxTimer: window.setTimeout(finishProgrammaticScroll, FOLLOW_TAIL_PROGRAMMATIC_SCROLL_MAX_MS),
    };
  }, [finishProgrammaticScroll, preview]);
  const follow = useCallback(() => {
    cancelProgrammaticScroll();
    transition("resume");
    dispatchVirtualViewportIntent(scrollRef.current, "down");
    scrollToBottom();
    scheduleFollow({ converge: true });
  }, [cancelProgrammaticScroll, scheduleFollow, scrollRef, scrollToBottom, transition]);

  const onWheel = useCallback((event: Pick<WheelEvent, "deltaY">) => {
    if (event.deltaY < 0) {
      pause();
      return;
    }
    cancelProgrammaticScroll();
  }, [cancelProgrammaticScroll, pause]);
  const onPointerMove = useCallback((event: Pick<PointerEvent, "buttons">) => {
    if ((event.buttons & 1) !== 0) pause();
  }, [pause]);

  const releaseTouch = useCallback((key: string) => {
    const detach = heldTouchesRef.current.get(key);
    if (!detach) return;
    heldTouchesRef.current.delete(key);
    detach();
  }, []);
  /** A held finger lifted. A press that began while following and expressed no reading intent before
   * its last finger lifted was a tap, not reading: following resumes, so tapping a control in the transcript
   * never leaves the reader paused at the latest message (#2526). A pan, including one inside a
   * nested scroller that leaves the reader itself at the tail, keeps the pause it began with. */
  const endTouch = useCallback((key: string) => {
    if (!heldTouchesRef.current.has(key)) return;
    releaseTouch(key);
    if (heldTouchesRef.current.size > 0) return;
    const press = pressRef.current;
    pressRef.current = null;
    const element = scrollRef.current;
    if (press?.startedFollowing && !press.reading && element && stateRef.current === "paused" &&
        programmaticScrollRef.current == null && isAtFollowTailBottom(element, FOLLOW_TAIL_RESUME_THRESHOLD_PX)) {
      transition("resume");
    }
  }, [releaseTouch, scrollRef, transition]);
  /** The first finger of a press records whether the reader was following before the press paused it. */
  const beginPress = useCallback(() => {
    if (heldTouchesRef.current.size > 0 && pressRef.current) return;
    pressRef.current = { startedFollowing: stateRef.current === "following", reading: false };
  }, []);
  /** Holds one finger until `target` hears the end that `ends` recognises as that finger's own. */
  const holdTouch = useCallback((
    key: string,
    target: EventTarget,
    endTypes: readonly string[],
    ends: (event: Event) => boolean,
  ) => {
    releaseTouch(key);
    const onEnd = (event: Event) => {
      if (ends(event)) endTouch(key);
    };
    for (const type of endTypes) target.addEventListener(type, onEnd);
    heldTouchesRef.current.set(key, () => {
      for (const type of endTypes) target.removeEventListener(type, onEnd);
    });
  }, [endTouch, releaseTouch]);
  // A touch's later events all go to the element it started on, even once a re-render has removed
  // that element and they no longer bubble to the reader; and a reader `touchend` cannot say when
  // the reader's own fingers are gone, since `touches` counts fingers anywhere on the page. So each
  // finger is released by its own end, heard where it started.
  const onTouchStart = useCallback((event: FollowTailTouchStart) => {
    beginPress();
    pause();
    const target = event.target;
    if (!target) return;
    for (const touch of Array.from(event.changedTouches)) {
      const identifier = touch.identifier;
      holdTouch(`touch:${identifier}`, target, ["touchend", "touchcancel"], (end) =>
        Array.from((end as TouchEvent).changedTouches ?? []).some((ended) => ended.identifier === identifier));
    }
  }, [beginPress, holdTouch, pause]);
  // A pointer's end can land outside the reader (a relayed drag ends wherever the finger lifts), so
  // it is heard on the window, which every pointer event that is still in the page reaches.
  const onTouchPointerDown = useCallback((event: Pick<PointerEvent, "pointerId">) => {
    beginPress();
    pause();
    const pointerId = event.pointerId;
    holdTouch(`pointer:${pointerId}`, window, ["pointerup", "pointercancel"], (end) =>
      (end as PointerEvent).pointerId === pointerId);
  }, [beginPress, holdTouch, pause]);

  const onTouchHistoryGesture = useCallback(() => {
    if (!pressRef.current) return;
    pressRef.current.reading = true;
    pause();
  }, [pause]);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const previousScrollTop = viewportGeometryRef.current?.scrollTop;
    observeViewportGeometry(element);
    const layoutOwned = consumeLayoutScrollPrediction(element);
    if (!layoutOwned && pressRef.current) pressRef.current.reading = true;
    const ownership = programmaticScrollRef.current;
    if (ownership) {
      const atBottom = isAtFollowTailBottom(element, FOLLOW_TAIL_RESUME_THRESHOLD_PX);
      if ((ownership.direction === "previous" && atBottom) ||
          (ownership.direction === "next" && !atBottom)) {
        if (ownership.settleTimer != null) window.clearTimeout(ownership.settleTimer);
        ownership.settleTimer = null;
        return;
      }
      if (ownership.settleTimer != null) window.clearTimeout(ownership.settleTimer);
      ownership.settleTimer = window.setTimeout(
        finishProgrammaticScroll,
        FOLLOW_TAIL_PROGRAMMATIC_SCROLL_SETTLE_MS,
      );
      return;
    }
    if (stateRef.current !== "following") {
      cancelScheduledScrollIntent();
      // A clamp landing on the exact bottom after the viewport grew (composer shrink) is the
      // browser's, never the reader's. Any deviating landing — wheel, scrollbar, assistive
      // technology, a reading key's scrollBy — resumes exactly as a bare scroll always has,
      // including mid-stream: content growth predicts an UNCHANGED scrollTop, so a genuine
      // downward landing deviates from the prediction even when geometry moved in the same turn.
      if (!layoutOwned && resumeAtBottomRef.current && isAtFollowTailBottom(element, FOLLOW_TAIL_RESUME_THRESHOLD_PX)) {
        transition("resume");
      }
      return;
    }
    // A held finger that carries the reader back up from the tail is reading back, as an upward
    // wheel is (#2549). Pause at once: the bare-scroll fallback below waits for layout to claim the
    // scroll, and streamed growth claims it and pulls the reader back to the tail. A native pan has
    // no later pointer move that could pause, and the 48px tail band would swallow small steps.
    if (heldTouchesRef.current.size > 0 && !layoutOwned && previousScrollTop != null &&
        element.scrollTop < previousScrollTop - FOLLOW_TAIL_LAYOUT_SCROLL_EPSILON_PX &&
        !isAtFollowTailBottom(element, FOLLOW_TAIL_RESUME_THRESHOLD_PX)) {
      pause();
      return;
    }
    if (isAtFollowTailBottom(element)) {
      cancelScheduledScrollIntent();
      transition("resume");
      return;
    }
    // The clamp that this prediction describes already has a follow request from the viewport
    // ResizeObserver; treating it as a bare scroll would start a pause countdown for layout.
    if (layoutOwned) return;
    if (scrollIntentTimerRef.current != null) return;
    // Variable-height virtualizer corrections can span several animation frames. Give their
    // ResizeObserver follow request a brief window to cancel this fallback; without one, a bare
    // reader scroll (for example a platform scrollbar or assistive technology) should pause.
    scrollIntentTimerRef.current = window.setTimeout(() => {
      scrollIntentTimerRef.current = null;
      const current = scrollRef.current;
      if (current && stateRef.current === "following" && !isAtFollowTailBottom(current)) {
        pause();
      }
    }, FOLLOW_TAIL_SCROLL_INTENT_DELAY_MS);
  }, [cancelScheduledScrollIntent, consumeLayoutScrollPrediction, finishProgrammaticScroll, observeViewportGeometry, pause, scrollRef, transition]);

  const onKeyDown = useCallback((event: FollowTailKey) => {
    if (isFollowTailResumeKey(event)) {
      follow();
      return true;
    }
    if (isFollowTailUpwardReadingKey(event)) pause();
    return false;
  }, [follow, pause]);

  useLayoutEffect(() => {
    if (previousSessionIdRef.current === sessionId) return;
    previousSessionIdRef.current = sessionId;
    setState(stateRef.current);
    if (stateRef.current === "following") {
      scrollToBottom();
      scheduleFollow({ converge: true });
    }
  }, [scheduleFollow, scrollToBottom, sessionId]);

  useLayoutEffect(() => {
    if (stateRef.current !== "following") return;
    scrollToBottom();
    scheduleFollow();
  }, [contentRevision, scheduleFollow, scrollToBottom]);

  // Virtualized rows are measured after React commits. The first content-revision scroll can
  // therefore target the OLD scrollHeight; observe the rendered transcript's actual size and
  // follow again once those late measurements land. A streaming chunk that grows an existing row
  // arrives as the list's row-resize report; mutations only keep the settle window open.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observed = new Set<Element>();
    const resizeObserver = new ResizeObserver(() => {
      // In engines where this callback delivers BEFORE the clamped scroll event, the geometry
      // delta — and therefore the layout prediction — must be recorded here, or that scroll would
      // compare against already-settled geometry and read as the reader's own bottom landing.
      const current = scrollRef.current;
      if (current) observeViewportGeometry(current);
      // A measured geometry change explains an otherwise bare scroll event. It owns this one
      // correction; ordinary content-settle frames do not cancel reader intent.
      cancelScheduledScrollIntent();
      // Re-pin in this same pre-paint delivery: this frame's animation callbacks already ran, so
      // deferring the first correction would paint one frame off the tail (the composer bounce).
      if (stateRef.current === "following") scrollToBottom();
      scheduleFollow({ ownsResizeScroll: true });
    });
    // Panel and window resizing changes the reader border box before every virtual row necessarily
    // publishes a new height. Observe the viewport itself so following owns the complete reflow
    // window and a layout-driven scroll event cannot be misclassified as reader intent.
    resizeObserver.observe(element);
    const observeChildren = () => {
      // Loading placeholders and replaced timelines must leave both the observer and its
      // callback's Set when they leave this reader, rather than surviving until session unmount.
      for (const child of observed) {
        if (child.parentElement === element) continue;
        resizeObserver.unobserve(child);
        observed.delete(child);
      }
      for (const child of element.children) {
        if (observed.has(child)) continue;
        observed.add(child);
        resizeObserver.observe(child);
      }
    };
    observeChildren();
    const mutationObserver = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      observeChildren();
      scheduleFollow();
    });
    mutationObserver?.observe(element, { childList: true, subtree: true, characterData: true });
    // A virtual row is positioned out of flow, so a streamed chunk that grows it changes no observed
    // child's size; the list reports the row's new height instead. That report comes after layout,
    // so pin there, before paint, without a layout read of its own. A pending bare scroll may still
    // turn out to be the reader's, so leave that change to the settle frames.
    const onRowResize = () => {
      if (stateRef.current !== "following") return;
      if (scrollIntentTimerRef.current == null) scrollToBottom();
      else followDirtyRef.current = true;
      scheduleFollow();
    };
    element.addEventListener(VIRTUAL_ROW_RESIZE_EVENT, onRowResize);
    // A nested scroller's own scroll never reaches the reader's onScroll, but it is still the reader
    // reading under a held finger: such a press is not a tap.
    const onNestedScroll = (event: Event) => {
      if (event.target !== element && pressRef.current) pressRef.current.reading = true;
    };
    element.addEventListener("scroll", onNestedScroll, true);
    scheduleFollow({ converge: true });
    return () => {
      mutationObserver?.disconnect();
      element.removeEventListener(VIRTUAL_ROW_RESIZE_EVENT, onRowResize);
      element.removeEventListener("scroll", onNestedScroll, true);
      resizeObserver.disconnect();
      observed.clear();
    };
  }, [cancelScheduledScrollIntent, observeViewportGeometry, scrollRef, scheduleFollow, scrollToBottom, sessionId]);

  useLayoutEffect(() => () => {
    persist();
    cancelProgrammaticScroll();
    cancelScheduledFollow();
    cancelScheduledScrollIntent();
    for (const key of [...heldTouchesRef.current.keys()]) releaseTouch(key);
    pressRef.current = null;
  }, [cancelProgrammaticScroll, cancelScheduledFollow, cancelScheduledScrollIntent, persist, releaseTouch]);

  const onVisibleAnchorChange = useCallback((anchor: VirtualScrollAnchor) => {
    if (activeKeyRef.current !== currentKey ||
        snapshotGenerationRef.current !== snapshotGeneration) return;
    anchorRef.current = anchor;
    storeSnapshot(currentKey, { state: stateRef.current, anchor }, snapshotGeneration);
  }, [currentKey, snapshotGeneration]);

  const onAnchorLost = useCallback((anchor: VirtualScrollAnchor) => {
    if (activeKeyRef.current !== currentKey ||
        snapshotGenerationRef.current !== snapshotGeneration) return;
    if (anchorRef.current?.key !== anchor.key) return;
    anchorRef.current = null;
    follow();
  }, [currentKey, follow, snapshotGeneration]);

  const releaseAnchor = useCallback(() => {
    anchorRef.current = null;
    persist();
  }, [persist]);

  const getInitialAnchor = useCallback(() =>
    stateRef.current === "following" ? null : anchorRef.current, []);

  const isFollowingNow = useCallback(() => stateRef.current === "following", []);
  const currentState = stateRef.current;
  // A position restored away from the tail has no detach moment: its first loaded rows are the
  // baseline, so reopening a session never reports its whole history as new.
  if (currentState !== "following" && detachBaselineRef.current == null && rowsRef.current.length > 0) {
    detachBaselineRef.current = newestRowId(rowsRef.current);
  }
  const newRowCount = currentState === "following" || detachBaselineRef.current == null
    ? 0
    : countRowsAfter(rowsRef.current, detachBaselineRef.current);

  return {
    state: currentState,
    isFollowing: currentState === "following",
    isFollowingNow,
    newRowCount,
    canScroll,
    pause,
    preview,
    beginProgrammaticScroll,
    follow,
    getInitialAnchor,
    onVisibleAnchorChange,
    onAnchorLost,
    releaseAnchor,
    onScroll,
    onWheel,
    onPointerMove,
    onTouchStart,
    onTouchPointerDown,
    onTouchHistoryGesture,
    onKeyDown,
  };
}
