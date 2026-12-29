import {
  memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type Ref, type RefObject,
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
 * can move a row.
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
  const statusRef = useRef<HTMLDivElement>(null);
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
      onPointerMove={(event) => { setAnnounced(false); setActive(indexAt(event.clientY)); }}
      onPointerLeave={() => setActive(null)}
      onClick={(event) => jump(indexAt(event.clientY))}
      onFocus={() => {
        setAnnounced(true);
        setActive((index) => index ?? readingIndex());
      }}
      onBlur={() => setActive(null)}
      onKeyDown={onKeyDown}
    >
      <div ref={trackRef} className="transcript-minimap-track"><Marks count={marks} /></div>
      {activeIndex !== null && (
        <PromptPreview sessionId={sessionId} eventEpoch={eventEpoch} prompt={prompts[activeIndex]!}
          announced={announced} statusRef={statusRef}
          place={prompts.length > 1 ? activeIndex / (prompts.length - 1) : 0.5} trackRef={trackRef} railRef={railRef} />
      )}
    </div>
    {/* The slider's own value names the message. Its reply arrives later, and nothing inside a slider
        is read out, so it is announced here. */}
    <div ref={statusRef} className="sr-only" role="status" />
  </>);
});

/** Final replies already read, for as long as the page is open. Null for a turn without one. */
const replies = new Map<string, string | null>();
const REPLY_CACHE_LIMIT = 500;

function PromptPreview({ sessionId, eventEpoch, prompt, place, trackRef, railRef, announced, statusRef }: {
  sessionId: string;
  eventEpoch: number;
  prompt: PromptEntry;
  /** 0 at the rail's top mark, 1 at its bottom one. */
  place: number;
  trackRef: RefObject<HTMLElement | null>;
  railRef: RefObject<HTMLElement | null>;
  announced: boolean;
  statusRef: RefObject<HTMLElement | null>;
}) {
  const api = useApi();
  const cardRef = useRef<HTMLDivElement>(null);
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

  // Beside its mark, and always whole inside the reader, which clips and which the rail is placed in.
  useLayoutEffect(() => {
    const card = cardRef.current, track = trackRef.current, reader = railRef.current?.parentElement;
    if (!card || !track || !reader) return;
    const trackRect = track.getBoundingClientRect(), readerRect = reader.getBoundingClientRect();
    const height = card.offsetHeight;
    const centered = trackRect.top + place * trackRect.height - height / 2;
    const lowest = Math.max(readerRect.top + CARD_MARGIN_PX, readerRect.bottom - CARD_MARGIN_PX - height);
    const top = Math.min(lowest, Math.max(readerRect.top + CARD_MARGIN_PX, centered));
    card.style.transform = `translateY(${Math.round(top - trackRect.top)}px)`;
  });

  return (
    <div ref={cardRef} className="transcript-minimap-card" aria-hidden="true">
      <div className="transcript-minimap-prompt">{promptLabel(prompt)}</div>
      <div className="transcript-minimap-reply" data-quiet={running || !reply ? "" : undefined}>
        {shown}
      </div>
    </div>
  );
}
