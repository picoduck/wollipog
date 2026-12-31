import { sessionCampaignRequests } from "@wollipog/protocol";
import {
  campaignHumanAttentionAdded,
  pendingRequests,
  sessionAttentionStatus,
  type SessionView,
} from "@wollipog/protocol";
import type { AttentionTarget } from "./navigation.js";
import { loadBrowserStorageValue, saveBrowserStorageValue } from "./instance-storage.js";

/** A notification to surface for a session transition. */
export interface NotifyPayload {
  title: string;
  body: string;
  sessionId: string;
  /** Distinguishes simultaneous durable events for one session in the Notification API tag. */
  notificationId?: string;
  /** Exact stale-safe destination for attention notifications. */
  attention?: AttentionTarget;
}

const BUSY = new Set<SessionView["status"]>(["queued", "starting", "running"]);

function newlySettledBackgroundDelivery(prev: SessionView, next: SessionView): boolean {
  const settled = new Set((prev.backgroundDeliveries ?? []).flatMap((delivery) =>
    delivery.statusSettledAt != null ? [delivery.continuationId] : []));
  return (next.backgroundDeliveries ?? []).some((delivery) =>
    delivery.statusSettledAt != null && !settled.has(delivery.continuationId));
}

/**
 * Decide whether a session status TRANSITION deserves a desktop notification. Pure:
 * returns the payload, or null. Requires a known previous status (so the initial
 * snapshot doesn't fire a burst of notifications for already-finished sessions).
 */
export function notifyDecision(prev: SessionView | undefined, next: SessionView): NotifyPayload | null {
  if (!prev) return null;
  const previousCampaignRequests = sessionCampaignRequests(prev);
  const nextCampaignRequests = sessionCampaignRequests(next);
  const campaignAttentionAdded = campaignHumanAttentionAdded(previousCampaignRequests, nextCampaignRequests);
  const replacedAttention = next.status === "input_required" && prev.status === "input_required" &&
    (prev.pendingApproval?.requestId !== next.pendingApproval?.requestId ||
      (prev.pendingApproval?.occurrenceId && next.pendingApproval?.occurrenceId &&
        prev.pendingApproval.occurrenceId !== next.pendingApproval.occurrenceId));
  if (prev.status === next.status && !replacedAttention && !campaignAttentionAdded) return null;
  const name = next.title?.trim() || "Session";
  if (campaignAttentionAdded) {
    return {
      title: `${name} needs your input`,
      body: sessionAttentionStatus(next)?.description ?? "A campaign request needs your input.",
      sessionId: next.id,
      attention: { eventEpoch: next.eventEpoch ?? 0 },
    };
  }
  if (next.status === "input_required" && next.pendingRequestOwners?.human === 0 &&
      next.pendingRequestOwners.orchestrator > 0) return null;
  switch (next.status) {
    case "input_required": {
      const what = next.pendingApproval?.title ? `: ${next.pendingApproval.title}` : "";
      const attention = sessionAttentionStatus(next);
      const label = attention?.kind === "answer_required" ? "Answer required"
        : attention?.kind === "recovery_required" ? "Recovery required"
          : attention?.kind === "authentication_required" ? "Authentication required"
          : attention?.kind === "approval_required" ? "Approval required" : "Input required";
      const requests = pendingRequests(next.pendingApproval);
      return {
        title: `${name} needs your input`, body: `${label}${what}`, sessionId: next.id,
        attention: {
          eventEpoch: next.eventEpoch ?? 0,
          ...(requests.length === 1 ? { requestId: requests[0]!.requestId } : {}),
        },
      };
    }
    case "completed":
      if (BUSY.has(prev.status)) return { title: `${name} completed`, body: "The agent finished its work.", sessionId: next.id };
      return null;
    case "failed":
      return { title: `${name} failed`, body: "The agent run failed — open it to see why.", sessionId: next.id };
    case "idle":
      // A turn finished and the agent is waiting for the next prompt.
      if (BUSY.has(prev.status)) {
        if (newlySettledBackgroundDelivery(prev, next)) return null;
        // While the account's usage limit holds the thread, this settle may be a parked prompt
        // that finished no turn, so name the hold instead of a finished turn. Keep in agreement
        // with apps/control-plane/src/push-decision.ts.
        if (next.assistantThreadHealth?.usageLimit) {
          return { title: `${name} reached its usage limit`, sessionId: next.id,
            body: "Its account reached its usage limit. Switch its account, or wait for the limit to reset and send again if needed." };
        }
        return { title: `${name} is awaiting a prompt`, body: "The agent finished a turn and is awaiting another prompt.", sessionId: next.id };
      }
      return null;
    default:
      return null;
  }
}

/** Return one payload per newly visible durable delivery so a reconnect cannot collapse several
 * completed parent continuations into one notification while acknowledging all of them. */
export function backgroundDeliveryNotifyDecisions(
  prev: SessionView | undefined,
  next: SessionView,
): NotifyPayload[] {
  const previous = new Set((prev?.backgroundDeliveries ?? []).flatMap((delivery) =>
    delivery.continuationId && delivery.notificationQueuedAt != null ? [delivery.continuationId] : []));
  const deliveries = (next.backgroundDeliveries ?? []).filter((candidate) =>
    candidate.continuationId &&
    candidate.notificationQueuedAt != null &&
    candidate.dashboardObservedAt == null &&
    !previous.has(candidate.continuationId));
  const name = next.title?.trim() || "Session";
  return deliveries.map((delivery) => ({
    title: `${name} resumed background work`,
    body: "The parent workflow delivered its result.",
    sessionId: next.id,
    notificationId: delivery.continuationId,
  }));
}

export interface NotificationTarget {
  instanceId: string;
  onClick: (sessionId: string, attention?: AttentionTarget) => void;
}

/**
 * Thin wrapper over the browser Notification API with an opt-in enabled flag
 * persisted to localStorage. Side-effecting; the decision logic lives in
 * notifyDecision() above (which is what the unit tests cover).
 */
export class Notifier {
  enabled = false;

  constructor() {
    try {
      this.enabled = loadBrowserStorageValue("wollipog.notify") === "1";
    } catch {
      /* SSR / privacy mode */
    }
  }

  get supported(): boolean {
    return typeof Notification !== "undefined";
  }

  get permission(): NotificationPermission {
    return this.supported ? Notification.permission : "denied";
  }

  /** Turn on, requesting OS permission if needed. Returns whether it's now active. */
  async enable(): Promise<boolean> {
    if (!this.supported) return false;
    let perm = Notification.permission;
    if (perm === "default") perm = await Notification.requestPermission();
    this.enabled = perm === "granted";
    this.persist();
    return this.enabled;
  }

  disable(): void {
    this.enabled = false;
    this.persist();
  }

  /** Show a notification — but only when enabled, permitted, and the tab is hidden. */
  show(p: NotifyPayload, target: NotificationTarget): void {
    if (!this.enabled || !this.supported || this.permission !== "granted") return;
    if (typeof document !== "undefined" && document.visibilityState === "visible") return;
    const tag = `${target.instanceId}:${p.sessionId}${p.notificationId ? `:${p.notificationId}` : ""}`;
    const n = new Notification(p.title, { body: p.body, tag });
    n.onclick = () => {
      window.focus();
      target.onClick(p.sessionId, p.attention);
      n.close();
    };
  }

  private persist(): void {
    try {
      saveBrowserStorageValue("wollipog.notify", this.enabled ? "1" : "0");
    } catch {
      /* ignore */
    }
  }
}

export const notifier = new Notifier();
