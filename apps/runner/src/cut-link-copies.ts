import { REDACTED_QUERY, signedQuerySpans, type StreamLink } from "@wollipog/protocol";

/** Pieces remembered per session, and how much of each: far more than a session reads. */
const REMEMBERED = 1024;
const PIECE_LENGTH = 512;
/** A piece shorter than this is told apart by the text around it, or as a whole word. */
const DISTINCT_LENGTH = 16;
const WORD_LENGTH = 4;
const CONTEXT_LENGTH = 24;

/** Where output given to the agent holds a link's query that can't be recognized there, because of the
 * output's limit or of what the other stream printed: from `start` to `end`. */
export interface LinkCut {
  start: number;
  end: number;
  /** More of the link may follow at `end`. */
  open: boolean;
  /** Where the link starts, when it stands there as far as it was printed. Otherwise its start is elsewhere. */
  from?: number;
  of: StreamLink;
}

/** A text that tells a piece apart, and where the piece is in it. */
interface Copy {
  text: string;
  start: number;
  end: number;
  open: boolean;
  /** Counts only as a whole word, or as a link that ends here. */
  only?: "word" | "link";
}

/**
 * A signed link is recognized by its whole query. Terminal output an agent read can be cut inside one, and
 * the agent can put a copy of that output in a tool call's text, where nothing shows what the piece belongs
 * to (#1329). This remembers the pieces that were handed out, and leaves them out of recorded text ("…").
 */
export class CutLinkCopies {
  /** Each with every link it was read from: it stays while one of them may be signed. */
  private readonly copies = new Map<string, Copy & { links: Set<StreamLink> }>();

  clear(): void {
    this.copies.clear();
  }

  note(output: string, cuts: readonly LinkCut[]): void {
    for (const { start, end, open, from, of } of cuts) {
      if (from !== undefined) {
        // When the link goes on in a copy, the rest of it decides, unless the other stream printed that.
        this.remember({ text: output.slice(from, end), start: start - from, end: end - from, open: false, ...(open ? { only: "link" } : {}) }, of);
        continue;
      }
      const length = Math.min(end - start, PIECE_LENGTH);
      const short = length < DISTINCT_LENGTH;
      this.remember({ text: output.slice(start, start + length), start: 0, end: length, open: open || length < end - start,
        ...(short ? { only: "word" } : {}) }, of);
      if (!short) continue;
      let left = Math.max(0, start - CONTEXT_LENGTH);
      let right = Math.min(output.length, end + CONTEXT_LENGTH);
      // A copy is often trimmed.
      while (left < start && /\s/u.test(output[left]!)) left++;
      while (right > end && /\s/u.test(output[right - 1]!)) right--;
      if (left === start && right === end) continue;
      this.remember({ text: output.slice(left, right), start: start - left, end: end - left, open: open && right === end,
        ...(right - left < DISTINCT_LENGTH ? { only: "word" } : {}) }, of);
    }
  }

  /** `text` without the query of any signed link in it, whole or in pieces. Everything is looked for in the
   * original text, so leaving one piece out never hides what another is recognized by. */
  redact(text: string): string {
    const lost = signedQuerySpans(text).map((span) => ({ ...span, mark: REDACTED_QUERY }));
    for (const copy of this.copies.values()) {
      if ([...copy.links].every(({ signed }) => signed === false)) continue;
      for (let at = text.indexOf(copy.text); at >= 0; at = text.indexOf(copy.text, at + 1)) {
        const after = at + copy.text.length;
        if (copy.only === "word" && (/\w/u.test(text[at - 1] ?? "") || /\w/u.test(text[after] ?? ""))) continue;
        if (copy.only === "link" && /^[^\s"<>`'),.;\]}]/u.test(text.slice(after, after + 1))) continue;
        const rest = copy.open ? /^[^\s"<>`]*/u.exec(text.slice(after))![0].length : 0;
        lost.push({ start: at + copy.start, end: at + copy.end + rest, mark: "…" });
        at += copy.end - 1;
      }
    }
    let kept = "";
    let read = 0;
    for (const { start, end, mark } of lost.sort((a, b) => a.start - b.start)) {
      if (start >= read) kept += text.slice(read, start) + mark;
      read = Math.max(read, end);
    }
    return kept + text.slice(read);
  }

  private remember(copy: Copy, link: StreamLink): void {
    if (copy.text.length < WORD_LENGTH) return;
    const key = `${copy.start} ${copy.end} ${copy.open} ${copy.only} ${copy.text}`;
    // One link known to be signed decides, and one known to be ordinary says nothing.
    const known = [...this.copies.get(key)?.links ?? [], link];
    const signed = known.find((one) => one.signed);
    const links = new Set(signed ? [signed] : known.filter((one) => one.signed === null));
    this.copies.delete(key);
    this.copies.set(key, { ...copy, links });
    if (this.copies.size > REMEMBERED) this.copies.delete(this.copies.keys().next().value!);
  }
}
