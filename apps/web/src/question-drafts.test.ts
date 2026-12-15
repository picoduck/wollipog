import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { AgentQuestion, PendingApproval, SessionView } from "@wollipog/protocol";
import { Store } from "./store.js";
import { questionDraftIdentity, reconcileQuestionDrafts, storedQuestionDrafts, storedQuestionStep,
  storeQuestionDrafts, storeQuestionStep } from "./question-drafts.js";

const data = new Map<string, string>();
const browserStorage = { getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) };
Object.defineProperty(globalThis, "window", { configurable: true, value: { sessionStorage: browserStorage } });
afterEach(() => data.clear());
const questions: AgentQuestion[] = [
  { id: "target", question: "Choose a target.", options: [{ label: "Staging" }, { label: "Production" }] },
  { id: "note", question: "Add a note.", options: [], allowOther: true },
];
const request: PendingApproval = { requestId: "draft", occurrenceId: "epoch-1", kind: "question", title: "", options: [], questions };

test("only non-sensitive known fields and offered choices enter durable drafts", () => {
  const fields: AgentQuestion[] = [...questions,
    { id: "private", question: "Enter a value.", options: [], allowOther: true, secret: true },
    { id: "credential", question: "Enter an API key.", options: [], allowOther: true },
    { id: "email", question: "Contact address.", options: [], allowOther: true, inputFormat: "email" },
  ];
  const key = questionDraftIdentity("sensitive", fields, "sensitive-epoch");
  storeQuestionDrafts("sensitive", key, {
    target: { kind: "choice", labels: ["Not Offered"] }, note: { kind: "entry", value: "Synthetic note" },
    private: { kind: "entry", value: "SECRET-A" }, credential: { kind: "entry", value: "SECRET-B" },
    email: { kind: "entry", value: "PRIVATE-C" }, unknown: { kind: "entry", value: "UNKNOWN-D" },
  });
  assert.deepEqual(storedQuestionDrafts("sensitive", key), { note: { kind: "entry", value: "Synthetic note" },
    credential: { kind: "entry", value: "SECRET-B" }, email: { kind: "entry", value: "PRIVATE-C" } });
  assert.doesNotMatch([...data.values()].join(""), /SECRET|PRIVATE-C|UNKNOWN-D|Not Offered/);
});

test("authoritative projected occurrences retain drafts; full schema replacements and resolution retire them", () => {
  const key = questionDraftIdentity(request.requestId, questions, request.occurrenceId);
  storeQuestionDrafts("projection", key, { target: { kind: "choice", labels: ["Staging"] } });
  storeQuestionStep("projection", key, 1);
  reconcileQuestionDrafts("projection", [{ ...request, questions: undefined }]);
  assert.equal(storedQuestionStep("projection", key), 1);
  assert.match([...data.values()].join(""), /Staging/);
  reconcileQuestionDrafts("projection", [{ ...request, questions: [{ ...questions[0]!, question: "A new question." }] }]);
  assert.deepEqual(storedQuestionDrafts("projection", key), {});
  assert.equal(data.size, 0);
  storeQuestionDrafts("projection", key, { target: { kind: "choice", labels: ["Staging"] } });
  reconcileQuestionDrafts("projection", []);
  assert.deepEqual(storedQuestionDrafts("projection", key), {});
  assert.equal(data.size, 0);
});

test("legacy requests without an occurrence epoch stay page-only; instances isolate answers", () => {
  const key = questionDraftIdentity("legacy", questions);
  storeQuestionDrafts("legacy", key, { target: { kind: "choice", labels: ["Staging"] } });
  assert.equal(data.size, 0);
  assert.equal(storedQuestionDrafts("legacy", key).target?.kind, "choice");
  const local = questionDraftIdentity("bound", questions, "epoch", undefined, "local");
  storeQuestionDrafts("instance", local, { target: { kind: "choice", labels: ["Staging"] } });
  const remote = questionDraftIdentity("bound", questions, "epoch", undefined, "remote");
  assert.deepEqual(storedQuestionDrafts("instance", remote), {});
});

