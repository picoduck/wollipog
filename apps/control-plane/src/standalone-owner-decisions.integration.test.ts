import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  HUMAN_ONLY_PARENT_CONTROL_POLICY,
  OWNER_QUESTION_ANSWER_ID,
  OWNER_QUESTION_NOTE_ID,
  PROTOCOL_VERSION,
  pendingRequests,
  presentOwnerQuestionRequest,
  type ControlPlaneToRunner,
  type ForgeDecisionAction,
  type RunnerMetadata,
  type WorkflowDecisionResourceSnapshot,
} from "@wollipog/protocol";
import { serveSessionManagementMcp, type McpFetch } from "../../runner/src/session-management-mcp.js";
import { runWollipogCli } from "../../runner/src/wollipog-cli.js";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { SessionsService } from "./sessions.js";

const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
const PNG_SHA = createHash("sha256").update(PNG_BYTES).digest("hex");

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeHarness(options: {
  runnerProtocol?: number;
  driver?: "acp" | "claude-code";
  repository?: string;
  withLocation?: boolean;
} = {}) {
  const db = ControlPlaneDb.open(":memory:");
  const identity = db.localIdentityContext();
  const principal: HumanPrincipal = { ...identity, kind: "human", actorId: identity.userId };
  const owner = { kind: "human" as const, id: principal.userId };
  const otherHuman = { kind: "human" as const, id: "someone-else" };
  let repo = options.repository ?? "team/repo";
  const runnerProtocol = options.runnerProtocol ?? PROTOCOL_VERSION;
  const driver = options.driver ?? "acp";

  const metadata: RunnerMetadata = {
    runnerId: "r",
    hostname: "test-host",
    os: "linux",
    version: "test",
    workspaces: [{ id: "w", name: "Repo", path: "/repos/project" }],
    agents: [
      { id: "agent-acp", name: "Antigravity", command: "agy", args: [], env: {}, driver: "acp", context: { kind: "native" }, available: true },
      { id: "agent-claude", name: "Claude", command: "claude", args: [], env: {}, driver: "claude-code", context: { kind: "native" }, available: true },
    ],
    runtime: {
      dataDir: "/tmp/wollipog-test",
      worktreeRoot: "/tmp/wollipog-test/worktrees",
      maxConcurrentSessions: 4,
      campaignLaunchInspection: { version: 4 },
    },
  };
  db.registerRunner(metadata, 1, runnerProtocol);

  const project = db.createProject({ name: "Standalone Project", now: 1 });
  const location = options.withLocation === false
    ? null
    : db.addProjectLocation(project.id, { runnerId: "r", workspaceId: "w", addedByUserId: principal.userId }, 1);

  db.createSession({
    id: "solo",
    runnerId: "r",
    workspaceId: "w",
    agentId: driver === "claude-code" ? "agent-claude" : "agent-acp",
    title: "Standalone Task",
    useWorktree: false,
    driver,
    role: "normal",
    projectId: location ? project.id : undefined,
    projectLocationId: location?.id,
    now: 1,
    config: {},
  });
  db.updateSessionStatus("solo", "running", 2);

  const hub = new Hub(db);
  const toRunner: ControlPlaneToRunner[] = [];
  const runnerRequests: ControlPlaneToRunner[] = [];
  const forgeActions: ForgeDecisionAction[] = [];
  let publishedTitle = "Follow-up: tighten retry backoff";
  let publishedBody = "Track exponential backoff after standalone fix.";
  let publishedLabels = ["enhancement"];

  hub.isRunnerOnline = () => true;
  hub.sessionChangedById = () => {};
  hub.sendToRunner = (_runner, message) => { toRunner.push(message); return true; };
  hub.requestFromRunner = (async (_runnerId: string, _requestId: string, message: ControlPlaneToRunner) => {
    runnerRequests.push(message);
    if (message.type === "campaign_launch_inspect") {
      return {
        type: "campaign_launch_inspection_result",
        requestId: message.requestId,
        ok: true,
        workspaceId: message.workspaceId,
        repository: repo,
        issueNumbers: message.issueNumbers ?? [],
        digest: sha256(`${repo}:${message.workspaceId}`),
      };
    }
    if (message.type === "github_merge_preflight") {
      return {
        type: "github_merge_preflight_result",
        requestId: message.requestId,
        sessionId: message.sessionId,
        ok: true,
        check: {
          checkedAt: 100,
          closures: [{ issue: `${repo}#42`, sources: ["description"], excerpt: "Fixes #42" }],
        },
      };
    }
    if (message.type === "forge_decision_action") {
      forgeActions.push(message.action);
      if (message.action.kind === "pr_merge_enqueue") {
        return {
          type: "forge_decision_action_result",
          requestId: message.requestId,
          sessionId: message.sessionId,
          occurrenceId: message.occurrenceId,
          outcome: "enqueued",
        };
      }
      if (message.action.kind === "branch_deletion") {
        return {
          type: "forge_decision_action_result",
          requestId: message.requestId,
          sessionId: message.sessionId,
          occurrenceId: message.occurrenceId,
          outcome: "deleted",
        };
      }
      if (message.action.kind === "issue_publication") {
        publishedTitle = message.action.title;
        publishedBody = message.action.body;
        publishedLabels = [...message.action.labels];
        return {
          type: "forge_decision_action_result",
          requestId: message.requestId,
          sessionId: message.sessionId,
          occurrenceId: message.occurrenceId,
          outcome: "published",
          issue: 88,
        };
      }
    }
    if (message.type === "github_issue_closure") {
      if (message.operation === "inspect") {
        return {
          type: "github_issue_closure_result",
          requestId: message.requestId,
          sessionId: message.sessionId,
          ok: true,
          inspection: {
            repository: repo,
            issue: message.issue,
            title: "Standalone issue to close",
            url: `https://github.com/${repo}/issues/${message.issue}`,
            state: "OPEN",
            forgeDigest: sha256(`${repo}#${message.issue}:open`),
            openPullRequests: [],
          },
        };
      }
      if (message.operation === "execute") {
        return {
          type: "github_issue_closure_result",
          requestId: message.requestId,
          sessionId: message.sessionId,
          ok: true,
          result: {
            outcome: "closed",
            url: `https://github.com/${repo}/issues/${message.snapshot.issue}`,
            completedAt: 200,
          },
        };
      }
    }
    throw new Error(`Unexpected runner request: ${message.type}`);
  }) as Hub["requestFromRunner"];

  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });

  const prompts = (sessionId: string) => [
    ...toRunner.flatMap((message) => message.type === "prompt_session" && message.sessionId === sessionId ? [message.text] : []),
    ...(db.raw().prepare("SELECT payload_json FROM session_prompt_commands WHERE session_id=?").all(sessionId) as Array<{ payload_json: string }>)
      .map((row) => (JSON.parse(row.payload_json) as { text: string }).text),
  ];

  const attachPng = (artifactId: string, sessionId: string, bytes = PNG_BYTES) => {
    const digest = createHash("sha256").update(bytes).digest("hex");
    db.createArtifactBytes({
      artifactId,
      sessionId,
      kind: "screenshot",
      name: `${artifactId}.png`,
      mimeType: "image/png",
      encoding: "base64",
      sizeBytes: bytes.byteLength,
      sha256: digest,
      createdAt: 10,
      createdBy: { kind: "agent", id: sessionId },
    }, bytes);
    return digest;
  };

  return {
    db, svc, hub, principal, owner, otherHuman, project, location,
    toRunner, runnerRequests, forgeActions, prompts, attachPng,
    setRepo: (next: string) => { repo = next; },
  };
}

test("standalone Normal session Owner Question and Owner Approval route to owner, park blocking, resume, and never consume questions (#4894)", async () => {
  const h = makeHarness();
  try {
    // 1. Free-text Owner Question with suggested options
    const asked = await h.svc.createOwnerDecision("solo", {
      requestId: "q-1",
      resourceKey: "export-format",
      kind: "question",
      question: "Which export format should the standalone report use?",
      material: "Both **CSV** and **JSON** are supported.",
      options: [
        { optionId: "json", label: "JSON" },
        { optionId: "csv", label: "CSV" },
      ],
      recommendedOptionId: "json",
    });
    assert.equal(asked.status, 201, asked.error ?? "question created");
    assert.ok(asked.data);
    const question = asked.data;
    assert.equal(question.authority, "human");
    assert.equal(question.controllingSessionId, "solo");

    const soloParked = h.db.getSession("solo")!;
    assert.equal(soloParked.status, "input_required", "standalone Owner Question parks blocking");
    const card = pendingRequests(soloParked.pendingApproval).find((r) => r.occurrenceId === question.occurrenceId)!;
    assert.equal(card.async, undefined, "standalone Owner Question card is blocking");
    assert.equal(presentOwnerQuestionRequest(card).kind, "question");
    assert.equal(presentOwnerQuestionRequest(card).async, undefined);

    // Appears in human attention list (Inbox source).
    const listed = h.db.listSessions().find((s) => s.id === "solo")!;
    assert.ok(listed.attention?.humanActions?.some((action) => action.requestId === question.occurrenceId),
      "standalone Owner Question appears in Inbox humanActions");

    // Non-owner and agent resolutions are refused.
    assert.equal(h.svc.approve("solo", question.occurrenceId, "json", h.otherHuman).status, 403);
    assert.equal(h.svc.approve("solo", question.occurrenceId, "json", { kind: "agent", id: "solo" }).status, 403);
    assert.equal(h.svc.resolveWorkflowDecision("solo", "solo", question.occurrenceId,
      { outcome: "approve", selectedOptionId: "json" }, "orchestrator", { kind: "agent", id: "solo" }, () => true).status, 403);

    // Owner answers with free text via the question answer route.
    const answered = h.svc.answerQuestion("solo", question.occurrenceId, {
      [OWNER_QUESTION_ANSWER_ID]: "JSON (Recommended)",
      [OWNER_QUESTION_NOTE_ID]: "Include schema version 2.",
    }, h.owner, "submit", undefined, question.occurrenceId);
    assert.equal(answered.ok, true, answered.error ?? "owner answered");
    const resolvedQ = h.db.workflowDecisionByOccurrence(question.occurrenceId)!;
    assert.equal(resolvedQ.status, "approved");
    assert.equal(resolvedQ.selectedOptionId, "json");
    assert.equal(resolvedQ.childMessage, "Include schema version 2.");
    assert.equal(pendingRequests(h.db.getSession("solo")!.pendingApproval).length, 0);
    const answerPrompt = h.prompts("solo").find((text) => text.includes(question.occurrenceId));
    assert.ok(answerPrompt, "owner answer resumes standalone session");
    assert.match(answerPrompt!, /Include schema version 2\./u);

    // Owner Question can NEVER be consumed as an approval.
    const consumeQ = await h.svc.consumeWorkflowDecision("solo", question.occurrenceId, {
      resourceSnapshot: resolvedQ.resourceSnapshot,
    });
    assert.equal(consumeQ.status, 403);
    assert.match(consumeQ.error ?? "", /grants no authority/u);

    // 2. Free-text Owner Question with 0 suggested options
    h.db.updateSessionStatus("solo", "running", 20);
    const openQ = await h.svc.createOwnerDecision("solo", {
      requestId: "q-open",
      resourceKey: "open-question",
      kind: "question",
      question: "What release notes highlights do you want emphasized?",
      options: [],
    });
    assert.equal(openQ.status, 201, openQ.error ?? "open question created");
    assert.equal(h.svc.answerQuestion("solo", openQ.data!.occurrenceId, { [OWNER_QUESTION_ANSWER_ID]: "Focus on reliability." },
      h.owner, "submit", undefined, openQ.data!.occurrenceId).ok, true);
    assert.equal(h.db.workflowDecisionByOccurrence(openQ.data!.occurrenceId)!.childMessage, "Focus on reliability.");

    // 3. Generic Owner Approval (kind: "approval")
    h.db.updateSessionStatus("solo", "running", 30);
    const approval = await h.svc.createOwnerDecision("solo", {
      requestId: "ap-1",
      resourceKey: "schema-migration",
      kind: "approval",
      question: "Run the one-time local schema migration?",
      material: "Affects local cache only.",
      options: [
        { optionId: "run", label: "Run Migration" },
      ],
    });
    assert.equal(approval.status, 201, approval.error ?? "approval created");
    assert.equal(h.svc.approve("solo", approval.data!.occurrenceId, "run", h.otherHuman).status, 403);
    assert.equal(h.svc.approve("solo", approval.data!.occurrenceId, "run", h.owner).ok, true);
    assert.equal(h.db.workflowDecisionByOccurrence(approval.data!.occurrenceId)!.selectedOptionId, "run");

    // 4. ruleDelegation stays bound to Full Control campaigns and is refused for standalone sessions.
    const delegated = await h.svc.createOwnerDecision("solo", {
      requestId: "rd-1",
      resourceKey: "rule-del",
      question: "Delegate rule?",
      options: [{ optionId: "yes", label: "Yes" }, { optionId: "no", label: "No" }],
      ruleDelegation: {
        rule: { source: "~/.claude/CLAUDE.md", quote: "Ask before merging." },
        categories: ["pr_merge"],
      },
    });
    assert.equal(delegated.status, 400);
    assert.match(delegated.error ?? "", /Full Control Owner Approval/u);
  } finally {
    h.db.close();
  }
});

