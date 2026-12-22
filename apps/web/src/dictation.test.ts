import assert from "node:assert/strict";
import { test } from "node:test";
import { appendDictation, appendTranscript, formatDictationElapsed } from "./dictation.js";

test("appendDictation: text of several lines starts after a blank line", () => {
  assert.equal(appendDictation("Two things. ", "So:\n\n1. One\n2. Two"), "Two things.\n\nSo:\n\n1. One\n2. Two");
  assert.equal(appendDictation("", "One.\n\nTwo."), "One.\n\nTwo.");
  assert.equal(appendDictation("Fix the bug", " in GitPanel.\n"), "Fix the bug in GitPanel.");
});

test("appendTranscript: joins with a single space and trims padding", () => {
  assert.equal(appendTranscript("", "  hello world "), "hello world");
  assert.equal(appendTranscript("fix the bug", " in GitPanel"), "fix the bug in GitPanel");
  assert.equal(appendTranscript("fix the bug   ", "in GitPanel"), "fix the bug in GitPanel");
});

test("appendTranscript: empty/whitespace phrases are no-ops; whitespace-only drafts are replaced", () => {
  assert.equal(appendTranscript("draft", "   "), "draft");
  assert.equal(appendTranscript("   ", "hello"), "hello");
});

test("formatDictationElapsed: mm:ss, rounding down to the whole second (#2193)", () => {
  assert.equal(formatDictationElapsed(0), "00:00");
  assert.equal(formatDictationElapsed(999), "00:00");
  assert.equal(formatDictationElapsed(7_400), "00:07");
  assert.equal(formatDictationElapsed(750_000), "12:30");
  assert.equal(formatDictationElapsed(4_500_000), "75:00");
  assert.equal(formatDictationElapsed(-5), "00:00");
});
