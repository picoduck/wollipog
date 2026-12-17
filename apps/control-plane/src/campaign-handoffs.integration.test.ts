import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL,
  type CampaignForgePullRequestObservation, type CampaignPullRequestRef, type ControlPlaneToRunner,
  type RunnerMetadata, type RunnerToControlPlane } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub, RunnerRequestTimeoutError, RunnerRequestNotSentError } from "./hub.js";
import { SessionsService } from "./sessions.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { fakeScreenRuntime, settleScreens } from "./credential-screen-test-fixture.js";
import { projectCampaignStatusForUi } from "./campaign-status-compatibility.js";
import { recoveryCoordinate } from "./campaign-recovery.js";
import type { ForgeReadResult } from "./campaign-forge-observations.js";

/** A Full Control campaign over picoduck/wollipog#4070 with two children and two original items.
 * The real control plane, ledger and services; synthetic forge facts and runner answers only. */
function fixture(completion: "retain" | "stop_and_archive" = "retain") {
  const db = ControlPlaneDb.open(":memory:");
  const identity = db.localIdentityContext();
  const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
    workspaces: [{ id: "w", name: "Repo", path: "/repos/test" }], agents: [{ id: "agent", name: "Agent",
      command: "codex", args: [], env: {}, driver: "codex-app-server", available: true }] };
  db.registerRunner(metadata, 1, PROTOCOL_VERSION);
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  policy.behavior.completion = completion;
  policy.issueScope = { repository: "picoduck/wollipog", issueNumbers: [4070], revision: 1,
    authorizedByUserId: identity.userId, authorizedAt: 1 };
  policy.issueNumbers = [4070];
  for (const id of ["root", "child", "other"]) {
    db.createSession({ id, runnerId: "r", workspaceId: "w", agentId: "agent", title: id,
      useWorktree: false, driver: "codex-app-server", config: { model: "gpt-6.1-sol" }, now: 1,
      scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } },
      ...(id !== "root" ? { parentSessionId: "root" } : { role: "orchestrator", orchestratorPolicy: policy,
        parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } } }) });
    db.updateSessionStatus(id, "running", 2);
  }
  const hub = new Hub(db);
  hub.isRunnerOnline = () => true;
  hub.sessionChangedById = () => {};
  hub.sendToRunner = () => true;
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
  svc.setDecisionRuntime(fakeScreenRuntime(db, () => ({ verdict: "discusses" })).runtime);
  const enabled = svc.setCampaignControl("root", { mode: "full_control", objective: "Implement #4070",
    operations: ["implementation_question", "question", "tool_approval"], delegatablePolicyIds: [] }, 1,
  { ...identity, kind: "human", actorId: identity.userId });
  assert.ok(enabled.ok, enabled.error ?? "admission failed");
  // History is already local in these fixtures; nothing needs fetching from a runner.
  svc.hydrateHistory = async () => {};
  const plan = svc.recordCampaignPlan("root", { planComplete: true, items: [
    { key: "original:4070:delivery", title: "Record Delivery", issue: { repository: "picoduck/wollipog", number: 4070 } },
    { key: "original:4070:advisory", title: "File the Advisory", issue: { repository: "picoduck/wollipog", number: 4070 } },
  ] });
  assert.ok(plan.ok, plan.error ?? "plan refused");
  const [delivery, advisory] = plan.data!.items.map((item) => item.workItemId) as [string, string];
  const report = (id: string, text = "Done.") => db.appendEvent(id, { kind: "agent_message", text, final: true }, Date.now()).seq;
  return { db, hub, svc, delivery, advisory, report, metadata };
}

type Fixture = ReturnType<typeof fixture>;

for (const later of ["none", "notice", "prompt", "unknown_notice", "assignment", "report", "no_report"] as const) {
  test(`failed child report finality: ${later} (#4400)`, async () => {
    const h = fixture();
    try {
      assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
      const seq = later === "no_report" ? 1 : h.report("child");
      if (later === "notice") {
        // Server staging, not a payload flag or a recognizable notice string, establishes origin.
        h.db.stageRestartNotice({ occurrenceIds: [], command: { commandId: "notice", sessionId: "child", runnerId: "r",
          payloadJson: "{}", payloadSha256: "test", now: Date.now(), expiresAt: Date.now() + 1000 } });
      }
      if (["notice", "prompt", "unknown_notice"].includes(later)) h.db.appendEvent("child", {
        kind: "user_message", text: "Identical notice-looking text", commandId: later === "notice" ? "notice" : "unknown",
      }, Date.now());
      if (later === "report") h.report("child", "A later completed report.");
      if (later === "assignment") assert.ok(h.svc.assignCampaignWorkItem("root", {
        workItemId: h.advisory, childSessionId: "child",
      }).ok);
      h.db.updateSessionStatus("child", "failed", Date.now());
      const acceptable = later === "none" || later === "notice";
      const verify = h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: seq, followUpsAccounted: true });
      assert.equal(verify.ok, acceptable, verify.error ?? "verification result");
      assert.equal(h.db.campaignChildReportVerified("root", "child"), acceptable);
      const record = () => h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
        report: { childSessionId: "child", reportEventSeq: seq } });
      if (!acceptable && later !== "assignment") assert.equal((await record()).ok, false);
      if (later !== "assignment") assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.delivery, endAttempt: { reason: "failed" } }).ok);
      const recorded = await record();
      assert.equal(recorded.ok, acceptable || later === "assignment", recorded.error ?? "delivery result");
      assert.equal(h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!.primaryState === "delivered", acceptable || later === "assignment");
    } finally { h.db.close(); }
  });
}

test("a failed child's open attempt can record delivery from its standing report (#4400)", async () => {
  const h = fixture();
  try {
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
    const seq = h.report("child");
    h.db.updateSessionStatus("child", "failed", Date.now());
    const result = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
      report: { childSessionId: "child", reportEventSeq: seq } });
    assert.ok(result.ok, result.error ?? "delivery refused");
    assert.equal(result.data!.item.primaryState, "delivered");
  } finally { h.db.close(); }
});

for (const createdAt of [99, 201]) for (const deliveredBeforeReport of [false, true]) test(`failed report uses prompt event order, command time=${createdAt}, prior delivery=${deliveredBeforeReport} (#4400)`, () => {
  const h = fixture();
  try {
    // Clock skew must not establish ordering between a CP command and a runner report.
    const send = () => {
      h.db.stageSessionPromptCommand({ commandId: "real-prompt", sessionId: "child", runnerId: "r",
        payloadJson: "{}", payloadSha256: "test", now: createdAt, expiresAt: Date.now() + 200_000 });
      h.db.markSessionPromptCommandSent("real-prompt", "sent-request", createdAt + 1, Date.now() + 200_000);
    };
    if (deliveredBeforeReport) {
      send();
      h.db.appendEvent("child", { kind: "user_message", text: "Real work", commandId: "real-prompt" }, 100);
    }
    const seq = h.db.appendEvent("child", { kind: "agent_message", final: true, text: "Completed work" }, 101).seq;
    if (!deliveredBeforeReport) send();
    h.db.updateSessionStatus("child", "idle", 102);
    assert.ok(h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: seq, followUpsAccounted: true }).ok);
    h.db.updateSessionStatus("child", "failed", 103);
    assert.equal(h.db.durableFinalReportSeq("child"), deliveredBeforeReport ? seq : null);
    assert.equal(h.db.campaignChildReportVerified("root", "child"), deliveredBeforeReport);
    assert.equal(h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: seq,
      followUpsAccounted: true }).ok, deliveredBeforeReport);
  } finally { h.db.close(); }
});

for (const ordering of ["sent", "retried_later", "queued"] as const) test(`uncertain command awaiting its receipt: ${ordering} (#4400)`, () => {
  const h = fixture();
  try {
    h.db.stageSessionPromptCommand({ commandId: "receipt", sessionId: "child", runnerId: "r",
      payloadJson: "{}", payloadSha256: "test", now: 1000, expiresAt: Date.now() + 200_000 });
    h.db.markSessionPromptCommandSent("receipt", "first", 1001, Date.now() + 200_000);
    if (ordering === "queued") h.db.recordSessionPromptCommandReceipt({ commandId: "receipt", sessionId: "child",
      runnerId: "r", state: "queued", revision: 1, now: 1002 });
    const seq = h.report("child");
    if (ordering === "retried_later") h.db.markSessionPromptCommandSent("receipt", "retry", 1002, Date.now() + 200_000);
    h.db.updateSessionStatus("child", "idle", Date.now());
    assert.ok(h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: seq, followUpsAccounted: true }).ok);
    h.db.updateSessionStatus("child", "failed", Date.now());
    assert.equal(h.db.durableFinalReportSeq("child"), null);
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false);
  } finally { h.db.close(); }
});

for (const dirty of [false, true]) test(`successor delivery settles failed child, preserved worktree=${dirty} (#4400)`, () => {
  const h = fixture("stop_and_archive");
  try {
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
    h.db.updateSessionStatus("child", "failed", Date.now());
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.delivery, endAttempt: { reason: "failed" } }).ok);
    if (dirty) h.db.raw().prepare("UPDATE sessions SET worktree_path=? WHERE id='child'").run("/preserved/dirty");
    assert.equal(h.db.campaignChildFailureSuperseded("root", "child"), false, "failure never proves delivery");
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "other" }).ok);
    h.db.updateSessionStatus("other", "completed", Date.now());
    const verified = h.svc.verifyCampaignChild("root", { childSessionId: "other", reportEventSeq: h.report("other"),
      followUpsAccounted: true, workItem: { id: h.delivery, outcome: "delivered" } });
    assert.ok(verified.ok, verified.error ?? "verification refused");
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false, "no invented report verification");
    assert.equal(h.db.campaignChildFailureSuperseded("root", "child"), true);
    assert.ok(handOff(h, h.advisory, "human").ok);
    h.db.updateSessionStatus("root", "idle", Date.now());
    assert.equal(h.db.campaignProjection("root")!.status, "complete_needs_cleanup");
    assert.equal(h.db.campaignProjection("root")!.children.blocked, 0);
    if (dirty) assert.equal(h.db.campaignProjection("root")!.cleanupWorktrees?.[0]?.path, "/preserved/dirty");
  } finally { h.db.close(); }
});

