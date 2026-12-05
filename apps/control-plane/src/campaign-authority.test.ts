import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAppServerDriver, approvalContext } from "../../runner/src/drivers/codex-app-server.js";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL,
  type PendingApproval, type RunnerMetadata, type WorkflowDecisionResourceSnapshot,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import { SessionsService, canonicalPrMergeEnqueueCommand, normalizeWorkflowDecisionSnapshot, auditDigest } from "./sessions.js";
import { resolveOrchestratorCampaignPolicy, parseOrchestratorOverrides } from "./orchestrator-settings.js";
import type { HumanPrincipal } from "./identity.js";
import {
  campaignBoundaryCurrent, campaignClosureIssueHeld, campaignLaunchRepository, campaignOtherRepository,
  campaignScopeRepositories, evaluateCampaignAuthority, resolvedCampaignLaunchRepository,
} from "./campaign-authority.js";
import { participantScopeRefusal } from "./campaign-issue-scope.js";
import { runnerCredentialRoots, setCampaignCredentialRoots } from "../../runner/src/campaign-operation-evidence.js";
import { fakeScreenRuntime, settleScreens } from "./credential-screen-test-fixture.js";
import { CampaignRecoveryService, recoveryCoordinate } from "./campaign-recovery.js";

/** A v230 runner's attestation that resolved targets are inside the fixture worktree `/repos/test`. */
const CONTAINED = { version: 1 as const, root: "/repos/test", sessionRoot: "/repos/test" };

function harness(protocol = PROTOCOL_VERSION, workspacePath = "/repos/test", driver: "claude-code" | "codex-app-server" = "claude-code") {
  const db = ControlPlaneDb.open(":memory:");
  const identity = db.localIdentityContext();
  const principal: HumanPrincipal = { ...identity, kind: "human", actorId: identity.userId };
  const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
    workspaces: [{ id: "w", name: "Repo", path: workspacePath }],
    agents: [{ id: "claude", name: "Claude", command: "claude", args: [], env: {}, driver, context: { kind: "native" }, available: true }] };
  db.registerRunner(metadata, 1, protocol);
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  policy.issueScope = { repository: "picoduck/wollipog", issueNumbers: [2934], revision: 1,
    authorizedByUserId: principal.userId, authorizedAt: 1 };
  policy.issueNumbers = [2934];
  const make = (id: string, parentSessionId?: string) => {
    db.createSession({ id, runnerId: "r", workspaceId: "w", agentId: "claude", title: id, useWorktree: false,
      driver, now: 1, config: {}, parentSessionId,
      ...(!parentSessionId ? { role: "orchestrator", orchestratorPolicy: policy,
        parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } } } : {}) });
    db.updateSessionStatus(id, "running", 2);
  };
  make("root"); make("child", "root");
  const hub = new Hub(db);
  hub.isRunnerOnline = () => true;
  hub.sessionChangedById = () => {};
  const sent: unknown[] = [];
  hub.sendToRunner = (_id, message) => { sent.push(message); return true; };
  // A GitHub merge's closing-reference read (#3713): these pull requests close no issue.
  const request = hub.requestFromRunner.bind(hub);
  hub.requestFromRunner = async (runnerId, requestId, message, timeoutMs) => message.type === "github_merge_preflight"
    ? { type: "github_merge_preflight_result", requestId, sessionId: message.sessionId, ok: true, check: { checkedAt: 1, closures: [] } }
    : request(runnerId, requestId, message, timeoutMs);
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
  // The Decision Model is a fake harness (#4104): it answers `discusses` unless a test lists the
  // exact request text as one it would find asking for a credential, a sign-in or access.
  const asking = new Set<string>();
  const screen = fakeScreenRuntime(db, (request) =>
    [...asking].some((text) => JSON.stringify(request).includes(JSON.stringify(text).slice(1, -1))) ? { verdict: "ask" } : { verdict: "discusses" });
  svc.setDecisionRuntime(screen.runtime);
  const enable =(delegatablePolicyIds: string[] = []) => {
    const result = svc.setCampaignControl("root", { mode: "full_control", objective: "Implement #2934",
      operations: ["implementation_question", "question", "tool_approval", "policy_ask", "pr_merge", "merged_branch_deletion"],
      delegatablePolicyIds }, 1, principal);
    // The control change's own scope synchronization (#3363) is not what these tests count.
    sent.splice(0, sent.length, ...sent.filter((message) => (message as { type: string }).type !== "campaign_issue_scope"));
    return result;
  };
  const snapshot: WorkflowDecisionResourceSnapshot = { category: "implementation_question", question: "Which authentication library should we implement?",
    options: [{ optionId: "a", label: "Library A" }, { optionId: "b", label: "Library B" }] };
  // The typed route's own entry point, which screens the question before it is admitted.
  const ask = (id: string, requestId: string) => svc.createWorkflowDecisionWithVideo(id, { requestId, resourceKey: requestId, resourceSnapshot: snapshot }, () => true);
  const generic = (id: string, requestId: string, source: PendingApproval["requestSource"] = "provider_question") => svc.onSessionEvent(id, {
    kind: "question_request", requestId, occurrenceId: requestId, requestSource: source,
    questions: [{ id: "approach", question: snapshot.question, options: [{ label: "A" }, { label: "B" }] }],
  });
  return { db, hub, svc, principal, sent, enable, ask, generic, snapshot, make, asking, screen, metadata };
}

test("temporary branch creation records only a matching trusted response and never replays an uncertain intent (#4535)", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    let dispatched = 0;
    let uncertain = false;
    h.hub.requestFromRunner = async (_runner, requestId, message) => {
      assert.equal(message.type, "forge_decision_action");
      if (message.type !== "forge_decision_action") throw new Error("wrong RPC");
      assert.equal(message.action.kind, "temporary_branch_create");
      assert.equal(message.action.repository, "picoduck/wollipog");
      dispatched++;
      if (uncertain) throw new Error("lost reply");
      return { type: "forge_decision_action_result", requestId, sessionId: message.sessionId,
        occurrenceId: message.occurrenceId, outcome: "published",
        temporaryBranchProof: { defaultBranch: "main", defaultHeadSha: "c".repeat(40) } } as never;
    };
    const request = { requestId: "create-1", branch: "temporary/check", headSha: "a".repeat(40) };
    const created = await h.svc.createTemporaryBranch("child", request);
    assert.ok(created.ok, created.error ?? "creation failed");
    assert.equal(created.data!.campaignId, "root");
    assert.equal(created.data!.sessionId, "child");
    assert.deepEqual(h.db.temporaryBranchReceipts("root", "child").map((row) => ({ ...row })), [created.data]);
    assert.deepEqual((await h.svc.createTemporaryBranch("child", request)).data, created.data);
    assert.equal(dispatched, 1);
    assert.equal((await h.svc.createTemporaryBranch("child", { ...request, headSha: "b".repeat(40) })).ok, false);
    assert.equal((await h.svc.createTemporaryBranch("child", { ...request, requestId: "forged", receipt: created.data })).ok, false);
    uncertain = true;
    const lost = { ...request, requestId: "lost", branch: "temporary/lost" };
    assert.equal((await h.svc.createTemporaryBranch("child", lost)).ok, false);
    assert.equal((await h.svc.createTemporaryBranch("child", lost)).ok, false);
    assert.equal(dispatched, 2, "no second write after a lost response");
    assert.equal(h.db.temporaryBranchReceipts("root", "child").length, 1);
    uncertain = false;
    const rootCreation = await h.svc.createTemporaryBranch("root", { ...request, requestId: "root-create", branch: "temporary/root-check" });
    assert.ok(rootCreation.ok, rootCreation.error ?? "root creation failed");
    assert.equal(rootCreation.data!.sessionId, "root", "the Orchestrator also creates only for its own session");
    h.db.deleteSession("child");
    assert.equal(h.db.temporaryBranchCreation("child", request.requestId), null, "member deletion cascades its receipt rows");
    assert.equal(h.db.temporaryBranchCreation("child", "lost"), null, "unproven intents cascade too");
    assert.ok(h.db.temporaryBranchCreation("root", "root-create"));
    h.db.deleteSession("root");
    assert.equal(h.db.temporaryBranchCreation("root", "root-create"), null, "campaign deletion cascades its receipt rows");
  } finally { h.db.close(); }
});

test("temporary creation retry distinguishes a live write from an unproven intent (#4535)", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    let finish!: () => void;
    let writes = 0;
    h.hub.requestFromRunner = async (_runner, requestId, message) => {
      if (message.type !== "forge_decision_action") throw new Error("unexpected RPC");
      writes++;
      await new Promise<void>((resolve) => { finish = resolve; });
      return { type: "forge_decision_action_result", requestId, sessionId: message.sessionId,
        occurrenceId: message.occurrenceId, outcome: "published",
        temporaryBranchProof: { defaultBranch: "main", defaultHeadSha: "c".repeat(40) } } as never;
    };
    const request = { requestId: "slow-create", branch: "temporary/slow-check", headSha: "a".repeat(40) };
    const first = h.svc.createTemporaryBranch("child", request);
    const pending = await h.svc.createTemporaryBranch("child", request);
    finish();
    const created = await first;
    assert.equal(created.ok, true);
    assert.match(pending.error!, /still in progress.*same requestId/u);
    assert.equal(writes, 1);
    assert.deepEqual((await h.svc.createTemporaryBranch("child", request)).data, created.data);
    h.db.beginTemporaryBranchCreation({ id: "tbr_orphan", campaignId: "root", sessionId: "child", repository: "picoduck/wollipog",
      branch: "temporary/orphan", headSha: request.headSha, createdAt: 1 }, "orphan");
    const orphan = await h.svc.createTemporaryBranch("child", { ...request, requestId: "orphan", branch: "temporary/orphan" });
    assert.match(orphan.error!, /no proven response and will not be replayed/u);
    assert.equal(writes, 1, "an orphaned pending intent never repeats the forge mutation");
  } finally { h.db.close(); }
});

