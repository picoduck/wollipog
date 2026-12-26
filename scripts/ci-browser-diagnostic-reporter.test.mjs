import assert from "node:assert/strict";
import test from "node:test";
import Reporter from "./ci-browser-diagnostic-reporter.mjs";

test("both CI reporter configurations retain checkbox diagnostics", async () => {
  const previous = { CI: process.env.CI, PLAYWRIGHT_JSON_OUTPUT_NAME: process.env.PLAYWRIGHT_JSON_OUTPUT_NAME };
  try {
    process.env.CI = "true";
    for (const json of [false, true]) {
      if (json) process.env.PLAYWRIGHT_JSON_OUTPUT_NAME = "unused-report.json";
      else delete process.env.PLAYWRIGHT_JSON_OUTPUT_NAME;
      const { default: config } = await import(`../playwright.config.ts?diagnostic-json=${json}`);
      assert.ok(config.reporter.some(([path]) => path === "./scripts/ci-browser-diagnostic-reporter.mjs"),
        `diagnostics must survive with JSON output ${json ? "enabled" : "disabled"}`);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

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

test("forwarded interceptor ancestry preserves fixed identity and rejects planted private values", () => {
  const structure = [
    { tagName: "SPAN", classes: ["toast-message", "PRIVATE", "PRIVATE"], text: "PRIVATE" },
    { tagName: "DIV", classes: ["toast-copy"] },
    { tagName: "PRIVATE", classes: ["modal", {}, null, "ev-frame", "ev-mark"] },
    null,
    { tagName: "DIV", classes: ["modal-backdrop"] },
  ];
  const lines = output(["artifact-checkbox-diagnostic " + JSON.stringify({
    trigger: "slow", roundTripMs: 56, checkbox: { intercepted: true, interceptor: {
      tagName: "SPAN", structure,
    } },
  })]);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /PRIVATE|modal-backdrop/);
  assert.deepEqual(JSON.parse(lines[0].slice("artifact-checkbox-diagnostic ".length)).checkbox.interceptor.structure, [
    { tagName: "SPAN", classes: ["toast-message", "other"] },
    { tagName: "DIV", classes: ["toast-copy"] },
    { tagName: "other", classes: ["modal", "other", "ev-frame", "ev-mark"] },
    { tagName: "other", classes: [] },
  ]);
});

const archiveRecord = { schema: 1, navigationCount: 2, snapshotAvailable: true, sheetPresent: true,
  listboxPresent: false, triggerExpanded: "false", lastClosingEvent: "focusin", chooseScopeEntryMs: 1200, failureMs: 30001 };
const archiveLine = (value) => "archive-scope-diagnostic " + JSON.stringify(value);

test("archive Scope failure marker survives timeout and a subsequent passing retry", () => {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    const reporter = new Reporter();
    reporter.onTestEnd({}, { status: "timedOut", retry: 0, stdout: [archiveLine(archiveRecord)] });
    reporter.onTestEnd({}, { status: "passed", retry: 1, stdout: [] });
  } finally { console.log = log; }
  assert.deepEqual(lines.map((line) => JSON.parse(line.slice("archive-scope-diagnostic ".length))), [archiveRecord]);
  assert.deepEqual(output([]), []);
});

test("archive Scope marker rejects malformed and sensitive fields rather than forwarding them", () => {
  const bad = [null, [], {}, { ...archiveRecord, private: "SENSITIVE_SENTINEL" },
    ...Object.keys(archiveRecord).map((key) => ({ ...archiveRecord, [key]: "SENSITIVE_SENTINEL" })),
    { ...archiveRecord, schema: 2 }, { ...archiveRecord, navigationCount: -1 },
    { ...archiveRecord, navigationCount: 10001 }, { ...archiveRecord, failureMs: Infinity },
    { ...archiveRecord, chooseScopeEntryMs: 30002 }, { ...archiveRecord, failureMs: 86400001 },
    { ...archiveRecord, failureMs: 1.5 }];
  for (const value of bad) assert.deepEqual(output([archiveLine(value)]), []);
  assert.deepEqual(output(["archive-scope-diagnostic invalid", "archive-scope-diagnostic " + "x".repeat(1024)]), []);
});

test("Vite stdout is visible for reload diagnosis", async () => {
  const { default: config } = await import("../playwright.config.ts");
  assert.equal(config.webServer.stdout, "pipe");
});

test("server stdout produces only fixed Vite lifecycle markers, across chunk boundaries", () => {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    const reporter = new Reporter();
    reporter.onStdOut("[WebServer] VITE ready in 123ms\n", undefined);
    reporter.onStdOut("[WebServer] new dependencies opt", undefined);
    reporter.onStdOut(Buffer.from("imized: SENSITIVE_SENTINEL\n[WebServer] optimized dependencies changed. reloading\n"), undefined);
    reporter.onStdOut("[WebServer] page reload /SENSITIVE_SENTINEL\n", undefined);
    reporter.onStdOut("[WebServer] private payload\n[WebServer] page reload /private\n", {});
    reporter.onStdOut("private payload\n", undefined);
    reporter.onStdOut("[WebServer] " + "x".repeat(10000) + "\n", undefined);
  } finally { console.log = log; }
  assert.deepEqual(lines.map((line) => JSON.parse(line.slice("vite-dev-server-diagnostic ".length))),
    ["ready", "dependencies-optimized", "dependencies-reloaded", "page-reload"].map((event) => ({ event })));
  assert.doesNotMatch(lines.join(""), /SENSITIVE|private/);
});
