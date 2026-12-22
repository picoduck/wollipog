/**
 * Tap-or-hold dictation for one draft. The recording itself lives in `dictationStore`, so this hook
 * can unmount, or move to another draft, without losing what was said: the recording ends and its
 * text goes to the draft it was started in.
 *
 * One press starts dictation. Released within `HOLD_THRESHOLD_MS` it was a tap, and dictation runs
 * until the next tap, `toggle()` (Enter or Space on the mic) or `stop()` (Escape); held longer it
 * was push-to-talk, and the release stops it. A press the browser cancels, or a mouse that leaves
 * the mic mid-press, stops it too: that gesture never completed (#2193).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useApi } from "../api-context.js";
import {
  dictationProblem,
  dictationRefusal,
  forgetMicrophoneProblem,
  loadDictationAccess,
  subscribeDictationAccess,
  type DictationProblem,
} from "../dictation-access.js";
import { dictatedAnswerKey, holdDictatedAnswers, showDictatedAnswers } from "../question-drafts.js";
import { dictationStore, type DictationInsert, type DictationPhase, type StoreDictation } from "../dictation-store.js";

/** A press on the mic this long is push-to-talk: its release stops dictation. */
export const HOLD_THRESHOLD_MS = 400;

export interface VoiceDictation {
  /** Why the mic cannot record, or null. */
  problem: DictationProblem | null;
  phase: DictationPhase;
  /** The microphone is open, or opening. */
  recording: boolean;
  /** Recording, or turning the recording into text. */
  busy: boolean;
  /** When the microphone opened, while recording. */
  startedAt: number | null;
  /** The transcript so far, before cleanup. */
  heard: string;
  /** The press that started dictation has lasted past the hold threshold, so releasing it stops. */
  held: boolean;
  /** Ends the recording and adds its text to the draft when it is ready. */
  stop: () => void;
  /** Ends dictation and drops its words. */
  discard: () => void;
  toggle: () => void;
  pressStart: () => void;
  pressEnd: () => void;
  pressCancel: () => void;
  /** Forgets a microphone problem and starts. */
  retryMicrophone: () => void;
  /** Looks for a key saved or removed since the settings were read. */
  refresh: () => void;
}

/**
 * `draft` names the draft the mic writes into now. `store` writes to that draft's stored copy, for
 * text that arrives when no component owns the draft; it answers false when the draft is gone.
 */
export function useVoiceDictation(draft: string, store: StoreDictation): VoiceDictation {
  const api = useApi();
  const readState = () => dictationStore.state(draft);
  const state = useSyncExternalStore(dictationStore.subscribe, readState, readState);
  const problem = useSyncExternalStore(subscribeDictationAccess, () => dictationProblem(api), () => null);
  const [held, setHeld] = useState(false);
  const pressRef = useRef<{ at: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const storeRef = useRef(store);
  storeRef.current = store;

  const refresh = useCallback(() => void loadDictationAccess(api, true), [api]);
  useEffect(() => void loadDictationAccess(api), [api]);
  // A key saved or removed in another tab, or for the organization, is noticed on coming back.
  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  const endPress = useCallback(() => {
    if (pressRef.current) clearTimeout(pressRef.current.timer);
    pressRef.current = null;
    setHeld(false);
  }, []);
  const isRecording = useCallback(() => {
    const { phase } = dictationStore.state(draft);
    return phase === "starting" || phase === "recording";
  }, [draft]);

  const start = useCallback(() => {
    if (!dictationProblem(api)) dictationStore.start(draft, api, storeRef.current, dictationRefusal(api));
  }, [api, draft]);
  const stop = useCallback(() => {
    endPress();
    dictationStore.stop(draft);
  }, [draft, endPress]);
  const discard = useCallback(() => {
    endPress();
    dictationStore.discard(draft);
  }, [draft, endPress]);
  const toggle = useCallback(() => {
    if (isRecording()) stop();
    else start();
  }, [isRecording, start, stop]);

  /** A primary pointer pressed the mic: start if idle, otherwise this tap is the one that stops. */
  const pressStart = useCallback(() => {
    if (isRecording()) {
      stop();
      return;
    }
    start();
    if (isRecording()) pressRef.current = { at: Date.now(), timer: setTimeout(() => setHeld(true), HOLD_THRESHOLD_MS) };
  }, [isRecording, start, stop]);
  /** The press that started dictation was released on the mic. */
  const pressEnd = useCallback(() => {
    const press = pressRef.current;
    if (!press) return;
    // The same instant the strip starts saying "Release to stop".
    endPress();
    if (Date.now() - press.at >= HOLD_THRESHOLD_MS) dictationStore.stop(draft, { spoken: true });
  }, [draft, endPress]);
  /** The press that started dictation never completed (pointercancel, or leaving the mic). */
  const pressCancel = useCallback(() => {
    if (pressRef.current) stop();
  }, [stop]);
  const retryMicrophone = useCallback(() => {
    forgetMicrophoneProblem();
    start();
  }, [start]);

  // Leaving, or moving to another draft, closes the microphone and keeps what was said.
  useEffect(() => stop, [stop]);

  const recording = state.phase === "starting" || state.phase === "recording";
  return {
    problem, phase: state.phase, recording, busy: state.phase !== "idle", startedAt: state.startedAt, heard: state.heard, held,
    stop, discard, toggle, pressStart, pressEnd, pressCancel, retryMicrophone, refresh,
  };
}

/**
 * Keeps dictated words out of a request's answers while they are sent. Call the result as a send
 * starts, and what that returns with how it ended. A failed send lets the words in. After one that
 * succeeded they are kept out until the question leaves the screen, and are offered in a notice.
 */
export function useDictatedAnswersHold(
  sessionId: string,
  answerKey: string,
  questions: readonly { id: string }[],
  recoveryEpoch: string | undefined,
): () => (sent: boolean) => void {
  useLayoutEffect(() => showDictatedAnswers(sessionId, answerKey), [answerKey, recoveryEpoch, sessionId]);
  return () => {
    const settle = holdDictatedAnswers(sessionId, answerKey);
    return (sent) => {
      settle(sent);
      if (!sent) for (const { id } of questions) dictationStore.targetReady(dictatedAnswerKey(sessionId, answerKey, id));
    };
  };
}

/** Offers the drafts a component owns for dictated text, whichever of them its mic writes into now. */
export function useDictationTargets(
  drafts: readonly string[],
  insert: (draft: string, text: string) => DictationInsert,
  { message = false }: { message?: boolean } = {},
): void {
  const insertRef = useRef(insert);
  useLayoutEffect(() => { insertRef.current = insert; });
  const names = JSON.stringify(drafts);
  useLayoutEffect(() => {
    const leave = (JSON.parse(names) as string[]).map((draft) =>
      dictationStore.registerTarget(draft, { message, insert: (text) => insertRef.current(draft, text) }));
    return () => { for (const release of leave) release(); };
  }, [names, message]);
}