test("temporary deletion delegates only the exact campaign member's server receipt and executes behind its typed gate (#4535)", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const receipt = { id: "tbr_test", campaignId: "root", sessionId: "child", repository: "picoduck/wollipog",
      branch: "temporary/check", headSha: "a".repeat(40), createdAt: 1 };
    assert.equal(h.db.beginTemporaryBranchCreation(receipt, "creation"), true);
    h.db.finishTemporaryBranchCreation(receipt.id, true, { defaultBranch: "main", defaultHeadSha: "c".repeat(40) });
    h.make("sibling", "root");
    const snapshot = { category: "merged_branch_deletion" as const, merged: false as const,
      repository: receipt.repository, branch: receipt.branch, headSha: receipt.headSha,
      temporaryReceiptId: receipt.id, dependentPullRequests: { checkedAt: 1, open: [] } };
    const ask = (session: string, suffix: string, extra = {}) => h.svc.createWorkflowDecision(session, {
      requestId: suffix, resourceKey: suffix, resourceSnapshot: { ...snapshot, ...extra },
    });
    for (const [session, key, extra] of [["child", "missing", { temporaryReceiptId: undefined }],
      ["sibling", "other-member", {}], ["child", "moved", { headSha: "b".repeat(40) }],
      ["child", "other-repo", { repository: "other/repo" }]] as const) {
      const result = ask(session, key, extra);
      assert.ok(result.ok, result.error ?? "request failed");
      assert.equal(result.data!.authority, "human", key);
    }
    const gate = ask("child", "exact");
    assert.ok(gate.ok, gate.error ?? "request failed");
    assert.equal(gate.data!.authority, "orchestrator");
    assert.ok(gate.data!.resourceSnapshot.category === "merged_branch_deletion" && gate.data!.resourceSnapshot.merged === false);
    assert.equal(gate.data!.resourceSnapshot.creation?.sessionId, "child");
    assert.equal(gate.data!.resourceSnapshot.creation?.defaultBranch, "main");
    h.db.setSessionTitle("child", "Renamed Worktree Session", 3);
    const replay = ask("child", "exact");
    new CampaignRecoveryService(h.db, () => {}, { info() {} }).synchronize(h.db.getSession("root")!, Date.now());
    const recovered = h.db.campaignRecovery.activeObservations("root").find((item) => item.action === "answer_request" &&
      item.resource.kind === "request" && item.resource.occurrenceId === recoveryCoordinate(gate.data!.occurrenceId));
    assert.deepEqual({ replayed: replay.ok, recoveryOwner: recovered?.owner }, { replayed: true, recoveryOwner: "orchestrator" });
    assert.deepEqual(replay.data!.resourceSnapshot, gate.data!.resourceSnapshot, "the first admitted display title is stable across retries");
    assert.equal(auditDigest(gate.data!.resourceSnapshot), auditDigest(normalizeWorkflowDecisionSnapshot(gate.data!.resourceSnapshot).data),
      "admitted server creation facts preserve their digest when normalized again");
    const forged = ask("child", "forged-creation-facts", { temporaryReceiptId: undefined,
      creation: { sessionId: "sibling", sessionTitle: "Forged Creator", defaultBranch: "other", defaultHeadSha: "d".repeat(40), checkedAt: 1 } });
    assert.ok(forged.ok);
    assert.ok(forged.data!.resourceSnapshot.category === "merged_branch_deletion" && forged.data!.resourceSnapshot.merged === false);
    assert.equal(forged.data!.resourceSnapshot.creation, undefined, "client assertions cannot establish displayed proof");
    assert.equal(forged.data!.authority, "human");
    let actions = 0;
    h.hub.requestFromRunner = async (_runner, requestId, message) => {
      assert.equal(message.type, "forge_decision_action");
      if (message.type !== "forge_decision_action") throw new Error("wrong RPC");
      assert.deepEqual(message.action, { kind: "temporary_branch_deletion", repository: receipt.repository, branch: receipt.branch, headSha: receipt.headSha });
      actions++;
      return { type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId, outcome: "deleted" } as never;
    };
    const execution = { resourceDigest: gate.data!.resourceDigest };
    assert.equal((await h.svc.executeWorkflowDecision("child", gate.data!.occurrenceId, execution)).ok, false);
    assert.equal(actions, 0);
    assert.ok(h.svc.resolveDescendantRequest("root", "child", gate.data!.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve" }, () => true).ok);
    const consumed = await h.svc.consumeWorkflowDecision("child", gate.data!.occurrenceId,
      { resourceSnapshot: gate.data!.resourceSnapshot });
    assert.equal(consumed.ok, false);
    assert.equal(consumed.status, 403);
    assert.match(consumed.error!, /use execute_workflow_decision/u);
    assert.equal(h.db.workflowDecisionByOccurrence(gate.data!.occurrenceId)!.status, "approved", "direct consume neither revokes nor hands off the receipt");
    const retire = h.db.retireTemporaryBranchReceipt.bind(h.db);
    h.db.retireTemporaryBranchReceipt = (id) => { retire(id); throw new Error("interrupted result transaction"); };
    try {
      assert.throws(() => h.db.recordWorkflowDecisionForgeAction(gate.data!.occurrenceId,
        { kind: "branch_deletion", attempts: 1, outcome: "deleted", updatedAt: 2 }), /interrupted result transaction/u);
      assert.equal(h.db.workflowDecisionByOccurrence(gate.data!.occurrenceId)!.forgeAction, undefined);
      assert.equal(h.db.temporaryBranchReceipts("root", "child").length, 1, "receipt retirement rolls back with an unrecorded effect");
    } finally { h.db.retireTemporaryBranchReceipt = retire; }
    const deleted = await h.svc.executeWorkflowDecision("child", gate.data!.occurrenceId, execution);
    assert.ok(deleted.ok, deleted.error ?? "execution failed");
    assert.equal(deleted.data!.status, "consumed");
    assert.equal(actions, 1);
    assert.equal((await h.svc.executeWorkflowDecision("child", gate.data!.occurrenceId, execution)).ok, false);
    assert.equal(actions, 1);
    assert.equal(h.db.temporaryBranchReceipts("root", "child").length, 0, "known deletion retires the receipt");
    assert.equal(ask("child", "recreated-after-deletion").data!.authority, "human", "a later ref cannot borrow retired provenance");
    h.db.finishTemporaryBranchCreation(receipt.id, true);
    assert.equal(h.db.temporaryBranchReceipts("root", "child").length, 0, "late creation replies cannot resurrect retired receipts");
  } finally { h.db.close(); }
});

test("a valid temporary receipt under Custom keeps an explicit Owner Decision title (#4535)", () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const receipt = { id: "tbr_owner", campaignId: "root", sessionId: "child", repository: "picoduck/wollipog",
      branch: "temporary/owner-check", headSha: "a".repeat(40), createdAt: 1 };
    h.db.beginTemporaryBranchCreation(receipt, "owner-creation");
    h.db.finishTemporaryBranchCreation(receipt.id, true, { defaultBranch: "main", defaultHeadSha: "c".repeat(40) });
    assert.ok(h.svc.setCampaignControl("root", { mode: "custom" }, 2, h.principal).ok);
    const gate = h.svc.createWorkflowDecision("child", { requestId: "owner-delete", resourceKey: "owner-delete",
      resourceSnapshot: { category: "merged_branch_deletion", merged: false, repository: receipt.repository, branch: receipt.branch,
        headSha: receipt.headSha, temporaryReceiptId: receipt.id, dependentPullRequests: { checkedAt: 1, open: [] } } });
    assert.ok(gate.ok, gate.error ?? "owner gate failed");
    assert.equal(gate.data!.authority, "human");
    const view = h.svc.descendantRequests("root", () => true, "human");
    assert.ok(view.ok);
    assert.equal(view.data!.requests.find((item) => item.request.workflowDecision?.occurrenceId === gate.data!.occurrenceId)?.request.title,
      "Owner Decision: Delete Temporary Branch");
  } finally { h.db.close(); }
});

test("a receipt with an older peer reports unavailable delegation instead of a campaign policy choice (#4535)", () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const receipt = { id: "tbr_older_peer", campaignId: "root", sessionId: "child", repository: "picoduck/wollipog",
      branch: "temporary/older-peer", headSha: "a".repeat(40), createdAt: 1 };
    h.db.beginTemporaryBranchCreation(receipt, "older-peer-creation");
    h.db.finishTemporaryBranchCreation(receipt.id, true, { defaultBranch: "main", defaultHeadSha: "c".repeat(40) });
    h.db.registerRunner(h.metadata, 2, RUNNER_CAPABILITY_MIN_PROTOCOL.temporaryBranchReceipts - 1);
    const gate = h.svc.createWorkflowDecision("child", { requestId: "older-peer-delete", resourceKey: "older-peer-delete",
      resourceSnapshot: { category: "merged_branch_deletion", merged: false, repository: receipt.repository, branch: receipt.branch,
        headSha: receipt.headSha, temporaryReceiptId: receipt.id, dependentPullRequests: { checkedAt: 1, open: [] } } });
    assert.ok(gate.ok, gate.error ?? "older-peer gate failed");
    assert.equal(gate.data!.authority, "human");
    assert.equal(gate.data!.authorityEvaluation?.reason, "temporary_branch_peer_unsupported");
    const view = h.svc.descendantRequests("root", () => true, "human");
    assert.ok(view.ok);
    assert.equal(view.data!.requests.find((item) => item.request.workflowDecision?.occurrenceId === gate.data!.occurrenceId)?.request.title,
      "Delegation Unavailable: Delete Temporary Branch");
  } finally { h.db.close(); }
});

test("#4062 a Full Control merge is the Orchestrator's only while every issue it closes is in scope, and is never assumed to close nothing", () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const root = h.db.getSession("root")!, child = h.db.getSession("child")!;
    const head = "a".repeat(40);
    const merge = (extra: Record<string, unknown> = {}) => ({ category: "pr_merge", repository: "picoduck/wollipog", pullRequest: 7, headSha: head,
      reviewResult: "merge", requiredChecks: { headSha: head, status: "passed", checkedAt: 1, checks: [{ name: "CI", state: "passed" }] }, ...extra }) as WorkflowDecisionResourceSnapshot;
    const evaluate = (controller: typeof root, snapshot: WorkflowDecisionResourceSnapshot, protocol = PROTOCOL_VERSION) => {
      const { owner, reason, unscopedClosures } = evaluateCampaignAuthority(controller, child, protocol, snapshot, controller.parentControlPolicy, PROTOCOL_VERSION);
      return { owner, reason, ...(unscopedClosures ? { unscopedClosures } : {}) };
    };
    const delegated = { owner: "orchestrator", reason: "authorized_operation" };
    const unverified = { owner: "human", reason: "unverified_closures" };
    // A current runner reads what GitHub would close, so the declared closures are exact.
    assert.deepEqual(evaluate(root, merge()), delegated, "a Refs-only merge closes nothing");
    assert.deepEqual(evaluate(root, merge({ intendedClosures: ["picoduck/wollipog#2934"] })), delegated);
    assert.deepEqual(evaluate(root, merge({ intendedClosures: ["other/repo#2934", "picoduck/wollipog#2934", "picoduck/wollipog#3903"] })),
      { owner: "human", reason: "outside_issue_scope", unscopedClosures: ["other/repo#2934", "picoduck/wollipog#3903"] });
    // A runner older than that read (v241) proves nothing, and neither does its declaration: a pull
    // request declaring an in-scope closure could still close an unscoped issue unread.
    assert.deepEqual(evaluate(root, merge(), 241), unverified);
    assert.deepEqual(evaluate(root, merge({ intendedClosures: ["picoduck/wollipog#2934"] }), 241), unverified);
    assert.deepEqual(evaluate(root, merge({ intendedClosures: ["picoduck/wollipog#3903"] }), 241),
      { owner: "human", reason: "outside_issue_scope", unscopedClosures: ["picoduck/wollipog#3903"] });
    // A v295 runner reads a GitLab merge's closures (#3762), so it is owned exactly like a GitHub one.
    const gitlab = "gitlab.example.com/platform/wollipog";
    const control = structuredClone(root.orchestratorPolicy!.control!);
    assert.ok(control.mode === "full_control");
    control.boundary.repository = gitlab;
    const onGitlab = { ...root, orchestratorPolicy: { ...root.orchestratorPolicy!, control,
      issueScope: { ...root.orchestratorPolicy!.issueScope!, repository: gitlab } } };
    assert.equal(campaignBoundaryCurrent(onGitlab), true);
    const gitlabMerge = (extra: Record<string, unknown> = {}) =>
      merge({ repository: gitlab, mergeMethod: "merge_train", squash: false, removeSourceBranch: false, ...extra });
    assert.deepEqual(evaluate(onGitlab, gitlabMerge()), delegated, "a Refs-only GitLab merge closes nothing");
    assert.deepEqual(evaluate(onGitlab, gitlabMerge({ intendedClosures: [`${gitlab}#2934`] })), delegated);
    assert.deepEqual(evaluate(onGitlab, gitlabMerge({ intendedClosures: [`${gitlab}#2934`, `${gitlab}#3903`, "gitlab.example.com/other/project#2934"] })),
      { owner: "human", reason: "outside_issue_scope", unscopedClosures: [`${gitlab}#3903`, "gitlab.example.com/other/project#2934"] });
    // A runner older than that read (v294) proves nothing, whatever the merge declares.
    assert.deepEqual(evaluate(onGitlab, gitlabMerge(), 294), unverified);
    assert.deepEqual(evaluate(onGitlab, gitlabMerge({ intendedClosures: [`${gitlab}#2934`] }), 294), unverified);
    assert.deepEqual(evaluate(onGitlab, gitlabMerge({ intendedClosures: [`${gitlab}#3903`] }), 294),
      { owner: "human", reason: "outside_issue_scope", unscopedClosures: [`${gitlab}#3903`] });
    // A GitHub read never stands in for a GitLab one: a v242 runner's GitLab merge is unread.
    assert.deepEqual(evaluate(onGitlab, gitlabMerge(), 242), unverified);
    // A scope that no longer names a closing issue takes the merge back from the Orchestrator.
    const narrowed = { ...root, orchestratorPolicy: { ...root.orchestratorPolicy!, issueNumbers: [],
      issueScope: { ...root.orchestratorPolicy!.issueScope!, issueNumbers: [] } } };
    assert.equal(evaluate(narrowed, merge({ intendedClosures: ["picoduck/wollipog#2934"] })).reason, "outside_issue_scope");
    assert.deepEqual(evaluate(narrowed, merge()), delegated);
    // Custom campaigns keep their saved owner whatever the merge closes.
    const custom = { ...root, orchestratorPolicy: { ...root.orchestratorPolicy!, control: undefined },
      parentControlPolicy: { revision: 1, decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY, pr_merge: "orchestrator" as const } } };
    assert.deepEqual(evaluate(custom, merge({ intendedClosures: ["picoduck/wollipog#3903"] }), 241), { owner: "orchestrator", reason: "custom_owner" });
    // #4119: every reported check stands in for required ones; no checks at all is the person's in both modes.
    const reported = merge({ checksBasis: "all_reported" });
    const unchecked = merge({ checksBasis: "all_reported", requiredChecks: { headSha: head, status: "passed", checkedAt: 1, checks: [] } });
    assert.deepEqual(evaluate(root, reported), delegated);
    assert.deepEqual(evaluate(root, unchecked), { owner: "human", reason: "no_checks" });
    assert.deepEqual(evaluate(custom, unchecked), { owner: "human", reason: "no_checks" });
  } finally { h.db.close(); }
});