test("standalone Normal session dedicated typed approvals bind targets, verify artifacts/Location, and enforce one-shot execution (#4894)", async () => {
  const h = makeHarness({ driver: "acp" });
  try {
    // 1. pr_merge (non-hook ACP driver executes approved merge directly through Wollipog)
    const mergeSnap: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge",
      repository: "team/repo",
      pullRequest: 7,
      headSha: HEAD_SHA,
      reviewResult: "merge",
      requiredChecks: {
        headSha: HEAD_SHA,
        status: "passed",
        checkedAt: 10,
        checks: [{ name: "Typecheck, Test & Sidecar Bundle", state: "passed" }],
      },
      intendedClosures: ["team/repo#42"],
    };
    const mergeReq = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "merge-1",
      resourceKey: "team/repo#7",
      resourceSnapshot: mergeSnap,
    });
    assert.equal(mergeReq.status, 201, mergeReq.error ?? "pr_merge created");
    assert.equal(mergeReq.data!.authority, "human");
    assert.equal(h.svc.approve("solo", mergeReq.data!.occurrenceId, "approve", h.otherHuman).status, 403);
    assert.equal(h.svc.approve("solo", mergeReq.data!.occurrenceId, "approve", h.owner).ok, true);

    const mergeExec = await h.svc.executeWorkflowDecision("solo", mergeReq.data!.occurrenceId, {
      resourceDigest: mergeReq.data!.resourceDigest,
    });
    assert.equal(mergeExec.ok, true, mergeExec.error ?? "pr_merge executed");
    assert.equal(mergeExec.data!.status, "consumed");
    assert.equal(mergeExec.data!.forgeAction?.outcome, "enqueued");
    // Replay is refused.
    const mergeReplay = await h.svc.executeWorkflowDecision("solo", mergeReq.data!.occurrenceId, {
      resourceDigest: mergeReq.data!.resourceDigest,
    });
    assert.equal(mergeReplay.status, 409);

    // 2. merged_branch_deletion (separate approval, one-shot execute; temporary deletion refused)
    const tempDel = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "temp-del-1",
      resourceKey: "temp-branch",
      resourceSnapshot: {
        category: "merged_branch_deletion",
        merged: false,
        repository: "team/repo",
        branch: "tmp/foo",
        headSha: HEAD_SHA,
        temporaryReceiptId: "receipt_1",
        dependentPullRequests: { checkedAt: 10, open: [] },
      },
    });
    assert.equal(tempDel.status, 409);

    const delSnap: WorkflowDecisionResourceSnapshot = {
      category: "merged_branch_deletion",
      merged: true,
      repository: "team/repo",
      branch: "feat/standalone",
      pullRequest: 7,
      headSha: HEAD_SHA,
      mergeCommitSha: HEAD_SHA,
      dependentPullRequests: { checkedAt: 10, open: [] },
    };
    const delReq = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "del-1",
      resourceKey: "team/repo:feat/standalone",
      resourceSnapshot: delSnap,
    });
    assert.equal(delReq.status, 201, delReq.error ?? "merged_branch_deletion created");
    assert.equal(h.svc.approve("solo", delReq.data!.occurrenceId, "approve", h.owner).ok, true);
    const delExec = await h.svc.executeWorkflowDecision("solo", delReq.data!.occurrenceId, {
      resourceDigest: delReq.data!.resourceDigest,
    });
    assert.equal(delExec.ok, true, delExec.error ?? "branch deletion executed");
    assert.equal(delExec.data!.status, "consumed");
    assert.equal(delExec.data!.forgeAction?.outcome, "deleted");
    assert.equal((await h.svc.executeWorkflowDecision("solo", delReq.data!.occurrenceId, {
      resourceDigest: delReq.data!.resourceDigest,
    })).status, 409, "branch deletion cannot replay");

    // 3. follow_up_issue_publication (exact payload bound; recommendationId refused; stale consume revokes)
    const withRec = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "pub-rec",
      resourceKey: "pub-rec",
      resourceSnapshot: {
        category: "follow_up_issue_publication",
        repository: "team/repo",
        sanitizedTitle: "Title",
        sanitizedBody: "Body",
        labels: ["bug"],
        recommendationId: "rec_1",
      },
    });
    assert.equal(withRec.status, 400);

    const pubSnap: WorkflowDecisionResourceSnapshot = {
      category: "follow_up_issue_publication",
      repository: "team/repo",
      sanitizedTitle: "Follow-up: tighten retry backoff",
      sanitizedBody: "Track exponential backoff after standalone fix.",
      labels: ["enhancement"],
    };
    const pubReq1 = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "pub-1",
      resourceKey: "pub-backoff",
      resourceSnapshot: pubSnap,
    });
    assert.equal(pubReq1.status, 201, pubReq1.error ?? "publication created");
    assert.equal(h.svc.approve("solo", pubReq1.data!.occurrenceId, "approve", h.owner).ok, true);
    // Changed body on consume is refused and revokes the stale approval.
    const pubTampered = await h.svc.consumeWorkflowDecision("solo", pubReq1.data!.occurrenceId, {
      resourceSnapshot: { ...pubSnap, sanitizedBody: "Tampered body!" },
    });
    assert.equal(pubTampered.status, 409);
    assert.equal(h.db.workflowDecisionByOccurrence(pubReq1.data!.occurrenceId)!.status, "revoked");

    // Fresh approval executes through Wollipog and consumes once.
    const pubReq2 = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "pub-2",
      resourceKey: "pub-backoff-2",
      resourceSnapshot: pubSnap,
    });
    assert.equal(pubReq2.status, 201, pubReq2.error ?? "publication 2 created");
    assert.equal(h.svc.approve("solo", pubReq2.data!.occurrenceId, "approve", h.owner).ok, true);
    const pubExec = await h.svc.executeWorkflowDecision("solo", pubReq2.data!.occurrenceId, {
      resourceDigest: pubReq2.data!.resourceDigest,
    });
    assert.equal(pubExec.ok, true, pubExec.error ?? "publication executed");
    assert.equal(pubExec.data!.status, "consumed");
    assert.equal(pubExec.data!.forgeAction?.publishedIssue, 88);
    assert.equal((await h.svc.executeWorkflowDecision("solo", pubReq2.data!.occurrenceId, {
      resourceDigest: pubReq2.data!.resourceDigest,
    })).status, 409, "publication cannot replay");

    // 4. ui_evidence_approval (session-owned artifact integrity verified at create, approve, and consume)
    h.db.createSession({
      id: "other-session", runnerId: "r", workspaceId: "w", agentId: "agent-acp",
      title: "Other", useWorktree: false, driver: "acp", role: "normal", now: 1, config: {},
    });
    const foreignDigest = h.attachPng("art_foreign", "other-session");
    const foreignReq = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "ui-foreign",
      resourceKey: "ui-foreign",
      resourceSnapshot: {
        category: "ui_evidence_approval",
        evidence: [{ evidenceId: "shot-1", artifactId: "art_foreign", mediaType: "image/png", sha256: foreignDigest }],
      },
    });
    assert.equal(foreignReq.status, 409, "foreign session artifact is refused");

    const ownDigest = h.attachPng("art_own", "solo");
    const uiSnap: WorkflowDecisionResourceSnapshot = {
      category: "ui_evidence_approval",
      evidence: [{ evidenceId: "shot-1", artifactId: "art_own", mediaType: "image/png", sha256: ownDigest }],
    };
    const uiReq = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "ui-1",
      resourceKey: "ui-modal",
      resourceSnapshot: uiSnap,
    });
    assert.equal(uiReq.status, 201, uiReq.error ?? "ui_evidence_approval created");
    assert.equal(h.svc.resolveWorkflowDecision("solo", "solo", uiReq.data!.occurrenceId,
      { outcome: "approve", evidenceReviewed: ["shot-1"] }, "human", h.owner, () => true).ok, true);
    const uiConsume = await h.svc.consumeWorkflowDecision("solo", uiReq.data!.occurrenceId, {
      resourceSnapshot: uiSnap,
    });
    assert.equal(uiConsume.ok, true, uiConsume.error ?? "ui_evidence_approval consumed");
    assert.equal(uiConsume.data!.status, "consumed");
    assert.equal((await h.svc.consumeWorkflowDecision("solo", uiReq.data!.occurrenceId, {
      resourceSnapshot: uiSnap,
    })).status, 409, "ui_evidence_approval cannot replay");

    // 5. issue_closure (inspect + approve + one-shot execute; dispositionRecommendationId refused)
    const badClosure = await h.svc.requestGithubIssueClosure("solo", {
      requestId: "cl-bad",
      issue: 42,
      reason: "not_planned",
      explanation: "Obsolete.",
      evidence: ["Verified."],
      dispositionRecommendationId: "rec_1",
    });
    assert.equal(badClosure.status, 400);

    const closureReq = await h.svc.requestGithubIssueClosure("solo", {
      requestId: "cl-1",
      issue: 42,
      repository: "team/repo",
      reason: "completed",
      explanation: "Delivered in PR #7.",
      evidence: ["PR #7 merged on main."],
      comment: "Closing as completed via PR #7.",
    });
    assert.equal(closureReq.ok, true, closureReq.error ?? "issue_closure created");
    const closureDecision = closureReq.data!.decision!;
    assert.equal(closureDecision.authority, "human");
    assert.equal(closureDecision.category, "issue_closure");
    const inspectMsg = [...h.runnerRequests].reverse().find((m) => m.type === "github_issue_closure" && m.operation === "inspect");
    assert.ok(inspectMsg && inspectMsg.type === "github_issue_closure" && inspectMsg.standalone === true);
    assert.equal(inspectMsg.expectedRepository, "team/repo");

    assert.equal(h.svc.approve("solo", closureDecision.occurrenceId, "approve", h.otherHuman).status, 403);
    assert.equal(h.svc.approve("solo", closureDecision.occurrenceId, "approve", h.owner).ok, true);
    const closureExec = await h.svc.executeGithubIssueClosure("solo", closureDecision.occurrenceId, closureDecision.resourceDigest);
    assert.equal(closureExec.ok, true, closureExec.error ?? "issue_closure executed");
    assert.equal(closureExec.data!.status, "consumed");
    assert.equal(closureExec.data!.issueClosureResult?.outcome, "closed");
    const execMsg = [...h.runnerRequests].reverse().find((m) => m.type === "github_issue_closure" && m.operation === "execute");
    assert.ok(execMsg && execMsg.type === "github_issue_closure" && execMsg.standalone === true);
    assert.equal(execMsg.expectedRepository, "team/repo");
    assert.equal((await h.svc.executeGithubIssueClosure("solo", closureDecision.occurrenceId, closureDecision.resourceDigest)).status, 409,
      "issue_closure cannot replay");
  } finally {
    h.db.close();
  }
});

