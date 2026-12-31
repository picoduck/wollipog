import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { PROTOCOL_VERSION, type ControlPlaneToRunner, type SessionEventPayload, type SessionSnapshot } from "@wollipog/protocol";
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