test("failed at creation with no report does not hold an otherwise completed campaign (#4400)", () => {
  const h = fixture();
  try {
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
    h.db.updateSessionStatus("child", "failed", Date.now());
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.delivery, endAttempt: { reason: "failed" } }).ok);
    assert.ok(h.svc.setArchived("child", true).ok);
    for (const workItemId of [h.delivery, h.advisory]) {
      assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId, childSessionId: "other" }).ok);
      h.db.updateSessionStatus("other", "idle", Date.now());
      const result = h.svc.verifyCampaignChild("root", { childSessionId: "other", reportEventSeq: h.report("other"),
        followUpsAccounted: true, workItem: { id: workItemId, outcome: "delivered" } });
      assert.ok(result.ok, result.error ?? "verification refused");
    }
    h.db.updateSessionStatus("root", "idle", Date.now());
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false);
    assert.equal(h.db.campaignProjection("root")!.status, "verified_complete");
  } finally { h.db.close(); }
});

/** Both children report and are verified; `child` delivers `delivery` through its open attempt. */
function finishChildren(h: Fixture, completion: "retain" | "stop_and_archive" = "retain") {
  assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
  for (const id of ["child", "other"]) {
    h.db.updateSessionStatus(id, completion === "retain" ? "idle" : "completed", Date.now());
    const verified = h.svc.verifyCampaignChild("root", { childSessionId: id, reportEventSeq: h.report(id), followUpsAccounted: true,
      ...(id === "child" ? { workItem: { id: h.delivery, outcome: "delivered" as const } } : {}) });
    assert.ok(verified.ok, verified.error ?? "verification refused");
  }
  h.db.updateSessionStatus("root", "idle", Date.now());
}

const handOff = (h: Fixture, workItemId: string, responsibleActor: "human" | "external" | "orchestrator" | "child") =>
  h.svc.updateCampaignWorkItem("root", { workItemId, handoff: { responsibleActor,
    reason: "Private vulnerability reporting refused the agent's account.",
    nextAction: "File the advisory from a maintainer account." } });

test("a campaign whose only unfinished work is handed to a person completes with handoffs (#4070)", () => {
  const h = fixture();
  try {
    finishChildren(h);
    assert.equal(h.db.campaignProjection("root")!.status, "stuck", "an unhanded original item still holds the campaign");
    assert.equal(h.db.campaignProjection("root")!.handoffs, undefined);

    for (const actor of ["orchestrator", "child"] as const) {
      assert.ok(handOff(h, h.advisory, actor).ok);
      assert.equal(h.db.campaignProjection("root")!.status, "stuck", `a handoff to ${actor} is still agent work`);
    }

    assert.ok(handOff(h, h.advisory, "human").ok);
    const projection = h.db.campaignProjection("root")!;
    assert.equal(projection.status, "complete_needs_cleanup");
    assert.equal(h.db.campaignStatusOnly("root"), "complete_needs_cleanup", "the summary status agrees with the projection");
    assert.equal(projection.handoffs?.total, 1);
    assert.deepEqual(projection.handoffs?.items.map((item) => [item.workItemId, item.title, item.issue?.number,
      item.handoff.responsibleActor, item.handoff.reason, item.handoff.nextAction]), [[h.advisory, "File the Advisory", 4070,
      "human", "Private vulnerability reporting refused the agent's account.", "File the advisory from a maintainer account."]]);
    // The counts a terminal campaign reports: everything else delivered, nothing outstanding.
    assert.deepEqual(projection.work?.counts.byState, { planned: 1, queued: 0, running: 0, waiting: 0, blocked: 0,
      delivered: 1, cancelled: 0, removed: 0 });
    assert.deepEqual(projection.work?.obligations, { verification: 0, adjudication: 0, publication: 0, cleanup: 0 });
    assert.deepEqual([projection.children.active, projection.children.blocked, projection.children.verified], [0, 0, 2]);
    // Terminal: no continuation, Campaign Elapsed ends, and recovery reads as resolved without a warning.
    assert.equal(h.db.campaignContinuationAdmission("root").state, "lifecycle_held");
    assert.notEqual(projection.work?.elapsed.endedAt, null);
    assert.equal(projection.recovery?.automation?.reason, undefined);
    assert.equal(projection.recovery?.blocked, 0);
    assert.ok(projection.recovery?.records.every((record) => record.state === "resolved"));
    // The handoff is on the item itself, and the item stays unfinished: nothing was dropped.
    const item = h.db.campaignWorkLedger.detail("root", h.advisory, Date.now())!;
    assert.equal(item.primaryState, "planned");
    assert.equal(item.handoff?.responsibleActor, "human");
    // An outside party is a handoff too.
    assert.ok(handOff(h, h.advisory, "external").ok);
    assert.equal(h.db.campaignProjection("root")!.status, "complete_needs_cleanup");
  } finally { h.db.close(); }
});

test("new unhanded work, or an agent taking the item back, reopens a campaign completed with handoffs", () => {
  const h = fixture();
  try {
    finishChildren(h);
    assert.ok(handOff(h, h.advisory, "human").ok);
    assert.equal(h.db.campaignProjection("root")!.status, "complete_needs_cleanup");
    assert.equal(h.db.campaignWorkLedger.summary("root", { campaignCreatedAt: 1, complete: true, childSessionIds: [],
      cleanupPending: 0 }).elapsed.endedAt !== null, true);

    const added = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: "follow-up:docs", title: "Docs",
      origin: "follow_up" }] });
    assert.ok(added.ok, added.error ?? "refused");
    const docs = added.data!.items[0]!.workItemId;
    const reopened = h.db.campaignProjection("root")!;
    assert.equal(reopened.status, "stuck", "unhanded follow-up work is agent work");
    assert.equal(reopened.handoffs?.total, 1, "the handed-off item stays listed while the campaign is open");
    assert.equal(reopened.work?.elapsed.endedAt, null, "Campaign Elapsed resumes");
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: docs,
      commitment: { state: "scope_removed", reason: "Folded into the advisory." } }).ok);
    assert.equal(h.db.campaignProjection("root")!.status, "complete_needs_cleanup");

    // Assigning the item again clears its handoff: the agent took it back.
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.advisory, childSessionId: "other" }).ok);
    assert.equal(h.db.campaignWorkLedger.detail("root", h.advisory, Date.now())!.handoff, null);
    const taken = h.db.campaignProjection("root")!;
    assert.notEqual(taken.status, "complete_needs_cleanup");
    assert.equal(taken.handoffs, undefined);
  } finally { h.db.close(); }
});

test("queued, running, or unverified work beside a handoff keeps the campaign out of the terminal state", () => {
  const h = fixture();
  try {
    finishChildren(h);
    assert.ok(handOff(h, h.advisory, "human").ok);
    assert.equal(h.db.campaignProjection("root")!.status, "complete_needs_cleanup");

    // Queued, never dispatched.
    const queued = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: "follow-up:queued",
      title: "Queued Follow-Up", origin: "follow_up", dispatchState: "queued" }] });
    assert.ok(queued.ok, queued.error ?? "refused");
    const queuedId = queued.data!.items[0]!.workItemId;
    let projection = h.db.campaignProjection("root")!;
    assert.equal(projection.work?.counts.byState.queued, 1);
    assert.equal(projection.status, "stuck");

    // Assigned to a child that has finished its turn: the Orchestrator owes a verification.
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: queuedId, childSessionId: "other" }).ok);
    projection = h.db.campaignProjection("root")!;
    assert.equal(projection.work?.obligations.verification, 1);
    assert.notEqual(projection.status, "complete_needs_cleanup");

    // The child is working on it again.
    h.db.updateSessionStatus("other", "running", Date.now());
    projection = h.db.campaignProjection("root")!;
    assert.equal(projection.work?.counts.byState.running, 1);
    assert.equal(projection.status, "active");
    assert.equal(projection.handoffs?.total, 1, "the owner's item stays listed throughout");
  } finally { h.db.close(); }
});

test("older dashboards read Complete, Needs Cleanup as an existing value that is never active work (#4070, #4146)", () => {
  const h = fixture();
  try {
    finishChildren(h);
    assert.ok(handOff(h, h.advisory, "human").ok);
    const session = h.db.getSession("root")!;
    // #4146: handed-off work is cleanup the owner settles, so a current server reports it as
    // Complete, Needs Cleanup; v275-v296 dashboards read it as Complete with Handoffs.
    assert.equal(session.fullControlCampaignStatus, "complete_needs_cleanup");
    assert.equal(session.orchestratorCampaign?.status, "complete_needs_cleanup");
    const legacy = projectCampaignStatusForUi({ type: "session_upsert", session },
      RUNNER_CAPABILITY_MIN_PROTOCOL.campaignHandoffs - 1);
    assert.equal(legacy.session.fullControlCampaignStatus, "waiting_human");
    assert.equal(legacy.session.orchestratorCampaign?.status, "waiting_human");
    assert.equal(session.fullControlCampaignStatus, "complete_needs_cleanup", "the projection copies, never mutates");
    const handoffsDashboard = projectCampaignStatusForUi({ session }, RUNNER_CAPABILITY_MIN_PROTOCOL.campaignActivityStatus - 1);
    assert.equal(handoffsDashboard.session.fullControlCampaignStatus, "complete_with_handoffs");
    const listed = projectCampaignStatusForUi({ sessions: [session] }, null);
    assert.equal(listed.sessions[0]!.orchestratorCampaign?.status, "waiting_human");
    const current = { session };
    assert.equal(projectCampaignStatusForUi(current, PROTOCOL_VERSION), current);
    const projection = h.db.campaignProjection("root")!;
    assert.equal(projectCampaignStatusForUi(projection, 200).status, "waiting_human");
    const identity = h.db.localIdentityContext();
    const person = { ...identity, kind: "human" as const, actorId: identity.userId };
    assert.equal(JSON.parse(h.db.sessionListJsonForPrincipal(person, false, true, 274))
      .sessions.find((row: { id: string }) => row.id === "root").fullControlCampaignStatus, "waiting_human");
    assert.equal(JSON.parse(h.db.sessionListJsonForPrincipal(person, false, true, 296))
      .sessions.find((row: { id: string }) => row.id === "root").fullControlCampaignStatus, "complete_with_handoffs");
  } finally { h.db.close(); }
});

