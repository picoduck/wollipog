import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useAccessibleMenu } from "./interactions.js";
import { MenuItem, MenuSurface } from "./Menu.js";
import { ToneIcon } from "./Notice.js";
import { useRemovedFocus } from "./useRemovedFocus.js";
import { registerRequestRevealer } from "./requests/request-reveal.js";
import { TERMINAL_NOTICE_RANKS } from "../shells-panel.js";

/**
 * The one notice slot between the transcript and the composer (docs/design-system.md §13.2,
 * Budget and Placement; #1966).
 *
 * A session can hold several problem states at once. Each one is an entry here rather than its own
 * banner, and the slot shows exactly one: the most severe, then the lowest rank. The others wait
 * behind a "+N More" menu in the shown notice's title row. Choosing one there shows it until the set
 * of conditions changes; any change returns the slot to the most severe.
 *
 * ADDING AN ENTRY. Every session notice above the composer belongs here, including the Composer
 * epic's composer errors, attachment notes and queued-message errors: give it a stable `key`, a
 * severity that matches the session's badge tone for the same state, a rank from
 * `SESSION_NOTICE_RANK` (add one there, so the order stays in one table), a one-line Title Case
 * `title` for the menu, and a `render` that returns one `Notice` (or a component built on it) and
 * passes the context's `trailing` to the notice's `trailing` prop, and, for an info entry,
 * `onDismiss` to its `onDismiss` (except Session Archived, which is the way back). A condition that also stops a new message defines its `key`,
 * severity and rank once, beside the composer's reason for it in `SessionDetail`, and the entry
 * spreads them: the composer sorts those reasons with `compareSessionNotices`, so its placeholder
 * names the condition this slot shows first (#2037). The request dock (#2179) takes the slot ahead of
 * every entry while a request is pending: it is the slot's `lead`, not an entry, and the entries
 * wait behind the "+N More" in its card's head line.
 *
 * NOT AN ENTRY. A campaign notice describes an Orchestrator campaign rather than whether this
 * session can take its next turn: Campaign Continuation and Held Children. They stay under the
 * session bar, in that order, and never collapse into "+N More" (§13.2; #2036).
 *
 * THE SESSIONS LIST. The notices above the Sessions list are a second instance of this slot with its
 * own ranks (`SessionsListNotices`, `LIST_NOTICE_RANK`; #2221), so the two share one ranking and one
 * menu.
 *
 * THE SIDE PANEL. A panel tool's notices are a third instance under the panel header
 * (`PanelNoticeSlot`, `PANEL_NOTICE_RANK`; #2856).
 *
 * THE TERMINAL. A terminal's notices are a fourth instance above the terminal, wherever it is placed
 * (`TerminalNoticeSlot`, `TERMINAL_NOTICE_RANK`; #2865).
 */

export type SessionNoticeSeverity = "danger" | "warning" | "info";

/** What the slot hands an entry's `render`. */
export interface SessionNoticeContext {
  /** The "+N More" control, or null when this is the only condition. Pass it to `Notice`'s
   * `trailing` so it sits in the title row. */
  trailing: ReactNode;
  /** Present only for an info entry: hides it for this session until the page reloads. Danger and
   * warning conditions are not dismissible by the slot; an entry with its own dismissal (the failed
   * account switch, a composer error) wires that itself. */
  onDismiss?: () => void;
}

export interface SessionNoticeEntry {
  /** Stable across renders while the condition holds. */
  key: string;
  severity: SessionNoticeSeverity;
  /** The order within a severity, lowest first. Take it from `SESSION_NOTICE_RANK`. */
  rank: number;
  /** One line, Title Case: the menu item that shows this condition. */
  title: string;
  render: (context: SessionNoticeContext) => ReactNode;
}

/** What takes the slot ahead of every entry: the request dock while a request is pending (#2179). */
export interface SessionNoticeLead {
  key: string;
  /** One line, Title Case: its item in "+N More" while the person has chosen a notice instead. */
  title: string;
  /** Its 16px icon in that menu. */
  icon: ReactNode;
  /** The requests it holds. Asked to reveal one while a notice is shown in its place, the slot shows
   * the lead again and passes the request as `revealRequestId`. */
  requestIds: readonly string[];
  /** `concealTrailing` closes the "+N More" menu, for a lead that hides the control it was given
   * (the request dock behind its reading-back strip). The menu is portalled, so hiding its trigger
   * does not hide it. It answers whether the menu was open, so the lead can take the focus the menu
   * may have held. */
  render: (context: { trailing: ReactNode; revealRequestId?: string; concealTrailing: () => boolean }) => ReactNode;
}

