import {
  AUTOMATION_TARGET_INSTALLATION_UNAVAILABLE,
  type AutomationCommandView,
  type AutomationExecution,
  type AutomationSpec,
  type AutomationTriggerDeliveryMetadata,
} from "@wollipog/protocol";
import { formatDuration } from "./format.js";
import type { View } from "./navigation.js";
import type { StatusValue } from "./status-meta.js";

/*
 * An automation's Run History and Run Details in words (#2970): what each run did, when, who
 * started it and why it was skipped or gave up, never an id, a digest or a command enum.
 */

/** Rows Run History shows at first, and how many more each Show More adds. */
export const RUN_HISTORY_PAGE = 10;

/** Newest first, as the control plane lists them: by the run's scheduled time, which is unique per
 * automation, then by id. */
export function newestRunsFirst(executions: readonly AutomationExecution[]): AutomationExecution[] {
  return [...executions].sort((a, b) => b.scheduledFor - a.scheduledFor ||
    (a.executionId < b.executionId ? 1 : a.executionId > b.executionId ? -1 : 0));
}

/** When the run started; a run that never started (skipped, expired) is placed at its scheduled time. */
export function runStartedAt(execution: AutomationExecution): number {
  return execution.startedAt ?? execution.scheduledFor;
}

/** A signed delivery carries its trigger's metadata and a policy actor; the schedule is the system. */
export function startedBySignedTrigger(execution: AutomationExecution): boolean {
  return execution.triggerDelivery !== undefined || execution.actor.kind === "policy";
}

export function runStartedBy(execution: AutomationExecution): "Schedule" | "Signed Trigger" {
  return startedBySignedTrigger(execution) ? "Signed Trigger" : "Schedule";
}

/** How long a finished run took ("4m 2s"), or null while it runs or when it never started. */
export function runDuration(execution: AutomationExecution): string | null {
  if (execution.startedAt === undefined || execution.completedAt === undefined) return null;
  return formatDuration(Math.max(0, execution.completedAt - execution.startedAt)) || null;
}

