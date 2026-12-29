import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { AGENT_SPAWN_OBSERVATION_CAP, PROMPT_SUGGESTION_USAGE_PARENT } from "@wollipog/protocol";
import type { EventPayloadReference, SessionEvent, SessionEventPayload } from "@wollipog/protocol";
import { governanceAuditPresentation } from "./governance.js";
import {
  advanceAutomaticAccountSwitchNotice,
  deriveSidePaneContent,
  deriveTimeline,
  groupTimeline,
  MAX_OPEN_PROVIDER_TEXT_ITEMS,
  MAX_TRACKED_TOOL_CALL_STATEMENTS,
  nestSubagents,
  SubagentTreeProjector,
  TimelineBuilder,
  timelineItemIsStreaming,
  timelineSnapshotDelta,
  type TimelineItem,
} from "./timeline.js";

let seq = 0;
test("policy attribution stays visible through the runner question resolution", () => {
  const timeline = deriveTimeline([
    ev({ kind: "question_request", requestId: "ask", questions: [{ id: "q", question: "Review?", options: [] }] }),
    ev({ kind: "question_policy_answered", requestId: "ask", policies: [{ policyId: "routine", name: "Routine Review" }] }),
    ev({ kind: "question_resolved", requestId: "ask", answered: true }),
  ]);
  const question = timeline.find((item) => item.kind === "question");
  assert.equal(question?.answered, true);
  assert.deepEqual(question?.answeredByPolicies, ["Routine Review"]);
});
test("replayed attribution targets the original occurrence when a provider reuses question IDs", () => {
  const first = ev({ kind: "question_request", requestId: "same", questions: [] });
  const second = ev({ kind: "question_request", requestId: "same", questions: [] });
  const timeline = deriveTimeline([first, second, ev({
    kind: "question_policy_answered", requestId: "same", questionEventSeq: first.seq,
    policies: [{ policyId: "routine", name: "Routine Review" }],
  })]);
  const questions = timeline.filter((item) => item.kind === "question");
  assert.equal(questions[0]?.answered, true);
  assert.equal(questions[1]?.answered, undefined);
});
test("a provider-rejected policy answer does not claim a successful policy resolution", () => {
  const timeline = deriveTimeline([
    ev({ kind: "question_request", requestId: "ask", questions: [] }),
    ev({ kind: "question_policy_answered", requestId: "ask", policies: [{ policyId: "routine", name: "Routine Review" }] }),
    ev({ kind: "question_resolved", requestId: "ask", answered: false }),
  ]);
  const question = timeline.find((item) => item.kind === "question");
  assert.equal(question?.answered, false);
  assert.equal(question?.answeredByPolicies, undefined);
});
test("indexed replay attribution cannot overwrite an already rejected question", () => {
  const request = ev({ kind: "question_request", requestId: "ask", questions: [] });
  const timeline = deriveTimeline([
    request,
    ev({ kind: "question_resolved", requestId: "ask", answered: false }),
    ev({ kind: "question_policy_answered", requestId: "ask", questionEventSeq: request.seq,
      policies: [{ policyId: "routine", name: "Routine Review" }] }),
  ]);
  const question = timeline.find((item) => item.kind === "question");
  assert.equal(question?.answered, false);
  assert.equal(question?.answeredByPolicies, undefined);
});
function ev(payload: SessionEventPayload): SessionEvent {
  seq += 1;
  return { id: seq, sessionId: "s", seq, ts: seq, payload };
}

const payloadRef = (artifactId: string, mimeType: EventPayloadReference["mimeType"] = "text/plain"): EventPayloadReference => ({
  artifactId,
  mimeType,
  encoding: "utf8",
  sizeBytes: 20_000,
  sha256: "a".repeat(64),
});

test("a durable attachment remains a standalone transcript row with its exact artifact identity", () => {
  const artifact = {
    artifactId: "art_clip", sessionId: "s", kind: "video" as const, name: "Walkthrough.webm",
    mimeType: "video/webm", encoding: "base64" as const, sizeBytes: 20,
    sha256: "a".repeat(64), createdBy: { kind: "agent" as const, id: "s" }, createdAt: 10,
  };
  const items = deriveTimeline([ev({ kind: "tool_call", toolCallId: "attach", title: "Attach", status: "completed" }),
    ev({ kind: "artifact_attached", artifact })]);
  const groups = groupTimeline(items);
  assert.equal(groups.at(-1)?.kind, "item");
  assert.deepEqual(items.at(-1), { kind: "artifact_attached", id: seq, artifact, createdAt: seq });
});

test("a retained attachment returns to its timestamped context as runner history replays", () => {
  const artifact = {
    artifactId: "art_replayed", sessionId: "s", kind: "screenshot" as const, name: "proof.png",
    mimeType: "image/png", encoding: "base64" as const, sizeBytes: 20,
    sha256: "a".repeat(64), createdBy: { kind: "agent" as const, id: "s" }, createdAt: 20,
  };
  const retained = { id: 501, sessionId: "s", seq: 1, ts: 20,
    payload: { kind: "artifact_attached" as const, artifact } };
  const before = { id: 502, sessionId: "s", seq: 2, ts: 10,
    payload: { kind: "user_message" as const, text: "before" } };
  const after = { id: 503, sessionId: "s", seq: 3, ts: 30,
    payload: { kind: "user_message" as const, text: "after" } };

  const items = deriveTimeline([retained, before, after], new Set([retained.seq]));
  assert.deepEqual(items.map((item) => item.kind), ["user_message", "artifact_attached", "user_message"]);
  assert.deepEqual(items.map((item) => item.id), [2, 1, 3]);
  assert.equal(items[1]?.kind === "artifact_attached" ? items[1].createdAt : null, 20);
});

test("attachment placement keeps every event and runner order across timestamped replays", async () => {
  await fc.assert(fc.property(fc.array(fc.record({
    attached: fc.boolean(), ts: fc.integer({ min: 0, max: 40 }),
  }), { maxLength: 30 }), (entries) => {
    const attachments = entries.filter((entry) => entry.attached);
    const runner = entries.filter((entry) => !entry.attached).sort((a, b) => a.ts - b.ts);
    const events: SessionEvent[] = [...attachments, ...runner].map((entry, index) => ({
      id: index + 1, sessionId: "s", seq: index + 1, ts: entry.ts,
      payload: entry.attached
        ? { kind: "artifact_attached", artifact: {
            artifactId: `art_${index}`, sessionId: "s", kind: "screenshot", name: "proof.png",
            mimeType: "image/png", encoding: "base64", sizeBytes: 1,
            sha256: "a".repeat(64), createdBy: { kind: "agent", id: "s" }, createdAt: entry.ts,
          } }
        : { kind: "user_message", text: `message ${index}` },
    }));
    const retainedSeqs = new Set(events.filter((event) => event.payload.kind === "artifact_attached")
      .map((event) => event.seq));
    const ordered = deriveTimeline(events, retainedSeqs);
    assert.deepEqual(ordered.map((item) => item.id).sort((a, b) => a - b), events.map((event) => event.seq));
    assert.deepEqual(ordered.filter((item) => item.kind !== "artifact_attached").map((item) => item.id),
      events.filter((event) => event.payload.kind !== "artifact_attached").map((event) => event.seq));
    const timestamps = new Map(events.map((event) => [event.seq, event.ts]));
    assert.ok(ordered.every((item, index) => index === 0 ||
      timestamps.get(ordered[index - 1]!.id)! <= timestamps.get(item.id)!));
  }), { numRuns: 200 });
});

test("live attachments keep sequence position when runner and control-plane clocks disagree", () => {
  const artifact = {
    artifactId: "live", sessionId: "s", kind: "screenshot" as const, name: "proof.png",
    mimeType: "image/png", encoding: "base64" as const, sizeBytes: 1,
    sha256: "a".repeat(64), createdBy: { kind: "agent" as const, id: "s" }, createdAt: 3_000,
  };
  const events: SessionEvent[] = [
    { id: 4, sessionId: "s", seq: 4, ts: 9_000, payload: { kind: "user_message", text: "before" } },
    { id: 5, sessionId: "s", seq: 5, ts: 3_000, payload: { kind: "artifact_attached", artifact } },
    { id: 6, sessionId: "s", seq: 6, ts: 9_100, payload: { kind: "user_message", text: "after" } },
  ];
  assert.deepEqual(deriveTimeline(events).map((item) => item.id), [4, 5, 6]);
});

test("timeline row identity follows runner sequence across REST database-id replacement", () => {
  const payload: SessionEventPayload = { kind: "user_message", text: "stable" };
  const live = deriveTimeline([{ id: 17, sessionId: "s", seq: 42, ts: 1, payload }]);
  const authoritative = deriveTimeline([{ id: 9_001, sessionId: "s", seq: 42, ts: 1, payload }]);
  assert.equal(live[0]!.id, 42);
  assert.equal(authoritative[0]!.id, 42);
});

test("user-message projection preserves queue and steering reconciliation identity", () => {
  const [item] = deriveTimeline([ev({
    kind: "user_message",
    text: "queued",
    turnId: "turn-queued",
    commandId: "prompt-durable",
    submissionId: "submission-steered",
    deliveryIntent: "steer",
  })]);
  assert.equal(item?.kind, "user_message");
  assert.equal(item?.kind === "user_message" ? item.turnId : undefined, "turn-queued");
  assert.equal(item?.kind === "user_message" ? item.commandId : undefined, "prompt-durable");
  assert.equal(item?.kind === "user_message" ? item.submissionId : undefined, "submission-steered");
  assert.equal(item?.kind === "user_message" ? item.deliveryIntent : undefined, "steer");
});

test("user-message projection preserves durable provider-command provenance", () => {
  const commandInvocation = {
    invocationId: "invocation-1",
    submissionId: "submission-1",
    providerCommandId: "command-1",
    catalogRevision: "catalog-1",
    commandName: "review",
    executionMode: "structured" as const,
  };
  const [item] = deriveTimeline([ev({
    kind: "user_message",
    text: "/review storage",
    commandInvocation,
  })]);
  assert.deepEqual(item?.kind === "user_message" ? item.commandInvocation : undefined, commandInvocation);
});

