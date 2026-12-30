import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * Pull to refresh (docs/design-system.md §15.4). The app shell is pinned to the screen, so a browser
 * has no scrolling document to hang its own gesture on. The shell listens on the column's scroll
 * container; the page's header draws the row right under itself.
 */

/** How far the row opens before letting go refreshes, and how tall it stays while that runs. */
const THRESHOLD = 56;
const REST_HEIGHT = 48;
const MAX_HEIGHT = 88;
/** The row follows the finger at this fraction, so it feels held back. */
const RESISTANCE = 0.55;
const RING_RADIUS = 17;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
const MIN_BUSY_MS = 500;
/** A connection that answers and then stalls must not leave the row open. */
const MAX_BUSY_MS = 20_000;
const DONE_MS = 900;
const FAILED_MS = 1_600;
/** Matches `.pull-row`'s height transition in styles.css. */
const CLOSE_MS = 180;

export interface PullRow {
  phase: "pulling" | "running" | "done" | "failed" | "closing";
  label: string;
}

interface PullRowSource {
  row: PullRow;
  elementRef: RefObject<HTMLDivElement | null>;
  draw: () => void;
}

const PullRowContext = createContext<PullRowSource | null>(null);
export const PullRowProvider = PullRowContext.Provider;

const REFRESH = {
  pull: "Pull to Refresh", release: "Release to Refresh",
  running: "Refreshing…", done: "Updated just now", failed: "Couldn't refresh",
};
const RECONNECT: typeof REFRESH = {
  pull: "Pull to Reconnect", release: "Release to Reconnect",
  running: "Connecting…", done: "Connected", failed: "Still can't connect",
};

const wait = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

/** Whether a touch that starts on `target` may become a pull: the page is at its top, and the target
 * has no drag of its own and is not in an open session, where pulling down loads earlier messages. */
