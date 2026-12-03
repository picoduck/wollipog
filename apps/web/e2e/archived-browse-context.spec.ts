import { expect, test, type Page } from "@playwright/test";

async function prepare(page: Page, width = 1440, theme = "dark") {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/archived-sessions-e2e.html?browse&toolbar&theme=${theme}`);
  await page.getByRole("searchbox").fill("changelog");
  const compact = width < 1100;
  if (compact) await page.getByRole("button", { name: /^Filters/ }).click();
  const scope = compact ? page.getByRole("dialog") : page.locator(".archive-tools");
  await scope.getByRole("radio", { name: "All", exact: true }).click();
  await scope.getByRole("button", { name: "Project: All Projects", exact: true }).click();
  await page.getByRole("option", { name: "Wollipog", exact: true }).click();
  await scope.getByRole("button", { name: "Type: All Types", exact: true }).click();
  await page.getByRole("option", { name: "Normal 70", exact: true }).click();
  await scope.getByRole("button", { name: "Sort: Recently Archived" }).click();
  await page.getByRole("option", { name: "Newest Created", exact: true }).click();
  if (compact) await scope.getByRole("button", { name: "Done", exact: true }).click();
  await expect.poll(() => page.evaluate(() => history.state?.wollipogArchiveBrowse?.filters.query)).toBe("changelog");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.locator(".archive-view > [role=status] > .count")).toHaveText("70 sessions · Showing 51–70");
  await page.locator('[data-archive-row="archived-65"]').press("Enter");
  await expect(page.getByRole("heading", { name: "Session Detail" })).toBeVisible();
}

for (const width of [1440, 390]) {
  test.describe(`Archive history at ${width}px`, () => {
    test.use({ hasTouch: width === 390 });
    for (const theme of ["light", "dark"]) {
      test(`Back and Forward preserve archive context at ${width} in ${theme}`, async ({ page }) => {
        await prepare(page, width, theme);
        expect(await page.evaluate(() => history.state?.wollipogArchiveBrowse)).toBeUndefined();
        const before = await page.evaluate(() => ({ length: history.length, requests: (window as any).archiveBrowseFixture.requests }));
        await page.goBack();
        await expect(page.locator(".archive-view > [role=status] > .count")).toHaveText("70 sessions · Showing 51–70");
        expect(await page.evaluate(() => history.state?.wollipogArchiveBrowse?.sort)).toBe("created_at");
        await expect(page.getByRole("searchbox")).toHaveValue("changelog");
        await expect(page.locator(".chips")).toContainText("Project: Wollipog");
        await expect(page.locator(".chips")).toContainText("Show: All");
        await expect(page.getByRole("button", { name: "Remove Type: Normal", exact: true })).toBeVisible();
        expect(await page.evaluate(() => history.state?.wollipogArchiveBrowse?.filters.type)).toBe("normal");
        if (width === 1440) await expect(page.locator('[data-archive-row="archived-65"]')).toBeFocused();
        else await expect(page.locator('[data-archive-row="archived-65"]')).not.toBeFocused();
        expect(await page.evaluate(() => history.length)).toBe(before.length);
        expect(await page.evaluate(() => (window as any).archiveBrowseFixture.requests)).toBe(before.requests + 1);
        expect(page.url()).not.toContain("changelog");
        expect(page.url()).not.toContain("created_at");
        expect(page.url()).not.toContain("normal");
        await page.goForward();
        await expect(page.getByRole("heading", { name: "Session Detail" })).toBeVisible();
        await page.goBack();
        await expect(page.locator(".archive-view > [role=status] > .count")).toHaveText("70 sessions · Showing 51–70");
        await page.getByRole("button", { name: "Archived Sessions", exact: true }).click();
        await expect(page.getByRole("searchbox")).toHaveValue("");
        await expect(page.locator(".chips")).toHaveCount(0);
        await page.getByRole("button", { name: "Search Archived Sessions", exact: true }).click();
        await expect(page.getByRole("searchbox")).toHaveValue("release");
      });
    }
  });
}

test("invalid saved cursor falls back without an error and deleted rows stay absent", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => { (window as any).archiveBrowseFixture.invalid = true; });
  await page.goBack();
  await expect(page.getByText("That page changed. Showing page 1.")).toBeVisible();
  await expect(page.getByRole("searchbox")).toHaveValue("changelog");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".archive-view > [role=status] > .count")).toHaveText("70 sessions · Showing 1–50");
  await prepare(page);
  await page.evaluate(() => { (window as any).archiveBrowseFixture.deleted = true; });
  await page.goBack();
  await expect(page.locator(".archive-view > [role=status] > .count")).toHaveText("69 sessions · Showing 51–69");
  await expect(page.locator('[data-archive-row="archived-65"]')).toHaveCount(0);
});