/** `child` works on `delivery`, reports, and is reused for `advisory` before anyone verified it. */
function reusedChild() {
  const h = fixture();
  assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
  h.db.updateSessionStatus("child", "idle", Date.now());
  const draftReport = h.report("child", "Draft ready for review.");
  const firstReport = h.report("child", "Delivered through PR 4088.");
  const reassigned = h.svc.assignCampaignWorkItem("root", { workItemId: h.advisory, childSessionId: "child" });
  assert.ok(reassigned.ok, reassigned.error ?? "refused");
  assert.deepEqual(reassigned.data!.closedAttempts.map((attempt) => [attempt.workItemId, attempt.endReason]),
    [[h.delivery, "reassigned"]]);
  const laterReport = h.report("child", "Advisory drafted.");
  h.db.updateSessionStatus("other", "idle", Date.now());
  for (const id of ["child", "other"]) {
    const verified = h.svc.verifyCampaignChild("root", { childSessionId: id, followUpsAccounted: true,
      reportEventSeq: id === "child" ? laterReport : h.report(id),
      ...(id === "child" ? { workItem: { id: h.advisory, outcome: "delivered" as const } } : {}) });
    assert.ok(verified.ok, verified.error ?? "refused");
  }
  h.db.updateSessionStatus("root", "idle", Date.now());
  return { ...h, draftReport, firstReport, laterReport };
}

for (const terminal of ["stopped", "failed"] as const) test(`closed-attempt delivery survives later ${terminal} status (#4400)`, async () => {
  const h = reusedChild();
  try {
    if (terminal === "stopped") h.db.updateSessionStatus("child", "stopped", Date.now(), { cause: "requested" });
    else h.db.updateSessionStatus("child", "failed", Date.now());
    const result = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
      report: { childSessionId: "child", reportEventSeq: h.firstReport } });
    assert.ok(result.ok, result.error ?? "closed-attempt delivery refused");
    assert.equal(result.data!.item.primaryState, "delivered");
  } finally { h.db.close(); }
});

test("a work-carrying review continuation still supersedes a verified report (#4400)", () => {
  const h = fixture();
  try {
    const seq = h.report("child");
    h.db.updateSessionStatus("child", "idle", Date.now());
    assert.ok(h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: seq, followUpsAccounted: true }).ok);
    h.db.stageReviewContinuation({ reviewSessionIds: [], command: { commandId: "review", sessionId: "child", runnerId: "r",
      payloadJson: "{}", payloadSha256: "test", now: Date.now(), expiresAt: Date.now() + 1000 } });
    const message = { kind: "user_message" as const, text: "Handle the review", commandId: "review" };
    h.db.appendEvent("child", message, Date.now());
    h.db.invalidateCampaignReportsForLiveEvent("child", message, Date.now());
    h.db.updateSessionStatus("child", "failed", Date.now());
    assert.equal(h.db.durableFinalReportSeq("child"), null);
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false);
  } finally { h.db.close(); }
});

test("the Orchestrator records delivery after reuse from the child's exact report inside the reassigned attempt", async () => {
  const h = reusedChild();
  try {
    assert.equal(h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!.primaryState, "planned");
    assert.equal(h.db.campaignProjection("root")!.status, "stuck", "the reused child's earlier item cannot finish");
    // verify_campaign_child records only the child's open attempt.
    assert.equal(h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: h.firstReport,
      followUpsAccounted: true, workItem: { id: h.delivery, outcome: "delivered" } }).status, 409);

    const refuse = async (report: { childSessionId: string; reportEventSeq: number }, pattern: RegExp) => {
      const result = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery, report });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", pattern);
    };
    await refuse({ childSessionId: "child", reportEventSeq: h.laterReport }, /not inside the child's attempt/u);
    await refuse({ childSessionId: "child", reportEventSeq: h.draftReport }, /last report before its attempt on this work item closed/u);
    await refuse({ childSessionId: "other", reportEventSeq: h.db.durableFinalReportSeq("other")! }, /never had an attempt/u);
    assert.equal(h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!.deliveries?.length, 0);

    const recorded = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
      report: { childSessionId: "child", reportEventSeq: h.firstReport }, note: "Reused before verification." });
    assert.ok(recorded.ok, recorded.error ?? "refused");
    const item = recorded.data!.item;
    assert.equal(item.primaryState, "delivered");
    assert.deepEqual(item.attempts.map((attempt) => attempt.endReason), ["reassigned"], "the attempt history is kept");
    assert.deepEqual(item.verifications.map((verification) => [verification.attemptId, verification.outcome, verification.report.seq]),
      [[item.attempts[0]!.id, "delivered", h.firstReport]]);
    assert.deepEqual(recorded.data!.delivery.report, { childSessionId: "child", attemptId: item.attempts[0]!.id, seq: h.firstReport });
    assert.equal(h.db.campaignProjection("root")!.status, "verified_complete");

    // The same evidence again is a no-op; other evidence for a delivered item is refused.
    const revision = h.db.campaignWorkLedger.revision("root");
    const repeated = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
      report: { childSessionId: "child", reportEventSeq: h.firstReport } });
    assert.ok(repeated.ok, repeated.error ?? "refused");
    assert.equal(repeated.data!.delivery.id, recorded.data!.delivery.id);
    assert.equal(h.db.campaignWorkLedger.revision("root"), revision);
    // Last, since a new prompt starts another turn of the child: only a top-level report is evidence.
    const prompt = h.db.appendEvent("child", { kind: "user_message", text: "Status?" }, Date.now()).seq;
    await refuse({ childSessionId: "child", reportEventSeq: prompt }, /not a completed top-level agent response/u);
  } finally { h.db.close(); }
});

const merged = (overrides: Partial<CampaignForgePullRequestObservation> = {}): CampaignForgePullRequestObservation => ({
  state: "merged", draft: false, headSha: "a".repeat(40), baseRef: "main", reviewDecision: "approved",
  checks: { state: "passing", passing: 1, failing: 0, pending: 0 },
  requiredChecks: { state: "passing", passing: 1, failing: 0, pending: 0 },
  mergeQueue: null, mergeCommitSha: "b".repeat(40), defaultBranch: "main", ...overrides,
});

test("delivery from merged pull requests is checked against the forge now, never taken from the claim", async () => {
  const h = reusedChild();
  try {
    const refs = [{ repository: "picoduck/wollipog", number: 4088 }, { repository: "picoduck/wollipog", number: 4099 }];
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.delivery, stage: { stage: "merged", pullRequests: refs } }).ok);
    let forge = new Map<number, CampaignForgePullRequestObservation | undefined>();
    const reads: CampaignPullRequestRef[][] = [];
    h.svc.campaignForgeReadNow = async (_campaignId, asked) => {
      reads.push([...asked]);
      return asked.map((ref): ForgeReadResult => forge.get(ref.number)
        ? { ref, observation: forge.get(ref.number)! } : { ref, failure: "forge_not_found" });
    };
    const attempt = async (pullRequests: CampaignPullRequestRef[]) =>
      h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery, pullRequests });

    // Refused before any forge read: another repository, or a pull request the stage does not name.
    assert.match((await attempt([{ repository: "picoduck/other", number: 4088 }])).error ?? "", /not in the campaign repository/u);
    assert.match((await attempt([{ repository: "picoduck/wollipog", number: 5000 }])).error ?? "", /not named by the work item's reported stage/u);
    assert.equal(reads.length, 0);
    // Refused by what the forge reports now.
    forge = new Map([[4088, merged()], [4099, merged({ state: "open", mergeCommitSha: null })]]);
    assert.match((await attempt(refs)).error ?? "", /4099 is not merged/u);
    forge = new Map([[4088, merged()], [4099, merged({ baseRef: "release" })]]);
    assert.match((await attempt(refs)).error ?? "", /merged into release, not the default branch main/u);
    forge = new Map([[4088, merged()], [4099, merged({ defaultBranch: undefined })]]);
    assert.match((await attempt(refs)).error ?? "", /does not report the repository's default branch/u);
    forge = new Map([[4088, merged()]]);
    assert.match((await attempt(refs)).error ?? "", /could not be read from the forge \(forge_not_found\)/u);
    h.svc.campaignForgeReadNow = async () => null;
    assert.match((await attempt(refs)).error ?? "", /could not read the forge/u);
    assert.equal(h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!.primaryState, "planned");

    forge = new Map([[4088, merged({ mergeCommitSha: "c".repeat(40) })], [4099, merged()]]);
    h.svc.campaignForgeReadNow = async (_campaignId, asked) => asked.map((ref) => ({ ref, observation: forge.get(ref.number)! }));
    const recorded = await attempt(refs);
    assert.ok(recorded.ok, recorded.error ?? "refused");
    assert.equal(recorded.data!.item.primaryState, "delivered");
    assert.deepEqual(recorded.data!.delivery.pullRequests.map((pr) => [pr.number, pr.mergeCommitSha, pr.baseRef]),
      [[4088, "c".repeat(40), "main"], [4099, "b".repeat(40), "main"]]);
    assert.equal(recorded.data!.delivery.report, null);
    assert.equal(recorded.data!.item.verifications.length, 0, "a pull request alone is not a verified child report");
    assert.equal(h.db.campaignProjection("root")!.status, "verified_complete");
  } finally { h.db.close(); }
});

