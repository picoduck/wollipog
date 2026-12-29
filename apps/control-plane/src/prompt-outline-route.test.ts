import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { OWNER_CONFIRMATION_NOTICE_PREFIX, type SessionEventPayload } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import type { HumanPrincipal } from "./identity.js";
import { registerPromptOutlineRoutes } from "./prompt-outline-route.js";

function fixture() {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner({ runnerId: "runner", hostname: "synthetic", os: "linux", version: "test", agents: [], workspaces: [] }, 1);
  for (const id of ["session", "other"]) db.createSession({ id, runnerId: "runner", workspaceId: null,
    agentId: null, title: "Synthetic", useWorktree: false, driver: "acp", config: {}, now: 1 });
  const identity = db.localIdentityContext();
  const principal: HumanPrincipal = { kind: "human", actorId: identity.userId, ...identity };
  let ts = 1;
  const append = (payload: SessionEventPayload, id = "session") => { db.appendEvent(id, payload, ts++); };
  return { db, principal, append };
}

test("the outline lists what the person typed and nothing Wollipog sent", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "  First\n\nprompt  ", images: [{ mimeType: "image/png", data: "private image" }] });
    append({ kind: "agent_message", text: "reply" });
    append({ kind: "user_message", text: "continue", campaignContinuation: true });
    append({ kind: "user_message", text: "job finished", promptOrigin: { kind: "background_result" } });
    append({ kind: "user_message", text: `${OWNER_CONFIRMATION_NOTICE_PREFIX} Your owner approved "x"` });
    append({ kind: "user_message", text: `${OWNER_CONFIRMATION_NOTICE_PREFIX} typed by a person`, promptOrigin: null });
    append({ kind: "user_message", text: "steer it", deliveryIntent: "steer" });
    append({ kind: "user_message", text: `${OWNER_CONFIRMATION_NOTICE_PREFIX} is the label I mean` });
    append({ kind: "user_message", text: "/compact", commandInvocation: { invocationId: "i", submissionId: "s",
      providerCommandId: "p", catalogRevision: "r", commandName: "compact", executionMode: "structured" } });
    append({ kind: "user_message", text: "elsewhere" }, "other");
    assert.deepEqual(db.listPromptOutline("session", 2_000), { truncated: false, prompts: [
      { seq: 1, text: "First prompt" },
      { seq: 6, text: `${OWNER_CONFIRMATION_NOTICE_PREFIX} typed by a person` },
      { seq: 7, text: "steer it" },
      { seq: 8, text: `${OWNER_CONFIRMATION_NOTICE_PREFIX} is the label I mean` },
      { seq: 9, text: "/compact" },
    ] });
  } finally { db.close(); }
});

test("the outline clips long prompts without splitting a character and keeps the newest", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "oldest" });
    append({ kind: "user_message", text: "a".repeat(159) + "😀" + "b".repeat(9_000) });
    append({ kind: "user_message", text: "newest" });
    const page = db.listPromptOutline("session", 2);
    assert.equal(page.truncated, true);
    assert.deepEqual(page.prompts.map((prompt) => prompt.seq), [2, 3]);
    assert.equal(page.prompts[0]!.text, "a".repeat(159) + "…");
    const plan = db.raw().prepare(`EXPLAIN QUERY PLAN SELECT seq FROM session_events
      WHERE session_id=? AND kind='user_message' ORDER BY seq DESC LIMIT ?`).all("session", 2);
    assert.ok(plan.some((row) => String(row.detail).includes("idx_session_events_user_message")));
    for (const limit of [0, 2_001, 1.5]) assert.throws(() => db.listPromptOutline("session", limit), RangeError);
  } finally { db.close(); }
});

