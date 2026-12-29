import {
  createContext,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";
import { flushSync } from "react-dom";
import { dispatchVirtualRowResize, dispatchVirtualViewportCorrection, VIRTUAL_VIEWPORT_INTENT_EVENT } from "../viewport-intent.js";

type CancelVirtualMeasurementCommit = () => void;
type VirtualMeasurementCommit = (commit: () => void) => CancelVirtualMeasurementCommit | void;

const commitVirtualMeasurementsSynchronously: VirtualMeasurementCommit = (commit) => flushSync(commit);
const deferVirtualMeasurementsForTest: VirtualMeasurementCommit = (commit) => {
  // Cross multiple paint boundaries so rendered negative controls sample an untrusted frame even
  // when the initiating Playwright action consumes one browser frame for actionability checks.
  let frame: number | null = null;
  let framesRemaining = 3;
  const advance = () => {
    if (framesRemaining <= 0) {
      frame = null;
      commit();
      return;
    }
    framesRemaining -= 1;
    frame = requestAnimationFrame(advance);
  };
  frame = requestAnimationFrame(advance);
  return () => {
    if (frame != null) cancelAnimationFrame(frame);
  };
};

interface VirtualMeasurementCommitController {
  commit: VirtualMeasurementCommit;
  deferMeasurements: boolean;
}

const synchronousMeasurementController: VirtualMeasurementCommitController = {
  commit: commitVirtualMeasurementsSynchronously,
  deferMeasurements: false,
};
const deferredMeasurementController: VirtualMeasurementCommitController = {
  commit: deferVirtualMeasurementsForTest,
  deferMeasurements: true,
};
const VirtualMeasurementCommitContext = createContext<VirtualMeasurementCommitController>(
  synchronousMeasurementController,
);

/** Fault-injection seam for rendered behavior tests. Production must use the synchronous default. */
export function VirtualMeasurementCommitTestProvider({ deferred, children }: {
  deferred: boolean;
  children: ReactNode;
}) {
  return (
    <VirtualMeasurementCommitContext.Provider
      value={deferred ? deferredMeasurementController : synchronousMeasurementController}
    >
      {children}
    </VirtualMeasurementCommitContext.Provider>
  );
}

export interface VirtualRowState {
  index: number;
  /** True only for the actual viewport, not overscan. */
  visible: boolean;
}

export function pinnedRangeExtractor(range: Range, pinned: readonly number[]): number[] {
  const indexes = new Set(defaultRangeExtractor(range));
  for (const index of pinned) {
    if (Number.isSafeInteger(index) && index >= 0 && index < range.count) indexes.add(index);
  }
  return [...indexes].sort((left, right) => left - right);
}

export function scrollAnchorAdjustment(previousOffset: number, currentOffset: number): number {
  return currentOffset - previousOffset;
}

/** Notify viewport owners of the corrected position before the browser delivers its scroll event. */
function applyViewportCorrection(scroll: HTMLElement, adjustment: number): void {
  if (Math.abs(adjustment) >= 0.5) {
    scroll.scrollTop += adjustment;
    dispatchVirtualViewportCorrection(scroll);
  }
}

export function shouldRelinquishAnchorCorrection(state: {
  correctedScrollTop: number | null;
  currentScrollTop: number;
  maxScrollTop: number;
  correctionRequiresIntent: boolean;
  correctionIntentVersion: number | null;
  viewportIntentVersion: number;
}): boolean {
  const intentChanged = state.correctionIntentVersion != null &&
    state.correctionIntentVersion !== state.viewportIntentVersion;
  const correctionRelinquished = !state.correctionRequiresIntent || intentChanged;
  // A width change can briefly shorten the virtual list before its rows are remeasured. The
  // browser then clamps scrollTop to the temporary end; that movement did not come from the reader.
  const clampedByLayout = !intentChanged && state.correctedScrollTop != null &&
    state.correctedScrollTop > state.maxScrollTop + 0.5 &&
    Math.abs(state.currentScrollTop - state.maxScrollTop) <= 0.5;
  return state.correctedScrollTop != null && correctionRelinquished &&
    !clampedByLayout && Math.abs(state.currentScrollTop - state.correctedScrollTop) > 0.5;
}

export function shouldAdjustVirtualScrollForResize({
  itemStart,
  scrollOffset,
  anchorPending,
}: {
  itemStart: number;
  scrollOffset: number;
  anchorPending: boolean;
}): boolean {
  // Session-return, structural, and width anchors own their entire reflow, so compensating those
  // rows here would scroll twice. iOS WebKit also defers this write while a touch is active and
  // applies it after the touch ends, past the anchor's own correction.
  return itemStart < scrollOffset && !anchorPending;
}

interface VirtualMeasurementReseeder {
  measure: () => void;
  getVirtualItems: () => unknown;
  resizeItem: (index: number, size: number) => void;
}

/**
 * Invalidates width-owned measurements, then restores the mounted rows before paint.
 *
 * The ordering is intentional. TanStack retains a stale flat measurement array when `measure()`
 * clears its item-size cache. Rebuilding that array from estimates before `resizeItem()` makes the
 * mounted DOM heights produce real deltas and repopulate the cache.
 */
export function reseedMountedVirtualRows(
  root: Pick<ParentNode, "querySelectorAll"> | null,
  virtualizer: VirtualMeasurementReseeder,
): void {
  const mountedSizes = [...root?.querySelectorAll<HTMLElement>("[data-virtual-row]") ?? []]
    .map((row) => ({
      index: Number(row.dataset.index),
      size: row.offsetHeight,
    }))
    .filter(({ index }) => Number.isSafeInteger(index));
  virtualizer.measure();
  virtualizer.getVirtualItems();
  for (const { index, size } of mountedSizes) {
    virtualizer.resizeItem(index, size);
  }
}

interface MeasuredVirtualListProps<T> {
  items: readonly T[];
  /** Bumps when a cache-owned items array is updated in place at its tail. */
  itemsVersion?: number;
  /** Stable across payload-only edits that preserve all row keys and estimates. */
  measurementKey?: object;
  /** Earliest index whose key or position may have changed for an in-place version bump. */
  itemsDirtyFrom?: number;
  getKey: (item: T) => string;
  renderItem: (item: T, state: VirtualRowState) => ReactNode;
  scrollRef: RefObject<HTMLElement | null>;
  estimateSize: (item: T, index: number) => number;
  overscan: number;
  className?: string;
  rowClassName?: string;
  ariaLabel?: string;
  /** Adds drag-source pinning and window-level cleanup for native HTML drag/drop lists. */
  pinDraggedRow?: boolean;
  /**
   * A row that must stay mounted regardless of the viewport.
   *
   * The focused-row pin keys off DOM focus, which is right for a list whose ROWS take focus. A list
   * driven by `aria-activedescendant` keeps focus on the container, so no row is ever focused and
   * that pin never fires — while the id the container points at must refer to a mounted element.
   */
  pinnedKey?: string | null;
  /**
   * Roles for the virtual root and its positioned wrappers.
   *
   * The defaults suit a standalone list. Inside a `grid` they are wrong twice over: a separately
   * named `role="list"` nests a second structure inside the grid, and `aria-posinset`/`aria-setsize`
   * land on the wrappers rather than on the `role="row"` elements the grid actually exposes. Pass
   * `rowgroup`/`presentation` there and let the rows carry `aria-rowindex` themselves.
   */
  rootRole?: string;
  rowRole?: string;
  /**
   * Space below each row, measured as part of it. A function receives the row and its index, so a
   * list can open a wider gap before a group boundary (the transcript's 32px between turns). It is
   * read on every render, so it may consult the current items without changing identity.
   */
  rowGap?: number | ((item: T, index: number) => number);
  dataKind?: string;
  /** Reads the logical row position once, when this list instance mounts. */
  getInitialAnchor?: () => VirtualScrollAnchor | null;
  /** Whether structural and width changes should preserve the current logical row. */
  preserveAnchor?: boolean;
  /**
   * Names the set the items belong to, such as a search query. A change means the items are a
   * different set, not a reorder of the old one: the held logical row is released and the list
   * returns to the top (#2804). Items that change under the same key keep the reader's row.
   */
  resultSetKey?: string;
  /**
   * The current item set is a partial history page that may still recover the requested key.
   * Missing anchors remain pending until the authoritative history chain completes.
   */
  anchorRecoveryPending?: boolean;
  /** Reports the first visible logical row as the reader moves through the list. */
  onVisibleAnchorChange?: (anchor: VirtualScrollAnchor) => void;
  /** Reports the first and last row on screen when they change. */
  onVisibleRangeChange?: (startIndex: number, endIndex: number) => void;
  /** Reports that a requested logical anchor no longer exists in the item set. */
  onAnchorLost?: (anchor: VirtualScrollAnchor) => void;
  /** Explicit logical-row navigation. `requestId` makes same-row replay intentional. */
  revealRequest?: VirtualRevealRequest | null;
  /** Reports whether explicit navigation reached a mounted row. */
  onRevealHandled?: (requestId: number, outcome: VirtualRevealOutcome) => void;
}

export interface VirtualScrollAnchor {
  key: string;
  /** Row top relative to the scroll viewport, not the document. */
  offset: number;
  /** Last known logical row index, used to survive a provider-driven key rewrite. */
  index?: number;
}

export interface VirtualRevealRequest {
  key: string;
  requestId: number;
  /** `upper-third` centres the row in the viewport's upper third: a place shown in its context, with
   * what follows it below (Show Where Asked, #2205). */
  align?: "start" | "center" | "end" | "auto" | "upper-third";
  /** Focus the row after navigation so keyboard and assistive-technology users land there. */
  focus?: boolean;
}

export type VirtualRevealOutcome = "revealed" | "unresolved" | "cancelled";

export function virtualTargetScrollAdjustment({
  align,
  rowStart,
  rowEnd,
  viewportStart,
  viewportEnd,
}: {
  align: NonNullable<VirtualRevealRequest["align"]>;
  rowStart: number;
  rowEnd: number;
  viewportStart: number;
  viewportEnd: number;
}): number {
  if (align === "start") return rowStart - viewportStart;
  if (align === "end") return rowEnd - viewportEnd;
  if (align === "center") return (rowStart + rowEnd) / 2 - (viewportStart + viewportEnd) / 2;
  if (align === "upper-third") return (rowStart + rowEnd) / 2 - (viewportStart + (viewportEnd - viewportStart) / 6);
  if (rowStart < viewportStart) return rowStart - viewportStart;
  if (rowEnd > viewportEnd) return rowEnd - viewportEnd;
  return 0;
}

export function reanchorAtLogicalIndex(
  anchor: VirtualScrollAnchor,
  keys: readonly string[],
  clamp = false,
): VirtualScrollAnchor | null {
  const index = anchor.index;
  if (index == null || !Number.isSafeInteger(index) || index < 0 || keys.length === 0) return null;
  const nearestIndex = clamp ? Math.min(index, keys.length - 1) : index;
  if (nearestIndex >= keys.length) return null;
  const key = keys[nearestIndex];
  return key == null ? null : { ...anchor, key, index: nearestIndex };
}

/** The first row the reader can see, read from the committed DOM. This is a layout read. */
function readFirstVisibleAnchor(
  root: Pick<ParentNode, "querySelectorAll"> | null,
  scroll: Element | null,
): VirtualScrollAnchor | null {
  if (!root || !scroll) return null;
  const viewport = scroll.getBoundingClientRect();
  const row = [...root.querySelectorAll<HTMLElement>("[data-virtual-row]")]
    .find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
  return row?.dataset.virtualKey
    ? { key: row.dataset.virtualKey, offset: row.getBoundingClientRect().top - viewport.top, index: Number(row.dataset.index) }
    : null;
}

/**
 * Shared variable-height list adapter. It keeps logical ordering/accessibility in React while
 * TanStack Virtual owns measurement, resize correction, and viewport range selection. Focused and
 * dragged rows are included in the range extractor so a scroll cannot destroy browser ownership.
 */
export function MeasuredVirtualList<T>(props: MeasuredVirtualListProps<T>) {
  if (typeof document === "undefined") return <StaticList {...props} />;
  return <VirtualList {...props} />;
}

function StaticList<T>({
  items,
  getKey,
  renderItem,
  className,
  rowClassName,
  ariaLabel,
  dataKind,
  rootRole = "list",
  rowRole = "listitem",
  revealRequest,
  onRevealHandled,
}: MeasuredVirtualListProps<T>) {
  const revealExists = revealRequest != null && items.some((item) => getKey(item) === revealRequest.key);
  useEffect(() => {
    if (!revealRequest) return;
    onRevealHandled?.(revealRequest.requestId, revealExists ? "revealed" : "unresolved");
  }, [onRevealHandled, revealExists, revealRequest]);
  return (
    <div className={className} role={rootRole} aria-label={ariaLabel} data-virtual-kind={dataKind}>
      {items.map((item, index) => (
        <div
          key={getKey(item)}
          className={rowClassName}
          role={rowRole}
          {...(rowRole === "listitem" ? { "aria-posinset": index + 1, "aria-setsize": items.length } : {})}
          data-virtual-key={getKey(item)}
          data-virtual-target={revealRequest?.key === getKey(item) ? "true" : undefined}
          aria-current={revealRequest?.key === getKey(item) ? "location" : undefined}
        >
          {renderItem(item, { index, visible: true })}
        </div>
      ))}
    </div>
  );
}

function VirtualList<T>({
  items,
  getKey,
  renderItem,
  scrollRef,
  estimateSize,
  overscan,
  className,
  rowClassName,
  ariaLabel,
  pinDraggedRow = false,
  pinnedKey = null,
  rowGap = 0,
  dataKind,
  rootRole = "list",
  rowRole = "listitem",
  itemsVersion = 0,
  measurementKey,
  itemsDirtyFrom = 0,
  getInitialAnchor,
  preserveAnchor = true,
  resultSetKey,
  anchorRecoveryPending = false,
  onVisibleAnchorChange,
  onVisibleRangeChange,
  onAnchorLost,
  revealRequest = null,
  onRevealHandled,
}: MeasuredVirtualListProps<T>) {
  const {
    commit: commitVirtualMeasurements,
    deferMeasurements,
  } = useContext(VirtualMeasurementCommitContext);
  const rootRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const scrollMarginRef = useRef(0);
  const viewportWidthRef = useRef(0);
  const [measurementEpoch, setMeasurementEpoch] = useState(0);
  const [initialMeasurementsReady, setInitialMeasurementsReady] = useState(false);
  const initialMeasurementsReadyRef = useRef(initialMeasurementsReady);
  initialMeasurementsReadyRef.current = initialMeasurementsReady;
  const initialTotalHeightRef = useRef<number | null>(null);
  const [, forceAnchorRetry] = useState(0);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [draggedKey, setDraggedKey] = useState<string | null>(null);
  const [revealPinnedKey, setRevealPinnedKey] = useState<string | null>(null);
  const [revealedLocationKey, setRevealedLocationKey] = useState<string | null>(null);
  const previousItemsRef = useRef(items);
  const visibleAnchorRef = useRef<VirtualScrollAnchor | null>(null);
  /**
   * While nothing preserves a logical row (follow-tail owns the viewport), commits and scrolls do not
   * read the visible row, so the last one recorded may be out of date.
   */
  const visibleAnchorStaleRef = useRef(false);
  /** A visible row read in render, for the commit to report once it is current. */
  const unreportedVisibleAnchorRef = useRef<VirtualScrollAnchor | null>(null);
  const mountAnchorRef = useRef<VirtualScrollAnchor | null | undefined>(undefined);
  if (mountAnchorRef.current === undefined) mountAnchorRef.current = getInitialAnchor?.() ?? null;
  const pendingAnchorRef = useRef<VirtualScrollAnchor | null>(mountAnchorRef.current);
  /** The pending anchor the last commit pinned a row for, if any. */
  const committedAnchorPinRef = useRef<string | null>(null);
  const anchorReleaseFrameRef = useRef<number | null>(null);
  const [, renderAnchorRelease] = useReducer((count: number) => count + 1, 0);
  /**
   * Drop the pending anchor outside render, and release the row the last commit pinned for it with
   * one more render on the next frame: after the reader's scroll events have run, and never inside
   * the commit whose correction gave the anchor up.
   */
  const releasePendingAnchor = useCallback(() => {
    pendingAnchorRef.current = null;
    if (committedAnchorPinRef.current == null) return;
    committedAnchorPinRef.current = null;
    if (anchorReleaseFrameRef.current != null) return;
    anchorReleaseFrameRef.current = requestAnimationFrame(() => {
      anchorReleaseFrameRef.current = null;
      renderAnchorRelease();
    });
  }, []);
  useEffect(() => () => {
    if (anchorReleaseFrameRef.current != null) cancelAnimationFrame(anchorReleaseFrameRef.current);
  }, []);
  const lostAnchorRef = useRef<VirtualScrollAnchor | null>(null);
  const lostAnchorIsMountRestoreRef = useRef(false);
  const lostAnchorIntentVersionRef = useRef<number | null>(null);
  const rekeyedAnchorRef = useRef<VirtualScrollAnchor | null>(null);
  // Mount restoration ignores incidental focus/layout movement. Ordinary structural anchors keep
  // the existing delta ownership rule so a concurrent reader/programmatic travel still wins.
  const anchorCorrectionRequiresIntentRef = useRef(mountAnchorRef.current != null);
  const preserveAnchorRef = useRef(preserveAnchor);
  preserveAnchorRef.current = preserveAnchor;
  const anchorRecoveryPendingRef = useRef(anchorRecoveryPending);
  anchorRecoveryPendingRef.current = anchorRecoveryPending;
  const initialAnchorAppliedRef = useRef(mountAnchorRef.current == null);
  const onVisibleAnchorChangeRef = useRef(onVisibleAnchorChange);
  onVisibleAnchorChangeRef.current = onVisibleAnchorChange;
  const onAnchorLostRef = useRef(onAnchorLost);
  onAnchorLostRef.current = onAnchorLost;
  const onRevealHandledRef = useRef(onRevealHandled);
  onRevealHandledRef.current = onRevealHandled;
  const clearAnchorFrameRef = useRef<number | null>(null);
  const widthAnchorFrameRef = useRef<number | null>(null);
  const widthAnchorRef = useRef<VirtualScrollAnchor | null>(null);
  const resizeCommitRef = useRef(false);
  const measuringInCommitRef = useRef(false);
  const anchorCorrectionScrollTopRef = useRef<number | null>(null);
  const anchorCorrectionIntentVersionRef = useRef<number | null>(null);
  const viewportIntentVersionRef = useRef(0);
  const lostAnchorFrameRef = useRef<number | null>(null);
  const revealFrameRef = useRef<number | null>(null);
  const handledRevealRef = useRef<{ key: string; requestId: number } | null>(null);
  const pendingRevealOutcomeRef = useRef<number | null>(null);
  const previousItemsVersionRef = useRef(itemsVersion);
  // The key the committed rows belong to. Advanced only in the commit, by the reset effect below, so
  // a render React discards (a deferred search render interrupted by typing) cannot consume a change.
  const committedResultSetKeyRef = useRef(resultSetKey);
  const resultSetChanged = committedResultSetKeyRef.current !== resultSetKey;
  if (preserveAnchor && visibleAnchorStaleRef.current) {
    // The first render that preserves a row again. The DOM still shows the last commit, so this is
    // where the reader is; once this render commits, a prepend or a remeasure may already have
    // moved the rows. Reading it costs one layout, only at this transition.
    const anchor = readFirstVisibleAnchor(rootRef.current, scrollRef.current);
    visibleAnchorStaleRef.current = false;
    if (anchor) {
      visibleAnchorRef.current = anchor;
      unreportedVisibleAnchorRef.current = anchor;
    }
  }
  if (preserveAnchor && !resultSetChanged &&
      (previousItemsRef.current !== items || previousItemsVersionRef.current !== itemsVersion) &&
      pendingAnchorRef.current == null && lostAnchorRef.current == null) {
    pendingAnchorRef.current = visibleAnchorRef.current;
    anchorCorrectionRequiresIntentRef.current = false;
  }
  if (!preserveAnchor && pendingAnchorRef.current != null) {
    pendingAnchorRef.current = null;
    anchorCorrectionRequiresIntentRef.current = false;
    initialAnchorAppliedRef.current = true;
  }
  const keyIndexRef = useRef<{
    items: readonly T[];
    version: number;
    getKey: (item: T) => string;
    length: number;
    map: Map<string, number>;
    keys: string[];
  } | null>(null);
  let keyIndex = keyIndexRef.current;
  if (!keyIndex || keyIndex.items !== items || keyIndex.getKey !== getKey || items.length < keyIndex.length) {
    const map = new Map<string, number>();
    const keys = items.map((item, index) => {
      const key = getKey(item);
      map.set(key, index);
      return key;
    });
    keyIndex = { items, version: itemsVersion, getKey, length: items.length, map, keys };
    keyIndexRef.current = keyIndex;
  } else if (keyIndex.version !== itemsVersion) {
    const start = Math.max(0, Math.min(itemsDirtyFrom, keyIndex.length, items.length));
    for (let index = start; index < keyIndex.length; index += 1) {
      keyIndex.map.delete(keyIndex.keys[index]!);
    }
    keyIndex.keys.length = start;
    for (let index = start; index < items.length; index += 1) {
      const key = getKey(items[index]!);
      keyIndex.map.set(key, index);
      keyIndex.keys[index] = key;
    }
    keyIndex.version = itemsVersion;
    keyIndex.length = items.length;
  }
  const indexByKey = keyIndex.map;
  const revealKey = revealRequest?.key ?? null;
  const revealRequestId = revealRequest?.requestId ?? null;
  const revealAlign = revealRequest?.align ?? "center";
  const revealFocus = revealRequest?.focus ?? true;
  const locationKey = revealKey ?? revealedLocationKey;
  const missing = pendingAnchorRef.current;
  if (missing) {
    const currentIndex = indexByKey.get(missing.key);
    if (currentIndex != null) {
      if (missing.index !== currentIndex) pendingAnchorRef.current = { ...missing, index: currentIndex };
    } else {
      // A reconnect can mount from an incomplete cache before the history effect starts. Never
      // bind the saved ordinal to a transient row in that render; give the original key at least
      // one frame, then wait for authoritative history before choosing a surviving neighbour.
      if (lostAnchorRef.current == null) {
        lostAnchorRef.current = missing;
        lostAnchorIsMountRestoreRef.current = anchorCorrectionRequiresIntentRef.current;
        lostAnchorIntentVersionRef.current = viewportIntentVersionRef.current;
      }
      pendingAnchorRef.current = null;
      initialAnchorAppliedRef.current = true;
    }
  }
  const pendingAnchorKey = pendingAnchorRef.current?.key ?? null;
  const pinned = useMemo(() => {
    const next: number[] = [];
    const focused = focusedKey == null ? undefined : indexByKey.get(focusedKey);
    const dragged = draggedKey == null ? undefined : indexByKey.get(draggedKey);
    const anchor = pendingAnchorKey == null ? undefined : indexByKey.get(pendingAnchorKey);
    const explicit = pinnedKey == null ? undefined : indexByKey.get(pinnedKey);
    const navigationTarget = revealPinnedKey == null ? undefined : indexByKey.get(revealPinnedKey);
    if (focused != null) next.push(focused);
    if (dragged != null && dragged !== focused) next.push(dragged);
    if (anchor != null && anchor !== focused && anchor !== dragged) next.push(anchor);
    if (explicit != null && !next.includes(explicit)) next.push(explicit);
    if (navigationTarget != null && !next.includes(navigationTarget)) next.push(navigationTarget);
    return next;
  }, [focusedKey, draggedKey, pendingAnchorKey, pinnedKey, revealPinnedKey, indexByKey, itemsVersion]);
  const rangeExtractor = useCallback((range: Range) => pinnedRangeExtractor(range, pinned), [pinned]);

  const gapAt = (index: number) => typeof rowGap === "function" ? rowGap(items[index]!, index) : rowGap;
  // TanStack rebuilds measurements from zero for a new key function. Text-only
  // edits still bump itemsVersion for anchor correction and ResizeObserver sizing.
  const getItemKey = useCallback((index: number) => getKey(items[index]!),
    [items, getKey, measurementKey ?? itemsVersion, rowGap, estimateSize]);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: (index) => estimateSize(items[index]!, index) + gapAt(index),
    overscan,
    rangeExtractor,
    scrollMargin,
    initialRect: { width: 800, height: 600 },
    // Our anchors and follow-tail own restoration. Since virtual-core 3.22.2, omitting this
    // adopts the host's old offset on mount, reviving cleared searches and shifting tail setup.
    initialOffset: 0,
    // Native ResizeObserver delivery is already pre-paint. Keep TanStack's row measurements in
    // that phase; the fault-injection provider enables its animation-frame deferral so the painted-
    // frame regressions retain a library-owned negative control.
    useAnimationFrameWithResizeObserver: deferMeasurements,
  });
  // Upgrade the notification before the React adapter renders. Clearing the marker first also
  // keeps nested commit/layout notifications from requesting flushSync inside React's lifecycle.
  const notifyMeasurements = virtualizer.options.onChange;
  virtualizer.options.onChange = (instance, synchronous) => {
    const resize = resizeCommitRef.current;
    resizeCommitRef.current = false;
    const commitResize = resize && !measuringInCommitRef.current;
    notifyMeasurements?.(instance, synchronous || commitResize);
    // The commit can grow the shallower list root after its observer already delivered this
    // frame. Re-pin a followed tail against the committed size without waiting for that notice.
    if (commitResize) dispatchVirtualRowResize(scrollRef.current);
  };
  const initialMeasurementVirtualizerRef = useRef(virtualizer);
  initialMeasurementVirtualizerRef.current = virtualizer;
  const mountedVirtualRows = virtualizer.getVirtualItems();
  // `pinned` reads the pending anchor in render. Each commit records the anchor whose pin kept a row
  // mounted outside the viewport range, so dropping that anchor outside render (a settle frame, a
  // reveal, a reset) renders once more to release the row. Otherwise a reader who scrolled away
  // leaves it mounted until something else renders (#2734). A pin inside the range changes nothing,
  // so it costs no extra commit. Declared before every layout effect that can drop the anchor.
  useLayoutEffect(() => {
    const index = pendingAnchorKey == null ? undefined : indexByKey.get(pendingAnchorKey);
    const range = virtualizer.range;
    committedAnchorPinRef.current = index != null && range != null &&
      (index < range.startIndex - overscan || index > range.endIndex + overscan) ? pendingAnchorKey : null;
  });
  // Every external scrollRef host carries `measured-virtual-scroll`, disabling native anchoring.
  // Logical-key corrections and TanStack's measured-row adjustments must be the only scroll
  // owners; native anchoring sees transformed rows as ordinary flow and applies a third correction.
  // The logical-key anchor corrects session-return, structural, and width changes while pending.
  // Below-viewport rows must not move paused readers. The public tracked offset includes each
  // adjustment before the next row is measured.
  // Every observer-owned size change needs a synchronous render, including rows inside the
  // viewport for which TanStack does not compensate scrollTop. Otherwise their content can grow
  // before later rows move. A row measured during a commit needs none: React already flushes it.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    // TanStack consults this for every measured size change, so it is where a followed tail learns
    // that a row grew, at a point where reading the scroll geometry is free. It runs before TanStack
    // applies its own compensation, which moves scrollTop by the same delta from the offset it last
    // saw, so a tail pinned here stays pinned.
    dispatchVirtualRowResize(scrollRef.current);
    const scrollOffset = instance.scrollOffset ?? 0;
    // The width-settle anchor can outlive the generic anchor; both own the reflow, so a
    // library resize adjustment in either window would compensate the same rows twice.
    // A removed width row cannot correct its offset. Match the layout effect's mounted-owner
    // condition so its stale settle reference does not suppress the library's fallback.
    const widthAnchor = preserveAnchorRef.current ? widthAnchorRef.current : null;
    const mountedWidthAnchor = widthAnchor != null && [...(rootRef.current?.querySelectorAll<HTMLElement>("[data-virtual-row]") ?? [])]
      .some((row) => row.dataset.virtualKey === widthAnchor.key);
    const anchorPending = pendingAnchorRef.current != null || mountedWidthAnchor;
    resizeCommitRef.current = !measuringInCommitRef.current;
    return shouldAdjustVirtualScrollForResize({
      itemStart: item.start,
      scrollOffset,
      anchorPending,
    });
  };
  // Ref callbacks and layout effects run inside React's commit, which flushes every update they
  // schedule before paint. A flushSync requested there adds nothing: React refuses it with a
  // lifecycle warning. TanStack still requests one when a measurement writes scrollTop, and skips
  // it only for its own ref measurements, so report those notifications as asynchronous.
  const measureInCommit = useCallback((measure: () => void) => {
    const options = virtualizer.options;
    const { onChange } = options;
    const measuringInCommit = measuringInCommitRef.current;
    measuringInCommitRef.current = true;
    options.onChange = (instance, _sync) => onChange?.(instance, false);
    try {
      measure();
    } finally {
      options.onChange = onChange;
      measuringInCommitRef.current = measuringInCommit;
    }
  }, [virtualizer]);
  const measureRow = useCallback((node: HTMLDivElement | null) => {
    measureInCommit(() => virtualizer.measureElement(node));
  }, [measureInCommit, virtualizer]);

  useEffect(() => {
    const root = rootRef.current;
    const scroll = scrollRef.current;
    if (!root || !scroll) return;

    let cancelPendingCommit: CancelVirtualMeasurementCommit | null = null;
    let widthObserver: ResizeObserver | null = null;
    const seedMountedRows = () => {
      const width = Math.round(scroll.getBoundingClientRect().width);
      if (width <= 0) return false;
      // The first real viewport width owns every cached size. Capture it before the passive
      // observer setup, invalidate estimate-backed geometry, and synchronously restore mounted DOM
      // heights. Dependent absolute rows stay hidden until the render using that cache commits.
      viewportWidthRef.current = width;
      measureInCommit(() => reseedMountedVirtualRows(root, initialMeasurementVirtualizerRef.current));
      setInitialMeasurementsReady(true);
      return true;
    };
    const scheduleSeed = (observerDelivery: boolean) => {
      const seed = () => {
        cancelPendingCommit = null;
        seedMountedRows();
      };
      if (deferMeasurements || observerDelivery) {
        cancelPendingCommit?.();
        cancelPendingCommit = commitVirtualMeasurements(seed) ?? null;
      } else {
        seed();
      }
    };

    if (Math.round(scroll.getBoundingClientRect().width) > 0) {
      scheduleSeed(false);
    } else {
      // A virtual surface can mount inside a temporarily collapsed panel. A zero-width layout
      // cannot produce trustworthy wrapped heights, so keep it unpainted until its first real
      // ResizeObserver delivery can seed and reveal it in the same pre-paint commit.
      widthObserver = new ResizeObserver(() => {
        if (Math.round(scroll.getBoundingClientRect().width) <= 0) return;
        widthObserver?.disconnect();
        widthObserver = null;
        scheduleSeed(true);
      });
      widthObserver.observe(scroll);
    }

    return () => {
      cancelPendingCommit?.();
      widthObserver?.disconnect();
    };
  }, [commitVirtualMeasurements, deferMeasurements, measureInCommit, scrollRef]);

  useLayoutEffect(() => {
    if (!initialMeasurementsReady) return;
    if (revealKey == null || revealRequestId == null) {
      pendingRevealOutcomeRef.current = null;
      handledRevealRef.current = null;
      if (revealFrameRef.current != null) cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
      setRevealPinnedKey(null);
      return;
    }
    const handled = handledRevealRef.current;
    if (handled?.key === revealKey && handled.requestId === revealRequestId) return;
    if (revealFrameRef.current != null) cancelAnimationFrame(revealFrameRef.current);
    revealFrameRef.current = null;
    setRevealPinnedKey(null);
    const index = indexByKey.get(revealKey);
    if (index == null) {
      handledRevealRef.current = { key: revealKey, requestId: revealRequestId };
      pendingRevealOutcomeRef.current = null;
      onRevealHandledRef.current?.(revealRequestId, "unresolved");
      return;
    }

    // Explicit navigation owns the viewport. A saved reader anchor must not pull the requested row
    // back out of view on the next streamed measurement.
    if (clearAnchorFrameRef.current != null) cancelAnimationFrame(clearAnchorFrameRef.current);
    if (lostAnchorFrameRef.current != null) cancelAnimationFrame(lostAnchorFrameRef.current);
    clearAnchorFrameRef.current = null;
    lostAnchorFrameRef.current = null;
    releasePendingAnchor();
    anchorCorrectionRequiresIntentRef.current = false;
    if (widthAnchorFrameRef.current != null) cancelAnimationFrame(widthAnchorFrameRef.current);
    widthAnchorFrameRef.current = null;
    widthAnchorRef.current = null;
    lostAnchorRef.current = null;
    lostAnchorIsMountRestoreRef.current = false;
    lostAnchorIntentVersionRef.current = null;
    rekeyedAnchorRef.current = null;
    anchorCorrectionScrollTopRef.current = null;
    anchorCorrectionIntentVersionRef.current = null;

    handledRevealRef.current = { key: revealKey, requestId: revealRequestId };
    pendingRevealOutcomeRef.current = revealRequestId;
    setRevealPinnedKey(revealKey);
    const align = revealAlign;
    // TanStack places the row at the top first; the settle below moves it into the upper third.
    virtualizer.scrollToIndex(index, { align: align === "upper-third" ? "start" : align, behavior: "auto" });

    let framesRemaining = 8;
    let focusApplied = false;
    let resultReported = false;
    const settle = () => {
      revealFrameRef.current = null;
      const root = rootRef.current;
      const currentScroll = scrollRef.current;
      if (!root || !currentScroll) return;
      const row = [...root.querySelectorAll<HTMLElement>("[data-virtual-row]")]
        .find((candidate) => candidate.dataset.virtualKey === revealKey);
      if (row) {
        const rowRect = row.getBoundingClientRect();
        const viewport = currentScroll.getBoundingClientRect();
        const adjustment = virtualTargetScrollAdjustment({
          align,
          rowStart: rowRect.top,
          rowEnd: rowRect.bottom,
          viewportStart: viewport.top,
          viewportEnd: viewport.bottom,
        });
        applyViewportCorrection(currentScroll, adjustment);
        if (!focusApplied && revealFocus) {
          row.focus({ preventScroll: true });
          focusApplied = true;
        }
        if (!resultReported) {
          resultReported = true;
          pendingRevealOutcomeRef.current = null;
          setRevealedLocationKey(revealKey);
          onRevealHandled?.(revealRequestId, "revealed");
        }
      }
      framesRemaining -= 1;
      if (framesRemaining > 0) revealFrameRef.current = requestAnimationFrame(settle);
      else {
        setRevealPinnedKey((current) => current === revealKey ? null : current);
        if (!resultReported) {
          pendingRevealOutcomeRef.current = null;
          onRevealHandled?.(revealRequestId, "unresolved");
        }
      }
    };
    revealFrameRef.current = requestAnimationFrame(settle);
  }, [indexByKey, initialMeasurementsReady, items.length, itemsVersion, onRevealHandled, revealAlign, revealFocus, revealKey, revealRequestId, scrollRef, virtualizer]);

  useEffect(() => {
    if (revealedLocationKey != null && !indexByKey.has(revealedLocationKey)) setRevealedLocationKey(null);
  }, [indexByKey, revealedLocationKey]);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const cancelRevealSettle = () => {
      if (revealFrameRef.current != null) cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
      setRevealPinnedKey(null);
      const pendingRequestId = pendingRevealOutcomeRef.current;
      pendingRevealOutcomeRef.current = null;
      if (pendingRequestId != null) onRevealHandledRef.current?.(pendingRequestId, "cancelled");
    };
    scroll.addEventListener("wheel", cancelRevealSettle, { passive: true });
    scroll.addEventListener("pointerdown", cancelRevealSettle, { passive: true });
    scroll.addEventListener("touchstart", cancelRevealSettle, { passive: true });
    scroll.addEventListener("keydown", cancelRevealSettle);
    return () => {
      scroll.removeEventListener("wheel", cancelRevealSettle);
      scroll.removeEventListener("pointerdown", cancelRevealSettle);
      scroll.removeEventListener("touchstart", cancelRevealSettle);
      scroll.removeEventListener("keydown", cancelRevealSettle);
    };
  }, [scrollRef]);

  useEffect(() => {
    const root = rootRef.current;
    const scroll = scrollRef.current;
    if (!root || !scroll) return;
    const cancelWidthAnchor = () => {
      widthAnchorRef.current = null;
      if (widthAnchorFrameRef.current != null) cancelAnimationFrame(widthAnchorFrameRef.current);
      widthAnchorFrameRef.current = null;
    };
    const correctWidthAnchor = () => {
      const anchor = widthAnchorRef.current;
      const row = anchor
        ? [...root.querySelectorAll<HTMLElement>("[data-virtual-row]")]
          .find((candidate) => candidate.dataset.virtualKey === anchor.key)
        : null;
      if (!anchor || !row) return;
      const adjustment = scrollAnchorAdjustment(
        anchor.offset,
        row.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
      );
      applyViewportCorrection(scroll, adjustment);
      // The generic bounded anchor window treats any scrollTop change after its last correction
      // as reader intent. Record this companion correction so our own width settle does not make
      // that owner relinquish the same logical anchor early.
      if (anchorCorrectionScrollTopRef.current != null) {
        anchorCorrectionScrollTopRef.current = scroll.scrollTop;
        anchorCorrectionIntentVersionRef.current = viewportIntentVersionRef.current;
      }
    };
    const settleWidthAnchor = (correctionFrames: number) => {
      if (widthAnchorFrameRef.current != null) cancelAnimationFrame(widthAnchorFrameRef.current);
      widthAnchorFrameRef.current = requestAnimationFrame(() => {
        widthAnchorFrameRef.current = null;
        if (!widthAnchorRef.current) {
          widthAnchorRef.current = null;
          return;
        }
        correctWidthAnchor();
        if (correctionFrames > 1) settleWidthAnchor(correctionFrames - 1);
        else widthAnchorRef.current = null;
      });
    };
    const update = (synchronous: boolean) => {
      const rootRect = root.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      const captureAnchor = (): VirtualScrollAnchor | null => {
        const row = [...root.querySelectorAll<HTMLElement>("[data-virtual-row]")]
          .find((candidate) => {
            const rect = candidate.getBoundingClientRect();
            return rect.bottom > scrollRect.top && rect.top < scrollRect.bottom;
          });
        return row?.dataset.virtualKey
          ? {
            key: row.dataset.virtualKey,
            offset: row.getBoundingClientRect().top - scrollRect.top,
            index: Number(row.dataset.index),
          }
          : null;
      };
      const next = rootRect.top - scrollRect.top + scroll.scrollTop;
      const marginChanged = Math.abs(scrollMarginRef.current - next) >= 0.5;
      const width = Math.round(scrollRect.width);
      const widthChanged = viewportWidthRef.current !== 0 && viewportWidthRef.current !== width;
      if (initialMeasurementsReadyRef.current && (marginChanged || widthChanged)) {
        if (preserveAnchorRef.current) {
          if (pendingAnchorRef.current == null && lostAnchorRef.current == null) {
            pendingAnchorRef.current = visibleAnchorRef.current ?? captureAnchor();
            anchorCorrectionRequiresIntentRef.current = false;
          }
        }
      }
      if (marginChanged) {
        scrollMarginRef.current = next;
      }
      if (marginChanged || widthChanged) {
        // ResizeObserver delivers before paint. Commit every geometry field in one synchronous
        // render: width changes need a new measurement epoch, while a height-only notice above the
        // list can change only scrollMargin. Deferring either value would expose one painted frame
        // with row transforms from a stale coordinate system.
        const commit = () => {
          if (marginChanged) setScrollMargin(next);
          if (widthChanged) setMeasurementEpoch((epoch) => epoch + 1);
        };
        // This effect's initial setup is passive and therefore already outside the pre-paint
        // observer phase. A plain state update avoids React's lifecycle flushSync warning. Every
        // subsequent ResizeObserver/MutationObserver notification takes the synchronous path.
        if (synchronous) commitVirtualMeasurements(commit);
        else commit();
      }
      if (widthChanged && preserveAnchorRef.current) {
        // Preserve one baseline for the complete drag, even if the generic bounded measurement
        // anchor releases between delivered widths. Restarting this short post-width settle window
        // restores the exact row after the final wrapped-height cascade. Explicit reader input
        // cancels it through the intent listeners below. Follow-tail explicitly disables anchor
        // preservation, so it remains the sole owner of the viewport while following live output.
        widthAnchorRef.current ??= pendingAnchorRef.current ?? visibleAnchorRef.current ?? captureAnchor();
        if (widthAnchorRef.current) {
          // ResizeObserver delivery is already pre-paint. Correct the committed DOM immediately so
          // a slow frame cannot expose the final width with an old logical offset, then retain the
          // bounded rAF window for later virtualizer/row measurement deliveries.
          correctWidthAnchor();
          settleWidthAnchor(8);
        }
      }
      viewportWidthRef.current = width;
    };
    update(false);
    const recordVisibleAnchor = () => {
      if (!initialMeasurementsReadyRef.current || pendingAnchorRef.current != null) return;
      if (!preserveAnchorRef.current) {
        // A followed tail scrolls on every pin; reading the visible row here would force a layout.
        visibleAnchorStaleRef.current = true;
        return;
      }
      const lostIntent = lostAnchorIntentVersionRef.current;
      if (lostAnchorRef.current != null &&
          (lostIntent == null || lostIntent === viewportIntentVersionRef.current)) return;
      const viewport = scroll.getBoundingClientRect();
      const row = [...root.querySelectorAll<HTMLElement>("[data-virtual-row]")]
        .find((candidate) => {
          const rect = candidate.getBoundingClientRect();
          return rect.bottom > viewport.top && rect.top < viewport.bottom;
        });
      if (row?.dataset.virtualKey) {
        const anchor = {
          key: row.dataset.virtualKey,
          offset: row.getBoundingClientRect().top - viewport.top,
          index: Number(row.dataset.index),
        };
        visibleAnchorRef.current = anchor;
        visibleAnchorStaleRef.current = false;
        onVisibleAnchorChangeRef.current?.(anchor);
      }
    };
    recordVisibleAnchor();
    scroll.addEventListener("scroll", recordVisibleAnchor, { passive: true });
    const observer = new ResizeObserver(() => update(true));
    observer.observe(root);
    observer.observe(scroll);
    const observedPredecessors = new Set<Element>();
    const reconcilePredecessors = () => {
      const nextPredecessors = new Set<Element>();
      for (let sibling = root.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        nextPredecessors.add(sibling);
        if (!observedPredecessors.has(sibling)) observer.observe(sibling);
      }
      for (const previous of observedPredecessors) {
        if (!nextPredecessors.has(previous)) observer.unobserve(previous);
      }
      observedPredecessors.clear();
      for (const predecessor of nextPredecessors) observedPredecessors.add(predecessor);
    };
    reconcilePredecessors();
    // A preceding notice can mount, unmount, or reorder without changing the root or viewport
    // border box. Reconcile the exact current sibling chain on child-list mutations, then measure
    // the new root offset in the same pre-paint microtask. Set membership prevents duplicate
    // observations, and removed predecessors are explicitly unobserved.
    const MutationObserverConstructor = root.ownerDocument.defaultView?.MutationObserver;
    const mutationObserver = MutationObserverConstructor ? new MutationObserverConstructor(() => {
      reconcilePredecessors();
      // Mutation delivery runs after the React commit stack in the browser's pre-paint microtask
      // checkpoint. Commit synchronously here so a newly inserted or removed predecessor cannot
      // paint once with a stale scroll margin.
      update(true);
    }) : null;
    if (root.parentElement) mutationObserver?.observe(root.parentElement, { childList: true });
    const markViewportIntent = () => {
      viewportIntentVersionRef.current += 1;
      cancelWidthAnchor();
    };
    const markKeyboardViewportIntent = (event: KeyboardEvent) => {
      if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
      markViewportIntent();
    };
    const markProgrammaticViewportIntent = () => {
      markViewportIntent();
      // Session Reading and Inbox paging claim ownership immediately before calling scrollBy or
      // scrollTo. Sample once after that synchronous call returns: native scroll delivery is not
      // guaranteed before a following session-selection task unmounts this surface.
      queueMicrotask(() => {
        if (scrollRef.current === scroll) recordVisibleAnchor();
      });
    };
    scroll.addEventListener("wheel", markViewportIntent, { passive: true });
    scroll.addEventListener("pointerdown", markViewportIntent, { passive: true });
    scroll.addEventListener("touchstart", markViewportIntent, { passive: true });
    scroll.addEventListener("keydown", markKeyboardViewportIntent);
    scroll.addEventListener(VIRTUAL_VIEWPORT_INTENT_EVENT, markProgrammaticViewportIntent);
    return () => {
      mutationObserver?.disconnect();
      observer.disconnect();
      observedPredecessors.clear();
      cancelWidthAnchor();
      scroll.removeEventListener("scroll", recordVisibleAnchor);
      scroll.removeEventListener("wheel", markViewportIntent);
      scroll.removeEventListener("pointerdown", markViewportIntent);
      scroll.removeEventListener("touchstart", markViewportIntent);
      scroll.removeEventListener("keydown", markKeyboardViewportIntent);
      scroll.removeEventListener(VIRTUAL_VIEWPORT_INTENT_EVENT, markProgrammaticViewportIntent);
    };
  }, [commitVirtualMeasurements, scrollRef]);

  useLayoutEffect(() => {
    if (measurementEpoch <= 0) return;
    // `measure()` invalidates offscreen widths, but it also clears the mounted rows' size cache.
    // Rebuild the estimate-backed measurements before restoring the actual mounted sizes. Calling
    // `measureElement` immediately is insufficient: when the row ResizeObserver ran first, its
    // freshly measured size still lives in `measurementsCache`; TanStack sees a zero delta and does
    // not put that size back into the cache that `measure()` just cleared. The following render then
    // positions every row from estimates and wrapped messages overlap. Re-seeding through
    // `resizeItem` after the synchronous rebuild preserves the measured rows before paint while
    // leaving offscreen rows invalidated for measurement at their new width.
    measureInCommit(() => reseedMountedVirtualRows(rootRef.current, virtualizer));
  }, [measureInCommit, measurementEpoch, virtualizer]);

  useEffect(() => {
    if (!draggedKey) return;
    const clear = () => setDraggedKey(null);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("drop", clear, true);
    return () => {
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("drop", clear, true);
    };
  }, [draggedKey]);

  // Declared before the anchor correction below, so in the commit that shows a different result set
  // that correction finds nothing held and cannot carry the previous set's row into this one.
  useLayoutEffect(() => {
    if (committedResultSetKeyRef.current === resultSetKey) return;
    committedResultSetKeyRef.current = resultSetKey;
    if (clearAnchorFrameRef.current != null) cancelAnimationFrame(clearAnchorFrameRef.current);
    if (widthAnchorFrameRef.current != null) cancelAnimationFrame(widthAnchorFrameRef.current);
    if (lostAnchorFrameRef.current != null) cancelAnimationFrame(lostAnchorFrameRef.current);
    clearAnchorFrameRef.current = null;
    widthAnchorFrameRef.current = null;
    widthAnchorRef.current = null;
    lostAnchorFrameRef.current = null;
    releasePendingAnchor();
    anchorCorrectionRequiresIntentRef.current = false;
    initialAnchorAppliedRef.current = true;
    lostAnchorRef.current = null;
    lostAnchorIsMountRestoreRef.current = false;
    lostAnchorIntentVersionRef.current = null;
    rekeyedAnchorRef.current = null;
    anchorCorrectionScrollTopRef.current = null;
    anchorCorrectionIntentVersionRef.current = null;
    visibleAnchorRef.current = null;
    const scroll = scrollRef.current;
    if (scroll) scroll.scrollTop = 0;
  }, [resultSetKey, scrollRef]);

  useLayoutEffect(() => {
    if (!initialMeasurementsReady) return;
    const root = rootRef.current;
    const scroll = scrollRef.current;
    if (!root || !scroll) return;
    if (!preserveAnchorRef.current) {
      // Nothing preserves a logical row, so this commit has nothing to correct, and reading the
      // visible row would force a synchronous layout in every streamed commit. Follow-tail owns the
      // viewport and pins it from the row-resize report, once layout has run.
      visibleAnchorStaleRef.current = true;
      previousItemsRef.current = items;
      previousItemsVersionRef.current = itemsVersion;
      return;
    }

    const unreported = unreportedVisibleAnchorRef.current;
    unreportedVisibleAnchorRef.current = null;
    // The reader's row as this render first read it, before any correction below can hold it.
    if (unreported) onVisibleAnchorChangeRef.current?.(unreported);

    const viewport = scroll.getBoundingClientRect();
    const findRow = (key: string) => [...root.querySelectorAll<HTMLElement>("[data-virtual-row]")]
      .find((row) => row.dataset.virtualKey === key);
    let pending = pendingAnchorRef.current;
    const currentScrollMargin = root.getBoundingClientRect().top - viewport.top + scroll.scrollTop;
    const currentViewportWidth = Math.round(viewport.width);
    const widthChangedBeforeObserver =
      viewportWidthRef.current !== 0 && viewportWidthRef.current !== currentViewportWidth;
    const geometryChangedBeforeObserver =
      Math.abs(scrollMarginRef.current - currentScrollMargin) >= 0.5 || widthChangedBeforeObserver;
    const widthAnchor = preserveAnchorRef.current ? widthAnchorRef.current : null;
    const widthAnchorRow = widthAnchor ? findRow(widthAnchor.key) : null;
    const mountedWidthAnchor = widthAnchor && widthAnchorRow ? widthAnchor : null;
    // A parent commit can move or resize the list and also re-render this child before the
    // corresponding MutationObserver/ResizeObserver callback runs. Preserve the last pre-commit
    // logical anchor now; otherwise the layout effect below adopts already-shifted geometry and
    // the observer has no trustworthy baseline left to restore before paint.
    if (!pending && geometryChangedBeforeObserver && preserveAnchorRef.current && lostAnchorRef.current == null) {
      // During a resize, keep the dedicated drag-wide owner authoritative instead of seeding a
      // second baseline from geometry that may already reflect an intermediate width. A stale or
      // disabled width owner must not suppress the normal visible-anchor recovery path.
      pending = mountedWidthAnchor ?? visibleAnchorRef.current;
      if (pending) {
        pendingAnchorRef.current = pending;
        anchorCorrectionRequiresIntentRef.current = false;
      }
    }
    const correctionScrollTop = anchorCorrectionScrollTopRef.current;
    const correctionIntentVersion = anchorCorrectionIntentVersionRef.current;
    if (pending && shouldRelinquishAnchorCorrection({
      correctedScrollTop: correctionScrollTop,
      currentScrollTop: scroll.scrollTop,
      maxScrollTop: Math.max(0, scroll.scrollHeight - scroll.clientHeight),
      correctionRequiresIntent: anchorCorrectionRequiresIntentRef.current,
      correctionIntentVersion,
      viewportIntentVersion: viewportIntentVersionRef.current,
    })) {
      // A smooth scroll can cause a virtualizer render before the next settle callback. Apply the
      // same ownership rule before this layout correction so that render cannot hide the movement.
      releasePendingAnchor();
      pending = null;
      anchorCorrectionRequiresIntentRef.current = false;
      rekeyedAnchorRef.current = null;
      anchorCorrectionScrollTopRef.current = null;
      anchorCorrectionIntentVersionRef.current = null;
      if (clearAnchorFrameRef.current != null) cancelAnimationFrame(clearAnchorFrameRef.current);
      clearAnchorFrameRef.current = null;
    }
    // Row measurements can commit another virtualizer render between the ResizeObserver callback
    // and the width owner's next rAF. Correct that freshly committed DOM in this layout effect so
    // no intermediate width can paint with the old row geometry.
    const pendingRow = pending ? findRow(pending.key) : null;
    const correctionAnchor = mountedWidthAnchor ?? (pendingRow ? pending : null);
    const correctionRow = mountedWidthAnchor ? widthAnchorRow : pendingRow;
    if (correctionAnchor && correctionRow) {
      const adjustment = scrollAnchorAdjustment(
        correctionAnchor.offset,
        correctionRow.getBoundingClientRect().top - viewport.top,
      );
      applyViewportCorrection(scroll, adjustment);
      // Width ownership is independent of the generic bounded pending window. Update the
      // generic owner's intent bookkeeping only when it owns this logical correction.
      if (pending && correctionAnchor.key === pending.key) {
        anchorCorrectionScrollTopRef.current = scroll.scrollTop;
        anchorCorrectionIntentVersionRef.current = viewportIntentVersionRef.current;
        initialAnchorAppliedRef.current = true;
      }
    }

    const correctedViewport = scroll.getBoundingClientRect();
    const firstVisible = [...root.querySelectorAll<HTMLElement>("[data-virtual-row]")]
      .find((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > correctedViewport.top && rect.top < correctedViewport.bottom;
      });
    // Until the observer adopts a new width, the rows are laid out for a width this list has not
    // measured, and scrollTop may be clamped to that layout's end (#2541). Keep the last observed
    // reading row as the baseline the width correction restores.
    if (firstVisible?.dataset.virtualKey && !widthChangedBeforeObserver) {
      const anchor = {
        key: firstVisible.dataset.virtualKey,
        offset: firstVisible.getBoundingClientRect().top - correctedViewport.top,
        index: Number(firstVisible.dataset.index),
      };
      visibleAnchorRef.current = anchor;
      visibleAnchorStaleRef.current = false;
      const lostIntent = lostAnchorIntentVersionRef.current;
      const waitingForLostAnchor = lostAnchorRef.current != null &&
        (lostIntent == null || lostIntent === viewportIntentVersionRef.current);
      if (!pending && !waitingForLostAnchor) onVisibleAnchorChangeRef.current?.(anchor);
    }
    const rekeyed = rekeyedAnchorRef.current;
    if (pending && rekeyed?.key === pending.key) {
      rekeyedAnchorRef.current = null;
      visibleAnchorRef.current = pending;
      onVisibleAnchorChangeRef.current?.(pending);
    }
    previousItemsRef.current = items;
    previousItemsVersionRef.current = itemsVersion;

    // ResizeObserver-backed measurements may land in the following frame. Keep the old logical
    // row pinned until those corrections have rendered, then allow the normal viewport range to
    // take ownership again. Do not restart this window on every streaming render: a continuously
    // changing tail must never keep an old anchor alive long enough to fight a user's scroll.
    if (pending && initialAnchorAppliedRef.current && clearAnchorFrameRef.current == null) {
      const clearAfterMeasurements = (frames: number) => {
        clearAnchorFrameRef.current = requestAnimationFrame(() => {
          const current = pendingAnchorRef.current;
          const currentRoot = rootRef.current;
          const currentScroll = scrollRef.current;
          const currentRow = current && currentRoot
            ? [...currentRoot.querySelectorAll<HTMLElement>("[data-virtual-row]")]
              .find((row) => row.dataset.virtualKey === current.key)
            : null;
          if (!current || !currentScroll) {
            anchorCorrectionRequiresIntentRef.current = false;
            clearAnchorFrameRef.current = null;
            anchorCorrectionScrollTopRef.current = null;
            anchorCorrectionIntentVersionRef.current = null;
            return;
          }
          const correctionScrollTop = anchorCorrectionScrollTopRef.current;
          const correctionIntentVersion = anchorCorrectionIntentVersionRef.current;
          if (shouldRelinquishAnchorCorrection({
            correctedScrollTop: correctionScrollTop,
            currentScrollTop: currentScroll.scrollTop,
            maxScrollTop: Math.max(0, currentScroll.scrollHeight - currentScroll.clientHeight),
            correctionRequiresIntent: anchorCorrectionRequiresIntentRef.current,
            correctionIntentVersion,
            viewportIntentVersion: viewportIntentVersionRef.current,
          })) {
            // A reader, assistive technology, or programmatic paging operation moved the viewport
            // after our last correction. Relinquish the old anchor instead of snapping it back.
            releasePendingAnchor();
            anchorCorrectionRequiresIntentRef.current = false;
            clearAnchorFrameRef.current = null;
            anchorCorrectionScrollTopRef.current = null;
            anchorCorrectionIntentVersionRef.current = null;
            rekeyedAnchorRef.current = null;
            const viewport = currentScroll.getBoundingClientRect();
            const adoptedRow = currentRoot
              ? [...currentRoot.querySelectorAll<HTMLElement>("[data-virtual-row]")]
                .find((row) => {
                  const rect = row.getBoundingClientRect();
                  return rect.bottom > viewport.top && rect.top < viewport.bottom;
                })
              : null;
            if (adoptedRow?.dataset.virtualKey) {
              const adopted = {
                key: adoptedRow.dataset.virtualKey,
                offset: adoptedRow.getBoundingClientRect().top - viewport.top,
                index: Number(adoptedRow.dataset.index),
              };
              visibleAnchorRef.current = adopted;
              onVisibleAnchorChangeRef.current?.(adopted);
            }
            return;
          }
          if (currentRow) {
            const adjustment = scrollAnchorAdjustment(
              current.offset,
              currentRow.getBoundingClientRect().top - currentScroll.getBoundingClientRect().top,
            );
            applyViewportCorrection(currentScroll, adjustment);
          }
          anchorCorrectionScrollTopRef.current = currentScroll.scrollTop;
          anchorCorrectionIntentVersionRef.current = viewportIntentVersionRef.current;
          if (frames > 1) clearAfterMeasurements(frames - 1);
          else {
            releasePendingAnchor();
            anchorCorrectionRequiresIntentRef.current = false;
            clearAnchorFrameRef.current = null;
            anchorCorrectionScrollTopRef.current = null;
            anchorCorrectionIntentVersionRef.current = null;
          }
        });
      };
      // A width invalidation can produce several ResizeObserver/virtualizer renders. Keep the
      // logical row pinned through that bounded cascade, then release it before a stream can
      // contend with deliberate user scrolling.
      clearAfterMeasurements(8);
    }
  });

  useLayoutEffect(() => {
    const lost = lostAnchorRef.current;
    if (!lost || lostAnchorFrameRef.current != null) return;
    // A key can disappear for one render while a streaming projection rewrites duplicate tool ids.
    // Confirm on the next frame before treating the logical row as genuinely gone.
    lostAnchorFrameRef.current = requestAnimationFrame(() => {
      lostAnchorFrameRef.current = null;
      const candidate = lostAnchorRef.current;
      if (!candidate) return;
      const mountRestore = lostAnchorIsMountRestoreRef.current;
      const intentAtLoss = lostAnchorIntentVersionRef.current;
      if (mountRestore && intentAtLoss != null && intentAtLoss !== viewportIntentVersionRef.current) {
        lostAnchorRef.current = null;
        lostAnchorIsMountRestoreRef.current = false;
        lostAnchorIntentVersionRef.current = null;
        anchorCorrectionRequiresIntentRef.current = false;
        anchorCorrectionScrollTopRef.current = null;
        anchorCorrectionIntentVersionRef.current = null;
        const adopted = visibleAnchorRef.current;
        if (adopted) onVisibleAnchorChangeRef.current?.(adopted);
        return;
      }
      const currentIndex = keyIndexRef.current?.map.get(candidate.key);
      if (currentIndex != null) {
        lostAnchorRef.current = null;
        lostAnchorIsMountRestoreRef.current = false;
        lostAnchorIntentVersionRef.current = null;
        anchorCorrectionRequiresIntentRef.current = mountRestore;
        anchorCorrectionScrollTopRef.current = null;
        anchorCorrectionIntentVersionRef.current = null;
        pendingAnchorRef.current = { ...candidate, index: currentIndex };
        forceAnchorRetry((epoch) => epoch + 1);
        return;
      }
      if (mountRestore && anchorRecoveryPendingRef.current) return;
      const replacement = reanchorAtLogicalIndex(
        candidate,
        keyIndexRef.current?.keys ?? [],
        mountRestore,
      );
      if (replacement) {
        lostAnchorRef.current = null;
        lostAnchorIsMountRestoreRef.current = false;
        lostAnchorIntentVersionRef.current = null;
        anchorCorrectionRequiresIntentRef.current = mountRestore;
        anchorCorrectionScrollTopRef.current = null;
        anchorCorrectionIntentVersionRef.current = null;
        pendingAnchorRef.current = replacement;
        rekeyedAnchorRef.current = replacement;
        forceAnchorRetry((epoch) => epoch + 1);
        return;
      }
      lostAnchorRef.current = null;
      lostAnchorIsMountRestoreRef.current = false;
      lostAnchorIntentVersionRef.current = null;
      anchorCorrectionRequiresIntentRef.current = false;
      onAnchorLostRef.current?.(candidate);
    });
  });

  useEffect(() => () => {
    if (clearAnchorFrameRef.current != null) cancelAnimationFrame(clearAnchorFrameRef.current);
    if (widthAnchorFrameRef.current != null) cancelAnimationFrame(widthAnchorFrameRef.current);
    if (lostAnchorFrameRef.current != null) cancelAnimationFrame(lostAnchorFrameRef.current);
    if (revealFrameRef.current != null) cancelAnimationFrame(revealFrameRef.current);
    // StrictMode replays this setup with the same refs. Cancel its scheduled work, but keep the
    // logical restore until the replacement setup can measure an already-loaded reader window.
    // A real unmount releases these refs; no callback remains scheduled against its old viewport.
    clearAnchorFrameRef.current = null;
    widthAnchorFrameRef.current = null;
    widthAnchorRef.current = null;
    lostAnchorFrameRef.current = null;
    revealFrameRef.current = null;
    anchorCorrectionScrollTopRef.current = null;
    anchorCorrectionIntentVersionRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (preserveAnchor) return;
    if (clearAnchorFrameRef.current != null) cancelAnimationFrame(clearAnchorFrameRef.current);
    if (widthAnchorFrameRef.current != null) cancelAnimationFrame(widthAnchorFrameRef.current);
    if (lostAnchorFrameRef.current != null) cancelAnimationFrame(lostAnchorFrameRef.current);
    clearAnchorFrameRef.current = null;
    widthAnchorFrameRef.current = null;
    widthAnchorRef.current = null;
    lostAnchorFrameRef.current = null;
    releasePendingAnchor();
    anchorCorrectionRequiresIntentRef.current = false;
    lostAnchorRef.current = null;
    lostAnchorIsMountRestoreRef.current = false;
    lostAnchorIntentVersionRef.current = null;
    rekeyedAnchorRef.current = null;
    anchorCorrectionScrollTopRef.current = null;
    anchorCorrectionIntentVersionRef.current = null;
  }, [preserveAnchor]);

  const keyFromTarget = (target: EventTarget | null): string | null =>
    target instanceof Element
      ? target.closest<HTMLElement>("[data-virtual-key]")?.dataset.virtualKey ?? null
      : null;
  const onFocusCapture = (event: FocusEvent<HTMLDivElement>) => setFocusedKey(keyFromTarget(event.target));
  const onBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    const next = keyFromTarget(event.relatedTarget);
    setFocusedKey(next && rootRef.current?.contains(event.relatedTarget as Node) ? next : null);
  };

  // The root's height and each row's transform are geometry the scroll corrections above write in
  // step with scrollTop. They must never transition, whatever a stylesheet declares: a transition
  // of any length paints each correction's scrollTop a frame before the rows it compensates for,
  // moving the reader's row for that frame. The global reduced-motion guard once gave every element
  // a 1ms transition on every property, which is how that happened (#2426, #2574).
  const totalHeight = virtualizer.getTotalSize();
  initialTotalHeightRef.current ??= totalHeight;
  const renderedTotalHeight = initialMeasurementsReady ? totalHeight : initialTotalHeightRef.current;
  const visibleRange = virtualizer.range;
  const firstVisibleIndex = initialMeasurementsReady && visibleRange ? visibleRange.startIndex : -1;
  const lastVisibleIndex = initialMeasurementsReady && visibleRange ? visibleRange.endIndex : -1;
  useEffect(() => {
    if (firstVisibleIndex >= 0) onVisibleRangeChange?.(firstVisibleIndex, lastVisibleIndex);
  }, [firstVisibleIndex, lastVisibleIndex, items, itemsVersion, onVisibleRangeChange]);
  return (
    <div
      ref={rootRef}
      className={className}
      role={rootRole}
      aria-label={ariaLabel}
      aria-busy={initialMeasurementsReady ? undefined : true}
      data-virtual-kind={dataKind}
      data-virtual-total={items.length}
      data-virtual-measurements={initialMeasurementsReady ? "ready" : "pending"}
      onFocusCapture={onFocusCapture}
      onBlurCapture={onBlurCapture}
      onDragStartCapture={pinDraggedRow ? (event) => setDraggedKey(keyFromTarget(event.target)) : undefined}
      onDragEndCapture={pinDraggedRow ? () => setDraggedKey(null) : undefined}
      style={{
        height: renderedTotalHeight,
        opacity: initialMeasurementsReady ? undefined : 0,
        pointerEvents: initialMeasurementsReady ? undefined : "none",
        position: "relative",
        width: "100%",
        transitionProperty: "none",
      }}
    >
      {mountedVirtualRows.map((virtualRow) => {
        const item = items[virtualRow.index]!;
        const visible = initialMeasurementsReady && visibleRange != null &&
          virtualRow.index >= visibleRange.startIndex && virtualRow.index <= visibleRange.endIndex;
        const style: CSSProperties = {
          position: "absolute",
          top: 0,
          left: 0,
          width: "100%",
          paddingBottom: gapAt(virtualRow.index) || undefined,
          transform: `translateY(${virtualRow.start - scrollMargin}px)`,
          transitionProperty: "none",
        };
        return (
          <div
            key={virtualRow.key}
            ref={measureRow}
            data-index={virtualRow.index}
            data-virtual-row=""
            data-virtual-key={getKey(item)}
            data-virtual-target={locationKey === getKey(item) ? "true" : undefined}
            aria-current={locationKey === getKey(item) ? "location" : undefined}
            tabIndex={locationKey === getKey(item) ? -1 : undefined}
            className={rowClassName}
            role={rowRole}
            {...(rowRole === "listitem" ? { "aria-posinset": virtualRow.index + 1, "aria-setsize": items.length } : {})}
            style={style}
          >
            {renderItem(item, {
              index: virtualRow.index,
              visible,
            })}
          </div>
        );
      })}
    </div>
  );
}
