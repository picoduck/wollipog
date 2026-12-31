/**
 * Which session transitions deserve a push notification — the control-plane twin of the web
 * app's notifyDecision (apps/web/src/notify.ts): keep the two lists in agreement so a phone
 * and an open dashboard alert on the same moments. Pure; unit-tested.
 *
 * `prev` is the view from BEFORE the mutation. input_required compares the pending ask's
 * IDENTITY, not just the status: a permission/question that displaces a guardrail card (or
 * vice versa) is a NEW ask the phone must hear about, while the runner's trailing
 * input_required status frame for the same request must stay silent.
 */

import {
  campaignHumanAttentionAdded,
  pendingRequests,
  sessionAttentionStatus,
  type SessionStatus,
  type SessionView,
} from "@wollipog/protocol";
import type { PushMessage } from "./web-push.js";

const BUSY: SessionStatus[] = ["queued", "starting", "running"];

/** Notification fields are clamped so no ask/title can push the encrypted payload past the
 * sender's size guard (which would drop the message entirely). */
function clamp(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}
const TITLE_MAX = 120;
const BODY_MAX = 400;
const ATTENTION_REQUEST_ID_MAX = 256;
/** Keep in agreement with apps/web/src/notify.ts. */
const USAGE_LIMIT_BODY = "Its account reached its usage limit. Switch its account, or wait for the limit to reset and send again if needed.";

export type PushDecisionPrev = Pick<SessionView, "status" | "pendingApproval" | "backgroundDeliveries"> &
  Partial<Pick<SessionView, "orchestratorCampaign">>;

function newlySettledBackgroundDelivery(prev: PushDecisionPrev, next: SessionView): boolean {
  const settled = new Set((prev.backgroundDeliveries ?? []).flatMap((delivery) =>
    delivery.statusSettledAt != null ? [delivery.continuationId] : []));
  return (next.backgroundDeliveries ?? []).some((delivery) =>
    delivery.statusSettledAt != null && !settled.has(delivery.continuationId));
}

export function pushDecision(prev: PushDecisionPrev, next: SessionView): PushMessage | null {
  const name = clamp(next.title?.trim() || "Session", 60);
  const previousCampaignRequests = prev.orchestratorCampaign?.pendingRequests;
  const nextCampaignRequests = next.orchestratorCampaign?.pendingRequests;
  const campaignAttentionAdded = campaignHumanAttentionAdded(previousCampaignRequests, nextCampaignRequests);
  if (campaignAttentionAdded) {
    return {
      title: `${name} needs your input`,
      body: clamp(sessionAttentionStatus(next)?.description ?? "A campaign request needs your input.", BODY_MAX),
      sessionId: next.id,
      eventEpoch: next.eventEpoch ?? 0,
      urgency: "high",
    };
  }
  if (next.status === "input_required" && next.pendingRequestOwners?.human === 0 &&
      next.pendingRequestOwners.orchestrator > 0) return null;
  if (next.status === "input_required") {
    // Same status AND same ask → the trailing duplicate; anything else is a fresh ask.
    if (prev.status === "input_required" && prev.pendingApproval?.requestId === next.pendingApproval?.requestId &&
        (!prev.pendingApproval?.occurrenceId || !next.pendingApproval?.occurrenceId ||
          prev.pendingApproval.occurrenceId === next.pendingApproval.occurrenceId)) {
      return null;
    }
    const what = next.pendingApproval?.title ? `: ${next.pendingApproval.title}` : "";
    const attention = sessionAttentionStatus(next);
    const label = attention?.kind === "answer_required" ? "Answer required"
      : attention?.kind === "recovery_required" ? "Recovery required"
        : attention?.kind === "authentication_required" ? "Authentication required"
        : attention?.kind === "approval_required" ? "Approval required" : "Input required";
    const requests = pendingRequests(next.pendingApproval);
    return {
      title: `${name} needs your input`,
      body: clamp(`${label}${what}`, BODY_MAX),
      sessionId: next.id,
      eventEpoch: next.eventEpoch ?? 0,
      ...(requests.length === 1 && requests[0]!.requestId.length <= ATTENTION_REQUEST_ID_MAX
        ? { requestId: requests[0]!.requestId } : {}),
      urgency: "high",
    };
  }
  if (prev.status === next.status) return null;
  switch (next.status) {
    case "completed":
      if (BUSY.includes(prev.status)) {
        return { title: clamp(`${name} completed`, TITLE_MAX), body: "The agent finished its work.", sessionId: next.id, urgency: "normal" };
      }
      return null;
    case "failed":
      return { title: clamp(`${name} failed`, TITLE_MAX), body: "The agent run failed — open it to see why.", sessionId: next.id, urgency: "normal" };
    case "idle":
      // Turn settled: the agent is waiting on the next prompt / review.
      if (BUSY.includes(prev.status)) {
        if (newlySettledBackgroundDelivery(prev, next)) return null;
        // While the account's usage limit holds the thread, this settle may be a parked prompt
        // that finished no turn, so name the hold instead of a finished turn.
        if (next.assistantThreadHealth?.usageLimit) {
          return { title: clamp(`${name} reached its usage limit`, TITLE_MAX), body: USAGE_LIMIT_BODY, sessionId: next.id, urgency: "normal" };
        }
        return { title: clamp(`${name} is awaiting a prompt`, TITLE_MAX), body: "The agent finished a turn and is awaiting another prompt.", sessionId: next.id, urgency: "normal" };
      }
      return null;
    default:
      return null;
  }
}
