import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_JOB_STALL_MS, DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, issueClosureDeliveryGap,
  type CampaignBudgetAuthority, type CampaignForgePullRequestObservation, type PendingApproval, type RunnerMetadata,
  type GithubIssueClosureSnapshot, type SessionSnapshot } from "@wollipog/protocol";
import { closureDeliveryGaps } from "./campaign-issue-authority.js";
import { ControlPlaneDb, RUNNER_REPORTED_STOP } from "./db.js";
import { Hub, RunnerRequestNotSentError } from "./hub.js";
import { SessionsService } from "./sessions.js";
import { fakeScreenRuntime, settleScreens } from "./credential-screen-test-fixture.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { CampaignRecoveryService, recoveryCoordinate } from "./campaign-recovery.js";
import { STALLED_RECOVERY_WAKE_MAX_MS, stalledRecoveryWakeDelayMs } from "./campaign-recovery-store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableCommandStore, isDurableSessionCommandMessage } from "../../runner/src/durable-command-store.js";
import Fastify from "fastify";
import { registerCampaignRecoveryExtensionRoutes, recoveryExtensionContext } from "./campaign-recovery-extensions.js";
import type { AuthPrincipal } from "./identity.js";
import { RECOVERY_PROMPT_PREFIX } from "./campaign-recovery-decision.js";

function fixture(budgetAuthority?: CampaignBudgetAuthority, completion?: "retain" | "stop_and_archive") {
  const db = ControlPlaneDb.open(":memory:");
  const identity = db.localIdentityContext();
  const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
    workspaces: [{ id: "w", name: "Repo", path: "/repos/test" }], agents: [{ id: "agent", name: "Agent",
      command: "codex", args: [], env: {}, driver: "codex-app-server", available: true }] };
  db.registerRunner(metadata, 1, PROTOCOL_VERSION);
  // Synthetic prices are test-only; no provider request or live pricing assertion is made.
  db.setUsageRateTable(new Map([["gpt-6.1-sol", { inputCostPerToken: 0.000001, outputCostPerToken: 0.000001,
    cacheReadCostPerToken: 0.000001, cacheCreationCostPerToken: 0.000001 }]]));
  if (budgetAuthority?.controlledReview) {
    metadata.runtime = { dataDir: "/fixture", worktreeRoot: "/fixture/worktrees", maxConcurrentSessions: 4,
      campaignReview: budgetAuthority.controlledReview };
    db.registerRunner(metadata, 1, PROTOCOL_VERSION);
  }
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  if (completion) policy.behavior.completion = completion;
  policy.issueScope = { repository: "picoduck/wollipog", issueNumbers: [2938], revision: 1,
    authorizedByUserId: identity.userId, authorizedAt: 1 };
  policy.issueNumbers = [2938];
  for (const id of ["root", "child", "unaffected"]) {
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
  const sent: unknown[] = [];
  hub.sendToRunner = (_id, message) => { sent.push(message); return true; };
  const logs: string[] = [];
  const log = { info(message: string) { logs.push(message); }, warn() {}, error() {} };
  const svc = new SessionsService(db, hub, log);
  // A healthy Decision Model (#4104) on a fake harness: it screens every question as a design subject.
  svc.setDecisionRuntime(fakeScreenRuntime(db, () => ({ verdict: "discusses" })).runtime);
  const enabled = svc.setCampaignControl("root", { mode: "full_control", objective: "Implement #2938",
    operations: ["implementation_question", "question", "tool_approval"], delegatablePolicyIds: [],
    ...(budgetAuthority ? { budgetAuthority } : {}) }, 1,
  { ...identity, kind: "human", actorId: identity.userId });
  assert.ok(enabled.ok, enabled.error ?? "admission failed");
  // The control change's own scope synchronization (#3363) is not what these tests count.
  sent.splice(0, sent.length, ...sent.filter((message) => (message as { type: string }).type !== "campaign_issue_scope"));
  const recovery = new CampaignRecoveryService(db, () => {}, log);
  return { db, svc, recovery, sent, logs, metadata, hub, identity };
}

// Component fixtures use the real CP authority and durable outbox, never live profile grants.
const recoveryBudget: CampaignBudgetAuthority = { version: 1, accounting: "managed_workers_only",
  unpriced: "stop", toolCalls: 120, concurrency: 2 };

function nativeRecoveryFixture() {
  // Stub runner metadata and receipts prove CP composition only, not live profile authenticity.
  const profile = { profile: "native_opus_5_5_high_read_only", controllerSha256: "a".repeat(64),
    executableSha256: "b".repeat(64), cliVersion: "2.1.296", accounting: "provider_list_estimate",
    account: "runner_default_claude", agentId: "reviewer" } as const;
  const h = fixture({ ...recoveryBudget, costUsd: 100, toolCalls: 3000, concurrency: 4, controlledReview: profile });
  h.db.setWorktreePath("child", "/fixture/worktrees/child");
  const planned = h.svc.recordCampaignPlan("root", { planComplete: true,
    items: [{ key: "original:2938", issue: { repository: "picoduck/wollipog", number: 2938 } }] });
  assert.ok(planned.ok, planned.error ?? "plan refused");
  const workItemId = planned.data!.items[0]!.workItemId;
  assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId, childSessionId: "child" }).ok);
  assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId, stage: { stage: "in_review",
    pullRequests: [{ repository: "picoduck/wollipog", number: 3068 }] } }).ok);
  const request = { requestId: "native_original", workItemId, pullRequest: { repository: "picoduck/wollipog", number: 3068 },
    baseSha: "a".repeat(40), headSha: "b".repeat(40), costUsd: 5, toolCalls: 20, brief: "Private CODE fixture brief" };
  const reserve = (requestId: string, extra: Partial<typeof request> = {}) => {
    const item = h.db.campaignWorkLedger.detail("root", workItemId, Date.now(), () => true)!;
    const control = h.db.getSession("root")!.orchestratorPolicy!.control!;
    assert.equal(control.mode, "full_control");
    if (control.mode !== "full_control") throw Error("Historical fixture boundary missing");
    return h.db.campaignReviewJobs.reserve("root", "r", "child", control.boundary.revision,
      profile, { ...request, requestId, ...extra }, { workItemAttemptId: item.currentAttempt!.id, issue: item.issue! });
  };
  return { ...h, reserve };
}

test("CP continuations pass the real runner journal admission and deduplicate in both control modes", () => {
  for (const mode of ["full_control", "custom"] as const) {
    const h = fixture();
    const directory = mkdtempSync(join(tmpdir(), "recovery-runner-journal-"));
    try {
      if (mode === "custom") assert.ok(h.svc.setCampaignControl("root", { mode }, 2,
        { ...h.identity, kind: "human", actorId: h.identity.userId }).ok);
      h.sent.length = 0;
      h.db.updateSessionStatus("root", "idle", 4);
      h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "ready", kind: "child_ready", now: 5 });
      h.svc.retryDuePrompts(10000);
      const message = h.sent.find(m => (m as {type:string}).type === "durable_session_command");
      assert.ok(isDurableSessionCommandMessage(message), "actual runner allowlist must admit the CP-produced envelope");
      const journal = new DurableCommandStore(directory, { ownerId: "fixture-runner", now: () => 10000 });
      assert.equal(journal.claim(message).kind, "new", "wire shape and payload digest pass the real journal");
      assert.equal(journal.claim({ ...message, requestId: "reconnect" }).kind, "duplicate", "reconnect cannot create another effect");
    } finally { h.db.close(); rmSync(directory, { recursive: true, force: true }); }
  }
});

test("a queued Custom continuation keeps existing liveness after a human execution-preference change", () => {
  const h = fixture();
  try {
    assert.ok(h.svc.setCampaignControl("root", { mode: "custom" }, 2,
      { ...h.identity, kind: "human", actorId: h.identity.userId }).ok);
    h.db.updateSessionStatus("root", "idle", 4);
    h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "ready", kind: "child_ready", now: 5 });
    h.hub.isRunnerOnline = () => false;
    h.svc.retryDuePrompts(10000);
    const staged = h.db.latestCampaignContinuation("root")!;
    assert.ok(staged);
    h.db.updateSessionConfig("root", { effort: "high" }, 11000); // Fixture equivalent of a permitted human edit.
    h.hub.isRunnerOnline = () => true;
    h.svc.retryDuePrompts(20000);
    assert.ok(h.sent.some(m => (m as {commandId?:string}).commandId === staged.commandId));
    assert.equal(h.db.getSession("root")!.orchestratorPolicy!.control?.mode, "custom");
    assert.equal(h.db.campaignProjection("root")!.recovery, undefined);
  } finally { h.db.close(); }
});

test("an older unknown native job survives a newer epoch and its late running receipt", () => {
  const h = nativeRecoveryFixture();
  try {
    const original = h.reserve("older");
    h.reserve("newer_base", { baseSha: "d".repeat(40) }); // Both were admitted before usage became unknown.
    h.svc.onCampaignReviewJobUpdate("r", { type: "campaign_review_job_update", jobId: original.jobId,
      nonce: original.nonce, state: "accounting_unavailable", toolCalls: 1 });
    h.db.updateSessionStatus("root", "idle", 99); // A reconnect status is not an accounting settlement.
    h.recovery.maintain(100);
    const before = h.db.campaignRecovery.projection("root").records.find(r => r.resource.occurrenceId === original.jobId)!;
    assert.equal(before.reason, "uncertain_outcome");
    h.svc.onCampaignReviewJobUpdate("r", { type: "campaign_review_job_update", jobId: original.jobId,
      nonce: original.nonce, state: "running", costUsd: 1, toolCalls: 2 });
    h.recovery.maintain(200);
    const after = h.db.campaignRecovery.projection("root").records.find(r => r.resource.occurrenceId === original.jobId);
    assert.ok(after, "a newer base and a progress receipt cannot reconcile the older job's final outcome");
    assert.equal(after.reason, "uncertain_outcome");
    assert.equal(h.db.campaignBudgets.active(original.jobId), true);
    assert.equal(h.db.campaignBudgets.view("root")!.state, "accounting_unavailable");
    assert.equal(h.svc.campaignReviewJob("root", original.jobId).data!.costUsd, 1);
  } finally { h.db.close(); }
});

test("native unknown usage retains the exact job and capacity without review replay or fabricated spend", () => {
  const h = nativeRecoveryFixture();
  try {
    const command = h.reserve("unknown");
    h.svc.onCampaignReviewJobUpdate("r", { type: "campaign_review_job_update", jobId: command.jobId,
      nonce: command.nonce, state: "accounting_unavailable", toolCalls: 1 });
    h.db.updateSessionStatus("root", "idle", 10);
    h.sent.length = 0;
    const before = h.db.campaignBudgets.view("root")!;
    h.recovery.maintain(100); h.svc.retryDuePrompts(10000);
    const record = h.db.campaignProjection("root")!.recovery!.records.find(r => r.resource.kind === "review_job")!;
    assert.equal(record.resource.occurrenceId, command.jobId);
    assert.equal(record.action, "reconcile_outcome");
    assert.equal(record.requiredInput, "reconcile_original_outcome");
    assert.equal(record.attempts, 0, "unknown accounting permits no new paid recovery wake");
    assert.equal(h.sent.length, 0);
    assert.equal(h.db.campaignBudgets.active(command.jobId), true);
    assert.deepEqual(h.db.campaignBudgets.view("root")!.outstanding, before.outstanding);
    assert.equal(h.svc.campaignReviewJob("root", command.jobId).data!.costUsd, null);
    assert.equal(JSON.stringify(record).includes("Private CODE"), false);
    assert.equal(JSON.stringify(record).includes(command.nonce), false);
    h.db.registerRunner(h.metadata, 20000, 217);
    h.svc.onCampaignReviewJobUpdate("r", { type: "campaign_review_job_update", jobId: command.jobId,
      nonce: command.nonce, state: "running", costUsd: 1, toolCalls: 2 });
    assert.equal(h.db.campaignBudgets.view("root")!.state, "accounting_unavailable");
    assert.equal(h.db.campaignBudgets.active(command.jobId), true);
    assert.equal(h.svc.campaignReviewJob("root", command.jobId).data!.costUsd, 1, "owned late usage stays charged");
    assert.equal(h.sent.some(m => (m as {type:string}).type === "cancel_campaign_review_job"), false,
      "unsupported peers receive no v218 cancellation frame");
    h.recovery.maintain(20001);
    assert.equal(h.db.campaignRecovery.projection("root").records.find(r => r.resource.kind === "review_job")!.reason,
      "uncertain_outcome", "a late running receipt cannot settle an unknown terminal outcome");
  } finally { h.db.close(); }
});

test("native invalid attempts and fourth valid objection remain blocked without resetting review ceilings", () => {
  for (const outcome of ["invalid", "objection"] as const) {
    const h = nativeRecoveryFixture();
    try {
      let command;
      for (let n = 1; n <= (outcome === "invalid" ? 2 : 4); n++) {
        command = h.reserve(`attempt_${n}`);
        h.svc.onCampaignReviewJobUpdate("r", { type: "campaign_review_job_update", jobId: command.jobId,
          nonce: command.nonce, state: "completed", costUsd: 1, toolCalls: 2,
          attemptValid: outcome === "objection", attemptConsumed: true,
          ...(outcome === "objection" ? { vote: "DOWNVOTE" as const } : {}), receiptSha256: "c".repeat(64),
          report: "Private reviewer report" });
      }
      h.sent.length = 0;
      h.recovery.maintain(100);
      const record = h.db.campaignProjection("root")!.recovery!.records.find(r => r.resource.kind === "review_job")!;
      assert.equal(record.resource.occurrenceId, command!.jobId);
      assert.equal(record.reason, "attempts_exhausted");
      assert.equal(record.state, "blocked");
      assert.equal(record.requiredInput, "none");
      assert.equal(JSON.stringify(record).includes("Private reviewer"), false);
      h.recovery.maintain(200);
      assert.equal(h.sent.length, 0);
      assert.equal(h.db.campaignProjection("root")!.recovery!.unattendedReady, false);
    } finally { h.db.close(); }
  }
});

test("recovery cannot stage or deliver a continuation under stale authority even with no human request", () => {
  const h = fixture();
  try {
    h.db.updateSessionStatus("root", "idle", 4);
    h.db.updateSessionStatus("child", "failed", 5);
    h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", subjectSessionId: "unaffected",
      eventId: "unrelated-ready", kind: "child_ready", now: 6 });
    h.db.raw().prepare("UPDATE sessions SET parent_control_policy_revision=parent_control_policy_revision+1 WHERE id='root'").run();
    h.svc.retryDuePrompts(10000);
    assert.equal(h.db.latestCampaignContinuation("root"), null, "stale authority fences the scheduler itself");
    assert.equal(h.sent.length, 0, "there is no human-wait status to incidentally hold this turn");
  } finally { h.db.close(); }
});

test("recovery preserves budget exhaustion and allocation ceilings before staging a provider effect", () => {
  for (const failure of ["exhausted", "allocation", "accounting_unavailable"] as const) {
    const h = fixture(recoveryBudget);
    try {
      h.sent.length = 0;
      h.db.updateSessionStatus("root", "idle", 4);
      h.db.updateSessionStatus("child", "failed", 5);
      h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "ready", kind: "child_ready", now: 6 });
      if (failure === "allocation") {
        const limit = h.db.campaignBudgets.allocation("root")!.toolCalls!;
        h.db.raw().prepare("UPDATE campaign_budget_members SET tools=? WHERE session_id='root'").run(limit);
      } else h.db.campaignBudgets.stop("root", failure, "Fixture admission stop");
      const before = h.db.campaignBudgets.dispatchState("root");
      h.svc.retryDuePrompts(10000);
      assert.equal(h.db.latestCampaignContinuation("root"), null, failure);
      assert.equal(h.sent.some(m => (m as {type:string}).type === "durable_session_command"), false, failure);
      assert.deepEqual(h.db.campaignBudgets.dispatchState("root"), before, "recovery cannot refund or replace a reservation");
      assert.equal(h.db.campaignProjection("root")!.recovery!.unattendedReady, false, failure);
      assert.equal(h.db.campaignRecovery.projection("root").records[0]!.attempts, 0, "blocked admission spends no recovery wake");
    } finally { h.db.close(); }
  }
});

test("a continuation staged before budget loss is fenced again at delivery", () => {
  const h = fixture(recoveryBudget);
  try {
    h.sent.length = 0;
    h.db.updateSessionStatus("root", "idle", 4);
    h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "ready", kind: "child_ready", now: 5 });
    h.hub.isRunnerOnline = () => false;
    h.svc.retryDuePrompts(10000);
    const staged = h.db.latestCampaignContinuation("root")!;
    assert.ok(staged);
    h.db.campaignBudgets.stop("root", "accounting_unavailable", "Unknown final usage fixture");
    h.hub.isRunnerOnline = () => true;
    h.svc.retryDuePrompts(20000);
    assert.equal(h.sent.some(m => (m as {type:string}).type === "durable_session_command"), false);
    assert.equal(h.db.getSessionPromptCommand(staged.commandId)!.state, "pending", "known non-delivery is retained");
  } finally { h.db.close(); }
});

test("automatic recovery respects existing session checkpoints and organization daily limits", () => {
  for (const guard of ["session", "checkpoint", "daily"] as const) {
    const h = fixture();
    try {
      h.db.updateSessionStatus("root", "idle", 4);
      h.db.appendEvent("root", { kind: "token_usage", inputTokens: 1, costUsd: 2 }, Date.now(), { accrueUsage: true });
      if (guard === "session") h.db.updateSessionCostBudget("root", 1, 5);
      if (guard === "checkpoint") h.db.updateSessionCostCheckpoints("root", [1], 5);
      if (guard === "daily") h.db.setUsageDailyBudget(h.identity.organizationId, 1, 5);
      h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "ready", kind: "child_ready", now: 6 });
      h.svc.retryDuePrompts(10000);
      assert.equal(h.sent.length, 0, guard);
      assert.equal(h.db.latestCampaignContinuation("root"), null, guard);
      assert.equal(h.db.getSession("root")!.pendingApproval, null, "recovery cannot create an override prompt");
      assert.equal(h.db.campaignProjection("root")!.recovery!.automation!.state, "budget_held", guard);
    } finally { h.db.close(); }
  }
});

test("campaign continuation respects owner-day holds and the existing shared root's unpriced guard (#3235)", () => {
  for (const shared of [false, true]) {
    const { db, identity } = fixture();
    try {
      db.updateSessionStatus("root", "idle", 4);
      if (shared) {
        db.raw().prepare("UPDATE session_ownership SET owner_kind='organization', owner_id=? WHERE session_id='root'")
          .run(identity.organizationId);
        db.raw().prepare("INSERT INTO session_launchers VALUES ('root', ?, 4)").run(identity.userId);
      }
      db.setUsageDailyBudget(identity.organizationId, 10, 5);
      const admission = () => db.campaignContinuationAdmission("root").state;
      const initial = admission();
      assert.notEqual(initial, "budget_held");
      db.appendEvent(shared ? "root" : "child", { kind: "token_usage", model: "codex-no-rate", inputTokens: 1 },
        Date.now(), { accrueUsage: true });
      const hold = db.campaignContinuationAdmission("root");
      assert.equal(hold.state, "budget_held", shared ? "shared root's own usage" : "owner's other session");
      assert.match(hold.reason ?? "", /no rate/);
      assert.doesNotMatch(hold.reason ?? "", /Continue|\?/, "automatic recovery cannot answer a session's question");
      db.acknowledgeSessionCostUnpriced("root", Date.now());
      assert.equal(admission(), initial);
    } finally { db.close(); }
  }
});

