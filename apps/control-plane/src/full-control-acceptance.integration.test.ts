/** #2939 acceptance joins: real service/storage, synthetic runner/media, no model or forge effects.
 * A passing suite proves these contract joins, never complete unattended release readiness. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION,
  type CampaignBudgetAuthority, type ControlPlaneToRunner, type RunnerMetadata,
  type WorkflowDecisionResourceSnapshot,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { hostingEvidenceAuthorityDisclosures } from "./hosting-evidence-disclosures.js";
import { composeHostingVideoEvidence } from "./hosting-video-evidence.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { SessionsService } from "./sessions.js";
import { fakeScreenRuntime, settleScreens } from "./credential-screen-test-fixture.js";
import { shortVideoDecoderAvailable } from "./video-frame-decode.js";

const REPOSITORY = "fixture-owner/full-control-acceptance";
const question: WorkflowDecisionResourceSnapshot = {
  category: "implementation_question", question: "May the button sit inline, as the issue asks?",
  options: [{ optionId: "inline", label: "Place the Button Inline" }],
};

const OPERATIONS = ["implementation_question", "question", "tool_approval", "pr_merge", "merged_branch_deletion",
  "ui_evidence_approval", "follow_up_issue_publication", "campaign_issue_scope", "issue_closure"] as const;

/** `hostingVideo` composes the service exactly as hosting does, with its inert video evidence pieces. */
function stack(driver: "codex-app-server" | "claude-code", protocol = PROTOCOL_VERSION, hostingVideo = false) {
  const directory = mkdtempSync(join(tmpdir(), "full-control-acceptance-"));
  const path = join(directory, "control-plane.db");
  let db = ControlPlaneDb.open(path);
  const identity = db.localIdentityContext();
  const human: HumanPrincipal = { ...identity, kind: "human", actorId: identity.userId };
  const runner: RunnerMetadata = {
    runnerId: "fixture-runner", hostname: "fixture", os: "linux", version: "fixture",
    workspaces: [{ id: "workspace", name: "Acceptance", path: directory }],
    agents: [{ id: "fixture-agent", name: "Synthetic Provider", command: "never-launched", args: [], env: {},
      driver, available: true, context: { kind: "native" }, capabilities: {
        models: [{ id: "fixture-vision", default: true, inputModalities: ["text", "image"] }],
        effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true, imageToolResults: true,
      } }],
  };
  db.registerRunner(runner, Date.now(), protocol);
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  policy.issueScope = { repository: REPOSITORY, issueNumbers: [1], revision: 1,
    authorizedByUserId: human.userId, authorizedAt: Date.now() };
  policy.issueNumbers = [1];
  const create = (id: string, parentSessionId?: string) => {
    db.createSession({ id, runnerId: runner.runnerId, workspaceId: "workspace", agentId: "fixture-agent",
      title: id, useWorktree: false, driver, now: Date.now(), parentSessionId, config: { model: "fixture-vision" },
      creationActor: parentSessionId ? "agent" : "human",
      scope: { organizationId: human.organizationId, owner: { kind: "user", userId: human.userId } },
      ...(!parentSessionId ? { role: "orchestrator", orchestratorPolicy: policy,
        parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } } } : {}) });
    db.updateSessionStatus(id, "running", Date.now());
  };
  create("root"); create("worker", "root"); create("sibling", "root");
  const sent: ControlPlaneToRunner[] = [];
  let observeLaunch: ((message: ControlPlaneToRunner) => void) | undefined;
  /** Operator-enabled frame review, optionally confined to one controlling Session. */
  let frameReview: { enabled: boolean; controller?: string } = { enabled: false };
  const service = () => {
    const hub = new Hub(db);
    hub.isRunnerOnline = () => true;
    hub.sessionChangedById = () => {};
    hub.sendToRunner = (_runnerId, message) => { observeLaunch?.(message); sent.push(message); return true; };
    hub.requestFromRunner = async (_runnerId, requestId, message) => {
      // No forge is contacted: only scope metadata for the deterministic refusal case.
      if (message.type === "campaign_issue_scope") return { type: "campaign_issue_scope_result", requestId,
        sessionId: message.sessionId, ok: true, repository: REPOSITORY, candidates: [] };
      throw new Error("Unexpected synthetic runner request");
    };
    if (!hostingVideo) return new SessionsService(db, hub, { info() {}, warn() {}, error() {} }, undefined, undefined,
      undefined, undefined, undefined, undefined, frameReview.enabled, frameReview.controller);
    const video = composeHostingVideoEvidence(db);
    const disclosures = hostingEvidenceAuthorityDisclosures({
      organizationExists: (organizationId) => db.listOrganizationIds().includes(organizationId), listRunners: () => db.listRunners() });
    return new SessionsService(db, hub, { info() {}, warn() {}, error() {} }, undefined, undefined, undefined, undefined, undefined,
      undefined, false, undefined, undefined, video.workflowVideoApprovals, disclosures, undefined, video.preparedMediaActiveStops);
  };
  // A healthy Decision Model (#4104) on a fake harness screens every question as a design subject.
  const screened = (created: SessionsService) => { created.setDecisionRuntime(fakeScreenRuntime(db, () => ({ verdict: "discusses" })).runtime); return created; };
  let svc = screened(service());
  const enable = (budgetAuthority?: CampaignBudgetAuthority, expectedRevision = 1) => svc.setCampaignControl("root", {
    mode: "full_control", objective: "Implement the fixture button interaction for issue 1",
    operations: [...OPERATIONS], delegatablePolicyIds: [],
    ...(budgetAuthority ? { budgetAuthority } : {}),
  }, expectedRevision, human);
  const ask = (sessionId: string, requestId: string) => svc.createWorkflowDecisionWithVideo(sessionId,
    { requestId, resourceKey: requestId, resourceSnapshot: question });
  const approve = (sessionId: string, occurrenceId: string) => svc.resolveDescendantRequest("root", sessionId,
    occurrenceId, { action: "resolve_workflow_decision", outcome: "approve", selectedOptionId: "inline" }, () => true);
  const inspection = (sessionId: string, occurrenceId: string) => svc.onSessionEvent(sessionId, {
    kind: "permission_request", requestId: occurrenceId, occurrenceId, requestSource: "provider_tool",
    title: "Inspect Fixture", context: {
      toolName: driver === "claude-code" ? "Bash" : "commandExecution", input: "cat implementation.ts",
      operation: { kind: "command", input: "cat implementation.ts", cwd: directory,
        filesystem: { cwd: directory, targets: [{ path: "implementation.ts", resolvedPath: join(directory, "implementation.ts") }],
          containment: { version: 1, root: directory, sessionRoot: directory } } },
    }, options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }],
  });
  return {
    get db() { return db; }, get svc() { return svc; }, human, sent, enable, ask, approve, inspection,
    setLaunchObserver(observer: (message: ControlPlaneToRunner) => void) { observeLaunch = observer; },
    createAssignedChild(campaignWorkItemId: string) {
      return svc.createSession({ runnerId: runner.runnerId, workspaceId: "workspace", agentId: "fixture-agent",
        config: { model: "fixture-vision" }, prompt: "Implement fixture issue 1", campaignWorkItemId },
      undefined, undefined, false, false, false, { parentSessionId: "root" });
    },
    reopen() { db.close(); db = ControlPlaneDb.open(path); svc = screened(service()); },
    /** Rebuild the service on the same database with frame review switched on or off. */
    setFrameReview(enabled: boolean, controller?: string) { frameReview = { enabled, controller }; svc = screened(service()); },
    close() { db.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

for (const driver of ["codex-app-server", "claude-code"] as const) {
  test(`${driver}: pending human request withdrawal clears campaign attention and survives reopen (#3941)`, () => {
    const h = stack(driver);
    try {
      assert.ok(h.enable().ok);
      const seed = (sessionId: string, id: string) => {
        // This is an already-admitted review gate, independent of review-history admission.
        const policy = h.db.getSession("root")!.parentControlPolicy!;
        const snapshot = { category: "review_round_extension" as const, repository: REPOSITORY, pullRequest: 1,
          headSha: "a".repeat(40), epoch: 1, roundsUsed: 4, blockingFindings: 1, extraRounds: 1, reason: "Review the changed head" };
        const decision = h.db.createWorkflowDecision({ occurrenceId: id, requestId: id, sessionId,
          controllingSessionId: "root", category: "review_round_extension", resourceKey: id,
          resourceSnapshot: snapshot, resourceDigest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
          policyRevision: policy.revision, authority: "human", createdAt: Date.now() })!.decision;
        // Reconnect restoration projects the durable request card, just as after server recovery.
        h.svc.onSessionStatus(sessionId, "idle");
        return decision;
      };
      const first = seed("worker", "withdraw-first");
      const second = seed("sibling", "withdraw-second");
      assert.equal(h.db.campaignProjection("root")?.status, "waiting_human");
      const withdraw = (sessionId: string, occurrenceId: string) => h.svc.resolveDescendantRequest("root", sessionId,
        occurrenceId, { action: "withdraw_workflow_decision", reason: "Extra review is unnecessary. Continue from the reviewed head." }, () => true);
      assert.ok(withdraw("worker", first.occurrenceId).ok);
      assert.equal(h.db.campaignProjection("root")?.status, "waiting_human", "the other human request stays pending");
      assert.equal(h.db.workflowDecisionByOccurrence(second.occurrenceId)?.status, "pending");
      // Simulate a control-plane exit after the terminal write, before the resume is staged.
      assert.ok(h.db.withdrawPendingWorkflowDecision(second.occurrenceId, "root", "Continue from the reviewed head.", Date.now(), true));
      assert.notEqual(h.db.campaignProjection("root")?.status, "waiting_human");
      h.reopen();
      h.svc.retryDuePrompts(Date.now() + 5_000);
      const resumes = () => h.sent.filter((message) => message.type === "durable_session_command" &&
        message.command.type === "prompt_session" && message.command.text.includes(second.occurrenceId));
      assert.equal(resumes().length, 1, "a held withdrawal resume survives server reopen");
      h.svc.retryDuePrompts(Date.now() + 6_000);
      assert.equal(new Set(resumes().map((message) => message.type === "durable_session_command" ? message.commandId : "")).size,
        1, "transport retries reuse the same staged resume command");
      assert.equal(h.db.workflowDecisionByOccurrence(first.occurrenceId)?.withdrawal?.bySessionId, "root");
      assert.notEqual(h.db.campaignProjection("root")?.status, "waiting_human");
      const audit = h.svc.governanceAudit("worker").find((entry) => entry.requestId === first.occurrenceId);
      assert.deepEqual(audit?.actor, { kind: "agent", id: "root" });
      assert.ok(audit?.workflowDecision?.withdrawal?.reasonDigest);
    } finally { h.close(); }
  });

  test(`${driver}: bounded fixture authority, transactional child assignment and launch attribution survive ledger refusal`, async () => {
    const h = stack(driver);
    try {
      h.db.updateSessionStatus("worker", "completed", Date.now());
      h.db.updateSessionStatus("sibling", "completed", Date.now());
      const authority: CampaignBudgetAuthority = { version: 1, accounting: "managed_workers_only",
        unpriced: "stop", toolCalls: 120, concurrency: 2 };
      const enabled = h.enable(authority); assert.ok(enabled.ok, enabled.error ?? "bounded fixture admission failed");
      const recorded = h.svc.recordCampaignPlan("root", { planComplete: true,
        items: [{ key: `${REPOSITORY}#1`, issue: { repository: REPOSITORY, number: 1 } }] });
      assert.ok(recorded.ok && recorded.data, recorded.error ?? "plan refused");
      const workItemId = recorded.data.items[0]!.workItemId;
      const state = () => ({ budget: h.db.campaignBudgets.view("root"),
        members: h.db.campaignBudgets.members("root"),
        launches: h.sent.filter((m) => m.type === "start_session").length });
      const before = state();
      const ledger = h.db.campaignWorkLedger;
      const assign = ledger.assign;
      for (const replacement of [
        () => ({ ok: false as const, status: 409, error: "fixture ledger refusal" }),
        () => { throw new Error("fixture ledger transaction abort"); },
      ]) {
        ledger.assign = replacement as typeof assign;
        let result;
        try { result = h.createAssignedChild(workItemId); } finally { ledger.assign = assign; }
        assert.equal(result.ok, false);
        assert.match(result.error ?? "", /cannot record the child's attempt/u);
        assert.deepEqual(state(), before, "failed attribution cannot leave a reservation or launch");
      }
      h.setLaunchObserver((message) => {
        if (message.type !== "start_session") return;
        const child = h.db.getSession(message.spec.sessionId)!;
        assert.equal(child.campaignMembership?.currentWorkItemId, workItemId,
          "the durable work attempt exists before the runner receives launch");
        assert.equal(message.spec.campaignBudgetDispatch?.rootSessionId, "root");
      });
      const created = h.createAssignedChild(workItemId);
      assert.ok(created.ok && created.data, created.error ?? "retry launch refused");
      const childId = created.data.id;
      const decision = await h.ask(childId, "assigned-implementation"); assert.ok(decision.ok && decision.data);
      assert.ok(h.approve(childId, decision.data.occurrenceId).ok);
      const allocation = h.db.campaignBudgets.allocation(childId);
      h.reopen();
      assert.equal(h.db.getSession(childId)!.campaignMembership?.currentWorkItemId, workItemId);
      assert.deepEqual(h.db.campaignBudgets.allocation(childId), allocation);
      assert.ok((await h.svc.consumeWorkflowDecision(childId, decision.data.occurrenceId, { resourceSnapshot: question })).ok);
      assert.equal(state().launches, before.launches + 1);
      assert.deepEqual(h.db.campaignBudgets.view("root")!.authority, authority,
        "retry and reopen preserve the original finite fixture envelope");
    } finally { h.close(); }
  });

  test(`${driver}: one fixture human admission joins root planning, generic permissions, exact child decisions and durable concurrent consumption`, async () => {
    const h = stack(driver);
    try {
      const enabled = h.enable(); assert.ok(enabled.ok, enabled.error ?? "admission failed");
      const boundary = h.db.getSession("root")!.orchestratorPolicy!.control!;
      assert.equal(boundary.mode, "full_control");
      assert.ok(boundary.mode === "full_control");
      assert.equal(boundary.boundary.authorizedByUserId, h.human.userId);
      h.svc.onSessionEvent("root", { kind: "question_request", requestId: "root-plan", occurrenceId: "root-plan",
        requestSource: "provider_question", questions: [{ id: "placement", question: "Which button placement meets the issue?",
          options: [{ label: "Inline" }, { label: "Footer" }] }] });
      // The root's question is dismissed once its Decision Model screen settles (#4104); its parked
      // provider asks for nothing else until then.
      await settleScreens();
      h.inspection("root", "root-inspection");
      assert.equal(h.db.getSession("root")!.pendingApproval, null);
      assert.equal(h.sent.filter((m) => m.type === "answer_question").length, 1);
      assert.equal(h.sent.filter((m) => m.type === "resolve_permission").length, 1);
      h.inspection("worker", "worker-inspection");
      assert.equal(h.db.getSession("worker")!.pendingRequestOwners!.orchestrator, 1);
      assert.ok(h.svc.resolveDescendantRequest("root", "worker", "worker-inspection",
        { action: "approve", optionId: "once" }, () => true).ok);
      const requested = await h.ask("worker", "placement"); assert.ok(requested.ok, requested.error ?? "request failed");
      const decision = requested.data!;
      assert.ok(h.approve("worker", decision.occurrenceId).ok);
      h.reopen();
      const resumed = h.db.workflowDecisionByOccurrence(decision.occurrenceId)!;
      assert.deepEqual(resumed.resourceSnapshot, decision.resourceSnapshot);
      assert.equal(resumed.resourceDigest, decision.resourceDigest);
      const results = await Promise.all([0, 1].map(() => h.svc.consumeWorkflowDecision("worker", decision.occurrenceId,
        { resourceSnapshot: question })));
      assert.equal(results.filter((r) => r.ok).length, 1, "only one concurrent action consumes the grant");
      h.reopen();
      assert.equal(h.db.workflowDecisionByOccurrence(decision.occurrenceId)!.status, "consumed");
      assert.equal((await h.svc.consumeWorkflowDecision("worker", decision.occurrenceId,
        { resourceSnapshot: question })).ok, false);
      assert.deepEqual(h.db.getSession("root")!.orchestratorPolicy!.control, boundary,
        "reopening storage never creates a new authorization or boundary revision");
      h.svc.onSessionEvent("root", { kind: "permission_request", requestId: "git-inspection",
        occurrenceId: "git-inspection", requestSource: "provider_tool", title: "Inspect Git Status",
        context: { toolName: driver === "claude-code" ? "Bash" : "commandExecution",
          input: "git status --short", operation: { kind: "command", input: "git status --short",
            cwd: "/fixture/repository", filesystem: { cwd: "/fixture/repository", targets: [] } } },
        options: [{ optionId: "once", name: "Allow Once", kind: "allow_once" }] });
      // Git is never a bounded effect, and a parked root cannot judge it: it declines its own once
      // and nobody is asked (#2940).
      assert.equal(h.db.getSession("root")!.pendingApproval, null);
      const settled = h.sent.filter((m) => m.type === "resolve_permission") as Array<{ requestId: string; optionId: string | null }>;
      assert.deepEqual(settled.filter((m) => m.requestId === "git-inspection").map((m) => m.optionId), [null]);
      // The decline, and the root's dismissed question, say Full Control policy did it (#4063);
      // the one-time allows for bounded inspections (the root's standing one and the Orchestrator's
      // for its child) carry no such attribution.
      assert.deepEqual((settled as Array<{ requestId: string; automaticResponse?: unknown }>).map((m) => [m.requestId, m.automaticResponse]),
        [["root-inspection", undefined], ["worker-inspection", undefined], ["git-inspection", { policy: "full_control", basis: "unresolved_effects" }]]);
      assert.deepEqual(h.sent.filter((m) => m.type === "answer_question").map((m) => (m as { automaticResponse?: unknown }).automaticResponse),
        [{ policy: "full_control", basis: "root_questions" }]);
      assert.equal(h.svc.resolveDescendantRequest("root", "root", "git-inspection",
        { action: "approve", optionId: "once" }, () => true).ok, false);
    } finally { h.close(); }
  });

  test(`${driver}: synthetic screenshot rejection, corrected capture, exact receipt acknowledgement and consumption share one UI gate`, async () => {
    const h = stack(driver);
    try {
      assert.ok(h.enable().ok);
      // Fixture PNG, not an implementation capture or a model-visible quality verdict.
      const bytes = readFileSync(fileURLToPath(new URL("../../web/public/icons/icon-192.png", import.meta.url)));
      const artifact = h.svc.createArtifact({ sessionId: "worker", kind: "screenshot", name: "fixture.png",
        mimeType: "image/png", encoding: "base64", data: bytes.toString("base64") }, { kind: "agent", id: "worker" });
      assert.ok(artifact.ok, artifact.error ?? "attachment failed");
      const evidence = { evidenceId: "fixture-capture", artifactId: artifact.data!.artifactId,
        mediaType: "image/png", sha256: artifact.data!.sha256 };
      let snapshot = { category: "ui_evidence_approval" as const, evidence: [evidence] };
      const request = (requestId: string) => h.svc.createWorkflowDecision("worker", { requestId,
        resourceKey: "interaction-capture", resourceSnapshot: snapshot });
      const first = request("before-repair"); assert.ok(first.ok, first.error ?? "request failed");
      const reject = h.svc.resolveDescendantRequest("root", "worker", first.data!.occurrenceId,
        { action: "resolve_workflow_decision", outcome: "deny", rationale: "Fixture feedback: repair the interaction." }, () => true);
      assert.ok(reject.ok, reject.error ?? "rejection failed");
      assert.equal(h.db.workflowDecisionByOccurrence(first.data!.occurrenceId)!.status, "denied");
      const repairedBytes = readFileSync(fileURLToPath(new URL("../../web/public/icons/icon-512.png", import.meta.url)));
      const repairedArtifact = h.svc.createArtifact({ sessionId: "worker", kind: "screenshot", name: "fixture-repaired.png",
        mimeType: "image/png", encoding: "base64", data: repairedBytes.toString("base64") }, { kind: "agent", id: "worker" });
      assert.ok(repairedArtifact.ok, repairedArtifact.error ?? "repair attachment failed");
      snapshot = { category: "ui_evidence_approval", evidence: [{ ...evidence,
        artifactId: repairedArtifact.data!.artifactId, sha256: repairedArtifact.data!.sha256 }] };
      assert.notEqual(snapshot.evidence[0]!.sha256, evidence.sha256, "repair requires new immutable bytes");
      const second = request("after-repair"); assert.ok(second.ok, second.error ?? "request failed");
      assert.notEqual(second.data!.occurrenceId, first.data!.occurrenceId);
      const resolve = () => h.svc.resolveDescendantRequest("root", "worker", second.data!.occurrenceId,
        { action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed: [evidence.evidenceId] }, () => true);
      assert.equal(resolve().ok, false, "repeating IDs is insufficient");
      const delivered = h.svc.reviewDescendantUiEvidence("root", "worker", second.data!.occurrenceId, evidence.evidenceId, () => true);
      assert.ok(delivered.ok, delivered.error ?? "delivery failed");
      assert.equal(createHash("sha256").update(Buffer.from(delivered.data!.data, "base64")).digest("hex"), snapshot.evidence[0]!.sha256);
      assert.equal(resolve().ok, false, "delivery without acknowledgement is insufficient");
      assert.equal(h.svc.acknowledgeDescendantUiEvidence("root", delivered.data!.receipt.receiptId, "0".repeat(64)).ok, false);
      h.reopen();
      assert.equal(h.svc.acknowledgeDescendantUiEvidence("root", delivered.data!.receipt.receiptId, evidence.sha256).ok, false,
        "a previous capture digest cannot acknowledge repaired bytes");
      assert.ok(h.svc.acknowledgeDescendantUiEvidence("root", delivered.data!.receipt.receiptId, snapshot.evidence[0]!.sha256).ok);
      assert.ok(resolve().ok);
      assert.ok((await h.svc.consumeWorkflowDecision("worker", second.data!.occurrenceId, { resourceSnapshot: snapshot })).ok);
      assert.equal(resolve().ok, false);
      assert.equal(h.svc.reviewDescendantUiEvidence("root", "worker", first.data!.occurrenceId, evidence.evidenceId, () => true).ok, false);
      const audit = JSON.stringify(h.db.listGovernanceAudit("worker"));
      assert.ok(audit.includes(snapshot.evidence[0]!.sha256));
      assert.ok(!audit.includes(repairedBytes.toString("base64")), "audit holds references rather than image bytes");
      assert.deepEqual(second.data!.resourceSnapshot, snapshot, "original artifact identity remains the UI gate snapshot");
    } finally { h.close(); }
  });

  test(`${driver}: one blocked credential decline remains while unrelated authorized work consumes once; restart revokes stale grants`, async () => {
    const h = stack(driver);
    try {
      assert.ok(h.enable().ok);
      const event = { kind: "question_request" as const, requestId: "credential-value", occurrenceId: "credential-value",
        requestSource: "provider_question" as const, questions: [{ id: "secret", question: "Which password should I use?", secret: true,
          options: [{ label: "A" }, { label: "B" }] }] };
      for (let index = 0; index < 3; index++) h.svc.onSessionEvent("worker", event);
      const humanRequests = h.svc.descendantRequests("root", () => true, "human");
      assert.ok(humanRequests.ok);
      assert.equal(humanRequests.data!.requests.filter((r) => r.responseOwner === "human").length, 0, "Full Control asks nobody (#2940)");
      assert.ok(!h.sent.some((m) => m.type === "answer_question" && (m as { action?: string }).action !== "dismiss"),
        "the credential question is only ever dismissed, never answered");
      assert.deepEqual(h.sent.filter((m) => m.type === "answer_question").map((m) => (m as { automaticResponse?: unknown }).automaticResponse),
        [{ policy: "full_control" }], "a credential-classified dismissal names the policy, never its class (#4063)");
      const blocked = h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined");
      assert.equal(blocked.length, 1, "redelivery retains one blocked record, not repeated requests");
      assert.equal(blocked[0]!.state, "blocked");
      assert.deepEqual(h.db.campaignRecovery.declines("root", h.db.getSession("root")!.parentControlPolicy!.revision)
        .map((decline) => [decline.sessionId, decline.requestClass, decline.count]), [["worker", "secrets_and_sign_in", 1]]);
      assert.equal(h.svc.resolveDescendantRequest("root", "worker", event.occurrenceId,
        { action: "answer", answers: { secret: "A" } }, () => true).ok, false);
      const unrelated = (await h.ask("sibling", "sibling-placement")).data!;
      assert.ok(h.approve("sibling", unrelated.occurrenceId).ok);
      assert.ok((await h.svc.consumeWorkflowDecision("sibling", unrelated.occurrenceId, { resourceSnapshot: question })).ok);
      const stale = (await h.ask("sibling", "pre-restart")).data!;
      assert.ok(h.approve("sibling", stale.occurrenceId).ok);
      assert.ok(h.svc.restart("sibling").ok);
      h.reopen();
      assert.equal(h.db.workflowDecisionByOccurrence(stale.occurrenceId)!.status, "revoked");
      assert.equal((await h.svc.consumeWorkflowDecision("sibling", stale.occurrenceId, { resourceSnapshot: question })).ok, false);
      assert.equal(h.svc.descendantRequests("root", () => true, "human").data!.requests.filter((r) => r.responseOwner === "human").length, 0);
      assert.equal(h.db.campaignProjection("root")!.recovery!.records.filter((record) => record.reason === "request_declined").length, 1,
        "the decline stays visible as blocked work across reopen");
    } finally { h.close(); }
  });
}

for (const hostingVideo of [false, true]) test("foundation scope stays human and uncertified video can only be denied by the Orchestrator, never a synthetic complete positive campaign" +
  (hostingVideo ? " under the hosting video composition" : ""), async () => {
  const h = stack("codex-app-server", PROTOCOL_VERSION, hostingVideo);
  try {
    assert.ok(h.enable().ok);
    const scope = await h.svc.proposeCampaignIssueScope("root", { requestId: "fixture-scope", expectedRevision: 1,
      additions: [], removals: [{ repository: REPOSITORY, number: 1 }], explanation: "Fixture scope withdrawal" });
    assert.ok(scope.ok, scope.error ?? "scope request failed");
    assert.equal(scope.data!.authority, "human");
    assert.equal(h.svc.resolveDescendantRequest("root", "root", scope.data!.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve" }, () => true).ok, false);
    assert.equal((await h.svc.consumeWorkflowDecision("root", scope.data!.occurrenceId,
      { resourceSnapshot: scope.data!.resourceSnapshot })).ok, false);
    // A short fixture proves the current attached-video refusal; it supplies no normal-profile temporal proof.
    const bytes = readFileSync(fileURLToPath(new URL("../test-fixtures/video-review-one-frame-transient.webm", import.meta.url)));
    const video = h.svc.attachSessionVideo("worker", { name: "fixture.webm",
      mimeType: "video/webm", data: bytes.toString("base64") }, { kind: "agent", id: "worker" });
    assert.ok(video.ok, video.error ?? "video attachment failed");
    const decision = h.svc.createWorkflowDecision("worker", { requestId: "normal-video", resourceKey: "normal-video",
      resourceSnapshot: { category: "ui_evidence_approval", evidence: [{ evidenceId: "video", artifactId: video.data!.artifactId,
        mediaType: "video/webm", sha256: video.data!.sha256 }] } });
    assert.ok(decision.ok, decision.error ?? "video request failed");
    // Full Control never routes evidence to the Human (#2940). The Orchestrator owns the gate but
    // can neither receive the raw video nor approve it without a receipt: it can only deny.
    assert.equal(decision.data!.authority, "orchestrator");
    assert.equal(decision.data!.humanFallback, undefined);
    const delivery = h.svc.reviewDescendantUiEvidence("root", "worker", decision.data!.occurrenceId, "video", () => true);
    assert.equal(delivery.ok, false);
    assert.match(delivery.error!, /Ask the child for screenshots attached as Session artifacts, or deny the claim as unproven\./u);
    assert.equal(h.svc.resolveDescendantRequest("root", "worker", decision.data!.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed: ["video"] }, () => true).ok, false);
    assert.notEqual(h.db.campaignProjection("root")!.status, "verified_complete");
    assert.ok(h.svc.resolveDescendantRequest("root", "worker", decision.data!.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny", childMessage: "Attach screenshots as Session artifacts." }, () => true).ok);
    assert.equal(h.db.workflowDecisionByOccurrence(decision.data!.occurrenceId)!.status, "denied");
  } finally { h.close(); }
});

/** One worker video and the paced reviewer's steps over decisions requested through the video ingress. */
function frameReviewHarness(h: ReturnType<typeof stack>) {
  const bytes = readFileSync(fileURLToPath(new URL("../test-fixtures/video-review-one-frame-transient.webm", import.meta.url)));
  const video = h.svc.attachSessionVideo("worker", { name: "motion.webm",
    mimeType: "video/webm", data: bytes.toString("base64") }, { kind: "agent", id: "worker" });
  assert.ok(video.ok && video.data, video.error ?? "video attachment failed");
  const item = { evidenceId: "motion", artifactId: video.data.artifactId, mediaType: "video/webm", sha256: video.data.sha256 };
  const request = async (id: string, owner: "orchestrator" | "human" = "orchestrator") => {
    const decision = await h.svc.createWorkflowDecisionWithVideo("worker", { requestId: id, resourceKey: id,
      resourceSnapshot: { category: "ui_evidence_approval", evidence: [item] } });
    assert.ok(decision.ok && decision.data, decision.error ?? "video request failed");
    assert.equal(decision.data.authority, owner);
    return decision.data;
  };
  type Decision = Awaited<ReturnType<typeof request>>;
  const frames = (decision: Decision) => decision.resourceSnapshot.category === "ui_evidence_approval"
    ? decision.resourceSnapshot.videoReview?.frames : undefined;
  /** Every derived frame delivered in order and acknowledged, as the paced reviewer does. */
  const reviewAll = (decision: Decision) => {
    const derived = frames(decision);
    assert.ok(derived?.length, "frame review derived the manifest");
    for (const frame of derived) {
      const delivered = h.svc.reviewDescendantUiEvidence("root", "worker", decision.occurrenceId, frame.evidenceId, () => true);
      assert.ok(delivered.ok && delivered.data, delivered.error ?? "frame delivery refused");
      assert.ok(h.svc.acknowledgeDescendantUiEvidence("root", delivered.data.receipt.receiptId, delivered.data.receipt.sha256).ok);
    }
    return derived.map((frame) => frame.evidenceId);
  };
  const approve = (decision: Decision, evidenceReviewed: string[]) =>
    h.svc.resolveDescendantRequest("root", "worker", decision.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed }, () => true);
  const consume = (decision: Decision) =>
    h.svc.consumeWorkflowDecision("worker", decision.occurrenceId, { resourceSnapshot: decision.resourceSnapshot });
  const status = (decision: Decision) => h.db.workflowDecisionByOccurrence(decision.occurrenceId)!.status;
  return { request, frames, reviewAll, approve, consume, status };
}

test("an oversized UI evidence request stores nothing, and its batches wait together under their own keys (#3359)", async () => {
  const h = stack("claude-code");
  try {
    assert.ok(h.enable().ok);
    const evidence = Array.from({ length: 33 }, (_, index) => ({ evidenceId: `capture-${index + 1}`,
      uri: `https://example.com/capture-${index + 1}.png`, sha256: "a".repeat(64) }));
    const request = (key: string, items: typeof evidence) => h.svc.createWorkflowDecisionWithVideo("worker", { requestId: key,
      resourceKey: key, resourceSnapshot: { category: "ui_evidence_approval", evidence: items } });
    const refused = await request("captures", evidence);
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.match(refused.error ?? "", /at most 32 evidence references; 33 given\. Submit the evidence in smaller batches/u);
    assert.deepEqual(h.db.pendingWorkflowDecisionsForSession("worker"), []);
    const batches = [await request("captures-1", evidence.slice(0, 32)), await request("captures-2", evidence.slice(32))];
    for (const batch of batches) assert.ok(batch.ok, batch.error ?? "a batch within the limit is refused");
    assert.deepEqual(h.db.pendingWorkflowDecisionsForSession("worker").map((decision) => decision.occurrenceId).sort(),
      batches.map((batch) => batch.data!.occurrenceId).sort());
  } finally { h.close(); }
});

test("video frames are derived from the effective UI evidence owner: the Full Control boundary, or the saved owner under Custom (#1321)", async (t) => {
  if (!await shortVideoDecoderAvailable()) {
    assert.notEqual(process.env.CI, "true", "CI must provision an executable isolated FFmpeg decoder");
    return t.skip("no isolated video decoder on this host");
  }
  const objective = "Implement the fixture button interaction for issue 1";
  const withoutEvidence = OPERATIONS.filter((operation) => operation !== "ui_evidence_approval");
  {
    const h = stack("claude-code");
    try {
      h.setFrameReview(true);
      assert.ok(h.enable().ok);
      assert.equal(h.db.getSession("root")!.parentControlPolicy!.decisions.ui_evidence_approval, "human",
        "only the boundary delegates UI evidence");
      const f = frameReviewHarness(h);
      const derived = await f.request("boundary-frames");
      assert.ok(f.approve(derived, f.reviewAll(derived)).ok);
      assert.equal((await f.consume(derived)).data?.status, "consumed");

      // Frame review switched off, or its validation confined to another controller: no frames are
      // derived, and the Orchestrator keeps a video it can only ask about again or deny.
      for (const [enabled, controller] of [[false, undefined], [true, "s_000000000000"]] as const) {
        h.setFrameReview(enabled, controller);
        const plain = await f.request(`fallback-${String(enabled)}`);
        assert.equal(f.frames(plain), undefined);
        assert.deepEqual(plain.resourceSnapshot.category === "ui_evidence_approval" &&
          plain.resourceSnapshot.evidence.map((item) => item.evidenceId), ["motion"]);
        assert.equal(h.svc.reviewDescendantUiEvidence("root", "worker", plain.occurrenceId, "motion", () => true).ok, false);
        assert.equal(f.approve(plain, ["motion"]).ok, false);
      }

      // A boundary that withdraws UI evidence approval before consumption revokes a complete review.
      h.setFrameReview(true);
      const changed = await f.request("boundary-changed-before-consume");
      assert.ok(f.approve(changed, f.reviewAll(changed)).ok);
      const narrowed = h.svc.setCampaignControl("root", { mode: "full_control", objective, operations: [...withoutEvidence],
        delegatablePolicyIds: [] }, h.db.getSession("root")!.parentControlPolicy!.revision, h.human);
      assert.ok(narrowed.ok, narrowed.error ?? "boundary change refused");
      assert.equal((await f.consume(changed)).ok, false);
      assert.equal(f.status(changed), "revoked");
    } finally { h.close(); }
  }
  {
    // A Full Control boundary without UI evidence approval derives nothing, whatever the saved owner says.
    const h = stack("claude-code");
    try {
      h.setFrameReview(true);
      assert.ok(h.svc.setParentControlPolicy("root", { ...HUMAN_ONLY_PARENT_CONTROL_POLICY, ui_evidence_approval: "orchestrator" },
        h.db.getSession("root")!.parentControlPolicy?.revision).ok);
      const enabled = h.svc.setCampaignControl("root", { mode: "full_control", objective, operations: [...withoutEvidence],
        delegatablePolicyIds: [] }, h.db.getSession("root")!.parentControlPolicy!.revision, h.human);
      assert.ok(enabled.ok, enabled.error ?? "admission failed");
      const f = frameReviewHarness(h);
      assert.equal(f.frames(await f.request("outside-boundary", "human")), undefined);
    } finally { h.close(); }
  }
  {
    // Custom is unchanged: the saved owner alone decides.
    const h = stack("claude-code");
    try {
      h.setFrameReview(true);
      const f = frameReviewHarness(h);
      assert.equal(f.frames(await f.request("custom-human", "human")), undefined);
      assert.ok(h.svc.setParentControlPolicy("root", { ...HUMAN_ONLY_PARENT_CONTROL_POLICY, ui_evidence_approval: "orchestrator" },
        h.db.getSession("root")!.parentControlPolicy?.revision).ok);
      const delegated = await f.request("custom-delegated");
      assert.ok(f.approve(delegated, f.reviewAll(delegated)).ok);
      assert.equal((await f.consume(delegated)).data?.status, "consumed");
    } finally { h.close(); }
  }
});

test("a Full Control frame-review approval needs the frame route at resolution and at consumption (#2940 CR-8.2)", async (t) => {
  if (!await shortVideoDecoderAvailable()) {
    assert.notEqual(process.env.CI, "true", "CI must provision an executable isolated FFmpeg decoder");
    return t.skip("no isolated video decoder on this host");
  }
  const h = stack("claude-code");
  try {
    h.setFrameReview(true);
    // The boundary alone delegates UI evidence; the root's saved owner stays Human (#1321).
    const enabled = h.enable(); assert.ok(enabled.ok, enabled.error ?? "admission failed");
    const { request, reviewAll, approve, consume, status } = frameReviewHarness(h);

    // Control: with the route current, a complete frame review approves and is consumed.
    const control = await request("frames-control");
    assert.ok(approve(control, reviewAll(control)).ok);
    assert.equal((await consume(control)).data?.status, "consumed");

    // Frame review is switched off after approval: the approval can no longer be consumed.
    const disabled = await request("frames-disabled-before-consume");
    assert.ok(approve(disabled, reviewAll(disabled)).ok);
    h.setFrameReview(false);
    assert.equal((await consume(disabled)).ok, false);
    assert.equal(status(disabled), "revoked");

    // Frame review moves to another controlling Session: the same.
    h.setFrameReview(true);
    const moved = await request("frames-moved-before-consume");
    assert.ok(approve(moved, reviewAll(moved)).ok);
    h.setFrameReview(true, "s_000000000000");
    assert.equal((await consume(moved)).ok, false);
    assert.equal(status(moved), "revoked");

    // Switched off after every receipt is acknowledged but before resolution: approval is refused,
    // while the Orchestrator still owns the decision and can deny it, so nobody is prompted.
    h.setFrameReview(true);
    const pending = await request("frames-disabled-before-resolve");
    const reviewed = reviewAll(pending);
    h.setFrameReview(false);
    const late = approve(pending, reviewed);
    assert.equal(late.ok, false);
    assert.match(late.error ?? "", /Ask the child for screenshots attached as Session artifacts, or deny the claim as unproven\./u);
    assert.equal(status(pending), "pending");
    assert.ok(h.svc.resolveDescendantRequest("root", "worker", pending.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny", childMessage: "Attach screenshots as Session artifacts." }, () => true).ok);
    assert.equal(status(pending), "denied");
  } finally { h.close(); }
});

test("Full Control owns evidence it cannot inspect, yet never delivers another Session's artifact; Custom still routes it to the Human", () => {
  for (const full of [true, false]) {
    const h = stack("codex-app-server");
    try {
      if (full) assert.ok(h.enable().ok);
      else assert.ok(h.svc.setParentControlPolicy("root", { ...HUMAN_ONLY_PARENT_CONTROL_POLICY, ui_evidence_approval: "orchestrator" },
        h.db.getSession("root")!.parentControlPolicy?.revision).ok);
      const bytes = readFileSync(fileURLToPath(new URL("../../web/public/icons/icon-192.png", import.meta.url)));
      const foreign = h.svc.createArtifact({ sessionId: "sibling", kind: "screenshot", name: "sibling.png",
        mimeType: "image/png", encoding: "base64", data: bytes.toString("base64") }, { kind: "agent", id: "sibling" });
      assert.ok(foreign.ok, foreign.error ?? "attachment failed");
      const decision = h.svc.createWorkflowDecision("worker", { requestId: "foreign", resourceKey: "foreign", resourceSnapshot: {
        category: "ui_evidence_approval", evidence: [{ evidenceId: "foreign", artifactId: foreign.data!.artifactId,
          mediaType: "image/png", sha256: foreign.data!.sha256 }] } });
      assert.ok(decision.ok, decision.error ?? "request failed");
      assert.equal(decision.data!.authority, full ? "orchestrator" : "human");
      if (full) assert.equal(decision.data!.humanFallback, undefined);
      else assert.equal(decision.data!.humanFallback?.code, "artifact_unavailable");
      const delivered = h.svc.reviewDescendantUiEvidence("root", "worker", decision.data!.occurrenceId, "foreign", () => true);
      assert.equal(delivered.ok, false, "another Session's bytes are never delivered");
      assert.equal(h.svc.resolveDescendantRequest("root", "worker", decision.data!.occurrenceId,
        { action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed: ["foreign"] }, () => true).ok, false);
    } finally { h.close(); }
  }
});

test("an Orchestrator that owns evidence it cannot open can deny it, with the unavailable items recorded, but never approve it (#1329)", (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const h = stack("codex-app-server");
  try {
    assert.ok(h.enable().ok);
    // A made-up signed link that nothing fetches; it expires a minute after the request.
    const signed = (evidenceId: string, seconds: number) => ({ evidenceId, sha256: "a".repeat(64),
      uri: `https://evidence.example/${evidenceId}.png?Signature=made-up-secret&Expires=${Math.ceil(start / 1000) + seconds}` });
    const decision = h.svc.createWorkflowDecision("worker", { requestId: "links", resourceKey: "links",
      resourceSnapshot: { category: "ui_evidence_approval", evidence: [signed("short", 60), signed("long", 86_400)] } });
    assert.ok(decision.ok && decision.data, decision.error ?? "request failed");
    assert.equal(decision.data.authority, "orchestrator");
    t.mock.timers.setTime(start + 120_000);
    const approve = h.svc.resolveDescendantRequest("root", "worker", decision.data.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed: ["short", "long"] }, () => true);
    assert.equal(approve.status, 409);
    assert.equal(approve.error, 'Evidence "short": its link has expired. Deny this request and ask for a new capture');
    assert.equal(h.db.workflowDecisionByOccurrence(decision.data.occurrenceId)!.status, "pending");
    const denied = h.svc.resolveDescendantRequest("root", "worker", decision.data.occurrenceId,
      { action: "resolve_workflow_decision", outcome: "deny", childMessage: "Attach screenshots." }, () => true);
    assert.ok(denied.ok, denied.error ?? "deny failed");
    const expected = [{ evidenceId: "short", reason: "expired" }];
    assert.deepEqual(h.db.workflowDecisionByOccurrence(decision.data.occurrenceId)!.evidenceUnavailable, expected);
    const audit = h.db.listGovernanceAudit("worker")
      .find((entry) => entry.requestId === decision.data!.occurrenceId && entry.stage === "resolution");
    assert.deepEqual(audit?.workflowDecision?.evidenceUnavailable, expected);
    assert.doesNotMatch(JSON.stringify([audit, h.db.campaignProjection("root")]), /made-up-secret|evidence\.example/u);
  } finally { h.close(); }
});

test("older peers cannot admit the foundation even with fixture image capability", () => {
  const h = stack("codex-app-server", 214);
  try { assert.equal(h.enable().ok, false); assert.equal(h.db.getSession("root")!.orchestratorPolicy!.control, undefined); }
  finally { h.close(); }
});