test("standalone Claude Code pr_merge preserves arm-then-execute and revokes stale head (#4894)", async () => {
  const h = makeHarness({ driver: "claude-code" });
  try {
    const snap: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge",
      repository: "team/repo",
      pullRequest: 9,
      headSha: HEAD_SHA,
      reviewResult: "merge",
      requiredChecks: {
        headSha: HEAD_SHA,
        status: "passed",
        checkedAt: 10,
        checks: [{ name: "CI", state: "passed" }],
      },
      intendedClosures: ["team/repo#42"],
    };
    const req = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "cc-merge-1",
      resourceKey: "team/repo#9",
      resourceSnapshot: snap,
    });
    assert.equal(req.status, 201, req.error ?? "created");
    assert.equal(h.svc.approve("solo", req.data!.occurrenceId, "approve", h.owner).ok, true);

    // Unarmed execute on claude-code still requires arming first.
    const unarmed = await h.svc.executeWorkflowDecision("solo", req.data!.occurrenceId, {
      resourceDigest: req.data!.resourceDigest,
    });
    assert.equal(unarmed.status, 409);
    assert.match(unarmed.error ?? "", /arm the merge first/u);

    // Arming with exact action succeeds, then execute runs once and consumes.
    const approved = h.svc.workflowDecision("solo", req.data!.occurrenceId).data!;
    assert.ok(approved.approvedAction);
    const armed = await h.svc.consumeWorkflowDecision("solo", req.data!.occurrenceId, {
      resourceSnapshot: snap,
      action: approved.approvedAction,
    });
    assert.equal(armed.ok, true, armed.error ?? "armed");
    assert.ok(armed.data!.actionAdmission);

    const exec = await h.svc.executeWorkflowDecision("solo", req.data!.occurrenceId, {
      resourceDigest: req.data!.resourceDigest,
    });
    assert.equal(exec.ok, true, exec.error ?? "executed");
    assert.equal(exec.data!.status, "consumed");

    // Stale head on consume is refused and revokes approval.
    const req2 = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "cc-merge-2",
      resourceKey: "team/repo#10",
      resourceSnapshot: { ...snap, pullRequest: 10 },
    });
    assert.equal(req2.status, 201);
    assert.equal(h.svc.approve("solo", req2.data!.occurrenceId, "approve", h.owner).ok, true);
    const stale = await h.svc.consumeWorkflowDecision("solo", req2.data!.occurrenceId, {
      resourceSnapshot: { ...snap, pullRequest: 10, headSha: OTHER_SHA, requiredChecks: { ...snap.requiredChecks, headSha: OTHER_SHA } },
    });
    assert.equal(stale.status, 409);
    assert.equal(h.db.workflowDecisionByOccurrence(req2.data!.occurrenceId)!.status, "revoked");
  } finally {
    h.db.close();
  }
});

test("standalone reconnect restores pending approvals and Owner Questions; unauthorized repo, malformed ancestry, campaign child, and older runner are refused (#4894)", async () => {
  const h = makeHarness();
  try {
    // 1. Reconnect / card restoration
    const q = await h.svc.createOwnerDecision("solo", {
      requestId: "rec-q",
      resourceKey: "rec-q",
      kind: "question",
      question: "Keep waiting after reconnect?",
      options: [{ optionId: "yes", label: "Yes" }],
    });
    assert.equal(q.status, 201);
    const m = await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "rec-m",
      resourceKey: "team/repo#55",
      resourceSnapshot: {
        category: "pr_merge",
        repository: "team/repo",
        pullRequest: 55,
        headSha: HEAD_SHA,
        reviewResult: "merge",
        requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
        intendedClosures: ["team/repo#42"],
      },
    });
    assert.equal(m.status, 201);

    // Simulate transient runner disconnect clearing projected cards, then reconnect reconciliation.
    h.svc.failRunnerSessions("r");
    assert.equal(h.db.getSession("solo")!.pendingApproval, null, "provisional disconnect clears projected cards");
    h.svc.reconcileRunnerSessions("r", ["solo"]);
    const restored = h.db.getSession("solo")!;
    assert.equal(restored.status, "input_required");
    const restoredIds = pendingRequests(restored.pendingApproval).map((r) => r.occurrenceId);
    assert.ok(restoredIds.includes(q.data!.occurrenceId), "Owner Question restored");
    assert.ok(restoredIds.includes(m.data!.occurrenceId), "pr_merge approval restored");
    assert.ok(pendingRequests(restored.pendingApproval).every((r) => !r.async), "restored standalone cards stay blocking");
    assert.equal(h.svc.answerQuestion("solo", q.data!.occurrenceId, { [OWNER_QUESTION_ANSWER_ID]: "Yes" },
      h.owner, "submit", undefined, q.data!.occurrenceId).ok, true);

    // 2. Unauthorized repository (outside Project Location's verified repo)
    assert.equal((await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "bad-repo-merge",
      resourceKey: "other/repo#1",
      resourceSnapshot: {
        category: "pr_merge", repository: "other/repo", pullRequest: 1, headSha: HEAD_SHA, reviewResult: "merge",
        requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      },
    })).status, 403);
    assert.equal((await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "bad-repo-del",
      resourceKey: "other/repo:b",
      resourceSnapshot: {
        category: "merged_branch_deletion", merged: true, repository: "other/repo", branch: "b",
        pullRequest: 1, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA,
        dependentPullRequests: { checkedAt: 10, open: [] },
      },
    })).status, 403);
    assert.equal((await h.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "bad-repo-pub",
      resourceKey: "other/repo:pub",
      resourceSnapshot: {
        category: "follow_up_issue_publication", repository: "other/repo", sanitizedTitle: "T", sanitizedBody: "B", labels: [],
      },
    })).status, 403);
    assert.equal((await h.svc.requestGithubIssueClosure("solo", {
      requestId: "bad-repo-close", issue: 1, repository: "other/repo",
      reason: "completed", explanation: "Done.", evidence: ["PR #1."],
    })).status, 403);

    // 3. Malformed ancestry (missing parentSessionId)
    h.db.createSession({
      id: "broken-ancestry", runnerId: "r", workspaceId: "w", agentId: "agent-acp",
      title: "Broken", useWorktree: false, driver: "acp", role: "normal",
      projectId: h.project.id, projectLocationId: h.location!.id,
      now: 1, config: {},
    });
    h.db.raw().exec("PRAGMA foreign_keys = OFF;");
    h.db.raw().prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?").run("missing-parent", "broken-ancestry");
    h.db.raw().exec("PRAGMA foreign_keys = ON;");
    h.db.updateSessionStatus("broken-ancestry", "running", 2);
    assert.equal((await h.svc.createOwnerDecision("broken-ancestry", {
      requestId: "ba-q", resourceKey: "ba-q", kind: "question", question: "Q?", options: [],
    })).status, 409);
    assert.equal((await h.svc.requestGithubIssueClosure("broken-ancestry", {
      requestId: "ba-cl", issue: 1, reason: "completed", explanation: "Done.", evidence: ["PR."],
    })).status, 409);
    assert.equal((await h.svc.createWorkflowDecisionWithVideo("broken-ancestry", {
      requestId: "ba-ui", resourceKey: "ba-ui",
      resourceSnapshot: { category: "ui_evidence_approval", evidence: [{ evidenceId: "e1", uri: "https://example.com/e1.png", sha256: PNG_SHA }] },
    })).status, 409);

    // 4. Campaign child remains refused on standalone owner-decision and issue-closure routes
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    h.db.createSession({
      id: "orch", runnerId: "r", workspaceId: "w", agentId: "agent-claude",
      title: "Orch", useWorktree: false, driver: "claude-code", role: "orchestrator",
      orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h.db.createSession({
      id: "child", runnerId: "r", workspaceId: "w", agentId: "agent-claude",
      title: "Child", useWorktree: false, driver: "claude-code", role: "normal",
      parentSessionId: "orch", projectId: h.project.id, projectLocationId: h.location!.id,
      now: 1, config: {},
    });
    h.db.updateSessionStatus("orch", "running", 2);
    h.db.updateSessionStatus("child", "running", 2);
    assert.equal((await h.svc.createOwnerDecision("child", {
      requestId: "ch-q", resourceKey: "ch-q", kind: "question", question: "Q?", options: [],
    })).status, 409);
    assert.equal((await h.svc.requestGithubIssueClosure("child", {
      requestId: "ch-cl", issue: 1, reason: "completed", explanation: "Done.", evidence: ["PR."],
    })).status, 403);
  } finally {
    h.db.close();
  }

  // 5. Older runner (< 412) receives actionable compatibility error
  const old = makeHarness({ runnerProtocol: 411 });
  try {
    const oldQ = await old.svc.createOwnerDecision("solo", {
      requestId: "old-q", resourceKey: "old-q", kind: "question", question: "Q?", options: [],
    });
    assert.equal(oldQ.status, 409);
    assert.match(oldQ.error ?? "", /runner|upgrade|compatible/iu);

    const oldMerge = await old.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "old-m", resourceKey: "team/repo#1",
      resourceSnapshot: {
        category: "pr_merge", repository: "team/repo", pullRequest: 1, headSha: HEAD_SHA, reviewResult: "merge",
        requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      },
    });
    assert.equal(oldMerge.status, 409);
    assert.match(oldMerge.error ?? "", /runner|upgrade|compatible/iu);

    const oldClose = await old.svc.requestGithubIssueClosure("solo", {
      requestId: "old-cl", issue: 1, reason: "completed", explanation: "Done.", evidence: ["PR."],
    });
    assert.equal(oldClose.status, 409);
    assert.match(oldClose.error ?? "", /runner|upgrade|compatible/iu);
  } finally {
    old.db.close();
  }
});