test("pure media authority requires both participant contract inputs and never invents missing metadata", () => {
  const h = harness(223); try {
    assert.ok(h.enable().ok);
    const root = h.db.getSession("root")!, child = h.db.getSession("child")!;
    const control = root.orchestratorPolicy!.control!;
    assert.equal(control.mode, "full_control"); if (control.mode !== "full_control") assert.fail("fixture boundary missing");
    const b = control.boundary;
    // Local pure-input fixture only. No server evidence admission, runtime or provider grant.
    b.evidenceAuthority = { version: 1, revision: b.revision, authorizedByUserId: b.authorizedByUserId,
      authorizedAt: b.authorizedAt, campaignRootSessionId: "root", repository: b.repository, objective: b.objective,
      issueScopeRevision: b.issueScopeRevision, scope: "relevant_task_evidence_only",
      destination: { kind: "session_artifacts", configurationId: "synthetic", organizationId: "synthetic",
        privacy: "private", disclosureRevision: 1 }, providers: [{ providerId: "synthetic", disclosureRevision: 1,
        retentionDisclosure: "Synthetic source input only.", reviewers: [{ driver: "claude-code", modelId: "synthetic" }] }] };
    const metadata = { id: "wollipog-paced-video-review-v1", revision: 1 };
    for (const peers of [undefined, {}, { controller: metadata }, { requester: metadata },
      { controller: metadata, requester: { id: "other", revision: 1 } }]) {
      assert.equal(evaluateCampaignAuthority(root, child, 223, h.snapshot, root.parentControlPolicy, 223, peers).owner, "human");
    }
    assert.equal(evaluateCampaignAuthority(root, child, 223, h.snapshot, root.parentControlPolicy, 223,
      { controller: metadata, requester: metadata }).owner, "orchestrator", "compatibility source input, not a live media decision");
    assert.deepEqual(h.sent, []);
  } finally { h.db.close(); }
});

test("human admission preserves defaults, mode omission, scope and provider restrictions", async () => {
  const h = harness();
  try {
    assert.equal(h.db.getSession("root")!.orchestratorPolicy?.control, undefined);
    assert.equal((await h.ask("root", "custom-root")).ok, false);
    assert.equal(parseOrchestratorOverrides({ control: { mode: "full_control" } }), null, "child overrides cannot mint a grant");
    const enabled = h.enable(); assert.ok(enabled.ok, enabled.error ?? "admission failed");
    const control = enabled.data!.orchestratorPolicy!.control!;
    assert.equal(control.mode, "full_control");
    assert.ok(control.mode === "full_control");
    assert.equal(control.boundary.authorizedByUserId, h.principal.userId);
    assert.equal(control.boundary.revision, 2);
    assert.equal(control.boundary.issueScopeRevision, 1);
    assert.equal(campaignBoundaryCurrent(enabled.data!), true);
    assert.equal(h.db.campaignProjection("root")!.decisionOwners.implementation_question, "orchestrator");
    assert.equal(h.db.campaignProjection("root")!.decisionOwners.pr_merge, "orchestrator");
    assert.equal(h.db.campaignProjection("root")!.decisionOwners.follow_up_issue_publication, "human", "unlisted operations stay human-owned");
    assert.equal(h.db.getSession("root")!.permissionMode, null, "mode does not broaden provider permissions");
    assert.equal(h.svc.setCampaignControl("root", { mode: "custom" }, 2, { ...h.principal, kind: "agent" } as unknown as HumanPrincipal).ok, false);
    assert.equal(h.svc.setCampaignControl("root", { mode: "custom" }, 1, h.principal).ok, false, "CAS refuses stale intent");
  } finally { h.db.close(); }
  const older = harness(214);
  try { assert.equal(older.enable().ok, false); assert.equal(older.db.getSession("root")!.orchestratorPolicy?.control, undefined); }
  finally { older.db.close(); }
});

test("root requests use standing authorization and child requests delegate; exact consume/replay/audience stay enforced", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    for (const id of ["root", "child"]) {
      const asked = await h.ask(id, `ask-${id}`); assert.ok(asked.ok, asked.error ?? "request failed");
      const decision = asked.data!;
      assert.equal(decision.authority, "orchestrator");
      assert.equal(decision.authorityEvaluation?.basis, id === "root" ? "standing_authorization" : "campaign_delegation");
      assert.equal(h.db.getSession(id)!.pendingRequestOwners!.requests!.find((r) => r.occurrenceId === decision.occurrenceId)!.owner, decision.authority);
      assert.equal(h.svc.resolveWorkflowDecision("root", id, decision.occurrenceId,
        { outcome: "approve", selectedOptionId: "a" }, "orchestrator", { kind: "agent", id: "root" }, () => false).ok, false);
      assert.ok(h.svc.resolveDescendantRequest("root", id, decision.occurrenceId,
        { action: "resolve_workflow_decision", outcome: "approve", selectedOptionId: "a" }, () => true).ok);
      const consumed = await h.svc.consumeWorkflowDecision(id, decision.occurrenceId, { resourceSnapshot: h.snapshot });
      assert.ok(consumed.ok, consumed.error ?? "consume failed");
      assert.equal((await h.svc.consumeWorkflowDecision(id, decision.occurrenceId, { resourceSnapshot: h.snapshot })).ok, false);
    }
    const changed = (await h.ask("child", "changed")).data!;
    assert.ok(h.svc.resolveDescendantRequest("root", "child", changed.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve", selectedOptionId: "a" }, () => true).ok);
    assert.equal((await h.svc.consumeWorkflowDecision("child", changed.occurrenceId, { resourceSnapshot: { ...h.snapshot, question: "changed" } })).ok, false);
    assert.equal(h.db.workflowDecisionByOccurrence(changed.occurrenceId)!.status, "revoked");
  } finally { h.db.close(); }
});

test("a root runner recovery action stays in the Inbox and Campaign Status under Full Control", () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    h.db.setPendingApproval("root", { requestId: "runner-recovery:test", kind: "runner_recovery",
      title: "Relaunch Orchestrator After Runner Restart", options: [{ optionId: "relaunch", name: "Relaunch Orchestrator", kind: "allow_once" }] });
    h.db.updateSessionStatus("root", "input_required", Date.now());
    const root = h.db.getSession("root")!;
    assert.equal(root.attention!.humanActions.length, 1);
    const campaign = h.db.campaignProjection("root")!;
    assert.equal(campaign.pendingRequests!.human, 1);
    assert.equal(campaign.status, "waiting_human");
    assert.equal(campaign.ownerDecisions!.total, 1);
    assert.equal(campaign.ownerDecisions!.items[0]!.category, "runner_recovery");
  } finally { h.db.close(); }
});

test("provider, parent and list projections share sensitive request ownership", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    h.generic("child", "child-planning");
    h.generic("root", "root-planning");
    // Until the Decision Model screens them (#4104), nobody may answer either question.
    assert.notEqual(h.db.getSession("root")!.pendingApproval, null, "the root's question waits for its screen");
    assert.equal(h.svc.descendantRequests("root", () => true).data!.requests[0]!.authorityEvaluation?.reason, "credential_screen_pending");
    assert.equal(h.svc.resolveDescendantRequest("root", "child", "child-planning", { action: "answer", answers: { approach: "A" } }, () => true).status, 409);
    await settleScreens();
    assert.equal(h.db.getSession("child")!.pendingRequestOwners?.orchestrator, 1);
    assert.equal(h.db.getSession("root")!.pendingApproval, null, "root provider is resumed from standing authorization");
    const requests = h.svc.descendantRequests("root", () => true).data!.requests;
    assert.equal(requests.length, 1);
    assert.ok(requests.every((r) => r.responseOwner === "orchestrator" && r.authorityEvaluation?.reason === "authorized_operation"));
    assert.equal(h.db.campaignRequestsForPrincipal(h.principal, "root")!.orchestrator, 1);
    assert.equal(h.db.listSessionsForPrincipal(h.principal).find((s) => s.id === "root")!.campaignRequests!.orchestrator, 1);
    assert.ok(h.sent.some((message) => (message as { type: string; sessionId: string }).type === "answer_question" && (message as { sessionId: string }).sessionId === "root"));
    assert.equal(h.svc.resolveDescendantRequest("root", "root", "root-planning", { action: "answer", answers: { approach: "A" } }, () => true).ok, false);
    h.generic("child", "unknown", undefined);
    await settleScreens();
    // Explicitly remove provenance: default parameters otherwise select the trusted source.
    const pending = h.db.getSession("child")!.pendingApproval!; delete pending.requestSource;
    h.db.setPendingApproval("child", pending);
    // Unverified provenance is the Orchestrator's to decide once (#2940); the Human is never asked.
    // A design question about authentication is no longer declined by a word (#4104).
    const owners = h.db.getSession("child")!.pendingRequestOwners!;
    assert.equal(owners.human, 0);
    const unknown = owners.requests!.find((r) => r.occurrenceId === "unknown")!.authorityEvaluation!;
    assert.deepEqual([unknown.owner, unknown.requestClass, unknown.disposition], ["orchestrator", "unverified_tool_effects", undefined]);
    assert.ok(h.svc.resolveDescendantRequest("root", "child", "unknown", { action: "dismiss" }, () => true).ok);
  } finally { h.db.close(); }
});

test("revocation invalidates pending and approved decisions durably and scope changes cannot preserve authority", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const approved = (await h.ask("child", "approved")).data!;
    assert.ok(h.svc.resolveDescendantRequest("root", "child", approved.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve", selectedOptionId: "a" }, () => true).ok);
    const pending = (await h.ask("root", "pending")).data!;
    const revoke = h.svc.setCampaignControl("root", { mode: "custom" }, 2, h.principal);
    assert.ok(revoke.ok, revoke.error ?? "revocation failed");
    for (const decision of [approved, pending]) assert.equal(h.db.workflowDecisionByOccurrence(decision.occurrenceId)!.status, "revoked");
    assert.equal((await h.svc.consumeWorkflowDecision("child", approved.occurrenceId, { resourceSnapshot: h.snapshot })).ok, false);
    assert.equal((await h.ask("root", "after-revoke")).ok, false);
    assert.equal(h.db.getSession("root")!.parentControlPolicy!.revision, 3);
  } finally { h.db.close(); }
});

test("Full Control cannot delegate persistent grants or Human Required provider asks", () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    h.svc.onSessionEvent("child", { kind: "permission_request", requestId: "tool", occurrenceId: "tool", requestSource: "provider_tool",
      title: "Inspect Repository", context: { toolName: "Bash", input: "cat src/implementation.ts", operation: { kind: "command", input: "cat src/implementation.ts", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }], containment: CONTAINED } } }, options: [
        { optionId: "once", name: "Allow Once", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }] });
    assert.equal(h.svc.resolveDescendantRequest("root", "child", "tool", { action: "approve", optionId: "always" }, () => true).ok, false);
    assert.equal(h.svc.resolveDescendantRequest("root", "child", "tool", { action: "approve", optionId: "once" }, () => false).ok, false);
    assert.ok(h.svc.resolveDescendantRequest("root", "child", "tool", { action: "approve", optionId: "once" }, () => true).ok);
    assert.equal(h.sent.filter((m) => (m as { type: string }).type === "resolve_permission").length, 1);
  } finally { h.db.close(); }
});

