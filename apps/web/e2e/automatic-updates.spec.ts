import { expect, test } from "@playwright/test";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast } from "./layout-invariants.js";

const url = "/command-inbox-projects-e2e.html?fullShell=1&path=/updates&updates=bulk";
for (const [width, height] of [[1440, 900], [900, 768], [390, 844]] as const) {
  test.describe("Automatic updates at " + width, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390, colorScheme: width === 900 ? "dark" : "light" });
    test("consent, exclusions and history stay usable with ten Machines", async ({ page }) => {
      await page.goto(url);
      const root = page.locator(".updates-page");
      const button = (name: string) => root.getByRole("button", { name, exact: true });
      async function check() {
        await expectPageNoHorizontalOverflow(page);
        await expectNoHorizontalOverflow(root);
        await expectTextContrast(root);
        const small = await root.locator(".update-action, .seg-option, input").evaluateAll((nodes, size) =>
          nodes.filter(n => {
            const rect = n.getBoundingClientRect();
            return rect.width && Math.min(rect.width, rect.height) < size;
          }).map(n => n.textContent), width === 390 ? 44 : 32);
        expect(small).toEqual([]);
      }
      await expectFullyInViewport(button("Choose Updates"));
      await expectFullyInViewport(button("Automatic Updates"));
      await button("Automatic Updates").click();
      await expect(button("Exclude")).toHaveCount(10);
      await check();
      const studio = root.getByRole("region", { name: "Design Studio" });
      const lab = root.getByRole("region", { name: "Build Lab" });
      await expect(studio).toContainText("Notify Only");
      await expectFullyInViewport(button("Configure").first());
      await button("Configure").first().click();
      const delay = root.getByRole("spinbutton");
      await expect(delay).toHaveValue("24");
      await delay.fill("721");
      await expect(button("Update When Idle")).toBeDisabled();
      await delay.fill("48");
      await check();
      await expectFullyInViewport(button("Update When Idle"));
      await button("Update When Idle").click();
      await expect(studio).toContainText("Update When Idle · 48 hours");
      await lab.getByText("Configure").first().click();
      await button("Download Automatically").click();
      await expect(lab).toContainText("Download Automatically");
      await lab.getByText("Exclude", { exact: true }).click();
      await expect(lab.getByText("Configure")).toHaveCount(0);
      await expect(studio).toContainText("Update When Idle");
      await check();
      await lab.getByText("Include", { exact: true }).click();
      await expect(lab.getByText("Notify Only", { exact: true })).toHaveCount(2);
      await studio.getByText("Configure").click();
      await button("Notify Only").click();
      await expect(studio).toContainText("Notify Only");
      await root.getByRole("radio", { name: "Activity" }).click();
      await expect(root.locator(".inventory-row")).toHaveCount(10);
      for (const state of ["Deferred", "Failed", "Installed"]) await expect(root).toContainText(state);
      await check();
      await expectFullyInViewport(button("Done"));
      await button("Done").click();
      await expectFullyInViewport(button("Choose Updates"));
    });
  });
}

test("desktop downloads are a separate shell preference, never an install", async ({ page }) => {
  await page.addInitScript(() => {
    const status = { currentVersion: "1.0.0", reviewedInstall: true, install: { mode: "inPlace" },
      checksAllowed: true, automaticChecks: true, automaticDownloads: false, lastCheck: null };
    Object.assign(window, { isTauri: true, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} }, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" } }, transformCallback: () => 1,
      invoke: async (command: string, args?: { enabled: boolean }) => {
        if (command === "desktop_update_status") return status;
        if (command === "set_automatic_downloads") return { ...status, automaticDownloads: args!.enabled };
        if (command === "install_desktop_update") document.title = "Unexpected install";
        return null;
      },
    } });
  });
  await page.goto(url);
  await page.getByRole("button", { name: "Automatic Updates" }).click();
  const app = page.getByRole("region", { name: "Wollipog", exact: true });
  await app.getByRole("button", { name: "Download Automatically" }).click();
  await app.getByRole("button", { name: "Notify Only" }).click();
  await expect(app).toContainText("Desktop App · Notify Only");
  await expect(page).not.toHaveTitle("Unexpected install");
});