test("Custom campaign root own-work approvals respect strictProjectIsolation and stay human-owned (#4894)", async () => {
  const h = makeHarness();
  try {
    const createCustomRoot = (id: string, strictProjectIsolation: boolean) => {
      const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
      policy.execution = { ...policy.execution, strictProjectIsolation };
      policy.issueScope = { repository: "team/repo", issueNumbers: [42], revision: 1, authorizedByUserId: h.principal.userId, authorizedAt: 1 };
      policy.issueNumbers = [42];
      h.db.createSession({
        id, runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: id,
        useWorktree: false, driver: "acp", role: "orchestrator",
        projectId: h.project.id, projectLocationId: h.location!.id,
        orchestratorPolicy: policy,
        parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
        now: 1, config: {},
      });
      h.db.updateSessionStatus(id, "running", 2);
    };

    // 1. Custom root with strictProjectIsolation: false can request its own implementation approvals & owner questions
    createCustomRoot("custom-open", false);
    const mergeSnap: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge", repository: "team/repo", pullRequest: 11, headSha: HEAD_SHA, reviewResult: "merge",
      requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      intendedClosures: ["team/repo#42"],
    };
    const rootMerge = await h.svc.createWorkflowDecisionWithVideo("custom-open", {
      requestId: "cm-1", resourceKey: "team/repo#11", resourceSnapshot: mergeSnap,
    });
    assert.equal(rootMerge.status, 201, rootMerge.error ?? "custom root pr_merge created");
    assert.equal(rootMerge.data!.authority, "human");
    // Root agent cannot approve its own request.
    assert.equal(h.svc.resolveWorkflowDecision("custom-open", "custom-open", rootMerge.data!.occurrenceId,
      { outcome: "approve" }, "orchestrator", { kind: "agent", id: "custom-open" }, () => true).status, 403);
    assert.equal(h.svc.approve("custom-open", rootMerge.data!.occurrenceId, "approve", h.owner).ok, true);

    const rootDel = await h.svc.createWorkflowDecisionWithVideo("custom-open", {
      requestId: "cd-1", resourceKey: "team/repo:feat/root",
      resourceSnapshot: {
        category: "merged_branch_deletion", merged: true, repository: "team/repo", branch: "feat/root",
        pullRequest: 11, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA,
        dependentPullRequests: { checkedAt: 10, open: [] },
      },
    });
    assert.equal(rootDel.status, 201, rootDel.error ?? "custom root deletion created");
    assert.equal(rootDel.data!.authority, "human");

    const digest = h.attachPng("art_custom_root", "custom-open");
    const rootUi = await h.svc.createWorkflowDecisionWithVideo("custom-open", {
      requestId: "cu-1", resourceKey: "ui-root",
      resourceSnapshot: {
        category: "ui_evidence_approval",
        evidence: [{ evidenceId: "shot-1", artifactId: "art_custom_root", mediaType: "image/png", sha256: digest }],
      },
    });
    assert.equal(rootUi.status, 201, rootUi.error ?? "custom root UI evidence created");
    assert.equal(rootUi.data!.authority, "human");

    const rootQuestion = await h.svc.createOwnerDecision("custom-open", {
      requestId: "cq-1", resourceKey: "cq-1", kind: "question",
      question: "Should the Custom root include migration docs?", options: [],
    });
    assert.equal(rootQuestion.status, 201, rootQuestion.error ?? "custom root question created");
    assert.equal(rootQuestion.data!.authority, "human");

    // Repository outside campaign scope is refused for Custom root own-work approvals.
    const outsideRepo = await h.svc.createWorkflowDecisionWithVideo("custom-open", {
      requestId: "cm-out", resourceKey: "other/repo#1",
      resourceSnapshot: { ...mergeSnap, repository: "other/repo", pullRequest: 1 },
    });
    assert.equal(outsideRepo.status, 403);

    // 2. Custom root with strictProjectIsolation: true refuses implementation approvals while keeping publication & owner_decision
    createCustomRoot("custom-strict", true);
    const strictMerge = await h.svc.createWorkflowDecisionWithVideo("custom-strict", {
      requestId: "sm-1", resourceKey: "team/repo#12", resourceSnapshot: { ...mergeSnap, pullRequest: 12 },
    });
    assert.equal(strictMerge.status, 409);
    assert.match(strictMerge.error ?? "", /Strict Project Isolation/u);

    const strictDel = await h.svc.createWorkflowDecisionWithVideo("custom-strict", {
      requestId: "sd-1", resourceKey: "team/repo:feat/strict",
      resourceSnapshot: {
        category: "merged_branch_deletion", merged: true, repository: "team/repo", branch: "feat/strict",
        pullRequest: 12, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA,
        dependentPullRequests: { checkedAt: 10, open: [] },
      },
    });
    assert.equal(strictDel.status, 409);
    assert.match(strictDel.error ?? "", /Strict Project Isolation/u);

    const strictDigest = h.attachPng("art_strict", "custom-strict");
    const strictUi = await h.svc.createWorkflowDecisionWithVideo("custom-strict", {
      requestId: "su-1", resourceKey: "ui-strict",
      resourceSnapshot: {
        category: "ui_evidence_approval",
        evidence: [{ evidenceId: "shot-1", artifactId: "art_strict", mediaType: "image/png", sha256: strictDigest }],
      },
    });
    assert.equal(strictUi.status, 409);
    assert.match(strictUi.error ?? "", /Strict Project Isolation/u);

    // Publication and Owner Question still succeed on a strict Custom root.
    const strictPub = await h.svc.createWorkflowDecisionWithVideo("custom-strict", {
      requestId: "sp-1", resourceKey: "sp-1",
      resourceSnapshot: {
        category: "follow_up_issue_publication", repository: "team/repo",
        sanitizedTitle: "Follow-up", sanitizedBody: "Details", labels: [],
      },
    });
    assert.equal(strictPub.status, 201, strictPub.error ?? "strict Custom root publication allowed");

    const strictQ = await h.svc.createOwnerDecision("custom-strict", {
      requestId: "sq-1", resourceKey: "sq-1", kind: "question",
      question: "Proceed with issue #42?", options: [],
    });
    assert.equal(strictQ.status, 201, strictQ.error ?? "strict Custom root question allowed");
  } finally {
    h.db.close();
  }
});

