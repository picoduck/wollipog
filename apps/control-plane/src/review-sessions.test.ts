import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, REVIEW_SESSION_BRIEF_LIMIT_BYTES, REVIEW_SESSION_OUTPUT_LIMIT_BYTES,
  planReviewRound, REVIEW_EQUIVALENCE_OUTPUT, REVIEW_ROUND_REFUSALS,
  type CampaignBudgetAuthority,
  type ReviewAttemptRound, type ReviewAttemptVerdictView, type ReviewReportFinding, type ReviewRunHistory,
  type ReviewSessionCapability, type ReviewSessionRequest, type RunnerMetadata, type StartSessionMessage,
  type ReviewSnapshotFailure,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { ReviewSessions } from "./review-sessions.js";
import { Hub } from "./hub.js";
import { SessionPromptOutbox } from "./session-prompt-outbox.js";
import { SessionsService } from "./sessions.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";

const HEAD = "a".repeat(40);
const CAPABILITY: ReviewSessionCapability = {
  questionPreservation: true,
  reviewers: [{ harness: "codex", agentId: "codex" }, { harness: "claude-code", agentId: "claude" }],
};
const request = (extra: Partial<ReviewSessionRequest> = {}): ReviewSessionRequest => ({
  pullRequest: { repository: "picoduck/wollipog", number: 3368 }, headSha: HEAD, brief: "Intent and acceptance criteria.", ...extra,
});

function harness(options: {
  protocol?: number;
  reviewSession?: ReviewSessionCapability | null;
  driver?: "claude-code" | "codex-app-server" | "pi";
  campaign?: boolean;
  configuration?: boolean;
  delegatedMerge?: boolean;
  reviewPolicy?: Partial<import("@wollipog/protocol").OrchestratorReviewPolicy>;
} = {}) {
  const db = ControlPlaneDb.open(":memory:");
  const identity = db.localIdentityContext();
  const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
    workspaces: [{ id: "w", name: "Repo", path: "/repo" }],
    agents: [
      { id: "claude", name: "Claude", command: "claude", args: [], env: {}, driver: "claude-code", available: true },
      { id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", available: true },
      { id: "pi", name: "Pi", command: "pi", args: [], env: {}, driver: "pi", available: true },
    ],
    runtime: { dataDir: "/runner", worktreeRoot: "/runner/worktrees", maxConcurrentSessions: 4,
      ...(options.reviewSession === null ? {} : { reviewSession: options.reviewSession ?? { ...CAPABILITY, ...(options.configuration ? { configuration: true as const } : {}) } }) } };
  db.registerRunner(metadata, 1, options.protocol ?? PROTOCOL_VERSION);
  if (options.configuration || options.campaign) {
    for (const agent of metadata.agents.filter((agent) => agent.id !== "pi")) {
      agent.capabilities = { models: [{ id: agent.id === "claude" ? "claude-opus-5-5" : "gpt-6.1-sol", default: true }],
        effortLevels: ["high"], slashCommands: [], supportsImages: false, supportsApprovals: true,
        permissionModes: [agent.id === "claude" ? "dontAsk" : "read-only"] };
    }
    db.registerRunner(metadata, 1, options.protocol ?? PROTOCOL_VERSION);
  }
  if (options.campaign) {
    db.setUsageRateTable(new Map(["claude-opus-5-5", "gpt-6.1-sol"].map((model) => [model,
      { inputCostPerToken: 0.000001, outputCostPerToken: 0.000001, cacheReadCostPerToken: 0.000001, cacheCreationCostPerToken: 0.000001 }])));
    const policy = resolveOrchestratorCampaignPolicy({ ...DEFAULT_ORCHESTRATOR_DEFAULTS, behavior: { ...DEFAULT_ORCHESTRATOR_DEFAULTS.behavior, ...options.reviewPolicy } }, "system_default");
    policy.issueScope = { repository: "picoduck/wollipog", issueNumbers: [3371], revision: 1,
      authorizedByUserId: identity.userId, authorizedAt: 1 };
    policy.issueNumbers = [3371];
    db.createSession({ id: "root", runnerId: "r", workspaceId: "w", agentId: "claude", title: "Campaign", useWorktree: false,
      driver: "claude-code", config: { model: "claude-opus-5-5" }, now: 2, role: "orchestrator", orchestratorPolicy: policy,
      parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY,
        ...(options.delegatedMerge ? { pr_merge: "orchestrator" as const } : {}) } },
      scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } } });
    db.updateSessionStatus("root", "running", 3);
  }
  const driver = options.driver ?? "claude-code";
  const make = (id: string) => {
    db.createSession({ id, runnerId: "r", workspaceId: "w", agentId: driver === "claude-code" ? "claude" : driver === "pi" ? "pi" : "codex",
      title: id, useWorktree: true, creationActor: "human",
      scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } },
      driver, config: options.campaign ? { model: driver === "claude-code" ? "claude-opus-5-5" : "gpt-6.1-sol" } : {}, now: 2,
      ...(options.campaign ? { parentSessionId: "root" } : {}) });
    db.updateSessionStatus(id, "running", 3);
  };
  make("s1");
  make("s2");
  const hub = new Hub(db);
  let online = true;
  hub.isRunnerOnline = () => online;
  hub.sessionChangedById = () => {};
  const sent: Array<{ type: string } & Record<string, unknown>> = [];
  let deliver = true;
  hub.sendToRunner = (_, message) => { if (deliver) sent.push(message as { type: string }); return deliver; };
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
  const starts = () => sent.filter((message): message is StartSessionMessage & Record<string, unknown> => message.type === "start_session");
  const enableCampaign = (extra: Partial<CampaignBudgetAuthority> = {}) => {
    const result = svc.setCampaignControl("root", { mode: "full_control", objective: "Implement #3371",
      operations: ["implementation_question"], delegatablePolicyIds: [],
      budgetAuthority: { version: 1, accounting: "managed_workers_only", unpriced: "stop", costUsd: 140, toolCalls: 140, concurrency: 4, ...extra } },
    1, { ...identity, kind: "human", actorId: identity.userId });
    assert.ok(result.ok, result.error ?? "campaign authorization refused");
    sent.length = 0;
  };
  return { db, svc, hub, sent, starts, metadata, enableCampaign, setOnline: (value: boolean) => { online = value; },
    setDeliver: (value: boolean) => { deliver = value; } };
}

const EMPTY_HISTORY: ReviewRunHistory = {
  epoch: 0, lastValid: null, lastAttempt: null, validRounds: 0, consumedInLastRound: 0, roundBudget: 4, attemptsPerRound: 2,
};
const BASE = "b".repeat(40);
const ROUND: ReviewAttemptRound = { epoch: 1, round: 1, attempt: 1, mode: "full", baseSha: BASE, scopeFiles: ["src/a.ts"] };
const BLOCKER: ReviewReportFinding = {
  severity: "high", blocking: true, file: "src/a.ts", line: 3, title: "Wrong", scenario: "s", evidence: "e", verify: "v",
};
const VALID: ReviewAttemptVerdictView = { valid: true, consumed: true, effectiveVote: "DOWNVOTE", failureClass: null, validationErrors: [] };

function mergeSnapshot(reviewSessionId?: string) {
  return { category: "pr_merge" as const, repository: request().pullRequest.repository,
    pullRequest: request().pullRequest.number, headSha: HEAD, reviewResult: "merge" as const,
    ...(reviewSessionId === undefined ? {} : { reviewSessionId }),
    requiredChecks: { headSha: HEAD, status: "passed" as const, checkedAt: 10,
      checks: [{ name: "required", state: "passed" as const }] } };
}

async function armCitedMerge(h: ReturnType<typeof harness>) {
  evidenceAttempt(h, "upvote");
  const snapshot = mergeSnapshot("upvote");
  const created = h.svc.createWorkflowDecision("s1", { requestId: "cited-arm", resourceKey: "merge", resourceSnapshot: snapshot });
  assert.ok(created.data, created.error ?? "refused");
  const approved = created.data.authority === "orchestrator"
    ? h.svc.resolveDescendantRequest("root", "s1", created.data.occurrenceId,
        { action: "resolve_workflow_decision", outcome: "approve" }, () => true)
    : h.svc.approve("s1", created.data.occurrenceId, "approve");
  assert.ok(approved.ok, approved.error ?? "approval refused");
  const command = `gh pr merge https://github.com/${snapshot.repository}/pull/${snapshot.pullRequest} --squash --match-head-commit ${HEAD}`;
  h.hub.requestFromRunner = async (_runner, requestId) => ({ type: "github_merge_preflight_result", requestId,
    sessionId: "s1", ok: true, check: { checkedAt: 10, closures: [] } });
  const armed = await h.svc.consumeWorkflowDecision("s1", created.data.occurrenceId, { resourceSnapshot: snapshot,
    action: { kind: "pr_merge_enqueue", command } });
  assert.ok(armed.data?.actionAdmission, armed.error ?? "not armed");
  assert.equal(armed.data.reviewEvidence?.status, "verified");
  return { snapshot, command, occurrenceId: created.data.occurrenceId };
}

test("correlated authorization rechecks a cited upvote immediately before allowing the command", async () => {
  for (const newer of ["none", "invalid", "downvote", "downgrade"] as const) {
    const h = harness({ campaign: true });
    try {
      const armed = await armCitedMerge(h);
      if (newer === "invalid") evidenceAttempt(h, "retry", { invalid: true });
      if (newer === "downvote") evidenceAttempt(h, "later-vote", { vote: "DOWNVOTE" });
      if (newer === "downgrade") h.db.registerRunner(h.metadata, 30, 242);
      h.svc.onSessionEvent("s1", { kind: "permission_request", requestId: "exact-enqueue", title: "Enqueue PR",
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
        context: { toolName: "Bash", input: armed.command } });
      assert.equal(h.db.workflowDecisionByOccurrence(armed.occurrenceId)?.status,
        newer === "downvote" || newer === "downgrade" ? "revoked" : "consumed", newer);
    } finally { h.db.close(); }
  }
});

test("record-only reconciliation preserves an already-authorized merge after a later vote or runner downgrade", async () => {
  for (const later of ["vote", "downgrade"] as const) {
    const h = harness({ campaign: true });
    try {
      const armed = await armCitedMerge(h);
      if (later === "vote") evidenceAttempt(h, "later-vote", { vote: "DOWNVOTE" });
      else h.db.registerRunner(h.metadata, 30, 242);
      let merged = false;
      h.hub.requestFromRunner = async (_runner, requestId) => ({ type: "workflow_action_reconciliation_result", requestId,
        sessionId: "s1", occurrenceId: armed.occurrenceId, accepted: merged,
        commandDigest: createHash("sha256").update(armed.command).digest("hex"), forgeHeadSha: HEAD });
      const pending = await h.svc.reconcileWorkflowDecision("s1", armed.occurrenceId, { resourceSnapshot: armed.snapshot });
      assert.equal(pending.status, 409, "an enqueued or unproven action is never recorded as consumed");
      assert.equal(h.db.workflowDecisionByOccurrence(armed.occurrenceId)?.status, "approved");
      merged = true;
      const recorded = await h.svc.reconcileWorkflowDecision("s1", armed.occurrenceId, { resourceSnapshot: armed.snapshot });
      assert.equal(recorded.data?.status, "consumed", recorded.error ?? "recording failed");
      assert.equal((await h.svc.reconcileWorkflowDecision("s1", armed.occurrenceId, { resourceSnapshot: armed.snapshot })).status, 409);
      assert.equal(h.svc.workflowDecision("s1", armed.occurrenceId).data?.reviewEvidence?.status, "refused",
        "current evidence remains refused even though the past successful action is recorded");
    } finally { h.db.close(); }
  }
});

test("lifecycle settlement records a landed cited merge after a newer vote, but leaves an unproven action revoked", async () => {
  for (const lifecycle of ["stop", "restart"] as const) for (const merged of [false, true]) {
    const h = harness({ campaign: true, delegatedMerge: true });
    try {
      const armed = await armCitedMerge(h);
      evidenceAttempt(h, "later-vote", { vote: "DOWNVOTE" });
      h.hub.requestFromRunner = async (_runner, requestId) => ({ type: "workflow_action_reconciliation_result", requestId,
        sessionId: "s1", occurrenceId: armed.occurrenceId, accepted: merged,
        commandDigest: createHash("sha256").update(armed.command).digest("hex"), forgeHeadSha: HEAD });
      assert.ok(h.svc[lifecycle]("s1").ok);
      for (let attempt = 0; attempt < 20; attempt++) await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(h.db.workflowDecisionByOccurrence(armed.occurrenceId)?.status, merged ? "consumed" : "revoked", `${lifecycle}/${merged}`);
    } finally { h.db.close(); }
  }
});

/** Insert and deliver a runner-owned attempt, including cases the admission planner would
 * normally refuse, to exercise verification independently of admission. */
function evidenceAttempt(h: ReturnType<typeof harness>, id: string, options: {
  requester?: string; head?: string; pr?: number; state?: "requested" | "running" | "completed" | "failed" | "cancelled";
  vote?: "UPVOTE" | "DOWNVOTE"; invalid?: boolean;
} = {}) {
  const head = options.head ?? HEAD;
  const state = options.state ?? "completed";
  h.db.reviewSessions.record({ reviewSessionId: id, requesterSessionId: options.requester ?? "s1", runnerId: "r",
    pullRequest: { ...request().pullRequest, number: options.pr ?? request().pullRequest.number }, headSha: head, reviewer: "codex" }, 10);
  if (state !== "requested") h.db.reviewSessions.accept("r", { type: "review_session_update", sessionId: id, state,
    round: ROUND, ...(state === "completed" ? { output: options.invalid ? "{}" : report(head, {
      vote: options.vote ?? "UPVOTE", findings: options.vote === "DOWNVOTE" ? [BLOCKER] : [],
    }), verdict: VALID } : {}) }, 11);
}

test("merge citations expose server-verified evidence without approving or consuming the decision", () => {
  const h = harness({ campaign: true });
  try {
    evidenceAttempt(h, "upvote");
    const result = h.svc.createWorkflowDecision("s1", { requestId: "cited", resourceKey: "merge", resourceSnapshot: mergeSnapshot("upvote") });
    assert.ok(result.data, result.error ?? "refused");
    assert.equal(result.data.status, "pending");
    assert.equal(result.data.actionAdmission, undefined);
    assert.deepEqual(result.data.reviewEvidence, { status: "verified", reviewSessionId: "upvote", requesterSessionId: "s1",
      repository: request().pullRequest.repository, pullRequest: request().pullRequest.number, headSha: HEAD, vote: "UPVOTE",
      reviewer: "codex", epoch: 1, round: 1, attempt: 1, completedAt: 11 });
    assert.deepEqual(h.svc.workflowDecision("s1", result.data.occurrenceId).data?.reviewEvidence, result.data.reviewEvidence);
    assert.deepEqual(h.svc.workflowDecisions("s1", undefined, 10).data?.decisions[0]?.reviewEvidence, result.data.reviewEvidence);
    assert.equal(h.svc.workflowDecision("s2", result.data.occurrenceId).status, 404);
    const mixedCase = { ...mergeSnapshot("upvote"), repository: request().pullRequest.repository.toUpperCase() };
    assert.ok(h.svc.createWorkflowDecision("s1", { requestId: "case", resourceKey: "case", resourceSnapshot: mixedCase }).ok);
  } finally { h.db.close(); }
});

test("merge citations reject missing, foreign, wrong-PR, wrong-head and non-upvoting attempts with reasons", () => {
  for (const [id, options, reason] of [
    ["missing", null, /does not exist/u],
    ["foreign", { requester: "s2" }, /another requester/u],
    ["other-pr", { pr: 99 }, /another pull request/u],
    ["other-head", { head: "c".repeat(40) }, /not decision head/u],
    ["downvote", { vote: "DOWNVOTE" }, /no valid UPVOTE/u],
    ["invalid", { invalid: true }, /no valid UPVOTE/u],
    ["cancelled", { state: "cancelled" }, /cancelled.*no valid UPVOTE/u],
    ["failed", { state: "failed" }, /failed.*no valid UPVOTE/u],
    ["running", { state: "running" }, /running.*no valid UPVOTE/u],
    ["requested", { state: "requested" }, /requested.*no valid UPVOTE/u],
  ] as const) {
    const h = harness({ campaign: true });
    try {
      if (options) evidenceAttempt(h, id, options);
      const result = h.svc.createWorkflowDecision("s1", { requestId: id, resourceKey: "merge", resourceSnapshot: mergeSnapshot(id) });
      assert.equal(result.status, 409, id);
      assert.match(result.error!, reason);
      assert.match(result.error!, /review session/u);
      assert.equal(h.svc.workflowDecisions("s1", undefined, 10).data?.decisions.length, 0);
    } finally { h.db.close(); }
  }
});

test("only a newer valid vote supersedes a citation, on either the same or another head", () => {
  for (const head of [HEAD, "c".repeat(40)]) for (const vote of ["UPVOTE", "DOWNVOTE"] as const) {
    const h = harness({ campaign: true });
    try {
      evidenceAttempt(h, "upvote");
      evidenceAttempt(h, "new-vote", { head, vote });
      const result = h.svc.createWorkflowDecision("s1", { requestId: "stale", resourceKey: "merge", resourceSnapshot: mergeSnapshot("upvote") });
      assert.equal(result.status, 409);
      assert.match(result.error!, new RegExp(`superseded by valid review new-vote at head ${head}`, "u"));
    } finally { h.db.close(); }
  }
  for (const state of ["cancelled", "failed", "running", "requested", "invalid"] as const) {
    const h = harness({ campaign: true });
    try {
      evidenceAttempt(h, "upvote");
      evidenceAttempt(h, "retry", { head: "c".repeat(40), ...(state === "invalid" ? { invalid: true } : { state }) });
      const result = h.svc.createWorkflowDecision("s1", { requestId: "preserved", resourceKey: "merge", resourceSnapshot: mergeSnapshot("upvote") });
      assert.ok(result.ok, `${state}: ${result.error}`);
      assert.equal(result.data?.reviewEvidence?.status, "verified");
    } finally { h.db.close(); }
  }
});

test("a newer vote revokes a cited decision at approval and consumption and updates its view", async () => {
  for (const stage of ["approval", "consume"] as const) {
    const h = harness({ campaign: true });
    try {
      evidenceAttempt(h, "upvote");
      const snapshot = mergeSnapshot("upvote");
      const created = h.svc.createWorkflowDecision("s1", { requestId: stage, resourceKey: "merge", resourceSnapshot: snapshot });
      assert.ok(created.data, created.error ?? "refused");
      if (stage === "consume") assert.ok(h.svc.approve("s1", created.data.occurrenceId, "approve").ok);
      evidenceAttempt(h, "new-downvote", { vote: "DOWNVOTE" });
      const result = stage === "approval" ? h.svc.approve("s1", created.data.occurrenceId, "approve")
        : await h.svc.consumeWorkflowDecision("s1", created.data.occurrenceId, { resourceSnapshot: snapshot });
      assert.equal(result.status, 409);
      assert.match(result.error!, /superseded by valid review new-downvote/u);
      const view = h.svc.workflowDecision("s1", created.data.occurrenceId).data!;
      assert.equal(view.status, "revoked");
      assert.equal(view.reviewEvidence?.status, "refused");
    } finally { h.db.close(); }
  }
});

test("citation verification survives control-plane reconstruction, reconnect, and a failed restart attempt", () => {
  const h = harness({ campaign: true });
  try {
    evidenceAttempt(h, "upvote");
    const snapshot = mergeSnapshot("upvote");
    const created = h.svc.createWorkflowDecision("s1", { requestId: "durable", resourceKey: "merge", resourceSnapshot: snapshot });
    assert.ok(created.data, created.error ?? "refused");
    h.setOnline(false);
    evidenceAttempt(h, "interrupted", { state: "running", head: "c".repeat(40) });
    h.db.reviewSessions.abandon("interrupted", "the runner restarted", 20);
    h.setOnline(true);
    h.db.registerRunner(h.metadata, 30, PROTOCOL_VERSION);
    const reconstructed = new SessionsService(h.db, h.hub, { info() {}, warn() {}, error() {} });
    assert.equal(reconstructed.workflowDecision("s1", created.data.occurrenceId).data?.reviewEvidence?.status, "verified");
    assert.ok(reconstructed.approve("s1", created.data.occurrenceId, "approve").ok);
  } finally { h.db.close(); }
});

test("a citation is rechecked after an asynchronous merge preflight, before action arming", async () => {
  const h = harness({ campaign: true });
  try {
    evidenceAttempt(h, "upvote");
    const snapshot = mergeSnapshot("upvote");
    const created = h.svc.createWorkflowDecision("s1", { requestId: "arm", resourceKey: "merge", resourceSnapshot: snapshot });
    assert.ok(created.data, created.error ?? "refused");
    assert.ok(h.svc.approve("s1", created.data.occurrenceId, "approve").ok);
    h.hub.requestFromRunner = async (_runner, requestId) => {
      evidenceAttempt(h, "during-preflight", { vote: "DOWNVOTE" });
      return { type: "github_merge_preflight_result", requestId, sessionId: "s1", ok: true,
        check: { checkedAt: 10, closures: [] } };
    };
    const consumed = await h.svc.consumeWorkflowDecision("s1", created.data.occurrenceId, { resourceSnapshot: snapshot,
      action: { kind: "pr_merge_enqueue", command: `gh pr merge https://github.com/${snapshot.repository}/pull/${snapshot.pullRequest} --squash --match-head-commit ${HEAD}` } });
    assert.equal(consumed.status, 409);
    assert.match(consumed.error!, /superseded by valid review during-preflight/u);
    assert.equal(h.svc.workflowDecision("s1", created.data.occurrenceId).data?.actionAdmission, undefined);
  } finally { h.db.close(); }
});

test("mixed-version runners refuse citations and downgrade invalidates an approved cited grant; uncited stays compatible", async () => {
  const h = harness({ campaign: true });
  try {
    evidenceAttempt(h, "upvote");
    const snapshot = mergeSnapshot("upvote");
    const created = h.svc.createWorkflowDecision("s1", { requestId: "current", resourceKey: "merge", resourceSnapshot: snapshot });
    assert.ok(created.data, created.error ?? "refused");
    assert.ok(h.svc.approve("s1", created.data.occurrenceId, "approve").ok);
    h.db.registerRunner(h.metadata, 30, 242);
    const old = h.svc.createWorkflowDecision("s1", { requestId: "old", resourceKey: "old", resourceSnapshot: snapshot });
    assert.equal(old.status, 409);
    assert.match(old.error!, /upgrade and reconnect.*review session/u);
    const consumed = await h.svc.consumeWorkflowDecision("s1", created.data.occurrenceId, { resourceSnapshot: snapshot });
    assert.equal(consumed.status, 409);
    assert.match(consumed.error!, /compatible runner/u);
    assert.ok(h.svc.createWorkflowDecision("s1", { requestId: "uncited", resourceKey: "uncited", resourceSnapshot: mergeSnapshot() }).ok);
  } finally { h.db.close(); }
});

