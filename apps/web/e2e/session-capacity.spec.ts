import { expect, test } from "@playwright/test";
import { waitForSessionPreview } from "./session-readiness.js";

for (const width of [1280, 390]) {
  test(`Run Now starts a capacity-queued session in one click at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/command-inbox-projects-e2e.html?scenario=capacity-wait");
    await page.getByRole("button", { name: /Alpha Session/ }).click();
    await waitForSessionPreview(page);
    const expand = page.getByRole("button", { name: "Open Session", exact: true });
    if (await expand.isVisible()) await expand.click();
    const run = page.getByRole("button", { name: "Run Now", exact: true });
    await expect(run).toBeInViewport();
    if (process.env.CAPTURE_CAPACITY) await page.screenshot({ path: `/tmp/run-now-${width}.png` });
    await run.click();
    await expect(run).toHaveCount(0);
    await expect(page.getByText("Waiting for Runner Capacity", { exact: true })).toHaveCount(0);
  });
}