test("review round 1 regressions: Location switch revokes merge/deletion, Custom root verifies Location and v412 and stays async, standalone closure reconciles and refuses issueAdmission (#4894)", async () => {
  // Finding 1: standalone merge & deletion approvals cannot dispatch after a live Location switch to another repository.
  const h1 = makeHarness({ driver: "acp" });
  try {
    const mergeSnap: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge", repository: "team/repo", pullRequest: 21, headSha: HEAD_SHA, reviewResult: "merge",
      requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      intendedClosures: ["team/repo#42"],
    };
    const delSnap: WorkflowDecisionResourceSnapshot = {
      category: "merged_branch_deletion", merged: true, repository: "team/repo", branch: "feat/old-repo",
      pullRequest: 21, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA,
      dependentPullRequests: { checkedAt: 10, open: [] },
    };
    const m = await h1.svc.createWorkflowDecisionWithVideo("solo", { requestId: "sw-m", resourceKey: "team/repo#21", resourceSnapshot: mergeSnap });
    const d = await h1.svc.createWorkflowDecisionWithVideo("solo", { requestId: "sw-d", resourceKey: "team/repo:feat/old-repo", resourceSnapshot: delSnap });
    assert.equal(m.status, 201);
    assert.equal(d.status, 201);
    assert.equal(h1.svc.approve("solo", m.data!.occurrenceId, "approve", h1.owner).ok, true);
    assert.equal(h1.svc.approve("solo", d.data!.occurrenceId, "approve", h1.owner).ok, true);

    // Apply live Location switch to a second registered Project Location in repository B (preserving sessionId "solo").
    h1.db.registerRunner({
      runnerId: "r", hostname: "test-host", os: "linux", version: "test",
      workspaces: [{ id: "w", name: "Repo A", path: "/repos/project" }, { id: "w2", name: "Repo B", path: "/repos/other" }],
      agents: [{ id: "agent-acp", name: "Antigravity", command: "agy", args: [], env: {}, driver: "acp", context: { kind: "native" }, available: true }],
      runtime: { dataDir: "/tmp/wollipog-test", worktreeRoot: "/tmp/wollipog-test/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 4 } },
    }, 2, PROTOCOL_VERSION);
    const locB = h1.db.addProjectLocation(h1.project.id, { runnerId: "r", workspaceId: "w2", addedByUserId: h1.principal.userId }, 2);
    h1.db.raw().prepare("UPDATE sessions SET workspace_id = ?, project_location_id = ? WHERE id = ?").run("w2", locB.id, "solo");
    h1.setRepo("team/other-repo");

    const actionsBefore = h1.forgeActions.length;
    const mExec = await h1.svc.executeWorkflowDecision("solo", m.data!.occurrenceId, { resourceDigest: m.data!.resourceDigest });
    assert.equal(mExec.ok, false);
    assert.equal(mExec.status, 409);
    assert.equal(h1.db.workflowDecisionByOccurrence(m.data!.occurrenceId)!.status, "revoked");

    const dExec = await h1.svc.executeWorkflowDecision("solo", d.data!.occurrenceId, { resourceDigest: d.data!.resourceDigest });
    assert.equal(dExec.ok, false);
    assert.equal(dExec.status, 409);
    assert.equal(h1.db.workflowDecisionByOccurrence(d.data!.occurrenceId)!.status, "revoked");
    assert.equal(h1.forgeActions.length, actionsBefore, "no forge action may dispatch after Location switch");
  } finally {
    h1.db.close();
  }

  // Finding 2 & Finding 5: Custom root implementation approvals require matching verified checkout Location and stay async (non-parking).
  const h2 = makeHarness({ driver: "acp" });
  try {
    h2.db.registerRunner({
      runnerId: "r", hostname: "test-host", os: "linux", version: "test",
      workspaces: [{ id: "w", name: "Repo A", path: "/repos/project" }, { id: "w2", name: "Repo B", path: "/repos/second" }],
      agents: [{ id: "agent-acp", name: "Antigravity", command: "agy", args: [], env: {}, driver: "acp", context: { kind: "native" }, available: true }],
      runtime: { dataDir: "/tmp/wollipog-test", worktreeRoot: "/tmp/wollipog-test/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 4 } },
    }, 2, PROTOCOL_VERSION);
    const locSecond = h2.db.addProjectLocation(h2.project.id, { runnerId: "r", workspaceId: "w2", addedByUserId: h2.principal.userId }, 2);
    const policyMulti = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policyMulti.execution = { ...policyMulti.execution, strictProjectIsolation: false };
    policyMulti.issueNumbers = [42];
    policyMulti.issueScope = { repository: "team/repo", issueNumbers: [42], revision: 1, authorizedByUserId: h2.principal.userId, authorizedAt: 1 };
    policyMulti.repositories = [
      { repository: "team/repo", locationIds: [h2.location!.id] },
      { repository: "team/second-repo", locationIds: [locSecond.id] },
    ];
    h2.db.createSession({
      id: "custom-multi", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Custom Multi",
      useWorktree: false, driver: "acp", role: "orchestrator",
      projectId: h2.project.id, projectLocationId: h2.location!.id,
      orchestratorPolicy: policyMulti, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h2.db.updateSessionStatus("custom-multi", "running", 2);

    // Campaign lists team/second-repo, but Custom root's checkout Location is team/repo -> refused!
    const crossRepoDel = await h2.svc.createWorkflowDecisionWithVideo("custom-multi", {
      requestId: "cm-cross-del", resourceKey: "team/second-repo:feat/x",
      resourceSnapshot: {
        category: "merged_branch_deletion", merged: true, repository: "team/second-repo", branch: "feat/x",
        pullRequest: 5, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA, dependentPullRequests: { checkedAt: 10, open: [] },
      },
    });
    assert.equal(crossRepoDel.status, 403, `Custom root cannot delete branch in another campaign repository: ${crossRepoDel.error}`);

    // Custom root with no scope and no registered Project Location -> refused!
    const policyUnscoped = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policyUnscoped.execution = { ...policyUnscoped.execution, strictProjectIsolation: false };
    h2.db.createSession({
      id: "custom-unlocated", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Custom Unlocated",
      useWorktree: false, driver: "acp", role: "orchestrator",
      orchestratorPolicy: policyUnscoped, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h2.db.updateSessionStatus("custom-unlocated", "running", 2);
    const unlocatedDel = await h2.svc.createWorkflowDecisionWithVideo("custom-unlocated", {
      requestId: "cu-del", resourceKey: "team/second-repo:feat/y",
      resourceSnapshot: {
        category: "merged_branch_deletion", merged: true, repository: "team/second-repo", branch: "feat/y",
        pullRequest: 6, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA, dependentPullRequests: { checkedAt: 10, open: [] },
      },
    });
    assert.equal(unlocatedDel.status, 409, "Custom root without a registered Location is refused");

    // Finding 5: Non-isolated Custom root implementation approvals stay async and never park the Orchestrator (including after reconnect).
    const cMerge = await h2.svc.createWorkflowDecisionWithVideo("custom-multi", {
      requestId: "cm-async-m", resourceKey: "team/repo#31",
      resourceSnapshot: {
        category: "pr_merge", repository: "team/repo", pullRequest: 31, headSha: HEAD_SHA, reviewResult: "merge",
        requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
        intendedClosures: ["team/repo#42"],
      },
    });
    const cDel = await h2.svc.createWorkflowDecisionWithVideo("custom-multi", {
      requestId: "cm-async-d", resourceKey: "team/repo:feat/async",
      resourceSnapshot: {
        category: "merged_branch_deletion", merged: true, repository: "team/repo", branch: "feat/async",
        pullRequest: 31, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA, dependentPullRequests: { checkedAt: 10, open: [] },
      },
    });
    const cDigest = h2.attachPng("art_cm_async", "custom-multi");
    const cUi = await h2.svc.createWorkflowDecisionWithVideo("custom-multi", {
      requestId: "cm-async-u", resourceKey: "cm-async-ui",
      resourceSnapshot: {
        category: "ui_evidence_approval",
        evidence: [{ evidenceId: "shot-1", artifactId: "art_cm_async", mediaType: "image/png", sha256: cDigest }],
      },
    });
    assert.equal(cMerge.status, 201);
    assert.equal(cDel.status, 201);
    assert.equal(cUi.status, 201);
    const rootBefore = h2.db.getSession("custom-multi")!;
    assert.equal(rootBefore.status, "running", "Custom root stays running while its implementation approvals wait");
    const cardsBefore = pendingRequests(rootBefore.pendingApproval);
    assert.equal(cardsBefore.length, 3);
    assert.ok(cardsBefore.every((c) => c.async === true), "every Custom root implementation card is async");

    h2.svc.failRunnerSessions("r");
    h2.svc.reconcileRunnerSessions("r", ["custom-multi"]);
    const rootAfter = h2.db.getSession("custom-multi")!;
    assert.notEqual(rootAfter.status, "input_required", "reconnect keeps Custom root unparked");
    const cardsAfter = pendingRequests(rootAfter.pendingApproval);
    assert.equal(cardsAfter.length, 3);
    assert.ok(cardsAfter.every((c) => c.async === true), "restored Custom root implementation cards stay async");
  } finally {
    h2.db.close();
  }

  // Finding 3 (control plane): v411 scoped Custom root is refused on pr_merge, merged_branch_deletion, and ui_evidence_approval.
  const h3 = makeHarness({ runnerProtocol: 411 });
  try {
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.execution = { ...policy.execution, strictProjectIsolation: false };
    policy.issueNumbers = [42];
    policy.issueScope = { repository: "team/repo", issueNumbers: [42], revision: 1, authorizedByUserId: h3.principal.userId, authorizedAt: 1 };
    h3.db.createSession({
      id: "custom-old", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Custom Old",
      useWorktree: false, driver: "acp", role: "orchestrator",
      projectId: h3.project.id, projectLocationId: h3.location!.id,
      orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h3.db.updateSessionStatus("custom-old", "running", 2);
    const oldM = await h3.svc.createWorkflowDecisionWithVideo("custom-old", {
      requestId: "co-m", resourceKey: "team/repo#41",
      resourceSnapshot: {
        category: "pr_merge", repository: "team/repo", pullRequest: 41, headSha: HEAD_SHA, reviewResult: "merge",
        requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      },
    });
    assert.equal(oldM.status, 409);
    assert.match(oldM.error ?? "", /runner|upgrade|compatible/iu);
    const oldD = await h3.svc.createWorkflowDecisionWithVideo("custom-old", {
      requestId: "co-d", resourceKey: "team/repo:b",
      resourceSnapshot: {
        category: "merged_branch_deletion", merged: true, repository: "team/repo", branch: "b",
        pullRequest: 41, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA, dependentPullRequests: { checkedAt: 10, open: [] },
      },
    });
    assert.equal(oldD.status, 409);
    assert.match(oldD.error ?? "", /runner|upgrade|compatible/iu);
    const oldDigest = h3.attachPng("art_co", "custom-old");
    const oldU = await h3.svc.createWorkflowDecisionWithVideo("custom-old", {
      requestId: "co-u", resourceKey: "co-u",
      resourceSnapshot: {
        category: "ui_evidence_approval",
        evidence: [{ evidenceId: "shot-1", artifactId: "art_co", mediaType: "image/png", sha256: oldDigest }],
      },
    });
    assert.equal(oldU.status, 409);
    assert.match(oldU.error ?? "", /runner|upgrade|compatible/iu);
  } finally {
    h3.db.close();
  }

  // Finding 4 & Finding 6: standalone closure refuses extra issueAdmission (400, 0 runner calls), and uncertain closure enters scheduled retryDuePrompts reconciliation.
  const h4 = makeHarness();
  try {
    const reqsBefore = h4.runnerRequests.length;
    const withAdmission = await h4.svc.requestGithubIssueClosure("solo", {
      requestId: "cl-adm",
      issue: 42,
      repository: "team/repo",
      reason: "completed",
      explanation: "Done.",
      evidence: ["PR #7."],
      issueAdmission: { boundaryRevision: 1, evidenceDigest: "a".repeat(64) },
    } as unknown as Parameters<typeof h4.svc.requestGithubIssueClosure>[1]);
    assert.equal(withAdmission.status, 400, "extra issueAdmission is refused with 400");
    assert.equal(h4.runnerRequests.length, reqsBefore, "refused before any Location or issue inspection");

    // Create and approve a valid standalone closure, then fail the execute reply to leave it uncertain.
    const cl = await h4.svc.requestGithubIssueClosure("solo", {
      requestId: "cl-unc", issue: 42, repository: "team/repo",
      reason: "completed", explanation: "Delivered.", evidence: ["PR #7."],
    });
    assert.equal(cl.ok, true);
    const occId = cl.data!.decision!.occurrenceId;
    assert.equal(h4.svc.approve("solo", occId, "approve", h4.owner).ok, true);

    const origRequest = h4.hub.requestFromRunner;
    let executeCalls = 0;
    let reconcileCalls = 0;
    h4.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
      if (message.type === "github_issue_closure" && message.operation === "execute") {
        executeCalls++;
        throw new Error("runner disconnected mid-close");
      }
      if (message.type === "github_issue_closure" && message.operation === "reconcile") {
        reconcileCalls++;
        assert.equal(message.standalone, true, "reconcile carries standalone: true");
        return {
          type: "github_issue_closure_result", requestId: message.requestId, sessionId: message.sessionId,
          ok: true, reconciled: true,
        };
      }
      return origRequest(runnerId, requestId, message, timeoutMs);
    }) as Hub["requestFromRunner"];

    const unc = await h4.svc.executeGithubIssueClosure("solo", occId, cl.data!.decision!.resourceDigest);
    assert.equal(unc.ok, true);
    assert.equal(unc.data!.issueClosureResult?.outcome, "uncertain");
    assert.equal(executeCalls, 1);

    // Scheduled retryDuePrompts picks up the standalone uncertain closure and settles it read-only without re-executing.
    h4.svc.retryDuePrompts(Date.now(), "r");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(reconcileCalls, 1, "retryDuePrompts reconciled standalone uncertain closure");
    assert.equal(executeCalls, 1, "no second execute was ever dispatched");
    const settled = h4.db.workflowDecisionByOccurrence(occId)!;
    assert.equal(settled.issueClosureResult?.outcome, "closed");
    assert.equal(settled.issueClosureResult?.reconciliation?.verified, true);
  } finally {
    h4.db.close();
  }
});

test("review round 2 regressions: runner-bound Location dispatch, unscoped Custom root publication verification, and non-exhausting transient Location inspection (#4894)", async () => {
  // Finding 1 (control plane): executeWorkflowDecision binds Location on forge_decision_action and revokes on runner repository_mismatch.
  const h1 = makeHarness({ driver: "acp" });
  try {
    const delSnap: WorkflowDecisionResourceSnapshot = {
      category: "merged_branch_deletion", merged: true, repository: "team/repo", branch: "feat/moved-on-runner",
      pullRequest: 55, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA,
      dependentPullRequests: { checkedAt: 10, open: [] },
    };
    const created = await h1.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "r2-mism", resourceKey: "team/repo:feat/moved-on-runner", resourceSnapshot: delSnap,
    });
    assert.equal(created.status, 201);
    assert.equal(h1.svc.approve("solo", created.data!.occurrenceId, "approve", h1.owner).ok, true);

    // Control plane still thinks session is in w (/repos/project, team/repo), while runner already moved to another Location.
    const origRequest = h1.hub.requestFromRunner;
    let dispatchedLocation: unknown = null;
    h1.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
      if (message.type === "forge_decision_action") {
        dispatchedLocation = message.location;
        return {
          type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
          outcome: "refused", refusal: { reason: "repository_mismatch", summary: "Session moved to another workspace." },
        };
      }
      return origRequest(runnerId, requestId, message, timeoutMs);
    }) as Hub["requestFromRunner"];

    const res = await h1.svc.executeWorkflowDecision("solo", created.data!.occurrenceId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(res.ok, true);
    assert.deepEqual(dispatchedLocation, { workspaceId: "w", workspacePath: "/repos/project", repository: "team/repo" });
    assert.equal(res.data!.forgeAction?.outcome, "refused");
    assert.equal(res.data!.forgeAction?.refusal?.reason, "repository_mismatch");
    assert.equal(h1.db.workflowDecisionByOccurrence(created.data!.occurrenceId)!.status, "revoked");
  } finally {
    h1.db.close();
  }

  // Finding 2: unscoped Custom root with a registered checkout Location refuses publication for another repository at create and consume.
  const h2 = makeHarness({ driver: "acp" });
  try {
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.execution = { ...policy.execution, strictProjectIsolation: false };
    h2.db.createSession({
      id: "custom-unscoped", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Custom Unscoped",
      useWorktree: false, driver: "acp", role: "orchestrator",
      projectId: h2.project.id, projectLocationId: h2.location!.id,
      orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h2.db.updateSessionStatus("custom-unscoped", "running", 2);

    const pubOther = await h2.svc.createWorkflowDecisionWithVideo("custom-unscoped", {
      requestId: "cu-pub-b", resourceKey: "cu-pub-b",
      resourceSnapshot: {
        category: "follow_up_issue_publication", repository: "team/other-repo",
        sanitizedTitle: "Wrong repo issue", sanitizedBody: "Details", labels: [],
      },
    });
    assert.equal(pubOther.status, 403, `unscoped Custom root cannot publish to another repository: ${pubOther.error}`);

    const pubSameSnap: WorkflowDecisionResourceSnapshot = {
      category: "follow_up_issue_publication", repository: "team/repo",
      sanitizedTitle: "Verified checkout issue", sanitizedBody: "Details", labels: ["bug"],
    };
    const pubSame = await h2.svc.createWorkflowDecisionWithVideo("custom-unscoped", {
      requestId: "cu-pub-a", resourceKey: "cu-pub-a", resourceSnapshot: pubSameSnap,
    });
    assert.equal(pubSame.status, 201, pubSame.error ?? "unscoped Custom root can publish to its verified checkout");
    assert.equal(pubSame.data!.authority, "human");
    assert.equal(h2.svc.approve("custom-unscoped", pubSame.data!.occurrenceId, "approve", h2.owner).ok, true);
    const consumedSame = await h2.svc.consumeWorkflowDecision("custom-unscoped", pubSame.data!.occurrenceId, { resourceSnapshot: pubSameSnap });
    assert.equal(consumedSame.ok, true, consumedSame.error ?? "verified checkout publication consumes");

    // If the checkout switches to another repository after approval, consume refuses and revokes.
    const pubMoved = await h2.svc.createWorkflowDecisionWithVideo("custom-unscoped", {
      requestId: "cu-pub-moved", resourceKey: "cu-pub-moved", resourceSnapshot: pubSameSnap,
    });
    assert.equal(pubMoved.status, 201);
    assert.equal(h2.svc.approve("custom-unscoped", pubMoved.data!.occurrenceId, "approve", h2.owner).ok, true);
    h2.setRepo("team/other-repo");
    const consumedMoved = await h2.svc.consumeWorkflowDecision("custom-unscoped", pubMoved.data!.occurrenceId, { resourceSnapshot: pubSameSnap });
    assert.equal(consumedMoved.ok, false);
    assert.equal(consumedMoved.status, 409);
    assert.equal(h2.db.workflowDecisionByOccurrence(pubMoved.data!.occurrenceId)!.status, "revoked");

    // Round 3 Finding 2: if the owner removes the verified Project Location after approval and before
    // consumption, manual consumption refuses with 409 and revokes the occurrence instead of dropping the guard.
    h2.setRepo("team/repo");
    const pubRemoved = await h2.svc.createWorkflowDecisionWithVideo("custom-unscoped", {
      requestId: "cu-pub-removed-loc", resourceKey: "cu-pub-removed-loc", resourceSnapshot: pubSameSnap,
    });
    assert.equal(pubRemoved.status, 201);
    assert.equal(pubRemoved.data!.authorityEvaluation?.verifiedLocationId, h2.location!.id);
    assert.equal(h2.svc.approve("custom-unscoped", pubRemoved.data!.occurrenceId, "approve", h2.owner).ok, true);
    assert.ok(h2.db.removeProjectLocation(h2.location!.id), "Project Location removed");
    const consumedAfterRemoval = await h2.svc.consumeWorkflowDecision("custom-unscoped", pubRemoved.data!.occurrenceId, { resourceSnapshot: pubSameSnap });
    assert.equal(consumedAfterRemoval.ok, false);
    assert.equal(consumedAfterRemoval.status, 409);
    assert.equal(h2.db.workflowDecisionByOccurrence(pubRemoved.data!.occurrenceId)!.status, "revoked");
  } finally {
    h2.db.close();
  }

  // Finding 3: 5 transient Location inspection failures do not spend durable attempts; once inspection recovers, the same approval executes once.
  const h3 = makeHarness({ driver: "acp" });
  try {
    const delSnap: WorkflowDecisionResourceSnapshot = {
      category: "merged_branch_deletion", merged: true, repository: "team/repo", branch: "feat/transient-retry",
      pullRequest: 56, headSha: HEAD_SHA, mergeCommitSha: HEAD_SHA,
      dependentPullRequests: { checkedAt: 10, open: [] },
    };
    const created = await h3.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "r2-trans", resourceKey: "team/repo:feat/transient-retry", resourceSnapshot: delSnap,
    });
    assert.equal(created.status, 201);
    const occId = created.data!.occurrenceId;
    assert.equal(h3.svc.approve("solo", occId, "approve", h3.owner).ok, true);

    const origRequest = h3.hub.requestFromRunner;
    let failInspect = true;
    h3.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
      if (message.type === "campaign_launch_inspect" && failInspect) {
        return { type: "campaign_launch_inspection_result", requestId, ok: false, failure: "read_failed" };
      }
      return origRequest(runnerId, requestId, message, timeoutMs);
    }) as Hub["requestFromRunner"];

    for (let i = 0; i < 5; i++) {
      const failed = await h3.svc.executeWorkflowDecision("solo", occId, { resourceDigest: created.data!.resourceDigest });
      assert.equal(failed.ok, false, `transient inspection failure ${i + 1} returns error`);
      assert.equal(failed.status, 409);
      const mid = h3.db.workflowDecisionByOccurrence(occId)!;
      assert.equal(mid.status, "approved", "approval stays active across transient inspection failures");
      assert.equal(mid.forgeAction, undefined, "no durable attempt is spent before Location inspection succeeds");
    }
    assert.equal(h3.forgeActions.length, 0, "nothing dispatched while inspection failed");

    failInspect = false;
    const executed = await h3.svc.executeWorkflowDecision("solo", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(executed.ok, true, executed.error ?? "deletion succeeds once inspection recovers");
    assert.equal(executed.data!.status, "consumed");
    assert.equal(executed.data!.forgeAction?.outcome, "deleted");
    assert.equal(executed.data!.forgeAction?.attempts, 1);
    assert.equal(h3.forgeActions.length, 1);
  } finally {
    h3.db.close();
  }
});

test("review round 4 regressions: reassigned Location ID preserves read-only merge reconciliation and uncertain publication observation (#4894)", async () => {
  // Finding 1: uncertain standalone pr_merge_enqueue still reconciles read-only after reassigning
  // the session to another Project Location ID for the same runner and checkout.
  const h1 = makeHarness({ driver: "acp" });
  try {
    const mergeSnap: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge", repository: "team/repo", pullRequest: 71, headSha: HEAD_SHA, reviewResult: "merge",
      requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      intendedClosures: ["team/repo#42"],
    };
    const created = await h1.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "r4-merge", resourceKey: "team/repo#71", resourceSnapshot: mergeSnap,
    });
    assert.equal(created.status, 201);
    const occId = created.data!.occurrenceId;
    assert.equal(h1.svc.approve("solo", occId, "approve", h1.owner).ok, true);

    const origRequest = h1.hub.requestFromRunner;
    const dispatchedKinds: string[] = [];
    h1.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
      if (message.type === "forge_decision_action") {
        dispatchedKinds.push(message.action.kind);
        if (message.action.kind === "pr_merge_enqueue") {
          return {
            type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
            outcome: "uncertain",
          };
        }
        if (message.action.kind === "pr_merge_observe") {
          return {
            type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
            outcome: "already_merged",
          };
        }
      }
      return origRequest(runnerId, requestId, message, timeoutMs);
    }) as Hub["requestFromRunner"];

    const unc = await h1.svc.executeWorkflowDecision("solo", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(unc.ok, true);
    assert.equal(unc.data!.forgeAction?.outcome, "uncertain");
    assert.deepEqual(dispatchedKinds, ["pr_merge_enqueue"]);

    // File the session into a second Project with a new Location ID for the same runner and workspace.
    const project2 = h1.db.createProject({ name: "Rehomed Project", now: 3 });
    const loc2 = h1.db.addProjectLocation(project2.id, { runnerId: "r", workspaceId: "w", addedByUserId: h1.principal.userId }, 3);
    h1.db.raw().prepare("UPDATE sessions SET project_id = ?, project_location_id = ? WHERE id = ?").run(project2.id, loc2.id, "solo");

    // Round 5 Finding 1: repeating executeWorkflowDecision after Location replacement dispatches
    // nothing and leaves the occurrence approved so reconcileWorkflowDecision can still settle it.
    const duplicate = await h1.svc.executeWorkflowDecision("solo", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.status, 409);
    assert.equal(h1.db.workflowDecisionByOccurrence(occId)!.status, "approved", "duplicate execute never revokes uncertain merge");
    assert.deepEqual(dispatchedKinds, ["pr_merge_enqueue"], "duplicate execute dispatches nothing");

    const reconciled = await h1.svc.reconcileWorkflowDecision("solo", occId, { resourceSnapshot: mergeSnap });
    assert.equal(reconciled.ok, true, reconciled.error ?? "read-only reconciliation succeeds after Project Location ID change");
    assert.equal(reconciled.data!.status, "consumed");
    assert.deepEqual(dispatchedKinds, ["pr_merge_enqueue", "pr_merge_observe"], "no second enqueue was ever dispatched");
  } finally {
    h1.db.close();
  }

  // Finding 2: unscoped Custom root publication with uncertain readback preserves the approval when
  // no route exists and recovers via issue_publication_observe (never re-creating) under a new Location ID.
  const h2 = makeHarness({ driver: "acp" });
  try {
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.execution = { ...policy.execution, strictProjectIsolation: false };
    h2.db.createSession({
      id: "custom-pub-rec", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Custom Pub Rec",
      useWorktree: false, driver: "acp", role: "orchestrator",
      projectId: h2.project.id, projectLocationId: h2.location!.id,
      orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h2.db.updateSessionStatus("custom-pub-rec", "running", 2);

    const pubSnap: WorkflowDecisionResourceSnapshot = {
      category: "follow_up_issue_publication", repository: "team/repo",
      sanitizedTitle: "Recovered publication", sanitizedBody: "Exact body.", labels: ["bug"],
    };
    const created = await h2.svc.createWorkflowDecisionWithVideo("custom-pub-rec", {
      requestId: "r4-pub", resourceKey: "r4-pub", resourceSnapshot: pubSnap,
    });
    assert.equal(created.status, 201);
    const occId = created.data!.occurrenceId;
    assert.equal(h2.svc.approve("custom-pub-rec", occId, "approve", h2.owner).ok, true);

    const origRequest = h2.hub.requestFromRunner;
    const pubKinds: string[] = [];
    let failReadback = true;
    h2.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
      if (message.type === "forge_decision_action") {
        pubKinds.push(message.action.kind);
        if (message.action.kind === "issue_publication") {
          return {
            type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
            outcome: "published", issue: 91,
          };
        }
        if (message.action.kind === "issue_publication_observe") {
          assert.equal(message.action.issue, 91, "observe pins the saved creation receipt");
          return {
            type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
            outcome: "already_published", issue: 91,
          };
        }
      }
      if (message.type === "campaign_launch_inspect" && message.publication) {
        if (failReadback) {
          return { type: "campaign_launch_inspection_result", requestId, ok: false, failure: "read_failed" };
        }
        return {
          type: "campaign_launch_inspection_result", requestId, ok: true, workspaceId: message.workspaceId,
          repository: "team/repo", issueNumbers: message.issueNumbers, digest: "a".repeat(64),
          candidates: [{ issue: { repository: "team/repo", number: 91 }, title: pubSnap.sanitizedTitle, source: "sub_issue" }],
        };
      }
      return origRequest(runnerId, requestId, message, timeoutMs);
    }) as Hub["requestFromRunner"];

    // Initial execute creates issue #91, then readback fails -> stays approved + uncertain with publicationCreatedIssue: 91.
    const first = await h2.svc.executeWorkflowDecision("custom-pub-rec", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(first.ok, true);
    assert.equal(first.data!.status, "approved");
    assert.equal(first.data!.forgeAction?.outcome, "uncertain");
    assert.equal(first.data!.forgeAction?.publicationCreatedIssue, 91);
    assert.deepEqual(pubKinds, ["issue_publication"]);

    // Remove the Location so no usable route exists: retry refuses WITHOUT revoking the uncertain occurrence.
    assert.ok(h2.db.removeProjectLocation(h2.location!.id));
    const withoutRoute = await h2.svc.executeWorkflowDecision("custom-pub-rec", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(withoutRoute.ok, false);
    const preserved = h2.db.workflowDecisionByOccurrence(occId)!;
    assert.equal(preserved.status, "approved", "missing route preserves uncertain publication instead of revoking");
    assert.equal(preserved.forgeAction?.outcome, "uncertain");
    assert.equal(preserved.forgeAction?.publicationCreatedIssue, 91);
    assert.deepEqual(pubKinds, ["issue_publication"]);

    // Re-register the same checkout under a replacement Location ID and restore readback: retry dispatches ONLY observe and settles.
    const locReplacement = h2.db.addProjectLocation(h2.project.id, { runnerId: "r", workspaceId: "w", addedByUserId: h2.principal.userId }, 4);
    h2.db.raw().prepare("UPDATE sessions SET project_location_id = ? WHERE id = ?").run(locReplacement.id, "custom-pub-rec");
    failReadback = false;
    const recovered = await h2.svc.executeWorkflowDecision("custom-pub-rec", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(recovered.ok, true, recovered.error ?? "publication recovery observes and settles under replacement Location ID");
    assert.equal(recovered.data!.status, "consumed");
    assert.equal(recovered.data!.forgeAction?.outcome, "already_published");
    assert.equal(recovered.data!.forgeAction?.publishedIssue, 91);
    assert.equal(recovered.data!.forgeAction?.publicationVerified, true);
    assert.deepEqual(pubKinds, ["issue_publication", "issue_publication_observe"], "retry never dispatches a second issue_publication");
  } finally {
    h2.db.close();
  }
});

test("an unarmed merge settled from the forge claims that merge for every session (#1450)", async () => {
  for (const settledBy of ["execute", "reconcile"] as const) {
    const h = makeHarness({ driver: "acp" });
    try {
      h.db.createSession({ id: "second", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Second Task",
        useWorktree: false, driver: "acp", role: "normal", projectId: h.project.id, projectLocationId: h.location!.id,
        now: 1, config: {} });
      h.db.updateSessionStatus("second", "running", 2);
      const snapshot = (repository: string): WorkflowDecisionResourceSnapshot => ({
        category: "pr_merge", repository, pullRequest: 71, headSha: HEAD_SHA, reviewResult: "merge",
        requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
        intendedClosures: ["team/repo#42"],
      });
      const origRequest = h.hub.requestFromRunner;
      h.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
        if (message.type !== "forge_decision_action") return origRequest(runnerId, requestId, message, timeoutMs);
        return { type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
          outcome: message.action.kind === "pr_merge_enqueue" && settledBy === "reconcile" ? "uncertain" : "already_merged" };
      }) as Hub["requestFromRunner"];
      const settle = async (sessionId: string, repository: string) => {
        const resourceSnapshot = snapshot(repository);
        const created = await h.svc.createWorkflowDecisionWithVideo(sessionId, {
          requestId: `merge-${sessionId}`, resourceKey: `${repository}#71`, resourceSnapshot });
        assert.equal(created.status, 201, created.error);
        const { occurrenceId, resourceDigest } = created.data!;
        assert.ok(h.svc.approve(sessionId, occurrenceId, "approve", h.owner).ok);
        const executed = await h.svc.executeWorkflowDecision(sessionId, occurrenceId, { resourceDigest });
        assert.ok(executed.ok, executed.error);
        if (settledBy === "reconcile") {
          assert.equal(executed.data!.forgeAction?.outcome, "uncertain");
          await h.svc.reconcileWorkflowDecision(sessionId, occurrenceId, { resourceSnapshot });
        }
        return occurrenceId;
      };
      const first = await settle("solo", "team/repo");
      assert.equal(h.db.workflowDecisionByOccurrence(first)?.status, "consumed");
      h.db.deleteSession("solo");
      const second = await settle("second", "Team/Repo");
      assert.equal(h.db.workflowDecisionByOccurrence(second)?.status, "approved", `${settledBy}: one merged head settles one decision`);
      assert.ok(!h.svc.governanceAudit("second").some((entry) => entry.requestId === second && entry.outcome === "consumed"));
      const withdrawn = h.svc.withdrawWorkflowDecision("second", second, { reason: "already merged" });
      assert.ok(withdrawn.ok, withdrawn.error ?? "the leftover approval can still be retired");
    } finally { h.db.close(); }
  }
});

