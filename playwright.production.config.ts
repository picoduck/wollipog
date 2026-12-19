import { defineConfig } from "@playwright/test";
import { playwrightPort } from "./playwright.ports.ts";

const port = playwrightPort("production");

export default defineConfig({
  testDir: "./apps/web/e2e",
  testMatch: ["timeline-reflow.spec.ts", "settings-rows.spec.ts", "xterm-smoke.spec.ts", "inbox-lazy.spec.ts", "inbox-layout-shift.spec.ts", "sessions-notice-focus.spec.ts"],
  grep: /@production/,
  fullyParallel: false,
  retries: process.env.CI ? 2 : 0,
  failOnFlakyTests: Boolean(process.env.CI),
  workers: 1,
  reporter: process.env.CI ? [["github"], ["./scripts/ci-browser-timing-reporter.mjs"]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `node scripts/playwright-production-server.mjs --host 127.0.0.1 --port ${port} --strictPort`,
    // Includes pnpm stdout in the wrapper's bounded, redacted failure diagnostics.
    stderr: "pipe",
    url: `http://127.0.0.1:${port}/timeline-reflow-e2e.html`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
