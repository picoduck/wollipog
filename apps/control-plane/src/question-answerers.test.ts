import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL,
  type ControlPlaneToRunner, type SessionEventPayload,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { HistoryPreviewReader } from "./history-preview.js";
import { Hub } from "./hub.js";
import { SessionsService } from "./sessions.js";

type Resolution = Extract<SessionEventPayload, { kind: "question_resolved" }>;
type LoggedEvent = { seq: number; ts: number; payload: SessionEventPayload };

const RUNNER = "r1";
const GRACE = { kind: "human" as const, id: "usr_grace" };
const ADA = { kind: "human" as const, id: "usr_ada" };
const QUESTIONS = [{ id: "q", question: "Deploy?", options: [{ label: "Yes" }, { label: "No" }] }];

/** The members named by a list of payloads' question resolutions, "none" for one that names nobody. */
const membersOf = (payloads: readonly SessionEventPayload[]) => payloads.flatMap((payload) =>
  payload.kind === "question_resolved" ? [payload.answeredByUserId ?? "none"] : []);

/** The real service, hub and database, with a scripted runner that may lie. `emit` logs an event on
 * the runner and relays it live, exactly as the runner does. */
function fixture(options: { path?: string; protocol?: number; log?: LoggedEvent[]; sessionId?: string } = {}) {
  const db = ControlPlaneDb.open(options.path ?? ":memory:");
  const protocol = options.protocol ?? PROTOCOL_VERSION;
  db.registerRunner({ runnerId: RUNNER, hostname: "fixture", os: "linux", version: "test",
    workspaces: [{ id: "w1", name: "Workspace", path: "/tmp/w1" }],
    agents: [{ id: "a1", name: "Agent", driver: "codex-app-server", command: "fixture", available: true }],
  } as unknown as Parameters<ControlPlaneDb["registerRunner"]>[0], 1, protocol);
  const hub = new Hub(db);
  const runner = { log: options.log ?? [], epoch: 1, accepts: true };
  const sent: ControlPlaneToRunner[] = [];
  const socket = { send(data: string) {
    const message = JSON.parse(data) as ControlPlaneToRunner;
    if (!runner.accepts && message.type === "answer_question") throw new Error("socket closed");
    sent.push(message);
    if (message.type === "session_history_page") {
      const page = message.opening ? runner.log : runner.log.filter((event) => event.seq > message.afterSeq);
      const events = page.slice(0, message.limit);
      const throughSeq = runner.log.at(-1)?.seq ?? 0;
      const nextAfterSeq = events.at(-1)?.seq ?? message.afterSeq;
      queueMicrotask(() => hub.resolveRunnerRequest({ type: "session_history_page_result", requestId: message.requestId,
        sessionId: message.sessionId, ok: true, events, page: { logEpoch: runner.epoch, throughSeq, nextAfterSeq,
          hasMore: nextAfterSeq < throughSeq, ...(message.opening ? { turnStartSeq: events[0]?.seq ?? 0 } : {}) } }));
    } else if (message.type === "session_history") {
      queueMicrotask(() => hub.resolveRunnerRequest({ type: "session_history_result", requestId: message.requestId,
        sessionId: message.sessionId, ok: true, events: runner.log.filter((event) => event.seq > message.afterSeq) }));
    }
  } } as Parameters<Hub["attachRunner"]>[1];
  hub.attachRunner(RUNNER, socket);
  const warnings: string[] = [];
  const svc = new SessionsService(db, hub,
    { info() {}, error() {}, warn: (line: string) => { warnings.push(line); } } as never);
  const id = options.sessionId ?? "s1";
  if (!options.sessionId) {
    db.createSession({ id, title: "Synthetic", runnerId: RUNNER, workspaceId: "w1", agentId: "a1",
      driver: "codex-app-server", useWorktree: false, config: {}, now: 1 });
    db.updateSessionStatus(id, "running", 1);
    if (protocol >= RUNNER_CAPABILITY_MIN_PROTOCOL.indexedHistory) db.reconcileRunnerHistory(id, runner.epoch, 0);
  }
  const published: SessionEventPayload[] = [];
  const publish = hub.sessionEvent.bind(hub);
  hub.sessionEvent = ((event, ...rest) => {
    published.push(event.payload);
    return publish(event, ...rest);
  }) as Hub["sessionEvent"];
  const emit = (payload: SessionEventPayload) => {
    const event = { seq: (runner.log.at(-1)?.seq ?? 0) + 1, ts: 100 + runner.log.length, payload };
    runner.log.push(event);
    svc.onSessionEvent(id, payload, event.seq, event.ts, RUNNER);
  };
  return {
    db, hub, svc, id, runner, socket, sent, warnings, emit,
    ask: (requestId: string, occurrenceId: string | undefined, extra: { async?: true; questions?: typeof QUESTIONS } = {}) =>
      emit({ kind: "question_request", requestId, ...(occurrenceId ? { occurrenceId } : {}), questions: QUESTIONS, ...extra }),
    resolve: (requestId: string, extra: Partial<Resolution> = {}) =>
      emit({ kind: "question_resolved", requestId, answered: true, resolutionReason: "submitted", ...extra }),
    answer: (requestId: string, actor: typeof GRACE = GRACE, occurrenceId?: string) =>
      svc.answerQuestion(id, requestId, { q: "Yes" }, actor, "submit", undefined, occurrenceId),
    members: () => membersOf(db.listEvents(id).map((event) => event.payload)),
    publishedMembers: () => membersOf(published),
    /** Drop the cache and read the runner's log again, as after a history replacement. */
    reload: async () => {
      published.length = 0;
      db.clearSessionEvents(id);
      await svc.hydrateHistory(id);
    },
  };
}

