import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL,
  type AutomationSpec, type CampaignIssueFacts, type CampaignIssueScopeRequest, type RunnerMetadata, type WorkflowDecisionView } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import { SessionsService } from "./sessions.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { campaignBoundaryCurrent } from "./campaign-authority.js";
import type { HumanPrincipal } from "./identity.js";
import { healthyDecisionRuntime } from "./credential-screen-test-fixture.js";

// #5162, observed live on 2026-12-12: yesterday's Daily Health root held #5147 with a committed work
// item, but went stuck before dispatching it. Today's root, from the same automation, found the same
// need, accepted a recommendation naming the existing issue with publicationRequired false, and
// proposed adding it. Without lineage that is the owner's Scope Approval (lineage_missing, shown as
// outside_boundary), which stopped unattended maintenance until the owner approved it.

const REPOSITORY = "team/repo";
const ISSUE = 5147;
const OBJECTIVE = "Maintenance: Daily Health Campaign: deliver accepted related follow-ups in team/repo.";
const OPERATIONS = ["campaign_issue_scope", "issue_closure", "follow_up_issue_publication", "implementation_question", "pr_merge"] as const;

function spec(name: string): AutomationSpec {
  return { name, cron: "0 12 * * *", timezone: "UTC", enabled: true, misfirePolicy: { kind: "fire_once" }, runnerPolicy: { kind: "wait" },
    concurrencyPolicy: "wait", limits: { maxCostUsd: 2, maxToolCalls: 20 }, notifications: { pushEvents: [] },
    action: { kind: "create_session", request: { runnerId: "r", workspaceId: "w", agentId: "codex", prompt: "Daily Health" } } };
}

type Fixture = ReturnType<typeof fixture>;

function fixture() {
  const db = ControlPlaneDb.open(":memory:");
  const principal: HumanPrincipal = { ...db.localIdentityContext(), kind: "human", actorId: db.localIdentityContext().userId };
  const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
    workspaces: [{ id: "w", name: "Repo", path: "/repos/test" }], agents: [{ id: "codex", name: "Codex", command: "codex", args: [], env: {},
      driver: "codex-app-server", context: { kind: "native" }, available: true }] };
  db.registerRunner(metadata, 1, PROTOCOL_VERSION);
  const actor = { kind: "human" as const, id: principal.userId };
  const nextFire = new Map<string, number>();
  const executions = new Map<string, number>();
  for (const automationId of ["auto_daily", "auto_other"]) {
    db.createAutomation({ automationId, spec: spec(automationId), nextFireAt: 1000, actor, now: 1 });
    nextFire.set(automationId, 1000);
  }
  /** One scheduled occurrence of `automationId`, claimed the way the scheduler claims it. */
  const occurrence = (automationId: string) => {
    const scheduledFor = nextFire.get(automationId)!;
    const executionId = `axe_${automationId}_${scheduledFor}`;
    assert.ok(db.claimAutomationExecution({ executionId, automationId, expectedNextFireAt: scheduledFor, scheduledFor, nextFireAt: scheduledFor + 1000,
      actionKind: "create_session", status: "dispatching", actor: { kind: "policy", id: "scheduler" }, now: scheduledFor }));
    nextFire.set(automationId, scheduledFor + 1000);
    executions.set(executionId, scheduledFor);
    return { automationId, executionId };
  };
  const state = { issueState: "open" as "open" | "closed", labels: [] as string[], kind: "issue" as "issue" | "pull_request", synchronized: [] as string[] };
  const hub = new Hub(db);
  hub.isRunnerOnline = () => true; hub.sessionChangedById = () => {}; hub.sendToRunner = () => true;
  hub.requestFromRunner = async (_runner, requestId, message) => {
    if (message.type !== "campaign_issue_scope") throw new Error(`Unexpected runner command ${message.type}`);
    if (message.operation === "synchronize") {
      state.synchronized.push(message.sessionId);
      return { type: "campaign_issue_scope_result", requestId, sessionId: message.sessionId, ok: true, repository: REPOSITORY, revision: message.scope.revision };
    }
    const issues = message.operation === "inspect" ? message.issues ?? [] : [];
    const facts: CampaignIssueFacts[] = issues.map((number) => ({ number, kind: state.kind, state: state.issueState, labels: state.labels, assignees: [],
      title: "Maintenance: Refresh Fastify to 5.12.9", bodyExcerpt: "" }));
    return { type: "campaign_issue_scope_result", requestId, sessionId: message.sessionId, ok: true, repository: REPOSITORY,
      candidates: issues.map((number) => ({ issue: { repository: REPOSITORY, number }, title: `Issue ${number}`, source: "sub_issue" as const })),
      ...(message.operation === "inspect" && message.facts ? { issueFacts: facts } : {}) };
  };
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
  svc.setDecisionRuntime(healthyDecisionRuntime(db).runtime);
  let clock = 10;
  /** A Full Control root campaign holding `issues`, started by `origin` when given. */
  const root = (id: string, options: { origin?: { automationId: string; executionId: string }; issues?: number[]; objective?: string;
    operations?: readonly (typeof OPERATIONS)[number][]; maxIssues?: number } = {}) => {
    const issues = options.issues ?? [];
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.issueScope = { repository: REPOSITORY, issueNumbers: issues, revision: 1, authorizedByUserId: principal.userId, authorizedAt: 1 };
    policy.issueNumbers = issues;
    clock += 10;
    db.createSession({ id, runnerId: "r", workspaceId: "w", agentId: "codex", title: id, useWorktree: false, driver: "codex-app-server", now: clock, config: {},
      role: "orchestrator", orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      ...(options.origin ? { automationOrigin: options.origin } : {}) });
    db.updateSessionStatus(id, "running", clock);
    const enabled = svc.setCampaignControl(id, { mode: "full_control", objective: options.objective ?? OBJECTIVE, operations: [...(options.operations ?? OPERATIONS)],
      delegatablePolicyIds: [], issueAuthority: { epics: [], relatedFollowUps: true, maxIssues: options.maxIssues ?? 5, closureReasons: ["completed", "not_planned"] } }, 1, principal);
    assert.ok(enabled.ok, enabled.error ?? "full control");
    return id;
  };
  /** A child of `parent`, optionally opened on `workItemId`. */
  const child = (id: string, parent: string, workItemId?: string) => {
    clock += 1;
    db.createSession({ id, runnerId: "r", workspaceId: "w", agentId: "codex", title: id, useWorktree: false, driver: "codex-app-server", now: clock, config: {}, parentSessionId: parent });
    db.updateSessionStatus(id, "running", clock);
    if (workItemId) {
      const assigned = svc.assignCampaignWorkItem(parent, { workItemId, childSessionId: id });
      assert.ok(assigned.ok, assigned.error ?? "assign");
    }
    return id;
  };
  /** The committed work item `campaign` tracks `issue` with. */
  const item = (campaign: string, key: string, issue = ISSUE) => {
    const planned = svc.recordCampaignPlan(campaign, { items: [{ key, issue: { repository: REPOSITORY, number: issue } }], planComplete: false });
    assert.ok(planned.ok, planned.error ?? "plan");
    const page = db.campaignWorkLedger.page(campaign, { state: "all", limit: 100 }, Date.now());
    assert.ok(page.ok);
    return page.data.items.find((entry) => entry.key === key)!.id;
  };
  const propose = (campaign: string, lineage?: CampaignIssueScopeRequest["lineage"], requestId = `carry-${campaign}-${clock++}`) =>
    svc.proposeCampaignIssueScope(campaign, { requestId, expectedRevision: db.getSession(campaign)!.orchestratorPolicy!.issueScope!.revision,
      additions: [{ repository: REPOSITORY, number: ISSUE }], removals: [], explanation: "Carry the unfinished Fastify refresh over",
      ...(lineage ? { lineage } : {}) });
  /** Approve `decision`: the owner's through Campaign Status, the Orchestrator's through the route its
   * resolve_workflow_decision tool calls, which reads the issue first. */
  const resolve = async (campaign: string, decision: WorkflowDecisionView): Promise<{ ok: boolean; status: number; error?: string; data?: WorkflowDecisionView }> => {
    if (decision.authority === "human") {
      return svc.resolveWorkflowDecision(campaign, campaign, decision.occurrenceId, { outcome: "approve" }, "human", { kind: "human", id: principal.userId }, () => true);
    }
    const resolved = await svc.resolveDescendantRequestWithIssueFacts(campaign, campaign, decision.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve" }, () => true);
    return resolved.ok ? { ok: true, status: resolved.status, data: db.workflowDecisionByOccurrence(decision.occurrenceId)! }
      : { ok: false, status: resolved.status, error: resolved.error };
  };
  const holds = (campaign: string) => db.getSession(campaign)!.orchestratorPolicy!.issueScope!.issueNumbers.includes(ISSUE);
  const commitment = (campaign: string, workItemId: string) => db.campaignWorkLedger.detail(campaign, workItemId, Date.now())!.commitment;
  return { db, svc, hub, principal, state, occurrence, root, child, item, propose, resolve, holds, commitment };
}