test("delivery from pull requests resolves a seed-granted Custom launch repository and fails closed on conflicting sources (#5109)", async () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    const identity = db.localIdentityContext();
    const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
      workspaces: [{ id: "w", name: "Repo", path: "/repos/test" }], agents: [{ id: "agent", name: "Agent",
        command: "codex", args: [], env: {}, driver: "codex-app-server", available: true }] };
    db.registerRunner(metadata, 1, PROTOCOL_VERSION);
    const seedPolicy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    delete seedPolicy.issueScope;
    delete seedPolicy.repositories;
    delete seedPolicy.control;
    delete seedPolicy.issueScopeSeed;
    seedPolicy.issueNumbers = [5109];
    seedPolicy.issueNumbersSource = "human_launch_request";
    seedPolicy.issueNumbersRepository = "Team/Repo";
    db.createSession({ id: "root", runnerId: "r", workspaceId: "w", agentId: "agent", title: "root",
      useWorktree: false, driver: "codex-app-server", config: { model: "gpt-6.1-sol" }, now: 1,
      scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } },
      role: "orchestrator", orchestratorPolicy: seedPolicy,
      parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } } });
    db.updateSessionStatus("root", "running", 2);

    const hub = new Hub(db);
    hub.isRunnerOnline = () => true;
    hub.sessionChangedById = () => {};
    hub.sendToRunner = () => true;
    const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
    svc.hydrateHistory = async () => {};

    let forgeReads = 0;
    svc.campaignForgeReadNow = async (_campaignId, asked) => {
      forgeReads += 1;
      return asked.map((ref) => ({ ref, observation: merged() }));
    };
    const setPolicy = (policy: typeof seedPolicy) => {
      db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id='root'").run(JSON.stringify(policy));
    };
    const addMergedItem = (key: string, pullRequest: CampaignPullRequestRef, issue?: { repository: string; number: number }) => {
      const planned = svc.recordCampaignPlan("root", { planComplete: true, items: [{ key, title: key, ...(issue ? { issue } : {}) }] });
      assert.ok(planned.ok, planned.error ?? `plan ${key} refused`);
      const workItemId = planned.data!.items[0]!.workItemId;
      const updated = svc.updateCampaignWorkItem("root", { workItemId, stage: { stage: "merged", pullRequests: [pullRequest] } });
      assert.ok(updated.ok, updated.error ?? `stage ${key} refused`);
      return workItemId;
    };

    // 1. Seed-granted Custom campaign with no issueScope: issue-less item in launch repository records delivery.
    const seedIssueless = addMergedItem("seed:issueless", { repository: "team/repo", number: 5120 });
    const seedRecorded = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: seedIssueless, pullRequests: [{ repository: "team/repo", number: 5120 }],
    });
    assert.ok(seedRecorded.ok, seedRecorded.error ?? "seed-granted issue-less delivery refused");
    assert.equal(seedRecorded.data!.item.primaryState, "delivered");
    assert.equal(forgeReads, 1);

    // Other-repository PR is refused before any forge read, even when the work item names an issue in that repo.
    forgeReads = 0;
    const seedWrongRepo = addMergedItem("seed:wrong-repo", { repository: "other/repo", number: 5121 });
    const wrongRepoResult = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: seedWrongRepo, pullRequests: [{ repository: "other/repo", number: 5121 }],
    });
    assert.equal(wrongRepoResult.status, 409);
    assert.match(wrongRepoResult.error ?? "", /not in the campaign repository team\/repo/u);

    const seedOtherIssue = addMergedItem("seed:other-issue", { repository: "other/repo", number: 5122 },
      { repository: "other/repo", number: 99 });
    const otherIssueResult = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: seedOtherIssue, pullRequests: [{ repository: "other/repo", number: 5122 }],
    });
    assert.equal(otherIssueResult.status, 409);
    assert.match(otherIssueResult.error ?? "", /not in the campaign repository team\/repo/u);
    assert.equal(forgeReads, 0);

    // Agreeing recorded repositories keep resolving the launch repository for issue-less items.
    const agreeingPolicy = structuredClone(seedPolicy);
    agreeingPolicy.repositories = [
      { repository: "Team/Repo", locationIds: ["loc_launch"] },
      { repository: "Other/Repo", locationIds: ["loc_other"] },
    ];
    setPolicy(agreeingPolicy);
    const agreeingItem = addMergedItem("seed:agreeing", { repository: "Team/Repo", number: 5123 });
    const agreeingRecorded = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: agreeingItem, pullRequests: [{ repository: "Team/Repo", number: 5123 }],
    });
    assert.ok(agreeingRecorded.ok, agreeingRecorded.error ?? "agreeing launch repository delivery refused");
    assert.equal(agreeingRecorded.data!.item.primaryState, "delivered");
    assert.equal(forgeReads, 1);

    // 2. Conflicting recorded launch sources fail closed before any forge read, with or without an item issue.
    forgeReads = 0;
    const conflictedPolicy = structuredClone(seedPolicy);
    conflictedPolicy.repositories = [{ repository: "other/repo", locationIds: ["loc_other"] }];
    setPolicy(conflictedPolicy);

    const conflictIssueless = addMergedItem("conflict:issueless", { repository: "team/repo", number: 5124 });
    const conflictLaunchIssue = addMergedItem("conflict:launch-issue", { repository: "team/repo", number: 5125 },
      { repository: "team/repo", number: 5109 });
    const conflictOtherIssue = addMergedItem("conflict:other-issue", { repository: "other/repo", number: 5126 },
      { repository: "other/repo", number: 5109 });
    for (const [workItemId, pr] of [
      [conflictIssueless, { repository: "team/repo", number: 5124 }],
      [conflictLaunchIssue, { repository: "team/repo", number: 5125 }],
      [conflictOtherIssue, { repository: "other/repo", number: 5126 }],
    ] as const) {
      const refused = await svc.recordCampaignWorkItemDelivery("root", { workItemId, pullRequests: [pr] });
      assert.equal(refused.status, 409, `expected 409 conflict for ${workItemId}`);
      assert.match(refused.error ?? "", /recorded launch repositories disagree/i);
      assert.equal(db.campaignWorkLedger.detail("root", workItemId, Date.now())!.deliveries?.length, 0);
    }
    assert.equal(forgeReads, 0);

    // A launch-source conflict introduced while the forge read is in flight is caught on re-check,
    // both when the forge read succeeds and when it fails (returns null).
    setPolicy(seedPolicy);
    const inFlightItem = addMergedItem("conflict:in-flight", { repository: "team/repo", number: 5127 });
    let resolveForge!: (results: ForgeReadResult[] | null) => void;
    svc.campaignForgeReadNow = (_campaignId, asked) => new Promise((resolve) => {
      resolveForge = (results) => resolve(results === null ? null
        : results.length ? results : asked.map((ref) => ({ ref, observation: merged() })));
    });
    const inFlight = svc.recordCampaignWorkItemDelivery("root", {
      workItemId: inFlightItem, pullRequests: [{ repository: "team/repo", number: 5127 }],
    });
    await new Promise((resolve) => setImmediate(resolve));
    setPolicy(conflictedPolicy);
    resolveForge([]);
    const inFlightResult = await inFlight;
    assert.equal(inFlightResult.status, 409);
    assert.match(inFlightResult.error ?? "", /recorded launch repositories disagree/i);
    assert.equal(db.campaignWorkLedger.detail("root", inFlightItem, Date.now())!.deliveries?.length, 0);

    setPolicy(seedPolicy);
    const inFlightFailedRead = svc.recordCampaignWorkItemDelivery("root", {
      workItemId: inFlightItem, pullRequests: [{ repository: "team/repo", number: 5127 }],
    });
    await new Promise((resolve) => setImmediate(resolve));
    setPolicy(conflictedPolicy);
    resolveForge(null);
    const inFlightFailedResult = await inFlightFailedRead;
    assert.equal(inFlightFailedResult.status, 409);
    assert.match(inFlightFailedResult.error ?? "", /recorded launch repositories disagree/i);
    assert.equal(db.campaignWorkLedger.detail("root", inFlightItem, Date.now())!.deliveries?.length, 0);

    // When the policy stays valid, a failed forge read still reports the runner error.
    setPolicy(seedPolicy);
    const runnerFailedRead = svc.recordCampaignWorkItemDelivery("root", {
      workItemId: inFlightItem, pullRequests: [{ repository: "team/repo", number: 5127 }],
    });
    await new Promise((resolve) => setImmediate(resolve));
    resolveForge(null);
    const runnerFailedResult = await runnerFailedRead;
    assert.equal(runnerFailedResult.status, 409);
    assert.match(runnerFailedResult.error ?? "", /could not read the forge/u);
    assert.equal(db.campaignWorkLedger.detail("root", inFlightItem, Date.now())!.deliveries?.length, 0);

    // Restore synchronous forge stub for remaining cases.
    svc.campaignForgeReadNow = async (_campaignId, asked) => {
      forgeReads += 1;
      return asked.map((ref) => ({ ref, observation: merged() }));
    };

    // 3. Campaigns with an issueScope keep using issueScope.repository unchanged.
    forgeReads = 0;
    const scopedPolicy = structuredClone(conflictedPolicy);
    scopedPolicy.issueScope = {
      repository: "Scoped/Repo", issueNumbers: [5109], revision: 1,
      authorizedByUserId: identity.userId, authorizedAt: 1,
    };
    setPolicy(scopedPolicy);
    const scopedIssueless = addMergedItem("scoped:issueless", { repository: "scoped/repo", number: 5128 });
    const scopedRecorded = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: scopedIssueless, pullRequests: [{ repository: "scoped/repo", number: 5128 }],
    });
    assert.ok(scopedRecorded.ok, scopedRecorded.error ?? "scoped delivery refused");
    assert.equal(scopedRecorded.data!.item.primaryState, "delivered");
    assert.equal(forgeReads, 1);

    forgeReads = 0;
    const scopedOther = addMergedItem("scoped:other", { repository: "other/repo", number: 5129 },
      { repository: "other/repo", number: 1 });
    const scopedOtherResult = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: scopedOther, pullRequests: [{ repository: "other/repo", number: 5129 }],
    });
    assert.equal(scopedOtherResult.status, 409);
    assert.match(scopedOtherResult.error ?? "", /not in the campaign repository Scoped\/Repo/u);
    assert.equal(forgeReads, 0);

    // 4. Legacy campaigns with no recorded launch repository keep falling back to item.issue.repository.
    const legacyPolicy = structuredClone(seedPolicy);
    delete legacyPolicy.issueNumbersRepository;
    setPolicy(legacyPolicy);

    const legacyIssueless = addMergedItem("legacy:issueless", { repository: "team/repo", number: 5130 });
    const legacyNoRepo = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: legacyIssueless, pullRequests: [{ repository: "team/repo", number: 5130 }],
    });
    assert.equal(legacyNoRepo.status, 409);
    assert.match(legacyNoRepo.error ?? "", /campaign has no repository to check pull requests against; record the work item's issue first/u);
    assert.equal(forgeReads, 0);

    const legacyWithIssue = addMergedItem("legacy:with-issue", { repository: "legacy/repo", number: 5131 },
      { repository: "legacy/repo", number: 7 });
    const legacyRecorded = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: legacyWithIssue, pullRequests: [{ repository: "legacy/repo", number: 5131 }],
    });
    assert.ok(legacyRecorded.ok, legacyRecorded.error ?? "legacy item-issue delivery refused");
    assert.equal(legacyRecorded.data!.item.primaryState, "delivered");
    assert.equal(forgeReads, 1);

    forgeReads = 0;
    const legacyWrongRepo = addMergedItem("legacy:wrong-repo", { repository: "other/repo", number: 5132 },
      { repository: "legacy/repo", number: 8 });
    const legacyWrongRepoResult = await svc.recordCampaignWorkItemDelivery("root", {
      workItemId: legacyWrongRepo, pullRequests: [{ repository: "other/repo", number: 5132 }],
    });
    assert.equal(legacyWrongRepoResult.status, 409);
    assert.match(legacyWrongRepoResult.error ?? "", /not in the campaign repository legacy\/repo/u);
    assert.equal(forgeReads, 0);
  } finally { db.close(); }
});

