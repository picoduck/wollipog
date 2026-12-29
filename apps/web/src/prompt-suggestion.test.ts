import assert from "node:assert/strict";
import { test } from "node:test";
import { instanceStorageKey } from "./instance-storage.js";
import { claimPromptSuggestionAnnouncement, dismissPromptSuggestion, promptSuggestionKey, visiblePromptSuggestion } from "./prompt-suggestion.js";

const suggestion = { id: "turn-1", text: "Fix the dash" };
const base: Parameters<typeof visiblePromptSuggestion>[0] = {
  suggestion, dismissedId: undefined, canPrompt: true, hasText: false, attachments: 0,
  pickerOpen: false, dictating: false, editingQueued: false, answering: false,
};

test("an empty composer that can send offers the suggestion", () => {
  assert.equal(visiblePromptSuggestion(base), suggestion);
  assert.equal(visiblePromptSuggestion({ ...base, dismissedId: "turn-0" }), suggestion, "an earlier turn's dismissal");
});

for (const [name, change] of [
  ["there is no suggestion", { suggestion: undefined }],
  ["this suggestion was dismissed", { dismissedId: "turn-1" }],
  ["the composer cannot send", { canPrompt: false }],
  ["there is text", { hasText: true }],
  ["there is an attachment", { attachments: 1 }],
  ["a picker is open", { pickerOpen: true }],
  ["someone is dictating", { dictating: true }],
  ["a queued message is being edited", { editingQueued: true }],
  ["a question is being answered", { answering: true }],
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

test("dismissals are stored per instance, only as ids, and the oldest sessions are dropped", () => {
  const values = new Map<string, string>();
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } });
  try {
    const stored = (scope: string) =>
      JSON.parse(values.get(instanceStorageKey("wollipog.composer.dismissed-suggestions", scope)) ?? "[]") as [string, string][];
    for (let index = 0; index < 201; index++) dismissPromptSuggestion(`session-${index}`, "turn-1", "one");
    dismissPromptSuggestion("session-1", "turn-2", "one");
    dismissPromptSuggestion("session-1", "turn-9", "two");
    assert.equal(stored("one").length, 200);
    assert.deepEqual(stored("one")[0], ["session-2", "turn-1"]);
    assert.deepEqual(stored("one").at(-1), ["session-1", "turn-2"]);
    assert.deepEqual(stored("two"), [["session-1", "turn-9"]]);
  } finally {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