/** Yesterday's stuck occurrence holding #5147, and today's occurrence of the same automation. */
function dailyHealth(f: Fixture) {
  const prior = f.root("s_auto_prior", { origin: f.occurrence("auto_daily"), issues: [ISSUE] });
  const priorItem = f.item(prior, "fix:fastify-5.12.9");
  // Its session-only timer never fired: the root is idle with nothing working on the issue.
  f.db.updateSessionStatus(prior, "idle", 100);
  const next = f.root("s_auto_next", { origin: f.occurrence("auto_daily") });
  return { prior, priorItem, next };
}

const code = (result: { ok: boolean; errorDetails?: Record<string, unknown> }) => (assert.equal(result.ok, false), result.errorDetails?.code);

test("#5162 the reported Daily Health case: an accepted existing issue carries over from the stuck occurrence without the owner or a publication", async () => {
  const f = fixture();
  try {
    const { prior, priorItem, next } = dailyHealth(f);
    // Today's investigator finds the same need; the Orchestrator accepts it as the existing issue.
    const investigator = f.child("s_next_security", next);
    const recorded = f.svc.recordCampaignFollowUp(next, { originSessionId: investigator, repository: REPOSITORY, title: "Maintenance: Refresh Fastify to 5.12.9" });
    assert.ok(recorded.ok, recorded.error ?? "record");
    const accepted = f.svc.adjudicateCampaignRecommendation(next, { recommendationId: recorded.data!.id, disposition: "accepted",
      reason: "Same need as the earlier occurrence's #5147", resultingIssue: { repository: REPOSITORY, number: ISSUE }, publicationRequired: false });
    assert.ok(accepted.ok, accepted.error ?? "adjudicate");
    assert.equal(accepted.data!.recommendation.publication, "not_required");
    const nextItem = accepted.data!.workItem!.id;

    // The live behaviour, kept: without lineage the addition is the owner's Scope Approval.
    const unlineaged = await f.propose(next, undefined, "no-lineage");
    assert.ok(unlineaged.ok, unlineaged.error ?? "proposal");
    assert.equal(unlineaged.data!.authority, "human");
    assert.deepEqual((unlineaged.data!.resourceSnapshot as { ownerReview?: unknown }).ownerReview, { cause: "lineage_missing" });

    // With the earlier occurrence named, the server proves the carry-over and the Orchestrator owns it.
    const carried = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(carried.ok, carried.error ?? "carry-over");
    assert.equal(carried.data!.authority, "orchestrator");
    const snapshot = carried.data!.resourceSnapshot as { ownerReview?: unknown; issueAdmission?: unknown; lineage?: unknown };
    assert.equal(snapshot.ownerReview, undefined);
    assert.ok(snapshot.issueAdmission);
    assert.deepEqual(snapshot.lineage, { kind: "prior_occurrence", campaignSessionId: prior });
    const applied = (await f.resolve(next, carried.data!));
    assert.ok(applied.ok, applied.error ?? "apply");
    assert.equal(applied.data!.status, "consumed");

    // Ownership moved in one step: today's scope holds it, yesterday's no longer does.
    assert.equal(f.holds(next), true);
    assert.equal(f.holds(prior), false);
    assert.equal(f.commitment(prior, priorItem), "scope_removed");
    assert.match(f.db.campaignWorkLedger.detail(prior, priorItem, Date.now())!.commitmentRecord.reason ?? "", /Carried over to s_auto_next/);
    assert.equal(f.db.campaignWorkLedger.detail(prior, priorItem, Date.now())!.commitmentRecord.changedBySessionId, next);
    assert.equal(f.commitment(next, nextItem), "committed");
    // The earlier occurrence keeps its human provenance and a current boundary for its other work.
    const priorPolicy = f.db.getSession(prior)!.orchestratorPolicy!;
    assert.equal(priorPolicy.issueScope!.disposition!.bySessionId, next);
    assert.equal(priorPolicy.issueScope!.disposition!.occurrenceId, carried.data!.occurrenceId);
    assert.equal(priorPolicy.issueScope!.authorizedByUserId, f.principal.userId);
    assert.equal(campaignBoundaryCurrent(f.db.getSession(prior)!), true);
    assert.equal(campaignBoundaryCurrent(f.db.getSession(next)!), true);
    // The auditable record of the transfer, read from either side.
    const [audit] = f.db.campaignIssueTransfers(prior);
    assert.deepEqual({ ...audit, transferredAt: 0 }, { occurrenceId: carried.data!.occurrenceId, automationId: "auto_daily", issue: { repository: REPOSITORY, number: ISSUE },
      fromCampaignSessionId: prior, toCampaignSessionId: next, sourceScopeRevision: 2, workItemIds: [priorItem], transferredAt: 0 });
    assert.deepEqual(f.db.campaignIssueTransfers(next).map((row) => row.occurrenceId), [carried.data!.occurrenceId]);
    // Both campaigns' runners store the new scope.
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(f.state.synchronized.includes(prior) && f.state.synchronized.includes(next));
    // No publication was requested for the existing issue.
    assert.equal(f.db.campaignPublicationReservations(next).length, 0);
    // Today's work can now be dispatched; the pending owner approval it replaced is stale.
    f.child("s_next_fixer", next, nextItem);
    assert.equal((await f.resolve(next, unlineaged.data!)).ok, false);
  } finally { f.db.close(); }
});

