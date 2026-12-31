import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { transportRunnerEnvironment } from "../../runner/src/fixtures/transport-runner-environment.js";
import { makeManagedBoxRunnerCredentialIssuer } from "./runner-credentials.js";
import { setImmediate as turn } from "node:timers/promises";
import {
  PROTOCOL_VERSION, type ControlPlaneToRunner, type RunnerToControlPlane, type SessionEventPayload, type SessionSnapshot,
} from "@wollipog/protocol";
import { SessionStore, type SessionMeta } from "../../runner/src/session-store.js";
import { SessionManager } from "../../runner/src/session-manager.js";
import { MAX_OUTBOX, Outbox } from "../../runner/src/outbox.js";
import { replayReconnectNotices, saveReconnectNotice } from "../../runner/src/reconnect-messages.js";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import { SessionsService } from "./sessions.js";
import { pushDecision } from "./push-decision.js";

const base: SessionSnapshot = {
  id: "one", workspaceId: "ws", agentId: "claude", title: "Offline", status: "running",
  driver: "claude-code", useWorktree: false, worktreePath: null, config: { maxToolCalls: 100 }, preview: null,
  pendingApproval: null, tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: 1, updatedAt: 2,
};
const ask = { requestId: "provider-id", occurrenceId: "request_1", title: "May I?",
  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }] };

function fixture(protocol = PROTOCOL_VERSION) {
  const db = ControlPlaneDb.open(":memory:");
  db.createBox({ boxId: "box", runnerId: "r", sshTarget: "fixture", sshPort: 22, runnerDataDir: "fixture",
    workspaces: [], autoReconnect: true, now: 1 });
  db.bindBackgroundService("box", { port: 22, sha256: "a".repeat(64), credentialId: "fixture" });
  db.registerRunner({ runnerId: "r", hostname: "test", os: "linux", version: "test", workspaces: [], agents: [] }, 1, protocol);
  const hub = new Hub(db);
  const pushes: string[] = [];
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} }, (prev, next) => {
    const push = pushDecision(prev, next);
    if (push) pushes.push(push.title);
  });
  return { db, hub, svc, pushes };
}

test("answer the first visible registration approval before agents_updated, including a lost reply and provider id reuse", t => {
  const { db, hub, svc, pushes } = fixture();
  t.after(() => db.close());
  const messages: ControlPlaneToRunner[] = [];
  const connect = () => hub.attachRunner("r", { send(data: string) { messages.push(JSON.parse(data)); } }, PROTOCOL_VERSION);
  connect();
  svc.hydrateRunnerSessions("r", [base]);
  const waiting = { ...base, status: "input_required" as const, pendingApproval: ask };
  svc.hydrateRunnerSessions("r", [waiting]);
  svc.hydrateRunnerSessions("r", [waiting]);
  assert.equal(pushes.length, 1);
  assert.equal(db.getRunner("r")?.agentsRefreshed, false);
  const result = svc.approve(base.id, ask.requestId, "allow");
  assert.equal(result.ok, true, result.error);
  svc.applySessionRuntimeUpdates("r", [waiting]);
  assert.equal(db.getSession(base.id)?.pendingApproval, null);
  assert.equal(db.getSession(base.id)?.status, "running");
  assert.equal(svc.approve(base.id, ask.requestId, "allow").status, 409);
  const sent = () => messages.filter(m => m.type === "resolve_permission");
  assert.equal(sent().length, 1);
  connect(); // The first answer never arrived. Only this exact occurrence can receive it.
  svc.hydrateRunnerSessions("r", [waiting]);
  assert.deepEqual(sent().map(m => m.occurrenceId), ["request_1", "request_1"]);
  assert.equal(pushes.length, 1);
  connect();
  const next = { ...waiting, pendingApproval: { ...ask, occurrenceId: "request_2" } };
  svc.hydrateRunnerSessions("r", [next]);
  svc.applySessionRuntimeUpdates("r", [next]);
  assert.equal(sent().length, 2);
  assert.equal(db.getSession(base.id)?.pendingApproval?.occurrenceId, "request_2");
  assert.equal(pushes.length, 2);
});

test("policy receipts and hook barriers take precedence over generic permission recovery", async t => {
  const { db, hub, svc, pushes } = fixture();
  t.after(() => db.close());
  const sent: ControlPlaneToRunner[] = [];
  hub.attachRunner("r", { send(data: string) { sent.push(JSON.parse(data)); } }, PROTOCOL_VERSION);
  const sessions = ["hook", "deny", "human", "allow", "early"].map(id => ({ ...base, id }));
  svc.hydrateRunnerSessions("r", sessions);
  const inventory = sessions.map(s => ({ ...s, status: "input_required" as const, pendingApproval: {
    ...ask, occurrenceId: "request_" + s.id, context: { toolName: s.id },
  } }));
  for (const effect of ["ask", "allow", "deny"] as const) {
    assert.ok(svc.upsertGovernancePolicy({ policyId: effect, name: effect, priority: 10,
      enabled: true, effect, scope: { toolName: effect === "ask" ? "human" : effect },
      ...(effect === "ask" ? { conditions: { humanRequired: true } } : {}) }).ok);
  }
  const early = inventory[4]!;
  svc.applySessionRuntimeUpdate("r", early);
  svc.applySessionRuntimeUpdate("r", inventory[0]!);
  assert.ok(svc.approve("hook", ask.requestId, "allow").ok);
  // Lose the previous answer, then receive an unrelated HTTP answer on the new socket.
  sent.length = 0;
  pushes.length = 0;
  const priorAnswers = svc.pendingBackgroundAnswers("r");
  assert.ok(svc.approve("early", ask.requestId, "allow").ok);
  const receipt = { id: "b".repeat(64), sessionId: "hook", kind: "policy_hook" as const,
    outcome: "asked" as const, toolName: "Read", policyId: "original", requestId: "hook_" + "a".repeat(32),
    fingerprint: "c".repeat(64), timestamp: Date.now() };
  for (let i = 0; i < 2; i++) {
    assert.ok(svc.replayDisconnectedDecision("r", receipt, true));
    if (i === 0) {
      assert.ok(await svc.hydrateRunnerSessionsCooperatively("r", inventory, { isCurrent: () => true, priorAnswers }));
      svc.applySessionRuntimeUpdates("r", inventory);
    } else {
      // The provider has now acted on the replies. Only the two unanswered
      // permissions and the control-plane hook card remain across another rejoin.
      const current = inventory.map(s => ["human", "allow"].includes(s.id) ? s : { ...base, id: s.id });
      svc.hydrateRunnerSessions("r", current);
      svc.applySessionRuntimeUpdates("r", current);
    }
    assert.equal(db.getSession("hook")?.pendingApproval?.requestId, receipt.requestId);
    assert.equal(db.getSession("deny")?.pendingApproval, null);
    assert.equal(db.getSession("human")?.pendingApproval?.humanRequired, true);
    assert.equal(db.getSession("human")?.pendingApproval?.governancePolicyId, "ask");
    assert.equal(db.getSession("allow")?.pendingApproval?.occurrenceId, "request_allow");
    assert.equal(db.getSession("early")?.pendingApproval, null);
    assert.equal(pushes.length, 3);
    assert.equal(svc.governanceAudit("hook").filter(row => row.auditId.startsWith("disconnected_")).length, 1);
    assert.deepEqual(sent.filter(m => m.type === "resolve_permission").map(m => [m.occurrenceId, m.optionId]),
      [["request_early", "allow"], ["request_hook", null], ["request_deny", null]]);
  }
});

