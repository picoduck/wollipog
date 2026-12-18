import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { ArtifactView } from "@wollipog/protocol";
import { Modal } from "./Modal.js";
import { useFeedback } from "./FeedbackProvider.js";
import { ChevronLeftIcon, ChevronRightIcon, LinkIcon, PanelRightIcon } from "./Icons.js";
import { ArtifactDownloadMenu, ArtifactMetaFacts, ArtifactPreviewBody, useArtifactPreview } from "./ArtifactPreview.js";
import { writeClipboardText } from "../clipboard.js";
import { absoluteViewUrl } from "../navigation.js";
import { useDashboardPublicOrigin } from "../remote-access-context.js";
import { STEP_ZOOM, swipeDirection } from "../artifact-gallery-gestures.js";
import { ownsGesture, ZoomableImage, ZOOMABLE_IMAGE_COPY, type Gesture, type ZoomControls } from "./ZoomableImage.js";

export const ARTIFACT_GALLERY_COPY = {
  previous: "Previous",
  next: "Next",
  position: (index: number, total: number) => `${index} of ${total}`,
  zoomIn: ZOOMABLE_IMAGE_COPY.zoomIn,
  fit: ZOOMABLE_IMAGE_COPY.fit,
  openInBrowser: "Open in Browser",
  copyLink: "Copy Link",
  done: "Done",
} as const;

/**
 * An artifact's stable link (#3924): its session's Browser → Artifacts tab on it. Null where this
 * dashboard has no address another device can open.
 */
export function useArtifactLink(sessionId?: string): (artifact: ArtifactView) => string | null {
  const origin = useDashboardPublicOrigin();
  return useCallback((artifact: ArtifactView) => {
    const owner = artifact.sessionId ?? sessionId;
    return origin && owner
      ? absoluteViewUrl(origin, { name: "session", id: owner, artifacts: { artifactId: artifact.artifactId } })
      : null;
  }, [origin, sessionId]);
}

/** Copy Link, with its toast; focus stays where the copy was asked for. */
export function useCopyArtifactLink(sessionId?: string): ((artifact: ArtifactView) => void) | null {
  const linkFor = useArtifactLink(sessionId);
  const { showToast } = useFeedback();
  const origin = useDashboardPublicOrigin();
  const copy = useCallback((artifact: ArtifactView) => {
    const link = linkFor(artifact);
    if (!link) return;
    const from = document.activeElement;
    const current = () => document.activeElement === null || document.activeElement === document.body ||
      document.activeElement === from;
    void writeClipboardText(link, current).then((result) => {
      if (result === null) return;
      if (from instanceof HTMLElement && from.isConnected &&
          (document.activeElement === document.body || document.activeElement === null)) from.focus();
      if (result) showToast("Copied the link.", { tone: "success" });
      else showToast("Couldn't copy the link.", { tone: "error" });
    });
  }, [linkFor, showToast]);
  return origin ? copy : null;
}

/** Arrow keys belong to a focused player's seek bar or a text field, not to the viewer. */
function keepsKeys(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.matches("video, audio, textarea, select")) return true;
  return target instanceof HTMLInputElement && !["checkbox", "radio", "button"].includes(target.type);
}

/**
 * The full-screen artifact viewer (#3924; docs/design-system.md §7.1, §7.5): a full dialog, a
 * full-height sheet on phones, the way the Evidence Viewer presents media (#2207) without its review
 * controls. It steps through `artifacts` in their order with Previous, Next, ← → and a horizontal
 * swipe, and says where it is ("2 of 8"). An image fits the stage and zooms with a pinch, a double
 * tap or click, Ctrl+wheel, + and -; zoomed, a drag pans it instead of moving on, and Fit to Screen
 * or 0 returns it. A video plays only when asked; a swipe never starts on its controls. Viewing marks
 * nothing reviewed and approves nothing.
 */
