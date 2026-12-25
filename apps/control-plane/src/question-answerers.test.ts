import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, pendingRequests,
  type ControlPlaneToRunner, type SessionEventPayload,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { QuestionAnswerers } from "./question-answerers.js";
import { HistoryPreviewReader } from "./history-preview.js";
import { Hub } from "./hub.js";
import type { SessionPromptOutbox } from "./session-prompt-outbox.js";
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
function fixture(options: { path?: string; db?: ControlPlaneDb; protocol?: number; log?: LoggedEvent[]; sessionId?: string } = {}) {
  const db = options.db ?? ControlPlaneDb.open(options.path ?? ":memory:");
  const protocol = options.protocol ?? PROTOCOL_VERSION;
  db.registerRunner({ runnerId: RUNNER, hostname: "fixture", os: "linux", version: "test",
    workspaces: [{ id: "w1", name: "Workspace", path: "/tmp/w1" }],
    agents: [{ id: "a1", name: "Agent", driver: "codex-app-server", command: "fixture", available: true }],
  } as unknown as Parameters<ControlPlaneDb["registerRunner"]>[0], 1, protocol);
  const hub = new Hub(db);
  const runner = { log: options.log ?? [], epoch: 1, accepts: true, closing: false,
    /** Called with every message the socket takes. */
    onMessage: (_message: ControlPlaneToRunner) => {} };
  const sent: ControlPlaneToRunner[] = [];
  const socket = { send(data: string) {
    const message = JSON.parse(data) as ControlPlaneToRunner;
    if (!runner.accepts && ["answer_question", "durable_session_command"].includes(message.type)) throw new Error("socket closed");
    // The WebSocket library drops a write on a closing socket without an error.
    if (runner.closing) return;
    sent.push(message);
    runner.onMessage(message);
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
  }, get open() { return !runner.closing; } } as Parameters<Hub["attachRunner"]>[1];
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
  const emit = (payload: SessionEventPayload, ts = 100 + runner.log.length) => {
    const event = { seq: (runner.log.at(-1)?.seq ?? 0) + 1, ts, payload };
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
    /** Replace the runner's history, by default with the same events, and read it again. */
    replaceHistory: async (events: readonly LoggedEvent[] = runner.log) => {
      const log = events.map((event, index) => ({ ...event, seq: index + 1 }));
      published.length = 0;
      runner.epoch += 1;
      runner.log.splice(0, Infinity, ...log);
      if (protocol >= RUNNER_CAPABILITY_MIN_PROTOCOL.indexedHistory) db.reconcileRunnerHistory(id, runner.epoch, log.length);
      else db.clearSessionEvents(id);
      await svc.hydrateHistory(id);
    },
    /** Offer a card again without logging its question again. */
    reoffer: (requestId: string) => db.setPendingApproval(id, { kind: "question", requestId, occurrenceId: `request_${requestId}`,
      title: "Deploy?", options: [], questions: QUESTIONS }),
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

test("a policy's answer contests a member's later answer to the same question (#2605)", () => {
  const f = fixture();
  const local = f.db.localIdentityContext();
  assert.ok(f.svc.upsertGovernancePolicy({ policyId: "routine", name: "Routine", enabled: true, effect: "allow", priority: 1,
    ownerUserId: local.userId, scope: {}, questionRule: { headerPattern: "Review", answer: { option: "Yes" } } }).ok);
  f.db.sessionPersonalUser = () => ({ ...local, isOwner: true });
  const questions = [{ ...QUESTIONS[0]!, header: "Review" }];
  f.ask("policy", "request_policy", { questions });
  f.db.setPendingApproval(f.id, { kind: "question", requestId: "policy", occurrenceId: "request_policy", title: "Deploy?",
    options: [], questions });
  assert.ok(f.answer("policy").ok);
  f.resolve("policy", { answeredByUserId: "usr_grace" });
  assert.deepEqual([f.members(), f.publishedMembers()], [["none"], ["none"]]);
  f.db.close();
});

test("a reused request id never inherits an earlier occurrence's member (#2605)", () => {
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
  assert.deepEqual(f.members(), ["usr_grace", "none", "usr_ada", "none", "none"]);
  f.db.close();
});

test("a question logged with an unusable occurrence id never lends its resolution an earlier member (#2605)", () => {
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
    f.db.close();
  }
});

for (const protocol of [PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL.indexedHistory - 1]) {
  test(`history hydration from a v${protocol} runner checks every member (#2605)`, async () => {
    const f = fixture({ protocol });
    const missed = (requestId: string, user: string) => f.runner.log.push({ seq: f.runner.log.length + 1, ts: 100 + f.runner.log.length,
      payload: { kind: "question_resolved", requestId, answered: true, answeredByUserId: user } });
    f.ask("honest", "request_honest");
    f.ask("forged", "request_forged");
    f.ask("fabricated", "request_fabricated");
    f.ask("late", "request_late");
    for (const id of ["honest", "forged"]) {
      f.reoffer(id);
      assert.ok(f.answer(id).ok);
    }
    // The live frames of these resolutions are lost. The next event reveals the gap, and only then does
    // Grace answer the last question, whose resolution is already in the runner's history.
    missed("honest", "usr_grace");
    missed("forged", "usr_ada");
    missed("fabricated", "usr_grace");
    missed("late", "usr_grace");
    f.emit({ kind: "user_message", text: "Go" });
    f.reoffer("late");
    assert.ok(f.answer("late").ok);
    await f.svc.hydrateHistory(f.id);
    assert.deepEqual(f.members(), ["usr_grace", "none", "none", "none"]);
    assert.deepEqual(f.publishedMembers(), ["usr_grace", "none", "none", "none"]);
    // The question is still open, so an answer sent into the complete history is evidence again.
    f.reoffer("late");
    assert.ok(f.answer("late", ADA).ok);
    f.resolve("late", { answeredByUserId: "usr_ada" });
    assert.equal(f.members().at(-1), "none", "Grace's answer could have settled it too");
    f.db.close();
  });
}

test("answers keep their member through control-plane and runner restarts (#2605)", () => {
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
    // The runner restarts and reports the same history.
    after.db.reconcileRunnerHistory(after.id, after.runner.epoch, after.runner.log.length);
    after.hub.attachRunner(RUNNER, after.socket);
    after.ask("later", "request_later");
    assert.ok(after.answer("later").ok);
    after.resolve("later", { answeredByUserId: "usr_grace" });
    const expected = ["usr_grace", "usr_grace", "usr_ada", "usr_grace"];
    assert.deepEqual(after.members(), expected);
    after.db.close();
    const reopened = fixture({ path, sessionId: before.id, log: after.runner.log });
    assert.deepEqual(reopened.members(), expected);
    reopened.db.close();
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
  f.ask("contested", "request_contested");
  assert.ok(f.answer("contested", GRACE).ok);
  f.reoffer("contested");
  assert.ok(f.answer("contested", ADA).ok);
  f.resolve("contested", { answeredByUserId: "usr_ada" });
  f.ask("repeated", "request_repeated");
  assert.ok(f.answer("repeated", GRACE).ok);
  f.reoffer("repeated");
  assert.ok(f.answer("repeated", GRACE).ok);
  f.resolve("repeated", { answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["none", "usr_grace"], "either could have settled the first; only one the second");
  f.db.close();
});

test("a question asked again names a member only while nobody else has answered it (#2605)", () => {
  const f = fixture();
  const resolution = (user: string) => ({ occurrenceId: "request_again", answeredByUserId: user });
  f.ask("again", "request_again", { async: true });
  assert.ok(f.answer("again", GRACE, "request_again").ok);
  f.resolve("again", resolution("usr_grace"));
  // Delivery failed before the provider saw it, so the runner logs the same occurrence once more.
  const settle = () => f.db.raw().prepare("UPDATE session_prompt_commands SET state='failed'").run();
  settle();
  f.ask("again", "request_again", { async: true });
  f.resolve("again", resolution("usr_grace"));
  f.ask("again", "request_again", { async: true });
  assert.ok(f.answer("again", GRACE, "request_again").ok);
  f.resolve("again", resolution("usr_grace"));
  settle();
  // When Ada's answer goes out, nothing shows whether Grace's reached this asking or the one before.
  f.ask("again", "request_again", { async: true });
  assert.ok(f.answer("again", ADA, "request_again").ok);
  f.resolve("again", resolution("usr_ada"));
  f.resolve("again", resolution("usr_grace"));
  assert.deepEqual(f.members(), ["usr_grace", "none", "usr_grace", "none", "none"]);
  f.db.close();
});

test("a second answer to one asking changes only what follows its delivery (#2605)", () => {
  const f = fixture();
  f.ask("contested", "request_contested");
  assert.ok(f.answer("contested", GRACE).ok);
  f.resolve("contested", { answeredByUserId: "usr_grace" });
  f.reoffer("contested");
  f.runner.accepts = false;
  assert.equal(f.answer("contested", ADA).ok, false);
  f.resolve("contested", { answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["usr_grace", "usr_grace"], "a refused send changes nothing");

  f.runner.accepts = true;
  f.hub.attachRunner(RUNNER, f.socket);
  f.reoffer("contested");
  assert.ok(f.answer("contested", ADA).ok);
  f.resolve("contested", { answeredByUserId: "usr_ada" });
  f.resolve("contested", { answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["usr_grace", "usr_grace", "none", "none"]);
  f.db.close();
});

test("an answer sent while the stored history is incomplete names nobody (#2605)", async () => {
  const f = fixture();
  f.ask("ask", "request_ask");
  // The history is replaced, and the member answers the card before it is read again.
  f.db.reconcileRunnerHistory(f.id, f.runner.epoch = 2, f.runner.log.length);
  f.reoffer("ask");
  assert.ok(f.answer("ask").ok);
  f.runner.log.push({ seq: 2, ts: 103,
    payload: { kind: "question_resolved", requestId: "ask", answered: true, answeredByUserId: "usr_grace" } });
  await f.svc.hydrateHistory(f.id);
  assert.deepEqual(f.members(), ["none"]);
  f.db.close();
});

test("an answer sent before a cleared history is read again proves nothing (#2605)", async () => {
  const f = fixture();
  const claim = () => f.resolve("ask", { occurrenceId: "request_ask", answeredByUserId: "usr_grace" });
  const paused = f.db.campaignPaused.bind(f.db);
  f.db.campaignPaused = () => true;
  f.ask("ask", "request_ask", { async: true });
  assert.ok(f.answer("ask", GRACE, "request_ask").ok);
  claim();
  f.db.clearSessionEvents(f.id);
  f.db.campaignPaused = paused;
  (f.svc as unknown as { promptOutbox: SessionPromptOutbox }).promptOutbox.flush(Date.now() + 1);
  assert.ok(f.sent.some((message) => message.type === "durable_session_command"));
  await f.svc.hydrateHistory(f.id);
  assert.deepEqual(f.members(), ["none"], "the resolution came before the send");
  f.db.close();
});

test("a replaced history names nobody, wherever it puts a resolution (#2605)", async () => {
  const question = (requestId: string, ts = 90): LoggedEvent => ({ seq: 0, ts, payload:
    { kind: "question_request", requestId, occurrenceId: `request_${requestId}`, async: true, questions: QUESTIONS } });
  const claim = (requestId: string, ts = 91, extra: Partial<Resolution> = {}): LoggedEvent => ({ seq: 0, ts, payload:
    { kind: "question_resolved", requestId, occurrenceId: `request_${requestId}`, answered: true,
      answers: [{ questionId: "q", text: "Yes" }], answeredByUserId: "usr_grace", ...extra } });
  const [asked, before, after] = [question("ask", 100), claim("ask", 101), claim("ask", 102, { startsTurn: true })];
  const cases: Array<[string, LoggedEvent[]]> = [
    ["the same history", [asked, before, after]],
    ["an unrelated resolution first", [question("other"), claim("other"), asked, before, after]],
    ["another answer to this question", [asked, claim("ask", 101, { answers: [{ questionId: "q", text: "No" }] }), before, after]],
    ["another asking first", [question("ask"), asked, before, after]],
    ["the resolution before the answer last", [asked, after, before]],
    ["the named resolution under another question", [asked, before, question("ask", 103), after]],
  ];
  for (const [name, replacement] of cases) {
    const f = fixture();
    const paused = f.db.campaignPaused.bind(f.db);
    f.db.campaignPaused = () => true;
    f.emit(asked.payload);
    assert.ok(f.answer("ask", GRACE, "request_ask").ok);
    f.emit(before.payload);
    f.db.campaignPaused = paused;
    (f.svc as unknown as { promptOutbox: SessionPromptOutbox }).promptOutbox.flush(Date.now() + 1);
    f.emit(after.payload);
    assert.deepEqual(f.members(), ["none", "usr_grace"]);
    await f.replaceHistory(replacement);
    const nobody = membersOf(replacement.map(({ payload }) => payload)).map(() => "none");
    assert.deepEqual([f.members(), f.publishedMembers()], [nobody, nobody], name);
    f.db.close();
  }
});

test("a replaced history cannot give a name to a resolution's neutral twin (#2605)", async () => {
  const f = fixture();
  // Same time and fields, another answer summary.
  const twin = (text: string) => f.emit({ kind: "question_resolved", requestId: "ask", answered: true,
    answers: [{ questionId: "q", text }], answeredByUserId: "usr_grace" }, 500);
  f.ask("ask", "request_ask");
  assert.ok(f.answer("ask", GRACE).ok);
  twin("Yes");
  f.reoffer("ask");
  assert.ok(f.answer("ask", ADA).ok);
  twin("No");
  assert.deepEqual(f.members(), ["usr_grace", "none"]);
  const [asked, named, neutral] = f.runner.log;
  await f.replaceHistory([asked!, neutral!, named!]);
  assert.deepEqual(f.members(), ["none", "none"]);
  f.db.close();
});

test("an answer from before a history replacement only contests later ones (#2605)", async () => {
  const f = fixture();
  f.ask("flight", "request_flight");
  assert.ok(f.answer("flight").ok);
  f.ask("again", "request_again");
  await f.replaceHistory();
  f.resolve("flight", { answeredByUserId: "usr_grace" });
  // Grace's earlier answer could have settled this one, so Ada's does not name her. Grace's own does.
  f.reoffer("flight");
  assert.ok(f.answer("flight", ADA).ok);
  f.resolve("flight", { answeredByUserId: "usr_ada" });
  f.reoffer("again");
  assert.ok(f.answer("again").ok);
  f.resolve("again", { answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["none", "none", "usr_grace"]);
  f.db.close();
});

test("history retention changes no attribution, even when it stops part way (#2605)", () => {
  const f = fixture();
  const claim = (user: string) => f.resolve("ask", { occurrenceId: "request_ask", answeredByUserId: user });
  f.ask("ask", "request_ask", { async: true });
  assert.ok(f.answer("ask", GRACE, "request_ask").ok);
  claim("usr_grace");
  f.db.raw().prepare("UPDATE session_prompt_commands SET state='failed'").run();
  f.ask("ask", "request_ask", { async: true });
  assert.ok(f.answer("ask", GRACE, "request_ask").ok);
  claim("usr_grace");
  const archive = (archived: number) => f.db.raw().prepare("UPDATE sessions SET archived=?, archived_at=?, status=? WHERE id=?")
    .run(archived, archived || null, archived ? "completed" : "running", f.id);
  const prune = () => f.db.pruneArchivedHistoryBatch(f.id, { cutoff: 2, retentionDays: 7, now: 3, maxEvents: 1,
    maxPayloadBytes: 1_000_000, maxSearchLength: 1_000_000 });
  archive(1);
  prune();
  assert.deepEqual(f.members(), ["usr_grace", "usr_grace"], "only the first question is gone");
  prune();
  assert.deepEqual(f.members(), ["usr_grace"]);
  while (!prune().finished) { /* batches */ }
  assert.deepEqual(f.members(), []);

  archive(0);
  // The outbox prunes finished commands too, and then hands out their ids again.
  f.db.raw().prepare("DELETE FROM session_prompt_commands").run();
  f.ask("ask", "request_ask", { async: true });
  claim("usr_grace");
  f.ask("ask", "request_ask", { async: true });
  assert.ok(f.answer("ask", GRACE, "request_ask").ok);
  claim("usr_grace");
  assert.deepEqual(f.members(), ["none", "usr_grace"]);

  // This resolution arrives after retention removed its question, and before the question is asked again.
  f.ask("late", "request_late", { async: true });
  archive(1);
  while (!prune().finished) { /* batches */ }
  archive(0);
  f.resolve("late", { occurrenceId: "request_late", answeredByUserId: "usr_grace" });
  f.ask("late", "request_late", { async: true });
  assert.ok(f.answer("late", GRACE, "request_late").ok);
  f.resolve("late", { occurrenceId: "request_late", startsTurn: true, answeredByUserId: "usr_grace" });
  assert.deepEqual(f.members(), ["none", "usr_grace"]);
  f.db.close();
});

test("an id SQLite cannot store exactly never lends its answer to another question (#2605)", () => {
  // SQLite keeps U+FFFD for a lone surrogate, and text functions can stop at a NUL.
  const ids: Array<[string, string]> = [["\ud800", "\ufffd"], ["\u0000tail", ""], ["\u0000tail", "\u0000"]];
  for (const [lossy, stored] of ids) {
    const pairs: Array<Record<"answered" | "other", [requestId: string, occurrenceId: string]>> = [
      { answered: ["ask", `request_${lossy}`], other: ["ask", `request_${stored}`] },
      { answered: [`ask${lossy}`, "request_ask"], other: [`ask${stored}`, "request_ask"] },
    ];
    for (const { answered, other } of pairs) {
      const f = fixture();
      f.ask(...other);
      f.ask(...answered);
      assert.ok(f.answer(answered[0], GRACE, answered[1]).ok);
      assert.ok(f.sent.some((message) => message.type === "answer_question" &&
        message.requestId === answered[0] && message.occurrenceId === answered[1]), "the answer itself still goes out");
      f.resolve(other[0], { occurrenceId: other[1], answeredByUserId: "usr_grace" });
      f.resolve(answered[0], { occurrenceId: answered[1], answeredByUserId: "usr_grace" });
      assert.deepEqual([f.members(), f.publishedMembers()], [["none", "none"], ["none", "none"]], JSON.stringify([answered, other]));
      f.db.close();

      const reversed = fixture();
      reversed.ask(...other);
      reversed.ask(...answered);
      reversed.db.setPendingApproval(reversed.id, { kind: "question", requestId: other[0], occurrenceId: other[1],
        title: "Deploy?", options: [], questions: QUESTIONS });
      assert.ok(reversed.answer(other[0], GRACE, other[1]).ok);
      reversed.resolve(answered[0], { occurrenceId: answered[1], answeredByUserId: "usr_grace" });
      assert.deepEqual(reversed.members(), ["none"], `the other way round: ${JSON.stringify([answered, other])}`);
      reversed.db.close();
    }
  }
});

test("a queued answer proves its member only for what follows its delivery (#2605)", () => {
  const f = fixture();
  const delivered = () => [...new Set(f.sent.flatMap((message) =>
    message.type === "durable_session_command" && message.command.type === "answer_recovered_question"
      ? [message.command.requestId] : []))];
  const claim = (id: string) => f.resolve(id, { occurrenceId: `request_${id}`, answeredByUserId: "usr_grace" });
  const { promptOutbox } = f.svc as unknown as { promptOutbox: SessionPromptOutbox };
  const flush = (now: number) => promptOutbox.flush(now);
  const paused = f.db.campaignPaused.bind(f.db);
  f.db.campaignPaused = () => true;
  for (const id of ["cancelled", "held"]) {
    f.ask(id, `request_${id}`, { async: true });
    assert.ok(f.answer(id, GRACE, `request_${id}`).ok);
  }
  assert.deepEqual(delivered(), [], "the pause holds both answers");
  const queued = f.db.raw().prepare("SELECT command_id AS id FROM session_prompt_commands ORDER BY rowid")
    .all() as Array<{ id: string }>;
  assert.equal(f.db.cancelPendingSessionPromptCommand(f.id, queued[0]!.id, Date.now()), "cancelled");
  claim("cancelled");
  assert.deepEqual([f.members(), f.publishedMembers()], [["none"], ["none"]]);

  f.db.campaignPaused = paused;
  flush(Date.now() + 1);
  assert.deepEqual(delivered(), ["held"]);
  claim("held");
  claim("cancelled");
  assert.deepEqual(f.members(), ["none", "usr_grace", "none"]);

  // A send the socket refuses is no evidence either; the retry that goes out is.
  f.ask("refused", "request_refused", { async: true });
  f.runner.accepts = false;
  assert.ok(f.answer("refused", GRACE, "request_refused").ok);
  claim("refused");
  f.runner.accepts = true;
  f.hub.attachRunner(RUNNER, f.socket);
  flush(Date.now() + 3_600_000);
  assert.deepEqual(delivered(), ["held", "refused"]);
  claim("refused");
  assert.deepEqual(f.members(), ["none", "usr_grace", "none", "none", "usr_grace"]);
  f.db.close();
});

/** The answers that reached the runner, by the occurrence or recovery id they carried. */
const answersSent = (f: ReturnType<typeof fixture>) => f.sent.flatMap((message) =>
  message.type === "answer_question" ? [message.occurrenceId]
    : message.type === "durable_session_command" && message.command.type === "answer_recovered_question"
      ? [message.command.recoveryId] : []);
const flushOutbox = (f: ReturnType<typeof fixture>) =>
  (f.svc as unknown as { promptOutbox: SessionPromptOutbox }).promptOutbox.flush(Date.now() + 3_600_000);

for (const queued of [false, true]) {
  const kind = queued ? "queued" : "direct";
  const claim = { answeredByUserId: "usr_grace", ...(queued ? { occurrenceId: "request_ask" } : {}) };
  const ask = (f: ReturnType<typeof fixture>) => f.ask("ask", "request_ask", queued ? { async: true } : {});

  test(`a ${kind} answer interrupted before its send names nobody after a restart (#2605)`, () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-question-answerers-crash-"));
    const path = join(root, "control-plane.db");
    try {
      const before = fixture({ path });
      ask(before);
      const send = before.hub.sendToRunner.bind(before.hub);
      before.hub.sendToRunner = (runnerId, message) => {
        if (message.type === "answer_question" || message.type === "durable_session_command") throw new Error("crash");
        return send(runnerId, message);
      };
      try { before.answer("ask", GRACE, "request_ask"); } catch { /* the control plane stops here */ }
      assert.deepEqual(answersSent(before), []);
      before.db.close();

      const after = fixture({ path, sessionId: before.id, log: before.runner.log });
      after.resolve("ask", claim);
      assert.deepEqual([after.members(), after.publishedMembers()], [["none"], ["none"]]);
      // Whether the first send went out is unknown by now, so a queued answer sent again proves nothing.
      flushOutbox(after);
      assert.deepEqual(answersSent(after), queued ? ["request_ask"] : []);
      after.resolve("ask", claim);
      assert.deepEqual(after.members(), ["none", "none"]);
      after.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(`a ${kind} answer names its member once the runner's open socket takes it (#2605)`, () => {
    const f = fixture();
    ask(f);
    f.runner.closing = true;
    assert.equal(f.answer("ask", GRACE, "request_ask").ok, queued, "only a queued answer waits for the next socket");
    f.resolve("ask", claim);
    assert.deepEqual([answersSent(f), f.members()], [[], ["none"]], "a closing socket drops the write");
    f.runner.closing = false;
    if (queued) flushOutbox(f);
    else {
      f.reoffer("ask");
      assert.ok(f.answer("ask", GRACE, "request_ask").ok);
    }
    assert.deepEqual(answersSent(f), ["request_ask"]);
    f.resolve("ask", claim);
    assert.deepEqual(f.members(), ["none", "usr_grace"]);
    f.db.close();
  });
}

test("an async answer counts for the asking its command targets, not the one its card shows (#2605)", () => {
  const f = fixture();
  const offer = (occurrenceId: string, recoveryId: string) => f.db.setPendingApproval(f.id, { kind: "question",
    requestId: "ask", occurrenceId, recoveryId, async: true, title: "Deploy?", options: [], questions: QUESTIONS });
  for (const id of ["request_a", "request_b", "request_c"]) f.ask("ask", id, { async: true });
  // The runner's cards name one asking and point the answer at another with the same question.
  offer("request_a", "request_b");
  assert.ok(f.answer("ask", GRACE, "request_a").ok);
  offer("request_a", "request_c");
  assert.ok(f.answer("ask", GRACE, "request_a").ok);
  // The runner reports that answer failed, so another member can answer the question it went to.
  const { id: failed } = f.db.raw().prepare("SELECT command_id AS id FROM session_prompt_commands ORDER BY rowid DESC")
    .get() as { id: string };
  f.db.recordSessionPromptCommandReceipt({ commandId: failed, runnerId: RUNNER, sessionId: f.id, state: "failed",
    revision: 5, now: Date.now() });
  offer("request_c", "request_c");
  assert.ok(f.answer("ask", ADA, "request_c").ok);
  assert.deepEqual(answersSent(f), ["request_b", "request_c", "request_c"]);
  f.resolve("ask", { occurrenceId: "request_a", answeredByUserId: "usr_grace" });
  f.resolve("ask", { occurrenceId: "request_b", answeredByUserId: "usr_grace" });
  f.resolve("ask", { occurrenceId: "request_c", answeredByUserId: "usr_ada" });
  const expected = ["none", "usr_grace", "none"];
  assert.deepEqual([f.members(), f.publishedMembers()], [expected, expected]);
  f.db.close();
});

test("a reused command id never revives a cancelled answer (#2605)", () => {
  // A recovered answer's command id comes from the request and recovery ids alone, so it is used again
  // once the outbox has pruned the cancelled command. The last id cannot be stored exactly.
  for (const occurrenceId of ["request_ask", "request_other", "request_ask\u0000"]) {
    const f = fixture();
    const offer = (occurrence: string) => f.db.setPendingApproval(f.id, { kind: "question", requestId: "ask",
      occurrenceId: occurrence, title: "Deploy?", options: [], questions: QUESTIONS, recoveryReason: "provider_restart",
      recoveryAction: "resume_answer", recoveryId: "question:1:1" });
    const commands = () => (f.db.raw().prepare("SELECT command_id AS id FROM session_prompt_commands").all() as Array<{ id: string }>)
      .map(({ id }) => id);
    const paused = f.db.campaignPaused.bind(f.db);
    f.db.campaignPaused = () => true;
    f.ask("ask", "request_ask");
    offer("request_ask");
    assert.ok(f.answer("ask", GRACE).ok);
    const cancelled = commands();
    assert.equal(f.db.cancelPendingSessionPromptCommand(f.id, cancelled[0]!, Date.now()), "cancelled");
    f.db.pruneSessionPromptCommands(Date.now() + 365 * 86_400_000);
    assert.deepEqual(commands(), []);

    offer(occurrenceId);
    assert.ok(f.answer("ask", ADA).ok);
    assert.deepEqual(commands(), cancelled, "the id is used again");
    f.db.campaignPaused = paused;
    (f.svc as unknown as { promptOutbox: SessionPromptOutbox }).promptOutbox.flush(Date.now() + 1);
    const senders = f.sent.flatMap((message) => message.type === "durable_session_command" &&
      message.command.type === "answer_recovered_question" ? [message.command.answeredByUserId] : []);
    assert.deepEqual(senders, ["usr_ada"], "only Ada's answer went out");
    f.resolve("ask", { answeredByUserId: "usr_grace" });
    f.resolve("ask", { answeredByUserId: "usr_ada" });
    const expected = ["none", occurrenceId === "request_ask" ? "usr_ada" : "none"];
    assert.deepEqual([f.members(), f.publishedMembers()], [expected, expected], JSON.stringify(occurrenceId));
    f.db.close();
  }
});

test("a queued answer settles the asking that is open when it goes out (#2605)", () => {
  const f = fixture();
  const claim = () => f.resolve("ask", { occurrenceId: "request_ask", answeredByUserId: "usr_grace" });
  const paused = f.db.campaignPaused.bind(f.db);
  f.db.campaignPaused = () => true;
  f.ask("ask", "request_ask", { async: true });
  assert.ok(f.answer("ask", GRACE, "request_ask").ok);
  f.ask("ask", "request_ask", { async: true });
  claim();
  f.db.campaignPaused = paused;
  (f.svc as unknown as { promptOutbox: SessionPromptOutbox }).promptOutbox.flush(Date.now() + 1);
  claim();
  assert.deepEqual(f.members(), ["none", "usr_grace"]);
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

test("a history preview names no member until its history is stored and checked (#2605)", async () => {
  const f = fixture();
  f.emit({ kind: "user_message", text: "Go" });
  f.ask("ask", "request_ask");
  assert.ok(f.answer("ask").ok);
  f.resolve("ask", { answeredByUserId: "usr_grace" });
  const preview = await new HistoryPreviewReader(f.db, f.hub)
    .read(f.id, f.db.getRunnerHistoryState(f.id)!.eventEpoch, { limit: 50 });
  assert.deepEqual(membersOf(preview!.events.map((event) => event.payload)), ["none"]);
  assert.deepEqual(f.members(), ["usr_grace"]);
  f.db.close();
});

/** Fork a session after its first turn, and log the given events in the fork. */
function fork(f: ReturnType<typeof fixture>, id: string, log: readonly LoggedEvent[]) {
  f.db.createSessionFromSnapshot({ id, workspaceId: "w1", agentId: "a1", title: "Fork", driver: "codex-app-server",
    status: "idle", useWorktree: false, worktreePath: null, config: {}, preview: null, pendingApproval: null,
    tokensIn: 0, tokensOut: 0, costUsd: 0, seq: 0, createdAt: 2, updatedAt: 2,
  } as unknown as Parameters<ControlPlaneDb["createSessionFromSnapshot"]>[0], RUNNER, 2, undefined, undefined,
  { sourceSessionId: f.id, sourceTurn: 1 });
  const read = (events: readonly LoggedEvent[]) => {
    f.db.clearSessionEvents(id);
    for (const { payload, ts } of events) f.db.appendEvent(id, payload, ts);
    return membersOf(f.db.listEvents(id).map((event) => event.payload));
  };
  return { members: read(log), read };
}

test("a fork names nobody for the answers it inherits, and records leave with their session (#2605)", () => {
  const f = fixture();
  f.ask("ask", "request_ask");
  assert.ok(f.answer("ask").ok);
  f.resolve("ask", { answeredByUserId: "usr_grace" });
  f.emit({ kind: "question_resolved", answered: true } as SessionEventPayload);
  f.emit({ kind: "conversation_checkpoint", turn: 1 });
  assert.deepEqual(f.members(), ["usr_grace", "none"]);
  const [asked, named, malformed, checkpoint] = f.runner.log as [LoggedEvent, LoggedEvent, LoggedEvent, LoggedEvent];
  const forked = fork(f, "fork", [asked, named, malformed, checkpoint]);
  assert.deepEqual(forked.read([asked, malformed, checkpoint, named]), ["none", "none"], "a reset fork, past its checkpoint");
  assert.deepEqual(forked.members, ["none", "none"], "as first logged");
  assert.deepEqual(f.members(), ["usr_grace", "none"], "the source keeps its own");

  const records = () => (f.db.raw().prepare("SELECT COUNT(*) AS n FROM question_answerers").get() as { n: number }).n;
  assert.equal(records(), 1);
  f.db.deleteSession(f.id);
  assert.equal(records(), 0);
  f.db.close();
});

test("a fork cannot bring back a name its source lost with a replaced history (#2605)", async () => {
  const f = fixture();
  f.ask("ask", "request_ask");
  assert.ok(f.answer("ask").ok);
  f.resolve("ask", { answeredByUserId: "usr_grace" });
  f.emit({ kind: "conversation_checkpoint", turn: 1 });
  const [asked, named, checkpoint] = [...f.runner.log] as [LoggedEvent, LoggedEvent, LoggedEvent];
  await f.replaceHistory([asked, { ...asked, ts: 300 }, named, checkpoint]);
  assert.deepEqual(f.members(), ["none"]);
  assert.deepEqual(fork(f, "fork", [asked, named, checkpoint]).members, ["none"]);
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
    legacy.exec("DROP TABLE question_answerers; DROP INDEX idx_session_events_question_request");
    const insert = legacy.prepare(
      "INSERT INTO session_events (session_id, seq, runner_seq, ts, kind, payload) VALUES (?, ?, ?, ?, ?, ?)");
    insert.run(f.id, 1, 1, 100, "question_request", JSON.stringify({ kind: "question_request", requestId: "old",
      occurrenceId: "request_old", questions: QUESTIONS }));
    insert.run(f.id, 2, 2, 101, "question_resolved", JSON.stringify(resolution));
    legacy.prepare("UPDATE sessions SET hydrated_seq=2 WHERE id=?").run(f.id);
    // An event left behind by a deleted session must not stop the upgrade.
    legacy.exec("PRAGMA foreign_keys = OFF");
    insert.run("gone", 1, 1, 100, "question_request", JSON.stringify({ kind: "question_request", requestId: "old",
      occurrenceId: "request_old", questions: QUESTIONS }));
    legacy.close();

    const { answeredByUserId: _member, ...neutral } = resolution;
    const upgraded = fixture({ path, sessionId: f.id, log: [{ seq: 2, ts: 101, payload: neutral }] });
    assert.deepEqual(upgraded.db.listEvents(f.id)[1]!.payload, neutral, "only the unproven member is gone");
    // Another member may have answered an earlier question before the control plane kept its record.
    upgraded.reoffer("old");
    assert.ok(upgraded.answer("old").ok);
    upgraded.resolve("old", { answeredByUserId: "usr_grace" });
    upgraded.ask("new", "request_new");
    assert.ok(upgraded.answer("new").ok);
    upgraded.resolve("new", { answeredByUserId: "usr_grace" });
    upgraded.db.close();

    const reopened = fixture({ path, sessionId: f.id });
    assert.deepEqual(reopened.members(), ["none", "none", "usr_grace"], "a later open keeps members proven since");
    reopened.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Install the record again, as an upgrade from a build without it does. */
const upgrade = (f: ReturnType<typeof fixture>) => {
  f.db.raw().exec("DROP TABLE question_answerers; DROP INDEX idx_session_events_question_request");
  QuestionAnswerers.install(f.db.raw());
};

test("an answer only the audit log remembers from before the upgrade contests, and never names anyone (#2605)", async () => {
  const f = fixture();
  // The runner's card arrived without its question, and Grace answered it.
  f.reoffer("old");
  assert.ok(f.answer("old", GRACE).ok);
  upgrade(f);
  f.ask("old", "request_old");
  f.resolve("old", { answeredByUserId: "usr_grace" });
  f.reoffer("old");
  assert.ok(f.answer("old", ADA).ok);
  f.resolve("old", { answeredByUserId: "usr_ada" });
  f.ask("new", "request_new");
  assert.ok(f.answer("new", ADA).ok);
  f.resolve("new", { answeredByUserId: "usr_ada" });
  assert.deepEqual([f.members(), f.publishedMembers()], [["none", "none", "usr_ada"], ["none", "none", "usr_ada"]]);
  f.db.close();
});

test("a recovered answer names its member only on the exact question its recovery id points at (#2605)", () => {
  const cases = [
    ["question:1:3", "request_second", "usr_grace"], // the question the card shows
    ["question:1:2", "request_second", "none"], // another asking with the same request id and content
    ["question:1:1", "request_second", "none"], // not a question
    ["question:1:4", "request_second", "none"], // nothing
    ["question:2:3", "request_second", "none"], // another log epoch
    ["question:1:03", "request_second", "none"], // not an id the runner writes
    ["question-retry:1", "request_second", "none"],
  ] as const;
  for (const [recoveryId, occurrenceId, expected] of cases) {
    const f = fixture();
    f.emit({ kind: "user_message", text: "Go" });
    f.ask("ask", "request_first");
    f.ask("ask", "request_second");
    const offer = (id: string) => f.db.setPendingApproval(f.id, { kind: "question", requestId: "ask", occurrenceId, title: "Deploy?",
      options: [], questions: QUESTIONS, recoveryReason: "provider_restart", recoveryAction: "resume_answer", recoveryId: id });
    offer(recoveryId);
    assert.ok(f.answer("ask", GRACE).ok);
    assert.deepEqual(answersSent(f), [recoveryId]);
    f.resolve("ask", { occurrenceId: "request_first", answeredByUserId: "usr_grace" });
    f.resolve("ask", { answeredByUserId: "usr_grace" });
    // Where Grace's answer went is unknown in the other cases, so it contests every asking of the request.
    f.reoffer("ask");
    f.db.setPendingApproval(f.id, { ...f.db.getSession(f.id)!.pendingApproval!, occurrenceId: "request_first" });
    assert.ok(f.answer("ask", ADA).ok);
    f.resolve("ask", { occurrenceId: "request_first", answeredByUserId: "usr_ada" });
    const names = ["none", expected, expected === "none" ? "none" : "usr_ada"];
    assert.deepEqual([f.members(), f.publishedMembers()], [names, names], recoveryId);
    f.db.close();
  }
});

test("an async answer never counts for a blocking question with the same ids and content (#2605)", () => {
  const f = fixture();
  const paused = f.db.campaignPaused.bind(f.db);
  f.db.campaignPaused = () => true;
  f.ask("ask", "request_ask", { async: true });
  assert.ok(f.answer("ask", GRACE, "request_ask").ok);
  f.ask("ask", "request_ask");
  f.db.campaignPaused = paused;
  flushOutbox(f);
  assert.deepEqual(answersSent(f), ["request_ask"]);
  f.resolve("ask", { answeredByUserId: "usr_grace" });
  assert.deepEqual([f.members(), f.publishedMembers()], [["none"], ["none"]]);
  f.db.close();
});

test("an answer contests the same question asked again, received or not, sent once or retried (#2605)", () => {
  for (const order of ["retried", "not received"]) {
    const f = fixture();
    f.ask("ask", "request_ask", { async: true });
    if (order === "not received") {
      // The runner has asked again when Grace's answer reaches it, but that event is still on its way.
      const question = f.runner.log[0]!.payload;
      f.runner.log.push({ seq: 2, ts: 101, payload: question });
      assert.ok(f.answer("ask", GRACE, "request_ask").ok);
      f.svc.onSessionEvent(f.id, question, 2, 101, RUNNER);
    } else {
      assert.ok(f.answer("ask", GRACE, "request_ask").ok);
      f.ask("ask", "request_ask", { async: true });
      flushOutbox(f);
    }
    const { id } = f.db.raw().prepare("SELECT command_id AS id FROM session_prompt_commands").get() as { id: string };
    f.db.recordSessionPromptCommandReceipt({ commandId: id, runnerId: RUNNER, sessionId: f.id, state: "failed", revision: 9, now: Date.now() });
    // The runner offers the question again after the failed answer.
    f.db.setPendingApproval(f.id, { kind: "question", requestId: "ask", occurrenceId: "request_ask", async: true, title: "Deploy?",
      options: [], questions: QUESTIONS, recoveryReason: "provider_restart", recoveryAction: "resume_answer", recoveryId: "request_ask" });
    assert.ok(f.answer("ask", ADA, "request_ask").ok);
    assert.equal(answersSent(f).length, order === "retried" ? 3 : 2);
    f.resolve("ask", { occurrenceId: "request_ask", answeredByUserId: "usr_ada" });
    assert.deepEqual([f.members(), f.publishedMembers()], [["none"], ["none"]], order);
    f.db.close();
  }
});

/** One random history of one session against the real service: a lying runner, two members, and many of the
 * ways an answer can be sent, held, lost or read again. The judge knows only what the runner logged and
 * what its socket took. A resolution may name a member only if a command with their answer targeted the
 * question it lands on, since the history was last replaced, and no command sent before the resolution was
 * stored carried anybody else's answer for that question's occurrence, or for a recovery id that points at
 * no question with its request id. The runner can have asked again without the control plane having received
 * it, so the question a command targeted is the one in the runner's log or the one in the stored history.
 *
 * It does not show that nobody else answered. The judge delivers a direct answer by its occurrence, where the
 * real runner looks for the request id alone, so it cannot see the first case listed on `QuestionAnswerers`.
 * The histories leave out the other three, and answers by a policy. */
async function randomHistory(db: ControlPlaneDb, seed: number) {
  let state = seed;
  const random = () => { // mulberry32
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const chance = (share: number) => random() < share;

  const id = `random_${seed}`;
  const protocol = chance(0.15) ? RUNNER_CAPABILITY_MIN_PROTOCOL.indexedHistory - 1 : PROTOCOL_VERSION;
  db.registerRunner({ runnerId: RUNNER, hostname: "fixture", os: "linux", version: "test",
    workspaces: [{ id: "w1", name: "Workspace", path: "/tmp/w1" }],
    agents: [{ id: "a1", name: "Agent", driver: "codex-app-server", command: "fixture", available: true }],
  } as unknown as Parameters<ControlPlaneDb["registerRunner"]>[0], 1, protocol);
  db.createSession({ id, title: "Random", runnerId: RUNNER, workspaceId: "w1", agentId: "a1",
    driver: "codex-app-server", useWorktree: false, config: {}, now: 1 });
  db.updateSessionStatus(id, "running", 1);
  if (protocol === PROTOCOL_VERSION) db.reconcileRunnerHistory(id, 1, 0);

  const trace: string[] = [];
  const answers: Array<{ requestId: string; occurrenceId: string | undefined; targets: SessionEventPayload[]; questions: string;
    user: string; audited: boolean }> = [];
  /** What the member was shown, by the durable command that carries the answer. */
  const shownTo = new Map<string, string>();
  let shown = "";
  const judged = new Set<string>();
  let violation: string | undefined;
  const live = pick([0.5, 0.8, 1]);
  let clock = Date.now() + 3_600_000;
  let paused = false;
  let crash: "before" | "after" | null = null;
  let answering: { audited: boolean } | null = null;
  const undelivered: LoggedEvent[] = [];
  let named = 0;
  let resolutions = 0;
  let f = start();

  /** A question keeps its payload object through a replaced history, so the object is the asking. */
  type Question = Extract<SessionEventPayload, { kind: "question_request" }>;
  const questions = () => f.runner.log.filter((event) => event.payload.kind === "question_request")
    .map((event) => ({ seq: event.seq, payload: event.payload as Question })).reverse();
  const stored = () => db.raw().prepare("SELECT seq, runner_seq AS runnerSeq, payload FROM session_events WHERE session_id=? ORDER BY seq")
    .all(id) as Array<{ seq: number; runnerSeq: number; payload: string }>;

  function start(log?: LoggedEvent[], epoch = 1) {
    const next = fixture({ db, protocol, sessionId: id, ...(log ? { log } : {}) });
    next.runner.epoch = epoch;
    next.runner.onMessage = (message) => {
      const command = message.type === "answer_question" ? message
        : message.type === "durable_session_command" && message.command.type === "answer_recovered_question" ? message.command : null;
      if (!command || command.sessionId !== id || (command.type === "answer_question" && command.action !== "submit")) return;
      // The exact logged question of a recovery id, the latest async question, or, for a direct answer, the
      // latest question with the occurrence. The real runner finds that last one by its request id alone.
      const exact = command.type === "answer_recovered_question" ? /^question:(\d+):(\d+)$/u.exec(command.recoveryId) : null;
      const received = new Set(stored().map((event) => event.runnerSeq));
      const targets = [questions(), questions().filter(({ seq }) => received.has(seq))].flatMap((known) =>
        known.find(({ seq, payload }) => payload.requestId === command.requestId && (
          command.type === "answer_question" ? payload.occurrenceId === command.occurrenceId
            : exact ? Number(exact[1]) === f.runner.epoch && Number(exact[2]) === seq
              : payload.async && payload.occurrenceId === command.recoveryId))?.payload ?? []);
      const commandId = message.type === "durable_session_command" ? message.commandId : "";
      if (commandId && !shownTo.has(commandId)) shownTo.set(commandId, shown);
      // The occurrence the command names, or the one of the logged question its recovery id points at.
      const occurrenceId = command.type === "answer_question" ? command.occurrenceId
        : exact ? targets[0]?.occurrenceId : command.recoveryId;
      const answer = { requestId: command.requestId, occurrenceId, targets, questions: shownTo.get(commandId) ?? shown, user: command.answeredByUserId ?? "nobody",
        audited: command.type !== "answer_question" };
      answers.push(answer);
      if (command.type === "answer_question") answering = answer;
    };
    const send = next.hub.sendToRunner.bind(next.hub);
    next.hub.sendToRunner = (runnerId, message) => {
      const mine = crash && ["answer_question", "durable_session_command"].includes(message.type);
      if (mine && crash === "before") throw new Error("crash");
      const result = send(runnerId, message);
      if (mine) throw new Error("crash");
      return result;
    };
    const publish = next.hub.sessionEvent.bind(next.hub);
    next.hub.sessionEvent = ((event, ...rest) => { judge(event.seq, event.payload); return publish(event, ...rest); }) as Hub["sessionEvent"];
    db.campaignPaused = () => paused;
    return next;
  }

  function judge(seq: number, payload: SessionEventPayload) {
    if (payload.kind !== "question_resolved") return;
    resolutions += 1;
    const member = payload.answeredByUserId;
    if (member === undefined) return;
    named += 1;
    judged.add(`${seq}:${member}`);
    // The transcript's rule: the latest stored question with the request id, unless both name an occurrence and differ.
    const landed = stored().reverse().find((event) => {
      if (event.seq >= seq) return false;
      const question = JSON.parse(event.payload) as SessionEventPayload;
      return question.kind === "question_request" && question.requestId === payload.requestId &&
        (!payload.occurrenceId || !question.occurrenceId || payload.occurrenceId === question.occurrenceId);
    });
    const asking = f.runner.log.find((event) => event.seq === landed?.runnerSeq)?.payload as Question | undefined;
    const users = answers.filter((answer) => answer.requestId === asking?.requestId &&
      (answer.occurrenceId === undefined || answer.occurrenceId === asking.occurrenceId))
      .map(({ user }) => user);
    const answered = answers.some(({ targets, questions: read, user }) =>
      asking && user === member && targets.includes(asking) && read === JSON.stringify(asking.questions));
    if (!answered || users.some((user) => user !== member)) {
      // The service catches errors while it loads a history, so this is raised after the step.
      violation ??= `seed ${seed} (v${protocol}) named ${member}, who ${answered ? "answered" : "did not answer"} that question; ` +
        `the answers sent for its occurrence came from [${users.join(", ")}]:\n  ${trace.join("\n  ")}`;
    }
  }

  /** Stored names are only ever those that were judged. */
  const auditStored = () => {
    assert.equal(violation, undefined, violation);
    for (const event of stored()) {
      const payload = JSON.parse(event.payload) as SessionEventPayload;
      if (payload.kind !== "question_resolved" || payload.answeredByUserId === undefined) continue;
      assert.ok(judged.has(`${event.seq}:${payload.answeredByUserId}`), `seed ${seed} stored an unpublished name:\n  ${trace.join("\n  ")}`);
    }
  };
  const settle = async () => { for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const deliver = (count = undelivered.length) => {
    for (const event of undelivered.splice(0, count)) f.svc.onSessionEvent(id, event.payload, event.seq, event.ts, RUNNER);
  };
  const log = (payload: SessionEventPayload) => {
    const event = { seq: (f.runner.log.at(-1)?.seq ?? 0) + 1, ts: 100 + f.runner.log.length, payload };
    f.runner.log.push(event);
    undelivered.push(event);
    if (chance(live)) deliver();
  };
  const reconnect = () => { f.runner.accepts = true; f.runner.closing = false; f.hub.attachRunner(RUNNER, f.socket); };
  const restart = async () => {
    await settle();
    crash = null;
    f = start(f.runner.log, f.runner.epoch);
  };
  const requests = ["ask", "ask", "ask", "ask", "ask", "other"];
  const occurrences = ["o1", "o1", "o1", "o2"];
  const asked = () => [{ ...QUESTIONS[0]!, question: chance(0.85) ? "Deploy?" : "Delete production?" }];
  const commands = () => (db.raw().prepare("SELECT command_id AS id, revision FROM session_prompt_commands WHERE session_id=? ORDER BY rowid DESC")
    .all(id) as Array<{ id: string; revision: number }>);

  const offer = () => {
    // The runner's card, usually true to a logged question, sometimes mixing two of them.
    const known = questions();
    const [shown, targeted] = [pick(known), pick(known)];
    if (!shown || !targeted) return;
    const other = chance(0.3) ? targeted : shown;
    const async = shown.payload.async;
    const recovered = !async && chance(0.6);
    db.setPendingApproval(id, { kind: "question", requestId: shown.payload.requestId, occurrenceId: shown.payload.occurrenceId!,
      title: "Deploy?", options: [], questions: shown.payload.questions,
      ...(async ? { async: true, recoveryId: other.payload.occurrenceId! } : {}),
      ...(recovered ? { recoveryReason: "provider_restart", recoveryAction: "resume_answer",
        recoveryId: chance(0.95) ? `question:${f.runner.epoch}:${other.seq}` : "question-retry:1" } : {}) });
  };
  const receipt = (state: "failed" | "accepted") => {
    const command = commands()[0];
    if (command) db.recordSessionPromptCommandReceipt({ commandId: command.id, runnerId: RUNNER, sessionId: id, state,
      revision: command.revision + 1, now: Date.now() });
  };

  const steps: Array<[number, string, () => unknown]> = [
    [5, "ask", () => {
      const again = chance(0.5) ? questions()[0]?.payload : undefined;
      log(again ? { ...again } : { kind: "question_request", requestId: pick(requests), occurrenceId: pick(occurrences), questions: asked(),
        ...(chance(0.5) ? { async: true as const } : {}) });
    }],
    [10, "resolve", () => {
      // Mostly claims for a question that exists, one by each member, so wrong evidence shows at once.
      const question = chance(0.9) ? pick(questions().slice(0, 2))?.payload : undefined;
      const occurrenceId = question ? question.occurrenceId : pick(occurrences);
      for (const { id: answeredByUserId } of [GRACE, ADA]) {
        log({ kind: "question_resolved", requestId: question?.requestId ?? pick(requests), answered: true,
          resolutionReason: "submitted", ...(chance(0.5) ? { occurrenceId } : {}), answeredByUserId });
      }
    }],
    [12, "answer", async () => {
      const cards = () => pendingRequests(db.getSession(id)!.pendingApproval).filter((request) => request.kind === "question");
      if (!cards().length) offer();
      const card = pick(cards());
      if (!card) return;
      // Another durable answer to the same question needs the runner to report the last one failed.
      if (chance(0.5)) receipt("failed");
      if (chance(0.06)) crash = pick(["before", "after"] as const);
      const crashed = crash;
      answering = null;
      shown = JSON.stringify(card.questions);
      let result: unknown;
      try {
        const parent = chance(0.05);
        const next = chance(0.6) && answers.length ? (answers.at(-1)!.user === GRACE.id ? ADA : GRACE) : pick([GRACE, ADA]);
        result = f.svc.answerQuestion(id, card.requestId, { q: "Yes" }, parent ? { kind: "agent", id: "parent" } : next,
          "submit", parent ? "parent" : undefined, card.occurrenceId);
      } catch { /* the control plane stops here */ }
      for (const { id: command } of commands()) if (!shownTo.has(command)) shownTo.set(command, shown);
      if (answering && (result as { ok?: boolean } | undefined)?.ok) (answering as { audited: boolean }).audited = true;
      trace.push(`  -> ${crashed ? `crash ${crashed} ` : ""}${JSON.stringify((result as { ok?: boolean; error?: string } | undefined)?.error ?? "ok")}, sent ${answers.length}`);
      if (crashed) await restart();
    }],
    [2, "offer", offer],
    [2, "deliver one", () => deliver(1)],
    [1, "lose frames", () => { undelivered.length = 0; }],
    [2, "report tail", () => { if (protocol === PROTOCOL_VERSION) db.reconcileRunnerHistory(id, f.runner.epoch, f.runner.log.at(-1)?.seq ?? 0); }],
    [2, "hydrate", () => { undelivered.length = 0; return f.svc.hydrateHistory(id); }],
    [2, "pause", () => { paused = !paused && chance(0.5); }],
    [4, "flush", () => {
      clock += 60_000;
      (f.svc as unknown as { promptOutbox: SessionPromptOutbox }).promptOutbox.flush(clock);
    }],
    [1, "cancel", () => { const command = pick(commands()); if (command) db.cancelPendingSessionPromptCommand(id, command.id, Date.now()); }],
    [2, "receipt", () => receipt(pick(["failed", "accepted"] as const))],
    [1, "prune", () => {
      db.pruneSessionPromptCommands(Date.now() + 365 * 86_400_000);
      const kept = new Set(commands().map((command) => command.id));
      for (const command of shownTo.keys()) if (!kept.has(command)) shownTo.delete(command);
    }],
    [1, "socket", () => { if (chance(0.5)) f.runner.closing = true; else f.runner.accepts = false; }],
    [3, "reconnect", reconnect],
    [1, "restart", restart],
    [0.5, "upgrade", async () => {
      await settle();
      db.raw().exec("DROP TABLE question_answerers; DROP INDEX idx_session_events_question_request");
      // Neither the audit log nor a stored question shows an answer whose send the old build did not survive.
      const received = new Set(stored().map((event) => event.runnerSeq));
      const known = questions().filter(({ seq }) => received.has(seq)).map(({ payload }) => payload);
      for (const answer of answers.splice(0)) {
        if (answer.audited || known.some(({ requestId, occurrenceId }) => requestId === answer.requestId &&
          occurrenceId === answer.occurrenceId)) answers.push(answer);
      }
      QuestionAnswerers.install(db.raw());
      judged.clear();
      await restart();
    }],
    [0.5, "replace history", async () => {
      await settle();
      undelivered.length = 0;
      const events = chance(0.5) ? f.runner.log : f.runner.log.filter(() => chance(0.8));
      judged.clear();
      for (const answer of answers) answer.targets = [];
      await f.replaceHistory([...events]);
    }],
  ];
  // Each history favours some steps and leaves others out, so that rare ones also come together.
  for (const step of steps.slice(3)) step[0] *= pick([0, 0, 1, 1, 4]);
  const total = steps.reduce((sum, [weight]) => sum + weight, 0);
  for (let step = 0; step < 50; step += 1) {
    let at = random() * total;
    const [, name, run] = steps.find(([weight]) => (at -= weight) < 0) ?? steps[0]!;
    trace.push(`${name} [log ${f.runner.log.length}, held ${undelivered.length}]`);
    const before = f.runner.log.length;
    await run();
    if (["ask", "resolve"].includes(name)) trace.push(`  -> ${f.runner.log.slice(before).map((event) => JSON.stringify(event.payload)).join()}`);
    if (name === "offer") trace.push(`  -> ${JSON.stringify(db.getSession(id)!.pendingApproval)}`);
    if (chance(0.5)) await settle();
    auditStored();
    if ((f.runner.closing || !f.runner.accepts) && chance(0.4)) reconnect();
  }
  await settle();
  auditStored();
  return { named, resolutions };
}

test("no random order of askings, answers, sends and restarts names a wrong member (#2605)", async () => {
  // WOLLIPOG_QUESTION_SEEDS="<first>:<count>" runs other or more seeds.
  const [first, count] = (process.env.WOLLIPOG_QUESTION_SEEDS ?? "1:60").split(":").map(Number) as [number, number];
  const db = ControlPlaneDb.open(":memory:");
  const paused = db.campaignPaused.bind(db);
  let named = 0;
  let resolutions = 0;
  const failures: string[] = [];
  for (let seed = first; seed < first + count; seed += 1) {
    try {
      const result = await randomHistory(db, seed);
      named += result.named;
      resolutions += result.resolutions;
    } catch (error) {
      failures.push((error as Error).message);
    }
    db.campaignPaused = paused;
  }
  if (process.env.WOLLIPOG_QUESTION_SEEDS) {
    console.log(`seeds ${first}..${first + count - 1}: ${named} of ${resolutions} resolutions named, ${failures.length} seeds failed`);
    for (const failure of failures) console.log(failure.split("\n")[0]);
  }
  assert.equal(failures.length, 0, failures[0]);
  assert.ok(named > count / 10, `only ${named} of ${resolutions} resolutions named a member, so little was tested`);
  db.close();
});