test("the registration socket applies hook receipts before restoring permissions, only on opted-in v455 peers",
  { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "policy-fence-"));
  const database = join(dir, "plane.db");
  let cp: Awaited<ReturnType<typeof startControlPlaneProcess>> | undefined;
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.close();
    await cp?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = ControlPlaneDb.open(database);
  const peers = ["background", "older", "lifecycle", "ordinary"].map(runnerId => {
    const runner = { runnerId, hostname: "test", os: "linux" as const, version: "test", workspaces: [], agents: [] };
    const protocolVersion = runnerId === "older" ? 452 : runnerId === "lifecycle" ? 454 : PROTOCOL_VERSION;
    const { token, credential } = makeManagedBoxRunnerCredentialIssuer(db)(runnerId);
    db.createBox({ boxId: runnerId, runnerId, sshTarget: "fixture.invalid", sshPort: 22,
      runnerDataDir: "fixture", workspaces: [], autoReconnect: false, now: Date.now() });
    if (runnerId !== "ordinary") db.bindBackgroundService(runnerId, {
      port: 22, sha256: "a".repeat(64), credentialId: credential.credentialId,
    });
    db.registerRunner(runner, Date.now(), protocolVersion);
    // The runner can start another queued turn while the control plane still remembers idle.
    db.createSessionFromSnapshot({ ...base, status: "idle", id: runnerId }, runnerId, Date.now());
    return { runner, protocolVersion, token };
  });
  db.close();
  cp = await startControlPlaneProcess({ cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: { ...transportRunnerEnvironment(dir), CONTROL_PLANE_DB: database } });
  for (const peer of peers) {
    const id = peer.runner.runnerId;
    const socket = new WebSocket("ws://127.0.0.1:" + cp.port + "/runner");
    sockets.push(socket);
    const received: ControlPlaneToRunner[] = [];
    socket.addEventListener("message", e => received.push(JSON.parse(String(e.data))));
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("runner connection failed")), { once: true });
    });
    const send = (message: RunnerToControlPlane) => socket.send(JSON.stringify(message));
    const wait = async (type: ControlPlaneToRunner["type"]) => {
      for (let i = 0; i < 300; i++) {
        const message = received.find(m => m.type === type);
        if (message) return message;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail(id + " missing " + type + " in " + received.map(m => m.type).join(","));
    };
    send({ type: "register", ...peer,
      sessionSnapshots: [{ ...base, id, status: "input_required", pendingApproval: ask }] });
    const reply = await wait("registered");
    assert.ok(reply.type === "registered");
    assert.equal(!!reply.backgroundSessionCatchUp, id === "background");
    assert.equal(!!reply.backgroundApprovalSnapshots, id !== "ordinary");
    if (id === "background") {
      send({ type: "disconnected_policy_decision", waiting: true, decision: {
        id: "a".repeat(64), sessionId: id, requestId: "hook_" + "a".repeat(32), kind: "policy_hook",
        policyId: "read", outcome: "asked", timestamp: Date.now(), fingerprint: "b".repeat(64),
      } });
      await wait("disconnected_policy_ack");
      assert.ok(!received.some(m => m.type === "resolve_permission"));
      send({ type: "background_policy_replay_complete" });
      send({ type: "background_policy_replay_complete" });
    }
    send({ type: "runner_processing_barrier", barrierId: 1 });
    await wait("runner_processing_ack");
    const answers = received.filter(m => m.type === "resolve_permission");
    assert.deepEqual(answers.map(m => [m.occurrenceId, m.optionId]), id === "background" ? [[ask.occurrenceId, null]] : []);
  }
});

test("delete and stop issued before link loss win over the returning live inventory", t => {
  const { db, hub, svc } = fixture();
  t.after(() => db.close());
  const messages: ControlPlaneToRunner[] = [];
  const socket = { send(data: string) { messages.push(JSON.parse(data)); } };
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  const inventory = [base, { ...base, id: "two" }];
  svc.hydrateRunnerSessions("r", inventory);
  assert.ok(svc.stop("one").ok);
  assert.ok(svc.delete("two").ok);
  hub.detachRunner("r", socket);
  messages.length = 0;
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  svc.hydrateRunnerSessions("r", inventory);
  svc.applySessionRuntimeUpdates("r", inventory);
  assert.equal(db.getSession("one")?.status, "stopped");
  assert.equal(db.getSession("two"), null);
  assert.ok(messages.some(m => m.type === "delete_session" && m.sessionId === "two"));
  assert.ok(messages.some(m => m.type === "stop_session" && m.sessionId === "one"));
});

