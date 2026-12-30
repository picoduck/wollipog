import assert from "node:assert/strict";
import test from "node:test";
import { OWNER_CONFIRMATION_NOTICE_PREFIX, type SessionEvent, type SessionEventPayload } from "@wollipog/protocol";
import {
  appendTypedPrompts, minimapMarkCount, minimapMarkIndex, plainPreview, promptIndexAtPointer, visiblePromptRange,
} from "./prompt-outline.js";

const event = (seq: number, payload: SessionEventPayload): SessionEvent => ({ id: seq, sessionId: "s", seq, ts: seq, payload });
const prompts = [10, 20, 30].map((seq) => ({ seq, text: `prompt ${seq}` }));

test("marks merge once the rail cannot keep them 5px apart", () => {
  assert.equal(minimapMarkCount(12, 400), 12);
  assert.equal(minimapMarkCount(774, 400), 81);
  assert.equal(minimapMarkCount(774, 0), 774, "an unmeasured rail is not a reason to merge");
  assert.equal(minimapMarkCount(5, 3), 2);
  assert.equal(minimapMarkIndex(0, 774, 81), 0);
  assert.equal(minimapMarkIndex(773, 774, 81), 80);
  assert.equal(minimapMarkIndex(7, 12, 12), 7);
});

test("the pointer resolves every prompt, including both ends and beyond them", () => {
  assert.equal(promptIndexAtPointer(3, 100, 200, 100), 0);
  assert.equal(promptIndexAtPointer(3, 100, 200, 205), 1);
  assert.equal(promptIndexAtPointer(3, 100, 200, 999), 2);
  assert.equal(promptIndexAtPointer(3, 100, 200, 0), 0);
  assert.equal(promptIndexAtPointer(1, 100, 0, 100), 0);
  assert.equal(promptIndexAtPointer(0, 100, 200, 100), null);
  const reached = new Set(Array.from({ length: 774 * 4 }, (_, step) => promptIndexAtPointer(774, 0, 774, step / 4)));
  assert.equal(reached.size, 774);
});

test("a turn is visible from its prompt up to the next one", () => {
  assert.deepEqual(visiblePromptRange(prompts, 12, 18), [0, 0], "inside a long reply");
  assert.deepEqual(visiblePromptRange(prompts, 15, 30), [0, 2]);
  assert.deepEqual(visiblePromptRange(prompts, 20, 25), [1, 1]);
  assert.deepEqual(visiblePromptRange(prompts, 1, 12), [0, 0]);
  assert.equal(visiblePromptRange(prompts, 1, 5), null, "above the first prompt");
  assert.equal(visiblePromptRange([], 1, 5), null);
});

test("live prompts are appended once, without automatic ones", () => {
  const events = [
    event(30, { kind: "user_message", text: "prompt 30" }),
    event(31, { kind: "agent_message", text: "reply" }),
    event(32, { kind: "user_message", text: "continue", campaignContinuation: true }),
    event(33, { kind: "user_message", text: "notice", promptOrigin: { kind: "system_notice" } }),
    event(34, { kind: "user_message", text: `${OWNER_CONFIRMATION_NOTICE_PREFIX} Your owner denied "x"` }),
    event(35, { kind: "user_message", text: "  typed\nlive  " }),
  ];
  assert.deepEqual(appendTypedPrompts(prompts, events, 30), [...prompts, { seq: 35, text: "typed live" }]);
  assert.equal(appendTypedPrompts(prompts, events.slice(0, 5), 30), prompts, "nothing new keeps the same array");
  assert.equal(appendTypedPrompts(prompts, events, 35), prompts);
  assert.equal(appendTypedPrompts(prompts, [], 0), prompts);
});

test("a reply preview reads as plain text", () => {
  assert.equal(plainPreview("## Done\n\n- **Fixed** the `parser` in [db.ts](src/db.ts:4)\n- ~~old~~ _new_"),
    "Done Fixed the parser in db.ts old new");
  assert.equal(plainPreview("```ts\nconst a_b_c = 1;\n```"), "const a_b_c = 1;");
  assert.equal(plainPreview("> [!NOTE]\n> 2 * 3 * 4 and snake_case_name"), "2 * 3 * 4 and snake_case_name");
  assert.equal(plainPreview("![Chart](x.png) after\n\n1. one\n2. two"), "Chart after one two");
  assert.equal(plainPreview("| a | b |\n|---|---|\n| 1 | 2 |"), "a b 1 2");
});
