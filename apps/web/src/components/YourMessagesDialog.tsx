import { useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import { visiblePromptRange, type PromptEntry } from "../prompt-outline.js";
import { Modal } from "./Modal.js";
import { promptLabel } from "./TranscriptMinimap.js";

/** The minimap's messages as a list (#8), for touch, narrow windows and screen readers. It opens at
 * the message the reader is at. */
export function YourMessagesDialog({ prompts, visible, onJump, onClose }: {
  prompts: readonly PromptEntry[];
  visible: RefObject<readonly [number, number] | null>;
  onJump: (seq: number) => void;
  onClose: () => void;
}) {
  const currentRef = useRef<HTMLButtonElement>(null);
  const range = useRef(visible.current && visiblePromptRange(prompts, visible.current[0], visible.current[1])).current;
  const current = range ? range[1] : prompts.length - 1;
  useLayoutEffect(() => { currentRef.current?.scrollIntoView({ block: "center" }); }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const rows = [...event.currentTarget.querySelectorAll("button")];
    const from = rows.indexOf(event.target as HTMLButtonElement);
    const steps: Record<string, number> = { ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: rows.length - 1 };
    const next = steps[event.key];
    if (next === undefined || from < 0) return;
    event.preventDefault();
    rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
  };
  return (
    <Modal title="Your Messages" description="Choose a message to go to it in the transcript." onClose={onClose}
      initialFocusRef={currentRef}>
      <ol className="your-messages" onKeyDown={onKeyDown}>
        {prompts.map((prompt, index) => (
          <li key={prompt.seq}>
            <button type="button" ref={index === current ? currentRef : undefined}
              aria-current={index === current ? "location" : undefined}
              onClick={() => { onClose(); onJump(prompt.seq); }}>
              {promptLabel(prompt)}
            </button>
          </li>
        ))}
      </ol>
    </Modal>
  );
}