test("#5162 unrelated automations, non-automated campaigns and later occurrences gain no authority", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    const other = f.root("s_auto_other", { origin: f.occurrence("auto_other") });
    const manual = f.root("s_manual");
    for (const campaign of [other, manual]) {
      assert.equal(code(await f.propose(campaign, { kind: "prior_occurrence", campaignSessionId: prior })), "prior_occurrence_unrelated");
    }
    // A campaign can't name itself, a child, or a session that doesn't exist.
    const investigator = f.child("s_next_investigator", next);
    for (const named of [next, investigator, "s_missing"]) {
      assert.equal(code(await f.propose(next, { kind: "prior_occurrence", campaignSessionId: named })), "prior_occurrence_unrelated");
    }
    // An earlier occurrence never takes work from a later one: the later one holds it now.
    const later = f.root("s_auto_later", { origin: f.occurrence("auto_daily"), issues: [ISSUE + 1] });
    f.db.updateSessionStatus(later, "idle", 500);
    assert.equal(code(await f.svc.proposeCampaignIssueScope(prior, { requestId: "back", expectedRevision: 1, additions: [{ repository: REPOSITORY, number: ISSUE + 1 }],
      removals: [], explanation: "Take it back", lineage: { kind: "prior_occurrence", campaignSessionId: later } })), "prior_occurrence_unrelated");
    assert.equal(f.holds(prior), true);
    assert.equal(f.db.campaignIssueTransfers(prior).length, 0);
  } finally { f.db.close(); }
});

test("#5162 a changed authorization boundary refuses the carry-over, and the owner route stays available", async () => {
  const f = fixture();
  try {
    const prior = f.root("s_auto_prior", { origin: f.occurrence("auto_daily"), issues: [ISSUE] });
    f.item(prior, "fix");
    f.db.updateSessionStatus(prior, "idle", 100);
    // The automation's objective changed between occurrences.
    const changed = f.root("s_auto_changed", { origin: f.occurrence("auto_daily"), objective: `${OBJECTIVE} Also upgrade Node.` });
    assert.equal(code(await f.propose(changed, { kind: "prior_occurrence", campaignSessionId: prior })), "prior_occurrence_not_authorized");
    // A boundary that doesn't delegate scope changes has no authority to carry work over with.
    const narrow = f.root("s_auto_narrow", { origin: f.occurrence("auto_daily"), operations: ["issue_closure", "pr_merge"] });
    assert.equal(code(await f.propose(narrow, { kind: "prior_occurrence", campaignSessionId: prior })), "prior_occurrence_not_authorized");
    // The earlier occurrence's Full Control was revoked.
    const next = f.root("s_auto_next", { origin: f.occurrence("auto_daily") });
    assert.ok(f.svc.setCampaignControl(prior, { mode: "custom" }, f.db.getSession(prior)!.parentControlPolicy!.revision, f.principal).ok);
    assert.equal(code(await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior })), "prior_occurrence_not_authorized");
    // The owner still decides the same addition without lineage.
    const owner = await f.propose(next);
    assert.ok(owner.ok, owner.error ?? "owner route");
    assert.equal(owner.data!.authority, "human");
    // A person's own proposal never carries the lineage.
    const human = await f.svc.proposeCampaignIssueScope(next, { requestId: "human", expectedRevision: 1, additions: [{ repository: REPOSITORY, number: ISSUE }],
      removals: [], explanation: "Owner", lineage: { kind: "prior_occurrence", campaignSessionId: prior } }, () => true, f.principal);
    assert.equal(human.ok, false);
    assert.equal(f.holds(prior), true);
  } finally { f.db.close(); }
});