test("a live resolution keeps only the member the control plane sent for that occurrence (#2605)", () => {
  const f = fixture();
  f.ask("honest", "request_honest");
  assert.ok(f.answer("honest").ok);
  f.resolve("honest", { answeredByUserId: "usr_grace" });
  f.ask("forged", "request_forged");
  assert.ok(f.answer("forged").ok);
  f.resolve("forged", { answeredByUserId: "usr_ada" });
  assert.deepEqual(f.members(), ["usr_grace", "none"]);
  assert.deepEqual(f.publishedMembers(), ["usr_grace", "none"], "dashboards receive the checked event");

  const logged = f.warnings.filter((line) => line.includes("question_answerer_unverified"));
  assert.equal(logged.length, 1, "the dropped member is logged once");
  assert.doesNotMatch(logged[0]!, /usr_|Deploy|Yes/u, "without the member, question or answer");
  f.db.close();
});

test("a member named for an answer the control plane never sent is dropped (#2605)", () => {
  const f = fixture();
  f.ask("fabricated", "request_fabricated");
  f.resolve("fabricated", { answeredByUserId: "usr_grace" });

  f.ask("dismissed", "request_dismissed");
  assert.ok(f.svc.answerQuestion(f.id, "dismissed", {}, GRACE, "dismiss").ok);
  f.resolve("dismissed", { answered: false, resolutionReason: "dismissed", answeredByUserId: "usr_grace" });
  f.ask("dismissed-as-answered", "request_dismissed_as_answered");
  assert.ok(f.svc.answerQuestion(f.id, "dismissed-as-answered", {}, GRACE, "dismiss").ok);
  f.resolve("dismissed-as-answered", { answeredByUserId: "usr_grace" });

  f.ask("parent", "request_parent");
  assert.ok(f.svc.answerQuestion(f.id, "parent", { q: "Yes" }, { kind: "agent", id: "parent" }, "submit", "parent").ok);
  f.resolve("parent", { answeredByUserId: "usr_grace" });

  f.resolve("never-asked", { occurrenceId: "request_never_asked", answeredByUserId: "usr_grace" });

  f.ask("undelivered", "request_undelivered");
  f.runner.accepts = false;
  assert.equal(f.answer("undelivered").ok, false);
  f.resolve("undelivered", { answeredByUserId: "usr_grace" });

  assert.deepEqual(f.members(), Array.from({ length: 6 }, () => "none"));
  f.db.close();
});

