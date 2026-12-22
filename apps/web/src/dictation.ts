/** Pure helpers for putting dictated text into a draft. */

/** Append text to a draft with a single separating space. */
export function appendTranscript(existing: string, addition: string): string {
  const text = addition.trim();
  if (!text) return existing;
  if (!existing.trim()) return text;
  return existing.trimEnd() + " " + text;
}

/** `appendTranscript`, but text of several lines starts after a blank line, so a list or paragraphs
 * never run on from the sentence above them. */
export function appendDictation(existing: string, dictated: string): string {
  const text = dictated.trim();
  return text.includes("\n") && existing.trim() ? `${existing.trimEnd()}\n\n${text}` : appendTranscript(existing, text);
}

/** Time spent dictating as mm:ss, the minutes unbounded ("00:07", "12:30", "75:00"). */
export function formatDictationElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
