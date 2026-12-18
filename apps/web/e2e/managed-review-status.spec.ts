import { expect, test } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast,
  expectWithinWidth } from "./layout-invariants.js";

const capture = process.env.CAPTURE_REVIEW_STATUS;

for (const width of [1280, 390]) for (const theme of ["dark", "light"] as const) {
  test(`managed review status across Sessions, Board and detail at ${width}px in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await page.emulateMedia({ colorScheme: theme });
    const open = async (path: string) => {
      await page.goto(`/sessions-board-e2e.html?managed-reviews&path=${encodeURIComponent(path)}`);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    };
    const check = async (surface: string) => {
      await page.evaluate(() => document.fonts.ready);
      await expectPageNoHorizontalOverflow(page);
      const badges = page.locator(".row-status, .detail-bar-status, .session-status-button")
        .filter({ hasText: /Review in Progress|Review Result Pending|Failed Review Pending|Review Blocked|Review Canceled/ });
      for (const badge of await badges.all()) {
        await expectNoHorizontalOverflow(badge);
        await expectWithinWidth(badge, badge.locator(".."));
        await expectTextContrast(badge);
      }
      if (capture) {
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `.evidence/5288/${capture}-${surface}-${width}-${theme}.png`, animations: "disabled" });
      }
    };
    await open("/");
    const row = page.locator(".inbox-row", { hasText: "storage migration" });
    await expect(page.locator(".inbox-row")).toHaveCount(8);
    await expect(row.locator(".row-status")).toHaveText("Review in Progress");
    await expect(page.locator(".inbox-row", { hasText: "Audit release checks" }).locator(".row-status")).toHaveText("Review Result Pending");
    await expect(page.locator(".inbox-row", { hasText: "delivery receipt" }).locator(".row-status")).toHaveText("Review Blocked");
    await expect(page.locator(".inbox-row", { hasText: "canceled run" }).locator(".row-status .status"))
      .toHaveText(["Review Canceled", "Ready for Review"]);
    await row.locator(".inbox-row-title").click();
    if (width === 1280) {
      const preview = page.locator(".session-preview-bar .detail-bar-status");
      await expect(preview).toHaveText("Review in Progress");
      await expectFullyInViewport(preview);
      await expectFullyInViewport(page.getByRole("button", { name: "Open Session", exact: true }));
      await check("sessions-preview");
      await page.getByRole("button", { name: "Open Session", exact: true }).click();
    }
    const header = page.locator(".session-bar .session-status-button");
    await expect(header).toHaveAccessibleName("Session Status: Review in Progress");
    await expectFullyInViewport(header);
    await expectFullyInViewport(width === 390 ? page.getByRole("button", { name: "Message Codex" }) : page.locator(".composer-input"));
    await check("header");
    await page.evaluate(() => window.__updateSession("a", { reviewRuns: { count: 2, active: 0, pending: 2, updatedAt: 20 } }));
    await expect(header).toHaveAccessibleName("Session Status: Review Result Pending");
    await check("header-pending");
    await page.evaluate(() => window.__updateSession("a", { status: "running", reviewRuns: { count: 2, active: 0, updatedAt: 30 } }));
    await expect(header).toHaveAccessibleName("Session Status: Running");
    await page.evaluate(() => window.__updateSession("a", { status: "idle", attention: { version: 1, meaningfulAt: 40, humanActions: [],
      result: { revision: "final", at: 40, owner: "human" }, acknowledgedRevision: null } }));
    await expect(header).toHaveAccessibleName("Session Status: Awaiting Prompt, Ready for Review");
    if (width === 390) {
      await open("/");
      await expect(row).toBeVisible();
      await check("sessions");
    }
    await open("/board");
    await expect(page.locator(".board")).toBeVisible();
    if (width === 390) await page.getByRole("tab", { name: /^Running,/ }).click();
    const card = page.locator(".board .card", { hasText: "storage migration" });
    await expect(card.locator(".row-status")).toHaveText("Review in Progress");
    await expectFullyInViewport(card);
    await expect(page.locator(".board .card", { hasText: "Audit release checks" }).locator(".row-status")).toHaveText("Review Result Pending");
    await check("board");
  });
}