export function ArtifactGallery({ artifacts, initialId, sessionId, onClose, returnFocusRef, onOpenInBrowser }: {
  artifacts: readonly ArtifactView[];
  initialId: string;
  /** The session the artifacts belong to, for Copy Link when an artifact does not name it. */
  sessionId?: string;
  onClose: () => void;
  /** What opened the viewer, where focus returns on close. */
  returnFocusRef: { current: HTMLElement | null };
  /** Open in Browser: absent where the viewer is opened from the Browser itself. */
  onOpenInBrowser?: (artifact: ArtifactView) => void;
}) {
  const [currentId, setCurrentId] = useState(initialId);
  const found = artifacts.findIndex((artifact) => artifact.artifactId === currentId);
  const index = Math.max(found, 0);
  const artifact = artifacts[index]!;
  const previous = artifacts[index - 1];
  const next = artifacts[index + 1];
  const model = useArtifactPreview(artifact);
  const copyLink = useCopyArtifactLink(sessionId);
  const doneRef = useRef<HTMLButtonElement>(null);
  const zoomRef = useRef<ZoomControls | null>(null);

  // After every commit, not only a step: Previous or Next turns disabled at either end, and focus
  // must not fall out of the dialog, where ← → and its Tab trap no longer reach the person.
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (!focused || focused === document.body || (focused instanceof HTMLElement && focused.matches(":disabled"))) {
      doneRef.current?.focus();
    }
  });

  const show = (target: ArtifactView | undefined) => {
    if (target) setCurrentId(target.artifactId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || keepsKeys(event.target)) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (event.shiftKey) return;
      event.preventDefault();
      show(event.key === "ArrowLeft" ? previous : next);
      return;
    }
    const zoom = zoomRef.current;
    if (!zoom) return;
    if (event.key === "+" || event.key === "=") zoom.zoomBy(STEP_ZOOM);
    else if (event.key === "-") zoom.zoomBy(1 / STEP_ZOOM);
    else if (event.key === "0") zoom.fit();
    else return;
    event.preventDefault();
  };
  const onSwipe = (direction: "previous" | "next") => show(direction === "previous" ? previous : next);

  const loaded = model.state.phase === "ready" ? model.state.loaded : null;
  return (
    <Modal
      title={artifact.name}
      description={<span className="art-meta"><ArtifactMetaFacts model={model} /></span>}
      onClose={onClose}
      size="full"
      phoneSheet="full"
      className="art-gallery"
      returnFocusRef={returnFocusRef}
      onKeyDown={onKeyDown}
      headerActions={(
        <>
          {copyLink && (
            <button type="button" className="icon-btn" aria-label={ARTIFACT_GALLERY_COPY.copyLink}
              title={ARTIFACT_GALLERY_COPY.copyLink} onClick={() => copyLink(artifact)}>
              <LinkIcon />
            </button>
          )}
          {onOpenInBrowser && (
            <button type="button" className="icon-btn" aria-label={ARTIFACT_GALLERY_COPY.openInBrowser}
              title={ARTIFACT_GALLERY_COPY.openInBrowser} onClick={() => { onClose(); onOpenInBrowser(artifact); }}>
              <PanelRightIcon />
            </button>
          )}
        </>
      )}
      footer={(
        <>
          <p className="art-gallery-position" aria-live="polite">
            {ARTIFACT_GALLERY_COPY.position(index + 1, artifacts.length)}
          </p>
          {artifacts.length > 1 && (
            <>
              <button type="button" className="btn ev-viewer-step" disabled={!previous} aria-keyshortcuts="ArrowLeft"
                onClick={() => show(previous)}>
                <ChevronLeftIcon size={16} />
                <span className="ev-viewer-step-label">{ARTIFACT_GALLERY_COPY.previous}</span>
              </button>
              <button type="button" className="btn ev-viewer-step" disabled={!next} aria-keyshortcuts="ArrowRight"
                onClick={() => show(next)}>
                <span className="ev-viewer-step-label">{ARTIFACT_GALLERY_COPY.next}</span>
                <ChevronRightIcon size={16} />
              </button>
            </>
          )}
          <ArtifactDownloadMenu key={artifact.artifactId} model={model} inline />
          <button ref={doneRef} type="button" className="btn art-gallery-done" autoFocus onClick={onClose}>{ARTIFACT_GALLERY_COPY.done}</button>
        </>
      )}
    >
      {loaded?.kind === "image" ? (
        <ZoomableImage key={artifact.artifactId} src={loaded.objectUrl} alt={artifact.name} controlsRef={zoomRef} onSwipe={onSwipe} />
      ) : (
        <SwipeStage key={artifact.artifactId} onSwipe={onSwipe}>
          <ArtifactPreviewBody model={model} />
        </SwipeStage>
      )}
    </Modal>
  );
}

/**
 * Anything but a shown image: the preview body in a stage of its own, where a horizontal swipe that
 * starts outside a control moves on. Vertical scrolling stays the browser's (`touch-action: pan-y`),
 * a mouse drag selects text, and a drag that leaves a selection behind is not a swipe.
 */
function SwipeStage({ children, onSwipe }: {
  children: ReactNode;
  onSwipe: (direction: "previous" | "next") => void;
}) {
  const gesture = useRef<Gesture>({ kind: "none" });
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" || !event.isPrimary || ownsGesture(event.target)) {
      gesture.current = { kind: "none" };
      return;
    }
    gesture.current = { kind: "swipe", pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, at: event.timeStamp };
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    gesture.current = { kind: "none" };
    if (current.kind !== "swipe" || current.pointerId !== event.pointerId) return;
    const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (selection && !selection.isCollapsed) return;
    const direction = swipeDirection(event.clientX - current.start.x, event.clientY - current.start.y, event.timeStamp - current.at);
    if (direction) onSwipe(direction);
  };
  return (
    <div className="art-gallery-stage art-gallery-scroll" onPointerDown={onPointerDown} onPointerUp={onPointerUp}
      onPointerCancel={() => { gesture.current = { kind: "none" }; }}>
      {children}
    </div>
  );
}