/** The #4684 reproduction through the verification: `child` delivers both items in one merged pull
 * request, is verified against its final report on the first item, then stopped and archived by
 * Stop and Archive. `other` is verified too, so `child` is the only child the campaign could wait on. */
function archivedVerifiedChild() {
  const h = fixture("stop_and_archive");
  const pullRequests = [{ repository: "picoduck/wollipog", number: 4088 }];
  h.svc.campaignForgeReadNow = async (_campaignId, asked) => asked.map((ref) => ({ ref, observation: merged() }));
  for (const workItemId of [h.delivery, h.advisory]) {
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId, stage: { stage: "merged", pullRequests } }).ok);
  }
  assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
  const report = h.report("child", "Delivered both items through PR 4088.");
  for (const id of ["child", "other"]) {
    h.db.updateSessionStatus(id, "idle", Date.now());
    const verified = h.svc.verifyCampaignChild("root", { childSessionId: id, followUpsAccounted: true,
      reportEventSeq: id === "child" ? report : h.report(id),
      ...(id === "child" ? { workItem: { id: h.delivery, outcome: "delivered" as const } } : {}) });
    assert.ok(verified.ok, verified.error ?? "verification refused");
    h.svc.onSessionStatus(id, "stopped", undefined, undefined, "r");
    assert.equal(h.db.getSession(id)!.archived, true, "the runner's stop completes Stop and Archive");
  }
  assert.equal(h.db.getSession("child")!.status, "stopped");
  assert.equal(h.db.durableFinalReportSeq("child"), report);
  return { ...h, pullRequests, report };
}

/** The second item's delivery recorded the way the reproduction does: an attempt on `child`, ended
 * by the delivery record. `whileOpen` runs before the record closes it. */
async function recordSecondDelivery(h: ReturnType<typeof archivedVerifiedChild>, whileOpen: () => void = () => {}) {
  const assigned = h.svc.assignCampaignWorkItem("root", { workItemId: h.advisory, childSessionId: "child" });
  assert.ok(assigned.ok, assigned.error ?? "assignment refused");
  whileOpen();
  const recorded = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.advisory, pullRequests: h.pullRequests });
  assert.ok(recorded.ok, recorded.error ?? "delivery refused");
  assert.deepEqual(recorded.data!.item.attempts.map((attempt) => attempt.endReason), ["superseded"]);
}

/** Work reaching `child` in each form the runner records it. */
function deliverToChild(h: ReturnType<typeof archivedVerifiedChild>, form: "prompt" | "notice" | "recovered_answer" | "runner_continuation") {
  if (form === "notice") {
    // Even an informational notice keeps the attempt superseding the report.
    h.db.stageRestartNotice({ occurrenceIds: [], command: { commandId: "notice", sessionId: "child", runnerId: "r",
      payloadJson: "{}", payloadSha256: "test", now: Date.now(), expiresAt: Date.now() + 1000 } });
  }
  if (form === "prompt" || form === "notice") {
    h.db.appendEvent("child", { kind: "user_message", text: "Take the second item.",
      ...(form === "notice" ? { commandId: "notice" } : {}) }, Date.now());
  }
  if (form === "recovered_answer") {
    // A recovered async answer starts a provider turn without a user message; the turn fails
    // before any newer report, and its durable command ends failed.
    h.db.stageSessionPromptCommand({ commandId: "answer", sessionId: "child", runnerId: "r",
      payloadJson: "{}", payloadSha256: "test", now: Date.now(), expiresAt: Date.now() + 1000 });
    h.db.appendEvent("child", { kind: "question_resolved", requestId: "q", occurrenceId: "q-1", answered: true,
      startsTurn: true, resolutionReason: "submitted", commandId: "answer" }, Date.now());
    h.db.raw().prepare("UPDATE session_prompt_commands SET state='failed' WHERE command_id='answer'").run();
  }
  if (form === "runner_continuation") {
    h.db.appendEvent("child", { kind: "stderr", text: "Runner continued after managed background work completed." }, Date.now());
  }
}

test("an attempt a delivery record ends at once keeps an archived child's verified report (#4684)", async () => {
  const h = archivedVerifiedChild();
  try {
    await recordSecondDelivery(h);
    assert.equal(h.db.durableFinalReportSeq("child"), h.report, "nothing reached the child after its report");
    assert.equal(h.db.campaignChildReportVerified("root", "child"), true);
    const again = h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: h.report, followUpsAccounted: true });
    assert.ok(again.ok, again.error ?? "verification refused");
    h.db.updateSessionStatus("root", "idle", Date.now());
    const projection = h.db.campaignProjection("root")!;
    assert.ok(["verified_complete", "complete_needs_cleanup"].includes(projection.status), projection.status);
    assert.equal(projection.children.blocked, 0);
    assert.equal(projection.stuck, undefined, "no stuck leftover");
    // The report also survives a service restart's legacy capture, which re-checks it the same way.
    h.db.raw().prepare("UPDATE orchestrator_campaign_child_reports SET report_digest=NULL, report_event_epoch=NULL WHERE child_session_id='child'").run();
    h.db.raw().prepare("UPDATE sessions SET event_epoch=0 WHERE id='child'").run();
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false, "a legacy row needs its capture");
    (h.db as unknown as { captureUnresetLegacyCampaignReports(id?: string): void }).captureUnresetLegacyCampaignReports("child");
    assert.equal(h.db.campaignChildReportVerified("root", "child"), true, "the legacy verification is captured");
  } finally { h.db.close(); }
});

test("an empty attempt opened after archived-history pruning keeps the child's report (#4684)", async () => {
  const h = archivedVerifiedChild();
  try {
    // A removable trailing event, which retention prunes before the second item is assigned.
    const trailing = h.db.appendEvent("child", { kind: "stderr", text: "Trailing diagnostic." }, Date.now()).seq;
    const input = { cutoff: Number.MAX_SAFE_INTEGER, retentionDays: 1, now: Date.now(), maxEvents: 500,
      maxPayloadBytes: 2_097_152, maxSearchLength: 65_536 };
    while (!h.db.pruneArchivedHistoryBatch("child", input).finished) { /* prune to completion */ }
    assert.equal(h.db.raw().prepare("SELECT 1 FROM session_events WHERE session_id='child' AND seq=?").get(trailing), undefined,
      "the trailing event is pruned");
    const report = h.db.durableFinalReportSeq("child");
    assert.ok(report !== null, "pruning keeps the report");
    await recordSecondDelivery(h);
    assert.equal(h.db.durableFinalReportSeq("child"), report);
    assert.equal(h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: report,
      followUpsAccounted: true }).ok, true);
  } finally { h.db.close(); }
});

test("an open later attempt still supersedes an archived child's report (#4684)", () => {
  const h = archivedVerifiedChild();
  try {
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.advisory, childSessionId: "child" }).ok);
    assert.equal(h.db.durableFinalReportSeq("child"), null);
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false);
    assert.equal(h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: h.report,
      followUpsAccounted: true }).status, 409);
  } finally { h.db.close(); }
});

for (const form of ["prompt", "notice", "recovered_answer", "runner_continuation"] as const) {
  for (const timing of ["during", "after"] as const) {
    test(`work reaching the child ${timing} a later attempt supersedes its report: ${form} (#4684)`, async () => {
      const h = archivedVerifiedChild();
      try {
        // "after": the runner's event lands only once the delivery record has closed the attempt.
        await recordSecondDelivery(h, () => { if (timing === "during") deliverToChild(h, form); });
        if (timing === "after") deliverToChild(h, form);
        const superseded = () => {
          assert.equal(h.db.durableFinalReportSeq("child"), null);
          assert.equal(h.db.campaignChildReportVerified("root", "child"), false);
          const again = h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: h.report, followUpsAccounted: true });
          assert.equal(again.status, 409, again.error ?? "verification accepted");
        };
        superseded();
        if (form === "recovered_answer" || form === "runner_continuation") {
          // Archived-history pruning keeps neither kind; it records how far it pruned instead, and
          // losing the event must not revive the report (#1729).
          const pruned = h.db.raw().prepare(
            "SELECT MAX(seq) AS seq FROM session_events WHERE session_id='child' AND kind IN ('question_resolved','stderr')",
          ).get() as { seq: number };
          h.db.raw().prepare("DELETE FROM session_events WHERE session_id='child' AND kind IN ('question_resolved','stderr')").run();
          h.db.raw().prepare("UPDATE sessions SET history_prune_through_seq=? WHERE id='child'").run(pruned.seq);
          superseded();
        }
      } finally { h.db.close(); }
    });
  }
}

test("a delivery with an open attempt closes it, and another session still working refuses it", async () => {
  const h = fixture();
  try {
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
    h.db.updateSessionStatus("child", "running", Date.now());
    const report = h.report("child");
    const working = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
      report: { childSessionId: "child", reportEventSeq: report } });
    assert.match(working.error ?? "", /child is running/u);
    h.db.updateSessionStatus("child", "idle", Date.now());
    const recorded = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
      report: { childSessionId: "child", reportEventSeq: report } });
    assert.ok(recorded.ok, recorded.error ?? "refused");
    assert.deepEqual(recorded.data!.item.attempts.map((attempt) => attempt.endReason), ["delivered"]);
    assert.equal(recorded.data!.item.currentAttempt, null);
    // A later assignment reopens the item: the recorded delivery no longer holds.
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "other" }).ok);
    assert.notEqual(h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!.primaryState, "delivered");
  } finally { h.db.close(); }
});

test("an earlier report never delivers a later attempt the same child is still working on", async () => {
  const h = reusedChild();
  try {
    // The child comes back to its first item and is working on it again.
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "child" }).ok);
    h.db.updateSessionStatus("child", "running", Date.now());
    const refused = await h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery,
      report: { childSessionId: "child", reportEventSeq: h.firstReport } });
    assert.equal(refused.status, 409);
    assert.match(refused.error ?? "", /still working on this item in a later attempt/u);
    const item = h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!;
    assert.equal(item.currentAttempt?.sessionId, "child", "the later attempt stays open");
    assert.equal(item.deliveries?.length, 0);
    assert.notEqual(item.primaryState, "delivered");
  } finally { h.db.close(); }
});