test("fresh Full Control grants cannot rebind an old queued continuation", () => {
  const h = fixture();
  try {
    h.db.updateSessionStatus("root", "idle", 4);
    h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "ready", kind: "child_ready", now: 5 });
    h.hub.isRunnerOnline = () => false;
    h.svc.retryDuePrompts(10000);
    const staged = h.db.latestCampaignContinuation("root")!;
    assert.ok(staged);
    const payload = h.db.getSessionPromptCommand(staged.commandId)!.payloadJson;
    const principal = { ...h.identity, kind: "human" as const, actorId: h.identity.userId };
    assert.ok(h.svc.setCampaignControl("root", { mode: "custom" }, 2, principal).ok);
    assert.ok(h.svc.setCampaignControl("root", { mode: "full_control", objective: "Implement #2938",
      operations: ["implementation_question", "question", "tool_approval"], delegatablePolicyIds: [] }, 3, principal).ok);
    h.hub.isRunnerOnline = () => true;
    h.svc.retryDuePrompts(20000);
    assert.equal(h.sent.some(m => (m as {type:string}).type === "durable_session_command"), false);
    assert.equal(h.db.campaignProjection("root")!.recovery!.automation!.state, "authority_unavailable");
    assert.equal(h.db.getSessionPromptCommand(staged.commandId)!.payloadJson, payload);
    assert.equal(h.db.latestCampaignContinuation("root")!.continuationId, staged.continuationId);
  } finally { h.db.close(); }
});

test("Full Control cannot deliver a legacy queued continuation without its authority binding", () => {
  const h = fixture();
  try {
    h.db.updateSessionStatus("root", "idle", 4);
    h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "ready", kind: "child_ready", now: 5 });
    h.hub.isRunnerOnline = () => false;
    h.svc.retryDuePrompts(10000);
    const staged = h.db.latestCampaignContinuation("root")!;
    h.db.raw().prepare("UPDATE orchestrator_campaign_continuations SET authority_digest=NULL WHERE command_id=?")
      .run(staged.commandId);
    h.hub.isRunnerOnline = () => true;
    h.svc.retryDuePrompts(20000);
    assert.equal(h.sent.length, 0);
    assert.equal(h.db.campaignProjection("root")!.recovery!.unattendedReady, false);
  } finally { h.db.close(); }
});

test("a parked sign-in is never a human exception under Full Control: the Orchestrator may only decline it, as content-safe blocked work", () => {
  const h = fixture();
  try {
    const secret = "https://private.example/token?bearer=secret";
    const pending: PendingApproval = { requestId: "auth", occurrenceId: secret, title: "Sign In", kind: "authentication", options: [] };
    h.db.setPendingApproval("child", pending);
    h.db.updateSessionStatus("child", "input_required", 3);
    h.recovery.maintain(100);
    const before = h.db.campaignProjection("root")!.recovery!;
    assert.equal(before.waitingHuman, 0, "nobody is asked to sign in (#2940)");
    const record = before.records[0]!;
    assert.equal(record.resource.occurrenceId, recoveryCoordinate(secret));
    assert.equal(record.effectiveOwner, "orchestrator");
    assert.equal(JSON.stringify(before).includes("private.example"), false);
    assert.equal(h.svc.descendantRequests("root", () => true, "human").data!.requests.filter((r) => r.responseOwner === "human").length, 0);
    const owned = h.svc.descendantRequests("root", () => true).data!.requests.find((r) => r.sessionId === "child")!;
    assert.equal(owned.authorityEvaluation!.disposition, "decline");
    assert.equal(h.svc.resolveDescendantRequest("root", "child", secret, { action: "approve", optionId: "any" }, () => true).ok, false);
    assert.ok(h.svc.resolveDescendantRequest("root", "child", secret, { action: "dismiss" }, () => true).ok);
    assert.deepEqual(h.sent.filter((m) => (m as { type: string }).type === "resolve_permission").map((m) => (m as { optionId: string | null }).optionId), [null]);
    h.db.setPendingApproval("child", null);
    h.db.updateSessionStatus("child", "idle", 400);
    h.recovery.maintain(400);
    const after = h.db.campaignProjection("root")!.recovery!;
    assert.equal(after.waitingHuman, 0);
    const blocked = after.records.filter((candidate) => candidate.reason === "request_declined");
    assert.deepEqual(blocked.map((candidate) => [candidate.state, candidate.action, candidate.requiredInput]), [["blocked", "continue_without_request", "none"]]);
    assert.equal(after.unattendedReady, false, "blocked work is visible, never silently ready");
    h.recovery.maintain(500); h.recovery.maintain(600);
    assert.deepEqual(h.db.campaignProjection("root")!.recovery, after, "repeated sweeps never duplicate or re-dispatch it");
    assert.equal(JSON.stringify(after).includes("private.example"), false);
  } finally { h.db.close(); }
});

test("a delivered decline is recorded once per session and class, and revocation cancels the blocked work", () => {
  const h = fixture();
  try {
    h.db.updateSessionStatus("child", "running", 3);
    for (const occurrenceId of ["first", "first", "second"]) {
      h.svc.onSessionEvent("child", { kind: "question_request", requestId: occurrenceId, occurrenceId, requestSource: "provider_question",
        questions: [{ id: "value", question: "Which password should I use?", secret: true, options: [{ label: "A" }, { label: "B" }] }] });
    }
    const revision = h.db.getSession("root")!.parentControlPolicy!.revision;
    assert.deepEqual(h.db.campaignRecovery.declines("root", revision).map((decline) => [decline.sessionId, decline.requestClass, decline.count]),
      [["child", "secrets_and_sign_in", 2]], "two distinct occurrences, one record; a redelivery counts once");
    const records = () => h.db.campaignProjection("root")!.recovery?.records.filter((record) => record.reason === "request_declined") ?? [];
    assert.equal(records().length, 1);
    assert.equal(records()[0]!.state, "blocked");
    const principal = { ...h.identity, kind: "human" as const, actorId: h.identity.userId };
    assert.ok(h.svc.setCampaignControl("root", { mode: "custom" }, revision, principal).ok);
    h.recovery.maintain(1000);
    assert.equal(records().length, 0, "revocation restores Custom: no Full Control blocked work remains active");
  } finally { h.db.close(); }
});

/** A child's runner snapshot, as the runner reports it, carrying or clearing a hold. */
function childSnapshot(extra: Partial<SessionSnapshot>): SessionSnapshot {
  return { id: "child", workspaceId: "w", agentId: "agent", status: "input_required", title: "child", driver: "codex-app-server",
    config: { model: "gpt-6.1-sol" }, costUsd: 0, tokensIn: 0, tokensOut: 0, useWorktree: true,
    worktreePath: "/repos/test/.agent-worktrees/child", preview: null, pendingApproval: null, seq: 0, historyEpoch: 0,
    createdAt: 1, updatedAt: 3, ...extra };
}

test("a request a reconnecting runner restores gets the same standing decline as a live one", () => {
  const h = fixture();
  try {
    // The runner was away when the request was parked, so nothing could deliver a response.
    h.hub.sendToRunner = () => false;
    const pending: PendingApproval = { requestId: "restored", occurrenceId: "restored", kind: "question", title: "Credential",
      options: [], requestSource: "provider_question",
      questions: [{ id: "value", question: "Which password should I use?", secret: true, options: [{ label: "A" }, { label: "B" }] }] };
    h.svc.onSessionEvent("child", { kind: "question_request", requestId: pending.requestId, occurrenceId: pending.occurrenceId,
      requestSource: "provider_question", questions: pending.questions! });
    assert.ok(h.db.getSession("child")!.pendingApproval, "undeliverable while the runner is away");
    assert.equal(h.sent.length, 0);
    // The runner reconnects and reports the same pending request in its snapshot.
    h.hub.sendToRunner = (_id, message) => { h.sent.push(message); return true; };
    h.svc.applySessionRuntimeUpdate("r", childSnapshot({ pendingApproval: pending, updatedAt: 6 }));
    const dismissed = h.sent.filter((message) => (message as { type: string }).type === "answer_question") as Array<{ requestId: string; action: string }>;
    assert.deepEqual(dismissed.map((message) => [message.requestId, message.action]), [["restored", "dismiss"]]);
    assert.equal(h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined").length, 1);
  } finally { h.db.close(); }
});

const credentialQuestion: PendingApproval = { requestId: "secret-q", occurrenceId: "secret-q", kind: "question", title: "Credential",
  options: [], requestSource: "provider_question",
  questions: [{ id: "value", question: "Which password should I use?", secret: true, options: [{ label: "A" }, { label: "B" }] }] };
const sentOf = (sent: unknown[], type: string) => sent.filter((message) => (message as { type: string }).type === type) as
  Array<{ sessionId: string; requestId: string; action?: string; optionId?: string | null }>;

test("a card restored only by runner registration gets its standing decline, once (#2940 CR-2.2)", () => {
  const h = fixture();
  try {
    h.svc.hydrateRunnerSessions("r", [
      childSnapshot({ id: "root", title: "root", status: "running" }),
      childSnapshot({ pendingApproval: credentialQuestion }),
      childSnapshot({ id: "unaffected", title: "unaffected", status: "running" }),
    ]);
    assert.deepEqual(sentOf(h.sent, "answer_question").map((message) => [message.sessionId, message.requestId, message.action]),
      [["child", "secret-q", "dismiss"]], "one dismissal with no later runtime update");
    assert.equal(h.db.getSession("child")!.pendingApproval, null, "no pending card remains");
    assert.equal(h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined").length, 1);
  } finally { h.db.close(); }
});

test("a repeated snapshot never answers the same occurrence twice (#2940 CR-2.3)", async () => {
  // A credential decline, a root question dismissal, and a sign-in dismissal whose runner resolution
  // is still pending: each restored card is answered exactly once across repeated snapshots.
  const rootQuestion: PendingApproval = { requestId: "root-q", occurrenceId: "root-q", kind: "question", title: "Placement",
    options: [], requestSource: "provider_question",
    questions: [{ id: "placement", question: "Which placement?", options: [{ label: "Inline (Recommended)" }, { label: "Footer" }] }] };
  const signIn: PendingApproval = { requestId: "provider-auth:1", occurrenceId: "auth-occurrence", kind: "authentication", title: "Authentication Required",
    options: [{ optionId: "auth:revalidate", name: "Retry", kind: "allow_once" }, { optionId: "auth:dismiss", name: "Dismiss Recovery", kind: "reject_once" }] };
  for (const [sessionId, pending, type] of [["child", credentialQuestion, "answer_question"], ["root", rootQuestion, "answer_question"],
    ["child", signIn, "resolve_permission"]] as const) {
    const h = fixture();
    try {
      for (let index = 0; index < 3; index += 1) {
        h.svc.applySessionRuntimeUpdate("r", childSnapshot({ id: sessionId, title: sessionId, pendingApproval: pending, updatedAt: 10 + index }));
        // A root question is dismissed once its Decision Model screen settles (#4104).
        await settleScreens();
      }
      const answered = sentOf(h.sent, type).filter((message) => message.requestId === pending.requestId);
      assert.equal(answered.length, 1, `${pending.requestId}: answered exactly once`);
      if (sessionId === "root") assert.equal(answered[0]!.action, "dismiss", "the root's own question is dismissed, never answered for it (#2940)");
      if (pending.kind === "authentication") assert.equal(answered[0]!.optionId, "auth:dismiss");
    } finally { h.db.close(); }
  }
});

test("a sign-in card rebuilt after a runner restart with a fresh occurrence is not dismissed again (CR-3.4)", () => {
  const h = fixture();
  try {
    const card = (occurrenceId: string): PendingApproval => ({ requestId: "provider-auth:recovery-1", occurrenceId, kind: "authentication",
      title: "Authentication Required", options: [{ optionId: "auth:revalidate", name: "Retry", kind: "allow_once" },
        { optionId: "auth:dismiss", name: "Dismiss Recovery", kind: "reject_once" }] });
    // The standing dismissal is sent; the runner restarts before completing it.
    h.svc.applySessionRuntimeUpdate("r", childSnapshot({ pendingApproval: card("occurrence-before-restart"), updatedAt: 10 }));
    h.svc.failRunnerSessions("r");
    // Startup rebuilds the same recovery card, which mints a fresh occurrence id.
    h.svc.hydrateRunnerSessions("r", [
      childSnapshot({ id: "root", title: "root", status: "running", updatedAt: 20 }),
      childSnapshot({ pendingApproval: card("occurrence-after-restart"), updatedAt: 20 }),
      childSnapshot({ id: "unaffected", title: "unaffected", status: "running", updatedAt: 20 }),
    ]);
    const dismissals = sentOf(h.sent, "resolve_permission").filter((message) => message.requestId === "provider-auth:recovery-1");
    assert.deepEqual(dismissals.map((message) => message.optionId), ["auth:dismiss"], "exactly one dismissal across the restart");
  } finally { h.db.close(); }
});

test("a standing response the runner socket refused is retried by the next snapshot, still only once", () => {
  const h = fixture();
  try {
    h.hub.sendToRunner = () => false;
    h.svc.applySessionRuntimeUpdate("r", childSnapshot({ pendingApproval: credentialQuestion, updatedAt: 10 }));
    assert.equal(sentOf(h.sent, "answer_question").length, 0);
    h.hub.sendToRunner = (_id, message) => { h.sent.push(message); return true; };
    for (let index = 0; index < 2; index += 1) h.svc.applySessionRuntimeUpdate("r", childSnapshot({ pendingApproval: credentialQuestion, updatedAt: 11 + index }));
    assert.equal(sentOf(h.sent, "answer_question").length, 1, "a refused send released its claim; the delivered one is fenced");
  } finally { h.db.close(); }
});

test("a held child is recovered through the real recovery wake, and clearing the hold resolves it (#2938 AC2)", () => {
  const h = fixture();
  try {
    const detail = "PRIVATE-HOLD-DETAIL the selected worktree could not be verified";
    h.svc.applySessionRuntimeUpdate("r", childSnapshot({ worktreeRecovery: { recoveryId: "worktree-recovery:child",
      detectedAt: 2, selectedPath: "/repos/test/.agent-worktrees/child", expectedBranch: "agent/child", detail } }));
    assert.ok(h.db.getSession("child")!.holds?.length, "the runner-reported hold is current");
    h.db.updateSessionStatus("root", "idle", 4);
    const now = Date.now();
    h.recovery.maintain(now);
    const held = h.db.campaignRecovery.projection("root").records.find(record => record.action === "recover_hold")!;
    assert.deepEqual([held.resource.kind, held.resource.sessionId, held.effectiveOwner, held.reason, held.requiredInput],
      ["hold", "child", "orchestrator", "transient_failure", "none"]);
    assert.equal(held.resource.occurrenceId, recoveryCoordinate(h.db.getSession("child")!.holds![0]!.holdId),
      "the hold is identified by digest, never by its runner text");
    h.recovery.maintain(now + 1_000); // Transient holds retain their bounded backoff before the wake.
    const woken = h.db.campaignRecovery.projection("root").records.find(record => record.id === held.id)!;
    assert.deepEqual([woken.state, woken.attempts], ["dispatched", 1]);
    h.svc.retryDuePrompts(now + 32_000);
    const continuation = h.db.latestCampaignContinuation("root")!;
    assert.ok(continuation, "the wake reaches the parent's single continuation lane");
    const text = JSON.parse(h.db.getSessionPromptCommand(continuation.commandId)!.payloadJson).text as string;
    assert.match(text, /Action needed: yes/u);
    assert.match(text, /"action":"recover_hold"/u);
    assert.ok(text.includes(held.id));
    assert.equal(text.includes("PRIVATE-HOLD-DETAIL") || text.includes(".agent-worktrees"), false,
      "the wake names the hold's record, not the runner's detail or paths");
    h.svc.retryDuePrompts(now + 33_000);
    assert.equal(h.db.latestCampaignContinuation("root")!.continuationId, continuation.continuationId, "no duplicate turn");
    // The runner reports the hold cleared: the recovery is resolved, not left as automatic work.
    h.svc.applySessionRuntimeUpdate("r", childSnapshot({ status: "idle", worktreeRecovery: null, updatedAt: 5 }));
    assert.equal(h.db.getSession("child")!.holds?.length ?? 0, 0);
    h.recovery.maintain(now + 34_000);
    assert.equal(h.db.campaignRecovery.activeRecords("root").some(record => record.id === held.id), false);
    assert.equal((JSON.parse((h.db.raw().prepare("SELECT record_json FROM campaign_recovery WHERE id=?").get(held.id) as
      { record_json: string }).record_json) as { state: string }).state, "resolved");
  } finally { h.db.close(); }
});

test("a provider account switch hold waits for the Human and never wakes the parent (#2938 AC2)", () => {
  const h = fixture();
  try {
    h.svc.applySessionRuntimeUpdate("r", childSnapshot({ status: "queued", queueHold: { kind: "provider_account_switch",
      holdId: "account-switch:child", since: 2, target: "Fixture Account", queuedPrompts: 1, unfinishedBackgroundJobs: 1 } }));
    assert.ok(h.db.getSession("child")!.holds?.some(hold => hold.kind === "provider_account_switch"));
    h.db.updateSessionStatus("root", "idle", 4);
    const now = Date.now();
    for (const at of [now, now + 1_000, now + 31_000]) h.recovery.maintain(at);
    const record = h.db.campaignRecovery.projection("root").records.find(item => item.action === "recover_hold")!;
    assert.deepEqual([record.effectiveOwner, record.reason, record.state, record.requiredInput, record.attempts],
      ["human", "missing_access", "waiting_human", "restore_existing_access", 0]);
    assert.equal(JSON.stringify(record).includes("Fixture Account"), false);
    assert.equal(h.db.raw().prepare("SELECT COUNT(*) AS n FROM orchestrator_campaign_events WHERE occurrence_id=?").get(record.id)!.n, 0,
      "a human-owned hold reserves no parent wake");
  } finally { h.db.close(); }
});

test("a child whose command sandbox cannot start is blocked work for the person, not a retry (#3843)", () => {
  for (const [launchFailure, expected] of [
    ["codex_sandbox_unavailable", ["human", "unsupported_capability", "use_supported_capability"]],
    // An untyped failure, or a code this control plane does not know, stays the Orchestrator's retry.
    [undefined, ["orchestrator", "transient_failure", "none"]],
    ["future_code", ["orchestrator", "transient_failure", "none"]],
  ] as const) {
    const h = fixture();
    try {
      h.svc.onSessionStatus("child", "failed", "Codex's command sandbox cannot start here", undefined, "r",
        undefined, undefined, undefined, launchFailure);
      assert.equal(h.db.sessionLaunchFailure("child"), launchFailure === "codex_sandbox_unavailable" ? launchFailure : null);
      h.db.updateSessionStatus("root", "idle", 4);
      h.recovery.maintain(Date.now());
      const record = h.db.campaignRecovery.projection("root").records.find(item => item.action === "replace_worker")!;
      assert.deepEqual([record.resource.sessionId, record.effectiveOwner, record.reason, record.requiredInput],
        ["child", ...expected], String(launchFailure));
      if (launchFailure === "codex_sandbox_unavailable") {
        assert.equal(record.state, "waiting_human");
        assert.equal(JSON.stringify(record).includes("sandbox cannot start"), false, "the record carries no runner text");
        // A relaunch clears the typed reason with the failure it explained.
        h.db.updateSessionStatus("child", "starting", 6);
        assert.equal(h.db.sessionLaunchFailure("child"), null);
      }
    } finally { h.db.close(); }
  }
});

test("a typed launch failure survives reconnect hydration in either order (#3843 CR-1.2)", () => {
  const typedRecord = (h: ReturnType<typeof fixture>) => {
    h.db.updateSessionStatus("root", "idle", 4);
    h.recovery.maintain(Date.now());
    const record = h.db.campaignRecovery.projection("root").records.find(item => item.action === "replace_worker")!;
    return [record.effectiveOwner, record.reason, record.state];
  };
  const waitingForHuman = ["human", "unsupported_capability", "waiting_human"];
  // Registration hydrates the failure first, from a snapshot without the reason (an older runner,
  // or one restarted before it could send it); the buffered status then arrives.
  const buffered = fixture();
  try {
    buffered.svc.hydrateRunnerSessions("r", [childSnapshot({ status: "failed", updatedAt: 5 })]);
    assert.equal(buffered.db.getSession("child")!.status, "failed");
    assert.equal(buffered.db.sessionLaunchFailure("child"), null);
    buffered.svc.onSessionStatus("child", "failed", "Codex's command sandbox cannot start here", undefined, "r",
      undefined, undefined, undefined, "codex_sandbox_unavailable");
    assert.equal(buffered.db.sessionLaunchFailure("child"), "codex_sandbox_unavailable");
    assert.deepEqual(typedRecord(buffered), waitingForHuman);
  } finally { buffered.db.close(); }
  // The runner kept the reason with its failed state, so registration alone carries it.
  const hydrated = fixture();
  try {
    hydrated.svc.hydrateRunnerSessions("r", [childSnapshot({ status: "failed", launchFailure: "codex_sandbox_unavailable", updatedAt: 5 })]);
    assert.equal(hydrated.db.sessionLaunchFailure("child"), "codex_sandbox_unavailable");
    assert.deepEqual(typedRecord(hydrated), waitingForHuman);
    // A later snapshot without the field (an older runner) leaves it; a relaunch clears it.
    hydrated.svc.applySessionRuntimeUpdate("r", childSnapshot({ status: "failed", updatedAt: 6 }));
    assert.equal(hydrated.db.sessionLaunchFailure("child"), "codex_sandbox_unavailable");
    hydrated.svc.hydrateRunnerSessions("r", [childSnapshot({ status: "running", updatedAt: 7 })]);
    assert.equal(hydrated.db.sessionLaunchFailure("child"), null);
  } finally { hydrated.db.close(); }
});

test("an idle Full Control parent continues unrelated work while a child waits for a human", () => {
  const h = fixture();
  try {
    h.db.setPendingApproval("child", { requestId: "auth", occurrenceId: "auth-occ", title: "Sign In", kind: "authentication", options: [] });
    h.db.updateSessionStatus("child", "input_required", 3);
    h.db.updateSessionStatus("root", "idle", 4);
    h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", subjectSessionId: "unaffected",
      eventId: "unaffected-ready", kind: "child_ready", now: 5 });
    h.svc.retryDuePrompts(10_000);
    const continuation = h.db.latestCampaignContinuation("root");
    assert.ok(continuation, "human-owned child does not starve unrelated work");
    const command = h.db.getSessionPromptCommand(continuation.commandId)!;
    assert.ok(h.sent.some(message => (message as { type: string }).type === "durable_session_command"),
      "continuation reaches the runner rather than remaining held in the outbox");
    assert.match(command.payloadJson, /Reconcile unknown outcomes/);
    assert.match(command.payloadJson, /Hard denials and exhausted ceilings remain blocked/);
    h.svc.retryDuePrompts(20_000);
    assert.equal(h.db.latestCampaignContinuation("root")!.continuationId, continuation.continuationId);
    assert.equal(h.db.getSession("child")!.pendingApproval!.kind, "authentication");
  } finally { h.db.close(); }
});