test("a submitted answer survives an in-flight question snapshot without re-exposing the form", t => {
  const { db, hub, svc } = fixture();
  t.after(() => db.close());
  const messages: ControlPlaneToRunner[] = [];
  hub.attachRunner("r", { send(data: string) { messages.push(JSON.parse(data)); } }, PROTOCOL_VERSION);
  const pending = { ...ask, kind: "question" as const, options: [],
    questions: [{ id: "q", header: "Choice", question: "Pick", options: [{ label: "Yes" }] }] };
  const waiting = { ...base, status: "input_required" as const, pendingApproval: pending };
  svc.hydrateRunnerSessions("r", [waiting]);
  const result = svc.answerQuestion(base.id, ask.requestId, { q: "Yes" }, undefined, "submit");
  assert.ok(result.ok, result.error);
  svc.applySessionRuntimeUpdates("r", [waiting]);
  assert.equal(db.getSession(base.id)?.pendingApproval, null);
  assert.equal(messages.filter(m => m.type === "answer_question").length, 1);
});

test("an offline automation does not start a turn or alert on the unchanged idle inventory", t => {
  const { db, hub, svc, pushes } = fixture();
  t.after(() => db.close());
  const socket = { send() {} };
  const idle = { ...base, status: "idle" as const };
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  svc.hydrateRunnerSessions("r", [idle]);
  hub.detachRunner("r", socket);
  let staged = 0;
  const result = svc.prompt(base.id, "scheduled", [], undefined, undefined, {
    stage(plan) { staged += plan.commands.length; },
    activate() {},
  });
  assert.ok(result.ok, result.error);
  assert.equal(staged, 1);
  assert.equal(db.getSession(base.id)?.status, "idle");
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  svc.hydrateRunnerSessions("r", [idle]);
  svc.applySessionRuntimeUpdates("r", [idle]);
  assert.deepEqual(pushes, []);
});

test("a person and another session can each send one prompt across two reconnects", async t => {
  const { db, hub, svc } = fixture();
  t.after(() => db.close());
  const sent: ControlPlaneToRunner[] = [];
  const socket = { send(data: string) { sent.push(JSON.parse(data)); } };
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  svc.hydrateRunnerSessions("r", [base]);
  hub.detachRunner("r", socket);
  const user = svc.promptFromUser(db.localIdentityContext().userId, base.id, "first");
  const peer = await svc.promptOrSteer(base.id, "second");
  assert.ok(user.ok, user.error);
  assert.ok(peer.ok, peer.error);
  const commands = () => sent.filter(m => m.type === "durable_session_command");
  assert.equal(commands().length, 0);
  const now = Date.now();
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  assert.equal(svc.retryDuePrompts(now, "r"), 2);
  for (let index = 0; index < 2; index++) {
    const message = commands()[index]!;
    assert.ok(message && message.command.type === "prompt_session");
    assert.equal(message.command.text, index === 0 ? "first" : "second");
    assert.ok(svc.onDurablePromptReceipt("r", { type: "durable_session_command_update",
      commandId: message.commandId, sessionId: base.id, state: "completed", revision: 3 }));
  }
  hub.detachRunner("r", socket);
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  svc.retryDuePrompts(now + 60_000, "r");
  assert.equal(commands().length, 2);
  assert.equal(new Set(commands().map(m => m.commandId)).size, 2);
});

test("pre-catch-up runner keeps the ordinary permission wire", t => {
  const { hub, svc, db } = fixture(450);
  t.after(() => db.close());
  const sent: ControlPlaneToRunner[] = [];
  hub.attachRunner("r", { send(data: string) { sent.push(JSON.parse(data)); } }, 450);
  svc.hydrateRunnerSessions("r", [{ ...base, status: "input_required", pendingApproval: ask }]);
  assert.ok(svc.approve(base.id, ask.requestId, "allow").ok);
  const permission = sent.find(m => m.type === "resolve_permission");
  assert.ok(permission && !("occurrenceId" in permission));
});

test("recovered permission policy uses the active turn and new cost even after a provisional stop", t => {
  const { db, hub, svc } = fixture();
  t.after(() => db.close());
  const sent: ControlPlaneToRunner[] = [];
  hub.attachRunner("r", { send(data: string) { sent.push(JSON.parse(data)); } }, PROTOCOL_VERSION);
  for (const effect of ["ask", "deny"] as const) {
    assert.ok(svc.upsertGovernancePolicy({ policyId: effect, name: effect, priority: 10,
      enabled: true, effect, scope: { toolName: effect },
      conditions: { minCostUsd: 5, statuses: ["running"], ...(effect === "ask" ? { humanRequired: true } : {}) } }).ok);
  }
  const cached = ["ask", "deny"].map(id => ({ ...base, id, status: "idle" as const, costUsd: 1 }));
  svc.hydrateRunnerSessions("r", cached);
  const waiting = cached.map(s => ({ ...s, costUsd: 6, status: "input_required" as const,
    pendingApproval: { ...ask, occurrenceId: "request_" + s.id, context: { toolName: s.id } } }));
  svc.applySessionRuntimeUpdates("r", [waiting[1]!]);
  assert.equal(db.getSession("deny")?.pendingApproval, null);
  assert.deepEqual(sent.filter(m => m.type === "resolve_permission").map(m => m.optionId), [null]);
  svc.failRunnerSessions("r");
  assert.equal(db.getSession("ask")?.status, "stopped");
  svc.hydrateRunnerSessions("r", [waiting[0]!, cached[1]!]);
  svc.applySessionRuntimeUpdates("r", [waiting[0]!]);
  const card = db.getSession("ask")?.pendingApproval;
  assert.equal(card?.governancePolicyId, "ask");
  assert.equal(card?.humanRequired, true);
});