/** A contract-conforming report of `ROUND` at `head`. */
function report(head = HEAD, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 2, reviewed_head: head, vote: "DOWNVOTE", summary: "one blocker", findings: [BLOCKER],
    examined_changed_files: ["src/a.ts"], not_examined_changed_files: [], context_files_examined: [], commands_run: [],
    verification_requests: [], ...extra,
  });
}

function requested(h: ReturnType<typeof harness>, sessionId = "s1") {
  const result = h.svc.requestReviewSession(sessionId, request());
  assert.ok(result.ok && result.data, result.error ?? "request refused");
  return result.data;
}

test("contributor requests refuse old peers and missing capability without launching", () => {
  for (const options of [{ protocol: 362, reviewSession: { ...CAPABILITY, contributorReviews: true as const } }, {}]) {
    const h = harness(options);
    try {
      assert.match(h.svc.requestReviewSession("s1", request({ mode: "contributor" })).error!, /does not support contributor/u);
      assert.equal(h.starts().length, 0);
    } finally { h.db.close(); }
  }
});

test("contributor review refuses an ad-hoc checkout even when the runner supports it", () => {
  const h = harness({ reviewSession: { ...CAPABILITY, contributorReviews: true } });
  try {
    h.db.raw().prepare("UPDATE sessions SET workspace_id=NULL WHERE id='s1'").run();
    assert.match(h.svc.requestReviewSession("s1", request({ mode: "contributor" })).error!, /registered project workspace/u);
    assert.equal(h.starts().length, 0);
  } finally { h.db.close(); }
});

test("explicit contributor reviewer preserves model, effort, isolation and budget admission", () => {
  const h = harness({ configuration: true, reviewSession: { ...CAPABILITY, configuration: true, contributorReviews: true } });
  const selected = request({ mode: "contributor", reviewer: { harness: "codex", model: "gpt-6.1-sol", effort: "high" } });
  try {
    const result = h.svc.requestReviewSession("s1", selected);
    assert.ok(result.ok, result.error ?? "review refused");
    const start = h.starts().at(-1)!;
    assert.equal(start.spec.agentId, "codex");
    assert.equal(start.spec.config?.model, "gpt-6.1-sol");
    assert.equal(start.spec.config?.effort, "high");
    assert.equal(start.spec.config?.permissionMode, "read-only");
    assert.equal(start.spec.review?.mode, "contributor");
    assert.match(h.svc.requestReviewSession("s2", { ...selected, reviewer: { ...selected.reviewer!, model: "missing" } }).error!, /unavailable/u);
    assert.equal(h.starts().length, 1);
  } finally { h.db.close(); }
});

test("contributor reviews select Claude explicitly and cannot bypass exhausted cost ceilings or same-family consent", () => {
  const h = harness({ driver: "codex-app-server", configuration: true,
    reviewSession: { ...CAPABILITY, configuration: true, contributorReviews: true } });
  try {
    const selected = request({ mode: "contributor", reviewer: { harness: "claude-code", model: "claude-opus-5-5", effort: "high" } });
    h.db.updateSessionCostBudget("s1", 1, 4);
    h.db.addSessionUsage("s1", { costUsd: 1 }, 5);
    assert.match(h.svc.requestReviewSession("s1", selected).error!, /no cost budget left/u);
    assert.equal(h.starts().length, 0);
    assert.ok(h.svc.requestReviewSession("s2", selected).ok);
    assert.equal(h.starts().at(-1)?.spec.agentId, "claude");
    assert.equal(h.starts().at(-1)?.spec.config?.permissionMode, "dontAsk");
    assert.match(h.svc.requestReviewSession("s1", request({ mode: "contributor",
      reviewer: { harness: "codex", model: "gpt-6.1-sol", effort: "high" } })).error!, /same.*family/u);
  } finally { h.db.close(); }
});

test("a session requests a review session: a typed reviewer of the other family, launched read-only for its exact head", () => {
  const h = harness();
  try {
    const result = h.svc.requestReviewSession("s1", request());
    assert.ok(result.ok && result.data, result.error ?? "request refused");
    assert.equal(result.status, 201);
    const view = result.data;
    assert.deepEqual({ requester: view.requesterSessionId, reviewer: view.reviewer, state: view.state, terminal: view.terminal,
      validated: view.validated, output: view.output }, {
      requester: "s1", reviewer: "codex", state: "requested", terminal: false, validated: false, output: null,
    });
    const [start] = h.starts();
    assert.ok(start, "the review session's launch was sent");
    assert.equal(start.spec.sessionId, view.reviewSessionId);
    assert.equal(start.spec.agentId, "codex");
    assert.equal(start.spec.driver, "codex-app-server");
    assert.equal(start.spec.useWorktree, false);
    assert.equal(start.initialPrompt, "Intent and acceptance criteria.");
    assert.equal(start.spec.config?.permissionMode, "read-only");
    assert.equal(start.spec.config?.effort, "high");
    assert.deepEqual(start.spec.review, {
      requesterSessionId: "s1", pullRequest: { repository: "picoduck/wollipog", number: 3368 }, headSha: HEAD, harness: "codex",
      history: { ...EMPTY_HISTORY, baseMergeRounds: true },
    });
    const reviewSession = h.db.getSession(view.reviewSessionId)!;
    assert.equal(reviewSession.kind, "review");
    assert.deepEqual(reviewSession.review, {
      requesterSessionId: "s1", pullRequest: { repository: "picoduck/wollipog", number: 3368 }, headSha: HEAD, reviewer: "codex",
    });
    // Display child only: no delegation slot, charge or campaign membership.
    assert.equal(reviewSession.parentSessionId, "s1");
    assert.equal(reviewSession.campaignMembership, undefined);
    assert.deepEqual(h.db.campaignDescendantIds("s1"), []);
    assert.equal(h.db.getSession("s1")!.liveChildCapacity?.occupied, 0);
    assert.equal(h.db.getSession("s1")!.kind, undefined, "an ordinary session reports no kind");
    assert.equal(reviewSession.title, "Codex Review of picoduck/wollipog#3368");
    // The requester's own view summarizes its reviews, so a client reads them only when there are any.
    assert.deepEqual(h.db.getSession("s1")!.reviewRuns, { count: 1, active: 1, updatedAt: h.db.reviewSessions.view(view.reviewSessionId)!.updatedAt });
    assert.equal(h.db.getSession("s2")!.reviewRuns, undefined, "a session that requested none has no summary");
    assert.equal(reviewSession.reviewRuns, undefined, "a review session reports its link, not a summary");
    assert.deepEqual(h.svc.reviewSessionView("s1", view.reviewSessionId).data, view);
    assert.equal(h.svc.reviewSessionView("s2", view.reviewSessionId).status, 404, "another session cannot read it");
  } finally { h.db.close(); }
});

test("a requester has one active review; another starts once it settles", () => {
  const h = harness();
  try {
    const first = requested(h);
    const again = h.svc.requestReviewSession("s1", request());
    assert.equal(again.status, 409);
    assert.match(again.error!, /already has an active review session/u);
    assert.ok(h.svc.requestReviewSession("s2", request()).ok, "another requester is independent");
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: first.reviewSessionId, state: "completed", output: "{}" });
    const next = h.svc.requestReviewSession("s1", request());
    assert.ok(next.ok, next.error ?? "request refused");
    const page = h.svc.reviewSessionsPage("s1", { limit: 1 });
    assert.equal(page.data?.reviews[0]?.reviewSessionId, next.data!.reviewSessionId, "newest first");
    const older = h.svc.reviewSessionsPage("s1", { limit: 1, afterReviewSessionId: page.data!.nextAfterReviewSessionId! });
    assert.equal(older.data?.reviews[0]?.reviewSessionId, first.reviewSessionId);
    assert.equal(older.data?.nextAfterReviewSessionId, null);
  } finally { h.db.close(); }
});

test("install migrates the requester-wide index and retains per-PR uniqueness", () => {
  const h = harness();
  try {
    const sql = h.db.raw();
    sql.exec(`DROP INDEX review_sessions_one_active_pr;
      CREATE UNIQUE INDEX review_sessions_one_active ON review_sessions(requester_session_id)
      WHERE state IN ('requested','running')`);
    const a = requested(h);
    ReviewSessions.install(sql);
    assert.equal(sql.prepare("SELECT name FROM sqlite_master WHERE name='review_sessions_one_active'").get(), undefined);
    const b = h.svc.requestReviewSession("s1", request({ pullRequest: { repository: "picoduck/wollipog", number: 4329 } }));
    assert.ok(b.ok, b.error ?? "request refused");
    assert.throws(() => h.db.reviewSessions.record({ reviewSessionId: "duplicate", requesterSessionId: "s1", runnerId: "r",
      pullRequest: { ...a.pullRequest, repository: "Picoduck/Wollipog" }, headSha: HEAD, reviewer: "codex" }, 10), /UNIQUE/);
    // Older binaries must not be started on this database until these reviews settle.
    assert.throws(() => sql.exec(`CREATE UNIQUE INDEX review_sessions_one_active ON review_sessions(requester_session_id)
      WHERE state IN ('requested','running')`), /UNIQUE/);
  } finally { h.db.close(); }
});

test("campaign reviews split a human ceiling while retaining independent allowance reservations", () => {
  for (const costUsd of [undefined, 140]) {
    const h = harness({ campaign: true });
    try {
      h.db.updateSessionCostBudget("s1", 8, 4);
      h.enableCampaign({ costUsd });
      h.db.addSessionUsage("s1", { costUsd: 3 }, 5);
      const a = requested(h);
      const b = h.svc.requestReviewSession("s1", request({ pullRequest: { repository: "picoduck/wollipog", number: 4329 } }));
      assert.ok(b.ok && b.data, b.error ?? "request refused");
      assert.equal(h.db.campaignBudgets.allocation(a.reviewSessionId)!.costUsd, 2.5);
      assert.equal(h.db.campaignBudgets.allocation(b.data.reviewSessionId)!.costUsd, 1.25);
      assert.equal(h.db.reviewSessions.reservedFor("s1"), 3.75);
      if (costUsd !== undefined) assertConserved(h);
    } finally { h.db.close(); }
  }
});

test("different pull requests run concurrently and each delivers its own continuation", () => {
  const h = harness();
  try {
    const a = requested(h);
    const pr = { repository: "picoduck/wollipog", number: 4329 };
    const b = h.svc.requestReviewSession("s1", request({ pullRequest: pr }));
    assert.ok(b.ok && b.data, b.error ?? "request refused");
    assert.equal(h.svc.requestReviewSession("s1", request()).status, 409);
    assert.equal(h.svc.requestReviewSession("s1", request({ pullRequest: { ...pr, repository: "Picoduck/Wollipog" } })).status, 409);
    assert.equal(h.db.reviewSessions.history("s1", pr).validRounds, 0);
    assert.equal(h.db.getSession("s1")!.reviewRuns!.active, 2);
    for (const id of [a.reviewSessionId, b.data.reviewSessionId]) {
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: id, state: "failed" });
      assert.equal(h.db.reviewSessions.view(id)!.terminal, true);
      const summary = h.db.getSession("s1")!.reviewRuns!;
      assert.equal(summary.active, id === a.reviewSessionId ? 1 : 0);
      assert.equal(summary.pending, 2 - summary.active);
      assert.equal(summary.pendingFailed, summary.pending);
      assert.deepEqual(h.db.reviewSessions.summaryProjectionData('["s1"]').summaries.get("s1"), summary);
    }
    h.db.updateSessionStatus("s1", "idle", Date.now());
    h.svc.retryDuePrompts();
    const commands = continuationCommands(h);
    const prompts = [...commands.values()].join("\n");
    assert.ok(prompts.includes(a.reviewSessionId));
    assert.ok(prompts.includes(b.data.reviewSessionId));
    for (const commandId of commands.keys()) {
      h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_update", commandId, sessionId: "s1", state: "started", revision: 5 } as never);
    }
    assert.equal(h.db.reviewSessions.view(a.reviewSessionId)!.continuation, "delivered");
    assert.equal(h.db.reviewSessions.view(b.data.reviewSessionId)!.continuation, "delivered");
    assert.equal(h.db.getSession("s1")!.reviewRuns!.pending, undefined);
    assert.equal(h.db.getSession("s1")!.reviewRuns!.pendingFailed, undefined);
  } finally { h.db.close(); }
});

test("older runners still serialize reviews of different pull requests", () => {
  const h = harness({ protocol: 334 });
  try {
    requested(h);
    const b = h.svc.requestReviewSession("s1", request({ pullRequest: { repository: "picoduck/wollipog", number: 4329 } }));
    assert.equal(b.status, 409);
    assert.equal(h.starts().length, 1);
  } finally { h.db.close(); }
});

test("concurrent review reservations share the remaining ceiling and release only at terminal", () => {
  const h = harness();
  try {
    h.db.updateSessionCostBudget("s1", 10, 5);
    h.db.addSessionUsage("s1", { costUsd: 2 }, 6);
    const a = requested(h);
    assert.equal(h.starts()[0]!.spec.config?.costBudgetUsd, 4);
    h.db.addSessionUsage(a.reviewSessionId, { costUsd: 1 }, 7);
    const b = h.svc.requestReviewSession("s1", request({ pullRequest: { repository: "picoduck/wollipog", number: 4329 } }));
    assert.ok(b.ok, b.error ?? "request refused");
    assert.equal(h.starts()[1]!.spec.config?.costBudgetUsd, 2);
    assert.equal(h.db.reviewSessions.reservedFor("s1"), 5);
    assert.equal(h.db.reviewSessions.spentFor("s1"), 1);
    h.db.updateSessionCostBudget("s1", 8, 8);
    assert.match(h.svc.requestReviewSession("s1", request({ pullRequest: { repository: "picoduck/wollipog", number: 4330 } })).error!, /no cost budget/);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: a.reviewSessionId, state: "failed" });
    assert.equal(h.db.reviewSessions.reservedFor("s1"), 2);
  } finally { h.db.close(); }
});

test("get_review_session exposes the immutable Codex host-access admission snapshot", () => {
  const h = harness();
  try {
    const { reviewSessionId } = requested(h);
    const admission = { observedAt: 123, unsandboxedSessions: [
      { sessionId: "s_orchestrator", kind: "provider" as const }, { sessionId: "s_tui", kind: "agent_tui" as const },
    ] };
    assert.equal(h.svc.reviewSessionView("s1", reviewSessionId).data?.admission, undefined);
    assert.equal(h.db.reviewSessions.accept("wrong-runner", { type: "review_session_update", sessionId: reviewSessionId,
      state: "running", admission }, 124), false);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: reviewSessionId, state: "running", admission });
    assert.deepEqual(h.svc.reviewSessionView("s1", reviewSessionId).data?.admission, admission);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: reviewSessionId,
      state: "completed", output: "{}", admission: { observedAt: 456, unsandboxedSessions: [] } });
    assert.deepEqual(h.svc.reviewSessionView("s1", reviewSessionId).data?.admission, admission, "first admission is immutable");
    assert.equal(h.svc.reviewSessionView("s2", reviewSessionId).status, 404);
    const next = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: next.reviewSessionId,
      state: "completed", output: "{}", admission });
    assert.deepEqual(h.svc.reviewSessionView("s1", next.reviewSessionId).data?.admission, admission,
      "terminal-first delivery also persists the snapshot");
  } finally { h.db.close(); }
});

test("admission preserves a large valid inventory rather than silently dropping the snapshot", () => {
  const h = harness();
  try {
    const { reviewSessionId } = requested(h);
    const admission = { observedAt: 123, unsandboxedSessions: Array.from({ length: 10_001 }, (_, index) => ({
      sessionId: `s_observed_${index}`, kind: "provider" as const,
    })) };
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: reviewSessionId, state: "running", admission });
    assert.deepEqual(h.svc.reviewSessionView("s1", reviewSessionId).data?.admission, admission);
  } finally { h.db.close(); }
});

test("review children preserve project attribution and never reserve implementation capacity or charges", () => {
  const h = harness();
  try {
    const project = h.db.createProject({ name: "Repo", scope: h.db.sessionScope("s1")! });
    h.db.setSessionProject("s1", project.id, null, 4);
    h.db.updateSessionMaxChildSessions("s1", 0, 4);
    h.db.updateSessionCostBudget("s1", 10, 4);
    const before = h.db.childSessionAllocations("s1");
    const { reviewSessionId: id } = requested(h);
    assert.equal(h.db.getSession(id)!.projectId, project.id);
    assert.equal(h.db.getSession(id)!.workspaceId, "w");
    assert.equal(h.db.getSession(id)!.parentControl, "off");
    assert.equal(h.db.getSession("s1")!.role, "normal");
    h.db.updateSessionStatus(id, "running", 5);
    h.db.raw().prepare("UPDATE sessions SET cost_usd=2 WHERE id=?").run(id);
    h.db.updateSessionStatus(id, "completed", 6);
    assert.deepEqual(h.db.childSessionAllocations("s1"), before, "review spending and settlement do not charge delegation");
    assert.equal(h.db.getSession("s1")!.liveChildCapacity!.occupied, 0);
    assert.equal(h.db.listSessions().find(s => s.id === "s1")!.liveChildCapacity!.occupied, 0);
    assert.equal(h.db.campaignAncestryRoot(id), "none");
    h.db.setPendingApproval(id, { requestId: "question", kind: "question", title: "Question", options: [] });
    assert.deepEqual(h.db.listSessionDescendantRequestCandidates("s1"), []);
    assert.equal(h.svc.prompt(id, "implement this").status, 409);
  } finally { h.db.close(); }
});

test("startup repairs legacy top-level review rows and disposes delivered terminal reviews idempotently", () => {
  const h = harness();
  try {
    const { reviewSessionId: id } = requested(h);
    h.db.raw().prepare("UPDATE sessions SET parent_session_id=NULL WHERE id=?").run(id);
    h.db.reviewSessions.accept("r", { type: "review_session_update", sessionId: id, state: "completed", output: report() }, 10);
    h.db.claimHeldReviewContinuations("s1", [id], 11);
    h.db.updateSessionStatus(id, "completed", 12);
    const events = h.db.appendEvent(id, { kind: "agent_message", text: "Review transcript", final: true }, 12);
    for (let attempt = 0; attempt < 2; attempt++) {
      new SessionsService(h.db, h.hub, { info() {}, warn() {}, error() {} });
      assert.equal(h.db.getSession(id)!.parentSessionId, "s1");
      assert.equal(h.db.getSession(id)!.archived, true);
      assert.equal(h.db.listEvents(id).find(event => event.seq === events.seq)?.payload.kind, "agent_message");
      assert.equal(h.svc.reviewSessionView("s1", id).data?.output, report());
      assert.equal(h.db.childSessionAllocations("s1").count, 0);
    }
  } finally { h.db.close(); }
});

test("archiving a requester cancels and archives its reviewers while retaining their transcript links", () => {
  const h = harness();
  try {
    const { reviewSessionId: id } = requested(h);
    assert.ok(h.svc.setArchived("s1", true).ok);
    assert.equal(h.db.reviewSessions.view(id)!.cancelRequested, true);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: id, state: "cancelled" });
    h.svc.onSessionStatus(id, "stopped", undefined, undefined, "r");
    assert.equal(h.db.getSession(id)!.archived, true);
    assert.equal(h.db.getSession(id)!.parentSessionId, "s1");
  } finally { h.db.close(); }
});