test("review round 6 regressions: overlapping prerequisite merge execute never revokes uncertain merge, and expired in_progress retry enters closure monitoring (#4894)", async () => {
  // Finding 1: two overlapping Custom root merge executes race across campaignMergeHold; the faster
  // records an uncertain enqueue, the Location ID is replaced, then the slower resumes — assert
  // zero second enqueue, approval remains approved, and read-only reconciliation consumes it.
  const h1 = makeHarness({ driver: "acp" });
  try {
    h1.db.registerRunner({
      runnerId: "r", hostname: "test-host", os: "linux", version: "test",
      workspaces: [{ id: "w", name: "Repo A", path: "/repos/project" }, { id: "w2", name: "Dep Repo", path: "/repos/dep" }],
      agents: [{ id: "agent-acp", name: "Antigravity", command: "agy", args: [], env: {}, driver: "acp", context: { kind: "native" }, available: true }],
      runtime: { dataDir: "/tmp/wollipog-test", worktreeRoot: "/tmp/wollipog-test/worktrees", maxConcurrentSessions: 4, campaignLaunchInspection: { version: 4 } },
    }, 2, PROTOCOL_VERSION);
    const depLoc = h1.db.addProjectLocation(h1.project.id, { runnerId: "r", workspaceId: "w2", addedByUserId: h1.principal.userId }, 2);
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.execution = { ...policy.execution, strictProjectIsolation: false };
    policy.issueNumbers = [42];
    policy.issueScope = { repository: "team/repo", issueNumbers: [42], revision: 1, authorizedByUserId: h1.principal.userId, authorizedAt: 1 };
    policy.repositories = [
      { repository: "team/repo", locationIds: [h1.location!.id] },
      { repository: "team/dep", locationIds: [depLoc.id] },
    ];
    h1.db.createSession({
      id: "custom-overlap", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Custom Overlap",
      useWorktree: false, driver: "acp", role: "orchestrator",
      projectId: h1.project.id, projectLocationId: h1.location!.id,
      orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h1.db.updateSessionStatus("custom-overlap", "running", 2);

    const plan = h1.svc.recordCampaignPlan("custom-overlap", {
      planComplete: true,
      items: [
        { key: "dep", title: "Prerequisite", issue: { repository: "team/dep", number: 2 } },
        { key: "main", title: "Dependent", issue: { repository: "team/repo", number: 42 }, dependsOnKeys: ["dep"] },
      ],
    });
    assert.ok(plan.ok, plan.error ?? "plan recorded");
    const depId = plan.data!.items.find((i) => i.key === "dep")!.workItemId;
    const mainId = plan.data!.items.find((i) => i.key === "main")!.workItemId;
    assert.ok(h1.svc.updateCampaignWorkItem("custom-overlap", {
      workItemId: depId, stage: { stage: "merge_queued", pullRequests: [{ repository: "team/dep", number: 7 }] },
    }).ok);
    assert.ok(h1.svc.updateCampaignWorkItem("custom-overlap", {
      workItemId: mainId, stage: { stage: "in_review", pullRequests: [{ repository: "team/repo", number: 81 }] },
    }).ok);

    const depRef = { repository: "team/dep", number: 7 };
    const mergedObs = {
      state: "merged" as const, draft: false, headSha: "e".repeat(40), baseRef: "main",
      reviewDecision: "approved" as const,
      checks: { state: "passing" as const, passing: 1, failing: 0, pending: 0 },
      requiredChecks: { state: "passing" as const, passing: 1, failing: 0, pending: 0 },
      mergeQueue: null, mergeCommitSha: "f".repeat(40),
    };
    h1.db.campaignForgeObservations.record("custom-overlap", "r", [{ ref: depRef, observation: mergedObs }], Date.now());

    let readCount = 0;
    let firstReadReached!: () => void;
    const firstReadEntered = new Promise<void>((resolve) => { firstReadReached = resolve; });
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    h1.svc.campaignForgeReadNow = async (_campaignId, refs) => {
      const idx = ++readCount;
      if (idx === 1) {
        firstReadReached();
        await firstReadGate;
      }
      const results = refs.map((ref) => ({ ref, observation: mergedObs }));
      h1.db.campaignForgeObservations.record("custom-overlap", "r", results, Date.now());
      return results;
    };

    const mergeSnap: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge", repository: "team/repo", pullRequest: 81, headSha: HEAD_SHA, reviewResult: "merge",
      requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      intendedClosures: ["team/repo#42"],
    };
    const created = await h1.svc.createWorkflowDecisionWithVideo("custom-overlap", {
      requestId: "r6-overlap", resourceKey: "team/repo#81", resourceSnapshot: mergeSnap,
    });
    assert.equal(created.status, 201, created.error ?? "Custom root merge created");
    const occId = created.data!.occurrenceId;
    assert.equal(h1.svc.approve("custom-overlap", occId, "approve", h1.owner).ok, true);

    const origRequest = h1.hub.requestFromRunner;
    const dispatchedKinds: string[] = [];
    h1.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
      if (message.type === "forge_decision_action") {
        dispatchedKinds.push(message.action.kind);
        if (message.action.kind === "pr_merge_enqueue") {
          return {
            type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
            outcome: "uncertain",
          };
        }
        if (message.action.kind === "pr_merge_observe") {
          return {
            type: "forge_decision_action_result", requestId, sessionId: message.sessionId, occurrenceId: message.occurrenceId,
            outcome: "already_merged",
          };
        }
      }
      return origRequest(runnerId, requestId, message, timeoutMs);
    }) as Hub["requestFromRunner"];

    // Start slow execute (paused in prerequisite read), run fast execute to uncertain enqueue,
    // replace Location ID, then release slow execute.
    const slowExec = h1.svc.executeWorkflowDecision("custom-overlap", occId, { resourceDigest: created.data!.resourceDigest });
    await firstReadEntered;
    const fastExec = await h1.svc.executeWorkflowDecision("custom-overlap", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(fastExec.ok, true);
    assert.equal(fastExec.data!.forgeAction?.outcome, "uncertain");
    assert.deepEqual(dispatchedKinds, ["pr_merge_enqueue"]);

    const project2 = h1.db.createProject({ name: "Rehomed Custom Project", now: 3 });
    const locReplacement = h1.db.addProjectLocation(project2.id, { runnerId: "r", workspaceId: "w", addedByUserId: h1.principal.userId }, 3);
    h1.db.raw().prepare("UPDATE sessions SET project_id = ?, project_location_id = ? WHERE id = ?").run(project2.id, locReplacement.id, "custom-overlap");

    releaseFirstRead();
    const slowRes = await slowExec;
    assert.equal(slowRes.ok, false);
    assert.equal(slowRes.status, 409);
    assert.equal(h1.db.workflowDecisionByOccurrence(occId)!.status, "approved", "overlapping execute never revokes uncertain merge");
    assert.deepEqual(dispatchedKinds, ["pr_merge_enqueue"], "only one enqueue was dispatched");

    const reconciled = await h1.svc.reconcileWorkflowDecision("custom-overlap", occId, { resourceSnapshot: mergeSnap });
    assert.equal(reconciled.ok, true, reconciled.error ?? "read-only reconciliation succeeds after overlapping execute");
    assert.equal(reconciled.data!.status, "consumed");
    assert.deepEqual(dispatchedKinds, ["pr_merge_enqueue", "pr_merge_observe"]);
  } finally {
    h1.db.close();
  }

  // Finding 2: retrying an approved merge with an expired `in_progress` enqueue converts it to
  // `uncertain` without dispatching a second enqueue and brings it into mergeClosureWatchTargets().
  const h2 = makeHarness({ driver: "acp" });
  try {
    const mergeSnap: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge", repository: "team/repo", pullRequest: 82, headSha: HEAD_SHA, reviewResult: "merge",
      requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      intendedClosures: ["team/repo#42"],
    };
    const created = await h2.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "r6-stale-in-progress", resourceKey: "team/repo#82", resourceSnapshot: mergeSnap,
    });
    assert.equal(created.status, 201);
    const occId = created.data!.occurrenceId;
    assert.equal(h2.svc.approve("solo", occId, "approve", h2.owner).ok, true);

    // Seed an expired `in_progress` enqueue (older than 2 * FORGE_DECISION_ACTION_RUNNER_TIMEOUT_MS).
    const staleTimestamp = Date.now() - 10 * 60_000;
    assert.ok(h2.db.beginWorkflowDecisionForgeAction(occId, "pr_merge_enqueue", staleTimestamp, 60_000));
    assert.equal(h2.db.workflowDecisionByOccurrence(occId)!.forgeAction?.outcome, "in_progress");
    assert.equal(h2.db.mergeClosureWatchTargets().some((d) => d.occurrenceId === occId), false, "in_progress merge is outside watch targets before expiry");

    const retry = await h2.svc.executeWorkflowDecision("solo", occId, { resourceDigest: created.data!.resourceDigest });
    assert.equal(retry.ok, false);
    assert.equal(retry.status, 409);
    assert.match(retry.error ?? "", /reconcile_workflow_decision/u);
    assert.equal(h2.forgeActions.length, 0, "expired in_progress retry never dispatches a second enqueue");
    const after = h2.db.workflowDecisionByOccurrence(occId)!;
    assert.equal(after.status, "approved");
    assert.equal(after.forgeAction?.outcome, "uncertain");
    assert.equal(h2.db.mergeClosureWatchTargets().some((d) => d.occurrenceId === occId), true, "expired enqueue now enters mergeClosureWatchTargets()");

    // Round 7 Finding 1: while this process still actively owns forgeActionsInFlight (e.g., paused in
    // github_merge_preflight after recording in_progress), a wall-clock jump + duplicate execute must
    // NOT expire the live lease to `uncertain` or expose it to mergeClosureWatchTargets().
    const mergeSnap2: WorkflowDecisionResourceSnapshot = {
      category: "pr_merge", repository: "team/repo", pullRequest: 83, headSha: HEAD_SHA, reviewResult: "merge",
      requiredChecks: { headSha: HEAD_SHA, status: "passed", checkedAt: 10, checks: [{ name: "CI", state: "passed" }] },
      intendedClosures: ["team/repo#42"],
    };
    const created2 = await h2.svc.createWorkflowDecisionWithVideo("solo", {
      requestId: "r7-live-lease", resourceKey: "team/repo#83", resourceSnapshot: mergeSnap2,
    });
    assert.equal(created2.status, 201);
    const occId2 = created2.data!.occurrenceId;
    assert.equal(h2.svc.approve("solo", occId2, "approve", h2.owner).ok, true);

    const origRequest2 = h2.hub.requestFromRunner;
    let preflightPaused!: () => void;
    const preflightEntered = new Promise<void>((resolve) => { preflightPaused = resolve; });
    let releasePreflight!: () => void;
    const preflightGate = new Promise<void>((resolve) => { releasePreflight = resolve; });
    h2.hub.requestFromRunner = (async (runnerId: string, requestId: string, message: ControlPlaneToRunner, timeoutMs?: number) => {
      if (message.type === "github_merge_preflight" && message.pullRequest === 83) {
        preflightPaused();
        await preflightGate;
      }
      return origRequest2(runnerId, requestId, message, timeoutMs);
    }) as Hub["requestFromRunner"];

    const liveExec = h2.svc.executeWorkflowDecision("solo", occId2, { resourceDigest: created2.data!.resourceDigest });
    await preflightEntered;
    assert.equal(h2.db.workflowDecisionByOccurrence(occId2)!.forgeAction?.outcome, "in_progress");

    // Advance wall-clock Date.now past the 4-minute lease threshold while liveExec still owns forgeActionsInFlight.
    const realNow = Date.now;
    const jumpedNow = realNow() + 10 * 60_000;
    Date.now = () => jumpedNow;
    try {
      const dupLive = await h2.svc.executeWorkflowDecision("solo", occId2, { resourceDigest: created2.data!.resourceDigest });
      assert.equal(dupLive.ok, false);
      assert.equal(dupLive.status, 409);
      assert.match(dupLive.error ?? "", /already performing/u);
      assert.equal(h2.db.workflowDecisionByOccurrence(occId2)!.forgeAction?.outcome, "in_progress", "live lease stays in_progress");
      assert.equal(h2.db.mergeClosureWatchTargets().some((d) => d.occurrenceId === occId2), false, "live in_progress merge stays outside watch targets");
    } finally {
      Date.now = realNow;
      releasePreflight();
    }
    const finishedLive = await liveExec;
    assert.equal(finishedLive.ok, true, finishedLive.error ?? "original execute completes cleanly");
    assert.equal(finishedLive.data!.status, "consumed");
  } finally {
    h2.db.close();
  }
});

