import React, { useEffect, useId, type PointerEvent, type Ref } from "react";
import type { DictationProblem } from "../dictation-access.js";
import { useOptionalNavigate } from "../store.js";
import { useAnchoredPopover } from "./anchored-popover.js";
import { ComposerButton } from "./ComposerControls.js";
import { MicIcon, MicOffIcon } from "./Icons.js";
import type { VoiceDictation } from "./useVoiceDictation.js";

const PROBLEMS: Record<DictationProblem, string> = {
  desktop: "Voice dictation isn't available in the desktop app yet. Open Wollipog in a browser to dictate.",
  insecure: "Browsers only record on a secure address. Open Wollipog over HTTPS, or on localhost.",
  unsupported: "This browser can't record for voice dictation. Update it, or use another browser.",
  "no-key": "Voice dictation needs an OpenRouter API key.",
  blocked: "Microphone access is blocked. Allow it for this site in your browser's settings, then try again.",
  missing: "No microphone was found. Connect one, then try again.",
};

/**
 * The mic of the composer bar and of a typed answer: a tap toggles and a hold is push-to-talk
 * (#2193). It is always there. When dictation cannot work it is a red, crossed-out mic that never
 * records, and a press says why.
 */
export function DictationMic({ dictation, disabled, describedBy, onBeforePress, className, ref }: {
  dictation: VoiceDictation;
  /** The draft cannot be sent from here, so it takes no dictation either (#2154). */
  disabled: boolean;
  describedBy?: string;
  /** Runs as a pointer press lands, before dictation starts or stops. */
  onBeforePress?: (mic: HTMLButtonElement) => void;
  className?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  if (dictation.problem && !dictation.busy) {
    return <UnavailableMic problem={dictation.problem} dictation={dictation} disabled={disabled} describedBy={describedBy} className={className} />;
  }
  const processing = dictation.phase === "processing";
  const name = processing ? "Cleaning Up Dictation" : dictation.recording ? "Stop Dictating" : "Dictate";
  return (
    <ComposerButton
      ref={ref}
      square
      className={`dictation-mic${className ? ` ${className}` : ""}`}
      disabled={disabled}
      // Not `disabled`: that would drop the focus of whoever just stopped it from the keyboard.
      aria-disabled={processing || undefined}
      aria-describedby={describedBy}
      // Only a primary left-button press counts: a right-click's context menu swallows the pointerup
      // on some platforms.
      onPress={(event: PointerEvent<HTMLButtonElement>) => {
        if (processing || !event.isPrimary || event.button !== 0) return;
        onBeforePress?.(event.currentTarget);
        dictation.pressStart();
      }}
      onPointerUp={dictation.pressEnd}
      onPointerCancel={dictation.pressCancel}
      onPointerLeave={dictation.pressCancel}
      // Enter, Space and assistive technology click without a pointer (detail 0); a pointer's own
      // click has already been handled by its press.
      onClick={(event) => {
        if (event.detail === 0 && !processing) dictation.toggle();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !dictation.recording) return;
        event.preventDefault();
        event.stopPropagation();
        dictation.stop();
      }}
      title={processing || dictation.recording ? name : "Tap to dictate, or hold and release"}
      aria-label={name}
      aria-pressed={dictation.recording}
    >
      <MicIcon size={16} />
    </ComposerButton>
  );
}

function UnavailableMic({ problem, dictation, disabled, describedBy, className }: {
  problem: DictationProblem;
  dictation: VoiceDictation;
  disabled: boolean;
  describedBy?: string;
  className?: string;
}) {
  const popover = useAnchoredPopover<HTMLSpanElement, HTMLButtonElement>({ width: 280, height: 160 });
  const panelId = useId();
  const navigate = useOptionalNavigate();
  const { open } = popover;
  const { refresh } = dictation;
  // The key may have been saved since the page opened: the mic then turns normal by itself.
  useEffect(() => {
    if (open && problem === "no-key") refresh();
  }, [open, problem, refresh]);
  return (
    <span className="dictation-unavailable" ref={popover.rootRef}>
      <ComposerButton
        ref={popover.anchorRef}
        square
        className={`dictation-mic is-unavailable${className ? ` ${className}` : ""}`}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label="Dictation Unavailable"
        title="Dictation is unavailable. Select to see why."
        onClick={(event) => {
          event.currentTarget.focus();
          popover.toggle();
        }}
      >
        <MicOffIcon size={16} />
      </ComposerButton>
      {open && (
        <div className="usage-popover dictation-popover" id={panelId} role="group" aria-label="Dictation Unavailable" style={popover.style}>
          <p className="dictation-popover-text" role="status">{PROBLEMS[problem]}</p>
          {problem === "no-key" && navigate && (
            <button type="button" className="btn sm" onClick={() => {
              popover.close();
              navigate({ name: "settings", section: "behavior", focus: { target: "voice-dictation" } });
            }}>
              Open Settings
            </button>
          )}
          {(problem === "blocked" || problem === "missing") && (
            <button type="button" className="btn sm" onClick={() => {
              popover.close();
              dictation.retryMicrophone();
            }}>
              Try Again
            </button>
          )}
        </div>
      )}
    </span>
  );
}