test("reviews under a campaign remain outside its membership, counts, requests and limits", () => {
  const h = harness();
  try {
    h.db.createSession({ id: "campaign", runnerId: "r", workspaceId: "w", agentId: "claude", title: "Campaign",
      driver: "claude-code", useWorktree: false, role: "orchestrator", config: {}, now: 4,
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") });
    h.db.raw().prepare("UPDATE sessions SET parent_session_id='campaign' WHERE id='s1'").run();
    const before = h.db.campaignProjection("campaign")!;
    const { reviewSessionId: id } = requested(h);
    assert.deepEqual(h.db.campaignDescendantIds("campaign"), ["s1"]);
    assert.deepEqual(h.db.campaignProjection("campaign")!.children, before.children);
    assert.equal(h.db.getSession(id)!.campaignMembership, undefined);
    assert.equal(h.db.campaignAncestryRoot(id), "none");
    assert.equal(h.db.isSessionDescendant("s1", id), false);
    assert.equal(h.db.isSessionDescendant("campaign", id), false);
    assert.equal(h.db.sessionResultOrchestrator(id), null);
    assert.equal(h.db.campaignBudgets.root(id), null);
    for (const sessionId of ["s1", id]) {
      h.db.setPendingApproval(sessionId, { requestId: "question", kind: "question", title: "Question", options: [] });
    }
    assert.deepEqual(h.db.listSessionDescendantRequestCandidates("campaign").map(s => s.id), ["s1"]);
    h.db.setPendingApproval("s1", null);
    h.db.setPendingApproval(id, null);
    const plan = h.svc.recordCampaignPlan("campaign", { items: [{ key: "implementation" }], planComplete: true });
    assert.ok(plan.ok, plan.error ?? "campaign plan refused");
    const workItemId = plan.data!.items[0]!.workItemId;
    assert.equal(h.svc.assignCampaignWorkItem("campaign", { workItemId, childSessionId: id }).status, 404);
    assert.equal(h.svc.verifyCampaignChild("campaign", { childSessionId: id, reportEventSeq: 1, followUpsAccounted: true }).status, 404);
    const batch = h.svc.beginRunnerAttentionBatch("r");
    assert.equal(batch.capture(h.db.getSession(id)), null);
    h.db.createSession({ id: "ordinary", parentSessionId: "s1", runnerId: "r", workspaceId: "w", agentId: "claude",
      title: "Ordinary Child", useWorktree: false, driver: "claude-code", config: {}, now: 5 });
    assert.equal(batch.capture(h.db.getSession("ordinary"))?.id, "campaign", "a reviewer cannot poison its siblings' campaign cache");
    h.db.campaignBudgets.authorize("campaign", { version: 1, accounting: "managed_workers_only", unpriced: "stop", concurrency: 2 });
    assert.equal(h.db.campaignBudgets.root(id), "campaign", "retroactive allowance accounting includes reviewer spending");
    assert.equal(h.db.campaignBudgets.view("campaign")!.occupied, 2, "only the two implementation workers take slots");
  } finally { h.db.close(); }
});

const GITLAB = "gitlab.example.com/acme/team/widget";

test("a GitLab merge request is reviewed by host-qualified project and IID, only on a v244+ runner", () => {
  const h = harness();
  try {
    const result = h.svc.requestReviewSession("s1", request({ pullRequest: { repository: GITLAB, number: 12 } }));
    assert.ok(result.ok && result.data, result.error ?? "request refused");
    const [start] = h.starts();
    assert.deepEqual(start?.spec.review, {
      requesterSessionId: "s1", pullRequest: { repository: GITLAB, number: 12 }, headSha: HEAD, harness: "codex",
      history: { ...EMPTY_HISTORY, baseMergeRounds: true },
    });
    assert.equal(h.db.getSession(result.data.reviewSessionId)!.title, `Codex Review of ${GITLAB}!12`);
  } finally { h.db.close(); }
  // A pre-v244 runner cannot read a merge request, so it is refused with an update message, while
  // its GitHub reviews still work.
  const old = harness({ protocol: 239 });
  try {
    const refused = old.svc.requestReviewSession("s1", request({ pullRequest: { repository: GITLAB, number: 12 } }));
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /review sessions of GitLab merge requests/u);
    assert.deepEqual(old.sent, []);
    assert.ok(old.svc.requestReviewSession("s1", request()).ok);
  } finally { old.db.close(); }
  // A bare namespace names no host, and a host-qualified GitHub path is not a GitLab project.
  const malformed = harness();
  try {
    for (const repository of ["acme/team/widget", "github.com/acme/widget", "gitlab.example.com/widget", `${GITLAB}.git`]) {
      assert.equal(malformed.svc.requestReviewSession("s1", request({ pullRequest: { repository, number: 12 } })).status, 400, repository);
    }
    assert.deepEqual(malformed.sent, []);
  } finally { malformed.db.close(); }
});

test("a review-round extension can name a GitLab merge request's run", () => {
  const h = harness();
  try {
    const snapshot = {
      category: "review_round_extension" as const, repository: GITLAB, pullRequest: 12, epoch: 1,
      headSha: "c".repeat(40), roundsUsed: 4, blockingFindings: 1, extraRounds: 2, reason: "One blocker left.",
    };
    const key = `review_round_extension:${GITLAB}#12:epoch-1:rounds-4`;
    // The shape is accepted; the run is then checked, and this session has none.
    assert.match(h.svc.createWorkflowDecision("s1", { requestId: "gl", resourceKey: key, resourceSnapshot: snapshot }).error!,
      /no valid review of that pull request/u);
    assert.equal(h.svc.createWorkflowDecision("s1", { requestId: "bare", resourceKey: key,
      resourceSnapshot: { ...snapshot, repository: "acme/team/widget" } }).status, 400);
  } finally { h.db.close(); }
});

test("malformed review session requests are refused before anything is created or sent", () => {
  const h = harness();
  try {
    for (const item of [
      null,
      { ...request(), extra: true },
      { ...request(), scope: "full" },
      request({ pullRequest: { repository: "not-a-repo", number: 1 } }),
      request({ pullRequest: { repository: "picoduck/wollipog", number: 0 } }),
      request({ headSha: "abc" }),
      request({ headSha: "A".repeat(40) }),
      request({ brief: " " }),
      { pullRequest: request().pullRequest, headSha: HEAD },
      request({ brief: "x".repeat(REVIEW_SESSION_BRIEF_LIMIT_BYTES + 1) }),
      request({ fullReason: " " }),
      request({ fullReason: "x".repeat(501) }),
      { ...request(), fullReason: 5 },
    ]) {
      const result = h.svc.requestReviewSession("s1", item as ReviewSessionRequest);
      assert.equal(result.status, 400, JSON.stringify(item)?.slice(0, 120));
    }
    assert.deepEqual(h.sent, []);
  } finally { h.db.close(); }
});

test("a discovery result replaces the reviewer capability a registration made before discovery", () => {
  // Registered before discovery: no agent was available yet, so no Codex reviewer was advertised.
  const h = harness({ reviewSession: { reviewers: [], unavailable: { codex: "no available native agent uses this harness" } } });
  try {
    assert.match(h.svc.requestReviewSession("s1", request()).error!, /Codex reviewer is unavailable/u);
    h.db.updateRunnerReviewSessionCapability("r", CAPABILITY);
    assert.deepEqual(h.db.getRunner("r")!.runtime?.reviewSession, CAPABILITY);
    assert.equal(h.db.getRunner("r")!.runtime?.maxConcurrentSessions, 4, "the rest of the runtime is kept");
    assert.ok(h.svc.requestReviewSession("s1", request()).ok, "the discovered reviewer is used");
    // A malformed capability is dropped, so the next request is refused rather than launched on it.
    h.db.updateRunnerReviewSessionCapability("r", { reviewers: [{ harness: "bash", agentId: "x" }] } as never);
    assert.deepEqual(h.db.getRunner("r")!.runtime?.reviewSession?.reviewers, []);
    h.db.updateRunnerReviewSessionCapability("r", null);
    assert.equal(h.db.getRunner("r")!.runtime?.reviewSession, undefined);
  } finally { h.db.close(); }
});

test("a tool discovery failure is named in the refusal and a refreshed capability restores admission", () => {
  const h = harness({ reviewSession: { reviewers: [], unavailable: { tools: "tool roots unavailable during startup" } } });
  try {
    const result = h.svc.requestReviewSession("s1", request());
    assert.equal(result.ok, false);
    assert.match(result.error!, /tool roots unavailable during startup/u);
    h.db.updateRunnerReviewSessionCapability("r", CAPABILITY);
    assert.ok(h.svc.requestReviewSession("s1", request()).ok);
  } finally { h.db.close(); }
});

test("an overlong Codex reason preserves a valid Claude reviewer and remains visible in Codex refusals", () => {
  const reason = "Codex packages are unprotected: " + "x".repeat(2000 - "Codex packages are unprotected: ".length);
  const capability: ReviewSessionCapability = {
    reviewers: [{ harness: "claude-code", agentId: "claude" }], unavailable: { codex: reason },
  };
  const claude = harness({ driver: "codex-app-server" });
  const codex = harness();
  try {
    for (const h of [claude, codex]) h.db.updateRunnerReviewSessionCapability("r", capability);
    const stored = claude.db.getRunner("r")!.runtime!.reviewSession!;
    assert.deepEqual(stored.reviewers, capability.reviewers);
    assert.ok(stored.unavailable!.codex!.length <= 500);
    assert.match(stored.unavailable!.codex!, /^Codex packages are unprotected: .*\+\d+ more/u);
    assert.ok(claude.svc.requestReviewSession("s1", request()).ok, "the unrelated valid Claude reviewer still launches");
    const refusal = codex.svc.requestReviewSession("s1", request());
    assert.equal(refusal.ok, false);
    assert.ok(refusal.error!.includes(stored.unavailable!.codex!), "the refusal preserves the complete clamped diagnostic");
  } finally { claude.db.close(); codex.db.close(); }
});

test("invalid unavailability reasons never discard valid reviewer entries", () => {
  const h = harness({ driver: "codex-app-server" });
  try {
    for (const unavailable of [{ codex: 42 }, { codex: null }, { codex: "" }, null, []]) {
      h.db.updateRunnerReviewSessionCapability("r", {
        reviewers: [{ harness: "claude-code", agentId: "claude" }], unavailable,
      } as never);
      const stored = h.db.getRunner("r")!.runtime!.reviewSession!;
      assert.deepEqual(stored.reviewers, [{ harness: "claude-code", agentId: "claude" }]);
      assert.ok(Object.values(stored.unavailable!).every((reason) => typeof reason === "string" && reason.length > 0 && reason.length <= 500));
    }
    assert.ok(h.svc.requestReviewSession("s1", request()).ok);
  } finally { h.db.close(); }
});

test("invalid reviewer entries cannot discard the other harness at registration or refresh", () => {
  const capability = { reviewers: [
    { harness: "codex", agentId: null }, { harness: "bash", agentId: "unknown" },
    { harness: "claude-code", agentId: "claude" },
  ], unavailable: { codex: " " } } as unknown as ReviewSessionCapability;
  for (const registration of [true, false]) {
    const h = harness({ driver: "codex-app-server", ...(registration ? { reviewSession: capability } : {}) });
    try {
      if (!registration) h.db.updateRunnerReviewSessionCapability("r", capability);
      const stored = h.db.getRunner("r")!.runtime!.reviewSession!;
      assert.deepEqual(stored.reviewers, [{ harness: "claude-code", agentId: "claude" }]);
      assert.ok(stored.unavailable?.codex?.trim());
      assert.ok(h.svc.requestReviewSession("s1", request()).ok);
    } finally { h.db.close(); }
  }
});

test("a review session is refused without a supporting runner, reviewer or connection, and for unsupported requesters", () => {
  const old = harness({ protocol: 223 });
  try {
    const result = old.svc.requestReviewSession("s1", request());
    assert.equal(result.ok, false);
    assert.match(result.error!, /review sessions/u);
  } finally { old.db.close(); }
  const none = harness({ reviewSession: null });
  try { assert.match(none.svc.requestReviewSession("s1", request()).error!, /runner reported no review-session capability/u); } finally { none.db.close(); }
  const partial = harness({ reviewSession: { reviewers: [{ harness: "claude-code", agentId: "claude" }], unavailable: { codex: "codex is not installed" } } });
  try {
    assert.match(partial.svc.requestReviewSession("s1", request()).error!, /Codex reviewer is unavailable on this session's runner: codex is not installed/u);
  } finally { partial.db.close(); }
  const pi = harness({ driver: "pi" });
  try { assert.match(pi.svc.requestReviewSession("s1", request()).error!, /no cross-model reviewer/u); } finally { pi.db.close(); }
  const codex = harness({ driver: "codex-app-server" });
  try {
    assert.ok(codex.svc.requestReviewSession("s1", request()).ok);
    const [start] = codex.starts();
    assert.equal(start?.spec.agentId, "claude", "Claude Code reviews Codex");
    assert.equal(codex.db.getSession(start!.spec.sessionId)!.title, "Claude Review of picoduck/wollipog#3368");
    assert.equal(start?.spec.config?.permissionMode, "dontAsk");
  } finally { codex.db.close(); }
  const offline = harness();
  try {
    offline.setOnline(false);
    assert.match(offline.svc.requestReviewSession("s1", request()).error!, /offline/u);
  } finally { offline.db.close(); }
  const finished = harness();
  try {
    finished.db.updateSessionStatus("s1", "failed", 4);
    assert.equal(finished.svc.requestReviewSession("s1", request()).status, 409);
    assert.deepEqual(finished.sent, []);
  } finally { finished.db.close(); }
});

test("only the owning runner reports a review, a terminal state is final, and outputs are bounded", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("other-runner", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed", output: "{}" });
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)?.state, "requested");
    const big = "x".repeat(REVIEW_SESSION_OUTPUT_LIMIT_BYTES + 10);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed", output: big });
    const done = h.db.reviewSessions.view(view.reviewSessionId)!;
    assert.equal(done.state, "completed");
    assert.equal(done.output?.length, REVIEW_SESSION_OUTPUT_LIMIT_BYTES);
    assert.equal(done.outputTruncated, true);
    assert.equal(done.terminal, true);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "failed", reason: "x" });
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)?.state, "completed", "the first outcome stands");

    const second = requested(h, "s2");
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: second.reviewSessionId, state: "completed" });
    const empty = h.db.reviewSessions.view(second.reviewSessionId)!;
    assert.deepEqual({ state: empty.state, reason: empty.reason, output: empty.output },
      { state: "failed", reason: "the review ended without a result", output: null }, "a completion needs its output");
  } finally { h.db.close(); }
});

test("a review run records each attempt's round and verdict and sends its history with the next request", () => {
  const h = harness();
  try {
    const first = requested(h);
    const update = (sessionId: string, fields: Record<string, unknown>) =>
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId, ...fields } as never);
    update(first.reviewSessionId, { state: "running", round: ROUND });
    assert.deepEqual(h.db.reviewSessions.view(first.reviewSessionId)!.round, ROUND, "the planned round shows while it runs");
    // A round is planned once: a later report cannot move the attempt.
    update(first.reviewSessionId, { state: "running", round: { ...ROUND, round: 3 } });
    update(first.reviewSessionId, { state: "completed", output: report(), round: { ...ROUND, round: 3 }, verdict: VALID });
    const done = h.db.reviewSessions.view(first.reviewSessionId)!;
    assert.deepEqual({ round: done.round, validated: done.validated, verdict: done.verdict, findings: done.findings, stale: done.stale },
      { round: ROUND, validated: true, verdict: VALID, findings: [BLOCKER], stale: false });

    // The next request carries the epoch, and a full review's reason.
    const next = h.svc.requestReviewSession("s1", request({ headSha: "c".repeat(40), fullReason: " The base moved. " }));
    assert.ok(next.ok && next.data, next.error ?? "request refused");
    const start = h.starts().at(-1)!;
    assert.deepEqual(start.spec.review?.history, {
      ...EMPTY_HISTORY, epoch: 1, validRounds: 1, consumedInLastRound: 1,
      lastValid: { headSha: HEAD, baseSha: BASE, round: 1, vote: "DOWNVOTE", findings: [BLOCKER] },
      lastAttempt: { headSha: HEAD, round: 1, attempt: 1, valid: true }, baseMergeRounds: true,
    });
    assert.equal(start.spec.review?.fullReason, "The base moved.");
    assert.equal(h.db.reviewSessions.view(first.reviewSessionId)!.stale, true, "a newer review covers another head");
    assert.equal(next.data.stale, false);

    // An attempt that ran out of time is not counted; one the runner judged invalid is.
    update(next.data.reviewSessionId, { state: "running", round: { ...ROUND, round: 2, mode: "full" } });
    update(next.data.reviewSessionId, { state: "failed", reason: "the reviewer timed out",
      verdict: { valid: false, consumed: false, effectiveVote: null, failureClass: "timeout", validationErrors: ["the reviewer timed out"] } });
    assert.equal(h.db.reviewSessions.view(next.data.reviewSessionId)!.reason, "the reviewer timed out");
    const history = h.db.reviewSessions.history("s1", request().pullRequest);
    assert.deepEqual([history.lastAttempt, history.consumedInLastRound, history.validRounds],
      [{ headSha: "c".repeat(40), round: 2, attempt: 1, valid: false }, 0, 1]);
    // Reviews of another pull request are another run.
    assert.deepEqual(h.db.reviewSessions.history("s1", { repository: "picoduck/wollipog", number: 1 }), EMPTY_HISTORY);
  } finally { h.db.close(); }
});

test("a new epoch without a valid round keeps the earlier epoch's last valid review in its history", () => {
  const h = harness();
  try {
    const update = (sessionId: string, fields: Record<string, unknown>) =>
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId, ...fields } as never);
    const first = requested(h);
    update(first.reviewSessionId, { state: "completed", output: report(), round: ROUND, verdict: VALID });
    const rewritten = "c".repeat(40);
    const second = h.svc.requestReviewSession("s1", request({ headSha: rewritten })).data!;
    update(second.reviewSessionId, { state: "failed", reason: "the review ended without a result",
      round: { ...ROUND, epoch: 2, mode: "rebase", rebasedFrom: { baseSha: BASE, headSha: HEAD } },
      verdict: { valid: false, consumed: true, effectiveVote: "INVALID", failureClass: "evidence_contract", validationErrors: ["no structured report"] } });
    assert.deepEqual(h.db.reviewSessions.history("s1", request().pullRequest), {
      ...EMPTY_HISTORY, epoch: 2, consumedInLastRound: 1,
      lastAttempt: { headSha: rewritten, round: 1, attempt: 1, valid: false },
      carried: { headSha: HEAD, baseSha: BASE, findings: [BLOCKER] },
    }, "the epoch's counters reset while the earlier findings and range-diff origin stay");
  } finally { h.db.close(); }
});

test("a valid verdict counts only when the control plane can check the report against its head and scope", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["another head", { output: report("c".repeat(40)) }, "reviewed_head"],
    ["an unclassified file", { output: report(HEAD, { examined_changed_files: [] }) }, "src/a.ts"],
    ["a truncated report", { output: report(), outputTruncated: true }, "could not be validated"],
    ["no planned round", { round: undefined }, "could not be validated"],
    ["a malformed verdict", { verdict: { valid: true } }, "malformed"],
  ];
  for (const [label, fields, error] of cases) {
    const h = harness();
    try {
      const view = requested(h);
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed",
        output: report(), round: ROUND, verdict: VALID, ...fields } as never);
      const done = h.db.reviewSessions.view(view.reviewSessionId)!;
      assert.deepEqual([done.verdict?.valid, done.verdict?.effectiveVote, done.verdict?.failureClass, done.findings],
        [false, "INVALID", "evidence_contract", []], label);
      assert.ok(done.verdict!.validationErrors.some((message) => message.includes(error)), `${label}: ${done.verdict!.validationErrors}`);
      assert.equal(h.db.reviewSessions.history("s1", request().pullRequest).validRounds, 0, label);
    } finally { h.db.close(); }
  }
  // A malformed round is ignored rather than recorded.
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "running",
      round: { ...ROUND, mode: "partial", baseSha: "../x" } } as never);
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.round, null);
  } finally { h.db.close(); }
});

test("a runner below review runs gets no history and reviews without a verdict", () => {
  const h = harness({ protocol: 226 });
  try {
    assert.ok(h.svc.requestReviewSession("s1", request({ fullReason: "why" })).ok);
    assert.deepEqual(h.starts()[0]?.spec.review, {
      requesterSessionId: "s1", pullRequest: { repository: "picoduck/wollipog", number: 3368 }, headSha: HEAD, harness: "codex",
    });
  } finally { h.db.close(); }
});

/** The prompts the requester's runner was sent as durable commands, by command id. */
function continuationCommands(h: ReturnType<typeof harness>): Map<string, string> {
  const commands = new Map<string, string>();
  for (const message of h.sent) {
    if (message.type !== "durable_session_command") continue;
    const command = (message as unknown as { commandId: string; command: { type: string; text?: string } });
    if (command.command.type === "prompt_session") commands.set(command.commandId, command.command.text ?? "");
  }
  return commands;
}

/** The prompts the requester's runner was sent on the immediate lane. */
function immediatePrompts(h: ReturnType<typeof harness>): string[] {
  return h.sent.filter((message) => message.type === "prompt_session" && (message as { sessionId?: string }).sessionId === "s1")
    .map((message) => String((message as { text?: unknown }).text ?? ""));
}

test("an unadvertised runner without a worktree gets one immediately claimed review continuation", () => {
  const h = harness({ protocol: PROTOCOL_VERSION + 100, reviewSession: { reviewers: CAPABILITY.reviewers } });
  try {
    h.db.updateSessionStatus("s1", "idle", 10);
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed",
      output: report(), round: ROUND, verdict: VALID } as never);
    assert.equal(immediatePrompts(h).length, 1);
    assert.match(immediatePrompts(h)[0]!, /valid DOWNVOTE/u);
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "delivered");
    h.svc.retryDuePrompts();
    assert.equal(immediatePrompts(h).length, 1, "a later sweep sends nothing again");
  } finally { h.db.close(); }
});

test("review completion preserves an unanswered async question (#3938)", () => {
  const h = harness({ driver: "codex-app-server" });
  try {
    const view = requested(h);
    h.svc.onSessionEvent("s1", {
      kind: "question_request", async: true, requestId: "async-ui-approval", occurrenceId: "question-occurrence",
      questions: [{ id: "0", question: "Approve the UI evidence?", options: [{ label: "Approve" }] }],
    }, 1, 10);
    const question = h.db.getSession("s1")!.pendingApproval;
    assert.equal(question?.async, true);
    h.db.updateSessionStatus("s1", "idle", 11);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    const command = h.sent.find((message) => message.type === "durable_session_command")?.command;
    assert.ok(command);
    assert.equal((command as { reviewContinuation?: boolean }).reviewContinuation, true,
      "the runner must receive a trusted automatic-continuation marker, not a human prompt");
    assert.equal(h.db.getSession("s1")!.pendingApproval?.occurrenceId, question?.occurrenceId);
  } finally { h.db.close(); }
});

test("unadvertised runners hold review notifications until the pending async question is answered (#3938)", () => {
  const h = harness({ driver: "codex-app-server", protocol: PROTOCOL_VERSION + 100, reviewSession: { reviewers: CAPABILITY.reviewers } });
  try {
    h.db.setWorktreePath("s1", "/repo/worktrees/s1");
    const view = requested(h);
    h.svc.onSessionEvent("s1", { kind: "question_request", async: true, requestId: "async-approval",
      occurrenceId: "occurrence", questions: [{ id: "0", question: "Approve?", options: [] }] }, 1, 10);
    h.db.updateSessionStatus("s1", "idle", 11);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    assert.equal(continuationCommands(h).size, 0);
    assert.equal(h.db.getSession("s1")!.pendingApproval?.occurrenceId, "occurrence");
    h.svc.retryDuePrompts();
    assert.equal(continuationCommands(h).size, 0);
    h.svc.onSessionEvent("s1", { kind: "question_resolved", requestId: "async-approval",
      occurrenceId: "occurrence", answered: true, resolutionReason: "submitted" }, 2, 12);
    h.svc.retryDuePrompts();
    assert.equal(continuationCommands(h).size, 1);
    const command = h.sent.find((message) => message.type === "durable_session_command")?.command;
    assert.equal((command as { reviewContinuation?: boolean }).reviewContinuation, undefined);
  } finally { h.db.close(); }
});

test("an unsent review notification cancelled by Restart remains owed (#3938)", () => {
  const h = harness({ driver: "codex-app-server" });
  try {
    const view = requested(h);
    h.db.updateSessionStatus("s1", "idle", 10);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    const commandId = [...continuationCommands(h).keys()][0]!;
    assert.ok(commandId);
    // A provider-rejection hold parked the automatic turn; Restart cancels it before submission.
    h.db.updateSessionStatus("s1", "running", 11);
    h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_update", commandId,
      sessionId: "s1", state: "failed", revision: 5, code: "COMMAND_CANCELLED",
      error: "session restart cleared the provider rejection hold before this automatic turn was sent" });
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "pending");
    h.db.updateSessionStatus("s1", "idle", 12);
    h.svc.retryDuePrompts();
    assert.equal(continuationCommands(h).size, 2, "one fresh durable attempt follows the proven unsent attempt");
  } finally { h.db.close(); }
});