test("stop, archive and authority revocation fence old recovery work", () => {
  for (const end of ["stop", "archive", "revoke"] as const) {
    const h = fixture();
    try {
      h.db.updateSessionStatus("child", "failed", 3);
      h.recovery.maintain(100);
      assert.equal(h.db.campaignProjection("root")!.recovery!.automatic, 1);
      if (end === "stop") h.svc.stop("root");
      if (end === "archive") h.db.setSessionArchived("root", true, 4);
      if (end === "revoke") h.db.updateSessionCampaignControl("root", { mode: "custom" }, 2, 4);
      h.recovery.maintain(2000);
      assert.equal(h.db.campaignRecovery.projection("root").automatic, 0);
      assert.equal(h.db.hasPendingCampaignContinuationEvents("root"), false);
    } finally { h.db.close(); }
  }
});

test("hard denied typed occurrences stay blocked without asking for an override", async () => {
  const h = fixture();
  try {
    const created = await h.svc.createWorkflowDecisionWithVideo("child", { requestId: "choice", resourceKey: "choice",
      resourceSnapshot: { category: "implementation_question", question: "May I implement test fixture A?",
        options: [{ optionId: "a", label: "Implement Fixture A" }] } });
    assert.ok(created.ok, created.error ?? "decision creation failed");
    const decision = created.data!;
    assert.ok(h.svc.resolveDescendantRequest("root", "child", decision.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny" }, () => true).ok);
    h.recovery.maintain(100);
    const records = h.db.campaignProjection("root")!.recovery!.records;
    assert.equal(records.find(record => record.reason === "hard_denial")!.requiredInput, "none");
    h.recovery.maintain(10000);
    assert.equal(h.db.workflowDecisionByOccurrence(decision.occurrenceId)!.status, "denied");
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 1);
  } finally { h.db.close(); }
});

test("a settled denial retires when its child report is verified and archived", async () => {
  const h = fixture();
  try {
    const decision = (await h.svc.createWorkflowDecisionWithVideo("child", { requestId: "denied-choice", resourceKey: "choice",
      resourceSnapshot: { category: "implementation_question", question: "May I use approach A?",
        options: [{ optionId: "a", label: "Use Approach A" }] } })).data!;
    assert.ok(h.svc.resolveDescendantRequest("root", "child", decision.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny" }, () => true).ok);
    h.recovery.maintain(100);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 1, "live hard denial stays blocked");
    h.db.updateSessionStatus("child", "completed", 110);
    h.recovery.maintain(111);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 1, "status alone does not establish completed delivery");
    h.db.setSessionArchived("child", true, 112);
    h.recovery.maintain(113);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 1, "unverified archive is still incomplete");
    h.db.setSessionArchived("child", false, 114);
    h.db.updateSessionStatus("child", "idle", 200);
    const report = h.db.appendEvent("child", { kind: "agent_message", text: "Completed using another approach.", final: true }, 201);
    h.db.verifyCampaignChildReport("root", "child", report.seq, 202);
    assert.equal(h.db.campaignChildReportVerified("root", "child"), true);
    h.recovery.maintain(203);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 0, "verified report makes the denied operation historical");
    h.db.setSessionArchived("child", true, 204);
    h.recovery.maintain(205);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 0);
    assert.equal(h.db.workflowDecisionByOccurrence(decision.occurrenceId)!.status, "denied", "original denial is never reopened");
    h.db.setSessionArchived("child", false, 206);
    h.db.appendEvent("child", { kind: "user_message", text: "Implement the next authorized work item." }, 207);
    h.db.updateSessionStatus("child", "running", 208);
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false, "new work needs its own verification");
    h.recovery.maintain(209);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 0, "historical denial does not reappear for new work");
    const next = (await h.svc.createWorkflowDecisionWithVideo("child", { requestId: "next-choice", resourceKey: "choice",
      resourceSnapshot: { category: "implementation_question", question: "May I use new approach A?",
        options: [{ optionId: "a", label: "Use New Approach A" }] } })).data!;
    assert.ok(h.svc.resolveDescendantRequest("root", "child", next.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny" }, () => true).ok);
    h.recovery.maintain(210);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 1, "historical proof does not clear the new denial");
  } finally { h.db.close(); }
});

test("a report verified before a fresh denial cannot settle that new occurrence", async () => {
  const h = fixture();
  try {
    h.db.updateSessionStatus("child", "idle", 10);
    const report = h.db.appendEvent("child", { kind: "agent_message", text: "Earlier work completed.", final: true }, 11);
    h.db.verifyCampaignChildReport("root", "child", report.seq, 12);
    const decision = (await h.svc.createWorkflowDecisionWithVideo("child", { requestId: "fresh-denial", resourceKey: "new-choice",
      resourceSnapshot: { category: "implementation_question", question: "May I use this new approach?",
        options: [{ optionId: "a", label: "Use the New Approach" }] } })).data!;
    assert.ok(h.svc.resolveDescendantRequest("root", "child", decision.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny" }, () => true).ok);
    h.db.updateSessionStatus("child", "idle", 20);
    assert.equal(h.db.campaignChildReportVerified("root", "child"), false, "new decision invalidates the prior report proof");
    h.recovery.maintain(30);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 1, "older accounting proof grants no settlement for a new denial");
  } finally { h.db.close(); }
});

test("human-wait continuation projection uses the same current authority admission as delivery", () => {
  for (const failure of ["stale_boundary", "unsupported_runner"] as const) {
    const h = fixture();
    try {
      h.db.setPendingApproval("child", { requestId: "auth", occurrenceId: "auth-occ", title: "Sign In", kind: "authentication", options: [] });
      h.db.updateSessionStatus("child", "input_required", 3);
      h.db.updateSessionStatus("root", "idle", 4);
      h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", subjectSessionId: "unaffected",
        eventId: "unaffected-ready", kind: "child_ready", now: 5 });
      if (failure === "stale_boundary") h.db.raw().prepare(
        "UPDATE sessions SET parent_control_policy_revision=parent_control_policy_revision+1 WHERE id='root'").run();
      else h.db.registerRunner(h.metadata, 10, 214);
      assert.equal(h.db.campaignMayContinueWhileHumanWaiting("root"), false);
      assert.equal(h.db.campaignProjection("root")!.continuation!.state, "held", failure);
      h.svc.retryDuePrompts(10000);
      assert.equal(h.sent.some(message => (message as { type: string }).type === "durable_session_command"), false);
    } finally { h.db.close(); }
  }
});

test("routine forge staleness leaves refresh to the background reader without spending recovery attempts", () => {
  const h = fixture();
  try {
    const planned = h.db.campaignWorkLedger.recordPlan("root", "root", { items: [{ key: "original:2938" }], planComplete: true }, 10);
    assert.ok(planned.ok);
    assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: planned.data.items[0]!.workItemId,
      stage: { stage: "awaiting_checks", pullRequests: [{ repository: "picoduck/wollipog", number: 42 }] } }, 20).ok);
    h.db.updateSessionStatus("root", "idle", 21);
    const passing = { state: "passing" as const, failing: 0, passing: 1, pending: 0 };
    for (let episode = 0; episode < 5; episode++) {
      const now = 100 + episode * 1000000;
      h.db.campaignForgeObservations.record("root", "r", [{ ref: { repository: "picoduck/wollipog", number: 42 },
        observation: { state: "open", draft: false, headSha: "a".repeat(40), baseRef: "main", reviewDecision: "approved",
          checks: passing, requiredChecks: passing, mergeQueue: null, mergeCommitSha: null } }], now);
      h.recovery.maintain(now);
      h.recovery.maintain(now + 700000);
      h.recovery.maintain(now + 730000);
      assert.equal(h.db.campaignProjection("root")!.recovery!.records.length, 0, "a stale read is not an uncertain external effect");
      assert.equal(h.db.hasPendingCampaignContinuationEvents("root"), false, "background refresh needs no parent turn");
    }
  } finally { h.db.close(); }
});

test("uncertain steering keeps its original occurrence and requests reconciliation, never prompt replay", () => {
  const h = fixture();
  try {
    h.logs.length = 0; // Exclude the fixture service's initial grant, then observe this recovery sweep.
    h.db.createSteeringAttempt({ requestId: "steer-1", sessionId: "child", submissionId: "original-submission",
      turnId: "original-turn", source: "direct", requestSha256: "a".repeat(64), text: "private prompt", now: 10 });
    h.db.markSteeringAttemptUncertain("steer-1", 20);
    h.db.updateSessionStatus("root", "idle", 21);
    h.recovery.maintain(100);
    const record = h.db.campaignProjection("root")!.recovery!.records.find(item => item.resource.kind === "steering")!;
    assert.equal(record.action, "reconcile_outcome");
    assert.equal(record.resource.occurrenceId, recoveryCoordinate("original-submission"));
    assert.equal(record.state, "dispatched");
    assert.equal(h.db.listSteeringAttempts("child")[0]!.state, "uncertain");
    assert.equal(h.sent.length, 0, "recovery event does not resend a prompt");
    h.recovery.maintain(200);
    assert.equal(h.db.campaignProjection("root")!.recovery!.records[0]!.attempts, 1);
    h.db.setSessionArchived("child", true, 201);
    h.recovery.maintain(202);
    assert.equal(h.db.campaignProjection("root")!.recovery!.records.find(item => item.resource.kind === "steering")!.reason,
      "uncertain_outcome", "archival does not reconcile an external prompt outcome");
    const admissionLogs = h.logs.filter(message => JSON.parse(message).event === "campaign_recovery_admission");
    assert.equal(admissionLogs.length, 1, "unchanged admission emits no repeated sweep log");
    assert.ok(h.logs.every(message => !message.includes("private prompt")));
    // A durable event caused by the provider's exact replay retires existing recovery.
    h.db.recordSteeringResult("r", { type: "steer_session_result", requestId: "steer-1",
      sessionId: "child", submissionId: "original-submission", turnId: "original-turn",
      disposition: "uncertain", reason: "transport_uncertain" }, 203);
    assert.equal(h.db.resolveSteeringAttemptFromUserMessage("child", "original-submission", "original-turn", 203), true);
    h.recovery.maintain(204);
    assert.equal(h.db.listSteeringAttempts("child")[0]!.state, "accepted");
    assert.equal(h.db.campaignProjection("root")!.recovery!.records.some(item =>
      item.resource.kind === "steering" && item.state !== "resolved"), false);
  } finally { h.db.close(); }
});

test("an input-required parent never dispatches held work or changes fixed execution preferences", () => {
  const h = fixture();
  try {
    h.db.updateSessionStatus("root", "input_required", 10);
    h.db.updateSessionStatus("child", "failed", 10);
    const before = h.db.getSession("root")!.orchestratorPolicy!.behavior;
    h.recovery.maintain(20); h.recovery.maintain(5000);
    assert.equal(h.db.hasPendingCampaignContinuationEvents("root"), false);
    assert.equal(h.db.campaignProjection("root")!.recovery!.records[0]!.attempts, 0);
    assert.deepEqual(h.db.getSession("root")!.orchestratorPolicy!.behavior, before);
    assert.equal(h.db.getSession("root")!.status, "input_required");
  } finally { h.db.close(); }
});

test("missing recovery capability explicitly prevents unattended readiness and admission", () => {
  const h = fixture();
  try {
    h.db.registerRunner(h.metadata, 10, 214);
    h.db.updateSessionStatus("root", "idle", 11);
    h.db.updateSessionStatus("child", "failed", 11);
    h.recovery.maintain(20); h.recovery.maintain(5000);
    const recovery = h.db.campaignProjection("root")!.recovery!;
    assert.equal(recovery.unattendedReady, false);
    assert.equal(recovery.automation!.state, "unsupported_capability");
    assert.equal(recovery.records[0]!.attempts, 0);
    assert.equal(h.db.hasPendingCampaignContinuationEvents("root"), false);
  } finally { h.db.close(); }
});

test("derived recovery metadata is stripped from stored and runner-originated requests", () => {
  const h = fixture();
  try {
    const request: PendingApproval = { requestId: "auth", occurrenceId: "auth-occ", title: "Sign In", kind: "authentication", options: [] };
    h.db.setPendingApproval("child", request);
    h.recovery.maintain(10);
    const decorated = h.db.getSession("child")!.pendingApproval!;
    assert.ok(decorated.campaignRecovery);
    h.db.setPendingApproval("child", { ...decorated, additionalRequests: [{ ...decorated, requestId: "other", occurrenceId: "other-occ" }] });
    const raw = h.db.raw().prepare("SELECT pending_approval FROM sessions WHERE id='child'").get() as { pending_approval: string };
    assert.equal(raw.pending_approval.includes('"campaignRecovery"'), false, "derived metadata is not persisted, including sibling requests");
    h.db.raw().prepare("UPDATE sessions SET pending_approval=? WHERE id='child'").run(JSON.stringify(decorated));
    h.db.updateSessionCampaignControl("root", { mode: "custom" }, 2, 20);
    h.recovery.maintain(30);
    assert.equal(h.db.getSession("child")!.pendingApproval!.campaignRecovery, undefined, "legacy stored metadata cannot survive the live mapper");
  } finally { h.db.close(); }
});

test("same-millisecond replacement decisions supersede stale denied recovery", async () => {
  const h = fixture();
  try {
    const snapshot = { category: "implementation_question" as const, question: "May I implement test fixture A?",
      options: [{ optionId: "a", label: "Implement Fixture A" }] };
    const first = (await h.svc.createWorkflowDecisionWithVideo("child", { requestId: "old", resourceKey: "same", resourceSnapshot: snapshot })).data!;
    assert.ok(h.svc.resolveDescendantRequest("root", "child", first.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny" }, () => true).ok);
    const second = (await h.svc.createWorkflowDecisionWithVideo("child", { requestId: "new", resourceKey: "same", resourceSnapshot: snapshot })).data!;
    assert.ok(second);
    h.db.raw().prepare("UPDATE workflow_decisions SET created_at=100 WHERE occurrence_id IN (?,?)")
      .run(first.occurrenceId, second.occurrenceId);
    assert.equal(h.db.campaignRecoverySettledDecisions("root").length, 0);
    h.recovery.maintain(1000);
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 0);
  } finally { h.db.close(); }
});

function completedPrFixture(budgetAuthority?: CampaignBudgetAuthority) {
  const h = fixture(budgetAuthority), now = Date.now();
  const plan = h.db.campaignWorkLedger.recordPlan("root", "root", { items: [{ key: "original:2938",
    issue: { repository: "picoduck/wollipog", number: 2938 } }], planComplete: true }, now);
  assert.ok(plan.ok);
  const itemId = plan.data.items[0]!.workItemId, ref = { repository: "picoduck/wollipog", number: 42 };
  assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: itemId,
    stage: { stage: "awaiting_checks", pullRequests: [ref] } }, now).ok);
  const checks = { state: "failing" as const, failing: 1, passing: 0, pending: 0 };
  const observation: CampaignForgePullRequestObservation = { state: "open", draft: false, headSha: "a".repeat(40),
    baseRef: "main", reviewDecision: "approved", checks, requiredChecks: checks, mergeQueue: null, mergeCommitSha: null };
  h.db.campaignForgeObservations.record("root", "r", [{ ref, observation }], now);
  for (const child of ["child", "unaffected"]) {
    h.db.updateSessionStatus(child, "idle", now);
    const report = h.db.appendEvent(child, { kind: "agent_message", text: "Component fixture completed.", final: true }, now);
    h.db.verifyCampaignChildReport("root", child, report.seq, now);
    h.db.setSessionArchived(child, true, now);
  }
  h.db.updateSessionStatus("root", "idle", now);
  return { ...h, now, itemId, ref, observation };
}