test("a reply preview is the turn's last top-level message", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "one" });
    append({ kind: "agent_message", text: "Looking now." });
    append({ kind: "tool_call", toolCallId: "t", title: "Read", status: "completed" });
    append({ kind: "agent_message", text: "All " });
    append({ kind: "agent_message", text: "done." });
    append({ kind: "agent_message", text: "child report", parentToolUseId: "t" });
    append({ kind: "agent_response_completed" });
    append({ kind: "user_message", text: "two" });
    append({ kind: "agent_message", text: "draft ", messageId: "m" });
    append({ kind: "agent_message", text: "text", messageId: "m" });
    append({ kind: "agent_message", text: "Final text", messageId: "m", final: true });
    append({ kind: "user_message", text: "nudge", deliveryIntent: "steer" });
    append({ kind: "agent_message", text: "after the nudge", final: true });
    append({ kind: "user_message", text: "three" });
    append({ kind: "agent_message", text: "x".repeat(2_000), final: true });
    append({ kind: "user_message", text: "four" });
    append({ kind: "agent_message", text: "   " });
    assert.equal(db.promptReplyPreview("session", 1)?.reply, "All done.");
    assert.equal(db.promptReplyPreview("session", 8)?.reply, "after the nudge", "a steer belongs to its turn");
    assert.equal(db.promptReplyPreview("session", 12)?.reply, "after the nudge");
    assert.equal(db.promptReplyPreview("session", 14)?.reply!.length, 600);
    assert.equal(db.promptReplyPreview("session", 16)?.reply, null, "an unanswered prompt has no reply");
    assert.equal(db.promptReplyPreview("session", 2), undefined, "an agent row is not a prompt");
    assert.equal(db.promptReplyPreview("other", 1), undefined);
  } finally { db.close(); }
});

test("a streamed reply's final event replaces its chunks", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "one" });
    append({ kind: "agent_message", text: "draft ", messageId: "m" });
    append({ kind: "agent_message", text: "Final text", messageId: "m", final: true });
    append({ kind: "user_message", text: "two" });
    append({ kind: "agent_message", text: "part ", messageId: "n" });
    append({ kind: "token_usage", tokensIn: 1, tokensOut: 1 } as SessionEventPayload);
    append({ kind: "agent_message", text: "whole", messageId: "n" });
    assert.equal(db.promptReplyPreview("session", 1)?.reply, "Final text");
    assert.equal(db.promptReplyPreview("session", 4)?.reply, "part whole");
  } finally { db.close(); }
});

test("a background continuation's answer is not the reply to the message before it", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "Start the build" });
    append({ kind: "agent_message", text: "It is running.", final: true });
    assert.deepEqual(db.promptReplyPreview("session", 1), { reply: "It is running.", ended: false });
    append({ kind: "stderr", text: "Runner continued.", backgroundPrompt: { origin: { kind: "background_result" }, text: "Job done" } });
    append({ kind: "agent_message", text: "The build passed.", final: true });
    assert.deepEqual(db.promptReplyPreview("session", 1), { reply: "It is running.", ended: true });
  } finally { db.close(); }
});

test("a reply is the one its own turn completed with, whatever starts the next turn", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "Plan it" });
    append({ kind: "agent_message", text: "I asked you something.", final: true });
    append({ kind: "question_resolved", requestId: "q", answered: true, startsTurn: true } as SessionEventPayload);
    append({ kind: "agent_message", text: "Thanks, here is the plan.", final: true });
    append({ kind: "agent_response_completed" });
    assert.deepEqual(db.promptReplyPreview("session", 1), { reply: "I asked you something.", ended: true });
    append({ kind: "user_message", text: "Wait for the build" });
    append({ kind: "agent_message", text: "Waiting.", final: true });
    append({ kind: "agent_response_completed" });
    append({ kind: "agent_message", text: "Woken: it passed.", final: true });
    append({ kind: "agent_response_completed" });
    assert.deepEqual(db.promptReplyPreview("session", 6), { reply: "Waiting.", ended: true }, "the agent woke by itself");
  } finally { db.close(); }
});

