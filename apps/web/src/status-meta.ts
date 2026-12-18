import { reviewInterruption, sessionFollowUp, workingReviews } from "./session-follow-up.js";
import { sessionCampaignRequests } from "@wollipog/protocol";
/**
 * The one status vocabulary (docs/design-system.md §11.2).
 *
 * Every status the app shows gets its label, tone and pulse from here, so one condition carries one
 * name on every surface. Before this map each panel kept its own label table, so lost work carried
 * three different names depending on where it was shown, and an offline worker a fourth. Labels are
 * Title Case in the copy; the `.status` recipe never transforms them.
 *
 * Keys are the wire values wherever a wire value exists, so callers pass the value they hold.
 * Values that have no wire form (a Stop waiting for an offline runner, a quarantined session) are
 * derived by the caller and named here.
 */

import {
  isTerminal,
  sessionAttentionBreakdown,
  sessionAttentionStatus,
  type ArchiveOperationView,
  type ArchiveStatus,
  type BackgroundDeliveryView,
  type SessionAttentionKind,
  type SessionStatus,
  type SessionView,
  type StopOperationView,
} from "@wollipog/protocol";
import { ACKNOWLEDGE_BLOCKED_RESULT_EFFECT, BACKGROUND_DELIVERY_STATUS, backgroundDeliveryNeedsYou, shownWatchdogDelivery } from "./background-delivery-status.js";
import { sessionWaitConditions, type SessionWaitCondition } from "./session-wait-status.js";

export type StatusTone = "info" | "success" | "warning" | "danger" | "neutral" | "review";

export interface StatusMeta {
  label: string;
  tone: StatusTone;
  /** The dot pulses. Only work that is actively progressing pulses (§11.1). */
  pulse: boolean;
  /** A hollow dot: the state is not known to be current, because its source is offline. */
  hollow?: boolean;
  /** Other words a search should match for this value, such as the server's own labels. */
  aliases?: readonly string[];
}

type Entry = Omit<StatusMeta, "pulse"> & { pulse?: boolean };

const neutral = (label: string, extra: Partial<Entry> = {}): Entry => ({ label, tone: "neutral", ...extra });
const info = (label: string, extra: Partial<Entry> = {}): Entry => ({ label, tone: "info", ...extra });
const success = (label: string, extra: Partial<Entry> = {}): Entry => ({ label, tone: "success", ...extra });
const warning = (label: string, extra: Partial<Entry> = {}): Entry => ({ label, tone: "warning", ...extra });
const danger = (label: string, extra: Partial<Entry> = {}): Entry => ({ label, tone: "danger", ...extra });