test("owner API restores the original requester separately and retains worktree and review history", async () => {
  const h = completedPrFixture({ version: 1, accounting: "managed_workers_only", unpriced: "stop", costUsd: 90, toolCalls: 300, concurrency: 3 });
  const app = Fastify();
  let principal: AuthPrincipal = { ...h.identity, kind: "human", actorId: h.identity.userId };
  registerCampaignRecoveryExtensionRoutes(app, { db: h.db, requestPrincipal: () => principal });
  const base = "/api/sessions/root/campaign/recovery-extensions";
  const post = (path: string, payload: unknown) => app.inject({ method: "POST", url: base + path,
    headers: { "content-type": "application/json" }, payload: JSON.stringify(payload) });
  try {
    // All state below belongs to this isolated in-memory fixture. No live worker is restored.
    const worktree = { id: "preserved", path: "/fixture/original", branch: "original-branch", source: "created",
      pullRequest: { url: "https://github.com/picoduck/wollipog/pull/42", state: "open", headOid: h.observation.headSha } };
    h.db.raw().prepare("UPDATE sessions SET worktrees=?,worktree_path=? WHERE id='child'").run(JSON.stringify([worktree]), worktree.path);
    h.db.raw().prepare(`INSERT INTO review_sessions(review_session_id,requester_session_id,runner_id,repository,pr_number,
      head_sha,reviewer,state,created_at,updated_at,round_json,output) VALUES('historical-review','child','r','picoduck/wollipog',42,?,
      'claude-code','completed',1,2,?,?)`).run(h.observation.headSha,
      JSON.stringify({ epoch: 2, round: 3, attempt: 1, findings: ["retained finding"] }), "Original report");
    const before = h.db.raw().prepare("SELECT * FROM review_sessions").all();
    const obs = { action: "repair_checks" as const, owner: "orchestrator" as const, reason: "failed_checks" as const,
      resource: { kind: "pull_request" as const, sessionId: "root", repository: h.ref.repository,
        pullRequest: h.ref.number, occurrenceId: h.observation.headSha }, signal: "failed" };
    for (let n = 0; n < 4; n++) {
      h.db.campaignRecovery.synchronize("root", h.db.getSession("root")!.parentControlPolicy!.revision, true, [{ ...obs, signal: String(n) }], h.now + n);
      h.db.campaignRecovery.dispatchDue("root", h.db.getSession("root")!.parentControlPolicy!.revision, h.now + n, () => {});
    }
    h.db.campaignRecovery.synchronize("root", h.db.getSession("root")!.parentControlPolicy!.revision, true, [obs], h.now + 5);
    const record = h.db.campaignRecovery.activeRecords("root")[0]!;
    principal = { kind: "agent", actorId: "root", organizationId: h.identity.organizationId,
      credentialSessionId: "root", orchestrator: true, delegatedScope: h.db.sessionScope("root")! };
    assert.equal((await post("/preview", { recoveryId: record.id, extraInstructions: 1 })).statusCode, 403);
    principal = { ...h.identity, kind: "human", actorId: h.identity.userId };
    const preview = await post("/preview", { recoveryId: record.id, extraInstructions: 1 });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().restorationRequired, true);
    const payload = { requestId: "owner-one", snapshot: preview.json().snapshot };
    assert.equal((await post("/apply", payload)).statusCode, 409, "admission never restores an archived requester");
    assert.equal(h.db.getSession("child")!.archived, true);
    h.db.setSessionArchived("child", false, h.now + 6);
    const restored = await post("/preview", { recoveryId: record.id, extraInstructions: 1 });
    assert.equal(restored.statusCode, 200, restored.body);
    payload.snapshot = restored.json().snapshot;
    h.db.raw().prepare(`INSERT INTO review_sessions(review_session_id,requester_session_id,runner_id,repository,pr_number,
      head_sha,reviewer,state,created_at,updated_at) VALUES('replacement-review','deleted-original','r','picoduck/wollipog',42,?,
      'claude-code','completed',1,2)`).run(h.observation.headSha);
    assert.equal((await post("/apply", payload)).statusCode, 409, "unknown original ownership cannot be erased by replacement");
    h.db.raw().prepare("DELETE FROM review_sessions WHERE review_session_id='replacement-review'").run();
    assert.equal((await post("/apply", { ...payload, snapshot: { ...payload.snapshot, ownerUserId: "another-owner" } })).statusCode, 409);
    assert.equal((await post("/preview", { recoveryId: record.id, extraInstructions: 100 })).statusCode, 409);
    assert.equal((await post("/apply", { requestId: "malformed", snapshot: { record: {} } })).statusCode, 409);
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: { ...h.observation,
      checks: { state: "passing", failing: 0, passing: 1, pending: 0 },
      requiredChecks: { state: "passing", failing: 0, passing: 1, pending: 0 } } }], Date.now());
    assert.equal((await post("/apply", payload)).statusCode, 409, "repaired checks invalidate the preview before the next sweep");
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: h.observation }], Date.now());
    const stale = { ...payload, snapshot: { ...payload.snapshot, record: { ...record, attempts: 3 } } };
    assert.equal((await post("/apply", stale)).statusCode, 409);
    const applied = await post("/apply", payload);
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal((await post("/apply", payload)).body, applied.body, "lost response reconciles the same receipt");
    const context = recoveryExtensionContext(h.db, "root", record, Date.now())!;
    h.db.raw().prepare("UPDATE sessions SET worktrees=? WHERE id='child'").run(JSON.stringify([
      { ...worktree, pullRequest: { ...worktree.pullRequest, mergeQueue: { position: 1 } } }]));
    assert.equal(recoveryExtensionContext(h.db, "root", record, Date.now())!.binding, context.binding,
      "routine reconciliation metadata does not change authority or worktree identity");
    const root = h.db.getSession("root")!;
    const increased = h.svc.increaseCampaignBudget("root", { costUsd: 120, basis: { generation: root.campaignAllocation!.generation,
      revision: root.campaignAllocation!.revision, policyRevision: root.parentControlPolicy!.revision,
      ceilingRevision: h.db.campaignBudgets.view("root")!.ceilingRevision! } }, { ...h.identity, kind: "human", actorId: h.identity.userId });
    assert.ok(increased.ok, increased.error ?? "refused");
    assert.equal(recoveryExtensionContext(h.db, "root", record, Date.now())!.binding, context.binding,
      "nor does the owner increasing the campaign's limits");
    h.db.raw().prepare("UPDATE sessions SET worktrees=? WHERE id='child'").run(JSON.stringify([worktree]));
    h.recovery.maintain(Date.now());
    assert.equal(h.db.campaignRecovery.activeRecords("root")[0]!.attempts, 5);
    assert.deepEqual(h.db.raw().prepare("SELECT * FROM review_sessions").all(), before);
    assert.deepEqual(h.db.getSession("child")!.worktrees, [worktree]);
    assert.equal(h.db.getSession("child")!.worktreePath, worktree.path);
    assert.equal((await post("/owner-one/revoke", {})).statusCode, 200);
    assert.equal((await post("/apply", payload)).json().receipt.revokedAt !== null, true, "retry cannot reauthorize revoked history");
  } finally { await app.close(); h.db.close(); }
});

function handedOffRecoveryFixture() {
  const h = completedPrFixture();
  const { db, svc, ref, itemId, now } = h;
  h.metadata.agents[0]!.capabilities = { models: [{ id: "gpt-6.1-sol", displayName: "Fixture", default: true, defaultEffort: "high" }],
    effortLevels: ["high"], slashCommands: [], supportsImages: true, supportsApprovals: true, permissionModes: ["default"] };
  db.registerRunner(h.metadata, now, PROTOCOL_VERSION);
  const branch = "original-work";
  const worktree = { id: "preserved", path: "/fixture/original", branch, source: "created" };
  // The archived requester has preserved inventory but no selected path. The pre-handoff
  // recovery record remains exhausted and fenced even after it stops being a forge target.
  db.raw().prepare("UPDATE sessions SET worktrees=?,worktree_path=NULL WHERE id='child'").run(JSON.stringify([worktree]));
  db.updateSessionStatus("child", "stopped", now, RUNNER_REPORTED_STOP);
  db.raw().prepare(`INSERT INTO review_sessions(review_session_id,requester_session_id,runner_id,repository,pr_number,
    head_sha,reviewer,state,created_at,updated_at,round_json,output) VALUES('original-review','child','r',?,42,?,
    'claude-code','completed',1,2,?,?)`).run(ref.repository, h.observation.headSha,
    JSON.stringify({ epoch: 2, round: 4, attempt: 1 }), "Original report");
  const revision = db.getSession("root")!.parentControlPolicy!.revision;
  const observation = { ...h.observation, headBranch: { name: branch, tipSha: h.observation.headSha } };
  const previousApproval = db.createWorkflowDecision({ requestId: "previous-rerun", occurrenceId: "workflow_previous_rerun",
    sessionId: "child", controllingSessionId: "root", authority: "human", category: "ci_rerun", resourceKey: "previous-rerun",
    resourceSnapshot: { category: "ci_rerun", repository: ref.repository, runId: 191, attempt: 1, headSha: observation.headSha },
    resourceDigest: "b".repeat(64), policyRevision: revision, createdAt: now - 3 })!.decision;
  assert.ok(db.resolveWorkflowDecision(previousApproval.occurrenceId, "human", "approved", now - 2));
  assert.equal(db.markWorkflowDecisionRevoked(previousApproval.occurrenceId, now - 1)?.status, "revoked");
  const failure = { action: "repair_checks" as const, reason: "failed_checks" as const, owner: "orchestrator" as const,
    signal: "failure", resource: { kind: "pull_request" as const, sessionId: "root", repository: ref.repository,
      pullRequest: ref.number, occurrenceId: observation.headSha } };
  for (let n = 0; n < 4; n++) {
    db.campaignRecovery.synchronize("root", revision, true, [{ ...failure, signal: `failure-${n}` }], now + n);
    db.campaignRecovery.dispatchDue("root", revision, now + n, () => {});
  }
  db.campaignRecovery.synchronize("root", revision, false, [], now + 4);
  db.campaignRecovery.synchronize("root", revision, true, [failure], now + 5);
  assert.ok(db.campaignWorkLedger.updateItem("root", "root", { workItemId: itemId,
    handoff: { responsibleActor: "human", reason: "Recovery exhausted", nextAction: "Restore the original requester when exact recovery is available." } }, now + 6).ok);
  db.campaignRecovery.synchronize("root", revision, true, [], now + 7);
  const record = db.campaignRecovery.pullRequestRecords("root", ref.repository, ref.number)[0]!;
  assert.deepEqual({ state: record.state, reason: record.reason, attempts: record.attempts, maxAttempts: record.maxAttempts,
    dispatchFenced: record.dispatchFenced },
  { state: "resolved", reason: "attempts_exhausted", attempts: 4, maxAttempts: 4, dispatchFenced: true });
  assert.equal(db.campaignRecovery.activeRecords("root").some(active => active.id === record.id), false);
  assert.equal(recoveryExtensionContext(db, "root", record, now), null);
  const owner = db.operatingHumanPrincipal(h.identity.userId, h.identity.organizationId)!;
  const actor = { kind: "human" as const, id: owner.userId };
  const read = async (id: string, refs: readonly typeof ref[]) => {
    const results = refs.map(target => ({ ref: target, observation }));
    db.campaignForgeObservations.record(id, "r", results, Date.now());
    return results;
  };
  svc.campaignForgeReadNow = read;
  const request = (requestId = "recover", after?: number) => svc.requestCampaignPrRecovery("root",
    { requestId, repository: ref.repository, pullRequest: ref.number, headSha: observation.headSha, after },
    "requesting-thread", async () => owner, id => assert.equal(id, "child"));
  const resolve = (occurrenceId: string, outcome: "approve" | "deny") =>
    svc.resolveWorkflowDecision("root", "root", occurrenceId, { outcome }, "human", actor, () => true);
  let passes = 0;
  const tick = async () => {
    svc.retryDuePrompts(Date.now() + 31_000 * ++passes);
    await new Promise<void>(done => setImmediate(done));
  };
  return { ...h, owner, observation, worktree, record, read, request, resolve, tick };
}

test("typed recovery restores the archived requester and dispatches one bounded original-worktree prompt", async () => {
  const h = handedOffRecoveryFixture();
  const { db, svc, sent, record, worktree } = h;
  try {
    const reviews = db.raw().prepare("SELECT * FROM review_sessions").all();
    const handoff = db.campaignWorkLedger.pullRequestWorkItems("root").get(`${h.ref.repository}#42`)!.handoff;
    svc.selectCampaignRecoveryWorktree = async (id, path) => {
      assert.equal(id, "child");
      assert.equal(path, worktree.path);
      db.setWorktreePath(id, path);
      return true;
    };
    const requested = await h.request();
    assert.ok(requested.ok, requested.error ?? "recovery request refused");
    const decision = requested.data!;
    assert.equal(decision.authority, "human");
    assert.equal(db.getSession("root")!.pendingApproval?.occurrenceId, decision.occurrenceId);
    assert.equal(db.getSession("root")!.status, "idle", "the Inbox card is asynchronous");
    assert.ok((await h.request()).ok);
    assert.equal(svc.resolveWorkflowDecision("root", "root", decision.occurrenceId, { outcome: "approve" }, "orchestrator",
      { kind: "agent", id: "root" }, () => true).status, 403);
    svc.campaignForgeReadNow = async () => null;
    assert.equal((await h.request()).data?.occurrenceId, decision.occurrenceId, "lost responses can be reconciled during a forge gap");
    assert.ok(svc.approve("root", decision.occurrenceId, "approve", { kind: "human", id: h.owner.userId }).ok);
    await h.tick();
    assert.equal(db.getSession("child")!.archived, true, "a missing read cannot spend or restore from cached proof");
    assert.equal(db.campaignRecovery.record("root", record.id)!.attempts, 4);
    svc.campaignForgeReadNow = h.read;
    // The root's acknowledgment does not authorize the requester to resume (#3235).
    db.setUsageDailyBudget(h.identity.organizationId, 10, Date.now());
    db.appendEvent("unaffected", { kind: "token_usage", model: "codex-no-rate", inputTokens: 1 },
      Date.now(), { accrueUsage: true });
    db.acknowledgeSessionCostUnpriced("root", Date.now());
    await h.tick();
    assert.equal(db.getSession("child")!.worktreePath, null);
    assert.equal(db.getSession("child")!.archived, true);
    db.acknowledgeSessionCostUnpriced("child", Date.now());
    await h.tick();
    assert.equal(db.getSession("child")!.worktreePath, worktree.path, JSON.stringify({
      decision: db.workflowDecisionByOccurrence(decision.occurrenceId)?.status,
      admission: db.campaignRequesterRecoveryAdmission("root"),
      budget: db.campaignBudgets.admissionError("child"),
      record: db.campaignRecovery.record("root", record.id),
      worker: db.getSession("child")?.status,
    }));
    assert.equal(db.getSession("child")!.archived, true);
    await h.tick();
    assert.equal(db.getSession("child")!.archived, false);
    assert.equal(db.getSession("child")!.status, "starting");
    assert.equal(sent.filter(message => (message as { type: string }).type === "start_session").length, 1);
    db.updateSessionStatus("child", "idle", Date.now());
    await h.tick();
    await h.tick();
    const commandId = RECOVERY_PROMPT_PREFIX + decision.occurrenceId;
    const command = db.getSessionPromptCommand(commandId);
    assert.equal(command?.sessionId, "child");
    assert.equal(db.getSession("child")!.effort, "high", "ordinary default effort resolution leaves this recovery current");
    assert.match(command!.payloadJson, /owner approved one recovery instruction/u);
    assert.equal(db.workflowDecisionByOccurrence(decision.occurrenceId)?.status, "consumed");
    assert.equal(db.campaignRecovery.record("root", record.id)!.attempts, 5);
    assert.equal(db.campaignRecovery.record("root", record.id)!.dispatchFenced, true);
    assert.deepEqual(db.raw().prepare("SELECT * FROM review_sessions").all(), reviews);
    assert.deepEqual(db.getSession("child")!.worktrees, [worktree]);
    assert.deepEqual(db.campaignWorkLedger.pullRequestWorkItems("root").get(`${h.ref.repository}#42`)!.handoff, handoff);
    assert.equal(h.resolve(decision.occurrenceId, "approve").data?.status, "consumed");
    assert.equal(db.campaignRecovery.extensions("root").length, 1);
    assert.equal(db.workflowDecisionByOccurrence("workflow_previous_rerun")?.status, "revoked");
    assert.ok(sent.some(message => (message as { commandId?: string }).commandId === commandId));
    const deliveries = () => sent.filter(message => (message as { commandId?: string }).commandId === commandId).length;
    const beforeGap = deliveries();
    db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, failure: "forge_unreachable" }], Date.now());
    await h.tick();
    assert.equal(deliveries(), beforeGap, "a durable resend is held during a forge read gap");
    db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: h.observation }], Date.now());
    await h.tick();
    assert.ok(deliveries() > beforeGap, "the same durable identity is retried once the forge answers");
    assert.equal(db.campaignRecovery.record("root", record.id)!.attempts, 5);
  } finally { db.close(); }
});

test("typed recovery retains explicit denial and revokes stale worktree or head directions", async () => {
  for (const change of ["denied", "worktree", "head"] as const) {
    const h = handedOffRecoveryFixture();
    try {
      const requested = await h.request();
      assert.ok(requested.ok, requested.error ?? "recovery request refused");
      const { occurrenceId } = requested.data!;
      if (change === "denied") {
        assert.ok(h.resolve(occurrenceId, "deny").ok);
        assert.match((await h.request("new-id")).error!, /declined/u);
      } else {
        if (change === "worktree") h.db.raw().prepare("UPDATE sessions SET worktrees='[]' WHERE id='child'").run();
        else h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
          observation: { ...h.observation, headSha: "b".repeat(40) } }], Date.now());
        assert.equal(h.resolve(occurrenceId, "approve").ok, false);
        assert.equal(h.db.workflowDecisionByOccurrence(occurrenceId)?.status, "revoked");
      }
      assert.equal(h.db.getSession("child")!.archived, true);
      assert.equal(h.db.campaignRecovery.record("root", h.record.id)!.attempts, 4);
    } finally { h.db.close(); }
  }
});

test("typed recovery retires an interrupted restoration without replaying the launch", async () => {
  const h = handedOffRecoveryFixture();
  try {
    h.db.setWorktreePath("child", h.worktree.path);
    const requested = await h.request();
    assert.ok(requested.ok, requested.error ?? "recovery request refused");
    const { occurrenceId } = requested.data!;
    assert.ok(h.resolve(occurrenceId, "approve").ok);
    await h.tick();
    assert.equal(h.db.getSession("child")!.status, "starting");
    h.db.updateSessionStatus("child", "failed", Date.now());
    await h.tick();
    assert.equal(h.db.workflowDecisionByOccurrence(occurrenceId)?.status, "revoked");
    assert.equal(h.sent.filter(message => (message as { type: string }).type === "start_session").length, 1);
    assert.equal(h.db.campaignRecovery.record("root", h.record.id)!.attempts, 4);
    const replacement = await h.request("after-failure");
    assert.ok(replacement.ok, replacement.error ?? "a new exact decision should be possible");
    assert.notEqual(replacement.data!.occurrenceId, occurrenceId);
    assert.equal(replacement.data!.status, "pending");
  } finally { h.db.close(); }
});

test("typed recovery retires a turn that cannot preserve the original permission mode", async () => {
  const h = handedOffRecoveryFixture();
  try {
    const base = h.metadata.agents[0]!;
    h.metadata.agents.push({ ...base, id: "claude", driver: "claude-code", command: "claude",
      capabilities: { ...base.capabilities!, models: [], effortLevels: [], permissionModes: ["default"] } });
    h.db.registerRunner(h.metadata, Date.now(), PROTOCOL_VERSION);
    h.db.raw().prepare("UPDATE sessions SET driver='claude-code',agent_id='claude',permission_mode='bypassPermissions' WHERE id='child'").run();
    h.db.setSessionArchived("child", false, Date.now());
    h.db.setWorktreePath("child", h.worktree.path);
    h.db.updateSessionStatus("child", "idle", Date.now());
    const requested = await h.request();
    assert.ok(requested.ok, requested.error ?? "recovery request refused");
    const { occurrenceId } = requested.data!;
    assert.ok(h.resolve(occurrenceId, "approve").ok);
    await h.tick();
    assert.equal(h.db.workflowDecisionByOccurrence(occurrenceId)?.status, "revoked");
    assert.equal(h.db.getSession("child")?.permissionMode, "bypassPermissions");
    assert.equal(h.db.getSessionPromptCommand(RECOVERY_PROMPT_PREFIX + occurrenceId), null);
    assert.equal(h.db.campaignRecovery.record("root", h.record.id)!.attempts, 4);
  } finally { h.db.close(); }
});

test("typed recovery requires an actual merge of an explicitly ordered predecessor", async () => {
  const h = handedOffRecoveryFixture();
  const before = { ...h.ref, number: 41 };
  try {
    assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: h.itemId,
      stage: { stage: "awaiting_checks", pullRequests: [before, h.ref] } }, Date.now()).ok);
    assert.match((await h.request("ordered", 41)).error!, /PR #41 must merge/u);
    assert.equal(h.db.getSession("root")!.pendingApproval, null);
    h.svc.campaignForgeReadNow = async (campaignId, refs) => {
      const results = refs.map(ref => ({ ref, observation: ref.number === 41
        ? { ...h.observation, state: "merged" as const, mergeCommitSha: "c".repeat(40) } : h.observation }));
      h.db.campaignForgeObservations.record(campaignId, "r", results, Date.now());
      return results;
    };
    const admitted = await h.request("ordered", 41);
    assert.ok(admitted.ok, admitted.error ?? "predecessor was not recognized");
    const snapshot = admitted.data!.resourceSnapshot;
    assert.equal(snapshot.category === "campaign_recovery" && snapshot.after, 41);
  } finally { h.db.close(); }
});

