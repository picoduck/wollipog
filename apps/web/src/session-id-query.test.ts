import assert from "node:assert/strict";
import test from "node:test";
import { completeSessionId, sessionIdMatcher } from "./session-id-query.js";

const ID = "s_7be20a94c3d1";

test("a complete ID is read as pasted: any case, whitespace, backticks or quotes, with or without s_", () => {
  for (const query of [
    ID, ID.toUpperCase(), ` ${ID}\n`, "`" + ID + "`", `"${ID}"`, `'${ID}'`, `“${ID}”`, "` " + ID + " `", ID + "`",
    "7be20a94c3d1", "`7BE20A94C3D1`", `id:${ID}`, `agent/${ID}`, `https://host.test/sessions/${ID}?tab=1`,
  ]) {
    assert.equal(completeSessionId(query), ID, query);
    assert.equal(sessionIdMatcher(query)?.(ID), true, query);
  }
});

test("a prefix of six or more characters matches from the start of the ID, and is not a complete ID", () => {
  for (const query of ["s_7be20a", "7be20a", "S_7BE20A", "`7be20a`", "'s_7be20a94'", "7be20a94c3d"]) {
    assert.equal(sessionIdMatcher(query)?.(ID), true, query);
    assert.equal(completeSessionId(query), null, query);
  }
  assert.equal(sessionIdMatcher("be20a9")?.(ID), false, "the middle of an ID is not a prefix");
});

test("shorter, longer, non-hex and embedded text is not an ID query", () => {
  for (const query of ["", "s_", "s_7be20", "7be20", `${ID}0`, "s_7be20g", "retry timeout", `stop ${ID}`, "s-7be20a", "``"]) {
    assert.equal(sessionIdMatcher(query), null, query);
    assert.equal(completeSessionId(query), null, query);
  }
});