test("a review notification staged before a runner downgrade returns to the question hold (#3938)", () => {
  const h = harness({ driver: "codex-app-server" });
  try {
    const view = requested(h);
    h.svc.onSessionEvent("s1", { kind: "question_request", async: true, requestId: "async-approval",
      occurrenceId: "original-question", questions: [{ id: "0", question: "Approve?", options: [] }] }, 1, 10);
    // Finish while busy, so the service owes the continuation but has not staged or sent it yet.
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    const outbox = new SessionPromptOutbox(h.db, h.hub, { warn() {} });
    const row = outbox.stageReviewContinuation([view.reviewSessionId], "s1", "r",
      { type: "prompt_session", sessionId: "s1", text: "Automatic review result", reviewContinuation: true }, Date.now());
    h.db.updateRunnerReviewSessionCapability("r", { reviewers: CAPABILITY.reviewers });
    h.db.updateSessionStatus("s1", "idle", 14);
    outbox.flush(Date.now());
    assert.equal(h.db.getSessionPromptCommand(row.commandId)?.state, "failed");
    h.svc.retryDuePrompts();
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "pending");
    assert.equal(continuationCommands(h).size, 0);
    assert.equal(h.db.getSession("s1")!.pendingApproval?.occurrenceId, "original-question");
    h.db.registerRunner(h.metadata, 15, PROTOCOL_VERSION);
    h.svc.retryDuePrompts();
    assert.equal(continuationCommands(h).size, 1, "an upgraded runner receives the still-owed notification");
  } finally { h.db.close(); }
});

test("a downgraded review notification settles its real queued admission before retry (#3938)", () => {
  const h = harness({ driver: "codex-app-server" });
  try {
    const view = requested(h);
    const stage = h.db.stageReviewContinuation.bind(h.db);
    h.db.stageReviewContinuation = (...args) => {
      const row = stage(...args);
      // Downgrade after admission has chosen the marked durable lane, before its first send.
      h.db.updateRunnerReviewSessionCapability("r", { reviewers: CAPABILITY.reviewers });
      return row;
    };
    h.db.updateSessionStatus("s1", "idle", 10);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    assert.equal(h.db.getSession("s1")!.status, "queued");
    h.svc.retryDuePrompts();
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "delivered",
      "the old-runner fallback must run without another runner status update");
    assert.equal(immediatePrompts(h).length, 1);
  } finally { h.db.close(); }
});

for (const delivery of ["uncertain", "user-event", "human-cancelled"] as const) test(`review recovery never replays ${delivery} delivery (#3938)`, () => {
  const h = harness({ driver: "codex-app-server" });
  try {
    const view = requested(h);
    h.db.updateSessionStatus("s1", "idle", 10);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    const commandId = [...continuationCommands(h).keys()][0]!;
    if (delivery === "user-event") h.svc.onSessionEvent("s1", {
      kind: "user_message", text: "Automatic review result", commandId, campaignContinuation: true,
    }, 1, 11);
    h.svc.onDurablePromptReceipt("r", { type: "durable_session_command_update", commandId,
      sessionId: "s1", state: delivery === "uncertain" ? "uncertain" : "failed", revision: 5,
      code: "COMMAND_CANCELLED", error: "delivery is not proven unsent",
      ...(delivery === "user-event" ? { userEventSeq: 1 } : {}) });
    h.db.updateSessionStatus("s1", "idle", 12);
    h.svc.retryDuePrompts();
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation,
      delivery === "uncertain" ? "uncertain" : "failed");
    const summary = h.db.getSession("s1")!.reviewRuns!;
    assert.equal(summary.interrupted, "blocked");
    assert.equal(summary.pending, undefined);
    assert.deepEqual(h.db.reviewSessions.summaryProjectionData('["s1"]').summaries.get("s1"), summary);
    evidenceAttempt(h, "other-pr", { pr: 123, state: "cancelled" });
    assert.equal(h.db.reviewSessions.summaryFor("s1")!.interrupted, "blocked");
    evidenceAttempt(h, "retry", { state: "requested" });
    assert.equal(h.db.reviewSessions.summaryFor("s1")!.interrupted, "canceled");
    assert.equal(continuationCommands(h).size, 1);
  } finally { h.db.close(); }
});

test("review continuations preserve a campaign Codex model or hold when discovery loses it (#4989)", () => {
  for (const missing of [false, true]) {
    const h = harness({ driver: "codex-app-server", campaign: true });
    try {
      h.db.updateSessionConfig("s1", { model: "gpt-6.1-sol", effort: "high" }, 4);
      const view = requested(h);
      if (missing) {
        h.metadata.agents.find((agent) => agent.id === "codex")!.capabilities!.models = [
          { id: "gpt-5-codex", default: true },
        ];
        h.db.updateRunnerAgents("r", h.metadata.agents, 5);
      }
      h.db.updateSessionStatus("s1", "idle", 6);
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
        state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
      assert.equal(h.db.getSession("s1")!.model, "gpt-6.1-sol");
      assert.equal(h.db.getSession("s1")!.effort, "high");
      assert.equal(continuationCommands(h).size, missing ? 0 : 1);
      if (missing) {
        assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "pending");
        const errors = () => h.db.listEvents("s1").filter((event) => event.payload.kind === "error");
        assert.match(JSON.stringify(errors()), /gpt-6.1-sol.*Rediscover/);
        h.svc.retryDuePrompts();
        h.svc.retryDuePrompts();
        assert.equal(errors().length, 1, "retries do not repeat the visible refusal");
      } else {
        const commands = h.sent.filter((message) => message.type === "durable_session_command");
        assert.ok(commands.some((message) => JSON.stringify(message).includes('"model":"gpt-6.1-sol"')));
      }
    } finally { h.db.close(); }
  }
});

test("a finished review owes its idle requester exactly one continuation, delivered durably", () => {
  const h = harness();
  try {
    // A worktree-backed idle session takes control-plane prompts on the durable lane.
    h.db.setWorktreePath("s1", "/repo/worktrees/s1");
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "running", round: ROUND } as never);
    // The requester is mid-turn (polling the review, say): the continuation waits for it to settle.
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed",
      output: report(), round: ROUND, verdict: VALID } as never);
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "pending");
    assert.equal(h.db.getSession(view.reviewSessionId)!.archived, false, "the report still owes a continuation");
    assert.equal(continuationCommands(h).size, 0);
    const heldSummary = h.db.reviewSessions.summaryFor("s1")!;
    assert.equal(heldSummary.pending, 1);
    assert.deepEqual(h.db.reviewSessions.summaryProjectionData('["s1"]').summaries.get("s1"), heldSummary);
    h.db.updateSessionStatus("s1", "idle", 10);
    h.svc.retryDuePrompts();
    assert.ok(h.db.reviewSessions.summaryFor("s1")!.updatedAt > heldSummary.updatedAt, "staging refreshes the summary");
    const commands = continuationCommands(h);
    assert.equal(commands.size, 1, "one durable command carries it");
    const [commandId, text] = [...commands][0]!;
    assert.match(text, new RegExp(`^\\[Wollipog Cross-Model Review — ${view.reviewSessionId}\\]`, "u"));
    assert.match(text, /Codex Review of picoduck\/wollipog#3368 at a{12} \(round 1, epoch 1\) ended with a valid DOWNVOTE with 1 finding\(s\), 1 blocking\./u);
    assert.match(text, /- \[high blocking\] src\/a\.ts:3: Wrong/u);
    assert.match(text, /Adjudicate every finding/u);
    assert.match(text, /\[End Wollipog Cross-Model Review\]$/u);
    // Later sweeps follow that command; none stages another.
    h.svc.retryDuePrompts();
    h.svc.retryDuePrompts();
    assert.deepEqual([...continuationCommands(h).keys()], [commandId]);
    const pendingSummary = h.db.reviewSessions.summaryFor("s1")!;
    assert.equal(pendingSummary.pending, 1, "staged work still awaits a receipt");
    h.svc.onDurablePromptReceipt("r", {
      type: "durable_session_command_update", commandId, sessionId: "s1", state: "started", revision: 5,
    } as never);
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "delivered");
    assert.equal(h.db.getSession(view.reviewSessionId)!.archiveStatus, "stop_pending", "delivery requests Stop and Archive");
    h.svc.onSessionStatus(view.reviewSessionId, "stopped", undefined, undefined, "r");
    assert.equal(h.db.getSession(view.reviewSessionId)!.archived, true, "runner settlement completes disposal");
    assert.equal(h.db.getSession(view.reviewSessionId)!.parentSessionId, "s1", "archival retains ancestry");
    assert.equal(h.svc.reviewSessionView("s1", view.reviewSessionId).data?.output, report(), "the report remains readable");
    assert.equal(h.db.getSession("s1")!.reviewRuns!.pending, undefined);
    assert.ok(h.db.getSession("s1")!.reviewRuns!.updatedAt > pendingSummary.updatedAt, "the published session invalidates the pending panel");
    h.svc.retryDuePrompts();
    assert.equal(continuationCommands(h).size, 1);
  } finally { h.db.close(); }
});

test("a failed review is reported to its requester; one it cancelled is not", () => {
  const h = harness();
  try {
    h.db.updateSessionStatus("s1", "idle", 10);
    const failed = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: failed.reviewSessionId, state: "failed",
      reason: "the reviewer timed out", round: ROUND,
      verdict: { valid: false, consumed: false, effectiveVote: null, failureClass: "timeout", validationErrors: ["the reviewer timed out"] } } as never);
    const text = [...continuationCommands(h).values()][0]!;
    assert.match(text, /ended with an invalid attempt that does not count as a review: "the reviewer timed out" \(it did not use one of the round's attempts\)\./u);
    // Cancelled by the requester itself: nothing is owed.
    h.db.updateSessionStatus("s1", "idle", 11);
    const cancelled = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: cancelled.reviewSessionId, state: "cancelled",
      reason: "the review was cancelled" });
    h.svc.retryDuePrompts();
    assert.equal(h.db.reviewSessions.view(cancelled.reviewSessionId)!.continuation, null);
    assert.equal(h.db.getSession("s1")!.reviewRuns!.interrupted, "canceled");
    assert.equal(continuationCommands(h).size, 1);
  } finally { h.db.close(); }
});

test("a new assessment clears an interrupted review by revision, independent of clock order", () => {
  const h = harness();
  try {
    const finish = (revision: string) => {
      h.db.observeSessionAttentionEvent("s1", { kind: "agent_message", text: "Assessment" }, 1, revision + "-message");
      h.db.observeSessionAttentionEvent("s1", { kind: "agent_response_completed" }, 2, revision);
    };
    finish("old");
    evidenceAttempt(h, "canceled", { state: "cancelled" });
    assert.equal(h.db.getSession("s1")!.reviewRuns!.interrupted, "canceled");
    finish("new");
    assert.equal(h.db.getSession("s1")!.reviewRuns!.interrupted, undefined);
    assert.equal(h.db.reviewSessions.summaryProjectionData('["s1"]').summaries.get("s1")!.interrupted, undefined);
  } finally { h.db.close(); }
});

test("a stopped requester cannot receive a review that settles after the stop", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onSessionStatus("s1", "stopped", undefined, undefined, "r");
    assert.equal(h.db.getSession("s1")!.status, "stopped");
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    h.svc.retryDuePrompts();
    assert.equal(h.db.getSession("s1")!.reviewRuns!.pending, 1, "a held result alone does not establish liveness");
    assert.equal(continuationCommands(h).size, 0);
    assert.equal(immediatePrompts(h).length, 0);
  } finally { h.db.close(); }
});

test("a requester that ends for good is owed no continuation", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed",
      output: report(), round: ROUND, verdict: VALID } as never);
    assert.equal(h.db.hasOpenReviewContinuations("s1"), true);
    assert.equal(h.db.abandonReviewContinuations("s1", 20), 1);
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)!.continuation, "abandoned");
    assert.equal(h.db.getSession("s1")!.reviewRuns!.pending, undefined);
    h.db.updateSessionStatus("s1", "idle", 21);
    h.svc.retryDuePrompts();
    assert.equal(immediatePrompts(h).length, 0);
  } finally { h.db.close(); }
});

test("an undelivered review launch leaves no active review behind", () => {
  const h = harness();
  try {
    h.setDeliver(false);
    const refused = h.svc.requestReviewSession("s1", request());
    assert.equal(refused.status, 409);
    assert.equal(h.db.reviewSessions.activeFor("s1"), null);
    assert.deepEqual(h.svc.reviewSessionsPage("s1", {}).data?.reviews.map((review) => [review.state, review.reason]),
      [["failed", "the review session could not be launched"]], "the undelivered review stays on record, settled");
    assert.equal(h.db.reviewSessions.summaryFor("s1")!.interrupted, "blocked");
    h.setDeliver(true);
    assert.ok(h.svc.requestReviewSession("s1", request()).ok, "the requester can retry at once");
    assert.equal(h.db.reviewSessions.summaryFor("s1")!.interrupted, undefined);
  } finally { h.db.close(); }
});

test("a refusal reported before the terminal status keeps its specific reason", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "failed",
      reason: "the requested head is not the pull request's pushed head" });
    h.svc.onSessionStatus(view.reviewSessionId, "failed", "the requested head is not the pull request's pushed head", undefined, "r");
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)?.reason, "the requested head is not the pull request's pushed head");
  } finally { h.db.close(); }
});

test("a failure reason is one of the fixed reasons, and an unknown one is replaced", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "failed", reason: "/home/user/secret path" });
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)?.reason, "the review could not be completed; see the runner log");
  } finally { h.db.close(); }
});

test("the review session's own status marks it running, and ending without a report fails it", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onSessionStatus(view.reviewSessionId, "running", undefined, undefined, "r");
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)?.state, "running");
    h.svc.onSessionStatus(view.reviewSessionId, "stopped", undefined, undefined, "r");
    const ended = h.db.reviewSessions.view(view.reviewSessionId)!;
    assert.deepEqual({ state: ended.state, reason: ended.reason }, { state: "failed", reason: "the review ended without a result" });
  } finally { h.db.close(); }
});

test("a review session takes no messages, configuration, commands, restarts, side chats or children", async () => {
  const h = harness();
  try {
    const { reviewSessionId: id } = requested(h);
    const refusals = [
      h.svc.prompt(id, "now fix it"),
      h.svc.promptFromUser("user", id, "now fix it"),
      await h.svc.promptOrSteer(id, "now fix it"),
      await h.svc.steer(id, { submissionId: "x", text: "fix" } as never),
      h.svc.setConfig(id, { permissionMode: "bypassPermissions" }),
      h.svc.invokeSessionCommand(id, { submissionId: "x", providerCommandId: "y", catalogRevision: 1 } as never),
      h.svc.restart(id),
      h.svc.unarchiveAndRestart(id),
      h.svc.createSideChat(id),
      h.svc.createSession({ runnerId: "r", workspaceId: "w", agentId: "claude", title: "child", useWorktree: false },
        undefined, undefined, false, false, false, { parentSessionId: id }),
    ];
    for (const [index, result] of refusals.entries()) {
      assert.equal(result.ok, false, `refusal ${index}`);
      assert.equal(result.status, 409, `refusal ${index}: ${result.error}`);
      assert.match(result.error!, /^A review session /u, `refusal ${index}`);
    }
    assert.equal(h.svc.requestReviewSession(id, request()).status, 409, "a review session never requests a review");
    assert.equal(h.starts().length, 1, "nothing but the original launch reached the runner");
  } finally { h.db.close(); }
});

test("cancelling a review stops its session, and the runner's report settles it", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onSessionStatus(view.reviewSessionId, "running", undefined, undefined, "r");
    const cancelled = h.svc.cancelReviewSession("s1", view.reviewSessionId);
    assert.equal(cancelled.status, 202);
    assert.equal(cancelled.data?.cancelRequested, true);
    assert.ok(h.sent.some((message) => message.type === "stop_session" && message.sessionId === view.reviewSessionId));
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "cancelled", reason: "the review was cancelled" });
    assert.equal(h.db.reviewSessions.view(view.reviewSessionId)?.state, "cancelled");
    assert.equal(h.svc.cancelReviewSession("s1", view.reviewSessionId).status, 200, "a settled review is returned unchanged");
    assert.equal(h.svc.cancelReviewSession("s2", view.reviewSessionId).status, 404);
  } finally { h.db.close(); }
});

test("a runner that no longer supports review sessions settles its unfinished reviews on registration", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.db.registerRunner({ ...h.metadata, runtime: { dataDir: "/runner", worktreeRoot: "/runner/worktrees", maxConcurrentSessions: 4 } }, 2, 223);
    h.svc.recoverReviewSessions("r");
    const ended = h.db.reviewSessions.view(view.reviewSessionId)!;
    assert.deepEqual({ state: ended.state, reason: ended.reason },
      { state: "failed", reason: "the review session's runner no longer supports review sessions" });
  } finally { h.db.close(); }
});

function exhaustedAttempts(h: ReturnType<typeof harness>, round = 1) {
  let lastReviewSessionId = "";
  for (const [index, failureClass] of ["snapshot", "tool_policy"].entries()) {
    const attempt = h.svc.requestReviewSession("s1", request(round > 1 ? { fullReason: "Recheck" } : {}));
    assert.ok(attempt.data, attempt.error);
    lastReviewSessionId = attempt.data.reviewSessionId;
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: lastReviewSessionId, state: "failed",
      round: { ...ROUND, round, attempt: index + 1 },
      verdict: { valid: false, consumed: true, effectiveVote: null, failureClass, validationErrors: [] } } as never);
  }
  const pr = request().pullRequest;
  assert.equal(h.db.reviewSessions.history("s1", pr).validRounds, round - 1);
  return { requestId: "recover", resourceKey: `review_attempt_recovery:${lastReviewSessionId}`, resourceSnapshot: {
    category: "review_attempt_recovery" as const, repository: pr.repository, pullRequest: pr.number, headSha: HEAD,
    epoch: 1, round, lastReviewSessionId, reason: "Snapshot and reviewer configuration corrected.",
  } };
}

for (const campaign of [false, true]) {
  test(`owner recovery spends once without campaign recovery or valid rounds (campaign=${campaign})`, async () => {
    const h = harness({ campaign });
    try {
      if (campaign) h.enableCampaign();
      const ask = exhaustedAttempts(h);
      if (campaign) assert.deepEqual(h.db.campaignRecovery.pullRequestRecords("root", ask.resourceSnapshot.repository, ask.resourceSnapshot.pullRequest), []);
      assert.match(h.svc.requestReviewSession("s1", request()).error!, /both counted attempts/u);
      assert.equal(h.svc.createWorkflowDecision("s2", ask).ok, false);
      for (const change of [{ epoch: 2 }, { round: 2 }, { headSha: BASE }, { failures: [] }]) {
        assert.equal(h.svc.createWorkflowDecision("s1", { ...ask, resourceSnapshot: { ...ask.resourceSnapshot, ...change } }).ok, false);
      }
      const created = h.svc.createWorkflowDecision("s1", ask);
      assert.ok(created.data, created.error);
      const { occurrenceId, resourceSnapshot, authority } = created.data;
      assert.equal(authority, "human");
      assert.ok(resourceSnapshot.category === "review_attempt_recovery");
      assert.deepEqual(resourceSnapshot.failures?.map(f => f.failureClass), ["snapshot", "tool_policy"]);
      assert.equal(h.svc.createWorkflowDecision("s1", ask).data?.occurrenceId, occurrenceId);
      const retry = request({ recoveryOccurrenceId: occurrenceId });
      assert.equal(h.svc.requestReviewSession("s1", retry).ok, false);
      assert.equal(h.svc.approve("s1", occurrenceId, "approve", { kind: "human", id: "other" }).ok, false);
      const approved = h.svc.approve("s1", occurrenceId, "approve", { kind: "human", id: h.db.localIdentityContext().userId });
      assert.ok(approved.ok, approved.error);
      assert.equal((await h.svc.consumeWorkflowDecision("s1", occurrenceId, { resourceSnapshot })).ok, false);
      assert.equal(h.svc.requestReviewSession("s1", { ...retry, headSha: BASE }).ok, false);
      assert.equal(h.svc.requestReviewSession("s2", retry).ok, false);
      const result = h.svc.requestReviewSession("s1", retry);
      assert.ok(result.data, result.error);
      const id = result.data.reviewSessionId;
      assert.equal(h.db.workflowDecisionByOccurrence(occurrenceId)?.status, "consumed");
      h.setOnline(false);
      assert.equal(h.svc.requestReviewSession("s1", retry).data?.reviewSessionId, id);
      h.setOnline(true);
      assert.equal(h.svc.createWorkflowDecision("s1", ask).data?.status, "consumed");
      const launch = h.starts().at(-1)!.spec;
      assert.deepEqual(launch.review?.history?.recovery, { epoch: 1, round: 1, attempt: 3, headSha: HEAD });
      assert.equal(launch.review?.history?.attemptsPerRound, 2);
      assert.equal(launch.config?.permissionMode, "read-only");
      if (campaign) assert.ok(h.db.campaignBudgets.allocation(id));
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: id, state: "completed",
        output: report(HEAD, { vote: "UPVOTE", findings: [] }), round: { ...ROUND, attempt: 3 },
        verdict: { ...VALID, effectiveVote: "UPVOTE" } } as never);
      assert.equal(h.db.reviewSessions.history("s1", retry.pullRequest).lastValid?.vote, "UPVOTE");
      assert.equal(h.svc.requestReviewSession("s1", retry).data?.reviewSessionId, id);
      assert.equal(h.starts().length, 3);
    } finally { h.db.close(); }
  });
}

test("an undelivered recovery launch spends and audits once even after reconnect", () => {
  const h = harness();
  try {
    const occurrenceId = h.svc.createWorkflowDecision("s1", exhaustedAttempts(h)).data!.occurrenceId;
    assert.ok(h.svc.approve("s1", occurrenceId, "approve", { kind: "human", id: h.db.localIdentityContext().userId }).ok);
    const retry = request({ recoveryOccurrenceId: occurrenceId });
    h.setDeliver(false);
    assert.match(h.svc.requestReviewSession("s1", retry).error!, /disconnected/u);
    h.setDeliver(true);
    assert.equal(h.db.workflowDecisionByOccurrence(occurrenceId)?.status, "consumed");
    assert.equal(h.svc.requestReviewSession("s1", retry).data?.state, "failed");
    assert.equal(h.svc.governanceAudit("s1").filter(entry => entry.requestId === occurrenceId && entry.outcome === "consumed").length, 1);
    assert.equal(h.starts().length, 2);
  } finally { h.db.close(); }
});

test("full re-review recovery on an unchanged downvoted head needs its reason before spending", () => {
  const h = harness();
  try {
    const first = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: first.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    const occurrenceId = h.svc.createWorkflowDecision("s1", exhaustedAttempts(h, 2)).data!.occurrenceId;
    assert.ok(h.svc.approve("s1", occurrenceId, "approve", { kind: "human", id: h.db.localIdentityContext().userId }).ok);
    const retry = request({ recoveryOccurrenceId: occurrenceId });
    assert.match(h.svc.requestReviewSession("s1", retry).error!, /fullReason/u);
    assert.equal(h.db.workflowDecisionByOccurrence(occurrenceId)?.status, "approved");
    assert.ok(h.svc.requestReviewSession("s1", { ...retry, fullReason: "Recheck" }).ok);
    assert.equal(h.starts().at(-1)?.spec.review?.history?.recovery?.round, 2);
  } finally { h.db.close(); }
});

