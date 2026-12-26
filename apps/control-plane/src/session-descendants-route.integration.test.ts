import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  HUMAN_ONLY_PARENT_CONTROL_POLICY,
  PROTOCOL_VERSION,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  type GovernancePolicy,
} from "@wollipog/protocol";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";
import { operationCard } from "./owner-operations.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";

test("HTTP agent management scopes descendants and composes governance policy visibility", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "descendant-route-"));
  const database = join(root, "control-plane.db");
  const seed = ControlPlaneDb.open(database);
  let childReportSeq = 0;
  let grandchildReportSeq = 0;
  try {
    const local = seed.localIdentityContext();
    seed.createIdentityMember({ userId: "other-user", displayName: "Other", organizationId: local.organizationId, role: "operator", now: 1 });
    seed.createIdentityMember({ userId: "question-reader", displayName: "Question Reader", organizationId: local.organizationId, role: "operator", now: 1 });
    seed.createIdentityMember({ userId: "policy-admin", displayName: "Policy Admin", organizationId: local.organizationId, role: "admin", now: 1 });
    seed.createIdentityMember({ userId: "inactive-user", displayName: "Inactive", organizationId: local.organizationId, role: "operator", now: 1 });
    seed.updateIdentityMember({ userId: "inactive-user", displayName: "Inactive", organizationId: local.organizationId, role: "operator", status: "suspended", now: 2 });
    for (const userId of [local.userId, "policy-admin", "other-user", "question-reader"]) {
      seed.createDevice({ id: `device-${userId}`, name: "Policy Test", tokenHash: hashToken(`device-${userId}`), userId, organizationId: local.organizationId, now: 2 });
    }
    for (const [policyId, ownerUserId, organizationId, question] of [
      ["fixture-global", undefined, undefined, false],
      ["fixture-same-org", undefined, local.organizationId, false],
      ["fixture-foreign-org", undefined, "foreign-org", false],
      ["fixture-owner-question", local.userId, local.organizationId, true],
      ["fixture-admin-question", "policy-admin", local.organizationId, true],
      ["fixture-other-question", "other-user", local.organizationId, true],
      ["fixture-inactive-question", "inactive-user", local.organizationId, true],
      ["fixture-foreign-question", "other-user", "foreign-org", true],
      ["fixture-unscoped-owner-question", local.userId, undefined, true],
      ["fixture-unscoped-admin-question", "policy-admin", undefined, true],
    ] as const) {
      seed.upsertGovernancePolicy({ policyId, name: policyId, enabled: true, effect: "allow", priority: 1,
        scope: organizationId ? { organizationId } : {}, ownerUserId,
        ...(question ? { questionRule: { headerPattern: "Test", answer: { option: "Proceed" } } } : {}),
      }, 2);
    }
    seed.registerRunner({ runnerId: "r", hostname: "test", os: "linux", version: "test", agents: [], workspaces: [] }, 1, PROTOCOL_VERSION);
    seed.createSession({ id: "policy-agent", runnerId: "r", workspaceId: null, agentId: null, title: "Policy Agent", useWorktree: false, driver: "codex", config: {},
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } }, now: 2 });
    for (const mode of ["normal", "orchestrator"]) {
      for (const [suffix, parent] of [["", undefined], ["-child", mode], ["-grandchild", `${mode}-child`], ["-hidden", mode]] as const) {
        seed.createSession({ id: mode + suffix, parentSessionId: parent, runnerId: "r", workspaceId: null,
          agentId: null, title: mode + suffix, useWorktree: false, driver: "codex",
          config: mode === "orchestrator" && suffix === "" ? { permissionMode: "orchestrator" } : {},
          scope: { organizationId: local.organizationId, owner: { kind: "user", userId: suffix === "-hidden" ? "other-user" : local.userId } }, now: 2 });
        seed.updateSessionStatus(mode + suffix, "idle", 3);
      }
    }
    seed.createSession({
      id: "orchestrator-provider",
      runnerId: "r",
      workspaceId: null,
      agentId: null,
      title: "orchestrator-provider",
      useWorktree: false,
      driver: "codex",
      config: { permissionMode: "orchestrator" },
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(
        DEFAULT_ORCHESTRATOR_DEFAULTS,
        "system_default",
        { execution: { strictProjectIsolation: false } },
      ),
      scope: {
        organizationId: local.organizationId,
        owner: { kind: "user", userId: local.userId },
      },
      now: 2,
    });
    // A person may read a child without sharing the controller's audience (#4359 review).
    for (const [id, owner] of [["question-hidden-root", "other-user"], ["question-visible-child", "question-reader"]]) {
      seed.createSession({ id: id!, runnerId: "r", workspaceId: null, agentId: null, title: id!, useWorktree: false,
        driver: "claude-code", config: {}, now: 2,
        ...(id === "question-hidden-root" ? { role: "orchestrator" as const,
          parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } },
          orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") }
          : { parentSessionId: "question-hidden-root" }),
        scope: { organizationId: local.organizationId, owner: { kind: "user", userId: owner! } } });
      seed.updateSessionStatus(id!, "running", 3);
    }
    const question = seed.createWorkflowDecision({ requestId: "restricted-question", occurrenceId: "restricted-question",
      sessionId: "question-visible-child", controllingSessionId: "question-hidden-root", category: "implementation_question",
      resourceKey: "restricted-question", resourceSnapshot: { category: "implementation_question", kind: "question",
        question: "Which approach?", options: [] }, resourceDigest: "a".repeat(64), authority: "human", policyRevision: 1, createdAt: 4 })!;
    seed.setPendingApproval("question-visible-child", { requestId: "restricted-question", occurrenceId: "restricted-question",
      kind: "workflow_decision", title: "Question", options: [], workflowDecision: question.decision });
    childReportSeq = seed.appendEvent("orchestrator-child", {
      kind: "agent_message", text: "Campaign route report", final: true,
    }, 4).seq;
    grandchildReportSeq = seed.appendEvent("orchestrator-grandchild", {
      kind: "agent_message", text: "Nested campaign route report", final: true,
    }, 4).seq;
  } finally { seed.close(); }
  let liveDb: ControlPlaneDb | null = null;
  let cp: Awaited<ReturnType<typeof startControlPlaneProcess>> | null = null;
  try {
    cp = await startControlPlaneProcess({
      cwd: resolve(fileURLToPath(new URL("../../..", import.meta.url))),
      env: { ...process.env, CONTROL_PLANE_DB: database, CONTROL_PLANE_TOKEN: "descendant-fixture-token" },
      timeoutMs: 15_000,
      logLimit: 8_192,
    });
    const { port } = cp;
    liveDb = ControlPlaneDb.attach(database);
    for (const mode of ["normal", "orchestrator", "orchestrator-provider", "orchestrator-child", "policy-agent", "question-hidden-root", "question-visible-child"]) {
      liveDb.updateSessionStatus(mode, "running", Date.now());
      assert.equal(liveDb.setAgentControlCredential(mode, "r", hashToken(`token-${mode}`), Date.now()), true);
    }
    const settleStatus = async (sessionId: string, status: "idle") => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          liveDb!.updateSessionStatus(sessionId, status, Date.now());
          return;
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("database is locked") || attempt === 49) throw error;
          await delay(20);
        }
      }
    };
    const policies = async (token: string, agent?: string) => fetch(`http://127.0.0.1:${port}/api/governance/policies`, {
      signal: AbortSignal.timeout(3000), headers: { authorization: `Bearer ${token}`,
        ...(agent ? { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: agent } : {}) },
    });
    const assertPolicies = async (token: string, expected: string[], agent?: string) => {
      const response = await policies(token, agent);
      assert.equal(response.status, 200);
      const result = (await response.json() as { policies: GovernancePolicy[] }).policies;
      assert.deepEqual(result.map((p) => p.policyId).sort(), [...expected, "builtin:session-spawn-human-gate"].sort());
    };
    const ordinary = ["fixture-global", "fixture-same-org", "fixture-foreign-org"];
    const humanQuestions = ["fixture-owner-question", "fixture-admin-question", "fixture-other-question"];
    const ownerDb = ControlPlaneDb.attach(database, { readOnly: true });
    const ownerId = ownerDb.localIdentityContext().userId;
    ownerDb.close();
    const headers = { authorization: "Bearer device-question-reader", "content-type": "application/json" };
    const visible = await fetch(`http://127.0.0.1:${port}/api/sessions/question-visible-child`, { headers });
    assert.equal(visible.status, 200);
    const hidden = await fetch(`http://127.0.0.1:${port}/api/sessions/question-hidden-root`, { headers });
    assert.equal(hidden.status, 404);
    for (const [route, body] of [
      ["approve", { requestId: "restricted-question", optionId: null }],
      ["answer", { requestId: "restricted-question", occurrenceId: "restricted-question",
        action: "submit", answers: { owner_question_answer: "Use a third approach." } }],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/question-visible-child/${route}`,
        { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(response.status, 404, `${route} must also require access to the controller`);
      assert.equal(liveDb.workflowDecisionByOccurrence("restricted-question")!.status, "pending");
    }
    // #1448: steering recovery reads and mutations have prompt's descendant scope, even when
    // the caller can otherwise see the unrelated session. Offline recovery stays durably pending.
    for (const sessionId of ["normal-child", "orchestrator-child", "orchestrator-grandchild", "normal", "orchestrator"]) {
      liveDb.createSteeringAttempt({ requestId: `steer-${sessionId}`, sessionId, submissionId: "same-submission",
        turnId: "turn", source: "direct", requestSha256: "a".repeat(64), text: `Recover ${sessionId}`, now: Date.now() });
      liveDb.markSteeringAttemptUncertain(`steer-${sessionId}`, Date.now());
    }
    const steering = async (as: string | null, target: string, suffix = "", action?: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${target}/steering${suffix}`, {
        method: action === undefined ? "GET" : "POST", signal: AbortSignal.timeout(3000),
        headers: { authorization: `Bearer ${as ? `token-${as}` : `device-${ownerId}`}`,
          ...(as ? { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: as } : {}),
          ...(action === undefined ? {} : { "content-type": "application/json" }) },
        ...(action === undefined ? {} : { body: JSON.stringify({ action }) }),
      });
      return { status: response.status, body: await response.json() as {
        attempts?: Array<{ submissionId: string }>; attempt?: { text: string; resolution?: { state: string; action: string } };
        resolution?: { state: string; action: string }; error?: string;
      } };
    };
    for (const [as, target] of [["normal", "normal-child"], ["orchestrator", "orchestrator-child"], ["orchestrator", "orchestrator-grandchild"]]) {
      const listed = await steering(as!, target!);
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body.attempts?.map((attempt) => attempt.submissionId), ["same-submission"]);
      const read = await steering(as!, target!, "/same-submission");
      assert.equal(read.status, 200);
      assert.equal(read.body.attempt?.text, `Recover ${target}`);
      const resolved = await steering(as!, target!, "/same-submission/resolve", "queue_again");
      assert.equal(resolved.status, 202);
      assert.deepEqual(resolved.body.resolution, { state: "pending", action: "queue_again" });
      assert.equal((await steering(as!, target!, "/same-submission")).body.attempt?.resolution?.state, "pending");
      assert.equal((await steering(as!, target!, "/same-submission/resolve", "dismiss")).status, 409,
        "a conflicting retry cannot replace an unresolved queue action");
      assert.equal((await steering(as!, target!, "/same-submission/resolve", "queue_again")).status, 202);
    }
    for (const target of ["orchestrator", "normal", "normal-child", "missing"]) {
      for (const [suffix, action] of [["", undefined], ["/same-submission", undefined], ["/same-submission/resolve", "dismiss"]] as const) {
        assert.equal((await steering("orchestrator", target, suffix, action)).status, 404, `refuse ${target}${suffix}`);
      }
    }
    assert.equal((await steering("orchestrator-child", "orchestrator", "/same-submission/resolve", "dismiss")).status, 404,
      "a child cannot resolve its ancestor's attempt");
    assert.equal((await steering("orchestrator", "orchestrator-child", "/missing")).status, 404);
    assert.equal((await steering("orchestrator", "orchestrator-child", "/same-submission/resolve", "invalid")).status, 400);
    // Existing human dashboard resolution is still admitted and shares the exact same durable action.
    assert.equal((await steering(null, "normal", "/same-submission/resolve", "dismiss")).status, 202);
    assert.equal((await steering(null, "normal", "/same-submission")).body.attempt?.resolution?.action, "dismiss");
    // Decision inspection uses durable rows rather than the pending-request projection.
    liveDb.createSession({ id: "inspection", parentSessionId: "orchestrator-child", runnerId: "r",
      workspaceId: null, agentId: null, title: "Inspection", useWorktree: false, driver: "codex", config: {},
      scope: { organizationId: liveDb.localIdentityContext().organizationId, owner: { kind: "user", userId: ownerId } }, now: 2 });
    const statuses = ["pending", "approved", "consumed", "revoked", "denied", "superseded"] as const;
    for (const status of statuses) {
      const occurrenceId = `inspect-${status}`;
      assert.ok(liveDb.createWorkflowDecision({ requestId: occurrenceId, occurrenceId, sessionId: "inspection",
        controllingSessionId: "orchestrator", category: "implementation_question", resourceKey: occurrenceId,
        resourceSnapshot: { category: "implementation_question", question: "Choose", options: [{ optionId: "safe", label: "Safe" }] },
        resourceDigest: "a".repeat(64), policyRevision: 1, authority: "orchestrator", createdAt: 10 }));
      if (status === "approved" || status === "consumed") liveDb.resolveWorkflowDecision(occurrenceId, "orchestrator", "approved", 11);
      if (status === "consumed") liveDb.consumeWorkflowDecision(occurrenceId, 12);
      if (status === "revoked") liveDb.markWorkflowDecisionRevoked(occurrenceId, 11);
      if (status === "denied") liveDb.resolveWorkflowDecision(occurrenceId, "orchestrator", "denied", 11);
      if (status === "superseded") assert.ok(liveDb.createWorkflowDecision({ requestId: "inspect-replacement",
        occurrenceId: "inspect-replacement", sessionId: "inspection", controllingSessionId: "orchestrator",
        category: "implementation_question", resourceKey: occurrenceId,
        resourceSnapshot: { category: "implementation_question", question: "Choose", options: [{ optionId: "safe", label: "Safe" }] },
        resourceDigest: "a".repeat(64), policyRevision: 1, authority: "orchestrator", createdAt: 10 }));
    }
    const inspect = (target: string, suffix = "", token = "token-orchestrator", actor: string | undefined = "orchestrator") => fetch(
      `http://127.0.0.1:${port}/api/sessions/${target}/workflow-decisions${suffix}`, {
        signal: AbortSignal.timeout(3000), headers: { authorization: `Bearer ${token}`,
          ...(actor ? { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: actor } : {}) },
      });
    for (const status of statuses) {
      const response = await inspect("inspection", `/inspect-${status}`);
      assert.equal(response.status, 200, `an ancestor reads ${status}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal((await response.json() as { status: string }).status, status);
    }
    for (const suffix of ["", "/inspect-consumed"]) {
      assert.equal((await inspect("inspection", suffix, "token-normal", "normal")).status, 404, "unrelated agent is concealed");
      assert.equal((await inspect("inspection", suffix, "token-orchestrator-child", "orchestrator-child")).status, 404, "ordinary ancestors gain no cross-session read");
      assert.equal((await inspect("orchestrator-hidden", suffix)).status, 404, "hidden descendants are concealed");
      assert.equal((await inspect("normal-child", suffix)).status, 404, "same-audience unrelated sessions are concealed");
      assert.equal((await inspect("inspection", suffix, "device-other-user", undefined)).status, 404);
      assert.equal((await inspect("inspection", suffix, `device-${ownerId}`, undefined)).status, 200, "accessible humans can inspect");
    }
    assert.equal((await inspect("orchestrator-child", "/inspect-consumed")).status, 404, "occurrence must belong to target");
    assert.equal((await inspect("inspection", "?limit=101")).status, 400);
    assert.equal((await inspect("inspection", "?cursor=missing")).status, 400);
    assert.equal((await inspect("orchestrator-child", "?cursor=inspect-consumed")).status, 400, "cursor must belong to target");
    const firstPage = await (await inspect("inspection", "?limit=1")).json() as { decisions: Array<{ occurrenceId: string; status: string }>; nextCursor: string };
    assert.deepEqual(firstPage.decisions.map((row) => row.status), ["approved"]);
    assert.equal(firstPage.nextCursor, "inspect-approved");
    // A cursor remains usable after its record becomes terminal, including equal timestamps.
    liveDb.consumeWorkflowDecision("inspect-approved", 13);
    const secondPage = await (await inspect("inspection", `?limit=1&cursor=${firstPage.nextCursor}`)).json() as typeof firstPage;
    assert.equal(secondPage.decisions[0]?.occurrenceId, "inspect-pending");
    const lastPage = await (await inspect("inspection", `?limit=1&cursor=${secondPage.nextCursor}`)).json() as typeof firstPage;
    assert.equal(lastPage.decisions[0]?.occurrenceId, "inspect-replacement");
    assert.equal(lastPage.nextCursor, undefined);
    for (const operation of ["consume", "reconcile"]) {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/inspection/workflow-decisions/inspect-pending/${operation}`, {
        method: "POST", headers: { authorization: "Bearer token-orchestrator", [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "orchestrator", "content-type": "application/json" }, body: "{}",
      });
      assert.equal(response.status, 403, "ancestor cannot mutate child decision");
    }
    // #3917: a withdrawal names the caller's own session in the path, and only an Orchestrator may
    // name another session in the body; the service then requires its exact controller.
    const withdraw = (path: string, token: string, actor: string, body: Record<string, unknown>) => fetch(
      `http://127.0.0.1:${port}/api/sessions/${path}/workflow-decisions/inspect-pending/withdraw`, {
        method: "POST", signal: AbortSignal.timeout(3000), body: JSON.stringify(body),
        headers: { authorization: `Bearer ${token}`, [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: actor, "content-type": "application/json" },
      });
    const reason = { reason: "No longer needed." };
    assert.equal((await withdraw("inspection", "token-orchestrator", "orchestrator", reason)).status, 403,
      "the path must be the caller's own credential session");
    assert.equal((await withdraw("normal", "token-normal", "normal", { ...reason, sessionId: "inspection" })).status, 403,
      "an ordinary agent cannot name another session's decision");
    assert.equal((await withdraw("orchestrator", "token-orchestrator", "orchestrator", { ...reason, sessionId: 7 })).status, 400);
    assert.equal((await withdraw("orchestrator", "token-orchestrator", "orchestrator", { sessionId: "inspection", reason: " " })).status, 400);
    assert.equal((await withdraw("orchestrator", "token-orchestrator", "orchestrator", { ...reason, sessionId: "normal-child" })).status, 404,
      "an occurrence of another session is concealed");
    assert.equal((await withdraw("orchestrator-child", "token-orchestrator-child", "orchestrator-child",
      { ...reason, sessionId: "inspection" })).status, 403, "an ancestor that is not an Orchestrator gains nothing");
    const device = await fetch(`http://127.0.0.1:${port}/api/sessions/inspection/workflow-decisions/inspect-pending/withdraw`, {
      method: "POST", signal: AbortSignal.timeout(3000), body: JSON.stringify(reason),
      headers: { authorization: `Bearer device-${ownerId}`, "content-type": "application/json" },
    });
    assert.equal(device.status, 403, "withdrawal is an agent operation; a person denies the request instead");
    assert.equal(liveDb.workflowDecisionByOccurrence("inspect-pending")?.status, "pending", "no refused withdrawal changed it");
    // Owner revocation has its own route. Even a matching Orchestrator token cannot use it.
    const sessionId = "orchestrator";
    const occurrenceId = "ssh-inspection";
    const now = Date.now();
    const resourceSnapshot = operationCard({
      kind: "runner_ssh", slot: 1, ownerId, host: "target", account: "worker", hostPin: "pin", identity: "public",
      command: "uname -m", output: "diagnostics", boundaryRevision: 1, expiresAt: now + 60_000,
      administration: { sessionId, repository: "team/repo", plan: { mode: "inspect", uses: 2 },
        target: { host: "target", account: "worker", port: 22, hostKey: "pin", identityKey: "public",
          runnerId: "r", service: "monitor", access: "inspect" } },
    });
    assert.ok(liveDb.createWorkflowDecision({ sessionId, controllingSessionId: sessionId, occurrenceId,
      requestId: occurrenceId, resourceKey: occurrenceId, category: "owner_decision", resourceSnapshot,
      resourceDigest: "b".repeat(64), policyRevision: 1, authority: "human", createdAt: now }));
    assert.ok(liveDb.resolveWorkflowDecision(occurrenceId, "human", "approved", now));
    const revoke = (token: string, agent = false) => fetch(
      `http://127.0.0.1:${port}/api/sessions/${sessionId}/workflow-decisions/${occurrenceId}/revoke-administration`, {
        method: "POST", signal: AbortSignal.timeout(3000), body: "{}",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
          ...(agent ? { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: sessionId } : {}) },
      });
    assert.ok([401, 403].includes((await revoke("token-orchestrator", true)).status));
    assert.equal((await revoke("device-other-user")).status, 404);
    assert.equal(liveDb.workflowDecisionByOccurrence(occurrenceId)?.status, "approved");
    assert.equal((await revoke(`device-${ownerId}`)).status, 200);
    assert.equal(liveDb.workflowDecisionByOccurrence(occurrenceId)?.status, "revoked");
    liveDb.deleteSession("inspection");
    await assertPolicies(`device-${ownerId}`, [...ordinary, ...humanQuestions, "fixture-unscoped-owner-question"]);
    await assertPolicies("device-policy-admin", [...ordinary, ...humanQuestions, "fixture-unscoped-admin-question"]);
    assert.equal((await policies("device-other-user")).status, 403, "ordinary human global-route admission is preserved");
    assert.equal((await policies("token-normal", "normal")).status, 403, "user-scoped ordinary agents do not gain global routes");
    await assertPolicies("token-policy-agent", ordinary, "policy-agent");
    await assertPolicies("token-orchestrator", ["fixture-global", "fixture-same-org"], "orchestrator");
    const providerOwnWorktree = await fetch(
      `http://127.0.0.1:${port}/api/sessions/orchestrator-provider/worktrees`,
      {
        method: "POST",
        signal: AbortSignal.timeout(3000),
        headers: {
          authorization: "Bearer token-orchestrator-provider",
          [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "orchestrator-provider",
          "content-type": "application/json",
        },
        body: JSON.stringify({ branch: "fix/provider-self" }),
      },
    );
    assert.equal(providerOwnWorktree.status, 409,
      "provider-mode Orchestrator self-worktrees pass immutable policy and reach runner admission");
    // #1780: only the session owner and the controlling Orchestrator (the direct parent) may stop
    // one background job. An admitted request reaches the runner, which is offline in this fixture.
    const stopJob = async (target: string, token: string, agent?: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${target}/background-jobs/job-1/stop`, {
        method: "POST", signal: AbortSignal.timeout(3000),
        headers: { authorization: `Bearer ${token}`, ...(agent ? { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: agent } : {}) },
      });
      return { status: response.status, error: (await response.json() as { error?: string }).error };
    };
    assert.deepEqual(await stopJob("orchestrator-child", `device-${ownerId}`), { status: 409, error: "runner is offline" },
      "the session owner is admitted");
    assert.deepEqual(await stopJob("orchestrator-child", "token-orchestrator", "orchestrator"),
      { status: 409, error: "runner is offline" }, "the controlling Orchestrator is admitted");
    assert.equal((await stopJob("orchestrator-grandchild", "token-orchestrator", "orchestrator")).status, 403,
      "a grandchild's controlling Orchestrator is its own parent, not an ancestor");
    assert.equal((await stopJob("orchestrator", "token-orchestrator", "orchestrator")).status, 404,
      "an Orchestrator cannot target its own session");
    assert.equal((await stopJob("normal-child", "token-orchestrator", "orchestrator")).status, 404,
      "an Orchestrator cannot reach another session's child");
    assert.equal((await stopJob("orchestrator-hidden", "token-orchestrator", "orchestrator")).status, 404,
      "an Orchestrator cannot reach a child outside its delegated scope");
    assert.equal((await stopJob("orchestrator-grandchild", "token-orchestrator-child", "orchestrator-child")).status, 401,
      "a worker parent never gains the route");
    assert.equal((await stopJob("normal-child", "token-normal", "normal")).status, 401,
      "an ordinary agent credential never gains the route");
    assert.equal((await stopJob("orchestrator-child", "device-other-user")).status, 404,
      "a person without access to the session is refused");
    assert.deepEqual(await stopJob("orchestrator-child", "device-policy-admin"), {
      status: 403, error: "only the session owner or its controlling Orchestrator may stop its background jobs",
    }, "an organization admin who can see another user's session is not its owner");
    // #3316: only a session's own credential may ask the runner to delete its refs. An admitted
    // request reaches the runner, which is offline in this fixture.
    const deleteRefs = async (target: string, token: string, agent?: string,
      body: unknown = { refs: [{ ref: "CHERRY_PICK_HEAD", oldOid: "a".repeat(40) }] }) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${target}/worktrees/delete-refs`, {
        method: "POST", signal: AbortSignal.timeout(3000),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
          ...(agent ? { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: agent } : {}) },
        body: JSON.stringify(body),
      });
      return { status: response.status, error: (await response.json() as { error?: string }).error };
    };
    assert.deepEqual(await deleteRefs("normal", "token-normal", "normal"), { status: 409, error: "runner is offline" },
      "a session's own credential is admitted");
    assert.ok([403, 404].includes((await deleteRefs("normal-child", "token-normal", "normal")).status),
      "a parent cannot delete its child's refs");
    assert.ok([403, 404].includes((await deleteRefs("orchestrator-child", "token-orchestrator", "orchestrator")).status),
      "an Orchestrator cannot delete its child's refs");
    assert.equal((await deleteRefs("orchestrator", "token-orchestrator", "orchestrator")).status, 403,
      "Strict Project Isolation keeps an Orchestrator out of its own worktrees");
    assert.deepEqual(await deleteRefs("normal", `device-${ownerId}`), {
      status: 403, error: "a matching session credential is required",
    }, "a person, even the owner, cannot use another session's credential path");
    for (const body of [{}, { refs: [] }, { refs: [{ ref: "CHERRY_PICK_HEAD" }] },
      { refs: [{ ref: "CHERRY_PICK_HEAD", oldOid: "abc" }] }, { path: 7, refs: [{ ref: "AUTO_MERGE", oldOid: "a".repeat(40) }] },
      { refs: Array.from({ length: 17 }, (_, index) => ({ ref: `refs/heads/b${index}`, oldOid: "a".repeat(40) })) }]) {
      assert.equal((await deleteRefs("normal", "token-normal", "normal", body)).status, 400, JSON.stringify(body));
    }
    for (const mode of ["normal", "orchestrator"]) {
      const request = (target: string, operation: string, body: unknown, method = "POST") => fetch(
        `http://127.0.0.1:${port}/api/sessions/${target}${operation ? `/${operation}` : ""}`, {
          method, signal: AbortSignal.timeout(3000), headers: { authorization: `Bearer token-${mode}`,
            [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: mode, "content-type": "application/json" },
          ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
        });
      const other = mode === "normal" ? "orchestrator" : "normal";
      const history = "historical-evidence/verify";
      const denied = await request(mode, history, { target: { kind: "session", sessionId: mode + "-hidden" } });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get("cache-control"), "no-store");
      const unknown = await request(mode, history, { target: { kind: "session", sessionId: "unknown" } });
      assert.deepEqual(await denied.json(), await unknown.json());
      assert.equal((await request(mode + "-child", history, {})).status, 403, "no acting for another recipient");
      assert.equal((await request(mode, "historical-evidence/image", { target: { kind: "session", sessionId: mode } })).status, 400);
      const audit = liveDb.raw().prepare("SELECT * FROM mutation_audit WHERE route=? AND target_id=? AND status_code=403")
        .get("/api/sessions/:id/historical-evidence/verify", mode);
      assert.ok(audit);
      assert.doesNotMatch(JSON.stringify(audit), /-hidden|unknown/);
      if (mode === "normal") {
        assert.equal((await request(mode, "descendant-requests", undefined, "GET")).status, 401,
          "ordinary agent credentials never gain Parent Control routes");
        assert.equal((await request(mode, "orchestrator-campaign", undefined, "GET")).status, 401,
          "ordinary agent credentials never gain campaign management routes");
      } else {
        const campaignResponse = await request(mode, "orchestrator-campaign", undefined, "GET");
        assert.equal(campaignResponse.status, 200, "the exact Orchestrator credential can inspect its campaign");
        assert.equal((await request(`${mode}-child`, "orchestrator-campaign", undefined, "GET")).status, 403,
          "an Orchestrator credential cannot inspect a campaign under a descendant identity");
        const followUp = await request(mode, "orchestrator-campaign/follow-ups", {
          originSessionId: `${mode}-child`, repository: "picoduck/wollipog", title: "Bounded Follow-Up",
        });
        assert.equal(followUp.status, 201);
        const duplicateFollowUp = await request(mode, "orchestrator-campaign/follow-ups", {
          originSessionId: `${mode}-grandchild`, repository: "PICODUCK/WOLLIPOG", title: " bounded   follow-up ",
        });
        assert.equal(duplicateFollowUp.status, 201);
        assert.equal((await duplicateFollowUp.json() as { duplicate: boolean }).duplicate, true,
          "campaign follow-up deduplication is enforced at the authenticated HTTP boundary");
        assert.equal((await request(mode, "orchestrator-campaign/follow-ups", {
          originSessionId: `${mode}-hidden`, repository: "picoduck/wollipog", title: "Hidden Follow-Up",
        })).status, 404, "a campaign credential cannot record a follow-up from a hidden child");
        assert.equal((await request(mode, "orchestrator-campaign/verify-child", {
          childSessionId: `${mode}-hidden`, reportEventSeq: 1, followUpsAccounted: true,
        })).status, 404, "a campaign credential cannot verify a hidden child");
        assert.equal((await request(mode, "parent-control", { mode: "questions" })).status, 401,
          "agent credentials cannot enable their own Parent Control");
        const humanRequest = (operation: string, body: unknown) => fetch(
          `http://127.0.0.1:${port}/api/sessions/${mode}/${operation}`, {
            method: "POST", signal: AbortSignal.timeout(3000),
            headers: { authorization: `Bearer device-${ownerId}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
        const humanGet = (operation: string) => fetch(
          `http://127.0.0.1:${port}/api/sessions/${mode}/${operation}`, {
            signal: AbortSignal.timeout(3000),
            headers: { authorization: `Bearer device-${ownerId}` },
          });
        assert.equal((await humanRequest("parent-control", { mode: "questions" })).status, 200,
          "the owning human can enable Parent Control");
        assert.equal((await humanRequest("parent-control-policy", { expectedRevision: 0, decisions: {
          implementation_question: "orchestrator",
          pr_merge: "human",
          merged_branch_deletion: "human",
          follow_up_issue_publication: "human",
          ui_evidence_approval: "human",
          review_round_extension: "human",
        } })).status, 200, "only the owning human can delegate one typed category");
        const childRequest = (operation: string, body: unknown, method = "POST") => fetch(
          `http://127.0.0.1:${port}/api/sessions/${mode}-child/${operation}`, {
            method, signal: AbortSignal.timeout(3000), headers: {
              authorization: `Bearer token-${mode}-child`,
              [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: `${mode}-child`,
              "content-type": "application/json",
            },
            ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
          });
        const snapshot = {
          category: "implementation_question",
          question: "May I use the bounded implementation?",
          options: [
            { optionId: "safe", label: "Use the Bounded Implementation" },
          ],
          recommendedOptionId: "safe",
        } as const;
        const createdResponse = await childRequest("workflow-decisions", {
          requestId: "implementation-1", resourceKey: "implementation:fixture", resourceSnapshot: snapshot,
        });
        assert.equal(createdResponse.status, 201, "the exact child credential can create a typed decision");
        const created = await createdResponse.json() as { occurrenceId: string };
        // File-based attach: a session credential reaches only its own row, and the answer is
        // metadata only.
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`${mode}-evidence`)]);
        const attachBody = { name: "after.png", mimeType: "image/png", data: png.toString("base64") };
        const attached = await childRequest("artifacts/screenshots", attachBody);
        assert.equal(attached.status, 201, "a child attaches an image to its own session");
        const attachedText = await attached.text();
        assert.ok(!attachedText.includes(attachBody.data), "the uploaded bytes are never echoed back");
        const artifact = JSON.parse(attachedText) as Record<string, unknown>;
        assert.equal("data" in artifact, false);
        assert.equal(artifact.sessionId, `${mode}-child`);
        assert.equal(artifact.kind, "screenshot");
        assert.equal(artifact.encoding, "base64");
        assert.equal(artifact.mimeType, "image/png");
        assert.equal(artifact.sizeBytes, png.length);
        assert.equal(artifact.sha256, createHash("sha256").update(png).digest("hex"),
          "the digest an agent cites is the control plane's digest of the stored bytes");
        assert.deepEqual(artifact.createdBy, { kind: "agent", id: `${mode}-child` });
        // End to end through the real CLI process: bytes travel file -> CLI -> route -> blob store,
        // and the only thing the command prints is metadata. The environment is rebuilt rather than
        // inherited so a WOLLIPOG_* variable from a hosting session cannot stand in for the fixture's.
        const capturePath = join(root, `${mode}-cli-capture.png`);
        const cliPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`${mode}-cli-capture`)]);
        writeFileSync(capturePath, cliPng);
        const cliEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("WOLLIPOG_")));
        const cli = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
          const attach = spawn(
            process.execPath,
            ["--import", "tsx", "apps/runner/src/cli.ts", "--wollipog-cli", "artifact", "attach", "--file", capturePath, "--json"],
            {
              cwd: resolve(fileURLToPath(new URL("../../..", import.meta.url))),
              env: {
                ...cliEnv,
                WOLLIPOG_CONTROL_PLANE_URL: `http://127.0.0.1:${port}`,
                WOLLIPOG_TOKEN: `token-${mode}-child`,
                WOLLIPOG_SESSION_ID: `${mode}-child`,
              },
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            },
          );
          let stdout = "";
          let stderr = "";
          attach.stdout?.on("data", (chunk) => (stdout += String(chunk)));
          attach.stderr?.on("data", (chunk) => (stderr += String(chunk)));
          attach.on("close", (code) => done({ code, stdout, stderr }));
        });
        assert.equal(cli.code, 0, cli.stderr || cli.stdout);
        assert.ok(!cli.stdout.includes(cliPng.toString("base64")) && !cli.stderr.includes(cliPng.toString("base64")),
          "the command prints no file content");
        const printed = (JSON.parse(cli.stdout) as { artifact: Record<string, unknown> }).artifact;
        assert.deepEqual(Object.keys(printed).sort(),
          ["artifactId", "kind", "mediaType", "name", "sessionId", "sha256", "sizeBytes"]);
        assert.equal(printed.sessionId, `${mode}-child`);
        assert.equal(printed.mediaType, "image/png");
        assert.equal(printed.name, `${mode}-cli-capture.png`);
        assert.equal(printed.sha256, createHash("sha256").update(cliPng).digest("hex"));
        assert.ok(liveDb!.readArtifactBytes(String(printed.artifactId))?.equals(cliPng),
          "the stored artifact holds exactly the file's bytes");
        const storedView = liveDb!.artifactExportPreflight(String(printed.artifactId))?.artifact;
        assert.deepEqual(
          { sessionId: storedView?.sessionId, kind: storedView?.kind, encoding: storedView?.encoding, mimeType: storedView?.mimeType, sha256: storedView?.sha256 },
          { sessionId: `${mode}-child`, kind: "screenshot", encoding: "base64", mimeType: "image/png", sha256: printed.sha256 },
          "these are exactly the fields the Orchestrator evidence evaluation requires of a cited artifact",
        );
        const childAs = (target: string, body: unknown) => fetch(
          `http://127.0.0.1:${port}/api/sessions/${target}/artifacts/screenshots`, {
            method: "POST", signal: AbortSignal.timeout(3000), headers: {
              authorization: `Bearer token-${mode}-child`,
              [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: `${mode}-child`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });
        for (const target of [mode, `${mode}-grandchild`, other, "missing"]) {
          assert.equal((await childAs(target, attachBody)).status, 404,
            `a session credential cannot attach to ${target}: not an ancestor, a descendant, a stranger, or nothing`);
        }
        assert.equal((await request(mode, "artifacts/screenshots", attachBody)).status, 401,
          "an Orchestrator credential reviews evidence; the attach route is not on its allowlist");
        const repeated = await childRequest("artifacts/screenshots", {
          ...attachBody, kind: "patch", encoding: "utf8", sessionId: mode,
        });
        assert.equal(repeated.status, 200,
          "kind, encoding, and session in the body are ignored, so this is the same attachment again");
        assert.equal((await repeated.json() as { artifactId: string }).artifactId, artifact.artifactId,
          "a retry returns the artifact it already made instead of a duplicate");
        assert.equal((await childRequest("artifacts/screenshots", {
          ...attachBody, data: Buffer.from("not an image").toString("base64"),
        })).status, 400, "content that does not match its claimed type is rejected");
        assert.equal((await childRequest("artifacts/screenshots", { ...attachBody, mimeType: "image/svg+xml" })).status, 400);
        assert.equal((await childRequest("artifacts/screenshots", { name: "after.png" })).status, 400);
        assert.equal((await humanRequest("artifacts/screenshots", attachBody)).status, 201,
          "a human who can see the session may attach to it");
        await settleStatus(`${mode}-child`, "idle");
        assert.equal((await request(mode, "orchestrator-campaign/verify-child", {
          childSessionId: `${mode}-child`, reportEventSeq: childReportSeq, followUpsAccounted: true,
        })).status, 409, "an unresolved typed decision prevents child verification");
        assert.equal((await childRequest(`workflow-decisions/${created.occurrenceId}`, undefined, "GET")).status, 200);
        assert.equal((await request(`${mode}-child`, `workflow-decisions/${created.occurrenceId}/consume`, {
          resourceSnapshot: snapshot,
        })).status, 403, "an ancestor credential cannot pose as the consuming child");
        const typedRequests = await request(mode, "descendant-requests", undefined, "GET");
        assert.equal(typedRequests.status, 200);
        assert.equal(((await typedRequests.json() as { requests: Array<{ occurrenceId: string }> }).requests)
          .some((candidate) => candidate.occurrenceId === created.occurrenceId), true,
        "the controlling Orchestrator sees only its delegated typed request");
        assert.equal((await request(mode, "descendant-requests/resolve", {
          sessionId: `${mode}-child`, occurrenceId: created.occurrenceId,
          resolution: { action: "resolve_workflow_decision", outcome: "approve", selectedOptionId: "safe" },
        })).status, 200, "the assigned Orchestrator can resolve the typed category");
        assert.equal((await childRequest(`workflow-decisions/${created.occurrenceId}/consume`, {
          resourceSnapshot: snapshot,
        })).status, 200, "the matching child consumes immediately before the exact action");
        assert.equal((await childRequest(`workflow-decisions/${created.occurrenceId}/consume`, {
          resourceSnapshot: snapshot,
        })).status, 409, "the grant cannot be replayed");

        assert.equal((await humanRequest("parent-control-policy", { expectedRevision: 1, decisions: {
          implementation_question: "human",
          pr_merge: "human",
          merged_branch_deletion: "human",
          follow_up_issue_publication: "human",
          ui_evidence_approval: "human",
          review_round_extension: "human",
        } })).status, 200, "the owning human can take back a typed category");
        const humanCreatedResponse = await childRequest("workflow-decisions", {
          requestId: "implementation-human", resourceKey: "implementation:human", resourceSnapshot: snapshot,
        });
        assert.equal(humanCreatedResponse.status, 201);
        const humanCreated = await humanCreatedResponse.json() as { occurrenceId: string };
        const agentOwnedOnly = await request(mode, "descendant-requests", undefined, "GET");
        assert.equal(((await agentOwnedOnly.json() as { requests: Array<{ occurrenceId: string }> }).requests)
          .some((candidate) => candidate.occurrenceId === humanCreated.occurrenceId), false,
        "agent credentials cannot inspect human-owned typed requests");
        const humanInbox = await humanGet("descendant-requests");
        assert.equal(humanInbox.status, 200);
        assert.deepEqual((await humanInbox.json() as {
          requests: Array<{ occurrenceId: string; responseOwner: string }>;
        }).requests.filter((candidate) => candidate.occurrenceId === humanCreated.occurrenceId)
          .map(({ occurrenceId, responseOwner }) => ({ occurrenceId, responseOwner })), [{
          occurrenceId: humanCreated.occurrenceId,
          responseOwner: "human",
        }], "the authorized human sees the exact human-owned typed request in the parent inbox");
        const humanResolution = await fetch(
          `http://127.0.0.1:${port}/api/sessions/${mode}-child/approve`, {
            method: "POST", signal: AbortSignal.timeout(3000),
            headers: { authorization: `Bearer device-${ownerId}`, "content-type": "application/json" },
            body: JSON.stringify({ requestId: humanCreated.occurrenceId, optionId: "safe" }),
          });
        assert.equal(humanResolution.status, 200);
        assert.equal((await childRequest(`workflow-decisions/${humanCreated.occurrenceId}/consume`, {
          resourceSnapshot: snapshot,
        })).status, 200, "the child consumes the human-owned approval through the same exact snapshot");
        // #1329: a signed evidence link is a credential, and an agent's reads go into its transcript.
        // The link is made up and nothing fetches it.
        const signedLink = "https://evidence.example/shot.png?X-Amz-Date=20260102T110000Z&X-Amz-Signature=made-up-secret";
        const evidenceResponse = await childRequest("workflow-decisions", {
          requestId: "signed-evidence", resourceKey: "signed-evidence",
          resourceSnapshot: { category: "ui_evidence_approval",
            evidence: [{ evidenceId: "shot", uri: signedLink, sha256: "a".repeat(64) }] },
        });
        assert.equal(evidenceResponse.status, 201);
        const evidence = await evidenceResponse.json() as { occurrenceId: string; resourceDigest: string };
        const evidencePath = `workflow-decisions/${evidence.occurrenceId}`;
        const ownRead = await (await childRequest(evidencePath, undefined, "GET")).text();
        assert.ok(ownRead.includes(signedLink), "the requester reads its exact snapshot, which it must consume unchanged");
        for (const operation of [evidencePath, "workflow-decisions", ""]) {
          const response = await request(`${mode}-child`, operation, undefined, "GET");
          assert.equal(response.status, 200, operation);
          const read = await response.text();
          assert.ok(read.includes(evidence.occurrenceId) && read.includes(evidence.resourceDigest), `${operation}: ${read}`);
          assert.doesNotMatch(read, /made-up-secret|X-Amz/u, operation);
          assert.ok(read.includes("https://evidence.example/shot.png?[redacted]") && read.includes('"uriRedacted":true'), read);
        }
        const personRead = await fetch(`http://127.0.0.1:${port}/api/sessions/${mode}-child`, {
          signal: AbortSignal.timeout(3000), headers: { authorization: `Bearer device-${ownerId}` } });
        assert.ok((await personRead.text()).includes(signedLink), "a person still gets the link they open");
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/sessions/${mode}-child/approve`, {
          method: "POST", signal: AbortSignal.timeout(3000),
          headers: { authorization: `Bearer device-${ownerId}`, "content-type": "application/json" },
          body: JSON.stringify({ requestId: evidence.occurrenceId, optionId: "deny" }),
        })).status, 200);
        await settleStatus(`${mode}-grandchild`, "idle");
        await settleStatus(`${mode}-child`, "idle");
        assert.equal((await request(mode, "orchestrator-campaign/verify-child", {
          childSessionId: `${mode}-child`, reportEventSeq: childReportSeq, followUpsAccounted: true,
        })).status, 409, "an unfinished nested child prevents its parent from being verified");
        assert.equal((await request(mode, "orchestrator-campaign/verify-child", {
          childSessionId: `${mode}-grandchild`, reportEventSeq: grandchildReportSeq, followUpsAccounted: true,
        })).status, 200, "a nested child can be verified before its parent report");
        assert.equal((await request(mode, "orchestrator-campaign/verify-child", {
          childSessionId: `${mode}-child`, reportEventSeq: childReportSeq, followUpsAccounted: true,
        })).status, 200, "a verified retained descendant permits its parent report to be verified");
        assert.equal((await humanRequest("descendant-requests/resolve", {
          sessionId: `${mode}-child`, occurrenceId: "request", resolution: { action: "dismiss" },
        })).status, 403, "human credentials cannot use the parent-agent resolution route");
        const evidenceCoordinate = { sessionId: `${mode}-child`, occurrenceId: "workflow_missing", evidenceId: "after" };
        assert.equal((await humanRequest("descendant-requests/review-ui-evidence", evidenceCoordinate)).status, 403,
          "human credentials read evidence through the artifact routes, not the Orchestrator delivery route");
        assert.equal((await request(`${mode}-child`, "descendant-requests/review-ui-evidence", evidenceCoordinate)).status, 403,
          "an orchestrator credential cannot read evidence as its descendant");
        assert.equal((await request(mode, "descendant-requests/review-ui-evidence", evidenceCoordinate)).status, 404,
          "evidence is delivered only for an exact pending decision this Orchestrator controls");
        assert.equal((await request(mode, "descendant-requests/review-ui-evidence", {
          ...evidenceCoordinate, evidenceId: "",
        })).status, 400);
        const acknowledgement = { receiptId: "uireceipt_missing", sha256: "a".repeat(64) };
        assert.equal((await humanRequest("descendant-requests/review-ui-evidence/acknowledge", acknowledgement)).status, 403);
        assert.equal((await request(mode, "descendant-requests/review-ui-evidence/acknowledge", acknowledgement)).status, 409,
          "an unknown receipt acknowledges nothing");
        assert.equal((await request(mode, "descendant-requests/review-ui-evidence/acknowledge", {
          ...acknowledgement, sha256: "not-a-digest",
        })).status, 400);
        assert.equal((await request(`${mode}-child`, "descendant-requests", undefined, "GET")).status, 404,
          "an orchestrator credential cannot pose as its descendant");
        assert.equal((await request(mode, "descendant-requests", undefined, "GET")).status, 200,
          "the matching orchestrator credential can inspect its own descendants");
        for (const body of [
          { sessionId: `${mode}-child`, occurrenceId: "bad\nid", resolution: { action: "dismiss" } },
          { sessionId: `${mode}-child`, occurrenceId: "request", resolution: [] },
          { sessionId: `${mode}-child`, occurrenceId: "request", resolution: { action: "answer", answers: [] } },
          { sessionId: `${mode}-child`, occurrenceId: "request", resolution: { action: "approve", optionId: "" } },
        ]) {
          assert.equal((await request(mode, "descendant-requests/resolve", body)).status, 400,
            "malformed Parent Control coordinates and resolutions fail closed");
        }
      }
      for (const target of [mode, other, `${other}-child`, `${mode}-hidden`, "missing"]) {
        for (const operation of ["prompt", "stop", "archive"]) {
          assert.equal((await request(target, operation, { text: "test", archived: true })).status, 404, `${mode} ${operation} ${target}`);
        }
      }
      assert.equal((await request(other, "", undefined, "GET")).status, 200, "authorized reads remain available");
      const target = `${mode}-grandchild`;
      assert.notEqual((await request(target, "prompt", { text: "test" })).status, 404, "grandchild reaches normal admission checks");
      assert.ok((await request(target, "stop", {})).ok);
      assert.equal((await request(target, "archive", { archived: false })).status, 403);
      assert.equal((await request(target, "archive", {})).status, 400);
      const archived = await request(target, "archive", { archived: true });
      assert.equal(archived.status, 202, "archive waits for the preceding Stop to settle");
      assert.equal((await archived.json() as { archived: boolean }).archived, false);
      assert.equal((await request(target, "", undefined, "GET")).status, 200, "archive retains the session");
      const idleArchive = await request(`${mode}-child`, "archive", { archived: true });
      assert.equal(idleArchive.status, mode === "orchestrator" ? 202 : 200);
      assert.equal((await idleArchive.json() as { archived: boolean }).archived, mode !== "orchestrator");
      const ownWorktree = await request(mode, "worktrees", { branch: "fix/self" });
      assert.equal(ownWorktree.status, mode === "orchestrator" ? 403 : 409,
        "strict Orchestrators are refused by immutable policy while ordinary self-worktrees reach runner admission");
      const childWorktree = await request(`${mode}-child`, "worktrees", {});
      assert.equal(childWorktree.status, mode === "normal" ? 404 : 400);
    }
  } finally {
    liveDb?.close();
    await cp?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
