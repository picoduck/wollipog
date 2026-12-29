import { useEffect, useRef, useState } from "react";
import type { SessionEvent, SessionPromptOutline } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { appendTypedPrompts, type PromptEntry } from "../prompt-outline.js";

const NO_PROMPTS: readonly PromptEntry[] = [];

/** Every message the person typed in this session (#8): the control plane's outline, plus the ones
 * that arrive live after it. The array changes only when a prompt is added, so the minimap does not
 * render while a reply streams. Empty until the outline loads, and on a control plane without one. */
export function usePromptOutline({ sessionId, eventEpoch, enabled, refreshKey, events }: {
  sessionId: string;
  eventEpoch: number;
  enabled: boolean;
  /** Reads the outline again when it changes: after a reconnect, or after unseen activity loads. */
  refreshKey: string;
  events: readonly SessionEvent[] | undefined;
}): readonly PromptEntry[] {
  const api = useApi();
  const key = `${sessionId}:${eventEpoch}`;
  const [loaded, setLoaded] = useState<{ key: string; outline: SessionPromptOutline } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    api.getSessionPromptOutline(sessionId, eventEpoch, controller.signal).then((outline) => {
      if (!controller.signal.aborted && outline.eventEpoch === eventEpoch) setLoaded({ key, outline });
    }).catch(() => {
      // An older control plane, a replaced history or a lost connection: the transcript is complete
      // without the minimap, so there is nothing to report. The next refresh tries again.
    });
    return () => controller.abort();
  }, [api, enabled, eventEpoch, key, refreshKey, sessionId]);

  const outline = enabled && loaded?.key === key ? loaded.outline : null;
  const live = useRef<{ outline: SessionPromptOutline; prompts: readonly PromptEntry[]; throughSeq: number } | null>(null);
  if (!outline) return NO_PROMPTS;
  if (live.current?.outline !== outline) {
    live.current = { outline, prompts: outline.prompts, throughSeq: outline.prompts.at(-1)?.seq ?? 0 };
  }
  const tailSeq = events?.at(-1)?.seq ?? 0;
  if (events && tailSeq > live.current.throughSeq) {
    live.current.prompts = appendTypedPrompts(live.current.prompts, events, live.current.throughSeq);
    live.current.throughSeq = tailSeq;
  }
  return live.current.prompts;
}