test("Codex permission-profile grants cannot be approved by Custom or Full Control root and children", () => {
  for (const fullControl of [false, true]) {
  const h = harness(PROTOCOL_VERSION, "/repos/test", "codex-app-server");
  try {
    if (fullControl) assert.ok(h.enable().ok);
    else assert.ok(h.svc.setParentControl("root", "questions_and_approvals").ok);
    for (const sessionId of ["root", "child"]) {
      const driver = new CodexAppServerDriver({ command: "codex", args: [], cwd: "/repos/test", env: {}, context: { kind: "native" }, config: { permissionMode: "on-request" } }, {
        onEvent: (event) => h.svc.onSessionEvent(sessionId, event), onStderr() {}, onExit() {},
      });
      const requests = new Map<string, (params: unknown, id: string) => Promise<unknown>>();
      (driver as unknown as { registerHandlers(peer: unknown): void }).registerHandlers({
        onRequest: (method: string, handler: (params: unknown, id: string) => Promise<unknown>) => requests.set(method, handler),
        onNotification() {},
      });
      void requests.get("item/permissions/requestApproval")!({ permissions: { network: true } }, `grant-${sessionId}`);
      const session = h.db.getSession(sessionId)!;
      if (fullControl) {
        // Full Control declines the session-wide access grant itself (#2940) and asks nobody.
        assert.equal(session.pendingApproval, null);
        const declines = h.sent.filter((m) => (m as { type: string; sessionId: string }).type === "resolve_permission" &&
          (m as { sessionId: string }).sessionId === sessionId) as Array<{ optionId: string | null }>;
        assert.deepEqual(declines.map((m) => m.optionId), ["deny"], "only the one-time reject is ever delivered");
        assert.ok(h.db.campaignProjection("root")!.recovery!.records.some((record) => record.reason === "request_declined" &&
          record.resource.sessionId === sessionId), "recorded as blocked work");
      } else {
        assert.equal(session.pendingApproval!.options[0]!.name, "Allow for Session");
        assert.equal(session.pendingApproval!.options[0]!.kind, "allow_always");
        if (sessionId === "child") assert.equal(session.pendingRequestOwners!.orchestrator, 1, "Custom may delegate rejection, never a persistent grant");
        else assert.equal(session.pendingRequestOwners, undefined, "Custom root requests stay in the direct human request card");
        assert.equal(h.svc.resolveDescendantRequest("root", sessionId, session.pendingApproval!.occurrenceId ?? `grant-${sessionId}`,
          { action: "approve", optionId: "allow" }, () => true).ok, false);
        assert.equal(h.sent.length, 0, "session grants never get standing root or delegated child admission");
      }
      assert.ok(!h.sent.some((m) => (m as { optionId?: string }).optionId === "allow"), "a persistent grant is never delivered");
      driver.dispose();
    }
  } finally { h.db.close(); }
  }
});

test("trusted in-bound auth source inspection has the same owner in every server projection", () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    for (const input of ["cat apps/control-plane/src/auth.ts", "cat src/authentication.ts"]) {
      h.svc.onSessionEvent("child", { kind: "permission_request", requestId: input, occurrenceId: input, requestSource: "provider_tool",
        title: input, context: { toolName: "commandExecution", input, operation: { kind: "command", input, cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: input.split(" ").at(-1)!, resolvedPath: `/repos/test/${input.split(" ").at(-1)!}` }], containment: CONTAINED } } },
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
      assert.equal(h.db.getSession("child")!.pendingRequestOwners?.orchestrator, 1);
      assert.equal(h.db.campaignRequestsForPrincipal(h.principal, "root")!.orchestrator, 1);
      assert.equal(h.db.listSessionsForPrincipal(h.principal).find((s) => s.id === "root")!.campaignRequests!.orchestrator, 1);
      assert.equal(h.svc.descendantRequests("root", () => true).data!.requests[0]!.authorityEvaluation!.owner, "orchestrator");
      assert.ok(h.svc.resolveDescendantRequest("root", "child", input, { action: "approve", optionId: "once" }, () => true).ok);
    }
  } finally { h.db.close(); }
});

test("root admission never allows a foreign effect, missing operation, credential request or persistent grant; it declines each once", () => {
  const cases = [
    { toolName: "commandExecution", input: "cat /unrelated/repository/README.md", operation: { kind: "command" as const, input: "cat /unrelated/repository/README.md", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "/unrelated/repository/README.md", resolvedPath: "/unrelated/repository/README.md" }] } } },
    { toolName: "commandExecution", input: "pnpm test" },
    { toolName: "commandExecution", input: "pnpm test", operation: { kind: "command" as const, input: "pnpm test", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [] } } },
    { toolName: "commandExecution", network: "requested", operation: { kind: "command" as const, input: "cat src/implementation.ts", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }] } } },
    { toolName: "commandExecution", providerPermissionExpansion: true, operation: { kind: "command" as const, input: "cat src/implementation.ts", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }] } } },
    { toolName: "UnknownTool", operation: { kind: "file" as const, path: "/repos/test/src/auth.ts" } },
    { toolName: "commandExecution", input: "cat .env", operation: { kind: "command" as const, input: "cat .env", cwd: "/repos/test" } },
    { toolName: "permissions", operation: { kind: "permission_grant" as const, lifetime: "session" as const } },
  ];
  for (const context of cases) {
    const h = harness();
    try {
      assert.ok(h.enable().ok);
      h.svc.onSessionEvent("root", { kind: "permission_request", requestId: "root-tool", occurrenceId: "root-tool",
        title: "Tool Request", requestSource: "provider_tool", context, options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" }] });
      const resolved = h.sent.filter((message) => (message as { type: string }).type === "resolve_permission") as Array<{ optionId: string | null }>;
      assert.deepEqual(resolved.map((m) => m.optionId), ["reject"], "a parked root declines what it cannot verify, once");
      assert.notEqual(h.db.campaignProjection("root")!.status, "waiting_human");
      assert.equal(h.db.campaignRequestsForPrincipal(h.principal, "root")!.human, 0);
      assert.equal(h.svc.resolveDescendantRequest("root", "root", "root-tool", { action: "approve", optionId: "once" }, () => true).ok, false);
    } finally { h.db.close(); }
  }
});

test("generic Git requests never reach the Human and are never allowed: root and child decline them once", () => {
  for (const input of ["git status --short", "git diff -- src/implementation.ts",
    "git -c core.fsmonitor=false --no-pager diff --no-ext-diff --no-textconv -- src/implementation.ts"]) {
    const h = harness();
    try {
      assert.ok(h.enable().ok);
      for (const id of ["root", "child"]) h.svc.onSessionEvent(id, {
        kind: "permission_request", requestId: id, occurrenceId: id, requestSource: "provider_tool", title: "Inspect Repository",
        context: { toolName: "commandExecution", input, operation: { kind: "command", input, cwd: "/repos/test",
          filesystem: { cwd: "/repos/test", targets: input.includes("status") ? [] : [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }] } } },
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }],
      });
      // Git can run configured helpers, so its effects never resolve to explicit targets (#2940 CR-1.1).
      const resolved = h.sent.filter((m) => (m as { type: string }).type === "resolve_permission") as Array<{ sessionId: string; optionId: string | null }>;
      assert.deepEqual(resolved.map((m) => [m.sessionId, m.optionId]), [["root", "reject"], ["child", "reject"]], "declined once each, never allowed");
      assert.notEqual(h.db.campaignProjection("root")!.status, "waiting_human");
      assert.equal(h.db.campaignRequestsForPrincipal(h.principal, "root")!.human, 0);
      assert.equal(h.db.listSessionsForPrincipal(h.principal).find((s) => s.id === "root")!.campaignRequests!.human, 0);
      assert.equal(h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined").length, 0,
        "a plain decline, not credential blocked work");
    } finally { h.db.close(); }
  }
});

