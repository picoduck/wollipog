import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import test from "node:test";

test("an awaited failing property fails the Node test without escaping as an unhandled rejection", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "fast-check-rejection-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = join(directory, "failing-property.test.mjs");
  writeFileSync(fixture, `
    import test from "node:test";
    import * as fc from ${JSON.stringify(import.meta.resolve("fast-check"))};
    test("intentional property failure", async () => {
      await fc.assert(fc.property(fc.integer(), () => false), { seed: 5390, numRuns: 1 });
    });
  `);
  const env = { ...process.env };
  // The nested runner must report its own exit status, rather than act as our worker.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", fixture], {
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /not ok 1 - intentional property failure/);
  assert.match(result.stdout, /Property failed after 1 tests/);
  assert.doesNotMatch(result.stdout + result.stderr, /unhandledRejection|asynchronous activity after the test ended/);
});
