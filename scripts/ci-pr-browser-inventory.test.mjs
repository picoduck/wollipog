import assert from "node:assert/strict";
import test, { mock } from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync } from "node:fs";
import { playwrightInventories } from "./playwright-inventory.mjs";
import { CRITICAL_BROWSER_FILES } from "./ci-pr-browser-policy.mjs";

const files = [...CRITICAL_BROWSER_FILES, "remote-instances.spec.ts"].map((file) => `apps/web/e2e/${file}`);
const identities = (suite) => [
  ...(suite.specs ?? []).flatMap((spec) => spec.tests.map((item) => ({
    file: spec.file, key: JSON.stringify([spec.file, spec.line, spec.column, spec.title, item.expectedStatus]),
  }))),
  ...(suite.suites ?? []).flatMap(identities),
];

test("PR config retains every selected file's tests and serial fixtures with no incidental matches", async () => {
  const [full, selected] = playwrightInventories(
    ["playwright.config.ts", "playwright.pr.config.ts"],
    { PR_BROWSER_FILES: JSON.stringify(files) },
  );
  const expected = identities(full).filter(({ file }) => files.includes(`apps/web/e2e/${file}`));
  const actual = identities(selected);
  assert.ok(expected.length > files.length);
  assert.deepEqual(actual.map(({ key }) => key).sort(), expected.map(({ key }) => key).sort());
  assert.deepEqual([...new Set(actual.map(({ file }) => `apps/web/e2e/${file}`))].sort(), [...files].sort());
  assert.equal(selected.config.workers, 1);
  assert.equal(selected.config.projects.length, 1);
  const prior = process.env.PR_BROWSER_FILES;
  process.env.PR_BROWSER_FILES = JSON.stringify(files);
  try {
    const { default: config } = await import("../playwright.pr.config.ts");
    assert.equal(config.fullyParallel, false);
    assert.equal(config.workers, 1);
  } finally {
    if (prior === undefined) delete process.env.PR_BROWSER_FILES;
    else process.env.PR_BROWSER_FILES = prior;
  }
});

test("inventory batches reuse only their private transform cache and clean up on failure", () => {
  const caches = [];
  const reader = mock.method(childProcess, "execFileSync", (_file, _args, options) => {
    const cache = options.env.PWTEST_CACHE_DIR;
    assert.ok(existsSync(cache));
    assert.ok(Number.isFinite(options.timeout) && options.timeout > 30_000);
    assert.equal(options.killSignal, "SIGKILL");
    caches.push(cache);
    if (_args.includes("broken.config.ts")) throw new Error("discovery failed");
    return JSON.stringify({ config: _args[3] });
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(playwrightInventories(["first.config.ts", "second.config.ts"]),
      [{ config: "first.config.ts" }, { config: "second.config.ts" }]);
    assert.equal(caches[0], caches[1]);
    assert.ok(!existsSync(caches[0]));
    assert.throws(() => playwrightInventories(["broken.config.ts"]), /discovery failed/);
    assert.notEqual(caches[0], caches[2]);
    assert.ok(!existsSync(caches[2]));
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
});
