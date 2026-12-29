import { useSyncExternalStore } from "react";
import type { PromptSuggestion } from "@wollipog/protocol";
import { instanceResourceKey, loadInstanceStorageValue, saveInstanceStorageValue } from "./instance-storage.js";

/** Suggested Follow-Ups in the composer (#5537): when a suggestion shows, which key does what, and
 * which ones are over. A suggestion's text is never stored or sent from here. */

/** The suggestion the empty composer offers, or null while anything else has the composer. */
export function visiblePromptSuggestion(input: {
  suggestion: PromptSuggestion | undefined;
  dismissed: boolean;
  canPrompt: boolean;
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
  if (!suggestion || input.dismissed || !input.canPrompt || input.hasText ||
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
const dismissedKey = (sessionId: string) => `wollipog.composer.dismissed-suggestion.${sessionId}`;
/** A session's dismissed turns on this device, newest first. Several are kept, because a tab that has
 * fallen behind can dismiss an older turn's suggestion after another tab dismissed the newest. */
const DISMISSED_TURNS_KEPT = 8;
const dismissedTurns = (sessionId: string, instanceScope: string): string[] =>
  loadInstanceStorageValue(dismissedKey(sessionId), instanceScope)?.split("\n") ?? [];

/** Hides one suggestion in this page. The session's next suggestion has another id, so it shows. */
export function hidePromptSuggestion(sessionId: string, id: string, instanceScope: string): void {
  hidden.set(instanceResourceKey(sessionId, instanceScope), id);
  for (const listener of [...listeners]) listener();
}

/** Hides one suggestion on this device, so it stays away after a reload and in other tabs. */
export function dismissPromptSuggestion(sessionId: string, id: string, instanceScope: string): void {
  const turns = [id, ...dismissedTurns(sessionId, instanceScope).filter((turn) => turn !== id)].slice(0, DISMISSED_TURNS_KEPT);
  saveInstanceStorageValue(dismissedKey(sessionId), turns.join("\n"), instanceScope);
  hidePromptSuggestion(sessionId, id, instanceScope);
}

export function isPromptSuggestionDismissed(sessionId: string, id: string, instanceScope: string): boolean {
  return hidden.get(instanceResourceKey(sessionId, instanceScope)) === id ||
    dismissedTurns(sessionId, instanceScope).includes(id);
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
