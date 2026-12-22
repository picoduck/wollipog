import type { DictationView } from "@wollipog/protocol";
import type { ApiClient } from "./api.js";
import { isTauriRuntime } from "./tailnet-access.js";

/** Why the mic cannot record, in the order a person would have to fix them. */
export type DictationProblem = "desktop" | "insecure" | "unsupported" | "no-key" | "blocked" | "missing";

type AccessClient = Pick<ApiClient, "dictation">;

const views = new WeakMap<object, DictationView>();
const loading = new WeakSet<object>();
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
 * problem yet: a recording that then fails says why and is kept.
 */
export function dictationProblem(client: AccessClient): DictationProblem | null {
  return environmentProblem() ?? (views.get(client)?.keys?.inUse === null ? "no-key" : microphone);
}

/** Reads the person's settings once per client; `again` reads them anew, to notice a new key. */
export function loadDictationAccess(client: AccessClient, again = false): void {
  if (environmentProblem() || loading.has(client) || (views.has(client) && !again)) return;
  loading.add(client);
  void (async () => {
    try { setDictationAccess(client, await client.dictation()); } catch { /* Unknown is treated as available. */ }
    loading.delete(client);
  })();
}

/** Settings changed a key, or read the current state. */
export function setDictationAccess(client: AccessClient, view: DictationView): void {
  views.set(client, view);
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
