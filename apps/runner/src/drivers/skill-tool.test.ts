import assert from "node:assert/strict";
import { test } from "node:test";
import { SKILL_TOOL_KIND, skillToolTitle } from "./skill-tool.js";

test("skillToolTitle names the skill and clips a one-line argument preview", () => {
  assert.equal(SKILL_TOOL_KIND, "skill");
  assert.equal(skillToolTitle("codex-review"), "Skill: codex-review");
  assert.equal(skillToolTitle("plugin:deploy", "  --env\tstaging\n"), "Skill: plugin:deploy --env staging");
  assert.equal(skillToolTitle("review", "a".repeat(61)), `Skill: review ${"a".repeat(60)}…`);
  assert.equal(skillToolTitle("n".repeat(81)), `Skill: ${"n".repeat(80)}…`);
});

test("skillToolTitle removes a signed link's query from the name and the arguments before it clips them (#1329)", () => {
  // Made up, and nothing fetches it.
  const link = "https://b.s3.amazonaws.com/a.png?AWSAccessKeyId=MADEUPKEY&Expires=1800000000&Signature=made0up0secret";
  for (let before = 0; before < 80; before += 5) {
    const said = `${"x".repeat(before)} ${link}`;
    for (const title of [skillToolTitle(said), skillToolTitle("look", said), skillToolTitle(said, said)]) {
      assert.match(title, /^Skill: /u);
      assert.doesNotMatch(title, /AWSAccessKeyId|MADEUPKEY|Expires|secret/u, `${before} before the link`);
    }
  }
  assert.equal(skillToolTitle(link), "Skill: https://b.s3.amazonaws.com/a.png?[redacted]");
  assert.equal(skillToolTitle("https://docs.example/a?tab=1"), "Skill: https://docs.example/a?tab=1");
});

test("skillToolTitle neutralizes control and bidi characters and degrades without a name", () => {
  assert.equal(skillToolTitle("evil‮name\u0007"), "Skill: evil name");
  assert.equal(skillToolTitle(undefined, "args"), "Skill");
  assert.equal(skillToolTitle("   "), "Skill");
  assert.equal(skillToolTitle(42), "Skill");
  assert.equal(skillToolTitle("review", { nested: true }), "Skill: review");
});