test("a turn the agent began itself completes before the message that waited for it is answered", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "Start the build" });
    append({ kind: "agent_message", text: "Started.", final: true });
    append({ kind: "agent_response_completed" });
    append({ kind: "tool_call", toolCallId: "t", title: "Read the build output", status: "completed" });
    append({ kind: "user_message", text: "Now deploy" });
    append({ kind: "agent_message", text: "The build passed.", final: true });
    append({ kind: "agent_response_completed" });
    assert.equal(db.promptReplyPreview("session", 5)?.ended, false, "its own turn has not begun");
    append({ kind: "agent_message", text: "Deployed.", final: true });
    append({ kind: "agent_response_completed" });
    assert.deepEqual(db.promptReplyPreview("session", 5), { reply: "Deployed.", ended: true });
    append({ kind: "agent_message", text: "Woken: healthy.", final: true });
    append({ kind: "user_message", text: "Thanks" });
    append({ kind: "agent_response_completed" });
    assert.deepEqual(db.promptReplyPreview("session", 11), { reply: null, ended: false });
    append({ kind: "agent_message", text: "You're welcome.", final: true });
    append({ kind: "agent_message", text: "child report", parentToolUseId: "t" });
    append({ kind: "agent_response_completed" });
    assert.deepEqual(db.promptReplyPreview("session", 11), { reply: "You're welcome.", ended: true });
    assert.deepEqual(db.promptReplyPreview("session", 5), { reply: "Deployed.", ended: true });
  } finally { db.close(); }
});

test("a turn that ended without a word does not hold back the next message's reply", () => {
  for (const silent of [{ kind: "agent_thought", text: "Hm." },
    { kind: "tool_call", toolCallId: "t", title: "Read", status: "completed" }] as SessionEventPayload[]) {
    const { db, append } = fixture();
    try {
      append({ kind: "user_message", text: "Note this" });
      append(silent);
      append({ kind: "user_message", text: "Now answer" });
      append({ kind: "agent_message", text: "The answer.", final: true });
      append({ kind: "agent_response_completed" });
      assert.deepEqual(db.promptReplyPreview("session", 1), { reply: null, ended: true });
      assert.deepEqual(db.promptReplyPreview("session", 3), { reply: "The answer.", ended: true });
      append({ kind: "agent_message", text: "Woken by a job.", final: true });
      append({ kind: "agent_response_completed" });
      assert.deepEqual(db.promptReplyPreview("session", 3), { reply: "The answer.", ended: true });
      // The same after a turn that a finished job or an answered question began.
      for (const start of [
        { kind: "stderr", text: "Runner continued.", backgroundPrompt: { origin: { kind: "background_result" }, text: "Job done" } },
        { kind: "question_resolved", requestId: "q", answered: true, startsTurn: true },
      ] as SessionEventPayload[]) {
        append(start);
        append(silent);
        append({ kind: "user_message", text: "And now?" });
        const asked = db.listPromptOutline("session", 1).prompts[0]!.seq;
        append({ kind: "agent_message", text: "Also this.", final: true });
        append({ kind: "agent_response_completed" });
        assert.deepEqual(db.promptReplyPreview("session", asked), { reply: "Also this.", ended: true });
      }
    } finally { db.close(); }
  }
});

test("a stopped or failed turn is over, and a steered one completes once", () => {
  for (const end of [{ kind: "turn_interrupted" }, { kind: "error", message: "offline" }] as SessionEventPayload[]) {
    const { db, append } = fixture();
    try {
      append({ kind: "user_message", text: "Do it" });
      append({ kind: "agent_message", text: "Working on it.", final: true });
      append(end);
      append({ kind: "user_message", text: "Again" });
      append({ kind: "agent_message", text: "Halfway.", final: true });
      append({ kind: "user_message", text: "Faster", deliveryIntent: "steer" });
      append({ kind: "agent_message", text: "Done.", final: true });
      append({ kind: "agent_response_completed" });
      append({ kind: "agent_message", text: "Woken by a job.", final: true });
      append({ kind: "agent_response_completed" });
      if (end.kind === "turn_interrupted") {
        assert.deepEqual(db.promptReplyPreview("session", 1), { reply: "Working on it.", ended: true });
      }
      for (const seq of [4, 6]) assert.deepEqual(db.promptReplyPreview("session", seq), { reply: "Done.", ended: true });
    } finally { db.close(); }
  }
});

test("what the agent does by itself after a stopped turn is not the stopped message's reply", () => {
  const { db, append } = fixture();
  try {
    append({ kind: "user_message", text: "Do it" });
    append({ kind: "agent_message", text: "Working on it.", final: true });
    append({ kind: "turn_interrupted" });
    append({ kind: "agent_message", text: "Woken by a job.", final: true });
    append({ kind: "agent_response_completed" });
    assert.deepEqual(db.promptReplyPreview("session", 1), { reply: "Working on it.", ended: true });
  } finally { db.close(); }
});