test("corrupted field shapes and secret values are filtered when durable storage is read", () => {
  const fields = [...questions, { id: "secret", question: "Value.", options: [], allowOther: true, secret: true }];
  const key = questionDraftIdentity("injected", fields, "epoch");
  data.set("wollipog:question-drafts:v1:local", JSON.stringify([
    { sessionId: "injected", key, savedAt: Date.now(), step: 99,
      values: { secret: { kind: "entry", value: "NEVER RESTORE" }, target: { kind: "choice", labels: ["Staging"] } } },
  ]));
  assert.deepEqual(storedQuestionDrafts("injected", key), { target: { kind: "choice", labels: ["Staging"] } });
  assert.equal(storedQuestionStep("injected", key), 2);
  data.set("wollipog:question-drafts:v1:local", JSON.stringify([
    { sessionId: "injected", key, savedAt: Date.now(), step: 1, values: { note: { kind: "other", value: 42 } } },
  ]));
  assert.deepEqual(storedQuestionDrafts("injected", key), {});
});

test("storage denial retains page drafts and retention is bounded", () => {
  Object.defineProperty(window, "sessionStorage", { configurable: true, get() { throw new Error("denied"); } });
  const key = questionDraftIdentity("denied", questions, "epoch");
  storeQuestionDrafts("denied", key, { note: { kind: "entry", value: "Still editable" } });
  storeQuestionStep("denied", key, 1);
  assert.equal(storedQuestionStep("denied", key), 1);
  assert.deepEqual(storedQuestionDrafts("denied", key), { note: { kind: "entry", value: "Still editable" } });
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: browserStorage });
  for (let index = 0; index < 60; index++) {
    storeQuestionStep("bounded", questionDraftIdentity(`request-${index}`, questions, `epoch-${index}`), 1);
  }
  assert.equal(JSON.parse([...data.values()][0]!).length, 50);
});

test("store updates retire resolved and replaced questions even without a mounted card", () => {
  const store = new Store({ name: "session", id: "unrelated" });
  const session = { id: "inactive", status: "input_required", title: "Synthetic", pendingApproval: request } as SessionView;
  store.loadSession(session);
  const key = questionDraftIdentity(request.requestId, questions, request.occurrenceId);
  storeQuestionDrafts("inactive", key, { target: { kind: "choice", labels: ["Staging"] } });
  store.dispatch({ type: "msg", msg: { type: "snapshot", sessionsComplete: false,
    runners: [], boxes: [], sessions: [] } });
  store.dispatch({ type: "msg", msg: { type: "session_snapshot_page", complete: true,
    sessions: [{ ...session, projection: "summary", pendingApproval: { ...request, questions: undefined } }] } });
  assert.equal(storedQuestionDrafts("inactive", key).target?.kind, "choice");
  store.loadSession({ ...session, pendingApproval: { ...request, occurrenceId: "epoch-2" } });
  assert.deepEqual(storedQuestionDrafts("inactive", key), {});
  storeQuestionDrafts("inactive", key, { target: { kind: "choice", labels: ["Staging"] } });
  store.loadSession({ ...session, pendingApproval: null });
  assert.deepEqual(storedQuestionDrafts("inactive", key), {});
  // Deletion is authoritative even when this browser never loaded the session row.
  storeQuestionDrafts("missing", key, { target: { kind: "choice", labels: ["Staging"] } });
  store.dispatch({ type: "msg", msg: { type: "session_removed", sessionId: "missing" } });
  assert.deepEqual(storedQuestionDrafts("missing", key), {});
});

test("the same question occurrence retains its answers when provider recovery metadata arrives", () => {
  const key = questionDraftIdentity("recover", questions, "same-occurrence");
  storeQuestionDrafts("recover", key, { target: { kind: "choice", labels: ["Staging"] } });
  storeQuestionStep("recover", key, 1);
  reconcileQuestionDrafts("recover", [{ ...request, requestId: "recover", occurrenceId: "same-occurrence",
    recoveryId: "provider-restart", recoveryReason: "provider_restart", recoveryAction: "resume_answer" }]);
  assert.equal(storedQuestionStep("recover", key), 1);
  assert.deepEqual(storedQuestionDrafts("recover", key), { target: { kind: "choice", labels: ["Staging"] } });
});

test("ordinary account choices stay shared in this page while conservative browser persistence excludes them", () => {
  const fields: AgentQuestion[] = [{ id: "account", question: "Which AWS account should I deploy to?",
    options: [{ label: "Staging" }] }];
  const key = questionDraftIdentity("account", fields, "account-occurrence");
  storeQuestionDrafts("account", key, { account: { kind: "choice", labels: ["Staging"] } });
  assert.deepEqual(storedQuestionDrafts("account", key), { account: { kind: "choice", labels: ["Staging"] } });
  assert.doesNotMatch([...data.values()].join(""), /Staging/);
});

