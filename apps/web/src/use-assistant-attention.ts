import { useEffect, useMemo, useRef, useState } from "react";
import type { AssistantThread } from "@wollipog/protocol";
import { useApi } from "./api-context.js";
import { assistantThreadPendingKey, onAssistantThreadUpsert, pendingAssistantConfirmationsByThread } from "./assistant-confirmations.js";
import { assistantThreadsOwnerOnly, assistantThreadsUnavailable } from "./assistant-threads.js";
import { scheduleIdleWork } from "./deferred-load.js";
import { useStoreSelector } from "./store.js";
import { startVisiblePolling } from "./visible-polling.js";

function attentionKey(thread: AssistantThread): string {
  return `${thread.status === "needs_you"}:${assistantThreadPendingKey(thread)}`;
}

/** One owner-only list read feeds both the Assistants badge and the Inbox approvals notice. */
export function useAssistantAttention() {
  const api = useApi();
  const online = useStoreSelector((state) => state.conn === "online");
  const snapshotLoaded = useStoreSelector((state) => state.snapshotLoaded);
  const viewName = useStoreSelector((state) => state.view.name);
  const isInboxRoute = viewName === "inbox" || viewName === "board";
  const snapshotLoadedRef = useRef(snapshotLoaded);
  snapshotLoadedRef.current = snapshotLoaded;
  const isInboxRouteRef = useRef(isInboxRoute);
  isInboxRouteRef.current = isInboxRoute;
  const initialTriggerRef = useRef<{ scheduleOrRun: () => void } | null>(null);
  const [threads, setThreads] = useState<readonly AssistantThread[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const hasConfirmations = threads.some((thread) => thread.confirmations?.length);

  useEffect(() => {
    if (!online) {
      initialTriggerRef.current = null;
      return;
    }
    let latestRead = 0;
    let retry: number | undefined;
    let fired = false;
    let cancelIdle: (() => void) | null = null;
    let keys = new Map<string, string>();
    const refresh = () => {
      cancelIdle?.();
      cancelIdle = null;
      fired = true;
      window.clearTimeout(retry);
      const read = ++latestRead;
      const attempt = (delay: number) => void api.assistantConfirmationThreads().then(
        ({ threads: listed }) => {
          if (read !== latestRead) return;
          keys = new Map(listed.map((thread) => [thread.id, attentionKey(thread)]));
          setNow(Date.now());
          setThreads(listed);
        },
        (error: unknown) => {
          if (read !== latestRead) return;
          if (assistantThreadsUnavailable(error) || assistantThreadsOwnerOnly(error)) {
            setThreads([]);
            return;
          }
          retry = window.setTimeout(() => attempt(Math.min(delay * 2, 30_000)), delay);
        },
      );
      attempt(2_000);
    };
    const scheduleOrRun = () => {
      if (fired) return;
      if (!isInboxRouteRef.current) {
        refresh();
        return;
      }
      if (!snapshotLoadedRef.current || cancelIdle !== null) return;
      cancelIdle = scheduleIdleWork(() => {
        cancelIdle = null;
        refresh();
      });
    };
    const unsubscribe = onAssistantThreadUpsert((thread) => {
      const key = attentionKey(thread);
      if (keys.get(thread.id) === key) return;
      keys.set(thread.id, key);
      refresh();
    });
    initialTriggerRef.current = { scheduleOrRun };
    // Reconnects may have missed events. Defer the initial Inbox read until snapshot hydration and
    // idle time so it never contends with initial session load, while preserving badges and live upserts.
    scheduleOrRun();
    return () => {
      latestRead += 1;
      cancelIdle?.();
      cancelIdle = null;
      initialTriggerRef.current = null;
      window.clearTimeout(retry);
      unsubscribe();
    };
  }, [api, online]);

  useEffect(() => {
    initialTriggerRef.current?.scheduleOrRun();
  }, [isInboxRoute, snapshotLoaded]);

  useEffect(() => {
    // The Inbox hides an expired confirmation even if the connection has missed its expiry event.
    if (!hasConfirmations) return;
    return startVisiblePolling(() => setNow(Date.now()), 30_000, { immediate: false });
  }, [hasConfirmations]);

  return useMemo(() => ({
    // The server combines confirmations and backing-session questions into the same row status.
    count: threads.filter((thread) => thread.status === "needs_you").length,
    confirmations: pendingAssistantConfirmationsByThread(threads, now),
  }), [threads, now]);
}