test("everything a delivery rests on is checked again after the forge answers", async () => {
  const h = reusedChild();
  try {
    const refs = [{ repository: "picoduck/wollipog", number: 4088 }];
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.delivery, stage: { stage: "merged", pullRequests: refs } }).ok);
    let answer: (results: ForgeReadResult[]) => void = () => {};
    h.svc.campaignForgeReadNow = (_campaignId, asked) => new Promise((resolve) => {
      answer = (results) => resolve(results.length ? results : asked.map((ref) => ({ ref, observation: merged() })));
    });
    const pending = h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery, pullRequests: refs });
    await new Promise((resolve) => setImmediate(resolve));
    // While the forge is being read, the item goes back to a child that starts working on it.
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.delivery, childSessionId: "other" }).ok);
    h.db.updateSessionStatus("other", "running", Date.now());
    answer([]);
    const result = await pending;
    assert.equal(result.status, 409);
    assert.match(result.error ?? "", /still working on this item in a later attempt/u);
    const item = h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!;
    assert.equal(item.currentAttempt?.sessionId, "other", "the new attempt is not closed");
    assert.equal(item.deliveries?.length, 0);

    // The same for a stage that stops naming the pull request meanwhile.
    h.db.updateSessionStatus("other", "idle", Date.now());
    const again = h.svc.recordCampaignWorkItemDelivery("root", { workItemId: h.delivery, pullRequests: refs });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.delivery, stage: { stage: "merged",
      pullRequests: [{ repository: "picoduck/wollipog", number: 4099 }] } }).ok);
    answer([]);
    assert.match((await again).error ?? "", /not named by the work item's reported stage/u);
    assert.equal(h.db.campaignWorkLedger.detail("root", h.delivery, Date.now())!.deliveries?.length, 0);
  } finally { h.db.close(); }
});

test("withdrawing the last handoff, or handing the item to an agent, reopens rather than verifying the campaign", () => {
  const h = fixture();
  try {
    finishChildren(h);
    // The original advisory item is out of scope here: only an unfinished follow-up is left.
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory,
      commitment: { state: "scope_removed", reason: "Covered by the follow-up." } }).ok);
    const added = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: "follow-up:advisory",
      title: "File the Advisory", origin: "follow_up" }] });
    assert.ok(added.ok, added.error ?? "refused");
    const followUp = added.data!.items[0]!.workItemId;
    assert.equal(h.db.campaignProjection("root")!.status, "stuck", "an unhanded follow-up is agent work under Full Control");
    assert.ok(handOff(h, followUp, "human").ok);
    assert.equal(h.db.campaignProjection("root")!.status, "complete_needs_cleanup");
    assert.notEqual(h.db.campaignProjection("root")!.work?.elapsed.endedAt, null);

    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: followUp, handoff: null }).ok);
    let projection = h.db.campaignProjection("root")!;
    assert.equal(projection.status, "stuck");
    assert.equal(projection.work?.elapsed.endedAt, null, "Campaign Elapsed resumes");
    for (const actor of ["child", "orchestrator"] as const) {
      assert.ok(handOff(h, followUp, actor).ok);
      projection = h.db.campaignProjection("root")!;
      assert.equal(projection.status, "stuck", `a handoff to ${actor} is agent work`);
      assert.equal(projection.work?.elapsed.endedAt, null);
    }
  } finally { h.db.close(); }
});

test("reassigning an item to the child that still holds it clears the item's handoff", () => {
  const h = fixture();
  try {
    finishChildren(h);
    assert.ok(handOff(h, h.advisory, "human").ok);
    const added = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: "follow-up:docs",
      title: "Docs", origin: "follow_up" }] });
    assert.ok(added.ok, added.error ?? "refused");
    const followUp = added.data!.items[0]!.workItemId;
    const assigned = h.svc.assignCampaignWorkItem("root", { workItemId: followUp, childSessionId: "other" });
    assert.ok(assigned.ok && assigned.data!.created, assigned.error ?? "refused");
    const attemptId = assigned.data!.attempt.id;
    // The child reports and is verified, but its attempt on the follow-up stays open.
    const verified = h.svc.verifyCampaignChild("root", { childSessionId: "other", reportEventSeq: h.report("other"),
      followUpsAccounted: true });
    assert.ok(verified.ok, verified.error ?? "verification refused");
    assert.ok(handOff(h, followUp, "human").ok);
    assert.equal(h.db.campaignProjection("root")!.status, "complete_needs_cleanup");

    const before = h.db.campaignWorkLedger.revision("root");
    const again = h.svc.assignCampaignWorkItem("root", { workItemId: followUp, childSessionId: "other" });
    assert.ok(again.ok, again.error ?? "refused");
    // The same attempt, and nothing closed: only the handoff goes.
    assert.equal(again.data!.attempt.id, attemptId);
    assert.equal(again.data!.created, false);
    assert.deepEqual(again.data!.closedAttempts, []);
    const item = h.db.campaignWorkLedger.detail("root", followUp, Date.now())!;
    assert.equal(item.handoff, null);
    assert.deepEqual(item.attempts.map((attempt) => [attempt.id, attempt.endReason]), [[attemptId, null]]);
    const after = h.db.campaignWorkLedger.revision("root");
    assert.ok(after > before, "clearing the handoff is a ledger write");
    assert.equal(again.data!.revision, after);
    // The agent owns unfinished work again, so the remaining handoff no longer completes the campaign.
    const projection = h.db.campaignProjection("root")!;
    assert.equal(projection.status, "stuck");
    assert.deepEqual(projection.handoffs?.items.map((handed) => handed.workItemId), [h.advisory]);

    // With no handoff left to clear, reassigning the holder is a no-op.
    const repeated = h.svc.assignCampaignWorkItem("root", { workItemId: followUp, childSessionId: "other" });
    assert.ok(repeated.ok, repeated.error ?? "refused");
    assert.equal(repeated.data!.attempt.id, attemptId);
    assert.equal(repeated.data!.revision, after);
    assert.equal(h.db.campaignWorkLedger.revision("root"), after);
  } finally { h.db.close(); }
});

/** Answers the verification's worktree inspection the way a v275 runner does. */
function inspectWorktrees(h: Fixture, answer: (worktreePath: string) => Extract<RunnerToControlPlane, { type: "git_result" }>) {
  const inspected: string[] = [];
  h.hub.requestFromRunner = (async (_runnerId: string, requestId: string, message: ControlPlaneToRunner) => {
    // Archive-time retirement is not under test: leave it pending so nothing outlives the fixture.
    if (message.type !== "git_action") return new Promise(() => {});
    inspected.push(message.worktreePath ?? "");
    return { ...answer(message.worktreePath ?? ""), requestId };
  }) as Hub["requestFromRunner"];
  return inspected;
}

const clean = { changedPathCount: 0, hasChanges: false, files: [] };

test("verification skips a worktree the runner no longer links, and keeps refusing a dirty one that exists", async () => {
  const h = fixture("stop_and_archive");
  try {
    // The child's record still names an earlier worktree that was already retired, beside its current one.
    h.db.raw().prepare("UPDATE sessions SET worktrees=?, worktree_path=? WHERE id='child'").run(JSON.stringify([
      { id: "wt_old", path: "/fixture/worktrees/child-old", branch: "agent/child", source: "created" },
      { id: "wt_new", path: "/fixture/worktrees/child-new", branch: "agent/child-2", source: "created" },
    ]), "/fixture/worktrees/child-new");
    h.db.updateSessionStatus("child", "completed", Date.now());
    const report = h.report("child");
    const verify = () => h.svc.verifyCampaignChildWithHistory("root", { childSessionId: "child", reportEventSeq: report,
      followUpsAccounted: true });

    let inspected = inspectWorktrees(h, (path) => path.endsWith("child-old")
      ? { type: "git_result", requestId: "", ok: false, error: "the session no longer links this worktree", code: "GIT_WORKTREE_UNLINKED" }
      : { type: "git_result", requestId: "", ok: true, data: { status: { ...clean, changedPathCount: 1, hasChanges: true,
        files: [{ path: "notes.md", status: "modified" }] } as never } });
    const dirty = await verify();
    assert.equal(dirty.status, 409);
    assert.match(dirty.error ?? "", /child-new.*notes\.md/u, "a dirty worktree that exists is still refused");
    assert.deepEqual(inspected, ["/fixture/worktrees/child-old", "/fixture/worktrees/child-new"]);

    inspectWorktrees(h, (path) => path.endsWith("child-old")
      ? { type: "git_result", requestId: "", ok: false, error: "git action path does not match runner-owned session metadata" }
      : { type: "git_result", requestId: "", ok: true, data: { status: clean as never } });
    const unknown = await verify();
    assert.equal(unknown.status, 409, "an older runner's refusal is never read as retirement");
    assert.match(unknown.error ?? "", /runner_error.*child child, managed worktree 1/u);
    assert.equal(unknown.error?.includes("update Wollipog"), false);

    inspected = inspectWorktrees(h, (path) => path.endsWith("child-old")
      ? { type: "git_result", requestId: "", ok: false, error: "the session no longer links this worktree", code: "GIT_WORKTREE_UNLINKED" }
      : { type: "git_result", requestId: "", ok: true, data: { status: clean as never } });
    const verified = await verify();
    assert.ok(verified.ok, verified.error ?? "refused");
    assert.equal(h.db.campaignChildReportVerified("root", "child"), true);
    assert.equal(inspected.length, 2);
  } finally { h.db.close(); }
});


const invalidInspections: [string, unknown][] = [
  ["missing_status", undefined],
  ["missing_status", "private response"],
  ["invalid_changed_path_count", { ...clean, changedPathCount: undefined }],
  ["invalid_changed_path_count", { ...clean, changedPathCount: -1 }],
  ["invalid_changed_path_count", { ...clean, changedPathCount: 0.5 }],
  ["invalid_has_changes", { ...clean, hasChanges: "false" }],
  ["inconsistent_change_summary", { ...clean, hasChanges: true }],
  ["missing_file_list", { ...clean, files: undefined }],
  ["invalid_file_list", { ...clean, files: [null] }],
  ["inconsistent_file_count", { ...clean, files: [{ path: "secret.txt" }] }],
  ["inconsistent_file_count", { ...clean, changedPathCount: 1, hasChanges: true }],
];

