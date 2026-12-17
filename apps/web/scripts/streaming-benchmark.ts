// pnpm exec tsx apps/web/scripts/streaming-benchmark.ts
// To compare, copy both streaming scripts to the baseline and pass --baseline.
// ThreadTime measures renderer main-thread CPU for the synchronous burst, excluding
// subsequent paints. Trial zero warms the browser. Compare medians on the same machine.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build, preview } from "vite";
import { resolve } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const baseline = process.argv.includes("--baseline");
const root = resolve(import.meta.dirname, "..");
const outDir = await mkdtemp(resolve(tmpdir(), "streaming-"));
const config = { root, configFile: false as const, logLevel: "error" as const, publicDir: false as const,
  build: { outDir, rolldownOptions: { input: resolve(root, "scripts/streaming-fixture.tsx"),
    output: { entryFileNames: "fixture.js", assetFileNames: "[name][extname]" } } } };
// Count function entries, including discarded renders that React.Profiler doesn't report.
await build({ ...config, plugins: [{ name: "render-counts", enforce: "pre", transform(source, id) {
  if (!/\/(Markdown|EventTimeline)\.tsx$/.test(id)) return;
  return source.replace(/function (Markdown|CodeBlockPre|summarizeTimelineTurns)\([\s\S]*?\)\s*(?:: TimelineTurns )?\{/g,
    (match, name) => match + "window.counts." + name + "++;");
} }] });
const server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const address = server.httpServer.address();
  assert(address && typeof address !== "string");
  const page = await browser.newPage();
  page.on("pageerror", console.error);
  await page.route("**/index.html*", (route) => route.fulfill({ contentType: "text/html",
    body: '<!doctype html><link rel="stylesheet" href="/streaming-fixture.css"><script type="module" src="/fixture.js"></script>' }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  const cpu = async () => (await cdp.send("Performance.getMetrics")).metrics.find(m => m.name === "ThreadTime")!.value;
  await page.addInitScript("window.counts = {Markdown:0, CodeBlockPre:0, summarizeTimelineTurns:0}");
  for (const turns of [500, 2000, 5000]) for (let run = 0; run <= 5; run++) {
    await page.goto("http://127.0.0.1:" + address.port + "/index.html?" + turns);
    await page.waitForSelector(".md-streaming-caret", { state: "attached", timeout: 5000 });
    assert.ok(await page.evaluate(() => window.counts.summarizeTimelineTurns > 0));
    await page.evaluate("window.counts = {Markdown:0, CodeBlockPre:0, summarizeTimelineTurns:0}");
    const start = await cpu();
    const result = await page.evaluate(() => window.burst());
    const ms = (await cpu() - start) * 1000;
    const counts = await page.evaluate("window.counts");
    console.log(JSON.stringify({ turns, run, ms: +ms.toFixed(2), counts }));
    assert.equal(result.blocks, 5);
    if (!baseline) {
      assert.equal(result.maxMarkdown, 1);
      assert.equal(result.maxCode, 1);
      assert.equal(counts.Markdown, 150);
      assert.equal(counts.summarizeTimelineTurns, 0);
    }
  }
} finally {
  await browser.close();
  await server.close();
  await rm(outDir, { recursive: true });
}