test("a turn window starts at the named prompt and reports both sides", () => {
  const { db, append } = fixture();
  try {
    for (let turn = 0; turn < 3; turn += 1) {
      append({ kind: "user_message", text: `prompt ${turn}` });
      append({ kind: "agent_message", text: "reply", final: true });
    }
    const middle = db.listCachedTurnWindow("session", 3, 2)!;
    assert.deepEqual(middle.events.map((event) => event.seq), [3, 4]);
    assert.deepEqual({ ...middle, events: undefined }, { events: undefined, turnStartSeq: 3, tailSeq: 6, nextAfter: 4,
      hasMoreLater: true, hasMoreOlder: true, turnAligned: true });
    const first = db.listCachedTurnWindow("session", 1, 200)!;
    assert.equal(first.hasMoreOlder, false);
    assert.equal(first.hasMoreLater, false);
    assert.equal(db.listCachedTurnWindow("session", 2, 200), null);
    assert.throws(() => db.listCachedTurnWindow("session", 1, 201), RangeError);
  } finally { db.close(); }
});

test("prompt-outline routes authorize, validate, join hydration and fence replaced histories", async (t) => {
  const { db, principal, append } = fixture();
  const app = Fastify();
  let hydrate = async () => {};
  let hydrationCalls = 0;
  registerPromptOutlineRoutes(app, { db, requestPrincipal: (req) => req.headers.authorization === "owner" ? principal : null,
    hydrateHistory: async () => { hydrationCalls++; await hydrate(); } });
  t.after(async () => { await app.close(); db.close(); });
  const request = (path = "?eventEpoch=0", auth = "owner", id = "session") =>
    app.inject({ method: "GET", url: `/api/sessions/${id}/prompt-outline${path}`, headers: { authorization: auth } });
  for (const path of ["?eventEpoch=0", "/1?eventEpoch=0"]) {
    assert.equal((await request(path, "denied")).statusCode, 404);
    assert.equal((await request(path, "owner", "missing")).statusCode, 404);
  }
  for (const path of ["", "?eventEpoch=-1", "?eventEpoch=1.5", "/0?eventEpoch=0", "/x?eventEpoch=0", "/1"]) {
    assert.equal((await request(path)).statusCode, 400, path);
  }
  assert.equal((await request("?eventEpoch=9")).statusCode, 409);
  assert.equal((await request("/1?eventEpoch=9")).statusCode, 409);
  assert.equal(hydrationCalls, 0);
  hydrate = async () => { append({ kind: "user_message", text: "hydrated prompt" }); };
  const outline = await request();
  assert.equal(outline.statusCode, 200);
  assert.equal(outline.headers["cache-control"], "private, no-store");
  assert.deepEqual(outline.json(), { prompts: [{ seq: 1, text: "hydrated prompt" }], truncated: false,
    eventEpoch: 0, cacheComplete: true });
  append({ kind: "agent_message", text: "Answer", final: true });
  const reply = await request("/1?eventEpoch=0");
  assert.equal(reply.headers["cache-control"], "private, no-store");
  assert.deepEqual(reply.json(), { seq: 1, eventEpoch: 0, reply: "Answer", final: false, running: false }, "nothing ran, and nothing says the turn ended");
  const turnState = async () => {
    const { final, running } = (await request("/1?eventEpoch=0")).json();
    return { final, running };
  };
  db.updateSessionStatus("session", "running", 50);
  assert.deepEqual(await turnState(), { final: false, running: true });
  db.updateSessionStatus("session", "input_required", 51);
  assert.deepEqual(await turnState(), { final: false, running: true });
  append({ kind: "agent_response_completed" });
  assert.deepEqual(await turnState(), { final: true, running: false }, "its turn is over, whatever runs now");
  assert.equal((await request("/2?eventEpoch=0")).statusCode, 404);
  assert.equal(hydrationCalls, 1, "a preview reads the cache only");
  hydrate = async () => { db.clearSessionEvents("session"); };
  assert.equal((await request()).statusCode, 409, "an epoch replaced during hydration is rejected");
});
