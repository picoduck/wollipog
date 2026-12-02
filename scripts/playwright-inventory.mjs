import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";

export function playwrightInventories(configs, env = {}) {
  // Concurrent --list processes can delete each other's transform-cache source maps.
  // Keep source locations in our inventory identities. Sequential readers in this batch
  // reuse transforms, while concurrent batches still have separate private caches.
  const cache = mkdtempSync(join(tmpdir(), "wollipog-playwright-inventory-"));
  try {
    // A cold full inventory exceeded 30 s in CI (#5024); passing tests reached 25.7 s.
    // Allow at least twice that observed duration, while still bounding a stuck child.
    return configs.map((config) => JSON.parse(execFileSync(process.execPath,
      ["node_modules/@playwright/test/cli.js", "test", "--config", config, "--list", "--reporter=json"], {
        cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, ...env, CI: "", SYNTHETIC_ARTIFACT_FAILURE: "false", FORCE_COLOR: "0", PWTEST_CACHE_DIR: cache },
        stdio: ["ignore", "pipe", "pipe"],
      })));
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}
