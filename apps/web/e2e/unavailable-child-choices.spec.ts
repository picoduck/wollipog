import { expect, test, type Locator, type Page } from "@playwright/test";
import { dialogMotionSettled } from "./dialog-motion.js";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectPageNoHorizontalOverflow, expectWithinWidth } from "./layout-invariants.js";

/**
 * A saved Child Harness, Child Model or Child Effort no connected machine offers says so in words
 * about machines (#3267), in Settings, New Session and Change Session Role, and the longest message
 * beside the longest names stays inside its list at desktop and phone widths.
 */

const HARNESS = "Qwen Code Enterprise Preview · ACP · WSL Ubuntu-24.04-LTS";
const MODEL = "qwen/qwen3-coder-480b-a35b-instruct-preview";
const COMBINATION = "No connected machine supports this Child Harness, Child Model and Child Effort together. Choose Automatic or another combination.";
const OFFERS_NO_HARNESS = "No connected machine offers this saved Child Harness. Connect one in Connections or choose Automatic.";

interface Surface {
  name: string;
  open: (page: Page, theme: string) => Promise<Locator>;
  choices: Array<{ select: string; saved: string; messages: string[] }>;
}

const SURFACES: Surface[] = [
  {
    name: "settings",
    open: async (page, theme) => {
      await page.goto(`/settings-rows-e2e.html?theme=${theme}&section=orchestrator&orchestrator=saved-unavailable`);
      return page.locator("section.settings-group").filter({ has: page.getByRole("heading", { name: "Children", exact: true }) });
    },
    choices: [
      { select: "Child Harness", saved: HARNESS, messages: [OFFERS_NO_HARNESS] },
      { select: "Child Model", saved: MODEL, messages: ["No connected machine offers this saved model through the selected Child Harness."] },
      { select: "Child Effort", saved: "Max", messages: ["No connected machine offers this saved effort for the selected combination."] },
    ],
  },
  {
    name: "new-session",
    open: async (page, theme) => {
      await page.goto(`/new-session-choices-e2e.html?defaults=orchestrator&policy=unavailable&theme=${theme}`);
      await page.getByRole("dialog", { name: "New Session" }).getByRole("button", { name: "Customize…" }).click();
      return page.getByRole("dialog", { name: "Orchestrator Policy" });
    },
    choices: [
      { select: "Child Harness", saved: HARNESS, messages: [OFFERS_NO_HARNESS] },
      { select: "Child Model", saved: MODEL, messages: ["Choose Automatic or a model a connected machine offers."] },
      { select: "Child Effort", saved: "Max", messages: ["No connected machine offers this saved effort.", "Choose Automatic or an effort a connected machine offers."] },
    ],
  },
  {
    name: "session-role",
    open: async (page, theme) => {
      await page.goto(`/session-role-e2e.html?scenario=unavailable&theme=${theme}`);
      await page.getByRole("button", { name: "More Actions", exact: true }).click();
      await page.getByRole("menuitem", { name: "Change Session Role…", exact: true }).click();
      return page.getByRole("dialog", { name: "Change Session Role", exact: true });
    },
    choices: [
      { select: "Child Harness", saved: HARNESS, messages: ["No connected machine offers this Child Harness."] },
      { select: "Child Model", saved: MODEL, messages: ["This saved model is unavailable."] },
      { select: "Child Effort", saved: "Max", messages: ["This saved effort is unavailable."] },
    ],
  },
];

for (const { size, options } of [
  { size: "1440x900", options: { viewport: { width: 1440, height: 900 } } },
  { size: "390x844", options: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
]) {
  test.describe(size, () => {
    test.use({ ...options, reducedMotion: "reduce" });
    for (const surface of SURFACES) {
      for (const theme of ["dark", "light"]) {
        test(`${surface.name} explains unavailable child choices by machines in ${theme}`, async ({ page }, testInfo) => {
          const shot = (state: string) => page.screenshot({ path: testInfo.outputPath(`${surface.name}-${size}-${theme}-${state}.png`) });
          const pane = await surface.open(page, theme);
          await expect(pane).toBeVisible();
          await dialogMotionSettled(page);
          for (const { select, saved, messages } of surface.choices) {
            const trigger = pane.getByRole("button", { name: new RegExp(`^${select}:`) });
            await trigger.scrollIntoViewIfNeeded();
            await trigger.click();
            // The model picker is a dialog of radios; the other two are listboxes of options.
            const list = page.getByRole(select === "Child Model" ? "dialog" : "listbox", { name: select, exact: true });
            await expect(list).toBeVisible();
            await dialogMotionSettled(page);
            const choice = list.locator('[role="option"], [data-model-choice]').filter({ hasText: saved });
            await choice.scrollIntoViewIfNeeded();
            await shot(select.toLowerCase().replaceAll(" ", ""));
            for (const message of messages) await expect(choice.getByText(message, { exact: true })).toBeVisible();
            await expect(list).not.toContainText(/installation|runner|advertis/iu);
            await expectFullyInViewport(choice, `${select}'s unavailable choice`);
            await expectWithinWidth(choice, list, `${select}'s unavailable choice`);
            await expectNoHorizontalOverflow(list, `${select}'s list`);
            await expectPageNoHorizontalOverflow(page);
            await page.keyboard.press("Escape");
            await expect(list).toBeHidden();
          }
          if (surface.name === "session-role") {
            const notice = pane.getByRole("alert");
            await notice.scrollIntoViewIfNeeded();
            await shot("combination");
            await expect(notice).toHaveText(COMBINATION);
            await expectFullyInViewport(notice, "The combination notice");
            await expect(pane.getByRole("button", { name: "Change to Orchestrator", exact: true })).toBeDisabled();
          }
          await expect(pane).not.toContainText(/installation|runner|advertis/iu);
        });
      }
    }
  });
}
