/**
 * Where a Markdown document can be cut into blocks that parse to exactly what the whole document
 * parses to (#2763). A streaming reply is rendered block by block, so a chunk re-parses only the
 * block it lands in instead of the whole reply.
 *
 * Cuts are deliberately conservative: only between two plain top-level blocks, never inside or next
 * to a container. A cut sits before a line that:
 * - follows a blank line, outside a fenced code block;
 * - starts like a paragraph, heading, fence or link (not with whitespace, a list marker or `>`);
 * - comes after a last non-blank line that was not part of a blockquote, a list or indented code.
 *
 * A document is never cut when it contains a line starting with `<` (raw HTML blocks may span blank
 * lines), or `[^` or `]:` anywhere: footnotes and link reference definitions reach across the
 * document, and a definition's label may span lines, escape brackets or sit inside a container. Nor
 * when it contains a carriage return, a Unicode line or paragraph separator, or a byte-order mark:
 * lines here end at `\n` only, and the parser strips a leading mark. A blank line holds only spaces
 * and tabs, as in CommonMark. The equivalence tests render the cut and the whole document and compare
 * the markup.
 *
 * Cuts only ever change which React subtree renders a block. When a later chunk removes a cut (a
 * definition arrives), the blocks after it remount, which resets a code block's Wrap Lines choice.
 */

const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const PLAIN_BLOCK_START = /^(?:[A-Za-z0-9#`~[!("'_]|\*(?![ \t]))/;
const CONTAINER_LINE = /^(?:[ \t]|>)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HTML_LINE = /^ {0,3}</m;
const BLANK_LINE = /^[ \t]*$/;
/** Carriage returns, Unicode line and paragraph separators, and the byte-order mark the parser
 * strips from a document's start: these patterns model none of them. */
const UNUSUAL_TEXT = /[\r\u2028\u2029\uFEFF]/;

/** CommonMark's line endings. */
const LINE_ENDING = /\r\n|\r|\n/;
/** A closing fence line as it appears in the source: container markers and indentation, then the
 * fence. Which of those the line may carry is the parser's business; see `fenceClosedAt`. */
const CONTAINED_FENCE_CLOSE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;

/**
 * Whether the fenced code block the parser found at `start`–`end` of the still-streaming `text`,
 * with the code `value` it parsed, is closed by a fence line that a line ending has already ended
 * (#5305). A closing line still being written is not final ("```" can become "```x", which closes
 * nothing), and a block the parser could only end where the text or its container ends is still
 * open. A Mermaid diagram in a streaming reply renders only once this holds, or once the reply
 * settles, so it is never drawn from half a source.
 *
 * The parser decides which line closed the block: a closed block spans its opening line, its code
 * lines and one closing line, while an open one ends with its last code line. Counting the code's
 * lines therefore tells the two apart in a block quote or list item too, where a line that only
 * looks like a fence (indented four spaces past the container, say) is code.
 */
export function fenceClosedAt(text: string, start: number, end: number, value: string): boolean {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return false;
  // The parser drops a leading byte-order mark before it counts offsets.
  if (text.startsWith("﻿")) {
    start += 1;
    end += 1;
  }
  if (end >= text.length) return false;
  if (text[end] !== "\n" && text[end] !== "\r") return false;
  const lines = text.slice(start, end).split(LINE_ENDING);
  // One empty code line parses to the same empty value as none.
  const codeLines = value.split(LINE_ENDING).length;
  if (lines.length !== codeLines + 2 && !(value === "" && lines.length === 2)) return false;
  const open = /(`{3,}|~{3,})/.exec(lines[0]!);
  const close = CONTAINED_FENCE_CLOSE.exec(lines[lines.length - 1]!);
  return !!open && !!close && close[1]![0] === open[1]![0] && close[1]!.length >= open[1]!.length;
}

/** The offsets at which `text`'s blocks start; always begins with 0. */
export function markdownBlockStarts(text: string): number[] {
  return scanMarkdownBlocks(text).starts;
}

interface BlockCursor {
  starts: number[];
  offset: number;
  fence: { marker: string; length: number; start: number } | null;
  afterBlank: boolean;
  plainBefore: boolean;
  stopped: boolean;
  openCode?: { bodyStart: number; value: string };
}

/** Resume only for a proven append. Save state before the incomplete line: even a single
 * character can turn it into a list marker or invalidate a closing fence. Document-wide
 * hazards can still revoke every previous cut, including across a chunk boundary. */
export function scanMarkdownBlocks(text: string, prior?: BlockCursor): BlockCursor {
  let offset = prior?.offset ?? 0;
  const suffix = text.slice(offset);
  if ((prior?.stopped && prior.starts.length === 1) || suffix.includes("\0") || UNUSUAL_TEXT.test(suffix) ||
      suffix.includes("[^") || suffix.includes("]:") || HTML_LINE.test(suffix)) {
    return { starts: [0], offset: text.length, fence: null, afterBlank: false, plainBefore: false, stopped: true };
  }
  let fence = prior?.fence ?? null;
  let afterBlank = prior?.afterBlank ?? false;
  let plainBefore = prior?.plainBefore ?? false;
  const starts = prior ? prior.starts.slice(0, prior.starts.at(-1) === offset ? -1 : undefined) : [0];
  if (!starts.length) starts.push(0);
  let stopped = prior?.stopped ?? false;
  let cursor: BlockCursor | undefined;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    if (newline === -1) cursor = { starts, offset, fence, afterBlank, plainBefore, stopped };
    if (stopped) {
      if (newline === -1) break;
      offset = newline + 1;
      continue;
    }
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(offset, end);
    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1]![0] === fence.marker && close[1]!.length >= fence.length) fence = null;
    } else if (BLANK_LINE.test(line)) {
      afterBlank = true;
    } else {
      const listItem = LIST_MARKER.test(line);
      if (afterBlank && plainBefore && PLAIN_BLOCK_START.test(line) && !listItem) starts.push(offset);
      afterBlank = false;
      plainBefore = !CONTAINER_LINE.test(line) && !listItem;
      const open = FENCE_OPEN.exec(line);
      // A backtick fence's info string cannot contain a backtick; such a line is inline code.
      if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
        // An indented fence may belong to a list item, where a later unindented fence line opens a
        // new fence instead of closing it. Without tracking containers, stop cutting from here on.
        if (line[0] === " ") stopped = true;
        fence = { start: offset, marker: open[1]![0]!, length: open[1]!.length };
      }
    }
    offset = end + 1;
  }
  const result = cursor ?? { starts, offset, fence, afterBlank, plainBefore, stopped };
  // Inside an isolated unindented fence the body is literal, with one final LF
  // removed by remark. Defer complex info strings and closing lines to the parser.
  if (fence && !stopped && fence.start === starts.at(-1)) {
    const newline = text.indexOf("\n", fence.start);
    if (newline !== -1) {
      const lang = text.slice(fence.start + fence.length, newline);
      if (/^[a-zA-Z0-9_-]*$/.test(lang)) {
        result.openCode = { bodyStart: newline + 1, value: text.slice(newline + 1, text.endsWith("\n") ? -1 : undefined) };
      }
    }
  }
  return result;
}