test("recovery spent before preparation failure cannot mint another retry or supply merge evidence", () => {
  const h = harness();
  try {
    const ask = exhaustedAttempts(h);
    const occurrenceId = h.svc.createWorkflowDecision("s1", ask).data!.occurrenceId;
    assert.ok(h.svc.approve("s1", occurrenceId, "approve", { kind: "human", id: h.db.localIdentityContext().userId }).ok);
    const retry = request({ recoveryOccurrenceId: occurrenceId });
    const id = h.svc.requestReviewSession("s1", retry).data!.reviewSessionId;
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: id, state: "failed" });
    assert.equal(h.svc.createWorkflowDecision("s1", { ...ask, requestId: "again" }).ok, false);
    assert.equal(h.svc.requestReviewSession("s1", retry).data?.reviewSessionId, id);
    assert.equal(h.svc.requestReviewSession("s1", request()).ok, false);
    assert.equal(h.db.reviewSessions.mergeEvidence("s1", mergeSnapshot(id))?.status, "refused");
    assert.equal(h.starts().length, 3);
  } finally { h.db.close(); }
});

test("an uncounted recovery failure stops the round and cannot be covered by another approval", () => {
  const h = harness();
  try {
    const ask = exhaustedAttempts(h);
    const occurrenceId = h.svc.createWorkflowDecision("s1", ask).data!.occurrenceId;
    const second = h.svc.createWorkflowDecision("s1", { ...ask, requestId: "replacement" }).data!;
    assert.equal(h.svc.requestReviewSession("s1", request({ recoveryOccurrenceId: occurrenceId })).ok, false);
    assert.ok(h.svc.approve("s1", second.occurrenceId, "approve", { kind: "human", id: h.db.localIdentityContext().userId }).ok);
    const retry = request({ recoveryOccurrenceId: second.occurrenceId });
    const id = h.svc.requestReviewSession("s1", retry).data!.reviewSessionId;
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: id, state: "failed",
      round: { ...ROUND, attempt: 3 }, verdict: { valid: false, consumed: false, effectiveVote: null, failureClass: "timeout",
        validationErrors: [] } } as never);
    assert.equal(h.db.reviewSessions.view(id)?.recoveryOccurrenceId, second.occurrenceId);
    assert.equal(h.db.reviewSessions.history("s1", retry.pullRequest).consumedInLastRound, 2);
    assert.equal(h.svc.createWorkflowDecision("s1", { ...ask, requestId: "again", resourceKey: `review_attempt_recovery:${id}`,
      resourceSnapshot: { ...ask.resourceSnapshot, lastReviewSessionId: id } }).ok, false);
    assert.equal(h.svc.requestReviewSession("s1", request()).ok, false);
    assert.equal(h.starts().length, 3);
  } finally { h.db.close(); }
});

test("old peers and a newer planned round block recovery", () => {
  for (const protocol of [445, PROTOCOL_VERSION]) {
    const h = harness({ protocol });
    try {
      const ask = exhaustedAttempts(h);
      const result = h.svc.createWorkflowDecision("s1", ask);
      if (protocol === 445) {
        assert.equal(result.ok, false);
        assert.match(result.error!, /Update and restart the runner/u);
        assert.equal(result.capabilityRequirement?.requiredRunnerProtocolVersion, 446);
        continue;
      }
      const occurrence = result.data!.occurrenceId;
      const changed = h.svc.requestReviewSession("s1", request({ headSha: BASE })).data!;
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: changed.reviewSessionId,
        state: "failed", round: { ...ROUND, epoch: 2 } } as never);
      assert.equal(h.svc.approve("s1", occurrence, "approve", { kind: "human", id: h.db.localIdentityContext().userId }).ok, false);
      assert.equal(h.db.workflowDecisionByOccurrence(occurrence)?.status, "revoked");
    } finally { h.db.close(); }
  }
});

/** Four valid DOWNVOTE rounds of epoch 1 for s1: its review run's round budget is used. */
function exhaustRounds(h: ReturnType<typeof harness>): void {
  for (let round = 1; round <= 4; round += 1) {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed",
      output: report(), round: { ...ROUND, round }, verdict: VALID } as never);
  }
}

test("a standalone session asks a person for more review rounds, bound to its run, and the run grants them", async () => {
  const h = harness();
  try {
    exhaustRounds(h);
    const pr = request().pullRequest;
    assert.deepEqual([h.db.reviewSessions.history("s1", pr).validRounds, h.db.reviewSessions.history("s1", pr).roundBudget], [4, 4]);
    const key = `review_round_extension:${pr.repository}#${pr.number}:epoch-1:rounds-4`;
    const snapshot = {
      category: "review_round_extension" as const, repository: pr.repository, pullRequest: pr.number, epoch: 1,
      headSha: "c".repeat(40), roundsUsed: 4, blockingFindings: 1, extraRounds: 2, reason: "One blocker left; it is a one-line fix.",
    };
    const ask = (overrides: Partial<typeof snapshot> = {}, resourceKey = key, requestId = `ext-${Math.random()}`) =>
      h.svc.createWorkflowDecision("s1", { requestId, resourceKey, resourceSnapshot: { ...snapshot, ...overrides } });
    // It must describe the run exactly as the control plane records it.
    assert.match(ask({ epoch: 2 }).error!, /in epoch 1, not 2/u);
    assert.match(ask({ roundsUsed: 3 }).error!, /used 4 rounds, not 3/u);
    assert.match(ask({ blockingFindings: 0 }).error!, /1 open blocking finding\(s\), not 0/u);
    assert.match(ask({}, "review_round_extension:any").error!, /resourceKey must be/u);
    assert.equal(ask({ extraRounds: 5 }).status, 400);
    assert.match(h.svc.createWorkflowDecision("s2", { requestId: "x", resourceKey: key, resourceSnapshot: snapshot }).error!,
      /no valid review of that pull request/u);
    // With no Orchestrator above it, the session controls its own gate, and a person decides it.
    const created = ask();
    assert.ok(created.ok && created.data, created.error ?? "refused");
    assert.deepEqual([created.data.authority, created.data.controllingSessionId, created.data.status], ["human", "s1", "pending"]);
    const card = h.db.getSession("s1")!.pendingApproval;
    assert.ok(card && JSON.stringify(card).includes(created.data.occurrenceId), "the card waits on the session itself");
    const approved = h.svc.approve("s1", created.data.occurrenceId, "approve");
    assert.ok(approved.ok, approved.error ?? "approval refused");
    // The approved rounds extend this epoch's budget, and the next request consumes the grant so a
    // restart cannot revoke it.
    assert.equal(h.db.reviewSessions.history("s1", pr).roundBudget, 6);
    const consumed = await h.svc.consumeWorkflowDecision("s1", created.data.occurrenceId, { resourceSnapshot: snapshot });
    assert.ok(consumed.ok, consumed.error ?? "standalone consumption refused");
    assert.equal(consumed.data?.status, "consumed");
    const next = h.svc.requestReviewSession("s1", request({ headSha: "c".repeat(40) }));
    assert.ok(next.ok, next.error ?? "refused");
    assert.equal(h.starts().at(-1)!.spec.review?.history?.roundBudget, 6);
    assert.equal(h.db.workflowDecisionByOccurrence(created.data.occurrenceId)?.status, "consumed");
    assert.equal(h.db.reviewSessions.history("s1", pr).roundBudget, 6, "a consumed grant still counts");
  } finally { h.db.close(); }
});

test("a run with rounds left, or an upvote, is not extended", () => {
  const h = harness();
  try {
    const pr = request().pullRequest;
    const first = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: first.reviewSessionId, state: "completed",
      output: report(), round: ROUND, verdict: VALID } as never);
    const snapshot = {
      category: "review_round_extension" as const, repository: pr.repository, pullRequest: pr.number, epoch: 1,
      headSha: "c".repeat(40), roundsUsed: 1, blockingFindings: 1, extraRounds: 1, reason: "More rounds.",
    };
    assert.match(h.svc.createWorkflowDecision("s1", { requestId: "a", resourceKey: "k", resourceSnapshot: snapshot }).error!,
      /used 1 of its 4 rounds; request a review instead/u);
  } finally { h.db.close(); }
});

/** Record one finished attempt of s1's run directly, as its runner would report it. */
function attempt(h: ReturnType<typeof harness>, id: string, head: string, round: ReviewAttemptRound, vote: "UPVOTE" | "DOWNVOTE" = "DOWNVOTE") {
  h.db.reviewSessions.record({ reviewSessionId: id, requesterSessionId: "s1", runnerId: "r", pullRequest: request().pullRequest,
    headSha: head, reviewer: "codex" }, 10);
  assert.ok(h.db.reviewSessions.accept("r", { type: "review_session_update", sessionId: id, state: "completed", round,
    output: report(head, { vote, findings: vote === "DOWNVOTE" ? [BLOCKER] : [] }), verdict: VALID }, 11));
}

const C = "c".repeat(40), D = "d".repeat(40), E = "e".repeat(40);

test("base-merge rounds use none of the epoch's budget, and only a v277 runner is asked to plan them (#4075)", () => {
  const h = harness();
  try {
    const pr = request().pullRequest;
    for (let round = 1; round <= 4; round += 1) attempt(h, `r${round}`, HEAD, { ...ROUND, round });
    assert.equal(h.db.reviewSessions.history("s1", pr).validRounds, 4);
    // A base merge with a conflict resolution: reviewed in a fifth round, without an extension.
    attempt(h, "merge", C, { ...ROUND, round: 5, mode: "delta", since: HEAD, baseMerge: true });
    let run = h.db.reviewSessions.history("s1", pr);
    assert.deepEqual([run.validRounds, run.roundBudget, run.lastValid?.headSha, run.lastAttempt?.round], [4, 4, C, 5],
      "the merge's round is the new reference but leaves the budget untouched");
    assert.equal(h.db.reviewSessions.view("merge")!.round?.baseMerge, true, "the round accounting names it");
    // A base-merge claim that is not on the last valid head counts, whatever the runner said.
    attempt(h, "stray", D, { ...ROUND, round: 6, mode: "delta", since: HEAD, baseMerge: true });
    run = h.db.reviewSessions.history("s1", pr);
    assert.deepEqual([run.validRounds, h.db.reviewSessions.view("stray")!.round?.baseMerge], [5, undefined]);
    // The next request tells a v277 runner it may plan base-merge rounds.
    assert.ok(h.svc.requestReviewSession("s1", request({ headSha: E })).ok);
    assert.equal(h.starts().at(-1)!.spec.review?.history?.baseMergeRounds, true);
  } finally { h.db.close(); }
  const older = harness({ protocol: 276 });
  try {
    attempt(older, "r1", HEAD, ROUND);
    assert.ok(older.svc.requestReviewSession("s1", request({ headSha: C })).ok);
    assert.equal(older.starts().at(-1)!.spec.review?.history?.baseMergeRounds, undefined, "an older runner keeps counting every round");
  } finally { older.db.close(); }
});

test("a pure base merge's equivalence is recorded on the run and satisfies the merge gate without a new round (#4075)", () => {
  const h = harness();
  try {
    const pr = request().pullRequest;
    for (let round = 1; round <= 3; round += 1) attempt(h, `r${round}`, HEAD, { ...ROUND, round });
    attempt(h, "upvote", HEAD, { ...ROUND, round: 4 }, "UPVOTE");
    const equivalence = (id: string, head: string, equivalentTo: string, round: number) => {
      h.db.reviewSessions.record({ reviewSessionId: id, requesterSessionId: "s1", runnerId: "r", pullRequest: pr, headSha: head, reviewer: "codex" }, 12);
      h.db.reviewSessions.accept("r", { type: "review_session_update", sessionId: id, state: "completed", output: "runner text is ignored",
        round: { ...ROUND, round, mode: "equivalent", scopeFiles: [], baseMerge: true, equivalentTo },
        verdict: { ...VALID, effectiveVote: "DOWNVOTE" } }, 13);
      return h.db.reviewSessions.view(id)!;
    };
    const recorded = equivalence("same", C, HEAD, 5);
    assert.deepEqual([recorded.state, recorded.verdict, recorded.output, recorded.round?.equivalentTo],
      ["completed", { valid: true, consumed: false, effectiveVote: "UPVOTE", failureClass: null, validationErrors: [] }, REVIEW_EQUIVALENCE_OUTPUT, HEAD],
      "the control plane writes the verdict itself and carries the upvote");
    const run = h.db.reviewSessions.history("s1", pr);
    assert.deepEqual([run.validRounds, run.lastValid?.headSha, run.lastValid?.vote], [4, C, "UPVOTE"], "no round was used");
    assert.deepEqual(h.db.reviewSessions.mergeEvidence("s1", { ...mergeSnapshot("same"), headSha: C }),
      { status: "verified", reviewSessionId: "same", requesterSessionId: "s1", repository: pr.repository, pullRequest: pr.number,
        headSha: C, vote: "UPVOTE", reviewer: "codex", epoch: 1, round: 5, attempt: 1, completedAt: 13 },
      "the merge gate accepts the merged head without restoring the old one");
    // An equivalence to a head that is no longer the last valid one is not recorded.
    const stale = equivalence("stale", D, HEAD, 6);
    assert.deepEqual([stale.state, stale.reason, stale.round, stale.verdict], ["failed", "the recorded equivalence no longer matches the review run", null, null]);
    assert.equal(h.db.reviewSessions.mergeEvidence("s1", { ...mergeSnapshot("stale"), headSha: D })?.status, "refused");
    // Nor one after a downvote.
    attempt(h, "down", D, { ...ROUND, round: 6, mode: "delta", since: C }, "DOWNVOTE");
    assert.equal(equivalence("down-eq", E, D, 7).state, "failed");
  } finally { h.db.close(); }
});

test("a Full Control child's extra rounds are the Orchestrator's within its pull request's cap, counted durably (#4075)", async () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign({ costUsd: 1000, toolCalls: 1000 });
    const pr = request().pullRequest;
    const projection = h.db.campaignProjection("root")!;
    assert.equal(projection.decisionOwners.review_round_extension, "orchestrator");
    assert.deepEqual(projection.reviewRoundExtensionCap, { scope: "pull_request", extraRounds: "configured_round_budget" });
    for (let round = 1; round <= 4; round += 1) attempt(h, `r${round}`, HEAD, { ...ROUND, round });
    const ask = (requestId: string, roundsUsed: number, extraRounds: number, headSha: string) => {
      const created = h.svc.createWorkflowDecision("s1", { requestId,
        resourceKey: `review_round_extension:${pr.repository}#${pr.number}:epoch-1:rounds-${roundsUsed}`,
        resourceSnapshot: { category: "review_round_extension", repository: pr.repository, pullRequest: pr.number, epoch: 1, headSha,
          roundsUsed, blockingFindings: 1, extraRounds, reason: "A verified blocker, fixed." } });
      assert.ok(created.data, created.error ?? "refused");
      return created.data;
    };
    const grant = async (decision: { occurrenceId: string; resourceSnapshot: unknown }) => {
      const approved = h.svc.resolveDescendantRequest("root", "s1", decision.occurrenceId,
        { action: "resolve_workflow_decision", outcome: "approve" }, () => true);
      assert.ok(approved.ok, approved.error ?? "approval refused");
      const consumed = await h.svc.consumeWorkflowDecision("s1", decision.occurrenceId, { resourceSnapshot: decision.resourceSnapshot as never });
      assert.equal(consumed.data?.status, "consumed", consumed.error ?? "consumed");
    };
    // Within the cap (the run's four configured rounds once more), the Orchestrator owns and grants it.
    const first = ask("ext-1", 4, 3, C);
    assert.deepEqual([first.authority, first.controllingSessionId, first.authorityEvaluation?.basis, first.authorityEvaluation?.reason],
      ["orchestrator", "root", "campaign_delegation", "authorized_operation"]);
    assert.equal(h.db.campaignProjection("root")!.children.waitingHuman, 0, "no human request was created");
    assert.notEqual(h.db.campaignProjection("root")!.status, "waiting_human");
    await grant(first);
    assert.equal(h.db.reviewSessions.history("s1", pr).roundBudget, 7, "the granted rounds are in the run's round accounting");
    // A review under the grant is charged to the campaign's review allowance like any other.
    const before = h.db.campaignBudgets.view("root")!.outstanding.costUsd;
    const granted = h.svc.requestReviewSession("s1", request({ headSha: C }));
    assert.ok(granted.data, granted.error ?? "refused");
    assert.ok(h.starts().at(-1)!.spec.campaignBudgetDispatch);
    assert.ok(h.db.campaignBudgets.view("root")!.outstanding.costUsd > before);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: granted.data.reviewSessionId, state: "completed",
      output: report(C), round: { ...ROUND, round: 5, mode: "delta", since: HEAD }, verdict: VALID } as never);
    for (let round = 6; round <= 7; round += 1) attempt(h, `r${round}`, C, { ...ROUND, round, mode: "delta", since: HEAD });
    // Two more would pass the cap: the person's. One more fits exactly: the Orchestrator's again.
    const past = ask("ext-2", 7, 2, D);
    assert.deepEqual([past.authority, past.authorityEvaluation?.reason], ["human", "review_extension_cap_reached"]);
    const fits = ask("ext-3", 7, 1, D);
    assert.equal(fits.authority, "orchestrator", "a re-request of the same resource replaces the earlier one");
    await grant(fits);
    attempt(h, "r8", D, { ...ROUND, round: 8, mode: "delta", since: C });
    // The cap is spent for this pull request: every later extension is the person's, whatever its epoch.
    const after = ask("ext-4", 8, 1, E);
    assert.deepEqual([after.authority, after.authorityEvaluation?.reason], ["human", "review_extension_cap_reached"]);
    assert.equal(h.db.reviewExtensionCap("s1", { category: "review_round_extension", repository: pr.repository.toUpperCase(),
      pullRequest: pr.number, epoch: 2, headSha: E, roundsUsed: 1, blockingFindings: 0, extraRounds: 1, reason: "x" }), "exceeded",
    "counted per pull request across epochs, whatever the repository's case");
  } finally { h.db.close(); }
});

test("a Custom campaign, or an older peer, keeps a child's extra rounds with the person (#4075)", () => {
  for (const variant of ["custom", "older"] as const) {
    const h = harness({ campaign: true, ...(variant === "older" ? { protocol: 276 } : {}) });
    try {
      if (variant === "older") h.enableCampaign({ costUsd: 1000, toolCalls: 1000 });
      const pr = request().pullRequest;
      for (let round = 1; round <= 4; round += 1) attempt(h, `r${round}`, HEAD, { ...ROUND, round });
      const created = h.svc.createWorkflowDecision("s1", { requestId: "ext",
        resourceKey: `review_round_extension:${pr.repository}#${pr.number}:epoch-1:rounds-4`,
        resourceSnapshot: { category: "review_round_extension", repository: pr.repository, pullRequest: pr.number, epoch: 1, headSha: C,
          roundsUsed: 4, blockingFindings: 1, extraRounds: 1, reason: "One blocker." } });
      assert.equal(created.data?.authority, "human", `${variant}: ${created.error}`);
      assert.equal(h.db.campaignProjection("root")!.decisionOwners.review_round_extension, "human");
      assert.equal(h.db.campaignProjection("root")!.reviewRoundExtensionCap, undefined);
    } finally { h.db.close(); }
  }
});

test("a campaign member's review reserves allowance and settles actual usage without child authority", () => {
  for (const driver of ["claude-code", "codex-app-server"] as const) {
    const h = harness({ campaign: true, driver });
    try {
      h.enableCampaign();
      const before = h.db.campaignBudgets.view("root")!;
      const view = requested(h);
      const id = view.reviewSessionId;
      const start = h.starts()[0]!;
      const allocation = h.db.campaignBudgets.allocation(id)!;
      assert.equal(h.db.campaignBudgets.root(id), "root");
      assert.deepEqual(start.spec.campaignBudgetDispatch, h.db.campaignBudgets.dispatch(id));
      assert.equal(start.spec.config?.costBudgetUsd, allocation.costUsd);
      assert.equal(start.spec.config?.maxToolCalls, allocation.toolCalls);
      // Two free worker slots plus four review claimants share the free capacity.
      assert.equal(allocation.costUsd, before.remaining.costUsd! / 6, "uses free campaign capacity, not the requester's reserved allocation");
      assert.equal(h.db.campaignBudgets.view("root")!.outstanding.costUsd, before.outstanding.costUsd + allocation.costUsd!);
      assert.equal(h.db.campaignBudgets.view("root")!.occupied, before.occupied);
      assert.equal(h.db.getSession(id)!.parentSessionId, "s1", "display parentage grants no descendant authority");
      assert.equal(h.db.getSession("s1")!.liveChildCapacity?.occupied, 0);
      h.db.addSessionUsage(id, { costUsd: 3 }, 7);
      h.db.appendEvent(id, { kind: "tool_call", toolCallId: "read", title: "Read", status: "completed" }, 8);
      assert.equal(h.db.campaignBudgets.view("root")!.actual.costUsd, 3);
      assert.equal(h.db.campaignBudgets.view("root")!.actual.toolCalls, 1);
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: id, state: "failed", reason: "invalid report" });
      h.svc.onSessionStatus(id, "stopped");
      assert.equal(h.db.campaignBudgets.active(id), true, "an outcome or terminal status alone cannot refund reservations");
      const checkpoint = { generation: start.spec.campaignBudgetDispatch!.generation, historyEpoch: 0, throughSeq: 1, costUsd: 3 };
      h.db.campaignBudgets.recordCheckpoint(id, checkpoint);
      assert.equal(h.db.campaignBudgets.settleCheckpoint(id, { historyEpoch: 0, hydratedSeq: 0 }), false);
      assert.ok(h.db.campaignBudgets.settleCheckpoint(id, { historyEpoch: 0, hydratedSeq: 1 }));
      const settled = h.db.campaignBudgets.view("root")!;
      assert.equal(settled.actual.costUsd, 3, "invalid attempts still cost allowance");
      assert.equal(settled.outstanding.costUsd, before.outstanding.costUsd);
      assert.equal(settled.occupied, before.occupied);
      assert.ok(h.svc.requestReviewSession("s1", request()).ok, "another attempt gets a new reservation");
      assert.equal(h.db.campaignBudgets.view("root")!.actual.costUsd, 3, "retries never erase previous spend");
    } finally { h.db.close(); }
  }
});