test("canonical steering stays visible without stealing the active turn duration or checkpoint", () => {
  const items = deriveTimeline([
    {
      id: 100,
      sessionId: "s",
      seq: 100,
      ts: 1_000,
      payload: { kind: "user_message", text: "Original prompt", turnId: "turn-active" },
    },
    {
      id: 101,
      sessionId: "s",
      seq: 101,
      ts: 1_500,
      payload: {
        kind: "user_message",
        text: "Steer the same turn",
        turnId: "turn-active",
        submissionId: "submission-steered",
        deliveryIntent: "steer",
      },
    },
    {
      id: 102,
      sessionId: "s",
      seq: 102,
      ts: 2_500,
      payload: { kind: "token_usage", inputTokens: 10, outputTokens: 5, durationMs: 1_200 },
    },
    {
      id: 103,
      sessionId: "s",
      seq: 103,
      ts: 2_600,
      payload: { kind: "conversation_checkpoint", turn: 7 },
    },
  ]);

  const users = items.filter(
    (item): item is Extract<TimelineItem, { kind: "user_message" }> => item.kind === "user_message",
  );
  assert.deepEqual(users.map((item) => item.text), ["Original prompt", "Steer the same turn"]);
  assert.deepEqual(
    [
      users[0]?.durationMs, users[0]?.durationSource, users[0]?.turn,
      users[1]?.durationMs, users[1]?.durationSource, users[1]?.turn,
    ],
    [1_200, "provider", 7, undefined, undefined, undefined],
  );
  assert.deepEqual(
    [users[1]?.submissionId, users[1]?.deliveryIntent, users[1]?.turnId],
    ["submission-steered", "steer", "turn-active"],
  );
  assert.equal(items.at(-1)?.kind, "conversation_checkpoint");
});

test("turn interruption is a standalone non-error transcript outcome with recorded time", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "partial" }),
    ev({ kind: "turn_interrupted" }),
    ev({ kind: "agent_message", text: "next" }),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["agent_message", "turn_interrupted", "agent_message"]);
  const interrupted = items[1] as Extract<TimelineItem, { kind: "turn_interrupted" }>;
  assert.equal(interrupted.createdAt, interrupted.id);
  assert.equal(items.some((item) => item.kind === "error"), false);
  assert.deepEqual(groupTimeline(items).map((group) => group.kind), ["item", "item", "item"]);
});

test("a failure reported as \"prompt failed: X\" and as X merges into one error in the provider's words", () => {
  const errors = (events: SessionEventPayload[]) => deriveTimeline(events.map(ev))
    .flatMap((item) => item.kind === "error" ? [item.message] : []);
  assert.deepEqual(errors([
    { kind: "user_message", text: "go" },
    { kind: "error", message: "prompt failed: Rate limit reached" },
    { kind: "error", message: "Rate limit reached" },
  ]), ["Rate limit reached"]);
  assert.deepEqual(errors([
    { kind: "user_message", text: "go" },
    { kind: "error", message: "Rate limit reached" },
    { kind: "agent_message", text: "late output" },
    { kind: "error", message: "prompt failed: Rate limit reached" },
  ]), ["Rate limit reached"], "the preceding error of the same turn, whatever lies between");
  assert.deepEqual(errors([
    { kind: "user_message", text: "go" },
    { kind: "error", message: "prompt failed: Rate limit reached" },
    { kind: "error", message: "Connection reset" },
  ]), ["prompt failed: Rate limit reached", "Connection reset"], "different failures stay separate");
  assert.deepEqual(errors([
    { kind: "user_message", text: "go" },
    { kind: "error", message: "prompt failed: Rate limit reached" },
    { kind: "user_message", text: "again" },
    { kind: "error", message: "prompt failed: Rate limit reached" },
  ]), ["prompt failed: Rate limit reached", "prompt failed: Rate limit reached"], "each turn's failure is its own");
  assert.deepEqual(errors([
    { kind: "user_message", text: "go" },
    { kind: "checkpoint", turn: 1 },
    { kind: "error", message: "Rate limit reached" },
    { kind: "checkpoint", turn: 2 },
    { kind: "agent_message", text: "resumed background work" },
    { kind: "error", message: "Rate limit reached" },
  ]), ["Rate limit reached", "Rate limit reached"], "an automatic continuation's failure stays in its own turn");
  assert.deepEqual(errors([
    { kind: "user_message", text: "go" },
    { kind: "error", message: "Rate limit reached" },
    { kind: "conversation_checkpoint", turn: 1 },
    { kind: "error", message: "Rate limit reached" },
  ]), ["Rate limit reached", "Rate limit reached"], "a conversation checkpoint ends the turn too");
});

test("an incremental builder merges a duplicate failure exactly as a full fold does", () => {
  const payloads: SessionEventPayload[] = [
    { kind: "user_message", text: "go" },
    { kind: "checkpoint", turn: 1 },
    { kind: "error", message: "prompt failed: Rate limit reached" },
    { kind: "error", message: "Rate limit reached" },
    { kind: "checkpoint", turn: 2 },
    { kind: "error", message: "Rate limit reached" },
  ];
  const events = payloads.map(ev);
  const builder = new TimelineBuilder();
  const snapshots = events.map((event) => { builder.push(event); return builder.snapshot(); });
  assert.deepEqual(snapshots.at(-1), deriveTimeline(events));
  assert.deepEqual(snapshots[2]!.filter((item) => item.kind === "error").map((item) => item.kind === "error" && item.message),
    ["prompt failed: Rate limit reached"]);
  assert.deepEqual(snapshots[3]!.filter((item) => item.kind === "error").map((item) => item.kind === "error" && item.message),
    ["Rate limit reached"], "the merge publishes the provider's wording on the next snapshot");
  assert.notEqual(snapshots[3], snapshots[2], "the merge is a new snapshot generation");
});

test("streamed response completion evidence stays hidden and does not duplicate content", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "streamed answer" }),
    ev({ kind: "agent_response_completed" }),
    ev({ kind: "agent_message", text: "later response" }),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["agent_message", "agent_message"]);
  assert.equal((items[0] as Extract<TimelineItem, { kind: "agent_message" }>).text, "streamed answer");
  assert.equal((items[1] as Extract<TimelineItem, { kind: "agent_message" }>).text, "later response");
});

test("streaming metadata settles on the content-free response completion fence", () => {
  const builder = new TimelineBuilder();
  builder.push(ev({ kind: "agent_message", text: "https://evidence.example/review.png?signature=a", messageId: "m" }));
  const streaming = builder.snapshot()[0]!;
  assert.equal(timelineItemIsStreaming(streaming), true);

  builder.push(ev({ kind: "agent_response_completed" }));
  const settled = builder.snapshot()[0]!;
  assert.equal(timelineItemIsStreaming(settled), false);
  assert.notEqual(settled, streaming, "settlement publishes a new row identity for memoized consumers");
  assert.deepEqual(settled, streaming, "streaming state never changes the durable transcript shape");
});

test("workflow action admission markers stay hidden and separate adjacent provider text", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "before" }),
    ev({
      kind: "workflow_action_admission_armed",
      occurrenceId: "workflow-1",
      commandDigest: "a".repeat(64),
      sessionTurnId: "session-turn-1",
      providerTurnId: "turn-1",
    }),
    ev({ kind: "agent_message", text: "after" }),
  ]);
  assert.deepEqual(items.map((item) => item.kind === "agent_message" ? item.text : ""), ["before", "after"]);
});

test("managed continuation delivery markers remain durable but hidden from the timeline", () => {
  const items = deriveTimeline([
    ev({ kind: "stderr", text: "before" }),
    ev({
      kind: "stderr",
      text: "Managed background continuation delivered: bgcont_hidden",
      runnerMarker: "background_continuation_delivery",
    }),
    ev({ kind: "stderr", text: "Managed background continuation delivered: bgcont_provider_text" }),
    ev({
      kind: "background_continuation_delivered",
      continuationId: "bgcont_structured",
      parentTurnId: "turn-1",
    }),
    ev({ kind: "stderr", text: "after" }),
  ]);
  assert.deepEqual(items.map((item) => item.kind === "stderr" ? item.text : ""), [
    "before",
    "Managed background continuation delivered: bgcont_provider_text",
    "after",
  ]);
});

test("timeline delta metadata retains only the immediate predecessor snapshot", () => {
  const builder = new TimelineBuilder();
  builder.push(ev({ kind: "user_message", text: "one" }));
  const first = builder.snapshot();
  builder.push(ev({ kind: "user_message", text: "two" }));
  const second = builder.snapshot();
  assert.equal(timelineSnapshotDelta(first), undefined);
  assert.equal(timelineSnapshotDelta(second)?.previous, first);
  builder.push(ev({ kind: "user_message", text: "three" }));
  const third = builder.snapshot();
  assert.equal(timelineSnapshotDelta(second), undefined);
  assert.equal(timelineSnapshotDelta(third)?.previous, second);
});

test("live agent_message chunks coalesce into one bubble", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Hel" }),
    ev({ kind: "agent_message", text: "lo " }),
    ev({ kind: "agent_message", text: "world" }),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.kind, "agent_message");
  assert.equal((items[0] as { text: string }).text, "Hello world");
  assert.equal((items[0] as Extract<TimelineItem, { kind: "agent_message" }>).createdAt, items[0]!.id,
    "streamed messages retain the first chunk's recorded time");
});

test("provider message ids coalesce same-item deltas and split adjacent items", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Hel", messageId: "first" }),
    ev({ kind: "agent_message", text: "lo", messageId: "first" }),
    ev({ kind: "agent_message", text: "Second", messageId: "second" }),
  ]);
  assert.deepEqual(items.map((item) => item.kind === "agent_message" ? [item.text, item.messageId] : null), [
    ["Hello", "first"],
    ["Second", "second"],
  ]);
});

test("interleaved provider message deltas resume their original logical rows", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "A1", messageId: "a" }),
    ev({ kind: "agent_message", text: "B1", messageId: "b" }),
    ev({ kind: "agent_message", text: "A2", messageId: "a" }),
    ev({ kind: "agent_message", text: "B2", messageId: "b" }),
  ]) as Extract<TimelineItem, { kind: "agent_message" }>[];
  assert.deepEqual(items.map(({ text, messageId }) => [text, messageId]), [
    ["A1A2", "a"],
    ["B1B2", "b"],
  ]);
  assert.deepEqual(items.map(({ sourceEndId }) => sourceEndId), [items[0]!.id + 2, items[1]!.id + 2]);
});

test("several identified streams remain separate and incremental replay matches full history", () => {
  const events = [
    ev({ kind: "agent_message", text: "A1", messageId: "a" }),
    ev({ kind: "agent_message", text: "B1", messageId: "b" }),
    ev({ kind: "agent_message", text: "C1", messageId: "c" }),
    ev({ kind: "agent_message", text: "B2", messageId: "b" }),
    ev({ kind: "agent_message", text: "A2", messageId: "a" }),
    ev({ kind: "agent_message", text: "C2", messageId: "c" }),
  ];
  const builder = new TimelineBuilder();
  for (const event of events) {
    builder.push(event);
    builder.snapshot();
  }
  assert.deepEqual(builder.snapshot(), deriveTimeline(events));
  assert.deepEqual(
    builder.snapshot().map((item) => item.kind === "agent_message" ? [item.messageId, item.text] : null),
    [["a", "A1A2"], ["b", "B1B2"], ["c", "C1C2"]],
  );
});

