import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { Minimize2Icon, PlusIcon } from "./Icons.js";
import {
  clampTransform,
  distanceBetween,
  FIT_TRANSFORM,
  isZoomed,
  MAX_ZOOM,
  midpointOf,
  pinchTransform,
  STEP_ZOOM,
  swipeDirection,
  zoomAt,
  type Point,
  type ZoomTransform,
} from "../artifact-gallery-gestures.js";

export const ZOOMABLE_IMAGE_COPY = {
  zoomIn: "Zoom In",
  fit: "Fit to Screen",
} as const;

/** How long two taps may be apart, and how far, to count as a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 24;
/** A tap moves less than this; anything further is a drag. */
const TAP_SLOP = 10;

/** A gesture that starts here belongs to the control under it: a player's seek bar, a field, a
 * link, a button, or a well that scrolls sideways. */
export function ownsGesture(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest("video, audio, iframe, input, textarea, select, button, a, [contenteditable], .code-well, .menu") !== null;
}

export type Gesture =
  | { kind: "none" }
  | { kind: "swipe"; pointerId: number; start: Point; at: number }
  | { kind: "pan"; pointerId: number; start: Point; origin: ZoomTransform; moved: boolean }
  | { kind: "pinch"; startMidpoint: Point; startDistance: number; origin: ZoomTransform };

export function pointIn(element: HTMLElement, event: { clientX: number; clientY: number }): Point {
  const rect = element.getBoundingClientRect();
  return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
}

export interface ZoomControls {
  zoomBy: (factor: number) => void;
  fit: () => void;
  /** Move the zoomed image by this many pixels, within its bounds; nothing at fit. */
  panBy: (dx: number, dy: number) => void;
}

/**
 * A shown image, fitted to the stage. Every touch on it is the viewer's (`touch-action: none`), so a
 * pinch zooms the image rather than the page: one finger swipes at fit (when the viewer steps
 * between items) and pans once zoomed, two pinch, and a double tap zooms in at the tap or back to fit.
 *
 * Shared by the artifact viewer (#3924) and the expanded Mermaid diagram viewer (#5305). The
 * diagram viewer zooms with a plain wheel, has nothing to swipe to, draws its own zoom toolbar, and
 * may zoom past `MAX_ZOOM` because a wide diagram fitted to a phone is far smaller than its text.
 */