test("count rules and live requests wait for unread pages without reviving resolved occurrences", async t => {
  const { db, hub, svc, pushes } = fixture();
  t.after(() => db.close());
  const sent: ControlPlaneToRunner[] = [];
  const prefix = Array.from({ length: 401 }, (_, i): SessionEventPayload =>
    ({ kind: "tool_call", toolCallId: String(i), title: "Read", status: "completed" }));
  const permission = { kind: "permission_request", ...ask, context: { toolName: "Read" } } as const;
  const question = { kind: "question_request" as const, requestId: "question", occurrenceId: "q1",
    questions: [{ id: "q", header: "Choice", question: "Pick", options: [{ label: "Yes" }] }] };
  const events: Record<string, SessionEventPayload[]> = {
    inventory: [...prefix, permission], denied: [...prefix, { ...permission, context: { toolName: "Write" } }],
    live: [...prefix], question: [...prefix], replaced: [...prefix], resolved: [...prefix], allowed: [...prefix],
  };
  const socket = { send(data: string) {
    const message = JSON.parse(data) as ControlPlaneToRunner;
    sent.push(message);
    if (message.type !== "session_history_page") return;
    const { afterSeq, requestId, sessionId, limit } = message;
    const throughSeq = message.throughSeq ?? events[sessionId]!.length;
    const page = events[sessionId]!.slice(afterSeq, Math.min(throughSeq, afterSeq + limit))
      .map((payload, i) => ({ seq: afterSeq + i + 1, ts: afterSeq + i + 10, payload }));
    setImmediate(() => hub.resolveRunnerRequest({ type: "session_history_page_result", requestId, sessionId,
      ok: true, events: page, page: { logEpoch: 1, throughSeq, nextAfterSeq: afterSeq + page.length,
        hasMore: afterSeq + page.length < throughSeq } }, "r"));
  } };
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  for (const effect of ["ask", "deny", "allow"] as const) {
    assert.ok(svc.upsertGovernancePolicy({ policyId: effect, name: effect, priority: 10,
      enabled: true, effect, scope: { toolName: effect === "ask" ? "Read" : effect === "deny" ? "Write" : "List" },
      conditions: { minToolCalls: 400, ...(effect === "ask" ? { humanRequired: true } : {}) } }).ok);
  }
  const sessions = Object.keys(events).map(id => ({ ...base, id, config: {}, historyEpoch: 1 }));
  svc.hydrateRunnerSessions("r", sessions);
  const inventory = sessions.map((s): SessionSnapshot => {
    const last = events[s.id]!.at(-1)!;
    return { ...s, seq: events[s.id]!.length, ...(last.kind === "permission_request" ?
      { status: "input_required", pendingApproval: { ...ask, context: last.context } } : {}) };
  });
  svc.hydrateRunnerSessions("r", inventory.map(s => ({ ...s, seq: 0, historyEpoch: undefined })));
  assert.equal(db.getSession("inventory")?.pendingApproval, null);
  svc.applySessionRuntimeUpdates("r", inventory);
  await turn();
  const firstPage = sent.find(m => m.type === "session_history_page");
  assert.equal(firstPage?.throughSeq, inventory[0]!.seq);
  for (const id of ["inventory", "denied"]) assert.equal(db.getSession(id)?.pendingApproval, null);
  for (const id of ["live", "question", "resolved", "replaced", "allowed"]) {
    const payload = id === "question" || id === "resolved" ? question :
      id === "allowed" ? { ...permission, context: { toolName: "List" } } : permission;
    const tail = events[id]!.push(payload);
    svc.onSessionEvent(id, payload, tail, 500, "r");
    if (id === "resolved") {
      const resolution = { kind: "question_resolved" as const, requestId: "question", occurrenceId: "q1", answered: false };
      svc.onSessionEvent(id, resolution, events[id]!.push(resolution), 501, "r");
    }
    if (id === "replaced") svc.applySessionRuntimeUpdate("r", { ...base, id, historyEpoch: 1, seq: tail });
    if (id === "allowed") svc.applySessionRuntimeUpdate("r", { ...base, id, historyEpoch: 1, seq: tail,
      status: "input_required", pendingApproval: { ...ask, context: { toolName: "List" } } });
  }
  for (let pass = 0; pass < 2; pass++) {
    await Promise.all(sessions.map(s => svc.hydrateHistory(s.id, { force: true })));
    for (const id of ["inventory", "live"]) {
      const card = db.getSession(id)?.pendingApproval;
      assert.equal(card?.occurrenceId, ask.occurrenceId);
      assert.equal(card?.humanRequired, true);
      assert.equal(card?.governancePolicyId, "ask");
    }
    assert.equal(db.getSession("question")?.pendingApproval?.occurrenceId, "q1");
    for (const id of ["denied", "resolved", "replaced", "allowed"]) assert.equal(db.getSession(id)?.pendingApproval, null);
    assert.deepEqual(sent.filter(m => m.type === "resolve_permission").map(m => [m.sessionId, m.optionId]).sort(),
      [["allowed", "allow"], ["denied", null]]);
    assert.equal(pushes.length, 3);
  }
  // The old connection's history reply can still arrive after replacement.
  // Its live permission must not be answered through the new connection.
  const next = { ...permission, occurrenceId: "new", context: { toolName: "List" } };
  events.allowed!.push({ kind: "agent_message", text: "next turn" }, next);
  svc.onSessionEvent("allowed", next, events.allowed!.length, 600, "r");
  await turn();
  hub.attachRunner("r", { ...socket }, PROTOCOL_VERSION);
  await svc.hydrateHistory("allowed");
  assert.equal(db.getHydratedSeq("allowed"), events.allowed!.length);
  assert.equal(db.getSession("allowed")?.pendingApproval, null);
  assert.equal(sent.filter(m => m.type === "resolve_permission").length, 2);
});