for (const kind of ["checks", "forge_review", "steering", "native_objection", "native_invalid"] as const) {
  test(`recovery-only ${kind} wake delivers an actionable parent prompt`, () => {
    const h = kind.startsWith("native") ? nativeRecoveryFixture() : fixture();
    const now = Date.now();
    try {
      if (kind.startsWith("native")) {
        const command = (h as ReturnType<typeof nativeRecoveryFixture>).reserve(kind);
        h.svc.onCampaignReviewJobUpdate("r", { type: "campaign_review_job_update", jobId: command.jobId,
          nonce: command.nonce, state: "completed", costUsd: 1, toolCalls: 2,
          attemptValid: kind === "native_objection", attemptConsumed: true,
          ...(kind === "native_objection" ? { vote: "DOWNVOTE" as const } : {}), receiptSha256: "c".repeat(64) });
      } else if (kind === "steering") {
        h.db.createSteeringAttempt({ requestId: "lost-steering", sessionId: "child", submissionId: "original-submission",
          turnId: "original-turn", source: "direct", requestSha256: "a".repeat(64), text: "private prompt", now });
        h.db.markSteeringAttemptUncertain("lost-steering", now);
      } else {
        const plan = h.db.campaignWorkLedger.recordPlan("root", "root", { items: [{ key: "original:2938" }], planComplete: true }, now);
        assert.ok(plan.ok);
        assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: plan.data.items[0]!.workItemId,
          stage: { stage: "awaiting_checks", pullRequests: [{ repository: "picoduck/wollipog", number: 42 }] } }, now).ok);
        const rollup = { state: kind === "checks" ? "failing" as const : "passing" as const,
          failing: kind === "checks" ? 1 : 0, passing: kind === "checks" ? 0 : 1, pending: 0 };
        h.db.campaignForgeObservations.record("root", "r", [{ ref: { repository: "picoduck/wollipog", number: 42 },
          observation: { state: "open", draft: false, headSha: "a".repeat(40), baseRef: "main",
            reviewDecision: kind === "forge_review" ? "changes_requested" : "approved", checks: rollup, requiredChecks: rollup,
            mergeQueue: null, mergeCommitSha: null } }], now);
      }
      h.db.updateSessionStatus("root", "idle", now);
      h.recovery.maintain(now);
      h.recovery.maintain(now + 1_000); // Invalid review attempts retain their bounded backoff.
      const record = h.db.campaignRecovery.projection("root").records[0]!;
      assert.equal(record.state, "dispatched", kind);
      h.svc.retryDuePrompts(now + 32_000);
      const continuation = h.db.latestCampaignContinuation("root");
      assert.ok(continuation, kind);
      const command = JSON.parse(h.db.getSessionPromptCommand(continuation.commandId)!.payloadJson);
      assert.match(command.text, /Action needed: yes/u, kind);
      assert.ok(command.text.includes(record.id), "prompt names the exact server-derived recovery record");
      assert.equal(command.text.includes("private prompt"), false);
      assert.equal(h.db.campaignRecovery.projection("root").records[0]!.attempts, 1);
      h.svc.retryDuePrompts(now + 33_000);
      assert.equal(h.db.latestCampaignContinuation("root")!.continuationId, continuation.continuationId,
        "repeated recovery creates no duplicate parent turn");
    } finally { h.db.close(); }
  });
}

test("a repaired recovery-only wake is informational when its coalesced prompt is staged", () => {
  const h = fixture();
  const now = Date.now();
  try {
    const plan = h.db.campaignWorkLedger.recordPlan("root", "root", { items: [{ key: "original:2938" }], planComplete: true }, now);
    assert.ok(plan.ok);
    assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: plan.data.items[0]!.workItemId,
      stage: { stage: "awaiting_checks", pullRequests: [{ repository: "picoduck/wollipog", number: 42 }] } }, now).ok);
    const ref = { repository: "picoduck/wollipog", number: 42 };
    const checks = { state: "failing" as const, failing: 1, passing: 0, pending: 0 };
    const observation = { state: "open" as const, draft: false, headSha: "a".repeat(40), baseRef: "main",
      reviewDecision: "approved" as const, checks, requiredChecks: checks, mergeQueue: null, mergeCommitSha: null };
    h.db.campaignForgeObservations.record("root", "r", [{ ref, observation }], now);
    h.db.updateSessionStatus("root", "idle", now);
    h.recovery.maintain(now);
    const record = h.db.campaignRecovery.projection("root").records[0]!;
    assert.equal(record.state, "dispatched");
    const passing = { state: "passing" as const, failing: 0, passing: 1, pending: 0 };
    h.db.campaignForgeObservations.record("root", "r", [{ ref,
      observation: { ...observation, checks: passing, requiredChecks: passing } }], now + 1);
    h.svc.retryDuePrompts(now + 31_000);
    const continuation = h.db.latestCampaignContinuation("root")!;
    assert.ok(continuation);
    const command = JSON.parse(h.db.getSessionPromptCommand(continuation.commandId)!.payloadJson);
    assert.match(command.text, /Action needed: no/u, "settled work does not undo compact no-op turns");
    assert.equal(command.text.includes("Read get_campaign.recovery"), false, "settled-only turns do not require another sweep");
    assert.ok(command.text.includes(`"recoveryId":"${record.id}"`));
    assert.match(command.text, /"pending":false/u);
    assert.equal(h.db.campaignRecovery.projection("root").records.length, 0);
  } finally { h.db.close(); }
});

test("verified children with an unfinished original scoped PR admit exactly one real runner repair turn", () => {
  const h = fixture();
  const now = Date.now();
  try {
    const plan = h.db.campaignWorkLedger.recordPlan("root", "root", { items: [{ key: "original:2938",
      issue: { repository: "picoduck/wollipog", number: 2938 } }], planComplete: true }, now);
    assert.ok(plan.ok);
    assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: plan.data.items[0]!.workItemId,
      stage: { stage: "awaiting_checks", pullRequests: [{ repository: "picoduck/wollipog", number: 42 }] } }, now).ok);
    const checks = { state: "failing" as const, failing: 1, passing: 0, pending: 0 };
    h.db.campaignForgeObservations.record("root", "r", [{ ref: { repository: "picoduck/wollipog", number: 42 },
      observation: { state: "open", draft: false, headSha: "a".repeat(40), baseRef: "main", reviewDecision: "approved",
        checks, requiredChecks: checks, mergeQueue: null, mergeCommitSha: null } }], now);
    for (const child of ["child", "unaffected"]) {
      h.db.updateSessionStatus(child, "idle", now);
      const report = h.db.appendEvent(child, { kind: "agent_message", text: "Component fixture completed.", final: true }, now);
      h.db.verifyCampaignChildReport("root", child, report.seq, now);
      h.db.setSessionArchived(child, true, now);
    }
    h.db.updateSessionStatus("root", "idle", now);
    assert.equal(h.db.campaignProjection("root")!.status, "stuck", "child reports alone cannot finish an original open PR");
    h.recovery.maintain(now);
    h.svc.retryDuePrompts(now + 31_000);
    const continuation = h.db.latestCampaignContinuation("root")!;
    assert.ok(continuation);
    const projection = h.db.campaignProjection("root")!;
    assert.equal(projection.status, "active");
    assert.equal(projection.children.verified, 2);
    const message = h.sent.find(m => (m as {type:string}).type === "durable_session_command");
    assert.ok(isDurableSessionCommandMessage(message));
    assert.equal(message.command.type, "prompt_session");
    if (message.command.type !== "prompt_session") assert.fail("repair must use the original parent continuation lane");
    assert.match(message.command.text, /Action needed: yes/u);
    assert.match(message.command.text, /"action":"repair_checks"/u);
    const directory = mkdtempSync(join(tmpdir(), "verified-repair-journal-"));
    try {
      const journal = new DurableCommandStore(directory, { ownerId: "fixture-runner", now: () => now + 31_000 });
      assert.equal(journal.claim(message).kind, "new");
      assert.equal(journal.claim({ ...message, requestId: "reconnect" }).kind, "duplicate");
    } finally { rmSync(directory, { recursive: true, force: true }); }
    h.svc.retryDuePrompts(now + 32_000);
    assert.equal(h.db.latestCampaignContinuation("root")!.continuationId, continuation.continuationId);
    assert.equal(h.db.campaignRecovery.projection("root").records[0]!.attempts, 1);
    assert.ok(h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_result", requestId: message.requestId,
      commandId: message.commandId, sessionId: "root", state: "accepted", revision: 1, duplicate: false }));
    assert.ok(h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_update",
      commandId: message.commandId, sessionId: "root", state: "completed", revision: 2 }));
    h.db.campaignForgeObservations.record("root", "r", [{ ref: { repository: "picoduck/wollipog", number: 42 },
      observation: { state: "merged", draft: false, headSha: "a".repeat(40), baseRef: "main", reviewDecision: "approved",
        checks: { state: "passing", failing: 0, passing: 1, pending: 0 },
        requiredChecks: { state: "passing", failing: 0, passing: 1, pending: 0 },
        mergeQueue: null, mergeCommitSha: "b".repeat(40) } }], now + 33_000);
    h.recovery.maintain(now + 33_000);
    assert.equal(h.db.campaignProjection("root")!.status, "verified_complete", "actual merged fact and existing verified cleanup finish the obligation");
    assert.equal(h.db.campaignRecovery.projection("root").records.length, 0);
  } finally { h.db.close(); }
});

// Real service verification and ledger records; synthetic forge facts only, never native delivery proof.
function mergedWorkVerificationFixture(outcome: "incomplete" | "delivered", completion: "retain" | "stop_and_archive" = "retain") {
  const h = fixture(undefined, completion), now = Date.now();
  const plan = h.svc.recordCampaignPlan("root", { planComplete: true,
    items: [{ key: "original:2938", issue: { repository: "picoduck/wollipog", number: 2938 } }] });
  assert.ok(plan.ok, plan.error ?? "plan refused");
  const workItemId = plan.data!.items[0]!.workItemId;
  assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId, childSessionId: "child" }).ok);
  const ref = { repository: "picoduck/wollipog", number: 3068 };
  assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId, stage: { stage: "merged", pullRequests: [ref] } }).ok);
  const checks = { state: "passing" as const, failing: 0, passing: 1, pending: 0 };
  const observation: CampaignForgePullRequestObservation = { state: "merged", draft: false,
    headSha: "a".repeat(40), baseRef: "main", reviewDecision: "approved", checks, requiredChecks: checks,
    mergeQueue: null, mergeCommitSha: "b".repeat(40) };
  h.db.campaignForgeObservations.record("root", "r", [{ ref, observation }], now);
  for (const id of ["child", "unaffected"]) {
    // Already-terminal fixture children let the real archive service settle without any live stop.
    h.db.updateSessionStatus(id, completion === "retain" ? "idle" : "completed", now);
    const report = h.db.appendEvent(id, { kind: "agent_message", final: true,
      text: "Source merged; the explicit work-item attestation determines delivery." }, now);
    const verified = h.svc.verifyCampaignChild("root", { childSessionId: id, reportEventSeq: report.seq,
      followUpsAccounted: true, ...(id === "child" ? { workItem: { id: workItemId, outcome } } : {}) });
    assert.ok(verified.ok, verified.error ?? "verification refused");
  }
  h.db.updateSessionStatus("root", "idle", now);
  return { ...h, now, workItemId, ref, observation };
}

for (const completion of ["retain", "stop_and_archive"] as const) {
  test(`explicit incomplete original work stays held after source merge with ${completion}`, () => {
    const h = mergedWorkVerificationFixture("incomplete", completion);
    try {
      assert.equal(h.db.campaignProjection("root")!.children.verified, 2);
      if (completion === "stop_and_archive") {
        for (const id of ["child", "unaffected"]) {
          assert.equal(h.db.getSession(id)!.archived, true);
          assert.equal(h.db.campaignWorktreeCleanup(id).length, 0);
        }
      }
      assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "recovery_held");
      assert.equal(h.db.campaignProjection("root")!.status, "stuck");
      assert.equal(h.db.campaignContinuationAdmission("root").state, "lifecycle_held");
      assert.equal(h.db.campaignRecovery.activeRecords("root").length, 0, "incomplete is not authority to invent a repair");
    } finally { h.db.close(); }
  });

  test(`explicit delivered original work completes after source merge with ${completion}`, () => {
    const h = mergedWorkVerificationFixture("delivered", completion);
    try {
      assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "complete");
      assert.equal(h.db.campaignProjection("root")!.status, "verified_complete");
    } finally { h.db.close(); }
  });
}

/** Record the root's consumed closure of #2938 as the runner reported it. */
function recordEpicClosure(h: ReturnType<typeof mergedWorkVerificationFixture>, occurrence: string,
  change: { authority?: "human" | "orchestrator"; outcome?: "closed" | "uncertain" | "already_closed"; members?: boolean; admitted?: boolean } = {}) {
  const snapshot = { category: "issue_closure", repository: "picoduck/wollipog", issue: 2938, title: "Epic",
    url: "https://github.com/picoduck/wollipog/issues/2938", forgeDigest: "a".repeat(64), reason: "completed", explanation: "Members closed.",
    evidence: ["Every member closed as completed."], openPullRequests: [], activeChildren: [],
    ...(change.members === false ? {} : { epicMembers: { readable: true, members: [{ number: 2938_1, state: "completed" }] } }),
    ...(change.admitted === false ? {} : { issueAdmission: { boundaryRevision: 1, evidenceDigest: "e".repeat(64) } }) };
  h.db.raw().prepare(`INSERT INTO workflow_decisions (request_id, occurrence_id, session_id, controlling_session_id, category, resource_key,
    resource_snapshot, resource_digest, policy_revision, authority, status, created_at, issue_closure_result)
    VALUES (?, ?, 'root', 'root', 'issue_closure', 'issue_closure:picoduck/wollipog#2938', ?, ?, 1, ?, 'consumed', ?, ?)`)
    .run(occurrence, occurrence, JSON.stringify(snapshot), "f".repeat(64), change.authority ?? "orchestrator", h.now,
      JSON.stringify({ outcome: "uncertain", completedAt: h.now }));
  h.db.recordGithubIssueClosureResult(occurrence, { outcome: change.outcome ?? "closed", completedAt: h.now });
}

test("uncertain closures recover on upgrade, deduplicate reads, and release campaign status (#4398)", async () => {
  const h = mergedWorkVerificationFixture("delivered");
  try {
    recordEpicClosure(h, "uncertain-upgrade", { outcome: "uncertain", authority: "human" });
    h.recovery.maintain(h.now);
    assert.equal(h.db.campaignProjection("root")!.status, "waiting_human");
    let reads = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    h.hub.requestFromRunner = async (_runner, requestId, message) => {
      assert.equal(message.type, "github_issue_closure");
      assert.equal((message as {operation:string}).operation, "reconcile");
      reads++;
      await barrier;
      return { type: "github_issue_closure_result", requestId, sessionId: "root", ok: true, reconciled: true };
    };
    const read = h.svc.reconcileUncertainIssueClosures("root");
    await h.svc.reconcileUncertainIssueClosures("root");
    assert.equal(reads, 1);
    release(); await read;
    await h.svc.reconcileUncertainIssueClosures("root");
    const settled = h.db.workflowDecisionByOccurrence("uncertain-upgrade")!;
    assert.equal(settled.issueClosureResult!.outcome, "closed");
    assert.equal(settled.issueClosureResult!.reconciliation!.verified, true);
    assert.equal(settled.authority, "human", "reconciliation changes no closure authority");
    assert.equal(reads, 1);
    assert.notEqual(h.db.campaignProjection("root")!.status, "waiting_human");
  } finally { h.db.close(); }
});

