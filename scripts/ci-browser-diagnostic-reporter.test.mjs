import assert from "node:assert/strict";
import test from "node:test";
import Reporter from "./ci-browser-diagnostic-reporter.mjs";

function output(stdout) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try { new Reporter().onTestEnd({}, { status: "timedOut", stdout }); }
  finally { console.log = log; }
  return lines;
}

test("timed-out attempts surface a diagnostic even when stdout chunks split its line", () => {
  const record = { trigger: "slow", roundTripMs: 55, checkbox: { missing: false, hidden: true } };
  const line = `artifact-checkbox-diagnostic ${JSON.stringify(record)}\n`;
  assert.deepEqual(output(["unrelated private output\n", line.slice(0, 40), Buffer.from(line.slice(40))]), [line.trim()]);
});

test("only bounded structural values survive diagnostic forwarding", () => {
  const line = "artifact-checkbox-diagnostic " + JSON.stringify({
    trigger: "failed", roundTripMs: "timed out", unavailable: true, private: "PRIVATE",
    checkbox: { missing: true, hidden: "PRIVATE", private: "PRIVATE",
      interceptor: { tagName: "PRIVATE", role: "PRIVATE", dataTestId: "PRIVATE" } },
  });
  const lines = output([line]);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("PRIVATE"));
  assert.deepEqual(JSON.parse(lines[0].slice("artifact-checkbox-diagnostic ".length)), {
    trigger: "failed", roundTripMs: "timed out", unavailable: true,
    checkbox: { missing: true, interceptor: { tagName: null, role: null, dataTestId: null } },
  });
  assert.deepEqual(output([
    "private output\nartifact-checkbox-diagnostic invalid\n",
    'artifact-checkbox-diagnostic null\n',
    'artifact-checkbox-diagnostic {"trigger":"private","roundTripMs":1}\n',
    'artifact-checkbox-diagnostic {"trigger":"slow","roundTripMs":-1}\n',
    "artifact-checkbox-diagnostic " + "x".repeat(2048),
  ]), []);
});