test("a failed page retries automatically and a persistently unreadable count cannot allow a permission", async t => {
  for (const persistent of [false, true]) {
    const { db, hub, svc, pushes } = fixture();
    t.after(() => db.close());
    let attempts = 0;
    const answers: ControlPlaneToRunner[] = [];
    hub.attachRunner("r", { send(data: string) {
      const message = JSON.parse(data) as ControlPlaneToRunner;
      if (message.type === "resolve_permission") answers.push(message);
      if (message.type !== "session_history_page") return;
      const { requestId, sessionId } = message;
      const failed = ++attempts === 1 || persistent;
      setImmediate(() => hub.resolveRunnerRequest({ type: "session_history_page_result", requestId, sessionId,
        ...(failed ? { ok: false, code: "history_corrupt" as const } : { ok: true, events: [
          { seq: 1, ts: 10, payload: { kind: "tool_call" as const, toolCallId: "one", title: "Read", status: "completed" as const } },
          { seq: 2, ts: 11, payload: { kind: "permission_request" as const, ...ask } },
        ], page: { logEpoch: 1, throughSeq: 2, nextAfterSeq: 2, hasMore: false } }) }, "r"));
    } }, PROTOCOL_VERSION);
    assert.ok(svc.upsertGovernancePolicy({ policyId: "count", name: "Count", priority: 10, enabled: true,
      effect: "ask", scope: { toolName: "Read" }, conditions: { minToolCalls: 1, humanRequired: true } }).ok);
    svc.hydrateRunnerSessions("r", [base]);
    const waiting = { ...base, historyEpoch: 1, seq: 2, status: "input_required" as const,
      pendingApproval: { ...ask, context: { toolName: "Read" } } };
    svc.applySessionRuntimeUpdate("r", waiting);
    for (let i = 0; i < 30 && !pushes.length; i++) await turn();
    assert.equal(attempts, 2);
    const card = db.getSession(base.id)?.pendingApproval;
    assert.equal(card?.humanRequired, true);
    assert.equal(card?.occurrenceId, ask.occurrenceId);
    assert.equal(db.getSession(base.id)?.status, "input_required");
    assert.equal(pushes.length, 1);
    if (persistent) {
      assert.match(card!.title, /history/i);
      svc.applySessionRuntimeUpdate("r", waiting);
      assert.equal(svc.approve(base.id, ask.requestId, "allow").ok, false);
      assert.equal(answers.length, 0);
      assert.deepEqual(card!.options.map(o => o.name), ["Dismiss"]);
      assert.equal(svc.approve(base.id, ask.requestId, card!.options[0]!.optionId).ok, true);
      await svc.hydrateHistory(base.id);
      assert.equal(answers.length, 1);
      assert.deepEqual(answers.map(m => m.type === "resolve_permission" && m.optionId), [null]);
      svc.hydrateRunnerSessions("r", [waiting]);
      assert.deepEqual(answers.map(m => m.type === "resolve_permission" && m.optionId), [null, null]);
      assert.equal(db.getSession(base.id)?.pendingApproval, null);
      assert.equal(pushes.length, 1);
    } else assert.equal(card?.governancePolicyId, "count");
  }
});

test("a live permission keeps its choices unless a rule needs the unread usage", async t => {
  const { db, hub, svc, pushes } = fixture();
  t.after(() => db.close());
  let attempts = 0;
  hub.attachRunner("r", { send(data: string) {
    const message = JSON.parse(data) as ControlPlaneToRunner;
    if (message.type !== "session_history_page") return;
    attempts++;
    const { requestId, sessionId } = message;
    setImmediate(() => hub.resolveRunnerRequest({ type: "session_history_page_result", requestId, sessionId,
      ok: false, code: "history_corrupt" }, "r"));
  } }, PROTOCOL_VERSION);
  const cost = "cost";
  svc.hydrateRunnerSessions("r", [base.id, cost].map(id => ({ ...base, id, config: {}, historyEpoch: 1 })));
  svc.onSessionEvent(base.id, { ...ask, kind: "permission_request" }, 2, 11, "r");
  for (let i = 0; i < 30 && !pushes.length; i++) await turn();
  assert.equal(attempts, 2);
  assert.equal(pushes.length, 1);
  assert.deepEqual(db.getSession(base.id)?.pendingApproval?.options, ask.options);

  // An unseen charge may already have put this turn over the threshold.
  assert.ok(svc.upsertGovernancePolicy({ policyId: "cost", name: "Cost", priority: 10, enabled: true,
    effect: "deny", scope: { toolName: "Read" }, conditions: { minCostUsd: 1 } }).ok);
  svc.onSessionEvent(cost, { ...ask, kind: "permission_request", context: { toolName: "Read" } }, 2, 11, "r");
  for (let i = 0; i < 30 && pushes.length < 2; i++) await turn();
  assert.equal(attempts, 4);
  assert.equal(pushes.length, 2);
  assert.deepEqual(db.getSession(cost)?.pendingApproval?.options.map(o => o.name), ["Dismiss"]);
});

test("a forced read ahead of the live frame can neither create nor swallow the request", async t => {
  const { db, hub, svc, pushes } = fixture();
  t.after(() => db.close());
  const payload = { ...ask, kind: "permission_request" as const };
  hub.attachRunner("r", { send(data: string) {
    const message = JSON.parse(data) as ControlPlaneToRunner;
    if (message.type !== "session_history_page") return;
    const { requestId, sessionId } = message;
    setImmediate(() => hub.resolveRunnerRequest({ type: "session_history_page_result", requestId, sessionId,
      ok: true, events: [{ seq: 1, ts: 10, payload }],
      page: { logEpoch: 1, throughSeq: 1, nextAfterSeq: 1, hasMore: false } }, "r"));
  } }, PROTOCOL_VERSION);
  svc.hydrateRunnerSessions("r", [{ ...base, historyEpoch: 1 }]);
  await svc.hydrateHistory(base.id, { force: true });
  assert.equal(db.getHydratedSeq(base.id), 1);
  assert.equal(db.getSession(base.id)?.pendingApproval, null);
  // An earlier starting snapshot uses the per-session registration path.
  svc.hydrateRunnerSessions("r", [{ ...base, status: "starting", seq: 0, historyEpoch: undefined }]);
  svc.applySessionRuntimeUpdate("r", { ...base, historyEpoch: 1, seq: 0 });
  svc.onSessionEvent(base.id, payload, 1, 10, "r");
  assert.equal(db.getSession(base.id)?.pendingApproval?.occurrenceId, ask.occurrenceId);
  assert.ok(svc.approve(base.id, ask.requestId, "allow").ok);
  svc.onSessionEvent(base.id, payload, 1, 10, "r");
  assert.equal(db.getSession(base.id)?.pendingApproval, null);
  assert.equal(pushes.length, 1);
  assert.equal(db.listEvents(base.id).filter(e => e.payload.kind === "permission_request").length, 1);
});

