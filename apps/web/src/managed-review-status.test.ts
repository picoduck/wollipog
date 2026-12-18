import assert from "node:assert/strict";
import test from "node:test";
import type { SessionView } from "@wollipog/protocol";
import { inboxThreadChildState, sortInboxSessions } from "./inbox.js";
import { sessionBoardColumn, sessionFollowUp, sessionWorking, sessionsWithWorkingDescendants } from "./session-follow-up.js";
import { sessionHeaderStatusSummary, sessionRowStatus } from "./session-row-status.js";

function requester(reviews: Partial<NonNullable<SessionView["reviewRuns"]>>): SessionView {
  return { id: "requester", status: "idle", column: "review", pendingApproval: null,
    attention: { version: 1, humanActions: [], meaningfulAt: 1, acknowledgedRevision: null,
      result: { revision: "prior", at: 1, owner: "human" } },
    reviewRuns: { count: 2, active: 0, updatedAt: 10, ...reviews } } as unknown as SessionView;
}

function checkStatus(session: SessionView, label: string) {
  const row = sessionRowStatus(session);
  const header = sessionHeaderStatusSummary(session);
  assert.equal(row.lifecycle.meta.label, label);
  assert.equal(header.primary.meta.label, label);
  assert.doesNotMatch(row.details, /Ready for Review|Awaiting Prompt/);
  assert.ok(header.conditions.every(c => c.meta.label !== "Ready for Review"));
}

test("managed reviews keep the requester working through the last automatic delivery", () => {
  const final = { ...requester({}), id: "finished" };
  for (const [reviews, label] of [
    [{ active: 2 }, "Review in Progress"],
    [{ active: 1, pending: 1 }, "Review in Progress"],
    [{ pending: 2 }, "Review Result Pending"],
    [{ pending: 1 }, "Review Result Pending"],
  ] as const) {
    const session = requester(reviews);
    assert.equal(sessionWorking(session), true);
    assert.equal(sessionFollowUp(session).group, "working");
    assert.equal(inboxThreadChildState(session), "running");
    assert.equal(sortInboxSessions([session, final])[0]?.id, "finished");
    assert.ok(sessionsWithWorkingDescendants([final, { ...session, parentSessionId: final.id }]).has(final.id));
    assert.equal(sessionBoardColumn(session), "running");
    assert.equal(sessionBoardColumn({ ...session, column: "done" }), "done");
    checkStatus(session, label);
  }
  const continued = { ...requester({}), status: "running" as const };
  assert.equal(sessionFollowUp(continued).group, "working");
  const assessed = { ...continued, status: "idle" as const, attention: { ...continued.attention!,
    result: { revision: "assessment", at: 20, owner: "human" as const } } };
  assert.equal(sessionRowStatus(assessed).badge?.meta.label, "Ready for Review");
  assert.equal(sessionHeaderStatusSummary(assessed).secondary?.meta.label, "Ready for Review");
  assert.equal(sessionBoardColumn(assessed), "review");
});

test("late reviews of a stopped requester cannot keep its family working", () => {
  const parent = requester({});
  for (const status of ["stopped", "failed", "completed"] as const) {
    for (const reviews of [{ active: 1 }, { pending: 1 }]) {
      const ended = { ...requester(reviews), id: "ended", parentSessionId: parent.id, status };
      assert.equal(sessionWorking(ended), false);
      assert.equal(sessionsWithWorkingDescendants([parent, ended]).has(parent.id), false);
      assert.notEqual(inboxThreadChildState(ended), "running");
      assert.doesNotMatch(sessionRowStatus(ended).details, /Review in Progress|Review Result Pending/);
      assert.ok(sessionHeaderStatusSummary(ended).conditions.every(c => c.kind !== "managed_review"));
    }
  }
});

test("review failure delivery, blocked delivery and cancellation have distinct next steps", () => {
  const failed = requester({ pending: 1, pendingFailed: 1 });
  checkStatus(failed, "Failed Review Pending");
  assert.equal(sessionFollowUp(failed).group, "working");
  const blocked = requester({ interrupted: "blocked" });
  checkStatus(blocked, "Review Blocked");
  const mixed = requester({ active: 1, interrupted: "blocked" });
  checkStatus(mixed, "Review in Progress");
  assert.equal(sessionRowStatus(mixed).badge?.meta.label, "Review Blocked");
  assert.equal(sessionFollowUp(blocked).group, "needs_input");
  assert.equal(sessionBoardColumn(blocked), "input_required");
  const canceled = requester({ interrupted: "canceled" });
  assert.equal(sessionFollowUp(canceled).group, "ready_for_review", "cancellation alone does not supersede a result");
  assert.equal(sessionRowStatus(canceled).lifecycle.meta.label, "Review Canceled");
  assert.equal(sessionHeaderStatusSummary(canceled).secondary?.meta.label, "Ready for Review");
  canceled.attention!.acknowledgedRevision = "prior";
  checkStatus(canceled, "Review Canceled");
  assert.equal(sessionFollowUp(canceled).group, "quiet");
  assert.equal(sessionWorking(canceled), false);
  const active = requester({ active: 1, pending: 1 });
  assert.match(sessionRowStatus(active).details, /1 result awaits automatic delivery/);
  active.status = "running";
  assert.equal(sessionRowStatus(active).lifecycle.meta.label, "Running");
  assert.equal(sessionRowStatus(active).badge?.meta.label, "Review in Progress");
});

test("a person's question or approval outranks concurrent reviews", () => {
  for (const kind of ["question", "permission"] as const) {
    const session = requester({ active: 1, pending: 1 });
    session.pendingApproval = { kind, requestId: "q", title: "Approve", options: [] };
    session.attention!.humanActions = [{ requestId: "q", rank: 3, requestedAt: 3 }];
    assert.equal(sessionFollowUp(session).group, "needs_input");
    assert.equal(sessionBoardColumn(session), "review");
    assert.equal(sessionHeaderStatusSummary(session).secondary?.kind, "attention");
    assert.equal(sessionRowStatus(session).badge?.meta.label, sessionHeaderStatusSummary(session).secondary?.meta.label);
  }
});

test("live activity keeps review delivery and human priority visible (#5291)", () => {
  for (const [facts, label] of [
    [{ active: 1, pending: 1 }, "Review in Progress"],
    [{ pending: 1 }, "Review Result Pending"],
  ] as const) {
    const session = requester(facts);
    session.backgroundWorkState = "provider_running";
    checkStatus(session, label);
    assert.equal(sessionHeaderStatusSummary(session).secondary?.meta.label, "Background Work Running");
    assert.equal(sessionBoardColumn(session), "running");
    session.reviewRuns!.interrupted = "blocked";
    assert.equal(sessionHeaderStatusSummary(session).secondary?.meta.label, "Review Blocked");
    assert.equal(sessionBoardColumn(session), "input_required");
    assert.equal(sessionFollowUp(session).group, "needs_input");
    session.pendingApproval = { kind: "question", requestId: "q", title: "Continue?", options: [] };
    session.attention!.humanActions = [{ requestId: "q", rank: 3, requestedAt: 3 }];
    assert.equal(sessionBoardColumn(session), "review");
    assert.equal(sessionHeaderStatusSummary(session).secondary?.kind, "attention");
    assert.equal(sessionRowStatus(session).badge?.meta.label, "Answer Required");
  }
});
