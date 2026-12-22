import type { DictationView } from "@wollipog/protocol";
import { ApiError, type ApiClient } from "./api.js";
import { isTauriRuntime } from "./tailnet-access.js";

/** Why the mic cannot record, in the order a person would have to fix them. */
export type DictationProblem = "desktop" | "insecure" | "unsupported" | "outdated" | "no-key" | "blocked" | "missing";

export const DICTATION_PROBLEMS: Record<DictationProblem, string> = {
  desktop: "Voice dictation isn't available in the desktop app yet. Open Wollipog in a browser to dictate.",
  insecure: "Browsers only record on a secure address. Open Wollipog over HTTPS, or on localhost.",
  unsupported: "This browser can't record for voice dictation. Update it, or use another browser.",
  outdated: "This Wollipog server doesn't support voice dictation. Update it, then try again.",
  "no-key": "Voice dictation needs an OpenRouter API key.",
  blocked: "Microphone access is blocked. Allow it for this site in your browser's settings, then try again.",
  missing: "No microphone was found. Connect one, then try again.",
};

type AccessClient = Pick<ApiClient, "dictation">;

const views = new WeakMap<object, DictationView>();
/** Servers without dictation. */
const outdated = new WeakSet<object>();
const loading = new WeakMap<object, Promise<void>>();
const listeners = new Set<() => void>();
let microphone: "blocked" | "missing" | null = null;

function changed(): void {
  for (const listener of [...listeners]) listener();
}

export function subscribeDictationAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** What this browser, on this address, can never do. */
function environmentProblem(): DictationProblem | null {
  if (isTauriRuntime()) return "desktop";
  if (window.isSecureContext === false) return "insecure";
  return typeof navigator.mediaDevices?.getUserMedia === "function" && typeof AudioWorkletNode === "function" ? null : "unsupported";
}

/**
 * Why dictation cannot start now, or null. Settings that have not loaded, or could not, are no
 * problem yet: `dictationRefusal` settles that when the mic is pressed.
 */
export function dictationProblem(client: AccessClient): DictationProblem | null {
  return environmentProblem() ?? (outdated.has(client) ? "outdated"
    : views.get(client)?.keys?.inUse === null ? "no-key" : microphone);
}

/** Reads the person's settings once per client; `again` reads them anew, to notice a changed key. */
export function loadDictationAccess(client: AccessClient, again = false): Promise<void> {
  const current = loading.get(client);
  if (current) return current;
  if (environmentProblem() || (views.has(client) && !again)) return Promise.resolve();
  const before = views.get(client);
  const read = (async () => {
    try {
      const view = await client.dictation();
      // Settings may have saved a key since this read began.
      if (views.get(client) === before) setDictationAccess(client, view);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) outdated.add(client);
      // A key that cannot be confirmed any more is unknown, so the next press reads the settings.
      else if (before?.keys?.inUse && views.get(client) === before) views.delete(client);
      changed();
    }
    loading.delete(client);
  })();
  loading.set(client, read);
  return read;
}

/**
 * For a press while the settings are unknown or being read again: why nothing may be recorded, or
 * null, once that is known. Undefined when it is known already, so recording starts at once.
 */
export function dictationRefusal(client: AccessClient): Promise<string | null> | undefined {
  if (views.has(client) && !loading.has(client)) return undefined;
  return loadDictationAccess(client).then(() => {
    const problem = dictationProblem(client);
    if (problem) return DICTATION_PROBLEMS[problem];
    return views.has(client) ? null
      : "Nothing was recorded, because Wollipog couldn't be reached. Check your connection, then try again.";
  });
}

/** Settings changed a key, or read the current state. */
export function setDictationAccess(client: AccessClient, view: DictationView): void {
  views.set(client, view);
  outdated.delete(client);
  changed();
}

/** Someone wants to try the microphone again. */
export function forgetMicrophoneProblem(): void {
  if (!microphone) return;
  microphone = null;
  changed();
}

/**
 * Remembers a microphone that will not open until something changes, and returns the sentence that
 * says so. A prompt the person only closed is not remembered: the next press asks again.
 */
export async function reportMicrophoneError(error: unknown): Promise<string> {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    microphone = "missing";
    navigator.mediaDevices.addEventListener?.("devicechange", forgetMicrophoneProblem, { once: true });
    changed();
    return "No microphone was found. Connect one, then try again.";
  }
  if (name === "NotReadableError") return "The microphone couldn't be opened. Another app may be using it.";
  if (name !== "NotAllowedError" && name !== "SecurityError") return "The microphone couldn't be opened. Try again.";
  const permission = await navigator.permissions?.query({ name: "microphone" as PermissionName }).catch(() => null);
  if (permission && permission.state !== "denied") return "Your browser didn't open the microphone. Allow it for this site, then try again.";
  microphone = "blocked";
  permission?.addEventListener("change", forgetMicrophoneProblem, { once: true });
  changed();
  return "Microphone access is blocked. Allow it for this site in your browser's settings.";
}