test("matching provider ids remain isolated by kind and parent context", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "top-1", messageId: "shared" }),
    ev({ kind: "agent_message", text: "child-1", messageId: "shared", parentToolUseId: "task" }),
    ev({ kind: "agent_thought", text: "thought-1", messageId: "shared" }),
    ev({ kind: "agent_message", text: "top-2", messageId: "shared" }),
    ev({ kind: "agent_message", text: "child-2", messageId: "shared", parentToolUseId: "task" }),
    ev({ kind: "agent_thought", text: "thought-2", messageId: "shared" }),
  ]);
  assert.deepEqual(items.map((item) => [
    item.kind,
    "parentToolUseId" in item ? item.parentToolUseId : undefined,
    "text" in item ? item.text : undefined,
  ]), [
    ["agent_message", undefined, "top-1top-2"],
    ["agent_message", "task", "child-1child-2"],
    ["agent_thought", undefined, "thought-1thought-2"],
  ]);
});

test("provider completion reconciles streamed content once and closes that identity", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Hel", messageId: "a" }),
    ev({ kind: "agent_message", text: "Wor", messageId: "b" }),
    ev({ kind: "agent_message", text: "Hello", messageId: "a", final: true }),
    ev({ kind: "agent_message", text: "World", messageId: "b", final: true }),
    ev({ kind: "agent_message", text: "new", messageId: "a" }),
  ]);
  assert.deepEqual(items.map((item) => item.kind === "agent_message" ? [item.messageId, item.text] : null), [
    ["a", "Hello"],
    ["b", "World"],
    ["a", "new"],
  ]);
});

test("turn, structural, and identity-loss boundaries prevent provider-id reachback", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "before-user", messageId: "same" }),
    ev({ kind: "user_message", text: "next turn" }),
    ev({ kind: "agent_message", text: "after-user", messageId: "same" }),
    ev({ kind: "tool_call", toolCallId: "tool", title: "Tool", status: "completed" }),
    ev({ kind: "agent_message", text: "after-tool", messageId: "same" }),
    ev({ kind: "agent_message", text: "untagged" }),
    ev({ kind: "agent_message", text: "retagged", messageId: "same" }),
  ]);
  assert.deepEqual(
    items.filter((item): item is Extract<TimelineItem, { kind: "agent_message" }> => item.kind === "agent_message")
      .map((item) => item.text),
    ["before-user", "after-user", "after-tool", "untagged", "retagged"],
  );
});

test("open provider-message tracking evicts least-recently-used identities at its bound", () => {
  const events: SessionEvent[] = [];
  for (let index = 0; index <= MAX_OPEN_PROVIDER_TEXT_ITEMS; index += 1) {
    events.push(ev({ kind: "agent_message", text: `${index}:`, messageId: `message-${index}` }));
  }
  events.push(ev({ kind: "agent_message", text: "resumed", messageId: "message-0" }));
  const messages = deriveTimeline(events).filter(
    (item): item is Extract<TimelineItem, { kind: "agent_message" }> => item.kind === "agent_message",
  );
  assert.equal(messages.length, MAX_OPEN_PROVIDER_TEXT_ITEMS + 2);
  assert.equal(messages[0]!.text, "0:");
  assert.equal(messages.at(-1)!.text, "resumed");
});

test("mixed ACP tagging splits once when message identity evidence disappears", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Tagged ", messageId: "acp-message" }),
    ev({ kind: "agent_message", text: "stream", messageId: "acp-message" }),
    ev({ kind: "agent_message", text: " untagged" }),
    ev({ kind: "agent_message", text: " tail" }),
  ]);
  assert.deepEqual(items.map((item) => item.kind === "agent_message" ? [item.text, item.messageId] : null), [
    ["Tagged stream", "acp-message"],
    [" untagged tail", undefined],
  ]);
});

test("an authoritative final can reconcile the contiguous open provider message", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Hel", messageId: "first" }),
    ev({ kind: "agent_message", text: "lo", messageId: "first" }),
    ev({ kind: "agent_message", text: "Hello!", messageId: "first", final: true }),
  ]);
  assert.equal(items.length, 1);
  const message = items[0] as Extract<TimelineItem, { kind: "agent_message" }>;
  assert.equal(message.text, "Hello!");
  assert.equal(message.messageId, "first");
  assert.ok(message.sourceEndId! > message.id);
  assert.deepEqual(
    [message.createdAt, message.lastActivityAt, message.completedAt],
    [items[0]!.id, message.sourceEndId, message.sourceEndId],
    "the first chunk remains the start while the final freezes completion at its envelope time",
  );
});

test("streamed thoughts retain start, latest activity, and authoritative completion", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_thought", text: "Think", messageId: "thought" }),
    ev({ kind: "agent_thought", text: "ing", messageId: "thought" }),
    ev({ kind: "agent_thought", text: "Thinking", messageId: "thought", final: true }),
  ]);
  const thought = items[0] as Extract<TimelineItem, { kind: "agent_thought" }>;
  assert.equal(thought.text, "Thinking");
  assert.deepEqual([thought.createdAt, thought.lastActivityAt, thought.completedAt], [thought.id, thought.sourceEndId, thought.sourceEndId]);
});

test("old-runner id-less chunks retain new-web legacy coalescing", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Legacy " }),
    ev({ kind: "agent_message", text: "stream" }),
  ]);
  assert.equal(items.length, 1);
  assert.equal((items[0] as Extract<TimelineItem, { kind: "agent_message" }>).text, "Legacy stream");
});

test("empty provider ids fail closed to contiguous legacy coalescing", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Empty ", messageId: "" }),
    ev({ kind: "agent_message", text: "identity", messageId: "" }),
  ]);
  assert.equal(items.length, 1);
  const message = items[0] as Extract<TimelineItem, { kind: "agent_message" }>;
  assert.equal(message.text, "Empty identity");
  assert.equal(message.messageId, undefined);
});

test("artifact-backed output remains a standalone preview and keeps its ordered references", () => {
  const refs = [payloadRef("chunk-1"), payloadRef("chunk-2")];
  const items = deriveTimeline([
    ev({ kind: "command_output", text: "small" }),
    ev({ kind: "command_output", text: "bounded preview", textRefs: refs }),
    ev({ kind: "command_output", text: "later" }),
  ]);
  assert.equal(items.length, 3);
  const backed = items[1] as Extract<TimelineItem, { kind: "command_output" }>;
  assert.equal(backed.text, "bounded preview");
  assert.deepEqual(backed.textRefs, refs);
});

test("command output keeps structured subagent parent attribution", () => {
  const item = deriveTimeline([
    ev({ kind: "command_output", text: "child output", parentToolUseId: "child-agent" }),
  ])[0] as Extract<TimelineItem, { kind: "command_output" }>;
  assert.equal(item.parentToolUseId, "child-agent");
});

test("tool-call projections preserve every artifact-backed text fragment", () => {
  const first = [payloadRef("tool-1")];
  const second = [payloadRef("tool-2")];
  const item = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "t1", title: "Run", status: "in_progress", text: "preview one", textRefs: first }),
    ev({ kind: "tool_call_update", toolCallId: "t1", status: "completed", text: "preview two", textRefs: second }),
  ])[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.equal(item.text, "preview one\npreview two");
  assert.deepEqual(item.referencedText, [
    { preview: "preview one", refs: first },
    { preview: "preview two", refs: second },
  ]);
});

test("file-edit projections replace preview references together and surface referenced diffs in the side pane", () => {
  const first = [payloadRef("diff-1", "text/x-diff")];
  const second = [payloadRef("diff-2", "text/x-diff")];
  const items = deriveTimeline([
    ev({ kind: "file_edit", path: "src/a.ts", diff: "preview one", diffRefs: first }),
    ev({ kind: "file_edit", path: "src/a.ts", diff: "preview two", diffRefs: second }),
  ]);
  const edit = items[0] as Extract<TimelineItem, { kind: "file_edit" }>;
  assert.equal(edit.diff, "preview two");
  assert.deepEqual(edit.diffRefs, second);
  assert.deepEqual(deriveSidePaneContent(items).artifacts, [{ path: "src/a.ts", hasDiff: true }]);
});

test("message timestamps and defensible top-level turn durations survive projection", () => {
  const events: SessionEvent[] = [
    { id: 10, sessionId: "s", seq: 10, ts: 1_000, payload: { kind: "user_message", text: "first" } },
    { id: 11, sessionId: "s", seq: 11, ts: 1_300, payload: { kind: "agent_message", text: "answer", final: true } },
    { id: 12, sessionId: "s", seq: 12, ts: 2_500, payload: { kind: "token_usage", inputTokens: 1, outputTokens: 1 } },
    { id: 13, sessionId: "s", seq: 13, ts: 4_000, payload: { kind: "user_message", text: "second" } },
    { id: 14, sessionId: "s", seq: 14, ts: 4_500, payload: { kind: "token_usage", inputTokens: 1, outputTokens: 1, durationMs: 320 } },
  ];
  const items = deriveTimeline(events);
  const first = items[0] as Extract<TimelineItem, { kind: "user_message" }>;
  const answer = items[1] as Extract<TimelineItem, { kind: "agent_message" }>;
  const second = items[2] as Extract<TimelineItem, { kind: "user_message" }>;
  assert.deepEqual([first.createdAt, answer.createdAt], [1_000, 1_300]);
  assert.deepEqual([first.durationMs, first.durationSource], [1_500, "observed"]);
  assert.deepEqual([second.durationMs, second.durationSource], [320, "provider"]);
});

test("a live request record neither ends its turn nor adds to the usage its settlement reports again", () => {
  const items = deriveTimeline([
    { id: 30, sessionId: "s", seq: 30, ts: 1_000, payload: { kind: "user_message", text: "long turn" } },
    { id: 31, sessionId: "s", seq: 31, ts: 1_400, payload: { kind: "token_usage", inputTokens: 3, outputTokens: 2, liveUsage: "provisional" } },
    { id: 32, sessionId: "s", seq: 32, ts: 9_000, payload: { kind: "token_usage", inputTokens: 4, outputTokens: 3, durationMs: 7_900, liveUsage: "settled" } },
  ]);
  const turn = items[0] as Extract<TimelineItem, { kind: "user_message" }>;
  assert.deepEqual([turn.durationMs, turn.durationSource, turn.lastUsageAt], [7_900, "provider", 9_000]);
  assert.deepEqual([turn.turnUsage?.inputTokens, turn.turnUsage?.outputTokens], [4, 3]);
});

test("missing or invalid terminal evidence never fabricates a turn duration", () => {
  const events: SessionEvent[] = [
    { id: 20, sessionId: "s", seq: 20, ts: 5_000, payload: { kind: "user_message", text: "unfinished" } },
    { id: 21, sessionId: "s", seq: 21, ts: 4_000, payload: { kind: "token_usage", inputTokens: 1, outputTokens: 1, durationMs: Number.NaN } },
  ];
  const item = deriveTimeline(events)[0] as Extract<TimelineItem, { kind: "user_message" }>;
  assert.equal(item.durationMs, undefined);
  assert.equal(item.durationSource, undefined);
});

