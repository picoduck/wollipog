import type { SessionEvent, SessionPromptOutlineEntry } from "@wollipog/protocol";
import { legacyOwnerConfirmationOrigin } from "./wollipog-prompt-origin.js";

export type PromptEntry = SessionPromptOutlineEntry;

/** Marks are 2px tall; closer than this they blur into one bar. */
const MINIMAP_MIN_MARK_SPACING_PX = 5;
const PROMPT_TEXT_LENGTH = 160;

/** Marks that fit a rail of `railHeight`; past that, neighbouring prompts share one. */
export function minimapMarkCount(count: number, railHeight: number): number {
  if (railHeight <= 0) return count;
  return Math.min(count, Math.max(2, Math.floor(railHeight / MINIMAP_MIN_MARK_SPACING_PX) + 1));
}

/** The mark nearest a prompt's own place on the rail. */
export function minimapMarkIndex(index: number, count: number, marks: number): number {
  return marks >= count ? index : Math.round((index / (count - 1)) * (marks - 1));
}

/** The prompt under the pointer. Merged marks still resolve single prompts. */
export function promptIndexAtPointer(count: number, top: number, height: number, y: number): number | null {
  if (count <= 0) return null;
  if (count === 1 || height <= 0) return 0;
  return Math.round(Math.max(0, Math.min(1, (y - top) / height)) * (count - 1));
}

/** Index of the last prompt at or before `seq`, or -1. */
function lastPromptAt(prompts: readonly PromptEntry[], seq: number): number {
  let low = 0;
  let high = prompts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (prompts[middle]!.seq <= seq) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** First and last prompt whose turn is on screen. A turn runs from its prompt up to the next one, so
 * a long reply keeps its mark lit. */
export function visiblePromptRange(prompts: readonly PromptEntry[], firstSeq: number, lastSeq: number): [number, number] | null {
  const last = lastPromptAt(prompts, lastSeq);
  return last < 0 ? null : [Math.max(0, lastPromptAt(prompts, firstSeq)), last];
}

/** Add the typed prompts among `events` after `afterSeq`; the same array when there are none. Reads
 * back from the newest event, so a streamed event costs one step. */
export function appendTypedPrompts(prompts: readonly PromptEntry[], events: readonly SessionEvent[], afterSeq: number): readonly PromptEntry[] {
  const added: PromptEntry[] = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const { seq, payload } = events[index]!;
    if (seq <= afterSeq) break;
    if (payload.kind !== "user_message" || payload.campaignContinuation || payload.promptOrigin ||
        (payload.promptOrigin === undefined && legacyOwnerConfirmationOrigin(payload.text))) continue;
    const text = payload.text.slice(0, 4 * PROMPT_TEXT_LENGTH).replace(/\s+/g, " ").trim();
    added.push({ seq, text: text.length > PROMPT_TEXT_LENGTH ? `${text.slice(0, PROMPT_TEXT_LENGTH - 1)}…` : text });
  }
  return added.length ? [...prompts, ...added.reverse()] : prompts;
}

/** A short Markdown excerpt as one line of text. It is only ever a preview, so it strips the common
 * marks instead of parsing: the excerpt may end in the middle of any construct. */
export function plainPreview(markdown: string): string {
  return markdown
    .replace(/^\s*(?:```|~~~).*$/gm, "")
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*(?::?-{3,}:?)?\s*$/gm, "")
    .replace(/^(?:\s*>)+\s?(?:\[![A-Z]+\]\s*$)?/gm, "")
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
    .replace(/^\s*\|(.*)\|\s*$/gm, (_row, cells: string) => cells.replace(/\|/g, " "))
    .replace(/!?\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, "$1")
    .replace(/(`+)(.+?)\1/g, "$2")
    .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=\S)\*(?![\w*])/g, "$1")
    .replace(/(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