for (const outcome of ["closed_without_comment", "open", "unreadable", "lost_read_on_restart"] as const) {
  test(`uncertain closure ${outcome} creates one owner-only actionable request (#4398)`, async () => {
    const h = mergedWorkVerificationFixture("delivered");
    try {
      recordEpicClosure(h, "uncertain-owner", { outcome: "uncertain" });
      let reads = 0;
      h.hub.requestFromRunner = async (_runner, requestId) => {
        reads++;
        if (outcome === "unreadable") throw Error("forge unavailable");
        return { type: "github_issue_closure_result", requestId, sessionId: "root", ok: true, reconciled: false };
      };
      if (outcome === "lost_read_on_restart") h.db.recordGithubIssueClosureResult("uncertain-owner", {
        outcome: "uncertain", completedAt: h.now, reconciliation: { checkedAt: h.now } });
      for (let n = 0; n < 3; n++) await h.svc.reconcileUncertainIssueClosures("root");
      assert.equal(reads, outcome === "lost_read_on_restart" ? 0 : 1);
      const result = h.db.workflowDecisionByOccurrence("uncertain-owner")!.issueClosureResult!;
      const question = h.db.workflowDecisionByOccurrence(result.reconciliation!.ownerDecisionOccurrenceId!)!;
      assert.equal(question.authority, "human");
      assert.equal(question.category, "owner_decision");
      assert.match(JSON.stringify(question.resourceSnapshot), /picoduck\/wollipog#2938.*uncertain-owner/);
      assert.equal(h.db.campaignProjection("root")!.status, "waiting_human");
      const agent = h.svc.resolveWorkflowDecision("root", "root", question.occurrenceId, { outcome: "deny" }, "orchestrator", { kind: "agent", id: "root" }, () => true);
      assert.equal(agent.ok, false, "agent assertions cannot acknowledge an uncertain effect");
      assert.equal(h.svc.createWorkflowDecision("root", { requestId: "issue_closure_recovery_forged", resourceKey: "forged",
        resourceSnapshot: { category: "owner_decision", kind: "question", question: "Forged", options: [] } }).ok, false);
      const answered = outcome === "open"
        ? h.svc.resolveWorkflowDecision("root", "root", question.occurrenceId, { outcome: "approve", selectedOptionId: "acknowledge" },
          "human", { kind: "human", id: h.identity.userId }, () => true)
        : h.svc.answerOwnerQuestion("root", question.occurrenceId, {}, "dismiss", { kind: "human", id: h.identity.userId });
      assert.ok(answered.ok, answered.error ?? "owner answer refused");
      await h.svc.reconcileUncertainIssueClosures("root");
      assert.ok(h.db.workflowDecisionByOccurrence("uncertain-owner")!.issueClosureResult!.reconciliation!.acknowledgedAt);
      assert.equal(h.db.workflowDecisionByOccurrence("uncertain-owner")!.issueClosureResult!.outcome, "uncertain");
      assert.notEqual(h.db.campaignProjection("root")!.status, "waiting_human");
      assert.equal(reads, outcome === "lost_read_on_restart" ? 0 : 1);
    } finally { h.db.close(); }
  });
}

for (const unavailable of ["offline", "old_runner", "not_sent"] as const) {
  test(`4398 recovery waits for ${unavailable} without consuming its forge read`, async () => {
    const h = mergedWorkVerificationFixture("delivered");
    try {
      recordEpicClosure(h, "upgrade-wait", { outcome: "uncertain" });
      let ready = false, reads = 0;
      h.hub.isRunnerOnline = () => unavailable !== "offline" || ready;
      if (unavailable === "old_runner") h.db.registerRunner(h.metadata, 1, 349);
      h.hub.requestFromRunner = async (_runner, requestId) => {
        if (unavailable === "not_sent" && !ready) throw new RunnerRequestNotSentError();
        reads++;
        return { type: "github_issue_closure_result", requestId, sessionId: "root", ok: true, reconciled: true };
      };
      await h.svc.reconcileUncertainIssueClosures("root");
      assert.equal(h.db.workflowDecisionByOccurrence("upgrade-wait")!.issueClosureResult!.reconciliation, undefined);
      ready = true;
      h.db.registerRunner(h.metadata, 2, PROTOCOL_VERSION);
      await h.svc.reconcileUncertainIssueClosures("root");
      assert.equal(reads, 1);
      assert.equal(h.db.workflowDecisionByOccurrence("upgrade-wait")!.issueClosureResult!.outcome, "closed");
    } finally { h.db.close(); }
  });
}

test("4398 owner recovery survives more than twenty revoked cards and refuses agent withdrawal", async () => {
  const h = mergedWorkVerificationFixture("delivered");
  try {
    recordEpicClosure(h, "repeated-stop", { outcome: "uncertain" });
    let reads = 0;
    h.hub.requestFromRunner = async (_runner, requestId) => {
      reads++;
      return { type: "github_issue_closure_result", requestId, sessionId: "root", ok: true, reconciled: false };
    };
    for (let n = 0; n < 25; n++) {
      await h.svc.reconcileUncertainIssueClosures("root");
      const id = h.db.workflowDecisionByOccurrence("repeated-stop")!.issueClosureResult!.reconciliation!.ownerDecisionOccurrenceId!;
      assert.equal(h.db.workflowDecisionByOccurrence(id)!.status, "pending");
      assert.equal(h.svc.withdrawWorkflowDecision("root", id, { reason: "agent assertion" }).ok, false);
      // Simulate the server's stop/restart revocation, not an agent acknowledgement.
      h.db.markWorkflowDecisionRevoked(id, Date.now());
      h.db.setPendingApproval("root", null);
    }
    await h.svc.reconcileUncertainIssueClosures("root");
    const id = h.db.workflowDecisionByOccurrence("repeated-stop")!.issueClosureResult!.reconciliation!.ownerDecisionOccurrenceId!;
    assert.equal(h.db.workflowDecisionByOccurrence(id)!.status, "pending");
    assert.equal(reads, 1);
    assert.ok(h.svc.answerOwnerQuestion("root", id, {}, "dismiss", { kind: "human", id: h.identity.userId }).ok);
    assert.notEqual(h.db.campaignProjection("root")!.status, "waiting_human");
  } finally { h.db.close(); }
});

for (const unavailable of ["offline", "old_runner", "removed_repository", "not_sent"] as const) {
  test(`4398 lasting ${unavailable} leaves one answerable owner request`, async () => {
    const h = mergedWorkVerificationFixture("delivered");
    try {
      recordEpicClosure(h, "permanent-unavailability", { outcome: "uncertain" });
      if (unavailable === "removed_repository") {
        const stored = h.db.workflowDecisionByOccurrence("permanent-unavailability")!;
        h.db.raw().prepare("UPDATE workflow_decisions SET resource_snapshot=? WHERE occurrence_id=?")
          .run(JSON.stringify({ ...stored.resourceSnapshot, repository: "removed/repository", url: "https://github.com/removed/repository/issues/2938" }), stored.occurrenceId);
      } else {
        if (unavailable === "offline") h.hub.isRunnerOnline = () => false;
        else if (unavailable === "old_runner") h.db.registerRunner(h.metadata, 1, 349);
        h.db.recordGithubIssueClosureResult("permanent-unavailability", { outcome: "uncertain", completedAt: h.now,
          reconciliationWaitingSince: Date.now() - 6 * 60_000 });
      }
      let dispatches = 0;
      h.hub.requestFromRunner = async () => {
        dispatches++;
        if (unavailable === "not_sent") throw new RunnerRequestNotSentError();
        throw Error("Unavailable recovery must never dispatch");
      };
      await h.svc.reconcileUncertainIssueClosures("root");
      assert.equal(dispatches, unavailable === "not_sent" ? 1 : 0, "unavailable runners must not receive a recovery read");
      const questionId = h.db.workflowDecisionByOccurrence("permanent-unavailability")!.issueClosureResult!.reconciliation!.ownerDecisionOccurrenceId!;
      assert.equal(h.db.workflowDecisionByOccurrence(questionId)!.status, "pending");
      assert.ok(h.svc.answerOwnerQuestion("root", questionId, {}, "dismiss", { kind: "human", id: h.identity.userId }).ok);
      assert.ok(h.db.workflowDecisionByOccurrence("permanent-unavailability")!.issueClosureResult!.reconciliation!.acknowledgedAt);
    } finally { h.db.close(); }
  });
}

test("an item in another campaign repository is finished only by a fresh merge in its own repository (#4119)", () => {
  const h = mergedWorkVerificationFixture("delivered");
  try {
    const completion = () => h.db.campaignRecoveryCompletion("root", h.now).state;
    assert.equal(completion(), "complete");
    // team/api joins the boundary and the scope, with a committed item of its own.
    const policy = h.db.getSession("root")!.orchestratorPolicy!;
    if (policy.control?.mode !== "full_control") throw new Error("fixture control expected");
    policy.control.boundary.repositories = [{ repository: "picoduck/wollipog", locationIds: [] }, { repository: "team/api", locationIds: [] }];
    policy.issueScope!.issues = [...(policy.issueScope!.issues ?? policy.issueScope!.issueNumbers.map((number) => ({ repository: "picoduck/wollipog", number }))), { repository: "team/api", number: 50 }];
    h.db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id='root'").run(JSON.stringify(policy));
    const planned = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: "api:50", issue: { repository: "team/api", number: 50 } },
      { key: "api:60", issue: { repository: "team/api", number: 60 } }] });
    assert.ok(planned.ok, planned.error ?? "plan refused");
    const inScope = planned.data!.items.find((item) => item.key === "api:50")!.workItemId;
    assert.equal(completion(), "recovery_held", "it has named no pull request yet");

    // A merged pull request of the launch repository is not this item's delivery.
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: inScope, stage: { stage: "merged", pullRequests: [h.ref] } }).ok);
    assert.equal(completion(), "recovery_held", "another repository's merge proves nothing here");

    // Its own pull request needs a fact: none yet, then open, then merged but stale, then fresh and merged.
    const ref = { repository: "team/api", number: 7 };
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: inScope, stage: { stage: "merged", pullRequests: [ref] } }).ok);
    assert.equal(completion(), "recovery_held", "no fact about it has been read");
    h.db.campaignForgeObservations.record("root", "r2", [{ ref, observation: { ...h.observation, state: "open", mergeCommitSha: null } }], h.now);
    assert.equal(completion(), "recovery_held", "it is still open");
    h.db.campaignForgeObservations.record("root", "r2", [{ ref, observation: h.observation }], h.now - 60 * 60 * 1000);
    assert.equal(completion(), "recovery_held", "an old read isn't fresh proof");
    h.db.campaignForgeObservations.record("root", "r2", [{ ref, observation: h.observation }], h.now);
    // team/api#60 is outside the scope, so it never held the campaign up.
    assert.equal(completion(), "complete");
  } finally { h.db.close(); }
});

test("an epic placeholder item is finished by its closure proven from members, and nothing else is (#4060)", () => {
  const h = mergedWorkVerificationFixture("delivered");
  try {
    const placeholder = h.svc.recordCampaignPlan("root", { planComplete: true,
      items: [{ key: "epic:2938", issue: { repository: "picoduck/wollipog", number: 2938 } }] });
    assert.ok(placeholder.ok, placeholder.error ?? "plan refused");
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "recovery_held", "a never-dispatched item is unfinished by default");
    assert.equal(h.db.campaignProjection("root")!.status, "stuck");
    // Only an Orchestrator-owned, member-proven completed closure the runner confirmed closed counts.
    for (const [occurrence, change] of [["human", { authority: "human" }], ["uncertain", { outcome: "uncertain" }],
      ["already", { outcome: "already_closed" }], ["items", { members: false }], ["unadmitted", { admitted: false }]] as const) {
      recordEpicClosure(h, `closure-${occurrence}`, change);
      assert.equal(h.db.memberProvenEpicClosures("root").has("picoduck/wollipog#2938"),
        h.db.memberProvenEpicClosure("root", "picoduck/wollipog", 2938), "batch and scalar proof predicates agree");
      assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "recovery_held", occurrence);
    }
    recordEpicClosure(h, "closure-proven");
    assert.equal(h.db.memberProvenEpicClosures("root").has("picoduck/wollipog#2938"), true);
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "complete");
    assert.equal(h.db.campaignProjection("root")!.status, "verified_complete", "no scope_removed marking is needed");
  } finally { h.db.close(); }
});

test("an epic closure proven from members does not finish the epic's own dispatched work (#4060)", () => {
  const h = mergedWorkVerificationFixture("incomplete");
  try {
    recordEpicClosure(h, "closure-proven");
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "recovery_held", "an item with an attempt keeps its own proof");
    assert.equal(h.db.campaignProjection("root")!.status, "stuck");
  } finally { h.db.close(); }
});

test("#4403 Campaign Status finishes ended epic tracking and retains the same delivery and history gaps", () => {
  for (const mode of ["tracking", "open", "delivery", "legacy", "legacy_undispatched"] as const) {
    const h = mergedWorkVerificationFixture("delivered");
    try {
      const plan = h.svc.recordCampaignPlan("root", { planComplete: true,
        items: [{ key: "epic-tracking", issue: { repository: "picoduck/wollipog", number: 2938 } }] });
      assert.ok(plan.ok, plan.error ?? mode);
      const itemId = plan.data!.items.find((item) => item.key === "epic-tracking")!.workItemId;
      if (mode !== "legacy_undispatched") assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: itemId, childSessionId: "unaffected" }).ok);
      if (mode === "delivery") {
        assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: itemId, stage: { stage: "implementing" } }).ok);
        assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: itemId, stage: null }).ok);
      }
      if (mode !== "open" && mode !== "legacy_undispatched") assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: itemId,
        endAttempt: { reason: "failed", note: "Tracking completed without delivery work" } }).ok);
      if (mode === "legacy" || mode === "legacy_undispatched") h.db.raw().prepare("INSERT INTO campaign_work_pr_history_legacy VALUES (?)").run(itemId);
      const report = h.db.appendEvent("unaffected", { kind: "agent_message", final: true, text: "Tracking report." }, Date.now());
      assert.ok(h.svc.verifyCampaignChild("root", { childSessionId: "unaffected", reportEventSeq: report.seq, followUpsAccounted: true }).ok);
      const before = h.db.campaignProjection("root")!.work!;
      assert.equal(before.counts.delivered, 1, "prime the cached projection before the closure receipt");
      recordEpicClosure(h, "tracking-closure");
      assert.equal(h.db.campaignRecoveryCompletion("root", Date.now()).state, mode === "tracking" ? "complete" : "recovery_held", mode);
      assert.equal(h.db.campaignProjection("root")!.status, mode === "tracking" ? "verified_complete" : "stuck", mode);
      if (mode === "legacy" || mode === "legacy_undispatched") {
        assert.equal(h.db.campaignProjection("root")!.stuck?.items.find((item) => item.kind === "work_item" && item.workItemId === itemId)?.reason,
          issueClosureDeliveryGap("epic_tracking_history_unavailable", { workItemId: itemId }).summary,
          "Campaign Status names the same history gap as the closure proof");
      }
      const after = h.db.campaignProjection("root")!.work!;
      assert.ok(after.revision > before.revision, "the closure receipt invalidates the summary and work-list cursor");
      assert.equal(after.counts.delivered, mode === "tracking" ? 2 : 1, mode);
      const detail = h.db.campaignWorkLedger.detail("root", itemId, Date.now())!;
      assert.equal(detail.primaryState === "delivered", mode === "tracking", mode);
      assert.deepEqual(detail.deliveries, [], "tracking completion invents no delivery record");
    } finally { h.db.close(); }
  }
});

test("incomplete original work survives replacement and a new head until current-attempt delivery", () => {
  const h = mergedWorkVerificationFixture("incomplete");
  try {
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.workItemId, childSessionId: "unaffected" }).ok);
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
      observation: { ...h.observation, headSha: "c".repeat(40), mergeCommitSha: "d".repeat(40) } }], h.now);
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "recovery_held");
    const oldReport = h.db.durableFinalReportSeq("child")!;
    const staleDelivery = h.svc.verifyCampaignChild("root", { childSessionId: "child", reportEventSeq: oldReport,
      followUpsAccounted: true, workItem: { id: h.workItemId, outcome: "delivered" } });
    assert.equal(staleDelivery.ok, false, "the superseded worker cannot resolve incomplete work");
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "recovery_held");
    const report = h.db.appendEvent("unaffected", { kind: "agent_message", final: true, text: "Current attempt delivered." }, h.now);
    const delivered = h.svc.verifyCampaignChild("root", { childSessionId: "unaffected", reportEventSeq: report.seq,
      followUpsAccounted: true, workItem: { id: h.workItemId, outcome: "delivered" } });
    assert.ok(delivered.ok, delivered.error ?? "delivery refused");
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "complete");
    assert.equal(h.db.campaignProjection("root")!.status, "verified_complete");
  } finally { h.db.close(); }
});

test("verification insertion chronology preserves incomplete work with equal timestamps and reversed UUID order", () => {
  const h = mergedWorkVerificationFixture("delivered");
  try {
    assert.ok(h.svc.assignCampaignWorkItem("root", { workItemId: h.workItemId, childSessionId: "unaffected" }).ok);
    const report = h.db.appendEvent("unaffected", { kind: "agent_message", final: true, text: "New attempt remains incomplete." }, h.now);
    const verified = h.svc.verifyCampaignChild("root", { childSessionId: "unaffected", reportEventSeq: report.seq,
      followUpsAccounted: true, workItem: { id: h.workItemId, outcome: "incomplete" } });
    assert.ok(verified.ok, verified.error ?? "verification refused");
    // Only test-row identifiers/timestamps change; exact service-validated campaign/attempt/report bindings remain.
    h.db.raw().prepare("UPDATE campaign_work_verifications SET verified_at=?, id=CASE outcome WHEN 'delivered' THEN ? ELSE ? END WHERE work_item_id=?")
      .run(h.now, "cver_zzzz_older_delivered", "cver_aaaa_newer_incomplete", h.workItemId);
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "recovery_held");
    assert.equal(h.db.campaignProjection("root")!.status, "stuck");
  } finally { h.db.close(); }
});

test("explicit incomplete work still admits an independently eligible failed-check repair", () => {
  const h = mergedWorkVerificationFixture("incomplete");
  try {
    const checks = { state: "failing" as const, failing: 1, passing: 0, pending: 0 };
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
      observation: { ...h.observation, state: "open", mergeCommitSha: null, checks, requiredChecks: checks } }], h.now);
    h.recovery.maintain(h.now);
    const completion = h.db.campaignRecoveryCompletion("root", h.now);
    assert.equal(completion.state, "recovery_ready");
    assert.equal(completion.recoveryIds.length, 1);
    assert.equal(h.db.campaignRecovery.activeRecords("root").find(record => record.id === completion.recoveryIds[0])!.action, "repair_checks");
  } finally { h.db.close(); }
});

const failingCheckRollup = { state: "failing", failing: 1, passing: 0, pending: 0 } as const;
const repairCheckCases: ReadonlyArray<CampaignForgePullRequestObservation["requiredChecks"] & {
  label: string;
  repair: boolean;
  checkContextsComplete?: boolean;
}> = [
  { label: "required passing", state: "passing", passing: 1, failing: 0, pending: 0, repair: false },
  { label: "required pending", state: "pending", passing: 0, failing: 0, pending: 1, repair: false },
  { label: "required failing", ...failingCheckRollup, repair: true },
  { label: "no required results", state: "none", passing: 0, failing: 0, pending: 0, repair: true },
  { label: "unknown without required results", state: "unknown", passing: 0, failing: 0, pending: 0, repair: true },
  { label: "unknown with a passing required result on a complete page", state: "unknown",
    passing: 1, failing: 0, pending: 0, checkContextsComplete: true, repair: false },
  { label: "unknown with a passing required result on a truncated page", state: "unknown",
    passing: 1, failing: 0, pending: 0, checkContextsComplete: false, repair: true },
  { label: "unknown with a passing required result on a legacy observation", state: "unknown",
    passing: 1, failing: 0, pending: 0, repair: true },
];

for (const { label, repair, checkContextsComplete, ...requiredChecks } of repairCheckCases) {
  test(`#4562 recovery records and wakes for check failures with ${label} only when actionable`, () => {
    const h = mergedWorkVerificationFixture("incomplete");
    try {
      const observation = { ...h.observation, state: "open" as const, mergeCommitSha: null,
        checks: { ...failingCheckRollup, passing: requiredChecks.passing, pending: requiredChecks.pending },
        requiredChecks, ...(checkContextsComplete !== undefined ? { checkContextsComplete } : {}) };
      h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation }], h.now);
      h.recovery.maintain(h.now);
      h.svc.retryDuePrompts(h.now + 31_000);
      const records = h.db.campaignRecovery.activeRecords("root").filter(record => record.action === "repair_checks");
      const wake = h.db.latestCampaignContinuation("root");
      assert.deepEqual(records.map(record => record.reason), repair ? ["failed_checks"] : []);
      assert.equal(wake !== null, repair, "check failures wake the Orchestrator only when actionable");
      if (wake) assert.match(h.db.getSessionPromptCommand(wake.commandId)!.payloadJson, /repair_checks/u);
    } finally { h.db.close(); }
  });

  test(`#4562 completion rechecks an existing repair with ${label}`, () => {
    const h = mergedWorkVerificationFixture("incomplete");
    try {
      const observation = { ...h.observation, state: "open" as const, mergeCommitSha: null,
        checks: failingCheckRollup, requiredChecks: failingCheckRollup };
      h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation }], h.now);
      h.recovery.maintain(h.now);
      const [record] = h.db.campaignRecovery.activeRecords("root").filter(record => record.action === "repair_checks");
      assert.ok(record, "a real required failure establishes a repair record");
      // Completion can run after a fresh forge read but before recovery has swept the old record.
      h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: { ...observation,
        checks: { ...failingCheckRollup, passing: requiredChecks.passing, pending: requiredChecks.pending },
        requiredChecks, ...(checkContextsComplete !== undefined ? { checkContextsComplete } : {}) } }], h.now + 1);
      assert.deepEqual(h.db.campaignRecoveryCompletion("root", h.now + 1), repair
        ? { state: "recovery_ready", recoveryIds: [record.id] }
        : { state: "recovery_held", recoveryIds: [] });
    } finally { h.db.close(); }
  });
}

test("Custom completion retains its existing report-based compatibility with explicit incomplete work", () => {
  const h = mergedWorkVerificationFixture("incomplete");
  try {
    assert.ok(h.svc.setCampaignControl("root", { mode: "custom" }, 2,
      { ...h.identity, kind: "human", actorId: h.identity.userId }).ok);
    assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, "complete");
    assert.equal(h.db.campaignProjection("root")!.status, "verified_complete");
  } finally { h.db.close(); }
});


for (const outcome of ["incomplete", "delivered"] as const) {
  test(`stale Full Control authority preserves explicit ${outcome} completion truth without repair`, () => {
    const h = mergedWorkVerificationFixture(outcome);
    try {
      const policy = h.db.parentControlPolicy("root")!;
      assert.ok(h.db.updateSessionParentControlPolicy("root", { ...policy.decisions }, h.now + 1, policy.revision));
      assert.equal(h.db.getSession("root")!.orchestratorPolicy!.control!.mode, "full_control");
      assert.equal(h.db.campaignContinuationAdmission("root").state, "authority_unavailable");
      assert.equal(h.db.campaignRecoveryCompletion("root", h.now).state, outcome === "incomplete" ? "recovery_held" : "complete");
      assert.equal(h.db.campaignProjection("root")!.status, outcome === "incomplete" ? "stuck" : "verified_complete");
      const checks = { state: "failing" as const, failing: 1, passing: 0, pending: 0 };
      h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
        observation: { ...h.observation, state: "open", mergeCommitSha: null, checks, requiredChecks: checks } }], h.now);
      h.sent.length = 0;
      h.recovery.maintain(h.now);
      h.svc.retryDuePrompts(h.now + 31_000);
      assert.deepEqual(h.db.campaignRecoveryCompletion("root", h.now).recoveryIds, []);
      assert.equal(h.db.latestCampaignContinuation("root"), null);
      assert.equal(h.sent.some(message => (message as { type: string }).type === "durable_session_command"), false);
    } finally { h.db.close(); }
  });
}