test("final (whole-message) events stay as separate bubbles — no run-on", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "First message.", final: true }),
    ev({ kind: "agent_message", text: "Second message.", final: true }),
  ]);
  assert.equal(items.length, 2);
  assert.equal((items[0] as { text: string }).text, "First message.");
  assert.equal((items[1] as { text: string }).text, "Second message.");
});

test("a final message does not absorb following live chunks", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "Done.", final: true }),
    ev({ kind: "agent_message", text: "Next" }),
    ev({ kind: "agent_message", text: "chunk" }),
  ]);
  assert.equal(items.length, 2);
  assert.equal((items[0] as { text: string }).text, "Done.");
  assert.equal((items[1] as { text: string }).text, "Nextchunk");
});

test("tool_call + tool_call_update still group by id (regression)", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "t1", title: "ls", status: "pending" }),
    ev({ kind: "tool_call_update", toolCallId: "t1", status: "completed", text: "out" }),
  ]);
  assert.equal(items.length, 1);
  const tc = items[0] as { kind: string; status: string; text: string };
  assert.equal(tc.kind, "tool_call");
  assert.equal(tc.status, "completed");
  assert.equal(tc.text, "out");
});

test("a tool's reported exit code rides its events onto the row, and an update replaces it (#2456)", () => {
  const exitCode = (items: ReturnType<typeof deriveTimeline>) =>
    (items[0] as Extract<ReturnType<typeof deriveTimeline>[number], { kind: "tool_call" }>).exitCode;
  assert.equal(exitCode(deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "x1", title: "$ make", status: "in_progress" }),
    ev({ kind: "tool_call_update", toolCallId: "x1", status: "failed", exitCode: 2 }),
  ])), 2, "the completing update carries it onto the row");
  assert.equal(exitCode(deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "x2", title: "$ make", status: "failed", exitCode: 1 }),
    ev({ kind: "tool_call_update", toolCallId: "x2", status: "failed", exitCode: 2 }),
  ])), 2, "a later update replaces an earlier value");
  assert.equal(exitCode(deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "x3", title: "$ make", status: "in_progress", exitCode: 2 }),
    ev({ kind: "tool_call_update", toolCallId: "x3", status: "failed", text: "late output" }),
    ev({ kind: "tool_call", toolCallId: "x3", title: "Skill: review", toolKind: "skill", status: "failed" }),
  ])), 2, "an event without one keeps the code already recorded");
  assert.equal(exitCode(deriveTimeline([
    ev({ kind: "tool_call_update", toolCallId: "x4", status: "failed", exitCode: 3 }),
  ])), 3, "an update that creates the row carries it too");
  const older = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "x5", title: "$ make", status: "in_progress" }),
    ev({ kind: "tool_call_update", toolCallId: "x5", status: "failed", text: "Exit code 2" }),
  ]);
  assert.equal("exitCode" in older[0]!, false, "an older runner's events leave the row without one");
  assert.equal(exitCode(deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "x6", title: "$ make", status: "failed",
      exitCode: "2" as unknown as number }),
  ])), undefined, "anything but an integer is not an exit code");
});

test("live, imported, and backfilled tool events share envelope timing semantics", () => {
  const streams: SessionEvent[][] = [
    [
      { id: 31, sessionId: "live", seq: 1, ts: 1_000, payload: { kind: "tool_call", toolCallId: "live", title: "Live", status: "running" } },
      { id: 32, sessionId: "live", seq: 2, ts: 4_000, payload: { kind: "tool_call_update", toolCallId: "live", status: "completed" } },
    ],
    [
      { id: 41, sessionId: "imported", seq: 1, ts: 2_000, payload: { kind: "tool_call", toolCallId: "imported", title: "Imported", status: "completed" } },
    ],
    [
      { id: 51, sessionId: "backfill", seq: 1, ts: 3_000, payload: { kind: "tool_call_update", toolCallId: "backfill", title: "Backfilled", status: "completed" } },
    ],
  ];
  const [live, imported, backfilled] = streams.map((events) => deriveTimeline(events)[0] as Extract<TimelineItem, { kind: "tool_call" }>);
  assert.deepEqual([live.startedAt, live.lastActivityAt, live.completedAt], [1_000, 4_000, 4_000]);
  assert.deepEqual([imported.startedAt, imported.lastActivityAt, imported.completedAt], [2_000, 2_000, 2_000]);
  assert.deepEqual([backfilled.startedAt, backfilled.lastActivityAt, backfilled.completedAt], [3_000, 3_000, 3_000]);
});

test("out-of-order envelope clocks never move displayed activity or completion before the start", () => {
  const message = deriveTimeline([
    { id: 61, sessionId: "clock", seq: 1, ts: 5_000, payload: { kind: "agent_message", text: "partial", messageId: "m" } },
    { id: 62, sessionId: "clock", seq: 2, ts: 4_000, payload: { kind: "agent_message", text: "complete", messageId: "m", final: true } },
  ])[0] as Extract<TimelineItem, { kind: "agent_message" }>;
  assert.deepEqual([message.createdAt, message.lastActivityAt, message.completedAt], [5_000, 5_000, 5_000]);

  const tool = deriveTimeline([
    { id: 63, sessionId: "clock", seq: 3, ts: 5_000, payload: { kind: "tool_call", toolCallId: "t", title: "Tool", status: "running" } },
    { id: 64, sessionId: "clock", seq: 4, ts: 4_000, payload: { kind: "tool_call_update", toolCallId: "t", status: "completed" } },
  ])[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.deepEqual([tool.startedAt, tool.lastActivityAt, tool.completedAt], [5_000, 5_000, 5_000]);
});

test("an authoritative nonterminal tool event reopens an out-of-order terminal placeholder", () => {
  const item = deriveTimeline([
    ev({ kind: "tool_call_update", toolCallId: "late", title: "Late", status: "completed" }),
    ev({ kind: "tool_call", toolCallId: "late", title: "Late", status: "running" }),
  ])[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.equal(item.status, "running");
  assert.equal(item.completedAt, undefined);
  assert.equal(item.lastActivityAt, item.id + 1);
});

test("stream start + authoritative tool call upsert by id instead of duplicating a row", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "task", title: "Task", toolKind: "agent", status: "pending", parentToolUseId: "outer" }),
    ev({ kind: "tool_call", toolCallId: "task", title: "Task: inspect", toolKind: "agent", status: "in_progress", text: "details", parentToolUseId: "outer" }),
  ]);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    kind: "tool_call",
    id: items[0]!.id,
    toolCallId: "task",
    title: "Task: inspect",
    toolKind: "agent",
    status: "in_progress",
    text: "details",
    parentToolUseId: "outer",
    startedAt: (items[0] as Extract<TimelineItem, { kind: "tool_call" }>).startedAt,
    lastActivityAt: (items[0] as Extract<TimelineItem, { kind: "tool_call" }>).lastActivityAt,
    // The upsert is invisible in every other field, so the row keeps the count of statements that
    // produced it — the only trace a consumer has that the provider stated this call twice (#1289).
    statementCount: 2,
    subagentRollup: undefined,
  });
});

test("tool updates preserve authoritative subagent lifecycle", () => {
  const item = deriveTimeline([
    ev({
      kind: "tool_call",
      toolCallId: "agent",
      title: "Spawn Agent",
      toolKind: "agent",
      status: "in_progress",
      subagentLifecycle: "starting",
    }),
    ev({
      kind: "tool_call_update",
      toolCallId: "agent",
      status: "in_progress",
      subagentLifecycle: "waiting",
    }),
  ])[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.equal(item.subagentLifecycle, "waiting");
});

test("groupTimeline folds reasoning + tool calls into a work block, messages stay standalone", () => {
  const items = deriveTimeline([
    ev({ kind: "user_message", text: "go" }),
    ev({ kind: "agent_thought", text: "thinking", final: true }),
    ev({ kind: "tool_call", toolCallId: "t1", title: "ls", status: "completed" }),
    ev({ kind: "agent_message", text: "the answer", final: true }),
  ]);
  const groups = groupTimeline(items);
  assert.deepEqual(
    groups.map((g) => g.kind),
    ["item", "work", "item"],
  );
  const work = groups[1];
  if (work.kind !== "work") throw new Error("expected a work block");
  assert.equal(work.items.length, 2); // reasoning + tool call
  const u = groups[0];
  const a = groups[2];
  if (u.kind !== "item" || a.kind !== "item") throw new Error("expected standalone items");
  assert.equal(u.item.kind, "user_message");
  assert.equal(a.item.kind, "agent_message"); // final answer stays out of the block
});

test("deriveSidePaneContent: empty stream is empty", () => {
  const c = deriveSidePaneContent(deriveTimeline([]));
  assert.equal(c.isEmpty, true);
  assert.deepEqual(c.plan, []);
});

test("deriveSidePaneContent: plan + artifacts (deduped by path) + tools, reflecting timeline updates", () => {
  const items = deriveTimeline([
    ev({ kind: "user_message", text: "go" }),
    ev({ kind: "plan", entries: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }] }),
    ev({ kind: "tool_call", toolCallId: "t1", title: "Edit a.ts", status: "in_progress" }),
    ev({ kind: "file_edit", path: "src/a.ts", diff: "@@ -1 +1 @@" }),
    ev({ kind: "file_edit", path: "src/a.ts", diff: "@@ -2 +2 @@" }), // same path → deduped upstream
    ev({ kind: "file_edit", path: "src/b.ts" }), // no diff
    ev({ kind: "tool_call_update", toolCallId: "t1", status: "completed" }),
    ev({ kind: "agent_message", text: "done", final: true }),
  ]);
  const c = deriveSidePaneContent(items);
  assert.equal(c.isEmpty, false);
  assert.deepEqual(c.plan.map((e) => e.status), ["completed", "in_progress"]);
  assert.deepEqual(c.artifacts, [
    { path: "src/a.ts", hasDiff: true },
    { path: "src/b.ts", hasDiff: false },
  ]);
  assert.equal(c.tools.length, 1);
  assert.deepEqual(c.tools[0], { toolCallId: "t1", title: "Edit a.ts", status: "completed" }); // update applied
});

test("per-turn worktree diffs stay distinct (no path dedupe for the synthetic capture)", () => {
  const items = deriveTimeline([
    ev({ kind: "file_edit", path: "worktree", diff: "diff turn 1" }),
    ev({ kind: "file_edit", path: "worktree", diff: "diff turn 2" }),
    ev({ kind: "file_edit", path: "src/a.ts", diff: "v1" }),
    ev({ kind: "file_edit", path: "src/a.ts", diff: "v2" }),
  ]);
  const edits = items.filter((i) => i.kind === "file_edit");
  assert.equal(edits.length, 3, "two worktree deltas + one coalesced per-file edit");
  assert.deepEqual(
    edits.map((e) => (e as { diff?: string }).diff),
    ["diff turn 1", "diff turn 2", "v2"],
  );
});

