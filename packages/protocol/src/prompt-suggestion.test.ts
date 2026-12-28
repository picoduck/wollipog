import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROMPT_SUGGESTION_MAX_LENGTH,
  PROTOCOL_VERSION,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  normalizePromptSuggestion,
  runnerSupportsProtocol,
} from "./index.js";

test("only a short single line can be offered", () => {
  assert.equal(PROMPT_SUGGESTION_MAX_LENGTH, 240);
  assert.equal(normalizePromptSuggestion("  Run the tests  "), "Run the tests");
  assert.equal(normalizePromptSuggestion("\nRun the tests\n"), "Run the tests", "the check applies after trimming");
  assert.equal(normalizePromptSuggestion("é".repeat(240)), "é".repeat(240));
  assert.equal(normalizePromptSuggestion("  " + "x".repeat(240) + "  "), "x".repeat(240));
  // Characters, not UTF-16 units.
  assert.equal(normalizePromptSuggestion("😀".repeat(240)), "😀".repeat(240));
  for (const bad of ["", "   ", "x".repeat(241), "😀".repeat(241), "a\nb", "a\r\nb", "a\tb", "a\u0000b", "a\u001b[31mb",
    "a\u007fb", "a\u0085b", "a\u2028b", "a\u2029b", null, undefined, 7, {}, ["Run"]]) {
    assert.equal(normalizePromptSuggestion(bad), null, JSON.stringify(bad));
  }
});

test("both peers need the protocol version that added suggestions", () => {
  const added = RUNNER_CAPABILITY_MIN_PROTOCOL.promptSuggestions;
  assert.equal(runnerSupportsProtocol(added - 1, "promptSuggestions"), false);
  assert.equal(runnerSupportsProtocol(undefined, "promptSuggestions"), false);
  assert.equal(runnerSupportsProtocol(PROTOCOL_VERSION, "promptSuggestions"), true);
});
