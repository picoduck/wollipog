import { expect, test } from "@playwright/test";

/**
 * The Mermaid renderer's deadline (#5305), with Chromium's process isolation for sandboxed frames.
 * The renderer frame's origin is opaque, so a browser that gives such frames their own process
 * keeps the page running while a render is stuck, and the page's deadline then discards the frame.
 * Without that isolation, as in WebKit, the frame shares the page's thread and no deadline can
 * interrupt a render; there the source limits (20,000 characters, 200 statements, 200 edges) bound
 * its work, and a source that still runs past the deadline is never drawn again in that page.
 */
test.use({ launchOptions: { args: ["--enable-features=IsolateSandboxedIframes", "--site-per-process"] } });

test("a renderer stuck in synchronous work never stalls the page, and its diagram falls back at the deadline", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/mermaid-diagrams-e2e.html?titled");
  const diagram = page.locator('.md-diagram[data-diagram-state="rendered"]').first();
  await expect(diagram).toBeVisible();
  const renderer = page.frames().find((candidate) => candidate !== page.mainFrame())!;
  await page.evaluate(() => {
    const state = window as unknown as { gaps: number[]; mermaidSetTheme(theme: string): void };
    state.gaps = [];
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      state.gaps.push(now - last);
      last = now;
    }, 100);
    // Redraw in the other theme once the renderer is stuck, then switch to a third palette while
    // that render is still pending, so its request waits in the queue behind it.
    setTimeout(() => state.mermaidSetTheme("light"), 600);
    setTimeout(() => {
      document.documentElement.style.setProperty("--text", "#123456");
      document.documentElement.dataset.scheme = "probe";
    }, 2_000);
  });
  await renderer.evaluate(() => { setTimeout(() => { for (;;) { /* never yields */ } }, 100); });
  const queue = () => page.evaluate(() => (window as unknown as { mermaidQueue(): { pending: number; rendered: number } }).mermaidQueue());
  // Playwright's own calls into the page can wait several seconds while the frame is stuck.
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.scheme), { timeout: 20_000 }).toBe("probe");
  const whileStuck = await queue();
  // The queued palette's request is answered with the timeout, not handed to a new renderer.
  await expect(page.locator(".md-diagram-notice")).toHaveText(
    "Couldn't render this diagram. This diagram took too long to render. Its source is shown instead.", { timeout: 30_000 });
  await expect(page.locator("iframe[data-wollipog-mermaid-frame]")).toHaveCount(0);
  const gaps = await page.evaluate(() => (window as unknown as { gaps: number[] }).gaps);
  expect(gaps.length).toBeGreaterThan(100);
  expect(Math.max(...gaps)).toBeLessThan(1_000);
  await page.waitForTimeout(500);
  expect(await queue()).toEqual({ pending: 0, rendered: whileStuck.rendered });
  await expect(page.locator("iframe[data-wollipog-mermaid-frame]")).toHaveCount(0);
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--text");
    delete document.documentElement.dataset.scheme;
  });

  // The earlier theme's drawing is still kept, and a source that ran past the deadline is never
  // handed to a renderer again, in any theme: where the renderer shares the page's thread, that
  // would freeze the page a second time.
  const setTheme = (theme: string) => page.evaluate((theme) => (window as unknown as { mermaidSetTheme(theme: string): void }).mermaidSetTheme(theme), theme);
  await setTheme("dark");
  await expect(diagram).toBeVisible();
  await setTheme("light");
  await expect(page.locator(".md-diagram-notice")).toContainText("This diagram took too long to render.");
  await page.waitForTimeout(500);
  await expect(page.locator("iframe[data-wollipog-mermaid-frame]")).toHaveCount(0);
});