export function ZoomableImage({ src, alt, controlsRef, onSwipe, wheel = "ctrl", maxZoom, zoomControls = true, className }: {
  src: string;
  alt: string;
  controlsRef: { current: ZoomControls | null };
  /** Stepping between items. Absent, a one-finger drag at fit does nothing. */
  onSwipe?: (direction: "previous" | "next") => void;
  /** `ctrl`: only a trackpad pinch (Ctrl+wheel) zooms. `always`: every wheel turn zooms. */
  wheel?: "ctrl" | "always";
  /** The largest scale relative to fit, given the fitted size's ratio to the image's own size. */
  maxZoom?: (fitRatio: number) => number;
  /** Draw the Zoom In / Fit to Screen overlay; false where the viewer has its own toolbar. */
  zoomControls?: boolean;
  className?: string;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [transform, setTransform] = useState<ZoomTransform>(FIT_TRANSFORM);
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture>({ kind: "none" });
  const lastTap = useRef<{ at: number; point: Point } | null>(null);
  // A touch double tap is read from its own taps above. The browser reports it as a `dblclick` as
  // well, which must not toggle the zoom a second time and so undo it.
  const lastPointerType = useRef<string>("mouse");
  const maxZoomRef = useRef(maxZoom);
  maxZoomRef.current = maxZoom;

  /** The image's fitted size: `object-fit: contain` inside the stage-sized element. */
  const measure = useCallback(() => {
    const stage = stageRef.current;
    const image = imageRef.current;
    const box = stage?.getBoundingClientRect();
    const stageSize = { width: box?.width ?? 0, height: box?.height ?? 0 };
    const natural = { width: image?.naturalWidth ?? 0, height: image?.naturalHeight ?? 0 };
    if (!natural.width || !natural.height) return { stage: stageSize, content: stageSize, limit: MAX_ZOOM };
    const fit = Math.min(stageSize.width / natural.width, stageSize.height / natural.height);
    const limit = maxZoomRef.current && fit > 0 ? Math.max(MAX_ZOOM, maxZoomRef.current(fit)) : MAX_ZOOM;
    return { stage: stageSize, content: { width: natural.width * fit, height: natural.height * fit }, limit };
  }, []);
  const apply = useCallback((next: ZoomTransform) => {
    const { stage, content, limit } = measure();
    const clamped = clampTransform(next, stage, content, limit);
    transformRef.current = clamped;
    setTransform(clamped);
  }, [measure]);
  const zoomTo = useCallback((focus: Point, scale: number) => {
    const current = transformRef.current;
    apply(zoomAt(current, focus, Math.min(measure().limit, Math.max(1, scale))));
  }, [apply, measure]);

  useLayoutEffect(() => {
    controlsRef.current = {
      zoomBy: (factor) => zoomTo({ x: 0, y: 0 }, transformRef.current.scale * factor),
      fit: () => apply(FIT_TRANSFORM),
      panBy: (dx, dy) => {
        const current = transformRef.current;
        apply({ ...current, x: current.x + dx, y: current.y + dy });
      },
    };
    return () => { controlsRef.current = null; };
  }, [apply, controlsRef, zoomTo]);

  // A trackpad pinch arrives as Ctrl+wheel. React's wheel listener is passive, so this one is not.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (wheel === "ctrl" && !event.ctrlKey) return;
      event.preventDefault();
      // A plain wheel notch is a coarser step than a pinch's stream of small deltas, and a line- or
      // page-mode wheel reports far smaller numbers than a pixel-mode one.
      const rate = event.ctrlKey
        ? event.deltaY * 0.01
        : (event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * 400 : event.deltaY) * 0.002;
      zoomTo(pointIn(stage, event), transformRef.current.scale * Math.exp(-rate));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [wheel, zoomTo]);

  // A resize (a phone turning) refits the bounds the image may pan within.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => apply(transformRef.current));
    observer.observe(stage);
    return () => observer.disconnect();
  }, [apply]);

  const toggleZoomAt = (point: Point) => {
    const current = transformRef.current;
    if (isZoomed(current)) apply(FIT_TRANSFORM);
    else zoomTo(point, STEP_ZOOM);
  };

  const startGesture = () => {
    const entries = [...pointers.current.entries()];
    const current = transformRef.current;
    if (entries.length >= 2) {
      const [a, b] = [entries[0]![1], entries[1]![1]];
      gesture.current = { kind: "pinch", startMidpoint: midpointOf(a, b), startDistance: distanceBetween(a, b), origin: current };
    } else if (entries.length === 1) {
      const [pointerId, start] = entries[0]!;
      gesture.current = isZoomed(current)
        ? { kind: "pan", pointerId, start, origin: current, moved: false }
        : { kind: "swipe", pointerId, start, at: performance.now() };
    } else {
      gesture.current = { kind: "none" };
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    lastPointerType.current = event.pointerType;
    const stage = stageRef.current;
    if (!stage || ownsGesture(event.target) || (event.pointerType === "mouse" && event.button !== 0)) return;
    // A mouse never swipes: at fit its drag does nothing, and zoomed it pans.
    if (event.pointerType === "mouse" && !isZoomed(transformRef.current)) return;
    event.preventDefault();
    stage.setPointerCapture?.(event.pointerId);
    pointers.current.set(event.pointerId, pointIn(stage, event));
    startGesture();
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage || !pointers.current.has(event.pointerId)) return;
    const point = pointIn(stage, event);
    pointers.current.set(event.pointerId, point);
    const current = gesture.current;
    if (current.kind === "pinch") {
      const [a, b] = [...pointers.current.values()];
      if (!a || !b) return;
      apply(pinchTransform(current.origin, current.startMidpoint, current.startDistance, midpointOf(a, b), distanceBetween(a, b)));
    } else if (current.kind === "pan" && current.pointerId === event.pointerId) {
      const dx = point.x - current.start.x;
      const dy = point.y - current.start.y;
      if (Math.hypot(dx, dy) > TAP_SLOP) current.moved = true;
      apply({ ...current.origin, x: current.origin.x + dx, y: current.origin.y + dy });
    }
  };
  const endPointer = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const stage = stageRef.current;
    const start = pointers.current.get(event.pointerId);
    if (!stage || !start) return;
    const point = pointIn(stage, event);
    pointers.current.delete(event.pointerId);
    const current = gesture.current;
    if (!cancelled && pointers.current.size === 0 && event.pointerType !== "mouse") {
      const tapped = current.kind === "swipe"
        ? Math.hypot(point.x - current.start.x, point.y - current.start.y) <= TAP_SLOP
        : current.kind === "pan" && !current.moved;
      if (tapped) {
        const previousTap = lastTap.current;
        const now = performance.now();
        if (previousTap && now - previousTap.at <= DOUBLE_TAP_MS &&
            Math.hypot(point.x - previousTap.point.x, point.y - previousTap.point.y) <= DOUBLE_TAP_SLOP) {
          lastTap.current = null;
          toggleZoomAt(point);
          gesture.current = { kind: "none" };
          return;
        }
        lastTap.current = { at: now, point };
      } else {
        lastTap.current = null;
      }
      if (current.kind === "swipe" && current.pointerId === event.pointerId) {
        const direction = onSwipe
          ? swipeDirection(point.x - current.start.x, point.y - current.start.y, performance.now() - current.at)
          : null;
        gesture.current = { kind: "none" };
        if (direction) onSwipe?.(direction);
        return;
      }
    }
    // A pinch that lifts one finger carries on as a pan with the other, never as a swipe.
    if (current.kind === "pinch" && pointers.current.size === 1) {
      const [pointerId, remaining] = [...pointers.current.entries()][0]!;
      gesture.current = { kind: "pan", pointerId, start: remaining, origin: transformRef.current, moved: true };
      return;
    }
    if (pointers.current.size === 0) gesture.current = { kind: "none" };
  };

  const zoomed = isZoomed(transform);
  return (
    <div
      ref={stageRef}
      className={["art-gallery-stage art-gallery-zoomable", className].filter(Boolean).join(" ")}
      data-zoomed={zoomed || undefined}
      data-scale={transform.scale.toFixed(3)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => endPointer(event, false)}
      onPointerCancel={(event) => endPointer(event, true)}
      onDoubleClick={(event) => {
        const stage = stageRef.current;
        if (stage && lastPointerType.current !== "touch" && !ownsGesture(event.target)) toggleZoomAt(pointIn(stage, event));
      }}
    >
      <img
        ref={imageRef}
        className="art-gallery-media"
        src={src}
        alt={alt}
        draggable={false}
        onLoad={() => apply(transformRef.current)}
        style={zoomed ? { transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})` } : undefined}
      />
      {zoomControls && (
        <div className="art-gallery-zoom">
          {zoomed ? (
            <button type="button" className="btn sm" aria-keyshortcuts="0" onClick={() => apply(FIT_TRANSFORM)}>
              <Minimize2Icon size={16} />{ZOOMABLE_IMAGE_COPY.fit}
            </button>
          ) : (
            <button type="button" className="icon-btn sm" aria-label={ZOOMABLE_IMAGE_COPY.zoomIn} title={ZOOMABLE_IMAGE_COPY.zoomIn}
              aria-keyshortcuts="+" onClick={() => zoomTo({ x: 0, y: 0 }, STEP_ZOOM)}>
              <PlusIcon size={16} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