/** Every entry's rank, in one table so the order is reviewed in one place (#1966). */
export const SESSION_NOTICE_RANK = {
  disconnectedRunner: 0,
  worktreeMissing: 1,
  historyQuarantine: 2,
  worktreeSetupFailed: 3,
  worktreeSetupConfigInvalid: 4,
  accountSwitchFailed: 5,
  // An approved Location switch waiting for the turn to end, or one that failed (#4138).
  locationSwitch: 5,
  // The provider-HOME lease refusal that stopped the session's last launch (#3240), or, while the
  // session starts, the busy account its launch is waiting for. Never both at once.
  providerHomeRefusal: 6,
  providerHomeWait: 6,
  capacityWait: 6.1,
  archived: 7,
  skillsUnavailable: 8,
  setupSuggestion: 9,
  // The composer's own entries (#2156), after every session condition of the same severity: a failed
  // send or other composer action, an attachment that did not land, and the note that a command keeps
  // the attached images for the next message.
  composerError: 10,
  // A slash command that wasn't sent because it names no command or can't run here (#2176): a
  // warning beside the failed send, since both are about the draft just submitted.
  commandNotSent: 11,
  attachmentError: 12,
  attachmentNote: 13,
  // A copy of an earlier message loaded by Edit as a New Turn, with Discard Edit (#2185).
  editingCopy: 14,
  // An attached image that couldn't be shown (#2177): a warning while the image stays attached.
  attachmentBroken: 15,
  // A queued message whose delivery failed or could not be confirmed (#2178), after the composer's
  // own entries: the draft in hand comes before a message already sent.
  queuedMessageError: 16,
  assistantToolsUnavailable: 5.1,
  assistantSignInNeeded: 5.2,
  assistantTurnFailed: 5.3,
  assistantUsageLimit: 5.4,
  assistantAutomaticTurnsHeld: 5.5,
  assistantMachineOffline: 5.6,
  assistantReconnecting: 6.5,
  assistantBudget: 17,
  assistantLaunchLimit: 18,
  assistantNearBudget: 19,
} as const;

/**
 * The side panel's own ranks (`PanelNoticeSlot`, #2856), one table for every panel tool, so the
 * order of a tool's conditions is reviewed in one place. Each tool adds its entries in its own unit.
 * The panel slot orders by this table alone, whatever the severity (#2861): a machine that is offline
 * explains the errors under it, so it leads them, and a worker's request comes before an inventory
 * that didn't load.
 */
export const PANEL_NOTICE_RANK = {
  runnerOffline: 1,
  loadError: 2,
  attention: 3,
  inventoryError: 4,
  earlierActivityUnloaded: 5,
  ambiguousIdentity: 6,
  olderHistoryTruncated: 8,
  backgroundWorkLost: 9,
  // A handoff hold waiting on work this list has no row for (#3752), just after lost work.
  backgroundWorkUnlisted: 9.5,
  staleAttentionLink: 10,
  // Background Work's recovery deliveries, then its acknowledged blocked results (#2871). Each is a
  // band: the panel orders its own entries (warnings, then turn order, then delivery order) and gives
  // the i-th of n the rank base + i / n, so they stay in that order after every condition above.
  backgroundResult: 11,
  backgroundResultAcknowledged: 12,
} as const;

/**
 * The terminal's own ranks (`TerminalNoticeSlot`, #2865): machine offline, a shell reconnecting, the
 * Agent TUI blocked, the Agent TUI outside tracking, output that may be incomplete, then a failed
 * action. The table lives beside the conditions that use it, in `shells-panel.ts`.
 */
export const TERMINAL_NOTICE_RANK = TERMINAL_NOTICE_RANKS;

const SEVERITY_ORDER: Record<SessionNoticeSeverity, number> = { danger: 0, warning: 1, info: 2 };

