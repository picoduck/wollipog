import React, { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useOptionalStoreSelector } from "../store.js";
import { Notice } from "./Notice.js";
import { Spinner } from "./common.js";

export type StateVariant = "offline" | "loading" | "error" | "empty" | "no-results";

/**
 * Whether the live snapshot can vouch for an empty collection. Before the first snapshot a list is
 * loading; while the socket is down it is offline, even after a snapshot has loaded, because the
 * last-known content may no longer be true. The store retries a dropped socket, so a loaded
 * snapshot with a connection that is only "connecting" is still offline: the retry has not
 * delivered anything new yet. A surface rendered without a store (a harness page or a unit test)
 * has no connection to report and is treated as current.
 */
export function useSnapshotState(): { offline: boolean; loading: boolean } {
  const conn = useOptionalStoreSelector((state) => state.conn);
  const loaded = useOptionalStoreSelector((state) => state.snapshotLoaded);
  if (conn === undefined) return { offline: false, loading: false };
  return {
    offline: conn === "offline" || conn === "unauthorized" || (loaded === true && conn === "connecting"),
    loading: !loaded,
  };
}

/**
 * Whether a snapshot has loaded since this mounted. A reconnect may deliver the sessions in pages, and
 * until the last one `snapshotLoaded` is false again. Projects and machines arrive with the first
 * frame, so a page about them keeps what it shows, and what is half-typed in it, meanwhile.
 */
export function useSnapshotEverLoaded(): boolean {
  const loaded = useOptionalStoreSelector((state) => state.snapshotLoaded) ?? true;
  const [ever, setEver] = useState(loaded);
  if (loaded && !ever) setEver(true);
  return loaded || ever;
}

/** Runs `read` when the connection is back, for what a page reads over HTTP: it may have missed
 * changes. Pull to refresh relies on it too, since it replaces the connection (§15.4). */
export function useOnReconnect(read: () => void): void {
  const conn = useOptionalStoreSelector((state) => state.conn);
  const latest = useRef(read);
  useLayoutEffect(() => { latest.current = read; });
  const previous = useRef(conn);
  /** The connection went away since the last read, or was away when this mounted; a first connection
   * that is still opening did not. */
  const missed = useRef(useSnapshotState().offline);
  useEffect(() => {
    if (conn !== "online") missed.current ||= conn !== "connecting" || previous.current === "online";
    else if (missed.current) {
      missed.current = false;
      latest.current();
    }
    previous.current = conn;
  }, [conn]);
}

export interface StateProps {
  variant?: StateVariant;
  /** A 24px icon, shown on a 40px tile for an empty state. */
  icon?: ReactNode;
  /** Title Case. Loading and offline states are one sentence and take no title. */
  title?: string;
  /** One or two sentences in sentence case. */
  children?: ReactNode;
  /** The next step: at least one action for an empty state (§1.4.5). */
  actions?: ReactNode;
  /** 24px from the top instead of 48px, for states inside panels (§21.4). */
  compact?: boolean;
  /** The state stands in for a whole page or content area, so it is centered in it rather than
   * left-aligned at its edge (§12.1, #3875). States in list columns, detail panes, panels, dialogs
   * and settings surfaces leave this off. */
  pageLevel?: boolean;
  /** Render the title as a heading at this level, for a state that replaced a real heading. A
   * state that stands in for the whole window, with no page header above it, takes level 1. */
  headingLevel?: 1 | 2 | 3 | 4;
  /** The title's id, for a state that owns the page title: the title is then focusable from
   * script, so view-change focus rescue can land on it (`page-title`). */
  titleId?: string;
  /** Raw detail behind a Show Details toggle at the end of the actions, as in `Notice`: not in the
   * DOM until the person opens it. */
  details?: ReactNode;
  /** False when an ancestor is already the live region, so the message is announced once. */
  live?: boolean;
  className?: string;
}

/**
 * Empty, no results, loading, error and offline, in one component (docs/design-system.md §12).
 * Top-aligned, with no bordered card and no success glyph: left-aligned with the content's edge,
 * or centered in the area when `pageLevel` says it replaces a whole page or content area.
 */
export function State({
  variant = "empty",
  icon,
  title,
  children,
  actions,
  compact = false,
  pageLevel = false,
  headingLevel,
  titleId,
  details,
  live: announce = true,
  className,
}: StateProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = `state-details-${useId().replace(/:/g, "")}`;
  if (variant === "error") {
    // §12.4: an error is a danger notice in place of the content, with its recovery as the action
    // and the raw detail behind the notice's own Show Details.
    return (
      <Notice tone="danger" role="alert" title={title} headingLevel={headingLevel} titleId={titleId}
        actions={actions} details={details}
        className={["state-error", compact ? "compact-state" : "", pageLevel ? "page-level" : "", className ?? ""]
          .filter(Boolean).join(" ")}>
        {children}
      </Notice>
    );
  }
  const Title = (headingLevel ? `h${headingLevel}` : "p") as "p" | "h1" | "h2" | "h3" | "h4";
  const hasDetails = details != null && details !== false;
  const live = variant === "loading" || variant === "offline";
  return (
    <div
      className={[
        "state",
        variant === "loading" ? "loading"
          : variant === "offline" ? "offline"
            : variant === "no-results" ? "no-results"
              : "",
        compact ? "compact" : "",
        pageLevel ? "page-level" : "",
        className ?? "",
      ].filter(Boolean).join(" ")}
      role={announce && (live || variant === "no-results") ? "status" : undefined}
      aria-live={announce && live ? "polite" : undefined}
    >
      {variant === "loading" && <Spinner decorative />}
      {icon && variant !== "loading" && <span className="state-icon" aria-hidden="true">{icon}</span>}
      {title && <Title className="state-title" id={titleId} tabIndex={titleId ? -1 : undefined}>{title}</Title>}
      {children != null && children !== false && <div className="state-body">{children}</div>}
      {(actions || hasDetails) && (
        <div className="actions">
          {actions}
          {hasDetails && (
            <button
              type="button"
              className="btn ghost"
              aria-expanded={detailsOpen}
              aria-controls={detailsOpen ? detailsId : undefined}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              {detailsOpen ? "Hide Details" : "Show Details"}
            </button>
          )}
        </div>
      )}
      {hasDetails && detailsOpen && <div className="state-details" id={detailsId}>{details}</div>}
    </div>
  );
}
