/** Suggested Follow-Ups (#5536): one predicted next message for a session whose last turn succeeded.
 * It is temporary state. It is never stored, sent, or shown to an agent, and it may quote private
 * conversation text, so only people who can send messages in the session receive it. */

/** Counted in Unicode characters, after trimming. */
export const PROMPT_SUGGESTION_MAX_LENGTH = 240;

export interface PromptSuggestion {
  /** The turn the suggestion follows. */
  id: string;
  text: string;
}

export interface PromptSuggestionSettingsView { enabled: boolean }

/** The trimmed text, or null when it is not one short line that can be offered. */
export function normalizePromptSuggestion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || /[\p{Cc}\u2028\u2029]/u.test(text)) return null;
  // The unit count bounds the character count, so a huge value is refused without being expanded.
  if (text.length > PROMPT_SUGGESTION_MAX_LENGTH * 2 || [...text].length > PROMPT_SUGGESTION_MAX_LENGTH) return null;
  return text;
}
