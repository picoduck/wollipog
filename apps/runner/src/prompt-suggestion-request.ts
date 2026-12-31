/** What every suggestion Wollipog asks a provider for has in common (#5539): the prompt, how its answer
 * is read, and how long it may take. Claude Code suggests by itself and uses none of this. */

import { normalizePromptSuggestion } from "@wollipog/protocol";

/** One request may take this long. It is never retried. */
export const PROMPT_SUGGESTION_TIMEOUT_MS = 30_000;

/** Requests in a row without cached input after which a model gets no more (#5540). */
export const MAX_UNCACHED_PROMPT_SUGGESTIONS = 2;

export const PROMPT_SUGGESTION_PROMPT = [
  "This request comes from the app that hosts this conversation, not from the person you are talking to.",
  "Predict the message this person is most likely to send next. The app will offer your text in their empty message box, where they can use, change or ignore it. It is not sent for them.",
  "Base it on this conversation. Write it in the person's own voice and language, as they would type it to you. Prefer a message that acts on work already produced here over one that starts something new.",
  "Keep it to one short line of at most 240 characters. Do not answer it, explain it, or continue the work, and do not use any tools.",
  'Reply with only this JSON: {"suggestion": string | null}. Use null when nothing in the conversation supports a likely next message.',
].join("\n");

/** The suggestion in a provider's answer: the JSON the prompt asks for, alone or in one code fence.
 * Anything else, and text that can't be offered, is no suggestion. */
export function parsePromptSuggestionAnswer(answer: string | null): string | null {
  if (answer === null) return null;
  const trimmed = answer.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/iu.exec(trimmed);
  let value: unknown;
  try {
    value = JSON.parse(fenced ? fenced[1]! : trimmed);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return normalizePromptSuggestion((value as { suggestion?: unknown }).suggestion);
}
