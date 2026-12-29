import { expect, test } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast } from "./layout-invariants.js";

const shell = "/command-inbox-projects-e2e.html?fullShell=1&path=";

for (const [width, height] of [[1440, 900], [900, 768], [390, 844]] as const) {
  test.describe(`Updates at ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390, colorScheme: width === 900 ? "dark" : "light" });
    test("only verified actionable releases count and a partial failure preserves the inventory", async ({ page }) => {
      await page.goto(shell + "/inbox&updates=mixed");
      if (width === 1440) await page.getByRole("button", { name: "Expand Navigation" }).click();
      if (width === 390) await page.getByRole("button", { name: "More Destinations" }).click();
      const link = page.getByRole(width === 390 ? "menuitem" : "link", { name: "Updates" });
      await expect(link.locator(".update-count")).toHaveText("1");
      await expect(link).toHaveAccessibleDescription("1 update available");
      await expect(page.locator(".toast, [role=dialog]")).toHaveCount(0);
      await link.click();
      const inventory = page.locator(".updates-page");
      await expect(inventory.getByRole("heading", { name: "Updates", exact: true })).toBeVisible();
      await expect(inventory).toContainText("Update Required");
      await expect(inventory).toContainText("Managed Externally");
      await expect(inventory).toContainText("New Release Published");
      await expect(inventory).toContainText("Check Failed");
      await expect(inventory).toContainText("Checks Disabled");
      await expect(inventory).toContainText("Pinned by Machine Policy");
      await expect(inventory).toContainText("Offline");
      await expectPageNoHorizontalOverflow(page);
      await expectNoHorizontalOverflow(inventory);
      await expectTextContrast(inventory);
      await expectFullyInViewport(inventory.getByRole("button", { name: "Check for Updates" }));
      await inventory.getByRole("button", { name: "Check for Updates" }).click();
      await expect(inventory.getByRole("alert")).toContainText("previous report");
      await inventory.getByRole("radio", { name: "Requires Attention" }).click();
      await expect(inventory).toContainText("Check Failed");
      await inventory.getByRole("radio", { name: "Available" }).click();
      await expect(inventory.locator(".inventory-row")).toHaveCount(1);
      const action = inventory.getByRole("button", { name: "Update…", exact: true });
      await expectFullyInViewport(action);
      await action.click();
      const dialog = page.getByRole("dialog", { name: "Update Harness" });
      await expect(dialog).toContainText("/opt/codex");
      await dialog.getByRole("button", { name: "Update Harness" }).click();
      await expect(page.locator(".toast")).toContainText("Rediscovery verified version 2.0.0");
    });
  });
}

test("the bundled desktop, local server and runner have one offer and remain accessible when current", async ({ page }) => {
  await page.addInitScript(() => {
    const status = {
      currentVersion: "0.29.0", install: { mode: "inPlace" }, checksAllowed: true, automaticChecks: false,
      lastCheck: { state: "available", version: "0.30.0", checkedAt: 1, releaseUrl: "https://example.test/notes" },
    };
    Object.assign(window, { isTauri: true, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} }, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" } },
      transformCallback: () => 1,
      invoke: async (name: string) => {
        if (name === "desktop_update_status") return status;
        if (name === "local_runner_status") return { available: true, runnerId: "studio-1" };
        if (name === "check_for_desktop_update") return { state: "current", checkedAt: 2 };
        return null;
      },
    } });
  });
  await page.goto(shell + "/updates&updates=current");
  await expect(page.locator(".rail-updates .update-count")).toHaveText("1");
  await expect(page.locator(".updates-page")).toContainText("Bundled Runner");
  await expect(page.locator(".toast, [role=dialog]")).toHaveCount(0);
  await page.getByRole("button", { name: "Check for Updates", exact: true }).click();
  await expect(page.locator(".inventory-summary")).toContainText("Everything Is Up to Date");
  await expect(page.locator(".rail-updates .update-count")).toHaveCount(0);
  await page.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator(".update-block")).toContainText("Up to Date");
  await page.getByRole("button", { name: "View All Updates" }).click();
  await expect(page.locator(".inventory-summary")).toContainText("Everything Is Up to Date");
});

test("idle sessions block a verified update only while a provider remains resident", async ({ page }) => {
  const inventory = page.locator(".updates-page");
  const badge = page.locator(".rail-updates .update-count");
  const action = inventory.getByRole("button", { name: "Update…", exact: true });
  await page.goto(shell + "/updates&updates=resident");
  await expect(inventory).toContainText("Waiting for Idle Machine");
  await expect(badge).toHaveCount(0);
  await expect(action).toHaveCount(0);
  await page.goto(shell + "/updates&updates=parked");
  await expect(badge).toHaveText("1");
  await inventory.getByRole("radio", { name: "Available" }).click();
  await expect(action).toBeVisible();
});

test("a team admin cannot update a harness or request global rediscovery", async ({ page }) => {
  await page.goto(shell + "/updates&updates=team");
  const inventory = page.locator(".updates-page");
  await expect(inventory).toContainText("Admin Required");
  await inventory.getByRole("button", { name: "Check for Updates" }).click();
  await expect(inventory).toContainText("Checks requested where supported");
  // The fixture's second Machine rejects every rediscovery request.
  await expect(inventory.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".rail-updates .update-count")).toHaveCount(0);
  await expect(inventory.getByRole("button", { name: "Update…", exact: true })).toHaveCount(0);
  await inventory.locator(".inventory-row").filter({ hasText: "Design Studio" }).getByRole("button", { name: "View Machine" }).click();
  await page.getByRole("button", { name: "Machine Actions" }).click();
  const menu = page.getByRole("menu", { name: "Machine Actions" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Rediscover Agents" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Codex App Server Ready/ }).click();
  const details = page.getByRole("dialog");
  await expect(details).toContainText("Release Details");
  await expect(details.getByRole("button", { name: /^(Update…|Check Again)$/ })).toHaveCount(0);
});