test("stale-boundary report-only legacy and intentional Custom completion retain compatibility", () => {
  const legacy = completedPrFixture();
  const explicit = mergedWorkVerificationFixture("incomplete");
  try {
    const passing = { state: "passing" as const, failing: 0, passing: 1, pending: 0 };
    legacy.db.campaignForgeObservations.record("root", "r", [{ ref: legacy.ref,
      observation: { ...legacy.observation, state: "merged", mergeCommitSha: "b".repeat(40),
        checks: passing, requiredChecks: passing } }], legacy.now);
    const policy = legacy.db.parentControlPolicy("root")!;
    assert.ok(legacy.db.updateSessionParentControlPolicy("root", { ...policy.decisions }, legacy.now + 1, policy.revision));
    assert.equal(legacy.db.campaignContinuationAdmission("root").state, "authority_unavailable");
    assert.equal(legacy.db.campaignRecoveryCompletion("root", legacy.now).state, "complete");
    assert.equal(legacy.db.campaignProjection("root")!.status, "verified_complete");
    const previous = explicit.db.parentControlPolicy("root")!;
    const updated = explicit.db.updateSessionParentControlPolicy("root", { ...previous.decisions }, explicit.now + 1, previous.revision);
    assert.ok(updated);
    assert.ok(explicit.svc.setCampaignControl("root", { mode: "custom" }, updated.revision,
      { ...explicit.identity, kind: "human", actorId: explicit.identity.userId }).ok);
    assert.equal(explicit.db.campaignRecoveryCompletion("root", explicit.now).state, "complete");
    assert.equal(explicit.db.campaignProjection("root")!.status, "verified_complete");
  } finally { legacy.db.close(); explicit.db.close(); }
});

test("an original unknown outcome cannot reopen a child-verified campaign or spend a recovery turn", () => {
  const h = completedPrFixture();
  try {
    const passing = { state: "passing" as const, failing: 0, passing: 1, pending: 0 };
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
      observation: { ...h.observation, checks: passing, requiredChecks: passing } }], h.now);
    h.db.createSteeringAttempt({ requestId: "lost-original", sessionId: "child", submissionId: "original-submission",
      turnId: "original-turn", source: "direct", requestSha256: "a".repeat(64), text: "private prompt", now: h.now });
    h.db.markSteeringAttemptUncertain("lost-original", h.now);
    h.svc.retryDuePrompts(h.now + 31_000);
    const record = h.db.campaignRecovery.projection("root").records.find(r => r.resource.kind === "steering")!;
    assert.equal(record.reason, "uncertain_outcome");
    assert.equal(record.attempts, 0);
    assert.equal(record.resource.occurrenceId, recoveryCoordinate("original-submission"));
    assert.equal(h.db.listSteeringAttempts("child")[0]!.state, "uncertain");
    assert.equal(h.db.latestCampaignContinuation("root"), null);
    assert.equal(h.db.campaignProjection("root")!.status, "stuck");
  } finally { h.db.close(); }
});

test("a child-verified repair staged before forge freshness loss remains fenced at delivery", () => {
  const h = completedPrFixture();
  try {
    h.hub.isRunnerOnline = () => false;
    h.recovery.maintain(h.now);
    h.svc.retryDuePrompts(h.now + 31_000);
    const staged = h.db.latestCampaignContinuation("root")!;
    assert.ok(staged);
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: h.observation }], h.now - 700_000);
    h.hub.isRunnerOnline = () => true;
    h.sent.length = 0;
    h.svc.retryDuePrompts(h.now + 32_000);
    assert.equal(h.sent.some(m => (m as {type:string}).type === "durable_session_command"), false);
    assert.equal(h.db.getSessionPromptCommand(staged.commandId)!.state, "pending", "known unsent original command remains intact");
    assert.equal(h.db.latestCampaignContinuation("root")!.commandId, staged.commandId);
    assert.equal(h.db.campaignRecovery.projection("root").records[0]!.attempts, 1);
  } finally { h.db.close(); }
});

test("all four scoped repair reservations deliver; a fifth head cannot reset their ceiling", () => {
  const h = completedPrFixture();
  const delivered = new Set<string>();
  try {
    for (let n = 1; n <= 4; n++) {
      const at = h.now + (n - 1) * 40_000;
      h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
        observation: { ...h.observation, headSha: n.toString().repeat(40) } }], at);
      h.db.updateSessionStatus("root", "idle", at);
      h.recovery.maintain(at);
      h.svc.retryDuePrompts(at + 31_000);
      const continuation = h.db.latestCampaignContinuation("root")!;
      assert.ok(continuation);
      assert.equal(delivered.has(continuation.commandId), false, "each reserved repair reaches its own new turn");
      delivered.add(continuation.commandId);
      assert.ok(h.sent.some(m => (m as {commandId?:string}).commandId === continuation.commandId), "the turn actually reaches the runner");
      const command = JSON.parse(h.db.getSessionPromptCommand(continuation.commandId)!.payloadJson);
      assert.match(command.text, /Action needed: yes/u, `repair ${n} is delivered, not retired before coalescing`);
      assert.ok(command.text.includes(n.toString().repeat(40)), "the delivered metadata carries this exact repaired head");
      assert.equal(h.db.campaignRecovery.projection("root").records[0]!.attempts, n);
      assert.ok(h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_update",
        commandId: continuation.commandId, sessionId: "root", state: "completed", revision: 1 }));
    }
    const latest = h.db.latestCampaignContinuation("root")!;
    h.db.updateSessionStatus("root", "idle", h.now + 160_000);
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
      observation: { ...h.observation, headSha: "5".repeat(40) } }], h.now + 160_000);
    h.recovery.maintain(h.now + 160_000);
    h.svc.retryDuePrompts(h.now + 191_000);
    assert.equal(h.db.latestCampaignContinuation("root")!.continuationId, latest.continuationId);
    const exhausted = h.db.campaignRecovery.projection("root").records[0]!;
    assert.equal(exhausted.reason, "attempts_exhausted");
    assert.equal(exhausted.attempts, 4);
    assert.equal(h.db.campaignProjection("root")!.status, "stuck");
  } finally { h.db.close(); }
});

/** Delivers the latest staged parent continuation and reports its turn finished, as the runner does. */
function completeLatestContinuation(h: ReturnType<typeof completedPrFixture>, at: number) {
  h.svc.retryDuePrompts(at);
  const continuation = h.db.latestCampaignContinuation("root")!;
  assert.ok(continuation);
  const text = JSON.parse(h.db.getSessionPromptCommand(continuation.commandId)!.payloadJson).text as string;
  assert.ok(h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_update",
    commandId: continuation.commandId, sessionId: "root", state: "completed", revision: 1 }));
  const settled = h.db.latestCampaignContinuation("root")!;
  assert.equal(settled.state, "completed");
  h.db.updateSessionStatus("root", "idle", at);
  return { ...continuation, text, settledAt: settled.updatedAt };
}
// Recovery's own wakes. The server's one repair wake for an idle campaign (#4146) is its own event
// kind, keyed to the leftovers rather than to a recovery record, so it is not one of them.
const recoveryEvents = (h: ReturnType<typeof completedPrFixture>) =>
  (h.db.raw().prepare("SELECT event_id FROM orchestrator_campaign_events WHERE campaign_session_id='root' AND kind<>'campaign_idle' ORDER BY seq").all() as
    Array<{ event_id: string }>).map(row => row.event_id);

test("an unanswered dispatched wake is woken again with backoff, then exhausts instead of staying automatic (#2938 AC8)", () => {
  const h = completedPrFixture();
  try {
    h.recovery.maintain(h.now);
    const original = h.db.campaignRecovery.projection("root").records[0]!;
    assert.deepEqual([original.state, original.attempts], ["dispatched", 1]);
    const first = completeLatestContinuation(h, h.now + 31_000);
    let settledAt = first.settledAt;
    const delivered = new Set([first.commandId]);
    for (let attempts = 1; attempts <= 3; attempts++) {
      const delay = stalledRecoveryWakeDelayMs(attempts);
      // Within its delay a finished wake is still owed an answer: no new wake, no new event.
      const events = recoveryEvents(h).length;
      h.recovery.maintain(settledAt + delay - 1);
      h.recovery.maintain(settledAt + delay - 1);
      assert.deepEqual([h.db.campaignRecovery.projection("root").records[0]!.state, recoveryEvents(h).length],
        ["dispatched", events], `attempt ${attempts} waits for its delay`);
      // After it, the same record and occurrence is woken once more under a fresh event identity.
      h.recovery.maintain(settledAt + delay);
      h.recovery.maintain(settledAt + delay);
      const record = h.db.campaignRecovery.projection("root").records[0]!;
      assert.deepEqual([record.id, record.resource, record.state, record.attempts],
        [original.id, original.resource, "dispatched", attempts + 1]);
      assert.deepEqual(recoveryEvents(h).slice(-1), [`${original.id}:${attempts + 1}`], "exactly one new wake event, single-flight");
      const continuation = completeLatestContinuation(h, settledAt + delay + 31_000);
      settledAt = continuation.settledAt;
      assert.equal(delivered.has(continuation.commandId), false, "each re-wake reaches its own parent turn");
      delivered.add(continuation.commandId);
      assert.match(continuation.text, /Action needed: yes/u);
      assert.ok(continuation.text.includes(original.id), "the re-wake names the same recovery record");
    }
    // The fourth wake also went unanswered: the ceiling is spent, so the record is blocked as an
    // exhausted exception and unattended readiness is withdrawn rather than counted as automatic.
    const before = h.db.latestCampaignContinuation("root")!.continuationId;
    h.recovery.maintain(settledAt + stalledRecoveryWakeDelayMs(4));
    h.svc.retryDuePrompts(settledAt + stalledRecoveryWakeDelayMs(4) + 31_000);
    const exhausted = h.db.campaignRecovery.projection("root");
    assert.deepEqual([exhausted.records[0]!.reason, exhausted.records[0]!.state, exhausted.records[0]!.attempts,
      exhausted.records[0]!.requiredInput], ["attempts_exhausted", "blocked", 4, "none"]);
    assert.deepEqual([exhausted.unattendedReady, exhausted.automatic, exhausted.blocked], [false, 0, 1]);
    assert.equal(h.db.latestCampaignContinuation("root")!.continuationId, before, "an exhausted record is never woken again");
    assert.equal(h.db.campaignProjection("root")!.status, "stuck");
    assert.equal(JSON.stringify(exhausted).includes("Component fixture"), false, "the exception carries no transcript content");
  } finally { h.db.close(); }
});

test("a wake is not re-sent while the parent is busy, a descendant works, or its turn's outcome is unknown", () => {
  for (const hold of ["root_running", "descendant_running", "root_background", "descendant_background", "missing_result"] as const) {
    const h = completedPrFixture();
    try {
      h.recovery.maintain(h.now);
      const original = h.db.campaignRecovery.projection("root").records[0]!;
      h.svc.retryDuePrompts(h.now + 31_000);
      const continuation = h.db.latestCampaignContinuation("root")!;
      assert.ok(h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_update", commandId: continuation.commandId,
        sessionId: "root", state: hold === "missing_result" ? "uncertain" : "completed", revision: 1 }));
      h.db.updateSessionStatus("root", hold === "root_running" ? "running" : "idle", h.now + 31_000);
      if (hold === "descendant_running" || hold === "descendant_background") {
        h.db.setSessionArchived("child", false, h.now + 31_000);
        h.db.updateSessionStatus("child", hold === "descendant_running" ? "running" : "idle", h.now + 31_000);
      }
      // At rest in the foreground while detached work still returns, as the runner's snapshot records it.
      if (hold === "root_background") h.db.raw().prepare("UPDATE sessions SET background_work_state='running' WHERE id='root'").run();
      if (hold === "descendant_background") {
        h.db.raw().prepare("UPDATE sessions SET background_work_state='continuation_pending' WHERE id='child'").run();
      }
      const events = recoveryEvents(h).length;
      for (const at of [h.now + 31_000 + stalledRecoveryWakeDelayMs(1), h.now + 31_000 + STALLED_RECOVERY_WAKE_MAX_MS * 4]) {
        h.recovery.maintain(at);
      }
      const record = h.db.campaignRecovery.projection("root").records.find(r => r.id === original.id)!;
      assert.deepEqual([record.state, record.attempts, recoveryEvents(h).length], ["dispatched", 1, events], hold);
    } finally { h.db.close(); }
  }
});

// The runner's individual job records, with no aggregate backgroundWorkState beside them.
function registerBackgroundJob(h: ReturnType<typeof completedPrFixture>, sessionId: "root" | "child", registeredAt: number,
  finishedAt?: number) {
  h.svc.applySessionRuntimeUpdate("r", { ...childSnapshot({ status: "idle", updatedAt: finishedAt ?? registeredAt }), id: sessionId,
    title: sessionId, backgroundJobs: [{ id: `job-${sessionId}`, parentTurnId: "turn-1", runnerId: "r", workspaceId: "w",
      launchType: "shell", registeredAt, ...(finishedAt ? { terminalStatus: "completed" as const, terminalObservedAt: finishedAt } : {}) }] });
  const session = h.db.getSession(sessionId)!;
  assert.deepEqual([session.status, session.backgroundWorkState], ["idle", undefined], "only the job record says it is working");
}
/** A recovery sweep with the same failing check freshly observed, so only the job decides the re-wake. */
function sweep(h: ReturnType<typeof completedPrFixture>, at: number) {
  h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: h.observation }], at);
  h.recovery.maintain(at);
}

test("a registered background job of the root or a live descendant holds the re-wake by its own record (#2938)", () => {
  for (const holder of ["root", "child"] as const) {
    const h = completedPrFixture();
    try {
      h.recovery.maintain(h.now);
      const original = h.db.campaignRecovery.projection("root").records[0]!;
      const first = completeLatestContinuation(h, h.now + 31_000);
      if (holder === "child") h.db.setSessionArchived("child", false, h.now + 31_000);
      registerBackgroundJob(h, holder, h.now + 31_000);
      assert.equal(h.db.listManagedBackgroundJobs(holder, h.now + 31_000).length, 1);
      const events = recoveryEvents(h).length;
      const due = first.settledAt + stalledRecoveryWakeDelayMs(1);
      for (const at of [due, due + STALLED_RECOVERY_WAKE_MAX_MS]) sweep(h, at);
      let record = h.db.campaignRecovery.projection("root").records.find(r => r.id === original.id)!;
      assert.deepEqual([record.state, record.attempts, recoveryEvents(h).length], ["dispatched", 1, events],
        `${holder}: an unfinished job is not an unanswered wake, and spends no attempt`);
      // The runner reports the job finished: nothing is still answering, so the owed wake is sent once.
      registerBackgroundJob(h, holder, h.now + 31_000, due + STALLED_RECOVERY_WAKE_MAX_MS);
      for (let i = 0; i < 2; i++) sweep(h, due + STALLED_RECOVERY_WAKE_MAX_MS + 1);
      record = h.db.campaignRecovery.projection("root").records.find(r => r.id === original.id)!;
      assert.deepEqual([record.state, record.attempts], ["dispatched", 2], holder);
      assert.deepEqual(recoveryEvents(h).slice(events), [`${original.id}:2`], `${holder}: exactly one new wake`);
    } finally { h.db.close(); }
  }
});

test("a job past the stall bound or an archived descendant's job does not hold the re-wake forever (#2938)", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const holder of ["stalled_root_job", "archived_child_job"] as const) {
    const h = completedPrFixture();
    try {
      h.recovery.maintain(h.now);
      const original = h.db.campaignRecovery.projection("root").records[0]!;
      const first = completeLatestContinuation(h, h.now + 31_000);
      if (holder === "archived_child_job") h.db.setSessionArchived("child", false, h.now + 31_000);
      t.mock.timers.setTime(h.now + 31_000);
      registerBackgroundJob(h, holder === "stalled_root_job" ? "root" : "child", h.now + 31_000);
      if (holder === "archived_child_job") h.db.setSessionArchived("child", true, h.now + 31_000);
      // A job that never reports is reported as stalled once it passes the bound (listManagedBackgroundJobs),
      // the same bound that ends a child's wait (campaignChildWait); it stops holding the record then.
      const due = holder === "stalled_root_job" ? h.now + 31_000 + BACKGROUND_JOB_STALL_MS + 1
        : first.settledAt + stalledRecoveryWakeDelayMs(1);
      if (holder === "stalled_root_job") {
        sweep(h, due - 2);
        assert.equal(h.db.campaignRecovery.projection("root").records[0]!.attempts, 1, "held until the bound");
        assert.ok(h.db.listManagedBackgroundJobs("root", due)[0]!.stalledSince, "the job itself reads as stalled");
      }
      for (let i = 0; i < 2; i++) sweep(h, due);
      const record = h.db.campaignRecovery.projection("root").records.find(r => r.id === original.id)!;
      assert.deepEqual([record.state, record.attempts], ["dispatched", 2], holder);
    } finally { h.db.close(); }
  }
});

test("restarting a Full Control root cancels its outstanding recovery, so the old wake cannot continue (#2938 AC9)", () => {
  const h = completedPrFixture();
  try {
    h.recovery.maintain(h.now);
    const original = h.db.campaignRecovery.projection("root").records[0]!;
    assert.deepEqual([original.state, original.attempts], ["dispatched", 1]);
    // A current host advertises the independent Orchestrator role the restart relaunches with.
    h.metadata.agents[0]!.capabilities = { models: [{ id: "gpt-6.1-sol", displayName: "Fixture", default: true }],
      effortLevels: [], slashCommands: [], supportsImages: false, supportsApprovals: true, permissionModes: ["default"],
      orchestratorAdditive: true };
    h.db.registerRunner(h.metadata, h.now, PROTOCOL_VERSION);
    const restarted = h.svc.restart("root");
    assert.ok(restarted.ok, restarted.error ?? "restart refused");
    const stored = JSON.parse((h.db.raw().prepare("SELECT record_json FROM campaign_recovery WHERE id=?")
      .get(original.id) as { record_json: string }).record_json);
    assert.deepEqual([stored.state, stored.dispatchFenced, stored.attempts], ["cancelled", true, 1],
      "the restart cancels the reservation rather than rebinding it to the new run");
    // The restarted root comes back idle and the same failing check is observed again: the old
    // reservation stays fenced until a fresh occurrence exists, and its ceiling is not reset.
    h.db.updateSessionStatus("root", "idle", h.now + 1_000);
    const events = recoveryEvents(h);
    for (const at of [h.now + 1_000, h.now + 31_000, h.now + 31_000 + STALLED_RECOVERY_WAKE_MAX_MS]) {
      h.recovery.maintain(at);
      h.svc.retryDuePrompts(at);
    }
    const after = h.db.campaignRecovery.projection("root");
    assert.deepEqual([after.records[0]!.id, after.records[0]!.state, after.records[0]!.reason, after.records[0]!.attempts],
      [original.id, "blocked", "authority_changed", 1]);
    assert.equal(after.unattendedReady, false);
    assert.deepEqual(recoveryEvents(h), events, "no new wake is reserved for the fenced record");
    const continuation = h.db.latestCampaignContinuation("root");
    if (continuation) {
      const text = JSON.parse(h.db.getSessionPromptCommand(continuation.commandId)!.payloadJson).text as string;
      assert.match(text, /Action needed: no/u, "the pre-restart wake is delivered only as settled information");
      assert.match(text, /"pending":false/u);
    }
  } finally { h.db.close(); }
});

