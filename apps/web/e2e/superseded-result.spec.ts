import { expect, test, type Locator, type Page } from "@playwright/test";

const title = "Check the migration";
const ready = "Ready for Review";

async function project(page: Page, state: "superseded" | "new") {
  await page.evaluate(state => {
    const at = Date.now() - 60_000;
    window.__updateSession("migration-0", { attention: {
      version: 1, revision: state === "new" ? 3 : 2, meaningfulAt: at, humanActions: [], acknowledgedRevision: null,
      result: state === "superseded" ? { revision: "first", at, owner: "human", superseded: true }
        : { revision: "second", at: at + 1, owner: "human" },
    } });
  }, state);
}

for (const width of [1280, 390]) for (const theme of ["light", "dark"] as const) {
  test(`superseded results on Sessions, preview, header and Board at ${width}px in ${theme}`, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-12-01T12:00:00Z"));
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    const open = async (path: string) => {
      await page.goto(`/sessions-board-e2e.html?unfinished=1&path=${path}`);
      await page.evaluate(theme => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.style.colorScheme = theme;
      }, theme);
    };
    const check = async (target: Locator, surface: string, state: string) => {
      await expect(target).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      const gap = await target.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const parent = element.parentElement!.getBoundingClientRect();
        return Math.min(rect.left - Math.max(0, parent.left), Math.min(innerWidth, parent.right) - rect.right,
          innerHeight - rect.bottom);
      });
      expect(gap).toBeGreaterThanOrEqual(-0.5);
      if (process.env.CAPTURE_5289) {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `.evidence/5289/${surface}-${width}-${theme}-${state}.png`, animations: "disabled" });
      }
    };
    await open("/");
    const row = page.locator(".inbox-row", { hasText: title });
    const preview = page.locator(".session-preview-bar");
    const header = page.locator(".session-bar .session-status-button");
    const history = page.getByText("The migration is waiting for review.", { exact: true });
    await expect(page.locator(".inbox-row")).toHaveCount(6);
    await expect(row).toContainText(ready);
    if (width === 1280) {
      await page.getByRole("radio", { name: "Preview Right" }).click();
      await row.locator(".inbox-row-title").click();
      await expect(preview).toContainText(ready);
      await expect(history).toBeVisible();
    }
    await check(row, "sessions", "before");
    await project(page, "superseded");
    await expect(row).not.toContainText(ready);
    if (width === 1280) {
      await expect(preview).not.toContainText(ready);
      await expect(history).toBeVisible();
    }
    await check(row, "sessions", "after");
    await row.click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Mark Reviewed" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await project(page, "new");
    await expect(row).toContainText(ready);

    await open("/");
    await row.locator(".inbox-row-title").click();
    if (width === 1280) await page.getByRole("button", { name: "Open Session", exact: true }).click();
    await expect(header).toHaveAccessibleName(/Ready for Review/);
    await expect(history).toBeVisible();
    await check(header, "header", "before");
    await project(page, "superseded");
    await expect(header).toHaveAccessibleName("Session Status: Awaiting Prompt");
    await expect(history).toBeVisible();
    await check(header, "header", "after");

    await open("/board");
    if (width === 390) await page.getByRole("tab", { name: /^Review,/ }).click();
    const card = page.locator(".card", { hasText: title });
    await expect(page.locator(".card")).toHaveCount(6);
    await expect(card).toContainText(ready);
    await check(card, "board", "before");
    await project(page, "superseded");
    await expect(card).not.toContainText(ready);
    await check(card, "board", "after");
  });
}
