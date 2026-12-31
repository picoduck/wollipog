import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionView } from "@wollipog/protocol";
import {
  backgroundDeliveryNotifyDecisions,
  Notifier,
  notifyDecision,
} from "./notify.js";

function session(over: Partial<SessionView>): SessionView {
  return { id: "s1", title: "Build feature", status: "running", pendingApproval: null, ...over } as SessionView;
}

test("no notification without a known previous status (initial snapshot)", () => {
  assert.equal(notifyDecision(undefined, session({ status: "input_required" })), null);
});

test("a reused provider id notifies only for a new approval occurrence", () => {
  const waiting = (occurrenceId: string) => session({ status: "input_required",
    pendingApproval: { requestId: "same", occurrenceId, title: "Run tests?", options: [] } });
  assert.equal(notifyDecision(waiting("first"), waiting("first")), null);
  assert.ok(notifyDecision(waiting("first"), waiting("next")));
});

test("no notification when the status did not change", () => {
  assert.equal(notifyDecision(session({ status: "running" }), session({ status: "running" })), null);
});

test("idle Orchestrator campaigns notify when a new human-owned request appears", () => {
  const campaign = (human: number) => ({ pendingRequests: { human, orchestrator: 1 } }) as SessionView["orchestratorCampaign"];
  const previous = session({ status: "idle", orchestratorCampaign: campaign(0) });
  const next = session({ status: "idle", orchestratorCampaign: campaign(1) });
  const notification = notifyDecision(previous, next);
  assert.match(notification?.title ?? "", /needs your input/);
  assert.match(notification?.body ?? "", /human-owned campaign request/);
  assert.deepEqual(notification?.attention, { eventEpoch: 0 });
  assert.equal(notifyDecision(next, next), null);
});

test("idle Orchestrator campaigns notify when a human request is replaced at the same count", () => {
  const campaign = (humanRequestTokens: string[]) => ({
    pendingRequests: { human: humanRequestTokens.length, orchestrator: 0, humanRequestTokens },
  }) as SessionView["orchestratorCampaign"];
  const previous = session({ status: "idle", orchestratorCampaign: campaign(["request-a"]) });
  const next = session({ status: "idle", orchestratorCampaign: campaign(["request-b"]) });
  assert.match(notifyDecision(previous, next)?.title ?? "", /needs your input/);
  assert.equal(notifyDecision(next, next), null);
  const two = session({ status: "idle", orchestratorCampaign: campaign(["request-a", "request-b"]) });
  assert.equal(notifyDecision(two, next), null,
    "partially clearing human work does not create a new browser notification");
});

test("summary-to-detail campaign hydration ignores requests outside the reader's audience", () => {
  const counts = { human: 1, orchestrator: 0, humanRequestTokens: ["visible"] };
  const summary = session({ status: "idle", projection: "summary", campaignRequests: counts });
  const detail = session({ status: "idle", campaignRequests: counts, orchestratorCampaign: {
    pendingRequests: { human: 2, orchestrator: 0, humanRequestTokens: ["visible", "private"] },
  } as SessionView["orchestratorCampaign"] });
  assert.equal(notifyDecision(summary, detail), null);
  assert.equal(notifyDecision(detail, summary), null);
});

test("compact campaign summaries retain same-count replacement and partial-clear notifications", () => {
  const summary=(humanRequestTokens: string[]) => session({ status: "idle",projection: "summary",
    campaignRequests: { human: humanRequestTokens.length,orchestrator: 0,humanRequestTokens } });
  assert.match(notifyDecision(summary(["a"]),summary(["b"]))?.title ?? "",/needs your input/);
  assert.equal(notifyDecision(summary(["a","b"]),summary(["b"])),null);
  const legacy=session({ status: "idle",orchestratorCampaign: {
    pendingRequests: { human: 1,orchestrator: 0,humanRequestTokens: ["a"] },
  } as SessionView["orchestratorCampaign"] });
  assert.match(notifyDecision(legacy,summary(["b"]))?.title ?? "",/needs your input/);
});

test("running -> input_required notifies with the approval title", () => {
  const next = session({ status: "input_required", pendingApproval: { requestId: "r", title: "Run: rm -rf build", options: [] } });
  const p = notifyDecision(session({ status: "running" }), next);
  assert.ok(p);
  assert.match(p!.title, /needs your input/);
  assert.match(p!.body, /Run: rm -rf build/);
  assert.equal(p!.sessionId, "s1");
  assert.deepEqual(p!.attention, { eventEpoch: 0, requestId: "r" });
});