test("a failed storage update removes the earlier browser answer instead of restoring it after reload", () => {
  const key = questionDraftIdentity("quota", questions, "quota-occurrence");
  storeQuestionDrafts("quota", key, { target: { kind: "choice", labels: ["Staging"] } });
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: { ...browserStorage,
    setItem() { throw new Error("quota"); } } });
  try {
    storeQuestionDrafts("quota", key, { target: { kind: "choice", labels: ["Production"] } });
    assert.deepEqual(storedQuestionDrafts("quota", key), { target: { kind: "choice", labels: ["Production"] } });
    assert.equal(data.size, 0);
  } finally {
    Object.defineProperty(window, "sessionStorage", { configurable: true, value: browserStorage });
  }
});

test("valid text honors a larger provider bound in shared memory and browser recovery", () => {
  const fields: AgentQuestion[] = [{ id: "note", question: "Add a note.", options: [], allowOther: true, maxLength: 8000 }];
  const key = questionDraftIdentity("long-answer", fields, "long-occurrence");
  const value = "x".repeat(5000);
  storeQuestionDrafts("long-answer", key, { note: { kind: "entry", value } });
  assert.deepEqual(storedQuestionDrafts("long-answer", key), { note: { kind: "entry", value } });
  const entries = JSON.parse(data.get("wollipog:question-drafts:v1:local")!);
  entries[0].sessionId = "long-reloaded";
  data.set("wollipog:question-drafts:v1:local", JSON.stringify(entries));
  assert.deepEqual(storedQuestionDrafts("long-reloaded", key), { note: { kind: "entry", value } });
});

test("invalid over-length edits remain correctable in this page but never enter browser recovery", () => {
  const key = questionDraftIdentity("over-length", questions, "over-length-occurrence");
  const value = "x".repeat(4001);
  storeQuestionDrafts("over-length", key, { note: { kind: "entry", value } });
  assert.deepEqual(storedQuestionDrafts("over-length", key), { note: { kind: "entry", value } });
  assert.doesNotMatch([...data.values()].join(""), /x{4001}/);
});

for (const replacement of [false, true]) {
  test(`an individually oversized ${replacement ? "replacement" : "new draft"} preserves unrelated persisted answers`, () => {
    const scope = `budget-${replacement}`;
    const fields: AgentQuestion[] = [{ id: "note", question: "Add a note.", options: [], allowOther: true, maxLength: 250000 }];
    const keys = ["first", "second", "large"].map((id) => questionDraftIdentity(id, fields, `epoch-${id}`, undefined, scope));
    storeQuestionDrafts("first", keys[0]!, { note: { kind: "entry", value: "First saved answer" } });
    storeQuestionDrafts("second", keys[1]!, { note: { kind: "entry", value: "Second saved answer" } });
    if (replacement) storeQuestionDrafts("large", keys[2]!, { note: { kind: "entry", value: "Stale saved answer" } });
    const value = "x".repeat(210000);
    storeQuestionDrafts("large", keys[2]!, { note: { kind: "entry", value } });
    assert.deepEqual(storedQuestionDrafts("large", keys[2]!), { note: { kind: "entry", value } });
    const raw = data.get(`wollipog:question-drafts:v1:${scope}`)!;
    assert.ok(raw && raw.length <= 200000);
    const entries = JSON.parse(raw);
    assert.deepEqual(entries.map((entry: { sessionId: string }) => entry.sessionId), ["first", "second"]);
    assert.equal(entries[0].values.note.value, "First saved answer");
    assert.equal(entries[1].values.note.value, "Second saved answer");
    assert.doesNotMatch(raw, /Stale saved answer/);
    storeQuestionDrafts("large", keys[2]!, { note: { kind: "entry", value: "Edited down" } });
    assert.equal(JSON.parse(data.get(`wollipog:question-drafts:v1:${scope}`)!).length, 3);
  });
}

test("serialized escaping and metadata count toward the individual and total storage budget", () => {
  const scope = "serialized-budget";
  const fields: AgentQuestion[] = [{ id: "note", question: "Add a note.", options: [], allowOther: true, maxLength: 250000 }];
  const key = (id: string) => questionDraftIdentity(id, fields, `epoch-${id}`, undefined, scope);
  storeQuestionDrafts("first", key("first"), { note: { kind: "entry", value: "a".repeat(110000) } });
  storeQuestionDrafts("escaped", key("escaped"), { note: { kind: "entry", value: '"'.repeat(100000) } });
  let raw = data.get(`wollipog:question-drafts:v1:${scope}`)!;
  assert.deepEqual(JSON.parse(raw).map((entry: { sessionId: string }) => entry.sessionId), ["first"]);
  storeQuestionDrafts("second", key("second"), { note: { kind: "entry", value: "b".repeat(110000) } });
  raw = data.get(`wollipog:question-drafts:v1:${scope}`)!;
  assert.ok(raw.length <= 200000);
  assert.equal(JSON.parse(raw).length, 1);
  assert.deepEqual(JSON.parse(raw).map((entry: { sessionId: string }) => entry.sessionId), ["second"]);
});