const VOCABULARY = {
  /** What the session needs from the user. Attention outranks lifecycle on every surface. */
  attention: {
    approval_required: warning("Approval Required"),
    answer_required: warning("Answer Required"),
    authentication_required: warning("Authentication Required"),
    account_required: warning("Account Required"),
    input_required: warning("Needs Your Input"),
    recovery_required: danger("Recovery Required"),
  },
  /** Session lifecycle, including the Stop and quarantine states derived beside it. */
  session: {
    queued: neutral("Queued"),
    starting: info("Starting", { pulse: true }),
    running: info("Running", { pulse: true }),
    stopping: info("Stopping", { pulse: true }),
    input_required: warning("Awaiting Input", { aliases: ["Input Required"] }),
    idle: neutral("Awaiting Prompt", { aliases: ["Idle"] }),
    children_working: info("Children Working", { pulse: true }),
    children_pending: neutral("Child Work Pending"),
    ready_for_review: { label: "Ready for Review", tone: "review" },
    review_active: info("Review in Progress"),
    review_pending: info("Review Result Pending"),
    review_failed: warning("Failed Review Pending"),
    review_blocked: warning("Review Blocked"),
    review_canceled: neutral("Review Canceled"),
    /** A Full Control campaign's verified normal completion: informational, not review work (#2940). */
    campaign_complete: success("Campaign Complete"),
    /** An at-rest Full Control root whose campaign continues automatically: informational, not
     * review work or a prompt the person owes (#2938). No pulse, so it never reads as Running. */
    campaign_active: info("Campaign Active"),
    /** A finished campaign with housekeeping left, such as a merged branch still on the remote
     * (#4146): it reads as complete, with an informational tone. Campaign Status lists each item. */
    campaign_needs_cleanup: info("Complete, Needs Cleanup"),
    /** An idle campaign with undelivered work and nothing scheduled to wake anyone (#4146). Derived
     * from facts, never from elapsed time; it needs a person. */
    campaign_stuck: warning("Campaign Stuck"),
    campaign_paused: info("Paused"),
    failed: danger("Failed"),
    completed: success("Completed"),
    stopped: neutral("Stopped"),
    archived: neutral("Archived"),
    snoozed: neutral("Snoozed"),
    quarantined: danger("Quarantined"),
    /** The Stop is being delivered to a connected runner. */
    stop_pending: info("Stop Pending", { pulse: true }),
    /** The Stop is still pending, but its runner is offline: nothing is progressing until it
     * reconnects, and runtime capacity may still be held (#208). */
    stop_waiting_for_runner: neutral("Stop Waiting for Runner"),
    stop_failed: danger("Stop Failed"),
  },
  /** Machines, control-plane instances and paired devices. */
  machine: {
    online: success("Online"),
    connecting: info("Connecting"),
    offline: neutral("Offline", { hollow: true }),
    saved: neutral("Saved"),
    bootstrapping: info("Bootstrapping", { pulse: true }),
    deploying: info("Deploying Runner", { pulse: true }),
    update_required: warning("Update Required"),
    /** A Registry agent on the machine waits for its exact launch to be approved. */
    approval_required: warning("Approval Required"),
    sign_in_required: warning("Sign-In Required"),
    pairing_required: warning("Pairing Required"),
    unreachable: danger("Unreachable"),
    error: danger("Error"),
    failed: danger("Failed"),
  },
  /** A project location's reachability on its machine. */
  project_location: {
    available: success("Available"),
    runner_offline: warning("Runner Offline"),
    workspace_missing: warning("Workspace Missing"),
    runner_removed: danger("Runner Removed"),
  },
  /** One skill deployed to one machine. */
  skill: {
    linked: success("Linked"),
    pending: neutral("Pending"),
    edited: warning("Edited"),
    /** A Git or built-in update waits for review before it becomes the library's version. */
    update_held: warning("Update Held"),
    conflict: warning("Conflict"),
    error: danger("Error"),
    offline: neutral("Offline", { hollow: true }),
  },
  /** Automations; their runs are `automation_run`, their outbound event subscriptions `subscription`. */
  automation: {
    enabled: success("Enabled"),
    paused: neutral("Paused"),
    running: info("Running", { pulse: true }),
    failed: danger("Failed"),
    target_unavailable: warning("Target Unavailable"),
    /** The automation page's badge when its latest run failed (#2968): attention outranks Enabled
     * or Paused. */
    last_run_failed: danger("Last Run Failed"),
    last_run_ceiling_paused: warning("Last Run Paused"),
  },
  /** An outbound event subscription's one badge (#2973): Delivery Failed when its latest delivery
   * failed, including a pause the failures caused. */
  subscription: {
    active: success("Active"),
    paused: neutral("Paused"),
    delivery_failed: danger("Delivery Failed"),
  },
  /** One outbound event delivery's result (#2973). A failure's badge reads the failure in words
   * ("HTTP 500", "Connection Refused") in place of this label. */
  outbound_delivery: {
    pending: neutral("Pending"),
    sending: info("Sending", { pulse: true }),
    delivered: success("Delivered"),
    failed: danger("Failed"),
    dropped: neutral("Dropped"),
  },
  /** One run of an automation, by its wire status: the page's Last Run fact (#2968) and its Run
   * History and Run Details (#2970). Expired is a warning: no machine ran it before its time ran out.
   * Ceiling Paused means runner governance cancelled work that may have produced output. */
  automation_run: {
    dispatching: info("Starting", { pulse: true }),
    running: info("Running", { pulse: true }),
    succeeded: success("Succeeded"),
    failed: danger("Failed"),
    skipped: neutral("Skipped"),
    expired: warning("Expired"),
    ceiling_paused: warning("Ceiling Paused"),
  },
  /** One step of an automation run, by its runner command's wire state (#2970): Run Details' Steps.
   * `superseded` has no wire form: a command a retry replaced, whose replacement carries the result. */
  automation_step: {
    staged: neutral("Queued"),
    pending: neutral("Queued"),
    sent: info("Sent"),
    accepted: info("Accepted"),
    started: info("Running", { pulse: true }),
    completed: success("Done"),
    rejected: danger("Failed"),
    uncertain: warning("Unconfirmed"),
    superseded: neutral("Retried"),
  },
  tool: {
    pending: neutral("Pending"),
    running: info("Running", { pulse: true }),
    completed: success("Completed"),
    failed: danger("Failed"),
  },
  /** The rollup chip on a session family. Its visible label carries the count. */
  family: {
    awaiting_input: warning("Awaiting Input"),
    idle: neutral("Idle"),
  },
  /** A subagent, worker or managed background job. A worker that waits on the user takes the
   * attention word and an idle member session the session word (`workerStatusMeta`, #2857), so this
   * domain has no Working, Waiting or Input Required. */
  job: {
    queued: neutral("Queued"),
    starting: info("Starting", { pulse: true }),
    running: info("Running", { pulse: true }),
    completed: success("Completed"),
    failed: danger("Failed"),
    canceled: neutral("Canceled"),
    killed: danger("Killed"),
    stopped: neutral("Stopped"),
    interrupted: neutral("Interrupted"),
    unverified: neutral("Unverified", { hollow: true }),
    lost: danger("Lost"),
    result_missing: warning("Result Missing"),
    unknown: neutral("Unknown"),
  },
  /**
   * A Background Work turn group (#2858): where the result of the jobs one turn started stands.
   * Waiting and Finished carry their counts in the label ("Waiting for 2 Jobs", "1 of 2 Finished";
   * `backgroundJobGroupBadge`). Rendered as the inline badge on the group's heading.
   */
  jobGroup: {
    waiting: info("Waiting for Jobs"),
    finished: neutral("Finished"),
    returning: neutral("Follow-Up Pending"),
    returned: success("Result Returned"),
    result_missing: warning("Result Missing"),
    missing_acknowledged: neutral("Missing Result Acknowledged"),
    retry_exhausted: warning("Retry Exhausted"),
    retry_exhaustion_acknowledged: neutral("Retry Exhaustion Acknowledged"),
    unverified: neutral("Unverified", { hollow: true }),
  },
  /** A session's aggregate background work, as its header shows it. */
  background_work: {
    running: info("Waiting on External Job", { pulse: true }),
    continuation_pending: neutral("Follow-Up Pending"),
    follow_up_queued: neutral("Follow-Up Queued"),
    follow_up_blocked: warning("Follow-Up Blocked"),
    orphaned: danger("Background Work Lost"),
  },
  /**
   * A message the user sent that the agent has not taken yet: the transcript's pending bubbles
   * and the composer's queue. Keys are the wire `PendingPromptState` values, plus the states the
   * queue derives (Pending Delivery, Steering…, Held) and the two failure readings (Not Sent,
   * Canceled).
   */
  queuedMessage: {
    pending: neutral("Pending"),
    sent: info("Sending", { pulse: true }),
    accepted: info("Accepted"),
    queued: neutral("Queued"),
    started: info("Starting", { pulse: true }),
    pending_delivery: info("Pending Delivery"),
    steering: info("Steering…", { pulse: true }),
    held: warning("Held"),
    uncertain: warning("Delivery Uncertain"),
    failed: danger("Delivery Failed"),
    not_sent: danger("Not Sent"),
    cancelled: neutral("Canceled"),
  },
  /** What happened to a message after it was sent: the one receipt line under its row in the
   * transcript (#2171). Sending has no badge (a spinner and the word), so it does not pulse here. */
  messageReceipt: {
    sending: info("Sending"),
    queued: neutral("Queued"),
    delivered: success("Delivered"),
    steered: success("Steered the Current Turn"),
    uncertain: warning("Delivery Uncertain"),
    failed: danger("Delivery Failed"),
    not_sent: danger("Not Sent"),
    not_accepted: danger("Not Accepted"),
    rejected: danger("Rejected"),
    rename_failed: danger("Rename Failed"),
    cancelled: neutral("Canceled"),
    dismissed: neutral("Dismissed"),
  },
  /** Delivery receipts: a background result returning, or a push notification. */
  delivery: {
    delivered: success("Delivered"),
    delivery_failed: danger("Delivery Failed"),
    pending: neutral("Delivery Pending"),
  },
  /** A pull request's check rollup, badged in Review's summary only when it needs attention (#2846);
   * passing checks are not a status worth a chip. */
  checks: {
    failing: danger("Checks Failing"),
    pending: info("Checks Running", { pulse: true }),
  },
  /** A cross-model review in Review's Cross-Model Reviews (#3369): where it is, then its verdict once
   * it ends. Only a valid report votes; Stale is a separate fact, not one of these. */
  reviewRun: {
    requested: neutral("Requested"),
    running: info("Reviewing", { pulse: true }),
    upvote: success("Upvote"),
    downvote: warning("Downvote"),
    /** Completed on a runner that does not check reports against the review contract. */
    unvalidated: neutral("Not Validated"),
    invalid: danger("Invalid"),
    failed: danger("Failed"),
    canceled: neutral("Canceled"),
  },
  /** Where a pull request's cross-model review run stands, from its newest review (#3369): the
   * Cross-Model Reviews section's summary. An attempt that did not vote keeps its reviewRun state. */
  reviewPhase: {
    requested: neutral("Review Requested"),
    reviewing: info("Reviewing", { pulse: true }),
    re_reviewing: info("Re-Reviewing", { pulse: true }),
    delivering: info("Delivering Findings"),
    fixing: warning("Fixing"),
    settled: success("Settled"),
  },
  /** A background result's push notification receipt. */
  notification: {
    pending: neutral("Push Pending"),
    retry: neutral("Push Retry Pending"),
    service_accepted: success("Push Service Accepted"),
    shown: success("Notification Displayed"),
    clicked: success("Notification Clicked"),
    permanent_failure: danger("Push Failed"),
    expired: danger("Push Expired"),
  },
  /**
   * How a request ended, in the past tense (#2204): the outcome word of every Decision Record (a
   * permission, a governance decision, an automated review) and of the answered-question row. Never
   * a provider's option id.
   */
  requestDecision: {
    allowed: success("Allowed"),
    answered: success("Answered"),
    answered_by_policy: success("Answered by Policy"),
    answered_by_parent: success("Answered by Parent"),
    /** A sign-in request the runner settled itself when the account recovered. */
    rechecked_automatically: success("Rechecked Automatically"),
    rejected: neutral("Rejected"),
    dismissed: neutral("Dismissed"),
    dismissed_by_parent: neutral("Dismissed by Parent"),
    /** The request was cancelled, or the approval aborted before it could finish. */
    ended_early: neutral("Ended Early"),
    replaced: neutral("Replaced"),
    expired: neutral("Expired"),
    provider_resolved: neutral("Resolved by Provider"),
    another_account_selected: neutral("Another Account Selected"),
    /** An automated reviewer handed the request to a person. */
    escalated: neutral("Escalated"),
    /** A chosen option whose kind says neither allow nor reject. */
    resolved: neutral("Resolved"),
    /** Denied by a policy, or fail-closed by Wollipog. */
    blocked: danger("Blocked"),
    timed_out: warning("Timed Out"),
  },
  /** A workflow gate, a run decision, and the run itself. */
  workflow: {
    awaiting_decision: warning("Awaiting Decision"),
    approved: success("Approved"),
    rejected: neutral("Rejected"),
    queued: neutral("Queued"),
    running: info("Running", { pulse: true }),
    waiting_gate: warning("Awaiting Decision"),
    succeeded: success("Succeeded"),
    failed: danger("Failed"),
    stopped: neutral("Stopped"),
  },
  /** A Wollipog Assistant thread (#4664). Needs You is a confirmation or approval waiting in it. */
  assistantThread: {
    working: info("Working", { pulse: true }),
    needs_you: warning("Needs You"),
    done: success("Done"),
    archived: neutral("Archived"),
  },
  assistantThreadHealth: {
    tools_unavailable: danger("Tools Unavailable"),
    sign_in_needed: danger("Sign In Needed"),
    turn_failed: danger("Turn Failed"),
    turn_rejected: danger("Turn Rejected"),
    usage_limit: warning("Usage Limit"),
    automatic_turns_held: warning("Automatic Turns Held"),
    machine_offline: warning("Machine Offline"),
    reconnecting: info("Reconnecting"),
  },
  assistantThreadSpending: {
    near_budget: warning("Near Budget"),
    budget_used_up: warning("Budget Used Up"),
    budget_committed: warning("Budget Committed"),
    over_budget: danger("Over Budget"),
    launch_limit: warning("Launch Limit Reached"),
    launch_paused: warning("Launches Paused"),
  },
  /** One work item in an issue campaign's ledger (Campaign Status, #2417). */
  campaignWork: {
    planned: neutral("Planned"),
    queued: neutral("Queued"),
    running: info("Running", { pulse: true }),
    waiting: warning("Waiting"),
    blocked: danger("Blocked"),
    delivered: success("Delivered"),
    cancelled: neutral("Canceled"),
    removed: neutral("Scope Removed"),
  },
  /** An organization member's account (People & Devices). */
  member: {
    active: success("Active"),
    // An exception, not an alarm: a suspended person is listed neutral with a hollow dot (#2997).
    suspended: neutral("Suspended", { hollow: true }),
  },
  provider_account: {
    signed_in: success("Signed In"),
    sign_in_required: warning("Sign-In Required"),
    /** A sign-in for the account is running on the machine (#2995). */
    signing_in: info("Signing In", { pulse: true }),
    signed_out: neutral("Signed Out"),
    /** The machine could not confirm the account's sign-in; using it rechecks first (#2208). */
    status_unknown: neutral("Status Unknown"),
    /** A new account's sign-in ended because the account is already on the machine (#2996). */
    not_added: neutral("Not Added", { hollow: true }),
  },
  /** A terminal tab's shell (#2864). A running shell carries no status; its tab is the fact. */
  shell: {
    exited: neutral("Exited"),
    reconnecting: info("Reconnecting"),
  },
  /** A transcript share link (Share Transcript, #2148). */
  share: {
    active: success("Active"),
    expired: neutral("Expired"),
    revoked: neutral("Revoked"),
  },
  /** A provider's subscription usage. */
  usage: {
    available: success("Available"),
    /** Less than a quarter of a usage window is left. */
    approaching_limit: warning("Approaching Limit"),
    /** The provider warned while plenty is left: the window is being used faster than it elapses. */
    on_pace_to_run_out: warning("On Pace to Run Out"),
    /** The provider warned about a window that reports no percentage. */
    usage_warning: warning("Usage Warning"),
    temporarily_unavailable: danger("Temporarily Unavailable"),
    exhausted: danger("Exhausted"),
    limit_reached: danger("Limit Reached"),
    stale: warning("Last Known — Stale"),
    unsupported: neutral("Unsupported"),
    sign_in_required: warning("Sign-In Required"),
    not_applicable: neutral("Not Applicable"),
  },
  /** A person's spend today against the organization's daily budget (Usage and Cost's By Person).
   * Only a reached budget carries a badge; below it the meter says how much is left. */
  usageBudget: {
    reached: warning("Budget Reached"),
  },
  /** One coding agent on a machine, by `agentStatus()` (#2990): the machine's agent rows, Agent
   * Details and Set Up This Machine. Ready renders as the inline badge. */
  agent: {
    ready: success("Ready"),
    not_installed: neutral("Not Installed", { hollow: true }),
    sign_in_required: warning("Sign-In Required"),
    update_required: warning("Update Required"),
    approval_required: warning("Approval Required"),
    unavailable: danger("Unavailable"),
    /** A ready agent on a machine that is not online: its last report, not a current one. */
    ready_when_last_seen: neutral("Ready When Last Seen", { hollow: true }),
  },
  /** Google Antigravity setup on a machine (#4780), by `antigravitySetupPresentation()`. */
  antigravitySetup: {
    checking: info("Checking", { pulse: true }),
    installing: info("Installing", { pulse: true }),
    updating: info("Updating", { pulse: true }),
    missing_runtime: neutral("Not Installed", { hollow: true }),
    unsupported: neutral("Not Available"),
    update_runner: warning("Update Runner"),
    sign_in_required: warning("Sign-In Required"),
    signing_in: info("Signing In", { pulse: true }),
    verification_failed: danger("Check Failed"),
    ready: success("Ready"),
  },
  /** A failed managed Google Antigravity install or update (#4780), beside the setup's own status. */
  antigravityInstall: {
    install_failed: danger("Install Failed"),
    update_failed: danger("Update Failed"),
  },
} as const satisfies Record<string, Record<string, Entry>>;

