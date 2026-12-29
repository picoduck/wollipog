import { useSyncExternalStore } from "react";
import type { PromptSuggestion } from "@wollipog/protocol";

/** Suggested Follow-Ups in the composer (#5537): when a suggestion shows, which key does what, and
 * what this page remembers about one. Nothing here is stored or sent. */

/** The suggestion the empty composer offers, or null while anything else has the composer. */
export function visiblePromptSuggestion(input: {
  suggestion: PromptSuggestion | undefined;
  dismissedId: string | undefined;
  canPrompt: boolean;
  hasText: boolean;
  attachments: number;
  pickerOpen: boolean;
  dictating: boolean;
  editingQueued: boolean;
  answering: boolean;
}): PromptSuggestion | null {
  const { suggestion } = input;
  if (!suggestion || suggestion.id === input.dismissedId || !input.canPrompt || input.hasText ||
      input.attachments > 0 || input.pickerOpen || input.dictating || input.editingQueued || input.answering) {
    return null;
  }
  return suggestion;
}

/** What a key does to the suggestion on show. Any modifier leaves the key its ordinary meaning. */
export function promptSuggestionKey(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">,
): "accept" | "dismiss" | null {
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.key === "ArrowRight" || event.key === "Tab") return "accept";
  return event.key === "Escape" ? "dismiss" : null;
}

/** Each session's last dismissed and last announced suggestion, for the life of this page. A session has
 * one suggestion at a time, so the newest id is all there is to remember. */
const dismissed = new Map<string, string>();
const announced = new Map<string, string>();
const listeners = new Set<() => void>();

/** Hides one suggestion in this page. The session's next suggestion has another id, so it shows. */
export function dismissPromptSuggestion(sessionId: string, id: string): void {
  if (dismissed.get(sessionId) === id) return;
  dismissed.set(sessionId, id);
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDismissedPromptSuggestion(sessionId: string): string | undefined {
  const read = () => dismissed.get(sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

/** Claims a suggestion's one announcement: true the first time, false after that. */
export function claimPromptSuggestionAnnouncement(sessionId: string, id: string): boolean {
  if (announced.get(sessionId) === id) return false;
  announced.set(sessionId, id);
  return true;
}
