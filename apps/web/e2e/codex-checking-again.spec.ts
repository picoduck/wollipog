import { expect, test, type Page } from "@playwright/test";
import { dialogMotionSettled } from "./dialog-motion.js";
import {
  expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectTextContrast, expectTouchTargets,
} from "./layout-invariants.js";

/** A Codex whose latest check got no answer (#5369) stays usable and says that it is being checked
 * again, in the machine's agent list, in Agent Details and in the composer's Model Settings. */
const EVIDENCE = "test-results/codex-checking-again";
const VIEWPORTS = [
  { width: 1280, height: 800, touch: false },
  { width: 390, height: 844, touch: true },
] as const;
const PATHS = {
  kept: "/home/misko/.nvm/versions/node/v24.11.1/bin/codex",
  unchecked: "/opt/codex/bin/codex",
  unknown: "/home/misko/src/codex/target/release/codex",
};

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.setFixedTime(new Date("2026-12-24T15:30:00Z"));
});

for (const viewport of VIEWPORTS) {
  const size = `${viewport.width}x${viewport.height}`;
  test.describe(size, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch });

    async function openMachine(page: Page) {
      await page.goto("/machine-management-e2e.html?machine=native-t14s&codexChecks&theme=light");
      const list = page.getByRole("list", { name: "Agents", exact: true });
      await expect(list.getByRole("button")).toHaveCount(6);
      return list;
    }

    test("the agent list tells every state of a Codex apart", async ({ page }) => {
      const list = await openMachine(page);
      await expect(list.locator(".machine-agent-status")).toHaveText(
        ["Ready", "Ready", "Checking Again", "Unavailable", "Unavailable", "Update Required"]);
      await page.getByText("1 Agent Not Installed", { exact: true }).click();
      await list.scrollIntoViewIfNeeded();
      await expectFullyInViewport(list.getByText("Checking Again", { exact: true }), "The badge beside a long name");
      await expectNoHorizontalOverflow(page.locator(".master-detail-detail"), "The machine's page");
      await expectPageNoHorizontalOverflow(page);
      await expectTextContrast(list);
      if (viewport.touch) await expectTouchTargets(list);
      await page.screenshot({ path: `${EVIDENCE}/machine-agents-${size}.png` });
    });

    for (const [state, title, text] of [
      ["kept", "Checking Again", "It was last verified 5m ago, and you can keep using it."],
      ["unchecked", "Unavailable", "It tries again automatically, or you can rediscover now."],
      ["unknown", "Unavailable", "Wollipog couldn't read this Codex version."],
    ] as const) {
      test(`Agent Details explains a Codex that is ${state}`, async ({ page }) => {
        const list = await openMachine(page);
        await list.getByRole("button").nth({ kept: 2, unchecked: 3, unknown: 4 }[state]).click();
        const dialog = page.getByRole("dialog");
        await dialogMotionSettled(page);
        await expect(dialog.getByText(PATHS[state], { exact: true }).first()).toBeVisible();
        const notice = dialog.locator(".notice");
        await expect(notice).toContainText(title);
        await expect(notice).toContainText(text);
        await expectFullyInViewport(notice, "The notice");
        await expectFullyInViewport(dialog.getByRole("button", { name: "Done", exact: true }), "Done");
        await expectNoHorizontalOverflow(dialog, "Agent Details");
        await expectTextContrast(notice);
        await page.screenshot({ path: `${EVIDENCE}/agent-details-${size}-${state}.png` });
      });
    }

    for (const variant of ["models", "no-models", "many-models"] as const) {
      test(`Model Settings says that the harness is being checked again, with ${variant}`, async ({ page }) => {
        await page.goto(`/session-usage-e2e.html?width=${viewport.width}&height=${viewport.height - 40}&composer=codex&codexCheck=${variant}&theme=light`);
        await page.locator(".composer-box").waitFor();
        const preview = page.locator(".composer-idle-preview");
        if (await preview.isVisible()) await preview.click();
        const trigger = page.getByRole("button", { name: /^Model Settings:/ });
        await expect(trigger).toHaveAttribute("title", /Wollipog is checking this harness again\./u);
        await expectFullyInViewport(trigger, "The model control");
        await trigger.click();
        const settings = page.getByRole("dialog", { name: "Model Settings" });
        await dialogMotionSettled(page);
        const models = settings.getByRole("radiogroup", { name: "Model (Checking Again)" });
        await expect(models).toContainText("Wollipog is checking it again. You can keep working.");
        // Without a list, the session's own model is the only one shown.
        await expect(models.getByRole("radio")).toHaveCount(variant === "many-models" ? 14 : 1);
        if (variant === "many-models") {
          for (const model of [models.getByRole("radio", { checked: true }), models.getByRole("radio").first()]) {
            await model.scrollIntoViewIfNeeded();
            await expectFullyInViewport(model, "A model of a long list");
          }
          await settings.evaluate((root) => { for (const element of [root, ...root.querySelectorAll("*")]) element.scrollTop = 0; });
          await expectFullyInViewport(settings.getByText("Model (Checking Again)", { exact: true }), "The label above a long list");
        }
        await expectNoHorizontalOverflow(settings, "Model Settings");
        await expectPageNoHorizontalOverflow(page);
        await expectTextContrast(models);
        if (viewport.touch) await expectTouchTargets(settings);
        await page.screenshot({ path: `${EVIDENCE}/composer-${size}-${variant}.png` });
      });
    }
  });
}
