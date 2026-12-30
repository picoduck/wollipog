import {
  memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type PointerEvent, type Ref, type RefObject,
} from "react";
import { useApi } from "../api-context.js";
import {
  minimapMarkCount, minimapMarkIndex, plainPreview, promptIndexAtPointer, visiblePromptRange, type PromptEntry,
} from "../prompt-outline.js";
import { useScrollPassThrough } from "./TranscriptTailControl.js";

/** A pointer crossing the rail on its way elsewhere reads nothing. */
export const MINIMAP_REPLY_DELAY_MS = 80;
/** An open preview is read again this often until its reply is final. */
export const MINIMAP_REPLY_REFRESH_MS = 2_000;
const PAGE_STEP = 10;
/** Between marks while the rail has room for all of them. */
const MARK_SPACING_PX = 8;
/** The rail's own block padding (--space-3), so its first and last marks are as easy to point at. */
const RAIL_PADDING_PX = 12;
/** The card keeps this far from the reader's top and bottom. */
const CARD_MARGIN_PX = 8;

export interface TranscriptMinimapHandle {
  /** The rows on screen changed: read `visible` again. Sets attributes only, so scrolling never
   * renders the minimap. */
  syncVisible: () => void;
}

/** What the list and the preview show for a message with no text of its own. */
export function promptLabel(prompt: PromptEntry): string {
  return prompt.text || "Attachment Only";
}

const Marks = memo(function Marks({ count }: { count: number }) {
  return Array.from({ length: count }, (_, index) => (
    <span key={index} className="transcript-minimap-mark"
      style={{ top: `${count > 1 ? (index / (count - 1)) * 100 : 50}%` }} />
  ));
});

/**
 * One mark per message the person typed, in the empty gutter beside the transcript (#8). Pointing at
 * a mark previews that message and the reply to it; clicking goes there. The whole rail is one hit
 * area, so marks need no listeners of their own, and it sits outside the scroller, so nothing in it
 * can move a row. The preview is beside the rail, not in it: a press on its text selects, and never
 * goes anywhere.
 */
