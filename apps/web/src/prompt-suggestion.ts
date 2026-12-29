import { useSyncExternalStore } from "react";
import type { PromptSuggestion } from "@wollipog/protocol";
import { loadInstanceStorageValue, saveInstanceStorageValue } from "./instance-storage.js";

/** Suggested Follow-Ups in the composer (#5537): when a suggestion shows, which key does what, and
 * which ones are over. A suggestion's text is never stored or sent from here. */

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

/** Sessions whose dismissed suggestion this browser remembers, newest last. A session has one suggestion
 * at a time, so its newest id is all there is to keep. */
const DISMISSED_KEY = "wollipog.composer.dismissed-suggestions";
const DISMISSED_SESSIONS_MAX = 200;
/** By instance, then session. Read from storage once, and kept here where storage is unavailable. */
const dismissed = new Map<string, Map<string, string>>();
const listeners = new Set<() => void>();

function dismissedIn(instanceScope: string): Map<string, string> {
  let ids = dismissed.get(instanceScope);
  if (!ids) {
    let stored: unknown;
    try { stored = JSON.parse(loadInstanceStorageValue(DISMISSED_KEY, instanceScope) ?? "[]"); } catch { stored = []; }
    ids = new Map(Array.isArray(stored)
      ? stored.filter((entry): entry is [string, string] =>
        Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string")
      : []);
    dismissed.set(instanceScope, ids);
  }
  return ids;
}

const notify = () => { for (const listener of [...listeners]) listener(); };

/** Hides one suggestion on this device. The session's next suggestion has another id, so it shows. */
export function dismissPromptSuggestion(sessionId: string, id: string, instanceScope: string): void {
  const ids = dismissedIn(instanceScope);
  if (ids.get(sessionId) === id) return;
  ids.delete(sessionId);
  ids.set(sessionId, id);
  if (ids.size > DISMISSED_SESSIONS_MAX) ids.delete(ids.keys().next().value!);
  saveInstanceStorageValue(DISMISSED_KEY, JSON.stringify([...ids]), instanceScope);
  notify();
}

let watchingStorage = false;

function subscribe(listener: () => void): () => void {
  if (!watchingStorage) {
    watchingStorage = true;
    // Another tab dismissed one: read them again. A null key is storage being cleared.
    window.addEventListener("storage", (event) => {
      if (event.key !== null && !event.key.includes(DISMISSED_KEY)) return;
      dismissed.clear();
      notify();
    });
  }
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDismissedPromptSuggestion(sessionId: string, instanceScope: string): string | undefined {
  const read = () => dismissedIn(instanceScope).get(sessionId);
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
