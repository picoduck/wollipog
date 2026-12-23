import { expect, test, type Page } from "@playwright/test";
import { viewPath } from "../src/navigation.js";

/**
 * The Mermaid renderer's date-step budget (#5305). A Gantt chart that excludes dates has Mermaid step
 * through every day of its tasks, so a short source can ask for millions of steps. Where the renderer
 * frame shares the page's thread, as in WebKit (this spec is in `WEBKIT_SPECS`) and Playwright's
 * default Chromium, that walk is the page's own: the budget must stop it well within a second.
 */

const reply = (page: Page) => page.locator(".tl-agent-msg .md");

async function stream(page: Page, text: string, settle = false) {
  await page.evaluate(({ text, settle }) => {
    (window as unknown as { assistantsReplyChunk(text: string, settle: boolean): void }).assistantsReplyChunk(text, settle);
  }, { text, settle });
}

test("a Gantt chart that excludes weekends renders, and one whose excluded dates would take too long falls back without stalling the page", async ({ page }) => {
  const path = viewPath({ name: "assistants", threadId: "thr_triage" });
  await page.goto(`/assistants-e2e.html?streaming-reply&path=${encodeURIComponent(path)}`);
  await expect(page.getByText("What did you find in the tracker review?", { exact: true })).toBeVisible();
  // Words Mermaid reads only as display text here, in a Gantt chart and in a flowchart.
  const ordinary = "gantt\n  title Support, until launch\n  dateFormat YYYY-MM-DD\n  excludes weekends\n" +
    "  Support, until launch :a1, 2026-12-01, 5d\n  Review :after a1, 3d";
  const labels = 'flowchart LR\n  A["Gantt view excludes weekends"] --> B["Set dateFormat to YYYY-MM-DD"]';
  // A million days to step through, and an end `until` a task 2,000 years after the start.
  const costly = "gantt\n  dateFormat YYYY-MM-DD\n  excludes 2000-01-03\n  Forever :2000-01-01, 1000000d";
  const until = "gantt\n  excludes 2000-01-03\n  a :a, 2000-01-01, 1d\n  b :0001-01-01, until a";
  // After the renderer has run out of steps twice, an ordinary chart with CRLF line endings still renders.
  const crlf = "gantt\r\n  dateFormat YYYY-MM-DD\r\n  excludes weekends\r\n  Ship :s1, 2026-12-07, 4d\r\n  Retro :after s1, 1d";
  await page.evaluate(() => {
    const state = window as unknown as { gaps: number[] };
    state.gaps = [];
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      state.gaps.push(now - last);
      last = now;
    }, 50);
  });
  await stream(page, ["Schedules:", ...[ordinary, labels, costly, until, crlf].map((source) => `\`\`\`mermaid\n${source}\n\`\`\``)].join("\n\n") + "\n");
  await stream(page, "", true);
  const diagrams = reply(page).locator(".md-diagram");
  await expect(diagrams).toHaveCount(5);
  for (const index of [0, 1, 4]) await expect(diagrams.nth(index)).toHaveAttribute("data-diagram-state", "rendered");
  await expect(diagrams.nth(0).getByRole("img", { name: "Gantt chart" })).toBeVisible();
  await expect(diagrams.nth(4).getByRole("img", { name: "Gantt chart" })).toBeVisible();
  for (const [index, text] of [[2, "Forever :2000-01-01, 1000000d"], [3, "b :0001-01-01, until a"]] as const) {
    await expect(diagrams.nth(index).locator(".md-diagram-notice")).toHaveText(
      "Couldn't render this diagram. This chart's dates are too costly to render. Its source is shown instead.");
    await expect(diagrams.nth(index).locator("pre code")).toContainText(text);
  }
  const gaps = await page.evaluate(() => (window as unknown as { gaps: number[] }).gaps);
  expect(Math.max(...gaps)).toBeLessThan(1_000);
});