for (const [reason, status] of invalidInspections) {
  test(`inspection refuses ${reason} safely and resumes with the same report (#4176) ${JSON.stringify(status)}`, async () => {
    const h = fixture("stop_and_archive");
    try {
      h.db.setWorktreePath("child", "/private/home/secret-project/child");
      h.db.raw().prepare("UPDATE sessions SET worktrees=? WHERE id='child'").run(JSON.stringify([
        { id: "wt_child", path: "/private/home/secret-project/child", branch: "agent/child", source: "created" },
      ]));
      h.db.updateSessionStatus("child", "completed", Date.now());
      const reportEventSeq = h.report("child");
      const verify = () => h.svc.verifyCampaignChildWithHistory("root", {
        childSessionId: "child", reportEventSeq, followUpsAccounted: true,
      });
      const messages: string[] = [];
      h.hub.sendToRunner = (_runner, message) => { messages.push(message.type); return true; };
      inspectWorktrees(h, () => ({ type: "git_result", requestId: "", ok: true, data: { status: status as never } }));
      const refused = await verify();
      assert.equal(refused.status, 409);
      assert.ok(refused.error?.includes(`[invalid_response:${reason}]`), refused.error ?? "refused");
      assert.match(refused.error!, /child child, managed worktree 1 \(path SHA-256 [a-f0-9]{12}\)/u);
      assert.equal(refused.error!.includes("secret-project"), false);
      assert.equal(refused.error!.includes("update Wollipog"), false);
      assert.match(refused.error!, /same completed report; do not repeat delivery or merge/u);
      assert.equal(h.db.campaignChildReportVerified("root", "child"), false);
      assert.equal(h.db.getSession("child")!.archived, false);
      assert.deepEqual(messages, []);
      const cleanupRequests: ControlPlaneToRunner[] = [];
      h.hub.requestFromRunner = (async (_runnerId, requestId, message) => {
        if (message.type === "git_action") return { type: "git_result", requestId, ok: true, data: { status: clean as never } };
        assert.equal(message.type, "session_worktree");
        assert.equal(message.operation, "discard");
        assert.equal(message.requireDelivered, true);
        cleanupRequests.push(message);
        return { type: "session_worktree_result", requestId, sessionId: "child", operation: "discard", ok: true,
          retirement: { status: "removed" }, snapshot: { id: "child", workspaceId: "w", agentId: "agent", title: "child", status: "completed",
            driver: "codex-app-server", useWorktree: true, worktrees: [], worktreePath: null,
            config: { model: "gpt-6.1-sol" }, preview: "Done.", pendingApproval: null,
            tokensIn: 0, tokensOut: 0, costUsd: 0, seq: reportEventSeq, createdAt: 1, updatedAt: Date.now() } };
      }) as Hub["requestFromRunner"];
      const recovered = await verify();
      assert.ok(recovered.ok, recovered.error ?? "recovery refused");
      assert.equal(h.db.campaignChildReportVerified("root", "child"), true);
      assert.equal(h.db.getSession("child")!.archived, true);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(cleanupRequests.length, 1, "supported managed retirement resumes after valid inspection");
      assert.equal(h.db.campaignChildWorktreesRetired("child"), true);
    } finally { h.db.close(); }
  });
}

for (const category of ["unsupported_capability", "capability_unproven", "runner_error", "timeout", "runner_offline", "unexpected_result_type"] as const) {
  test(`inspection diagnoses ${category} without trusting runner text (#4176)`, async () => {
    const h = fixture("stop_and_archive");
    try {
      h.db.setWorktreePath("child", "/private/home/secret-project/child");
      h.db.updateSessionStatus("child", "completed", Date.now());
      const reportEventSeq = h.report("child");
      if (category === "unsupported_capability") {
        h.db.registerRunner(h.metadata, 2, RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorktreeRecovery - 1);
      }
      if (category === "capability_unproven") h.db.registerRunner(h.metadata, 2, null);
      let inspections = 0;
      h.hub.requestFromRunner = (async () => {
        inspections++;
        if (category === "timeout") throw new RunnerRequestTimeoutError();
        if (category === "runner_offline") throw new RunnerRequestNotSentError();
        if (category === "unexpected_result_type") return { type: "session_stopped", sessionId: "child" };
        return { type: "git_result", requestId: "", ok: false, error: "SECRET /private/path\nupdate Wollipog" };
      }) as Hub["requestFromRunner"];
      const result = await h.svc.verifyCampaignChildWithHistory("root", { childSessionId: "child", reportEventSeq, followUpsAccounted: true });
      assert.equal(result.status, 409);
      assert.ok(result.error?.includes(category), result.error ?? "refused");
      assert.match(result.error!, /child child, managed worktree 1/u);
      assert.equal(result.error!.includes("SECRET"), false);
      assert.equal(result.error!.includes("/private/"), false);
      assert.equal(h.db.campaignChildReportVerified("root", "child"), false);
      assert.equal(h.db.getSession("child")!.archived, false);
      if (category === "unsupported_capability" || category === "capability_unproven") {
        assert.equal(inspections, 0);
        assert.equal(result.capabilityRequirement?.requiredRunnerProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorktreeRecovery);
        assert.equal(result.capabilityRequirement?.runnerProtocolVersion,
          category === "unsupported_capability" ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorktreeRecovery - 1 : null);
        if (category === "capability_unproven") assert.equal(result.error!.includes("Update"), false);
      }
      else assert.equal(result.error!.includes("update Wollipog"), false);
    } finally { h.db.close(); }
  });
}

test("settled human handoffs reach one owner question and update in place (#4541)", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    handOff(h, h.advisory, "human");
    h.svc.retryDuePrompts();
    await settleScreens();
    const questions = () => h.db.pendingWorkflowDecisionsForController("root").filter(d => d.category === "owner_decision");
    assert.equal(questions().length, 1);
    const first = questions()[0]!;
    assert.equal(first.resourceSnapshot.category === "owner_decision" && first.resourceSnapshot.material,
      "- picoduck/wollipog#4070: File the Advisory (human)\n  Reason: Private vulnerability reporting refused the agent's account.\n  Next action: File the advisory from a maintainer account.\n\n" +
      "This question authorizes nothing. Your answer grants no action authority.");
    const [notice] = h.db.campaignProjection("root")!.ownerDecisions!.items;
    assert.equal(notice?.kind, "handoff");
    assert.equal(notice?.summary, "Campaign Handoffs");
    assert.equal(first.authority, "human");
    assert.equal(first.resourceSnapshot.category === "owner_decision" && first.resourceSnapshot.kind, "question");
    assert.equal(h.db.getSession("root")!.attention!.humanActions.length, 1);
    assert.match(JSON.stringify(first.resourceSnapshot), /4070.*File the Advisory/s);
    assert.match(JSON.stringify(first.resourceSnapshot), /File the advisory from a maintainer account/);
    const added = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: "original:4070:external", title: "External Review",
      issue: { repository: "picoduck/wollipog", number: 4070 } }] });
    assert.ok(added.ok, added.error ?? "plan refused");
    handOff(h, added.data!.items[0]!.workItemId, "external");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(questions().length, 1);
    assert.equal(questions()[0]!.occurrenceId, first.occurrenceId);
    assert.match(JSON.stringify(questions()[0]!.resourceSnapshot), /External Review/);
    assert.match(JSON.stringify(h.db.getSession("root")!.pendingApproval), /External Review/);
    handOff(h, h.advisory, "external");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(questions().length, 0);
    assert.equal(h.db.getSession("root")!.attention!.humanActions.length, 0);
  } finally { h.db.close(); }
});

test("external handoffs and ordinary cleanup do not ask the owner (#4541)", async () => {
  const h = fixture("stop_and_archive");
  try {
    finishChildren(h, "stop_and_archive");
    handOff(h, h.advisory, "external");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root"), null);
    assert.equal(h.db.getSession("root")!.attention!.humanActions.length, 0);
  } finally { h.db.close(); }
});

test("handoff reports keep every item beyond the ordinary question background limit (#4541)", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    handOff(h, h.advisory, "human");
    for (let index = 0; index < 5; index++) {
      const added = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: `original:4070:long:${index}`,
        title: `Item ${index}`, issue: { repository: "picoduck/wollipog", number: 4070 } }] });
      assert.ok(added.ok);
      assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: added.data!.items[0]!.workItemId,
        handoff: { responsibleActor: "external", reason: "r".repeat(1000), nextAction: "n".repeat(1000) } }).ok);
    }
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const report = h.db.campaignHandoffQuestion("root")!;
    assert.ok(report);
    const text = JSON.stringify(report.resourceSnapshot);
    for (let index = 0; index < 5; index++) assert.match(text, new RegExp(`Item ${index}`));
    assert.ok(text.length > 8000);
  } finally { h.db.close(); }
});

test("stuck campaigns report handoffs once across retries and service recreation (#4541)", async () => {
  const h = fixture();
  try {
    h.db.updateSessionStatus("root", "idle", Date.now());
    h.db.updateSessionStatus("child", "idle", Date.now());
    h.db.updateSessionStatus("other", "idle", Date.now());
    handOff(h, h.advisory, "human");
    assert.equal(h.db.campaignProjection("root")!.status, "stuck");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const question = h.db.campaignHandoffQuestion("root")!;
    const restarted = new SessionsService(h.db, h.hub, { info() {}, warn() {}, error() {} });
    restarted.setDecisionRuntime(fakeScreenRuntime(h.db, () => ({ verdict: "discusses" })).runtime);
    await restarted.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")!.occurrenceId, question.occurrenceId);
    const messages: ControlPlaneToRunner[] = [];
    h.hub.sendToRunner = (_runner, message) => { messages.push(message); return true; };
    const identity = h.db.localIdentityContext();
    assert.ok(restarted.answerOwnerQuestion("root", question.occurrenceId, {}, "dismiss",
      { kind: "human", id: identity.userId }).ok);
    await restarted.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")!.occurrenceId, question.occurrenceId);
    assert.equal(h.db.pendingWorkflowDecisionsForController("root").length, 0);
    assert.equal(h.db.campaignProjection("root")!.handoffs?.total, 1, "acknowledgment preserves the handoff");
    const resume = h.db.raw().prepare("SELECT resume_state FROM workflow_decisions WHERE occurrence_id=?")
      .get(question.occurrenceId) as { resume_state: string | null };
    assert.equal(resume.resume_state, null, "acknowledgment leaves no resume to deliver");
    assert.ok(!messages.some(message => message.type === "prompt_session" && message.text.includes(question.occurrenceId)),
      "acknowledgment does not send the campaign a prompt");
  } finally { h.db.close(); }
});

test("an immediately dismissed handoff question is not reasked (#4541)", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    handOff(h, h.advisory, "human");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const question = h.db.campaignHandoffQuestion("root")!;
    assert.ok(h.svc.answerOwnerQuestion("root", question.occurrenceId, {}, "dismiss",
      { kind: "human", id: h.db.localIdentityContext().userId }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")!.occurrenceId, question.occurrenceId);
    h.db.updateSessionStatus("root", "running", Date.now());
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory,
      handoff: { responsibleActor: "human", reason: "Changed reason", nextAction: "Changed action" } }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.pendingWorkflowDecisionsForController("root").length, 0);
  } finally { h.db.close(); }
});