export const TranscriptMinimap = memo(function TranscriptMinimap({
  sessionId, eventEpoch, prompts, visible, scrollRef, onJump, ref,
}: {
  sessionId: string;
  eventEpoch: number;
  prompts: readonly PromptEntry[];
  /** Events of the first and last row on screen, kept by the timeline. */
  visible: RefObject<readonly [number, number] | null>;
  /** The transcript scroller, which a wheel over the rail moves. */
  scrollRef: RefObject<HTMLElement | null>;
  onJump: (seq: number) => void;
  ref?: Ref<TranscriptMinimapHandle>;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  /** The preview's text is being selected, or is: it stays as it is until that ends. */
  const selectingRef = useRef(false);
  /** The pointer is over the rail or the preview. */
  const pointerInsideRef = useRef(false);
  const pointerRef = useRef<{ x: number; y: number; pressed: boolean }>({ x: 0, y: 0, pressed: false });
  /** The keyboard moved here, so the reply is read out; crossing the rail with a pointer is not. */
  const [announced, setAnnounced] = useState(false);
  const [marks, setMarks] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const activeIndex = active === null ? null : Math.min(active, prompts.length - 1);
  useScrollPassThrough(railRef, scrollRef);

  // The rail is hidden, and so has no height and no marks, wherever the gutter is too narrow.
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const measure = () => {
      const height = track.clientHeight;
      setMarks(height > 0 ? minimapMarkCount(prompts.length, height) : 0);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    return () => observer.disconnect();
  }, [prompts.length]);

  const syncVisible = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const range = visible.current && visiblePromptRange(prompts, visible.current[0], visible.current[1]);
    const first = range ? minimapMarkIndex(range[0], prompts.length, marks) : -1;
    const last = range ? minimapMarkIndex(range[1], prompts.length, marks) : -1;
    for (let index = 0; index < track.children.length; index += 1) {
      const mark = track.children[index]!;
      const shown = index >= first && index <= last;
      if (mark.hasAttribute("data-in-view") !== shown) mark.toggleAttribute("data-in-view", shown);
    }
  }, [marks, prompts, visible]);
  useImperativeHandle(ref, () => ({ syncVisible }), [syncVisible]);
  useLayoutEffect(syncVisible, [syncVisible]);

  useLayoutEffect(() => {
    const mark = activeIndex === null ? null
      : trackRef.current?.children[minimapMarkIndex(activeIndex, prompts.length, marks)];
    mark?.setAttribute("data-active", "");
    return () => mark?.removeAttribute("data-active");
  }, [activeIndex, marks, prompts.length]);

  const indexAt = (clientY: number): number | null => {
    const rect = trackRef.current?.getBoundingClientRect();
    return rect ? promptIndexAtPointer(prompts.length, rect.top, rect.height, clientY) : null;
  };
  /** Where the keyboard starts: the message the reader is at. */
  const readingIndex = (): number => {
    const range = visible.current && visiblePromptRange(prompts, visible.current[0], visible.current[1]);
    return range ? range[1] : prompts.length - 1;
  };
  const jump = (index: number | null) => {
    const prompt = index === null ? undefined : prompts[index];
    if (prompt) onJump(prompt.seq);
  };
  const close = useCallback(() => setActive(null), []);
  const onPointerMove = (event: PointerEvent) => {
    const last = pointerRef.current;
    const towardPreview = pointerInsideRef.current && event.clientX - last.x > Math.abs(event.clientY - last.y);
    const pressed = event.buttons !== 0 && last.pressed;
    pointerRef.current = { x: event.clientX, y: event.clientY, pressed };
    pointerInsideRef.current = true;
    // A press that began elsewhere is selecting text there, and a preview must not open under it.
    if (selectingRef.current || (event.buttons !== 0 && !pressed)) return;
    // On its way to the preview's text, which another mark's preview must not replace.
    if (activeIndex !== null && towardPreview) return;
    setAnnounced(false);
    setActive(indexAt(event.clientY));
  };
  const onPointerLeave = (event: PointerEvent) => {
    pointerRef.current.pressed = false;
    const to = event.relatedTarget;
    if (to instanceof Node && (railRef.current?.contains(to) || cardRef.current?.contains(to))) return;
    pointerInsideRef.current = false;
    if (!selectingRef.current) close();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const from = activeIndex ?? readingIndex();
    const steps: Record<string, number> = {
      ArrowUp: from - 1, ArrowDown: from + 1, PageUp: from - PAGE_STEP, PageDown: from + PAGE_STEP,
      Home: 0, End: prompts.length - 1,
    };
    const next = steps[event.key];
    if (next !== undefined) {
      setAnnounced(true);
      setActive(Math.max(0, Math.min(prompts.length - 1, next)));
    }
    else if (event.key === "Enter" || event.key === " ") jump(from);
    else if (event.key === "Escape" && activeIndex !== null) setActive(null);
    else return;
    // The transcript's own reading keys use the same names.
    event.preventDefault();
    event.stopPropagation();
  };

  const current = activeIndex ?? prompts.length - 1;
  return (<>
    <div
      ref={railRef}
      className="transcript-minimap"
      style={{ maxHeight: (prompts.length - 1) * MARK_SPACING_PX + 2 * RAIL_PADDING_PX }}
      role="slider"
      aria-label="Your Messages"
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={prompts.length}
      aria-valuenow={current + 1}
      aria-valuetext={`${current + 1} of ${prompts.length}: ${promptLabel(prompts[current]!)}`}
      tabIndex={0}
      onPointerDown={(event) => {
        pointerRef.current.pressed = true;
        // Before the press focuses the rail, which would otherwise start at the message being read.
        const index = indexAt(event.clientY);
        setActive((shown) => shown ?? index);
      }}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      // The message shown, which is not the nearest one after a move toward its preview.
      onClick={(event) => jump(activeIndex ?? indexAt(event.clientY))}
      onFocus={() => {
        setAnnounced(true);
        setActive((index) => index ?? readingIndex());
      }}
      onBlur={() => { if (!selectingRef.current) close(); }}
      onKeyDown={onKeyDown}
    >
      <div ref={trackRef} className="transcript-minimap-track"><Marks count={marks} /></div>
    </div>
    {activeIndex !== null && (
      <PromptPreview key={`${sessionId}:${eventEpoch}:${prompts[activeIndex]!.seq}`}
        sessionId={sessionId} eventEpoch={eventEpoch} prompt={prompts[activeIndex]!}
        announced={announced} statusRef={statusRef}
        place={prompts.length > 1 ? activeIndex / (prompts.length - 1) : 0.5} trackRef={trackRef} railRef={railRef}
        cardRef={cardRef} scrollRef={scrollRef} selectingRef={selectingRef} pointerInsideRef={pointerInsideRef}
        onPointerLeave={onPointerLeave} onClose={close} />
    )}
    {/* The slider's own value names the message. Its reply arrives later, and the preview is hidden
        from screen readers, which would read the message twice, so it is announced here. */}
    <div ref={statusRef} className="sr-only" role="status" />
  </>);
});

