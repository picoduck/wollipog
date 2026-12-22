import React, { useEffect, useState } from "react";
import { formatDictationElapsed } from "../dictation.js";
import { Spinner } from "./common.js";
import { CloseIcon } from "./Icons.js";
import type { VoiceDictation } from "./useVoiceDictation.js";

const STATES: Record<VoiceDictation["phase"], string> = {
  idle: "", starting: "Starting…", recording: "Listening…", processing: "Cleaning Up…",
};

/**
 * What the composer bar's left group becomes during dictation (#2193). While the mic listens: a red
 * dot, "Listening…", how long it has been, the end of the transcript so far, and how to stop for
 * the gesture in use. Then "Cleaning Up…" until the text is in the message. Discard drops the words.
 *
 * The strip is a status region, so it is announced when it appears, when the stop hint changes and
 * when cleanup begins; the timer and the transcript change too often to announce, so they are
 * excluded from it. The timer ticks here, not in SessionDetail, so a second passing re-renders only
 * the timer.
 */
export function DictationStrip({ dictation, onDiscard }: {
  dictation: Pick<VoiceDictation, "phase" | "startedAt" | "held" | "heard">;
  onDiscard: () => void;
}) {
  const { phase, startedAt, held, heard } = dictation;
  const processing = phase === "processing";
  return (
    <div className="dictation-strip" role="status">
      <span className="dictation-state">
        {processing ? <Spinner decorative /> : <span className="dictation-dot" aria-hidden="true" />}
        <span className="dictation-label">{STATES[phase]}</span>
      </span>
      {startedAt !== null && <DictationTimer startedAt={startedAt} />}
      {heard && <span className="dictation-interim" aria-live="off"><bdi>{heard}</bdi></span>}
      {!processing && <span className="dictation-hint">{held ? "Release to stop" : "Tap mic to stop"}</span>}
      <button
        type="button"
        className="icon-btn sm dictation-discard"
        aria-label="Discard Dictation"
        title="Discard Dictation"
        // The message keeps its focus, and on a phone its keyboard, through the press.
        onPointerDown={(event) => event.preventDefault()}
        onClick={onDiscard}
      >
        <CloseIcon size={14} />
      </button>
    </div>
  );
}

function DictationTimer({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    // Tick on each whole second since the start, so the display never skips or lingers.
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const elapsed = Date.now() - startedAt;
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, 1000 - (elapsed % 1000));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [startedAt]);
  return <span className="dictation-timer" role="timer" aria-live="off">{formatDictationElapsed(now - startedAt)}</span>;
}
