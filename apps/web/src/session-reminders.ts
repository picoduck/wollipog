import {
  sessionAttentionStatus,
  type BackgroundDeliveryWatchdogState,
  type SessionAttentionStatus,
  type SessionReminderView,
  type SessionView,
} from "@wollipog/protocol";
import { formatReminderInstant, reminderDisplayZone } from "./reminder-schedule.js";
import { inboxSessionsNeedingYou, sortInboxSessions } from "./inbox.js";
import { FIRED_REMINDER_RESULT_REVISION, sessionFollowUp } from "./session-follow-up.js";
import {
  BACKGROUND_DELIVERY_STATUS,
  backgroundDeliveryAccessibleName,
  backgroundDeliveryAttentionDescription,
  shownWatchdogDelivery,
  type BackgroundDeliverySeverity,
} from "./background-delivery-status.js";

export type ReminderInboxMode = "ordinary" | "snoozed";

export type SnoozedAttentionReason =
  | { kind: "session_attention"; label: string; description: string; attention: SessionAttentionStatus }
  | { kind: "failed"; label: "Failed"; description: string }
  | { kind: "orphaned_background_work"; label: "Background Work Lost"; description: string }
  | {
    kind: "background_delivery_watchdog";
    label: string;
    description: string;
    accessibleName: string;
    severity: BackgroundDeliverySeverity;
    watchdogState: BackgroundDeliveryWatchdogState;
  };

/** One canonical explanation for attention that remains visible with a snoozed session. */
export function snoozedSessionAttentionReason(session: SessionView): SnoozedAttentionReason | null {
  // Older or partial snapshots may omit pendingApproval even though current SessionView requires
  // null. `undefined !== null` used to retain an otherwise-idle snoozed session with no reason.
  const attention = sessionAttentionStatus({
    status: session.status,
    pendingApproval: session.pendingApproval ?? null,
    pendingRequestOwners: session.pendingRequestOwners,
    orchestratorCampaign: session.orchestratorCampaign,
  });
  if (attention) {
    return {
      kind: "session_attention",
      label: attention.label,
      description: attention.description,
      attention,
    };
  }
  if (session.status === "failed") {
    return {
      kind: "failed",
      label: "Failed",
      description: "The session failed and requires attention.",
    };
  }
  if (session.backgroundWorkState === "orphaned") {
    return {
      kind: "orphaned_background_work",
      label: "Background Work Lost",
      description: "Managed background work was lost and requires attention.",
    };
  }
  const watchdogState = shownWatchdogDelivery(session.backgroundDeliveries)?.watchdogState;
  if (watchdogState) {
    const status = BACKGROUND_DELIVERY_STATUS[watchdogState];
    return {
      kind: "background_delivery_watchdog",
      label: status.label,
      description: backgroundDeliveryAttentionDescription(watchdogState),
      accessibleName: backgroundDeliveryAccessibleName(watchdogState),
      severity: status.severity,
      watchdogState,
    };
  }
  return null;
}

export function sessionVisibleForReminderMode(
  session: SessionView,
  reminder: SessionReminderView | undefined,
  mode: ReminderInboxMode,
): boolean {
  if (session.archived) return false;
  const pending = reminder?.state === "pending";
  if (mode === "snoozed") return pending;
  return !pending;
}

/** The session as the ordinary inbox ranks it: a fired reminder is the person's own follow-up, so it
 * joins the outstanding results unless the session already asks for more. */
function withDueFollowUp(session: SessionView, reminder: SessionReminderView | undefined): SessionView {
  return reminder?.state === "fired" && sessionFollowUp(session).priority < 2
    ? { ...session, attention: { version: 1 as const, humanActions: session.attention?.humanActions ?? [],
        meaningfulAt: session.attention?.meaningfulAt ?? session.createdAt,
        result: { revision: FIRED_REMINDER_RESULT_REVISION, at: reminder.firedAt ?? session.createdAt, owner: "human" as const },
        acknowledgedRevision: null } } : session;
}

/** What the ordinary Sessions list shows as Needs Your Input and Ready for Review, as flat lists in
 * its order (#5362). Archived and snoozed sessions are in neither, as they are not in that list. */
export function sessionsNeedingYou(
  sessions: Iterable<SessionView>,
  reminders: ReadonlyMap<string, SessionReminderView>,
  pins: ReadonlySet<string> = new Set(),
): { needsInput: SessionView[]; readyForReview: SessionView[] } {
  const live = [...sessions].filter((session) => !session.archived);
  const original = new Map(live.map((session) => [session.id, session]));
  const due = live.filter((session) => sessionVisibleForReminderMode(session, reminders.get(session.id), "ordinary"))
    .map((session) => withDueFollowUp(session, reminders.get(session.id)));
  const { needsInput, readyForReview } = inboxSessionsNeedingYou(due, pins, live);
  const originals = (group: SessionView[]) => group.map((session) => original.get(session.id)!);
  return { needsInput: originals(needsInput), readyForReview: originals(readyForReview) };
}

/** Pins lead both views. Fired reminders join outstanding results in the ordinary inbox;
 * pending reminders in Snoozed sort by wake time within each pin group. */
export function sortSessionsForReminders(
  sessions: readonly SessionView[],
  reminders: ReadonlyMap<string, SessionReminderView>,
  mode: ReminderInboxMode,
  pins: ReadonlySet<string> = new Set(),
  familySessions: readonly SessionView[] = sessions,
  named?: ((sessionId: string) => boolean) | null,
): SessionView[] {
  if (mode === "ordinary") {
    const original = new Map(sessions.map((session) => [session.id, session]));
    const due = sessions.map((session) => withDueFollowUp(session, reminders.get(session.id)));
    return sortInboxSessions(due, pins, familySessions, named).map((session) => original.get(session.id)!);
  }
  return [...sessions].sort((left, right) => {
    const leftPinned = pins.has(left.id);
    const rightPinned = pins.has(right.id);
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
    const leftReminder = reminders.get(left.id);
    const rightReminder = reminders.get(right.id);
    const leftSomeday = leftReminder?.scheduleKind === "someday";
    const rightSomeday = rightReminder?.scheduleKind === "someday";
    if (leftSomeday !== rightSomeday) return leftSomeday ? 1 : -1;
    const leftScheduledFor = leftReminder?.scheduledFor;
    const rightScheduledFor = rightReminder?.scheduledFor;
    if (leftScheduledFor === undefined || rightScheduledFor === undefined) return 0;
    return leftScheduledFor - rightScheduledFor;
  });
}

export function reminderBadgeLabel(reminder: SessionReminderView): string {
  if (reminder.state === "pending") return reminder.scheduleKind === "someday" ? "Someday" : "Snoozed";
  if (reminder.wakeReason !== "scheduled") return "Activity Reminder";
  return "Returned from Snooze";
}

export function reminderBadgeDescription(reminder: SessionReminderView): string {
  if (reminder.scheduleKind === "someday") {
    if (reminder.state === "pending") return "Snoozed Someday with no automatic return time.";
    return "Activity returned this session from a Someday snooze.";
  }
  const instant = formatReminderInstant(reminder.scheduledFor, reminderDisplayZone());
  if (reminder.state === "pending") return `Snoozed until ${instant}.`;
  if (reminder.wakeReason === "scheduled") return `Returned from snooze. Snooze ended ${instant}.`;
  return `Activity reminder scheduled for ${instant}.`;
}

export function reminderMenuActionLabel(reminder?: SessionReminderView): string {
  if (!reminder) return "Snooze…";
  return reminder.state === "fired" ? "Snooze Again…" : "Change Reminder…";
}