function canPull(target: Element, main: HTMLElement): boolean {
  if (!main.querySelector("#page-title")?.closest(".page-header, .detail-bar:not(.session-bar)")) return false;
  if (main.querySelector(".session-detail.expanded") ||
      target.closest(".session-detail, input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return false;
  for (let element: Element | null = target; element; element = element === main ? null : element.parentElement) {
    if (element.scrollTop > 0 || getComputedStyle(element).touchAction === "none") return false;
  }
  return true;
}

export function usePullToRefresh({ mainRef, online, enabled, onRefresh }: {
  mainRef: RefObject<HTMLElement | null>;
  online: boolean;
  enabled: boolean;
  /** Refreshes while online, reconnects otherwise; false when that failed. */
  onRefresh: () => Promise<boolean>;
}): { source: PullRowSource | null; announcement: string } {
  const [row, setRow] = useState<PullRow | null>(null);
  const elementRef = useRef<HTMLDivElement>(null);
  const drawn = useRef({ height: 0, ring: 0 });
  const latest = useRef({ online, enabled, onRefresh });
  useLayoutEffect(() => { latest.current = { online, enabled, onRefresh }; });
  // Written straight to the DOM: a finger moves far more often than React should render the shell.
  const draw = useRef(() => {
    const element = elementRef.current;
    if (!element) return;
    element.style.height = `${drawn.current.height}px`;
    element.querySelector<SVGElement>(".pull-row-ring-fill")
      ?.setAttribute("stroke-dashoffset", String(RING_LENGTH * (1 - drawn.current.ring)));
  }).current;

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    let disposed = false;
    let running = false;
    let start: { target: Element; x: number; y: number } | null = null;
    let pulling = false;
    let sideways = false;
    let armed = false;
    let closeTimer: number | null = null;

    /** The row's height, and how much of the ring is filled. */
    const resize = (height: number, ring = Math.min(1, height / THRESHOLD)) => {
      drawn.current = { height, ring };
      draw();
    };
    const words = () => latest.current.online ? REFRESH : RECONNECT;
    const close = () => {
      setRow((current) => current && { ...current, phase: "closing" });
      resize(0);
      closeTimer = window.setTimeout(() => {
        closeTimer = null;
        setRow(null);
      }, CLOSE_MS);
    };
    const pullingRow = (): PullRow => ({
      phase: "pulling",
      label: armed ? words().release : words().pull,
    });
    const run = async () => {
      // What was asked for, whatever the connection does meanwhile.
      const asked = words();
      running = true;
      setRow({ phase: "running", label: asked.running });
      resize(REST_HEIGHT, 0.75);
      const [ok] = await Promise.all([
        Promise.race([latest.current.onRefresh(), wait(MAX_BUSY_MS).then(() => false)]),
        wait(MIN_BUSY_MS),
      ]);
      if (disposed) return;
      setRow(ok ? { phase: "done", label: asked.done } : { phase: "failed", label: asked.failed });
      resize(REST_HEIGHT, 1);
      await wait(ok ? DONE_MS : FAILED_MS);
      if (disposed) return;
      running = false;
      close();
    };
    /** Ends the gesture. A cancelled one never refreshes. */
    const finish = (cancelled: boolean) => {
      if (!start) return;
      start.target.removeEventListener("touchend", onEnd);
      start.target.removeEventListener("touchcancel", onCancel);
      start = null;
      if (!pulling) return;
      pulling = false;
      if (armed && !cancelled && !sideways) void run();
      else close();
    };
    const onEnd = () => finish(false);
    const onCancel = () => finish(true);
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      const target = event.target;
      if (event.touches.length !== 1 || !touch) return finish(true);
      if (running || !latest.current.enabled || !(target instanceof Element) || !canPull(target, main)) return;
      start = { target, x: touch.clientX, y: touch.clientY };
      // On the target itself, so the end still arrives if a live update removes it mid-pull.
      target.addEventListener("touchend", onEnd);
      target.addEventListener("touchcancel", onCancel);
    };
    const onMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!start || !touch) return;
      const dx = Math.abs(touch.clientX - start.x);
      const dy = touch.clientY - start.y;
      if (!pulling) {
        if (dx === 0 && dy === 0) return;
        // The first movement decides: a browser that has begun to scroll no longer lets it be stopped.
        if (dy <= 0 || dx >= dy || !event.cancelable) return finish(true);
        pulling = true;
        armed = false;
        if (closeTimer !== null) window.clearTimeout(closeTimer);
        closeTimer = null;
        drawn.current = { height: 0, ring: 0 };
        setRow(pullingRow());
      }
      if (event.cancelable) event.preventDefault();
      sideways = dx >= dy;
      resize(Math.min(MAX_HEIGHT, Math.max(0, dy * RESISTANCE)));
      const nowArmed = drawn.current.height >= THRESHOLD && !sideways;
      if (nowArmed === armed) return;
      armed = nowArmed;
      setRow(pullingRow());
    };
    main.addEventListener("touchstart", onStart, { passive: true });
    main.addEventListener("touchmove", onMove, { passive: false });
    return () => {
      disposed = true;
      finish(true);
      if (closeTimer !== null) window.clearTimeout(closeTimer);
      main.removeEventListener("touchstart", onStart);
      main.removeEventListener("touchmove", onMove);
    };
  }, [mainRef, draw]);

  const announced = row && (row.phase === "running" || row.phase === "done" || row.phase === "failed");
  return {
    source: row && { row, elementRef, draw },
    announcement: announced ? row.label : "",
  };
}

/** The row itself, rendered right after a page's header. Nothing unless a pull is under way. The
 * shell's live region says what it says, so it is hidden from assistive technology. */
export function PullToRefreshRow() {
  const source = useContext(PullRowContext);
  return source && <Row {...source} />;
}

function Row({ row, elementRef, draw }: PullRowSource) {
  // The pull that opened the row has already moved, so it is drawn at that height from the start.
  useLayoutEffect(draw, [draw]);
  return (
    <div ref={elementRef} className="pull-row" data-phase={row.phase} aria-hidden="true">
      <div className="pull-row-content">
        <span className="pull-row-mark">
          <svg className="pull-row-ring" viewBox="0 0 40 40">
            <circle cx="20" cy="20" r={RING_RADIUS} />
            <circle className="pull-row-ring-fill" cx="20" cy="20" r={RING_RADIUS}
              strokeDasharray={RING_LENGTH} strokeDashoffset={RING_LENGTH} />
          </svg>
          <img className="brand-mark" src="/icons/icon-192.png" alt="" />
        </span>
        {row.label}
      </div>
    </div>
  );
}