test("Orchestrator-owned child input does not notify the human", () => {
  const next = session({
    status: "input_required",
    pendingApproval: { requestId: "agent", title: "Pick an implementation", options: [] },
    pendingRequestOwners: { human: 0, orchestrator: 1 },
  });
  assert.equal(notifyDecision(session({ status: "running" }), next), null);
});

test("multiple input requests route notifications to the bounded aggregate", () => {
  const next = session({ status: "input_required", eventEpoch: 4, pendingApproval: {
    requestId: "a", title: "First", options: [], ownerToolUseId: "child-a",
    additionalRequests: [{ requestId: "b", title: "Second", options: [], ownerToolUseId: "child-b" }],
  } });
  assert.deepEqual(notifyDecision(session({ status: "running" }), next)!.attention, { eventEpoch: 4 });
});

test("a promoted child request re-notifies with its new exact destination", () => {
  const previous = session({ status: "input_required", eventEpoch: 5, pendingApproval: {
    requestId: "root", title: "Root", options: [], additionalRequests: [
      { requestId: "child", title: "Child", options: [], ownerToolUseId: "spawn" },
    ],
  } });
  const promoted = session({ status: "input_required", eventEpoch: 5, pendingApproval: {
    requestId: "child", title: "Child", options: [], ownerToolUseId: "spawn",
  } });
  assert.deepEqual(notifyDecision(previous, promoted)!.attention, { eventEpoch: 5, requestId: "child" });
  assert.equal(notifyDecision(promoted, promoted), null, "the same request's trailing frame stays silent");
});

test("authentication input is distinct from tool approval", () => {
  const next = session({
    status: "input_required",
    pendingApproval: { requestId: "auth", title: "Sign in to Qwen Code", options: [], kind: "authentication" },
  });
  assert.match(notifyDecision(session({ status: "running" }), next)!.body, /^Authentication required/);
});

test("running -> completed / failed / idle each notify", () => {
  assert.match(notifyDecision(session({ status: "running" }), session({ status: "completed" }))!.title, /completed/);
  assert.match(notifyDecision(session({ status: "running" }), session({ status: "failed" }))!.title, /failed/);
  assert.match(notifyDecision(session({ status: "running" }), session({ status: "idle" }))!.title, /awaiting a prompt/);
  assert.match(notifyDecision(session({ status: "running" }), session({ status: "idle" }))!.body, /awaiting another prompt/);
});

test("a usage-held settle names the usage limit instead of a finished turn, and still notifies", () => {
  const usageHeld = notifyDecision(session({ status: "running" }),
    session({ status: "idle", assistantThreadHealth: { usageLimit: { resetsAt: 1 } } }));
  assert.match(usageHeld!.title, /reached its usage limit$/);
  assert.match(usageHeld!.body, /^Its account reached its usage limit\. Switch its account, or wait for the limit to reset and send again if needed\.$/);
  assert.doesNotMatch(usageHeld!.body, /finished a turn/);
});

test("only a newly settled live background delivery suppresses the trailing Awaiting Prompt", () => {
  const delivery = {
    continuationId: "bgcont-1",
    parentTurnId: "turn-1",
    jobCount: 1,
    terminalCount: 1,
    notificationQueuedAt: 100,
  };
  const historical = session({ status: "running", backgroundDeliveries: [delivery] });
  assert.match(notifyDecision(historical, session({ status: "idle", backgroundDeliveries: [delivery] }))!.title, /awaiting a prompt/,
    "an old replayed delivery cannot suppress an unrelated foreground completion");
  assert.equal(notifyDecision(historical, session({
    status: "idle",
    backgroundDeliveries: [{ ...delivery, statusSettledAt: 200 }],
  })), null);
});

test("completed/idle only notify when coming from a busy state (not from input_required)", () => {
  // input_required -> idle (e.g. user denied) shouldn't fire a 'ready' buzz
  assert.equal(notifyDecision(session({ status: "input_required" }), session({ status: "idle" })), null);
  assert.equal(notifyDecision(session({ status: "input_required" }), session({ status: "completed" })), null);
});

test("failed notifies from any prior state (it's always worth surfacing)", () => {
  assert.ok(notifyDecision(session({ status: "idle" }), session({ status: "failed" })));
});