for (const fence of ["stale", "out_of_scope", "wrong_subject", "hard_denial", "exhausted", "unsupported", "budget", "stop", "archive", "pause", "revoke"] as const) {
  test(`verified children cannot admit original PR recovery through the ${fence} fence`, () => {
    const h = completedPrFixture();
    try {
      h.db.updateSessionStatus("root", "running", h.now);
      h.recovery.maintain(h.now); // Derive the record without spending or staging a turn.
      const original = h.db.campaignRecovery.projection("root").records[0]!;
      h.db.updateSessionStatus("root", "idle", h.now);
      if (fence === "stale") h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: h.observation }], h.now - 700_000);
      if (fence === "out_of_scope") assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: h.itemId,
        issue: { repository: "picoduck/wollipog", number: 999 } }, h.now).ok); // Untrusted ledger claim cannot expand current scope.
      if (fence === "wrong_subject" || fence === "hard_denial" || fence === "exhausted") {
        const record = { ...original, ...(fence === "wrong_subject" ? { resource: { ...original.resource, sessionId: "foreign-campaign" } } : {}),
          ...(fence === "hard_denial" ? { reason: "hard_denial", state: "blocked" } : {}),
          ...(fence === "exhausted" ? { attempts: 4, reason: "attempts_exhausted", state: "blocked" } : {}) };
        h.db.raw().prepare("UPDATE campaign_recovery SET record_json=? WHERE id=?").run(JSON.stringify(record), original.id);
      }
      if (fence === "wrong_subject") {
        assert.equal(h.db.campaignRecoveryCompletion("root").state, "recovery_held", "a foreign subject cannot supply repair authority");
        const passing = { state: "passing" as const, failing: 0, passing: 1, pending: 0 };
        h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
          observation: { ...h.observation, checks: passing, requiredChecks: passing } }], h.now);
      }
      if (fence === "unsupported") h.db.registerRunner(h.metadata, h.now, 1);
      if (fence === "budget") {
        h.db.updateSessionCostBudget("root", 1, h.now);
        h.db.appendEvent("root", { kind: "token_usage", inputTokens: 1, costUsd: 2 }, h.now, { accrueUsage: true });
      }
      if (fence === "stop") h.svc.stop("root");
      if (fence === "archive") h.db.setSessionArchived("root", true, h.now);
      if (fence === "pause") h.db.updateSessionStatus("root", "input_required", h.now);
      if (fence === "revoke") h.db.updateSessionCampaignControl("root", { mode: "custom" }, 2, h.now);
      h.sent.length = 0;
      h.svc.retryDuePrompts(h.now + 31_000);
      assert.equal(h.db.latestCampaignContinuation("root"), null);
      assert.equal(h.sent.some(m => (m as {type:string}).type === "durable_session_command"), false);
      assert.ok(h.db.campaignRecovery.activeRecords("root").every(record => record.attempts === (fence === "exhausted" ? 4 : 0)),
        "the fence cannot spend or reset retained ceilings");
    } finally { h.db.close(); }
  });
}

test("fresh check/review failures route to repair; stale facts cannot resolve their exceptions", () => {
  const h = fixture();
  try {
    const planned = h.db.campaignWorkLedger.recordPlan("root", "root", { items: [{ key: "original:2938" }], planComplete: true }, 10);
    assert.ok(planned.ok);
    const itemId = planned.data.items[0]!.workItemId;
    assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: itemId,
      stage: { stage: "awaiting_checks", pullRequests: [{ repository: "picoduck/wollipog", number: 42 }] } }, 20).ok);
    const rollup = (state: "failing" | "passing") => ({ state, failing: state === "failing" ? 1 : 0,
      passing: state === "passing" ? 1 : 0, pending: 0 });
    const observation = { state: "open" as const, draft: false, headSha: "a".repeat(40), baseRef: "main",
      reviewDecision: "changes_requested" as const, checks: rollup("failing"), requiredChecks: rollup("failing"),
      mergeQueue: null, mergeCommitSha: null };
    h.db.campaignForgeObservations.record("root", "r", [{ ref: { repository: "picoduck/wollipog", number: 42 }, observation }], 100);
    h.recovery.maintain(100);
    const first = h.db.campaignProjection("root")!.recovery!;
    assert.deepEqual(first.records.map(record => record.reason).sort(), ["failed_checks", "reviewer_objection"]);
    assert.equal(first.waitingHuman, 0);
    h.recovery.maintain(700_000);
    const stale = h.db.campaignProjection("root")!.recovery!;
    assert.ok(stale.records.some(record => record.reason === "failed_checks"));
    assert.ok(stale.records.some(record => record.reason === "reviewer_objection"));
    h.db.campaignForgeObservations.record("root", "r", [{ ref: { repository: "picoduck/wollipog", number: 42 },
      observation: { ...observation, reviewDecision: "approved", checks: rollup("passing"), requiredChecks: rollup("passing") } }], 700_001);
    h.recovery.maintain(700_001);
    assert.equal(h.db.campaignProjection("root")!.recovery!.records.length, 0);
  } finally { h.db.close(); }
});

test("a failed GitLab pipeline routes to repair and a passed one resolves it (#3600)", () => {
  const h = fixture();
  try {
    const mr = { repository: "gitlab.example.com/platform/agents/wollipog", number: 7 };
    const planned = h.db.campaignWorkLedger.recordPlan("root", "root", { items: [{ key: "original:3600" }], planComplete: true }, 10);
    assert.ok(planned.ok);
    assert.ok(h.db.campaignWorkLedger.updateItem("root", "root", { workItemId: planned.data.items[0]!.workItemId,
      stage: { stage: "awaiting_checks", pullRequests: [mr] } }, 20).ok);
    const observation = { forge: "gitlab" as const, state: "open" as const, draft: false, headSha: "a".repeat(40), baseRef: "main",
      approvals: { approved: false, approvedBy: 0, left: 1 }, pipeline: { id: 901, status: "failed" as const },
      mergeTrain: null, mergeCommitSha: null };
    h.db.campaignForgeObservations.record("root", "r", [{ ref: mr, observation }], 100);
    h.recovery.maintain(100);
    assert.deepEqual(h.db.campaignProjection("root")!.recovery!.records.map(record => [record.action, record.reason]),
      [["repair_checks", "failed_checks"]], "GitLab has no requested-changes decision, so only the pipeline asks for repair");
    h.db.campaignForgeObservations.record("root", "r", [{ ref: mr,
      observation: { ...observation, pipeline: { id: 902, status: "success" as const } } }], 200);
    h.recovery.maintain(200);
    assert.equal(h.db.campaignProjection("root")!.recovery!.records.length, 0);
  } finally { h.db.close(); }
});

// #3362: a stopped worker's reason comes from the server-written stop provenance, never from agent
// text, and every stop classification stays a hard block that recovery never replaces or restarts.
function assignChild(h: ReturnType<typeof fixture>, childSessionId = "child") {
  const planned = h.svc.recordCampaignPlan("root", { planComplete: true,
    items: [{ key: "original:2938", issue: { repository: "picoduck/wollipog", number: 2938 } }] });
  assert.ok(planned.ok, planned.error ?? "plan refused");
  const workItemId = planned.data!.items[0]!.workItemId;
  const assigned = h.svc.assignCampaignWorkItem("root", { workItemId, childSessionId });
  assert.ok(assigned.ok, assigned.error ?? "assignment refused");
  return workItemId;
}
const workerRecord = (h: ReturnType<typeof fixture>) =>
  h.db.campaignRecovery.projection("root").records.find(item => item.action === "replace_worker");
// Worker-replacement wakes only, from any record state: a child's own request still wakes the root.
const wakes = (h: ReturnType<typeof fixture>) => Number((h.db.raw().prepare(`SELECT COUNT(*) AS n FROM orchestrator_campaign_events event
  JOIN campaign_recovery record ON record.id=event.occurrence_id WHERE json_extract(record.record_json,'$.action')='replace_worker'`)
  .get() as { n: number }).n);

test("an intentional Stop of an assigned worker is recorded as an intentional stop, never a denial, and stays blocked (#3362)", () => {
  const h = fixture();
  try {
    const workItemId = assignChild(h);
    h.db.updateSessionStatus("root", "idle", 3);
    assert.ok(h.svc.stop("child").ok);
    assert.ok(h.db.getSession("child")!.stopOperation, "the Stop is a durable, server-recorded intent");
    h.recovery.maintain(100);
    assert.equal(workerRecord(h), undefined, "a Stop still settling is not yet recovery work");
    h.svc.onSessionStatus("child", "stopped", undefined, undefined, "r");
    assert.equal(h.db.getSession("child")!.stopOperation, undefined);
    assert.equal(h.db.sessionStopProvenance("child")!.cause, "requested");
    for (const now of [200, 10_000, 100_000, 10_000_000]) h.recovery.maintain(now);
    const record = workerRecord(h)!;
    assert.deepEqual([record.reason, record.state, record.effectiveOwner, record.requiredInput, record.attempts, record.resource.workItemId],
      ["intentional_stop", "blocked", "orchestrator", "none", 0, workItemId]);
    assert.match(record.explanation, /stopped on purpose by a recorded Stop or archive request; nothing was denied/);
    assert.match(record.explanation, /will not replace or restart it automatically/);
    assert.equal(wakes(h), 0, "an intentional stop never wakes the Orchestrator to replace the worker");
    assert.equal(h.db.getSession("child")!.status, "stopped", "nothing restarted the stopped worker");
    assert.equal(h.db.campaignProjection("root")!.recovery!.blocked, 1);
  } finally { h.db.close(); }
});

test("stop provenance, denial and failure each keep their own reason and restriction (#3362)", () => {
  const cases: Array<[string, (h: ReturnType<typeof fixture>) => void, string]> = [
    ["guardrail decline", h => h.db.updateSessionStatus("child", "stopped", 5, { cause: "guardrail" }), "hard_denial"],
    ["runner-reported stop", h => h.db.updateSessionStatus("child", "stopped", 5, RUNNER_REPORTED_STOP), "unverified_stop"],
    ["runner disconnect", h => h.db.updateSessionStatus("child", "stopped", 5, { cause: "runner_disconnect" }), "unverified_stop"],
    ["launch never sent", h => h.db.updateSessionStatus("child", "stopped", 5, { cause: "not_launched", confirmation: "not_launched" }), "unverified_stop"],
    ["unrecorded stop", h => h.db.updateSessionStatus("child", "stopped", 5, { cause: "unrecorded" }), "unverified_stop"],
    ["failed worker", h => h.db.updateSessionStatus("child", "failed", 5), "transient_failure"],
  ];
  for (const [label, end, reason] of cases) {
    for (const assignment of ["active", "unledgered"] as const) {
      const h = fixture();
      try {
        const workItemId = assignment === "active" ? assignChild(h) : undefined;
        h.db.updateSessionStatus("root", "idle", 4);
        end(h);
        for (const now of [100, 100_000]) h.recovery.maintain(now);
        const record = workerRecord(h)!;
        assert.deepEqual([record.reason, record.resource.workItemId], [reason, workItemId], `${label} (${assignment})`);
        if (reason === "transient_failure") {
          assert.ok(record.attempts > 0, "an ordinary failure keeps bounded automatic replacement");
          assert.ok(wakes(h) > 0, "the replacement wake is observable, so the blocked cases' zero is meaningful");
        } else {
          assert.equal(record.state, "blocked", label);
          assert.equal(record.attempts, 0, label);
          assert.equal(wakes(h), 0, `${label} is never automatically replaced`);
        }
        if (reason === "unverified_stop") assert.match(record.explanation, /cause is unverified/);
        if (reason !== "hard_denial") assert.doesNotMatch(record.explanation, /was denied\./, label);
      } finally { h.db.close(); }
    }
  }
});

test("an ended assignment's stop is history, not recovery work (#3362)", () => {
  const h = fixture();
  try {
    const workItemId = assignChild(h);
    h.db.updateSessionStatus("child", "stopped", 5, { cause: "requested" });
    const reassigned = h.svc.assignCampaignWorkItem("root", { workItemId, childSessionId: "unaffected" });
    assert.ok(reassigned.ok, reassigned.error ?? "reassignment refused");
    assert.equal(h.db.campaignWorkLedger.currentAssignment("child"), null);
    h.recovery.maintain(100);
    assert.equal(h.db.campaignRecovery.projection("root").records.some(item => item.resource.sessionId === "child"), false);
  } finally { h.db.close(); }
});

test("a stored hard denial is never relabeled, and a stop label only escalates across workers (#3362)", () => {
  const h = fixture();
  try {
    const workItemId = assignChild(h);
    const revision = h.db.getSession("root")!.parentControlPolicy?.revision ?? 0;
    h.db.updateSessionStatus("child", "stopped", 5, { cause: "requested" });
    const epoch = h.db.getSession("child")!.eventEpoch ?? 0;
    // A record an earlier version wrote for this very stop keeps its denial: nothing softens it.
    h.db.campaignRecovery.synchronize("root", revision, true, [{ action: "replace_worker", owner: "orchestrator",
      reason: "hard_denial", resource: { kind: "worker", sessionId: "child", occurrenceId: `epoch:${epoch}`, workItemId },
      signal: `child:${epoch}:stopped` }], 50);
    for (const now of [100, 200]) h.recovery.maintain(now);
    assert.deepEqual([workerRecord(h)!.reason, workerRecord(h)!.state], ["hard_denial", "blocked"]);
  } finally { h.db.close(); }
  // An intentional stop, then a replacement worker's guardrail denial before the next scan: the denial shows.
  const escalated = fixture();
  try {
    const workItemId = assignChild(escalated);
    escalated.db.updateSessionStatus("child", "stopped", 5, { cause: "requested" });
    escalated.recovery.maintain(100);
    assert.equal(workerRecord(escalated)!.reason, "intentional_stop");
    assert.ok(escalated.svc.assignCampaignWorkItem("root", { workItemId, childSessionId: "unaffected" }).ok);
    escalated.db.updateSessionStatus("unaffected", "stopped", 6, { cause: "guardrail" });
    for (const now of [200, 300]) escalated.recovery.maintain(now);
    assert.deepEqual([workerRecord(escalated)!.resource.sessionId, workerRecord(escalated)!.reason, workerRecord(escalated)!.state],
      ["unaffected", "hard_denial", "blocked"]);
  } finally { escalated.db.close(); }
});

test("pause, archive, revocation and denial still prevent replacing a stopped worker (#3362)", async () => {
  for (const fence of ["pause", "archive_child", "archive_root", "revoke", "deny"] as const) {
    const h = fixture();
    try {
      assignChild(h);
      h.db.updateSessionStatus("root", "idle", 3);
      if (fence === "deny") {
        const decision = (await h.svc.createWorkflowDecisionWithVideo("child", { requestId: "stop-deny", resourceKey: "choice",
          resourceSnapshot: { category: "implementation_question", question: "May I implement fixture A?",
            options: [{ optionId: "a", label: "Implement Fixture A" }] } })).data!;
        assert.ok(h.svc.resolveDescendantRequest("root", "child", decision.occurrenceId,
          { action: "resolve_workflow_decision", outcome: "deny" }, () => true).ok);
      }
      assert.ok(h.svc.stop("child").ok);
      h.svc.onSessionStatus("child", "stopped", undefined, undefined, "r");
      h.db.updateSessionStatus("root", "idle", 4);
      if (fence === "pause") h.db.updateSessionStatus("root", "input_required", 5);
      if (fence === "archive_child") h.db.setSessionArchived("child", true, 5);
      if (fence === "archive_root") h.db.setSessionArchived("root", true, 5);
      if (fence === "revoke") h.db.updateSessionCampaignControl("root", { mode: "custom" }, 2, 5);
      for (const now of [100, 100_000, 10_000_000]) h.recovery.maintain(now);
      const projection = h.db.campaignRecovery.projection("root");
      assert.equal(projection.automatic, 0, fence);
      assert.equal(wakes(h), 0, fence);
      assert.equal(h.db.getSession("child")!.status, "stopped", `${fence}: the worker was not restarted`);
      if (fence === "pause") assert.equal(workerRecord(h)!.reason, "intentional_stop");
      if (fence === "deny") {
        assert.deepEqual(projection.records.map(item => item.reason).sort(), ["hard_denial", "intentional_stop"],
          "the typed denial stays a denial beside the intentional stop");
      }
    } finally { h.db.close(); }
  }
});

/** #4120: team/api joins the boundary; the delivered item #2938 depends on a team/api item outside
 * the issue scope, so only #2938 decides completion. */
function heldDeliveryFixture() {
  const h = mergedWorkVerificationFixture("delivered");
  const policy = h.db.getSession("root")!.orchestratorPolicy!;
  if (policy.control?.mode !== "full_control") throw new Error("fixture control expected");
  policy.control.boundary.repositories = [{ repository: "picoduck/wollipog", locationIds: [] }, { repository: "team/api", locationIds: [] }];
  // The campaign may prove its own closures, so the proof's gaps can be read.
  const boundary = policy.control.boundary;
  boundary.operations = [...new Set([...boundary.operations, "issue_closure" as const])];
  boundary.issueAuthority = { ...(boundary.issueAuthority ?? { epics: [], relatedFollowUps: false, maxIssues: 10 }),
    closureReasons: ["completed"] } as NonNullable<typeof boundary.issueAuthority>;
  h.db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id='root'").run(JSON.stringify(policy));
  const planned = h.svc.recordCampaignPlan("root", { planComplete: true, items: [{ key: "api:60", issue: { repository: "team/api", number: 60 } }] });
  assert.ok(planned.ok, planned.error ?? "plan refused");
  const prerequisite = planned.data!.items.find((item) => item.key === "api:60")!.workItemId;
  assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.workItemId, dependsOn: [prerequisite] }).ok);
  const completion = () => h.db.campaignRecoveryCompletion("root", h.now).state;
  const detail = () => h.db.campaignWorkLedger.detail("root", h.workItemId, h.now)!;
  return { ...h, prerequisite, completion, detail };
}

test("a verified item held on its own open pull request in another repository keeps the campaign unfinished (#4120)", () => {
  const h = heldDeliveryFixture();
  try {
    // #2938 names its merged picoduck/wollipog#3068 and an open team/api#9; its prerequisite hasn't merged.
    const api = { repository: "team/api", number: 9 };
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.workItemId, stage: { stage: "merged", pullRequests: [h.ref, api] } }).ok);
    h.db.campaignForgeObservations.record("root", "r2", [{ ref: api, observation: { ...h.observation, state: "open", mergeCommitSha: null } }], h.now);
    assert.deepEqual([h.detail().primaryState, h.detail().stateCauses], ["waiting", ["dependency_unmerged"]]);
    assert.equal(h.completion(), "recovery_held", "its own-repository merge alone doesn't finish it");
  } finally { h.db.close(); }
});

test("a merged item whose prerequisite failed, and whose latest read failed, is delivered: closure proof and completion agree (#4120)", () => {
  const h = heldDeliveryFixture();
  try {
    assert.ok(h.svc.updateCampaignWorkItem("root", { workItemId: h.prerequisite, commitment: { state: "cancelled", reason: "Dropped" } }).ok);
    // The merged picoduck/wollipog#3068 is read again, and that read fails: the merge stands.
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, failure: "forge_unreachable" }], h.now);
    assert.equal(h.db.campaignForgeObservations.facts("root", [h.ref], h.now)[0]!.fact.availability, "unavailable");
    assert.deepEqual([h.detail().primaryState, h.detail().stateCauses], ["delivered", []]);
    const root = h.db.getSession("root")!;
    const snapshot = { category: "issue_closure", repository: "picoduck/wollipog", issue: 2938, title: "Work",
      url: "https://github.com/picoduck/wollipog/issues/2938", forgeDigest: "a".repeat(64), reason: "completed", explanation: "Merged.",
      evidence: ["Merged."], openPullRequests: [], activeChildren: [], delivery: [] } as unknown as GithubIssueClosureSnapshot;
    const gaps = closureDeliveryGaps(h.db, root, snapshot, { proven: false, commentSafe: true });
    assert.ok(gaps, "the campaign may prove closures");
    assert.ok(!gaps.some((gap) => gap.code === "work_item_not_delivered"), JSON.stringify(gaps));
    // Once the read answers again, the campaign completes.
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref, observation: h.observation }], h.now);
    assert.equal(h.completion(), "complete");
  } finally { h.db.close(); }
});

test("a verified item held on a merge dependency still admits an independently eligible failed-check repair of its own pull request (#4120)", () => {
  const h = heldDeliveryFixture();
  try {
    // Its own picoduck/wollipog#3068 is open again with failing checks; its prerequisite hasn't merged.
    const checks = { state: "failing" as const, failing: 1, passing: 0, pending: 0 };
    h.db.campaignForgeObservations.record("root", "r", [{ ref: h.ref,
      observation: { ...h.observation, state: "open", mergeCommitSha: null, checks, requiredChecks: checks } }], h.now);
    assert.deepEqual([h.detail().primaryState, h.detail().stateCauses], ["waiting", ["dependency_unmerged"]]);
    h.recovery.maintain(h.now);
    const completion = h.db.campaignRecoveryCompletion("root", h.now);
    assert.equal(completion.state, "recovery_ready");
    assert.equal(completion.recoveryIds.length, 1);
    assert.equal(h.db.campaignRecovery.activeRecords("root").find((record) => record.id === completion.recoveryIds[0])!.action, "repair_checks");
  } finally { h.db.close(); }
});