test("negotiated history resumes after a mid-page disconnect and matches uninterrupted ingestion", async t => {
  const ids = ["one", "two", "three"];
  const events = [...Array.from({ length: 720 }, (_, i): SessionEventPayload => ({ kind: "agent_message", text: String(i) })),
    { kind: "tool_call", toolCallId: "read", title: "Read", status: "completed" },
    { kind: "token_usage", inputTokens: 201, outputTokens: 5, costUsd: 1.25 },
  ] satisfies SessionEventPayload[];
  const run = async (outage: boolean) => {
    const { db, hub, svc, pushes } = fixture();
    t.after(() => db.close());
    let interrupted = false;
    let pages = 0;
    const socket = { send(data: string) {
      const request = JSON.parse(data) as ControlPlaneToRunner;
      if (request.type !== "session_history_page") return;
      const { afterSeq, requestId, sessionId, limit } = request;
      pages++;
      setImmediate(() => {
        if (outage && afterSeq > 0 && !interrupted) {
          interrupted = true;
          hub.detachRunner("r", socket);
          return;
        }
        const page = events.slice(afterSeq, afterSeq + limit).map((payload, i) =>
          ({ seq: afterSeq + i + 1, ts: afterSeq + i + 10, payload }));
        hub.resolveRunnerRequest({ type: "session_history_page_result", requestId, sessionId, ok: true, events: page,
          page: { logEpoch: 1, throughSeq: events.length, nextAfterSeq: afterSeq + page.length,
            hasMore: afterSeq + page.length < events.length } }, "r");
      });
    } };
    hub.attachRunner("r", socket, PROTOCOL_VERSION);
    svc.hydrateRunnerSessions("r", ids.map(id => ({ ...base, id, historyEpoch: 1 })));
    const snapshots = ids.map((id, i): SessionSnapshot => ({
      ...base, id, title: "Result " + i, status: "idle", updatedAt: 500 + i, historyEpoch: 1, seq: events.length,
      tokensIn: 201, tokensOut: 5, costUsd: 1.25,
      worktrees: [{ id: "w", branch: "topic", path: "/repo/" + id, source: "created" }],
      backgroundJobs: [{ id: "job", runnerId: "r", workspaceId: "ws", launchType: "agent", parentTurnId: "t",
        registeredAt: 10, terminalStatus: "completed", terminalObservedAt: 100 }],
    }));
    if (!outage) {
      for (const id of ids) events.forEach((payload, i) => svc.onSessionEvent(id, payload, i + 1, i + 10, "r"));
      svc.applySessionRuntimeUpdates("r", snapshots);
    } else {
      const reconnect = () => {
        svc.hydrateRunnerSessions("r", snapshots.map(s => ({ ...s, seq: 0, historyEpoch: undefined })));
        svc.applySessionRuntimeUpdates("r", snapshots);
      };
      reconnect();
      for (let i = 0; i < 100 && !interrupted; i++) await turn();
      assert.ok(interrupted);
      assert.equal(db.getHydratedSeq("one"), 200);
      await Promise.all(ids.map(id => svc.hydrateHistory(id)));
      await turn();
      hub.attachRunner("r", socket, PROTOCOL_VERSION);
      reconnect();
      for (let i = 0; i < 300 && ids.some(id => db.getHydratedSeq(id) !== events.length); i++) await turn();
      const prior = pages;
      reconnect();
      await turn();
      assert.equal(pages, prior);
      assert.equal(pushes.length, ids.length);
    }
    return ids.map(id => {
      const view = db.getSession(id)!;
      assert.equal(db.getHydratedSeq(id), events.length);
      assert.equal(view.costUsd, 1.25);
      assert.equal(db.countToolCalls(id), 1);
      return { status: view.status, title: view.title, tokensIn: view.tokensIn, tokensOut: view.tokensOut,
        cost: view.costUsd, calls: db.countToolCalls(id), pending: view.pendingApproval, worktrees: view.worktrees,
        jobs: view.backgroundJobs?.map(({ lastObservedAt: _pollTime, ...job }) => job),
        transcript: db.listEvents(id).map(event => event.payload) };
    });
  };
  assert.deepEqual(await run(true), await run(false));
});

test("a budget crossed offline produces one input alert even when registration parks the card before the runner notice", t => {
  const { db, hub, svc, pushes } = fixture();
  t.after(() => db.close());
  const socket = { send() {} };
  const running = { ...base, config: { costBudgetUsd: 1 } };
  const idle = { ...running, status: "idle" as const, costUsd: 1.25 };
  hub.attachRunner("r", socket, PROTOCOL_VERSION);
  svc.hydrateRunnerSessions("r", [running]);
  db.updateSessionCostBudget(base.id, 1, Date.now());
  for (let attempt = 0; attempt < 2; attempt++) {
    hub.detachRunner("r", socket);
    hub.attachRunner("r", socket, PROTOCOL_VERSION);
    svc.hydrateRunnerSessions("r", [idle]);
    const parked = db.getSession(base.id)?.pendingApproval;
    assert.equal(parked?.kind, "cost_budget");
    svc.onGovernanceTripped("r", { type: "governance_tripped", sessionId: base.id,
      tripId: "cost", kind: "cost_budget", threshold: 1, observed: 1.25 });
    svc.applySessionRuntimeUpdates("r", [idle]);
    const session = db.getSession(base.id)!;
    assert.equal(session.status, "input_required");
    assert.equal(session.pendingApproval?.runnerGuardrail?.tripId, "cost");
    assert.equal(session.pendingApproval?.requestId, parked?.requestId);
    assert.deepEqual(pushes, ["Offline needs your input"]);
  }
});