test("an authenticated prelaunch review checkpoint returns the reservation without refunding earlier spend", async () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign();
    h.db.addSessionUsage("s1", { costUsd: 2 }, 5);
    const before = h.db.campaignBudgets.view("root")!;
    const review = requested(h);
    const id = review.reviewSessionId;
    const checkpoint = { generation: h.starts()[0]!.spec.campaignBudgetDispatch!.generation, historyEpoch: 0, throughSeq: 0, costUsd: 0 };
    const snapshotFailure: ReviewSnapshotFailure = {
      stage: "mirror_fetch", cause: "timeout", retryable: true, correlationId: "16a693ed-dfff-4377-85d8-490566856bbf",
    };
    const report = { type: "review_session_update", sessionId: id, state: "failed", reason: "the review snapshot could not be prepared",
      snapshotFailure: { ...snapshotFailure, detail: "https://user:fixture-password@forge.invalid /private/path" } } as const;
    h.svc.onReviewSessionUpdate("other-runner", report);
    assert.equal(h.svc.reviewSessionView("s1", id).data?.snapshotFailure, undefined);
    h.svc.onReviewSessionUpdate("r", report);
    h.svc.onReviewSessionUpdate("r", report);
    const result = h.svc.reviewSessionView("s1", id).data!;
    assert.deepEqual(result.snapshotFailure, snapshotFailure);
    assert.equal(result.verdict, null);
    assert.equal(result.round, null);
    assert.equal(result.reason, report.reason);
    const events = h.db.listEvents("s1").filter((event) => event.payload.kind === "error");
    assert.equal(events.length, 1, "one event is visible while the continuation is held, including after a replay");
    const diagnosis = /mirror fetch \(the forge connection timed out\)\. Retryable: yes\. Correlation ID: 16a693ed-dfff-4377-85d8-490566856bbf/u;
    assert.match(JSON.stringify(events), diagnosis);
    assert.equal(continuationCommands(h).size, 0);
    h.db.setWorktreePath("s1", "/repo/worktrees/s1");
    h.db.updateSessionStatus("s1", "idle", 10);
    h.svc.retryDuePrompts();
    const continuations = [...continuationCommands(h).values()];
    assert.equal(continuations.length, 1);
    assert.match(continuations[0]!, diagnosis);
    assert.doesNotMatch(JSON.stringify({ result, events, continuations }), /fixture-password|forge\.invalid|private\/path/u);
    h.db.reconcileRunnerHistory(id, 0, 0);
    h.svc.onSessionStatus(id, "failed", undefined, undefined, "other-runner", undefined, undefined, checkpoint);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.db.campaignBudgets.active(id), true, "only the owning runner can attest zero spend");
    h.svc.onSessionStatus(id, "failed", undefined, undefined, "r", undefined, undefined, checkpoint);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.db.campaignBudgets.active(id), false);
    const after = h.db.campaignBudgets.view("root")!;
    assert.deepEqual(after.actual, before.actual);
    assert.deepEqual(after.outstanding, before.outstanding);
    assert.equal(after.occupied, before.occupied);
    h.svc.recoverCampaignBudgetAllocations("r");
    assert.equal(h.db.campaignBudgets.active(id), false, "recovery cannot mint a new reservation for a finished review");
    assert.ok(h.svc.requestReviewSession("s1", request()).ok);
  } finally { h.db.close(); }
});

test("the control plane retains the generic reason for legacy or malformed snapshot failure details", () => {
  const h = harness();
  try {
    for (const snapshotFailure of [undefined,
      { stage: "mirror_fetch", cause: "/private/path", retryable: false, correlationId: "16a693ed-dfff-4377-85d8-490566856bbf" },
      { stage: "mirror_fetch", cause: "timeout", retryable: true, correlationId: "https://user:secret@forge.invalid" },
    ]) {
      const id = requested(h).reviewSessionId;
      h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: id, state: "failed",
        reason: "the review snapshot could not be prepared", snapshotFailure: snapshotFailure as ReviewSnapshotFailure | undefined });
      const result = h.svc.reviewSessionView("s1", id).data!;
      assert.equal(result.state, "failed");
      assert.equal(result.reason, "the review snapshot could not be prepared");
      assert.equal(result.snapshotFailure, undefined);
    }
    assert.deepEqual(h.db.listEvents("s1").filter((event) => event.payload.kind === "error"), []);
  } finally { h.db.close(); }
});

test("legacy campaign review ceilings preserve the requester's original human budget across attempts", () => {
  const h = harness({ campaign: true, protocol: 334 });
  try {
    h.db.updateSessionCostBudget("s1", 8, 4);
    h.enableCampaign();
    h.db.addSessionUsage("s1", { costUsd: 3 }, 5);
    const first = requested(h);
    assert.equal(h.starts()[0]!.spec.config?.costBudgetUsd, 5);
    h.db.addSessionUsage(first.reviewSessionId, { costUsd: 4 }, 6);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: first.reviewSessionId, state: "failed" });
    assert.ok(h.svc.requestReviewSession("s1", request()).ok);
    assert.equal(h.starts()[1]!.spec.config?.costBudgetUsd, 1, "prior attempts still spend the original ceiling");
    const second = h.starts()[1]!.spec.sessionId;
    h.db.addSessionUsage(second, { costUsd: 1 }, 7);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: second, state: "failed" });
    assert.match(h.svc.requestReviewSession("s1", request()).error!, /no cost budget left/);
  } finally { h.db.close(); }
});

test("campaign reviews without cost or tool ceilings still record actual spend", () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign({ costUsd: undefined, toolCalls: undefined });
    const review = requested(h);
    assert.equal(h.starts()[0]!.spec.config?.costBudgetUsd, undefined);
    assert.equal(h.starts()[0]!.spec.config?.maxToolCalls, undefined);
    h.db.addSessionUsage(review.reviewSessionId, { costUsd: 7 }, 7);
    assert.equal(h.db.campaignBudgets.view("root")!.actual.costUsd, 7);
  } finally { h.db.close(); }
});

test("campaign reviews refuse exhausted, stopped and fully reserved allowances before launch", () => {
  for (const scenario of ["exhausted", "stopped", "reserved"] as const) {
    const h = harness({ campaign: true });
    try {
      h.enableCampaign();
      if (scenario === "exhausted") h.db.addSessionUsage("root", { costUsd: 140 }, 7);
      if (scenario === "stopped") h.db.campaignBudgets.stop("root", "revoked", "Human stopped the campaign allowance.");
      if (scenario === "reserved") h.db.campaignBudgets.admit("root", { sessionId: "reserved", costUsd: 80, toolCalls: 80 }, {});
      const members = h.db.campaignBudgets.members("root");
      const result = h.svc.requestReviewSession("s1", request());
      assert.equal(result.status, 409, scenario);
      assert.match(result.error!, /allowance/, scenario);
      assert.equal(h.starts().length, 0, scenario);
      assert.deepEqual(h.db.campaignBudgets.members("root"), members, "refusal creates no reservation");
      assert.equal(h.db.reviewSessions.activeFor("s1"), null);
    } finally { h.db.close(); }
  }
});

test("review admission and spending remain available with every campaign worker slot occupied", () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign({ concurrency: 2, costUsd: undefined, toolCalls: undefined });
    h.db.updateSessionMaxChildSessions("s1", 0, 4);
    const before = h.db.campaignBudgets.view("root")!;
    assert.equal(before.occupied, 2);
    const { reviewSessionId: id } = requested(h);
    assert.equal(h.db.campaignBudgets.view("root")!.occupied, before.occupied);
    assert.equal(h.db.getSession("s1")!.liveChildCapacity!.occupied, 0);
    h.db.addSessionUsage(id, { costUsd: 1 }, 5);
    assert.equal(h.db.campaignBudgets.view("root")!.actual.costUsd, 1);
    const second = requested(h, "s2");
    assert.equal(h.db.campaignBudgets.view("root")!.occupied, 2);
    assert.equal(h.db.getSession(second.reviewSessionId)!.campaignMembership, undefined);
  } finally { h.db.close(); }
});

test("one occupied worker can review two different PRs concurrently (#4545)", () => {
  const h = harness({ campaign: true });
  try {
    h.db.deleteSession("s2");
    h.enableCampaign({ concurrency: 1 });
    requested(h);
    const second = h.svc.requestReviewSession("s1", request({ pullRequest: { repository: "picoduck/wollipog", number: 4545 } }));
    assert.ok(second.ok, second.error ?? "second PR review refused");
    assert.equal(h.starts().length, 2);
    assertConserved(h);
  } finally { h.db.close(); }
});

test("default workers leave capacity for one review each at full concurrency (#4545)", () => {
  for (const concurrency of [1, 2, 3, 4]) for (const total of [100, 2 * concurrency + 1]) for (const resource of ["cost", "tools", "both"] as const) {
    const h = harness({ campaign: true, driver: "codex-app-server" });
    try {
      h.db.deleteSession("s1"); h.db.deleteSession("s2");
      h.enableCampaign({ concurrency, costUsd: resource === "tools" ? undefined : total,
        toolCalls: resource === "cost" ? undefined : total });
      const workers: string[] = [];
      for (let n = 0; n < concurrency; n++) {
        const created = h.svc.createSession({ runnerId: "r", workspaceId: "w", agentId: "codex",
          config: { model: "gpt-6.1-sol" }, prompt: "Implement authorized #3371" },
        undefined, undefined, false, false, false, { parentSessionId: "root" });
        assert.ok(created.ok, created.error ?? "worker admission refused");
        workers.push(created.data!.id);
      }
      assert.equal(h.db.campaignBudgets.view("root")!.occupied, concurrency);
      for (const id of workers) {
        const review = requested(h, id);
        const allocation = h.db.campaignBudgets.allocation(review.reviewSessionId)!;
        if (resource !== "tools") assert.ok(allocation.costUsd! > 0);
        if (resource !== "cost") assert.ok(allocation.toolCalls! > 0);
        const view = h.db.campaignBudgets.view("root")!;
        if (resource !== "tools") assert.ok(view.actual.costUsd + view.outstanding.costUsd <= total + 1e-9);
        if (resource !== "cost") assert.ok(view.actual.toolCalls + view.outstanding.toolCalls <= total);
      }
      for (const id of workers) assert.ok(h.db.reviewSessions.activeFor(id), "all reviews remain concurrent");
    } finally { h.db.close(); }
  }
});

/** Spend plus every outstanding reservation stays within the authorized allowance. */
function assertConserved(h: ReturnType<typeof harness>) {
  const view = h.db.campaignBudgets.view("root")!;
  assert.ok(view.actual.costUsd + view.outstanding.costUsd <= view.authority.costUsd! + 1e-9, "cost reservations exceed the allowance");
  assert.ok(view.actual.toolCalls + view.outstanding.toolCalls <= view.authority.toolCalls!, "tool reservations exceed the allowance");
  return view;
}

test("concurrent reviews share the remaining allowance at full worker concurrency (#3618)", () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign({ concurrency: 2 });
    const before = h.db.campaignBudgets.view("root")!;
    assert.equal(before.occupied, 2, "both worker slots are taken");
    assert.ok(before.remaining.costUsd! > 0);
    const first = requested(h, "s1").reviewSessionId;
    const firstAllocation = h.db.campaignBudgets.allocation(first)!;
    assert.equal(firstAllocation.costUsd, before.remaining.costUsd! / 2, "the first review leaves half the remainder");
    assert.equal(firstAllocation.toolCalls, Math.floor(before.remaining.toolCalls! / 2));
    const between = assertConserved(h);
    const second = requested(h, "s2").reviewSessionId;
    const secondAllocation = h.db.campaignBudgets.allocation(second)!;
    assert.equal(secondAllocation.costUsd, between.remaining.costUsd! / 2);
    assert.ok(secondAllocation.costUsd! > 0 && secondAllocation.toolCalls! > 0);
    assert.equal(h.starts().length, 2, "both reviews launch while the first still runs");
    assert.equal(h.db.reviewSessions.view(first)!.terminal, false);
    const after = assertConserved(h);
    assert.equal(after.occupied, 2, "reviews take no worker slot");
    assert.equal(after.outstanding.costUsd, before.outstanding.costUsd + firstAllocation.costUsd! + secondAllocation.costUsd!);
    assert.equal(h.starts()[0]!.spec.config?.costBudgetUsd, firstAllocation.costUsd);
    assert.equal(h.starts()[1]!.spec.config?.costBudgetUsd, secondAllocation.costUsd);
  } finally { h.db.close(); }
});

test("at partial worker concurrency a review leaves each free slot at least its own share (#3618)", () => {
  for (const concurrency of [3, 4]) {
    const h = harness({ campaign: true });
    try {
      h.enableCampaign({ concurrency });
      const before = h.db.campaignBudgets.view("root")!;
      const free = concurrency - before.occupied;
      assert.ok(free >= 1, `${concurrency}: a worker slot is free`);
      const first = h.db.campaignBudgets.allocation(requested(h, "s1").reviewSessionId)!;
      assert.equal(first.costUsd, before.remaining.costUsd! / (free + concurrency), `${concurrency}`);
      const between = assertConserved(h);
      assert.ok(between.remaining.costUsd! / free >= first.costUsd! - 1e-9, `${concurrency}: each free slot keeps a share as large as the review's`);
      const second = h.db.campaignBudgets.allocation(requested(h, "s2").reviewSessionId)!;
      assert.equal(second.costUsd, between.remaining.costUsd! / (free + concurrency - 1), `${concurrency}`);
      // Default workers leave the remaining review claimants their shares.
      const worker = h.db.campaignBudgets.prepare("root", "next-worker", {});
      assert.equal(worker.costUsd, assertConserved(h).remaining.costUsd! / (free + concurrency - 2), `${concurrency}`);
    } finally { h.db.close(); }
  }
});

test("interleaved review admissions never reserve more than the remaining allowance (#3618)", () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign({ concurrency: 2 });
    const before = h.db.campaignBudgets.view("root")!;
    // Three reviews each prepared from the same view before any of them is admitted.
    const ids = ["review-a", "review-b", "review-c"];
    const prepared = ids.map((id) => h.db.campaignBudgets.prepare("root", id, {}, true));
    for (const allocation of prepared) assert.equal(allocation.costUsd, before.remaining.costUsd! / 2);
    const admitted: string[] = [];
    for (const allocation of prepared) {
      h.db.reviewSessions.record({ reviewSessionId: allocation.sessionId, requesterSessionId: `requester-${allocation.sessionId}`, runnerId: "r",
        pullRequest: request().pullRequest, headSha: HEAD, reviewer: "codex" }, 10);
      try {
        h.db.campaignBudgets.admit("root", allocation, {});
        admitted.push(allocation.sessionId);
      } catch (error) { assert.match((error as Error).message, /unreserved campaign allowance/u); }
      assertConserved(h);
    }
    assert.deepEqual(admitted, ["review-a", "review-b"], "the third would overdraw the allowance and is refused");
    assert.equal(h.db.campaignBudgets.allocation("review-c"), null, "a refused admission reserves nothing");
    assert.ok(h.db.campaignBudgets.view("root")!.remaining.costUsd! < 1e-9);
  } finally { h.db.close(); }
});

test("a concurrent review settles its actual usage and returns only the unused reservation (#3618)", () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign({ concurrency: 2 });
    const before = h.db.campaignBudgets.view("root")!;
    const first = requested(h, "s1").reviewSessionId;
    const second = requested(h, "s2").reviewSessionId;
    const reserved = h.db.campaignBudgets.allocation(second)!.costUsd!;
    h.db.addSessionUsage(first, { costUsd: 3 }, 7);
    h.db.appendEvent(first, { kind: "tool_call", toolCallId: "read", title: "Read", status: "completed" }, 8);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: first, state: "failed", reason: "invalid report" });
    h.svc.onSessionStatus(first, "stopped");
    const generation = h.starts()[0]!.spec.campaignBudgetDispatch!.generation;
    h.db.campaignBudgets.recordCheckpoint(first, { generation, historyEpoch: 0, throughSeq: 1, costUsd: 3 });
    assert.ok(h.db.campaignBudgets.settleCheckpoint(first, { historyEpoch: 0, hydratedSeq: 1 }));
    const settled = assertConserved(h);
    assert.equal(settled.actual.costUsd, before.actual.costUsd + 3, "settlement records actual usage");
    assert.equal(settled.actual.toolCalls, before.actual.toolCalls + 1);
    assert.equal(settled.outstanding.costUsd, before.outstanding.costUsd + reserved, "only the running review stays reserved");
    // A review that reaches its reservation is stopped as before; the share does not relax that.
    h.db.addSessionUsage(second, { costUsd: reserved }, 9);
    assert.match(h.db.campaignBudgets.admissionError(second) ?? "", /allocation reached/u);
  } finally { h.db.close(); }
});

test("a requester's own ceiling lowers a campaign review's share but never raises it (#3618)", () => {
  for (const ceiling of [500, 4]) {
    const h = harness({ campaign: true });
    try {
      h.db.updateSessionCostBudget("s1", ceiling, 4);
      h.enableCampaign({ concurrency: 2, costUsd: 1000, toolCalls: 1000 });
      const share = h.db.campaignBudgets.view("root")!.remaining.costUsd! / 2;
      assert.ok(share > 4 && share < 500, "the fixture's share lies between the two ceilings");
      const allocation = h.db.campaignBudgets.allocation(requested(h, "s1").reviewSessionId)!;
      assert.equal(allocation.costUsd, Math.min(ceiling / 2, share), `ceiling ${ceiling}`);
      assertConserved(h);
    } finally { h.db.close(); }
  }
});

test("a refused requester archive leaves its reviewer active", () => {
  const h = harness();
  try {
    const { reviewSessionId: id } = requested(h);
    h.svc.dedicatedMediaReviewerOpen = sessionId => sessionId === "s1";
    assert.equal(h.svc.setArchived("s1", true).status, 409);
    assert.equal(h.db.reviewSessions.view(id)!.cancelRequested, false);
    assert.equal(h.db.getSession(id)!.archived, false);
    assert.equal(h.db.hasSessionStopIntent(id), false);
  } finally { h.db.close(); }
});

test("campaign reviews require accounting-aware runners and priced models, while non-campaign reviews keep older support", () => {
  const old = harness({ campaign: true, protocol: 231 });
  try {
    old.enableCampaign();
    assert.match(old.svc.requestReviewSession("s1", request()).error!, /review sessions charged to the campaign allowance/);
    assert.equal(old.starts().length, 0);
  } finally { old.db.close(); }
  const unpriced = harness({ campaign: true });
  try {
    unpriced.enableCampaign();
    unpriced.db.setUsageRateTable(new Map([["claude-opus-5-5", { inputCostPerToken: 0.000001, outputCostPerToken: 0.000001,
      cacheReadCostPerToken: 0.000001, cacheCreationCostPerToken: 0.000001 }]]));
    assert.match(unpriced.svc.requestReviewSession("s1", request()).error!, /unpriced for model "gpt-6\.1-sol"/);
    assert.equal(unpriced.db.campaignBudgets.members("root").length, 3);
    assert.equal(unpriced.starts().length, 0);
  } finally { unpriced.db.close(); }
  const ordinary = harness({ protocol: 231 });
  try {
    const view = requested(ordinary);
    assert.equal(ordinary.starts()[0]!.spec.campaignBudgetDispatch, undefined);
    assert.equal(ordinary.db.campaignBudgets.root(view.reviewSessionId), null);
  } finally { ordinary.db.close(); }
});

test("the retired bridge points campaign allowance members to their own review sessions", () => {
  const h = harness({ campaign: true });
  try {
    h.enableCampaign();
    const result = h.svc.requestSessionReviewJob("s1", request());
    assert.match(result.error!, /retired.*review session/u);
    assert.equal(h.starts().length, 0);
  } finally { h.db.close(); }
});

test("a legacy requester's cost budget bounds its review, and an exhausted budget refuses one", () => {
  const h = harness({ protocol: 334 });
  try {
    h.db.updateSessionCostBudget("s1", 10, 5);
    h.db.addSessionUsage("s1", { costUsd: 4 }, 6);
    assert.ok(h.svc.requestReviewSession("s1", request()).ok);
    assert.equal(h.starts()[0]?.spec.config?.costBudgetUsd, 6);
    // A later review spends only what the requester and its earlier reviews left.
    const first = h.db.reviewSessions.activeFor("s1")!;
    h.db.addSessionUsage(first, { costUsd: 5 }, 7);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: first, state: "completed", output: "{}" });
    assert.ok(h.svc.requestReviewSession("s1", request()).ok);
    assert.equal(h.starts()[1]?.spec.config?.costBudgetUsd, 1);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: h.db.reviewSessions.activeFor("s1")!, state: "failed" });
    h.db.addSessionUsage(h.starts()[1]!.spec.sessionId, { costUsd: 1 }, 8);
    assert.match(h.svc.requestReviewSession("s1", request()).error!, /no cost budget left/u);
    h.db.updateSessionCostBudget("s2", 1, 5);
    h.db.addSessionUsage("s2", { costUsd: 2 }, 6);
    assert.match(h.svc.requestReviewSession("s2", request()).error!, /no cost budget left/u);
  } finally { h.db.close(); }
});


for (const preconsume of [false, true]) test(`an extension cannot activate for an unapproved head (preconsumed=${preconsume})`, async () => {
  const h = harness();
  try {
    exhaustRounds(h);
    const pr = request().pullRequest;
    const approvedHead = "c".repeat(40);
    const changedHead = "d".repeat(40);
    const key = `review_round_extension:${pr.repository}#${pr.number}:epoch-1:rounds-4`;
    const snapshot = { category: "review_round_extension" as const, repository: pr.repository, pullRequest: pr.number,
      epoch: 1, headSha: approvedHead, roundsUsed: 4, blockingFindings: 1, extraRounds: 2, reason: "Fix the remaining blocker." };
    const created = h.svc.createWorkflowDecision("s1", { requestId: "head-bound", resourceKey: key, resourceSnapshot: snapshot });
    assert.ok(created.ok && created.data, created.error ?? "request refused");
    assert.ok(h.svc.approve("s1", created.data.occurrenceId, "approve").ok);
    if (preconsume) {
      const consumed = await h.svc.consumeWorkflowDecision("s1", created.data.occurrenceId, { resourceSnapshot: snapshot });
      assert.ok(consumed.ok, consumed.error ?? "request refused");
    }
    const changed = h.svc.requestReviewSession("s1", request({ headSha: changedHead }));
    assert.ok(changed.ok && changed.data, changed.error ?? "request refused");
    assert.equal(h.starts().at(-1)!.spec.review?.history?.roundBudget, 4, "B receives no budget approved for A");
    assert.equal(h.db.workflowDecisionByOccurrence(created.data.occurrenceId)?.status, preconsume ? "consumed" : "approved",
      "a mismatched request does not consume or activate the grant");
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: changed.data.reviewSessionId,
      state: "failed", reason: "the epoch reached its round limit" });
    // A new exact decision can replace the unused grant even when it was explicitly consumed.
    const replacement = h.svc.createWorkflowDecision("s1", { requestId: "new-head", resourceKey: key,
      resourceSnapshot: { ...snapshot, headSha: changedHead } });
    assert.ok(replacement.ok && replacement.data, replacement.error ?? "request refused");
    assert.ok(h.svc.approve("s1", replacement.data.occurrenceId, "approve").ok);
    const next = h.svc.requestReviewSession("s1", request({ headSha: changedHead }));
    assert.ok(next.ok && next.data, next.error ?? "request refused");
    assert.equal(h.starts().at(-1)!.spec.review?.history?.roundBudget, 6);
    assert.equal(h.db.workflowDecisionByOccurrence(replacement.data.occurrenceId)?.status, "consumed");
    // Once the exact approved head starts its planned round, the remaining rounds belong to the epoch.
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: next.data.reviewSessionId,
      state: "completed", output: report(changedHead), round: { ...ROUND, round: 5 }, verdict: VALID } as never);
    const later = h.svc.requestReviewSession("s1", request({ headSha: "e".repeat(40) }));
    assert.ok(later.ok, later.error ?? "request refused");
    assert.equal(h.starts().at(-1)!.spec.review?.history?.roundBudget, 6, "an activated grant retains the remaining epoch budget");
    assert.equal(h.db.reviewSessions.history("s1", pr, approvedHead).roundBudget, 6,
      "returning to the old head never reactivates a consumed grant replaced by the newer occurrence");
  } finally { h.db.close(); }
});