export type StatusDomain = keyof typeof VOCABULARY;
export type StatusValue<D extends StatusDomain> = keyof (typeof VOCABULARY)[D] & string;

const UNAVAILABLE: StatusMeta = { label: "Status Unavailable", tone: "neutral", pulse: false };

/** The label, tone and pulse for one value of one status domain. An unknown value (a newer server's
 * state this client does not know) reads "Status Unavailable" rather than its raw enum. */
export function statusMeta<D extends StatusDomain>(domain: D, value: StatusValue<D>): StatusMeta;
export function statusMeta(domain: StatusDomain, value: string): StatusMeta;
export function statusMeta(domain: StatusDomain, value: string): StatusMeta {
  const table = VOCABULARY[domain] as Record<string, Entry>;
  if (!Object.hasOwn(table, value)) return UNAVAILABLE;
  const entry = table[value]!;
  return { ...entry, pulse: entry.pulse ?? false };
}

/** A tool call's wire status on the tool vocabulary: providers report a running call as
 * `in_progress`. */
export function toolStatusMeta(status: string): StatusMeta {
  return statusMeta("tool", status === "in_progress" ? "running" : status);
}

/** Every value of a domain, in vocabulary order. */
export function statusValues<D extends StatusDomain>(domain: D): StatusValue<D>[] {
  return Object.keys(VOCABULARY[domain]) as StatusValue<D>[];
}