test("one daily crossing parks both sessions and alerts the spender once, live or recovered", async t => {
  for (const mode of ["live", "recover", "sibling-first"] as const) {
    for (const status of ["idle", "running"] as const) {
      const { db, hub, svc, pushes } = fixture();
      t.after(() => db.close());
      const now = Date.now();
      const usage = { kind: "token_usage", inputTokens: 1, outputTokens: 1, costUsd: 2.5 } as const;
      const socket = { send(data: string) {
        const request = JSON.parse(data) as ControlPlaneToRunner;
        if (request.type !== "session_history_page") return;
        setImmediate(() => hub.resolveRunnerRequest({ type: "session_history_page_result", requestId: request.requestId,
          sessionId: request.sessionId, ok: true, events: [{ seq: 1, ts: now, payload: usage }],
          page: { logEpoch: 1, throughSeq: 1, nextAfterSeq: 1, hasMore: false } }, "r"));
      } };
      hub.attachRunner("r", socket, PROTOCOL_VERSION);
      const spender = { ...base, title: "Spender", config: {}, historyEpoch: 1, createdAt: now, updatedAt: now };
      const sibling = { ...spender, id: "two", title: "Sibling", status: "idle" as const };
      svc.hydrateRunnerSessions("r", [spender, sibling]);
      db.raw().prepare("UPDATE session_ownership SET owner_kind='user', owner_id='usr_local_owner'").run();
      db.setUsageDailyBudget("org_personal", 2, now);
      const crossed = { ...spender, costUsd: 2.5, seq: 1, tokensIn: 1, tokensOut: 1, status };
      const current = mode === "sibling-first" ? [sibling, crossed] : [crossed, sibling];
      const reconnect = async () => {
        hub.detachRunner("r", socket);
        hub.attachRunner("r", socket, PROTOCOL_VERSION);
        svc.hydrateRunnerSessions("r", current.map(s => ({ ...s, historyEpoch: undefined, seq: 0 })));
        svc.applySessionRuntimeUpdates("r", current);
        await svc.hydrateHistory(spender.id);
      };
      if (mode === "live") {
        svc.onSessionEvent(spender.id, usage, 1, now, "r");
        if (status === "idle") svc.onSessionStatus(spender.id, status);
      } else await reconnect();
      const check = () => {
        assert.deepEqual(pushes, ["Spender needs your input"], mode + " " + status);
        assert.equal(db.userCostTodayUsd("org_personal", "usr_local_owner", now), 2.5);
        for (const session of current) assert.equal(db.getSession(session.id)?.pendingApproval?.kind, "daily_budget");
      };
      check();
      await reconnect();
      check();
    }
  }
});