test("side pane collapses per-turn worktree deltas into one Files entry", () => {
  const items = deriveTimeline([
    ev({ kind: "file_edit", path: "worktree", diff: "turn 1" }),
    ev({ kind: "file_edit", path: "worktree", diff: "turn 2" }),
    ev({ kind: "file_edit", path: "src/a.ts", diff: "v1" }),
  ]);
  const pane = deriveSidePaneContent(items);
  assert.equal(pane.artifacts.length, 2, "one collapsed worktree entry + one real file");
  assert.deepEqual(
    pane.artifacts.map((a) => a.path).sort(),
    ["src/a.ts", "worktree"],
  );
});

test("question resolution projection preserves submitted, replacement, and Parent Control provenance", () => {
  const questions = [{ id: "Which?", question: "Which?", options: [{ label: "A" }, { label: "B" }] }];
  const items = deriveTimeline([
    ev({ kind: "question_request", requestId: "submitted", questions }),
    ev({
      kind: "question_resolved", requestId: "submitted", answered: true,
      resolutionReason: "submitted", resolvedByParentSessionId: "parent-session",
    }),
    ev({ kind: "question_request", requestId: "replaced", questions }),
    ev({ kind: "question_resolved", requestId: "replaced", answered: false, resolutionReason: "replaced" }),
  ]);
  assert.equal(items.length, 2);
  const submitted = items[0] as Extract<import("./timeline.js").TimelineItem, { kind: "question" }>;
  const replaced = items[1] as Extract<import("./timeline.js").TimelineItem, { kind: "question" }>;
  assert.equal(submitted.answered, true);
  assert.equal(submitted.resolutionReason, "submitted");
  assert.equal(submitted.resolvedByParentSessionId, "parent-session");
  assert.equal(replaced.answered, false);
  assert.equal(replaced.resolutionReason, "replaced");
});

test("permission resolution reasons and Parent Control provenance survive timeline projection", () => {
  const items = deriveTimeline([
    ev({
      kind: "permission_request",
      requestId: "p-provider",
      title: "Approve command",
      options: [{ optionId: "allow", name: "Allow" }],
    }),
    ev({
      kind: "permission_resolved",
      requestId: "p-provider",
      optionId: null,
      resolutionReason: "provider_resolved",
      resolvedByParentSessionId: "parent-session",
    }),
  ]);
  const permission = items[0] as Extract<import("./timeline.js").TimelineItem, { kind: "permission" }>;
  assert.equal(permission.resolvedOptionId, null);
  assert.equal(permission.resolutionReason, "provider_resolved");
  assert.equal(permission.resolvedByParentSessionId, "parent-session");
});

test("each permission occurrence keeps the decider its own resolution recorded (#2628)", () => {
  const request = () => ev({
    kind: "permission_request",
    requestId: "0",
    title: "Run Command",
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  });
  const items = deriveTimeline([
    request(),
    ev({ kind: "permission_resolved", requestId: "0", optionId: "allow", resolvedBy: { kind: "user", userId: "usr_grace" } }),
    request(),
    ev({ kind: "permission_resolved", requestId: "0", optionId: "allow", resolvedBy: { kind: "policy", policyId: "allow-reads" } }),
    request(),
    ev({ kind: "permission_resolved", requestId: "0", optionId: "allow" }),
  ]) as Array<Extract<import("./timeline.js").TimelineItem, { kind: "permission" }>>;
  assert.deepEqual(items.map((item) => item.resolvedBy), [
    { kind: "user", userId: "usr_grace" },
    { kind: "policy", policyId: "allow-reads" },
    undefined,
  ]);
});

test("permission context rides into the timeline item", () => {
  const items = deriveTimeline([
    ev({
      kind: "permission_request",
      requestId: "p1",
      title: "Bash: rm -rf build",
      options: [{ optionId: "allow", name: "Allow" }],
      context: { toolName: "Bash", input: "rm -rf build" },
    }),
  ]);
  const p = items[0] as Extract<import("./timeline.js").TimelineItem, { kind: "permission" }>;
  assert.equal(p.context?.input, "rm -rf build");
});

test("repeated pending permission requests update one stable transcript row", () => {
  const builder = new TimelineBuilder();
  builder.push(ev({
    kind: "permission_request",
    requestId: "p1",
    title: "First Title",
    options: [{ optionId: "first", name: "First" }],
    context: { toolName: "Bash", input: "first guidance" },
  }));
  const first = builder.snapshot();
  const update = ev({
    kind: "permission_request",
    requestId: "p1",
    title: "Updated Title",
    options: [{ optionId: "updated", name: "Updated" }],
    context: { toolName: "Bash", input: "updated guidance" },
  });
  builder.push(update);
  const updated = builder.snapshot();

  assert.equal(updated.length, 1);
  assert.equal(updated[0]?.id, first[0]?.id, "the transcript position retains its original identity");
  assert.deepEqual(updated[0], {
    kind: "permission",
    id: first[0]!.id,
    requestId: "p1",
    title: "Updated Title",
    options: [{ optionId: "updated", name: "Updated" }],
    context: { toolName: "Bash", input: "updated guidance" },
    // When the request now on the row was raised, for the Request Card's head line (#2179).
    createdAt: update.ts,
    resolvedOptionId: undefined,
    resolutionReason: undefined,
  });
  assert.deepEqual(timelineSnapshotDelta(updated)?.dirtyIndexes, [0]);
});

test("authentication request identity changes coalesce until the current request resolves", () => {
  const events = [
    ev({
      kind: "permission_request",
      requestId: "provider-auth:recovery",
      title: "Authentication Required — Claude Code",
      options: [{ optionId: "auth:login", name: "Start Sign-In" }],
      purpose: "authentication",
      context: { toolName: "Claude Code", input: "Sign in." },
    }),
    ev({ kind: "agent_message", text: "The row must stay before this message.", final: true }),
    ev({
      kind: "permission_request",
      requestId: "provider-auth:recovery:login-operation",
      title: "Signing In — Claude Code",
      options: [{ optionId: "auth:cancel", name: "Cancel Sign-In" }],
      purpose: "authentication",
      context: { toolName: "Claude Code", input: "Provider-owned sign-in is active." },
    }),
    ev({
      kind: "permission_resolved",
      requestId: "provider-auth:recovery",
      optionId: "auth:login",
    }),
    ev({
      kind: "permission_request",
      requestId: "provider-auth:recovery",
      title: "Authentication Required — Claude Code",
      options: [{ optionId: "auth:revalidate", name: "Recheck Authentication" }],
      purpose: "authentication",
      context: { toolName: "Claude Code", input: "Sign-in finished; recheck authentication." },
    }),
    ev({
      kind: "permission_resolved",
      requestId: "provider-auth:recovery",
      optionId: "auth:revalidate",
      resolutionReason: "submitted",
    }),
  ];

  const projected = deriveTimeline(events);
  const permissions = projected.filter(
    (item): item is Extract<TimelineItem, { kind: "permission" }> => item.kind === "permission",
  );
  assert.equal(permissions.length, 1);
  assert.equal(projected[0]?.kind, "permission", "updates do not move the original row");
  assert.deepEqual(permissions[0], {
    kind: "permission",
    id: events[0]!.seq,
    requestId: "provider-auth:recovery",
    title: "Authentication Required — Claude Code",
    options: [{ optionId: "auth:revalidate", name: "Recheck Authentication" }],
    context: { toolName: "Claude Code", input: "Sign-in finished; recheck authentication." },
    createdAt: events[4]!.ts,
    resolvedOptionId: "auth:revalidate",
    resolutionReason: "submitted",
    resolvedAt: events.at(-1)!.ts,
  });

  const live = new TimelineBuilder();
  for (const event of events) live.push(event);
  assert.deepEqual(live.snapshot(), projected, "live streaming and replay produce the same timeline");
});

test("a later authentication recovery creates a new historical card after resolution", () => {
  const items = deriveTimeline([
    ev({
      kind: "permission_request",
      requestId: "provider-auth:first",
      title: "Authentication Required — Claude Code",
      options: [{ optionId: "auth:dismiss", name: "Dismiss Recovery" }],
      purpose: "authentication",
    }),
    ev({ kind: "permission_resolved", requestId: "provider-auth:first", optionId: "auth:dismiss" }),
    ev({
      kind: "permission_request",
      requestId: "provider-auth:second",
      title: "Authentication Required — Claude Code",
      options: [{ optionId: "auth:revalidate", name: "Recheck Authentication" }],
      purpose: "authentication",
    }),
  ]);
  const permissions = items.filter((item) => item.kind === "permission");
  assert.equal(permissions.length, 2);
  assert.deepEqual(
    permissions.map((item) => [item.requestId, item.resolvedOptionId]),
    [["provider-auth:first", "auth:dismiss"], ["provider-auth:second", undefined]],
  );
});

test("allowed review decisions collapse inside their turn work while preserving audit details", () => {
  const items = deriveTimeline([
    ev({ kind: "user_message", text: "Inspect the repository" }),
    ev({
      kind: "review_decision",
      reviewId: "review-1",
      reviewer: { kind: "agent", id: "codex-guardian" },
      outcome: "allowed",
      riskLevel: "low",
      rationale: "read-only operation",
    }),
    ev({ kind: "tool_call", toolCallId: "tool-1", title: "Search", status: "completed" }),
  ]);
  assert.equal(items.length, 3);
  assert.deepEqual(items[1], {
    kind: "review_decision",
    id: items[1]!.id,
    reviewId: "review-1",
    reviewer: { kind: "agent", id: "codex-guardian" },
    outcome: "allowed",
    riskLevel: "low",
    rationale: "read-only operation",
    createdAt: items[1]!.id,
  });
  const groups = groupTimeline(items);
  assert.deepEqual(groups.map((group) => group.kind), ["item", "work"]);
  assert.deepEqual(groups[1]!.kind === "work" ? groups[1]!.items.map((item) => item.kind) : [], [
    "review_decision",
    "tool_call",
  ]);
});

test("native policy-hook decisions retain the runner sequence between exact tool lifecycle events", () => {
  const tool = ev({ kind: "tool_call", toolCallId: "tool-native", title: "Write", status: "pending" });
  const decision = ev({
    kind: "policy_hook_decision",
    auditId: "audit-native",
    requestId: "hook-native",
    stage: "resolution",
    outcome: "allowed",
    actor: { kind: "human", id: "device-1" },
    governancePolicyId: "policy-native",
    toolCallId: "tool-native",
  });
  const update = ev({ kind: "tool_call_update", toolCallId: "tool-native", status: "completed" });
  const items = deriveTimeline([tool, decision, update]);

  assert.deepEqual(items.map((item) => item.kind), ["tool_call", "governance_decision"]);
  const native = items[1];
  assert.ok(native?.kind === "governance_decision");
  assert.equal(native.id, decision.seq);
  assert.deepEqual(native.decision, {
    outcome: "allowed",
    actor: { kind: "member", userId: "device-1" },
    detail: "The suspended tool invocation resumed.",
    auditId: "audit-native",
    requestId: "hook-native",
    policyId: "policy-native",
    timestamp: decision.ts,
  });
});