function minutes(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "minute" : "minutes"}`;
}

/** How long the run's spec waited for a target before giving up, when it says. */
function expiryMinutes(policy: AutomationSpec["runnerPolicy"] | undefined): number | undefined {
  if (policy?.kind === "expire") return policy.afterMinutes;
  return policy?.kind === "alternate" ? policy.expireAfterMinutes : undefined;
}

const CONCURRENCY_SKIP = "Skipped because the last run was still going.";
const MISFIRE_SKIP = "Skipped because its scheduled time was missed.";

/** A skip's sentence from its recorded reason (#3595). A control plane or row that predates the reason
 * has only an internal message naming the run still going, so its cause is read from that. A reason
 * this dashboard doesn't know says no more than that the run was skipped. */
function skipSentence(execution: AutomationExecution): string {
  if (execution.skipReason !== undefined) {
    if (execution.skipReason === "concurrency") return CONCURRENCY_SKIP;
    return execution.skipReason === "misfire" ? MISFIRE_SKIP : "Skipped.";
  }
  const error = execution.error ?? "";
  if (/is still active/.test(error)) return CONCURRENCY_SKIP;
  return /misfire policy/.test(error) ? MISFIRE_SKIP : "Skipped.";
}

/**
 * Why a skipped or expired run did not run, in one sentence; null for any other result. An expired
 * run's limit comes from the spec it was claimed with, else the current one.
 */
export function runReason(execution: AutomationExecution, currentPolicy?: AutomationSpec["runnerPolicy"]): string | null {
  if (execution.status === "ceiling_paused") {
    const trip = execution.governancePause;
    if (!trip) return "Runner governance paused this run.";
    return trip.kind === "cost_budget"
      ? `Paused at the $${trip.threshold.toFixed(2)} cost ceiling.`
      : `Paused at the ${trip.threshold} tool-call ceiling.`;
  }
  if (execution.status === "skipped") return skipSentence(execution);
  if (execution.status !== "expired") return null;
  const limit = expiryMinutes(execution.specSnapshot?.runnerPolicy ?? currentPolicy);
  const subject = execution.error === AUTOMATION_TARGET_INSTALLATION_UNAVAILABLE
    ? { stayed: "The agent installation stayed unavailable", gaveUp: "Gave up waiting for the agent installation." }
    : execution.actionKind === "prompt_session"
      ? { stayed: "The session wasn't ready", gaveUp: "Gave up waiting for the session." }
      : { stayed: "The machine stayed offline", gaveUp: "Gave up waiting for the machine." };
  return limit === undefined ? subject.gaveUp : `${subject.stayed} for ${minutes(limit)}.`;
}

/** The session or campaign started by this execution. */
export function runOpenTarget(execution: AutomationExecution): { label: "Open Campaign" | "Open Session"; view: View } | null {
  const campaignSessionId = execution.campaignSessionId ?? (execution.sessionId &&
    execution.specSnapshot?.action.kind === "create_session" && execution.specSnapshot.action.request.campaign ? execution.sessionId : undefined);
  if (campaignSessionId) {
    return { label: "Open Campaign", view: { name: "session", id: campaignSessionId, campaign: true } };
  }
  if (execution.sessionId) return { label: "Open Session", view: { name: "session", id: execution.sessionId } };
  return null;
}

/** What a signed delivery brought, without its content or digest: "Prompt text, Named values (issue, run_id)". */
export function deliveredLabel(delivery: AutomationTriggerDeliveryMetadata): string {
  const target = { session_id: "session", branch: "branch", pull_request: "pull request" } as const;
  const parts = delivery.fields.map((field) => field === "prompt" ? "Prompt text"
    : field === "parameters"
      ? delivery.parameterNames.length ? `Named values (${delivery.parameterNames.join(", ")})` : "Named values"
      : delivery.targetSelector ? `Target by ${target[delivery.targetSelector]}` : "Target");
  return parts.join(", ") || "Nothing beyond the signed request";
}

/**
 * Whether a legacy run was sent once without delivery receipts. A control plane before `never_sent`
 * (#3595) stamped skips and expiries it never sent as legacy too, and those rows keep that value
 * (#2970, CR-1.1), so only a run with evidence of delivery (it started, or has a session) counts.
 */
export function sentWithoutReceipts(execution: AutomationExecution): boolean {
  if (execution.deliveryMode !== "legacy_at_most_once" || execution.commands?.length) return false;
  if (execution.status === "skipped" || execution.status === "expired") return false;
  return execution.startedAt !== undefined || Boolean(execution.sessionId);
}

/** A step's kind in words. */
export function runStepLabel(kind: AutomationCommandView["kind"]): string {
  return kind === "start_session" ? "Start Session" : "Send Prompt";
}

/** A step's `automation_step` status: a command a retry replaced reads Retried, not its last state. */
export function runStepStatus(command: AutomationCommandView): StatusValue<"automation_step"> {
  return command.supersededBy ? "superseded" : command.state;
}

export function attemptsLabel(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "attempt" : "attempts"}`;
}

const SENTENCE_LIMIT = 200;

/**
 * The first sentence of an error, capitalized and ended, for one line of a step or a notice; the
 * raw text stays available behind Show Details. A sentence over 200 characters is cut at a word.
 */
export function oneSentence(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0]!.trim();
  const end = line.search(/[.!?](\s|$)/);
  let sentence = end >= 0 ? line.slice(0, end + 1) : line;
  if (sentence.length > SENTENCE_LIMIT) {
    const cut = sentence.slice(0, SENTENCE_LIMIT);
    const space = cut.lastIndexOf(" ");
    sentence = `${(space > SENTENCE_LIMIT / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "")}…`;
  } else if (sentence && !/[.!?…]$/.test(sentence)) {
    sentence = `${sentence}.`;
  }
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}