/**
 * The lifecycle a session's badge shows. A Stop operation outranks the provider lifecycle it is
 * stopping; a quarantined conversation outranks "Awaiting Prompt".
 *
 * A pending Stop whose runner is offline is not being delivered: the operation stays pending (so
 * runtime capacity may still be held) but nothing is progressing until the runner reconnects, so it
 * reads "Stop Waiting for Runner" without a pulse rather than the pulsing "Stop Pending" (#208).
 * `runnerOnline` defaults to true so a surface that cannot see the runner keeps the conservative
 * delivery wording.
 */
export function sessionLifecycleMeta(
  status: SessionStatus,
  options: {
    archiveStatus?: ArchiveStatus;
    archiveOperation?: ArchiveOperationView;
    stopOperation?: StopOperationView;
    historyQuarantine?: SessionView["historyQuarantine"];
    runnerOnline?: boolean;
  } = {},
): StatusMeta {
  const operation = options.stopOperation ?? options.archiveOperation;
  const operationStatus = operation?.status ?? options.archiveStatus;
  if (operationStatus === "stop_pending") {
    return statusMeta("session", options.runnerOnline === false ? "stop_waiting_for_runner" : "stop_pending");
  }
  if (operationStatus === "stop_failed") return statusMeta("session", "stop_failed");
  return quarantinedStatusMeta(status, options.historyQuarantine) ?? statusMeta("session", status);
}