test("#5162 active ownership in the earlier occurrence refuses the carry-over", async () => {
  const f = fixture();
  try {
    const { prior, priorItem, next } = dailyHealth(f);
    const lineage = { kind: "prior_occurrence" as const, campaignSessionId: prior };
    // The earlier root is in a turn: it may be about to dispatch.
    f.db.updateSessionStatus(prior, "running", 200);
    assert.equal(code(await f.propose(next, lineage)), "prior_occurrence_active");
    f.db.updateSessionStatus(prior, "idle", 201);
    // A live worker holds the earlier occurrence's item.
    const worker = f.child("s_prior_worker", prior, priorItem);
    f.db.updateSessionStatus(prior, "idle", 202);
    assert.equal(code(await f.propose(next, lineage)), "prior_occurrence_active");
    // Stopped but not archived, it can still be resumed.
    f.db.updateSessionStatus(worker, "stopped", 203, { cause: "requested" });
    assert.equal(code(await f.propose(next, lineage)), "prior_occurrence_active");
    // Archived before its runner proved the stop, it may still be running.
    f.db.setSessionArchived(worker, true, 204);
    assert.equal(code(await f.propose(next, lineage)), "prior_occurrence_active");
    // Archived after a confirmed stop (an interrupted occurrence), nothing of it can resume: the
    // carry-over proceeds and abandons the attempt it left open.
    f.svc.onSessionStatus(worker, "stopped");
    assert.equal(f.db.sessionStopProvenance(worker)?.confirmation, "runner_terminal");
    const carried = await f.propose(next, lineage);
    assert.ok(carried.ok, carried.error ?? "interrupted carry-over");
    assert.ok((await f.resolve(next, carried.data!)).ok);
    const detail = f.db.campaignWorkLedger.detail(prior, priorItem, Date.now())!;
    assert.equal(detail.commitment, "scope_removed");
    assert.equal(detail.attempts!.at(-1)!.endReason, "abandoned");
  } finally { f.db.close(); }
});

test("#5162 a live unassigned child, an outstanding request or a third campaign also refuses it", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    const lineage = { kind: "prior_occurrence" as const, campaignSessionId: prior };
    // A live child the ledger can't prove unrelated may be working on it.
    const helper = f.child("s_prior_helper", prior);
    f.db.updateSessionStatus(prior, "idle", 300);
    assert.equal(code(await f.propose(next, lineage)), "prior_occurrence_active");
    f.db.updateSessionStatus(helper, "stopped", 301, { cause: "requested" });
    f.db.setSessionArchived(helper, true, 302);
    // An outstanding request of the earlier root's own, which removing the issue would affect.
    const question = f.svc.createWorkflowDecision(prior, { requestId: "q", resourceKey: "q", resourceSnapshot: { category: "implementation_question",
      question: "Dispatch the Fastify fixer now?", options: [{ optionId: "a", label: "Yes" }, { optionId: "b", label: "No" }] } });
    assert.ok(question.ok, question.error ?? "question");
    assert.equal(code(await f.propose(next, lineage)), "prior_occurrence_active");
    const withdrawn = f.svc.withdrawWorkflowDecision(prior, question.data!.occurrenceId, { reason: "No longer needed" });
    assert.ok(withdrawn.ok, withdrawn.error ?? "withdraw");
    // A stopped earlier root is the interrupted case: it can be carried over from.
    f.db.updateSessionStatus(prior, "stopped", 303, { cause: "requested" });
    // A third active campaign holds the issue too.
    const third = f.root("s_third", { issues: [ISSUE] });
    assert.equal(code(await f.propose(next, lineage)), "other_campaign_scope");
    f.db.updateSessionStatus(third, "stopped", 304, { cause: "requested" });
    const carried = await f.propose(next, lineage);
    assert.ok(carried.ok, carried.error ?? "carry-over");
  } finally { f.db.close(); }
});

test("#5162 the issue must still be open, an issue, unlabeled for a person and within Maximum Issues", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    const lineage = { kind: "prior_occurrence" as const, campaignSessionId: prior };
    f.state.issueState = "closed";
    assert.equal(code(await f.propose(next, lineage)), "issue_not_open");
    f.state.issueState = "open";
    f.state.kind = "pull_request";
    assert.equal(code(await f.propose(next, lineage)), "not_an_issue");
    f.state.kind = "issue";
    f.db.upsertGovernancePolicy({ policyId: "human-security", name: "Security issues", enabled: true, effect: "ask", priority: 1,
      conditions: { issueLabels: ["security"], humanRequired: true }, scope: {} }, Date.now());
    f.state.labels = ["Security"];
    assert.equal(code(await f.propose(next, lineage)), "human_required_label");
    f.state.labels = [];
    // Multiple additions or a removal are not one carry-over.
    assert.equal(code(await f.svc.proposeCampaignIssueScope(next, { requestId: "two", expectedRevision: 1,
      additions: [{ repository: REPOSITORY, number: ISSUE }, { repository: REPOSITORY, number: ISSUE + 1 }], removals: [], explanation: "Two", lineage })),
      "prior_occurrence_not_single");
    const full = f.root("s_auto_full", { origin: f.occurrence("auto_daily"), issues: [1], maxIssues: 1 });
    assert.equal(code(await f.propose(full, lineage)), "capacity_exhausted");
    assert.equal(f.holds(prior), true);
  } finally { f.db.close(); }
});

test("#5162 a change in the earlier occurrence between admission and resolution refuses the transfer and changes nothing", async () => {
  const f = fixture();
  try {
    const { prior, priorItem, next } = dailyHealth(f);
    const lineage = { kind: "prior_occurrence" as const, campaignSessionId: prior };
    const admitted = await f.propose(next, lineage);
    assert.ok(admitted.ok, admitted.error ?? "admit");
    // The earlier occurrence resumed and dispatched a worker before the change was applied.
    f.db.updateSessionStatus(prior, "running", 400);
    f.child("s_prior_late_worker", prior, priorItem);
    f.db.updateSessionStatus(prior, "idle", 401);
    const raced = (await f.resolve(next, admitted.data!));
    assert.equal(raced.ok, false);
    assert.match(raced.error ?? "", /prior_occurrence_active/);
    assert.equal(f.db.workflowDecisionByOccurrence(admitted.data!.occurrenceId)!.status, "revoked");
    assert.equal(f.holds(prior), true);
    assert.equal(f.holds(next), false);
    assert.equal(f.commitment(prior, priorItem), "committed");
    assert.equal(f.db.campaignIssueTransfers(prior).length, 0);
  } finally { f.db.close(); }
});