test("handoffs cannot ask the owner to supply a credential (#4541)", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory,
      handoff: { responsibleActor: "human", reason: "Reply with sk-abcdefghijklmnop", nextAction: "Supply the key" } }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root"), null);
  } finally { h.db.close(); }
});

for (const verdict of ["ask", "uncertain"] as const) test(`handoff text gets the credential screen's ${verdict} outcome (#4541)`, async () => {
  const h = fixture();
  try {
    finishChildren(h);
    handOff(h, h.advisory, "human");
    const screened = fakeScreenRuntime(h.db, () => ({ verdict }));
    h.svc.setDecisionRuntime(screened.runtime);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(screened.calls.length, 1);
    const question = h.db.campaignHandoffQuestion("root");
    if (verdict === "ask") assert.equal(question, null);
    else {
      assert.equal(question!.authorityEvaluation?.reason, "credential_screen_review");
      assert.equal(h.svc.answerOwnerQuestion("root", question!.occurrenceId, {}, "submit",
        { kind: "human", id: h.db.localIdentityContext().userId }).ok, false);
    }
  } finally { h.db.close(); }
});

for (const available of [true, false]) test(`handoff screening bounds retries when its harness ${available ? "recovers" : "stays unavailable"}`, async () => {
  const h = fixture();
  try {
    finishChildren(h);
    const screening = fakeScreenRuntime(h.db, (_request, attempt) => available && attempt === 2
      ? { verdict: "discusses" } : { errorClass: "harness_unavailable" });
    h.svc.setDecisionRuntime(screening.runtime);
    assert.ok(handOff(h, h.advisory, "human").ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const question = h.db.campaignHandoffQuestion("root")!;
    const occurrenceId = screening.calls[0]!.occurrenceId;
    const attempts = h.db.listDecisionAttempts(occurrenceId);
    assert.deepEqual(attempts.map(attempt => attempt.errorClass), available
      ? ["harness_unavailable", null] : ["harness_unavailable", "harness_unavailable", "harness_unavailable"]);
    assert.ok(attempts[1]!.startedAt - attempts[0]!.startedAt >= 5_000, "the audit shows a backoff before retry");
    assert.equal(question.authorityEvaluation?.reason, available ? "owner_kept" : "credential_screen_review");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(screening.calls.length, attempts.length, "a later tick does not restart the retry budget");
  } finally { h.db.close(); }
});

test("the owner can dismiss a held handoff without classifying it as credentials", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    h.svc.setDecisionRuntime(fakeScreenRuntime(h.db, () => ({ verdict: "uncertain" })).runtime);
    assert.ok(handOff(h, h.advisory, "human").ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const question = h.db.campaignHandoffQuestion("root")!;
    const screenId = question.authorityEvaluation!.credentialScreen!.occurrenceId!;
    const owner = { kind: "human" as const, id: h.db.localIdentityContext().userId };
    assert.equal(question.authorityEvaluation?.reason, "credential_screen_review");
    assert.equal(h.db.campaignDecisionSubject(screenId)?.classificationPending, true);
    assert.equal(h.svc.answerOwnerQuestion("root", question.occurrenceId, {}, "dismiss", { kind: "agent", id: "root" }).status, 403);
    assert.ok(h.svc.answerOwnerQuestion("root", question.occurrenceId, {}, "dismiss", owner).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")?.status, "denied");
    assert.equal(h.db.campaignDecisionSubject(screenId)?.classification, undefined);
    assert.equal(h.db.campaignDecisionSubject(screenId)?.classificationPending, false);
    assert.ok(!h.db.campaignRecovery.activeRecords("root").some(record => record.reason === "request_declined" || record.reason === "hard_denial"));
  } finally { h.db.close(); }
});

test("a handoff credential block tracks the current set and preserves other credential declines", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    const declineCoordinate = "other-credential-decline";
    h.db.campaignRecovery.recordDecline("root", "root", "secrets_and_sign_in", declineCoordinate,
      h.db.getSession("root")!.parentControlPolicy!.revision, Date.now());
    const blocks = () => h.db.campaignRecovery.activeRecords("root").filter(record => record.reason === "request_declined");
    const update = (reason: string, nextAction: string) => h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory,
      handoff: { responsibleActor: "human", reason, nextAction } });
    h.svc.setDecisionRuntime(fakeScreenRuntime(h.db, request => request.material?.includes("Sign in to the test service")
      ? { verdict: "ask" } : { verdict: "discusses" }).runtime);
    assert.ok(update("Test service access is missing", "Sign in to the test service").ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root"), null, "the real sign-in ask never reaches the owner");
    assert.equal(blocks().length, 2);
    assert.ok(update("Documentation needs a decision", "Choose which section to write").ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")?.authorityEvaluation?.reason, "owner_kept");
    assert.deepEqual(blocks().map(record => record.resource.occurrenceId), [declineCoordinate]);
    assert.ok(update("Test service access is missing", "Sign in to the test service").ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(blocks().length, 2, "the previously refused set still fails closed when it returns");
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory, handoff: null }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.deepEqual(blocks().map(record => record.resource.occurrenceId), [declineCoordinate]);
  } finally { h.db.close(); }
});

test("a superseded legacy classification retires only an attributable handoff decline", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    h.svc.setDecisionRuntime(fakeScreenRuntime(h.db, () => ({ verdict: "uncertain" })).runtime);
    assert.ok(handOff(h, h.advisory, "human").ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const prior = h.db.campaignHandoffQuestion("root")!;
    const owner = { kind: "human" as const, id: h.db.localIdentityContext().userId };
    assert.ok(h.db.classifyCampaignDecision(prior.authorityEvaluation!.credentialScreen!.occurrenceId!, "decline", owner.id, Date.now()));
    assert.ok(h.svc.answerOwnerQuestion("root", prior.occurrenceId, {}, "dismiss", owner, { message: "Legacy credentials decline" }).ok);
    const revision = h.db.getSession("root")!.parentControlPolicy!.revision;
    // Earlier classifications only fenced the workflow request, with no content coordinate.
    const legacy = recoveryCoordinate(`workflow:root:${prior.requestId}`);
    h.db.campaignRecovery.recordDecline("root", "root", "secrets_and_sign_in", legacy, revision, Date.now());
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignRecovery.singleRootCredentialDecline("root", revision), legacy);
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory, handoff: null }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignRecovery.singleRootCredentialDecline("root", revision), null);
    assert.ok(!h.db.campaignRecovery.activeRecords("root").some(record => record.reason === "request_declined" || record.reason === "hard_denial"));
    const screening = fakeScreenRuntime(h.db, () => ({ verdict: "discusses" }));
    h.svc.setDecisionRuntime(screening.runtime);
    assert.ok(handOff(h, h.advisory, "human").ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(screening.calls.length, 0, "returning to the legacy-declined set must not screen it again");
    assert.equal(h.db.campaignHandoffQuestion("root")!.status, "denied");
    assert.ok(h.db.campaignRecovery.activeRecords("root").some(record => record.reason === "request_declined" && record.state === "blocked"));
  } finally { h.db.close(); }
});

test("an updated handoff is screened again before replacing the card (#4541)", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    handOff(h, h.advisory, "human");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const first = h.db.campaignHandoffQuestion("root")!;
    let release!: () => void;
    const held = new Promise<void>(done => { release = done; });
    const screening = fakeScreenRuntime(h.db, async () => { await held; return { verdict: "uncertain" }; });
    h.svc.setDecisionRuntime(screening.runtime);
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory,
      handoff: { responsibleActor: "human", reason: "Changed reason", nextAction: "Changed action" } }).ok);
    const pending = h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")!.resourceDigest, first.resourceDigest);
    release();
    await pending;
    const updated = h.db.campaignHandoffQuestion("root")!;
    assert.equal(updated.occurrenceId, first.occurrenceId);
    assert.equal(updated.authorityEvaluation?.reason, "credential_screen_review");
    assert.ok(h.svc.classifyCampaignDecision("root", updated.authorityEvaluation!.credentialScreen!.occurrenceId!,
      { classification: "orchestrator" }, { kind: "human", id: h.db.localIdentityContext().userId }).ok);
    assert.equal(h.db.campaignHandoffQuestion("root")!.authorityEvaluation?.reason, "owner_kept");
  } finally { h.db.close(); }
});

test("a denied handoff update is recorded and screened once across later ticks (#4541)", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    handOff(h, h.advisory, "human");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    const screening = fakeScreenRuntime(h.db, () => ({ verdict: "ask" }));
    h.svc.setDecisionRuntime(screening.runtime);
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory,
      handoff: { responsibleActor: "human", reason: "Changed reason", nextAction: "Changed action" } }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(screening.calls.length, 1);
    assert.equal(h.db.campaignHandoffQuestion("root")!.status, "revoked");
    const revokedId = h.db.campaignHandoffQuestion("root")!.occurrenceId;
    assert.ok(!h.db.campaignRecovery.activeRecords("root").some(item => item.action === "answer_request" &&
      item.resource.kind === "request" && item.resource.occurrenceId === revokedId));
    assert.deepEqual(h.db.campaignRecovery.declines("root", h.db.getSession("root")!.parentControlPolicy!.revision)
      .map(item => item.count), [1]);
    assert.ok(h.db.campaignRecovery.activeRecords("root").some(item => item.reason === "request_declined"));
  } finally { h.db.close(); }
});

test("returning to a declined handoff set clears a newer pending card (#4541)", async () => {
  const h = fixture();
  try {
    finishChildren(h);
    const denied = { responsibleActor: "human" as const, reason: "Reply with sk-abcdefghijklmnop", nextAction: "Supply the key" };
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory, handoff: denied }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    handOff(h, h.advisory, "human");
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")!.status, "pending");
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.advisory, handoff: denied }).ok);
    await h.svc.reconcileCampaignHandoffQuestion("root");
    assert.equal(h.db.campaignHandoffQuestion("root")!.status, "revoked");
    assert.equal(h.db.getSession("root")!.attention!.humanActions.length, 0);
    assert.equal(h.db.campaignRecovery.declines("root", h.db.getSession("root")!.parentControlPolicy!.revision)[0]!.count, 1);
  } finally { h.db.close(); }
});