/**
 * An archived session that has stopped, with no Stop in progress or failed: the Session bar's
 * lifecycle reads Archived and the notice slot offers Unarchive (#2202). A Stop Pending or Stop
 * Failed archive keeps that status and its Stop recovery. An archived session that is still running
 * (an older control plane archived without stopping it) keeps its lifecycle, since Archived would
 * hide the running agent.
 */
export function sessionArchivedAtRest(
  session: Pick<SessionView, "status"> &
    Partial<Pick<SessionView, "archived" | "archiveStatus" | "archiveOperation" | "stopOperation">>,
): boolean {
  if (!session.archived || !isTerminal(session.status)) return false;
  const operationStatus = (session.stopOperation ?? session.archiveOperation)?.status ?? session.archiveStatus;
  return operationStatus !== "stop_pending" && operationStatus !== "stop_failed";
}

/** A quarantined conversation is idle only in the sense that nothing is running. It can never
 * accept another prompt, so "Awaiting Prompt" would invite exactly the retry that cannot work. */
export function quarantinedStatusMeta(
  status: SessionStatus,
  historyQuarantine: SessionView["historyQuarantine"],
): StatusMeta | null {
  if (!historyQuarantine || status === "completed" || status === "failed" || status === "stopped") return null;
  return statusMeta("session", "quarantined");
}

/** What one condition of a session is, so a surface can attach the action that resolves it. */
export type SessionConditionKind =
  /** One attention kind (`sessionAttentionBreakdown()`): a request the person answers. */
  | "attention"
  /** Human-owned requests of child sessions, campaign and descendant alike, listed in the Requests
   * panel (#2206). The Orchestrator's own share is counted only inside that panel. */
  | "child_requests"
  /** The session's aggregate background work: Lost, Waiting on External Job, Continuation Pending. */
  | "background_work"
  /** A background result that has not come back to the conversation. */
  | "background_delivery"
  | "managed_review"
  /** The session's machine is offline. */
  | "disconnected"
  | "agent_control_refused"
  /** Live workers. */
  | "workers"
  /** Why a queued session is waiting: capacity, or a worktree or account handoff; or that a starting
   * session is waiting for its busy provider account. */
  | "queue_reason"
  /** The runner is relaunching the session in the worktree it switched to (#3810). */
  | "worktree_switch"
  /** A wait the session is deliberately in (#1280, #4249): a wait_session or wait_pull_request
   * call, healthy or Stalled by its liveness contract, or a parked merge-queue watch. */
  | "session_wait"
  /** An at-rest Full Control root's campaign state in its session header (#2938): Campaign Active,
   * Campaign Complete, Complete, Needs Cleanup or Campaign Stuck. Its own kind, so it never shares a
   * popover row's identity with the lifecycle beside it. */
  | "campaign"
  /** The session lifecycle, including Stop Pending and Stop Failed. */
  | "follow_up"
  | "lifecycle";

/** One condition a session is in, as the Session Status control and its popover show it. */
export interface SessionCondition {
  kind: SessionConditionKind;
  /** Label, tone and pulse. The label is the badge's text; a count is in the label or in `count`. */
  meta: StatusMeta;
  /** One sentence saying what the condition means. */
  description: string;
  /** The person must act on it. Only these count toward "+N". */
  needsYou: boolean;
  /** Requests behind the condition, where it stands for several. */
  count?: number;
  /** For an attention condition, which kind of request it is. */
  attentionKind?: SessionAttentionKind;
  /** For a background delivery, the delivery whose watchdog state it shows. */
  delivery?: BackgroundDeliveryView;
  /** A fact rather than a state (§11.2): listed as a plain row, never drawn as a badge. */
  fact?: boolean;
}

/** Lifecycle, one ranked secondary, additional actionable conditions, and the complete details. */
export interface SessionStatusSummary {
  /** Always the lifecycle, with its own tone. */
  primary: SessionCondition;
  /** Highest priority additional condition; equivalent lifecycle labels are suppressed. */
  secondary: SessionCondition | null;
  /** How many OTHER conditions need the person: the "+N". Never counts passive states. */
  more: number;
  /** Every condition for the Session Status popover, including the lifecycle and passive context. */
  conditions: SessionCondition[];
}

