import { expect, test } from "@playwright/test";
import { join } from "node:path";

for (const width of [1440, 390]) for (const theme of ["dark", "light"]) {
  for (const scenario of ["baseline-preview", "baseline-confirm"]) {
    test(`${scenario} ${width} ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/authentication-recovery-e2e.html?scenario=${scenario}&theme=${theme}&width=${width}&height=900`);
      const card = page.locator(".request-dock .request-card").first();
      await expect(card).toBeVisible();
      const action = card.getByRole("button", { name: scenario === "baseline-preview"
        ? "Review Recovery Baseline" : "Establish Recovery Baseline", exact: false });
      await expect(action).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (process.env.WOLLIPOG_EVIDENCE_DIR) {
        await page.locator("#frame").screenshot({ path: join(process.env.WOLLIPOG_EVIDENCE_DIR,
          `${scenario}-${width}-${theme}.png`) });
      }
    });
  }
}
