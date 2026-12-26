import { defineConfig } from "@playwright/test";
import { playwrightPort } from "./playwright.ports.ts";

const port = playwrightPort("development");

export default defineConfig({
  testDir: "./apps/web/e2e",
  // Chunk interception requires emitted production assets, not Vite's source modules.
  testIgnore: "inbox-lazy.spec.ts",
  // Opt-in synthetic dispatch validation; ordinary PR/main/merge-group runs use the full suite.
  ...(process.env.SYNTHETIC_ARTIFACT_FAILURE === "true" ? { testMatch: "ci-failure-artifacts.spec.ts" } : {}),
  fullyParallel: false,
  retries: process.env.CI ? 2 : 0,
  // A retry-only pass is a regression signal, not a green build hidden behind the retry budget.
  failOnFlakyTests: Boolean(process.env.CI),
  workers: 1,
  reporter: process.env.PLAYWRIGHT_JSON_OUTPUT_NAME
    ? [[process.env.CI ? "github" : "list"], ["json"], ...(process.env.CI ? [["./scripts/ci-browser-timing-reporter.mjs"] as [string], ["./scripts/ci-browser-diagnostic-reporter.mjs"] as [string]] : [])]
    : process.env.CI ? [["github"], ["./scripts/ci-browser-timing-reporter.mjs"], ["./scripts/ci-browser-diagnostic-reporter.mjs"]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    // Vite's dependency re-optimization/reload messages are on stdout. Playwright otherwise
    // discards them, leaving a mid-test reload indistinguishable from a vanished control.
    stdout: "pipe",
    command: `pnpm --dir apps/web exec vite --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/remote-instances-e2e.html`,
    // Never reused, including locally. This repo is worked in several git worktrees at once, and a
    // Vite server left running by any of them can answer on this port — a plain checkout always
    // uses 4174 — so a local run, or a screenshot-baseline regeneration, could certify a different
    // checkout's source and report every assertion green. --strictPort turns that collision into an
    // error instead.
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