/** What a surface knows about a session beyond the session record itself. */
export interface SessionStatusContext {
  /** The session's machine is connected. Unknown counts as connected; only offline is Disconnected. */
  runnerOnline?: boolean;
  familyWorking?: boolean;
  disconnected?: boolean;
  /** Unresolved human-owned requests of descendant sessions (the Requests panel's "Waiting for You"). */
  descendantRequests?: number;
  /** Live workers (the Agents panel's count). */
  activeWorkers?: number;
}

/** The session fields the ranking reads. */
export type SessionStatusSource = Pick<SessionView, "status" | "pendingApproval" | "attentionOwners"> &
  Partial<Pick<SessionView, "attention" | "orchestratorCampaign" | "orchestratorPolicy" | "parentSessionId" |
    "fullControlCampaignStatus" | "campaignRequests" | "pendingRequestOwners" | "archived" |
    "archiveStatus" | "archiveOperation" | "stopOperation" | "historyQuarantine" | "capacityWait" |
    "queueHold" | "holds" | "backgroundWorkState" | "backgroundFollowUp" | "backgroundDeliveries" | "reviewRuns" |
    "agentControlRefused" | "providerHomeWait" | "worktreeSwitch" | "waits" | "pullRequestWatch">>;

const FOLLOW_UP_BLOCKERS: Record<NonNullable<NonNullable<SessionView["backgroundFollowUp"]>["blocker"]>, string> = {
  governance: "The session is paused by a governance limit. Review the session's pending action to continue.",
  control_plane: "The session is held by Wollipog. Resolve the session's hold to continue.",
  budget: "The session reached its cost budget. Review its budget before continuing.",
  tool_limit: "The session reached its tool-call limit. Review its limit before continuing.",
  input: "The session needs an answer or approval before the follow-up can start.",
  worktree: "The session's worktree needs recovery. Open the session's recovery action to continue.",
  recovery_authorization: "Automatic recovery has not been authorized for this adopted session.",
};

/** One presentation for live background facts across headers, lists, summaries and details. */
export function backgroundWorkCondition(
  session: Pick<SessionView, "status" | "backgroundWorkState" | "backgroundFollowUp">,
  runnerOnline = true,
): SessionCondition | null {
  const state = session.backgroundWorkState;
  if (!state || state === "resumed") return null;
  if (state !== "continuation_pending") return {
    kind: "background_work", meta: statusMeta("background_work", state), needsYou: false,
    description: state === "orphaned" ? "Managed background work was lost and will not return its result."
      : "A background job is still running, and its result returns to this conversation when it finishes.",
  };
  const followUp = runnerOnline ? session.backgroundFollowUp : undefined;
  const blocked = followUp?.state === "blocked" && followUp.blocker != null;
  const running = followUp?.state === "running" && session.status === "running";
  const queued = followUp?.state === "queued";
  return {
    kind: "background_work",
    meta: running ? statusMeta("session", "running") : statusMeta("background_work",
      blocked ? "follow_up_blocked" : queued ? "follow_up_queued" : "continuation_pending"),
    description: "Background jobs finished. " + (running
      ? "The agent is processing their results in an automatic follow-up."
      : blocked ? FOLLOW_UP_BLOCKERS[followUp.blocker!]
      : queued ? "An automatic follow-up is queued to process their results."
      : "An automatic follow-up is pending; its execution state is unavailable.") +
      (runnerOnline && followUp?.retryScheduled === true ? " An automatic retry is scheduled." : "") +
      (!runnerOnline ? " The machine is offline, so the follow-up's current state is unverified." : ""),
    needsYou: Boolean(blocked),
  };
}

const LIFECYCLE_DESCRIPTIONS: Partial<Record<StatusValue<"session">, string>> = {
  queued: "The session is waiting for a slot to start.",
  starting: "The agent is starting.",
  running: "The agent is working on its turn.",
  stopping: "The agent is stopping.",
  input_required: "The agent is waiting for your input.",
  idle: "The agent finished its turn and is waiting for your next prompt.",
  failed: "The session ended with an error.",
  completed: "The session finished.",
  stopped: "The session was stopped.",
  quarantined: "This conversation's history is quarantined, so it cannot take another prompt.",
  stop_pending: "A Stop is being delivered to the session's machine.",
  stop_waiting_for_runner: "A Stop is waiting for the session's machine to reconnect, so the session may still be running.",
  stop_failed: "The Stop failed, so the session may still be running.",
  archived: "This session is archived and stopped.",
};

/** The sentence a session's status details show for one lifecycle value. */
export function sessionLifecycleDescription(value: StatusValue<"session"> | undefined): string {
  return (value && LIFECYCLE_DESCRIPTIONS[value]) ?? "The session's current state.";
}