test("native policy-hook decisions render policy allows and abandoned approvals", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "tool-allow", title: "Read", status: "pending" }),
    ev({
      kind: "policy_hook_decision",
      auditId: "audit-allow",
      requestId: "hook-allow",
      stage: "resolution",
      outcome: "allowed",
      actor: { kind: "policy", id: "allow-read" },
      toolCallId: "tool-allow",
    }),
    ev({ kind: "tool_call", toolCallId: "tool-aborted", title: "Write", status: "pending" }),
    ev({
      kind: "policy_hook_decision",
      auditId: "audit-aborted",
      requestId: "hook-aborted",
      stage: "resolution",
      outcome: "aborted",
      actor: { kind: "system", id: "session-stopped" },
      toolCallId: "tool-aborted",
    }),
    ev({ kind: "tool_call", toolCallId: "tool-policy-aborted", title: "Edit", status: "pending" }),
    ev({
      kind: "policy_hook_decision",
      auditId: "audit-policy-aborted",
      requestId: "hook-policy-aborted",
      stage: "resolution",
      outcome: "aborted",
      actor: { kind: "policy", id: "policy-stopped" },
      toolCallId: "tool-policy-aborted",
    }),
  ]);
  const decisions = items.flatMap((item) => item.kind === "governance_decision" ? [item.decision] : []);
  assert.deepEqual(decisions.map((decision) => decision.outcome), ["allowed", "ended_early", "ended_early"]);
  assert.deepEqual(decisions[0]!.actor, { kind: "policy", policyId: "allow-read" });
  assert.deepEqual(decisions.at(-1), {
    ...governanceAuditPresentation({
      auditId: "x", requestId: "x", approvalKind: "policy_hook", stage: "resolution", outcome: "aborted",
      actor: { kind: "policy", id: "policy-stopped" }, scope: { sessionId: "s", runnerId: "r" }, timestamp: 0,
    }),
    auditId: "audit-policy-aborted",
    requestId: "hook-policy-aborted",
    timestamp: decisions.at(-1)!.timestamp,
  }, "native and audit outcomes agree for aborts");
});

test("native policy-hook system denials identify the fail-closed safety boundary", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "tool-fail-closed", title: "Write", status: "pending" }),
    ev({
      kind: "policy_hook_decision",
      auditId: "audit-fail-closed",
      requestId: "hook-fail-closed",
      stage: "resolution",
      outcome: "denied",
      actor: { kind: "system", id: "decision-history-unavailable" },
      toolCallId: "tool-fail-closed",
    }),
  ]);
  const decision = items.find((item) => item.kind === "governance_decision");
  assert.ok(decision?.kind === "governance_decision");
  assert.equal(decision.decision.outcome, "blocked");
  assert.equal(decision.decision.detail,
    "The tool was denied because its approval could not be completed safely.");
  assert.deepEqual(decision.decision.actor, { kind: "wollipog" }, "decided by Wollipog, never the system id");
});

test("routine native policy-hook allows stay inside one Worked block across tools", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "tool-one", title: "Read", status: "pending" }),
    ev({
      kind: "policy_hook_decision",
      auditId: "audit-one",
      requestId: "hook-one",
      stage: "resolution",
      outcome: "allowed",
      actor: { kind: "policy", id: "allow-read" },
      toolCallId: "tool-one",
    }),
    ev({ kind: "tool_call", toolCallId: "tool-two", title: "Write", status: "pending" }),
    ev({
      kind: "policy_hook_decision",
      auditId: "audit-two",
      requestId: "hook-two",
      stage: "resolution",
      outcome: "allowed",
      actor: { kind: "human", id: "device-1" },
      toolCallId: "tool-two",
    }),
  ]);
  const groups = groupTimeline(items);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]?.kind === "work" ? groups[0].items.map((item) => item.kind) : [], [
    "tool_call", "governance_decision", "tool_call", "governance_decision",
  ]);
});

test("exceptional automated review outcomes stay prominent and split allowed summaries", () => {
  const items = deriveTimeline([
    ev({
      kind: "review_decision",
      reviewId: "allowed-before",
      reviewer: { kind: "policy", id: "routine" },
      outcome: "allowed",
    }),
    ev({
      kind: "review_decision",
      reviewId: "denied",
      reviewer: { kind: "agent", id: "guardian" },
      outcome: "denied",
      riskLevel: "high",
    }),
    ev({
      kind: "review_decision",
      reviewId: "allowed-after",
      reviewer: { kind: "policy", id: "routine" },
      outcome: "allowed",
    }),
  ]);

  const groups = groupTimeline(items);
  assert.deepEqual(groups.map((group) => group.kind), ["work", "item", "work"]);
  assert.equal(groups[1]!.kind === "item" ? groups[1]!.item.kind : null, "review_decision");
});

test("checkpoint + checkpoint_restored render as standalone divider items", () => {
  const items = deriveTimeline([
    ev({ kind: "checkpoint", turn: 1, tree: "abc" }),
    ev({ kind: "agent_message", text: "working…" }),
    ev({ kind: "checkpoint_restored", turn: 1 }),
  ]);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["checkpoint", "agent_message", "checkpoint_restored"],
  );
  const groups = groupTimeline(items);
  assert.ok(groups.every((g) => g.kind === "item" || !g.items.some((i) => i.kind === "checkpoint")),
    "checkpoints never fold into Worked blocks");
});

test("conversation fork points and provenance render as standalone timeline items", () => {
  const items = deriveTimeline([
    ev({ kind: "conversation_checkpoint", turn: 2 }),
    ev({ kind: "conversation_forked", sourceSessionId: "s_source", turn: 2 }),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["conversation_checkpoint", "conversation_forked"]);
  assert.ok(groupTimeline(items).every((group) => group.kind === "item"));
});

test("a provider compaction renders as a standalone history boundary (#1224)", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "before", final: true }),
    ev({ kind: "context_compacted", trigger: "manual", preTokens: 48213 }),
    ev({ kind: "agent_message", text: "after", final: true }),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["agent_message", "context_compacted", "agent_message"]);
  assert.deepEqual(items[1], { kind: "context_compacted", id: items[1]!.id, trigger: "manual", preTokens: 48213 });
});

test("provider account switches render as standalone timeline boundaries", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "before", final: true }),
    ev({
      kind: "provider_account_switched",
      providerAccountId: "personal",
      providerAccountLabel: "Personal",
    }),
    ev({ kind: "user_message", text: "after" }),
  ]);
  const switched = items.find((item) => item.kind === "provider_account_switched");
  assert.deepEqual(switched, {
    kind: "provider_account_switched",
    id: switched?.id,
    providerAccountId: "personal",
    providerAccountLabel: "Personal",
  });
  assert.ok(groupTimeline(items).some((group) =>
    group.kind === "item" && group.item.kind === "provider_account_switched"));
  const automatic = deriveTimeline([ev({
    kind: "provider_account_switched",
    providerAccountId: "work",
    providerAccountLabel: "Work",
    automatic: true,
  })])[0];
  assert.deepEqual(automatic, {
    kind: "provider_account_switched",
    id: automatic?.id,
    providerAccountId: "work",
    providerAccountLabel: "Work",
    automatic: true,
  });
});

test("automatic account switch notices ignore initial and earlier history but announce live events", () => {
  const initial = advanceAutomaticAccountSwitchNotice({
    sessionId: "s", seenThroughEventId: 0, initialized: false,
  }, {
    sessionId: "s",
    historyReady: true,
    loadedEventHighWater: 100,
    items: [{ kind: "provider_account_switched", id: 80, providerAccountId: "old",
      providerAccountLabel: "Old", automatic: true }],
  });
  assert.equal(initial.providerAccountLabel, undefined);
  assert.equal(initial.state.seenThroughEventId, 100);

  const earlier = advanceAutomaticAccountSwitchNotice(initial.state, {
    sessionId: "s",
    historyReady: true,
    loadedEventHighWater: 100,
    items: [{ kind: "provider_account_switched", id: 40, providerAccountId: "older",
      providerAccountLabel: "Older", automatic: true }],
  });
  assert.equal(earlier.providerAccountLabel, undefined);

  const live = advanceAutomaticAccountSwitchNotice(earlier.state, {
    sessionId: "s",
    historyReady: true,
    loadedEventHighWater: 101,
    items: [{ kind: "provider_account_switched", id: 101, providerAccountId: "backup",
      providerAccountLabel: "Backup", automatic: true }],
  });
  assert.equal(live.providerAccountLabel, "Backup");
  assert.equal(live.state.seenThroughEventId, 101);
  assert.equal(advanceAutomaticAccountSwitchNotice(live.state, {
    sessionId: "s",
    historyReady: true,
    loadedEventHighWater: 101,
    items: [{ kind: "provider_account_switched", id: 101, providerAccountId: "backup",
      providerAccountLabel: "Backup", automatic: true }],
  }).providerAccountLabel, undefined);
});

test("only a matching completed provider checkpoint makes a user message edit-addressable", () => {
  const items = deriveTimeline([
    ev({ kind: "user_message", text: "completed one" }),
    ev({ kind: "conversation_checkpoint", turn: 1 }),
    ev({ kind: "user_message", text: "cancelled two" }),
    ev({ kind: "error", message: "cancelled" }),
    ev({ kind: "user_message", text: "completed three" }),
    ev({ kind: "conversation_checkpoint", turn: 3 }),
  ]);
  const users = items.filter((item): item is Extract<TimelineItem, { kind: "user_message" }> => item.kind === "user_message");
  assert.deepEqual(users.map((item) => [item.text, item.turn]), [
    ["completed one", 1],
    ["cancelled two", undefined],
    ["completed three", 3],
  ]);
});

test("nestSubagents: a subagent's items nest under the Task tool call that spawned them", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "task1", title: "Task: explore", status: "in_progress" }),
    ev({ kind: "agent_message", text: "looking around", parentToolUseId: "task1" }),
    ev({ kind: "tool_call", toolCallId: "grep1", title: "Grep", status: "in_progress", parentToolUseId: "task1" }),
    ev({ kind: "tool_call_update", toolCallId: "grep1", status: "completed", parentToolUseId: "task1" }),
    ev({ kind: "command_output", text: "child command output", parentToolUseId: "task1" }),
    ev({ kind: "agent_message", text: "done exploring" }), // top-level, after the subagent
  ]);
  const nested = nestSubagents(items);
  // Top level: the Task call + the trailing top-level message. The subagent items are gone from
  // the top level and live under the Task call's children.
  assert.deepEqual(nested.map((i) => i.kind), ["tool_call", "agent_message"]);
  const task = nested[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.equal(task.toolCallId, "task1");
  assert.equal(task.children?.length, 3, "message + the (merged) grep call + attributed command output");
  assert.deepEqual(task.children?.map((c) => c.kind), ["agent_message", "tool_call", "command_output"]);
  assert.equal((nested[1] as { text: string }).text, "done exploring");
});

