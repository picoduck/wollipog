import assert from "node:assert/strict";
import { test } from "node:test";
import { claimPromptSuggestionAnnouncement, promptSuggestionKey, visiblePromptSuggestion } from "./prompt-suggestion.js";

const suggestion = { id: "turn-1", text: "Fix the dash" };
const base: Parameters<typeof visiblePromptSuggestion>[0] = {
  suggestion, dismissed: false, canPrompt: true, draftLoaded: true, hasText: false, attachments: 0,
  pickerOpen: false, dictating: false, editingQueued: false, answering: false, awaitingEcho: false,
};

test("an empty composer that can send offers the suggestion", () => {
  assert.equal(visiblePromptSuggestion(base), suggestion);
});

for (const [name, change] of [
  ["there is no suggestion", { suggestion: undefined }],
  ["this suggestion was dismissed", { dismissed: true }],
  ["the composer cannot send", { canPrompt: false }],
  ["the stored draft is still loading", { draftLoaded: false }],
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

test("every dismissal lasts on this device, even two made in the same moment", async () => {
  const values = new Map<string, string>();
  /** Another tab's work, done at this tab's next use of the storage they share. */
  let meanwhile: (() => void) | undefined;
  const interleave = () => { const run = meanwhile; meanwhile = undefined; run?.(); };
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => { const value = values.get(key) ?? null; interleave(); return value; },
    setItem: (key: string, value: string) => { interleave(); values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } });
  const now = Date.now;
  let clock = 0;
  Date.now = () => ++clock;
  try {
    // Each query loads its own copy of the module, as each tab has.
    const tab = (name: string): Promise<typeof import("./prompt-suggestion.js")> => import(`./prompt-suggestion.js?tab=${name}`);
    const [first, second] = [await tab("first"), await tab("second")];
    // The first tab has fallen behind, so the two dismiss different turns of one session.
    meanwhile = () => second.dismissPromptSuggestion("session-1", "newer", "one");
    first.dismissPromptSuggestion("session-1", "older", "one");
    assert.equal(meanwhile, undefined, "both tabs dismissed");
    second.hidePromptSuggestion("session-3", "turn-3", "one");
    const reloaded = await tab("reloaded");
    for (const turn of ["newer", "older"]) assert.equal(reloaded.isPromptSuggestionDismissed("session-1", turn, "one"), true, turn);
    assert.equal(reloaded.isPromptSuggestionDismissed("session-1", "next", "one"), false, "the next turn's");
    assert.equal(reloaded.isPromptSuggestionDismissed("session-2", "newer", "one"), false, "another session's");
    assert.equal(reloaded.isPromptSuggestionDismissed("session-1", "newer", "two"), false, "another server's");
    assert.equal(second.isPromptSuggestionDismissed("session-3", "turn-3", "one"), true);
    assert.equal(reloaded.isPromptSuggestionDismissed("session-3", "turn-3", "one"), false, "only Escape is remembered");
    assert.equal(values.size, 2);
    for (let turn = 0; turn < 600; turn++) first.dismissPromptSuggestion("session-1", `later-${turn}`, "one");
    assert.equal(values.size, 500, "the storage they take is bounded");
    assert.equal(reloaded.isPromptSuggestionDismissed("session-1", "later-100", "one"), true);
    assert.equal(reloaded.isPromptSuggestionDismissed("session-1", "later-99", "one"), false, "the oldest go first");
  } finally {
    Date.now = now;
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