/** Most severe first, then the lowest rank; the key breaks a tie so the order is total. */
export function compareSessionNotices(
  a: Pick<SessionNoticeEntry, "key" | "severity" | "rank">,
  b: Pick<SessionNoticeEntry, "key" | "severity" | "rank">,
): number {
  return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.rank - b.rank ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/** The lowest rank first, then the most severe: the side panel's order (`PANEL_NOTICE_RANK`, #2861). */
export function compareNoticesByRank(
  a: Pick<SessionNoticeEntry, "key" | "severity" | "rank">,
  b: Pick<SessionNoticeEntry, "key" | "severity" | "rank">,
): number {
  return a.rank - b.rank || compareSessionNotices(a, b);
}

/** Info dismissals, per session, for the life of the page. Module state rather than component
 * state, so leaving a session and coming back does not bring a dismissed note back. */
const dismissedInfo = new Map<string, ReadonlySet<string>>();
const dismissalListeners = new Set<() => void>();

function subscribeDismissals(listener: () => void): () => void {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

const EMPTY: ReadonlySet<string> = new Set();

function dismissInfo(sessionId: string, key: string): void {
  dismissedInfo.set(sessionId, new Set([...(dismissedInfo.get(sessionId) ?? []), key]));
  for (const listener of [...dismissalListeners]) listener();
}

type NoticeRevealer = (key: string, focus: boolean) => boolean;
const noticeRevealers = new Map<string, NoticeRevealer[]>();

/**
 * Shows one condition in a mounted slot of the session, ahead of any "+N More" choice, and with
 * `focus` moves focus to the slot. It is how a failure that arrived while the side panel hid the
 * chat column comes into view (#2894). A pending request keeps its place: the dock holds an unsent
 * answer only while it is mounted, so the condition waits behind its "+N More" instead (§13.2).
 * False when no slot has the key.
 */
export function revealSessionNotice(sessionId: string, key: string, focus: boolean): boolean {
  return (noticeRevealers.get(sessionId) ?? []).some((revealer) => revealer(key, focus));
}

export function SessionNoticeSlot({
  sessionId, entries, lead, label = "Session Notices", className, menuClassName, order = "severity", onFocusLost, claimRemovedFocus,
}: {
  /** Whose info dismissals these are. The Sessions list's slot passes its own fixed scope. */
  sessionId: string;
  entries: readonly SessionNoticeEntry[];
  /** Shown ahead of every entry, which then wait behind its "+N More". */
  lead?: SessionNoticeLead;
  /** The "+N More" menu's name, Title Case. */
  label?: string;
  className?: string;
  menuClassName?: string;
  /** Which entry shows first: the most severe (the session, list and terminal slots), or the lowest
   * rank (the side panel's, whose one table already orders its severities). */
  order?: "severity" | "rank";
  /** Where focus goes when the slot is gone while a control in it, or its "+N More" menu, held
   * focus: the composer, or the page title when the composer cannot take it. */
  onFocusLost?: () => void;
  /** Asked first when a commit removed the focused control in the slot with its menu closed: the
   * owner moves focus where its own action meant it to go (Background Work's Acknowledge to its
   * turn's heading) and answers true, or answers false to leave the rescue to the slot. */
  claimRemovedFocus?: () => boolean;
}) {
  const dismissed = useSyncExternalStore(
    subscribeDismissals,
    () => dismissedInfo.get(sessionId) ?? EMPTY,
    () => EMPTY,
  );
  const visible = entries
    .filter((entry) => entry.severity !== "info" || !dismissed.has(entry.key))
    .sort(order === "rank" ? compareNoticesByRank : compareSessionNotices);
  type Shown = { lead: SessionNoticeLead } | { entry: SessionNoticeEntry };
  const candidates: Shown[] = [...(lead ? [{ lead }] : []), ...visible.map((entry) => ({ entry }))];
  const keyOf = (candidate: Shown) => "lead" in candidate ? candidate.lead.key : candidate.entry.key;
  // The set of conditions, order-free. A choice from "+N More" holds only while it is unchanged.
  const signature = candidates.map(keyOf).sort().join("\n");
  const [choice, setChoice] = useState<{ key: string; signature: string } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useAccessibleMenu(menuOpen, setMenuOpen, "session-notice-more");
  const focusTrigger = useRef(false);
  const slotRef = useRef<HTMLDivElement>(null);

  const shown = (choice?.signature === signature ? candidates.find((candidate) => keyOf(candidate) === choice.key) : undefined) ??
    candidates[0];
  const rest = candidates.filter((candidate) => candidate !== shown);

  // While a notice holds the lead's place, a control elsewhere asking for one of its requests (the
  // status control, the working line's Review) brings the lead back with that request.
  const [revealRequestId, setRevealRequestId] = useState<string | undefined>(undefined);
  const leadHidden = lead !== undefined && shown !== undefined && !("lead" in shown);
  const leadRequestIds = useRef<readonly string[]>([]);
  leadRequestIds.current = lead?.requestIds ?? [];
  useEffect(() => {
    if (!leadHidden) return;
    return registerRequestRevealer(sessionId, (requestId) => {
      if (!leadRequestIds.current.includes(requestId)) return false;
      setChoice(null);
      setRevealRequestId(requestId);
      return true;
    });
  }, [leadHidden, sessionId]);

  const revealState = useRef({ keys: [] as string[], signature, leadShown: false });
  revealState.current = { keys: candidates.map(keyOf), signature, leadShown: shown !== undefined && "lead" in shown };
  useEffect(() => {
    const revealer: NoticeRevealer = (key, focus) => {
      const { keys, signature: current, leadShown } = revealState.current;
      if (!keys.includes(key)) return false;
      if (!leadShown) flushSync(() => setChoice({ key, signature: current }));
      if (focus) slotRef.current?.focus();
      return true;
    };
    noticeRevealers.set(sessionId, [revealer, ...(noticeRevealers.get(sessionId) ?? [])]);
    return () => {
      const rest = (noticeRevealers.get(sessionId) ?? []).filter((candidate) => candidate !== revealer);
      if (rest.length) noticeRevealers.set(sessionId, rest);
      else noticeRevealers.delete(sessionId);
    };
  }, [sessionId]);

  // The trigger belongs to whichever notice is shown, so after a choice it is a new button. Focus
  // follows it, rather than falling to <body> with the menu.
  useLayoutEffect(() => {
    if (!focusTrigger.current) return;
    focusTrigger.current = false;
    menu.triggerRef.current?.focus();
  });
  // A condition can resolve while its menu is open. The focused item goes with it, and when it was
  // the last one so do the menu and its trigger; focus stays in the slot rather than falling to
  // <body>. Nothing else moves focus here, so a lost focus is ours to restore.
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const doc = slotRef.current?.ownerDocument ?? window.document;
    const focusLost = !doc.activeElement || doc.activeElement === doc.body;
    if (rest.length === 0) {
      setMenuOpen(false);
      if (!focusLost) return;
      // Every condition can resolve in one update, taking the slot itself away.
      const target = slotRef.current?.querySelector<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled)") ??
        slotRef.current;
      if (target) target.focus();
      else onFocusLost?.();
    } else if (focusLost) {
      menu.menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    }
  });
  // With the menu closed, a condition can still resolve under focus: an entry's own action
  // finishing (Unarchive and Restart restoring the session), or a hidden entry resolving and taking
  // the shown notice's "+N More" with it (#2202). Only a focused control the commit removed counts,
  // so a person who clicked away keeps their choice. Focus goes where the owner claims it, else stays
  // in the slot, or with the slot gone goes to `onFocusLost`.
  const removedFocus = useRemovedFocus(slotRef);
  useLayoutEffect(() => {
    if (menuOpen || !removedFocus() || claimRemovedFocus?.()) return;
    const target = slotRef.current?.querySelector<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled)") ??
      slotRef.current;
    if (target) target.focus();
    else onFocusLost?.();
  });

  if (!shown) return null;

  const trailing = rest.length === 0 ? null : (
    <>
      <button
        ref={menu.triggerRef}
        type="button"
        className="btn sm ghost session-notice-more"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menu.menuId : undefined}
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
      >
        +{rest.length} More
      </button>
      {menuOpen && (
        <MenuSurface
          surfaceRef={menu.menuRef}
          anchor={{ trigger: menu.triggerRef }}
          id={menu.menuId}
          label={label}
          className={menuClassName}
          align="end"
          onDismiss={() => menu.close(true)}
          onKeyDown={menu.onMenuKeyDown}
        >
          {rest.map((candidate) => (
            <MenuItem
              key={keyOf(candidate)}
              icon={"lead" in candidate
                ? candidate.lead.icon
                : <span className={`session-notice-tone t-${candidate.entry.severity}`}><ToneIcon tone={candidate.entry.severity} /></span>}
              onClick={() => {
                menu.close(false);
                focusTrigger.current = true;
                setChoice({ key: keyOf(candidate), signature });
              }}
            >
              {"lead" in candidate ? candidate.lead.title : candidate.entry.title}
            </MenuItem>
          ))}
        </MenuSurface>
      )}
    </>
  );

  return (
    <div ref={slotRef} className={className ? `session-notice-slot ${className}` : "session-notice-slot"} data-notice-key={keyOf(shown)} tabIndex={-1}
      data-session-condition-focus>
      {"lead" in shown ? shown.lead.render({ trailing, revealRequestId, concealTrailing: () => {
        setMenuOpen(false);
        return menuOpen;
      } }) : shown.entry.render({
        trailing,
        ...(shown.entry.severity === "info" ? { onDismiss: () => dismissInfo(sessionId, shown.entry.key) } : {}),
      })}
    </div>
  );
}