/** Final replies already read, for as long as the page is open. Null for a turn without one. */
const replies = new Map<string, string | null>();
const REPLY_CACHE_LIMIT = 500;

/** One message's preview, mounted anew for each. */
function PromptPreview({
  sessionId, eventEpoch, prompt, place, trackRef, railRef, cardRef, scrollRef, announced, statusRef,
  selectingRef, pointerInsideRef, onPointerLeave, onClose,
}: {
  sessionId: string;
  eventEpoch: number;
  prompt: PromptEntry;
  /** 0 at the rail's top mark, 1 at its bottom one. */
  place: number;
  trackRef: RefObject<HTMLElement | null>;
  railRef: RefObject<HTMLElement | null>;
  cardRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLElement | null>;
  announced: boolean;
  statusRef: RefObject<HTMLElement | null>;
  selectingRef: RefObject<boolean>;
  pointerInsideRef: RefObject<boolean>;
  onPointerLeave: (event: PointerEvent) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const key = `${sessionId}:${eventEpoch}:${prompt.seq}`;
  const [read, setRead] = useState<{ key: string; reply: string | null; running: boolean } | { key: string; failed: true } | null>(null);
  const reply = replies.has(key) ? replies.get(key)! : read?.key === key && "reply" in read ? read.reply : undefined;
  const failed = read?.key === key && "failed" in read;
  const running = !replies.has(key) && read?.key === key && "running" in read && read.running;
  useEffect(() => {
    if (replies.has(key)) return;
    const controller = new AbortController();
    const load = () => {
      api.getSessionPromptReply(sessionId, prompt.seq, eventEpoch, controller.signal).then((result) => {
        if (controller.signal.aborted) return;
        const text = result.reply === null ? null : plainPreview(result.reply);
        if (result.final) {
          if (replies.size >= REPLY_CACHE_LIMIT) replies.delete(replies.keys().next().value!);
          replies.set(key, text);
        }
        setRead({ key, reply: text, running: result.running });
        if (!result.final) timer = window.setTimeout(load, MINIMAP_REPLY_REFRESH_MS);
      }).catch(() => {
        if (controller.signal.aborted) return;
        setRead((previous) => previous?.key === key ? previous : { key, failed: true });
        timer = window.setTimeout(load, MINIMAP_REPLY_REFRESH_MS);
      });
    };
    let timer = window.setTimeout(load, MINIMAP_REPLY_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [api, eventEpoch, key, prompt.seq, sessionId]);

  const shown = running ? "Still Running" : failed ? "Couldn't load the reply." : reply === undefined ? "" : reply || "No Reply";
  useEffect(() => {
    const status = statusRef.current;
    if (!status) return;
    status.textContent = announced ? shown : "";
    return () => { status.textContent = ""; };
  }, [announced, key, shown, statusRef]);

  // A refresh must not replace, or move, text while it is being selected.
  const quiet = running || !reply;
  const [selecting, setSelecting] = useState<{ shown: string; quiet: boolean } | null>(null);
  const content = selecting ?? { shown, quiet };
  const contentRef = useRef(content);
  useLayoutEffect(() => { contentRef.current = content; });
  useScrollPassThrough(cardRef, scrollRef);
  useTextSelectionHold({ cardRef, selectingRef, pointerInsideRef, onClose,
    onChange: (held) => setSelecting(held ? contentRef.current : null) });

  // Beside its mark, and always whole inside the reader, which clips and which both are placed in. CSS
  // does the limiting, so it also holds for a preview kept still while the window gets shorter.
  useLayoutEffect(() => {
    const card = cardRef.current, track = trackRef.current, reader = railRef.current?.parentElement;
    if (!card || !track || !reader || selecting) return;
    const trackRect = track.getBoundingClientRect(), readerRect = reader.getBoundingClientRect();
    const height = card.offsetHeight;
    const centered = Math.round(trackRect.top + place * trackRect.height - height / 2 - readerRect.top);
    card.style.top = `max(${CARD_MARGIN_PX}px, min(${centered}px, 100% - ${height + CARD_MARGIN_PX}px))`;
  });

  return (
    <div ref={cardRef} className="transcript-minimap-card" aria-hidden="true"
      onPointerEnter={() => { pointerInsideRef.current = true; }} onPointerLeave={onPointerLeave}>
      <div className="transcript-minimap-prompt">{promptLabel(prompt)}</div>
      <div className="transcript-minimap-reply" data-quiet={content.quiet ? "" : undefined}>
        {content.shown}
      </div>
    </div>
  );
}

/** Keeps the preview open from a press on its text until nothing in it is selected any more, so that
 * a selection can be dragged past its edge and then copied. A press anywhere else, or Escape, ends it. */
function useTextSelectionHold({ cardRef, selectingRef, pointerInsideRef, onChange, onClose }: {
  cardRef: RefObject<HTMLElement | null>;
  selectingRef: RefObject<boolean>;
  pointerInsideRef: RefObject<boolean>;
  onChange: (held: boolean) => void;
  onClose: () => void;
}): void {
  const onChangeRef = useRef(onChange);
  useLayoutEffect(() => { onChangeRef.current = onChange; });
  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const doc = card.ownerDocument;
    let pressed = false;
    // Nothing else can be selected meanwhile, so a drag past the edge takes no transcript text.
    const press = (down: boolean) => {
      pressed = down;
      doc.body.classList.toggle("transcript-minimap-selecting", down);
    };
    // Where it began decides: a selection dragged in from the transcript is the transcript's.
    const selected = () => {
      const selection = doc.getSelection();
      return selection !== null && !selection.isCollapsed && card.contains(selection.anchorNode);
    };
    const hold = (held: boolean) => {
      if (held === selectingRef.current) return;
      selectingRef.current = held;
      onChangeRef.current(held);
    };
    const settle = () => {
      if (pressed || selected() === selectingRef.current) return;
      hold(!selectingRef.current);
      if (!selectingRef.current && !pointerInsideRef.current) onClose();
    };
    const release = () => {
      press(false);
      if (selected()) doc.getSelection()!.removeAllRanges();
      hold(false);
    };
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (card.contains(event.target as Node | null)) {
        // A finger scrolls the transcript, and selects by holding still, which arrives as a selection.
        if (event.button !== 0 || event.pointerType === "touch") return;
        press(true);
        // The transcript under a drag past the edge must not take it for one of its own and stop following.
        card.setPointerCapture(event.pointerId);
        hold(true);
      } else if (selectingRef.current && event.isTrusted) {
        // Not the copy of a finger's press here that useScrollPassThrough hands the transcript.
        release();
        onClose();
      }
    };
    const onPointerEnd = () => {
      if (!pressed) return;
      press(false);
      settle();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !selectingRef.current || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      release();
      onClose();
    };
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("pointerup", onPointerEnd, true);
    doc.addEventListener("pointercancel", onPointerEnd, true);
    doc.addEventListener("selectionchange", settle);
    doc.addEventListener("keydown", onKeyDown, true);
    return () => {
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("pointerup", onPointerEnd, true);
      doc.removeEventListener("pointercancel", onPointerEnd, true);
      doc.removeEventListener("selectionchange", settle);
      doc.removeEventListener("keydown", onKeyDown, true);
      press(false);
      selectingRef.current = false;
    };
  }, [cardRef, selectingRef, pointerInsideRef, onClose]);
}
