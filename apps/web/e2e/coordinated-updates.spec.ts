import { expect, test, type Page } from "@playwright/test";
import { instanceStorageKey } from "../src/instance-storage.js";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast } from "./layout-invariants.js";

test("manual check publishes a compatible SSH build as the sole update until verified", async ({ page }) => {
  await page.goto("/command-inbox-projects-e2e.html?fullShell=1&path=/updates&updates=runner-only");
  const root = page.locator(".updates-page");
  const badge = page.locator(".rail-updates .update-count");
  await expect(root).toContainText("Compatible");
  await expect(badge).toHaveCount(0);
  await root.getByRole("button", { name: "Check for Updates" }).click();
  await expect(root).toContainText("1 Update Available");
  await expect(badge).toHaveText("1");
  await root.getByRole("radio", { name: "Available" }).click();
  await expect(root.locator(".inventory-row")).toHaveCount(1);
  await expect(root).toContainText("Available · v0.30.0");
  await expect(root).toContainText("Release Cache");
  await root.getByRole("button", { name: "Choose Updates" }).click();
  await root.getByRole("button", { name: "Review Selected (1)" }).click();
  await root.getByRole("button", { name: "Update Selected (1)" }).click();
  await expect(root).toContainText("1 verified");
  await expect(badge).toHaveCount(0);
  await root.getByRole("button", { name: "Done" }).click();
  await expect(root).toContainText("No Updates Ready");
  await expect(root.locator(".inventory-row")).toHaveCount(0);
});

async function desktop(page: Page, restarted = false) {
  await page.addInitScript(restarted => {
    Object.assign(window, { isTauri: true, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} }, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" } }, transformCallback: () => 1,
      invoke: async (name: string) => {
        if (name === "desktop_update_status") return {
          currentVersion: "0.29.0", reviewedInstall: true, install: { mode: "inPlace" }, checksAllowed: true, automaticChecks: false,
          lastCheck: restarted ? { state: "current", checkedAt: 1 }
            : { state: "available", version: "0.30.0", checkedAt: 1, releaseUrl: "https://example.test/releases/v0.30.0" },
        };
        if (name === "local_runner_status") return { available: true, runnerId: "studio-1" };
        return null;
      },
    } });
  }, restarted);
}

test("retained SSH history allows restarts while an idle SSH session blocks only restarts", async ({ page }) => {
  await desktop(page);
  const root = page.locator(".updates-page");
  const choose = root.getByRole("button", { name: "Choose Updates" });
  const url = "/command-inbox-projects-e2e.html?fullShell=1&path=/updates&updates=ssh-";
  await page.goto(url + "idle");
  await choose.click();
  await expect(root.getByRole("button", { name: "Review Selected (1)" })).toBeEnabled();
  await expect(root.getByText("SSH restarts require all sessions to finish, including idle sessions.")).toHaveCount(2);
  await page.goto(url + "stopped");
  await choose.click();
  await expect(root.getByRole("checkbox", { name: "Managed SSH Runner on Build Lab" })).toBeChecked();
  await expect(root.getByRole("checkbox", { name: "Wollipog", exact: true })).toBeChecked();
  await expect(root.getByRole("button", { name: "Review Selected (3)" })).toBeEnabled();
});

for (const state of ["Skipped", "Verified"]) {
  test("checking builds after restart selects a changed SSH digest previously " + state, async ({ page }) => {
    await desktop(page, true);
    await page.addInitScript(({ key, state }) => {
      localStorage.setItem(key, JSON.stringify([
        { id: "desktop", runnerId: "studio-1", kind: "desktop", name: "Wollipog Desktop",
          from: "0.28.0", to: "0.29.0", state: "Installing", detail: "Preparing to restart…" },
        { id: JSON.stringify(["studio-2", "runner"]), runnerId: "studio-2", kind: "runner", name: "Managed SSH Runner",
          from: "0.28.0", to: "v0.29.0", state, digest: "a".repeat(64), detail: "Previous build." },
      ]));
    }, { key: instanceStorageKey("wollipog.updates.v1.fixture-user", "project-inbox-e2e"), state });
    await page.goto("/command-inbox-projects-e2e.html?fullShell=1&path=/updates&updates=bulk");
    const root = page.locator(".updates-page");
    await root.getByRole("button", { name: "Check Runner Builds" }).click();
    await expect(root.getByRole("checkbox", { name: "Managed SSH Runner on Build Lab" })).toBeChecked();
    await root.getByRole("button", { name: "Review Selected (1)" }).click();
    await expect(root).toContainText("aaaaaaaaaaaaaaaa to bbbbbbbbbbbbbbbb");
    await root.getByRole("button", { name: "Update Selected (1)" }).click();
    await expect(root).toContainText("2 verified");
    await expect(root).toContainText("Build · bbbbbbbbbbbbbbbb");
  });
}

test("review covers the bundled release once, and deferring restarts leaves only harnesses", async ({ page }) => {
  await desktop(page);
  await page.goto("/command-inbox-projects-e2e.html?fullShell=1&path=/updates&updates=bulk");
  const root = page.locator(".updates-page");
  await expect(root).toContainText("Bundled Runner");
  await root.getByRole("button", { name: "Choose Updates" }).click();
  await expect(page.locator(".rail-updates .update-count")).toHaveText("11");
  await expect(root).toContainText("additional runner updates");
  await root.getByRole("button", { name: "Review Selected (11)" }).click();
  await expect(root).toContainText("2 requiring a restart");
  await expect(root).toContainText("Stable · https://example.test/releases/v0.30.0");
  await expect(root).toContainText("review runner builds from the updated server");
  await expect(root).toContainText("Included with the desktop app.");
  await root.getByRole("button", { name: "Defer Restarts" }).click();
  await expect(root).toContainText("9 selected");
  await expect(page.locator(".rail-updates .update-count")).toHaveText("11");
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
      const badge = page.locator(".update-count:visible").first();
      await expect(badge).toHaveText("10");
      await layout("Review Selected (10)");
      await box("All on Build Lab").click();
      await expect(button("Review Selected (8)")).toBeVisible();
      await expect(badge).toHaveText("10");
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
      await expect(badge).toHaveText("2");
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
