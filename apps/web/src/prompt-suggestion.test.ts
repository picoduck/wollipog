import assert from "node:assert/strict";
import { test } from "node:test";
import { claimPromptSuggestionAnnouncement, promptSuggestionKey, visiblePromptSuggestion } from "./prompt-suggestion.js";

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