test("every continuation transition invalidates the review summary, including same-millisecond changes", () => {
  const h = harness();
  try {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId,
      state: "completed", output: report(), round: ROUND, verdict: VALID } as never);
    const completed = h.db.reviewSessions.summaryFor("s1")!;
    // Another review can have the newest timestamp when an older receipt finally arrives.
    h.db.reviewSessions.record({ reviewSessionId: "newer", requesterSessionId: "s1", runnerId: "r", pullRequest: request().pullRequest,
      headSha: HEAD, reviewer: "codex" }, completed.updatedAt + 10);
    let before = h.db.reviewSessions.summaryFor("s1")!;
    const transition = (change: (now: number) => void) => {
      change(before.updatedAt); // A receipt can arrive in the same millisecond as the outcome.
      const after = h.db.reviewSessions.summaryFor("s1")!;
      assert.ok(after.updatedAt > before.updatedAt, "each continuation mutation changes the panel's refresh key");
      before = after;
    };
    transition(now => { assert.ok(h.db.claimHeldReviewContinuations("s1", [view.reviewSessionId], now)); });
    transition(now => h.db.releaseReviewContinuationClaim("s1", [view.reviewSessionId], now));
    transition(now => {
      h.db.raw().prepare("UPDATE review_sessions SET continuation_state='delivering', continuation_command_id='receipt' WHERE review_session_id=?")
        .run(view.reviewSessionId);
      assert.equal(h.db.setReviewContinuationCommandState("receipt", "delivered", now), 1);
    });
    transition(now => {
      h.db.raw().prepare("UPDATE review_sessions SET continuation_state='held' WHERE review_session_id=?").run(view.reviewSessionId);
      assert.equal(h.db.abandonReviewContinuations("s1", now), 1);
    });
  } finally { h.db.close(); }
});

/** The final round upvotes HEAD after three blocking rounds. */
function exhaustWithUpvote(h: ReturnType<typeof harness>): void {
  for (let round = 1; round <= 4; round += 1) {
    const view = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: view.reviewSessionId, state: "completed",
      output: report(HEAD, round === 4 ? { vote: "UPVOTE", findings: [] } : {}), round: { ...ROUND, round }, verdict: VALID } as never);
  }
}
const postUpvoteSnapshot = () => ({ category: "review_round_extension" as const, repository: request().pullRequest.repository,
  pullRequest: request().pullRequest.number, epoch: 1, headSha: "c".repeat(40), upvotedHeadSha: HEAD,
  roundsUsed: 4, blockingFindings: 0, extraRounds: 1, reason: "Review a verified fix after the upvote." });
const postUpvoteKey = () => `review_round_extension:${request().pullRequest.repository}#${request().pullRequest.number}:epoch-1:rounds-4`;
function askPostUpvote(h: ReturnType<typeof harness>, snapshot = postUpvoteSnapshot(), requestId = "after-upvote") {
  return h.svc.createWorkflowDecision("s1", { requestId, resourceKey: postUpvoteKey(), resourceSnapshot: snapshot });
}

test("an exhausted upvote admits only a changed head bound to that exact upvote", () => {
  const h = harness();
  try {
    exhaustWithUpvote(h);
    const snapshot = postUpvoteSnapshot();
    assert.match(askPostUpvote(h, { ...snapshot, headSha: HEAD }).error!, /last valid review is an upvote; it needs no more rounds/u);
    assert.match(askPostUpvote(h, { ...snapshot, upvotedHeadSha: "d".repeat(40) }).error!, /bind the last valid upvoted head/u);
    assert.match(h.svc.createWorkflowDecision("s1", { requestId: "missing", resourceKey: postUpvoteKey(),
      resourceSnapshot: { ...snapshot, upvotedHeadSha: undefined } }).error!, /bind the last valid upvoted head/u);
    assert.equal(askPostUpvote(h, { ...snapshot, upvotedHeadSha: "bad" }).status, 400);
    assert.match(askPostUpvote(h, { ...snapshot, epoch: 2 }).error!, /in epoch 1/u);
    assert.match(askPostUpvote(h, { ...snapshot, roundsUsed: 3 }).error!, /used 4 rounds/u);
    assert.match(askPostUpvote(h, { ...snapshot, blockingFindings: 1 }).error!, /0 open blocking/u);
    const decision = askPostUpvote(h);
    assert.ok(decision.ok, decision.error ?? "refused");
    assert.equal(decision.data?.authority, "human");
    assert.deepEqual(decision.data?.resourceSnapshot, snapshot);
  } finally { h.db.close(); }
});

for (const preconsume of [false, true]) test(`a post-upvote extension admits a delta and accounts for its round and cost (preconsume=${preconsume})`, async () => {
  const h = harness();
  try {
    exhaustWithUpvote(h);
    const snapshot = postUpvoteSnapshot();
    const decision = askPostUpvote(h);
    assert.ok(decision.ok && decision.data, decision.error ?? "refused");
    assert.ok(h.svc.approve("s1", decision.data.occurrenceId, "approve").ok);
    if (preconsume) assert.ok((await h.svc.consumeWorkflowDecision("s1", decision.data.occurrenceId, { resourceSnapshot: snapshot })).ok);
    const wrong = h.svc.requestReviewSession("s1", request({ headSha: "d".repeat(40) }));
    assert.ok(wrong.data);
    assert.equal(h.starts().at(-1)!.spec.review!.history!.roundBudget, 4);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: wrong.data.reviewSessionId, state: "failed" });
    const next = h.svc.requestReviewSession("s1", request({ headSha: snapshot.headSha, fullReason: "Review everything" }));
    assert.ok(next.ok && next.data, next.error ?? "refused");
    const history = h.starts().at(-1)!.spec.review!.history!;
    assert.equal(history.roundBudget, 5);
    const plan = planReviewRound(history, { headSha: snapshot.headSha, fullReason: "Review everything" }, true);
    assert.deepEqual(plan, { epoch: 1, round: 5, attempt: 1, mode: "delta", since: HEAD, openFindings: [] });
    assert.equal(h.db.workflowDecisionByOccurrence(decision.data.occurrenceId)?.status, "consumed");
    assert.equal((await h.svc.consumeWorkflowDecision("s1", decision.data.occurrenceId, { resourceSnapshot: snapshot })).status, 409);
    h.db.addSessionUsage(next.data.reviewSessionId, { costUsd: 2.75 }, 7);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: next.data.reviewSessionId, state: "completed",
      output: report(snapshot.headSha, { vote: "UPVOTE", findings: [] }),
      round: { ...ROUND, round: 5, mode: "delta", since: HEAD }, verdict: VALID } as never);
    const after = h.db.reviewSessions.history("s1", request().pullRequest, snapshot.headSha);
    assert.equal(after.validRounds, 5);
    assert.equal(after.lastValid?.headSha, snapshot.headSha);
    assert.equal(after.lastValid?.vote, "UPVOTE");
    assert.equal(h.db.reviewSessions.spentFor("s1"), 2.75);
  } finally { h.db.close(); }
});

test("post-upvote grants fail closed after supersession, epoch change, or runner downgrade", async () => {
  const h = harness();
  try {
    exhaustWithUpvote(h);
    const old = askPostUpvote(h);
    assert.ok(old.data);
    assert.ok(h.svc.approve("s1", old.data.occurrenceId, "approve").ok);
    const replacement = askPostUpvote(h, { ...postUpvoteSnapshot(), headSha: "d".repeat(40) }, "replacement");
    assert.ok(replacement.data, replacement.error ?? "refused");
    assert.equal((await h.svc.consumeWorkflowDecision("s1", old.data.occurrenceId, { resourceSnapshot: postUpvoteSnapshot() })).status, 409);
    assert.ok(h.svc.approve("s1", replacement.data.occurrenceId, "approve").ok);
    h.db.registerRunner(h.metadata, 2, 236);
    assert.equal(h.svc.requestReviewSession("s1", request({ headSha: "d".repeat(40) })).status, 409);
    assert.equal((await h.svc.consumeWorkflowDecision("s1", replacement.data.occurrenceId, { resourceSnapshot: replacement.data.resourceSnapshot })).status, 409);
    assert.match(askPostUpvote(h, postUpvoteSnapshot(), "old-peer").error!, /compatible runner/u);
    h.db.registerRunner(h.metadata, 3, PROTOCOL_VERSION);
    const current = askPostUpvote(h, postUpvoteSnapshot(), "new-epoch");
    assert.ok(current.data, current.error ?? "refused");
    assert.ok(h.svc.approve("s1", current.data.occurrenceId, "approve").ok);
    const rewrite = h.svc.requestReviewSession("s1", request({ headSha: "e".repeat(40) }));
    assert.ok(rewrite.data);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: rewrite.data.reviewSessionId, state: "completed",
      output: report("e".repeat(40)), round: { ...ROUND, epoch: 2 }, verdict: VALID } as never);
    assert.equal((await h.svc.consumeWorkflowDecision("s1", current.data.occurrenceId, { resourceSnapshot: postUpvoteSnapshot() })).status, 409);
    assert.equal(h.db.reviewSessions.history("s1", request().pullRequest).roundBudget, 4);
  } finally { h.db.close(); }
});

test("a pending post-upvote extension cannot be approved after a newer epoch", () => {
  const h = harness();
  try {
    exhaustWithUpvote(h);
    const pending = askPostUpvote(h);
    assert.ok(pending.data);
    const rewrite = requested(h);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: rewrite.reviewSessionId, state: "completed",
      output: report(), round: { ...ROUND, epoch: 2 }, verdict: VALID } as never);
    assert.equal(h.svc.approve("s1", pending.data.occurrenceId, "approve").status, 409);
    assert.equal(h.db.workflowDecisionByOccurrence(pending.data.occurrenceId)?.status, "revoked");
  } finally { h.db.close(); }
});

test("a merge decision cannot reuse the upvote for the preceding head", () => {
  const h = harness({ campaign: true });
  try {
    exhaustWithUpvote(h);
    const headSha = "c".repeat(40);
    const merge = () => h.svc.createWorkflowDecision("s1", { requestId: "merge", resourceKey: "merge",
      resourceSnapshot: { category: "pr_merge", repository: request().pullRequest.repository, pullRequest: request().pullRequest.number,
        headSha, reviewResult: "merge", requiredChecks: { headSha, status: "passed", checkedAt: 10,
          checks: [{ name: "required", state: "passed" }] } } });
    assert.match(merge().error!, /current pull request head needs a valid review/u);
    const next = h.svc.requestReviewSession("s1", request({ headSha }));
    assert.ok(next.data);
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: next.data.reviewSessionId, state: "completed",
      output: report(headSha, { vote: "UPVOTE", findings: [] }), round: { ...ROUND, round: 5 }, verdict: VALID } as never);
    assert.ok(merge().ok);
  } finally { h.db.close(); }
});


test("a post-upvote round uses ordinary campaign admission, reservation and actual usage", () => {
  const h = harness({ campaign: true });
  try {
    exhaustWithUpvote(h);
    h.enableCampaign();
    const decision = askPostUpvote(h);
    assert.ok(decision.data, decision.error ?? "refused");
    // Within its pull request's cap, Full Control's Orchestrator owns it (#4075).
    assert.equal(decision.data.authority, "orchestrator");
    assert.ok(h.svc.resolveDescendantRequest("root", "s1", decision.data.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve" }, () => true).ok);
    const before = h.db.campaignBudgets.view("root")!;
    const next = h.svc.requestReviewSession("s1", request({ headSha: postUpvoteSnapshot().headSha }));
    assert.ok(next.data, next.error ?? "refused");
    const allocation = h.db.campaignBudgets.allocation(next.data.reviewSessionId)!;
    assert.ok(typeof allocation.costUsd === "number" && allocation.costUsd > 0);
    assert.equal(h.db.campaignBudgets.view("root")!.outstanding.costUsd, before.outstanding.costUsd + allocation.costUsd);
    h.db.addSessionUsage(next.data.reviewSessionId, { costUsd: 3.25 }, 8);
    assert.equal(h.db.campaignBudgets.view("root")!.actual.costUsd, 3.25);
    assert.equal(h.db.reviewSessions.spentFor("s1"), 3.25);
    assert.equal(h.starts().at(-1)!.spec.review!.history!.roundBudget, 5);
  } finally { h.db.close(); }
});

test("a merge decision matches review repository names without case", () => {
  const h = harness({ campaign: true });
  try {
    exhaustWithUpvote(h);
    const headSha = "c".repeat(40);
    const merge = h.svc.createWorkflowDecision("s1", { requestId: "mixed-case-merge", resourceKey: "merge",
      resourceSnapshot: { category: "pr_merge", repository: request().pullRequest.repository.toUpperCase(),
        pullRequest: request().pullRequest.number, headSha, reviewResult: "merge",
        requiredChecks: { headSha, status: "passed", checkedAt: 10, checks: [{ name: "required", state: "passed" }] } } });
    assert.equal(merge.status, 409);
    assert.match(merge.error!, /current pull request head needs a valid review/u);
  } finally { h.db.close(); }
});

test("consuming a merge decision rechecks the review run's head and revokes a stale grant", async () => {
  const h = harness({ campaign: true });
  try {
    exhaustWithUpvote(h);
    const snapshot = { category: "pr_merge" as const, repository: request().pullRequest.repository,
      pullRequest: request().pullRequest.number, headSha: HEAD, reviewResult: "merge" as const,
      requiredChecks: { headSha: HEAD, status: "passed" as const, checkedAt: 10,
        checks: [{ name: "required", state: "passed" as const }] } };
    const merge = h.svc.createWorkflowDecision("s1", { requestId: "stale-merge", resourceKey: "merge", resourceSnapshot: snapshot });
    assert.ok(merge.data, merge.error ?? "refused");
    assert.ok(h.svc.approve("s1", merge.data.occurrenceId, "approve").ok);
    const next = h.svc.requestReviewSession("s1", request({ headSha: "c".repeat(40) }));
    assert.ok(next.data, next.error ?? "refused");
    h.svc.onReviewSessionUpdate("r", { type: "review_session_update", sessionId: next.data.reviewSessionId, state: "completed",
      output: report("c".repeat(40), { vote: "UPVOTE", findings: [] }), round: { ...ROUND, round: 5 }, verdict: VALID } as never);
    const consumed = await h.svc.consumeWorkflowDecision("s1", merge.data.occurrenceId, { resourceSnapshot: snapshot });
    assert.equal(consumed.status, 409);
    assert.match(consumed.error!, /current pull request head needs a valid review/u);
    assert.equal(h.db.workflowDecisionByOccurrence(merge.data.occurrenceId)?.status, "revoked");
  } finally { h.db.close(); }
});


test("configured review admission selects discovered models and pins one round budget without changing legacy defaults", () => {
  const h = harness({ configuration: true });
  try {
    const userId = h.db.localIdentityContext().userId;
    h.db.reviewSettings.set(userId, null, { version: 1, roundBudget: 2, reviewers: [{
      implementer: { agentId: "claude", driver: "claude-code", context: { kind: "native" } },
      harness: "codex", model: "gpt-6.1-sol", effort: "high", allowSameFamily: false,
    }] });
    const view = requested(h);
    const start = h.starts().at(-1)!;
    assert.equal(start.spec.config?.model, "gpt-6.1-sol");
    assert.equal(start.spec.review?.history?.roundBudget, 2);
    assert.deepEqual(start.spec.review?.configuration, { model: "gpt-6.1-sol", effort: "high", allowSameFamily: false, roundBudget: 2 });
    h.db.reviewSettings.set(userId, null, { version: 1, roundBudget: 8, reviewers: [] });
    assert.equal(h.db.reviewSessions.history("s1", request().pullRequest).roundBudget, 2);
    assert.equal(h.db.getSession(view.reviewSessionId)?.model, "gpt-6.1-sol");
  } finally { h.db.close(); }
});

test("configured reviews refuse unavailable models, same-family selection without consent, and unsupported runners", () => {
  for (const scenario of ["missing", "same-family", "old-runner", "allowed"] as const) {
    const h = harness({ configuration: scenario !== "old-runner" });
    try {
      h.db.reviewSettings.set(h.db.localIdentityContext().userId, null, { version: 1, roundBudget: 4, reviewers: [{
        implementer: { agentId: "claude", driver: "claude-code", context: { kind: "native" } },
        harness: scenario === "same-family" || scenario === "allowed" ? "claude-code" : "codex",
        model: scenario === "missing" ? "retired" : null, effort: "high", allowSameFamily: scenario === "allowed",
      }] });
      const result = h.svc.requestReviewSession("s1", request());
      if (scenario === "allowed") { assert.ok(result.ok, result.error ?? "request refused"); assert.equal(h.starts().at(-1)?.spec.agentId, "claude"); }
      else {
        assert.equal(result.ok, false);
        assert.match(result.error!, scenario === "missing" ? /codex.*retired.*unavailable/u : scenario === "same-family" ? /same-family/u : /configured codex reviewer \(default model, high effort\).*Update Wollipog/u);
        assert.equal(h.starts().length, 0);
      }
    } finally { h.db.close(); }
  }
});

test("configured review refusals preserve discovery and trust reasons rather than asking to restore a healthy reviewer", () => {
  for (const reason of ["Claude Code capability discovery timed out. Discovery will retry automatically.",
    "The selected provider account is not signed in.", "The reviewer installation is writable by a session."]) {
    const h = harness({ configuration: true, driver: "codex-app-server", reviewSession: {
      configuration: true, reviewers: [], unavailable: { "claude-code": reason },
    } });
    try {
      h.db.reviewSettings.set(h.db.localIdentityContext().userId, null, { version: 1, roundBudget: 4, reviewers: [{
        implementer: { agentId: "codex", driver: "codex-app-server", context: { kind: "native" } },
        harness: "claude-code", model: "claude-opus-5-5", effort: "high", allowSameFamily: false,
      }] });
      const result = h.svc.requestReviewSession("s1", request());
      assert.equal(result.ok, false);
      assert.ok(result.error?.includes(reason), result.error ?? "expected an admission refusal");
      assert.equal(h.starts().length, 0);
    } finally { h.db.close(); }
  }
});

test("personal project rules replace user rules at review admission and shared sessions retain their launching user", () => {
  const h = harness({ configuration: true });
  try {
    const local = h.db.localIdentityContext();
    const project = h.db.createProject({ name: "Personal Project" });
    h.db.setSessionProject("s1", project.id);
    h.db.reviewSettings.set(local.userId, null, { version: 1, roundBudget: 7, reviewers: [{
      implementer: { agentId: "claude", driver: "claude-code", context: { kind: "native" } },
      harness: "claude-code", model: null, effort: "high", allowSameFamily: true,
    }] });
    h.db.reviewSettings.set(local.userId, project.id, { version: 1, roundBudget: 2, reviewers: [] });
    requested(h);
    assert.equal(h.starts().at(-1)?.spec.agentId, "codex", "the project document replaces every user reviewer rule");
    assert.equal(h.starts().at(-1)?.spec.review?.history?.roundBudget, 2);
    h.db.createSession({ id: "shared", runnerId: "r", workspaceId: "w", agentId: "claude", title: "Shared", useWorktree: true,
      reviewSettingsUserId: local.userId, driver: "claude-code", config: {}, now: 3,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } } });
    h.db.updateSessionStatus("shared", "running", 4);
    requested(h, "shared");
    assert.equal(h.starts().at(-1)?.spec.agentId, "claude");
    assert.equal(h.starts().at(-1)?.spec.review?.history?.roundBudget, 7);
  } finally { h.db.close(); }
});

test("Automatic reviewer models resolve catalog placeholders before the immutable launch configuration is formed", () => {
  const h = harness({ configuration: true, driver: "codex-app-server" });
  try {
    h.metadata.agents.find(a => a.id === "claude")!.capabilities!.models = [
      { id: "default", default: true, efforts: ["high"] },
      { id: "claude-opus-5-5", efforts: ["high"] },
    ];
    h.db.registerRunner(h.metadata, Date.now(), PROTOCOL_VERSION);
    h.db.reviewSettings.set(h.db.localIdentityContext().userId, null, { version: 1, roundBudget: 6, reviewers: [] });
    requested(h);
    const start = h.starts().at(-1)!;
    assert.equal(start.spec.review?.configuration?.model, start.spec.config?.model);
    assert.equal(start.spec.review?.configuration?.model, "claude-opus-5-5");
  } finally { h.db.close(); }
});


function campaignReviewChild(h: ReturnType<typeof harness>, id = "snapshot-child", agentId = "claude") {
  const result = h.svc.createSession({ runnerId: "r", workspaceId: "w", agentId, title: id, useWorktree: true,
    config: { model: agentId === "claude" ? "claude-opus-5-5" : "gpt-6.1-sol", effort: "high" } },
    undefined, undefined, false, false, false, { parentSessionId: "root" });
  assert.ok(result.ok && result.data, result.error ?? "child creation refused");
  h.db.updateSessionStatus(result.data.id, "running", Date.now());
  return result.data;
}