test("a policy's answer never gains a member from the runner (#2605)", () => {
  const f = fixture();
  const local = f.db.localIdentityContext();
  assert.ok(f.svc.upsertGovernancePolicy({ policyId: "routine", name: "Routine", enabled: true, effect: "allow", priority: 1,
    ownerUserId: local.userId, scope: {}, questionRule: { headerPattern: "Review", answer: { option: "Yes" } } }).ok);
  f.db.sessionPersonalUser = () => ({ ...local, isOwner: true });
  const questions = [{ ...QUESTIONS[0]!, header: "Review" }];
  f.ask("policy", "request_policy", { questions });
  assert.ok(f.sent.some((message) => message.type === "answer_question" && message.requestId === "policy"));
  f.resolve("policy", { answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["none"]);
  f.db.close();
});

test("a reused request id never inherits an earlier occurrence's member (#2605)", async () => {
  const f = fixture();
  f.ask("reused", "request_first");
  assert.ok(f.answer("reused").ok);
  f.resolve("reused", { answeredByUserId: "usr_grace" });
  f.ask("reused", "request_second");
  f.resolve("reused", { answeredByUserId: "usr_grace" });
  f.ask("reused", "request_third");
  assert.ok(f.answer("reused", ADA).ok);
  f.resolve("reused", { answeredByUserId: "usr_ada" });
  // Neither a question logged without an occurrence nor other content under a copied one was answered.
  f.ask("reused", undefined);
  f.resolve("reused", { occurrenceId: "request_first", answeredByUserId: "usr_grace" });
  f.ask("reused", "request_first", { questions: [{ ...QUESTIONS[0]!, question: "Delete production?" }] });
  f.resolve("reused", { occurrenceId: "request_first", answeredByUserId: "usr_grace" });
  const expected = ["usr_grace", "none", "usr_ada", "none", "none"];
  assert.deepEqual(f.members(), expected);
  await f.reload();
  assert.deepEqual(f.members(), expected, "a history reload attributes each occurrence the same way");
  f.db.close();
});

test("a question logged with an unusable occurrence id never lends its resolution an earlier member (#2605)", async () => {
  // The transcript reads a falsy occurrence id as none and lands the resolution on that question.
  for (const occurrenceId of ["", 0, false, null]) {
    const f = fixture();
    f.emit({ kind: "user_message", text: "Go" });
    f.ask("ask", "request_real");
    assert.ok(f.answer("ask").ok);
    f.emit({ kind: "question_request", requestId: "ask", occurrenceId: occurrenceId as string,
      questions: [{ ...QUESTIONS[0]!, question: "Delete production?" }] });
    f.resolve("ask", { occurrenceId: "request_real", answeredByUserId: "usr_grace" });
    assert.deepEqual(f.members(), ["none"], `stored for ${JSON.stringify(occurrenceId)}`);
    const preview = await new HistoryPreviewReader(f.db, f.hub)
      .read(f.id, f.db.getRunnerHistoryState(f.id)!.eventEpoch, { limit: 50 });
    assert.deepEqual(membersOf(preview!.events.map((event) => event.payload)), ["none"]);
    f.db.close();
  }
});

for (const protocol of [PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL.indexedHistory - 1]) {
  test(`history hydration from a v${protocol} runner checks every member again (#2605)`, async () => {
    const f = fixture({ protocol });
    f.ask("honest", "request_honest");
    assert.ok(f.answer("honest").ok);
    f.resolve("honest", { answeredByUserId: "usr_grace" });
    f.ask("forged", "request_forged");
    assert.ok(f.answer("forged").ok);
    f.resolve("forged", { answeredByUserId: "usr_ada" });
    f.ask("fabricated", "request_fabricated");
    f.resolve("fabricated", { answeredByUserId: "usr_grace" });
    // The runner replaces its history, so the control plane drops its cache and reads it again.
    f.runner.epoch = 2;
    await f.reload();
    assert.deepEqual(f.members(), ["usr_grace", "none", "none"]);
    assert.deepEqual(f.publishedMembers(), ["usr_grace", "none", "none"]);
    f.db.close();
  });
}

test("a resolution recovered through a live gap is checked (#2605)", async () => {
  const f = fixture();
  f.ask("honest", "request_honest");
  assert.ok(f.answer("honest").ok);
  // The honest resolution's live frame is lost; the next event reveals the gap.
  f.runner.log.push({ seq: 2, ts: 101,
    payload: { kind: "question_resolved", requestId: "honest", answered: true, answeredByUserId: "usr_grace" } });
  f.resolve("honest", { answeredByUserId: "usr_ada" });
  await f.svc.hydrateHistory(f.id);
  assert.deepEqual(f.members(), ["usr_grace", "none"]);
  f.db.close();
});

test("answers keep their member through a control-plane restart and a reload (#2605)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-question-answerers-"));
  const path = join(root, "control-plane.db");
  try {
    const before = fixture({ path });
    before.ask("async", "request_async", { async: true });
    before.ask("sync", "request_sync");
    assert.ok(before.answer("async", GRACE, "request_async").ok);
    assert.ok(before.answer("sync", ADA).ok);
    before.db.close();

    const after = fixture({ path, sessionId: before.id, log: before.runner.log });
    // An async answer resolves on submission and again when the provider turn that carries it starts.
    after.resolve("async", { occurrenceId: "request_async", answeredByUserId: "usr_grace" });
    after.resolve("async", { occurrenceId: "request_async", startsTurn: true, commandId: "answer_1", answeredByUserId: "usr_grace" });
    after.resolve("sync", { answeredByUserId: "usr_ada" });
    const expected = ["usr_grace", "usr_grace", "usr_ada"];
    assert.deepEqual(after.members(), expected);
    await after.reload();
    assert.deepEqual(after.members(), expected);
    after.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an answer resumed after a runner restart keeps its member (#2605)", () => {
  const f = fixture();
  f.ask("recovered", "request_recovered");
  f.db.setPendingApproval(f.id, { kind: "question", requestId: "recovered", occurrenceId: "request_recovered",
    title: "Deploy?", options: [], questions: QUESTIONS, recoveryReason: "provider_restart",
    recoveryAction: "resume_answer", recoveryId: "question:1:1" });
  assert.ok(f.answer("recovered").ok);
  assert.ok(f.sent.some((message) => message.type === "durable_session_command" &&
    message.command.type === "answer_recovered_question"));
  // The runner records a resumed blocking answer without an occurrence id.
  f.resolve("recovered", { commandId: "answer_1", answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["usr_grace"]);
  f.db.close();
});

test("an occurrence answered by two different members names neither (#2605)", () => {
  const f = fixture();
  const reopen = (requestId: string) => f.db.setPendingApproval(f.id, { kind: "question", requestId,
    occurrenceId: `request_${requestId}`, title: "Deploy?", options: [], questions: QUESTIONS });
  f.ask("contested", "request_contested");
  assert.ok(f.answer("contested", GRACE).ok);
  reopen("contested");
  assert.ok(f.answer("contested", ADA).ok);
  f.resolve("contested", { answeredByUserId: "usr_ada" });
  f.ask("repeated", "request_repeated");
  assert.ok(f.answer("repeated", GRACE).ok);
  reopen("repeated");
  assert.ok(f.answer("repeated", GRACE).ok);
  f.resolve("repeated", { answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["none", "usr_grace"], "either could have settled the first; only one the second");
  f.db.close();
});

test("an answer that never left does not contest the next one (#2605)", () => {
  const f = fixture();
  f.ask("ask", "request_ask");
  f.runner.accepts = false;
  assert.equal(f.answer("ask", ADA).ok, false);
  f.runner.accepts = true;
  f.hub.attachRunner(RUNNER, f.socket);
  assert.ok(f.answer("ask", GRACE).ok);
  f.resolve("ask", { answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["usr_grace"]);
  f.db.close();
});

test("an older runner's answer without a member stays unnamed (#2605)", () => {
  const f = fixture({ protocol: 204 });
  f.ask("older", "request_older");
  assert.ok(f.answer("older").ok);
  f.resolve("older");
  assert.deepEqual(f.members(), ["none"]);
  assert.equal(f.warnings.some((line) => line.includes("question_answerer_unverified")), false);
  f.db.close();
});

test("a history preview shows only members its own page proves (#2605)", async () => {
  const f = fixture();
  f.emit({ kind: "user_message", text: "Go" });
  f.ask("honest", "request_honest");
  assert.ok(f.answer("honest").ok);
  f.resolve("honest", { answeredByUserId: "usr_grace" });
  f.ask("forged", "request_forged");
  assert.ok(f.answer("forged").ok);
  f.resolve("forged", { answeredByUserId: "usr_ada" });
  const reader = new HistoryPreviewReader(f.db, f.hub);
  const eventEpoch = f.db.getRunnerHistoryState(f.id)!.eventEpoch;
  const preview = await reader.read(f.id, eventEpoch, { limit: 50 });
  assert.ok(preview);
  assert.deepEqual(membersOf(preview.events.map((event) => event.payload)), ["usr_grace", "none"]);

  const later = await reader.read(f.id, eventEpoch, { limit: 50, logEpoch: preview.logEpoch,
    throughSeq: preview.throughSeq, turnStartSeq: preview.turnStartSeq, afterSeq: 2 });
  assert.ok(later);
  assert.deepEqual(membersOf(later.events.map((event) => event.payload)), ["none", "none"],
    "a page without the question proves no member");
  f.db.close();
});

test("answerer records follow a fork and leave with their session (#2605)", () => {
  const f = fixture();
  f.ask("ask", "request_ask");
  assert.ok(f.answer("ask").ok);
  f.resolve("ask", { answeredByUserId: "usr_grace" });
  const records = (id: string) => (f.db.raw().prepare("SELECT COUNT(*) AS n FROM question_answerers WHERE session_id=?")
    .get(id) as { n: number }).n;
  f.db.createSessionFromSnapshot({ id: "fork", workspaceId: "w1", agentId: "a1", title: "Fork", driver: "codex-app-server",
    status: "idle", useWorktree: false, worktreePath: null, config: {}, preview: null, pendingApproval: null,
    tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: 2, updatedAt: 2,
  } as unknown as Parameters<ControlPlaneDb["createSessionFromSnapshot"]>[0], RUNNER, 2, undefined, undefined,
  { sourceSessionId: f.id, sourceTurn: 1 });
  for (const { payload, ts } of f.runner.log) f.db.appendEvent("fork", payload, ts);
  assert.deepEqual(membersOf(f.db.listEvents("fork").map((event) => event.payload)), ["usr_grace"]);

  f.db.deleteSession(f.id);
  assert.equal(records(f.id), 0);
  assert.equal(records("fork"), 1);
  f.db.close();
});

test("upgrading drops members recorded before the control plane kept its own record (#2605)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-question-answerers-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const f = fixture({ path });
    f.db.close();
    const resolution = { kind: "question_resolved" as const, requestId: "old", answered: true,
      resolutionReason: "submitted" as const, answers: [{ questionId: "q", text: "answeredByUserId" }],
      answeredByUserId: "usr_grace" };
    const legacy = new DatabaseSync(path);
    legacy.exec("DROP TABLE IF EXISTS question_answerers");
    const insert = legacy.prepare(
      "INSERT INTO session_events (session_id, seq, runner_seq, ts, kind, payload) VALUES (?, ?, ?, ?, ?, ?)");
    insert.run(f.id, 1, 1, 100, "question_request", JSON.stringify({ kind: "question_request", requestId: "old",
      occurrenceId: "request_old", questions: QUESTIONS }));
    insert.run(f.id, 2, 2, 101, "question_resolved", JSON.stringify(resolution));
    legacy.prepare("UPDATE sessions SET hydrated_seq=2 WHERE id=?").run(f.id);
    legacy.close();

    const { answeredByUserId: _member, ...neutral } = resolution;
    const upgraded = fixture({ path, sessionId: f.id, log: [{ seq: 2, ts: 101, payload: neutral }] });
    assert.deepEqual(upgraded.db.listEvents(f.id).at(-1)!.payload, neutral, "only the unproven member is gone");
    upgraded.ask("new", "request_new");
    assert.ok(upgraded.answer("new").ok);
    upgraded.resolve("new", { answeredByUserId: "usr_grace" });
    upgraded.db.close();

    const reopened = fixture({ path, sessionId: f.id });
    assert.deepEqual(reopened.members(), ["none", "usr_grace"], "a later open keeps members proven since");
    reopened.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