test("exact root workflow admission settles one tool approval; Human Required and deny rules supersede it", async () => {
  for (const effect of [undefined, "ask", "deny"] as const) {
    const h = harness();
    try {
      assert.ok(h.enable().ok);
      const snapshot = { category: "pr_merge" as const, repository: "picoduck/wollipog", pullRequest: 123,
        headSha: "a".repeat(40), reviewResult: "merge" as const, requiredChecks: { headSha: "a".repeat(40),
          status: "passed" as const, checkedAt: Date.now(), checks: [{ name: "CI", state: "passed" as const }] } };
      const asked = h.svc.createWorkflowDecision("root", { requestId: "merge", resourceKey: "merge", resourceSnapshot: snapshot });
      assert.ok(asked.ok, asked.error ?? "request failed");
      const decision = asked.data!;
      assert.ok(h.svc.resolveDescendantRequest("root", "root", decision.occurrenceId,
        { action: "resolve_workflow_decision", outcome: "approve" }, () => true).ok);
      const command = canonicalPrMergeEnqueueCommand(snapshot);
      assert.ok((await h.svc.consumeWorkflowDecision("root", decision.occurrenceId,
        { resourceSnapshot: snapshot, action: { kind: "pr_merge_enqueue", command } })).ok);
      if (effect) h.db.upsertGovernancePolicy({ policyId: "protected", name: "Protected", effect,
        priority: 1, enabled: true, scope: { toolName: "Bash" }, ...(effect === "ask" ? { conditions: { humanRequired: true } } : {}) }, Date.now());
      h.svc.onSessionEvent("root", { kind: "permission_request", requestId: "enqueue", occurrenceId: "enqueue", requestSource: "provider_tool",
        title: "Enqueue PR", context: { toolName: "Bash", input: command }, options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
      const after = h.db.workflowDecisionByOccurrence(decision.occurrenceId)!;
      assert.equal(after.status, effect ? "approved" : "consumed");
      if (effect === "ask") {
        assert.equal(h.db.getSession("root")!.pendingApproval!.humanRequired, true);
        assert.equal(h.svc.resolveDescendantRequest("root", "root", "enqueue", { action: "approve", optionId: "once" }, () => true).ok, false);
      }
      if (!effect) {
        assert.equal(h.db.getSession("root")!.pendingApproval, null);
        assert.equal(h.sent.filter((message) => (message as { type: string }).type === "resolve_permission").length, 1);
      }
    } finally { h.db.close(); }
  }
});

test("root admission follows physical targets and refuses source symlinks escaping to benign or protected fixtures", () => {
  const directory = mkdtempSync(join(tmpdir(), "campaign-symlink-boundary-"));
  const repo = join(directory, "repo"); mkdirSync(repo);
  mkdirSync(join(directory, ".codex"));
  writeFileSync(join(directory, "outside.ts"), "export const benign = true;\n");
  writeFileSync(join(directory, ".codex/auth.json"), "{\"fixture\":true}\n");
  symlinkSync(join(directory, "outside.ts"), join(repo, "outside.ts"));
  symlinkSync(join(directory, ".codex/auth.json"), join(repo, "authentication.ts"));
  const h = harness(PROTOCOL_VERSION, repo, "codex-app-server");
  try {
    assert.ok(h.enable().ok);
    for (const path of ["outside.ts", "authentication.ts"]) {
      const context = approvalContext("item/commandExecution/requestApproval", { command: `cat ${path}`, cwd: repo,
        operation: { filesystem: { targets: [{ path, resolvedPath: join(repo, path) }] } } }, false);
      assert.equal(context.operation?.filesystem?.targets[0]?.resolvedPath, path === "outside.ts" ? join(directory, path) : join(directory, ".codex/auth.json"), "runner resolves targets; provider claims cannot supply evidence");
      h.svc.onSessionEvent("root", { kind: "permission_request", requestId: path, occurrenceId: path, requestSource: "provider_tool",
        title: "Inspect Source", context, options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
      const evaluation = h.svc.descendantRequests("root", () => true).data!.requests.find((r) => r.occurrenceId === path)?.authorityEvaluation
        ?? h.db.getSession("root")!.pendingRequestOwners?.requests?.find((r) => r.occurrenceId === path)?.authorityEvaluation;
      const declined = h.sent.filter((m) => (m as { type: string; requestId: string }).type === "resolve_permission" &&
        (m as { requestId: string }).requestId === path) as Array<{ optionId: string | null }>;
      assert.deepEqual(declined.map((m) => m.optionId), [null], "an escaping source path is declined, never allowed");
      assert.ok(!evaluation || evaluation.disposition === "decline");
    }
    // A symlink into a credential store is declined as secrets, and recorded as blocked work.
    assert.ok(h.db.campaignProjection("root")!.recovery!.records.some((record) => record.reason === "request_declined" &&
      record.state === "blocked" && record.resource.sessionId === "root"));
  } finally { h.db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("resolved symlinks into Wollipog's own provider homes and data directory are declined as secrets, not decided", () => {
  const directory = mkdtempSync(join(tmpdir(), "campaign-runner-roots-"));
  const dataDir = join(directory, "data"); const profileRoot = join(directory, "home/.agent-manager/profiles");
  const repo = join(dataDir, "worktrees/repo");
  for (const dir of [join(dataDir, "agent-control"), join(dataDir, "provider-accounts/acct"), join(profileRoot, "profile-1"), join(repo, "src")]) {
    mkdirSync(dir, { recursive: true });
  }
  // Names deliberately unlike any credential pattern: only the runner's known roots can catch them.
  const stores = { agentControl: join(dataDir, "agent-control/session.cli"), account: join(dataDir, "provider-accounts/acct/settings.toml"),
    profile: join(profileRoot, "profile-1/state.bin") };
  for (const file of Object.values(stores)) writeFileSync(file, "synthetic\n");
  writeFileSync(join(repo, "src/plain.ts"), "export const plain = true;\n");
  for (const [name, target] of Object.entries(stores)) symlinkSync(target, join(repo, `src/${name}.ts`));
  setCampaignCredentialRoots(() => runnerCredentialRoots({ dataDir, worktreeRoot: join(dataDir, "worktrees"), profileRoot,
    providerAccountDirectories: [join(dataDir, "provider-accounts/acct")], agentEnvs: [], workspacePaths: [repo], userHome: join(directory, "home") }));
  const h = harness(PROTOCOL_VERSION, repo, "codex-app-server");
  try {
    assert.ok(h.enable().ok);
    for (const name of Object.keys(stores)) {
      const context = approvalContext("item/commandExecution/requestApproval", { command: `cat src/${name}.ts`, cwd: repo }, false, undefined, repo);
      assert.equal(context.operation?.filesystem?.targets[0]?.credentialStore, true, `${name}: the runner marks the resolved target`);
      for (const id of ["root", "child"]) {
        const evaluation = evaluateCampaignAuthority(h.db.getSession("root")!, { ...h.db.getSession(id)!, repositoryRoot: repo }, PROTOCOL_VERSION,
          { requestId: name, occurrenceId: name, kind: "permission", title: "Inspect", requestSource: "provider_tool", context,
            options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
        assert.deepEqual([evaluation.disposition, evaluation.requestClass], ["decline", "secrets_and_sign_in"], `${name} for ${id}`);
      }
    }
    // A managed worktree inside the data directory still holds ordinary, decidable repository code.
    const plain = approvalContext("item/commandExecution/requestApproval", { command: "cat src/plain.ts", cwd: repo }, false, undefined, repo);
    assert.equal(plain.operation?.filesystem?.containment?.root, realpathSync(repo), "the runner attests worktree containment");
    assert.equal(plain.operation?.filesystem?.targets[0]?.credentialStore, undefined);
    assert.equal(evaluateCampaignAuthority(h.db.getSession("root")!, { ...h.db.getSession("child")!, repositoryRoot: repo }, PROTOCOL_VERSION,
      { requestId: "plain", occurrenceId: "plain", kind: "permission", title: "Inspect", requestSource: "provider_tool", context: plain,
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] }).disposition, undefined);
  } finally {
    setCampaignCredentialRoots(() => ({ roots: [], except: [] }));
    h.db.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test("the worktree allowlist declines a repository alias to a credential file kept outside its directory (CR-3.2)", () => {
  const directory = mkdtempSync(join(tmpdir(), "campaign-allowlist-"));
  const repo = join(directory, "repo"); mkdirSync(join(repo, "src"), { recursive: true });
  const home = join(directory, "home"); mkdirSync(join(home, ".codex"), { recursive: true });
  const vault = join(directory, "vault"); mkdirSync(vault);
  // The credential file is itself a symlink to an external backing file no denylist names.
  writeFileSync(join(vault, "provider-state.bin"), "{\"synthetic\":true}\n");
  symlinkSync(join(vault, "provider-state.bin"), join(home, ".codex/auth.json"));
  symlinkSync(join(vault, "provider-state.bin"), join(repo, "src/alias.ts"));
  writeFileSync(join(repo, "src/plain.ts"), "export const plain = true;\n");
  const h = harness(PROTOCOL_VERSION, repo, "codex-app-server");
  try {
    assert.ok(h.enable().ok);
    const context = approvalContext("item/commandExecution/requestApproval", { command: "cat src/alias.ts", cwd: repo }, false, undefined, repo);
    assert.equal(context.operation?.filesystem?.targets[0]?.resolvedPath, realpathSync(join(vault, "provider-state.bin")));
    assert.equal(context.operation?.filesystem?.containment, undefined, "the real target leaves the worktree, so nothing is attested");
    h.svc.onSessionEvent("child", { kind: "permission_request", requestId: "alias", occurrenceId: "alias", requestSource: "provider_tool",
      title: "Inspect Source", context, options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
    const resolved = h.sent.filter((m) => (m as { type: string }).type === "resolve_permission") as Array<{ optionId: string | null }>;
    assert.deepEqual(resolved.map((m) => m.optionId), ["reject"], "declined once, never allowed");
    assert.equal(h.svc.resolveDescendantRequest("root", "child", "alias", { action: "approve", optionId: "once" }, () => true).ok, false);
  } finally { h.db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("evidence from an older runner is unresolved and declined, even if it claims containment (CR-3.1)", () => {
  for (const protocol of [229, PROTOCOL_VERSION]) {
    const h = harness(protocol);
    try {
      assert.ok(h.enable().ok);
      h.svc.onSessionEvent("child", { kind: "permission_request", requestId: "tool", occurrenceId: "tool", requestSource: "provider_tool",
        title: "Inspect Repository", context: { toolName: "Bash", input: "cat src/implementation.ts", operation: { kind: "command", input: "cat src/implementation.ts",
          cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }],
            containment: CONTAINED } } },
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
      const resolved = h.sent.filter((m) => (m as { type: string }).type === "resolve_permission") as Array<{ optionId: string | null }>;
      if (protocol === 229) {
        assert.deepEqual(resolved.map((m) => m.optionId), ["reject"], "a v229 runner cannot attest containment: declined, not approvable");
      } else {
        assert.equal(resolved.length, 0, "a v230 containment attestation leaves it for the Orchestrator");
        assert.ok(h.svc.resolveDescendantRequest("root", "child", "tool", { action: "approve", optionId: "once" }, () => true).ok);
      }
    } finally { h.db.close(); }
  }
});

test("credential roots cover default and configured provider homes, session homes, and a dedicated agent HOME whole", () => {
  const roots = runnerCredentialRoots({ dataDir: "/d", worktreeRoot: "/d/worktrees", profileRoot: "/u/.agent-manager/profiles",
    providerAccountDirectories: ["/d/provider-accounts/a"],
    // The runner's own env, an agent (indirections resolved), and a session launch env.
    agentEnvs: [{ CODEX_HOME: "/runner/codex" }, { HOME: "/accounts/codex-b" }, { HOME: "/u" }, { CLAUDE_CONFIG_DIR: "/cfg/claude" }],
    credentialHomes: ["/d/provider-homes/session-1", undefined, "relative/ignored"],
    workspacePaths: ["/u/src/repo"], userHome: "/u" });
  assert.deepEqual(roots.roots, ["/d", "/u/.agent-manager/profiles", "/d/provider-accounts/a",
    // An agent with no configured home uses these, so they are always screened.
    "/u/.claude", "/u/.codex", "/u/.gemini", "/u/.pi", "/u/.claude.json", "/d/provider-homes/session-1",
    "/runner/codex", "/accounts/codex-b", "/u/.claude", "/u/.codex", "/u/.gemini", "/u/.pi", "/cfg/claude"]);
  assert.deepEqual(roots.except, ["/d/worktrees"]);
});

test("a shell pattern that can reach a credential store through a symlink is declined for root and child, never approvable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "campaign-glob-boundary-"));
  const repo = join(directory, "repo"); mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(directory, ".codex"));
  writeFileSync(join(repo, "src/regular.ts"), "benign repository fixture\n");
  writeFileSync(join(directory, ".codex/auth.json"), "{\"synthetic\":true}\n");
  // The glob matches a symlink into a synthetic credential store the runner cannot see through it.
  symlinkSync(join(directory, ".codex/auth.json"), join(repo, "src/link.ts"));
  try {
    for (const command of ["cat src/*.ts", "cat src/?ink.ts", `cat ${repo}/src/*.ts`, `cat ${repo}/src/?ink.ts`]) {
      const h = harness(PROTOCOL_VERSION, repo, "codex-app-server");
      try {
        assert.ok(h.enable().ok);
        const context = approvalContext("item/commandExecution/requestApproval", { command, cwd: repo }, false);
        assert.equal(context.operation?.filesystem, undefined, "the runner cannot resolve a shell pattern");
        for (const id of ["root", "child"]) h.svc.onSessionEvent(id, {
          kind: "permission_request", requestId: id, occurrenceId: id, requestSource: "provider_tool",
          title: "Inspect Source", context, options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }],
        });
        const resolved = h.sent.filter((m) => (m as { type: string }).type === "resolve_permission") as Array<{ sessionId: string; optionId: string | null }>;
        assert.deepEqual(resolved.map((m) => [m.sessionId, m.optionId]), [["root", null], ["child", null]], "declined once each");
        assert.ok(!resolved.some((m) => m.optionId === "once"), "no allow ever reaches the runner");
        // Even if a decline had not been delivered, the Orchestrator could never approve it.
        h.svc.onSessionEvent("child", { kind: "permission_request", requestId: "again", occurrenceId: "again", requestSource: "provider_tool",
          title: "Inspect Source", context, options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
        assert.equal(h.svc.resolveDescendantRequest("root", "child", "again", { action: "approve", optionId: "once" }, () => true).ok, false);
        assert.notEqual(h.db.campaignProjection("root")!.status, "waiting_human");
        assert.equal(h.db.campaignRequestsForPrincipal(h.principal, "root")!.human, 0);
        assert.equal(h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined").length, 0,
          "a plain decline, not credential blocked work");
        // The child is told once, content-safely, to retry with explicit paths; the root is not woken.
        await new Promise((resolve) => setImmediate(resolve));
        const guidance = h.sent.filter((m) => JSON.stringify(m).includes("could not resolve every file it would touch to a real path inside this session's worktree")) as Array<{ sessionId?: string }>;
        assert.equal(guidance.length, 1);
        assert.equal(JSON.stringify(guidance[0]).includes("src/"), false, "the guidance never repeats the command or path");
        assert.ok(!JSON.stringify(guidance[0]).includes("\"root\""), "the parked root is not prompted for its own decline");
      } finally { h.db.close(); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("pending root requests settle on human admission; unavailable delivery becomes a disclosed human exception", () => {
  for (const available of [true, false]) {
    const h = harness();
    try {
      // A verified one-time effect: the allow path a root's standing authorization still answers.
      h.svc.onSessionEvent("root", { kind: "permission_request", requestId: "already-parked", occurrenceId: "already-parked", requestSource: "provider_tool",
        title: "Inspect Repository", context: { toolName: "Bash", input: "cat src/implementation.ts", operation: { kind: "command", input: "cat src/implementation.ts", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }], containment: CONTAINED } } },
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
      assert.ok(h.db.getSession("root")!.pendingApproval);
      if (!available) (h.svc as unknown as { hub: Hub }).hub.sendToRunner = () => false;
      assert.ok(h.enable().ok);
      const root = h.db.getSession("root")!;
      if (available) assert.equal(root.pendingApproval, null);
      else {
        assert.equal(root.pendingApproval!.standingAdmissionFailure, "provider_delivery_unavailable");
        assert.equal(root.pendingRequestOwners!.human, 1);
        assert.equal(root.pendingRequestOwners!.requests![0]!.authorityEvaluation!.reason, "provider_delivery_unavailable");
        assert.equal(h.db.campaignProjection("root")!.status, "waiting_human");
        const { standingAdmissionFailure: _serverField, ...runnerPending } = root.pendingApproval!;
        h.db.setPendingApproval("root", runnerPending);
        assert.equal(h.db.getSession("root")!.pendingApproval!.standingAdmissionFailure, "provider_delivery_unavailable", "same-occurrence runner metadata cannot erase the server exception");
        h.db.setPendingApproval("root", { ...runnerPending, occurrenceId: "fresh-occurrence" });
        assert.equal(h.db.getSession("root")!.pendingApproval!.standingAdmissionFailure, undefined, "a fresh occurrence does not inherit an old delivery exception");
      }
    } finally { h.db.close(); }
  }
});

test("a root's own pending typed decision never blocks its standing allow of a verified effect (#2940)", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const own = await h.ask("root", "own-decision");
    assert.ok(own.ok, own.error ?? "own decision");
    assert.equal(own.data!.status, "pending");
    assert.ok(h.db.getSession("root")!.pendingRequestOwners!.requests!.some((r) => r.occurrenceId === own.data!.occurrenceId), "the root holds its own typed decision");
    h.svc.onSessionEvent("root", { kind: "permission_request", requestId: "root-tool", occurrenceId: "root-tool", requestSource: "provider_tool",
      title: "Inspect Repository", context: { toolName: "Bash", input: "cat src/implementation.ts", operation: { kind: "command", input: "cat src/implementation.ts", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }], containment: CONTAINED } } },
      options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
    const resolved = h.sent.filter((m) => (m as { type: string }).type === "resolve_permission") as Array<{ sessionId: string; requestId: string; optionId: string }>;
    assert.deepEqual(resolved.map((m) => [m.sessionId, m.requestId, m.optionId]), [["root", "root-tool", "once"]],
      "the parked root is allowed once instead of waiting on a request only it could answer");
    assert.equal(h.db.workflowDecisionByOccurrence(own.data!.occurrenceId)!.status, "pending", "its own typed decision is untouched");
  } finally { h.db.close(); }
});

test("live Human Required, deny and withdrawn asks have the same effective owner in every projection and resolution", () => {
  for (const change of ["human", "deny", "disabled"] as const) {
    const h = harness();
    try {
      const rule = { policyId: "delegated", name: "Delegate Inspection", effect: "ask" as const, priority: 1,
        enabled: true, scope: { toolName: "Bash" } };
      h.db.upsertGovernancePolicy(rule, Date.now());
      assert.ok(h.enable(["delegated"]).ok);
      h.svc.onSessionEvent("child", { kind: "permission_request", requestId: "live-rule", occurrenceId: "live-rule", requestSource: "provider_tool",
        title: "Inspect Repository", context: { toolName: "Bash", input: "cat src/implementation.ts", operation: { kind: "command", input: "cat src/implementation.ts", cwd: "/repos/test", filesystem: { cwd: "/repos/test", targets: [{ path: "src/implementation.ts", resolvedPath: "/repos/test/src/implementation.ts" }], containment: CONTAINED } } },
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
      assert.equal(h.db.getSession("child")!.pendingRequestOwners!.orchestrator, 1);
      assert.equal(h.db.listSessionsForPrincipal(h.principal).find((s) => s.id === "root")!.campaignRequests!.orchestrator, 1, "seed the cached list before changing policy");
      h.db.upsertGovernancePolicy({ ...rule, ...(change === "human" ? { conditions: { humanRequired: true } }
        : change === "deny" ? { effect: "deny" } : { enabled: false }) }, Date.now());
      assert.equal(h.db.getSession("child")!.pendingRequestOwners!.human, 1);
      assert.equal(h.db.campaignRequestsForPrincipal(h.principal, "root")!.human, 1);
      assert.equal(h.db.listSessionsForPrincipal(h.principal).find((s) => s.id === "root")!.campaignRequests!.human, 1);
      assert.equal(h.db.campaignProjection("root")!.status, "waiting_human");
      const human = h.svc.descendantRequests("root", () => true, "human").data!.requests[0]!;
      assert.equal(human.authorityEvaluation!.reason, "human_required_rule");
      assert.equal(h.svc.resolveDescendantRequest("root", "child", "live-rule", { action: "approve", optionId: "once" }, () => true).ok, false);
      assert.equal(h.sent.length, 0);
    } finally { h.db.close(); }
  }
});

test("model ask declines provider questions and holds typed questions for owner classification (#4542)", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    for (const question of ["Which password should I use?", "Which credentials should we use to implement the feature?"]) {
      h.asking.add(question);
      h.svc.onSessionEvent("root", { kind: "question_request", requestId: question, occurrenceId: question,
        requestSource: "provider_question", questions: [{ id: "value", question, options: [{ label: "A" }, { label: "B" }] }] });
      await settleScreens();
      const delivered = h.sent.filter((m) => (m as { type: string; requestId: string }).type === "answer_question" &&
        (m as { requestId: string }).requestId === question) as Array<{ action: string; answers: Record<string, unknown> }>;
      assert.deepEqual(delivered.map((m) => [m.action, Object.keys(m.answers).length]), [["dismiss", 0]], "the question is dismissed");
      const typed = await h.svc.createWorkflowDecisionWithVideo("child", { requestId: question, resourceKey: question,
        resourceSnapshot: { ...h.snapshot, question } }, () => true);
      assert.ok(typed.ok);
      assert.equal(typed.data?.authority, "human");
      assert.equal(typed.data?.authorityEvaluation?.reason, "credential_screen_review");
    }
    const blocked = h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined");
    assert.deepEqual(blocked.map((record) => [record.resource.sessionId, record.state, record.effectiveOwner]).sort(),
      [["root", "blocked", "orchestrator"]], "only provider questions are automatically declined");
    for (const record of blocked) assert.doesNotMatch(JSON.stringify(record), /password|credentials should/iu, "content-safe");
  } finally { h.db.close(); }
});

test("a typed credential-handling design question reaches the Orchestrator; the floor declines values and stores with no model call (#3844, #4104)", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const design: WorkflowDecisionResourceSnapshot = { category: "implementation_question",
      question: "Should importing a provider sign-in copy an API key, move an OAuth sign-in, or be unsupported?",
      options: [{ optionId: "copy", label: "Copy the API key" }, { optionId: "move", label: "Move the OAuth sign-in" },
        { optionId: "none", label: "Not supported" }], recommendedOptionId: "none" };
    const ask = (requestId: string, resourceSnapshot: WorkflowDecisionResourceSnapshot, sessionId = "child") =>
      h.svc.createWorkflowDecisionWithVideo(sessionId, { requestId, resourceKey: requestId, resourceSnapshot }, () => true);
    // The root decides the same question through its own typed route, as its question notice says.
    const rootAsked = await ask("root-import-design", design, "root");
    assert.ok(rootAsked.ok, rootAsked.error ?? "root request failed");
    assert.equal(rootAsked.data!.authorityEvaluation?.basis, "standing_authorization");
    assert.equal(rootAsked.data!.authorityEvaluation?.credentialScreen?.verdict, "discusses");
    assert.ok(h.svc.resolveDescendantRequest("root", "root", rootAsked.data!.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve", selectedOptionId: "none" }, () => true).ok);
    assert.ok((await h.svc.consumeWorkflowDecision("root", rootAsked.data!.occurrenceId, { resourceSnapshot: design })).ok);
    const asked = await ask("import-design", design);
    assert.ok(asked.ok, asked.error ?? "request failed");
    assert.equal(asked.data!.authority, "orchestrator");
    assert.equal(asked.data!.authorityEvaluation?.disposition, undefined, "decided, not declined");
    assert.ok(h.svc.resolveDescendantRequest("root", "child", asked.data!.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve", selectedOptionId: "none" }, () => true).ok);
    assert.ok((await h.svc.consumeWorkflowDecision("child", asked.data!.occurrenceId, { resourceSnapshot: design })).ok);
    const option = (label: string): WorkflowDecisionResourceSnapshot => ({ ...design, options: [{ optionId: "none", label: "Not supported" }, { optionId: "b", label }] });
    // The floor: a credential literal or a credential store declines with no model call at all.
    const calls = h.screen.calls.length;
    for (const [requestId, snapshot] of [
      ["key-literal", option("Copy sk-abcdefghijklmnop into the profile")],
      ["credential-path", option("Copy ~/.codex/auth.json into the profile")],
      ["backticked-env", { ...design, question: "Should we load `.env` for the import feature?" }],
    ] satisfies Array<[string, WorkflowDecisionResourceSnapshot]>) for (const sessionId of ["child", "root"]) {
      const declined = await ask(`${sessionId}-${requestId}`, snapshot, sessionId);
      assert.equal(declined.status, 403, `${sessionId} ${requestId}`);
    }
    assert.equal(h.screen.calls.length, calls, "the floor never consults the Decision Model");
    // A model ask on a typed question requires the owner's classification (#4542).
    for (const [requestId, snapshot] of [
      ["key-value", { ...design, question: "What API key value should the importer use?" }],
      ["sign-in", option("Sign in to the provider now")],
      ["grant", option("Grant the importer access to the provider account")],
      ["tell-me", option("Tell me the API key")],
      ["bare-host", option("Copy the API key to metrics.example.test")],
    ] satisfies Array<[string, WorkflowDecisionResourceSnapshot]>) for (const sessionId of ["child", "root"]) {
      const snapshotText = snapshot.category === "implementation_question" ? snapshot.options.at(-1)!.label : "";
      h.asking.add(requestId === "key-value" ? "What API key value should the importer use?" : snapshotText);
      const declined = await ask(`${sessionId}-${requestId}`, snapshot, sessionId);
      assert.equal(declined.data?.authority, "human", `${sessionId} ${requestId}`);
    }
    assert.equal(h.db.pendingWorkflowDecisionsForController("root").length, 10, "model asks remain held for classification");
    const blocked = h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined");
    assert.deepEqual(blocked.map((record) => [record.resource.sessionId, record.state]).sort(), [["child", "blocked"], ["root", "blocked"]]);
  } finally { h.db.close(); }
});

test("questions that only mention credentials or permissions reach their owner; genuine requests are recorded as request_declined (#3913, #4104)", async () => {
  const h = harness();
  try {
    assert.ok(h.enable().ok);
    const declinedRecords = () => h.db.campaignProjection("root")!.recovery?.records.filter((record) => record.reason === "request_declined") ?? [];
    const ask = (sessionId: string, requestId: string, question: string) => h.svc.createWorkflowDecisionWithVideo(sessionId, { requestId, resourceKey: requestId,
      resourceSnapshot: { category: "implementation_question", question, options: [{ optionId: "continue", label: "Continue" }, { optionId: "stop", label: "Stop" }] } }, () => true);
    const provider = (sessionId: string, requestId: string, question: string) => h.svc.onSessionEvent(sessionId, { kind: "question_request", requestId,
      occurrenceId: requestId, requestSource: "provider_question", questions: [{ id: "choice", question, options: [{ label: "Continue" }, { label: "Stop" }] }] });
    const dismissed = (requestId: string) => h.sent.some((m) => (m as { type: string; requestId: string; action?: string }).type === "answer_question" &&
      (m as { requestId: string }).requestId === requestId && (m as { action?: string }).action === "dismiss");
    const mentionOnly = [
      "Option B would widen the workflow's read-only, secret-free permissions so it can poll the GitHub Actions API. Which option should the design take?",
      "Should the design grant its job the actions: read permission so it can poll the GitHub Actions API?",
      "Option A would need the CI token to read the GitHub Actions API. Which design should we take?",
      "The child's question was refused because the campaign cannot supply credentials. Should I continue without that design input?",
    ];
    for (const [index, question] of mentionOnly.entries()) {
      provider("child", `child-mention-${index}`, question);
      await settleScreens();
      const request = h.svc.descendantRequests("root", () => true).data!.requests.find((r) => r.occurrenceId === `child-mention-${index}`);
      assert.equal(request?.responseOwner, "orchestrator", question);
      assert.equal(request?.authorityEvaluation?.disposition, undefined, `reaches the Orchestrator: ${question}`);
      assert.ok(!dismissed(`child-mention-${index}`), question);
      for (const sessionId of ["child", "root"]) {
        const typed = await ask(sessionId, `${sessionId}-typed-mention-${index}`, question);
        assert.ok(typed.ok, `${sessionId} typed: ${typed.error ?? question}`);
        assert.equal(typed.data!.authorityEvaluation?.disposition, undefined, question);
      }
      provider("root", `root-mention-${index}`, question);
      await settleScreens();
      assert.ok(dismissed(`root-mention-${index}`), `a root's own question is dismissed: ${question}`);
    }
    assert.equal(declinedRecords().length, 0, "nothing that only mentions credentials is blocked work");
    for (const [index, question] of ["Please paste your GitHub token here", "Grant this session wider provider access for the design.",
      "The campaign cannot supply credentials, so paste one here for the design."].entries()) {
      h.asking.add(question);
      provider("child", `child-genuine-${index}`, question);
      await settleScreens();
      assert.ok(dismissed(`child-genuine-${index}`), `declined, never forwarded: ${question}`);
      for (const sessionId of ["child", "root"]) {
        const typed = await ask(sessionId, `${sessionId}-typed-genuine-${index}`, question);
        assert.equal(typed.data?.authority, "human", `${sessionId} typed: ${question}`);
      }
      provider("root", `root-genuine-${index}`, question);
      await settleScreens();
      assert.ok(dismissed(`root-genuine-${index}`), question);
    }
    assert.deepEqual(declinedRecords().map((record) => [record.resource.sessionId, record.state, record.effectiveOwner]).sort(),
      [["child", "blocked", "orchestrator"], ["root", "blocked", "orchestrator"]], "one blocked record per session and class");
  } finally { h.db.close(); }
});

test("a real parked root NDJSON provider resumes after its dismissed question and one-time auth-file approval without another agent call", { timeout: 10_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "campaign-root-authority-"));
  mkdirSync(join(root, "src")); writeFileSync(join(root, "src/authentication.ts"), "export const implementation = true;\n");
  const h = harness(PROTOCOL_VERSION, root, "codex-app-server");
  const events: string[] = [];
  const stderr: string[] = [];
  const driver = new CodexAppServerDriver({ command: process.execPath,
    args: [fileURLToPath(new URL("../../runner/src/drivers/fixtures/fake-codex-app-server.mjs", import.meta.url)), "full-control-root"],
    cwd: root, env: {}, config: { permissionMode: "on-request" }, context: { kind: "native" } }, {
    onEvent: (payload) => {
      if (payload.kind === "agent_message") events.push(payload.text);
      if (payload.kind === "question_request" || payload.kind === "permission_request") {
        h.svc.onSessionEvent("root", { ...payload, occurrenceId: `occurrence-${payload.requestId}` });
      }
    }, onStderr: (text) => stderr.push(text), onExit() {},
  });
  const hub = (h.svc as unknown as { hub: Hub }).hub;
  hub.sendToRunner = (_runnerId, message) => {
    h.sent.push(message);
    if (message.type === "answer_question") return driver.answerQuestion(message.requestId, message.answers, message.action);
    if (message.type === "resolve_permission") return driver.resolvePermission(message.requestId, message.optionId);
    return true;
  };
  try {
    assert.ok(h.enable().ok);
    await driver.initialize(); await driver.newSession(root);
    assert.equal(await driver.prompt("Implement the approved authentication feature."), "end_turn", stderr.join("\n"));
    assert.ok(events.includes("Root continued autonomously."));
    assert.equal(h.db.getSession("root")!.pendingApproval, null);
    assert.deepEqual(h.sent.filter((m) => (m as { type: string }).type === "answer_question").map((m) => (m as { action: string }).action), ["dismiss"],
      "the root's own question is dismissed, never answered with its recommended option");
    assert.equal(h.sent.filter((m) => (m as { type: string }).type === "resolve_permission").length, 1);
    assert.ok(h.db.listGovernanceAudit("root").filter((a) => a.stage === "resolution").every((a) => a.actor.kind === "system"));
  } finally { driver.dispose(); h.db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("seed-granted Custom campaign helpers resolve launch repository, other repositories, and scope repositories, and fail closed on conflicts (#5088)", () => {
  const basePolicy = () => resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");

  // 1. Seed-granted Custom without recorded repositories.
  const seedOnly = basePolicy();
  seedOnly.issueNumbers = [5088];
  seedOnly.issueNumbersSource = "human_launch_request";
  seedOnly.issueNumbersRepository = "Team/Repo";
  const seedOnlyRoot = { orchestratorPolicy: seedOnly };
  assert.equal(resolvedCampaignLaunchRepository(seedOnlyRoot), "team/repo");
  assert.equal(campaignLaunchRepository(seedOnlyRoot), "team/repo");
  assert.equal(campaignOtherRepository(seedOnlyRoot, "team/repo"), null);
  assert.equal(campaignOtherRepository(seedOnlyRoot, "Team/Repo"), null);
  assert.equal(campaignOtherRepository(seedOnlyRoot, "Other/Repo"), "other/repo");
  assert.equal(campaignOtherRepository(seedOnlyRoot, undefined), null);
  assert.deepEqual(campaignScopeRepositories(seedOnlyRoot), [{ repository: "team/repo", locationIds: [] }]);
  assert.equal(campaignClosureIssueHeld(seedOnly, { repository: "team/repo", number: 5088 }), true);
  assert.equal(campaignClosureIssueHeld(seedOnly, { repository: "other/repo", number: 5088 }), false);

  // 2. Seed-granted Custom with an owner-approved repository addition.
  const seedWithAddition = structuredClone(seedOnly);
  seedWithAddition.repositories = [
    { repository: "Team/Repo", locationIds: ["loc_launch"] },
    { repository: "Other/Repo", locationIds: ["loc_other"] },
  ];
  const seedWithAdditionRoot = { orchestratorPolicy: seedWithAddition };
  assert.equal(resolvedCampaignLaunchRepository(seedWithAdditionRoot), "team/repo");
  assert.equal(campaignLaunchRepository(seedWithAdditionRoot), "team/repo");
  assert.equal(campaignOtherRepository(seedWithAdditionRoot, "team/repo"), null);
  assert.equal(campaignOtherRepository(seedWithAdditionRoot, "other/repo"), "other/repo");
  assert.equal(campaignOtherRepository(seedWithAdditionRoot, "third/repo"), "third/repo");
  assert.deepEqual(campaignScopeRepositories(seedWithAdditionRoot), [
    { repository: "team/repo", locationIds: ["loc_launch"] },
    { repository: "other/repo", locationIds: ["loc_other"] },
  ]);

  // 3. Conflicting recorded launch sources fail closed instead of falling back to legacy behavior.
  const conflicted = structuredClone(seedOnly);
  conflicted.repositories = [
    { repository: "other/repo", locationIds: ["loc_other"] },
    { repository: "third/repo", locationIds: ["loc_third"] },
  ];
  const conflictedRoot = { orchestratorPolicy: conflicted };
  assert.equal(resolvedCampaignLaunchRepository(conflictedRoot), null);
  assert.equal(campaignLaunchRepository(conflictedRoot), "");
  assert.equal(campaignOtherRepository(conflictedRoot, "team/repo"), "team/repo");
  assert.equal(campaignOtherRepository(conflictedRoot, "other/repo"), "other/repo");
  assert.equal(campaignOtherRepository(conflictedRoot, "third/repo"), "third/repo");
  assert.equal(campaignOtherRepository(conflictedRoot, undefined), null);
  assert.deepEqual(campaignScopeRepositories(conflictedRoot), []);
  assert.equal(campaignClosureIssueHeld(conflicted, { repository: "team/repo", number: 5088 }), false);
  assert.equal(campaignClosureIssueHeld(conflicted, { repository: "other/repo", number: 5088 }), false);

  // 4. Legacy Custom campaign with no recorded repository keeps legacy behavior.
  const legacy = basePolicy();
  legacy.issueNumbers = [5088];
  const legacyRoot = { orchestratorPolicy: legacy };
  assert.equal(resolvedCampaignLaunchRepository(legacyRoot), "");
  assert.equal(campaignLaunchRepository(legacyRoot), "");
  assert.equal(campaignOtherRepository(legacyRoot, "other/repo"), null);
  assert.deepEqual(campaignScopeRepositories(legacyRoot), []);
  assert.equal(campaignClosureIssueHeld(legacy, { repository: "other/repo", number: 5088 }), true);

  // 5. Explicit issueScope stays authoritative even with a stale Custom repository list.
  const scoped = basePolicy();
  scoped.issueNumbers = [5088];
  scoped.issueScope = { repository: "team/repo", issueNumbers: [5088], revision: 1, authorizedByUserId: "u1", authorizedAt: 1 };
  scoped.repositories = [{ repository: "other/repo", locationIds: ["loc_other"] }];
  const scopedRoot = { orchestratorPolicy: scoped };
  assert.equal(resolvedCampaignLaunchRepository(scopedRoot), "team/repo");
  assert.equal(campaignLaunchRepository(scopedRoot), "team/repo");
  assert.equal(campaignOtherRepository(scopedRoot, "team/repo"), null);
  assert.equal(campaignOtherRepository(scopedRoot, "other/repo"), "other/repo");
  assert.deepEqual(campaignScopeRepositories(scopedRoot), [
    { repository: "team/repo", locationIds: [] },
    { repository: "other/repo", locationIds: ["loc_other"] },
  ]);
});

test("seed-granted Custom campaign routes forge observation, participant repository, scope refusal, and limited launch locations using recorded launch repository and fails closed on conflicts (#5088)", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    const identity = db.localIdentityContext();
    const scope = { organizationId: identity.organizationId, owner: { kind: "user" as const, userId: identity.userId } };
    const agent = { id: "claude", name: "Claude", command: "claude", args: [], env: {}, driver: "claude-code" as const, context: { kind: "native" as const }, available: true };
    const metaLaunch: RunnerMetadata = { runnerId: "r-launch", hostname: "launch", os: "linux", version: "test",
      workspaces: [{ id: "w-launch", name: "Launch", path: "/repos/launch" }], agents: [agent] };
    const metaLaunch2: RunnerMetadata = { runnerId: "r-launch2", hostname: "launch2", os: "linux", version: "test",
      workspaces: [{ id: "w-launch2", name: "Launch 2", path: "/repos/launch2" }], agents: [agent] };
    const metaOther: RunnerMetadata = { runnerId: "r-other", hostname: "other", os: "linux", version: "test",
      runtime: { dataDir: "/tmp/other", worktreeRoot: "/tmp/other/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 4 } },
      workspaces: [{ id: "w-other", name: "Other", path: "/repos/other" }], agents: [agent] };
    db.registerRunner(metaLaunch, 1, PROTOCOL_VERSION);
    db.registerRunner(metaLaunch2, 1, RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedIssueScope - 1);
    db.registerRunner(metaOther, 1, PROTOCOL_VERSION);

    const project = db.createProject({ name: "Seed Callers Project", scope });
    const locLaunch = db.addProjectLocation(project.id, { runnerId: "r-launch", workspaceId: "w-launch", addedByUserId: identity.userId });
    const locLaunch2 = db.addProjectLocation(project.id, { runnerId: "r-launch2", workspaceId: "w-launch2", addedByUserId: identity.userId });
    const locOther = db.addProjectLocation(project.id, { runnerId: "r-other", workspaceId: "w-other", addedByUserId: identity.userId });

    const seedPolicy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    seedPolicy.issueNumbers = [5088];
    seedPolicy.issueNumbersSource = "human_launch_request";
    seedPolicy.issueNumbersRepository = "team/repo";
    db.createSession({
      id: "root", runnerId: "r-launch", workspaceId: "w-launch", projectId: project.id, projectLocationId: locLaunch.id,
      agentId: "claude", title: "root", useWorktree: false, driver: "claude-code", now: 1, config: {}, scope,
      role: "orchestrator", orchestratorPolicy: seedPolicy,
      parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
    });
    db.updateSessionStatus("root", "running", 2);

    const setPolicy = (policy: typeof seedPolicy) => {
      db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id=?").run(JSON.stringify(policy), "root");
      return db.getSession("root")!;
    };

    // Seed-only Custom (no repositories list yet).
    let root = db.getSession("root")!;
    assert.equal(db.campaignParticipantRepository(root, root), "team/repo");
    assert.equal(db.campaignForgeObservingRunner("root", "team/repo")?.runnerId, "r-launch");
    assert.equal(db.campaignForgeObservingRunner("root", "team/repo")?.location, undefined);

    // Seed-granted Custom with agreeing repository addition.
    const withAddition = structuredClone(seedPolicy);
    withAddition.repositories = [
      { repository: "team/repo", locationIds: [locLaunch.id, locLaunch2.id] },
      { repository: "other/repo", locationIds: [locOther.id] },
    ];
    root = setPolicy(withAddition);
    const launchObserver = db.campaignForgeObservingRunner("root", "team/repo");
    assert.equal(launchObserver?.runnerId, "r-launch");
    assert.equal(launchObserver?.location, undefined);
    const otherObserver = db.campaignForgeObservingRunner("root", "other/repo");
    assert.equal(otherObserver?.runnerId, "r-other");
    assert.equal(otherObserver?.location?.repository, "other/repo");
    assert.equal(otherObserver?.location?.workspaceId, "w-other");

    const memberLaunch2 = { id: "m-launch2", runnerId: "r-launch2", workspaceId: "w-launch2" };
    const memberOther = { id: "m-other", runnerId: "r-other", workspaceId: "w-other" };
    assert.equal(db.campaignParticipantRepository(root, memberLaunch2), "team/repo");
    assert.equal(db.campaignParticipantRepository(root, memberOther), "other/repo");
    // A second Location of the launch repository does not require repositoryQualifiedIssueScope,
    // while another repository's Location does.
    assert.equal(participantScopeRefusal(db, root, memberLaunch2), null);
    assert.equal(participantScopeRefusal(db, root, memberOther), null);
    db.registerRunner(metaOther, 2, RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedIssueScope - 1);
    const otherRefusal = participantScopeRefusal(db, root, memberOther);
    assert.ok(otherRefusal?.capability, "other repository participant requires repositoryQualifiedIssueScope");
    assert.equal(otherRefusal.capability.requiredRunnerProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedIssueScope);

    // limitedLaunchLocations checks the launch repository entry when launch runner is below locationIssuePublication.
    db.registerRunner(metaLaunch, 2, RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssuePublication - 1);
    db.registerRunner(metaLaunch2, 2, PROTOCOL_VERSION);
    assert.equal(db.campaignRepositoryBoundaryView("root", withAddition)!.limitedLocations, undefined,
      "another publishing Location of team/repo prevents false limited-launch warning");
    db.registerRunner(metaLaunch2, 3, RUNNER_CAPABILITY_MIN_PROTOCOL.locationIssuePublication - 1);
    assert.deepEqual(db.campaignRepositoryBoundaryView("root", withAddition)!.limitedLocations?.map((l) => l.locationId), [locLaunch.id]);

    // Conflicting recorded sources fail closed across forge observer, participant lookup, and scope refusal.
    const conflicted = structuredClone(seedPolicy);
    conflicted.repositories = [
      { repository: "other/repo", locationIds: [locOther.id] },
      { repository: "third/repo", locationIds: [locLaunch2.id] },
    ];
    root = setPolicy(conflicted);
    assert.equal(db.campaignForgeObservingRunner("root", "team/repo"), null);
    assert.equal(db.campaignForgeObservingRunner("root", "other/repo"), null);
    assert.equal(db.campaignParticipantRepository(root, root), null);
    assert.equal(db.campaignParticipantRepository(root, memberOther), null);
    const conflictRefusal = participantScopeRefusal(db, root, root);
    assert.equal(conflictRefusal?.status, 409);
  } finally { db.close(); }
});

test("seed-granted Custom campaign routes issue-closure reconciliation and follow-up publication verification by recorded launch repository and fails closed on conflicts (#5088)", async () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    const identity = db.localIdentityContext();
    const scope = { organizationId: identity.organizationId, owner: { kind: "user" as const, userId: identity.userId } };
    const agent = { id: "claude", name: "Claude", command: "claude", args: [], env: {}, driver: "claude-code" as const, context: { kind: "native" as const }, available: true };
    const metaLaunch: RunnerMetadata = { runnerId: "r-launch", hostname: "launch", os: "linux", version: "test",
      workspaces: [{ id: "w-launch", name: "Launch", path: "/repos/launch" }], agents: [agent] };
    const metaOther: RunnerMetadata = { runnerId: "r-other", hostname: "other", os: "linux", version: "test",
      runtime: { dataDir: "/tmp/other", worktreeRoot: "/tmp/other/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 4 } },
      workspaces: [{ id: "w-other", name: "Other", path: "/repos/other" }], agents: [agent] };
    db.registerRunner(metaLaunch, 1, PROTOCOL_VERSION);
    db.registerRunner(metaOther, 1, PROTOCOL_VERSION);

    const project = db.createProject({ name: "Seed Routing Project", scope });
    const locLaunch = db.addProjectLocation(project.id, { runnerId: "r-launch", workspaceId: "w-launch", addedByUserId: identity.userId });
    const locOther = db.addProjectLocation(project.id, { runnerId: "r-other", workspaceId: "w-other", addedByUserId: identity.userId });

    const seedPolicy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    seedPolicy.issueNumbers = [5088];
    seedPolicy.issueNumbersSource = "human_launch_request";
    seedPolicy.issueNumbersRepository = "team/repo";
    db.createSession({
      id: "root", runnerId: "r-launch", workspaceId: "w-launch", projectId: project.id,
      agentId: "claude", title: "root", useWorktree: false, driver: "claude-code", now: 1, config: {}, scope,
      role: "orchestrator", orchestratorPolicy: seedPolicy,
      parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
    });
    db.updateSessionStatus("root", "running", 2);

    const hub = new Hub(db);
    hub.isRunnerOnline = () => true;
    hub.sessionChangedById = () => {};
    hub.sendToRunner = () => true;
    const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });

    const setPolicy = (policy: typeof seedPolicy) => {
      db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id=?").run(JSON.stringify(policy), "root");
    };

    const recordedCalls: Array<{ runnerId: string; type: string; operation?: string; locationRepo?: string; actionKind?: string }> = [];
    hub.requestFromRunner = async (runnerId, requestId, message) => {
      if (message.type === "github_issue_closure") {
        recordedCalls.push({ runnerId, type: message.type, operation: message.operation, locationRepo: message.location?.repository });
        return { type: "github_issue_closure_result", requestId, sessionId: message.sessionId, ok: true, reconciled: true };
      }
      if (message.type === "forge_decision_action") {
        recordedCalls.push({ runnerId, type: message.type, actionKind: message.action.kind, locationRepo: message.location?.repository });
        return { type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
          outcome: "published", issue: 77 };
      }
      if (message.type === "campaign_issue_scope" && message.operation === "inspect") {
        recordedCalls.push({ runnerId, type: message.type, operation: message.operation });
        return { type: "campaign_issue_scope_result", requestId, sessionId: message.sessionId, ok: true, repository: "team/repo",
          candidates: [{ issue: { repository: "team/repo", number: 77 }, title: "Seed follow-up", source: "member_checklist" }] };
      }
      if (message.type === "campaign_launch_inspect") {
        recordedCalls.push({ runnerId, type: message.type });
        return { type: "campaign_launch_inspection_result", requestId, workspaceId: message.workspaceId, ok: true,
          repository: "other/repo", issueNumbers: message.issueNumbers ?? [] };
      }
      throw new Error(`unexpected runner RPC: ${message.type}`);
    };

    // 1. Seed-only Custom (no projectLocationId, no repositories): follow-up publication in team/repo
    // verifies through the root's campaign_issue_scope inspect, not the other-repository branch.
    const ownPub = svc.createWorkflowDecision("root", {
      requestId: "pub-seed-own", resourceKey: "pub:seed-own",
      resourceSnapshot: {
        category: "follow_up_issue_publication", repository: "team/repo",
        sanitizedTitle: "Seed follow-up", sanitizedBody: "Details", labels: ["bug"],
      },
    });
    assert.ok(ownPub.ok && ownPub.data, ownPub.error);
    assert.ok(svc.resolveWorkflowDecision("root", "root", ownPub.data.occurrenceId, { outcome: "approve" }, "human",
      { kind: "human", id: identity.userId }, () => true).ok);
    const executedOwn = await svc.executeWorkflowDecision("root", ownPub.data.occurrenceId, { resourceDigest: ownPub.data.resourceDigest });
    assert.ok(executedOwn.ok && executedOwn.data?.status === "consumed", executedOwn.error ?? JSON.stringify(executedOwn.data));
    assert.deepEqual(recordedCalls, [
      { runnerId: "r-launch", type: "forge_decision_action", actionKind: "issue_publication", locationRepo: "team/repo" },
      { runnerId: "r-launch", type: "campaign_issue_scope", operation: "inspect" },
    ]);

    // 2. Seed-granted Custom with agreeing repositories addition:
    //    (a) root consuming own launch-repo publication succeeds directly;
    //    (b) root consuming other-repo publication is refused in favor of routed execute_workflow_decision;
    //    (c) execute_workflow_decision for other-repo routes publication + readback to r-other.
    const withAddition = structuredClone(seedPolicy);
    withAddition.repositories = [
      { repository: "team/repo", locationIds: [locLaunch.id] },
      { repository: "other/repo", locationIds: [locOther.id] },
    ];
    setPolicy(withAddition);
    recordedCalls.length = 0;

    const ownConsume = svc.createWorkflowDecision("root", {
      requestId: "pub-own-consume", resourceKey: "pub:own-consume",
      resourceSnapshot: {
        category: "follow_up_issue_publication", repository: "team/repo",
        sanitizedTitle: "Own direct", sanitizedBody: "Details", labels: [],
      },
    });
    assert.ok(ownConsume.ok && ownConsume.data, ownConsume.error);
    assert.ok(svc.resolveWorkflowDecision("root", "root", ownConsume.data.occurrenceId, { outcome: "approve" }, "human",
      { kind: "human", id: identity.userId }, () => true).ok);
    const consumedOwn = await svc.consumeWorkflowDecision("root", ownConsume.data.occurrenceId, { resourceSnapshot: ownConsume.data.resourceSnapshot });
    assert.ok(consumedOwn.ok, consumedOwn.error);

    const otherPub = svc.createWorkflowDecision("root", {
      requestId: "pub-other-routed", resourceKey: "pub:other-routed",
      resourceSnapshot: {
        category: "follow_up_issue_publication", repository: "other/repo",
        sanitizedTitle: "Other repo follow-up", sanitizedBody: "Details", labels: [],
      },
    });
    assert.ok(otherPub.ok && otherPub.data, otherPub.error);
    assert.ok(svc.resolveWorkflowDecision("root", "root", otherPub.data.occurrenceId, { outcome: "approve" }, "human",
      { kind: "human", id: identity.userId }, () => true).ok);
    const refusedOtherConsume = await svc.consumeWorkflowDecision("root", otherPub.data.occurrenceId, { resourceSnapshot: otherPub.data.resourceSnapshot });
    assert.equal(refusedOtherConsume.ok, false);
    assert.equal(refusedOtherConsume.status, 409);
    const executedOther = await svc.executeWorkflowDecision("root", otherPub.data.occurrenceId, { resourceDigest: otherPub.data.resourceDigest });
    assert.ok(executedOther.ok && executedOther.data?.status === "consumed", executedOther.error ?? JSON.stringify(executedOther.data));
    assert.deepEqual(recordedCalls, [
      { runnerId: "r-other", type: "forge_decision_action", actionKind: "issue_publication", locationRepo: "other/repo" },
      { runnerId: "r-other", type: "campaign_launch_inspect" },
    ]);

    // 3. Issue-closure reconciliation on seed-granted Custom:
    //    (a) other/repo closure reconciles through r-other with location.repository === "other/repo";
    //    (b) removed third/repo closure immediately escalates to Owner Question without dispatching to r-launch;
    //    (c) conflicted recorded sources fail closed immediately without dispatching to any runner.
    const insertUncertainClosure = (occurrenceId: string, repository: string, issue: number) => {
      const snapshot: WorkflowDecisionResourceSnapshot = {
        category: "issue_closure", repository, issue, title: `Issue #${issue}`,
        url: `https://github.com/${repository}/issues/${issue}`,
        reason: "completed", explanation: "Done", evidence: ["Merged PR"],
        forgeDigest: "a".repeat(64), openPullRequests: [], activeChildren: [],
      };
      const digest = auditDigest(snapshot)!;
      db.raw().prepare(`INSERT INTO workflow_decisions (occurrence_id, session_id, controlling_session_id, request_id, category,
        resource_key, resource_snapshot, resource_digest, authority, policy_revision, status, created_at, resolved_at, consumed_at, issue_closure_result)
        VALUES (?, 'root', 'root', ?, 'issue_closure', ?, ?, ?, 'human', 0, 'consumed', 10, 11, 12, ?)`)
        .run(occurrenceId, occurrenceId, `issue_closure:${repository}#${issue}`, JSON.stringify(snapshot), digest,
          JSON.stringify({ outcome: "uncertain", completedAt: 12 }));
    };

    recordedCalls.length = 0;
    insertUncertainClosure("reconcile-other", "other/repo", 91);
    await svc.reconcileUncertainIssueClosures("root");
    assert.deepEqual(recordedCalls, [
      { runnerId: "r-other", type: "github_issue_closure", operation: "reconcile", locationRepo: "other/repo" },
    ]);
    assert.equal(db.workflowDecisionByOccurrence("reconcile-other")!.issueClosureResult!.outcome, "closed");

    recordedCalls.length = 0;
    insertUncertainClosure("reconcile-removed", "third/repo", 92);
    await svc.reconcileUncertainIssueClosures("root");
    assert.deepEqual(recordedCalls, [], "removed repository never dispatches reconciliation to root runner");
    const removedQuestion = db.workflowDecisionByOccurrence("reconcile-removed")!.issueClosureResult!.reconciliation?.ownerDecisionOccurrenceId;
    assert.ok(removedQuestion, "removed repository immediately escalates to an Owner Question without waiting");
    assert.equal(db.workflowDecisionByOccurrence(removedQuestion)!.status, "pending");

    // 4. Conflicting recorded sources fail closed for both reconciliation and follow-up publication.
    const conflicted = structuredClone(seedPolicy);
    conflicted.repositories = [{ repository: "other/repo", locationIds: [locOther.id] }];
    setPolicy(conflicted);
    recordedCalls.length = 0;
    insertUncertainClosure("reconcile-conflict", "other/repo", 93);
    await svc.reconcileUncertainIssueClosures("root");
    assert.deepEqual(recordedCalls, [], "conflicting launch sources never dispatch reconciliation");
    const conflictQuestion = db.workflowDecisionByOccurrence("reconcile-conflict")!.issueClosureResult!.reconciliation?.ownerDecisionOccurrenceId;
    assert.ok(conflictQuestion, "conflicting launch sources immediately escalate reconciliation to Owner Question");

    const conflictPub = svc.createWorkflowDecision("root", {
      requestId: "pub-conflict", resourceKey: "pub:conflict",
      resourceSnapshot: {
        category: "follow_up_issue_publication", repository: "other/repo",
        sanitizedTitle: "Conflicted", sanitizedBody: "Details", labels: [],
      },
    });
    assert.ok(conflictPub.ok && conflictPub.data, conflictPub.error);
    assert.ok(svc.resolveWorkflowDecision("root", "root", conflictPub.data.occurrenceId, { outcome: "approve" }, "human",
      { kind: "human", id: identity.userId }, () => true).ok);
    const conflictConsume = await svc.consumeWorkflowDecision("root", conflictPub.data.occurrenceId, { resourceSnapshot: conflictPub.data.resourceSnapshot });
    assert.equal(conflictConsume.ok, false);
    const conflictExecute = await svc.executeWorkflowDecision("root", conflictPub.data.occurrenceId, { resourceDigest: conflictPub.data.resourceDigest });
    assert.equal(conflictExecute.ok, false);
    assert.deepEqual(recordedCalls, [], "conflicting launch sources dispatch zero runner RPCs");
  } finally { db.close(); }
});