test("2,000-session snapshot triggers at most one sessionStorage.getItem per scope and zero on unchanged upserts (#5192)", () => {
  const scope = "snapshot-2000-perf";
  let getItemCalls = 0;
  const countingStorage = {
    getItem: (key: string) => {
      getItemCalls += 1;
      return data.get(key) ?? null;
    },
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: countingStorage });
  try {
    const store = new Store({ name: "inbox" }, undefined, scope);
    const sessions: SessionView[] = Array.from({ length: 2_000 }, (_, index) => ({
      id: `s-${index}`,
      status: index === 0 ? "input_required" : "running",
      title: `Session ${index}`,
      pendingApproval: index === 0 ? request : null,
      messageCount: 1,
      updatedAt: 1000 + index,
      lastEventAt: 1000 + index,
    } as SessionView));

    store.dispatch({ type: "msg", msg: { type: "snapshot", runners: [], boxes: [], sessions } });
    assert.ok(getItemCalls <= 1, `expected at most 1 sessionStorage.getItem during 2,000-session snapshot, got ${getItemCalls}`);

    // Save a durable draft on s-0, then stream 200 upserts with unchanged approvals.
    const key = questionDraftIdentity(request.requestId, questions, request.occurrenceId, undefined, scope);
    storeQuestionDrafts("s-0", key, { target: { kind: "choice", labels: ["Staging"] } });
    getItemCalls = 0;

    for (let index = 0; index < 200; index += 1) {
      const target = sessions[index % 20]!;
      store.dispatch({
        type: "msg",
        msg: {
          type: "session_upsert",
          session: {
            ...target,
            pendingApproval: target.pendingApproval ? JSON.parse(JSON.stringify(target.pendingApproval)) as PendingApproval : null,
            messageCount: target.messageCount + index + 1,
            preview: `Delta ${index}`,
            updatedAt: 5000 + index,
            lastEventAt: 5000 + index,
          },
        },
      });
    }
    assert.equal(getItemCalls, 0, "upserts for sessions without drafts or unchanged approvals must not read sessionStorage");
    assert.equal(storedQuestionDrafts("s-0", key).target?.kind, "choice");

    // Resolving s-0's approval still retires its draft using the in-memory cache (0 storage reads).
    store.dispatch({
      type: "msg",
      msg: {
        type: "session_upsert",
        session: { ...sessions[0]!, status: "running", pendingApproval: null },
      },
    });
    assert.equal(getItemCalls, 0, "retiring a cached draft must not re-read sessionStorage");
    assert.equal(data.has(`wollipog:question-drafts:v1:${scope}`), false, "resolved question draft is removed from storage");
    assert.deepEqual(storedQuestionDrafts("s-0", key), {});
  } finally {
    Object.defineProperty(window, "sessionStorage", { configurable: true, value: browserStorage });
  }
});

test("an empty snapshot warms the question-draft cache so the first approval-free upsert reads storage zero times (#5192)", () => {
  const scope = "empty-snapshot-warm-cache";
  let getItemCalls = 0;
  const countingStorage = {
    getItem: (key: string) => {
      getItemCalls += 1;
      return data.get(key) ?? null;
    },
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: countingStorage });
  try {
    const store = new Store({ name: "inbox" }, undefined, scope);
    store.dispatch({ type: "msg", msg: { type: "snapshot", runners: [], boxes: [], sessions: [] } });
    assert.equal(getItemCalls, 1, "empty snapshot warms the scope cache once");

    getItemCalls = 0;
    store.dispatch({
      type: "msg",
      msg: {
        type: "session_upsert",
        session: {
          id: "s-first",
          status: "running",
          title: "First Live Session",
          pendingApproval: null,
          messageCount: 1,
          updatedAt: 1000,
          lastEventAt: 1000,
        } as SessionView,
      },
    });
    assert.equal(getItemCalls, 0, "first approval-free upsert after an empty snapshot must not read sessionStorage");
  } finally {
    Object.defineProperty(window, "sessionStorage", { configurable: true, value: browserStorage });
  }
});
