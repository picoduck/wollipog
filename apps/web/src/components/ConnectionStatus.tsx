import React, { createContext, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CONTROL_PLANE_HTTP, DEVELOPMENT_BUILD } from "../config.js";
import { useConnectionLost } from "../connection-lost.js";
import { formatCalendarTime, formatClock } from "../format.js";
import { useStoreActions, useStoreSelector } from "../store.js";
import { RefreshIcon } from "./Icons.js";

/**
 * The connection status line (docs/design-system.md §12.5): what the connection is doing, said in
 * the page's own title rather than in a banner, so nothing on the page moves. The shell owns one
 * status and announces it; every header draws `ConnectionLine` with its title and `TryNowButton`
 * with its actions.
 */

/** A shorter loss is never shown: most drops are over before anyone could read about them. */
export const RECONNECTING_AFTER_MS = 2_000;
/** From here the loss is worth a time and a way to act. */
export const OFFLINE_AFTER_MS = 10_000;
const FAILED_MS = 2_500;
/** Matches `connection-line-leave`'s delay plus its duration in styles.css. */
const RESTORED_MS = 2_000;

export type ConnectionPhase = "idle" | "reconnecting" | "offline" | "connecting" | "failed" | "restored";

export interface ConnectionStatus {
  phase: ConnectionPhase;
  /** The line's words. The second part, if any, is dropped first where the header is narrow. */
  text: readonly string[];
  /** What a screen reader hears: each change of state once. */
  announcement: string;
  /** The line's tooltip: what a developer needs, in a development build only. */
  hint?: string;
  /** Starts an attempt now, or adopts the one already opening; false when there is nothing to retry. */
  tryNow: () => boolean;
}

const IDLE: ConnectionStatus = { phase: "idle", text: [], announcement: "", tryNow: () => false };
const ConnectionStatusContext = createContext<ConnectionStatus>(IDLE);
export const ConnectionStatusProvider = ConnectionStatusContext.Provider;
export const useConnectionStatus = () => useContext(ConnectionStatusContext);

function statusText(phase: ConnectionPhase, since: number): string[] {
  switch (phase) {
    case "idle": return [];
    case "reconnecting": return ["Reconnecting…"];
    case "connecting": return ["Connecting…"];
    case "failed": return ["Still can't connect"];
    case "restored": return ["Connected"];
    case "offline": {
      const today = new Date(since).toDateString() === new Date(Date.now()).toDateString();
      return ["Offline", `since ${today ? formatClock(since) : formatCalendarTime(since).replace("Yesterday", "yesterday")}`];
    }
  }
}

/** The shell's one status, read from the store's connection. */
export function useConnectionStatusSource({
  enabled,
  developmentBuild = DEVELOPMENT_BUILD,
  controlPlaneOrigin = CONTROL_PLANE_HTTP,
}: {
  /** False while a banner that needs more than a retry (pairing, a remote instance) says it instead. */
  enabled: boolean;
  developmentBuild?: boolean;
  controlPlaneOrigin?: string;
}): ConnectionStatus {
  const conn = useStoreSelector((state) => state.conn);
  const { reconnectNow } = useStoreActions();
  const lost = useConnectionLost(conn) && enabled;
  const [since, setSince] = useState(0);
  const [stage, setStage] = useState<"hidden" | "reconnecting" | "offline">("hidden");
  const [attempt, setAttempt] = useState<"open" | "failed" | null>(null);
  /** An attempt was made from "Offline since…", so going back to it is not news. */
  const [tried, setTried] = useState(false);
  /** The line has been on screen in this outage, so its end is worth a word. */
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!lost) return;
    setShown(false);
    setSince(Date.now());
    const reconnecting = window.setTimeout(() => {
      setShown(true);
      setStage("reconnecting");
    }, RECONNECTING_AFTER_MS);
    const offline = window.setTimeout(() => setStage("offline"), OFFLINE_AFTER_MS);
    return () => {
      window.clearTimeout(reconnecting);
      window.clearTimeout(offline);
      setStage("hidden");
      setAttempt(null);
      setTried(false);
    };
  }, [lost]);

  useEffect(() => {
    if (conn !== "online" || !shown) return;
    const timer = window.setTimeout(() => setShown(false), RESTORED_MS);
    return () => window.clearTimeout(timer);
  }, [conn, shown]);

  useEffect(() => {
    if (attempt === "open" && (conn === "offline" || conn === "unauthorized")) setAttempt("failed");
  }, [attempt, conn]);
  useEffect(() => {
    if (attempt !== "failed") return;
    const timer = window.setTimeout(() => setAttempt(null), FAILED_MS);
    return () => window.clearTimeout(timer);
  }, [attempt]);

  const tryNow = useCallback(() => {
    if (!reconnectNow()) return false;
    setAttempt("open");
    if (stage === "offline") setTried(true);
    return true;
  }, [reconnectNow, stage]);

  const phase: ConnectionPhase = !lost ? (shown && conn === "online" ? "restored" : "idle")
    : stage === "hidden" ? "idle"
    : stage === "reconnecting" ? "reconnecting"
    : attempt === "open" ? "connecting"
    : attempt === "failed" ? "failed"
    : "offline";
  const hint = developmentBuild && phase !== "idle" && phase !== "restored"
    ? `Nothing answers at ${controlPlaneOrigin}. Start it (for the local stack, run pnpm dev) and the page reconnects on its own.`
    : undefined;
  return useMemo(() => {
    const text = statusText(phase, since);
    return { phase, text, hint, tryNow, announcement: phase === "offline" && tried ? "" : text.join(" ") };
  }, [phase, since, hint, tryNow, tried]);
}

/** The status in a header, beside its title or under it on phones. Nothing while all is well. */
export function ConnectionLine() {
  const { phase, text, hint } = useConnectionStatus();
  if (phase === "idle") return null;
  return (
    <span className="connection-line" data-phase={phase} title={hint}>
      {text.map((part, index) => <Fragment key={part}>{index > 0 && " "}<span>{part}</span></Fragment>)}
    </span>
  );
}

/** Whether headers offer Try Now: once the connection has been lost for a while. */
export function useTryNowOffered(): boolean {
  const { phase } = useConnectionStatus();
  return phase === "offline" || phase === "connecting" || phase === "failed";
}

/** Try Now, the first of a header's actions while it is offered. */
export function TryNowButton({ small = false }: { small?: boolean }) {
  return useTryNowOffered() ? <TryNow small={small} /> : null;
}

function TryNow({ small }: { small: boolean }) {
  const { phase, tryNow } = useConnectionStatus();
  const ref = useRef<HTMLButtonElement>(null);
  // It leaves when the connection returns. Focus it still holds then goes to the page title (§16.1).
  useLayoutEffect(() => {
    const button = ref.current;
    return () => {
      const doc = button?.ownerDocument;
      if (doc && doc.activeElement === button) doc.getElementById("page-title")?.focus();
    };
  }, []);
  const busy = phase === "connecting";
  return (
    <button
      ref={ref}
      type="button"
      className={`icon-btn${small ? " sm" : ""} connection-try-now`}
      title="Try Now"
      aria-label="Try Now"
      // aria-disabled rather than disabled keeps keyboard focus on the button through the attempt.
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={() => { if (!busy) tryNow(); }}
    >
      <RefreshIcon />
    </button>
  );
}