test("seed-only Custom root keeps live checkout Location verification for direct follow-up publication (#5088)", async () => {
  const h = makeHarness({ driver: "acp" });
  try {
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.execution = { ...policy.execution, strictProjectIsolation: false };
    policy.issueNumbers = [5088];
    policy.issueNumbersSource = "human_launch_request";
    policy.issueNumbersRepository = "team/repo";
    h.db.createSession({
      id: "custom-seed-only", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Custom Seed Only",
      useWorktree: false, driver: "acp", role: "orchestrator",
      projectId: h.project.id, projectLocationId: h.location!.id,
      orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h.db.updateSessionStatus("custom-seed-only", "running", 2);

    const pubSameSnap: WorkflowDecisionResourceSnapshot = {
      category: "follow_up_issue_publication", repository: "team/repo",
      sanitizedTitle: "Seed-only verified checkout issue", sanitizedBody: "Details", labels: ["bug"],
    };

    // Another repository is refused at creation.
    const pubOther = await h.svc.createWorkflowDecisionWithVideo("custom-seed-only", {
      requestId: "seed-pub-other", resourceKey: "seed-pub-other",
      resourceSnapshot: { ...pubSameSnap, repository: "team/other-repo" },
    });
    assert.equal(pubOther.status, 403);

    // Same launch repository verifies the live checkout Location and records verifiedLocationId.
    const pubMoved = await h.svc.createWorkflowDecisionWithVideo("custom-seed-only", {
      requestId: "seed-pub-moved", resourceKey: "seed-pub-moved", resourceSnapshot: pubSameSnap,
    });
    assert.equal(pubMoved.status, 201, pubMoved.error ?? "seed-only Custom root creates launch-repo publication");
    assert.equal(pubMoved.data!.authorityEvaluation?.verifiedLocationId, h.location!.id);
    assert.equal(h.svc.approve("custom-seed-only", pubMoved.data!.occurrenceId, "approve", h.owner).ok, true);

    // If the checkout origin drifts to another repository before consumption, consumption refuses 409 and revokes.
    h.setRepo("team/other-repo");
    const consumedMoved = await h.svc.consumeWorkflowDecision("custom-seed-only", pubMoved.data!.occurrenceId, { resourceSnapshot: pubSameSnap });
    assert.equal(consumedMoved.ok, false);
    assert.equal(consumedMoved.status, 409);
    assert.equal(h.db.workflowDecisionByOccurrence(pubMoved.data!.occurrenceId)!.status, "revoked");

    // If the verified Project Location is removed before consumption, consumption also refuses 409 and revokes.
    h.setRepo("team/repo");
    const pubRemoved = await h.svc.createWorkflowDecisionWithVideo("custom-seed-only", {
      requestId: "seed-pub-removed", resourceKey: "seed-pub-removed", resourceSnapshot: pubSameSnap,
    });
    assert.equal(pubRemoved.status, 201);
    assert.equal(pubRemoved.data!.authorityEvaluation?.verifiedLocationId, h.location!.id);
    assert.equal(h.svc.approve("custom-seed-only", pubRemoved.data!.occurrenceId, "approve", h.owner).ok, true);
    assert.ok(h.db.removeProjectLocation(h.location!.id), "Project Location removed");
    const consumedRemoved = await h.svc.consumeWorkflowDecision("custom-seed-only", pubRemoved.data!.occurrenceId, { resourceSnapshot: pubSameSnap });
    assert.equal(consumedRemoved.ok, false);
    assert.equal(consumedRemoved.status, 409);
    assert.equal(h.db.workflowDecisionByOccurrence(pubRemoved.data!.occurrenceId)!.status, "revoked");
  } finally {
    h.db.close();
  }
});

test("legacy Orchestrator root without a campaign policy keeps live checkout Location verification for direct follow-up publication (#5088)", async () => {
  const h = makeHarness({ driver: "acp" });
  try {
    h.db.createSession({
      id: "legacy-root-no-policy", runnerId: "r", workspaceId: "w", agentId: "agent-acp", title: "Legacy Root No Policy",
      useWorktree: false, driver: "acp", role: "orchestrator",
      projectId: h.project.id, projectLocationId: h.location!.id,
      parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
      now: 1, config: {},
    });
    h.db.updateSessionStatus("legacy-root-no-policy", "running", 2);
    assert.equal(h.db.getSession("legacy-root-no-policy")!.orchestratorPolicy, undefined);

    const pubSameSnap: WorkflowDecisionResourceSnapshot = {
      category: "follow_up_issue_publication", repository: "team/repo",
      sanitizedTitle: "Legacy verified checkout issue", sanitizedBody: "Details", labels: ["bug"],
    };

    // Another repository is refused at creation by live checkout verification.
    const pubOther = await h.svc.createWorkflowDecisionWithVideo("legacy-root-no-policy", {
      requestId: "legacy-pub-other", resourceKey: "legacy-pub-other",
      resourceSnapshot: { ...pubSameSnap, repository: "team/other-repo" },
    });
    assert.equal(pubOther.status, 403);

    // Same checkout repository verifies the Location, records verifiedLocationId, and revokes if origin drifts before consume.
    const pubSame = await h.svc.createWorkflowDecisionWithVideo("legacy-root-no-policy", {
      requestId: "legacy-pub-same", resourceKey: "legacy-pub-same", resourceSnapshot: pubSameSnap,
    });
    assert.equal(pubSame.status, 201, pubSame.error ?? "legacy root without policy creates checkout-verified publication");
    assert.equal(pubSame.data!.authorityEvaluation?.verifiedLocationId, h.location!.id);
    assert.equal(h.svc.approve("legacy-root-no-policy", pubSame.data!.occurrenceId, "approve", h.owner).ok, true);

    h.setRepo("team/other-repo");
    const consumedMoved = await h.svc.consumeWorkflowDecision("legacy-root-no-policy", pubSame.data!.occurrenceId, { resourceSnapshot: pubSameSnap });
    assert.equal(consumedMoved.ok, false);
    assert.equal(consumedMoved.status, 409);
    assert.equal(h.db.workflowDecisionByOccurrence(pubSame.data!.occurrenceId)!.status, "revoked");
  } finally {
    h.db.close();
  }
});

test("a publication body with literal backslashes round-trips byte-for-byte from the runner's MCP tool and CLI (#2380)", async () => {
  const h = makeHarness();
  const root = mkdtempSync(join(tmpdir(), "wollipog-publication-body-"));
  try {
    const post = (body?: string) => JSON.parse(body!) as never;
    // Everything but the HTTP listener is real: the runner's handlers, JSON in both directions, and the stored row.
    const fetch: McpFetch = async (url, init) => {
      const [, occurrenceId, verb] = /\/workflow-decisions(?:\/([^/]+))?(?:\/([^/]+))?$/u.exec(url) ?? [];
      const result = url.endsWith("/api/compatibility") ? { ok: true, status: 200, data: { protocolVersion: PROTOCOL_VERSION } }
        : verb === "execute" ? await h.svc.executeWorkflowDecision("solo", occurrenceId!, post(init?.body))
        : verb === "consume" ? await h.svc.consumeWorkflowDecision("solo", occurrenceId!, post(init?.body))
        : occurrenceId ? h.svc.workflowDecision("solo", occurrenceId)
        : await h.svc.createWorkflowDecisionWithVideo("solo", post(init?.body));
      const text = JSON.stringify(result.ok ? result.data : { error: (result as { error?: string }).error });
      return { ok: result.ok, status: result.status ?? 200, text: async () => text };
    };
    const body = "Keep `\\u002d`, `\\\\` and `C:\\new\\table` as typed.\r\n\n";
    const fields = { category: "follow_up_issue_publication", repository: "team/repo", sanitizedTitle: "Keep a backslash", labels: ["bug"] };
    const storedBody = { sha256: sha256(body), sizeBytes: Buffer.byteLength(body, "utf8") };

    // MCP: one raw stdio frame in, one raw frame out, as a provider exchanges them.
    const tool = async (name: string, args: Record<string, unknown>) => {
      const input = new PassThrough();
      const output = new PassThrough();
      let raw = "";
      output.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
      const served = serveSessionManagementMcp(input, output,
        { fetch, cpUrl: "http://cp", selfSessionId: "solo", token: "test-token", controlPlaneProtocolVersion: PROTOCOL_VERSION });
      input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
      await served;
      const deadline = Date.now() + 5_000;
      while (!raw.includes("\n") && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
      return JSON.parse(JSON.parse(raw).result.content[0].text);
    };
    const requested = await tool("request_workflow_decision",
      { requestId: "mcp", resourceKey: "mcp", resourceSnapshot: { ...fields, sanitizedBody: body } });
    assert.deepEqual(requested.storedBody, storedBody, JSON.stringify(requested));
    const read = await tool("get_workflow_decision", { occurrenceId: requested.decision.occurrenceId });
    assert.equal(read.decision.resourceSnapshot.sanitizedBody, body);
    assert.deepEqual(read.storedBody, storedBody);

    // CLI: the body comes from a file, and is never typed again to finish.
    const file = join(root, "draft.md");
    writeFileSync(file, body);
    const cli = async (...args: string[]) => {
      let stdout = "";
      const code = await runWollipogCli(["node", "cli.js", "--wollipog-cli", "decision", ...args, "--json"],
        { WOLLIPOG_CONTROL_PLANE_URL: "http://cp", WOLLIPOG_TOKEN: "test-token", WOLLIPOG_SESSION_ID: "solo" },
        { stdout: (text) => { stdout += text; }, stderr: () => {} }, fetch);
      assert.equal(code, 0, stdout);
      return JSON.parse(stdout);
    };
    for (const finish of ["execute", "consume"] as const) {
      const asked = await cli("request", "--request-id", finish, "--resource-key", finish, "--snapshot", JSON.stringify(fields), "--body-file", file);
      assert.deepEqual(asked.storedBody, storedBody);
      const { occurrenceId, resourceDigest } = asked.decision;
      const stored = h.db.workflowDecisionByOccurrence(occurrenceId)!.resourceSnapshot as { sanitizedBody: string };
      assert.ok(Buffer.from(stored.sanitizedBody, "utf8").equals(readFileSync(file)));
      assert.equal(h.svc.approve("solo", occurrenceId, "approve", h.owner).ok, true);
      const done = finish === "execute"
        ? await cli("execute", occurrenceId, "--resource-digest", resourceDigest)
        : await cli("consume", occurrenceId, "--snapshot", JSON.stringify(fields), "--body-file", file);
      assert.equal(done.decision.status, "consumed");
    }
    const published = h.forgeActions.find((action) => action.kind === "issue_publication");
    assert.equal(published?.kind === "issue_publication" && published.body, body, "the forge receives the file's text");
  } finally {
    rmSync(root, { recursive: true, force: true });
    h.db.close();
  }
});
