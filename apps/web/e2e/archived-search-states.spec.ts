import { expect, test } from "@playwright/test";

test("replacement search dims rows while busy and replaces them; failure removes them", async ({ page }) => {
  await page.goto("/archived-sessions-e2e.html?state=replacement");
  await expect(page.locator(".archive-item")).toHaveCount(4);
  await page.getByRole("searchbox").fill("Usage");
  const results = page.getByRole("region", { name: "Archived Session Results" });
  await expect(results).toHaveAttribute("aria-busy", "true");
  await expect(results.locator(".is-stale .archive-item")).toHaveCount(4);
  await expect(page.locator(".count")).toHaveText("Searching…");
  await expect(results.locator(".archive-item")).toHaveCount(1);
  await expect(results).toHaveAttribute("aria-busy", "false");
  await page.goto("/archived-sessions-e2e.html?state=failure");
  await expect(page.locator(".archive-item")).toHaveCount(4);
  await page.getByRole("searchbox").fill("Usage");
  await expect(results).toHaveAttribute("aria-busy", "true");
  await expect(page.getByText("Couldn't Load Archived Sessions", { exact: true })).toBeVisible();
  await expect(results.locator(".archive-item")).toHaveCount(0);
  await expect(page.locator(".count")).toHaveCount(0);
  await page.getByRole("button", { name: "Show Details", exact: true }).click();
  await expect(page.getByText("The replacement search failed.", { exact: true })).toBeVisible();
});

test("skeleton has five 56px rows after its delay", async ({ page }) => {
  await page.goto("/archived-sessions-e2e.html?state=loading");
  const rows = page.locator(".archive-skeleton-row");
  await expect(rows).toHaveCount(5);
  expect(await rows.first().evaluate((row) => row.getBoundingClientRect().height)).toBe(56);
  await expect(page.locator(".count")).toHaveCount(0);
});

for (const width of [1100, 390]) {
  test.describe(`Archive search at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width === 390 });
    for (const theme of ["light", "dark"]) {
      test(`keyboard search and persistent clear in ${theme}`, async ({ page }) => {
        await page.goto(`/archived-sessions-e2e.html?stress&theme=${theme}`);
        const field = page.getByRole("searchbox", { name: "Search Sessions" });
        const first = page.locator("[data-archive-row]").first();
        await expect(first).toBeVisible();
        await page.keyboard.press("/");
        await expect(field).toBeFocused();
        await field.press("/");
        await expect(field).toHaveValue("/");
        await field.fill("changelog");
        await field.press("Enter");
        await expect(first).toBeFocused();
        await page.keyboard.press("/");
        await field.fill("no matches");
        await expect(page.getByRole("heading", { name: "No Matches" })).toBeVisible();
        const clear = page.locator(".archive-query").getByRole("button", { name: "Clear Search" });
        await expect(clear).toBeVisible();
        await field.press("Escape");
        await expect(field).toHaveValue("");
        await expect(clear).toHaveCount(0);
        await expect(first).toBeVisible();
        await expect(field).toBeFocused();
      });
    }
  });
}
