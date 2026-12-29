import assert from "node:assert/strict";
import { test } from "node:test";
import { claimPromptSuggestionAnnouncement, promptSuggestionKey, visiblePromptSuggestion } from "./prompt-suggestion.js";

const suggestion = { id: "turn-1", text: "Fix the dash" };
const base: Parameters<typeof visiblePromptSuggestion>[0] = {
  suggestion, dismissed: false, canPrompt: true, hasText: false, attachments: 0,
  pickerOpen: false, dictating: false, editingQueued: false, answering: false, awaitingEcho: false,
};

test("an empty composer that can send offers the suggestion", () => {
  assert.equal(visiblePromptSuggestion(base), suggestion);
});

for (const [name, change] of [
  ["there is no suggestion", { suggestion: undefined }],
  ["this suggestion was dismissed", { dismissed: true }],
  ["the composer cannot send", { canPrompt: false }],
  ["there is text", { hasText: true }],
  ["there is an attachment", { attachments: 1 }],
  ["a picker is open", { pickerOpen: true }],
  ["someone is dictating", { dictating: true }],
  ["a queued message is being edited", { editingQueued: true }],
  ["a question is being answered", { answering: true }],
  ["a sent message has yet to come back from the server", { awaitingEcho: true }],
] as const) {
  test(`nothing is offered when ${name}`, () => {
    assert.equal(visiblePromptSuggestion({ ...base, ...change }), null);
  });
}

const plain = { shiftKey: false, metaKey: false, ctrlKey: false, altKey: false };

test("Right Arrow and Tab accept, Escape dismisses, and every other key keeps its meaning", () => {
  assert.equal(promptSuggestionKey({ ...plain, key: "ArrowRight" }), "accept");
  assert.equal(promptSuggestionKey({ ...plain, key: "Tab" }), "accept");
  assert.equal(promptSuggestionKey({ ...plain, key: "Escape" }), "dismiss");
  for (const key of ["Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "End", " ", "a"]) {
    assert.equal(promptSuggestionKey({ ...plain, key }), null, key);
  }
  for (const key of ["ArrowRight", "Tab", "Escape"]) {
    for (const modifier of ["shiftKey", "metaKey", "ctrlKey", "altKey"] as const) {
      assert.equal(promptSuggestionKey({ ...plain, key, [modifier]: true }), null, `${modifier} ${key}`);
    }
  }
});

test("a suggestion is announced once, and the session's next one again", () => {
  assert.equal(claimPromptSuggestionAnnouncement("announce-a", "1"), true);
  assert.equal(claimPromptSuggestionAnnouncement("announce-a", "1"), false);
  assert.equal(claimPromptSuggestionAnnouncement("announce-b", "1"), true, "another session");
  assert.equal(claimPromptSuggestionAnnouncement("announce-a", "2"), true, "the next turn");
});

test("each session's dismissal is stored alone, by turn id, so tabs never overwrite each other's", async () => {
  const values = new Map<string, string>();
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } });
  try {
    // Each query loads its own copy of the module, as each tab has.
    const tab = (name: string): Promise<typeof import("./prompt-suggestion.js")> => import(`./prompt-suggestion.js?tab=${name}`);
    const [first, second] = [await tab("first"), await tab("second")];
    first.dismissPromptSuggestion("session-1", "turn-1", "one");
    second.dismissPromptSuggestion("session-2", "turn-2", "one");
    // The first tab has fallen behind: it dismisses an older turn after the second dismissed the newest.
    second.dismissPromptSuggestion("session-4", "newer", "one");
    first.dismissPromptSuggestion("session-4", "older", "one");
    second.hidePromptSuggestion("session-3", "turn-3", "one");
    const reloaded = await tab("reloaded");
    assert.equal(reloaded.isPromptSuggestionDismissed("session-1", "turn-1", "one"), true);
    assert.equal(reloaded.isPromptSuggestionDismissed("session-2", "turn-2", "one"), true);
    for (const turn of ["newer", "older"]) assert.equal(reloaded.isPromptSuggestionDismissed("session-4", turn, "one"), true, turn);
    assert.equal(reloaded.isPromptSuggestionDismissed("session-1", "turn-2", "one"), false, "the next turn's");
    assert.equal(reloaded.isPromptSuggestionDismissed("session-1", "turn-1", "two"), false, "another server's");
    assert.equal(second.isPromptSuggestionDismissed("session-3", "turn-3", "one"), true);
    const stored = [...values].filter(([key]) => !key.startsWith("wollipog.instance-migration.")).map(([, value]) => value);
    assert.deepEqual(stored, ["turn-1", "turn-2", "older\nnewer"], "only Escape is remembered, as turn ids");
    for (let turn = 0; turn < 20; turn++) first.dismissPromptSuggestion("session-1", `later-${turn}`, "one");
    assert.equal(first.isPromptSuggestionDismissed("session-1", "later-12", "one"), true);
    assert.equal(first.isPromptSuggestionDismissed("session-1", "later-11", "one"), false, "old turns are forgotten");
  } finally {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