for (const scenario of ["mapped alias", "pinned model", "unpriced mapping", "missing mapping", "incompatible pin", "contributor selection"] as const) {
  test(`cost-protected review admission: ${scenario}`, () => {
    const pricedPin = "claude-opus-5-5";
    const pin = scenario === "unpriced mapping" || scenario === "pinned model" ? "claude-opus-99" : pricedPin;
    const model = scenario === "pinned model" ? pricedPin : "opus";
    const h = harness({ campaign: true, configuration: true, driver: "codex-app-server",
      reviewSession: { ...CAPABILITY, configuration: true, contributorReviews: true } });
    try {
      h.enableCampaign();
      const caps = h.metadata.agents.find(agent => agent.id === "claude")!.capabilities!;
      caps.models.push({ id: "opus", displayName: "Opus 5.5", efforts: ["high"] });
      h.db.registerRunner(h.metadata, 4, PROTOCOL_VERSION);
      const user = h.db.localIdentityContext().userId;
      h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 4, reviewers: [{
        implementer: { driver: "codex-app-server", agentId: "codex", context: { kind: "native" } },
        harness: "claude-code", model, effort: "high", allowSameFamily: false,
      }] });
      const child = campaignReviewChild(h, "snapshot-child", "codex");
      assert.equal(child.reviewPolicy?.reviewModel, model);
      assert.equal(child.reviewPolicy?.source, "user_default");
      // Update runner discovery after this child has already captured the alias.
      caps.modelSource = "live";
      if (scenario !== "missing mapping") caps.models.find(entry => entry.id === "opus")!.providerResolvedModelId = pin;
      if (pin !== pricedPin) caps.models.push({ id: pin, efforts: ["high"] });
      if (scenario === "incompatible pin") caps.models.find(entry => entry.id === pin)!.efforts = ["low"];
      const otherPricedModel = `${pricedPin}[1m]`;
      caps.models.push({ id: otherPricedModel, efforts: ["high"] });
      h.db.registerRunner(h.metadata, 5, PROTOCOL_VERSION);

      const before = h.db.campaignBudgets.view("root")!;
      const starts = h.starts().length;
      const reviewer = { harness: "claude-code" as const, model, effort: "high" };
      if (scenario === "contributor selection") {
        const conflict = h.svc.requestReviewSession(child.id, request({
          mode: "contributor", reviewer: { ...reviewer, model: otherPricedModel },
        }));
        assert.equal(conflict.status, 409);
        assert.match(conflict.error!, /conflicts with the session's captured/);
        assert.equal(h.starts().length, starts);
        assert.deepEqual(h.db.campaignBudgets.view("root")!.outstanding, before.outstanding);
      }
      const review = h.svc.requestReviewSession(child.id,
        scenario === "contributor selection" ? request({ mode: "contributor", reviewer }) : request());
      if (scenario === "unpriced mapping" || scenario === "missing mapping" || scenario === "incompatible pin") {
        assert.equal(review.status, 409);
        const refused = scenario === "unpriced mapping" ? pin : model;
        assert.ok(review.error?.includes(`unpriced for model "${refused}"`), review.error ?? "missing pricing refusal");
        assert.equal(h.starts().length, starts);
        assert.deepEqual(h.db.campaignBudgets.view("root")!.outstanding, before.outstanding);
        return;
      }
      assert.ok(review.ok && review.data, review.error ?? "review was not admitted");
      const reviewId = review.data.reviewSessionId;
      const start = h.starts().at(-1)!;
      const allocation = h.db.campaignBudgets.allocation(reviewId)!;
      assert.equal(start.spec.config?.model, pricedPin);
      assert.equal(start.spec.review?.configuration?.model, pricedPin);
      assert.equal(start.spec.review?.configuration?.effort, "high");
      assert.equal(start.spec.config?.costBudgetUsd, allocation.costUsd);
      assert.ok(allocation.costUsd! > 0);
      assert.equal(h.db.campaignBudgets.view("root")!.outstanding.costUsd, before.outstanding.costUsd + allocation.costUsd!);
      h.svc.onSessionEvent(reviewId, { kind: "token_usage", model: pricedPin, inputTokens: 2_000_000 }, 1, 6, "r");
      assert.equal(h.db.campaignBudgets.view("root")!.actual.costUsd, 2);
      assert.equal(h.db.getSession(child.id)?.reviewPolicy?.reviewModel, model);
    } finally { h.db.close(); }
  });
}

test("contributor reviewer selection cannot replace captured campaign or Automatic policy", () => {
  for (const fixed of [true, false]) {
    const h = harness({ campaign: true, configuration: true,
      reviewSession: { ...CAPABILITY, configuration: true, contributorReviews: true },
      ...(fixed ? { reviewPolicy: { reviewHarness: "codex" as const, reviewModel: "gpt-6.1-sol", reviewEffort: "high", reviewRoundBudget: 2 } } : {}) });
    try {
      const child = campaignReviewChild(h);
      const reviewer = { harness: "codex" as const, model: "gpt-6.1-sol", effort: "high" };
      const before = h.starts().length;
      for (const changed of [{ harness: "claude-code" as const }, { model: "other" }, { effort: "low" }]) {
        const result = h.svc.requestReviewSession(child.id, request({ mode: "contributor", reviewer: { ...reviewer, ...changed } }));
        assert.match(result.error!, /conflicts.*review policy/u);
      }
      assert.equal(h.starts().length, before, "conflicting selections never launch or reserve a review");
      const matching = h.svc.requestReviewSession(child.id, request({ mode: "contributor", reviewer }));
      assert.ok(matching.ok, matching.error ?? "matching policy refused");
      assert.equal(h.starts().at(-1)?.spec.config?.model, reviewer.model);
      assert.equal(h.starts().at(-1)?.spec.review?.history?.roundBudget, fixed ? 2 : 4);
    } finally { h.db.close(); }
  }
});

test("contributor reviewer selection cannot replace current owner-configured settings", () => {
  const h = harness({ configuration: true,
    reviewSession: { ...CAPABILITY, configuration: true, contributorReviews: true } });
  try {
    h.db.reviewSettings.set(h.db.localIdentityContext().userId, null, { version: 1, roundBudget: 2, reviewers: [{
      implementer: { agentId: "claude", driver: "claude-code", context: { kind: "native" } },
      harness: "codex", model: "gpt-6.1-sol", effort: "high", allowSameFamily: false,
    }] });
    const before = h.starts().length;
    assert.match(h.svc.requestReviewSession("s1", request({ mode: "contributor",
      reviewer: { harness: "codex", model: "gpt-6.1-sol", effort: "low" } })).error!, /conflicts.*review policy/u);
    assert.equal(h.starts().length, before);
  } finally { h.db.close(); }
});

test("campaign review fields are captured at child launch and fixed policy wins over later personal changes", () => {
  const h = harness({ campaign: true, configuration: true, reviewPolicy: {
    reviewHarness: "codex", reviewModel: "gpt-6.1-sol", reviewEffort: "high", reviewRoundBudget: 2,
  } });
  try {
    const user = h.db.localIdentityContext().userId;
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 8, reviewers: [] });
    const child = campaignReviewChild(h);
    assert.equal(child.reviewPolicy?.reviewHarness, "codex");
    assert.equal(child.reviewPolicy?.reviewRoundBudget, 2);
    assert.equal(child.reviewPolicy?.source, "campaign_policy");
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 9, reviewers: [] });
    requested(h, child.id);
    const review = h.starts().at(-1)!;
    assert.equal(review.spec.review?.configuration?.model, "gpt-6.1-sol");
    assert.equal(review.spec.review?.history?.roundBudget, 2);
    assert.equal(h.db.getSession(child.id)?.reviewPolicy?.reviewRoundBudget, 2);
  } finally { h.db.close(); }
});

test("Automatic campaign fields freeze the child's personal review choices and preserve absent-row defaults", () => {
  for (const configured of [false, true]) {
    const h = harness({ campaign: true, configuration: true });
    try {
      const user = h.db.localIdentityContext().userId;
      if (configured) h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 6, reviewers: [] });
      const child = campaignReviewChild(h);
      h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 9, reviewers: [] });
      requested(h, child.id);
      const review = h.starts().at(-1)!;
      assert.equal(review.spec.review?.history?.roundBudget, configured ? 6 : 4);
      assert.equal(review.spec.review?.configuration !== undefined, configured);
    } finally { h.db.close(); }
  }
});

test("same-family campaign consent must target the actual reviewer harness", () => {
  const h = harness({ campaign: true, configuration: true, reviewPolicy: { reviewHarness: "claude-code" } });
  try {
    const user = h.db.localIdentityContext().userId;
    const rule = { implementer: { agentId: "claude", driver: "claude-code" as const, context: { kind: "native" as const } },
      harness: "codex" as const, model: "gpt-6.1-sol", effort: "high", allowSameFamily: true };
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 4, reviewers: [rule] });
    const child = campaignReviewChild(h);
    assert.equal(child.reviewPolicy?.reviewModel, "claude-opus-5-5", "a fixed Claude harness resolves its own default instead of inheriting the Codex rule's model");
    const refused = h.svc.requestReviewSession(child.id, request());
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /configured claude-code reviewer.*same-family.*Settings → Reviews/u);
    assert.equal(h.starts().filter(start => start.spec.review).length, 0, "consent refusal never falls back to another reviewer");
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 4, reviewers: [
      { ...rule, harness: "claude-code", model: "claude-opus-5-5" },
    ] });
    requested(h, child.id);
    assert.equal(h.starts().at(-1)?.spec.review?.configuration?.model, "claude-opus-5-5");
    assert.equal(h.starts().at(-1)?.spec.review?.configuration?.allowSameFamily, true);
  } finally { h.db.close(); }
});

test("a project override replaces personal same-family consent for a captured reviewer", () => {
  const h = harness({ campaign: true, configuration: true, reviewPolicy: { reviewHarness: "claude-code" } });
  try {
    const user = h.db.localIdentityContext().userId;
    const rule = { implementer: { agentId: "claude", driver: "claude-code" as const, context: { kind: "native" as const } },
      harness: "claude-code" as const, model: "claude-opus-5-5", effort: "high", allowSameFamily: true };
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 4, reviewers: [rule] });
    const child = campaignReviewChild(h);
    const project = h.db.createProject({ name: "Consent Override" });
    h.db.setSessionProject(child.id, project.id);
    h.db.reviewSettings.set(user, project.id, { version: 1, roundBudget: 4, reviewers: [
      { ...rule, harness: "codex", model: "gpt-6.1-sol" },
    ] });
    const refused = h.svc.requestReviewSession(child.id, request());
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /configured claude-code reviewer.*same-family.*Settings → Reviews/u);
    h.db.reviewSettings.set(user, project.id, null);
    requested(h, child.id);
    assert.equal(h.starts().at(-1)?.spec.review?.configuration?.allowSameFamily, true);
  } finally { h.db.close(); }
});

test("a child snapshot never overrides a later matching same-family consent revocation", () => {
  const h = harness({ campaign: true, configuration: true, reviewPolicy: { reviewHarness: "claude-code" } });
  try {
    const user = h.db.localIdentityContext().userId;
    const rule = { implementer: { agentId: "claude", driver: "claude-code" as const, context: { kind: "native" as const } },
      harness: "claude-code" as const, model: "claude-opus-5-5", effort: "high", allowSameFamily: true };
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 4, reviewers: [rule] });
    const child = campaignReviewChild(h);
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 4, reviewers: [{ ...rule, allowSameFamily: false }] });
    const refused = h.svc.requestReviewSession(child.id, request());
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /configured claude-code reviewer.*same-family.*Settings → Reviews/u);
    h.db.reviewSettings.set(user, null, { version: 1, roundBudget: 4, reviewers: [rule] });
    requested(h, child.id);
    assert.equal(h.starts().at(-1)?.spec.review?.configuration?.allowSameFamily, true);
  } finally { h.db.close(); }
});


test("a child's Automatic model remains pinned when runner defaults change and refuses when it disappears", () => {
  const h = harness({ campaign: true, configuration: true, reviewPolicy: { reviewRoundBudget: 3 } });
  try {
    const child = campaignReviewChild(h);
    assert.equal(child.reviewPolicy?.reviewModel, "gpt-6.1-sol");
    const second = campaignReviewChild(h, "second-snapshot-child");
    const codex = h.metadata.agents.find(a => a.id === "codex")!;
    codex.capabilities!.models = [{ id: "gpt-next", default: true }, { id: "gpt-6.1-sol" }];
    h.db.registerRunner(h.metadata, Date.now(), PROTOCOL_VERSION);
    requested(h, child.id);
    assert.equal(h.starts().at(-1)?.spec.review?.configuration?.model, "gpt-6.1-sol");
    codex.capabilities!.models = [{ id: "gpt-next", default: true }];
    h.db.registerRunner(h.metadata, Date.now(), PROTOCOL_VERSION);
    const refused = h.svc.requestReviewSession(second.id, request());
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /configured codex reviewer \(gpt-6.1-sol.*unavailable/u);
  } finally { h.db.close(); }
});

test("legacy campaigns keep live personal settings and all-Automatic new campaigns preserve older runners' launch", () => {
  for (const legacy of [false, true]) {
    const h = harness({ campaign: true, configuration: legacy });
    try {
      if (legacy) {
        const policy = h.db.getSession("root")!.orchestratorPolicy!;
        delete policy.reviewPolicySnapshotVersion;
        for (const key of ["reviewHarness", "reviewModel", "reviewEffort", "reviewRoundBudget"] as const) {
          delete policy.behavior[key]; delete policy.sources.behavior[key];
        }
        h.db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id='root'").run(JSON.stringify(policy));
      }
      const child = campaignReviewChild(h);
      assert.equal(child.reviewPolicy !== undefined, !legacy);
      if (legacy) h.db.reviewSettings.set(h.db.localIdentityContext().userId, null, { version: 1, roundBudget: 7, reviewers: [] });
      requested(h, child.id);
      const review = h.starts().at(-1)!;
      assert.equal(review.spec.review?.history?.roundBudget, legacy ? 7 : 4);
      assert.equal(review.spec.review?.configuration !== undefined, legacy);
    } finally { h.db.close(); }
  }
});

test("owner-launched Custom campaign admits reviews for registered-workspace children with stored workspace_path", () => {
  for (const driver of ["codex-app-server", "claude-code"] as const) {
    const h = harness({ driver, configuration: true });
    try {
      const identity = h.db.localIdentityContext();
      h.db.setUsageRateTable(new Map(["claude-opus-5-5", "gpt-6.1-sol"].map((model) => [model,
        { inputCostPerToken: 0.000001, outputCostPerToken: 0.000001, cacheReadCostPerToken: 0.000001, cacheCreationCostPerToken: 0.000001 }])));
      const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
      policy.issueScope = { repository: "picoduck/wollipog", issueNumbers: [4941], revision: 1,
        authorizedByUserId: identity.userId, authorizedAt: 1 };
      policy.issueNumbers = [4941];
      const budget: CampaignBudgetAuthority = {
        version: 1, accounting: "managed_workers_only", unpriced: "stop", costUsd: 140, toolCalls: 140, concurrency: 4, acceptedFollowUps: 0,
      };
      h.db.createHumanCampaignLaunch({
        id: "custom-root", runnerId: "r", workspaceId: "w", agentId: "claude", title: "Custom Campaign",
        useWorktree: false, driver: "claude-code", config: { model: "claude-opus-5-5" }, now: 2,
        role: "orchestrator", orchestratorPolicy: policy, creationActor: "human",
        parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
        scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } },
      }, { ...identity, kind: "human", actorId: identity.userId }, "custom-launch", "a".repeat(64), budget);
      h.db.updateSessionStatus("custom-root", "running", 3);
      h.db.setSessionWorkspacePath("custom-root", "/repo");

      const childAgent = driver === "codex-app-server" ? "codex" : "claude";
      const childModel = driver === "codex-app-server" ? "gpt-6.1-sol" : "claude-opus-5-5";
      const createdChild = h.svc.createSession({
        runnerId: "r", workspaceId: "w", agentId: childAgent, title: "Child", useWorktree: true,
        config: { model: childModel },
      }, undefined, undefined, false, false, false, { parentSessionId: "custom-root" });
      assert.ok(createdChild.ok && createdChild.data, createdChild.error ?? "child creation refused");
      const childId = createdChild.data!.id;
      h.db.updateSessionStatus(childId, "running", 4);
      // Runner snapshots populate `sessions.workspace_path` for registered workspaces too.
      h.db.setSessionWorkspacePath(childId, "/repo");
      assert.equal(h.db.getAdHocWorkspacePath(childId), "/repo");
      h.sent.length = 0;

      const before = h.db.campaignBudgets.view("custom-root")!;
      const view = requested(h, childId);
      const reviewId = view.reviewSessionId;
      const start = h.starts()[0]!;
      const allocation = h.db.campaignBudgets.allocation(reviewId)!;
      assert.equal(h.db.getSession(reviewId)!.workspaceId, "w");
      assert.equal(start.spec.workspaceId, "w");
      assert.equal(start.spec.workspacePath, "/repo");
      assert.equal(h.db.campaignBudgets.root(reviewId), "custom-root");
      assert.deepEqual(start.spec.campaignBudgetDispatch, h.db.campaignBudgets.dispatch(reviewId));
      assert.equal(start.spec.config?.costBudgetUsd, allocation.costUsd);
      assert.equal(start.spec.config?.maxToolCalls, allocation.toolCalls);
      assert.equal(h.db.campaignBudgets.view("custom-root")!.outstanding.costUsd, before.outstanding.costUsd + allocation.costUsd!);

      h.db.addSessionUsage(reviewId, { costUsd: 2.5 }, 5);
      h.db.appendEvent(reviewId, { kind: "tool_call", toolCallId: "read", title: "Read", status: "completed" }, 6);
      assert.equal(h.db.campaignBudgets.view("custom-root")!.actual.costUsd, 2.5);
      assert.equal(h.db.campaignBudgets.view("custom-root")!.actual.toolCalls, 1);

      // Reconnect recovery preserves the review session even after its snapshot records the review checkout path.
      h.db.setSessionWorkspacePath(reviewId, "/runner/review-checkout");
      h.db.updateSessionStatus(reviewId, "running", 7);
      h.sent.length = 0;
      h.svc.recoverCampaignBudgetAllocations("r");
      assert.equal(h.db.getSession(reviewId)!.status, "running");
      assert.ok(h.sent.some((message) => message.type === "rearm_governance" && message.sessionId === reviewId));
    } finally { h.db.close(); }
  }
});

test("owner-launched Custom campaign still refuses reviews outside the root's approved Location", () => {
  const scenarios = ["other-runner", "other-workspace", "ad-hoc", "refiled-directory"] as const;
  for (const scenario of scenarios) {
    const h = harness({ driver: "codex-app-server", configuration: true });
    try {
      const identity = h.db.localIdentityContext();
      h.db.setUsageRateTable(new Map(["claude-opus-5-5", "gpt-6.1-sol"].map((model) => [model,
        { inputCostPerToken: 0.000001, outputCostPerToken: 0.000001, cacheReadCostPerToken: 0.000001, cacheCreationCostPerToken: 0.000001 }])));
      const metadataWithExtraWorkspace: RunnerMetadata = {
        ...h.metadata,
        workspaces: [...h.metadata.workspaces, { id: "w2", name: "Other Repo", path: "/repo-other" }],
      };
      h.db.registerRunner(metadataWithExtraWorkspace, 2, PROTOCOL_VERSION);
      h.db.registerRunner({ ...h.metadata, runnerId: "r2", hostname: "test-2" }, 2, PROTOCOL_VERSION);

      const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
      policy.issueScope = { repository: "picoduck/wollipog", issueNumbers: [4941], revision: 1,
        authorizedByUserId: identity.userId, authorizedAt: 1 };
      policy.issueNumbers = [4941];
      const budget: CampaignBudgetAuthority = {
        version: 1, accounting: "managed_workers_only", unpriced: "stop", costUsd: 140, toolCalls: 140, concurrency: 4, acceptedFollowUps: 0,
      };
      h.db.createHumanCampaignLaunch({
        id: "custom-root", runnerId: "r", workspaceId: "w", agentId: "claude", title: "Custom Campaign",
        useWorktree: false, driver: "claude-code", config: { model: "claude-opus-5-5" }, now: 2,
        role: "orchestrator", orchestratorPolicy: policy, creationActor: "human",
        parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
        scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } },
      }, { ...identity, kind: "human", actorId: identity.userId }, "custom-launch", "b".repeat(64), budget);
      h.db.updateSessionStatus("custom-root", "running", 3);

      const childId = `child-${scenario}`;
      const runnerId = scenario === "other-runner" ? "r2" : "r";
      const workspaceId = scenario === "other-workspace" ? "w2" : scenario === "ad-hoc" ? null : "w";
      const workspacePath = scenario === "other-workspace" ? "/repo-other"
        : scenario === "ad-hoc" || scenario === "refiled-directory" ? "/elsewhere" : "/repo";
      h.db.createSession({
        id: childId, parentSessionId: "custom-root", runnerId, workspaceId, workspacePath,
        agentId: "codex", title: childId, useWorktree: true, driver: "codex-app-server",
        config: { model: "gpt-6.1-sol" }, now: 4, creationActor: "agent",
        scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } },
      });
      h.db.updateSessionStatus(childId, "running", 5);
      const membersBefore = h.db.campaignBudgets.members("custom-root");
      h.sent.length = 0;

      const refused = h.svc.requestReviewSession(childId, request());
      assert.equal(refused.ok, false, scenario);
      assert.equal(refused.status, 409, scenario);
      assert.match(refused.error!, /Custom campaign allowance requires its approved root Location and accounting support/u, scenario);
      assert.equal(h.starts().length, 0, scenario);
      assert.deepEqual(h.db.campaignBudgets.members("custom-root"), membersBefore, scenario);
    } finally { h.db.close(); }
  }
});

test("Full Control campaign review admission stays intact when the child row stores workspace_path", () => {
  const h = harness({ campaign: true, driver: "codex-app-server" });
  try {
    h.enableCampaign();
    h.db.setSessionWorkspacePath("root", "/repo");
    h.db.setSessionWorkspacePath("s1", "/repo");
    const view = requested(h);
    const start = h.starts()[0]!;
    assert.equal(h.db.getSession(view.reviewSessionId)!.workspaceId, "w");
    assert.equal(start.spec.workspaceId, "w");
    assert.equal(start.spec.workspacePath, "/repo");
    assert.equal(h.db.campaignBudgets.root(view.reviewSessionId), "root");
  } finally { h.db.close(); }
});

test("ad-hoc non-campaign review requester still forwards its ad-hoc workspacePath", () => {
  const h = harness({ driver: "codex-app-server" });
  try {
    const identity = h.db.localIdentityContext();
    h.db.createSession({
      id: "adhoc-child", runnerId: "r", workspaceId: null, workspacePath: "/repos/adhoc",
      agentId: "codex", title: "Ad-hoc", useWorktree: true, driver: "codex-app-server", config: {}, now: 4,
      creationActor: "human",
      scope: { organizationId: identity.organizationId, owner: { kind: "user", userId: identity.userId } },
    });
    h.db.updateSessionStatus("adhoc-child", "running", 5);
    const view = requested(h, "adhoc-child");
    const start = h.starts()[0]!;
    assert.equal(h.db.getSession(view.reviewSessionId)!.workspaceId, null);
    assert.equal(start.spec.workspaceId, null);
    assert.equal(start.spec.workspacePath, "/repos/adhoc");
  } finally { h.db.close(); }
});
