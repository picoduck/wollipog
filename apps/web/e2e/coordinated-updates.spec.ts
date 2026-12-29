import { expect, test } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast } from "./layout-invariants.js";

test("review covers the bundled release once, and deferring restarts leaves only harnesses", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { isTauri: true, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} }, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" } }, transformCallback: () => 1,
      invoke: async (name: string) => {
        if (name === "desktop_update_status") return {
          currentVersion: "0.29.0", reviewedInstall: true, install: { mode: "inPlace" }, checksAllowed: true, automaticChecks: false,
          lastCheck: { state: "available", version: "0.30.0", checkedAt: 1, releaseUrl: "https://example.test/releases/v0.30.0" },
        };
        if (name === "local_runner_status") return { available: true, runnerId: "studio-1" };
        return null;
      },
    } });
  });
  await page.goto("/command-inbox-projects-e2e.html?fullShell=1&path=/updates&updates=bulk");
  const root = page.locator(".updates-page");
  await expect(root).toContainText("Bundled Runner");
  await root.getByRole("button", { name: "Choose Updates" }).click();
  await root.getByRole("button", { name: "Review Selected (11)" }).click();
  await expect(root).toContainText("2 requiring a restart");
  await expect(root).toContainText("Stable · https://example.test/releases/v0.30.0");
  await expect(root).toContainText("review runner builds from the updated server");
  await expect(root).toContainText("Included with the desktop app.");
  await root.getByRole("button", { name: "Defer Restarts" }).click();
  await expect(root).toContainText("9 selected");
  await expect(root.getByRole("checkbox", { name: "Wollipog", exact: true })).not.toBeChecked();
});

for (const [width, height] of [[1440, 900], [900, 768], [390, 844]] as const) {
  test.describe(`Coordinated updates at ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390, colorScheme: width === 1440 ? "light" : "dark" });
    test("review by Machine, installation and category, defer, leave, reconcile and retry outstanding work", async ({ page }) => {
      await page.goto("/command-inbox-projects-e2e.html?fullShell=1&path=/updates&updates=bulk");
      const root = page.locator(".updates-page");
      const button = (name: string) => root.getByRole("button", { name, exact: true });
      const box = (name: string) => root.getByRole("checkbox", { name, exact: true });
      const layout = async (primary?: string) => {
        await expectPageNoHorizontalOverflow(page);
        await expectNoHorizontalOverflow(root);
        await expectTextContrast(root);
        if (primary) await expectFullyInViewport(button(primary));
        const targets = root.locator(".batch-actions button, label.checkbox");
        const sizes = await targets.evaluateAll(nodes => nodes.map(node => {
          const { width, height, x, y } = node.getBoundingClientRect();
          const center = document.elementFromPoint(x + width / 2, y + height / 2);
          return { size: Math.min(width, height), hit: y + height > window.innerHeight - 60 || node.contains(center) };
        }));
        for (const target of sizes) {
          expect(target.size).toBeGreaterThanOrEqual(width === 390 ? 44 : 32);
          expect(target.hit).toBe(true);
        }
      };
      await button("Choose Updates").click();
      await expect(root).toContainText("10 selected");
      await layout("Review Selected (10)");
      await box("All on Build Lab").click();
      await expect(button("Review Selected (8)")).toBeVisible();
      await box("Managed SSH Runner on Build Lab").click();
      await expect(button("Review Selected (9)")).toBeVisible();
      await box("Harnesses").click();
      await button("Review Selected (10)").click();
      await expect(root).toContainText("Release Cache");
      await expect(root).toContainText("Restarts this runner");
      await expect(root).toContainText("Managed externally");
      await layout("Update Selected (10)");
      await button("Defer Restarts").click();
      await expect(box("Runners")).not.toBeChecked();
      await box("Runners").click();
      await button("Review Selected (10)").click();
      await button("Update Selected (10)").click();
      await expect(root.getByRole("progressbar")).toBeVisible();
      await layout();
      if (width !== 390) {
        await page.getByRole("link", { name: "Sessions", exact: true }).first().click();
        await expect(root).toHaveCount(0);
        await page.getByRole("link", { name: "Updates", exact: true }).click();
        await expect(root.getByRole("progressbar")).toBeVisible();
      }
      await page.evaluate(() => window.dispatchEvent(new Event("finish-fixture-update")));
      await expect(root).toContainText("8 verified");
      await expect(root).toContainText("1 failed");
      await expect(root).toContainText("1 unverified");
      await layout("Retry Outstanding");
      await page.reload();
      await expect(root).toContainText("8 verified");
      await button("Retry Outstanding").click();
      await expect(button("Review Selected (2)")).toBeVisible();
      await expect(box("All on Build Lab")).toHaveCount(0);
      await layout("Review Selected (2)");
    });
  });
}