test("#5162 two later occurrences racing for the same issue: only the first transfer applies", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    const rival = f.root("s_auto_rival", { origin: f.occurrence("auto_daily") });
    const lineage = { kind: "prior_occurrence" as const, campaignSessionId: prior };
    const first = await f.propose(next, lineage);
    const second = await f.propose(rival, lineage);
    assert.ok(first.ok && second.ok, first.error ?? second.error ?? "admit");
    assert.ok((await f.resolve(next, first.data!)).ok);
    const lost = (await f.resolve(rival, second.data!));
    assert.equal(lost.ok, false);
    assert.equal(f.holds(next), true);
    assert.equal(f.holds(rival), false);
    // Proposing again finds it held by the winner, which is busy with it.
    assert.equal(code(await f.propose(rival, lineage)), "prior_occurrence_not_holding");
    assert.equal(f.db.campaignIssueTransfers(prior).length, 1);
  } finally { f.db.close(); }
});

test("#5162 resuming the earlier occurrence cannot take transferred work back on its own authority", async () => {
  const f = fixture();
  try {
    const { prior, priorItem, next } = dailyHealth(f);
    const carried = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(carried.ok && (await f.resolve(next, carried.data!)).ok);
    // The earlier root resumes, finds its timer, and tries to finish the issue.
    f.db.updateSessionStatus(prior, "running", 500);
    for (const lineage of [undefined, { kind: "prior_occurrence" as const, campaignSessionId: next }, { kind: "epic" as const, epic: 1 }]) {
      assert.equal(code(await f.propose(prior, lineage)), "issue_transferred_out");
    }
    // Its released item can't be dispatched, and neither can a fresh one: the issue is out of scope.
    assert.equal(f.svc.assignCampaignWorkItem(prior, { workItemId: priorItem, childSessionId: f.child("s_prior_retry", prior) }).ok, false);
    const fresh = f.item(prior, "fix:again");
    const blocked = f.svc.assignCampaignWorkItem(prior, { workItemId: fresh, childSessionId: f.child("s_prior_retry2", prior) });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error ?? "", /outside this Full Control campaign's issue scope/);
    // That fresh item claims nothing: a later occurrence can still carry the issue on from the one
    // holding it now, without the resumed earlier root counting as a third campaign.
    f.db.updateSessionStatus(next, "idle", 510);
    const later = f.root("s_auto_later", { origin: f.occurrence("auto_daily") });
    const onward = await f.propose(later, { kind: "prior_occurrence", campaignSessionId: next });
    assert.ok(onward.ok, onward.error ?? "onward");
    assert.equal(onward.data!.authority, "orchestrator");
    assert.ok((await f.resolve(later, onward.data!)).ok);
    assert.equal(f.holds(later), true);
    assert.equal(f.holds(next), false);
    // The owner can still decide otherwise from Campaign Status.
    const owner = await f.svc.proposeCampaignIssueScope(prior, { requestId: "owner-back", expectedRevision: f.db.getSession(prior)!.orchestratorPolicy!.issueScope!.revision,
      additions: [{ repository: REPOSITORY, number: ISSUE }], removals: [], explanation: "Owner moves it back" }, () => true, f.principal);
    assert.ok(owner.ok, owner.error ?? "owner");
    assert.equal(owner.data!.authority, "human");
  } finally { f.db.close(); }
});

test("#5162 an earlier occurrence switched to Custom after the transfer holds the issue again through its work", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    const carried = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(carried.ok && (await f.resolve(next, carried.data!)).ok);
    // Its owner switches it to Custom, where no scope check refuses dispatch, and it works the issue.
    f.db.updateSessionStatus(prior, "running", 520);
    assert.ok(f.svc.setCampaignControl(prior, { mode: "custom" }, f.db.getSession(prior)!.parentControlPolicy!.revision, f.principal).ok);
    const fresh = f.item(prior, "fix:custom");
    f.child("s_prior_custom_worker", prior, fresh);
    // A later occurrence can't carry the issue on past that active claim.
    f.db.updateSessionStatus(next, "idle", 530);
    const later = f.root("s_auto_later", { origin: f.occurrence("auto_daily") });
    assert.equal(code(await f.propose(later, { kind: "prior_occurrence", campaignSessionId: next })), "other_campaign_scope");
    assert.equal(f.holds(next), true);
    assert.equal(f.holds(later), false);
  } finally { f.db.close(); }
});