function lifecycleDescription(meta: StatusMeta): string {
  return sessionLifecycleDescription(statusValues("session").find((candidate) => statusMeta("session", candidate).label === meta.label));
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** The one condition for child requests (#2206): "1 Child Request", "8 Child Requests". */
export function childRequestsLabel(count: number): string {
  return `${count} ${plural(count, "Child Request", "Child Requests")}`;
}

/** The short name of why a queued session is waiting for capacity. */
export function queueReasonLabel(kind: NonNullable<SessionView["capacityWait"]>["kind"]): string {
  return kind === "runner_capacity"
    ? "Runner Capacity"
    : kind === "agent_quota"
      ? "Agent Quota"
      : kind === "target_quota"
        ? "Target Quota"
        : kind === "exclusive_group"
          ? "Provider Slot"
          : kind === "request_weight"
            ? "Agent Weight"
            : kind === "active_turn_capacity"
              ? "Active Turn Capacity"
              : kind === "capacity_lock"
                ? "Capacity Sync"
                : "Queue Order";
}

/** Lifecycle stays primary; secondary ranks requests, recovery, disconnection, then passive
 * context. The complete conditions remain in the popover. Only actionable extras count in +N. */

/**
 * Between the turn that switched worktrees and the provider relaunched there, the session is not
 * idle but moving (#3810), so this outranks the lifecycle badge. A running turn is still the
 * session's own news, and a prompt held behind the handoff already reads Worktree Handoff.
 */
function worktreeSwitchCondition(session: SessionStatusSource): SessionCondition | null {
  const worktreeSwitch = session.worktreeSwitch;
  if (!worktreeSwitch || !["idle", "starting", "queued", "input_required"].includes(session.status)) return null;
  if (session.status === "queued" && session.queueHold) return null;
  return {
    kind: "worktree_switch",
    meta: { label: "Switching Worktree", tone: "info", pulse: true },
    description: worktreeSwitch.phase === "relaunching"
      ? `The session is relaunching in worktree ${worktreeSwitch.branch}.`
      : `The session is about to relaunch in worktree ${worktreeSwitch.branch}.`,
    needsYou: false,
  };
}

function sessionWaitCondition(wait: SessionWaitCondition): SessionCondition {
  return { kind: "session_wait", meta: wait.meta, description: wait.description, needsYou: false };
}

function managedReviewWork(session: SessionStatusSource): SessionCondition | null {
  const reviews = workingReviews(session);
  if (!reviews) return null;
  const { active, pending = 0, pendingFailed = 0 } = reviews;
  const detail = [];
  if (active) detail.push(`${active} ${plural(active, "review is", "reviews are")} requested or running.`);
  if (pending) detail.push(`${pending} ${plural(pending, "result awaits", "results await")} automatic delivery to this session.`);
  if (pendingFailed) detail.push("A review failed. See Cross-Model Reviews for details.");
  return { kind: "managed_review", needsYou: false, description: detail.join(" "),
    meta: statusMeta("session", active ? "review_active" : pendingFailed ? "review_failed" : "review_pending") };
}

function managedReviewInterruption(session: SessionStatusSource): SessionCondition | null {
  const interruption = reviewInterruption(session);
  if (interruption === "blocked") return {
    kind: "managed_review", meta: statusMeta("session", "review_blocked"), needsYou: true,
    description: "The review could not start or its delivery was not confirmed. Check Cross-Model Reviews and the conversation before continuing.",
  };
  return interruption === "canceled" ? {
    kind: "managed_review", meta: statusMeta("session", "review_canceled"), needsYou: false,
    description: "The review was canceled. No result will arrive for that attempt. Ask the session to request another review if needed.",
  } : null;
}

export function sessionStatusSummary(
  session: SessionStatusSource,
  context: SessionStatusContext = {},
): SessionStatusSummary {
  const runnerOnline = context.runnerOnline ?? true;
  const needs: SessionCondition[] = [];
  const humanCampaignRequests = sessionCampaignRequests(session)?.human ?? 0;
  const groups = sessionAttentionBreakdown(session)
    // With no request of the person's own, the breakdown falls back to the campaign's "Needs Your
    // Input", which is the campaign-request condition below.
    .filter((group) => !(group.count === 0 && humanCampaignRequests > 0));
  // The badge says the kind, which is what a glance needs; a single request's sentence names the
  // worker that owns it ("Audit · Reviewer owns this request…"), which would not fit in a badge.
  const single = groups.length === 1 && groups[0]!.count <= 1 ? sessionAttentionStatus(session) : null;
  for (const group of groups) {
    needs.push({
      kind: "attention",
      meta: { ...statusMeta("attention", group.kind), label: group.label },
      description: (single ?? group).description,
      needsYou: true,
      count: group.count > 1 ? group.count : undefined,
      attentionKind: group.kind,
    });
  }
  // A campaign's request counts already include its descendants' requests, and come from the same
  // projection as its notices; without a campaign, the descendant poll is the count.
  const childRequests = sessionCampaignRequests(session)
    ? humanCampaignRequests
    : context.descendantRequests ?? 0;
  if (childRequests > 0) {
    needs.push({
      kind: "child_requests",
      meta: { label: childRequestsLabel(childRequests), tone: "warning", pulse: false },
      description: `${childRequests} ${plural(childRequests, "request from a child session needs", "requests from child sessions need")} your input.`,
      needsYou: true,
    });
  }

  // A result that is blocked or missing does not progress on its own and asks the person for a step
  // (#2275), so it ranks after their requests; a result still on its way back stays passive. Where a
  // session has several, the one that needs the person is the one shown.
  const watched = shownWatchdogDelivery(session.backgroundDeliveries);
  const deliveryState = watched?.watchdogState;
  const delivery: SessionCondition | null = watched && deliveryState ? {
    kind: "background_delivery",
    meta: {
      label: BACKGROUND_DELIVERY_STATUS[deliveryState].label,
      tone: backgroundDeliveryNeedsYou(deliveryState) ? "warning" : "info",
      pulse: false,
    },
    description: BACKGROUND_DELIVERY_STATUS[deliveryState].description +
      (deliveryState === "continuation_blocked" && watched.blockedResultRevision
        ? ` ${ACKNOWLEDGE_BLOCKED_RESULT_EFFECT}` : ""),
    needsYou: backgroundDeliveryNeedsYou(deliveryState),
    delivery: watched,
  } : null;
  if (delivery?.needsYou) needs.push(delivery);

  const lifecycle = sessionArchivedAtRest(session) ? statusMeta("session", "archived") : sessionLifecycleMeta(session.status, {
    archiveStatus: session.archiveStatus,
    archiveOperation: session.archiveOperation,
    stopOperation: session.stopOperation,
    historyQuarantine: session.historyQuarantine,
    runnerOnline,
  });
  const backgroundState = session.backgroundWorkState === "resumed" ? undefined : session.backgroundWorkState;
  const background = backgroundWorkCondition(session, runnerOnline);
  if (background?.needsYou) needs.push(background);
  const lost = backgroundState === "orphaned" ? background : null;
  const disconnected: SessionCondition | null = !(context.disconnected ?? !runnerOnline) ? null : {
    kind: "disconnected",
    meta: { label: "Disconnected", tone: "danger", pulse: false },
    description: "The session's machine is offline, so its status may not be current.",
    needsYou: false,
  };
  const awaitingPrompt = lifecycle.label === statusMeta("session", "idle").label;
  const waiting = !lost && !background?.needsYou && awaitingPrompt ? background : null;

  // A broken wait ranks with the other recovery conditions, ahead of passive context; a healthy one
  // is the lifecycle's own context, ahead of background work (#1280, #4249).
  const waits = sessionWaitConditions(session);
  const conditions: SessionCondition[] = [...needs];
  if (lost) conditions.push(lost);
  if (disconnected) conditions.push(disconnected);
  if (session.agentControlRefused) conditions.push({
    kind: "agent_control_refused",
    meta: { label: "Access Refused", tone: "warning", pulse: false },
    description: "Wollipog refused this session’s credential. The warning clears when the session successfully connects again.",
    needsYou: false,
  });
  for (const wait of waits) if (wait.broken) conditions.push(sessionWaitCondition(wait));
  if (waiting) conditions.push(waiting);
  const switching = worktreeSwitchCondition(session);
  if (switching) conditions.push(switching);
  // Listed even under a request, so the popover still says the agent is Running (#3073).
  const review = managedReviewWork(session);
  const interruption = managedReviewInterruption(session);
  const idleReview = awaitingPrompt && (review ?? interruption);
  if (idleReview) {
    if (review && interruption?.needsYou) conditions.push(interruption);
    conditions.push({ ...idleReview, kind: "lifecycle" });
  } else {
    conditions.push({ kind: "lifecycle", meta: lifecycle, description: session.stopOperation?.failure?.message ?? session.archiveOperation?.failure?.message ?? lifecycleDescription(lifecycle), needsYou: false });
    if (review) conditions.push(review);
  }
  for (const wait of waits) if (!wait.broken) conditions.push(sessionWaitCondition(wait));
  if (background && !background.needsYou && background !== lost && background !== waiting) conditions.push(background);
  if (delivery && !delivery.needsYou) conditions.push(delivery);
  const workers = context.activeWorkers ?? 0;
  if (workers > 0) {
    conditions.push({
      kind: "workers",
      meta: { label: `${workers} ${plural(workers, "Worker", "Workers")}`, tone: "info", pulse: true },
      description: `${workers} ${plural(workers, "worker is", "workers are")} running for this session.`,
      needsYou: false,
    });
  }
  if (session.status === "queued" && session.capacityWait) {
    conditions.push({
      kind: "queue_reason",
      meta: { label: queueReasonLabel(session.capacityWait.kind), tone: "neutral", pulse: false },
      description: session.capacityWait.description,
      needsYou: false,
      fact: true,
    });
  } else if (session.status === "queued" && session.queueHold) {
    const reason = session.holds?.find((hold) => hold.holdId === session.queueHold?.holdId)?.reason;
    conditions.push({
      kind: "queue_reason",
      meta: {
        label: session.queueHold.kind === "worktree_rebind" ? "Worktree Handoff" : "Account Handoff",
        tone: "neutral",
        pulse: false,
      },
      description: reason ?? "A handoff is waiting on background work.",
      needsYou: false,
      fact: true,
    });
  } else if (session.status === "starting" && session.providerHomeWait) {
    // #3240: the launch retries the busy account's lease; Stop ends the wait.
    conditions.push({
      kind: "queue_reason",
      meta: { label: "Waiting for Account", tone: "neutral", pulse: false },
      description: "The session starts as soon as its provider account is free.",
      needsYou: false,
      fact: true,
    });
  }
  if (session.attention && !switching && !session.stopOperation && lifecycle.tone !== "danger" && runnerOnline && !background && waits.length === 0 && sessionFollowUp(session as SessionView, { familyWorking: context.familyWorking || (context.activeWorkers ?? 0) > 0 }).group === "ready_for_review") {
    conditions.push({ kind: "follow_up", meta: statusMeta("session", "ready_for_review"),
      description: "A new result is waiting for your assessment or next instructions.", needsYou: true });
  }
  const primary = conditions.find((condition) => condition.kind === "lifecycle")!;
  if (disconnected) primary.meta = { ...primary.meta, pulse: false };
  const equivalent = (condition: SessionCondition) => condition.meta.label === primary.meta.label ||
    (session.status === "input_required" && condition.kind === "attention" && condition.attentionKind === "input_required");
  const secondary = conditions.find((condition) => condition !== primary && !equivalent(condition)) ?? null;
  return { primary, secondary, more: conditions.filter((condition) => condition.needsYou && condition !== secondary && !equivalent(condition)).length, conditions };
}

/** A compact signal (member tab dot or action description) keeps requests and health visible. */
export function sessionStatusSignal(session: SessionStatusSource, context: SessionStatusContext = {}): SessionCondition {
  const summary = sessionStatusSummary(session, context);
  return summary.conditions.find((condition) => condition.needsYou) ?? summary.conditions[0]!;
}
