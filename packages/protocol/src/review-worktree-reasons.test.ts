import assert from "node:assert/strict";
import { test } from "node:test";
import { missingReviewWorktreeReason, sanitizedReviewSessionReason, sanitizedSessionReviewReason } from "./index.js";

test("both review routes preserve actionable automatic-worktree refusals and redact unknown details", () => {
  for (const sanitize of [sanitizedReviewSessionReason, sanitizedSessionReviewReason]) {
    for (const reason of [
      "resume this session once so the runner can verify its automatic worktree before requesting a review",
      "the automatic worktree is no longer registered on this session's expected branch; restore it before requesting a review",
    ]) assert.equal(sanitize(reason), reason);
    assert.equal(sanitize("cannot open /private/path"), "the review could not be completed; see the runner log");
  }
});

test("review session reasons preserve a bounded branch and redact arbitrary runner text", () => {
  const reason = missingReviewWorktreeReason("fix/café");
  assert.match(reason, /"fix\/café".*create_worktree.*attach_worktree/u);
  assert.equal(sanitizedReviewSessionReason(reason), reason);
  const fallback = missingReviewWorktreeReason("");
  for (const branch of ["first\nsecond", "x".repeat(256), "/private/path", "\u202Ebranch"]) {
    assert.equal(missingReviewWorktreeReason(branch), fallback);
    assert.equal(sanitizedReviewSessionReason(reason.replace("fix/café", branch)),
      "the review could not be completed; see the runner log");
  }
  assert.equal(sanitizedReviewSessionReason(`${reason} /private/path`), "the review could not be completed; see the runner log");
});
