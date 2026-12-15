import { useOptionalStoreSelector } from "./store.js";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { RemoteAccessView } from "@wollipog/protocol";
import { ApiError } from "./api.js";
import { useApi } from "./api-context.js";
import { scheduleIdleWork } from "./deferred-load.js";
import { instancePublicOrigin, useInstances } from "./instances-context.js";
import { isDocumentHidden } from "./visible-polling.js";

/** Minimum interval between window-focus rechecks of `/api/remote-access`. */
export const REMOTE_ACCESS_FOCUS_THROTTLE_MS = 30_000;

const RemoteAccessContext = createContext<{ view: RemoteAccessView | null; loading: boolean; update: (view: RemoteAccessView) => void } | null>(null);

function sameRemoteAccessView(a: RemoteAccessView | null, b: RemoteAccessView | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a) as Array<keyof RemoteAccessView>;
  const keysB = Object.keys(b) as Array<keyof RemoteAccessView>;
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) return false;
  }
  return true;
}

/** The result belongs to an API client, so switching instances can never reuse another host's URL. */
export function RemoteAccessProvider({ children }: { children: ReactNode }) {
  const api = useApi();
  const connection = useOptionalStoreSelector((state) => state.conn);
  const snapshotLoaded = useOptionalStoreSelector((state) => state.snapshotLoaded);
  const viewName = useOptionalStoreSelector((state) => state.view.name);
  const hasStore = connection !== undefined;
  const isInboxRoute = viewName === "inbox" || viewName === "board";
  const snapshotLoadedRef = useRef(snapshotLoaded);
  snapshotLoadedRef.current = snapshotLoaded;
  const isInboxRouteRef = useRef(isInboxRoute);
  isInboxRouteRef.current = isInboxRoute;
  const initialTriggerRef = useRef<{ scheduleOrRun: () => void } | null>(null);
  const [loaded, setLoaded] = useState<{ api: typeof api; view: RemoteAccessView | null } | null>(null);

  useEffect(() => {
    let current = true;
    if (connection && connection !== "online") {
      initialTriggerRef.current = null;
      return;
    }
    let inFlight = false;
    let lastFetchAt = -Infinity;
    let fired = false;
    let cancelIdle: (() => void) | null = null;
    const applyView = (nextView: RemoteAccessView | null) => {
      setLoaded((previous) => (previous?.api === api && sameRemoteAccessView(previous.view, nextView)
        ? previous
        : { api, view: nextView }));
    };
    const read = () => {
      if (!current || inFlight) return;
      cancelIdle?.();
      cancelIdle = null;
      fired = true;
      if (!api.remoteAccess) {
        lastFetchAt = Date.now();
        applyView(null);
        return;
      }
      inFlight = true;
      lastFetchAt = Date.now();
      void api.remoteAccess().then((view) => {
        if (current) applyView(view);
      }).catch((error: unknown) => {
        if (current) applyView(error instanceof ApiError && error.status === 404 ? null : {
          canConfigure: false, phase: "unavailable", provider: null, origin: null, canDisable: false, verifiedAt: null,
          message: "The secure address could not be checked. Reconnect and retry.",
        });
      }).finally(() => {
        inFlight = false;
      });
    };
    const scheduleOrRun = () => {
      if (!current || fired) return;
      if (!hasStore || !isInboxRouteRef.current) {
        read();
        return;
      }
      if (!snapshotLoadedRef.current || cancelIdle !== null) return;
      cancelIdle = scheduleIdleWork(() => {
        cancelIdle = null;
        if (!current) return;
        if (isDocumentHidden()) return;
        read();
      });
    };
    const onFocusOrVisible = () => {
      if (!current || isDocumentHidden()) return;
      if (hasStore && isInboxRouteRef.current && !snapshotLoadedRef.current) return;
      if (cancelIdle !== null) return;
      if (inFlight || Date.now() - lastFetchAt < REMOTE_ACCESS_FOCUS_THROTTLE_MS) return;
      read();
    };
    initialTriggerRef.current = { scheduleOrRun };
    scheduleOrRun();
    // Recheck when a tab comes back, throttled so repeated focus/blur never spams the server.
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      current = false;
      cancelIdle?.();
      cancelIdle = null;
      initialTriggerRef.current = null;
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [api, connection, hasStore]);

  useEffect(() => {
    initialTriggerRef.current?.scheduleOrRun();
  }, [isInboxRoute, snapshotLoaded]);

  const update = useCallback((next: RemoteAccessView) => {
    setLoaded((previous) => (previous?.api === api && sameRemoteAccessView(previous.view, next)
      ? previous
      : { api, view: next }));
  }, [api]);
  const view = loaded?.api === api ? loaded.view : null;
  const loading = loaded?.api !== api;
  const value = useMemo(() => ({ view, loading, update }), [view, loading, update]);
  return <RemoteAccessContext.Provider value={value}>{children}</RemoteAccessContext.Provider>;
}

export function useRemoteAccess() { return useContext(RemoteAccessContext); }

/** Remote links use the verified server address; failed managed setup never falls back to HTTP. */
export function useDashboardPublicOrigin(): string | null {
  const instances = useInstances();
  const remote = useRemoteAccess();
  const view = remote?.view;
  if (remote?.loading || view && view.phase !== "ready" && view.phase !== "not_configured") return null;
  if (view?.provider) return view.phase === "ready" ? view.origin : null;
  return instancePublicOrigin(instances);
}