test("nestSubagents: no-op (same array identity) when nothing claims a parent", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "t1", title: "Grep", status: "completed" }),
    ev({ kind: "agent_message", text: "hi" }),
  ]);
  assert.equal(nestSubagents(items), items, "returns the same array when there are no subagents");
});

test("nestSubagents: an orphan child (parent not present) stays at the top level", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "orphaned child", parentToolUseId: "missing-task" }),
  ]);
  const nested = nestSubagents(items);
  assert.equal(nested.length, 1);
  assert.equal(nested[0]!.kind, "agent_message");
});

test("nestSubagents: two subagents keep their own children (no cross-contamination)", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "A", title: "Task A", status: "in_progress" }),
    ev({ kind: "tool_call", toolCallId: "B", title: "Task B", status: "in_progress" }),
    ev({ kind: "agent_thought", text: "A thinks", parentToolUseId: "A" }),
    ev({ kind: "agent_thought", text: "B thinks", parentToolUseId: "B" }),
  ]);
  const nested = nestSubagents(items);
  assert.equal(nested.length, 2);
  const a = nested.find((i) => i.kind === "tool_call" && i.toolCallId === "A") as Extract<TimelineItem, { kind: "tool_call" }>;
  const b = nested.find((i) => i.kind === "tool_call" && i.toolCallId === "B") as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.equal((a.children?.[0] as { text: string }).text, "A thinks");
  assert.equal((b.children?.[0] as { text: string }).text, "B thinks");
});

test("nestSubagents: recursively nests an agent task spawned by another agent", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "outer", title: "Task: outer", toolKind: "agent", status: "in_progress" }),
    ev({ kind: "tool_call", toolCallId: "inner", title: "Task: inner", toolKind: "agent", status: "in_progress", parentToolUseId: "outer" }),
    ev({ kind: "agent_message", text: "deep result", parentToolUseId: "inner" }),
  ]);
  const nested = nestSubagents(items);
  assert.equal(nested.length, 1);
  const outer = nested[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  const inner = outer.children?.[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.equal(inner.toolCallId, "inner");
  assert.equal((inner.children?.[0] as { text: string }).text, "deep result");
});

test("nestSubagents: resolves a parent that appears later in a backfilled transcript", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "historical child", parentToolUseId: "task" }),
    ev({ kind: "tool_call", toolCallId: "task", title: "Task", toolKind: "agent", status: "completed" }),
  ]);
  const nested = nestSubagents(items);
  assert.equal(nested.length, 1);
  assert.equal(((nested[0] as Extract<TimelineItem, { kind: "tool_call" }>).children?.[0] as { text: string }).text, "historical child");
});

test("nestSubagents: cyclic, self-parented, and duplicate-parent input remains visible and finite", () => {
  const items: TimelineItem[] = [
    { kind: "tool_call", id: 1, toolCallId: "A", title: "A", text: "", status: "in_progress", parentToolUseId: "B" },
    { kind: "tool_call", id: 2, toolCallId: "B", title: "B", text: "", status: "in_progress", parentToolUseId: "A" },
    { kind: "tool_call", id: 3, toolCallId: "self", title: "self", text: "", status: "in_progress", parentToolUseId: "self" },
    { kind: "tool_call", id: 4, toolCallId: "dup", title: "dup 1", text: "", status: "completed" },
    { kind: "tool_call", id: 5, toolCallId: "dup", title: "dup 2", text: "", status: "completed" },
    { kind: "agent_message", id: 6, text: "ambiguous", parentToolUseId: "dup" },
  ];
  const nested = nestSubagents(items);
  assert.equal(nested.length, items.length, "bad parent graphs stay flat instead of dropping items");
  assert.ok(nested.every((item) => item.kind !== "tool_call" || !item.children));
});

test("SubagentTreeProjector preserves old subtree identity across unrelated stream deltas", () => {
  const projector = new SubagentTreeProjector();
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "task", title: "Task", toolKind: "agent", status: "in_progress" }),
    ev({ kind: "agent_message", text: "child", parentToolUseId: "task" }),
  ]);
  const first = projector.project(items);
  const second = projector.project([...items, { kind: "agent_message", id: 999_999, text: "unrelated top-level delta" }]);
  assert.equal(second[0], first[0], "the unchanged parent and children array are structurally shared");
  assert.equal(
    (second[0] as Extract<TimelineItem, { kind: "tool_call" }>).children,
    (first[0] as Extract<TimelineItem, { kind: "tool_call" }>).children,
  );
});

test("SubagentTreeProjector invalidates only a changed deep ancestry branch", () => {
  const projector = new SubagentTreeProjector();
  const items: TimelineItem[] = [
    { kind: "tool_call", id: 1, toolCallId: "A", title: "A", text: "", status: "in_progress" },
    { kind: "tool_call", id: 2, toolCallId: "A-inner", title: "A inner", text: "", status: "in_progress", parentToolUseId: "A" },
    { kind: "agent_message", id: 3, text: "old", parentToolUseId: "A-inner" },
    { kind: "tool_call", id: 4, toolCallId: "B", title: "B", text: "", status: "in_progress" },
    { kind: "agent_message", id: 5, text: "stable", parentToolUseId: "B" },
  ];
  const first = projector.project(items);
  const updated = [...items];
  updated[2] = { ...updated[2] as Extract<TimelineItem, { kind: "agent_message" }>, text: "new" };
  const second = projector.project(updated);
  assert.notEqual(second[0], first[0], "the changed deep child's outer ancestor is cloned");
  assert.equal(second[1], first[1], "the unrelated sibling subtree preserves identity");
});

test("builder adds attributed token and duration rollups to the spawning agent task", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "task", title: "Task", toolKind: "agent", status: "in_progress" }),
    ev({ kind: "token_usage", inputTokens: 10, outputTokens: 4, cachedInputTokens: 3, costUsd: 0.02, durationMs: 1250, parentToolUseId: "task" }),
    ev({ kind: "tool_call_update", toolCallId: "task", status: "completed" }),
  ]);
  const task = items[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.deepEqual(task.subagentRollup, { inputTokens: 10, outputTokens: 4, cachedInputTokens: 3, costUsd: 0.02, durationMs: 1250 });
});

