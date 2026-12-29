import { useSyncExternalStore } from "react";
import type { PromptSuggestion } from "@wollipog/protocol";
import { instanceResourceKey, instanceStorageKey } from "./instance-storage.js";

/** Suggested Follow-Ups in the composer (#5537): when a suggestion shows, which key does what, and
 * which ones are over. A suggestion's text is never stored or sent from here. */

/** The suggestion the empty composer offers, or null while anything else has the composer. */
export function visiblePromptSuggestion(input: {
  suggestion: PromptSuggestion | undefined;
  dismissed: boolean;
  canPrompt: boolean;
  /** The stored draft is in the box, or there is none. Until then an empty box may be about to fill. */
  draftLoaded: boolean;
  hasText: boolean;
  attachments: number;
  pickerOpen: boolean;
  dictating: boolean;
  editingQueued: boolean;
  answering: boolean;
  /** The person's last message has yet to come back from the server, so a suggestion may precede it. */
  awaitingEcho: boolean;
}): PromptSuggestion | null {
  const { suggestion } = input;
  if (!suggestion || input.dismissed || !input.canPrompt || !input.draftLoaded || input.hasText ||
      input.attachments > 0 || input.pickerOpen || input.dictating || input.editingQueued ||
      input.answering || input.awaitingEcho) {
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

/** Each session's last hidden suggestion, for the life of this page. A session has one suggestion at a
 * time, so the newest id is all there is to remember. */
const hidden = new Map<string, string>();
const listeners = new Set<() => void>();
/** Each dismissal on this device is its own entry, holding when it was made, so tabs that dismiss at the
 * same moment never write over each other. */
const DISMISSED = "wollipog.composer.dismissed-suggestion.";
const DISMISSALS_KEPT = 500;
const dismissedKey = (sessionId: string, id: string, instanceScope: string) =>
  instanceStorageKey(`${DISMISSED}${sessionId}.${id}`, instanceScope);

function forgetOldestDismissals(): void {
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => key?.includes(DISMISSED) ?? false);
  if (keys.length <= DISMISSALS_KEPT) return;
  const made = new Map(keys.map((key) => [key, Number(localStorage.getItem(key))]));
  for (const key of keys.sort((a, b) => made.get(b)! - made.get(a)!).slice(DISMISSALS_KEPT)) localStorage.removeItem(key);
}

/** Hides one suggestion in this page. The session's next suggestion has another id, so it shows. */
export function hidePromptSuggestion(sessionId: string, id: string, instanceScope: string): void {
  hidden.set(instanceResourceKey(sessionId, instanceScope), id);
  for (const listener of [...listeners]) listener();
}

/** Hides one suggestion on this device, so it stays away after a reload and in other tabs. */
export function dismissPromptSuggestion(sessionId: string, id: string, instanceScope: string): void {
  try {
    localStorage.setItem(dismissedKey(sessionId, id, instanceScope), String(Date.now()));
    forgetOldestDismissals();
  } catch {
    /* Storage can be full or refused; the suggestion still goes from this page. */
  }
  hidePromptSuggestion(sessionId, id, instanceScope);
}

export function isPromptSuggestionDismissed(sessionId: string, id: string, instanceScope: string): boolean {
  if (hidden.get(instanceResourceKey(sessionId, instanceScope)) === id) return true;
  try {
    return localStorage.getItem(dismissedKey(sessionId, id, instanceScope)) !== null;
  } catch {
    return false;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function usePromptSuggestionDismissed(sessionId: string, id: string | undefined, instanceScope: string): boolean {
  const read = () => id !== undefined && isPromptSuggestionDismissed(sessionId, id, instanceScope);
  return useSyncExternalStore(subscribe, read, read);
}

/** Each session's last announced suggestion, for the life of this page. */
const announced = new Map<string, string>();

/** Claims a suggestion's one announcement: true the first time, false after that. */
export function claimPromptSuggestionAnnouncement(sessionId: string, id: string): boolean {
  if (announced.get(sessionId) === id) return false;
  announced.set(sessionId, id);
  return true;
}