test("#5162 two campaigns holding one issue never both have a live worker on it", async () => {
  const f = fixture();
  try {
    const first = f.root("s_first", { issues: [ISSUE] });
    const second = f.root("s_second", { issues: [ISSUE] });
    const firstItem = f.item(first, "fix");
    const secondItem = f.item(second, "fix");
    const worker = f.child("s_first_worker", first, firstItem);
    const competing = f.svc.assignCampaignWorkItem(second, { workItemId: secondItem, childSessionId: f.child("s_second_worker", second) });
    assert.equal(competing.ok, false);
    assert.match(competing.error ?? "", /another campaign already has a live worker on team\/repo#5147/);
    // The refusal names neither the other campaign nor its worker.
    assert.ok(!competing.error!.includes(first) && !competing.error!.includes(worker));
    // A requested Stop reads `stopped` before the runner confirms it; until then the worker is live.
    assert.ok(f.svc.stop(worker).ok);
    assert.equal(f.db.getSession(worker)!.status, "stopped");
    assert.equal(f.db.hasSessionStopIntent(worker), true);
    assert.equal(f.svc.assignCampaignWorkItem(second, { workItemId: secondItem, childSessionId: "s_second_worker" }).ok, false);
    // The runner's terminal frame confirms it, and the other campaign may dispatch.
    f.svc.onSessionStatus(worker, "stopped");
    assert.equal(f.db.hasSessionStopIntent(worker), false);
    const after = f.svc.assignCampaignWorkItem(second, { workItemId: secondItem, childSessionId: "s_second_worker" });
    assert.ok(after.ok, after.error ?? "assign after");
    // The stopped worker keeps its open attempt, so restarting it is a dispatch and is refused.
    let launched = 0;
    f.hub.sendToRunner = (_runner, message) => { if (message.type === "start_session") launched++; return true; };
    const restarted = f.svc.restart(worker);
    assert.equal(restarted.ok, false);
    assert.equal(restarted.status, 409);
    assert.match(restarted.error ?? "", /another campaign already has a live worker on team\/repo#5147/);
    assert.equal(launched, 0);
    assert.equal(f.db.getSession(worker)!.status, "stopped");
    // So is unarchiving and restarting it.
    f.db.setSessionArchived(worker, true, 700);
    assert.equal(f.svc.unarchiveAndRestart(worker).ok, false);
    assert.equal(launched, 0);
    assert.equal(f.db.getSession(worker)!.archived, true);
    // Once the other campaign's worker ends, nothing competes with the restart.
    f.db.updateSessionStatus("s_second_worker", "completed", 800);
    assert.equal(f.db.campaignWorkLedger.restartCompetition(worker), null);
  } finally { f.db.close(); }
});

test("#5162 a worker its runner's disconnect stopped still holds the issue until the runner proves it ended", async () => {
  const f = fixture();
  try {
    f.db.registerRunner({ runnerId: "r2", hostname: "test2", os: "linux", version: "test", workspaces: [{ id: "w", name: "Repo", path: "/repos/test" }],
      agents: [{ id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", context: { kind: "native" }, available: true }] },
      1, PROTOCOL_VERSION);
    const first = f.root("s_first", { issues: [ISSUE] });
    const second = f.root("s_second", { issues: [ISSUE] });
    const firstItem = f.item(first, "fix");
    const secondItem = f.item(second, "fix");
    // Campaign A's worker runs on its own runner.
    const worker = "s_first_worker";
    f.db.createSession({ id: worker, runnerId: "r2", workspaceId: "w", agentId: "codex", title: worker, useWorktree: false, driver: "codex-app-server",
      now: 1000, config: {}, parentSessionId: first });
    f.db.updateSessionStatus(worker, "running", 1001);
    assert.ok(f.svc.assignCampaignWorkItem(first, { workItemId: firstItem, childSessionId: worker }).ok);
    // That runner drops: the worker reads `stopped`, but nothing proves it ended.
    f.db.markOffline("r2", 1002);
    f.svc.failRunnerSessions("r2");
    assert.equal(f.db.getSession(worker)!.status, "stopped");
    assert.equal(f.db.sessionStopProvenance(worker)?.confirmation, null);
    assert.equal(f.db.hasSessionStopIntent(worker), false);
    const secondWorker = f.child("s_second_worker", second);
    const refused = f.svc.assignCampaignWorkItem(second, { workItemId: secondItem, childSessionId: secondWorker });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.match(refused.error ?? "", /another campaign already has a live worker on team\/repo#5147/);
    // The runner comes back without it: the stop is proven, and campaign B may dispatch.
    f.svc.reconcileRunnerSessions("r2", []);
    assert.equal(f.db.sessionStopProvenance(worker)?.confirmation, "runner_absent");
    const after = f.svc.assignCampaignWorkItem(second, { workItemId: secondItem, childSessionId: secondWorker });
    assert.ok(after.ok, after.error ?? "assign after");
  } finally { f.db.close(); }
});

test("#5162 the Orchestrator applies a carry-over against the issue's labels and state as they read then", async () => {
  const f = fixture();
  try {
    const { prior, priorItem, next } = dailyHealth(f);
    const lineage = { kind: "prior_occurrence" as const, campaignSessionId: prior };
    f.db.upsertGovernancePolicy({ policyId: "human-security", name: "Security issues", enabled: true, effect: "ask", priority: 1,
      conditions: { issueLabels: ["security"], humanRequired: true }, scope: {} }, Date.now());
    const admitted = await f.propose(next, lineage);
    assert.ok(admitted.ok, admitted.error ?? "admit");
    assert.equal(admitted.data!.authority, "orchestrator");
    // Applying it any other way than through the read is refused and decides nothing.
    const unread = f.svc.resolveWorkflowDecision(next, next, admitted.data!.occurrenceId, { outcome: "approve" }, "orchestrator", { kind: "agent", id: next }, () => true);
    assert.equal(unread.ok, false);
    assert.equal(unread.status, 409);
    assert.match(unread.error ?? "", /reads the issue's current state and labels first/);
    assert.equal(f.db.workflowDecisionByOccurrence(admitted.data!.occurrenceId)!.status, "pending");
    // A maintainer labels the issue Security before the Orchestrator applies the change.
    f.state.labels = ["Security"];
    const labeled = await f.resolve(next, admitted.data!);
    assert.equal(labeled.ok, false);
    assert.match(labeled.error ?? "", /Human Required issue label rule now covers this issue/);
    assert.equal(f.db.workflowDecisionByOccurrence(admitted.data!.occurrenceId)!.status, "revoked");
    assert.equal(f.holds(prior), true);
    assert.equal(f.holds(next), false);
    assert.equal(f.commitment(prior, priorItem), "committed");
    assert.equal(f.db.campaignIssueTransfers(prior).length, 0);
    // An issue closed since admission is refused the same way.
    f.state.labels = [];
    const again = await f.propose(next, lineage);
    assert.ok(again.ok, again.error ?? "admit again");
    f.state.issueState = "closed";
    const closed = await f.resolve(next, again.data!);
    assert.equal(closed.ok, false);
    assert.match(closed.error ?? "", /no longer an open issue/);
    assert.equal(f.holds(prior), true);
    assert.equal(f.db.campaignIssueTransfers(prior).length, 0);
  } finally { f.db.close(); }
});

test("#5162 a carry-over read past its commit deadline, or for a caller that has gone, applies nothing", async () => {
  const f = fixture();
  try {
    const { prior, priorItem, next } = dailyHealth(f);
    const admitted = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(admitted.ok, admitted.error ?? "admit");
    const approve = { action: "resolve_workflow_decision" as const, outcome: "approve" as const };
    const unchanged = () => {
      assert.equal(f.db.workflowDecisionByOccurrence(admitted.data!.occurrenceId)!.status, "pending");
      assert.equal(f.holds(prior), true);
      assert.equal(f.holds(next), false);
      assert.equal(f.commitment(prior, priorItem), "committed");
      assert.equal(f.db.campaignIssueTransfers(prior).length, 0);
    };
    // The forge answers, but only after the caller's deadline would have passed.
    const answer = f.hub.requestFromRunner;
    f.hub.requestFromRunner = async (...args) => { await new Promise((resolve) => setTimeout(resolve, 60)); return answer(...args); };
    const late = await f.svc.resolveDescendantRequestWithIssueFacts(next, next, admitted.data!.occurrenceId, approve, () => true, { commitMs: 20 });
    assert.equal(late.ok, false);
    assert.equal(late.status, 409);
    assert.match(late.error ?? "", /took too long.*Nothing changed.*call resolve_descendant_workflow_decision again/);
    unchanged();
    f.hub.requestFromRunner = answer;
    // The caller disconnected while the issue was read.
    const gone = await f.svc.resolveDescendantRequestWithIssueFacts(next, next, admitted.data!.occurrenceId, approve, () => true, { abandoned: () => true });
    assert.equal(gone.ok, false);
    unchanged();
    // The forge answers at once, but the transaction that applies it stalls past the deadline: the
    // deadline is checked again just before COMMIT, so everything rolls back.
    const ledger = f.db.campaignWorkLedger;
    const issueItems = ledger.issueItems.bind(ledger);
    ledger.issueItems = (...args) => { const until = performance.now() + 60; while (performance.now() < until) { /* stall */ } return issueItems(...args); };
    const stalled = await f.svc.resolveDescendantRequestWithIssueFacts(next, next, admitted.data!.occurrenceId, approve, () => true, { commitMs: 30 });
    assert.equal(stalled.ok, false);
    assert.equal(stalled.status, 409);
    assert.match(stalled.error ?? "", /rolled back.*still pending; call resolve_descendant_workflow_decision again/);
    unchanged();
    ledger.issueItems = issueItems;
    // In time, with the caller waiting, it applies.
    assert.ok((await f.resolve(next, admitted.data!)).ok);
    assert.equal(f.holds(next), true);
  } finally { f.db.close(); }
});

test("#5162 a late carry-over attempt never revokes its decision, and says what another request settled", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    const admitted = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(admitted.ok, admitted.error ?? "admit");
    const occurrenceId = admitted.data!.occurrenceId;
    const approve = { action: "resolve_workflow_decision" as const, outcome: "approve" as const };
    // The forge promptly reports the issue closed, then the transaction stalls past the deadline. The
    // refusal it reaches is not decided: the decision stays pending.
    f.state.issueState = "closed";
    const ledger = f.db.campaignWorkLedger;
    const issueItems = ledger.issueItems.bind(ledger);
    ledger.issueItems = (...args) => { const until = performance.now() + 60; while (performance.now() < until) { /* stall */ } return issueItems(...args); };
    const late = await f.svc.resolveDescendantRequestWithIssueFacts(next, next, occurrenceId, approve, () => true, { commitMs: 30 });
    ledger.issueItems = issueItems;
    assert.equal(late.ok, false);
    assert.match(late.error ?? "", /still pending; call resolve_descendant_workflow_decision again/);
    assert.equal(f.db.workflowDecisionByOccurrence(occurrenceId)!.status, "pending");
    assert.equal(f.holds(prior), true);
    // The refusal is reached in time, but the attempt goes late while its revocation runs, before COMMIT
    // (waiting on the write lock, say): the guard is asked inside that transaction too, so it rolls back.
    // The caller leaving is the lateness here, flipped at that exact point, so no clock decides whether
    // the attempt reaches it: past the deadline and gone are the same guard.
    const receipts = f.db as unknown as { revokeUiEvidenceReviewReceipts: (id: string, now: number) => void };
    const revokeReceipts = receipts.revokeUiEvidenceReviewReceipts.bind(f.db);
    let revocationLeft = false;
    receipts.revokeUiEvidenceReviewReceipts = (id, now) => {
      if (id === occurrenceId) revocationLeft = true;
      return revokeReceipts(id, now);
    };
    const lateRevocation = await f.svc.resolveDescendantRequestWithIssueFacts(next, next, occurrenceId, approve, () => true,
      { abandoned: () => revocationLeft });
    receipts.revokeUiEvidenceReviewReceipts = revokeReceipts;
    assert.equal(revocationLeft, true, "the refusal reached its revocation in time");
    assert.equal(lateRevocation.ok, false);
    assert.equal(lateRevocation.status, 409);
    assert.match(lateRevocation.error ?? "", /rolled back.*still pending; call resolve_descendant_workflow_decision again/);
    assert.equal(f.db.workflowDecisionByOccurrence(occurrenceId)!.status, "pending");
    assert.equal(f.holds(prior), true);
    assert.equal(f.holds(next), false);
    // The attempt goes late while the revocation reloads the decision it wrote, the last read before
    // COMMIT (the reload sees it revoked only inside that uncommitted transaction): the guard runs after
    // that read, so this rolls back too.
    const readDecision = f.db.workflowDecisionByOccurrence.bind(f.db);
    let reloadLeft = false;
    f.db.workflowDecisionByOccurrence = (id) => {
      const read = readDecision(id);
      if (id === occurrenceId && read?.status === "revoked") reloadLeft = true;
      return read;
    };
    const lateReload = await f.svc.resolveDescendantRequestWithIssueFacts(next, next, occurrenceId, approve, () => true,
      { abandoned: () => reloadLeft });
    f.db.workflowDecisionByOccurrence = readDecision;
    assert.equal(reloadLeft, true, "the revocation reached its final reload in time");
    assert.equal(lateReload.ok, false);
    assert.equal(lateReload.status, 409);
    assert.match(lateReload.error ?? "", /rolled back.*still pending; call resolve_descendant_workflow_decision again/);
    assert.equal(f.db.workflowDecisionByOccurrence(occurrenceId)!.status, "pending");
    assert.equal(f.holds(prior), true);
    assert.equal(f.holds(next), false);
    // The issue reopens, and a retry in time applies the same occurrence.
    f.state.issueState = "open";
    assert.ok((await f.resolve(next, admitted.data!)).ok);
    assert.equal(f.db.workflowDecisionByOccurrence(occurrenceId)!.status, "consumed");
    assert.equal(f.holds(next), true);

    // Two requests apply one occurrence: the first waits on the forge while the second applies it.
    f.db.updateSessionStatus(next, "idle", 700);
    const later = f.root("s_auto_later", { origin: f.occurrence("auto_daily") });
    const onward = await f.propose(later, { kind: "prior_occurrence", campaignSessionId: next });
    assert.ok(onward.ok, onward.error ?? "onward");
    const answer = f.hub.requestFromRunner;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    f.hub.requestFromRunner = async (...args) => { if (calls++ === 0) await held; return answer(...args); };
    const first = f.svc.resolveDescendantRequestWithIssueFacts(later, later, onward.data!.occurrenceId, approve, () => true, { commitMs: 20 });
    assert.ok((await f.resolve(later, onward.data!)).ok);
    await new Promise((resolve) => setTimeout(resolve, 30));
    release();
    const overtaken = await first;
    f.hub.requestFromRunner = answer;
    assert.equal(overtaken.ok, false);
    assert.match(overtaken.error ?? "", /this attempt applied nothing\. The decision is now consumed; read it with get_workflow_decision/);
    assert.equal(f.db.workflowDecisionByOccurrence(onward.data!.occurrenceId)!.status, "consumed");
    assert.equal(f.holds(later), true);
  } finally { f.db.close(); }
});

test("#5162 a Human Required label rule enabled after admission refuses the transfer at resolution", async () => {
  const f = fixture();
  try {
    const { prior, priorItem, next } = dailyHealth(f);
    f.state.labels = ["Security", "dependencies", "Security"];
    const admitted = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(admitted.ok, admitted.error ?? "admit");
    assert.equal(admitted.data!.authority, "orchestrator");
    const admission = (admitted.data!.resourceSnapshot as { issueAdmission?: { checkedLabels?: string[] } }).issueAdmission;
    assert.deepEqual(admission?.checkedLabels, ["Security", "dependencies"], "the labels the floors read, bound into the admission");
    // The owner makes security issues theirs before the Orchestrator applies the change.
    f.db.upsertGovernancePolicy({ policyId: "human-security", name: "Security issues", enabled: true, effect: "ask", priority: 1,
      conditions: { issueLabels: ["security"], humanRequired: true }, scope: {} }, Date.now());
    const refused = (await f.resolve(next, admitted.data!));
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /Human Required issue label rule now covers this issue/);
    assert.equal(f.db.workflowDecisionByOccurrence(admitted.data!.occurrenceId)!.status, "revoked");
    assert.equal(f.holds(prior), true);
    assert.equal(f.holds(next), false);
    assert.equal(f.commitment(prior, priorItem), "committed");
    assert.equal(f.db.campaignIssueTransfers(prior).length, 0);
  } finally { f.db.close(); }
});

test("#5162 deleting the later occurrence keeps the earlier one's transfer record", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    const carried = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(carried.ok && (await f.resolve(next, carried.data!)).ok);
    assert.ok(f.svc.delete(next).ok);
    assert.equal(f.db.getSession(next), null);
    assert.deepEqual(f.db.campaignIssueTransferredOut(prior, REPOSITORY, ISSUE), { toCampaignSessionId: next, occurrenceId: carried.data!.occurrenceId });
    f.db.updateSessionStatus(prior, "running", 900);
    assert.equal(code(await f.propose(prior, undefined)), "issue_transferred_out");
  } finally { f.db.close(); }
});

test("#5162 a carry-over leaves the earlier occurrence's approved closure of another issue executable", async () => {
  const f = fixture();
  try {
    const prior = f.root("s_auto_prior", { origin: f.occurrence("auto_daily"), issues: [7, ISSUE] });
    f.item(prior, "fix:fastify-5.12.9");
    f.db.updateSessionStatus(prior, "idle", 100);
    const next = f.root("s_auto_next", { origin: f.occurrence("auto_daily") });
    const before = f.db.getSession(prior)!.orchestratorPolicy!.issueScope!.revision;
    const carried = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.ok(carried.ok && (await f.resolve(next, carried.data!)).ok);
    const after = f.db.getSession(prior)!.orchestratorPolicy!.issueScope!.revision;
    assert.equal(after, before + 1);
    // A closure of #7 bound to the earlier revision names the same authority; one of the carried issue doesn't.
    assert.equal(f.db.issueScopeUnchangedFor(prior, REPOSITORY, 7, before, after), true);
    assert.equal(f.db.issueScopeUnchangedFor(prior, REPOSITORY, ISSUE, before, after), false);
    assert.equal(f.db.issueScopeUnchangedFor(prior, "other/repo", 7, before, after), false);
    // The destination's revision is its own consumed scope decision, which added the carried issue.
    assert.equal(f.db.issueScopeUnchangedFor(next, REPOSITORY, ISSUE, 1, 2), false);
  } finally { f.db.close(); }
});

test("#5162 every scope participant's runner must read the lineage", async () => {
  const f = fixture();
  try {
    const { prior, next } = dailyHealth(f);
    f.db.registerRunner({ runnerId: "r", hostname: "test", os: "linux", version: "test", workspaces: [{ id: "w", name: "Repo", path: "/repos/test" }],
      agents: [{ id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", context: { kind: "native" }, available: true }] },
      1, RUNNER_CAPABILITY_MIN_PROTOCOL.priorOccurrenceScopeLineage - 1);
    const refused = await f.propose(next, { kind: "prior_occurrence", campaignSessionId: prior });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /carrying work over from an earlier occurrence/);
    assert.equal(f.holds(prior), true);
  } finally { f.db.close(); }
});