test("builder retains an out-of-order historical rollup until its parent task appears", () => {
  const items = deriveTimeline([
    ev({ kind: "token_usage", inputTokens: 8, outputTokens: 3, parentToolUseId: "late-task" }),
    ev({ kind: "tool_call", toolCallId: "late-task", title: "Task", toolKind: "agent", status: "completed" }),
  ]);
  const task = items[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.deepEqual(task.subagentRollup, { inputTokens: 8, outputTokens: 3 });
});

test("builder drains a pending rollup when an orphan tool update materializes the parent", () => {
  const items = deriveTimeline([
    ev({ kind: "token_usage", inputTokens: 5, outputTokens: 2, parentToolUseId: "update-only-task" }),
    ev({ kind: "tool_call_update", toolCallId: "update-only-task", title: "Task", status: "completed" }),
  ]);
  const task = items[0] as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.deepEqual(task.subagentRollup, { inputTokens: 5, outputTokens: 2 });
});

test("subagent agent_message chunks coalesce only within the same parent", () => {
  const items = deriveTimeline([
    ev({ kind: "agent_message", text: "top " }),
    ev({ kind: "agent_message", text: "level", parentToolUseId: undefined }),
    ev({ kind: "agent_message", text: "sub1 ", parentToolUseId: "task1" }),
    ev({ kind: "agent_message", text: "sub2", parentToolUseId: "task1" }),
  ]);
  // The two top-level chunks merge; the two subagent chunks merge; but a top→sub switch does not.
  assert.equal(items.length, 2);
  assert.equal((items[0] as { text: string }).text, "top level");
  assert.equal((items[1] as { text: string }).text, "sub1 sub2");
  assert.equal((items[1] as { parentToolUseId?: string }).parentToolUseId, "task1");
});

test("builder: a subagent file_edit of the same path stays distinct from the top-level one", () => {
  const items = deriveTimeline([
    ev({ kind: "file_edit", path: "src/a.ts" }), // top-level, no diff
    ev({ kind: "tool_call", toolCallId: "task1", title: "Task", status: "in_progress" }), // the parent
    ev({ kind: "file_edit", path: "src/a.ts", parentToolUseId: "task1" }), // subagent, same path
  ]);
  // Two distinct rows — the subagent edit is NOT swallowed by the top-level's path dedupe.
  const edits = items.filter((i) => i.kind === "file_edit") as Extract<TimelineItem, { kind: "file_edit" }>[];
  assert.equal(edits.length, 2);
  assert.equal(edits[0]!.parentToolUseId, undefined);
  assert.equal(edits[1]!.parentToolUseId, "task1");
  // ...and after nesting, the subagent's edit sits under its Task call, not top-level.
  const nested = nestSubagents(items);
  assert.equal(nested.filter((i) => i.kind === "file_edit").length, 1, "only the top-level edit stays top-level");
  const task = nested.find((i) => i.kind === "tool_call") as Extract<TimelineItem, { kind: "tool_call" }>;
  assert.equal(task.children?.length, 1, "the subagent edit nests under the Task call");
});

test("builder: progressive edits to one file WITHIN a parent still coalesce", () => {
  const items = deriveTimeline([
    ev({ kind: "file_edit", path: "src/a.ts", parentToolUseId: "task1" }),
    ev({ kind: "file_edit", path: "src/a.ts", diff: "@@ later @@", parentToolUseId: "task1" }),
  ]);
  const edits = items.filter((i) => i.kind === "file_edit") as Extract<TimelineItem, { kind: "file_edit" }>[];
  assert.equal(edits.length, 1, "same (parent, path) coalesces");
  assert.equal(edits[0]!.diff, "@@ later @@");
});

test("builder: a subagent plan does not overwrite the top-level plan (one plan per parent)", () => {
  const items = deriveTimeline([
    ev({ kind: "plan", entries: [{ content: "top task", status: "pending" }] }),
    ev({ kind: "plan", entries: [{ content: "sub task", status: "in_progress" }], parentToolUseId: "task1" }),
    ev({ kind: "plan", entries: [{ content: "top task", status: "completed" }] }), // update top-level
  ]);
  const plans = items.filter((i) => i.kind === "plan") as Extract<TimelineItem, { kind: "plan" }>[];
  assert.equal(plans.length, 2, "top-level and subagent plans are distinct");
  const top = plans.find((p) => p.parentToolUseId === undefined)!;
  const sub = plans.find((p) => p.parentToolUseId === "task1")!;
  assert.equal(top.entries[0]!.status, "completed", "the top-level plan updated in place");
  assert.equal(sub.entries[0]!.content, "sub task", "the subagent plan is untouched");
});

test("builder: one plan card per turn keeps the turn's earlier versions; a later turn's revision gets its own card", () => {
  const plan = (...statuses: ("pending" | "in_progress" | "completed")[]) => ev({
    kind: "plan",
    entries: statuses.map((status, index) => ({ content: `step ${index + 1}`, status })),
  });
  const items = deriveTimeline([
    ev({ kind: "user_message", text: "first" }),
    plan("pending", "pending", "pending"),
    ev({ kind: "tool_call", toolCallId: "read", title: "Read", status: "completed" }),
    plan("completed", "in_progress", "pending"),
    plan("completed", "completed", "in_progress"),
    // An unchanged re-statement is not a revision: it adds no version.
    plan("completed", "completed", "in_progress"),
    ev({ kind: "user_message", text: "second" }),
    // Unchanged since the last turn: no card in this turn.
    plan("completed", "completed", "in_progress"),
    ev({ kind: "user_message", text: "third" }),
    plan("completed", "completed", "completed"),
  ]);
  const kinds = items.map((item) => item.kind === "user_message" ? `user:${item.text}` : item.kind);
  assert.deepEqual(kinds, ["user:first", "plan", "tool_call", "user:second", "user:third", "plan"]);
  const [first, third] = items.filter((item): item is Extract<TimelineItem, { kind: "plan" }> => item.kind === "plan");
  assert.deepEqual(first!.entries.map((entry) => entry.status), ["completed", "completed", "in_progress"]);
  assert.deepEqual(first!.history?.map((version) => version.map((entry) => entry.status)), [
    ["pending", "pending", "pending"],
    ["completed", "in_progress", "pending"],
  ]);
  assert.deepEqual(third!.entries.map((entry) => entry.status), ["completed", "completed", "completed"]);
  assert.equal(third!.history, undefined);
  assert.deepEqual(deriveSidePaneContent(items).plan.map((entry) => entry.status), ["completed", "completed", "completed"],
    "the side pane shows the latest plan");
});

test("builder: a steer stays in its turn's plan card; an automatic continuation opens a new one", () => {
  const items = deriveTimeline([
    ev({ kind: "user_message", text: "first" }),
    ev({ kind: "plan", entries: [{ content: "a", status: "pending" }] }),
    ev({ kind: "user_message", text: "steer", deliveryIntent: "steer", submissionId: "s1" }),
    ev({ kind: "plan", entries: [{ content: "a", status: "in_progress" }] }),
    ev({ kind: "conversation_checkpoint", turn: 1 }),
    ev({ kind: "plan", entries: [{ content: "a", status: "completed" }] }),
  ]);
  const plans = items.filter((item): item is Extract<TimelineItem, { kind: "plan" }> => item.kind === "plan");
  assert.equal(plans.length, 2);
  assert.equal(plans[0]!.history?.length, 1);
  assert.equal(plans[1]!.entries[0]!.status, "completed");
});

test("builder: an async answer that starts a turn opens a new plan card", () => {
  const items = deriveTimeline([
    ev({ kind: "user_message", text: "first" }),
    ev({ kind: "plan", entries: [{ content: "a", status: "in_progress" }] }),
    ev({ kind: "question_resolved", requestId: "q1", answered: true, startsTurn: true }),
    ev({ kind: "plan", entries: [{ content: "a", status: "completed" }] }),
  ]);
  const plans = items.filter((item): item is Extract<TimelineItem, { kind: "plan" }> => item.kind === "plan");
  assert.equal(plans.length, 2);
  assert.equal(plans[0]!.entries[0]!.status, "in_progress", "the interrupted turn's card keeps its own plan");
  assert.equal(plans[1]!.history, undefined);
});

test("nestSubagents does not mutate its input array or items", () => {
  const items = deriveTimeline([
    ev({ kind: "tool_call", toolCallId: "task1", title: "Task", status: "in_progress" }),
    ev({ kind: "agent_message", text: "child", parentToolUseId: "task1" }),
  ]);
  const snapshotBefore = items.map((i) => ({ ...i }));
  const parentBefore = items[0];
  nestSubagents(items);
  // The input array's items keep their identity + shape; the parent isn't given children in place.
  assert.equal(items[0], parentBefore);
  assert.equal((items[0] as Extract<TimelineItem, { kind: "tool_call" }>).children, undefined);
  assert.deepEqual(items.map((i) => ({ ...i })), snapshotBefore);
});

test("deriveSidePaneContent: the side pane shows the TOP-LEVEL plan, not a subagent's", () => {
  // Subagent plans first, top-level plan arrives later — the pane must show the top-level one.
  const sub = deriveSidePaneContent(
    deriveTimeline([
      ev({ kind: "plan", entries: [{ content: "sub work", status: "in_progress" }], parentToolUseId: "task1" }),
      ev({ kind: "plan", entries: [{ content: "top work", status: "pending" }] }),
    ]),
  );
  assert.equal(sub.plan[0]!.content, "top work");

  // A subagent-only turn (no top-level plan) still surfaces the subagent's plan rather than nothing.
  const only = deriveSidePaneContent(
    deriveTimeline([ev({ kind: "plan", entries: [{ content: "sub only", status: "pending" }], parentToolUseId: "task1" })]),
  );
  assert.equal(only.plan[0]!.content, "sub only");
});

test("a turn's parentless usage is stamped on its user message and later reports add to it", () => {
  const items = deriveTimeline([
    { id: 1, sessionId: "s", seq: 1, ts: 1_000, payload: { kind: "user_message", text: "go", images: [] } },
    { id: 2, sessionId: "s", seq: 2, ts: 1_500, payload: { kind: "token_usage", inputTokens: 100, outputTokens: 40, cachedInputTokens: 900, cacheCreationInputTokens: 50, costUsd: 0.02, model: "claude-fable-5-1", parentToolUseId: "sub" } },
    { id: 3, sessionId: "s", seq: 3, ts: 2_000, payload: { kind: "token_usage", inputTokens: 100, outputTokens: 40, cachedInputTokens: 900, cacheCreationInputTokens: 50, costUsd: 0.02, model: "claude-fable-5-1" } },
    { id: 4, sessionId: "s", seq: 4, ts: 2_100, payload: { kind: "token_usage", inputTokens: 10, outputTokens: 4 } },
    { id: 5, sessionId: "s", seq: 5, ts: 3_000, payload: { kind: "user_message", text: "again", images: [] } },
    { id: 6, sessionId: "s", seq: 6, ts: 3_500, payload: { kind: "token_usage", inputTokens: 7, outputTokens: 3 } },
  ]);
  const users = items.filter((item) => item.kind === "user_message") as Array<Extract<TimelineItem, { kind: "user_message" }>>;
  assert.deepEqual(users[0]!.turnUsage, {
    inputTokens: 110, outputTokens: 44, cachedInputTokens: 900, cacheCreationTokens: 50, costUsd: 0.02, model: "claude-fable-5-1",
  }, "subagent usage never lands on the turn; every parentless report for the turn adds to it");
  assert.deepEqual(users[1]!.turnUsage, { inputTokens: 7, outputTokens: 3, cachedInputTokens: 0, cacheCreationTokens: 0 });
  assert.equal("costUsd" in users[1]!.turnUsage!, false, "an unpriced turn carries no cost rather than $0");
});

test("the re-statement count saturates at the control plane's shared spawn-observation cap", () => {
  // The saturation point IS the control plane's cap rather than a copy of it, so the two cannot
  // drift apart and latently reintroduce the late warning of #1289 (#1385).
  assert.equal(MAX_TRACKED_TOOL_CALL_STATEMENTS, AGENT_SPAWN_OBSERVATION_CAP);

  const builder = new TimelineBuilder();
  const counts: number[] = [];
  for (let statement = 1; statement <= AGENT_SPAWN_OBSERVATION_CAP + 20; statement += 1) {
    builder.push({ id: statement, sessionId: "s", seq: statement, ts: 1_000 + statement,
      payload: { kind: "tool_call", toolCallId: "child", title: "Agent: Audit", toolKind: "agent", status: "in_progress" } });
    const tool = builder.snapshot().find((item) => item.kind === "tool_call") as
      Extract<TimelineItem, { kind: "tool_call" }>;
    counts.push(tool.statementCount ?? 1);
  }

  assert.deepEqual(counts.slice(0, AGENT_SPAWN_OBSERVATION_CAP),
    Array.from({ length: AGENT_SPAWN_OBSERVATION_CAP }, (_, index) => index + 1),
    "every statement the registry can still reclassify on has to move the count");
  assert.deepEqual([...new Set(counts.slice(AGENT_SPAWN_OBSERVATION_CAP))], [AGENT_SPAWN_OBSERVATION_CAP],
    "past the cap no statement can change the registry's classification, so the count must stop moving");
});

test("a suggested follow-up's usage leaves every turn's figures as they were (#5539)", () => {
  const event = (seq: number, payload: SessionEvent["payload"]): SessionEvent => ({ id: seq, sessionId: "s", seq, ts: seq * 1_000, payload });
  const promptSuggestions = [{ id: "a", at: 3_500, inputTokens: 900, outputTokens: 20, cachedInputTokens: 800, costUsd: 0.5, model: "gpt" }];
  const alone = event(4, { kind: "token_usage", parentToolUseId: PROMPT_SUGGESTION_USAGE_PARENT, promptSuggestions });
  const turns = [
    event(1, { kind: "user_message", text: "go", images: [] }),
    event(2, { kind: "token_usage", inputTokens: 100, outputTokens: 40, costUsd: 0.02, model: "gpt" }),
    event(3, { kind: "agent_message", text: "done" }),
    event(5, { kind: "user_message", text: "again", images: [] }),
    event(6, { kind: "token_usage", inputTokens: 7, outputTokens: 3 }),
  ];
  const figures = (events: SessionEvent[]) => deriveTimeline(events).filter((item) => item.kind === "user_message")
    .map((item) => (item as Extract<TimelineItem, { kind: "user_message" }>).turnUsage);
  for (const at of [3, 4, 5]) assert.deepEqual(figures([...turns.slice(0, at), alone, ...turns.slice(at)]), figures(turns), "in a record of its own");
  const last = turns.at(-1)!;
  assert.deepEqual(figures([...turns.slice(0, 4), { ...last, payload: { ...last.payload, promptSuggestions } as SessionEvent["payload"] }]), figures(turns), "in the next turn's record");
});
