import type { TerminalLinkCuts } from "./acp-client-services.js";

/** Cut links remembered per session, and how much of each: far more than a session reads. */
const REMEMBERED = 1024;
const REST_LENGTH = 512;
/** A rest shorter than this is only told apart as a whole word, and one of a few letters not at all. */
const DISTINCT_LENGTH = 16;
const WORD_LENGTH = 4;

/**
 * A signed link is recognized by its whole query. Terminal output an agent read can be cut inside one, and
 * the agent can put a copy of that output in a tool call's text, where nothing shows what the piece belongs
 * to (#1329). This remembers the pieces that were handed out, and leaves them out of recorded text ("…").
 */
export class CutLinkCopies {
  private readonly rests = new Map<string, boolean>();
  private readonly undecided = new Map<string, number>();

  clear(): void {
    this.rests.clear();
    this.undecided.clear();
  }

  note({ rest, undecided }: TerminalLinkCuts): void {
    if (rest.length >= WORD_LENGTH) remember(this.rests, rest.slice(0, REST_LENGTH), rest.length > REST_LENGTH);
    if (undecided) remember(this.undecided, undecided.link, undecided.query);
  }

  redact(text: string): string {
    const lost: Array<{ start: number; end: number }> = [];
    for (const [rest, longer] of this.rests) {
      for (let at = text.indexOf(rest); at >= 0; at = text.indexOf(rest, at + 1)) {
        let end = at + rest.length;
        if (rest.length < DISTINCT_LENGTH && (/\w/u.test(text[at - 1] ?? "") || /\w/u.test(text[end] ?? ""))) continue;
        if (longer) end += /^[^\s"<>`]*/u.exec(text.slice(end))![0].length;
        lost.push({ start: at, end });
        at = end - 1;
      }
    }
    for (const [link, query] of this.undecided) {
      for (let at = text.indexOf(link); at >= 0; at = text.indexOf(link, at + 1)) {
        const end = at + link.length;
        // A link that goes on in this text is judged by the rest of it.
        if (/^[^\s"<>`'),.;\]}]/u.test(text.slice(end, end + 1))) continue;
        lost.push({ start: at + query, end });
      }
    }
    let kept = "";
    let read = 0;
    for (const { start, end } of lost.sort((a, b) => a.start - b.start)) {
      if (start >= read) kept += `${text.slice(read, start)}…`;
      read = Math.max(read, end);
    }
    return kept + text.slice(read);
  }
}

function remember<T>(pieces: Map<string, T>, piece: string, value: T): void {
  pieces.set(piece, value);
  if (pieces.size > REMEMBERED) pieces.delete(pieces.keys().next().value!);
}
