import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  // Keep the fixture under the repository so its @playwright/test import resolves locally.
  const fixture = mkdtempSync(new URL("../.inventory-fixture-", import.meta.url));
  const config = join(fixture, "playwright.config.mjs");
  const failedCache = join(fixture, "failed-cache.txt");
  try {
    writeFileSync(config, 'export default { testDir: ".", testMatch: "cache.spec.mjs" };');
    writeFileSync(join(fixture, "cache.spec.mjs"),
      'import { test } from "@playwright/test"; test(process.env.PWTEST_CACHE_DIR, () => {});');
    const cachePath = (report) => JSON.parse(identities(report)[0].key)[3];
    const [first, second] = playwrightInventories([config, config]);
    assert.equal(cachePath(first), cachePath(second));
    assert.ok(!existsSync(cachePath(first)));
    const [separate] = playwrightInventories([config]);
    assert.notEqual(cachePath(first), cachePath(separate));
    assert.ok(!existsSync(cachePath(separate)));
    writeFileSync(config, `import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(failedCache)}, process.env.PWTEST_CACHE_DIR);
      throw new Error("discovery failed");`);
    assert.throws(() => playwrightInventories([config]), /discovery failed/);
    assert.ok(!existsSync(readFileSync(failedCache, "utf8")));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