test("full background inventory matches live delivery after overflow, restart and repeated replay", async t => {
  const ids = ["one", "two", "three"];
  const payloads: SessionEventPayload[] = [
    ...Array.from({ length: 720 }, (_, i) => ({ kind: "agent_message" as const, text: "line-" + i })),
    { kind: "tool_call", toolCallId: "read", title: "Read", status: "completed" },
    { kind: "token_usage", inputTokens: 201, outputTokens: 5, costUsd: 1.25 },
  ];
  const run = async (mode: "live" | "offline" | "restart") => {
    const { db, hub, svc, pushes } = fixture();
    const root = mkdtempSync(join(tmpdir(), "ssh-parity-"));
    const directory = join(root, "sessions");
    let store = new SessionStore(directory);
    const diskBytes = () => readdirSync(directory, { recursive: true, encoding: "utf8" }).reduce((total, name) => {
      const file = statSync(join(directory, name));
      return total + (file.isFile() ? file.size : 0);
    }, 0);
    t.after(() => { db.close(); store.flushAll(); rmSync(root, { recursive: true, force: true }); });
    const manager = () => new SessionManager(() => {}, () => {}, store, "r", undefined, undefined, root);
    let runner = manager();
    const admitted = new Map<string, string>();
    let pages = 0, outstanding = 0;
    const socket = { send(data: string) {
      const request = JSON.parse(data) as ControlPlaneToRunner;
      if (request.type === "durable_session_command" && request.command.type === "prompt_session" &&
          request.command.sessionId === "one") {
        const { commandId, command } = request;
        assert.equal(admitted.get(commandId) ?? command.text, command.text);
        admitted.set(commandId, command.text);
        svc.onDurablePromptReceipt("r", { type: "durable_session_command_update", commandId,
          sessionId: "one", state: "queued", revision: 2 });
      }
      if (request.type !== "session_history_page") return;
      assert.equal(++outstanding, 1, "background sessions share a single page reader");
      pages++;
      setImmediate(() => {
        const { sessionId, requestId } = request;
        const page = store.readEventPageForProtocol(sessionId, request, PROTOCOL_VERSION);
        if (!page.ok) assert.fail(page.error);
        assert.ok(page.events.length <= 200);
        outstanding--;
        hub.resolveRunnerRequest({ type: "session_history_page_result", requestId, sessionId, ...page }, "r");
      });
    } };
    const metadata = (sessionId: string): SessionMeta => ({
      sessionId, workspaceId: "ws", agentId: "claude", title: "Result " + sessionId,
      driver: "claude-code", command: "fixture", args: [], context: { kind: "native" }, env: {},
      agentSessionId: null, repoPath: root, worktreePath: null, status: "running",
      config: sessionId === "two" ? { maxToolCalls: 1 } : {},
      tokensIn: 0, tokensOut: 0, costUsd: 0, pendingApproval: null, preview: null,
      seq: 0, createdAt: 1, updatedAt: 1,
    });
    for (const id of ids) store.create(metadata(id));
    hub.attachRunner("r", socket, PROTOCOL_VERSION);
    svc.hydrateRunnerSessions("r", runner.registrationSessionSnapshots());
    const current = () => ids.map(id => store.projectSnapshotForProtocol(runner.republishSessionSnapshot(id)!, PROTOCOL_VERSION));
    svc.applySessionRuntimeUpdates("r", current());
    // This review's continuation must remain held behind the limit card.
    const requesterSessionId = "two", headSha = "a".repeat(40);
    const pullRequest = { repository: "example/repo", number: 1 };
    db.reviewSessions.record({ reviewSessionId: "review", requesterSessionId, runnerId: "r",
      pullRequest, headSha, reviewer: "codex" }, 10);
    if (mode !== "live") hub.detachRunner("r", socket);

    // Keep the two admitted messages queued behind a busy turn. Only a receipt
    // can release their identities, even if the runner process is replaced.
    assert.ok(svc.promptFromUser(db.localIdentityContext().userId, "one", "first").ok);
    assert.ok((await svc.promptOrSteer("one", "second")).ok);
    const outbox = new Outbox<RunnerToControlPlane>();
    for (const id of ids) {
      for (const payload of payloads) {
        const event = store.appendEvent(id, payload)!;
        if (mode === "live") svc.onSessionEvent(id, event.payload, event.seq, event.ts, "r");
        else outbox.enqueue({ type: "session_event", sessionId: id, ...event });
      }
      store.patchMeta(id, { status: "idle", tokensIn: 201, tokensOut: 5, costUsd: 1.25,
        worktrees: [{ id: "work", branch: "topic", path: join(root, id), source: "attached" }],
        backgroundJobs: [{ id: "job-" + id, runnerId: "r", workspaceId: "ws", parentTurnId: "turn",
          launchType: "agent", registeredAt: 10, terminalStatus: "completed", terminalObservedAt: 100,
          context: { kind: "native" } }],
      });
    }
    // The crossing is waiting for a person after the turn settled. Unlike a
    // callback in an interrupted provider, this approval survives process exit.
    saveReconnectNotice(store, { type: "governance_tripped", sessionId: "two", tripId: "limit",
      kind: "max_tool_calls", threshold: 1, observed: 1 });
    const output = JSON.stringify({ schema_version: 2, reviewed_head: headSha, vote: "UPVOTE",
      summary: "Checked", findings: [], examined_changed_files: ["example.ts"], not_examined_changed_files: [],
      context_files_examined: [], commands_run: [], verification_requests: [] });
    store.create({ ...metadata("review"), status: "stopped", review: {
      requesterSessionId, pullRequest, headSha, harness: "codex", checkout: root, launchOwner: "fixture",
      update: { type: "review_session_update", sessionId: "review", state: "completed", output,
        round: { epoch: 1, round: 1, attempt: 1, mode: "full", baseSha: "b".repeat(40), scopeFiles: ["example.ts"] },
        verdict: { valid: true, consumed: true, effectiveVote: "UPVOTE", failureClass: null, validationErrors: [] } },
    } });
    store.flushAll();
    const beforeBytes = diskBytes();
    if (mode !== "live") {
      assert.equal(outbox.size, MAX_OUTBOX);
      outbox.drain();
      if (mode === "restart") {
        store = new SessionStore(directory);
        runner = manager();
        runner.reconcileStore(true);
      }
    }
    const inventory = () => {
      if (!hub.isRunnerOnline("r")) {
        hub.attachRunner("r", socket, PROTOCOL_VERSION);
        svc.hydrateRunnerSessions("r", runner.registrationSessionSnapshots());
      }
      for (const update of runner.reviewSessionUpdates()) svc.onReviewSessionUpdate("r", update);
      replayReconnectNotices(store.listSessions(), message => {
        if (message.type === "governance_tripped") svc.onGovernanceTripped("r", message);
      });
      svc.applySessionRuntimeUpdates("r", current());
      svc.retryDuePrompts(Date.now(), "r");
    };
    inventory();
    if (mode !== "live") {
      for (let i = 0; i < 100 && pages < 2; i++) await turn();
      assert.ok(pages >= 2 && ids.some(id => db.getHydratedSeq(id) < payloads.length));
    }
    // A dashboard action and both attention reads finish between pages. No
    // interactive transcript request can repair a missing background drain.
    const start = performance.now();
    assert.ok(svc.setTitle("three", "Renamed").ok);
    assert.equal(db.getSession("three")?.title, "Renamed");
    assert.equal(db.getSession("two")?.pendingApproval?.runnerGuardrail?.tripId, "limit");
    assert.equal(db.getSession("one")?.queued?.length, 2);
    const interactiveMs = performance.now() - start;
    if (mode !== "live") {
      assert.ok(ids.some(id => db.getHydratedSeq(id) < payloads.length));
    }
    const capture = () => {
      assert.equal(db.reviewSessions.heldContinuations(requesterSessionId).length, 1);
      assert.deepEqual([...admitted.values()], ["first", "second"]);
      const review = db.reviewSessions.view("review")!;
      assert.equal(review.verdict?.effectiveVote, "UPVOTE");
      assert.equal(review.output, output);
      assert.equal(db.reviewSessions.history(requesterSessionId, pullRequest).validRounds, 1);
      const sessions = ids.map(id => {
        const view = hub.withQueue(db.getSession(id)!);
        assert.equal(view.worktrees?.length, 1);
        assert.equal(view.backgroundJobs?.length, 1);
        assert.equal(view.costUsd, 1.25);
        assert.equal(db.countToolCalls(id), 1);
        assert.equal(db.getHydratedSeq(id), payloads.length);
        const transcript = db.listEvents(id).map(e => e.payload);
        assert.deepEqual(transcript, payloads);
        return { transcript, title: view.title, status: view.status, cost: view.costUsd,
          tokens: [view.tokensIn, view.tokensOut], calls: db.countToolCalls(id),
          approval: view.pendingApproval, queued: view.queued?.map(q => [q.text, q.durableDeliveryState]),
          jobs: view.backgroundJobs?.map(({ lastObservedAt: _time, ...job }) => job),
          worktrees: view.worktrees?.map(w => ({ ...w, path: w.path.slice(root.length) })) };
      });
      assert.deepEqual(sessions[0]!.queued, [["first", "queued"], ["second", "queued"]]);
      assert.equal(sessions[1]!.approval?.runnerGuardrail?.tripId, "limit");
      return { sessions, review: { output: review.output, state: review.state, verdict: review.verdict } };
    };
    for (let i = 0; i < 500 && ids.some(id => db.getHydratedSeq(id) < payloads.length); i++) await turn();
    await turn();
    const first = capture();
    const syncedBytes = diskBytes();
    assert.deepEqual([...pushes].sort(), ["Result one is awaiting a prompt", "Result three is awaiting a prompt",
      "Result two needs your input"]);
    const alerts = pushes.length, reads = pages;
    for (let attempt = 0; attempt < 2; attempt++) {
      hub.detachRunner("r", socket);
      inventory();
      await turn();
      assert.deepEqual(capture(), first);
      assert.equal(pushes.length, alerts);
      assert.equal(pages, reads);
    }
    assert.equal(diskBytes(), syncedBytes, "repeated catch-up must not accumulate runner files");
    t.diagnostic(JSON.stringify({ mode, pages, alerts, beforeBytes, syncedBytes, interactiveMs }));
    // The control plane assigns observation time and occurrence on first
    // receipt. Compare these exactly within a run and omit across runs.
    return { ...first, sessions: first.sessions.map(s => ({
      ...s, approval: s.approval && { ...s.approval, occurrenceId: undefined, requestedAt: undefined },
    })) };
  };
  const live = await run("live");
  assert.deepEqual(await run("offline"), live);
  assert.deepEqual(await run("restart"), live);
});
