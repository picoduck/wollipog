import { useEffect } from "react";
import { writeClipboardText } from "../clipboard.js";
import { reportMicrophoneError } from "../dictation-access.js";
import { dictationStore } from "../dictation-store.js";
import { useFeedback } from "./FeedbackProvider.js";

const PREVIEW_CHARS = 160;

/**
 * Says what became of a dictation when its text did not simply arrive. Mounted once above every
 * view, because the session it was spoken in may be gone from the screen by then.
 */
export function DictationNotices() {
  const { showToast } = useFeedback();
  useEffect(() => dictationStore.onNotice((notice) => {
    switch (notice.kind) {
      case "info":
        showToast(notice.message, { tone: "info" });
        return;
      case "warning":
        showToast(notice.message, { tone: "warning" });
        return;
      case "microphone":
        void reportMicrophoneError(notice.error).then((message) => showToast(message, { tone: "warning" }));
        return;
      case "failed":
        showToast("Your dictation couldn't be transcribed.", {
          tone: "error",
          detail: `${notice.reason} The recording is kept until you dismiss this.`,
          action: {
            label: "Try Again",
            progress: "Transcribing your dictation…",
            run: notice.retry,
            failureLabel: "Your dictation couldn't be transcribed",
            retryLabel: "Try Again",
          },
        });
        return;
      case "ready": {
        const { text } = notice;
        showToast("Dictation Ready", {
          tone: "warning",
          detail: `The draft it was for is gone. "${text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS).trimEnd()}…` : text}"`,
          action: {
            label: "Insert into Message",
            run: () => {
              if (!dictationStore.insertIntoMessage(text)) throw new Error("Open a session's message first.");
            },
            failureLabel: "Your dictation wasn't inserted",
            retryLabel: "Insert into Message",
          },
          secondaryAction: { label: "Copy", doneLabel: "Copied", run: async () => await writeClipboardText(text, () => true) === true },
        });
      }
    }
  }), [showToast]);
  return null;
}
