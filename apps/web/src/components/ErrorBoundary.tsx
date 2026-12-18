import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { CopyButton } from "./common.js";
import { ErrorIcon, RefreshIcon } from "./Icons.js";
import { Notice } from "./Notice.js";
import { PageHeader } from "./PageHeader.js";
import { State } from "./State.js";

/** How many component-stack frames the details and the copied report carry. */
const COMPONENT_FRAME_COUNT = 3;

/**
 * The text Show Details reveals and Copy Error Details copies: the error message, then the first
 * frames of the component stack. It stays in the person's own browser; nothing is sent anywhere.
 */
export function errorDetailsText(error: unknown, componentStack: string | null | undefined): string {
  const frames = (componentStack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, COMPONENT_FRAME_COUNT);
  return [String(error), ...frames].join("\n");
}

type ErrorBoundaryProps = {
  children: ReactNode;
  /** Navigating elsewhere clears the error: a crash in session A must not stay on session B. */
  resetKey?: string | number;
} & (
  | {
    /** The shell itself: a crash here takes the whole window, header and rail included. */
    scope: "app";
  }
  | {
    scope?: "view";
    /** The destination as a person names it, the subject of the title "{name} Couldn't Be Shown":
     * "Automations", or "This Session" inside a session. */
    name: string;
    /** Inline notice failure: keep the recovery action beside the title and copying in Details. */
    compact?: boolean;
    /** A more specific sentence than the default body, for a view that knows what failed. */
    body?: string;
    /** The route's page header, redrawn above the notice because the crashed route drew its own. */
    pageTitle?: string;
    /** The route's description under that title (`viewDescription`), so the header keeps its height. */
    pageDescription?: string;
    /** Whether the route's header ends in a tab row (`viewHasHeaderTabs`), which the redrawn header
     * reserves for the same reason. */
    pageTabs?: boolean;
    /** The route's container width (`viewPageWidth`), so the redrawn header keeps the route's edge. */
    pageWidth?: "wide" | "full" | "fill" | null;
    /** Keep a failed dialog in its dismissible surface while retaining the standard notice. */
    wrapError?: (notice: ReactNode) => ReactNode;
  }
);

/**
 * Catch render/lifecycle exceptions so one bad component (e.g. a malformed transcript
 * payload crashing a timeline row) degrades to an explanation instead of white-screening the
 * whole dashboard. `resetKey` remounts the subtree when the user navigates elsewhere.
 *
 * Routes draw their own page header (#1801), so a crashed route loses its title with it. With
 * `pageTitle` the notice sits under that title again, with the route's `pageDescription` when it has
 * one, and `#page-title` still exists for the shell's focus rescue. With `pageTabs` the header keeps
 * an empty tab row: the route's tabs are its own state (live counts, session groups, which tabs it
 * offers), so the boundary reserves their height rather than guessing at them.
 *
 * The recovery is Reload, not a retry: re-rendering the same data crashes the same way, while a
 * reload fetches everything again (docs/design-system.md §12.4).
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  // `failed` rather than a null check on `error`: `throw undefined` is still a crash.
  { failed: boolean; error: unknown; componentStack: string | null }
> {
  state = { failed: false, error: undefined as unknown, componentStack: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error, componentStack: null };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    const where = this.props.scope === "app" ? "the app shell" : this.props.name;
    console.error(`[wollipog] render error in ${where}:`, error, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? null });
  }

  componentDidUpdate(prev: { resetKey?: string | number }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, error: undefined, componentStack: null });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const details = errorDetailsText(this.state.error, this.state.componentStack);
    const well = <div className="code-well"><pre>{details}</pre></div>;
    const copy = (className: string) =>
      <CopyButton text={details} label="Copy Error Details" ariaLabel="Copy Error Details" className={className} />;

    if (this.props.scope === "app") {
      return (
        <div className="app-crash" role="alert">
          <State
            pageLevel
            icon={<ErrorIcon />}
            headingLevel={1}
            title="Wollipog Couldn't Show This Screen"
            actions={
              <>
                <button type="button" className="btn primary" onClick={() => window.location.reload()}>
                  Reload Wollipog
                </button>
                {copy("btn")}
              </>
            }
            details={well}
          >
            This screen failed to display. Nothing was changed.
          </State>
        </div>
      );
    }

    const compact = this.props.compact;
    const notice = (
      <Notice
        tone="danger"
        role="alert"
        compact={compact}
        className={compact ? "inline-error" : "view-error"}
        ariaLabel={compact ? this.props.name : undefined}
        title={`${this.props.name} Couldn't Be Shown`}
        actions={
          <>
            <button type="button" className="btn sm primary" onClick={() => window.location.reload()}>
              <RefreshIcon size={14} />
              Reload Page
            </button>
            {!compact && copy("btn sm")}
          </>
        }
        details={compact ? <>{copy("btn sm")}{well}</> : well}
      >
        {this.props.body ?? (compact ? null : "Part of this page failed to display. Nothing was changed.")}
      </Notice>
    );
    if (this.props.wrapError) return this.props.wrapError(notice);
    if (this.props.pageTitle === undefined) return notice;
    return (
      <div className={this.props.pageWidth === "fill" ? "page full fill" : this.props.pageWidth ? `page ${this.props.pageWidth}` : "page"}>
        <PageHeader
          title={this.props.pageTitle}
          description={this.props.pageDescription}
          // Nothing to read or reach: the row only holds the tabs' height.
          tabs={this.props.pageTabs ? <span aria-hidden="true" /> : undefined}
        />
        {notice}
      </div>
    );
  }
}