test("title falls back to 'Session' when blank", () => {
  const p = notifyDecision(session({ status: "running", title: "  " }), session({ status: "failed", title: "  " }));
  assert.match(p!.title, /^Session failed/);
});

test("unobserved background delivery notifies on first snapshot and deduplicates by continuation", () => {
  const next = session({
    title: "Research",
    backgroundDeliveries: [{
      continuationId: "bgcont-1",
      parentTurnId: "turn-1",
      jobCount: 2,
      terminalCount: 2,
      notificationQueuedAt: 100,
      watchdogState: "dashboard_observation_pending",
    }],
  });
  assert.deepEqual(backgroundDeliveryNotifyDecisions(undefined, next), [{
    title: "Research resumed background work",
    body: "The parent workflow delivered its result.",
    sessionId: next.id,
    notificationId: "bgcont-1",
  }]);
  assert.deepEqual(backgroundDeliveryNotifyDecisions(next, next), []);
  assert.deepEqual(backgroundDeliveryNotifyDecisions(undefined, {
    ...next,
    backgroundDeliveries: [{ ...next.backgroundDeliveries![0]!, dashboardObservedAt: 101 }],
  }), []);

  const second = {
    ...next.backgroundDeliveries![0]!,
    continuationId: "bgcont-2",
    parentTurnId: "turn-2",
  };
  assert.equal(
    backgroundDeliveryNotifyDecisions(undefined, {
      ...next,
      backgroundDeliveries: [next.backgroundDeliveries![0]!, second],
    }).length,
    2,
    "each newly visible continuation gets its own notification before the snapshot is acknowledged",
  );
});

test("notification tags and click handlers remain bound to the originating instance", () => {
  const previousNotification = globalThis.Notification;
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const created: Array<{ options?: NotificationOptions; onclick: (() => void) | null }> = [];
  class FakeNotification {
    static permission = "granted" as NotificationPermission;
    static requestPermission = async () => "granted" as NotificationPermission;
    onclick: (() => void) | null = null;
    constructor(_title: string, readonly options?: NotificationOptions) { created.push(this); }
    close() {}
  }
  const clicks: string[] = [];
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: FakeNotification });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { visibilityState: "hidden" } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { focus() {} } });
  try {
    const instance = new Notifier();
    instance.enabled = true;
    const payload = { title: "Done", body: "Finished", sessionId: "same-session" };
    instance.show({ ...payload, attention: { eventEpoch: 3, requestId: "ask" } }, {
      instanceId: "remote-a", onClick: (id, attention) => clicks.push(`a:${id}:${attention?.eventEpoch}:${attention?.requestId}`),
    });
    instance.show(payload, { instanceId: "remote-b", onClick: (id) => clicks.push(`b:${id}`) });
    instance.show({ ...payload, notificationId: "bgcont-1" }, {
      instanceId: "remote-a", onClick: (id) => clicks.push(`a:${id}`),
    });
    instance.show({ ...payload, notificationId: "bgcont-2" }, {
      instanceId: "remote-a", onClick: (id) => clicks.push(`a:${id}`),
    });
    assert.deepEqual(created.map((item) => item.options?.tag), [
      "remote-a:same-session",
      "remote-b:same-session",
      "remote-a:same-session:bgcont-1",
      "remote-a:same-session:bgcont-2",
    ]);
    created[0]!.onclick?.();
    assert.deepEqual(clicks, ["a:same-session:3:ask"]);
  } finally {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: previousNotification });
    Object.defineProperty(globalThis, "document", { configurable: true, value: previousDocument });
    Object.defineProperty(globalThis, "window", { configurable: true, value: previousWindow });
  }
});


test("questions and approvals receive distinct notification labels", () => {
  const question = session({
    status: "input_required",
    pendingApproval: { requestId: "question", title: "Which database?", options: [], kind: "question" },
  });
  const approval = session({
    status: "input_required",
    pendingApproval: { requestId: "approval", title: "Run deploy?", options: [], kind: "permission" },
  });
  const recovery = session({
    status: "input_required",
    pendingApproval: {
      requestId: "recovery",
      title: "Which database?",
      options: [],
      kind: "question",
      recoveryReason: "provider_restart",
    },
  });
  assert.match(notifyDecision(session({ status: "running" }), question)!.body, /^Answer required/);
  assert.match(notifyDecision(session({ status: "running" }), approval)!.body, /^Approval required/);
  assert.match(notifyDecision(session({ status: "running" }), recovery)!.body, /^Recovery required/);
});
